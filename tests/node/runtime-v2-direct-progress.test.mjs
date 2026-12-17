import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { deriveUnityCompilation } = load("src/lib/runtime-v2/unityCompilation.ts");
const { deriveRuntimeV2ExecutionContractMutationCoverage } = load("src/lib/runtime-v2/executionContractCoverage.ts");
const turn = { sessionKey: "/sandbox:1", sessionEpoch: "epoch", workspaceKey: "/sandbox", turnId: "turn", clientSubmissionId: "submit" };
const run = { ...turn, runId: "run", attemptId: "attempt", parentRunId: null };
const targets = ["Assets/Weather.cs", "Assets/Wind.cs"];
const hash = char => "sha256-" + char.repeat(64);
const editorCheck = { checkUnityCompilation: true };

const statuses = state => runtime.deriveRuntimeV2TurnTasks(state).map(task => task.status);
function checklist(f, tasks) {
  const toolCalls = [
    { name: "update_tasks", id: "list", arguments: { tasks } },
    ...targets.map((path, index) => ({ name: "read_file", id: "read-" + index, arguments: { path } })),
  ];
  f.emit("command.scheduled", { command: { run, phase: "acting", kind: "request_model", idempotencyKey: "request", payload: {} } });
  f.emit("provider.responded", { idempotencyKey: "request", result: { toolCalls, diagnostics: [] } });
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) }, "list");
  return index => f.execute("read_file", { path: targets[index] }, {
    evidence: [{ id: "source-" + index, kind: "source", target: targets[index], version: hash("0") }],
  }, "read-" + index);
}

function checkResult(f, status, extras = {}) {
  const command = runtime.decideNextCommands(f.state, editorCheck)[0];
  assert.ok(command.payload.runtimeOwnedUnityCompile);
  f.emit("command.scheduled", { command });
  f.emit("tool.completed", {
    idempotencyKey: command.idempotencyKey, status: status === "passed" ? "succeeded" : "failed", evidence: [],
    modelContent: JSON.stringify({ status, editor: "closed", editorVersion: "6000.0.1f1", source: "unity_editor_batch", kind: "csharp", projectRoot: ".",
      targets: Object.entries(deriveUnityCompilation(f.state).expectedVersions).map(([path, version]) => ({ path, version })), ...extras }),
  });
}

function finish(f, resultKind) {
  const outcome = { resultKind, reason: "Delivered", completedAt: 1000, finalProjectionId: "final" };
  f.emit("phase.changed", { phase: "finalizing", reason: "settle" });
  f.emit("run.completed", { outcome });
  f.emit("projection.published", { audience: "final", projectionId: "final", projection: {
    id: "final", audience: "final", kind: "final", markdown: "Delivered", dedupeKey: "final",
  } });
  f.emit("turn.completed", { turn, runId: run.runId, outcome });
}

test("one old checklist follows actual reads, file writes and the latest compiler receipt on a partial turn", () => {
  const f = start();
  const tasks = ["读取源码", "修改 Wind 的计算", "修复 Weather.Apply 的参数", "编译验证修改结果"]
    .map((title, i) => ({ title, status: i ? "pending" : "in_progress" }));
  const read = checklist(f, tasks);
  read(0);
  assert.equal(statuses(f.state)[0], "in_progress");
  read(1);
  assert.equal(statuses(f.state)[0], "completed");
  f.contract();
  f.edit(targets[0], hash("a"));
  assert.deepEqual(statuses(f.state), ["completed", "in_progress", "applied", "pending"]);
  f.edit(targets[1], hash("b"));
  assert.deepEqual(statuses(f.state), ["completed", "applied", "applied", "in_progress"]);
  checkResult(f, "failed");
  assert.equal(statuses(f.state)[3], "failed");
  f.edit(targets[1], hash("c"), hash("b"));
  assert.equal(statuses(f.state)[3], "in_progress");
  checkResult(f, "unavailable");
  finish(f, "partial");
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  assert.deepEqual(statuses(replay), ["completed", "applied", "applied", "blocked"]);
  assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(replay).map(t => t.title), tasks.map(t => t.title));
  assert.equal(runtime.deriveExplicitRuntimeV2TurnTasks(replay)[0].status, "in_progress");
});

test("the model learns about automatic Unity compilation before it selects contract checks", () => {
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  const f = start();
  assert.doesNotMatch(guide(f.state, new Set()).instruction, /batch mode/);
  const read = checklist(f, [{ title: "Inspect", kind: "inspect", targets, status: "in_progress" }]);
  read(0);
  const instruction = guide(f.state, new Set()).instruction;
  assert.match(instruction, /batch mode/);
  assert.match(instruction, /file_assertions/);
  assert.match(instruction, /PlayMode/);
});

test("typed task targets can track multi-file writes without interpreting titles, never granting authority", () => {
  const f = start();
  const tasks = [
    { title: "Inspect", kind: "inspect", targets, status: "in_progress" },
    { title: "Work", kind: "change", targets, status: "pending" },
    { title: "Gate", kind: "compile", status: "pending" },
  ];
  for (const invalid of [{ kind: "unknown" }, { targets: ["../escape"] }, { targets: "file" }]) {
    assert.equal(runtime.validateRuntimeV2TurnTasksSubmission({ tasks: [{ ...tasks[0], ...invalid }] }).ok, false);
  }
  const read = checklist(f, tasks);
  read(0);
  read(1);
  assert.equal(load("src/lib/runtime-v2/executionContract.ts").deriveRuntimeV2ExecutionContract(f.state), null);
  f.contract();
  f.edit(targets[0], hash("a"));
  assert.deepEqual(statuses(f.state), ["completed", "in_progress", "pending"]);
  f.edit(targets[1], hash("b"));
  assert.deepEqual(statuses(f.state), ["completed", "applied", "in_progress"]);
  assert.match(runtime.formatRuntimeV2TurnTasksAnchor(f.state), /applied/);
  checkResult(f, "passed");
  assert.deepEqual(statuses(f.state), ["completed", "applied", "completed"]);
  finish(f, "success");
  assert.deepEqual(statuses(f.state), ["completed", "completed", "completed"]);
});

function directChecklist(f) {
  const tasks = [
    { title: "Normalize rain", targets: [targets[0]], status: "in_progress" },
    { title: "Normalize gusts", targets: [targets[1]], status: "pending" },
    { title: "Project checks", kind: "verify", status: "pending" },
  ];
  f.execute("update_tasks", { tasks });
}

test("direct writes without a formal contract advance a targeted checklist and share one real Unity build", () => {
  const f = start();
  directChecklist(f);
  f.edit(targets[0], hash("a"));
  assert.deepEqual(statuses(f.state), ["applied", "in_progress", "pending"]);
  assert.deepEqual(runtime.decideNextCommands(f.state, editorCheck), []);
  f.edit(targets[1], hash("b"));
  assert.deepEqual(statuses(f.state), ["applied", "applied", "in_progress"]);
  assert.equal(runtime.decideNextCommands(f.state, editorCheck)[0].payload.target, targets.join(", "));
  checkResult(f, "passed");
  const state = runtime.replayRuntimeV2Events(f.state.events);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  assert.deepEqual(statuses(state), ["applied", "applied", "completed"]);
  // No contract: the provider retains its tools until a natural conclusion.
  assert.equal(runtime.decideNextCommands(state, {})[0].payload.mode, "execute");
  f.edit(targets[0], hash("c"), hash("a"));
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(statuses(f.state)[2], "in_progress");
});

test("a pending checklist never authorizes writes or defers the compiler after a no-action response", () => {
  const f = start();
  directChecklist(f);
  f.edit(targets[0], hash("a"));
  f.emit("command.scheduled", { command: { run, phase: "acting", kind: "request_model", idempotencyKey: "free", payload: {} } });
  f.emit("provider.responded", { idempotencyKey: "free", result: { toolCalls: [], diagnostics: [], content: "Done" } });
  const [command] = runtime.decideNextCommands(f.state, editorCheck);
  assert.equal(command.payload.target, targets[0]);
  checkResult(f, "passed");
  assert.deepEqual(statuses(f.state), ["applied", "in_progress", "pending"]);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
});

test("a Unity build covers only the current complete static change, never an unrelated obligation", () => {
  for (const extras of [
    { targets: [] }, { targets: [{ path: targets[0], version: hash("b") }] },
    { projectRoot: "Elsewhere" }, { editorVersion: "" }, { source: "unknown" },
    { batchExitCode: 1 }, { errorCount: 1 }, { diagnostics: [{ code: "CS0001" }] },
  ]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "passed", extras);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, JSON.stringify(extras));
  }
  const f = start();
  f.edit(targets[0], hash("a"));
  checkResult(f, "passed");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  for (const objective of [{ desktopValidationRequested: true }, { acceptanceEvidenceRequirements: ["behavioral"] },
    { acceptanceEvidenceRequirements: ["interaction"] }, { completionRequirement: { kind: "requested_operation" } }]) {
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion({ ...f.state, objective: { ...f.state.objective, ...objective } }), false);
  }
  f.execute("read_file", { path: targets[0] }, { evidence: [{ kind: "source", target: targets[0], version: hash("b"), id: "new" }] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const other = start();
  other.edit("README.md", hash("f"));
  other.edit(targets[0], hash("a"));
  checkResult(other, "passed");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(other.state), false);
  const contracted = start();
  contracted.contract([targets[0]]);
  contracted.edit(targets[0], hash("a"));
  checkResult(contracted, "passed");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(contracted.state), false);
});

test("legacy display does not guess by position, substring, or duplicate filenames", () => {
  const f = start();
  const tasks = ["Window", "Weather", "Adjust pacing"].map(title => ({ title, status: "pending" }));
  f.execute("update_tasks", { tasks });
  f.contract([...targets, "Assets/Other/Weather.cs"]);
  f.edit(targets[0], hash("a"));
  f.edit(targets[1], hash("b"));
  finish(f, "partial");
  assert.deepEqual(statuses(f.state), ["pending", "pending", "pending"]);
});

test("typed reads and writes are not credited just because a checklist claimed completion", () => {
  const f = start();
  const tasks = [
    { title: "Read inputs", kind: "inspect", targets, status: "completed" },
    { title: "Write outputs", kind: "change", targets, status: "completed" },
    { title: "Run compiler", kind: "compile", status: "completed" },
  ];
  const read = checklist(f, tasks);
  read(0);
  f.edit(targets[0], hash("a"));
  finish(f, "partial");
  assert.deepEqual(statuses(f.state), ["pending", "pending", "blocked"]);
  assert.deepEqual(runtime.deriveExplicitRuntimeV2TurnTasks(f.state).map(item => item.status), tasks.map(item => item.status));
});

function start() {
  let state;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state ?? null, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, at: sequence + 1, eventId: "event-" + sequence,
      type, ...(state ? { run } : {}), ...fields,
    });
  }
  function execute(toolName, args, result = {}, toolCallId) {
    const idempotencyKey = "command-" + state.nextSequence;
    emit("command.scheduled", { command: { run, kind: "execute_tool", phase: state.phase, idempotencyKey,
      payload: { toolName, arguments: args, ...(toolCallId ? { toolCallId } : {}) } } });
    emit("tool.completed", { idempotencyKey, status: "succeeded", effectKind: "observation", evidence: [], ...result });
  }
  emit("turn.admitted", { strategy: "execute", turn, objective: "Improve the simulation", constraints: [],
    completionRequirement: { kind: "workspace_change" }, acceptanceCriteria: ["Checks pass"] });
  emit("run.started", { phase: "acting" });
  return {
    emit, execute, get state() { return state; },
    contract(paths = targets, validations = [{ kind: "finite_command", command: "npm test", expected_outcome: "Tests pass" }]) {
      execute("record_execution_contract", {
        summary: "Update modules", root_causes: ["Incomplete implementation"],
        changes: paths.map(path => ({ operation: "modify", change: "Update " + path, targets: [path], expected_outcome: "Updated" })),
        validations,
      });
    },
    edit(path, version, previousVersion = hash("0")) {
      execute("replace_in_file", { path }, { effectKind: "workspace_change", evidence: [
        { kind: "mutation", target: path, version, previousVersion, id: "write-" + state.nextSequence },
      ] });
    },
  };
}

test("direct Execute coalesces related C# edits, then checks the complete version boundary even after replay", () => {
  const f = start();
  f.contract();
  f.edit(targets[0], hash("a"));
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(f.state).pendingTargets, [targets[1]]);
  assert.deepEqual(runtime.decideNextCommands(f.state, editorCheck), []);
  f.edit(targets[0], hash("b"), hash("a"));
  assert.deepEqual(runtime.decideNextCommands(f.state, editorCheck), []);
  f.edit(targets[1], hash("c"));
  const restored = runtime.replayRuntimeV2Events(f.state.events);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(restored).pendingTargets, []);
  const [check] = runtime.decideNextCommands(restored, editorCheck);
  assert.equal(check.payload.runtimeOwnedUnityCompile, true);
  assert.equal(check.payload.target, targets.join(", "));
  assert.deepEqual(deriveUnityCompilation(restored).expectedVersions, { [targets[0]]: hash("b"), [targets[1]]: hash("c") });
});

const diagnostic = { file: "Assets/Other.cs", code: "CS0029", line: 9, column: 14, message: "Incompatible value" };
const staticChecks = [{ kind: "assertion", file_assertions: targets.map(path => ({ path, operator: "exists" })),
  expected_outcome: "Files are present" }];
const phase = state => runtime.decideRuntimeV2ExecutePhaseTransition(state, { isMutationToolName: () => false });

test("retaining an API in a modified file is a constraint, never a second preserve operation", () => {
  const f = start();
  f.execute("read_file", { path: targets[0] }, { evidence: [{ id: "source", kind: "source", target: targets[0], version: hash("a") }] });
  const contract = load("src/store/runtimeV2/executionContract.ts");
  const args = {
    summary: "Correct a calculation", root_causes: ["Rounding"],
    changes: [{ operation: "modify", targets: [targets[0]], change: "Correct rounding while retaining the API", expected_outcome: "Correct value" }],
    validations: [{ kind: "assertion", file_assertions: [{ path: targets[0], operator: "contains", text: "rounded" }], expected_outcome: "New calculation" }],
  };
  const validate = () => contract.validateRuntimeV2ExecutionContractSubmission({ aggregate: f.state, args });
  assert.equal(validate().allowed, true);
  args.changes.push({ ...args.changes[0], operation: "preserve", change: "Keep the API" });
  const rejected = validate();
  assert.equal(rejected.allowed, false);
  assert.match(rejected.reason, /conflicting modify and preserve/);
  assert.match(rejected.reason, /entire file/);
});

test("a replayed diagnostic cannot make a project error an off-target exception", () => {
  const f = staticReview();
  const replay = runtime.replayRuntimeV2Events(f.state.events.map(e => e.type === "tool.completed" && e.status === "failed"
    ? { ...e, receiptOrigin: "replayed" } : e));
  assert.equal(load("src/lib/runtime-v2/unityCompilation.ts").unityErrorsOutsideDirectTargets(replay), false);
});

test("a direct edit without a contract can report off-target compiler errors without asking to widen the scope", () => {
  const f = start();
  directChecklist(f);
  f.edit(targets[0], hash("a"));
  f.edit(targets[1], hash("b"));
  checkResult(f, "failed", { diagnostics: [diagnostic], errorCount: 1 });
  const unity = load("src/lib/runtime-v2/unityCompilation.ts");
  assert.equal(unity.unityErrorsOutsideDirectTargets(f.state), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, "a failed build cannot verify a change");
  for (const override of [{ desktopValidationRequested: true }, { acceptanceEvidenceRequirements: ["behavioral"] },
    { acceptanceEvidenceRequirements: ["interaction"] }, { completionRequirement: { kind: "workspace_change", waitForEditorVerification: true } }]) {
    assert.equal(unity.unityErrorsOutsideDirectTargets({ ...f.state, objective: { ...f.state.objective, ...override } }), false);
  }
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance(f.state, new Set()).instruction;
  assert.match(guide, /outside/);
  assert.match(guide, /CS0029/);
  const [command] = runtime.decideNextCommands(f.state);
  assert.equal(command.payload.mode, "execute");
  const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
  assert.equal(canRuntimeV2RequestConcludeWithProse({ aggregate: f.state, requestMode: command.payload.mode }), true);
  const decide = aggregate => load("src/store/runtimeV2/executionOutcome.ts").runtimeV2ExecuteTerminalDecision({
    aggregate, signal: new AbortController().signal,
  });
  assert.equal(decide(f.state), null);
  f.emit("command.scheduled", { command });
  const text = "Updated both scripts. Project compilation failed in another file.";
  f.emit("provider.responded", { idempotencyKey: command.idempotencyKey, result: {
    visibleText: text, diagnostics: [], toolCalls: [],
  } });
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  const result = decide(replay);
  assert.equal(result?.resultKind, "partial");
  assert.equal(result.finalMarkdown, text);
  assert.match(result.resultReason, /CS0029/);
  assert.equal(runtime.decideNextCommands(replay, result)[0].kind, "finalize_turn");
  f.edit(targets[1], hash("c"), hash("b"));
  assert.equal(unity.unityErrorsOutsideDirectTargets(f.state), false);
  assert.equal(decide(f.state), null);
});

test("an uncommitted companion target still requires a correction after a failed direct build", () => {
  const f = start();
  directChecklist(f);
  f.edit(targets[0], hash("a"));
  f.emit("command.scheduled", { command: { run, phase: "acting", kind: "request_model", idempotencyKey: "idle", payload: {} } });
  f.emit("provider.responded", { idempotencyKey: "idle", result: { toolCalls: [], diagnostics: [], visibleText: "First edit done." } });
  checkResult(f, "failed", { diagnostics: [diagnostic] });
  assert.equal(load("src/lib/runtime-v2/unityCompilation.ts").unityErrorsOutsideDirectTargets(f.state), false);
});

function staticReview() {
  const f = start();
  f.contract(targets, staticChecks);
  f.edit(targets[0], hash("a"));
  f.edit(targets[1], hash("b"));
  checkResult(f, "failed", { diagnostics: [diagnostic] });
  assert.equal(phase(f.state)?.to, "validating");
  f.emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const [command] = runtime.decideNextCommands(f.state);
  assert.equal(command.payload.toolName, "assert_workspace_files");
  f.emit("command.scheduled", { command });
  const authority = command.payload.validationAuthority;
  f.emit("validation.completed", {
    idempotencyKey: command.idempotencyKey, passed: true, authority,
    ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths),
    evidence: [{ id: "files", kind: "validation", target: "files", version: "passed" }],
    presentation: { toolName: "assert_workspace_files", target: "files" },
  });
  assert.equal(runtime.runtimeV2DirectExecuteContractCoverage(f.state).complete, true);
  return f;
}

test("a review edit after the first file check invalidates the result and schedules fresh compiler and file checks", () => {
  const f = staticReview();
  const [request] = runtime.decideNextCommands(f.state);
  assert.equal(request.payload.mode, "execute");
  const args = { path: targets[0], search_text: "old", replace_text: "new" };
  f.emit("command.scheduled", { command: request });
  f.emit("provider.responded", { idempotencyKey: request.idempotencyKey, result: {
    diagnostics: [], toolCalls: [{ id: "review-edit", name: "replace_in_file", arguments: args }],
  } });
  const next = runtime.decideRuntimeV2ExecutePhaseTransition(f.state, { isMutationToolName: name => name === "replace_in_file" });
  assert.equal(next.to, "acting");
  f.emit("phase.changed", { phase: next.to, reason: next.reason });
  f.execute("replace_in_file", args, { effectKind: "workspace_change",
    evidence: [{ id: "changed-again", kind: "mutation", target: targets[0], version: hash("c"), previousVersion: hash("a") }],
  }, "review-edit");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  checkResult(f, "failed", { diagnostics: [diagnostic] });
  assert.equal(phase(f.state)?.to, "validating");
  f.emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const [command] = runtime.decideNextCommands(f.state);
  assert.equal(command.payload.toolName, "assert_workspace_files");
  assert.equal(deriveUnityCompilation(f.state).expectedVersions[targets[0]], hash("c"));
});

test("observing a different file version cancels the off-target compiler exception", () => {
  const f = staticReview();
  f.execute("read_file", { path: targets[0] }, { evidence: [{ id: "drift", kind: "source", target: targets[0], version: hash("c") }] });
  assert.equal(load("src/lib/runtime-v2/unityCompilation.ts").unityErrorsOutsideDirectTargets(f.state), false);
});

test("an error only outside the delivered targets permits independent file checks and exactly a partial conclusion", () => {
  const f = staticReview();
  const [review] = runtime.decideNextCommands(f.state);
  assert.equal(review.payload.mode, "execute", "a presence check cannot prove all implementations in a file were corrected");
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance(f.state, new Set()).instruction;
  assert.match(guide, /outside/);
  assert.match(guide, /CS0029/);
  // An optional check failed and was replaced by another observation.
  // A partial report must preserve both this failure and the compiler error.
  f.execute("run_command", { command: "grep -n Rain Assets/Weather.cs" }, { status: "failed", failureKind: "execution_failed" });
  f.execute("grep_search", { query: "Rain" }, { evidence: [{ id: "search", kind: "tool", target: targets[0], version: "result" }] });
  const [answer] = runtime.decideNextCommands(f.state);
  f.emit("command.scheduled", { command: answer });
  f.emit("provider.responded", { idempotencyKey: answer.idempotencyKey, result: {
    visibleText: "Two writes, file checks passed, compilation failed.", diagnostics: [], toolCalls: [],
  } });
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  assert.equal(statuses(replay).at(-1), "failed");
  const display = load("src/lib/chat/turnValidationSummary.ts").turnValidationSummary(replay, "zh");
  assert.equal(display.level, "failed");
  assert.equal(display.label, "文件检查通过 · 编译失败");
  const outcome = load("src/store/runtimeV2/executionOutcome.ts").runtimeV2ExecuteTerminalDecision({
    aggregate: replay, signal: new AbortController().signal,
  });
  assert.equal(outcome?.resultKind, "partial");
  assert.match(outcome.resultReason, /CS0029/);
  assert.equal(outcome.finalMarkdown, replay.events.at(-1).result.visibleText);
  assert.equal(replay.events.filter(e => e.type === "tool.completed" && e.status === "failed").length, 2);
});

test("mixed, incomplete or unbound compiler diagnostics keep the correction path", () => {
  for (const record of [
    { diagnostics: [diagnostic, { ...diagnostic, file: targets[0] }] },
    { diagnostics: [diagnostic], errorCount: 2 },
    { diagnostics: [{ ...diagnostic, file: null }] },
    { diagnostics: [{ ...diagnostic, file: "../Outside.cs" }] },
    { diagnostics: [diagnostic], projectRoot: "Other" },
    { diagnostics: [] },
  ]) {
    const f = start();
    f.contract(targets, staticChecks);
    f.edit(targets[0], hash("a"));
    f.edit(targets[1], hash("b"));
    checkResult(f, "failed", record);
    assert.equal(phase(f.state), null);
  }
});

test("ordinary edits inspect assembly dependencies only for reference diagnostics", () => {
  for (const code of ["CS0103", "CS0246"]) {
    const f = start();
    f.contract(targets, staticChecks);
    f.edit(targets[0], hash("a"));
    f.edit(targets[1], hash("b"));
    checkResult(f, "failed", { diagnostics: [diagnostic, { ...diagnostic, file: targets[0], code }] });
    const [next] = runtime.decideNextCommands(f.state, editorCheck);
    if (code === "CS0246") {
      assert.equal(next.payload.toolName, "unity_inspect_assemblies");
      assert.deepEqual(next.payload.sourcePaths, [targets[0]]);
    } else {
      assert.equal(next, undefined);
      assert.equal(phase(f.state), null);
    }
  }
});

test("closed Editor receipts show concrete compiler diagnostics and distinguish an inconclusive exit", () => {
  const { unityEditorCheckSourceSummary } = load("src/lib/runtime-v2/unityCompilation.ts");
  const source = "unity_editor_batch";
  const failed = unityEditorCheckSourceSummary({ status: "failed", source, diagnostics: [diagnostic] }, "zh");
  assert.match(failed, /Other\.cs:9/);
  assert.match(failed, /CS0029/);
  const missing = unityEditorCheckSourceSummary({ status: "unavailable", source, batchAttempts: 2, batchExitCode: 31 }, "en");
  assert.match(missing, /2 attempts/);
  assert.match(missing, /31/);
  const { runtimeV2ToolOutcomePresentation } = load("src/store/runtimeV2/toolOutcomePresentation.ts");
  const history = runtimeV2ToolOutcomePresentation({
    type: "tool.completed", status: "failed", failureReasonCode: "unity_compilation_failed",
    modelContent: JSON.stringify({ status: "failed", source, diagnostics: [diagnostic] }),
    presentation: { toolName: "unity_compile_project", receiptSummary: "Old summary" },
  }, "en");
  assert.match(history.observationSummary, /Other\.cs:9/);
  assert.match(history.observationSummary, /CS0029/);
});

test("direct checks flush before Editor work, validation and settlement, never on cancellation", () => {
  const f = start();
  f.contract();
  f.edit(targets[0], hash("a"));
  const editorCall = { id: "unity", name: "run_command", arguments: { command: "unity recompile --project-path ." } };
  const queued = { ...f.state, pendingToolCalls: [editorCall] };
  for (const [state, input] of [
    [queued, editorCheck], [queued, {}], [{ ...f.state, phase: "validating" }, editorCheck],
    [f.state, { resultKind: "partial", resultReason: "Only the first file was delivered." }],
  ]) {
    assert.equal(runtime.decideNextCommands(state, input)[0]?.payload.runtimeOwnedUnityCompile, true);
  }
  assert.equal(runtime.decideNextCommands(f.state, { resultKind: "canceled", resultReason: "Stop" })[0].kind, "finalize_turn");
  for (const next of ["Docs/help.md", "Other/Assets/Wind.cs"]) {
    const isolated = start();
    isolated.contract([targets[0], next]);
    isolated.edit(targets[0], hash("a"));
    assert.equal(runtime.decideNextCommands(isolated.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile, true);
  }
});
