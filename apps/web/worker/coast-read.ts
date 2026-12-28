import {
  ageAlertCheck,
  ageRegionalSwell,
  ageSourceFreshness,
  currentWaveState,
  COAST_TIMEZONE,
  CoastSpotSchema,
  CoastWindowSchema,
  ForecastHazardSchema,
  SourceFreshnessSchema,
  WaveObservationSummarySchema,
  WaveProvenanceSchema,
  WindowResolutionSchema,
  timestampAgeMinutes,
  type CoastResponse,
  type CoastSpot
} from "@surf/contracts";
import { z } from "zod";
import { shoreZones } from "./adapters/nws";
import { CDIP_MOP_SOURCE_ID } from "./adapters/cdip-mop";
import { readCoastAlerts } from "./forecast";
import { FORECAST_READ_MODEL_SCHEMA_VERSION } from "./forecast-read-model";
import { forecastDisplayHorizonEnd, stableHourlyForecastTimes } from "./time";

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_FIELDS = [
  "forecastAt", "waveHeightFt", "peakPeriodSec", "primaryDirectionDeg",
  "windSpeedKt", "windGustKt", "windDirectionDeg", "tideFt", "tideTrend",
  "surfaceCondition", "weatherSummary", "waveState", "regionalSwell", "confidence",
  "sourceFreshnessMinutes", "sourceFreshness", "activeCapabilities"
] as const;
const EVIDENCE_FIELDS = ["waveProvenance", "resolution"] as const;
const instant = z.iso.datetime({ offset: true });
const SourceWindowSchema = z.object({
  sourceFreshness: z.array(SourceFreshnessSchema).nullable(),
  activeCapabilities: z.array(z.string()).nullable()
});

const EvidenceWindowSchema = z.object({
  forecastAt: instant,
  waveProvenance: WaveProvenanceSchema.nullable(),
  resolution: WindowResolutionSchema.nullable()
});

type CoastEvidence = {
  windows: Array<z.infer<typeof EvidenceWindowSchema> & {
    sourceFreshness: z.infer<typeof SourceFreshnessSchema>[] | null
  }>;
  observations: z.infer<typeof WaveObservationSummarySchema>[];
};

type CoastRow = {
  spot_id: string;
  generation_id: string;
  generated_at: string;
  schema_version: number;
  document_spot_id: string | null;
  document_generated_at: string | null;
  document_interval: string | null;
  window_type: string | null;
  samples: string;
  hazards: string | null;
  alert_check: string | null;
  sun_phases: string | null;
  tide_events: string;
  local_tide_events: string;
  observations: string;
};

export function coastDay(date: string) {
  // Noon UTC is always on this Pacific date. Reuse ingestion's complete-date
  // clock so spring gaps and fall folds agree with materialized rows.
  const hours = stableHourlyForecastTimes(new Date(`${date}T12:00:00Z`), 24, COAST_TIMEZONE);
  const startAt = hours[0];
  const endAt = forecastDisplayHorizonEnd(hours, "1h");
  if (!startAt || !endAt) throw new Error("Pacific forecast day is unavailable");
  return { startAt, endAt, hours };
}

function sourceClock(source?: z.infer<typeof SourceFreshnessSchema>) {
  if (!source?.updatedAt || !source.expectedCadenceMinutes) return;
  const { updatedAt, expectedCadenceMinutes, graceMinutes } = source;
  return { updatedAt, expectedCadenceMinutes, graceMinutes: graceMinutes ?? undefined };
}

function emptySpot(
  spotId: string,
  hours: string[],
  status: "missing" | "invalid"
): CoastSpot {
  return {
    spotId,
    generationId: null,
    generatedAt: null,
    status,
    windows: [],
    missingForecastAts: hours,
    hazards: [],
    alertCheck: null,
    sunPhases: null,
    tideEvents: []
  };
}

function parseJson(value: string | null, fallback: unknown = null): unknown {
  return value === null ? fallback : JSON.parse(value);
}

export async function readCoast(options: {
  db: D1Database;
  spotIds: readonly string[];
  date: string;
  now: Date;
  range?: { startAt: string; endAt: string };
  includeEvidence?: boolean;
}): Promise<{ coast: CoastResponse; evidenceBySpot: Map<string, CoastEvidence> }> {
  const { db, spotIds, date, now, includeEvidence } = options;
  const { startAt, endAt, hours: dayHours } = coastDay(date);
  const range = options.range ?? { startAt, endAt };
  const hours = dayHours.filter((at) => at >= range.startAt && at < range.endAt);
  const hourSet = new Set(hours);
  const evidenceBySpot = new Map<string, CoastEvidence>();

  // Parse each selected hourly document once in SQLite. Inlining this CTE
  // repeats validation and parsing for the windows, tides and other projections.
  const fields = includeEvidence ? [...WINDOW_FIELDS, ...EVIDENCE_FIELDS] : WINDOW_FIELDS;
  const values = fields.map((field) => `'${field}', json_extract(sample.value, '$.${field}')`);
  const readModels = db.prepare(
    `with request as (select julianday(?) as starts, julianday(?) as ends, ? as local_date),
       models as materialized (
         select spot_id, generation_id, generated_at, schema_version,
           case when json_valid(forecast_json) then jsonb(forecast_json) else '{}' end as doc
         from forecast_read_models
         where interval = '1h' and spot_id in (select value from json_each(?))
       )
       select spot_id, generation_id, generated_at, schema_version,
         json_extract(doc, '$.spot.id') as document_spot_id,
         json_extract(doc, '$.generatedAt') as document_generated_at,
         json_extract(doc, '$.interval') as document_interval,
         json_type(doc, '$.windows') as window_type,
         (select json_group_array(json(projected)) from (
           select json_object(${values.join(", ")}) as projected
           from json_each(doc, '$.windows') as sample
           where sample.type = 'object'
             and julianday(json_extract(sample.value, '$.forecastAt')) >= request.starts
             and julianday(json_extract(sample.value, '$.forecastAt')) < request.ends
           limit 26
         )) as samples,
         json_extract(doc, '$.hazards') as hazards,
         json_extract(doc, '$.alertCheck') as alert_check,
         (select date.value from json_each(doc, '$.sunPhases') as date
           where date.type = 'object' and json_extract(date.value, '$.localDate') = request.local_date
           limit 1) as sun_phases,
         (select json_group_array(json(event.value)) from json_each(doc, '$.tideEvents') as event
           where event.type = 'object'
             and julianday(json_extract(event.value, '$.eventAt')) >= request.starts
             and julianday(json_extract(event.value, '$.eventAt')) < request.ends) as tide_events,
         (select json_group_array(json(event.value)) from json_each(doc, '$.localTideEvents') as event
           where event.type = 'object'
             and julianday(json_extract(event.value, '$.eventAt')) >= request.starts
             and julianday(json_extract(event.value, '$.eventAt')) < request.ends) as local_tide_events,
         ${includeEvidence
           ? "coalesce(json_extract(doc, '$.observations'), json_array(json_extract(doc, '$.observation')))"
           : "'[]'"} as observations
       from models cross join request`
  ).bind(range.startAt, range.endAt, date, JSON.stringify(spotIds)).all<CoastRow>();
  const [{ results }, currentAlerts] = await Promise.all([
    readModels,
    readCoastAlerts(db, spotIds, range, now).catch((error) => {
      console.error(JSON.stringify({
        event: "coast_alerts_lookup_failed",
        errorName: error instanceof Error ? error.name : "UnknownError"
      }));
      return null;
    })
  ]);

  const byId = new Map(results.map((row) => [row.spot_id, row]));
  const spots = spotIds.map((spotId): CoastSpot => {
    const latest = currentAlerts?.[spotId];
    const withLatestAlerts = (spot: CoastSpot): CoastSpot => {
      if (latest && (latest.alertCheck.status !== "unknown" || latest.hazards.length > 0)) {
        const hazards = latest.hazards.flatMap((hazard) => {
          const parsed = ForecastHazardSchema.safeParse(hazard);
          return parsed.success ? [parsed.data] : [];
        });
        return {
          ...spot,
          hazards,
          alertCheck: hazards.length < latest.hazards.length
            ? { ...latest.alertCheck, status: "failed" }
            : latest.alertCheck
        };
      }
      const zone = shoreZones.get(spotId);
      if (currentAlerts === null || (zone && spot.alertCheck?.status === "succeeded" &&
          spot.alertCheck.shoreZone !== zone)) {
        return {
          ...spot,
          alertCheck: { status: "unknown", freshness: "late", checkedAt: null, freshnessMinutes: null }
        };
      }
      return spot;
    };
    const row = byId.get(spotId);
    if (!row) return withLatestAlerts(emptySpot(spotId, hours, "missing"));
    try {
      if (row.schema_version !== FORECAST_READ_MODEL_SCHEMA_VERSION ||
          !row.generation_id || row.document_spot_id !== spotId ||
          row.document_generated_at !== row.generated_at ||
          (row.document_interval !== null && row.document_interval !== "1h") ||
          row.window_type !== "array") {
        return withLatestAlerts(emptySpot(spotId, hours, "invalid"));
      }
      const rawWindows = z.array(z.record(z.string(), z.unknown())).max(25).parse(parseJson(row.samples));
      const sourcesByTime = new Map<string, z.infer<typeof SourceFreshnessSchema>[] | null>();
      const windows = rawWindows.map((raw) => {
        const sourceWindow = SourceWindowSchema.parse(raw);
        const sources = sourceWindow.sourceFreshness?.map((source) => {
          // A malformed optional clock invalidates that input's freshness, not the whole day.
          if (source.updatedAt !== null && !instant.safeParse(source.updatedAt).success) {
            return { ...source, updatedAt: null, freshnessMinutes: null, status: "missing" as const };
          }
          return ageSourceFreshness(source, now);
        }) ?? null;
        const ages = sources?.flatMap((source) =>
          source.freshnessMinutes === null ||
          (source.capability === "observed_wave" && !sourceWindow.activeCapabilities?.includes("observed_wave"))
            ? []
            : [source.freshnessMinutes]
        ) ?? [];
        const waveSource = sources?.find(({ capability }) =>
          capability === "forecast_wave_nearshore" || capability === "forecast_wave_offshore"
        );
        const windSource = sources?.find(({ capability }) => capability === "wind");
        const tideSource = sources?.find(({ capability }) => capability === "tide");
        const window = CoastWindowSchema.parse({
          ...raw,
          sourceClocks: {
            wave: sourceClock(waveSource),
            wind: sourceClock(windSource),
            tide: sourceClock(tideSource)
          },
          sourceStatus: {
            wave: waveSource?.status ?? "unknown",
            wind: windSource?.status ?? "unknown",
            tide: tideSource?.status ?? "unknown"
          }
        });
        const forecastAt = new Date(window.forecastAt).toISOString();
        sourcesByTime.set(forecastAt, sources);
        return {
          ...window,
          forecastAt,
          waveState: currentWaveState(window.waveState, forecastAt, waveSource?.sourceId === CDIP_MOP_SOURCE_ID &&
            waveSource.status === "fresh" && !!window.sourceClocks?.wave),
          regionalSwell: window.regionalSwell ? ageRegionalSwell(window.regionalSwell, now) : null,
          sourceFreshnessMinutes: ages.length > 0 ? Math.max(...ages) : window.sourceFreshnessMinutes
        };
      }).sort((a, b) => a.forecastAt.localeCompare(b.forecastAt));
      const seen = new Set(windows.map((window) => window.forecastAt));
      if (seen.size !== windows.length || windows.some((window) => !hourSet.has(window.forecastAt))) {
        return withLatestAlerts(emptySpot(spotId, hours, "invalid"));
      }
      const spot = CoastSpotSchema.parse({
        spotId,
        generationId: row.generation_id,
        generatedAt: row.generated_at,
        status: windows.length ? "available" : "missing",
        windows,
        missingForecastAts: hours.filter((at) => !seen.has(at)),
        hazards: parseJson(row.hazards, []),
        alertCheck: parseJson(row.alert_check),
        sunPhases: parseJson(row.sun_phases),
        tideEvents: parseJson(row.tide_events, []),
        localTideEvents: parseJson(row.local_tide_events, [])
      });
      const startMs = Date.parse(range.startAt);
      const endMs = Date.parse(range.endAt);
      spot.hazards = spot.hazards.filter(({ startsAt, endsAt }) =>
        (startsAt === null || Date.parse(startsAt) < endMs) &&
        (endsAt === null || Date.parse(endsAt) > startMs)
      );
      if (spot.alertCheck) spot.alertCheck = ageAlertCheck(spot.alertCheck, now);
      if (includeEvidence) {
        const observations = z.array(WaveObservationSummarySchema.nullable())
          .parse(parseJson(row.observations, []))
          .filter((item) => item !== null)
          .slice(0, 8)
          .map((item) => ({
            ...item,
            sourceFreshnessMinutes: timestampAgeMinutes(item.observedAt, now) ?? item.sourceFreshnessMinutes
          }));
        evidenceBySpot.set(spotId, {
          observations,
          windows: rawWindows.map((raw) => {
            const item = EvidenceWindowSchema.parse(raw);
            const forecastAt = new Date(item.forecastAt).toISOString();
            return {
              ...item,
              forecastAt,
              sourceFreshness: sourcesByTime.get(forecastAt) ?? null
            };
          })
        });
      }
      return withLatestAlerts(spot);
    } catch {
      return withLatestAlerts(emptySpot(spotId, hours, "invalid"));
    }
  });
  return {
    coast: { date, timezone: COAST_TIMEZONE, interval: "1h", startAt, endAt, spots },
    evidenceBySpot
  };
}

export function coastalRange(at: string, hours: number) {
  const startAt = new Date(at).toISOString();
  return { startAt, endAt: new Date(Date.parse(startAt) + hours * HOUR_MS).toISOString() };
}
