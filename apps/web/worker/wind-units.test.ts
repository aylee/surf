import { describe, expect, it } from "vitest";
import { ktToMs, msToKt } from "./wind-units";

describe("wind storage precision", () => {
  it("preserves hundredths including both sides of strict filter boundaries", () => {
    expect(msToKt(4.116, 8)).toBe(8);
    expect(msToKt(5.144, 10)).toBe(10);
    const changes: number[] = [];
    for (let i = 0; i <= 20000; i++) {
      const speed = i / 100;
      if (msToKt(ktToMs(speed), speed) !== speed) changes.push(speed);
    }
    expect(changes).toEqual([]);
    expect(msToKt(ktToMs(null), 7)).toBeNull();
    expect(msToKt(0, 0)).toBe(0);
    for (const invalid of [9, 0, "10", NaN, Infinity, null]) {
      expect(msToKt(5.144, invalid)).toBe(5.144 * 1.94384);
    }
  });

  it("retains unquantized inputs when they would not round-trip", () => {
    for (const ms of [3.123456, 2, 2.111, 4, 5, 23.1159]) expect(msToKt(ms)).toBe(ms * 1.94384);
  });
});
