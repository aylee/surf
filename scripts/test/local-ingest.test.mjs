import assert from "node:assert/strict";
import test from "node:test";
import { validateLocalIngestSummary } from "../lib/local-ingest.mjs";

function baseSummary(overrides = {}) {
  return {
    status: "success",
    counts: {
      tidePredictionRows: 120,
      nwsWindForecastRows: 168,
      nwsWaveForecastRows: 90,
      cdipMopWaveForecastRows: 180,
      forecastReadModelRows: 38
    },
    sourceRuns: [
      { sourceId: "cdip_mop", recorded: true, errorCount: 0 },
      { sourceId: "nws_point", recorded: true, errorCount: 0 },
      { sourceId: "coops_tide", recorded: true, errorCount: 0 }
    ],
    errors: [],
    ...overrides
  };
}

test("local ingest validation accepts published read models without retired fact bundle counts", () => {
  const summary = baseSummary();
  assert.equal(validateLocalIngestSummary(summary), summary);
});

test("local ingest validation rejects zero published read models or empty core inputs", () => {
  assert.throws(
    () =>
      validateLocalIngestSummary(
        baseSummary({
          counts: {
            tidePredictionRows: 120,
            nwsWindForecastRows: 168,
            cdipMopWaveForecastRows: 180,
            forecastReadModelRows: 0
          }
        })
      ),
    /forecast read models were not published/
  );
  assert.throws(
    () =>
      validateLocalIngestSummary(
        baseSummary({
          counts: {
            tidePredictionRows: 0,
            nwsWindForecastRows: 168,
            cdipMopWaveForecastRows: 180,
            forecastReadModelRows: 38
          }
        })
      ),
    /core forecast inputs were empty/
  );
});
