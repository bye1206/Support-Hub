import { formatMoscow } from "./moscow-time";
import { statusName, type SlaHistoryEvent, type Status } from "./workspace-model";

const outcomes: Record<string, string> = {
  armed: "отсчёт начат",
  stopped: "отсчёт остановлен",
  on_time: "в срок",
  late: "с опозданием",
  breached: "срок нарушен",
};

function statusLabel(value: string): string {
  return value === "CLOSED" ? "Закрыт" : statusName[value as Status] || "Неизвестный статус";
}

export function formatSlaHistoryEvent(event: SlaHistoryEvent): string {
  const kind = event.kind.toLowerCase();
  const deadline = event.sla_deadline && Number.isFinite(Date.parse(event.sla_deadline)) ? event.sla_deadline : null;
  let label: string;
  switch (kind) {
    case "sla_armed":
      label = "Отсчёт SLA начат";
      break;
    case "sla_stopped":
      label = "Отсчёт SLA остановлен";
      break;
    case "sla_reply":
    case "sla_met":
      label = event.sla_outcome === "on_time" ? "Ответ в срок" : event.sla_outcome === "late" ? "Ответ с опозданием" : deadline ? "Ответ оператора" : "Ответ оператора, срок не сохранён";
      break;
    case "sla_breached":
      label = "Срок SLA нарушен";
      break;
    case "status":
      label = event.from_status && event.to_status ? `${statusLabel(event.from_status)} → ${statusLabel(event.to_status)}` : event.to_status ? `Статус: ${statusLabel(event.to_status)}` : event.from_status ? `Предыдущий статус: ${statusLabel(event.from_status)}; новый статус не сохранён` : "Изменение статуса: переход не сохранён";
      break;
    default:
      label = "Неизвестное событие истории";
  }
  const parts = [label];
  if (event.sla_outcome) parts.push(`Результат: ${outcomes[event.sla_outcome] || "неизвестен"}`);
  else if (kind !== "status") parts.push("Результат не сохранён");
  if (deadline) parts.push(`Зафиксированный срок: ${formatMoscow(deadline)}`);
  else if ((kind !== "status" || event.sla_deadline) && !label.includes("срок не сохранён")) parts.push("Срок не сохранён");
  return parts.join(" · ");
}
