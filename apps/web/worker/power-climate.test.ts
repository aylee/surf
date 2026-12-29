import { describe, expect, it } from "vitest";
import { powerBlockAt } from "@surf/contracts";
import { getSpotProfile } from "@surf/forecast-core";
import { powerAt as project } from "./power-climate";

const point = getSpotProfile("obsf-central").sourceMap.cdipMop.modelPoint!;
const powerAt = (pointPower: unknown, site: Parameters<typeof project>[1], at: number) =>
  project({ pointPower, modelPointLat: site.lat, modelPointLon: site.lon }, site, at);
const sample = {
  modelPointId: point.id, kwPerM: 131.332, longPeriodPct: 82.789, energyPeriodSec: 14.403576734, grid: "mop28-v1"
};

describe("seasonal wave power", () => {
  it("ranks a held spectrum at the selected Pacific hour on either side of New Year", () => {
    // Independent counts from 2000–24 SF029, not the native sample's UTC date.
    const dec = powerAt(sample, point, Date.parse("2027-01-01T07:00Z"))!;
    const jan = powerAt(sample, point, Date.parse("2027-01-01T08:00Z"))!;
    expect(dec.seasonal).toEqual({ month: 12, part: "evening", percentile: 97, samples: 4650 });
    expect(jan.seasonal).toEqual({ month: 1, part: "overnight", percentile: 95, samples: 4650 });
    expect(jan.energy).toEqual({ kj: 1891.65, periodSec: 14.4036 });
    expect(jan.energy).toEqual(dec.energy);
    expect(jan).not.toHaveProperty("grid");
  });

  it("keeps tied hours together and preserves the two tails", () => {
    const rank = (kwPerM: number) =>
      powerAt({ ...sample, kwPerM }, point, Date.parse("2028-01-21T11:00Z"))?.seasonal?.percentile;
    expect([1.87473, 1.87474, 2.67142, 1_000].map(rank)).toEqual([0, 1, 2, 100]);
  });

  it("rounds only after computing energy from the raw spectral power", () => {
    const reading = powerAt({ ...sample, kwPerM: 109.93549, energyPeriodSec: 13.420063 }, point, 0);
    expect(reading?.kwPerM).toBe(109.935);
    expect(reading?.energy?.kj).toBe(1475.34);
  });

  it("ignores injected comparisons and omits only metrics missing their evidence", () => {
    const at = Date.parse("2027-01-01T07:00Z");
    const legacy = { modelPointId: point.id, kwPerM: 12, longPeriodPct: 50 };
    expect(powerAt({ ...legacy, seasonal: { percentile: 99 }, energy: { kj: 123 } }, point, at)).toEqual(legacy);
    expect(powerAt({ ...sample, grid: "different" }, point, at)).toHaveProperty("energy");
    expect(powerAt({ ...sample, grid: "different" }, point, at)?.seasonal).toBeUndefined();
    for (const change of [{ lat: 0 }, { lon: 0 }, { waterDepthM: 18 }])
      expect(powerAt(sample, { ...point, ...change }, at)?.seasonal).toBeUndefined();
    expect(powerAt(sample, { ...point, id: "SF043" }, at)).toBeUndefined();
    expect(powerAt({ ...sample, energyPeriodSec: -1 }, point, at)?.energy).toBeUndefined();
    expect(powerAt({ ...sample, kwPerM: NaN }, point, at)).toBeUndefined();
  });

  it("handles both offsets, a repeated hour and leap day in the same local buckets", () => {
    for (const hour of ["2026-11-01T08:00Z", "2026-11-01T09:00Z"])
      expect(powerBlockAt(Date.parse(hour))).toEqual({ month: 11, part: "overnight", index: 40 });
    expect(powerBlockAt(Date.parse("2024-03-01T07:00Z"))).toEqual({ month: 2, part: "evening", index: 7 });
    expect(powerBlockAt(Date.parse("2026-03-08T13:00Z"))?.part).toBe("morning");
    expect(powerBlockAt(Date.parse("2026-03-07T13:00Z"))?.part).toBe("overnight");
    expect(powerBlockAt(Date.parse("2026-07-25T19:00Z"))?.part).toBe("afternoon");
    expect(powerBlockAt(NaN)).toBeUndefined();
  });
});
