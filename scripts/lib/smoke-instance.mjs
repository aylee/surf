import { PRIMARY_SPOT_DAYS, SPOT_FORECAST_DAYS } from "../../packages/contracts/src/horizons.ts";
import {
  responseWorkerVersion,
  workerVersionRequestHeaders
} from "./worker-version.mjs";
import {
  readBoundedResponseJson,
  readBoundedResponseText
} from "./bounded-http-response.mjs";

export const SMOKE_REQUEST_TIMEOUT_MS = 15_000;
export const SMOKE_TIMEOUT_MS = 2 * 60_000;
export const SMOKE_ROUND_RETRY_INTERVAL_MS = 1_000;
const SMOKE_JSON_MAX_BYTES = 4 * 1024 * 1024;
const SMOKE_ERROR_MAX_BYTES = 16 * 1024;
const SMOKE_MAX_SPOTS = 64;
const COAST_TIMEZONE = "America/Los_Angeles";
const MCP_PROTOCOL_VERSION = "2025-11-25";
const REQUIRED_MCP_TOOLS = Object.freeze([
  "list_spots",
  "compare_spots",
  "find_windows"
]);

class WorkerVersionSkewError extends Error {
  constructor(path, actualVersionId, expectedVersionId) {
    super(
      `${path} was served by Worker version ${actualVersionId ?? "unknown"}; expected ${expectedVersionId}.`
    );
    this.name = "WorkerVersionSkewError";
    this.path = path;
    this.actualVersionId = actualVersionId;
    this.expectedVersionId = expectedVersionId;
  }
}

function timeoutError(message) {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

async function requestWithTimeout(fetcher, input, init, timeoutMs, consume) {
  const controller = new AbortController();
  const timeoutFailure = timeoutError(`smoke request timed out after ${timeoutMs}ms`);
  let timedOut = false;
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      reject(timeoutFailure);
      controller.abort(timeoutFailure);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(input, {
          ...init,
          signal: controller.signal
        });
        return consume(response);
      })(),
      timeout
    ]);
  } catch (error) {
    if (timedOut) throw timeoutFailure;
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs) {
  const remainingMs = deadlineMs - now();
  if (remainingMs <= 0) {
    throw timeoutError(`cloud smoke exceeded its ${timeoutMs}ms overall timeout`);
  }
  return Math.min(requestTimeoutMs, remainingMs);
}

function versionSkewTimeoutError(
  expectedVersionId,
  timeoutMs,
  rounds,
  latestSkew
) {
  const error = timeoutError(
    `cloud smoke did not complete one exact Worker ${expectedVersionId} round within ${timeoutMs}ms after ${rounds} round(s); latest version skew: path=${latestSkew.path} actualWorkerVersion=${latestSkew.actualVersionId ?? "missing"}`
  );
  error.cause = latestSkew;
  return error;
}

function localDateKey(value, timeZone) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone
  }).formatToParts(date);
  const part = (type) => parts.find((candidate) => candidate.type === type)?.value;
  const year = part("year");
  const month = part("month");
  const day = part("day");
  return year && month && day ? `${year}-${month}-${day}` : null;
}

function requireWorkerVersion(response, path, expectedVersionId) {
  const actualVersionId = responseWorkerVersion(response);
  if (expectedVersionId && actualVersionId !== expectedVersionId) {
    try {
      const cancellation = response.body?.cancel();
      if (cancellation && typeof cancellation.catch === "function") {
        void cancellation.catch(() => {});
      }
    } catch {
      // Version identity alone controls whether the complete round can continue.
    }
    throw new WorkerVersionSkewError(
      path,
      actualVersionId,
      expectedVersionId
    );
  }
  return actualVersionId;
}

async function getJson(
  baseUrl,
  path,
  label,
  fetcher,
  expectedVersionId,
  expectedWorkerName,
  requestTimeoutMs
) {
  return requestWithTimeout(
    fetcher,
    `${baseUrl}${path}`,
    {
      headers: workerVersionRequestHeaders({
        expectedVersionId,
        expectedWorkerName,
        override: false,
        headers: { Accept: "application/json" }
      })
    },
    requestTimeoutMs,
    async (response) => {
      const workerVersion = await requireWorkerVersion(
        response,
        path,
        expectedVersionId
      );
      if (!response.ok) {
        throw new Error(
          `${label} ${path} failed: ${response.status} ${await readBoundedResponseText(response, { maxBytes: SMOKE_ERROR_MAX_BYTES, label: `${label} ${path}` })}`
        );
      }
      return {
        payload: await readBoundedResponseJson(response, {
          maxBytes: SMOKE_JSON_MAX_BYTES,
          label: `${label} ${path}`
        }),
        workerVersion
      };
    }
  );
}

function isRetryableForecastUnavailable(value, spotId, interval) {
  return Boolean(
    value &&
      typeof value === "object" &&
      value.error === "forecast_temporarily_unavailable" &&
      value.retryable === true &&
      value.spotId === spotId &&
      value.interval === interval
  );
}

async function getForecastReadModel(
  baseUrl,
  spot,
  interval,
  label,
  requireForecastData,
  fetcher,
  expectedVersionId,
  expectedWorkerName,
  requestTimeoutMs
) {
  const path = `/api/forecast/${encodeURIComponent(spot.id)}?interval=${interval}`;
  return requestWithTimeout(
    fetcher,
    `${baseUrl}${path}`,
    {
      headers: workerVersionRequestHeaders({
        expectedVersionId,
        expectedWorkerName,
        override: false,
        headers: { Accept: "application/json" }
      })
    },
    requestTimeoutMs,
    async (response) => {
      await requireWorkerVersion(response, path, expectedVersionId);
      if (response.status === 503 && !requireForecastData) {
        const body = await readBoundedResponseJson(response, {
          maxBytes: SMOKE_JSON_MAX_BYTES,
          label: `${label} ${path}`
        }).catch(() => null);
        if (isRetryableForecastUnavailable(body, spot.id, interval)) {
          return { status: "pending", forecast: null };
        }
        throw new Error(
          `${label} ${path} returned an invalid setup-time unavailable response: ${JSON.stringify(body)}`
        );
      }
      if (!response.ok) {
        throw new Error(
          `${label} ${path} failed: ${response.status} ${await readBoundedResponseText(response, { maxBytes: SMOKE_ERROR_MAX_BYTES, label: `${label} ${path}` })}`
        );
      }
      return {
        status: "ready",
        forecast: await readBoundedResponseJson(response, {
          maxBytes: SMOKE_JSON_MAX_BYTES,
          label: `${label} ${path}`
        })
      };
    }
  );
}

function validateForecast(spot, interval, forecast, requireForecastData) {
  if (forecast?.spot?.id !== spot.id) {
    throw new Error(`Forecast identity mismatch for ${spot.id}.`);
  }
  if (forecast?.interval !== interval) {
    throw new Error(`Forecast interval mismatch for ${spot.id}: expected ${interval}.`);
  }
  if (!Array.isArray(forecast.windows) || forecast.windows.length === 0) {
    throw new Error(`Expected forecast windows for ${spot.id}.`);
  }

  const localDates = new Set(
    forecast.windows
      .map((window) => localDateKey(window?.forecastAt, spot.timezone))
      .filter(Boolean)
  );
  const dates = [...localDates].sort();
  // Setup can still see the previous publication. Require the full new
  // horizon once ingestion has completed.
  const minimum = requireForecastData ? SPOT_FORECAST_DAYS : PRIMARY_SPOT_DAYS;
  if (dates.length < minimum || dates.length > SPOT_FORECAST_DAYS ||
      dates.some((date, i) => Date.parse(date) !== Date.parse(dates[0]) + i * 86_400_000)) {
    const expected = requireForecastData ? SPOT_FORECAST_DAYS : `${minimum}–${SPOT_FORECAST_DAYS}`;
    throw new Error(`Expected ${expected} consecutive local dates for ${spot.id}, received ${dates.length}.`);
  }

  if (
    requireForecastData &&
    !forecast.windows.some(
      (window) => window?.ratingStatus === "scored" && Number.isFinite(window?.waveHeightFt)
    )
  ) {
    throw new Error(`${spot.id} has no scored window with sourced wave data.`);
  }
}

async function postMcpRpc(
  baseUrl,
  method,
  params,
  {
    label,
    fetcher,
    expectedVersionId,
    expectedWorkerName,
    requestTimeoutMs
  }
) {
  const path = "/api/mcp";
  return requestWithTimeout(
    fetcher,
    `${baseUrl}${path}`,
    {
      method: "POST",
      headers: workerVersionRequestHeaders({
        expectedVersionId,
        expectedWorkerName,
        override: false,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION
        }
      }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    },
    requestTimeoutMs,
    async (response) => {
      await requireWorkerVersion(response, path, expectedVersionId);
      const cacheControl = response.headers.get("Cache-Control") ?? "";
      if (!cacheControl.toLowerCase().includes("no-store")) {
        throw new Error(
          `${label} ${path} (${method}) must return Cache-Control: no-store.`
        );
      }
      if (response.headers.get("Access-Control-Allow-Origin") === "*") {
        throw new Error(
          `${label} ${path} (${method}) must not expose wildcard CORS.`
        );
      }
      const text = await readBoundedResponseText(response, {
        maxBytes: SMOKE_JSON_MAX_BYTES,
        label: `${label} ${path} (${method})`
      });
      if (!response.ok) {
        throw new Error(
          `${label} ${path} (${method}) failed: ${response.status} ${text.slice(0, 512)}`
        );
      }
      let message;
      try {
        if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
          const dataLine = text
            .split("\n")
            .find((line) => line.startsWith("data: {"));
          if (!dataLine) {
            throw new Error("SSE stream lacked a JSON-RPC data payload");
          }
          message = JSON.parse(dataLine.slice(6));
        } else {
          message = JSON.parse(text);
        }
      } catch (error) {
        throw new Error(
          `${label} ${path} (${method}) returned invalid JSON-RPC payload.`,
          { cause: error }
        );
      }
      if (message?.jsonrpc !== "2.0" || message?.error || !message?.result) {
        throw new Error(
          `${label} ${path} (${method}) returned an unexpected MCP response.`
        );
      }
      return message.result;
    }
  );
}

async function smokeCoastAndMcpSurface(
  baseUrl,
  {
    label,
    spots,
    requireForecastData,
    expectedVersionId,
    expectedWorkerName,
    fetcher,
    now,
    requestTimeoutMs,
    timeoutMs,
    deadlineMs
  }
) {
  const coastDate = localDateKey(new Date(now()).toISOString(), COAST_TIMEZONE);
  if (!coastDate) {
    throw new Error(`${label} could not derive Pacific coast date.`);
  }
  const coastResponse = await getJson(
    baseUrl,
    `/api/coast?date=${encodeURIComponent(coastDate)}`,
    label,
    fetcher,
    expectedVersionId,
    expectedWorkerName,
    nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs)
  );
  const coast = coastResponse.payload;
  const expectedSpotIds = spots.map((spot) => spot.id).sort();
  const coastSpotIds = Array.isArray(coast?.spots)
    ? coast.spots
        .map((spot) => spot?.spotId)
        .filter((id) => typeof id === "string")
        .sort()
    : [];
  if (
    coast?.date !== coastDate ||
    coast?.timezone !== COAST_TIMEZONE ||
    coast?.interval !== "1h" ||
    !Array.isArray(coast?.spots) ||
    coastSpotIds.length !== expectedSpotIds.length ||
    coastSpotIds.some((id, index) => id !== expectedSpotIds[index])
  ) {
    throw new Error(
      `${label} /api/coast?date=${coastDate} returned an unexpected coast envelope.`
    );
  }
  if (
    requireForecastData &&
    !coast.spots.every(
      (spot) =>
        spot?.status === "available" &&
        Array.isArray(spot.windows) &&
        spot.windows.some((window) => Number.isFinite(window?.waveHeightFt))
    )
  ) {
    throw new Error(
      `${label} /api/coast?date=${coastDate} has an unavailable spot or spot with no wave data.`
    );
  }

  const rpcOptions = () => ({
    label,
    fetcher,
    expectedVersionId,
    expectedWorkerName,
    requestTimeoutMs: nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs)
  });

  await postMcpRpc(
    baseUrl,
    "initialize",
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "surf-smoke", version: "1.0.0" }
    },
    rpcOptions()
  );

  const toolsResult = await postMcpRpc(baseUrl, "tools/list", {}, rpcOptions());
  const toolNames = Array.isArray(toolsResult?.tools)
    ? toolsResult.tools
        .map((tool) => tool?.name)
        .filter((name) => typeof name === "string")
    : [];
  for (const requiredTool of REQUIRED_MCP_TOOLS) {
    if (!toolNames.includes(requiredTool)) {
      throw new Error(
        `${label} /api/mcp tools/list is missing required tool ${requiredTool}.`
      );
    }
  }

  const listSpotsResult = await postMcpRpc(
    baseUrl,
    "tools/call",
    { name: "list_spots", arguments: {} },
    rpcOptions()
  );
  const mcpSpotIds = Array.isArray(listSpotsResult?.structuredContent?.spots)
    ? listSpotsResult.structuredContent.spots
        .map((spot) => spot?.spotId)
        .filter((id) => typeof id === "string")
        .sort()
    : [];
  if (
    listSpotsResult?.isError === true ||
    mcpSpotIds.length !== expectedSpotIds.length ||
    mcpSpotIds.some((id, index) => id !== expectedSpotIds[index])
  ) {
    throw new Error(
      `${label} /api/mcp list_spots returned an unexpected spot catalog.`
    );
  }

  return { coastDate, mcpTools: toolNames.length };
}

async function smokeForecastRound(
  baseUrl,
  {
    label,
    requireForecastData,
    verifyCoastAndMcp,
    expectedVersionId,
    expectedWorkerName,
    fetcher,
    now,
    requestTimeoutMs,
    timeoutMs,
    deadlineMs
  }
) {
  const healthResponse = await getJson(
    baseUrl,
    "/api/health",
    label,
    fetcher,
    expectedVersionId,
    expectedWorkerName,
    nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs)
  );
  const health = healthResponse.payload;
  if (health.status !== "ok") {
    throw new Error(`Unexpected health status: ${JSON.stringify(health)}`);
  }

  const spotsResponse = await getJson(
    baseUrl,
    "/api/spots",
    label,
    fetcher,
    expectedVersionId,
    expectedWorkerName,
    nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs)
  );
  const spots = spotsResponse.payload;

  if (
    !Array.isArray(spots.spots) ||
    spots.spots.length === 0 ||
    spots.spots.length > SMOKE_MAX_SPOTS
  ) {
    throw new Error(`Expected at least one configured spot, got: ${JSON.stringify(spots)}`);
  }

  const spotIds = new Set();
  for (const spot of spots.spots) {
    if (typeof spot?.id !== "string" || typeof spot?.timezone !== "string") {
      throw new Error(`Invalid spot response: ${JSON.stringify(spot)}`);
    }
    if (spotIds.has(spot.id)) throw new Error(`Duplicate configured spot: ${spot.id}`);
    spotIds.add(spot.id);
  }

  const requests = spots.spots.flatMap((spot) =>
    ["3h", "1h"].map((interval) => ({ spot, interval }))
  );
  const results = [];
  for (const { spot, interval } of requests) {
    const result = await getForecastReadModel(
      baseUrl,
      spot,
      interval,
      label,
      requireForecastData,
      fetcher,
      expectedVersionId,
      expectedWorkerName,
      nextRequestTimeout(deadlineMs, now, requestTimeoutMs, timeoutMs)
    );
    if (result.status === "ready") {
      validateForecast(spot, interval, result.forecast, requireForecastData);
    }
    results.push(result);
  }
  const readyForecasts = results.filter((result) => result.status === "ready").length;
  const pendingForecasts = results.length - readyForecasts;

  const coastAndMcp = verifyCoastAndMcp
    ? await smokeCoastAndMcpSurface(baseUrl, {
        label,
        spots: spots.spots,
        requireForecastData,
        expectedVersionId,
        expectedWorkerName,
        fetcher,
        now,
        requestTimeoutMs,
        timeoutMs,
        deadlineMs
      })
    : {};

  return {
    status: "ok",
    baseUrl,
    spots: spots.spots.length,
    forecastReadModels: readyForecasts,
    pendingForecastReadModels: pendingForecasts,
    ...coastAndMcp,
    dataCheck: requireForecastData ? "scored forecasts present" : "API structure only",
    ...(healthResponse.workerVersion
      ? { workerVersion: healthResponse.workerVersion }
      : {}),
    generatedAt: new Date().toISOString()
  };
}

export async function smokeForecastInstance(
  configuredUrl,
  {
    label,
    requireForecastData = true,
    verifyCoastAndMcp = false,
    expectedVersionId,
    expectedWorkerName,
    fetcher = globalThis.fetch,
    now = Date.now,
    sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
    requestTimeoutMs = SMOKE_REQUEST_TIMEOUT_MS,
    timeoutMs = SMOKE_TIMEOUT_MS,
    roundRetryIntervalMs = SMOKE_ROUND_RETRY_INTERVAL_MS
  }
) {
  if (
    typeof fetcher !== "function" ||
    typeof now !== "function" ||
    typeof sleep !== "function" ||
    !(requestTimeoutMs > 0) ||
    !(timeoutMs > 0) ||
    !(roundRetryIntervalMs > 0)
  ) {
    throw new Error(
      "cloud smoke requires fetch, clock, sleep, and positive request/overall/retry timeouts"
    );
  }

  const baseUrl = configuredUrl.replace(/\/$/, "");
  const deadlineMs = now() + timeoutMs;
  const maximumRounds = Math.max(
    1,
    Math.ceil(timeoutMs / roundRetryIntervalMs) + 1
  );
  let rounds = 0;

  while (true) {
    rounds += 1;
    try {
      const result = await smokeForecastRound(baseUrl, {
        label,
        requireForecastData,
        verifyCoastAndMcp,
        expectedVersionId,
        expectedWorkerName,
        fetcher,
        now,
        requestTimeoutMs,
        timeoutMs,
        deadlineMs
      });
      return rounds > 1
        ? { ...result, versionConvergenceRounds: rounds }
        : result;
    } catch (error) {
      if (!(error instanceof WorkerVersionSkewError) || !expectedVersionId) {
        throw error;
      }

      const remainingMs = deadlineMs - now();
      if (remainingMs <= 0 || rounds >= maximumRounds) {
        throw versionSkewTimeoutError(
          expectedVersionId,
          timeoutMs,
          rounds,
          error
        );
      }
      await sleep(Math.min(roundRetryIntervalMs, remainingMs));
      if (deadlineMs - now() <= 0) {
        throw versionSkewTimeoutError(
          expectedVersionId,
          timeoutMs,
          rounds,
          error
        );
      }
    }
  }
}
