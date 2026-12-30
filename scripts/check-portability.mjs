#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addsAgentInstructions } from "./lib/agent-instructions.mjs";
import { isLocalConfig } from "./lib/private-files.mjs";
import { readWranglerConfig } from "./lib/cloudflare-commands.mjs";
import { wranglerStructureFailures } from "./lib/validate-wrangler-config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const configPath = resolve(root, "apps/web/wrangler.jsonc");
const config = readWranglerConfig(configPath);
const failures = wranglerStructureFailures(config, configPath);

function assert(condition, message) {
  if (!condition) failures.push(message);
}

assert(config.account_id === undefined, "Do not commit a Cloudflare account_id.");
assert(
  config.vars?.CLOUDFLARE_ACCOUNT_ID === undefined,
  "Do not expose CLOUDFLARE_ACCOUNT_ID as a Worker runtime variable."
);

const db = (config.d1_databases ?? []).find((entry) => entry.binding === "DB") ?? {};
assert(db.database_id === undefined, "D1 database_id must be auto-provisioned, not committed.");
const rawArtifacts =
  (config.r2_buckets ?? []).find((entry) => entry.binding === "RAW_ARTIFACTS") ?? {};
assert(
  rawArtifacts.bucket_name === undefined,
  "R2 bucket_name must be auto-provisioned, not owner-specific."
);

const packagePaths = ["package.json"];
for (const workspaceDirectory of ["apps", "packages"]) {
  for (const entry of readdirSync(resolve(root, workspaceDirectory), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packagePath = `${workspaceDirectory}/${entry.name}/package.json`;
    if (existsSync(resolve(root, packagePath))) packagePaths.push(packagePath);
  }
}
for (const packagePath of packagePaths) {
  const manifest = JSON.parse(readFileSync(resolve(root, packagePath), "utf8"));
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      assert(version !== "latest", `${packagePath}: ${section}.${name} must not use 'latest'.`);
    }
  }
}

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8"
})
  .split("\0")
  .filter(Boolean);
const worktreeFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: root, encoding: "utf8" }
)
  .split("\0")
  .filter(Boolean);

const agentGuide = readFileSync(resolve(root, "AGENTS.md"));
assert(
  agentGuide.length <= 360,
  `AGENTS.md is ${agentGuide.length} bytes; the limit is 360. Turn a new rule into a check, or replace a line.`
);
assert(
  readFileSync(resolve(root, "CLAUDE.md"), "utf8") === "@AGENTS.md\n",
  "CLAUDE.md must only import AGENTS.md, so every agent reads the same text."
);
for (const file of worktreeFiles.filter((candidate) => existsSync(resolve(root, candidate)))) {
  assert(
    !addsAgentInstructions(file),
    `${file} adds agent instructions outside AGENTS.md. Turn the rule into a check instead.`
  );
}

for (const file of trackedFiles) {
  assert(!isLocalConfig(file), `${file} is local to an instance. Track a placeholder example instead.`);
}
const devVarsExample = readFileSync(resolve(root, "apps/web/.dev.vars.example"), "utf8");
assert(
  devVarsExample.includes("GEMINI_API_KEY=replace_with_your_google_ai_studio_key"),
  "apps/web/.dev.vars.example must contain only the documented Gemini placeholder."
);
assert(
  !/GEMINI_API_KEY=AIza[0-9A-Za-z_-]+/.test(devVarsExample),
  "apps/web/.dev.vars.example must never contain a real Gemini key."
);
assert(
  devVarsExample.includes("NARRATIVE_RESULT_TOKEN=replace_with_a_dedicated_result_token"),
  "apps/web/.dev.vars.example must document only a placeholder narrative result token."
);

for (const file of worktreeFiles.filter(
  (candidate) =>
    candidate.endsWith(".md") &&
    !candidate.startsWith("cc_state/") &&
    existsSync(resolve(root, candidate))
)) {
  const markdown = readFileSync(resolve(root, file), "utf8");
  const links = markdown.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))/g);
  for (const match of links) {
    const target = match[1] ?? match[2];
    if (!target || /^(?:[a-z]+:|#)/i.test(target)) continue;
    const localPath = decodeURIComponent(target.split("#", 1)[0]);
    assert(
      existsSync(resolve(root, dirname(file), localPath)),
      `${file} links to missing local file ${target}.`
    );
  }
}

// The page may talk only to its own origin and may not be framed.
const pagePolicy = /Content-Security-Policy:\s*(.+)/.exec(
  readFileSync(resolve(root, "apps/web/public/_headers"), "utf8")
)?.[1] ?? "";
for (const directive of [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'"
]) {
  assert(
    pagePolicy.split(";").some((entry) => entry.trim() === directive),
    `apps/web/public/_headers must keep the policy "${directive}".`
  );
}

const dashboardImage = readFileSync(resolve(root, "docs/assets/dashboard.png"));
assert(
  dashboardImage.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  "docs/assets/dashboard.png must contain PNG bytes."
);

const mapkitConfig = JSON.parse(
  readFileSync(resolve(root, "apps/web/src/coast/mapkit-config.json"), "utf8")
);
assert(
  mapkitConfig.domain === "" && mapkitConfig.token === "",
  "apps/web/src/coast/mapkit-config.json must stay empty in Git; supply SURF_MAPKIT_DOMAIN and SURF_MAPKIT_TOKEN at build time."
);

for (const file of trackedFiles.filter(
  (candidate) =>
    candidate.startsWith("apps/web/src/") || candidate.startsWith("apps/web/worker/")
)) {
  if (!existsSync(resolve(root, file))) continue;
  const contents = readFileSync(resolve(root, file), "utf8");
  assert(
    !/surf\.alexlee\.ai/i.test(contents),
    `${file} hardcodes an owner deployment hostname; derive origins dynamically or configure at build time.`
  );
}

for (const file of worktreeFiles.filter(
  (candidate) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(candidate) &&
    existsSync(resolve(root, candidate))
)) {
  const workflow = readFileSync(resolve(root, file), "utf8");
  for (const match of workflow.matchAll(/^\s*uses:\s*([^\s#]+)/gm)) {
    const action = match[1];
    if (action?.startsWith("./")) continue;
    assert(
      /@[0-9a-f]{40}$/i.test(action ?? ""),
      `${file} must pin third-party action ${action ?? "<unknown>"} to a full commit SHA.`
    );
  }
}

for (const file of worktreeFiles.filter(
  (candidate) =>
    /(?:\.md|\.env\.example|\.dev\.vars\.example)$/.test(candidate) && existsSync(resolve(root, candidate))
)) {
  const owner = /\/Users\/(?!YOU\/|Shared\/)[A-Za-z0-9._-]+\//.exec(readFileSync(resolve(root, file), "utf8"));
  assert(!owner, `${file} contains the personal path ${owner?.[0]}; write /Users/YOU/ instead.`);
}

const portableFiles = [...new Set([
  ".env.example",
  "apps/web/wrangler.jsonc",
  "apps/web/scripts/smoke-cloudflare.mjs",
  "scripts/cf-deploy.mjs",
  ...trackedFiles.filter(
    (file) => /(^|\/)wrangler[^/]*\.(jsonc|json|toml)$/i.test(file) || file.endsWith(".sql")
  )
])];
const forbiddenPatterns = [
  {
    pattern: /\b[0-9a-f]{32}\b/i,
    description: "a Cloudflare account or KV namespace ID"
  },
  {
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i,
    description: "a Cloudflare resource UUID"
  },
  {
    pattern: /https:\/\/(?!your-worker\.)[^\s"']+\.workers\.dev/i,
    description: "a hard-coded workers.dev deployment URL"
  }
];
for (const file of portableFiles) {
  const contents = readFileSync(resolve(root, file), "utf8");
  for (const { pattern, description } of forbiddenPatterns) {
    assert(!pattern.test(contents), `${file} contains ${description}.`);
  }
}

for (const file of worktreeFiles.filter(
  (candidate) => candidate.endsWith(".mjs") && existsSync(resolve(root, candidate))
)) {
  try {
    execFileSync(process.execPath, ["--check", resolve(root, file)], { stdio: "pipe" });
  } catch {
    failures.push(`${file} does not pass node --check.`);
  }
}

if (failures.length > 0) {
  console.error("Cloudflare portability check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Repository configuration is portable and dependency/action versions are explicit.");
