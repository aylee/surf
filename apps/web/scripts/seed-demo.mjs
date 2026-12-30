#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const demoScript = resolve(repoRoot, "apps/web/scripts/demo-seed.ts");
const catalogSeedPath = resolve(repoRoot, "packages/db/seeds/0000_v1_norcal.sql");
const defaultPersistDir = resolve(repoRoot, "apps/web/.wrangler/demo-state");
const tempDir = mkdtempSync(join(tmpdir(), "surf-demo-seed-"));
const sqlPath = join(tempDir, "demo-seed.sql");
const persistIndex = process.argv.indexOf("--persist-to");
const persistDir =
  persistIndex >= 0 && process.argv[persistIndex + 1]
    ? resolve(process.argv[persistIndex + 1])
    : defaultPersistDir;
const persistArgs = ["--persist-to", persistDir];
const env = { ...process.env, CI: "true" };

function runWrangler(args) {
  execFileSync("pnpm", ["--filter", "@surf/web", "exec", "wrangler", ...args], {
    cwd: repoRoot,
    stdio: "inherit",
    env
  });
}

try {
  const summary = execFileSync(
    "pnpm",
    ["--filter", "@surf/db", "exec", "tsx", demoScript, "--output", sqlPath],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  ).trim();

  runWrangler(["d1", "migrations", "apply", "DB", "--local", ...persistArgs]);
  runWrangler(["d1", "execute", "DB", "--local", ...persistArgs, "--yes", "--file", catalogSeedPath]);
  runWrangler(["d1", "execute", "DB", "--local", ...persistArgs, "--yes", "--file", sqlPath]);

  process.stdout.write(`${summary}\n`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
