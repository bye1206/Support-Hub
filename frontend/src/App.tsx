import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { RatingBadge } from "./RatingBadge";
import TicketId from "./TicketId";
import { formatMoscow } from "./moscow-time";
import { formatSlaHistoryEvent } from "./sla-history";
import "./App.css";
import { AdminPanel } from "./AdminPanel";
import { Composer } from "./Composer";
import KnowledgeBaseWorkspace from "./KnowledgeBaseWorkspace";
import HistoryWorkspace from "./HistoryWorkspace";
import TeamsWorkspace from "./TeamsWorkspace";
import NotificationCenter, { NotificationBell, type NotificationOpenTarget } from "./NotificationCenter";
import { useNotifications } from "./notification-model";
import { useNotificationAlerts, type NotificationAlertEvent } from "./notification-alerts";
import OperatorIdle from "./operator-idle";
import UserDetailsDialog, { type AdInfo, type UserDetailsTarget } from "./UserDetailsDialog";
import UserInteractionRatings, { InteractionResolveDialog } from "./UserInteractionRatings";
import { attachmentBlob, KB_LIVE_EVENT, type KbArticle } from "./knowledge-base-model";
import { TicketRow } from "./TicketRow";
import { useQueue } from "./queue-model";
import { Timeline } from "./Timeline";
import {
  ago,
  initials,
  mergeMessages,
  type Message,
  shortFio,
  shortId,
  statusName,
  type MessageAttachmentInfo,
  type SlaHistoryEvent,
  type Ticket,
} from "./workspace-model";
type Note = {
  note_id: string;
  conversation_id: string;
  author_id?: string | null;
  author_name?: string | null;
  body: string;
  created_at: string;
};

// Owner (2026-11-19): the status card carries a one-line human hint so the
// state of the dialog is obvious without decoding the status name.

// Owner (2026-11-19): per-status durations for the SLA modal — computed
// from the transition history; the last interval is open while the ticket
// is not terminal.
const slaDurationRows = (events: SlaHistoryEvent[], currentStatus: string) => {
  const statusEvents = events
    .filter((event) => event.kind === "status")
    .sort(
      (a, b) =>
        new Date(a.changed_at).getTime() - new Date(b.changed_at).getTime(),
    );
  const durations = new Map<string, number>();
  const push = (status: string, from: number, to: number) => {
    if (to <= from) return;
    durations.set(status, (durations.get(status) ?? 0) + (to - from));
  };
  statusEvents.forEach((event, index) => {
    const from = new Date(event.changed_at).getTime();
    const next = statusEvents[index + 1];
    const to = next
      ? new Date(next.changed_at).getTime()
      : ["RESOLVED", "CLOSED"].includes(event.to_status ?? "")
        ? from
        : Date.now();
    push(event.to_status ?? "", from, to);
  });
  if (!statusEvents.length && currentStatus) {
    // A ticket may have no transitions yet (NEW): count from creation —
    // not available here, so show zero state via empty rows list.
    return [];
  }
  return [...durations.entries()]
    .map(([status, ms]) => ({ status, duration: fmtDuration(ms) }))
    .sort((a, b) => b.duration.localeCompare(a.duration));
};

// Owner (2026-11-19): shared download for read-only history lists — the
// auth header is required, so the blob is fetched here.
type Colleague = {
  operator_id: string;
  display_name: string | null;
  email: string;
  presence_status?: string;
  avg_rating?: number | null;
};
const adRefreshErrors: Record<string, string> = {
  not_configured: "AD не подключён: нет сервисной учётки",
  no_identity: "Нет логина для поиска в AD",
  not_found: "Не найден в AD — проверьте логин в Тэге",
  unavailable: "AD недоступен, попробуйте позже",
};
type TeamMember = {
  operator_id: string;
  display_name: string | null;
  email: string;
  presence_status: "ACTIVE" | "LUNCH" | "BREAK" | "OFFLINE";
  presence_since: string;
  open_tickets: number;
  max_active_tickets: number;
  avg_rating?: number | null;
};
const presenceLabels = {
  ACTIVE: "Активен",
  LUNCH: "Обед",
  BREAK: "Перерыв",
  OFFLINE: "Офлайн",
} as const;
type Presence = keyof typeof presenceLabels;
type Credentials = { token: string };
type Category = {
  category_id: string;
  name: string;
  parent_id: string | null;
  is_active: boolean;
};
type AssignmentEvent = {
  action: string;
  actor_id: string | null;
  actor_name?: string | null;
  assignee_id: string | null;
  assignee_name?: string | null;
  // Owner (2026-11-25): specialist invite/leave events.
  specialist_name?: string | null;
  created_at: string;
};
// Shared move renderer: the details panel (3 last), the full moves modal
// and the history page all speak the same wording.
const moveText = (event: AssignmentEvent, fallbackName: (id: string) => string) => {
  if (event.action === "specialist.invited")
    return `${event.actor_name || "Оператор"} пригласил ${
      event.specialist_name || "коллегу"
    } специалистом`;
  if (event.action === "specialist.left")
    return `${event.specialist_name || event.actor_name || "Специалист"} покинул чат`;
  if (event.action === "handoff.accepted") return "Принято у ИИ";
  if (event.action === "ticket.assignment_queued")
    return `Отложено: ожидает места у ${
      event.assignee_name || fallbackName(event.assignee_id || "")
    }`;
  if (event.assignee_id)
    return `Назначено оператору ${
      event.assignee_name || fallbackName(event.assignee_id)
    }`;
  return "Снято назначение";
};
type TicketTag = { tag_id: string; name: string };
type OperatorProfile = {
  operator_id: string;
  email: string;
  display_name: string;
  role: string;
  avg_rating?: number | null;
};
type Theme = "light" | "dark";
function ThemeIcon({ theme }: { theme: Theme }) {
  return theme === "dark" ? (
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 15.3A8.4 8.4 0 0 1 8.7 3.8 8.5 8.5 0 1 0 20.2 15.3Z" /><path d="M16.5 3.5v4M14.5 5.5h4" /></svg>
  ) : (
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3 11.3 1.42 1.42" /></svg>
  );
}
const readCredentials = (): Credentials => {
  try {
    const parsed = JSON.parse(sessionStorage.getItem("support-hub-operator") || "null");
    return typeof parsed?.token === "string" ? { token: parsed.token } : { token: "" };
  } catch {
    return { token: "" };
  }
};
const fmtDuration = (ms: number) => {
  const total = Math.floor(ms / 60000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return hours > 0 ? `${hours} ч ${minutes} мин` : `${minutes} мин`;
};
async function api<T>(
  path: string,
  auth: Credentials,
  init?: RequestInit,
): Promise<T> {
  const signal = init?.signal;
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  void aborted.catch(() => undefined);
  const onAbort = () => rejectAbort(new DOMException("Aborted", "AbortError"));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let response: Response;
  try {
    response = await Promise.race([
      fetch(`/api/v1/operator${path}`, {
        ...init,
        headers: {
          // FormData sets its own multipart boundary — never pre-set JSON.
          ...(init?.body && !(init.body instanceof FormData)
            ? { "Content-Type": "application/json" }
            : {}),
          Authorization: `Bearer ${auth.token}`,
          ...init?.headers,
        },
      }),
      aborted,
    ]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (!response.ok) {
    if (response.status === 401 && readCredentials().token === auth.token) {
      // The session is gone (expired / backend restart): back to sign-in.
      sessionStorage.removeItem("support-hub-operator");
      window.location.reload();
      throw Error("Сессия истекла — войдите заново");
    }
    let msg = `Ошибка ${response.status}`;
    try {
      const body = await response.json();
      msg = body?.error?.message || body?.detail || msg;
    } catch {
      /* no response body */
    }
    throw Object.assign(Error(msg), { status: response.status });
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
const CHAT_LOAD_TIMEOUT_MS = 15000;
// Normal chat opens use the server's 24-hour organizational-card cache;
// the browser cache expires after five minutes so it cannot extend the AD TTL.
const AD_INFO_CACHE_MS = 300000;
// Owner (2026-12-09): clicking a details row copies its value (operator
// request) — clipboard API first, hidden-textarea fallback like TicketId.
async function copyPlain(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // fall through to the textarea fallback
  }
  const buffer = document.createElement("textarea");
  buffer.value = text;
  buffer.className = "ticket-id-copy-buffer";
  document.body.append(buffer);
  try {
    buffer.select();
    if (!document.execCommand?.("copy")) throw new Error("copy failed");
  } finally {
    buffer.remove();
  }
}
function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError";
}
function bindSignal(parent: AbortSignal, timeoutMs = CHAT_LOAD_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onParent = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener("abort", onParent);
  return {
    signal: controller.signal,
    stop() {
      window.clearTimeout(timer);
      parent.removeEventListener("abort", onParent);
    },
  };
}
function createWorkspaceRequests(auth: Credentials) {
  const entries = new Map<string, { value?: unknown; expires: number; pending?: Promise<unknown>; signal?: AbortSignal }>();
  return {
    async get<T>(path: string, ttl = 0, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const cached = entries.get(path);
      if (cached && cached.expires > Date.now() && cached.value !== undefined) return cached.value as T;
      if (cached?.pending && (!signal || cached.signal === signal)) return cached.pending as Promise<T>;
      const entry: { value?: unknown; expires: number; pending?: Promise<unknown>; signal?: AbortSignal } = { expires: 0, signal };
      entries.set(path, entry);
      const limited = signal ? bindSignal(signal) : null;
      const pending = api<T>(path, auth, limited ? { signal: limited.signal } : undefined).finally(() => limited?.stop()).then((value) => {
        if (entries.get(path) === entry) {
          if (ttl) {
            entry.value = value;
            entry.expires = Date.now() + ttl;
            entry.pending = undefined;
          } else entries.delete(path);
        }
        return value;
      }, (cause: unknown) => {
        if (entries.get(path) === entry) entries.delete(path);
        throw cause;
      });
      if (signal) signal.addEventListener("abort", () => {
        if (entries.get(path) === entry) entries.delete(path);
      }, { once: true });
      entry.pending = pending;
      return pending;
    },
    set(path: string, value: unknown, ttl: number) {
      entries.set(path, { value, expires: Date.now() + ttl });
    },
    invalidate(path?: string) {
      if (path) entries.delete(path);
      else entries.clear();
    },
  };
}

function retainEqual<T>(previous: T, next: T): T {
  return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

function queueRowTop(element: HTMLElement): number {
  const transform = window.getComputedStyle(element).transform;
  const translation = transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : 0;
  return element.getBoundingClientRect().top - translation;
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(() =>
    typeof localStorage !== "undefined" &&
    localStorage.getItem("support-hub-theme") === "dark" ? "dark" : "light",
  ),
    [auth, setAuth] = useState<Credentials>(readCredentials),
    [draftLogin, setDraftLogin] = useState(""),
    [draftPassword, setDraftPassword] = useState(""),
    [signingIn, setSigningIn] = useState(false),
    [colleagues, setColleagues] = useState<Colleague[]>([]),
    [team, setTeam] = useState<TeamMember[]>([]),
    [teamOpen, setTeamOpen] = useState(false),
    [teamVisited, setTeamVisited] = useState(false),
    [teamRefreshKey, setTeamRefreshKey] = useState(0),
    [profileMenuOpen, setProfileMenuOpen] = useState(false),
    [transferOpen, setTransferOpen] = useState(false),
    [transferConfirm, setTransferConfirm] = useState<Colleague | null>(null),
    [movesOpen, setMovesOpen] = useState(false),
    // Owner (2026-11-19): the SLA modal — status history + per-status
    // durations, opened by clicking the SLA card.
    // Owner (2026-11-19): the SLA modal works for any ticket (history too).
    [slaTicket, setSlaTicket] = useState<Ticket | null>(null),
    [slaEvents, setSlaEvents] = useState<SlaHistoryEvent[]>([]),
    [userHistoryKey, setUserHistoryKey] = useState<string | null>(null),
    [userHistoryScopes, setUserHistoryScopes] = useState<{ userId: string; ticketId: string }[]>([]),
    [sessionOpen, setSessionOpen] = useState(false),
    [selectedId, setSelectedId] = useState<string | null>(null),
    [current, setCurrent] = useState<Ticket | null>(null),
    [operatorId, setOperatorId] = useState(""),
    [operatorRole, setOperatorRole] = useState<"OPERATOR" | "SUPERVISOR" | "ADMIN">("OPERATOR"),
    [adminOpen, setAdminOpen] = useState(false),
    [profile, setProfile] = useState<OperatorProfile | null>(null),
    [categories, setCategories] = useState<Category[]>([]),
    [assignmentHistory, setAssignmentHistory] = useState<AssignmentEvent[]>([]),

    [ticketTags, setTicketTags] = useState<TicketTag[]>([]),
    [adInfo, setAdInfo] = useState<AdInfo | null>(null),
    // Owner (2026-11-18): until the AD card for the CURRENT ticket arrives,
    // the header shows a skeleton instead of flashing the short queue name.
    [adInfoReadyFor, setAdInfoReadyFor] = useState<string | null>(null),
    // Owner (2026-11-18): while a freshly selected ticket is loading, the
    // details panel shows "Загрузка…" instead of the PREVIOUS ticket's data.
    [detailsStale, setDetailsStale] = useState(false),
    [adPhotos, setAdPhotos] = useState<Record<string, string>>({}),
    // Owner report (2026-11-20): when AD keeps no photo the avatar falls
    // back to the Tag profile image.
    [tagAvatars, setTagAvatars] = useState<Record<string, string>>({}),
    [opPhoto, setOpPhoto] = useState<string | null>(null),
    [notes, setNotes] = useState<Note[]>([]),
    [historyPage, setHistoryPage] = useState(false),
    [historyVisited, setHistoryVisited] = useState(false),
    [resolveOpen, setResolveOpen] = useState<{ ticketId: string; userId: string; token: string } | null>(null),
    [kbHints, setKbHints] = useState<KbArticle[]>([]),
    [kbLibraryOpen, setKbLibraryOpen] = useState(false),
    [kbVisited, setKbVisited] = useState(false),
    [interactionRevisions, setInteractionRevisions] = useState<Record<string, number>>({}),
    [interactionReady, setInteractionReady] = useState(0),

    [queueTab, setQueueTab] = useState<"mine" | "queue">("mine"),
    [queueGroup, setQueueGroup] = useState("all"),
    [userDetails, setUserDetails] = useState<(UserDetailsTarget & { token: string; initialTab?: "profile" | "interaction" }) | null>(null),
    [adRefreshing, setAdRefreshing] = useState(false),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [toast, setToast] = useState(""),
    [mobile, setMobile] = useState<"queue" | "conversation" | "details">(
      "queue",
    ),
    [details, setDetails] = useState(true);
  useEffect(() => {
    setHistoryPage(false);
    setHistoryVisited(false);
    setTeamOpen(false);
    setTeamVisited(false);
    setTeamRefreshKey(0);
    setUserHistoryKey(null);
    setUserHistoryScopes([]);
    setUserDetails(null);
    setInteractionRevisions({});
    setInteractionReady(0);
  }, [auth.token]);
  useEffect(() => { setResolveOpen(null); }, [selectedId, auth.token]);
  const notifications = useNotifications(auth.token);
  const [alertIdentity, setAlertIdentity] = useState<{ token: string; operatorId: string } | null>(null);
  const [notificationTarget, setNotificationTarget] = useState<(NotificationOpenTarget & { token: string }) | null>(null);
  const alertRequest = useRef(0);
  const openAlert = useCallback((event: NotificationAlertEvent) => {
    if (event.ticket_id && event.conversation_id) {
      setNotificationTarget({ ticket_id: event.ticket_id, conversation_id: event.conversation_id, requestId: ++alertRequest.current, token: auth.token });
    }
    notifications.store.setOpen(true);
  }, [auth.token, notifications.store]);
  const alerts = useNotificationAlerts(alertIdentity?.token === auth.token ? alertIdentity.operatorId : null, auth.token, openAlert);
  const notifyAlert = alerts.notify;
  const [queueUnseen, setQueueUnseen] = useState<ReadonlySet<string>>(() => new Set());
  const queueViewRef = useRef(true);
  useEffect(() => { setQueueUnseen(new Set()); }, [auth.token]);
  const queueUnseenView = !historyPage && userHistoryKey === null && !adminOpen && !kbLibraryOpen && !teamOpen;
  queueViewRef.current = queueUnseenView;
  useEffect(() => {
    if (queueUnseenView) setQueueUnseen(previous => previous.size ? new Set() : previous);
  }, [queueUnseenView]);
  const notificationStoreRef = useRef(notifications.store);
  notificationStoreRef.current = notifications.store;
  const requests = useMemo(() => createWorkspaceRequests({ token: auth.token }), [auth.token]);
  const requestScope = useRef(0);
  const ticketRequest = useRef(0);
  const mutationVersions = useRef(new Map<string, number>());
  const currentRef = useRef(current);
  currentRef.current = current;
  const messageRefresh = useRef<{ id: string; scope: number; selection: number; queued: boolean } | null>(null);
  const metadataRefresh = useRef<{ id: string; scope: number; selection: number; queued: boolean } | null>(null);
  const syncTicketQueued = useRef(false);
  const selectionVersion = useRef(0);
  const chatAbort = useRef(new AbortController());
  const replaceChatRequest = () => {
    chatAbort.current.abort();
    chatAbort.current = new AbortController();
  };
  const kbVersion = useRef(0);
  const scrollEntries = useRef<{ ticketId: string | null; ids: Set<string> }>({ ticketId: null, ids: new Set() });
  useEffect(() => {
    replaceChatRequest();
    requestScope.current++;
    mutationVersions.current.clear();
    setCurrent(null);
    currentIdRef.current = null;
    detailsTicketRef.current = null;
    setNotes([]);
    setAssignmentHistory([]);
    setTicketTags([]);
    setOperatorId("");
    operatorIdRef.current = null;
    adInfoReadyRef.current = null;
    adUserRef.current = null;
    setAdInfo(null);
    setAdInfoReadyFor(null);
    return () => {
      chatAbort.current.abort();
      requestScope.current++;
      ticketRequest.current++;
      syncInFlight.current = null;
      syncQueued.current = false;
      syncTicketQueued.current = false;
      messageRefresh.current = null;
      metadataRefresh.current = null;
    };
  }, [requests]);
  const [ratingInvalidation, setRatingInvalidation] = useState(0);
  const invalidateRatings = useRef<() => void>(() => {});
  const reloadProfile = useRef<() => void>(() => {});
  const resolveTargetRef = useRef(resolveOpen);
  resolveTargetRef.current = resolveOpen;
  const interactionUsers = useRef(new Set<string>());
  interactionUsers.current = new Set([current?.user_id, userDetails?.userId].filter((value): value is string => Boolean(value)));
  const interactionRefreshKey = (userId: string) => `${interactionReady}:${interactionRevisions[userId] ?? 0}`;
  const conversationDropZone = useRef<HTMLElement>(null);
  const socket = useRef<WebSocket | null>(null),
    retry = useRef<number>(),
    history = useRef<HTMLDivElement>(null),

    selectedRef = useRef<string | null>(null),
    adPhotosRef = useRef<Record<string, string>>({}),
    tagAvatarsRef = useRef<Record<string, string>>({});
  // Perf round (2026-11-17): WS event bursts coalesce into one sync.
  const syncInFlight = useRef<Promise<void> | null>(null),
    syncQueued = useRef(false),
    syncRef = useRef<() => void>(() => {}),
    syncTimer = useRef(0),
    // Guards the async AD card against overwriting a switched-away ticket.
    adUserRef = useRef<string | null>(null),
    adInfoReadyRef = useRef<string | null>(null),
    detailsTicketRef = useRef<string | null>(null),
    // Mirror of the queue for WS handlers (toasts need ticket names).
    ticketsRef = useRef<Ticket[]>([]),
    // Owner (2026-11-18): the queue view hides chats that got assigned to
    // someone else (AI handoff, auto-route, another operator's claim) —
    // the open dialog must close in that case too.
    operatorIdRef = useRef<string | null>(null),
    // History scroll behavior (owner 2026-11-17): keep the viewport pinned
    // to the bottom while reading the tail; never reset it mid-read.
    currentIdRef = useRef<string | null>(null),
    stickToBottom = useRef(true);
  const scheduleSync = useCallback((includeTicket = true) => {
    syncTicketQueued.current ||= includeTicket;
    if (syncInFlight.current) {
      syncQueued.current = true;
      return;
    }
    if (syncTimer.current) return;
    syncTimer.current = window.setTimeout(() => {
      syncTimer.current = 0;
      syncRef.current();
    }, 400);
  }, []);
  const ready = Boolean(auth.token);
  const meEntry = team.find((member) => member.operator_id === operatorId);
  const presence: Presence = meEntry?.presence_status ?? "ACTIVE";
  const presenceSince = meEntry?.presence_since ?? null;
  const closeForIdleWarning = () => {
    notifications.store.setOpen(false);
    setUserDetails(null);
    setResolveOpen(null);
    setSlaTicket(null);
    setSessionOpen(false);
  };
  const expireIdleSession = () => {
    if (readCredentials().token !== auth.token) return;
    sessionStorage.removeItem("support-hub-operator");
    setAuth({ token: "" });
    setProfile(null);
    setProfileMenuOpen(false);
    setError("Сессия истекла — войдите заново");
  };
  const [nowTs, setNowTs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);
  // Owner report (2026-11-23): a colleague who just went ACTIVE appeared in
  // the team/transfer lists up to 30 s later (team polled every 30 s,
  // colleagues only on page load). Both lists now ride one 5 s poll with an
  // overlap guard; hidden tabs skip the roundtrip.
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    let inFlight = false;
    let queued = false;
    let profilePending = true;
    let invalidationPending = false;
    const load = () => {
      if (inFlight || signal.aborted) return;
      inFlight = true;
      void Promise.resolve().then(async () => {
        if (signal.aborted) return;
        const refreshProfile = profilePending;
        profilePending = false;
        queued = false;
        if (invalidationPending) {
          invalidationPending = false;
          setRatingInvalidation((value) => value + 1);
        }
        await Promise.all([
          api<{ team: TeamMember[] }>("/team", auth, { signal })
            .then((data) => {
              if (signal.aborted) return;
              const members = data.team ?? [];
              setTeam(members);

            })
            .catch(() => {}),
          api<{ colleagues: Colleague[] }>("/colleagues", auth, { signal })
            .then((data) => !signal.aborted && setColleagues(data.colleagues ?? []))
            .catch(() => {}),
          refreshProfile ? api<OperatorProfile>("/me", auth, { signal })
            .then((data) => {
              if (signal.aborted) return;
              setProfile(data);
              setOperatorId(data.operator_id);
              setAlertIdentity({ token: auth.token, operatorId: data.operator_id });
              if (["OPERATOR", "SUPERVISOR", "ADMIN"].includes(data.role))
                setOperatorRole(data.role as "OPERATOR" | "SUPERVISOR" | "ADMIN");
              if (data.role !== "ADMIN") setAdminOpen(false);
            })
            .catch((cause) => {
              if (signal.aborted) return;
              const status = cause instanceof Error && "status" in cause ? Number(cause.status) : 0;
              if (status === 401 || status === 403) {
                controller.abort();
                sessionStorage.removeItem("support-hub-operator");
                setAdminOpen(false);
                setProfile(null);
                setAuth({ token: "" });
                setError("Учётная запись отключена");
                return;
              }
              setError(cause instanceof Error ? cause.message : "Не удалось определить оператора");
            }) : Promise.resolve(),
        ]);
      }).finally(() => {
        inFlight = false;
        if (queued && !signal.aborted) load();
      });
    };
    invalidateRatings.current = () => {
      profilePending = true;
      invalidationPending = true;
      queued = true;
      load();
    };
    reloadProfile.current = () => {
      profilePending = true;
      queued = true;
      load();
    };
    load();
    const stagger = [...auth.token].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 4000;
    const id = window.setInterval(() => {
      if (!document.hidden) load();
    }, 15000 + stagger);
    return () => {
      controller.abort();
      invalidateRatings.current = () => {};
      reloadProfile.current = () => {};
      window.clearInterval(id);
    };
  }, [auth, ready]);
  useEffect(() => {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem("support-hub-theme", theme);
  }, [theme]);
  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    currentIdRef.current = current?.ticket_id ?? null;
  }, [current]);
  useEffect(() => {
    operatorIdRef.current = operatorId;
  }, [operatorId]);
  const updateKbHints = useCallback((articles: KbArticle[]) => {
    kbVersion.current++;
    requests.set("/kb", { articles }, 300000);
    setKbHints((previous) => retainEqual(previous, articles.filter((article) => article.is_active !== false)));
  }, [requests]);
  const queueScroll = useRef<HTMLDivElement>(null);
  const queueAnchor = useRef<{ rows: { element: HTMLElement; offset: number }[]; top: number } | null>(null);
  const captureQueueScroll = useCallback(() => {
    const el = queueScroll.current;
    if (!el || !el.clientHeight) return;
    const top = el.getBoundingClientRect().top + el.clientTop;
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".ticket-row"));
    const first = rows.findIndex(row => queueRowTop(row) + row.getBoundingClientRect().height > top);
    const ordered = first < 0 ? rows : [...rows.slice(first), ...rows.slice(0, first).reverse()];
    queueAnchor.current = {
      rows: ordered.map(element => ({ element, offset: queueRowTop(element) - top })),
      top: el.scrollTop,
    };
  }, []);
  const queue = useQueue(requests, ready, queueTab, queueGroup, captureQueueScroll);
  const { refresh: refreshQueue } = queue;
  useLayoutEffect(() => {
    queueAnchor.current = null;
    if (queueScroll.current) queueScroll.current.scrollTop = 0;
  }, [requests, queueTab, queueGroup]);
  useLayoutEffect(() => {
    const el = queueScroll.current;
    const anchor = queueAnchor.current;
    if (!el || !anchor || !el.clientHeight) return;
    const row = anchor.rows.find(item => el.contains(item.element));
    if (row) {
      const delta = queueRowTop(row.element) - el.getBoundingClientRect().top - el.clientTop - row.offset;
      if (Math.abs(delta) >= 1) el.scrollTop += delta;
    } else el.scrollTop = anchor.top;
    captureQueueScroll();
  }, [queue.tickets, teamOpen, historyPage, userHistoryKey, kbLibraryOpen, mobile, captureQueueScroll]);
  useEffect(() => {
    ticketsRef.current = queue.tickets;
  }, [queue.tickets]);
  const loadQueue = useCallback(async () => {
    if (!ready) return;
    const scope = requestScope.current;
    try {
      await refreshQueue();
      if (scope !== requestScope.current) return;
      // Owner (2026-11-23, plan item 8): knowledge base for the composer
      // hints — a nicety, never a failure. Feeds kbHints ONLY; the KB
      // page list is managed by the page itself.
      const version = kbVersion.current;
      void requests.get<{ articles: KbArticle[] }>("/kb", 300000)
        .then((kb) => {
          if (scope === requestScope.current && version === kbVersion.current)
            setKbHints((previous) => retainEqual(previous, (kb.articles ?? []).filter((article) => article.is_active !== false)));
        })
        .catch(() => undefined);
    } catch (e) {
      if (scope === requestScope.current)
        setError(e instanceof Error ? e.message : "Не удалось загрузить очередь");
    }
  }, [requests, ready, refreshQueue]);
  // Owner report (2026-11-20): when AD keeps no photo the avatar falls back
  // to the Tag profile image (the same picture the colleague sees in chat).
  const ensureTagAvatar = useCallback(async (userId: string, signal?: AbortSignal) => {
    if (tagAvatarsRef.current[userId] || signal?.aborted) return;
    const scope = requestScope.current;
    try {
      const response = await fetch(`/api/v1/operator/users/${userId}/tag-avatar`, {
        headers: { Authorization: `Bearer ${auth.token}` },
        signal,
      });
      if (!response.ok || signal?.aborted) return;
      const blob = await response.blob();
      if (scope !== requestScope.current || signal?.aborted) return;
      tagAvatarsRef.current[userId] = URL.createObjectURL(blob);
      setTagAvatars({ ...tagAvatarsRef.current });
    } catch {
      // no Tag avatar either — initials stay
    }
  }, [auth.token]);
  const loadAdInfo = useCallback(async (userId: string, isCurrent: () => boolean, signal?: AbortSignal) => {
    // Employee card (P-29): graceful degradation - on any failure the
    // details panel shows the plain user block.
    // Perf/UX (2026-11-17): a slow answer for the PREVIOUS ticket must not
    // overwrite the card of the currently selected one.
    try {
      const info = await requests.get<AdInfo>(`/users/${userId}/ad-info`, AD_INFO_CACHE_MS, signal);
      if (!isCurrent() || adUserRef.current !== userId) return;
      setAdInfo(info);
      adInfoReadyRef.current = userId;
      setAdInfoReadyFor(userId);
      if (info.available && info.photo_url && !adPhotosRef.current[userId]) {
        const response = await fetch(info.photo_url, {
          headers: { Authorization: `Bearer ${auth.token}` },
          signal,
        });
        if (response.ok && !signal?.aborted) {
          const blob = await response.blob();
          if (!isCurrent() || signal?.aborted) return;
          adPhotosRef.current[userId] = URL.createObjectURL(blob);
          setAdPhotos({ ...adPhotosRef.current });
        }
      }
      if (!adPhotosRef.current[userId]) void ensureTagAvatar(userId, signal);
    } catch (cause) {
      if (isAbortError(cause) || !isCurrent()) return;
      if (adUserRef.current === userId) {
        setAdInfo(null);
        adInfoReadyRef.current = userId;
        setAdInfoReadyFor(userId);
      }
      void ensureTagAvatar(userId, signal);
    }
  }, [requests, auth.token, ensureTagAvatar]);
  // Owner (2026-11-17): manual refresh — bypasses the 24h cache so a
  // promoted / moved / renamed employee shows up immediately.
  const refreshAdInfo = async (userId: string) => {
    if (adRefreshing) return;
    const scope = requestScope.current;
    const selection = selectionVersion.current;
    const isCurrent = () => scope === requestScope.current && selection === selectionVersion.current && adUserRef.current === userId;
    setAdRefreshing(true);
    try {
      const info = await api<AdInfo>(
        `/users/${userId}/ad-info?force=true`,
        auth,
        { signal: chatAbort.current.signal },
      );
      requests.set(`/users/${userId}/ad-info`, info, AD_INFO_CACHE_MS);
      if (!isCurrent()) return;
      setAdInfo(info);
      // Owner (2026-11-20): success only when AD actually returned a card;
      // otherwise say WHY nothing changed.
      setToast(
        info.available && !info.refresh_error
          ? "Данные обновлены из AD"
          : adRefreshErrors[info.refresh_error ?? ""] ??
              "AD не вернул данные",
      );
      if (info.available && info.photo_url && !adPhotosRef.current[userId]) {
        const response = await fetch(info.photo_url, {
          headers: { Authorization: `Bearer ${auth.token}` },
          signal: chatAbort.current.signal,
        });
        if (response.ok && !chatAbort.current.signal.aborted) {
          const blob = await response.blob();
          if (!isCurrent()) return;
          adPhotosRef.current[userId] = URL.createObjectURL(blob);
          setAdPhotos({ ...adPhotosRef.current });
        }
      }
      if (!adPhotosRef.current[userId]) void ensureTagAvatar(userId, chatAbort.current.signal);
    } catch (e) {
      if (isCurrent() && !isAbortError(e)) setError(e instanceof Error ? e.message : "Не удалось обновить из AD");
    } finally {
      if (scope === requestScope.current) setAdRefreshing(false);
    }
  };
  const loadTicket = useCallback(
    async (id: string, includeSidebar = true) => {
      if (!ready || selectedRef.current !== id) return;
      const request = ++ticketRequest.current;
      const mutation = mutationVersions.current.get(id);
      const scope = requestScope.current;
      const selection = selectionVersion.current;
      const isCurrent = () => scope === requestScope.current &&
        request === ticketRequest.current && selection === selectionVersion.current && selectedRef.current === id;
      // Owner (2026-11-17): a background refresh of the OPEN ticket must not
      // flash the loading state — that collapsed the history and threw the
      // scroll to the top on every incoming message.
      if (currentIdRef.current !== id) setLoading(true);
      const switching = detailsTicketRef.current !== id;
      detailsTicketRef.current = id;
      if (switching) setDetailsStale(true);
      const parent = chatAbort.current.signal;
      try {
        const ticket = await requests.get<Ticket>(`/tickets/${id}`, 0, parent);
        if (!isCurrent() || mutation !== mutationVersions.current.get(id)) return;
        const reassigned = ticket.assignee_id && operatorIdRef.current &&
          ticket.assignee_id !== operatorIdRef.current && !ticket.is_specialist;
        if (["RESOLVED", "CLOSED"].includes(ticket.status) && !reassigned && resolveTargetRef.current?.ticketId === id) return;
        if (["RESOLVED", "CLOSED"].includes(ticket.status) || reassigned) {
          selectionVersion.current++;
          replaceChatRequest();
          selectedRef.current = null;
          setSelectedId(null);
          setCurrent(null);
          setNotes([]);
          setLoading(false);
          setDetailsStale(false);
          setToast(reassigned ? "Обращение взял другой оператор" : "Диалог закрыт");
          return;
        }
        adUserRef.current = ticket.user_id;
        if (adInfoReadyRef.current !== ticket.user_id) setAdInfoReadyFor(null);
        currentIdRef.current = id;
        setCurrent((previous) => {
          if (previous?.ticket_id !== id) return { ...ticket, messages: mergeMessages([], ticket.messages) };
          const messages = mergeMessages(previous.messages, ticket.messages);
          return retainEqual(previous, { ...ticket, messages: retainEqual(previous.messages, messages) });
        });
        setLoading(false);
        setError("");
        if (!includeSidebar || parent.aborted || !isCurrent()) {
          setDetailsStale(false);
          return;
        }
        const side = bindSignal(chatAbort.current.signal);
        const sideRead = <T,>(path: string, ttl = 0) => requests.get<T>(path, ttl, side.signal);
        const sidebarCurrent = () => scope === requestScope.current &&
          selection === selectionVersion.current && selectedRef.current === id && !side.signal.aborted;
        const sidebar = [
          sideRead<{ notes: Note[] }>(`/conversations/${ticket.conversation_id}/notes`).then(data => {
            if (!sidebarCurrent()) return;
            setNotes(previous => {
              const merged = new Map(previous.map(note => [note.note_id, note]));
              for (const note of data.notes) {
                const existing = merged.get(note.note_id);
                merged.set(note.note_id, { ...note, author_name: note.author_name?.trim() || existing?.author_name });
              }
              return retainEqual(previous, [...merged.values()]);
            });
          }),
          sideRead<{ categories: Category[] }>("/categories", 300000).then(data => {
            if (sidebarCurrent()) setCategories(data.categories);
          }),
          sideRead<{ events: AssignmentEvent[] }>(`/tickets/${id}/assignment-history`).then(data => {
            if (sidebarCurrent()) setAssignmentHistory(data.events);
          }),
          sideRead<{ tags: TicketTag[] }>(`/tickets/${id}/tag-details`).then(data => {
            if (sidebarCurrent()) setTicketTags(data.tags);
          }),
        ];
        // Owner (2026-11-18): the AD card is fetched once per user (switch /
        // manual refresh); background syncs skip the LDAP round-trip — it
        // made every live update feel frozen for a second.
        if (adInfoReadyRef.current !== ticket.user_id)
          sidebar.push(loadAdInfo(ticket.user_id, sidebarCurrent, side.signal));
        void Promise.all(sidebar).catch(() => undefined).finally(() => side.stop());
        setDetailsStale(false);
      } catch (e) {
        if (isCurrent()) setError(
          isAbortError(e) || !(e instanceof Error) ? "Не удалось загрузить обращение" : e.message,
        );
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [requests, ready, loadAdInfo],
  );
  const refreshTicketMetadata = useCallback(async (id: string) => {
    if (!ready || selectedRef.current !== id) return;
    const scope = requestScope.current;
    const selection = selectionVersion.current;
    const existing = metadataRefresh.current;
    if (existing?.id === id && existing.scope === scope && existing.selection === selection) {
      existing.queued = true;
      return;
    }
    const refresh = { id, scope, selection, queued: false };
    metadataRefresh.current = refresh;
    const isCurrent = () => scope === requestScope.current && selection === selectionVersion.current && selectedRef.current === id;
    try {
      do {
        refresh.queued = false;
        requests.invalidate(`/tickets/${id}`);
        await loadTicket(id, false);
      } while (refresh.queued && isCurrent());
    } finally {
      if (metadataRefresh.current === refresh) metadataRefresh.current = null;
    }
  }, [ready, requests, loadTicket]);
  const refreshMessages = useCallback(async (id: string) => {
    if (!ready || selectedRef.current !== id) return;
    const scope = requestScope.current;
    const selection = selectionVersion.current;
    const existing = messageRefresh.current;
    if (existing?.id === id && existing.scope === scope && existing.selection === selection) {
      existing.queued = true;
      return;
    }
    const refresh = { id, scope, selection, queued: false };
    messageRefresh.current = refresh;
    const isCurrent = () => scope === requestScope.current && selection === selectionVersion.current && selectedRef.current === id;
    const bound = bindSignal(chatAbort.current.signal);
    try {
      do {
        refresh.queued = false;
        const data = await api<{ messages: Message[] }>(`/tickets/${id}/messages?limit=100`, auth, { signal: bound.signal });
        if (!isCurrent()) return;
        setCurrent(previous => previous?.ticket_id === id
          ? retainEqual(previous, { ...previous, messages: mergeMessages(previous.messages, data.messages) }) : previous);
      } while (refresh.queued && isCurrent());
    } catch (cause) {
      if (isCurrent() && !isAbortError(cause)) setError(cause instanceof Error ? cause.message : "Не удалось обновить сообщения");
    } finally {
      bound.stop();
      if (messageRefresh.current === refresh) messageRefresh.current = null;
    }
  }, [auth, ready]);
  const sync = useCallback((includeTicket = true) => {
    syncTicketQueued.current ||= includeTicket;
    window.clearTimeout(syncTimer.current);
    syncTimer.current = 0;
    if (syncInFlight.current) {
      syncQueued.current = true;
      return syncInFlight.current;
    }
    const scope = requestScope.current;
    const selection = selectionVersion.current;
    const selected = selectedRef.current;
    syncQueued.current = false;
    const updateTicket = syncTicketQueued.current;
    syncTicketQueued.current = false;
    const pending = Promise.resolve().then(async () => {
      if (scope !== requestScope.current || selection !== selectionVersion.current) return;
      await Promise.all([
        loadQueue(),
        updateTicket && selected && selectedRef.current === selected ? loadTicket(selected) : Promise.resolve(),
      ]);
    }).finally(() => {
      if (syncInFlight.current !== pending) return;
      syncInFlight.current = null;
      if (syncQueued.current && scope === requestScope.current) {
        syncQueued.current = false;
        scheduleSync(false);
      }
    });
    syncInFlight.current = pending;
    return pending;
  }, [loadQueue, loadTicket, scheduleSync]);
  useEffect(() => {
    syncRef.current = () => void sync(false);
  }, [sync]);
  useEffect(() => {
    if (ready) void loadQueue();
  }, [ready, loadQueue]);
  useEffect(() => {
    // Own AD photo for the session footer avatar (absent -> initials).
    if (!ready) return;
    let active = true;
    void fetch("/api/v1/operator/me/photo", {
      headers: { Authorization: `Bearer ${auth.token}` },
    })
      .then(async (response) => {
        // Owner (2026-11-20): AD sometimes serves a broken/placeholder
        // photo — show the initials avatar (like the Team rows) instead.
        const type = response.headers.get("content-type") || "";
        if (!active || !response.ok || !type.startsWith("image/")) return;
        const blob = await response.blob();
        if (blob.size < 1024) return;
        setOpPhoto(URL.createObjectURL(blob));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [auth, ready]);
  useEffect(() => {
    if (!profileMenuOpen) return;
    // Close the profile popover on any click outside of it.
    const onDoc = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        !target.closest(".profile-button") &&
        !target.closest(".profile-menu")
      )
        setProfileMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [profileMenuOpen]);
  useEffect(() => {
    if (!sessionOpen) return;
    // Owner request 2026-11-13: the session-duration popover must close on
    // any click outside of it (same behaviour as the profile menu).
    const onDoc = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && !target.closest(".session-wrap")) setSessionOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [sessionOpen]);
  useEffect(() => {
    if (selectedId) void loadTicket(selectedId);
    else {
      setCurrent(null);
      setNotes([]);
    }
  }, [selectedId, loadTicket]);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(""), 3200);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    const seenRatings = new Set<string>();
    const seenChatEvents = new Set<string>();
    const seenNotifications = new Set<string>();
    const seenAlerts = new Set<string>();
    let legacyAlertSequence = 0;
    const firstAlert = (key: string) => {
      if (seenAlerts.has(key)) return false;
      seenAlerts.add(key);
      if (seenAlerts.size > 512) seenAlerts.delete(seenAlerts.values().next().value!);
      return true;
    };
    const connect = () => {
      if (stopped) return;
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${scheme}//${location.host}/ws?token=${encodeURIComponent(auth.token)}`,
      );
      socket.current = ws;
      ws.onopen = () => {};
      ws.onmessage = (e) => {
        if (stopped || socket.current !== ws) return;
        try {
          const v = JSON.parse(e.data);
          if (v.type === "operator.idle_warning") {
            if (operatorIdRef.current && v.payload?.operator_id === operatorIdRef.current) window.dispatchEvent(new Event("operator.idle_warning"));
            return;
          }
          if (v.type === "operator.alert") {
            const payload = v.payload;
            if (!operatorIdRef.current || payload?.operator_id !== operatorIdRef.current ||
              typeof payload.alert_id !== "string" || !payload.alert_id || payload.alert_id.length > 256 ||
              typeof payload.ticket_id !== "string" || !payload.ticket_id ||
              typeof payload.conversation_id !== "string" || !payload.conversation_id ||
              !["message.received", "ticket.assigned", "ticket.transferred", "assignment.fulfilled"].includes(payload.kind) ||
              !firstAlert(payload.alert_id)) return;
            notifyAlert(payload);
            if (!queueViewRef.current) setQueueUnseen(previous => previous.has(payload.ticket_id) ? previous : new Set(previous).add(payload.ticket_id));
            setToast(payload.kind === "message.received" ? "Новое сообщение от пользователя" : "Вам назначено обращение");
            scheduleSync();
            return;
          }
          if (v.type === "notifications.changed") {
            if (!operatorIdRef.current || v.payload?.operator_id !== operatorIdRef.current) return;
            if (typeof v.event_id === "string") {
              if (seenNotifications.has(v.event_id)) return;
              seenNotifications.add(v.event_id);
              if (seenNotifications.size > 512) seenNotifications.delete(seenNotifications.values().next().value!);
            }
            notificationStoreRef.current.invalidate();
            return;
          }
          if (v.type === "operator.changed") {
            if (!operatorIdRef.current || v.payload?.operator_id !== operatorIdRef.current) return;
            reloadProfile.current();
            setTeamRefreshKey(value => value + 1);
            return;
          }
          if (v.type === "message.created" || v.type === "specialist.left") {
            if (typeof v.event_id === "string") {
              if (seenChatEvents.has(v.event_id)) return;
              seenChatEvents.add(v.event_id);
              if (seenChatEvents.size > 512) seenChatEvents.delete(seenChatEvents.values().next().value!);
            }
            const payload = v.payload;
            const ownDepartureNotice = v.type === "specialist.left" &&
              payload?.operator_id === operatorIdRef.current && payload?.specialist_id !== operatorIdRef.current;
            if (v.type === "specialist.left" && !ownDepartureNotice) return;
            setTeamRefreshKey(value => value + 1);
            if (ownDepartureNotice) setToast(`${payload.specialist_name || "Специалист"} покинул чат #${payload.ticket_id}`);
            const selected = selectedRef.current;
            if (selected && payload?.ticket_id === selected &&
              (!currentRef.current || currentRef.current.conversation_id === payload.conversation_id)) {
              void refreshMessages(selected);
              if (ownDepartureNotice) {
                requests.invalidate(`/tickets/${selected}`);
                void loadTicket(selected);
              } else void refreshTicketMetadata(selected);
            }
            scheduleSync(false);
            return;
          }
          if (v.type === "ready") {
            notificationStoreRef.current.invalidate();
            requests.invalidate("/kb");
            requests.invalidate("/categories");
            kbVersion.current++;
            invalidateRatings.current();
            setInteractionReady(value => value + 1);
            scheduleSync();
          }
          if (v.type === "tickets.changed" && v.payload?.reason === "interaction_rating.created") {
            if (typeof v.event_id === "string") {
              if (seenRatings.has(v.event_id)) return;
              seenRatings.add(v.event_id);
              if (seenRatings.size > 512) seenRatings.delete(seenRatings.values().next().value!);
            }
            setTeamRefreshKey(value => value + 1);
            const userId = v.payload.user_id;
            if (typeof userId === "string" && interactionUsers.current.has(userId))
              setInteractionRevisions(previous => ({ ...previous, [userId]: (previous[userId] ?? 0) + 1 }));
            return;
          }
          if (String(v.type).startsWith("kb.") || String(v.payload?.reason).startsWith("kb.")) {
            requests.invalidate("/kb");
            kbVersion.current++;
            if (String(v.type).startsWith("kb.article.") || v.type === "kb.folder.changed")
              window.dispatchEvent(new CustomEvent(KB_LIVE_EVENT, { detail: { type: v.type, payload: v.payload ?? {}, self: !!operatorIdRef.current && v.payload?.actor_id === operatorIdRef.current } }));
          }
          if (String(v.type).startsWith("category.") || String(v.payload?.reason).startsWith("category."))
            requests.invalidate("/categories");
          if (v.type === "tickets.changed" &&
            ["rating.created", "rating.review"].includes(v.payload?.reason)) {
            if (typeof v.event_id === "string") {
              if (seenRatings.has(v.event_id)) return;
              seenRatings.add(v.event_id);
              if (seenRatings.size > 512) seenRatings.delete(seenRatings.values().next().value!);
            }
            invalidateRatings.current();
          }
           if (v.type === "tickets.changed" && !["rating.created", "rating.review"].includes(v.payload?.reason))
             setTeamRefreshKey(value => value + 1);
           const conversationId = v.payload?.conversation_id;
            const known = typeof conversationId === "string"
              ? ticketsRef.current.find((item) => item.conversation_id === conversationId)
              : undefined;
            const affectsQueue = v.type !== "message.user_received" && v.type !== "message.created"
              || !known
              || known.assignee_id === operatorIdRef.current
              || known.is_specialist
              || !known.assignee_id
              || known.ticket_id === currentIdRef.current;
            if (v.type !== "ready" && v.type !== "ping" && affectsQueue) scheduleSync();
            // Owner (2026-12-08, battle-bot report): the ping and the "новое
            // сообщение" toast fire ONLY when the chat is the operator's own
            // (assigned to them or they are a specialist) — messages users
            // write to the AI stage must stay silent for everyone else.
            if (v.type === "message.user_received" && v.payload?.alerts_emitted !== true) {
              const sender = ticketsRef.current.find(
                (item) => item.conversation_id === v.payload?.conversation_id,
              );
              const mine = !!sender && !!operatorIdRef.current &&
                (sender.assignee_id === operatorIdRef.current || sender.is_specialist);
              const key = typeof v.payload?.message_id === "string"
                ? `message:${v.payload.message_id}:${operatorIdRef.current}`
                : `legacy:${v.event_id ?? ++legacyAlertSequence}`;
              if (mine && firstAlert(key)) {
                notifyAlert({ alert_id: key, kind: "message.received", ticket_id: sender!.ticket_id, conversation_id: sender!.conversation_id });
                if (!queueViewRef.current) {
                  const ticketId = sender!.ticket_id;
                  setQueueUnseen((previous) => previous.has(ticketId) ? previous : new Set(previous).add(ticketId));
                }
                setToast(
                  sender!.user_name
                    ? `Новое сообщение: ${shortFio(sender!.user_name)}`
                    : "Новое сообщение от пользователя",
                );
              }
            }
            // Owner (2026-11-25): the invitee learns about the invitation
            // right away — a personal toast (payload carries operator_id).
            if (
              v.type === "specialist.invited" &&
              !!operatorIdRef.current && v.payload?.operator_id === operatorIdRef.current
            ) {
              const key = `invitation:${v.event_id ?? ++legacyAlertSequence}`;
              if (!firstAlert(key)) return;
              notifyAlert({ alert_id: key, kind: "specialist.invited", ticket_id: v.payload.ticket_id, conversation_id: v.payload.conversation_id });
              setToast(
                `${v.payload.invited_by || "Коллега"} пригласил вас специалистом в чат #${v.payload.ticket_id}`,
              );
            }
        } catch {
          scheduleSync();
        }
      };
      ws.onclose = () => {
        if (!stopped && socket.current === ws)
          retry.current = window.setTimeout(() => {
            scheduleSync();
            connect();
          }, 2500);
      };
      ws.onerror = () => ws.close();
    };
    connect();
    // Owner (2026-11-18): safety poll — even if the WS silently dies behind
    // the dev proxy, the workspace self-heals every 15 s.
    const poll = window.setInterval(() => {
      if (!document.hidden) scheduleSync();
    }, 15000);
    return () => {
      stopped = true;
      window.clearInterval(poll);
      window.clearTimeout(syncTimer.current);
      syncTimer.current = 0;
      clearTimeout(retry.current);
      socket.current?.close();
      socket.current = null;
    };
  }, [auth.token, ready, requests, scheduleSync, refreshMessages, refreshTicketMetadata, loadTicket, notifyAlert]);
  const wasAdminOpen = useRef(false);
  useEffect(() => {
    if (wasAdminOpen.current && !adminOpen) {
      requests.invalidate("/categories");
      requests.invalidate("/kb");
      kbVersion.current++;
      scheduleSync();
    }
    wasAdminOpen.current = adminOpen;
  }, [adminOpen, requests, scheduleSync]);
  const openSlaHistory = async (ticket?: Ticket) => {
    const target = ticket ?? current;
    if (!target) return;
    try {
      const data = await api<{ events: SlaHistoryEvent[] }>(
        `/tickets/${target.ticket_id}/sla-history`,
        auth,
      );
      setSlaEvents(data.events ?? []);
      setSlaTicket(target);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Не удалось загрузить историю SLA",
      );
    }
  };
  // The full-details dialog explicitly fetches sensitive account fields that
  // the organizational-card cache deliberately does not persist.
  const loadUserDetails = useCallback((userId: string, signal: AbortSignal, force?: boolean) =>
    api<AdInfo>(
      `/users/${encodeURIComponent(userId)}/ad-info${force ? "?force=true" : ""}`,
      { token: auth.token },
      { signal },
    ), [auth.token]);
  const copyAdValue = async (value: string | null | undefined, label: string) => {
    if (!value) return;
    try {
      await copyPlain(value);
      setToast(`Скопировано: ${label}`);
    } catch {
      setToast("Не удалось скопировать");
    }
  };
  // Owner (2026-12-09): a details row is clickable — click copies the value.
  const adRow = (label: string, value?: string | null) =>
    value ? (
      <div
        role="button"
        tabIndex={0}
        title={`Скопировать: ${label}`}
        onClick={() => void copyAdValue(value, label)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            void copyAdValue(value, label);
          }
        }}
      >
        <span>{label}</span>
        {value}
      </div>
    ) : null;
  const openUserDetails = (initialTab: "profile" | "interaction" = "profile") => {
    if (!current || detailsStale) return;
    const info = adInfoReadyFor === current.user_id ? adInfo : null;
    setUserDetails({
      userId: current.user_id,
      name: info?.full_name || current.user_name || `Пользователь ${shortId(current.user_id)}`,
      login: info?.login || current.user_login || undefined,
      photo: adPhotos[current.user_id] || tagAvatars[current.user_id],
      token: auth.token,
      initialTab,
    });
  };
  // Owner request 2026-11-13: an unassigned chat is read-only for operators -
  // nobody may reply until the ticket has an assignee (grayed, composer off).
  // Owner (2026-11-23, plan item 7): a specialist can write too — locked
  // only when the chat has neither an assignee nor my participation.
  const currentUnassigned =
    current !== null && !current.assignee_id && !current.is_specialist;
  const timeline = useMemo(
    () => [
      ...(current?.messages ?? []).map((item) => ({
        kind: "message" as const,
        createdAt: item.created_at,
        item,
      })),
      ...notes.map((item) => ({
        kind: "note" as const,
        createdAt: item.created_at,
        item,
      })),
    ].sort(
      (a, b) =>
        a.kind === "message" && b.kind === "message"
          ? a.item.sequence_no - b.item.sequence_no
          : new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    ),
    [current?.messages, notes],
  );
  const scrollAnchor = useRef<{ element: HTMLElement; offset: number } | null>(null);
  const restoredScrollTop = useRef<number | null>(null);
  const setConversationScroll = useCallback((top: number) => {
    const el = history.current;
    if (!el) return;
    const previous = el.scrollTop;
    el.scrollTop = top;
    if (el.scrollTop !== previous) restoredScrollTop.current = el.scrollTop;
  }, []);
  const captureScrollAnchor = useCallback(() => {
    const el = history.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const element = Array.from(el.querySelectorAll<HTMLElement>(".message-list > article"))
      .find((item) => item.getBoundingClientRect().bottom > top);
    scrollAnchor.current = element ? { element, offset: element.getBoundingClientRect().top - top } : null;
  }, []);
  const preserveTimelineScroll = useCallback(() => {
    const el = history.current;
    if (!el) return;
    if (stickToBottom.current) setConversationScroll(el.scrollHeight);
    else {
      const anchor = scrollAnchor.current;
      if (anchor && el.contains(anchor.element)) {
        const delta = anchor.element.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(delta) >= 1) setConversationScroll(el.scrollTop + delta);
      }
    }
    captureScrollAnchor();
  }, [captureScrollAnchor, setConversationScroll]);
  useLayoutEffect(() => {
    const el = history.current;
    if (!el || loading || current?.ticket_id !== selectedId) return;
    const ids = new Set(timeline.map((entry) => entry.kind === "message" ? `message:${entry.item.message_id}` : `note:${entry.item.note_id}`));
    const previous = scrollEntries.current;
    const switched = previous.ticketId !== current?.ticket_id;
    const added = [...ids].some((id) => !previous.ids.has(id));
    if (switched || (added && stickToBottom.current)) {
      stickToBottom.current = true;
      setConversationScroll(el.scrollHeight);
    }
    scrollEntries.current = { ticketId: current?.ticket_id ?? null, ids };
    if (!switched && !stickToBottom.current) preserveTimelineScroll();
    else captureScrollAnchor();
  }, [timeline, current?.ticket_id, selectedId, loading, captureScrollAnchor, setConversationScroll, preserveTimelineScroll]);
  const signIn = async (e: FormEvent) => {
    e.preventDefault();
    if (!draftLogin.trim() || !draftPassword || signingIn) return;
    setSigningIn(true);
    try {
      // UTF-8 Basic: domain logins/passwords may contain non-Latin letters.
      const bytes = new TextEncoder().encode(
        `${draftLogin.trim()}:${draftPassword}`,
      );
      let binary = "";
      bytes.forEach((b) => {
        binary += String.fromCharCode(b);
      });
      // Owner (2026-11-23): the sign-in POST must NOT go through api() —
      // its 401 means "wrong credentials", not "session expired", and
      // api()'s reload made the error flash for a millisecond.
      const response = await fetch("/api/v1/operator/auth/session", {
        method: "POST",
        headers: { Authorization: `Basic ${btoa(binary)}` },
      });
      if (!response.ok) {
        let msg = `Ошибка ${response.status}`;
        try {
          const body = await response.json();
          msg = body?.error?.message || body?.detail || msg;
        } catch {
          /* no response body */
        }
        throw Error(msg);
      }
      const data = (await response.json()) as { session_token: string };
      const next = { token: data.session_token };
      sessionStorage.setItem("support-hub-operator", JSON.stringify(next));
      setAuth(next);
      setDraftPassword("");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Вход не выполнен");
    } finally {
      setSigningIn(false);
    }
  };
  // Owner (2026-11-19): shared attachment download (workspace + history).
  const downloadAttachment = useCallback(
    async (attachment: MessageAttachmentInfo) => {
      try {
        const response = await fetch(
          `/api/v1/operator/attachments/${attachment.id}/file`,
          { headers: { Authorization: `Bearer ${auth.token}` } },
        );
        if (!response.ok) throw Error("Файл недоступен");
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = attachment.file_name;
        link.click();
        URL.revokeObjectURL(url);
      } catch (cause) {
        setError(
          cause instanceof Error ? cause.message : "Не удалось скачать файл",
        );
      }
    },
    [auth.token],
  );
  const attachmentRequests = useMemo(() => new Map<string, Promise<Blob>>(), [auth.token]);
  const fetchAttachment = useCallback((attachment: MessageAttachmentInfo) => {
    const existing = attachmentRequests.get(attachment.id);
    if (existing) return existing;
    const pending = fetch(
      `/api/v1/operator/attachments/${attachment.id}/file`,
      { headers: { Authorization: `Bearer ${auth.token}` } },
    ).then((response) => {
      if (!response.ok) throw Error("Файл недоступен");
      return response.blob();
    }).finally(() => {
      if (attachmentRequests.get(attachment.id) === pending) attachmentRequests.delete(attachment.id);
    });
    attachmentRequests.set(attachment.id, pending);
    return pending;
  }, [auth.token, attachmentRequests]);
  const prepareKbArticle = useCallback(
    async (article: KbArticle, signal: AbortSignal): Promise<File[]> =>
      Promise.all(article.attachments.map(async (item) => {
        try {
          const blob = await attachmentBlob(auth.token, item.attachment_id, signal);
          return new File([blob], item.file_name, { type: item.mime_type });
        } catch (cause) {
          throw new Error(`Не удалось подготовить «${item.file_name}»: ${cause instanceof Error ? cause.message : "ошибка загрузки"}`);
        }
      })),
    [auth.token],
  );
  const send = useCallback(
    async (
      mode: "reply" | "note",
      body: string,
      files: File[] = [],
    ): Promise<boolean> => {
      if (!current || current.ticket_id !== selectedRef.current) return false;
      const scope = requestScope.current;
      const selection = selectionVersion.current;
      const isCurrent = () => scope === requestScope.current && selection === selectionVersion.current && selectedRef.current === current.ticket_id;
      const invalidate = () => {
        mutationVersions.current.set(current.ticket_id, (mutationVersions.current.get(current.ticket_id) ?? 0) + 1);
        requests.invalidate(`/tickets/${current.ticket_id}`);
        requests.invalidate(`/conversations/${current.conversation_id}/notes`);
      };
      try {
        if (mode === "reply") {
          // Owner (2026-11-19): files are uploaded first (pending
          // attachments), then linked to the sent reply.
          const attachmentIds: string[] = [];
          for (const file of files) {
            const form = new FormData();
            form.append("file", file);
            const uploaded = await api<{ id: string }>(
              `/tickets/${current.ticket_id}/attachments`,
              auth,
              { method: "POST", body: form },
            );
            if (scope !== requestScope.current) return false;
            attachmentIds.push(uploaded.id);
          }
          const result = await api<{ message_id: string; ticket_id: string; status: Ticket["status"]; message?: Message }>(`/tickets/${current.ticket_id}/replies`, auth, {
            method: "POST",
            body: JSON.stringify({ text: body, attachment_ids: attachmentIds }),
          });
          if (scope !== requestScope.current) return true;
          invalidate();
          if (isCurrent()) {
            setCurrent(previous => previous?.ticket_id === current.ticket_id ? {
              ...previous,
              status: result.status ?? previous.status,
              messages: mergeMessages(previous.messages, result.message ? [result.message] : []),
            } : previous);
            setToast("Ответ сохранён в очередь доставки");
          }
        } else {
          const note = await api<Note>(`/conversations/${current.conversation_id}/notes`, auth, {
            method: "POST",
            body: JSON.stringify({ body }),
          });
          if (scope !== requestScope.current) return true;
          invalidate();
          if (isCurrent()) {
            if (note.note_id) setNotes(previous => [...previous.filter(item => item.note_id !== note.note_id), note]);
            setToast("Внутренняя заметка сохранена");
          }
        }
        if (isCurrent()) {
          if (history.current) {
            stickToBottom.current = true;
            setConversationScroll(history.current.scrollHeight);
          }
        }
        if (selectedRef.current === current.ticket_id) void loadTicket(current.ticket_id);
        scheduleSync(false);
        return true;
      } catch (e) {
        if (isCurrent()) setError(e instanceof Error ? e.message : "Отправка не удалась");
        return false;
      }
    },
    [current, auth, requests, loadTicket, scheduleSync, setConversationScroll],
  );
  // Owner (2026-11-23, plan item 7): invite a colleague as a specialist —
  // they keep their own voice in the chat and can leave; the user is not
  // notified (unlike a transfer).
  const inviteSpecialist = async (targetOperatorId: string) => {
    if (!current) return;
    try {
      await api(`/tickets/${current.ticket_id}/specialists`, auth, {
        method: "POST",
        body: JSON.stringify({ operator_id: targetOperatorId }),
      });
      setToast("Специалист приглашён в чат");
      setTransferOpen(false);
      setTransferConfirm(null);
      await sync();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось пригласить специалиста");
    }
  };
  const leaveAsSpecialist = async () => {
    if (!current) return;
    try {
      await api(`/tickets/${current.ticket_id}/leave`, auth, { method: "POST" });
      setToast("Вы покинули чат");
      setSelectedId(null);
      setCurrent(null);
      await sync();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось покинуть чат");
    }
  };

  const transferToPerson = async (targetOperatorId: string) => {
    if (!current) return;
    try {
      const result = await api<{ deferred?: boolean }>(`/tickets/${current.ticket_id}/assign`, auth, {
        method: "POST",
        body: JSON.stringify({ assignee_id: targetOperatorId }),
      });
      setToast(result.deferred ? "Назначение отложено: ожидает места у сотрудника" : "Тикет передан сотруднику");
      setTransferOpen(false);
      setTransferConfirm(null);
      // The chat leaves this workspace: close the dialog, details and queue
      // selection so nothing of it stays open here.
      setSelectedId(null);
      setCurrent(null);
      await sync();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось передать тикет");
    }
  };
  const changePresence = async (status: Presence) => {
    try {
      await api("/presence", auth, {
        method: "POST",
        body: JSON.stringify({ status }),
      });
      if (status !== "ACTIVE") {
        // Owner (2026-11-18): leaving ACTIVE releases the operator's chats
        // back to the queue (backend: release_operator_tickets). The released
        // dialog must close at once — waiting for the queue guard does not
        // work: the ticket stays in /tickets (just unassigned), only the
        // client-side "mine" filter hides it from the list.
        selectedRef.current = null;
        setSelectedId(null);
        setCurrent(null);
        setNotes([]);
      }
      const fresh = await api<{ team: TeamMember[] }>("/team", auth);
      setTeam(fresh.team ?? []);
      // Presence change can release/reroute chats: refresh the queue at once.
      await loadQueue();
      setProfileMenuOpen(false);
      setToast(`Статус: ${presenceLabels[status]}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось изменить статус");
    }
  };
  const signOut = async () => {
    try {
      await api("/logout", auth, { method: "POST" });
    } catch {
      /* the session is being discarded regardless */
    }
    sessionStorage.removeItem("support-hub-operator");
    setAuth({ token: "" });
    setProfile(null);
    setProfileMenuOpen(false);
  };
  if (!ready)
    return (
      <main className="auth-screen">
        <section className="auth-card">
          <div className="brand-row">
            <div className="brand-mark">
              S<span>•</span>
            </div>
            <p className="eyebrow">UPPORT HUB · OPERATOR</p>
          </div>
          <h1>Рабочее место оператора</h1>
          <p className="auth-copy">
            Войдите доменным логином и паролем. Данные доступны только в
            текущей сессии браузера.
          </p>
          <form className="auth-form" onSubmit={signIn}>
            <label>
              Доменный логин
              <input
                autoComplete="username"
                required
                placeholder="ivanov"
                value={draftLogin}
                onChange={(e) => setDraftLogin(e.target.value)}
              />
            </label>
            <label>
              Пароль
              <input
                type="password"
                required
                autoComplete="current-password"
                placeholder="Пароль доменной учётной записи"
                value={draftPassword}
                onChange={(e) => setDraftPassword(e.target.value)}
              />
            </label>
            {error && <p className="auth-error">{error}</p>}
            <button className="primary-button" disabled={signingIn}>
              {signingIn ? "Проверяем…" : "Открыть очередь"} <span>→</span>
            </button>
          </form>
        </section>
      </main>
    );
  const assignmentName = (operatorId: string | null) => {
    if (!operatorId) return "сотрудника";
    const colleague = colleagues.find(
      (item) => item.operator_id === operatorId,
    );
    return colleague?.display_name || colleague?.email || shortId(operatorId);
  };
  const historyVisible = historyPage || userHistoryKey !== null;
  const queueView = queueUnseenView;
  const queueUnseenCount = queueView ? 0 : queueUnseen.size;
  const queueRailLabel = queueUnseenCount
    ? `Очередь обращений: новые сообщения в ${queueUnseenCount} обращениях`
    : "Очередь обращений";
  const backToWork = () => {
    setTeamOpen(false);
    setHistoryPage(false);
    setUserHistoryKey(null);
  };
  const toggleUserHistory = () => {
    if (userHistoryKey) {
      backToWork();
      return;
    }
    if (!current) return;
    setUserHistoryScopes(scopes => scopes.some(scope => scope.ticketId === current.ticket_id && scope.userId === current.user_id)
      ? scopes
      : [...scopes.slice(-4), { userId: current.user_id, ticketId: current.ticket_id }]);
    setUserHistoryKey(current.ticket_id);
    setTeamOpen(false);
    setHistoryPage(false);
    setKbLibraryOpen(false);
    setAdminOpen(false);
  };
  const showHistoryWorkspace = () => {
    setTeamOpen(false);
    setHistoryVisited(true);
    setHistoryPage(value => !value);
    setUserHistoryKey(null);
    setAdminOpen(false);
    setKbLibraryOpen(false);
    setProfileMenuOpen(false);
  };
  const showTeamsWorkspace = () => {
    setTeamVisited(true);
    setTeamOpen(true);
    setHistoryPage(false);
    setUserHistoryKey(null);
    setKbLibraryOpen(false);
    setAdminOpen(false);
    setProfileMenuOpen(false);
  };
  const showKbWorkspace = () => {
    setTeamOpen(false);
    setUserHistoryKey(null);
    setKbLibraryOpen(true);
    setHistoryPage(false);
    setAdminOpen(false);
    setProfileMenuOpen(false);
    setKbVisited(true);
  };
  return (
    <div
      className={`app-shell ${current ? (details ? "" : "details-collapsed") : "no-ticket"}${kbLibraryOpen ? " kb-open" : ""}${historyVisible ? " history-open" : ""}${teamOpen ? " teams-open" : ""}`}
      data-theme={theme}
    >
      <OperatorIdle token={auth.token} operatorId={operatorId} presence={meEntry?.presence_status ?? ""} onExpired={expireIdleSession} onWarning={closeForIdleWarning} />
      <aside className="rail">
        <div className="brand-mark small">
          s<span>•</span>
        </div>
        <button
          className={`rail-button queue-rail-button ${queueView ? "active" : ""}`}
          title={queueRailLabel}
          aria-label={queueRailLabel}
          onClick={() => {
            backToWork();
            setAdminOpen(false);
            setKbLibraryOpen(false);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 13h4l2 3h6l2-3h4" />
            <path d="M5 5h14l2 8v6H3v-6l2-8Z" />
          </svg>
          {queueUnseenCount > 0 && <span className="queue-rail-badge" aria-hidden="true">{queueUnseenCount > 99 ? "99+" : queueUnseenCount}</span>}
        </button>
        <button
          className={`rail-button ${historyPage ? "active" : ""}`}
          title="История обращений"
          aria-label="История обращений"
          aria-pressed={historyPage}
          onClick={showHistoryWorkspace}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3.5 2" />
          </svg>
        </button>
        <button
          className={`rail-button ${kbLibraryOpen ? "active" : ""}`}
          title="База знаний"
          aria-label="База знаний"
          onClick={showKbWorkspace}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 19V6a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13" />
            <path d="M9 8h6M9 11h6" />
          </svg>
        </button>
        <button type="button" className={`rail-button ${teamOpen ? "active" : ""}`} aria-label="Команда" title="Команда" aria-pressed={teamOpen} onClick={showTeamsWorkspace}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8.5" cy="8" r="3" /><circle cx="16.5" cy="9.5" r="2.4" /><path d="M3 19c.5-3 2.7-4.8 5.5-4.8S13.5 16 14 19M15.5 14.6c2.4.2 4.3 1.7 5 4.4" /></svg>
        </button>
        {operatorRole === "ADMIN" && (
          <button className={`rail-button ${adminOpen ? "active" : ""}`} title="Панель управления" aria-label="Открыть панель управления"           onClick={() => {
            setAdminOpen(true);
            backToWork();
            setKbLibraryOpen(false);
            setProfileMenuOpen(false);
          }}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="3.2" />
              <path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.5-2-3.4-2.3 1a7.6 7.6 0 0 0-2.6-1.5L14 2.6h-4L9.5 5a7.6 7.6 0 0 0-2.6 1.5l-2.3-1-2 3.4 2 1.5a7.6 7.6 0 0 0 0 3l-2 1.5 2 3.4 2.3-1a7.6 7.6 0 0 0 2.6 1.5l.5 2.7h4l.5-2.7a7.6 7.6 0 0 0 2.6-1.5l2.3 1 2-3.4-2-1.5Z" />
            </svg>
          </button>
        )}
        {userHistoryKey && (
          <button type="button" className="rail-button active" aria-label="Прошлые обращения пользователя" title="Назад к рабочему месту" aria-pressed="true" onClick={toggleUserHistory}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
          </button>
        )}
        <div className="rail-spacer" />
        <NotificationBell count={notifications.state.count} open={notifications.state.open} unavailable={notifications.state.countError} onClick={() => notifications.store.setOpen(true)} />
        <button
          className="rail-button theme-toggle"
          title={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}
          aria-label={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}
          onClick={() => setTheme((value) => (value === "dark" ? "light" : "dark"))}
        >
          <ThemeIcon theme={theme} />
        </button>
      </aside>
      <aside
        {...{ inert: historyVisible || teamOpen ? "" : undefined }}
        aria-hidden={historyVisible || teamOpen || undefined}
        className={`queue-panel ${mobile === "queue" ? "mobile-visible" : "mobile-hidden"}`}
      >
        <header className="queue-header">
          <div>
            <p className="eyebrow">SUPPORT HUB</p>
            <h1>Обращения</h1>
          </div>
          <div className="header-actions">
            <NotificationBell mobile count={notifications.state.count} open={notifications.state.open} unavailable={notifications.state.countError} onClick={() => notifications.store.setOpen(true)} />
            <button type="button" className="icon-button mobile-history-entry" title="История обращений" aria-label="Открыть историю обращений" aria-pressed={historyPage} onClick={showHistoryWorkspace}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></svg>
            </button>
            <button
              type="button"
              className="icon-button mobile-kb-entry"
              title="База знаний"
              aria-label="База знаний"
              onClick={showKbWorkspace}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 19V6a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13" />
                <path d="M9 8h6M9 11h6" />
              </svg>
            </button>
            <button
              className="icon-button"
              title="Обновить"
              onClick={() => void sync()}
            >
              ↻
            </button>
            <button
              type="button"
              className="icon-button mobile-team-entry"
              title="Команда: статусы и нагрузка"
              aria-label="Команда: статусы и нагрузка"
              onClick={showTeamsWorkspace}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="8.5" cy="8" r="3" />
                <circle cx="16.5" cy="9.5" r="2.4" />
                <path d="M3 19c.5-3 2.7-4.8 5.5-4.8S13.5 16 14 19" />
                <path d="M15.5 14.6c2.4.2 4.3 1.7 5 4.4" />
              </svg>
            </button>
          </div>
        </header>
        <div className="queue-tabs" role="tablist" aria-label="Раздел очереди">
          <button
            role="tab"
            aria-selected={queueTab === "mine"}
            className={queueTab === "mine" ? "active" : ""}
            onClick={() => {
              setQueueTab("mine");
              setQueueGroup("all");
            }}
          >
            Мои обращения
            <span className="tab-count">{queue.counts.mine}</span>
          </button>
          <button
            role="tab"
            aria-selected={queueTab === "queue"}
            className={queueTab === "queue" ? "active" : ""}
            onClick={() => {
              setQueueTab("queue");
              setQueueGroup("all");
            }}
          >
            Очередь
            <span className="tab-count">{queue.counts.queue}</span>
          </button>
        </div>
        <div className="queue-tab-content">
          {(() => {
            const groups =
              queueTab === "mine"
                ? [
                    { key: "all", label: "Все обращения", count: queue.counts.mine_all },
                    { key: "working", label: "В работе", count: queue.counts.working },
                    {
                      key: "waiting",
                      label: "Ожидает пользователя",
                      count: queue.counts.waiting,
                    },
                    // Owner (2026-11-25): chats where I was invited as a
                    // specialist — separate from the ones I own.
                    {
                      key: "invited",
                      label: "Приглашённые",
                      count: queue.counts.invited,
                    },
                  ]
                : [
                    { key: "all", label: "Все обращения", count: queue.counts.queue },
                    {
                      key: "unassigned",
                      label: "Без назначения",
                      count: queue.counts.unassigned,
                    },
                    { key: "ai", label: "Обработка ИИ", count: queue.counts.ai },
                  ];
            const selected =
              groups.find((group) => group.key === queueGroup) ?? groups[0];
            const visible = queue.tickets;
            return (
              <>
                <div className="queue-groups" role="radiogroup" aria-label="Группа обращений">
                  {groups.map((group) => (
                    <button
                      key={group.key}
                      className={`group-chip ${selected.key === group.key ? "active" : ""}`}
                      onClick={() => setQueueGroup(group.key)}
                    >
                      {group.label}
                      <span className="chip-count">{group.count}</span>
                    </button>
                  ))}
                </div>
                <div
                  className="ticket-list"
                  ref={queueScroll}
                  onScroll={(e) => {
                    captureQueueScroll();
                    const el = e.currentTarget;
                    if (
                      queue.next !== null && !queue.loading && !queue.error &&
                      el.scrollTop + el.clientHeight >= el.scrollHeight - 240
                    )
                      void queue.loadMore();
                  }}
                >
                  {visible.map((ticket) => (
                    <TicketRow
                      key={ticket.ticket_id}
                      ticket={ticket}
                      selected={selectedId === ticket.ticket_id}
                      onSelect={(ticketId) => {
                        if (selectedRef.current !== ticketId) {
                          selectionVersion.current++;
                          replaceChatRequest();
                          adUserRef.current = null;
                          setNotes([]);
                          setAssignmentHistory([]);
                          setTicketTags([]);
                        }
                        selectedRef.current = ticketId;
                        setSelectedId(ticketId);
                        setMobile("conversation");
                      }}
                    />
                  ))}
                  {queue.error && <div role="alert">{queue.error}<button onClick={() => void queue.refresh()}>Повторить</button></div>}
                  {queue.loading && <div role="status" className="queue-more">Загрузка…</div>}
                  {queue.next !== null && (
                    <button className="queue-more" disabled={queue.loading} onClick={() => void queue.loadMore()}>
                      Показано {visible.length} из {selected.count} — загрузить ещё
                    </button>
                  )}
                  {!visible.length && !queue.loading && !queue.error && (
                    <div className="empty-queue">
                      <span className="empty-shush">🤫</span>
                      <strong>Здесь пока тихо</strong>
                      <p>Обращений в этой группе нет</p>
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </div>
        <footer className="queue-footer">
          <button
            className="profile-button"
            title="Статус и выход"
            onClick={() => setProfileMenuOpen((value) => !value)}
          >
            <span className="profile-avatar">
              {opPhoto ? (
                <img className="self-photo" src={opPhoto} alt="" />
              ) : (
                initials(profile?.display_name || profile?.email || "SH")
              )}
            </span>
            <span className="profile-copy">
              <span className="profile-name" title={profile?.display_name || "Оператор"}>
                {profile?.display_name || "Оператор"}
              </span>
              <span className="profile-status">
                <i className={`presence-dot ${presence.toLowerCase()}`} />{" "}
                {presenceLabels[presence]}
                {presenceSince
                  ? ` · ${fmtDuration(nowTs - new Date(presenceSince).getTime())}`
                  : ""}
              </span>
              <RatingBadge value={profile?.avg_rating} variant="profile" />
            </span>
          </button>
          {profileMenuOpen && profile && (
            <div className="profile-menu" role="menu">
              {(Object.keys(presenceLabels) as Array<keyof typeof presenceLabels>).map(
                (status) => (
                  <button
                    key={status}
                    className={status === presence ? "active" : ""}
                    onClick={() => void changePresence(status)}
                  >
                    <i className={`presence-dot ${status.toLowerCase()}`} />
                    {presenceLabels[status]}
                    {status === presence && presenceSince && (
                      <span> · {fmtDuration(nowTs - new Date(presenceSince).getTime())}</span>
                    )}
                  </button>
                ),
              )}
              <button
                className="logout"
                onClick={() => {
                  if (
                    window.confirm(
                      "Точно хотите выйти? Активные обращения останутся в очереди.",
                    )
                  )
                    void signOut();
                }}
              >
                Выйти
              </button>
            </div>
          )}
        </footer>
      </aside>
      <main
        ref={conversationDropZone}
        {...{ inert: historyVisible || teamOpen ? "" : undefined }}
        aria-hidden={historyVisible || teamOpen || undefined}
        className={`conversation-panel ${mobile === "conversation" ? "mobile-visible" : "mobile-hidden"} ${currentUnassigned ? "chat-locked" : ""}`}
      >
        {current ? (
          <>
            <header className="conversation-header">
              <button
                className="mobile-back"
                onClick={() => setMobile("queue")}
              >
                ←
              </button>
              <div className="conversation-title">
                <span
                  className="ticket-number ticket-number-copy"
                  role="button"
                  tabIndex={0}
                  title="Скопировать ID чата"
                  onClick={() => void copyAdValue(current.ticket_id, "ID чата")}
                  onKeyDown={event => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void copyAdValue(current.ticket_id, "ID чата");
                    }
                  }}
                >
                  #<TicketId id={current.ticket_id} />
                </span>
                <h2>Обращение пользователя</h2>
                <span
                  className={`status-badge ${current.status.toLowerCase()}`}
                >
                  {statusName[current.status]}
                </span>
              </div>
              <div className="header-actions">
                {current?.session && (
                  <span className="session-wrap">
                    <button
                      className={`icon-button ${sessionOpen ? "open" : ""}`}
                      title="Длительность сессии диалога"
                      aria-label="Длительность сессии диалога"
                      onClick={() => setSessionOpen((value) => !value)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <circle cx="12" cy="12" r="9" />
                        <path d="M12 7v5l3.5 2" />
                      </svg>
                    </button>
                    {sessionOpen && (
                      <span className="session-pop">
                        <strong>Сессия диалога</strong>
                        <span>
                          Идёт{" "}
                          {fmtDuration(
                            nowTs -
                              new Date(current.session.started_at).getTime(),
                          )}
                        </span>
                        <span>
                          Осталось{" "}
                          {fmtDuration(
                            new Date(current.session.expires_at).getTime() -
                              nowTs,
                          )}
                        </span>
                        <span className="muted">
                          Сессия диалога длится ровно 3 часа
                        </span>
                      </span>
                    )}
                  </span>
                )}
                <button
                  className="icon-button"
                  title={
                    currentUnassigned
                      ? "Сначала назначьте сотрудника — чат никому не принадлежит"
                      : "Передать сотруднику"
                  }
                  aria-label="Передать сотруднику"
                  disabled={currentUnassigned}
                  onClick={() => {
                    setTransferOpen(true);
                    // Owner (2026-11-23): never show a stale list — pull the
                    // colleagues the moment the modal opens.
                    void api<{ colleagues: Colleague[] }>("/colleagues", auth)
                      .then((data) => setColleagues(data.colleagues ?? []))
                      .catch(() => {});
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="9" cy="8" r="3.2" />
                    <path d="M3.5 19c.6-3.2 2.9-5 5.5-5 1 0 2 .3 2.8.8" />
                    <path d="M15 13h6m0 0-2.5-2.5M21 13l-2.5 2.5" />
                  </svg>
                </button>
                <button
                  className="icon-button"
                  title="Прошлые обращения пользователя"
                  aria-label="Прошлые обращения пользователя"
                  aria-pressed={userHistoryKey === current.ticket_id}
                  onClick={toggleUserHistory}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 19V6a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13" />
                    <path d="M12 7.5a4.5 4.5 0 1 1-4.36 5.64M12 7.5H9.5M12 7.5V10" />
                  </svg>
                </button>
                <button
                  className="icon-button mobile-details"
                  title="Открыть детали обращения"
                  aria-label="Открыть детали обращения"
                  onClick={() => { setDetails(true); setMobile("details"); }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></svg>
                </button>
                {!details && !adminOpen && (
                  <button className="icon-button desktop-details-toggle" title="Открыть детали" aria-label="Открыть детали" onClick={() => setDetails(true)}>
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
                  </button>
                )}
                {current?.is_specialist && (
                  <button
                    className="specialist-leave"
                    title="Покинуть чат (пользователь не узнает)"
                    onClick={() => void leaveAsSpecialist()}
                  >
                    Покинуть чат
                  </button>
                )}
              </div>
            </header>
            {current?.specialists && current.specialists.length > 0 && (
              <div className="specialists-row" role="status">
                Специалисты: {current.specialists.join(", ")}
              </div>
            )}
            {presence !== "ACTIVE" && (
              // Owner request (2026-11-23): an operator who is not ACTIVE
              // receives no chats — say it right over the dialog, with a
              // one-click way back.
              <div className="offline-banner" role="status">
                <span>
                  Вы в статусе «{presenceLabels[presence]}» — новые чаты вам
                  не приходят.
                </span>
                <button onClick={() => void changePresence("ACTIVE")}>
                  Стать активным
                </button>
              </div>
            )}
            {error && (
              <div className="error-banner">
                <span>!</span>
                {error}
                <button onClick={() => setError("")}>×</button>
              </div>
            )}
            <div
              className="conversation-scroll"
              ref={history}
              onScroll={(e) => {
                const el = e.currentTarget;
                const restored = restoredScrollTop.current;
                restoredScrollTop.current = null;
                if (restored !== null && Math.abs(el.scrollTop - restored) < 1) return;
                stickToBottom.current =
                  el.scrollTop + el.clientHeight >= el.scrollHeight - 120;
                captureScrollAnchor();
              }}
            >
              <div className="conversation-start">
                {adPhotos[current.user_id] ? (
                  <img
                    className="user-photo large"
                    src={adPhotos[current.user_id]}
                    alt=""
                  />
                ) : tagAvatars[current.user_id] ? (
                  <img
                    className="user-photo large"
                    src={tagAvatars[current.user_id]}
                    alt=""
                  />
                ) : (
                  <div className="user-avatar large">
                    {initials(adInfo?.full_name || shortId(current.user_id))}
                  </div>
                )}
                <h3>
                  {adInfoReadyFor === current.user_id &&
                  adInfo?.available &&
                  adInfo.full_name
                    ? adInfo.full_name
                    : adInfoReadyFor === current.user_id
                      ? current.user_name ||
                        `Пользователь ${shortId(current.user_id)}`
                      : "Загрузка карточки…"}
                </h3>
                <p>
                  Обращение создано{" "}
                  {formatMoscow(current.created_at)}
                </p>
                <span className="conversation-id">
                  Обращение · #<TicketId id={current.ticket_id} />
                </span>
              </div>
              <div className="day-divider">
                <span>История переписки</span>
              </div>
              {loading ? (
                <div className="loading-state">Загружаем переписку…</div>
              ) : (
                <Timeline
                  active={!historyVisible}
                  key={current.ticket_id}
                  entries={timeline}
                  onResize={preserveTimelineScroll}
                  userLabel={
                    adInfoReadyFor === current.user_id &&
                    adInfo?.available &&
                    adInfo.full_name
                      ? adInfo.full_name
                      : adInfoReadyFor === current.user_id
                        ? current.user_name || "Пользователь"
                        : "Пользователь"
                  }
                  operatorName={profile?.display_name || "Оператор"}
                  operatorId={operatorId}
                  userAvatarUrl={
                    adPhotos[current.user_id] ||
                    tagAvatars[current.user_id] ||
                    null
                  }
                  fetchAttachment={fetchAttachment}
                  onDownloadAttachment={downloadAttachment}
                />
              )}
            </div>
            {current.ticket_id === selectedId && (
              <Composer
                key={current.ticket_id}
                disabled={currentUnassigned}
                onSend={send}
                dropZoneRef={conversationDropZone}
                kbArticles={kbHints}
                onKbArticleInsert={prepareKbArticle}
              />
            )}
          </>
        ) : (
          <div className="welcome-state">
            <div className="welcome-art">
              <span>✦</span>
              <i>✧</i>
              <b>↗</b>
            </div>
            <p className="eyebrow">РАБОЧЕЕ МЕСТО</p>
            {(queue.counts.mine_all + queue.counts.queue) > 0 && <h2>Выберите обращение</h2>}
            <p>
              {(queue.counts.mine_all + queue.counts.queue)
                ? "Переписка и детали появятся здесь"
                : "Новые обращения появятся здесь, когда пользователь напишет в поддержку"}
            </p>
            {presence !== "ACTIVE" && (
              // Owner request (2026-11-25): the same banner on the main
              // screen — an operator who just logged in or went offline
              // must see right away that chats are not coming.
              <div className="offline-banner centered" role="status">
                <span>
                  Вы в статусе «{presenceLabels[presence]}» — новые чаты вам
                  не приходят.
                </span>
                <button onClick={() => void changePresence("ACTIVE")}>
                  Стать активным
                </button>
              </div>
            )}
            {error && (
              <div className="error-banner centered">
                {error}
                <button onClick={() => setError("")}>×</button>
              </div>
            )}
          </div>
        )}
      </main>
      {current && (
        <aside
          {...{ inert: historyVisible || teamOpen ? "" : undefined }}
          aria-hidden={historyVisible || teamOpen || undefined}
          className={`details-panel ${details ? "" : "collapsed"} ${mobile === "details" ? "mobile-visible" : "mobile-hidden"}`}
        >
          <header className="details-header">
            <button
              className="mobile-back"
              onClick={() => setMobile("conversation")}
            >
              ←
            </button>
            <h3>Детали обращения</h3>
            <button
              className="icon-button"
              title="Свернуть детали"
              aria-label="Свернуть детали"
              onClick={() => setDetails(false)}
            >
              ×
            </button>
          </header>
          <div className="details-scroll">
            <section className="customer-card">
              <button
                className="ad-refresh-corner"
                title={adRefreshing ? "Обновляем из AD…" : "Обновить из AD"}
                aria-label="Обновить из AD"
                disabled={adRefreshing}
                onClick={() => void refreshAdInfo(current.user_id)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" className={adRefreshing ? "spin" : ""}>
                  <path d="M20 11A8 8 0 0 0 5.6 6.4L4 8" />
                  <path d="M4 4v4h4" />
                  <path d="M4 13a8 8 0 0 0 14.4 4.6L20 16" />
                  <path d="M20 20v-4h-4" />
                </svg>
              </button>
              {adPhotos[current.user_id] ? (
                <img
                  className="user-photo"
                  src={adPhotos[current.user_id]}
                  alt=""
                />
              ) : tagAvatars[current.user_id] ? (
                <img
                  className="user-photo"
                  src={tagAvatars[current.user_id]}
                  alt=""
                />
              ) : (
                <div className="user-avatar">
                  {initials(adInfo?.full_name || shortId(current.user_id))}
                </div>
              )}
              {adInfo?.available ? (
                <>
                  <h3>{adInfo.full_name || adInfo.login}</h3>
                  {adInfo.demo && <div className="ad-demo-note">Демо-данные: AD не подключён</div>}
                  <div className="ad-rows">
                    {adRow("Должность", adInfo.title)}
                    {adRow("Отдел", adInfo.department)}
                    {adRow("Компания", adInfo.company)}
                    {adRow("Тел.", adInfo.phone)}
                    {adRow("Моб.", adInfo.mobile)}
                    {adRow("Почта", adInfo.email)}
                    {adRow("Руководитель", adInfo.manager)}
                    {adInfo.password_changed_at && (
                      <div>
                        <span>Пароль изменён</span>
                        {formatMoscow(adInfo.password_changed_at)}
                      </div>
                    )}
                    {adInfo.password_expires_at &&
                      new Date(adInfo.password_expires_at).getTime() > Date.now() && (
                        <div>
                          <span>Пароль истекает</span>
                          через{" "}
                          {Math.ceil(
                            (new Date(adInfo.password_expires_at).getTime() -
                              Date.now()) /
                              86400000,
                          )}{" "}
                          дн.
                        </div>
                      )}
                    <div>
                      <span>Статус УЗ</span>
                      <b
                        className={
                          adInfo.disabled || adInfo.locked
                            ? "ad-status-bad"
                            : adInfo.disabled === false && adInfo.locked === false
                              ? "ad-status-ok"
                              : undefined
                        }
                      >
                        {adInfo.disabled
                          ? "Отключена"
                          : adInfo.locked
                            ? "Заблокирована"
                            : adInfo.disabled === false && adInfo.locked === false
                              ? "Активна"
                              : "Неизвестно"}
                      </b>
                    </div>
                  </div>
                  {(adInfo.disabled || adInfo.locked) && (
                    <div className="ad-warning">
                      Учётная запись {adInfo.disabled ? "отключена" : "заблокирована"} в
                      AD
                    </div>
                  )}
                </>
              ) : (
                <>
                  <h3>
                    {current.user_name || `Пользователь ${shortId(current.user_id)}`}
                  </h3>
                  <p>Корпоративный пользователь</p>
                </>
              )}
              {!detailsStale && current.ticket_id === selectedId && <UserInteractionRatings
                userId={current.user_id} token={auth.token} compact
                active={details && !historyVisible && !teamOpen && !kbLibraryOpen && !adminOpen}
                refreshKey={interactionRefreshKey(current.user_id)}
              />}
              <div className="ad-actions">
                <button type="button" className="ad-full-button" disabled={detailsStale} onClick={() => openUserDetails()}>
                  Полная информация
                </button>
              </div>
            </section>
            {detailsStale ? (
              <div className="ad-loading">
                <span className="ad-spinner" />
                Загружаем детали…
              </div>
            ) : (
              <>
            {/* Owner (2026-11-26): the status block is gone from the
                details panel — the header badge carries the status. */}
            <section className="detail-section">
              <div className="detail-label">SLA</div>
              <div
                className={`sla-card ${current.sla?.breached_at ? "breached" : ""} ${current.sla?.deadline && !current.sla?.breached_at ? "counting" : ""}`}
                onClick={() => void openSlaHistory()}
                title="История статусов и SLA"
              >
                <span className="sla-clock">◷</span>
                <div>
                  <strong>
                    Открыто{" "}
                    {formatMoscow(current.created_at)}
                  </strong>
                  <span>
                    В работе{" "}
                    {fmtDuration(Date.now() - new Date(current.created_at).getTime())}
                  </span>
                </div>
                <span className="sla-placeholder">
                  {current.sla?.breached_at
                    ? "SLA просрочен"
                    : current.sla?.deadline
                      ? `Ответ через ${Math.max(0, Math.ceil((new Date(current.sla.deadline).getTime() - Date.now()) / 60000))} мин`
                      : "SLA 15 мин"}
                </span>
              </div>
            </section>
            <section className="detail-section">
              <div className="detail-label">ПЕРЕМЕЩЕНИЯ</div>
              <div className="assignment-history">
                <span className="history-line" />
                {assignmentHistory.length ? (
                  assignmentHistory.slice(0, 3).map((event) => (
                    <div
                      className="history-event"
                      key={`${event.created_at}-${event.actor_id}`}
                    >
                      {moveText(event, assignmentName)}
                      <time>{ago(event.created_at)}</time>
                    </div>
                  ))
                ) : (
                  <div className="history-event">
                    {current.assignee_id
                      ? `Назначено оператору ${shortId(current.assignee_id)}`
                      : "Перемещений пока не было"}
                  </div>
                )}
              </div>
              <button className="quiet-action" onClick={() => setMovesOpen(true)}>
                  Посмотреть полностью
                </button>
            </section>
            <section className="detail-section">
              <div className="detail-label">ТЕГИ</div>
              <div className="tag-list">
                {ticketTags.map((tag) => (
                  <span className="tag" key={tag.tag_id}>
                    {tag.name}
                  </span>
                ))}
              </div>
            </section>
            <section className="detail-section action-section">
              <button
                onClick={() => {
                  setResolveOpen({ ticketId: current.ticket_id, userId: current.user_id, token: auth.token });
                }}
                disabled={
                  !current.assignee_id ||
                  current.status === "RESOLVED" ||
                  current.status === "CLOSED"
                }
                title={
                  !current.assignee_id
                    ? "Сначала назначьте оператора"
                    : "Обращение будет завершено; повторное сообщение пользователя создаст новое обращение"
                }
              >
                Закрыть обращение
              </button>
            </section>
              </>
            )}
          </div>
        </aside>
      )}
      {adminOpen && operatorRole !== "OPERATOR" && (
        <AdminPanel
          auth={auth}
          selfId={operatorId}
          role={operatorRole}
          ratingInvalidation={ratingInvalidation}
          onRoleChange={(role) => {
            setOperatorRole(role);
            if (role === "OPERATOR") setAdminOpen(false);
          }}
        />
      )}
      {transferOpen && current && (
        <div
          className="modal-backdrop"
          onClick={() => setTransferOpen(false)}
          role="presentation"
        >
          <div
            className="modal ad-modal"
            role="dialog"
            aria-label="Передать обращение сотруднику"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="modal-close"
              aria-label="Закрыть"
              onClick={() => setTransferOpen(false)}
            >
              ×
            </button>
            <div className="modal-title">Передать обращение сотруднику</div>
            {(() => {
              const reachable = colleagues.filter(
                (colleague) => (colleague.presence_status ?? "ACTIVE") === "ACTIVE",
              );
              return reachable.length ? (
                reachable.map((colleague) => (
                  <button
                    key={colleague.operator_id}
                    className="colleague-row"
                    onClick={() => setTransferConfirm(colleague)}
                  >
                    <span className="profile-avatar small">
                      {initials(colleague.display_name || colleague.email)}
                    </span>
                    <span className="colleague-name">
                      <span className="colleague-name-line">
                        {colleague.display_name || colleague.email}
                      </span>
                      <span className="muted">{colleague.email}</span>
                      <RatingBadge value={colleague.avg_rating} variant="compact" />
                    </span>
                  </button>
                ))
              ) : (
                <div className="past-empty">Нет активных сотрудников.</div>
              );
            })()}
            <button className="quiet-action" onClick={() => setTransferOpen(false)}>
              Закрыть
            </button>
          </div>
        </div>
      )}
      {transferConfirm && current && (
        <div
          className="modal-backdrop"
          onClick={() => setTransferConfirm(null)}
          role="presentation"
        >
          <div
            className="modal"
            role="dialog"
            aria-label="Подтверждение передачи"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-title">Передать обращение?</div>
            <p className="admin-muted" style={{ margin: 0 }}>
              Обращение #<TicketId id={current.ticket_id} /> уйдёт сотруднику{" "}
              <strong>{transferConfirm.display_name || transferConfirm.email}</strong>.
              Чат закроется в вашем рабочем месте, и пользователь получит
              уведомление о назначении.
            </p>
            <button
              className="resolve-submit"
              onClick={() => void transferToPerson(transferConfirm.operator_id)}
            >
              Да, передать
            </button>
            <button
              className="resolve-submit secondary"
              onClick={() => void inviteSpecialist(transferConfirm.operator_id)}
            >
              Пригласить специалистом
            </button>
            <button className="quiet-action" onClick={() => setTransferConfirm(null)}>
              Отмена
            </button>
          </div>
        </div>
      )}
      {kbVisited && (
        <div className="kb-workspace-root" hidden={!kbLibraryOpen}>
          <KnowledgeBaseWorkspace
            key={auth.token}
            token={auth.token}
            active={kbLibraryOpen}
            onArticlesChange={updateKbHints}
            onClose={() => setKbLibraryOpen(false)}
          />
        </div>
      )}
      {movesOpen && current && (
        <div
          className="modal-backdrop"
          onClick={() => setMovesOpen(false)}
          role="presentation"
        >
          <div
            className="modal"
            role="dialog"
            aria-label="Все перемещения обращения"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-title">
              Перемещения · #<TicketId id={current.ticket_id} />
            </div>
            <div className="moves-list">
              {assignmentHistory.map((event) => (
                <div
                  className="history-event"
                  key={`${event.created_at}-${event.actor_id}`}
                >
                  {moveText(event, assignmentName)}
                  <time>
                    {formatMoscow(event.created_at)}
                  </time>
                </div>
              ))}
              {!assignmentHistory.length && (
                <div className="past-empty">Перемещений пока не было.</div>
              )}
            </div>
            <button className="quiet-action" onClick={() => setMovesOpen(false)}>
              Закрыть
            </button>
          </div>
        </div>
      )}
      {slaTicket && (
        <div
          className="modal-backdrop"
          onClick={() => setSlaTicket(null)}
          role="presentation"
        >
          <div
            className="modal sla-modal"
            role="dialog"
            aria-label="История статусов и SLA"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="modal-close"
              aria-label="Закрыть"
              onClick={() => setSlaTicket(null)}
            >
              ×
            </button>
            <div className="modal-title">
              Статусы и SLA · #<TicketId id={slaTicket.ticket_id} />
            </div>
            <div className="sla-modal-summary">
              {slaTicket.sla?.breached_at ? (
                <span className="sla-breach-banner">
                  SLA просрочен — ответ оператора был позже 15 минут
                </span>
              ) : slaTicket.sla?.deadline ? (
                <span className="sla-ok-banner">
                  Ответ до{" "}
                  {formatMoscow(slaTicket.sla.deadline)}
                </span>
              ) : (
                <span className="sla-idle-banner">Часы SLA не идут</span>
              )}
            </div>
            <div className="sla-durations">
              {slaDurationRows(slaEvents, slaTicket.status).map((row) => (
                <div className="sla-duration-row" key={row.status}>
                  <span
                    className={`status-dot ${row.status.toLowerCase()}`}
                  />
                  <strong>{statusName[row.status as Ticket["status"]]}</strong>
                  <span className="sla-duration-value">{row.duration}</span>
                </div>
              ))}
              {!slaEvents.length && (
                <div className="past-empty">Переходов пока не было.</div>
              )}
            </div>
            <div className="sla-events-title">События</div>
            <div className="sla-events">
              {slaEvents.map((event, index) => (
                <div className="sla-event" key={`${event.kind}-${index}`}>
                  <span>
                    {formatSlaHistoryEvent(event)}
                  </span>
                  <time>
                    {formatMoscow(event.changed_at)}
                  </time>
                </div>
              ))}
              {!slaEvents.length && (
                <div className="past-empty">Событий пока нет.</div>
              )}
            </div>
            <button className="quiet-action" onClick={() => setSlaTicket(null)}>
              Закрыть
            </button>
          </div>
        </div>
      )}
      {resolveOpen && resolveOpen.ticketId === selectedId && resolveOpen.token === auth.token && (
        <InteractionResolveDialog key={`${resolveOpen.token}:${resolveOpen.ticketId}`}
          ticketId={resolveOpen.ticketId} token={resolveOpen.token} categories={categories}
          isCurrent={() => selectedRef.current === resolveOpen.ticketId && readCredentials().token === resolveOpen.token}
          onClose={() => setResolveOpen(null)}
          onResolved={() => {
            setInteractionRevisions(previous => ({ ...previous, [resolveOpen.userId]: (previous[resolveOpen.userId] ?? 0) + 1 }));
            setResolveOpen(null);
            selectedRef.current = null;
            setSelectedId(null);
            setCurrent(null);
            setToast("Тикет решён");
            void sync();
          }}
        />
      )}
      {teamVisited && (
        <div className="teams-workspace-root" hidden={!teamOpen}>
          <TeamsWorkspace token={auth.token} active={teamOpen} onBack={backToWork} ratingInvalidation={ratingInvalidation} refreshKey={teamRefreshKey} />
        </div>
      )}
      {userDetails && userDetails.token === auth.token && (
        <UserDetailsDialog user={userDetails} token={auth.token} load={loadUserDetails} onClose={() => setUserDetails(null)}
          initialTab={userDetails.initialTab} interactionRefreshKey={interactionRefreshKey(userDetails.userId)}
        />
      )}
      {historyVisited && (
        <div className="history-workspace-root" hidden={!historyPage}>
          <HistoryWorkspace key={auth.token} token={auth.token} mode="global" active={historyPage} onBack={backToWork} loadUserDetails={loadUserDetails} />
        </div>
      )}
      {userHistoryScopes.map(scope => (
        <div className="history-workspace-root" key={`${auth.token}:${scope.userId}:${scope.ticketId}`} hidden={userHistoryKey !== scope.ticketId}>
          <HistoryWorkspace token={auth.token} mode="user" userId={scope.userId} excludeTicketId={scope.ticketId} active={userHistoryKey === scope.ticketId} onBack={backToWork} loadUserDetails={loadUserDetails} />
        </div>
      ))}
      <NotificationCenter token={auth.token} theme={theme} store={notifications.store} state={notifications.state} alerts={alerts} openTarget={notificationTarget?.token === auth.token ? notificationTarget : null} />
      {toast && (
        <div className="toast">
          <span>✓</span>
          {toast}
        </div>
      )}
    </div>
  );
}
