import { useEffect, useLayoutEffect, useRef, useState } from "react";
import DateTimeRangePicker from "./DateTimeRangePicker";
import TicketId from "./TicketId";
import { formatMoscow } from "./moscow-time";
import { saveHistoryBlob } from "./history-api";
import { AdminRegisterPaging, AdminRegisterTicket, type RegisterTicket } from "./AdminRegisterShared";
import { useAdminRegisterPaging, useRegisterScroll } from "./AdminRegisterPaging";
import { adminResponse, auditExportFilename, auditIdentity, auditQuery, decodeAudit, emptyAuditFilters, type AuditEntry, type AuditFilters } from "./admin-registers-api";
import { RequestError } from "./request-authorization";
import "./AdminRegisters.css";

export type AdminAuditProps = { token: string; active: boolean; ratingInvalidation?: number };

function AdminAuditSession({ token, active, ratingInvalidation = 0 }: AdminAuditProps) {
  const [filters, setFilters] = useState<AuditFilters>({ ...emptyAuditFilters });
  const [applied, setApplied] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const [ticket, setTicket] = useState<RegisterTicket | null>(null);
  const [scrollKey, setScrollKey] = useState(0);
  const exportRequest = useRef<AbortController | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const returning = useRef(false);
  const page = useAdminRegisterPaging(token, applied === null ? null : `/audit?${applied}${applied ? "&" : ""}limit=50`, active, decodeAudit, auditIdentity, 0, 10, generation);
  const visible = active && (!ticket || Boolean(page.authorizationStatus));
  const scroll = useRegisterScroll(visible, scrollKey);
  useLayoutEffect(() => {
    if (!page.authorizationGeneration) return;
    setSelected(null); setTicket(null); setError(""); setExportError("");
    exportRequest.current?.abort(); exportRequest.current = null; setExporting(false);
    opener.current = null; returning.current = false;
  }, [page.authorizationGeneration]);
  useEffect(() => {
    setExporting(false); setExportError("");
    return () => { exportRequest.current?.abort(); exportRequest.current = null; };
  }, [visible, applied, generation]);
  useLayoutEffect(() => {
    if (visible && returning.current) { opener.current?.focus({ preventScroll: true }); returning.current = false; }
  }, [visible]);
  function apply() {
    if (!visible) return;
    try { const query = auditQuery(filters).toString(); setApplied(query); setGeneration(value => value + 1); setSelected(null); setError(""); setScrollKey(value => value + 1); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Проверьте фильтры."); }
  }
  function reset() { setFilters({ ...emptyAuditFilters }); setApplied(null); setSelected(null); setError(""); setGeneration(value => value + 1); setScrollKey(value => value + 1); }
  async function exportResults() {
    if (!visible || applied === null || !page.loaded || page.loading || exportRequest.current) return;
    const controller = new AbortController(); exportRequest.current = controller;
    setExporting(true); setExportError("");
    try {
      const response = await adminResponse(token, `/audit/export.xlsx?${applied}${applied ? "&" : ""}limit=5000`, controller.signal);
      if (response.headers.get("X-Export-Truncated") === "true") throw new RequestError(response.status, "Экспорт неполный. Уточните фильтры; файл не сохранён.");
      const blob = await response.blob();
      if (!controller.signal.aborted) saveHistoryBlob(blob, auditExportFilename(response));
    } catch (cause) { if (!controller.signal.aborted) setExportError(cause instanceof RequestError ? cause.message : "Не удалось выгрузить аудит. Повторите попытку."); }
    finally { if (exportRequest.current === controller) { exportRequest.current = null; setExporting(false); } }
  }
  return <section className="arx" hidden={!active} aria-label="Реестр аудита">
    <div className="arx-registry" hidden={Boolean(ticket) && !page.authorizationStatus}>
      <header className="arx-header"><div><h1>Аудит</h1><p>Хронология действий · только безопасные метаданные событий.</p></div><span className="arx-badge">Только чтение</span></header>
      <form className="arx-filters" onSubmit={event => { event.preventDefault(); apply(); }}>
        <DateTimeRangePicker label="Период создания" disabled={!visible || Boolean(page.authorizationStatus)} value={filters.range} onChange={range => setFilters({ ...filters, range })} />
        <label>Действие<input disabled={!visible} maxLength={100} value={filters.action} placeholder="Точное значение, например ticket.closed" onChange={event => setFilters({ ...filters, action: event.target.value })} /></label>
        <label>Тип автора<select disabled={!visible} value={filters.actorType} onChange={event => setFilters({ ...filters, actorType: event.target.value as AuditFilters["actorType"] })}><option value="">Все типы</option><option value="USER">USER · пользователь</option><option value="AI">AI · ИИ</option><option value="OPERATOR">OPERATOR · оператор</option><option value="SYSTEM">SYSTEM · система</option></select></label>
        <label>Тип сущности<input disabled={!visible} maxLength={50} value={filters.entityType} placeholder="Точное значение, например ticket" onChange={event => setFilters({ ...filters, entityType: event.target.value })} /></label>
        <label>ID сущности<input disabled={!visible} value={filters.entityId} placeholder="Полный UUID" onChange={event => setFilters({ ...filters, entityId: event.target.value })} /></label>
        <div className="arx-actions"><button className="arx-primary" type="submit" disabled={!visible}>Найти</button><button type="button" disabled={!visible} onClick={reset}>Сбросить</button></div>
      </form>
      <div className="arx-toolbar"><p>Экспорт всей применённой выборки до 5000 событий, без частичной выгрузки.</p><button type="button" disabled={!visible || applied === null || !page.loaded || page.loading || Boolean(page.error) || exporting} onClick={() => void exportResults()}>{exporting ? "Экспорт…" : "Экспорт Excel"}</button></div>
      {error && <p className="arx-error" role="alert">{error}</p>}{exportError && <p className="arx-error" role="alert">{exportError}</p>}
      <div className="arx-columns arx-audit-columns">
        <section className="arx-results" aria-label="События аудита">
          <header className="arx-section-header"><h2>События</h2><small>{page.loaded ? `В диапазоне: ${page.items.length}` : "По 50 записей"}</small></header>
          <div className="arx-scroll" {...scroll} tabIndex={0}>
            {applied === null && <p className="arx-empty">Выберите период или нажмите «Найти», чтобы посмотреть последние события.</p>}
            {page.items.length > 0 && <table className="arx-table"><thead><tr><th scope="col">Время</th><th scope="col">Тип автора</th><th scope="col">Действие</th><th scope="col">Сущность</th><th scope="col">ID события</th></tr></thead><tbody>{page.items.map(entry => <tr key={entry.audit_id} aria-selected={selected?.audit_id === entry.audit_id}><td><time>{formatMoscow(entry.created_at)}</time></td><td>{entry.actor_type}</td><td><button type="button" aria-label={`Выбрать событие ${entry.audit_id}`} aria-pressed={selected?.audit_id === entry.audit_id} onClick={() => setSelected(entry)}>{entry.action}</button></td><td><span>{entry.entity_type}</span>{entry.entity_id ? <TicketId id={entry.entity_id} /> : <span>Без ID</span>}</td><td><TicketId id={entry.audit_id} /></td></tr>)}</tbody></table>}
            {applied !== null && page.loaded && !page.items.length && <p className="arx-empty">События по заданным фильтрам не найдены.</p>}
            <AdminRegisterPaging page={page} active={visible} onWindow={direction => { page.changeWindow(direction); setScrollKey(value => value + 1); }} />
          </div>
        </section>
        <aside className="arx-detail" aria-label="Выбранное событие">
          {selected && !page.authorizationStatus ? <><header className="arx-section-header"><h2>Метаданные события</h2></header><div className="arx-detail-scroll"><dl><dt>ID события</dt><dd><TicketId id={selected.audit_id} copy /></dd><dt>Время · Москва</dt><dd>{formatMoscow(selected.created_at)}</dd><dt>Тип автора</dt><dd>{selected.actor_type}</dd><dt>Действие</dt><dd>{selected.action}</dd><dt>Тип сущности</dt><dd>{selected.entity_type}</dd><dt>ID сущности</dt><dd>{selected.entity_id ? <TicketId id={selected.entity_id} copy /> : "Не указан"}</dd></dl>{selected.entity_type === "ticket" && selected.entity_id ? <button type="button" disabled={!visible} onClick={event => { opener.current = event.currentTarget; setTicket({ ticketId: selected.entity_id! }); }}>Открыть обращение</button> : <p className="arx-caption">Для этой сущности доступно только копирование ID.</p>}</div></> : <p className="arx-empty">Выберите действие в таблице, чтобы скопировать ID или открыть связанное обращение.</p>}
        </aside>
      </div>
    </div>
    {ticket && !page.authorizationStatus && <AdminRegisterTicket key={ticket.ticketId} token={token} ticket={ticket} active={active} refreshKey={ratingInvalidation} onBack={() => { returning.current = true; setTicket(null); }} />}
  </section>;
}

export default function AdminAudit(props: AdminAuditProps) {
  return <AdminAuditSession key={props.token} {...props} />;
}
