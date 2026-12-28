import { McpServer } from "@modelcontextprotocol/server";
import {
  CoastDateSchema,
  COAST_TIMEZONE,
  SpotIdSchema,
  type CoastWindow,
  type ForecastHazard,
} from "@surf/contracts";
import {
  morningAnchor,
  morningPath,
  matchedMornings,
  readMornings,
  tolerances,
  type MorningSeries,
  daylightSessions,
  sessionDefaults,
  intervalOverlapsRange,
  getOperationalObservedWaveSources,
  getSpotProfile,
  isNorcalSpotId,
  NORCAL_SPOTS,
  relativeWind,
  surfSizeRange,
} from "@surf/forecast-core";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { coastalRange, coastDay, type readCoast } from "./coast-read";
import { localDateForTime } from "./time";
import { boundedBody } from "./mcp-body";

export const SURF_MCP_PATH = "/api/mcp";
const MAX_RESULT_BYTES = 96 * 1024;
const MAX_HOURS = 6;
const MAX_SPOTS = 4;
const MAX_SAMPLES = 24;
const HOUR_MS = 60 * 60 * 1000;
const hazardKinds = {
  "high surf warning": "high_surf_warning",
  "high surf advisory": "high_surf_advisory",
  "beach hazards statement": "beach_hazards_statement",
  "high wind warning": "high_wind_warning",
  "high wind watch": "high_wind_watch",
  "wind advisory": "wind_advisory",
  "flood watch": "flood_watch",
  "flood warning": "flood_warning",
  "flood advisory": "flood_advisory",
  "flash flood warning": "flash_flood_warning",
  "rip current statement": "rip_current_statement",
  "coastal flood warning": "coastal_flood_warning",
  "coastal flood watch": "coastal_flood_watch",
  "coastal flood advisory": "coastal_flood_advisory",
  "tsunami warning": "tsunami_warning",
  "tsunami watch": "tsunami_watch",
  "tsunami advisory": "tsunami_advisory",
  "small craft advisory": "small_craft_advisory",
  "gale warning": "gale_warning",
  "gale watch": "gale_watch",
  "special marine warning": "special_marine_warning",
  "marine weather statement": "marine_weather_statement",
} as const;
const knownSeverities = new Set(["extreme", "severe", "moderate", "minor"]);
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const units = {
  waveHeight: "ft",
  wavePeriod: "s",
  pointPower: "Unscaled CDIP model power in kW/m of crest and the percentage from periods of 12 s or longer",
  direction: "degrees true, coming from",
  windSpeed: "kt",
  tideHeight: "ft above MLLW",
  waterTemperature: "°F",
  freshness: "minutes",
  confidence: "0–100 heuristic",
};
const spotIdInput = SpotIdSchema.refine(isNorcalSpotId, "Use a spot ID from list_spots");
type Format = "full" | "brief";
export type ForecastReader = (
  options: Omit<Parameters<typeof readCoast>[0], "db">,
) => ReturnType<typeof readCoast>;
const timeInput = {
  format: z
    .enum(["full", "brief"])
    .default("full")
    .describe(
      "Use brief for planning. It includes wind relative to shore, size, peak, tide, alerts and source status. Hourly tide and trend use tideReferenceName. localTideEvents are separate NOAA high and low predictions at the beach. Full adds regional swell, observations and detailed evidence.",
    ),
  at: z.iso
    .datetime({ offset: true })
    .refine(
      (value) => Date.parse(value) % HOUR_MS === 0,
      "Use an ISO timestamp with an offset on the hour",
    )
    .describe("Start time with an explicit UTC offset, for example 2026-12-23T09:00:00-08:00"),
  hours: z
    .number()
    .int()
    .min(1)
    .max(MAX_HOURS)
    .default(1)
    .describe("Number of consecutive hourly samples, including the start time"),
};

function success(
  structuredContent: Record<string, unknown>,
  summary?: string,
  smallerContent?: () => Record<string, unknown>,
) {
  const serialized = JSON.stringify(structuredContent);
  const encoder = new TextEncoder();
  const makeResult = (text: string) => ({
    structuredContent,
    content: [{ type: "text" as const, text }],
  });
  const detailed = makeResult(serialized);
  if (encoder.encode(JSON.stringify(detailed)).length <= MAX_RESULT_BYTES) return detailed;
  // Text-only clients must get the facts or a clear request to split the call.
  if (summary && smallerContent) {
    const compact = makeResult(summary);
    const shared = { ...compact, structuredContent: smallerContent() };
    if (encoder.encode(JSON.stringify(shared)).length <= MAX_RESULT_BYTES) return shared;
    if (encoder.encode(JSON.stringify(compact)).length <= MAX_RESULT_BYTES) return compact;
  }
  return refusal("forecast_result_too_large", "Request fewer spots or hours.");
}

function evidenceTable() {
  const entries = new Map<string, number>();
  const rows: object[] = [];
  return {
    add(value: object) {
      const key = JSON.stringify(value);
      const found = entries.get(key);
      if (found !== undefined) return found;
      const index = rows.length;
      entries.set(key, index);
      rows.push(value);
      return index;
    },
    rows,
  };
}

function refusal(code: string, message: string) {
  return {
    isError: true,
    structuredContent: { code, message },
    content: [{ type: "text" as const, text: message }],
  };
}

function selectionUrl(origin: string, spotId: string, at: string, issue: string | null): string {
  const url = new URL("/", origin);
  url.search = new URLSearchParams({ spot: spotId, view: "table", interval: "1h", at }).toString();
  if (issue) url.searchParams.set("issue", issue);
  return url.href;
}

function summarizeHazard(hazard: ForecastHazard) {
  const event = hazard.eventType?.trim().toLowerCase();
  const headline = hazard.headline.trim().toLowerCase();
  const knownEvent = Object.entries(hazardKinds).find(([name]) =>
    event ? event === name : headline === name || headline.startsWith(`${name} `),
  );
  const severity = hazard.severity?.trim().toLowerCase() ?? "unknown";
  return {
    kind: knownEvent?.[1] ?? "other",
    ...(hazard.shoreZone && { shoreZone: hazard.shoreZone }),
    severity: knownSeverities.has(severity) ? severity : "unknown",
    startsAt: hazard.startsAt,
    endsAt: hazard.endsAt,
    productExpiresAt: hazard.productExpiresAt ?? null,
    sourceId: hazard.sourceId,
  };
}

function planningSample(w: Omit<CoastWindow, "forecastAt" | "weatherSummary">) {
  const state = w.waveState;
  return {
    waveHeightFt: w.waveHeightFt,
    waveBasis: state?.semantics ?? null,
    powerKwPerM: state?.pointPower?.kwPerM ?? null,
    power12sPct: state?.pointPower?.longPeriodPct ?? null,
    calibration: state?.calibrationStatus ?? null,
    validFrom: state?.validFrom ?? null,
    validTo: state?.validTo ?? null,
    peakPeriodSec: w.peakPeriodSec,
    primaryDirectionDeg: w.primaryDirectionDeg,
    windSpeedKt: w.windSpeedKt,
    windGustKt: w.windGustKt,
    windDirectionDeg: w.windDirectionDeg,
    tideFt: w.tideFt,
    tideTrend: w.tideTrend,
    surfaceCondition: w.surfaceCondition,
    confidence: w.confidence,
    sourceStatus: w.sourceStatus,
  };
}

// One verified, immutable hindcast per deployed isolate. Never retain request objects.
let cached: MorningSeries | undefined;
async function archive(asset: Fetcher, origin: string) {
  if (cached) return cached;
  const response = await asset.fetch(new URL(morningPath, origin));
  if (!response.ok) throw new Error("No archive");
  const bytes = await response.arrayBuffer();
  return (cached = readMornings(bytes, await crypto.subtle.digest("SHA-256", bytes)));
}

function createSurfServer(read: ForecastReader, origin: string, now: Date, asset: Fetcher) {
  const replayBefore = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS).toISOString();
  const server = new McpServer(
    { name: "surf", version: "3.3.0" },
    {
      instructions:
        "Use public deterministic forecast samples for surf planning. Missing samples and stale checks indicate uncertainty. Use brief for planning. Hours before replayBefore are model estimates and can differ from observations and the original forecast. Filter on waveHeightFt, never the display band. Nearshore and proxy heights are significant wave heights. A null alert end is unknown. A shoreZone marks the adjacent land point. Its alert check covers that point and the marine point. Check official NWS coverage for warning boundaries.",
    },
  );
  server.registerTool(
    "list_spots",
    {
      title: "Find NorCal surf spots",
      description:
        "List forecast spots or search their names, IDs, and aliases before requesting a forecast.",
      annotations: readOnly,
      inputSchema: z.strictObject({
        query: z.string().trim().max(80).optional(),
        offset: z.number().int().min(0).max(100).default(0),
        limit: z.number().int().min(1).max(20).default(20),
      }),
    },
    async ({ query, offset, limit }) => {
      const normalized = query?.toLowerCase() ?? "";
      const matches = NORCAL_SPOTS.filter((spot) =>
        [spot.id, spot.name, ...spot.aliases].some((value) =>
          value.toLowerCase().includes(normalized),
        ),
      );
      return success({
        spots: matches.slice(offset, offset + limit).map((spot) => ({
          spotId: spot.id,
          name: spot.name,
          aliases: spot.aliases,
          lat: spot.lat,
          lon: spot.lon,
          timezone: spot.timezone,
          offshoreWindFromDeg: spot.offshoreWindFromDeg,
        })),
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      });
    },
  );

  const today = localDateForTime(now.toISOString(), COAST_TIMEZONE);
  const lastDate = new Date(Date.parse(today + "T12:00:00Z") + 96 * HOUR_MS)
    .toISOString()
    .slice(0, 10);
  const outsideDates = (date: string) => date < today || date > lastDate;
  const outsideDatesError = () =>
    refusal(
      "outside_forecast_dates",
      "Choose a time from today through the next four Pacific calendar dates.",
    );

  async function forecast(spotIds: string[], at: string, hours: number, format: Format) {
    if (spotIds.length * hours > MAX_SAMPLES) {
      return refusal("too_many_samples", "Request at most 24 hourly samples across all spots.");
    }
    const range = coastalRange(at, hours);
    const date = localDateForTime(range.startAt, COAST_TIMEZONE);
    if (outsideDates(date)) return outsideDatesError();
    const day = coastDay(date);
    if (range.endAt > day.endAt) {
      return refusal(
        "crosses_pacific_midnight",
        "Request hours within one Pacific date, then start a separate request for the next date.",
      );
    }

    try {
      const full = format === "full";
      const { coast, evidenceBySpot } = await read({
        spotIds,
        date,
        now,
        range,
        includeEvidence: full,
      });
      const timestamps = day.hours.filter((time) => time >= range.startAt && time < range.endAt);
      const summary = [
        `${date} · See structuredContent for evidence.`,
        ...coast.spots.map(
          (spot) =>
            `${getSpotProfile(spot.spotId).name} · ${spot.windows.length}/${timestamps.length} samples`,
        ),
      ].join("\n");
      const forecast = {
        date,
        timezone: COAST_TIMEZONE,
        interval: "1h",
        replayBefore,
        startAt: range.startAt,
        endAt: range.endAt,
        units,
        spots: coast.spots.map((spot) => {
          const profile = getSpotProfile(spot.spotId);
          const { stationId, name, localSubordinateStation: local } = profile.sourceMap.coopsTide;
          const evidence = evidenceBySpot.get(spot.spotId);
          const windows = new Map(spot.windows.map((window) => [window.forecastAt, window]));
          const sourceWindows = new Map(
            evidence?.windows.map((window) => [window.forecastAt, window]),
          );
          return {
            spotId: spot.spotId,
            name: profile.name,
            offshoreWindFromDeg: profile.offshoreWindFromDeg,
            status: spot.status,
            generationId: spot.generationId,
            generatedAt: spot.generatedAt,
            link: selectionUrl(origin, spot.spotId, range.startAt, spot.generatedAt),
            alertCheck: spot.alertCheck,
            // The forecast UI carries full alert wording. Tools expose timing and
            // attribution without putting provider-authored instructions in text.
            hazards: spot.hazards.map(summarizeHazard),
            sunPhases: spot.sunPhases,
            tideStation: stationId,
            tideReferenceName: name,
            ...(local
              ? {
                  localTideStation: { stationId: local.stationId, name: local.name },
                  localTideEvents: (spot.localTideEvents ?? []).filter(
                    (e) => e.stationId === local.stationId,
                  ),
                }
              : {}),
            buoyStations: getOperationalObservedWaveSources(profile).map(
              ({ stationId }) => stationId,
            ),
            tideEvents: spot.tideEvents.filter((e) => e.stationId === stationId),
            observations: evidence?.observations ?? [],
            samples: timestamps.map((forecastAt) => {
              const window = windows.get(forecastAt);
              if (!window) return { forecastAt, sample: null };
              const {
                forecastAt: _at,
                weatherSummary: _providerText,
                sourceClocks: _clocks,
                ...facts
              } = window;
              const provenance = sourceWindows.get(forecastAt);
              return {
                forecastAt,
                sample: {
                  ...facts,
                  relativeWind: relativeWind(profile.offshoreWindFromDeg, window),
                  displaySize: surfSizeRange(window.waveHeightFt),
                  sourceFreshness: provenance?.sourceFreshness ?? null,
                  waveProvenance: provenance?.waveProvenance ?? null,
                  resolution: provenance?.resolution ?? null,
                },
              };
            }),
          };
        }),
      };
      const brief = {
        ...forecast,
        spots: forecast.spots.map(
          ({ observations: _recent, buoyStations: _buoys, tideEvents: _tides, ...spot }) => ({
            ...spot,
            samples: spot.samples.map(({ forecastAt, sample }) => ({
              forecastAt,
              sample: sample && {
                ...planningSample(sample),
                relativeWind: sample.relativeWind,
                displaySize: sample.displaySize,
              },
            })),
          }),
        ),
      };
      if (!full) return success(brief);
      // Large comparisons must still include facts, gaps and alert timing
      // for text-only clients.
      const text = summary + "\n" + JSON.stringify(brief);
      return success(forecast, text, () => {
        const freshness = evidenceTable();
        const waves = evidenceTable();
        const spots = forecast.spots.map((spot) => ({
          ...spot,
          samples: spot.samples.map((window) => {
            if (!window.sample) return window;
            const { sourceFreshness, waveProvenance, ...facts } = window.sample;
            return {
              ...window,
              sample: {
                ...facts,
                sourceFreshnessRefs: sourceFreshness?.map(freshness.add) ?? null,
                waveProvenanceRef: waveProvenance === null ? null : waves.add(waveProvenance),
              },
            };
          }),
        }));
        return {
          ...forecast,
          spots,
          evidence: { sourceFreshness: freshness.rows, waveProvenance: waves.rows },
        };
      });
    } catch {
      return refusal(
        "forecast_unavailable",
        "Forecast storage is temporarily unavailable. Try again shortly.",
      );
    }
  }

  server.registerTool(
    "get_spot_forecast",
    {
      title: "Inspect a spot forecast",
      description:
        "Read one spot at one or more consecutive hours, with source times, alerts and gaps.",
      annotations: readOnly,
      inputSchema: z.strictObject({ spotId: spotIdInput, ...timeInput }),
    },
    ({ spotId, at, hours, format }) => forecast([spotId], at, hours, format),
  );
  server.registerTool(
    "compare_spots",
    {
      title: "Compare spot forecasts",
      description:
        "Read the same hourly samples across up to four spots. Use all returned samples when comparing wind over a time range.",
      annotations: readOnly,
      inputSchema: z.strictObject({
        spotIds: z
          .array(spotIdInput)
          .min(2)
          .max(MAX_SPOTS)
          .refine((items) => new Set(items).size === items.length, "Use distinct spot IDs"),
        ...timeInput,
      }),
    },
    ({ spotIds, at, hours, format }) => forecast(spotIds, at, hours, format),
  );
  server.registerTool(
    "similar_mornings",
    {
      title: "Compare similar historical swells",
      description:
        "Match a fresh hourly CDIP forecast to 7am reconstructions from 2000–2024. Compare past conditions at other points on the same dates. For current conditions use get_spot_forecast.",
      annotations: readOnly,
      inputSchema: z.strictObject({ spotId: spotIdInput, at: timeInput.at }),
    },
    async ({ spotId, at }) => {
      const range = coastalRange(at, 1);
      const date = localDateForTime(range.startAt, COAST_TIMEZONE);
      if (outsideDates(date)) return outsideDatesError();
      try {
        const { coast, evidenceBySpot } = await read({
          spotIds: [spotId],
          date,
          now,
          range,
          includeEvidence: true,
        });
        const row = coast.spots.find((s) => s.spotId === spotId);
        const w =
          row?.status === "available"
            ? row.windows.find((w) => w.forecastAt === range.startAt)
            : undefined;
        const evidence = evidenceBySpot
          .get(spotId)
          ?.windows.find((x) => x.forecastAt === range.startAt)?.waveProvenance;
        const anchor = morningAnchor(spotId, Date.parse(at), w, evidence);
        if (!row || !anchor || !evidence || !w?.waveState)
          return refusal(
            "no_point_match",
            "This hour needs a fresh CDIP model point, significant height, peak period and direction. No history is assigned to Bolinas.",
          );
        const { days, years, points } = matchedMornings(await archive(asset, origin), anchor);
        return success({
          spotId,
          at: range.startAt,
          replayBefore,
          generatedAt: row.generatedAt,
          link: selectionUrl(origin, spotId, range.startAt, row.generatedAt),
          point: {
            id: anchor.id,
            depthM: anchor.depthM,
            proxy: anchor.proxy,
            rawSignificantHeightFt: evidence.rawSignificantHeightFt,
            peakPeriodSec: w.waveState.periodSec,
            fromDeg: w.waveState.directionDeg,
            calibration: w.waveState.calibrationStatus,
            sourceIssuedAt: evidence.sourceIssuedAt ?? null,
            validFrom: anchor.validFrom,
            validTo: anchor.validTo,
            sourceUpdatedAt: anchor.sourceUpdatedAt,
          },
          archive: {
            source: "CDIP MOP hindcast",
            documentation: "https://cdip.ucsd.edu/documents/index/product_docs/mops/mop_intro.html",
            start: "2000-01-01",
            end: "2024-12-31",
            hour: "07:00",
            timezone: COAST_TIMEZONE,
            roundedInputs: {
              heightCm: anchor.cm,
              peakPeriodSec: anchor.tenths / 10,
              fromDeg: anchor.from,
            },
            matchingDates: days.length,
            yearsWithMatches: years,
            tolerances,
          },
          interpretation:
            "Paired historical model-point heights. Matches use raw Hs in cm, peak period in tenths and incoming direction in degrees. Higher and lower count dates versus the anchor point. Shared points include proxies. Missing or insufficient pairs have no stats. Storms may span multiple mornings. Breaking faces and present conditions can differ.",
          points: points.map(({ id, count, stats }) => {
            const aliases = NORCAL_SPOTS.filter((s) => s.sourceMap.cdipMop.modelPoint?.id === id);
            return {
              id,
              depthM: aliases[0]?.sourceMap.cdipMop.modelPoint?.waterDepthM,
              breaks: aliases.map((s) => ({
                spotId: s.id,
                proxy:
                  s.sourceMap.cdipMop.modelPoint?.relationship === "outside_cove_approach_proxy",
              })),
              count,
              stats,
            };
          }),
        });
      } catch {
        return refusal(
          "history_unavailable",
          "Could not verify both the forecast and historical archive.",
        );
      }
    },
  );
  server.registerTool(
    "find_windows",
    {
      title: "Find surf sessions",
      description:
        "Search the entire coast or selected breaks on a Pacific date for consecutive full daylight hours still ahead. Requires fresh wind and wave inputs. Check gaps, alert checks and hazards even on a match. For individual readings use compare_spots or get_spot_forecast.",
      annotations: readOnly,
      inputSchema: z.strictObject({
        spotIds: z
          .array(spotIdInput)
          .min(1)
          .max(NORCAL_SPOTS.length)
          .refine((items) => new Set(items).size === items.length, "Use distinct spot IDs")
          .optional()
          .describe(
            "Omit to search all breaks. If the result is too large, retry with smaller groups.",
          ),
        date: CoastDateSchema.describe("YYYY-MM-DD, today through the next four Pacific dates"),
        minimumHours: z.number().int().min(1).max(6).default(sessionDefaults.duration),
        waveAtLeastFt: z.number().nonnegative().max(50).default(sessionDefaults.minimum),
        waveBelowFt: z
          .number()
          .positive()
          .max(60)
          .optional()
          .describe("Strict upper limit on the modeled estimate in feet"),
        windBelowKt: z
          .number()
          .positive()
          .max(100)
          .default(sessionDefaults.wind)
          .describe("Strict limit for prevailing wind. Use gustBelowKt to also filter gusts."),
        gustBelowKt: z
          .number()
          .positive()
          .max(150)
          .optional()
          .describe(
            "Require a gust forecast below this speed for every hour. Omit to allow missing gusts.",
          ),
        direction: z
          .enum(["any", "offshore"])
          .default(sessionDefaults.direction)
          .describe("Offshore excludes calm and unknown wind"),
        surface: z
          .enum(["fair", "clean"])
          .default(sessionDefaults.surface)
          .describe("Fair accepts fair or clean"),
      }),
    },
    async ({ spotIds = NORCAL_SPOTS.map((s) => s.id), date, ...criteria }) => {
      if (outsideDates(date)) return outsideDatesError();
      const {
        minimumHours: duration,
        waveAtLeastFt: minimum,
        waveBelowFt: size = Infinity,
        windBelowKt: wind,
        gustBelowKt: gust = Infinity,
        direction,
        surface,
      } = criteria;
      if (minimum >= size)
        return refusal("invalid_height_range", "The upper wave limit must exceed the minimum.");
      try {
        const { coast } = await read({ spotIds, date, now, includeEvidence: false });
        const slots = coastDay(date).hours.map((at) => Date.parse(at));
        const iso = (t: number) => new Date(t).toISOString();
        const range = (xs: number[]) => ({ min: Math.min(...xs), max: Math.max(...xs) });
        const spots = coast.spots.map((spot) => {
          const { spotId, status, generationId, generatedAt, alertCheck, sunPhases } = spot;
          const profile = getSpotProfile(spotId);
          const scan = daylightSessions(spot, profile.offshoreWindFromDeg, date, slots, now, {
            duration,
            minimum,
            size,
            wind,
            gust,
            direction,
            surface,
          });
          const hazards = spot.hazards.map(summarizeHazard);
          return {
            spotId,
            name: profile.name,
            status,
            generationId,
            generatedAt,
            alertCheck,
            hazards,
            sunPhases,
            coverage: !scan
              ? "unavailable"
              : scan.gaps.length
                ? "partial"
                : scan.checked
                  ? "complete"
                  : "no_full_hours_left",
            checkedHours: scan?.checked ?? 0,
            longestMatchHours: scan?.longestMatchHours ?? null,
            excludedHours: scan?.excludedHours ?? null,
            unusableHours: scan?.gaps.map(iso) ?? [],
            windows:
              scan?.sessions.map(({ start, end, samples, gust }) => {
                const startAt = iso(start),
                  endAt = iso(end);
                return {
                  startAt,
                  endAt,
                  hours: samples.length,
                  link: selectionUrl(origin, spotId, startAt, generatedAt),
                  waveHeightFt: range(samples.map((w) => w.waveHeightFt)),
                  windSpeedKt: range(samples.map((w) => w.windSpeedKt)),
                  gust,
                  relativeWind: [
                    ...new Set(samples.map((w) => relativeWind(profile.offshoreWindFromDeg, w))),
                  ],
                  surface: [...new Set(samples.map((w) => w.surfaceCondition))],
                  waveBasis: [...new Set(samples.map((w) => w.waveState?.semantics ?? null))],
                  waveSamples: samples.every((w) => w.waveState?.validFrom)
                    ? new Set(samples.map((w) => w.waveState!.validFrom)).size
                    : null,
                  calibration: [
                    ...new Set(samples.map((w) => w.waveState?.calibrationStatus ?? null)),
                  ],
                  minimumConfidence: Math.min(...samples.map((w) => w.confidence)),
                  hazardIndexes: hazards.flatMap((h, i) =>
                    intervalOverlapsRange(startAt, endAt, h.startsAt, h.endsAt) ? [i] : [],
                  ),
                };
              }) ?? [],
          };
        });
        return success({
          date,
          timezone: COAST_TIMEZONE,
          asOf: now.toISOString(),
          criteria,
          units,
          interpretation:
            "Full hours only, ending time exclusive. waveSamples counts distinct wave slots, which can span several hours of wind and tide. gust.maxKt covers reportedHours only. Unreported gusts are unknown. Zero-based hazardIndexes refer to this break’s hazards. Unusable hours include missing or stale inputs. excludedHours counts failed filters among checked hours and may overlap. longestMatchHours is the longest qualifying stretch before applying minimumHours. A match is not a safety rating.",
          spots,
        });
      } catch {
        return refusal(
          "forecast_unavailable",
          "Forecast storage is temporarily unavailable. Try again shortly.",
        );
      }
    },
  );
  return server;
}

function wireError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code, message } },
    {
      status,
      headers: { "Cache-Control": "no-store", ...headers },
    },
  );
}

// Bound repeat work in one isolate. A global quota at the Cloudflare edge would
// have a separate deployment boundary.
const requestsByPeer = new Map<string, number>();
let requestMinute = 0;
let totalRequests = 0;

function allowRequest(request: Request, now: Date) {
  const minute = Math.floor(now.getTime() / 60_000);
  if (minute !== requestMinute) {
    requestMinute = minute;
    totalRequests = 0;
    requestsByPeer.clear();
  }
  const peer = request.headers.get("CF-Connecting-IP")?.slice(0, 64) ?? "local";
  const peerRequests = requestsByPeer.get(peer) ?? 0;
  if (peerRequests >= 60 || totalRequests >= 600) return false;
  totalRequests++;
  requestsByPeer.set(peer, peerRequests + 1);
  return true;
}

export async function serveSurfMcp(
  request: Request,
  read: ForecastReader,
  asset: Fetcher,
): Promise<Response> {
  const url = new URL(request.url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const host = request.headers.get("Host");
  const origin = request.headers.get("Origin");
  if (
    (!local && url.protocol !== "https:") ||
    (host !== null && host.toLowerCase() !== url.host) ||
    (origin !== null && origin !== url.origin)
  ) {
    return wireError(403, -32000, "Host or Origin is not allowed.");
  }
  if (request.method !== "POST") {
    return wireError(405, -32000, "MCP requests must use POST.", { Allow: "POST" });
  }
  const now = new Date();
  if (!allowRequest(request, now)) {
    return wireError(429, -32000, "Too many MCP requests.", { "Retry-After": "60" });
  }
  if (
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    return wireError(415, -32600, "MCP requests must use application/json.");
  }
  let parsedBody: unknown;
  try {
    parsedBody = await boundedBody(request);
  } catch (error) {
    return error instanceof RangeError
      ? wireError(413, -32600, "MCP requests are limited to 16 KiB.")
      : wireError(400, -32700, "Invalid JSON request body.");
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return wireError(400, -32600, "Submit one MCP request per HTTP POST.");
  }

  const handler = createMcpHandler(() => createSurfServer(read, url.origin, now, asset), {
    route: SURF_MCP_PATH,
    corsOptions: false,
    allowedHostnames: [url.hostname],
    allowedOriginHostnames: [url.hostname],
  });
  const response = await handler.fetch(request, { parsedBody });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
