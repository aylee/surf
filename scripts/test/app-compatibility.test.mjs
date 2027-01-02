import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { assertAppCompatibility, assertCurrentMain } from "../lib/app-compatibility.mjs";

function fixture(dir) {
  const releaseRoot = join(dir, "history");
  const environment = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"
  };
  const git = (...args) => childProcess.execFileSync("git", args, {
    cwd: dir, env: environment, encoding: "utf8"
  }).trim();
  git("init", "--quiet", "--initial-branch=main", releaseRoot);
  function commit(...paths) {
    for (const path of paths) {
      const file = join(releaseRoot, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path);
    }
    git("-C", releaseRoot, "add", "-A");
    git("-C", releaseRoot, "-c", "user.name=Example", "-c", "user.email=test@example.invalid",
      "commit", "--quiet", "-m", "fixture");
    return git("-C", releaseRoot, "rev-parse", "HEAD");
  }
  return { releaseRoot, environment, git, commit };
}

test("compares the whole live-to-build change, including renames and earlier held commits", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "surf-app-range-"));
  const repo = fixture(dir.path);
  const wire = "apps/web/worker/ingest/source-batches.ts";
  const activeRevision = repo.commit(wire);
  const sourceRevision = repo.commit("apps/web/src/ui.tsx", "apps/web/worker/index.ts",
    "packages/forecast-core/src/score.ts", "packages/contracts/src/freshness.ts");
  assertAppCompatibility({ ...repo, activeRevision, sourceRevision });
  renameSync(join(repo.releaseRoot, wire), join(repo.releaseRoot, "renamed.ts"));
  const held = ["apps/web/wrangler.jsonc", "packages/db/migrations/0001.sql",
    "packages/db/seeds/seed.sql", "packages/forecast-core/src/spot-registry.ts",
    "packages/contracts/src/index.ts", "packages/contracts/src/ocean.ts",
    "packages/contracts/src/swell-outlook.ts", "apps/web/worker/adapters/gfs-wave.ts",
    "apps/web/worker/coast-projection.ts",
    "apps/web/worker/forecast-read-model.ts",
    "apps/web/worker/ingest/queue.ts", "apps/web/worker/ingest/coordinator.ts"];
  repo.commit(...held);
  const later = repo.commit("apps/web/src/map.tsx");
  assert.throws(() => assertAppCompatibility({ ...repo, activeRevision, sourceRevision: later }),
    (error) => [wire, ...held].every((file) => error.message.includes(file)));
  assert.throws(() => assertAppCompatibility({ ...repo, activeRevision: "HEAD", sourceRevision }), /exact/);
});

test("reads current main and compares shallow builds using only the specified public repo", (t) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "surf-app-shallow-"));
  const repo = fixture(dir.path);
  const activeRevision = repo.commit("README.md");
  const sourceRevision = repo.commit("apps/web/worker/api.ts");
  const local = pathToFileURL(repo.releaseRoot).href;
  const releaseRoot = join(dir.path, "shallow");
  repo.git("clone", "--quiet", "--depth=1", local, releaseRoot);
  const input = { ...repo, releaseRoot, activeRevision, sourceRevision, repository: "team/surf" };
  const spawn = childProcess.spawnSync;
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (["ls-remote", "fetch"].includes(args[0])) {
      const url = "https://github.com/team/surf.git";
      assert.ok(args.includes(url));
      assert.equal(options.env.GIT_TERMINAL_PROMPT, "0");
      assert.notEqual(options.cwd, releaseRoot);
      args = args.map((arg) => arg === url ? local : arg);
    }
    return spawn(command, args, options);
  });
  assertCurrentMain(input);
  assertAppCompatibility(input);
  assert.equal(repo.git("-C", releaseRoot, "rev-list", "--count", "HEAD"), "1");
  const newer = repo.commit("packages/db/seeds/added.sql");
  assert.throws(() => assertCurrentMain(input), /no longer current main/);
  assert.throws(() => assertCurrentMain({ ...input, repository: "team/../other" }), /owner/);
  assert.throws(() => assertAppCompatibility({ ...input, sourceRevision: newer }), /added.sql/);
  assert.throws(() => assertAppCompatibility({ ...input, activeRevision: "a".repeat(40) }), /git fetch/);
});
