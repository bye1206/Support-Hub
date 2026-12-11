import { moscowRange, type DateTimeRangeValue } from "./moscow-time";
import { reportAuthorizationFailure, RequestError } from "./request-authorization";

export type ReviewDirection = "support" | "interaction";
export type ReviewFilters = { direction: ReviewDirection | "all"; range: DateTimeRangeValue; score: string; hasText: "" | "true" | "false"; operatorId: string; user: string; ticketId: string; target: "" | "AI" | "OPERATOR" | "unknown" };
export type AuditFilters = { range: DateTimeRangeValue; action: string; actorType: "" | "USER" | "AI" | "OPERATOR" | "SYSTEM"; entityType: string; entityId: string };
export type AdminReview = { record_key: string; direction: ReviewDirection; source_id: string; ticket_id: string; conversation_id: string; user_id: string; user_name: string | null; user_login: string | null; score: number; comment: string | null; created_at: string; reviewed_at: string | null; operator_id: string | null; operator_name: string | null; target: "AI" | "OPERATOR" | "unknown" | null };
export type ReviewSummary = Record<ReviewDirection, { count: number; average: number | null; with_text: number }>;
export type AuditEntry = { audit_id: string; actor_type: "USER" | "AI" | "OPERATOR" | "SYSTEM"; action: string; entity_type: string; entity_id: string | null; created_at: string };
export type AdminPage<T> = { items: T[]; next_cursor: string | null; has_more: boolean; summary?: ReviewSummary };
export const emptyRegisterRange: DateTimeRangeValue = { startDate: "", endDate: "", startTime: "00:00", endTime: "23:59" };
export const emptyReviewFilters: ReviewFilters = { direction: "all", range: emptyRegisterRange, score: "", hasText: "", operatorId: "", user: "", ticketId: "", target: "" };
export const emptyAuditFilters: AuditFilters = { range: emptyRegisterRange, action: "", actorType: "", entityType: "", entityId: "" };
export const reviewDirectionLabel: Record<ReviewDirection, string> = { support: "Пользователь → поддержка", interaction: "Оператор → пользователь" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function put(query: URLSearchParams, key: string, value: string, fullId = false) {
  const normalized = value.trim();
  if (!normalized) return;
  if (fullId && !uuid.test(normalized)) throw new Error("Укажите полный UUID в фильтре ID или оператора.");
  query.set(key, normalized);
}
function period(range: DateTimeRangeValue) {
  const query = new URLSearchParams();
  Object.entries(moscowRange(range)).forEach(([key, value]) => query.set(key, value));
  return query;
}
export function reviewQuery(filters: ReviewFilters) {
  const query = period(filters.range);
  query.set("direction", filters.direction);
  if (filters.score) {
    if (filters.score !== "low" && !/^[1-5]$/.test(filters.score)) throw new Error("Оценка должна быть от 1 до 5.");
    query.set("min_score", filters.score === "low" ? "1" : filters.score);
    query.set("max_score", filters.score === "low" ? "3" : filters.score);
  }
  put(query, "has_text", filters.hasText);
  put(query, "operator_id", filters.operatorId, true);
  put(query, "user", filters.user);
  put(query, "ticket_id", filters.ticketId, true);
  if (filters.direction === "support") put(query, "target", filters.target);
  return query;
}
export function auditQuery(filters: AuditFilters) {
  const query = period(filters.range);
  put(query, "action", filters.action);
  put(query, "actor_type", filters.actorType);
  put(query, "entity_type", filters.entityType);
  put(query, "entity_id", filters.entityId, true);
  return query;
}
export async function adminResponse(token: string, path: string, signal: AbortSignal) {
  const response = await fetch(`/api/v1/admin${path}`, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!response.ok) {
    reportAuthorizationFailure(token, response.status);
    const body = await response.json().catch(() => null);
    const code = body?.error?.code;
    if (code === "EXPORT_LIMIT_EXCEEDED") throw new RequestError(response.status, "Найдено более 5000 событий. Уточните применённые фильтры; частичный файл не выгружается.");
    if (code === "EXPORT_BUSY") throw new RequestError(response.status, "Экспорт занят. Повторите попытку позже.");
    if (code === "INVALID_CURSOR" || (code === "VALIDATION_ERROR" && body?.error?.message === "Invalid history cursor")) throw new RequestError(response.status, "Курсор устарел. Нажмите «Найти», чтобы начать поиск заново.");
    throw new RequestError(response.status, `Ошибка ${response.status}. ${response.status === 422 ? "Проверьте фильтры." : "Не удалось загрузить данные. Повторите попытку."}`);
  }
  return response;
}
export async function adminRequest(token: string, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await adminResponse(token, path, signal);
  const data: unknown = await response.json();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return data;
}
export function auditExportFilename(response: Response) {
  const disposition = response.headers.get("Content-Disposition") || "";
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  let name = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean)?.trim();
  if (extended) { try { name = decodeURIComponent(extended.trim()); } catch { name = undefined; } }
  const safe = name?.split(/[\\/]/).at(-1)?.split("").filter(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127).join("");
  return safe && /\.(xlsx|csv)$/i.test(safe) ? safe : response.headers.get("Content-Type")?.toLowerCase().includes("csv") ? "audit_export.csv" : "audit_export.xlsx";
}
export const decodeReviews = (data: unknown) => data as AdminPage<AdminReview>;
export const decodeAudit = (data: unknown): AdminPage<AuditEntry> => { const page = data as { entries: AuditEntry[]; next_cursor: string | null; has_more: boolean }; return { items: page.entries, next_cursor: page.next_cursor, has_more: page.has_more }; };
export const reviewIdentity = (item: AdminReview) => item.record_key;
export const auditIdentity = (item: AuditEntry) => item.audit_id;
export function reviewPeople(item: AdminReview) {
  const user = item.user_name || item.user_login || "Имя пользователя неизвестно";
  const operator = item.operator_name || "Имя оператора неизвестно";
  return item.direction === "interaction" ? { author: operator, recipient: user } : { author: user, recipient: item.target === "AI" ? "ИИ" : item.target === "OPERATOR" ? operator : "Получатель неизвестен" };
}
