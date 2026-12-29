/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { SwellOutlookSchema, type CoastSpot, type ForecastHazard, type SwellOutlook } from "@surf/contracts";
import { getSpotProfile, NORCAL_SPOTS, sessionDefaults } from "@surf/forecast-core";
import { readSession } from "../src/coast/window-link";
import { coastDay } from "./coast-read";
import { serveSurfMcp, type ForecastReader, type McpObservation, type SwellReader } from "./mcp";
import { localDateForTime, localDatePlusDays } from "./time";

const hour = 3600000;
const date = localDateForTime(new Date(Date.now() + 36 * hour).toISOString(), "America/Los_Angeles");
const { hours, startAt, endAt } = coastDay(date);
const at = hours[10]!;
const issue = new Date().toISOString();
const secret = "synthetic-agent-text";
const alerts: ForecastHazard[] = [8, 10, 17].map((slot, i) => ({
  startsAt: hours[slot]!, endsAt: hours[slot + 1]!, sourceId: "nws", sourceRunId: null,
  eventType: i === 1 ? "High Surf Warning" : "Gale Watch", headline: secret, instruction: secret,
}));
const body = { date, waveAtLeastFt: 2, waveBelowFt: 6, windBelowKt: 12, minimumHours: 2 };
const minimal = { verbosity: "minimal" };

function spot(spotId: string, index: number): CoastSpot {
  const point = getSpotProfile(spotId).sourceMap.cdipMop.modelPoint;
  return {
    spotId, generatedAt: issue, generationId: "issue-" + index, status: "available",
    hazards: index % 2 ? [alerts[1]!, alerts[0]!] : alerts,
    alertCheck: { checkedAt: issue, freshnessMinutes: 0, status: "succeeded", freshness: "fresh" },
    sunPhases: { localDate: date, firstLight: hours[7]!, sunrise: hours[8]!, sunset: hours[17]!, lastLight: hours[18]! },
    missingForecastAts: [], tideEvents: [],
    windows: hours.map((forecastAt, i) => ({
      forecastAt, waveHeightFt: i < 9 ? 6 : 5.999, peakPeriodSec: 13.87654, primaryDirectionDeg: 270.754311,
      windSpeedKt: i < 10 || i >= 17 ? 12 : 11.999, windDirectionDeg: 0, windGustKt: i === 15 ? null : 21,
      sourceStatus: { wave: "fresh", wind: "fresh", tide: "fresh" },
      surfaceCondition: "fair", confidence: 51, tideFt: 3.6896982807999996, tideTrend: "falling",
      weatherSummary: secret, regionalSwell: null, sourceFreshnessMinutes: 0,
      waveState: {
        validFrom: hours[i < 16 ? 0 : 16]!, validTo: i < 16 ? hours[16]! : endAt,
        sourceResolutionHours: i < 16 ? 16 : hours.length - 16,
        semantics: point ? "direct_nearshore" : "nws_fallback",
        calibrationStatus: point ? "modeled_uncalibrated" : "cold_start_uncalibrated",
        periodSec: 13.87654, directionDeg: 270.754311, modeledNearshoreHeightFt: 5.999, breakingSurfHeightFt: null,
        ...(point && { pointPower: {
          modelPointId: point.id, kwPerM: 37.07678, longPeriodPct: 52.78412,
          ...(spotId === "jacks" && { energy: { kj: 477.4213822768, periodSec: 12.87656 } }),
        } }),
      },
    })),
  };
}
const reader: ForecastReader = async ({ spotIds }) => ({
  coast: { date, startAt, endAt, interval: "1h", timezone: "America/Los_Angeles", spots: spotIds.map(spot) },
  evidenceBySpot: new Map(),
});

async function call(
  name: string, args: object, read: ForecastReader = reader, headers = {},
  extra?: (e: McpObservation) => void, readSwell?: SwellReader,
) {
  const events: McpObservation[] = [];
  const response = await serveSurfMcp(new Request("https://surf.example.com/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: "surf.example.com",
      "MCP-Protocol-Version": "2025-11-25", "CF-Connecting-IP": "192.0.2.112", ...headers,
    },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }),
  }), read, env.ASSETS, (event) => { events.push(event); extra?.(event); }, undefined, readSwell);
  const payload = await response.text();
  const line = payload.split("\n").find((line) => line.startsWith("data: {"));
  const { result, error } = JSON.parse(line?.slice(6) ?? payload);
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(events[0]!.status).toBe(response.status);
  if (events[0]?.resultBytes !== undefined) {
    expect(events[0].resultBytes).toBe(new TextEncoder().encode(JSON.stringify(result)).length);
  }
  return { response, result, error, event: events[0]! };
}

it("counts point and fallback intervals separately even when they begin together", async () => {
  const mixed: ForecastReader = async (query) => {
    const result = await reader(query);
    for (const [i, sample] of result.coast.spots[0]!.windows.entries()) {
      sample.waveState = {
        ...sample.waveState!, validFrom: hours[10]!, validTo: hours[i < 13 ? 13 : 22]!,
        semantics: i < 13 ? "direct_nearshore" : "nws_fallback",
      };
    }
    return result;
  };
  const reply = await call("find_windows", { ...body, ...minimal, spotIds: ["obsf-north"] }, mixed);
  expect(reply.result.structuredContent.spots[0].windows[0].waveSamples).toBe(2);
});

it("links an exact half-open 12 kt search and resolves shared notices across different spot orders", async () => {
  const standard = await call("find_windows", body);
  const compact = await call("find_windows", { ...body, ...minimal });
  const facts = compact.result.structuredContent;
  expect(JSON.stringify(facts)).not.toContain(secret);
  expect(JSON.parse(standard.result.content[0].text)).toEqual(standard.result.structuredContent);
  expect(compact.result.content[0].text).toMatch(/^[^\n]+See structuredContent\.$/);
  expect(compact.event).toMatchObject({ method: "tools/call", tool: "find_windows", outcome: "ok" });
  expect(standard.event.resultBytes).toBeLessThanOrEqual(96 * 1024);
  expect(compact.event.resultBytes).toBeLessThan(standard.event.resultBytes! * 0.5);
  expect(facts.spots).toHaveLength(NORCAL_SPOTS.length);
  expect(facts.hazards).toHaveLength(3);
  for (const [index, row] of facts.spots.entries()) {
    const original = standard.result.structuredContent.spots[index];
    expect(row.hazardIndexes.map((i: number) => facts.hazards[i])).toEqual(original.hazards);
    expect(row.excludedHours).toEqual(original.excludedHours);
    expect(row.excludedHours).toMatchObject({ atOrAboveLimit: 2, windSpeed: 4 });
    expect(row.longestMatchHours).toBe(7);
    expect(row.windows).toHaveLength(1);
    const w = row.windows[0];
    expect(w).toMatchObject({
      startAt: at, endAt: hours[17], hours: 7, waveSamples: 2, minimumConfidence: 51,
      gust: { maxKt: 21, reportedHours: 6 }, waveHeightFt: { max: 6 }, windSpeedKt: { max: 12 },
    });
    expect(original.windows[0].waveHeightFt.max).toBe(5.999);
    expect(original.windows[0].windSpeedKt.max).toBe(11.999);
    expect(w.hazardIndexes.map((i: number) => facts.hazards[i])).toEqual([
      expect.objectContaining({ startsAt: at, kind: "high_surf_warning" }),
    ]);
    const url = new URL(w.link);
    expect(w.link).toBe(original.windows[0].link);
    expect(url.origin).toBe("https://surf.example.com");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      spot: row.spotId, at, issue, view: "graph", interval: "1h",
    });
    expect(readSession(url.searchParams, hours.map(Date.parse))).toEqual({
      start: Date.parse(at), end: Date.parse(hours[17]!),
      filters: { ...sessionDefaults, minimum: 2, size: 6, wind: 12 },
    });
  }
  const tighter = { ...body, windBelowKt: 11.999, ...minimal };
  const noMatch = (await call("find_windows", tighter)).result.structuredContent;
  expect(noMatch.criteria.windBelowKt).toBe(11.999);
  expect(noMatch.spots[0]).toMatchObject({ windows: [], longestMatchHours: 0, excludedHours: { windSpeed: 11 } });
});

it("rounds only compact presentation and keeps timing, power, evidence and alert data", async () => {
  const args = { at, spotIds: ["obsf-north", "bolinas", "jacks"], hours: 4, format: "brief" };
  const standard = await call("compare_spots", args);
  const compact = await call("compare_spots", { ...args, ...minimal });
  expect(compact.event.resultBytes).toBeLessThan(standard.event.resultBytes! * 0.5);
  const facts = compact.result.structuredContent;
  expect(facts.units.waveHeight).toBe("ft");
  expect(facts.spots[0].samples[0].sample).toMatchObject({
    peakPeriodSec: 13.88, primaryDirectionDeg: 270.75, tideFt: 3.69,
    powerKwPerM: 37.08, power12sPct: 52.78, validFrom: hours[0], validTo: hours[16],
    powerPointId: "SF043", powerSeasonal: null, powerEnergy: null,
    sourceStatus: { wave: "fresh", wind: "fresh" },
  });
  expect(facts.spots[1].samples[0].sample).toMatchObject({
    waveBasis: "nws_fallback", powerKwPerM: null, powerPointId: null, powerSeasonal: null, powerEnergy: null,
  });
  expect(facts.spots[2].samples[0].sample).toMatchObject({
    powerPointId: "SC117", powerEnergy: { kj: 477.42, periodSec: 12.88 }, powerSeasonal: null,
  });
  expect(facts.spots[1].hazardIndexes).toEqual([1, 0]);
  const full = (await call("get_spot_forecast", { spotId: "obsf-north", at, ...minimal })).result.structuredContent;
  expect(full.spots[0].samples[0].sample.waveState.pointPower).toEqual({
    modelPointId: "SF043", kwPerM: 37.08, longPeriodPct: 52.78,
  });
  expect(full.spots[0].alertCheck.status).toBe("succeeded");
  expect(full.hazards).toHaveLength(3);
});

it("reports guarded failures and degraded reads even when HTTP returns 200", async () => {
  const read = vi.fn(reader);
  const denied = await call("list_spots", {}, read, { Origin: "https://outside.example" });
  expect(denied.event).toMatchObject({ status: 403, outcome: "forbidden" });
  expect(denied.response.headers.has("RateLimit-Limit")).toBe(false);
  const missingHost = await call("list_spots", {}, read, { Host: "" });
  expect(missingHost.event).toMatchObject({ status: 403, outcome: "forbidden" });
  const invalid = await call(secret, { query: secret }, read);
  expect(invalid.event).toMatchObject({ tool: "unknown", outcome: "invalid_tool_call" });
  const unsupported = await call("find_windows", { date, verbosity: secret }, read);
  expect(unsupported.event.outcome).toBe("invalid_tool_call");
  const refused = await call("similar_mornings", { spotId: "bolinas", at, ...minimal }, read);
  expect(refused.event).toMatchObject({ tool: "similar_mornings", status: 200, outcome: "no_point_match" });
  expect(refused.result.isError).toBe(true);
  expect(read).not.toHaveBeenCalled();
  const failed = await call("find_windows", body, async () => { throw new Error(secret); });
  expect(failed.event).toMatchObject({ status: 200, outcome: "forecast_unavailable" });
  expect(JSON.stringify(failed.result)).not.toContain(secret);
  const degraded = await call("find_windows", { ...body, ...minimal }, async (q) => {
    const r = await reader(q);
    r.coast.spots[0]!.alertCheck = null;
    return r;
  });
  expect(degraded.event).toMatchObject({ status: 200, outcome: "degraded" });
  expect(degraded.result.structuredContent.spots[0].windows).toHaveLength(1);
});

it("accepts a client without User-Agent and tolerates a broken observer", async () => {
  const { result, event, response } = await call("list_spots", { query: "bolinas", ...minimal },
    reader, {}, () => { throw new Error(secret); });
  expect(event).toMatchObject({ method: "tools/call", tool: "list_spots", outcome: "ok" });
  expect(result.structuredContent.spots[0]).toMatchObject({ spotId: "bolinas", similarMornings: false });
  expect(response.headers.get("RateLimit-Limit")).toBe("60");
  expect(Number(response.headers.get("RateLimit-Remaining"))).toBeLessThan(60);
  expect(Number(response.headers.get("RateLimit-Reset"))).toBeGreaterThan(0);
  expect(Number(response.headers.get("RateLimit-Reset"))).toBeLessThanOrEqual(60);
});

function outlook(spotId: string, now: Date): SwellOutlook {
  const timezone = "America/Los_Angeles";
  const today = localDateForTime(now.toISOString(), timezone);
  const issuedAt = new Date((Math.floor(+now / (6 * hour)) - 1) * 6 * hour).toISOString();
  const ymd = issuedAt.slice(0, 10).replaceAll("-", "");
  const cycle = issuedAt.slice(11, 13);
  return SwellOutlookSchema.parse({
    spotId, stationId: "46026", stationName: "San Francisco", source: "NOAA GFS-Wave",
    sourceUrl: `https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod/gfs.${ymd}/${cycle}/wave/station/bulls.t${cycle}z/gfswave.46026.bull`,
    issuedAt, fetchedAt: now.toISOString(), validFrom: issuedAt,
    validThrough: new Date(Date.parse(issuedAt) + 384 * hour).toISOString(),
    freshness: "fresh", timezone,
    days: Array.from({ length: 16 }, (_, i) => {
      const date = localDatePlusDays(today, i);
      const expectedSamples = coastDay(date).hours.length;
      return {
        date, samples: expectedSamples, expectedSamples, swellSamples: 18,
        peak: { at: date + "T18:00:00.000Z", heightFt: 7.6283, periodSec: 15.8, directionDeg: 307 },
      };
    }),
  });
}

it("keeps a tide-only day distinct from a complete search with no matches", async () => {
  const reply = await call("find_windows", { date, spotIds: ["obsf-north"] }, async (query) => {
    const r = await reader(query);
    for (const w of r.coast.spots[0]!.windows) {
      w.waveHeightFt = w.windSpeedKt = null;
      w.sourceStatus.wave = w.sourceStatus.wind = "missing";
    }
    return r;
  });
  expect(reply.result.structuredContent.spots[0]).toMatchObject({
    coverage: "unavailable", checkedHours: 0, longestMatchHours: null, excludedHours: null, windows: [],
  });
  expect(reply.result.structuredContent.spots[0].unusableHours).toHaveLength(11);
  expect(reply.event.outcome).toBe("degraded");
});

it("reports an expected partial first day without flagging a failed feed at the autumn clock change", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2027-11-07T22:00:00Z"));
    const get: SwellReader = async (spot, clock) => {
      const data = outlook(spot, clock);
      data.days[0]!.samples = 20;
      return data;
    };
    const { result, event } = await call("get_swell_outlook", { spotId: "obsf-north", ...minimal }, reader, {}, undefined, get);
    expect(result.structuredContent.days[0]).toMatchObject({ date: "2027-11-07", expectedSamples: 25, samples: 20 });
    expect(result.content[0].text).toContain("1 partial");
    expect(event.outcome).toBe("ok");
  } finally {
    vi.useRealTimers();
  }
});

it.each([[9, 17], [14, 23]])("separates normal partial day 16 from missing samples at %i UTC", async (utc, samples) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 30, utc)));
    for (const missing of [0, 1]) {
      const get: SwellReader = async (spot, clock) => {
        const data = outlook(spot, clock);
        Object.assign(data.days[15]!, { samples: samples - missing, swellSamples: 12 });
        return data;
      };
      const reply = await call("get_swell_outlook", { spotId: "obsf-north", ...minimal }, reader, {}, undefined, get);
      expect(reply.result.content[0].text).toContain("1 partial");
      expect(reply.event.outcome).toBe(missing ? "degraded" : "ok");
    }
  } finally {
    vi.useRealTimers();
  }
});

it("keeps all 16 Pacific dates and distinguishes missing, partial and no separate offshore swell", async () => {
  const spotId = "obsf-north";
  const read = vi.fn(reader);
  const get = vi.fn(async (spot: string, clock: Date) => {
    const data = outlook(spot, clock);
    Object.assign(data.days[2]!, { samples: 0, swellSamples: 0, peak: null });
    Object.assign(data.days[3]!, { swellSamples: 0, peak: null });
    Object.assign(data.days[15]!, { samples: 3, swellSamples: 2 });
    return data;
  });
  for (const verbosity of ["standard", "minimal"]) {
    const { result, event } = await call("get_swell_outlook", { spotId, verbosity }, read, {}, undefined, get);
    const data = result.structuredContent;
    const model = await get.mock.results.at(-1)!.value;
    expect(event).toMatchObject({ tool: "get_swell_outlook", outcome: "degraded" });
    expect(event.resultBytes).toBeLessThan(96 * 1024);
    expect(data).toMatchObject({
      spotId, stationId: "46026", source: model.source, sourceUrl: model.sourceUrl,
      issuedAt: model.issuedAt, validThrough: model.validThrough, timezone: model.timezone,
      units: { height: "ft", period: "s", direction: "degrees true, coming from" },
      interpretation: expect.stringMatching(/offshore.*partial.*sample time.*Uncertainty/),
    });
    expect(data.days).toHaveLength(16);
    expect(data.days[2]).toEqual(model.days[2]);
    expect(data.days[3]).toEqual(model.days[3]);
    expect(data.days[15]).toMatchObject({
      samples: 3, expectedSamples: coastDay(data.days[15].date).hours.length, swellSamples: 2,
      peak: { ...model.days[15]!.peak, heightFt: verbosity === "minimal" ? 7.63 : 7.6283 },
    });
    expect(data.link).toBe(`https://surf.example.com/?spot=${spotId}&view=graph&outlook=${data.days[0].date}`);
    expect(new URL(data.dayLinkTemplate.replace("{date}", data.days[15].date)).searchParams.get("outlook"))
      .toBe(data.days[15].date);
    if (verbosity === "standard") {
      expect(data.days).toEqual(model.days);
      expect(JSON.parse(result.content[0].text)).toEqual(data);
    } else {
      expect(result.content[0].text).toMatch(/46026.*16 Pacific days.*1 missing, 1 partial.*Offshore/);
    }
  }
  expect(get).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
});

it("keeps offshore requests read-only, bounded and independent of spot forecasts", async () => {
  const spotId = "obsf-north";
  const run = (get: SwellReader, args: object = { spotId }) =>
    call("get_swell_outlook", args, reader, {}, undefined, get);
  const load = vi.fn(async (spot: string, now: Date) => outlook(spot, now));
  for (const args of [{}, { spotId: "unlisted" }, { spotId, at }, { spotId, days: 90 }]) {
    expect((await run(load, args)).event.outcome).toBe("invalid_tool_call");
  }
  expect(load).not.toHaveBeenCalled();
  expect((await run(load)).event.outcome).toBe("ok");
  const late = await run(async (spot, now) => ({ ...outlook(spot, now), freshness: "late" }));
  expect(late.result.structuredContent.freshness).toBe("late");
  expect(late.event.outcome).toBe("degraded");
  const failures: SwellReader[] = [
    async () => null, async () => { throw new Error(secret); },
    async (_, now) => outlook("montara", now),
    async (spot, now) => outlook(spot, new Date(+now - 48 * hour)),
  ];
  for (const failure of failures) {
    const { result, event } = await run(failure);
    expect(event.outcome).toBe("swell_outlook_unavailable");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
});
