import { McpServer } from "@modelcontextprotocol/server";
import { COAST_TIMEZONE, SpotIdSchema, type ForecastHazard } from "@surf/contracts";
import { getOperationalObservedWaveSources, getSpotProfile, isNorcalSpotId, NORCAL_SPOTS } from "@surf/forecast-core";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { coastalRange, coastDay, readCoast } from "./coast-read";
import { localDateForTime } from "./time";

export const SURF_MCP_PATH = "/api/mcp";
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 96 * 1024;
const MAX_HOURS = 6;
const MAX_SPOTS = 4;
const MAX_SAMPLES = 24;
const HOUR_MS = 60 * 60 * 1000;
const hazardKinds = {
  "high surf warning": "high_surf_warning",
  "high surf advisory": "high_surf_advisory",
  "beach hazards statement": "beach_hazards_statement",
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
  "marine weather statement": "marine_weather_statement"
} as const;
const knownSeverities = new Set(["extreme", "severe", "moderate", "minor"]);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const units = {
  waveHeight: "ft",
  wavePeriod: "s",
  direction: "degrees true, coming from",
  windSpeed: "kt",
  tideHeight: "ft above MLLW",
  waterTemperature: "°F",
  freshness: "minutes",
  confidence: "0–100 heuristic"
};
const spotIdInput = SpotIdSchema.refine(isNorcalSpotId, "Use a spot ID from list_spots");
const timeInput = {
  at: z.iso.datetime({ offset: true }).refine(
    (value) => Date.parse(value) % HOUR_MS === 0,
    "Use an ISO timestamp with an offset on the hour"
  ).describe("Start time with an explicit UTC offset, for example 2026-12-23T09:00:00-08:00"),
  hours: z.number().int().min(1).max(MAX_HOURS).default(1)
    .describe("Number of consecutive hourly samples, including the start time")
};

function success(
  structuredContent: Record<string, unknown>,
  summary = "See structuredContent for the spot catalog.",
  smallerContent?: () => Record<string, unknown>
) {
  const serialized = JSON.stringify(structuredContent);
  const encoder = new TextEncoder();
  const makeResult = (text: string) => ({ structuredContent, content: [{ type: "text" as const, text }] });
  const detailed = makeResult(serialized);
  if (encoder.encode(JSON.stringify(detailed)).length <= MAX_RESULT_BYTES) return detailed;
  const compact = makeResult(summary);
  if (smallerContent) {
    const shared = { ...compact, structuredContent: smallerContent() };
    if (encoder.encode(JSON.stringify(shared)).length <= MAX_RESULT_BYTES) return shared;
  }
  if (encoder.encode(JSON.stringify(compact)).length <= MAX_RESULT_BYTES) return compact;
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
    rows
  };
}

function refusal(code: string, message: string) {
  return {
    isError: true,
    structuredContent: { code, message },
    content: [{ type: "text" as const, text: message }]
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
    event ? event === name : headline === name || headline.startsWith(`${name} `)
  );
  const severity = hazard.severity?.trim().toLowerCase() ?? "unknown";
  return {
    kind: knownEvent?.[1] ?? "other",
    severity: knownSeverities.has(severity) ? severity : "unknown",
    startsAt: hazard.startsAt,
    endsAt: hazard.endsAt,
    productExpiresAt: hazard.productExpiresAt ?? null,
    sourceId: hazard.sourceId
  };
}

function createSurfServer(db: D1Database, origin: string, now: Date) {
  const server = new McpServer(
    { name: "surf", version: "3.0.0" },
    { instructions: "Use public deterministic forecast samples for surf planning. Missing samples and stale checks indicate uncertainty. Compare explicit spot IDs and times." }
  );
  server.registerTool("list_spots", {
    title: "Find NorCal surf spots",
    description: "List forecast spots or search their names, IDs, and aliases before requesting a forecast.",
    annotations: readOnly,
    inputSchema: z.strictObject({
      query: z.string().trim().max(80).optional(),
      offset: z.number().int().min(0).max(100).default(0),
      limit: z.number().int().min(1).max(20).default(20)
    })
  }, async ({ query, offset, limit }) => {
    const normalized = query?.toLowerCase() ?? "";
    const matches = NORCAL_SPOTS.filter((spot) =>
      [spot.id, spot.name, ...spot.aliases].some((value) => value.toLowerCase().includes(normalized))
    );
    return success({
      spots: matches.slice(offset, offset + limit).map((spot) => ({
        spotId: spot.id,
        name: spot.name,
        aliases: spot.aliases,
        lat: spot.lat,
        lon: spot.lon,
        timezone: spot.timezone
      })),
      nextOffset: offset + limit < matches.length ? offset + limit : null
    });
  });

  async function forecast(spotIds: string[], at: string, hours: number) {
    if (spotIds.length * hours > MAX_SAMPLES) {
      return refusal("too_many_samples", "Request at most 24 hourly samples across all spots.");
    }
    const range = coastalRange(at, hours);
    const date = localDateForTime(range.startAt, COAST_TIMEZONE);
    const today = localDateForTime(now.toISOString(), COAST_TIMEZONE);
    const lastDate = new Date(Date.parse(`${today}T12:00:00Z`) + 96 * HOUR_MS).toISOString().slice(0, 10);
    if (date < today || date > lastDate) {
      return refusal("outside_forecast_dates", "Choose a time from today through the next four Pacific calendar dates.");
    }
    const day = coastDay(date);
    if (range.endAt > day.endAt) {
      return refusal("crosses_pacific_midnight", "Request hours within one Pacific date, then start a separate request for the next date.");
    }

    try {
      const { coast, evidenceBySpot } = await readCoast({ db, spotIds, date, now, range, includeEvidence: true });
      const timestamps = day.hours.filter((time) => time >= range.startAt && time < range.endAt);
      const summary = [
        `Hourly surf forecast for ${date}. See structuredContent for the selected samples and evidence.`,
        ...coast.spots.map((spot) =>
          `${getSpotProfile(spot.spotId).name}: ${spot.windows.length}/${timestamps.length} samples. ` +
          selectionUrl(origin, spot.spotId, range.startAt, spot.generatedAt)
        )
      ].join("\n");
      const forecast = {
        date,
        timezone: COAST_TIMEZONE,
        interval: "1h",
        startAt: range.startAt,
        endAt: range.endAt,
        units,
        spots: coast.spots.map((spot) => {
          const profile = getSpotProfile(spot.spotId);
          const evidence = evidenceBySpot.get(spot.spotId);
          const windows = new Map(spot.windows.map((window) => [window.forecastAt, window]));
          const sourceWindows = new Map(evidence?.windows.map((window) => [window.forecastAt, window]));
          return {
            spotId: spot.spotId,
            name: profile.name,
            status: spot.status,
            generationId: spot.generationId,
            generatedAt: spot.generatedAt,
            link: selectionUrl(origin, spot.spotId, range.startAt, spot.generatedAt),
            alertCheck: spot.alertCheck,
            // The forecast UI carries full alert wording. Tools expose timing and
            // attribution without putting provider-authored instructions in text.
            hazards: spot.hazards.map(summarizeHazard),
            sunPhases: spot.sunPhases,
            tideStation: profile.sourceMap.coopsTide.stationId,
            buoyStations: getOperationalObservedWaveSources(profile).map(({ stationId }) => stationId),
            tideEvents: spot.tideEvents,
            observations: evidence?.observations ?? [],
            samples: timestamps.map((forecastAt) => {
              const window = windows.get(forecastAt);
              if (!window) return { forecastAt, sample: null };
              const { forecastAt: _at, weatherSummary: _providerText, ...facts } = window;
              const provenance = sourceWindows.get(forecastAt);
              return {
                forecastAt,
                sample: {
                  ...facts,
                  sourceFreshness: provenance?.sourceFreshness ?? null,
                  waveProvenance: provenance?.waveProvenance ?? null,
                  resolution: provenance?.resolution ?? null
                }
              };
            })
          };
        })
      };
      return success(forecast, summary, () => {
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
                waveProvenanceRef: waveProvenance === null ? null : waves.add(waveProvenance)
              }
            };
          })
        }));
        return { ...forecast, spots, evidence: { sourceFreshness: freshness.rows, waveProvenance: waves.rows } };
      });
    } catch {
      return refusal("forecast_unavailable", "Forecast storage is temporarily unavailable. Try again shortly.");
    }
  }

  server.registerTool("get_spot_forecast", {
    title: "Inspect a spot forecast",
    description: "Read one spot at one or more consecutive hours, with source times, alerts and gaps.",
    annotations: readOnly,
    inputSchema: z.strictObject({ spotId: spotIdInput, ...timeInput })
  }, ({ spotId, at, hours }) => forecast([spotId], at, hours));
  server.registerTool("compare_spots", {
    title: "Compare spot forecasts",
    description: "Read the same hourly samples across up to four spots. Use all returned samples when comparing wind over a time range.",
    annotations: readOnly,
    inputSchema: z.strictObject({
      spotIds: z.array(spotIdInput).min(2).max(MAX_SPOTS).refine(
        (items) => new Set(items).size === items.length,
        "Use distinct spot IDs"
      ),
      ...timeInput
    })
  }, ({ spotIds, at, hours }) => forecast(spotIds, at, hours));
  return server;
}

function wireError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {}
): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code, message } }, {
    status,
    headers: { "Cache-Control": "no-store", ...headers }
  });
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

async function boundedBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("Content-Length")) > MAX_REQUEST_BYTES) {
    throw new RangeError("Request is too large.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("Missing request body.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let count = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      count += value.length;
      if (count > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        throw new RangeError("Request is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function serveSurfMcp(request: Request, db: D1Database): Promise<Response> {
  const url = new URL(request.url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const host = request.headers.get("Host");
  const origin = request.headers.get("Origin");
  if ((!local && url.protocol !== "https:") ||
      (host !== null && host.toLowerCase() !== url.host) ||
      (origin !== null && origin !== url.origin)) {
    return wireError(403, -32000, "Host or Origin is not allowed.");
  }
  if (request.method !== "POST") {
    return wireError(405, -32000, "MCP requests must use POST.", { Allow: "POST" });
  }
  const now = new Date();
  if (!allowRequest(request, now)) {
    return wireError(429, -32000, "Too many MCP requests.", { "Retry-After": "60" });
  }
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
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

  const handler = createMcpHandler(() => createSurfServer(db, url.origin, now), {
    route: SURF_MCP_PATH,
    corsOptions: false,
    allowedHostnames: [url.hostname],
    allowedOriginHostnames: [url.hostname]
  });
  const response = await handler.fetch(request, { parsedBody });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
