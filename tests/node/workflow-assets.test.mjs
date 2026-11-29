import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import {
  buildPlanCompletionHookResponse,
  parsePlanTasks,
} from "../../scripts/plan_completion_check.mjs";

const workspaceRoot = process.cwd();

test("plan templates and workflow assets exist", async () => {
  const requiredFiles = [
    ".MAIN/hooks.json",
    ".MAIN/templates/intent/intent_analysis.md",
    ".MAIN/templates/plan/requirements.md",
    ".MAIN/templates/plan/design.md",
    ".MAIN/templates/plan/tasks.md",
    ".MAIN/templates/plan/bugfix.md",
  ];

  await Promise.all(
    requiredFiles.map(async (relativePath) => {
      const absolutePath = path.join(workspaceRoot, relativePath);
      const content = await fs.readFile(absolutePath, "utf8");
      assert.ok(content.trim().length > 0, `${relativePath} should not be empty`);
    }),
  );
});

test("runtime foundation validation assets are wired", async () => {
  const packageJson = JSON.parse(await fs.readFile(path.join(workspaceRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts?.lint, "tsc --noEmit");

  const benchmarkCategories = ["bugfix", "refactor", "planning", "long_horizon"];
  await Promise.all(
    benchmarkCategories.map(async (category) => {
      const directory = path.join(workspaceRoot, "benchmark", category);
      const entries = await fs.readdir(directory);
      const jsonCases = entries.filter((entry) => entry.endsWith(".json"));
      assert.ok(jsonCases.length > 0, `benchmark/${category} should include at least one eval case`);
      const sample = JSON.parse(await fs.readFile(path.join(directory, jsonCases[0]), "utf8"));
      assert.equal(sample.category, category);
      assert.equal(sample.schemaVersion, 1);
      assert.ok(Array.isArray(sample.trace) && sample.trace.length > 0);
      assert.equal(typeof sample.expect, "object");
      for (const [index, record] of sample.trace.entries()) {
        for (const field of ["sequence", "attempt", "eventName", "success", "resultKind", "latencyMs"]) {
          assert.ok(Object.hasOwn(record, field), `${jsonCases[0]} trace[${index}] should include ${field}`);
        }
      }
      for (const derivedField of ["success", "retries", "hallucinations", "latencyMs", "toolCalls"]) {
        assert.equal(
          Object.hasOwn(sample, derivedField),
          false,
          `${jsonCases[0]} must not supply derived metric ${derivedField}`,
        );
      }
    }),
  );
});

test("plan templates explicitly support data-analysis planning semantics", async () => {
  const requirements = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/requirements.md"), "utf8");
  const design = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/design.md"), "utf8");
  const tasks = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/tasks.md"), "utf8");

  assert.match(requirements, /数据分析/);
  assert.match(requirements, /指标口径/);
  assert.match(design, /分析方法/);
  assert.match(design, /报表结构/);
  assert.match(tasks, /查询/);
  assert.match(tasks, /Markdown 报告/);
});

test("plan templates include alternative tradeoffs, scope check, file structure, and systematic debugging guardrails", async () => {
  const design = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/design.md"), "utf8");
  const tasks = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/tasks.md"), "utf8");
  const bugfix = await fs.readFile(path.join(workspaceRoot, ".MAIN/templates/plan/bugfix.md"), "utf8");

  assert.match(design, /备选方案与取舍/);
  assert.match(design, /Scope Check/);
  assert.match(design, /File Structure/);
  assert.match(tasks, /显式前置依赖/);
  assert.match(tasks, /验证：/);
  assert.match(bugfix, /根因假设与证据链/);
  assert.match(bugfix, /三振熔断约定/);
});

test("parsePlanTasks extracts checkbox tasks", () => {
  const tasks = parsePlanTasks([
    "# Tasks",
    "",
    "- [x] 第一项",
    "- [ ] 第二项",
  ].join("\n"));

  assert.deepEqual(tasks.map((task) => task.status), ["completed", "pending"]);
  assert.equal(tasks[1].text, "第二项");
});

test("completion hook reminds the model when tasks remain", async () => {
  const response = await buildPlanCompletionHookResponse(
    {
      workflowMode: "plan",
      workspace: workspaceRoot,
      toolName: "write_file",
      toolArgs: { path: "src/App.tsx" },
      isError: false,
    },
    {
      readFile: async () => [
        "# Tasks",
        "",
        "- [x] 已完成任务",
        "- [ ] 剩余任务",
      ].join("\n"),
    },
  );

  assert.ok(response);
  assert.match(response.additionalContext[0], /unfinished checkbox tasks/);
  assert.match(response.additionalContext[1], /剩余任务/);
});

test("completion hook switches to finalization guidance when tasks are done", async () => {
  const response = await buildPlanCompletionHookResponse(
    {
      workflowMode: "plan",
      workspace: workspaceRoot,
      toolName: "write_file",
      toolArgs: { path: "src/App.tsx" },
      isError: false,
    },
    {
      readFile: async () => [
        "# Tasks",
        "",
        "- [x] 第一项",
        "- [x] 第二项",
      ].join("\n"),
    },
  );

  assert.ok(response);
  assert.match(response.additionalContext[0], /all checkbox tasks/);
  assert.match(response.additionalContext[1], /verify the implemented result/);
});

test("desktop release workflow publishes Apple Silicon and Windows updater manifests and signatures", async () => {
  const workflow = await fs.readFile(path.join(workspaceRoot, ".github/workflows/build-desktop.yml"), "utf8");

  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY/);
  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD/);
  assert.match(workflow, /latest\.json/);
  assert.match(workflow, /test "\$\(uname -m\)" = arm64/);
  assert.match(workflow, /macOS_apple_silicon\.zip/);
  assert.doesNotMatch(workflow, /darwin[-_]x86_64|x86_64-apple-darwin|universal-apple-darwin|darwin-x64|macOS_universal/);
  assert.doesNotMatch(workflow, /release-assets\/\*\.zip|release-assets\/\*_updater_\*/);
  assert.match(workflow, /darwin-aarch64/);
  assert.match(workflow, /windows-x86_64/);
  assert.doesNotMatch(workflow, /release-assets\/SHA256SUMS/);
});
