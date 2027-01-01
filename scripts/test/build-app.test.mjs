import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertAppBuildRequest, rehearseAppBuild } from "../build-app.mjs";

const revision = "a".repeat(40);
const build = {
  WORKERS_CI: "1",
  WORKERS_CI_BRANCH: "main",
  WORKERS_CI_COMMIT_SHA: revision
};

test("the app rehearsal accepts local and exact main builds only", () => {
  assertAppBuildRequest([], {}, revision);
  assertAppBuildRequest([], build, revision);
  for (const env of [
    { WORKERS_CI: "1" },
    { WORKERS_CI_BUILD_UUID: "synthetic" },
    { ...build, WORKERS_CI: undefined },
    { ...build, WORKERS_CI_BRANCH: "preview" },
    { ...build, WORKERS_CI_COMMIT_SHA: "b".repeat(40) }
  ]) {
    assert.throws(() => assertAppBuildRequest([], env, revision), /requires main/);
  }
  assert.throws(() => assertAppBuildRequest(["--publish"], build, revision), /dry run only/);
});

test("ignored dotenv inputs stop the rehearsal before Git or build tools run", async () => {
  for (const path of [".env", "apps/web/.env.production.local"]) {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "surf-build-test-"));
    mkdirSync(join(fixture.path, "apps/web"), { recursive: true });
    writeFileSync(join(fixture.path, path), "SYNTHETIC=example\n");
    await assert.rejects(rehearseAppBuild(fixture.path), /without local dotenv files/);
  }
});

test("debug logging cannot print the environment through a Git subprocess", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../build-app.mjs"), "--publish"], {
    env: { NODE_DEBUG: "child_process", SYNTHETIC: "private-marker" },
    encoding: "utf8"
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /NODE_DEBUG enables child_process logging/);
  assert.doesNotMatch(result.stderr, /private-marker/);
});
