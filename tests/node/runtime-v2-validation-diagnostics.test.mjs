import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { deriveRuntimeV2ValidationCorrectionWindow: correction } = load("src/store/runtimeV2/executionValidationCorrection.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const run = { turnId: "turn", sessionKey: "session", sessionEpoch: "epoch", runId: "run", attemptId: "1" };

function stateFor(checks, workspace = "/work") {
  const events = [];
  const emit = (type, args) => events.push({ type, sequence: events.length + 1, eventId: "event-" + events.length, run, ...args });
  emit("tool.completed", { idempotencyKey: "edit", effectKind: "workspace_change", status: "succeeded",
    evidence: [{ kind: "mutation", id: "source", target: "src/app.ts", previousVersion: "old", version: "current" }] });
  for (const { message, command = "npm test", cwd = ".", passed = false, failureKind = "execution_failed" } of checks) {
    const idempotencyKey = "validation-" + events.length;
    emit("command.scheduled", { command: { run, kind: "execute_validation", idempotencyKey, payload: {
      toolName: "run_command", arguments: { command, cwd },
    } } });
    emit("validation.completed", { idempotencyKey, passed, failureKind: passed ? undefined : failureKind,
      evidence: [], presentation: { toolName: "run_command", target: command, message } });
  }
  return { events, run: { identity: run }, strategy: "execute", turn: { ...run, workspaceKey: workspace },
    objective: { acceptanceCriteria: [] } };
}

test("typed diagnostics across language toolchains point to current workspace source lines", () => {
  for (const [message, target, line, workspace] of [
    ["--> src/main.rs:10:2", "src/main.rs", 10],
    ["./cmd/example.go:18:12: invalid operation", "cmd/example.go", 18],
    ["client/app.ts(90,7): error TS2304: Cannot find name 'x'.", "client/app.ts", 90],
    ["src/lib.cs(70,2,70,5): error CS0001: Test", "src/lib.cs", 70],
    ["C:\\code\\My Project\\app.cs(31,8): error CS0103", "My Project/app.cs", 31, "C:\\code"],
    ["src/Main.java:5: error: incompatible types", "src/Main.java", 5],
    ["[ERROR] /work/java/App.java:[8,10] cannot find symbol", "java/App.java", 8],
    ["src/foo.c:11:17: error: expected ';'", "src/foo.c", 11],
    ["\x1b[31m../outside.cpp:7: error\x1b[0m\nlib/foo.cpp:120:4: error: undeclared", "lib/foo.cpp", 120],
    ["at run (/work/lib/space name.js:21:4)", "lib/space name.js", 21],
    ["AssertionError\n  File \"/work/tests/run.py\", line 10, in test\n  File \"/work/src/main.py\", line 20, in run", "src/main.py", 20],
  ]) {
    const result = correction(stateFor([{ message }], workspace));
    assert.equal(result.validationCommandUnavailable, false, message);
    assert.deepEqual(result.diagnosticSourceHints[0], { target, line, startLine: Math.max(1, line - 24), endLine: line + 24 }, message);
  }
});

test("source hints honor the invoked cwd and reject unrelated paths, URLs, control text and duplicate lines", () => {
  const message = [
    "exitCode: 1", "https://a.test/log.ts:8:1", "/private/tmp/foreign.ts:9:1", "../stale.cpp:9:4",
    "node_modules/example/index.js:7:5", 'File "<string>", line 5', "src/foo.ts:0:5",
    "src/foo.ts(3,2): error TS123", "./src/foo.ts:3:4: repeated", "/work/app/src/foo.ts:3:2",
  ].join("\n");
  const result = correction(stateFor([{ message, cwd: "app" }]));
  assert.deepEqual(result.diagnosticSourceHints.map(h => h.target), ["app/src/foo.ts"]);
});

test("unavailable commands are distinct from missing imports and from ordinary failures without a location", () => {
  for (const message of ["npm error Missing script: build", "sh: 1: pytest: not found", "zsh: command not found: swift",
    "python3: No module named pytest", "error: unexpected argument '--invalid' found", "error: unknown option '--bogus'",
    "No .NET SDKs were found.", "spawn npm ENOENT", "'foo' is not recognized as an internal or external command"]) {
    assert.equal(correction(stateFor([{ message }])).validationCommandUnavailable, true, message);
  }
  for (const message of ["exitCode: 1", "Expected 'command not found' to equal 'OK'", "Test failed: expected 3, received 5",
    "undefined reference to 'foo'", "AssertionError: missing script: expected", "panic: runtime error: divide by zero"]) {
    const result = correction(stateFor([{ message }]));
    assert.equal(result.active, true);
    assert.equal(result.validationCommandUnavailable, false, message);
    assert.equal(!!result.validationDependencyMissing, false, message);
  }
  for (const message of ["ModuleNotFoundError: No module named 'math_tools'", "Error: Cannot find module 'validator'",
    "foo.ts(5,7): error TS2307: Cannot find module 'foo'", "error: failed to get `bar` as a dependency of package `baz`"]) {
    const result = correction(stateFor([{ message }]));
    assert.equal(result.validationDependencyMissing, true, message);
    assert.equal(result.validationCommandUnavailable, false, message);
  }
});

test("newer unrelated passes and unavailable commands do not erase actionable failures", () => {
  const result = correction(stateFor([
    { command: "npm test", message: "tests/old.ts:9:1: failure" },
    { command: "npm run build", message: "src/a.ts(16,3): error TS1234" },
    { command: "npm run lint", message: "done", passed: true },
    { command: "npm run verify", message: "npm error Missing script: verify" },
  ]));
  assert.equal(result.active, true);
  assert.equal(result.failedValidationCommand, "npm run build");
  assert.equal(result.validationCommandUnavailable, false);
  assert.equal(result.diagnosticSourceHints[0].line, 16);
  const prompt = providerModeInstruction({ payload: { mode: "validate" } }, "", {
    hasReadFile: true, hasMutation: true, validationCorrectionActive: true,
    diagnosticSourceHints: result.diagnosticSourceHints, failedValidationCommand: result.failedValidationCommand,
  });
  assert.match(prompt, /src\/a\.ts/);
  assert.match(prompt, /npm run build/);
  assert.match(prompt, /safe reads remain available/);
  assert.equal(correction(stateFor([
    { command: "npm test", message: "tests/app.ts:1:3: error" },
    { command: "npm test", passed: true, message: "OK" },
  ])).active, false);
});
