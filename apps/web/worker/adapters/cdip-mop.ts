import type { SpotId } from "@surf/contracts";
import { cdipPower, POWER_QUERY_SUFFIX, type CdipPower } from "./cdip-power";
import { estimateBreakingWaveHeight, type NorcalSpotProfile } from "@surf/forecast-core";
import type { AdapterOutcome, AdapterStatus, SourceCaveat, SourceFetch } from "./types";
import { combineStatus, errorMessage } from "./types";
import { PUBLIC_FEED_USER_AGENT } from "./http";
import { DISPLAY_HORIZON_HOURS } from "../time";

export const CDIP_MOP_SOURCE_ID = "cdip:mop-forecast";
export const CDIP_MOP_DOCUMENTATION_URL =
  "https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html";
// Cadence follows the file update. The series can begin days before publication.
export const CDIP_MOP_EXPECTED_CADENCE_MINUTES = 360;
export const CDIP_MOP_GRACE_MINUTES = 180;

const MAX_RESPONSE_BYTES = 64 * 1024;
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const ARRAY_NAMES = ["waveTime", "waveHs", "waveTp", "waveDp", "waveDm"] as const;

type CdipArrayName = (typeof ARRAY_NAMES)[number];

export type ParsedCdipMopSample = {
  pointPower?: CdipPower;
  epochSeconds: number;
  significantHeightM: number;
  peakPeriodS: number;
  peakDirectionDeg: number;
  meanDirectionDeg: number | null;
};

export type ParsedCdipMopAscii = {
  declaredRowCount: number;
  skippedRowCount: number;
  missingMeanDirectionCount: number;
  samples: ParsedCdipMopSample[];
};

export type CdipMopForecastRow = {
  pointPower?: CdipPower;
  spotId: SpotId;
  sourceId: typeof CDIP_MOP_SOURCE_ID;
  sourceUrl: string;
  metadataUrl: string;
  sourceFileUrl: string;
  sourceUpdatedAt: string;
  sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle";
  /** Legacy D1 key for the series start, paired with the series-relative leadHour. */
  modelCycleAt: string;
  sourceIssuedAt?: string | null;
  modelPointId: string;
  modelPointLat: number;
  modelPointLon: number;
  modelPointWaterDepthM: number;
  modelPointShoreNormalDeg: number;
  pointRelationship: "direct_nearshore_point" | "outside_cove_approach_proxy";
  forecastAt: string;
  leadHour: number;
  significantHeightM: number;
  nearshoreHeightM: number;
  exposureAdjustedPointHeightM: number;
  experimentalBreakingHeightM: number | null;
  breakingDepthM: number | null;
  shoalingFactor: number | null;
  totalHeightFactor: number | null;
  breakerIndex: number | null;
  incidenceAngleDeg: number | null;
  transformMethod: "linear-energy-flux-snell-depth-limited" | null;
  transformVersion: "bulk-hs-linear-shoaling-v1";
  nearshoreHeightScale: number;
  peakPeriodS: number;
  peakDirectionDeg: number;
  meanDirectionDeg: number | null;
  heightSemantics: "modeled_significant_wave_height_not_breaking_face_height";
};

export type CdipMopMetadata = {
  configuredSpotIds: SpotId[];
  unavailableSpotIds: SpotId[];
  requestUrls: string[];
  metadataUrls: string[];
  sourceFileUrls: string[];
  rowCountBySpot: Record<string, number>;
  sourceUpdatedAtBySpot: Record<string, string>;
  modelCycleAtBySpot: Record<string, string>;
  modelPointBySpot: Record<string, string>;
  documentationUrl: string;
  sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle";
  windowEnd: string;
};

type SpotFetchResult = {
  spotId: SpotId;
  status: AdapterStatus;
  rows: CdipMopForecastRow[];
  sourceUpdatedAt: string | null;
  modelCycleAt: string | null;
  requestUrl: string;
  metadataUrl: string;
  sourceFileUrl: string;
  caveats: SourceCaveat[];
  errors: string[];
};

function parseArraySection(text: string, name: CdipArrayName): { declaredLength: number; values: number[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = new RegExp(`^${name}\\[(\\d+)\\]$`);
  const matches = lines.flatMap((line, index) => (header.test(line.trim()) ? [index] : []));
  if (matches.length !== 1) {
    throw new Error(`CDIP ASCII expected exactly one ${name}[n] data section; found ${matches.length}.`);
  }

  const headerMatch = header.exec(lines[matches[0]!]!.trim());
  const declaredLength = Number(headerMatch?.[1]);
  if (!Number.isSafeInteger(declaredLength) || declaredLength <= 0) {
    throw new Error(`CDIP ASCII ${name} declared an invalid length.`);
  }

  const valueLines: string[] = [];
  for (let index = matches[0]! + 1; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed.length === 0) break;
    if (ARRAY_NAMES.some((candidate) => new RegExp(`^${candidate}\\[\\d+\\]$`).test(trimmed))) break;
    valueLines.push(trimmed);
  }
  const tokens = valueLines.join(" ").split(",").map((token) => token.trim());
  if (tokens.length !== declaredLength || tokens.some((token) => token.length === 0)) {
    throw new Error(
      `CDIP ASCII ${name} declared ${declaredLength} values but contained ${tokens.length}.`
    );
  }
  const values = tokens.map((token) => Number(token));
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error(`CDIP ASCII ${name} contained a non-finite numeric value.`);
  }
  return { declaredLength, values };
}

function validDirection(value: number): boolean {
  return value >= 0 && value <= 360;
}

function isFill(value: number): boolean {
  return value <= -999;
}

export function parseCdipMopAscii(
  text: string,
  spectrum?: { das: string; point: { id: string; waterDepthM: number } }
): ParsedCdipMopAscii {
  const arrays = Object.fromEntries(
    ARRAY_NAMES.map((name) => [name, parseArraySection(text, name)])
  ) as Record<CdipArrayName, { declaredLength: number; values: number[] }>;
  const lengths = new Set(ARRAY_NAMES.map((name) => arrays[name].declaredLength));
  if (lengths.size !== 1) {
    throw new Error("CDIP ASCII bulk arrays declared different lengths.");
  }

  const declaredRowCount = arrays.waveTime.declaredLength;
  const power = spectrum
    ? cdipPower(text, spectrum.das, spectrum.point, arrays.waveTime.values, arrays.waveHs.values)
    : [];
  const samples: ParsedCdipMopSample[] = [];
  let skippedRowCount = 0;
  let missingMeanDirectionCount = 0;
  let previousEpochSeconds = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < declaredRowCount; index += 1) {
    const epochSeconds = arrays.waveTime.values[index]!;
    const significantHeightM = arrays.waveHs.values[index]!;
    const peakPeriodS = arrays.waveTp.values[index]!;
    const peakDirectionDeg = arrays.waveDp.values[index]!;
    const rawMeanDirection = arrays.waveDm.values[index]!;
    const timestampMs = epochSeconds * 1000;

    if (
      !Number.isSafeInteger(epochSeconds) ||
      !Number.isFinite(new Date(timestampMs).getTime()) ||
      epochSeconds <= previousEpochSeconds ||
      isFill(significantHeightM) ||
      significantHeightM < 0 ||
      isFill(peakPeriodS) ||
      peakPeriodS <= 0 ||
      isFill(peakDirectionDeg) ||
      !validDirection(peakDirectionDeg)
    ) {
      skippedRowCount += 1;
      continue;
    }

    previousEpochSeconds = epochSeconds;
    const meanDirectionDeg = isFill(rawMeanDirection) || !validDirection(rawMeanDirection)
      ? null
      : rawMeanDirection;
    if (meanDirectionDeg === null) missingMeanDirectionCount += 1;
    samples.push({
      ...(power[index] && { pointPower: power[index] }),
      epochSeconds,
      significantHeightM,
      peakPeriodS,
      peakDirectionDeg,
      meanDirectionDeg
    });
  }

  if (samples.length === 0) throw new Error("CDIP ASCII contained no usable bulk wave rows.");
  if (samples.every((sample) => sample.significantHeightM === 0)) {
    throw new Error("CDIP ASCII bulk wave rows were all zero height; refusing to treat them as a forecast.");
  }
  return { declaredRowCount, skippedRowCount, missingMeanDirectionCount, samples };
}

function parseSeriesStartAt(text: string): string {
  const historyMatches = [
    ...text.matchAll(/String\s+history\s+"((?:[^"\\]|\\.)*)"\s*;/g)
  ];
  if (historyMatches.length !== 1) {
    throw new Error(`CDIP DAS expected exactly one NC_GLOBAL history attribute; found ${historyMatches.length}.`);
  }
  const history = historyMatches[0]?.[1] ?? "";
  const starts = [
    ...history.matchAll(/(?:^|\s)-s\s+(\d{12})(?=\s|$)/g)
  ];
  if (starts.length !== 1) {
    throw new Error(`CDIP DAS expected exactly one runtime -s YYYYMMDDHHMM series start; found ${starts.length}.`);
  }

  const value = starts[0]?.[1] ?? "";
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  const start = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    start.getUTCFullYear() !== year ||
    start.getUTCMonth() !== month - 1 ||
    start.getUTCDate() !== day ||
    start.getUTCHours() !== hour ||
    start.getUTCMinutes() !== minute
  ) {
    throw new Error(`CDIP DAS series start ${value} is not a valid UTC timestamp.`);
  }
  return start.toISOString();
}

// Require an exact UTC instant. Date.parse alone accepts rollover dates and local time.
export function cdipIssueAt(value: unknown, asOfMs: number): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !(ms <= asOfMs)) return null;
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}

class CdipVersionChanged extends Error {}

function parseCdipMetadata(text: string, pointId: string, updatedAt: string, asOfMs: number) {
  const globals = [...text.matchAll(/\bNC_GLOBAL\s*\{([^{}]*)\}/g)];
  if (globals.length !== 1) throw new Error("CDIP DAS expected exactly one NC_GLOBAL block.");
  const attributes = globals[0]![1]!;
  const seriesStartAt = parseSeriesStartAt(attributes);
  // The history prose also mentions date_modified. Count declarations only.
  const attribute = (name: string) => {
    const declarations = [...attributes.matchAll(new RegExp(`(?:^|;)\\s*(\\w+)\\s+${name}\\s+([^;]*)(?=;)`, "g"))];
    return declarations.length === 1 && declarations[0]![1] === "String"
      ? /^"([^"]+)"$/.exec(declarations[0]![2]!.trim())?.[1]
      : undefined;
  };
  if (attribute("MOP_output_site_definitions") !== pointId ||
      attribute("MOP_initialization_file") !== "WW3_forecast.INPUT") {
    throw new Error(`CDIP DAS expected the forecast product for ${pointId}.`);
  }
  const modified = cdipIssueAt(attribute("date_modified"), asOfMs);
  // Last-Modified has whole-second precision. Never splice two rolling file versions.
  if (!modified) throw new Error("CDIP DAS missing a valid date_modified.");
  if (Math.floor(Date.parse(modified) / 1000) * 1000 !== Date.parse(updatedAt)) {
    throw new CdipVersionChanged("CDIP DAS date_modified does not match the forecast file Last-Modified.");
  }
  return { seriesStartAt, sourceIssuedAt: cdipIssueAt(attribute("date_issued"), Date.parse(modified)) };
}

async function readTextWithLimit(response: Response, label: string): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder("iso-8859-1");
  const parts: string[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_RESPONSE_BYTES) {
      await reader.cancel(`${label} response exceeded bounded payload limit`);
      throw new Error(`${label} response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}

function sourceUpdatedAtFromHeader(response: Response, asOfMs: number): string | null {
  const value = response.headers.get("last-modified");
  if (!value) return null;
  const parsed = new Date(value);
  return parsed.getTime() <= asOfMs && parsed.toUTCString() === value ? parsed.toISOString() : null;
}

function round(value: number, digits = 5): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

async function fetchSpotForecast(
  fetcher: SourceFetch,
  spot: NorcalSpotProfile,
  now: Date,
  horizonHours: number,
  horizonEndMs: number,
  windowStartMs: number,
  withPower = true
): Promise<SpotFetchResult> {
  const point = spot.sourceMap.cdipMop.modelPoint;
  if (!point) throw new Error(`CDIP MOP fetch called for unmapped spot ${spot.id}.`);
  // A rotation and a rejected spectrum share one retry. Each attempt has its own
  // metadata bracket, the same as-of cutoff and at most three external requests.
  const retryBulk = () => fetchSpotForecast(fetcher, spot, now, horizonHours, horizonEndMs, windowStartMs, false);
  const requestUrl = point.forecastAsciiUrl + (withPower ? POWER_QUERY_SUFFIX : "");
  const metadataUrl = point.forecastDasUrl;
  const sourceFileUrl = point.forecastFileUrl;
  const failed = (
    errors: string[],
    caveats: SourceCaveat[] = [],
    sourceUpdatedAt: string | null = null,
    modelCycleAt: string | null = null
  ): SpotFetchResult => ({
    spotId: spot.id,
    status: "failure",
    rows: [],
    sourceUpdatedAt,
    modelCycleAt,
    requestUrl,
    metadataUrl,
    sourceFileUrl,
    caveats,
    errors
  });

  try {
    // Read the rolling metadata first, then the data and its update clock. This
    // brackets the bulk read without an extra request in each source batch.
    const headers = { Accept: "text/plain", "User-Agent": PUBLIC_FEED_USER_AGENT };
    const dasResponse = await fetcher(metadataUrl, { headers });
    if (!dasResponse.ok) {
      return failed([`CDIP MOP ${point.id} DAS metadata returned HTTP ${dasResponse.status}`]);
    }
    const dasText = await readTextWithLimit(dasResponse, "CDIP DAS");
    let response: Response;
    let parsed: ParsedCdipMopAscii;
    try {
      response = await fetcher(requestUrl, { headers, signal: AbortSignal.timeout(12_000) });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`bulk forecast returned HTTP ${response.status}`);
      }
      const text = await readTextWithLimit(response, "CDIP ASCII");
      // OPeNDAP can return an error document with HTTP 200.
      const datasets = [...text.matchAll(/^\s*}\s+\/?([^\s;]+\.nc);\s*$/gm)];
      if (datasets.length !== 1 || datasets[0]![1] !== `cdip/model/MOP_alongshore/${point.id}_forecast.nc`) {
        throw new Error(`CDIP ASCII expected the forecast product for ${point.id}.`);
      }
      parsed = parseCdipMopAscii(text, withPower ? { das: dasText, point } : undefined);
    } catch (error) {
      if (withPower) return retryBulk();
      throw error;
    }

    let fileResponse = response;
    if (!response.headers.has("last-modified")) {
      fileResponse = await fetcher(sourceFileUrl, {
        method: "HEAD",
        headers: { "User-Agent": PUBLIC_FEED_USER_AGENT }
      });
      if (!fileResponse.ok) {
        return failed([`CDIP MOP ${point.id} source-file metadata returned HTTP ${fileResponse.status}`]);
      }
    }
    const sourceUpdatedAt = sourceUpdatedAtFromHeader(fileResponse, now.getTime());
    if (!sourceUpdatedAt) {
      return failed([], [{
        code: "cdip_mop_source_update_missing",
        message: `CDIP MOP ${point.id} omitted a valid Last-Modified source-file timestamp.`
      }]);
    }

    const { seriesStartAt: modelCycleAt, sourceIssuedAt } = parseCdipMetadata(
      dasText, point.id, sourceUpdatedAt, now.getTime()
    );
    const startMs = windowStartMs - THREE_HOURS_MS;
    const endMs = horizonEndMs;
    const seriesStartMs = Date.parse(modelCycleAt);
    if (parsed.samples.some((sample) => sample.epochSeconds * 1000 < seriesStartMs)) {
      throw new Error(`CDIP MOP ${point.id} contained a forecast time before its series start.`);
    }
    let transformFailureCount = 0;
    const rows = parsed.samples.flatMap((sample): CdipMopForecastRow[] => {
      const forecastMs = sample.epochSeconds * 1000;
      if (forecastMs < startMs || forecastMs > endMs) return [];
      let breaking: ReturnType<typeof estimateBreakingWaveHeight> | null = null;
      try {
        breaking = estimateBreakingWaveHeight({
          significantHeightM: sample.significantHeightM,
          peakPeriodSec: sample.peakPeriodS,
          pointDepthM: point.waterDepthM,
          waveFromDirectionDeg: sample.peakDirectionDeg,
          shoreNormalDeg: point.shoreNormalDeg,
          exposureScale: point.nearshoreHeightScale
        });
      } catch {
        transformFailureCount += 1;
      }
      const exposureAdjustedPointHeightM = round(
        sample.significantHeightM * point.nearshoreHeightScale
      );
      const nearshoreHeightM = exposureAdjustedPointHeightM;
      return [
        {
          spotId: spot.id,
          sourceId: CDIP_MOP_SOURCE_ID,
          // Keep the full constrained query in the run metadata, once per point.
          sourceUrl: sourceFileUrl,
          metadataUrl,
          sourceFileUrl,
          sourceUpdatedAt,
          sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
          modelCycleAt,
          sourceIssuedAt,
          modelPointId: point.id,
          ...(sample.pointPower && { pointPower: sample.pointPower }),
          modelPointLat: point.lat,
          modelPointLon: point.lon,
          modelPointWaterDepthM: point.waterDepthM,
          modelPointShoreNormalDeg: point.shoreNormalDeg,
          pointRelationship: point.relationship,
          forecastAt: new Date(forecastMs).toISOString(),
          leadHour: Math.round((forecastMs - seriesStartMs) / (60 * 60 * 1000)),
          significantHeightM: sample.significantHeightM,
          nearshoreHeightM,
          exposureAdjustedPointHeightM,
          experimentalBreakingHeightM: breaking ? round(breaking.estimatedBreakingHeightM) : null,
          breakingDepthM: breaking ? round(breaking.breakingDepthM) : null,
          shoalingFactor: breaking ? round(breaking.shoalingFactor) : null,
          totalHeightFactor: breaking ? round(breaking.totalHeightFactor) : null,
          breakerIndex: breaking?.breakerIndex ?? null,
          incidenceAngleDeg: breaking ? round(breaking.incidenceAngleDeg) : null,
          transformMethod: breaking?.method ?? null,
          transformVersion: "bulk-hs-linear-shoaling-v1",
          nearshoreHeightScale: point.nearshoreHeightScale,
          peakPeriodS: sample.peakPeriodS,
          peakDirectionDeg: sample.peakDirectionDeg,
          meanDirectionDeg: sample.meanDirectionDeg,
          heightSemantics: "modeled_significant_wave_height_not_breaking_face_height"
        }
      ];
    });
    if (!rows.some((row) => Date.parse(row.forecastAt) >= now.getTime() - THREE_HOURS_MS)) {
      return failed(
        [`CDIP MOP ${point.id} returned no usable rows for the ${horizonHours}-hour horizon.`],
        [],
        sourceUpdatedAt,
        modelCycleAt
      );
    }

    const caveats: SourceCaveat[] = [
      {
        code: "cdip_mop_hs_not_breaking_truth",
        message: `CDIP MOP ${point.id} reports modeled significant wave height at ${point.waterDepthM} m; that exposure-adjusted Hs drives the displayed estimate and is not observed breaking-wave face height.`
      },
      {
        code: "cdip_mop_bulk_breaking_diagnostic",
        message: `An experimental bulk-Hs breaking proxy is retained only for future evaluation; it does not affect displayed height or scoring.`
      },
      {
        code: "cdip_mop_last_modified_not_cycle",
        message: `CDIP MOP ${point.id} Last-Modified is retained as source-file update time, not an underlying model cycle.`
      }
    ];
    if (point.relationship === "outside_cove_approach_proxy") {
      caveats.push({
        code: "cdip_mop_approach_proxy_scale",
        message: `${spot.name} uses shared or outside-cove approach point ${point.id} Hs × ${point.nearshoreHeightScale.toFixed(2)} as an explicit uncalibrated exposure proxy, not a spot observation.`
      });
    }
    if (transformFailureCount > 0) {
      caveats.push({
        code: "cdip_mop_breaking_diagnostic_unavailable",
        message: `CDIP MOP ${point.id} could not compute the experimental breaking diagnostic for ${transformFailureCount} rows; primary Hs rows remain available.`
      });
    }
    if (parsed.skippedRowCount > 0) {
      caveats.push({
        code: "cdip_mop_rows_skipped",
        message: `CDIP MOP ${point.id} skipped ${parsed.skippedRowCount} invalid or fill-valued bulk rows.`
      });
    }
    if (parsed.missingMeanDirectionCount > 0) {
      caveats.push({
        code: "cdip_mop_mean_direction_missing",
        message: `CDIP MOP ${point.id} omitted valid waveDm for ${parsed.missingMeanDirectionCount} rows; peak direction remains available.`
      });
    }
    const missingPower = rows.filter((r) => !r.pointPower).length;
    if (missingPower > 0) {
      caveats.push({
        code: "cdip_mop_power_unavailable",
        message: `CDIP MOP ${point.id} lacks a verified spectrum for ${missingPower} modeled wave samples.`
      });
    }
    return {
      spotId: spot.id,
      status: "success",
      rows,
      sourceUpdatedAt,
      modelCycleAt,
      requestUrl,
      metadataUrl,
      sourceFileUrl,
      caveats,
      errors: []
    };
  } catch (error) {
    // Discard both halves of a rotating file. Keep the same as-of cutoff.
    if (withPower && error instanceof CdipVersionChanged) return retryBulk();
    return failed([`CDIP MOP ${point.id}: ${errorMessage(error)}`]);
  }
}

export async function fetchCdipMopForecastsForSpots(
  spots: NorcalSpotProfile[],
  options: {
    fetcher?: SourceFetch;
    now?: Date;
    windowStart?: Date;
    horizonHours?: number;
    horizonEndAt?: string;
  } = {}
): Promise<AdapterOutcome<CdipMopForecastRow, CdipMopMetadata>> {
  const fetchedAt = new Date().toISOString();
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? new Date();
  const windowStartMs = (options.windowStart ?? now).getTime();
  if (!Number.isFinite(windowStartMs) || windowStartMs > now.getTime()) {
    throw new Error("CDIP MOP windowStart must be a valid instant at or before now");
  }
  const horizonHours = options.horizonHours ?? DISPLAY_HORIZON_HOURS;
  const horizonEndMs = options.horizonEndAt === undefined
    ? now.getTime() + horizonHours * 60 * 60 * 1000
    : Date.parse(options.horizonEndAt);
  if (!Number.isFinite(horizonEndMs) || horizonEndMs <= now.getTime()) {
    throw new Error("CDIP MOP horizonEndAt must be a valid instant after now");
  }
  const configured = spots.filter((spot) => spot.sourceMap.cdipMop.modelPoint !== null);
  const unavailable = spots.filter((spot) => spot.sourceMap.cdipMop.modelPoint === null);
  const results = await Promise.all(
    configured.map((spot) => fetchSpotForecast(fetcher, spot, now, horizonHours, horizonEndMs, windowStartMs))
  );
  const caveats: SourceCaveat[] = results.flatMap((result) => result.caveats);
  for (const spot of unavailable) {
    caveats.push({
      code: `cdip_mop_${spot.id.replaceAll("-", "_")}_unmapped`,
      message: `${spot.name} has no safe direct CDIP MOP mapping and remains uncalibrated on the NWS fallback.`
    });
  }

  return {
    sourceId: CDIP_MOP_SOURCE_ID,
    provider: "CDIP/MOP",
    capabilities: ["forecast_wave_nearshore"],
    // A batch of only unmapped spots has nothing to fetch, which is not a provider failure.
    status: spots.length > 0 && configured.length === 0
      ? "success"
      : combineStatus(results.map((result) => result.status)),
    rows: results.flatMap((result) => result.rows),
    caveats,
    errors: results.flatMap((result) => result.errors),
    fetchedAt,
    metadata: {
      configuredSpotIds: configured.map((spot) => spot.id),
      unavailableSpotIds: unavailable.map((spot) => spot.id),
      requestUrls: results.map((result) => result.requestUrl),
      metadataUrls: results.map((result) => result.metadataUrl),
      sourceFileUrls: results.map((result) => result.sourceFileUrl),
      rowCountBySpot: Object.fromEntries(results.map((result) => [result.spotId, result.rows.length])),
      sourceUpdatedAtBySpot: Object.fromEntries(
        results.flatMap((result) => result.sourceUpdatedAt ? [[result.spotId, result.sourceUpdatedAt]] : [])
      ),
      modelCycleAtBySpot: Object.fromEntries(
        results.flatMap((result) => result.modelCycleAt ? [[result.spotId, result.modelCycleAt]] : [])
      ),
      modelPointBySpot: Object.fromEntries(
        configured.flatMap((spot) => {
          const point = spot.sourceMap.cdipMop.modelPoint;
          return point ? [[spot.id, point.id]] : [];
        })
      ),
      documentationUrl: CDIP_MOP_DOCUMENTATION_URL,
      sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle",
      windowEnd: new Date(horizonEndMs).toISOString()
    }
  };
}
