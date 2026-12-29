import { PRIMARY_SPOT_DAYS, type ForecastResponse, type ScoredForecastWindow, type SpotProfile } from "@surf/contracts";
import { surfaceConditionForWind, surfSizeRange } from "@surf/forecast-core";

export const FORECAST_ENGINE_VERSION = "cdip-mop-hs-v1+nws-fallback-v2+objective-score-v4-wind-limits+nws-wind-qv-v1+coops-6min-v1";
export const FORECAST_PRESENTATION_VERSION = "wave-semantics-v2+surface-condition-v2+size-band-v2";
export const FORECAST_SNAPSHOT_SCHEMA_VERSION = 1;

export type ForecastSnapshotPersistenceResult = {
  issueId: string;
  rowsWritten: number;
  errors: string[];
};

type SnapshotOptions = {
  capturedAt: string;
  issuedAt: string;
  sourceIssueFingerprint?: string;
};

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)])
    );
  }
  return null;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256StableJson(value: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(stableJson(value));
  return bytesToHex(await crypto.subtle.digest("SHA-256", encoded));
}

export function snapshotSurfaceCondition(
  spot: SpotProfile,
  window: Pick<ScoredForecastWindow, "windSpeedKt" | "windDirectionDeg">
): "clean" | "fair" | "choppy" | "unknown" {
  return surfaceConditionForWind(spot, window);
}

export const snapshotHeightLabel = surfSizeRange;

function iso(label: string, value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${label} must be an ISO-8601 timestamp`);
  return date.toISOString();
}

function issueIdentityWindow(spot: SpotProfile, window: ScoredForecastWindow): unknown {
  const { sourceRunIds: _sourceRunIds, sourceFreshness, ...facts } = window;
  return {
    ...facts,
    sourceFreshness: sourceFreshness?.map(({ sourceRunId: _sourceRunId, ...freshness }) => freshness),
    displayedHeightLabel: snapshotHeightLabel(window.waveHeightFt),
    surfaceCondition: snapshotSurfaceCondition(spot, window)
  };
}

/**
 * Hashes the public facts that were actually assembled for a forecast while
 * excluding operational run identities and the publication clock. The same
 * facts therefore retain the same content fingerprint across Queue retries.
 */
export async function forecastSourceIssueFingerprint(response: ForecastResponse): Promise<string> {
  return sha256StableJson({
    spotId: response.spot.id,
    interval: response.interval ?? null,
    sourceNote: response.sourceNote,
    windows: response.windows.map((window) => issueIdentityWindow(response.spot, window)),
    observation: response.observation ?? null,
    observations: response.observations ?? [],
    tideEvents: (response.tideEvents ?? []).map(({ sourceRunId: _sourceRunId, ...event }) => event),
    ...response.localTideEvents?.length ? {
      localTideEvents: response.localTideEvents.map(({ sourceRunId: _sourceRunId, ...event }) => event)
    } : {},
    hazards: (response.hazards ?? []).map(({ sourceRunId: _sourceRunId, ...hazard }) => hazard),
    sunPhases: response.sunPhases ?? [],
    issueDelta: response.issueDelta ?? null
  });
}

function isDaylightWindow(spot: SpotProfile, forecastAt: string): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    hourCycle: "h23",
    timeZone: spot.timezone
  }).formatToParts(new Date(forecastAt));
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return Number.isInteger(hour) && hour >= 6 && hour < 18;
}

function changedRows(result: D1Result | undefined): number {
  const changes = result?.meta?.changes;
  return typeof changes === "number" ? changes : 1;
}

async function execute(
  db: D1Database,
  statements: D1PreparedStatement[],
  label: string
): Promise<{ rowsWritten: number; errors: string[] }> {
  let rowsWritten = 0;
  const errors: string[] = [];
  const chunkSize = 50;

  for (let start = 0; start < statements.length; start += chunkSize) {
    const chunk = statements.slice(start, start + chunkSize);
    try {
      if (typeof db.batch === "function") {
        const results = await db.batch(chunk);
        rowsWritten += results.reduce((sum, result) => sum + changedRows(result), 0);
      } else {
        for (const statement of chunk) {
          rowsWritten += changedRows(await statement.run());
        }
      }
    } catch (error) {
      errors.push(
        `${label} batch starting at ${start}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { rowsWritten, errors };
}

export async function persistForecastSnapshots(
  db: D1Database,
  response: ForecastResponse,
  options: SnapshotOptions
): Promise<ForecastSnapshotPersistenceResult> {
  if (typeof db.prepare !== "function") {
    return { issueId: "", rowsWritten: 0, errors: ["D1 binding does not expose forecast_snapshots."] };
  }

  const capturedAt = iso("capturedAt", options.capturedAt);
  const issuedAt = iso("issuedAt", options.issuedAt);
  const spotConfigJson = stableJson(response.spot);
  const spotConfigHash = await sha256StableJson(response.spot);
  // Preserve the existing archive budget. The three-hour series has four
  // daylight slots per date (06, 09, 12, 15), including across DST. The two
  // tentative dates are available live without adding 40% to 400 days of history.
  const historyWindows = response.windows
    .filter((window) => isDaylightWindow(response.spot, window.forecastAt))
    .slice(0, PRIMARY_SPOT_DAYS * 4);
  const sourceIssueFingerprint =
    options.sourceIssueFingerprint ?? (await forecastSourceIssueFingerprint(response));
  // Keep the originating publication fingerprint for provenance. Deduplicate
  // on the archived facts so a change only to days six or seven cannot create
  // a second copy of an otherwise identical five-day issue.
  const issueContextJson = stableJson({
    observation: response.observation ?? null,
    caveats: [...new Set(historyWindows.flatMap((window) => window.caveats))].sort()
  });
  const issueId = `sha256:${await sha256StableJson({
    spotId: response.spot.id,
    spotConfigHash,
    sourceNote: response.sourceNote,
    issueContextJson,
    forecastEngineVersion: FORECAST_ENGINE_VERSION,
    presentationVersion: FORECAST_PRESENTATION_VERSION,
    windows: historyWindows.map((window) => issueIdentityWindow(response.spot, window))
  })}`;

  const configStatement = db.prepare(
    `insert into forecast_configs (spot_id, config_hash, config_json, created_at)
     values (?, ?, ?, ?)
     on conflict(spot_id, config_hash) do nothing`
  ).bind(response.spot.id, spotConfigHash, spotConfigJson, capturedAt);
  const issueStatement = db.prepare(
    `insert into forecast_issues (
      spot_id, issue_id, captured_at, issued_at, source_issue_fingerprint,
      spot_config_hash, source_note, issue_context_json, expected_window_count,
      forecast_engine_version, presentation_version, snapshot_schema_version,
      created_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(spot_id, issue_id) do nothing`
  ).bind(
    response.spot.id,
    issueId,
    capturedAt,
    issuedAt,
    sourceIssueFingerprint,
    spotConfigHash,
    response.sourceNote,
    issueContextJson,
    historyWindows.length,
    FORECAST_ENGINE_VERSION,
    FORECAST_PRESENTATION_VERSION,
    FORECAST_SNAPSHOT_SCHEMA_VERSION,
    capturedAt
  );

  const insertSnapshots = `insert into forecast_snapshots (
      spot_id, issue_id, captured_at, issued_at, valid_at, lead_hours,
      rating_status, quality_label, surface_condition, displayed_height_ft,
      displayed_height_label, score, confidence, wave_score, wind_score,
      tide_score, source_score, peak_period_s, primary_direction_deg, tide_ft,
      tide_trend, wind_speed_kt, wind_direction_deg, source_updated_at,
      source_run_ids_json, source_versions_json, source_issue_fingerprint,
      raw_facts_json, spot_config_json, spot_config_hash,
      forecast_engine_version, presentation_version, snapshot_schema_version,
      created_at
    ) values`;

  const rows = historyWindows.map((window) => {
    const validAt = iso("forecastAt", window.forecastAt);
    const surfaceCondition = snapshotSurfaceCondition(response.spot, window);
    const displayedHeightLabel = snapshotHeightLabel(window.waveHeightFt);
    const sourceRunIds = [...new Set(window.sourceRunIds)].sort();
    const sourceVersions = window.waveProvenance
      ? [
          {
            sourceId: window.waveProvenance.sourceId,
            sourceUpdatedAt: window.waveProvenance.sourceUpdatedAt,
            modelCycleAt: window.waveProvenance.modelCycleAt ?? null,
            seriesStartAt: window.waveProvenance.seriesStartAt,
            sourceIssuedAt: window.waveProvenance.sourceIssuedAt,
            transformVersion: window.waveProvenance.transformVersion ?? null,
            derivation: window.waveProvenance.derivation
          }
        ]
      : [];
    const rawFactsJson = stableJson(issueIdentityWindow(response.spot, window));

    return [
      response.spot.id,
      issueId,
      capturedAt,
      issuedAt,
      validAt,
      (new Date(validAt).getTime() - new Date(issuedAt).getTime()) / (60 * 60 * 1000),
      window.ratingStatus,
      window.qualityLabel,
      surfaceCondition,
      window.waveHeightFt,
      displayedHeightLabel,
      window.score,
      window.confidence,
      window.waveScore,
      window.windScore,
      window.tideScore,
      window.sourceScore,
      window.peakPeriodSec,
      window.primaryDirectionDeg,
      window.tideFt,
      window.tideTrend ?? null,
      window.windSpeedKt,
      window.windDirectionDeg,
      window.waveProvenance?.sourceUpdatedAt ?? null,
      stableJson(sourceRunIds),
      stableJson(sourceVersions),
      sourceIssueFingerprint,
      rawFactsJson,
      stableJson({ configHash: spotConfigHash }),
      spotConfigHash,
      FORECAST_ENGINE_VERSION,
      FORECAST_PRESENTATION_VERSION,
      FORECAST_SNAPSHOT_SCHEMA_VERSION,
      capturedAt
    ];
  });

  // Two 34-column rows fit D1's 100 parameter limit. This keeps history capture
  // plus seven dates of publication reads/writes under 50 statements,
  // without splitting the atomic issue batch or rounding numeric facts.
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const pair = rows.slice(i, i + 2);
    const values = pair.map((row) => `(${row.map(() => "?").join(", ")})`).join(", ");
    statements.push(db.prepare(
      `${insertSnapshots} ${values} on conflict(spot_id, issue_id, valid_at) do nothing`
    ).bind(...pair.flat()));
  }

  if (typeof db.batch === "function") {
    try {
      const results = await db.batch([configStatement, issueStatement, ...statements]);
      return {
        issueId,
        rowsWritten: results
          .slice(2)
          .reduce((sum, result) => sum + changedRows(result), 0),
        errors: []
      };
    } catch (error) {
      return {
        issueId,
        rowsWritten: 0,
        errors: [
          `atomic forecast issue batch failed: ${error instanceof Error ? error.message : String(error)}`
        ]
      };
    }
  }

  const metadataResult = await execute(
    db,
    [configStatement, issueStatement],
    "forecast issue metadata"
  );
  if (metadataResult.errors.length > 0) {
    return { issueId, rowsWritten: 0, errors: metadataResult.errors };
  }
  const result = await execute(db, statements, "forecast snapshots");
  return { issueId, ...result };
}
