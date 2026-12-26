import assert from "node:assert/strict";
import { NORCAL_SPOTS } from "../../../packages/forecast-core/src/spot-registry.ts";

const baseUrl = new URL(process.argv[2] ?? "http://127.0.0.1:8787");
const coastUrl = new URL("/api/coast", baseUrl);
const mcpUrl = new URL("/api/mcp", baseUrl);
const accept = "application/json, text/event-stream";
const timezone = "America/Los_Angeles";
const localDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
}).format(new Date());
coastUrl.searchParams.set("date", process.argv[3] ?? localDate);

let nextId = 0;
let version;
async function post(message, origin = baseUrl.origin) {
  return fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: accept,
      Origin: origin,
      ...(version ? { "MCP-Protocol-Version": version } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal: AbortSignal.timeout(15_000)
  });
}

async function rpc(method, params) {
  const id = ++nextId;
  const response = await post({ id, method, params });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  const message = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? body.split(/\r?\n/).filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6))).find((event) => event.id === id)
    : JSON.parse(body);
  assert.equal(message?.id, id);
  return message;
}

async function tool(name, args) {
  const message = await rpc("tools/call", { name, arguments: args });
  assert.ok(message.result && !message.result.isError, JSON.stringify(message));
  return message.result.structuredContent;
}

const initialized = await rpc("initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "surf-smoke", version: "1.0.0" }
});
assert.equal(initialized.result?.serverInfo?.name, "surf");
version = initialized.result.protocolVersion;
assert.equal((await post({ method: "notifications/initialized" })).status, 202);
const discovery = await rpc("tools/list");
assert.deepEqual(discovery.result.tools.map(({ name }) => name).sort(), [
  "compare_spots", "get_spot_forecast", "list_spots"
]);
assert.ok((await tool("list_spots", {})).spots.length > 1);
const catalog = await fetch(new URL("/api/spots", baseUrl), { signal: AbortSignal.timeout(15_000) });
assert.equal(catalog.status, 200);
assert.deepEqual(
  (await catalog.json()).spots.map(({ id }) => id).sort(),
  NORCAL_SPOTS.map(({ id }) => id).sort(),
  "This origin serves different spots than this checkout. Run the check from the live release's checkout."
);

let confirmed;
for (let attempt = 0; attempt < 3; attempt++) {
  const response = await fetch(coastUrl, {
    headers: { Origin: baseUrl.origin },
    signal: AbortSignal.timeout(15_000)
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  const coast = await response.json();
  assert.equal(coast.timezone, timezone);
  const plan = coast.spots.filter((spot) => spot.status === "available").slice(0, 2);
  assert.equal(plan.length, 2, "Seed or ingest at least two spots before running this smoke test");
  const [first, second] = plan;
  const secondHours = new Set(second.windows.map(({ forecastAt }) => forecastAt));
  const selected = first.windows.find(({ forecastAt }) =>
    secondHours.has(forecastAt) && Date.parse(forecastAt) + 3 * 60 * 60 * 1000 <= Date.parse(coast.endAt)
  );
  assert.ok(selected, "The two spots need a common hour followed by two more hours on the same Pacific day");
  const at = selected.forecastAt;
  const compared = await tool("compare_spots", { spotIds: plan.map(({ spotId }) => spotId), at, hours: 3 });
  const inspected = await tool("get_spot_forecast", { spotId: first.spotId, at, hours: 3 });
  if (plan.some(({ generationId }, index) => generationId !== compared.spots[index].generationId) ||
      first.generationId !== inspected.spots[0].generationId) {
    continue; // Retry when ingest publishes between the browser and tool reads.
  }
  assert.equal(compared.units.windSpeed, "kt");
  // Separate reads may cross a minute or freshness boundary. Compare fixed
  // measurements and issue identity, independently of those advancing clocks.
  const stableSamples = (spot) => spot.samples.map(({ forecastAt, sample }) => ({
    forecastAt, wave: sample?.waveState, wind: sample?.windSpeedKt, tide: sample?.tideFt,
    primary: sample?.regionalSwell?.primary, secondary: sample?.regionalSwell?.secondary,
    sourceUpdatedAt: sample?.regionalSwell?.sourceUpdatedAt, missing: sample === null
  }));
  assert.deepEqual(stableSamples(inspected.spots[0]), stableSamples(compared.spots[0]));
  for (const [index, { samples, link }] of compared.spots.entries()) {
    const url = new URL(link);
    assert.equal(url.origin, baseUrl.origin);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      spot: plan[index].spotId, view: "table", interval: "1h", at, issue: plan[index].generatedAt
    });
    assert.equal(samples.length, 3);
    for (const { forecastAt, sample } of samples) {
      const expected = plan[index].windows.find((window) => window.forecastAt === forecastAt);
      if (!expected) assert.equal(sample, null);
      else {
        for (const field of ["waveHeightFt", "windSpeedKt", "windDirectionDeg", "tideFt", "surfaceCondition", "peakPeriodSec", "primaryDirectionDeg"]) {
          assert.equal(sample?.[field], expected[field], `${plan[index].spotId} ${forecastAt} ${field}`);
        }
      }
    }
  }
  confirmed = { date: coast.date, at, spots: plan.map(({ spotId }) => spotId) };
  break;
}
assert.ok(confirmed, "Forecast generation changed during all three attempts");

const refusal = await rpc("tools/call", {
  name: "compare_spots",
  arguments: { spotIds: [confirmed.spots[0], confirmed.spots[0]], at: confirmed.at }
});
assert.ok(refusal.error || refusal.result?.isError);
const denied = await post({ id: ++nextId, method: "tools/list" }, "https://unexpected.example");
assert.equal(denied.status, 403);
assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
console.log(JSON.stringify({ status: "passed", origin: baseUrl.origin, protocolVersion: version, ...confirmed }));
