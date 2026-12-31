import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { deriveRuntimeV2ValidationCorrectionWindow: correction } = load("src/store/runtime/executionValidationCorrection.ts");
const { providerModeInstruction } = load("src/store/runtime/executionProviderInstruction.ts");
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
  const retry = load("src/lib/runtime/validationRetry.ts");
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
  const {commandFeedback} = load("src/store/runtime/executionCommandEvidence.ts");
  const command = {kind:"execute_tool",phase:"observing",payload:{toolName:"run_command",arguments:{command:"probe status"}}};
  const receipt = {type:"tool.completed",status:"failed",failureKind:"execution_failed",failureReasonCode:"command_exit_nonzero"};
  const ports = {context:{turnId:"turn"},get:()=>({})};
  const empty = {exitCode:1,success:false,stdout:"",stderr:""};
  assert.match(commandFeedback(ports,command,receipt,empty),/without diagnostic output/);
  assert.doesNotMatch(commandFeedback(ports,command,receipt,{...empty,stderr:"permission denied"}),/without diagnostic output/);
  assert.equal(receipt.status,"failed");
});

test("a silent socket exit is inconclusive, preserves the process failure and never masks a denial", async () => {
  const { beginCommandObservation, commandFeedback } = load("src/store/runtime/executionCommandEvidence.ts");
  const { runtimeV2ToolOutcomePresentation } = load("src/store/runtime/toolOutcomePresentation.ts");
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

test("extractValidationDiagnostics extracts multi-toolchain codes, line-independent signatures, and honors maxEntries", () => {
  const { extractValidationDiagnostics, diagnosticSourceHints } = load("src/lib/runtime/validationDiagnostics.ts");
  const tscStandard = extractValidationDiagnostics(
    "client/app.ts(90,7): error TS2304: Cannot find name 'x'.",
    "/work",
    ".",
  );
  const tscPrettyShifted = extractValidationDiagnostics(
    "client/app.ts:104:12 - error TS2304: Cannot find name 'x'.",
    "/work",
    ".",
  );
  assert.equal(tscStandard.length, 1);
  assert.equal(tscStandard[0].target, "client/app.ts");
  assert.equal(tscStandard[0].line, 90);
  assert.equal(tscStandard[0].code, "TS2304");
  assert.equal(tscStandard[0].summary, "Cannot find name 'x'.");
  assert.equal(tscPrettyShifted[0].line, 104);
  assert.equal(tscStandard[0].signature, tscPrettyShifted[0].signature);

  const rustShort = extractValidationDiagnostics(
    "src/main.rs:10:2: error[E0308]: mismatched types",
    "/work",
    ".",
  );
  const rustMultiline = extractValidationDiagnostics(
    "error[E0308]: mismatched types\n  --> src/main.rs:25:4\n   |\n25 | let x: i32 = \"a\";",
    "/work",
    ".",
  );
  assert.equal(rustMultiline[0].target, "src/main.rs");
  assert.equal(rustMultiline[0].line, 25);
  assert.equal(rustMultiline[0].code, "E0308");
  assert.equal(rustMultiline[0].signature, rustShort[0].signature);

  const multi = extractValidationDiagnostics([
    "src/lib.cs(70,2,70,5): error CS0001: Test",
    "./cmd/example.go:18:12: invalid operation",
    "src/foo.c:11:17: warning: unused variable 'x' [-Wunused-variable]",
    "src/app.cs(31,8): error CS0103",
  ].join("\n"), "/work", ".");
  assert.deepEqual(multi.map(e => [e.target, e.line, e.code]), [
    ["src/lib.cs", 70, "CS0001"],
    ["cmd/example.go", 18, undefined],
    ["src/foo.c", 11, "-Wunused-variable"],
    ["src/app.cs", 31, "CS0103"],
  ]);
  assert.equal(extractValidationDiagnostics(
    Array.from({ length: 20 }, (_, i) => `src/f.ts(${i + 1},1): error TS2304: missing ${i}`).join("\n"),
    "/work",
    ".",
    5,
  ).length, 5);
  assert.equal(diagnosticSourceHints(
    Array.from({ length: 20 }, (_, i) => `src/f.ts(${i + 1},1): error TS2304: missing ${i}`).join("\n"),
    "/work",
    ".",
  ).length, 12);
});

test("computeValidationDiagnosticDelta performs two-pass multiset matching and preserves count invariants", () => {
  const { extractValidationDiagnostics, computeValidationDiagnosticDelta } = load("src/lib/runtime/validationDiagnostics.ts");
  const prevMsg = [
    "src/a.ts(10,5): error TS2304: Cannot find name 'a'.",
    "src/a.ts(20,5): error TS2304: Cannot find name 'b'.",
    "src/a.ts(30,5): error TS2304: Cannot find name 'b'.",
    "src/b.ts(4,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(8,1): error TS2322: Type 'boolean' is not assignable to type 'number'.",
    "src/c.ts(12,3): error TS2551: Property 'foo' does not exist.",
    "src/d.ts(15,2): error TS1005: ';' expected.",
  ].join("\n");
  const currMsg = [
    "src/a.ts(14,5): error TS2304: Cannot find name 'a'.", // shifted 10 -> 14
    "src/a.ts(30,5): error TS2304: Cannot find name 'b'.", // exact at 30 (20 fixed!)
    "src/b.ts(11,1): error TS2322: Type 'boolean' is not assignable to type 'number'.", // shifted 8 -> 11
  ].join("\n");
  const prev = extractValidationDiagnostics(prevMsg, "/work", ".");
  const curr = extractValidationDiagnostics(currMsg, "/work", ".");
  const delta = computeValidationDiagnosticDelta(prev, curr, {
    hasPrevious: true, previousSequence: 2, currentSequence: 5,
  });
  assert.deepEqual(delta, {
    hasPrevious: true,
    previousSequence: 2,
    currentSequence: 5,
    previousCount: 7,
    currentCount: 3,
    fixedCount: 4,
    newCount: 0,
    persistedCount: 3,
    remainingCount: 3,
  });
  assert.equal(delta.remainingCount, delta.currentCount);
  assert.equal(delta.currentCount, delta.persistedCount + delta.newCount);
  assert.equal(delta.previousCount - delta.fixedCount + delta.newCount, delta.remainingCount);

  const regression = computeValidationDiagnosticDelta(curr, [
    curr[0],
    { target: "src/e.ts", line: 3, code: "TS2304", summary: "Cannot find name 'z'.", signature: "TS2304|Cannot find name 'z'." },
  ], { hasPrevious: true, previousSequence: 5, currentSequence: 8 });
  assert.deepEqual(regression, {
    hasPrevious: true,
    previousSequence: 5,
    currentSequence: 8,
    previousCount: 3,
    currentCount: 2,
    fixedCount: 2,
    newCount: 1,
    persistedCount: 1,
    remainingCount: 2,
  });
  assert.equal(regression.previousCount - regression.fixedCount + regression.newCount, regression.remainingCount);

  const firstRun = computeValidationDiagnosticDelta([], curr, { hasPrevious: false, currentSequence: 2 });
  assert.deepEqual(firstRun, {
    hasPrevious: false,
    previousSequence: null,
    currentSequence: 2,
    previousCount: 0,
    currentCount: 3,
    fixedCount: 0,
    newCount: 3,
    persistedCount: 0,
    remainingCount: 3,
  });
});

test("deriveRuntimeV2ValidationDiagnosticDelta tracks 7->3 progress, regressions, pass clearing, and validator isolation", () => {
  const { deriveRuntimeV2ValidationDiagnosticDelta, formatValidationDiagnosticDelta } =
    load("src/lib/runtime/validationDiagnosticDelta.ts");
  const { buildRuntimeV2DecisionInstruction } = load("src/store/runtime/executionNextRequestBudget.ts");
  const { buildRuntimeV2ContextPreparedEvent } = load("src/store/runtime/executionProviderRequestTelemetry.ts");

  const sevenErrors = Array.from({ length: 7 }, (_, i) =>
    `src/app.ts(${(i + 1) * 10},5): error TS2304: Cannot find name 'v${i}'.`).join("\n");
  const threeShifted = [
    "src/app.ts(14,5): error TS2304: Cannot find name 'v0'.",
    "src/app.ts(35,5): error TS2304: Cannot find name 'v2'.",
    "src/app.ts(75,5): error TS2304: Cannot find name 'v6'.",
  ].join("\n");
  const regressed = [
    "src/app.ts(14,5): error TS2304: Cannot find name 'v0'.",
    "src/app.ts(90,2): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/other.ts(5,1): error TS2304: Cannot find name 'extra'.",
  ].join("\n");

  const state = stateFor([
    { command: "npm run typecheck", message: sevenErrors },
    // Unrelated passing/failing/unavailable commands and reused runs must not interfere.
    { command: "npm run lint", message: "src/lint.ts:1:1: lint error" },
    { command: "npm run typecheck", cwd: "packages/sub", message: "src/sub.ts(1,1): error TS1005: ';' expected." },
    { command: "npm run typecheck", message: "npm error Missing script: typecheck" },
    { command: "npm run typecheck", message: threeShifted },
    { command: "npm run typecheck", message: regressed },
    { command: "npm run typecheck", passed: true, message: "OK" },
  ]);
  const validations = state.events.filter(e => e.type === "validation.completed");
  // Inject a reused validation and a foreign-run validation before the 7->3 attempt to verify both are ignored.
  const firstTypecheck = validations[0];
  const threeEvent = validations[4];
  const regressedEvent = validations[5];
  const passedEvent = validations[6];

  const stateWithNoise = {
    ...state,
    events: state.events.flatMap(e => e === threeEvent ? [
      { ...e, sequence: e.sequence - 0.5, reusedValidationEventId: firstTypecheck.eventId },
      { ...firstTypecheck, sequence: e.sequence - 0.25, run: { ...run, attemptId: "other" },
        presentation: { ...firstTypecheck.presentation, message: "src/wrong.ts(1,1): error TS9999: stale" } },
      e,
    ] : [e]),
  };

  // First attempt has no previous comparable attempt.
  const firstDelta = deriveRuntimeV2ValidationDiagnosticDelta(stateWithNoise, firstTypecheck);
  assert.equal(firstDelta.hasPrevious, false);
  assert.equal(firstDelta.remainingCount, 7);
  assert.equal(formatValidationDiagnosticDelta(firstDelta, "en"), undefined);
  assert.equal(formatValidationDiagnosticDelta(firstDelta, "zh"), undefined);

  // 7 -> 3 reduction across intervening edit/noise/other commands.
  const reducedDelta = deriveRuntimeV2ValidationDiagnosticDelta(stateWithNoise, threeEvent);
  assert.deepEqual(reducedDelta, {
    hasPrevious: true,
    previousSequence: firstTypecheck.sequence,
    currentSequence: threeEvent.sequence,
    previousCount: 7,
    currentCount: 3,
    fixedCount: 4,
    newCount: 0,
    persistedCount: 3,
    remainingCount: 3,
  });
  assert.equal(formatValidationDiagnosticDelta(reducedDelta, "en"), "3 remaining (4 fixed, 0 new)");
  assert.equal(formatValidationDiagnosticDelta(reducedDelta, "zh"), "剩余 3 项（已修复 4，新增 0）");

  // 3 -> 3 with 2 fixed and 2 new errors (regression).
  const regressedDelta = deriveRuntimeV2ValidationDiagnosticDelta(stateWithNoise, regressedEvent);
  assert.deepEqual(regressedDelta, {
    hasPrevious: true,
    previousSequence: threeEvent.sequence,
    currentSequence: regressedEvent.sequence,
    previousCount: 3,
    currentCount: 3,
    fixedCount: 2,
    newCount: 2,
    persistedCount: 1,
    remainingCount: 3,
  });

  // Pass clearing prior 3 errors.
  const clearedDelta = deriveRuntimeV2ValidationDiagnosticDelta(stateWithNoise, passedEvent);
  assert.deepEqual(clearedDelta, {
    hasPrevious: true,
    previousSequence: regressedEvent.sequence,
    currentSequence: passedEvent.sequence,
    previousCount: 3,
    currentCount: 0,
    fixedCount: 3,
    newCount: 0,
    persistedCount: 0,
    remainingCount: 0,
  });
  assert.equal(formatValidationDiagnosticDelta(clearedDelta, "en"), "3 fixed, 0 remaining");
  assert.equal(formatValidationDiagnosticDelta(clearedDelta, "zh"), "已修复 3 项，剩余 0 项");

  // Pass -> pass returns undefined; pass -> failing regression yields 0 -> N new.
  const passThenFail = stateFor([
    { command: "npm run typecheck", passed: true, message: "OK" },
    { command: "npm run typecheck", passed: true, message: "OK" },
    { command: "npm run typecheck", message: threeShifted },
  ]);
  const [p1, p2, f3] = passThenFail.events.filter(e => e.type === "validation.completed");
  assert.equal(deriveRuntimeV2ValidationDiagnosticDelta(passThenFail, p1), undefined);
  assert.equal(deriveRuntimeV2ValidationDiagnosticDelta(passThenFail, p2), undefined);
  const regressionFromPass = deriveRuntimeV2ValidationDiagnosticDelta(passThenFail, f3);
  assert.deepEqual(regressionFromPass, {
    hasPrevious: true,
    previousSequence: p2.sequence,
    currentSequence: f3.sequence,
    previousCount: 0,
    currentCount: 3,
    fixedCount: 0,
    newCount: 3,
    persistedCount: 0,
    remainingCount: 3,
  });

  // Unstructured failure alone or after structured failure yields undefined (never claims 0 remaining on failure).
  const unstructured = stateFor([
    { command: "npm test", message: threeShifted },
    { command: "npm test", message: "exitCode: 1" },
  ]);
  assert.equal(deriveRuntimeV2ValidationDiagnosticDelta(unstructured, unstructured.events.at(-1)), undefined);

  // Wire through correction window, decision instruction, and telemetry.
  const firstWindow = correction(stateFor([{ command: "npm run typecheck", message: sevenErrors }]));
  assert.equal(firstWindow.diagnosticDelta?.hasPrevious, false);
  const firstPrompt = providerModeInstruction({ payload: { mode: "validate" } }, "", {
    hasReadFile: true, hasMutation: true, validationCorrectionActive: true,
    diagnosticSourceHints: firstWindow.diagnosticSourceHints,
    validationDiagnosticDelta: firstWindow.diagnosticDelta,
    failedValidationCommand: firstWindow.failedValidationCommand,
  });
  assert.doesNotMatch(firstPrompt, /Diagnostic delta vs previous run:/);

  const reducedState = stateFor([
    { command: "npm run typecheck", message: sevenErrors },
    { command: "npm run typecheck", message: threeShifted },
  ]);
  const secondWindow = correction(reducedState);
  assert.deepEqual(secondWindow.diagnosticDelta, {
    hasPrevious: true,
    previousSequence: 3,
    currentSequence: 5,
    previousCount: 7,
    currentCount: 3,
    fixedCount: 4,
    newCount: 0,
    persistedCount: 3,
    remainingCount: 3,
  });
  const decisionMsg = buildRuntimeV2DecisionInstruction({
    command: { kind: "request_model", idempotencyKey: "req", phase: "validating", run, payload: { mode: "validate" } },
    aggregate: reducedState,
    tools: [{ type: "function", function: { name: "run_command", description: "run", parameters: { type: "object", properties: {} } } }],
    coverage: [],
    sourceOnlyFrontier: false,
    actionWindow: null,
    preferredValidation: "",
    approvedPlan: null,
    editorInstruction: "",
    editorDiagnosticRepair: false,
    projectValidationReceipt: "",
    executionContract: null,
    executionContractAdvance: { required: false, committedTargets: [], pendingTargets: [], sourceReviewAvailable: false, sourceReviewTargets: [], sourceReviewReceiptCount: 0 },
    validationCorrection: secondWindow,
    projectValidationCommands: [],
    structuredActionRequired: true,
    phaseLanguage: "en",
    gameViewInstruction: () => "",
  });
  assert.match(decisionMsg.content, /Diagnostic delta vs previous run: 3 remaining \(4 fixed, 0 new, previous 7\)\./);

  const baseTelemetryInput = {
    command: { idempotencyKey: "cmd-1", kind: "request_model", phase: "validating", run, payload: { mode: "validate" } },
    ports: { context: {} },
    live: { latestProviderRequestSkillGuidanceWindows: [] },
    aggregate: reducedState,
    messages: [{ role: "user", content: "hi" }],
    standardConversation: [{ role: "user", content: "hi" }],
    canonicalDecisionConversation: [{ role: "user", content: "hi" }],
    historyMessagesCount: 1,
    historyTotalMessages: 1,
    priorConversationTurns: 0,
    providerTools: [],
    wireTools: [],
    toolNames: new Set(["run_command"]),
    hasMutationTool: false,
    approximateMessageChars: 20,
    preferredValidation: "",
    effectiveToolChoice: null,
    sourceOnlyFrontier: false,
    actionWindow: null,
    executionContract: null,
    executionContractAdvance: { required: false, committedTargets: [], pendingTargets: [], sourceReviewAvailable: false, sourceReviewTargets: [], sourceReviewReceiptCount: 0 },
    validationCorrection: firstWindow,
    structuredActionRequired: true,
    forceStructuredAction: false,
    actionOnlyCharLimit: undefined,
    maxOutputTokens: 4096,
    inputBudget: 32000,
    estimatedInputTokens: 500,
    requestSettings: { reasoningRequest: "auto" },
    settings: { reasoningRequest: "auto" },
    reasoningRequest: "auto",
    preAcquireReasoningOnlyTimeoutMs: undefined,
    reuseReasoningFallback: false,
    compilerDiagnosticsRepeated: null,
    recoveryPressure: null,
    readOnly: false,
    removedDecisionMessages: 0,
  };
  assert.equal(Object.hasOwn(buildRuntimeV2ContextPreparedEvent(baseTelemetryInput), "validationDiagnosticDelta"), false);
  assert.deepEqual(
    buildRuntimeV2ContextPreparedEvent({ ...baseTelemetryInput, validationCorrection: secondWindow }).validationDiagnosticDelta,
    { previousCount: 7, fixedCount: 4, newCount: 0, remainingCount: 3 },
  );
});

test("B-4: diagnostic delta tracks 7->3->5->4->0 across incrementing execution contract revisions", () => {
  const { deriveRuntimeV2ValidationDiagnosticDelta } = load("src/lib/runtime/validationDiagnosticDelta.ts");
  const makeErrors = (count) =>
    Array.from({ length: count }, (_, idx) => `src/f${idx}.ts(${idx + 1},1): error TS2304: Cannot find name 'v${idx}'.`).join("\n");
  const events = [];
  const push = (type, fields) => {
    const ev = { schemaVersion: "runtime-v2-event.v1", sequence: events.length + 1, eventId: `ev-${events.length + 1}`, at: events.length + 1, type, run, ...fields };
    events.push(ev);
    return ev;
  };
  const check = (revision, errorCount) => {
    const key = `cmd-rev-${revision}-${errorCount}`;
    push("command.scheduled", {
      command: { run, kind: "execute_validation", idempotencyKey: key, payload: { toolName: "run_command", arguments: { command: "pnpm run typecheck", cwd: "." } } },
    });
    return push("validation.completed", {
      idempotencyKey: key,
      passed: errorCount === 0,
      ...(errorCount > 0 ? { failureKind: "execution_failed" } : {}),
      authority: { kind: "direct_execute", id: "turn", revision: 1, digest: "d", validationId: key, criterionIds: ["c1"], targetPaths: ["src/f0.ts"], contractSlot: { revision, slotId: "typecheck" } },
      evidence: [{ id: `E-${key}`, kind: "validation", target: "pnpm run typecheck", version: errorCount === 0 ? "passed" : "failed" }],
      presentation: { toolName: "run_command", target: "pnpm run typecheck", message: errorCount === 0 ? "exitCode: 0" : makeErrors(errorCount) },
    });
  };
  const agg = () => ({ events, run: { identity: run }, strategy: "execute", turn: { ...run, workspaceKey: "/work" }, objective: { acceptanceCriteria: [] } });
  const c7 = check(1, 7);
  const c3 = check(2, 3);
  const c5 = check(3, 5);
  const c4 = check(4, 4);
  const c0 = check(5, 0);

  assert.equal(deriveRuntimeV2ValidationDiagnosticDelta(agg(), c7).hasPrevious, false);
  const d73 = deriveRuntimeV2ValidationDiagnosticDelta(agg(), c3);
  assert.deepEqual({ prev: d73.previousCount, fixed: d73.fixedCount, added: d73.newCount, rem: d73.remainingCount }, { prev: 7, fixed: 4, added: 0, rem: 3 });
  const d35 = deriveRuntimeV2ValidationDiagnosticDelta(agg(), c5);
  assert.deepEqual({ prev: d35.previousCount, fixed: d35.fixedCount, added: d35.newCount, rem: d35.remainingCount }, { prev: 3, fixed: 0, added: 2, rem: 5 });
  const d54 = deriveRuntimeV2ValidationDiagnosticDelta(agg(), c4);
  assert.deepEqual({ prev: d54.previousCount, fixed: d54.fixedCount, added: d54.newCount, rem: d54.remainingCount }, { prev: 5, fixed: 1, added: 0, rem: 4 });
  const d40 = deriveRuntimeV2ValidationDiagnosticDelta(agg(), c0);
  assert.deepEqual({ prev: d40.previousCount, fixed: d40.fixedCount, added: d40.newCount, rem: d40.remainingCount }, { prev: 4, fixed: 4, added: 0, rem: 0 });
});

test("B-6: node --test directory-as-module failure is classified as unavailable without masking dependency imports", () => {
  const dirErr = [
    "exitCode: 1",
    "node:internal/modules/cjs/loader:1478",
    "  throw err;",
    "  ^",
    "Error: Cannot find module '/Users/me/repo/packages/video-template/test'",
    "Require stack: []",
  ].join("\n");
  const dirResult = correction(stateFor([{ command: "node --test packages/video-template/test", message: dirErr }]));
  assert.equal(dirResult.validationCommandUnavailable, true);
  assert.equal(Boolean(dirResult.validationDependencyMissing), false);

  const depResult = correction(stateFor([{ command: "npm test", message: "Error: Cannot find module 'validator'" }]));
  assert.equal(depResult.validationCommandUnavailable, false);
  assert.equal(depResult.validationDependencyMissing, true);
});
