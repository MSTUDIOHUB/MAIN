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

test("diagnostics refer to visible versioned lines and request only missing ranges", () => {
  const hints = correction(stateFor([{ message: "app.ts:5:1: failure\nother.ts:70:2: failure", cwd: "ui" }])).diagnosticSourceHints;
  const instruction = (materializedSourceCoverage, hasReadFile = true) =>
    providerModeInstruction({ payload: { mode: "validate" } }, "", {
      hasReadFile, hasMutation: true, validationCorrectionActive: true, workspaceKey: "/work",
      diagnosticSourceHints: hints, materializedSourceCoverage,
    });
  const files = [{ target: "/work/ui/app.ts", version: "current", windows: [{ startLine: 1, endLine: 5 }] },
    { target: "./ui/other.ts", version: "current", windows: [{ startLine: 69, endLine: 74 }] }];
  const visible = instruction(files);
  assert.match(visible, /Reuse the current source/);
  assert.doesNotMatch(visible, /Use read_file|startLine/);
  const partial = instruction([files[0], { ...files[1], windows: [{ startLine: 71, endLine: 100 }] }]);
  assert.match(partial, /"line":5,"visible":true/);
  assert.match(partial, /"line":70,"startLine":46/);
  assert.match(partial, /Use read_file only for relevant missing/);
  assert.doesNotMatch(instruction([{ ...files[0], version: "" }]), /Reuse the current source/);
  assert.doesNotMatch(instruction([], false), /Use read_file/);
  assert.match(visible, /do not authorize additional writes/);
});

test("unavailable checks follow the normalized command, directory, launcher state and reason", () => {
  const retry = load("src/lib/runtime-v2/validationRetry.ts");
  const { shellCommandIdentity } = load("src/lib/toolExecutionContract.ts");
  const message = "npm error Missing script: test";
  const state = stateFor([{ message, cwd: "/work" }]);
  const result = correction(state);
  assert.equal(result.failedValidationCwd, ".");
  const prompt = providerModeInstruction({ payload: { mode: "validate" } }, "", {
    ...result, hasReadFile: true, validationCorrectionActive: true,
  });
  assert.match(prompt, /unavailable in cwd "\."/);
  assert.match(prompt, /corrected authorized cwd/);
  const prior = state.events.at(-1);
  const same = (cwd, version) => retry.sameUnavailableValidation(state, prior, { command: "npm  test", cwd }, version);
  assert.equal(same("."), true);
  assert.equal(same("./ui"), false);
  assert.equal(same("/work/ui"), false);
  assert.equal(retry.sameUnavailableValidation(state, prior, { command: "npm run build" }), false);
  assert.notEqual(shellCommandIdentity("tool 'a  b'"), shellCommandIdentity("tool 'a b'"));
  assert.notEqual(shellCommandIdentity("tool a\\  b"), shellCommandIdentity("tool a\\ b"));
  const command = state.events[1].command.payload;
  command.projectValidationManifestVersion = "original";
  assert.equal(same("/work/.", "original"), true);
  assert.equal(same(".", "updated"), false);
  const evidence = { kind: "source", version: "original", target: "/work/package.json" };
  state.events.push({ type: "observation.recorded", run, sequence: 4, evidence });
  assert.equal(same("."), true);
  evidence.version = "new";
  assert.equal(same("."), false);
  assert.equal(correction(state).validationCommandUnavailable, false);
  evidence.target = "ui/package.json";
  assert.equal(same("."), true);
  state.events.push({ type: "tool.completed", run, sequence: 5, status: "failed", evidence: [],
    observedWorkspaceVersions: [{ target: "./package.json", previousVersion: "original", version: "updated" }] });
  assert.equal(same("."), false);
  state.events.pop();
  state.events.push({ type: "run.resumed", run, sequence: 5 });
  assert.equal(same("."), false);
  const changedReason = stateFor([{ message }, { message: "AssertionError: expected 7" }]);
  assert.deepEqual(retry.pendingValidationFailures(changedReason), [changedReason.events.at(-1)]);
  assert.equal(correction(changedReason).validationCommandUnavailable, false);
  const changedDirectory = stateFor([{ message }, { cwd: "ui", passed: true, message: "passed" }]);
  assert.equal(retry.pendingValidationFailures(changedDirectory).length, 1);
});

test("nested script locations point to the files already observed across package boundaries", () => {
  const root = { command: "pnpm run typecheck", message: [
    "> studio@1.0.0 typecheck /work/Audio Suite", "> check-all",
    "packages/video-template typecheck: src/audiogram/helpers.ts(44,26): error TS1804",
    "packages/video-template typecheck: src/audiogram/helpers.ts(44,30): error TS1804",
  ].join("\n") };
  const local = { command: "pnpm --filter @demo/desktop typecheck", message: [
    "> @demo/desktop@1.0.0 typecheck /work/Audio Suite/apps/desktop", "> tsc --noEmit",
    "src/components/PreviewInspector.tsx(942,44): error TS2304",
    "../../packages/video-template/src/audiogram/helpers.ts(44,26): error TS1804",
    "../../../outside.ts(1,2): error", "../node_modules/pkg/lib.ts(1,2): error",
    "> other@1.0.0 test /unrelated/path", "other.ts(5,4): error",
  ].join("\n") };
  const inspect = (...checks) => correction(stateFor(checks, "/work/Audio Suite"));
  const video = "packages/video-template/src/audiogram/helpers.ts";
  const desktop = "apps/desktop/src/components/PreviewInspector.tsx";
  assert.deepEqual(inspect(root).diagnosticSourceHints.map(h=>h.target), [video]);
  const latest = inspect(root,local);
  assert.deepEqual(latest.diagnosticSourceHints.map(h=>[h.target,h.line]), [[desktop,942],[video,44]]);
  assert.equal(latest.repeatedFailedValidations,0);
  assert.equal(inspect(root,local,local).repeatedFailedValidations,1);
  assert.equal(inspect(local,{...local,passed:true},local).repeatedFailedValidations,0);
  assert.equal(inspect(root,{...root,cwd:"tools"}).repeatedFailedValidations,0);
});

test("an empty nonzero command exit carries no positive observation or validation verdict", () => {
  const {commandFeedback} = load("src/store/runtimeV2/executionCommandEvidence.ts");
  const command = {kind:"execute_tool",phase:"observing",payload:{toolName:"run_command",arguments:{command:"probe status"}}};
  const receipt = {type:"tool.completed",status:"failed",failureKind:"execution_failed",failureReasonCode:"command_exit_nonzero"};
  const ports = {context:{turnId:"turn"},get:()=>({})};
  const empty = {exitCode:1,success:false,stdout:"",stderr:""};
  assert.match(commandFeedback(ports,command,receipt,empty),/without diagnostic output/);
  assert.doesNotMatch(commandFeedback(ports,command,receipt,{...empty,stderr:"permission denied"}),/without diagnostic output/);
  assert.equal(receipt.status,"failed");
});

test("a silent socket exit is inconclusive, preserves the process failure and never masks a denial", async () => {
  const { beginCommandObservation, commandFeedback } = load("src/store/runtimeV2/executionCommandEvidence.ts");
  const { runtimeV2ToolOutcomePresentation } = load("src/store/runtimeV2/toolOutcomePresentation.ts");
  const command = { kind: "execute_tool", phase: "observing",
    payload: { toolName: "run_command", arguments: { command: "lsof -nP -i :1420" } } };
  const ports = { context: { turnId: "turn", runWorkspace: "/sandbox" }, get: () => ({}) };
  const receipt = { type: "tool.completed", status: "failed", failureKind: "execution_failed",
    failureReasonCode: "command_exit_nonzero", evidence: [] };
  const empty = { exitCode: 1, success: false, stdout: "", stderr: "" };
  const finish = await beginCommandObservation(ports, command);
  const result = await finish(receipt, empty);
  assert.deepEqual(result.commandObservation, { kind: "inconclusive", reason: "empty_socket_probe" });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.evidence, []);
  assert.match(commandFeedback(ports, command, result, empty), /readiness is unknown/);
  const card = runtimeV2ToolOutcomePresentation(result, "zh");
  assert.equal(card.toolOutcome, "failed");
  assert.match(card.message, /退出码为 1/);
  for (const other of [{ stderr: "Operation not permitted" }, { timedOut: true }, { exitCode: 2 }, { truncated: true }]) {
    assert.equal(await finish(receipt, { ...empty, ...other }), receipt);
  }
});

test("an investigation never prompts for a repair or a write contract after a baseline failure", () => {
  const instruction = providerModeInstruction({payload:{mode:"execute",automaticDelegation:true,
    remainingSubagentCapacity:2}}, "", {investigationOnly:true,hasMutation:false,validationCorrectionActive:true});
  assert.match(instruction,/permits no workspace edits/);
  assert.doesNotMatch(instruction,/Re-verify after the correction|Staged edits require/);
});
