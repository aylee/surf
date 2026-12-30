import { COAST_TIMEZONE, type ForecastResponse } from "@surf/contracts";
import { forecastDisplayHorizonEnd, localDateForTime, stableHourlyForecastTimes } from "./time";

const WINDOW_FIELDS = [
  "forecastAt", "waveHeightFt", "peakPeriodSec", "primaryDirectionDeg",
  "windSpeedKt", "windGustKt", "windDirectionDeg", "tideFt", "tideTrend",
  "surfaceCondition", "weatherSummary", "waveState", "regionalSwell", "confidence",
  "sourceFreshnessMinutes", "sourceFreshness", "activeCapabilities"
] as const;
const EVIDENCE_FIELDS = ["waveProvenance", "resolution"] as const;

type CoastRow = {
  projected: number;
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

function dayClock(date: string) {
  // Noon UTC is always on this Pacific date. Reuse ingestion's complete-date
  // clock so spring gaps and fall folds agree with materialized rows.
  const hours = stableHourlyForecastTimes(new Date(`${date}T12:00:00Z`), 24, COAST_TIMEZONE);
  const startAt = hours[0];
  const endAt = forecastDisplayHorizonEnd(hours, "1h");
  if (!startAt || !endAt) throw new Error("Pacific forecast day is unavailable");
  return { startAt, endAt, hours };
}

// Cache only Pacific clock conversions, never forecasts or request state.
const clocks = new Map<string, ReturnType<typeof dayClock>>();
export function coastDay(date: string) {
  let day = clocks.get(date);
  if (!day) {
    day = dayClock(date);
    if (clocks.size >= 18) clocks.delete(clocks.keys().next().value!);
    clocks.set(date, day);
  }
  return { ...day, hours: day.hours.slice() };
}

// Use the very same projection for publication, rollout gaps and detailed MCP
// reads. Keep all source clocks so freshness can still change between ingests.
const dayFields = `local_date, spot_id, generation_id, generated_at, schema_version,
  document_spot_id, document_generated_at, document_interval, window_type,
  samples, hazards, alert_check, sun_phases, tide_events, local_tide_events`;

const hourlyModels = `select spot_id, generation_id, generated_at, schema_version,
           case when json_valid(forecast_json) then jsonb(forecast_json) else '{}' end as doc
         from forecast_read_models
         where interval = '1h'`;

function project(includeEvidence = false) {
  const fields = includeEvidence ? [...WINDOW_FIELDS, ...EVIDENCE_FIELDS] : WINDOW_FIELDS;
  // Keep the original numeric JSON tokens. Converting through SQLite REAL
  // here rounds to 15 significant digits before strict window comparisons.
  const values = fields.map((field) => `'${field}', sample.value -> '$.${field}'`);
  return `select request.local_date, spot_id, generation_id, generated_at, schema_version,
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
             and julianday(json_extract(event.value, '$.eventAt')) < request.ends) as local_tide_events`;
}

// Match migration 0010's partial index. The trigger invalidates changed
// documents even if the generation stays the same. Older writers store a copy.
const currentInput = `(model.coast_input = 'projected-v2' or model.coast_input = model.forecast_json)
       and model.spot_id = days.spot_id and model.interval = days.interval
       and model.generation_id = days.generation_id and model.generated_at = days.generated_at
       and model.schema_version = days.schema_version`;

export function storeCoastDays(db: D1Database, hourly: ForecastResponse, generationId: string) {
  const days = new Map<string, [string, string]>();
  let start = NaN, end = NaN;
  for (const { forecastAt } of hourly.windows) {
    const time = Date.parse(forecastAt);
    if (!Number.isFinite(time) || (time >= start && time < end)) continue;
    const date = localDateForTime(forecastAt, COAST_TIMEZONE);
    const { startAt, endAt } = coastDay(date);
    start = Date.parse(startAt);
    end = Date.parse(endAt);
    days.set(date, [startAt, endAt]);
  }
  // Run after both conditional forecast writes in the same D1 batch. A losing
  // generation has no matching model. An equal delivery cannot replace a day
  // with its own inputs because this reads the persisted document.
  const prune = db.prepare(
    `delete from coast_days as days where spot_id = ? and not exists (
       select 1 from forecast_read_models as model indexed by current_coast_inputs_v2
       where ${currentInput}
     )`
  ).bind(hourly.spot.id);
  const insert = db.prepare(
    `with request as (
       select key as local_date,
         julianday(json_extract(value, '$[0]')) as starts,
         julianday(json_extract(value, '$[1]')) as ends
       from json_each(?)
     ), models as materialized (
       ${hourlyModels} and spot_id = ? and generation_id = ? and generated_at = ?
     )
     insert into coast_days (${dayFields})
     ${project()} from models cross join request where true
     on conflict(spot_id, local_date) do nothing`
  ).bind(JSON.stringify(Object.fromEntries(days)), hourly.spot.id, generationId, hourly.generatedAt);
  return [prune, insert];
}

export function readCoastRows(
  db: D1Database, spotIds: readonly string[], date: string, range: { startAt: string; endAt: string },
  _fullDay: boolean, includeEvidence: boolean,
  options: { useProjection?: boolean } = {}
) {
  // One consistent read even when only some breaks have been republished.
  // Materialize only the small ready rows and the unprojected models. The
  // common path (including brief MCP sub-day reads) never reads forecast_json
  // or traverses the full hourly document in SQLite.
  const useDays = (options.useProjection ?? true) && !includeEvidence;
  const ready = `ready as materialized (
       select days.* from coast_days as days
       join forecast_read_models as model indexed by current_coast_inputs_v2
         on ${currentInput}
       where days.local_date = ?3 and days.spot_id in (select value from json_each(?4))
     ),`;
  return db.prepare(
    `with request as (select julianday(?1) as starts, julianday(?2) as ends, ?3 as local_date),
       ${useDays ? ready : ""}
       models as materialized (
         ${hourlyModels} and spot_id in (select value from json_each(?4)
           ${useDays ? "except select spot_id from ready" : ""})
       )
       ${project(includeEvidence)},
         ${includeEvidence
           ? "coalesce(json_extract(doc, '$.observations'), json_array(json_extract(doc, '$.observation')))"
           : "'[]'"} as observations, 0 as projected
       from models cross join request
       ${useDays ? "union all select " + dayFields + ", '[]', 1 from ready" : ""}`
  ).bind(range.startAt, range.endAt, date, JSON.stringify(spotIds)).all<CoastRow>();
}
