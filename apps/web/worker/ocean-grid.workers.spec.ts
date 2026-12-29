/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { OceanGridSchema } from "@surf/contracts";
import { oceanGridStartMs } from "./adapters/ocean-grid";
import { beforeEach, describe, expect, it } from "vitest";
import type { SourceFetch } from "./adapters/types";
import { readOceanGrid, refreshDueOceanGrids, refreshOceanGrids } from "./ocean-grid";
import { oceanCsv } from "./test/ocean-grid";

const start = new Date("2026-12-29T18:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
const sources = (from: Date, frames = 17): SourceFetch => async (url) =>
  new Response(oceanCsv(String(url).includes("ww3_global") ? "waves" : "wind", from, frames));

describe("independent regional ocean cache", () => {
  beforeEach(async () => {
    await env.DB.prepare("delete from ocean_grids").run();
    await env.RAW_ARTIFACTS.delete(["raw/ocean/waves/latest.csv", "raw/ocean/wind/latest.csv"]);
  });

  it("serves fresh fields without refreshing on any public route", async () => {
    const url = "https://surf.example.com/api/ocean/";
    expect((await SELF.fetch(url + "other")).status).toBe(400);
    const unavailable = await SELF.fetch(url + "waves");
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Cache-Control")).toBe("no-store");
    expect(await env.DB.prepare("select count(*) as n from ocean_grids").first("n")).toBe(0);
    const now = new Date();
    await refreshOceanGrids(env, now, sources(new Date(oceanGridStartMs(now))));
    for (const layer of ["waves", "wind"]) {
      const response = await SELF.fetch(url + layer);
      expect(response.status).toBe(200);
      expect(OceanGridSchema.parse(await response.json())).toMatchObject({ layer, fetchedAt: now.toISOString() });
      expect((await SELF.fetch(url + layer, { method: "POST" })).ok).toBe(false);
    }
  });

  it("writes two bounded layers and raw artifacts on a cold cache, then serves only usable ages", async () => {
    expect(await readOceanGrid(env.DB, "waves", start)).toBeNull();
    const calls: string[] = [];
    const refreshed = await refreshOceanGrids(env, start, async (url, init) => {
      calls.push(new Headers(init?.headers).get("User-Agent") ?? "");
      return sources(start, 41)(url, init);
    });
    expect(refreshed).toEqual({ waves: "updated", wind: "updated" });
    expect(calls).toEqual([env.SURF_USER_AGENT, env.SURF_USER_AGENT]);
    for (const layer of ["wind", "waves"] as const) {
      const raw = await env.RAW_ARTIFACTS.get(`raw/ocean/${layer}/latest.csv`);
      expect(raw?.customMetadata).toMatchObject({
        sourceUrl: expect.stringContaining(layer === "waves" ? "ww3_global" : "ncep_global"),
        fetchedAt: start.toISOString()
      });
      expect(await raw?.text()).toBe(oceanCsv(layer, start, 41));
      expect((await readOceanGrid(env.DB, layer, start))?.frames).toHaveLength(41);
      expect((await readOceanGrid(env.DB, layer, later(720)))?.layer).toBe(layer);
      expect(await readOceanGrid(env.DB, layer, later(721))).toBeNull();
      expect(await readOceanGrid(env.DB, layer, later(-1))).toBeNull();
    }
  });

  it("retains the good layer across bad responses, repeated data and out-of-order refreshes", async () => {
    const both = { waves: "updated", wind: "updated" };
    const neither = { waves: "unchanged", wind: "unchanged" };
    expect(await refreshOceanGrids(env, later(1), sources(start, 41))).toEqual(both);
    expect(await refreshOceanGrids(env, later(2), sources(start, 41))).toEqual(neither);
    expect(await refreshOceanGrids(env, later(3), sources(start, 17))).toEqual(neither);
    expect(await refreshOceanGrids(env, start, sources(start, 41))).toEqual(neither);
    expect(await refreshOceanGrids(env, later(360), async (url) =>
      String(url).includes("ww3_global") ? new Response("invalid data") : sources(later(360), 41)(url)
    )).toEqual({ waves: "failed", wind: "updated" });
    expect((await readOceanGrid(env.DB, "waves", later(360)))?.fetchedAt).toBe(later(1).toISOString());
    expect((await readOceanGrid(env.DB, "wind", later(360)))?.fetchedAt).toBe(later(360).toISOString());
    expect((await env.RAW_ARTIFACTS.list({ prefix: "raw/ocean/" })).objects).toHaveLength(2);
    expect((await env.DB.prepare("select count(*) as n from ocean_grids").first())?.n).toBe(2);
  });

  it("accepts the next cycle even when the fifth day is not yet published", async () => {
    await refreshOceanGrids(env, start, sources(start, 41));
    const now = later(780);
    expect(await readOceanGrid(env.DB, "waves", now)).toBeNull();
    const updated = await refreshDueOceanGrids(env, now, sources(later(720), 33));
    expect(updated).toEqual({ waves: "updated", wind: "updated" });
    expect((await readOceanGrid(env.DB, "waves", now))?.frames).toHaveLength(33);
  });

  it("ignores malformed or mismatched cached layers and never publishes from a failed archive", async () => {
    const unavailable = { ...env, RAW_ARTIFACTS: { put: async () => { throw new Error("offline"); } } };
    expect(await refreshOceanGrids(unavailable, start, sources(start))).toEqual({ waves: "failed", wind: "failed" });
    expect(await readOceanGrid(env.DB, "wind", start)).toBeNull();
    await refreshOceanGrids(env, start, sources(start));
    await env.DB.prepare(`update ocean_grids set grid_json =
      case when layer = 'wind' then json_set(grid_json, '$.layer', 'waves') else 'invalid' end`).run();
    expect(await readOceanGrid(env.DB, "wind", start)).toBeNull();
    expect(await readOceanGrid(env.DB, "waves", start)).toBeNull();
    await env.DB.prepare("update ocean_grids set fetched_at='malformed' where layer='waves'").run();
    expect(await refreshDueOceanGrids(env, later(1), sources(start)))
      .toEqual({ waves: "updated", wind: "updated" });
    expect(await readOceanGrid(env.DB, "waves", later(1))).not.toBeNull();
    expect(await readOceanGrid(env.DB, "wind", later(1))).not.toBeNull();
  });

  it("guards the first-write race when older requests finish after the newer publication", async () => {
    // Both archive writes finish before the delayed request's D1 insertion.
    let resume!: () => void;
    let archived!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    const ready = new Promise<void>((resolve) => { archived = resolve; });
    let count = 0;
    const slow = { ...env, RAW_ARTIFACTS: {
      async put(...args: Parameters<R2Bucket["put"]>) {
        const result = await env.RAW_ARTIFACTS.put(...args);
        if (++count === 2) archived();
        await blocked;
        return result;
      }
    } };
    const delayed = refreshOceanGrids(slow, start, sources(start));
    await ready;
    const next = later(360);
    try {
      expect(await refreshOceanGrids(env, next, sources(next))).toEqual({ waves: "updated", wind: "updated" });
    } finally {
      resume();
    }
    expect(await delayed).toEqual({ waves: "unchanged", wind: "unchanged" });
    for (const layer of ["waves", "wind"] as const) {
      expect((await readOceanGrid(env.DB, layer, next))?.fetchedAt).toBe(next.toISOString());
      expect((await env.RAW_ARTIFACTS.head(`raw/ocean/${layer}/latest.csv`))?.customMetadata?.fetchedAt)
        .toBe(next.toISOString());
    }
  });

  it("retries only the stale or missing layer until the next six-hour UTC cycle", async () => {
    const requests: string[] = [];
    const fetcher: SourceFetch = async (url) => {
      const waves = String(url).includes("ww3_global");
      requests.push(waves ? "waves" : "wind");
      if (!waves && requests.length === 2) throw new Error("wind offline");
      const cycle = String(url).includes("2026-12-30T00:00:00Z") ? later(360) : start;
      return sources(cycle)(url);
    };
    expect(await refreshDueOceanGrids(env, later(1), fetcher)).toEqual({ waves: "updated", wind: "failed" });
    expect(await refreshDueOceanGrids(env, later(10), fetcher)).toEqual({ waves: "unchanged", wind: "updated" });
    expect(await refreshDueOceanGrids(env, later(359), fetcher)).toEqual({ waves: "unchanged", wind: "unchanged" });
    expect(requests).toEqual(["waves", "wind", "wind"]);
    expect(await refreshDueOceanGrids(env, later(360), fetcher)).toEqual({ waves: "updated", wind: "updated" });
    expect(requests).toEqual(["waves", "wind", "wind", "waves", "wind"]);
  });

  it("fails independently without requests or exceptions if local storage is unavailable", async () => {
    let calls = 0;
    const provider: SourceFetch = async () => { calls++; return new Response("unreachable"); };
    const broken = new Proxy(env.DB, { get() { throw new Error("offline"); } });
    expect(await readOceanGrid(broken, "wind", start)).toBeNull();
    expect(await refreshDueOceanGrids({ ...env, DB: broken }, start, provider))
      .toEqual({ waves: "failed", wind: "failed" });
    expect(await refreshDueOceanGrids({ ...env, RAW_ARTIFACTS: {} as R2Bucket }, start, provider))
      .toEqual({ waves: "failed", wind: "failed" });
    expect(calls).toBe(0);
  });
});
