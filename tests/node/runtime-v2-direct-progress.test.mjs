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
  if (resultKind === "canceled") f.emit("run.aborted", { reason: "user_cancelled" });
  else f.emit("phase.changed", { phase: "finalizing", reason: "settle" });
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

test("revising the checklist preserves the same inspection's proven read batch across restore", () => {
  const f = start();
  const inspect = { id: "inspect", title: "Locate the missing output", kind: "inspect", status: "in_progress" };
  const change = { id: "edit", title: "Correct the exporter", kind: "change", status: "pending" };
  const read = checklist(f, [inspect, change]);
  read(0);
  read(1);
  assert.equal(statuses(f.state)[0], "completed");
  for (const path of targets) {
    f.execute("update_tasks", { tasks: [{ ...change, targets: [path] }, { ...inspect, status: "completed" }] });
    f.edit(path, hash("a"));
    assert.equal(statuses(runtime.replayRuntimeV2Events(f.state.events))[1], "completed");
  }
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
});

test("a checklist claim cannot replace missing reads or inherit them after changing or reopening a step", () => {
  const inspect = { id: "inspect", title: "Identify inputs", kind: "inspect", status: "in_progress" };
  const done = { ...inspect, status: "completed" };
  for (const interruption of [
    null, { ...done, id: "another" }, { ...done, title: "New scope" }, { ...done, kind: "change" },
    { ...done, targets: ["other.txt"] }, { ...done, command: "npm test" }, { ...done, status: "blocked" }, inspect,
  ]) {
    const f = start();
    const read = checklist(f, [inspect]);
    read(0);
    if (interruption) {
      read(1);
      f.execute("update_tasks", { tasks: [interruption] });
    }
    f.execute("update_tasks", { tasks: [done] });
    assert.notEqual(statuses(f.state)[0], "completed", JSON.stringify(interruption));
    if (!interruption) {
      read(1);
      assert.notEqual(statuses(f.state)[0], "completed", "a late read cannot backfill a prior revision");
    }
  }
});

test("the model learns about automatic Unity compilation before it selects contract checks", () => {
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  const f = start();
  assert.doesNotMatch(guide(f.state, new Set()).instruction, /Roslyn/);
  const read = checklist(f, [{ title: "Inspect", kind: "inspect", targets, status: "in_progress" }]);
  read(0);
  const instruction = guide(f.state, new Set()).instruction;
  assert.match(instruction, /Roslyn without launching Unity/);
  assert.match(instruction, /assembly changes.*Unity verification/i);
  assert.doesNotMatch(instruction, /batch mode/);
  assert.match(instruction, /file_assertions/);
  assert.match(instruction, /PlayMode/);
});

test("the automatic static compiler does not invent an Editor or alternative build prohibition", () => {
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  for (const avoidUnityEditor of [false, true]) {
    const f = start({ completionRequirement: { kind: "workspace_change", ...(avoidUnityEditor && { avoidUnityEditor }) } });
    f.edit(targets[0], hash("a"));
    checkResult(f, "unavailable", {
      source: "dotnet_roslyn", editor: undefined, editorVersion: undefined, message: "Dependency unavailable",
    });
    const instruction = guide(f.state, new Set()).instruction;
    assert.match(instruction, /Static compilation is unavailable/);
    assert.match(instruction, /Dependency unavailable/);
    assert.doesNotMatch(instruction, /run another build|edit generated project files/);
    if (avoidUnityEditor) assert.match(instruction, /request excludes Unity Editor/);
    else {
      assert.doesNotMatch(instruction, /do not launch Unity|excludes Unity Editor/i);
      assert.match(instruction, /Assembly changes require Unity verification when permitted/);
    }
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  }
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
  assert.deepEqual(statuses(f.state), ["completed", "partial", "pending"]);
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

test("a parent read alone cannot silently clear an untyped sibling edit after a write", () => {
  const f = start();
  const [edited, reader] = targets;
  const tasks = [
    { id: "fix", title: "Implement", targets: [edited], status: "completed" },
    { id: "audit", title: "Consumers", targets: [reader], status: "completed" },
  ];
  f.execute("read_file", { path: reader }, {
    evidence: [{ id: "read", kind: "source", target: reader, version: hash("c") }],
  }, "read-consumer");
  f.edit(edited, hash("a"));
  f.execute("update_tasks", { tasks });
  for (const state of [f.state, runtime.replayRuntimeV2Events(f.state.events)]) {
    assert.deepEqual(runtime.deriveExplicitRuntimeV2TurnTasks(state).map(item => item.kind), ["change", "change"]);
    assert.deepEqual(runtime.pendingTurnTaskTargets(state), [reader]);
  }
  for (const patch of [{ kind: "change" }, { status: "pending" }, { targets: [reader, "unread.ts"] }]) {
    f.execute("update_tasks", { tasks: [tasks[0], { ...tasks[1], ...patch }] });
    assert.ok(runtime.pendingTurnTaskTargets(f.state).includes(reader));
  }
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

test("a native check must confirm exactly the current absence of a removed input", () => {
  for (const version of [null, undefined, hash("a")]) {
    const f = start();
    f.edit(targets[0], hash("b"));
    f.execute("delete_workspace_path", { path: targets[1] }, { effectKind: "workspace_change", evidence: [
      { id: "removed", kind: "mutation", target: targets[1], version: "deleted:" + hash("a"), previousVersion: hash("a") },
    ] });
    assert.equal(deriveUnityCompilation(f.state).expectedVersions[targets[1]], null);
    checkResult(f, "passed", { targets: [{ path: targets[0], version: hash("b") }, { path: targets[1], version }] });
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(runtime.replayRuntimeV2Events(f.state.events)), version === null);
    f.execute("read_file", { path: targets[1] }, { evidence: [{ id: "recreated", kind: "source", target: targets[1], version: hash("a") }] });
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  }
});

test("a follow-up project build verifies earlier delivered inputs again alongside the latest edit", () => {
  for (const complete of [false, true]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "passed");
    f.edit(targets[1], hash("b"));
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
    assert.deepEqual(deriveUnityCompilation(f.state).expectedVersions, { [targets[0]]: hash("a"), [targets[1]]: hash("b") });
    checkResult(f, "passed", complete ? {} : { targets: [{ path: targets[1], version: hash("b") }] });
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), complete);
  }
});

test("a failed build reports the actual project message or a missing diagnostic, never a success", () => {
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  for (const message of ["", "Conflicting inputs (Assets/Test.asset)"]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "failed", { diagnostics: [], message });
    const text = guide(f.state, new Set()).instruction;
    assert.match(text, /Unity compilation failed/);
    assert.equal(text.includes("no diagnostic detail"), !message);
    if (message) assert.ok(text.includes(message));
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  }
});

test("earlier automatic feedback is bounded history during repair, never current evidence", () => {
  const f = start();
  const guide = () => load("src/store/runtimeV2/executionEditorGuidance.ts")
    .runtimeV2ExecutionEditorGuidance(runtime.replayRuntimeV2Events(f.state.events), new Set()).instruction;
  const revise = (v, prev, message, extra = {}) => {
    f.edit(targets[0], hash(v), prev ? hash(prev) : "deleted");
    checkResult(f, message ? "failed" : "passed", { message, ...extra });
  };
  revise("a", null, "Input A failed\nOther detail");
  revise("b", "a", "Input B failed");
  assert.match(guide(), /Input B failed[\s\S]*Previous build only.*Input A failed/);
  assert.doesNotMatch(guide(), /Other detail/);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  revise("c", "b", "Input B failed");
  assert.doesNotMatch(guide(), /Previous build only|Input A failed/);
  revise("d", "c", "Input D failed", { editorVersion: "6000.1.0f1" });
  assert.doesNotMatch(guide(), /Previous build only|Input B failed/);
  revise("e", "d", "", { editorVersion: "6000.1.0f1" });
  assert.doesNotMatch(guide(), /Previous build only|Input D failed/);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("recurring compiler output informs the model without elevating partial diagnostics to verdicts", () => {
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  const decision = load("src/lib/runtime-v2/unityRepairLoop.ts").runtimeV2UnityCompilerDecision;
  const f = start();
  const attempt = (v, prev, message, extra = {}) => {
    f.edit(targets[0], hash(v), prev ? hash(prev) : "deleted");
    checkResult(f, "failed", { message, ...extra });
    const state = runtime.replayRuntimeV2Events(f.state.events);
    assert.equal(decision(state), undefined);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
    return guide(state, new Set()).instruction;
  };
  assert.doesNotMatch(attempt("a", null, "Dependency error"), /appeared before/);
  assert.doesNotMatch(attempt("b", "a", "Missing module"), /appeared before/);
  const repeated = attempt("c", "b", "Dependency error");
  assert.match(repeated, /appeared before/);
  assert.match(repeated, /Previous build only.*Missing module/);
  assert.doesNotMatch(repeated, /reported the same findings/);
  assert.doesNotMatch(attempt("d", "c", "Dependency error", { editorVersion: "6000.1.0f1" }), /appeared before/);
});

test("batch compiler feedback recognizes the same full verdict across edits without settling a failure", () => {
  const { runtimeV2UnityCompilerDecision } = load("src/lib/runtime-v2/unityRepairLoop.ts");
  const guide = load("src/store/runtimeV2/executionEditorGuidance.ts").runtimeV2ExecutionEditorGuidance;
  const issue = { file: targets[0], line: 1, column: 4, code: "CS0246", message: "Missing type" };
  const f = start();
  f.edit(targets[0], hash("a"));
  checkResult(f, "failed", { diagnostics: [issue], batchExitCode: 1 });
  const first = runtimeV2UnityCompilerDecision(f.state);
  assert.equal(first?.repeated, false);
  f.edit(targets[0], hash("b"), hash("a"));
  checkResult(f, "failed", { diagnostics: [{ ...issue, line: 19 }], batchExitCode: 1 });
  const state = runtime.replayRuntimeV2Events(f.state.events);
  assert.deepEqual(runtimeV2UnityCompilerDecision(state), { ...first, repeated: true });
  assert.match(guide(state, new Set()).instruction, /reported the same findings/);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
  f.edit(targets[0], hash("c"), hash("b"));
  checkResult(f, "failed", { diagnostics: [issue], editorVersion: "6000.1.0f1" });
  assert.equal(runtimeV2UnityCompilerDecision(f.state)?.repeated, false);
  f.edit(targets[0], hash("d"), hash("c"));
  checkResult(f, "failed", { diagnostics: [issue], errorCount: 2 });
  assert.equal(runtimeV2UnityCompilerDecision(f.state), undefined);
  f.edit(targets[0], hash("e"), hash("d"));
  checkResult(f, "failed", { diagnostics: Array(12).fill(issue) });
  assert.equal(runtimeV2UnityCompilerDecision(f.state), undefined);
  f.edit(targets[0], hash("f"), hash("e"));
  checkResult(f, "failed", { source: "unknown", diagnostics: [issue] });
  assert.equal(runtimeV2UnityCompilerDecision(f.state), undefined);
});

test("bringing a previous compiler failure back after a passing build is a repeat and never a pass", () => {
  const { runtimeV2UnityCompilerDecision } = load("src/lib/runtime-v2/unityRepairLoop.ts");
  const f = start();
  const failure = { diagnostics: [{ file: targets[0], code: "CS0103", message: "Unknown name", line: 1, column: 9 }] };
  f.edit(targets[0], hash("a"));
  checkResult(f, "failed", failure);
  f.edit(targets[0], hash("b"), hash("a"));
  checkResult(f, "passed");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  f.edit(targets[0], hash("a"), hash("b"));
  checkResult(f, "failed", failure);
  assert.equal(runtimeV2UnityCompilerDecision(f.state)?.repeated, true);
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
  assert.deepEqual(statuses(f.state), ["needs_attention", "needs_attention", "needs_attention"]);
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
  assert.deepEqual(statuses(f.state), ["partial", "partial", "needs_attention"]);
  assert.deepEqual(runtime.deriveExplicitRuntimeV2TurnTasks(f.state).map(item => item.status), tasks.map(item => item.status));
});

function start(admission = {}) {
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
    completionRequirement: { kind: "workspace_change" }, acceptanceCriteria: ["Checks pass"], ...admission });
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

const missing = { source: "dotnet_roslyn", editor: undefined, editorVersion: undefined, targets: undefined,
  message: "DOTNET_REFERENCE_UNAVAILABLE: Missing.dll" };

test("a scoped package absent from the lock blocks the same cumulative build until an input could change", () => {
  const source = "Assets/Weather/Sky.cs";
  const other = "Assets/Tools/Wind.cs";
  const gap = { ...missing, status: "unavailable", kind: "csharp", projectRoot: ".",
    targets: [{ path: source, version: hash("0") }],
    missingPackage: { assembly: "Weather", package: "com.example.cloud", reference: "Missing.dll" } };
  function setup(before, result = gap) {
    const f = start();
    if (before) {
      f.emit("command.scheduled", { command: { run, kind: "execute_tool", phase: "acting", idempotencyKey: "baseline",
        payload: { toolName: "unity_compile_project", runtimeOwnedCSharpBaseline: true, targets: [source] } } });
      f.emit("tool.completed", { idempotencyKey: "baseline", status: "succeeded", effectKind: "observation",
        evidence: [], modelContent: JSON.stringify(result) });
      f.edit(source, hash("a"));
    } else {
      f.edit(source, hash("0"), hash("b"));
      checkResult(f, "unavailable", result);
    }
    f.edit(other, hash("b"));
    f.edit("Assets/Tools/IWind.cs", hash("c"), "deleted");
    return f;
  }
  for (const before of [true, false]) {
    for (const refresh of [
      f => f.edit("Weather.csproj", hash("d")),
      f => f.edit("Packages/packages-lock.json", hash("d")),
      f => f.edit("Assets/Tools/Wind.asmref", hash("d")),
      f => f.edit(source, "deleted", before ? hash("a") : hash("0")),
      f => f.execute("run_command", { command: "restore" }, { effectKind: "external_operation", operationName: "run_command" }),
    ]) {
      const f = setup(before);
      const restored = runtime.replayRuntimeV2Events(f.state.events);
      const check = deriveUnityCompilation(restored);
      assert.equal(check.receipt?.result.status, "unavailable");
      assert.equal(check.expectedVersions[other], hash("b"));
      assert.equal(check.expectedVersions["Assets/Tools/IWind.cs"], hash("c"));
      assert.ok(!runtime.decideNextCommands(restored, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
      assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restored), false);
      const markdown = runtime.buildRuntimeV2FinalProjection(restored, "p", "partial", "incomplete").markdown;
      assert.match(markdown, /Weather\.csproj.*com\.example\.cloud.*Missing\.dll.*packages-lock\.json/);
      refresh(f);
      assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
    }
  }
  for (const patch of [{ missingPackage: undefined }, { targets: [] }, { targets: "corrupt" }, { targets: [null] },
    { targets: [{ path: other, version: hash("0") }] }, { targets: [{ path: source, version: null }] }]) {
    const f = setup(true, { ...gap, ...patch });
    assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
  }
});

test("a missing compiler prerequisite survives source edits without validating them, until its environment can change", () => {
  for (const refresh of [
    f => f.edit("Game.csproj", hash("1")),
    f => f.edit("Project.slnx", hash("1")),
    f => f.edit("Packages/packages-lock.json", hash("1")),
    f => f.edit("Library/PackageManager/projectResolution.json", hash("1")),
    f => f.edit("Library/PackageCache/com.example.plugin@abc/package.json", hash("1")),
    f => f.edit("ProjectSettings/ProjectVersion.txt", hash("1")),
    f => f.edit("Assets/Game.asmdef", hash("1")),
    f => f.edit("Assets/Game.asmdef.meta", hash("1")),
    f => f.edit("Assets/Editor/Inspector.cs", hash("1")),
    f => f.edit("Packages/com.example/Runtime/Utils.cs", hash("1")),
    f => f.edit(targets[0], "deleted", hash("b")),
    f => f.edit("Assets/Plugins/Missing.dll", hash("1")),
    f => f.execute("run_command", { command: "restore && check" }, { status: "failed",
      failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero",
      observedWorkspaceVersions: [{ target: "Game.csproj", previousVersion: hash("0"), version: hash("1") }] }),
    f => f.execute("run_command", { command: "dotnet restore" }, { effectKind: "external_operation", operationName: "run_command" }),
    f => f.emit("guidance.admitted", { text: "References restored. Check again." }),
    f => {
      const requestId = "restore";
      f.emit("run.paused", { blocker: { requestId, reasonCode: "external_state_required",
        evidenceSequence: deriveUnityCompilation(f.state).receipt.sequence, message: "Restore", options: ["recheck", "stop"] } });
      f.emit("run.decision_recorded", { requestId, choice: "recheck" });
      f.emit("run.resumed", { requestId });
    },
  ]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "unavailable", missing);
    const first = deriveUnityCompilation(f.state).receipt.sequence;
    f.edit(targets[0], hash("b"), hash("a"));
    f.execute("run_command", { command: "unity status --until-ready" }, { status: "failed", failureKind: "execution_failed",
      failureReasonCode: "command_timed_out", effectKind: "external_operation", operationName: "run_command" });
    f.edit(targets[1], hash("c"));
    const replay = runtime.replayRuntimeV2Events(f.state.events);
    const check = deriveUnityCompilation(replay);
    assert.equal(check.receipt?.result.status, "unavailable");
    assert.equal(check.receipt.sequence, first);
    assert.deepEqual(check.expectedVersions, { [targets[0]]: hash("b"), [targets[1]]: hash("c") });
    assert.ok(!runtime.decideNextCommands(replay, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
    refresh(f);
    assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
  }
});

test("unrelated writes and their removal do not retry a missing Unity compiler prerequisite", () => {
  for (const root of [".", "Apps/Example"]) {
    const local = path => root === "." ? path : root + "/" + path;
    const f = start();
    f.edit(local(targets[0]), hash("a"));
    checkResult(f, "unavailable", { ...missing, projectRoot: root });
    const first = deriveUnityCompilation(f.state).receipt.sequence;
    for (const path of [local("README.md"), local("QA/Probe.csproj"), local("QA/Program.cs"),
      local("QA/results.json"), local("Assets/Image.png"), ...(root === "." ? [] : ["Game.csproj", "Other/Lib.dll"])]) {
      f.edit(path, hash("d"), "deleted");
      assert.equal(deriveUnityCompilation(f.state).receipt?.sequence, first, path);
      f.edit(path, "deleted", hash("d"));
      assert.equal(deriveUnityCompilation(f.state).receipt?.sequence, first, path);
    }
    f.execute("run_command", { command: "unity status --project-path ." },
      { effectKind: "external_operation", operationName: "run_command" });
    const replay = runtime.replayRuntimeV2Events(f.state.events);
    assert.equal(deriveUnityCompilation(replay).receipt?.sequence, first);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(replay), false);
    f.edit(local("Example.csproj"), hash("1"));
    assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
  }
});

test("an opaque process can restore dependencies before a failure even if tracked files are unchanged", () => {
  for (const command of ["dotnet restore", "unity status && repair", "unity status > Game.csproj",
    "unity status --unknown", "./unity status", "unity status $(restore)"]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "unavailable", missing);
    f.execute("run_command", { command }, { effectKind: "external_operation", operationName: "run_command",
      status: "failed", failureKind: "execution_failed", failureReasonCode: "command_timed_out",
      verifiedUnchangedWorkspaceVersions: [{ target: targets[0], version: hash("a") }] });
    assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile, command);
  }
});

test("old Roslyn passes and diagnostics never carry over to new source or reference versions", () => {
  for (const status of ["passed", "failed"]) {
    for (const path of [targets[0], "Runtime.csproj", "Library/ScriptAssemblies/Weather.dll"]) {
      const f = start();
      f.edit(targets[0], hash("a"));
      checkResult(f, status, { source: "dotnet_roslyn", editor: undefined, editorVersion: undefined,
        sdkVersion: "9.0.100", assemblies: ["Runtime"], errorCount: status === "passed" ? 0 : 1,
        diagnostics: status === "passed" ? [] : [{ file: targets[0], line: 1, column: 1, code: "CS0001", message: "error" }] });
      assert.equal(deriveUnityCompilation(f.state).receipt.result.status, status);
      f.edit(path, hash("b"), hash("a"));
      assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile, path);
    }
  }
});

test("only an unchanged missing prerequisite from a scoped pre-edit check can carry over to the same source", () => {
  for (const { status = "unavailable", target = targets[0], change, replayed, reused = false } of [
    { reused: true }, { status: "passed" }, { status: "failed" }, { replayed: true }, { target: targets[1] },
    { change: "Game.csproj" }, { change: "Packages/manifest.json" }, { change: "notes.md", reused: true },
  ]) {
    const f = start();
    const idempotencyKey = "baseline";
    f.emit("command.scheduled", { command: { run, kind: "execute_tool", phase: "acting", idempotencyKey,
      payload: { toolName: "unity_compile_project", runtimeOwnedCSharpBaseline: true, targets: [targets[0]] } } });
    f.emit("tool.completed", { idempotencyKey, status: "succeeded", effectKind: "observation", evidence: [],
      ...(replayed && { receiptOrigin: "replayed" }),
      modelContent: JSON.stringify({ ...missing, kind: "csharp", projectRoot: ".", status }) });
    assert.equal(deriveUnityCompilation(f.state), null);
    if (change) f.edit(change, hash("1"));
    f.edit(target, hash("b"));
    const replay = runtime.replayRuntimeV2Events(f.state.events);
    assert.equal(deriveUnityCompilation(replay).receipt?.result.status, reused ? "unavailable" : undefined);
    assert.equal(!!runtime.decideNextCommands(replay, editorCheck)[0]?.payload.runtimeOwnedUnityCompile, !reused);
  }
});

test("transient or unrelated compiler failures never suppress a later compiler check", () => {
  for (const extras of [
    { message: "DOTNET_TIMEOUT" },
    { message: "DOTNET_REFERENCE_UNAVAILABLE: Missing.dll", projectRoot: "Elsewhere" },
    { message: "DOTNET_REFERENCE_UNAVAILABLE: Missing.dll", source: "unity_cli" },
  ]) {
    const f = start();
    f.edit(targets[0], hash("a"));
    checkResult(f, "unavailable", { editor: undefined, editorVersion: undefined, source: "dotnet_roslyn", ...extras });
    f.edit(targets[1], hash("b"));
    assert.ok(runtime.decideNextCommands(f.state, editorCheck)[0]?.payload.runtimeOwnedUnityCompile);
  }
});

test("a closed project Editor skips live waits and commands, never batch or independent checks", async () => {
  const probes = [];
  let route = "closed", authorized = true;
  const { resolveRuntimeV2ToolEffectGate } = createTsModuleLoader({
    "../../lib/ipc": { runUnityEditorOperation: async (name, args) => {
      probes.push({ name, ...args });
      if (route === "unreachable") throw new Error("UNITY_EDITOR_UNREACHABLE: connector unavailable");
      return { route };
    } },
    "./executionAuthorization": { validateToolAgainstPhaseAndPlan: () => ({ allowed: true }) },
    "./executionExternalLocalRead": { resolveRuntimeV2ToolAuthorization: async () => authorized
      ? { allowed: true, authorization: {} } : { allowed: false, completion: { status: "blocked", failureReasonCode: "permission" } } },
  })("src/store/runtimeV2/executionToolGateReceipt.ts");
  const f = start();
  async function gate(line, kind = "execute_tool", state = f.state) {
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
    const args = { command: line };
    const command = { run, phase: state.phase, kind, idempotencyKey: "gate-" + state.nextSequence, payload: { toolName: "run_command", arguments: args } };
    const result = await resolveRuntimeV2ToolEffectGate({
      ports: { get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
        context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, phaseLanguage: "zh" }, live: { messages: [] }, logStoreEvent() {} },
      command, toolName: "run_command", args, target: line, signal: new AbortController().signal,
    });
    if (state === f.state && result.completion?.failureReasonCode?.startsWith("unity_editor_")) {
      f.emit("command.scheduled", { command });
      f.emit(result.completion.type, result.completion);
    }
    return result.completion;
  }
  const wait = "unity status --until-ready --project-path .";
  authorized = false;
  assert.equal((await gate(wait))?.failureReasonCode, "permission");
  authorized = true;
  for (const line of ["unity status", "unity pipeline editors", "unity --version", "unity command --help", "unity test .",
    "echo 'unity status --until-ready'", "dotnet build", "unity command editor status --project-path ../outside",
    "unity open . && unity status --until-ready", "unity status --until-ready || dotnet build"]) {
    assert.equal(await gate(line), undefined);
  }
  const explicit = start({ completionRequirement: { kind: "requested_operation", channel: "command", exactCommand: wait } });
  assert.equal(await gate(wait, "execute_tool", explicit.state), undefined);
  const reviewed = start({ approvalRequiredCapabilities: ["workspace_read"] });
  assert.equal(await gate(wait, "execute_tool", reviewed.state), undefined);
  const known = start();
  known.edit(targets[0], hash("a"));
  checkResult(known, "passed");
  assert.equal((await gate(wait, "execute_tool", known.state))?.failureReasonCode, "unity_editor_closed");
  assert.equal(probes.length, 0);
  for (const line of ["which unity && " + wait, "unity status --until-ready 2>&1 | tail -5",
    "unity command editor status --project-path /sandbox", "unity command script recompile"]) {
    const skipped = await gate(line);
    assert.equal(skipped.failureReasonCode, "unity_editor_closed");
    assert.equal(skipped.status, "blocked");
    assert.notEqual(skipped.failureKind, "protocol_invalid");
    assert.match(skipped.presentation.message, /Unity 编辑器.*未启动/);
  }
  const validation = await gate("unity recompile --project-path . --format json --non-interactive --timeout 90", "execute_validation");
  assert.equal(validation?.failureKind, "not_executed");
  assert.deepEqual(validation.evidence, []);
  assert.deepEqual(probes, [{ name: "unity_probe_editor", workspace: "/sandbox", projectRoot: "." }]);
  route = "connected";
  assert.equal(await gate("unity command editor status --project-path Other"), undefined);
  assert.equal(probes.at(-1).projectRoot, "Other");
  f.execute("run_command", { command: "unity status" });
  route = "unreachable";
  assert.equal((await gate(wait))?.failureReasonCode, "unity_editor_unreachable");
  assert.equal((await gate("unity command editor status"))?.failureReasonCode, "unity_editor_unreachable");
  assert.equal(probes.length, 3);
  f.emit("guidance.admitted", { text: "I opened the Editor. Check again." });
  route = "connected";
  assert.equal(await gate(wait), undefined);
  assert.equal(probes.length, 4);
  route = "unavailable";
  assert.equal(await gate(wait), undefined);
});

test("switching between search and read-only commands continues the same discovery until new evidence", () => {
  const { runtimeV2NovelExecutionObservationSequences: novel } = load("src/lib/runtime-v2/executionObservationProgress.ts");
  const f = start();
  const observe = (toolName, args, version) => {
    f.execute(toolName, args, { presentation: { toolName, target: "src" },
      ...(args.command?.startsWith("mv ") ? { effectKind: "external_operation", operationName: toolName } : {}),
      evidence: [{ id: `e${f.state.nextSequence}`, kind: "tool", target: "src", version }] });
    return novel(runtime.replayRuntimeV2Events(f.state.events)).has(f.state.events.at(-1).sequence);
  };
  assert.equal(observe("glob_search", { pattern: "**/*.js" }, "files"), true);
  assert.equal(observe("run_command", { command: "find src -type f | sort" }, "paths"), false);
  assert.equal(observe("grep_search", { query: "module" }, "matches"), false);
  f.edit("src/module.js", hash("a"));
  assert.equal(observe("run_command", { command: "ls src" }, "new-paths"), true);
  assert.equal(observe("grep_search", { query: "export" }, "exports"), false);
  assert.equal(observe("run_command", { command: "mv src/module.js src/new.js" }, "moved"), true);
});

test("Execute counts only new coverage across adjacent, nested and overlapping reads of one version", () => {
  const { runtimeV2NovelExecutionObservationSequences: novel } = load("src/lib/runtime-v2/executionObservationProgress.ts");
  const { ensureVersionedReadFileResultForModel, formatReadFileWindowForModel } = load("src/lib/readFileWindow.ts");
  const f = start();
  const read = (first, last, v = "a") => {
    const path = "src/file.txt";
    const version = hash(v);
    const args = { path, start_line: first, end_line: last };
    const modelContent = ensureVersionedReadFileResultForModel(path,
      formatReadFileWindowForModel(path, `${v}\n2\n3\n4\n5\n6\n`, args), version);
    f.execute("read_file", args, { presentation: { toolName: "read_file", target: path }, modelContent,
      evidence: [{ id: `e${f.state.nextSequence}`, kind: "source", target: path, version }] });
    return novel(runtime.replayRuntimeV2Events(f.state.events)).has(f.state.events.at(-1).sequence);
  };
  assert.equal(read(1, 2), true);
  assert.equal(read(3, 4), true);
  assert.equal(read(2, 3), false);
  assert.equal(read(2, 5), true);
  assert.equal(read(1, 5), false);
  assert.equal(read(2, 3, "b"), true);
});

test("automatic Editor checks follow a complete edit batch, including companion files outside the compiler", () => {
  for (const target of ["Assets/Weather.cs", "Assets/Rain.shader"]) {
    const f = start();
    const calls = [target, "Assets/Rain.config", "docs/notes.md"].map((path, i) => ({
      name: "write_file", id: "edit-" + i, arguments: { path, content: "content" },
    }));
    f.emit("command.scheduled", { command: { run, phase: "acting", kind: "request_model", idempotencyKey: "batch", payload: {} } });
    f.emit("provider.responded", { idempotencyKey: "batch", result: { toolCalls: calls, diagnostics: [] } });
    for (const [i, call] of calls.entries()) {
      if (i) {
        const replay = runtime.replayRuntimeV2Events(f.state.events);
        assert.deepEqual(runtime.decideNextCommands(replay, editorCheck), [], "no Editor import may race the pending file");
        assert.equal(runtime.decideNextCommands(replay)[0].payload.toolCallId, call.id);
        const flush = runtime.decideNextCommands(replay, { ...editorCheck, resultKind: "partial", resultReason: "stopped" });
        assert.equal(flush[0].payload.runtimeOwnedUnityCompile, true);
      }
      f.execute(call.name, call.arguments, { effectKind: "workspace_change", evidence: [
        { kind: "mutation", target: call.arguments.path, version: hash("a"), previousVersion: "deleted", id: "edit-" + i },
      ] }, call.id);
    }
    const [check] = runtime.decideNextCommands(runtime.replayRuntimeV2Events(f.state.events), editorCheck);
    assert.equal(check.payload.runtimeOwnedUnityCompile, true);
    assert.equal(check.payload.target, target);
  }
});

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

test("conclusion and user receipt separate the executed command from expected results and file checks", () => {
  const f = start();
  const path = "src/quota.js";
  f.contract([path], [
    { kind: "finite_command", command: "npm test", cwd: ".", expected_outcome: "Underlying script checks source" },
    { kind: "assertion", file_assertions: [{ path, operator: "contains", text: "quota" }], expected_outcome: "Quota present" },
  ]);
  f.edit(path, hash("c"));
  f.emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const render = (state, language = "en") => runtime.renderRuntimeV2AcceptanceSection(
    runtime.deriveRuntimeV2TerminalAcceptanceFacts(state), language);
  assert.doesNotMatch(render(f.state), /exit code 0/i, "unrun plan slots supply no receipt");
  for (const toolName of ["run_command", "assert_workspace_files"]) {
    const [command] = runtime.decideNextCommands(f.state);
    assert.equal(command.payload.toolName, toolName);
    f.emit("command.scheduled", { command });
    const authority = command.payload.validationAuthority;
    f.emit("validation.completed", {
      idempotencyKey: command.idempotencyKey, passed: true, authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths),
      evidence: [{ id: toolName, kind: "validation", target: toolName, version: "passed" }],
      presentation: { toolName, target: toolName === "run_command" ? "npm test" : "Quota present",
        message: toolName === "run_command" ? "exitCode: 0\nnpm notice run node --check src/quota.js\nPRIVATE_LOG" : "matched" },
    });
  }
  const state = runtime.replayRuntimeV2Events(f.state.events);
  const { buildCompactRuntimeV2ConcludeConversation } = load("src/store/runtimeV2/executionConcludeContext.ts");
  const anchor = buildCompactRuntimeV2ConcludeConversation({ messages: [], aggregate: state, language: "zh" }).at(-1).content;
  assert.match(anchor, /`npm test`.*退出码 0.*通过/);
  assert.match(anchor, /文件内容检查.*通过/);
  assert.doesNotMatch(anchor, /PRIVATE_LOG|node --check/);
  assert.match(render(state), /`npm test`.*exit code 0.*Passed/);
  assert.match(render(state), /File assertions.*Passed/);
  f.edit(path, hash("d"), hash("c"));
  assert.doesNotMatch(render(f.state), /exit code 0/i, "an earlier pass is not evidence for a new version");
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

const resolveObjective = text => load("src/store/runtimeV2/submissionContext.ts")
  .resolveRuntimeV2ObjectiveAdmission({ runtimeRunIntent: "execute", semanticIntent: { workType: "implement" } }, text)
  .completionRequirement;

function answerAfterCheck(f, visibleText) {
  const [command] = runtime.decideNextCommands(f.state);
  assert.equal(command.kind, "request_model");
  f.emit("command.scheduled", { command });
  f.emit("provider.responded", { idempotencyKey: command.idempotencyKey, result: { visibleText, diagnostics: [], toolCalls: [] } });
  return load("src/store/runtimeV2/executionOutcome.ts").runtimeV2ExecuteTerminalDecision({
    aggregate: runtime.replayRuntimeV2Events(f.state.events), signal: new AbortController().signal,
  });
}

test("a project compilation repair remains open when the next error is in a different file", () => {
  const objective = "Fix compilation errors and verify with Unity Editor";
  const f = start({ objective, completionRequirement: resolveObjective(objective) });
  f.edit(targets[0], hash("a"));
  checkResult(f, "failed", { diagnostics: [diagnostic], errorCount: 1 });
  repairRead(f);
  assert.equal(answerAfterCheck(f, "One error remains in Other.cs."), null);
  assert.equal(runtime.decideNextCommands(f.state)[0].payload.mode, "execute");
  f.edit(diagnostic.file, hash("d"), hash("e"));
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  checkResult(f, "passed");
  assert.equal(answerAfterCheck(f, "The project compiles.").resultKind, "success");

  const limited = objective + ". Edit Weather.cs only";
  const scoped = start({ objective: limited, completionRequirement: resolveObjective(limited) });
  scoped.edit(targets[0], hash("a"));
  checkResult(scoped, "failed", { diagnostics: [diagnostic], errorCount: 1 });
  assert.equal(answerAfterCheck(scoped, "An error remains outside the requested scope.").resultKind, "partial");
});

test("an unrelated validation pass cannot settle an actionable compiler error in a changed file", () => {
  const f = start();
  f.edit(targets[0], hash("a"));
  checkResult(f, "failed", { diagnostics: [{ ...diagnostic, file: targets[0] }], errorCount: 1 });
  const [request] = runtime.decideNextCommands(f.state);
  f.emit("command.scheduled", { command: request });
  f.emit("provider.responded", { idempotencyKey: request.idempotencyKey, result: {
    diagnostics: [], toolCalls: [{ name: "run_command", id: "test", arguments: { command: "npm test" } }],
  } });
  const [check] = runtime.decideNextCommands(f.state);
  assert.equal(check.kind, "execute_validation");
  f.emit("command.scheduled", { command: check });
  const authority = check.payload.validationAuthority;
  f.emit("validation.completed", { idempotencyKey: check.idempotencyKey, passed: true, authority,
    ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths),
    evidence: [{ id: "npm", kind: "validation", target: "npm test", version: "passed" }],
    presentation: { toolName: "run_command", target: "npm test" },
  });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(answerAfterCheck(f, "Tests pass but the project still fails to compile."), null);
  f.edit(targets[0], hash("c"), hash("a"));
  checkResult(f, "passed");
  assert.equal(answerAfterCheck(f, "The new version compiles.").resultKind, "success");
});

test("a literal user directory limits direct mutations, revisions and staged children on replay", () => {
  const objective = "请修复渲染问题，仅修改 client/ui 下的代码。验证由我另做。";
  const requirement = resolveObjective(objective);
  assert.equal(requirement.writeDirectory, "client/ui");
  const f = start({ objective, completionRequirement: requirement });
  const state = runtime.replayRuntimeV2Events(f.state.events);
  const { directMutationScopeRejection } = load("src/store/runtimeV2/executionDirectMutationScope.ts");
  const check = (path, toolName = "write_file", args = { path }) =>
    directMutationScopeRejection(state, { toolName, target: path, args }, turn.workspaceKey);
  for (const path of ["client/ui/editor.ts", "./client/ui/views/box.ts", "/sandbox/client/ui/a.ts"]) {
    assert.equal(check(path), null, path);
  }
  for (const path of ["scratch.mjs", "client/ui2/index.ts", "client/ui/../a.ts", "client/ui", "/other/client/ui/main.ts"]) {
    assert.equal(check(path)?.reasonCode, "user_write_directory", path);
  }
  assert.equal(check("client/app.ts", "delete_workspace_path")?.reasonCode, "user_write_directory");
  const patch = "*** Begin Patch\n*** Update File: client/ui/editor.ts\n*** Move to: test/editor.ts\n@@\n-old\n+new\n*** End Patch";
  assert.equal(check("client/ui/editor.ts", "apply_patch", { patch })?.reasonCode, "user_write_directory");
  const delegate = paths => runtime.authorizeRuntimeV2WriteDelegation({
    aggregate: state, workspace: turn.workspaceKey, taskKind: "implement", accessMode: "write",
    implementationOperation: "create", allowedPaths: paths,
    directExecuteScope: { validationCorrectionActive: true, hasContract: false, targetsAllowed: true },
  });
  assert.equal(delegate(["client/ui/test.ts"]).allowed, true);
  assert.equal(delegate(["client/ui/test.ts", "extra.ts"]).reasonCode, "user_write_directory");
  const revise = path => contractTools.validateRuntimeV2ExecutionContractSubmission({ aggregate: state, args: {
    summary: "Add a check", root_causes: ["Incorrect rendering"],
    changes: [{ operation: "create", targets: [path], change: "Check layouts", expected_outcome: "Box fits" }],
    validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Tests pass" }],
  } });
  assert.equal(revise("client/ui/check.ts").allowed, true);
  assert.match(revise("extra.ts").reason, /client\/ui/);
  // Even a recorded contract outside that directory cannot broaden the user's instruction.
  f.contract(["extra.ts"]);
  assert.equal(directMutationScopeRejection(f.state, { toolName: "write_file", args: { path: "extra.ts" }, target: "extra.ts" },
    turn.workspaceKey)?.reasonCode, "user_write_directory");
});

test("a fixed change scope alone never guesses a directory from examples, multiple roots or exclusions", () => {
  for (const [text, expected] of [
    ["仅修改 src 下的代码。", "src"], ["只改 Assets/Scripts/Game 下的 C#。", "Assets/Scripts/Game"],
    ["Only edit files under `./lib/worker/`.", "lib/worker"], ["Only change code in modules/parse.", "modules/parse"],
  ]) assert.equal(resolveObjective(text).writeDirectory, expected, text);
  for (const text of ["只改当前文件", "不只改 src 下的代码。", "仅修改 src 和 test 下的代码。", "仅修改 src 下的代码和文档中的示例。",
    "Only change code in production.", "如果需要，只改 src 下的代码。", "Only modify files in src and test.", "Only edit files in ../other.", "Do not change code in lib.", "Review the example.\n> Only edit files in src.",
    "仅修改 src 下的代码。只改 test 下的代码。", "修复日志。\n```\n仅修改 src 下的代码。\n```"]) {
    assert.equal(resolveObjective(text).writeDirectory, undefined, text);
  }
});

test("compilation repair is an explicit request, independent from file-scope limits and validation alone", () => {
  for (const text of ["修复所有编译错误，不要启动 Unity 编辑器", "更新模块，确保 C# 编译通过", "Fix compilation errors", "Make sure the project compiles",
    "完成 C# 编译验证和自动修复", "Compile and fix any errors", "修复编译错误，不要修改其他文件"]) {
    assert.equal(resolveObjective(text).repairCompilation, true, text);
  }
  for (const text of ["修改流程，验证编译", "不要修复已有的编译错误", "Fix logging and verify compilation", "Fix log encoding and report compiler errors",
    "修复编码，报告编译错误", "Compile without fixing errors", "Change it.\n> Fix compiler errors"]) {
    assert.equal(resolveObjective(text).repairCompilation, undefined, text);
  }
  for (const text of ["只修复编译错误", "Only fix compilation errors"]) {
    assert.equal(resolveObjective(text).fixedChangeScope, undefined, text);
  }
  for (const text of ["仅对这三个文件做修改", "仅限以下文件", "Fix compilation issues only in src/a.cs", "Edit app.cs only"]) {
    assert.equal(resolveObjective(text).fixedChangeScope, true, text);
  }
});

const compactRepair = { repair_target: diagnostic.file, revision_reason: "CS0029 on the return statement requires a type-safe conversion." };
function repairRead(f, version = hash("e"), status = {}) {
  const content = "line\n".repeat(8) + "return value;";
  const modelContent = load("src/lib/readFileWindow.ts").formatReadFileWindowPayloadForModel(diagnostic.file, {
    contentVersion: version, startLine: 1, endLine: 9, totalLines: 9, content, totalChars: content.length, truncated: false,
  });
  f.execute("read_file", { path: diagnostic.file }, {
    modelContent, evidence: [{ id: "read-" + f.state.nextSequence, kind: "source", target: diagnostic.file, version }], ...status,
  });
}

function failedCsharp(text = "Update the module and fix compilation errors", origin = "preexisting", receipt = {}, admission = {}) {
  const f = start({ objective: text, completionRequirement: resolveObjective(text), ...admission });
  for (const path of targets) f.execute("read_file", { path }, {
    evidence: [{ id: "read-" + path, kind: "source", target: path, version: hash("0") }],
  });
  f.contract(targets, staticChecks);
  f.edit(targets[0], hash("a"));
  f.edit(targets[1], hash("b"));
  checkResult(f, "failed", {
    source: "dotnet_roslyn", editor: undefined, editorVersion: undefined, sdkVersion: "9.0.100", assemblies: ["Sample"],
    diagnostics: [{ ...diagnostic, version: hash("e"), origin }], errorCount: 1, ...receipt,
  });
  return f;
}

const contractTools = load("src/store/runtimeV2/executionContract.ts");
const proposal = (f, args = compactRepair) => contractTools.validateRuntimeV2ExecutionContractSubmission({ aggregate: f.state, args });

function repairCatalog(aggregate) {
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, updatedAt: 1, revision: 1 });
  const ports = { context: { ...turn, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey },
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }) };
  const tools = load("src/store/runtimeV2/executionProviderTools.ts").selectRuntimeV2ProviderToolDefinitions({
    ports, command: { run, kind: "request_model", payload: { mode: "execute" } },
    available: [contractTools.RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL, { type: "function",
      function: { name: "replace_in_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  });
  return name => tools.find(tool => tool.function.name === name).function.parameters;
}

test("a .NET compiler scope repair appends only the exact diagnosed file after a versioned read", () => {
  const f = failedCsharp();
  const guide = () => load("src/store/runtimeV2/executionEditorGuidance.ts")
    .runtimeV2ExecutionEditorGuidance(f.state, new Set(["record_execution_contract"])).instruction;
  assert.equal(proposal(f).allowed, false);
  assert.match(guide(), /read_file/);
  assert.equal(repairCatalog(f.state)("record_execution_contract").properties.repair_target, undefined);
  repairRead(f);
  assert.equal(repairCatalog(f.state)("replace_in_file").properties.path.enum, undefined);
  assert.deepEqual(repairCatalog(f.state)("record_execution_contract").properties.repair_target.enum, [diagnostic.file]);
  assert.match(guide(), /repair_target/);
  assert.equal(proposal(f).allowed, true);
  for (const args of [{ ...compactRepair, repair_target: "Assets/Elsewhere.cs" }, { ...compactRepair, revision_reason: "" },
    { ...compactRepair, changes: [] }, { ...compactRepair, validations: [] }]) assert.equal(proposal(f, args).allowed, false);
  const previous = contractTools.deriveRuntimeV2ExecutionContract(f.state);
  const result = contractTools.recordAdmittedRuntimeV2Contract(f.state, compactRepair);
  f.execute("record_execution_contract", compactRepair, { executionContractReceipt: result.receipt, modelContent: result.modelContent });
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  const contract = contractTools.deriveRuntimeV2ExecutionContract(replay);
  assert.equal(contract.revision, 2);
  assert.deepEqual(contract.validations, previous.validations);
  assert.deepEqual(contract.changes.slice(0, -1), previous.changes);
  assert.equal(contract.changes.at(-1).operation, "modify");
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(replay).pendingTargets, [diagnostic.file]);
  assert.equal(repairCatalog(replay)("replace_in_file").properties.path.enum, undefined);
  assert.equal(proposal(f).allowed, false);
  f.edit(diagnostic.file, hash("d"), hash("e"));
  assert.equal(deriveUnityCompilation(f.state).receipt, undefined);
  assert.equal(deriveUnityCompilation(f.state).expectedVersions[diagnostic.file], hash("d"));
});

test("new failures can be corrected, while pre-existing errors require requested repair and a current source match", () => {
  const fresh = failedCsharp("Update scripts", "new");
  repairRead(fresh);
  assert.equal(proposal(fresh).allowed, true);
  for (const f of [failedCsharp("Update scripts"), failedCsharp("Update scripts", "unknown"),
    failedCsharp("Only edit the listed files and fix compile errors", "new"),
    failedCsharp("只改这两个文件，修复编译错误"), failedCsharp("修复编译错误，不要修改其他文件"),
    failedCsharp(undefined, "new", {}, { capabilityRestrictions: ["workspace_write"] }),
    failedCsharp(undefined, "new", {}, { constraints: ["read_only"] }),
    failedCsharp(undefined, "new", { source: "unity_cli" }), failedCsharp(undefined, "new", { projectRoot: "Different" }),
    failedCsharp(undefined, "new", { targets: [] }), failedCsharp(undefined, "new", { diagnostics: [diagnostic] })]) {
    repairRead(f);
    assert.equal(proposal(f).allowed, false, f.state.objective.text);
  }
  const f = failedCsharp();
  repairRead(f, hash("e"), { receiptOrigin: "replayed" });
  assert.equal(proposal(f).allowed, false);
  repairRead(f, hash("e"), { modelContent: "summary" });
  assert.equal(proposal(f).allowed, false);
  repairRead(f);
  repairRead(f, hash("f"));
  assert.equal(proposal(f).allowed, false);
  const stale = failedCsharp();
  repairRead(stale);
  stale.edit(targets[1], hash("c"), hash("b"));
  assert.equal(proposal(stale).allowed, false);
});

test("an offline workspace change rejects Editor tools and direct Editor launches while allowing Roslyn", () => {
  const { runtimeV2ToolCapabilityRestriction } = load("src/store/runtimeV2/executionAuthorizationContext.ts");
  const f = start({ completionRequirement: resolveObjective("Fix the compilation errors without launching Unity Editor") });
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: f.state, updatedAt: 1, revision: 1 });
  const ports = { context: { ...turn, runWorkspace: turn.workspaceKey }, live: { authorization: {
    toolCatalog: { lookup: name => name === "remote" ? { status: "resolved", entry: { source: "mcp", mcpTool: {
      _mainMcpOrigin: { connector: "unity_official", remoteName: "console" },
    } } } : { status: "missing" } },
  } }, get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }) };
  for (const name of ["unity_create_scene", "capture_unity_game_view", "unity_cli_console", "enable_unity_official_mcp", "remote"]) {
    assert.ok(runtimeV2ToolCapabilityRestriction(ports, name), name);
  }
  for (const command of ["unity test . --mode PlayMode --filter Game.Tests", "unity recompile", "open -a Unity",
    '"/Applications/Unity Hub/Unity.app/Contents/MacOS/Unity" -batchmode', "Tuanjie.exe -quit"]) {
    assert.ok(runtimeV2ToolCapabilityRestriction(ports, "run_command", { command }), command);
  }
  assert.equal(runtimeV2ToolCapabilityRestriction(ports, "run_command", { command: "dotnet exec csc.dll" }), null);
  assert.equal(runtimeV2ToolCapabilityRestriction(ports, "run_command", { command: "cat Assets/Unity.cs" }), null);
  assert.equal(runtimeV2ToolCapabilityRestriction(ports, "read_file", { path: "Assets/Actor.cs" }), null);
});

test("an offline-only constraint still permits a source-proved contract revision, and stale evidence does not", () => {
  const f = failedCsharp(undefined, "preexisting", {}, { constraints: ["Do not launch Unity Editor"] });
  repairRead(f);
  assert.equal(proposal(f).allowed, true);
  f.execute("read_file", { path: targets[1] }, {
    evidence: [{ id: "drift", kind: "source", target: targets[1], version: hash("c") }],
  });
  assert.equal(proposal(f).allowed, false);
});

test("the absence of an execution contract cannot turn a separately reported existing error into write authority", () => {
  const f = start({ objective: "Improve the simulation" });
  f.edit(targets[0], hash("a"));
  checkResult(f, "failed", {
    source: "dotnet_roslyn", editor: undefined, editorVersion: undefined, sdkVersion: "9.0.100", assemblies: ["Weather"],
    diagnostics: [{ ...diagnostic, version: hash("e"), origin: "preexisting" }], errorCount: 1,
  });
  repairRead(f);
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: f.state, updatedAt: 1, revision: 1 });
  const ports = { context: { ...turn, runWorkspace: turn.workspaceKey }, live: { authorization: {
    toolCatalog: { lookup: () => ({ status: "missing" }) },
  } }, get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }) };
  const reject = load("src/store/runtimeV2/executionAuthorization.ts").validateToolAgainstPhaseAndPlan({
    ports, command: { run, kind: "execute_tool", payload: {} }, toolName: "replace_in_file",
    args: { path: diagnostic.file }, target: diagnostic.file,
  });
  assert.equal(reject.reasonCode, "compiler_repair_scope");
});

test("command task with non-code supporting file and superseded recoverable preflight error settles directly as success", () => {
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const { deriveRuntimeV2TerminalAcceptanceFacts, renderRuntimeV2AcceptanceSection } = load("src/lib/runtime-v2/terminalFacts.ts");
  const makeRun = (completionRequirement = { kind: "requested_operation", channel: "command" }) => {
    const f = start({ objective: "Initialize repository and make initial commit", completionRequirement });
    const runCmd = (command, status = "succeeded", extra = {}) => {
      const id = `cmd-${f.state.nextSequence}`;
      const cmdObj = { kind: "execute_tool", idempotencyKey: id, phase: f.state.phase, run,
        payload: { toolName: "run_command", arguments: { command, cwd: ".", description: command }, toolCallId: id } };
      f.emit("command.scheduled", { command: cmdObj });
      f.emit("tool.completed", {
        idempotencyKey: id, status,
        evidence: status === "succeeded" ? [{ id: `ev-${f.state.nextSequence}`, kind: "tool", target: command, version: hash(command) }] : [],
        presentation: { toolName: "run_command", target: command },
        ...extra,
      });
    };
    const answer = (visibleText = "Repository initialized, .gitignore added, and initial commit verified.") => {
      const reqId = `req-${f.state.nextSequence}`;
      f.emit("command.scheduled", { command: { kind: "request_model", idempotencyKey: reqId, phase: f.state.phase, run, payload: { mode: "execute" } } });
      f.emit("provider.responded", { idempotencyKey: reqId, result: { toolCalls: [], diagnostics: [], visibleText } });
    };
    return { f, runCmd, answer };
  };

  // Positive: non-code supporting file (.gitignore), recoverable shell_variable_expansion superseded by succeeding commit + verify.
  const ok = makeRun();
  ok.runCmd("git init");
  ok.f.edit(".gitignore", hash("1"));
  ok.runCmd('git -c user.name="$USER" commit -m "init"', "blocked", {
    failureKind: "not_authorized",
    failureReasonCode: "shell_variable_expansion",
  });
  ok.runCmd('git commit -m "init" && git log --oneline && git status --short');
  ok.answer();
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(ok.f.state), true);
  assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition(ok.f.state, { isMutationToolName: name => name === "write_file" }), null);
  const okOutcome = runtimeV2ExecuteTerminalDecision({ aggregate: ok.f.state, signal: new AbortController().signal, language: "zh" });
  assert.equal(okOutcome?.resultKind, "success");
  assert.match(okOutcome?.finalMarkdown || "", /initial commit verified/);
  const okFacts = deriveRuntimeV2TerminalAcceptanceFacts(ok.f.state);
  assert.equal(okFacts.commandOperationVerified, true);
  assert.match(renderRuntimeV2AcceptanceSection(okFacts, "zh"), /命令操作验证/);

  // Negative 1: editing an executable code file (.ts / .cs) STILL requires validation and enters validating.
  for (const codePath of ["src/index.ts", "Assets/Scripts/Player.cs"]) {
    const code = makeRun();
    code.runCmd("git init");
    code.f.edit(codePath, hash("2"));
    code.runCmd("git status --short");
    assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(code.f.state), false, codePath);
    assert.equal(
      runtime.decideRuntimeV2ExecutePhaseTransition(code.f.state, { isMutationToolName: name => name === "write_file" })?.to,
      "validating",
      codePath,
    );
  }

  // Negative 2: editing a non-code file with NO succeeding command after the edit does NOT settle as success.
  const noPostCmd = makeRun();
  noPostCmd.runCmd("git init");
  noPostCmd.f.edit(".editorconfig", hash("3"));
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(noPostCmd.f.state), false);

  // Negative 3: explicit permission denial keeps allSettled false even after a later succeeding command.
  const permDenied = makeRun();
  permDenied.runCmd("git init");
  permDenied.f.edit(".gitignore", hash("4"));
  permDenied.runCmd("git remote add origin https://example.test/repo.git", "blocked", {
    failureKind: "not_authorized",
    failureReasonCode: "permission",
  });
  permDenied.runCmd("git status --short");
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(permDenied.f.state), false);

  // Negative 4: failure AFTER the latest succeeding command keeps allSettled false.
  const trailingFail = makeRun();
  trailingFail.runCmd("git init");
  trailingFail.f.edit(".gitignore", hash("5"));
  trailingFail.runCmd("git commit -m init");
  trailingFail.runCmd("git status --short", "failed", {
    failureKind: "execution_failed",
    failureReasonCode: "command_exit_nonzero",
  });
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(trailingFail.f.state), false);

  // Positive 2: narrow requirement (action: "git:init") still settles when a later recoverable mutating command error is corrected by a succeeding mutating command.
  const narrowOk = makeRun({ kind: "requested_operation", channel: "command", action: "git:init" });
  narrowOk.runCmd("git init");
  narrowOk.f.edit(".gitignore", hash("6"));
  narrowOk.runCmd('git -c user.name="$USER" commit -m "init"', "blocked", {
    failureKind: "not_authorized",
    failureReasonCode: "shell_variable_expansion",
  });
  narrowOk.runCmd('git commit -m "init"');
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(narrowOk.f.state), true);

  // Negative 5: read-only inspection (ls / git status --short) does NOT supersede a failed mutating command.
  for (const requirement of [
    { kind: "requested_operation", channel: "command" },
    { kind: "requested_operation", channel: "command", action: "git:init" },
  ]) {
    for (const [failureStatus, failureKind, failureReasonCode] of [
      ["failed", "execution_failed", "command_exit_nonzero"],
      ["blocked", "not_authorized", "shell_variable_expansion"],
    ]) {
      for (const inspection of ["ls", "git status --short"]) {
        const readOnlyAfterFail = makeRun(requirement);
        readOnlyAfterFail.runCmd("git init");
        readOnlyAfterFail.f.edit(".gitignore", hash("7"));
        readOnlyAfterFail.runCmd('git commit -m "init"', failureStatus, {
          failureKind,
          failureReasonCode,
        });
        readOnlyAfterFail.runCmd(inspection);
        assert.equal(
          runtime.runtimeV2CommandTaskReadyForConclusion(readOnlyAfterFail.f.state),
          false,
          `${JSON.stringify(requirement)} / ${failureReasonCode} / ${inspection}`,
        );
      }
    }
  }

  // Negative 6: a real execution failure (command_exit_nonzero) is NOT superseded even by a different succeeding mutating command.
  const realFailDifferentMutation = makeRun();
  realFailDifferentMutation.runCmd("git init");
  realFailDifferentMutation.f.edit(".gitignore", hash("8"));
  realFailDifferentMutation.runCmd('git commit -m "init"', "failed", {
    failureKind: "execution_failed",
    failureReasonCode: "command_exit_nonzero",
  });
  realFailDifferentMutation.runCmd("git add .");
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(realFailDifferentMutation.f.state), false);
});

function commandReceipt(f, command, result = {}, cwd = ".") {
  f.execute("run_command", { command, cwd }, {
    evidence: [{ kind: "tool", id: "shell-" + f.state.nextSequence, target: command, version: hash("a") }], ...result,
  });
}

function validationReceipt(f, command, result = {}, cwd = ".") {
  const idempotencyKey = "check-" + f.state.nextSequence;
  const authority = runtime.resolveRuntimeV2DirectExecuteValidationAuthority({
    aggregate: f.state, objective: f.state.objective, turnId: turn.turnId, validationId: idempotencyKey,
  });
  f.emit("command.scheduled", { command: { run, kind: "execute_validation", phase: f.state.phase, idempotencyKey,
    payload: { toolName: "run_command", arguments: { command, cwd }, ...(authority && { validationAuthority: authority }) } } });
  f.emit("validation.completed", { idempotencyKey, passed: true,
    ...(authority && { authority, ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths) }),
    presentation: { toolName: "run_command", target: command },
    evidence: [{ kind: "validation", id: "check-" + f.state.nextSequence, target: command, version: hash("b") }], ...result,
  });
}

test("a denied isolated probe never counts as a check or invalidates a current independent project pass", () => {
  const denied = (f, tool = "run_isolated_test", extras = {}) => f.execute(tool, { command: "node probe.mjs" }, {
    status: "blocked", failureKind: "not_authorized", effectKind: undefined, presentation: { toolName: tool, target: "node probe.mjs" }, ...extras,
  });
  const edited = (admission = {}) => {
    const f = start(admission);
    f.edit("src/mail.ts", hash("d"));
    return f;
  };
  const f = edited();
  validationReceipt(f, "npm test");
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), true);
  denied(f);
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(replay), true);
  const facts = load("src/lib/runtime-v2/terminalFacts.ts");
  const report = facts.deriveRuntimeV2TerminalAcceptanceFacts(replay);
  assert.equal(report.automatedValidations.totalCount, 1);
  assert.equal(report.isolatedTests.length, 0);
  assert.match(facts.renderRuntimeV2AcceptanceSection(report, "zh"), /临时检查.*未执行/);
  assert.match(facts.renderRuntimeV2AcceptanceSection(report, "en"), /isolated check.*not run/i);
  f.edit("src/mail.ts", hash("e"), hash("d"));
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
  for (const [tool, extras] of [
    ["run_command", {}], ["run_isolated_test", { status: "failed", failureKind: "execution_failed" }],
    ["run_isolated_test", { receiptOrigin: "replayed" }], ["run_isolated_test", { effectKind: "external_operation" }],
  ]) {
    const g = edited();
    validationReceipt(g, "npm test");
    denied(g, tool, extras);
    assert.equal(runtime.runtimeV2NaturalConclusionReady(g.state), false, tool);
  }
  const missing = edited();
  denied(missing);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(missing.state), false);
  const interaction = edited({ acceptanceEvidenceRequirements: ["interaction"] });
  validationReceipt(interaction, "npm run build");
  denied(interaction);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(interaction.state), false);
});

const commandOperation = { completionRequirement: { kind: "requested_operation", channel: "command" } };
const commandSummary = state => load("src/lib/chat/turnValidationSummary.ts").turnValidationSummary(state, "zh");

test("standalone checks advance only the matching steps in an older checklist and survive cold replay", () => {
  const f = start(commandOperation);
  const tasks = ["安装依赖 npm install", "TypeScript 类型检查", "前端 vite build", "无头截图验证", "Rust cargo check"]
    .map((title, i) => ({ title, kind: i ? "verify" : "compile", status: i ? "pending" : "in_progress" }));
  f.execute("update_tasks", { tasks });
  commandReceipt(f, "npm install");
  validationReceipt(f, "npm run typecheck");
  assert.deepEqual(statuses(f.state), ["completed", "completed", "pending", "pending", "pending"]);
  assert.equal(commandSummary(f.state).label, "已通过 1 项检查");
  finish(f, "success");
  const replay = runtime.replayRuntimeV2Events(f.state.events);
  assert.deepEqual(statuses(replay), ["completed", "completed", "needs_attention", "needs_attention", "needs_attention"]);
  assert.equal(runtime.deriveExplicitRuntimeV2TurnTasks(replay)[0].status, "in_progress");
});

test("an exact command is display metadata, scoped by directory and outcome, never an executable or success signal", () => {
  const f = start(commandOperation);
  const tasks = [
    { title: "Prepare", status: "pending", command: "tools/prepare" },
    { title: "Client", status: "pending", kind: "verify", command: "go test ./...", cwd: "client" },
    { title: "Server", status: "completed", kind: "verify", command: "go test ./...", cwd: "./server" },
    { title: "Package", status: "pending", command: "tools/package" },
  ];
  for (const invalid of [{ command: " " }, { cwd: "../outside" }, { cwd: "/elsewhere" }, { command: undefined, cwd: "src" }]) {
    assert.equal(runtime.validateRuntimeV2TurnTasksSubmission({ tasks: [{ ...tasks[0], ...invalid }] }).ok, false);
  }
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
  assert.equal(runtime.decideNextCommands(f.state)[0].kind, "request_model");
  assert.deepEqual(statuses(f.state), ["pending", "pending", "pending", "pending"]);
  commandReceipt(f, "tools/prepare", { receiptOrigin: "replayed" });
  commandReceipt(f, "tools/package", { status: "blocked", failureReasonCode: "provider_batch_predecessor_failed" });
  validationReceipt(f, "go test ./...", { failureKind: "not_executed" }, "server");
  validationReceipt(f, "go test ./...", { passed: false, failureKind: "execution_failed" }, "client");
  assert.deepEqual(statuses(f.state), ["pending", "failed", "pending", "pending"]);
  assert.equal(commandSummary(f.state).level, "failed");
  commandReceipt(f, "tools/prepare");
  validationReceipt(f, "go test ./...", {}, "./client/");
  validationReceipt(f, "go test ./...", {}, "server");
  assert.equal(commandSummary(f.state).label, "已通过 2 项检查");
  finish(f, "canceled");
  assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), ["completed", "completed", "completed", "canceled"]);
});

test("a validation binds to the latest file revision and never checks off a separate commit", () => {
  const f = start();
  f.execute("update_tasks", { tasks: [
    { title: "Configure app.settings.json", kind: "change", status: "pending" },
    { title: "Check", command: "npm test", kind: "verify", status: "pending" },
    { title: "git commit", kind: "verify", status: "pending" },
  ] });
  f.edit("config/app.settings.json", hash("a"));
  validationReceipt(f, "npm test");
  assert.deepEqual(statuses(f.state), ["applied", "completed", "pending"]);
  f.edit("config/app.settings.json", hash("b"), hash("a"));
  assert.deepEqual(statuses(f.state), ["applied", "pending", "pending"]);
  validationReceipt(f, "npm test");
  commandReceipt(f, "git commit --dry-run");
  assert.deepEqual(statuses(f.state), ["applied", "completed", "pending"]);
  commandReceipt(f, 'git commit -m "Theme"');
  finish(f, "success");
  assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), ["completed", "completed", "completed"]);
});

test("a legacy generated artifact needs independent confirmation and an unambiguous path on terminal success", () => {
  for (const variant of ["confirmed", "different", "ambiguous", "failed", "partial", "unrelated"]) {
    const f = start();
    f.execute("update_tasks", { tasks: [{ title: "Export webp resource", kind: "change", status: "pending" }] });
    commandReceipt(f, "tools/export", { modelContent: "Output /sandbox/icons/a.webp" });
    commandReceipt(f, variant === "unrelated" ? "tools/log" : 'git commit -m "Theme"', {
      modelContent: " create mode 100644 icons/" + (variant === "different" ? "b" : "a") + ".webp" +
        (variant === "ambiguous" ? "\n create mode 100644 icons/c.webp" : ""),
      ...(variant === "failed" && { status: "failed", failureKind: "execution_failed" }),
    });
    assert.deepEqual(statuses(f.state), ["pending"]);
    finish(f, variant === "partial" ? "partial" : "success");
    assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), [variant === "confirmed" ? "completed" : "needs_attention"], variant);
  }
});

test("a different check, ambiguous directories and an uncommitted git action stay open on a successful turn", () => {
  const f = start(commandOperation);
  f.execute("update_tasks", { tasks: [
    { title: "cargo test", status: "pending" },
    { title: "go test", status: "pending", kind: "verify" },
    { title: "git commit", status: "pending", kind: "verify" },
    { title: "Build", status: "pending", command: "npm run build" },
  ] });
  validationReceipt(f, "npm test");
  validationReceipt(f, "go test", {}, "client");
  validationReceipt(f, "go test", {}, "server");
  commandReceipt(f, "git commit -m trial || true");
  validationReceipt(f, "npm run build", {}, "app");
  finish(f, "success");
  assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), ["needs_attention", "needs_attention", "needs_attention", "needs_attention"]);
});

test("a rejected checklist cannot poison a verified edit or hide its next complete visual reply", () => {
  const f = start();
  f.edit("src/theme.ts", hash("1"));
  validationReceipt(f, "npm test");
  const pending = [{ title: "Edit", kind: "change", status: "pending", targets: ["src/other.ts"] }];
  f.execute("update_tasks", { tasks: pending }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: pending }) });
  const invalid = [{ title: "Build", status: "completed", evidence_ids: ["E1", "E1"] }];
  assert.throws(() => runtime.executeUpdateTurnTasksReceiptJson({ tasks: invalid }), /evidence_ids/);
  f.execute("update_tasks", { tasks: invalid }, { status: "blocked", failureKind: "protocol_invalid",
    failureReasonCode: "turn_tasks_invalid", effectKind: undefined });
  assert.equal(runtime.runtimeV2PostValidationActions(f.state).allSettled, true);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false, "rejection must preserve outstanding targets");
  const tasks = [{ title: "Build", kind: "verify", status: "completed", command: "npm test" }];
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), true);
  const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
  assert.equal(canRuntimeV2RequestConcludeWithProse({ aggregate: runtime.replayRuntimeV2Events(f.state.events), requestMode: "execute" }), true);
  const visibleText = "Updated the theme list.\n\n```present_visual\n<div>Light</div>\n```";
  f.emit("command.scheduled", { command: { run, phase: "acting", kind: "request_model", idempotencyKey: "answer", payload: { mode: "execute" } } });
  f.emit("provider.responded", { idempotencyKey: "answer", result: { toolCalls: [], diagnostics: [], visibleText } });
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(f.state), visibleText);
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  assert.equal(runtimeV2ExecuteTerminalDecision({ aggregate: f.state, language: "en", signal: new AbortController().signal })?.resultKind, "success");
  f.edit("src/theme.ts", hash("2"), hash("1"));
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false, "later changes require fresh validation");
});

test("a checklist grants no command evidence and cannot close an unrelated failed operation", () => {
  const f = start(commandOperation);
  const tasks = [{ title: "Build", status: "completed", command: "npm test" }];
  const update = () => f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  update();
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
  commandReceipt(f, "npm test", { status: "failed", failureKind: "execution_failed", evidence: [] });
  update();
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
});

test("post-validation shell preflight rejections and failed isolated probes are superseded by corrected runs while real denials stay blocked", () => {
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const answer = (f, text = "Alignment benchmark complete.") => {
    const reqId = `req-${f.state.nextSequence}`;
    f.emit("command.scheduled", { command: { kind: "request_model", idempotencyKey: reqId, phase: f.state.phase, run, payload: { mode: "validate" } } });
    f.emit("provider.responded", { idempotencyKey: reqId, result: { toolCalls: [], diagnostics: [], visibleText: text } });
  };

  // Wave 2: py_compile passes -> shell_workspace_path_escape -> corrected run_command succeeds.
  const wave2 = start(commandOperation);
  wave2.edit("workers/asr-worker/asr_engine.py", hash("1"));
  wave2.edit("workers/asr-worker/_test/bench_align.py", hash("2"));
  validationReceipt(wave2, "python3 -m py_compile workers/asr-worker/asr_engine.py workers/asr-worker/_test/bench_align.py");
  commandReceipt(wave2, "python3 _test/bench_align.py ../../artifacts/clip.wav", {
    status: "blocked", failureKind: "protocol_invalid", failureReasonCode: "shell_workspace_path_escape", effectKind: undefined, evidence: [],
  });
  commandReceipt(wave2, "python3 workers/asr-worker/_test/bench_align.py artifacts/clip.wav");
  answer(wave2);
  assert.equal(runtime.runtimeV2PostValidationActions(wave2.state).allSettled, true);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(wave2.state), true);
  const wave2Outcome = runtimeV2ExecuteTerminalDecision({ aggregate: wave2.state, signal: new AbortController().signal, language: "zh" });
  assert.equal(wave2Outcome?.resultKind, "success");

  // Wave 1: py_compile passes -> failed isolated probe -> trusted_execution_rejected shell -> blocked isolated probe -> passing isolated probe on current sources.
  const wave1 = start(commandOperation);
  wave1.edit("workers/asr-worker/asr_engine.py", hash("1"));
  validationReceipt(wave1, "python3 -m py_compile workers/asr-worker/asr_engine.py");
  wave1.execute("run_isolated_test", { command: "python3 probe.py" }, {
    status: "failed", failureKind: "execution_failed", effectKind: "observation", evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 probe.py" },
    isolatedTest: { sources: [], sourcesCurrent: true, outcome: "process_failed", exitCode: 1, cleanup: { verified: true } },
  });
  commandReceipt(wave1, "TMPD=$(mktemp -d) && python3 probe.py", {
    status: "blocked", failureKind: "protocol_invalid", failureReasonCode: "trusted_execution_rejected", effectKind: undefined, evidence: [],
  });
  wave1.execute("run_isolated_test", { command: "python3 ../probe.py" }, {
    status: "blocked", failureKind: "not_authorized", failureReasonCode: "shell_workspace_path_escape", effectKind: undefined, evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 ../probe.py" },
  });
  wave1.execute("run_isolated_test", { command: "python3 probe_fixed.py" }, {
    status: "succeeded", effectKind: "observation", evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 probe_fixed.py" },
    isolatedTest: { sources: [], sourcesCurrent: true, outcome: "exited_zero", exitCode: 0, cleanup: { verified: true } },
  });
  answer(wave1);
  assert.equal(runtime.runtimeV2PostValidationActions(wave1.state).allSettled, true);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(wave1.state), true);
  const wave1Outcome = runtimeV2ExecuteTerminalDecision({ aggregate: wave1.state, signal: new AbortController().signal, language: "zh" });
  assert.equal(wave1Outcome?.resultKind, "success");

  // Negative 1: trailing blocked run_command (shell_workspace_path_escape) with no succeeding command/probe stays unsettled.
  const trailingBlock = start(commandOperation);
  trailingBlock.edit("workers/asr-worker/asr_engine.py", hash("1"));
  validationReceipt(trailingBlock, "python3 -m py_compile workers/asr-worker/asr_engine.py");
  commandReceipt(trailingBlock, "python3 _test/bench_align.py ../../artifacts/clip.wav", {
    status: "blocked", failureKind: "protocol_invalid", failureReasonCode: "shell_workspace_path_escape", effectKind: undefined, evidence: [],
  });
  assert.equal(runtime.runtimeV2PostValidationActions(trailingBlock.state).allSettled, false);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(trailingBlock.state), false);

  // Negative 2: trailing failed run_isolated_test stays unsettled.
  const trailingIsoFail = start(commandOperation);
  trailingIsoFail.edit("workers/asr-worker/asr_engine.py", hash("1"));
  validationReceipt(trailingIsoFail, "python3 -m py_compile workers/asr-worker/asr_engine.py");
  trailingIsoFail.execute("run_isolated_test", { command: "python3 probe.py" }, {
    status: "failed", failureKind: "execution_failed", effectKind: "observation", evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 probe.py" },
    isolatedTest: { sources: [], sourcesCurrent: true, outcome: "process_failed", exitCode: 1, cleanup: { verified: true } },
  });
  assert.equal(runtime.runtimeV2PostValidationActions(trailingIsoFail.state).allSettled, false);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(trailingIsoFail.state), false);

  // Negative 3: explicit permission denial is never superseded even after later passing command/validation.
  const permDenied = start(commandOperation);
  permDenied.execute("run_command", { command: "python3 blocked_by_user.py" }, {
    status: "blocked", failureKind: "not_authorized", failureReasonCode: "permission", effectKind: undefined, evidence: [],
  });
  permDenied.edit("workers/asr-worker/asr_engine.py", hash("1"));
  validationReceipt(permDenied, "python3 -m py_compile workers/asr-worker/asr_engine.py");
  commandReceipt(permDenied, "python3 workers/asr-worker/asr_engine.py");
  answer(permDenied);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(permDenied.state), false);
  assert.equal(runtimeV2ExecuteTerminalDecision({ aggregate: permDenied.state, signal: new AbortController().signal, language: "zh" }), null);

  // Negative 4: run_isolated_test with sourcesCurrent: false does NOT supersede an earlier failed probe.
  const staleIso = start(commandOperation);
  staleIso.edit("workers/asr-worker/asr_engine.py", hash("1"));
  validationReceipt(staleIso, "python3 -m py_compile workers/asr-worker/asr_engine.py");
  staleIso.execute("run_isolated_test", { command: "python3 probe.py" }, {
    status: "failed", failureKind: "execution_failed", effectKind: "observation", evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 probe.py" },
    isolatedTest: { sources: [], sourcesCurrent: true, outcome: "process_failed", exitCode: 1, cleanup: { verified: true } },
  });
  staleIso.execute("run_isolated_test", { command: "python3 probe_stale.py" }, {
    status: "succeeded", effectKind: "observation", evidence: [],
    presentation: { toolName: "run_isolated_test", target: "python3 probe_stale.py" },
    isolatedTest: { sources: [], sourcesCurrent: false, outcome: "exited_zero", exitCode: 0, cleanup: { verified: true } },
  });
  assert.equal(runtime.runtimeV2PostValidationActions(staleIso.state).allSettled, false);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(staleIso.state), false);
});

test("post-validation read-only inspection and HTTP GET/HEAD probe non-zero exits settle without invalidating passes", () => {
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const { runtimeV2ToolMayChangeWorkspace } = load("src/lib/runtime-v2/toolReceipt.ts");
  const answer = (f, text = "Implementation verified.") => {
    const reqId = `req-${f.state.nextSequence}`;
    f.emit("command.scheduled", { command: { kind: "request_model", idempotencyKey: reqId, phase: f.state.phase, run, payload: { mode: "validate" } } });
    f.emit("provider.responded", { idempotencyKey: reqId, result: { toolCalls: [], diagnostics: [], visibleText: text } });
  };
  const baseWithPass = (objective = "Implement M4") => {
    const f = start(objective);
    f.edit("apps/desktop/src-tauri/src/services/llm_refine.rs", hash("1"));
    validationReceipt(f, "cargo test --lib services::llm_refine");
    return f;
  };
  const lastPair = (f) => {
    const receipt = f.state.events.findLast(ev => ev.type === "tool.completed");
    const cmd = f.state.events.findLast(ev => ev.type === "command.scheduled" && ev.command.idempotencyKey === receipt?.idempotencyKey)?.command;
    return { cmd, receipt };
  };

  for (const probeCommand of [
    "curl -sS --max-time 3 http://127.0.0.1:11434/v1/models",
    "curl -I -X HEAD --connect-timeout 2 http://127.0.0.1:11434/health",
    'rg "TODO" src/',
  ]) {
    const f = baseWithPass();
    commandReceipt(f, probeCommand, {
      status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero", effectKind: undefined, evidence: [],
    });
    const { cmd, receipt } = lastPair(f);
    assert.equal(runtimeV2ToolMayChangeWorkspace(cmd, receipt), false, probeCommand);
    assert.equal(runtime.runtimeV2PostValidationActions(f.state).allSettled, true, probeCommand);
    assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), true, probeCommand);
    answer(f);
    assert.equal(runtimeV2ExecuteTerminalDecision({ aggregate: f.state, signal: new AbortController().signal, language: "zh" })?.resultKind, "success", probeCommand);
  }

  for (const [label, probeCommand, opts] of [
    ["curl POST", "curl -X POST http://127.0.0.1:11434/api -d '{}'", {}],
    ["curl output file", "curl -sS http://127.0.0.1:11434/v1/models -o out.json", {}],
    ["piped validator", "cargo test 2>&1 | tail -12", {}],
    ["arbitrary script", "python3 bench.py", {}],
    ["timed out curl", "curl -sS http://127.0.0.1:11434/v1/models", { failureReasonCode: "command_timed_out" }],
    ["blocked curl", "curl -sS http://127.0.0.1:11434/v1/models", { status: "blocked", failureKind: "not_authorized", failureReasonCode: "permission" }],
    ["observed change", "curl -sS http://127.0.0.1:11434/v1/models", { observedWorkspaceVersions: [{ target: "out.json", previousVersion: "deleted", version: hash("2") }] }],
  ]) {
    const f = baseWithPass();
    commandReceipt(f, probeCommand, {
      status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero", effectKind: undefined, evidence: [], ...opts,
    });
    assert.equal(runtime.runtimeV2PostValidationActions(f.state).allSettled, false, label);
    assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false, label);
  }

  const commandTurn = baseWithPass(commandOperation);
  commandReceipt(commandTurn, "curl -sS --max-time 3 http://127.0.0.1:11434/v1/models", {
    status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero", effectKind: undefined, evidence: [],
  });
  assert.equal(runtime.runtimeV2PostValidationActions(commandTurn.state).allSettled, false, "requested command turn stays unsettled");
  assert.equal(runtime.runtimeV2NaturalConclusionReady(commandTurn.state), false);
});

test("composite capability verification waits for every named check and stays completed across multiple passes", () => {
  const f = start();
  const tasks = [{ id: "t6", title: "typecheck 与构建验证", kind: "verify", status: "pending" }];
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  f.edit("src/app.ts", hash("1"));
  validationReceipt(f, "pnpm run typecheck");
  assert.deepEqual(statuses(f.state), ["pending"]);

  const buildCmdKey = "running-build";
  const buildAuth = runtime.resolveRuntimeV2DirectExecuteValidationAuthority({
    aggregate: f.state, objective: f.state.objective, turnId: turn.turnId, validationId: buildCmdKey,
  });
  f.emit("command.scheduled", { command: { run, kind: "execute_validation", phase: f.state.phase, idempotencyKey: buildCmdKey,
    payload: { toolName: "run_command", arguments: { command: "pnpm run build", cwd: "." }, ...(buildAuth && { validationAuthority: buildAuth }) } } });
  assert.deepEqual(statuses(f.state), ["in_progress"]);
  f.emit("validation.completed", { idempotencyKey: buildCmdKey, passed: true,
    ...(buildAuth && { authority: buildAuth, ...runtime.deriveRuntimeV2ValidationBoundary(f.state, buildAuth.targetPaths) }),
    presentation: { toolName: "run_command", target: "pnpm run build" },
    evidence: [{ kind: "validation", id: buildCmdKey, target: "pnpm run build", version: hash("b") }],
  });
  assert.deepEqual(statuses(f.state), ["completed"]);

  const doneTasks = [{ id: "t6", title: "typecheck 与构建验证", kind: "verify", status: "completed" }];
  f.execute("update_tasks", { tasks: doneTasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: doneTasks }) });
  assert.deepEqual(statuses(f.state), ["completed"]);

  f.edit("src/app.ts", hash("2"), hash("1"));
  assert.deepEqual(statuses(f.state), ["pending"]);
  validationReceipt(f, "pnpm run typecheck");
  validationReceipt(f, "pnpm run build");
  assert.deepEqual(statuses(f.state), ["completed"]);
  finish(f, "success");
  assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), ["completed"]);

  // Failed receipt on one capability keeps composite task failed even when the other passes.
  const partialFail = start();
  partialFail.execute("update_tasks", { tasks });
  partialFail.edit("src/app.ts", hash("1"));
  validationReceipt(partialFail, "pnpm run typecheck");
  validationReceipt(partialFail, "pnpm run build", { passed: false, failureKind: "execution_failed" });
  assert.deepEqual(statuses(partialFail.state), ["failed"]);

  // Compound command satisfies both capabilities at once.
  const compound = start();
  compound.execute("update_tasks", { tasks });
  compound.edit("src/app.ts", hash("1"));
  validationReceipt(compound, "pnpm run typecheck && pnpm run build");
  assert.deepEqual(statuses(compound.state), ["completed"]);

  // Two same-capability checks at root "." satisfy a single capability without false ambiguity.
  const sameRoot = start();
  sameRoot.execute("update_tasks", { tasks: [{ id: "t1", title: "TypeScript 类型检查", kind: "verify", status: "pending" }] });
  sameRoot.edit("src/app.ts", hash("1"));
  validationReceipt(sameRoot, "pnpm --filter @app/web typecheck");
  validationReceipt(sameRoot, "pnpm run typecheck");
  assert.deepEqual(statuses(sameRoot.state), ["completed"]);

  // Ambiguous non-root cwds without a passing root "." check stay pending.
  const ambiguousCwd = start(commandOperation);
  ambiguousCwd.execute("update_tasks", { tasks: [{ id: "t1", title: "运行测试", kind: "verify", status: "pending" }] });
  validationReceipt(ambiguousCwd, "go test ./...", {}, "client");
  validationReceipt(ambiguousCwd, "go test ./...", {}, "server");
  assert.deepEqual(statuses(ambiguousCwd.state), ["pending"]);

  // Two distinct non-command tasks sharing the same capability stay pending.
  const sharedCap = start(commandOperation);
  sharedCap.execute("update_tasks", { tasks: [
    { id: "t1", title: "Client tests", kind: "verify", status: "pending" },
    { id: "t2", title: "Server tests", kind: "verify", status: "pending" },
  ] });
  validationReceipt(sharedCap, "pnpm test");
  assert.deepEqual(statuses(sharedCap.state), ["pending", "pending"]);
});

test("a partial checklist allows an interim check, returns to open work and never relaxes a declared contract", () => {
  const { directDecisionTargets } = load("src/store/runtimeV2/executionProviderRequestContext.ts");
  const { pendingTurnTaskTargets } = load("src/lib/runtime-v2/turnTaskReceipt.ts");
  const paths = ["src/actions.ts", "src/view.ts"];
  const tasks = [{ id: "edit", title: "Deliver the change", kind: "change", targets: paths, status: "in_progress" }];
  for (const contracted of [false, true]) {
    const f = start();
    if (contracted) f.contract(paths);
    f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
    assert.equal(phase(f.state), null, "an empty checklist is not an edit");
    f.edit(paths[0], hash("1"));
    assert.deepEqual(pendingTurnTaskTargets(f.state), [paths[1]]);
    if (contracted) {
      assert.equal(phase(f.state), null);
      continue;
    }
    assert.deepEqual(new Set(directDecisionTargets(f.state)), new Set(paths));
    const mixed = { ...f.state, pendingToolCalls: [
      { id: "more", name: "replace_in_file", arguments: { path: paths[1] } },
      { id: "check", name: "run_command", arguments: { command: "npm test" } },
    ] };
    const input = { isMutationToolName: name => name === "replace_in_file" };
    assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition(mixed, input), null);
    assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition({ ...mixed, phase: "validating" }, input)?.to, "acting");
    assert.equal(phase(f.state)?.to, "validating");
    f.emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
    assert.equal(phase(f.state), null);
    assert.equal(runtime.decideNextCommands(f.state)[0].payload.mode, "validate");
    validationReceipt(f, "npm test");
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
    assert.equal(phase(f.state)?.to, "acting");
    f.emit("phase.changed", { phase: "acting", reason: "checklist_targets_pending" });
    assert.equal(phase(f.state), null, "the same write cannot bounce back into verification");
    assert.deepEqual(pendingTurnTaskTargets(f.state), [paths[1]]);
    assert.equal(runtime.decideNextCommands(f.state)[0].payload.mode, "execute");
  }
});

test("unedited change targets report the missing file in the task anchor and settle once targets are trimmed", () => {
  const f = start();
  const edited = "apps/desktop/src/components/TranscriptEditor.tsx";
  const inspectedOnly = "apps/desktop/src/lib/audioSrc.ts";
  const initialTasks = [{ id: "t5", title: "P1 修复波形装饰化", kind: "change", targets: [edited, inspectedOnly], status: "pending" }];
  f.execute("update_tasks", { tasks: initialTasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: initialTasks }) });
  f.execute("read_file", { path: inspectedOnly }, {
    evidence: [{ id: "src-audio", kind: "source", target: inspectedOnly, version: hash("0") }],
  });
  f.edit(edited, hash("1"));

  const staleDone = [{ id: "t5", title: "P1 修复波形装饰化", kind: "change", targets: [edited, inspectedOnly], status: "completed" }];
  f.execute("update_tasks", { tasks: staleDone }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: staleDone }) });
  assert.deepEqual(statuses(f.state), ["partial"]);
  const anchor = runtime.formatRuntimeV2TurnTasksAnchor(f.state);
  assert.match(anchor, /Unedited change targets kept pending \(t5: apps\/desktop\/src\/lib\/audioSrc\.ts\)/);
  assert.match(anchor, /no_change with the inspected paths/);
  assert.match(anchor, /Do not call update_tasks again unless the work, targets, or a task status changes\./);

  const trimmed = [{ id: "t5", title: "P1 修复波形装饰化", kind: "change", targets: [edited], status: "completed" }];
  f.execute("update_tasks", { tasks: trimmed }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: trimmed }) });
  assert.deepEqual(statuses(f.state), ["applied"]);
  assert.doesNotMatch(runtime.formatRuntimeV2TurnTasksAnchor(f.state), /Unedited change targets/);

  validationReceipt(f, "pnpm run typecheck");
  finish(f, "success");
  assert.deepEqual(statuses(runtime.replayRuntimeV2Events(f.state.events)), ["completed"]);
});

test("contract revisions do not supply missing edits for checklist targets", () => {
  const { recordAdmittedRuntimeV2Contract } = load("src/store/runtimeV2/executionContract.ts");
  const f = start();
  const storePath = "apps/desktop/src/store/useProjectStore.ts";
  const editorPath = "apps/desktop/src/components/TranscriptEditor.tsx";
  const droppedPath = "apps/desktop/src/components/PipelineProgress.tsx";
  const initialTasks = [
    { id: "task-1", title: "读取当前字幕区与主控栏代码", kind: "inspect", targets: [editorPath, droppedPath, storePath], status: "in_progress" },
    { id: "task-2", title: "实现字幕说话人下拉切换", kind: "change", targets: [editorPath, storePath], status: "pending" },
    { id: "task-3", title: "实现主持人设置面板", kind: "change", targets: [droppedPath, storePath], status: "pending" },
    { id: "task-4", title: "验证构建与类型检查", kind: "verify", command: "pnpm run typecheck && pnpm run build", status: "pending" },
  ];
  f.execute("update_tasks", { tasks: initialTasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: initialTasks }) });
  for (const file of [editorPath, droppedPath, storePath]) {
    f.execute("read_file", { path: file }, {
      evidence: [{ id: `src-${file}`, kind: "source", target: file, version: hash("0") }],
    });
  }
  const rev1Args = {
    summary: "Initial contract",
    root_causes: ["Missing speaker management"],
    changes: [
      { operation: "modify", targets: [storePath], change: "Add actions", expected_outcome: "Actions added" },
      { operation: "modify", targets: [editorPath], change: "Add UI", expected_outcome: "UI added" },
      { operation: "modify", targets: [droppedPath], change: "No edit needed", expected_outcome: "Kept pure" },
    ],
    validations: [{ kind: "finite_command", command: "pnpm run typecheck && pnpm run build", expected_outcome: "Build passes" }],
  };
  const rev1 = recordAdmittedRuntimeV2Contract(f.state, rev1Args);
  assert.equal(rev1.modelContent.includes("checklistSyncNeeded"), false);
  f.execute("record_execution_contract", rev1Args, { executionContractReceipt: rev1.receipt, modelContent: rev1.modelContent });
  f.edit(storePath, hash("1"));
  f.edit(editorPath, hash("2"));
  const rev2Args = {
    summary: "Revised contract",
    revision_reason: "Panel implemented inline in TranscriptEditor.tsx",
    root_causes: ["Missing speaker management"],
    changes: [
      { operation: "modify", targets: [storePath], change: "Add actions", expected_outcome: "Actions added" },
      { operation: "modify", targets: [editorPath], change: "Add UI", expected_outcome: "UI added" },
    ],
    validations: [{ kind: "finite_command", command: "pnpm run typecheck && pnpm run build", expected_outcome: "Build passes" }],
  };
  const rev2 = recordAdmittedRuntimeV2Contract(f.state, rev2Args);
  const rev2Json = JSON.parse(rev2.modelContent);
  assert.deepEqual(rev2Json.checklistSyncNeeded, [`task-3: ${droppedPath}`]);
  assert.match(rev2Json.next, /update_tasks.*PipelineProgress\.tsx/);
  f.execute("record_execution_contract", rev2Args, { executionContractReceipt: rev2.receipt, modelContent: rev2.modelContent });

  const anchor = runtime.formatRuntimeV2TurnTasksAnchor(f.state);
  assert.match(anchor, /Unedited change targets kept pending \(task-3: apps\/desktop\/src\/components\/PipelineProgress\.tsx\)/);

  validationReceipt(f, "pnpm run typecheck && pnpm run build");
  finish(f, "success");
  const replayed = runtime.replayRuntimeV2Events(f.state.events);
  const finalTasks = runtime.deriveRuntimeV2TurnTasks(replayed, "zh");
  assert.deepEqual(finalTasks.map(task => task.status), ["completed", "completed", "partial", "completed"]);
});

test("single dropped target needs attention with contract-removal reason while partial unedited target warns when pending", () => {
  const { recordAdmittedRuntimeV2Contract } = load("src/store/runtimeV2/executionContract.ts");
  const f = start();
  const kept = "src/kept.ts";
  const dropped = "src/dropped.ts";
  const tasks = [
    { id: "only-dropped", title: "Modify dropped file", kind: "change", targets: [dropped], status: "pending" },
  ];
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  f.execute("read_file", { path: dropped }, {
    evidence: [{ id: "src-d", kind: "source", target: dropped, version: hash("0") }],
  });
  const contractArgs = {
    summary: "Only edit kept",
    root_causes: ["Need kept"],
    changes: [{ operation: "modify", targets: [kept], change: "Edit kept", expected_outcome: "Updated" }],
    validations: [{ kind: "finite_command", command: "pnpm test", expected_outcome: "Pass" }],
  };
  const recorded = recordAdmittedRuntimeV2Contract(f.state, contractArgs);
  f.execute("record_execution_contract", contractArgs, { executionContractReceipt: recorded.receipt, modelContent: recorded.modelContent });
  f.edit(kept, hash("1"));
  validationReceipt(f, "pnpm test");
  finish(f, "success");

  const zh = runtime.deriveRuntimeV2TurnTasks(f.state, "zh");
  const en = runtime.deriveRuntimeV2TurnTasks(f.state, "en");
  assert.equal(zh[0].status, "needs_attention");
  assert.equal(zh[0].statusReason, "目标文件未修改（已从执行契约移除）：dropped.ts");
  assert.equal(en[0].statusReason, "Target not modified (removed from execution contract): dropped.ts");

  // Without a contract, a pending partial change task still warns in the anchor and shows inspected-unedited reason on completion.
  const g = start();
  const edited = "apps/desktop/src/components/TranscriptEditor.tsx";
  const unedited = "apps/desktop/src/lib/audioSrc.ts";
  const partialTasks = [{ id: "t5", title: "P1 修复波形", kind: "change", targets: [edited, unedited], status: "pending" }];
  g.execute("update_tasks", { tasks: partialTasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks: partialTasks }) });
  g.execute("read_file", { path: unedited }, {
    evidence: [{ id: "src-u", kind: "source", target: unedited, version: hash("0") }],
  });
  g.edit(edited, hash("1"));
  assert.match(runtime.formatRuntimeV2TurnTasksAnchor(g.state), /Unedited change targets kept pending \(t5: apps\/desktop\/src\/lib\/audioSrc\.ts\)/);
  validationReceipt(g, "pnpm run typecheck");
  finish(g, "success");
  const gZh = runtime.deriveRuntimeV2TurnTasks(g.state, "zh");
  assert.equal(gZh[0].status, "partial");
  assert.equal(gZh[0].statusReason, "已检查但未修改目标文件：audioSrc.ts");
});

test("failed, stale, and unrun verification tasks report exact receipt-backed status reasons", () => {
  const f = start();
  const tasks = [
    { id: "v-fail", title: "Run lint", kind: "verify", command: "pnpm lint", status: "pending" },
    { id: "v-stale", title: "Run tests", kind: "verify", command: "pnpm test", status: "pending" },
    { id: "v-unrun", title: "Run build", kind: "verify", command: "pnpm build", status: "pending" },
  ];
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  validationReceipt(f, "pnpm test");
  f.edit("src/app.ts", hash("1"));
  validationReceipt(f, "pnpm lint", { passed: false, status: "failed" });
  finish(f, "partial");

  const zh = runtime.deriveRuntimeV2TurnTasks(f.state, "zh");
  assert.equal(zh[0].status, "failed");
  assert.equal(zh[0].statusReason, "命令执行失败：pnpm lint");
  assert.equal(zh[1].status, "needs_attention");
  assert.equal(zh[1].statusReason, "最新修改后未重新执行：pnpm test");
  assert.equal(zh[2].status, "needs_attention");
  assert.equal(zh[2].statusReason, "未执行命令：pnpm build");
});

test("open_workspace execute turn concludes in prose when unchanged, then enforces validation after mutation", () => {
  const { executeToolSearch } = load("src/lib/toolSearch.ts");
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const roSearch = JSON.parse(executeToolSearch(
    { query: "apply_patch write_file" },
    { readOnlyMode: true, availableToolNames: new Set(["read_file", "tool_search"]), toolCatalog: { toolDefinitions: [], lookup: () => ({ status: "missing" }) } },
  ));
  assert.equal(roSearch.matchedCount, 0);
  assert.equal(roSearch.readOnlyMode, true);
  assert.match(roSearch.note, /read-only/i);

  const answer = (f, text = "Based on README.md, the project is configured.") => {
    const reqId = `req-${f.state.nextSequence}`;
    f.emit("command.scheduled", { command: { kind: "request_model", idempotencyKey: reqId, phase: f.state.phase, run, payload: { mode: "execute" } } });
    f.emit("provider.responded", { idempotencyKey: reqId, result: { toolCalls: [], diagnostics: [], visibleText: text } });
  };
  const open = start({ completionRequirement: { kind: "open_workspace" } });
  open.execute("read_file", { path: "README.md" }, {
    evidence: [{ id: "src-r", kind: "source", target: "README.md", version: hash("0") }],
  });
  answer(open);
  assert.equal(runtime.isRuntimeV2OpenWorkspaceProseReady(open.state), true);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(open.state), true);
  assert.equal(
    runtimeV2ExecuteTerminalDecision({ aggregate: open.state, signal: new AbortController().signal, language: "zh" })?.resultKind,
    "success",
  );

  // Once a file mutation is committed, strict execute validation applies.
  const mutated = start({ completionRequirement: { kind: "open_workspace" } });
  mutated.edit("src/app.ts", hash("1"));
  answer(mutated);
  assert.equal(runtime.isRuntimeV2OpenWorkspaceProseReady(mutated.state), false);
  assert.equal(
    runtimeV2ExecuteTerminalDecision({ aggregate: mutated.state, signal: new AbortController().signal, language: "zh" }),
    null,
  );
  assert.equal(
    runtime.decideRuntimeV2TerminalOutcome(mutated.state, {
      canceled: false, mutationCount: 1, passedValidationCount: 0, hasAcceptanceValidation: false,
      failedValidationCount: 0, stalledValidationCount: 0, failedOperationCount: 0,
      failedProviderRequestCount: 0, hasProviderConclusion: true,
    })?.resultKind,
    "partial",
  );
});

test("open inspection scopes, unread documents and inspected changes retain distinct evidence on replay", () => {
  const f = start(commandOperation);
  const files = ["lib/render/Panel.tsx", "lib/render/store.ts"];
  f.execute("update_tasks", { tasks: [
    { title: "Inspect", kind: "inspect", targets: files, status: "completed" },
    { title: "Reconcile", kind: "inspect", targets: ["lib/render", "docs/spec.md"], status: "completed" },
    { title: "Repair", kind: "change", targets: files, status: "completed" },
    { title: "Check", kind: "verify", command: "pnpm run typecheck", targets: [], status: "pending" },
  ] });
  for (const path of [...files, ...files, "lib/renderer/other.ts", "/outside/lib/render/other.ts"]) {
    f.execute("read_file", { path }, { evidence: [{ id: path, kind: "source", target: path, version: hash("a") }] });
  }
  validationReceipt(f, "pnpm run typecheck");
  finish(f, "success");
  for (const state of [f.state, runtime.replayRuntimeV2Events(f.state.events)]) {
    const tasks = runtime.deriveRuntimeV2TurnTasks(state, "zh");
    assert.deepEqual(statuses(state), ["completed", "partial", "needs_attention", "completed"]);
    assert.equal(tasks[1].reasonCode, "inspection_partial");
    assert.match(tasks[1].statusReason, /已读取 2 个文件，尚未读取 spec.md/);
    assert.doesNotMatch(tasks[1].statusReason, /未读取 render/);
    assert.equal(tasks[2].reasonCode, "inspected_unchanged");
    assert.match(tasks[2].statusReason, /Panel.tsx、store.ts/);
    assert.deepEqual(runtime.pendingTurnTaskTargets(state), files);
  }
});

test("a bounded directory follows declared files only and no_change requires both a reason and reads", () => {
  const f = start();
  const path = "src/view/index.ts";
  const tasks = [
    { title: "Bounded", kind: "inspect", directories: ["src/view/"], targets: [path], status: "pending" },
    { title: "Sample", kind: "inspect", directories: ["src"], status: "completed" },
    { title: "No edit", kind: "change", targets: [path], status: "no_change", reason: "The invariant already holds" },
  ];
  f.execute("update_tasks", { tasks });
  assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), [path]);
  f.execute("list_directory", { path: "src/view" });
  assert.notEqual(statuses(f.state)[0], "completed");
  f.execute("read_file", { path }, { evidence: [{ id: "read", kind: "source", target: path, version: hash("b") }] });
  assert.deepEqual(statuses(f.state), ["completed", "partial", "no_change"]);
  assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), []);
  assert.equal(runtime.validateRuntimeV2TurnTasksSubmission({ tasks: [{ ...tasks[2], reason: "" }] }).ok, false);
  assert.equal(runtime.validateRuntimeV2TurnTasksSubmission({ tasks: [{ ...tasks[0], id: "x" }, { ...tasks[1], id: "x" }] }).ok, false);
  assert.equal(runtime.validateRuntimeV2TurnTasksSubmission({ tasks: [{ ...tasks[0], directories: ["../x"] }] }).ok, false);
  f.contract([path]);
  assert.notEqual(statuses(f.state)[2], "no_change");
});

test("a deleted or replayed version is not a read and a stale observation cannot attest no_change", () => {
  const f = start();
  const path = "src/check.ts";
  const tasks = [{ title: "Investigate", kind: "inspect", targets: [path], status: "pending" },
    { title: "Decision", kind: "change", targets: [path], status: "no_change", reason: "Already correct" }];
  f.execute("update_tasks", { tasks });
  const read = (version, receiptOrigin) => f.execute("read_file", { path }, { receiptOrigin,
    evidence: [{ id: "s" + f.state.nextSequence, kind: "source", target: path, version }] });
  read("deleted");
  read(hash("a"), "replayed");
  assert.ok(statuses(f.state).every(s => !["completed", "no_change"].includes(s)));
  read(hash("a"));
  assert.deepEqual(statuses(f.state), ["completed", "no_change"]);
  f.emit("observation.recorded", { evidence: { id: "changed", kind: "source", target: path, version: hash("b") } });
  assert.deepEqual(statuses(f.state), ["completed", "needs_attention"]);
  assert.equal(runtime.deriveRuntimeV2TurnTasks(f.state)[1].reasonCode, "stale_read");
  assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), [path]);
  read(hash("b"));
  assert.deepEqual(statuses(f.state), ["completed", "no_change"]);
  f.contract([path]);
  assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), [path]);
});

test("changing only checklist language cannot create implementation targets or keep a pending note in acting", () => {
  for (const title of ["Fix", "Read", "检查", "任意标题", "Vérifier", "修復する"]) {
    const f = start();
    f.execute("update_tasks", { tasks: [{ title, status: "pending", targets: ["src/doc.ts"] }] });
    assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), []);
    assert.equal(runtime.hasPendingRuntimeV2ImplementationTasks(f.state), false);
  }
});

test("verified work that stalls only on rejected checklist updates concludes once instead of pausing, and never loops", () => {
  const { isUpdateTasksOnlyRecoveryStall, shouldConcludeInsteadOfStallPause } = load("src/store/runtimeV2/executionOutcome.ts");
  const f = start();
  const tasks = [{ id: "t1", title: "Edit theme", kind: "change", status: "completed", targets: ["src/theme.ts"] }];
  f.execute("update_tasks", { tasks }, { modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
  f.edit("src/theme.ts", hash("1"));
  validationReceipt(f, "npm test");
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), true);
  // Once checks cover the change, the anchor stops inviting more checklist calls.
  const anchor = runtime.formatRuntimeV2TurnTasksAnchor(f.state);
  assert.match(anchor, /already satisfy completion/);
  assert.doesNotMatch(anchor, /Keep other steps current|evidence_ids/);
  assert.equal(isUpdateTasksOnlyRecoveryStall(f.state), false, "no checklist failure yet");

  const rejected = id => ({ call: { id, name: "update_tasks", arguments: { tasks: [] } }, actionIdentity: "same", status: "rejected",
    reasonCode: "already_rejected", feedback: "not executed", priorFeedbackObserved: true });
  const ask = key => f.emit("command.scheduled", { command: { run, phase: f.state.phase, kind: "request_model", idempotencyKey: key,
    payload: { mode: "validate", recoveryPressure: { reason: "repeated_action_rejected", occurrence: 3, stage: "alternative" } } } });
  const reply = (key, receipt) => f.emit("provider.responded", { idempotencyKey: key, result: { toolCalls: [], diagnostics: [
    { code: "repeated_action_rejected", message: "already_rejected:update_tasks", retryable: true }], actionReceipts: [receipt] } });
  for (const key of ["a", "b"]) { ask(key); reply(key, rejected("call-" + key)); }
  assert.equal(isUpdateTasksOnlyRecoveryStall(f.state), true);
  assert.equal(shouldConcludeInsteadOfStallPause({
    aggregate: f.state,
    pressure: { reason: "repeated_action_rejected", occurrence: 4, stage: "alternative" },
    lease: { startedAt: 1, reason: "repeated_action_rejected", latestOccurrence: 4 },
    now: 100,
  }), true, "post-alternative repetition stall concludes immediately");
  assert.equal(shouldConcludeInsteadOfStallPause({
    aggregate: f.state,
    pressure: { reason: "tool_execution_failed", occurrence: 2, stage: "reframe" },
    lease: { startedAt: 1, reason: "tool_execution_failed", latestOccurrence: 2 },
    now: 100,
  }), false, "non-alternative non-expired stall must still allow normal recovery");
  assert.equal(shouldConcludeInsteadOfStallPause({
    aggregate: f.state,
    pressure: { reason: "tool_execution_failed", occurrence: 2, stage: "reframe" },
    lease: { startedAt: 1, reason: "tool_execution_failed", latestOccurrence: 2 },
    now: 700_000,
  }), true, "expired lease on checklist-only stall also concludes");

  // The runtime asks for a closed-tool report rather than pausing.
  const command = runtime.decideNextCommands(f.state, { forceConclude: true })[0];
  assert.equal(command.kind, "request_model");
  assert.equal(command.payload.mode, "conclude");
  assert.equal(runtime.decideNextCommands(f.state, {})[0].payload.mode !== "conclude", true, "only the runner can force a conclusion");
  f.emit("command.scheduled", { command });
  assert.equal(isUpdateTasksOnlyRecoveryStall(f.state), false, "a conclusion attempt already ran; fall back to the pause");
  assert.equal(shouldConcludeInsteadOfStallPause({
    aggregate: f.state,
    pressure: { reason: "repeated_action_rejected", occurrence: 4, stage: "alternative" },
    lease: { startedAt: 1, reason: "repeated_action_rejected", latestOccurrence: 4 },
    now: 100,
  }), false);

  // Another failure kind is not checklist bookkeeping.
  const g = start();
  g.edit("src/theme.ts", hash("1"));
  validationReceipt(g, "npm test");
  g.emit("command.scheduled", { command: { run, phase: g.state.phase, kind: "request_model", idempotencyKey: "x", payload: { mode: "validate" } } });
  g.emit("provider.responded", { idempotencyKey: "x", result: { toolCalls: [], diagnostics: [
    { code: "repeated_action_rejected", message: "m", retryable: true }], actionReceipts: [{ ...rejected("c"), call: { id: "c", name: "read_file", arguments: { path: "a" } } }] } });
  assert.equal(isUpdateTasksOnlyRecoveryStall(g.state), false);
});
