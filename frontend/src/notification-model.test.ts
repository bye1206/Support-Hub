import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareSequence, NotificationStore, notificationText, notificationWindowLimit, type Notification } from "./notification-model";

const base = "/api/v1/operator/notifications";
const date = "2026-11-30T10:00:00Z";
const record = (index: number): Notification => ({ id: `11111111-1111-1111-1111-${String(index + 1000).padStart(12, "0")}`, seq: String(9007199254749999n - BigInt(index)), kind: "delivery.problem", ticket_id: "22222222-2222-2222-2222-222222222222", user_id: "33333333-3333-3333-3333-333333333333", conversation_id: "44444444-4444-4444-4444-444444444444", actor_id: null, data: { delivery_state: "unknown" }, created_at: date, read_at: null, resolved_at: null });
const json = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => JSON.parse(JSON.stringify(data)) });
type Response = ReturnType<typeof json>;
const deferred = () => { let resolve!: (value: Response) => void; const promise = new Promise<Response>(yes => { resolve = yes; }); return { resolve, promise }; };
const settle = async () => { for (let i = 0; i < 120; i++) await Promise.resolve(); };

function backend(total = 180) {
  const server = {
    items: Array.from({ length: total }, (_, index) => record(index)),
    intercept: undefined as undefined | ((url: string, init: RequestInit | undefined, response: Response) => Response | Promise<Response> | undefined),
  };
  const count = () => ({ unread_count: server.items.filter(item => !item.read_at).length, watermark: server.items[0]?.seq || "0" });
  const cursors = new Map<string, { unread: boolean; watermark: string; after: string }>();
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), path = url.split("?")[0], body = init?.body ? JSON.parse(String(init.body)) : null;
    let response: Response;
    if (path === `${base}/unread-count`) response = json(count());
    else if (path === `${base}/status`) {
      expect(init?.method).toBe("POST"); expect(body.ids.length).toBeLessThanOrEqual(200);
      expect(new Set(body.ids).size).toBe(body.ids.length);
      response = json({ items: server.items.filter(item => body.ids.includes(item.id)).map(({ id, read_at, resolved_at }) => ({ id, read_at, resolved_at })), ...count() });
    } else if (path === `${base}/read-all`) {
      const unread = count().unread_count;
      server.items = server.items.map(item => compareSequence(item.seq, body.through) <= 0 ? { ...item, read_at: date } : item);
      response = json({ through: body.through, updated: unread - count().unread_count, ...count() });
    } else if (path.endsWith("/read")) {
      const id = path.split("/").at(-2)!;
      server.items = server.items.map(item => item.id === id ? { ...item, read_at: date } : item);
      response = json({ id, read_at: date, ...count() });
    } else if (init?.method === "DELETE") {
      const id = path.split("/").at(-1)!;
      server.items = server.items.filter(item => item.id !== id);
      response = json({ id, deleted: true, ...count() });
    } else if (path.endsWith("/clear")) {
      server.items = server.items.filter(item => !item.read_at);
      response = json({ deleted: 1, ...count() });
    } else {
      expect(path).toBe(base);
      const params = new URL(url, "http://localhost").searchParams;
      expect(params.get("limit")).toBe("50");
      const unread = params.get("unread_only") === "true";
      const cursor = params.get("cursor"), previous = cursor ? cursors.get(cursor) : null;
      if (cursor && (!previous || previous.unread !== unread)) response = json({ detail: "Invalid cursor" }, 422);
      else {
        const watermark = previous?.watermark || count().watermark;
        const candidates = server.items.filter(item => (!unread || !item.read_at) && compareSequence(item.seq, watermark) <= 0 && (!previous || compareSequence(item.seq, previous.after) < 0));
        const items = candidates.slice(0, 50), has_more = candidates.length > 50;
        const next_cursor = has_more ? `opaque+/=${cursors.size}` : null;
        if (next_cursor) cursors.set(next_cursor, { unread, watermark, after: items.at(-1)!.seq });
        response = json({ items, next_cursor, has_more, ...count(), watermark });
      }
    }
    return server.intercept?.(url, init, response) ?? response;
  });
  vi.stubGlobal("fetch", fetcher);
  const change = (index: number, update: Partial<Notification>) => { server.items = server.items.map(item => item.id === record(index).id ? { ...item, ...update } : item); };
  const statusCalls = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/status"));
  return { server, fetcher, count, change, statusCalls };
}

describe("personal notification model", () => {
  let documentStub: EventTarget & { hidden: boolean };
  const stops: (() => void)[] = [];
  const start = (token = "own-token") => { const store = new NotificationStore(token); stops.push(store.start()); return store; };
  const loaded = async (pages = 3, unread = false) => {
    const store = start(); store.setOpen(true); if (!unread) store.setFilter(false); await settle();
    if (unread && !store.state.unreadOnly) { store.setFilter(true); await settle(); }
    for (let index = 1; index < pages; index++) { store.loadMore(); await settle(); }
    await vi.advanceTimersByTimeAsync(100);
    return store;
  };
  beforeEach(() => {
    vi.useFakeTimers(); documentStub = Object.assign(new EventTarget(), { hidden: false }); vi.stubGlobal("document", documentStub);
  });
  afterEach(() => { stops.splice(0).forEach(stop => stop()); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("compares large decimal strings exactly and generates safe Russian titles", () => {
    expect(compareSequence("9007199254740993", "9007199254740994")).toBe(-1);
    expect(compareSequence("100000000000000000000", "99999999999999999999")).toBe(1);
    expect(compareSequence("0005", "5")).toBe(0);
    expect(notificationText(record(0)).title).toBe("Доставка не подтверждена");
    expect(notificationText({ ...record(0), data: { actor_name: "token traceback stack secret" } }).body).not.toContain("secret");
    for (const kind of ["ticket.assigned", "ticket.transferred", "ticket.unassigned", "assignment.pending", "assignment.fulfilled", "assignment.cancelled", "specialist.invited", "specialist.left", "sla.breached", "delivery.problem"])
      expect(notificationText({ ...record(0), kind }).title).not.toBe("Обновление обращения");
  });

  it("labels message.received without a fabricated preview, raw kind or personal data", () => {
    const expected = { title: "Новое сообщение пользователя", body: "Пользователь написал в обращение." };
    expect(notificationText({ ...record(0), kind: "message.received", data: {} })).toEqual(expected);
    expect(notificationText({ ...record(0), kind: "message.received", data: { actor_name: "Личное имя private@example.test", specialist_name: "Скрытый специалист" } })).toEqual(expected);
  });

  it("keeps message notifications server-authoritative, deduplicated and compatible with counts, reads and filters", async () => {
    const { server, change, fetcher } = backend(2);
    change(0, { kind: "message.received", data: {} });
    server.intercept = (url, _init, response) => url.includes("?") ? response.json().then(page => json({ ...page, items: [...page.items, ...page.items] })) : undefined;
    const store = start();
    await vi.advanceTimersByTimeAsync(100);
    expect(store.state.count).toBe(2);
    expect(store.state.items).toEqual([]);
    store.setOpen(true); await settle();
    expect(store.state.items).toHaveLength(2);
    expect(store.state.items[0]).toMatchObject({ id: record(0).id, kind: "message.received", data: {}, ticket_id: record(0).ticket_id });
    const incoming = { ...record(-1), kind: "message.received", data: {} };
    server.items.unshift(incoming);
    store.invalidate(); store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.count).toBe(3);
    expect(store.state.stale).toBe(false);
    expect(store.state.items.map(item => item.id)).toEqual([incoming.id, record(0).id, record(1).id]);
    store.refresh(); await settle();
    expect(store.state.items).toHaveLength(3);
    expect(store.state.items[0]).toEqual(incoming);
    await store.markRead(incoming.id);
    await store.markRead(incoming.id);
    expect(store.state.count).toBe(2);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith(`/${incoming.id}/read`))).toHaveLength(1);
    store.setFilter(true); await settle();
    expect(store.state.items).toHaveLength(2);
    expect(store.state.items.some(item => item.id === incoming.id)).toBe(false);
    await store.markAll();
    expect(store.state.items).toEqual([]);
    expect(store.state.count).toBe(0);
    store.setFilter(false); await settle();
    expect(store.state.items).toHaveLength(3);
    expect(store.state.items.every(item => item.read_at)).toBe(true);
    expect(store.state.items.some(item => item.kind === "message.received")).toBe(true);
  });

  it("rolls back a failed delete and confirms a successful one", async () => {
    const { server, fetcher } = backend(2);
    const store = start(); store.setOpen(true); store.setFilter(false); await settle();
    const before = store.state.items, count = store.state.count;
    server.intercept = (_url, init) => init?.method === "DELETE" ? json({ detail: "gone" }, 404) : undefined;
    await store.remove(record(0).id);
    expect(store.state.items).toEqual(before); expect(store.state.count).toBe(count);
    expect(store.state.error).toBe("Уведомление недоступно.");
    expect(fetcher.mock.calls.some(([url, init]) => String(url).endsWith(`/${record(0).id}`) && init?.method === "DELETE")).toBe(true);
    server.intercept = undefined;
    await store.remove(record(0).id);
    expect(store.state.items.map(item => item.id)).toEqual([record(1).id]);
    expect(store.state.count).toBe(1);
  });

  it("loads only own count before opening, encodes opaque cursors and resets the filter snapshot", async () => {
    const { fetcher } = backend(); const store = start();
    await vi.advanceTimersByTimeAsync(100);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0][0]).toBe(`${base}/unread-count`);
    store.setOpen(true); store.setFilter(false); await settle(); store.loadMore(); store.loadMore(); await settle();
    expect(store.state.items).toHaveLength(100);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("cursor=opaque%2B%2F%3D"))).toBe(true);
    store.setFilter(true); await settle();
    expect(store.state.items).toHaveLength(50);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("?")).at(-1)?.[0]).toBe(`${base}?unread_only=true&limit=50`);
    for (const [, init] of fetcher.mock.calls) expect(init?.headers).toMatchObject({ Authorization: "Bearer own-token" });
  });

  it.each([false, true].flatMap(unread => ["event", "poll", "refresh"].map(trigger => ({ unread, trigger }))))("reconciles all 150 loaded records under $trigger (unread=$unread) without stale merges", async ({ unread, trigger }) => {
    const { server, change, count, statusCalls } = backend(); const store = await loaded(3, unread);
    const snapshot = store.state.snapshot, cursor = store.state.cursor;
    change(0, { read_at: date }); change(75, { resolved_at: date });
    server.items = [record(-1), ...server.items.filter(item => item.id !== record(125).id)];
    const baseline = statusCalls().length;
    if (trigger === "refresh") { store.refresh(); await settle(); }
    else if (trigger === "poll") await vi.advanceTimersByTimeAsync(30000);
    else { store.invalidate(); await vi.advanceTimersByTimeAsync(100); }
    expect(store.state.items.find(item => item.id === record(75).id)?.resolved_at).toBe(date);
    expect(store.state.items.some(item => item.id === record(125).id)).toBe(false);
    expect(store.state.items.find(item => item.id === record(0).id)?.read_at).toBe(unread ? undefined : date);
    expect(store.state.count).toBe(count().unread_count);
    if (trigger === "refresh") {
      expect(store.state.items.map(item => item.id)).toEqual(server.items.filter(item => !unread || !item.read_at).slice(0, 150).map(item => item.id));
      expect(store.state.snapshot).toBe(record(-1).seq); expect(store.state.stale).toBe(false);
    } else {
      expect(store.state.items.some(item => item.id === record(-1).id)).toBe(false);
      expect(store.state.items).toHaveLength(unread ? 148 : 149);
      expect(store.state.snapshot).toBe(snapshot); expect(store.state.cursor).toBe(cursor); expect(store.state.stale).toBe(true);
      expect(JSON.parse(String(statusCalls()[baseline][1]?.body)).ids).toHaveLength(150);
    }
  });

  it("batches all 250 loaded IDs into 200 + 50 and atomically removes omitted records in All", async () => {
    const { server, change, statusCalls } = backend(260); const store = await loaded(5);
    change(220, { resolved_at: date }); server.items = server.items.filter(item => ![record(5).id, record(205).id].includes(item.id));
    const before = store.state.items, oldCount = store.state.count;
    const observed: { items: Notification[]; count: number | null }[] = [];
    const unsubscribe = store.subscribe(() => observed.push({ items: store.state.items, count: store.state.count }));
    const baseline = statusCalls().length; store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    unsubscribe();
    expect(observed.every(state => state.items === before ? state.count === oldCount : state.count === 258)).toBe(true);
    expect(statusCalls().slice(baseline).map(([, init]) => JSON.parse(String(init?.body)).ids.length)).toEqual([200, 50]);
    expect(store.state.items).toHaveLength(248); expect(store.state.count).toBe(258);
    expect(store.state.items.find(item => item.id === record(220).id)?.resolved_at).toBe(date);
  });

  it.each([503, 404])("keeps the entire previous list and count on a partial status failure (%s), then repairs coherently", async status => {
    const { server, change, count } = backend(260); const store = await loaded(5);
    const old = store.state.items, oldCount = store.state.count, oldSnapshot = store.state.snapshot, oldCursor = store.state.cursor;
    change(0, { read_at: date }); change(220, { resolved_at: date }); server.items = server.items.filter(item => item.id !== record(230).id);
    let batches = 0;
    server.intercept = url => url.endsWith("/status") && ++batches === 2 ? json({ detail: "secret stack token" }, status) : undefined;
    store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.items).toBe(old); expect(store.state.count).toBe(oldCount);
    expect(store.state.snapshot).toBe(oldSnapshot); expect(store.state.cursor).toBe(oldCursor);
    expect(store.state.error).not.toMatch(/secret|stack|token/);
    expect(store.state.error).toContain(status === 404 ? "Обновление статусов уведомлений недоступно" : "Не удалось загрузить");
    server.intercept = undefined; store.refresh(); await settle();
    expect(store.state.items).toHaveLength(250); expect(store.state.count).toBe(count().unread_count);
    expect(store.state.items[0].read_at).toBe(date);
    expect(store.state.items.find(item => item.id === record(220).id)?.resolved_at).toBe(date);
    expect(store.state.items.some(item => item.id === record(230).id)).toBe(false); expect(store.state.error).toBe("");
  });

  it("does not publish partial explicit ranges or merge unchecked old rows after retry", async () => {
    const { server } = backend(); const store = await loaded(3, true); const old = store.state.items;
    server.items = server.items.map((item, index) => index < 100 ? { ...item, read_at: date } : item);
    server.intercept = url => url.includes("cursor=") ? json({ detail: "failed page" }, 503) : undefined;
    store.refresh(); await settle();
    expect(store.state.items).toBe(old); expect(store.state.count).toBe(180);
    server.intercept = undefined; store.refresh(); await settle();
    expect(store.state.items.map(item => item.id)).toEqual(server.items.filter(item => !item.read_at).map(item => item.id));
    expect(store.state.items).toHaveLength(80); expect(store.state.hasMore).toBe(false); expect(store.state.count).toBe(80);
  });

  it.each(["single", "all"])("rejects late pre-%s batches and same-watermark counts without marking a concurrent arrival read", async mode => {
    const { server, change, count } = backend(260); const store = await loaded(5, true);
    const pinned = store.state.snapshot; server.items = [record(-1), ...server.items]; change(220, { resolved_at: date });
    const delayed = deferred(); let captured!: Response; let batches = 0;
    server.intercept = (url, _init, response) => { if (url.endsWith("/status") && ++batches === 2) { captured = response; return delayed.promise; } };
    store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(captured).toBeTruthy(); expect(store.state.items.find(item => item.id === record(220).id)?.resolved_at).toBeNull();
    if (mode === "single") await store.markRead(record(0).id); else await store.markAll();
    expect(store.state.count).toBe(count().unread_count);
    const afterRead = store.state.items;
    delayed.resolve(captured); await settle();
    expect(store.state.items).toBe(afterRead); expect(store.state.count).toBe(count().unread_count); expect(store.state.snapshot).toBe(pinned);
    expect(server.items[0].read_at).toBeNull();
    server.intercept = undefined; await vi.advanceTimersByTimeAsync(100);
    expect(store.state.items.some(item => item.id === record(-1).id)).toBe(false);
    store.refresh(); await settle();
    expect(store.state.items[0].id).toBe(record(-1).id); expect(store.state.items[0].read_at).toBeNull();
  });

  it("queues explicit refresh while read-all is pending and reads through a freshly fetched watermark when the list is stale", async () => {
    const { server, fetcher } = backend(); const store = await loaded(); const pinned = store.state.snapshot;
    server.items = [record(-1), ...server.items]; store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.stale).toBe(true);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith("/read-all")) { captured = response; return delayed.promise; } };
    const pending = store.markAll(); store.refresh(); await settle();
    expect(store.state.snapshot).toBe(pinned);
    expect(JSON.parse(String(fetcher.mock.calls.find(([url]) => String(url).endsWith("/read-all"))?.[1]?.body))).toEqual({ through: record(-1).seq });
    delayed.resolve(captured); await pending; await settle();
    expect(store.state.snapshot).toBe(record(-1).seq); expect(store.state.count).toBe(0);
    expect(store.state.items.every(item => item.read_at)).toBe(true);
  });

  it("merges a fresh first page into All when reopening without paging and keeps string order", async () => {
    const { server } = backend(); const store = await loaded(1);
    store.setOpen(false);
    server.items = [record(-2), record(-1), ...server.items];
    store.setOpen(true); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.stale).toBe(false);
    expect(store.state.items.slice(0, 3).map(item => item.id)).toEqual([record(-2).id, record(-1).id, record(0).id]);
    expect(new Set(store.state.items.map(item => item.id)).size).toBe(store.state.items.length);
    expect(store.state.snapshot).toBe(record(-2).seq);
    store.loadMore(); await settle();
    expect(store.state.items).toHaveLength(102);
    expect(new Set(store.state.items.map(item => item.id)).size).toBe(102);
  });

  it("merges new arrivals on reopen even after paging, within the window limit", async () => {
    const { server } = backend(); const store = await loaded(3);
    store.setOpen(false);
    server.items = [record(-1), ...server.items];
    store.setOpen(true); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.items[0].id).toBe(record(-1).id);
    expect(store.state.items).toHaveLength(151);
    expect(store.state.stale).toBe(false);
  });

  it("replaces a non-contiguous first page instead of leaving a gap", async () => {
    const { server } = backend(); const store = await loaded(1);
    server.items = [...Array.from({ length: 60 }, (_, index) => record(-60 + index)), ...server.items];
    store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.items.map(item => item.id)).toEqual(server.items.slice(0, 50).map(item => item.id));
    expect(store.state.stale).toBe(false);
    store.loadMore(); await settle();
    expect(store.state.items.map(item => item.id)).toEqual(server.items.slice(0, 100).map(item => item.id));
  });

  it("enables read-all after a tab switch clears the snapshot and fetches the current watermark", async () => {
    const { server, fetcher } = backend(); const store = await loaded(1);
    server.items = [record(-1), ...server.items];
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.includes("unread_only=true") && !captured) { captured = response; return delayed.promise; } };
    store.setFilter(true);
    expect(store.state.snapshot).toBeNull();
    server.intercept = undefined;
    await store.markAll();
    expect(JSON.parse(String(fetcher.mock.calls.find(([url]) => String(url).endsWith("/read-all"))?.[1]?.body))).toEqual({ through: record(-1).seq });
    expect(store.state.count).toBe(0);
    delayed.resolve(captured); await settle(); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.items).toEqual([]);
    expect(server.items.every(item => item.read_at)).toBe(true);
  });

  it.each(["filter", "close", "auth"])("discards late status batches across %s scope changes", async action => {
    const { server, statusCalls } = backend(260); const store = await loaded(5);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith("/status") && !captured) { captured = response; return delayed.promise; } };
    store.invalidate(); await vi.advanceTimersByTimeAsync(100); const baseline = statusCalls().length;
    if (action === "filter") { store.setFilter(true); await settle(); }
    else if (action === "close") store.setOpen(false);
    else stops.pop()?.();
    const current = action === "auth" ? start("next-token") : store;
    const before = current.state.items, count = current.state.count;
    delayed.resolve(captured); await settle();
    expect(current.state.items).toBe(before); expect(current.state.count).toBe(count);
    expect(statusCalls().length - baseline).toBe(action === "filter" ? 1 : 0);
    if (action === "auth") { expect(current.state.items).toEqual([]); expect(current.state.count).toBeNull(); }
  });

  it("coalesces event bursts during both batches into exactly one trailing full reconciliation", async () => {
    const { server, statusCalls } = backend(260); const store = await loaded(5);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith("/status") && !captured) { captured = response; return delayed.promise; } };
    const baseline = statusCalls().length;
    store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 100; i++) store.invalidate();
    delayed.resolve(captured); await settle(); await vi.advanceTimersByTimeAsync(100);
    expect(statusCalls().length - baseline).toBe(4);
    await vi.advanceTimersByTimeAsync(500); expect(statusCalls().length - baseline).toBe(4);
  });

  it("pauses polling and remaining batches when hidden, then reconciles on visibility", async () => {
    const { server, fetcher } = backend(260); const store = await loaded(5);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith("/status") && !captured) { captured = response; return delayed.promise; } };
    store.invalidate(); await vi.advanceTimersByTimeAsync(100); const before = store.state.items, baseline = fetcher.mock.calls.length;
    documentStub.hidden = true; delayed.resolve(captured); await settle();
    await vi.advanceTimersByTimeAsync(90000); store.invalidate();
    expect(fetcher.mock.calls.length).toBe(baseline); expect(store.state.items).toBe(before);
    documentStub.hidden = false; documentStub.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(100);
    expect(fetcher.mock.calls.length).toBe(baseline + 3);
  });

  it("resumes an initial list cancelled by backgrounding without requiring a manual retry", async () => {
    const { server, fetcher } = backend();
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.includes("?") && !captured) { captured = response; return delayed.promise; } };
    const store = start(); store.setOpen(true);
    documentStub.hidden = true; delayed.resolve(captured); await settle();
    expect(store.state.loaded).toBe(false);
    const baseline = fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30000); expect(fetcher.mock.calls.length).toBe(baseline);
    documentStub.hidden = false; documentStub.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(100);
    expect(store.state.loaded).toBe(true); expect(store.state.items).toHaveLength(50); expect(store.state.count).toBe(180);
  });

  it("serializes read clicks, keeps idempotent confirmation and resumes a filter selected during mutation", async () => {
    const { server, fetcher } = backend(); const store = await loaded();
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith(`/${record(0).id}/read`)) { captured = response; return delayed.promise; } };
    const pending = store.markRead(record(0).id); void store.markRead(record(1).id);
    store.setFilter(true); await settle();
    expect(store.state.loaded).toBe(false);
    delayed.resolve(captured); await pending; await settle();
    expect(store.state.loaded).toBe(true); expect(store.state.unreadOnly).toBe(true);
    expect(store.state.items.every(item => !item.read_at)).toBe(true); expect(store.state.count).toBe(178);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/read"))).toHaveLength(2);
  });

  it("retains a record after a failed mark-read and rejects an old count across a later mutation", async () => {
    const { server } = backend(); const store = await loaded();
    server.intercept = url => url.endsWith("/read") ? json({ detail: "private error" }, 404) : undefined;
    await store.markRead(record(0).id);
    expect(store.state.items[0].read_at).toBeNull(); expect(store.state.error).toBe("Уведомление недоступно.");
    server.items = server.items.map(item => ({ ...item, read_at: null }));
    store.setOpen(false);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.endsWith("/unread-count")) { captured = response; return delayed.promise; } };
    store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    await store.markRead(record(0).id);
    expect(store.state.count).toBe(179);
    delayed.resolve(captured); await settle(); expect(store.state.count).toBe(179);
  });

  it("ignores pending old cursor pages after switching filters and exposes a safe 422 retry", async () => {
    const { server } = backend(); const store = await loaded(1);
    const delayed = deferred(); let captured!: Response;
    server.intercept = (url, _init, response) => { if (url.includes("cursor=")) { captured = response; return delayed.promise; } };
    store.loadMore(); store.setFilter(true); await settle(); const before = store.state.items;
    delayed.resolve(captured); await settle(); expect(store.state.items).toBe(before);
    server.intercept = url => url.includes("cursor=") ? json({ detail: "secret cursor" }, 422) : undefined;
    store.loadMore(); await settle();
    expect(store.state.items).toBe(before); expect(store.state.error).toContain("Обновите список");
    server.intercept = undefined; store.refresh(); await settle(); expect(store.state.error).toBe("");
  });

  it("bounds the retained range to 500 rows while paging further and refreshes an authoritative first range", async () => {
    const { server, statusCalls } = backend(800); const store = await loaded(12);
    expect(store.state.items).toHaveLength(notificationWindowLimit); expect(store.state.items[0].id).toBe(record(100).id);
    expect(store.state.windowed).toBe(true);
    const baseline = statusCalls().length; store.invalidate(); await vi.advanceTimersByTimeAsync(100);
    expect(statusCalls().slice(baseline).map(([, init]) => JSON.parse(String(init?.body)).ids.length)).toEqual([200, 200, 100]);
    store.refresh(); await settle();
    expect(store.state.items.map(item => item.id)).toEqual(server.items.slice(0, 500).map(item => item.id));
    expect(store.state.windowed).toBe(false);
  });
});
