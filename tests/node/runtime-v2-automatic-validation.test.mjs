import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const retry = load("src/lib/runtime-v2/validationRetry.ts");
const csharp = load("src/lib/runtime-v2/csharpCompilation.ts");
const unity = load("src/lib/runtime-v2/unityCompilation.ts");
const turn = { workspaceKey: "/sandbox", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
const hash = x => "sha256-" + x.repeat(64);
function fixture(admission = {}) {
  let state = null;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: String(sequence),
      sequence, at: sequence + 1, type, ...(state ? { run } : {}), ...fields });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Repair the library", constraints: [],
    acceptanceCriteria: ["Working source"], completionRequirement: { kind: "workspace_change" }, ...admission });
  emit("run.started", { phase: "acting" });
  function next(options = {}) {
    const transition = runtime.decideRuntimeV2ExecutePhaseTransition(state, { isMutationToolName: name => name === "write_file" });
    if (transition) emit("phase.changed", { phase: transition.to, reason: transition.reason });
    return runtime.decideNextCommands(state, options)[0];
  }
  function request(name, args, visibleText = "") {
    const command = next();
    assert.equal(command.kind, "request_model");
    emit("command.scheduled", { command });
    emit("provider.responded", { idempotencyKey: command.idempotencyKey, result: { visibleText, diagnostics: [],
      toolCalls: name ? [{ name, id: "call-" + state.nextSequence, arguments: args }] : [] } });
  }
  function edit(path, version, previousVersion = "deleted") {
    request("write_file", { path, content: version });
    const command = next();
    emit("command.scheduled", { command });
    emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "source-" + state.nextSequence, kind: "mutation", target: path, version, previousVersion }] });
  }
  function validate(command, passed, message = "test failed") {
    assert.equal(command.kind, "execute_validation");
    emit("command.scheduled", { command });
    const authority = command.payload.validationAuthority;
    const target = command.payload.arguments.command;
    emit("validation.completed", { idempotencyKey: command.idempotencyKey, passed,
      ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths), authority,
      ...(passed ? {} : { failureKind: "execution_failed" }),
      evidence: passed ? [{ kind: "validation", id: "result-" + state.nextSequence, target, version: "ok" }] : [],
      presentation: { toolName: "run_command", target, message } });
  }
  return { get state() { return state }, next, request, edit, emit, validate,
    replay() { state = runtime.replayRuntimeV2Events(state.events); } };
}

test("a failed check survives a different pass and cold replay, reruns in its original directory only after repair", () => {
  const f = fixture();
  f.edit("api/calc.py", hash("a"));
  f.request("run_command", { command: " python3 -m unittest ", cwd: "api" });
  f.validate(f.next(), false);
  f.request("run_command", { command: "python3 -m py_compile calc.py", cwd: "api" });
  f.validate(f.next(), true);
  f.replay();
  assert.equal(retry.pendingValidationFailures(f.state).length, 1);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  f.edit("api/calc.py", hash("b"), hash("a"));
  f.replay();
  const command = f.next();
  assert.ok(command.payload.retryValidationSequence);
  assert.deepEqual(command.payload.arguments, { command: "python3 -m unittest", cwd: "api" });
  f.validate(command, true);
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  assert.equal(f.next().kind, "request_model");
});

test("a newer mutation invalidates all previous repairs and an unavailable launcher permits a replacement", () => {
  const f = fixture();
  f.edit("demo.js", hash("a"));
  f.request("run_command", { command: "npm run test" });
  f.validate(f.next(), false, 'npm error Missing script: "test"');
  assert.equal(retry.unresolvedDirectChecks(f.state).length, 0);
  f.request("run_command", { command: "node --test" });
  f.validate(f.next(), false);
  f.edit("demo.js", hash("b"), hash("a"));
  f.validate(f.next(), false);
  assert.equal(f.next().kind, "request_model");
  f.edit("demo.js", hash("c"), hash("b"));
  const repair = f.next();
  assert.equal(repair.payload.arguments.command, "node --test");
  f.validate(repair, true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("a successful rerun supersedes earlier failed attempts in the verdict, but keeps their history", () => {
  const f = fixture();
  f.edit("calc.py", hash("a"));
  for (const passed of [false, true]) {
    f.request("run_command", { command: "python3 -m unittest" });
    f.validate(f.next(), passed);
    f.replay();
    assert.equal(turnValidationSummary(f.state, "en").level, passed ? "passed" : "failed");
  }
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.equal(facts.automatedValidations.totalCount, 2);
  assert.equal(facts.allDeliveredAndVerified, true);
});

test("a real failing test before the first change is repeated with a fresh version boundary", () => {
  const f = fixture();
  f.request("run_command", { command: "go test ./...", timeout_ms: 32000 });
  const first = f.next();
  f.emit("command.scheduled", { command: first });
  f.emit("validation.completed", { idempotencyKey: first.idempotencyKey, passed: false,
    failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero",
    evidence: [{ id: "failing-test", kind: "validation", target: "go test ./..." }] });
  f.edit("pkg/math.go", hash("c"));
  f.replay();
  const second = f.next();
  assert.equal(second.payload.arguments.command, "go test ./...");
  assert.equal(second.payload.arguments.timeout_ms, 32000);
  assert.deepEqual(second.payload.validationAuthority.targetPaths, ["pkg/math.go"]);
  f.validate(second, true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("a unique manifest-bound project check can recover a premature answer without an Editor receipt", () => {
  const f = fixture();
  f.edit("src/lib.rs", hash("c"));
  f.request(null, null, "Implemented.");
  const option = { command: "cargo check --workspace --all-targets", manifestVersion: hash("1"), manifestPath: "Cargo.toml" };
  const check = f.next({ projectValidationRecovery: option });
  assert.equal(check.payload.projectValidationManifestPath, "Cargo.toml");
  assert.equal(check.payload.arguments.command, option.command);
  f.validate(check, false);
  f.edit("src/lib.rs", hash("d"), hash("c"));
  const recheck = f.next();
  assert.equal(recheck.payload.projectValidationManifestVersion, hash("1"));
  f.validate(recheck, true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

const issue = { file: "Assets/Render.cs", version: hash("1"), code: "CS0029", line: 6, column: 5, message: "Type mismatch" };
const result = { kind: "csharp", source: "dotnet_roslyn", projectRoot: ".", assemblies: ["Render"], sdkVersion: "9.0.200",
  status: "failed", targets: [], diagnostics: [issue], errorCount: 1 };
test("classification tolerates shifted lines and consumes distinct occurrences without guessing across incomplete builds", () => {
  const current = { ...result, diagnostics: [{ ...issue, line: 12 }, { ...issue, line: 17 }], errorCount: 2 };
  const origins = baseline => csharp.withDiagnosticOrigins(current, baseline).diagnostics.map(item => item.origin);
  assert.deepEqual(origins(result), ["preexisting", "new"]);
  for (const changes of [{ errorCount: 2 }, { sdkVersion: "8.0.2" }, { assemblies: ["other"] }, { projectRoot: "sibling" }]) {
    assert.deepEqual(origins({ ...result, ...changes }), ["unknown", "unknown"]);
  }
});

test("a native .NET observation is separate from acceptance, honors command restrictions, and never falls back to Unity", async () => {
  const calls = [];
  let response = result;
  const nativeLoad = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (name, args) => {
    calls.push([name, args.checkKind]);
    return response;
  } } });
  async function dispatch(f, command) {
    f.emit("command.scheduled", { command });
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: f.state.nextSequence, aggregate: f.state, updatedAt: f.state.updatedAt });
    const ports = { context: { runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, turnId: turn.turnId },
      live: nativeLoad("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState(),
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }), now: Date.now, logStoreEvent() {} };
    const receipt = await nativeLoad("src/store/runtimeV2/executionToolPort.ts").createRuntimeV2ToolPort(ports)
      .execute({ command, signal: new AbortController().signal });
    f.emit(receipt.type, receipt);
    return JSON.parse(receipt.modelContent);
  }
  const request = { checkUnityCompilation: true, unityProjectDetected: true };
  const completionRequirement = { kind: "workspace_change", repairCompilation: true, avoidUnityEditor: true };
  for (const capability of ["command", "workspace_read"]) {
    const f = fixture({ completionRequirement, capabilityRestrictions: [capability] });
    assert.equal((await dispatch(f, f.next(request))).status, "unavailable");
  }
  assert.equal(calls.length, 0);
  const f = fixture({ completionRequirement, capabilityRestrictions: ["external_interaction", "network"] });
  assert.equal((await dispatch(f, f.next(request))).status, "failed");
  f.replay();
  assert.equal(csharp.csharpBaselineReceipt(f.state).result.errorCount, 1);
  assert.equal(unity.deriveUnityCompilation(f.state), null);
  f.edit(issue.file, hash("b"), hash("1"));
  response = { ...result, targets: [{ path: issue.file, version: hash("b") }] };
  assert.equal((await dispatch(f, f.next(request))).diagnostics[0].origin, "preexisting");
  f.edit(issue.file, hash("c"), hash("b"));
  response = { ...response, status: "passed", errorCount: 0, diagnostics: [] };
  assert.equal((await dispatch(f, f.next(request))).status, "unavailable", "stale result");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ["unity_compile_project", "dotnet_csharp"]));
});

test("syntax-checking one language cannot silently cover a change to another source", () => {
  const f = fixture();
  f.edit("backend/grid.py", hash("a"));
  f.edit("ui.mjs", hash("b"));
  f.request("run_command", { command: "node --check ./ui.mjs" });
  f.validate(f.next(), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(turnValidationSummary(f.state, "zh").level, "pending");
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).allDeliveredAndVerified, false);
  f.request("run_command", { command: "python3 -m py_compile grid.py", cwd: "backend" });
  f.validate(f.next(), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});
