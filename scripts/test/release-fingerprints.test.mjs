import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  computeReleaseFingerprints,
  fingerprintReleasePaths,
  logicalWranglerConfig,
  queueTopologyFingerprint,
  sha256File
} from "../lib/release-fingerprints.mjs";

const repository = new URL("../..", import.meta.url).pathname;

test("logical Wrangler fingerprint omits per-release identity only", () => {
  const config = logicalWranglerConfig(join(repository, "apps/web/wrangler.jsonc"));
  assert.equal("SURF_SOURCE_REVISION" in config.vars, false);
  assert.equal("SURF_WORKER_RUNTIME_DIGEST" in config.vars, false);
  assert.equal("SURF_CLIENT_BUILD_DIGEST" in config.vars, false);
  assert.equal(typeof config.name, "string");
});

test("Queue-topology fingerprints authenticate the exact configured Queue set", () => {
  const config = logicalWranglerConfig(join(repository, "apps/web/wrangler.jsonc"));
  const expected = queueTopologyFingerprint(config);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.notEqual(
    queueTopologyFingerprint({
      ...config,
      queues: {
        ...config.queues,
        producers: []
      }
    }),
    expected
  );
});

test("file fingerprints are order-independent and reject traversal", () => {
  const root = mkdtempSync(join(tmpdir(), "surf-fingerprints-"));
  try {
    writeFileSync(join(root, "a"), "a");
    writeFileSync(join(root, "b"), "b");
    assert.equal(
      fingerprintReleasePaths(root, ["a", "b"]),
      fingerprintReleasePaths(root, ["b", "a"])
    );
    assert.throws(() => fingerprintReleasePaths(root, ["../a"]), /unsafe/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source fingerprints ignore installed dependency links but reject source links", () => {
  const root = mkdtempSync(join(tmpdir(), "surf-fingerprint-links-"));
  try {
    const packageRoot = join(root, "packages/contracts");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "index.ts"), "export const value = 1;\n");
    const expected = fingerprintReleasePaths(root, ["packages/contracts"]);

    mkdirSync(join(packageRoot, "node_modules"));
    symlinkSync(root, join(packageRoot, "node_modules/typescript"));
    assert.equal(
      fingerprintReleasePaths(root, ["packages/contracts"]),
      expected
    );

    symlinkSync(join(packageRoot, "index.ts"), join(packageRoot, "alias.ts"));
    assert.throws(
      () => fingerprintReleasePaths(root, ["packages/contracts"]),
      /must not be a symlink/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("config and digest snapshots reject symlink and oversized inputs", () => {
  const root = mkdtempSync(join(tmpdir(), "surf-config-snapshot-"));
  try {
    const configPath = join(root, "wrangler.jsonc");
    const digestPath = join(root, "artifact.js");
    writeFileSync(configPath, "{}\n");
    writeFileSync(digestPath, "artifact\n");
    const configAlias = join(root, "wrangler-alias.jsonc");
    const digestAlias = join(root, "artifact-alias.js");
    symlinkSync(configPath, configAlias);
    symlinkSync(digestPath, digestAlias);
    assert.throws(() => logicalWranglerConfig(configAlias), /non-symlink/);
    assert.throws(() => sha256File(digestAlias), /non-symlink/);

    writeFileSync(configPath, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    assert.throws(() => logicalWranglerConfig(configPath), /bounded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("computes the complete exact fingerprint schema", () => {
  const root = mkdtempSync(join(tmpdir(), "surf-complete-fingerprints-"));
  try {
    for (const input of [
      "apps/web/worker",
      "packages/forecast-core/src",
      "services/extractor/src",
      "packages/db/migrations",
      "packages/db/seeds",
      "packages/contracts",
      "scripts"
    ]) {
      mkdirSync(join(root, input), { recursive: true });
      writeFileSync(join(root, input, "input.txt"), input);
    }
    for (const file of [
      "apps/web/worker/forecast-history.ts",
      "apps/web/worker/forecast-read-model.ts",
      "apps/web/worker/forecast-readiness.ts",
      "apps/web/worker/forecast.ts",
      "apps/web/worker/index.ts",
      "apps/web/package.json",
      "apps/web/vite.config.ts",
      "services/extractor/pyproject.toml",
      "services/extractor/uv.lock",
      "package.json",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      "pnpm-lock.yaml"
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), file);
    }
    mkdirSync(join(root, "apps/web/src"), { recursive: true });
    mkdirSync(join(root, "apps/web/public"), { recursive: true });
    writeFileSync(join(root, "apps/web/index.html"), "index");
    writeFileSync(join(root, "apps/web/src/App.tsx"), "app");
    writeFileSync(join(root, "apps/web/public/icon.svg"), "icon");
    const wranglerPath = join(root, "wrangler.jsonc");
    cpSync(join(repository, "apps/web/wrangler.jsonc"), wranglerPath);
    const workerBundlePath = join(root, "worker.js");
    writeFileSync(workerBundlePath, "worker");
    const fingerprints = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.equal(Object.keys(fingerprints).length, 11);
    assert.ok(Object.values(fingerprints).every((value) => /^[0-9a-f]{64}$/.test(value)));

    writeFileSync(join(root, "apps/web/worker/index.ts"), "changed dispatch");
    const dispatchChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.notEqual(dispatchChanged.materialization, fingerprints.materialization);

    writeFileSync(join(root, "apps/web/worker/time.ts"), "changed time semantics");
    const timeChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.notEqual(timeChanged.materialization, dispatchChanged.materialization);

    writeFileSync(join(root, "apps/web/worker/time.test.ts"), "test-only change");
    mkdirSync(join(root, "services/extractor/src/__pycache__"), {
      recursive: true
    });
    writeFileSync(
      join(root, "services/extractor/src/__pycache__/extractor.pyc"),
      "generated bytecode"
    );
    const testChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.equal(testChanged.materialization, timeChanged.materialization);

    writeFileSync(
      wranglerPath,
      readFileSync(wranglerPath, "utf8").replace(
        '"queue": "surf-ingest"',
        '"queue": "surf-ingest-v2"'
      )
    );
    const queueChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.notEqual(queueChanged.queueTopology, fingerprints.queueTopology);
    assert.equal(queueChanged.logicalConfig, fingerprints.logicalConfig);

    writeFileSync(
      wranglerPath,
      readFileSync(wranglerPath, "utf8").replace(
        '"crons": ["17 * * * *"]',
        '"crons": ["23 * * * *"]'
      )
    );
    const triggerChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.notEqual(triggerChanged.triggerTopology, queueChanged.triggerTopology);
    assert.equal(triggerChanged.logicalConfig, fingerprints.logicalConfig);

    writeFileSync(
      wranglerPath,
      readFileSync(wranglerPath, "utf8").replace(
        '"name": "surf",',
        '"name": "surf",\n  "workers_dev": false,\n  "preview_urls": false,'
      )
    );
    const subdomainChanged = computeReleaseFingerprints({
      releaseRoot: root,
      workerBundlePath,
      wranglerSourcePath: wranglerPath
    });
    assert.notEqual(
      subdomainChanged.triggerTopology,
      triggerChanged.triggerTopology
    );
    assert.equal(subdomainChanged.logicalConfig, fingerprints.logicalConfig);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
