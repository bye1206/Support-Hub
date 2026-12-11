import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { moscowRange, moscowToday, type DateTimeRangeValue } from "./moscow-time";
import "./DateTimeRangePicker.css";

export type { DateTimeRangeValue } from "./moscow-time";
export type DateTimeRangePickerProps = { value: DateTimeRangeValue; onChange: (value: DateTimeRangeValue) => void; label?: string; disabled?: boolean };

const empty: DateTimeRangeValue = { startDate: "", endDate: "", startTime: "00:00", endTime: "23:59" };
const monthLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long", year: "numeric" });
const dayLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
const iso = (date: Date) => date.toISOString().slice(0, 10);

export function DateTimeRangePicker({ value, onChange, label = "Период", disabled = false }: DateTimeRangePickerProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const [month, setMonth] = useState(() => moscowToday().slice(0, 7));
  const [selectEnd, setSelectEnd] = useState(false);
  const [error, setError] = useState("");
  const close = () => { setOpen(false); trigger.current?.focus(); };
  useEffect(() => {
    if (open) (popup.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? popup.current?.querySelector<HTMLButtonElement>('.dtr-days button'))?.focus();
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const commit = () => {
      if (!draft.startDate) { close(); return; }
      const selection = draft.endDate ? draft : { ...draft, endDate: draft.startDate };
      try {
        moscowRange(selection);
        onChange({ ...selection });
        close();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Некорректный период");
      }
    };
    const pointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (popup.current?.contains(target) || trigger.current?.contains(target)) return;
      commit();
    };
    document.addEventListener("mousedown", pointerDown);
    return () => document.removeEventListener("mousedown", pointerDown);
  }, [open, draft, onChange]);
  function show() {
    setDraft({ ...empty, ...value });
    const initialMonth = value.startDate.slice(0, 7);
    setMonth(/^\d{4}-(0[1-9]|1[0-2])$/.test(initialMonth) && !initialMonth.startsWith("0000") ? initialMonth : moscowToday().slice(0, 7));
    setSelectEnd(false);
    setError("");
    setOpen(true);
  }
  function moveMonth(delta: number) {
    const date = new Date(`${month}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + delta);
    if (date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999) setMonth(iso(date).slice(0, 7));
  }
  function select(date: string) {
    setDraft(previous => selectEnd ? { ...previous, startDate: date < previous.startDate ? date : previous.startDate, endDate: date < previous.startDate ? previous.startDate : date } : { ...previous, startDate: date, endDate: date });
    setSelectEnd(!selectEnd);
    setError("");
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === "Tab") {
      const items = Array.from(popup.current!.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'));
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey ? index <= 0 : index === items.length - 1) {
        event.preventDefault();
        (event.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    }
  }
  const first = new Date(`${month}-01T00:00:00Z`);
  const days = new Date(first.getTime());
  days.setUTCMonth(days.getUTCMonth() + 1, 0);
  return <div className="dtr">
    <button type="button" className="dtr-trigger" ref={trigger} disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-controls={`${id}-popup`} onClick={() => open ? close() : show()}>{label}: {value.startDate ? `${value.startDate} ${value.startTime} — ${value.endDate || "…"} ${value.endTime}` : "Любой период"}</button>
    {open && !disabled && <div className="dtr-popup" id={`${id}-popup`} ref={popup} role="dialog" aria-label={label} onKeyDown={keyDown}>
      <div className="dtr-navigation"><button type="button" aria-label="Предыдущий месяц" onClick={() => moveMonth(-1)}>‹</button><strong aria-live="polite">{monthLabel.format(first)}</strong><button type="button" aria-label="Следующий месяц" onClick={() => moveMonth(1)}>›</button></div>
      <div className="dtr-week" aria-hidden="true">{["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map(day => <span key={day}>{day}</span>)}</div>
      <div className="dtr-days">{Array.from({ length: (first.getUTCDay() + 6) % 7 }, (_, index) => <span key={`blank-${index}`} />)}{Array.from({ length: days.getUTCDate() }, (_, index) => {
        const date = `${month}-${String(index + 1).padStart(2, "0")}`;
        return <button type="button" key={date} aria-label={dayLabel.format(new Date(`${date}T00:00:00Z`))} aria-pressed={date === draft.startDate || date === draft.endDate} data-in-range={date >= draft.startDate && date <= draft.endDate} onClick={() => select(date)}>{index + 1}</button>;
      })}</div>
      <div className="dtr-times"><label>Начало<input type="date" value={draft.startDate} onChange={event => setDraft({ ...draft, startDate: event.target.value })} /></label><label>Конец<input type="date" value={draft.endDate} onChange={event => setDraft({ ...draft, endDate: event.target.value })} /></label><label>Время начала<input type="time" value={draft.startTime} onChange={event => setDraft({ ...draft, startTime: event.target.value })} /></label><label>Время конца<input type="time" value={draft.endTime} onChange={event => setDraft({ ...draft, endTime: event.target.value })} /></label></div>
      <small>Последняя минута включительно</small>
      {error && <p role="alert">{error}</p>}
      <div className="dtr-actions"><button type="button" onClick={() => { try { moscowRange(draft); onChange({ ...draft }); close(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Некорректный период"); } }}>Применить</button><button type="button" onClick={() => { onChange({ ...empty }); close(); }}>Очистить</button><button type="button" onClick={close}>Отмена</button></div>
    </div>}
  </div>;
}

export default DateTimeRangePicker;
