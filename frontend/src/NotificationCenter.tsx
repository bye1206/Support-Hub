import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import TeamTicketViewer from "./TeamTicketViewer";
import NotificationSettings from "./NotificationSettings";
import type { NotificationAlerts } from "./notification-alerts";
import { formatMoscow } from "./moscow-time";
import { hiddenNotificationKinds, notificationText, notificationWindowLimit, type Notification, type NotificationStore } from "./notification-model";
import "./NotificationCenter.css";

export function NotificationBell({ count, open, onClick, mobile = false, unavailable = false }: { count: number | null; open: boolean; onClick: () => void; mobile?: boolean; unavailable?: boolean }) {
  const label = `Уведомления${count === null ? "" : `: непрочитанных ${count}`}${unavailable ? ", счётчик временно недоступен" : ""}`;
  return <button type="button" className={`${mobile ? "icon-button mobile-notification-entry" : "rail-button"} notification-bell${open ? " active" : ""}`} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 17h14l-2-3V9a5 5 0 0 0-10 0v5l-2 3ZM10 20h4M12 2v2" /></svg>
    {count !== null && count > 0 && <span className="notification-badge" aria-hidden="true">{count > 99 ? "99+" : count}</span>}
    {unavailable && <span className="notification-count-error" aria-hidden="true">!</span>}
  </button>;
}

export type NotificationOpenTarget = Pick<Notification, "ticket_id" | "conversation_id"> & { requestId: number };
type Props = { token: string; theme: "light" | "dark"; store: NotificationStore; state: NotificationStore["state"]; alerts?: NotificationAlerts; openTarget?: NotificationOpenTarget | null };
export default function NotificationCenter(props: Props) {
  return <NotificationSession key={props.token} {...props} />;
}
function NotificationSession({ token, theme, store, state, alerts, openTarget }: Props) {
  const [target, setTarget] = useState<Pick<Notification, "ticket_id" | "conversation_id"> | null>(null);
  const externalRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!state.open || !openTarget || externalRequest.current === openTarget.requestId) return;
    externalRequest.current = openTarget.requestId;
    setTarget(openTarget);
  }, [openTarget, state.open]);
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selectedButton = useRef<HTMLButtonElement | null>(null);
  const readFocus = useRef<{ id: string; button: HTMLButtonElement } | null>(null);
  const anchors = useRef<{ id: string; top: number }[]>([]);
  const scroll = useRef(0);
  const titleId = useId(), tabsId = useId();
  const capture = () => {
    if (!list.current || target) return;
    scroll.current = list.current.scrollTop;
    const top = list.current.getBoundingClientRect().top;
    anchors.current = [...list.current.querySelectorAll<HTMLElement>("[data-notification-id]")]
      .filter(row => row.getBoundingClientRect().bottom > top)
      .map(row => ({ id: row.dataset.notificationId!, top: row.getBoundingClientRect().top - top }));
  };
  useLayoutEffect(() => {
    if (!list.current || target || !state.open) return;
    const container = list.current;
    const rows = [...container.querySelectorAll<HTMLElement>("[data-notification-id]")];
    const anchor = anchors.current.find(entry => rows.some(row => row.dataset.notificationId === entry.id));
    if (anchor) {
      const row = rows.find(row => row.dataset.notificationId === anchor.id)!;
      container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.top;
    } else container.scrollTop = scroll.current;
    const pending = readFocus.current;
    if (pending && !pending.button.isConnected) {
      if (document.activeElement === document.body) {
        const row = rows.find(row => row.dataset.notificationId === pending.id) || rows.find(row => row.dataset.notificationId === anchor?.id);
        (row?.querySelector<HTMLButtonElement>(".notification-link") || container).focus({ preventScroll: true });
      }
      readFocus.current = null;
    }
  }, [state.items, state.open, target]);
  useEffect(() => {
    if (!state.open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const roots = [...document.querySelectorAll<HTMLElement>("#root")];
    const original = roots.map(root => ({ root, inert: root.getAttribute("inert"), hidden: root.getAttribute("aria-hidden") }));
    roots.forEach(root => { root.setAttribute("inert", ""); root.setAttribute("aria-hidden", "true"); });
    close.current?.focus({ preventScroll: true });
    const nestedDialog = () => [...(panel.current?.querySelectorAll<HTMLElement>('[role="dialog"]') || [])].find(element => !element.closest("[hidden]"));
    const focusable = () => [...((nestedDialog() || panel.current)?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]') || [])].filter(element => !element.closest("[hidden]") && element.getAttribute("aria-hidden") !== "true");
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && nestedDialog()) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); store.setOpen(false); }
      if (event.key === "Tab") {
        const elements = focusable(), first = elements[0], last = elements[elements.length - 1];
        if (event.shiftKey && (document.activeElement === first || !panel.current?.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !panel.current?.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
      }
    };
    const focus = (event: FocusEvent) => { if (!panel.current?.contains(event.target as Node)) close.current?.focus({ preventScroll: true }); };
    document.addEventListener("keydown", keyboard, true);
    document.addEventListener("focusin", focus);
    return () => {
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("focusin", focus);
      document.body.style.overflow = overflow;
      original.forEach(({ root, inert, hidden }) => {
        if (inert === null) root.removeAttribute("inert"); else root.setAttribute("inert", inert);
        if (hidden === null) root.removeAttribute("aria-hidden"); else root.setAttribute("aria-hidden", hidden);
      });
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [state.open, store]);
  useEffect(() => { if (target && state.open) back.current?.focus({ preventScroll: true }); }, [target, state.open]);
  const filter = (unread: boolean) => {
    if (unread === state.unreadOnly) return;
    setTarget(null); anchors.current = []; scroll.current = 0;
    store.setFilter(unread);
  };
  return createPortal(<div className="app-shell notification-portal" data-theme={theme} hidden={!state.open}>
    <div className="notification-shade" onClick={() => store.setOpen(false)} />
    <section ref={panel} className={`notification-panel${target ? " notification-expanded" : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="notification-header"><div><h2 id={titleId}>{target ? "Просмотр обращения" : "Уведомления"}</h2><p>{target ? "Только чтение · рабочий диалог не изменён" : "Личные события · не очередь обращений"}</p></div><button ref={close} type="button" aria-label="Закрыть уведомления" onClick={() => store.setOpen(false)}>Закрыть</button></header>
      <div className="notification-list-view" hidden={Boolean(target)}>
        {alerts && <NotificationSettings alerts={alerts} />}
        <div className="notification-tabs" role="tablist" aria-label="Фильтр уведомлений" onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const unread = event.key === "End" ? false : event.key === "Home" ? true : !state.unreadOnly;
          filter(unread); document.getElementById(`${tabsId}-${unread}`)?.focus();
        }}>
          {[true, false].map(unread => <button key={String(unread)} id={`${tabsId}-${unread}`} type="button" role="tab" aria-selected={state.unreadOnly === unread} aria-controls={`${tabsId}-list`} tabIndex={state.unreadOnly === unread ? 0 : -1} onClick={() => filter(unread)}>{unread ? "Непрочитанные" : "Все"}</button>)}
        </div>
        <div className="notification-actions"><button type="button" disabled={state.loading} onClick={() => { capture(); store.refresh(); }}>Обновить список</button><button type="button" disabled={state.mutating || !((state.count ?? 0) > 0 || state.items.some(item => !item.read_at))} title="Прочитать все уведомления, полученные до текущего момента" onClick={() => { capture(); void store.markAll(); }}>Прочитать все</button><button type="button" disabled={state.mutating} title="Удалить прочитанные уведомления" onClick={() => { capture(); void store.clearRead(); }}>Очистить</button></div>
        <div className="notification-status" role="status">{state.loading ? "Загрузка…" : state.error ? "Не удалось обновить данные. Повторите попытку." : state.stale ? "Есть новые уведомления. Обновите список." : state.countError ? "Счётчик недоступен. Повторим запрос автоматически." : state.windowed ? `Показаны последние ${notificationWindowLimit} загруженных записей. К началу — «Обновить список».` : "Личные уведомления сохраняются на сервере."}</div>
        {state.error && <div className="notification-error" role="alert">{state.error} {state.loaded && "Показаны ранее загруженные данные."} <button type="button" disabled={state.loading} onClick={() => { capture(); store.refresh(); }}>Повторить</button></div>}
        <div ref={list} id={`${tabsId}-list`} role="tabpanel" aria-labelledby={`${tabsId}-${state.unreadOnly}`} className="notification-list" onScroll={capture} tabIndex={0}>
          {state.loaded && !state.items.some(item => !hiddenNotificationKinds.has(item.kind)) && <p className="notification-empty">{state.unreadOnly ? "Нет непрочитанных уведомлений." : "Уведомлений пока нет."}</p>}
          {state.items.filter(item => !hiddenNotificationKinds.has(item.kind)).map(item => {
            const text = notificationText(item);
            return <article className={`notification-row${item.read_at ? "" : " notification-unread"}`} key={item.id} data-notification-id={item.id}>
              <button type="button" className="notification-link" onClick={event => { capture(); selectedButton.current = event.currentTarget; setTarget(item); if (!item.read_at) void store.markRead(item.id); }}>
                <strong>{text.title}</strong><span>{text.body}</span><span className="notification-ticket">Обращение #{item.ticket_id}</span>
              </button>
              <div className="notification-meta"><time dateTime={item.created_at}>{formatMoscow(item.created_at)}</time><span>{item.read_at ? "Прочитано" : "Не прочитано"}</span><button type="button" className="notification-delete" aria-label="Удалить уведомление" title="Удалить уведомление" disabled={state.mutating} onClick={() => { capture(); void store.remove(item.id); }}>×</button></div>
              {item.resolved_at && <p className="notification-resolved">Проблема устранена</p>}
              {!item.read_at && <button type="button" className="notification-read" disabled={state.mutating} onClick={event => { capture(); readFocus.current = { id: item.id, button: event.currentTarget }; void store.markRead(item.id); }}>Отметить прочитанным</button>}
            </article>;
          })}
          {state.hasMore && <button className="notification-more" type="button" disabled={state.loading} onClick={() => { capture(); store.loadMore(); }}>Загрузить ещё уведомления</button>}
        </div>
      </div>
      {target && <div className="notification-viewer"><button ref={back} type="button" className="notification-back" onClick={() => { setTarget(null); requestAnimationFrame(() => { if (selectedButton.current?.isConnected) selectedButton.current.focus({ preventScroll: true }); else list.current?.focus({ preventScroll: true }); }); }}>Назад к уведомлениям</button><TeamTicketViewer token={token} ticketId={target.ticket_id} conversationId={target.conversation_id} active={state.open} /></div>}
    </section>
  </div>, document.body);
}
