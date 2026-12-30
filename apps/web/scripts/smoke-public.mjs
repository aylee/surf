import assert from "node:assert/strict";
import { NORCAL_SPOTS } from "../../../packages/forecast-core/src/spot-registry.ts";

const args = process.argv.slice(2);
const requirePower = args.includes("--require-power");
const [origin, date] = args.filter((arg) => arg !== "--require-power");
const baseUrl = new URL(origin ?? "http://127.0.0.1:8787");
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
coastUrl.searchParams.set("date", date ?? localDate);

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
  assert.equal(response.headers.get("RateLimit-Limit"), "60");
  assert.match(response.headers.get("RateLimit-Remaining"), /^(?:[0-9]|[1-5][0-9])$/);
  assert.match(response.headers.get("RateLimit-Reset"), /^(?:[1-9]|[1-5][0-9]|60)$/);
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
  if (args.verbosity === "minimal") {
    assert.match(message.result.content[0].text, /^.+See structuredContent\.$/);
  }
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
  "compare_spots", "find_windows", "get_spot_forecast", "get_swell_outlook", "list_spots", "send_feedback", "similar_mornings"
]);
assert.match(initialized.result.instructions, /send_feedback/);
for (const { name, annotations } of discovery.result.tools) {
  assert.equal(annotations.readOnlyHint, name !== "send_feedback");
}
const { spots, spotDates } = await tool("list_spots", {});
const dateAfter = (days) => new Date(Date.parse(localDate) + days * 86400000).toISOString().slice(0, 10);
assert.deepEqual(spotDates, { from: localDate, tentativeFrom: dateAfter(5), through: dateAfter(6), timezone });
assert.ok(spots.length > 1);
assert.equal(spots.find(s => s.spotId === "bolinas")?.similarMornings, false);
const catalog = await fetch(new URL("/api/spots", baseUrl), { signal: AbortSignal.timeout(15_000) });
assert.equal(catalog.status, 200);
assert.deepEqual(
  (await catalog.json()).spots.map(({ id }) => id).sort(),
  NORCAL_SPOTS.map(({ id }) => id).sort(),
  "This origin serves different spots than this checkout. Run the check from the live release's checkout."
);

// Confirm public JSON and MCP report the same cycle. Allow one refresh
// between calls without ever mixing observations from successive issues.
const spotId = spots[0].spotId;
let offshore;
for (let attempt = 0; attempt < 2; attempt++) {
  const response = await fetch(new URL("/api/swell-outlook/" + spotId, baseUrl), { signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=60, s-maxage=300, stale-while-revalidate=300");
  const api = await response.json();
  const agent = await tool("get_swell_outlook", { spotId });
  if (agent.issuedAt !== api.issuedAt) continue;
  for (const key of Object.keys(api)) assert.deepEqual(agent[key], api[key], "Offshore parity of " + key);
  assert.deepEqual(agent.days.map((d) => d.date), Array.from({ length: 16 }, (_, i) => dateAfter(i)));
  assert.equal(new URL(agent.link).searchParams.get("outlook"), localDate);
  assert.equal(new URL(agent.dayLinkTemplate.replace("{date}", dateAfter(15))).searchParams.get("outlook"), dateAfter(15));
  assert.ok(agent.days.some((d) => d.samples > 0));
  offshore = { station: api.stationId, issuedAt: api.issuedAt, through: api.days.at(-1).date };
  break;
}
assert.ok(offshore, "No common GFS-Wave issue");

let confirmed;
for (let attempt = 0; attempt < 3; attempt++) {
  const response = await fetch(coastUrl, {
    headers: { Origin: baseUrl.origin },
    signal: AbortSignal.timeout(15_000)
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=30, s-maxage=60, stale-while-revalidate=60");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  const coast = await response.json();
  assert.equal(coast.timezone, timezone);
  const plan = coast.spots.filter((spot) => spot.status === "available").slice(0, 2);
  assert.equal(plan.length, 2, "Seed or ingest at least two spots before running this smoke test");
  const [first, second] = plan;
  const secondHours = new Set(second.windows.map(({ forecastAt }) => forecastAt));
  const common = first.windows.filter(({ forecastAt }) =>
    secondHours.has(forecastAt) && Date.parse(forecastAt) + 3 * 60 * 60 * 1000 <= Date.parse(coast.endAt)
  );
  // Prefer an actual nearshore reading over a missing midnight sample.
  const fresh = common.filter(w => w.sourceStatus.wave === "fresh" &&
    ["direct_nearshore", "cove_proxy"].includes(w.waveState?.semantics));
  const selected = fresh.find(w => Date.parse(w.forecastAt) >= Date.now()) ?? fresh.at(-1) ?? common[0];
  assert.ok(selected, "The two spots need a common hour followed by two more hours on the same Pacific day");
  const at = selected.forecastAt;
  const hour = 3600000;
  const earliest = Math.floor(Date.now() / hour) * hour;
  const compared = await tool("compare_spots", { spotIds: plan.map(({ spotId }) => spotId), at, hours: 3 });
  const inspected = await tool("get_spot_forecast", { spotId: first.spotId, at, hours: 3 });
  const brief = await tool("get_spot_forecast", { spotId: first.spotId, at, hours: 3, format: "brief" });
  const matches = await tool("find_windows", { date: coast.date, spotIds: plan.map(({ spotId }) => spotId) });
  const compact = await tool("find_windows", {
    date: coast.date, minimumHours: 2, waveAtLeastFt: 2, waveBelowFt: 6,
    windBelowKt: 12, surface: "fair", verbosity: "minimal"
  });
  const history = (await rpc("tools/call", {
    name: "similar_mornings", arguments: { spotId: first.spotId, at }
  })).result;
  const pairing = history.structuredContent;
  for (const reply of [compared, inspected, brief, ...(history.isError ? [] : [pairing])]) {
    const boundary = Date.parse(reply.replayBefore);
    assert.ok(boundary >= earliest && boundary <= Date.now() && boundary % hour === 0, "Missing or incorrect replay boundary");
  }
  if (history.isError) {
    // A fallback sea or a stale/unidentified point has no defensible pairing.
    assert.equal(pairing.code, "no_point_match");
  } else {
    if (pairing.generatedAt !== first.generatedAt) continue;
    assert.equal(pairing.at, at);
    assert.equal(pairing.spotId, first.spotId);
    const point = NORCAL_SPOTS.find((s) => s.id === first.spotId).sourceMap.cdipMop.modelPoint;
    assert.equal(pairing.point.id, point.id);
    assert.equal(pairing.point.depthM, point.waterDepthM);
    const own = pairing.points.find((item) => item.id === point.id);
    assert.equal(own.count, pairing.archive.matchingDates);
    for (const item of pairing.points) {
      assert.ok(item.count <= own.count);
      assert.equal(item.stats != null, item.count >= pairing.archive.tolerances.minimumDates);
    }
  }
  if (plan.some(({ generationId }, index) =>
      generationId !== compared.spots[index].generationId || generationId !== matches.spots[index].generationId) ||
      first.generationId !== inspected.spots[0].generationId || first.generationId !== brief.spots[0].generationId ||
      compact.spots.some(s => coast.spots.find(row => row.spotId === s.spotId)?.generationId !== s.generationId)) {
    continue; // Retry when ingest publishes between the browser and tool reads.
  }
  const state = selected.waveState;
  if (history.isError && selected.sourceStatus.wave === "fresh" &&
      (state?.semantics === "direct_nearshore" || state?.semantics === "cove_proxy") &&
      state.modeledNearshoreHeightFt > 0 && state.periodSec > 0 && state.periodSec <= 40 &&
      Number.isFinite(state.directionDeg)) {
    // A publication can change between requests. A fresh, complete CDIP
    // point must never repeatedly return the fallback refusal.
    if (attempt < 2) continue;
    assert.fail("similar_mornings refused a fresh, identified CDIP forecast");
  }
  assert.equal(compared.units.windSpeed, "kt");
  assert.equal(brief.spots[0].samples.length, 3);
  assert.equal(brief.spots[0].observations, undefined);
  if (requirePower) {
    assert.ok(inspected.spots[0].samples.some(({ sample }) =>
      sample?.waveState?.pointPower?.seasonal && sample.waveState.pointPower.energy
    ), "Expected a CDIP seasonal rank and energy after fresh ingestion");
  }
  for (const [i, { forecastAt, sample }] of brief.spots[0].samples.entries()) {
    const full = inspected.spots[0].samples[i];
    assert.equal(forecastAt, full.forecastAt);
    assert.equal(sample?.waveHeightFt, full.sample?.waveHeightFt);
    assert.equal(sample?.relativeWind, full.sample?.relativeWind);
    const power = full.sample?.waveState?.pointPower;
    assert.equal(sample?.powerKwPerM ?? null, power?.kwPerM ?? null);
    if (power?.energy || power?.seasonal || sample?.powerPointId) {
      assert.equal(sample?.powerPointId, power?.modelPointId);
      assert.deepEqual(sample?.powerEnergy, power?.energy ?? null);
      assert.deepEqual(sample?.powerSeasonal, power?.seasonal ?? null);
    }
    assert.equal(sample?.sourceFreshness, undefined);
  }
  assert.equal(matches.date, coast.date);
  assert.equal(matches.spots.length, plan.length);
  assert.deepEqual(compact.spots.map(s => s.spotId).sort(), NORCAL_SPOTS.map(s => s.id).sort());
  for (const spot of compact.spots) {
    const row = coast.spots.find(s => s.spotId === spot.spotId);
    assert.ok(spot.hazardIndexes.every(i => compact.hazards[i]));
    for (const match of spot.windows) {
      const url = new URL(match.link);
      assert.equal(url.origin, baseUrl.origin);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        spot: spot.spotId, view: "graph", interval: "1h", at: match.startAt, issue: row.generatedAt,
        start: match.startAt, end: match.endAt, duration: "2", minimum: "2", size: "6", wind: "12",
        gust: "none", direction: "any", surface: "fair"
      });
      assert.ok(match.hazardIndexes.every(i => spot.hazardIndexes.includes(i)));
      const readings = row.windows.filter(w => w.forecastAt >= match.startAt && w.forecastAt < match.endAt);
      assert.equal(readings.length, match.hours);
      assert.ok(match.hours >= 2 && Date.parse(match.endAt) - Date.parse(match.startAt) === match.hours * hour);
      for (const w of readings) {
        assert.ok(w.waveHeightFt >= 2 && w.waveHeightFt < 6);
        assert.ok(Number.isFinite(w.windSpeedKt) && w.windSpeedKt < 12);
        assert.ok(["fair", "clean"].includes(w.surfaceCondition));
      }
    }
  }
  for (const [i, spot] of matches.spots.entries()) {
    assert.equal(spot.spotId, plan[i].spotId);
    for (const match of spot.windows) {
      assert.ok(match.startAt >= coast.startAt && match.endAt <= coast.endAt);
      assert.ok(Date.parse(match.startAt) >= Date.parse(matches.asOf));
      assert.ok(match.hours >= matches.criteria.minimumHours);
      assert.ok(match.windSpeedKt.max < matches.criteria.windBelowKt);
    }
  }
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
  confirmed = {
    date: coast.date, at, spots: plan.map(({ spotId }) => spotId),
    linkedWindows: compact.spots.reduce((total, s) => total + s.windows.length, 0),
    published: plan.map((spot) => {
      const reading = spot.windows.find((w) => w.forecastAt === at);
      return {
        spotId: spot.spotId, generatedAt: spot.generatedAt,
        waveBasis: reading.waveState?.semantics ?? null,
        waveUpdatedAt: reading.sourceClocks?.wave?.updatedAt ?? null,
        sourceStatus: reading.sourceStatus
      };
    }),
    freshCdipSpots: coast.spots.filter(s => s.windows.some(w => w.sourceStatus.wave === "fresh" &&
      ["direct_nearshore", "cove_proxy"].includes(w.waveState?.semantics))).length,
    history: history.isError ? pairing.code : { point: pairing.point.id, matches: pairing.archive.matchingDates }
  };
  break;
}
assert.ok(confirmed, "Forecast generation changed during all three attempts");

const refusal = await rpc("tools/call", {
  name: "compare_spots",
  arguments: { spotIds: [confirmed.spots[0], confirmed.spots[0]], at: confirmed.at }
});
assert.ok(refusal.error || refusal.result?.isError);
const unmapped = await rpc("tools/call", {
  name: "similar_mornings", arguments: { spotId: "bolinas", at: confirmed.at }
});
assert.equal(unmapped.result?.structuredContent?.code, "no_point_match");
const denied = await post({ id: ++nextId, method: "tools/list" }, "https://unexpected.example");
assert.equal(denied.status, 403);
assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
console.log(JSON.stringify({ status: "passed", scope: "api_mcp_parity", origin: baseUrl.origin, protocolVersion: version, offshore, ...confirmed }));
