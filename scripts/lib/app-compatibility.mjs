import childProcess from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCE_REVISION_PATTERN } from "./build-identity.mjs";

// Keep storage, instance settings and in-flight Queue contracts on the operator path.
// Ordinary HTTP handlers, scoring and forecast presentation can ship independently.
const OPERATOR_PATHS = [
  "apps/web/wrangler.jsonc",
  "packages/db/migrations",
  "packages/db/seeds",
  "packages/db/scripts",
  "packages/db/src",
  "packages/forecast-core/src/spot-registry.ts",
  "packages/contracts/src/index.ts",
  "packages/contracts/src/ocean.ts",
  "packages/contracts/src/swell-outlook.ts",
  "apps/web/worker/adapters/gfs-wave.ts",
  "apps/web/worker/coast-projection.ts",
  "apps/web/worker/forecast-read-model.ts",
  "apps/web/worker/ingest/types.ts",
  "apps/web/worker/ingest/queue.ts",
  "apps/web/worker/ingest/coordinator.ts",
  "apps/web/worker/ingest/source-batches.ts"
];

function publicRepository(repository = "aylee/surf") {
  if (typeof repository !== "string" || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/i.test(repository)) {
    throw new Error("Expected a public GitHub owner/repository");
  }
  return `https://github.com/${repository}.git`;
}

function git(cwd, environment, ...args) {
  const result = childProcess.spawnSync("git", args, {
    cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: environment.PATH, HOME: cwd, TMPDIR: tmpdir(),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1"
    }
  });
  if (args[0] === "rev-parse" && result.status === 1) return null;
  if (result.status !== 0) throw new Error(`Could not verify app source (git ${args[0]})`);
  return result.stdout.trim();
}

export function assertCurrentMain({ repository, sourceRevision, environment }) {
  const url = publicRepository(repository);
  using dir = mkdtempDisposableSync(join(tmpdir(), "surf-main-"));
  const main = git(dir.path, environment, "ls-remote", "--exit-code", "--refs", url, "refs/heads/main");
  if (main !== `${sourceRevision}\trefs/heads/main`) {
    throw new Error("Build is no longer current main");
  }
}

export function assertAppCompatibility({ releaseRoot, repository, activeRevision, sourceRevision, environment }) {
  if (![activeRevision, sourceRevision].every((sha) =>
    typeof sha === "string" && SOURCE_REVISION_PATTERN.test(sha) && !/^0+$/.test(sha))) {
    throw new Error("App comparison requires exact commit IDs");
  }
  const url = publicRepository(repository);
  const compare = (cwd) => git(
    cwd, environment, "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv",
    activeRevision, sourceRevision, "--", ...OPERATOR_PATHS
  );
  let changed;
  if (git(releaseRoot, environment, "rev-parse", "--verify", "--quiet", `${activeRevision}^{commit}`)) {
    changed = compare(releaseRoot);
  } else {
    // A shallow checkout can lack the live commit. Fetch only the two endpoints
    // into scratch, leaving the build checkout, its credentials and refs alone.
    using dir = mkdtempDisposableSync(join(tmpdir(), "surf-compare-"));
    git(dir.path, environment, "init", "--bare", "--quiet");
    git(dir.path, environment, "fetch", "--depth=1", "--no-tags", url, activeRevision, sourceRevision);
    changed = compare(dir.path);
  }
  if (changed) throw new Error(`Operator change since live revision: ${changed}`);
}
