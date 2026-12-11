import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import HistoryWorkspace from "./HistoryWorkspace";
import { emptyHistoryFilters, historyQuery, historyReportHtml, meaningfulHistoryFilters, validateHistoryFilters, type HistoryDetail, type HistoryMessagePage } from "./history-api";
import type { Message, Ticket } from "./workspace-model";
import { formatMoscow } from "./moscow-time";
import historyStyles from "./HistoryWorkspace.css?raw";
import teamStyles from "./TeamsWorkspace.css?raw";

const first: Ticket = { ticket_id: "11111111-1111-1111-1111-111111111111", conversation_id: "conversation-one", user_id: "user-one", user_name: "Анна Иванова", user_login: "anna.login", status: "OPEN", priority: "NORMAL", assignee_id: null, category_id: null, tags: [], created_at: "2026-11-10T10:00:00Z", updated_at: "2026-11-20T10:00:00Z" };
const second: Ticket = { ...first, ticket_id: "22222222-2222-2222-2222-222222222222", conversation_id: "conversation-two", user_id: "user-two", status: "CLOSED", user_name: "Борис Петров", user_login: "boris.login" };
const detail = (ticket: Ticket): HistoryDetail => ({ ...ticket, closed_at: null, resolved_at: null, rating: { score: 2, review: `Отзыв ${ticket.user_name}`, target: "OPERATOR", created_at: ticket.created_at, reviewed_at: null } });
const message = (sequence: number, ticket = first): Message => ({ message_id: `${ticket.ticket_id}-${sequence}`, sequence_no: sequence, author_type: "USER", author_name: ticket.user_name, text: `Сообщение ${sequence} ${ticket.user_name}`, created_at: `2026-11-10T10:${String(sequence % 60).padStart(2, "0")}:00Z` });
const page = (messages: Message[], before: number | null = null): HistoryMessagePage => ({ messages, message_page: { before_sequence: before, has_more: before !== null, limit: 100 } });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
type Call = { url: URL; init: RequestInit };
function network(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init };
    calls.push(call);
    const intercepted = override?.(call);
    if (intercepted !== undefined) return intercepted;
    const path = call.url.pathname;
    if (path.endsWith("/colleagues")) return json({ colleagues: [{ operator_id: "colleague", display_name: "Оператор", email: "op@test" }] });
    if (path.endsWith("/tickets")) return json({ tickets: [first, second], limit: 100, offset: 0, has_more: false });
    if (path.endsWith("/notes")) return json({ notes: [] });
    if (path.endsWith("/assignment-history") || path.endsWith("/sla-history")) return json({ events: [] });
    const ticket = path.includes(second.ticket_id) ? second : first;
    if (path.endsWith("/messages")) return json(page([message(1, ticket)]));
    if (path.endsWith("/file")) return new Response("image", { headers: { "Content-Type": "image/png" } });
    if (path.endsWith("/export.xlsx")) return new Response("excel", { headers: { "Content-Disposition": 'attachment; filename="history.csv"' } });
    if (path.endsWith("/export.json")) return json(report());
    return json(detail(ticket));
  }));
  return calls;
}
const results = () => screen.getByRole("region", { name: "Результаты истории" });
const exportTrigger = () => screen.getByRole<HTMLButtonElement>("button", { name: "Скачать выгрузку" });
function chooseExport(name: string) {
  fireEvent.click(exportTrigger());
  fireEvent.click(screen.getByRole("menuitem", { name }));
}
const columns = ["ID", "Статус", "Пользователь", "Оператор", "Создано", "Обновлено", "Закрыто", "Категория", "Тема"];
const report = (rows: string[][] = [[first.ticket_id, "Открыт", "<b>Анна</b> & \"Ко\"", "", "10.11.2026 13:00", "20.11.2026 13:00", "", "=Сеть", "VPN"]]) => ({ columns, rows, count: rows.length, truncated: false });
function stubPrint() {
  const printed: Document[] = [];
  const print = vi.fn(function (this: Window) { printed.push(this.document); });
  const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow")!;
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockImplementation(function (this: HTMLIFrameElement) {
    const view = descriptor.get!.call(this) as Window | null;
    if (view) { view.print = print.bind(view) as Window["print"]; view.focus = () => undefined; }
    return view;
  });
  return { print, printed };
}
const conversation = () => screen.getByRole("region", { name: "Историческая переписка" });
const details = () => screen.getByRole("complementary", { name: "Детали исторического обращения" });
async function select(ticket = first) {
  if (screen.queryByText("Укажите фильтры и нажмите «Найти».")) {
    fireEvent.change(screen.getByLabelText("Статус"), { target: { value: "OPEN" } });
    fireEvent.click(screen.getByText("Найти"));
  }
  fireEvent.click(await within(results()).findByRole("button", { name: new RegExp(ticket.ticket_id) }));
}

beforeEach(() => { URL.createObjectURL = vi.fn(() => "blob:history"); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("history query", () => {
  it.each(Array.from({ length: 15 }, (_, index) => index + 1))("accepts every independent or combined date/operator/status/user filter (mask %s)", mask => {
    const filters = { ...emptyHistoryFilters, ...(mask & 1 ? { from: "2026-11-10", to: "2026-11-10" } : {}), ...(mask & 2 ? { operator: "me" } : {}), ...(mask & 4 ? { status: "OPEN" as const } : {}), ...(mask & 8 ? { query: " Анна " } : {}) };
    expect(meaningfulHistoryFilters(filters)).toBe(true);
    expect(validateHistoryFilters(filters)).toBe("");
    expect(Object.fromEntries(historyQuery(filters, { mode: "global" }))).toEqual({
      ...(mask & 1 ? { created_from: "2026-11-09T21:00:00.000Z", created_to: "2026-11-10T21:00:00.000Z" } : {}),
      ...(mask & 2 ? { assignee: "me" } : {}), ...(mask & 4 ? { status: "OPEN" } : {}), ...(mask & 8 ? { user: "Анна" } : {}),
    });
  });
  it("combines exact user scope, exclusion, status, operator and an exclusive next-day bound", () => {
    const filters = { ...emptyHistoryFilters, from: "2026-11-10", to: "2026-11-11", status: "CLOSED" as const, operator: "me", query: " vpn ", searchType: "text" as const };
    const query = historyQuery(filters, { mode: "user", userId: "exact-id", excludeTicketId: "current-id" });
    expect(Object.fromEntries(query)).toEqual({ user_id: "exact-id", exclude_ticket_id: "current-id", status: "CLOSED", assignee: "me", text: "vpn", created_from: "2026-11-09T21:00:00.000Z", created_to: "2026-11-11T21:00:00.000Z" });
    expect(() => historyQuery(filters, { mode: "user" })).toThrow();
    for (const searchType of ["name", "login", "email"] as const) expect(historyQuery({ ...filters, searchType }, { mode: "global" }).get("user")).toBe("vpn");
    expect(historyQuery({ ...filters, searchType: "id" }, { mode: "global" }).get("q")).toBe("vpn");
  });
});

describe("stage3 history", () => {
  it("stays idle until explicit meaningful Find and reset aborts without querying", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.pathname.endsWith("/tickets") ? pending.promise : undefined);
    const view = render(<StrictMode><HistoryWorkspace token="token" mode="global" /></StrictMode>);
    expect(calls).toHaveLength(0);
    expect(exportTrigger().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "   " } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Найти" }).disabled).toBe(false);
    fireEvent.click(screen.getByText("Найти"));
    expect(screen.getByRole("alert").textContent).toBe("Укажите период или другой фильтр");
    expect(calls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "Анна" } });
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Найти"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url.pathname).toBe("/api/v1/operator/history/tickets");
    expect(calls[0].url.searchParams.get("limit")).toBe("50");
    fireEvent.click(screen.getByText("Сбросить"));
    expect(calls[0].init.signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json({ tickets: [first], next_cursor: null, has_more: false })));
    expect(within(results()).queryByText(first.user_name!)).toBeNull();
    expect(exportTrigger().disabled).toBe(true);
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    view.rerender(<HistoryWorkspace token="token" mode="global" />);
    expect(calls).toHaveLength(1);
  });

  it.each([false, true])("finds a calendar day without a name, with custom time %s, only after Apply and Find", async timed => {
    const calls = network();
    render(<HistoryWorkspace token="token" mode="global" />);
    fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
    const day = screen.getAllByRole("button").find(button => /^1 .+ \d{4} г\.$/.test(button.getAttribute("aria-label") || ""))!;
    fireEvent.click(day);
    const date = screen.getByLabelText<HTMLInputElement>("Начало").value;
    expect(screen.getByLabelText<HTMLInputElement>("Конец").value).toBe(date);
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Отмена"));
    fireEvent.click(screen.getByText("Найти"));
    expect(screen.getByRole("alert").textContent).toBe("Укажите период или другой фильтр");
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
    fireEvent.click(screen.getByRole("button", { name: day.getAttribute("aria-label")! }));
    if (timed) {
      fireEvent.change(screen.getByLabelText("Время начала"), { target: { value: "12:30" } });
      fireEvent.change(screen.getByLabelText("Время конца"), { target: { value: "12:45" } });
    }
    fireEvent.click(screen.getByText("Применить"));
    expect(calls).toHaveLength(0);
    expect(screen.getByLabelText<HTMLInputElement>("Поиск").value).toBe("");
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      created_from: new Date(`${date}T${timed ? "12:30" : "00:00"}:00+03:00`).toISOString(),
      created_to: new Date(Date.parse(`${date}T${timed ? "12:45" : "23:59"}:00+03:00`) + 60000).toISOString(),
      limit: "50",
    });
  });

  it.each(["operator", "status", "name", "combined"])("finds with %s filters only after an explicit click, without requiring a name or period", async kind => {
    const calls = network(({ url }) => url.pathname.endsWith("/history/operators") ? json({ operators: [], has_more: false, next_cursor: null }) : undefined);
    render(<HistoryWorkspace token="token" mode="global" />);
    const listCalls = () => calls.filter(call => call.url.pathname.endsWith("/tickets"));
    expect(calls).toHaveLength(0);
    if (kind === "operator" || kind === "combined") {
      fireEvent.focus(screen.getByRole("combobox", { name: "Оператор" }));
      fireEvent.click(await screen.findByRole("option", { name: "Только мои" }));
    }
    if (kind === "status" || kind === "combined") fireEvent.change(screen.getByLabelText("Статус"), { target: { value: "CLOSED" } });
    if (kind === "name" || kind === "combined") fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: " Анна " } });
    if (kind === "combined") {
      fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
      fireEvent.change(screen.getByLabelText("Начало"), { target: { value: "2026-11-10" } });
      fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "2026-11-10" } });
      fireEvent.click(screen.getByText("Применить"));
    }
    expect(listCalls()).toHaveLength(0);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Найти" }).disabled).toBe(false);
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(listCalls()).toHaveLength(1);
    expect(Object.fromEntries(listCalls()[0].url.searchParams)).toEqual({
      ...(kind === "operator" || kind === "combined" ? { assignee: "me" } : {}),
      ...(kind === "status" || kind === "combined" ? { status: "CLOSED" } : {}),
      ...(kind === "name" || kind === "combined" ? { user: "Анна" } : {}),
      ...(kind === "combined" ? { created_from: "2026-11-09T21:00:00.000Z", created_to: "2026-11-10T21:00:00.000Z" } : {}), limit: "50",
    });
  });

  it("clears the period to find all dates for a user, never automatically fetching an unfiltered list", async () => {
    const calls = network();
    render(<HistoryWorkspace token="token" mode="global" />);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "anna.login" } });
    fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
    fireEvent.change(screen.getByLabelText("Начало"), { target: { value: "2026-11-10" } });
    fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "2026-11-10" } });
    fireEvent.click(screen.getByText("Применить"));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.searchParams.get("user")).toBe("anna.login");
    expect(calls[0].url.searchParams.has("created_from")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
    fireEvent.click(screen.getByText("Очистить"));
    expect(calls).toHaveLength(1);
    expect(screen.getByLabelText<HTMLInputElement>("Поиск").value).toBe("anna.login");
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(calls).toHaveLength(2);
    expect(Object.fromEntries(calls[1].url.searchParams)).toEqual({ user: "anna.login", limit: "50" });
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "" } });
    expect(calls).toHaveLength(2);
    fireEvent.click(screen.getByText("Найти"));
    expect(screen.getByRole("alert").textContent).toBe("Укажите период или другой фильтр");
    fireEvent.click(screen.getByText("Сбросить"));
    await act(async () => {});
    expect(calls).toHaveLength(2);
  });

  it("requires full UUID in the ID filter and does not query draft changes", async () => {
    const calls = network();
    render(<HistoryWorkspace token="token" mode="global" />);
    fireEvent.change(screen.getByLabelText("Тип поиска"), { target: { value: "id" } });
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "11111111" } });
    fireEvent.click(screen.getByText("Найти"));
    expect(screen.getByRole("alert").textContent).toContain("полный UUID");
    expect(calls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: first.ticket_id } });
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(calls[0].url.searchParams.get("q")).toBe(first.ticket_id);
  });

  it("uses a single Moscow period with inclusive end minute and identical applied export filters", async () => {
    const calls = network();
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<HistoryWorkspace token="token" mode="global" />);
    fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
    fireEvent.change(screen.getByLabelText("Начало"), { target: { value: "2026-11-10" } });
    fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "2026-11-10" } });
    fireEvent.change(screen.getByLabelText("Время начала"), { target: { value: "12:30" } });
    fireEvent.change(screen.getByLabelText("Время конца"), { target: { value: "12:45" } });
    fireEvent.click(screen.getByText("Применить"));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "draft only" } });
    chooseExport("Excel (.xlsx)");
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const list = calls.find(call => call.url.pathname.endsWith("/tickets"))!.url.searchParams;
    const exported = calls.find(call => call.url.pathname.endsWith("/export.xlsx"))!;
    expect(exported.url.pathname).toBe("/api/v1/operator/history/tickets/export.xlsx");
    expect(Object.fromEntries(list)).toEqual({ created_from: "2026-11-10T09:30:00.000Z", created_to: "2026-11-10T09:46:00.000Z", limit: "50" });
    expect(Object.fromEntries(exported.url.searchParams)).toEqual({ ...Object.fromEntries(list), limit: "5000" });
  });

  it("shows export cap errors without downloading or silently truncating", async () => {
    network(({ url }) => url.pathname.endsWith("export.xlsx") ? json({ error: { code: "EXPORT_LIMIT_EXCEEDED", message: "Narrow filters" } }, 422) : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<HistoryWorkspace token="token" mode="global" />);
    await select();
    chooseExport("Excel (.xlsx)");
    expect((await screen.findByRole("alert")).textContent).toContain("более 5000");
    expect(download).not.toHaveBeenCalled();
  });

  it("reset clears selection and aborts a pending download", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.pathname.endsWith("export.xlsx") ? pending.promise : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<HistoryWorkspace token="token" mode="global" />);
    await select(); await screen.findByText(message(1).text);
    chooseExport("Excel (.xlsx)");
    fireEvent.click(screen.getByText("Сбросить"));
    expect(calls.find(call => call.url.pathname.endsWith("export.xlsx"))?.init.signal?.aborted).toBe(true);
    await act(async () => pending.resolve(new Response("file")));
    expect(download).not.toHaveBeenCalled();
    expect(screen.queryByText(message(1).text)).toBeNull();
    expect(exportTrigger().disabled).toBe(true);
  });

  it("retries one failed cursor, deduplicates append and preserves selection and scroll", async () => {
    let fail = true;
    const pending = deferred<Response>();
    const calls = network(({ url }) => {
      if (!url.pathname.endsWith("/tickets")) return;
      if (!url.searchParams.has("cursor")) return json({ tickets: [first], has_more: true, next_cursor: "page-two" });
      return fail ? json({ error: { message: "Page failed" } }, 503) : pending.promise;
    });
    render(<HistoryWorkspace token="token" mode="global" />);
    await select(); await screen.findByText(message(1).text);
    const scroll = results().querySelector(".hw-result-scroll")!;
    fireEvent.scroll(scroll, { target: { scrollTop: 157 } });
    fireEvent.click(screen.getByText("Загрузить ещё"));
    await within(results()).findByText("Page failed");
    fail = false;
    fireEvent.click(within(results()).getByText("Повторить"));
    fireEvent.click(screen.getByText("Загрузить ещё"));
    expect(calls.filter(call => call.url.searchParams.has("cursor"))).toHaveLength(2);
    await act(async () => pending.resolve(json({ tickets: [first, second], has_more: false, next_cursor: null })));
    expect(within(results()).getAllByText(first.user_name!)).toHaveLength(1);
    expect(within(results()).getByText(second.user_name!)).toBeTruthy();
    expect(within(results()).getByRole("button", { pressed: true }).textContent).toContain(first.ticket_id);
    expect(scroll.scrollTop).toBe(157);
    expect(screen.getByText(message(1).text)).toBeTruthy();
  });

  it("ignores stale cursor pages across filter, auth and hidden races", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.pathname.endsWith("/tickets") ? url.searchParams.has("cursor") ? pending.promise : json({ tickets: [first], has_more: true, next_cursor: "old-cursor" }) : undefined);
    const view = render(<HistoryWorkspace token="old-auth" mode="global" />);
    await select();
    fireEvent.click(screen.getByText("Загрузить ещё"));
    view.rerender(<HistoryWorkspace token="old-auth" mode="global" active={false} />);
    expect(calls.find(call => call.url.searchParams.has("cursor"))?.init.signal?.aborted).toBe(true);
    const count = calls.length;
    fireEvent.click(screen.getByText("Загрузить ещё"));
    expect(calls).toHaveLength(count);
    view.rerender(<HistoryWorkspace token="old-auth" mode="global" />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Загрузить ещё" }).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "new filters" } });
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    await act(async () => pending.resolve(json({ tickets: [second], has_more: false, next_cursor: null })));
    expect(within(results()).queryByText(second.user_name!)).toBeNull();
    view.rerender(<HistoryWorkspace token="new-auth" mode="global" />);
    expect(within(results()).queryByText(first.user_name!)).toBeNull();
    expect(screen.getByText("Укажите фильтры и нажмите «Найти».")).toBeTruthy();
  });

  it("requires scroll intent and real room for intersection loading and disconnects while hidden", async () => {
    const observers: { fire: () => void; disconnect: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      disconnect = vi.fn();
      observe = vi.fn();
      constructor(callback: IntersectionObserverCallback) { observers.push({ fire: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver), disconnect: this.disconnect }); }
    });
    const calls = network(({ url }) => url.pathname.endsWith("/tickets") ? json({ tickets: [first], has_more: true, next_cursor: `cursor-${calls.length}` }) : undefined);
    const view = render(<HistoryWorkspace token="token" mode="user" userId={first.user_id} />);
    await within(results()).findByText(first.user_name!);
    const root = results().querySelector(".hw-result-scroll")!;
    Object.defineProperties(root, { clientHeight: { configurable: true, value: 100 }, scrollHeight: { configurable: true, value: 1000 } });
    act(() => observers.at(-1)!.fire());
    fireEvent.wheel(root, { deltaY: 50 });
    fireEvent.scroll(root, { target: { scrollTop: 850 } });
    act(() => observers.at(-1)!.fire());
    expect(calls).toHaveLength(1);
    Object.defineProperty(root, "clientHeight", { configurable: true, value: 300 });
    act(() => observers.at(-1)!.fire());
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => {});
    act(() => observers.at(-1)!.fire());
    expect(calls).toHaveLength(2);
    const last = observers.at(-1)!;
    view.rerender(<HistoryWorkspace token="token" mode="user" userId={first.user_id} active={false} />);
    expect(last.disconnect).toHaveBeenCalled();
  });

  it.each(["user", "global"] as const)("reaches all 1051 tickets in %s mode with bounded windows and a mounted selection", async mode => {
    const tickets = Array.from({ length: 1051 }, (_, index) => index === 0 ? first : { ...first, ticket_id: `${String(index + 1).padStart(8, "0")}-1111-1111-1111-111111111111` });
    const calls = network(({ url }) => {
      if (!url.pathname.endsWith("/tickets")) return;
      const start = Number((url.searchParams.get("cursor") || "at-0").slice(3));
      return json({ tickets: tickets.slice(start, start + 50), has_more: start + 50 < tickets.length, next_cursor: start + 50 < tickets.length ? `at-${start + 50}` : null, limit: 50 });
    });
    const props = { token: "token", mode, userId: first.user_id, excludeTicketId: "origin" };
    const view = render(<HistoryWorkspace {...props} />);
    await select(); await screen.findByText(message(1).text);
    const messages = screen.getByLabelText("Сообщения истории");
    const sidebar = details();
    fireEvent.scroll(messages, { target: { scrollTop: 71 } });
    if (mode === "global") fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "unapplied draft" } });
    else expect(screen.queryByLabelText("Поиск")).toBeNull();
    const reached = new Set<string>();
    const capture = () => {
      const rows = results().querySelectorAll(".hw-result .ticket-id-value");
      expect(rows.length).toBeLessThanOrEqual(1000);
      rows.forEach(row => reached.add(row.textContent!));
    };
    capture();
    for (let count = 100; count <= 1000; count += 50) {
      fireEvent.click(screen.getByText("Загрузить ещё"));
      await within(results()).findByText(tickets[count - 1].ticket_id);
      capture();
    }
    const listCalls = () => calls.filter(call => call.url.pathname.endsWith("/tickets"));
    expect(listCalls()).toHaveLength(20);
    expect(screen.queryByText("Загрузить ещё")).toBeNull();
    expect(screen.queryByText(/Уточните фильтры для просмотра/)).toBeNull();
    view.rerender(<HistoryWorkspace {...props} active={false} />);
    fireEvent.click(screen.getByText("Продолжить загрузку"));
    expect(listCalls()).toHaveLength(20);
    view.rerender(<HistoryWorkspace {...props} />);
    expect(listCalls()).toHaveLength(20);
    fireEvent.click(screen.getByText("Продолжить загрузку"));
    await within(results()).findByText(tickets[1049].ticket_id);
    capture();
    expect(results().querySelectorAll(".hw-result")).toHaveLength(50);
    expect(within(results()).queryByText(first.ticket_id)).toBeNull();
    expect(listCalls()).toHaveLength(21);
    expect(listCalls().at(-1)!.url.searchParams.get("cursor")).toBe("at-1000");
    fireEvent.click(screen.getByText("Загрузить ещё"));
    await within(results()).findByText(tickets[1050].ticket_id);
    capture();
    expect(reached.size).toBe(1051);
    expect(screen.queryByText("Продолжить загрузку")).toBeNull();
    expect(screen.queryByText("Загрузить ещё")).toBeNull();
    expect(screen.getByLabelText("Сообщения истории")).toBe(messages);
    expect(messages.scrollTop).toBe(71);
    expect(details()).toBe(sidebar);
    fireEvent.click(screen.getByText("Предыдущий диапазон"));
    await within(results()).findByText(first.ticket_id);
    expect(results().querySelectorAll(".hw-result")).toHaveLength(50);
    expect(within(results()).getByRole("button", { pressed: true }).textContent).toContain(first.ticket_id);
    expect(screen.queryByText("Предыдущий диапазон")).toBeNull();
    fireEvent.click(screen.getByText("Загрузить ещё"));
    await within(results()).findByText(tickets[99].ticket_id);
    expect(screen.getByLabelText("Сообщения истории")).toBe(messages);
    expect(calls.filter(call => call.url.pathname.endsWith("/messages"))).toHaveLength(1);
    for (const call of listCalls()) {
      const params = new URLSearchParams(call.url.searchParams);
      params.delete("cursor");
      expect(Object.fromEntries(params)).toEqual(mode === "user" ? { user_id: first.user_id, exclude_ticket_id: "origin", limit: "50" } : { exclude_ticket_id: "origin", status: "OPEN", limit: "50" });
    }
  }, 30000);

  it("loads the searchable historical directory lazily with inactive and self labels", async () => {
    const calls = network(({ url }) => url.pathname.endsWith("/history/operators") ? json({ operators: [{ operator_id: "former", display_name: "Бывший специалист", email: "former@test", is_active: false, is_self: false }, { operator_id: "self", display_name: "Свой оператор", email: "self@test", is_active: true, is_self: true }], has_more: false, next_cursor: null }) : undefined);
    render(<HistoryWorkspace token="token" mode="global" />);
    expect(calls).toHaveLength(0);
    fireEvent.focus(screen.getByRole("combobox", { name: "Оператор" }));
    await screen.findByRole("option", { name: /Бывший специалист.*Неактивен/ });
    expect(screen.getByRole("option", { name: /Свой оператор.*Вы/ })).toBeTruthy();
    expect(calls[0].url.searchParams.get("limit")).toBe("100");
    fireEvent.change(screen.getByRole("combobox", { name: "Оператор" }), { target: { value: "former" } });
    await waitFor(() => expect(calls.some(call => call.url.searchParams.get("q") === "former")).toBe(true));
    fireEvent.click(await screen.findByRole("option", { name: /Бывший специалист.*Неактивен/ }));
    expect(calls.every(call => call.url.pathname.endsWith("/history/operators"))).toBe(true);
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    expect(calls.at(-1)!.url.searchParams.get("assignee")).toBe("former");
  });

  it("preserves the mounted conversation and scroll while resizing and hiding details", async () => {
    const calls = network();
    render(<HistoryWorkspace token="token" mode="user" userId={first.user_id} userName="Анна" />);
    await select(); await screen.findByText(message(1).text);
    const messages = screen.getByLabelText("Сообщения истории");
    const sidebar = details();
    fireEvent.scroll(messages, { target: { scrollTop: 81 } });
    fireEvent.scroll(sidebar, { target: { scrollTop: 199 } });
    const left = screen.getByRole("separator", { name: "Ширина списка обращений" });
    const initial = Number(left.getAttribute("aria-valuenow"));
    fireEvent.keyDown(left, { key: "ArrowRight" });
    expect(Number(left.getAttribute("aria-valuenow"))).toBe(initial + 24);
    const stored = JSON.parse(sessionStorage.getItem("history-panel-widths")!);
    expect(Object.keys(stored).sort()).toEqual(["left", "right"]);
    const count = calls.length;
    expect(screen.queryByText("Скрыть детали")).toBeNull();
    const hide = within(details()).getByRole("button", { name: "Свернуть детали" });
    expect(hide.closest(".hw-details-header")).toBeTruthy();
    expect(hide.className).toContain("icon-button desktop-details-toggle");
    expect(hide.getAttribute("title")).toBe("Свернуть детали");
    expect(hide.querySelector("svg path")?.getAttribute("d")).toBe("M6 6l12 12M18 6 6 18");
    fireEvent.click(hide);
    expect(screen.queryByRole("complementary", { name: "Детали исторического обращения" })).toBeNull();
    const show = screen.getByRole("button", { name: "Открыть детали" });
    expect(show.querySelector("svg path")?.getAttribute("d")).toBe("m9 18 6-6-6-6");
    expect(screen.queryByText("Показать детали")).toBeNull();
    fireEvent.click(show);
    expect(screen.getByLabelText("Сообщения истории")).toBe(messages);
    expect(messages.scrollTop).toBe(81);
    expect(details()).toBe(sidebar);
    expect(sidebar.scrollTop).toBe(199);
    expect(calls).toHaveLength(count);
  });

  it("renders frozen completion, departed specialists and both rating directions without current SLA inference", async () => {
    const full: HistoryDetail = { ...detail(first), status: "RESOLVED", user_rating: 4.9,
      completion: { event_id: "done", status: "RESOLVED", completed_at: "2026-11-11T09:15:00Z", reason: "operator_resolved", snapshot_source: "recorded", category_path: [{ category_id: "root", name: "Старый корень" }, { category_id: "theme", name: "Старая тема" }], assignee: { operator_id: "former", display_name: "Бывший оператор", email: "former@test" } },
      historical_participants: [{ participation_id: "p1", operator_id: "left", display_name: "Ушедший специалист", email: null, invited_by_operator_id: "former", joined_at: first.created_at, left_at: first.updated_at, snapshot_source: "recorded" }],
      interaction_rating: { author_id: "former", author_name: "Бывший оператор", score: 3, comment: "Полный внутренний отзыв\nВторая строка", created_at: first.updated_at },
      sla: { deadline: "2099-01-01T00:00:00Z", breached_at: null },
      sla_summary: { last_deadline: "2026-11-10T10:15:00Z", deadline_source: "recorded", recorded_met_events: 2, recorded_breach_events: 1, legacy_events: 4 },
    };
    const calls = network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}`) ? json(full) : undefined);
    render(<HistoryWorkspace token="token" mode="user" userId={first.user_id} />);
    await select(); await within(details()).findByText("Старый корень → Старая тема");
    expect(within(details()).getByText(formatMoscow(full.completion!.completed_at))).toBeTruthy();
    expect(within(details()).getByText("Последнее закрытие").nextElementSibling?.textContent).toBe("Нет данных");
    expect(within(details()).getByText("Решено оператором")).toBeTruthy();
    expect(within(details()).getByText("Ушедший специалист")).toBeTruthy();
    expect(within(details()).getByText(/Покинул чат:/)).toBeTruthy();
    expect(within(details()).getByText("Соблюдён").nextElementSibling?.textContent).toBe("2");
    expect(within(details()).getByText("Нарушен").nextElementSibling?.textContent).toBe("1");
    expect(within(details()).queryByText(/2099/)).toBeNull();
    expect(within(details()).queryByText("NORMAL")).toBeNull();
    expect(within(details()).queryByText(/4[.,]9/)).toBeNull();
    const support = within(details()).getByRole("heading", { name: "Пользователь → поддержка" }).closest("section")!;
    const interaction = within(details()).getByRole("heading", { name: "Оператор → пользователь" }).closest("section")!;
    expect(within(support).getByText("2/5")).toBeTruthy();
    expect(within(interaction).getByText("3/5")).toBeTruthy();
    expect(interaction.textContent).toContain(full.interaction_rating!.comment);
    expect(calls.some(call => /assignment-history|sla-history/.test(call.url.pathname))).toBe(false);
    const expanded = details().querySelector("details")!;
    expanded.open = true;
    fireEvent(expanded, new Event("toggle"));
    await waitFor(() => expect(calls.filter(call => /assignment-history|sla-history/.test(call.url.pathname))).toHaveLength(2));
  });

  it.each([null, []])("distinguishes unknown legacy and empty frozen categories (%j)", async categoryPath => {
    const completion: NonNullable<HistoryDetail["completion"]> = { event_id: "old", status: "CLOSED", completed_at: first.updated_at, reason: null, snapshot_source: categoryPath === null ? "legacy_unknown" : "recorded", category_path: categoryPath, assignee: null };
    network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}`) ? json({ ...detail(first), completion, rating: null, user_rating: 4.9, interaction_rating: { author_id: "op", author_name: null, score: 1, comment: null, created_at: first.created_at }, sla_summary: { last_deadline: null, deadline_source: "legacy_unknown", recorded_met_events: 0, recorded_breach_events: 0, legacy_events: 1 } }) : undefined);
    render(<HistoryWorkspace token="token" mode="user" userId={first.user_id} />);
    await select();
    await within(details()).findByText(categoryPath === null ? "Историческая категория неизвестна" : "Без категории");
    expect(within(details()).getByText("Исторический срок неизвестен")).toBeTruthy();
    expect(within(details()).getByText("Без пояснения")).toBeTruthy();
    expect(within(details()).getByText("Оценки поддержки нет.")).toBeTruthy();
    expect(within(details()).queryByText("Таймаут")).toBeNull();
    expect(within(details()).queryByText(/4[.,]9/)).toBeNull();
  });

  it("opens shared AD details lazily for the historical user and guards late wrong-user responses", async () => {
    const old = deferred<Response>();
    const calls = network(({ url }) => {
      if (url.pathname.endsWith(`/users/${first.user_id}/ad-info`)) return old.promise;
      if (url.pathname.endsWith(`/users/${second.user_id}/ad-info`)) return json({ available: true, full_name: "Правильный исторический пользователь", groups: [] });
    });
    const view = render(<HistoryWorkspace token="token" mode="global" />);
    await select(); await within(details()).findByText("Полная информация");
    expect(calls.some(call => call.url.pathname.endsWith("ad-info"))).toBe(false);
    fireEvent.click(screen.getByText("Полная информация"));
    expect(calls.at(-1)!.url.searchParams.get("force")).toBe("true");
    fireEvent.click(screen.getByLabelText("Закрыть информацию пользователя"));
    await select(second); await within(details()).findByText(`Отзыв ${second.user_name}`);
    fireEvent.click(screen.getByText("Полная информация"));
    await screen.findByRole("heading", { name: "Правильный исторический пользователь" });
    await act(async () => old.resolve(json({ available: true, full_name: "НЕВЕРНЫЙ ПОЛЬЗОВАТЕЛЬ" })));
    expect(screen.queryByText("НЕВЕРНЫЙ ПОЛЬЗОВАТЕЛЬ")).toBeNull();
    expect(screen.getByRole("tab", { name: "Отзывы" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Изменить размер окна" })).toBeTruthy();
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.filter(call => call.url.pathname.endsWith("ad-info")).map(call => call.url.pathname)).toEqual([`/api/v1/operator/users/${first.user_id}/ad-info`, `/api/v1/operator/users/${second.user_id}/ad-info`]);
  });
});

describe("history workspace", () => {
  it("navigates read-only with permanent list, selected details and no origin mutation", async () => {
    const calls = network(); const back = vi.fn();
    render(<HistoryWorkspace token="token" mode="user" userId={first.user_id} excludeTicketId="origin-ticket" onBack={back} />);
    await select();
    await within(details()).findByText(`Отзыв ${first.user_name}`);
    expect(within(results()).getByText(first.user_name!)).toBeTruthy();
    expect(within(results()).getByText(first.user_login!)).toBeTruthy();
    expect(screen.getByText("origin-ticket")).toBeTruthy();
    expect(screen.queryByLabelText("Тип поиска")).toBeNull();
    expect(calls.some(call => /colleagues|history\/operators/.test(call.url.pathname))).toBe(false);
    const scroll = results().querySelector(".hw-result-scroll")!;
    fireEvent.scroll(scroll, { target: { scrollTop: 145 } });
    await select(second);
    await within(details()).findByText(`Отзыв ${second.user_name}`);
    expect(within(details()).queryByText(`Отзыв ${first.user_name}`)).toBeNull();
    expect(scroll.scrollTop).toBe(145);
    expect(within(conversation()).getByText("Только чтение")).toBeTruthy();
    expect(document.querySelector("textarea")).toBeNull();
    expect(calls.every(call => (call.init.method || "GET") === "GET")).toBe(true);
    expect(calls.every(call => new Headers(call.init.headers).get("Authorization") === "Bearer token")).toBe(true);
    const listCalls = calls.filter(call => call.url.pathname.endsWith("/tickets"));
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0].url.searchParams.get("user_id")).toBe(first.user_id);
    expect(listCalls[0].url.searchParams.get("exclude_ticket_id")).toBe("origin-ticket");
    expect(listCalls[0].url.searchParams.has("status")).toBe(false);
    fireEvent.click(screen.getByText("Назад")); expect(back).toHaveBeenCalledOnce();
  });
  it("aborts and ignores late detail, message and note responses after navigation", async () => {
    const oldDetail = deferred<Response>(); const oldMessages = deferred<Response>(); const oldNotes = deferred<Response>();
    const calls = network(({ url }) => {
      if (url.pathname.endsWith(`/tickets/${first.ticket_id}`)) return oldDetail.promise;
      if (url.pathname.endsWith(`/tickets/${first.ticket_id}/messages`)) return oldMessages.promise;
      if (url.pathname.endsWith(`/conversations/${first.conversation_id}/notes`)) return oldNotes.promise;
    });
    render(<StrictMode><HistoryWorkspace token="token" mode="global" /></StrictMode>);
    await select(); await select(second);
    await within(details()).findByText(`Отзыв ${second.user_name}`);
    await act(async () => {
      oldDetail.resolve(json(detail(first))); oldMessages.resolve(json(page([message(99)])));
      oldNotes.resolve(json({ notes: [{ note_id: "old", body: "Старая заметка", created_at: first.created_at }] }));
    });
    expect(screen.queryByText("Старая заметка")).toBeNull();
    expect(screen.queryByText(message(99).text)).toBeNull();
    expect(within(details()).queryByText(`Отзыв ${first.user_name}`)).toBeNull();
    expect(calls.filter(call => call.url.pathname.includes(first.ticket_id)).every(call => call.init.signal?.aborted)).toBe(true);
  });
  it("guards stale filter results and preserves applied filters on pagination beyond 100", async () => {
    const stale = deferred<Response>();
    const calls = network(({ url }) => {
      if (!url.pathname.endsWith("/tickets")) return;
      if (url.searchParams.get("text") === "old") return stale.promise;
      return json({ tickets: url.searchParams.get("cursor") === "next" ? [first, second] : [first], has_more: !url.searchParams.has("cursor"), limit: 50, next_cursor: url.searchParams.has("cursor") ? null : "next" });
    });
    render(<HistoryWorkspace token="token" mode="global" />);
    await select();
    fireEvent.change(screen.getByLabelText("Тип поиска"), { target: { value: "text" } });
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "old" } }); fireEvent.click(screen.getByText("Найти"));
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Статус"), { target: { value: "OPEN" } }); fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    await act(async () => stale.resolve(json({ tickets: [second], has_more: false })));
    expect(within(results()).queryByText(second.user_name!)).toBeNull();
    await select();
    fireEvent.click(screen.getByText("Загрузить ещё"));
    await within(results()).findByText(second.user_name!);
    expect(within(results()).getAllByText(first.user_name!)).toHaveLength(1);
    expect(within(conversation()).getByRole("heading").textContent).toContain("11111111");
    const last = calls.filter(call => call.url.pathname.endsWith("/tickets")).at(-1)!;
    expect(last.url.searchParams.get("cursor")).toBe("next");
    expect(last.url.searchParams.has("offset")).toBe(false);
    expect(last.url.searchParams.get("status")).toBe("OPEN"); expect(last.url.searchParams.get("text")).toBe("new");
    expect((screen.getByLabelText("Поиск") as HTMLInputElement).value).toBe("new");
  });
  it("loads more than 100 messages backwards, retries without losing the latest page", async () => {
    let fail = true;
    const calls = network(({ url }) => {
      if (!url.pathname.endsWith("/messages")) return;
      if (url.searchParams.has("before_sequence")) return fail ? json({ error: { message: "Older failed" } }, 503) : json(page(Array.from({ length: 5 }, (_, index) => message(index + 1))));
      return json(page(Array.from({ length: 100 }, (_, index) => message(index + 6)), 6));
    });
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    await screen.findByText(message(105).text);
    fireEvent.click(screen.getByText("Загрузить более ранние сообщения"));
    await screen.findByText("Older failed"); expect(screen.getByText(message(105).text)).toBeTruthy();
    fail = false; fireEvent.click(screen.getByText("Повторить переписку"));
    await screen.findByText(message(1).text);
    expect(conversation().querySelectorAll(".hw-message")).toHaveLength(105);
    expect(screen.queryByText("Загрузить более ранние сообщения")).toBeNull();
    expect(calls.some(call => call.url.searchParams.get("before_sequence") === "6")).toBe(true);
  });
  it("ignores an older-page response after selecting another conversation", async () => {
    const old = deferred<Response>();
    const calls = network(({ url }) => {
      if (url.pathname.includes(first.ticket_id) && url.pathname.endsWith("/messages")) return url.searchParams.has("before_sequence") ? old.promise : json(page([message(101)], 101));
    });
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    fireEvent.click(await screen.findByText("Загрузить более ранние сообщения"));
    await select(second); await screen.findByText(message(1, second).text);
    await act(async () => old.resolve(json(page([message(1)]))));
    expect(screen.queryByText(message(1).text)).toBeNull();
    expect(calls.find(call => call.url.searchParams.has("before_sequence"))?.init.signal?.aborted).toBe(true);
  });
  it("isolates detail errors from readable messages and shows no fabricated closing date", async () => {
    let fail = true;
    network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}`) && fail ? json({ error: { message: "Details failed" } }, 503) : undefined);
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    await screen.findByText(message(1).text); await within(details()).findByText("Details failed");
    fail = false; fireEvent.click(within(details()).getByText("Повторить"));
    await within(details()).findByText(`Отзыв ${first.user_name}`);
    expect(within(details()).getByText("Последнее закрытие").nextElementSibling?.textContent).toBe("Нет данных");
  });
  it("exports applied filters with auth, ignoring unsubmitted edits and pagination", async () => {
    const calls = network(); let filename = "";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "anna" } });
    fireEvent.change(screen.getByLabelText("Статус"), { target: { value: "CLOSED" } }); fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "not applied" } });
    chooseExport("Excel (.xlsx)"); await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const exported = calls.find(call => call.url.pathname.endsWith("/export.xlsx"))!;
    expect(Object.fromEntries(exported.url.searchParams)).toEqual({ user: "anna", status: "CLOSED", limit: "5000" });
    expect(new Headers(exported.init.headers).get("Authorization")).toBe("Bearer token");
    expect(filename).toBe("history.csv");
  });
  it("opens an accessible download menu with keyboard navigation, Escape and outside click", async () => {
    network();
    render(<div data-theme="dark"><HistoryWorkspace token="token" mode="global" /></div>);
    expect(exportTrigger().disabled).toBe(true);
    expect(exportTrigger().querySelector("svg path")).toBeTruthy();
    await select();
    expect(exportTrigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(exportTrigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(exportTrigger());
    const menu = screen.getByRole("menu", { name: "Формат выгрузки" });
    expect(exportTrigger().getAttribute("aria-expanded")).toBe("true");
    expect(exportTrigger().getAttribute("aria-controls")).toBe(menu.id);
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map(item => item.textContent)).toEqual(["Excel (.xlsx)", "PDF (печать / сохранить)"]);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "End" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(exportTrigger());
    fireEvent.keyDown(exportTrigger(), { key: "ArrowDown" });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(exportTrigger());
    fireEvent.click(exportTrigger());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(historyStyles).toMatch(/\.hw-export-menu \{[^}]*background: var\(--hw-bg\);/);
  });
  it("places screenshot data in the PDF dialog cell and ignores unsafe urls", () => {
    const html = historyReportHtml({ columns: ["ID", "История диалога"], rows: [["ticket", "текст"]], images: [{ row: 0, name: "screen.png", data_url: "data:image/png;base64,aaaa" }, { row: 0, name: "bad", data_url: "https://evil.test/x.png" }], count: 1, truncated: false }, ["Без фильтров"], "08.12.2026 12:00");
    expect(html).toContain('src="data:image/png;base64,aaaa"');
    expect(html).not.toContain("evil.test");
    expect(html).toContain("текст");
  });
  it("prints a PDF-ready A4 report from the JSON export with applied filters, escaping and cleanup", async () => {
    const pending = deferred<Response>();
    const calls = network(({ url }) => url.pathname.endsWith("/export.json") ? pending.promise : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { print, printed } = stubPrint();
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "<script>alert(1)</script>" } });
    fireEvent.click(screen.getByText("Найти"));
    await within(results()).findByText(first.user_name!);
    fireEvent.change(screen.getByLabelText("Поиск"), { target: { value: "draft only" } });
    chooseExport("PDF (печать / сохранить)");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(exportTrigger().disabled).toBe(true);
    expect(screen.getByText("Готовим PDF…")).toBeTruthy();
    fireEvent.click(exportTrigger());
    expect(calls.filter(call => call.url.pathname.endsWith("/export.json"))).toHaveLength(1);
    const exported = calls.find(call => call.url.pathname.endsWith("/export.json"))!;
    expect(exported.url.pathname).toBe("/api/v1/operator/history/tickets/export.json");
    expect(Object.fromEntries(exported.url.searchParams)).toEqual({ status: "OPEN", user: "<script>alert(1)</script>", limit: "5000" });
    expect(new Headers(exported.init.headers).get("Authorization")).toBe("Bearer token");
    await act(async () => pending.resolve(json(report())));
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    expect(download).not.toHaveBeenCalled();
    const doc = printed[0];
    const html = doc.documentElement.outerHTML;
    expect(doc.querySelector("h1")?.textContent).toBe("Выгрузка истории обращений");
    expect(html).toContain("size: A4 landscape");
    expect(html).toContain("#e2001a");
    expect([...doc.querySelectorAll("th")].map(cell => cell.textContent)).toEqual(columns);
    expect([...doc.querySelectorAll("tbody td")].map(cell => cell.textContent)).toEqual(report().rows[0]);
    expect(doc.querySelector("script, b")).toBeNull();
    expect(html).toContain("&lt;b&gt;Анна&lt;/b&gt; &amp; \"Ко\"");
    expect(doc.querySelector("img")).toBeNull();
    const summary = [...doc.querySelectorAll("header li")].map(item => item.textContent);
    expect(summary).toEqual(["Пользователь: <script>alert(1)</script>", "Статус: В работе"]);
    expect(summary.join(" ")).not.toContain("draft only");
    const generated = doc.querySelector("header p")!.textContent!;
    expect(generated).toMatch(/^Сформировано: .+ · Обращений: 1$/);
    expect(generated).not.toMatch(/UTC|GMT/);
    const frame = document.querySelector<HTMLIFrameElement>("iframe")!;
    expect(frame.getAttribute("aria-hidden")).toBe("true");
    expect(exportTrigger().disabled).toBe(false);
    expect(screen.queryByText("Готовим PDF…")).toBeNull();
    act(() => { frame.contentWindow!.dispatchEvent(new Event("afterprint")); });
    expect(document.querySelector("iframe")).toBeNull();
  });
  it.each([
    ["Excel (.xlsx)", "export.xlsx"],
    ["PDF (печать / сохранить)", "export.json"],
  ])("rejects over-limit %s exports with the same 5000 message and no output", async (name, suffix) => {
    network(({ url }) => url.pathname.endsWith(suffix) ? json({ error: { code: "EXPORT_LIMIT_EXCEEDED", message: "Narrow filters" } }, 422) : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { print } = stubPrint();
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    chooseExport(name);
    expect((await screen.findByRole("alert")).textContent).toBe("Найдено более 5000 обращений. Уточните фильтры для экспорта; данные не выгружены частично.");
    expect(download).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
    expect(exportTrigger().disabled).toBe(false);
  });
  it("removes the print frame on reset, hide and print failure", async () => {
    network();
    const { print } = stubPrint();
    const view = render(<HistoryWorkspace token="token" mode="global" />); await select();
    chooseExport("PDF (печать / сохранить)");
    await waitFor(() => expect(print).toHaveBeenCalledOnce());
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    fireEvent.click(screen.getByText("Сбросить"));
    expect(document.querySelector("iframe")).toBeNull();
    await select();
    chooseExport("PDF (печать / сохранить)");
    await waitFor(() => expect(print).toHaveBeenCalledTimes(2));
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(document.querySelector("iframe")).toBeNull();
    view.rerender(<HistoryWorkspace token="token" mode="global" />);
    print.mockImplementationOnce(() => { throw new Error("blocked"); });
    chooseExport("PDF (печать / сохранить)");
    expect((await screen.findByRole("alert")).textContent).toContain("Не удалось открыть печать");
    expect(document.querySelector("iframe")).toBeNull();
  });
  it("fetches images and downloads with auth and revokes previews on navigation", async () => {
    const attachment = { id: "image", mime_type: "image/png", file_name: "screen.png", size_bytes: 3 };
    const calls = network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}/messages`) ? json(page([{ ...message(1), attachments: [attachment] }])) : undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<HistoryWorkspace token="token" mode="global" />); await select();
    await screen.findByAltText("screen.png");
    fireEvent.click(screen.getByText(/Скачать screen.png/));
    await waitFor(() => expect(calls.filter(call => call.url.pathname.endsWith("/file"))).toHaveLength(2));
    expect(calls.filter(call => call.url.pathname.endsWith("/file")).every(call => new Headers(call.init.headers).get("Authorization") === "Bearer token")).toBe(true);
    await select(second); expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:history");
  });
  it.each(["light", "dark"])("keeps image controls readable inside an operator message and Teams in %s theme", async theme => {
    const style = document.createElement("style");
    expect(historyStyles).toContain(".hw .hw-image-viewer > button");
    expect(historyStyles).toMatch(/\.hw-details-toggle \{[^}]*width: 33px;[^}]*background: transparent;/);
    style.textContent = `${historyStyles}\n${teamStyles}`;
    document.head.append(style);
    try {
      const attachment = { id: "image", mime_type: "image/png", file_name: "screen.png", size_bytes: 3 };
      network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}/messages`) ? json(page([{ ...message(1), author_type: "OPERATOR", author_name: "Иван", attachments: [attachment] }])) : undefined);
      render(<div className="tw" data-theme={theme}><HistoryWorkspace token="token" mode="global" /></div>);
      await select();
      const trigger = await screen.findByRole("button", { name: "Открыть screen.png" });
      fireEvent.click(trigger);
      const preview = screen.getByRole("dialog", { name: "screen.png" });
      const close = within(preview).getByRole("button", { name: "Закрыть изображение" });
      const download = within(preview).getByRole("link", { name: "Скачать" });
      for (const control of [close, download]) {
        expect(getComputedStyle(control).color).toBe("rgb(255, 255, 255)");
        expect(getComputedStyle(control).backgroundColor).toBe("rgb(36, 43, 56)");
      }
      expect(document.activeElement).toBe(close);
      expect(screen.queryByRole("button", { name: "Найти" })).toBeNull();
      expect(trigger.hasAttribute("inert")).toBe(true);
      for (const shiftKey of [false, true]) {
        fireEvent.keyDown(close, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(download);
        fireEvent.keyDown(download, { key: "Tab", shiftKey });
        expect(document.activeElement).toBe(close);
      }
      fireEvent.keyDown(close, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "screen.png" })).toBeNull();
      expect(within(results()).getByRole("button", { pressed: true }).textContent).toContain(first.ticket_id);
      expect(screen.getByRole("region", { name: "Историческая переписка" })).toBeTruthy();
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      style.remove();
    }
  });
  it("suspends hidden reads, preserves loaded pages and closes image overlays without refetching", async () => {
    const attachment = { id: "image", mime_type: "image/png", file_name: "screen.png", size_bytes: 3 };
    const calls = network(({ url }) => url.pathname.endsWith(`/tickets/${first.ticket_id}/messages`) ? json(page([{ ...message(101), attachments: [attachment] }], 101)) : undefined);
    const view = render(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(calls).toHaveLength(0);
    view.rerender(<HistoryWorkspace token="token" mode="global" active />);
    await select();
    await screen.findByAltText("screen.png");
    fireEvent.click(screen.getByRole("button", { name: "Открыть screen.png" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    const scroll = screen.getByLabelText("Сообщения истории");
    fireEvent.scroll(scroll, { target: { scrollTop: 57 } });
    const count = calls.length;
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    view.rerender(<HistoryWorkspace token="token" mode="global" active />);
    await act(async () => {});
    expect(calls).toHaveLength(count);
    expect(screen.getByLabelText("Сообщения истории")).toBe(scroll);
    expect(scroll.scrollTop).toBe(57);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("aborts pending reads and older pages when hidden and resumes without stale content", async () => {
    const pending = deferred<Response>();
    let hold = true;
    const calls = network(({ url }) => {
      if (url.pathname.endsWith("/tickets") && hold) return pending.promise;
      if (url.pathname.endsWith("/messages")) return url.searchParams.has("before_sequence") ? pending.promise : json(page([message(101)], 101));
    });
    const view = render(<HistoryWorkspace token="token" mode="global" />);
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(calls.every(call => call.init.signal?.aborted)).toBe(true);
    hold = false;
    view.rerender(<HistoryWorkspace token="token" mode="global" />);
    await select();
    fireEvent.click(await screen.findByText("Загрузить более ранние сообщения"));
    view.rerender(<HistoryWorkspace token="token" mode="global" active={false} />);
    expect(calls.find(call => call.url.searchParams.has("before_sequence"))?.init.signal?.aborted).toBe(true);
    await act(async () => { pending.resolve(json(page([message(1)]))); });
    view.rerender(<HistoryWorkspace token="token" mode="global" />);
    expect(screen.queryByText(message(1).text)).toBeNull();
    expect(screen.getByText(message(101).text)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Загрузить более ранние сообщения" }).disabled).toBe(false);
  });
  it("fails closed for missing user scope and resets state across users", async () => {
    const calls = network();
    const view = render(<HistoryWorkspace token="token" mode="user" />);
    expect(screen.getByRole("alert").textContent).toContain("Не указан пользователь"); expect(calls).toHaveLength(0);
    view.rerender(<HistoryWorkspace token="token" mode="user" userId={first.user_id} />); await select();
    await screen.findByText(message(1).text);
    view.rerender(<HistoryWorkspace token="token" mode="user" userId="another-user" />);
    expect(screen.queryByText(message(1).text)).toBeNull();
    await waitFor(() => expect(calls.some(call => call.url.searchParams.get("user_id") === "another-user")).toBe(true));
  });
});
