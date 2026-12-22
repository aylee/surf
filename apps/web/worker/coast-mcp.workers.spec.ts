/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { CoastResponseSchema, type ForecastResponse, type ScoredForecastWindow } from "@surf/contracts";
import { buildFixtureForecast } from "@surf/forecast-core/test-support";
import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { coastDay } from "./coast-read";
import { persistForecastMaterialization } from "./forecast-read-model";
import { localDateForTime, solarPhasesForDates } from "./time";

const ORIGIN = "https://surf.example.com";
const PROVIDER_TEXT = "Test provider prose that must stay in the forecast UI.";
const HOUR_MS = 60 * 60 * 1000;
const NWS_SOURCE = "nws:point-forecast-alerts";
const MCP_ACCEPT = "application/json, text/event-stream";

async function publishAt(
  now: Date,
  slots: string[],
  spotId = "linda-mar",
  evidence?: (forecastAt: string) => Partial<ScoredForecastWindow>
) {
  const fixture = buildFixtureForecast(spotId, now);
  const { name, lat, lon, timezone } = fixture.spot;
  await env.DB.prepare(
    `insert or ignore into spots (id, name, region, lat, lon, timezone, config_json)
     values (?, ?, 'norcal', ?, ?, ?, '{}')`
  ).bind(spotId, name, lat, lon, timezone).run();
  const hourly: ForecastResponse = {
    ...fixture,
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
  it("projects only the selected Pacific fall-back day, preserving both 1am slots and distinct gaps", async () => {
    const date = "2026-11-01";
    const { startAt, endAt, hours } = coastDay(date);
    const now = new Date(startAt);
    await publishAt(now, [hours[1]!, hours[2]!, endAt]);
    const coast = await getCoast(date);
    expect(coast).toMatchObject({ date, startAt: "2026-11-01T07:00:00.000Z", endAt: "2026-11-02T08:00:00.000Z" });
    const lindaMar = coast.spots.find(({ spotId }) => spotId === "linda-mar")!;
    expect(lindaMar.status).toBe("available");
    expect(lindaMar.windows.map(({ forecastAt }) => forecastAt)).toEqual([
      "2026-11-01T08:00:00.000Z", "2026-11-01T09:00:00.000Z"
    ]);
    expect(lindaMar.windows[0]).toMatchObject({
      windSpeedKt: 0,
      sourceStatus: { wind: "stale", wave: "unknown", tide: "unknown" },
      regionalSwell: { primary: { directionDeg: 0 }, secondary: null, freshness: "late" }
    });
    expect(lindaMar.missingForecastAts).toHaveLength(23);
    expect(coast.spots.find(({ spotId }) => spotId === "bolinas")).toMatchObject({
      status: "missing",
      windows: [],
      missingForecastAts: hours
    });
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=2026-02-30`)).status).toBe(400);
    expect((await SELF.fetch(`${ORIGIN}/api/coast?date=${date}&date=${date}`)).status).toBe(400);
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
    const discovery = await rpcMessage(await rpc("tools/list"));
    expect(discovery.result.tools.map(({ name }: { name: string }) => name).sort()).toEqual([
      "compare_spots", "get_spot_forecast", "list_spots"
    ]);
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

  it("fits all 24 populated samples in the full MCP result and keeps readable fallback text", async () => {
    const now = new Date();
    const date = localDateForTime(now.toISOString(), "America/Los_Angeles");
    const slots = coastDay(date).hours.slice(9, 15);
    const spotIds = ["obsf-north", "montara", "poplar-beach", "pescadero"];
    for (const spotId of spotIds) {
      await publishAt(now, slots, spotId, (validFrom) => {
        const validTo = new Date(Date.parse(validFrom) + HOUR_MS).toISOString();
        const sourceRun = `2026-12-23T08:00:00.000Z-${spotId}-batch-v1-e7a32bf7-21e5-40cf-a67b-a7d489fbb59e`;
        const swell = { heightFt: 2, periodSec: 13, directionDeg: 0 };
        return {
          sourceFreshness: (["forecast_wave_nearshore", "wind", "tide", "observed_wave"] as const)
            .map((capability) => ({
              capability,
              sourceId: `fixture:${capability}`,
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
            modelPointId: "SF043",
            modelPointWaterDepthM: 10,
            modelPointShoreNormalDeg: 274,
            pointRelationship: "direct_nearshore_point"
          },
          waveState: {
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
    const { result } = await rpcMessage(await rpc("tools/call", {
      name: "compare_spots",
      arguments: { spotIds, at: slots[0], hours: slots.length }
    }));
    expect(result.isError).toBeUndefined();
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(96 * 1024);
    expect(result.content[0].text).toContain("See structuredContent");
    expect(result.content[0].text).toContain("6/6 samples");
    const { evidence, spots } = result.structuredContent;
    expect(spots).toHaveLength(4);
    expect(evidence.sourceFreshness).toHaveLength(16);
    for (const spot of spots) {
      expect(spot.samples).toHaveLength(6);
      for (const [index, { forecastAt, sample }] of spot.samples.entries()) {
        expect(sample.waveState.validFrom).toBe(forecastAt);
        expect(sample.resolution.wave.validFrom).toBe(forecastAt);
        expect(sample.regionalSwell.secondary.heightFt).toBe(1.2);
        expect(evidence.waveProvenance[sample.waveProvenanceRef]).toMatchObject({
          modelPointId: "SF043",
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

  it("refuses invalid selections and non-public tools", async () => {
    const at = coastDay(localDateForTime(new Date().toISOString(), "America/Los_Angeles")).hours[9]!;
    for (const args of [
      { spotIds: ["linda-mar", "linda-mar"], at },
      { spotIds: ["linda-mar", "unregistered-spot"], at },
      { spotIds: ["linda-mar", "bolinas"], at, hours: 48 },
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
    const statuses = await Promise.all(Array.from({ length: 61 }, () =>
      rpc("tools/list", undefined, {
        "CF-Connecting-IP": "192.0.2.252",
        "Content-Type": "text/plain"
      }).then((response) => response.status)
    ));
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
    expect(statuses.filter((status) => status === 415)).toHaveLength(60);
  });
});
