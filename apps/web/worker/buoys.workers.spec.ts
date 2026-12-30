/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { BuoysResponseSchema, buoyStatus } from "@surf/contracts";
import { getSpotProfile } from "@surf/forecast-core";
import { persistWaveObservations } from "./ingest/normalized-data";
import { readBuoys } from "./buoys";

it("keeps independent buoy clocks, even on late, out-of-order and wind-only reports", async () => {
  await env.DB.prepare(
    `insert into sources (id, name, type, provider, format, parser_runtime, attribution, refresh_minutes)
     values ('ndbc-46026','Buoy','test','NDBC','txt','typescript','NOAA',60)`
  ).run();
  const windAt = "2026-12-29T16:15:00.000Z";
  const waveAt = "2026-12-29T15:55:00.000Z";
  const now = new Date("2026-12-29T18:00:00.000Z");
  await env.DB.prepare(
    `insert into source_runs (id, run_key, source_id, run_kind, started_at, status)
     values ('buoy-run', 'buoy-run', 'ndbc-46026', 'ingest', ?, 'success')`
  ).bind(windAt).run();
  const wind = { stationId: "46026", observedAt: windAt, speedMs: 5, gustMs: 7, directionDeg: 0 };
  const wave = {
    stationId: "46026", observedAt: waveAt, waveHeightM: 1.7, dominantPeriodS: 13,
    averagePeriodS: 8, meanWaveDirectionDeg: 289, waterTempC: 12
  };
  const spot = getSpotProfile("linda-mar");
  const result = await persistWaveObservations(env.DB, "buoy-run", [wave], windAt, [spot], [wind]);
  expect(result).toEqual({ rowsWritten: 2, errors: [] });
  const bolinas = getSpotProfile("bolinas");
  for (const observedAt of [waveAt, "2026-12-29T18:20:00.000Z"]) {
    const replay = await persistWaveObservations(env.DB, "buoy-run", [], windAt, [bolinas],
      [{ ...wind, observedAt, speedMs: 13 }]);
    expect(replay).toEqual({ rowsWritten: 1, errors: [] });
  }
  // An older ingestion replay must not replace a correction at the same buoy time.
  const skipped = await persistWaveObservations(env.DB, "buoy-run", [{ ...wave, waveHeightM: 10 }], waveAt,
    [spot], [{ ...wind, speedMs: 31 }]);
  expect(skipped).toEqual({ rowsWritten: 0, errors: [] });
  const { stations } = await readBuoys(env.DB, now);
  expect(stations).toHaveLength(6);
  const sanFrancisco = stations.find((station) => station.stationId === "46026")!;
  expect(sanFrancisco).toMatchObject({
    status: "stale", observedAt: waveAt, dominantPeriodSec: 13, windObservedAt: windAt,
    windStatus: "fresh", windDirectionDeg: 0, sourceUrl: "https://www.ndbc.noaa.gov/station_page.php?station=46026"
  });
  expect(sanFrancisco.windSpeedKt).toBeCloseTo(9.72);
  expect(sanFrancisco.windGustKt).toBeCloseTo(13.61);
  expect(sanFrancisco.waveHeightFt).toBeCloseTo(5.58);
  expect(stations.filter((s) => !s.observedAt && !s.windObservedAt)).toHaveLength(5);
  expect(buoyStatus(windAt, new Date(Date.parse(windAt) + 120 * 60_000))).toBe("fresh");
  expect(buoyStatus(windAt, new Date(Date.parse(windAt) + 120 * 60_000 + 1))).toBe("stale");
  expect(buoyStatus(windAt, new Date(waveAt))).toBe("missing");
});

it("serves only public station facts and refuses writes", async () => {
  await env.DB.batch([
    env.DB.prepare("delete from wave_observations where source_run_id = 'buoy-run'"),
    env.DB.prepare("delete from wind_observations where source_run_id = 'buoy-run'")
  ]);
  const url = "https://surf.example.com/api/buoys";
  const response = await SELF.fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe(
    "public, max-age=30, s-maxage=60, stale-while-revalidate=60"
  );
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect((await SELF.fetch(url + "?cb=1")).status).toBe(400);
  const { asOf, stations } = BuoysResponseSchema.parse(await response.json());
  expect(stations.every(({ status, windStatus }) => status === "missing" && windStatus === "missing")).toBe(true);
  const spoof = { ...stations[0], sourceUrl: "https://example.org/bad-link" };
  expect(BuoysResponseSchema.safeParse({ asOf, stations: [spoof] }).success).toBe(false);
  expect((await SELF.fetch(url, { method: "POST" })).ok).toBe(false);
});
