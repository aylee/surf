import { describe, expect, it } from "vitest";
import {
  cardinalDirection,
  confidenceLabel,
  localDateParts,
  surfHeightRange
} from "./forecast-view";

describe("forecast presentation", () => {
  it("extracts zoned local date parts cleanly", () => {
    expect(localDateParts("2026-07-10T13:00:00Z", "America/Los_Angeles")).toEqual({
      key: "2026-07-10",
      year: 2026,
      month: 7,
      day: 10,
      hour: 6
    });
  });

  it("formats surf ranges, compass headings, and confidence tiers", () => {
    expect(surfHeightRange(0.6)).toBe("0–1 ft");
    expect(surfHeightRange(2.7)).toBe("2–3 ft");
    expect(surfHeightRange(3)).toBe("2–3 ft");
    expect(surfHeightRange(null)).toBe("Size unavailable");
    expect(cardinalDirection(292)).toBe("WNW");
    expect(cardinalDirection(null)).toBe("—");
    expect(confidenceLabel(80)).toBe("High");
    expect(confidenceLabel(60)).toBe("Medium");
    expect(confidenceLabel(40)).toBe("Low");
  });
});
