import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import TeamTicketViewer from "./TeamTicketViewer";
import { RatingBadge } from "./RatingBadge";
import { formatMoscow, moscowToday } from "./moscow-time";
import TicketId from "./TicketId";
import { initials, statusName } from "./workspace-model";
import { teamOverviewPath, teamRequest, teamReviewsPath, teamStatsPath, type TeamChat, type TeamOperator, type TeamOverview, type TeamPage, type TeamPeriod, type TeamPeriodInfo, type TeamReview, type TeamReviews, type TeamStats } from "./team-api";
import "./HistoryWorkspace.css";
import "./TeamsWorkspace.css";

export type TeamsWorkspaceProps = { token: string; active?: boolean; onBack?: () => void; ratingInvalidation?: number; refreshKey?: string | number };
export type TeamViewerSelection = Pick<TeamChat, "ticket_id" | "conversation_id"> & { openFromReview?: boolean };
type Resource<T> = { data: T | null; error: string; loading: boolean; refreshing: boolean };
type Entry<T> = Resource<T> & { controller: AbortController | null; wanted: string; completed: string | null };
const pending = { data: null, error: "", loading: true, refreshing: false };
const presenceNames = { ACTIVE: "Активен", LUNCH: "Обед", BREAK: "Перерыв", OFFLINE: "Офлайн" };
const roleNames: Record<string, string> = { OPERATOR: "Оператор", SUPERVISOR: "Руководитель", ADMIN: "Администратор" };
const priorityNames: Record<string, string> = { LOW: "Низкий", NORMAL: "Обычный", HIGH: "Высокий", URGENT: "Срочный" };

function useTeamResources<T>(token: string, paths: string[], active: boolean, revision: string) {
  const entries = useRef(new Map<string, Entry<T>>());
  const [, render] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const pathsKey = JSON.stringify(paths);
  useEffect(() => {
    const store = entries.current;
    const selected: string[] = JSON.parse(pathsKey);
    const wanted = `${revision}:${attempt}`;
    for (const [key, entry] of store) {
      if (!active || !selected.some(path => key === `${token}:${path}`)) {
        if (entry.controller || !active) entry.completed = null;
        entry.controller?.abort();
        entry.controller = null;
        entry.loading = !entry.data;
        entry.refreshing = false;
      }
    }
    if (!active) return;
    for (const path of selected) {
      const key = `${token}:${path}`;
      let entry = store.get(key);
      if (!entry) {
        entry = { ...pending, controller: null, wanted, completed: null };
        store.set(key, entry);
      }
      entry.wanted = wanted;
      const current = entry;
      const load = () => {
        if (current.controller || current.completed === current.wanted) return;
        const version = current.wanted;
        const controller = new AbortController();
        current.controller = controller;
        current.loading = !current.data;
        current.refreshing = !!current.data;
        current.error = "";
        void teamRequest<T>(token, path, controller.signal).then(data => {
          if (!controller.signal.aborted && version === current.wanted) current.data = data;
        }).catch((cause: unknown) => {
          if (!controller.signal.aborted && version === current.wanted) current.error = cause instanceof Error ? cause.message : "Не удалось загрузить данные";
        }).finally(() => {
          if (controller.signal.aborted) return;
          current.controller = null;
          current.completed = version;
          current.loading = false;
          current.refreshing = false;
          load();
          render(value => value + 1);
        });
      };
      load();
    }
    render(value => value + 1);
  }, [token, pathsKey, active, revision, attempt]);
  useEffect(() => {
    const store = entries.current;
    return () => { for (const entry of store.values()) entry.controller?.abort(); store.clear(); };
  }, []);
  return { reads: paths.map(path => entries.current.get(`${token}:${path}`) ?? pending as Resource<T>), retry: () => setAttempt(value => value + 1) };
}

function ReadStatus({ read, retry }: { read: Resource<unknown>; retry: () => void }) {
  return <div className="tw-read-status"><span className="tw-status" role="status" aria-live="polite">{read.loading ? "Загрузка…" : read.refreshing ? "Обновление…" : ""}</span>{read.error && <span className="tw-error" role="alert"><span title={read.error}>{read.error}</span><button type="button" onClick={retry}>Повторить</button></span>}</div>;
}

function OperatorIdentity({ operator, onOpen }: { operator: TeamOperator; onOpen?: () => void }) {
  const name = operator.display_name || operator.email;
  const Group = onOpen ? "span" : "div";
  const content = <>
    <Group className="tw-person"><span className="tw-avatar" aria-hidden="true">{initials(name)}</span><Group>{onOpen ? <strong className="tw-name">{name}</strong> : <h2>{name}</h2>}<span className="tw-email">{operator.email}</span></Group></Group>
    <span className="tw-presence"><span className={`tw-presence-label tw-presence-${operator.presence_status.toLowerCase()}`}>{presenceNames[operator.presence_status] || "Статус неизвестен"}</span><strong className={operator.open_tickets >= operator.max_active_tickets ? "tw-at-capacity" : ""}>{operator.open_tickets}/{operator.max_active_tickets} <small>в работе</small></strong></span>
    <RatingBadge value={operator.avg_rating} variant={onOpen ? "compact" : "profile"} />
  </>;
  return onOpen ? <button type="button" className="tw-identity" aria-label={`Открыть профиль ${name}`} onClick={onOpen}>{content}</button> : <div className="tw-identity">{content}</div>;
}

function ChatCard({ chat, selected, onOpen }: { chat: TeamChat; selected: string | undefined; onOpen: () => void }) {
  return <button type="button" className="tw-chat" aria-pressed={selected === chat.ticket_id} onClick={onOpen}>
    <span className="tw-chat-top"><strong>{chat.user_name || chat.user_login || "Пользователь"}</strong><span>#<TicketId id={chat.ticket_id} /></span></span>
    <span>{statusName[chat.status] || chat.status} · {priorityNames[chat.priority] || chat.priority}</span>
    <span className="tw-chat-tags">{chat.tags.join(" · ") || "Без тегов"}</span>
    <time>Активность: {formatMoscow(chat.last_activity_at || chat.updated_at)}</time>
    {chat.sla_breached_at ? <span className="tw-at-capacity">SLA нарушен · {formatMoscow(chat.sla_breached_at)}</span> : chat.sla_deadline && <span>Срок SLA: {formatMoscow(chat.sla_deadline)}</span>}
  </button>;
}

function OperatorRow({ item, token, active, revision, selected, onProfile, onChat, loadedPages }: { item: TeamOverview; token: string; active: boolean; revision: string; selected?: string; onProfile: () => void; onChat: (chat: TeamChat) => void; loadedPages: Map<string, number[]> }) {
  const [offsets, updateOffsets] = useState<number[]>(() => loadedPages.get(item.operator.operator_id) ?? []);
  const setOffsets = (update: (values: number[]) => number[]) => {
    const next = update(offsets);
    loadedPages.set(item.operator.operator_id, next);
    updateOffsets(next);
  };
  const paths = offsets.filter(offset => offset < item.tickets.total).map(ticketsOffset => teamOverviewPath({ operatorId: item.operator.operator_id, ticketsOffset }));
  const extra = useTeamResources<TeamPage<TeamOverview>>(token, paths, active, revision);
  const pages = [item.tickets, ...extra.reads.flatMap(read => read.data?.items[0]?.tickets ? [read.data.items[0].tickets] : [])];
  const chats = pages.flatMap(page => page.items.slice(0, Math.max(0, item.tickets.total - page.offset))).filter((chat, index, all) => all.findIndex(candidate => candidate.ticket_id === chat.ticket_id) === index);
  const last = pages[pages.length - 1];
  const loading = extra.reads.some(read => read.loading);
  const failed = extra.reads.some(read => read.error);
  return <article className="tw-operator-row" aria-label={`Оператор ${item.operator.display_name || item.operator.email}`}>
    <OperatorIdentity operator={item.operator} onOpen={onProfile} />
    <div className="tw-chats"><div className="tw-row-heading"><h3>Активные чаты</h3><span>Показано {chats.length} из {item.tickets.total}</span></div>
      <div className="tw-chat-grid">{chats.map(chat => <ChatCard key={chat.ticket_id} chat={chat} selected={selected} onOpen={() => onChat(chat)} />)}</div>
      {!item.tickets.total && <p className="tw-empty">Нет активных чатов</p>}
      {extra.reads.map((read, index) => <ReadStatus key={paths[index]} read={read} retry={extra.retry} />)}
      {last.has_more && last.offset + last.limit < item.tickets.total && <button type="button" className="tw-load-more" disabled={loading} onClick={() => failed ? extra.retry() : setOffsets(values => [...new Set([...values, last.offset + last.limit])])}>Ещё чаты · {item.operator.display_name || item.operator.email}</button>}
    </div>
  </article>;
}

function PeriodLabel({ value }: { value: TeamPeriodInfo }) {
  const start = value.from ? new Date(value.from) : null;
  const label = value.period === "all" ? "За всё время" : start && Number.isFinite(start.getTime())
    ? new Intl.DateTimeFormat("ru-RU", { timeZone: "Etc/GMT-3", year: "numeric", month: "long", ...(value.period === "day" ? { day: "numeric" as const } : {}) }).format(start)
    : "Период не указан";
  return <p className="tw-period-label">{label}</p>;
}

function Statistics({ token, operatorId, period, active, revision }: { token: string; operatorId: string; period: TeamPeriod; active: boolean; revision: string }) {
  const { reads: [read], retry } = useTeamResources<TeamStats>(token, [teamStatsPath(operatorId, period)], active, revision);
  const data = read.data;
  return <><ReadStatus read={read} retry={retry} />{data && <>
    <PeriodLabel value={data.period} />
    <div className="tw-metrics"><article><span>Завершённые чаты</span><strong>{data.chats}</strong></article><article><span>Нарушения SLA</span><strong>{data.sla_breached}</strong></article><article><span>Рейтинг оператора</span><RatingBadge value={data.avg_rating} variant="contextual" /><small>{data.ratings_count} оценок · {data.reviews_count} отзывов</small></article></div>
    <h3>Время в статусах</h3><dl className="tw-durations">{Object.entries(presenceNames).map(([status, name]) => <div key={status}><dt>{name}</dt><dd>{Math.floor(data.presence_seconds[status as keyof typeof presenceNames] / 3600)} ч {Math.floor(data.presence_seconds[status as keyof typeof presenceNames] % 3600 / 60)} мин</dd></div>)}</dl>
    <p className="tw-explanation">Чаты — завершённые обращения, сейчас назначенные оператору, по дате обновления обращения. Это не авторство завершения и не точное время решения. Оценки — по оператору и дате создания оценки. SLA — события нарушений.</p>
  </>}</>;
}

function Reviews({ token, operatorId, period, active, revision, onChat }: { token: string; operatorId: string; period: TeamPeriod; active: boolean; revision: string; onChat: (chat: TeamReview) => void }) {
  const [low, setLow] = useState(false);
  const [offset, setOffset] = useState(0);
  const { reads: [read], retry } = useTeamResources<TeamReviews>(token, [teamReviewsPath(operatorId, period, offset, low)], active, revision);
  const data = read.data;
  return <><label className="tw-checkbox"><input type="checkbox" checked={low} onChange={event => { setLow(event.target.checked); setOffset(0); }} />Только низкие оценки (1–3)</label><ReadStatus read={read} retry={retry} />
    {data && <><PeriodLabel value={data.period} /><p>Оценок по фильтру: {data.total}</p>
      {!data.items.length && <p className="tw-empty">Оценок за этот период нет.</p>}
      {data.items.map(review => <article className="tw-review" key={review.rating_id}><header><strong>{review.user_name || review.user_login || "Пользователь"}</strong><span>{review.score}/5</span></header><p>{review.review?.trim() ? review.review : "Текст отзыва отсутствует."}</p><time>Оценка: {formatMoscow(review.created_at)}{review.reviewed_at && ` · Отзыв: ${formatMoscow(review.reviewed_at)}`}</time><button type="button" onClick={() => onChat(review)}>Открыть чат #<TicketId id={review.ticket_id} /></button></article>)}
    </>}
    <nav className="tw-pagination" aria-label="Страницы отзывов"><button type="button" disabled={!offset || read.loading} onClick={() => setOffset(Math.max(0, offset - 20))}>Предыдущие отзывы</button><span>Страница {offset / 20 + 1}</span><button type="button" disabled={!data?.has_more || read.loading} onClick={() => setOffset(data ? data.offset + data.limit : offset)}>Следующие отзывы</button></nav>
  </>;
}

const tabs = ["Обзор", "Статистика", "Рейтинг и отзывы"];
function OperatorProfile({ token, operatorId, active, revision, onChat }: { token: string; operatorId: string; active: boolean; revision: string; onChat: (chat: TeamReview) => void }) {
  const [tab, setTab] = useState(0);
  const today = moscowToday();
  const [period, setPeriod] = useState<TeamPeriod>({ period: "all", date: today, month: today.slice(0, 7) });
  const { reads: [read], retry } = useTeamResources<TeamPage<TeamOverview>>(token, [teamOverviewPath({ operatorId })], active, revision);
  const operator = read.data?.items[0]?.operator;
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  function tabKey(event: KeyboardEvent, index: number) {
    const next = event.key === "ArrowRight" ? (index + 1) % 3 : event.key === "ArrowLeft" ? (index + 2) % 3 : event.key === "Home" ? 0 : event.key === "End" ? 2 : null;
    if (next === null) return;
    event.preventDefault();
    setTab(next);
    tabRefs.current[next]?.focus();
  }
  return <section className="tw-profile" aria-label="Профиль оператора">
    <ReadStatus read={read} retry={retry} />
    {operator ? <OperatorIdentity operator={operator} /> : !read.loading && !read.error && <p>Оператор недоступен. Статус и нагрузка неизвестны.</p>}
    <div className="tw-tabs" role="tablist" aria-label="Раздел профиля">{tabs.map((label, index) => <button type="button" role="tab" id={`tw-tab-${index}`} aria-controls={`tw-panel-${index}`} aria-selected={tab === index} tabIndex={tab === index ? 0 : -1} key={label} ref={node => { tabRefs.current[index] = node; }} onClick={() => setTab(index)} onKeyDown={event => tabKey(event, index)}>{label}</button>)}</div>
    {tab !== 0 && <div className="tw-period"><label>Период<select value={period.period} onChange={event => setPeriod({ ...period, period: event.target.value as TeamPeriod["period"] })}><option value="all">За всё время</option><option value="day">За день</option><option value="month">За месяц</option></select></label>{period.period === "day" && <label>Дата<input type="date" required value={period.date} onChange={event => { if (event.target.value) setPeriod({ ...period, date: event.target.value }); }} /></label>}{period.period === "month" && <label>Месяц<input type="month" required value={period.month} onChange={event => { if (event.target.value) setPeriod({ ...period, month: event.target.value }); }} /></label>}</div>}
    <div role="tabpanel" id={`tw-panel-${tab}`} aria-labelledby={`tw-tab-${tab}`} tabIndex={0} className="tw-profile-content">
      {tab === 0 && operator && <><h3>Рабочий профиль</h3><dl className="tw-durations"><div><dt>Роль</dt><dd>{roleNames[operator.role] || operator.role}</dd></div><div><dt>Активные обращения</dt><dd>{operator.open_tickets}</dd></div><div><dt>Лимит нагрузки</dt><dd>{operator.max_active_tickets}</dd></div><div><dt>Оценок за всё время</dt><dd>{operator.ratings_count}</dd></div></dl><p className="tw-explanation">Чаты всех операторов доступны в обзоре команды. Открытие переписки не меняет ваше рабочее обращение.</p></>}
      {tab === 1 && <Statistics token={token} operatorId={operatorId} period={period} active={active} revision={revision} />}
      {tab === 2 && <Reviews key={JSON.stringify(period)} token={token} operatorId={operatorId} period={period} active={active} revision={revision} onChat={onChat} />}
    </div>
  </section>;
}

function TeamsWorkspaceBody({ token, active = true, onBack, ratingInvalidation = 0, refreshKey = 0 }: TeamsWorkspaceProps) {
  const [visible, setVisible] = useState(!document.hidden);
  const enabled = active && visible;
  const [pulse, setPulse] = useState(0);
  const revision = `${ratingInvalidation}:${refreshKey}:${pulse}`;
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [offline, setOffline] = useState(false);
  const [pageCount, setPageCount] = useState(1);
  const [operatorId, setOperatorId] = useState<string | null>(null);
  const [viewer, setViewer] = useState<TeamViewerSelection | null>(null);
  const listScroll = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const paneHeading = useRef<HTMLButtonElement>(null);
  const workspaceStart = useRef<HTMLButtonElement>(null);
  const lastTrigger = useRef<HTMLElement | null>(null);
  const positions = useRef(new Map<string, number>());
  const loadedPages = useRef(new Map<string, number[]>());
  const path = teamOverviewPath({ includeOffline: offline, search: appliedSearch });
  const pagePaths = Array.from({ length: pageCount }, (_, index) => teamOverviewPath({ offset: index * 25, includeOffline: offline, search: appliedSearch }));
  const { reads, retry } = useTeamResources<TeamPage<TeamOverview>>(token, pagePaths, enabled, revision);
  const read = reads[0];
  const firstMissing = reads.findIndex(item => !item.data);
  const loadedReads = firstMissing < 0 ? reads : reads.slice(0, firstMissing);
  const operators = loadedReads.flatMap(item => item.data?.items ?? []).filter((item, index, all) => all.findIndex(candidate => candidate.operator.operator_id === item.operator.operator_id) === index);
  const tail = reads[reads.length - 1];
  const tailData = loadedReads[loadedReads.length - 1]?.data;
  const extraReads = reads.slice(1);
  const loadingMore = extraReads.some(item => item.loading);
  const moreError = extraReads.find(item => item.error)?.error ?? "";
  const canLoadMore = !!tailData?.has_more && loadedReads.length === reads.length && !tail.loading && !tail.error && tailData.offset + tailData.limit < (read.data?.total ?? 0);
  const loadMore = useCallback(() => {
    if (canLoadMore) setPageCount(value => value + 1);
  }, [canLoadMore]);
  const resetPages = () => setPageCount(1);
  useEffect(() => {
    const root = listScroll.current;
    const target = sentinel.current;
    if (!enabled || !canLoadMore || !root || !target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) loadMore(); }, { root, rootMargin: "0px 0px 240px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, canLoadMore, loadMore]);
  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setPulse(value => value + 1), 15000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  const anchors = useRef<{ element: HTMLElement; offset: number }[]>([]);
  const captureAnchor = useCallback(() => {
    const list = listScroll.current;
    if (!list || !list.clientHeight) return;
    const top = list.getBoundingClientRect().top + list.clientTop;
    const items = Array.from(list.querySelectorAll<HTMLElement>(".tw-identity, .tw-chat"));
    const visible = items.filter(item => {
      const rect = item.getBoundingClientRect();
      return rect.bottom > top && rect.top < top + list.clientHeight;
    });
    const first = visible.find(item => item.matches(".tw-chat")) ?? visible[0];
    const index = first ? items.indexOf(first) : 0;
    const ordered = [...items.slice(index), ...items.slice(0, index).reverse()];
    anchors.current = ordered.map(element => ({ element, offset: element.getBoundingClientRect().top - top }));
    positions.current.set(path, list.scrollTop);
  }, [path]);
  const restoreAnchor = useCallback(() => {
    const list = listScroll.current;
    if (!list || !list.clientHeight) return;
    const anchor = anchors.current.find(item => list.contains(item.element));
    if (anchor) {
      const delta = anchor.element.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop - anchor.offset;
      if (Math.abs(delta) >= 1) list.scrollTop += delta;
    }
    captureAnchor();
  }, [captureAnchor]);
  useLayoutEffect(() => {
    anchors.current = [];
    if (listScroll.current) listScroll.current.scrollTop = positions.current.get(path) ?? 0;
  }, [path]);
  useLayoutEffect(() => { restoreAnchor(); });
  useLayoutEffect(() => {
    const list = listScroll.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(restoreAnchor);
    observer.observe(list);
    list.querySelectorAll(".tw-operator-row").forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [operators.length, read.data, restoreAnchor]);
  useEffect(() => {
    if (!active) return;
    if (operatorId || viewer) paneHeading.current?.focus();
    else if (lastTrigger.current?.isConnected) lastTrigger.current.focus();
    else workspaceStart.current?.focus();
  }, [active, operatorId, viewer]);
  const closePane = () => {
    if (viewer) setViewer(null);
    else setOperatorId(null);
  };
  useEffect(() => {
    if (!enabled) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof Element && event.target.closest(".hw-image-viewer"))) return;
      event.preventDefault();
      if (viewer) setViewer(null);
      else if (operatorId) setOperatorId(null);
      else onBack?.();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [enabled, viewer, operatorId, onBack]);
  function openChat(chat: TeamViewerSelection) {
    if (!operatorId) lastTrigger.current = document.activeElement as HTMLElement;
    setViewer(chat);
  }
  return <section className={`tw${operatorId || viewer ? " tw-has-pane" : ""}`} aria-label="Команда">
    <header className="tw-header"><div><p>РАБОЧЕЕ ПРОСТРАНСТВО</p><h1>Команда</h1><span>Статусы, нагрузка и активные чаты</span></div><div className="tw-header-actions"><button type="button" className="tw-refresh" ref={workspaceStart} onClick={() => setPulse(value => value + 1)}>Обновить команду</button></div></header>
    <div className="tw-body"><section className="tw-overview" aria-label="Обзор команды">
      <form className="tw-filters" onSubmit={event => { event.preventDefault(); setAppliedSearch(search.trim()); resetPages(); if (search.trim() === appliedSearch && pageCount === 1) retry(); }}><label>Поиск оператора по имени или email<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Имя или email оператора" /></label><button type="submit">Найти оператора</button><label className="tw-checkbox"><input type="checkbox" checked={offline} onChange={event => { setOffline(event.target.checked); resetPages(); }} />Показывать офлайн</label></form>
      <div className="tw-results-heading"><h2>{offline ? "Все операторы" : "Операторы онлайн"}</h2><span>{read.data ? `Всего: ${read.data.total}` : "Количество уточняется"}</span><ReadStatus read={read} retry={retry} /></div>
      <div className="tw-rows" ref={listScroll} onScroll={event => { const root = event.currentTarget; positions.current.set(path, root.scrollTop); captureAnchor(); if (root.clientHeight && root.scrollHeight - root.scrollTop - root.clientHeight < 240) loadMore(); }}>
        {operators.map(item => <OperatorRow key={item.operator.operator_id} loadedPages={loadedPages.current} item={item} token={token} active={enabled} revision={revision} selected={viewer?.ticket_id} onProfile={() => { lastTrigger.current = document.activeElement as HTMLElement; setOperatorId(item.operator.operator_id); setViewer(null); }} onChat={openChat} />)}
        {read.data && !read.data.items.length && <div className="tw-empty"><h3>{appliedSearch ? "Операторы не найдены" : offline ? "Операторов нет" : "Нет операторов онлайн"}</h3><p>{appliedSearch ? "Поиск выполняется только по имени и email оператора, не по обращениям." : "Включите показ офлайн или обновите команду."}</p></div>}
        <div ref={sentinel} className="tw-sentinel" aria-hidden="true" />
        <div className="tw-more-status" aria-live="polite">{loadingMore && <span className="tw-more-loading">Загрузка операторов…</span>}{moreError && <span className="tw-error-inline" role="alert"><span>{moreError}</span><button type="button" onClick={retry}>Повторить</button></span>}</div>
      </div>
    </section>
    {(operatorId || viewer) && <aside className="tw-side" aria-label="Просмотр команды"><header className="tw-side-header"><button type="button" ref={paneHeading} onClick={closePane}>{viewer && operatorId ? "Назад к профилю" : "Назад к обзору"}</button><span>{viewer ? "Просмотр чата" : "Профиль оператора"}</span></header>
      {operatorId && <div className="tw-profile-wrap" hidden={!!viewer}><OperatorProfile key={operatorId} token={token} operatorId={operatorId} active={enabled && !viewer} revision={revision} onChat={chat => openChat({ ...chat, openFromReview: true })} /></div>}
      {viewer && <section className="tw-viewer" aria-label="Переписка команды"><TeamTicketViewer token={token} ticketId={viewer.ticket_id} conversationId={viewer.conversation_id} active={enabled} refreshKey={revision} openFromReview={viewer.openFromReview} /></section>}
    </aside>}
    </div>
  </section>;
}

export default function TeamsWorkspace(props: TeamsWorkspaceProps) {
  return <TeamsWorkspaceBody key={props.token} {...props} />;
}
