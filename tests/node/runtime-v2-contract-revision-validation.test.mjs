import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const rt = load("src/lib/runtime-v2/index.ts");
const {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  deriveRuntimeV2ExecutionContract,
  parseRuntimeV2ExecutionContractArguments,
  runtimeV2ExecutionContractSlots,
  serializeRuntimeV2ExecutionContractReceipt,
} = load("src/lib/runtime-v2/executionContract.ts");
const { nextDirectContractValidation } = load("src/lib/runtime-v2/executionContractScheduling.ts");
const { runtimeV2PhaseTransitionMessage } = load("src/store/runtimeV2/executionOutcome.ts");
const { isWorkspaceMutationToolName } = load("src/lib/toolCapabilities.ts");

const turn = {
  workspaceKey: "/repo",
  sessionKey: "session-rev",
  sessionEpoch: "epoch-rev",
  turnId: "turn-rev",
  clientSubmissionId: "sub-rev",
};
const run = {
  ...turn,
  runId: "run-rev",
  attemptId: "attempt-rev",
  parentRunId: null,
};

function createLedger() {
  let state = null;
  let seq = 0;
  const apply = (draft) => {
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: seq,
      eventId: `ev-${seq}`,
      at: 1_000 + seq,
      ...draft,
    });
    seq += 1;
    return state;
  };
  const scheduleTool = (id, toolName, args, phase = state.phase, extraPayload = {}) => {
    const command = {
      idempotencyKey: id,
      run,
      kind: "execute_tool",
      phase,
      payload: { toolCallId: id, toolName, arguments: args, ...extraPayload },
    };
    apply({ type: "command.scheduled", run, command });
    return command;
  };
  const scheduleValidation = (id, toolName, args, extraPayload = {}) => {
    const command = {
      idempotencyKey: id,
      run,
      kind: "execute_validation",
      phase: state.phase,
      payload: { toolCallId: id, toolName, arguments: args, ...extraPayload },
    };
    apply({ type: "command.scheduled", run, command });
    return command;
  };
  return {
    get state() { return state; },
    apply,
    scheduleTool,
    scheduleValidation,
  };
}

function recordContract(ledger, id, args, sourceEvidenceIds) {
  const fullArgs = {
    summary: args.summary ?? "Update contract",
    root_causes: args.root_causes ?? ["Need change"],
    ...(args.revision_reason ? { revision_reason: args.revision_reason } : {}),
    changes: args.changes.map((c) => ({
      change: c.change ?? c.reason ?? "Update target",
      expected_outcome: c.expected_outcome ?? "Updated",
      ...c,
    })),
    validations: args.validations.map((v) => ({
      expected_outcome: v.expected_outcome ?? "Pass",
      ...v,
    })),
  };
  const contract = parseRuntimeV2ExecutionContractArguments(fullArgs);
  assert.ok(contract.changes.length > 0, JSON.stringify(contract));
  const receipt = serializeRuntimeV2ExecutionContractReceipt({
    contract,
    revision: args.revision ?? 1,
    sourceEvidenceIds,
  });
  const cmd = ledger.scheduleTool(id, RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, fullArgs);
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [],
    modelContent: receipt,
    presentation: { toolName: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, target: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME },
  });
}

test("contract revision clearing pendingTargets enters validating immediately and schedules required validations without bouncing after failure", () => {
  const ledger = createLedger();
  const h1 = `sha256-${"1".repeat(64)}`;
  const h2 = `sha256-${"2".repeat(64)}`;

  ledger.apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Update module and verify typecheck and tests",
    constraints: [],
    acceptanceCriteria: ["Module updated and checks pass"],
  });
  ledger.apply({ type: "run.started", run, phase: "observing" });

  const readCmd = ledger.scheduleTool("read-a", "read_file", { path: "src/app.ts" }, "observing");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-read-a", kind: "source", target: "src/app.ts", version: h1 }],
    presentation: { toolName: "read_file", target: "src/app.ts" },
  });

  // Record contract rev 1 with src/app.ts + package.json pending
  recordContract(ledger, "contract-1", {
    changes: [{ operation: "modify", targets: ["src/app.ts", "package.json"], reason: "feature" }],
    validations: [
      { kind: "finite_command", command: "pnpm typecheck", cwd: "." },
      { kind: "finite_command", command: "pnpm test", cwd: "." },
    ],
  }, ["ev-read-a"]);

  ledger.apply({ type: "phase.changed", run, phase: "acting", reason: "Start edits" });

  const editCmd = ledger.scheduleTool("edit-a", "replace_in_file", { path: "src/app.ts", search_text: "a", replace_text: "b" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: editCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "workspace_change",
    mutationRequests: [{ operation: "modify", target: "src/app.ts" }],
    evidence: [{ id: "ev-mut-a", kind: "mutation", target: "src/app.ts", previousVersion: h1, version: h2 }],
    presentation: { toolName: "replace_in_file", target: "src/app.ts" },
  });

  // Earlier validation passes BEFORE contract revision 2 clears package.json
  const earlyCheck = ledger.scheduleValidation("val-early", "run_command", { command: "pnpm typecheck", cwd: "." });
  ledger.apply({
    type: "validation.completed",
    run,
    idempotencyKey: earlyCheck.idempotencyKey,
    passed: true,
    evidence: [{ id: "ev-val-early", kind: "validation", target: "pnpm typecheck", version: `sha256-${"3".repeat(64)}` }],
    presentation: { toolName: "run_command", target: "pnpm typecheck" },
  });

  // Revise contract to remove package.json so pendingTargets becomes [] while latestMutationSequence < latestValidationSequence
  recordContract(ledger, "contract-2", {
    revision: 2,
    changes: [{ operation: "modify", targets: ["src/app.ts"], reason: "package.json already updated" }],
    validations: [
      { kind: "finite_command", command: "pnpm typecheck", cwd: "." },
      { kind: "finite_command", command: "pnpm test", cwd: "." },
    ],
  }, ["ev-read-a"]);

  const transition = rt.decideRuntimeV2ExecutePhaseTransition(ledger.state, {
    isMutationToolName: isWorkspaceMutationToolName,
  });
  assert.deepEqual(transition, {
    from: "acting",
    to: "validating",
    reason: "contract_validation_pending",
  });
  assert.equal(runtimeV2PhaseTransitionMessage(transition.reason), "任务目标已完成，开始执行约定验证。");

  ledger.apply({ type: "phase.changed", run, phase: "validating", reason: runtimeV2PhaseTransitionMessage(transition.reason) });
  const scheduledCheck = nextDirectContractValidation(ledger.state);
  assert.ok(scheduledCheck, "nextDirectContractValidation should schedule required checks once validating");
  assert.equal(scheduledCheck.toolName, "run_command");
  assert.equal(scheduledCheck.arguments.command, "pnpm typecheck");

  // If the post-revision validation fails, validating -> acting must NOT bounce right back to validating
  const failedCmd = ledger.scheduleValidation("val-fail", "run_command", { command: "pnpm typecheck", cwd: "." }, {
    validationAuthority: scheduledCheck.validationAuthority,
  });
  ledger.apply({
    type: "validation.completed",
    run,
    idempotencyKey: failedCmd.idempotencyKey,
    passed: false,
    failureKind: "assertion_failed",
    evidence: [{ id: "ev-val-fail", kind: "validation", target: "pnpm typecheck", version: `sha256-${"4".repeat(64)}` }],
    presentation: { toolName: "run_command", target: "pnpm typecheck" },
  });

  assert.deepEqual(
    rt.decideRuntimeV2ExecutePhaseTransition(ledger.state, { isMutationToolName: isWorkspaceMutationToolName }),
    { from: "validating", to: "acting", reason: "validation_failed" },
  );
  ledger.apply({ type: "phase.changed", run, phase: "acting", reason: "Repair failure" });
  assert.equal(
    rt.decideRuntimeV2ExecutePhaseTransition(ledger.state, { isMutationToolName: isWorkspaceMutationToolName }),
    null,
    "must remain in acting after post-revision validation failed",
  );
});

test("executionProviderPort allows required post-revision contract validation instead of rejecting already_completed, while still rejecting redundant calls", async () => {
  const h1 = `sha256-${"a".repeat(64)}`;
  const h2 = `sha256-${"b".repeat(64)}`;
  const ledger = createLedger();
  ledger.apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Edit and validate",
    constraints: [],
    acceptanceCriteria: [],
  });
  ledger.apply({ type: "run.started", run, phase: "acting" });

  const editCmd = ledger.scheduleTool("edit-1", "replace_in_file", { path: "src/app.ts", search_text: "x", replace_text: "y" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: editCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "workspace_change",
    mutationRequests: [{ operation: "modify", target: "src/app.ts" }],
    evidence: [{ id: "ev-mut-1", kind: "mutation", target: "src/app.ts", previousVersion: h1, version: h2 }],
    presentation: { toolName: "replace_in_file", target: "src/app.ts" },
  });

  const priorVal = ledger.scheduleValidation("val-prior", "run_command", { command: "pnpm typecheck", cwd: "." });
  ledger.apply({
    type: "validation.completed",
    run,
    idempotencyKey: priorVal.idempotencyKey,
    passed: true,
    evidence: [{ id: "ev-val-prior", kind: "validation", target: "pnpm typecheck", version: `sha256-${"c".repeat(64)}` }],
    presentation: { toolName: "run_command", target: "pnpm typecheck" },
  });

  const readCmd = ledger.scheduleTool("read-1", "read_file", { path: "src/app.ts" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-read-1", kind: "source", target: "src/app.ts", version: h2 }],
    presentation: { toolName: "read_file", target: "src/app.ts" },
  });

  // Record contract revision AFTER the earlier passing pnpm typecheck
  recordContract(ledger, "contract-rev-1", {
    changes: [{ operation: "modify", targets: ["src/app.ts"], reason: "update" }],
    validations: [{ kind: "finite_command", command: "pnpm typecheck", cwd: "." }],
  }, ["ev-read-1"]);

  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const toolDef = {
    type: "function",
    function: {
      name: "run_command",
      description: "Run command",
      parameters: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" } }, required: ["command"] },
    },
  };
  const live = createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] test" },
    { role: "user", content: "Edit and validate" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "val-prior", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "pnpm typecheck", cwd: "." }) } }],
    },
    { role: "tool", tool_call_id: "val-prior", content: "ok" },
  ];

  const loadPort = createTsModuleLoader({
    "./executionContext": {
      ...load("src/store/runtimeV2/executionContext.ts"),
      aggregateForCurrentTurn: () => ledger.state,
      providerToolDefinitionsForCommand: () => [toolDef],
    },
    "./executionProviderRequest": {
      ...load("src/store/runtimeV2/executionProviderRequest.ts"),
      requestRuntimeV2ProviderOnce: async () => ({
        visibleText: "",
        diagnostics: [],
        toolCalls: [{ id: "recheck-1", name: "run_command", arguments: { command: "pnpm typecheck", cwd: "." } }],
      }),
    },
  });
  const { createRuntimeV2ProviderPort } = loadPort("src/store/runtimeV2/executionProviderPort.ts");
  const port = createRuntimeV2ProviderPort({
    get: () => ({ config: { activeProfile: "local", local: { provider: "OMLX", endpoint: "http://127.0.0.1:8000/v1", model: "m", toolProtocol: "native" } } }),
    context: { runWorkspace: "/repo", runSessionKey: turn.sessionKey, turnId: turn.turnId, phaseLanguage: "en" },
    live,
    nextId: (scope) => `${scope}-1`,
    now: () => 5_000,
    logStoreEvent: () => {},
  });

  const command = { idempotencyKey: "req-1", run, kind: "request_model", phase: "acting", payload: { mode: "execute" } };
  const firstResult = await port.request({ command, signal: new AbortController().signal });
  assert.equal(firstResult.toolCalls.length, 1);
  assert.equal(firstResult.toolCalls[0].name, "run_command");
  assert.equal(firstResult.toolCalls[0].arguments.command, "pnpm typecheck");

  // Once that contract slot actually ran for the current revision, repeating it MUST be rejected as already_completed.
  const activeContract = deriveRuntimeV2ExecutionContract(ledger.state);
  const realSlot = runtimeV2ExecutionContractSlots(activeContract)[0];
  const contractSlot = { revision: activeContract.revision, slotId: realSlot.slotId };
  const validationAuthority = {
    kind: "direct_execute",
    id: turn.turnId,
    revision: 1,
    digest: "d",
    validationId: `contract:${activeContract.revision}:${realSlot.slotId}`,
    criterionIds: [],
    targetPaths: ["src/app.ts"],
    contractSlot,
  };
  const contractValCmd = ledger.scheduleValidation(
    "val-contract",
    "run_command",
    { command: "pnpm typecheck", cwd: "." },
    { validationAuthority },
  );
  ledger.apply({
    type: "validation.completed",
    run,
    idempotencyKey: contractValCmd.idempotencyKey,
    passed: true,
    authority: validationAuthority,
    evidence: [{ id: "ev-val-contract", kind: "validation", target: "pnpm typecheck", version: `sha256-${"d".repeat(64)}` }],
    presentation: { toolName: "run_command", target: "pnpm typecheck" },
  });
  const secondResult = await port.request({
    command: { idempotencyKey: "req-2", run, kind: "request_model", phase: "acting", payload: { mode: "execute" } },
    signal: new AbortController().signal,
  });
  assert.equal(secondResult.toolCalls.length, 0);
  assert.equal(secondResult.actionReceipts?.[0]?.reasonCode, "already_completed");
});
