/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from "cloudflare:workers";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GFS_POINTS } from "./adapters/gfs-wave";
import type { SourceFetch } from "./adapters/types";
import { readSwellOutlook, refreshDueSwell, swellPoint } from "./swell-outlook";
import { bulletin } from "./test/gfs-wave";

const hour = 3_600_000;
const issue = "2026-12-29T12:00:00.000Z";
const after = (hours: number) => new Date(Date.parse(issue) + hours * hour);
const spot = "obsf-central";
const sources = (cycle: string, fields?: (i: number) => string[]): SourceFetch => async (url) =>
  new Response(bulletin(GFS_POINTS.find((s) => String(url).includes(s.id))!, cycle, fields));

describe("independent GFS-Wave cycles", () => {
  beforeEach(async () => {
    await env.DB.prepare("delete from swell_outlooks").run();
    await env.RAW_ARTIFACTS.delete(GFS_POINTS.map((p) => "raw/ocean/gfs-wave/" + p.id + "/latest.bull"));
  });

  it("reuses four representative model points for all breaks and skips already published issues", async () => {
    const fetched = vi.fn(sources(issue));
    expect(await refreshDueSwell(env, after(6), fetched)).toEqual({ updated: 4, failed: 0 });
    expect(await refreshDueSwell(env, after(8), fetched)).toEqual({ updated: 0, failed: 0 });
    expect(fetched).toHaveBeenCalledTimes(4);
    expect(new Headers(fetched.mock.calls[0]![1]?.headers).get("User-Agent")).toBeTruthy();
    const points = Object.fromEntries(NORCAL_SPOTS.map(({ id }) => [id, swellPoint(id)?.id]));
    expect(points).toEqual({
      "obsf-north": "46026", "obsf-central": "46026", "obsf-south": "46026",
      "rodeo-beach": "46026", stinson: "46013", bolinas: "46013",
      "fort-point": "46026", rockaway: "46012", "sharp-park": "46012",
      "princeton-jetty": "46012", mavericks: "46012",
      "linda-mar": "46012", montara: "46012", "poplar-beach": "46012", pescadero: "46012",
      "steamer-lane": "46042", cowells: "46042", jacks: "46042", "pleasure-point": "46042"
    });
    const raw = await env.RAW_ARTIFACTS.get("raw/ocean/gfs-wave/46026/latest.bull");
    expect(raw?.customMetadata?.issuedAt).toBe(issue);
    expect(await raw?.text()).toEqual(bulletin(GFS_POINTS[0], issue));
    expect(await env.DB.prepare("select count(*) from swell_outlooks").first("count(*)")).toBe(4);
  });

  it("keeps a whole partition, exposes a wind-only day, then rolls into partial and missing dates", async () => {
    const fetcher = sources(issue, (i) => i >= 20 && i < 44 ? ["* 2.00 5.1 91"]
      : i === 19 ? ["* 3.80 8.5 93", "2.80 16.2 132", "1.20 19.1 310"]
      : ["1.90 13.3 91"]);
    await refreshDueSwell(env, after(6), fetcher);
    const first = await readSwellOutlook(env.DB, spot, after(9));
    expect(first).toMatchObject({
      issuedAt: issue, validThrough: "2027-01-14T12:00:00.000Z", freshness: "fresh", stationId: "46026"
    });
    expect(first!.days).toHaveLength(16);
    expect(first!.days[0]).toEqual({
      date: "2026-12-29", samples: 20, expectedSamples: 24, swellSamples: 20,
      peak: { at: "2026-12-30T07:00:00.000Z", heightFt: 2.8 / 0.3048, periodSec: 16.2, directionDeg: 312 }
    });
    expect(first!.days[1]).toMatchObject({ samples: 24, swellSamples: 0, peak: null });
    expect(first!.days.at(-1)).toMatchObject({ date: "2027-01-13", samples: 24 });
    const midnight = await readSwellOutlook(env.DB, spot, after(20));
    expect(midnight?.freshness).toBe("late");
    expect(midnight?.days.at(-1)).toMatchObject({ date: "2027-01-14", samples: 5 });
    expect(await readSwellOutlook(env.DB, spot, after(37))).toBeNull();
    expect(await readSwellOutlook(env.DB, spot, after(3))).toBeNull();
    const older = "2027-01-02T06:00:00.000Z";
    await refreshDueSwell(env, new Date("2027-01-02T12:30Z"), sources(older));
    const late = await readSwellOutlook(env.DB, spot, new Date("2027-01-03T09:00Z"));
    expect(late?.days.at(-1)).toMatchObject({ date: "2027-01-18", samples: 0, swellSamples: 0, peak: null });
  });

  it.each([["2027-03-14", 23], ["2027-11-07", 25]] as const)(
    "counts real hours on %s", async (date, count) => {
      const now = new Date(date + "T09:00:00Z");
      await refreshDueSwell(env, now, sources(date + "T00:00:00.000Z"));
      const day = (await readSwellOutlook(env.DB, spot, now))?.days[0];
      expect(day).toMatchObject({ date, samples: count, expectedSamples: count, swellSamples: count });
    }
  );

  it("tolerates slight fetch skew and repairs an issue dated after its own fetch", async () => {
    const now = after(6);
    await refreshDueSwell(env, now, sources(issue));
    expect((await readSwellOutlook(env.DB, spot, new Date(+now - 1)))?.issuedAt).toBe(issue);
    expect(await readSwellOutlook(env.DB, spot, new Date(+now - 61_000))).toBeNull();
    await env.DB.prepare("update swell_outlooks set issued_at = '2099-01-01T00:00:00.000Z' where station_id = '46026'").run();
    expect(await readSwellOutlook(env.DB, spot, now)).toBeNull();
    expect(await refreshDueSwell(env, after(7), sources(issue))).toEqual({ updated: 1, failed: 0 });
    expect((await readSwellOutlook(env.DB, spot, after(7)))?.issuedAt).toBe(issue);
  });

  it("does not let an earlier refresh that finishes last replace a newer issue", async () => {
    // Delay the first group after reading its empty cache. R2 accepts both
    // writes here so this specifically exercises D1's conditional update.
    let release!: () => void, entered!: () => void;
    const allStarted = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const first: SourceFetch = async (url, init) => {
      if (++calls === GFS_POINTS.length) entered();
      await pending;
      return sources(issue)(url, init);
    };
    const accepted = await env.RAW_ARTIFACTS.put("test-accepted-bulletin", "test");
    if (!accepted) throw new Error("Missing archive fixture");
    const testEnv = { ...env, RAW_ARTIFACTS: { put: async () => accepted } };
    const earlier = refreshDueSwell(testEnv, after(6), first);
    await allStarted;
    const newer = after(6).toISOString();
    expect(await refreshDueSwell(testEnv, after(12), sources(newer))).toEqual({ updated: 4, failed: 0 });
    release();
    expect(await earlier).toEqual({ updated: 0, failed: 0 });
    expect((await readSwellOutlook(env.DB, spot, after(13)))?.issuedAt).toBe(newer);
  });

  it("uses a previous issue on publication lag and isolates failures and stale refresh attempts", async () => {
    const delayed = vi.fn<SourceFetch>(async (url, init) => String(url).includes("t18z")
      ? new Response("not ready", { status: 404 }) : sources(issue)(url, init));
    expect(await refreshDueSwell(env, after(11), delayed)).toEqual({ updated: 4, failed: 0 });
    expect(delayed).toHaveBeenCalledTimes(8);
    const newer = after(6).toISOString();
    const partial: SourceFetch = async (url, init) => String(url).includes("46026")
      ? new Response("bad cycle") : sources(newer)(url, init);
    expect(await refreshDueSwell(env, after(12), partial)).toEqual({ updated: 3, failed: 1 });
    expect((await readSwellOutlook(env.DB, spot, after(12)))?.issuedAt).toBe(issue);
    expect((await readSwellOutlook(env.DB, "bolinas", after(12)))?.issuedAt).toBe(newer);
    expect(await refreshDueSwell(env, after(7), sources(issue))).toEqual({ updated: 0, failed: 0 });
    const offline = { ...env, RAW_ARTIFACTS: { put: async () => { throw new Error("offline"); } } };
    expect(await refreshDueSwell(offline, after(13), sources(newer))).toEqual({ updated: 0, failed: 1 });
    expect(await refreshDueSwell(env, after(13), sources(newer))).toEqual({ updated: 1, failed: 0 });
    expect((await env.RAW_ARTIFACTS.list({ prefix: "raw/ocean/gfs-wave/" })).objects).toHaveLength(4);
    await env.DB.prepare("update swell_outlooks set samples_json = '[]' where station_id = '46026'").run();
    expect(await readSwellOutlook(env.DB, spot, after(13))).toBeNull();
    expect(await refreshDueSwell(env, after(14), sources(newer))).toEqual({ updated: 1, failed: 0 });
  });
});
