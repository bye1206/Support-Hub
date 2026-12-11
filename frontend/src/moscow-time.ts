export type DateTimeRangeValue = { startDate: string; endDate: string; startTime: string; endTime: string };

const offset = 3 * 60 * 60 * 1000;
const formatter = new Intl.DateTimeFormat("ru-RU", { timeZone: "Etc/GMT-3", dateStyle: "medium", timeStyle: "short" });

function minute(date: string, time: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Укажите корректные дату и время.");
  const value = new Date(`${date}T${time}:00.000Z`);
  if (date.startsWith("0000") || !Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date) throw new Error("Укажите существующую календарную дату.");
  return value.getTime() - offset;
}

export function moscowRange(value: DateTimeRangeValue): { created_from?: string; created_to?: string } {
  if (!value.startDate && !value.endDate) return {};
  if (!value.startDate || !value.endDate) throw new Error("Укажите начало и конец периода.");
  const start = minute(value.startDate, value.startTime);
  const end = minute(value.endDate, value.endTime);
  if (end < start) throw new Error("Конец периода не может быть раньше начала.");
  return { created_from: new Date(start).toISOString(), created_to: new Date(end + 60000).toISOString() };
}

export function formatMoscow(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? formatter.format(date) : "—";
}

export function moscowToday(): string {
  return new Date(Date.now() + offset).toISOString().slice(0, 10);
}
