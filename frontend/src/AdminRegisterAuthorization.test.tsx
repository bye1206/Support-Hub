import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AdminAudit from "./AdminAudit";
import AdminReviews from "./AdminReviews";
import { historyStatusName, type HistoryDetail } from "./history-api";

const id = "11111111-1111-1111-1111-111111111111";
const detail: HistoryDetail = {
  ticket_id: id, conversation_id: "canonical-conversation", user_id: "historical-user", user_name: "PRIVATE_USER", user_login: "private.login", status: "CLOSED", priority: "NORMAL", assignee_id: null, category_id: null, tags: [], created_at: "2026-11-10T10:00:00Z", updated_at: "2026-11-20T10:00:00Z", resolved_at: null, closed_at: null,
  rating: { score: 2, review: "PRIVATE_REVIEW", target: "AI", created_at: "2026-11-20T10:00:00Z", reviewed_at: null },
};
const entry = { audit_id: id, entity_type: "ticket", entity_id: id, action: "PRIVATE_AUDIT_ACTION", actor_type: "SYSTEM", created_at: detail.created_at };
const review = { record_key: `support:${id}`, direction: "support", source_id: id, ticket_id: id, conversation_id: detail.conversation_id, user_id: detail.user_id, user_name: detail.user_name, user_login: detail.user_login, score: 2, comment: "PRIVATE_REGISTRY_REVIEW", created_at: detail.created_at, reviewed_at: null, operator_id: null, operator_name: null, target: "AI" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
type Call = { url: URL; init: RequestInit };
function network(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init }; calls.push(call);
    const intercepted = override?.(call); if (intercepted !== undefined) return intercepted;
    if (call.url.pathname.endsWith("/audit")) return json({ entries: [entry], has_more: false, next_cursor: null });
    if (call.url.pathname.endsWith("/reviews")) return json({ items: [review], has_more: false, next_cursor: null, summary: { support: { count: 42, average: 2, with_text: 42 }, interaction: { count: 0, average: null, with_text: 0 } } });
    if (call.url.pathname.endsWith("/messages")) return json({ messages: [{ message_id: "message", sequence_no: 1, author_type: "USER", author_name: "PRIVATE_AUTHOR", text: "PRIVATE_MESSAGE", created_at: detail.created_at }], message_page: { has_more: false, before_sequence: null, limit: 100 } });
    if (call.url.pathname.endsWith("/notes")) return json({ notes: [] });
    if (/assignment-history|sla-history/.test(call.url.pathname)) return json({ events: [] });
    return json(detail);
  }));
  return calls;
}
async function openAudit() {
  fireEvent.click(screen.getByRole("button", { name: "Найти" }));
  fireEvent.click(await screen.findByRole("button", { name: `Выбрать событие ${id}` }));
  const scroll = screen.getByRole("region", { name: "События аудита" }).querySelector<HTMLDivElement>(".arx-scroll")!;
  fireEvent.scroll(scroll, { target: { scrollTop: 145 } });
  fireEvent.click(screen.getByRole("button", { name: "Открыть обращение" }));
  await screen.findByText("PRIVATE_MESSAGE");
  return scroll;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("registry viewer revisions and authorization boundaries", () => {
  it("refreshes audit viewer canonical ratings, status and SLA without requerying audit or resetting its filters and scroll", async () => {
    let revision = 0;
    const calls = network(({ url }) => revision && url.searchParams.has("include_messages") ? json({ ...detail, status: "OPEN", rating: { ...detail.rating!, score: 5, review: `Canonical review ${revision}` }, sla_summary: { last_deadline: "2026-11-21T10:00:00Z", deadline_source: "recorded", recorded_met_events: revision + 7, recorded_breach_events: 2, legacy_events: 0 } }) : undefined);
    const view = render(<AdminAudit token="auth" active />);
    fireEvent.change(screen.getByLabelText("Тип автора"), { target: { value: "SYSTEM" } });
    const scroll = await openAudit();
    fireEvent.click(screen.getByRole("tab", { name: "Детали" }));
    expect(within(screen.getByRole("complementary")).getByText("Статус").nextElementSibling?.textContent).toBe("Закрыт");
    revision = 1; view.rerender(<AdminAudit token="auth" active ratingInvalidation={revision} />);
    await waitFor(() => expect(within(screen.getByRole("complementary")).getByText("Статус").nextElementSibling?.textContent).toBe(historyStatusName.OPEN));
    expect(within(screen.getByRole("complementary")).getByText("Соблюдён").nextElementSibling?.textContent).toBe("8");
    expect(document.body.textContent).toContain("Canonical review 1");
    const count = calls.length;
    revision = 2; view.rerender(<AdminAudit token="auth" active={false} ratingInvalidation={revision} />);
    expect(calls).toHaveLength(count);
    view.rerender(<AdminAudit token="auth" active ratingInvalidation={revision} />);
    await waitFor(() => expect(document.body.textContent).toContain("Canonical review 2"));
    expect(within(screen.getByRole("complementary")).getByText("Соблюдён").nextElementSibling?.textContent).toBe("9");
    expect(calls.filter(call => call.url.pathname.endsWith("/audit"))).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Назад в реестр" }));
    expect(scroll.scrollTop).toBe(145); expect(screen.getByLabelText<HTMLSelectElement>("Тип автора").value).toBe("SYSTEM");
    expect(screen.getByRole("complementary", { name: "Выбранное событие" }).textContent).toContain(entry.action);
  });
  it.each([401, 403])("purges the audit and every viewer descendant if canonical metadata refresh returns %s", async status => {
    let denied = false;
    const calls = network(({ url }) => denied && url.searchParams.has("include_messages") ? json({ error: { message: "PRIVATE_ERROR_BODY" } }, status) : undefined);
    const view = render(<AdminAudit token="auth" active />); await openAudit();
    denied = true; view.rerender(<AdminAudit token="auth" active ratingInvalidation={1} />);
    await screen.findByRole("alert");
    expect(document.body.textContent).not.toContain("PRIVATE_"); expect(document.body.textContent).not.toContain(id);
    expect(screen.queryByRole("region", { name: "Связанное обращение" })).toBeNull();
    expect(calls.filter(call => call.url.pathname.endsWith("/audit"))).toHaveLength(1);
    denied = false; fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await screen.findByText(entry.action);
    expect(screen.queryByRole("region", { name: "Связанное обращение" })).toBeNull();
    expect(calls.filter(call => call.url.pathname.endsWith("/audit"))).toHaveLength(2);
    expect(calls.at(-1)!.url.searchParams.has("cursor")).toBe(false);
  });
  it("purges hidden registry caches on a same-session descendant denial and rejects concurrent late successes", async () => {
    const pending = deferred(); let hold = false; let denied = false;
    network(({ url }) => {
      if (hold && url.pathname.endsWith("/reviews")) return pending.promise;
      if (denied && url.pathname.endsWith("/messages")) return json({ detail: "PRIVATE_ERROR_BODY" }, 403);
    });
    const view = render(<><AdminReviews token="auth" active /><AdminAudit token="auth" active={false} /></>);
    fireEvent.click(screen.getByRole("button", { name: "Найти" })); await screen.findByText("PRIVATE_REGISTRY_REVIEW");
    hold = true;
    view.rerender(<><AdminReviews token="auth" active ratingInvalidation={1} /><AdminAudit token="auth" active={false} /></>);
    view.rerender(<><AdminReviews token="auth" active={false} ratingInvalidation={1} /><AdminAudit token="auth" active /></>);
    await openAudit();
    denied = true;
    view.rerender(<><AdminReviews token="auth" active={false} ratingInvalidation={1} /><AdminAudit token="auth" active ratingInvalidation={1} /></>);
    await screen.findByRole("alert");
    await act(async () => pending.resolve(json({ items: [review], has_more: false, next_cursor: null })));
    expect(document.body.textContent).not.toContain("PRIVATE_");
    view.rerender(<><AdminReviews token="auth" active ratingInvalidation={1} /><AdminAudit token="auth" active={false} ratingInvalidation={1} /></>);
    expect(screen.getByRole("alert").textContent).toContain("Доступ запрещён");
    expect(document.body.textContent).not.toContain("42 оценок");
    expect(document.body.textContent).not.toContain("PRIVATE_");
  });
  it("rejects aborted metadata on hidden transition and reconciles the same viewer on return", async () => {
    const pending = deferred(); let phase = 0;
    const calls = network(({ url }) => url.searchParams.has("include_messages") && phase ? phase === 1 ? pending.promise : json({ ...detail, rating: { ...detail.rating!, review: "Fresh after resume" } }) : undefined);
    const view = render(<AdminAudit token="auth" active />); await openAudit();
    phase = 1; view.rerender(<AdminAudit token="auth" active ratingInvalidation={1} />);
    const pendingCalls = calls.filter(call => call.url.searchParams.has("include_messages")).slice(-2);
    view.rerender(<AdminAudit token="auth" active={false} ratingInvalidation={1} />);
    expect(pendingCalls.every(call => call.init.signal?.aborted)).toBe(true);
    phase = 2; view.rerender(<AdminAudit token="auth" active ratingInvalidation={1} />);
    await waitFor(() => expect(document.body.textContent).toContain("Fresh after resume"));
    await act(async () => pending.resolve(json({ ...detail, rating: { ...detail.rating!, review: "STALE_PRIVATE" } })));
    expect(document.body.textContent).not.toContain("STALE_PRIVATE");
    expect(calls.filter(call => call.url.pathname.endsWith("/audit"))).toHaveLength(1);
  });
});
