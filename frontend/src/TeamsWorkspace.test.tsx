import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TeamsWorkspace from "./TeamsWorkspace";
import teamStyles from "./TeamsWorkspace.css?raw";
import { teamOverviewPath, teamReviewsPath, teamStatsPath, type TeamChat, type TeamOperator, type TeamOverview, type TeamPage, type TeamPeriod } from "./team-api";

const operator: TeamOperator = { operator_id: "op-1", display_name: "Анна", email: "anna@test", role: "OPERATOR", presence_status: "ACTIVE", presence_since: "2026-11-27T08:00:00Z", open_tickets: 21, max_active_tickets: 25, avg_rating: 4.5, ratings_count: 6 };
const other = { ...operator, operator_id: "op-2", display_name: "Борис", email: "boris@test", presence_status: "BREAK" as const, open_tickets: 1 };
const chat = (id: string): TeamChat => ({ ticket_id: id, conversation_id: `conversation-${id}`, user_id: `user-${id}`, user_name: `Клиент ${id}`, user_login: null, status: "OPEN", priority: "NORMAL", tags: ["Доступ"], created_at: "2026-11-27T08:00:00Z", updated_at: "2026-11-27T09:00:00Z", last_activity_at: "2026-11-27T09:00:00Z", sla_deadline: null, sla_breached_at: null });
const page = <T,>(items: T[], total = items.length, limit = 25, offset = 0): TeamPage<T> => ({ items, total, limit, offset, has_more: offset + items.length < total });
const row = (person: TeamOperator, tickets = [chat(person.operator_id === "op-1" ? "aaaaaaaa" : "bbbbbbbb")], total = tickets.length): TeamOverview => ({ operator: person, tickets: page(tickets, total, 20) });
const info = { period: "all", from: null, to: null, timezone: "UTC+3" };
const stats = { operator_id: "op-1", period: info, chats: 17, avg_rating: 4.25, ratings_count: 6, reviews_count: 2, sla_breached: 3, presence_seconds: { ACTIVE: 3660, LUNCH: 600, BREAK: 60, OFFLINE: 120 } };
const fullReview = "Полный отзыв без обрезки. ".repeat(120) + "КОНЕЦ ОТЗЫВА";
const review = { rating_id: "rating-1", ...chat("cccccccc"), score: 2, review: fullReview, target: "OPERATOR", reviewed_at: "2026-11-27T10:00:00Z" };
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function network(override?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const custom = override?.(url, init);
    if (custom !== undefined) return custom;
    if (url.pathname.endsWith("/team/overview")) {
      const id = url.searchParams.get("operator_id");
      return response(page([row(operator), row(other)].filter(item => !id || item.operator.operator_id === id)));
    }
    if (url.pathname.endsWith("/stats")) return response(stats);
    if (url.pathname.endsWith("/reviews")) return response({ ...page([review, { ...review, rating_id: "rating-2", review: null }], 2, 20), operator_id: "op-1", period: info });
    if (url.pathname.endsWith("/messages")) return response({ messages: [{ message_id: "message-1", sequence_no: 1, author_type: "USER", text: `История ${url.pathname.split("/").at(-2)}`, created_at: chat("a").created_at }], message_page: { limit: 100, before_sequence: null, has_more: false } });
    if (url.pathname.endsWith("/notes")) return response({ notes: [] });
    if (/\/tickets\/[^/]+$/.test(url.pathname) && url.searchParams.get("include_messages") === "false") {
      const selected = chat(url.pathname.split("/").at(-1)!);
      return response({ ...selected, assignee_id: "op-1", category_id: null, closed_at: null, resolved_at: null, rating: selected.ticket_id === review.ticket_id ? { score: review.score, review: `${fullReview} КАНОНИЧЕСКИЙ`, target: review.target, reviewed_at: review.reviewed_at, created_at: selected.created_at, attributed_operator_id: "op-1" } : null });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const openProfile = async () => { fireEvent.click(await screen.findByRole("button", { name: "Открыть профиль Анна" })); return screen.getByRole("region", { name: "Профиль оператора" }); };
const submitSearch = (value: string) => { fireEvent.change(screen.getByLabelText("Поиск оператора по имени или email"), { target: { value } }); fireEvent.click(screen.getByRole("button", { name: "Найти оператора" })); };
beforeEach(() => { Object.defineProperty(document, "hidden", { configurable: true, value: false }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Teams API contract", () => {
  it("uses exact independent overview and period pagination contracts", () => {
    expect(teamOverviewPath()).toBe("/team/overview?limit=25&offset=0&include_offline=false&tickets_limit=20&tickets_offset=0");
    const target = teamOverviewPath({ operatorId: "op-1", search: "someone else", ticketsOffset: 20 });
    expect(target).toContain("include_offline=true");
    expect(target).toContain("operator_id=op-1");
    expect(target).toContain("tickets_offset=20");
    expect(target).not.toContain("search");
    const period: TeamPeriod = { period: "day", date: "2026-11-25", month: "2026-10" };
    expect(teamStatsPath("op-1", period)).toBe("/team/op-1/stats?period=day&date=2026-11-25");
    expect(teamReviewsPath("op-1", { ...period, period: "month" }, 20, true)).toBe("/team/op-1/reviews?period=month&month=2026-10&limit=20&offset=20&max_score=3");
  });
});

describe("Teams workspace", () => {
  it.each([1, 5])("uses bounded, stable card columns for %i chats without nested controls", async count => {
    const ids = Array.from({ length: count }, (_, index) => `abcdefab-1234-4321-8765-abcdefabcde${index}`);
    network(url => url.pathname.endsWith("/overview") ? response(page([row(operator, ids.map(chat))])) : undefined);
    const view = render(<TeamsWorkspace token="token" />);
    await screen.findByRole("button", { name: new RegExp(ids[0]) });
    expect(view.container.querySelectorAll(".tw-chat-grid > .tw-chat")).toHaveLength(count);
    expect(teamStyles).toContain("repeat(auto-fill, minmax(min(220px, 100%), 1fr))");
    expect(teamStyles).toMatch(/\.tw \.tw-chat \{[^}]*max-width: 300px;[^}]*min-height: 180px;/);
    expect(teamStyles).toMatch(/\.tw-read-status \{[^}]*height: 36px;/);
    expect(teamStyles).not.toMatch(/animation:|transition:/);
    for (const id of ids) {
      const card = screen.getByRole("button", { name: new RegExp(id) });
      expect(card.querySelector("button, a")).toBeNull();
      expect(card.textContent).toContain(id);
    }
  });
  it.each([".tw-avatar", ".tw-email", ".tw-presence", ".rating-badge", null])("opens the entire identity once from %s and restores keyboard focus", async selector => {
    const fetchMock = network();
    render(<TeamsWorkspace token="token" />);
    const identity = await screen.findByRole("button", { name: "Открыть профиль Анна" });
    expect(identity.className).toBe("tw-identity");
    expect(identity.querySelector("button, a, input, [tabindex]")).toBeNull();
    identity.focus();
    fireEvent.click(selector ? identity.querySelector(selector)! : identity);
    const profile = screen.getByRole("region", { name: "Профиль оператора" });
    await within(profile).findByRole("heading", { name: "Анна" });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("operator_id=op-1"))).toHaveLength(1);
    expect(within(profile).queryByRole("button", { name: "Открыть профиль Анна" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Назад к обзору" }));
    expect(document.activeElement).toBe(identity);
    fireEvent.click(screen.getByRole("button", { name: /Клиент aaaaaaaa/ }));
    await screen.findByText("История aaaaaaaa");
    expect(screen.queryByRole("region", { name: "Профиль оператора" })).toBeNull();
  });

  it("keeps polling status and errors in the fixed heading slot without removing or fading cards", async () => {
    const delayed = deferred<Response>();
    let hold = false;
    network(url => hold && url.pathname.endsWith("/overview") ? delayed.promise : undefined);
    vi.useFakeTimers();
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<TeamsWorkspace token="token" />); });
    const card = screen.getByRole("button", { name: /Клиент aaaaaaaa/ });
    const rows = view.container.querySelector(".tw-rows")!;
    const heading = view.container.querySelector(".tw-results-heading")!;
    const slot = heading.querySelector(".tw-read-status");
    card.focus();
    hold = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByText("Обновление…").closest(".tw-results-heading")).toBe(heading);
    expect(heading.querySelector(".tw-read-status")).toBe(slot);
    expect(rows.querySelector(".tw-status, .tw-error")).toBeNull();
    expect(screen.getByRole("button", { name: /Клиент aaaaaaaa/ })).toBe(card);
    expect(document.activeElement).toBe(card);
    await act(async () => { delayed.resolve(new Response(JSON.stringify({ detail: "Ошибка обновления" }), { status: 503 })); });
    expect(screen.getByRole("alert").closest(".tw-results-heading")).toBe(heading);
    expect(screen.getByRole("button", { name: /Клиент aaaaaaaa/ })).toBe(card);
    hold = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Повторить" })); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /Клиент aaaaaaaa/ })).toBe(card);
  });

  it("anchors surviving visible items when rows are inserted, removed or asynchronously resized above them", async () => {
    let resized = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    let people = [operator, other];
    network(url => url.pathname.endsWith("/overview") ? response(page(people.map(person => row(person)))) : undefined);
    const view = render(<TeamsWorkspace token="token" />);
    await screen.findByRole("button", { name: "Открыть профиль Борис" });
    const list = view.container.querySelector<HTMLDivElement>(".tw-rows")!;
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    let height = 200;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 500, width: 500, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === list) return rect(0, 400);
      const article = this.closest(".tw-operator-row");
      const index = Array.from(list.children).indexOf(article!);
      return rect(index * height - list.scrollTop, height);
    });
    fireEvent.scroll(list, { target: { scrollTop: 220 } });
    const identity = screen.getByRole("button", { name: "Открыть профиль Борис" });
    expect(identity.getBoundingClientRect().top).toBe(-20);
    people = [{ ...operator, operator_id: "new", display_name: "Новый" }, ...people];
    view.rerender(<TeamsWorkspace token="token" refreshKey={1} />);
    await screen.findByRole("button", { name: "Открыть профиль Новый" });
    expect(list.scrollTop).toBe(420);
    expect(identity.getBoundingClientRect().top).toBe(-20);
    people = people.slice(1);
    view.rerender(<TeamsWorkspace token="token" refreshKey={2} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Открыть профиль Новый" })).toBeNull());
    expect(list.scrollTop).toBe(220);
    height = 300;
    act(() => resized());
    expect(list.scrollTop).toBe(320);
    expect(identity.getBoundingClientRect().top).toBe(-20);
  });

  it("anchors a visible chat inside a tall operator row and falls back when that chat disappears", async () => {
    let chats = Array.from({ length: 8 }, (_, index) => chat(`card-${index}`));
    network(url => url.pathname.endsWith("/overview") ? response(page([row(operator, chats)])) : undefined);
    const view = render(<TeamsWorkspace token="token" />);
    await screen.findByRole("button", { name: /Клиент card-0/ });
    const list = view.container.querySelector<HTMLDivElement>(".tw-rows")!;
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const index = Array.from(list.querySelectorAll(".tw-chat")).indexOf(this);
      const height = this === list ? 400 : this.matches(".tw-identity") ? chats.length / 2 * 200 : 200;
      const top = this === list ? 0 : (index >= 0 ? Math.floor(index / 2) * 200 : 0) - list.scrollTop;
      return { top, bottom: top + height, height, left: 0, right: 500, width: 500, x: 0, y: top, toJSON: () => ({}) };
    });
    fireEvent.scroll(list, { target: { scrollTop: 220 } });
    const anchor = screen.getByRole("button", { name: /Клиент card-2/ });
    chats = [chat("new-1"), chat("new-2"), ...chats];
    view.rerender(<TeamsWorkspace token="token" refreshKey={1} />);
    await screen.findByRole("button", { name: /Клиент new-1/ });
    expect(list.scrollTop).toBe(420);
    expect(anchor.getBoundingClientRect().top).toBe(-20);
    const fallback = screen.getByRole("button", { name: /Клиент card-3/ });
    chats = chats.filter(item => !["card-2", "new-1", "new-2"].includes(item.ticket_id));
    view.rerender(<TeamsWorkspace token="token" refreshKey={2} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Клиент card-2/ })).toBeNull());
    expect(fallback.getBoundingClientRect().top).toBe(-20);
    expect(list.scrollTop).toBe(220);
  });

  it("preserves full UUIDs and defaults day/month to the Moscow calendar", async () => {
    const id = "abcdefab-1234-4321-8765-abcdefabcdef";
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-12-31T22:30:00Z").getTime());
    const fetchMock = network(url => url.pathname.endsWith("/overview") ? response(page([row(operator, [chat(id)])])) : undefined);
    render(<TeamsWorkspace token="token" />);
    const card = await screen.findByRole("button", { name: new RegExp(`#${id}`) });
    expect(within(card).getByText(id)).toBeTruthy();
    expect(card.textContent).toContain("12:00");
    expect(card.querySelector("button")).toBeNull();
    await openProfile();
    fireEvent.click(screen.getByRole("tab", { name: "Статистика" }));
    await screen.findByText("17");
    fireEvent.change(screen.getByLabelText("Период"), { target: { value: "day" } });
    expect(screen.getByLabelText<HTMLInputElement>("Дата").value).toBe("2027-01-01");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("period=day&date=2027-01-01"))).toBe(true));
    fireEvent.change(screen.getByLabelText("Период"), { target: { value: "month" } });
    expect(screen.getByLabelText<HTMLInputElement>("Месяц").value).toBe("2027-01");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("period=month&month=2027-01"))).toBe(true));
  });
  it("shows several operators and their tickets immediately, without profile clicks or queue limits", async () => {
    const fetchMock = network();
    render(<TeamsWorkspace token="token" />);
    expect(await screen.findByRole("button", { name: /Клиент aaaaaaaa/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Клиент bbbbbbbb/ })).toBeTruthy();
    expect(screen.getByText("Всего: 2")).toBeTruthy();
    expect(screen.getByText("Операторы онлайн")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Профиль оператора" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer token" });
    expect(fetchMock.mock.calls.some(([url]) => /limit=(200|50)/.test(String(url)))).toBe(false);
  });

  it("loads operator pages and additional per-operator chat pages with server totals", async () => {
    const fetchMock = network(url => {
      if (!url.pathname.endsWith("/overview")) return;
      if (url.searchParams.get("offset") === "25") return response(page([row(other)], 26, 25, 25));
      if (url.searchParams.get("operator_id")) return response(page([{ operator, tickets: page([chat("tail-chat")], 21, 20, 20) }]));
      return response(page([row(operator, Array.from({ length: 20 }, (_, i) => chat(`chat-${i}`)), 21)], 26));
    });
    render(<TeamsWorkspace token="token" />);
    await screen.findByText("Показано 20 из 21");
    expect(screen.getByText("Всего: 26")).toBeTruthy();
    submitSearch("Анна");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("search="))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Ещё чаты · Анна" }));
    await screen.findByText("Показано 21 из 21");
    expect(screen.getByRole("button", { name: /Клиент chat-0#/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Клиент tail-chat/ })).toBeTruthy();
    const more = fetchMock.mock.calls.map(([url]) => String(url)).find(url => url.includes("tickets_offset=20"))!;
    expect(more).toContain("include_offline=true");
    expect(more).not.toContain("search=");
    expect(screen.queryByRole("button", { name: "Ещё чаты · Анна" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Следующие операторы" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Страницы операторов" })).toBeNull();
    const list = document.querySelector<HTMLDivElement>(".tw-rows")!;
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1000 });
    fireEvent.scroll(list, { target: { scrollTop: 500 } });
    await screen.findByRole("button", { name: "Открыть профиль Борис" });
    expect(screen.getByRole("button", { name: /Клиент tail-chat/ })).toBeTruthy();
    expect(screen.getByText("Всего: 26")).toBeTruthy();
    const nextCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("offset=25&include_offline=false"));
    expect(nextCalls()).toHaveLength(1);
    fireEvent.scroll(list, { target: { scrollTop: 600 } });
    await act(async () => {});
    expect(nextCalls()).toHaveLength(1);
  });

  it("loads the next operator page when the sentinel becomes visible and shows a loading indicator", async () => {
    let trigger: (visible: boolean) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { trigger = visible => callback([{ isIntersecting: visible }]); }
      observe() {}
      disconnect() {}
    });
    const next = deferred<Response>();
    network(url => {
      if (!url.pathname.endsWith("/overview")) return;
      if (url.searchParams.get("offset") === "25") return next.promise;
      return response(page([row(operator)], 26));
    });
    const view = render(<TeamsWorkspace token="token" />);
    await screen.findByRole("button", { name: "Открыть профиль Анна" });
    expect(view.container.querySelector(".tw-sentinel")).toBeTruthy();
    act(() => trigger(true));
    expect(await screen.findByText("Загрузка операторов…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Открыть профиль Анна" })).toBeTruthy();
    await act(async () => { next.resolve(response(page([row(other)], 26, 25, 25))); });
    expect(screen.getByRole("button", { name: "Открыть профиль Борис" })).toBeTruthy();
    expect(screen.queryByText("Загрузка операторов…")).toBeNull();
    expect(screen.getByText("Всего: 26")).toBeTruthy();
  });

  it("has no back-to-queue button, presence-since text or timezone labels and a primary refresh button", async () => {
    network();
    render(<TeamsWorkspace token="token" onBack={vi.fn()} />);
    await screen.findByRole("button", { name: "Открыть профиль Анна" });
    expect(screen.queryByRole("button", { name: "Назад к очереди" })).toBeNull();
    expect(screen.getByRole("button", { name: "Обновить команду" }).className).toContain("tw-refresh");
    expect(document.body.textContent).not.toContain("В статусе с");
    expect(document.body.textContent).not.toContain("UTC+3");
    expect(screen.getByLabelText<HTMLInputElement>("Показывать офлайн").checked).toBe(false);
    expect(teamStyles).toMatch(/\.tw \.tw-refresh \{[^}]*background: #e2001a;[^}]*color: #fff;/);
  });

  it("provides keyboard tabs, Moscow day/month periods and truthful metrics", async () => {
    const fetchMock = network();
    render(<TeamsWorkspace token="token" />);
    const profile = await openProfile();
    await within(profile).findByText("Рейтинг оператора");
    expect(within(profile).getByRole("tab", { name: "Обзор", selected: true })).toBeTruthy();
    expect(within(profile).getByText("Оператор")).toBeTruthy();
    expect(screen.getAllByText("В работе · Обычный").length).toBeGreaterThan(0);
    fireEvent.keyDown(within(profile).getByRole("tab", { name: "Обзор" }), { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(profile).getByRole("tab", { name: "Статистика", selected: true }));
    await within(profile).findByText("17");
    expect(within(profile).getByText(/Это не авторство завершения/)).toBeTruthy();
    expect(within(profile).getByText("1 ч 1 мин")).toBeTruthy();
    fireEvent.change(within(profile).getByLabelText("Период"), { target: { value: "day" } });
    fireEvent.change(within(profile).getByLabelText("Дата"), { target: { value: "2026-10-12" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("period=day&date=2026-10-12"))).toBe(true));
    fireEvent.change(within(profile).getByLabelText("Период"), { target: { value: "month" } });
    fireEvent.change(within(profile).getByLabelText("Месяц"), { target: { value: "2026-09" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("period=month&month=2026-09"))).toBe(true));
  });

  it.each([
    ["day", "2026-11-26T21:00:00+00:00", "2026-11-27T21:00:00+00:00", /27 ноября 2026/],
    ["month", "2026-10-31T21:00:00+00:00", "2026-11-30T21:00:00+00:00", /ноябрь 2026/],
  ])("formats %s periods as readable Moscow dates", async (period, from, to, expected) => {
    network(url => url.pathname.endsWith("/stats") ? response({ ...stats, period: { period, from, to, timezone: "UTC+3" } }) : undefined);
    render(<TeamsWorkspace token="token" />);
    const profile = await openProfile();
    fireEvent.click(within(profile).getByRole("tab", { name: "Статистика" }));
    expect(await within(profile).findByText(expected as RegExp)).toBeTruthy();
    expect(profile.textContent).not.toContain("T00:00:00");
  });

  it("shows full reviews, absent text, low-score filters and an independent read-only review conversation", async () => {
    const fetchMock = network();
    const onBack = vi.fn();
    render(<TeamsWorkspace token="token" onBack={onBack} />);
    const profile = await openProfile();
    fireEvent.click(within(profile).getByRole("tab", { name: "Рейтинг и отзывы" }));
    expect((await screen.findByText(fullReview)).textContent).toBe(fullReview);
    expect(screen.getByText("Текст отзыва отсутствует.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Только низкие оценки (1–3)"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("max_score=3"))).toBe(true));
    fireEvent.click((await screen.findAllByRole("button", { name: "Открыть чат #cccccccc" }))[0]);
    await screen.findByText("История cccccccc");
    expect(within(screen.getByRole("region", { name: "Обращение команды" })).getByText("Только чтение")).toBeTruthy();
    expect(within(screen.getByRole("tabpanel", { name: "Переписка" })).getByText(`${fullReview} КАНОНИЧЕСКИЙ`).textContent).toBe(`${fullReview} КАНОНИЧЕСКИЙ`);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/tickets/cccccccc?include_messages=false"))).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Обзор команды" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Текст сообщения" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("tab", { name: "Рейтинг и отзывы", selected: true })).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("Только низкие оценки (1–3)").checked).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Профиль оператора" })).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("paginates reviews and resets offset for a different period and score filter", async () => {
    const fetchMock = network(url => url.pathname.endsWith("/reviews") ? response({ ...page([review], 41, 20, Number(url.searchParams.get("offset"))), operator_id: "op-1", period: info }) : undefined);
    render(<TeamsWorkspace token="token" />);
    await openProfile();
    fireEvent.click(screen.getByRole("tab", { name: "Рейтинг и отзывы" }));
    await screen.findByText(fullReview);
    fireEvent.click(screen.getByRole("button", { name: "Следующие отзывы" }));
    await screen.findByText("Страница 2");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("offset=20"))).toBe(true);
    fireEvent.click(screen.getByLabelText("Только низкие оценки (1–3)"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("offset=0&max_score=3"))).toBe(true));
    fireEvent.change(screen.getByLabelText("Период"), { target: { value: "month" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("reviews?period=month") && String(url).includes("offset=0"))).toBe(true));
  });

  it("ignores stale operator search and offline responses", async () => {
    const old = deferred<Response>();
    const fetchMock = network(url => url.searchParams.get("search") === "old" ? old.promise : undefined);
    render(<TeamsWorkspace token="token" />);
    await screen.findByText("Клиент aaaaaaaa");
    submitSearch("old");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("search=old"))).toBe(true));
    submitSearch("new");
    fireEvent.click(screen.getByLabelText("Показывать офлайн"));
    await screen.findByText("Клиент bbbbbbbb");
    await act(async () => { old.resolve(response(page([row({ ...operator, display_name: "STALE" })]))); });
    expect(screen.queryByText("STALE")).toBeNull();
    expect(fetchMock.mock.calls.find(([url]) => String(url).includes("search=old"))?.[1]?.signal?.aborted).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("include_offline=true") && String(url).includes("search=new"))).toBe(true);
  });

  it("ignores delayed statistics and reviews after period and low-score changes", async () => {
    const oldStats = deferred<Response>();
    const oldReviews = deferred<Response>();
    const fetchMock = network(url => {
      if (url.pathname.endsWith("/stats") && url.searchParams.get("period") === "all") return oldStats.promise;
      if (url.pathname.endsWith("/reviews") && !url.searchParams.has("max_score")) return oldReviews.promise;
    });
    render(<TeamsWorkspace token="token" />);
    await openProfile();
    fireEvent.click(screen.getByRole("tab", { name: "Статистика" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("stats?period=all"))).toBe(true));
    fireEvent.change(screen.getByLabelText("Период"), { target: { value: "day" } });
    await screen.findByText("17");
    await act(async () => { oldStats.resolve(response({ ...stats, chats: 999 })); });
    expect(screen.queryByText("999")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Рейтинг и отзывы" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/reviews?"))).toBe(true));
    fireEvent.click(screen.getByLabelText("Только низкие оценки (1–3)"));
    await screen.findByText(fullReview);
    await act(async () => { oldReviews.resolve(response({ ...page([{ ...review, review: "STALE REVIEW" }]), operator_id: "op-1", period: info })); });
    expect(screen.queryByText("STALE REVIEW")).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/reviews?") && !String(url).includes("max_score")).every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  it("keeps per-operator page errors local and respects a shrinking total during refresh", async () => {
    let fail = true;
    let total = 25;
    const delayed = deferred<Response>();
    network(url => {
      if (!url.pathname.endsWith("/overview")) return;
      if (url.searchParams.has("operator_id")) {
        if (fail) return new Response(JSON.stringify({ detail: "Не загрузились дополнительные чаты" }), { status: 503 });
        if (total === 21) return delayed.promise;
        return response(page([{ operator, tickets: page(Array.from({ length: 5 }, (_, i) => chat(`tail-${i}`)), total, 20, 20) }]));
      }
      return response(page([row(operator, Array.from({ length: 20 }, (_, i) => chat(`head-${i}`)), total), row(other)]));
    });
    const { rerender } = render(<TeamsWorkspace token="token" />);
    fireEvent.click(await screen.findByRole("button", { name: "Ещё чаты · Анна" }));
    await screen.findByRole("alert");
    expect(screen.getByText("Показано 20 из 25")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Клиент bbbbbbbb/ })).toBeTruthy();
    fail = false;
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Ещё чаты · Анна" }).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Ещё чаты · Анна" }));
    await screen.findByText("Показано 25 из 25");
    total = 21;
    rerender(<TeamsWorkspace token="token" refreshKey={1} />);
    await screen.findByText("Показано 21 из 21");
    expect(screen.queryByText("Показано 25 из 21")).toBeNull();
    await act(async () => { delayed.resolve(response(page([{ operator, tickets: page([chat("tail-new")], 21, 20, 20) }]))); });
    expect(screen.getByRole("button", { name: /Клиент tail-new/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Клиент tail-0/ })).toBeNull();
  });

  it("never carries a stale response or selection across authentication", async () => {
    const old = deferred<Response>();
    let delayed = false;
    const fetchMock = network((_url, init) => delayed && (init?.headers as Record<string, string>).Authorization === "Bearer first" ? old.promise : undefined);
    const { rerender } = render(<TeamsWorkspace token="first" />);
    await openProfile();
    await act(async () => {});
    const before = fetchMock.mock.calls.length;
    delayed = true;
    rerender(<TeamsWorkspace token="first" refreshKey={1} />);
    await act(async () => {});
    rerender(<TeamsWorkspace token="second" refreshKey={1} />);
    await screen.findByText("Клиент bbbbbbbb");
    expect(screen.queryByRole("region", { name: "Профиль оператора" })).toBeNull();
    await act(async () => { old.resolve(response(page([row({ ...operator, display_name: "SECRET OLD" })]))); });
    expect(screen.queryByText("SECRET OLD")).toBeNull();
    const staleCalls = fetchMock.mock.calls.slice(before).filter(([, init]) => (init?.headers as Record<string, string>).Authorization === "Bearer first");
    expect(staleCalls).toHaveLength(2);
    expect(staleCalls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  it("coalesces refresh bursts, retains loaded rows, scroll, profile and viewer during transfers", async () => {
    const delayed = deferred<Response>();
    let hold = false;
    let moved = false;
    const fetchMock = network(url => {
      if (url.pathname.endsWith("/overview") && !url.searchParams.has("operator_id")) {
        if (hold) return delayed.promise;
        return response(page([row(operator, moved ? [] : [chat("aaaaaaaa")]), row(other, moved ? [chat("aaaaaaaa"), chat("bbbbbbbb")] : [chat("bbbbbbbb")])]));
      }
    });
    const { rerender, container } = render(<TeamsWorkspace token="token" />);
    await openProfile();
    fireEvent.click(screen.getByRole("button", { name: /Клиент aaaaaaaa/ }));
    await screen.findByText("История aaaaaaaa");
    const viewer = screen.getByRole("region", { name: "Переписка команды" });
    const rows = container.querySelector(".tw-rows")!;
    fireEvent.scroll(rows, { target: { scrollTop: 123 } });
    hold = true;
    rerender(<TeamsWorkspace token="token" refreshKey={1} />);
    await act(async () => {});
    for (let i = 2; i < 12; i++) { rerender(<TeamsWorkspace token="token" refreshKey={i} />); }
    const overviewCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/overview?") && !String(url).includes("operator_id"));
    expect(overviewCalls()).toHaveLength(2);
    moved = true;
    hold = false;
    await act(async () => { delayed.resolve(response(page([row(operator), row(other)]))); });
    expect(overviewCalls()).toHaveLength(3);
    expect(screen.getByRole("region", { name: "Переписка команды" })).toBe(viewer);
    expect(rows.scrollTop).toBe(123);
    expect(within(screen.getByRole("article", { name: "Оператор Борис" })).getByRole("button", { name: /Клиент aaaaaaaa/ })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Обращение команды" })).getByText("Только чтение")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Назад к профилю" }));
    expect(screen.getByRole("tab", { name: "Обзор", selected: true })).toBeTruthy();
  });

  it("pauses polling and pending requests when hidden, retains selections and refreshes on resume", async () => {
    const fetchMock = network();
    vi.useFakeTimers();
    const onBack = vi.fn();
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<TeamsWorkspace token="token" onBack={onBack} />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Клиент aaaaaaaa/ })); });
    const viewer = screen.getByRole("region", { name: "Переписка команды" });
    view.rerender(<TeamsWorkspace token="token" active={false} refreshKey={1} onBack={onBack} />);
    const count = fetchMock.mock.calls.length;
    fireEvent.keyDown(document, { key: "Escape" });
    await act(async () => { await vi.advanceTimersByTimeAsync(45000); });
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => { view.rerender(<TeamsWorkspace token="token" active refreshKey={2} />); });
    expect(screen.getByRole("region", { name: "Переписка команды" })).toBe(viewer);
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    fireEvent(document, new Event("visibilitychange"));
    const hiddenCount = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(45000); });
    expect(fetchMock).toHaveBeenCalledTimes(hiddenCount);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(hiddenCount);
  });

  it("shows loading, recoverable errors, empty offline results and unknown profile without claiming offline", async () => {
    const initial = deferred<Response>();
    let fail = true;
    let empty = false;
    network(url => {
      if (url.searchParams.has("operator_id")) return response(page([]));
      if (url.pathname.endsWith("/overview")) {
        if (fail) return initial.promise;
        if (empty) return response(page([]));
      }
    });
    render(<TeamsWorkspace token="token" />);
    expect(screen.getByRole("status").textContent).toContain("Загрузка");
    await act(async () => { initial.resolve(new Response(JSON.stringify({ detail: "Сервис недоступен" }), { status: 503 })); });
    expect(screen.getByRole("alert").textContent).toContain("Сервис недоступен");
    expect(screen.queryByText("Всего: 0")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    const profile = await openProfile();
    await within(profile).findByText("Оператор недоступен. Статус и нагрузка неизвестны.");
    expect(within(profile).queryByText("Офлайн")).toBeNull();
    empty = true;
    fireEvent.click(screen.getByRole("button", { name: "Назад к обзору" }));
    fireEvent.click(screen.getByLabelText("Показывать офлайн"));
    await screen.findByText("Операторов нет");
    expect(screen.getByText("Всего: 0")).toBeTruthy();
  });

  it("isolates statistics and reviews errors from the overview and retries only the failed panel", async () => {
    let fail = true;
    const fetchMock = network(url => fail && /\/(stats|reviews)$/.test(url.pathname) ? new Response(JSON.stringify({ detail: "Нет статистики" }), { status: 500 }) : undefined);
    render(<TeamsWorkspace token="token" />);
    await openProfile();
    fireEvent.click(screen.getByRole("tab", { name: "Статистика" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: /Клиент bbbbbbbb/ })).toBeTruthy();
    const count = fetchMock.mock.calls.filter(([url]) => String(url).includes("overview")).length;
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await screen.findByText("17");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("overview"))).toHaveLength(count);
  });
});
