import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./AdminPanel";

const uuid = (value: number) => `${String(value).padStart(8, "0")}-1111-4111-8111-111111111111`;
const self = uuid(1);
const props = { auth: { token: "token" }, selfId: self, role: "SUPERVISOR" as const, onRoleChange: vi.fn() };
const people = Array.from({ length: 61 }, (_, index) => ({ operator_id: uuid(index + 1), display_name: `Сотрудник ${index + 1}`, email: `staff${index + 1}@test`, role: index === 0 ? "SUPERVISOR" : "OPERATOR", presence_status: index % 5 === 4 ? "OFFLINE" : "ACTIVE", max_active_tickets: index === 0 ? 17 : 8, open_tickets: index === 0 ? 45 : 0, avg_rating: null, ratings_count: 0 }));
const chat = (index: number, status = "NEW", assignee: string | null = null) => ({ ticket_id: uuid(1000 + index), conversation_id: uuid(2000 + index), user_id: uuid(3000 + index), user_name: `Пользователь ${index}`, status, priority: "NORMAL", assignee_id: assignee, pending_assignee_id: null as string | null, pending_assignee_name: null as string | null });
const terminal = Array.from({ length: 350 }, (_, index) => chat(index, "RESOLVED"));
const unassigned = Array.from({ length: 203 }, (_, index) => chat(350 + index));
const assigned = Array.from({ length: 45 }, (_, index) => ({ ...chat(700 + index, "OPEN", self), ...(index === 0 ? { pending_assignee_id: uuid(61), pending_assignee_name: "Получатель вне страницы" } : {}) }));
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
type Call = { url: URL; init: RequestInit };
function network(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init }; calls.push(call);
    const custom = override?.(call); if (custom !== undefined) return custom;
    const { pathname: path, searchParams: params } = call.url;
    if (path === "/api/v1/admin/overview") return json({ tickets: 598, active_operators: 61 });
    if (path.endsWith("/me")) return json({ ...people[0], role: "SUPERVISOR" });
    if (path.endsWith("/team/overview")) {
      const offset = Number(params.get("offset")); const limit = Number(params.get("limit"));
      const ticketOffset = Number(params.get("tickets_offset")); const ticketLimit = Number(params.get("tickets_limit"));
      const filtered = people.filter(person => (!params.has("operator_id") || person.operator_id === params.get("operator_id")) && (params.get("include_offline") === "true" || person.presence_status !== "OFFLINE") && (!params.get("search") || `${person.display_name} ${person.email}`.includes(params.get("search")!)));
      const items = filtered.slice(offset, offset + limit).map(operator => {
        const all = operator.operator_id === self ? assigned : [];
        return { operator, tickets: { items: all.slice(ticketOffset, ticketOffset + ticketLimit), total: all.length, offset: ticketOffset, limit: ticketLimit, has_more: ticketOffset + ticketLimit < all.length } };
      });
      return json({ items, total: filtered.length, offset, limit, has_more: offset + limit < filtered.length });
    }
    if (path.endsWith("/queue")) {
      expect(params.get("tab")).toBe("queue"); expect(params.get("group")).toBe("unassigned");
      const limit = Number(params.get("limit")); const offset = Number(params.get("offset"));
      const has_more = offset + limit < unassigned.length;
      return json({ tickets: unassigned.slice(offset, offset + limit), counts: { unassigned: 203, queue: 208, ai: 5, mine: 45, mine_all: 45, working: 45, waiting: 0, invited: 0 }, has_more, next_offset: has_more ? offset + limit : null });
    }
    if (path.endsWith("/tickets")) return json({ tickets: [...terminal, ...unassigned, ...assigned].slice(0, 200) });
    if (path.endsWith("/priority")) return json({ ...unassigned[0], priority: "HIGH" });
    if (path.endsWith("/assign")) return json({ deferred: false, assignee_id: self, pending_assignee_id: null });
    throw new Error(`Unexpected ${path}`);
  }));
  return calls;
}
function open() { fireEvent.click(screen.getByRole("button", { name: "Распределение" })); }
const queue = () => screen.getByRole("region", { name: "Неназначенные обращения" });
const staff = () => screen.getByRole("region", { name: "Сотрудники распределения" });
const filters = () => screen.getByRole("form", { name: "Фильтр сотрудников" });
const operatorRow = (name: string) => screen.getByRole("article", { name: `Оператор ${name}` });
const rows = () => document.querySelector<HTMLDivElement>(".adist-rows")!;
const overviewCalls = (calls: Call[]) => calls.filter(call => call.url.pathname.endsWith("/team/overview") && !call.url.searchParams.has("operator_id") && call.url.searchParams.get("tickets_limit") === "20");
function sized(element: HTMLElement, clientHeight: number, scrollHeight: number) { Object.defineProperties(element, { clientHeight: { configurable: true, value: clientHeight }, scrollHeight: { configurable: true, value: scrollHeight } }); }
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
async function pickFromQueue() {
  await within(queue()).findByText(unassigned[0].ticket_id);
  fireEvent.click(within(queue()).getAllByRole("button", { name: "Назначить" })[0]);
  return screen.getByRole("dialog", { name: "Назначить обращение" });
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("server-paged admin distribution", () => {
  it("finds older active tickets behind over 200 terminal tickets, uses exact counts and includes supervisor self capacity", async () => {
    const calls = network(); render(<AdminPanel {...props} />); open();
    await within(queue()).findByText(unassigned[0].ticket_id);
    expect(within(queue()).getAllByRole("button", { name: "Назначить" })).toHaveLength(100);
    expect(within(queue()).getByText("Показано 100 из 203")).toBeTruthy();
    const own = await screen.findByRole("article", { name: "Оператор Сотрудник 1" });
    expect(own.textContent).toContain("Сотрудник 1 · Вы");
    expect(own.textContent).toContain("Назначено: 45 / лимит: 17");
    expect(within(staff()).getByText("Всего: 49")).toBeTruthy();
    expect(calls.some(call => call.url.pathname.endsWith("/tickets") || call.url.pathname.endsWith("/colleagues") || call.url.pathname === "/api/v1/admin/operators")).toBe(false);
    expect(calls.filter(call => call.url.pathname.endsWith("/queue"))).toHaveLength(1);
    const initial = calls.find(call => call.url.pathname.endsWith("/team/overview"))!.url.searchParams;
    expect(Object.fromEntries(initial)).toEqual({ limit: "25", offset: "0", include_offline: "false", tickets_limit: "20", tickets_offset: "0" });
  });
  it("shows each operator's active chats inline as bounded cards and appends further chat pages", async () => {
    const calls = network(); render(<AdminPanel {...props} />); open();
    const own = await screen.findByRole("article", { name: "Оператор Сотрудник 1" });
    expect(within(own).getByText(assigned[0].ticket_id)).toBeTruthy();
    expect(within(own).getByText("Отложено для Получатель вне страницы")).toBeTruthy();
    expect(within(own).getAllByRole("button", { name: "Передать" })).toHaveLength(20);
    expect(within(own).getByText("Показано 20 из 45")).toBeTruthy();
    expect(within(operatorRow("Сотрудник 2")).getByText("Нет активных чатов")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(within(own).getByRole("button", { name: "Ещё чаты · Сотрудник 1" }));
    await within(own).findByText(assigned[20].ticket_id);
    expect(within(own).getByText(assigned[0].ticket_id)).toBeTruthy();
    fireEvent.click(within(own).getByRole("button", { name: "Ещё чаты · Сотрудник 1" }));
    await within(own).findByText(assigned[44].ticket_id);
    expect(within(own).getAllByRole("button", { name: "Передать" })).toHaveLength(45);
    expect(within(own).getByText("Показано 45 из 45")).toBeTruthy();
    expect(within(own).queryByRole("button", { name: /Ещё чаты/ })).toBeNull();
    expect([...new Set(calls.filter(call => call.url.searchParams.get("operator_id") === self).map(call => call.url.searchParams.get("tickets_offset")))]).toEqual(["20", "40"]);
  });
  it("loads operators continuously near the bottom and polls loaded pages without resetting DOM, scroll or offsets", async () => {
    vi.useFakeTimers(); const calls = network();
    await act(async () => { render(<AdminPanel {...props} />); });
    await act(async () => { open(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByRole("navigation", { name: /Страницы/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Далее" })).toBeNull();
    const list = rows(); sized(list, 400, 2000);
    list.scrollTop = 1700;
    await act(async () => { fireEvent.scroll(list); await vi.advanceTimersByTimeAsync(0); });
    expect(operatorRow("Сотрудник 32")).toBeTruthy();
    expect(operatorRow("Сотрудник 1")).toBeTruthy();
    const grid = queue().querySelector<HTMLDivElement>(".adist-chat-grid")!; sized(grid, 400, 2000);
    grid.scrollTop = 1700;
    await act(async () => { fireEvent.scroll(grid); await vi.advanceTimersByTimeAsync(0); });
    expect(within(queue()).getAllByRole("button", { name: "Назначить" })).toHaveLength(200);
    expect(within(queue()).getByText("Показано 200 из 203")).toBeTruthy();
    const card = within(queue()).getByText(unassigned[100].ticket_id).closest(".adist-chat");
    const own = operatorRow("Сотрудник 1");
    const before = calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(within(queue()).getByText(unassigned[100].ticket_id).closest(".adist-chat")).toBe(card);
    expect(operatorRow("Сотрудник 1")).toBe(own);
    expect(list.scrollTop).toBe(1700);
    expect(grid.scrollTop).toBe(1700);
    expect(calls.slice(before).filter(call => call.url.pathname.endsWith("/queue")).map(call => call.url.searchParams.get("offset"))).toEqual(["0", "100", "0", "100", "0", "100"]);
    expect(overviewCalls(calls.slice(before)).map(call => call.url.searchParams.get("offset"))).toEqual(["0", "25", "0", "25", "0", "25"]);
    await act(async () => { fireEvent.scroll(grid); await vi.advanceTimersByTimeAsync(0); });
    expect(within(queue()).getAllByRole("button", { name: "Назначить" })).toHaveLength(203);
  });
  it("loads the next operator page when the sentinel intersects", async () => {
    const observers: { root: Element | null; fire: () => void }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options?: { root?: Element | null }) { observers.push({ root: options?.root ?? null, fire: () => callback([{ isIntersecting: true }]) }); }
      observe() {}
      disconnect() {}
    });
    const calls = network(); render(<AdminPanel {...props} />); open();
    await screen.findByRole("article", { name: "Оператор Сотрудник 1" });
    expect(document.querySelector(".adist-rows .adist-sentinel")).toBeTruthy();
    act(() => observers.filter(item => item.root === rows()).at(-1)!.fire());
    await screen.findByRole("article", { name: "Оператор Сотрудник 32" });
    expect(overviewCalls(calls).map(call => call.url.searchParams.get("offset"))).toContain("25");
  });
  it("aborts stale search scopes and explicitly filters offline staff without inventing capacity", async () => {
    const hold = deferred(); const calls = network(({ url }) => url.searchParams.get("search") === "old" ? hold.promise : undefined);
    render(<AdminPanel {...props} />); open(); await screen.findByRole("article", { name: "Оператор Сотрудник 1" });
    const search = within(filters()).getByLabelText("Поиск сотрудника");
    fireEvent.change(search, { target: { value: "old" } }); fireEvent.click(within(filters()).getByRole("button", { name: "Найти сотрудника" }));
    await waitFor(() => expect(calls.some(call => call.url.searchParams.get("search") === "old")).toBe(true));
    const old = calls.find(call => call.url.searchParams.get("search") === "old")!;
    fireEvent.change(search, { target: { value: "Сотрудник 61" } }); fireEvent.click(within(filters()).getByRole("button", { name: "Найти сотрудника" }));
    await screen.findByRole("article", { name: "Оператор Сотрудник 61" });
    expect(old.init.signal?.aborted).toBe(true);
    await act(async () => hold.resolve(json({ items: [{ operator: { ...people[0], display_name: "STALE SECRET" }, tickets: { items: [], total: 0 } }], total: 1, has_more: false })));
    expect(screen.queryByText(/STALE SECRET/)).toBeNull();
    fireEvent.click(within(filters()).getByLabelText("Показывать офлайн"));
    expect(within(filters()).getByLabelText<HTMLInputElement>("Показывать офлайн").checked).toBe(true);
    await waitFor(() => expect(overviewCalls(calls).at(-1)!.url.searchParams.get("include_offline")).toBe("true"));
    expect(within(staff()).getByText(/Все статусы присутствия/)).toBeTruthy();
  });
});

describe("admin assignment outcomes", () => {
  it.each([true, false])("uses the server deferred=%s result and rejects duplicate mutations", async delayed => {
    const hold = deferred();
    const calls = network(({ url }) => url.pathname.endsWith("/assign") ? hold.promise : undefined);
    render(<AdminPanel {...props} />); open();
    const dialog = await pickFromQueue();
    fireEvent.click(await within(dialog).findByRole("button", { name: /Сотрудник 1 · Вы/ }));
    const submit = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Назначить" });
    fireEvent.click(submit); fireEvent.click(submit);
    await waitFor(() => expect(calls.filter(call => call.url.pathname.endsWith("/assign"))).toHaveLength(1));
    expect(submit.disabled).toBe(true);
    await act(async () => hold.resolve(json({ deferred: delayed, assignee_id: delayed ? null : self, pending_assignee_id: delayed ? self : null })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(delayed ? /Передача отложена для Сотрудник 1/ : /Обращение назначено: Сотрудник 1/)).toBeTruthy();
    expect(screen.queryByText("Назначение сохранено")).toBeNull();
    if (delayed) expect(screen.queryByText(/Обращение назначено:/)).toBeNull();
  });
  it.each(["priority", "assign"])("keeps priority and target after a %s failure and retries only unfinished writes", async endpoint => {
    let fail = true;
    const calls = network(({ url }) => fail && url.pathname.endsWith(`/${endpoint}`) ? json({ error: { message: "Назначение отклонено" } }, 409) : undefined);
    render(<AdminPanel {...props} />); open();
    const dialog = await pickFromQueue();
    fireEvent.click(await within(dialog).findByRole("button", { name: /Сотрудник 1 · Вы/ }));
    fireEvent.change(within(dialog).getByLabelText("Приоритет чата"), { target: { value: "HIGH" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Назначить" }));
    await within(dialog).findByText("Назначение отклонено");
    expect(within(dialog).getByLabelText<HTMLSelectElement>("Приоритет чата").value).toBe("HIGH");
    expect(within(dialog).getByRole("button", { name: /Сотрудник 1 · Вы/, pressed: true })).toBeTruthy();
    fail = false; fireEvent.click(within(dialog).getByRole("button", { name: "Назначить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter(call => call.init.method === "PATCH")).toHaveLength(endpoint === "priority" ? 2 : 1);
    expect(calls.filter(call => call.init.method === "POST")).toHaveLength(endpoint === "priority" ? 1 : 2);
    expect(JSON.parse(String(calls.find(call => call.init.method === "POST")!.init.body))).toEqual({ assignee_id: self });
  });
  it("blocks offline candidates and rechecks account eligibility before writing", async () => {
    let gone = false;
    const calls = network(({ url }) => gone && url.searchParams.get("operator_id") === self ? json({ items: [], total: 0, has_more: false }) : undefined);
    render(<AdminPanel {...props} />); open();
    const dialog = await pickFromQueue();
    await within(dialog).findByRole("button", { name: /Сотрудник 1 · Вы/ });
    expect(within(dialog).queryByRole("button", { name: /Сотрудник 5 / })).toBeNull();
    fireEvent.click(within(dialog).getByLabelText("Показывать офлайн"));
    expect((await within(dialog).findByRole<HTMLButtonElement>("button", { name: /Сотрудник 5 / })).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: /Сотрудник 1 · Вы/ })); gone = true;
    fireEvent.click(within(dialog).getByRole("button", { name: "Назначить" }));
    await within(dialog).findByText(/Сотрудник больше не доступен/);
    expect(calls.some(call => call.init.method === "POST" || call.init.method === "PATCH")).toBe(false);
  });
  it("clears the distribution scope on forbidden assignment rather than keeping cached staff or tickets", async () => {
    network(({ url }) => url.pathname.endsWith("/assign") ? json({ error: { message: "Denied" } }, 403) : undefined);
    render(<AdminPanel {...props} />); open();
    const dialog = await pickFromQueue();
    fireEvent.click(await within(dialog).findByRole("button", { name: /Сотрудник 1 · Вы/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Назначить" }));
    await screen.findByRole("heading", { name: "Доступ запрещён" });
    expect(document.body.textContent).not.toContain(people[0].email); expect(document.body.textContent).not.toContain(unassigned[0].ticket_id);
  });
});

describe("transfer popover", () => {
  it("transfers an inline chat to a searched operator with load, presence and the full ticket id", async () => {
    const calls = network(({ url }) => url.pathname.endsWith("/assign") ? json({ deferred: false, assignee_id: uuid(2), pending_assignee_id: null }) : undefined);
    render(<AdminPanel {...props} />); open();
    const own = await screen.findByRole("article", { name: "Оператор Сотрудник 1" });
    fireEvent.click(within(own).getAllByRole("button", { name: "Передать" })[1]);
    const dialog = screen.getByRole("dialog", { name: "Передать обращение" });
    expect(within(dialog).getByText(assigned[1].ticket_id)).toBeTruthy();
    expect(within(dialog).getByText(/сейчас у Сотрудник 1/)).toBeTruthy();
    const current = await within(dialog).findByRole<HTMLButtonElement>("button", { name: /Сотрудник 1 · Вы/ });
    expect(current.disabled).toBe(true);
    expect(current.textContent).toContain("Текущий исполнитель");
    expect(current.getAttribute("aria-label")).toContain("Назначено: 45 / лимит: 17");
    expect(within(dialog).getByRole("button", { name: /^Сотрудник 3 ·/ }).textContent).toContain("Активен");
    expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Передать" }).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Поиск сотрудника"), { target: { value: "Сотрудник 2" } });
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: /^Сотрудник 3 ·/ })).toBeNull());
    expect(calls.some(call => call.url.searchParams.get("search") === "Сотрудник 2" && call.url.searchParams.get("tickets_limit") === "1")).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: /^Сотрудник 2 ·/ }));
    expect(within(dialog).getByText(/Получатель: Сотрудник 2/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Передать" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Обращение передано: Сотрудник 2.")).toBeTruthy();
    const post = calls.find(call => call.init.method === "POST")!;
    expect(post.url.pathname).toBe(`/api/v1/operator/tickets/${assigned[1].ticket_id}/assign`);
    expect(JSON.parse(String(post.init.body))).toEqual({ assignee_id: uuid(2) });
  });
  it("opens from a card click, marks the card selected and closes on Escape or cancel without writing", async () => {
    const calls = network(); render(<AdminPanel {...props} />); open();
    await within(queue()).findByText(unassigned[0].ticket_id);
    const card = within(queue()).getByText(unassigned[2].ticket_id).closest<HTMLElement>(".adist-chat")!;
    fireEvent.click(card);
    const dialog = screen.getByRole("dialog", { name: "Назначить обращение" });
    expect(card.getAttribute("data-selected")).toBe("true");
    expect(within(dialog).getByText(unassigned[2].ticket_id)).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(card.getAttribute("data-selected")).toBeNull();
    fireEvent.click(card);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.some(call => call.init.method && call.init.method !== "GET")).toBe(false);
    expect(document.body.textContent).not.toContain("UTC+3");
  });
});
