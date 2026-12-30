import { describe, expect, it } from "vitest";
import {
  matchesMorning,
  matchedMornings,
  morningAnchor,
  morningDate,
  morningDays,
  morningIds,
  readMornings,
  type MorningAnchor,
} from "../src/mornings";
import { getSpotProfile, NORCAL_SPOTS } from "../src/spot-registry";
import type { CoastWindow, WaveProvenance } from "@surf/contracts";

const epoch = "2026-12-28T15:00:00Z";
const ref = getSpotProfile("cowells").sourceMap.cdipMop.modelPoint!;
const at = Date.parse(epoch);
const wave = {
  semantics: "cove_proxy",
  validFrom: epoch,
  validTo: "2026-12-28T18:00:00Z",
  calibrationStatus: "modeled_uncalibrated",
  sourceResolutionHours: 3,
  periodSec: 14.28571,
  directionDeg: 299.89,
  modeledNearshoreHeightFt: 1.6,
  breakingSurfHeightFt: null,
} as const;
const w: CoastWindow = {
  waveState: wave,
  sourceStatus: { wave: "fresh", wind: "fresh", tide: "missing" },
  forecastAt: epoch,
  waveHeightFt: 1.6,
  windSpeedKt: 0,
  tideFt: null,
  windGustKt: null,
  windDirectionDeg: null,
  primaryDirectionDeg: 299.89,
  peakPeriodSec: 14.28571,
  surfaceCondition: "clean",
  tideTrend: null,
  confidence: 55,
  sourceFreshnessMinutes: 0,
  weatherSummary: null,
  regionalSwell: null,
};
const evidence: WaveProvenance = {
  modelPointId: ref.id,
  modelPointWaterDepthM: ref.waterDepthM,
  pointRelationship: ref.relationship,
  rawSignificantHeightFt: 5.01595,
  sourceId: "cdip:mop-forecast",
  sourceUrl: "https://cdip.ucsd.edu/",
  provider: "CDIP",
  breakingHeightScale: 1,
  estimatedBreakingHeightFt: null,
  sourceUpdatedAt: epoch,
  derivation: "cdip_mop_point_hs_spot_scale",
};

describe("similar mornings", () => {
  it("indexes the archive in model-point order, counting shared points once", () => {
    const ids = NORCAL_SPOTS.flatMap((spot) => spot.sourceMap.cdipMop.modelPoint?.id ?? []);
    expect(morningIds).toEqual([...new Set(ids)].sort());
  });

  it("compares unscaled Hs at the actual point, even for a shared proxy", () => {
    expect(morningAnchor("cowells", at, w, evidence)).toMatchObject({
      id: "SC149",
      proxy: true,
      cm: 153,
      tenths: 143,
      from: 300,
    });
    expect(morningAnchor("steamer-lane", at, w, evidence)).toBeNull();
    expect(morningAnchor("bolinas", at, w, evidence)).toBeNull();
    expect(morningAnchor("linda-mar", at, w, evidence)).toBeNull();
  });
  it("refuses stale data, invalid samples, grid fallback, wrong depth and hours outside the sample", () => {
    for (const issue of [
      { modelPointWaterDepthM: 99 },
      { rawSignificantHeightFt: 0 },
      { sourceId: "nws" },
    ])
      expect(morningAnchor("cowells", at, w, { ...evidence, ...issue })).toBeNull();
    expect(
      morningAnchor(
        "cowells",
        at,
        { ...w, sourceStatus: { ...w.sourceStatus, wave: "stale" } },
        evidence,
      ),
    ).toBeNull();
    for (const patch of [
      { periodSec: 0 },
      { directionDeg: null },
      { validTo: epoch },
      { validFrom: wave.validTo },
    ])
      expect(
        morningAnchor("cowells", at, { ...w, waveState: { ...wave, ...patch } }, evidence),
      ).toBeNull();
    expect(morningAnchor("cowells", at + 3600000, w, evidence)).toBeNull();
  });
  it("wraps north, includes the exact three boundaries and rejects one unit beyond", () => {
    const a = { cm: 200, tenths: 140, from: 355 };
    for (const cm of [170, 230])
      for (const tenths of [125, 155])
        for (const from of [343, 7]) expect(matchesMorning({ cm, tenths, from }, a)).toBe(true);
    for (const patch of [
      { cm: 169 },
      { cm: 231 },
      { tenths: 124 },
      { tenths: 156 },
      { from: 342 },
      { from: 8 },
    ])
      expect(matchesMorning({ ...a, ...patch }, a)).toBe(false);
  });
  it("pairs exact dates, suppresses sparse points and counts ties separately", () => {
    const anchor: MorningAnchor = morningAnchor("cowells", at, w, evidence)!;
    const none = { cm: 0, tenths: 0, from: 0 };
    const result = matchedMornings(
      (id) => (i) => {
        if (i >= 32 || i === 1) return none;
        if (id === anchor.id) return anchor;
        if (i === 0 || (id === "SF015" && i === 2)) return none;
        return { ...anchor, cm: 140 + i - 2 };
      },
      anchor,
    );
    expect(result.days).toHaveLength(31);
    expect(result.years).toBe(1);
    expect(result.points.find((p) => p.id === "SF015")).toMatchObject({ count: 29, stats: null });
    const paired = result.points.find((p) => p.id === "SF043")!;
    expect(paired).toMatchObject({ count: 30, stats: { lower: 13, higher: 16 } });
    expect(paired.stats?.medianFt).toBeCloseTo(154.5 / 30.48);
    expect(paired.stats?.p10Ft).toBeCloseTo(142.9 / 30.48);
    expect(paired.stats?.p90Ft).toBeCloseTo(166.1 / 30.48);
    expect(morningDate(59)).toBe("2000-02-29");
    expect(morningDate(9131)).toBe("2024-12-31");
    const length = morningIds.length * morningDays * 6;
    expect(() => readMornings(new ArrayBuffer(length), new ArrayBuffer(32))).toThrow(/Unrecognized/);
  });
});
