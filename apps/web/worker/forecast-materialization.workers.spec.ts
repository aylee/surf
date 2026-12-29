/// <reference types="@cloudflare/vitest-pool-workers/types" />

import type { ForecastResponse } from "@surf/contracts";
import { ageForecastResponse } from "@surf/contracts";
import { getSpotProfile } from "@surf/forecast-core";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_FORECAST_READ_MODEL_BYTES,
  materializeForecastReadModelForSpot
} from "./forecast-read-model";
import { fetchNwsContextForSpots } from "./adapters/nws";
import { fetchNwsGridWaveForSpots } from "./adapters/nws-grid-wave";
import { buildForecastResponse } from "./forecast";
import { persistCdipMopForecasts, persistNwsRows, persistWaveForecasts } from "./ingest/normalized-data";
import { recordSourceRun } from "./ingest/source-runs";
import type { Env } from "./index";
import {
  forecastDisplayHorizonEnd,
  stableHourlyForecastTimes,
  stableThreeHourForecastTimes
} from "./time";

type QueryMeasurement = {
  sql: string;
  bindings: unknown[];
  rowsRead: number;
  rowsReturned: number;
};

function rowsRead(result: D1Result<unknown>): number {
  return Number((result.meta as { rows_read?: number } | undefined)?.rows_read ?? 0);
}

function measuredDatabase(database: D1Database): {
  db: D1Database;
  measurements: QueryMeasurement[];
} {
  const measurements: QueryMeasurement[] = [];
  const statements = new WeakMap<
    object,
    { statement: D1PreparedStatement; sql: string; bindings: unknown[] }
  >();
  const record = (
    sql: string,
    bindings: unknown[],
    result: D1Result<unknown>
  ): void => {
    measurements.push({
      sql,
      bindings,
      rowsRead: rowsRead(result),
      rowsReturned: Array.isArray(result.results) ? result.results.length : 0
    });
  };
  const wrap = (
    statement: D1PreparedStatement,
    sql: string,
    bindings: unknown[] = []
  ): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrap(target.bind(...values), sql, values);
        }
        if (property === "all") {
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(target.all, target, args) as D1Result<unknown>;
            record(sql, bindings, result);
            return result;
          };
        }
        if (property === "run") {
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(target.run, target, args) as D1Result<unknown>;
            record(sql, bindings, result);
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    statements.set(proxy, { statement, sql, bindings });
    return proxy;
  };
  const db = new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => wrap(target.prepare(sql), sql);
      }
      if (property === "batch") {
        return async (prepared: D1PreparedStatement[]) => {
          const unwrapped = prepared.map((statement) =>
            statements.get(statement as object) ?? {
              statement,
              sql: "<untracked D1 statement>",
              bindings: []
            }
          );
          const results = await target.batch(
            unwrapped.map(({ statement }) => statement)
          );
          results.forEach((result, index) => {
            const query = unwrapped[index]!;
            record(query.sql, query.bindings, result as D1Result<unknown>);
          });
          return results;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  return { db, measurements };
}

const GENERATED_AT = new Date("2026-08-10T08:00:00.000Z");
const CDIP_SOURCE_ID = "cdip:mop-forecast";
const NWS_SOURCE_ID = "nws:mtr-grid-wave";
const CDIP_UPDATE = "2026-08-10T04:00:00.000Z";
const CDIP_PAYLOAD = JSON.stringify({
  sourceUrl: "https://thredds.cdip.ucsd.edu/test",
  sourceUpdatedAt: CDIP_UPDATE,
  modelCycleAt: "2026-08-10T04:00:00.000Z",
  significantHeightM: 1,
  nearshoreHeightM: 1,
  exposureAdjustedPointHeightM: 1,
  nearshoreHeightScale: 1,
  modelPointId: "D0941",
  modelPointWaterDepthM: 10,
  modelPointShoreNormalDeg: 225,
  pointRelationship: "direct_nearshore_point"
});
const NWS_PAYLOAD = JSON.stringify({
  sourceUrl: "https://api.weather.gov/gridpoints/MTR/test",
  breakingHeightScale: 1,
  significantHeightM: 2,
  estimatedBreakingHeightM: 2,
  primarySwellHeightM: 2,
  primarySwellPeriodS: 10,
  primarySwellDirectionDeg: 280
});

async function seedReferences(): Promise<void> {
  await env.DB.prepare(
    `insert or ignore into spots (
       id, name, region, lat, lon, timezone, shore_normal_deg, config_json, active
     ) values ('stinson', 'Stinson', 'norcal', 37.900, -122.645,
       'America/Los_Angeles', 225, '{}', 1)`
  ).run();
  await env.DB.prepare(
    `insert or ignore into sources (
       id, name, type, provider, format, parser_runtime, attribution,
       refresh_minutes, active
     ) values (?, ?, 'test', 'test', 'json', 'typescript', 'test', 60, 1),
              (?, ?, 'test', 'test', 'json', 'typescript', 'test', 60, 1),
              ('nws:point-forecast-alerts', 'NWS point', 'test', 'test', 'json', 'typescript', 'test', 60, 1)`
  ).bind(CDIP_SOURCE_ID, CDIP_SOURCE_ID, NWS_SOURCE_ID, NWS_SOURCE_ID).run();
}

async function clearSpot(spotId: "stinson" | "bolinas"): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from forecast_fact_bundles where spot_id = ?").bind(spotId),
    env.DB.prepare("delete from forecast_read_models where spot_id = ?").bind(spotId),
    env.DB.prepare("delete from wave_forecasts where spot_id = ?").bind(spotId),
    env.DB.prepare("delete from wind_forecasts where spot_id = ?").bind(spotId)
  ]);
}

async function seedRetainedCycles(): Promise<{
  waveHorizonStart: string;
  waveHorizonEnd: string;
  retainedRows: number;
}> {
  const times = stableHourlyForecastTimes(GENERATED_AT, 168, "America/Los_Angeles");
  const waveHorizonStart = new Date(Date.parse(times[0]!) - 3 * 60 * 60_000).toISOString();
  const waveHorizonEnd = new Date(Date.parse(times.at(-1)!) + 90 * 60_000).toISOString();
  const cycleCount = 160;
  const slotCount = 57;
  const cycleStart = new Date(
    Date.parse(waveHorizonStart) - (cycleCount - 1) * 60 * 60_000
  ).toISOString();
  await env.DB.prepare(
    `with recursive
       cycles(value) as (
         values(0) union all select value + 1 from cycles where value < ?
       ),
       slots(value) as (
         values(0) union all select value + 1 from slots where value < ?
       ),
       providers(source_id, payload_json) as (values (?, ?), (?, ?))
     insert into wave_forecasts (
       spot_id, source_id, source_run_id, model_cycle_at, forecast_at, lead_hour,
       offshore_height_m, nearshore_height_m, significant_height_m, peak_period_s,
       mean_period_s, primary_direction_deg, wind_wave_height_m, wind_wave_period_s,
       wind_wave_direction_deg, swell_height_m, swell_period_s, swell_direction_deg,
       payload_json, created_at
     )
     select
       'stinson', providers.source_id, null,
       strftime('%Y-%m-%dT%H:%M:%fZ', datetime(?, '+' || cycles.value || ' hours')),
       strftime('%Y-%m-%dT%H:%M:%fZ', datetime(?, '+' || (slots.value * 3) || ' hours')),
       slots.value * 3,
       null,
       case
         when providers.source_id = ? and cycles.value = ? and slots.value in (1, 56) then null
         when providers.source_id = ? then 1.0
         else 2.0
       end,
       case when providers.source_id = ? then 1.0 else 2.0 end,
       10, null, 280, null, null, null,
       case when providers.source_id = ? then null else 2.0 end,
       case when providers.source_id = ? then null else 10 end,
       case when providers.source_id = ? then null else 280 end,
       providers.payload_json,
       strftime('%Y-%m-%dT%H:%M:%fZ', datetime(?, '+' || cycles.value || ' seconds'))
     from cycles cross join slots cross join providers`
  ).bind(
    cycleCount - 1,
    slotCount - 1,
    CDIP_SOURCE_ID,
    CDIP_PAYLOAD,
    NWS_SOURCE_ID,
    NWS_PAYLOAD,
    cycleStart,
    waveHorizonStart,
    CDIP_SOURCE_ID,
    cycleCount - 1,
    CDIP_SOURCE_ID,
    CDIP_SOURCE_ID,
    CDIP_SOURCE_ID,
    CDIP_SOURCE_ID,
    CDIP_SOURCE_ID,
    // Simulate one batch of retained series ingested after the shared file update.
    // The earliest series starts days before the file was published.
    CDIP_UPDATE
  ).run();
  return {
    waveHorizonStart,
    waveHorizonEnd,
    retainedRows: cycleCount * slotCount * 2
  };
}

async function readModels(spotId: string): Promise<Map<string, ForecastResponse>> {
  const result = await env.DB.prepare(
    `select interval, forecast_json
     from forecast_read_models
     where spot_id = ?`
  ).bind(spotId).all<{ interval: string; forecast_json: string }>();
  return new Map(
    (result.results ?? []).map(({ interval, forecast_json }) => [
      interval,
      JSON.parse(forecast_json) as ForecastResponse
    ])
  );
}

async function seedDstFallbackRows(now: Date): Promise<void> {
  const hourlyTimes = stableHourlyForecastTimes(now, 168, "America/Los_Angeles");
  const anchors = stableThreeHourForecastTimes(now, 168, "America/Los_Angeles");
  const recentCycleAt = new Date(Date.parse(hourlyTimes[0]!) - 3 * 60 * 60_000).toISOString();
  const olderCycleAt = new Date(Date.parse(recentCycleAt) - 60 * 60_000).toISOString();
  const rows = [olderCycleAt, recentCycleAt].flatMap((modelCycleAt) =>
    anchors.map((forecastAt, index) => ({
      modelCycleAt,
      forecastAt,
      nearshoreHeightM:
        modelCycleAt === recentCycleAt && (index === 0 || index === anchors.length - 1)
          ? null
          : modelCycleAt === recentCycleAt
            ? 3
            : 2,
      createdAt: modelCycleAt
    }))
  );
  await env.DB.prepare(
    `insert into wave_forecasts (
       spot_id, source_id, model_cycle_at, forecast_at, lead_hour,
       nearshore_height_m, significant_height_m, peak_period_s,
       primary_direction_deg, swell_height_m, swell_period_s,
       swell_direction_deg, payload_json, created_at
     )
     select
       'stinson', ?,
       json_extract(item.value, '$.modelCycleAt'),
       json_extract(item.value, '$.forecastAt'),
       0,
       json_extract(item.value, '$.nearshoreHeightM'),
       2, 10, 280, 2, 10, 280, ?,
       json_extract(item.value, '$.createdAt')
     from json_each(?) as item`
  ).bind(NWS_SOURCE_ID, NWS_PAYLOAD, JSON.stringify(rows)).run();
}

describe("production-shaped forecast materialization in Workerd D1", () => {
  beforeEach(async () => {
    await seedReferences();
    await clearSpot("stinson");
    await clearSpot("bolinas");
  });

  it("replaces the ingest timestamp when two CDIP publications use the same series key", async () => {
    const first = "2026-08-09T18:00:00.000Z";
    const next = "2026-08-10T06:00:00.000Z";
    const modelCycleAt = "2026-08-08T00:00:00.000Z";
    const forecastAt = "2026-08-10T09:00:00.000Z";
    const point = getSpotProfile("stinson").sourceMap.cdipMop.modelPoint!;
    for (const [id, published, height] of [["first", first, 1], ["new", next, 2]] as const) {
      const created = new Date(Date.parse(published) + 90_000).toISOString();
      await env.DB.prepare(`insert into source_runs (id, run_key, source_id, run_kind, started_at, completed_at, status)
        values (?1, ?1, ?2, 'ingest', ?3, ?3, 'success')`).bind(id, CDIP_SOURCE_ID, created).run();
      const stored = await persistCdipMopForecasts(env.DB, id, [{
        spotId: "stinson", sourceId: CDIP_SOURCE_ID, sourceUrl: point.forecastAsciiUrl,
        metadataUrl: point.forecastDasUrl, sourceFileUrl: point.forecastFileUrl,
        sourceUpdatedAt: published, sourceIssuedAt: published, modelCycleAt, forecastAt, leadHour: 57,
        sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
        modelPointId: point.id, modelPointLat: point.lat, modelPointLon: point.lon,
        modelPointWaterDepthM: point.waterDepthM, modelPointShoreNormalDeg: point.shoreNormalDeg,
        pointRelationship: point.relationship, significantHeightM: height, nearshoreHeightM: height,
        exposureAdjustedPointHeightM: height, nearshoreHeightScale: 1,
        peakDirectionDeg: 270, peakPeriodS: 14, meanDirectionDeg: null,
        experimentalBreakingHeightM: null, breakingDepthM: null, shoalingFactor: null,
        totalHeightFactor: null, breakerIndex: null, incidenceAngleDeg: null, transformMethod: null,
        transformVersion: "bulk-hs-linear-shoaling-v1",
        heightSemantics: "modeled_significant_wave_height_not_breaking_face_height"
      }], created);
      expect(stored).toEqual({ rowsWritten: 1, errors: [] });
    }
    const stored = await env.DB.prepare("select source_run_id, created_at from wave_forecasts where spot_id = 'stinson'").all();
    expect(stored.results).toEqual([{source_run_id: "new", created_at: "2026-08-10T06:01:30.000Z"}]);
    const result = await buildForecastResponse({DB:env.DB} as Env,"stinson", GENERATED_AT, "1h", {failOnReadError:true});
    expect(result.windows.find((w) => w.forecastAt === forecastAt)).toMatchObject({
      waveHeightFt: 6.56168,
      waveProvenance: {sourceId: CDIP_SOURCE_ID, sourceUpdatedAt: next, sourceIssuedAt: next}
    });
  });

  it("bounds retained-cycle reads while preserving exact older-cycle fallback", async () => {
    const { waveHorizonStart, waveHorizonEnd, retainedRows } = await seedRetainedCycles();
    expect(retainedRows).toBe(18_240);

    const legacy = await env.DB.prepare(
      `select source_id, forecast_at, model_cycle_at, nearshore_height_m
       from (
         select source_id, forecast_at, model_cycle_at, nearshore_height_m, created_at,
                row_number() over (
                  partition by source_id, forecast_at
                  order by case when nearshore_height_m is not null then 0 else 1 end,
                           model_cycle_at desc, created_at desc
                ) as source_rank
         from wave_forecasts
         where spot_id = ? and forecast_at >= ? and forecast_at <= ?
       )
       where source_rank = 1
       order by forecast_at asc`
    ).bind("stinson", waveHorizonStart, waveHorizonEnd).all();
    const legacyRowsRead = rowsRead(legacy);
    expect(legacyRowsRead).toBeGreaterThanOrEqual(retainedRows);

    const measured = measuredDatabase(env.DB);
    const result = await materializeForecastReadModelForSpot(
      { DB: measured.db } as Env,
      "stinson",
      GENERATED_AT,
      {
        materializedAt: "2026-08-10T08:05:00.000Z",
        ingestId: "rows-read-worker-spec",
        captureHistory: true
      }
    );
    expect(result).toMatchObject({
      forecastRowsWritten: 2,
      factBundleRowsWritten: 7,
      snapshotRowsWritten: 20,
      historyErrors: [],
      errors: []
    });
    // Include the generation guard performed by the Queue before publication.
    expect(measured.measurements.length + 1).toBeLessThan(50);
    const snapshots = measured.measurements.filter(({ sql }) => sql.includes("insert into forecast_snapshots"));
    expect(snapshots).toHaveLength(10);
    expect(snapshots.every(({ bindings }) => bindings.length <= 100)).toBe(true);
    expect(await env.DB.prepare(`select expected_window_count, count(*) as n
      from forecast_issues join forecast_snapshots using (spot_id, issue_id)
      where spot_id = 'stinson' group by issue_id`).first()).toEqual({ expected_window_count: 20, n: 20 });

    const sourceReadMeasurements = measured.measurements.filter(({ sql }) =>
      [
        "from tide_forecasts",
        "from tide_events",
        "from wind_forecasts",
        "from wave_forecasts",
        "from wave_observations",
        "from hazard_events",
        "from forecast_issues",
        "from forecast_snapshots",
        "from json_each(?) as referenced"
      ].some((fragment) => sql.includes(fragment))
    );
    const optimizedRowsRead = sourceReadMeasurements.reduce(
      (total, measurement) => total + measurement.rowsRead,
      0
    );
    // Two distant gaps cost 1,008 reads with 160 retained cycles (18,605 with one wide scan).
    expect(optimizedRowsRead).toBeLessThan(1_100);
    expect(optimizedRowsRead).toBeLessThan(legacyRowsRead / 5);

    const recentWaveQuery = measured.measurements.find(({ sql }) =>
      sql.includes("where rowid in") && sql.includes("model_cycle_at >= coalesce(")
    );
    expect(recentWaveQuery).toBeDefined();
    const queryPlan = await env.DB.prepare(
      `explain query plan ${recentWaveQuery!.sql}`
    ).bind(...recentWaveQuery!.bindings).all<{ detail: string }>();
    const plan = (queryPlan.results ?? []).map(({ detail }) => detail).join("\n");
    expect(plan).toContain("USING INTEGER PRIMARY KEY");
    expect(plan).toContain("sqlite_autoindex_wave_forecasts_1");
    expect(plan).not.toContain("wave_forecasts_spot_forecast_at_idx");
    expect(plan).not.toContain("USE TEMP B-TREE");

    const fallbackQuery = measured.measurements.find(({ sql }) =>
      sql.includes("model_cycle_at < coalesce(")
    );
    expect(fallbackQuery).toBeDefined();
    expect(fallbackQuery!.rowsRead).toBeLessThan(700);
    expect(JSON.parse(String(fallbackQuery!.bindings[0]))).toHaveLength(2);
    expect(fallbackQuery!.bindings.length).toBeLessThan(100);
    expect(fallbackQuery!.rowsRead).toBeGreaterThan(0);
    expect(optimizedRowsRead).toBeGreaterThan(fallbackQuery!.rowsRead);

    const models = await readModels("stinson");
    const hourly = models.get("1h")!;
    const threeHour = models.get("3h")!;
    expect(hourly.windows.at(-1)?.waveProvenance?.sourceId).toBe(CDIP_SOURCE_ID);
    expect(hourly.windows.map(({ forecastAt }) => forecastAt)).toEqual(
      stableHourlyForecastTimes(GENERATED_AT, 168, "America/Los_Angeles")
    );
    expect(threeHour.windows.map(({ forecastAt }) => forecastAt)).toEqual(
      stableThreeHourForecastTimes(GENERATED_AT, 168, "America/Los_Angeles")
    );
    expect(hourly.windows[0]).toMatchObject({
      ratingStatus: "scored",
      waveHeightFt: 3.28084,
      waveProvenance: { sourceId: CDIP_SOURCE_ID }
    });
    expect(threeHour.windows[0]).toMatchObject({
      ratingStatus: "scored",
      waveHeightFt: 3.28084,
      waveProvenance: { sourceId: CDIP_SOURCE_ID }
    });
    expect(forecastDisplayHorizonEnd(hourly.windows.map(({ forecastAt }) => forecastAt), "1h"))
      .toBe(forecastDisplayHorizonEnd(
        threeHour.windows.map(({ forecastAt }) => forecastAt),
        "3h"
      ));
  });

  it("honors Bolinas height intervals independently from the three-hour keys and regional period", async () => {
    // NOAA MTR/75,113, 29 Dec 2026 issue. The 9 ft → 7 ft change falls
    // at 4 pm PST, inside the same 3–6 pm storage block.
    const now = new Date("2026-12-29T17:18:00.090Z");
    const sourceUpdatedAt = "2026-12-29T12:07:35.000Z";
    const spot = getSpotProfile("bolinas");
    const result = await fetchNwsGridWaveForSpots([spot], {
      now,
      fetcher: async () => Response.json({ properties: {
        updateTime: sourceUpdatedAt,
        waveHeight: { uom: "wmoUnit:m", values: [
          { validTime: "2027-01-02T06:00:00Z/PT6H", value: 3.3528 },
          { validTime: "2027-01-02T12:00:00Z/PT12H", value: 2.7432 },
          { validTime: "2027-01-03T00:00:00Z/PT6H", value: 2.1336 },
          { validTime: "2027-01-03T06:00:00Z/PT6H", value: 2.4384 },
          { validTime: "2027-01-03T12:00:00Z/P1DT18H", value: 2.7432 }
        ] },
        wavePeriod: { uom: "nwsUnit:s", values: [
          { validTime: "2027-01-02T00:00:00Z/PT18H", value: 15 },
          { validTime: "2027-01-02T18:00:00Z/PT18H", value: 14 }
        ] },
        primarySwellDirection: { uom: "wmoUnit:degree_(angle)", values: [
          { validTime: "2027-01-02T06:00:00Z/P1DT6H", value: 290 }
        ] }
      } })
    });
    expect(result.status).toBe("success");
    const run = await recordSourceRun(env.DB, result, {
      startedAt: now.toISOString(), completedAt: now.toISOString(), idSuffix: "native-heights"
    });
    expect(run.recorded).toBe(true);
    expect((await persistWaveForecasts(env.DB, run.id, result.rows, now.toISOString())).errors).toEqual([]);
    const published = await materializeForecastReadModelForSpot({ DB: env.DB } as Env, spot.id, now);
    expect(published).toMatchObject({ forecastRowsWritten: 2, errors: [] });

    const models = await readModels(spot.id);
    const at = (instant: string) => models.get("1h")!.windows.find((w) => w.forecastAt === instant);
    const after = at("2027-01-03T00:00:00.000Z");
    expect(after?.waveHeightFt).toBeCloseTo(4.55, 2);
    expect(models.get("3h")!.recommendations).toEqual([]);
    expect(after).toMatchObject({
      qualityLabel: "unknown", surfaceCondition: "unknown", windSpeedKt: null,
      peakPeriodSec: 14, primaryDirectionDeg: 290,
      waveProvenance: {
        rawSignificantHeightFt: 2.1336 * 3.28084, estimatedBreakingHeightFt: 1.3868 * 3.28084,
        breakingHeightScale: 0.65, sourceUpdatedAt, sourceUrl: spot.sourceMap.nwsWaveGrid.forecastGridData
      },
      waveState: {
        validFrom: "2027-01-03T00:00:00.000Z", validTo: "2027-01-03T06:00:00.000Z",
        sourceResolutionHours: 6, calibrationStatus: "cold_start_uncalibrated"
      },
      resolution: { wave: {
        sourceIntervalMinutes: 360, validFrom: "2027-01-03T00:00:00.000Z", validTo: "2027-01-03T06:00:00.000Z"
      } },
      sourceRunIds: [run.id]
    });
    const before = at("2027-01-02T23:00:00.000Z");
    expect(before?.waveHeightFt).toBeCloseTo(5.85, 2);
    expect(before?.waveState).toMatchObject({
      validFrom: "2027-01-02T12:00:00.000Z", validTo: "2027-01-03T00:00:00.000Z", sourceResolutionHours: 12
    });
    expect(at("2027-01-02T17:00:00.000Z")?.peakPeriodSec).toBe(15);
    expect(at("2027-01-02T18:00:00.000Z")?.peakPeriodSec).toBe(14);
    // Day six at 4 am PST loses period and direction. Height continues to
    // 10 pm on day seven. Neither the hourly nor 3h model can extend a call.
    expect(at("2027-01-03T11:00:00.000Z")).toMatchObject({
      ratingStatus: "scored", peakPeriodSec: 14, primaryDirectionDeg: 290
    });
    expect(at("2027-01-03T12:00:00.000Z")).toMatchObject({
      ratingStatus: "unknown", qualityLabel: "unknown", peakPeriodSec: null, primaryDirectionDeg: null
    });
    for (const { windows } of models.values()) {
      const last = windows.find((w) => w.forecastAt === "2027-01-05T05:00:00.000Z");
      expect(last?.waveHeightFt).toBeCloseTo(5.85, 2);
      expect(last).toMatchObject({
        ratingStatus: "unknown", qualityLabel: "unknown", confidence: 0,
        peakPeriodSec: null, primaryDirectionDeg: null,
        waveState: { validTo: "2027-01-05T06:00:00.000Z", periodSec: null, directionDeg: null },
        waveProvenance: { sourceId: NWS_SOURCE_ID, sourceUpdatedAt }
      });
    }
    expect(at("2027-01-05T06:00:00.000Z")).toMatchObject({
      ratingStatus: "unknown", waveHeightFt: null, waveState: null, waveProvenance: null,
      resolution: { wave: { method: "unavailable" } }
    });
    expect(models.get("3h")!.windows).toHaveLength(56);
    expect(models.get("3h")!.windows.find((w) => w.forecastAt === before?.forecastAt)?.waveHeightFt)
      .toBe(before?.waveHeightFt);
  });

  it("replays the elapsed start of a split NWS block and takes the new issue from its first hour", async () => {
    const spot = getSpotProfile("bolinas");
    const times = stableHourlyForecastTimes(GENERATED_AT);
    const after = new Date(times[1]!);
    for (const offset of [0, 1]) {
      const updateTime = times[offset]!;
      const layer = (uom: string, value: number) => ({ uom, values: [{ validTime: updateTime + "/PT12H", value }] });
      const result = await fetchNwsGridWaveForSpots([spot], {
        now: after,
        fetcher: async () => Response.json({ properties: {
          updateTime, waveHeight: layer("wmoUnit:m", 3 - offset),
          wavePeriod: layer("nwsUnit:s", 10 + offset),
          primarySwellDirection: layer("wmoUnit:degree_(angle)", 290)
        } })
      });
      expect(result.status).toBe("success");
      const run = await recordSourceRun(env.DB, result, {
        startedAt: updateTime, completedAt: updateTime, idSuffix: "split-" + offset
      });
      expect((await persistWaveForecasts(env.DB, run.id, result.rows, updateTime)).errors).toEqual([]);
    }
    await env.DB.prepare(`insert into wind_forecasts (
      spot_id, source_id, model_cycle_at, forecast_at, wind_speed_ms, wind_direction_deg, created_at
    ) values (?, 'nws:point-forecast-alerts', ?, ?, 0, null, ?)`)
      .bind(spot.id, times[0], times[1], times[1]).run();
    const read = (interval: "1h" | "3h") =>
      buildForecastResponse({ DB: env.DB } as Env, spot.id, after, interval, { failOnReadError: true });
    const { windows } = await read("1h");
    expect(windows[0]).toMatchObject({
      waveHeightFt: 1.95 * 3.28084, peakPeriodSec: 10, regionalSwell: { sourceUpdatedAt: times[0] }
    });
    expect(windows[1]).toMatchObject({
      waveHeightFt: 1.3 * 3.28084, peakPeriodSec: 11, regionalSwell: { sourceUpdatedAt: times[1] },
      windSpeedKt: 0, windDirectionDeg: null, surfaceCondition: "clean", windScore: 100
    });
    expect(windows[1]?.activeCapabilities).toContain("wind");
    expect(windows[2]?.waveHeightFt).toBe(windows[1]?.waveHeightFt);
    const three = await read("3h");
    expect(three.windows[0]?.waveHeightFt).toBe(windows[0]?.waveHeightFt);
    expect(three.windows[1]?.waveHeightFt).toBe(windows[1]?.waveHeightFt);

    // An explicit missing reading at the start of a later issue must win
    // over the earlier complete block, even if the new height resumes later.
    const updateTime = new Date(after.getTime() + 60_000).toISOString();
    const withdrawal = await fetchNwsGridWaveForSpots([spot], {
      now: new Date(updateTime),
      fetcher: async () => Response.json({ properties: { updateTime,
        waveHeight: { uom: "wmoUnit:m", values: [
          { validTime: times[1] + "/PT1H", value: null },
          { validTime: times[2] + "/PT8H", value: 2 }
        ] },
        wavePeriod: { uom: "nwsUnit:s", values: [{ validTime: times[1] + "/PT9H", value: 11 }] },
        primarySwellDirection: { uom: "wmoUnit:degree_(angle)", values: [{ validTime: times[1] + "/PT9H", value: 290 }] }
      } })
    });
    const run = await recordSourceRun(env.DB, withdrawal, {
      startedAt: updateTime, completedAt: updateTime, idSuffix: "split-withdrawal"
    });
    expect((await persistWaveForecasts(env.DB, run.id, withdrawal.rows, updateTime)).errors).toEqual([]);
    const revised = await buildForecastResponse({ DB: env.DB } as Env, spot.id, new Date(updateTime), "1h");
    expect(revised.windows.slice(0, 3).map((w) => w.waveHeightFt))
      .toEqual([1.95 * 3.28084, null, 1.3 * 3.28084]);
  });

  it("keeps NWS height gaps and overlaps missing but recovers within a storage block", async () => {
    const spot = getSpotProfile("bolinas");
    const times = stableHourlyForecastTimes(GENERATED_AT);
    const valueAt = (index: number, hours: number, value: number | null) =>
      ({ validTime: `${times[index]}/PT${hours}H`, value });
    const store = async (updateTime: string, values: ReturnType<typeof valueAt>[]) => {
      const result = await fetchNwsGridWaveForSpots([spot], {
        now: GENERATED_AT,
        fetcher: async () => Response.json({ properties: {
          updateTime, waveHeight: { uom: "wmoUnit:m", values },
          wavePeriod: { uom: "nwsUnit:s", values: [valueAt(0, 24, 12)] },
          primarySwellDirection: { uom: "wmoUnit:degree_(angle)", values: [valueAt(0, 2, 280), valueAt(2, 22, 300)] },
          secondarySwellHeight: { uom: "wmoUnit:m", values: [valueAt(0, 24, 0.5)] },
          secondarySwellDirection: { uom: "wmoUnit:degree_(angle)", values: [valueAt(0, 24, 200)] },
          wavePeriod2: { uom: "nwsUnit:s", values: [valueAt(0, 2, 15), valueAt(2, 22, 18)] }
        } })
      });
      expect(result.status).toBe("success");
      const run = await recordSourceRun(env.DB, result, {
        startedAt: updateTime, completedAt: updateTime, idSuffix: "gap-" + Date.parse(updateTime)
      });
      expect((await persistWaveForecasts(env.DB, run.id, result.rows, updateTime)).errors).toEqual([]);
    };
    await store("2026-08-10T06:00:00.000Z", [valueAt(0, 12, 3)]);
    await store("2026-08-10T07:00:00.000Z", [
      valueAt(0, 3, 1), valueAt(1, 1, 9), valueAt(3, 1, null),
      valueAt(5, 3, 2), valueAt(7, 1, null), valueAt(8, 1, 2.5)
    ]);
    await env.DB.prepare(`insert into wind_forecasts (
      spot_id, source_id, model_cycle_at, forecast_at, wind_speed_ms, wind_direction_deg, created_at
    ) values (?, 'nws:point-forecast-alerts', ?, ?, ?, 180, ?)`)
      .bind(spot.id, times[0], times[5], 38 / 1.94384, GENERATED_AT.toISOString()).run();
    const { windows } = await buildForecastResponse(
      { DB: env.DB } as Env, spot.id, GENERATED_AT, "1h", { failOnReadError: true }
    );
    expect(windows.slice(0, 8).map((w) => w.waveHeightFt)).toEqual([
      0.65 * 3.28084, null, 0.65 * 3.28084, null, null, 1.3 * 3.28084, 1.3 * 3.28084, null
    ]);
    expect(windows[0]?.waveState?.validTo).toBe(times[1]);
    expect(windows[2]?.waveState?.validFrom).toBe(times[2]);
    expect(windows[0]).toMatchObject({ primaryDirectionDeg: 280, regionalSwell: { secondary: { periodSec: 15 } } });
    expect(windows[2]).toMatchObject({ primaryDirectionDeg: 300, regionalSwell: { secondary: { periodSec: 18 } } });
    expect(windows[3]?.regionalSwell?.sourceUpdatedAt).toBe("2026-08-10T07:00:00.000Z");
    expect(windows[3]?.sourceFreshness).toContainEqual(expect.objectContaining({
      capability: "forecast_wave_nearshore", status: "missing"
    }));
    expect(windows[5]?.waveState?.validTo).toBe(times[7]);
    expect(windows[5]?.resolution?.wave.method).toBe("held");
    expect(windows[8]?.resolution?.wave).toMatchObject({
      method: "exact", sourceIntervalMinutes: 60, displayIntervalMinutes: 60, validFrom: times[8]
    });
    expect(windows[5]).toMatchObject({ surfaceCondition: "choppy", qualityLabel: "poor" });

    await env.DB.prepare(`update wave_forecasts set payload_json = json_set(payload_json, '$.sourceUpdatedAt', ?)
      where spot_id = ? and forecast_at = ? and model_cycle_at = ?`)
      .bind("2026-08-10T06:00:00.000Z", spot.id, times[3], "2026-08-10T07:00:00.000Z").run();
    const mismatched = await buildForecastResponse(
      { DB: env.DB } as Env, spot.id, GENERATED_AT, "1h", { failOnReadError: true }
    );
    expect(mismatched.windows[5]).toMatchObject({
      waveHeightFt: null, waveState: null, waveProvenance: null, regionalSwell: null
    });
  });

  it("publishes both timestamped regional swells alongside CDIP within the paired payload ceilings", async () => {
    await seedRetainedCycles();
    const spot = getSpotProfile("stinson");
    const firstAt = stableHourlyForecastTimes(GENERATED_AT)[0]!;
    const hourMs = 60 * 60_000;
    const atHour = (hour: number) => new Date(Date.parse(firstAt) + hour * hourMs).toISOString();
    const layer = (uom: string, value: number) => ({ uom, values: [{ validTime: `${firstAt}/P7D`, value }] });
    const degrees = "wmoUnit:degree_(angle)";
    const sourceUpdatedAt = new Date(GENERATED_AT.getTime() - 2 * hourMs).toISOString();
    const result = await fetchNwsGridWaveForSpots([spot], {
      now: GENERATED_AT,
      fetcher: async () => Response.json({ properties: {
        updateTime: sourceUpdatedAt,
        waveHeight: layer("wmoUnit:m", 2),
        primarySwellHeight: layer("wmoUnit:m", 1.2),
        primarySwellDirection: layer(degrees, 0),
        wavePeriod: { uom: "nwsUnit:s", values: [
          { validTime: `${firstAt}/PT1H`, value: 9 },
          { validTime: `${atHour(2)}/P7D`, value: 11 }
        ] },
        secondarySwellHeight: layer("wmoUnit:m", 0.4),
        secondarySwellDirection: layer(degrees, 210),
        wavePeriod2: { uom: "nwsUnit:s", values: [{ validTime: `${atHour(1)}/P7D`, value: 15 }] }
      } })
    });
    expect(result.status).toBe("success");
    const run = await recordSourceRun(env.DB, result, {
      startedAt: GENERATED_AT.toISOString(), completedAt: GENERATED_AT.toISOString(), idSuffix: "regional-pair"
    });
    expect(run.recorded).toBe(true);
    expect(await persistWaveForecasts(env.DB, run.id, result.rows, GENERATED_AT.toISOString())).toEqual({
      rowsWritten: 56, errors: []
    });
    await env.DB.prepare(`insert into wind_forecasts (
      spot_id, source_id, model_cycle_at, forecast_at, wind_speed_ms, wind_direction_deg, created_at
    ) select ?, 'nws:point-forecast-alerts', ?, hour.value, 2,
        case when hour.key % 24 < 12 then 45 else 230 end, ? from json_each(?) as hour`)
      .bind(spot.id, sourceUpdatedAt, GENERATED_AT.toISOString(), JSON.stringify(stableHourlyForecastTimes(GENERATED_AT)))
      .run();
    const published = await materializeForecastReadModelForSpot({ DB: env.DB } as Env, spot.id, GENERATED_AT);
    expect(published).toMatchObject({ forecastRowsWritten: 2, errors: [] });

    const models = await readModels(spot.id);
    let pairedBytes = 0;
    for (const model of models.values()) {
      const bytes = new TextEncoder().encode(JSON.stringify(model)).byteLength;
      pairedBytes += bytes;
      expect(bytes).toBeLessThan(MAX_FORECAST_READ_MODEL_BYTES);
      expect(model.windows[0]?.waveProvenance?.sourceId).toBe(CDIP_SOURCE_ID);
      expect(model.windows[0]?.regionalSwell).toMatchObject({
        sourceUpdatedAt, validFrom: firstAt, validTo: atHour(1),
        primary: { periodSec: 9, directionDeg: 0 }, secondary: null
      });
    }
    expect(pairedBytes).toBeLessThan(MAX_FORECAST_READ_MODEL_BYTES);
    const hourly = models.get("1h")!;
    expect(hourly.windows[1]?.regionalSwell).toMatchObject({
      validFrom: atHour(1), validTo: atHour(2), primary: null, secondary: { periodSec: 15 }
    });
    expect(hourly.windows[2]?.regionalSwell).toMatchObject({
      validFrom: atHour(2), validTo: atHour(3), primary: { periodSec: 11 }, secondary: { periodSec: 15 }
    });
    const agedAt = new Date(GENERATED_AT.getTime() + 24 * hourMs);
    const threeHour = models.get("3h")!;
    const dates = hourly.sunPhases!.map(({ localDate }) => localDate);
    expect(dates).toHaveLength(7);
    expect(threeHour.recommendations).toHaveLength(10);
    expect([...new Set(threeHour.recommendations!.map((r) => r.localDate))]).toEqual(dates.slice(0, 5));
    expect(hourly.recommendations).toEqual(threeHour.recommendations);
    const aged = ageForecastResponse(threeHour, agedAt);
    expect(aged.recommendations?.[0]?.representative.regionalSwell).toMatchObject({ freshness: "late", freshnessMinutes: 26 * 60 });
  });

  it("publishes wind boundaries, valid zeros and storms with variable bearings through D1", async () => {
    await seedDstFallbackRows(GENERATED_AT);
    const times = stableHourlyForecastTimes(GENERATED_AT);
    const speeds = [7, 8, 10, 0, 6, null, 38, 6, 5, 17, 38, 21];
    const gusts = [18, 19, null, 0, 14, null, 45, 9, 7, 24, 49, 28];
    const directions = ["SSE", "SSE", "SSE", "E", "E", null, "VRB", "E", "E", "SW", "E", "N"];
    const created = GENERATED_AT.toISOString();
    const wind = (kt: number | null) => ({ value: kt === null ? null : kt * 1.852, unitCode: "wmoUnit:km_h-1" });
    const result = await fetchNwsContextForSpots([getSpotProfile("stinson")], {
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("/points/")) return Response.json({
          properties: { forecastHourly: "https://api.weather.gov/gridpoints/MTR/78,112/forecast/hourly" }
        });
        if (url.includes("/alerts/")) return Response.json({ features: [] });
        return Response.json({ properties: {
          updateTime: created, periods: speeds.map((kt, i) => ({
            startTime: times[12+i], endTime: times[13+i], windSpeed: wind(kt),
            windGust: wind(gusts[i]!), windDirection: directions[i]
          }))
        } });
      }
    });
    const run = await recordSourceRun(env.DB, result, {
      startedAt: created, completedAt: created, idSuffix: "quantitative"
    });
    expect(run.recorded).toBe(true);
    const rows = await persistNwsRows(env.DB, run.id, result.rows, created, true);
    expect(rows.errors).toEqual([]);
    const published = await materializeForecastReadModelForSpot({ DB: env.DB } as Env, "stinson", GENERATED_AT);
    expect(published).toMatchObject({ forecastRowsWritten: 2, errors: [] });
    const models = await readModels("stinson");
    const windows = models.get("1h")!.windows.slice(12, 24);
    const three = models.get("3h")!;
    expect(windows.map(w => w.windSpeedKt)).toEqual(speeds);
    expect(windows.map(w => w.windGustKt)).toEqual(gusts);
    expect(windows.map(w => w.resolution?.wind.validFrom)).toEqual(
      times.slice(12, 24).map((at, i) => speeds[i] === null ? null : at)
    );
    expect(three.windows[4]).toMatchObject({
      windSpeedKt: 10, windGustKt: null, resolution: { wind: { validFrom: times[14] } }
    });
    expect(windows[7]).toMatchObject({ windSpeedKt: 6, surfaceCondition: "clean", score: 100 });
    for (const [hour, block, direction, gust, surface] of [
      [6, 6, null, 45, "unknown"], [10, 7, 90, 49, "choppy"]
    ] as const) {
      for (const window of [windows[hour], three.windows[block]]) {
        expect(window).toMatchObject({
          windSpeedKt: 38, windGustKt: gust, windDirectionDeg: direction,
          score: 0, qualityLabel: "poor", surfaceCondition: surface,
          resolution: { wind: { validFrom: times[12 + hour] } }
        });
      }
    }
  });

  it("keeps elapsed exact wind from the previous issue while preserving current-issue gaps", async () => {
    const times = stableHourlyForecastTimes(GENERATED_AT);
    const spotId = "stinson";
    const oldIssue = times[5]!;
    const latestIssue = times[8]!;
    const values = [
      ...[7, 9, 11, 119].map((hour) => ({ hour, issuedAt: oldIssue, speed: 2, runId: "wind-previous" })),
      ...[10, 12, 118].map((hour) => ({ hour, issuedAt: latestIssue, speed: 4, runId: "wind-latest" }))
    ];
    await env.DB.prepare(`insert into source_runs (id, run_key, source_id, run_kind, started_at, completed_at, status)
      values ('wind-previous', 'wind-previous', 'nws:point-forecast-alerts', 'ingest', ?1, ?1, 'success'),
             ('wind-latest', 'wind-latest', 'nws:point-forecast-alerts', 'ingest', ?2, ?2, 'success')`)
      .bind(oldIssue, latestIssue).run();
    await env.DB.prepare(`insert into wind_forecasts (
      spot_id, source_id, source_run_id, model_cycle_at, forecast_at, wind_speed_ms, wind_direction_deg, created_at
    ) select 'stinson', 'nws:point-forecast-alerts', json_extract(item.value, '$.runId'),
      json_extract(item.value, '$.issuedAt'), json_extract(item.value, '$.forecastAt'),
      json_extract(item.value, '$.speed'), 45, json_extract(item.value, '$.issuedAt') from json_each(?) as item`)
      .bind(JSON.stringify(values.map((value) => ({ ...value, forecastAt: times[value.hour] })))).run();

    const firstReadAt = new Date(Date.parse(times[9]!) + 30 * 60_000);
    const response = await buildForecastResponse({ DB: env.DB } as Env, spotId, firstReadAt, "1h", { failOnReadError: true });
    expect(response.windows[7]).toMatchObject({ windSpeedKt: 2 * 1.94384, sourceRunIds: ["wind-previous"] });
    expect(response.windows[7]?.sourceFreshness?.find((source) => source.capability === "wind"))
      .toMatchObject({ updatedAt: oldIssue, sourceRunId: "wind-previous" });
    expect(response.windows[8]?.windSpeedKt).toBeNull();
    expect(response.windows[9]?.windSpeedKt).toBeNull();
    expect(response.windows[10]).toMatchObject({ windSpeedKt: 4 * 1.94384, sourceRunIds: ["wind-latest"] });
    expect(response.windows[10]?.sourceFreshness?.find((source) => source.capability === "wind"))
      .toMatchObject({ updatedAt: latestIssue, sourceRunId: "wind-latest" });
    expect(response.windows[11]?.windSpeedKt).toBeNull();
    expect(response.windows[12]?.windSpeedKt).toBe(4 * 1.94384);
    expect(response.windows[118]?.windSpeedKt).toBe(4 * 1.94384);
    expect(response.windows[119]?.windSpeedKt).toBeNull();

    const laterReadAt = new Date(Date.parse(times[12]!) + 30 * 60_000);
    const later = await buildForecastResponse({ DB: env.DB } as Env, spotId, laterReadAt, "1h", { failOnReadError: true });
    expect(later.windows[9]?.windSpeedKt).toBe(2 * 1.94384);
    expect(later.windows[11]?.windSpeedKt).toBeNull();
  });

  it("uses NWS when mapped CDIP is absent and never consults CDIP for Bolinas", async () => {
    const times = stableHourlyForecastTimes(GENERATED_AT, 168, "America/Los_Angeles");
    const forecastStart = new Date(Date.parse(times[0]!) - 3 * 60 * 60_000).toISOString();
    const insert = async (spotId: "stinson" | "bolinas", sourceId: string, heightM: number) => {
      await env.DB.prepare(
        `insert into wave_forecasts (
           spot_id, source_id, model_cycle_at, forecast_at, lead_hour,
           nearshore_height_m, significant_height_m, peak_period_s,
           primary_direction_deg, swell_height_m, swell_period_s,
           swell_direction_deg, payload_json, created_at
         ) values (?, ?, ?, ?, 0, ?, ?, 10, 280, ?, 10, 280, ?, ?)`
      ).bind(
        spotId,
        sourceId,
        forecastStart,
        times[0],
        heightM,
        heightM,
        heightM,
        sourceId === CDIP_SOURCE_ID ? CDIP_PAYLOAD : NWS_PAYLOAD,
        forecastStart
      ).run();
    };
    await insert("stinson", NWS_SOURCE_ID, 2);
    await insert("bolinas", NWS_SOURCE_ID, 2);
    // This deliberately invalid catalog/data combination proves the no-CDIP
    // spot's query derives its sources from the registry rather than whatever
    // rows happen to exist.
    await insert("bolinas", CDIP_SOURCE_ID, 9);

    const stinson = measuredDatabase(env.DB);
    const stinsonResult = await materializeForecastReadModelForSpot(
      { DB: stinson.db } as Env,
      "stinson",
      GENERATED_AT,
      { materializedAt: "2026-08-10T08:06:00.000Z", ingestId: "nws-only-stinson" }
    );
    expect(stinsonResult.errors).toEqual([]);
    const stinsonModels = await readModels("stinson");
    expect(stinsonModels.get("1h")!.windows[0]).toMatchObject({
      ratingStatus: "scored",
      waveHeightFt: 2 * 3.28084,
      waveProvenance: { sourceId: NWS_SOURCE_ID }
    });

    const bolinas = measuredDatabase(env.DB);
    const bolinasResult = await materializeForecastReadModelForSpot(
      { DB: bolinas.db } as Env,
      "bolinas",
      GENERATED_AT,
      { materializedAt: "2026-08-10T08:07:00.000Z", ingestId: "nws-only-bolinas" }
    );
    expect(bolinasResult.errors).toEqual([]);
    const bolinasRecentQuery = bolinas.measurements.find(({ sql }) =>
      sql.includes("where rowid in")
    )!;
    expect(bolinasRecentQuery.bindings).toContain(NWS_SOURCE_ID);
    expect(bolinasRecentQuery.bindings).not.toContain(CDIP_SOURCE_ID);
    const bolinasModels = await readModels("bolinas");
    expect(bolinasModels.get("1h")!.windows[0]).toMatchObject({
      ratingStatus: "scored",
      waveHeightFt: 2 * 3.28084,
      waveProvenance: { sourceId: NWS_SOURCE_ID }
    });
  });

  it.each([
    ["normal", "2026-08-10T18:00:00.000Z"],
    ["spring-forward", "2026-03-08T18:00:00.000Z"],
    ["fall-back", "2026-11-01T18:00:00.000Z"]
  ] as const)(
    "keeps complete 1h/3h dates and older-cycle edge fallback across %s days",
    async (_dateKind, nowAt) => {
      await clearSpot("stinson");
      const now = new Date(nowAt);
      await seedDstFallbackRows(now);

      const result = await materializeForecastReadModelForSpot(
        { DB: env.DB } as Env,
        "stinson",
        now,
        { materializedAt: now.toISOString(), ingestId: `dst-${_dateKind}` }
      );
      expect(result.errors).toEqual([]);

      const models = await readModels("stinson");
      const hourly = models.get("1h")!;
      const threeHour = models.get("3h")!;
      const expectedHourly = stableHourlyForecastTimes(now, 168, "America/Los_Angeles");
      const expectedThreeHour = stableThreeHourForecastTimes(now, 168, "America/Los_Angeles");
      expect(hourly.windows.map(({ forecastAt }) => forecastAt)).toEqual(expectedHourly);
      expect(threeHour.windows.map(({ forecastAt }) => forecastAt)).toEqual(expectedThreeHour);
      for (const response of [hourly, threeHour]) {
        expect(response.windows[0]).toMatchObject({
          ratingStatus: "scored",
          waveHeightFt: 2 * 3.28084,
          waveProvenance: { sourceId: NWS_SOURCE_ID }
        });
        expect(response.windows.at(-1)).toMatchObject({
          ratingStatus: "scored",
          waveHeightFt: 2 * 3.28084,
          waveProvenance: { sourceId: NWS_SOURCE_ID }
        });
        expect(
          response.windows.find(({ forecastAt }) => forecastAt === expectedThreeHour[1])
        ).toMatchObject({
          ratingStatus: "scored",
          waveHeightFt: 3 * 3.28084,
          waveProvenance: { sourceId: NWS_SOURCE_ID }
        });
      }
      expect(forecastDisplayHorizonEnd(expectedHourly, "1h"))
        .toBe(forecastDisplayHorizonEnd(expectedThreeHour, "3h"));
    }
  );
});
