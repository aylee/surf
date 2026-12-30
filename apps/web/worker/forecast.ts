import { msToKt } from "./wind-units";
import { powerAt, type PowerPayload } from "./power-climate";
import {
  ForecastResponseSchema,
  PRIMARY_SPOT_DAYS,
  NwsShoreZoneSchema,
  ageAlertCheck,
  ageRegionalSwell,
  freshnessVerdict,
  type AlertCheck,
  type CalibrationStatus,
  type FieldResolution,
  type ForecastInterval,
  type ForecastHazard,
  type ForecastIssueDelta,
  type ForecastResponse,
  type ForecastWindowInput,
  type RegionalSwell,
  type ScoredForecastWindow,
  type SourceCapability,
  type SourceFreshness,
  type SpotId,
  type SwellComponent,
  type TideEvent,
  type WaveObservationSummary,
  type WaveProvenance,
  type WaveSemantics,
  type WaveState
} from "@surf/contracts";
import {
  calmWind,
  getOperationalObservedWaveSources,
  getSpotProfile,
  intervalOverlapsCivilLight,
  intervalOverlapsRange,
  scoreSpotWindow,
  selectCanonicalRecommendationWindows,
  surfaceConditionForWind,
  type NorcalSpotProfile
} from "@surf/forecast-core";
import {
  CDIP_MOP_EXPECTED_CADENCE_MINUTES,
  CDIP_MOP_GRACE_MINUTES,
  CDIP_MOP_SOURCE_ID,
  cdipIssueAt
} from "./adapters/cdip-mop";
import {
  COOPS_TIDE_EXPECTED_CADENCE_MINUTES,
  COOPS_TIDE_GRACE_MINUTES,
  COOPS_TIDE_SOURCE_ID
} from "./adapters/coops";
import {
  NDBC_EXPECTED_CADENCE_MINUTES,
  NDBC_GRACE_MINUTES,
  NDBC_STALE_AFTER_MINUTES
} from "./adapters/ndbc";
import {
  NWS_POINT_EXPECTED_CADENCE_MINUTES,
  NWS_POINT_GRACE_MINUTES,
  NWS_POINT_SOURCE_ID,
  shoreZones
} from "./adapters/nws";
import {
  NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES,
  NWS_GRID_WAVE_GRACE_MINUTES,
  NWS_GRID_WAVE_SOURCE_ID,
  nwsHeightAt,
  regionalSwellValuesAt
} from "./adapters/nws-grid-wave";
import type { Env } from "./index";
import { boundedErrorName } from "./logging";
import {
  DISPLAY_HORIZON_HOURS,
  forecastDisplayHorizonEnd,
  localDateForTime,
  solarPhasesForDates,
  stableHourlyForecastTimes,
  stableThreeHourForecastTimes,
  threeHourValidityFor
} from "./time";

/*
 * Keep the wire response projected through the public schema. Internal spot
 * source maps are exposed only by /api/spots through its dedicated summary.
 */
const publicForecastResponse = (value: ForecastResponse): ForecastResponse =>
  ForecastResponseSchema.parse(value);

type TideRow = {
  forecast_at: string;
  tide_ft_mllw: number;
  tide_trend: string | null;
  source_run_id: string | null;
};

type TideEventRow = {
  station_id: string;
  event_at: string;
  tide_ft_mllw: number;
  event_type: string;
  source_run_id: string | null;
};

type WindRow = {
  forecast_at: string;
  model_cycle_at: string | null;
  wind_speed_ms: number | null;
  wind_direction_deg: number | null;
  gust_ms: number | null;
  original_speed_kt?: number | null;
  original_gust_kt?: number | null;
  weather_summary: string | null;
  source_run_id: string | null;
  period_end_at?: string | null;
};

type WaveRow = {
  source_id: string;
  forecast_at: string;
  model_cycle_at: string;
  nearshore_height_m: number | null;
  offshore_height_m: number | null;
  significant_height_m: number | null;
  peak_period_s: number | null;
  primary_direction_deg: number | null;
  swell_height_m: number | null;
  swell_period_s: number | null;
  swell_direction_deg: number | null;
  payload_json: string | null;
  source_run_id: string | null;
  created_at: string;
};

type HazardRow = {
  source_id: string;
  starts_at: string | null;
  ends_at: string | null;
  headline: string;
  source_run_id: string | null;
  event_type?: string | null;
  severity?: string | null;
  product_expires_at?: string | null;
  shore_zone?: string | null;
};

type HazardQueryRow = Omit<HazardRow, "headline"> & {
  spot_id: SpotId;
  headline: string | null;
  checked_at: string | null;
  check_status: AlertCheck["status"] | null;
  checked_zone?: string | null;
  hazard_count?: number | null;
};

type ObservationRow = {
  source_id: string;
  source_run_id: string | null;
  observed_at: string;
  wave_height_m: number;
  peak_period_s: number | null;
  mean_period_s: number | null;
  primary_direction_deg: number | null;
  water_temp_c: number | null;
};

type SourceRunRow = {
  id: string;
  source_id: string;
  status: string;
  completed_at: string | null;
};

type ForecastIssueRow = {
  issue_id: string;
  issued_at: string;
};

type ForecastSnapshotRow = {
  issue_id: string;
  valid_at: string;
  raw_facts_json: string;
};

type WavePayload = PowerPayload & {
  spotId?: unknown;
  sourceId?: unknown;
  forecastAt?: unknown;
  sourceUrl?: unknown;
  sourceUpdatedAt?: unknown;
  sourceIssuedAt?: unknown;
  breakingHeightScale?: unknown;
  nearshoreHeightScale?: unknown;
  significantHeightM?: unknown;
  nearshoreHeightM?: unknown;
  exposureAdjustedPointHeightM?: unknown;
  estimatedBreakingHeightM?: unknown;
  experimentalBreakingHeightM?: unknown;
  breakingDepthM?: unknown;
  shoalingFactor?: unknown;
  totalHeightFactor?: unknown;
  breakerIndex?: unknown;
  incidenceAngleDeg?: unknown;
  transformMethod?: unknown;
  transformVersion?: unknown;
  modelPointId?: unknown;
  modelPointWaterDepthM?: unknown;
  modelPointShoreNormalDeg?: unknown;
  pointRelationship?: unknown;
  sourceTimestampSemantics?: unknown;
  heightSemantics?: unknown;
  primarySwellHeightM?: unknown;
  primarySwellPeriodS?: unknown;
  primarySwellDirectionDeg?: unknown;
  secondarySwellHeightM?: unknown;
  secondarySwellPeriodS?: unknown;
  secondarySwellDirectionDeg?: unknown;
  waveHeightLayer?: Parameters<typeof nwsHeightAt>[0];
  regionalSwellLayers?: Parameters<typeof regionalSwellValuesAt>[0];
};

function asRows<T>(result: D1Result<T>): T[] {
  return Array.isArray(result.results) ? result.results : [];
}

async function queryRows<T>(db: D1Database, sql: string, ...bindings: unknown[]): Promise<T[]> {
  const statement = db.prepare(sql);
  const bound = bindings.length > 0 ? statement.bind(...bindings) : statement;
  return asRows(await bound.all<T>());
}

const HOUR_MS = 60 * 60 * 1000;

type TimedRow<T> = {
  row: T;
  timeMs: number;
  order: number;
};

type TimeIndex<T> = {
  /** All valid rows, ordered by timestamp and then original query order. */
  rows: TimedRow<T>[];
  /** The first row at each timestamp, preserving Array.find/nearest tie semantics. */
  uniqueRows: TimedRow<T>[];
  exact: Map<number, T>;
  timeByRow: Map<T, number>;
};

function lowerBoundByTime<T>(rows: ArrayLike<TimedRow<T>>, targetMs: number): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (rows[middle]!.timeMs < targetMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function createTimeIndex<T>(rows: T[], timeOf: (row: T) => string): TimeIndex<T> {
  const timedRows: TimedRow<T>[] = [];
  const exact = new Map<number, T>();
  const timeByRow = new Map<T, number>();
  rows.forEach((row, order) => {
    const timeMs = Date.parse(timeOf(row));
    if (!Number.isFinite(timeMs)) return;
    timedRows.push({ row, timeMs, order });
    timeByRow.set(row, timeMs);
    if (!exact.has(timeMs)) exact.set(timeMs, row);
  });
  timedRows.sort((left, right) => left.timeMs - right.timeMs || left.order - right.order);

  const uniqueRows: TimedRow<T>[] = [];
  for (const timedRow of timedRows) {
    if (uniqueRows.at(-1)?.timeMs !== timedRow.timeMs) uniqueRows.push(timedRow);
  }
  return { rows: timedRows, uniqueRows, exact, timeByRow };
}

function closestByTimeIndex<T>(
  index: TimeIndex<T>,
  targetMs: number,
  maxDistanceMs: number
): T | null {
  if (!Number.isFinite(targetMs) || index.uniqueRows.length === 0) return null;
  const insertion = lowerBoundByTime(index.uniqueRows, targetMs);
  let best: { timedRow: TimedRow<T>; distance: number } | null = null;
  for (const candidateIndex of [insertion - 1, insertion]) {
    const timedRow = index.uniqueRows[candidateIndex];
    if (!timedRow) continue;
    const distance = Math.abs(timedRow.timeMs - targetMs);
    if (distance > maxDistanceMs) continue;
    if (
      !best ||
      distance < best.distance ||
      (distance === best.distance && timedRow.order < best.timedRow.order)
    ) {
      best = { timedRow, distance };
    }
  }
  return best?.timedRow.row ?? null;
}

function waveSourcePriority(sourceId: string): number {
  if (sourceId === CDIP_MOP_SOURCE_ID) return 0;
  if (sourceId === NWS_GRID_WAVE_SOURCE_ID) return 1;
  return 2;
}

// Native NWS rows are authoritative even when the block starts in a gap.
// Legacy rows lacking a height still use the older usable-cycle fallback.
function hasHeightData(row: WaveRow): boolean {
  return row.nearshore_height_m !== null ||
    (row.source_id === NWS_GRID_WAVE_SOURCE_ID && parseWavePayload(row.payload_json).waveHeightLayer !== undefined);
}

function preferredWaveRowsBySourceTime(rows: WaveRow[]): WaveRow[] {
  const preferred = new Map<string, { row: WaveRow; order: number }>();
  rows.forEach((row, order) => {
    const key = `${row.source_id}\u0000${row.forecast_at}`;
    const current = preferred.get(key);
    if (!current) {
      preferred.set(key, { row, order });
      return;
    }
    const rowHasNearshore = hasHeightData(row);
    const currentHasNearshore = hasHeightData(current.row);
    const preferredOverCurrent =
      rowHasNearshore !== currentHasNearshore
        ? rowHasNearshore
        : row.model_cycle_at !== current.row.model_cycle_at
          ? row.model_cycle_at > current.row.model_cycle_at
          : row.created_at !== current.row.created_at
            ? row.created_at > current.row.created_at
            : order < current.order;
    if (preferredOverCurrent) preferred.set(key, { row, order });
  });
  return [...preferred.values()]
    .sort(
      (left, right) =>
        left.row.forecast_at.localeCompare(right.row.forecast_at) ||
        left.order - right.order
    )
    .map(({ row }) => row);
}

type WaveSelection = {
  row: WaveRow;
  validFrom: string;
  validTo: string;
  sourceResolutionMinutes: number;
};

type IndexedWaveSelection = WaveSelection & {
  validFromMs: number;
  validToMs: number;
  order: number;
};

function waveValidityForRow(
  row: WaveRow,
  timeZone: string
): Omit<WaveSelection, "row"> | null {
  const validFromMs = new Date(row.forecast_at).getTime();
  if (!Number.isFinite(validFromMs)) return null;
  let validToMs = validFromMs + 3 * 60 * 60 * 1000;
  if (row.source_id === NWS_GRID_WAVE_SOURCE_ID) {
    const localValidity = threeHourValidityFor(row.forecast_at, timeZone);
    if (new Date(localValidity.validFrom).getTime() === validFromMs ||
        parseWavePayload(row.payload_json).waveHeightLayer !== undefined) {
      validToMs = new Date(localValidity.validTo).getTime();
    }
  }
  if (!Number.isFinite(validToMs) || validToMs <= validFromMs) return null;
  return {
    validFrom: new Date(validFromMs).toISOString(),
    validTo: new Date(validToMs).toISOString(),
    sourceResolutionMinutes: Math.round((validToMs - validFromMs) / 60_000)
  };
}

function compareWaveSelections(
  left: IndexedWaveSelection,
  right: IndexedWaveSelection
): number {
  // A split leading NWS row may overlap an older, complete block. Honor
  // the newer issue's coverage even if it explicitly withdrew a reading.
  if (left.row.source_id === NWS_GRID_WAVE_SOURCE_ID && right.row.source_id === left.row.source_id &&
      left.row.model_cycle_at !== right.row.model_cycle_at) {
    const newer = left.row.model_cycle_at > right.row.model_cycle_at ? left : right;
    if (parseWavePayload(newer.row.payload_json).waveHeightLayer !== undefined) return newer === left ? -1 : 1;
  }
  const leftComplete =
    left.row.nearshore_height_m !== null &&
    left.row.peak_period_s !== null &&
    left.row.primary_direction_deg !== null;
  const rightComplete =
    right.row.nearshore_height_m !== null &&
    right.row.peak_period_s !== null &&
    right.row.primary_direction_deg !== null;
  if (leftComplete !== rightComplete) return Number(rightComplete) - Number(leftComplete);
  const sourceDelta = waveSourcePriority(left.row.source_id) - waveSourcePriority(right.row.source_id);
  if (sourceDelta !== 0) return sourceDelta;
  const cycleDelta = right.row.model_cycle_at.localeCompare(left.row.model_cycle_at);
  if (cycleDelta !== 0) return cycleDelta;
  const forecastDelta = right.row.forecast_at.localeCompare(left.row.forecast_at);
  if (forecastDelta !== 0) return forecastDelta;
  return left.order - right.order;
}

function preferredWaveSelectionsAt(
  rows: WaveRow[],
  forecastTimes: Array<{ forecastAt: string; timeMs: number }>,
  timeZone: string
): Map<number, WaveSelection> {
  const sortedForecastTimes = [...forecastTimes]
    .filter((entry) => Number.isFinite(entry.timeMs))
    .sort((left, right) => left.timeMs - right.timeMs);
  const indexedTimes = sortedForecastTimes.map((entry, order) => ({
    row: entry,
    timeMs: entry.timeMs,
    order
  }));
  const selectedByTime = new Map<number, IndexedWaveSelection>();

  rows.forEach((row, order) => {
    const validity = waveValidityForRow(row, timeZone);
    if (!validity) return;
    const validFromMs = Date.parse(validity.validFrom);
    const validToMs = Date.parse(validity.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return;
    const candidate: IndexedWaveSelection = {
      row,
      ...validity,
      validFromMs,
      validToMs,
      order
    };
    const firstTarget = lowerBoundByTime(indexedTimes, validFromMs);
    for (let index = firstTarget; index < indexedTimes.length; index += 1) {
      const targetMs = indexedTimes[index]!.timeMs;
      if (targetMs >= validToMs) break;
      const current = selectedByTime.get(targetMs);
      if (!current || compareWaveSelections(candidate, current) < 0) {
        selectedByTime.set(targetMs, candidate);
      }
    }
  });

  return selectedByTime;
}

export function preferredWaveAt(
  rows: WaveRow[],
  forecastAt: string,
  timeZone = "America/Los_Angeles"
): WaveRow | null {
  const timeMs = Date.parse(forecastAt);
  if (!Number.isFinite(timeMs)) return null;
  return preferredWaveSelectionsAt(rows, [{ forecastAt, timeMs }], timeZone).get(timeMs)?.row ?? null;
}

function worstWindInWindowFromIndex(
  index: TimeIndex<WindRow>,
  startMs: number,
  endMs: number,
  spot: NorcalSpotProfile
): WindRow | null {
  if (!Number.isFinite(startMs)) return null;
  const first = lowerBoundByTime(index.rows, startMs);
  const severity = { unknown: -1, clean: 0, fair: 1, choppy: 2 } as const;
  let worstComplete: { timedRow: TimedRow<WindRow>; severity: number; speedKt: number } | null = null;
  let fastest: { timedRow: TimedRow<WindRow>; speedKt: number } | null = null;

  for (let rowIndex = first; rowIndex < index.rows.length; rowIndex += 1) {
    const timedRow = index.rows[rowIndex]!;
    if (timedRow.timeMs >= endMs) break;
    const speedKt = msToKt(timedRow.row.wind_speed_ms, timedRow.row.original_speed_kt) ?? Number.NEGATIVE_INFINITY;
    if (
      !fastest ||
      speedKt > fastest.speedKt ||
      (speedKt === fastest.speedKt && timedRow.order < fastest.timedRow.order)
    ) {
      fastest = { timedRow, speedKt };
    }
    if (timedRow.row.wind_speed_ms === null || (timedRow.row.wind_direction_deg === null && !calmWind(speedKt))) continue;
    const surface = surfaceConditionForWind(spot, {
      windSpeedKt: speedKt,
      windDirectionDeg: timedRow.row.wind_direction_deg
    });
    const surfaceSeverity = severity[surface];
    if (
      !worstComplete ||
      surfaceSeverity > worstComplete.severity ||
      (surfaceSeverity === worstComplete.severity && speedKt > worstComplete.speedKt) ||
      (surfaceSeverity === worstComplete.severity &&
        speedKt === worstComplete.speedKt &&
        timedRow.order < worstComplete.timedRow.order)
    ) {
      worstComplete = { timedRow, severity: surfaceSeverity, speedKt };
    }
  }

  // A variable or omitted bearing cannot hide excessive wind. On a speed
  // tie keep the complete reading, including its own gust and validity.
  if (fastest && fastest.speedKt > spot.maxOkWindKt &&
      (!worstComplete || fastest.speedKt > worstComplete.speedKt)) return fastest.timedRow.row;
  return worstComplete?.timedRow.row ?? fastest?.timedRow.row ?? null;
}

type SourceRunIndex = {
  updatedAtById: Map<string, string | null>;
  oldestCompletedAtMsById: Map<string, number>;
};

function createSourceRunIndex(sourceRuns: SourceRunRow[]): SourceRunIndex {
  const updatedAtById = new Map<string, string | null>();
  const oldestCompletedAtMsById = new Map<string, number>();
  for (const run of sourceRuns) {
    const completedAtMs = run.completed_at ? Date.parse(run.completed_at) : Number.NaN;
    const usable = run.status !== "failure" && Number.isFinite(completedAtMs);
    if (!updatedAtById.has(run.id)) {
      updatedAtById.set(run.id, usable ? run.completed_at : null);
    }
    if (!usable) continue;
    const currentOldest = oldestCompletedAtMsById.get(run.id);
    if (currentOldest === undefined || completedAtMs < currentOldest) {
      oldestCompletedAtMsById.set(run.id, completedAtMs);
    }
  }
  return { updatedAtById, oldestCompletedAtMsById };
}

function freshnessMinutes(sourceRuns: SourceRunIndex, runIds: string[], now: Date): number {
  let oldestCompletedAtMs: number | null = null;
  for (const runId of runIds) {
    const completedAtMs = sourceRuns.oldestCompletedAtMsById.get(runId);
    if (completedAtMs === undefined) continue;
    oldestCompletedAtMs = oldestCompletedAtMs === null
      ? completedAtMs
      : Math.min(oldestCompletedAtMs, completedAtMs);
  }
  if (oldestCompletedAtMs === null) return 24 * 60;
  return Math.max(0, Math.round((now.getTime() - oldestCompletedAtMs) / 60000));
}

function sourceRunUpdatedAt(
  sourceRuns: SourceRunIndex,
  sourceRunId: string | null | undefined
): string | null {
  return sourceRunId ? sourceRuns.updatedAtById.get(sourceRunId) ?? null : null;
}

function sourceFreshnessEntry(input: {
  capability: SourceCapability;
  sourceId: string;
  sourceRunId: string | null | undefined;
  updatedAt: string | null | undefined;
  now: Date;
  expectedCadenceMinutes: number;
  graceMinutes: number;
}): SourceFreshness {
  const updatedAt = input.updatedAt ?? null;
  const freshness = ageMinutes(updatedAt, input.now);
  // The status enum stays fresh|stale|missing for existing consumers; its
  // boundary now derives from the same contracts verdict every surface uses
  // ("late" is surfaced as "stale"; "aging" remains quiet-fresh).
  const verdict = freshnessVerdict({
    ageMinutes: freshness,
    expectedCadenceMinutes: input.expectedCadenceMinutes,
    graceMinutes: input.graceMinutes
  });
  return {
    capability: input.capability,
    sourceId: input.sourceId,
    sourceRunId: input.sourceRunId ?? null,
    updatedAt,
    freshnessMinutes: freshness,
    status: freshness === null ? "missing" : verdict === "late" ? "stale" : "fresh",
    expectedCadenceMinutes: input.expectedCadenceMinutes,
    graceMinutes: input.graceMinutes
  };
}

function ageMinutes(value: string | null | undefined, now: Date): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.round((now.getTime() - time) / 60_000));
}

function metersToFeet(value: number | null): number | null {
  return value === null ? null : value * 3.28084;
}

function celsiusToFahrenheit(value: number | null): number | null {
  return value === null ? null : value * 1.8 + 32;
}

function sourceRunIds(...values: Array<string | null | undefined>): string[] {
  return values.filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseWavePayload(value: string | null): WavePayload {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as WavePayload) : {};
  } catch {
    return {};
  }
}

function classifyWave(
  wave: WaveRow | null,
  payload: WavePayload
): { semantics: WaveSemantics; calibrationStatus: CalibrationStatus } | null {
  if (!wave) return null;
  if (wave.source_id === CDIP_MOP_SOURCE_ID) {
    if (payload.pointRelationship === "direct_nearshore_point") {
      return { semantics: "direct_nearshore", calibrationStatus: "modeled_uncalibrated" };
    }
    if (payload.pointRelationship === "outside_cove_approach_proxy") {
      return { semantics: "cove_proxy", calibrationStatus: "proxy_uncalibrated" };
    }
    return null;
  }
  if (wave.source_id === NWS_GRID_WAVE_SOURCE_ID) {
    return { semantics: "nws_fallback", calibrationStatus: "cold_start_uncalibrated" };
  }
  return null;
}

function swellComponent(heightM: unknown, periodS: unknown, directionDeg: unknown): SwellComponent | null {
  const heightFt = metersToFeet(finiteNumber(heightM));
  const parsedPeriod = finiteNumber(periodS);
  const parsedDirection = finiteNumber(directionDeg);
  if (heightFt === null && parsedPeriod === null && parsedDirection === null) return null;
  return { heightFt, periodSec: parsedPeriod, directionDeg: parsedDirection };
}

function regionalSwellAt(
  selection: WaveSelection,
  payload: WavePayload,
  timeMs: number,
  expectedUrl: string,
  now: Date
): { swell: RegionalSwell; values: ReturnType<typeof regionalSwellValuesAt>["values"] } | null {
  if (!payload.regionalSwellLayers || payload.sourceUrl !== expectedUrl ||
    typeof payload.sourceUpdatedAt !== "string" || payload.sourceUpdatedAt !== selection.row.model_cycle_at) return null;
  const { values, startMs, endMs } = regionalSwellValuesAt(
    payload.regionalSwellLayers, timeMs, Date.parse(selection.validFrom), Date.parse(selection.validTo)
  );
  const { primarySwellHeight, wavePeriod, primarySwellDirection, secondarySwellHeight, wavePeriod2, secondarySwellDirection } = values;
  return {
    values,
    swell: ageRegionalSwell({
      primary: primarySwellHeight !== null && wavePeriod !== null && primarySwellDirection !== null
        ? swellComponent(primarySwellHeight, wavePeriod, primarySwellDirection) : null,
      secondary: secondarySwellHeight !== null && wavePeriod2 !== null && secondarySwellDirection !== null
        ? swellComponent(secondarySwellHeight, wavePeriod2, secondarySwellDirection) : null,
      sourceUpdatedAt: payload.sourceUpdatedAt,
      sourceUrl: expectedUrl,
      validFrom: new Date(startMs).toISOString(),
      validTo: new Date(endMs).toISOString(),
      freshness: "late",
      freshnessMinutes: null
    }, now)
  };
}

function activeHazardsAt(
  rows: HazardRow[],
  forecastTimes: Array<{ forecastAt: string; timeMs: number; displayValidTo: string }>
): Map<number, HazardRow[]> {
  const sortedForecastTimes = [...forecastTimes]
    .filter((entry) => Number.isFinite(entry.timeMs))
    .sort((left, right) => left.timeMs - right.timeMs);
  const hazardsByTime = new Map<number, HazardRow[]>();

  for (const row of rows) {
    for (const slot of sortedForecastTimes) {
      if (
        !intervalOverlapsRange(
          slot.forecastAt,
          slot.displayValidTo,
          row.starts_at,
          row.ends_at
        )
      ) {
        continue;
      }
      const hazards = hazardsByTime.get(slot.timeMs) ?? [];
      hazards.push(row);
      hazardsByTime.set(slot.timeMs, hazards);
    }
  }

  return hazardsByTime;
}

type WaveRowDetails = {
  payload: WavePayload;
  classification: ReturnType<typeof classifyWave>;
  sourceUpdatedAt: string | null;
  sourceIssuedAt: string | null;
  leadReferenceMs: number;
};

function createWaveDetailsLookup(nowMs: number): (row: WaveRow) => WaveRowDetails {
  const detailsByRow = new Map<WaveRow, WaveRowDetails>();
  return (row) => {
    const cached = detailsByRow.get(row);
    if (cached) return cached;
    const payload = parseWavePayload(row.payload_json);
    const cdip = row.source_id === CDIP_MOP_SOURCE_ID;
    const recordedMs = Date.parse(row.created_at);
    const asOfMs = Number.isFinite(recordedMs) ? Math.min(nowMs, recordedMs) : nowMs;
    const payloadTime = typeof payload.sourceUpdatedAt === "string" ? Date.parse(payload.sourceUpdatedAt) : NaN;
    const sourceUpdatedAt = cdip
      ? cdipIssueAt(payload.sourceUpdatedAt, asOfMs)
      : Number.isFinite(payloadTime) ? new Date(payloadTime).toISOString() : null;
    // HTTP Last-Modified is precise only to seconds. Publication may carry milliseconds.
    const sourceIssuedAt = cdip && sourceUpdatedAt
      ? cdipIssueAt(payload.sourceIssuedAt, Math.min(asOfMs, Math.floor(payloadTime / 1000) * 1000 + 999))
      : null;
    const details = {
      payload,
      classification: classifyWave(row, payload),
      sourceUpdatedAt,
      sourceIssuedAt,
      // For CDIP, model_cycle_at is a series storage key. Legacy rows lack a publication time.
      leadReferenceMs: Date.parse(cdip ? sourceIssuedAt ?? "" : row.model_cycle_at)
    };
    detailsByRow.set(row, details);
    return details;
  };
}

function observationSummary(row: ObservationRow, now: Date): WaveObservationSummary {
  return {
    stationId: row.source_id.replace(/^ndbc-/, ""),
    observedAt: row.observed_at,
    waveHeightFt: row.wave_height_m * 3.28084,
    dominantPeriodSec: row.peak_period_s,
    averagePeriodSec: row.mean_period_s,
    meanWaveDirectionDeg: row.primary_direction_deg,
    waterTempF: celsiusToFahrenheit(row.water_temp_c),
    sourceFreshnessMinutes: Math.max(
      0,
      Math.round((now.getTime() - new Date(row.observed_at).getTime()) / 60_000)
    )
  };
}

function recentObservationSummaries(
  observedSources: Array<{ stationId: string }>,
  rows: ObservationRow[],
  now: Date
): WaveObservationSummary[] {
  const stationIds = new Set(observedSources.map((source) => source.stationId));
  return rows
    .filter(
      (row) =>
        stationIds.has(row.source_id.replace(/^ndbc-/, "")) &&
        Number.isFinite(new Date(row.observed_at).getTime()) &&
        Number.isFinite(row.wave_height_m)
    )
    .sort((left, right) => right.observed_at.localeCompare(left.observed_at))
    .slice(0, 48)
    .map((row) => observationSummary(row, now));
}

function preferredObservation(
  observedSources: Array<{ stationId: string }>,
  rows: ObservationRow[],
  now: Date
): { row: ObservationRow; summary: WaveObservationSummary; isFresh: boolean } | null {
  const priorityByStation = new Map(
    observedSources.map((source, index) => [source.stationId, index])
  );
  const sorted = rows
    .filter(
      (row) =>
        typeof row.source_id === "string" &&
        priorityByStation.has(row.source_id.replace(/^ndbc-/, "")) &&
        typeof row.observed_at === "string" &&
        Number.isFinite(new Date(row.observed_at).getTime()) &&
        typeof row.wave_height_m === "number" &&
        Number.isFinite(row.wave_height_m)
    )
    .sort((left, right) => {
      const leftAge = Math.max(0, (now.getTime() - new Date(left.observed_at).getTime()) / 60_000);
      const rightAge = Math.max(0, (now.getTime() - new Date(right.observed_at).getTime()) / 60_000);
      const freshnessDelta =
        Number(rightAge <= NDBC_STALE_AFTER_MINUTES) -
        Number(leftAge <= NDBC_STALE_AFTER_MINUTES);
      if (freshnessDelta !== 0) return freshnessDelta;

      const leftStation = left.source_id.replace(/^ndbc-/, "");
      const rightStation = right.source_id.replace(/^ndbc-/, "");
      const priorityDelta =
        priorityByStation.get(leftStation)! - priorityByStation.get(rightStation)!;
      if (priorityDelta !== 0) return priorityDelta;
      return right.observed_at.localeCompare(left.observed_at);
    });
  const row = sorted[0];
  if (!row) return null;
  const summary = observationSummary(row, now);
  return {
    row,
    isFresh: summary.sourceFreshnessMinutes <= NDBC_STALE_AFTER_MINUTES,
    summary
  };
}

function resolutionFor(input: {
  available: boolean;
  sourceIntervalMinutes: number | null;
  displayIntervalMinutes: number;
  method: FieldResolution["method"];
  validFrom: string;
  validTo: string;
}): FieldResolution {
  return {
    sourceIntervalMinutes: input.available ? input.sourceIntervalMinutes : null,
    displayIntervalMinutes: input.displayIntervalMinutes,
    method: input.available ? input.method : "unavailable",
    validFrom: input.available ? input.validFrom : null,
    validTo: input.available ? input.validTo : null
  };
}

function issueDelta(
  issues: ForecastIssueRow[],
  snapshots: ForecastSnapshotRow[]
): ForecastIssueDelta | null {
  const [current, previous] = issues;
  if (!current || !previous) return null;
  const currentByTime = new Map(
    snapshots
      .filter((row) => row.issue_id === current.issue_id)
      .map((row) => [row.valid_at, row.raw_facts_json])
  );
  const previousByTime = new Map(
    snapshots
      .filter((row) => row.issue_id === previous.issue_id)
      .map((row) => [row.valid_at, row.raw_facts_json])
  );
  const validTimes = new Set([...currentByTime.keys(), ...previousByTime.keys()]);
  const changedWindowCount = [...validTimes].filter(
    (validAt) => currentByTime.get(validAt) !== previousByTime.get(validAt)
  ).length;
  return {
    currentIssueId: current.issue_id,
    previousIssueId: previous.issue_id,
    currentIssuedAt: current.issued_at,
    previousIssuedAt: previous.issued_at,
    changedWindowCount
  };
}

function unavailableWindows(
  spotId: SpotId,
  now: Date,
  caveat: string,
  interval: ForecastInterval
): ScoredForecastWindow[] {
  const spot = getSpotProfile(spotId);
  const forecastTimes = interval === "1h"
    ? stableHourlyForecastTimes(now, DISPLAY_HORIZON_HOURS, spot.timezone)
    : stableThreeHourForecastTimes(now, DISPLAY_HORIZON_HOURS, spot.timezone);
  return forecastTimes.map((forecastAt) => {
    const displayIntervalMinutes = interval === "1h" ? 60 : 180;
    const validTo = new Date(
      new Date(forecastAt).getTime() + displayIntervalMinutes * 60_000
    ).toISOString();
    const input: ForecastWindowInput = {
      spotId,
      forecastAt,
      waveHeightFt: null,
      peakPeriodSec: null,
      primaryDirectionDeg: null,
      tideFt: null,
      windSpeedKt: null,
      windDirectionDeg: null,
      sourceFreshnessMinutes: 24 * 60,
      activeCapabilities: []
    };
    return {
      ...scoreSpotWindow(spot, input),
      waveHeightFt: null,
      peakPeriodSec: null,
      primaryDirectionDeg: null,
      tideFt: null,
      windSpeedKt: null,
      windGustKt: null,
      windDirectionDeg: null,
      weatherSummary: null,
      surfaceCondition: "unknown",
      sourceFreshnessMinutes: input.sourceFreshnessMinutes,
      activeCapabilities: [],
      sourceRunIds: [],
      caveats: [caveat],
      primarySwell: null,
      secondarySwell: null,
      waveProvenance: null,
      waveState: null,
      resolution: {
        wave: resolutionFor({ available: false, sourceIntervalMinutes: null, displayIntervalMinutes, method: "unavailable", validFrom: forecastAt, validTo }),
        wind: resolutionFor({ available: false, sourceIntervalMinutes: null, displayIntervalMinutes, method: "unavailable", validFrom: forecastAt, validTo }),
        tide: resolutionFor({ available: false, sourceIntervalMinutes: null, displayIntervalMinutes, method: "unavailable", validFrom: forecastAt, validTo })
      },
      sourceFreshness: []
    };
  });
}

function unavailableForecast(
  spotId: SpotId,
  now: Date,
  sourceNote: string,
  caveat: string,
  interval: ForecastInterval
): ForecastResponse {
  return publicForecastResponse({
    spot: getSpotProfile(spotId),
    windows: unavailableWindows(spotId, now, caveat, interval),
    interval,
    generatedAt: now.toISOString(),
    sourceNote,
    observation: null,
    observations: [],
    tideEvents: [],
    hazards: [],
    sunPhases: [],
    issueDelta: null
  });
}

type ForecastSourceRows = {
  tideRows: TideRow[];
  tideEventRows: TideEventRow[];
  windRows: WindRow[];
  waveRows: WaveRow[];
  observationRows: ObservationRow[];
  hazardRows: HazardRow[];
  alertCheck: AlertCheck;
  sourceRuns: SourceRunRow[];
  forecastIssues: ForecastIssueRow[];
  forecastSnapshotRows: ForecastSnapshotRow[];
};

type BuildForecastOptions = {
  failOnReadError?: boolean;
  sourceRows?: ForecastSourceRows;
};

function preparedQuery(
  db: D1Database,
  sql: string,
  ...bindings: unknown[]
): D1PreparedStatement {
  const statement = db.prepare(sql);
  return bindings.length > 0 ? statement.bind(...bindings) : statement;
}

function prepareAlertsForSpots(
  db: D1Database,
  spotIds: readonly SpotId[],
  { startAt, endAt }: { startAt: string; endAt: string },
  now: Date
): D1PreparedStatement {
  // Keep clear, failed, and aging checks independent from the retained event
  // rows. The bounded run slice also reads legacy successful checks.
  // Use coast/model.ts notice priority for the cap, then return the retained
  // rows chronologically. Padded labels let SQLite GLOB match whole words.
  return preparedQuery(db, `with requested as (select value as spot_id from json_each(?)),
    recent_runs as materialized (
      select id, started_at, completed_at, jsonb(metadata_json) as metadata_json
      from source_runs indexed by source_runs_started_at_idx
      where started_at >= ? and started_at <= ? and source_id = '${NWS_POINT_SOURCE_ID}'
        and completed_at is not null and json_valid(metadata_json)
    ), alert_attempts as (
      select spots.spot_id, run.id, run.started_at, run.completed_at,
        (select value from json_each(run.metadata_json, '$.metadata.shoreZones')
          where key = spots.spot_id) as checked_zone,
        case when exists (select 1 from json_each(run.metadata_json, '$.metadata.alertsFetchSucceededSpotIds')
          where value = spots.spot_id)
          and coalesce(json_extract(run.metadata_json, '$.alertsReconciled'), 1) = 1
          then 'succeeded' else 'failed' end as check_status
      from recent_runs as run cross join requested as spots
      where exists (select 1 from json_each(run.metadata_json, '$.metadata.alertsFetchSucceededSpotIds')
          where value = spots.spot_id)
        or exists (select 1 from json_each(run.metadata_json, '$.metadata.alertsFetchFailedSpotIds')
          where value = spots.spot_id)
    ), latest_attempts as (
      select *, row_number() over (partition by spot_id order by started_at desc, completed_at desc, id desc) as rank
      from alert_attempts
    ), active_hazards as (
      select spot_id, source_id, starts_at, ends_at, headline, source_run_id, event_id, event_type, severity,
        case when json_valid(payload_json) then json_extract(payload_json, '$.productExpiresAt') end as product_expires_at,
        case when json_valid(payload_json) then json_extract(payload_json, '$.shoreZone') end as shore_zone,
        ' ' || lower(coalesce(nullif(event_type, ''), headline)) || ' ' as label
      from hazard_events
      where spot_id in (select spot_id from requested)
        and (ends_at is null or ends_at > ?) and (starts_at is null or starts_at < ?)
    ), matching_hazards as (
      select *, count(*) over (partition by spot_id) as hazard_count,
        row_number() over (partition by spot_id order by
          case
            when lower(severity) = 'extreme' then 6
            when label glob '*[^a-z0-9_]warning[^a-z0-9_]*' then 5
            when label glob '*[^a-z0-9_]beach hazards[^a-z0-9_]*'
              or label glob '*[^a-z0-9_]high surf[^a-z0-9_]*'
              or label glob '*[^a-z0-9_]rip current[^a-z0-9_]*' then 4
            when lower(severity) = 'severe' then 3
            when label glob '*[^a-z0-9_]watch[^a-z0-9_]*' then 2
            when lower(severity) = 'moderate' then 1
            else 0
          end desc, starts_at, event_id, source_id) as rank
      from active_hazards
    )
    select spots.spot_id, source_id, starts_at, ends_at, headline, source_run_id, event_type, severity,
      product_expires_at, shore_zone, hazard_count,
      completed_at as checked_at, check_status, checked_zone
    from requested as spots
    left join matching_hazards as hazards on hazards.spot_id = spots.spot_id and hazards.rank <= 50
    left join latest_attempts as attempts on attempts.spot_id = spots.spot_id and attempts.rank = 1
    order by spots.spot_id, hazards.starts_at, hazards.event_id, hazards.source_id`,
    JSON.stringify(spotIds), new Date(now.getTime() - 24 * HOUR_MS).toISOString(), now.toISOString(), startAt, endAt);
}

function alertCheckFor(row: HazardQueryRow | undefined, now: Date): AlertCheck {
  const expectedZone = row && shoreZones.get(row.spot_id);
  const shoreZone = expectedZone === row?.checked_zone ? expectedZone : undefined;
  // A successful point-only check from a previous release cannot clear the shore.
  const incomplete = (expectedZone && !shoreZone && row?.check_status === "succeeded") ||
    (row?.hazard_count ?? 0) > 50;
  return ageAlertCheck({
    ...(shoreZone && { shoreZone }),
    checkedAt: row?.checked_at ?? null,
    status: incomplete ? "failed" : row?.check_status ?? "unknown",
    freshness: "late",
    freshnessMinutes: null
  }, now);
}

function forecastHazardFor(row: HazardRow): ForecastHazard {
  const zone = NwsShoreZoneSchema.safeParse(row.shore_zone);
  return {
    ...(zone.success && { shoreZone: zone.data }),
    headline: row.headline,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    sourceId: row.source_id,
    sourceRunId: row.source_run_id,
    eventType: row.event_type ?? undefined,
    severity: row.severity ?? undefined,
    productExpiresAt: row.product_expires_at ?? undefined
  };
}

export async function readCoastAlerts(
  db: D1Database,
  spotIds: readonly SpotId[],
  range: { startAt: string; endAt: string },
  now: Date
): Promise<Partial<Record<SpotId, { hazards: ForecastHazard[]; alertCheck: AlertCheck }>>> {
  const result: Partial<Record<SpotId, { hazards: ForecastHazard[]; alertCheck: AlertCheck }>> = {};
  if (spotIds.length === 0) return result;
  const rows = asRows(await prepareAlertsForSpots(db, spotIds, range, now).all<HazardQueryRow>());
  for (const row of rows) {
    const entry = result[row.spot_id] ??= { hazards: [], alertCheck: alertCheckFor(row, now) };
    if (row.headline?.trim() && row.source_id?.trim()) {
      entry.hazards.push(forecastHazardFor({ ...row, headline: row.headline }));
    }
  }
  return result;
}

const WAVE_ROW_COLUMNS = `source_id, forecast_at, model_cycle_at, nearshore_height_m,
  offshore_height_m, significant_height_m, peak_period_s, primary_direction_deg,
  swell_height_m, swell_period_s, swell_direction_deg, payload_json, source_run_id,
  created_at`;

function waveCycleFloorSql(): string {
  return `coalesce(
    (select model_cycle_at
     from wave_forecasts
     where spot_id = ? and source_id = ? and model_cycle_at <= ?
     order by model_cycle_at desc
     limit 1),
    (select model_cycle_at
     from wave_forecasts
     where spot_id = ? and source_id = ?
     order by model_cycle_at asc
     limit 1)
  )`;
}

function recentWaveArmSql(): string {
  return `select ${WAVE_ROW_COLUMNS}
    from wave_forecasts
    where rowid in (
      select rowid
      from wave_forecasts
      where spot_id = ? and source_id = ?
        and model_cycle_at >= ${waveCycleFloorSql()}
    )
      and forecast_at >= ? and forecast_at <= ?`;
}

function waveArmBindings(spotId: SpotId, sourceId: string, cycleFloorAt: string) {
  return [spotId, sourceId, spotId, sourceId, cycleFloorAt, spotId, sourceId];
}

type WaveFallbackRange = {
  sourceId: string;
  intervals: [string, string][];
};

function olderWaveArmSql(): string {
  // Keep a fixed binding count even for a fragmented issue. Drive a separate
  // indexed seek per gap instead of reading the entire retained week.
  return `select ${WAVE_ROW_COLUMNS}
    from json_each(?) as gap
    cross join wave_forecasts indexed by wave_forecasts_spot_forecast_at_idx
    where spot_id = ? and source_id = ?
      and model_cycle_at < ${waveCycleFloorSql()}
      and forecast_at >= json_extract(gap.value, '$[0]')
      and forecast_at <= json_extract(gap.value, '$[1]')`;
}

function waveFallbackRanges(options: {
  rows: WaveRow[];
  forecastTimes: string[];
  sourceIds: string[];
  timeZone: string;
  waveHorizonStart: string;
  waveHorizonEnd: string;
}): WaveFallbackRange[] {
  const targets = options.forecastTimes.map((forecastAt) => ({
    forecastAt,
    timeMs: Date.parse(forecastAt)
  }));
  const waveHorizonStartMs = Date.parse(options.waveHorizonStart);
  const waveHorizonEndMs = Date.parse(options.waveHorizonEnd);
  return options.sourceIds.flatMap((sourceId): WaveFallbackRange[] => {
    const sourceRows = options.rows.filter((row) => row.source_id === sourceId);
    const selected = preferredWaveSelectionsAt(sourceRows, targets, options.timeZone);
    const missingTimes = targets.flatMap(({ timeMs }) => {
      const row = selected.get(timeMs)?.row;
      return !row || !hasHeightData(row) ? [timeMs] : [];
    });
    if (missingTimes.length === 0) return [];
    // CDIP holds for three real hours. An NWS local block can span four
    // across fall-back. A row ending exactly at the first gap cannot fill it.
    const holdMs = (sourceId === NWS_GRID_WAVE_SOURCE_ID ? 4 : 3) * HOUR_MS;
    const gaps: { start: number; end: number }[] = [];
    for (const time of missingTimes) {
      const start = Math.max(waveHorizonStartMs, time - holdMs + 1);
      const end = Math.min(waveHorizonEndMs, time);
      const last = gaps.at(-1);
      if (last && start <= last.end) last.end = end;
      else gaps.push({ start, end });
    }
    return [{
      sourceId,
      intervals: gaps.map(({ start, end }) => [new Date(start).toISOString(), new Date(end).toISOString()])
    }];
  });
}

async function loadOlderWaveFallbackRows(
  db: D1Database,
  spotId: SpotId,
  cycleFloorAt: string,
  ranges: WaveFallbackRange[]
): Promise<WaveRow[]> {
  if (ranges.length === 0) return [];
  const sql = ranges.map(() => olderWaveArmSql()).join(" union all ");
  const bindings = ranges.flatMap(({ sourceId, intervals }) => [
    JSON.stringify(intervals), ...waveArmBindings(spotId, sourceId, cycleFloorAt)
  ]);
  return queryRows<WaveRow>(db, sql, ...bindings);
}

async function loadForecastSourceRows(
  db: D1Database,
  spotId: SpotId,
  now: Date,
  forecastTimes: string[],
  interval: ForecastInterval
): Promise<ForecastSourceRows> {
  const horizonStart = forecastTimes[0]!;
  const horizonEnd = forecastTimes.at(-1)!;
  const displayHorizonEnd = forecastDisplayHorizonEnd(forecastTimes, interval);
  if (!displayHorizonEnd) throw new Error("Forecast display horizon is invalid");
  const currentHour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS).toISOString();
  const waveHorizonStart = new Date(
    new Date(horizonStart).getTime() - 3 * 60 * 60 * 1000
  ).toISOString();
  const waveHorizonEnd = new Date(new Date(horizonEnd).getTime() + 90 * 60 * 1000).toISOString();
  const spot = getSpotProfile(spotId);
  const expectedWaveSourceIds = [
    ...(spot.sourceMap.cdipMop.modelPoint ? [CDIP_MOP_SOURCE_ID] : []),
    ...(spot.sourceMap.nwsWaveGrid.coverageStatus === "verified" ? [NWS_GRID_WAVE_SOURCE_ID] : [])
  ];
  const statements = [
    preparedQuery(
      db,
      `select forecast_at, tide_ft_mllw, tide_trend, source_run_id
       from tide_forecasts
       where spot_id = ? and forecast_at >= ? and forecast_at <= ?
       order by forecast_at asc`,
      spotId,
      horizonStart,
      horizonEnd
    ),
    preparedQuery(
      db,
      `select station_id, event_at, tide_ft_mllw, event_type, source_run_id
       from tide_events
       where spot_id = ? and event_at >= ? and event_at < ?
       order by event_at asc`,
      spotId,
      horizonStart,
      displayHorizonEnd
    ),
    preparedQuery(
      db,
      // A new NWS package can omit hours that have already elapsed. Retain
      // those exact prior rows while preserving every gap in the new issue.
      `with latest_wind_issue as (
         select created_at, min(forecast_at) as first_at
         from wind_forecasts
         where spot_id = ?1 and source_id = '${NWS_POINT_SOURCE_ID}'
         group by created_at
         order by created_at desc
         limit 1
       )
       select wind.forecast_at, wind.model_cycle_at, wind.wind_speed_ms, wind.wind_direction_deg,
         wind.gust_ms, wind.weather_summary, wind.source_run_id,
         case when json_valid(wind.payload_json) then json_extract(wind.payload_json, '$.periodEndAt') end as period_end_at,
         case when json_valid(wind.payload_json) then json_extract(wind.payload_json, '$.windSpeedKt') end as original_speed_kt,
         case when json_valid(wind.payload_json) then json_extract(wind.payload_json, '$.gustKt') end as original_gust_kt
       from wind_forecasts as wind cross join latest_wind_issue as latest
       where wind.spot_id = ?1 and wind.source_id = '${NWS_POINT_SOURCE_ID}'
         and wind.forecast_at >= ?2 and wind.forecast_at < ?4
         and (wind.created_at = latest.created_at or (wind.forecast_at < latest.first_at and wind.forecast_at < ?3))
       order by wind.forecast_at asc`,
      spotId,
      horizonStart,
      currentHour,
      displayHorizonEnd
    ),
    preparedQuery(
      db,
      expectedWaveSourceIds.map(() => recentWaveArmSql()).join(" union all "),
      ...expectedWaveSourceIds.flatMap((sourceId) => [
        ...waveArmBindings(spotId, sourceId, waveHorizonStart), waveHorizonStart, waveHorizonEnd
      ])
    ),
    preparedQuery(
      db,
      `select source_id, source_run_id, observed_at, wave_height_m, peak_period_s,
              mean_period_s, primary_direction_deg, water_temp_c
       from wave_observations
       where spot_id = ? and observed_at >= ?
       order by observed_at desc`,
      spotId,
      new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
    ),
    prepareAlertsForSpots(db, [spotId], { startAt: horizonStart, endAt: displayHorizonEnd }, now),
    preparedQuery(
      db,
      `select issue_id, issued_at
       from forecast_issues
       where spot_id = ?
       order by issued_at desc
       limit 2`,
      spotId
    )
  ];

  const results = typeof db.batch === "function"
    ? await db.batch(statements)
    : await Promise.all(statements.map((statement) => statement.all()));
  if (results.length !== statements.length) {
    throw new Error(
      `Forecast source read returned ${results.length} results for ${statements.length} statements`
    );
  }
  const tideRows = asRows(results[0] as D1Result<TideRow>);
  const tideEventRows = asRows(results[1] as D1Result<TideEventRow>);
  const windRows = asRows(results[2] as D1Result<WindRow>);
  const recentWaveRows = preferredWaveRowsBySourceTime(
    asRows(results[3] as D1Result<WaveRow>)
  );
  const fallbackWaveRows = await loadOlderWaveFallbackRows(
    db,
    spotId,
    waveHorizonStart,
    waveFallbackRanges({
      rows: recentWaveRows,
      forecastTimes,
      sourceIds: expectedWaveSourceIds,
      timeZone: spot.timezone,
      waveHorizonStart,
      waveHorizonEnd
    })
  );
  const waveRows = preferredWaveRowsBySourceTime([
    ...recentWaveRows,
    ...fallbackWaveRows
  ]);
  const observationRows = asRows(results[4] as D1Result<ObservationRow>);
  const alertRows = asRows(results[5] as D1Result<HazardQueryRow>);
  const hazardRows: HazardRow[] = alertRows.flatMap((row) =>
    row.headline?.trim() && row.source_id?.trim() ? [{ ...row, headline: row.headline }] : []
  );
  const forecastIssues = asRows(results[6] as D1Result<ForecastIssueRow>);
  // Source-run freshness is reference-driven. Global recency windows can evict
  // the still-authoritative run for a retained tide, wind, wave, observation,
  // or hazard row during a provider/station outage. Resolve exactly the IDs
  // carried by the served rows in one indexed JSON-backed query instead.
  const referencedRunIds = [
    ...new Set(
      [
        ...tideRows.map((row) => row.source_run_id),
        ...tideEventRows.map((row) => row.source_run_id),
        ...windRows.map((row) => row.source_run_id),
        ...waveRows.map((row) => row.source_run_id),
        ...observationRows.map((row) => row.source_run_id),
        ...hazardRows.map((row) => row.source_run_id)
      ].filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  ];
  const sourceRuns = referencedRunIds.length > 0
    ? await queryRows<SourceRunRow>(
        db,
        `select run.id, run.source_id, run.status, run.completed_at
         from json_each(?) as referenced
         join source_runs as run on run.id = referenced.value
         order by referenced.key asc`,
        JSON.stringify(referencedRunIds)
      )
    : [];
  const forecastSnapshotRows = forecastIssues.length >= 2
    ? await queryRows<ForecastSnapshotRow>(
        db,
        `select issue_id, valid_at, raw_facts_json
         from forecast_snapshots
         where spot_id = ? and issue_id in (?, ?)`,
        spotId,
        forecastIssues[0]!.issue_id,
        forecastIssues[1]!.issue_id
      )
    : [];

  return {
    tideRows,
    tideEventRows,
    windRows,
    waveRows,
    observationRows,
    hazardRows,
    alertCheck: alertCheckFor(alertRows[0], now),
    sourceRuns,
    forecastIssues,
    forecastSnapshotRows
  };
}

export async function buildForecastResponse(
  env: Env,
  spotId: SpotId,
  now = new Date(),
  interval: ForecastInterval = "3h",
  options: BuildForecastOptions = {}
): Promise<ForecastResponse> {
  if (typeof env.DB?.prepare !== "function") {
    if (options.failOnReadError) {
      throw new Error("D1 binding does not expose prepare() for forecast assembly");
    }
    return unavailableForecast(
      spotId,
      now,
      "Forecast unavailable because the D1 binding could not be read.",
      "No sourced wave forecast is available; surf rating is unknown.",
      interval
    );
  }

  try {
    const spot = getSpotProfile(spotId);
    const forecastTimes = interval === "1h"
      ? stableHourlyForecastTimes(now, DISPLAY_HORIZON_HOURS, spot.timezone)
      : stableThreeHourForecastTimes(now, DISPLAY_HORIZON_HOURS, spot.timezone);
    const {
      tideRows: loadedTideRows,
      tideEventRows: loadedTideEventRows,
      windRows: loadedWindRows,
      waveRows: loadedWaveRows,
      observationRows,
      hazardRows: loadedHazardRows,
      alertCheck,
      sourceRuns,
      forecastIssues,
      forecastSnapshotRows
    } = options.sourceRows ?? await loadForecastSourceRows(
      env.DB,
      spotId,
      now,
      forecastTimes,
      interval
    );
    const horizonStartMs = Date.parse(forecastTimes[0]!);
    const horizonEndMs = Date.parse(forecastTimes.at(-1)!);
    const displayHorizonEnd = forecastDisplayHorizonEnd(forecastTimes, interval);
    const displayHorizonEndMs = Date.parse(displayHorizonEnd ?? "");
    if (!Number.isFinite(displayHorizonEndMs)) {
      throw new Error("Forecast display horizon is invalid");
    }
    const waveHorizonStartMs = horizonStartMs - 3 * HOUR_MS;
    const waveHorizonEndMs = horizonEndMs + 90 * 60 * 1000;
    const within = (timestamp: string, startMs: number, endMs: number): boolean => {
      const timestampMs = Date.parse(timestamp);
      return Number.isFinite(timestampMs) && timestampMs >= startMs && timestampMs <= endMs;
    };
    // A synchronized build loads the union horizon once, then restores each
    // interval's original query bounds before deterministic assembly.
    const tideRows = loadedTideRows.filter((row) =>
      within(row.forecast_at, horizonStartMs, horizonEndMs)
    );
    const tideEventRows = loadedTideEventRows.filter((row) => {
      const eventAtMs = Date.parse(row.event_at);
      return (
        Number.isFinite(eventAtMs) &&
        eventAtMs >= horizonStartMs &&
        eventAtMs < displayHorizonEndMs
      );
    });
    const windRows = loadedWindRows.filter((row) =>
      within(row.forecast_at, horizonStartMs, displayHorizonEndMs - 1) &&
      (!row.period_end_at || row.period_end_at > row.forecast_at)
    );
    const waveRows = loadedWaveRows.filter((row) =>
      within(row.forecast_at, waveHorizonStartMs, waveHorizonEndMs)
    );
    const hazardRows = loadedHazardRows.filter((row) =>
      intervalOverlapsRange(
        new Date(horizonStartMs).toISOString(),
        new Date(displayHorizonEndMs).toISOString(),
        row.starts_at,
        row.ends_at
      )
    );

    const observedSources = getOperationalObservedWaveSources(spot);
    const observation = preferredObservation(observedSources, observationRows, now);
    const observations = recentObservationSummaries(observedSources, observationRows, now);
    const forecastSlots = forecastTimes.map((forecastAt, index) => {
      const timeMs = Date.parse(forecastAt);
      return {
        forecastAt,
        timeMs,
        displayValidTo: forecastTimes[index + 1] ?? displayHorizonEnd!
      };
    });
    const tideIndex = createTimeIndex(tideRows, (row) => row.forecast_at);
    const windIndex = createTimeIndex(windRows, (row) => row.forecast_at);
    const waveSelectionsByTime = preferredWaveSelectionsAt(waveRows, forecastSlots, spot.timezone);
    const regionalSelections = preferredWaveSelectionsAt(
      waveRows.filter((row) => row.source_id === NWS_GRID_WAVE_SOURCE_ID), forecastSlots, spot.timezone
    );
    const waveDetailsFor = createWaveDetailsLookup(now.getTime());
    const hazardsByTime = activeHazardsAt(hazardRows, forecastSlots);
    const sourceRunIndex = createSourceRunIndex(sourceRuns);
    const observationTimeMs = observation ? Date.parse(observation.row.observed_at) : Number.NaN;
    const sourceFreshnessCache = new Map<string, SourceFreshness>();
    const cachedSourceFreshness = (
      input: Omit<Parameters<typeof sourceFreshnessEntry>[0], "now">
    ): SourceFreshness => {
      const key = [
        input.capability,
        input.sourceId,
        input.sourceRunId ?? "",
        input.updatedAt ?? "",
        input.expectedCadenceMinutes,
        input.graceMinutes
      ].join("\u0000");
      const cached = sourceFreshnessCache.get(key);
      if (cached) return cached;
      const entry = sourceFreshnessEntry({ ...input, now });
      sourceFreshnessCache.set(key, entry);
      return entry;
    };
    const sunPhases = solarPhasesForDates(
      forecastTimes.map((forecastAt) => localDateForTime(forecastAt, spot.timezone)),
      { lat: spot.lat, lon: spot.lon, timeZone: spot.timezone }
    );

    const windows: ScoredForecastWindow[] = forecastSlots.map(({ forecastAt, timeMs, displayValidTo }) => {
      const displayEndMs = Date.parse(displayValidTo);
      const displayIntervalMinutes = Math.round((displayEndMs - timeMs) / 60_000);
      const tide = interval === "1h"
        ? tideIndex.exact.get(timeMs) ?? null
        : closestByTimeIndex(tideIndex, timeMs, 90 * 60 * 1000);
      const wind = interval === "1h"
        ? windIndex.exact.get(timeMs) ?? null
        : worstWindInWindowFromIndex(windIndex, timeMs, displayEndMs, spot);
      const preferred = waveSelectionsByTime.get(timeMs);
      const regionalSelection = regionalSelections.get(timeMs);
      const missingCdipUpdate = preferred?.row.source_id === CDIP_MOP_SOURCE_ID &&
        !waveDetailsFor(preferred.row).sourceUpdatedAt;
      const storageSelection = missingCdipUpdate ? regionalSelection : preferred;
      // Keep the excluded row's identity for missing-source diagnostics only.
      const selectedWave = storageSelection?.row ?? preferred?.row ?? null;
      const hazards = hazardsByTime.get(timeMs) ?? [];
      const waveDetails = storageSelection ? waveDetailsFor(storageSelection.row) : null;
      const payload = waveDetails?.payload ?? {};
      const regionalPayload = regionalSelection ? waveDetailsFor(regionalSelection.row).payload : null;
      const regional = regionalSelection && regionalPayload
        ? regionalSwellAt(regionalSelection, regionalPayload, timeMs, spot.sourceMap.nwsWaveGrid.forecastGridData, now)
        : null;
      // Regional period and direction are resolved independently at this
      // instant. The public wave interval describes the modeled height.
      let waveSelection = storageSelection;
      if (storageSelection?.row.source_id === NWS_GRID_WAVE_SOURCE_ID && payload.waveHeightLayer !== undefined) {
        const scale = spot.sourceMap.nwsWaveGrid.breakingHeightScale;
        const height = regional && regionalSelection?.row === storageSelection.row &&
          payload.spotId === spot.id && payload.sourceId === NWS_GRID_WAVE_SOURCE_ID &&
          payload.forecastAt === storageSelection.row.forecast_at && payload.breakingHeightScale === scale
          ? nwsHeightAt(payload.waveHeightLayer, timeMs, scale)
          : null;
        waveSelection = height ? {
          row: {
            ...storageSelection.row,
            nearshore_height_m: height.estimatedBreakingHeightM,
            significant_height_m: height.significantHeightM
          },
          validFrom: new Date(height.startMs).toISOString(),
          validTo: new Date(height.endMs).toISOString(),
          sourceResolutionMinutes: Math.round((height.endMs - height.startMs) / 60_000)
        } : undefined;
      }
      const waveClassification = waveDetails?.classification ?? null;
      // Unknown or malformed semantics fail closed: the raw row remains visible
      // through freshness/caveats, but it cannot produce a numeric surf call.
      const wave = waveClassification ? waveSelection?.row ?? null : null;
      const pointRelationship =
        payload.pointRelationship === "direct_nearshore_point" ||
        payload.pointRelationship === "outside_cove_approach_proxy"
          ? payload.pointRelationship
          : null;
      const waveSourceUpdatedAt = waveDetails?.sourceUpdatedAt ??
        (selectedWave?.source_id === CDIP_MOP_SOURCE_ID ? null : selectedWave?.model_cycle_at ?? null);
      const waveHeightFt = metersToFeet(wave?.nearshore_height_m ?? null);
      const usesCurrentRegional = storageSelection?.row.source_id === NWS_GRID_WAVE_SOURCE_ID && payload.regionalSwellLayers !== undefined;
      const peakPeriodSec = usesCurrentRegional
        ? regional?.values.wavePeriod ?? null
        : wave?.swell_period_s ?? wave?.peak_period_s ?? null;
      const primaryDirectionDeg = usesCurrentRegional
        ? regional?.values.primarySwellDirection ?? null
        : wave?.swell_direction_deg ?? wave?.primary_direction_deg ?? null;
      const windSpeedKt = msToKt(wind?.wind_speed_ms ?? null, wind?.original_speed_kt);
      const windGustKt = msToKt(wind?.gust_ms ?? null, wind?.original_gust_kt);
      const windDirectionDeg = wind?.wind_direction_deg ?? null;
      const weatherSummary = wind?.weather_summary ?? null;
      const activeCapabilities: SourceCapability[] = [];
      const caveats: string[] = [];

      if (regionalPayload?.regionalSwellLayers && !regional) {
        caveats.push("NWS regional swell issue or source cell did not match the forecast row.");
      }

      const missingHeight = storageSelection && !waveSelection;
      if (missingHeight) {
        caveats.push("No matching NWS wave height covers this hour.");
      }
      if (missingCdipUpdate) {
        caveats.push("CDIP file update time is missing or invalid. Its wave forecast was ignored.");
      }
      if (waveDetails && selectedWave && !waveClassification) {
        caveats.push(
          `Wave source ${selectedWave.source_id} omitted recognized nearshore semantics; the row was ignored and the surf rating is unknown.`
        );
      } else if (wave && waveHeightFt !== null && peakPeriodSec !== null && primaryDirectionDeg !== null) {
        activeCapabilities.push(wave.nearshore_height_m !== null ? "forecast_wave_nearshore" : "forecast_wave_offshore");
      } else {
        caveats.push("No sourced wave height, period, and direction are available for this window; surf rating is unknown.");
      }
      if (tide) activeCapabilities.push("tide");
      else caveats.push("CO-OPS tide row missing near this window.");
      if (wind && windSpeedKt !== null && (windDirectionDeg !== null || calmWind(windSpeedKt))) activeCapabilities.push("wind");
      else caveats.push("NWS wind row missing or incomplete near this window.");
      const observationSupportsWindow = Boolean(
        observation?.isFresh &&
          Math.abs(timeMs - observationTimeMs) <=
            3 * 60 * 60 * 1000
      );
      if (observationSupportsWindow) activeCapabilities.push("observed_wave");
      else if (observation && !observation.isFresh) {
        caveats.push(`Buoy ${observation.summary.stationId} observation is stale.`);
      }
      if (hazards.length > 0) {
        activeCapabilities.push("hazard");
        caveats.push(...hazards.map((hazard) => `Active NWS hazard: ${hazard.headline}`));
      }

      const runIds = sourceRunIds(
        tide?.source_run_id,
        wind?.source_run_id,
        wave?.source_run_id,
        regional ? regionalSelection?.row.source_run_id : null,
        observationSupportsWindow ? observation?.row.source_run_id : null,
        ...hazards.map((hazard) => hazard.source_run_id)
      );
      // Wave cadence follows the selected source; a window with no wave row
      // declares the CDIP expectation so its missing/late judgment reflects
      // the preferred source for the spot.
      const waveIsGridSource = selectedWave?.source_id === NWS_GRID_WAVE_SOURCE_ID;
      const sourceFreshness: SourceFreshness[] = [
        cachedSourceFreshness({
          capability:
            waveIsGridSource || (selectedWave && selectedWave.nearshore_height_m !== null)
              ? "forecast_wave_nearshore"
              : selectedWave
                ? "forecast_wave_offshore"
                : "forecast_wave_nearshore",
          sourceId: selectedWave?.source_id ?? "wave:unavailable",
          sourceRunId: selectedWave?.source_run_id,
          // A recent ingest cannot establish when a CDIP file was updated.
          updatedAt: missingHeight ? null
            : selectedWave?.source_id === CDIP_MOP_SOURCE_ID
              ? waveSourceUpdatedAt
              : waveSourceUpdatedAt ?? sourceRunUpdatedAt(sourceRunIndex, selectedWave?.source_run_id),
          expectedCadenceMinutes: waveIsGridSource
            ? NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES
            : CDIP_MOP_EXPECTED_CADENCE_MINUTES,
          graceMinutes: waveIsGridSource ? NWS_GRID_WAVE_GRACE_MINUTES : CDIP_MOP_GRACE_MINUTES
        }),
        cachedSourceFreshness({
          capability: "wind",
          sourceId: NWS_POINT_SOURCE_ID,
          sourceRunId: wind?.source_run_id,
          updatedAt:
            wind?.model_cycle_at ?? sourceRunUpdatedAt(sourceRunIndex, wind?.source_run_id),
          expectedCadenceMinutes: NWS_POINT_EXPECTED_CADENCE_MINUTES,
          graceMinutes: NWS_POINT_GRACE_MINUTES
        }),
        cachedSourceFreshness({
          capability: "tide",
          sourceId: COOPS_TIDE_SOURCE_ID,
          sourceRunId: tide?.source_run_id,
          updatedAt: sourceRunUpdatedAt(sourceRunIndex, tide?.source_run_id),
          expectedCadenceMinutes: COOPS_TIDE_EXPECTED_CADENCE_MINUTES,
          graceMinutes: COOPS_TIDE_GRACE_MINUTES
        }),
        cachedSourceFreshness({
          capability: "observed_wave",
          sourceId: observation ? `ndbc-${observation.summary.stationId}` : "ndbc:preferred",
          sourceRunId: observation?.row.source_run_id,
          updatedAt: observation?.row.observed_at,
          expectedCadenceMinutes: NDBC_EXPECTED_CADENCE_MINUTES,
          graceMinutes: NDBC_GRACE_MINUTES
        })
      ];
      const availableFreshness = sourceFreshness.flatMap((item) =>
        item.freshnessMinutes === null ||
        (item.capability === "observed_wave" && !observationSupportsWindow)
          ? []
          : [item.freshnessMinutes]
      );
      const sourceFreshnessMinutes = availableFreshness.length > 0
        ? Math.max(...availableFreshness)
        : freshnessMinutes(sourceRunIndex, runIds, now);
      const cdipNearshoreHeightScale = finiteNumber(payload.nearshoreHeightScale);
      const usesColdStartTransform =
        waveClassification?.calibrationStatus === "cold_start_uncalibrated" ||
        waveClassification?.calibrationStatus === "proxy_uncalibrated";
      const leadReferenceMs = wave ? waveDetails?.leadReferenceMs ?? Number.NaN : Number.NaN;
      const forecastLeadHours = Number.isFinite(leadReferenceMs)
        ? Math.max(0, (timeMs - leadReferenceMs) / HOUR_MS)
        : Math.max(0, (timeMs - now.getTime()) / HOUR_MS);
      if (wave?.source_id === CDIP_MOP_SOURCE_ID) {
        caveats.push(waveDetails?.sourceIssuedAt
          ? "CDIP confidence uses the forecast horizon from publication."
          : "CDIP publication time unavailable. Confidence uses the horizon from Surf forecast generation.");
        if (waveClassification?.calibrationStatus === "modeled_uncalibrated") {
          caveats.push("Direct CDIP confidence has an uncalibrated-model cap of 89.");
        }
      }
      const input: ForecastWindowInput = {
        spotId,
        forecastAt,
        waveHeightFt,
        peakPeriodSec,
        primaryDirectionDeg,
        tideFt: tide?.tide_ft_mllw ?? null,
        windSpeedKt,
        windDirectionDeg,
        sourceFreshnessMinutes,
        forecastLeadHours,
        usesColdStartTransform,
        calibrationStatus: waveClassification?.calibrationStatus ?? "unavailable",
        activeCapabilities
      };
      const score = scoreSpotWindow(spot, input);

      const rawSignificantHeightFt = metersToFeet(wave?.significant_height_m ?? finiteNumber(payload.significantHeightM));
      const breakingHeightScale = finiteNumber(payload.breakingHeightScale);
      const sourceUrl = typeof payload.sourceUrl === "string" ? payload.sourceUrl : null;
      let waveProvenance: WaveProvenance | null = null;
      if (
        wave?.source_id === NWS_GRID_WAVE_SOURCE_ID &&
        rawSignificantHeightFt !== null &&
        waveHeightFt !== null &&
        breakingHeightScale !== null &&
        sourceUrl
      ) {
        waveProvenance = {
          sourceId: wave.source_id,
          provider: "NOAA/NWS MTR coastal grid",
          sourceUrl,
          sourceUpdatedAt: waveSourceUpdatedAt ?? wave.model_cycle_at,
          rawSignificantHeightFt,
          breakingHeightScale,
          estimatedBreakingHeightFt: waveHeightFt,
          heightSemantics: "estimated_breaking_height",
          derivation: "nws_coastal_grid_spot_scale"
        };
        caveats.push(
          `Breaking height is a cold-start estimate from NWS coastal-grid significant wave height × ${breakingHeightScale.toFixed(2)} spot scale.`
        );
      }
      const modelPointId = typeof payload.modelPointId === "string" ? payload.modelPointId : null;
      const modelPointWaterDepthM = finiteNumber(payload.modelPointWaterDepthM);
      const modelPointShoreNormalDeg = finiteNumber(payload.modelPointShoreNormalDeg);
      const exposureAdjustedPointHeightM = finiteNumber(payload.exposureAdjustedPointHeightM);
      const experimentalBreakingHeightM = finiteNumber(payload.experimentalBreakingHeightM);
      const shoalingFactor = finiteNumber(payload.shoalingFactor);
      const totalHeightFactor = finiteNumber(payload.totalHeightFactor);
      const breakerIndex = finiteNumber(payload.breakerIndex);
      const breakingDepthM = finiteNumber(payload.breakingDepthM);
      const incidenceAngleDeg = finiteNumber(payload.incidenceAngleDeg);
      if (
        wave?.source_id === CDIP_MOP_SOURCE_ID &&
        rawSignificantHeightFt !== null &&
        waveHeightFt !== null &&
        cdipNearshoreHeightScale !== null &&
        exposureAdjustedPointHeightM !== null &&
        sourceUrl &&
        waveSourceUpdatedAt &&
        modelPointId &&
        modelPointWaterDepthM !== null &&
        pointRelationship
      ) {
        waveProvenance = {
          sourceId: wave.source_id,
          provider: "CDIP MOP nearshore model",
          sourceUrl,
          sourceUpdatedAt: waveSourceUpdatedAt,
          modelCycleAt: null,
          seriesStartAt: wave.model_cycle_at,
          sourceIssuedAt: waveDetails?.sourceIssuedAt ?? null,
          rawSignificantHeightFt,
          breakingHeightScale: cdipNearshoreHeightScale,
          exposureScale: cdipNearshoreHeightScale,
          shoalingFactor: shoalingFactor ?? undefined,
          totalHeightFactor: totalHeightFactor ?? undefined,
          breakerIndex: breakerIndex ?? undefined,
          breakingDepthM: breakingDepthM ?? undefined,
          incidenceAngleDeg: incidenceAngleDeg ?? undefined,
          experimentalBreakingHeightFt: metersToFeet(experimentalBreakingHeightM),
          transformMethod:
            payload.transformMethod === "linear-energy-flux-snell-depth-limited"
              ? payload.transformMethod
              : undefined,
          transformVersion:
            payload.transformVersion === "bulk-hs-linear-shoaling-v1"
              ? payload.transformVersion
              : undefined,
          estimatedBreakingHeightFt: null,
          modeledNearshoreSignificantHeightFt: waveHeightFt,
          heightSemantics: "modeled_significant_wave_height_not_breaking_face_height",
          modelPointId,
          modelPointWaterDepthM,
          modelPointShoreNormalDeg: modelPointShoreNormalDeg ?? undefined,
          pointRelationship,
          sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
          derivation:
            pointRelationship === "outside_cove_approach_proxy"
              ? "cdip_mop_point_hs_spot_scale"
              : "cdip_mop_point_hs"
        };
        caveats.push(
          pointRelationship === "outside_cove_approach_proxy"
            ? `${spot.name} uses CDIP ${modelPointId} modeled approach Hs × ${cdipNearshoreHeightScale.toFixed(2)} explicit spot scale; this proxy is not break-specific or breaking-wave face truth.`
            : `CDIP ${modelPointId} is modeled significant wave height at ${modelPointWaterDepthM} m, not observed breaking-wave face height.`
        );
        if (experimentalBreakingHeightM !== null) {
          caveats.push(
            "An experimental bulk-Hs breaking proxy is retained for backtesting only and does not affect the displayed height or score."
          );
        }
        caveats.push("CDIP HTTP Last-Modified is the source-file update time, not an underlying model cycle.");
      }

      const mapped = spot.sourceMap.cdipMop.modelPoint;
      const power = payload.pointPower && waveProvenance?.sourceId === CDIP_MOP_SOURCE_ID &&
        mapped && mapped.id === modelPointId && mapped.waterDepthM === modelPointWaterDepthM &&
        mapped.relationship === pointRelationship && wave && payload.forecastAt === wave.forecast_at &&
        sourceFreshness.some((s) => s.sourceId === CDIP_MOP_SOURCE_ID && s.status === "fresh")
        ? powerAt(payload, mapped, timeMs)
        : undefined;
      const waveState: WaveState | null = wave && waveClassification && waveSelection
        ? {
            ...(power && { pointPower: power }),
            semantics: waveClassification.semantics,
            calibrationStatus: waveClassification.calibrationStatus,
            validFrom: waveSelection.validFrom,
            validTo: waveSelection.validTo,
            sourceResolutionHours: waveSelection.sourceResolutionMinutes / 60,
            modeledNearshoreHeightFt:
              wave.source_id === CDIP_MOP_SOURCE_ID ? waveHeightFt : rawSignificantHeightFt,
            breakingSurfHeightFt:
              wave.source_id === NWS_GRID_WAVE_SOURCE_ID ? waveHeightFt : null,
            periodSec: peakPeriodSec,
            directionDeg: primaryDirectionDeg
          }
        : null;
      const surfaceCondition = surfaceConditionForWind(spot, {
        windSpeedKt,
        windDirectionDeg
      });
      // A measured speed retains its source interval even when NWS reports VRB.
      const windAvailable = Boolean(wind && windSpeedKt !== null);
      const tideAvailable = Boolean(tide);
      const waveAvailable = Boolean(waveState);
      const primarySwell = usesCurrentRegional ? regional?.swell.primary ?? null : wave?.source_id === CDIP_MOP_SOURCE_ID
        ? null
        : swellComponent(
            wave?.swell_height_m ?? payload.primarySwellHeightM,
            wave?.swell_period_s ?? payload.primarySwellPeriodS,
            wave?.swell_direction_deg ?? payload.primarySwellDirectionDeg
          );
      const secondarySwell = usesCurrentRegional ? regional?.swell.secondary ?? null : wave?.source_id === CDIP_MOP_SOURCE_ID
        ? null
        : swellComponent(
            payload.secondarySwellHeightM,
            payload.secondarySwellPeriodS,
            payload.secondarySwellDirectionDeg
          );
      const tideValidFrom = tide?.forecast_at ?? forecastAt;
      const tideValidFromMs = tide
        ? tideIndex.timeByRow.get(tide) ?? Date.parse(tideValidFrom)
        : timeMs;
      const tideValidTo = new Date(tideValidFromMs + HOUR_MS).toISOString();
      const windValidFrom = wind?.forecast_at ?? forecastAt;
      const windValidFromMs = Date.parse(windValidFrom);
      const windValidTo = wind?.period_end_at ?? new Date(windValidFromMs + HOUR_MS).toISOString();

      return {
        ...score,
        waveHeightFt,
        peakPeriodSec,
        primaryDirectionDeg,
        tideFt: input.tideFt,
        tideTrend:
          tide?.tide_trend === "rising" ||
          tide?.tide_trend === "falling" ||
          tide?.tide_trend === "steady" ||
          tide?.tide_trend === "unknown"
            ? tide.tide_trend
            : null,
        windSpeedKt,
        windGustKt,
        windDirectionDeg,
        weatherSummary,
        surfaceCondition,
        sourceFreshnessMinutes,
        activeCapabilities,
        sourceRunIds: runIds,
        caveats,
        primarySwell,
        secondarySwell,
        regionalSwell: regional?.swell ?? null,
        waveProvenance,
        waveState,
        resolution: {
          wave: resolutionFor({
            available: waveAvailable,
            sourceIntervalMinutes: waveSelection?.sourceResolutionMinutes ?? null,
            displayIntervalMinutes,
            method:
              waveSelection?.validFrom === forecastAt &&
              waveSelection.sourceResolutionMinutes === displayIntervalMinutes
                ? "exact"
                : "held",
            validFrom: waveSelection?.validFrom ?? forecastAt,
            validTo: waveSelection?.validTo ?? displayValidTo
          }),
          wind: resolutionFor({
            available: windAvailable,
            sourceIntervalMinutes: Math.max(1, Math.round((Date.parse(windValidTo) - windValidFromMs) / 60_000)),
            displayIntervalMinutes,
            method: interval === "1h" ? "exact" : "aggregated",
            validFrom: windValidFrom,
            validTo: windValidTo
          }),
          tide: resolutionFor({
            available: tideAvailable,
            sourceIntervalMinutes: 60,
            displayIntervalMinutes,
            method: "exact",
            validFrom: tideValidFrom,
            validTo: tideValidTo
          })
        },
        sourceFreshness
      };
    });
    const usesCdipMop = windows.some((window) => window.waveProvenance?.sourceId === CDIP_MOP_SOURCE_ID);
    const hasMappedCdipMopPoint = spot.sourceMap.cdipMop.modelPoint !== null;
    const sourceNote = spot.sourceMap.nwsWaveGrid.coverageStatus === "absent"
      ? `Only CDIP MOP supplies modeled significant wave height here. Breaking faces are unmeasured. Missing samples stay unknown. NOAA/NDBC buoys provide current context. HTTP Last-Modified dates the file update, which can differ from the model cycle. ${spot.notes}`
      : usesCdipMop
        ? "Wave conditions prefer public CDIP MOP modeled significant wave height at the mapped 10/15 m point, with NOAA/NWS MTR coastal-grid waves retained as fallback and NOAA/NDBC buoys as current context. CDIP Hs is not observed breaking-wave face height; any mapped approach proxy retains its explicit per-spot scale and relationship. An experimental breaking proxy is retained for future evaluation but does not affect the displayed height or score. HTTP Last-Modified is a source-file update, not a model cycle."
        : !hasMappedCdipMopPoint
          ? `${spot.name} has no verified CDIP MOP point mapping and remains uncalibrated on official NOAA/NWS MTR coastal-grid data as the fallback. Its visible spot scale is a cold-start estimate, not breaking-wave truth; NOAA/NDBC buoys provide current context.`
          : "CDIP MOP is mapped but no usable row was available for this window, so wave conditions use the official NOAA/NWS MTR coastal-grid fallback with NOAA/NDBC buoy context. The NWS spot scale is a visible cold-start breaking-height estimate. Missing wave data returns an unknown call.";
    const { stationId, localSubordinateStation } = spot.sourceMap.coopsTide;
    const eventsFor = (id: string): TideEvent[] => tideEventRows.flatMap((row) => {
      if (row.station_id !== id) return [];
      if (row.event_type !== "high" && row.event_type !== "low") return [];
      return [{
        stationId: row.station_id,
        eventAt: row.event_at,
        type: row.event_type,
        heightFtMllw: row.tide_ft_mllw,
        sourceRunId: row.source_run_id
      }];
    });
    const forecastHazards = hazardRows.map(forecastHazardFor);

    return publicForecastResponse({
      spot,
      windows,
      interval,
      generatedAt: now.toISOString(),
      sourceNote,
      observation: observation?.summary ?? null,
      observations,
      tideEvents: eventsFor(stationId),
      localTideEvents: localSubordinateStation && eventsFor(localSubordinateStation.stationId),
      hazards: forecastHazards,
      alertCheck,
      sunPhases,
      issueDelta: issueDelta(forecastIssues, forecastSnapshotRows)
    });
  } catch (error) {
    if (options.failOnReadError) throw error;
    console.error(
      JSON.stringify({
        event: "forecast_assembly_failed",
        message: "forecast assembly failed",
        spotId,
        interval,
        reasonCode: "forecast_assembly_failed",
        errorName: boundedErrorName(error)
      })
    );
    return unavailableForecast(
      spotId,
      now,
      "Forecast unavailable because normalized source rows could not be read.",
      "Source read failed; no synthetic forecast was substituted and surf rating is unknown.",
      interval
    );
  }
}

export async function buildSynchronizedForecastResponses(
  env: Env,
  spotId: SpotId,
  now = new Date(),
  options: { failOnReadError?: boolean } = {}
): Promise<{ threeHour: ForecastResponse; hourly: ForecastResponse }> {
  const unavailable = () => ({
    threeHour: unavailableForecast(
      spotId,
      now,
      "Forecast unavailable because normalized source rows could not be read.",
      "Source read failed; no synthetic forecast was substituted and surf rating is unknown.",
      "3h"
    ),
    hourly: unavailableForecast(
      spotId,
      now,
      "Forecast unavailable because normalized source rows could not be read.",
      "Source read failed; no synthetic forecast was substituted and surf rating is unknown.",
      "1h"
    )
  });
  if (typeof env.DB?.prepare !== "function") {
    if (options.failOnReadError) {
      throw new Error("D1 binding does not expose prepare() for forecast assembly");
    }
    return unavailable();
  }

  try {
    const spot = getSpotProfile(spotId);
    // Every local three-hour anchor is also an hourly slot, including DST.
    const forecastTimes = stableHourlyForecastTimes(now, DISPLAY_HORIZON_HOURS, spot.timezone);
    const sourceRows = await loadForecastSourceRows(
      env.DB,
      spotId,
      now,
      forecastTimes,
      "1h"
    );
    // Assembly is deterministic and read-free once the shared source snapshot
    // is loaded. Fail the pair together so 1h and 3h can never publish from
    // different D1 reads or generation times.
    const buildOptions: BuildForecastOptions = {
      failOnReadError: true,
      sourceRows
    };
    const threeHour = await buildForecastResponse(env, spotId, now, "3h", buildOptions);
    const hourly = await buildForecastResponse(env, spotId, now, "1h", buildOptions);
    const phasesByDate = new Map(
      (hourly.sunPhases ?? []).map((phase) => [phase.localDate, phase])
    );
    const localDates = [
      ...new Set(
        hourly.windows.map((window) =>
          localDateForTime(window.forecastAt, hourly.spot.timezone)
        )
      )
    ];
    // Older clients parse at most ten recommendations. Keep automated picks
    // on the five primary dates. Window search reads all seven dates directly.
    const recommendations = localDates.slice(0, PRIMARY_SPOT_DAYS).flatMap((localDate) => {
      const phase = phasesByDate.get(localDate);
      const startMs = phase ? Date.parse(phase.firstLight) : Number.NaN;
      const endMs = phase ? Date.parse(phase.lastLight) : Number.NaN;
      const candidates = hourly.windows
        .filter(
          (window) =>
            localDateForTime(window.forecastAt, hourly.spot.timezone) === localDate
        )
        .map((window) => {
          const forecastAtMs = Date.parse(window.forecastAt);
          return {
            windowId: window.forecastAt,
            forecastAt: window.forecastAt,
            isDaylight:
              Number.isFinite(startMs) &&
              Number.isFinite(endMs) &&
              intervalOverlapsCivilLight(
                window.forecastAt,
                new Date(forecastAtMs + HOUR_MS).toISOString(),
                phase!.firstLight,
                phase!.lastLight
              ),
            civilLightStartAt: phase?.firstLight ?? null,
            civilLightEndAt: phase?.lastLight ?? null,
            ratingStatus: window.ratingStatus,
            surfaceCondition:
              window.surfaceCondition ?? surfaceConditionForWind(hourly.spot, window),
            score: window.score,
            confidence: window.confidence
          };
        });
      return selectCanonicalRecommendationWindows(candidates, now).flatMap((selection) => {
        const representative = hourly.windows.find(
          (window) => window.forecastAt === selection.representativeWindowId
        );
        return representative
          ? [{
              localDate,
              representative,
              constituentWindowIds: selection.constituentWindowIds,
              startAt: selection.startAt,
              endAt: selection.endAt
            }]
          : [];
      });
    });
    return {
      threeHour: publicForecastResponse({ ...threeHour, recommendations }),
      hourly: publicForecastResponse({ ...hourly, recommendations })
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "synchronized_forecast_assembly_failed",
        message: "synchronized forecast assembly failed",
        spotId,
        reasonCode: "synchronized_forecast_assembly_failed",
        errorName: boundedErrorName(error)
      })
    );
    if (options.failOnReadError) throw error;
    return unavailable();
  }
}
