export type InteractionRating = { score: number; comment: string | null };
export type InteractionRatingsPage = {
  user_id: string;
  average_score: number | null;
  ratings_count: number;
  items: (InteractionRating & { ticket_id: string; author_id: string; author_name: string | null; created_at: string })[];
  limit: number;
  offset: number;
  has_more: boolean;
};

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const scoreValid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5;
const commentValid = (value: unknown) => value === null || typeof value === "string";

const interactionWhitespace = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x001c, 0x001d, 0x001e, 0x001f, 0x0020,
  0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

export function normalizeInteractionComment(comment: string | null): string | null {
  if (comment === null) return null;
  let start = 0;
  let end = comment.length;
  while (start < end && interactionWhitespace.has(comment.charCodeAt(start))) start++;
  while (end > start && interactionWhitespace.has(comment.charCodeAt(end - 1))) end--;
  return comment.slice(start, end) || null;
}

export function interactionPayload(score: number | null, comment: string): { interaction_rating?: InteractionRating } {
  if (score === null) return {};
  if (!scoreValid(score) || comment.length > 10000) throw new Error("Проверьте оценку и длину комментария.");
  return { interaction_rating: { score, comment: normalizeInteractionComment(comment) } };
}

export function validateInteractionResolve(value: unknown, ticketId: string, expected: InteractionRating | null) {
  if (!record(value) || value.ticket_id !== ticketId || !["RESOLVED", "CLOSED"].includes(String(value.status)) || typeof value.already_resolved !== "boolean")
    throw new Error("Не удалось подтвердить закрытие обращения. Повторите тот же запрос.");
  const rating = value.interaction_rating;
  if (expected === null ? rating !== null : !record(rating) || rating.score !== expected.score || !(rating.comment === null || typeof rating.comment === "string") || normalizeInteractionComment(rating.comment) !== normalizeInteractionComment(expected.comment))
    throw new Error("Не удалось подтвердить сохранение оценки. Повторите тот же запрос.");
}

export function validateInteractionPage(value: unknown, userId: string, offset: number): InteractionRatingsPage {
  if (!record(value) || value.user_id !== userId || value.offset !== offset || value.limit !== 20 || typeof value.has_more !== "boolean" ||
    typeof value.ratings_count !== "number" || !Number.isInteger(value.ratings_count) || value.ratings_count < 0 ||
    (value.ratings_count === 0 ? value.average_score !== null : typeof value.average_score !== "number" || !Number.isFinite(value.average_score) || value.average_score < 1 || value.average_score > 5) ||
    !Array.isArray(value.items) || !value.items.every(item => record(item) && scoreValid(item.score) && commentValid(item.comment) &&
      typeof item.ticket_id === "string" && typeof item.author_id === "string" && commentValid(item.author_name) && typeof item.created_at === "string" && Number.isFinite(Date.parse(item.created_at))))
    throw new Error("Некорректный ответ истории взаимодействия.");
  return value as InteractionRatingsPage;
}

export async function interactionRequest(token: string, path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`/api/v1/operator${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const detail = record(data) ? data.detail : null;
    throw new Error(typeof detail === "string" ? detail : response.status === 409 ? "Обращение уже закрыто с другими данными. Обновите обращение." : `Ошибка ${response.status}. Попробуйте снова.`);
  }
  return data;
}
