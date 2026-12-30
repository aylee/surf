import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { getCACertificates } from "node:tls";
import {
  buildLocalWorkerArgs,
  localWorkerArgs,
  withLocalRoots
} from "../../apps/web/scripts/local-worker.mjs";

test("the installed Wrangler starts in local mode only", () => {
  const [file, ...options] = localWorkerArgs;
  assert.equal(existsSync(file), true);
  assert.deepEqual(options, ["dev", "--local", "--port", "8787"]);
  assert.deepEqual(
    buildLocalWorkerArgs(["--persist-to", ".wrangler/demo-state"]).slice(1),
    ["dev", "--local", "--port", "8787", "--persist-to", ".wrangler/demo-state"]
  );
  assert.throws(() => buildLocalWorkerArgs(["--persist-to"]), /directory path/);
});

test("local macOS Worker sees the Node roots only for its lifetime, including failure", async () => {
  const initial = { SURF_REGION: "norcal" };
  let file;
  await assert.rejects(withLocalRoots(async (env) => {
    file = env.NODE_EXTRA_CA_CERTS;
    assert.equal(env.SURF_REGION, initial.SURF_REGION);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(readFileSync(file, "utf8"), getCACertificates().join("\n") + "\n");
    throw Error("offline");
  }, initial, "darwin"), /offline/);
  assert.equal(existsSync(file), false);
  assert.equal(initial.NODE_EXTRA_CA_CERTS, undefined);
});

test("keep explicit trust settings and other platforms untouched", async () => {
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"]) {
    const env = { [key]: "/custom" };
    assert.equal(await withLocalRoots((x) => x, env, "darwin"), env);
  }
  const bare = {};
  assert.equal(await withLocalRoots((x) => x, bare, "linux"), bare);
});
