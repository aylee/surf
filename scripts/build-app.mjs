import { execFileSync } from "node:child_process";
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import {
  assertBootstrapWorkerDigest,
  resolveExactBootstrapSourceIdentity
} from "./lib/bootstrap-release-identity.mjs";
import { assertClientOutputIdentity } from "./lib/build-identity.mjs";
import { createCloudflareCommandContext } from "./lib/cloudflare-command-context.mjs";
import { prebuiltWorkerVersionUploadArgs } from "./lib/deploy-orchestration.mjs";
import { assertSafeChildProcessDebugEnvironment, createReleaseLocalEnvironment } from "./lib/release-secrets.mjs";
import { repoRoot } from "./lib/root-env.mjs";
import { stageWranglerConfigSnapshot } from "./lib/wrangler-config-snapshot.mjs";

export function assertAppBuildRequest(args, env, revision) {
  if (args.length) throw new Error("build:app is a dry run only and accepts no flags");
  const { WORKERS_CI: ci, WORKERS_CI_BRANCH: branch, WORKERS_CI_COMMIT_SHA: sha } = env;
  if ([ci, branch, sha, env.WORKERS_CI_BUILD_UUID].every((value) => value === undefined)) return;
  if (ci !== "1" || branch !== "main" || sha !== revision) {
    throw new Error("Workers Builds requires main and an exact match between its commit and HEAD");
  }
}

export function assertCleanBuildInputs(releaseRoot) {
  assertSafeChildProcessDebugEnvironment();
  // The release helper imports a root .env loader. Vite and Wrangler also
  // load ignored web files independently of the child environment.
  const web = join(releaseRoot, "apps/web");
  const dotenv = [".env", ".env.local", ".env.production", ".env.production.local"];
  if (existsSync(join(releaseRoot, ".env")) || dotenv.some((file) => existsSync(join(web, file)))) {
    throw new Error("Use a clean checkout without local dotenv files");
  }
}

export function appConfig(releaseRoot, name, databaseId) {
  const config = parse(readFileSync(join(releaseRoot, "apps/web/wrangler.jsonc"), "utf8"));
  config.name = name;
  config.d1_databases[0].database_name = config.name;
  config.d1_databases[0].database_id = databaseId;
  config.r2_buckets[0].bucket_name = `${config.name}-raw-artifacts`;
  config.queues.producers[0].queue = `${config.name}-ingest`;
  config.queues.consumers[0].queue = `${config.name}-ingest`;
  config.queues.consumers[0].dead_letter_queue = `${config.name}-ingest-dlq`;
  return config;
}

export function appBuildEnvironment(work) {
  // Keep Corepack's installed pnpm available without exposing a user Wrangler profile.
  const cache = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return {
    ...createReleaseLocalEnvironment(),
    CI: "true",
    // Wrangler runs with CI=true. Preserve pnpm's install mode and never reinstall.
    pnpm_config_ci: process.env.CI ?? process.env.WORKERS_CI ?? "false",
    pnpm_config_verify_deps_before_run: "error",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    WRANGLER_SEND_METRICS: "false",
    HOME: work,
    XDG_CONFIG_HOME: work,
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(cache, "node/corepack")
  };
}

export async function buildApp({ releaseRoot, work, config, source, environment, clientBuildEnvironment }) {
  const { buildWorkerCandidate } = await import("./lib/release-worker.mjs");
  const { sourceRevision, clientBuildDigest } = source;
  const sourcePath = join(work, "template.jsonc");
  writeFileSync(sourcePath, JSON.stringify(config), { mode: 0o600, flag: "wx" });

  function commands(name, releaseIdentity) {
    const snapshot = stageWranglerConfigSnapshot({
      sourcePath, releaseRoot, outputPath: join(work, name), releaseIdentity
    });
    const context = createCloudflareCommandContext({
      releaseRoot, configPath: snapshot.path, configSha256: snapshot.sha256, environment
    });
    context.assertConfig();
    return context;
  }

  const build = commands("build.jsonc");
  const candidate = buildWorkerCandidate({
    context: { ...build, runWrangler: (args, options) => build.runWrangler(args, { ...options, capture: true }) },
    outputDirectory: join(work, "worker"),
    sourceRevision, clientBuildDigest, clientBuildEnvironment
  });
  const identity = { sourceRevision, clientBuildDigest, workerRuntimeDigest: candidate.workerRuntimeDigest };
  source.assertUnchanged();
  return { candidate, identity, staged: commands("upload.jsonc", identity) };
}

export async function rehearseAppBuild(releaseRoot) {
  assertCleanBuildInputs(releaseRoot);
  const source = resolveExactBootstrapSourceIdentity(releaseRoot);
  assertAppBuildRequest(process.argv.slice(2), process.env, source.sourceRevision);
  using temp = mkdtempDisposableSync(join(tmpdir(), "surf-app-"));
  const work = realpathSync(temp.path);
  const environment = appBuildEnvironment(work);
  const config = appConfig(releaseRoot, "surf-rehearsal", "00000000-0000-4000-8000-000000000001");
  const { candidate, identity, staged } = await buildApp({ releaseRoot, work, config, source, environment });
  const output = join(work, "upload");
  staged.runWrangler([
    ...prebuiltWorkerVersionUploadArgs(candidate.bundlePath), "--dry-run", "--outdir", output
  ]);
  const bundle = join(output, "index.js");
  assertBootstrapWorkerDigest(bundle, identity.workerRuntimeDigest);
  // Wrangler skips static asset transfer during a dry run. Check the actual serving directory.
  assertClientOutputIdentity(candidate.clientDirectory, candidate.clientOutputIdentity);
  execFileSync(process.execPath, [
    join(releaseRoot, "apps/web/scripts/smoke-app-build.mjs"), bundle, staged.configPath
  ], { cwd: work, env: environment, stdio: "inherit", timeout: 30_000 });
  source.assertUnchanged();
  console.log("App dry run passed. No deployment.", identity);
}

if (import.meta.main) await rehearseAppBuild(realpathSync(repoRoot));
