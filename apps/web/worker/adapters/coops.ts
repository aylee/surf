import type { SpotId } from "@surf/contracts";
import type { NorcalSpotProfile } from "@surf/forecast-core";
import type { AdapterOutcome, AdapterStatus, SourceCaveat, SourceFetch } from "./types";
import { combineStatus, errorMessage } from "./types";
import { boundedText } from "../request-body";
import { DISPLAY_HORIZON_HOURS } from "../time";

export type TideTrend = "rising" | "falling" | "steady" | "unknown";

export type TidePredictionRow = {
  spotId: SpotId;
  stationId: string;
  forecastAt: string;
  tideFtMllw: number;
  tideTrend: TideTrend;
};

export type TideEventRow = {
  spotId: SpotId;
  stationId: string;
  eventAt: string;
  tideFtMllw: number;
  eventType: "high" | "low";
};

type CoopsPrediction = {
  t?: unknown;
  v?: unknown;
  type?: unknown;
};

type CoopsResponse = {
  predictions?: CoopsPrediction[];
  error?: { message?: unknown } | string;
};

export type CoopsTideMetadata = {
  stationIds: string[];
  requestUrls: string[];
  rowCountByStation: Record<string, number>;
  eventCountByStation: Record<string, number>;
  windowStart: string;
  windowEnd: string;
};

export const COOPS_TIDE_SOURCE_ID = "coops:tide-predictions";
// CO-OPS tide predictions are precomputed astronomical tables: the data does
// not change between fetches, so the declared cadence tracks fetch recency
// (ingest health), not provider updates. The scheduled ingest is hourly; a
// full day of missed fetches plus grace marks the source late.
export const COOPS_TIDE_EXPECTED_CADENCE_MINUTES = 1440;
export const COOPS_TIDE_GRACE_MINUTES = 360;

const COOPS_DATAGETTER_URL = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";

function coopsDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}${month}${day} ${hour}:${minute}`;
}

const HOUR = 3600000;
const STEP = 6 * 60000;
const hourStart = (date: Date) => Math.floor(date.getTime() / HOUR) * HOUR;

function tideUrl(stationId: string, start: Date, end: Date, interval: "6" | "hilo"): string {
  const params = new URLSearchParams({
    begin_date: coopsDate(start),
    end_date: coopsDate(end),
    station: stationId,
    product: "predictions",
    datum: "MLLW",
    time_zone: "gmt",
    interval,
    units: "english",
    application: "surf",
    format: "json"
  });

  return `${COOPS_DATAGETTER_URL}?${params.toString()}`;
}

export function buildCoopsTidePredictionsUrl(stationId: string, start: Date, end: Date): string {
  // Fetch both neighbors of every top-of-hour sample, including the current hour.
  return tideUrl(stationId, new Date(hourStart(start) - STEP), new Date(hourStart(end) + STEP), "6");
}

export function buildCoopsTideEventsUrl(stationId: string, start: Date, end: Date): string {
  return tideUrl(stationId, start, end, "hilo");
}

function parseCoopsTime(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const normalized = value.trim().replace(" ", "T");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?$/.test(normalized)) return null;
  const date = new Date(normalized.endsWith("Z") ? normalized : `${normalized}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 16) !== normalized.slice(0, 16)) return null;
  return date.toISOString();
}

function parseCoopsHeightFt(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

function trendFor(time: number, values: ReadonlyMap<number, number | null>): TideTrend {
  const before = values.get(time - STEP);
  const current = values.get(time);
  const after = values.get(time + STEP);
  if (current == null || before == null || after == null) return "unknown";
  if (before < current && current < after) return "rising";
  if (before > current && current > after) return "falling";
  return "steady";
}

function coopsErrorMessage(payload: CoopsResponse): string | null {
  if (typeof payload.error === "string") return payload.error;
  if (payload.error && typeof payload.error.message === "string") return payload.error.message;
  return null;
}

const COOPS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readPredictions(fetcher: SourceFetch, url: string): Promise<CoopsPrediction[]> {
  const response = await fetcher(url, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("HTTP " + response.status);
  }
  const payload = JSON.parse(await boundedText(response, COOPS_MAX_RESPONSE_BYTES)) as CoopsResponse;
  const apiError = coopsErrorMessage(payload);
  if (apiError) throw new Error(apiError);
  if (!Array.isArray(payload.predictions)) throw new Error("Missing predictions array");
  return payload.predictions;
}

function hourlyRows(
  predictions: CoopsPrediction[],
  stationId: string,
  start: Date,
  end: Date,
  caveats: SourceCaveat[]
): Array<Omit<TidePredictionRow, "spotId">> {
  const values = new Map<number, number | null>();
  for (const prediction of predictions) {
    const forecastAt = parseCoopsTime(prediction?.t);
    const tideFtMllw = parseCoopsHeightFt(prediction?.v);
    const time = forecastAt ? Date.parse(forecastAt) : NaN;
    if (!forecastAt || time % STEP !== 0 || tideFtMllw === null) {
      caveats.push({
        code: "coops_invalid_prediction",
        message: `Skipped a malformed CO-OPS tide prediction for ${stationId}.`
      });
      continue;
    }
    if (values.has(time) && values.get(time) !== tideFtMllw) {
      values.set(time, null);
      caveats.push({ code: "coops_conflicting_height", message: "Conflicting CO-OPS heights at " + forecastAt });
    } else values.set(time, tideFtMllw);
  }
  return [...values.entries()].sort(([a], [b]) => a - b).flatMap(([time, tideFtMllw]) => {
    if (tideFtMllw === null || time % HOUR !== 0 ||
        time < hourStart(start) || time > hourStart(end)) return [];
    return [{
      stationId,
      forecastAt: new Date(time).toISOString(),
      tideFtMllw,
      tideTrend: trendFor(time, values)
    }];
  });
}

function stationEvents(
  predictions: CoopsPrediction[],
  stationId: string,
  caveats: SourceCaveat[]
): Array<Omit<TideEventRow, "spotId">> {
  type Event = Omit<TideEventRow, "spotId">;
  const events = new Map<string, Event | null>();
  for (const prediction of predictions) {
    const eventAt = parseCoopsTime(prediction?.t);
    const tideFtMllw = parseCoopsHeightFt(prediction?.v);
    const eventType = prediction?.type === "H" ? "high" : prediction?.type === "L" ? "low" : null;
    if (!eventAt || tideFtMllw === null || !eventType) {
      caveats.push({
        code: "coops_invalid_tide_event",
        message: "Skipped a malformed CO-OPS high/low prediction for " + stationId
      });
      continue;
    }
    const prior = events.get(eventAt);
    if (prior === null) continue;
    if (prior && (prior.eventType !== eventType || prior.tideFtMllw !== tideFtMllw)) {
      caveats.push({ code: "coops_conflicting_turn", message: "Conflicting turns for " + stationId + " at " + eventAt });
      events.set(eventAt, null);
      continue;
    }
    events.set(eventAt, { stationId, eventAt, tideFtMllw, eventType });
  }
  return [...events.values()].filter((e): e is Event => e !== null)
    .sort((a, b) => a.eventAt.localeCompare(b.eventAt));
}

export async function fetchCoopsTidePredictionsForSpots(
  spots: NorcalSpotProfile[],
  options: {
    fetcher?: SourceFetch;
    now?: Date;
    horizonHours?: number;
    horizonEndAt?: string;
  } = {}
): Promise<AdapterOutcome<TidePredictionRow, CoopsTideMetadata> & { events: TideEventRow[] }> {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? new Date();
  const start = new Date(now);
  const explicitEndMs = options.horizonEndAt === undefined
    ? null
    : Date.parse(options.horizonEndAt);
  if (
    explicitEndMs !== null &&
    (!Number.isFinite(explicitEndMs) || explicitEndMs <= now.getTime())
  ) {
    throw new Error("CO-OPS horizonEndAt must be a valid instant after now");
  }
  const end = explicitEndMs === null
    ? new Date(now.getTime() + (options.horizonHours ?? DISPLAY_HORIZON_HOURS) * HOUR)
    : new Date(explicitEndMs);
  const stationIds = [
    ...new Set(spots.flatMap(({ sourceMap: { coopsTide: tide } }) => tide.localSubordinateStation
      ? [tide.stationId, tide.localSubordinateStation.stationId] : [tide.stationId]))
  ].sort();
  const rows: TidePredictionRow[] = [];
  const events: TideEventRow[] = [];
  const caveats: SourceCaveat[] = [];
  const errors: string[] = [];
  const requestUrls: string[] = [];
  const rowCountByStation: Record<string, number> = {};
  const eventCountByStation: Record<string, number> = {};
  const statuses: AdapterStatus[] = [];

  for (const stationId of stationIds) {
    const reference = spots.filter(({ sourceMap }) => sourceMap.coopsTide.stationId === stationId);
    const local = spots.filter(({ sourceMap }) => sourceMap.coopsTide.localSubordinateStation?.stationId === stationId);
    // Subordinates publish high and low predictions only. Keep those turns
    // independent of the reference curve, even when the two times coincide.
    const curveUrl = reference.length ? buildCoopsTidePredictionsUrl(stationId, start, end) : null;
    const turnUrl = buildCoopsTideEventsUrl(stationId, start, end);
    if (curveUrl) requestUrls.push(curveUrl);
    requestUrls.push(turnUrl);
    const [curve, turns] = await Promise.allSettled([
      curveUrl ? readPredictions(fetcher, curveUrl) : null,
      readPredictions(fetcher, turnUrl)
    ]);
    if (curve.status === "rejected") {
      rowCountByStation[stationId] = 0;
      errors.push("CO-OPS " + stationId + ": " + errorMessage(curve.reason));
      statuses.push("failure");
    } else if (curve.value) {
      const samples = hourlyRows(curve.value, stationId, start, end, caveats);
      rowCountByStation[stationId] = samples.length;
      if (!samples.length) {
        caveats.push({ code: "coops_empty_predictions", message: "No usable predictions for " + stationId });
      }
      statuses.push(samples.length ? "success" : "failure");
      for (const spot of reference) rows.push(...samples.map((row) => ({ ...row, spotId: spot.id })));
    }
    if (turns.status === "rejected") {
      eventCountByStation[stationId] = 0;
      statuses.push("partial");
      caveats.push({
        code: "coops_tide_events_unavailable",
        message: "CO-OPS " + stationId + " high/low predictions: " + errorMessage(turns.reason)
      });
      continue;
    }
    const before = caveats.length;
    const predictions = stationEvents(turns.value, stationId, caveats);
    eventCountByStation[stationId] = predictions.length;
    if (!predictions.length && end.getTime() - start.getTime() >= 24 * HOUR) {
      caveats.push({ code: "coops_tide_events_unavailable", message: "No high/low predictions for " + stationId });
    }
    statuses.push(caveats.length === before ? "success" : "partial");
    for (const spot of [...reference, ...local]) {
      events.push(...predictions.map((event) => ({ ...event, spotId: spot.id })));
    }
  }

  if (stationIds.length === 0) {
    caveats.push({ code: "coops_no_station_mapping", message: "No v1 spots have CO-OPS tide station mappings." });
  }

  const status = rows.length === 0 ? "failure" : combineStatus(statuses);
  return {
    sourceId: COOPS_TIDE_SOURCE_ID,
    provider: "NOAA CO-OPS",
    capabilities: ["tide"],
    status,
    rows,
    events,
    caveats,
    errors,
    fetchedAt: new Date().toISOString(),
    metadata: {
      stationIds,
      requestUrls,
      rowCountByStation,
      eventCountByStation,
      windowStart: start.toISOString(),
      windowEnd: end.toISOString()
    }
  };
}
