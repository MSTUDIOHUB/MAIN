import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { isReadOnlyShellInspectionToolCall } = createTsModuleLoader()("src/lib/repetitionGuard.ts");

test("quoted alternatives remain a single search argument and every pipeline stage is inspected", () => {
  const inspect = command => isReadOnlyShellInspectionToolCall("run_command", { command });
  assert.equal(inspect('grep -n "include\\|remove" project.xml | head -60'), true);
  assert.equal(inspect("rg 'red|blue' src | wc -l"), true);
  assert.equal(inspect('grep "red|blue" file | tee copy'), false);
  assert.equal(inspect('find src -name "*.js" -o -name "*.ts" | sort'), true);
  assert.equal(inspect("ls src && echo --- && ls test"), true);
  assert.equal(inspect("ls src && printf 'next' && cat test/output.txt"), true);
  assert.equal(inspect('ls src 2>&1; echo "---"; ls test 2>&1'), true);
  assert.equal(inspect("ls src 1>&2 | head"), true);
  assert.equal(inspect("ls src 2>&1 > listing.log"), false);
  assert.equal(inspect("ls src 2>&1 | sort -o report"), false);
  assert.equal(inspect("sort 2>&1 -o report src"), false);
  assert.equal(inspect("ls src 2>&1 && mv src dst"), false);
  assert.equal(inspect("ls src 2>&1.log"), false);
  assert.equal(inspect('ls src 2>/dev/null || echo "missing"'), true);
  assert.equal(inspect("ls src 2>/dev/null 1> listing.log"), false);
  assert.equal(inspect("ls src 2>/dev/null.log"), false);
  assert.equal(inspect("find src 2>/dev/null -delete"), false);
  assert.equal(inspect("cat src 2>/dev/null || mv one two"), false);
  assert.equal(inspect("ls src && echo --- > output.txt && ls test"), false);
  assert.equal(inspect("ls src && echo --- && mv a b"), false);
  assert.equal(inspect("echo-helper list"), false);
  assert.equal(inspect("find src | sort -o output.txt"), false);
  assert.equal(inspect("find src | sort --output=output.txt"), false);
  assert.equal(inspect('grep "red|blue" file | head && mv a b'), false);
  assert.equal(inspect('grep "red|blue file'), false);
});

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

