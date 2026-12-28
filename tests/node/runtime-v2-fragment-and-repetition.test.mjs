import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const outcome = load("src/store/runtimeV2/executionOutcome.ts");
const compiler = load("src/lib/runtime-v2/unityCompilation.ts");
const controllerRecovery = load("src/lib/runtime-v2/controllerRecovery.ts");
const providerErrors = load("src/store/runtimeV2/executionProviderErrorClassification.ts");
const contractRules = load("src/store/runtimeV2/executionContract.ts");
const validationCommands = load("src/store/runtimeV2/executionValidationCommand.ts");
const ipc = load("src/lib/ipc.ts");
const assertionsPort = load("src/store/runtimeV2/executionFileAssertions.ts");
const gates = load("src/store/runtimeV2/executionToolGateReceipt.ts");
const shellBatch = load("src/store/runtimeV2/executionSequentialShellBatch.ts");
const contractCoverage = load("src/lib/runtime-v2/executionContractCoverage.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { runtimeV2ProviderToolCallIdentity } = load("src/store/runtimeV2/providerToolSurface.ts");

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submit" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", attemptId: "attempt", parentRunId: null };
const target = "Assets/Pool.cs";
const validator = "npm test";
const version = (digit) => `sha256-${digit.repeat(64)}`;

function fixture(requirements, completionRequirement = { kind: "workspace_change" }) {
  let state = null;
  function append(type, fields = {}) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence,
      at: 1_000 + sequence, eventId: `event-${sequence}`, run, ...fields,
    });
  }
  append("turn.admitted", {
    turn, strategy: "execute", objective: "Repair the source", constraints: [],
    completionRequirement,
    acceptanceCriteria: ["Repair is verified"], acceptanceCriterionIds: ["verified"],
    ...(requirements ? { acceptanceEvidenceRequirements: requirements } : {}),
  });
  append("run.started", { phase: "acting" });
  const schedule = (options) => {
    const [command] = runtime.decideNextCommands(state, options);
    assert.ok(command);
    append("command.scheduled", { command });
    return command;
  };
  const respond = (result) => {
    const command = schedule();
    assert.equal(command.kind, "request_model");
    append("provider.responded", {
      idempotencyKey: command.idempotencyKey, result: { toolCalls: [], diagnostics: [], ...result },
    });
    return command;
  };
  function submitTool(name, args) {
    respond({ toolCalls: [{ id: `call-${state.nextSequence}`, name, arguments: args }] });
    return schedule();
  }
  function declareContract(validations = [{ kind: "finite_command", command: validator, expected_outcome: "Tests pass" }]) {
    append("observation.recorded", { evidence: { id: "source", kind: "source", target, version: version("0") } });
    const command = submitTool("record_execution_contract", {
      summary: "Create a repair", root_causes: ["A repair is absent"],
      changes: [{ operation: "modify", targets: [target], change: "Implement a repair", expected_outcome: "Repair works" }],
      validations,
    });
    append("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [] });
  }
  function commitEdit(digit, prior) {
    const command = submitTool("replace_in_file", { path: target });
    append("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: `edit-${digit}`, kind: "mutation", target, version: version(digit), previousVersion: version(prior ?? "0") }],
    });
  }
  function observeFragment() {
    const command = schedule({ checkUnityCompilation: true });
    assert.equal(command.payload.toolName, "unity_compile_project");
    append("tool.completed", { idempotencyKey: command.idempotencyKey, status: "blocked", evidence: [],
      modelContent: JSON.stringify({ status: "project_fragment", kind: "csharp", projectRoot: "." }),
    });
  }
  const terminal = () => outcome.runtimeV2ExecuteTerminalDecision({ aggregate: state, signal: new AbortController().signal, language: "en" });
  function changePhase(expected) {
    const phase = runtime.decideRuntimeV2ExecutePhaseTransition(state, { isMutationToolName: (name) => name === "write_file" || name === "replace_in_file" });
    assert.equal(phase?.to, expected);
    append("phase.changed", { phase: phase.to, reason: phase.reason });
  }
  function finishValidation(command, passed, authorityOverrides) {
    assert.equal(command.kind, "execute_validation");
    assert.equal(command.payload.arguments.command, validator);
    const authority = { ...command.payload.validationAuthority, ...authorityOverrides };
    append("validation.completed", {
      idempotencyKey: command.idempotencyKey, passed, authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
      ...(passed ? {} : { failureKind: "assertion_failed" }),
      evidence: [{ id: `check-${state.nextSequence}`, kind: "validation", target: validator, version: passed ? "passed" : "failed" }],
      presentation: { toolName: "run_command", target: validator },
    });
  }
  function stall() {
    return outcome.isPostAlternativeRepetitionStall(state, runtime.deriveRuntimeV2ProviderRecoveryPressure(state));
  }
  const ports = {
    context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: run.sessionKey, phaseLanguage: "en" },
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt }) } }),
    live: createRuntimeV2LiveExecutionState(), now: () => 100, logStoreEvent() {},
  };
  return { append, schedule, respond, submitTool, declareContract, commitEdit, observeFragment, terminal, changePhase, finishValidation, stall, ports,
    get state() { return state; },
  };
}

test("contract preflight identifies a native pre-launch rejection and offers static file assertions", async () => {
  const original = ipc.shellPermissionPreflight;
  const calls = [];
  ipc.shellPermissionPreflight = async (...args) => {
    calls.push(args);
    throw new Error("TRUSTED_EXECUTION_REJECTED: File name too long");
  };
  try {
    const statement = "python3 -c \"files=['Assets/Pool.cs']; assert files\"";
    const result = await validationCommands.preflightRuntimeV2ContractValidators([
      { kind: "assertion", fileAssertions: [{ path: target, operator: "exists" }] },
      { kind: "finite_command", command: statement, cwd: "Tools" },
    ], turn.workspaceKey, new AbortController().signal);
    assert.deepEqual(calls, [[statement, turn.workspaceKey, { cwd: "Tools" }]]);
    assert.match(result, /Validation 2 was rejected.*No validator started.*file_assertions/);
    assert.doesNotMatch(result, /File name too long/);
    ipc.shellPermissionPreflight = async () => { throw new Error("WORKING_DIRECTORY_REJECTED: workspace path is missing: /fixture/Tools"); };
    const futureCheck = [{ kind: "finite_command", command: "npm test", cwd: "Tools" }];
    assert.match(await validationCommands.preflightRuntimeV2ContractValidators(futureCheck, turn.workspaceKey, new AbortController().signal), /rejected by native/);
    assert.equal(await validationCommands.preflightRuntimeV2ContractValidators(futureCheck, turn.workspaceKey, new AbortController().signal, ["Tools/package.json"]), undefined);
  } finally {
    ipc.shellPermissionPreflight = original;
  }
});

test("structured workspace file assertions schedule without shell and only prove static criteria", async () => {
  const original = ipc.assertWorkspaceFiles;
  const assertions = [{ path: target, operator: "contains", text: "\n  exact text" }];
  const check = { kind: "assertion", file_assertions: assertions, expected_outcome: "Pool code is present" };
  ipc.assertWorkspaceFiles = async (workspace, checks) => {
    assert.equal(workspace, turn.workspaceKey);
    assert.deepEqual(checks, assertions);
    return [{ path: target, operator: "contains", status: "passed", version: version("a") }];
  };
  try {
    for (const requirement of ["static", "behavioral", "interaction"]) {
      const f = fixture([requirement]);
      f.declareContract([check]);
      f.commitEdit("a");
      f.changePhase("validating");
      const command = f.schedule();
      assert.equal(command.payload.toolName, "assert_workspace_files");
      const result = await assertionsPort.executeRuntimeV2FileAssertions(f.ports, command, new AbortController().signal);
      assert.equal(result.passed, true);
      assert.equal(result.evidence[0].kind, "validation");
      const { type, ...fields } = result;
      f.append(type, fields);
      assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), requirement === "static");
    }
    const admitted = fixture(["behavioral"]);
    admitted.append("observation.recorded", { evidence: { id: "source", kind: "source", target, version: version("0") } });
    const args = { summary: "Repair", root_causes: ["Broken pool"],
      changes: [{ operation: "modify", change: "Repair pool", targets: [target], expected_outcome: "Pool works" }], validations: [check] };
    assert.match(contractRules.validateRuntimeV2ExecutionContractSubmission({ aggregate: admitted.state, args }).reason, /behavioral acceptance floor/);
    assert.match(contractRules.validateRuntimeV2ExecutionContractSubmission({ aggregate: admitted.state, args: {
      ...args, behavioral_validation: check,
    } }).reason, /File assertions cannot prove behavior/);
  } finally {
    ipc.assertWorkspaceFiles = original;
  }
});

test("an exact passing validation reused by a shell batch keeps its independent successor eligible", () => {
  const f = fixture();
  f.declareContract();
  f.commitEdit("a");
  f.changePhase("validating");
  f.finishValidation(f.schedule(), true);
  const prior = f.state.events.findLast(event => event.type === "validation.completed");
  assert.equal(contractCoverage.reusableRuntimeV2ContractValidation(f.state, "run_command", { command: validator, cwd: "Tests" }), undefined);
  const model = { kind: "request_model", phase: "validating", run, idempotencyKey: "repeat-checks", payload: { mode: "validate" } };
  f.append("command.scheduled", { command: model });
  f.append("provider.responded", { idempotencyKey: model.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [
    { id: "repeat", name: "run_command", arguments: { command: validator } },
    { id: "next", name: "run_command", arguments: { command: "npm run lint" } },
  ] } });
  const repeat = f.schedule();
  const receipt = gates.runtimeV2ToolPreExecutionReceipt({ ports: f.ports, command: repeat, toolName: "run_command", args: repeat.payload.arguments, target: validator });
  assert.equal(receipt.failureKind, "not_executed");
  assert.equal(receipt.reusedValidationEventId, prior.eventId);
  assert.deepEqual(receipt.evidence, []);
  const { type, ...fields } = receipt;
  f.append(type, fields);
  const next = f.schedule();
  assert.equal(next.payload.toolCallId, "next");
  assert.equal(shellBatch.runtimeV2SequentialShellBatchInterruption(f.state, next), null);
});

test("a Unity fragment observed before the phase change permits the finite check and its correction", () => {
  const f = fixture();
  f.declareContract();
  f.commitEdit("a");
  f.observeFragment();
  assert.equal(f.state.phase, "acting", "the production loop probes Unity before considering the next phase");
  assert.equal(f.terminal(), null, "the missing Editor cannot skip an unexecuted finite validator");
  f.changePhase("validating");
  assert.equal(f.terminal(), null);
  f.finishValidation(f.schedule(), false);
  assert.equal(f.terminal(), null, "a failing assertion has a real correction path");
  f.changePhase("acting");
  f.commitEdit("b", "a");
  assert.equal(f.terminal(), null);
  f.changePhase("validating");
  f.finishValidation(f.schedule(), true);
  assert.equal(f.terminal()?.resultKind, "partial");
  assert.match(f.terminal()?.resultReason, /compilation evidence/);
  const final = runtime.buildRuntimeV2FinalProjection(f.state, "final", "partial", "compilation evidence unavailable", undefined, "en");
  assert.match(final.markdown, /Delivered files \(1\).*Assets\/Pool.cs/);
  assert.match(final.markdown, /`npm test` · Passed · Expected Tests pass/);
  assert.match(final.markdown, /Compilation did not run/);
  assert.notEqual(runtime.decideNextCommands(f.state)[0]?.payload.mode, "conclude");
});

test("the scoped structure observation appears before compile scheduling and expires if ProjectVersion is observed", () => {
  const f = fixture();
  const path = "ProjectSettings/ProjectVersion.txt";
  f.append("observation.recorded", { unityProjectFragment: true, evidence: { id: "layout", kind: "tool", target: path, version: null } });
  assert.equal(compiler.hasRuntimeV2UnityProjectFragment(f.state), true);
  assert.equal(compiler.deriveUnityCompilation(f.state), null);
  f.append("observation.recorded", { evidence: { id: "descriptor", kind: "source", target: path, version: version("b") } });
  assert.equal(compiler.hasRuntimeV2UnityProjectFragment(f.state), false);
});

test("creating ProjectVersion during Execute invalidates a prior fragment receipt and schedules fresh compilation", () => {
  const f = fixture();
  f.commitEdit("a");
  f.observeFragment();
  assert.equal(compiler.hasRuntimeV2UnityProjectFragment(f.state), true);
  const unrelated = "other/ProjectSettings/ProjectVersion.txt";
  const other = f.submitTool("write_file", { path: unrelated, content: "m_EditorVersion: 6000.6.5f1" });
  f.append("tool.completed", { idempotencyKey: other.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "other-descriptor", kind: "mutation", target: unrelated, version: version("b"), previousVersion: "deleted" }] });
  assert.equal(compiler.hasRuntimeV2UnityProjectFragment(f.state), true);
  const path = "ProjectSettings/ProjectVersion.txt";
  const descriptor = f.submitTool("write_file", { path, content: "m_EditorVersion: 6000.6.5f1" });
  f.append("tool.completed", { idempotencyKey: descriptor.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "descriptor-write", kind: "mutation", target: path, version: version("b"), previousVersion: "deleted" }] });
  const boundary = f.state.events.at(-1).sequence;
  assert.equal(compiler.hasRuntimeV2UnityProjectFragment(f.state), false);
  assert.equal(compiler.deriveUnityCompilation(f.state).sequence, boundary);
  assert.equal(compiler.deriveUnityCompilation(f.state).receipt, undefined);
  const check = f.schedule({ checkUnityCompilation: true });
  assert.equal(check.payload.toolName, "unity_compile_project");
  assert.equal(check.payload.mutationSequence, boundary);
  assert.deepEqual(compiler.deriveUnityCompilation(f.state).expectedVersions, { [target]: version("a") });
});

test("a fragment with only the exact root Editor check unavailable settles without fabricating a check", () => {
  const f = fixture();
  f.declareContract([{ kind: "unity_playmode", command: "unity test . --mode PlayMode --filter PoolTests",
    expected_test_case_names: ["PoolTests.Check"], test_source_paths: ["Assets/Tests.cs"], expected_outcome: "PlayMode passes" }]);
  f.commitEdit("a");
  f.observeFragment();
  assert.equal(f.terminal(), null);
  f.changePhase("validating");
  assert.equal(f.terminal()?.resultKind, "partial");
  assert.equal(f.state.events.some((e) => e.type === "validation.completed"), false);
  const final = runtime.buildRuntimeV2FinalProjection(f.state, "final", "partial", "missing editor", undefined, "en");
  assert.match(final.markdown, /PlayMode passes · Not run/);
});

test("an ordinary Execute fragment retains its existing natural completion after a finite check", () => {
  const f = fixture();
  f.commitEdit("a");
  f.observeFragment();
  assert.equal(compiler.unresolvedUnityEditorCheck(f.state), null, "the fragment is reported without making an undeclared Editor check mandatory");
  f.changePhase("validating");
  f.finishValidation(f.submitTool("run_command", { command: validator }), true);
  f.respond({ visibleText: "Repair was saved and verified by the test." });
  assert.equal(f.terminal()?.resultKind, "success");
});

test("the first cancellation projection explains why a ready contract validator did not run", () => {
  const f = fixture();
  f.declareContract();
  f.commitEdit("a");
  f.observeFragment();
  f.changePhase("validating");
  f.append("run.aborted", { reason: "user_cancelled" });
  const projection = runtime.buildRuntimeV2FinalProjection(f.state, "final", "canceled", "user_cancelled", undefined, "en");
  assert.match(projection.markdown, /0\/1 required completed; reason: canceled by user before validation ran/);
  assert.match(turnValidationSummary(f.state, "zh").label, /必需检查未执行/);
  assert.equal(f.state.terminalOutcome, null, "the markdown is built before run.completed");
});

test("a stale validation authority digest cannot improve the terminal contract coverage ratio", () => {
  const f = fixture();
  f.declareContract();
  f.commitEdit("a");
  f.observeFragment();
  f.changePhase("validating");
  f.finishValidation(f.schedule(), true, { digest: "stale-authority" });
  assert.deepEqual(runtime.runtimeV2DirectExecuteContractCoverage(f.state).missingValidationIndexes, [0]);
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state);
  assert.equal(facts.automatedValidations.requiredCount, 1);
  assert.equal(facts.automatedValidations.passedRequiredCount, 0);
  assert.equal(facts.automatedValidations.missingRequiredCount, 1);
  assert.match(turnValidationSummary(f.state, "zh").label, /待验证（必需检查已通过 0\/1）/);
  assert.equal(facts.allDeliveredAndVerified, false);
});

test("a skipped contract check leaves the next decision open", () => {
  const f = fixture();
  f.declareContract();
  f.commitEdit("a");
  f.changePhase("validating");
  const command = f.schedule();
  f.append("validation.completed", {
    idempotencyKey: command.idempotencyKey, authority: command.payload.validationAuthority,
    passed: false, evidence: [], failureKind: "not_executed", failureReasonCode: "provider_batch_predecessor_failed",
  });
  assert.equal(f.terminal(), null, "an unexecuted validator does not prove that validation is impossible");
  assert.equal(turnValidationSummary(f.state, "zh").compact, "待验证");
  assert.match(turnValidationSummary(f.state, "en").label, /Required checks not run/);
  assert.equal(runtime.decideNextCommands(f.state)[0].kind, "request_model", "do not replay a skipped command automatically");
  f.finishValidation(f.submitTool("run_command", { command: validator }), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
});

test("a report after a failing browser check cannot end an actionable repair", () => {
  const f = fixture(["interaction"]);
  const check = { kind: "browser", url: "http://127.0.0.1:4173", actions: "click: #open",
    checks: "text: Ready", expected_outcome: "Open the panel" };
  f.declareContract([check]);
  f.commitEdit("a");
  f.changePhase("validating");
  const verify = (passed) => {
    const command = f.schedule();
    assert.equal(command.payload.toolName, "browser_evaluate");
    const authority = command.payload.validationAuthority;
    f.append("validation.completed", {
      idempotencyKey: command.idempotencyKey, passed, authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(f.state, authority.targetPaths),
      ...(!passed && { failureKind: "assertion_failed" }),
      evidence: [{ id: "browser-" + f.state.nextSequence, kind: "validation", target: check.url, version: String(passed) }],
      presentation: { toolName: "browser_evaluate", target: check.url },
    });
  };
  let previous = "a";
  for (const next of ["b", "c", "d", "e"]) {
    verify(false);
    f.changePhase("acting");
    f.respond({ visibleText: "The button is still broken." });
    assert.equal(f.terminal(), null, "a report about the failure is not a terminal condition");
    f.commitEdit(next, previous);
    f.changePhase("validating");
    assert.equal(runtime.deriveRuntimeV2ProviderRecoveryPressure(f.state), null);
    previous = next;
  }
  verify(true);
  f.respond({ visibleText: "The panel now opens." });
  assert.equal(f.terminal()?.resultKind, "success");
});

function rejectedReceipt(identity, reasonCode = "already_rejected", name = "replace_in_file", priorFeedbackObserved = true) {
  return { call: { id: `rejected-${identity}`, name, arguments: { path: target } }, actionIdentity: identity,
    status: "rejected", reasonCode, feedback: "ACTION_NOT_EXECUTED", priorFeedbackObserved };
}

function reject(fixture, ...actionReceipts) {
  return fixture.respond({ actionReceipts, diagnostics: [{ code: "repeated_action_rejected", message: "No effects executed", retryable: true }] });
}

test("Unity activity reports only the check route that supplied a result", () => {
  const describe = compiler.unityEditorCheckSourceSummary;
  assert.equal(describe({ status: "passed", editor: "connected" }, "zh"), undefined,
    "old receipts cannot be used to infer which connector ran");
  assert.equal(describe({ status: "passed", source: "unity_cli" }, "zh"), "Unity CLI 已验证");
  assert.equal(describe({ status: "failed", source: "unity_cli" }, "zh"), "Unity CLI 检查未通过");
  assert.equal(describe({ status: "passed", source: "unity_editor_batch" }, "zh"), "Unity 批处理 已验证");
  assert.equal(describe({ status: "unavailable", source: "unity_mcp" }, "zh"), "Unity MCP 已调用");
});

test("a denied Plan mutation stays blocked without ending recovery after new evidence", () => {
  const f = fixture();
  const args = { path: target };
  const identity = runtimeV2ProviderToolCallIdentity({ name: "replace_in_file", arguments: args });
  const denied = f.submitTool("replace_in_file", args);
  f.append("tool.completed", {
    idempotencyKey: denied.idempotencyKey, status: "blocked", evidence: [],
    failureKind: "not_authorized", failureReasonCode: "approved_plan_mutation_scope",
    presentation: { toolName: "replace_in_file", target },
  });
  const repeatedBlock = () => outcome.runtimeV2ExecutionRecoveryBlocker({
    aggregate: { ...f.state, workPlan: { status: "approved" } },
    pressure: runtime.deriveRuntimeV2ProviderRecoveryPressure(f.state), lease: null, now: 0, language: "en",
  });
  reject(f, rejectedReceipt(identity, "already_rejected", "replace_in_file", false));
  reject(f, rejectedReceipt(identity));
  const read = f.submitTool("read_file", { path: "src/other.js" });
  f.append("tool.completed", {
    idempotencyKey: read.idempotencyKey, status: "succeeded",
    evidence: [{ id: "other", kind: "source", target: "src/other.js", version: "v1" }],
  });
  reject(f, rejectedReceipt(identity));
  assert.equal(repeatedBlock(), undefined, "a prior denial cannot close the new recovery window");
  for (let i = 0; i < 3; i++) reject(f, rejectedReceipt(identity));
  assert.equal(repeatedBlock()?.blocker.reasonCode, "recovery_stalled");
  f.commitEdit("a");
  reject(f, rejectedReceipt(identity));
  assert.equal(repeatedBlock(), undefined, "a prior denial cannot pause a new mutation boundary");
});

test("only an identical rejected action that repeats an actual alternative request can pause early", () => {
  const f = fixture();
  for (let i = 0; i < 6; i += 1) reject(f, rejectedReceipt(`different-${i}`));
  assert.equal(f.stall(), false);
  const issue = rejectedReceipt("closed-action");
  reject(f, issue);
  assert.equal(f.stall(), false, "different preceding action cannot confirm a cycle");
  const executedAlternative = reject(f, issue);
  assert.equal(executedAlternative.payload.recoveryPressure?.stage, "alternative");
  assert.equal(f.stall(), true);
});

test("repeating a closed tool surface or invalid arguments after observing the rejection pauses even with deferred siblings", () => {
  for (const reason of ["tool_surface_rejected", "tool_arguments_rejected"]) {
    const f = fixture();
    const blocked = rejectedReceipt("missing", reason, "unavailable_tool");
    const sibling = { ...rejectedReceipt("other", "provider_batch_predecessor_failed", "load_skill", false),
      status: "not_executed" };
    for (let i = 0; i < 6; i++) reject(f, { ...blocked, priorFeedbackObserved: false }, sibling);
    assert.equal(f.stall(), false);
    reject(f, blocked, sibling);
    assert.equal(f.stall(), true);
    reject(f, { ...blocked, actionIdentity: "new-target" }, sibling);
    assert.equal(f.stall(), false);
  }
});

test("source visibility, mixed rejections and unobserved corrective feedback cannot pause early", () => {
  const visible = rejectedReceipt("same-reread", "source_already_visible", "read_file");
  const legacyVisible = rejectedReceipt("legacy-reread", "already_rejected", "read_file");
  const issue = rejectedReceipt("same-edit");
  for (const batch of [[visible], [legacyVisible], [issue, visible], [rejectedReceipt("unknown", "already_rejected", "replace_in_file", false)]]) {
    const f = fixture();
    for (let i = 0; i < 7; i += 1) reject(f, ...batch);
    assert.equal(f.stall(), false);
  }
});

for (const [code, reason] of [
  ["STREAM_VISIBLE_TEXT_REPETITION", "provider_visible_stream_repetition"],
  ["STREAM_TOOL_CALL_REPETITION", "provider_tool_stream_repetition"],
]) test(code + " pauses only on consecutive durable observations, never unrelated failures or stale prompt markers", async () => {
  const f = fixture();
  const live = { messages: [] };
  const settle = (failureReasonCode) => {
    const command = f.schedule();
    f.append("command.completed", { idempotencyKey: command.idempotencyKey, status: "failed", failureReasonCode });
  };
  const command = f.schedule();
  const repetition = Object.assign(new Error("Repeated response"), { code });
  const error = providerErrors.classifyAndRecordRuntimeV2ProviderAttemptError({
    error: repetition, textEnvelope: false, attemptVariant: "native_auto", command, live, logStoreEvent() {},
  }).lastError;
  let durableCode;
  await controllerRecovery.applyRuntimeV2CommandFailure({
    command, error, state: () => f.state,
    settle: async (status, failureReasonCode) => {
      durableCode = failureReasonCode;
      f.append("command.completed", { idempotencyKey: command.idempotencyKey, status, failureReasonCode });
    },
    commit: async () => {}, signal: async () => {}, publish: async () => {},
  });
  assert.equal(durableCode, reason);
  assert.ok(JSON.stringify(live.messages).includes(reason.slice("provider_".length)));
  const unrelated = new Error("Upstream rejected the request mentioning " + code);
  assert.equal(providerErrors.classifyAndRecordRuntimeV2ProviderAttemptError({
    error: unrelated, textEnvelope: false, attemptVariant: "native_auto", command, live, logStoreEvent() {},
  }).lastError, unrelated, "provider prose cannot become a durable stream repetition fact");
  for (let i = 0; i < 5; i += 1) settle("provider_request_transient");
  assert.equal(f.stall(), false);
  settle(durableCode);
  assert.equal(f.stall(), false);
  settle(durableCode);
  assert.equal(f.stall(), true);
});

test("recovery stall blocker explains repeated rejected actions without blaming permissions or resources", () => {
  const f = fixture();
  const blocker = outcome.runtimeV2ExecutionRecoveryBlocker({
    aggregate: f.state,
    pressure: { reason: "repeated_action_rejected", occurrence: 4, stage: "alternative" },
    lease: { startedAt: 0, reason: "repeated_action_rejected", latestOccurrence: 4 },
    now: 10 * 60_000,
    language: "zh",
  });
  assert.equal(blocker?.blocker.reasonCode, "recovery_stalled");
  assert.match(blocker?.blocker.message, /重复提交/);
  assert.doesNotMatch(blocker?.blocker.message, /权限|资源/);
});

test("only consecutive identical held replies change the next decision and a failed alternative can stop early", () => {
  const f = fixture();
  const draft = { visibleText: "I checked the material and will now save the file.", withheldReason: "awaiting_execution_evidence" };
  const pressure = () => runtime.deriveRuntimeV2ProviderRecoveryPressure(f.state);
  f.respond(draft);
  assert.equal(pressure().repeatedWithheldReply, undefined);
  f.respond(draft);
  assert.equal(pressure().repeatedWithheldReply, true);
  assert.equal(f.stall(), false, "give the provider a chance to act");
  f.respond(draft);
  assert.equal(f.stall(), false, "an alternative must actually be sent");
  const last = f.respond(draft);
  assert.equal(last.payload.recoveryPressure.stage, "alternative");
  assert.equal(f.stall(), true);
  f.respond({ ...draft, visibleText: "Which output format should I use?" });
  assert.equal(pressure().repeatedWithheldReply, undefined);
  assert.equal(f.stall(), false);
  f.respond(draft);
  f.append("observation.recorded", { evidence: { id: "extra", kind: "source", target, version: version("1") } });
  f.respond(draft);
  assert.equal(pressure().repeatedWithheldReply, undefined);
  assert.equal(f.stall(), false);
});

test("repeated prose cannot replace an unconfirmed MAIN operation after alternative recovery", () => {
  const f = fixture(undefined, { kind: "requested_operation", channel: "external",
    mainOperations: [{ operation: "new_session", excerpt: "Open another conversation" }] });
  for (let i = 0; i < 3; i++) f.respond({ visibleText: "The session is open." });
  assert.equal(f.stall(), false);
  const alternative = f.respond({ visibleText: "The session is open." });
  assert.equal(alternative.payload.recoveryPressure.stage, "alternative");
  assert.equal(f.stall(), true);
  f.respond({ visibleText: "I need the destination workspace." });
  assert.equal(f.stall(), false);
});
