import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import type { TeamOperator, TeamOverview, TeamPage } from "./team-api";
import type { QueuePage } from "./queue-model";
import TicketId from "./TicketId";
import TeamTicketViewer from "./TeamTicketViewer";
import { formatMoscow } from "./moscow-time";
import { initials } from "./workspace-model";
import "./AdminDistribution.css";

type Chat = { ticket_id: string; conversation_id: string; user_id: string; status: string; priority: string; user_name?: string | null; user_login?: string | null; tags?: string[]; updated_at?: string; last_activity_at?: string; sla_breached_at?: string | null; pending_assignee_id?: string | null; pending_assignee_name?: string | null };
type Overview = Omit<TeamOverview, "tickets"> & { tickets: TeamPage<Chat> };
type Assignment = { deferred: boolean; assignee_id: string | null; pending_assignee_id: string | null };
type DialogProps = { title: string; onClose: () => void; busy: boolean; error: string; wide?: boolean; children: ReactNode };
type Props = { token: string; selfId: string; active: boolean; ratingInvalidation: number; Dialog: ComponentType<DialogProps>; onBusyChange: (busy: boolean) => void; onForbidden: (status: number) => void };
type Selection = { chat: Chat; owner: TeamOperator | null; anchor: HTMLElement | null };
type Read<T> = { data?: T; error: string; loading: boolean };
const statuses: Record<string, string> = { NEW: "Без назначения", OPEN: "В работе", AI_PROCESSING: "Обработка ИИ", PENDING_USER: "Ожидает пользователя" };
const presence: Record<string, string> = { ACTIVE: "Активен", LUNCH: "Обед", BREAK: "Перерыв", OFFLINE: "Офлайн" };
const priorities: Record<string, string> = { LOW: "Низкий", NORMAL: "Обычный", HIGH: "Высокий", URGENT: "Срочный" };
const errorStatus = (cause: unknown) => cause instanceof Error && "status" in cause ? Number(cause.status) : 0;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : "Не удалось выполнить запрос";
const nameOf = (operator: TeamOperator) => operator.display_name || operator.email;
const unique = <T,>(items: T[], key: (item: T) => string) => items.filter((item, index) => items.findIndex(other => key(other) === key(item)) === index);

async function request<T>(token: string, path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1/operator${path}`, { signal, method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error?.message || "Не удалось выполнить запрос"), { status: response.status });
  return data as T;
}

function overviewPath(offset: number, includeOffline: boolean, search: string, operatorId?: string, ticketsOffset = 0, ticketsLimit = 20) {
  const query = new URLSearchParams({ limit: "25", offset: String(offset), include_offline: String(operatorId ? true : includeOffline), tickets_limit: String(ticketsLimit), tickets_offset: String(ticketsOffset) });
  if (operatorId) query.set("operator_id", operatorId);
  else if (search) query.set("search", search);
  return `/team/overview?${query}`;
}
const queuePath = (offset: number) => `/queue?tab=queue&group=unassigned&limit=100&offset=${offset}`;

function usePages<T>(token: string, paths: string[], active: boolean, revision: number, onForbidden: Props["onForbidden"]) {
  const key = JSON.stringify(paths);
  const [store, setStore] = useState<{ token: string; map: Record<string, { data?: T; error: string }> }>({ token, map: {} });
  const [retry, setRetry] = useState(0);
  const fresh = useRef(new Map<string, string>());
  useEffect(() => { if (!active) fresh.current.clear(); }, [active]);
  useEffect(() => {
    if (!active) return;
    const list: string[] = JSON.parse(key);
    for (const stored of [...fresh.current.keys()]) if (!list.some(path => stored === `${token} ${path}`)) fresh.current.delete(stored);
    const controller = new AbortController();
    const stamp = `${revision}:${retry}`;
    let running = false;
    const patch = (path: string, value: { data?: T; error: string }) => setStore(previous => {
      const map = previous.token === token ? previous.map : {};
      return { token, map: { ...map, [path]: { ...map[path], ...value } } };
    });
    async function load(all: boolean) {
      if (running || controller.signal.aborted || document.hidden) return;
      const targets = all ? list : list.filter(path => fresh.current.get(`${token} ${path}`) !== stamp);
      if (!targets.length) return;
      running = true;
      try {
        await Promise.all(targets.map(async path => {
          try {
            const data = await request<T>(token, path, controller.signal);
            if (controller.signal.aborted) return;
            fresh.current.set(`${token} ${path}`, stamp);
            patch(path, { data, error: "" });
          } catch (cause) {
            if (controller.signal.aborted) return;
            const status = errorStatus(cause);
            if (status === 401 || status === 403) { controller.abort(); fresh.current.clear(); setStore({ token, map: {} }); onForbidden(status); return; }
            patch(path, { error: messageOf(cause) });
          }
        }));
      } finally { running = false; }
    }
    queueMicrotask(() => void load(false));
    const timer = window.setInterval(() => void load(true), 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, key, active, revision, retry, onForbidden]);
  const map = store.token === token ? store.map : {};
  const reads: Read<T>[] = paths.map(path => ({ data: map[path]?.data, error: map[path]?.error ?? "", loading: !map[path]?.data && !map[path]?.error }));
  return { reads, retry: () => setRetry(value => value + 1) };
}

function contiguous<T>(reads: Read<T>[]) {
  const missing = reads.findIndex(read => !read.data);
  return (missing < 0 ? reads : reads.slice(0, missing)).map(read => read.data!);
}

function ReadStatus({ read, retry }: { read: Read<unknown>; retry: () => void }) {
  return <div className="adist-status" aria-live="polite">{read.error ? <span className="adist-error" role="alert"><span title={read.error}>{read.error}</span><button type="button" onClick={retry}>Повторить</button></span> : read.loading ? <span>Загрузка…</span> : null}</div>;
}

function Presence({ status }: { status: string }) {
  return <span className={`adist-presence adist-presence-${status.toLowerCase()}`}>{presence[status] || "Статус неизвестен"}</span>;
}

function Load({ operator }: { operator: TeamOperator }) {
  const full = operator.open_tickets >= operator.max_active_tickets;
  const ratio = operator.max_active_tickets > 0 ? Math.min(100, Math.round(operator.open_tickets / operator.max_active_tickets * 100)) : 100;
  return <span className={`adist-load${full ? " adist-at-capacity" : ""}`}><span className="adist-load-text">Назначено: <strong>{operator.open_tickets ?? "—"}</strong> / лимит: <strong>{operator.max_active_tickets ?? "—"}</strong></span><span className="adist-meter" aria-hidden="true"><span style={{ width: `${ratio}%` }} /></span></span>;
}

function ChatCard({ chat, action, selected, onOpen }: { chat: Chat; action: string; selected: boolean; onOpen: (anchor: HTMLElement) => void }) {
  const activity = chat.last_activity_at || chat.updated_at;
  return <div className="adist-chat" data-selected={selected ? "true" : undefined} onClick={event => onOpen(event.currentTarget)}>
    <span className="adist-chat-top"><strong>{chat.user_name || chat.user_login || "Пользователь"}</strong><span className="adist-priority" data-priority={chat.priority}>{priorities[chat.priority] || chat.priority}</span></span>
    <span className="adist-chat-id">#<TicketId id={chat.ticket_id} /></span>
    <span className="adist-chat-meta">{statuses[chat.status] || chat.status}{chat.tags?.length ? ` · ${chat.tags.join(" · ")}` : ""}</span>
    {activity && <time>Активность: {formatMoscow(activity)}</time>}
    {chat.sla_breached_at && <span className="adist-at-capacity">SLA нарушен</span>}
    {chat.pending_assignee_id && <small className="adist-pending">Отложено для {chat.pending_assignee_name || chat.pending_assignee_id}</small>}
    <button type="button" className="adist-chat-action" aria-haspopup="dialog" aria-expanded={selected} onClick={event => { event.stopPropagation(); onOpen(event.currentTarget.parentElement as HTMLElement); }}>{action}</button>
  </div>;
}

function OperatorRow({ item, selfId, token, active, revision, onForbidden, selected, onPick }: { item: Overview; selfId: string; token: string; active: boolean; revision: number; onForbidden: Props["onForbidden"]; selected?: string; onPick: (chat: Chat, owner: TeamOperator, anchor: HTMLElement) => void }) {
  const { operator } = item;
  const [offsets, setOffsets] = useState<number[]>([]);
  const paths = offsets.filter(offset => offset < item.tickets.total).map(offset => overviewPath(0, true, "", operator.operator_id, offset));
  const extra = usePages<TeamPage<Overview>>(token, paths, active, revision, onForbidden);
  const pages = [item.tickets, ...contiguous(extra.reads).flatMap(page => page.items[0]?.tickets ? [page.items[0].tickets] : [])];
  const chats = unique(pages.flatMap(page => page.items), chat => chat.ticket_id);
  const last = pages[pages.length - 1];
  const next = (last.offset ?? 0) + (last.limit || last.items.length);
  const failed = extra.reads.find(read => read.error);
  const loading = extra.reads.some(read => read.loading);
  const name = nameOf(operator);
  return <article className="adist-row" aria-label={`Оператор ${name}`}>
    <div className="adist-identity">
      <span className="adist-person"><span className="adist-avatar" aria-hidden="true">{initials(name)}</span><span><strong className="adist-name">{name}{operator.operator_id === selfId ? " · Вы" : ""}</strong><span className="adist-email">{operator.email}</span></span></span>
      <Presence status={operator.presence_status} />
      <Load operator={operator} />
    </div>
    <div className="adist-chats">
      <div className="adist-row-heading"><h4>Активные чаты</h4><span>Показано {chats.length} из {item.tickets.total}</span></div>
      {chats.length > 0 && <div className="adist-chat-grid">{chats.map(chat => <ChatCard key={chat.ticket_id} chat={chat} action="Передать" selected={selected === chat.ticket_id} onOpen={anchor => onPick(chat, operator, anchor)} />)}</div>}
      {!item.tickets.total && <p className="adist-empty">Нет активных чатов</p>}
      {failed && <ReadStatus read={failed} retry={extra.retry} />}
      {last.has_more && next < item.tickets.total && <button type="button" className="adist-load-more" disabled={loading} onClick={() => failed ? extra.retry() : setOffsets(values => [...new Set([...values, next])])}>{loading ? "Загрузка чатов…" : `Ещё чаты · ${name}`}</button>}
    </div>
  </article>;
}

function useAutoLoad(root: RefObject<HTMLElement>, sentinel: RefObject<HTMLElement>, enabled: boolean, load: () => void) {
  useEffect(() => {
    const element = root.current;
    const target = sentinel.current;
    if (!enabled || !element || !target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load(); }, { root: element, rootMargin: "0px 0px 240px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [root, sentinel, enabled, load]);
  return (element: HTMLElement) => { if (enabled && element.clientHeight && element.scrollHeight - element.scrollTop - element.clientHeight < 240) load(); };
}

function candidateLabel(operator: TeamOperator, selfId: string) {
  return `${nameOf(operator)}${operator.operator_id === selfId ? " · Вы" : ""} · ${operator.email} · ${presence[operator.presence_status] || operator.presence_status} · Назначено: ${operator.open_tickets ?? "—"} / лимит: ${operator.max_active_tickets ?? "—"}`;
}

type PopoverProps = { token: string; selfId: string; selection: Selection; target: TeamOperator | null; onTarget: (operator: TeamOperator) => void; priority: string; onPriority: (value: string) => void; pending: boolean; error: string; active: boolean; revision: number; onForbidden: Props["onForbidden"]; onConfirm: () => void; onClose: () => void; onView: () => void; seed: { offline: boolean; operators: TeamOperator[] } | null };
type Place = { top?: number; bottom?: number; left: number; maxHeight: number };

function AssignPopover({ token, selfId, selection, target, onTarget, priority, onPriority, pending, error, active, revision, onForbidden, onConfirm, onClose, onView, seed }: PopoverProps) {
  const { chat, owner, anchor } = selection;
  const transfer = Boolean(owner);
  const title = transfer ? "Передать обращение" : "Назначить обращение";
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [offline, setOffline] = useState(seed?.offline ?? false);
  const [count, setCount] = useState(1);
  const [place, setPlace] = useState<Place | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const latest = useRef({ pending, onClose });
  latest.current = { pending, onClose };
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(draft.trim()); setCount(1); }, 250);
    return () => window.clearTimeout(timer);
  }, [draft]);
  const paths = Array.from({ length: count }, (_, index) => overviewPath(index * 25, offline, search, undefined, 0, 1));
  const pages = usePages<TeamPage<Overview>>(token, paths, active, revision, onForbidden);
  const loaded = contiguous(pages.reads);
  const seeded = !loaded.length && !search && !draft.trim() && seed && seed.offline === offline ? seed.operators : null;
  const people = seeded ?? unique(loaded.flatMap(page => page.items.map(item => item.operator)), operator => operator.operator_id);
  const tail = loaded[loaded.length - 1];
  const canMore = loaded.length === paths.length && Boolean(tail?.has_more);
  const more = useCallback(() => { if (canMore) setCount(value => value === paths.length ? value + 1 : value); }, [canMore, paths.length]);
  const nearEnd = useAutoLoad(list, sentinel, active && canMore, more);
  const moreError = pages.reads.slice(1).find(read => read.error);
  useLayoutEffect(() => {
    function update(event?: Event) {
      if (event?.target instanceof Node && panel.current?.contains(event.target)) return;
      if (!anchor?.isConnected || window.innerWidth <= 760) { setPlace(null); return; }
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(400, window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      const down = below >= 360 || below >= above;
      const maxHeight = Math.max(260, Math.min(620, down ? below : above));
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
      setPlace(down ? { top: Math.max(8, rect.bottom + 6), left, maxHeight } : { bottom: Math.max(8, window.innerHeight - rect.top + 6), left, maxHeight });
    }
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => { window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
  }, [anchor]);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    return () => { const button = anchor?.querySelector<HTMLButtonElement>(".adist-chat-action"); if (button?.isConnected) button.focus({ preventScroll: true }); };
  }, [anchor]);
  useEffect(() => {
    const down = (event: MouseEvent) => {
      const node = event.target as Node;
      if (latest.current.pending || panel.current?.contains(node) || anchor?.contains(node) || (node instanceof Element && node.closest(".ap-backdrop"))) return;
      latest.current.onClose();
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [anchor]);
  const style = place ? { top: place.top, bottom: place.bottom, left: place.left, maxHeight: place.maxHeight } : undefined;
  const full = target ? target.open_tickets >= target.max_active_tickets : false;
  return <div ref={panel} className={`adist-popover${place ? "" : " adist-popover-center"}`} role="dialog" aria-modal="false" aria-label={title} style={style} onKeyDown={event => { if (event.key === "Escape" && !pending) { event.stopPropagation(); onClose(); } }}>
    <header className="adist-pop-header"><div><strong>{title}</strong><span className="adist-pop-id"><TicketId id={chat.ticket_id} copy /></span><small>{chat.user_name || chat.user_login || "Пользователь"} · {owner ? `сейчас у ${nameOf(owner)}` : "без исполнителя"}</small></div><button type="button" className="adist-pop-close" aria-label="Закрыть" disabled={pending} onClick={onClose}>×</button></header>
    {error && <p className="adist-pop-error" role="alert">{error}</p>}
    <div className="adist-pop-filters"><label>Поиск сотрудника<input ref={input} type="search" placeholder="Имя или email" disabled={pending} value={draft} onChange={event => setDraft(event.target.value)} /></label><label className="adist-check"><input type="checkbox" checked={offline} disabled={pending} onChange={event => { setOffline(event.target.checked); setCount(1); }} />Показывать офлайн</label></div>
    <ReadStatus read={pages.reads[0]} retry={pages.retry} />
    <div className="adist-candidates" ref={list} aria-label="Получатели" onScroll={event => nearEnd(event.currentTarget)}>
      {people.map(operator => {
        const current = operator.operator_id === owner?.operator_id;
        const name = nameOf(operator);
        return <button type="button" key={operator.operator_id} className="adist-candidate" aria-label={candidateLabel(operator, selfId)} aria-pressed={target?.operator_id === operator.operator_id} disabled={pending || current || operator.presence_status !== "ACTIVE"} onClick={() => onTarget(operator)}>
          <span className="adist-avatar" aria-hidden="true">{initials(name)}</span>
          <span className="adist-candidate-name"><strong>{name}{operator.operator_id === selfId ? " · Вы" : ""}</strong><small>{current ? "Текущий исполнитель" : operator.email}</small></span>
          <span className="adist-candidate-side"><Presence status={operator.presence_status} /><span className={operator.open_tickets >= operator.max_active_tickets ? "adist-at-capacity" : ""}>{operator.open_tickets}/{operator.max_active_tickets}</span></span>
        </button>;
      })}
      {tail && !people.length && <p className="adist-empty">Сотрудники не найдены.</p>}
      <div ref={sentinel} className="adist-sentinel" aria-hidden="true" />
      {loaded.length < paths.length && !moreError && pages.reads[0]?.data && <p className="adist-more">Загрузка сотрудников…</p>}
      {moreError && <ReadStatus read={moreError} retry={pages.retry} />}
    </div>
    <p className="adist-pop-note">{target ? `Получатель: ${nameOf(target)}. ${full ? "Лимит исчерпан — сервер отложит передачу до свободного места." : "Если лимит исчерпан, сервер отложит передачу."}` : "Выберите сотрудника со статусом «Активен»."}</p>
    <label className="adist-pop-priority">Приоритет чата<select disabled={pending} value={priority} onChange={event => onPriority(event.target.value)}>{Object.entries(priorities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    <div className="adist-pop-actions"><button type="button" className="adist-primary" disabled={pending || !target} onClick={onConfirm}>{transfer ? "Передать" : "Назначить"}</button><button type="button" disabled={pending} onClick={onView}>Открыть переписку</button><button type="button" disabled={pending} onClick={onClose}>Отмена</button></div>
    {pending && <p className="adist-pop-pending" role="status">Сохраняем…</p>}
  </div>;
}

export default function AdminDistribution({ token, selfId, active, ratingInvalidation, Dialog, onBusyChange, onForbidden }: Props) {
  const [includeOffline, setIncludeOffline] = useState(false);
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [pageCount, setPageCount] = useState(1);
  const [queueOffsets, setQueueOffsets] = useState([0]);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [viewer, setViewer] = useState<Selection | null>(null);
  const [target, setTarget] = useState<TeamOperator | null>(null);
  const [priority, setPriority] = useState("NORMAL");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mutation = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ element: HTMLElement; offset: number } | null>(null);
  const live = active && !pending && !viewer;
  const staffPaths = Array.from({ length: pageCount }, (_, index) => overviewPath(index * 25, includeOffline, search));
  const staff = usePages<TeamPage<Overview>>(token, staffPaths, live, revision, onForbidden);
  const staffPages = contiguous(staff.reads);
  const operators = unique(staffPages.flatMap(page => page.items), item => item.operator.operator_id);
  const first = staff.reads[0];
  const staffTail = staffPages[staffPages.length - 1];
  const canLoadMore = staffPages.length === staffPaths.length && Boolean(staffTail?.has_more);
  const loadingMore = staff.reads.slice(1).some(read => read.loading);
  const moreError = staff.reads.slice(1).find(read => read.error);
  const loadMore = useCallback(() => { if (canLoadMore) setPageCount(value => value === staffPaths.length ? value + 1 : value); }, [canLoadMore, staffPaths.length]);
  const nearEnd = useAutoLoad(list, sentinel, live && canLoadMore, loadMore);
  const queue = usePages<QueuePage>(token, queueOffsets.map(queuePath), live, revision, onForbidden);
  const queuePages = contiguous(queue.reads);
  const queueChats: Chat[] = unique(queuePages.flatMap(page => page.tickets ?? []), chat => chat.ticket_id);
  const queueTail = queuePages[queuePages.length - 1];
  const queueNext = queueTail?.has_more ? queueTail.next_offset : null;
  const canQueueMore = queuePages.length === queueOffsets.length && queueNext !== null && queueNext > queueOffsets[queueOffsets.length - 1];
  const queueFailed = queue.reads.find(read => read.error);
  const unassigned = queuePages[0]?.counts?.unassigned;
  const queueGrid = useRef<HTMLDivElement>(null);
  const queueSentinel = useRef<HTMLDivElement>(null);
  const queueMore = useCallback(() => { if (canQueueMore && queueNext !== null) setQueueOffsets(values => values.includes(queueNext) ? values : [...values, queueNext]); }, [canQueueMore, queueNext]);
  const queueNearEnd = useAutoLoad(queueGrid, queueSentinel, live && canQueueMore, queueMore);
  useEffect(() => () => { mutation.current?.abort(); mutation.current = null; }, []);
  useLayoutEffect(() => { anchor.current = null; if (list.current) list.current.scrollTop = 0; }, [search, includeOffline]);
  const capture = useCallback(() => {
    const root = list.current;
    if (!root || !root.clientHeight) return;
    const top = root.getBoundingClientRect().top;
    const element = Array.from(root.querySelectorAll<HTMLElement>(".adist-row, .adist-chat")).find(item => item.getBoundingClientRect().bottom > top);
    anchor.current = element ? { element, offset: element.getBoundingClientRect().top - top } : null;
  }, []);
  useLayoutEffect(() => {
    const root = list.current;
    const saved = anchor.current;
    if (!root || !root.clientHeight) return;
    if (saved?.element.isConnected && root.scrollTop > 0) {
      const delta = saved.element.getBoundingClientRect().top - root.getBoundingClientRect().top - saved.offset;
      if (Math.abs(delta) >= 1) root.scrollTop += delta;
    }
    capture();
  });

  function openPick(chat: Chat, owner: TeamOperator | null, element: HTMLElement | null) {
    if (pending) return;
    setSelection({ chat, owner, anchor: element }); setTarget(null); setPriority(chat.priority); setError("");
  }
  function closePick() { setSelection(null); setTarget(null); setError(""); }
  async function confirmAssign() {
    if (!active || !selection || !target || mutation.current) return;
    const ticket = selection.chat;
    const controller = new AbortController(); mutation.current = controller;
    setPending(true); onBusyChange(true); setError(""); setNotice("");
    try {
      const latest = await request<TeamPage<Overview>>(token, overviewPath(0, true, "", target.operator_id, 0, 1), controller.signal);
      if (controller.signal.aborted) return;
      const eligible = latest.items.find(item => item.operator.operator_id === target.operator_id)?.operator;
      if (!eligible || eligible.presence_status !== "ACTIVE") throw new Error("Сотрудник больше не доступен для назначения. Выберите сотрудника со статусом «Активен».");
      if (priority !== ticket.priority) {
        await request(token, `/tickets/${ticket.ticket_id}/priority`, controller.signal, "PATCH", { priority });
        if (controller.signal.aborted) return;
        setSelection(previous => previous ? { ...previous, chat: { ...previous.chat, priority } } : previous);
      }
      const result = await request<Assignment>(token, `/tickets/${ticket.ticket_id}/assign`, controller.signal, "POST", { assignee_id: target.operator_id });
      if (controller.signal.aborted) return;
      if (typeof result.deferred !== "boolean" || (result.deferred ? !result.pending_assignee_id : !result.assignee_id)) throw new Error("Ответ назначения не подтверждён. Проверьте состояние обращения перед повтором.");
      const targetId = result.deferred ? result.pending_assignee_id : result.assignee_id;
      const name = targetId === target.operator_id ? nameOf(eligible) : targetId;
      setNotice(result.deferred ? `Передача отложена для ${name}. Текущий исполнитель не изменён; передача ожидает свободного места.` : selection.owner ? `Обращение передано: ${name}.` : `Обращение назначено: ${name}.`);
      closePick(); setViewer(null); setRevision(value => value + 1);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(messageOf(cause));
        const status = errorStatus(cause);
        if (status === 401 || status === 403) onForbidden(status);
      }
    } finally {
      if (mutation.current === controller) { mutation.current = null; setPending(false); onBusyChange(false); }
    }
  }

  const resetStaff = () => { setPageCount(1); };
  return <section className="adist" aria-label="Распределение обращений">
    <header className="adist-header"><div><p>УПРАВЛЕНИЕ НАГРУЗКОЙ</p><h2>Распределение</h2><span>Неназначенные обращения и активные чаты сотрудников. Нажмите на чат, чтобы назначить или передать его.</span></div><button type="button" className="adist-refresh" disabled={pending} onClick={() => setRevision(value => value + 1)}>Обновить</button></header>
    <form className="adist-filters" aria-label="Фильтр сотрудников" onSubmit={event => { event.preventDefault(); if (!pending) { setSearch(searchDraft.trim()); resetStaff(); } }}><label>Поиск сотрудника<input type="search" placeholder="Имя или email" disabled={pending} value={searchDraft} onChange={event => setSearchDraft(event.target.value)} /></label><button type="submit" disabled={pending}>Найти сотрудника</button><label className="adist-check"><input type="checkbox" checked={includeOffline} disabled={pending} onChange={event => { setIncludeOffline(event.target.checked); resetStaff(); }} />Показывать офлайн</label></form>
    <div className="adist-notice" aria-live="polite">{notice && <p role="status">{notice}</p>}</div>
    <div className="adist-rows" ref={list} onScroll={event => { capture(); nearEnd(event.currentTarget); }}>
      <section className="adist-row adist-queue" aria-label="Неназначенные обращения">
        <div className="adist-identity"><span className="adist-person"><span className="adist-avatar adist-avatar-queue" aria-hidden="true">!</span><span><strong className="adist-name">Без назначения</strong><span className="adist-email">Серверная очередь</span></span></span><span className="adist-queue-count"><strong>{unassigned ?? "—"}</strong> <small>ожидают</small></span></div>
        <div className="adist-chats">
          <div className="adist-row-heading"><h3>Неназначенные чаты</h3><span>{unassigned === undefined ? "Количество уточняется" : `Показано ${queueChats.length} из ${unassigned}`}</span></div>
          <ReadStatus read={queueFailed ?? queue.reads[0]} retry={queue.retry} />
          {queueChats.length > 0 && <div className="adist-chat-grid" ref={queueGrid} onScroll={event => { event.stopPropagation(); queueNearEnd(event.currentTarget); }}>{queueChats.map(chat => <ChatCard key={chat.ticket_id} chat={chat} action="Назначить" selected={selection?.chat.ticket_id === chat.ticket_id} onOpen={element => openPick(chat, null, element)} />)}<div ref={queueSentinel} className="adist-sentinel adist-grid-sentinel" aria-hidden="true" /></div>}
          {queuePages.length > 0 && !queueChats.length && <p className="adist-empty">Неназначенных обращений нет</p>}
          {queuePages.length < queueOffsets.length && !queueFailed && queuePages.length > 0 && <p className="adist-more">Загрузка обращений…</p>}
        </div>
      </section>
      <section className="adist-staff" aria-label="Сотрудники распределения">
        <div className="adist-results-heading"><h3>{includeOffline ? "Все сотрудники" : "Сотрудники онлайн"}</h3><span>{staffPages[0] ? `Всего: ${staffPages[0].total}` : "Количество уточняется"}</span></div>
        <p className="adist-hint">Действующие учётные записи, включая вашу. {includeOffline ? "Все статусы присутствия." : "Без статуса «Офлайн»; обед и перерыв показаны."} Назначение — только сотрудникам со статусом «Активен». Нагрузка и лимит — данные сервера.</p>
        <ReadStatus read={first} retry={staff.retry} />
        {operators.map(item => <OperatorRow key={item.operator.operator_id} item={item} selfId={selfId} token={token} active={live} revision={revision} onForbidden={onForbidden} selected={selection?.chat.ticket_id} onPick={(chat, owner, element) => openPick(chat, owner, element)} />)}
        {staffPages[0] && !operators.length && <div className="adist-empty"><h4>{search ? "Сотрудники не найдены" : includeOffline ? "Сотрудников нет" : "Нет сотрудников онлайн"}</h4><p>{search ? "Поиск выполняется по имени и email сотрудника." : "Включите показ офлайн или обновите список."}</p></div>}
        <div ref={sentinel} className="adist-sentinel" aria-hidden="true" />
        <div className="adist-more-status" aria-live="polite">{loadingMore && !moreError && <span>Загрузка сотрудников…</span>}{moreError && <span className="adist-error" role="alert"><span>{moreError.error}</span><button type="button" onClick={staff.retry}>Повторить</button></span>}</div>
      </section>
    </div>
    {selection && active && <AssignPopover key={selection.chat.ticket_id} token={token} selfId={selfId} selection={selection} target={target} onTarget={setTarget} priority={priority} onPriority={setPriority} pending={pending} error={error} active={active && !pending} revision={revision} onForbidden={onForbidden} onConfirm={() => void confirmAssign()} onClose={() => { if (!pending) closePick(); }} onView={() => { setViewer(selection); closePick(); }} seed={!search && staffPages.length ? { offline: includeOffline, operators: operators.slice(0, 25).map(item => item.operator) } : null} />}
    {viewer && !selection && active && <Dialog title="Чат обращения" wide busy={false} error="" onClose={() => setViewer(null)}><div className="ap-ticket-viewer"><TeamTicketViewer token={token} ticketId={viewer.chat.ticket_id} conversationId={viewer.chat.conversation_id} active={active} refreshKey={ratingInvalidation} /></div><button type="button" onClick={() => { const current = viewer; setViewer(null); openPick(current.chat, current.owner, null); }}>{viewer.owner ? "Передать сотруднику" : "Назначить сотруднику"}</button></Dialog>}
  </section>;
}