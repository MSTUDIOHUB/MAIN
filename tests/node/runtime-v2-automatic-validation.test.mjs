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

const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = load("src/store/runtimeV2/executionValidationCorrection.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");

function checkCompletionWindow(aggregate, ready) {
  assert.equal(runtime.runtimeV2NaturalConclusionReady(aggregate), ready);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow(aggregate).active, !ready);
  for (const requestMode of ["execute", "validate"]) {
    assert.equal(canRuntimeV2RequestConcludeWithProse({ aggregate, requestMode }), ready);
  }
}

test("correcting an ad hoc assertion permits a natural answer without closing the action surface", () => {
  const f = fixture();
  f.edit("calc.py", hash("a"));
  const check = expected => {
    f.request("run_command", { command: `python3 -c "from calc import total; assert total(2, 3) == ${expected}"`, cwd: "." });
    f.validate(f.next(), expected === 5);
    f.replay();
    checkCompletionWindow(f.state, expected === 5);
  };
  check(4);
  check(5);
  const command = f.next();
  assert.equal(command.kind, "request_model");
  assert.equal(command.payload.mode, "validate");
  const message = buildRuntimeV2DecisionInstruction({
    command: { ...command, payload: { ...command.payload, collaborationPreferred: true, remainingSubagentCapacity: 1 } },
    aggregate: f.state, preferredValidation: "python3 -m unittest",
    projectValidationCommands: [{ command: "python3 -m unittest", manifest: "pyproject.toml" }],
    tools: ["run_command", "spawn_subagent", "write_file"].map(name => ({ function: { name } })),
    coverage: [{ target: "calc.py", version: hash("a"), complete: true, windows: [] }], phaseLanguage: "en",
    validationCorrection: deriveRuntimeV2ValidationCorrectionWindow(f.state),
    executionContractAdvance: { required: false }, gameViewInstruction: () => "",
    structuredActionRequired: false, canReportValidation: true,
  });
  assert.match(message.content, /report the result/);
  assert.match(message.content, /run_command, spawn_subagent, write_file/);
  assert.doesNotMatch(message.content, /editable_source_v1|New files in scope|prefers collaboration|free child request/);
  assert.doesNotMatch(message.content, /checks passed|outstanding check|python3 -m unittest|total\(2, 3\) == 4/);
  check(6);
  check(5);
  f.edit("calc.py", hash("b"), hash("a"));
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
  check(5);
  f.request(null, {}, "The total now returns 5 for 2 and 3.");
  f.replay();
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(f.state), "The total now returns 5 for 2 and 3.");
});

test("passing checks for one edit cannot close a second pending change, and the checklist remains revisable", () => {
  for (const complete of [true, false]) {
    const f = fixture();
    const update = (status) => {
      const tasks = [
        { title: "Entry point", kind: "change", targets: ["a.js"], status: "in_progress" },
        { title: "Companion", kind: "change", targets: ["b.js"], status },
        { title: "Tests", kind: "verify", status: "pending" },
      ];
      f.request("update_tasks", { tasks });
      const command = f.next();
      f.emit("command.scheduled", { command });
      f.emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded",
        evidence: [{ id: "tasks-" + status, kind: "tool", target: "update_tasks", version: status }],
        modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }) });
    };
    const check = () => {
      f.request("run_command", { command: "node --test" });
      f.validate(f.next(), true);
    };
    const terminal = () => load("src/store/runtimeV2/executionOutcome.ts").runtimeV2ExecuteTerminalDecision({
      aggregate: f.state, signal: new AbortController().signal,
    });
    update("pending");
    f.edit("a.js", hash("a"));
    check();
    f.request(null, {}, "The first file passed.");
    f.replay();
    assert.deepEqual(runtime.pendingTurnTaskTargets(f.state), ["b.js"]);
    assert.equal(terminal(), null);
    if (complete) {
      f.edit("b.js", hash("b"));
      assert.equal(terminal(), null);
      check();
    } else {
      update("skipped");
    }
    f.request(null, {}, "Done.");
    f.replay();
    assert.equal(terminal()?.resultKind, "success");
  }
});

test("a blocked follow-up action does not turn a successful check into a request to repeat it", () => {
  const f = fixture();
  const path = "scratch.js";
  f.edit(path, hash("a"));
  f.request("run_command", { command: "node --test" });
  f.validate(f.next(), true);
  f.request("delete_workspace_path", { path });
  const action = f.next();
  f.emit("command.scheduled", { command: action });
  f.emit("tool.completed", { idempotencyKey: action.idempotencyKey, status: "blocked", evidence: [],
    failureKind: "source_mismatch", failureReasonCode: "mutation_source_lease_missing",
    presentation: { toolName: "delete_workspace_path", target: path } });
  f.replay();
  const note = () => {
    const command = f.next();
    const aggregate = f.state;
    return buildRuntimeV2DecisionInstruction({
      command, aggregate, preferredValidation: "node --test",
      projectValidationCommands: [{ command: "node --test", manifestPath: "package.json" }],
      tools: [{ function: { name: "run_command" } }], coverage: [], phaseLanguage: "en",
      validationCorrection: deriveRuntimeV2ValidationCorrectionWindow(aggregate),
      executionContractAdvance: { required: false }, gameViewInstruction: () => "",
      canReportValidation: canRuntimeV2RequestConcludeWithProse({ aggregate, requestMode: command.payload.mode }),
    }).content;
  };
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false);
  const blocked = note();
  assert.match(blocked, /delete_workspace_path.*scratch\.js.*mutation_source_lease_missing/);
  assert.doesNotMatch(blocked, /node --test|report the result|outstanding check/);
  f.edit(path, hash("b"), hash("a"));
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.match(note(), /node --test/);
});

test("observed disappearance retires a modified path without attributing a move or deletion to the shell", () => {
  const net = load("src/lib/runtime-v2/validationReceipt.ts");
  const path = "Assets/Runtime/Parser.cs";
  for (const [result, absent] of [
    [{}, true],
    [{ status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" }, true],
    [{ status: "failed", failureKind: "execution_failed", failureReasonCode: "command_timed_out" }, true],
    [{ receiptOrigin: "replayed" }, false],
    [{ status: "blocked" }, false],
    [{ status: "failed", failureKind: "execution_failed", failureReasonCode: "command_not_started" }, false],
    [{ observedWorkspaceRemovals: [{ target: path, priorMutationVersion: hash("b") }] }, false],
  ]) {
    const f = fixture();
    f.edit(path, hash("b"), hash("a"));
    f.edit(path, hash("c"), hash("b"));
    f.request("run_command", { command: "mv Assets/Runtime/Parser.cs Assets/Parser.cs" });
    const command = f.next();
    f.emit("command.scheduled", { command });
    f.emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [],
      presentation: { toolName: "run_command", target: command.payload.arguments.command },
      observedWorkspaceRemovals: [{ target: path, priorMutationVersion: hash("c") }], ...result });
    f.replay();
    assert.deepEqual(unity.deriveUnityCompilation(f.state).expectedVersions, { [path]: absent ? null : hash("c") });
    assert.deepEqual(net.runtimeV2DeliveredWorkspacePaths(f.state), absent ? [] : [path]);
    assert.equal(net.deriveRuntimeV2WorkspaceNetChanges(f.state)[0].status, absent ? "unverified" : "modified");
    if (absent) {
      f.edit(path, hash("d"));
      f.replay();
      assert.deepEqual(net.runtimeV2DeliveredWorkspacePaths(f.state), [path]);
      assert.deepEqual(unity.deriveUnityCompilation(f.state).expectedVersions, { [path]: hash("d") });
    }
  }
});

test("a moved path can return to the exact written version without crediting unknown bytes", () => {
  const net = load("src/lib/runtime-v2/validationReceipt.ts");
  for (const before of ["deleted", hash("a")]) {
    const f = fixture();
    const target = "Assets/Source/Code.cs";
    f.edit(target, hash("b"), before);
    const observe = (previousVersion, version, expected, status) => {
      f.request("run_command", { command: "mv scratch/Code.cs Assets/Source/Code.cs" });
      const command = f.next();
      f.emit("command.scheduled", { command });
      f.emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [],
        presentation: { toolName: "run_command", target: command.payload.arguments.command },
        observedWorkspaceVersions: [{ target, previousVersion, version }] });
      f.replay();
      assert.deepEqual(unity.deriveUnityCompilation(f.state).expectedVersions, { [target]: expected });
      assert.equal(net.deriveRuntimeV2WorkspaceNetChanges(f.state)[0].status, status);
      assert.deepEqual(net.runtimeV2DeliveredWorkspacePaths(f.state), expected === hash("b") ? [target] : []);
      assert.equal(runtime.runtimeV2WorkspaceChangeReceipts(f.state).length, 1);
    };
    observe(hash("b"), "deleted", null, before === "deleted" ? "unchanged" : "unverified");
    observe("deleted", hash("c"), hash("c"), "unverified");
    observe("deleted", hash("b"), hash("c"), "unverified");
    observe(hash("c"), "unknown", hash("c"), "unverified");
    observe(hash("c"), hash("b"), hash("b"), before === "deleted" ? "created" : "modified");
  }
});

test("post-command version probes cover every written version in bounded batches under existing read permission", async () => {
  const f = fixture();
  const paths = Array.from({ length: 34 }, (_, i) => "src/item-" + i + ".ts");
  for (const [index, path] of paths.entries()) f.edit(path, hash("a"), index % 2 ? hash("b") : "deleted");
  const calls = [];
  let restricted = true, approval = false;
  const io = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: () => f.state },
    "./executionAuthorizationContext": {
      runtimeV2ToolCapabilityRestriction: () => restricted, runtimeV2ToolApprovalCapability: () => approval,
    },
    "../../lib/mcpClient": {},
    "../../lib/ipc": { async observeWorktreeVersions(root, batch) {
      calls.push([root, batch]);
      if (batch.includes(paths[0])) throw new Error("probe unavailable");
      return [[paths.at(-1), "deleted"], ["not-in-this-batch.ts", hash("c")], [paths[0], "deleted"], [paths.at(-2), "unknown"]];
    } },
  })("src/store/runtimeV2/executionEffectEvidence.ts");
  const probe = () => io.observeRuntimeV2WorkspaceVersionChanges({ context: { runWorkspace: turn.workspaceKey } });
  assert.deepEqual(await probe(), []);
  restricted = false;
  approval = true;
  assert.deepEqual(await probe(), []);
  assert.deepEqual(calls, []);
  approval = false;
  assert.deepEqual(await probe(), [{ target: paths.at(-1), previousVersion: hash("a"), version: "deleted" }]);
  assert.deepEqual(calls, [[turn.workspaceKey, paths.slice(0, 32)], [turn.workspaceKey, paths.slice(32)]]);
});

test("a shell effect retires an old compiler verdict without claiming a file edit", () => {
  const path = "Assets/Runtime/Game.asmdef";
  const options = { checkUnityCompilation: true, unityProjectDetected: true };
  const removed = version => [{ target: path, priorMutationVersion: version }];
  const exited = { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero",
    effectKind: undefined, operationName: undefined };
  for (const [overrides, invalidate, version = hash("a"), command = "tool"] of [
    [{}, true],
    [{ effectKind: undefined, operationName: undefined }, true, undefined, "mkdir -p lib && mv src/Api.cs lib/Api.cs && ls lib"],
    [{ effectKind: undefined, operationName: undefined }, true, undefined, "cp source.txt generated.txt"],
    [{ effectKind: undefined, operationName: undefined }, false, undefined, "ls src && cat src/Api.cs"],
    [{ effectKind: undefined, operationName: undefined }, false, undefined, "ls src && echo --- && ls test"],
    [{ effectKind: undefined, operationName: undefined }, true, undefined, "ls src && echo --- > target.txt"],
    [{ effectKind: undefined, operationName: undefined }, false, undefined, 'find src -name "*.cs" | sort'],
    [{ effectKind: undefined, operationName: undefined }, true, undefined, 'find src | sort -o files.txt'],
    [{ effectKind: undefined, operationName: undefined, status: "blocked" }, false, undefined, "cp a b"],
    [{ observedWorkspaceRemovals: removed(hash("a")) }, true, null],
    [{ observedWorkspaceRemovals: removed(hash("b")) }, true],
    [{ effectKind: "observation" }, false],
    [{ status: "failed" }, false],
    [exited, true, undefined, "cp a.txt b.txt && cat missing.txt"],
    [{ ...exited, failureReasonCode: "command_timed_out" }, true, undefined, "cp a.txt b.txt && sleep 1"],
    [exited, false, undefined, "cat missing.txt"],
    [{ ...exited, receiptOrigin: "replayed" }, false, undefined, "cp a.txt b.txt && cat missing.txt"],
    [{ receiptOrigin: "replayed" }, false],
    [{ operationName: "different_tool" }, false],
  ]) {
    const f = fixture();
    f.edit(path, hash("a"));
    const first = f.next(options);
    assert.equal(first.payload.toolName, "unity_compile_project");
    f.emit("command.scheduled", { command: first });
    f.emit("tool.completed", { idempotencyKey: first.idempotencyKey, status: "failed", evidence: [],
      modelContent: JSON.stringify({ source: "unity_editor_batch", kind: "csharp", status: "failed",
        targets: [{ path, version: hash("a") }] }) });
    f.request("run_command", { command });
    const tool = f.next();
    assert.equal(tool.kind, "execute_tool");
    f.emit("command.scheduled", { command: tool });
    f.emit("tool.completed", { idempotencyKey: tool.idempotencyKey, status: "succeeded", evidence: [],
      operationName: "run_command", effectKind: "external_operation", ...overrides });
    f.replay();
    assert.equal(runtime.runtimeV2WorkspaceChangeReceipts(f.state).length, 1);
    const current = unity.deriveUnityCompilation(f.state);
    assert.deepEqual(current.expectedVersions, { [path]: version });
    if (!invalidate) {
      assert.equal(current.receipt?.result.status, "failed");
      continue;
    }
    assert.equal(current.receipt, undefined);
    const next = f.next(options);
    assert.equal(next.payload.toolName, "unity_compile_project");
    assert.ok(next.payload.mutationSequence > first.payload.mutationSequence);
  }
});

test("changing edit tools cannot turn a repeated file version into new evidence", () => {
  const f = fixture();
  const targets = ["a.txt", "b.txt"];
  for (const path of targets) f.edit(path, hash("a"));
  for (const path of targets) f.edit(path, hash("b"), hash("a"));
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(f.state), null);
  const previous = runtime.deriveRuntimeV2ValidationBoundary(f.state, targets);
  const prior = f.state;
  f.request("apply_patch", { patch: ["*** Begin Patch", ...targets.flatMap(path =>
    ["*** Update File: " + path, "@@", "-b", "+a"]), "*** End Patch"].join("\n") });
  const command = f.next();
  f.emit("command.scheduled", { command });
  f.emit("tool.completed", {
    idempotencyKey: command.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
    presentation: { toolName: "apply_patch", target: targets.join(", ") }, modelContent: "Applied two changes",
    evidence: targets.map((target, i) => ({ id: "restored-" + i, kind: "mutation", target,
      version: i ? hash("a") : hash("a").slice(7), previousVersion: hash("b") })),
  });
  f.replay();
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryPressure(f.state)?.reason, "non_novel_evidence");
  const { applyRuntimeV2PostWriteSourceReceipt } = load("src/store/runtimeV2/executionMutationRejection.ts");
  const completion = f.state.events.at(-1);
  const receipt = (event = completion) => applyRuntimeV2PostWriteSourceReceipt({
    aggregate: prior, completion: event, toolName: "apply_patch", consoleReceipt: "", output: "done",
  });
  const restored = receipt();
  assert.match(restored.modelReceiptText, /each affected path.*version already produced/i);
  assert.match(restored.completion.modelContent, /version already produced/);
  assert.deepEqual(restored.completion.evidence, completion.evidence);
  assert.doesNotMatch(receipt({ ...completion, run: { ...run, runId: "other" } }).modelReceiptText, /already produced/);
  assert.doesNotMatch(receipt({ ...completion, evidence: [
    completion.evidence[0], { ...completion.evidence[1], version: hash("c") },
  ] }).modelReceiptText, /already produced/);
  assert.ok(runtime.deriveRuntimeV2ValidationBoundary(f.state, targets).mutationBoundarySequence >
    previous.mutationBoundarySequence, "the actual edit must still invalidate prior checks");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  f.edit("a.txt", hash("c"), hash("a"));
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(f.state), null);
});

test("repeating unchanged validation verdicts cannot keep an execution loop alive", () => {
  const f = fixture();
  f.edit("demo.js", hash("a"));
  const check = (command, passed, elapsed, cwd) => {
    f.request("run_command", { command, timeout_ms: 30000 + elapsed, ...(cwd && { cwd }) });
    f.validate(f.next(), passed, "Duration: " + elapsed);
    f.replay();
    return runtime.deriveRuntimeV2ProviderRecoveryWindow(f.state);
  };
  assert.equal(check("node --test", false, 1), null);
  assert.equal(check("node --check demo.js", true, 2), null);
  const repeat = check("node --test", false, 3, ".");
  assert.equal(repeat?.pressure.reason, "non_novel_evidence");
  const cycle = check("node --check demo.js", true, 4);
  assert.equal(cycle?.startedAt, repeat.startedAt);
  assert.equal(cycle?.pressure.occurrence, 2);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(check("node --test", true, 5), null);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  f.edit("demo.js", hash("b"), hash("a"));
  const recheck = f.next();
  assert.equal(recheck.payload.arguments.command, "node --test");
  f.validate(recheck, false);
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(f.state), null);
  assert.equal(check("node --test", false, 7, "tests"), null);
  assert.equal(retry.unresolvedDirectChecks(f.state).length, 2);
});

test("a launcher rejecting the argument list leaves room to correct the invocation, never a pass", () => {
  const f = fixture();
  f.edit("src/demo.cs", hash("a"));
  f.request("run_command", { command: "dotnet build a.csproj b.csproj" });
  f.validate(f.next(), false, "exitCode: 1\nMSBUILD : error MSB1008: 只能指定一個專案。");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow(f.state).validationCommandUnavailable, true);
  assert.deepEqual(retry.unresolvedDirectChecks(f.state), []);
  f.request("run_command", { command: "dotnet build a.csproj" });
  f.validate(f.next(), false, "src/demo.cs(3): error CS0246: MSB1008 missing");
  assert.deepEqual(retry.unresolvedDirectChecks(f.state).map(item => item.command), ["dotnet build a.csproj"]);
  f.request("run_command", { command: "dotnet build b.csproj" });
  f.validate(f.next(), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
});

test("a failed check survives a different pass and cold replay, reruns in its original directory only after repair", () => {
  const f = fixture();
  f.edit("api/calc.py", hash("a"));
  f.request("run_command", { command: " python3 -m unittest ", cwd: "api" });
  f.validate(f.next(), false);
  f.request("run_command", { command: "python3 -m py_compile calc.py", cwd: "api" });
  f.validate(f.next(), true);
  f.replay();
  assert.equal(retry.pendingValidationFailures(f.state).length, 1);
  checkCompletionWindow(f.state, false);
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
test("assembly changes need Unity evidence and cannot be checked with a C#-only compiler", () => {
  for (const path of ["Assets/Runtime/Game.asmdef", "Packages/game/Part.asmref"]) {
    const f = fixture();
    f.request("write_file", { path, content: "{}" });
    assert.equal(csharp.nextCSharpBaseline(f.state, true), undefined);
    const targets = [path, "Assets/Player.cs"];
    assert.equal(csharp.useStaticCSharpCompiler(f.state, targets), false);
    assert.equal(csharp.useStaticCSharpCompiler(f.state, targets.slice(1)), true);
    const output = { ...result, status: "passed", errorCount: 0, diagnostics: [],
      targets: targets.map(path => ({ path, version: hash("f") })) };
    assert.equal(csharp.validCSharpVerdict(output, targets, {}), false);
  }
});

test("classification tolerates shifted lines and consumes distinct occurrences without guessing across incomplete builds", () => {
  const current = { ...result, diagnostics: [{ ...issue, line: 12 }, { ...issue, line: 17 }], errorCount: 2 };
  const origins = baseline => csharp.withDiagnosticOrigins(current, baseline).diagnostics.map(item => item.origin);
  assert.deepEqual(origins(result), ["preexisting", "new"]);
  for (const changes of [{ errorCount: 2 }, { sdkVersion: "8.0.2" }, { assemblies: ["other"] }, { projectRoot: "sibling" }]) {
    assert.deepEqual(origins({ ...result, ...changes }), ["unknown", "unknown"]);
  }
});

test("C# checks separate baseline from acceptance and use the authorized compiler for the current project graph", async () => {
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
    assert.equal(receipt.effectKind, "observation");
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

  const path = "Assets/Runtime/Game.asmdef";
  response = { kind: "csharp", status: "passed", editor: "closed", projectRoot: ".",
    targets: [{ path, version: hash("d") }], errorCount: 0, diagnostics: [] };
  for (const options of [
    { completionRequirement: { kind: "workspace_change", avoidUnityEditor: true } },
    { capabilityRestrictions: ["command"] },
    { approvalRequiredCapabilities: ["command"] },
    { capabilityRestrictions: ["workspace_read"] },
    { approvalRequiredCapabilities: ["workspace_read"] },
  ]) {
    const restricted = fixture(options);
    restricted.edit(path, hash("d"));
    const result = await dispatch(restricted, restricted.next(request));
    assert.equal(result.status, "unavailable", JSON.stringify(options));
    assert.equal(calls.length, 3, "no implicit Editor permission");
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restricted.state), false);
  }
  const allowed = fixture();
  allowed.edit(path, hash("d"));
  const checked = await dispatch(allowed, allowed.next(request));
  assert.equal(checked.source, "unity_editor_batch");
  assert.equal(checked.status, "passed");
  assert.equal(runtime.runtimeV2PostValidationActions(allowed.state).allSettled, true);
  assert.deepEqual(calls.at(-1), ["unity_compile_project", "csharp"]);

  // A previous pass does not regenerate the IDE project graph for a new source.
  allowed.replay();
  const newFile = "Assets/Runtime/Feature.cs";
  allowed.edit(newFile, hash("e"));
  allowed.replay();
  assert.equal(csharp.useStaticCSharpCompiler(allowed.state, [newFile]), false);
  assert.deepEqual(unity.deriveUnityCompilation(allowed.state).targets, [path, newFile]);
  response = { ...response, targets: [...response.targets, { path: newFile, version: hash("e") }] };
  assert.equal((await dispatch(allowed, allowed.next(request))).source, "unity_editor_batch");
  assert.deepEqual(calls.at(-1), ["unity_compile_project", "csharp"]);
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
