#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { architectureFailures, isCheckedSource, manifestFailures } from "./lib/architecture-rules.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8"
})
  .split("\0")
  .filter((file) => file && existsSync(resolve(root, file)));

const failures = files.flatMap((file) => {
  if (/(?:^|\/)package\.json$/.test(file)) {
    return manifestFailures(file, JSON.parse(readFileSync(resolve(root, file), "utf8")));
  }
  return isCheckedSource(file) ? architectureFailures(file, readFileSync(resolve(root, file), "utf8")) : [];
});

if (failures.length > 0) {
  console.error("Architecture check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Forecast code is deterministic, model-free and declares freshness once.");
