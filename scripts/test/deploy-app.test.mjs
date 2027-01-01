import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { test } from "node:test";
import { appUploadConfig, deploymentSettings, promoteApp } from "../deploy-app.mjs";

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

test("hosted upload carries the exact producer without requiring the account Queues API", () => {
  const producer = { binding: "INGEST_QUEUE", queue: "surf-test-ingest" };
  const config = { name: "surf-test", queues: { producers: [producer], consumers: [{ queue: producer.queue }] } };
  const binding = { name: "INGEST_QUEUE", type: "queue", queue_name: "surf-test-ingest" };
  assert.deepEqual(appUploadConfig(config), { name: config.name, unsafe: { bindings: [binding] } });
  assert.deepEqual(config.queues.producers, [producer]);
  for (const producers of [[], [producer, producer], [{ ...producer, binding: "OTHER" }],
    [{ ...producer, queue: "other" }], [{ ...producer, delivery_delay: 1 }]]) {
    assert.throws(() => appUploadConfig({ ...config, queues: { producers } }), /INGEST_QUEUE/);
  }
  assert.throws(() => appUploadConfig({ ...config, unsafe: {} }), /INGEST_QUEUE/);
});

test("the version readback rejects a missing or altered producer", async () => {
  const { assertWorkerVersionReleaseIdentity, expectedWorkerBindingDescriptor } = await import("../lib/release-worker.mjs");
  const identity = { sourceRevision: revision, clientBuildDigest: "b".repeat(64), workerRuntimeDigest: "c".repeat(64) };
  const expected = expectedWorkerBindingDescriptor({
    vars: { SURF_SOURCE_REVISION: revision, SURF_CLIENT_BUILD_DIGEST: identity.clientBuildDigest,
      SURF_WORKER_RUNTIME_DIGEST: identity.workerRuntimeDigest },
    queues: { producers: [{ binding: "INGEST_QUEUE", queue: "surf-test-ingest" }] }
  });
  const id = "11111111-1111-4111-8111-111111111111";
  const check = (bindings) => assertWorkerVersionReleaseIdentity(
    JSON.stringify({ id, resources: { bindings } }), { ...identity, versionId: id }, expected, {}
  );
  check(expected);
  assert.throws(() => check(expected.filter((b) => b.type !== "queue")), /INGEST_QUEUE/);
  assert.throws(() => check(expected.map((b) => b.type === "queue" ? { ...b, queue_name: "other" } : b)),
    /INGEST_QUEUE.queue_name/);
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
