import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { test } from "node:test";
import { deploymentSettings, promoteApp } from "../deploy-app.mjs";

const revision = "a".repeat(40);
const env = {
  GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REPOSITORY: "aylee/surf",
  GITHUB_REF: "refs/heads/main", GITHUB_JOB: "deploy", GITHUB_SHA: revision,
  SURF_WORKER_NAME: "surf-test",
  SURF_BASE_URL: "https://surf.example.org",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "c".repeat(32),
  SURF_MAPKIT_DOMAIN: "surf.example.org", SURF_MAPKIT_TOKEN: "m".repeat(32)
};

test("only the GitHub Actions deploy job for a main push can publish, with separate deployment and MapKit inputs", () => {
  const target = deploymentSettings(env, []);
  assert.deepEqual(target.clientBuildEnvironment, {
    SURF_MAPKIT_DOMAIN: env.SURF_MAPKIT_DOMAIN, SURF_MAPKIT_TOKEN: env.SURF_MAPKIT_TOKEN
  });
  assert.equal(target.auth.SURF_MAPKIT_TOKEN, undefined);
  assert.throws(() => deploymentSettings(env, ["--force"]));
  for (const change of [
    { GITHUB_ACTIONS: undefined }, { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REPOSITORY: "fork/surf" },
    { GITHUB_REF: "refs/heads/preview" }, { GITHUB_SHA: "HEAD" }, { GITHUB_JOB: "verify" },
    { WRANGLER_CI_OVERRIDE_NAME: "other" }, { CLOUDFLARE_ENV: "test" },
    { CLOUDFLARE_API_TOKEN: undefined }, { SURF_BASE_URL: "http://surf.example.org" },
    { SURF_MAPKIT_DOMAIN: "other.example.org" }, { SURF_MAPKIT_TOKEN: env.CLOUDFLARE_API_TOKEN },
    { SURF_MAPKIT_DOMAIN: undefined, SURF_MAPKIT_TOKEN: undefined }
  ]) {
    assert.throws(() => deploymentSettings({ ...env, ...change }, []));
  }
  assert.equal(target.repository, "aylee/surf");
  assert.equal(target.commit, revision);
});

test("publish once, recheck main before activation and stop on an uncertain upload", (t) => {
  let main = revision;
  const calls = [];
  t.mock.method(childProcess, "spawnSync", (command, args) => {
    assert.equal(command, "git");
    assert.equal(args[0], "ls-remote");
    calls.push("main");
    return { status: 0, stdout: main + "\trefs/heads/main\n" };
  });
  const predecessor = { workerVersionId: "old", deploymentId: "previous" };
  const operations = {
    inspectActive: () => predecessor,
    inspectVersion: (id) => calls.push("verify " + id),
    findTaggedUpload: () => null,
    upload() { calls.push("upload"); return { versionId: "new" }; },
    activate(id, prior) {
      assert.equal(prior, predecessor);
      calls.push("activate " + id);
    }
  };
  const input = {
    operations, predecessor, activeRevision: "b".repeat(40),
    source: { assertUnchanged() {} }, git: { sourceRevision: revision, environment: {} }
  };
  promoteApp(input);
  assert.deepEqual(calls.splice(0), ["main", "upload", "main", "activate new"]);
  promoteApp({ ...input, activeRevision: revision });
  assert.deepEqual(calls.splice(0), ["verify old"]);
  operations.upload = () => { main = "c".repeat(40); return { versionId: "new" }; };
  assert.throws(() => promoteApp(input), /no longer current/);
  assert.deepEqual(calls.splice(0), ["main", "main"]);
  operations.inspectActive = () => ({ ...predecessor, deploymentId: "changed" });
  assert.throws(() => promoteApp(input), /before upload/);
  operations.findTaggedUpload = () => ({ versionId: "new" });
  assert.throws(() => promoteApp(input), /already staged/);
  assert.deepEqual(calls, []);
});
