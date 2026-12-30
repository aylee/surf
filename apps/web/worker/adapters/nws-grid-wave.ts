import type { SpotId } from "@surf/contracts";
import type { NorcalSpotProfile } from "@surf/forecast-core";
import type { AdapterOutcome, AdapterStatus, SourceCaveat, SourceFetch } from "./types";
import { combineStatus, errorMessage } from "./types";
import { PUBLIC_FEED_USER_AGENT } from "./http";
import { boundedText } from "../request-body";
import { DISPLAY_HORIZON_HOURS, stableThreeHourForecastTimes, threeHourValidityFor } from "../time";

export const NWS_GRID_WAVE_SOURCE_ID = "nws:mtr-grid-wave";
// The MTR coastal marine grid's `properties.updateTime` advances with office
// grid refreshes, observed every several hours. This is the fallback wave
// source, so late is declared only well past a full package cycle.
export { NWS_GRID_WAVE_EXPECTED_CADENCE_MINUTES, NWS_GRID_WAVE_GRACE_MINUTES } from "@surf/contracts";

type NwsGridValue = {
  validTime?: unknown;
  value?: unknown;
};

type NwsGridLayer = {
  uom?: unknown;
  values?: unknown;
};

type NwsGridWaveProperties = {
  updateTime?: unknown;
  validTimes?: unknown;
  waveHeight?: NwsGridLayer;
  wavePeriod?: NwsGridLayer;
  wavePeriod2?: NwsGridLayer;
  primarySwellHeight?: NwsGridLayer;
  primarySwellDirection?: NwsGridLayer;
  secondarySwellHeight?: NwsGridLayer;
  secondarySwellDirection?: NwsGridLayer;
  windWaveHeight?: NwsGridLayer;
};

type NwsGridWaveResponse = {
  properties?: NwsGridWaveProperties;
};

export type NwsGridWaveForecastRow = {
  spotId: SpotId;
  sourceId: typeof NWS_GRID_WAVE_SOURCE_ID;
  sourceUrl: string;
  // The existing D1 issue key uses this field. NWS only supplies updateTime.
  modelCycleAt: string;
  sourceUpdatedAt?: string;
  forecastAt: string;
  leadHour: number;
  significantHeightM: number | null;
  estimatedBreakingHeightM: number | null;
  breakingHeightScale: number;
  primarySwellHeightM: number | null;
  primarySwellPeriodS: number | null;
  primarySwellDirectionDeg: number | null;
  secondarySwellHeightM: number | null;
  secondarySwellPeriodS: number | null;
  secondarySwellDirectionDeg: number | null;
  windWaveHeightM: number | null;
  /** Absent only on legacy three-hour snapshots. Empty samples mean a real gap. */
  waveHeightLayer?: GridLayer;
  regionalSwellLayers?: RegionalSwellLayers;
};

export type NwsGridWaveMetadata = {
  spotCount: number;
  rowCount: number;
  requestUrls: string[];
  rowCountBySpot: Record<string, number>;
  modelCycleBySpot: Record<string, string>;
  windowEnd: string | null;
};

export type ParsedNwsValidTime = {
  startMs: number;
  endMs: number;
};

const EXPECTED_UNITS = {
  waveHeight: "wmoUnit:m",
  wavePeriod: "nwsUnit:s",
  wavePeriod2: "nwsUnit:s",
  primarySwellHeight: "wmoUnit:m",
  primarySwellDirection: "wmoUnit:degree_(angle)",
  secondarySwellHeight: "wmoUnit:m",
  secondarySwellDirection: "wmoUnit:degree_(angle)",
  windWaveHeight: "wmoUnit:m"
} as const;

export const REGIONAL_SWELL_LAYERS = [
  "primarySwellHeight", "wavePeriod", "primarySwellDirection",
  "secondarySwellHeight", "wavePeriod2", "secondarySwellDirection"
] as const;

export type RegionalSwellLayerName = typeof REGIONAL_SWELL_LAYERS[number];
type GridSample = ParsedNwsValidTime & { value: number };
type GridLayer = { unit: string | null; samples: GridSample[] };
type RegionalSwellLayers = Record<RegionalSwellLayerName, GridLayer>;

// NWS combines equal hourly values into intervals. Split only at provider
// boundaries and leave overlaps (including null readings) unavailable.
function gridLayer(properties: NwsGridWaveProperties, name: RegionalSwellLayerName | "waveHeight") {
  const layer = properties[name];
  const unit = typeof layer?.uom === "string" ? layer.uom : null;
  const readings = unit === EXPECTED_UNITS[name] ? layerValues(layer) : [];
  const events = readings.flatMap((item) => {
    const interval = parseNwsValidTime(item?.validTime);
    if (!interval) return [];
    const sample = { value: finiteNumber(item?.value) };
    return [
      { ms: interval.startMs, sample, start: true },
      { ms: interval.endMs, sample, start: false }
    ];
  }).sort((a, b) => a.ms - b.ms);
  const active = new Set<{ value: number | null }>();
  const samples: GridSample[] = [];
  let startMs = Number.NaN;
  for (const { ms, sample, start } of events) {
    if (active.size === 1 && ms > startMs) {
      const [only] = active;
      const value = only?.value;
      if (value != null && value >= 0 && (!name.endsWith("Direction") || value <= 360)) {
        samples.push({ startMs, endMs: ms, value });
      }
    }
    if (start) active.add(sample);
    else active.delete(sample);
    startMs = ms;
  }
  return { unit, samples, firstStartMs: events[0]?.ms };
}

export function regionalSwellValuesAt(
  layers: RegionalSwellLayers,
  timeMs: number,
  startMs: number,
  endMs: number
): { values: Record<RegionalSwellLayerName, number | null>; startMs: number; endMs: number } {
  let validFromMs = startMs;
  let validToMs = endMs;
  const values = Object.fromEntries(REGIONAL_SWELL_LAYERS.map((name) => {
    const layer = layers[name];
    const samples = layer?.unit === EXPECTED_UNITS[name] && Array.isArray(layer.samples) ? layer.samples : [];
    let value: number | null = null;
    // Track adjacent bounds even for absent layers so a gap cannot mask a
    // component that becomes available later in the same forecast block.
    for (const sample of samples) {
      const sampleValue = finiteNumber(sample?.value);
      if (sampleValue === null || sampleValue < 0 || (name.endsWith("Direction") && sampleValue > 360) ||
        !Number.isFinite(sample?.startMs) || !Number.isFinite(sample?.endMs) || sample.endMs <= sample.startMs) continue;
      if (sample.startMs <= timeMs) validFromMs = Math.max(validFromMs, sample.startMs);
      if (sample.endMs <= timeMs) validFromMs = Math.max(validFromMs, sample.endMs);
      if (sample.startMs > timeMs) validToMs = Math.min(validToMs, sample.startMs);
      if (sample.endMs > timeMs) validToMs = Math.min(validToMs, sample.endMs);
      if (sample.startMs <= timeMs && timeMs < sample.endMs) {
        value = value === null ? sampleValue : Number.NaN;
      }
    }
    return [name, finiteNumber(value)];
  })) as Record<RegionalSwellLayerName, number | null>;
  return { values, startMs: validFromMs, endMs: validToMs };
}

function isoInstantMs(value: string): number | null {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function isoDurationMs(value: string): number | null {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const durationMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
}

export function parseNwsValidTime(value: unknown): ParsedNwsValidTime | null {
  if (typeof value !== "string") return null;
  const [left, right, extra] = value.split("/");
  if (!left || !right || extra !== undefined) return null;

  const leftDuration = left.startsWith("P") ? isoDurationMs(left) : null;
  const rightDuration = right.startsWith("P") ? isoDurationMs(right) : null;
  if (leftDuration !== null && rightDuration !== null) return null;

  if (rightDuration !== null) {
    const startMs = isoInstantMs(left);
    return startMs === null ? null : { startMs, endMs: startMs + rightDuration };
  }

  if (leftDuration !== null) {
    const endMs = isoInstantMs(right);
    return endMs === null ? null : { startMs: endMs - leftDuration, endMs };
  }

  const startMs = isoInstantMs(left);
  const endMs = isoInstantMs(right);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  return { startMs, endMs };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function layerValues(layer: NwsGridLayer | undefined): NwsGridValue[] {
  return Array.isArray(layer?.values) ? (layer.values as NwsGridValue[]) : [];
}

export function nwsGridLayerValueAt(layer: NwsGridLayer | undefined, forecastAt: string): number | null {
  const targetMs = new Date(forecastAt).getTime();
  if (!Number.isFinite(targetMs)) return null;
  for (const item of layerValues(layer)) {
    const interval = parseNwsValidTime(item?.validTime);
    if (!interval || targetMs < interval.startMs || targetMs >= interval.endMs) continue;
    return finiteNumber(item?.value);
  }
  return null;
}

function isoString(value: unknown): string | null {
  const parsed = typeof value === "string" ? isoInstantMs(value) : null;
  return parsed === null ? null : new Date(parsed).toISOString();
}

function round(value: number, digits = 4): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export function nwsHeightAt(layer: GridLayer, timeMs: number, scale: number) {
  if (layer?.unit !== EXPECTED_UNITS.waveHeight || !Array.isArray(layer.samples)) return null;
  // Hourly output and session filters require uninterrupted coverage.
  const endMs = timeMs + 3_600_000;
  const matches = layer.samples.filter((s) => s?.startMs < endMs && timeMs < s.endMs);
  const sample = matches[0];
  if (matches.length !== 1 || !sample || !Number.isFinite(sample.value) || sample.value < 0 ||
    !Number.isFinite(sample.startMs) || !Number.isFinite(sample.endMs) ||
    !Number.isFinite(new Date(sample.startMs).getTime()) || !Number.isFinite(new Date(sample.endMs).getTime()) ||
    sample.startMs > timeMs || sample.endMs < endMs) return null;
  const estimatedBreakingHeightM = round(sample.value * scale);
  if (!Number.isFinite(estimatedBreakingHeightM)) return null;
  return {
    startMs: sample.startMs,
    endMs: sample.endMs,
    significantHeightM: sample.value,
    estimatedBreakingHeightM
  };
}

function unitCaveats(properties: NwsGridWaveProperties, spotId: SpotId): SourceCaveat[] {
  return Object.entries(EXPECTED_UNITS).flatMap(([field, expected]) => {
    const actual = properties[field as keyof NwsGridWaveProperties];
    if (!actual || typeof actual !== "object" || ("uom" in actual && actual.uom === expected)) return [];
    return [
      {
        code: "nws_grid_wave_unit_mismatch",
        message: `NWS ${spotId} ${field} used ${String("uom" in actual ? actual.uom : undefined)}; expected ${expected}.`
      }
    ];
  });
}

async function fetchSpotGridWave(
  fetcher: SourceFetch,
  spot: NorcalSpotProfile,
  now: Date,
  horizonHours: number,
  horizonEndMs: number | null
): Promise<{
  rows: NwsGridWaveForecastRow[];
  modelCycleAt: string | null;
  requestUrl: string;
  caveats: SourceCaveat[];
  errors: string[];
}> {
  const mapping = spot.sourceMap.nwsWaveGrid;
  const requestUrl = mapping.forecastGridData;
  const response = await fetcher(requestUrl, {
    headers: {
      Accept: "application/geo+json",
      "User-Agent": PUBLIC_FEED_USER_AGENT
    },
    redirect: "manual"
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return {
      rows: [],
      modelCycleAt: null,
      requestUrl,
      caveats: [],
      errors: [`NWS grid wave ${spot.id} returned HTTP ${response.status}`]
    };
  }

  const payload = JSON.parse(await boundedText(response, 2 * 1024 * 1024)) as NwsGridWaveResponse;
  const properties = payload.properties;
  const modelCycleAt = isoString(properties?.updateTime);
  if (!properties || !modelCycleAt) {
    return {
      rows: [],
      modelCycleAt,
      requestUrl,
      caveats: [],
      errors: [`NWS grid wave ${spot.id} omitted a valid properties.updateTime.`]
    };
  }

  const caveats = unitCaveats(properties, spot.id);
  if (properties.waveHeight?.uom !== EXPECTED_UNITS.waveHeight) {
    return {
      rows: [],
      modelCycleAt,
      requestUrl,
      caveats,
      errors: [`NWS grid wave ${spot.id} used unexpected units; refusing to score the response.`]
    };
  }
  const layers = REGIONAL_SWELL_LAYERS.map((name) => ({ name, ...gridLayer(properties, name) }));
  const heights = gridLayer(properties, "waveHeight");
  const times = stableThreeHourForecastTimes(now, horizonHours, spot.timezone);
  // A newer issue can begin partway through a block. Keep elapsed hours
  // before its coverage on the prior issue. From the first covered hour
  // onward, even explicit gaps in this issue take precedence.
  const replayBefore = heights.firstStartMs === undefined ? -Infinity
    : Math.floor(Math.min(heights.firstStartMs, now.getTime()) / 3_600_000) * 3_600_000;
  const readings: GridSample[] = [];
  const rows = times.flatMap((blockAt, index) => {
    const startMs = Math.max(Date.parse(blockAt), replayBefore);
    const nextAt = times[index + 1] ?? threeHourValidityFor(blockAt, spot.timezone).validTo;
    const endMs = Math.min(Date.parse(nextAt), horizonEndMs ?? Number.POSITIVE_INFINITY);
    if (startMs >= endMs) return [];
    const forecastAt = new Date(startMs).toISOString();
    const regionalSwellLayers = Object.fromEntries(layers.map(({ name, unit, samples }) => {
      return [name, { unit, samples: samples.filter((sample) => sample.startMs < endMs && sample.endMs > startMs) }];
    })) as RegionalSwellLayers;
    const { values } = regionalSwellValuesAt(regionalSwellLayers, startMs, startMs, endMs);
    const waveHeightLayer = {
      unit: heights.unit,
      samples: heights.samples.filter((sample) => sample.startMs < endMs && sample.endMs > startMs)
    };
    // Retain the provider's true bounds for provenance. Only an entire
    // display hour within this request can establish a usable marine cell.
    for (const sample of waveHeightLayer.samples) {
      const firstHour = Math.ceil(Math.max(startMs, sample.startMs) / 3_600_000) * 3_600_000;
      if (firstHour + 3_600_000 <= Math.min(endMs, sample.endMs)) readings.push(sample);
    }
    const height = nwsHeightAt(waveHeightLayer, startMs, mapping.breakingHeightScale);

    const row: NwsGridWaveForecastRow = {
      spotId: spot.id,
      sourceId: NWS_GRID_WAVE_SOURCE_ID,
      sourceUrl: requestUrl,
      modelCycleAt,
      sourceUpdatedAt: modelCycleAt,
      forecastAt,
      leadHour: Math.max(
        0,
        Math.round((new Date(forecastAt).getTime() - new Date(modelCycleAt).getTime()) / 3_600_000)
      ),
      significantHeightM: height?.significantHeightM ?? null,
      estimatedBreakingHeightM: height?.estimatedBreakingHeightM ?? null,
      breakingHeightScale: mapping.breakingHeightScale,
      primarySwellHeightM: values.primarySwellHeight,
      primarySwellPeriodS: values.wavePeriod,
      primarySwellDirectionDeg: values.primarySwellDirection,
      secondarySwellHeightM: values.secondarySwellHeight,
      secondarySwellPeriodS: values.wavePeriod2,
      secondarySwellDirectionDeg: values.secondarySwellDirection,
      windWaveHeightM: properties.windWaveHeight?.uom === EXPECTED_UNITS.windWaveHeight
        ? nwsGridLayerValueAt(properties.windWaveHeight, forecastAt)
        : null,
      waveHeightLayer,
      regionalSwellLayers
    };
    return [row];
  });

  if (!readings.length) {
    return {
      rows: [],
      modelCycleAt,
      requestUrl,
      caveats,
      errors: [`NWS grid wave ${spot.id} returned no usable waveHeight values for the ${horizonHours}-hour horizon.`]
    };
  }

  if (readings.every(({ value }) => value === 0)) {
    return {
      rows: [],
      modelCycleAt,
      requestUrl,
      caveats: [
        ...caveats,
        {
          code: "nws_grid_wave_all_zero",
          message: `NWS grid ${mapping.office}/${mapping.gridX},${mapping.gridY} returned all-zero wave heights for ${spot.id}; treating the marine mapping as unavailable.`
        }
      ],
      errors: [`NWS grid wave ${spot.id} returned all-zero wave heights.`]
    };
  }

  return { rows, modelCycleAt, requestUrl, caveats, errors: [] };
}

export async function fetchNwsGridWaveForSpots(
  spots: NorcalSpotProfile[],
  options: {
    fetcher?: SourceFetch;
    now?: Date;
    horizonHours?: number;
    horizonEndAt?: string;
  } = {}
): Promise<AdapterOutcome<NwsGridWaveForecastRow, NwsGridWaveMetadata>> {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? new Date();
  const horizonHours = options.horizonHours ?? DISPLAY_HORIZON_HOURS;
  const horizonEndMs = options.horizonEndAt === undefined
    ? null
    : Date.parse(options.horizonEndAt);
  if (
    horizonEndMs !== null &&
    (!Number.isFinite(horizonEndMs) || horizonEndMs <= now.getTime())
  ) {
    throw new Error("NWS grid-wave horizonEndAt must be a valid instant after now");
  }
  // A marine point can provide wind and alerts without usable wave guidance.
  const configured = spots.filter((spot) => spot.sourceMap.nwsWaveGrid.coverageStatus === "verified");
  const outcomes = await Promise.all(
    configured.map(async (spot) => {
      try {
        return await fetchSpotGridWave(fetcher, spot, now, horizonHours, horizonEndMs);
      } catch (error) {
        return {
          rows: [],
          modelCycleAt: null,
          requestUrl: spot.sourceMap.nwsWaveGrid.forecastGridData,
          caveats: [],
          errors: [`NWS grid wave ${spot.id}: ${errorMessage(error)}`]
        };
      }
    })
  );

  const rows = outcomes.flatMap((outcome) => outcome.rows);
  const caveats = outcomes.flatMap((outcome) => outcome.caveats);
  for (const spot of spots) {
    if (spot.sourceMap.nwsWaveGrid.coverageStatus === "absent") {
      caveats.push({ code: "nws_grid_wave_unavailable", message: `${spot.name} has no NWS wave fallback.` });
    }
  }
  const errors = outcomes.flatMap((outcome) => outcome.errors);
  const statuses: AdapterStatus[] = outcomes.map((outcome) =>
    outcome.rows.length > 0 && outcome.errors.length === 0 ? "success" : "failure"
  );
  const rowCountBySpot = Object.fromEntries(configured.map((spot, index) => [spot.id, outcomes[index]?.rows.length ?? 0]));
  const modelCycleBySpot = Object.fromEntries(
    configured.flatMap((spot, index) => {
      const modelCycleAt = outcomes[index]?.modelCycleAt;
      return modelCycleAt ? [[spot.id, modelCycleAt]] : [];
    })
  );

  return {
    sourceId: NWS_GRID_WAVE_SOURCE_ID,
    provider: "NOAA/NWS MTR coastal grid",
    capabilities: ["forecast_wave_nearshore"],
    status: spots.length > 0 && configured.length === 0 ? "success" : combineStatus(statuses),
    rows,
    caveats,
    errors,
    fetchedAt: new Date().toISOString(),
    metadata: {
      spotCount: configured.length,
      rowCount: rows.length,
      requestUrls: outcomes.map((outcome) => outcome.requestUrl),
      rowCountBySpot,
      modelCycleBySpot,
      windowEnd: horizonEndMs === null ? null : new Date(horizonEndMs).toISOString()
    }
  };
}
