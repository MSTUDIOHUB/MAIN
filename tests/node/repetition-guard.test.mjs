import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();

async function loadRepetitionGuardModule() {
  const sourcePath = path.join(workspaceRoot, "src/lib/repetitionGuard.ts");
  const source = await fs.readFile(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: sourcePath,
  }).outputText;

  const module = { exports: {} };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, require);
  return module.exports;
}

const {
  buildRepeatLoopArgsKey,
  formatRepeatLoopFatalMessage,
  formatRepeatLoopRecoveryMessage,
  formatTargetProgressLoopRecoveryMessage,
  getShellMutationTargetForLoopGuard,
  isReadOnlyShellInspectionToolCall,
  registerTargetProgressEventForLoopGuard,
  registerTargetProgressForLoopGuard,
  registerToolCallForRepeatGuard,
} = await loadRepetitionGuardModule();

test("read-only shell inspection includes safe find commands", () => {
  assert.equal(
    isReadOnlyShellInspectionToolCall("run_command", { command: "find . -maxdepth 2 -name package.json" }),
    true,
  );
});

test("shell commands with write or execution arguments are never classified as read-only", () => {
  for (const command of [
    "find . -delete",
    "find src -exec rm {} ;",
    "sort package.json -o src/unplanned.ts",
    "sed -n '1w src/unplanned.ts' package.json",
    "git diff --output=src/unplanned.patch",
    "git diff --ext-diff",
  ]) {
    assert.equal(
      isReadOnlyShellInspectionToolCall("run_command", { command }),
      false,
      command,
    );
  }
});

