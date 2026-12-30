import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEDULED_INGEST_CRON } from "./ingest-schedule.mjs";

const OVERRIDE_ADDRESSABLE_WORKER_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const TRACKED_CANONICAL_CONFIG_PATH = fileURLToPath(
  new URL("../../apps/web/wrangler.jsonc", import.meta.url)
);
export const SUPPORTED_WORKER_CPU_LIMIT_MS = 2_000;

const RETIRED_ANALYSIS_VARS = Object.freeze([
  "FORECAST_BRIEF_ENABLED",
  "GEMINI_API_KEY",
  "NARRATIVE_ENABLED",
  "NARRATIVE_RESULT_TOKEN",
  "NARRATIVE_FALLBACK_MODEL",
  "NARRATIVE_FALLBACK_DELAY_SECONDS",
  "NARRATIVE_FALLBACK_DAILY_CAP",
  "NARRATIVE_FALLBACK_ROLLING_31_DAY_CAP"
]);

function exactlyOne(collection, binding, kind, failures) {
  const matches = (collection ?? []).filter((entry) => entry.binding === binding);
  if (matches.length !== 1) failures.push(`Expected exactly one ${kind} binding named ${binding}.`);
  return matches[0] ?? {};
}

export function wranglerStructureFailures(config, configPath) {
  const failures = [];
  const configDirectory = dirname(configPath);
  const name = config?.name;
  const isTrackedCanonicalConfig =
    resolve(configPath) === TRACKED_CANONICAL_CONFIG_PATH;

  if (typeof name !== "string" || name.length === 0) {
    failures.push("Worker name is required.");
  } else if (!OVERRIDE_ADDRESSABLE_WORKER_NAME_PATTERN.test(name)) {
    failures.push(
      "Worker name must start with a lowercase letter and contain only lowercase letters, digits, and hyphens so exact version overrides remain addressable."
    );
  }
  if (typeof config?.main !== "string" || !existsSync(resolve(configDirectory, config.main))) {
    failures.push("Worker main entry must resolve to an existing file.");
  }
  if (typeof config?.$schema !== "string" || !existsSync(resolve(configDirectory, config.$schema))) {
    failures.push("Wrangler schema must resolve to an existing file.");
  }
  if (config?.limits?.cpu_ms !== SUPPORTED_WORKER_CPU_LIMIT_MS) {
    failures.push(
      `Worker CPU limit must be exactly ${SUPPORTED_WORKER_CPU_LIMIT_MS} ms; the supported deployment requires the Standard usage model.`
    );
  }

  const db = exactlyOne(config?.d1_databases, "DB", "D1", failures);
  if (db.database_name !== name) {
    failures.push("D1 database_name must match the Worker name.");
  }
  if (
    typeof db.migrations_dir !== "string" ||
    !existsSync(resolve(configDirectory, db.migrations_dir))
  ) {
    failures.push("DB migrations_dir must resolve to an existing directory.");
  }

  const rawArtifacts = exactlyOne(config?.r2_buckets, "RAW_ARTIFACTS", "R2", failures);
  if (
    rawArtifacts.bucket_name !== undefined &&
    rawArtifacts.bucket_name !== `${name}-raw-artifacts`
  ) {
    failures.push(`Manual RAW_ARTIFACTS bucket_name must be ${name}-raw-artifacts.`);
  }

  const producers = config?.queues?.producers ?? [];
  const consumers = config?.queues?.consumers ?? [];
  const ingestQueue = `${name}-ingest`;
  const deadLetterQueue = `${name}-ingest-dlq`;
  const ingestProducers = producers.filter((producer) => producer.binding === "INGEST_QUEUE");
  if (
    producers.length !== 1 ||
    ingestProducers.length !== 1 ||
    ingestProducers[0]?.queue !== ingestQueue
  ) {
    failures.push(`INGEST_QUEUE must be the sole queue producer targeting ${ingestQueue}.`);
  }
  const ingestConsumers = consumers.filter((consumer) => consumer.queue === ingestQueue);
  if (
    consumers.length !== 1 ||
    ingestConsumers.length !== 1 ||
    ingestConsumers[0]?.dead_letter_queue !== deadLetterQueue
  ) {
    failures.push(`Queue consumer must read ${ingestQueue} and dead-letter to ${deadLetterQueue}.`);
  }
  if (
    ingestConsumers[0]?.max_batch_size !== 1 ||
    ingestConsumers[0]?.max_concurrency !== 1
  ) {
    failures.push("Ingest queue consumption must be serialized one message at a time.");
  }
  if (
    !Array.isArray(config?.triggers?.crons) ||
    config.triggers.crons.length !== 1 ||
    config.triggers.crons[0] !== SCHEDULED_INGEST_CRON
  ) {
    failures.push(
      `Scheduled ingest must use exactly ${SCHEDULED_INGEST_CRON} so deploy cron-safety remains valid.`
    );
  }

  if (config?.assets?.binding !== "ASSETS") failures.push("Static assets binding must be ASSETS.");
  if (
    config?.assets?.not_found_handling !== "404-page" &&
    config?.assets?.not_found_handling !== "single-page-application"
  ) {
    failures.push(
      "Static assets must configure not_found_handling (404-page or single-page-application) so unknown paths do not invoke the Worker."
    );
  }
  const versionMetadata = config?.version_metadata;
  if (
    versionMetadata?.binding !== "CF_VERSION_METADATA" ||
    Object.keys(versionMetadata ?? {}).length !== 1
  ) {
    failures.push("Worker version metadata must bind exactly as CF_VERSION_METADATA.");
  }
  if ((config?.durable_objects?.bindings?.length ?? 0) > 0) {
    failures.push("Durable Object bindings are retired and must not be configured.");
  }
  const exportsEntries = Object.entries(config?.exports ?? {});
  if (isTrackedCanonicalConfig && exportsEntries.length > 0) {
    failures.push("The tracked Wrangler config must not declare Durable Object exports.");
  } else if (!isTrackedCanonicalConfig && exportsEntries.length > 0) {
    // Allow the one-time declarative deletion tombstone in an established
    // operator overlay when retiring ForecastBriefAgent from Cloudflare.
    const isSingleRetiredBriefTombstone =
      exportsEntries.length === 1 &&
      exportsEntries[0][0] === "ForecastBriefAgent" &&
      exportsEntries[0][1]?.type === "durable-object" &&
      exportsEntries[0][1]?.state === "deleted" &&
      Object.keys(exportsEntries[0][1] ?? {}).sort().join(",") === "state,type";
    if (!isSingleRetiredBriefTombstone) {
      failures.push(
        "Only a one-time ForecastBriefAgent durable-object deletion tombstone (state: deleted) may be declared in exports."
      );
    }
  }
  if (config?.vars?.SURF_REGION !== "norcal") {
    failures.push("SURF_REGION must remain norcal until another runtime catalog is implemented.");
  }
  if (
    typeof config?.vars?.SURF_USER_AGENT !== "string" ||
    config.vars.SURF_USER_AGENT.trim().length < 10
  ) {
    failures.push("SURF_USER_AGENT must identify the instance with an operator contact.");
  }
  for (const key of RETIRED_ANALYSIS_VARS) {
    if (config?.vars?.[key] !== undefined) {
      failures.push(`${key} belongs to the retired Analysis feature and must be removed.`);
    }
  }
  if (config?.observability?.enabled !== true) {
    failures.push("Worker observability must be enabled at the top level.");
  }
  const validSampleRate = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1;
  const logs = config?.observability?.logs;
  const logsHasDestinations = (logs?.destinations?.length ?? 0) > 0;
  if (
    logs?.enabled !== true ||
    !validSampleRate(logs?.head_sampling_rate) ||
    (isTrackedCanonicalConfig && logs?.head_sampling_rate !== 1) ||
    typeof logs?.invocation_logs !== "boolean" ||
    (isTrackedCanonicalConfig && logs?.invocation_logs !== true) ||
    typeof logs?.persist !== "boolean" ||
    (!logs?.persist && !logsHasDestinations)
  ) {
    failures.push(
      "Worker observability logs must be enabled with a valid sampling rate and either persist locally or export to a destination."
    );
  }
  const traces = config?.observability?.traces;
  const tracesHasDestinations = (traces?.destinations?.length ?? 0) > 0;
  if (
    traces?.enabled !== true ||
    !validSampleRate(traces?.head_sampling_rate) ||
    (isTrackedCanonicalConfig && traces?.head_sampling_rate !== 1) ||
    typeof traces?.persist !== "boolean" ||
    (!traces?.persist && !tracesHasDestinations)
  ) {
    failures.push(
      "Worker automatic traces must be enabled with a valid sampling rate and either persist locally or export to a destination."
    );
  }
  if (
    isTrackedCanonicalConfig &&
    ((logs?.destinations?.length ?? 0) > 0 || (traces?.destinations?.length ?? 0) > 0)
  ) {
    failures.push(
      "The tracked Wrangler config must remain destination-neutral; account-scoped telemetry destination names belong only in the ignored instance overlay."
    );
  }
  if (config?.cache?.enabled !== true || config?.cache?.cross_version_cache !== false) {
    failures.push("Worker response caching must be enabled with version-scoped cache keys.");
  }

  return failures;
}

export function wranglerEnvironmentFailures(config, environment = process.env) {
  const failures = [];
  const configuredName = config?.name;
  const ciOverrideName = environment.WRANGLER_CI_OVERRIDE_NAME?.trim();
  if (ciOverrideName && ciOverrideName !== configuredName) {
    failures.push(
      `WRANGLER_CI_OVERRIDE_NAME (${ciOverrideName}) must match the active config Worker name (${configuredName}) so exact version overrides target the deployed Worker.`
    );
  }
  if (environment.CLOUDFLARE_ENV?.trim()) {
    failures.push(
      "CLOUDFLARE_ENV must be unset; the supported deploy path selects instances with SURF_WRANGLER_CONFIG and rejects ambient Wrangler environment suffixes."
    );
  }
  return failures;
}
