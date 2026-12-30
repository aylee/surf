import { describe, expect, it, vi } from "vitest";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import { buildFixtureForecast } from "@surf/forecast-core/test-support";
import {
  FORECAST_READ_MODEL_SCHEMA_VERSION,
  getMaterializedForecastJson,
  MAX_FORECAST_READ_MODEL_BYTES,
  materializeForecastReadModelForSpot,
  materializeForecastReadModels,
  persistForecastMaterialization
} from "./forecast-read-model";
import { buildSynchronizedForecastResponses } from "./forecast";
import { forecastSourceIssueFingerprint, stableJson } from "./forecast-history";

vi.mock("./forecast", () => ({
  buildSynchronizedForecastResponses: vi.fn()
}));

function fixtureResponses() {
  const fixture = buildFixtureForecast("obsf-north", new Date("2026-08-02T13:00:00.000Z"));
  return {
    threeHour: { ...fixture, interval: "3h" as const },
    hourly: { ...fixture, interval: "1h" as const }
  };
}

function writeDb(
  changesByWrite: number[] = [],
  activeForecastRows: Array<{
    interval: "1h" | "3h";
    generation_id: string;
    generated_at: string;
  }> = []
) {
  const preparedSql: string[] = [];
  const writes: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      preparedSql.push(sql);
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              writes.push({ sql, values });
              return {
                success: true,
                meta: { changes: changesByWrite[writes.length - 1] ?? 1 }
              };
            },
            async all() {
              return { success: true, meta: {}, results: activeForecastRows };
            }
          };
        }
      };
    }
  } as unknown as D1Database;
  return { db, preparedSql, writes };
}

function expandForecast(
  forecast: ReturnType<typeof fixtureResponses>["threeHour"],
  interval: "1h" | "3h",
  count: number
) {
  const intervalHours = interval === "1h" ? 1 : 3;
  return {
    ...forecast,
    interval,
    windows: Array.from({ length: count }, (_, index) => {
      const seed = forecast.windows[index % forecast.windows.length]!;
      const forecastAt = new Date(
        new Date(forecast.generatedAt).getTime() + index * intervalHours * 60 * 60 * 1000
      ).toISOString();
      return {
        ...seed,
        forecastAt,
        caveats: [
          "Modeled nearshore wave height is not a breaking wave-face estimate.",
          "Source freshness and confidence are tracked independently for this window.",
          "Local bathymetry may change how the modeled wave state reaches the beach."
        ]
      };
    })
  };
}

describe("forecast read model repository", () => {
  it("persists synchronized 1h/3h JSON and coast_days projections", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const { db, writes } = writeDb();

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly,
      sourceIssueFingerprint: "source-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z"
    });

    expect(result).toMatchObject({
      rowsWritten: 2,
      forecastRowsWritten: 2,
      errors: []
    });
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        ingestId: null,
        spotId: "obsf-north",
        interval: "3h",
        generationId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        outcome: "publish",
        reasonCode: "forecast_generation_published",
        retryable: false
      }),
      expect.objectContaining({
        ingestId: null,
        spotId: "obsf-north",
        interval: "1h",
        generationId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        outcome: "publish",
        reasonCode: "forecast_generation_published",
        retryable: false
      })
    ]);
    expect(new Set(result.forecastOutcomes.map(({ generationId }) => generationId)).size).toBe(1);
    expect(writes.filter((write) => /insert into forecast_read_models/i.test(write.sql))).toHaveLength(2);
    expect(writes.find((write) => /insert into forecast_read_models/i.test(write.sql))?.sql).toContain(
      "excluded.generated_at > forecast_read_models.generated_at"
    );
    const forecastIntervals = writes
      .filter((write) => /insert into forecast_read_models/i.test(write.sql))
      .map((write) => write.values[1]);
    expect(forecastIntervals).toEqual(["3h", "1h"]);
    const generationIds = writes
      .filter((write) => /insert into forecast_read_models/i.test(write.sql))
      .map((write) => write.values[2]);
    expect(generationIds).toHaveLength(2);
    expect(new Set(generationIds).size).toBe(1);
    expect(generationIds[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("keeps production-shaped seven-day forecast rows inside the conservative byte budgets", async () => {
    const fixture = fixtureResponses();
    const withCadenceEntries = <T extends { windows: object[] }>(forecast: T): T => ({
      ...forecast,
      windows: forecast.windows.map((window) => ({
        ...window,
        sourceFreshness: [
          { capability: "forecast_wave_nearshore", sourceId: "cdip:mop-forecast", sourceRunId: "run-wave", updatedAt: "2026-08-02T12:00:00.000Z", freshnessMinutes: 53, status: "fresh", expectedCadenceMinutes: 360, graceMinutes: 180 },
          { capability: "wind", sourceId: "nws:point-forecast-alerts", sourceRunId: "run-wind", updatedAt: "2026-08-02T12:00:00.000Z", freshnessMinutes: 8, status: "fresh", expectedCadenceMinutes: 360, graceMinutes: 180 },
          { capability: "tide", sourceId: "coops:tide-predictions", sourceRunId: "run-tide", updatedAt: "2026-08-02T12:00:00.000Z", freshnessMinutes: 0, status: "fresh", expectedCadenceMinutes: 1440, graceMinutes: 360 },
          { capability: "observed_wave", sourceId: "ndbc-46026", sourceRunId: "run-obs", updatedAt: "2026-08-02T12:00:00.000Z", freshnessMinutes: 29, status: "fresh", expectedCadenceMinutes: 60, graceMinutes: 60 }
        ]
      }))
    });
    const threeHour = withCadenceEntries(expandForecast(fixture.threeHour, "3h", 56));
    const hourly = withCadenceEntries(expandForecast(fixture.threeHour, "1h", 169));
    const forecastBytes = [threeHour, hourly].map(
      (forecast) => new TextEncoder().encode(stableJson(forecast)).byteLength
    );
    const { db, writes } = writeDb();

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly,
      sourceIssueFingerprint: "production-shaped-source-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z"
    });

    expect(Math.max(...forecastBytes)).toBeLessThan(MAX_FORECAST_READ_MODEL_BYTES);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(4);
    expect(writes.at(-2)?.sql).toContain("delete from coast_days");
    expect(writes.at(-1)?.sql).toContain("insert into coast_days");
  });

  it("rejects an oversized forecast row before preparing any D1 write", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const oversizedHourly = {
      ...hourly,
      windows: hourly.windows.map((window, index) =>
        index === 0
          ? { ...window, caveats: ["x".repeat(MAX_FORECAST_READ_MODEL_BYTES)] }
          : window
      )
    };
    const { db, preparedSql, writes } = writeDb();

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly: oversizedHourly,
      sourceIssueFingerprint: "oversized-forecast-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z"
    });

    expect(result.rowsWritten).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("serialized 1h forecast payload");
    expect(result.errors[0]).toContain(`limit ${MAX_FORECAST_READ_MODEL_BYTES}`);
    expect(result.errors[0]).toContain("previous materialization remains active");
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        interval: "3h",
        outcome: "skip",
        reasonCode: "synchronized_generation_rejected",
        retryable: false
      }),
      expect.objectContaining({
        interval: "1h",
        outcome: "skip",
        reasonCode: "forecast_payload_too_large",
        retryable: false
      })
    ]);
    expect(preparedSql).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("returns pre-serialized forecast JSON without rebuilding or parsing it", async () => {
    const forecastJson = '{"spot":{"id":"obsf-north"},"opaqueFutureField":true}';
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return {
                  generation_id: "sha256:generation",
                  generated_at: "2026-08-02T13:00:00.000Z",
                  schema_version: FORECAST_READ_MODEL_SCHEMA_VERSION,
                  forecast_json: forecastJson,
                  materialized_at: "2026-08-02T13:05:00.000Z"
                };
              }
            };
          }
        };
      }
    } as unknown as D1Database;

    await expect(getMaterializedForecastJson(db, "obsf-north", "3h")).resolves.toEqual({
      generationId: "sha256:generation",
      ingestId: null,
      generatedAt: "2026-08-02T13:00:00.000Z",
      materializedAt: "2026-08-02T13:05:00.000Z",
      forecastJson
    });
  });

  it("keeps the prior generation active when either interval has no scored window", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const unknownHourly = {
      ...hourly,
      windows: hourly.windows.map((window) => ({
        ...window,
        ratingStatus: "unknown" as const
      }))
    };
    const { db, writes } = writeDb();

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly: unknownHourly,
      sourceIssueFingerprint: "source-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z"
    });

    expect(result.rowsWritten).toBe(0);
    expect(result.errors).toEqual([
      "Forecast read model publication rejected because 1h contained no scored windows; the previous materialization remains active."
    ]);
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        interval: "3h",
        generationId: null,
        outcome: "skip",
        reasonCode: "synchronized_generation_rejected",
        retryable: false
      }),
      expect.objectContaining({
        interval: "1h",
        generationId: null,
        outcome: "skip",
        reasonCode: "no_scored_windows",
        retryable: false
      })
    ]);
    expect(writes).toEqual([]);
  });

  it("reports conditional D1 no-ops as interval supersessions instead of publishes", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const { db } = writeDb(
      [0, 0],
      (["3h", "1h"] as const).map((interval) => ({
        interval,
        generation_id: `active-newer-${interval}`,
        generated_at: "2026-08-02T14:00:00.000Z"
      }))
    );

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly,
      sourceIssueFingerprint: "older-source-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z",
      ingestId: "older-ingest"
    });

    expect(result.rowsWritten).toBe(0);
    expect(result.forecastRowsWritten).toBe(0);
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        ingestId: "older-ingest",
        interval: "3h",
        generationId: expect.stringMatching(
          /^sha256:[a-f0-9]{64}:ingest:older-ingest$/
        ),
        outcome: "supersede",
        reasonCode: "newer_generation_active",
        retryable: false
      }),
      expect.objectContaining({
        ingestId: "older-ingest",
        interval: "1h",
        generationId: expect.stringMatching(
          /^sha256:[a-f0-9]{64}:ingest:older-ingest$/
        ),
        outcome: "supersede",
        reasonCode: "newer_generation_active",
        retryable: false
      })
    ]);
  });

  it("reports an equal generatedAt redelivery as an already-active no-op", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const { db } = writeDb(
      [0, 0],
      (["3h", "1h"] as const).map((interval) => ({
        interval,
        generation_id: "sha256:already-active:ingest:duplicate-ingest",
        generated_at: threeHour.generatedAt
      }))
    );

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly,
      sourceIssueFingerprint: "duplicate-source-fingerprint",
      materializedAt: "2026-08-02T13:06:00.000Z",
      ingestId: "duplicate-ingest"
    });

    expect(result).toMatchObject({
      rowsWritten: 0,
      forecastRowsWritten: 0,
      errors: []
    });
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        interval: "3h",
        generationId: "sha256:already-active:ingest:duplicate-ingest",
        outcome: "skip",
        reasonCode: "forecast_generation_already_active",
        retryable: false
      }),
      expect.objectContaining({
        interval: "1h",
        generationId: "sha256:already-active:ingest:duplicate-ingest",
        outcome: "skip",
        reasonCode: "forecast_generation_already_active",
        retryable: false
      })
    ]);
  });

  it("preserves mixed per-interval D1 publication truth for an already-mixed table", async () => {
    const { threeHour, hourly } = fixtureResponses();
    const { db } = writeDb([1, 0], [
      {
        interval: "1h",
        generation_id: "active-newer-1h",
        generated_at: "2026-08-02T14:00:00.000Z"
      }
    ]);

    const result = await persistForecastMaterialization({
      db,
      threeHour,
      hourly,
      sourceIssueFingerprint: "mixed-table-source-fingerprint",
      materializedAt: "2026-08-02T13:05:00.000Z",
      ingestId: "mixed-table-ingest"
    });

    expect(result).toMatchObject({
      rowsWritten: 1,
      forecastRowsWritten: 1,
      errors: []
    });
    expect(result.forecastOutcomes).toEqual([
      expect.objectContaining({
        interval: "3h",
        outcome: "publish",
        reasonCode: "forecast_generation_published",
        retryable: false
      }),
      expect.objectContaining({
        interval: "1h",
        outcome: "supersede",
        reasonCode: "newer_generation_active",
        retryable: false
      })
    ]);
    expect(new Set(result.forecastOutcomes.map(({ generationId }) => generationId)).size).toBe(1);
  });

  it("publishes healthy spots when another spot cannot produce a scored generation", async () => {
    const generatedAt = new Date("2026-08-02T13:00:00.000Z");
    const rejectedSpotId = NORCAL_SPOTS[0]!.id;
    vi.mocked(buildSynchronizedForecastResponses).mockClear();
    vi.mocked(buildSynchronizedForecastResponses).mockImplementation(
      async (_env, spotId) => {
        const fixture = buildFixtureForecast(spotId, generatedAt);
        return {
          threeHour: {
            ...fixture,
            interval: "3h"
          },
          hourly: {
            ...fixture,
            interval: "1h",
            windows:
              spotId === rejectedSpotId
                ? fixture.windows.map((window) => ({
                  ...window,
                  ratingStatus: "unknown" as const
                }))
                : fixture.windows
          }
        };
      }
    );
    const { db, writes } = writeDb();

    const result = await materializeForecastReadModels(
      { DB: db } as never,
      generatedAt,
      "partial-source-fingerprint",
      "2026-08-02T13:05:00.000Z"
    );

    expect(result.errors).toContain(
      "Forecast read model publication rejected because 1h contained no scored windows; the previous materialization remains active."
    );
    expect(buildSynchronizedForecastResponses).toHaveBeenCalledTimes(NORCAL_SPOTS.length);
    expect(result.forecastRowsWritten).toBe((NORCAL_SPOTS.length - 1) * 2);
    const publishedSpotIds = new Set(
      writes
        .filter((write) => /insert into forecast_read_models/i.test(write.sql))
        .map((write) => write.values[0])
    );
    expect(publishedSpotIds.has(rejectedSpotId)).toBe(false);
    expect(publishedSpotIds.size).toBe(NORCAL_SPOTS.length - 1);
  });

  it("materializes one spot per queue-sized job", async () => {
    const generatedAt = new Date("2026-08-02T13:00:00.000Z");
    const spotId = "obsf-north";
    vi.mocked(buildSynchronizedForecastResponses).mockClear();
    vi.mocked(buildSynchronizedForecastResponses).mockImplementation(async (_env, requestedSpotId) => {
      const fixture = buildFixtureForecast(requestedSpotId, generatedAt);
      return {
        threeHour: { ...fixture, interval: "3h" },
        hourly: { ...fixture, interval: "1h" }
      };
    });
    const { db, writes } = writeDb();

    const result = await materializeForecastReadModelForSpot(
      { DB: db } as never,
      spotId,
      generatedAt,
      {
        materializedAt: "2026-08-02T13:05:00.000Z",
        ingestId: "ingest-test-id"
      }
    );

    expect(result.errors).toEqual([]);
    expect(result.forecastRowsWritten).toBe(2);
    expect(buildSynchronizedForecastResponses).toHaveBeenCalledOnce();
    expect(buildSynchronizedForecastResponses).toHaveBeenCalledWith(
      expect.anything(),
      spotId,
      generatedAt,
      { failOnReadError: true }
    );
    expect(
      new Set(
        writes
          .filter((write) => /insert into forecast_read_models/i.test(write.sql))
          .map((write) => write.values[0])
      )
    ).toEqual(new Set([spotId]));
    const forecastWrites = writes.filter((write) =>
      /insert into forecast_read_models/i.test(write.sql)
    );
    expect(new Set(forecastWrites.map((write) => write.values[2])).size).toBe(1);
    expect(forecastWrites[0]!.values[2]).toMatch(
      /^sha256:[a-f0-9]{64}:ingest:ingest-test-id$/
    );
    const expectedThreeHour = {
      ...buildFixtureForecast(spotId, generatedAt),
      interval: "3h" as const
    };
    await expect(forecastSourceIssueFingerprint(expectedThreeHour)).resolves.toBe(
      forecastWrites[0]!.values[4]
    );
  });

  it("does not capture history for a mixed publish and supersession", async () => {
    const generatedAt = new Date("2026-08-02T13:00:00.000Z");
    const spotId = "obsf-north";
    vi.mocked(buildSynchronizedForecastResponses).mockClear();
    vi.mocked(buildSynchronizedForecastResponses).mockImplementation(async () => {
      const fixture = buildFixtureForecast(spotId, generatedAt);
      return {
        threeHour: { ...fixture, interval: "3h" },
        hourly: { ...fixture, interval: "1h" }
      };
    });
    const { db, preparedSql } = writeDb(
      [1, 0, 0, 0],
      [{
        interval: "1h",
        generation_id: "active-newer-1h",
        generated_at: "2026-08-02T14:00:00.000Z"
      }]
    );

    const result = await materializeForecastReadModelForSpot(
      { DB: db } as never,
      spotId,
      generatedAt,
      {
        materializedAt: "2026-08-02T13:05:00.000Z",
        ingestId: "mixed-table-ingest",
        captureHistory: true
      }
    );

    expect(result.forecastOutcomes.map(({ outcome }) => outcome)).toEqual([
      "publish",
      "supersede"
    ]);
    expect(result.snapshotRowsWritten).toBeUndefined();
    expect(result.historyErrors).toBeUndefined();
    expect(preparedSql.some((sql) => /forecast_(configs|issues|snapshots)/i.test(sql))).toBe(false);
  });
});
