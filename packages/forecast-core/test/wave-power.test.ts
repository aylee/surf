import { describe, expect, it } from "vitest";
import { wavePowerCalculator } from "../src/wave-transform";

describe("spectral power at the unscaled model point", () => {
  // Independent central differences of sqrt(gk tanh(kh)) at the two roots.
  it.each([
    [10, 19.81743636, 54.49268325],
    [15, 21.71255365, 56.68885759]
  ] as const)("weights equal variance by group speed at %i m", (depth, total, share) => {
    const calculate = wavePowerCalculator([1 / 12, 1 / 8], [0.005, 0.01], depth);
    const power = calculate([25, 12.5], 2)!;
    expect(power.kwPerM).toBeCloseTo(total, 6);
    expect(power.longPeriodPct).toBeCloseTo(share, 6);
    expect(power.energyPeriodSec).toBeCloseTo(10, 8);
    expect(calculate([50, 0], 2)?.energyPeriodSec).toBeCloseTo(12);
    expect(calculate([0, 25], 2)?.energyPeriodSec).toBeCloseTo(8);
    expect(calculate([100, 50], 4)?.energyPeriodSec).toBeCloseTo(10);
    expect(calculate([50, 0], 2)?.longPeriodPct).toBe(100);
    expect(calculate([0, 25], 2)?.longPeriodPct).toBe(0);
    expect(calculate([100, 50], 4)?.kwPerM).toBeCloseTo(total * 4, 6);
  });

  it("rejects a bad grid before computing any samples", () => {
    for (const hz of [[0, 1], [0.1, 0.1], [0.1, NaN], [0.2, 0.1], [0.1], []]) {
      expect(() => wavePowerCalculator(hz, [0.01, 0.01], 10)).toThrow();
    }
    expect(() => wavePowerCalculator([0.1], [0], 10)).toThrow();
    expect(() => wavePowerCalculator([0.1], [0.01], -1)).toThrow();
  });

  it("rejects missing, flagged or inconsistent variance without inventing a share", () => {
    const calculate = wavePowerCalculator([1 / 12, 1 / 8], [0.005, 0.01], 10);
    for (const values of [[0, 0], [50], [50, 0, 0], [50, NaN], [50, -999], [Infinity, 0]]) {
      expect(calculate(values, 2)).toBeUndefined();
    }
    expect(calculate([0, 0], 0)).toBeUndefined();
    expect(calculate([50, 0], 2.01)).toBeUndefined();
    expect(calculate([50, 0], NaN)).toBeUndefined();
  });
});
