import { historyRequest } from "./history-api";
import type { Status } from "./workspace-model";

export type TeamPage<T> = { items: T[]; total: number; limit: number; offset: number; has_more: boolean };
export type TeamOperator = {
  operator_id: string; display_name: string | null; email: string; role: string;
  presence_status: "ACTIVE" | "LUNCH" | "BREAK" | "OFFLINE"; presence_since: string;
  open_tickets: number; max_active_tickets: number; avg_rating: number | null; ratings_count: number;
};
export type TeamChat = {
  ticket_id: string; conversation_id: string; user_id: string; user_name: string | null; user_login: string | null;
  status: Status; priority: string; tags: string[]; created_at: string; updated_at: string; last_activity_at: string;
  sla_deadline: string | null; sla_breached_at: string | null;
};
export type TeamOverview = { operator: TeamOperator; tickets: TeamPage<TeamChat> };
export type TeamPeriod = { period: "all" | "day" | "month"; date: string; month: string };
export type TeamPeriodInfo = { period: TeamPeriod["period"]; from: string | null; to: string | null; timezone: "UTC" };
export type TeamStats = {
  operator_id: string; period: TeamPeriodInfo; chats: number; avg_rating: number | null;
  ratings_count: number; reviews_count: number; sla_breached: number;
  presence_seconds: Record<TeamOperator["presence_status"], number>;
};
export type TeamReview = {
  rating_id: string; ticket_id: string; conversation_id: string; user_id: string; user_name: string | null;
  user_login: string | null; score: number; review: string | null; target: string | null;
  created_at: string; reviewed_at: string | null;
};
export type TeamReviews = TeamPage<TeamReview> & { operator_id: string; period: TeamPeriodInfo };
export type TeamOverviewOptions = { offset?: number; includeOffline?: boolean; search?: string; operatorId?: string; ticketsOffset?: number };
export function teamOverviewPath({ offset = 0, includeOffline = false, search = "", operatorId, ticketsOffset = 0 }: TeamOverviewOptions = {}) {
  const query = new URLSearchParams({ limit: "25", offset: String(offset), include_offline: String(operatorId ? true : includeOffline), tickets_limit: "20", tickets_offset: String(ticketsOffset) });
  if (operatorId) query.set("operator_id", operatorId);
  else if (search.trim()) query.set("search", search.trim());
  return `/team/overview?${query}`;
}
export function teamPeriodQuery(value: TeamPeriod) {
  const query = new URLSearchParams({ period: value.period });
  if (value.period === "day") query.set("date", value.date);
  if (value.period === "month") query.set("month", value.month);
  return query;
}
export function teamStatsPath(operatorId: string, period: TeamPeriod) {
  return `/team/${encodeURIComponent(operatorId)}/stats?${teamPeriodQuery(period)}`;
}
export function teamReviewsPath(operatorId: string, period: TeamPeriod, offset: number, low: boolean) {
  const query = teamPeriodQuery(period);
  query.set("limit", "20");
  query.set("offset", String(offset));
  if (low) query.set("max_score", "3");
  return `/team/${encodeURIComponent(operatorId)}/reviews?${query}`;
}
export const teamRequest = historyRequest;
