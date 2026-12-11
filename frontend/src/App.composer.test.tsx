// @vitest-environment jsdom
// Stage-8 security requirement (docs/06 §8): the composer MUST separate the
// public reply from the internal note - two different endpoints, never mixed.
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";

import App from "./App";
import { Composer } from "./Composer";
import { Timeline, HistoryMessages } from "./Timeline";
import HistoryConversation from "./HistoryConversation";
import { mergeMessages, operatorAuthorName, type Message } from "./workspace-model";
import type { KbArticle } from "./knowledge-base-model";
import { emptyQueueCounts, queuePath, useQueue } from "./queue-model";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const TICKET_ID = "11111111-2222-3333-4444-555555555555";
const CONVERSATION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const ticket = {
  ticket_id: TICKET_ID,
  conversation_id: CONVERSATION_ID,
  user_id: "99999999-8888-7777-6666-555555555555",
  status: "OPEN",
  priority: "NORMAL",
  assignee_id: "op-1",
  category_id: null,
  tags: [] as string[],
  created_at: "2026-11-10T10:00:00Z",
  updated_at: "2026-11-10T10:00:00Z",
};

type Call = { url: string; init?: RequestInit };

class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.last = this;
  }
  // No-op: the reconnect timer must never fire inside a test.
  close(): void {}
  send(): void {}
}

function jsonResponse(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  };
}

function stubNetwork(options: {
  articles?: KbArticle[];
  tickets?: typeof ticket[];
  respond?: (url: string, init?: RequestInit) => unknown;
} = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const response = options.respond?.(url, init);
    if (response !== undefined) return response;
    if (url === "/api/v1/operator/notifications/status") return jsonResponse({ items: [], unread_count: 0, watermark: "0" });
    if (url === "/api/v1/operator/notifications/unread-count") return jsonResponse({ unread_count: 0, watermark: "0" });
    if (url.startsWith("/api/v1/operator/notifications?")) return jsonResponse({ items: [], next_cursor: null, has_more: false, unread_count: 0, watermark: "0" });
    if (url === "/api/v1/operator/kb") return jsonResponse({ articles: options.articles ?? [] });
    if (url.includes("/team/overview?")) return jsonResponse({ items: [], total: 0, limit: 25, offset: 0, has_more: false });
    if (url.endsWith("/attachments") && init?.method === "POST") {
      return jsonResponse({ id: `upload-${calls.filter(call => call.url.endsWith("/attachments")).length}` });
    }
    // Route order matters: specific subpaths first, then queue, then the card.
    if (url.includes("/me")) {
      return jsonResponse({
        operator_id: "op-1",
        email: "op@corp.test",
        display_name: "op@corp.test",
        role: "OPERATOR",
      });
    }
    if (url === "/api/v1/admin/kb") return jsonResponse({ articles: [] });
    if (url === "/api/v1/admin/kb/folders") return jsonResponse({ folders: [] });
    if (url.includes("/categories")) return jsonResponse({ categories: [] });
    if (url.includes("/notes")) return jsonResponse({ notes: [] });
    if (url.includes("/assignment-history")) return jsonResponse({ events: [] });
    if (url.includes("/tag-details")) return jsonResponse({ tags: [] });
    if (url.includes("/interaction-ratings?")) return jsonResponse({ user_id: url.split("/users/")[1].split("/")[0], average_score: null, ratings_count: 0, items: [], limit: 20, offset: 0, has_more: false });
    if (url.endsWith("/resolve")) return jsonResponse({ ticket_id: url.split("/tickets/")[1].split("/")[0], status: "RESOLVED", interaction_rating: init?.body ? JSON.parse(String(init.body)).interaction_rating ?? null : null, already_resolved: false });
    if (url.includes("/users/")) return jsonResponse({ tickets: [] });
    if (url.includes("/queue?")) {
      const tickets = options.tickets ?? [ticket];
      return jsonResponse({ tickets, counts: { ...emptyQueueCounts, mine: tickets.length, mine_all: tickets.length, working: tickets.length }, has_more: false, next_offset: null });
    }
    if (url.includes("/tickets?")) {
      return jsonResponse({ tickets: options.tickets ?? [ticket], limit: 50, offset: 0 });
    }
    const card = (options.tickets ?? [ticket]).find(item => url.includes(`/tickets/${item.ticket_id}`));
    if (card) {
      return jsonResponse({ ...card, messages: [] });
    }
    return jsonResponse({});
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  return calls;
}

async function openTicket(calls: Call[]) {
  render(<App />);
  const rows = await screen.findAllByText(TICKET_ID);
  fireEvent.click(rows[0]);
  // The composer appears once the ticket card is loaded.
  await screen.findByLabelText("Текст сообщения");
  return calls;
}

describe("stage1 author identity", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  const message: Message = { message_id: "ivan", sequence_no: 1, author_type: "OPERATOR", author_operator_id: "ivan-id", author_name: null, text: "До приглашения", created_at: ticket.created_at };

  // Owner (2026-12-08): videos play inline in the dialog instead of the
  // "white file" chip that forced a download.
  it("renders video attachments as an inline player", async () => {
    URL.createObjectURL = vi.fn(() => "blob:video") as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
    const props = { userLabel: "Клиент", operatorName: "Алекс", operatorId: "alex-id", onDownloadAttachment: vi.fn(), fetchAttachment: vi.fn().mockResolvedValue(new Blob(["v"], { type: "video/mp4" })) };
    const videoMessage: Message = { message_id: "m1", sequence_no: 1, author_type: "USER", author_name: null, text: "Смотрите видео", created_at: ticket.created_at, attachments: [{ id: "att-1", file_name: "clip.mp4", mime_type: "video/mp4", size_bytes: 12345 }] };
    render(<Timeline {...props} entries={[{ kind: "message", createdAt: ticket.created_at, item: videoMessage }]} />);
    await waitFor(() => expect(document.querySelector("video.message-video")).not.toBeNull());
    expect(props.fetchAttachment).toHaveBeenCalledWith(videoMessage.attachments![0]);
  });

  it("uses only a stable self ID for the viewer fallback and remains neutral for rolling-server DTOs", () => {
    expect(operatorAuthorName(null, "ivan-id", "alex-id", "Алекс")).toBe("Оператор");
    expect(operatorAuthorName("  ", undefined, "alex-id", "Алекс")).toBe("Оператор");
    expect(operatorAuthorName(null, null, "alex-id", "Алекс")).toBe("Оператор");
    expect(operatorAuthorName(null, "alex-id", "alex-id", "Алекс")).toBe("Алекс");
    expect(operatorAuthorName("Иван", "alex-id", "alex-id", "Алекс")).toBe("Иван");
  });

  it("keeps headings, initials and internal-note authors consistent as metadata arrives", () => {
    const props = { userLabel: "Клиент", operatorName: "Алекс", operatorId: "alex-id", onDownloadAttachment: vi.fn(), fetchAttachment: vi.fn() };
    const notes = [
      { kind: "note" as const, createdAt: ticket.created_at, item: { note_id: "ivan-note", conversation_id: CONVERSATION_ID, author_id: "ivan-id", body: "Заметка Ивана", created_at: ticket.created_at } },
      { kind: "note" as const, createdAt: ticket.created_at, item: { note_id: "alex-note", conversation_id: CONVERSATION_ID, author_id: "alex-id", body: "Заметка Алекса", created_at: ticket.created_at } },
    ];
    const view = render(<Timeline {...props} entries={[{ kind: "message", createdAt: message.created_at, item: message }, ...notes]} />);
    expect(document.querySelector(".message-heading strong")?.textContent).toBe("Оператор");
    expect(document.querySelector(".message-avatar")?.textContent).toBe("О");
    expect([...document.querySelectorAll(".note-author")].map(item => item.textContent)).toEqual(["Оператор", "Алекс"]);
    view.rerender(<Timeline {...props} entries={[{ kind: "message", createdAt: message.created_at, item: { ...message, author_name: "Иван" } }, ...notes.map(note => ({ ...note, item: { ...note.item, author_name: note.item.author_id === "ivan-id" ? "Иван" : null } }))]} />);
    expect(document.querySelector(".message-heading strong")?.textContent).toBe("Иван");
    expect(document.querySelector(".message-avatar")?.textContent).toBe("И");
    expect([...document.querySelectorAll(".note-author")].map(item => item.textContent)).toEqual(["Иван", "Алекс"]);
  });

  it("reconciles metadata by ID, deduplicates and keeps older messages in sequence order", () => {
    const older = { ...message, message_id: "older", sequence_no: 0 };
    const fresh = { ...message, author_name: "Иван" };
    const newer = { ...message, message_id: "newer", sequence_no: 2 };
    const merged = mergeMessages([older, message, newer], [fresh, fresh]);
    expect(merged.map(item => item.message_id)).toEqual(["older", "ivan", "newer"]);
    expect(mergeMessages(merged, [message])[1].author_name).toBe("Иван");
  });

  it("uses the same neutral resolver in both read-only history renderers", async () => {
    render(<HistoryMessages messages={[message]} onDownload={vi.fn()} />);
    expect(document.querySelector(".message-heading strong")?.textContent).toBe("Оператор");
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => jsonResponse(String(input).includes("/messages?")
      ? { messages: [message], message_page: { has_more: false, before_sequence: null, limit: 100 } }
      : { notes: [{ note_id: "history-note", author_id: "ivan-id", author_name: null, body: "Историческая заметка", created_at: ticket.created_at }] })));
    render(<HistoryConversation token="test" ticketId={TICKET_ID} conversationId={CONVERSATION_ID} />);
    await screen.findByText("До приглашения");
    expect(document.querySelector(".hw-message strong")?.textContent).toBe("Оператор");
    expect(document.querySelector(".hw-note strong")?.textContent).toBe("Внутренняя заметка · Оператор");
  });
});

describe("server queue pagination", () => {
  beforeEach(() => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "queue-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });
  const counts = { ...emptyQueueCounts, mine: 251, mine_all: 252, working: 250, waiting: 1, invited: 1, queue: 301, unassigned: 300, ai: 1 };
  const page = (tickets = [ticket], next_offset: number | null = null) => jsonResponse({ tickets, counts, has_more: next_offset !== null, next_offset });

  it("uses exact counts and server offsets beyond 200, deduplicates IDs and keeps an off-page dialogue", async () => {
    let refreshed = false;
    const calls = await openTicket(stubNetwork({ respond: url => {
      if (!url.includes("/queue?")) return;
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
      if (refreshed) return page([]);
      if (!offset) return page([ticket], 50);
      return page([ticket, { ...ticket, ticket_id: `${String(offset).padStart(8, "0")}-next` }], offset < 250 ? offset + 50 : null);
    } }));
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Off-page draft" } });
    attachManualFile();
    expect(screen.getByRole("tab", { name: "Мои обращения251" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Все обращения252" })).toBeTruthy();
    for (let offset = 50; offset <= 250; offset += 50) {
      fireEvent.click(screen.getByRole("button", { name: /загрузить ещё/ }));
      await screen.findByText(`${String(offset).padStart(8, "0")}-next`);
    }
    expect(document.querySelectorAll(".ticket-row")).toHaveLength(6);
    expect(calls.some(call => call.url.endsWith("offset=250"))).toBe(true);
    refreshed = true;
    fireEvent.click(screen.getByTitle("Обновить"));
    await waitFor(() => expect(document.querySelectorAll(".ticket-row")).toHaveLength(0));
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Off-page draft");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
  });

  it("ignores a stale load-more page after switching groups and a stale group after switching tabs", async () => {
    const more = deferred<ReturnType<typeof jsonResponse>>();
    const waiting = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await openTicket(stubNetwork({ respond: url => {
      if (url.endsWith(queuePath("mine", "all", 50))) return more.promise;
      if (url.endsWith(queuePath("mine", "waiting"))) return waiting.promise;
      if (url.endsWith(queuePath("queue", "all"))) return page([{ ...ticket, ticket_id: "33333333-common", assignee_id: "" }]);
      if (url.endsWith(queuePath("mine", "all"))) return page([ticket], 50);
    } }));
    fireEvent.click(screen.getByRole("button", { name: /загрузить ещё/ }));
    fireEvent.click(screen.getByRole("button", { name: "Ожидает пользователя1" }));
    await waitFor(() => expect(calls.some(call => call.url.endsWith(queuePath("mine", "waiting")))).toBe(true));
    fireEvent.click(screen.getByRole("tab", { name: /Очередь/ }));
    await screen.findByText("33333333-common");
    await act(async () => {
      more.resolve(page([{ ...ticket, ticket_id: "44444444-stale" }]));
      waiting.resolve(page([{ ...ticket, ticket_id: "55555555-stale" }]));
    });
    expect(document.querySelectorAll(".ticket-row")).toHaveLength(1);
    expect(screen.queryByText("44444444-stale")).toBeNull();
    expect(screen.queryByText("55555555-stale")).toBeNull();
    expect(messageInput()).toBeTruthy();
  });

  it("discards a pending append when refresh replaces the page", async () => {
    const more = deferred<ReturnType<typeof jsonResponse>>();
    let refreshed = false;
    await openTicket(stubNetwork({ respond: url => {
      if (url.endsWith(queuePath("mine", "all", 50))) return more.promise;
      if (url.endsWith(queuePath("mine", "all"))) return refreshed ? page([{ ...ticket, ticket_id: "22222222-fresh" }]) : page([ticket], 50);
    } }));
    fireEvent.click(screen.getByRole("button", { name: /загрузить ещё/ }));
    refreshed = true;
    fireEvent.click(screen.getByTitle("Обновить"));
    await screen.findByText("22222222-fresh");
    await act(async () => { more.resolve(page([{ ...ticket, ticket_id: "44444444-stale" }])); });
    expect(document.querySelectorAll(".ticket-row")).toHaveLength(1);
    expect(screen.queryByText("44444444-stale")).toBeNull();
    expect(messageInput()).toBeTruthy();
  });

  it.each([false, true])("rejects stale authenticated queue responses (failure: %s)", async failure => {
    const pending = deferred<unknown>();
    const oldRequests = { get: vi.fn().mockReturnValue(pending.promise) };
    const newRequests = { get: vi.fn().mockResolvedValue({ tickets: [], counts: emptyQueueCounts, has_more: false, next_offset: null }) };
    const hook = renderHook(({ requests }) => useQueue(requests, true, "mine", "all"), { initialProps: { requests: oldRequests } });
    hook.rerender({ requests: newRequests });
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    await act(async () => {
      if (failure) pending.reject(new Error("Old auth error"));
      else pending.resolve({ tickets: [ticket], counts, has_more: true, next_offset: 50 });
    });
    expect(hook.result.current.tickets).toEqual([]);
    expect(hook.result.current.counts).toEqual(emptyQueueCounts);
    expect(hook.result.current.error).toBe("");
    expect(hook.result.current.next).toBeNull();
  });

  it("keeps an invited specialist dialogue even when its assignee is another operator", async () => {
    await openTicket(stubNetwork({ respond: url => url === `/api/v1/operator/tickets/${TICKET_ID}`
      ? jsonResponse({ ...ticket, assignee_id: "op-2", is_specialist: true, messages: [] }) : undefined }));
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Specialist draft" } });
    await act(async () => { fireEvent.click(screen.getByTitle("Обновить")); });
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Specialist draft");
  });

  it.each(["CLOSED", "RESOLVED", "reassigned"])("closes only on authoritative %s", async status => {
    let changed = false;
    await openTicket(stubNetwork({ respond: url => {
      if (changed && url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse({ ...ticket, status: status === "reassigned" ? "OPEN" : status, assignee_id: status === "reassigned" ? "op-2" : "op-1" });
    } }));
    changed = true;
    fireEvent.click(screen.getByTitle("Обновить"));
    await waitFor(() => expect(screen.queryByLabelText("Текст сообщения")).toBeNull());
  });
});

describe("loaded queue range refresh", () => {
  afterEach(() => cleanup());
  const rows = Array.from({ length: 180 }, (_, index) => ({ ...ticket, ticket_id: `${String(index).padStart(8, "0")}-range` }));
  const response = (items: typeof rows, offset: number) => ({
    tickets: items.slice(offset, offset + 50),
    counts: { ...emptyQueueCounts, mine: items.length, mine_all: items.length, working: items.length },
    has_more: offset + 50 < items.length,
    next_offset: offset + 50 < items.length ? offset + 50 : null,
  });
  const offsetOf = (path: string) => Number(new URL(path, "http://localhost").searchParams.get("offset"));
  const setup = async (get: ReturnType<typeof vi.fn>, beforePublish = vi.fn()) => {
    const requests = { get };
    const hook = renderHook(({ source, group }) => useQueue(source, true, "mine", group, beforePublish), { initialProps: { source: requests, group: "all" } });
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    await act(async () => { await hook.result.current.loadMore(); });
    await act(async () => { await hook.result.current.loadMore(); });
    expect(hook.result.current.tickets).toHaveLength(150);
    get.mockClear();
    beforePublish.mockClear();
    return { hook, beforePublish, requests };
  };

  it("atomically reconciles exactly the three loaded pages, removing departed rows and coalescing refreshes", async () => {
    let items = rows;
    let delay = false;
    const last = deferred<ReturnType<typeof response>>();
    const get = vi.fn().mockImplementation((path: string) => delay && offsetOf(path) === 100 ? last.promise : Promise.resolve(response(items, offsetOf(path))));
    const { hook, beforePublish } = await setup(get);
    const prior = hook.result.current;
    items = rows.filter((_, index) => index !== 5 && index !== 90);
    delay = true;
    let pending!: Promise<void>;
    act(() => { pending = hook.result.current.refresh(); });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50, 100]);
    expect(hook.result.current.tickets).toBe(prior.tickets);
    expect(hook.result.current.counts).toBe(prior.counts);
    expect(hook.result.current.next).toBe(prior.next);
    expect(beforePublish).not.toHaveBeenCalled();
    expect(hook.result.current.refresh()).toBe(pending);
    await act(async () => { await hook.result.current.loadMore(); });
    expect(get).toHaveBeenCalledTimes(3);
    await act(async () => { last.resolve(response(items, 100)); await pending; });
    expect(hook.result.current.tickets.map(row => row.ticket_id)).toEqual(items.slice(0, 150).map(row => row.ticket_id));
    expect(hook.result.current.counts.mine_all).toBe(178);
    expect(hook.result.current.next).toBe(150);
    expect(beforePublish).toHaveBeenCalledTimes(1);
  });

  it("keeps all prior rows and metadata on partial failure and retries the full depth", async () => {
    let fail = false;
    let items = rows;
    const get = vi.fn().mockImplementation((path: string) => fail && offsetOf(path) === 50 ? Promise.reject(new Error("Page failed")) : Promise.resolve(response(items, offsetOf(path))));
    const { hook, beforePublish } = await setup(get);
    const prior = hook.result.current;
    fail = true;
    items = rows.slice(1);
    await act(async () => { await hook.result.current.refresh(); });
    expect(hook.result.current.tickets).toBe(prior.tickets);
    expect(hook.result.current.counts).toBe(prior.counts);
    expect(hook.result.current.next).toBe(150);
    expect(hook.result.current.error).toBe("Page failed");
    expect(beforePublish).not.toHaveBeenCalled();
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50]);
    get.mockClear();
    fail = false;
    await act(async () => { await hook.result.current.refresh(); });
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50, 100]);
    expect(hook.result.current.tickets.map(row => row.ticket_id)).toEqual(items.slice(0, 150).map(row => row.ticket_id));
    expect(hook.result.current.error).toBe("");
  });

  it("stops at a shrinking total but retains requested depth for subsequent growth", async () => {
    let items = rows;
    const get = vi.fn().mockImplementation((path: string) => Promise.resolve(response(items, offsetOf(path))));
    const { hook } = await setup(get);
    items = rows.slice(0, 65);
    await act(async () => { await hook.result.current.refresh(); });
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50]);
    expect(hook.result.current.tickets).toHaveLength(65);
    expect(hook.result.current.counts.mine).toBe(65);
    expect(hook.result.current.next).toBeNull();
    get.mockClear();
    items = rows;
    await act(async () => { await hook.result.current.refresh(); });
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50, 100]);
    expect(hook.result.current.tickets).toHaveLength(150);
    expect(hook.result.current.counts.mine).toBe(180);
    expect(hook.result.current.next).toBe(150);
  });

  it.each(["group", "auth", "unmount"])("never publishes cancelled partial pages after %s changes", async change => {
    let delay = false;
    const middle = deferred<ReturnType<typeof response>>();
    const get = vi.fn().mockImplementation((path: string) => delay && offsetOf(path) === 50 ? middle.promise : Promise.resolve(response(rows, offsetOf(path))));
    const { hook, beforePublish, requests } = await setup(get);
    delay = true;
    let pending!: Promise<void>;
    act(() => { pending = hook.result.current.refresh(); });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(beforePublish).not.toHaveBeenCalled();
    const nextGet = vi.fn().mockResolvedValue(response([], 0));
    if (change === "unmount") hook.unmount();
    else {
      hook.rerender({ source: change === "auth" ? { get: nextGet } : requests, group: change === "group" ? "waiting" : "all" });
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      expect(hook.result.current.tickets).toHaveLength(change === "auth" ? 0 : 50);
    }
    beforePublish.mockClear();
    const calls = get.mock.calls.length;
    await act(async () => { middle.resolve(response(rows.slice(2), 50)); await pending; });
    expect(get).toHaveBeenCalledTimes(calls);
    expect(beforePublish).not.toHaveBeenCalled();
    if (change !== "unmount") expect(hook.result.current.tickets).toHaveLength(change === "auth" ? 0 : 50);
  });

  it("discards an overlapping append without extending refresh depth and deduplicates reconciled pages", async () => {
    let delay = false;
    const more = deferred<ReturnType<typeof response>>();
    const get = vi.fn().mockImplementation((path: string) => {
      const offset = offsetOf(path);
      if (delay && offset === 150) return more.promise;
      const page = response(rows, offset);
      if (delay && offset === 50) page.tickets[0] = rows[0];
      return Promise.resolve(page);
    });
    const { hook } = await setup(get);
    delay = true;
    let append!: Promise<void>;
    act(() => { append = hook.result.current.loadMore(); });
    await act(async () => { await hook.result.current.refresh(); });
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([150, 0, 50, 100]);
    const prior = hook.result.current.tickets;
    expect(prior).toHaveLength(149);
    expect(new Set(prior.map(row => row.ticket_id)).size).toBe(149);
    expect(hook.result.current.next).toBe(150);
    await act(async () => { more.resolve(response(rows, 150)); await append; });
    expect(hook.result.current.tickets).toBe(prior);
    get.mockClear();
    await act(async () => { await hook.result.current.refresh(); });
    expect(get.mock.calls.map(([path]) => offsetOf(path))).toEqual([0, 50, 100]);
  });
});

describe("operator composer mode separation (docs/06 §8)", () => {
  beforeEach(() => {
    sessionStorage.setItem(
      "support-hub-operator",
      JSON.stringify({ token: "dev-token", email: "op@corp.test", name: "Оператор" }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("reply mode posts the text to the public replies endpoint", async () => {
    const calls = await openTicket(stubNetwork());

    fireEvent.change(screen.getByLabelText("Текст сообщения"), {
      target: { value: "Передаём специалисту" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.url.includes(`/tickets/${TICKET_ID}/replies`) &&
            c.init?.method === "POST" &&
            JSON.parse(String(c.init.body)).text === "Передаём специалисту",
        ),
      ).toBe(true);
    });
  });

  it("note mode posts the text to the internal notes endpoint", async () => {
    const calls = await openTicket(stubNetwork());

    fireEvent.click(screen.getByRole("tab", { name: /Внутренняя заметка/ }));
    fireEvent.change(screen.getByLabelText("Текст сообщения"), {
      target: { value: "Секретная служебная заметка" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.url.includes(
              `/conversations/${CONVERSATION_ID}/notes`,
            ) &&
            c.init?.method === "POST" &&
            JSON.parse(String(c.init.body)).body ===
              "Секретная служебная заметка",
        ),
      ).toBe(true);
    });
  });

  it("note mode never calls the public replies endpoint", async () => {
    const calls = await openTicket(stubNetwork());

    fireEvent.click(screen.getByRole("tab", { name: /Внутренняя заметка/ }));
    fireEvent.change(screen.getByLabelText("Текст сообщения"), {
      target: { value: "Только для сотрудников" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.url.includes(`/conversations/${CONVERSATION_ID}/notes`),
        ),
      ).toBe(true);
    });
    expect(calls.some((c) => c.url.includes("/replies"))).toBe(false);
  });

  it("reply mode never calls the internal notes endpoint", async () => {
    const calls = await openTicket(stubNetwork());

    fireEvent.change(screen.getByLabelText("Текст сообщения"), {
      target: { value: "Ответ пользователю" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));

    await waitFor(() => {
      expect(calls.some((c) => c.url.includes("/replies"))).toBe(true);
    });
    // GET /conversations/{id}/notes loads the note list; a POST there from
    // reply mode would leak the reply as an internal note.
    expect(
      calls.some((c) => c.url.includes("/notes") && c.init?.method === "POST"),
    ).toBe(false);
  });
});

const kbArticle: KbArticle = {
  article_id: "article-1",
  title: "Инструкция",
  body: "Готовый ответ",
  folder_id: null,
  is_active: true,
  created_at: "2026-11-10T10:00:00Z",
  updated_at: "2026-11-10T10:00:00Z",
  created_by: null,
  updated_by: null,
  attachments: [
    { attachment_id: "aaaaaaaa-1111-2222-3333-444444444444", file_name: "first.png", mime_type: "image/png", size_bytes: 4 },
    { attachment_id: "bbbbbbbb-1111-2222-3333-444444444444", file_name: "guide.pdf", mime_type: "application/pdf", size_bytes: 4 },
    { attachment_id: "cccccccc-1111-2222-3333-444444444444", file_name: "last.png", mime_type: "image/png", size_bytes: 4 },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fileResponse() {
  return { ok: true, status: 200, blob: async () => new Blob(["file"]) };
}

function messageInput() {
  return screen.getByLabelText<HTMLTextAreaElement>("Текст сообщения");
}

async function selectArticle(query = "Инструкция") {
  fireEvent.change(messageInput(), { target: { value: query } });
  const option = await screen.findByRole("option");
  await act(async () => { fireEvent.click(option); });
}

function replies(calls: Call[]) {
  return calls.filter(call => call.url.endsWith("/replies") && call.init?.method === "POST");
}

function uploads(calls: Call[]) {
  return calls.filter(call => call.url.endsWith("/attachments") && call.init?.method === "POST");
}

function trySend() {
  fireEvent.keyDown(messageInput(), { key: "Enter" });
  fireEvent.submit(messageInput().closest("form")!);
}

async function waitForPrepared() {
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Отправить ответ" }).disabled).toBe(false));
}

function attachManualFile() {
  const file = new File(["manual"], "manual.txt", { type: "text/plain" });
  fireEvent.drop(messageInput().closest(".conversation-panel")!, { dataTransfer: { files: [file] } });
  return file;
}

describe("knowledge base composer preparation", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      clear: () => storage.clear(),
    });
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("hides the selected hint for inserted text but allows hints for new user input", async () => {
    const article = { ...kbArticle, attachments: [] };
    const calls = await openTicket(stubNetwork({ articles: [article] }));
    await selectArticle();
    await waitFor(() => expect(messageInput().value).toBe(article.body));
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(messageInput(), { target: { value: "Готовый" } });
    expect(screen.getByRole("option")).toBeTruthy();
    fireEvent.click(screen.getByRole("option"));
    await waitForPrepared();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(JSON.parse(String(replies(calls)[0].init?.body))).toEqual({ text: article.body, attachment_ids: [] });
    await waitFor(() => expect(messageInput().value).toBe(""));
  });

  it("prepares all files atomically, preserves captions and sends text plus every file in article order", async () => {
    const pending = kbArticle.attachments.map(() => deferred<ReturnType<typeof fileResponse>>());
    const article = {
      ...kbArticle,
      body: `Шаг ![first.png](attachment:${kbArticle.attachments[0].attachment_id})\nДалее attachment:${kbArticle.attachments[2].attachment_id}`,
    };
    const calls = await openTicket(stubNetwork({
      articles: [article],
      respond: url => {
        const index = article.attachments.findIndex(item => url.endsWith(`/${item.attachment_id}/file`));
        if (index >= 0) return pending[index].promise;
      },
    }));
    const manual = attachManualFile();
    await selectArticle();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(messageInput().value).toBe("Инструкция");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Отправить ответ" }).disabled).toBe(true);
    trySend();
    expect(replies(calls)).toHaveLength(0);
    expect(uploads(calls)).toHaveLength(0);
    await act(async () => { pending[2].resolve(fileResponse()); pending[0].resolve(fileResponse()); });
    expect(screen.queryByText("first.png")).toBeNull();
    trySend();
    expect(replies(calls)).toHaveLength(0);
    await act(async () => { pending[1].resolve(fileResponse()); });
    await waitForPrepared();
    expect(messageInput().value).toBe("Шаг \nДалее ");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    const uploadedFiles = uploads(calls).map(call => (call.init?.body as FormData).get("file") as File);
    expect(uploadedFiles.map(file => file.name)).toEqual([manual.name, ...article.attachments.map(item => item.file_name)]);
    expect(uploadedFiles.map(file => file.type)).toEqual([manual.type, ...article.attachments.map(item => item.mime_type)]);
    expect(uploads(calls).every(call => !(call.init?.headers as Record<string, string>)["Content-Type"])).toBe(true);
    expect(JSON.parse(String(replies(calls)[0].init?.body))).toEqual({
      text: "Шаг \nДалее ",
      attachment_ids: ["upload-1", "upload-2", "upload-3", "upload-4"],
    });
    await waitFor(() => expect(messageInput().value).toBe(""));
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
  });

  it("converts Markdown file links to labels and keeps unreferenced article attachments", async () => {
    const article = {
      ...kbArticle,
      body: `Документ [Руководство](attachment:${kbArticle.attachments[1].attachment_id})\n![Снимок](attachment:${kbArticle.attachments[2].attachment_id})`,
    };
    const calls = await openTicket(stubNetwork({
      articles: [article],
      respond: url => url.includes("/kb/attachments/") ? fileResponse() : undefined,
    }));
    await selectArticle();
    await waitFor(() => expect(messageInput().value).toBe("Документ Руководство\nСнимок"));
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(JSON.parse(String(replies(calls)[0].init?.body)).text).toBe("Документ Руководство\nСнимок");
    expect(uploads(calls)).toHaveLength(3);
  });

  it("strips empty and bare legacy attachment markers but preserves human captions and external Markdown images", async () => {
    const body = `Начало\n![](attachment:${kbArticle.attachments[0].attachment_id})\nattachment:${kbArticle.attachments[2].attachment_id}\n![Экран ошибки](attachment:${kbArticle.attachments[0].attachment_id})\n![Внешний](https://example.test/image.png)\nКонец`;
    const article = { ...kbArticle, body };
    const files = article.attachments.map(item => new File(["file"], item.file_name, { type: item.mime_type }));
    const onSend = vi.fn().mockResolvedValue(true);
    render(<Composer disabled={false} onSend={onSend} kbArticles={[article]} onKbArticleInsert={async () => files} />);
    await selectArticle();
    await waitForPrepared();
    const expected = 'Начало\n\n\nЭкран ошибки\n![Внешний](https://example.test/image.png)\nКонец';
    expect(messageInput().value).toBe(expected);
    expect(messageInput().value).not.toMatch(/attachment:|скриншот \d/);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("reply", expected, files));
    expect(article.body).toBe(body);
  });

  it("keeps a prepared reply separate while editing and sending a note", async () => {
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      respond: url => url.includes("/kb/attachments/") ? fileResponse() : undefined,
    }));
    await selectArticle();
    await waitFor(() => expect(messageInput().value).toBe(kbArticle.body));
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    expect(messageInput().value).toBe("");
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    fireEvent.change(messageInput(), { target: { value: "Не публиковать" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" }));
    await waitFor(() => expect(messageInput().value).toBe(""));
    fireEvent.click(screen.getByRole("tab", { name: "Публичный ответ" }));
    expect(messageInput().value).toBe(kbArticle.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(3);
    expect(uploads(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(JSON.parse(String(replies(calls)[0].init?.body)).text).toBe(kbArticle.body);
  });

  it("retains the text-only draft and unlocks sending when onSend rejects", async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true);
    render(<Composer disabled={false} onSend={onSend} kbArticles={[{ ...kbArticle, attachments: [] }]} />);
    await selectArticle();
    await waitForPrepared();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await screen.findByRole("alert");
    expect(messageInput().value).toBe(kbArticle.body);
    await waitForPrepared();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(messageInput().value).toBe(""));
    expect(onSend).toHaveBeenNthCalledWith(2, "reply", kbArticle.body, []);
  });

  it.each([true, false])("keeps the textarea focused through a send (success: %s)", async success => {
    const sent = deferred<boolean>();
    const onSend = vi.fn(() => sent.promise);
    render(<Composer disabled={false} onSend={onSend} />);
    const input = messageInput();
    input.focus();
    fireEvent.change(input, { target: { value: "Ответ" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledOnce();
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledOnce();
    await act(async () => {
      if (success) sent.resolve(true);
      else sent.reject(new Error("offline"));
    });
    expect(document.activeElement).toBe(messageInput());
    expect(messageInput().readOnly).toBe(false);
    expect(messageInput().value).toBe(success ? "" : "Ответ");
  });

  it("does not steal focus after sending when the textarea was not focused", async () => {
    const sent = deferred<boolean>();
    render(<><button type="button">Снаружи</button><Composer disabled={false} onSend={() => sent.promise} /></>);
    fireEvent.change(messageInput(), { target: { value: "Ответ" } });
    const outside = screen.getByRole("button", { name: "Снаружи" });
    outside.focus();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await act(async () => { sent.resolve(true); });
    expect(document.activeElement).toBe(outside);
  });

  it("does not pull focus back if the operator moved elsewhere during sending", async () => {
    const sent = deferred<boolean>();
    render(<><button type="button">Снаружи</button><Composer disabled={false} onSend={() => sent.promise} /></>);
    const input = messageInput();
    input.focus();
    fireEvent.change(input, { target: { value: "Ответ" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const outside = screen.getByRole("button", { name: "Снаружи" });
    outside.focus();
    await act(async () => { sent.resolve(true); });
    expect(document.activeElement).toBe(outside);
  });

  it("cancels preparation when disabled and guards keyboard and form submissions", async () => {
    const pending = deferred<File[]>();
    const onSend = vi.fn().mockResolvedValue(true);
    const prepare = vi.fn(() => pending.promise);
    const { rerender } = render(<Composer disabled={false} onSend={onSend} kbArticles={[kbArticle]} onKbArticleInsert={prepare} />);
    await selectArticle();
    rerender(<Composer disabled onSend={onSend} kbArticles={[kbArticle]} onKbArticleInsert={prepare} />);
    await act(async () => { pending.resolve([new File(["old"], "old.txt")]); });
    trySend();
    expect(onSend).not.toHaveBeenCalled();
    expect(messageInput().value).toBe("Инструкция");
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    rerender(<Composer disabled={false} onSend={onSend} kbArticles={[kbArticle]} onKbArticleInsert={prepare} />);
    await waitForPrepared();
  });

  it("prevents duplicate sends and rejects files dropped during an in-flight reply", async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await openTicket(stubNetwork({
      articles: [{ ...kbArticle, attachments: [] }],
      respond: url => url.endsWith("/replies") ? pending.promise : undefined,
    }));
    await selectArticle();
    await waitForPrepared();
    trySend();
    expect(replies(calls)).toHaveLength(1);
    expect(messageInput().disabled).toBe(false);
    expect(messageInput().readOnly).toBe(true);
    expect(messageInput().getAttribute("aria-busy")).toBe("true");
    trySend();
    expect(replies(calls)).toHaveLength(1);
    expect(screen.getByRole<HTMLButtonElement>("tab", { name: "Внутренняя заметка" }).disabled).toBe(true);
    attachManualFile();
    await act(async () => { pending.resolve(jsonResponse({})); });
    await waitFor(() => expect(messageInput().value).toBe(""));
    expect(screen.queryByText("manual.txt")).toBeNull();
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
  });

  it.each(["http", "network", "blob"])("surfaces a %s download failure without inserting partial files or replacing the draft", async failure => {
    let fail = true;
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      respond: url => {
        if (!url.includes("/kb/attachments/")) return;
        if (fail && url.includes(kbArticle.attachments[1].attachment_id)) {
          if (failure === "network") return Promise.reject(new Error("offline"));
          if (failure === "blob") return { ...fileResponse(), blob: async () => { throw new Error("broken body"); } };
          return { ok: false, status: 503 };
        }
        return fileResponse();
      },
    }));
    attachManualFile();
    await selectArticle();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("guide.pdf"));
    expect(messageInput().value).toBe("Инструкция");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(replies(calls)).toHaveLength(0);
    fail = false;
    await selectArticle("Инструк");
    await waitFor(() => expect(messageInput().value).toBe(kbArticle.body));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(4);
  });

  it.each(["upload", "reply"])("retains text and all files after a failed %s and permits retry", async failure => {
    let fail = true;
    let uploaded = 0;
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      respond: (url, init) => {
        if (url.includes("/kb/attachments/")) return fileResponse();
        if (init?.method !== "POST") return;
        if (url.endsWith("/attachments")) uploaded++;
        if (fail && (failure === "upload" ? url.endsWith("/attachments") && uploaded === 2 : url.endsWith("/replies"))) {
          return { ok: false, status: 500, json: async () => ({ detail: "Отправка не удалась" }) };
        }
      },
    }));
    await selectArticle();
    await waitFor(() => expect(messageInput().value).toBe(kbArticle.body));
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await screen.findByText("Отправка не удалась");
    await waitForPrepared();
    expect(messageInput().value).toBe(kbArticle.body);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(3);
    expect(replies(calls)).toHaveLength(failure === "upload" ? 0 : 1);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(messageInput().value).toBe(""));
    const sent = JSON.parse(String(replies(calls).at(-1)?.init?.body));
    expect(sent.text).toBe(kbArticle.body);
    expect(sent.attachment_ids).toHaveLength(3);
  });

  it("cancels preparation on mode switch without leaking reply text or files into notes", async () => {
    const pending = deferred<ReturnType<typeof fileResponse>>();
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      respond: url => url.includes("/kb/attachments/") ? pending.promise : undefined,
    }));
    attachManualFile();
    await selectArticle();
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    expect(messageInput().value).toBe("");
    fireEvent.change(messageInput(), { target: { value: "Личная заметка" } });
    await act(async () => { pending.resolve(fileResponse()); });
    expect(messageInput().value).toBe("Личная заметка");
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" }));
    await waitFor(() => expect(messageInput().value).toBe(""));
    expect(uploads(calls)).toHaveLength(0);
    expect(replies(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole("tab", { name: "Публичный ответ" }));
    expect(messageInput().value).toBe("Инструкция");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(calls.filter(call => call.url.includes("/kb/attachments/")).every(call => call.init?.signal?.aborted)).toBe(true);
  });

  it("keeps an in-flight upload bound to its ticket and does not clear the next ticket's draft", async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const nextTicket = { ...ticket, ticket_id: "22222222-2222-3333-4444-555555555555", conversation_id: "next-conversation" };
    let firstUpload = true;
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      tickets: [ticket, nextTicket],
      respond: (url, init) => {
        if (url.includes("/kb/attachments/")) return fileResponse();
        if (firstUpload && url.endsWith("/attachments") && init?.method === "POST") {
          firstUpload = false;
          return pending.promise;
        }
      },
    }));
    await selectArticle();
    await waitFor(() => expect(messageInput().value).toBe(kbArticle.body));
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    expect(uploads(calls)).toHaveLength(1);
    fireEvent.click(screen.getAllByText(nextTicket.ticket_id)[0]);
    await screen.findByLabelText("Текст сообщения");
    fireEvent.change(messageInput(), { target: { value: "Новый черновик" } });
    await act(async () => { pending.resolve(jsonResponse({ id: "upload-1" })); });
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(uploads(calls)).toHaveLength(3);
    expect(uploads(calls).every(call => call.url.includes(TICKET_ID))).toBe(true);
    expect(replies(calls)[0].url).toContain(TICKET_ID);
    expect(JSON.parse(String(replies(calls)[0].init?.body)).text).toBe(kbArticle.body);
    expect(messageInput().value).toBe("Новый черновик");
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(2));
    expect(replies(calls)[1].url).toContain(nextTicket.ticket_id);
    expect(JSON.parse(String(replies(calls)[1].init?.body))).toEqual({ text: "Новый черновик", attachment_ids: [] });
  });

  it.each([false, true])("ignores stale preparation after switching tickets (failure: %s)", async fail => {
    const pending = deferred<ReturnType<typeof fileResponse>>();
    const nextTicket = { ...ticket, ticket_id: "22222222-2222-3333-4444-555555555555", conversation_id: "next-conversation" };
    const nextCard = deferred<ReturnType<typeof jsonResponse>>();
    let delayCard = true;
    const calls = await openTicket(stubNetwork({
      articles: [kbArticle],
      tickets: [ticket, nextTicket],
      respond: url => {
        if (url.includes("/kb/attachments/")) return pending.promise;
        if (delayCard && url === `/api/v1/operator/tickets/${nextTicket.ticket_id}`) return nextCard.promise;
      },
    }));
    await selectArticle();
    fireEvent.click(screen.getAllByText(nextTicket.ticket_id)[0]);
    expect(screen.queryByLabelText("Текст сообщения")).toBeNull();
    await act(async () => {
      if (fail) pending.reject(new Error("stale failure"));
      else pending.resolve(fileResponse());
    });
    delayCard = false;
    await act(async () => { nextCard.resolve(jsonResponse({ ...nextTicket, messages: [] })); });
    await screen.findByLabelText("Текст сообщения");
    expect(messageInput().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    fireEvent.change(messageInput(), { target: { value: "Другой диалог" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(replies(calls)[0].url).toContain(nextTicket.ticket_id);
    expect(JSON.parse(String(replies(calls)[0].init?.body))).toEqual({ text: "Другой диалог", attachment_ids: [] });
    expect(uploads(calls)).toHaveLength(0);
  });
});

describe("reply clipboard and conversation file drops", () => {
  beforeEach(() => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });
  const files = () => [new File(["image"], "clipboard.png", { type: "image/png" }), new File(["pdf"], "clipboard.pdf", { type: "application/pdf" })];
  const drag = () => ({ dataTransfer: { types: ["Files"], files: [] } });
  const highlighted = () => messageInput().closest(".composer")!.classList.contains("drag-over");

  it.each([false, true])("pastes multiple files once, preserving text and selection (items fallback: %s)", async fallback => {
    const calls = await openTicket(stubNetwork());
    const outgoing = files();
    fireEvent.change(messageInput(), { target: { value: "Keep selected text" } });
    messageInput().setSelectionRange(5, 13);
    const bubble = vi.fn();
    document.addEventListener("paste", bubble);
    try {
      expect(fireEvent.paste(messageInput(), { clipboardData: {
        files: fallback ? [] : outgoing,
        items: [{ kind: "string" }, { kind: "file", getAsFile: () => null }, ...outgoing.map(file => ({ kind: "file", getAsFile: () => file }))],
      } })).toBe(false);
      expect(bubble).not.toHaveBeenCalled();
    } finally { document.removeEventListener("paste", bubble); }
    expect(messageInput().value).toBe("Keep selected text");
    expect(messageInput().selectionStart).toBe(5);
    expect(messageInput().selectionEnd).toBe(13);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(2);
    expect(uploads(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    await waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(uploads(calls).map(call => ((call.init?.body as FormData).get("file") as File).name)).toEqual(outgoing.map(file => file.name));
  });

  it("leaves regular text paste, Ctrl+C and copy untouched in reply and note modes", () => {
    render(<Composer disabled={false} onSend={vi.fn()} />);
    for (const mode of ["Публичный ответ", "Внутренняя заметка"]) {
      fireEvent.click(screen.getByRole("tab", { name: mode }));
      expect(fireEvent.keyDown(messageInput(), { key: "c", ctrlKey: true })).toBe(true);
      expect(fireEvent.copy(messageInput())).toBe(true);
      expect(fireEvent.paste(messageInput(), { clipboardData: { files: [], items: [{ kind: "string" }], getData: () => "text" } })).toBe(true);
    }
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
  });

  it.each(["note", "disabled", "preparing", "sending"])("rejects pasted and dropped files while %s", async state => {
    const pending = deferred<File[]>();
    const sent = deferred<boolean>();
    const onSend = vi.fn(() => sent.promise);
    const view = render(<Composer disabled={false} onSend={onSend} kbArticles={[kbArticle]} onKbArticleInsert={() => pending.promise} />);
    if (state === "note") fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    if (state === "disabled") view.rerender(<Composer disabled onSend={onSend} />);
    if (state === "preparing") await selectArticle();
    if (state === "sending") {
      fireEvent.change(messageInput(), { target: { value: "sending" } });
      fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" }));
    }
    expect(fireEvent.paste(messageInput(), { clipboardData: { files: files() } })).toBe(true);
    fireEvent.dragEnter(messageInput(), drag());
    expect(highlighted()).toBe(false);
    fireEvent.drop(messageInput(), { dataTransfer: { files: files(), types: ["Files"] } });
    await act(async () => { pending.resolve([]); sent.resolve(true); });
    if (state === "note") fireEvent.click(screen.getByRole("tab", { name: "Публичный ответ" }));
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
  });

  it("keeps the whole conversation highlighted across composer children and clears on leaving, drop, end and Escape", async () => {
    await openTicket(stubNetwork());
    const panel = messageInput().closest(".conversation-panel")!;
    const composer = messageInput().closest(".composer")!;
    const button = screen.getByRole("button", { name: "Прикрепить файл" });
    fireEvent.dragEnter(panel, drag());
    fireEvent.dragEnter(composer, drag());
    fireEvent.dragLeave(panel, drag());
    fireEvent.dragEnter(messageInput(), drag());
    fireEvent.dragLeave(composer, drag());
    fireEvent.dragEnter(button, drag());
    fireEvent.dragLeave(messageInput(), drag());
    expect(highlighted()).toBe(true);
    fireEvent.dragLeave(button, drag());
    expect(highlighted()).toBe(false);
    fireEvent.dragEnter(messageInput(), drag());
    fireEvent(messageInput(), new MouseEvent("dragleave", { bubbles: true, relatedTarget: button }));
    expect(highlighted()).toBe(true);
    fireEvent(button, new MouseEvent("dragleave", { bubbles: true, relatedTarget: document.body }));
    expect(highlighted()).toBe(false);
    for (const finish of [() => fireEvent.dragEnd(window), () => fireEvent.keyDown(window, { key: "Escape" }), () => fireEvent.drop(document.body, drag())]) {
      fireEvent.dragEnter(messageInput(), drag());
      expect(highlighted()).toBe(true);
      finish();
      expect(highlighted()).toBe(false);
    }
    const bubble = vi.fn();
    document.addEventListener("drop", bubble);
    try {
      fireEvent.dragEnter(button, drag());
      fireEvent.drop(button, { dataTransfer: { files: files(), types: ["Files"] } });
      expect(highlighted()).toBe(false);
      expect(bubble).not.toHaveBeenCalled();
      expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(2);
    } finally { document.removeEventListener("drop", bubble); }
  });

  it("ignores text drags and clears the file highlight when changing mode or ticket", async () => {
    const next = { ...ticket, ticket_id: "22222222-2222-3333-4444-555555555555" };
    await openTicket(stubNetwork({ tickets: [ticket, next] }));
    expect(fireEvent.dragOver(messageInput(), { dataTransfer: { types: ["text/plain"], items: [{ kind: "string" }] } })).toBe(true);
    expect(highlighted()).toBe(false);
    fireEvent.dragEnter(messageInput(), drag());
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    expect(highlighted()).toBe(false);
    fireEvent.drop(messageInput().closest(".conversation-panel")!, { dataTransfer: { files: files() } });
    fireEvent.click(screen.getByRole("tab", { name: "Публичный ответ" }));
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
    fireEvent.paste(messageInput(), { clipboardData: { files: files() } });
    fireEvent.dragEnter(messageInput(), drag());
    fireEvent.click(screen.getAllByText(next.ticket_id)[0]);
    await screen.findByLabelText("Текст сообщения");
    expect(highlighted()).toBe(false);
    expect(screen.queryByRole("button", { name: "Убрать вложение" })).toBeNull();
  });
});

describe("mobile knowledge base entry", () => {
  beforeEach(() => {
    vi.stubGlobal("innerWidth", 390);
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("opens from the queue header, leaves via the app rail and reopens", async () => {
    const calls = stubNetwork();
    const { container } = render(<App />);
    await screen.findAllByText(TICKET_ID);
    const header = container.querySelector<HTMLElement>(".queue-header")!;
    const entry = within(header).getByRole("button", { name: "База знаний" });
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(shell.classList.contains("kb-open")).toBe(false);
    expect(container.querySelector(".kb-workspace-root")).toBeNull();
    fireEvent.click(entry);
    await waitFor(() => expect(container.querySelector(".kbw")?.getAttribute("aria-busy")).toBe("false"));
    expect(container.querySelector<HTMLElement>(".kb-workspace-root")?.hidden).toBe(false);
    expect(container.querySelector(".kbw-left")).toBeNull();
    expect(shell.classList.contains("kb-open")).toBe(true);
    expect(screen.queryByRole("button", { name: "Закрыть базу знаний" })).toBeNull();
    const rail = container.querySelector<HTMLElement>(".rail")!;
    fireEvent.click(within(rail).getByRole("button", { name: "Очередь обращений" }));
    expect(shell.classList.contains("kb-open")).toBe(false);
    expect(container.querySelector<HTMLElement>(".kb-workspace-root")?.hidden).toBe(true);
    fireEvent.click(entry);
    expect(shell.classList.contains("kb-open")).toBe(true);
    expect(container.querySelector<HTMLElement>(".kb-workspace-root")?.hidden).toBe(false);
    expect(calls.filter(call => call.url === "/api/v1/admin/kb")).toHaveLength(1);
  });
});

describe("workspace mutation and preview regressions", () => {
  beforeEach(() => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it.each([false, true])("never shows the removed empty-screen phrase, with tickets present: %s", async hasTickets => {
    const calls = stubNetwork({ tickets: hasTickets ? [ticket] : [] });
    render(<App />);
    await waitFor(() => expect(calls.some(call => call.url.includes("/queue?"))).toBe(true));
    if (hasTickets) await screen.findByRole("heading", { name: "Выберите обращение" });
    else await screen.findByText("Новые обращения появятся здесь, когда пользователь напишет в поддержку");
    expect(screen.queryByText("Очередь готова")).toBeNull();
    expect(document.querySelector(".welcome-state h2")?.textContent ?? "").toBe(hasTickets ? "Выберите обращение" : "");
  });

  const categories = [{ category_id: "category-1", name: "Категория", parent_id: null, is_active: true }];
  const openResolve = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Закрыть обращение" }));
    const dialog = screen.getByRole("dialog", { name: "Закрыть обращение" });
    fireEvent.change(within(dialog).getByLabelText("Категория обращения"), { target: { value: "category-1" } });
    return { dialog, submit: within(dialog).getByRole<HTMLButtonElement>("button", { name: "Закрыть" }) };
  };

  it("cancels interaction drafts and clears them when switching tickets", async () => {
    const next = { ...ticket, ticket_id: "22222222-next" };
    const calls = await openTicket(stubNetwork({ tickets: [ticket, next], respond: url => url.endsWith("/categories") ? jsonResponse({ categories }) : undefined }));
    const { dialog } = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: "1" }));
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Не сохранять" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
    let reopened = (await openResolve()).dialog;
    expect(within(reopened).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(reopened).getByRole("radio", { name: "5" }));
    fireEvent.click(screen.getAllByText(next.ticket_id)[0]);
    await screen.findByLabelText("Текст сообщения");
    expect(screen.queryByRole("dialog", { name: "Закрыть обращение" })).toBeNull();
    reopened = (await openResolve()).dialog;
    expect(within(reopened).getAllByRole<HTMLInputElement>("radio").every(input => !input.checked)).toBe(true);
    expect(calls.filter(call => call.init?.method === "POST")).toHaveLength(0);
  });

  it("invalidates interaction stats only for the relevant user and ready, not unrelated events", async () => {
    const calls = await openTicket(stubNetwork());
    await screen.findByText("Пока нет оценок");
    const ratings = () => calls.filter(call => call.url.includes("/interaction-ratings?"));
    const emit = async (userId: string, eventId: string) => act(async () => {
      FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "tickets.changed", event_id: eventId, payload: { reason: "interaction_rating.created", user_id: userId, ticket_id: TICKET_ID } }) });
    });
    expect(ratings()).toHaveLength(1);
    await emit("other-user", "other-event");
    expect(ratings()).toHaveLength(1);
    await emit(ticket.user_id, "relevant-event");
    await waitFor(() => expect(ratings()).toHaveLength(2));
    await emit(ticket.user_id, "relevant-event");
    expect(ratings()).toHaveLength(2);
    await act(async () => FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "ready" }) }));
    await waitFor(() => expect(ratings()).toHaveLength(3));
  });

  it.each(["available", "unavailable", "error"])("keeps a single inline user rating inside user info with AD %s, opens Reviews without a dialogue and preserves the composer", async ad => {
    const historyTicket = "87654321-1234-4321-8765-123456789abc";
    const calls = await openTicket(stubNetwork({ respond: url => {
      if (url.includes("/ad-info")) return ad === "error" ? Promise.reject(new Error("AD недоступен")) : jsonResponse({ available: ad === "available", full_name: "Пользователь" });
      if (url.includes("/interaction-ratings?")) return jsonResponse({ user_id: ticket.user_id, average_score: 1, ratings_count: 1, items: [{ ticket_id: historyTicket, score: 1, comment: "Внутренний комментарий", author_id: "op-2", author_name: "Другой оператор", created_at: ticket.created_at }], limit: 20, offset: 0, has_more: false });
    } }));
    const rating = await screen.findByRole("group", { name: "Оценка пользователя" });
    await within(rating).findByText("1 / 5");
    expect(rating.parentElement?.className).toBe("customer-card");
    expect(rating.tagName).toBe("DIV");
    expect(within(rating).getByLabelText("Оценок: 1")).toBeTruthy();
    expect(document.querySelector(".details-scroll > .uir-section")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Взаимодействие" })).toBeNull();
    expect(screen.queryByRole("button", { name: /оценка пользователя/i })).toBeNull();
    expect(within(rating).getByText("Средняя оценка пользователя").tagName).toBe("SPAN");
    fireEvent.change(messageInput(), { target: { value: "Мой черновик" } });
    expect(calls.filter(call => call.url.includes("/interaction-ratings?"))).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Полная информация" }));
    const dialog = screen.getByRole("dialog", { name: "Полная информация пользователя" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Отзывы" }));
    expect(within(dialog).getByRole("tab", { name: "Отзывы" }).getAttribute("aria-selected")).toBe("true");
    await within(dialog).findByText(historyTicket);
    expect(within(dialog).getByText("Другой оператор")).toBeTruthy();
    expect(within(dialog).getByText("Внутренний комментарий")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Обращение #|История|Открыть/ })).toBeNull();
    expect(calls.some(call => call.url.includes(`/tickets/${historyTicket}`))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Закрыть информацию пользователя" }));
    expect(messageInput().value).toBe("Мой черновик");
    expect(replies(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Полная информация" }));
    expect(screen.getByRole("tab", { name: "Профиль" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(screen.getByRole("tabpanel").getAttribute("aria-busy")).toBe("false"));
  });

  it("resolves atomically with category, prevents double submission and performs only the final queue sync", async () => {
    const saved = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await openTicket(stubNetwork({ respond: (url) => {
      if (url.endsWith("/categories")) return jsonResponse({ categories });
      if (url.endsWith("/resolve")) return saved.promise;
    } }));
    const { submit } = await openResolve();
    const before = calls.length;
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(submit.disabled).toBe(true);
    expect(calls.slice(before).map(call => call.url)).toEqual([`/api/v1/operator/tickets/${TICKET_ID}/resolve`]);
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ category_id: "category-1" });
    await act(async () => { saved.resolve(jsonResponse({ ticket_id: TICKET_ID, status: "RESOLVED", interaction_rating: null, already_resolved: false })); });
    const requests = calls.slice(before);
    expect(requests[0].init?.method).toBe("POST");
    expect(requests.some(call => call.init?.method === "PATCH")).toBe(false);
    expect(requests.filter(call => call.url === "/api/v1/operator/queue?tab=mine&group=all&limit=50&offset=0")).toHaveLength(1);
    expect(requests.filter(call => call.url === `/api/v1/operator/tickets/${TICKET_ID}`)).toHaveLength(0);
    expect(screen.queryByRole("dialog", { name: "Закрыть обращение" })).toBeNull();
  });

  it.each(["resolve-http", "resolve-network"])("keeps the modal retryable after %s without partial category or rating requests", async failure => {
    let fail = true;
    const calls = await openTicket(stubNetwork({ respond: (url) => {
      if (url.endsWith("/categories")) return jsonResponse({ categories });
      if (fail && url.endsWith("/resolve")) {
        if (failure === "resolve-network") return Promise.reject(new Error("Сохранение не удалось"));
        return { ok: false, status: 500, json: async () => ({ detail: "Сохранение не удалось" }) };
      }
    } }));
    const { dialog, submit } = await openResolve();
    const before = calls.length;
    fireEvent.click(submit);
    await screen.findByText("Сохранение не удалось");
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.getByRole("dialog", { name: "Закрыть обращение" })).toBe(dialog);
    expect(calls.slice(before).filter(call => call.url.includes("/queue?"))).toHaveLength(0);
    expect(calls.slice(before).filter(call => call.url.endsWith("/resolve"))).toHaveLength(1);
    expect(calls.slice(before).some(call => call.init?.method === "PATCH")).toBe(false);
    fail = false;
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Закрыть обращение" })).toBeNull());
  });

  it("ignores late atomic completion after switching tickets", async () => {
    const saved = deferred<ReturnType<typeof jsonResponse>>();
    const next = { ...ticket, ticket_id: "22222222-next" };
    const calls = await openTicket(stubNetwork({ tickets: [ticket, next], respond: (url) => {
      if (url.endsWith("/categories")) return jsonResponse({ categories });
      if (url.endsWith("/resolve")) return saved.promise;
    } }));
    const { submit } = await openResolve();
    fireEvent.click(submit);
    fireEvent.click(screen.getAllByText(next.ticket_id)[0]);
    await screen.findByLabelText("Текст сообщения");
    const before = calls.length;
    await act(async () => { saved.resolve(jsonResponse({ ticket_id: TICKET_ID, status: "RESOLVED", interaction_rating: null, already_resolved: false })); });
    expect(calls.filter(call => call.url.endsWith("/resolve"))).toHaveLength(1);
    expect(calls.some(call => call.init?.method === "PATCH")).toBe(false);
    expect(calls.slice(before).some(call => call.url.includes("/queue?"))).toBe(false);
    expect(document.querySelector(".ticket-row.active")?.textContent).toContain(next.ticket_id);
  });

  it("keeps the timeline image fetch stable across unrelated app renders", async () => {
    const createUrl = vi.fn(() => "blob:preview");
    const originalUrl = URL;
    class PreviewURL extends originalUrl {
      static createObjectURL = createUrl;
      static revokeObjectURL = vi.fn();
    }
    vi.stubGlobal("URL", PreviewURL);
    const calls = await openTicket(stubNetwork({ respond: (url) => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) return jsonResponse({ ...ticket, messages: [{
        message_id: "message-1", sequence_no: 1, author_type: "USER", text: "Фото", created_at: ticket.created_at,
        attachments: [{ id: "image-1", file_name: "preview.png", mime_type: "image/png", size_bytes: 4 }],
      }] });
    } }));
    await screen.findByRole("img", { name: "preview.png" });
    fireEvent.click(screen.getByRole("button", { name: "Включить тёмную тему" }));
    fireEvent.click(within(document.querySelector(".rail")!).getByRole("button", { name: "Команда" }));
    await act(async () => {});
    expect(calls.filter(call => call.url.endsWith("/attachments/image-1/file"))).toHaveLength(1);
    expect(createUrl).toHaveBeenCalledTimes(1);
  });

  it("reports a deferred transfer instead of claiming it completed", async () => {
    const calls = await openTicket(stubNetwork({ respond: (url) => {
      if (url.endsWith("/colleagues")) return jsonResponse({ colleagues: [{ operator_id: "op-2", display_name: "Коллега", email: "colleague@test", presence_status: "ACTIVE" }] });
      if (url.endsWith("/assign")) return jsonResponse({ deferred: true });
    } }));
    fireEvent.click(screen.getByRole("button", { name: "Передать сотруднику" }));
    const dialog = screen.getByRole("dialog", { name: "Передать обращение сотруднику" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Коллега/ }));
    fireEvent.click(screen.getByRole("button", { name: "Да, передать" }));
    await screen.findByText("Назначение отложено: ожидает места у сотрудника");
    expect(calls.filter(call => call.url.endsWith("/assign"))).toHaveLength(1);
    expect(screen.queryByText("Тикет передан сотруднику")).toBeNull();
  });
});

describe("workspace refresh stability", () => {
  const imageMessage = {
    message_id: "message-1", sequence_no: 1, author_type: "USER", text: "Фото", created_at: ticket.created_at,
    attachments: [{ id: "image-1", file_name: "preview.png", mime_type: "image/png", size_bytes: 4 }],
  };
  let resized: (() => void) | undefined;
  let createUrl: ReturnType<typeof vi.fn>;
  let revokeUrl: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
    createUrl = vi.fn(() => "blob:stable-preview");
    revokeUrl = vi.fn();
    class PreviewURL extends URL {
      static createObjectURL = createUrl;
      static revokeObjectURL = revokeUrl;
    }
    vi.stubGlobal("URL", PreviewURL);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    resized = undefined;
  });

  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const event = (type = "tickets.changed", payload = {}) => {
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type, payload }) }); });
  };
  const open = async (options: Parameters<typeof stubNetwork>[0] = {}) => {
    const calls = stubNetwork(options);
    await act(async () => { render(<App />); });
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    return calls;
  };
  const viewport = (top: number) => {
    const el = document.querySelector<HTMLDivElement>(".conversation-scroll")!;
    let height = 2000;
    let position = top;
    const write = vi.fn((value: number) => { position = Math.max(0, Math.min(value, height - 500)); });
    Object.defineProperties(el, {
      clientHeight: { configurable: true, get: () => 500 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => position, set: write },
    });
    fireEvent.scroll(el);
    return { el, write, height: (value: number) => { height = value; } };
  };
  const count = (calls: Call[], suffix: string) => calls.filter(call => call.url.endsWith(suffix)).length;

  const chatEvent = async (type: string, event_id: string, payload: Record<string, unknown> = {}) => {
    await act(async () => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type, event_id, payload: { ticket_id: TICKET_ID, conversation_id: CONVERSATION_ID, ...payload } }) }); });
  };
  const replyMessage: Message = { message_id: "confirmed-reply", sequence_no: 50, author_type: "OPERATOR", author_operator_id: "op-1", author_name: "Алекс", text: "Сохранённый ответ", created_at: "2026-11-10T10:01:00Z", attachments: [{ id: "stored-file", file_name: "server.txt", mime_type: "text/plain", size_bytes: 21 }] };

  it("renders the authoritative reply and finishes sending while queue, detail and sidebar remain pending", async () => {
    const slow = deferred<ReturnType<typeof jsonResponse>>();
    let hold = false;
    const calls = await open({ respond: (url, init) => {
      if (url.endsWith("/assignment-history")) return slow.promise;
      if (url.endsWith("/replies") && init?.method === "POST") return jsonResponse({ message_id: replyMessage.message_id, ticket_id: TICKET_ID, status: "PENDING_USER", message: replyMessage });
      if (hold && (url.includes("/queue?") || url === `/api/v1/operator/tickets/${TICKET_ID}`)) return slow.promise;
    } });
    hold = true;
    event();
    await advance(400);
    fireEvent.change(messageInput(), { target: { value: "Сохранённый ответ" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" })); });
    expect(messageInput().value).toBe("");
    expect(screen.getByText("Сохранённый ответ")).toBeTruthy();
    expect(screen.getByText("server.txt")).toBeTruthy();
    expect(document.querySelector(".conversation-panel")?.textContent).toContain("Ждём пользователя");
    expect(screen.getByText("Ответ сохранён в очередь доставки")).toBeTruthy();
    expect(document.querySelectorAll(".message-list > article")).toHaveLength(1);
    expect(count(calls, "/assignment-history")).toBe(1);
  });

  it("rejects pre-mutation detail status and retains confirmed reply, note_id and loaded older messages", async () => {
    const stale = deferred<ReturnType<typeof jsonResponse>>();
    const staleNotes = deferred<ReturnType<typeof jsonResponse>>();
    const fresh = deferred<ReturnType<typeof jsonResponse>>();
    let details = 0;
    let noteGets = 0;
    const note = { note_id: "actual-note-id", conversation_id: CONVERSATION_ID, author_id: "op-2", author_name: "Иван", body: "Подтверждённая заметка", created_at: replyMessage.created_at };
    await open({ respond: (url, init) => {
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) {
        details++;
        if (details === 1) return jsonResponse({ ...ticket, messages: [{ ...replyMessage, message_id: "older", sequence_no: 1, text: "Ранее загруженное", attachments: [] }] });
        return details === 2 ? stale.promise : fresh.promise;
      }
      if (url.endsWith("/notes")) {
        if (init?.method === "POST") return jsonResponse(note);
        return ++noteGets === 1 ? staleNotes.promise : jsonResponse({ notes: [note] });
      }
      if (url.endsWith("/replies")) return jsonResponse({ message: replyMessage, status: "PENDING_USER" });
    } });
    event();
    await advance(400);
    fireEvent.change(messageInput(), { target: { value: replyMessage.text } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" })); });
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    fireEvent.change(messageInput(), { target: { value: note.body } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" })); });
    expect(messageInput().value).toBe("");
    expect(screen.getByText(note.body)).toBeTruthy();
    await act(async () => {
      stale.resolve(jsonResponse({ ...ticket, status: "CLOSED", messages: [] }));
      staleNotes.resolve(jsonResponse({ notes: [] }));
    });
    expect(document.querySelector(".conversation-panel")?.textContent).toContain("Ждём пользователя");
    expect(screen.getByText(replyMessage.text)).toBeTruthy();
    expect(screen.getByText(note.body)).toBeTruthy();
    await act(async () => { fresh.resolve(jsonResponse({ ...ticket, status: "PENDING_USER", messages: [replyMessage, replyMessage] })); });
    expect(screen.getAllByText(replyMessage.text)).toHaveLength(1);
    expect(screen.getAllByText(note.body)).toHaveLength(1);
    expect(screen.getByText("Ранее загруженное")).toBeTruthy();
  });

  it("refreshes collaborator messages independently of a blocked queue and coalesces unique events with bounded ID dedup", async () => {
    const queuePending = deferred<ReturnType<typeof jsonResponse>>();
    const messagesPending = deferred<ReturnType<typeof jsonResponse>>();
    let hold = false;
    let messageGets = 0;
    const calls = await open({ respond: url => {
      if (hold && url.includes("/queue?")) return queuePending.promise;
      if (url.endsWith("/messages?limit=100")) return ++messageGets === 1 ? messagesPending.promise : jsonResponse({ messages: [replyMessage, replyMessage] });
    } });
    hold = true;
    event();
    await advance(400);
    const baseline = calls.length;
    await chatEvent("message.created", "first", { message_id: replyMessage.message_id });
    await chatEvent("message.created", "first", { message_id: replyMessage.message_id });
    expect(messageGets).toBe(1);
    await chatEvent("message.created", "second");
    await act(async () => { messagesPending.resolve(jsonResponse({ messages: [replyMessage] })); });
    expect(messageGets).toBe(2);
    expect(screen.getAllByText(replyMessage.text)).toHaveLength(1);
    expect(calls.slice(baseline).every(call => call.url.endsWith("/messages?limit=100") || call.url === `/api/v1/operator/tickets/${TICKET_ID}`)).toBe(true);
    for (let index = 0; index < 513; index++) await chatEvent("message.created", `other-${index}`, { ticket_id: "another", conversation_id: "another" });
    await chatEvent("message.created", "first");
    expect(messageGets).toBe(3);
    expect(count(calls, "/assignment-history")).toBe(2);
  });

  it.each(["OPERATOR", "SYSTEM"])("refreshes selected status and SLA alongside a %s message without waiting for the queue or moving the viewport", async author_type => {
    const queuePending = deferred<ReturnType<typeof jsonResponse>>();
    const metadataPending = deferred<ReturnType<typeof jsonResponse>>();
    const sla = { deadline: new Date(Date.now() + 600000).toISOString(), breached_at: null };
    const incoming = { ...replyMessage, message_id: "collaborator", author_type, author_operator_id: author_type === "OPERATOR" ? "op-2" : null, text: "Сообщение другого клиента" };
    let hold = false;
    const calls = await open({ respond: url => {
      if (hold && url.includes("/queue?")) return queuePending.promise;
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) return hold ? metadataPending.promise : jsonResponse({ ...ticket, sla, messages: [] });
      if (url.endsWith("/messages?limit=100")) return jsonResponse({ messages: [incoming] });
    } });
    const view = viewport(350);
    fireEvent.change(messageInput(), { target: { value: "Черновик владельца" } });
    expect(document.querySelector(".sla-card.counting")).toBeTruthy();
    hold = true;
    await chatEvent("message.created", "other", { ticket_id: "other", conversation_id: "other" });
    await advance(400);
    const baseline = calls.length;
    await chatEvent("message.created", "selected", { message_id: incoming.message_id });
    expect(screen.getByText(incoming.text)).toBeTruthy();
    expect(document.querySelector(".sla-card.counting")).toBeTruthy();
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(2);
    await act(async () => { metadataPending.resolve(jsonResponse({ ...ticket, status: "PENDING_USER", sla: { deadline: null, breached_at: null }, specialists: ["Иван"], messages: [] })); });
    expect(document.querySelector(".conversation-panel")?.textContent).toContain("Ждём пользователя");
    expect(document.querySelector(".sla-card.counting")).toBeNull();
    expect(document.querySelector(".sla-card.breached")).toBeNull();
    expect(document.querySelector(".sla-placeholder")?.textContent).toBe("SLA 15 мин");
    expect(screen.getAllByText(incoming.text)).toHaveLength(1);
    expect(messageInput().value).toBe("Черновик владельца");
    expect(view.el.scrollTop).toBe(350);
    expect(view.write).not.toHaveBeenCalled();
    expect(calls.slice(baseline).map(call => call.url).sort()).toEqual([`/api/v1/operator/tickets/${TICKET_ID}`, `/api/v1/operator/tickets/${TICKET_ID}/messages?limit=100`].sort());
  });

  it("coalesces selected metadata event bursts into one in-flight and one trailing refresh", async () => {
    const metadata = deferred<ReturnType<typeof jsonResponse>>();
    let hold = false;
    const calls = await open({ respond: url => {
      if (hold && url === `/api/v1/operator/tickets/${TICKET_ID}`) return metadata.promise;
      if (url.endsWith("/messages?limit=100")) return jsonResponse({ messages: [replyMessage] });
    } });
    hold = true;
    await chatEvent("message.created", "one");
    await chatEvent("message.created", "one");
    for (let index = 0; index < 10; index++) await chatEvent("message.created", `burst-${index}`);
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(2);
    expect(screen.getAllByText(replyMessage.text)).toHaveLength(1);
    hold = false;
    await act(async () => { metadata.resolve(jsonResponse({ ...ticket, status: "PENDING_USER", sla: null, messages: [] })); });
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(3);
    expect(count(calls, "/assignment-history")).toBe(1);
    expect(count(calls, `/conversations/${CONVERSATION_ID}/notes`)).toBe(1);
    expect(count(calls, "/tag-details")).toBe(1);
  });

  it("does not let pre-POST event metadata restore OPEN or SLA or remove the newly confirmed local reply", async () => {
    const metadata = deferred<ReturnType<typeof jsonResponse>>();
    const queue = deferred<ReturnType<typeof jsonResponse>>();
    const sla = { deadline: new Date(Date.now() + 600000).toISOString(), breached_at: null };
    let hold = false;
    let posted = false;
    const calls = await open({ respond: url => {
      if (hold && url.includes("/queue?")) return queue.promise;
      if (url.endsWith("/replies")) {
        posted = true;
        return jsonResponse({ message: replyMessage, status: "PENDING_USER" });
      }
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) {
        if (posted) return jsonResponse({ ...ticket, status: "PENDING_USER", sla: null, messages: [] });
        return hold ? metadata.promise : jsonResponse({ ...ticket, sla, messages: [] });
      }
      if (url.endsWith("/messages?limit=100")) return jsonResponse({ messages: [] });
    } });
    hold = true;
    await chatEvent("message.created", "before-post");
    await advance(400);
    fireEvent.change(messageInput(), { target: { value: replyMessage.text } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" })); });
    expect(messageInput().value).toBe("");
    expect(screen.getAllByText(replyMessage.text)).toHaveLength(1);
    const view = viewport(350);
    await act(async () => { metadata.resolve(jsonResponse({ ...ticket, status: "OPEN", sla, messages: [] })); });
    expect(document.querySelector(".conversation-panel")?.textContent).toContain("Ждём пользователя");
    expect(document.querySelector(".sla-card.counting")).toBeNull();
    expect(screen.getAllByText(replyMessage.text)).toHaveLength(1);
    expect(view.el.scrollTop).toBe(350);
    expect(view.write).not.toHaveBeenCalled();
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(3);
  });

  it("retains an internal draft after failed note POST without appending a fabricated note", async () => {
    await open({ respond: (url, init) => url.endsWith("/notes") && init?.method === "POST"
      ? { ok: false, status: 503, json: async () => ({ detail: "Не удалось сохранить заметку" }) } : undefined });
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    fireEvent.change(messageInput(), { target: { value: "Важный черновик заметки" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Добавить заметку" })); });
    expect(messageInput().value).toBe("Важный черновик заметки");
    expect(document.querySelectorAll(".note-card")).toHaveLength(0);
    expect((screen.getByRole("button", { name: "Добавить заметку" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not invalidate the next ticket's pending detail when the previous ticket's reply is confirmed", async () => {
    const posted = deferred<ReturnType<typeof jsonResponse>>();
    const detail = deferred<ReturnType<typeof jsonResponse>>();
    const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
    await open({ tickets: [ticket, next], respond: url => {
      if (url.endsWith("/replies")) return posted.promise;
      if (url === `/api/v1/operator/tickets/${next.ticket_id}`) return detail.promise;
    } });
    fireEvent.change(messageInput(), { target: { value: replyMessage.text } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" })); });
    await act(async () => { fireEvent.click(screen.getAllByText(next.ticket_id)[0]); });
    await act(async () => { posted.resolve(jsonResponse({ message: replyMessage, status: "PENDING_USER" })); });
    await act(async () => { detail.resolve(jsonResponse({ ...next, messages: [{ ...replyMessage, message_id: "next-message", text: "Другой пользователь" }] })); });
    expect(screen.getByText("Другой пользователь")).toBeTruthy();
    expect(screen.queryByText(replyMessage.text)).toBeNull();
    expect(messageInput()).toBeTruthy();
  });

  it("does not refresh open-chat metadata for other conversations", async () => {
    const calls = await open();
    await advance(100);
    const baseline = calls.length;
    await chatEvent("message.created", "other-chat", { ticket_id: "other", conversation_id: "other" });
    await advance(400);
    expect(calls.slice(baseline).map(call => call.url)).toEqual(["/api/v1/operator/queue?tab=mine&group=all&limit=50&offset=0"]);
  });

  it("shows specialist departure only to its recipient, deduplicates replay and fetches rather than inventing the SYSTEM line", async () => {
    const messages = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await open({ respond: url => url.endsWith("/messages?limit=100") ? messages.promise : undefined });
    const payload = { operator_id: "op-1", specialist_id: "op-2", specialist_name: "Иван", message_id: "left-system" };
    await chatEvent("specialist.left", "not-mine", { ...payload, operator_id: "op-3" });
    await chatEvent("specialist.left", "leaver", { ...payload, specialist_id: "op-1" });
    expect(document.querySelector(".toast")).toBeNull();
    await chatEvent("specialist.left", "mine", payload);
    expect(screen.getByText(`Иван покинул чат #${TICKET_ID}`)).toBeTruthy();
    expect(document.querySelectorAll(".message-list > article")).toHaveLength(0);
    await chatEvent("specialist.left", "mine", payload);
    expect(count(calls, "/messages?limit=100")).toBe(1);
    await act(async () => { messages.resolve(jsonResponse({ messages: [{ ...replyMessage, message_id: "left-system", author_type: "SYSTEM", text: "Системная строка с сервера", attachments: [] }] })); });
    expect(screen.getAllByText("Системная строка с сервера")).toHaveLength(1);
    await advance(3300);
    await chatEvent("specialist.left", "mine", payload);
    expect(screen.queryByText(`Иван покинул чат #${TICKET_ID}`)).toBeNull();
  });

  it("shows messages despite failed sidebar endpoints and reconciles Ivan's metadata before reload", async () => {
    const ivan = { ...replyMessage, message_id: "ivan-before-invite", author_operator_id: "op-2", author_name: null, text: "Иван до приглашения Алекса", attachments: [] };
    const calls = await open({ respond: url => {
      if (url.endsWith("/me")) return jsonResponse({ operator_id: "op-1", display_name: "Алекс", role: "OPERATOR" });
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) return jsonResponse({ ...ticket, assignee_id: "op-2", is_specialist: true, messages: [ivan] });
      if (url.endsWith("/messages?limit=100")) return jsonResponse({ messages: [{ ...ivan, author_name: "Иван" }] });
      if (/\/(notes|categories|assignment-history|tag-details)$/.test(url)) return { ok: false, status: 503, json: async () => ({ detail: "Sidebar failure" }) };
    } });
    const article = document.querySelector(".message-list > article")!;
    expect(article.querySelector("strong")?.textContent).toBe("Оператор");
    expect(article.querySelector(".message-avatar")?.textContent).toBe("О");
    expect(messageInput()).toBeTruthy();
    await chatEvent("message.created", "name-arrived");
    expect(article.querySelector("strong")?.textContent).toBe("Иван");
    expect(article.querySelector(".message-avatar")?.textContent).toBe("И");
    expect(count(calls, "/assignment-history")).toBe(1);
  });

  it.each(["reply", "note", "messages"])("guards a pending %s against ticket and user switches", async mode => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
    await open({ tickets: [ticket, next], respond: (url, init) => {
      if (url.endsWith("/replies") || (url.endsWith("/notes") && init?.method === "POST") || url.endsWith("/messages?limit=100")) return pending.promise;
    } });
    if (mode === "messages") await chatEvent("message.created", "pending");
    else {
      if (mode === "note") fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
      fireEvent.change(messageInput(), { target: { value: "Первый черновик" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: mode === "reply" ? "Отправить ответ" : "Добавить заметку" })); });
    }
    await act(async () => { fireEvent.click(screen.getAllByText(next.ticket_id)[0]); });
    fireEvent.change(messageInput(), { target: { value: "Новый черновик" } });
    attachManualFile();
    await act(async () => { pending.resolve(jsonResponse(mode === "reply" ? { message: replyMessage, status: "PENDING_USER" } : mode === "note" ? { note_id: "old-note", conversation_id: CONVERSATION_ID, body: "Старая заметка", created_at: ticket.created_at } : { messages: [replyMessage] })); });
    expect(messageInput().value).toBe("Новый черновик");
    expect(screen.queryByText(replyMessage.text)).toBeNull();
    expect(screen.queryByText("Старая заметка")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
  });

  it.each(["reply", "note", "messages"])("guards pending %s and metadata across reauthentication", async mode => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const notes = deferred<ReturnType<typeof jsonResponse>>();
    await open({ respond: (url, init) => {
      if (url.endsWith("/auth/session")) return jsonResponse({ session_token: "next-token" });
      if ((init?.headers as Record<string, string>)?.Authorization !== "Bearer dev-token") return;
      if (url.endsWith("/replies") || (url.endsWith("/notes") && init?.method === "POST") || url.endsWith("/messages?limit=100")) return pending.promise;
      if (url.endsWith("/notes")) return notes.promise;
    } });
    if (mode === "messages") await chatEvent("message.created", "pending-auth");
    else {
      if (mode === "note") fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
      fireEvent.change(messageInput(), { target: { value: "Старый черновик" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: mode === "reply" ? "Отправить ответ" : "Добавить заметку" })); });
    }
    const oldSocket = FakeWebSocket.last;
    fireEvent.click(screen.getByTitle("Статус и выход"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Выйти" })); });
    fireEvent.change(screen.getByLabelText("Доменный логин"), { target: { value: "next" } });
    fireEvent.change(screen.getByLabelText("Пароль"), { target: { value: "test-password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Открыть очередь/ })); });
    fireEvent.change(messageInput(), { target: { value: "Новая сессия" } });
    await act(async () => {
      pending.resolve(jsonResponse(mode === "reply" ? { message: replyMessage, status: "PENDING_USER" } : mode === "note" ? { note_id: "old-note", conversation_id: CONVERSATION_ID, body: "Старая заметка", created_at: ticket.created_at } : { messages: [replyMessage] }));
      notes.resolve(jsonResponse({ notes: [{ note_id: "secret", body: "Секрет старой сессии", created_at: ticket.created_at }] }));
      oldSocket?.onmessage?.({ data: JSON.stringify({ type: "specialist.left", event_id: "stale", payload: { operator_id: "op-1", specialist_id: "op-2", specialist_name: "Старый Иван", ticket_id: TICKET_ID } }) });
    });
    expect(messageInput().value).toBe("Новая сессия");
    expect(screen.queryByText(replyMessage.text)).toBeNull();
    expect(screen.queryByText("Старая заметка")).toBeNull();
    expect(screen.queryByText("Секрет старой сессии")).toBeNull();
    expect(screen.queryByText(/Старый Иван/)).toBeNull();
  });

  it.each(["queue", "history", "teams"])("retains three pages and a visible row anchor through poll/WS refresh under %s", async overlay => {
    const all = Array.from({ length: 180 }, (_, index) => index === 0 ? ticket : { ...ticket, ticket_id: `${String(index).padStart(8, "0")}-queue` });
    let items = all;
    const offsets: number[] = [];
    await open({ tickets: all, respond: url => {
      if (!url.includes("/queue?")) return;
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
      offsets.push(offset);
      return jsonResponse({ tickets: items.slice(offset, offset + 50), counts: { ...emptyQueueCounts, mine: items.length, mine_all: items.length, working: items.length }, has_more: offset + 50 < items.length, next_offset: offset + 50 < items.length ? offset + 50 : null });
    } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /загрузить ещё/ })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /загрузить ещё/ })); });
    expect(offsets).toEqual([0, 50, 100]);
    const el = document.querySelector<HTMLDivElement>(".ticket-list")!;
    const hidden = () => el.closest(".queue-panel")?.getAttribute("aria-hidden") === "true";
    Object.defineProperties(el, {
      clientHeight: { configurable: true, get: () => hidden() ? 0 : 100 },
      scrollHeight: { configurable: true, get: () => el.querySelectorAll(".ticket-row").length * 20 },
    });
    const rect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === el) return { top: 0, bottom: hidden() ? 0 : 100 } as DOMRect;
      if (this.matches(".ticket-row")) {
        const index = Array.from(el.querySelectorAll(".ticket-row")).indexOf(this);
        const top = index * 20 - el.scrollTop;
        return { top, bottom: top + 20, height: 20 } as DOMRect;
      }
      return rect.call(this);
    });
    el.scrollTop = 2407;
    fireEvent.scroll(el);
    const selected = el.querySelectorAll<HTMLElement>(".ticket-row")[125];
    await act(async () => { fireEvent.click(selected); });
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Third page draft" } });
    attachManualFile();
    offsets.length = 0;
    await advance(15400);
    expect(offsets).toEqual([0, 50, 100]);
    expect(el.querySelectorAll(".ticket-row")).toHaveLength(150);
    expect(el.querySelector(".ticket-row.active")).toBe(selected);
    expect(el.scrollTop).toBe(2407);
    if (overlay !== "queue") {
      await act(async () => {
        fireEvent.click(within(document.querySelector(".rail")!).getByRole("button", { name: overlay === "teams" ? "Команда" : "История обращений" }));
      });
    }
    items = all.filter((_, index) => index !== 0 && index !== 90);
    offsets.length = 0;
    event();
    await advance(400);
    expect(offsets).toEqual([0, 50, 100]);
    expect(el.querySelectorAll(".ticket-row")).toHaveLength(150);
    expect(el.textContent).not.toContain("#00000090");
    expect(el.querySelector(".ticket-row.active")).toBe(selected);
    if (overlay !== "queue") {
      expect(el.scrollTop).toBe(2407);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Очередь обращений" })); });
    }
    expect(el.scrollTop).toBe(2367);
    expect(el.querySelectorAll(".ticket-row")[118].getBoundingClientRect().top).toBe(-7);
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Third page draft");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    items = items.filter(row => row.ticket_id !== all[120].ticket_id);
    event();
    await advance(400);
    expect(el.scrollTop).toBe(2347);
    expect(el.querySelectorAll(".ticket-row")[118].getBoundingClientRect().top).toBe(13);
    expect(el.querySelector(".ticket-row.active")).toBe(selected);
  });

  it("ignores row-entry translation across repeated mobile returns with fractional geometry and a viewport border", async () => {
    const all = Array.from({ length: 50 }, (_, index) => index === 0 ? ticket : { ...ticket, ticket_id: `${String(index).padStart(8, "0")}-mobile` });
    await open({ tickets: all });
    await act(async () => { fireEvent.click(document.querySelector(".conversation-panel .mobile-back")!); });
    const el = document.querySelector<HTMLDivElement>(".ticket-list")!;
    const panel = el.closest(".queue-panel")!;
    const hidden = () => panel.classList.contains("mobile-hidden") || panel.getAttribute("aria-hidden") === "true";
    let translation = 0;
    const outerTop = 213.625;
    const border = 1;
    const rowHeight = 61.1875;
    Object.defineProperties(el, {
      clientTop: { configurable: true, value: border },
      clientHeight: { configurable: true, get: () => hidden() ? 0 : 589 },
      scrollHeight: { configurable: true, value: all.length * rowHeight },
    });
    const rect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === el) return new DOMRect(0, outerTop, 390, hidden() ? 0 : 591);
      if (this.matches(".ticket-row")) {
        const index = Array.from(el.querySelectorAll(".ticket-row")).indexOf(this);
        return new DOMRect(0, outerTop + border + index * rowHeight - el.scrollTop + translation, 390, rowHeight);
      }
      return rect.call(this);
    });
    const style = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const result = style(element, pseudo);
      if (element.matches(".ticket-row")) Object.defineProperty(result, "transform", { configurable: true, value: translation ? `matrix(1, 0, 0, 1, 0, ${translation})` : "none" });
      return result;
    });
    vi.stubGlobal("DOMMatrixReadOnly", class {
      m42: number;
      constructor(value: string) { this.m42 = Number(value.slice(7, -1).split(",")[5]); }
    });
    el.scrollTop = 501;
    fireEvent.scroll(el);
    const rows = el.querySelectorAll<HTMLElement>(".ticket-row");
    const anchor = rows[8];
    const offset = () => anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - border;
    expect(offset()).toBe(-11.5);
    for (let index = 0; index < 3; index++) {
      await act(async () => { fireEvent.click(rows[12]); });
      expect(hidden()).toBe(true);
      translation = 4;
      await act(async () => { fireEvent.click(document.querySelector(".conversation-panel .mobile-back")!); });
      translation = 0;
      expect(el.scrollTop).toBe(501);
      expect(offset()).toBe(-11.5);
      expect(el.querySelector(".ticket-row.active")).toBe(rows[12]);
      for (const name of ["История обращений", "Команда"]) {
        await act(async () => { fireEvent.click(within(document.querySelector(".rail")!).getByRole("button", { name })); });
        expect(hidden()).toBe(true);
        translation = 4;
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Очередь обращений" })); });
        translation = 0;
        expect(el.scrollTop).toBe(501);
        expect(offset()).toBe(-11.5);
      }
    }
  });

  it("keeps identical periodic messages, image blobs, draft selection and files mounted without metadata refetches", async () => {
    const calls = await open({ respond: url => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse(JSON.parse(JSON.stringify({ ...ticket, messages: [imageMessage] })));
    } });
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Несохранённый ответ" } });
    input.focus();
    input.setSelectionRange(2, 7);
    attachManualFile();
    const image = screen.getByRole("img", { name: "preview.png" });
    const view = viewport(350);
    await advance(30400);
    expect(count(calls, "/queue?tab=mine&group=all&limit=50&offset=0")).toBe(3);
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(3);
    expect(count(calls, "/kb")).toBe(1);
    expect(count(calls, "/categories")).toBe(1);
    expect(count(calls, "/ad-info")).toBe(1);
    expect(count(calls, "/attachments/image-1/file")).toBe(1);
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(revokeUrl).not.toHaveBeenCalled();
    expect(screen.getByRole("img", { name: "preview.png" })).toBe(image);
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Несохранённый ответ");
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(7);
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(view.el.scrollTop).toBe(350);
    expect(view.write).not.toHaveBeenCalled();
    expect(screen.queryByText("Загружаем переписку…")).toBeNull();
  });

  it.each([false, true])("follows genuinely new messages only near the bottom (near: %s)", async near => {
    const messages = [imageMessage];
    await open({ respond: url => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse(JSON.parse(JSON.stringify({ ...ticket, messages })));
    } });
    const view = viewport(near ? 1450 : 350);
    messages[0] = { ...imageMessage, text: "Изменённая подпись" };
    event();
    await advance(400);
    expect(view.write).not.toHaveBeenCalled();
    messages.push({ ...imageMessage, message_id: "message-2", sequence_no: 2, text: "Новое сообщение", attachments: [] });
    view.height(2300);
    event();
    await advance(400);
    expect(screen.getByText("Новое сообщение")).toBeTruthy();
    expect(view.el.scrollTop).toBe(near ? 1800 : 350);
    if (!near) expect(view.write).not.toHaveBeenCalled();
  });

  it("follows an own sent reply even from earlier messages without losing subsequent incoming updates", async () => {
    const messages = [imageMessage];
    await open({ respond: (url, init) => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url.endsWith("/replies") && init?.method === "POST") {
        messages.push({ ...imageMessage, message_id: "own", author_type: "OPERATOR", text: "Отправлено", attachments: [] });
        return jsonResponse({});
      }
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse(JSON.parse(JSON.stringify({ ...ticket, messages })));
    } });
    const view = viewport(350);
    fireEvent.change(messageInput(), { target: { value: "Отправлено" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Отправить ответ" })); });
    expect(view.el.scrollTop).toBe(1500);
    expect(messageInput().value).toBe("");
    messages.push({ ...imageMessage, message_id: "incoming", text: "Входящее", attachments: [] });
    view.height(2400);
    event();
    await advance(400);
    expect(view.el.scrollTop).toBe(1900);
  });

  it("preserves the visible message anchor on late image resize and follows image growth only at the tail", async () => {
    await open({ respond: url => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse({ ...ticket, messages: [imageMessage] });
    } });
    const view = viewport(350);
    const article = document.querySelector<HTMLElement>(".message-list > article")!;
    let contentTop = 370;
    vi.spyOn(view.el, "getBoundingClientRect").mockImplementation(() => ({ top: 0, bottom: 500 }) as DOMRect);
    vi.spyOn(article, "getBoundingClientRect").mockImplementation(() => ({ top: contentTop - view.el.scrollTop, bottom: contentTop - view.el.scrollTop + 100 }) as DOMRect);
    fireEvent.scroll(view.el);
    contentTop += 120;
    act(() => { resized?.(); });
    expect(view.el.scrollTop).toBe(470);
    contentTop += 258;
    fireEvent.scroll(view.el);
    act(() => { resized?.(); });
    expect(view.el.scrollTop).toBe(728);
    view.el.scrollTop = 1500;
    fireEvent.scroll(view.el);
    view.height(2300);
    act(() => { resized?.(); });
    expect(view.el.scrollTop).toBe(1800);
  });

  it.each(["card", "notes", "error"])("ignores a stale %s response after switching tickets, preserving the new draft", async stage => {
    const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    let delayed = false;
    const calls = await open({ tickets: [ticket, next], respond: url => {
      if (delayed && url === (stage === "notes" ? `/api/v1/operator/conversations/${CONVERSATION_ID}/notes` : `/api/v1/operator/tickets/${TICKET_ID}`))
        return pending.promise;
    } });
    delayed = true;
    event();
    await advance(400);
    await act(async () => { fireEvent.click(screen.getAllByText(next.ticket_id)[0]); });
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Новый черновик" } });
    attachManualFile();
    await act(async () => {
      if (stage === "error") pending.reject(new Error("Старая ошибка"));
      else pending.resolve(jsonResponse(stage === "notes" ? { notes: [{ note_id: "old", body: "Старая заметка", created_at: ticket.created_at }] } : { ...ticket, messages: [imageMessage] }));
    });
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Новый черновик");
    expect(screen.queryByText("Старая ошибка")).toBeNull();
    expect(screen.queryByText("Старая заметка")).toBeNull();
    expect(screen.queryByRole("img", { name: "preview.png" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(count(calls, `/tickets/${next.ticket_id}`)).toBe(1);
  });

  it("bounds sustained websocket debounce and runs one trailing sync for events arriving during a request", async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    let delayed = false;
    const calls = await open({ respond: url => delayed && url.endsWith("/queue?tab=mine&group=all&limit=50&offset=0") ? pending.promise : undefined });
    delayed = true;
    for (let i = 0; i < 10; i++) { event(); await advance(100); }
    expect(count(calls, "/queue?tab=mine&group=all&limit=50&offset=0")).toBe(2);
    delayed = false;
    await act(async () => { pending.resolve(jsonResponse({ tickets: [ticket], counts: { ...emptyQueueCounts, mine: 1, mine_all: 1, working: 1 }, has_more: false, next_offset: null })); });
    await advance(400);
    expect(count(calls, "/queue?tab=mine&group=all&limit=50&offset=0")).toBe(3);
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(3);
    await advance(1000);
    expect(count(calls, "/queue?tab=mine&group=all&limit=50&offset=0")).toBe(3);
  });

  it("shares pending selected-ticket GETs between selection and sync without dropping updates", async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const calls = stubNetwork({ respond: url => url === `/api/v1/operator/tickets/${TICKET_ID}` ? pending.promise : undefined });
    await act(async () => { render(<App />); });
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    event();
    await advance(400);
    expect(count(calls, `/tickets/${TICKET_ID}`)).toBe(1);
    await act(async () => { pending.resolve(jsonResponse({ ...ticket, messages: [] })); });
    expect(messageInput()).toBeTruthy();
    expect(count(calls, "/categories")).toBe(1);
    expect(count(calls, `/conversations/${CONVERSATION_ID}/notes`)).toBe(1);
  });

  it("coalesces StrictMode attachment requests without recreating the rendered blob", async () => {
    const calls = stubNetwork({ respond: url => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`) return jsonResponse({ ...ticket, messages: [imageMessage] });
    } });
    await act(async () => { render(<StrictMode><App /></StrictMode>); });
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    const image = screen.getByRole("img", { name: "preview.png" });
    await advance(15400);
    expect(screen.getByRole("img", { name: "preview.png" })).toBe(image);
    expect(count(calls, "/attachments/image-1/file")).toBe(1);
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(revokeUrl).not.toHaveBeenCalled();
  });

  it("keeps public and internal drafts and files through history navigation and background sync", async () => {
    await open();
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Ответ-черновик" } });
    attachManualFile();
    fireEvent.click(screen.getByRole("tab", { name: "Внутренняя заметка" }));
    fireEvent.change(input, { target: { value: "Заметка-черновик" } });
    fireEvent.click(screen.getByRole("button", { name: "История обращений" }));
    await advance(15400);
    fireEvent.click(screen.getByRole("button", { name: "Очередь обращений" }));
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Заметка-черновик");
    fireEvent.click(screen.getByRole("tab", { name: "Публичный ответ" }));
    expect(input.value).toBe("Ответ-черновик");
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
  });

  it("does not let an older KB load overwrite hints invalidated by a known change", async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    let first = true;
    const calls = await open({ respond: url => {
      if (!url.endsWith("/operator/kb")) return;
      if (first) { first = false; return pending.promise; }
      return jsonResponse({ articles: [{ ...kbArticle, title: "Актуальная инструкция", attachments: [] }] });
    } });
    event("kb.updated");
    await advance(400);
    await act(async () => { pending.resolve(jsonResponse({ articles: [{ ...kbArticle, title: "Старая инструкция", attachments: [] }] })); });
    fireEvent.change(messageInput(), { target: { value: "инструкция" } });
    expect(screen.getByRole("option").textContent).toContain("Актуальная инструкция");
    await advance(15000);
    expect(count(calls, "/kb")).toBe(2);
    expect(screen.getByRole("option").textContent).not.toContain("Старая инструкция");
  });

  it("reuses cached AD cards when revisiting users without applying another user's identity", async () => {
    const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
    const calls = await open({ tickets: [ticket, next], respond: url => {
      if (url.includes("/ad-info")) return jsonResponse({ available: true, full_name: url.includes("next-user") ? "Второй пользователь" : "Первый пользователь" });
    } });
    await act(async () => { fireEvent.click(screen.getAllByText(next.ticket_id)[0]); });
    expect(document.querySelector(".conversation-start h3")?.textContent).toBe("Второй пользователь");
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    expect(document.querySelector(".conversation-start h3")?.textContent).toBe("Первый пользователь");
    expect(count(calls, "/ad-info")).toBe(2);
    expect(count(calls, "/categories")).toBe(1);
  });

  it("scopes metadata caches to authentication instead of reusing the previous operator's data", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const calls = await open({ respond: (url, init) => {
      if (url.endsWith("/auth/session")) return jsonResponse({ session_token: "next-token" });
      if (url.endsWith("/operator/kb")) {
        const next = (init?.headers as Record<string, string>).Authorization === "Bearer next-token";
        return jsonResponse({ articles: [{ ...kbArticle, title: next ? "Новая инструкция" : "Старая инструкция", attachments: [] }] });
      }
    } });
    fireEvent.click(screen.getByTitle("Статус и выход"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Выйти" })); });
    fireEvent.change(screen.getByLabelText("Доменный логин"), { target: { value: "next" } });
    fireEvent.change(screen.getByLabelText("Пароль"), { target: { value: "test-password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Открыть очередь/ })); });
    fireEvent.change(messageInput(), { target: { value: "инструкция" } });
    expect(screen.getByRole("option").textContent).toContain("Новая инструкция");
    expect(count(calls, "/kb")).toBe(2);
    expect(count(calls, "/categories")).toBe(2);
    expect(count(calls, "/ad-info")).toBe(2);
  });

  it("invalidates metadata on reconnect and known KB events and expires cached metadata", async () => {
    const calls = await open();
    event("ready");
    await advance(400);
    expect(count(calls, "/kb")).toBe(2);
    expect(count(calls, "/categories")).toBe(2);
    event("tickets.changed", { reason: "kb.updated" });
    await advance(400);
    expect(count(calls, "/kb")).toBe(3);
    expect(count(calls, "/categories")).toBe(2);
    await advance(315000);
    expect(count(calls, "/kb")).toBe(4);
    expect(count(calls, "/categories")).toBe(3);
    expect(count(calls, "/ad-info")).toBe(1);
  });

  // Owner (2026-12-09): details rows copy on click; the open photo zooms
  // with the mouse wheel.
  it("copies a details row value on click and reports it", async () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    await open({ respond: url => {
      if (url.includes("/ad-info")) return jsonResponse({ available: true, full_name: "Иван", email: "ivan@example.com" });
    } });
    fireEvent.click(screen.getByTitle("Скопировать: Почта"));
    await advance(100);
    expect(screen.getByText("Скопировано: Почта")).toBeTruthy();
    expect(execCommand).toHaveBeenCalledWith("copy");
  });

  it("copies the chat ID by clicking its text instead of showing a button", async () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    await open();
    const id = screen.getByTitle("Скопировать ID чата");
    expect(id.textContent).toBe(`#${TICKET_ID}`);
    expect(id.querySelector("button")).toBeNull();
    fireEvent.click(id);
    await advance(100);
    expect(screen.getByText("Скопировано: ID чата")).toBeTruthy();
    expect(execCommand).toHaveBeenCalledWith("copy");
  });

  it("zooms the open photo with the mouse wheel and pans by dragging", async () => {
    await open({ respond: url => {
      if (url.endsWith("/attachments/image-1/file")) return fileResponse();
      if (url === `/api/v1/operator/tickets/${TICKET_ID}`)
        return jsonResponse(JSON.parse(JSON.stringify({ ...ticket, messages: [imageMessage] })));
    } });
    fireEvent.click(screen.getByRole("img", { name: "preview.png" }));
    await advance(400);
    const img = document.querySelector<HTMLImageElement>(".image-viewer img")!;
    const stage = document.querySelector<HTMLElement>(".image-viewer-stage")!;
    Object.defineProperties(stage, { clientWidth: { configurable: true, value: 300 }, clientHeight: { configurable: true, value: 220 } });
    Object.defineProperties(img, { offsetWidth: { configurable: true, value: 280 }, offsetHeight: { configurable: true, value: 200 } });
    expect(img.style.transform).toBe("scale(1)");
    fireEvent.wheel(img, { deltaY: -100 });
    expect(img.style.transform).toBe("scale(1.25)");
    fireEvent.pointerDown(img, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(img, { pointerId: 1, clientX: 125, clientY: 110 });
    expect(img.style.transform).toBe("translate(25px, 10px) scale(1.25)");
    fireEvent.pointerMove(img, { pointerId: 1, clientX: 500, clientY: 500 });
    expect(img.style.transform).toBe("translate(25px, 15px) scale(1.25)");
    fireEvent.pointerUp(img, { pointerId: 1 });
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.wheel(img, { deltaY: 100 });
    expect(img.style.transform).toBe("scale(1)");
  });
});

describe("chat switch cancellation", () => {
  beforeEach(() => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("aborts the previous chat request when the operator switches quickly", async () => {
    const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
    const held = deferred<ReturnType<typeof jsonResponse>>();
    const calls = stubNetwork({ tickets: [ticket, next], respond: url => {
      if (url.includes(`/tickets/${TICKET_ID}`) && !url.includes("assignment-history") && !url.includes("tag-details")) return held.promise;
    } });
    await act(async () => { render(<App />); });
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    const first = calls.find(call => call.url.includes(`/tickets/${TICKET_ID}`) && !call.url.includes("assignment-history") && call.init?.signal);
    await act(async () => { fireEvent.click(screen.getAllByText(next.ticket_id)[0]); });
    expect(first?.init?.signal?.aborted).toBe(true);
    expect(screen.queryByText("Не удалось загрузить обращение")).toBeNull();
    await act(async () => { held.resolve(jsonResponse({ ...ticket, messages: [] })); });
    expect(await screen.findByLabelText("Текст сообщения")).toBeTruthy();
  });

  it("clears a hung chat load after 15 seconds instead of staying stuck", async () => {
    vi.useFakeTimers();
    const held = deferred<ReturnType<typeof jsonResponse>>();
    stubNetwork({ respond: url => {
      if (url.includes(`/tickets/${TICKET_ID}`) && !url.includes("assignment-history") && !url.includes("tag-details")) return held.promise;
    } });
    render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { fireEvent.click(screen.getAllByText(TICKET_ID)[0]); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByText("Не удалось загрузить обращение")).toBeTruthy();
    expect(screen.queryByText("Загружаем переписку…")).toBeNull();
  });
});

describe("full user details integration", () => {
  beforeEach(() => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("captures the user, preserves the reply draft and sends authenticated fresh requests without submitting replies", async () => {
    const next = { ...ticket, ticket_id: "22222222-next", user_id: "next-user", conversation_id: "next-conversation" };
    const calls = await openTicket(stubNetwork({ tickets: [ticket, next], respond: url => {
      if (url.includes("/ad-info")) return jsonResponse({ available: true, full_name: url.includes("next-user") ? "Борис" : "Анна", title: "Инженер", groups: [] });
    } }));
    fireEvent.change(messageInput(), { target: { value: "Не отправлять" } });
    const trigger = screen.getByRole("button", { name: "Полная информация" });
    trigger.focus();
    fireEvent.click(trigger);
    let dialog = screen.getByRole("dialog", { name: "Полная информация пользователя" });
    await within(dialog).findByText("Инженер");
    const requests = calls.filter(call => call.url.includes("/ad-info") && call.init?.signal);
    expect(requests.length).toBeGreaterThan(0);
    expect(calls.some(call => call.url.endsWith(`/users/${ticket.user_id}/ad-info`))).toBe(true);
    expect(requests.some(call => call.url.endsWith(`/users/${ticket.user_id}/ad-info?force=true`))).toBe(true);
    expect(requests.every(call => call.url.includes(ticket.user_id))).toBe(true);
    expect((requests[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer dev-token");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(messageInput().value).toBe("Не отправлять");
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    dialog = screen.getByRole("dialog", { name: "Полная информация пользователя" });
    await within(dialog).findByText("Инженер");
    fireEvent.click(screen.getAllByText(next.ticket_id)[0]);
    await waitFor(() => expect(document.querySelector(".customer-card h3")?.textContent).toBe("Борис"));
    expect(within(dialog).getByRole("heading", { name: "Анна" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Обновить из AD" }));
    await within(dialog).findByText("Инженер");
    const refresh = calls.filter(call => call.init?.signal && call.url.includes("/ad-info")).at(-1);
    expect(refresh?.url).toContain(ticket.user_id);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Полная информация" }));
    await within(screen.getByRole("dialog")).findByRole("heading", { name: "Борис" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(replies(calls)).toHaveLength(0);
  });

  it.each([false, true])("allows opening without a cached AD card and rejects late responses after reauthentication (401: %s)", async unauthorized => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await openTicket(stubNetwork({ respond: (url, init) => {
      if (url.endsWith("/auth/session")) return jsonResponse({ session_token: "next-token" });
      if (url.includes("/ad-info")) {
        if ((init?.headers as Record<string, string>).Authorization === "Bearer next-token") return jsonResponse({ available: true, full_name: "Новая сессия", title: "Новые данные" });
        if (init?.signal) return pending.promise;
        return jsonResponse({ available: false });
      }
    } }));
    fireEvent.click(screen.getByRole("button", { name: "Полная информация" }));
    expect(screen.getByText("Загружаем данные пользователя…")).toBeTruthy();
    const request = calls.find(call => call.url.includes("/ad-info") && call.init?.signal)!;
    fireEvent.click(screen.getByTitle("Статус и выход"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Выйти" })); });
    expect(request.init?.signal?.aborted).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(screen.getByLabelText("Доменный логин"), { target: { value: "next" } });
    fireEvent.change(screen.getByLabelText("Пароль"), { target: { value: "test-password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Открыть очередь/ })); });
    fireEvent.click(screen.getByRole("button", { name: "Полная информация" }));
    await within(screen.getByRole("dialog")).findByText("Новые данные");
    await act(async () => { pending.resolve(unauthorized ? { ok: false, status: 401, json: async () => ({}) } : jsonResponse({ available: true, full_name: "Старая сессия", title: "Секрет старой сессии" })); });
    expect(JSON.parse(sessionStorage.getItem("support-hub-operator")!).token).toBe("next-token");
    expect(screen.queryByText("Секрет старой сессии")).toBeNull();
    expect(within(screen.getByRole("dialog")).getByText("Новые данные")).toBeTruthy();
    expect(replies(calls)).toHaveLength(0);
  });
});

describe("shared history integration", () => {
  const past = { ...ticket, ticket_id: "aaaaaaaa-history", conversation_id: "past-conversation", user_name: "Past user", status: "CLOSED" };
  const next = { ...ticket, ticket_id: "22222222-next", conversation_id: "next-conversation", user_id: "next-user" };
  const otherPast = { ...past, ticket_id: "bbbbbbbb-history", conversation_id: "other-past-conversation", user_id: next.user_id, user_name: "Other past user" };
  const message = (id: string, sequence_no = 1) => ({ message_id: id, sequence_no, author_type: "USER", text: id, created_at: ticket.created_at });
  const messagePage = (id: string) => jsonResponse({ messages: [message(id)], message_page: { has_more: false, before_sequence: null, limit: 100 } });
  const rail = () => within(document.querySelector<HTMLElement>(".rail")!);
  const historyRegion = () => screen.getByRole("region", { name: "Прошлые обращения пользователя" });
  const globalRegion = () => screen.getByRole("region", { name: "История обращений" });
  const advance = async (ms = 400) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const click = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); };
  async function open(respond?: (url: string, init?: RequestInit) => unknown) {
    const calls = stubNetwork({ tickets: [ticket, next], respond: (url, init) => {
      const result = respond?.(url, init);
      if (result !== undefined) return result;
      if (url.endsWith("/colleagues")) return jsonResponse({ colleagues: [] });
      if (url.endsWith("/sla-history")) return jsonResponse({ events: [] });
      if (url.includes("/tickets?") && !url.endsWith("limit=200")) {
        const params = new URL(url, "http://localhost").searchParams;
        return jsonResponse({ tickets: params.get("user_id") === next.user_id ? [otherPast] : [past, otherPast], has_more: false });
      }
      for (const item of [past, otherPast]) {
        if (url.includes(`/tickets/${item.ticket_id}/messages?`)) return messagePage(`Read ${item.ticket_id}`);
        if (url.includes(`/tickets/${item.ticket_id}?`)) return jsonResponse({ ...item, rating: null });
      }
    } });
    await act(async () => { render(<App />); });
    await click(screen.getAllByText(TICKET_ID)[0]);
    return calls;
  }
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" }));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("keeps queue, conversation, drafts, files, selection and scroll mounted through past reading, incoming and both return controls", async () => {
    const calls = await open();
    const input = messageInput();
    const queue = document.querySelector(".queue-panel");
    const selectedRow = document.querySelector(".ticket-row.active");
    const conversation = document.querySelector(".conversation-panel");
    const scroll = document.querySelector(".conversation-scroll")!;
    fireEvent.scroll(scroll, { target: { scrollTop: 155 } });
    fireEvent.change(input, { target: { value: "Draft stays here" } });
    input.setSelectionRange(2, 8);
    attachManualFile();
    await click(screen.getByRole("button", { name: "Прошлые обращения пользователя" }));
    const region = historyRegion();
    expect(conversation?.getAttribute("inert")).toBe("");
    expect(document.querySelector(".queue-panel")).toBe(queue);
    await click(within(region).getByRole("button", { name: /aaaaaaaa-history/ }));
    expect(within(region).getByText("Read aaaaaaaa-history")).toBeTruthy();
    const reading = region.querySelector(".hw-messages")!;
    fireEvent.scroll(reading, { target: { scrollTop: 77 } });
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "message.user_received", payload: { conversation_id: CONVERSATION_ID } }) }); });
    await advance(15400);
    expect(historyRegion()).toBe(region);
    expect(reading.scrollTop).toBe(77);
    expect(document.querySelector(".ticket-row.active")).toBe(selectedRow);
    expect(calls.some(call => call.url === `/api/v1/operator/tickets/${past.ticket_id}`)).toBe(false);
    await click(within(region).getByRole("button", { name: "Назад" }));
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Draft stays here");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 8]);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(document.querySelector(".conversation-panel")).toBe(conversation);
    expect(scroll.scrollTop).toBe(155);
    await click(screen.getByRole("button", { name: "Прошлые обращения пользователя" }));
    expect(historyRegion()).toBe(region);
    expect(reading.scrollTop).toBe(77);
    await click(rail().getByRole("button", { name: "Прошлые обращения пользователя", pressed: true }));
    expect(messageInput()).toBe(input);
  });

  it.each(["OPERATOR", "SUPERVISOR", "ADMIN"])("keeps Teams available to authenticated %s through the rail and mobile-only queue entry", async role => {
    await open(url => url.endsWith("/me") ? jsonResponse({ operator_id: "op-1", display_name: "Оператор", email: "op@test", role }) : undefined);
    const desktop = rail().getByRole<HTMLButtonElement>("button", { name: "Команда" });
    const mobile = screen.getByRole<HTMLButtonElement>("button", { name: "Команда: статусы и нагрузка" });
    expect(desktop.disabled).toBe(false);
    expect(mobile.disabled).toBe(false);
    expect(mobile.classList.contains("mobile-team-entry")).toBe(true);
    expect(mobile.closest(".queue-header")).toBeTruthy();
    expect(desktop.closest(".queue-header")).toBeNull();
    await click(mobile);
    expect(screen.getByRole("region", { name: "Команда" })).toBeTruthy();
    await click(rail().getByRole("button", { name: "Очередь обращений" }));
    await click(desktop);
    expect(screen.getByRole("region", { name: "Команда" })).toBeTruthy();
    await click(rail().getByRole("button", { name: "История обращений" }));
    expect(globalRegion()).toBeTruthy();
  });

  it("counts distinct own tickets with new user messages on the queue rail while away and resets on return", async () => {
    await open();
    const emit = (data: unknown) => act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify(data) }); });
    emit({ type: "message.user_received", payload: { conversation_id: CONVERSATION_ID } });
    expect(rail().getByRole("button", { name: "Очередь обращений" })).toBeTruthy();
    expect(document.querySelector(".queue-rail-badge")).toBeNull();
    await click(rail().getByRole("button", { name: "История обращений" }));
    emit({ type: "message.user_received", payload: { conversation_id: CONVERSATION_ID } });
    emit({ type: "message.user_received", payload: { conversation_id: CONVERSATION_ID } });
    emit({ type: "message.user_received", payload: { conversation_id: "unknown-conversation" } });
    emit({ type: "message.created", event_id: "own", payload: { ticket_id: next.ticket_id, conversation_id: next.conversation_id } });
    expect(rail().getByRole("button", { name: "Очередь обращений: новые сообщения в 1 обращениях" })).toBeTruthy();
    expect(document.querySelector(".queue-rail-badge")?.textContent).toBe("1");
    expect(document.querySelector(".toast")?.textContent).toContain("Новое сообщение");
    await click(rail().getByRole("button", { name: "База знаний" }));
    emit({ type: "message.user_received", payload: { conversation_id: next.conversation_id } });
    expect(document.querySelector(".queue-rail-badge")?.textContent).toBe("2");
    await click(rail().getByRole("button", { name: "Очередь обращений: новые сообщения в 2 обращениях" }));
    expect(document.querySelector(".queue-rail-badge")).toBeNull();
    expect(rail().getByRole("button", { name: "Очередь обращений" }).classList.contains("active")).toBe(true);
    await click(rail().getByRole("button", { name: "Команда" }));
    expect(document.querySelector(".queue-rail-badge")).toBeNull();
  });

  it("does not count tickets owned by another operator", async () => {
    const foreign = { ...next, ticket_id: "33333333-foreign", conversation_id: "foreign-conversation", assignee_id: "op-2" };
    stubNetwork({ tickets: [ticket, foreign] });
    await act(async () => { render(<App />); });
    await advance();
    await click(rail().getByRole("button", { name: "История обращений" }));
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "message.user_received", payload: { conversation_id: foreign.conversation_id } }) }); });
    expect(document.querySelector(".queue-rail-badge")).toBeNull();
  });

  it("stays silent for user messages written to the AI stage (no toast, no ping, no badge)", async () => {
    const aiTicket = { ...ticket, ticket_id: "44444444-ai-ai-ai-555555555555", conversation_id: "ai-stage-conversation", status: "AI_PROCESSING", assignee_id: null } as unknown as typeof ticket;
    stubNetwork({ tickets: [ticket, aiTicket] });
    await act(async () => { render(<App />); });
    await advance();
    await click(rail().getByRole("button", { name: "История обращений" }));
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "message.user_received", payload: { conversation_id: aiTicket.conversation_id } }) }); });
    expect(document.querySelector(".toast")).toBeNull();
    expect(document.querySelector(".queue-rail-badge")).toBeNull();
  });

  it("keeps the live composer, files, selection and scroll mounted while Teams reads another operator chat and refreshes", async () => {
    const member = { operator_id: "op-2", display_name: "Командный оператор", email: "team@test", role: "OPERATOR", presence_status: "ACTIVE", presence_since: ticket.created_at, open_tickets: 1, max_active_tickets: 5, avg_rating: 4, ratings_count: 2 };
    const calls = await open(url => {
      if (url.includes("/team/overview?")) return jsonResponse({ items: [{ operator: member, tickets: { items: [{ ...past, user_name: "Командный клиент", last_activity_at: past.updated_at }], total: 1, limit: 20, offset: 0, has_more: false } }], total: 1, limit: 25, offset: 0, has_more: false });
    });
    const input = messageInput();
    const conversation = document.querySelector(".conversation-panel");
    const selectedRow = document.querySelector(".ticket-row.active");
    const scroll = document.querySelector(".conversation-scroll")!;
    fireEvent.scroll(scroll, { target: { scrollTop: 155 } });
    fireEvent.change(input, { target: { value: "Teams must preserve this draft" } });
    input.setSelectionRange(3, 7);
    attachManualFile();
    await click(within(document.querySelector(".rail")!).getByRole("button", { name: "Команда" }));
    const region = screen.getByRole("region", { name: "Команда" });
    const rows = region.querySelector(".tw-rows")!;
    fireEvent.scroll(rows, { target: { scrollTop: 77 } });
    await click(within(region).getByRole("button", { name: /Командный клиент/ }));
    expect(within(region).getByText("Read aaaaaaaa-history")).toBeTruthy();
    expect(within(within(region).getByRole("region", { name: "Обращение команды" })).getByText("Только чтение")).toBeTruthy();
    expect(document.querySelector(".conversation-panel")).toBe(conversation);
    expect(conversation?.getAttribute("inert")).toBe("");
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "tickets.changed", payload: { reason: "ticket.assigned" } }) }); });
    await advance();
    expect(within(region).getByText("Read aaaaaaaa-history")).toBeTruthy();
    expect(rows.scrollTop).toBe(77);
    expect(document.querySelector(".ticket-row.active")).toBe(selectedRow);
    expect(calls.some(call => call.url === `/api/v1/operator/tickets/${past.ticket_id}`)).toBe(false);
    await click(within(document.querySelector(".rail")!).getByRole("button", { name: "Очередь обращений" }));
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Teams must preserve this draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 7]);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(scroll.scrollTop).toBe(155);
    const before = calls.filter(call => call.url.includes("/team/overview?")).length;
    await advance(30000);
    expect(calls.filter(call => call.url.includes("/team/overview?"))).toHaveLength(before);
    await click(rail().getByRole("button", { name: "Команда" }));
    expect(screen.getByRole("region", { name: "Команда" })).toBe(region);
    expect(rows.scrollTop).toBe(77);
    expect(within(region).getByText("Read aaaaaaaa-history")).toBeTruthy();
    await click(rail().getByRole("button", { name: "База знаний" }));
    expect(region.closest<HTMLDivElement>(".teams-workspace-root")?.hidden).toBe(true);
    await click(rail().getByRole("button", { name: "Команда" }));
    expect(document.querySelector<HTMLDivElement>(".kb-workspace-root")?.hidden).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(region).queryByRole("region", { name: "Переписка команды" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(region.closest<HTMLDivElement>(".teams-workspace-root")?.hidden).toBe(true);
    expect(messageInput()).toBe(input);
  });

  it.each(["interaction_rating.created", "message.created", "specialist.left"])("refreshes another user's Teams viewer promptly on %s, deduplicates delivery and pauses hidden reads", async kind => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const metadata = deferred<ReturnType<typeof jsonResponse>>();
    let revision = 0;
    let holdMetadata = false;
    const member = { operator_id: "op-2", display_name: "Другой оператор", email: "team@test", role: "OPERATOR", presence_status: "ACTIVE", presence_since: ticket.created_at, open_tickets: 1, max_active_tickets: 5, avg_rating: 4, ratings_count: 2 };
    const selected = { ...otherPast, status: "OPEN", user_name: "Другой пользователь команды", assignee_id: member.operator_id };
    const detail = () => ({ ...selected, rating: { score: revision ? 5 : 2, review: `Канонический отзыв ${revision}`, target: "OPERATOR", created_at: ticket.created_at }, interaction_rating: { score: revision ? 4 : 1, comment: `Оценка взаимодействия ${revision}`, author_id: member.operator_id, author_name: member.display_name, created_at: ticket.created_at }, sla_summary: { last_deadline: ticket.created_at, deadline_source: "recorded", recorded_met_events: revision, recorded_breach_events: 0, legacy_events: 0 } });
    const calls = await open(url => {
      if (url.includes("/team/overview?")) return jsonResponse({ items: [{ operator: member, tickets: { items: [selected], total: 1, limit: 20, offset: 0, has_more: false } }], total: 1, limit: 25, offset: 0, has_more: false });
      if (url === `/api/v1/operator/tickets/${selected.ticket_id}?include_messages=false`) return holdMetadata ? metadata.promise : jsonResponse(detail());
      if (url.includes(`/tickets/${selected.ticket_id}/messages?`)) return messagePage(`Сообщение команды ${revision}`);
    });
    const input = messageInput();
    fireEvent.change(input, { target: { value: "Несохранённый рабочий черновик" } });
    input.setSelectionRange(2, 8);
    attachManualFile();
    const conversation = document.querySelector(".conversation-panel");
    const selectedRow = document.querySelector(".ticket-row.active");
    await click(rail().getByRole("button", { name: "Команда" }));
    await click(screen.getByRole("button", { name: /Другой пользователь команды/ }));
    const viewer = screen.getByRole("region", { name: "Обращение команды" });
    const reviews = viewer.querySelector<HTMLDetailsElement>(".ttv-reviews")!;
    await act(async () => { reviews.open = true; fireEvent(reviews, new Event("toggle")); });
    expect(reviews.textContent).toContain("Оценка взаимодействия 0");
    expect(within(viewer).getByText("Сообщение команды 0")).toBeTruthy();
    const count = (part: string) => calls.filter(call => call.url.includes(part)).length;
    const teamCounts = () => [count("/team/overview?"), count(`/tickets/${selected.ticket_id}?`), count(`/tickets/${selected.ticket_id}/messages?`)];
    const before = teamCounts();
    const initialTime = Date.now();
    const emit = async (id: string, overrides: Record<string, string> = {}) => {
      await act(async () => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: kind === "interaction_rating.created" ? "tickets.changed" : kind, event_id: id, payload: { reason: kind, ticket_id: selected.ticket_id, conversation_id: selected.conversation_id, user_id: selected.user_id, operator_id: "op-1", specialist_id: "op-3", specialist_name: "Специалист", ...overrides } }) }); });
    };
    if (kind === "specialist.left") {
      await emit("not-recipient", { operator_id: "op-4" });
      await emit("own-departure", { specialist_id: "op-1" });
      expect(teamCounts()).toEqual(before);
    }
    revision = 1;
    holdMetadata = true;
    const eventStart = calls.length;
    await emit("team-event-1");
    expect(teamCounts()).toEqual(before.map(value => value + 1));
    expect(within(viewer).getByText("Сообщение команды 1")).toBeTruthy();
    expect(reviews.textContent).toContain("Канонический отзыв 0");
    expect(viewer.querySelector(".ttv-review-status [role='status']")).toBeNull();
    await emit("team-event-1");
    expect(teamCounts()).toEqual(before.map(value => value + 1));
    holdMetadata = false;
    await act(async () => { metadata.resolve(jsonResponse(detail())); });
    expect(reviews.textContent).toContain("Оценка взаимодействия 1");
    expect(reviews.textContent).toContain("Оператор → пользователь · 4/5");
    expect(reviews.textContent).toContain("Канонический отзыв 1");
    expect(reviews.textContent).toContain("Пользователь → поддержка · 5/5");
    await advance();
    await emit("team-event-1");
    expect(teamCounts()).toEqual(before.map(value => value + 1));
    expect(Date.now() - initialTime).toBeLessThan(15000);
    const eventCalls = calls.slice(eventStart);
    expect(eventCalls.some(call => call.url === `/api/v1/operator/tickets/${TICKET_ID}` || /assignment-history|tag-details|ad-info|\/notes$/.test(call.url))).toBe(false);
    if (kind === "interaction_rating.created") expect(eventCalls.some(call => call.url.includes("/queue?"))).toBe(false);
    expect(document.querySelector(".conversation-panel")).toBe(conversation);
    expect(document.querySelector(".ticket-row.active")).toBe(selectedRow);
    expect(input.value).toBe("Несохранённый рабочий черновик");
    await click(within(viewer).getByRole("tab", { name: "Детали" }));
    const details = within(viewer).getByRole("complementary");
    expect(within(details).getByText("Соблюдён").nextElementSibling?.textContent).toBe("1");
    await click(within(viewer).getByRole("tab", { name: "Переписка" }));
    await click(rail().getByRole("button", { name: "Очередь обращений" }));
    const inactive = teamCounts();
    revision = 2;
    await emit("team-event-2");
    await advance(16000);
    expect(teamCounts()).toEqual(inactive);
    await click(rail().getByRole("button", { name: "Команда" }));
    expect(screen.getByRole("region", { name: "Обращение команды" })).toBe(viewer);
    expect(reviews.textContent).toContain("Оценка взаимодействия 2");
    hidden.mockReturnValue(true);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    const background = teamCounts();
    revision = 3;
    await emit("team-event-3");
    await advance(16000);
    expect(teamCounts()).toEqual(background);
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(reviews.textContent).toContain("Оценка взаимодействия 3");
    expect(within(viewer).getByText("Сообщение команды 3")).toBeTruthy();
    await click(rail().getByRole("button", { name: "Очередь обращений" }));
    expect(messageInput()).toBe(input);
    expect(input.value).toBe("Несохранённый рабочий черновик");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 8]);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    hidden.mockRestore();
  });

  it("keeps the Teams viewer independent when the main selected ticket changes", async () => {
    await open(url => url.includes("/team/overview?") ? jsonResponse({ items: [{ operator: { operator_id: "op-2", display_name: "Другой оператор", email: "team@test", role: "OPERATOR", presence_status: "ACTIVE", presence_since: ticket.created_at, open_tickets: 1, max_active_tickets: 5, avg_rating: null, ratings_count: 0 }, tickets: { items: [{ ...past, user_name: "Чат команды", last_activity_at: past.updated_at }], total: 1, limit: 20, offset: 0, has_more: false } }], total: 1, limit: 25, offset: 0, has_more: false }) : undefined);
    await click(rail().getByRole("button", { name: "Команда" }));
    const team = screen.getByRole("region", { name: "Команда" });
    await click(within(team).getByRole("button", { name: /Чат команды/ }));
    const viewer = within(team).getByRole("region", { name: "Переписка команды" });
    await click(rail().getByRole("button", { name: "Очередь обращений" }));
    await click(screen.getAllByText(next.ticket_id)[0]);
    const nextInput = messageInput();
    fireEvent.change(nextInput, { target: { value: "Черновик другого рабочего обращения" } });
    await click(rail().getByRole("button", { name: "Команда" }));
    expect(within(team).getByRole("region", { name: "Переписка команды" })).toBe(viewer);
    expect(within(viewer).getByText("Read aaaaaaaa-history")).toBeTruthy();
    expect(within(viewer).queryByText("Read bbbbbbbb-history")).toBeNull();
    await click(rail().getByRole("button", { name: "Очередь обращений" }));
    expect(messageInput()).toBe(nextInput);
    expect(nextInput.value).toBe("Черновик другого рабочего обращения");
    expect(document.querySelector(".ticket-row.active")?.textContent).toContain("#22222222");
  });

  it("retains global filters, results and scroll across queue, KB and repeat rail toggles without hidden reads", async () => {
    const calls = await open();
    await click(rail().getByRole("button", { name: "История обращений" }));
    const region = globalRegion();
    fireEvent.change(within(region).getByLabelText("Поиск"), { target: { value: "saved filter" } });
    await click(within(region).getByText("Найти"));
    const list = region.querySelector(".hw-result-scroll")!;
    fireEvent.scroll(list, { target: { scrollTop: 99 } });
    await click(within(region).getByRole("button", { name: /aaaaaaaa-history/ }));
    const count = calls.filter(call => call.url.includes("/history/tickets?") || call.url.includes(past.ticket_id)).length;
    await click(rail().getByRole("button", { name: "База знаний" }));
    await advance(15400);
    expect(region.closest<HTMLDivElement>(".history-workspace-root")?.hidden).toBe(true);
    await click(rail().getByRole("button", { name: "История обращений" }));
    expect(globalRegion()).toBe(region);
    expect(within(region).getByLabelText<HTMLInputElement>("Поиск").value).toBe("saved filter");
    expect(list.scrollTop).toBe(99);
    expect(within(region).getByText("Read aaaaaaaa-history")).toBeTruthy();
    expect(calls.filter(call => call.url.includes("/history/tickets?") || call.url.includes(past.ticket_id))).toHaveLength(count);
    await click(rail().getByRole("button", { name: "История обращений", pressed: true }));
    expect(region.closest<HTMLDivElement>(".history-workspace-root")?.hidden).toBe(true);
    expect(messageInput()).toBeTruthy();
  });

  it("isolates rapid historical selections and user/origin workspaces from late responses", async () => {
    const delayed = deferred<ReturnType<typeof jsonResponse>>();
    const calls = await open(url => url.includes(`/tickets/${past.ticket_id}/messages?`) ? delayed.promise : undefined);
    await click(screen.getByRole("button", { name: "Прошлые обращения пользователя" }));
    const original = historyRegion();
    await click(within(original).getByRole("button", { name: /aaaaaaaa-history/ }));
    await click(within(original).getByRole("button", { name: /bbbbbbbb-history/ }));
    await act(async () => { delayed.resolve(messagePage("Stale conversation")); });
    expect(within(original).queryByText("Stale conversation")).toBeNull();
    expect(within(original).getByText("Read bbbbbbbb-history")).toBeTruthy();
    expect(calls.find(call => call.url.includes(`/tickets/${past.ticket_id}/messages?`))?.init?.signal?.aborted).toBe(true);
    await click(within(original).getByText("Назад"));
    await click(screen.getAllByText(next.ticket_id)[0]);
    await click(screen.getByRole("button", { name: "Прошлые обращения пользователя" }));
    expect(historyRegion()).not.toBe(original);
    expect(within(historyRegion()).queryByText("Read bbbbbbbb-history")).toBeNull();
    expect(calls.some(call => call.url.includes(`user_id=${next.user_id}&exclude_ticket_id=${next.ticket_id}`))).toBe(true);
    await click(within(historyRegion()).getByText("Назад"));
    await click(screen.getAllByText(TICKET_ID)[0]);
    await click(screen.getByRole("button", { name: "Прошлые обращения пользователя" }));
    expect(historyRegion()).toBe(original);
    expect(within(original).getByText("Read bbbbbbbb-history")).toBeTruthy();
  });

  it("retains cached older live messages while replacing the latest window and never carries them to another ticket", async () => {
    let messages = Array.from({ length: 101 }, (_, index) => message(`live-${index + 1}`, index + 1));
    await open(url => url === `/api/v1/operator/tickets/${TICKET_ID}` ? jsonResponse({ ...ticket, messages }) : undefined);
    const oldest = screen.getByText("live-1");
    messages = [...messages.slice(2).map(item => item.sequence_no === 50 ? { ...item, text: "updated-50" } : item), message("live-102", 102)];
    act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "tickets.changed" }) }); });
    await advance();
    expect(screen.getByText("live-1")).toBe(oldest);
    expect(screen.getByText("live-2")).toBeTruthy();
    expect(screen.getByText("updated-50")).toBeTruthy();
    expect(screen.getAllByText("live-102")).toHaveLength(1);
    expect(document.querySelectorAll(".message-list > article")).toHaveLength(102);
    await click(screen.getAllByText(next.ticket_id)[0]);
    expect(screen.queryByText("live-1")).toBeNull();
  });
});

describe("notification center integration", () => {
  const notification = { id: "10000000-0000-0000-0000-000000000001", seq: "9007199254740993", kind: "delivery.problem", ticket_id: "20000000-0000-0000-0000-000000000001", user_id: "30000000-0000-0000-0000-000000000001", conversation_id: "40000000-0000-0000-0000-000000000001", actor_id: null, data: { delivery_state: "unknown" }, created_at: ticket.created_at, read_at: null, resolved_at: null };
  const notificationPage = { items: [notification], next_cursor: null, has_more: false, unread_count: 1, watermark: notification.seq };
  beforeEach(() => { sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "dev-token" })); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });
  const personalNetwork = (role = "OPERATOR", inaccessible = false) => {
    let read_at: string | null = null;
    return stubNetwork({ respond: (url, init) => {
    if (url.endsWith("/me")) return jsonResponse({ operator_id: "op-1", display_name: "Оператор", role, email: "op@corp.test" });
    if (url.endsWith("/notifications/unread-count")) return jsonResponse({ unread_count: read_at ? 0 : 1, watermark: notification.seq });
    if (url.endsWith("/notifications/status")) return jsonResponse({ items: JSON.parse(String(init?.body)).ids.includes(notification.id) ? [{ id: notification.id, read_at, resolved_at: null }] : [], unread_count: read_at ? 0 : 1, watermark: notification.seq });
    if (url.includes("/notifications?")) return jsonResponse({ ...notificationPage, items: read_at && url.includes("unread_only=true") ? [] : [{ ...notification, read_at }], unread_count: read_at ? 0 : 1 });
    if (url.endsWith(`/notifications/${notification.id}/read`)) { read_at = ticket.created_at; return jsonResponse({ id: notification.id, read_at, unread_count: 0, watermark: notification.seq }); }
    if (url.includes(notification.ticket_id) || url.includes(notification.conversation_id)) {
      if (inaccessible) return { ok: false, status: 404, json: async () => ({ detail: "Обращение недоступно" }) };
      if (url.includes("/messages?")) return jsonResponse({ messages: [], message_page: { has_more: false, before_sequence: null, limit: 100 } });
      if (url.endsWith("/notes")) return jsonResponse({ notes: [] });
      if (!init?.method) return jsonResponse({ ...ticket, ticket_id: notification.ticket_id, conversation_id: notification.conversation_id, user_id: notification.user_id, assignee_id: "other-op", messages: [], rating: null, interaction_rating: null, closed_at: null, resolved_at: null });
    }
    } });
  };
  const openCenter = async () => {
    const bell = (await screen.findAllByRole("button", { name: "Уведомления: непрочитанных 1" }))[0];
    bell.focus(); fireEvent.click(bell);
    await screen.findByText("Доставка не подтверждена");
    return bell;
  };

  it.each(["OPERATOR", "SUPERVISOR", "ADMIN"])("exposes own badge to %s, deduplicates targeted WS and refreshes on ready without a second socket", async role => {
    const calls = personalNetwork(role); render(<App />);
    await screen.findAllByRole("button", { name: "Уведомления: непрочитанных 1" });
    const countCalls = () => calls.filter(call => call.url.endsWith("/notifications/unread-count")).length;
    const socket = FakeWebSocket.last;
    const event = (operator_id: string, event_id: string) => act(() => { socket?.onmessage?.({ data: JSON.stringify({ type: "notifications.changed", event_id, payload: { operator_id } }) }); });
    expect(countCalls()).toBe(1);
    expect(calls.some(call => call.url.includes("/notifications?"))).toBe(false);
    event("op-2", "unrelated"); event("op-1", "own"); event("op-1", "own");
    await waitFor(() => expect(countCalls()).toBe(2));
    event("op-1", "own");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(countCalls()).toBe(2);
    await openCenter();
    const statusCalls = () => calls.filter(call => call.url.endsWith("/notifications/status")).length;
    expect(statusCalls()).toBe(1);
    const pages = calls.filter(call => call.url.includes("/notifications?")).length;
    act(() => { socket?.onmessage?.({ data: JSON.stringify({ type: "ready" }) }); });
    await waitFor(() => expect(statusCalls()).toBe(2));
    expect(countCalls()).toBe(2);
    await waitFor(() => expect(calls.filter(call => call.url.includes("/notifications?")).length).toBeGreaterThan(pages));
    expect(FakeWebSocket.last).toBe(socket);
    expect(document.querySelector(".toast")).toBeNull();
    expect(calls.filter(call => call.url.includes("/notifications")).every(call => (call.init?.headers as Record<string, string>).Authorization === "Bearer dev-token")).toBe(true);
  });

  it("opens independent read-only viewer, retains list/filter/scroll and working text/files/DOM, traps focus and returns it", async () => {
    const calls = await openTicket(personalNetwork());
    const input = messageInput(), composer = document.querySelector(".composer"), history = document.querySelector<HTMLElement>(".conversation-scroll")!;
    fireEvent.change(input, { target: { value: "Рабочий черновик не трогать" } }); attachManualFile();
    history.scrollTop = 120;
    const bell = await openCenter();
    const dialog = screen.getByRole("dialog", { name: "Уведомления" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Закрыть уведомления" }));
    expect(within(dialog).getByRole("tab", { name: "Непрочитанные" }).getAttribute("aria-selected")).toBe("true");
    const list = document.querySelector<HTMLElement>(".notification-list")!;
    list.scrollTop = 75; fireEvent.scroll(list);
    fireEvent.click(within(dialog).getByRole("button", { name: /Доставка не подтверждена/ }));
    await screen.findByRole("dialog", { name: "Просмотр обращения" });
    await screen.findByText("Только чтение");
    expect(within(dialog).queryByRole("button", { name: /Отправить|Назначить|Взять в работу/ })).toBeNull();
    expect(calls.some(call => call.url === `/api/v1/operator/tickets/${notification.ticket_id}?include_messages=false`)).toBe(true);
    expect(calls.some(call => call.url.includes(`/tickets/${notification.ticket_id}/messages?`))).toBe(true);
    expect(calls.some(call => call.url.includes(`/conversations/${notification.conversation_id}/notes`))).toBe(true);
    expect(document.querySelector(".composer")).toBe(composer);
    expect(input.value).toBe("Рабочий черновик не трогать");
    fireEvent.click(screen.getByRole("button", { name: "Назад к уведомлениям" }));
    expect(document.querySelector(".notification-list")).toBe(list);
    expect(screen.getByRole("tab", { name: "Непрочитанные" }).getAttribute("aria-selected")).toBe("true");
    await screen.findByText("Нет непрочитанных уведомлений.");
    const close = screen.getByRole("button", { name: "Закрыть уведомления" }); close.focus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(list);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Уведомления" })).toBeNull();
    expect(document.activeElement).toBe(bell);
    expect(messageInput()).toBe(input); expect(input.value).toBe("Рабочий черновик не трогать");
    expect(history.scrollTop).toBe(120);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(calls.filter(call => call.init?.method === "POST").every(call => call.url.includes("/notifications/"))).toBe(true);
  });

  it("shows inaccessible viewer errors inline and returns to the mounted list", async () => {
    personalNetwork("OPERATOR", true); render(<App />); await openCenter();
    fireEvent.click(screen.getByRole("tab", { name: "Все" }));
    await screen.findByText("Доставка не подтверждена");
    const list = document.querySelector(".notification-list");
    fireEvent.click(screen.getByRole("button", { name: /Доставка не подтверждена/ }));
    await screen.findAllByText(/Обращение недоступно/);
    expect(screen.getByRole("dialog", { name: "Просмотр обращения" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Назад к уведомлениям" }));
    expect(document.querySelector(".notification-list")).toBe(list);
    expect(screen.getByText("Доставка не подтверждена")).toBeTruthy();
  });

  it("applies targeted operator.changed role, status and deactivation without reload", async () => {
    let role = "ADMIN"; let presence = "ACTIVE"; let disabled = false;
    const calls = stubNetwork({ respond: url => {
      if (url.endsWith("/me")) return disabled ? { ok: false, status: 403, json: async () => ({ error: { message: "This operator profile is deactivated" } }) } : jsonResponse({ operator_id: "op-1", display_name: "Оператор", role, email: "op@corp.test" });
      if (url.endsWith("/operator/team")) return jsonResponse({ team: [{ operator_id: "op-1", display_name: "Оператор", email: "op@corp.test", presence_status: presence, presence_since: ticket.created_at, open_tickets: 0, max_active_tickets: 5 }] });
    } });
    render(<App />);
    const adminButton = await screen.findByRole("button", { name: "Открыть панель управления" });
    fireEvent.click(adminButton);
    await screen.findByRole("region", { name: "Административная панель" });
    const meCalls = () => calls.filter(call => call.url.endsWith("/me")).length;
    const emit = (operator_id: string) => act(() => { FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "operator.changed", event_id: `${operator_id}-${meCalls()}`, payload: { operator_id } }) }); });
    const before = meCalls();
    role = "OPERATOR"; presence = "LUNCH";
    emit("op-2");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(meCalls()).toBe(before);
    emit("op-1");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Открыть панель управления" })).toBeNull());
    expect(screen.queryByRole("region", { name: "Административная панель" })).toBeNull();
    expect(meCalls()).toBe(before + 1);
    await waitFor(() => expect(document.querySelector(".presence-dot.lunch")).toBeTruthy());
    role = "ADMIN";
    emit("op-1");
    await screen.findByRole("button", { name: "Открыть панель управления" });
    disabled = true;
    emit("op-1");
    await screen.findByText("Учётная запись отключена");
    expect(screen.getByLabelText("Доменный логин")).toBeTruthy();
    expect(sessionStorage.getItem("support-hub-operator")).toBeNull();
  });

  it("discards the viewer/list/badge and late personal responses across logout/login", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = deferred<ReturnType<typeof jsonResponse>>(); let old = true;
    stubNetwork({ respond: (url, init) => {
      if (url.endsWith("/auth/session")) return jsonResponse({ session_token: "next-token" });
      if (url.endsWith("/notifications/unread-count")) return jsonResponse({ unread_count: old ? 1 : 0, watermark: old ? notification.seq : "0" });
      if (url.includes("/notifications?") && (init?.headers as Record<string, string>).Authorization === "Bearer dev-token") return pending.promise;
    } });
    render(<App />); const bells = await screen.findAllByRole("button", { name: "Уведомления: непрочитанных 1" });
    fireEvent.click(bells[0]); fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByTitle("Статус и выход"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Выйти" })); });
    old = false;
    fireEvent.change(screen.getByLabelText("Доменный логин"), { target: { value: "next" } });
    fireEvent.change(screen.getByLabelText("Пароль"), { target: { value: "test-password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Открыть очередь/ })); });
    await act(async () => { pending.resolve(jsonResponse(notificationPage)); });
    await screen.findAllByRole("button", { name: "Уведомления: непрочитанных 0" });
    expect(document.querySelectorAll(".notification-row")).toHaveLength(0);
    expect(screen.queryByText("Доставка не подтверждена")).toBeNull();
  });
});

describe("stage3 notification alerts integration", () => {
  const target = { ticket_id: "20000000-0000-0000-0000-000000000003", conversation_id: "40000000-0000-0000-0000-000000000003" };
  const settingsKey = "support-hub:notification-alerts:v1:op-1";
  const alert = (overrides: Record<string, unknown> = {}) => ({ operator_id: "op-1", alert_id: "stage3-alert", kind: "message.received", ...target, ...overrides });
  const sockets = vi.fn();
  let now: number;

  class AudioMock {
    static instances: AudioMock[] = [];
    state = "suspended";
    currentTime = 10;
    destination = {};
    onstatechange: (() => void) | null = null;
    constructor() { AudioMock.instances.push(this); }
    resume = vi.fn(async () => { this.state = "running"; });
    close = vi.fn(async () => { this.state = "closed"; });
    createOscillator = vi.fn(() => ({ type: "sine", frequency: { setValueAtTime: vi.fn() }, onended: null as (() => void) | null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }));
    createGain = vi.fn(() => ({ gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() }));
  }
  class DesktopMock {
    static permission: NotificationPermission = "default";
    static instances: DesktopMock[] = [];
    static requestPermission = vi.fn<() => Promise<NotificationPermission>>();
    onclick: (() => void) | null = null;
    onclose: (() => void) | null = null;
    close = vi.fn();
    constructor(public title: string, public options: NotificationOptions) { DesktopMock.instances.push(this); }
  }
  class TrackingSocket extends FakeWebSocket {
    constructor(url: string) { super(url); sockets(url); }
  }

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "stage3-token" }));
    AudioMock.instances = [];
    DesktopMock.instances = [];
    DesktopMock.permission = "default";
    DesktopMock.requestPermission.mockReset().mockImplementation(async () => { DesktopMock.permission = "granted"; return "granted"; });
    sockets.mockClear();
    FakeWebSocket.last = null;
    vi.stubGlobal("AudioContext", AudioMock);
    vi.stubGlobal("Notification", DesktopMock);
    vi.stubGlobal("isSecureContext", true);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(window, "focus").mockImplementation(() => undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  const network = (respond?: (url: string, init?: RequestInit) => unknown) => {
    const calls = stubNetwork({ respond: (url, init) => {
      const response = respond?.(url, init);
      if (response !== undefined) return response;
      if (url.endsWith("/auth/session")) return jsonResponse({ session_token: "stage3-next-token" });
      if (url === `/api/v1/operator/tickets/${target.ticket_id}?include_messages=false`)
        return jsonResponse({ ...ticket, ...target, assignee_id: "op-2", messages: [], rating: null, interaction_rating: null, closed_at: null, resolved_at: null });
      if (url.startsWith(`/api/v1/operator/tickets/${target.ticket_id}/messages?`))
        return jsonResponse({ messages: [{ message_id: "target-message", sequence_no: 1, author_type: "USER", text: "Read-only target history", created_at: ticket.created_at }], message_page: { has_more: false, before_sequence: null, limit: 100 } });
    } });
    vi.stubGlobal("WebSocket", TrackingSocket);
    return calls;
  };
  const emit = async (type: string, payload: Record<string, unknown>, event_id = "delivery-1") => {
    expect(FakeWebSocket.last?.onmessage).toBeTypeOf("function");
    await act(async () => { FakeWebSocket.last!.onmessage!({ data: JSON.stringify({ type, event_id, payload }) }); });
  };
  const openSettings = async () => {
    fireEvent.click((await screen.findAllByRole("button", { name: /^Уведомления: непрочитанных/ }))[0]);
    const toggle = screen.getByRole("button", { name: /^Настройки оповещений/ });
    if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  };
  const closeCenter = () => fireEvent.click(screen.getByRole("button", { name: "Закрыть уведомления" }));
  const enableAlerts = async (requestPermission = true) => {
    await openSettings();
    expect(AudioMock.instances).toHaveLength(0);
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("slider", { name: "Громкость" }), { target: { value: "0" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Проверить звук" })); });
    expect(AudioMock.instances).toHaveLength(1);
    expect(AudioMock.instances[0].resume).toHaveBeenCalledOnce();
    expect(AudioMock.instances[0].createOscillator).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("slider", { name: "Громкость" }), { target: { value: "65" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Уведомления рабочего стола" }));
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    if (requestPermission) {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Разрешить в браузере" })); });
      expect(DesktopMock.requestPermission).toHaveBeenCalledOnce();
      expect(screen.getByText("Разрешение браузера получено.")).toBeTruthy();
    }
    closeCenter();
  };
  const expectDeliveries = (count: number) => {
    expect(AudioMock.instances[0].createOscillator).toHaveBeenCalledTimes(count * 2);
    expect(AudioMock.instances[0].createOscillator.mock.results.every(result => result.value.start.mock.calls.length === 1)).toBe(true);
    expect(DesktopMock.instances).toHaveLength(count);
  };
  const logout = async () => {
    fireEvent.click(screen.getByTitle("Статус и выход"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Выйти" })); });
    await screen.findByLabelText("Доменный логин");
  };
  const login = async () => {
    fireEvent.change(screen.getByLabelText("Доменный логин"), { target: { value: "next" } });
    fireEvent.change(screen.getByLabelText("Пароль"), { target: { value: "test-password" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Открыть очередь/ })); });
    await screen.findAllByText(TICKET_ID);
  };

  it.each([false, true])("delivers a generic own off-page alert with the queue pending: %s", async pendingQueue => {
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    const calls = network(url => url.includes("/queue?") ? pendingQueue ? pending.promise : jsonResponse({ tickets: [], counts: emptyQueueCounts, has_more: false, next_offset: null }) : undefined);
    await act(async () => { render(<App />); });
    await enableAlerts();
    expect(calls.some(call => call.url.endsWith("/me"))).toBe(true);
    expect(document.querySelectorAll(".ticket-row")).toHaveLength(0);
    await emit("operator.alert", alert({ user_name: "Private Name", text: "Private message" }));
    expect(within(document.querySelector(".toast")!).getByText("Новое сообщение от пользователя", { exact: true })).toBeTruthy();
    expectDeliveries(1);
    expect(DesktopMock.instances[0].title).toBe("Support Hub");
    expect(DesktopMock.instances[0].options).toEqual({ body: "Новое сообщение в вашем обращении.", silent: true, tag: expect.stringMatching(/^support-hub-alert-/) });
    expect(JSON.stringify(DesktopMock.instances[0].options)).not.toMatch(/Private|stage3-token|op-1/);
    expect(calls.some(call => call.url.includes(target.ticket_id))).toBe(false);
    if (pendingQueue) await act(async () => { pending.resolve(jsonResponse({ tickets: [], counts: emptyQueueCounts, has_more: false, next_offset: null })); });
  });

  it("ignores foreign recipients, unsupported kinds and malformed routing without consuming the valid alert", async () => {
    await openTicket(network());
    await enableAlerts();
    for (const overrides of [{ operator_id: "op-2" }, { kind: "delivery.problem" }, { kind: "specialist.invited" }, { kind: "toString" }, { kind: null }, { alert_id: "" }, { alert_id: "a".repeat(257) }, { ticket_id: null }, { conversation_id: "" }]) {
      await emit("operator.alert", alert(overrides));
      expect(document.querySelector(".toast")).toBeNull();
      expectDeliveries(0);
    }
    await emit("operator.alert", alert());
    expectDeliveries(1);
  });

  it("deduplicates alert_id across repeated deliveries beyond both channel cooldowns", async () => {
    await openTicket(network());
    await enableAlerts();
    await emit("operator.alert", alert());
    expectDeliveries(1);
    now += 2000;
    await emit("operator.alert", alert(), "delivery-2");
    expectDeliveries(1);
    await emit("operator.alert", alert({ alert_id: "stage3-fresh" }), "delivery-3");
    expectDeliveries(2);
  });

  it("suppresses the flagged legacy branch but still delivers legacy messages without the flag", async () => {
    await openTicket(network());
    await enableAlerts();
    await emit("message.user_received", { ticket_id: TICKET_ID, conversation_id: CONVERSATION_ID, message_id: "flagged", alerts_emitted: true });
    expect(document.querySelector(".toast")).toBeNull();
    expectDeliveries(0);
    await emit("operator.alert", alert({ ticket_id: TICKET_ID, conversation_id: CONVERSATION_ID }));
    expectDeliveries(1);
    now += 2000;
    await emit("message.user_received", { ticket_id: TICKET_ID, conversation_id: CONVERSATION_ID, message_id: "flagged", alerts_emitted: true }, "flagged-again");
    expectDeliveries(1);
    await emit("message.user_received", { ticket_id: TICKET_ID, conversation_id: CONVERSATION_ID, message_id: "legacy" }, "legacy-delivery");
    expect(within(document.querySelector(".toast")!).getByText("Новое сообщение от пользователя", { exact: true })).toBeTruthy();
    expectDeliveries(2);
  });

  it("updates the badge on notifications.changed without a toast, sound or desktop notification", async () => {
    let unread = 0;
    const calls = await openTicket(network(url => url.endsWith("/notifications/unread-count") ? jsonResponse({ unread_count: unread, watermark: String(unread) }) : undefined));
    await enableAlerts();
    const before = calls.filter(call => call.url.endsWith("/notifications/unread-count")).length;
    unread = 3;
    await emit("notifications.changed", { operator_id: "op-1" });
    await screen.findAllByRole("button", { name: "Уведомления: непрочитанных 3" });
    expect(calls.filter(call => call.url.endsWith("/notifications/unread-count"))).toHaveLength(before + 1);
    expect(document.querySelector(".toast")).toBeNull();
    expectDeliveries(0);
    await emit("operator.alert", alert());
    expectDeliveries(1);
  });

  it.each(["ticket.assigned", "ticket.transferred", "assignment.fulfilled"])("delivers the assignment toast and channels for %s", async kind => {
    await openTicket(network());
    await enableAlerts();
    await emit("operator.alert", alert({ kind }));
    expect(within(document.querySelector(".toast")!).getByText("Вам назначено обращение", { exact: true })).toBeTruthy();
    expectDeliveries(1);
    expect(DesktopMock.instances[0].options.body).toBe("Вам назначено обращение.");
  });

  it("opens the desktop target read-only in NotificationCenter without changing the working composer or selection", async () => {
    const calls = await openTicket(network());
    await enableAlerts();
    const input = messageInput(), composer = document.querySelector(".composer"), selected = document.querySelector(".ticket-row.active");
    fireEvent.change(input, { target: { value: "Keep this working draft" } });
    attachManualFile();
    input.focus();
    input.setSelectionRange(2, 9);
    expect(selected?.textContent).toContain(TICKET_ID);
    await emit("operator.alert", alert());
    expectDeliveries(1);
    await act(async () => { DesktopMock.instances[0].onclick!(); });
    const dialog = await screen.findByRole("dialog", { name: "Просмотр обращения" });
    await within(dialog).findByText("Read-only target history");
    expect(within(dialog).getByText("Только чтение")).toBeTruthy();
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Отправить|Назначить|Взять в работу/ })).toBeNull();
    expect(calls.some(call => call.url === `/api/v1/operator/tickets/${target.ticket_id}?include_messages=false`)).toBe(true);
    expect(calls.some(call => call.url === `/api/v1/operator/tickets/${target.ticket_id}`)).toBe(false);
    expect(calls.some(call => call.url.includes(`/conversations/${target.conversation_id}/notes`))).toBe(true);
    expect(document.querySelector(".composer")).toBe(composer);
    expect(document.querySelector(".ticket-row.active")).toBe(selected);
    expect(input.value).toBe("Keep this working draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 9]);
    expect(window.focus).toHaveBeenCalledOnce();
    expect(DesktopMock.instances[0].close).toHaveBeenCalledOnce();
    closeCenter();
    expect(messageInput()).toBe(input);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(1);
    expect(screen.getByText("manual.txt")).toBeTruthy();
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 9]);
    expect(calls.filter(call => call.init?.method === "POST").every(call => call.url.includes("/notifications/"))).toBe(true);
  });

  it("closes desktop notifications on logout and rejects a captured stale click after login", async () => {
    const calls = await openTicket(network());
    await enableAlerts();
    await emit("operator.alert", alert());
    expectDeliveries(1);
    const desktop = DesktopMock.instances[0], staleClick = desktop.onclick!;
    await logout();
    expect(desktop.onclick).toBeNull();
    expect(desktop.close).toHaveBeenCalledOnce();
    expect(AudioMock.instances[0].close).toHaveBeenCalledOnce();
    await act(async () => { staleClick(); });
    await login();
    await act(async () => { staleClick(); });
    expect(window.focus).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.some(call => call.url.includes(target.ticket_id))).toBe(false);
  });

  it("ignores a delayed permission result from the logged-out auth session", async () => {
    const permission = deferred<NotificationPermission>();
    DesktopMock.requestPermission.mockReturnValue(permission.promise);
    await openTicket(network());
    await enableAlerts(false);
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: "Разрешить в браузере" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Ожидание разрешения…" }).disabled).toBe(true);
    expect(DesktopMock.requestPermission).toHaveBeenCalledOnce();
    closeCenter();
    await logout();
    await login();
    await openSettings();
    await act(async () => { permission.resolve("granted"); });
    expect(screen.getByText("Разрешение браузера ещё не получено.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Разрешить в браузере" }).disabled).toBe(false);
    expect(screen.queryByText("Разрешение браузера получено.")).toBeNull();
    expect(DesktopMock.instances).toHaveLength(0);
    expect(AudioMock.instances[0].close).toHaveBeenCalledOnce();
  });

  it("applies settings from NotificationCenter without constructing a second WebSocket", async () => {
    await openTicket(network());
    const socket = FakeWebSocket.last;
    expect(sockets).toHaveBeenCalledOnce();
    await enableAlerts();
    await openSettings();
    fireEvent.change(screen.getByRole("slider", { name: "Громкость" }), { target: { value: "40" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Мелодия" }), { target: { value: "soft" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Уведомления рабочего стола" }));
    expect(JSON.parse(localStorage.getItem(settingsKey)!)).toEqual({ volume: 40, preset: "soft", desktopEnabled: false });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Проверить звук" })); });
    expect(AudioMock.instances[0].createOscillator).toHaveBeenCalledTimes(3);
    expect(AudioMock.instances[0].createOscillator.mock.results[0].value.frequency.setValueAtTime).toHaveBeenCalledWith(523.25, 10);
    expect(AudioMock.instances[0].createGain.mock.results[0].value.gain.linearRampToValueAtTime.mock.calls[0][0]).toBeCloseTo(0.056);
    closeCenter();
    now += 2000;
    await emit("operator.alert", alert());
    expect(AudioMock.instances[0].createOscillator).toHaveBeenCalledTimes(6);
    expect(DesktopMock.instances).toHaveLength(0);
    expect(FakeWebSocket.last).toBe(socket);
    expect(sockets).toHaveBeenCalledOnce();
  });
});

describe("operator idle integration", () => {
  beforeEach(() => sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "idle-token" })));
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it("records page gestures only while ACTIVE and returns to login on activity 401", async () => {
    let presence = "BREAK";
    let expired = false;
    const calls = stubNetwork({ respond: (url, init) => {
      if (url.endsWith("/team")) return jsonResponse({ team: [{ operator_id: "op-1", presence_status: presence }] });
      if (url.endsWith("/auth/activity")) return expired
        ? { status: 401, ok: false }
        : jsonResponse({ active: true, presence, idle_seconds: 0, warning: false });
      if (url.endsWith("/presence") && init?.method === "POST") { presence = "ACTIVE"; return jsonResponse({ status: presence }); }
    } });
    render(<App />);
    await screen.findAllByText(TICKET_ID);
    fireEvent.pointerDown(document);
    expect(calls.filter(call => call.url.endsWith("/auth/activity"))).toHaveLength(0);
    fireEvent.click(screen.getByTitle("Статус и выход"));
    fireEvent.click(screen.getByRole("button", { name: /Активен/ }));
    await waitFor(() => expect(calls.some(call => call.url.endsWith("/auth/activity"))).toBe(true));
    fireEvent.pointerDown(document);
    await waitFor(() => expect(calls.some(call => call.url.endsWith("/auth/activity") && JSON.parse(String(call.init?.body)).activity === true)).toBe(true));
    expired = true;
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByLabelText("Доменный логин");
    expect(sessionStorage.getItem("support-hub-operator")).toBeNull();
  });
});

describe("websocket connection", () => {
  beforeEach(() => {
    sessionStorage.setItem(
      "support-hub-operator",
      JSON.stringify({ token: "dev-token", email: "op@corp.test", name: "Оператор" }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("connects to /ws with the dev token in the query string", async () => {
    const calls = stubNetwork();
    render(<App />);
    await screen.findAllByText(TICKET_ID);

    expect(FakeWebSocket.last).not.toBeNull();
    expect(FakeWebSocket.last?.url).toContain("/ws?token=dev-token");
    // The socket auth must reuse the same token the REST client sends.
    expect(calls.every((c) => String(c.url).startsWith("/api/v1/operator"))).toBe(
      true,
    );
  });
});
