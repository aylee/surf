import {
  COAST_TIMEZONE, SWELL_OUTLOOK_DAYS, SwellOutlookSchema, swellFreshness,
  type SpotId, type SwellOutlook, type SwellOutlookDay
} from "@surf/contracts";
import { getOperationalObservedWaveSources, getSpotProfile } from "@surf/forecast-core";
import {
  bulletinUrl, fetchBulletin, GFS_CYCLE_MS, GFS_HOURS, GFS_POINTS, GfsSamples, type GfsPoint
} from "./adapters/gfs-wave";
import { withPublicFeedUserAgent } from "./adapters/http";
import type { SourceFetch } from "./adapters/types";
import { coastDay } from "./coast-projection";
import type { Env } from "./index";
import { localDateForTime, localDatePlusDays } from "./time";

type SwellEnv = Pick<Env, "DB" | "RAW_ARTIFACTS" | "SURF_USER_AGENT">;
type Stored = { issued_at: string; fetched_at: string; samples_json: string };
const HOUR = 3_600_000;

// Follow the break's existing regional reference order, skipping inshore
// instruments and validation-only stations. No interpolation to the beach.
export function swellPoint(spotId: SpotId) {
  for (const { stationId } of getOperationalObservedWaveSources(getSpotProfile(spotId))) {
    const point = GFS_POINTS.find((point) => point.id === stationId);
    if (point) return point;
  }
}

function stored(db: D1Database, point: GfsPoint) {
  return db.prepare("select issued_at, fetched_at, samples_json from swell_outlooks where station_id = ?")
    .bind(point.id).first<Stored>();
}

function decode(row: Stored | null, now: Date) {
  if (!row) return null;
  const { issued_at: issuedAt, fetched_at: fetchedAt } = row;
  const start = Date.parse(issuedAt);
  const fetched = Date.parse(fetchedAt);
  const freshness = swellFreshness(issuedAt, now);
  // Reader and publisher clocks can differ slightly. Never serve a future issue.
  if (freshness === "expired" || start % GFS_CYCLE_MS !== 0 || !(start <= fetched && fetched <= +now + 60_000) ||
      issuedAt !== new Date(start).toISOString() || fetchedAt !== new Date(fetched).toISOString()) return null;
  try {
    return { issuedAt, fetchedAt, start, freshness, samples: GfsSamples.parse(JSON.parse(row.samples_json)) };
  } catch {
    return null;
  }
}

// Store the entire issue. Rolling at Pacific midnight must not drop the
// newly visible last date, including across a daylight saving transition.
export async function readSwellOutlook(db: D1Database, spotId: SpotId, now: Date): Promise<SwellOutlook | null> {
  try {
    const point = swellPoint(spotId);
    if (!point) return null;
    const model = decode(await stored(db, point), now);
    if (!model) return null;
    const { issuedAt, fetchedAt, start, freshness, samples } = model;
    const today = localDateForTime(now.toISOString(), COAST_TIMEZONE);
    const days = Array.from({ length: SWELL_OUTLOOK_DAYS }, (_, i) => {
      const date = localDatePlusDays(today, i);
      const { hours } = coastDay(date);
      const day: SwellOutlookDay = { date, expectedSamples: hours.length, samples: 0, swellSamples: 0, peak: null };
      for (const at of hours) {
        const component = samples[(Date.parse(at) - start) / HOUR];
        if (component === undefined) continue; // outside this issue's valid interval
        day.samples++;
        if (component === null) continue; // no separate swell in this hour
        day.swellSamples++;
        if (!day.peak || component.heightFt > day.peak.heightFt) day.peak = { at, ...component };
      }
      return day;
    });
    return SwellOutlookSchema.parse({
      spotId, stationId: point.id, stationName: point.name, source: "NOAA GFS-Wave",
      sourceUrl: bulletinUrl(point, issuedAt), issuedAt, fetchedAt, freshness,
      validFrom: issuedAt, validThrough: new Date(start + GFS_HOURS * HOUR).toISOString(),
      timezone: COAST_TIMEZONE, days
    });
  } catch {
    return null;
  }
}

async function refreshPoint(env: SwellEnv, point: GfsPoint, now: Date, fetcher: SourceFetch) {
  try {
    const prior = await stored(env.DB, point);
    // A delayed invocation may carry a clock older than the last completed
    // refresh, even for the same issue. Never move either clock backwards.
    // A malformed clock must not pin an unreadable row indefinitely.
    if (prior && Date.parse(prior.fetched_at) > +now && decode(prior, new Date(prior.fetched_at))) return "unchanged";
    const current = decode(prior, now);
    // The complete station files generally arrive a little over five hours
    // after analysis. Try the prior cycle once if publication is in progress.
    const candidate = Math.floor((+now - 5 * HOUR) / GFS_CYCLE_MS) * GFS_CYCLE_MS;
    const started = Date.now();
    for (const start of [candidate, candidate - GFS_CYCLE_MS]) {
      if (current && current.start >= start) return "unchanged";
      const issuedAt = new Date(start).toISOString();
      const bulletin = await fetchBulletin(point, issuedAt, fetcher);
      if (!bulletin) continue;
      const fetchedAt = now.toISOString();
      const archived = await env.RAW_ARTIFACTS.put(`raw/ocean/gfs-wave/${point.id}/latest.bull`, bulletin.text, {
        onlyIf: { uploadedBefore: new Date(started + 1) },
        httpMetadata: { contentType: "text/plain" },
        customMetadata: { sourceUrl: bulletin.url, issuedAt, fetchedAt }
      });
      if (!archived) return "unchanged";
      // A slow fetch must not replace a concurrent publication. Compare
      // against the exact prior version, including when repairing a bad row.
      const result = await env.DB.prepare(
        `insert into swell_outlooks (station_id, issued_at, fetched_at, samples_json)
           values (?, ?, ?, ?)
         on conflict(station_id) do update set issued_at = excluded.issued_at,
           fetched_at = excluded.fetched_at, samples_json = excluded.samples_json
         where swell_outlooks.issued_at = ? and swell_outlooks.fetched_at = ?`
      ).bind(point.id, issuedAt, fetchedAt, JSON.stringify(bulletin.samples),
        prior?.issued_at ?? null, prior?.fetched_at ?? null).run();
      if (!result.success) return "failed";
      return result.meta.changes === 1 ? "updated" : "unchanged";
    }
    return "failed";
  } catch {
    return "failed";
  }
}

export async function refreshDueSwell(env: SwellEnv, now: Date, fetcher: SourceFetch = globalThis.fetch.bind(globalThis)) {
  const request = withPublicFeedUserAgent(fetcher, env.SURF_USER_AGENT);
  const results = await Promise.all(GFS_POINTS.map((point) => refreshPoint(env, point, now, request)));
  return {
    updated: results.filter((result) => result === "updated").length,
    failed: results.filter((result) => result === "failed").length
  };
}
