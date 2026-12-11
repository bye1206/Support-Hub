import { useEffect, useMemo, useSyncExternalStore } from "react";

export type Notification = {
  id: string; seq: string; kind: string; ticket_id: string; user_id: string;
  conversation_id: string; actor_id: string | null;
  data: { actor_name?: string; specialist_name?: string; previous_operator_name?: string; target_operator_name?: string; reason?: "replaced" | "completed" | "unassigned"; delivery_state?: "rejected" | "unknown" | "local_error" };
  created_at: string; read_at: string | null; resolved_at: string | null;
};
export type NotificationPage = { items: Notification[]; next_cursor: string | null; has_more: boolean; unread_count: number; watermark: string };
type Count = { unread_count: number; watermark: string };
export type NotificationStatus = Pick<Notification, "id" | "read_at" | "resolved_at">;
type StatusPage = Count & { items: NotificationStatus[] };
export const notificationWindowLimit = 500;
export const hiddenNotificationKinds = new Set(["message.received"]);
type State = {
  open: boolean; unreadOnly: boolean; items: Notification[]; loaded: boolean; loading: boolean;
  cursor: string | null; hasMore: boolean; snapshot: string | null; count: number | null;
  error: string; countError: boolean; stale: boolean; mutating: boolean; windowed: boolean;
};
export const compareSequence = (a: string, b: string) => {
  const left = a.replace(/^0+(?=\d)/, ""), right = b.replace(/^0+(?=\d)/, "");
  return left.length === right.length ? (left < right ? -1 : left > right ? 1 : 0) : left.length < right.length ? -1 : 1;
};
export function notificationText(item: Notification) {
  const titles: Record<string, string> = {
    "message.received": "Новое сообщение пользователя",
    "ticket.assigned": "Вам назначено обращение", "ticket.transferred": "Обращение передано",
    "ticket.unassigned": "Назначение снято", "assignment.pending": "Ожидается назначение",
    "assignment.fulfilled": "Отложенное назначение выполнено", "assignment.cancelled": "Отложенное назначение отменено",
    "specialist.invited": "Приглашение специалистом", "specialist.left": "Специалист покинул обращение",
    "sla.breached": "Нарушен срок SLA", "delivery.problem": item.data.delivery_state === "unknown" ? "Доставка не подтверждена" : "Проблема доставки",
  };
  const reasons = { replaced: "Назначение заменено.", completed: "Обращение завершено.", unassigned: "Назначение снято." };
  const body = item.kind === "message.received" ? "Пользователь написал в обращение."
    : item.kind === "delivery.problem" ? "Проверьте состояние сообщения в обращении."
    : item.kind === "assignment.cancelled" && item.data.reason ? reasons[item.data.reason]
    : item.kind === "sla.breached" ? "Обращение требует внимания."
    : "Откройте обращение для просмотра подробностей.";
  return { title: titles[item.kind] || "Обновление обращения", body };
}

export class NotificationStore {
  state: State = { open: false, unreadOnly: true, items: [], loaded: false, loading: false, cursor: null, hasMore: false, snapshot: null, count: null, error: "", countError: false, stale: false, mutating: false, windowed: false };
  private listeners = new Set<() => void>();
  private controllers = new Set<AbortController>();
  private live = false;
  private scope = 0;
  private pageRevision = 0;
  private loadedPages = 1;
  private mutationRevision = 0;
  private countRequest = 0;
  private countApplied = 0;
  private countWatermark = "0";
  private syncing = false;
  private queued = false;
  private refreshQueued = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private read = new Map<string, string>();
  private pendingReads = new Set<string>();
  private readThrough: string | null = null;
  private mergeOnOpen = false;
  constructor(private token: string) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private patch(update: Partial<State>) { this.state = { ...this.state, ...update }; this.listeners.forEach(listener => listener()); }
  private async request<T>(path: string, body?: object, method?: string): Promise<T> {
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const response = await fetch(`/api/v1/operator/notifications${path}`, {
        signal: controller.signal, headers: { Authorization: `Bearer ${this.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        method: method || (body ? "POST" : "GET"), ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (path === "/status" && [404, 405, 501].includes(response.status)) throw new Error("Обновление статусов уведомлений недоступно. Обновите приложение или повторите попытку.");
      if (!response.ok) throw new Error(response.status === 422 ? "Срок действия списка истёк. Обновите список." : response.status === 404 ? "Уведомление недоступно." : "Не удалось загрузить уведомления. Повторите попытку.");
      const result = await response.json();
      if (controller.signal.aborted) throw new Error("aborted");
      return result as T;
    } finally { this.controllers.delete(controller); }
  }
  start() {
    this.live = true;
    if (this.token) this.invalidate();
    const interval = setInterval(() => this.invalidate(), 30000);
    const visible = () => { if (!document.hidden) this.invalidate(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      this.live = false; this.scope++; this.pageRevision++; this.syncing = false;
      this.controllers.forEach(controller => controller.abort());
      clearInterval(interval); clearTimeout(this.timer); this.timer = undefined;
      document.removeEventListener("visibilitychange", visible);
    };
  }
  invalidate = () => {
    if (!this.live || !this.token || document.hidden) return;
    if (this.syncing || this.state.mutating || this.state.loading) { this.queued = true; return; }
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.sync(); }, 100);
  };
  private countUpdate(data: Count, request: number, revision: number): Partial<State> {
    if (revision !== this.mutationRevision || request < this.countApplied || typeof data.watermark !== "string" || !Number.isInteger(data.unread_count)) return {};
    if (compareSequence(data.watermark, this.countWatermark) < 0) return {};
    this.countApplied = request; this.countWatermark = data.watermark;
    return { count: data.unread_count, countError: false };
  }
  private reconcile(items: Notification[]) {
    return items.map(item => {
      if (item.read_at) this.read.set(item.id, item.read_at);
      return { ...item, read_at: this.read.get(item.id) || (this.readThrough && compareSequence(item.seq, this.readThrough) <= 0 ? new Date().toISOString() : null) };
    });
  }
  private async sync() {
    if (!this.live || document.hidden) return;
    if (this.state.mutating || this.state.loading) { this.queued = true; return; }
    this.syncing = true; this.queued = false;
    const scope = this.scope, revision = this.mutationRevision, pageRevision = this.pageRevision, request = ++this.countRequest;
    if (this.state.open) {
      const refresh = !this.state.loaded || this.refreshQueued;
      this.refreshQueued = false;
      await this.load(refresh ? "refresh" : "background");
    } else {
      try {
        const count = await this.request<Count>("/unread-count");
        if (this.live && scope === this.scope && pageRevision === this.pageRevision && !this.state.mutating) this.patch(this.countUpdate(count, request, revision));
      } catch { if (this.live && scope === this.scope && pageRevision === this.pageRevision && revision === this.mutationRevision) this.patch({ countError: true }); }
    }
    if (scope !== this.scope) return;
    this.syncing = false;
    this.resume();
  }
  private resume() {
    if (!this.live || document.hidden || this.syncing || this.state.loading || this.state.mutating) return;
    if (this.refreshQueued && this.state.open) {
      this.refreshQueued = false; this.queued = false;
      void this.load("refresh");
    } else if (this.queued) this.invalidate();
  }
  setOpen = (open: boolean) => {
    if (open === this.state.open) return;
    this.pageRevision++;
    if (!open) { this.refreshQueued = false; this.mergeOnOpen = false; }
    this.patch({ open, loading: false });
    if (open) {
      if (!this.state.loaded) void this.load("refresh");
      else { this.mergeOnOpen = true; this.invalidate(); }
    }
  };
  setFilter = (unreadOnly: boolean) => {
    if (unreadOnly === this.state.unreadOnly) return;
    this.pageRevision++; this.loadedPages = 1; this.refreshQueued = false;
    this.patch({ unreadOnly, items: [], loaded: false, loading: false, cursor: null, hasMore: false, snapshot: null, error: "", stale: false, windowed: false });
    void this.load("refresh");
  };
  refresh = () => {
    if (this.state.loading || this.state.mutating) this.refreshQueued = true;
    else void this.load("refresh");
  };
  loadMore = () => { if (this.state.hasMore && this.state.cursor) void this.load("more"); };
  private async statuses(items: Notification[], valid: () => boolean) {
    const ids = [...new Set(items.map(item => item.id))];
    const statuses = new Map<string, NotificationStatus>();
    let count: Count | null = null;
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 200) {
      if (!valid()) return null;
      const batch = ids.slice(offset, offset + 200);
      const result = await this.request<StatusPage>("/status", { ids: batch });
      if (!valid()) return null;
      if (!Array.isArray(result.items) || typeof result.watermark !== "string" || !Number.isInteger(result.unread_count)) throw new Error("Не удалось проверить статусы уведомлений. Повторите попытку.");
      const requested = new Set(batch);
      result.items.forEach(item => { if (requested.has(item.id)) statuses.set(item.id, item); });
      count = result;
    }
    return { items: items.flatMap(item => {
      const status = statuses.get(item.id);
      return status ? [{ ...item, read_at: status.read_at, resolved_at: status.resolved_at }] : [];
    }), count: count! };
  }
  private async load(mode: "refresh" | "more" | "background") {
    if (!this.live || !this.state.open || this.state.loading) return;
    if (this.state.mutating) { this.queued = true; if (mode === "refresh") this.refreshQueued = true; return; }
    const revision = ++this.pageRevision, scope = this.scope, mutation = this.mutationRevision;
    const request = ++this.countRequest, unreadOnly = this.state.unreadOnly;
    const current = () => this.live && scope === this.scope && revision === this.pageRevision;
    const valid = () => current() && !document.hidden && mutation === this.mutationRevision && !this.state.mutating;
    const params = new URLSearchParams({ unread_only: String(unreadOnly), limit: "50" });
    if (mode === "more" && this.state.cursor) params.set("cursor", this.state.cursor);
    this.patch({ loading: true, ...(mode !== "background" ? { error: "" } : {}) });
    try {
      let page = await this.request<NotificationPage>(`?${params}`);
      if (!valid()) return;
      const watermark = page.watermark;
      let incoming = page.items, pages = 1;
      if (mode === "refresh") {
        const cursors = new Set<string>();
        while (pages < this.loadedPages && page.has_more && page.next_cursor) {
          if (cursors.has(page.next_cursor)) throw new Error("Не удалось обновить диапазон уведомлений. Повторите попытку.");
          cursors.add(page.next_cursor);
          params.set("cursor", page.next_cursor);
          page = await this.request<NotificationPage>(`?${params}`);
          if (!valid()) return;
          incoming = [...incoming, ...page.items]; pages++;
        }
      }
      const previous = this.state.items;
      const previousIds = new Set(previous.map(item => item.id));
      const snapshot = this.state.snapshot;
      const wantsMerge = mode === "background" && (this.mergeOnOpen || this.loadedPages <= 1);
      const oldest = incoming.at(-1);
      const contiguous = snapshot !== null && (!page.has_more || (oldest !== undefined && compareSequence(oldest.seq, snapshot) <= 0));
      const mergedCount = wantsMerge ? new Set([...previousIds, ...incoming.map(item => item.id)]).size : 0;
      const merge = wantsMerge && contiguous && mergedCount <= notificationWindowLimit;
      const replace = wantsMerge && !merge && this.loadedPages <= 1;
      const effective: "refresh" | "more" | "background" = replace ? "refresh" : mode;
      const merged = new Map((merge ? [...previous, ...incoming] : effective === "background" ? previous : effective === "more" ? [...previous, ...incoming] : incoming).map(item => [item.id, item]));
      const ordered = [...merged.values()].sort((a, b) => compareSequence(b.seq, a.seq));
      const windowed = effective === "refresh" ? false : this.state.windowed || ordered.length > notificationWindowLimit;
      const candidates = ordered.slice(-notificationWindowLimit);
      const status = await this.statuses(candidates, valid);
      if (!status || !valid()) return;
      const items = this.reconcile(status.items).filter(item => !unreadOnly || !item.read_at);
      const retained = new Set(items.map(item => item.id));
      this.read.forEach((_, id) => { if (!retained.has(id) && !this.pendingReads.has(id)) this.read.delete(id); });
      if (effective === "refresh") this.loadedPages = pages;
      if (effective === "more") this.loadedPages = Math.min(notificationWindowLimit / 50, this.loadedPages + 1);
      if (mode === "background" || effective === "refresh") this.mergeOnOpen = false;
      const listing = merge
        ? { snapshot: watermark, ...(previous.length ? {} : { cursor: page.next_cursor, hasMore: page.has_more }) }
        : effective !== "background" ? { cursor: page.next_cursor, hasMore: page.has_more, ...(effective === "refresh" ? { snapshot: watermark } : {}) } : {};
      this.patch({ ...this.countUpdate(status.count, request, mutation), items, loaded: true, windowed, error: "", stale: effective === "background" && !merge ? incoming.some(item => !previousIds.has(item.id) && compareSequence(item.seq, snapshot || "0") > 0) : false, ...listing });
    } catch (cause) {
      if (valid()) this.patch({ error: cause instanceof Error ? cause.message : "Не удалось загрузить уведомления.", stale: this.state.loaded });
    } finally {
      if (current()) {
        this.patch({ loading: false });
        if (mutation !== this.mutationRevision) { this.queued = true; if (mode === "refresh") this.refreshQueued = true; }
        this.resume();
      }
    }
  }
  markRead = (id: string) => this.mutate(id);
  markAll = () => this.mutate();
  remove = (id: string) => this.erase(id);
  clearRead = () => this.erase();
  private async erase(id?: string) {
    if (!this.live || this.state.mutating) return;
    const previous = this.state.items, previousCount = this.state.count;
    const removed = id ? previous.filter(item => item.id === id) : previous.filter(item => item.read_at);
    if (id && !removed.length) return;
    const scope = this.scope, revision = ++this.mutationRevision, request = ++this.countRequest;
    const unreadRemoved = removed.filter(item => !item.read_at).length;
    this.patch({
      mutating: true, error: "", items: previous.filter(item => !removed.some(row => row.id === item.id)),
      ...(previousCount === null ? {} : { count: Math.max(0, previousCount - unreadRemoved) }),
    });
    try {
      const result = await this.request<Count>(id ? `/${encodeURIComponent(id)}` : "/clear", id ? undefined : {}, id ? "DELETE" : "POST");
      if (!this.live || scope !== this.scope) return;
      this.patch({ ...this.countUpdate(result, request, revision), error: "" });
    } catch (cause) {
      if (this.live && scope === this.scope && revision === this.mutationRevision) this.patch({ items: previous, count: previousCount, error: cause instanceof Error ? cause.message : "Не удалось удалить уведомление." });
    } finally {
      if (this.live && scope === this.scope) {
        this.patch({ mutating: false });
        this.queued = true;
        this.resume();
      }
    }
  }
  private async mutate(id?: string) {
    if (!this.live || (id && this.read.has(id))) return;
    if (this.state.mutating) { if (id) this.pendingReads.add(id); return; }
    const scope = this.scope, revision = ++this.mutationRevision;
    let through = this.state.snapshot;
    const fresh = !id && (through === null || this.state.stale || compareSequence(this.countWatermark, through) > 0);
    this.patch({ mutating: true, error: "" });
    try {
      if (fresh) {
        const page = await this.request<NotificationPage>(`?${new URLSearchParams({ unread_only: String(this.state.unreadOnly), limit: "50" })}`);
        if (!this.live || scope !== this.scope) return;
        if (typeof page.watermark !== "string" || !/^\d+$/.test(page.watermark)) throw new Error("Не удалось отметить прочитанным.");
        through = page.watermark;
        this.mergeOnOpen = true;
      }
      const request = ++this.countRequest;
      const result = await this.request<Count & { read_at?: string }>(id ? `/${encodeURIComponent(id)}/read` : "/read-all", id ? {} : { through });
      if (!this.live || scope !== this.scope) return;
      if (id) this.read.set(id, result.read_at || new Date().toISOString());
      else if (through && (!this.readThrough || compareSequence(through, this.readThrough) > 0)) this.readThrough = through;
      this.patch({ ...this.countUpdate(result, request, revision), items: this.reconcile(this.state.items).filter(item => !this.state.unreadOnly || !item.read_at) });
    } catch (cause) {
      if (this.live && scope === this.scope) this.patch({ error: cause instanceof Error ? cause.message : "Не удалось отметить прочитанным." });
    } finally {
      if (this.live && scope === this.scope) {
        this.patch({ mutating: false });
        const next = [...this.pendingReads].find(item => !this.read.has(item));
        this.pendingReads.forEach(item => { if (this.read.has(item) || item === next) this.pendingReads.delete(item); });
        if (next) void this.mutate(next);
        else { this.queued = true; this.resume(); }
      }
    }
  }
}

export function useNotifications(token: string) {
  const store = useMemo(() => new NotificationStore(token), [token]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  useEffect(() => store.start(), [store]);
  return { store, state };
}
