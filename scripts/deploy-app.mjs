import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appBuildEnvironment, appConfig, assertCleanBuildInputs, buildApp } from "./build-app.mjs";
import { assertAppCompatibility, assertCurrentMain } from "./lib/app-compatibility.mjs";
import { resolveExactBootstrapSourceIdentity } from "./lib/bootstrap-release-identity.mjs";
import { BUILD_DIGEST_PATTERN, SOURCE_REVISION_PATTERN } from "./lib/build-identity.mjs";
import { createCloudflareCommandContext } from "./lib/cloudflare-command-context.mjs";
import { resolveDeployedUrl } from "./lib/deploy-url.mjs";
import { optionalClientBuildEnvironment, validateProductionOperatorEnvironment } from "./lib/release-secrets.mjs";
import { repoRoot } from "./lib/root-env.mjs";
import { smokeStaticAssetsAcrossOrigins } from "./lib/static-assets-smoke.mjs";
import { parseWorkerRuntime } from "./lib/worker-runtime.mjs";
import { isWorkerVersionId, responseWorkerVersion } from "./lib/worker-version.mjs";

export function deploymentSettings(env, args) {
  const name = env.SURF_WORKER_NAME;
  const commit = env.GITHUB_SHA;
  if (args.length || env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "push" ||
      env.GITHUB_REPOSITORY !== "aylee/surf" || env.GITHUB_REF !== "refs/heads/main" ||
      env.GITHUB_JOB !== "deploy" || !SOURCE_REVISION_PATTERN.test(commit ?? "")) {
    throw new Error("deploy:app requires the GitHub Actions deploy job for an aylee/surf main push");
  }
  if (!/^[a-z][a-z0-9-]*$/.test(name ?? "") || env.CLOUDFLARE_ENV || env.WRANGLER_CI_OVERRIDE_NAME) {
    throw new Error("Expected an exact SURF_WORKER_NAME without environment overrides");
  }
  const origin = resolveDeployedUrl("", env.SURF_BASE_URL);
  if (!origin) throw new Error("Set SURF_BASE_URL to the existing HTTPS origin");
  const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, SURF_MAPKIT_DOMAIN, SURF_MAPKIT_TOKEN } = env;
  const operator = validateProductionOperatorEnvironment({
    CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, SURF_MAPKIT_DOMAIN, SURF_MAPKIT_TOKEN
  });
  const clientBuildEnvironment = optionalClientBuildEnvironment(operator);
  if (SURF_MAPKIT_DOMAIN !== new URL(origin).hostname) {
    throw new Error("Set the public MapKit pair for the serving hostname");
  }
  return {
    name, origin, commit, clientBuildEnvironment, repository: env.GITHUB_REPOSITORY,
    auth: { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN }
  };
}

// Wrangler checks queues.producers through the account Queues API, even
// without provisioning. Send only the exact Worker binding in upload metadata.
// Keep the full pinned config for the active and candidate version checks.
export function appUploadConfig({ queues, unsafe, ...config }) {
  const producer = queues?.producers?.[0];
  if (unsafe !== undefined || queues?.producers?.length !== 1 ||
      producer?.binding !== "INGEST_QUEUE" || producer.queue !== `${config.name}-ingest` ||
      Object.keys(producer).length !== 2) {
    throw new Error("Expected only the existing INGEST_QUEUE binding for this Worker");
  }
  const binding = { name: producer.binding, type: "queue", queue_name: producer.queue };
  return { ...config, unsafe: { bindings: [binding] } };
}

async function deployApp() {
  const releaseRoot = realpathSync(repoRoot);
  assertCleanBuildInputs(releaseRoot);
  const target = deploymentSettings(process.env, process.argv.slice(2));
  const { name, origin, auth, clientBuildEnvironment } = target;
  using temp = mkdtempDisposableSync(join(tmpdir(), "surf-deploy-"));
  const work = realpathSync(temp.path);
  const environment = appBuildEnvironment(work);
  // Even git subprocesses must not inherit deployment credentials.
  process.env = environment;
  const source = resolveExactBootstrapSourceIdentity(releaseRoot, clientBuildEnvironment);
  const { sourceRevision } = source;
  if (sourceRevision !== target.commit) throw new Error("GitHub push commit does not match HEAD");
  const git = { releaseRoot, sourceRevision, environment, repository: target.repository };
  assertCurrentMain(git);

  const {
    assertWorkerVersionReleaseIdentity, createWorkerReleaseOperations, expectedWorkerBindingDescriptor,
    inspectDeployment, readBoundedHealthIdentity, resolveWorkerSourceRevision
  } = await import("./lib/release-worker.mjs");
  const { cloudflareApiErrorCodes } = await import("./lib/cloudflare-commands.mjs");
  // Only upload gets the full snapshot. A name-only activation leaves
  // non-versioned settings (including observability) alone.
  const targetPath = join(work, "target.json");
  writeFileSync(targetPath, JSON.stringify({ name }), { flag: "wx", mode: 0o600 });
  const wrangler = (args, config = targetPath) => {
    const cli = join(releaseRoot, "apps/web/node_modules/wrangler/bin/wrangler.js");
    const result = spawnSync(process.execPath, [cli, ...args, "--config", config], {
      cwd: work, env: { ...environment, ...auth }, encoding: "utf8", timeout: 180_000,
      stdio: ["ignore", "pipe", "pipe"]
    });
    if (result.status !== 0) {
      const codes = cloudflareApiErrorCodes(`${result.stdout}\n${result.stderr}`);
      const status = result.error?.code ?? result.signal ?? result.status;
      const error = new Error(`Wrangler ${args[0]} ${args[1]} failed (${status}). Inspect deployment before retrying.`);
      error.cloudflareApiErrorCodes = codes;
      throw error;
    }
    return result.stdout;
  };
  const predecessor = inspectDeployment({ runWrangler: (args) => wrangler(args) });
  const versionId = predecessor.workerVersionId;
  const detail = wrangler(["versions", "view", versionId, "--json"]);
  parseWorkerRuntime(detail, { expectedVersionId: versionId, requireCpuLimit: true });
  const activeRevision = resolveWorkerSourceRevision(detail, versionId);
  assertAppCompatibility({ ...git, activeRevision });

  const bindings = JSON.parse(detail).resources.bindings;
  const binding = (key) => bindings.find((item) => item.name === key);
  const databaseId = binding("DB")?.database_id;
  if (!isWorkerVersionId(databaseId)) throw new Error("Expected an existing D1 database ID");
  const config = appConfig(releaseRoot, name, databaseId);
  for (const key of ["SURF_USER_AGENT", "SURF_SOURCE_REVISION", "SURF_CLIENT_BUILD_DIGEST", "SURF_WORKER_RUNTIME_DIGEST"]) {
    config.vars[key] = binding(key)?.text;
  }
  const existing = {
    sourceRevision: activeRevision, workerRuntimeDigest: config.vars.SURF_WORKER_RUNTIME_DIGEST,
    clientBuildDigest: config.vars.SURF_CLIENT_BUILD_DIGEST
  };
  if (![existing.workerRuntimeDigest, existing.clientBuildDigest].every((digest) => BUILD_DIGEST_PATTERN.test(digest))) {
    throw new Error("The active Worker lacks release digests");
  }
  assertWorkerVersionReleaseIdentity(detail, { versionId, ...existing }, expectedWorkerBindingDescriptor(config), {});

  async function checkServing(id, expected) {
    const read = async (path) => {
      const response = await fetch(`${origin}${path}?surf-release=${expected.sourceRevision}`, {
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok || (path === "/api/health" && responseWorkerVersion(response) !== id)) {
        throw new Error(`Unexpected status or Worker version at ${path}`);
      }
      const body = await readBoundedHealthIdentity(response);
      try { return JSON.parse(body); }
      catch { throw new Error(`Invalid JSON at ${path}`); }
    };
    const [health, client] = await Promise.all([read("/api/health"), read("/build.json")]);
    if (health.status !== "ok" || health.workerRuntimeDigest !== expected.workerRuntimeDigest ||
        [health, client].some((item) => item.sourceRevision !== expected.sourceRevision ||
          item.clientBuildDigest !== expected.clientBuildDigest)) {
      throw new Error("Live Worker and client do not match deployment identity");
    }
  }
  await checkServing(versionId, existing);
  const { staged, candidate, identity } = await buildApp({
    releaseRoot, work, config, source, environment, clientBuildEnvironment
  });
  const provider = createCloudflareCommandContext({
    releaseRoot, configPath: staged.configPath, configSha256: staged.configSha256,
    environment: { ...environment, ...auth }
  });
  if (!(await provider.inspectCronTriggers()).matches) {
    throw new Error("Check existing cron configuration before publishing");
  }
  const operations = createWorkerReleaseOperations({
    context: {
      ...staged,
      runWrangler(args) {
        staged.assertUnchanged();
        if (args[1] === "upload") {
          const upload = join(work, "version.json");
          writeFileSync(upload, JSON.stringify(appUploadConfig(staged.assertConfig())), { flag: "wx", mode: 0o600 });
          return wrangler([...args, "--no-experimental-provision"], upload);
        }
        return wrangler(args);
      }
    },
    predecessorWorkerVersionId: versionId, customOrigin: origin,
    ...candidate, ...identity, workerBundlePath: candidate.bundlePath, releaseTag: `app-${sourceRevision}`
  });
  const active = promoteApp({ operations, predecessor, activeRevision, git, source });
  await operations.waitUntilServing(active.workerVersionId);
  await checkServing(active.workerVersionId, identity);
  await smokeStaticAssetsAcrossOrigins([origin], { ...identity, clientDirectory: candidate.clientDirectory });
  const final = operations.inspectActive();
  if (final.deploymentId !== active.deploymentId || final.workerVersionId !== active.workerVersionId) {
    throw new Error("Deployment changed during verification");
  }
  console.log("Verified app deployment", { ...active, ...identity });
}

export function promoteApp({ operations, predecessor, activeRevision, git, source }) {
  if (activeRevision === git.sourceRevision) {
    operations.inspectVersion(predecessor.workerVersionId);
    return predecessor;
  }
  if (operations.findTaggedUpload()) throw new Error("This commit was already staged. Reconcile before retrying.");
  const check = () => {
    source.assertUnchanged();
    assertCurrentMain(git);
  };
  const current = operations.inspectActive();
  if (current.deploymentId !== predecessor.deploymentId || current.workerVersionId !== predecessor.workerVersionId) {
    throw new Error("Active Worker predecessor changed before upload");
  }
  check();
  console.log("App predecessor", predecessor);
  const { versionId } = operations.upload();
  check();
  return operations.activate(versionId, predecessor);
}

if (import.meta.main) await deployApp();
