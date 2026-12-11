import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./AdminPanel";

const id = "11111111-1111-1111-1111-111111111111";
const otherId = "22222222-2222-2222-2222-222222222222";
const operator = { operator_id: id, display_name: "Анна Длиннаяфамилия", name: "Анна Длиннаяфамилия", email: "anna@example.test", role: "ADMIN", is_active: true, presence_status: "ACTIVE", max_active_tickets: 5, avg_rating: 4.5 };
const other = { ...operator, operator_id: otherId, display_name: "Другой сотрудник", name: "Другой сотрудник", email: "other@example.test", role: "OPERATOR" };
const ticket = { ticket_id: id, conversation_id: otherId, status: "OPEN", user_id: otherId, user_name: "Пользователь", priority: "NORMAL", assignee_id: null, pending_assignee_id: null };
const props = { auth: { token: "auth" }, selfId: id, role: "ADMIN" as const, onRoleChange: vi.fn() };
const queuePage = { tickets: [ticket], counts: { mine: 0, mine_all: 0, working: 0, waiting: 0, invited: 0, queue: 1, unassigned: 1, ai: 0 }, has_more: false, next_offset: null };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
type Call = { url: URL; init: RequestInit };
function network(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init }; calls.push(call);
    const custom = override?.(call); if (custom !== undefined) return custom;
    const path = call.url.pathname;
    if (path.endsWith("/team/overview")) {
      const items = [operator, other].filter(item => !call.url.searchParams.get("operator_id") || item.operator_id === call.url.searchParams.get("operator_id")).map(item => ({ operator: { ...item, open_tickets: 0 }, tickets: { items: [], limit: 20, offset: 0, total: 0, has_more: false } }));
      return json({ items, limit: 25, offset: 0, total: items.length, has_more: false });
    }
    if (path.endsWith("/queue")) return json(queuePage);
    if (path.endsWith("/overview")) return json({ tickets: 42, active_operators: 2 });
    if (path.endsWith("/operators")) return json({ operators: [operator, other] });
    if (path.endsWith("/colleagues")) return json({ colleagues: [operator, other] });
    if (path.endsWith("/tickets")) return json({ tickets: [ticket] });
    if (path.endsWith("/categories")) return json({ categories: [] });
    if (path.endsWith("/tags")) return json({ tags: [] });
    if (path.endsWith("/presence")) return json({ ACTIVE: 3600, LUNCH: 60, BREAK: 0, OFFLINE: 0, days: 0 });
    if (path.includes("/stats/operator/")) return json({ chats: 12, avg_rating: 4.5, ratings_count: 5, sla_breached: 3, ratings: [], breach_events: [] });
    if (path.endsWith("/stats/ai")) return json({ avg_rating: 3.5, ratings_count: 6, handoffs: 20, chats_closed: 900, chats_no_handoff: 880, ratings: [] });
    if (path.endsWith("/stats/total")) return json({ chats_total: 1000, chats_open: 100, chats_closed: 900, avg_rating: 4, ratings_count: 30 });
    if (path.endsWith("/reviews")) return json({ items: [], has_more: false, next_cursor: null, summary: { support: { count: 0, average: null, with_text: 0 }, interaction: { count: 0, average: null, with_text: 0 } } });
    if (path.endsWith("/audit")) return json({ entries: [], has_more: false, next_cursor: null });
    throw new Error(`Unexpected ${path}`);
  }));
  vi.stubGlobal("WebSocket", vi.fn());
  return calls;
}
function navigate(name: string) { fireEvent.click(within(screen.getByRole("navigation", { name: "Разделы панели" })).getByRole("button", { name })); }
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("admin section lifecycle", () => {
  it("fetches only overview on mount, then only each active resource, with idle persistent registers and no sockets", async () => {
    const calls = network(); render(<StrictMode><AdminPanel {...props} /></StrictMode>);
    await screen.findByText("42");
    expect(calls.map(call => call.url.pathname)).toEqual(["/api/v1/admin/overview"]);
    navigate("Отзывы и оценки"); navigate("Аудит");
    expect(calls).toHaveLength(1);
    navigate("Категории"); await act(async () => {});
    expect(calls.at(-1)!.url.pathname).toBe("/api/v1/admin/categories");
    navigate("Теги"); await act(async () => {});
    expect(calls.at(-1)!.url.pathname).toBe("/api/v1/admin/tags");
    navigate("Статистика"); await screen.findByRole("button", { name: /Анна Длиннаяфамилия/ });
    expect(calls.at(-1)!.url.pathname).toBe("/api/v1/admin/stats/operators");
    expect(calls.at(-1)!.url.searchParams.get("summary_only")).toBe("true");
    expect(calls).toHaveLength(4);
    expect(WebSocket).not.toHaveBeenCalled();
  });
  it("retains review and audit drafts and scroll while hidden, reconciles invalidations once, and resets on token change", async () => {
    const calls = network(); const view = render(<AdminPanel {...props} />);
    await screen.findByText("42"); navigate("Отзывы и оценки");
    fireEvent.change(screen.getByLabelText("Пользователь"), { target: { value: "anna" } });
    fireEvent.click(screen.getByRole("button", { name: "Найти" }));
    await screen.findByText("Отзывы по заданным фильтрам не найдены.");
    const reviews = screen.getByRole("region", { name: "Реестр отзывов" });
    const scroll = reviews.querySelector<HTMLDivElement>(".arx-scroll")!;
    scroll.scrollTop = 180; fireEvent.scroll(scroll);
    fireEvent.change(screen.getByLabelText("Пользователь"), { target: { value: "unsent draft" } });
    navigate("Аудит"); fireEvent.change(screen.getByLabelText("Действие"), { target: { value: "ticket.closed" } });
    const before = calls.length;
    view.rerender(<AdminPanel {...props} ratingInvalidation={10} />);
    expect(calls).toHaveLength(before);
    expect(reviews.hidden).toBe(true);
    navigate("Отзывы и оценки");
    await waitFor(() => expect(calls).toHaveLength(before + 1));
    expect(calls.at(-1)!.url.searchParams.get("user")).toBe("anna");
    expect(screen.getByLabelText<HTMLInputElement>("Пользователь").value).toBe("unsent draft");
    expect(scroll.scrollTop).toBe(180);
    navigate("Аудит"); expect(screen.getByLabelText<HTMLInputElement>("Действие").value).toBe("ticket.closed");
    view.rerender(<AdminPanel {...props} auth={{ token: "different" }} />);
    expect(screen.queryByRole("region", { name: "Реестр аудита" })).toBeNull();
    navigate("Аудит"); expect(screen.getByLabelText<HTMLInputElement>("Действие").value).toBe("");
    expect(WebSocket).not.toHaveBeenCalled();
  });
  it("defers hidden employee ratings and safely leaves employees after loss of ADMIN", async () => {
    const calls = network(); const view = render(<AdminPanel {...props} />);
    navigate("Сотрудники"); await screen.findByRole("row", { name: /anna@example/ });
    navigate("Отзывы и оценки"); const before = calls.length;
    view.rerender(<AdminPanel {...props} ratingInvalidation={4} />); expect(calls).toHaveLength(before);
    navigate("Сотрудники"); await waitFor(() => expect(calls).toHaveLength(before + 1));
    view.rerender(<AdminPanel {...props} role="SUPERVISOR" />);
    expect(screen.queryByRole("button", { name: "Сотрудники" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Роль/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Обзор" }).getAttribute("aria-current")).toBe("page");
    navigate("Статистика"); expect(await screen.findByRole("button", { name: /Анна/ })).toBeTruthy();
    expect(calls.filter(call => call.init.method && call.init.method !== "GET")).toHaveLength(0);
  });
  it("deduplicates distribution polling, aborts when hidden and never polls other sections", async () => {
    vi.useFakeTimers(); const hold = deferred(); let pause = true;
    const calls = network(({ url }) => url.pathname.endsWith("/queue") && pause ? hold.promise : undefined);
    await act(async () => { render(<AdminPanel {...props} />); });
    await act(async () => { navigate("Распределение"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(calls.filter(call => call.url.pathname.endsWith("/queue"))).toHaveLength(1);
    const old = calls.find(call => call.url.pathname.endsWith("/queue"))!;
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(old.init.signal?.aborted).toBe(true);
    pause = false;
    await act(async () => { hold.resolve(json({ tickets: [] })); await vi.advanceTimersByTimeAsync(20000); });
    expect(calls.filter(call => call.url.pathname.endsWith("/queue"))).toHaveLength(1);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(calls.filter(call => call.url.pathname.endsWith("/queue"))).toHaveLength(2);
    await act(async () => { navigate("Обзор"); });
    const count = calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(calls).toHaveLength(count);
  });
});

describe("admin access scopes", () => {
  it.each(["load", "mutation", "stats"])("purges all cached and hidden data after a forbidden %s and checks the authoritative role", async kind => {
    let denied = false;
    const onRoleChange = vi.fn();
    const calls = network(({ url, init }) => {
      if (url.pathname === "/api/v1/operator/me") return json({ ...operator, role: "SUPERVISOR" });
      if (denied && (kind === "load" && url.pathname === "/api/v1/admin/operators" || kind === "mutation" && init.method === "PATCH" || kind === "stats" && url.pathname.includes("/stats/operator/"))) return json({ error: { message: "Forbidden" } }, 403);
    });
    const view = render(<AdminPanel {...props} onRoleChange={onRoleChange} />);
    navigate("Сотрудники"); await screen.findByRole("row", { name: /anna@example/ });
    if (kind === "stats") {
      navigate("Статистика"); fireEvent.click(await screen.findByRole("button", { name: /Анна/ }));
      await within(screen.getByRole("region", { name: "Статистика поддержки" })).findByText("5 оценок");
    }
    denied = true;
    if (kind === "mutation") {
      const input = screen.getByLabelText(`Лимит обращений ${other.email}`);
      fireEvent.change(input, { target: { value: "8" } }); fireEvent.blur(input);
    } else view.rerender(<AdminPanel {...props} onRoleChange={onRoleChange} ratingInvalidation={1} />);
    await screen.findByRole("heading", { name: "Доступ запрещён" });
    expect(document.body.textContent).not.toContain(operator.email);
    expect(document.querySelector(".ap-table")).toBeNull();
    expect(document.querySelector(".ast")).toBeNull();
    await waitFor(() => expect(onRoleChange).toHaveBeenCalledWith("SUPERVISOR"));
    expect(onRoleChange).toHaveBeenCalledTimes(1);
    expect(calls.filter(call => call.url.pathname === "/api/v1/operator/me")).toHaveLength(1);
    view.rerender(<AdminPanel {...props} role="SUPERVISOR" onRoleChange={onRoleChange} />);
    expect(screen.getByRole("button", { name: "Обзор" }).getAttribute("aria-current")).toBe("page");
    expect(document.querySelector(".ap-table")).toBeNull();
  });
  it.each([401, 403])("drops cached employee data on %s and stays blank if the role has not changed", async status => {
    let denied = false;
    const onRoleChange = vi.fn();
    network(({ url }) => url.pathname.endsWith("/me") ? json(operator) : denied && url.pathname === "/api/v1/admin/operators" ? new Response(null, { status }) : undefined);
    const view = render(<AdminPanel {...props} onRoleChange={onRoleChange} />);
    navigate("Сотрудники"); await screen.findByRole("row", { name: /anna@example/ });
    denied = true; view.rerender(<AdminPanel {...props} onRoleChange={onRoleChange} ratingInvalidation={1} />);
    await screen.findByRole("heading", { name: "Доступ запрещён" }); await act(async () => {});
    expect(onRoleChange).not.toHaveBeenCalled(); expect(document.body.textContent).not.toContain(operator.email);
    expect(screen.queryByRole("navigation")).toBeNull();
  });
  it("resets visited statistics, reviews and employees even when the token is unchanged on role change", async () => {
    const hold = deferred(); let pause = false;
    const calls = network(({ url }) => pause && url.pathname.includes("/stats/operator/") ? hold.promise : undefined);
    const view = render(<AdminPanel {...props} />);
    navigate("Сотрудники"); await screen.findByRole("row", { name: /anna@example/ });
    navigate("Отзывы и оценки"); fireEvent.change(screen.getByLabelText("Пользователь"), { target: { value: "secret draft" } });
    navigate("Статистика"); fireEvent.click(await screen.findByRole("button", { name: /Анна/ }));
    await screen.findByText("5 оценок"); pause = true;
    view.rerender(<AdminPanel {...props} ratingInvalidation={1} />); await act(async () => {});
    const pending = calls.filter(call => call.url.pathname.includes("/stats/operator/")).slice(-2);
    view.rerender(<AdminPanel {...props} role="SUPERVISOR" ratingInvalidation={1} />);
    expect(pending.every(call => call.init.signal?.aborted)).toBe(true);
    expect(document.querySelector(".ast, .arx, .ap-table")).toBeNull();
    await act(async () => hold.resolve(json({ error: { message: "stale forbidden" } }, 403)));
    expect(screen.queryByRole("heading", { name: "Доступ запрещён" })).toBeNull();
    navigate("Отзывы и оценки"); expect(screen.getByLabelText<HTMLInputElement>("Пользователь").value).toBe("");
  });
});

describe("admin mutations", () => {
  it("does not let a delayed presence poll overwrite a successful employee mutation", async () => {
    vi.useFakeTimers(); const hold = deferred(); let polling = false;
    const calls = network(({ url, init }) => {
      if (url.pathname === "/api/v1/admin/operators" && polling) return hold.promise;
      if (url.pathname.endsWith("/limit")) return json({ ...other, max_active_tickets: JSON.parse(String(init.body)).max_active_tickets });
    });
    await act(async () => { render(<AdminPanel {...props} />); });
    await act(async () => { navigate("Сотрудники"); });
    const input = screen.getByLabelText<HTMLInputElement>(`Лимит обращений ${other.email}`);
    const row = input.closest("tr");
    polling = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(calls.filter(call => call.url.pathname === "/api/v1/admin/operators")).toHaveLength(2);
    await act(async () => { fireEvent.change(input, { target: { value: "9" } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(input.value).toBe("9");
    await act(async () => hold.resolve(json({ operators: [operator, other] })));
    expect(input.value).toBe("9"); expect(input.closest("tr")).toBe(row);
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("opens an explicit confirmation dialog, keeps reassignment and error on failure, and posts the existing endpoint once", async () => {
    let fail = true; const hold = deferred();
    const calls = network(({ url, init }) => url.pathname.endsWith("/deactivate") ? fail ? hold.promise : json({ ...other, is_active: false, reassign_to: JSON.parse(String(init.body)).reassign_to }) : undefined);
    render(<AdminPanel {...props} />); navigate("Сотрудники");
    const opener = await screen.findByRole("button", { name: `Отключить ${other.email}` });
    expect(screen.queryByRole("combobox", { name: /Кому переназначить/ })).toBeNull();
    expect(screen.queryByRole("button", { name: `Отключить ${operator.email}` })).toBeNull();
    opener.focus(); fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Отключение сотрудника" });
    const select = within(dialog).getByRole<HTMLSelectElement>("combobox");
    fireEvent.change(select, { target: { value: id } });
    const submit = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Подтвердить отключение" });
    fireEvent.click(submit); fireEvent.click(submit);
    expect(submit.disabled).toBe(true); expect(within(dialog).getByRole("status").textContent).toBe("Сохраняем…");
    expect(calls.filter(call => call.url.pathname.endsWith("/deactivate"))).toHaveLength(1);
    await act(async () => hold.resolve(json({ error: { message: "Переназначение отклонено" } }, 409)));
    expect(within(dialog).getByRole("alert").textContent).toContain("Переназначение отклонено");
    expect(select.value).toBe(id); expect(submit.disabled).toBe(false);
    fail = false; fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = calls.filter(call => call.url.pathname.endsWith("/deactivate"));
    expect(writes[1].init.method).toBe("POST");
    expect(JSON.parse(String(writes[1].init.body))).toEqual({ reassign_to: id });
    expect(await screen.findByText("Отключён")).toBeTruthy();
  });
  it("changes an employee status optimistically, disables controls while saving and reverts with an error", async () => {
    let fail = true; const hold = deferred();
    const calls = network(({ url, init }) => {
      if (!url.pathname.endsWith("/status")) return undefined;
      if (fail) return hold.promise;
      return json({ ...other, presence_status: JSON.parse(String(init.body)).status });
    });
    render(<AdminPanel {...props} />); navigate("Сотрудники");
    const select = await screen.findByLabelText<HTMLSelectElement>(`Статус ${other.email}`);
    expect([...select.options].map(option => option.textContent)).toEqual(["Активен", "Обед", "Перерыв", "Офлайн"]);
    const deactivate = screen.getByRole("button", { name: `Отключить ${other.email}` });
    expect(deactivate.getAttribute("title")).toBe("Отключить учётную запись: сотрудник не сможет войти, его открытые обращения будут переданы выбранному оператору");
    fireEvent.change(select, { target: { value: "LUNCH" } });
    expect(select.value).toBe("LUNCH"); expect(select.disabled).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>(`Статус ${operator.email}`).disabled).toBe(true);
    const write = calls.find(call => call.url.pathname === `/api/v1/admin/operators/${otherId}/status`)!;
    expect(write.init.method).toBe("PUT"); expect(JSON.parse(String(write.init.body))).toEqual({ status: "LUNCH" });
    await act(async () => hold.resolve(json({ error: { message: "Сервер недоступен" } }, 503)));
    expect(screen.getByRole("alert").textContent).toContain("Не удалось изменить статус сотрудника «Другой сотрудник»");
    expect(select.value).toBe("ACTIVE"); expect(select.disabled).toBe(false);
    fail = false; fireEvent.change(select, { target: { value: "BREAK" } });
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe("BREAK");
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("validates integer limits, retains failed drafts, and keeps role callbacks and endpoints", async () => {
    let fail = true;
    const calls = network(({ url, init }) => {
      if (url.pathname.endsWith("/limit")) return fail ? json({ error: { message: "Лимит отклонён" } }, 409) : json({ ...other, max_active_tickets: JSON.parse(String(init.body)).max_active_tickets });
      if (url.pathname.endsWith("/role")) return json({ ...operator, role: "SUPERVISOR" });
    });
    const onRoleChange = vi.fn(); render(<AdminPanel {...props} onRoleChange={onRoleChange} />); navigate("Сотрудники");
    const input = await screen.findByLabelText<HTMLInputElement>(`Лимит обращений ${other.email}`);
    fireEvent.change(input, { target: { value: "2.5" } }); fireEvent.blur(input);
    expect(screen.getByRole("alert").textContent).toContain("целым числом");
    expect(calls.some(call => call.url.pathname.endsWith("/limit"))).toBe(false);
    fireEvent.change(input, { target: { value: "9" } }); fireEvent.blur(input);
    await screen.findByText("Лимит отклонён"); expect(input.value).toBe("9");
    fail = false; fireEvent.blur(input); await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(calls.find(call => call.url.pathname.endsWith("/limit"))!.init.method).toBe("PATCH");
    fireEvent.change(screen.getByLabelText(`Роль ${operator.email}`), { target: { value: "SUPERVISOR" } });
    await waitFor(() => expect(onRoleChange).toHaveBeenCalledWith("SUPERVISOR"));
  });
  it("reloads the canonical in-use category and every child theme, clearing stale edits", async () => {
    const parent = { category_id: id, name: "Категория с обращением", parent_id: null, is_active: true };
    const children = [1, 2, 3].map(index => ({ category_id: `${otherId}-${index}`, name: `Тема ${index}`, parent_id: id, is_active: true }));
    let deleted = false;
    const calls = network(({ url, init }) => {
      if (url.pathname.endsWith("/categories")) return json({ categories: [parent, ...children].map(item => deleted ? { ...item, is_active: false } : item) });
      if (url.pathname.endsWith(`/categories/${id}`) && init.method === "DELETE") { deleted = true; return json({ deleted: false, deactivated: true }); }
    });
    render(<AdminPanel {...props} />); navigate("Категории");
    fireEvent.click(await screen.findByRole("button", { name: /^Категория с обращением/ }));
    const editor = screen.getByRole("region", { name: "Редактор категории" });
    fireEvent.change(within(editor).getByLabelText("Название"), { target: { value: "Несохранённая категория" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Удалить" })); fireEvent.click(within(editor).getByRole("button", { name: "Да, удалить" }));
    await waitFor(() => expect(calls.filter(call => call.url.pathname.endsWith("/categories") && call.init.method === "GET")).toHaveLength(2));
    await screen.findByText("Категория используется в обращениях — она отключена и скрыта из выбора");
    fireEvent.click(screen.getByRole("button", { name: "Развернуть «Категория с обращением»" }));
    const tree = screen.getByRole("tree");
    expect(within(tree).getAllByText("Отключена")).toHaveLength(4);
    expect(within(editor).getByLabelText<HTMLInputElement>("Название").value).toBe("Категория с обращением");
    expect(within(editor).getByLabelText<HTMLInputElement>("Название").disabled).toBe(true);
    expect(within(editor).getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
    expect(screen.queryByDisplayValue("Несохранённая категория")).toBeNull();
  });
  it("preserves directory drafts on failed creation and retains category and tag CRUD routes", async () => {
    const category = { category_id: id, name: "Доступ", parent_id: null, is_active: true };
    const tag = { tag_id: otherId, name: "Срочно", is_active: true };
    let fail = true;
    const calls = network(({ url, init }) => {
      if (url.pathname.endsWith("/categories") && init.method === "POST") return fail ? json({ error: { message: "Название занято" } }, 409) : json(category);
      if (url.pathname.endsWith(`/categories/${id}`) && init.method === "DELETE") return json({ deleted: false, deactivated: true });
      if (url.pathname.endsWith("/tags") && init.method === "POST") return json(tag);
      if (url.pathname.endsWith(`/tags/${otherId}`) && init.method === "PUT") return json({ ...tag, name: "Обновлён" });
      if (url.pathname.endsWith(`/tags/${otherId}/deactivate`)) return json({});
      if (url.pathname.endsWith(`/tags/${otherId}`) && init.method === "DELETE") return url.searchParams.has("force") ? json({ links_removed: 2 }) : json({ error: { message: "Требуется принудительное удаление" } }, 409);
    });
    render(<AdminPanel {...props} />); navigate("Категории");
    fireEvent.click(await screen.findByRole("button", { name: "Новая категория" }));
    fireEvent.change(screen.getByLabelText("Название категории"), { target: { value: "Доступ" } }); fireEvent.click(screen.getByRole("button", { name: "Создать" }));
    await screen.findByText("Название занято"); expect(screen.getByLabelText<HTMLInputElement>("Название категории").value).toBe("Доступ");
    fail = false; fireEvent.click(screen.getByRole("button", { name: "Создать" })); await screen.findByRole("button", { name: /Доступ/ });
    expect(JSON.parse(String(calls.filter(call => call.init.method === "POST").at(-1)!.init.body))).toEqual({ name: "Доступ", parent_id: null });
    fireEvent.click(screen.getByRole("button", { name: "Удалить" })); fireEvent.click(screen.getByRole("button", { name: "Да, удалить" }));
    await screen.findByText("Категория используется в обращениях — она отключена и скрыта из выбора");
    navigate("Теги"); fireEvent.change(screen.getByLabelText("Название тега"), { target: { value: "Срочно" } }); fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await screen.findByText("Срочно"); fireEvent.click(screen.getByRole("button", { name: "Изменить" })); fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Обновлён" } }); fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await screen.findByText("Обновлён"); fireEvent.click(screen.getByRole("button", { name: "Отключить" })); await screen.findByText("Отключён");
    vi.spyOn(window, "confirm").mockReturnValue(true); fireEvent.click(screen.getByRole("button", { name: "Удалить" })); await screen.findByText(/снят с 2 обращений/);
    expect(calls.filter(call => call.init.method === "DELETE" && call.url.pathname.includes("/tags/")).map(call => call.url.search)).toEqual(["", "?force=true"]);
  });
  it("preserves distribution priority and assignment endpoints with deferred targets", async () => {
    const calls = network(({ url }) => url.pathname.endsWith("/assign") ? json({ deferred: true, assignee_id: id, pending_assignee_id: otherId }) : url.pathname.endsWith("/priority") ? json({ ...ticket, priority: "HIGH" }) : undefined);
    render(<AdminPanel {...props} />); navigate("Распределение");
    fireEvent.click(await screen.findByRole("button", { name: "Назначить" }));
    const dialog = screen.getByRole("dialog", { name: "Назначить обращение" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Другой сотрудник/ }));
    fireEvent.change(within(dialog).getByLabelText("Приоритет чата"), { target: { value: "HIGH" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Назначить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = calls.filter(call => call.init.method !== "GET");
    expect(writes.map(call => [call.url.pathname, call.init.method, JSON.parse(String(call.init.body))])).toEqual([
      [`/api/v1/operator/tickets/${id}/priority`, "PATCH", { priority: "HIGH" }],
      [`/api/v1/operator/tickets/${id}/assign`, "POST", { assignee_id: otherId }],
    ]);
  });
});

describe("admin statistics semantics", () => {
  it("keeps failed statistics local, retries without losing the picker and reconciles only once after hidden invalidations", async () => {
    const hold = deferred(); let fail = true;
    const calls = network(({ url }) => url.pathname.includes("/stats/operator/") && !url.pathname.endsWith("/presence") && fail ? hold.promise : undefined);
    const view = render(<AdminPanel {...props} />); navigate("Статистика");
    fireEvent.click(await screen.findByRole("button", { name: /Анна Длиннаяфамилия/ }));
    const search = screen.getByPlaceholderText<HTMLInputElement>("Поиск: ФИО, логин или почта");
    fireEvent.change(search, { target: { value: "Анна" } });
    const card = within(screen.getByRole("region", { name: "Статистика поддержки" })).getByText("Рейтинг оператора").closest("article")!;
    expect(within(card).getByText("Нет данных")).toBeTruthy();
    await act(async () => hold.resolve(json({ error: { message: "Статистика недоступна" } }, 503)));
    expect(screen.getByRole("alert").textContent).toContain("Статистика недоступна");
    expect(search.value).toBe("Анна"); expect(within(card).getByText("Нет данных")).toBeTruthy();
    fail = false; fireEvent.click(screen.getByRole("button", { name: "Повторить" })); await within(card).findByText("4,5/5");
    navigate("Отзывы и оценки"); const before = calls.length;
    view.rerender(<AdminPanel {...props} ratingInvalidation={8} />);
    view.rerender(<AdminPanel {...props} ratingInvalidation={9} />);
    expect(calls).toHaveLength(before);
    navigate("Статистика"); await waitFor(() => expect(calls).toHaveLength(before + 3));
    await waitFor(() => expect(screen.queryByText("Обновляем данные…")).toBeNull());
    expect(search.value).toBe("Анна");
    expect(calls.slice(before).filter(call => call.url.pathname.includes("/stats/operator/") && !call.url.pathname.endsWith("/presence"))).toHaveLength(1);
  });
  it("shares the period, requests scalar summaries, has no per-operator reviews link, and preserves the picker", async () => {
    const calls = network(); render(<AdminPanel {...props} />); navigate("Статистика");
    fireEvent.click(await screen.findByRole("button", { name: /Анна Длиннаяфамилия/ }));
    fireEvent.click(screen.getByRole("button", { name: "За месяц" }));
    fireEvent.change(screen.getByLabelText("Месяц показателей"), { target: { value: "2024-02" } });
    await waitFor(() => expect(calls.some(call => call.url.search === "?period=month&month=2024-02&summary_only=true")).toBe(true));
    expect(calls.some(call => call.url.pathname.endsWith("/presence") && call.url.search === "?period=month&month=2024-02")).toBe(true);
    expect(screen.getByRole("button", { name: /Другой сотрудник/ })).toBeTruthy();
    expect(screen.getByText(/Не число лично закрытых/)).toBeTruthy();
    expect(screen.queryByText(/активной работы в день/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Отзывы сотрудника/ })).toBeNull();
    expect(document.querySelector(".ast-link")).toBeNull();
    expect(document.body.textContent).not.toContain("UTC+3");
    navigate("Статистика"); expect(screen.getByLabelText<HTMLInputElement>("Месяц показателей").value).toBe("2024-02");
    expect(calls.some(call => call.url.pathname.endsWith("/dialogs"))).toBe(false);
  });
  it("loads AI and total separately and never presents arithmetic as AI-resolved metrics", async () => {
    const calls = network(); render(<AdminPanel {...props} />); navigate("Статистика");
    fireEvent.click(screen.getByRole("button", { name: "ИИ-бот" })); await screen.findByText("6 оценок ИИ");
    expect(calls.find(call => call.url.pathname.endsWith("/stats/ai"))!.url.searchParams.get("summary_only")).toBe("true");
    expect(screen.getByText("ИИ-бот · за всё время")).toBeTruthy();
    expect(screen.getByText("Диалоги с принятой передачей оператору")).toBeTruthy();
    expect(screen.queryByText("880")).toBeNull(); expect(screen.queryByText("900")).toBeNull();
    expect(calls.some(call => call.url.pathname.endsWith("/stats/total"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Вся поддержка" })); await screen.findByText("900");
    expect(screen.getByText("Открыто сейчас")).toBeTruthy(); expect(screen.getByText("Завершённые за всё время")).toBeTruthy();
  });
});
