import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DateTimeRangePicker, { type DateTimeRangeValue } from "./DateTimeRangePicker";
import pickerStyles from "./DateTimeRangePicker.css?raw";
import { moscowRange } from "./moscow-time";

const value: DateTimeRangeValue = { startDate: "", endDate: "", startTime: "00:00", endTime: "23:59" };
afterEach(() => { cleanup(); vi.useRealTimers(); });
function open(initial = value) {
  const onChange = vi.fn();
  const view = render(<DateTimeRangePicker value={initial} onChange={onChange} />);
  const trigger = screen.getByRole("button", { name: /Период:/ });
  fireEvent.click(trigger);
  return { ...view, onChange, trigger, popup: screen.getByRole("dialog") };
}

describe("DateTimeRangePicker", () => {
  it("picks start then end without emitting queries or changes until Apply", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T22:00:00Z"));
    const { onChange, trigger } = open();
    fireEvent.click(screen.getByRole("button", { name: "1 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "3 декабря 2026 г." }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>("Время начала").value).toBe("00:00");
    expect(screen.getByLabelText<HTMLInputElement>("Время конца").value).toBe("23:59");
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(onChange).toHaveBeenCalledWith({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
    expect(moscowRange(onChange.mock.calls[0][0])).toEqual({ created_from: "2026-11-30T21:00:00.000Z", created_to: "2026-12-03T21:00:00.000Z" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it("selects a valid single day in one click, discards Cancel and commits only Apply", () => {
    const { onChange, trigger } = open({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
    fireEvent.click(screen.getByRole("button", { name: "2 декабря 2026 г." }));
    expect(screen.getByLabelText<HTMLInputElement>("Начало").value).toBe("2026-12-02");
    expect(screen.getByLabelText<HTMLInputElement>("Конец").value).toBe("2026-12-02");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    fireEvent.click(trigger);
    expect(screen.getByLabelText<HTMLInputElement>("Начало").value).toBe("2026-12-01");
    expect(screen.getByLabelText<HTMLInputElement>("Конец").value).toBe("2026-12-03");
    fireEvent.click(screen.getByRole("button", { name: "2 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({ ...value, startDate: "2026-12-02", endDate: "2026-12-02" });
    expect(moscowRange(onChange.mock.calls[0][0])).toEqual({ created_from: "2026-12-01T21:00:00.000Z", created_to: "2026-12-02T21:00:00.000Z" });
  });
  it("extends the range backwards on a second calendar click", () => {
    const { onChange } = open({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
    fireEvent.click(screen.getByRole("button", { name: "3 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "1 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(onChange).toHaveBeenCalledWith({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
  });
  it("navigates months, keeps draft times and cancels without changing the value", () => {
    const { onChange, trigger } = open({ ...value, startDate: "2024-02-28", endDate: "2024-02-29" });
    fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
    expect(screen.getByText("март 2024 г.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Предыдущий месяц" }));
    expect(screen.getByRole("button", { name: "29 февраля 2024 г." })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Время начала"), { target: { value: "12:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect(screen.getByLabelText<HTMLInputElement>("Время начала").value).toBe("00:00");
  });
  it("rejects missing ends and reversed minutes, then applies edited times", () => {
    const { onChange } = open({ ...value, startDate: "2024-02-29" });
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(screen.getByRole("alert").textContent).toContain("начало и конец");
    fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "2024-02-29" } });
    fireEvent.change(screen.getByLabelText("Время начала"), { target: { value: "12:00" } });
    fireEvent.change(screen.getByLabelText("Время конца"), { target: { value: "11:59" } });
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(screen.getByRole("alert").textContent).toContain("раньше");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Время конца"), { target: { value: "12:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(onChange).toHaveBeenCalledOnce();
  });
  it("supports focus cycling, Escape, clearing and disabled state", () => {
    const { popup, trigger, onChange, rerender } = open();
    expect(popup.contains(document.activeElement)).toBe(true);
    const buttons = within(popup).getAllByRole("button");
    buttons.at(-1)!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(buttons.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Очистить" }));
    expect(onChange).toHaveBeenCalledWith(value);
    rerender(<DateTimeRangePicker value={value} onChange={onChange} label="Создано" disabled />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Создано:/ }).disabled).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("applies a full range on outside click like pressing Apply", () => {
    const { onChange, trigger } = open({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
    fireEvent.click(screen.getByRole("button", { name: "2 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "4 декабря 2026 г." }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({ ...value, startDate: "2026-12-02", endDate: "2026-12-04" });
    expect(moscowRange(onChange.mock.calls[0][0])).toEqual({ created_from: "2026-12-01T21:00:00.000Z", created_to: "2026-12-04T21:00:00.000Z" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it("applies a single-day period on outside click when only the start is chosen", () => {
    const { onChange } = open({ ...value, startDate: "2026-12-01" });
    fireEvent.click(screen.getByRole("button", { name: "2 декабря 2026 г." }));
    fireEvent.change(screen.getByLabelText("Конец"), { target: { value: "" } });
    fireEvent.mouseDown(document.body);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({ ...value, startDate: "2026-12-02", endDate: "2026-12-02" });
    expect(moscowRange(onChange.mock.calls[0][0])).toEqual({ created_from: "2026-12-01T21:00:00.000Z", created_to: "2026-12-02T21:00:00.000Z" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("closes without changes on outside click when nothing is selected", () => {
    const { onChange, trigger } = open();
    fireEvent.mouseDown(document.body);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(screen.getByLabelText<HTMLInputElement>("Начало").value).toBe("");
  });
  it("renders the popup with the same class, inline style and fixed width after applying a range and reopening", () => {
    const { trigger } = open();
    const first = screen.getByRole("dialog");
    const firstClass = first.className;
    const firstStyle = first.getAttribute("style");
    fireEvent.click(screen.getByRole("button", { name: "1 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "3 декабря 2026 г." }));
    fireEvent.click(screen.getByRole("button", { name: "Применить" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);
    const second = screen.getByRole("dialog");
    expect(second.className).toBe(firstClass);
    expect(second.getAttribute("style")).toBe(firstStyle);
    const rule = /^\.dtr-popup \{([^}]+)\}/m.exec(pickerStyles)![1];
    expect(rule).toContain("width: min(360px, calc(100vw - 32px))");
    expect(rule).toContain("max-height: 75vh");
    expect(rule).toContain("overflow: auto");
    expect(rule).not.toContain("max-width: 100%");
    expect(pickerStyles).not.toMatch(/@media[^{]*\{[^}]*\.dtr-popup \{[^}]*max-width/);
  });
  it("hides timezone suffixes and highlights the range in red without purple defaults", () => {
    const { trigger, popup } = open({ ...value, startDate: "2026-12-01", endDate: "2026-12-03" });
    expect(trigger.textContent).not.toContain("UTC");
    expect(popup.textContent).not.toContain("UTC");
    expect(popup.textContent).not.toContain("Москва");
    expect(popup.getAttribute("aria-label")).toBe("Период");
    expect(screen.getByRole("button", { name: "1 декабря 2026 г." }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "2 декабря 2026 г." }).getAttribute("data-in-range")).toBe("true");
  });
});
