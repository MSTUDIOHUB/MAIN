import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const loadTs = createTsModuleLoader();
const { inspectExternalSkillCompatibility } = loadTs(
  path.join(process.cwd(), "src/lib/externalSkillCompatibility.ts"),
);

test("pure markdown and reference skills are classified as fully compatible", () => {
  const report = inspectExternalSkillCompatibility({
    content: [
      "---",
      "name: code-guidelines",
      "description: Repository review standards.",
      "---",
      "Read `references/checklist.md` before finishing.",
    ].join("\n"),
    supportingFiles: ["/home/user/.codex/skills/code-guidelines/references/checklist.md"],
  });
  assert.equal(report.level, "full");
  assert.equal(report.hasScripts, false);
  assert.deepEqual(report.traits, []);
  assert.deepEqual(report.unsupportedFrontmatterKeys, []);
});

test("skills bundling scripts require workspace shell execution", () => {
  const byFile = inspectExternalSkillCompatibility({
    content: "---\nname: skill-installer\ndescription: Install skills\n---\nFollow instructions.",
    supportingFiles: ["/home/user/.codex/skills/custom/scripts/install.py"],
  });
  assert.equal(byFile.level, "workspace_scripts");
  assert.equal(byFile.hasScripts, true);
  assert.deepEqual(byFile.traits, ["scripts"]);

  const byCommand = inspectExternalSkillCompatibility({
    content: "---\nname: db-helper\n---\nRun `python3 scripts/migrate.py` inside the project.",
    supportingFiles: [],
  });
  assert.equal(byCommand.level, "workspace_scripts");
  assert.equal(byCommand.hasScripts, true);
});

test("Claude host frontmatter and inline shell preprocessing mark partial compatibility", () => {
  const report = inspectExternalSkillCompatibility({
    content: [
      "---",
      "name: pr-helper",
      "description: Summarize git diff.",
      "allowed-tools: Bash(git *)",
      "context: fork",
      "---",
      "Current branch: !`git branch --show-current`",
      "Load `${CLAUDE_SKILL_DIR}/references/style.md`.",
    ].join("\n"),
    supportingFiles: [],
  });
  assert.equal(report.level, "partial_host");
  assert.equal(report.hasScripts, false);
  assert.deepEqual(report.unsupportedFrontmatterKeys, ["allowed-tools", "context"]);
  assert.deepEqual(report.traits, ["host_frontmatter", "dynamic_preprocess"]);
});

test("Codex MCP dependencies and Antigravity host tools mark partial compatibility", () => {
  const codexMcp = inspectExternalSkillCompatibility({
    content: "---\nname: linear-sync\n---\nManage Linear tickets.",
    openaiYaml: "dependencies:\n  mcp_servers:\n    - linear\n",
  });
  assert.equal(codexMcp.level, "partial_host");
  assert.deepEqual(codexMcp.traits, ["mcp_dependency"]);

  const hostToolSkill = inspectExternalSkillCompatibility({
    content: "---\nname: drive-exporter\n---\nCall gsheets and save_skill to export the report.",
  });
  assert.equal(hostToolSkill.level, "partial_host");
  assert.deepEqual(hostToolSkill.traits, ["host_tools"]);
});
