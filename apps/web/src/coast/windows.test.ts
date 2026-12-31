import { afterEach, describe, expect, it, vi } from "vitest";
import { SpotsResponseSchema, type CoastSpot, type CoastWindow } from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { defaultFilters, findWindows, loadDay } from "./windows";
import { hourMs as hour, waveSpan, exact } from "./timetable";
import { hoursOf, type Break } from "./model";

const spot = SpotsResponseSchema.parse({ spots: NORCAL_SPOTS.slice(0, 1), sourceNote: "test" })
  .spots[0]!;
const date = "2026-12-28";
const start = Date.parse("2026-12-28T15:00:00Z");
const now = new Date(start);
const iso = (offset: number) => new Date(start + offset * hour).toISOString();
const row = (n: number): CoastWindow => ({
  forecastAt: iso(n),
  waveHeightFt: 4.999,
  windSpeedKt: 9.999,
  windGustKt: null,
  windDirectionDeg: 0,
  surfaceCondition: "fair",
  peakPeriodSec: 12,
  primaryDirectionDeg: 270,
  waveState: null,
  tideFt: null,
  tideTrend: null,
  confidence: 43,
  weatherSummary: null,
  regionalSwell: null,
  sourceFreshnessMinutes: 30,
  sourceStatus: { wave: "fresh", wind: "fresh", tide: "missing" },
});
function makeDay(): CoastSpot {
  return {
    spotId: spot.id,
    generatedAt: iso(-1),
    generationId: "unit",
    status: "available",
    windows: [3, 2, -1, 0, 1].map(row),
    missingForecastAts: [],
    hazards: [],
    alertCheck: { checkedAt: iso(0), freshnessMinutes: 0, freshness: "fresh", status: "succeeded" },
    sunPhases: {
      localDate: date,
      firstLight: iso(-1),
      sunrise: iso(0),
      sunset: iso(3),
      lastLight: iso(4),
    },
    tideEvents: [],
  };
}
function scan(day: CoastSpot, filters = defaultFilters) {
  const item: Break = { spot, day, window: undefined };
  return findWindows(date, [item], now, filters);
}

describe("Full daylight hours still ahead", () => {
  it("merges all eligible instants despite source order and preserves low confidence", () => {
    const result = scan(makeDay(), { ...defaultFilters, size: 5 });
    expect(result).toMatchObject({
      checked: 4,
      gaps: 0,
      unavailable: 0,
      runs: [{ id: spot.id, start, end: start + 4 * hour, alerts: [] }],
    });
    expect(result.runs[0]!.samples.map((s) => s.forecastAt)).toEqual([0, 1, 2, 3].map(iso));
    expect(result.runs[0]!.samples[0]!.confidence).toBe(43);
  });

  it("accepts zero and uses strict, unrounded thresholds", () => {
    const day = makeDay();
    const options = { ...defaultFilters, duration: 4, size: 5 };
    const w = day.windows[1]!;
    w.windSpeedKt = 0;
    expect(scan(day, options).runs).toHaveLength(1);
    w.windSpeedKt = 10;
    expect(scan(day, options).runs).toHaveLength(0);
    w.windSpeedKt = 9.999;
    w.waveHeightFt = 5;
    expect(scan(day, options).runs).toHaveLength(0);
    w.waveHeightFt = 0;
    expect(scan(day, options).runs).toHaveLength(1);
  });

  it("reports only known peak gusts and requires complete coverage under a gust cap", () => {
    const day = makeDay();
    const options = { ...defaultFilters, duration: 4 };
    expect(scan(day, options).runs[0]?.gust).toEqual({ maxKt: null, reportedHours: 0 });
    for (const w of day.windows) w.windGustKt = 0;
    expect(scan(day, options).runs[0]?.gust).toEqual({ maxKt: 0, reportedHours: 4 });
    day.windows[3]!.windGustKt = 18;
    day.windows[4]!.windGustKt = 19;
    expect(scan(day, { ...options, gust: 19 }).runs).toEqual([]);
    expect(scan(day, { ...options, gust: 20 }).runs[0]?.gust).toEqual({
      maxKt: 19,
      reportedHours: 4,
    });
    day.windows[4]!.windGustKt = null;
    expect(scan(day, options).runs[0]?.gust).toEqual({ maxKt: 18, reportedHours: 3 });
    expect(scan(day, { ...options, gust: 20 }).misses[0]?.excluded.gustUnavailable).toBe(1);
  });

  it("explains overlapping exclusions without letting missing data vote against a break", () => {
    const day = makeDay();
    const w = day.windows[1]!;
    w.waveHeightFt = 5;
    w.windSpeedKt = 10;
    w.surfaceCondition = "choppy";
    day.windows[0]!.sourceStatus.wave = "stale";
    const filters = { ...defaultFilters, minimum: 1, duration: 3, size: 5 };
    expect(scan(day, filters)).toMatchObject({
      checked: 3,
      gaps: 1,
      runs: [],
      misses: [
        {
          name: spot.name,
          checked: 3,
          gaps: 1,
          longest: 2,
          excluded: {
            atOrAboveLimit: 1,
            belowMinimum: 0,
            windSpeed: 1,
            windDirection: 0,
            surface: 1,
          },
        },
      ],
    });
    w.waveHeightFt = 0.999;
    expect(scan(day, filters).misses[0]?.excluded).toMatchObject({
      atOrAboveLimit: 0,
      belowMinimum: 1,
    });
    w.waveHeightFt = NaN;
    expect(scan(day, filters)).toMatchObject({
      checked: 2,
      gaps: 2,
      misses: [{ excluded: { windSpeed: 0, surface: 0 } }],
    });
    expect(scan(day, { ...filters, duration: 2 }).misses).toEqual([]);
    expect(scan(day, { ...filters, size: NaN })).toMatchObject({
      runs: [],
      checked: 0,
      unavailable: 1,
      misses: [],
    });
  });

  it("never counts a partial hour toward a requested duration", () => {
    const scan = findWindows(
      date,
      [{ spot, day: makeDay(), window: undefined }],
      new Date(start + 50 * 60000),
      defaultFilters,
    );
    expect(scan.runs[0]).toMatchObject({ start: start + hour, end: start + 4 * hour });
    expect(scan.runs[0]!.samples).toHaveLength(3);
  });
  it("uses unrounded lower limits and distinguishes calm from offshore", () => {
    const day = makeDay();
    const options = { ...defaultFilters, minimum: 4.999, direction: "offshore" as const };
    for (const w of day.windows) w.windDirectionDeg = spot.offshoreWindFromDeg.minDeg;
    expect(scan(day, options).runs[0]!.samples).toHaveLength(4);
    expect(scan(day, { ...options, minimum: 5 }).runs).toHaveLength(0);
    const middle = day.windows[1]!;
    middle.windSpeedKt = 0;
    expect(scan(day, options)).toMatchObject({ gaps: 0, runs: [{ end: start + 2 * hour }] });
    middle.windSpeedKt = 4;
    middle.windDirectionDeg = null;
    expect(scan(day, options)).toMatchObject({ gaps: 1, runs: [{ end: start + 2 * hour }] });
  });
  it("checks every surface and does not bridge nonmatches", () => {
    const day = makeDay();
    for (const w of day.windows) w.surfaceCondition = "clean";
    day.windows[1]!.surfaceCondition = "fair";
    expect(scan(day).runs[0]!.samples).toHaveLength(4);
    expect(scan(day, { ...defaultFilters, surface: "clean" }).runs[0]!.samples).toHaveLength(2);
    day.windows[1]!.surfaceCondition = "choppy";
    expect(scan(day).runs[0]!.end).toBe(start + 2 * hour);
    expect(scan(day).gaps).toBe(0);
  });

  it("splits on a missing, duplicated, unknown or stale hour", () => {
    const mutations: ((day: CoastSpot, w: CoastWindow) => void)[] = [
      (d) => d.windows.splice(1, 1),
      (d, w) => d.windows.push(w),
      (d, w) => d.missingForecastAts.push(w.forecastAt),
      (_, w) => (w.waveHeightFt = null),
      (_, w) => (w.windSpeedKt = null),
      (_, w) => (w.surfaceCondition = "unknown"),
      (_, w) => (w.sourceStatus.wave = "stale"),
      (_, w) => (w.sourceStatus.wind = "missing"),
    ];
    for (const change of mutations) {
      const day = makeDay();
      change(day, day.windows[1]!);
      expect(scan(day)).toMatchObject({
        gaps: 1,
        checked: 3,
        runs: [{ start, end: start + 2 * hour }],
      });
    }
  });

  it("does not use partial hours, wrong-date light or unavailable forecasts", () => {
    const day = makeDay();
    day.sunPhases!.firstLight = new Date(start + 1).toISOString();
    day.sunPhases!.lastLight = new Date(start + 4 * hour - 1).toISOString();
    expect(scan(day).runs[0]).toMatchObject({ start: start + hour, end: start + 3 * hour });
    day.sunPhases!.localDate = "2026-12-27";
    expect(scan(day)).toMatchObject({ unavailable: 1, runs: [] });
    day.sunPhases = null;
    expect(scan(day)).toMatchObject({ unavailable: 1, runs: [] });
    const invalid = makeDay();
    invalid.status = "invalid";
    expect(scan(invalid)).toMatchObject({ unavailable: 1, runs: [] });
  });

  it("checks later hazards across the whole run and preserves delayed checks", () => {
    const day = makeDay();
    day.alertCheck = null;
    day.hazards = [2, 4].map((i) => ({
      startsAt: iso(i),
      endsAt: iso(i + 1),
      headline: "Advisory " + i,
      sourceId: "nws",
      sourceRunId: "test",
    }));
    expect(scan(day).runs[0]!.alerts).toEqual(["Advisory 2", "NWS check delayed"]);
  });

  it.each(["2026-03-08", "2026-11-01"])("uses Pacific instants on DST day %s", (d) => {
    const slots = hoursOf(d);
    const day = makeDay();
    const at = (n: number) => new Date(slots[n]!).toISOString();
    day.sunPhases = {
      localDate: d,
      firstLight: at(0),
      sunrise: at(1),
      sunset: at(4),
      lastLight: at(5),
    };
    day.windows = [0, 1, 2, 3, 4].map((i) => ({ ...row(i), forecastAt: at(i) }));
    const list = [{ spot, day, window: undefined }];
    const result = findWindows(d, list, new Date(slots[1]!), defaultFilters);
    expect(result.runs[0]).toMatchObject({ start: slots[1], end: slots[5] });
    expect(result.runs[0]!.samples).toHaveLength(4);
  });
});

afterEach(() => vi.unstubAllGlobals());
it("rejects bad status, malformed payload and wrong date before searching", async () => {
  const body = {
    timezone: "America/Los_Angeles",
    date,
    interval: "1h",
    spots: [makeDay()],
    startAt: iso(-7),
    endAt: iso(17),
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ date }))
    .mockResolvedValueOnce(Response.json({ ...body, date: "2026-12-29" }))
    .mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", fetcher);
  const request = () => loadDay(date, new AbortController().signal);
  await expect(request()).rejects.toThrow("Forecast unavailable");
  await expect(request()).rejects.toThrow();
  await expect(request()).rejects.toThrow("Wrong Pacific date");
  await expect(request()).resolves.toMatchObject({ date, spots: [{ spotId: spot.id }] });
});

it("shows the wave sample hold across Pacific noon, midnight and repeated clocks", () => {
  expect(exact("2026-11-01T08:15:00Z")).toBe("1:15am PDT");
  expect(exact("2026-11-01T09:15:00Z")).toBe("1:15am PST");
  expect(exact("2026-11-02T09:15:00Z")).toBe("1:15am");
  expect(exact("2026-03-08T09:15:00Z")).toBe("1:15am");
  const span = (validFrom: string, validTo: string) => waveSpan({ validFrom, validTo });
  expect(span(iso(0), iso(3))).toBe("7–10am");
  expect(span(iso(3), iso(6))).toBe("10am–1pm");
  expect(span(iso(15), iso(18))).toBe("10pm–1am");
  expect(span(iso(4), iso(17))).toBe("11am–12am");
  expect(span(iso(0), iso(24))).toBe("Mon 7am–Tue 7am");
  expect(span("2026-03-08T08:00:00Z", "2026-03-09T07:00:00Z")).toBe("Sun 12am PST–Mon 12am PDT");
  expect(span("2026-11-01T08:00:00Z", "2026-11-01T09:00:00Z")).toBe("1am PDT–1am PST");
  expect(span(iso(1), iso(1))).toBeUndefined();
  expect(span("bad", iso(1))).toBeUndefined();
});
