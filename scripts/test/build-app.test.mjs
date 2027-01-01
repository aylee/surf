import assert from "node:assert/strict";
import { test } from "node:test";
import { assertAppBuildRequest } from "../build-app.mjs";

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
