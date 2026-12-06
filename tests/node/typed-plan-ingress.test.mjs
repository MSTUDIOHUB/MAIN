import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const workspaceRoot = process.cwd();

test("production Plan prompts cannot regress to legacy Markdown authority", () => {
  const promptFiles = [
    path.join(workspaceRoot, "src/lib/systemPrompt.ts"),
    path.join(workspaceRoot, "src/store/submitPromptContext.ts"),
    path.join(workspaceRoot, "src/store/runtimeV2/planRunner.ts"),
    path.join(workspaceRoot, "src/store/runtimeV2/workPlanAdapter.ts"),
  ];
  const promptSource = promptFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  assert.doesNotMatch(promptSource, /<proposed_plan>/i);
  assert.equal(fs.existsSync(path.join(workspaceRoot, "src/lib/orchestrator.ts")), false);
  const legacyDirectory = path.join(workspaceRoot, "src/lib/orchestrator");
  assert.equal(
    fs.existsSync(legacyDirectory) && fs.readdirSync(legacyDirectory, {
      recursive: true,
      withFileTypes: true,
    }).some((entry) => entry.isFile()),
    false,
  );
});
