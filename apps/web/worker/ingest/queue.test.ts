import { describe, expect, it, vi } from "vitest";
import { NORCAL_SPOTS } from "@surf/forecast-core";
import type {
  ForecastMaterializationOutcome,
  ForecastMaterializationReasonCode
} from "../forecast-read-model";
import type { Env } from "../index";
import type {
  IngestSummary,
  SourceBatchQueueMessage,
  SourceIngestQueueMessage
} from "./types";
import {
  NORCAL_SOURCE_BATCHES,
  SOURCE_BATCH_SCHEMA_VERSION,
  sourceBatchRunSuffix
} from "./source-batches";
import {
  buildForecastMaterializationMessages,
  buildSourceBatchMessages,
  logInlineIngestTerminalOutcomes,
  processIngestQueueMessage,
  sourceGenerationIsCurrent,
  type IngestQueueDependencies
} from "./queue";

function sourceMessage(
  overrides: Partial<SourceIngestQueueMessage> = {}
): SourceIngestQueueMessage {
  return {
    job: "source-ingest",
    kind: "manual-ingest",
    ingestId: "ingest-123",
    requestedAt: "2026-08-03T01:02:03.456Z",
    forecastGeneratedAt: "2026-08-03T01:02:03.456Z",
    region: "norcal",
    ...overrides
  };
}

function sourceBatchMessage(
  overrides: Partial<SourceBatchQueueMessage> = {}
): SourceBatchQueueMessage {
  const configured = NORCAL_SOURCE_BATCHES[0]!;
  return {
    job: "source-batch",
    schemaVersion: SOURCE_BATCH_SCHEMA_VERSION,
    kind: "manual-ingest",
    ingestId: "ingest-123",
    batchKey: configured.batchKey,
    spotIds: [...configured.spotIds],
    requestedAt: "2026-08-03T01:02:03.456Z",
    forecastGeneratedAt: "2026-08-03T01:02:03.456Z",
    region: "norcal",
    ...overrides
  };
}

function summary(options: {
  status?: IngestSummary["status"];
  errors?: string[];
  ingestId?: string;
  requestedAt?: string;
  generatedAt?: string;
  sourceCompletedAt?: string;
  sourcePersistenceReady?: boolean;
} = {}): IngestSummary {
  return {
    kind: "manual-ingest",
    region: "norcal",
    requestedAt: options.requestedAt ?? "2026-08-03T01:02:03.456Z",
    startedAt: "2026-08-03T01:02:04.000Z",
    completedAt: "2026-08-03T01:02:20.000Z",
    status: options.status ?? "success",
    sourceRuns: [],
    counts: {
      tidePredictionRows: 1,
      nwsSpotContexts: 1,
      nwsWindForecastRows: 1,
      nwsHazards: 0,
      nwsWaveForecastRows: 1,
      cdipMopWaveForecastRows: 1,
      ndbcObservationRows: 1,
      forecastSnapshotRows: 0,
      forecastReadModelRows: 0
    },
    caveats: [],
    errors: options.errors ?? [],
    dbContract: "test",
    publication: {
      ingestId: options.ingestId ?? "ingest-123",
      generatedAt: options.generatedAt ?? "2026-08-03T01:02:03.456Z",
      sourceCompletedAt: options.sourceCompletedAt ?? "2026-08-03T01:02:20.000Z",
      sourceIssueFingerprint: "source-fingerprint",
      sourcePersistenceReady: options.sourcePersistenceReady ?? true,
      sourcePersistenceErrors:
        options.sourcePersistenceReady === false ? ["normalized D1 write failed"] : [],
      deferred: true,
      captureHistory: true,
      forecastOutcomes: []
    }
  };
}

function forecastOutcomes(options: {
  ingestId?: string;
  spotId?: ForecastMaterializationOutcome["spotId"];
  generatedAt?: string;
  materializedAt?: string;
  outcome?: ForecastMaterializationOutcome["outcome"];
  reasonCode?: ForecastMaterializationReasonCode;
  retryable?: boolean;
} = {}): ForecastMaterializationOutcome[] {
  const outcome = options.outcome ?? "publish";
  return (["3h", "1h"] as const).map((interval) => ({
    ingestId: options.ingestId ?? "ingest-123",
    spotId: options.spotId ?? NORCAL_SPOTS[0]!.id,
    interval,
    generationId:
      outcome === "publish" ||
      outcome === "supersede" ||
      (outcome === "skip" && options.reasonCode === "forecast_generation_already_active")
        ? `sha256:${"a".repeat(64)}:ingest:${options.ingestId ?? "ingest-123"}`
        : null,
    generatedAt: options.generatedAt ?? "2026-08-03T01:02:03.456Z",
    materializedAt: options.materializedAt ?? "2026-08-03T01:02:20.000Z",
    outcome,
    retryable: options.retryable ?? outcome === "failure",
    reasonCode:
      options.reasonCode ??
      (outcome === "publish"
        ? "forecast_generation_published"
        : outcome === "supersede"
          ? "newer_generation_active"
          : outcome === "skip"
            ? "no_scored_windows"
            : "forecast_persistence_failed")
  }));
}

function testEnv(sendBatch: unknown = vi.fn(async () => undefined)): Env {
  return {
    ENVIRONMENT: "test",
    SURF_REGION: "norcal",
    SURF_USER_AGENT: "surf-test/1.0",
    DB: {} as D1Database,
    ASSETS: {} as Fetcher,
    RAW_ARTIFACTS: {} as R2Bucket,
    INGEST_QUEUE: { sendBatch, send: vi.fn(async () => undefined) } as unknown as Queue
  };
}

function dependencies(runIngest: IngestQueueDependencies["runIngest"]): IngestQueueDependencies {
  return {
    runIngest,
    materializeSpot: vi.fn(),
    sourceGenerationIsCurrent: vi.fn(async () => true)
  } as unknown as IngestQueueDependencies;
}

function expectedInlineSourcePersistenceEntry(
  inlineSummary: IngestSummary,
  reasonCode:
    | "inline_source_persistence_completed"
    | "inline_source_persistence_completed_with_caveats"
) {
  return {
    event: "source_ingest_published",
    message: "source ingest published",
    ingestId: inlineSummary.publication.ingestId,
    generatedAt: inlineSummary.publication.generatedAt,
    outcome: "publish",
    reasonCode,
    sourceStatus: inlineSummary.status,
    sourceCount: inlineSummary.sourceRuns.length,
    partialSourceCount: inlineSummary.sourceRuns.filter(({ status }) => status === "partial").length,
    caveatCount: inlineSummary.caveats.length,
    errorCount: inlineSummary.errors.length,
    materializationJobCount: 0
  };
}

describe("forecast materialization queue orchestration", () => {
  it("logs complete inline source persistence and per-spot outcomes", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inlineSummary = summary();
    inlineSummary.counts.forecastReadModelRows = NORCAL_SPOTS.length * 2;
    inlineSummary.publication.deferred = false;
    inlineSummary.publication.forecastOutcomes = NORCAL_SPOTS.flatMap((spot) =>
      forecastOutcomes({ spotId: spot.id })
    );

    logInlineIngestTerminalOutcomes(inlineSummary);
    const entries = info.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(entries.filter(({ event }) => event === "source_ingest_published")).toEqual([
      expectedInlineSourcePersistenceEntry(
        inlineSummary,
        "inline_source_persistence_completed"
      )
    ]);
    expect(entries.filter(({ event }) => event === "forecast_materialization_published")).toHaveLength(
      NORCAL_SPOTS.length * 2
    );
    expect(error).not.toHaveBeenCalled();
    info.mockRestore();
    error.mockRestore();
  });

  it("describes successful inline source persistence with caveats independently of forecasts", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inlineSummary = summary({ status: "partial" });
    inlineSummary.caveats = [
      {
        code: "optional_source_partial",
        message: "An optional source completed with a bounded caveat."
      }
    ];
    inlineSummary.counts.forecastReadModelRows = NORCAL_SPOTS.length * 2;
    inlineSummary.publication.forecastOutcomes = NORCAL_SPOTS.flatMap((spot) =>
      forecastOutcomes({ spotId: spot.id })
    );

    logInlineIngestTerminalOutcomes(inlineSummary);
    expect(
      info.mock.calls
        .map(([entry]) => JSON.parse(String(entry)))
        .filter(({ event }) => event === "source_ingest_published")
    ).toEqual([
      expectedInlineSourcePersistenceEntry(
        inlineSummary,
        "inline_source_persistence_completed_with_caveats"
      )
    ]);
    expect(error).not.toHaveBeenCalled();
    info.mockRestore();
    error.mockRestore();
  });

  it("replaces only a malformed inline spot pair with failure outcomes", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inlineSummary = summary();
    inlineSummary.counts.forecastReadModelRows = NORCAL_SPOTS.length * 2;
    inlineSummary.publication.deferred = false;
    inlineSummary.publication.forecastOutcomes = NORCAL_SPOTS.flatMap((spot) =>
      forecastOutcomes({ spotId: spot.id })
    );
    inlineSummary.publication.forecastOutcomes[1] = {
      ...inlineSummary.publication.forecastOutcomes[0]!
    };

    logInlineIngestTerminalOutcomes(inlineSummary);

    const entries = [...info.mock.calls, ...error.mock.calls].map(([entry]) =>
      JSON.parse(String(entry))
    );
    const sourceEntries = entries.filter(({ event }) => String(event).startsWith("source_ingest_"));
    const forecastEntries = entries.filter(({ event }) =>
      String(event).startsWith("forecast_materialization_")
    );
    expect(sourceEntries).toEqual([
      expect.objectContaining({
        event: "source_ingest_failed",
        outcome: "failure",
        reasonCode: "invalid_forecast_outcome_contract"
      })
    ]);
    expect(forecastEntries).toHaveLength(NORCAL_SPOTS.length * 2);
    expect(
      forecastEntries.filter(({ spotId }) => spotId === NORCAL_SPOTS[0]!.id)
    ).toEqual([
      expect.objectContaining({
        interval: "3h",
        outcome: "failure",
        reasonCode: "invalid_forecast_outcome_contract",
        retryable: true
      }),
      expect.objectContaining({
        interval: "1h",
        outcome: "failure",
        reasonCode: "invalid_forecast_outcome_contract",
        retryable: true
      })
    ]);
    expect(
      forecastEntries
        .filter(({ spotId }) => spotId !== NORCAL_SPOTS[0]!.id)
        .every(({ outcome, retryable }) => outcome === "publish" && retryable === false)
    ).toBe(true);
    info.mockRestore();
    error.mockRestore();
  });

  it("dispatches stable source batches, then fans only one batch's spot jobs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    const runIngest: IngestQueueDependencies["runIngest"] = vi.fn(async () => summary());
    const deps = dependencies(runIngest);

    const source = sourceMessage();
    await processIngestQueueMessage(testEnv(sendBatch), source, deps);

    expect(runIngest).not.toHaveBeenCalled();
    expect(sendBatch).toHaveBeenCalledOnce();
    const batchMessages = sentBatches[0]!.map((entry) => entry.body);
    expect(batchMessages).toEqual(buildSourceBatchMessages(source));
    expect(batchMessages).toHaveLength(NORCAL_SOURCE_BATCHES.length);

    const sourceBatch = batchMessages[0] as SourceBatchQueueMessage;
    await processIngestQueueMessage(testEnv(sendBatch), sourceBatch, deps);

    expect(runIngest).toHaveBeenCalledOnce();
    expect(runIngest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deferForecastMaterialization: true,
        ingestId: "ingest-123",
        idSuffix: sourceBatchRunSuffix("ingest-123", sourceBatch.batchKey),
        now: new Date("2026-08-03T01:02:03.456Z"),
        spotIds: sourceBatch.spotIds
      })
    );
    expect(deps.materializeSpot).not.toHaveBeenCalled();
    expect(sendBatch).toHaveBeenCalledTimes(2);
    const messages = sentBatches[1]!.map((entry) => entry.body);
    expect(messages).toHaveLength(sourceBatch.spotIds.length);
    expect(messages.map((message) => (message as { spotId: string }).spotId)).toEqual(
      sourceBatch.spotIds
    );
    expect(messages).toEqual(
      buildForecastMaterializationMessages(summary(), sourceBatch.spotIds)
    );
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(terminal).toEqual([
      expect.objectContaining({
        event: "source_ingest_dispatched",
        ingestId: "ingest-123",
        outcome: "publish",
        reasonCode: "source_batches_dispatched",
        sourceBatchJobCount: NORCAL_SOURCE_BATCHES.length
      }),
      expect.objectContaining({
        event: "source_ingest_published",
        ingestId: "ingest-123",
        outcome: "publish",
        reasonCode: "materialization_jobs_published",
        materializationJobCount: sourceBatch.spotIds.length,
        batchKey: sourceBatch.batchKey,
        spotCount: sourceBatch.spotIds.length
      })
    ]);
    info.mockRestore();
  });

  it("preserves all spot jobs and interval outcomes across the batch barrier", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    const runIngest: IngestQueueDependencies["runIngest"] = vi.fn(async (_env, options) =>
      summary({
        ingestId: options.ingestId,
        requestedAt: options.requestedAt,
        generatedAt: options.now!.toISOString()
      })
    );
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 2,
      forecastRowsWritten: 2,
      errors: [],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt
      })
    }));
    const deps: IngestQueueDependencies = {
      runIngest,
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };
    const workerEnv = testEnv(sendBatch);
    const source = sourceMessage();

    await processIngestQueueMessage(workerEnv, source, deps);
    const sourceBatches = sentBatches[0]!.map(({ body }) => body);
    for (const sourceBatch of sourceBatches) {
      await processIngestQueueMessage(workerEnv, sourceBatch, deps);
    }

    const materializationMessages = sentBatches
      .slice(1)
      .flatMap((batch) => batch.map(({ body }) => body));
    expect(materializationMessages).toHaveLength(NORCAL_SPOTS.length);
    expect(
      materializationMessages
        .map((message) => (message as { spotId: string }).spotId)
        .sort()
    ).toEqual(NORCAL_SPOTS.map(({ id }) => id).sort());

    for (const materialization of materializationMessages) {
      await processIngestQueueMessage(workerEnv, materialization, deps);
    }

    expect(runIngest).toHaveBeenCalledTimes(NORCAL_SOURCE_BATCHES.length);
    expect(materializeSpot).toHaveBeenCalledTimes(NORCAL_SPOTS.length);
    const publishedIntervals = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ event }) => event === "forecast_materialization_published");
    expect(publishedIntervals).toHaveLength(NORCAL_SPOTS.length * 2);
    expect(
      publishedIntervals.map(({ spotId, interval }) => `${spotId}:${interval}`).sort()
    ).toEqual(
      NORCAL_SPOTS.flatMap(({ id }) => [`${id}:1h`, `${id}:3h`]).sort()
    );
    info.mockRestore();
  });

  it("ACKs a degraded source run after dispatching its complete usable child set", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    const deps = dependencies(
      vi.fn(async () => summary({ status: "failure", errors: ["optional provider failed"] })) as IngestQueueDependencies["runIngest"]
    );

    await expect(
      processIngestQueueMessage(testEnv(sendBatch), sourceBatchMessage(), deps)
    ).resolves.toBeUndefined();
    expect(sendBatch).toHaveBeenCalledOnce();
    expect(sentBatches[0]).toHaveLength(NORCAL_SOURCE_BATCHES[0]!.spotIds.length);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledOnce();
    const terminal = JSON.parse(String(info.mock.calls[0]![0]));
    expect(terminal).toEqual(
      expect.objectContaining({
        event: "source_ingest_published",
        ingestId: "ingest-123",
        outcome: "publish",
        sourceStatus: "failure",
        reasonCode: "materialization_jobs_published_from_degraded_source",
        errorCount: 1,
        materializationJobCount: NORCAL_SOURCE_BATCHES[0]!.spotIds.length,
        batchKey: NORCAL_SOURCE_BATCHES[0]!.batchKey
      })
    );
    expect(JSON.stringify(terminal)).not.toContain("optional provider failed");
    info.mockRestore();
    error.mockRestore();
  });

  it("does not dispatch spot jobs when normalized source persistence is incomplete", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sendBatch = vi.fn(async () => undefined);
    const deps = dependencies(
      vi.fn(async () =>
        summary({
          status: "failure",
          errors: ["normalized D1 write failed"],
          sourcePersistenceReady: false
        })) as IngestQueueDependencies["runIngest"]
    );

    await expect(
      processIngestQueueMessage(testEnv(sendBatch), sourceBatchMessage(), deps)
    ).rejects.toThrow("source ingest persistence is incomplete");
    expect(sendBatch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toEqual(
      expect.objectContaining({
        event: "source_ingest_failed",
        outcome: "failure",
        reasonCode: "source_persistence_incomplete",
        materializationJobCount: 0
      })
    );
    expect(String(error.mock.calls[0]![0])).not.toContain("normalized D1 write failed");
    error.mockRestore();
  });

  it("emits one bounded source failure when the lineage check throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runIngest = vi.fn();
    const deps: IngestQueueDependencies = {
      runIngest: runIngest as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: vi.fn() as unknown as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => {
        const failure = new Error("sensitive D1 details");
        failure.name = "D1 Request Error";
        throw failure;
      })
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        {
          job: "source-ingest",
          kind: "scheduled-ingest",
          ingestId: "ingest-123",
          requestedAt: "2026-08-03T01:02:03.456Z",
          forecastGeneratedAt: "2026-08-03T01:02:03.456Z",
          region: "norcal"
        },
        deps
      )
    ).rejects.toThrow("sensitive D1 details");

    expect(runIngest).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toEqual(
      expect.objectContaining({
        event: "source_ingest_failed",
        ingestId: "ingest-123",
        outcome: "failure",
        reasonCode: "lineage_check_failed",
        errorName: "OtherError"
      })
    );
    expect(String(error.mock.calls[0]![0])).not.toContain("sensitive D1 details");
    error.mockRestore();
  });

  it("reuses identities and skips duplicate publication after root and batch redelivery", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    const runOptions: Array<{ idSuffix?: string; spotIds?: readonly string[] }> = [];
    const runIngest: IngestQueueDependencies["runIngest"] = vi.fn(async (_env, options) => {
      runOptions.push(options);
      return summary();
    });
    let generationActive = false;
    const materializeSpot: IngestQueueDependencies["materializeSpot"] = vi.fn(
      async (_env, spotId, now, options) => {
        const duplicate = generationActive;
        generationActive = true;
        return {
          rowsWritten: duplicate ? 0 : 2,
          forecastRowsWritten: duplicate ? 0 : 2,
          errors: [],
          forecastOutcomes: forecastOutcomes({
            ingestId: options?.ingestId,
            spotId,
            generatedAt: now.toISOString(),
            materializedAt: options?.materializedAt,
            outcome: duplicate ? "skip" : "publish",
            reasonCode: duplicate
              ? "forecast_generation_already_active"
              : "forecast_generation_published",
            retryable: false
          })
        };
      }
    );
    const deps: IngestQueueDependencies = {
      runIngest,
      materializeSpot,
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };
    const workerEnv = testEnv(sendBatch);
    const source = sourceMessage();

    await processIngestQueueMessage(workerEnv, source, deps);
    await processIngestQueueMessage(workerEnv, source, deps);

    expect(sentBatches).toHaveLength(2);
    expect(sentBatches[1]).toEqual(sentBatches[0]);

    const configuredBatch = sentBatches[0]![0]!.body as SourceBatchQueueMessage;
    const reorderedBatch = {
      ...configuredBatch,
      spotIds: [...configuredBatch.spotIds].reverse()
    };
    await processIngestQueueMessage(workerEnv, reorderedBatch, deps);
    await processIngestQueueMessage(workerEnv, configuredBatch, deps);

    expect(runIngest).toHaveBeenCalledTimes(2);
    const expectedSuffix = sourceBatchRunSuffix("ingest-123", configuredBatch.batchKey);
    expect(runOptions.map((options) => options.idSuffix)).toEqual([
      expectedSuffix,
      expectedSuffix
    ]);
    expect(sentBatches).toHaveLength(4);
    expect(sentBatches[3]).toEqual(sentBatches[2]);

    const firstChild = sentBatches[2]![0]!.body;
    const duplicateChild = sentBatches[3]![0]!.body;
    await processIngestQueueMessage(workerEnv, firstChild, deps);
    await processIngestQueueMessage(workerEnv, duplicateChild, deps);

    const forecastTerminals = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome, interval }) => outcome !== undefined && interval !== undefined);
    expect(forecastTerminals.filter(({ outcome }) => outcome === "publish")).toHaveLength(2);
    expect(forecastTerminals.filter(({ outcome }) => outcome === "skip")).toEqual([
      expect.objectContaining({
        interval: "3h",
        reasonCode: "forecast_generation_already_active",
        retryable: false
      }),
      expect.objectContaining({
        interval: "1h",
        reasonCode: "forecast_generation_already_active",
        retryable: false
      })
    ]);
    info.mockRestore();
  });

  it("skips an older source job before it can overwrite a newer generation's inputs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    let latestGeneration: string | null = null;
    const runIngest: IngestQueueDependencies["runIngest"] = vi.fn(async (_env, options) => {
      const generatedAt = options.now!.toISOString();
      latestGeneration = generatedAt;
      return summary({
        ingestId: options.ingestId,
        requestedAt: options.requestedAt,
        generatedAt,
        sourceCompletedAt: new Date(Date.parse(generatedAt) + 60_000).toISOString()
      });
    });
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 2,
      forecastRowsWritten: 2,
      errors: [],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt
      })
    }));
    const deps: IngestQueueDependencies = {
      runIngest,
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async (_db, generatedAt) =>
        latestGeneration === null || Date.parse(latestGeneration) <= Date.parse(generatedAt)
      )
    };
    const newer = sourceMessage({
      kind: "scheduled-ingest",
      ingestId: "newer-ingest",
      requestedAt: "2026-08-03T01:05:00.000Z",
      forecastGeneratedAt: "2026-08-03T01:05:00.000Z"
    });
    const older = sourceMessage({
      kind: "scheduled-ingest",
      ingestId: "older-ingest",
      requestedAt: "2026-08-03T01:00:00.000Z",
      forecastGeneratedAt: "2026-08-03T01:00:00.000Z"
    });

    await processIngestQueueMessage(testEnv(sendBatch), newer, deps);
    await processIngestQueueMessage(testEnv(sendBatch), sentBatches[0]![0]!.body, deps);
    expect(runIngest).toHaveBeenCalledOnce();
    expect(sentBatches).toHaveLength(2);

    await processIngestQueueMessage(testEnv(sendBatch), older, deps);

    expect(runIngest).toHaveBeenCalledOnce();
    expect(sentBatches).toHaveLength(2);
    const newerChild = sentBatches[1]![0]!.body;
    await processIngestQueueMessage(testEnv(sendBatch), newerChild, deps);
    expect(materializeSpot).toHaveBeenCalledOnce();
    expect(materializeSpot).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      new Date("2026-08-03T01:05:00.000Z"),
      expect.objectContaining({ ingestId: "newer-ingest" })
    );
    const sourceTerminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ event }) => String(event).startsWith("source_ingest_"));
    expect(sourceTerminal).toEqual([
      expect.objectContaining({
        event: "source_ingest_dispatched",
        ingestId: "newer-ingest",
        outcome: "publish",
        reasonCode: "source_batches_dispatched"
      }),
      expect.objectContaining({
        event: "source_ingest_published",
        ingestId: "newer-ingest",
        outcome: "publish",
        reasonCode: "materialization_jobs_published"
      }),
      expect.objectContaining({
        event: "source_ingest_superseded",
        ingestId: "older-ingest",
        outcome: "supersede",
        reasonCode: "newer_source_generation_active"
      })
    ]);
    info.mockRestore();
  });

  it("skips an older logical child even when it completed after a newer generation", async () => {
    const materializeSpot = vi.fn();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as unknown as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => false)
    };

    await processIngestQueueMessage(
      testEnv(),
      buildForecastMaterializationMessages(
        summary({
          generatedAt: "2026-08-03T01:00:00.000Z",
          sourceCompletedAt: "2026-08-03T01:20:00.000Z"
        })
      )[0],
      deps
    );

    expect(materializeSpot).not.toHaveBeenCalled();
    expect(deps.sourceGenerationIsCurrent).toHaveBeenCalledWith(
      expect.anything(),
      "2026-08-03T01:00:00.000Z"
    );
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(terminal).toHaveLength(2);
    expect(terminal.map(({ interval }) => interval)).toEqual(["3h", "1h"]);
    expect(terminal.every(({ reasonCode }) => reasonCode === "newer_source_generation_active")).toBe(
      true
    );
    info.mockRestore();
  });

  it("records a lineage-check failure before the queue retries it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn();
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as unknown as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => {
        throw new Error("D1 lineage query timed out");
      })
    };
    const message = buildForecastMaterializationMessages(summary())[0]!;

    await expect(processIngestQueueMessage(testEnv(), message, deps)).rejects.toThrow(
      "D1 lineage query timed out"
    );

    expect(materializeSpot).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(2);
    const terminal = error.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(terminal.map(({ interval }) => interval)).toEqual(["3h", "1h"]);
    expect(terminal.every(({ reasonCode }) => reasonCode === "lineage_check_failed")).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain("D1 lineage query timed out");
    info.mockRestore();
    error.mockRestore();
  });

  it("keeps a failed spot job eligible for retry without leaking raw error details", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 0,
      forecastRowsWritten: 0,
      errors: ["D1 temporarily unavailable"],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt,
        outcome: "failure"
      })
    }));
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).rejects.toThrow("forecast materialization failed");
    expect(materializeSpot).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledTimes(2);
    const terminal = error.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(terminal.every(({ retryable }) => retryable === true)).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain("D1 temporarily unavailable");
    info.mockRestore();
    error.mockRestore();
  });

  it("acknowledges a newer-generation supersession without retrying", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 0,
      forecastRowsWritten: 0,
      errors: [],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt,
        outcome: "supersede",
        reasonCode: "newer_generation_active",
        retryable: false
      })
    }));
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(terminal).toHaveLength(2);
    expect(terminal.every(({ event }) => event === "forecast_materialization_superseded")).toBe(
      true
    );
    info.mockRestore();
    error.mockRestore();
  });

  it("acknowledges a same-generation retry that fills its missing interval", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => {
      const outcomes = forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt
      });
      outcomes[0] = {
        ...outcomes[0]!,
        outcome: "skip",
        reasonCode: "forecast_generation_already_active",
        retryable: false
      };
      return {
        rowsWritten: 1,
        forecastRowsWritten: 1,
        errors: [],
        forecastOutcomes: outcomes
      };
    });
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };
    const message = buildForecastMaterializationMessages(summary())[0]!;

    await expect(processIngestQueueMessage(testEnv(), message, deps)).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(
      terminal.map(({ interval, outcome, reasonCode }) => ({ interval, outcome, reasonCode }))
    ).toEqual([
      {
        interval: "3h",
        outcome: "skip",
        reasonCode: "forecast_generation_already_active"
      },
      {
        interval: "1h",
        outcome: "publish",
        reasonCode: "forecast_generation_published"
      }
    ]);
    info.mockRestore();
    error.mockRestore();
  });

  it("preserves and acknowledges mixed per-interval D1 truth", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => {
      const outcomes = forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt
      });
      outcomes[1] = {
        ...outcomes[1]!,
        outcome: "supersede",
        reasonCode: "newer_generation_active",
        retryable: false
      };
      return {
        rowsWritten: 1,
        forecastRowsWritten: 1,
        errors: [],
        forecastOutcomes: outcomes,
        historyErrors: ["history follows only a complete synchronized publication"]
      };
    });
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(terminal).toHaveLength(2);
    expect(terminal.map(({ interval, outcome }) => ({ interval, outcome }))).toEqual([
      { interval: "3h", outcome: "publish" },
      { interval: "1h", outcome: "supersede" }
    ]);
    info.mockRestore();
    error.mockRestore();
    warning.mockRestore();
  });

  it("acknowledges a deterministic materialization skip without retrying", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 0,
      forecastRowsWritten: 0,
      errors: ["no scored windows"],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt,
        outcome: "skip",
        reasonCode: "no_scored_windows",
        retryable: false
      })
    }));
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    const terminal = info.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter(({ outcome }) => outcome !== undefined);
    expect(terminal).toHaveLength(2);
    expect(terminal.every(({ event }) => event === "forecast_materialization_skipped")).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain("no scored windows");
    info.mockRestore();
    error.mockRestore();
  });

  it("replaces a malformed duplicate outcome set with exactly one failure per interval", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const duplicate = forecastOutcomes()[0]!;
    const materializeSpot = vi.fn(async () => ({
      rowsWritten: 2,
      forecastRowsWritten: 2,
      errors: [],
      forecastOutcomes: [duplicate, duplicate]
    }));
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as unknown as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).rejects.toThrow("outcome contract failed");

    const terminal = error.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(terminal).toHaveLength(2);
    expect(terminal.every(({ reasonCode }) => reasonCode === "invalid_forecast_outcome_contract"))
      .toBe(true);
    info.mockRestore();
    error.mockRestore();
  });

  it("records a thrown materialization failure before the queue retries it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async () => {
      throw new Error("D1 read timed out");
    });
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };

    await expect(
      processIngestQueueMessage(
        testEnv(),
        buildForecastMaterializationMessages(summary())[0],
        deps
      )
    ).rejects.toThrow("D1 read timed out");

    expect(error).toHaveBeenCalledTimes(2);
    const terminal = error.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(terminal.every(({ reasonCode }) => reasonCode === "materialization_threw")).toBe(true);
    expect(JSON.stringify(terminal)).not.toContain("D1 read timed out");
    info.mockRestore();
    error.mockRestore();
  });

  it("treats history errors as non-gating after spot publication", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const materializeSpot = vi.fn(async (_env, spotId, now, options) => ({
      rowsWritten: 2,
      forecastRowsWritten: 2,
      errors: [],
      forecastOutcomes: forecastOutcomes({
        ingestId: options?.ingestId,
        spotId,
        generatedAt: now.toISOString(),
        materializedAt: options?.materializedAt
      }),
      historyErrors: ["snapshot write failed"]
    }));
    const deps: IngestQueueDependencies = {
      runIngest: vi.fn() as unknown as IngestQueueDependencies["runIngest"],
      materializeSpot: materializeSpot as IngestQueueDependencies["materializeSpot"],
      sourceGenerationIsCurrent: vi.fn(async () => true)
    };
    const message = buildForecastMaterializationMessages(summary())[0]!;

    await processIngestQueueMessage(testEnv(), message, deps);

    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warning.mock.calls[0]![0]))).toEqual(
      expect.objectContaining({
        event: "forecast_history_capture_failed",
        ingestId: message.ingestId,
        spotId: message.spotId,
        reasonCode: "history_persistence_failed",
        failureCount: 1
      })
    );
    expect(String(warning.mock.calls[0]![0])).not.toContain("snapshot write failed");
    info.mockRestore();
    warning.mockRestore();
  });

  it("compares child lineage with the latest indexed logical source generation", async () => {
    const dbFor = (latestGenerationAt: string | null) => ({
      prepare: (sql: string) => {
        expect(sql).toContain("from source_runs indexed by source_runs_started_at_idx");
        return { first: async () => ({ latest_generation_at: latestGenerationAt }) };
      }
    }) as unknown as D1Database;

    await expect(
      sourceGenerationIsCurrent(dbFor("2026-08-03T01:00:00.000Z"), "2026-08-03T01:05:00.000Z")
    ).resolves.toBe(true);
    await expect(
      sourceGenerationIsCurrent(dbFor("2026-08-03T01:05:00.000Z"), "2026-08-03T01:00:00.000Z")
    ).resolves.toBe(false);
  });

  it("acknowledges and discards retired analysis-signal messages cleanly during cutover", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runIngest = vi.fn();
    const deps = dependencies(runIngest as unknown as IngestQueueDependencies["runIngest"]);

    await expect(
      processIngestQueueMessage(
        testEnv(),
        { job: "analysis-signal", schemaVersion: 1, spotId: NORCAL_SPOTS[0]!.id },
        deps
      )
    ).resolves.toBeUndefined();
    expect(runIngest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual(
      expect.objectContaining({
        event: "retired_queue_job_discarded",
        job: "analysis-signal"
      })
    );
    warn.mockRestore();
  });

  it("rejects poison queue job types instead of turning them into scheduled ingests", async () => {
    const runIngest = vi.fn();
    const deps = dependencies(runIngest as unknown as IngestQueueDependencies["runIngest"]);

    await expect(
      processIngestQueueMessage(testEnv(), { job: "unknown-job" }, deps)
    ).rejects.toThrow("unknown job type");
    expect(runIngest).not.toHaveBeenCalled();
  });

  it.each([null, "bad-message", [], {}])(
    "rejects malformed queue body %j instead of synthesizing an ingest",
    async (body) => {
      const runIngest = vi.fn();
      const deps = dependencies(runIngest as unknown as IngestQueueDependencies["runIngest"]);

      await expect(
        processIngestQueueMessage(testEnv(), body, deps)
      ).rejects.toThrow(/must be an object|legacy ingest queue message is invalid/i);
      expect(runIngest).not.toHaveBeenCalled();
    }
  );

  it("normalizes a legacy source message to one stable retry identity", async () => {
    const sentBatches: Array<Array<{ body: unknown }>> = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: unknown }>) => {
      sentBatches.push([...messages]);
    });
    const runIngest = vi.fn() as unknown as IngestQueueDependencies["runIngest"];
    const deps = dependencies(runIngest);
    const legacy = {
      kind: "scheduled-ingest",
      requestedAt: "2026-08-03T01:02:03.456Z",
      region: "norcal"
    };

    await processIngestQueueMessage(testEnv(sendBatch), legacy, deps);
    await processIngestQueueMessage(testEnv(sendBatch), legacy, deps);

    expect(runIngest).not.toHaveBeenCalled();
    expect(sentBatches).toHaveLength(2);
    expect(sentBatches[1]).toEqual(sentBatches[0]);
    expect(
      sentBatches.flatMap((batch) =>
        batch.map(({ body }) => (body as SourceBatchQueueMessage).ingestId)
      )
    ).toEqual(Array(NORCAL_SOURCE_BATCHES.length * 2).fill("legacy-20260803010203456"));
  });
});
