import assert from "node:assert/strict";
import test from "node:test";
import { isLocalConfig } from "../lib/private-files.mjs";

test("tracked operator inputs stay private even if force-added", () => {
  for (const path of [
    ".env", ".env.private", "apps/narrative-runner/.env.local", ".env.example.backup",
    "apps/web/.dev.vars-prod", ".dev.vars~", "copy.dev.vars", "x.dev.vars.backup", ".DEV.VARS",
    ".env-local", ".env~", ".worker-secrets~", "apps/web/.dev.vars", ".dev.vars.release", "apps/web/.worker-secrets",
    "apps/web/wrangler.instance.jsonc", "apps/web/.wrangler/state/db.sqlite"
  ]) assert.equal(isLocalConfig(path), true, path);

  for (const path of [
    ".env.example", "apps/narrative-runner/.env.example", "apps/web/.dev.vars.example",
    "apps/web/.worker-secrets.example", "apps/web/wrangler.jsonc", "src/parse.env.ts"
  ]) assert.equal(isLocalConfig(path), false, path);
});
