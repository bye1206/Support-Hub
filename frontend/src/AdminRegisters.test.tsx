import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminReviews from "./AdminReviews";
import AdminAudit from "./AdminAudit";
import type { TeamTicketViewerProps } from "./TeamTicketViewer";
import type { AdminReview, AuditEntry, ReviewSummary } from "./admin-registers-api";
import styles from "./AdminRegisters.css?raw";

vi.mock("./TeamTicketViewer", () => ({ default: (props: TeamTicketViewerProps) => <div data-testid="shared-viewer" hidden={!props.active}>{props.ticketId}:{props.conversationId}</div> }));
const id = "11111111-1111-1111-1111-111111111111";
const operator = "22222222-2222-2222-2222-222222222222";
const fullComment = `${"Полный текст отзыва. ".repeat(120)}<script>not html</script> Конец отзыва`;
const review: AdminReview = { record_key: `support:${id}`, direction: "support", source_id: id, ticket_id: id, conversation_id: "conversation-from-review", user_id: id, user_name: "Анна", user_login: "anna", score: 2, comment: fullComment, created_at: "2026-11-10T09:00:00Z", reviewed_at: null, operator_id: operator, operator_name: "Иван", target: "AI" };
const interaction: AdminReview = { ...review, record_key: `interaction:${id}`, direction: "interaction", target: null, comment: "Оценка пользователя" };
const summary: ReviewSummary = { support: { count: 98, average: 4.8, with_text: 80 }, interaction: { count: 34, average: 2.1, with_text: 12 } };
const entry: AuditEntry = { audit_id: id, actor_type: "SYSTEM", action: "ticket.closed", entity_type: "ticket", entity_id: id, created_at: "2026-11-10T09:00:00Z" };
const reviewPage = (items = [review, interaction]) => ({ items, summary, has_more: false, next_cursor: null });
const auditPage = (entries = [entry]) => ({ entries, has_more: false, next_cursor: null });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
type Call = { url: URL; init: RequestInit };
function network(intercept?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init }; calls.push(call);
    const override = intercept?.(call); if (override !== undefined) return override;
    if (call.url.pathname.endsWith("/reviews")) return json(reviewPage());
    if (call.url.pathname.endsWith("/audit")) return json(auditPage());
    if (call.url.pathname.endsWith("/operators")) return json({ operators: [{ operator_id: operator, display_name: "Иван", email: "ivan@test", is_self: true, is_active: false }], has_more: false, next_cursor: null });
    if (call.url.pathname.endsWith("/export.xlsx")) return new Response("csv", { headers: { "Content-Disposition": 'attachment; filename="audit.csv"', "Content-Type": "text/csv; charset=utf-8" } });
    if (call.url.pathname.endsWith(`/tickets/${id}`)) return json({ conversation_id: "conversation-from-metadata" });
    throw new Error(`Unexpected path ${call.url.pathname}`);
  }));
  return calls;
}
const find = () => fireEvent.click(screen.getByRole("button", { name: "Найти" }));
const results = () => screen.getByRole("region", { name: "Результаты отзывов" });
const auditResults = () => screen.getByRole("region", { name: "События аудита" });
async function chooseReview() { fireEvent.click(await within(results()).findByRole("button", { name: /Пользователь → поддержка/ })); }
function period() {
  fireEvent.click(screen.getByRole("button", { name: /^Период создания:/ }));
  fireEvent.change(screen.getByLabelText("Начало"), { target: { value: "2026-11-10" } });
  fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "2026-11-11" } });
  fireEvent.change(screen.getByLabelText("Время начала"), { target: { value: "09:12" } });
  fireEvent.change(screen.getByLabelText("Время конца"), { target: { value: "18:34" } });
  fireEvent.click(screen.getByRole("button", { name: "Применить" }));
}
beforeEach(() => { URL.createObjectURL = vi.fn(() => "blob:audit"); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("admin reviews", () => {
  it("starts idle, permits explicit unfiltered Find, separates full summaries and renders safe full text", async () => {
    const calls = network(); render(<StrictMode><AdminReviews token="auth" active /></StrictMode>);
    expect(calls).toHaveLength(0); find(); await chooseReview();
    expect(calls).toHaveLength(1); expect(calls[0].url.pathname).toBe("/api/v1/admin/reviews");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ direction: "all", limit: "50" });
    const cards = screen.getByLabelText("Показатели по применённым фильтрам");
    expect(cards.textContent).toContain("98 оценок · 80 с текстом"); expect(cards.textContent).toContain("34 оценок · 12 с текстом");
    expect(cards.textContent).toContain("4,8"); expect(cards.textContent).toContain("2,1");
    expect(within(cards).getByRole("heading", { name: "Оценки пользователей операторами (по выборке)" })).toBeTruthy();
    expect(within(cards).getByRole("heading", { name: "Оценки поддержки пользователями (по выборке)" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("Получатель поддержки / автор оценки пользователя");
    expect(document.body.textContent).not.toContain("Средние разных направлений не объединяются");
    expect(document.body.textContent).not.toContain("UTC+3");
    const detail = screen.getByRole("complementary", { name: "Выбранный отзыв" });
    expect(within(detail).getByText(fullComment).textContent).toBe(fullComment);
    expect(detail.querySelector("script")).toBeNull(); expect(within(detail).getByText("ИИ")).toBeTruthy();
    expect(within(results()).getAllByRole("button", { pressed: false }).length).toBe(1);
    expect(document.querySelector("button button")).toBeNull();
  });
  it("applies target only to support, clears it on direction changes, uses low max=3 and lazy UUID-only operator catalog", async () => {
    const calls = network(); render(<AdminReviews token="auth" active />);
    fireEvent.change(screen.getByLabelText("Направление"), { target: { value: "support" } });
    fireEvent.change(screen.getByLabelText("Получатель поддержки"), { target: { value: "AI" } });
    fireEvent.change(screen.getByLabelText("Оценка"), { target: { value: "low" } });
    period(); expect(calls).toHaveLength(0);
    fireEvent.focus(screen.getByRole("combobox", { name: "Оператор" }));
    const option = await screen.findByRole("option", { name: "Иван · ivan@test · Вы · Неактивен" });
    expect(screen.queryByRole("option", { name: "Только мои" })).toBeNull();
    expect(calls[0].url.pathname).toBe("/api/v1/operator/history/operators");
    fireEvent.click(option); find(); await chooseReview();
    const query = calls.find(call => call.url.pathname.endsWith("/reviews"))!.url.searchParams;
    expect(query.get("operator_id")).toBe(operator); expect(query.get("target")).toBe("AI");
    expect(query.get("min_score")).toBe("1"); expect(query.get("max_score")).toBe("3");
    expect(query.get("created_from")).toBe("2026-11-10T06:12:00.000Z"); expect(query.get("created_to")).toBe("2026-11-11T15:35:00.000Z");
    fireEvent.change(screen.getByLabelText("Направление"), { target: { value: "interaction" } });
    expect(screen.queryByLabelText("Получатель поддержки")).toBeNull();
    find(); await waitFor(() => expect(calls.at(-1)!.url.searchParams.get("direction")).toBe("interaction"));
    expect(calls.at(-1)!.url.searchParams.has("target")).toBe(false);
    fireEvent.change(screen.getByLabelText("Направление"), { target: { value: "support" } });
    expect(screen.getByLabelText<HTMLSelectElement>("Получатель поддержки").value).toBe("");
  });
  it("retains invalid and failed filters, and retries the applied query rather than the draft", async () => {
    let fail = true;
    const calls = network(({ url }) => fail && url.pathname.endsWith("/reviews") ? json({ error: { message: "Bad request" } }, 422) : undefined);
    render(<AdminReviews token="auth" active />);
    fireEvent.change(screen.getByLabelText("ID обращения"), { target: { value: "short" } }); find();
    expect(calls).toHaveLength(0); expect(screen.getByRole("alert").textContent).toContain("полный UUID");
    fireEvent.change(screen.getByLabelText("ID обращения"), { target: { value: id } }); find();
    await screen.findByText("Ошибка 422. Проверьте фильтры."); expect(screen.getByLabelText<HTMLInputElement>("ID обращения").value).toBe(id);
    fireEvent.change(screen.getByLabelText("Пользователь"), { target: { value: "draft" } });
    fail = false; fireEvent.click(screen.getByRole("button", { name: "Повторить" })); await chooseReview();
    expect(calls[1].url.href).toBe(calls[0].url.href);
  });
  it("applies openRequest once per key, defers while inactive, refreshes applied snapshots without scroll or draft reset", async () => {
    const calls = network();
    const request = { key: 1, operatorId: operator, direction: "interaction" as const, range: { startDate: "2026-11-10", endDate: "2026-11-11", startTime: "09:12", endTime: "18:34" } };
    const view = render(<AdminReviews token="auth" active={false} openRequest={request} />);
    expect(calls).toHaveLength(0); view.rerender(<AdminReviews token="auth" active openRequest={request} />);
    await chooseReview(); const scroll = results().querySelector<HTMLDivElement>(".arx-scroll")!; scroll.scrollTop = 150; fireEvent.scroll(scroll);
    fireEvent.change(screen.getByLabelText("Пользователь"), { target: { value: "draft" } });
    view.rerender(<AdminReviews token="auth" active openRequest={{ ...request }} ratingInvalidation={1} />);
    await waitFor(() => expect(calls).toHaveLength(2)); await waitFor(() => expect(screen.queryByText("Обновление результатов…")).toBeNull());
    expect(calls[1].url.href).toBe(calls[0].url.href); expect(scroll.scrollTop).toBe(150);
    expect(screen.getByLabelText<HTMLInputElement>("Пользователь").value).toBe("draft");
    expect(screen.getByRole("button", { name: /^Период создания:/ }).textContent).toContain("09:12");
    view.rerender(<AdminReviews token="auth" active={false} openRequest={request} ratingInvalidation={2} />); expect(calls).toHaveLength(2);
    view.rerender(<AdminReviews token="auth" active openRequest={request} ratingInvalidation={2} />);
    await waitFor(() => expect(calls).toHaveLength(3)); expect(scroll.scrollTop).toBe(150);
    view.rerender(<AdminReviews token="other" active openRequest={request} />);
    expect(calls).toHaveLength(3); expect(screen.getByLabelText<HTMLInputElement>("Пользователь").value).toBe("");
    expect(screen.queryByText(fullComment)).toBeNull();
    view.rerender(<AdminReviews token="other" active openRequest={{ ...request, key: 2 }} />);
    await waitFor(() => expect(calls).toHaveLength(4)); expect(calls[3].init.headers).toEqual({ Authorization: "Bearer other" });
  });
  it.each([401, 403])("removes review rows, summaries, selection and viewer after a forbidden background refresh (%s)", async status => {
    let denied = false;
    const calls = network(({ url }) => denied && url.pathname.endsWith("/reviews") ? json({ error: { message: "PRIVATE_ERROR" } }, status) : undefined);
    const view = render(<AdminReviews token="auth" active />); find(); await chooseReview();
    fireEvent.click(screen.getByRole("button", { name: "Открыть обращение" }));
    expect(screen.getByTestId("shared-viewer")).toBeTruthy();
    denied = true; view.rerender(<AdminReviews token="auth" active ratingInvalidation={1} />);
    await screen.findByRole("alert");
    expect(screen.queryByTestId("shared-viewer")).toBeNull(); expect(document.body.textContent).not.toContain(fullComment);
    expect(document.body.textContent).not.toContain("98 оценок"); expect(document.body.textContent).not.toContain("PRIVATE_ERROR");
    expect(document.body.textContent).not.toContain(review.ticket_id);
    denied = false; fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await within(results()).findByText("Анна → ИИ");
    expect(calls.at(-1)!.url.searchParams.has("cursor")).toBe(false);
    expect(screen.queryByTestId("shared-viewer")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Выбранный отзыв" }).textContent).not.toContain(fullComment);
  });
  it("opens the shared viewer independently and returns to selection, scroll and keyboard focus", async () => {
    const calls = network(); const view = render(<AdminReviews token="auth" active />); find(); await chooseReview();
    const scroll = results().querySelector<HTMLDivElement>(".arx-scroll")!; scroll.scrollTop = 175; fireEvent.scroll(scroll);
    const open = screen.getByRole("button", { name: "Открыть обращение" }); fireEvent.click(open);
    expect(screen.getByTestId("shared-viewer").textContent).toContain("conversation-from-review");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Назад в реестр" }));
    expect(calls).toHaveLength(1);
    view.rerender(<AdminReviews token="auth" active={false} />); expect(screen.queryByRole("button", { name: "Назад в реестр" })).toBeNull();
    view.rerender(<AdminReviews token="auth" active />); fireEvent.click(screen.getByRole("button", { name: "Назад в реестр" }));
    expect(document.activeElement).toBe(open); expect(scroll.scrollTop).toBe(175);
    expect(within(screen.getByRole("complementary", { name: "Выбранный отзыв" })).getByText(fullComment)).toBeTruthy();
  });
});

describe("admin audit", () => {
  it("renders allowlisted metadata only, resolves ticket conversation via GET and provides no write actions", async () => {
    const calls = network(({ url }) => url.pathname.endsWith("/audit") ? json(auditPage([{ ...entry, details: { secret: "HIDDEN_DETAILS" }, actor_name: "HIDDEN_ACTOR" } as AuditEntry])) : undefined);
    render(<AdminAudit token="auth" active />); expect(calls).toHaveLength(0); find();
    fireEvent.click(await within(auditResults()).findByRole("button", { name: `Выбрать событие ${id}` }));
    expect(screen.queryByText(/HIDDEN_/)).toBeNull(); expect(document.body.textContent).not.toContain("UTC+3"); expect(screen.getByRole("columnheader", { name: "Время" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Открыть обращение" }));
    expect((await screen.findByTestId("shared-viewer")).textContent).toContain("conversation-from-metadata");
    expect(calls[1].url.pathname).toBe(`/api/v1/operator/tickets/${id}`); expect(calls[1].url.searchParams.get("include_messages")).toBe("false");
    expect(calls.every(call => !call.init.method || call.init.method === "GET")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Назад в реестр" }));
    expect(screen.getByRole("complementary", { name: "Выбранное событие" }).textContent).toContain(entry.action);
  });
  it("purges audit selection and its viewer after a pending cursor returns forbidden, then retries without that cursor", async () => {
    const pending = deferred();
    const calls = network(({ url }) => url.pathname.endsWith("/audit") ? url.searchParams.has("cursor") ? pending.promise : json({ ...auditPage(), has_more: true, next_cursor: "privileged-cursor" }) : undefined);
    render(<AdminAudit token="auth" active />); find();
    fireEvent.click(await screen.findByRole("button", { name: `Выбрать событие ${id}` }));
    fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    fireEvent.click(screen.getByRole("button", { name: "Открыть обращение" })); await screen.findByTestId("shared-viewer");
    await act(async () => pending.resolve(json({ detail: "PRIVATE_ERROR" }, 403)));
    await screen.findByRole("alert");
    expect(screen.queryByTestId("shared-viewer")).toBeNull(); expect(document.body.textContent).not.toContain(id);
    expect(document.body.textContent).not.toContain("PRIVATE_ERROR"); expect(screen.queryByText(entry.action)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" })); await screen.findByText(entry.action);
    expect(calls.at(-1)!.url.searchParams.has("cursor")).toBe(false);
    expect(screen.getByRole("complementary", { name: "Выбранное событие" }).textContent).not.toContain(id);
  });
  it.each([401, 403])("purges cached audit data if export returns HTTP %s", async status => {
    network(({ url }) => url.pathname.endsWith("/export.xlsx") ? json({ detail: "PRIVATE_EXPORT_ERROR" }, status) : undefined);
    render(<AdminAudit token="auth" active />); find();
    fireEvent.click(await screen.findByRole("button", { name: `Выбрать событие ${id}` }));
    fireEvent.click(screen.getByRole("button", { name: "Экспорт Excel" })); await screen.findByRole("alert");
    expect(screen.queryByText(entry.action)).toBeNull(); expect(document.body.textContent).not.toContain(id);
    expect(document.body.textContent).not.toContain("PRIVATE_EXPORT_ERROR");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Экспорт Excel" }).disabled).toBe(true);
  });
  it("offers copy-only for non-ticket entities", async () => {
    network(({ url }) => url.pathname.endsWith("/audit") ? json(auditPage([{ ...entry, entity_type: "conversation" }])) : undefined);
    const clipboard = vi.fn(async () => undefined); Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
    render(<AdminAudit token="auth" active />); find();
    fireEvent.click(await screen.findByRole("button", { name: `Выбрать событие ${id}` }));
    expect(screen.queryByRole("button", { name: "Открыть обращение" })).toBeNull();
    fireEvent.click(within(screen.getByRole("complementary", { name: "Выбранное событие" })).getAllByRole("button", { name: /Копировать ID/ })[0]);
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(id));
  });
  it("exports all applied filters without cursor despite draft edits, handles filename and blocks duplicate downloads", async () => {
    const pending = deferred();
    const calls = network(({ url }) => url.pathname.endsWith("/export.xlsx") ? pending.promise : url.pathname.endsWith("/audit") ? json({ ...auditPage(), has_more: true, next_cursor: "next" }) : undefined);
    let filename = ""; vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
    render(<AdminAudit token="auth" active />); period();
    fireEvent.change(screen.getByLabelText("Действие"), { target: { value: "ticket.closed" } });
    fireEvent.change(screen.getByLabelText("Тип автора"), { target: { value: "SYSTEM" } });
    fireEvent.change(screen.getByLabelText("Тип сущности"), { target: { value: "ticket" } });
    fireEvent.change(screen.getByLabelText("ID сущности"), { target: { value: id } }); find();
    await screen.findByRole("button", { name: `Выбрать событие ${id}` });
    fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await waitFor(() => expect(screen.queryByText("Загрузка…")).toBeNull());
    fireEvent.change(screen.getByLabelText("Действие"), { target: { value: "draft-action" } });
    fireEvent.click(screen.getByRole("button", { name: "Экспорт Excel" }));
    const busy = screen.getByRole<HTMLButtonElement>("button", { name: "Экспорт…" }); expect(busy.disabled).toBe(true); fireEvent.click(busy);
    const exports = calls.filter(call => call.url.pathname.endsWith("/export.xlsx")); expect(exports).toHaveLength(1);
    const expected = new URLSearchParams(calls[0].url.search); expected.set("limit", "5000");
    expect(exports[0].url.searchParams.toString()).toBe(expected.toString()); expect(exports[0].url.searchParams.has("cursor")).toBe(false);
    await act(async () => pending.resolve(new Response("csv", { headers: { "Content-Disposition": "attachment; filename*=UTF-8''%D0%90%D1%83%D0%B4%D0%B8%D1%82.csv", "Content-Type": "text/csv; charset=utf-8" } })));
    expect(filename).toBe("Аудит.csv"); expect(screen.getByRole<HTMLButtonElement>("button", { name: "Экспорт Excel" }).disabled).toBe(false);
  });
  it.each([[422, "EXPORT_LIMIT_EXCEEDED", /более 5000/], [429, "EXPORT_BUSY", /Экспорт занят/]] as const)("handles export %s without downloading and retains retryable applied filters", async (status, code, message) => {
    const calls = network(({ url }) => url.pathname.endsWith("/export.xlsx") ? json({ error: { code } }, status) : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<AdminAudit token="auth" active />); find(); await screen.findByText(entry.action);
    fireEvent.click(screen.getByRole("button", { name: "Экспорт Excel" })); await screen.findByText(message);
    expect(download).not.toHaveBeenCalled(); expect(screen.getByRole<HTMLButtonElement>("button", { name: "Экспорт Excel" }).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Экспорт Excel" })); await waitFor(() => expect(calls.filter(call => call.url.pathname.endsWith("/export.xlsx"))).toHaveLength(2));
  });
  it.each(["hidden", "token", "reset"] as const)("aborts an export and rejects its late download after %s", async change => {
    const pending = deferred(); const calls = network(({ url }) => url.pathname.endsWith("/export.xlsx") ? pending.promise : undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const view = render(<AdminAudit token="auth" active />); find(); await screen.findByText(entry.action);
    fireEvent.click(screen.getByRole("button", { name: "Экспорт Excel" })); const exportCall = calls.at(-1)!;
    if (change === "reset") fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));
    else view.rerender(<AdminAudit token={change === "token" ? "new" : "auth"} active={change !== "hidden"} />);
    expect(exportCall.init.signal?.aborted).toBe(true);
    await act(async () => pending.resolve(new Response("late csv", { headers: { "Content-Type": "text/csv" } })));
    expect(download).not.toHaveBeenCalled(); expect(calls).toHaveLength(2);
  });
  it("contains long IDs, sticky headers and theme rules within the registry scope", () => {
    expect(styles).toContain('.arx .arx-table th { position: sticky');
    expect(styles).toContain('[data-theme="dark"] .arx'); expect(styles).toContain("overflow-wrap: anywhere");
    expect(styles).not.toMatch(/(?:^|\n)(?:button|input|table|\.admin-panel)\s*\{/);
    expect(styles).toMatch(/button\.dtr-trigger\[aria-expanded="true"\] \{ outline: none; border-color: var\(--arx-accent\); background: var\(--arx-bg\);[^}]*box-shadow: 0 0 0 3px var\(--arx-ring\); \}/);
    expect(styles).toMatch(/:is\(input, select\)[^{]*:focus-visible,/);
  });
});
