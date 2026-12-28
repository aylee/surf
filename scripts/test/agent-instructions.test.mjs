import assert from "node:assert/strict";
import test from "node:test";
import { addsAgentInstructions } from "../lib/agent-instructions.mjs";

test("additional instructions cannot bypass the single root guide", () => {
  for (const path of [
    "packages/db/AGENTS.md", "nested/CLAUDE.md", "AGENTS.override.md", "CLAUDE.local.md",
    "GEMINI.md", ".agents/skills/forecast/SKILL.md", ".claude/rules/ui.md",
    ".cursorrules", ".cursor/rules/forecast.mdc", ".github/copilot-instructions.md",
    ".github/instructions/ui.instructions.md", ".github/agents/forecast.agent.md",
    ".github/prompts/forecast.prompt.md"
  ]) assert.equal(addsAgentInstructions(path), true, path);
});

test("the root guide, import shim and human references remain available", () => {
  for (const path of [
    "AGENTS.md", "CLAUDE.md", "docs/public-api.md", "docs/field-agent.md",
    ".github/PULL_REQUEST_TEMPLATE.md", ".github/ISSUE_TEMPLATE/bug_report.yml",
    ".github/instructions/README.md", ".claude/settings.local.json"
  ]) assert.equal(addsAgentInstructions(path), false, path);
});
