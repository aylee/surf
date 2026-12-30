import type { NwsShoreZone, SpotId, SpotProfile } from "@surf/contracts";
import type { AdapterOutcome, SourceCaveat, SourceFetch } from "./types";
import { combineStatus, errorMessage } from "./types";
import { PUBLIC_FEED_USER_AGENT } from "./http";
import { boundedText } from "../request-body";

export type NwsWindForecastRow = {
  spotId: SpotId;
  issuedAt: string | null;
  forecastAt: string;
  periodEndAt: string | null;
  windSpeedKt: number | null;
  windDirectionDeg: number | null;
  gustKt: number | null;
  shortForecast: string | null;
  sourceUrl: string;
};

export type NwsHazard = {
  spotId: SpotId;
  event: string;
  severity: string | null;
  urgency: string | null;
  certainty: string | null;
  headline: string | null;
  effectiveAt: string | null;
  onsetAt?: string | null;
  expiresAt: string | null;
  productExpiresAt?: string | null;
  providerId?: string;
  shoreZone?: NwsShoreZone;
  sourceUrl: string;
};

export type NwsContextRow = {
  spotId: SpotId;
  pointUrl: string;
  forecastUrl: string | null;
  alertsUrl: string;
  office: string | null;
  gridX: number | null;
  gridY: number | null;
  forecastZone: string | null;
  windForecasts: NwsWindForecastRow[];
  hazards: NwsHazard[];
  alertsFetchSucceeded: boolean;
};

type NwsPointResponse = {
  properties?: {
    forecast?: unknown;
    forecastHourly?: unknown;
    forecastGridData?: unknown;
    forecastZone?: unknown;
    gridId?: unknown;
    gridX?: unknown;
    gridY?: unknown;
  };
};

type NwsForecastPeriod = {
  startTime?: unknown;
  endTime?: unknown;
  windSpeed?: unknown;
  windGust?: unknown;
  windDirection?: unknown;
  shortForecast?: unknown;
};

type NwsForecastResponse = {
  properties?: {
    updateTime?: unknown;
    updated?: unknown;
    generatedAt?: unknown;
    periods?: NwsForecastPeriod[];
  };
};

type NwsAlertFeature = {
  id?: unknown;
  properties?: {
    event?: unknown;
    geocode?: { UGC?: unknown };
    severity?: unknown;
    urgency?: unknown;
    certainty?: unknown;
    headline?: unknown;
    effective?: unknown;
    onset?: unknown;
    ends?: unknown;
    expires?: unknown;
  };
};

type NwsAlertsResponse = {
  features?: NwsAlertFeature[];
  pagination?: { next?: unknown };
};

export type NwsMetadata = {
  spotCount: number;
  windRowCount: number;
  hazardCount: number;
  shoreZones?: Partial<Record<SpotId, NwsShoreZone>>;
  alertsFetchSucceededSpotIds: SpotId[];
  alertsFetchFailedSpotIds: SpotId[];
  requestUrls: string[];
};

export const NWS_POINT_SOURCE_ID = "nws:point-forecast-alerts";
// NWS point forecasts refresh with each office forecast package — issued at
// least twice daily and amended between packages, in practice every 2–6
// hours. `updateTime` on the hourly product is the observed update signal.
export const NWS_POINT_EXPECTED_CADENCE_MINUTES = 360;
export const NWS_POINT_GRACE_MINUTES = 180;

const NWS_BASE_URL = "https://api.weather.gov";

const DIRECTION_DEGREES: Record<string, number> = {
  N: 0,
  NNE: 23,
  NE: 45,
  ENE: 68,
  E: 90,
  ESE: 113,
  SE: 135,
  SSE: 158,
  S: 180,
  SSW: 203,
  SW: 225,
  WSW: 248,
  W: 270,
  WNW: 293,
  NW: 315,
  NNW: 338
};

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isoOrNull(value: unknown): string | null {
  const text = stringOrNull(value);
  if (!text) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function buildNwsPointUrl(lat: number, lon: number): string {
  return `${NWS_BASE_URL}/points/${lat.toFixed(4)},${lon.toFixed(4)}`;
}

export function buildNwsAlertsUrl(lat: number, lon: number): string {
  const params = new URLSearchParams({ point: `${lat.toFixed(4)},${lon.toFixed(4)}` });
  return `${NWS_BASE_URL}/alerts/active?${params.toString()}`;
}

function nwsHeaders(hourly: boolean): HeadersInit {
  return {
    Accept: "application/geo+json",
    ...(hourly && { "Feature-Flags": "forecast_wind_speed_qv" }),
    "User-Agent": PUBLIC_FEED_USER_AGENT
  };
}

function parseWindDirectionDeg(value: unknown): number | null {
  const text = stringOrNull(value);
  if (!text) return null;
  const compact = text.trim().toUpperCase();
  return DIRECTION_DEGREES[compact] ?? null;
}

function parseSpeedKt(input: unknown): number | null {
  if (typeof input === "string") {
    // Older responses and the period fallback express speeds in mph.
    const match = /^(\d+(?:\.\d+)?)(?:\s+to\s+(\d+(?:\.\d+)?))?\s+mph$/i.exec(input.trim());
    if (!match) return null;
    const low = Number(match[1]);
    const high = Number(match[2] ?? match[1]);
    if (high < low) return null;
    input = { value: (low + high) / 2, unitCode: "wmoUnit:mi_h-1" };
  }
  if (!input || typeof input !== "object" || !("unitCode" in input) || !("value" in input)) return null;
  const value = numberOrNull(input.value);
  if (value === null || value < 0 ||
      ("minValue" in input && input.minValue != null) ||
      ("maxValue" in input && input.maxValue != null)) return null;
  // The response can say units=us while individual speeds are in km/h.
  let speed: number;
  switch (input.unitCode) {
    case "wmoUnit:km_h-1": speed = value * 1000 / 1852; break;
    case "wmoUnit:m_s-1": speed = value * 3600 / 1852; break;
    case "wmoUnit:kt": return value;
    case "wmoUnit:mi_h-1": speed = value * 1609.344 / 1852; break;
    default: return null;
  }
  if (!Number.isFinite(speed)) return null;
  // Strict wind limits need the original precision. Only snap conversion noise at whole knots.
  const whole = Math.round(speed);
  return Math.abs(speed - whole) <= Number.EPSILON * speed ? whole : speed;
}

const NWS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readJson<T>(fetcher: SourceFetch, url: string, hourly = false): Promise<T> {
  const target = new URL(url);
  if (target.origin !== NWS_BASE_URL || target.username || target.password) {
    throw new Error("Unexpected NWS data origin");
  }
  const response = await fetcher(url, { headers: nwsHeaders(hourly), redirect: "manual" });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`NWS returned HTTP ${response.status} for ${url}`);
  }
  return JSON.parse(await boundedText(response, NWS_MAX_RESPONSE_BYTES)) as T;
}

function forecastUrlFromPoint(point: NwsPointResponse, caveats: SourceCaveat[]): string | null {
  const forecastHourly = stringOrNull(point.properties?.forecastHourly);
  if (forecastHourly) return forecastHourly;

  const forecast = stringOrNull(point.properties?.forecast);
  if (forecast) {
    caveats.push({
      code: "nws_forecast_hourly_missing",
      message: "NWS point metadata did not include forecastHourly; using period forecast instead."
    });
    return forecast;
  }

  return null;
}

async function fetchSpotWind(
  fetcher: SourceFetch,
  spot: SpotProfile,
  pointUrl: string,
  requestUrls: string[],
  caveats: SourceCaveat[],
  errors: string[]
): Promise<Pick<NwsContextRow, "forecastUrl" | "office" | "gridX" | "gridY" | "forecastZone" | "windForecasts">> {
  let point: NwsPointResponse | null = null;
  let forecastUrl: string | null = null;
  let windForecasts: NwsWindForecastRow[] = [];
  try {
    point = await readJson<NwsPointResponse>(fetcher, pointUrl);
    forecastUrl = forecastUrlFromPoint(point, caveats);
    if (!forecastUrl) throw new Error("NWS point metadata did not include a forecast URL.");
    requestUrls.push(forecastUrl);
    const forecast = await readJson<NwsForecastResponse>(
      fetcher, forecastUrl, forecastUrl === point.properties?.forecastHourly
    );
    const periods = forecast.properties?.periods;
    if (!Array.isArray(periods) || periods.length === 0) throw new Error("NWS returned no forecast periods.");

    const issuedAt = isoOrNull(forecast.properties?.updateTime) ??
      isoOrNull(forecast.properties?.updated) ??
      isoOrNull(forecast.properties?.generatedAt);
    const sourceUrl = forecastUrl;
    windForecasts = periods.flatMap((period) => {
      const forecastAt = isoOrNull(period?.startTime);
      const periodEndAt = isoOrNull(period?.endTime);
      if (!forecastAt || !periodEndAt || periodEndAt <= forecastAt) {
        caveats.push({
          code: "nws_invalid_period",
          message: `Skipped a malformed NWS forecast period for ${spot.id}.`
        });
        return [];
      }
      return [{
        spotId: spot.id,
        issuedAt,
        forecastAt,
        periodEndAt,
        windSpeedKt: parseSpeedKt(period.windSpeed),
        windDirectionDeg: parseWindDirectionDeg(period.windDirection),
        gustKt: parseSpeedKt(period.windGust),
        shortForecast: stringOrNull(period.shortForecast),
        sourceUrl
      }];
    });
    if (!windForecasts.some((w) => w.windSpeedKt !== null)) {
      throw new Error("No valid NWS wind speeds were available.");
    }
    if (windForecasts.some((w) => w.windSpeedKt === null)) {
      caveats.push({ code: "nws_missing_speed", message: "Missing NWS wind speeds for " + spot.id });
    }
  } catch (error) {
    errors.push(`NWS wind ${spot.id}: ${errorMessage(error)}`);
  }

  return {
    forecastUrl,
    office: stringOrNull(point?.properties?.gridId),
    gridX: numberOrNull(point?.properties?.gridX),
    gridY: numberOrNull(point?.properties?.gridY),
    forecastZone: stringOrNull(point?.properties?.forecastZone),
    windForecasts
  };
}

type AlertResult = Pick<NwsContextRow, "hazards" | "alertsFetchSucceeded">;

function parseAlerts(
  alerts: NwsAlertsResponse,
  spotId: SpotId,
  alertsUrl: string,
  shoreZone?: NwsShoreZone
): AlertResult {
  if (!Array.isArray(alerts?.features)) throw new Error("NWS alerts response omitted the features array");
  const hazards: NwsHazard[] = [];
  let alertsFetchSucceeded = !alerts.pagination?.next;
  for (const feature of alerts.features) {
    const properties = feature?.properties;
    if (shoreZone) {
      const codes = properties?.geocode?.UGC;
      if (!Array.isArray(codes) || !codes.length) {
        alertsFetchSucceeded = false;
        continue;
      }
      // A bad sibling makes the check incomplete without erasing an explicit match.
      if (!codes.every((code) => typeof code === "string" && /^[A-Z]{3}\d{3}$/.test(code))) {
        alertsFetchSucceeded = false;
      }
      if (!codes.includes(shoreZone) && !codes.includes(shorePoints.get(spotId)?.county)) continue;
    }
    const event = stringOrNull(properties?.event);
    const effectiveAt = isoOrNull(properties?.effective);
    const onsetAt = isoOrNull(properties?.onset);
    const startsAt = onsetAt ?? effectiveAt;
    const productExpiresAt = isoOrNull(properties?.expires);
    // CAP expires refers to the message. An explicit null ends is open.
    const expiresAt = properties?.ends === undefined ? productExpiresAt : isoOrNull(properties.ends);
    if (
      !event || event.length > 160 || (stringOrNull(properties?.headline)?.length ?? 0) > 500 ||
      (properties?.onset != null && !onsetAt) ||
      (properties?.effective != null && !effectiveAt) ||
      (properties?.ends != null && !expiresAt) ||
      (properties?.expires != null && !productExpiresAt) ||
      (startsAt !== null && expiresAt !== null && expiresAt <= startsAt)
    ) {
      // Keep valid siblings, but never withdraw previous alerts from an incomplete set.
      alertsFetchSucceeded = false;
      continue;
    }
    hazards.push({
      spotId,
      event,
      onsetAt,
      severity: stringOrNull(properties?.severity),
      urgency: stringOrNull(properties?.urgency),
      certainty: stringOrNull(properties?.certainty),
      headline: stringOrNull(properties?.headline),
      effectiveAt,
      expiresAt,
      productExpiresAt,
      providerId: stringOrNull(feature.id) ?? undefined,
      ...(shoreZone && { shoreZone }),
      sourceUrl: alertsUrl
    });
  }
  return { hazards, alertsFetchSucceeded };
}

// A point query resolves both county and forecast-zone products. Each
// reference sits in the adjacent NWS land zone, checked with /points.
// Keep the actual forecast point for marine alerts and all wind reads.
type ShorePoint = { zone: NwsShoreZone; county: string; lat: number; lon: number };
const shorePoints: ReadonlyMap<SpotId, ShorePoint> = new Map<SpotId, ShorePoint>([
  ["obsf-north", { zone: "CAZ006", county: "CAC075", lat: 37.7817, lon: -122.5130 }],
  ["stinson", { zone: "CAZ505", county: "CAC041", lat: 37.8997, lon: -122.6435 }],
  ["rodeo-beach", { zone: "CAZ505", county: "CAC041", lat: 37.8309, lon: -122.5372 }],
  ["pescadero", { zone: "CAZ509", county: "CAC081", lat: 37.2657, lon: -122.4124 }],
  ["fort-point", { zone: "CAZ006", county: "CAC075", lat: 37.8105, lon: -122.4777 }],
  ["rockaway", { zone: "CAZ509", county: "CAC081", lat: 37.6111, lon: -122.4956 }],
  ["sharp-park", { zone: "CAZ509", county: "CAC081", lat: 37.6331, lon: -122.4939 }],
  ["princeton-jetty", { zone: "CAZ509", county: "CAC081", lat: 37.5007, lon: -122.4712 }],
  ["mavericks", { zone: "CAZ509", county: "CAC081", lat: 37.4967, lon: -122.4981 }]
]);
export const shoreZones: ReadonlyMap<SpotId, NwsShoreZone> =
  new Map([...shorePoints].map(([id, point]) => [id, point.zone]));

export function nwsEventId(h: NwsHazard): string {
  // Some feeds omit CAP IDs. Do not merge unrelated warnings just because
  // they share publication and expiry times. Match the D1 upsert key.
  const id = h.providerId ?? JSON.stringify([
    h.event, h.effectiveAt, h.onsetAt, h.expiresAt, h.productExpiresAt,
    h.severity, h.urgency, h.certainty, h.headline
  ]);
  return `${h.spotId}:${id}`;
}

async function fetchSpotContext(fetcher: SourceFetch, spot: SpotProfile) {
  const pointUrl = buildNwsPointUrl(spot.lat, spot.lon);
  const alertsUrl = buildNwsAlertsUrl(spot.lat, spot.lon);
  const requestUrls = [pointUrl, alertsUrl];
  const caveats: SourceCaveat[] = [];
  const errors: string[] = [];
  const shore = shorePoints.get(spot.id);
  async function check(url: string, zone?: NwsShoreZone): Promise<AlertResult> {
    try {
      const data = await readJson<NwsAlertsResponse>(fetcher, url);
      const result = parseAlerts(data, spot.id, url, zone);
      if (!result.alertsFetchSucceeded) caveats.push({
        code: "nws_alerts_incomplete",
        message: "NWS returned an incomplete set of alerts for " + spot.id
      });
      return result;
    } catch (error) {
      caveats.push({
        code: "nws_alerts_unavailable",
        message: `NWS alerts context unavailable for ${spot.id}: ${errorMessage(error)}`
      });
      return { hazards: [], alertsFetchSucceeded: false };
    }
  }
  const landUrl = shore && buildNwsAlertsUrl(shore.lat, shore.lon);
  if (landUrl) requestUrls.push(landUrl);
  const [wind, alerts, extra] = await Promise.all([
    fetchSpotWind(fetcher, spot, pointUrl, requestUrls, caveats, errors),
    check(alertsUrl),
    landUrl && shore ? check(landUrl, shore.zone) : undefined
  ]);
  if (extra) {
    alerts.alertsFetchSucceeded &&= extra.alertsFetchSucceeded;
    const ids = new Set(alerts.hazards.map(nwsEventId));
    for (const hazard of extra.hazards) {
      const key = nwsEventId(hazard);
      if (!ids.has(key)) alerts.hazards.push(hazard);
      ids.add(key);
    }
  }
  const row: NwsContextRow = { spotId: spot.id, pointUrl, alertsUrl, ...wind, ...alerts };
  return { row, requestUrls, caveats, errors };
}

export async function fetchNwsContextForSpots(
  spots: SpotProfile[],
  options: {
    fetcher?: SourceFetch;
  } = {}
): Promise<AdapterOutcome<NwsContextRow, NwsMetadata>> {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const rows: NwsContextRow[] = [];
  const caveats: SourceCaveat[] = [];
  const errors: string[] = [];
  const requestUrls: string[] = [];
  const statuses: Array<"success" | "partial" | "failure"> = [];

  const checked = new Map<SpotId, NwsShoreZone>();
  for (const spot of spots) {
    const result = await fetchSpotContext(fetcher, spot);
    const zone = shoreZones.get(spot.id);
    if (zone) checked.set(spot.id, zone);
    requestUrls.push(...result.requestUrls);
    caveats.push(...result.caveats);
    errors.push(...result.errors);
    rows.push(result.row);
    const valid = result.row.windForecasts.filter((w) => w.windSpeedKt !== null).length;
    const windStatus = !valid ? "failure" : valid < result.row.windForecasts.length ? "partial" : "success";
    statuses.push(combineStatus([
      windStatus,
      result.row.alertsFetchSucceeded ? "success" : "failure"
    ]));
  }

  const windRowCount = rows.reduce((sum, row) => sum + row.windForecasts.length, 0);
  const hazardCount = rows.reduce((sum, row) => sum + row.hazards.length, 0);
  const status = combineStatus(statuses);

  return {
    sourceId: NWS_POINT_SOURCE_ID,
    provider: "NOAA NWS",
    capabilities: ["wind", "hazard"],
    status,
    rows,
    caveats,
    errors,
    fetchedAt: new Date().toISOString(),
    metadata: {
      spotCount: spots.length,
      ...(checked.size && { shoreZones: Object.fromEntries(checked) }),
      windRowCount,
      hazardCount,
      alertsFetchSucceededSpotIds: rows
        .filter(({ alertsFetchSucceeded }) => alertsFetchSucceeded)
        .map(({ spotId }) => spotId),
      alertsFetchFailedSpotIds: rows
        .filter(({ alertsFetchSucceeded }) => !alertsFetchSucceeded)
        .map(({ spotId }) => spotId),
      requestUrls
    }
  };
}
