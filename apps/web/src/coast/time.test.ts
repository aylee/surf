import { describe, expect, it } from "vitest";
import { forecastSlotTimestamps, localDayDomain, nextLocalDateKey } from "./time";

const PT = "America/Los_Angeles";

describe("coast local day slots", () => {
  it("advances local date keys across month and leap-year boundaries", () => {
    expect(nextLocalDateKey("2026-07-31")).toBe("2026-08-01");
    expect(nextLocalDateKey("2024-02-28")).toBe("2024-02-29");
    expect(nextLocalDateKey("2026-12-31")).toBe("2027-01-01");
  });

  it("handles standard 24h, spring-forward 23h, and fall-back 25h Pacific days", () => {
    expect(forecastSlotTimestamps("2026-07-10", "1h", PT)).toHaveLength(24);
    expect(forecastSlotTimestamps("2026-07-10", "3h", PT)).toHaveLength(8);

    const spring = forecastSlotTimestamps("2026-03-08", "1h", PT);
    expect(spring).toHaveLength(23);
    expect(localDayDomain("2026-03-08", PT)).toEqual({
      start: Date.parse("2026-03-08T08:00:00.000Z"),
      end: Date.parse("2026-03-09T07:00:00.000Z")
    });

    const fall = forecastSlotTimestamps("2026-11-01", "1h", PT);
    expect(fall).toHaveLength(25);
    expect(localDayDomain("2026-11-01", PT)).toEqual({
      start: Date.parse("2026-11-01T07:00:00.000Z"),
      end: Date.parse("2026-11-02T08:00:00.000Z")
    });
  });
});
