import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEDULED_INGEST_CRON } from "./ingest-schedule.mjs";

const OVERRIDE_ADDRESSABLE_WORKER_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const TRACKED_CANONICAL_CONFIG_PATH = fileURLToPath(
  new URL("../../apps/web/wrangler.jsonc", import.meta.url)
);
export const SUPPORTED_WORKER_CPU_LIMIT_MS = 2_000;

function exactlyOne(collection, binding, kind, failures) {
  const matches = (collection ?? []).filter((entry) => entry.binding === binding);
  if (matches.length !== 1) failures.push(`Expected exactly one ${kind} binding named ${binding}.`);
  return matches[0] ?? {};
}

export function wranglerStructureFailures(config, configPath) {
  const failures = [];
  const configDirectory = dirname(configPath);
  const name = config?.name;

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
  const narrativeQueue = `${name}-narrative`;
  const narrativeFallbackQueue = `${name}-narrative-fallback`;
  const ingestProducers = producers.filter((producer) => producer.binding === "INGEST_QUEUE");
  const narrativeProducers = producers.filter(
    (producer) => producer.binding === "NARRATIVE_QUEUE"
  );
  const narrativeFallbackProducers = producers.filter(
    (producer) => producer.binding === "NARRATIVE_FALLBACK_QUEUE"
  );
  if (
    producers.length !== 3 ||
    ingestProducers.length !== 1 ||
    ingestProducers[0]?.queue !== ingestQueue
  ) {
    failures.push(`INGEST_QUEUE must produce to ${ingestQueue}.`);
  }
  if (narrativeProducers.length !== 1 || narrativeProducers[0]?.queue !== narrativeQueue) {
    failures.push(`NARRATIVE_QUEUE must produce to ${narrativeQueue}.`);
  }
  if (
    narrativeFallbackProducers.length !== 1 ||
    narrativeFallbackProducers[0]?.queue !== narrativeFallbackQueue
  ) {
    failures.push(
      `NARRATIVE_FALLBACK_QUEUE must produce to ${narrativeFallbackQueue}.`
    );
  }
  const ingestConsumers = consumers.filter((consumer) => consumer.queue === ingestQueue);
  const fallbackConsumers = consumers.filter(
    (consumer) => consumer.queue === narrativeFallbackQueue
  );
  if (
    consumers.length !== 2 ||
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
    fallbackConsumers.length !== 1 ||
    fallbackConsumers[0]?.max_batch_size !== 1 ||
    fallbackConsumers[0]?.max_concurrency !== 1 ||
    fallbackConsumers[0]?.max_retries !== 0 ||
    fallbackConsumers[0]?.dead_letter_queue !== undefined
  ) {
    failures.push(
      "Narrative fallback consumption must be serialized with max_retries=0 and no DLQ; D1 owns paid-call idempotency."
    );
  }
  if (consumers.some((consumer) => consumer.queue === narrativeQueue)) {
    failures.push("The narrative queue must use an out-of-band HTTP pull consumer, not a Worker consumer.");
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
  const briefBindings = config?.durable_objects?.bindings ?? [];
  const briefBinding = briefBindings.filter(
    (entry) => entry.name === "FORECAST_BRIEF_AGENT"
  );
  if (
    briefBindings.length !== 1 ||
    briefBinding.length !== 1 ||
    briefBinding[0]?.class_name !== "ForecastBriefAgent"
  ) {
    failures.push(
      "FORECAST_BRIEF_AGENT must bind exactly once to ForecastBriefAgent."
    );
  }
  if (
    briefBinding.length === 1 &&
    Object.keys(briefBinding[0]).sort().join(",") !== "class_name,name"
  ) {
    failures.push(
      "FORECAST_BRIEF_AGENT must be a local binding with exactly name and class_name; script_name and environment are not allowed."
    );
  }
  const briefExport = config?.exports?.ForecastBriefAgent;
  if (
    briefExport?.type !== "durable-object" ||
    briefExport?.storage !== "sqlite"
  ) {
    failures.push(
      "ForecastBriefAgent must be declared as a live SQLite durable-object export."
    );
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
  const isTrackedCanonicalConfig =
    resolve(configPath) === TRACKED_CANONICAL_CONFIG_PATH;
  const briefEnabled = config?.vars?.FORECAST_BRIEF_ENABLED;
  if (briefEnabled !== "false") {
    failures.push(
      "FORECAST_BRIEF_ENABLED must remain false; ForecastBriefAgent is dormant rollback compatibility, not the active Analysis path."
    );
  }
  if (config?.vars?.GEMINI_API_KEY !== undefined) {
    failures.push("GEMINI_API_KEY must be a Wrangler secret, never a tracked Worker var.");
  }
  const narrativeEnabled = config?.vars?.NARRATIVE_ENABLED;
  if (isTrackedCanonicalConfig && narrativeEnabled !== "false") {
    failures.push("The tracked config must keep NARRATIVE_ENABLED=false; activation belongs in the ignored instance overlay.");
  } else if (
    !isTrackedCanonicalConfig &&
    narrativeEnabled !== "false" &&
    narrativeEnabled !== "true"
  ) {
    failures.push("NARRATIVE_ENABLED must be either 'true' or 'false'.");
  }
  if (config?.vars?.NARRATIVE_RESULT_TOKEN !== undefined) {
    failures.push("NARRATIVE_RESULT_TOKEN must be a Wrangler secret, never a tracked Worker var.");
  }
  const fallbackDefaults = {
    NARRATIVE_FALLBACK_MODEL: "gemini-3.6-flash",
    NARRATIVE_FALLBACK_DELAY_SECONDS: "600",
    NARRATIVE_FALLBACK_DAILY_CAP: "4",
    NARRATIVE_FALLBACK_ROLLING_31_DAY_CAP: "100"
  };
  if (isTrackedCanonicalConfig) {
    for (const [key, value] of Object.entries(fallbackDefaults)) {
      if (config?.vars?.[key] !== value) {
        failures.push(`${key} must remain ${value} in the tracked canonical config.`);
      }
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
