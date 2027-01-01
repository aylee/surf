import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unstable_dev } from "wrangler";

const [, , bundle, config] = process.argv;
const { vars } = JSON.parse(readFileSync(config, "utf8"));
const worker = await unstable_dev(bundle, {
  config, local: true, bundle: false, persist: false, port: 0,
  experimental: { forceLocal: true, disableDevRegistry: true, disableExperimentalWarning: true }
});
try {
  const health = await worker.fetch("/api/health");
  const manifest = await worker.fetch("/build.json");
  assert.equal(health.status, 200);
  assert.equal(manifest.status, 200);
  const { status, sourceRevision, clientBuildDigest, workerRuntimeDigest } = await health.json();
  assert.equal(status, "ok");
  assert.equal(sourceRevision, vars.SURF_SOURCE_REVISION);
  assert.equal(clientBuildDigest, vars.SURF_CLIENT_BUILD_DIGEST);
  assert.equal(workerRuntimeDigest, vars.SURF_WORKER_RUNTIME_DIGEST);
  assert.deepEqual(await manifest.json(), { sourceRevision, clientBuildDigest });
} finally {
  await worker.stop();
}
