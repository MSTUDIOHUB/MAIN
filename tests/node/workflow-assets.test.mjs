import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import {
  buildPlanCompletionHookResponse,
  parsePlanTasks,
} from "../../scripts/plan_completion_check.mjs";

const workspaceRoot = process.cwd();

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
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(workflow, /release_repo = os\.environ\["GITHUB_REPOSITORY"\]/);
  assert.match(workflow, /--repo "\$GITHUB_REPOSITORY"\s+\\\n\s+--target "\$GITHUB_SHA"/);
  assert.equal(workflow.match(/gh release create/g)?.length, 1);
  assert.doesNotMatch(workflow, /MAIN-Releases|MAIN-UpdateFeed|PUBLIC_RELEASES_TOKEN/);
});
