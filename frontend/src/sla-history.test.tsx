import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import HistoryDetails from "./HistoryDetails";
import { formatMoscow } from "./moscow-time";
import { emptyQueueCounts } from "./queue-model";
import { formatSlaHistoryEvent } from "./sla-history";
import type { SlaHistoryEvent, Ticket } from "./workspace-model";

const deadline = "2026-11-10T10:15:00+00:00";
const base = { from_status: null, to_status: null, changed_at: "2026-11-10T10:10:00+00:00", sla_deadline: deadline };
const fixtures: { event: SlaHistoryEvent; label: string; outcome: string | null; captured: boolean }[] = [
  { event: { ...base, kind: "sla_armed", sla_outcome: "armed" }, label: "Отсчёт SLA начат", outcome: "отсчёт начат", captured: true },
  { event: { ...base, kind: "sla_met", sla_outcome: "on_time" }, label: "Ответ в срок", outcome: "в срок", captured: true },
  { event: { ...base, kind: "sla_breached", sla_outcome: "breached" }, label: "Срок SLA нарушен", outcome: "срок нарушен", captured: true },
  { event: { ...base, kind: "sla_reply", changed_at: "2026-11-10T10:16:00+00:00", sla_outcome: "late" }, label: "Ответ с опозданием", outcome: "с опозданием", captured: true },
  { event: { ...base, kind: "sla_stopped", sla_outcome: "stopped" }, label: "Отсчёт SLA остановлен", outcome: "отсчёт остановлен", captured: true },
  { event: { ...base, kind: "sla_met", sla_deadline: null, sla_outcome: null }, label: "Ответ оператора, срок не сохранён", outcome: null, captured: false },
  { event: { ...base, kind: "sla_reply", sla_outcome: "on_time" }, label: "Ответ в срок", outcome: "в срок", captured: true },
  { event: { ...base, kind: "sla_met", sla_outcome: null }, label: "Ответ оператора", outcome: null, captured: true },
  { event: { kind: "sla_met", from_status: null, to_status: null, changed_at: base.changed_at }, label: "Ответ оператора, срок не сохранён", outcome: null, captured: false },
  { event: { ...base, kind: "status", from_status: "OPEN", to_status: "CLOSED", sla_deadline: null, sla_outcome: null }, label: "В работе → Закрыт", outcome: null, captured: false },
  { event: { ...base, kind: "status", to_status: "OPEN", sla_deadline: null, sla_outcome: null }, label: "Статус: В работе", outcome: null, captured: false },
  { event: { ...base, kind: "status", from_status: "OPEN", sla_deadline: null, sla_outcome: null }, label: "Предыдущий статус: В работе; новый статус не сохранён", outcome: null, captured: false },
  { event: { ...base, kind: "status", sla_deadline: null, sla_outcome: null }, label: "Изменение статуса: переход не сохранён", outcome: null, captured: false },
  { event: { ...base, kind: "future_event", sla_outcome: null }, label: "Неизвестное событие истории", outcome: null, captured: true },
  { event: JSON.parse(JSON.stringify({ ...base, kind: "sla_reply", sla_deadline: "invalid-date", sla_outcome: "future_outcome" })) as SlaHistoryEvent, label: "Ответ оператора, срок не сохранён", outcome: "неизвестен", captured: false },
  { event: { ...base, kind: "status", to_status: "FUTURE_STATUS", sla_deadline: null }, label: "Статус: Неизвестный статус", outcome: null, captured: false },
];
const ticket: Ticket = { ticket_id: "11111111-2222-3333-4444-555555555555", conversation_id: "conversation", user_id: "historical-user", user_name: "Пользователь", status: "OPEN", priority: "NORMAL", assignee_id: "operator", category_id: null, tags: [], created_at: base.changed_at, updated_at: base.changed_at };
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "test-token" }));
  vi.stubGlobal("WebSocket", class { close() {} send() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path.endsWith("/sla-history")) return json({ events: fixtures.map(item => item.event) });
    if (path.endsWith("/me")) return json({ operator_id: "operator", display_name: "Оператор", email: "operator@test", role: "OPERATOR" });
    if (path.endsWith("/queue")) return json({ tickets: [ticket], counts: { ...emptyQueueCounts, mine: 1, mine_all: 1, working: 1 }, has_more: false, next_offset: null });
    if (path.endsWith("/assignment-history")) return json({ events: [] });
    if (path.endsWith("/categories")) return json({ categories: [] });
    if (path.endsWith("/notes")) return json({ notes: [] });
    if (path.endsWith("/tag-details")) return json({ tags: [] });
    if (path.endsWith("/interaction-ratings")) return json({ user_id: ticket.user_id, average_score: null, ratings_count: 0, items: [], limit: 20, offset: 0, has_more: false });
    if (path.endsWith(`/tickets/${ticket.ticket_id}`)) return json({ ...ticket, messages: [], rating: null, closed_at: null, resolved_at: null });
    if (path.endsWith("/tickets")) return json({ tickets: [ticket] });
    return json({});
  }));
});
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

function assertDescription(description: string, fixture: typeof fixtures[number]) {
  expect(description).toContain(fixture.label);
  if (fixture.outcome) expect(description).toContain(`Результат: ${fixture.outcome}`);
  else if (fixture.event.kind !== "status") expect(description).toContain("Результат не сохранён");
  if (fixture.captured) {
    expect(description).toContain(`Зафиксированный срок: ${formatMoscow(deadline)}`);
    expect(description).toContain("13:15");
    expect(description).not.toContain("UTC+3");
  } else expect(description).not.toContain("Зафиксированный срок:");
  if (fixture.event.kind === "sla_met" && !fixture.event.sla_outcome) {
    expect(description).not.toContain("Ответ в срок");
    expect(description).not.toContain("SLA выполнен");
  }
  for (const invalid of ["null", "undefined", "future_event", "future_outcome", "FUTURE_STATUS", "Invalid Date", "Таймаут"]) expect(description).not.toContain(invalid);
}

describe("shared SLA event formatting", () => {
  it.each(fixtures)("formats $event.kind / $event.sla_outcome without inferred legacy compliance", fixture => {
    assertDescription(formatSlaHistoryEvent(fixture.event), fixture);
  });

  it.each(["current", "history"])("renders actual API fields for all events in the %s view", async view => {
    let rows: NodeListOf<HTMLElement>;
    if (view === "current") {
      render(<App />);
      fireEvent.click((await screen.findAllByText(ticket.ticket_id))[0]);
      await screen.findByLabelText("Текст сообщения");
      fireEvent.click(await screen.findByTitle("История статусов и SLA"));
      const dialog = await screen.findByRole("dialog", { name: "История статусов и SLA" });
      rows = dialog.querySelectorAll<HTMLElement>(".sla-event");
    } else {
      render(<HistoryDetails token="test-token" ticketId={ticket.ticket_id} active />);
      const toggle = await screen.findByText("Перемещения, статусы и SLA");
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("sla-history"))).toBe(false);
      const section = toggle.closest("details")!;
      section.open = true;
      fireEvent(section, new Event("toggle"));
      await waitFor(() => expect(within(section).queryByText("Загрузка…")).toBeNull());
      rows = within(section).getByRole("heading", { name: "Статусы и SLA" }).closest("section")!.querySelectorAll<HTMLElement>("p");
    }
    expect(rows).toHaveLength(fixtures.length);
    fixtures.forEach((fixture, index) => {
      assertDescription(rows[index].textContent || "", fixture);
      expect(rows[index].querySelector("time")?.textContent).toBe(formatMoscow(fixture.event.changed_at));
    });
  });
});
