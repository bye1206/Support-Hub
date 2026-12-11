import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import HistoryConversation from "./HistoryConversation";
import HistoryDetails, { HistoryReadStatus, type HistoryUserLoader } from "./HistoryDetails";
import HistoryOperatorFilter from "./HistoryOperatorFilter";
import { useHistoryPaging } from "./HistoryPaging";
import DateTimeRangePicker from "./DateTimeRangePicker";
import TicketId from "./TicketId";
import { emptyHistoryFilters, historyDate, historyFilterSummary, historyQuery, historyReportHtml, historyRequest, historyResponse, historyStatusName, meaningfulHistoryFilters, printHistoryReport, saveHistoryBlob, validateHistoryFilters, type HistoryExportReport, type HistoryFilters, type HistoryList, type HistoryScope } from "./history-api";
import { formatMoscow } from "./moscow-time";
import { type Status, type Ticket } from "./workspace-model";
import "./HistoryWorkspace.css";

export type HistoryWorkspaceProps = HistoryScope & { token: string; active?: boolean; onBack?: () => void; userName?: string; loadUserDetails?: HistoryUserLoader };
const decode = (raw: unknown) => { const data = raw as HistoryList; return { items: data.tickets, has_more: data.has_more, next_cursor: data.next_cursor }; };
const identity = (ticket: Ticket) => ticket.ticket_id;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
function initialWidths() {
  try {
    const value = JSON.parse(sessionStorage.getItem("history-panel-widths") || "null");
    if (Number.isFinite(value?.left) && Number.isFinite(value?.right)) return { left: clamp(value.left, 240, 500), right: clamp(value.right, 260, 500) };
  } catch { return { left: 290, right: 310 }; }
  return { left: 290, right: 310 };
}

function HistoryWorkspaceBody({ token, mode, userId, excludeTicketId, active = true, onBack, userName, loadUserDetails }: HistoryWorkspaceProps) {
  const [filters, setFilters] = useState<HistoryFilters>({ ...emptyHistoryFilters });
  const [applied, setApplied] = useState<HistoryFilters | null>(mode === "user" ? { ...emptyHistoryFilters } : null);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<Ticket | null>(null);
  const [filterError, setFilterError] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState<"" | "xlsx" | "pdf">("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [detailsVisible, setDetailsVisible] = useState(true);
  const [widths, setWidths] = useState(initialWidths);
  const exportRequest = useRef<AbortController | null>(null);
  const printCleanup = useRef<(() => void) | null>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const columns = useRef<HTMLDivElement>(null);
  const listScroll = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const scrollIntent = useRef(false);
  const drag = useRef<{ side: "left" | "right"; pointer: number; x: number; width: number } | null>(null);
  const query = applied ? historyQuery(applied, { mode, userId, excludeTicketId }).toString() : null;
  const list = useHistoryPaging(token, query === null ? null : `/history/tickets?${query}${query ? "&" : ""}limit=50`, active, decode, identity, 20, revision);
  useEffect(() => {
    if (!active) { exportRequest.current?.abort(); printCleanup.current?.(); setExporting(""); setMenuOpen(false); scrollIntent.current = false; }
    return () => { exportRequest.current?.abort(); printCleanup.current?.(); };
  }, [active]);
  useEffect(() => {
    if (!menuOpen) return;
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const outside = (event: Event) => { if (!menuRoot.current?.contains(event.target as Node)) setMenuOpen(false); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") { setMenuOpen(false); menuButton.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("mousedown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menuOpen]);
  useEffect(() => {
    try { sessionStorage.setItem("history-panel-widths", JSON.stringify(widths)); } catch { return; }
  }, [widths]);
  useEffect(() => {
    const root = listScroll.current;
    const target = sentinel.current;
    if (!active || !root || !target || !list.more || list.loading || list.error || list.capped || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && scrollIntent.current && root.clientHeight >= 200 && root.scrollHeight > root.clientHeight + 32 && root.scrollTop > 0) {
        scrollIntent.current = false;
        list.load();
      }
    }, { root, rootMargin: "0px 0px 80px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [active, list.more, list.loading, list.error, list.capped, list.load]);
  useLayoutEffect(() => {
    scrollIntent.current = false;
    if (listScroll.current) listScroll.current.scrollTop = 0;
  }, [list.windowIndex]);
  function changeWindow(direction: "next" | "previous") {
    if (!active) return;
    scrollIntent.current = false;
    list.changeWindow(direction);
    listScroll.current?.focus({ preventScroll: true });
  }
  function clearExport() { exportRequest.current?.abort(); printCleanup.current?.(); setExporting(""); setExportError(""); setMenuOpen(false); }
  function apply() {
    if (!active) return;
    const error = meaningfulHistoryFilters(filters) ? validateHistoryFilters(filters) : "Укажите период или другой фильтр";
    setFilterError(error);
    if (error) return;
    clearExport();
    scrollIntent.current = false;
    if (listScroll.current) listScroll.current.scrollTop = 0;
    setApplied({ ...filters }); setRevision(value => value + 1); setSelected(null);
  }
  function reset() {
    clearExport(); setFilterError(""); setFilters({ ...emptyHistoryFilters }); setApplied(null); setSelected(null); setRevision(value => value + 1); scrollIntent.current = false;
    if (listScroll.current) listScroll.current.scrollTop = 0;
  }
  async function exportResults(format: "xlsx" | "pdf") {
    setMenuOpen(false);
    if (!active || query === null || !applied || !list.loaded || list.loading || exporting) return;
    exportRequest.current?.abort();
    printCleanup.current?.();
    const controller = new AbortController(); exportRequest.current = controller;
    setExporting(format); setExportError("");
    menuButton.current?.focus();
    const path = `/history/tickets/export.${format === "xlsx" ? "xlsx" : "json"}?${query}${query ? "&" : ""}limit=5000`;
    try {
      if (format === "xlsx") {
        const response = await historyResponse(token, path, controller.signal);
        if (response.headers.get("X-Export-Truncated") === "true") throw new Error("Экспорт неполный. Уточните фильтры; файл не сохранён.");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const filename = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") || "")?.[1] || (response.headers.get("Content-Type")?.includes("csv") ? "tickets_export.csv" : "tickets_export.xlsx");
        saveHistoryBlob(blob, filename);
        return;
      }
      const report = await historyRequest<HistoryExportReport>(token, path, controller.signal);
      if (controller.signal.aborted) return;
      if (report.truncated || !Array.isArray(report.columns) || !Array.isArray(report.rows)) throw new Error("Экспорт неполный. Уточните фильтры; отчёт не сформирован.");
      const operatorLabel = list.items.find(ticket => ticket.assignee_id === applied.operator)?.assignee_name || undefined;
      const summary = historyFilterSummary(applied, { mode, userId, excludeTicketId, userName, operatorLabel });
      const html = historyReportHtml(report, summary, formatMoscow(new Date().toISOString()));
      let release: (() => void) | null = null;
      release = printHistoryReport(html, () => { if (release && printCleanup.current === release) printCleanup.current = null; });
      printCleanup.current = release;
    } catch (cause) {
      if (!controller.signal.aborted) setExportError(cause instanceof Error ? cause.message : format === "xlsx" ? "Не удалось выгрузить Excel" : "Не удалось сформировать PDF");
    } finally { if (exportRequest.current === controller) { exportRequest.current = null; setExporting(""); } }
  }
  function menuItems() { return Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []); }
  function menuKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = menuItems();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenuOpen(false); menuButton.current?.focus(); }
    else if (event.key === "Tab") setMenuOpen(false);
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && items.length) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    }
  }
  function resize(side: "left" | "right", value: number) {
    const width = columns.current?.clientWidth || 1200;
    const available = width - 336 - (side === "left" ? detailsVisible && width >= 1100 ? widths.right : 0 : widths.left);
    setWidths(previous => ({ ...previous, [side]: clamp(value, side === "left" ? 240 : 260, Math.min(500, available)) }));
  }
  const closeDetails = <button type="button" className="icon-button desktop-details-toggle hw-details-toggle" aria-expanded={true} aria-label="Свернуть детали" title="Свернуть детали" onClick={() => setDetailsVisible(false)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg></button>;
  function separator(side: "left" | "right") {
    return <div className={`hw-resizer hw-resizer-${side}`} role="separator" tabIndex={0} aria-label={side === "left" ? "Ширина списка обращений" : "Ширина деталей обращения"} aria-orientation="vertical" aria-valuemin={side === "left" ? 240 : 260} aria-valuemax={500} aria-valuenow={widths[side]}
      onKeyDown={event => { if (["ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); resize(side, widths[side] + (event.key === "ArrowRight" ? 1 : -1) * (side === "right" ? -1 : 1) * (event.shiftKey ? 10 : 24)); } }}
      onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.stopPropagation(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { side, pointer: event.pointerId, x: event.clientX, width: widths[side] }; }}
      onPointerMove={event => { const start = drag.current; if (start?.pointer === event.pointerId) resize(start.side, start.width + (event.clientX - start.x) * (start.side === "right" ? -1 : 1)); }}
      onPointerUp={event => { drag.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }} onClick={event => event.stopPropagation()} />;
  }
  return <section className="hw" aria-label={mode === "global" ? "История обращений" : "Прошлые обращения пользователя"}>
    <header className="hw-header">
      <div><h1>{mode === "global" ? "История обращений" : userName ? `Прошлые обращения · ${userName}` : "Прошлые обращения пользователя"}</h1>
        {mode === "user" && <span className="hw-origin">Текущее обращение: {excludeTicketId ? <TicketId id={excludeTicketId} /> : "не указано"} · отдельно от истории</span>}
      </div>
      {onBack && <button className="hw-back" type="button" onClick={onBack}>Назад</button>}
    </header>
    {mode === "global" && <form className="hw-filters" onSubmit={event => { event.preventDefault(); apply(); }}>
      <label>Тип поиска<select value={filters.searchType} onChange={event => setFilters({ ...filters, searchType: event.target.value as HistoryFilters["searchType"] })}>
        <option value="name">Пользователь: ФИО, логин, email</option><option value="text">Текст сообщения</option><option value="id">Полный ID обращения</option>
      </select></label>
      <label>Поиск<input type="search" value={filters.query} onChange={event => setFilters({ ...filters, query: event.target.value })} /></label>
      <DateTimeRangePicker label="Период создания" disabled={!active} value={{ startDate: filters.from, endDate: filters.to, startTime: filters.startTime, endTime: filters.endTime }} onChange={value => setFilters({ ...filters, from: value.startDate, to: value.endDate, startTime: value.startTime, endTime: value.endTime })} />
      <HistoryOperatorFilter token={token} active={active} value={filters.operator} onChange={operator => setFilters({ ...filters, operator })} />
      <label>Статус<select value={filters.status} onChange={event => setFilters({ ...filters, status: event.target.value as Status | "" })}><option value="">Все статусы</option>{Object.entries(historyStatusName).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></label>
      <button className="hw-find" type="submit" disabled={!active}>Найти</button><button type="button" onClick={reset}>Сбросить</button>
    </form>}
    <div className="hw-toolbar"><small>Экспорт до 5000 обращений, без частичной выгрузки</small>
      <div className="hw-export" ref={menuRoot}>
        {exporting && <span className="hw-export-progress" role="status"><span className="hw-spinner" aria-hidden="true" />{exporting === "xlsx" ? "Готовим Excel…" : "Готовим PDF…"}</span>}
        <button ref={menuButton} className="hw-export-trigger" type="button" aria-label="Скачать выгрузку" title="Скачать выгрузку: применённые фильтры, до 5000 обращений" aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} aria-busy={Boolean(exporting)}
          disabled={!active || !applied || !list.loaded || !list.items.length || Boolean(exporting) || list.loading}
          onClick={() => setMenuOpen(value => !value)}
          onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setMenuOpen(true); } }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 19h14" /></svg>
        </button>
        {menuOpen && <div className="hw-export-menu" id={menuId} role="menu" aria-label="Формат выгрузки" ref={menu} onKeyDown={menuKey}>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => void exportResults("xlsx")}>Excel (.xlsx)</button>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => void exportResults("pdf")}>PDF (печать / сохранить)</button>
        </div>}
      </div>
    </div>
    {filterError && <p role="alert">{filterError}</p>}{exportError && <p className="hw-export-error" role="alert">{exportError}</p>}
    <div className={`hw-columns${detailsVisible ? "" : " hw-details-hidden"}`} ref={columns} style={{ "--hw-left": `${widths.left}px`, "--hw-right": `${widths.right}px` } as CSSProperties}>
      <section className="hw-results" aria-label="Результаты истории">
        <h2>Обращения {list.loaded && <small>· в списке {list.items.length}</small>}</h2>
        {list.windowIndex > 0 && <button type="button" disabled={!active} onClick={() => changeWindow("previous")}>Предыдущий диапазон</button>}
        <div className="hw-list-status"><HistoryReadStatus loading={list.loading} error={list.error} retry={list.load} /></div>
        <div className="hw-result-scroll" ref={listScroll} tabIndex={0} onWheel={event => { if (event.deltaY > 0) scrollIntent.current = true; }} onTouchMove={() => { scrollIntent.current = true; }} onKeyDown={event => { if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) scrollIntent.current = true; }} onScroll={event => {
          const root = event.currentTarget;
          if (scrollIntent.current && active && !list.loading && !list.error && list.more && !list.capped && root.clientHeight >= 200 && root.scrollHeight > root.clientHeight + 32 && root.scrollTop > 0 && root.scrollHeight - root.scrollTop - root.clientHeight < 80) { scrollIntent.current = false; list.load(); }
        }}>
          {!applied && <p className="hw-placeholder">Укажите фильтры и нажмите «Найти».</p>}
          {list.items.map(ticket => <button className="hw-result" type="button" key={ticket.ticket_id} aria-pressed={selected?.ticket_id === ticket.ticket_id} onClick={() => setSelected(ticket)}>
            <strong>{ticket.user_name || "Пользователь"}</strong><small>{ticket.user_login || "Логин не указан"}</small>
            <TicketId id={ticket.ticket_id} /><span className={`hw-status hw-status-${ticket.status.toLowerCase()}`}>{historyStatusName[ticket.status]}</span><span>{ticket.assignee_name || "Без назначения"}</span><time>Создано {historyDate(ticket.created_at)}</time>
          </button>)}
          {applied && list.loaded && !list.items.length && <p>Обращений по заданным фильтрам нет.</p>}
          <div ref={sentinel} className="hw-sentinel" />
          {list.more && !list.capped && <button className="hw-load-more" type="button" disabled={!active || list.loading} onClick={() => { scrollIntent.current = false; list.load(); }}>Загрузить ещё</button>}
          {list.capped && <><p>В списке до 1000 обращений. Продолжение заменит список; выбранная переписка останется открытой. Предыдущий диапазон можно загрузить повторно.</p><button className="hw-load-more" type="button" disabled={!active || list.loading} onClick={() => changeWindow("next")}>Продолжить загрузку</button></>}
        </div>
      </section>
      {separator("left")}
      <section className="hw-conversation" aria-label="Историческая переписка">
        <header><div><h2>{selected ? <>Обращение <TicketId id={selected.ticket_id} /></> : "Переписка"}</h2><small>Только чтение</small></div>{!detailsVisible && <button type="button" className="icon-button desktop-details-toggle hw-details-toggle" aria-expanded={false} aria-label="Открыть детали" title="Открыть детали" onClick={() => setDetailsVisible(true)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg></button>}</header>
        {selected ? <HistoryConversation key={selected.ticket_id} token={token} ticketId={selected.ticket_id} conversationId={selected.conversation_id} active={active} /> : <p className="hw-placeholder">Выберите обращение слева.</p>}
      </section>
      {detailsVisible && separator("right")}
      <div className="hw-details-slot" hidden={!detailsVisible}>
        {selected ? <HistoryDetails key={selected.ticket_id} token={token} ticketId={selected.ticket_id} active={active && detailsVisible} loadUserDetails={loadUserDetails} headerAction={closeDetails} /> : <aside className="hw-details"><header className="hw-details-header"><h2>Детали обращения</h2>{closeDetails}</header><p className="hw-placeholder">Выберите обращение слева.</p></aside>}
      </div>
    </div>
  </section>;
}

export default function HistoryWorkspace(props: HistoryWorkspaceProps) {
  if (props.mode === "user" && !props.userId) return <section className="hw"><p role="alert">Не указан пользователь истории.</p>{props.onBack && <button type="button" onClick={props.onBack}>Назад</button>}</section>;
  return <HistoryWorkspaceBody key={`${props.token}:${props.mode}:${props.userId || ""}:${props.excludeTicketId || ""}`} {...props} />;
}
