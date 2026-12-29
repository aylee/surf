import assert from "node:assert/strict";
import test from "node:test";
import { architectureFailures, manifestFailures } from "../lib/architecture-rules.mjs";

const rejects = [
  ["model code in an adapter", "apps/web/worker/adapters/coops.ts", 'import { ask } from "../brief/gemini";'],
  ["the brief barrel, which re-exports Gemini", "apps/web/worker/forecast.ts", 'import { x } from "./brief";'],
  ["a model import with an extension", "apps/web/worker/forecast.ts", 'import { x } from "./brief/gemini.ts";'],
  ["a dynamic barrel with an extension", "apps/web/worker/forecast.ts", 'await import("./brief/index.js");'],
  ["an extended module export", "apps/web/worker/forecast.ts", 'export * from "./brief/gemini.js";'],
  ["a dynamic template import", "apps/web/worker/forecast.ts", 'import(`./brief/index.ts`);'],
  ["an inline type import", "packages/forecast-core/src/scoring.ts", 'type Result = import("ai").Result;'],
  ["an AI SDK in forecast-core", "packages/forecast-core/src/scoring.ts", 'import { generateText } from "ai";'],
  ["model code in a worker file nobody listed", "apps/web/worker/water-level.ts", 'import { generateText } from "ai";'],
  ["a dynamic model import", "apps/web/worker/ingest/queue.ts", 'await import("../analysis/snapshot");'],
  ["a clock read in scoring", "packages/forecast-core/src/scoring.ts", "const now = Date.now();"],
  ["an implicit current date in scoring", "packages/forecast-core/src/scoring.ts", "const now = new Date();"],
  ["a bare clock call", "packages/forecast-core/src/scoring.ts", "const t = Date();"],
  ["Date called with an ignored argument", "packages/forecast-core/src/scoring.ts", "Date(at);"],
  ["a clock reference", "packages/forecast-core/src/scoring.ts", "Date.now.call(Date);"],
  ["a computed clock read", "packages/forecast-core/src/scoring.ts", 'globalThis.Date["now"]();'],
  ["a clock read in interpolation", "packages/forecast-core/src/scoring.ts", 'const label = `at ${Date()}`;'],
  ["a constructor without arguments", "packages/forecast-core/src/scoring.ts", "new Date;"],
  ["random numbers", "packages/forecast-core/src/scoring.ts", "Math.random();"],
  ["network calls", "packages/forecast-core/src/scoring.ts", "globalThis.fetch(url);"],
  ["a paid or unknown feed host", "apps/web/worker/adapters/surfline.ts", 'const url = "https://api.stormglass.io/v2";'],
  ["another PacIOOS dataset", "apps/web/worker/adapters/ocean-grid.ts", 'const url = "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/other.csv";'],
  ["a lookalike host", "apps/web/worker/adapters/ndbc.ts", 'const url = "https://noaa.gov.example.com/x";'],
  ["a feed that needs a key", "apps/web/worker/adapters/ndbc.ts", 'headers.set("Authorization", secret);'],
  ["an inline cadence", "apps/web/worker/forecast.ts", "freshnessVerdict({ expectedCadenceMinutes: 60 })"],
  ["a private staleness threshold", "apps/web/src/coast/model.ts", 'const s = ageMinutes > 180 ? "stale" : "fresh";']
];
for (const [name, path, source] of rejects) {
  test(`architecture check rejects ${name}`, () => {
    assert.equal(architectureFailures(path, source).length, 1);
  });
}

const accepts = [
  ["deterministic fact types", "apps/web/worker/forecast-read-model.ts", 'import { x } from "./brief/facts";'],
  ["deterministic facts with an extension", "apps/web/worker/forecast.ts", 'import { x } from "./brief/facts.ts";'],
  ["an import example in a literal", "apps/web/worker/forecast.ts", 'const label = \'import "ai"\';'],
  ["the optional-path switch", "apps/web/worker/ingest/queue.ts", 'import { narrativeEnabled } from "../narrative/config";'],
  ["the MCP transport package", "apps/web/worker/mcp.ts", 'import { h } from "agents/mcp/server";'],
  ["a public wave grid", "apps/web/worker/adapters/ocean-grid.ts", 'const url = "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.csv";'],
  ["a public agency feed", "apps/web/worker/adapters/ndbc.ts", 'const url = "https://www.ndbc.noaa.gov/data";'],
  ["clock spelling in a literal", "packages/forecast-core/src/scoring.ts", 'const label = "Date.now()";'],
  ["numeric date parsing", "packages/forecast-core/src/scoring.ts", "Date.parse(iso)"],
  ["an explicit time", "packages/forecast-core/src/scoring.ts", "const at = new Date(forecastAt);"],
  ["a named cadence", "apps/web/worker/forecast.ts", "f({ expectedCadenceMinutes: NDBC_EXPECTED_CADENCE_MINUTES })"],
  ["a comment that mentions the clock", "packages/forecast-core/src/scoring.ts", "// never call Date.now() here"],
  ["model code importing facts", "apps/web/worker/narrative/producer.ts", 'import { x } from "../analysis";'],
  ["tests", "packages/forecast-core/src/scoring.test.ts", "Date.now();"]
];
for (const [name, path, source] of accepts) {
  test(`architecture check accepts ${name}`, () => {
    assert.deepEqual(architectureFailures(path, source), []);
  });
}

test("GRIB and netCDF decoders stay out of JavaScript packages", () => {
  assert.equal(manifestFailures("apps/web/package.json", { dependencies: { netcdfjs: "3.0.0" } }).length, 1);
  assert.equal(manifestFailures("apps/web/package.json", { devDependencies: { "@x/grib2-wasm": "1.0.0" } }).length, 1);
  assert.deepEqual(manifestFailures("apps/web/package.json", { dependencies: { hono: "4.13.16" } }), []);
});

test("npm aliases are checked against their underlying package names", () => {
  const fails = (version) => manifestFailures("apps/web/package.json", { dependencies: { decoder: version } });
  assert.equal(fails("npm:netcdfjs@3.0.0").length, 1);
  assert.equal(fails("npm:@x/grib2-wasm@1.0.0").length, 1);
  assert.deepEqual(fails("npm:@x/reader@1.0.0"), []);
});
