import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parse, printParseErrorCode } from "jsonc-parser";
import {
  assertReleaseFingerprintSet,
  fingerprintCanonicalReleaseValue,
  fingerprintReleaseFiles
} from "./release-impact.mjs";
import { clientBuildDigest } from "./build-identity.mjs";
import { readVerifiedFileSnapshot } from "./verified-file-snapshot.mjs";

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_RELEASE_DIGEST_BYTES = 256 * 1024 * 1024;
const RELEASE_IDENTITY_VARS = new Set([
  "SURF_SOURCE_REVISION",
  "SURF_WORKER_RUNTIME_DIGEST",
  "SURF_CLIENT_BUILD_DIGEST"
]);
const INSTALLED_DEPENDENCY_PATH = /(?:^|\/)node_modules(?:\/|$)/;

const MATERIALIZATION_INPUTS = Object.freeze([
  // Materialization is dispatched by the Worker entrypoint and crosses time,
  // adapter, forecast, and ingest modules. Hash the complete production
  // Worker source surface so a newly added relative dependency cannot silently
  // escape the generation proof.
  "apps/web/worker",
  "packages/forecast-core/src",
  "services/extractor/pyproject.toml",
  "services/extractor/src",
  "services/extractor/uv.lock"
]);

const NON_PRODUCTION_MATERIALIZATION_PATH =
  /(?:^|\/)(?:test|tests|__tests__|__pycache__|\.pytest_cache|\.venv)(?:\/|$)|\.(?:pyc|pyo)$|\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:quality-fixtures|test-helpers)\.[^/]+$/;

const SHARED_WORKSPACE_INPUTS = Object.freeze([
  "package.json",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "packages/contracts"
]);

const RELEASE_TOOLING_INPUTS = Object.freeze([
  "scripts",
  "apps/web/package.json",
  "apps/web/vite.config.ts"
]);

function repoRelative(root, path) {
  return relative(root, path).split(sep).join("/");
}

function walk(root, candidate, entries, includeFile = () => true) {
  const name = repoRelative(root, candidate);
  if (INSTALLED_DEPENDENCY_PATH.test(name)) return;
  const metadata = lstatSync(candidate);
  if (metadata.isSymbolicLink()) {
    throw new Error(`Release fingerprint input must not be a symlink: ${name}`);
  }
  if (metadata.isFile()) {
    if (includeFile(name)) {
      entries.push({ path: name, contents: readFileSync(candidate) });
    }
    return;
  }
  if (!metadata.isDirectory()) {
    throw new Error(`Release fingerprint input must be a file or directory: ${name}`);
  }
  for (const child of readdirSync(candidate).sort()) {
    walk(root, resolve(candidate, child), entries, includeFile);
  }
}

function fingerprintSelectedReleasePaths(root, inputs, includeFile) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("Release fingerprint paths must be a nonempty array");
  }
  const entries = [];
  for (const input of inputs) {
    if (
      typeof input !== "string" ||
      input.startsWith("/") ||
      input.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error(`Release fingerprint path is unsafe: ${String(input)}`);
    }
    const candidate = resolve(root, input);
    const relation = relative(root, candidate);
    if (
      relation === "" ||
      relation === ".." ||
      relation.startsWith(`..${sep}`)
    ) {
      throw new Error(`Release fingerprint path escapes the release: ${input}`);
    }
    walk(root, candidate, entries, includeFile);
  }
  if (entries.length === 0) {
    throw new Error("Release fingerprint paths did not select any files");
  }
  return fingerprintReleaseFiles(entries);
}

export function fingerprintReleasePaths(root, inputs) {
  return fingerprintSelectedReleasePaths(root, inputs, () => true);
}

function fingerprintMaterializationPaths(root) {
  return fingerprintSelectedReleasePaths(
    root,
    MATERIALIZATION_INPUTS,
    (path) => !NON_PRODUCTION_MATERIALIZATION_PATH.test(path)
  );
}

function parseJsonc(contents, label) {
  const errors = [];
  const value = parse(contents, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !value || typeof value !== "object" || Array.isArray(value)) {
    const details = errors
      .map((error) => `${printParseErrorCode(error.error)} at ${error.offset}`)
      .join(", ");
    throw new Error(`${label} is not valid JSONC${details ? `: ${details}` : ""}`);
  }
  return value;
}

export function logicalWranglerConfig(configPath) {
  const snapshot = readVerifiedFileSnapshot(configPath, {
    label: "Logical Wrangler config",
    maximumBytes: MAX_CONFIG_BYTES
  });
  const config = structuredClone(
    parseJsonc(snapshot.contents.toString("utf8"), "Logical Wrangler config")
  );
  if (config.vars && typeof config.vars === "object" && !Array.isArray(config.vars)) {
    for (const key of RELEASE_IDENTITY_VARS) delete config.vars[key];
  }
  return config;
}

function nonTopologyWranglerConfig(config) {
  const value = structuredClone(config);
  delete value.queues;
  delete value.triggers;
  delete value.workers_dev;
  delete value.preview_urls;
  return value;
}

export function queueTopologyFingerprint(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Queue-topology fingerprint requires a Wrangler config object");
  }
  return fingerprintCanonicalReleaseValue({
    name: config.name ?? null,
    producers: config.queues?.producers ?? [],
    consumers: config.queues?.consumers ?? []
  });
}

export function computeReleaseFingerprints({
  releaseRoot,
  workerBundlePath,
  wranglerSourcePath,
  clientBuildEnvironment = {}
}) {
  const config = logicalWranglerConfig(wranglerSourcePath);
  const triggerTopology = {
    name: config.name ?? null,
    triggers: config.triggers ?? {},
    workers_dev: config.workers_dev ?? null,
    preview_urls: config.preview_urls ?? null
  };
  return assertReleaseFingerprintSet({
    workerAssets: clientBuildDigest(releaseRoot, clientBuildEnvironment),
    workerRuntime: sha256File(workerBundlePath),
    materialization: fingerprintMaterializationPaths(releaseRoot),
    migrations: fingerprintReleasePaths(releaseRoot, ["packages/db/migrations"]),
    seed: fingerprintReleasePaths(releaseRoot, ["packages/db/seeds"]),
    queueTopology: queueTopologyFingerprint(config),
    triggerTopology: fingerprintCanonicalReleaseValue(triggerTopology),
    logicalConfig: fingerprintCanonicalReleaseValue(
      nonTopologyWranglerConfig(config)
    ),
    dependencyLock: fingerprintReleasePaths(releaseRoot, ["pnpm-lock.yaml"]),
    sharedWorkspace: fingerprintReleasePaths(releaseRoot, SHARED_WORKSPACE_INPUTS),
    releaseTooling: fingerprintReleasePaths(releaseRoot, RELEASE_TOOLING_INPUTS)
  });
}

export function sha256File(path) {
  const snapshot = readVerifiedFileSnapshot(path, {
    label: "Release digest input",
    maximumBytes: MAX_RELEASE_DIGEST_BYTES
  });
  return createHash("sha256").update(snapshot.contents).digest("hex");
}
