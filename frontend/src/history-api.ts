import { statusName, type Message, type Ticket, type Status } from "./workspace-model";
import { hasAuthorizationScope, reportAuthorizationFailure, RequestError } from "./request-authorization";

export const historyStatusName = { ...statusName, CLOSED: "Закрыт" };
import { formatMoscow, moscowRange } from "./moscow-time";

export type HistoryMode = "global" | "user";
export type HistoryFilters = {
  from: string;
  to: string;
  startTime: string;
  endTime: string;
  query: string;
  searchType: "name" | "login" | "email" | "text" | "id";
  operator: string;
  status: Status | "";
};
export const emptyHistoryFilters: HistoryFilters = {
  from: "", to: "", startTime: "00:00", endTime: "23:59", query: "", searchType: "name", operator: "", status: "",
};
export type HistoryScope = { mode: HistoryMode; userId?: string; excludeTicketId?: string };
export type HistoryList = { tickets: Ticket[]; limit: number; has_more: boolean; next_cursor: string | null };
export type HistoryOperator = { operator_id: string; display_name: string | null; email: string; is_active: boolean; is_self: boolean };
export type HistoryOperators = { operators: HistoryOperator[]; has_more: boolean; next_cursor: string | null };
export type HistoryMessagePage = {
  messages: Message[];
  message_page: { has_more: boolean; before_sequence: number | null; limit: number };
};
export type HistoryDetail = Ticket & {
  closed_at: string | null;
  resolved_at: string | null;
  rating: { score: number; review: string | null; target: string | null; created_at: string; reviewed_at: string | null; attributed_operator_id?: string | null } | null;
  completion?: { event_id: string; status: Status; completed_at: string; reason: string | null; snapshot_source: "recorded" | "legacy_unknown"; category_path: { category_id: string; name: string }[] | null; assignee: { operator_id: string; display_name: string | null; email: string | null } | null } | null;
  historical_participants?: { participation_id: string; operator_id: string; display_name: string | null; email: string | null; invited_by_operator_id: string | null; joined_at: string; left_at: string | null; snapshot_source: "recorded" | "legacy_unknown" }[];
  interaction_rating?: { author_id: string; author_name: string | null; score: number; comment: string | null; created_at: string } | null;
  sla_summary?: { last_deadline: string | null; deadline_source: "recorded" | "legacy_unknown"; recorded_met_events: number; recorded_breach_events: number; legacy_events: number };
};
export type HistoryNote = { note_id: string; author_name?: string | null; body: string; created_at: string };
export type HistoryMove = { action: string; actor_name?: string | null; assignee_name?: string | null; assignee_id: string | null; specialist_name?: string | null; created_at: string };

export function historyQuery(filters: HistoryFilters, scope: HistoryScope): URLSearchParams {
  if (scope.mode === "user" && !scope.userId) throw new Error("Не указан пользователь истории");
  const query = new URLSearchParams();
  if (scope.mode === "user") query.set("user_id", scope.userId!);
  if (scope.excludeTicketId) query.set("exclude_ticket_id", scope.excludeTicketId);
  const range = moscowRange({ startDate: filters.from, endDate: filters.to, startTime: filters.startTime, endTime: filters.endTime });
  if (range.created_from) query.set("created_from", range.created_from);
  if (range.created_to) query.set("created_to", range.created_to);
  if (filters.operator) query.set("assignee", filters.operator);
  if (filters.status) query.set("status", filters.status);
  if (filters.query.trim()) query.set(filters.searchType === "text" ? "text" : filters.searchType === "id" ? "q" : "user", filters.query.trim());
  return query;
}

export async function historyResponse(token: string, path: string, signal: AbortSignal): Promise<Response> {
  const pending = fetch(`/api/v1/operator${path}`, {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
  const response = await (hasAuthorizationScope(token) ? pending.catch((cause: unknown) => {
    if (!signal.aborted) throw new RequestError(0, "Ошибка сети. Повторите попытку.");
    throw cause;
  }) : pending);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!response.ok) {
    reportAuthorizationFailure(token, response.status);
    const body = await response.json().catch(() => null);
    if (body?.error?.code === "EXPORT_LIMIT_EXCEEDED") throw new Error("Найдено более 5000 обращений. Уточните фильтры для экспорта; данные не выгружены частично.");
    if (hasAuthorizationScope(token)) throw new RequestError(response.status, `Ошибка ${response.status}. Не удалось загрузить данные. Повторите попытку.`);
    throw new Error(body?.error?.message || (typeof body?.detail === "string" ? body.detail : null) || `Ошибка ${response.status}`);
  }
  return response;
}

export async function historyRequest<T>(token: string, path: string, signal: AbortSignal): Promise<T> {
  const response = await historyResponse(token, path, signal);
  const pending = response.json();
  const data: T = await (hasAuthorizationScope(token) ? pending.catch((cause: unknown) => {
    if (!signal.aborted) throw new RequestError(response.status, "Не удалось прочитать данные. Повторите попытку.");
    throw cause;
  }) : pending);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return data;
}

export function saveHistoryBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type HistoryExportImage = { row: number; name: string; data_url: string };
export type HistoryExportReport = { columns: string[]; rows: string[][]; images?: HistoryExportImage[]; count: number; truncated: boolean };

export function escapeHistoryHtml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const searchTypeLabel: Record<HistoryFilters["searchType"], string> = { name: "Пользователь", login: "Логин", email: "Email", text: "Текст сообщения", id: "ID обращения" };
const dayLabel = (value: string) => value.split("-").reverse().join(".");

export function historyFilterSummary(filters: HistoryFilters, scope: HistoryScope & { userName?: string; operatorLabel?: string }): string[] {
  const lines: string[] = [];
  if (scope.mode === "user") lines.push(`Пользователь: ${scope.userName || scope.userId || ""}`);
  if (scope.excludeTicketId) lines.push(`Исключено обращение: ${scope.excludeTicketId}`);
  if (filters.from || filters.to) lines.push(`Период создания: ${dayLabel(filters.from)} ${filters.startTime} — ${dayLabel(filters.to)} ${filters.endTime}`);
  if (filters.query.trim()) lines.push(`${searchTypeLabel[filters.searchType]}: ${filters.query.trim()}`);
  if (filters.operator) lines.push(`Оператор: ${filters.operator === "me" ? "Только мои" : filters.operator === "unassigned" ? "Без назначения" : scope.operatorLabel || filters.operator}`);
  if (filters.status) lines.push(`Статус: ${historyStatusName[filters.status]}`);
  return lines.length ? lines : ["Без фильтров"];
}

export function historyReportHtml(report: HistoryExportReport, summary: string[], generatedAt: string): string {
  const title = "Выгрузка истории обращений";
  const head = report.columns.map(column => `<th>${escapeHistoryHtml(column)}</th>`).join("");
  const shots = new Map<number, HistoryExportImage[]>();
  for (const image of report.images ?? []) {
    if (!image.data_url.startsWith("data:image/") || image.data_url.includes(" ")) continue;
    shots.set(image.row, [...(shots.get(image.row) ?? []), image]);
  }
  const body = report.rows.length
    ? report.rows.map((row, rowIndex) => `<tr>${report.columns.map((_, index) => {
      const text = escapeHistoryHtml(row[index]);
      const pictures = index === report.columns.length - 1 ? (shots.get(rowIndex) ?? []) : [];
      const html = pictures.map(image => `<img alt="${escapeHistoryHtml(image.name)}" src="${image.data_url}">`).join("");
      return `<td>${text}${html}</td>`;
    }).join("")}</tr>`).join("")
    : `<tr><td class="empty" colspan="${Math.max(1, report.columns.length)}">Обращений по заданным фильтрам нет.</td></tr>`;
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>${escapeHistoryHtml(`${title} ${generatedAt}`)}</title><style>
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; background: #fff; color: #000; font: 8.5pt/1.3 Inter, "Segoe UI", Arial, sans-serif; }
header { border-bottom: 2px solid #e2001a; padding-bottom: 6px; margin-bottom: 8px; }
h1 { margin: 0 0 4px; font-size: 14pt; color: #000; }
h1::before { content: ""; display: inline-block; width: 4px; height: 14pt; margin-right: 6px; vertical-align: -2pt; background: #e2001a; }
ul { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 2px 14px; }
p { margin: 4px 0 0; color: #333; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
thead { display: table-header-group; }
tr { page-break-inside: avoid; break-inside: avoid; }
th { background: #000; color: #fff; text-align: left; font-weight: 600; border: 1px solid #000; }
th, td { padding: 3px 4px; vertical-align: top; overflow-wrap: anywhere; }
td { border: 1px solid #bbb; }
td img { display: block; max-width: 140px; max-height: 90px; margin-top: 4px; }
tbody tr:nth-child(even) td { background: #f4f4f4; }
th:first-child { width: 17%; }
.empty { text-align: center; color: #e2001a; }
</style></head><body><header><h1>${escapeHistoryHtml(title)}</h1><ul>${summary.map(line => `<li>${escapeHistoryHtml(line)}</li>`).join("")}</ul><p>Сформировано: ${escapeHistoryHtml(generatedAt)} · Обращений: ${escapeHistoryHtml(report.rows.length)}</p></header><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
}

export function printHistoryReport(html: string, onDone?: () => void): () => void {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.title = "Выгрузка истории обращений";
  Object.assign(frame.style, { position: "fixed", right: "0", bottom: "0", width: "0", height: "0", border: "0", opacity: "0", pointerEvents: "none" });
  document.body.append(frame);
  let timer = 0;
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    window.clearTimeout(timer);
    frame.contentWindow?.removeEventListener("afterprint", cleanup);
    frame.remove();
    onDone?.();
  };
  const view = frame.contentWindow;
  if (!view) { cleanup(); throw new Error("Не удалось подготовить печать. Повторите попытку."); }
  try {
    view.document.open();
    view.document.write(html);
    view.document.close();
    view.addEventListener("afterprint", cleanup);
    timer = window.setTimeout(cleanup, 120000);
    view.focus();
    view.print();
  } catch {
    cleanup();
    throw new Error("Не удалось открыть печать. Разрешите печать в браузере и повторите попытку.");
  }
  return cleanup;
}

export function historyMoveLabel(move: HistoryMove): string {
  if (move.action === "specialist.invited") return `${move.actor_name || "Оператор"} пригласил ${move.specialist_name || "коллегу"}`;
  if (move.action === "specialist.left") return `${move.specialist_name || move.actor_name || "Специалист"} покинул чат`;
  if (move.action === "handoff.accepted") return "Принято у ИИ";
  if (move.action === "ticket.assignment_queued") return `Ожидает места у ${move.assignee_name || "оператора"}`;
  return move.assignee_id ? `Назначено: ${move.assignee_name || move.assignee_id}` : "Снято назначение";
}

export const historyDate = (value?: string | null) => value ? formatMoscow(value) : "Нет данных";

export function meaningfulHistoryFilters(filters: HistoryFilters): boolean {
  return Boolean(filters.query.trim() || filters.from || filters.to || filters.operator || filters.status);
}

export function validateHistoryFilters(filters: HistoryFilters): string {
  if (!meaningfulHistoryFilters(filters)) return "Укажите хотя бы один фильтр для поиска.";
  if (filters.searchType === "id" && filters.query.trim() && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filters.query.trim())) return "Укажите полный UUID обращения.";
  try { historyQuery(filters, { mode: "global" }); } catch (cause) { return cause instanceof Error ? cause.message : "Проверьте период."; }
  return "";
}
