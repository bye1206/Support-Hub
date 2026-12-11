import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMoscow, moscowRange, moscowToday, type DateTimeRangeValue } from "./moscow-time";

const range: DateTimeRangeValue = { startDate: "2024-02-29", endDate: "2024-02-29", startTime: "00:00", endTime: "23:59" };
afterEach(() => vi.useRealTimers());

describe("fixed UTC+3 calendar contract", () => {
  it("converts a leap day and includes the final minute exactly once", () => {
    expect(moscowRange(range)).toEqual({ created_from: "2024-02-28T21:00:00.000Z", created_to: "2024-02-29T21:00:00.000Z" });
    expect(moscowRange({ ...range, startTime: "12:34", endTime: "12:34" })).toEqual({ created_from: "2024-02-29T09:34:00.000Z", created_to: "2024-02-29T09:35:00.000Z" });
  });
  it("crosses month/year boundaries without local timezone or DST", () => {
    expect(moscowRange({ ...range, startDate: "2026-12-31", endDate: "2027-01-01" })).toEqual({ created_from: "2026-12-30T21:00:00.000Z", created_to: "2027-01-01T21:00:00.000Z" });
  });
  it.each([
    { startDate: "2023-02-29" }, { startDate: "2024-02-30" }, { startDate: "2024-04-31" },
    { startDate: "2024-13-01" }, { startDate: "2024-00-01" }, { startDate: "2024-02-00" },
    { startDate: "0000-01-01" }, { startDate: "24-02-29" }, { startDate: "" }, { endDate: "" },
    { endDate: "2024-02-28" }, { startTime: "24:00" }, { endTime: "12:60" },
    { startTime: "1:00" }, { startTime: "" }, { endTime: "" }, { startTime: "12:00", endTime: "11:59" },
  ])("rejects invalid or incomplete input %j", patch => expect(() => moscowRange({ ...range, ...patch })).toThrow());
  it("allows an empty range", () => expect(moscowRange({ ...range, startDate: "", endDate: "" })).toEqual({}));
  it("uses Moscow today across midnight and formats timestamps with an explicit zone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T21:01:00Z"));
    expect(moscowToday()).toBe("2027-01-01");
    expect(formatMoscow("2026-12-31T21:01:00Z")).toContain("1 янв. 2027");
    expect(formatMoscow("2026-12-31T21:01:00Z")).toContain("00:01");
    expect(formatMoscow("2026-12-31T21:01:00Z")).not.toContain("UTC");
    expect(formatMoscow()).toBe("—");
    expect(formatMoscow(null)).toBe("—");
    expect(formatMoscow("invalid")).toBe("—");
  });
});
