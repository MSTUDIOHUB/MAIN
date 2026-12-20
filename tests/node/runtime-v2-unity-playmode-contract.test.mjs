import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const { runtimeV2DeclaredUnityPlayModeSourceGaps, runtimeV2UnityPlayModeBindingForCommand } = load("src/lib/runtime-v2/unityPlayMode.ts");
const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const ipc = load("src/lib/ipc.ts");
const authorization = load("src/store/runtimeV2/executionAuthorization.ts");
const shell = load("src/lib/toolExecutor.ts");

const workspace = "/tmp/isolated-unity-playmode";
const turn = { workspaceKey: workspace, turnId: "turn-1", sessionKey: "session-1", sessionEpoch: "epoch-1", clientSubmissionId: "input-1" };
const run = { ...turn, runId: "run-1", parentRunId: null, attemptId: "attempt-1" };
const script = "Assets/Game/Restart.cs";
const testSource = "Assets/Tests/RestartAcceptance.cs";
const exactTestCases = ["Game.Tests.RestartAcceptance.Keyboard", "Game.Tests.RestartAcceptance.Mouse"];
const commandText = "unity test . --mode PlayMode --filter Game.Tests.RestartAcceptance";
const hash = (tag) => `sha256-${tag.repeat(64)}`;

function append(state, type, fields) {
  const sequence = state?.nextSequence ?? 0;
  return runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence, eventId: `event-${sequence}`, at: sequence + 1, type, ...fields });
}

function completedTool(state, name, key, args, evidence) {
  const command = { kind: "execute_tool", run, idempotencyKey: key, phase: state.phase,
    payload: { actionFingerprint: key, attempt: 1, toolName: name, arguments: args } };
  state = append(state, "command.scheduled", { run, command });
  return append(state, "tool.completed", { run, idempotencyKey: key, status: "succeeded", evidence });
}

function fixture() {
  let state = append(null, "turn.admitted", { turn, strategy: "execute", objective: "Verify mouse and keyboard both restart the game",
    constraints: [], acceptanceCriteria: ["Both inputs restart the game"], acceptanceEvidenceRequirements: ["interaction"],
    completionRequirement: { kind: "workspace_change" } });
  state = append(state, "run.started", { run, phase: "acting" });
  state = completedTool(state, "record_execution_contract", "contract", {
    summary: "Fix restart", root_causes: ["No restart input"],
    changes: [{ operation: "modify", targets: [script], change: "Wire both inputs", expected_outcome: "Restart works" }],
    validations: [{ kind: "unity_playmode", command: commandText, expected_test_case_names: exactTestCases,
      test_source_paths: [testSource], expected_outcome: "Both production restart paths pass" }],
  }, []);
  state = completedTool(state, "replace_in_file", "fix", { path: script }, [
    { id: "modify", kind: "mutation", target: script, version: hash("b"), previousVersion: hash("a") },
  ]);
  return append(state, "phase.changed", { run, phase: "validating", reason: "mutation committed" });
}

test("direct Execute runs one version-bound native Unity suite and concludes on exact named evidence", async () => {
  let state = fixture();
  assert.deepEqual(runtimeV2DeclaredUnityPlayModeSourceGaps(state), { missing: [testSource], changed: [] });
  assert.match(turnValidationSummary(state, "en").stages.at(-1).reason, /source versions/);
  assert.equal(runtime.decideNextCommands(state)[0].kind, "request_model", "the runtime cannot invent a test's source version");
  state = completedTool(state, "read_file", "test-file", { path: testSource }, [
    { id: "test-source", kind: "source", target: testSource, version: hash("c") },
  ]);
  const command = runtime.decideNextCommands(state)[0];
  assert.equal(command.kind, "execute_validation");
  assert.deepEqual(command.payload.arguments, { command: commandText, cwd: "." });
  assert.deepEqual(command.payload.validationAuthority.expectedTestCaseNames, exactTestCases);
  assert.equal(command.payload.validationAuthority.contractSlot.revision, 1);
  assert.equal(runtimeV2UnityPlayModeBindingForCommand(state, command), undefined, "a proposed check cannot dispatch before its durable reservation");
  state = append(state, "command.scheduled", { run, command });
  assert.deepEqual(runtimeV2UnityPlayModeBindingForCommand(state, command)?.expectedVersions, { [script]: hash("b"), [testSource]: hash("c") });
  const drifted = append(state, "observation.recorded", { run,
    evidence: { id: "new-suite-source", kind: "source", target: testSource, version: hash("d") } });
  assert.equal(runtimeV2UnityPlayModeBindingForCommand(drifted, command), undefined, "an observed source edit invalidates the previous command's version binding");
  assert.equal(runtimeV2UnityPlayModeBindingForCommand(state, { ...command, payload: { ...command.payload,
    arguments: { ...command.payload.arguments, command: `${commandText}Other` } } }), undefined);

  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const originalUnity = ipc.runUnityEditorOperation;
  const originalShell = shell.executeTool;
  const permission = { command: commandText, scope: "once" };
  let invocations = 0;
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, shellPermissionApproval: permission });
  shell.executeTool = async () => { assert.fail("the admitted suite must not go through unspecialized shell"); };
  let unavailable;
  ipc.runUnityEditorOperation = async (operation, args) => {
    invocations++;
    assert.equal(operation, "unity_test_project");
    assert.equal(args.workspace, workspace);
    assert.equal(args.approvedCommand, commandText);
    assert.deepEqual(args.permissionApproval, permission);
    assert.deepEqual(args.expectation.testSourcePaths, [testSource]);
    assert.deepEqual(args.expectation.testCaseNames, exactTestCases);
    assert.deepEqual(args.expectedVersions, { [script]: hash("b"), [testSource]: hash("c") });
    if (unavailable) throw new Error(`${unavailable}: fixture`);
    return { success: true, exitCode: 0, unityTestReports: [{ status: "verified", passed: 2, testCaseNames: [...exactTestCases].reverse() }] };
  };
  try {
    const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
    const ports = () => ({ context: { turnId: turn.turnId, runWorkspace: workspace, runSessionKey: turn.sessionKey, phaseLanguage: "en", runtimeRunIntent: "execute" },
      live: createRuntimeV2LiveExecutionState(), get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
      now: Date.now, nextId: scope => scope, logStoreEvent() {} });
    const execute = () => createRuntimeV2ToolPort(ports()).execute({ command, signal: new AbortController().signal });
    for (const [reason, expected] of [
      ["UNITY_PROJECT_LOCKED", "unity_playmode_project_locked"],
      ["UNITY_PLAYMODE_CASES_UNAVAILABLE", "unity_playmode_cases_unavailable"],
      ["UNITY_PLAYMODE_GRAPHICS_UNAVAILABLE", "unity_playmode_graphics_unavailable"],
      ["UNITY_PLAYMODE_TIMEOUT", "unity_playmode_timeout"],
      ["UNITY_EDITOR_NOT_READY", "unity_playmode_editor_unavailable"],
    ]) {
      unavailable = reason;
      const receipt = await execute();
      assert.equal(receipt.type, "validation.completed");
      assert.equal(receipt.passed, false);
      assert.equal(receipt.failureKind, "not_executed");
      assert.equal(receipt.failureReasonCode, expected);
      const failed = append(state, receipt.type, receipt);
      const play = turnValidationSummary(failed, "en").stages.at(-1);
      const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(failed);
      assert.equal(facts.playModeIssue, expected);
      assert.equal(play.status, "not_run");
      const answer = runtime.renderRuntimeV2AcceptanceSection(facts, "en");
      assert.ok(play.reason && answer.includes(play.reason));
      assert.ok(play.manual && answer.includes(play.manual));
      assert.doesNotMatch(answer, /fixture|was closed/);
    }
    unavailable = undefined;
    const receipt = await execute();
    assert.equal(receipt.type, "validation.completed");
    assert.equal(receipt.passed, true);
    assert.equal(invocations, 6);
    state = append(state, receipt.type, receipt);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
    assert.equal(turnValidationSummary(state, "zh").stages.at(-1).status, "passed");
    assert.match(runtime.renderRuntimeV2AcceptanceSection(runtime.deriveRuntimeV2TerminalAcceptanceFacts(state), "en"), /Play Mode passed/);
    const changed = append(state, "observation.recorded", { run,
      evidence: { id: "stale-suite", kind: "source", target: testSource, version: hash("d") } });
    assert.notEqual(turnValidationSummary(changed, "zh").stages.at(-1).status, "passed");
    assert.equal(runtime.decideNextCommands(state)[0].payload.mode, "conclude");
  } finally {
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
    ipc.runUnityEditorOperation = originalUnity;
    shell.executeTool = originalShell;
  }
});

test("batch PlayMode evidence requires every exact case once", () => {
  const { verifiedProjectEditorPlayModeResult } = load("src/lib/unityValidation.ts");
  const verify = names => verifiedProjectEditorPlayModeResult("Game.Tests.RestartAcceptance", {
    success: true, exitCode: 0, unityTestReports: [{ status: "verified", passed: 2, testCaseNames: names }],
  }, 2, exactTestCases);
  assert.equal(verify(exactTestCases), true);
  assert.equal(verify(undefined), false);
  assert.equal(verify([exactTestCases[0], exactTestCases[0]]), false);
  assert.equal(verify([exactTestCases[0], "Game.Tests.Other.Case"]), false);
});
