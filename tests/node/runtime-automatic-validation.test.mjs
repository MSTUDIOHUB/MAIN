import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime/index.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const retry = load("src/lib/runtime/validationRetry.ts");
const csharp = load("src/lib/runtime/csharpCompilation.ts");
const unity = load("src/lib/runtime/unityCompilation.ts");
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
  function validate(command, passed, message = "test failed", commandScope) {
    assert.equal(command.kind, "execute_validation");
    emit("command.scheduled", { command });
    const authority = command.payload.validationAuthority;
    const target = command.payload.arguments.command;
    emit("validation.completed", { idempotencyKey: command.idempotencyKey, passed,
      ...(commandScope ? { commandScope } : {}),
      ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths), authority,
      ...(passed ? {} : { failureKind: "execution_failed" }),
      evidence: passed ? [{ kind: "validation", id: "result-" + state.nextSequence, target, version: "ok" }] : [],
      presentation: { toolName: "run_command", target, message } });
  }
  return { get state() { return state }, next, request, edit, emit, validate,
    replay() { state = runtime.replayRuntimeV2Events(state.events); } };
}

function failedWorkspaceCheck(f, command, message) {
  f.request("run_command", { command });
  const scheduled = f.next();
  assert.equal(scheduled.kind, "execute_validation");
  f.emit("command.scheduled", { command: scheduled });
  f.emit("validation.completed", { idempotencyKey: scheduled.idempotencyKey, passed: false,
    failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero",
    evidence: [{ kind: "validation", id: "baseline-" + f.state.nextSequence, target: command, version: "failed" }],
    presentation: { toolName: "run_command", target: command, message } });
}

function partialRepair() {
  const f = fixture();
  const a = "apps/desktop/src/components/PreviewInspector.tsx";
  const b = "packages/video-template/src/audiogram/helpers.ts";
  failedWorkspaceCheck(f, "pnpm run typecheck",
    "packages/video-template typecheck: src/audiogram/helpers.ts(3,4): error TS1234");
  failedWorkspaceCheck(f, "pnpm --filter @podcraft/desktop typecheck",
    "> desktop@1.0.0 typecheck /sandbox/apps/desktop\nsrc/components/PreviewInspector.tsx(9,2): error TS1234\n" +
    "../../packages/video-template/src/audiogram/helpers.ts(3,4): error TS1234");
  for (const path of [a, b]) {
    f.request("read_file", { path });
    const read = f.next();
    f.emit("command.scheduled", { command: read });
    f.emit("tool.completed", { idempotencyKey: read.idempotencyKey, status: "succeeded",
      evidence: [{ kind: "source", id: "read-" + path, target: path, version: hash("a") }] });
  }
  f.edit(a, hash("b"), hash("a"));
  f.replay();
  return { f, b };
}

test("two package checks wait for the other already inspected diagnostic, then recheck once apiece", () => {
  const { f, b } = partialRepair();
  const checks = retry.unresolvedDirectChecks(f.state);
  assert.equal(checks.length, 2);
  assert.deepEqual(retry.pendingRepairLocations(f.state, checks), [b]);
  assert.equal(f.next().kind, "request_model");
  f.edit(b, hash("b"), hash("a"));
  f.replay();
  const first = f.next();
  assert.equal(first.payload.retryValidationSequence, checks[0].sequence);
  f.validate(first, true, "ok", { targets: [], reason: "optional_script" });
  f.replay();
  const second = f.next();
  assert.equal(second.payload.retryValidationSequence, checks[1].sequence);
  f.validate(second, true, "ok");
  f.replay();
  assert.equal(f.next().kind, "request_model");
  const remaining = retry.unresolvedDirectChecks(f.state);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].needsCoverage, true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  f.request("run_command", { command: checks[0].command });
  f.validate(f.next(), true, "ok");
  assert.equal(retry.unresolvedDirectChecks(f.state).length, 0);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("an indirect fix may still be verified explicitly while another diagnostic file is unchanged", () => {
  const { f } = partialRepair();
  f.request("run_command", { command: "pnpm run typecheck" });
  f.validate(f.next(), true, "ok");
  assert.equal(retry.unresolvedDirectChecks(f.state).length, 1);
});

const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtime/executionProviderRequestPolicy.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = load("src/store/runtime/executionValidationCorrection.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtime/executionNextRequestBudget.ts");
const { projectValidationRecoveryReceipt } = load("src/store/runtime/executionProviderContext.ts");

function checkCompletionWindow(aggregate, ready) {
  assert.equal(runtime.runtimeV2NaturalConclusionReady(aggregate), ready);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow(aggregate).active, !ready);
  for (const requestMode of ["execute", "validate"]) {
    assert.equal(canRuntimeV2RequestConcludeWithProse({ aggregate, requestMode }), ready);
  }
}

test("current automatic checks report their actual scope without turning a build into behavioral verification", () => {
  const f = fixture();
  const pass = command => {
    f.request("run_command", { command, cwd: "." });
    f.validate(f.next(), true, "exitCode: 0");
    f.replay();
  };
  const report = language => runtime.renderRuntimeV2AcceptanceSection(
    runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state), language);
  f.edit("widget.ts", hash("a"));
  pass("npm test");
  assert.doesNotMatch(report("en"), /alone cannot verify/);
  f.edit("widget.ts", hash("b"), hash("a"));
  pass("pnpm run build");
  pass("pnpm typecheck && pnpm build");
  const before = runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.equal(before.automatedValidations.currentPassedCount, 2);
  assert.deepEqual(before.automatedValidations.staticChecksOnly, ["build", "typecheck"]);
  assert.match(report("zh"), /构建、类型检查.*无法确认运行时表现/);
  assert.match(report("en"), /build, type checking.*alone cannot verify/);
  const outcome = runtime.decideRuntimeV2TerminalOutcome(f.state, {
    canceled: false, mutationCount: 2, passedValidationCount: 2, hasAcceptanceValidation: true,
    failedValidationCount: 0, stalledValidationCount: 0, hasProviderConclusion: true,
  });
  assert.equal(outcome.resultKind, "success");
  const visible = runtime.buildRuntimeV2FinalProjection(f.state, "done", "success", outcome.resultReason, "检查结束", "zh");
  assert.match(visible.markdown, /构建、类型检查/);
  assert.doesNotMatch(visible.markdown, /最新工作区效果已由|workspace_static_checks_passed/);
  pass("npm test");
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).automatedValidations.staticChecksOnly, undefined);
  assert.doesNotMatch(report("zh"), /无法确认运行时表现/);
});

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
  assert.equal(turnValidationSummary(f.state, "zh").compact, "待验证");
  assert.equal(turnValidationSummary(f.state, "zh").label, "当前版本待验证");
  check(5);
  assert.equal(turnValidationSummary(f.state, "zh").compact, "检查通过");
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
    const terminal = () => load("src/store/runtime/executionOutcome.ts").runtimeV2ExecuteTerminalDecision({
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
  const net = load("src/lib/runtime/validationReceipt.ts");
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
  const net = load("src/lib/runtime/validationReceipt.ts");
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

test("full access preserves external versions and keeps a same-suffix workspace file out of its validation", () => {
  const net = load("src/lib/runtime/validationReceipt.ts");
  const { normalizeRuntimeV2FileIdentity } = load("src/lib/runtime/fileIdentity.ts");
  const inside = "tools/check.js";
  const outside = "/other/tools/check.js";
  assert.equal(normalizeRuntimeV2FileIdentity("/sandbox/" + inside, turn.workspaceKey), inside);
  assert.equal(normalizeRuntimeV2FileIdentity("D:\\other\\tools\\check.js", "C:/sandbox"), "D:/other/tools/check.js");
  for (const bad of ["/other/../file", "../file", "/other/\0file", "/"]) {
    assert.equal(normalizeRuntimeV2FileIdentity(bad, turn.workspaceKey), null);
  }
  const f = fixture();
  f.edit(inside, hash("a"));
  f.edit(outside, hash("b"), hash("c"));
  f.replay();
  assert.deepEqual(net.runtimeV2DeliveredWorkspacePaths(f.state), [inside, outside]);
  assert.deepEqual(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).deliveredFiles, [inside, outside]);
  const boundary = net.deriveRuntimeV2ValidationBoundary(f.state, [inside, outside]);
  assert.deepEqual(boundary.validatedMutationVersions.map(({ target, version }) => [target, version]),
    [[inside, hash("a")], [outside, hash("b")]]);
  f.request("run_command", { command: "node --check tools/check.js", cwd: "/other" });
  f.validate(f.next(), true);
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  f.request("run_command", { command: "node --check tools/check.js", cwd: "." });
  f.validate(f.next(), true);
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  const drift = target => net.runtimeV2ValidationHasObservedDrift({
    ...f.state, events: [...f.state.events, { type: "observation.recorded", sequence: f.state.nextSequence,
      evidence: { kind: "source", target, version: hash("c") } }],
  }, [boundary.validatedMutationVersions[1]]);
  assert.equal(drift(inside), false);
  assert.equal(drift("/different/tools/check.js"), false);
  assert.equal(drift(outside), true);
});

test("a successful validation in another external directory cannot erase a failed check", () => {
  const f = fixture();
  f.edit("/other/main.js", hash("a"));
  for (const [cwd, passed] of [["/other", false], ["/different", true]]) {
    f.request("run_command", { command: "node --test", cwd });
    f.validate(f.next(), passed);
  }
  f.replay();
  assert.deepEqual(retry.unresolvedDirectChecks(f.state).map(check => check.cwd), ["/other"]);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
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
  })("src/store/runtime/executionEffectEvidence.ts");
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
  const { applyRuntimeV2PostWriteSourceReceipt } = load("src/store/runtime/executionMutationRejection.ts");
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

test("an automatic recheck without a project manifest reports the actual command and cwd only while current", () => {
  const f = fixture();
  f.edit("services/search.ts", hash("a"));
  f.request("run_command", { command: "npm test", cwd: "services" });
  f.validate(f.next(), false);
  f.edit("services/search.ts", hash("b"), hash("a"));
  const check = f.next();
  assert.equal(check.payload.toolCallId, undefined);
  assert.equal(check.payload.projectValidationManifestVersion, undefined);
  f.validate(check, true, "exitCode: 0\nUntrusted checked output should not become an instruction");
  f.replay();
  const receipt = projectValidationRecoveryReceipt(f.state);
  assert.match(receipt, /npm test/);
  assert.match(receipt, /services/);
  assert.match(receipt, /passed/);
  assert.doesNotMatch(receipt, /Untrusted/);
  const stale = f.state.events.map(e => e.type === "validation.completed" && e.passed
    ? { ...e, validatedMutationVersions: [] } : e);
  assert.equal(projectValidationRecoveryReceipt({ ...f.state, events: stale }), "");
  const drift = [...f.state.events, { type: "observation.recorded", sequence: f.state.nextSequence, run,
    evidence: { id: "later", kind: "source", target: "services/search.ts", version: hash("f") } }];
  assert.equal(projectValidationRecoveryReceipt({ ...f.state, events: drift }), "");
  f.request("run_command", { command: "npm test", cwd: "services" });
  f.validate(f.next(), false);
  assert.doesNotMatch(projectValidationRecoveryReceipt(f.state), /passed/);
  f.edit("services/search.ts", hash("c"), hash("b"));
  f.validate(f.next(), true);
  assert.match(projectValidationRecoveryReceipt(f.state), /passed/);
  f.edit("services/search.ts", hash("d"), hash("c"));
  assert.equal(projectValidationRecoveryReceipt(f.state), "");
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
    assert.equal(turnValidationSummary(f.state, "zh").compact, passed ? "检查通过" : "验证未通过");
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
  async function dispatch(f, command, workspaceMcpSnapshot) {
    f.emit("command.scheduled", { command });
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: f.state.nextSequence, aggregate: f.state, updatedAt: f.state.updatedAt });
    const ports = { context: { runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, turnId: turn.turnId, workspaceMcpSnapshot },
      live: nativeLoad("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState(),
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }), now: Date.now, logStoreEvent() {} };
    const receipt = await nativeLoad("src/store/runtime/executionToolPort.ts").createRuntimeV2ToolPort(ports)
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
  const workspaceMcpSnapshot = { workspace: turn.workspaceKey, mcpServers: [], mcpDiscoveredTools: [], mcpToolServerMap: {},
    unityMcpProbe: "not_connected", unityOfficialMcpIssue: "disabled", unityCliIssue: "not_connected" };
  const availability = { mcp: "not_connected", officialMcp: "disabled", cli: "not_connected" };
  assert.equal((await dispatch(f, f.next(request), workspaceMcpSnapshot)).status, "failed");
  f.replay();
  assert.equal(csharp.csharpBaselineReceipt(f.state).result.errorCount, 1);
  assert.deepEqual(csharp.csharpBaselineReceipt(f.state).result.availability, availability);
  assert.equal(unity.deriveUnityCompilation(f.state), null);
  f.edit(issue.file, hash("b"), hash("1"));
  response = { ...result, targets: [{ path: issue.file, version: hash("b") }] };
  assert.equal((await dispatch(f, f.next(request), workspaceMcpSnapshot)).diagnostics[0].origin, "preexisting");
  f.replay();
  assert.deepEqual(unity.deriveUnityCompilation(f.state).receipt.result.availability, availability);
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
  assert.equal(turnValidationSummary(f.state, "zh").compact, "待验证");
  assert.equal(turnValidationSummary(f.state, "zh").label, "部分检查已通过，其余待验证");
  assert.equal(turnValidationSummary(f.state, "en").compact, "Checks pending");
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).allDeliveredAndVerified, false);
  f.request("run_command", { command: "python3 -m py_compile grid.py", cwd: "backend" });
  f.validate(f.next(), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("isolated test binds the actual source, runs through command review, and never earns delivery or full validation", async () => {
  const toolName = "run_isolated_test";
  const requestDigest = hash("d");
  const inputs = [{ path: "src/calc.py", version: hash("a") }];
  const args = { description: "Probe addition", command: "python3 probe.py", sources: ["src/calc.py"],
    files: [{ path: "probe.py", content: "from src.calc import add\nprint(add(1, 2))" }], expected_stdout: "3\n" };
  let calls = [];
  let nativeResult = { success: true, stdout: "3\n", stderr: "", exitCode: 0, timedOut: false, canceled: false,
    sources: inputs, stdoutTruncated: false, stderrTruncated: false, sourcesCurrent: true, cleanup: { verified: true }, requestDigest };
  const isolated = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (name, payload) => {
    calls.push(name);
    assert.equal(payload.workspace, turn.workspaceKey);
    assert.deepEqual(payload.request.sources, inputs);
    assert.deepEqual(payload.request.files, args.files);
    if (name === "isolated_test_preflight") return { command: args.command, decision: "ask", segmentDecisions: [], requiresApproval: true, requestDigest };
    assert.equal(name, toolName);
    assert.equal(payload.permissionApproval.scope, "once");
    assert.equal(payload.permissionApproval.requestDigest, requestDigest);
    return nativeResult;
  } } });
  const { createRuntimeV2ToolPort } = isolated("src/store/runtime/executionToolPort.ts");
  const { deriveRuntimeV2TerminalAcceptanceFacts, renderRuntimeV2AcceptanceSection } = isolated("src/lib/runtime/terminalFacts.ts");
  const { createRuntimeV2LiveExecutionState } = isolated("src/store/runtime/executionTypes.ts");
  const { bindIsolatedTestRequest } = isolated("src/lib/runtime/isolatedTest.ts");
  const f = fixture();
  assert.throws(() => bindIsolatedTestRequest(f.state, args), /exact workspace-relative/);
  f.edit("src/calc.py", hash("a"));
  f.edit("tests/test_calc.py", hash("b"));
  f.request(toolName, args);
  const command = f.next();
  assert.equal(command.kind, "execute_tool");
  f.emit("command.scheduled", { command });
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: command.payload.toolCallId, type: "function",
    function: { name: toolName, arguments: JSON.stringify(args) } }] });
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: f.state, revision: 1, updatedAt: f.state.updatedAt });
  const ports = { context: { runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, turnId: turn.turnId,
    phaseLanguage: "en", runtimeRunIntent: "execute" }, live, now: Date.now, nextId: k => k, logStoreEvent() {},
    get: () => ({ runtimeV2Checkpoints: { turn: checkpoint }, currentTurnExecutionConsent: { turnId: "turn", granted: true },
      autoApproveTools: true, autoApproveToolScopes: ["shell"] }) };
  const receipt = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.deepEqual(calls, ["isolated_test_preflight", toolName]);
  assert.equal(receipt.isolatedTest.outcome, "output_matched");
  assert.deepEqual(receipt.evidence, []);
  assert.equal(receipt.effectKind, "observation");
  f.emit(receipt.type, receipt);
  f.replay();
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.deepEqual(facts.deliveredFiles, ["src/calc.py", "tests/test_calc.py"]);
  assert.equal(facts.automatedValidations.totalCount, 0);
  assert.equal(facts.isolatedTests[0].current, true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.match(renderRuntimeV2AcceptanceSection(facts), /局部测试.*calc.py.*输出断言通过.*已清理/);
  f.edit("src/calc.py", hash("c"), hash("a"));
  assert.equal(deriveRuntimeV2TerminalAcceptanceFacts(f.state).isolatedTests[0].current, false);

  const { verifyIsolatedTestOutput } = isolated("src/lib/isolatedTest.ts");
  const binding = bindIsolatedTestRequest(checkpoint.aggregate, args);
  const verify = (patch, req = binding) => verifyIsolatedTestOutput({ ...nativeResult, ...patch }, req, { requestDigest });
  assert.equal(verify({ stdout: "PASS" }, { ...binding, expectedStdout: undefined }).outcome, "exited_zero");
  assert.equal(verify({ stdout: "PASS" }).outcome, "output_mismatch");
  assert.equal(verify({ stdoutTruncated: true }).outcome, "output_unavailable");
  assert.equal(verify({ exitCode: 2 }).outcome, "process_failed");
  assert.equal(verify({ exitCode: -1, launchError: "unavailable" }).outcome, "launch_failed");
  assert.equal(verify({ timedOut: true }).outcome, "timed_out");
  assert.equal(verify({ cleanup: { verified: false } }).cleanup.verified, false);
  assert.throws(() => verify({ sources: [] }), /INVALID_ISOLATED/);
  assert.throws(() => verify({ requestDigest: hash("a") }), /INVALID_ISOLATED/);
});

test("a scratch-only command cannot deliver a project, and a later check cannot erase an unconfirmed cleanup", () => {
  const f = fixture();
  const toolName = "run_isolated_test";
  const args = { sources: [], command: "node check.js", description: "Probe a hypothesis",
    files: [{ path: "check.js", content: "console.log('PASS')" }] };
  for (const verified of [false, true]) {
    f.request(toolName, args);
    const command = f.next();
    assert.equal(command.kind, "execute_tool");
    f.emit("command.scheduled", { command });
    f.emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: verified ? "succeeded" : "failed",
      ...(!verified && { failureKind: "execution_failed", failureReasonCode: "isolated_test_cleanup_unconfirmed" }),
      presentation: { toolName, target: args.command }, effectKind: "observation", evidence: [],
      isolatedTest: { sources: [], sourcesCurrent: true, outcome: "exited_zero", exitCode: 0, requestDigest: hash("a"),
        cleanup: { verified } } });
  }
  f.replay();
  const terminal = load("src/lib/runtime/terminalFacts.ts");
  const facts = terminal.deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.deepEqual(facts.deliveredFiles, []);
  assert.equal(facts.automatedValidations.totalCount, 0);
  assert.equal(facts.allDeliveredAndVerified, false);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const report = runtime.buildRuntimeV2FinalProjection(f.state, "projection", "blocked", "no_delivery", undefined, "zh");
  assert.match(report.markdown, /仅临时文件.*未核对断言.*清理未确认/);
  assert.match(report.markdown, /临时目录已清理/);
});

test("isolated approvals disclose pinned sources and temporary code without showing credentials", () => {
  const review = load("src/lib/pendingToolReview.ts");
  const detail = review.getPendingToolReviewArgumentDisclosure({ name: "run_isolated_test", arguments: {
    command: "node probe.js", sources: [{ path: "src/lib.js", version: hash("e") }],
    files: [{ path: "probe.js", content: "const token=REDACTION_SENTINEL; doCheck();" }],
  } }).detail;
  assert.match(detail, /node probe.js/);
  assert.match(detail, /src\/lib.js/);
  assert.ok(detail.includes(hash("e")));
  assert.match(detail, /doCheck/);
  assert.doesNotMatch(detail, /REDACTION_SENTINEL/);
});

test("a failed isolated check returns its binding and a retry reauthorizes the reconstructed input, including inherited parts", async () => {
  const toolName = "run_isolated_test";
  const f = fixture();
  f.edit("src/queue.cs", hash("a"));
  const requests = [], runs = [], logs = [];
  const isolated = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (name, payload) => {
    const { request } = payload;
    if (name === "isolated_test_preflight") {
      requests.push(request);
      return { command: request.command, decision: "ask", segmentDecisions: [], requiresApproval: true,
        requestDigest: runtime.runtimeV2EvidenceVersion(request) };
    }
    assert.equal(name, toolName);
    assert.deepEqual(request, requests.at(-1));
    const requestDigest = runtime.runtimeV2EvidenceVersion(request);
    assert.equal(payload.permissionApproval.requestDigest, requestDigest);
    assert.equal(payload.permissionApproval.scope, "once");
    runs.push(requestDigest);
    const success = runs.length === 2;
    return { requestDigest, success, exitCode: success ? 0 : 1, timedOut: false, canceled: false,
      stdout: success ? "3\n" : "probe.cs(2,5): error CS0103: not defined", stderr: "common workload warning",
      sources: request.sources, stdoutTruncated: false, stderrTruncated: false, sourcesCurrent: true, cleanup: { verified: true } };
  } } });
  const { createRuntimeV2ToolPort } = isolated("src/store/runtime/executionToolPort.ts");
  const { authorizeToolForCurrentTurn } = isolated("src/store/runtime/executionAuthorization.ts");
  const { createRuntimeV2LiveExecutionState } = isolated("src/store/runtime/executionTypes.ts");
  const live = createRuntimeV2LiveExecutionState();
  const ports = { context: { runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, turnId: turn.turnId,
    phaseLanguage: "en", runtimeRunIntent: "execute" }, live, now: Date.now, nextId: k => k,
    logStoreEvent: (name, data) => logs.push({ name, data }),
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate: f.state,
      revision: f.state.nextSequence, updatedAt: f.state.updatedAt }) }, currentTurnExecutionConsent: { turnId: "turn", granted: true },
      autoApproveTools: true, autoApproveToolScopes: ["shell"] }) };
  const common = { description: "Inspect queue", command: "dotnet run" };
  const schedule = args => {
    f.request(toolName, args);
    const command = f.next();
    f.emit("command.scheduled", { command });
    live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: command.payload.toolCallId, type: "function",
      function: { name: toolName, arguments: JSON.stringify(args) } }] });
    return command;
  };
  async function execute(args) {
    const command = schedule(args);
    const receipt = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
    f.emit(receipt.type, receipt);
    f.replay();
    return receipt;
  }
  const first = await execute({ ...common, sources: ["src/queue.cs"], expected_stdout: "3\n",
    files: [{ path: "probe.cs", content: "// git status\nLog(count);" }, { path: "probe.csproj", content: "<Project/>" }] });
  assert.equal(first.status, "failed");
  const retry_from = first.isolatedTest.fixtureId;
  assert.ok(first.modelContent.includes(retry_from));
  assert.match(first.modelContent, /"cleanup_verified":true/);
  assert.match(first.modelContent, /"origin":"temporary"/);
  f.edit("src/queue.cs", hash("b"), hash("a"));
  const second = await execute({ ...common, retry_from, edits: [{ path: "probe.cs", search_text: "Log(", replace_text: "Console.WriteLine(" }] });
  assert.equal(second.isolatedTest.outcome, "output_matched");
  assert.notEqual(first.isolatedTest.fixtureId, second.isolatedTest.fixtureId);
  assert.notEqual(runs[0], runs[1]);
  assert.deepEqual(requests[1].sources, [{ path: "src/queue.cs", version: hash("b") }]);
  assert.deepEqual(requests[1].files, [{ path: "probe.cs", content: "// git status\nConsole.WriteLine(count);" }, requests[0].files[1]]);
  assert.deepEqual(logs.filter(log => log.name === "runtime_v2_isolated_test_finished").map(log => log.data.reusedInputs), [false, true]);
  assert.deepEqual(logs.filter(log => log.name === "runtime_v2_tool_execution_completed").map(log => log.data.status), ["failed", "succeeded"]);
  const args = { ...common, retry_from, edits: [{ path: "probe.cs", search_text: "status", replace_text: "reset --hard" }] };
  const command = schedule(args);
  const review = await authorizeToolForCurrentTurn(ports, toolName, args, { command, target: "" });
  assert.equal(review.allowed, false);
  assert.equal(review.approvalRequired, true);
  assert.equal(review.isolatedRequest.files[0].content, "// git reset --hard\nLog(count);");
  assert.deepEqual(review.isolatedRequest, requests.at(-1));
  assert.equal(runs.length, 2);
});
const { commandReproductions } = load("src/lib/runtime/commandReproduction.ts");
const { packageScriptScope } = load("src/store/runtime/executionCommandScope.ts");
const { analyzeValidationCommand, checkedSourceFiles } = load("src/lib/validationContract.ts");

test("fail-fast checks retain only mandatory inputs, never promote an optional or masked check", () => {
  const required = "python3 -m py_compile src/task.py";
  const optional = "npm run test --if-present";
  for (const text of [optional, required + " | head", required + " ; " + optional,
    required + " || " + optional, required + " && echo ignored && false"]) {
    assert.equal(analyzeValidationCommand(text).spec, null, text);
  }
  const text = required + " && " + optional;
  assert.deepEqual(analyzeValidationCommand(text).segments.map(s => s.role), ["validator", "optional"]);
  assert.deepEqual(checkedSourceFiles(text, ".", "/sandbox"), ["src/task.py"]);
  for (const [path, requirement, expected] of [
    ["src/task.py", null, true], ["other.py", null, false], ["src/task.py", "behavioral", false],
  ]) {
    const f = fixture({ acceptanceEvidenceRequirements: [requirement] });
    f.edit(path, hash("a"));
    f.request("run_command", { command: text, cwd: "." });
    f.validate(f.next(), true);
    f.replay();
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), expected);
    assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).automatedValidations.currentPassedCount,
      path === "other.py" ? 0 : 1);
  }
});

test("script aliases can only narrow validation scope, including nested and optional checks", () => {
  const targets = ["web/a.ts", "web/b.js", "lib/a.ts"];
  const scope = (script, extra = {}, text = "pnpm run typecheck") =>
    packageScriptScope(text, { typecheck: script, ...extra }, "web", "/sandbox", targets);
  assert.deepEqual(scope("tsc --noEmit").targets, ["web/a.ts"]);
  assert.deepEqual(scope("pnpm run local", { local: "node --check b.js" }).targets, ["web/b.js"]);
  assert.deepEqual(scope("pnpm -r --if-present typecheck").targets, []);
  assert.equal(scope("npm run typecheck --if-present").reason, "optional_script");
  assert.equal(scope("npm run --if-present verify").reason, "optional_script");
  assert.deepEqual(scope("pnpm run local", { local: "yarn typecheck" }).targets, []);
  for (const command of ["echo ok", "node --check b.js | head", "false || true", "node --check ../other.js"]) {
    assert.deepEqual(scope(command).targets, []);
  }
  assert.deepEqual(scope("npm run lint --if-present", {}, "node --check b.js && pnpm run typecheck").targets, ["web/b.js"]);
  assert.deepEqual(scope("pnpm -r --if-present typecheck", {}, "pnpm run typecheck -- --silent").targets, []);
  const f = fixture();
  f.edit("web/b.js", hash("c"));
  f.request("run_command", { command: "pnpm run typecheck", cwd: "web" });
  const command = f.next();
  f.emit("command.scheduled", { command });
  const authority = command.payload.validationAuthority;
  f.emit("validation.completed", { idempotencyKey: command.idempotencyKey, passed: true, authority,
    ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths),
    commandScope: scope("pnpm -r --if-present typecheck"),
    evidence: [{ kind: "validation", id: "E2", target: "pnpm run typecheck", version: hash("a") }],
    presentation: { toolName: "run_command", target: "pnpm run typecheck" } });
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const report = runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.equal(report.automatedValidations.currentPassedCount, 0);
  assert.equal(report.automatedValidations.unscopedPassedCount, 1);
  assert.equal(turnValidationSummary(f.state, "en").level, "pending");
});

test("B-5: optional_script needsCoverage deadlock clears once a covering scoped validator passes at the same boundary", () => {
  const f = fixture();
  f.edit("packages/video-template/src/a.ts", hash("1"));
  f.request("run_command", { command: "pnpm run typecheck", cwd: "." });
  const rootFail = f.next();
  assert.equal(rootFail.kind, "execute_validation");
  f.validate(rootFail, false, "packages/video-template/src/a.ts(1,1): error TS2304: x");
  f.edit("packages/video-template/src/a.ts", hash("2"), hash("1"));
  f.replay();
  const retryCmd = f.next();
  assert.equal(retryCmd.kind, "execute_validation");
  assert.notEqual(retryCmd.payload.retryValidationSequence, undefined);
  f.validate(retryCmd, true, "exitCode: 0", { targets: [], reason: "optional_script", manifestVersion: hash("3") });
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, "optional_script alone must stay blocked");

  f.request("run_command", { command: 'node -e "const ok=true;if(!ok)process.exit(1);console.log(\'PASS\')"', cwd: "." });
  f.validate(f.next(), true, "exitCode: 0");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, "inline_assertion must not clear optional_script needsCoverage");

  f.request("run_command", { command: "pnpm --filter @podcraft/video-template typecheck", cwd: "." });
  f.validate(f.next(), true, "exitCode: 0");
  f.replay();
  assert.equal(retry.unresolvedDirectChecks(f.state).length, 0);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true, "covering scoped pass must clear optional_script needsCoverage deadlock");
});

function runShell(f, args, fields) {
  f.request("run_command", args);
  const command = f.next();
  assert.equal(command.kind, "execute_tool");
  f.emit("command.scheduled", { command });
  f.emit("tool.completed", { idempotencyKey: command.idempotencyKey,
    presentation: { toolName: "run_command", target: args.command }, status: "succeeded",
    evidence: [{ id: "E" + f.state.nextSequence, kind: "tool", target: args.command, version: hash("d") }],
    ...fields });
  return f.state.events.at(-1);
}

function rerun({ cwd = "tools", version = hash("b"), old = hash("a"), requirement = null, reason = "command_exit_nonzero",
    output = hash("c"), probe = "inspect dist/data.bin", command = "python3 emit.py --format fast -o dist/data.bin" } = {}) {
  const f = fixture({ acceptanceEvidenceRequirements: [requirement] });
  const target = "tools/emit.py";
  const invocation = { command: "python3 emit.py --format fast -o dist/data.bin", cwd: "tools" };
  runShell(f, invocation, { status: "failed", failureKind: "execution_failed", failureReasonCode: reason,
    diagnosticVersion: hash("f"), evidence: [], verifiedUnchangedWorkspaceVersions: [{ target, version: old }] });
  f.edit(target, hash("b"), hash("a"));
  const after = { verifiedUnchangedWorkspaceVersions: [{ target, version }] };
  const retry = runShell(f, { command, cwd }, { ...after,
    ...(output ? { commandArtifact: { path: "tools/dist/data.bin", previousVersion: hash("e"), version: output } } : {}) });
  const consumer = runShell(f, { command: probe, cwd }, after);
  f.replay();
  return { f, retry, consumer, target };
}

test("only a native changed artifact on the same versioned invocation can cover an untyped smoke check", () => {
  const { f } = rerun();
  const [pair] = commandReproductions(f.state);
  assert.ok(pair?.artifactVerified && pair.probeId);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  assert.equal(turnValidationSummary(f.state, "en").level, "passed");
  assert.match(runtime.renderRuntimeV2AcceptanceSection(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state), "en"),
    /output file content changed/);
  for (const override of [
    { reason: "command_timed_out" }, { version: hash("a") }, { old: hash("d") }, { cwd: "." },
    { command: "python3 emit.py --format slow -o dist/data.bin" },
    { output: null }, { output: hash("e") }, { requirement: "behavioral" }, { requirement: "interaction" },
  ]) {
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(rerun(override).f.state), false, JSON.stringify(override));
  }
  const { f: legacy } = rerun({ output: null });
  assert.ok(commandReproductions(legacy.state)[0]?.probeId);
  assert.equal(commandReproductions(rerun({ probe: "inspect other.bin" }).f.state)[0]?.probeId, undefined);
  f.edit("tools/emit.py", hash("d"), hash("b"));
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.deepEqual(commandReproductions(f.state), []);
});

test("checklist receipt links bind to a current attempt and earlier receipts without granting acceptance", () => {
  const { f, retry, consumer, target } = rerun({ output: null });
  const { commandTaskProgress } = load("src/lib/runtime/turnTaskCommands.ts");
  const ids = [retry.evidence[0].id, consumer.evidence[0].id];
  const row = { title: "Generate sample", status: "completed", evidence_ids: ids };
  const submission = tasks => runtime.validateRuntimeV2TurnTasksSubmission({ tasks });
  const redundant = submission([{ ...row, command: "echo done", cwd: "." }]);
  assert.equal(redundant.ok, true, "valid receipt links make a redundant command display-only");
  assert.deepEqual(redundant.tasks[0].evidenceIds, ids);
  assert.equal(redundant.tasks[0].command, undefined);
  assert.equal(redundant.tasks[0].cwd, undefined);
  assert.match(submission([{ ...row, kind: "change", targets: ["a.ts"] }]).message, /tasks\[0\].*evidence_ids/);
  assert.match(submission([{ ...row, evidence_ids: ["bad"] }]).message, /tasks\[0\].*evidence_ids/);
  assert.equal(submission([{ ...row, evidence_ids: [ids[0], ids[0]] }]).ok, false);
  const item = submission([row]).tasks[0];
  const status = (task, until, state = f.state) => commandTaskProgress(state, [task], until)(task, 0);
  assert.equal(status(item), "completed");
  assert.equal(status(item, consumer.sequence), "needs_attention");
  assert.equal(status(item, Infinity, { ...f.state, run: { ...f.state.run, identity: { ...run, attemptId: "later" } } }), "needs_attention");
  assert.equal(status({ ...item, evidenceIds: ["E9999"] }), "needs_attention");
  const short = { title: "Export", targets: [target], status: "completed",
    command: "python3 emit.py ... -o dist/data.bin && inspect output" };
  assert.equal(status(short), "completed");
  assert.notEqual(status({ ...short, command: short.command.replace("data.bin", "another.bin") }), "completed");
  assert.notEqual(status({ ...short, cwd: "lib" }), "completed");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
});
test("inconclusive stages cannot refresh progress or close the provider's exact-action history", () => {
  const { inspectCommandOutput } = load("src/lib/runtime/commandObservation.ts");
  const { runtimeV2NovelExecutionObservationSequences } = load("src/lib/runtime/executionObservationProgress.ts");
  const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtime/executionProviderEffectFacts.ts");
  const { completedRuntimeV2ProviderToolCallIdentities } = load("src/store/runtime/providerReadReceipts.ts");
  const { executionRecoveryContext } = load("src/store/runtime/executionRecoveryContext.ts");
  const f = fixture();
  const messages = [];
  function inspect(command, stdout, stderr = "") {
    const args = { command };
    const commandObservation = inspectCommandOutput(args, stdout, stderr);
    const receipt = runShell(f, args, { commandObservation });
    const id = f.state.events.find(e => e.type === "command.scheduled" &&
      e.command.idempotencyKey === receipt.idempotencyKey).command.payload.toolCallId;
    messages.push({ role: "assistant", tool_calls: [{ id, function: { name: "run_command", arguments: JSON.stringify(args) } }] },
      { role: "tool", tool_call_id: id, content: "exitCode: 0" });
    return receipt.sequence;
  }
  const listing = inspect("ls", "lib.txt");
  const more = inspect("grep -l item lib.txt | head", "other.txt");
  const first = inspect("cat lib.txt", "alpha\nbeta");
  const copy = inspect("head lib.txt", "beta\nalpha");
  const empty = inspect("grep missing lib.txt | head", "");
  const bad = inspect("grep missing xyz | tail", "partial", "private-diagnostic");
  f.replay();
  const novel = runtimeV2NovelExecutionObservationSequences(f.state);
  assert.deepEqual([listing, more, first, copy, empty, bad].map(x => novel.has(x)), [true, false, true, false, false, false]);
  const effects = deriveRuntimeV2ProviderEffectFacts(f.state);
  assert.equal(effects.inconclusiveInspectionIds.size, 1);
  assert.equal(completedRuntimeV2ProviderToolCallIdentities(messages, effects).size, 5);
  assert.equal(inspectCommandOutput({ command: "cat a" }, "answer", "warning").kind, "content");
  assert.equal(inspectCommandOutput({ command: "node --test | head" }, "ok", "error"), undefined);
  const request = { run, payload: { recoveryPressure: { stage: "alternative", reason: "non_novel_evidence" } } };
  const context = executionRecoveryContext(f.state, request);
  assert.match(context, /masked_exit/);
  assert.doesNotMatch(context, /private-diagnostic|xyz/);
  assert.equal(executionRecoveryContext(f.state, { ...request, run: { ...run, sessionEpoch: "foreign" } }), "");
});

test("only stalled local auto reasoning gets a proportional private-draft guard and the existing retry", () => {
  const policy = load("src/store/runtime/executionProviderRequestPolicy.ts");
  const pressure = { reason: "non_novel_evidence", stage: "alternative" };
  assert.equal(policy.stalledReasoningCharLimit(pressure, 8192, true), 16384);
  assert.equal(policy.stalledReasoningCharLimit(pressure, 8192, false), null);
  assert.equal(policy.stalledReasoningCharLimit(null, 8192, true), null);
  assert.equal(policy.stalledReasoningCharLimit({ ...pressure, stage: "reconsider" }, 8192, true), null);
  assert.equal(policy.runtimeV2RecoveryRequiresStructuredAction(pressure), false);
  assert.equal(policy.shouldRetryRuntimeV2WithoutReasoning({ finishReason: "length", toolCallCount: 0,
    availableToolCount: 3, reasoningRequest: "auto", providerSupportsReasoningToggle: true,
    reasoningChars: 16384, clientStopReason: "reasoning_char_limit" }), true);
});

test("the native command adapter compares manifest versions and fails closed without a live read capability", async () => {
  let allowed = true;
  let reads = 0;
  let version = hash("a");
  const sandbox = createTsModuleLoader({
    "../../lib/ipc": { readFileWindow: async path => {
      reads++;
      return { path, content: JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }), contentVersion: version };
    } },
    "./executionAuthorizationContext": {
      runtimeV2ToolCapabilityRestriction: () => !allowed, runtimeV2ToolApprovalCapability: () => false,
    },
  });
  const { beginCommandObservation } = sandbox("src/store/runtime/executionCommandEvidence.ts");
  const command = { kind: "execute_validation", payload: { toolName: "run_command", arguments: { command: "npm run typecheck" } } };
  const begin = () => beginCommandObservation({ context: { runWorkspace: "/fixture" } }, command,
    { kind: "direct_execute", targetPaths: ["a.ts", "b.mjs"] });
  const ok = { type: "validation.completed", passed: true };
  const finish = await begin();
  assert.deepEqual((await finish(ok, null)).commandScope.targets, ["a.ts"]);
  version = hash("b");
  assert.equal((await finish(ok, null)).commandScope.reason, "scope_changed");
  allowed = false;
  const before = reads;
  assert.deepEqual((await (await begin())(ok, null)).commandScope.targets, []);
  assert.equal(reads, before);
});
test("the live completion factory distinguishes a skipped optional stage, an empty selector and a dispatch-only result", () => {
  const { toolCompletionFor } = load("src/store/runtime/executionEvidence.ts");
  function pass(command, output) {
    const args = { command };
    return toolCompletionFor({ live: { evidenceCounter: 0 } },
      { kind: "execute_validation", run, idempotencyKey: "check", payload: { toolName: "run_command", arguments: args } },
      "run_command", args, command, output, "succeeded").passed;
  }
  const skipped = { exitCode: 0, stdout: "No projects had any of the scripts build" };
  assert.equal(pass("node --check app.js && pnpm -r --if-present build", skipped), true);
  assert.equal(pass("pnpm --filter site build", skipped), false);
  assert.equal(pass("node --check app.js", { success: true }), false);
  assert.equal(pass("node --check app.js", { exitCode: 0, timedOut: true }), false);
});
test("artifact observations require a fresh authorized file hash on both sides of the dispatch", async () => {
  const f = fixture();
  f.edit("tools/emit.py", hash("b"), hash("a"));
  let version = "deleted";
  let allowed = true;
  const paths = [];
  const sandbox = createTsModuleLoader({
    "../../lib/ipc": { observeWorktreeVersions: async (workspace, files) => {
      paths.push(...files);
      return files.map(file => [file, version]);
    } },
    "./executionAggregate": { aggregateForCurrentTurn: () => f.state },
    "./executionAuthorizationContext": {
      runtimeV2ToolCapabilityRestriction: () => !allowed, runtimeV2ToolApprovalCapability: () => false,
    },
  });
  const { commandArtifactObserver } = sandbox("src/store/runtime/executionEffectEvidence.ts");
  const begin = output => commandArtifactObserver({ context: { runWorkspace: turn.workspaceKey } },
    { kind: "execute_tool", payload: { toolName: "run_command", arguments: { command: "python3 emit.py --output=" + output, cwd: "tools" } } });
  const finish = await begin("result.bin");
  version = hash("a");
  assert.deepEqual(await finish(), { path: "tools/result.bin", previousVersion: "deleted", version });
  assert.equal(await (await begin("result.bin"))(), undefined);
  const denied = await begin("result.bin");
  const reads = paths.length;
  version = hash("b");
  allowed = false;
  assert.equal(await denied(), undefined);
  allowed = true;
  assert.equal(await begin("/outside/result.bin"), undefined);
  assert.equal(paths.length, reads);
});

test("executionRecoveryContext surfaces bounded replayedTargets on reframe/alternative non_novel_evidence", () => {
  const { executionRecoveryContext } = load("src/store/runtime/executionRecoveryContext.ts");
  const f = fixture();
  const cmd1 = {
    kind: "execute_tool", phase: "acting", run, idempotencyKey: "rr-cmd-1",
    payload: { toolName: "read_file", toolCallId: "rr-1", arguments: { path: "packages/video-template/render.mjs" } },
  };
  f.emit("command.scheduled", { command: cmd1 });
  f.emit("tool.completed", {
    idempotencyKey: cmd1.idempotencyKey, status: "succeeded", receiptOrigin: "replayed", evidence: [],
    modelContent: "READ_FILE_RESULT\nSECRET_FILE_BODY",
    presentation: { toolName: "read_file", target: "packages/video-template/render.mjs" },
  });
  const cmd2 = {
    kind: "execute_tool", phase: "acting", run, idempotencyKey: "rr-cmd-2",
    payload: { toolName: "read_file", toolCallId: "rr-2", arguments: { path: "apps/desktop/src-tauri/src/commands/llm.rs" } },
  };
  f.emit("command.scheduled", { command: cmd2 });
  f.emit("tool.completed", {
    idempotencyKey: cmd2.idempotencyKey, status: "succeeded", receiptOrigin: "replayed", evidence: [],
    presentation: { toolName: "read_file", target: "apps/desktop/src-tauri/src/commands/llm.rs" },
  });
  assert.equal(
    executionRecoveryContext(f.state, { run, payload: { recoveryPressure: { stage: "reconsider", reason: "non_novel_evidence" } } }),
    "",
  );
  for (const stage of ["reframe", "alternative"]) {
    const context = executionRecoveryContext(f.state, {
      run, payload: { recoveryPressure: { stage, reason: "non_novel_evidence" } },
    });
    assert.match(context, /"latest":"replayed_read"/);
    assert.match(context, /packages\/video-template\/render\.mjs/);
    assert.match(context, /apps\/desktop\/src-tauri\/src\/commands\/llm\.rs/);
    assert.match(context, /\[editable_source_v1\]/);
    assert.doesNotMatch(context, /SECRET_FILE_BODY/);
  }
});

test("D-1: validationRunnerUnavailable does not revoke an already-passing boundary or bounce validating->acting", () => {
  const f = fixture();
  f.edit("packages/video-template/src/a.ts", hash("1"));
  f.request("run_command", { command: "node --test packages/video-template/test/", cwd: "." });
  const prePassFail = f.next();
  assert.equal(prePassFail.kind, "execute_validation");
  f.validate(prePassFail, false, "exitCode: 1\nnode:internal/modules/cjs/loader:1478\nError: Cannot find module '/sandbox/packages/video-template/test'");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, "no valid pass yet must remain blocked");
  const preCorr = deriveRuntimeV2ValidationCorrectionWindow(f.state);
  assert.equal(preCorr.active, true);
  assert.equal(preCorr.validationCommandUnavailable, true);

  f.request("run_command", { command: "pnpm --filter @podcraft/video-template typecheck", cwd: "." });
  const passCmd = f.next();
  f.validate(passCmd, true, "exitCode: 0");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);

  // A subsequent Node 26 directory-as-module failure must not revoke the valid pass or bounce phase.
  f.request("run_command", { command: "node --test packages/video-template/test", cwd: "." });
  const postPassUnavail = f.next();
  f.validate(postPassUnavail, false, "exitCode: 1\nnode:internal/modules/cjs/loader:1478\nError: Cannot find module '/sandbox/packages/video-template/test'");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow(f.state).active, false);
  assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition(f.state, { isMutationToolName: name => name === "write_file" }), null);

  // A genuine test failure after the pass MUST still revoke readiness.
  f.request("run_command", { command: "pnpm --filter @podcraft/video-template test", cwd: "." });
  const realFail = f.next();
  f.validate(realFail, false, "exitCode: 1\nAssertionError: expected 1 === 2");
  f.replay();
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow(f.state).active, true);
});
