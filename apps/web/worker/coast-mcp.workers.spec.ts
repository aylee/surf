/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { ageCoastSpot, CoastResponseSchema, type ForecastResponse, type ScoredForecastWindow } from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { buildFixtureForecast } from "@surf/forecast-core/test-support";
import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { coastDay } from "./coast-read";
import { persistForecastMaterialization } from "./forecast-read-model";
import { localDateForTime, localDatePlusDays, solarPhasesForDates } from "./time";

const ORIGIN = "https://surf.example.com";
const PROVIDER_TEXT = "Test provider prose that must stay in the forecast UI.";
const HOUR_MS = 60 * 60 * 1000;
const NWS_SOURCE = "nws:point-forecast-alerts";
const MCP_ACCEPT = "application/json, text/event-stream";

async function publishAt(
  now: Date,
  slots: string[],
  spotId = "linda-mar",
  evidence?: (forecastAt: string) => Partial<ScoredForecastWindow>,
  tides?: Pick<ForecastResponse, "tideEvents" | "localTideEvents">
) {
  const fixture = buildFixtureForecast(spotId, now);
  const { name, lat, lon, timezone } = fixture.spot;
  await env.DB.prepare(
    `insert or ignore into spots (id, name, region, lat, lon, timezone, config_json)
     values (?, ?, 'norcal', ?, ?, ?, '{}')`
  ).bind(spotId, name, lat, lon, timezone).run();
  const hourly: ForecastResponse = {
    ...fixture,
    ...tides,
    interval: "1h",
    sunPhases: solarPhasesForDates([localDateForTime(slots[0]!, fixture.spot.timezone)], {
      lat: fixture.spot.lat,
      lon: fixture.spot.lon,
      timeZone: fixture.spot.timezone
    }),
    windows: slots.map((forecastAt, index) => ({
      ...fixture.windows[index]!,
      forecastAt,
      windSpeedKt: index === 0 ? 0 : 7,
      weatherSummary: PROVIDER_TEXT,
      sourceFreshness: [{
        capability: "wind",
        sourceId: NWS_SOURCE,
        sourceRunId: "fixture-wind",
        updatedAt: new Date(now.getTime() - 8 * HOUR_MS).toISOString(),
        freshnessMinutes: 10,
        expectedCadenceMinutes: 60,
        graceMinutes: 60,
        status: "fresh"
      }],
      regionalSwell: {
        primary: { heightFt: 2, periodSec: 13, directionDeg: 0 },
        secondary: null,
        sourceUpdatedAt: now.toISOString(),
        sourceUrl: "https://api.weather.gov/gridpoints/MTR/81,106",
        validFrom: forecastAt,
        validTo: new Date(Date.parse(forecastAt) + HOUR_MS).toISOString(),
        freshness: "fresh",
        freshnessMinutes: 0
      },
      ...evidence?.(forecastAt)
    }))
  };
  const result = await persistForecastMaterialization({
    db: env.DB,
    hourly,
    threeHour: { ...fixture, interval: "3h" },
    factBundles: [],
    materializedAt: now.toISOString(),
    sourceIssueFingerprint: "coast-fixture"
  });
  expect(result.errors).toEqual([]);
  expect(result.forecastRowsWritten).toBe(2);
  return { hourly, generationId: result.forecastOutcomes[0]!.generationId };
}

async function publishIndependentAlerts(checkTime: Date, startsAt: string, laterAt: string) {
  await env.DB.prepare(
    `insert or ignore into sources (
       id, name, type, provider, format, parser_runtime, attribution, refresh_minutes
     ) values (?, 'NWS', 'forecast', 'NWS', 'json', 'worker', 'NWS', 60)`
  ).bind(NWS_SOURCE).run();
  const checkedAt = checkTime.toISOString();
  await env.DB.prepare(
    `insert into source_runs (id, run_key, source_id, run_kind, started_at, completed_at, status, metadata_json)
     values ('coast-check', 'coast-check', ?, 'ingest', ?, ?, 'partial', ?)
     on conflict(id) do update set started_at = excluded.started_at, completed_at = excluded.completed_at,
       metadata_json = excluded.metadata_json`
  ).bind(NWS_SOURCE, checkedAt, checkedAt, JSON.stringify({
    metadata: { alertsFetchFailedSpotIds: ["linda-mar", "bolinas"] }
  })).run();
  await env.DB.prepare(
    `insert into hazard_events (
       spot_id, source_id, source_run_id, event_id, event_type, severity, starts_at, ends_at, headline, instruction, updated_at
     ) values ('linda-mar', ?, 'coast-check', 'coast-1', 'High Surf Advisory', 'Moderate', ?, null, ?, 'provider instruction', ?),
              ('bolinas', ?, 'coast-check', 'coast-2', 'High Surf Advisory', 'Moderate', ?, null, ?, 'provider instruction', ?),
              ('linda-mar', ?, 'coast-check', 'coast-3', 'Gale Warning', 'Severe', ?, null, 'Later alert', null, ?),
              ('linda-mar', ?, 'coast-check', 'coast-4', 'Unknown provider event', 'Unknown provider severity', null, ?, 'Expired alert', null, ?)
     on conflict(spot_id, source_id, event_id) do update set starts_at = excluded.starts_at,
       ends_at = excluded.ends_at, headline = excluded.headline, updated_at = excluded.updated_at`
  ).bind(
    NWS_SOURCE, startsAt, PROVIDER_TEXT, checkedAt,
    NWS_SOURCE, startsAt, PROVIDER_TEXT, checkedAt,
    NWS_SOURCE, laterAt, checkedAt,
    NWS_SOURCE, startsAt, checkedAt
  ).run();
}

async function addNotices(spotIds: string[], count: number, start: string, now: Date) {
  await publishIndependentAlerts(now, start, start);
  await env.DB.prepare(
    `insert or replace into hazard_events (
      spot_id, source_id, source_run_id, event_id, event_type, severity, starts_at, ends_at, headline, updated_at
    ) select s.value, ?, 'coast-check', 'storm-' || i.key, 'High Surf Warning', 'Severe', ?, null, ?, ?
    from json_each(?) as s cross join json_each(?) as i`
  ).bind(NWS_SOURCE, start, PROVIDER_TEXT, now.toISOString(), JSON.stringify(spotIds), JSON.stringify(Array(count).fill(0))).run();
}

async function getCoast(date: string) {
  const response = await SELF.fetch(`${ORIGIN}/api/coast?date=${date}`);
  expect(response.status).toBe(200);
  return CoastResponseSchema.parse(await response.json());
}

async function rpc(method: string, params?: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: MCP_ACCEPT,
      "MCP-Protocol-Version": "2025-11-25",
      Host: new URL(ORIGIN).host,
      ...headers
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
}

async function rpcMessage(response: Response): Promise<Record<string, any>> {
  const payload = await response.text();
  expect(response.status, payload).toBe(200);
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    return JSON.parse(payload.split("\n").find((line) => line.startsWith("data: {"))!.slice(6));
  }
  return JSON.parse(payload);
}

describe("coast and MCP public reads in workerd", () => {
  it("reads the same independent station cycle on HTTP and MCP with no provider fallback", async () => {
    const url = ORIGIN + "/api/swell-outlook/";
    const spotId = "obsf-north";
    const read = async () => (await rpcMessage(await rpc("tools/call", {
      name: "get_swell_outlook", arguments: { spotId }
    }))).result;
    await env.DB.prepare("delete from swell_outlooks where station_id = '46026'").run();
    expect((await SELF.fetch(url + "other")).status).toBe(404);
    expect((await SELF.fetch(url + spotId)).status).toBe(503);
    expect((await read()).structuredContent.code).toBe("swell_outlook_unavailable");
    const now = new Date();
    const cycle = new Date((Math.floor(+now / (6 * HOUR_MS)) - 1) * 6 * HOUR_MS).toISOString();
    await env.DB.prepare("insert into swell_outlooks values ('46026', ?, ?, ?)")
      .bind(cycle, now.toISOString(), JSON.stringify(Array(385).fill({ heightFt: 5, periodSec: 12, directionDeg: 276 }))).run();
    const response = await SELF.fetch(url + spotId);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=60, s-maxage=300, stale-while-revalidate=300"
    );
    expect((await SELF.fetch(url + spotId + "?cb=1")).status).toBe(400);
    const api = await response.json<{ days: unknown[] }>();
    expect(api.days).toHaveLength(16);
    expect((await read()).structuredContent).toMatchObject(api);
  });

  it("shares only verified point power across held hours and both MCP formats", async ({ onTestFinished }) => {
    const now = new Date();
    const spotId = "jacks";
    onTestFinished(async () => {
      await env.DB.prepare("delete from forecast_read_models where spot_id = ? and generated_at = ?")
        .bind(spotId, now.toISOString()).run();
    });
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    // Always 10 am through 3 pm, including 23- and 25-hour Pacific dates.
    const slots = coastDay(date).hours.slice(-14, -8);
    const power = {
      modelPointId: "SC117", kwPerM: 17.351, longPeriodPct: 77.21,
      energy: { kj: 195.3184719, periodSec: 11.2569 },
    };
    const month = Number(date.slice(5, 7));
    const morning = { ...power, seasonal: { month, part: "morning" as const, samples: 4200, percentile: 0 } };
    const afternoon = { ...power, seasonal: { month, part: "afternoon" as const, samples: 4190, percentile: 100 } };
    await publishAt(now, slots, spotId, (at) => {
      const i = slots.indexOf(at);
      return {
        tideFt: 2.4,
        sourceFreshness: [{
          capability: "forecast_wave_nearshore", sourceId: "cdip:mop-forecast", sourceRunId: "cdip",
          updatedAt: new Date(now.getTime() - (i === 4 ? 10 : 0) * HOUR_MS).toISOString(),
          status: "fresh", freshnessMinutes: 0, expectedCadenceMinutes: 360, graceMinutes: 180
        }],
        waveState: {
          semantics: "cove_proxy", calibrationStatus: "proxy_uncalibrated", sourceResolutionHours: 3,
          validFrom: slots[i < 4 ? 0 : 3]!, validTo: i < 4 ? slots[3]! : new Date(Date.parse(slots[3]!) + 3 * HOUR_MS).toISOString(),
          modeledNearshoreHeightFt: 4, breakingSurfHeightFt: null, periodSec: 12, directionDeg: 235,
          pointPower: i === 5 ? { ...afternoon, kwPerM: -1 } : i < 2 ? morning : afternoon
        }
      };
    });
    const day = (await getCoast(date)).spots.find(s => s.spotId === spotId)!;
    const expected = [morning, morning, afternoon, null, null, null];
    expect(day.windows.map(w => w.waveState?.pointPower ?? null)).toEqual(expected);
    expect(day.windows.every(w => w.tideFt === 2.4)).toBe(true);
    const aged = ageCoastSpot(day, new Date(now.getTime() + 10 * HOUR_MS));
    expect(aged.windows.every(w => !w.waveState?.pointPower)).toBe(true);
    for (const format of ["full", "brief"]) for (const verbosity of ["standard", "minimal"]) {
      const result = await rpcMessage(await rpc("tools/call", {
        name: "get_spot_forecast", arguments: { spotId, at: slots[0], hours: 6, format, verbosity }
      }));
      const payload = result.result.structuredContent;
      expect(payload.units.pointPower).toContain("12 s");
      expect(payload.units.pointPower).toMatch(/CDIP.*kW\/m.*cove_proxy/);
      expect(payload.units.powerEnergy).toMatch(/kJ.*1 m.*Te.*periodSec/);
      expect(payload.units.powerSeasonal).toMatch(/2000–2024.*≤.*forecastAt.*00\/06\/12\/18.*<1%.*>99%/);
      expect(payload.units.powerSeasonal).toContain("Model differences can shift the rank");
      for (const [i, { sample }] of payload.spots[0].samples.entries()) {
        const state = format === "full" ? sample.waveState : sample;
        const source = expected[i];
        const display = source && verbosity === "minimal"
          ? { ...source, kwPerM: 17.35, energy: { kj: 195.32, periodSec: 11.26 } }
          : source;
        if (format === "full") expect(state.pointPower ?? null).toEqual(display);
        else expect(sample).toMatchObject({
          powerPointId: display?.modelPointId ?? null, powerKwPerM: display?.kwPerM ?? null,
          power12sPct: display?.longPeriodPct ?? null, powerEnergy: display?.energy ?? null,
          powerSeasonal: display?.seasonal ?? null
        });
        expect(state.semantics ?? state.waveBasis).toBe("cove_proxy");
      }
    }
  });

  it("separates local turns from the reference in the day and both MCP formats", async () => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours, endAt } = coastDay(date);
    const spotId = "obsf-central";
    const turn = (at: string, stationId = "9414275") => ({
      stationId, eventAt: at, heightFtMllw: 2.3, type: "low" as const, sourceRunId: "station-run"
    });
    const local = turn(new Date(Date.parse(hours[7]!) + 59 * 60000).toISOString());
    const reference = turn(hours[8]!, "9414290");
    await publishAt(now, [hours[7]!, hours[8]!], spotId, undefined, {
      tideEvents: [reference],
      localTideEvents: [local, turn(hours[9]!), turn(endAt)]
    });
    expect((await getCoast(date)).spots.find(s => s.spotId === spotId)).toMatchObject({
      tideEvents: [reference], localTideEvents: [local, turn(hours[9]!)]
    });
    for (const format of ["full", "brief"]) {
      const response = await rpcMessage(await rpc("tools/call", {
        name: "get_spot_forecast", arguments: { spotId, at: hours[7], hours: 2, format }
      }));
      const actual = response.result.structuredContent.spots[0];
      expect(actual).toMatchObject({
        tideStation: "9414290", tideReferenceName: "San Francisco",
        localTideStation: { stationId: "9414275", name: "Ocean Beach, outer coast" },
        localTideEvents: [local]
      });
      if (format === "full") expect(actual.tideEvents).toEqual([reference]);
    }
  });

  it("retains the day and healthy readings when one optional clock is malformed", async ({ onTestFinished }) => {
    const now = new Date();
    const id = "jacks";
    onTestFinished(async () => {
      await env.DB.prepare("delete from forecast_read_models where spot_id = ? and generated_at = ?")
        .bind(id, now.toISOString()).run();
    });
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    const source = { sourceId: NWS_SOURCE, sourceRunId: "test-run", freshnessMinutes: 0,
      expectedCadenceMinutes: 60, status: "fresh" as const };
    await publishAt(now, hours.slice(0, 2), id, (hour) => ({
      tideFt: 2.5,
      sourceFreshness: [
        { ...source, capability: "wind", updatedAt: hour === hours[0] ? "broken" : "2026-12-01" },
        { ...source, capability: "tide", updatedAt: now.toISOString() }
      ]
    }));
    const day = (await getCoast(date)).spots.find(s => s.spotId === id)!;
    expect(day.status).toBe("available");
    expect(day.windows).toHaveLength(2);
    for (const sample of day.windows) {
      expect(sample).toMatchObject({ tideFt: 2.5, sourceStatus: { wind: "missing", tide: "fresh" } });
      expect(sample.sourceClocks?.wind).toBeUndefined();
      expect(sample.sourceClocks?.tide?.updatedAt).toBe(now.toISOString());
    }
  });

  it("isolates corrupt and nonstandard hourly JSON from healthy breaks", async ({ onTestFinished }) => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    const slot = [hours[8]!];
    onTestFinished(async () => {
      await env.DB.prepare(
        "delete from forecast_read_models where spot_id in ('montara', 'jacks') and generated_at = ?"
      ).bind(now.toISOString()).run();
    });
    await publishAt(now, slot, "montara");
    const { hourly } = await publishAt(now, slot, "jacks");
    // SQLite accepts a trailing comma when converting JSON5 to JSONB.
    for (const document of ["{", JSON.stringify(hourly).slice(0, -1) + ",}"]) {
      await env.DB.prepare(
        "update forecast_read_models set forecast_json = ? where spot_id = 'jacks' and interval = '1h'"
      ).bind(document).run();
      const { spots } = await getCoast(date);
      expect(spots.find(s => s.spotId === "jacks")).toMatchObject({
        status: "invalid", windows: [], missingForecastAts: hours
      });
      expect(spots.find(s => s.spotId === "bolinas")).toMatchObject({
        status: "missing", windows: [], missingForecastAts: hours
      });
      expect(spots.find(s => s.spotId === "montara")).toMatchObject({
        status: "available",
        windows: [{ forecastAt: slot[0], windSpeedKt: 0, regionalSwell: { primary: { directionDeg: 0 } } }]
      });
    }
  });

  it("projects only the selected Pacific fall-back day, preserving both 1am slots and distinct gaps", async () => {
    const date = "2026-11-01";
    const { startAt, endAt, hours } = coastDay(date);
    const now = new Date(startAt);
    await publishAt(now, [hours[1]!, hours[2]!, endAt]);
    const { readCoast } = await import("./coast-read");
    const { coast } = await readCoast({
      db: env.DB,
      spotIds: NORCAL_SPOTS.map(({ id }) => id),
      date,
      now: new Date(now.getTime() + 17 * HOUR_MS)
    });
    expect(coast).toMatchObject({ date, startAt: "2026-11-01T07:00:00.000Z", endAt: "2026-11-02T08:00:00.000Z" });
    const lindaMar = coast.spots.find(({ spotId }) => spotId === "linda-mar")!;
    expect(lindaMar.status).toBe("available");
    expect(lindaMar.windows.map(({ forecastAt }) => forecastAt)).toEqual([
      "2026-11-01T08:00:00.000Z", "2026-11-01T09:00:00.000Z"
    ]);
    expect(lindaMar.windows[0]).toMatchObject({
      windSpeedKt: 0,
      sourceStatus: { wind: "stale", wave: "unknown", tide: "unknown" },
      sourceClocks: { wind: { expectedCadenceMinutes: 60, graceMinutes: 60, updatedAt: expect.any(String) } },
      regionalSwell: { primary: { directionDeg: 0 }, secondary: null, freshness: "late" }
    });
    expect(lindaMar.missingForecastAts).toHaveLength(23);
    expect(coast.spots.find(({ spotId }) => spotId === "bolinas")).toMatchObject({
      status: "missing",
      windows: [],
      missingForecastAts: hours
    });
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=2026-02-30`)).status).toBe(400);
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=${date}`)).status).toBe(400);
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=2099-01-01`)).status).toBe(400);
    const today = localDateForTime(new Date().toISOString(), "America/Los_Angeles");
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=${today}&cb=1`)).status).toBe(400);
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=${today}&date=${today}`)).status).toBe(400);
  });

  it("keeps zone provenance in both APIs and requires a complete check to clear the coast", async ({ onTestFinished }) => {
    onTestFinished(async () => {
      await env.DB.prepare("delete from hazard_events where event_id = 'shore' and source_run_id = 'coast-check'").run();
    });
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    const at = hours[9]!;
    const id = "obsf-north";
    await publishAt(now, [at], id);
    await publishIndependentAlerts(new Date(now.getTime() - 1_000), at, hours[12]!);
    const status = async (zone?: string) => {
      await env.DB.prepare("update source_runs set metadata_json = ? where id = 'coast-check'")
        .bind(JSON.stringify({ metadata: { alertsFetchSucceededSpotIds: [id], shoreZones: { [id]: zone } } })).run();
      return (await getCoast(date)).spots.find(s => s.spotId === id)!;
    };
    expect((await status()).alertCheck?.status).toBe("failed");
    expect((await status("CAZ505")).alertCheck?.status).toBe("failed");
    await env.DB.prepare(
      `insert into hazard_events (
        spot_id, source_id, source_run_id, event_id, event_type, severity, starts_at, ends_at, headline, updated_at, payload_json
      ) values (?, ?, 'coast-check', 'shore', 'Beach Hazards Statement', 'Moderate', ?, null, ?, ?, ?)`
    ).bind(id, NWS_SOURCE, at, PROVIDER_TEXT, now.toISOString(), JSON.stringify({ shoreZone: "CAZ006" })).run();
    expect(await status("CAZ006")).toMatchObject({
      alertCheck: { status: "succeeded", shoreZone: "CAZ006" },
      hazards: [{ shoreZone: "CAZ006", headline: PROVIDER_TEXT }]
    });
    const comparison = await rpcMessage(await rpc("tools/call", {
      name: "get_spot_forecast", arguments: { spotId: id, at, hours: 1, format: "brief" }
    }));
    expect(comparison.result.structuredContent.spots[0]).toMatchObject({
      alertCheck: { status: "succeeded", shoreZone: "CAZ006" },
      hazards: [{ kind: "beach_hazards_statement", shoreZone: "CAZ006" }]
    });
    expect(JSON.stringify(comparison)).not.toContain(PROVIDER_TEXT);
  });

  it("keeps newer extreme alerts and warnings when the per-spot alert limit is exceeded", async ({ onTestFinished }) => {
    const id = "obsf-central";
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    const read = async () => (await getCoast(date)).spots.find(s => s.spotId === id)!;
    onTestFinished(async () => {
      await env.DB.prepare("delete from hazard_events where spot_id = ? and source_run_id = 'coast-check'").bind(id).run();
    });
    await publishAt(now, [hours[9]!], id);
    await addNotices([id], 50, hours[0]!, now);
    await env.DB.prepare("update source_runs set metadata_json = ? where id = 'coast-check'")
      .bind(JSON.stringify({ metadata: { alertsFetchSucceededSpotIds: [id] } })).run();
    await env.DB.prepare(
      `update hazard_events set event_type = 'High Surf Advisory', severity = 'Moderate', headline = event_id
       where spot_id = ? and source_run_id = 'coast-check'`
    ).bind(id).run();
    const full = await read();
    expect(full.hazards).toHaveLength(50);
    expect(full.alertCheck?.status).toBe("succeeded");

    await env.DB.prepare(
      `insert into hazard_events (
        spot_id, source_id, source_run_id, event_id, event_type, severity, starts_at, headline, updated_at
      ) values (?1, ?2, 'coast-check', 'a', 'Gale Warning', 'Severe', ?3, 'Wind', ?4),
               (?1, ?2, 'coast-check', 'b', '', 'Moderate', ?3, 'Flood WARNING!', ?4),
               (?1, ?2, 'coast-check', 'c', 'Emergency', 'Extreme', ?3, 'Emergency', ?4),
               (?1, ?2, 'coast-check', 'd', 'Prewarning', 'Minor', ?3, 'Wind Warning', ?4)`
    ).bind(id, NWS_SOURCE, hours[9]!, now.toISOString()).run();
    const capped = await read();
    expect(capped.alertCheck?.status).toBe("failed");
    const older = Array.from({ length: 50 }, (_, i) => "storm-" + i).sort();
    expect(capped.hazards.map(h => h.headline)).toEqual([
      ...older.slice(0, 47), "Wind", "Flood WARNING!", "Emergency"
    ]);

    await env.DB.prepare("update hazard_events set event_type = 'High Surf Warning' where spot_id = ? and starts_at = ?")
      .bind(id, hours[0]!).run();
    expect((await read()).hazards.map(h => h.headline)).toEqual([...older.slice(0, 49), "Emergency"]);
  });

  it("agrees with the UI on the selected generation and keeps alerts independent of wave publication", async () => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    const at = hours[9]!;
    const { hourly, generationId } = await publishAt(new Date(now.getTime() - HOUR_MS), [at, hours[11]!]);
    await publishIndependentAlerts(new Date(now.getTime() - 1_000), at, hours[12]!);

    const coast = await getCoast(date);
    const coastSpot = coast.spots.find(({ spotId }) => spotId === "linda-mar")!;
    expect(coastSpot).toMatchObject({
      generationId,
      alertCheck: { status: "failed", freshness: "fresh" },
      hazards: expect.arrayContaining([{ headline: PROVIDER_TEXT, startsAt: at, endsAt: null,
        severity: "Moderate", eventType: "High Surf Advisory", sourceId: NWS_SOURCE, sourceRunId: "coast-check" }])
    });
    expect(coast.spots.find(({ spotId }) => spotId === "bolinas")).toMatchObject({
      status: "missing",
      hazards: [{ headline: PROVIDER_TEXT }]
    });
    const legacy = await SELF.fetch(`${ORIGIN}/api/forecast/linda-mar?interval=1h`);
    expect(legacy.headers.get("ETag")).toBe(`"${generationId}"`);
    expect((await legacy.json<ForecastResponse>()).windows[0]!.waveHeightFt).toBe(hourly.windows[0]!.waveHeightFt);

    const initialize = await rpcMessage(await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "surf-wire-test", version: "1" }
    }));
    expect(initialize.result.serverInfo.name).toBe("surf");
    expect(initialize.result.instructions).toContain("Hours before replayBefore are model estimates");
    const discovery = await rpcMessage(await rpc("tools/list"));
    expect(discovery.result.tools.map(({ name }: { name: string }) => name).sort()).toEqual([
      "compare_spots", "find_windows", "get_spot_forecast", "get_swell_outlook", "list_spots", "send_feedback", "similar_mornings"
    ]);
    const tool = (name: string) => discovery.result.tools.find((t: { name: string }) => t.name === name);
    expect(tool("get_swell_outlook").annotations.readOnlyHint).toBe(true);
    expect(tool("send_feedback").inputSchema.properties.tool_name.enum).toContain("get_swell_outlook");
    const search = await rpcMessage(await rpc("tools/call", {
      name: "list_spots",
      arguments: { query: "linda mar", limit: 1 }
    }));
    expect(search.result.structuredContent.spots).toMatchObject([{ spotId: "linda-mar" }]);

    const compare = await rpcMessage(await rpc("tools/call", {
      name: "compare_spots",
      arguments: { spotIds: ["linda-mar", "bolinas"], at, hours: 3 }
    }));
    expect(compare.result.structuredContent).toMatchObject({
      units: { waveHeight: "ft", windSpeed: "kt", tideHeight: "ft above MLLW" },
      spots: [
        {
          spotId: "linda-mar",
          generationId,
          alertCheck: { status: "failed" },
          hazards: [{ startsAt: at, endsAt: null, kind: "high_surf_advisory", severity: "moderate" }],
          sunPhases: { firstLight: coastSpot.sunPhases?.firstLight, lastLight: coastSpot.sunPhases?.lastLight },
          samples: [
            { forecastAt: at, sample: { waveHeightFt: coastSpot.windows[0]!.waveHeightFt, windSpeedKt: 0 } },
            { forecastAt: hours[10], sample: null },
            { forecastAt: hours[11], sample: { windSpeedKt: 7 } }
          ]
        },
        { spotId: "bolinas", status: "missing", samples: [{ sample: null }, { sample: null }, { sample: null }] }
      ]
    });
    const brief = await rpcMessage(await rpc("tools/call", {
      name: "compare_spots",
      arguments: { spotIds: ["linda-mar", "bolinas"], at, hours: 3, format: "brief" }
    }));
    const plan = brief.result.structuredContent;
    for (const reply of [plan, compare.result.structuredContent]) {
      const boundary = Date.parse(reply.replayBefore);
      expect(boundary % HOUR_MS).toBe(0);
      expect(Date.now() - boundary).toBeGreaterThanOrEqual(0);
      expect(Date.now() - boundary).toBeLessThan(HOUR_MS + 5000);
    }
    expect(JSON.parse(brief.result.content[0].text)).toEqual(plan);
    expect(plan.spots[0].offshoreWindFromDeg).toEqual(search.result.structuredContent.spots[0].offshoreWindFromDeg);
    expect(plan.spots[0].offshoreWindFromDeg.minDeg).toEqual(expect.any(Number));
    expect(plan.spots[0]).toMatchObject({
      generationId,
      alertCheck: { status: "failed" },
      hazards: [{ startsAt: at, endsAt: null, kind: "high_surf_advisory" }],
      samples: [
        { sample: { relativeWind: "Calm", displaySize: expect.any(String), sourceStatus: { wind: "stale" } } },
        { forecastAt: hours[10], sample: null },
        { sample: { windSpeedKt: 7, waveHeightFt: coastSpot.windows[1]!.waveHeightFt } }
      ]
    });
    expect(plan.spots[1]).toMatchObject({
      status: "missing", samples: [{ sample: null }, { sample: null }, { sample: null }]
    });
    expect(plan.spots[0].samples[0].sample).not.toHaveProperty("sourceFreshness");
    expect(JSON.stringify(brief)).not.toContain(PROVIDER_TEXT);
    expect(JSON.stringify(brief)).not.toContain("provider instruction");
    expect(JSON.stringify(compare)).not.toContain(PROVIDER_TEXT);
    expect(JSON.stringify(compare)).not.toContain("provider instruction");
    const link = new URL(compare.result.structuredContent.spots[0].link);
    expect(Object.fromEntries(link.searchParams)).toEqual({
      spot: "linda-mar", view: "table", interval: "1h", at, issue: hourly.generatedAt
    });

    const inspected = await rpcMessage(await rpc("tools/call", {
      name: "get_spot_forecast",
      arguments: { spotId: "linda-mar", at, hours: 2 }
    }));
    expect(inspected.result.structuredContent.spots[0].samples).toMatchObject([
      { sample: { sourceFreshness: [{ capability: "wind", status: "stale" }] } },
      { sample: null }
    ]);
  });

  it("keeps valid live notices and forecast windows when one spot has a malformed notice", async () => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const { hours } = coastDay(date);
    await publishAt(new Date(now.getTime() - HOUR_MS), [hours[9]!]);
    await publishIndependentAlerts(new Date(now.getTime() - 1_000), hours[9]!, hours[12]!);
    await env.DB.prepare("update source_runs set metadata_json = ? where id = 'coast-check'")
      .bind(JSON.stringify({ metadata: { alertsFetchSucceededSpotIds: ["linda-mar", "bolinas"] } })).run();
    await env.DB.prepare("update hazard_events set headline = ? where event_id = 'coast-3'")
      .bind("x".repeat(501)).run();
    const coast = await getCoast(date);
    expect(coast.spots.find(({ spotId }) => spotId === "linda-mar")).toMatchObject({
      status: "available",
      windows: [{ forecastAt: hours[9] }],
      hazards: [{ headline: "Expired alert" }, { headline: PROVIDER_TEXT }],
      alertCheck: { status: "failed", freshness: "fresh" }
    });
    expect(coast.spots.find(({ spotId }) => spotId === "bolinas")).toMatchObject({
      hazards: [{ headline: PROVIDER_TEXT }],
      alertCheck: { status: "succeeded", freshness: "fresh" }
    });
  });

  it.each([
    ["Ft. Point", "fort-point"], ["Rockaway", "rockaway"], ["Pacifica Pier", "sharp-park"],
    ["Surfers Beach", "princeton-jetty"], ["Maverick's", "mavericks"]
  ])("resolves %s to one coastal break with history and local limits", async (query, spotId) => {
    // Give catalog searches their own test client, independent of the wire checks below.
    const { result } = await rpcMessage(await rpc("tools/call",
      { name: "list_spots", arguments: { query } },
      { "CF-Connecting-IP": "192.0.2.251" }
    ));
    expect(result.structuredContent.spots).toMatchObject([{
      spotId, similarMornings: true, notes: expect.stringMatching(/\S/)
    }]);
  });

  it("keeps the reef limitation on Mavericks forecasts, comparisons and window searches", async () => {
    const date = localDateForTime(new Date().toISOString(), "America/Los_Angeles");
    const at = coastDay(date).hours[7]!;
    const spotIds = ["mavericks", "fort-point"];
    for (const [name, args] of [
      ["get_spot_forecast", { spotId: "mavericks", at, format: "brief" }],
      ["compare_spots", { spotIds, at }],
      ["find_windows", { spotIds, date }]
    ] as const) {
      const { result } = await rpcMessage(await rpc("tools/call", { name, arguments: args },
        { "CF-Connecting-IP": "192.0.2.251" }));
      expect(result.structuredContent.spots).toContainEqual(expect.objectContaining({
        spotId: "mavericks", notes: expect.stringContaining("whether Mavericks will break")
      }));
    }
  });

  it("replays matching 7am hindcasts only for fresh, identified CDIP samples", async () => {
    const now = new Date();
    const at = coastDay(localDateForTime(now.toISOString(), "America/Los_Angeles")).hours[7]!;
    const args = (spotId: string) => ({name: "similar_mornings", arguments: {spotId, at}});
    const run = async (spotId: string) => (await rpcMessage(await rpc("tools/call", args(spotId)))).result;
    expect((await run("bolinas")).structuredContent.code).toBe("no_point_match");
    await publishAt(now, [at], "obsf-north", () => ({
      sourceFreshness: [{
        capability:"forecast_wave_nearshore", sourceId:"cdip:mop-forecast",
        sourceRunId:"one", updatedAt:now.toISOString(), freshnessMinutes:0,
        expectedCadenceMinutes:360, status:"fresh"
      }],
      waveHeightFt:5,
      waveProvenance: {
        sourceId:"cdip:mop-forecast", provider:"CDIP", sourceUrl:"https://cdip.ucsd.edu/",
        sourceUpdatedAt:now.toISOString(), rawSignificantHeightFt:5.01595,
        breakingHeightScale:1, estimatedBreakingHeightFt:null,
        derivation:"cdip_mop_point_hs", modelPointId:"SF043",
        modelPointWaterDepthM:10, pointRelationship:"direct_nearshore_point"
      },
      waveState: {
        semantics:"direct_nearshore", calibrationStatus:"modeled_uncalibrated",
        validFrom:at,validTo:new Date(Date.parse(at)+3*HOUR_MS).toISOString(),
        sourceResolutionHours:3, modeledNearshoreHeightFt:5, breakingSurfHeightFt:null,
        periodSec:14.28571,directionDeg:299.861
      }
    }));
    const r = await run("obsf-north");
    const replay = Date.parse(r.structuredContent.replayBefore);
    expect(replay % HOUR_MS).toBe(0);
    expect(replay).toBeGreaterThanOrEqual(now.getTime() - HOUR_MS);
    expect(replay).toBeLessThanOrEqual(Date.now());
    expect(r.structuredContent).toMatchObject({
      point: {id:"SF043",rawSignificantHeightFt:5.01595,peakPeriodSec:14.28571,fromDeg:299.861},
      archive: {matchingDates:665, yearsWithMatches:25, roundedInputs:{heightCm:153,peakPeriodSec:14.3,fromDeg:300}}
    });
    const points=r.structuredContent.points;
    expect(points).toHaveLength(16);
    expect(points).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "SF070", breaks: [{ spotId: "fort-point", proxy: false }] }),
      expect.objectContaining({ id: "SM391", breaks: [{ spotId: "rockaway", proxy: true }] }),
      expect.objectContaining({ id: "SM406", breaks: [{ spotId: "sharp-park", proxy: false }] }),
      expect.objectContaining({ id: "SM290", breaks: [{ spotId: "princeton-jetty", proxy: true }] }),
      expect.objectContaining({ id: "SM305", breaks: [{ spotId: "mavericks", proxy: false }] })
    ]));
    expect(points.find((p:{id:string})=>p.id==="SF015")).toMatchObject({count:665,stats:{higher:665,lower:0}});
    expect(points.find((p:{id:string})=>p.id==="SC149").breaks).toHaveLength(2);
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
  });

  it.each([false, true])("fits all 24 populated samples and keeps readable fallback text, seasonal data %s", async (withSeasonal) => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const slots = coastDay(date).hours.slice(-15, -9);
    const energy = { kj: 1200.91125, periodSec: 11.6452 };
    const seasonal = { month: Number(date.slice(5, 7)), samples: 4200, percentile: 94 };
    const spotIds = ["obsf-north", "montara", "poplar-beach", "pescadero"];
    for (const spotId of spotIds) {
      const point = NORCAL_SPOTS.find(s => s.id === spotId)!.sourceMap.cdipMop.modelPoint!;
      await publishAt(now, slots, spotId, (validFrom) => {
        const validTo = new Date(Date.parse(validFrom) + HOUR_MS).toISOString();
        const sourceRun = `2026-12-23T08:00:00.000Z-${spotId}-batch-v1-e7a32bf7-21e5-40cf-a67b-a7d489fbb59e`;
        const swell = { heightFt: 2, periodSec: 13, directionDeg: 0 };
        return {
          sourceFreshness: (["forecast_wave_nearshore", "wind", "tide", "observed_wave"] as const)
            .map((capability) => ({
              capability,
              sourceId: capability === "forecast_wave_nearshore" ? "cdip:mop-forecast" : `fixture:${capability}`,
              sourceRunId: `${capability}-${sourceRun}`,
              updatedAt: now.toISOString(),
              freshnessMinutes: 0,
              status: "fresh",
              expectedCadenceMinutes: 60,
              graceMinutes: 60
            })),
          waveProvenance: {
            sourceId: "cdip:mop-forecast",
            provider: "CDIP",
            sourceUrl: "https://thredds.cdip.ucsd.edu/thredds/ncss/cdip/model/MOP_alongshore/SF043_forecast.nc?var=waveHs,waveTp,waveDp&latitude=37.75&longitude=-122.53&accept=csv&time_start=2026-12-23T08%3A00%3A00.000Z&time_end=2026-12-28T08%3A00%3A00.000Z",
            sourceUpdatedAt: now.toISOString(),
            rawSignificantHeightFt: 3.1 + slots.indexOf(validFrom) / 10,
            breakingHeightScale: 1,
            modeledNearshoreSignificantHeightFt: 3.1,
            modelCycleAt: null,
            exposureScale: 1,
            shoalingFactor: 1.25,
            totalHeightFactor: 0.9,
            breakerIndex: 0.78,
            breakingDepthM: 2.4,
            incidenceAngleDeg: 35,
            experimentalBreakingHeightFt: 4.8,
            transformMethod: "linear-energy-flux-snell-depth-limited",
            transformVersion: "bulk-hs-linear-shoaling-v1",
            sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
            estimatedBreakingHeightFt: null,
            heightSemantics: "modeled_significant_wave_height_not_breaking_face_height",
            derivation: "cdip_mop_point_hs",
            modelPointId: point.id,
            modelPointWaterDepthM: point.waterDepthM,
            modelPointShoreNormalDeg: 274,
            pointRelationship: "direct_nearshore_point"
          },
          waveState: {
            pointPower: {
              modelPointId: point.id, kwPerM: 103.125, longPeriodPct: 67.432,
              ...(withSeasonal && {
                energy, seasonal: { ...seasonal, part: validFrom < slots[3]! ? "morning" : "afternoon" }
              })
            },
            semantics: "direct_nearshore",
            calibrationStatus: "modeled_uncalibrated",
            validFrom, validTo, sourceResolutionHours: 1,
            modeledNearshoreHeightFt: 3.1, breakingSurfHeightFt: null,
            periodSec: 13, directionDeg: 0
          },
          regionalSwell: {
            primary: swell,
            secondary: { ...swell, heightFt: 1.2, directionDeg: 300 },
            sourceUpdatedAt: now.toISOString(),
            sourceUrl: "https://api.weather.gov/gridpoints/MTR/81,106",
            validFrom, validTo, freshness: "fresh", freshnessMinutes: 0
          },
          resolution: {
            wave: { validFrom, validTo, sourceIntervalMinutes: 60, displayIntervalMinutes: 60, method: "exact" },
            wind: { validFrom, validTo, sourceIntervalMinutes: 60, displayIntervalMinutes: 60, method: "exact" },
            tide: { validFrom, validTo, sourceIntervalMinutes: 60, displayIntervalMinutes: 60, method: "exact" }
          }
        };
      });
    }
    await addNotices(spotIds, 2, slots[0]!, now);
    const { result } = await rpcMessage(await rpc("tools/call", {
      name: "compare_spots",
      arguments: { spotIds, at: slots[0], hours: slots.length }
    }));
    expect(result.isError).toBeUndefined();
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(96 * 1024);
    expect(result.content[0].text).toContain("See structuredContent");
    expect(result.content[0].text).toContain("6/6 samples");
    const textOnly = JSON.parse(result.content[0].text.split("\n").at(-1));
    if (withSeasonal) {
      const { sampleColumns } = textOnly;
      expect(sampleColumns).toContain("powerSeasonal");
      for (const spot of textOnly.spots) for (const row of spot.samples) {
        expect(row.sample).toHaveLength(sampleColumns.length);
        row.sample = Object.fromEntries(sampleColumns.map((key: string, i: number) => [key, row.sample[i]]));
      }
      const brief = await rpcMessage(await rpc("tools/call", {
        name: "compare_spots", arguments: { spotIds, at: slots[0], hours: slots.length, format: "brief" }
      }));
      expect(textOnly.spots).toEqual(brief.result.structuredContent.spots);
    } else {
      expect(textOnly.sampleColumns).toBeUndefined();
    }
    expect(textOnly.spots.map((s: { link: string }) => s.link)).toEqual(
      result.structuredContent.spots.map((s: { link: string }) => s.link)
    );
    expect(textOnly.spots[3].samples[5].sample.windSpeedKt).toBe(7);
    expect(textOnly.spots[3].hazards).toHaveLength(2);
    expect(textOnly.spots[0].samples[0].sample.relativeWind).toBe("Calm");
    expect(textOnly.spots[0].samples[0].sample.validFrom).toBe(slots[0]);
    expect(textOnly.spots[0].samples[0].sample.waveBasis).toBe("direct_nearshore");
    const first = textOnly.spots[0].samples[0].sample;
    expect(first).toMatchObject({ powerKwPerM: 103.125, power12sPct: 67.432 });
    if (withSeasonal) expect(first).toMatchObject({
      powerPointId: "SF043", powerEnergy: energy, powerSeasonal: { ...seasonal, part: "morning" },
    });
    else expect(first).not.toHaveProperty("powerSeasonal");
    expect(JSON.stringify(textOnly)).not.toContain(PROVIDER_TEXT);
    const { evidence, spots } = result.structuredContent;
    expect(spots).toHaveLength(4);
    expect(evidence.sourceFreshness).toHaveLength(16);
    const { result: minimal } = await rpcMessage(await rpc("tools/call", {
      name: "compare_spots",
      arguments: { spotIds, at: slots[0], hours: slots.length, verbosity: "minimal" }
    }));
    expect(minimal.isError).toBeUndefined();
    expect(minimal.structuredContent.evidence).toEqual(evidence);
    expect(minimal.structuredContent.spots).toHaveLength(4);
    expect(minimal.structuredContent.spots[0].samples[0].sample.waveState.pointPower).toMatchObject({
      kwPerM: 103.13, longPeriodPct: 67.43,
      ...(withSeasonal && { energy: { kj: 1200.91, periodSec: 11.65 }, seasonal: { ...seasonal, part: "morning" } })
    });
    for (const spot of spots) {
      const compact = minimal.structuredContent.spots.find((s: { spotId: string }) => s.spotId === spot.spotId);
      expect(spot.samples).toHaveLength(6);
      for (const [index, { forecastAt, sample }] of spot.samples.entries()) {
        expect(compact.samples[index].sample).toMatchObject({
          waveProvenanceRef: sample.waveProvenanceRef,
          sourceFreshnessRefs: sample.sourceFreshnessRefs
        });
        expect(sample.waveState.validFrom).toBe(forecastAt);
        if (withSeasonal) expect(sample.waveState.pointPower).toMatchObject({
          energy, seasonal: { ...seasonal, part: index < 3 ? "morning" : "afternoon" }
        });
        expect(sample.resolution.wave.validFrom).toBe(forecastAt);
        expect(sample.regionalSwell.secondary.heightFt).toBe(1.2);
        expect(evidence.waveProvenance[sample.waveProvenanceRef]).toMatchObject({
          modelPointId: sample.waveState.pointPower.modelPointId,
          modelCycleAt: null,
          rawSignificantHeightFt: 3.1 + index / 10,
          sourceUpdatedAt: now.toISOString()
        });
        expect(sample.sourceFreshnessRefs).toHaveLength(4);
        expect(evidence.sourceFreshness[sample.sourceFreshnessRefs[0]]).toMatchObject({
          capability: "forecast_wave_nearshore", updatedAt: now.toISOString()
        });
      }
    }
  });

  it("finds full eligible daylight runs and keeps gaps, notices and missing spots visible",async()=>{
    const now=new Date();
    const date=localDateForTime(new Date(now.getTime()+36*HOUR_MS).toISOString(),"America/Los_Angeles");
    const slots=coastDay(date).hours.slice(9,15);
    const {generationId}=await publishAt(now,slots,"linda-mar",(at)=>({
      waveHeightFt:at===slots[2]?5:4.999,windDirectionDeg:90,windSpeedKt:at===slots[5]?0:6,
      windGustKt:at===slots[4]?null:at===slots[1]?19:18,
      surfaceCondition:"clean",
      waveState: {
        semantics:"direct_nearshore",calibrationStatus:"modeled_uncalibrated",
        validFrom:at<slots[3]!?slots[0]!:slots[3]!,
        validTo:at<slots[3]!?slots[3]!:new Date(Date.parse(slots[3]!)+3*HOUR_MS).toISOString(),
        sourceResolutionHours:3,modeledNearshoreHeightFt:4.999,breakingSurfHeightFt:null,periodSec:13,directionDeg:280
      },
      sourceFreshness:(["forecast_wave_nearshore","wind"] as const).map(capability=>({
        capability,sourceId:"fixture:"+capability,sourceRunId:"unit",updatedAt:now.toISOString(),
        freshnessMinutes:0,status:"fresh",expectedCadenceMinutes:60,graceMinutes:60
      }))
    }));
    await publishIndependentAlerts(now,slots[1]!,slots[2]!);
    const args={date,spotIds:["linda-mar","cowells"],waveAtLeastFt:2,waveBelowFt:5,direction:"offshore"};
    const run=async (values:object)=>rpcMessage(await rpc("tools/call",{name:"find_windows",arguments:values}));
    const {result}=await run(args);
    expect(result.isError).not.toBe(true);
    const [linda,other]=result.structuredContent.spots;
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(linda).toMatchObject({
      spotId:"linda-mar",generationId,coverage:"partial",checkedHours:6,
      longestMatchHours:2,
      excludedHours:{atOrAboveLimit:1,belowMinimum:0,windSpeed:0,windDirection:1,surface:0},
      windows:[
        {startAt:slots[0],endAt:slots[2],hours:2,waveSamples:1,waveHeightFt:{min:4.999,max:4.999},relativeWind:["Offshore"]},
        {startAt:slots[3],endAt:slots[5],hours:2,waveSamples:1}
      ]
    });
    expect(linda.windows.map((w:{gust:unknown})=>w.gust)).toEqual([
      {maxKt:19,reportedHours:2}, {maxKt:18,reportedHours:1}
    ]);
    const capped = await run({...args, gustBelowKt:19});
    expect(capped.result.structuredContent.spots[0]).toMatchObject({
      windows:[], longestMatchHours:1, excludedHours:{gust:1, gustUnavailable:1}
    });
    const broader = await run({...args, gustBelowKt:20});
    expect(broader.result.structuredContent.spots[0].windows).toHaveLength(1);
    expect(linda.alertCheck.status).toBe("failed");
    expect(linda.windows.map((w:{hazardIndexes:number[]})=>w.hazardIndexes.length)).toEqual([2,2]);
    for(const w of linda.windows)for(const i of w.hazardIndexes){
      const h=linda.hazards[i];
      expect(h.startsAt===null || h.startsAt<w.endAt).toBe(true);
      expect(h.endsAt===null || h.endsAt>w.startAt).toBe(true);
    }
    expect(other).toMatchObject({spotId:"cowells",coverage:"unavailable",windows:[],excludedHours:null,longestMatchHours:null});
    expect(linda.unusableHours.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(PROVIDER_TEXT);
    expect((await run({...args,minimumHours:3})).result.structuredContent.spots[0]).toMatchObject({
      windows:[],longestMatchHours:2,excludedHours:{atOrAboveLimit:1,windDirection:1}
    });
    const allBreaks = await run({ ...args, spotIds: undefined });
    const full = allBreaks.result.structuredContent.spots;
    expect(full.map((s: {spotId: string}) => s.spotId)).toEqual(NORCAL_SPOTS.map((s) => s.id));
    expect(full.find((s: {spotId: string}) => s.spotId === "linda-mar").windows).toEqual(linda.windows);
    expect(new TextEncoder().encode(JSON.stringify(allBreaks.result)).length).toBeLessThanOrEqual(96 * 1024);
    for(const change of [{spotIds:[]},{spotIds:["unknown"]},{waveBelowFt:2},{date:"2001-01-01"},{spotIds:["cowells","cowells"]},{minimumHours:1.5},{direction:"south"},{limit:100}]){
      const reply=await run({...args,...change});
      expect(Boolean(reply.error||reply.result?.isError)).toBe(true);
    }
  });

  it("keeps days 6 and 7 tentative and distinguishes a usable window from field gaps and older coverage", async () => {
    const now = new Date();
    const today = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const fifth = localDatePlusDays(today, 4);
    const sixth = localDatePlusDays(today, 5);
    const seventh = localDatePlusDays(today, 6);
    const eighth = localDatePlusDays(today, 7);
    const tool = async (name: string, args: object) =>
      (await rpcMessage(await rpc("tools/call", { name, arguments: args }))).result;
    expect((await tool("list_spots", {})).structuredContent.spotDates).toEqual({
      from: today, tentativeFrom: sixth, through: seventh, timezone: "America/Los_Angeles",
    });
    const spotIds = ["obsf-south", "obsf-central"];
    const [spotId, older] = spotIds;
    const oldAt = coastDay(fifth).hours[10]!;
    await publishAt(now, [oldAt], older);
    const last = await tool("get_spot_forecast", { spotId: older, at: oldAt });
    expect(last.structuredContent.tentative).toBeUndefined();
    expect(last.structuredContent.spots[0].status).toBe("available");
    const sixthDay = await tool("get_spot_forecast", { spotId: older, at: coastDay(sixth).hours[10] });
    expect(sixthDay.structuredContent).toMatchObject({
      tentative: true, spots: [{ status: "missing", samples: [{ sample: null }] }],
    });
    const slots = coastDay(seventh).hours.slice(10, 14);
    const at = slots[0]!;
    await publishAt(now, slots.slice(0, 3), spotId, (time) => ({
      waveHeightFt: time === slots[2] ? null : 3.1,
      windSpeedKt: time === slots[2] ? null : 6,
      windDirectionDeg: time === slots[2] ? null : 90,
      surfaceCondition: time === slots[2] ? "unknown" : "clean",
      tideFt: 1.5,
      sourceFreshness: (["forecast_wave_nearshore", "wind", "tide"] as const).map((capability) => ({
        capability, sourceId: "test", sourceRunId: "test", updatedAt: now.toISOString(),
        freshnessMinutes: 0, status: "fresh", expectedCadenceMinutes: 60, graceMinutes: 60,
      })),
    }));
    for (const verbosity of ["standard", "minimal"]) {
      const reply = await tool("compare_spots", { spotIds, at, hours: 4, format: "brief", verbosity });
      expect(reply.structuredContent).toMatchObject({
        date: seventh, tentative: true, caveat: expect.stringMatching(/tentative/),
        spots: [
          { spotId, freshHours: { waveHeight: 2, wind: 2, tide: 3 }, samples: [
            { sample: { waveHeightFt: 3.1 } }, { sample: { windSpeedKt: 6 } },
            { sample: { waveHeightFt: null, windSpeedKt: null, tideFt: 1.5 } }, { sample: null },
          ] },
          { spotId: older, status: "missing", freshHours: { waveHeight: 0, wind: 0, tide: 0 } },
        ],
      });
      expect(reply.content[0].text).toMatch(/tentative/i);
      const scan = await tool("find_windows", { spotIds, date: seventh, verbosity });
      expect(scan.structuredContent).toMatchObject({
        tentative: true, spots: [
          { coverage: "partial", checkedHours: 2, windows: [{ startAt: at, endAt: slots[2] }] },
          { coverage: "unavailable", windows: [] },
        ],
      });
      expect(new URL(scan.structuredContent.spots[0].windows[0].link).searchParams.get("at")).toBe(at);
    }
    const edge = coastDay(seventh).hours.at(-1);
    expect((await tool("similar_mornings", { spotId: "bolinas", at: edge })).structuredContent.code).toBe("no_point_match");
    expect((await tool("get_spot_forecast", { spotId, at: edge, hours: 2 })).structuredContent.code)
      .toBe("crosses_pacific_midnight");
    expect((await tool("get_spot_forecast", { spotId, at: coastDay(eighth).startAt })).structuredContent.code)
      .toBe("outside_forecast_dates");
    expect((await tool("find_windows", { date: eighth })).structuredContent.code).toBe("outside_forecast_dates");
  });

  it("asks a text-only client to split a busy day instead of silently dropping notices", async () => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const ids = NORCAL_SPOTS.map((s) => s.id);
    for (const spot of NORCAL_SPOTS) {
      await env.DB.prepare(
        `insert or ignore into spots (id, name, region, lat, lon, timezone, config_json)
         values (?, ?, 'norcal', ?, ?, ?, '{}')`
      ).bind(spot.id, spot.name, spot.lat, spot.lon, spot.timezone).run();
    }
    await addNotices(ids, 26, coastDay(date).hours[0]!, now);
    const read = async (spotIds?: string[], verbosity?: "minimal") =>
      (await rpcMessage(await rpc("tools/call",{name:"find_windows",arguments:{date,spotIds,verbosity}}))).result;
    const full = await read();
    expect(full.isError).toBe(true);
    expect(full.structuredContent.code).toBe("forecast_result_too_large");
    const smaller = await read(["obsf-north"]);
    expect(smaller.isError).toBeUndefined();
    expect(JSON.parse(smaller.content[0].text).spots[0].hazards).toHaveLength(26);
    const minimal = await read(undefined, "minimal");
    expect(minimal.isError).toBeUndefined();
    expect(minimal.structuredContent.spots).toHaveLength(ids.length);
    for (const spot of minimal.structuredContent.spots) {
      const notices = spot.hazardIndexes.map((i: number) => minimal.structuredContent.hazards[i]);
      expect(notices.filter((h: { kind: string }) => h.kind === "high_surf_warning")).toHaveLength(26);
    }
  });

  it("refuses invalid selections and non-public tools", async () => {
    const at = coastDay(localDateForTime(new Date().toISOString(), "America/Los_Angeles")).hours[9]!;
    for (const args of [
      { spotIds: ["linda-mar", "linda-mar"], at },
      { spotIds: ["linda-mar", "unregistered-spot"], at },
      { spotIds: ["linda-mar", "bolinas"], at, hours: 48 },
      { spotIds: ["linda-mar", "bolinas"], at, format: "other" },
      { spotIds: ["linda-mar", "bolinas"], at, sql: "select 1" }
    ]) {
      const refused = await rpcMessage(await rpc("tools/call", { name: "compare_spots", arguments: args }));
      expect(Boolean(refused.error || refused.result?.isError)).toBe(true);
    }
    const dateRefusal = await rpcMessage(await rpc("tools/call", {
      name: "get_spot_forecast",
      arguments: { spotId: "linda-mar", at: "2000-01-01T19:00:00Z", hours: 2 }
    }));
    expect(dateRefusal.result).toMatchObject({
      isError: true,
      structuredContent: { code: "outside_forecast_dates" }
    });
    const nonPublic = await rpcMessage(await rpc("tools/call", { name: "trigger_ingestion", arguments: {} }));
    expect(Boolean(nonPublic.error || nonPublic.result?.isError)).toBe(true);
  });

  it("bounds origins, batches, chunked bodies and repeat requests", async () => {
    const denied = await rpc("tools/list", undefined, { Origin: "https://outside.example" });
    expect(denied.status).toBe(403);
    expect(denied.headers.has("Access-Control-Allow-Origin")).toBe(false);
    const post = (body: BodyInit) => SELF.fetch(`${ORIGIN}/api/mcp`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", Accept: MCP_ACCEPT }
    });
    expect((await post("[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}]")).status).toBe(400);
    expect((await post(new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(" ".repeat(9 * 1024)));
        controller.enqueue(encoder.encode(" ".repeat(9 * 1024)));
        controller.close();
      }
    }))).status).toBe(413);
    const responses = await Promise.all(Array.from({ length: 61 }, () =>
      rpc("tools/list", undefined, {
        "CF-Connecting-IP": "192.0.2.252",
        "Content-Type": "text/plain"
      })
    ));
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
    expect(statuses.filter((status) => status === 415)).toHaveLength(60);
    const { headers } = responses.find((r) => r.status === 429)!;
    expect(headers.get("RateLimit-Limit")).toBe("60");
    expect(headers.get("RateLimit-Remaining")).toBe("0");
    expect(headers.get("RateLimit-Reset")).toBe(headers.get("Retry-After"));
    expect(Number(headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(headers.get("Retry-After"))).toBeLessThanOrEqual(60);
  });
});
