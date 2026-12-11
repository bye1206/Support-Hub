import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { AdminPanel } from "./AdminPanel";
import { emptyQueueCounts } from "./queue-model";

const name = "Александра Константиновна Оченьдлиннаяфамилия";
const operator = {
  operator_id: "op-1", display_name: name, name, email: "operator@example.test",
  role: "ADMIN", is_active: true, presence_status: "ACTIVE", presence_since: "2026-11-27T09:00:00Z",
  max_active_tickets: 5, open_tickets: 1, avg_rating: 4.85, created_at: "2026-11-01T00:00:00Z",
};
const members = [operator, { ...operator, operator_id: "op-2", display_name: "Без оценок", name: "Без оценок", email: "new@example.test", avg_rating: null }, { ...operator, operator_id: "op-3", display_name: "Неизвестно", name: "Неизвестно", email: "unknown@example.test", avg_rating: undefined }];
const ticket = {
  ticket_id: "11111111-2222-3333-4444-555555555555", conversation_id: "conversation-1", user_id: "user-1",
  status: "OPEN", priority: "NORMAL", assignee_id: "op-1", category_id: null, tags: [], messages: [],
  created_at: "2026-11-27T09:00:00Z", updated_at: "2026-11-27T09:00:00Z",
};
const detail = { chats: 5, avg_rating: 4.125, ratings_count: 8, ratings: [], sla_breached: 0, breach_events: [] };
const response = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });

class RatingSocket {
  static instances: RatingSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  send = vi.fn();
  constructor() { RatingSocket.instances.push(this); }
  emit(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function ratingEvent(event_id: string, reason = "rating.created") {
  return { type: "tickets.changed", event_id, payload: { reason, ticket_id: ticket.ticket_id, conversation_id: ticket.conversation_id, operator_id: operator.operator_id } };
}

function network(profileRating: number | null | undefined = 4.85, override?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  let resolveDay: ((value: Response) => void) | undefined;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = override?.(url, init);
    if (custom !== undefined) return custom;
    if (url === "/api/v1/operator/me") return response({ ...operator, avg_rating: profileRating });
    if (url.endsWith("/photo")) return new Response(null, { status: 404 });
    if (url.endsWith("/team")) return response({ team: members });
    if (url.includes("/team/overview?")) {
      const id = new URL(url, "http://localhost").searchParams.get("operator_id");
      const items = members.filter(member => !id || member.operator_id === id).map(member => ({ operator: { ...member, ratings_count: 8 }, tickets: { items: [], total: 0, limit: 20, offset: 0, has_more: false } }));
      return response({ items, total: items.length, limit: 25, offset: 0, has_more: false });
    }
    if (url.endsWith("/colleagues")) return response({ colleagues: members });
    if (url.includes("/queue?")) return response({ tickets: [ticket], counts: { ...emptyQueueCounts, mine: 1, mine_all: 1, working: 1 }, has_more: false, next_offset: null });
    if (url.includes("/tickets?")) return response({ tickets: [ticket] });
    if (url.endsWith("/notes")) return response({ notes: [] });
    if (url.endsWith("/assignment-history")) return response({ events: [] });
    if (url.endsWith("/tag-details")) return response({ tags: [] });
    if (url.includes("/users/")) return response({ tickets: [] });
    if (url.endsWith(`/tickets/${ticket.ticket_id}`)) return response(ticket);
    if (url.endsWith("/overview")) return response({ tickets: 1, active_operators: 3 });
    if (url.endsWith("/operators") || url.includes("/stats/operators?summary_only=true")) return response({ operators: members });
    if (url.endsWith("/audit")) return response({ entries: [] });
    if (url.endsWith("/categories")) return response({ categories: [] });
    if (url.endsWith("/tags")) return response({ tags: [] });
    if (url.includes("/stats/ai?")) return response({ avg_rating: 4.666, ratings: [], chats_no_handoff: 2, handoffs: 1 });
    if (url.endsWith("/stats/total")) return response({ avg_rating: null, ratings_count: 0, chats_total: 5 });
    if (url.includes("/dialogs?")) return response({ dialogs: [] });
    if (url.includes("/presence?")) return response({ ACTIVE: 100 });
    if (url.includes("/stats/operator/")) {
      if (url.includes("period=day")) return new Promise<Response>((resolve) => { resolveDay = resolve; });
      return response(detail);
    }
    return response({});
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", RatingSocket);
  return { fetchMock, finishDay: () => resolveDay?.(response({ ...detail, avg_rating: null, ratings_count: 0 })) };
}

beforeEach(() => {
  RatingSocket.instances = [];
  sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "test-token" }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
  window.localStorage?.clear();
});

describe("operator rating surfaces", () => {
  it("uses one Moscow period for all operator cards and keeps full audit IDs", async () => {
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-12-31T22:30:00Z").getTime());
    const id = "abcdefab-1234-4321-8765-abcdefabcdef";
    const { fetchMock } = network(4.85, url => {
      if (url.includes("/audit?")) return response({ entries: [{ audit_id: id, action: "ticket.resolve", actor_type: "OPERATOR", entity_type: "ticket", entity_id: id, created_at: "2026-12-31T22:30:00Z" }], has_more: false, next_cursor: null });
      if (url.includes("/stats/operator/") && !url.includes("/presence?")) return response(detail);
    });
    render(<AdminPanel auth={{ token: "token" }} selfId="op-1" role="ADMIN" onRoleChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Аудит" }));
    fireEvent.click(screen.getByRole("button", { name: "Найти" }));
    expect(await screen.findAllByText(id)).toHaveLength(2);
    expect(screen.getByText(/01:30/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("UTC+3");
    fireEvent.click(screen.getByRole("button", { name: "Статистика" }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
    expect(document.body.textContent).not.toContain("UTC+3");
    expect(screen.getAllByRole("button", { name: "За день" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "За день" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/presence?period=day&date=2027-01-01"))).toBe(true));
    expect(screen.getByLabelText<HTMLInputElement>("Дата показателей").value).toBe("2027-01-01");
    fireEvent.click(screen.getByRole("button", { name: "За месяц" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/presence?period=month&month=2027-01"))).toBe(true));
    const input = screen.getByLabelText<HTMLInputElement>("Месяц показателей");
    expect(input.value).toBe("2027-01");
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("2027-01");
    const paths = fetchMock.mock.calls.map(([url]) => new URL(String(url), "http://localhost"));
    expect(paths.filter(url => url.pathname.includes("/stats/operator/") && !url.pathname.endsWith("/presence")).every(url => url.searchParams.get("summary_only") === "true")).toBe(true);
    expect(paths.some(url => url.pathname.endsWith("/dialogs"))).toBe(false);
  });
  it.each([4.85, null])("places profile rating %s after a separate name and status", async (value) => {
    network(value);
    const { container } = render(<App />);
    await screen.findByText(name);
    const copy = container.querySelector(".profile-copy")!;
    expect(Array.from(copy.children).map((child) => child.className)).toEqual(["profile-name", "profile-status", "rating-badge rating-badge--profile"]);
    expect(copy.children[0].textContent).toBe(name);
    expect(copy.children[1].textContent).toContain("Активен");
    expect(copy.children[2].textContent).toBe(`Рейтинг оператора · ${value === null ? "Пока нет оценок" : "4,85/5"}`);
    expect(copy.querySelector(".rating-crown, .rating-capsule")).toBeNull();
    expect(copy.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("keeps loading profile data distinct from no ratings", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    vi.stubGlobal("WebSocket", class { close = vi.fn(); });
    const { container } = render(<App />);
    expect(container.querySelector(".profile-copy .rating-empty")?.textContent).toBe("Нет данных");
    expect(container.querySelector(".profile-copy")?.textContent).not.toContain("нет оценок");
  });

  it("labels ratings on separate team, member detail and transfer rows", async () => {
    network();
    render(<App />);
    await screen.findByText(name);
    fireEvent.click(within(document.querySelector(".rail")!).getByRole("button", { name: "Команда" }));
    const team = await screen.findByRole("region", { name: "Команда" });
    const member = await within(team).findByRole("button", { name: `Открыть профиль ${name}` });
    expect(member.querySelector(".tw-name")?.textContent).toBe(name);
    expect(member.closest(".tw-identity")?.querySelector(".rating-badge")?.textContent).toBe("Рейтинг · 4,85/5");
    expect(within(team).getByText("Нет оценок")).toBeTruthy();
    expect(within(team).getByText("Нет данных")).toBeTruthy();
    fireEvent.click(member);
    expect(await within(team).findByText("Рейтинг оператора")).toBeTruthy();
    expect(team.querySelector(".tw-presence .rating-badge")).toBeNull();
    expect(within(team).queryByRole("button", { name: "Назад к очереди" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.keyDown(document, { key: "Escape" });
    const rows = await screen.findAllByText(ticket.ticket_id);
    fireEvent.click(rows[0]);
    await screen.findByLabelText("Текст сообщения");
    fireEvent.click(screen.getByRole("button", { name: "Передать сотруднику" }));
    const transfer = await screen.findByRole("dialog", { name: "Передать обращение сотруднику" });
    const colleague = within(transfer).getByRole("button", { name: new RegExp(name) });
    expect(colleague.querySelector(".colleague-name-line")?.textContent).toBe(name);
    expect(colleague.querySelector(".colleague-name > .rating-badge")?.textContent).toBe("Рейтинг · 4,85/5");
    expect(within(transfer).getByText("Нет оценок")).toBeTruthy();
    expect(within(transfer).getByText("Нет данных")).toBeTruthy();
  });

  it("uses contextual employee cells, labelled statistics, and period-specific data", async () => {
    const { fetchMock, finishDay } = network();
    const { container } = render(<AdminPanel auth={{ token: "test-token" }} selfId="op-1" role="ADMIN" onRoleChange={vi.fn()} />);
    await screen.findByText("Состояние рабочего пространства");
    fireEvent.click(screen.getByRole("button", { name: "Сотрудники" }));
    expect(screen.getByRole("columnheader", { name: "Рейтинг оператора" })).toBeTruthy();
    const row = await screen.findByRole("row", { name: new RegExp(name) });
    expect(within(row).getByText("4,85/5")).toBeTruthy();
    expect(within(row).queryByText("Рейтинг")).toBeNull();
    expect(screen.getByText("Нет оценок")).toBeTruthy();
    expect(screen.getByText("Нет данных")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Статистика" }));
    const person = await screen.findByRole("button", { name: new RegExp(name) });
    expect(person.querySelector("strong")?.textContent).toBe(name);
    expect(person.querySelector(":scope > .rating-badge")?.textContent).toBe("Рейтинг · 4,85/5");
    fireEvent.click(screen.getByRole("button", { name: "ИИ-бот" }));
    await waitFor(() => expect(container.querySelector(".ast-ai .rating-badge")?.textContent).toBe("4,67/5"));
    expect(container.querySelector(".ast-ai")?.innerHTML).not.toContain("Рейтинг оператора");
    fireEvent.click(screen.getByRole("button", { name: "Вся поддержка" }));
    await waitFor(() => expect(container.querySelector(".ast-total .rating-badge")?.textContent).toBe("Нет оценок"));
    fireEvent.click(within(screen.getByRole("group", { name: "Вид статистики" })).getByRole("button", { name: "Сотрудники" }));
    fireEvent.click(person);
    const ratingCard = within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")!;
    expect(within(ratingCard).getByText("Нет данных")).toBeTruthy();
    expect(within(ratingCard).queryByText("0 оценок")).toBeNull();
    await within(ratingCard).findByText("4,13/5");
    expect(within(ratingCard).getByText("8 оценок")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "За день" }));
    expect(within(ratingCard).getByText("Нет данных")).toBeTruthy();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("period=day"))).toBe(true));
    await act(async () => { finishDay(); });
    expect(within(ratingCard).getByText("Нет оценок")).toBeTruthy();
    expect(within(ratingCard).queryByText("0/5")).toBeNull();
    expect(container.querySelector(".rating-crown, .rating-capsule")).toBeNull();
  });

  it("invalidates nested rating events, updates the selected member and deduplicates delivery without refreshing profile for other messages", async () => {
    let rating = 4.85;
    const { fetchMock } = network(4.85, (url) => {
      if (url === "/api/v1/operator/me") return response({ ...operator, avg_rating: rating });
      if (url.endsWith("/team")) return response({ team: [{ ...operator, avg_rating: rating }] });
      if (url.includes("/team/overview?")) return response({ items: [{ operator: { ...operator, avg_rating: rating, ratings_count: 8 }, tickets: { items: [], total: 0, limit: 20, offset: 0, has_more: false } }], total: 1, limit: 25, offset: 0, has_more: false });
      if (url.endsWith("/colleagues")) return response({ colleagues: [{ ...operator, avg_rating: rating }] });
    });
    const { container } = render(<App />);
    await screen.findByText(name);
    fireEvent.click(within(document.querySelector(".rail")!).getByRole("button", { name: "Команда" }));
    const team = screen.getByRole("region", { name: "Команда" });
    fireEvent.click(await within(team).findByRole("button", { name: `Открыть профиль ${name}` }));
    const memberProfile = await within(team).findByRole("region", { name: "Профиль оператора" });
    await within(memberProfile).findByText("4,85/5");
    const socket = RatingSocket.instances.at(-1)!;
    const count = (path: string) => fetchMock.mock.calls.filter(([url]) => url === `/api/v1/operator${path}`).length;
    const initial = count("/me");
    await act(async () => {
      socket.emit({ type: "message.user_received", payload: { conversation_id: ticket.conversation_id } });
      socket.emit({ type: "tickets.changed", payload: { reason: "ticket.assigned" } });
      socket.emit({ type: "ping" });
      socket.emit({ type: "tickets.changed", reason: "rating.created" });
    });
    expect(count("/me")).toBe(initial);
    rating = 3.5;
    await act(async () => {
      socket.emit(ratingEvent("rating-1"));
      socket.emit(ratingEvent("rating-1"));
      socket.emit(ratingEvent("rating-2", "rating.review"));
    });
    expect(count("/me")).toBe(initial + 1);
    expect(count("/team")).toBe(2);
    expect(count("/colleagues")).toBe(2);
    expect(container.querySelector(".profile-copy .rating-badge")?.textContent).toContain("3,5/5");
    expect(await within(memberProfile).findByText("3,5/5")).toBeTruthy();
    expect(within(team).getByRole("tab", { name: "Обзор", selected: true })).toBeTruthy();
    await act(async () => { socket.emit(ratingEvent("rating-1")); });
    expect(count("/me")).toBe(initial + 1);
  });

  it("refreshes ratings on ready and reconnect, retaining the team poll without polling me", async () => {
    const { fetchMock } = network();
    vi.useFakeTimers();
    await act(async () => { render(<App />); });
    expect(screen.getByText(name)).toBeTruthy();
    const count = (path: string) => fetchMock.mock.calls.filter(([url]) => url === `/api/v1/operator${path}`).length;
    await act(async () => { RatingSocket.instances.at(-1)!.emit({ type: "ready" }); });
    expect(count("/me")).toBe(2);
    act(() => { RatingSocket.instances.at(-1)!.onclose?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(RatingSocket.instances).toHaveLength(2);
    await act(async () => { RatingSocket.instances.at(-1)!.emit({ type: "ready" }); });
    expect(count("/me")).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(count("/team")).toBe(4);
    expect(count("/me")).toBe(3);
  });

  it("coalesces in-flight invalidations into one trailing refresh and aborts stale auth responses", async () => {
    const delayed = pending<Response>();
    const stale = pending<Response>();
    let hold = false;
    let staleAuth = false;
    const { fetchMock } = network(4.85, (url) => {
      if (staleAuth && url === "/api/v1/operator/me") return stale.promise;
      if (hold && url === "/api/v1/operator/me") return delayed.promise;
    });
    const { container } = render(<App />);
    await screen.findByText(name);
    hold = true;
    const socket = RatingSocket.instances.at(-1)!;
    await act(async () => { socket.emit(ratingEvent("first")); });
    await act(async () => {
      for (let i = 0; i < 20; i++) socket.emit(ratingEvent(`burst-${i}`));
    });
    const meCalls = () => fetchMock.mock.calls.filter(([url]) => url === "/api/v1/operator/me");
    expect(meCalls()).toHaveLength(2);
    hold = false;
    await act(async () => { delayed.resolve(response({ ...operator, avg_rating: 2 })); });
    expect(meCalls()).toHaveLength(3);
    expect(container.querySelector(".profile-copy .rating-badge")?.textContent).toContain("4,85/5");
    staleAuth = true;
    await act(async () => { socket.emit(ratingEvent("before-logout")); });
    const pendingProfile = meCalls().at(-1)!;
    fireEvent.click(container.querySelector(".profile-button")!);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Выйти" }));
    await screen.findByRole("heading", { name: "Рабочее место оператора" });
    expect(pendingProfile[1]?.signal?.aborted).toBe(true);
    await act(async () => { stale.resolve(response({ ...operator, display_name: "STALE" })); });
    expect(screen.queryByText("STALE")).toBeNull();
    const count = meCalls().length;
    await act(async () => { socket.emit({ type: "ready" }); });
    expect(meCalls()).toHaveLength(count);
  });

  it("passes websocket invalidation to admin operators without resetting its selected section", async () => {
    let rating = 4.85;
    const { fetchMock } = network(4.85, (url) => url === "/api/v1/admin/operators"
      ? response({ operators: [{ ...operator, avg_rating: rating }] }) : undefined);
    render(<App />);
    await screen.findByText(name);
    fireEvent.click(screen.getByRole("button", { name: "Открыть панель управления" }));
    await screen.findByText("Состояние рабочего пространства");
    fireEvent.click(screen.getByRole("button", { name: "Сотрудники" }));
    rating = 2.5;
    await act(async () => { RatingSocket.instances.at(-1)!.emit(ratingEvent("admin")); });
    const panel = screen.getByRole("region", { name: "Административная панель" });
    expect(within(panel).getByRole("columnheader", { name: "Рейтинг оператора" })).toBeTruthy();
    expect(within(panel).getByText("2,5/5")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/admin/operators")).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/admin/overview")).toHaveLength(1);
  });

  it("refreshes only visible admin statistics while preserving selection, search and the shared period", async () => {
    let rating = 4.85;
    const { fetchMock } = network(4.85, url => {
      if (url === "/api/v1/admin/stats/operators?summary_only=true") return response({ operators: [{ ...operator, avg_rating: rating }] });
      if (url.includes("/stats/operator/") && !url.includes("/presence?")) return response({ ...detail, avg_rating: rating });
    });
    const props = { auth: { token: "test-token" }, selfId: "op-1", role: "ADMIN" as const, onRoleChange: vi.fn() };
    const { rerender } = render(<AdminPanel {...props} ratingInvalidation={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Статистика" }));
    const person = await screen.findByRole("button", { name: new RegExp(name) });
    const search = screen.getByPlaceholderText<HTMLInputElement>("Поиск: ФИО, логин или почта");
    fireEvent.change(search, { target: { value: "Александра" } });
    fireEvent.click(person);
    const card = within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")!;
    await within(card).findByText("4,85/5");
    fireEvent.click(screen.getByRole("button", { name: "За месяц" }));
    const month = screen.getByLabelText<HTMLInputElement>("Месяц показателей");
    fireEvent.change(month, { target: { value: "2026-10" } });
    await act(async () => {});
    const before = fetchMock.mock.calls.length;
    rating = 3.25;
    rerender(<AdminPanel {...props} ratingInvalidation={1} />);
    await within(card).findByText("3,25/5");
    expect(search.value).toBe("Александра");
    expect(month.value).toBe("2026-10");
    expect(screen.getByRole("button", { name: "За месяц", pressed: true })).toBeTruthy();
    const refreshed = fetchMock.mock.calls.slice(before).map(([url]) => String(url));
    expect(refreshed.sort()).toEqual([
      "/api/v1/admin/stats/operators?summary_only=true",
      "/api/v1/admin/stats/operator/op-1?period=month&month=2026-10&summary_only=true",
      "/api/v1/admin/stats/operator/op-1/presence?period=month&month=2026-10",
    ].sort());
  });

  it.each(["auth", "invalidation"])("ignores delayed admin rating responses after a newer %s", async (change) => {
    const stale = pending<Response>();
    let hold = false;
    let rating = 4.85;
    const { fetchMock } = network(4.85, (url) => {
      if (url === "/api/v1/admin/operators" || url === "/api/v1/admin/stats/operators?summary_only=true")
        return response({ operators: [{ ...operator, avg_rating: rating }] });
      if (url.includes("/stats/operator/") && !url.includes("/presence?")) {
        if (hold) return stale.promise;
        return url.includes("/dialogs?") ? response({ dialogs: [] }) : response({ ...detail, avg_rating: rating });
      }
    });
    const props = { auth: { token: "test-token" }, selfId: "op-1", role: "ADMIN" as const, onRoleChange: vi.fn() };
    const { rerender } = render(<AdminPanel {...props} ratingInvalidation={0} />);
    await screen.findByText("Состояние рабочего пространства");
    fireEvent.click(screen.getByRole("button", { name: "Статистика" }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
    await within(within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")!).findByText("4,85/5");
    hold = true;
    const before = fetchMock.mock.calls.length;
    rerender(<AdminPanel {...props} ratingInvalidation={1} />);
    await act(async () => {});
    const oldRequests = fetchMock.mock.calls.slice(before).filter(([url]) => String(url).includes("/stats/operator/"));
    expect(oldRequests).toHaveLength(2);
    expect(oldRequests.some(([url]) => String(url).endsWith("?period=all&summary_only=true"))).toBe(true);
    hold = false;
    rating = 3.25;
    rerender(<AdminPanel {...props} auth={change === "auth" ? { token: "new-token" } : props.auth} ratingInvalidation={2} />);
    if (change === "auth") {
      expect(screen.queryByRole("region", { name: "Статистика поддержки" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Статистика" }));
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
    }
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")?.textContent).toContain("3,25/5"));
    expect(oldRequests.every(([, init]) => init?.signal?.aborted)).toBe(true);
    await act(async () => { stale.resolve(response({ ...detail, avg_rating: 1, dialogs: [{ ...ticket, score: 1, review: "STALE REVIEW" }] })); });
    expect(within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")?.textContent).toContain("3,25/5");
    expect(screen.queryByText(/STALE REVIEW/)).toBeNull();
  });

  it("uses the history ticket rating rather than the active workspace ticket", async () => {
    const historyTicket = { ...ticket, ticket_id: "22222222-history", user_rating: 2, status: "RESOLVED" };
    network(4.85, (url) => {
      if (url === `/api/v1/operator/tickets/${ticket.ticket_id}`) return response({ ...ticket, user_rating: 5 });
      if (url.startsWith("/api/v1/operator/history/tickets?")) return response({ tickets: [historyTicket], limit: 50, has_more: false, next_cursor: null });
      if (url === `/api/v1/operator/tickets/${historyTicket.ticket_id}?include_messages=false`) return response({ ...historyTicket, rating: { score: 2, review: null } });
      if (url === `/api/v1/operator/tickets/${historyTicket.ticket_id}/messages?limit=100`) return response({ messages: [], message_page: { has_more: false, before_sequence: null, limit: 100 } });
      if (url.endsWith("/sla-history")) return response({ events: [] });
    });
    render(<App />);
    fireEvent.click((await screen.findAllByText(ticket.ticket_id))[0]);
    await screen.findByLabelText("Текст сообщения");
    fireEvent.click(screen.getByRole("button", { name: "История обращений" }));
    const history = screen.getByRole("region", { name: "История обращений" });
    fireEvent.change(within(history).getByLabelText("Статус"), { target: { value: "RESOLVED" } });
    fireEvent.click(within(history).getByRole("button", { name: "Найти" }));
    fireEvent.click(await within(history).findByRole("button", { name: /22222222-history/ }));
    expect(await within(history).findByText("2/5")).toBeTruthy();
    expect(within(history).queryByText("5/5")).toBeNull();
  });
});
