import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TeamTicketViewer, { type TeamTicketViewerProps } from "./TeamTicketViewer";
import NotificationCenter from "./NotificationCenter";
import { NotificationStore, type Notification } from "./notification-model";
import { historyStatusName, type HistoryDetail, type HistoryMessagePage } from "./history-api";
import { useHistoryRead } from "./sharedHistoryDetails";
import { type Message } from "./workspace-model";
import { formatMoscow } from "./moscow-time";
import viewerStyles from "./TeamTicketViewer.css?raw";
import historyStyles from "./HistoryWorkspace.css?raw";

const ticketId = "11111111-1111-1111-1111-111111111111";
const otherId = "22222222-2222-2222-2222-222222222222";
const props: TeamTicketViewerProps = { token: "token", ticketId, conversationId: "conversation-one", refreshKey: 0 };
const fullReview = `${"Подробный отзыв без сокращений. ".repeat(200)}\nПоследняя строка отзыва`;
const detail: HistoryDetail = {
  ticket_id: ticketId, conversation_id: props.conversationId, user_id: "historical-user", user_name: "Исторический пользователь", user_login: "old.login", status: "CLOSED", priority: "NORMAL", assignee_id: "current", assignee_name: "Текущий назначенный", category_id: null, tags: [], created_at: "2026-11-10T10:00:00Z", updated_at: "2026-11-20T10:00:00Z", resolved_at: null, closed_at: null, user_rating: 4.9,
  rating: { score: 2, review: fullReview, target: "OPERATOR", created_at: "2026-11-20T10:00:00Z", reviewed_at: "2026-11-20T10:30:00Z", attributed_operator_id: "former" },
  completion: { event_id: "done", status: "CLOSED", completed_at: "2026-11-20T10:00:00Z", reason: "operator_closed", snapshot_source: "recorded", category_path: [{ category_id: "old", name: "Историческая категория" }], assignee: { operator_id: "former", display_name: "Исторический оператор", email: "former@test" } },
  interaction_rating: { author_id: "review-author", author_name: "Автор оценки пользователя", score: 3, comment: "Отдельный полный отзыв оператора\nВторая строка", created_at: "2026-11-20T11:00:00Z" },
};
const message = (sequence: number, extra: Partial<Message> = {}): Message => ({ message_id: `message-${sequence}`, sequence_no: sequence, author_type: "OPERATOR", author_name: "Первый автор", text: `Сообщение ${sequence}`, created_at: `2026-11-10T10:${String(sequence % 60).padStart(2, "0")}:00Z`, ...extra });
const page = (messages: Message[], before: number | null = null): HistoryMessagePage => ({ messages, message_page: { before_sequence: before, has_more: before !== null, limit: 100 } });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
type Call = { url: URL; init: RequestInit };
function network(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init };
    calls.push(call);
    const intercepted = override?.(call);
    if (intercepted !== undefined) return intercepted;
    if (call.url.pathname.endsWith("/messages")) return json(page([message(101)], 101));
    if (call.url.pathname.endsWith("/notes")) return json({ notes: [] });
    if (call.url.pathname.endsWith("/file")) return new Response("image", { headers: { "Content-Type": "image/png" } });
    if (call.url.pathname.endsWith("/ad-info")) return json({ available: true, full_name: "Профиль выбранного пользователя", groups: [] });
    if (/assignment-history|sla-history/.test(call.url.pathname)) return json({ events: [] });
    return json(detail);
  }));
  return calls;
}
const chat = () => screen.getByRole("tabpanel", { name: "Переписка" });
const metadataCalls = (calls: Call[]) => calls.filter(call => call.url.searchParams.get("include_messages") === "false");
const latestCalls = (calls: Call[]) => calls.filter(call => call.url.pathname.endsWith("/messages") && !call.url.searchParams.has("before_sequence"));
const selectTab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const metadataLoading = () => document.querySelector(".ttv-review-status [role='status'], .ttv-details > .hw-details > [role='status']");

beforeEach(() => { URL.createObjectURL = vi.fn(() => "blob:team-image"); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("message.received notification display", () => {
  it("hides stored message.received rows from the panel", () => {
    const item: Notification = { id: "notification-message", seq: "10", kind: "message.received", ticket_id: ticketId, conversation_id: props.conversationId, user_id: "private-user-id", actor_id: "private-actor-id", data: {}, created_at: detail.updated_at, read_at: null, resolved_at: null };
    const store = new NotificationStore("token");
    render(<NotificationCenter token="token" theme="dark" store={store} state={{ ...store.state, open: true, loaded: true, items: [item], snapshot: item.seq, count: 1 }} />);
    const dialog = screen.getByRole("dialog", { name: "Уведомления" });
    expect(dialog.querySelectorAll(".notification-row")).toHaveLength(0);
    expect(dialog.textContent).not.toMatch(/Новое сообщение пользователя|message\.received|private-user-id/);
    expect(screen.getByRole("tab", { name: "Непрочитанные" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "Очистить" })).toBeTruthy();
  });
});

describe("TeamTicketViewer", () => {
  it("refreshes canonical reviews, status and SLA without blocking messages, clearing content or inserting loading banners", async () => {
    const pending = deferred<Response>();
    let revision = 0;
    const updated: HistoryDetail = { ...detail, status: "OPEN", rating: { ...detail.rating!, score: 5, review: "Обновлённый канонический отзыв" }, interaction_rating: { ...detail.interaction_rating!, score: 4, comment: "Обновлённая оценка взаимодействия" }, sla_summary: { last_deadline: "2026-11-21T10:00:00Z", deadline_source: "recorded", recorded_met_events: 7, recorded_breach_events: 2, legacy_events: 0 } };
    const calls = network(({ url }) => {
      if (revision && url.searchParams.has("include_messages")) return pending.promise;
      if (revision && url.pathname.endsWith("/messages")) return json(page([message(101), message(102)], 101));
    });
    const view = render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    const reviews = chat().querySelector("details")!;
    const banner = chat().querySelector(".ttv-review-status")!;
    const messages = screen.getByLabelText("Сообщения истории");
    fireEvent.scroll(messages, { target: { scrollTop: 120 } });
    expect(banner.childElementCount).toBe(0);
    revision = 1;
    view.rerender(<TeamTicketViewer {...props} refreshKey={revision} openFromReview />);
    await screen.findByText("Сообщение 102");
    expect(chat().querySelector("details")).toBe(reviews);
    expect(reviews.textContent).toContain(fullReview);
    expect(banner.childElementCount).toBe(0);
    expect(metadataLoading()).toBeNull();
    expect(messages.scrollTop).toBe(120);
    selectTab("Детали");
    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).getByText("Статус").nextElementSibling?.textContent).toBe(historyStatusName.CLOSED);
    expect(metadataCalls(calls)).toHaveLength(2);
    expect(metadataLoading()).toBeNull();
    await act(async () => pending.resolve(json(updated)));
    expect(screen.getByRole("complementary")).toBe(sidebar);
    expect(within(sidebar).getByText("Статус").nextElementSibling?.textContent).toBe(historyStatusName.OPEN);
    expect(within(sidebar).getByText("Соблюдён").nextElementSibling?.textContent).toBe("7");
    expect(within(sidebar).getByText("Нарушен").nextElementSibling?.textContent).toBe("2");
    expect(within(sidebar).getByText("Последний записанный срок").nextElementSibling?.textContent).toBe(formatMoscow(updated.sla_summary!.last_deadline!));
    selectTab("Переписка");
    expect(reviews.open).toBe(true);
    expect(reviews.textContent).toContain(updated.rating!.review);
    expect(reviews.textContent).toContain(updated.interaction_rating!.comment);
    expect(reviews.textContent).not.toContain(fullReview);
    expect(banner.childElementCount).toBe(0);
    expect(metadataCalls(calls)).toHaveLength(2);
  });

  it("coalesces metadata invalidation bursts into one trailing request and rejects superseded responses", async () => {
    const old = deferred<Response>();
    const newest = deferred<Response>();
    let requests = 0;
    const calls = network(({ url }) => {
      if (!url.searchParams.has("include_messages")) return;
      requests += 1;
      if (requests === 2) return old.promise;
      if (requests === 3) return newest.promise;
    });
    const view = render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    view.rerender(<TeamTicketViewer {...props} refreshKey="first" openFromReview />);
    const inFlight = metadataCalls(calls).at(-1)!;
    for (let revision = 2; revision < 12; revision += 1) view.rerender(<TeamTicketViewer {...props} refreshKey={revision} openFromReview />);
    expect(metadataCalls(calls)).toHaveLength(2);
    expect(inFlight.init.signal?.aborted).toBe(false);
    selectTab("Детали");
    selectTab("Переписка");
    expect(metadataCalls(calls)).toHaveLength(2);
    await act(async () => old.resolve(json({ ...detail, rating: { ...detail.rating, review: "Устаревший ответ" } })));
    expect(chat().textContent).not.toContain("Устаревший ответ");
    expect(chat().textContent).toContain(fullReview);
    expect(metadataCalls(calls)).toHaveLength(3);
    await act(async () => newest.resolve(json({ ...detail, rating: { ...detail.rating, review: "Последняя ревизия" } })));
    expect(within(chat()).getByText("Последняя ревизия")).toBeTruthy();
    view.rerender(<TeamTicketViewer {...props} refreshKey={11} openFromReview />);
    expect(metadataCalls(calls)).toHaveLength(3);
    expect(metadataLoading()).toBeNull();
  });

  it("refreshes metadata while Details is selected, pauses when the viewer is hidden and reconciles on resume", async () => {
    let current = detail;
    const calls = network(({ url }) => url.searchParams.has("include_messages") ? json(current) : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    selectTab("Детали");
    const sidebar = screen.getByRole("complementary");
    fireEvent.scroll(sidebar, { target: { scrollTop: 210 } });
    current = { ...detail, status: "OPEN", rating: { ...detail.rating!, review: "Данные во вкладке деталей" } };
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    await within(sidebar).findByText("Данные во вкладке деталей");
    expect(latestCalls(calls)).toHaveLength(1);
    expect(metadataCalls(calls)).toHaveLength(2);
    view.rerender(<TeamTicketViewer {...props} refreshKey={2} active={false} />);
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} active={false} />);
    expect(metadataCalls(calls)).toHaveLength(2);
    current = { ...current, rating: { ...current.rating!, review: "После возвращения" } };
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    await within(sidebar).findByText("После возвращения");
    expect(screen.getByRole("complementary")).toBe(sidebar);
    expect(sidebar.scrollTop).toBe(210);
    expect(metadataCalls(calls)).toHaveLength(3);
    expect(latestCalls(calls)).toHaveLength(1);
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} active={false} />);
    current = { ...current, rating: { ...current.rating!, review: "Возврат без новой ревизии" } };
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    await within(sidebar).findByText("Возврат без новой ревизии");
    expect(metadataCalls(calls)).toHaveLength(4);
    selectTab("Переписка");
    expect(metadataCalls(calls)).toHaveLength(4);
  });

  it("retains readable metadata and a labelled background error throughout retries without a loading banner", async () => {
    const pending = deferred<Response>();
    let mode: "ready" | "fail" | "pending" = "ready";
    const calls = network(({ url }) => {
      if (!url.searchParams.has("include_messages")) return;
      if (mode === "fail") return json({ error: { message: "Metadata refresh unavailable" } }, 503);
      if (mode === "pending") return pending.promise;
    });
    const view = render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    mode = "fail";
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} openFromReview />);
    const alert = await within(chat()).findByRole("alert");
    expect(alert.textContent).toContain("Metadata refresh unavailable");
    expect(alert.textContent).toContain("Показаны ранее загруженные данные");
    expect(chat().textContent).toContain(fullReview);
    expect(screen.getByText("Сообщение 101")).toBeTruthy();
    mode = "pending";
    view.rerender(<TeamTicketViewer {...props} refreshKey={2} openFromReview />);
    expect(within(chat()).getByRole("alert")).toBe(alert);
    expect(metadataLoading()).toBeNull();
    selectTab("Детали");
    expect(screen.getByRole("alert").textContent).toContain("Показаны ранее загруженные данные");
    expect(screen.getByRole("complementary").textContent).toContain(fullReview);
    expect(metadataCalls(calls)).toHaveLength(3);
    await act(async () => pending.resolve(json({ ...detail, rating: { ...detail.rating, review: "Успешное обновление" } })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(metadataLoading()).toBeNull();
    expect(within(screen.getByRole("complementary")).getByText("Успешное обновление")).toBeTruthy();
    mode = "fail";
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} openFromReview />);
    await screen.findByRole("alert");
    mode = "ready";
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(metadataCalls(calls)).toHaveLength(5);
    expect(screen.getByRole("complementary").textContent).toContain(fullReview);
  });

  it("aborts hidden metadata requests and ignores their late results after resuming", async () => {
    const old = deferred<Response>();
    let requests = 0;
    const calls = network(({ url }) => {
      if (!url.searchParams.has("include_messages")) return;
      requests += 1;
      if (requests === 2) return old.promise;
      if (requests === 3) return json({ ...detail, rating: { ...detail.rating, review: "Актуально после паузы" } });
    });
    const view = render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} openFromReview />);
    const inFlight = metadataCalls(calls).at(-1)!;
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} openFromReview active={false} />);
    expect(inFlight.init.signal?.aborted).toBe(true);
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} openFromReview />);
    await within(chat()).findByText("Актуально после паузы");
    await act(async () => old.resolve(json({ ...detail, rating: { ...detail.rating, review: "Поздний ответ до паузы" } })));
    expect(chat().textContent).not.toContain("Поздний ответ до паузы");
    expect(chat().textContent).toContain("Актуально после паузы");
    expect(metadataCalls(calls)).toHaveLength(3);
  });

  it("supports roving tab focus, wrapping arrow keys and Home/End without extra metadata reads", async () => {
    const calls = network();
    render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    const chatTab = screen.getByRole("tab", { name: "Переписка" });
    const detailsTab = screen.getByRole("tab", { name: "Детали" });
    chatTab.focus();
    expect(chatTab.tabIndex).toBe(0);
    expect(detailsTab.tabIndex).toBe(-1);
    for (const [key, target] of [["ArrowRight", detailsTab], ["ArrowRight", chatTab], ["ArrowLeft", detailsTab], ["Home", chatTab], ["End", detailsTab]] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(target);
      expect(target.getAttribute("aria-selected")).toBe("true");
      expect(target.tabIndex).toBe(0);
      expect((target === chatTab ? detailsTab : chatTab).tabIndex).toBe(-1);
      expect(screen.getByRole("tabpanel").id).toBe(target.getAttribute("aria-controls"));
    }
    fireEvent.keyDown(detailsTab, { key: "Tab" });
    expect(detailsTab.getAttribute("aria-selected")).toBe("true");
    expect(metadataCalls(calls)).toHaveLength(1);
  });

  it("opens full canonical reviews in both directions with historical attribution, full IDs and Moscow dates", async () => {
    const calls = network();
    render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    const reviews = chat().querySelector("details")!;
    expect(reviews.open).toBe(true);
    expect(within(reviews).getByRole("region", { name: "Пользователь → поддержка" }).textContent).toContain(fullReview);
    expect(reviews.textContent).toContain(detail.interaction_rating!.comment);
    expect(reviews.textContent).toContain("Получатель: Исторический оператор");
    expect(reviews.textContent).toContain("Автор: Исторический пользователь");
    expect(reviews.textContent).toContain("Автор: Автор оценки пользователя");
    expect(reviews.textContent).toContain("Получатель: Исторический пользователь");
    expect(reviews.textContent).not.toContain("Текущий назначенный");
    expect(reviews.textContent).not.toMatch(/4[.,]9/);
    expect(reviews.textContent).toContain(formatMoscow(detail.rating!.reviewed_at!));
    expect(chat().textContent).toContain(formatMoscow(message(101).created_at));
    expect(metadataCalls(calls)).toHaveLength(1);
    expect(metadataCalls(calls)[0].url.pathname).toBe(`/api/v1/operator/tickets/${ticketId}`);
    for (const id of document.querySelectorAll(".ticket-id-value")) expect(id.textContent).toBe(ticketId);
    expect(viewerStyles).toContain("white-space: pre-wrap");
    expect(viewerStyles).toContain("max-height: min(220px, 26dvh)");
    expect(calls.every(call => (call.init.method || "GET") === "GET")).toBe(true);
    expect(calls.every(call => new Headers(call.init.headers).get("Authorization") === "Bearer token")).toBe(true);
    expect(calls.some(call => /queue|sync|team|\/history\/tickets/.test(call.url.pathname))).toBe(false);
  });

  it("coalesces pending metadata across sibling tabs and preserves the message DOM, pages and scroll", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.searchParams.has("include_messages") ? pending.promise : url.searchParams.has("before_sequence") ? json(page([message(1)])) : undefined);
    render(<TeamTicketViewer {...props} />);
    const existing = await screen.findByText("Сообщение 101");
    fireEvent.click(screen.getByText("Загрузить более ранние сообщения"));
    await screen.findByText("Сообщение 1");
    const messages = screen.getByLabelText("Сообщения истории");
    fireEvent.scroll(messages, { target: { scrollTop: 157 } });
    selectTab("Детали");
    expect(screen.queryByRole("tabpanel", { name: "Переписка" })).toBeNull();
    await act(async () => pending.resolve(json(detail)));
    await screen.findByText("Историческая категория");
    expect(metadataCalls(calls)).toHaveLength(1);
    expect(document.querySelector("textarea")).toBeNull();
    selectTab("Переписка");
    await waitFor(() => expect(latestCalls(calls)).toHaveLength(2));
    expect(screen.getByLabelText("Сообщения истории")).toBe(messages);
    expect(screen.getByText("Сообщение 101")).toBe(existing);
    expect(screen.getByText("Сообщение 1")).toBeTruthy();
    expect(messages.scrollTop).toBe(157);
    expect(screen.queryByText("Загрузить более ранние сообщения")).toBeNull();
    expect(metadataCalls(calls)).toHaveLength(1);
  });

  it("keeps metadata errors independent from readable messages and retries the shared request", async () => {
    let fail = true;
    const calls = network(({ url }) => url.searchParams.has("include_messages") && fail ? json({ error: { message: "Metadata unavailable" } }, 503) : undefined);
    render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    expect(within(chat()).getByRole("alert").textContent).toContain("Metadata unavailable");
    selectTab("Детали");
    expect(screen.getByRole("alert").textContent).toContain("Metadata unavailable");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await screen.findByText("Историческая категория");
    expect(metadataCalls(calls)).toHaveLength(2);
    selectTab("Переписка");
    expect(chat().textContent).toContain(fullReview);
    expect(screen.getByText("Сообщение 101")).toBeTruthy();
  });

  it.each(["AI", "OPERATOR"])("shows absent review text explicitly and never guesses the current assignee (%s)", async target => {
    network(({ url }) => url.searchParams.has("include_messages") ? json({ ...detail, rating: { ...detail.rating, target, review: null, attributed_operator_id: target === "AI" ? "former" : "unknown-former" }, interaction_rating: { ...detail.interaction_rating, author_name: null, comment: " " } }) : undefined);
    render(<TeamTicketViewer {...props} openFromReview />);
    await screen.findByText("Сообщение 101");
    expect(within(chat()).getAllByText("Без текста отзыва")).toHaveLength(2);
    expect(chat().textContent).toContain(`Получатель: ${target === "AI" ? "ИИ" : "unknown-former"}`);
    expect(chat().textContent).not.toContain("Текущий назначенный");
    expect(chat().textContent).toContain("review-author");
  });

  it("uses the selected historical user for the shared full-information dialog and loads events only on demand", async () => {
    const calls = network();
    render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    selectTab("Детали");
    fireEvent.click(screen.getByText("Полная информация"));
    await screen.findByRole("heading", { name: "Профиль выбранного пользователя" });
    expect(calls.filter(call => call.url.pathname.endsWith("/ad-info")).map(call => call.url.pathname)).toEqual(["/api/v1/operator/users/historical-user/ad-info"]);
    expect(calls.some(call => /assignment-history|sla-history/.test(call.url.pathname))).toBe(false);
    fireEvent.click(screen.getByLabelText("Закрыть информацию пользователя"));
    const events = screen.getByText("Перемещения, статусы и SLA").closest("details")!;
    events.open = true;
    fireEvent(events, new Event("toggle"));
    await waitFor(() => expect(calls.filter(call => /assignment-history|sla-history/.test(call.url.pathname))).toHaveLength(2));
    expect(metadataCalls(calls)).toHaveLength(1);
  });

  it("refreshes latest messages without losing older pages, keys or reading anchors and follows only near bottom", async () => {
    let latest = page([message(101)], 101);
    const calls = network(({ url }) => url.pathname.endsWith("/messages") ? json(url.searchParams.has("before_sequence") ? page([message(1)]) : latest) : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    const existing = screen.getByText("Сообщение 101").closest("article");
    const messages = screen.getByLabelText("Сообщения истории");
    let height = 1000;
    Object.defineProperties(messages, { clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, get: () => height } });
    fireEvent.scroll(messages, { target: { scrollTop: 123 } });
    fireEvent.click(screen.getByText("Загрузить более ранние сообщения"));
    await screen.findByText("Сообщение 1");
    latest = page([message(101, { author_name: "Уточнённый автор", text: "Изменённое сообщение" }), message(102)], 101);
    height = 1100;
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    expect(screen.queryByText("Загрузка переписки…")).toBeNull();
    await screen.findByText("Сообщение 102");
    expect(screen.getByText("Изменённое сообщение").closest("article")).toBe(existing);
    expect(within(existing!).getByText("Уточнённый автор")).toBeTruthy();
    expect(messages.scrollTop).toBe(123);
    expect(screen.getByText("Сообщение 1")).toBeTruthy();
    expect(messages.querySelectorAll("article")).toHaveLength(3);
    expect(screen.queryByText("Загрузить более ранние сообщения")).toBeNull();
    fireEvent.scroll(messages, { target: { scrollTop: 790 } });
    latest = page([...latest.messages, message(103)], 101);
    view.rerender(<TeamTicketViewer {...props} refreshKey={2} />);
    await screen.findByText("Сообщение 103");
    expect(messages.scrollTop).toBe(height);
    expect(latestCalls(calls)).toHaveLength(3);
  });

  it("coalesces invalidations while a latest page is in flight without restarting it on renders", async () => {
    const pending = deferred<Response>();
    let hold = false;
    const calls = network(({ url }) => url.pathname.endsWith("/messages") && hold ? pending.promise : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    hold = true;
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    const inflight = latestCalls(calls).at(-1)!;
    view.rerender(<TeamTicketViewer {...props} refreshKey={2} />);
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    expect(latestCalls(calls)).toHaveLength(2);
    expect(inflight.init.signal?.aborted).toBe(false);
    hold = false;
    await act(async () => pending.resolve(json(page([message(101), message(102)]))));
    await waitFor(() => expect(latestCalls(calls)).toHaveLength(3));
    expect(screen.getByText("Сообщение 102")).toBeTruthy();
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    expect(latestCalls(calls)).toHaveLength(3);
  });

  it("pauses hidden messages and reconciles on return even without a new refresh key", async () => {
    let latest = page([message(101)], 101);
    const calls = network(({ url }) => url.pathname.endsWith("/messages") ? json(latest) : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    selectTab("Детали");
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    view.rerender(<TeamTicketViewer {...props} refreshKey={2} />);
    expect(latestCalls(calls)).toHaveLength(1);
    latest = page([message(101), message(102)], 101);
    selectTab("Переписка");
    await screen.findByText("Сообщение 102");
    selectTab("Детали");
    latest = page([message(101), message(102), message(103)], 101);
    selectTab("Переписка");
    await screen.findByText("Сообщение 103");
    expect(latestCalls(calls)).toHaveLength(3);
    view.rerender(<TeamTicketViewer {...props} active={false} refreshKey={3} />);
    expect(screen.queryByRole("region", { name: "Обращение команды" })).toBeNull();
    expect(latestCalls(calls)).toHaveLength(3);
    view.rerender(<TeamTicketViewer {...props} refreshKey={3} />);
    await waitFor(() => expect(latestCalls(calls)).toHaveLength(4));
  });

  it("closes image previews while hidden and does not refetch stable attachment IDs on fresh DTO objects", async () => {
    const image = { id: "image", file_name: "screen.png", mime_type: "image/png", size_bytes: 3 };
    const calls = network(({ url }) => url.pathname.endsWith("/messages") ? json(page([message(101, { attachments: [image] })])) : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Открыть screen.png" }));
    expect(screen.getByRole("dialog", { name: "screen.png" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Детали" })).toBeNull();
    view.rerender(<TeamTicketViewer {...props} active={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(<TeamTicketViewer {...props} />);
    selectTab("Детали");
    selectTab("Переписка");
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    await act(async () => {});
    expect(calls.filter(call => call.url.pathname.endsWith("/file"))).toHaveLength(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Открыть screen.png" }));
    const style = document.createElement("style");
    style.textContent = historyStyles;
    document.head.append(style);
    try {
      const close = screen.getByRole("button", { name: "Закрыть изображение" });
      expect(getComputedStyle(close).color).toBe("rgb(255, 255, 255)");
      expect(getComputedStyle(close).backgroundColor).toBe("rgb(36, 43, 56)");
      fireEvent.keyDown(close, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally { style.remove(); }
  });

  it("preserves the visible read anchor when an image above it changes size", async () => {
    const observers: { fire: () => void }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      observe = vi.fn(); disconnect = vi.fn();
      constructor(callback: ResizeObserverCallback) { observers.push({ fire: () => callback([], this as unknown as ResizeObserver) }); }
    });
    network();
    render(<TeamTicketViewer {...props} />);
    const article = (await screen.findByText("Сообщение 101")).closest("article")!;
    await waitFor(() => expect(observers.length).toBeGreaterThan(0));
    const messages = screen.getByLabelText("Сообщения истории");
    let imageGrowth = 0;
    vi.spyOn(messages, "getBoundingClientRect").mockImplementation(() => ({ top: 0, bottom: 300, height: 300 } as DOMRect));
    vi.spyOn(article, "getBoundingClientRect").mockImplementation(() => ({ top: 140 + imageGrowth - messages.scrollTop, bottom: 300 + imageGrowth - messages.scrollTop } as DOMRect));
    Object.defineProperties(messages, { clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, get: () => 1000 + imageGrowth } });
    fireEvent.scroll(messages, { target: { scrollTop: 123 } });
    imageGrowth = 90;
    act(() => observers.at(-1)!.fire());
    expect(messages.scrollTop).toBe(213);
    expect(article.getBoundingClientRect().top).toBe(17);
  });

  it("resets ticket and auth sessions, aborts older GETs and never restores old messages or metadata", async () => {
    const pending = deferred<Response>();
    let hold = false;
    const calls = network(({ url }) => {
      if (hold && (url.pathname.includes(ticketId) || url.pathname.includes(props.conversationId))) return pending.promise;
      if (url.pathname.includes(otherId) && url.pathname.endsWith("/messages")) return json(page([message(201, { text: "Другая переписка" })]));
      if (url.pathname.endsWith(otherId)) return json({ ...detail, ticket_id: otherId, user_name: "Другой пользователь" });
    });
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    hold = true;
    fireEvent.click(screen.getByText("Загрузить более ранние сообщения"));
    view.rerender(<TeamTicketViewer {...props} ticketId={otherId} conversationId="other-conversation" />);
    await screen.findByText("Другая переписка");
    expect(calls.find(call => call.url.searchParams.has("before_sequence"))!.init.signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json(page([message(1)]))));
    expect(screen.queryByText("Сообщение 1")).toBeNull();
    expect(screen.queryByText("Сообщение 101")).toBeNull();
    selectTab("Детали");
    expect(screen.getByRole("complementary").textContent).toContain("Другой пользователь");
    view.rerender(<TeamTicketViewer {...props} token="" active={false} />);
    expect(screen.queryByText("Другая переписка")).toBeNull();
    const count = calls.length;
    await act(async () => {});
    expect(calls).toHaveLength(count);
    hold = false;
    view.rerender(<TeamTicketViewer {...props} token="new-auth" />);
    await screen.findByText("Сообщение 101");
    expect(screen.getByRole("tab", { name: "Переписка" }).getAttribute("aria-selected")).toBe("true");
    expect(calls.slice(count).every(call => new Headers(call.init.headers).get("Authorization") === "Bearer new-auth")).toBe(true);
  });

  it("stays idle while initially hidden or unauthenticated and has no cross-viewer auth cache", async () => {
    const calls = network();
    const view = render(<TeamTicketViewer {...props} active={false} />);
    expect(calls).toHaveLength(0);
    view.rerender(<TeamTicketViewer {...props} token="" />);
    expect(calls).toHaveLength(0);
    view.rerender(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    render(<TeamTicketViewer {...props} token="second-auth" />);
    await waitFor(() => expect(metadataCalls(calls)).toHaveLength(2));
    expect(metadataCalls(calls).map(call => new Headers(call.init.headers).get("Authorization"))).toEqual(["Bearer token", "Bearer second-auth"]);
  });

  it("retries a failed latest refresh without discarding history or mistakenly loading an older page", async () => {
    let fail = false;
    const calls = network(({ url }) => url.pathname.endsWith("/messages") && fail ? json({ error: { message: "Refresh failed" } }, 503) : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    await screen.findByText("Сообщение 101");
    const existing = screen.getByText("Сообщение 101");
    fail = true;
    view.rerender(<TeamTicketViewer {...props} refreshKey={1} />);
    await screen.findByText("Refresh failed");
    expect(screen.getByText("Сообщение 101")).toBe(existing);
    fail = false;
    fireEvent.click(screen.getByText("Повторить переписку"));
    await waitFor(() => expect(screen.queryByText("Refresh failed")).toBeNull());
    expect(latestCalls(calls)).toHaveLength(3);
    expect(calls.some(call => call.url.searchParams.has("before_sequence"))).toBe(false);
    expect(screen.getByText("Сообщение 101")).toBe(existing);
  });

  it("invalidates a previous conversation even when its ticket ID did not change", async () => {
    const pending = deferred<Response>();
    let hold = true;
    const calls = network(({ url }) => hold && (url.pathname.endsWith("/messages") || url.pathname.endsWith("/notes")) ? pending.promise : undefined);
    const view = render(<TeamTicketViewer {...props} />);
    hold = false;
    view.rerender(<TeamTicketViewer {...props} conversationId="new-conversation" />);
    await screen.findByText("Сообщение 101");
    await act(async () => pending.resolve(json({ messages: [message(1)], message_page: { has_more: false }, notes: [{ note_id: "old", body: "Старая заметка", created_at: detail.created_at }] })));
    expect(screen.queryByText("Сообщение 1")).toBeNull();
    expect(screen.queryByText("Старая заметка")).toBeNull();
    expect(calls.find(call => call.url.pathname.endsWith(`/conversations/${props.conversationId}/notes`))!.init.signal?.aborted).toBe(true);
    expect(calls.some(call => call.url.pathname.endsWith("/conversations/new-conversation/notes"))).toBe(true);
  });

  it("ignores late metadata, notes and messages from a previous auth even when transport ignores abort", async () => {
    const pending = deferred<Response>();
    const calls = network(({ init }) => new Headers(init.headers).get("Authorization") === "Bearer old-auth" ? pending.promise : undefined);
    const view = render(<TeamTicketViewer {...props} token="old-auth" />);
    view.rerender(<TeamTicketViewer {...props} token="expired" active={false} />);
    expect(calls.every(call => call.init.signal?.aborted)).toBe(true);
    const count = calls.length;
    await act(async () => pending.resolve(json({ ...detail, user_name: "НЕВЕРНЫЙ ПОЛЬЗОВАТЕЛЬ", messages: [message(1)], message_page: { has_more: false }, notes: [{ note_id: "old", body: "Старая заметка", created_at: detail.created_at }] })));
    expect(screen.queryByText(/НЕВЕРНЫЙ ПОЛЬЗОВАТЕЛЬ|Сообщение 1|Старая заметка/)).toBeNull();
    expect(calls).toHaveLength(count);
  });
});

describe("shared history reads", () => {
  it("keeps default history reads static across rerenders and resume while explicit retries still work", async () => {
    const calls = network();
    const path = `/tickets/${ticketId}?include_messages=false`;
    const view = renderHook(({ active }) => useHistoryRead<HistoryDetail>("token", path, active), { initialProps: { active: true } });
    await waitFor(() => expect(view.result.current.data?.ticket_id).toBe(ticketId));
    view.rerender({ active: true });
    view.rerender({ active: false });
    view.rerender({ active: true });
    await act(async () => {});
    expect(metadataCalls(calls)).toHaveLength(1);
    act(() => view.result.current.retry());
    expect(view.result.current.data?.ticket_id).toBe(ticketId);
    expect(view.result.current.loading).toBe(false);
    await waitFor(() => expect(metadataCalls(calls)).toHaveLength(2));
    await act(async () => {});
    view.rerender({ active: false });
    view.rerender({ active: true });
    expect(metadataCalls(calls)).toHaveLength(2);
  });

  it("does not mistake an old static completion for cached data after returning from a pending different ticket", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.pathname.endsWith(otherId) ? pending.promise : undefined);
    const view = renderHook(({ id }) => useHistoryRead<HistoryDetail>("token", `/tickets/${id}?include_messages=false`, true), { initialProps: { id: ticketId } });
    await waitFor(() => expect(view.result.current.data?.ticket_id).toBe(ticketId));
    view.rerender({ id: otherId });
    expect(view.result.current.data).toBeNull();
    view.rerender({ id: ticketId });
    await waitFor(() => expect(view.result.current.data?.ticket_id).toBe(ticketId));
    expect(metadataCalls(calls)).toHaveLength(3);
    await act(async () => pending.resolve(json({ ...detail, ticket_id: otherId })));
    expect(view.result.current.data?.ticket_id).toBe(ticketId);
  });

  it.each(["token", "path"] as const)("isolates metadata by %s and rejects old background responses even without a remount", async field => {
    const old = deferred<Response>();
    const replacement = deferred<Response>();
    let hold = false;
    const originalPath = `/tickets/${ticketId}?include_messages=false`;
    const calls = network(({ url, init }) => {
      const original = url.pathname.endsWith(ticketId) && new Headers(init.headers).get("Authorization") === "Bearer original";
      if (original && hold) return old.promise;
      if (!original) return replacement.promise;
    });
    const view = renderHook(({ token, path, revision }) => useHistoryRead<HistoryDetail>(token, path, true, revision), { initialProps: { token: "original", path: originalPath, revision: 0 } });
    await waitFor(() => expect(view.result.current.data?.ticket_id).toBe(ticketId));
    hold = true;
    view.rerender({ token: "original", path: originalPath, revision: 1 });
    const inFlight = metadataCalls(calls).at(-1)!;
    const next = { token: field === "token" ? "new-auth" : "original", path: field === "path" ? `/tickets/${otherId}?include_messages=false` : originalPath, revision: 1 };
    view.rerender(next);
    expect(view.result.current.data).toBeNull();
    expect(inFlight.init.signal?.aborted).toBe(true);
    await act(async () => replacement.resolve(json({ ...detail, ticket_id: otherId, user_name: "Новая сессия" })));
    expect(view.result.current.data?.user_name).toBe("Новая сессия");
    await act(async () => old.resolve(json({ ...detail, user_name: "Старая сессия" })));
    expect(view.result.current.data?.user_name).toBe("Новая сессия");
    expect(metadataCalls(calls)).toHaveLength(3);
  });
});
