import { afterEach, describe, expect, it, vi } from "vitest";
import { adminResponse, auditExportFilename, auditQuery, emptyAuditFilters, emptyReviewFilters, reviewPeople, reviewQuery, type AdminReview } from "./admin-registers-api";

const id = "11111111-1111-1111-1111-111111111111";
const range = { startDate: "2026-11-10", endDate: "2026-11-11", startTime: "09:12", endTime: "18:34" };
afterEach(() => vi.unstubAllGlobals());

describe("admin registry API contracts", () => {
  it.each([401, 403, 422, 500])("tracks HTTP %s without exposing response details", async status => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "PRIVATE_NAME private@example.test" }, detail: "PRIVATE_DETAILS" }), { status })));
    const error = await adminResponse("auth", "/reviews", new AbortController().signal).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status });
    expect((error as Error).message).not.toMatch(/PRIVATE|private@example/);
  });
  it("builds a single server union with exact UUIDs, text and inclusive low scores", () => {
    expect(Object.fromEntries(reviewQuery({ ...emptyReviewFilters, range, operatorId: id, ticketId: id, user: " user@example.test ", score: "low", hasText: "false" }))).toEqual({ direction: "all", created_from: "2026-11-10T06:12:00.000Z", created_to: "2026-11-11T15:35:00.000Z", operator_id: id, ticket_id: id, user: "user@example.test", min_score: "1", max_score: "3", has_text: "false" });
  });
  it.each([1, 2, 3, 4, 5])("uses equal score bounds for exact score %s", score => {
    const query = reviewQuery({ ...emptyReviewFilters, score: String(score) });
    expect(query.get("min_score")).toBe(String(score)); expect(query.get("max_score")).toBe(String(score));
  });
  it.each(["all", "support", "interaction"] as const)("scopes target and full operator UUID for %s", direction => {
    const query = reviewQuery({ ...emptyReviewFilters, direction, operatorId: id, target: "AI" });
    expect(query.get("operator_id")).toBe(id);
    expect(query.get("target")).toBe(direction === "support" ? "AI" : null);
    expect(query.has("assignee")).toBe(false);
  });
  it("rejects partial IDs, operator aliases, invalid score and incomplete periods", () => {
    for (const operatorId of ["me", "unassigned", "1111"]) expect(() => reviewQuery({ ...emptyReviewFilters, operatorId })).toThrow("полный UUID");
    expect(() => reviewQuery({ ...emptyReviewFilters, ticketId: "1111" })).toThrow();
    expect(() => reviewQuery({ ...emptyReviewFilters, score: "6" })).toThrow();
    expect(() => auditQuery({ ...emptyAuditFilters, entityId: "1111" })).toThrow();
    expect(() => auditQuery({ ...emptyAuditFilters, range: { ...range, endDate: "" } })).toThrow();
  });
  it("allowlists audit filters with Moscow bounds and no paging or details", () => {
    expect(Object.fromEntries(auditQuery({ ...emptyAuditFilters, range, action: " ticket.closed ", actorType: "SYSTEM", entityType: "ticket", entityId: id }))).toEqual({ created_from: "2026-11-10T06:12:00.000Z", created_to: "2026-11-11T15:35:00.000Z", action: "ticket.closed", actor_type: "SYSTEM", entity_type: "ticket", entity_id: id });
    expect(auditQuery(emptyAuditFilters).toString()).toBe("");
  });
  it("attributes AI and interaction authors without inventing a current assignee", () => {
    const item = { direction: "support", target: "AI", user_name: "Анна", operator_name: "Иван" } as AdminReview;
    expect(reviewPeople(item)).toEqual({ author: "Анна", recipient: "ИИ" });
    expect(reviewPeople({ ...item, direction: "interaction" })).toEqual({ author: "Иван", recipient: "Анна" });
    expect(reviewPeople({ ...item, target: "unknown" }).recipient).toBe("Получатель неизвестен");
    expect(reviewPeople({ ...item, target: "OPERATOR", operator_name: null }).recipient).toBe("Имя оператора неизвестно");
  });
  it.each([
    ['attachment; filename="audit.xlsx"', "text/csv", "audit.xlsx"],
    ["attachment; filename=audit.csv", "application/octet-stream", "audit.csv"],
    ["attachment; filename*=UTF-8''%D0%90%D1%83%D0%B4%D0%B8%D1%82.csv", "text/csv", "Аудит.csv"],
    ["", "text/csv; charset=utf-8", "audit_export.csv"],
    ['attachment; filename="bad.html"', "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "audit_export.xlsx"],
    ["attachment; filename*=UTF-8''%XX", "text/csv", "audit_export.csv"],
  ])("resolves a safe download name from %s", (disposition, mime, expected) => {
    expect(auditExportFilename(new Response("", { headers: { "Content-Disposition": disposition, "Content-Type": mime } }))).toBe(expected);
  });
  it.each([[422, "EXPORT_LIMIT_EXCEEDED", "5000"], [429, "EXPORT_BUSY", "занят"], [422, "VALIDATION_ERROR", "Курсор устарел"]])("handles %s %s", async (status, code, expected) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code, message: "Invalid history cursor" } }), { status: Number(status) }));
    vi.stubGlobal("fetch", fetcher);
    await expect(adminResponse("auth", "/audit/export.xlsx?action=one", new AbortController().signal)).rejects.toThrow(String(expected));
    expect(fetcher.mock.calls).toHaveLength(1);
  });
});
