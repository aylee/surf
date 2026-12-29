import { buildFixtureForecast } from "@surf/forecast-core/test-support";
import { describe, expect, it } from "vitest";
import {
  FORECAST_ENGINE_VERSION,
  FORECAST_PRESENTATION_VERSION,
  forecastSourceIssueFingerprint,
  persistForecastSnapshots,
  stableJson
} from "./forecast-history";

type Write = {
  sql: string;
  values: unknown[];
};

function recordingDb(): { db: D1Database; writes: Write[] } {
  const writes: Write[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              writes.push({ sql, values });
              // The production batch inserts one or two 34-column rows per statement.
              const changes = sql.includes("insert into forecast_snapshots") ? values.length / 34 : 1;
              return { success: true, results: [], meta: { changes } };
            }
          };
        }
      };
    }
  } as unknown as D1Database;
  return { db, writes };
}

function batchingDb(): { db: D1Database; batches: D1PreparedStatement[][] } {
  const batches: D1PreparedStatement[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return { sql, values } as unknown as D1PreparedStatement;
        }
      };
    },
    async batch(statements: D1PreparedStatement[]) {
      batches.push(statements);
      return statements.map(() => ({ success: true, results: [], meta: { changes: 1 } }));
    }
  } as unknown as D1Database;
  return { db, batches };
}

function oneWindowFixture() {
  const response = buildFixtureForecast("bolinas", new Date("2026-07-10T13:00:00.000Z"));
  return { ...response, windows: response.windows.slice(0, 1) };
}

function withCdipDiagnostic() {
  const response = oneWindowFixture();
  return {
    ...response,
    windows: response.windows.map((window) => ({
      ...window,
      waveProvenance: {
        sourceId: "cdip:mop-forecast",
        provider: "CDIP MOP nearshore model",
        sourceUrl: "https://example.com/SF043_forecast.nc.ascii",
        sourceUpdatedAt: "2026-07-10T11:55:00.000Z",
        modelCycleAt: null,
        seriesStartAt: "2026-07-07T00:00:00.000Z",
        sourceIssuedAt: "2026-07-10T11:45:00.000Z",
        rawSignificantHeightFt: 3,
        breakingHeightScale: 1,
        exposureScale: 1,
        shoalingFactor: 1.42,
        totalHeightFactor: 1.42,
        breakerIndex: 0.78,
        breakingDepthM: 1.68,
        incidenceAngleDeg: 12,
        experimentalBreakingHeightFt: 4.26,
        transformMethod: "linear-energy-flux-snell-depth-limited" as const,
        transformVersion: "bulk-hs-linear-shoaling-v1" as const,
        estimatedBreakingHeightFt: null,
        modeledNearshoreSignificantHeightFt: 3,
        heightSemantics: "modeled_significant_wave_height_not_breaking_face_height" as const,
        modelPointId: "SF043",
        modelPointWaterDepthM: 10,
        modelPointShoreNormalDeg: 305.41,
        pointRelationship: "direct_nearshore_point" as const,
        sourceTimestampSemantics: "http_last_modified_source_update_not_model_cycle" as const,
        derivation: "cdip_mop_point_hs" as const
      }
    }))
  };
}

describe("forecast-as-issued snapshots", () => {
  it.each([[0, "0–1 ft"], [5, "4–5 ft"], [5.015945, "5–6 ft"], [9.99, "9–10 ft"], [10.6, "10 ft+"], [null, "Size unavailable"]] as const)(
    "archives the same visible band for %s ft", async (waveHeightFt, expected) => {
      const { db, writes } = recordingDb();
      const response = oneWindowFixture();
      response.windows[0]!.waveHeightFt = waveHeightFt;
      await persistForecastSnapshots(db, response, {
        capturedAt: "2026-07-10T12:05:00.000Z",
        issuedAt: "2026-07-10T12:00:00.000Z"
      });
      expect(writes[2]?.values[10]).toBe(expected);
      expect(writes[2]?.values[31]).toContain("size-band-v2");
    }
  );

  it("persists the displayed facts, raw facts, provenance, and version identifiers", async () => {
    const { db, writes } = recordingDb();
    const response = withCdipDiagnostic();
    const result = await persistForecastSnapshots(db, response, {
      capturedAt: "2026-07-10T12:05:00.000Z",
      issuedAt: "2026-07-10T12:00:00.000Z",
      sourceIssueFingerprint: "source-fingerprint-1"
    });

    expect(result.rowsWritten).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.issueId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(writes).toHaveLength(3);
    expect(writes[0]?.sql).toContain("insert into forecast_configs");
    expect(writes[1]?.sql).toContain("insert into forecast_issues");
    expect(writes[2]?.sql.replace(/\s+/g, " ")).toContain(
      "on conflict(spot_id, issue_id, valid_at) do nothing"
    );
    expect((writes[0]?.values[2] as string).length).toBeGreaterThan(1000);
    expect(JSON.parse(writes[1]?.values[7] as string)).toMatchObject({
      observation: null
    });
    expect(writes[1]?.values[8]).toBe(1);

    const values = writes[2]!.values;
    expect(values).toHaveLength(34);
    expect(values.slice(0, 11)).toEqual([
      "bolinas",
      result.issueId,
      "2026-07-10T12:05:00.000Z",
      "2026-07-10T12:00:00.000Z",
      response.windows[0]!.forecastAt,
      1,
      "scored",
      response.windows[0]!.qualityLabel,
      "clean",
      response.windows[0]!.waveHeightFt,
      "2–3 ft"
    ]);
    expect(JSON.parse(values[24] as string)).toEqual(["fixture"]);
    expect(JSON.parse(values[25] as string)).toEqual([
      {
        derivation: "cdip_mop_point_hs",
        modelCycleAt: null,
        seriesStartAt: "2026-07-07T00:00:00.000Z",
        sourceIssuedAt: "2026-07-10T11:45:00.000Z",
        sourceId: "cdip:mop-forecast",
        sourceUpdatedAt: "2026-07-10T11:55:00.000Z",
        transformVersion: "bulk-hs-linear-shoaling-v1"
      }
    ]);
    expect(JSON.parse(values[27] as string)).toMatchObject({
      spotId: "bolinas",
      displayedHeightLabel: "2–3 ft",
      surfaceCondition: "clean",
      waveProvenance: {
        experimentalBreakingHeightFt: 4.26,
        modelPointShoreNormalDeg: 305.41,
        shoalingFactor: 1.42,
        transformVersion: "bulk-hs-linear-shoaling-v1"
      }
    });
    expect(JSON.parse(values[28] as string)).toEqual({
      configHash: values[29]
    });
    expect((values[28] as string).length).toBeLessThan(100);
    expect(values[29]).toMatch(/^[a-f0-9]{64}$/);
    expect(values[30]).toBe(FORECAST_ENGINE_VERSION);
    expect(values[31]).toBe(FORECAST_PRESENTATION_VERSION);
    expect(values[32]).toBe(1);
  });

  it("writes each issue envelope and its daylight windows in one D1 batch", async () => {
    const { db, batches } = batchingDb();
    const result = await persistForecastSnapshots(db, oneWindowFixture(), {
      capturedAt: "2026-07-10T12:05:00.000Z",
      issuedAt: "2026-07-10T12:00:00.000Z"
    });

    expect(result.errors).toEqual([]);
    expect(result.rowsWritten).toBe(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
  });

  it("deduplicates retry identity without erasing distinct forecast facts", async () => {
    const first = oneWindowFixture();
    const retry = {
      ...oneWindowFixture(),
      generatedAt: "2026-07-10T12:07:00.000Z",
      windows: oneWindowFixture().windows.map((window) => ({
        ...window,
        sourceRunIds: ["different-retry-run"]
      }))
    };
    const changed = {
      ...retry,
      windows: retry.windows.map((window) => ({
        ...window,
        waveHeightFt: (window.waveHeightFt ?? 0) + 0.5
      }))
    };

    const firstResult = await persistForecastSnapshots(recordingDb().db, first, {
      capturedAt: "2026-07-10T12:05:00.000Z",
      issuedAt: "2026-07-10T12:00:00.000Z",
      sourceIssueFingerprint: "source-fingerprint-1"
    });
    const retryResult = await persistForecastSnapshots(recordingDb().db, retry, {
      capturedAt: "2026-07-10T12:08:00.000Z",
      issuedAt: "2026-07-10T12:01:00.000Z",
      sourceIssueFingerprint: "source-fingerprint-1"
    });
    const changedResult = await persistForecastSnapshots(recordingDb().db, changed, {
      capturedAt: "2026-07-10T13:05:00.000Z",
      issuedAt: "2026-07-10T13:00:00.000Z",
      sourceIssueFingerprint: "source-fingerprint-1"
    });

    expect(retryResult.issueId).toBe(firstResult.issueId);
    expect(changedResult.issueId).not.toBe(firstResult.issueId);
  });

  it("ignores tentative-only changes for archive identity while preserving live provenance", async () => {
    const first = oneWindowFixture();
    const base = Date.parse("2026-07-10T13:00:00.000Z");
    first.windows = Array.from({ length: 28 }, (_, i) => ({
      ...first.windows[0]!,
      forecastAt: new Date(base + (Math.floor(i / 4) * 24 + (i % 4) * 3) * 3_600_000).toISOString(),
      caveats: i < 20 ? [] : ["Tentative only"]
    }));
    const changed = structuredClone(first);
    // The full-publication note changes if CDIP only becomes available on day six.
    changed.sourceNote = "CDIP became available on the last two dates";
    changed.windows[20]!.waveHeightFt = 12;
    changed.windows[20]!.caveats = ["Later update"];
    const stamp = { capturedAt: first.generatedAt, issuedAt: first.generatedAt };
    const a = recordingDb();
    const b = recordingDb();
    const original = await persistForecastSnapshots(a.db, first, stamp);
    const later = await persistForecastSnapshots(b.db, changed, stamp);
    expect(original.rowsWritten).toBe(20);
    expect(original.issueId).toBe(later.issueId);
    expect(a.writes[1]!.values[4]).not.toBe(b.writes[1]!.values[4]);
    expect(JSON.parse(b.writes[1]!.values[7] as string).caveats).toEqual([]);
  });

  it("changes issue identity when an experimental transform fact changes", async () => {
    const first = withCdipDiagnostic();
    const changed = {
      ...first,
      windows: first.windows.map((window) => ({
        ...window,
        waveProvenance: window.waveProvenance
          ? { ...window.waveProvenance, shoalingFactor: 1.5, totalHeightFactor: 1.5 }
          : null
      }))
    };

    const firstResult = await persistForecastSnapshots(recordingDb().db, first, {
      capturedAt: "2026-07-10T12:05:00.000Z",
      issuedAt: "2026-07-10T12:00:00.000Z",
      sourceIssueFingerprint: "same-source-fingerprint"
    });
    const changedResult = await persistForecastSnapshots(recordingDb().db, changed, {
      capturedAt: "2026-07-10T12:06:00.000Z",
      issuedAt: "2026-07-10T12:00:00.000Z",
      sourceIssueFingerprint: "same-source-fingerprint"
    });

    expect(changedResult.issueId).not.toBe(firstResult.issueId);
  });

  it("canonicalizes objects before hashing or storing them", () => {
    expect(stableJson({ z: 1, nested: { b: 2, a: 1 }, a: 0 })).toBe(
      '{"a":0,"nested":{"a":1,"b":2},"z":1}'
    );
  });

  it("fingerprints assembled facts without volatile publication or run identities", async () => {
    const fixture = oneWindowFixture();
    const first = {
      ...fixture,
      windows: fixture.windows.map((window) => ({
        ...window,
        sourceFreshness: [{
          capability: "wind" as const,
          sourceId: "nws:test",
          sourceRunId: "first-run",
          updatedAt: "2026-07-10T12:00:00.000Z",
          freshnessMinutes: 60,
          status: "fresh" as const
        }]
      })),
      tideEvents: [{
        stationId: "9414290",
        eventAt: fixture.windows[0]!.forecastAt,
        type: "high" as const,
        heightFtMllw: 4.2,
        sourceRunId: "first-run"
      }],
      hazards: [{
        headline: "Beach Hazards Statement",
        startsAt: "2026-07-10T12:30:00.000Z",
        endsAt: "2026-07-10T15:30:00.000Z",
        sourceId: "nws:point-forecast-alerts",
        sourceRunId: "first-run"
      }]
    };
    const retried = {
      ...first,
      generatedAt: "2026-07-10T13:05:00.000Z",
      windows: first.windows.map((window) => ({
        ...window,
        sourceRunIds: ["retry-run"],
        sourceFreshness: window.sourceFreshness?.map((freshness) => ({
          ...freshness,
          sourceRunId: "retry-run"
        }))
      })),
      tideEvents: first.tideEvents?.map((event) => ({
        ...event,
        sourceRunId: "retry-run"
      })),
      hazards: first.hazards?.map((hazard) => ({
        ...hazard,
        sourceRunId: "retry-run"
      }))
    };
    const changed = {
      ...retried,
      windows: retried.windows.map((window) => ({
        ...window,
        windGustKt: (window.windGustKt ?? 0) + 1
      }))
    };
    const changedHazard = {
      ...retried,
      hazards: retried.hazards?.map((hazard) => ({
        ...hazard,
        headline: `${hazard.headline} updated`
      }))
    };

    await expect(forecastSourceIssueFingerprint(retried)).resolves.toBe(
      await forecastSourceIssueFingerprint(first)
    );
    await expect(forecastSourceIssueFingerprint(changed)).resolves.not.toBe(
      await forecastSourceIssueFingerprint(first)
    );
    const local = { ...retried, localTideEvents: retried.tideEvents };
    await expect(forecastSourceIssueFingerprint(local)).resolves.not.toBe(
      await forecastSourceIssueFingerprint(first)
    );
    await expect(forecastSourceIssueFingerprint({ ...local, localTideEvents: first.tideEvents })).resolves.toBe(
      await forecastSourceIssueFingerprint(local)
    );
    await expect(forecastSourceIssueFingerprint(changedHazard)).resolves.not.toBe(
      await forecastSourceIssueFingerprint(first)
    );
  });
});
