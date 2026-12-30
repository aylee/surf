/// <reference types="@cloudflare/vitest-pool-workers/types" />

import {
  BuoysResponseSchema,
  COAST_TIMEZONE,
  CoastResponseSchema,
  OceanGridSchema,
  SwellOutlookSchema
} from "@surf/contracts";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { smokeForecastInstance } from "../../../scripts/lib/smoke-instance.mjs";
import { buildDemoSeed, demoSeedSql } from "../scripts/demo-seed";
import { FORECAST_READ_MODEL_SCHEMA_VERSION } from "./forecast-read-model";
import worker from "./index";
import { localDateForTime, localDatePlusDays } from "./time";

const ORIGIN = "http://127.0.0.1:8787";

async function seedCatalogAndDemo(now: Date) {
  await env.DB.batch(
    NORCAL_SPOTS.map((spot) =>
      env.DB.prepare(
        `insert or ignore into spots (
           id, name, region, lat, lon, timezone, shore_normal_deg, config_json, active
         ) values (?, ?, 'norcal', ?, ?, ?, ?, '{}', 1)`
      ).bind(spot.id, spot.name, spot.lat, spot.lon, spot.timezone, spot.shoreNormalDeg)
    )
  );
  const seed = buildDemoSeed(now);
  const sourceIds = new Set<string>([
    seed.nwsAlertRun.sourceId,
    ...seed.buoyWaves.map((row) => row.sourceId),
    ...seed.buoyWinds.map((row) => row.sourceId)
  ]);
  await env.DB.batch(
    [...sourceIds].map((sourceId) =>
      env.DB.prepare(
        `insert or ignore into sources (
           id, name, type, provider, format, parser_runtime, attribution, refresh_minutes, active
         ) values (?, ?, 'demo', 'demo', 'json', 'typescript', 'Offline demo', 60, 1)`
      ).bind(sourceId, sourceId)
    )
  );
  const statements = demoSeedSql(seed)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("--"));
  for (const sql of statements) {
    await env.DB.prepare(sql).run();
  }
}

async function mcpRpc(method: string, params?: unknown) {
  const response = await SELF.fetch(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      Host: "127.0.0.1:8787"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    return JSON.parse(text.split("\n").find((line) => line.startsWith("data: {"))!.slice(6));
  }
  return JSON.parse(text);
}

describe("offline demo seed in workerd D1", () => {
  const now = new Date();

  beforeEach(async () => {
    await seedCatalogAndDemo(now);
  });

  it("populates all 19 breaks, buoys, ocean grids, swell outlooks, and MCP offline", async () => {
    const today = localDateForTime(now.toISOString(), COAST_TIMEZONE);
    const day7 = localDatePlusDays(today, 6);

    const spotsRes = await SELF.fetch(`${ORIGIN}/api/spots`);
    expect(spotsRes.status).toBe(200);
    const spotsBody = (await spotsRes.json()) as { spots: Array<{ id: string }> };
    expect(spotsBody.spots).toHaveLength(NORCAL_SPOTS.length);

    const coastRes = await SELF.fetch(`${ORIGIN}/api/coast?date=${today}`);
    expect(coastRes.status).toBe(200);
    const coast = CoastResponseSchema.parse(await coastRes.json());
    expect(coast.spots).toHaveLength(NORCAL_SPOTS.length);
    expect(coast.spots.every((spot) => spot.status === "available")).toBe(true);
    expect(FORECAST_READ_MODEL_SCHEMA_VERSION).toBe(1);

    const day7Res = await SELF.fetch(`${ORIGIN}/api/coast?date=${day7}`);
    expect(day7Res.status).toBe(200);
    const day7Coast = CoastResponseSchema.parse(await day7Res.json());
    const fortPointDay7 = day7Coast.spots.find((spot) => spot.spotId === "fort-point");
    expect(fortPointDay7?.windows.some((window) => window.waveHeightFt === null)).toBe(true);

    const obsf1h = await SELF.fetch(`${ORIGIN}/api/forecast/obsf-north?interval=1h`);
    expect(obsf1h.status).toBe(200);
    const obsfBody = (await obsf1h.json()) as {
      sourceNote: string;
      windows: Array<{
        confidence: number;
        waveHeightFt: number | null;
        peakPeriodSec: number | null;
        primaryDirectionDeg: number | null;
        waveState?: {
          validFrom: string;
          calibrationStatus: string;
          pointPower?: { seasonal?: { percentile: number } };
        };
      }>;
    };
    expect(obsfBody.sourceNote).toContain("Offline demo fixture");
    expect(obsfBody.windows.some((window) => window.waveState?.pointPower?.seasonal !== undefined)).toBe(true);

    // Held hourly display slots within one 3-hour validity window share identical wave values.
    const byBucket = new Map<string, typeof obsfBody.windows>();
    for (const window of obsfBody.windows) {
      if (!window.waveState) continue;
      const group = byBucket.get(window.waveState.validFrom) ?? [];
      group.push(window);
      byBucket.set(window.waveState.validFrom, group);
    }
    const multiSlotBuckets = [...byBucket.values()].filter((group) => group.length > 1);
    expect(multiSlotBuckets.length).toBeGreaterThan(0);
    for (const group of multiSlotBuckets) {
      for (const slot of group) {
        expect(slot.waveHeightFt).toBe(group[0]!.waveHeightFt);
        expect(slot.peakPeriodSec).toBe(group[0]!.peakPeriodSec);
        expect(slot.primaryDirectionDeg).toBe(group[0]!.primaryDirectionDeg);
      }
    }

    // Live confidence caps hold across NWS fallback (74), cove proxy (74), and uncalibrated direct CDIP (89).
    for (const [spotId, maxConfidence] of [
      ["bolinas", 74],
      ["cowells", 74],
      ["mavericks", 89]
    ] as const) {
      const res = await SELF.fetch(`${ORIGIN}/api/forecast/${spotId}?interval=1h`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { windows: Array<{ confidence: number }> };
      expect(Math.max(...body.windows.map((window) => window.confidence))).toBeLessThanOrEqual(
        maxConfidence
      );
    }

    const buoysRes = await SELF.fetch(`${ORIGIN}/api/buoys`);
    expect(buoysRes.status).toBe(200);
    const buoys = BuoysResponseSchema.parse(await buoysRes.json());
    expect(buoys.stations.length).toBeGreaterThan(0);
    expect(buoys.stations.every((station) => station.status === "fresh")).toBe(true);

    for (const layer of ["waves", "wind"]) {
      const gridRes = await SELF.fetch(`${ORIGIN}/api/ocean/${layer}`);
      expect(gridRes.status).toBe(200);
      OceanGridSchema.parse(await gridRes.json());
    }

    const swellRes = await SELF.fetch(`${ORIGIN}/api/swell-outlook/obsf-north`);
    expect(swellRes.status).toBe(200);
    const swell = SwellOutlookSchema.parse(await swellRes.json());
    expect(swell.days).toHaveLength(16);

    const listSpots = await mcpRpc("tools/call", { name: "list_spots", arguments: {} });
    expect(listSpots.result.isError).not.toBe(true);
    expect(listSpots.result.structuredContent.spots).toHaveLength(NORCAL_SPOTS.length);

    const swellTool = await mcpRpc("tools/call", {
      name: "get_swell_outlook",
      arguments: { spotId: "obsf-north" }
    });
    expect(swellTool.result.isError).not.toBe(true);
    expect(swellTool.result.structuredContent.days).toHaveLength(16);

    const versionId = "11111111-2222-4333-8444-555555555555";
    const smoke = await smokeForecastInstance(ORIGIN, {
      label: "offline demo smoke",
      requireForecastData: true,
      verifyCoastAndMcp: true,
      expectedVersionId: versionId,
      expectedWorkerName: "surf",
      fetcher: (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("Host", "127.0.0.1:8787");
        const request = new Request(String(input), { ...init, headers }) as unknown as Parameters<
          typeof worker.fetch
        >[0];
        return worker.fetch(
          request,
          { ...env, CF_VERSION_METADATA: { id: versionId, tag: "", timestamp: "" } },
          {} as ExecutionContext
        );
      }
    });
    expect(smoke.status).toBe("ok");
    expect(smoke.spots).toBe(NORCAL_SPOTS.length);
    expect(smoke.forecastReadModels).toBe(NORCAL_SPOTS.length * 2);
    expect(smoke.coastDate).toBe(today);
    expect(smoke.mcpTools).toBeGreaterThanOrEqual(6);
  });
});
