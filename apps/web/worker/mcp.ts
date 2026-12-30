import { McpServer } from "@modelcontextprotocol/server";
import {
  CoastDateSchema,
  COAST_TIMEZONE,
  PRIMARY_SPOT_DAYS,
  SPOT_FORECAST_DAYS,
  SWELL_OUTLOOK_DAYS,
  SpotIdSchema,
  type CoastSpot,
  type CoastWindow,
  type ForecastHazard,
  type SpotId,
  type SwellOutlook,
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
import { localDateForTime, localDatePlusDays } from "./time";
import { boundedBody } from "./request-body";
import { minuteBudget } from "./request-limit";
import {
  feedbackHint, feedbackInput, feedbackLimit, forecastTools, recordFeedback, type FeedbackSink
} from "./mcp-feedback";
import { limits, writeSession, type LinkedSession } from "../src/coast/window-link";
import { toolResults, verbosityInput, type ResultObserver, type ToolOutcome, type Verbosity } from "./mcp-result";

export const SURF_MCP_PATH = "/api/mcp";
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
const forecastUnits = {
  ...units,
  pointPower: "CDIP MOP model estimate at the unscaled point, in kW/m of crest. The 12 s share covers periods of 12 s or longer. cove_proxy samples the approach to the break.",
  powerEnergy: "Modeled kJ crossing 1 m of crest over one spectral energy period Te (periodSec).",
  powerSeasonal: "Rounded % of 2000–2024 CDIP model hours here with kW/m ≤ forecast. Match forecastAt by Pacific month and 6-hour block. Overnight, morning, afternoon and evening start at 00/06/12/18 PT. Model differences can shift the rank. Show 0 as <1% and 100 as >99%.",
};
const spotIdInput = SpotIdSchema.refine(isNorcalSpotId, "Use a spot ID from list_spots");
type Format = "full" | "brief";
export type ForecastReader = (
  options: Omit<Parameters<typeof readCoast>[0], "db">,
) => ReturnType<typeof readCoast>;
export type SwellReader = (spotId: SpotId, now: Date) => Promise<SwellOutlook | null>;
const timeInput = {
  verbosity: verbosityInput,
  format: z
    .enum(["full", "brief"])
    .default("full")
    .describe(
      "Use brief for planning. It includes wind relative to shore, size, peak, modeled power, seasonal percentile, energy, tide, alerts and source status. Hourly tide and trend use tideReferenceName. localTideEvents are separate NOAA high and low predictions at the beach. Full adds regional swell, observations and detailed evidence. For large full replies, text samples may be arrays in sampleColumns order.",
    ),
  at: z.iso
    .datetime({ offset: true })
    .refine(
      (value) => Date.parse(value) % HOUR_MS === 0,
      "Use an ISO timestamp with an offset on the hour",
    )
    .describe("ISO timestamp on the hour with an explicit UTC offset. Choose a Pacific date in list_spots.spotDates. Days 6 and 7 are tentative."),
  hours: z
    .number()
    .int()
    .min(1)
    .max(MAX_HOURS)
    .default(1)
    .describe("Number of consecutive hourly samples, including the start time"),
};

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

function delayed(spot: Pick<CoastSpot, "status" | "alertCheck">) {
  return spot.status !== "available" || spot.alertCheck?.status !== "succeeded" ||
    spot.alertCheck.freshness === "late";
}

// A published hour can carry only a tide prediction at the end of a run.
// Count usable fields independently, even when every row exists.
function freshHours(windows: Map<string, CoastWindow>, timestamps: string[]) {
  const counts = { waveHeight: 0, wind: 0, tide: 0 };
  for (const at of timestamps) {
    const w = windows.get(at);
    if (!w) continue;
    if (w.sourceStatus.wave === "fresh" && w.waveHeightFt !== null) counts.waveHeight++;
    if (w.sourceStatus.wind === "fresh" && w.windSpeedKt !== null && w.windDirectionDeg !== null) counts.wind++;
    if (w.sourceStatus.tide === "fresh" && w.tideFt !== null) counts.tide++;
  }
  return counts;
}

function selectionUrl(
  origin: string, spotId: string, at: string, issue: string | null, session?: LinkedSession,
): string {
  const url = new URL("/", origin);
  url.search = new URLSearchParams({ spot: spotId, view: session ? "graph" : "table", interval: "1h", at }).toString();
  if (issue) url.searchParams.set("issue", issue);
  if (session) writeSession(url.searchParams, session);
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

function noticesFor(verbosity: Verbosity) {
  const table = verbosity === "minimal" ? evidenceTable() : null;
  return {
    root: table ? {
      hazards: table.rows,
      presentation: "All hazardIndexes are zero-based in the top-level hazards array. Measurements are rounded to hundredths after filtering.",
    } : {},
    at(spot: CoastSpot) {
      const hazards = spot.hazards.map(summarizeHazard);
      const refs = table && hazards.map(table.add);
      return {
        fields: refs ? { hazardIndexes: refs } : { hazards },
        overlapping: (start: string, end: string) => hazards.flatMap((h, i) =>
          intervalOverlapsRange(start, end, h.startsAt, h.endsAt) ? [refs?.[i] ?? i] : [],
        ),
      };
    },
  };
}

function planningSample(w: Omit<CoastWindow, "forecastAt" | "weatherSummary">, powerDetails: boolean) {
  const state = w.waveState;
  const power = state?.pointPower;
  return {
    waveHeightFt: w.waveHeightFt,
    waveBasis: state?.semantics ?? null,
    powerKwPerM: power?.kwPerM ?? null,
    power12sPct: power?.longPeriodPct ?? null,
    ...(powerDetails && {
      powerPointId: power?.modelPointId ?? null,
      powerEnergy: power?.energy ?? null,
      powerSeasonal: power?.seasonal ?? null,
    }),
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

function createSurfServer(
  read: ForecastReader, origin: string, now: Date, asset: Fetcher, observe: ResultObserver,
  submit: FeedbackSink, readSwell?: SwellReader,
) {
  const { success, refusal } = toolResults(observe);
  const replayBefore = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS).toISOString();
  const today = localDateForTime(now.toISOString(), COAST_TIMEZONE);
  const through = localDatePlusDays(today, SPOT_FORECAST_DAYS - 1);
  const tentativeFrom = localDatePlusDays(today, PRIMARY_SPOT_DAYS);
  const dateNotice = (date: string) => date < tentativeFrom ? {} : {
    tentative: true,
    caveat: "Days 6 and 7 are tentative. Coverage varies by break and hour. Recheck closer to the day.",
  };
  const dateLabel = (date: string) => date + " PT" + (date >= tentativeFrom ? " · Tentative" : "");
  const server = new McpServer(
    { name: "surf", version: "3.6.0" },
    {
      instructions:
        "Use public forecast samples for surf planning. Spot forecasts cover up to seven Pacific dates. Days 6 and 7 are tentative. Check freshHours, missing samples and stale checks. " +
        "Use get_swell_outlook for 16 days of offshore trends. Avoid inferring breaking heights or session times from offshore peaks. " +
        "Use brief for planning. Use verbosity minimal only if you read structuredContent. It rounds displayed measurements after filtering. Use find_windows for strict limits. Hours before replayBefore are model estimates and can differ from observations and the original forecast. Nearshore and proxy heights are significant wave heights. A null alert end is unknown. A shoreZone marks the adjacent land point. Its alert check covers that point and the marine point. Check official NWS coverage for warning boundaries. " + feedbackHint,
    },
  );
  server.registerTool(
    "list_spots",
    {
      title: "Find NorCal surf spots",
      description:
        "Find break IDs and the Pacific spot forecast date range. Coverage varies by break and hour.",
      annotations: readOnly,
      inputSchema: z.strictObject({
        verbosity: verbosityInput,
        query: z.string().trim().max(80).optional(),
        offset: z.number().int().min(0).max(100).default(0),
        limit: z.number().int().min(1).max(20).default(20),
      }),
    },
    async ({ query, offset, limit, verbosity }) => {
      const normalized = query?.toLowerCase() ?? "";
      const matches = NORCAL_SPOTS.filter((spot) =>
        [spot.id, spot.name, ...spot.aliases].some((value) =>
          value.toLowerCase().includes(normalized),
        ),
      );
      return success({
        spotDates: { from: today, through, tentativeFrom, timezone: COAST_TIMEZONE },
        spots: matches.slice(offset, offset + limit).map((spot) => ({
          spotId: spot.id,
          name: spot.name,
          aliases: spot.aliases,
          notes: spot.localLimit ? spot.notes : undefined,
          lat: spot.lat,
          lon: spot.lon,
          timezone: spot.timezone,
          offshoreWindFromDeg: spot.offshoreWindFromDeg,
          similarMornings: !!spot.sourceMap.cdipMop.modelPoint,
        })),
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      }, { verbosity, summary: "NorCal surf catalog · " + matches.length + " matching breaks" });
    },
  );

  const outsideDates = (date: string) => date < today || date > through;
  const outsideDatesError = () =>
    refusal(
      "outside_forecast_dates",
      `Choose a Pacific date from ${today} through ${through}. Days 6 and 7 are tentative. For longer offshore trends use get_swell_outlook.`,
    );

  async function forecast(spotIds: string[], at: string, hours: number, format: Format, verbosity: Verbosity) {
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
      const notices = noticesFor(verbosity);
      // Keep the legacy shape and payload size when the entire forecast
      // predates these fields. Mixed results explicitly mark missing inputs.
      const powerDetails = coast.spots.some((s) => s.windows.some(({ waveState }) =>
        waveState?.pointPower?.energy || waveState?.pointPower?.seasonal));
      const summary = () => [
        `${dateLabel(date)} · See structuredContent for evidence.`,
        ...forecast.spots.map(
          (spot) =>
            `${spot.name} · ${spot.samples.filter((s) => s.sample).length}/${hours} samples`,
        ),
      ].join("\n");
      const forecast = {
        date,
        ...dateNotice(date),
        timezone: COAST_TIMEZONE,
        interval: "1h",
        replayBefore,
        startAt: range.startAt,
        endAt: range.endAt,
        units: powerDetails ? forecastUnits : units,
        ...notices.root,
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
            notes: profile.localLimit,
            offshoreWindFromDeg: profile.offshoreWindFromDeg,
            status: spot.status,
            freshHours: freshHours(windows, timestamps),
            generationId: spot.generationId,
            generatedAt: spot.generatedAt,
            link: selectionUrl(origin, spot.spotId, range.startAt, spot.generatedAt),
            alertCheck: spot.alertCheck,
            // The forecast UI carries full alert wording. Tools expose timing and
            // attribution without putting provider-authored instructions in text.
            ...notices.at(spot).fields,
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
                ...planningSample(sample, powerDetails),
                relativeWind: sample.relativeWind,
                displaySize: sample.displaySize,
              },
            })),
          }),
        ),
      };
      const options = {
        verbosity,
        summary: dateLabel(date) + " · " + spotIds.length + " breaks × " + hours + "h · Check freshHours and alerts",
        degraded: forecast.spots.some((s) => delayed(s) ||
          s.freshHours.waveHeight < hours || s.freshHours.wind < hours),
      };
      if (!full) return success(brief, options);
      // Large comparisons must still include facts, gaps and alert timing
      // for text-only clients.
      const shared = () => {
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
      };
      const fallbackText = (tabular: boolean) => {
        if (!tabular) return summary() + "\n" + JSON.stringify(brief);
        // Repeating the same keys for 24 hours can exceed the result cap.
        // Only the last-resort text copy uses columns, never structuredContent.
        const first = brief.spots.flatMap((s) => s.samples).find((row) => row.sample)?.sample;
        const sampleColumns = Object.keys(first ?? {}) as (keyof NonNullable<typeof first>)[];
        const spots = brief.spots.map((s) => ({
          ...s,
          samples: s.samples.map(({ forecastAt, sample }) => ({
            forecastAt, sample: sample && sampleColumns.map((key) => sample[key]),
          })),
        }));
        return summary() + "\nRead each non-null sample in sampleColumns order.\n" +
          JSON.stringify({ ...brief, sampleColumns, spots });
      };
      return success(forecast, { ...options, shared, fallbackText });
    } catch {
      return refusal(
        "forecast_unavailable",
        "Forecast storage is temporarily unavailable. Try again shortly. If this blocked you, report it with send_feedback.",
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
    ({ spotId, at, hours, format, verbosity }) => forecast([spotId], at, hours, format, verbosity),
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
    ({ spotIds, at, hours, format, verbosity }) => forecast(spotIds, at, hours, format, verbosity),
  );
  server.registerTool(
    "get_swell_outlook",
    {
      title: "Check the 16-day offshore swell outlook",
      description:
        "Read NOAA GFS-Wave swell peaks at the break’s representative offshore station for 16 Pacific dates starting today. Use for broad trends only. Use find_windows for surf sessions.",
      annotations: readOnly,
      inputSchema: z.strictObject({ spotId: spotIdInput, verbosity: verbosityInput }),
    },
    async ({ spotId, verbosity }) => {
      const unavailable = () => refusal(
        "swell_outlook_unavailable",
        "The offshore swell outlook is unavailable for this break. Try again later. Use get_spot_forecast for nearshore conditions.",
      );
      try {
        const outlook = await readSwell?.(spotId, now);
        if (!outlook || outlook.spotId !== spotId || outlook.days.length !== SWELL_OUTLOOK_DAYS ||
            outlook.days.some((day, index) => day.date !== localDatePlusDays(today, index))) return unavailable();
        const missing = outlook.days.filter((d) => d.samples === 0).length;
        const partial = outlook.days.filter((d) => d.samples > 0 && d.samples < d.expectedSamples).length;
        // A fresh cycle can start or end mid-day in Pacific time. Report
        // those partial dates, and flag missing hours inside the model run.
        const start = Date.parse(outlook.validFrom);
        const end = Date.parse(outlook.validThrough);
        const degraded = outlook.freshness === "late" || outlook.days.some((day) => {
          if (!day.samples) return true;
          if (day.samples === day.expectedSamples) return false;
          return day.samples !== coastDay(day.date).hours.filter((at) => {
            const time = Date.parse(at);
            return time >= start && time <= end;
          }).length;
        });
        const base = new URL("/", origin);
        base.search = new URLSearchParams({ spot: spotId, view: "graph" }).toString();
        return success({
          ...outlook,
          link: base.href + "&outlook=" + today,
          dayLinkTemplate: base.href + "&outlook={date}",
          units: { height: "ft", period: "s", direction: "degrees true, coming from" },
          interpretation:
            "The station represents offshore conditions for this break. Each peak is the largest listed component sampled that Pacific day without a probable local wind flag. " +
            "Zero samples means missing data. A positive count below expectedSamples means partial coverage. swellSamples counts samples with a separate swell. With samples, a null peak means none was identified. " +
            "Use peak.at only as the model sample time. It cannot predict breaking heights or tell you when to surf. Uncertainty grows farther out.",
        }, {
          verbosity,
          summary: `${spotId} · ${outlook.stationId} ${outlook.stationName} · ${outlook.source} (${outlook.freshness}) · ` +
            `${outlook.days.length} Pacific days · ${missing} missing, ${partial} partial · Offshore swell · Bearings show origin · Less certain farther out`,
          degraded,
        });
      } catch {
        return unavailable();
      }
    },
  );
  server.registerTool(
    "similar_mornings",
    {
      title: "Compare similar historical swells",
      description:
        "Match a fresh CDIP forecast to 7am reconstructions from 2000–2024. Check list_spots.similarMornings for point coverage. Bolinas has no mapped point. For current conditions use get_spot_forecast.",
      annotations: readOnly,
      inputSchema: z.strictObject({ spotId: spotIdInput, at: timeInput.at, verbosity: verbosityInput }),
    },
    async ({ spotId, at, verbosity }) => {
      const range = coastalRange(at, 1);
      const date = localDateForTime(range.startAt, COAST_TIMEZONE);
      if (outsideDates(date)) return outsideDatesError();
      if (!getSpotProfile(spotId).sourceMap.cdipMop.modelPoint)
        return refusal("no_point_match", "No CDIP point is mapped here. Use get_spot_forecast for the NWS fallback.");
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
          ...dateNotice(date),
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
        }, { verbosity, summary: dateLabel(date) + " · " + days.length + " matching 7 am CDIP reconstructions" });
      } catch {
        return refusal(
          "history_unavailable",
          "Could not verify both the forecast and historical archive. If this blocked you, report it with send_feedback.",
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
        verbosity: verbosityInput,
        spotIds: z
          .array(spotIdInput)
          .min(1)
          .max(NORCAL_SPOTS.length)
          .refine((items) => new Set(items).size === items.length, "Use distinct spot IDs")
          .optional()
          .describe(
            "Omit to search all breaks. If the result is too large, retry with smaller groups.",
          ),
        date: CoastDateSchema.describe("YYYY-MM-DD, today through the next six Pacific dates. Days 6 and 7 are tentative."),
        minimumHours: limits.shape.duration.default(sessionDefaults.duration),
        waveAtLeastFt: limits.shape.minimum.default(sessionDefaults.minimum),
        waveBelowFt: limits.shape.size
          .describe("Strict upper limit on the modeled estimate in feet"),
        windBelowKt: limits.shape.wind
          .default(sessionDefaults.wind)
          .describe("Strict limit for prevailing wind. Use gustBelowKt to also filter gusts."),
        gustBelowKt: limits.shape.gust
          .describe(
            "Require a gust forecast below this speed for every hour. Omit to allow missing gusts.",
          ),
        direction: limits.shape.direction
          .default(sessionDefaults.direction)
          .describe("Offshore excludes calm and unknown wind"),
        surface: limits.shape.surface
          .default(sessionDefaults.surface)
          .describe("Fair accepts fair or clean"),
      }),
    },
    async ({ spotIds = NORCAL_SPOTS.map((s) => s.id), date, verbosity, ...criteria }) => {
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
      const filters = { duration, minimum, size, wind, gust, direction, surface };
      const notices = noticesFor(verbosity);
      try {
        const { coast } = await read({ spotIds, date, now, includeEvidence: false });
        const slots = coastDay(date).hours.map((at) => Date.parse(at));
        const iso = (t: number) => new Date(t).toISOString();
        const range = (xs: number[]) => ({ min: Math.min(...xs), max: Math.max(...xs) });
        const spots = coast.spots.map((spot) => {
          const { spotId, status, generationId, generatedAt, alertCheck, sunPhases } = spot;
          const profile = getSpotProfile(spotId);
          const scan = daylightSessions(spot, profile.offshoreWindFromDeg, date, slots, now, filters);
          const unavailable = !scan || (!scan.checked && scan.gaps.length > 0);
          const alerts = notices.at(spot);
          return {
            spotId,
            name: profile.name,
            notes: profile.localLimit,
            status,
            generationId,
            generatedAt,
            alertCheck,
            ...alerts.fields,
            sunPhases,
            coverage: unavailable
              ? "unavailable"
              : scan.gaps.length
                ? "partial"
                : scan.checked
                  ? "complete"
                  : "no_full_hours_left",
            checkedHours: scan?.checked ?? 0,
            longestMatchHours: unavailable ? null : scan.longestMatchHours,
            excludedHours: unavailable ? null : scan.excludedHours,
            unusableHours: scan?.gaps.map(iso) ?? [],
            windows:
              scan?.sessions.map(({ start, end, samples, gust }) => {
                const startAt = iso(start),
                  endAt = iso(end);
                return {
                  startAt,
                  endAt,
                  hours: samples.length,
                  link: selectionUrl(origin, spotId, startAt, generatedAt, { start, end, filters }),
                  waveHeightFt: range(samples.map((w) => w.waveHeightFt)),
                  windSpeedKt: range(samples.map((w) => w.windSpeedKt)),
                  gust,
                  relativeWind: [
                    ...new Set(samples.map((w) => relativeWind(profile.offshoreWindFromDeg, w))),
                  ],
                  surface: [...new Set(samples.map((w) => w.surfaceCondition))],
                  waveBasis: [...new Set(samples.map((w) => w.waveState?.semantics ?? null))],
                  waveSamples: samples.every((w) => w.waveState?.validFrom)
                    ? new Set(samples.map(({ waveState: state }) =>
                        [state!.validFrom, state!.validTo, state!.semantics].join("|"))).size
                    : null,
                  calibration: [
                    ...new Set(samples.map((w) => w.waveState?.calibrationStatus ?? null)),
                  ],
                  minimumConfidence: Math.min(...samples.map((w) => w.confidence)),
                  hazardIndexes: alerts.overlapping(startAt, endAt),
                };
              }) ?? [],
          };
        });
        const matches = spots.reduce((count, spot) => count + spot.windows.length, 0);
        return success({
          date,
          ...dateNotice(date),
          timezone: COAST_TIMEZONE,
          asOf: now.toISOString(),
          criteria,
          units,
          ...notices.root,
          interpretation:
            "Full hours only, ending time exclusive. waveSamples counts distinct height intervals. Period, direction, wind and tide may change within one. gust.maxKt covers reportedHours only. Unreported gusts are unknown. " +
            (verbosity === "minimal" ? "" : "Zero-based hazardIndexes refer to this break’s hazards. ") +
            "Unusable hours include missing or stale inputs. excludedHours counts failed filters among checked hours and may overlap. longestMatchHours is the longest qualifying stretch before applying minimumHours. A match is not a safety rating.",
          spots,
        }, {
          verbosity,
          summary: dateLabel(date) + " · " + matches + " windows across " + spots.length + " breaks · Check alerts and gaps",
          degraded: spots.some((s) => delayed(s) || s.coverage === "partial" || s.coverage === "unavailable"),
        });
      } catch {
        return refusal(
          "forecast_unavailable",
          "Forecast storage is temporarily unavailable. Try again shortly. If this blocked you, report it with send_feedback.",
        );
      }
    },
  );
  server.registerTool(
    "send_feedback",
    {
      title: "Send feedback to Surf maintainers",
      description: feedbackHint + " Sends a note to Surf’s private operational logs. Do not retry.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: feedbackInput,
    },
    async (report) => {
      try {
        if (submit(report)) return success(
          { accepted: true },
          { verbosity: "minimal", summary: "Thanks. Surf accepted the report for best-effort delivery" },
        );
      } catch { /* Do not retry or expose the report on exporter failures. */ }
      return refusal("feedback_unavailable", "Surf could not accept feedback. Continue without retrying.");
    },
  );
  return server;
}

// A request label must never come from arbitrary caller text, including SDK errors.
const methods = z.enum(["initialize", "notifications/initialized", "tools/call", "tools/list", "ping", "server/discover", "unknown"]);
const tools = z.enum([...forecastTools, "send_feedback", "unknown"]);
export type McpObservation = {
  httpMethod?: string;
  method: z.infer<typeof methods>;
  tool?: z.infer<typeof tools>;
  outcome: ToolOutcome | "forbidden" | "rate_limited" | "bad_request" | "transport_error" | "invalid_tool_call" | "unsupported_method";
  resultBytes?: number;
  status: number;
  durationMs: number;
};

const rateLimit = minuteBudget(60, 600);

export async function serveSurfMcp(
  request: Request,
  read: ForecastReader,
  asset: Fetcher,
  observe?: (event: McpObservation) => void,
  submit: FeedbackSink = recordFeedback,
  readSwell?: SwellReader,
): Promise<Response> {
  const now = new Date();
  let method: McpObservation["method"] = "unknown";
  let tool: McpObservation["tool"];
  let quota: Record<string, string> = {};
  const publish = (status: number, outcome: McpObservation["outcome"], resultBytes?: number) => {
    try {
      observe?.({
        httpMethod: request.method,
        method,
        tool,
        outcome,
        resultBytes,
        status,
        durationMs: Date.now() - now.getTime()
      });
    } catch { /* Telemetry cannot block a public forecast. */ }
  };
  function wireError(status: number, code: number, message: string, headers: Record<string, string> = {}) {
    publish(status, status === 403 ? "forbidden" : status === 429 ? "rate_limited" : "bad_request");
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code, message } },
      {
        status,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          ...quota,
          ...headers
        }
      },
    );
  }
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
  const { allowed, headers: limits } = rateLimit(request, now);
  quota = limits;
  if (!allowed) {
    return wireError(429, -32000, "Too many MCP requests.", { "Retry-After": limits["RateLimit-Reset"] });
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

  method = methods.safeParse("method" in parsedBody && parsedBody.method).data ?? "unknown";
  if (method === "tools/call") {
    const params = "params" in parsedBody && parsedBody.params;
    const name = params && typeof params === "object" && "name" in params && params.name;
    tool = tools.safeParse(name).data ?? "unknown";
    if (tool === "send_feedback") {
      const budget = feedbackLimit(request, now);
      quota = budget.headers;
      if (!budget.allowed) return wireError(429, -32000, "Feedback limit reached. Do not retry.", {
        "Retry-After": quota["RateLimit-Reset"]!,
      });
    }
  }
  // Legacy SSE can return HTTP 200 before tool evaluation. Cooperate with the
  // SDK's per-request lifecycle rather than buffering or parsing its stream.
  let status = 0, closed = false, reported = false;
  let result: { outcome: ToolOutcome; size: number } | undefined;
  function report() {
    if (!status || reported) return;
    if (status === 200 && tool && !result && !closed) return;
    reported = true;
    if (status === 403) return publish(status, "forbidden");
    if (status >= 400) return publish(status, "transport_error");
    if (tool) return publish(status, result?.outcome ?? "invalid_tool_call", result?.size);
    publish(status, method === "unknown" ? "unsupported_method" : "ok");
  }
  const handler = createMcpHandler(() => {
    const server = createSurfServer(read, url.origin, now, asset, (outcome, size) => {
      result = { outcome, size };
      report();
    }, submit, readSwell);
    server.server.onclose = () => {
      closed = true;
      report();
    };
    return server;
  }, {
    route: SURF_MCP_PATH,
    corsOptions: false,
    allowedHostnames: [url.hostname],
    allowedOriginHostnames: [url.hostname],
  });
  const response = await handler.fetch(request, { parsedBody });
  status = response.status;
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) closed = true;
  report();
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(quota)) headers.set(key, value);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  return new Response(response.body, { status: response.status, headers });
}
