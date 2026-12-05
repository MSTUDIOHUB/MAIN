import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const preflightCalls = [];
const load = createTsModuleLoader({
  "../../lib/ipc": {
    async shellPermissionPreflight(command, workspace, execution) {
      preflightCalls.push({ command, workspace, execution });
      return { decision: "allow" };
    },
  },
});
const rt = load("src/lib/runtime-v2/index.ts");
const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { deriveRuntimeV2ExecutionContract, serializeRuntimeV2ExecutionContractReceipt, parseRuntimeV2ExecutionContractArguments } =
  load("src/lib/runtime-v2/executionContract.ts");

const args = {
  summary: "Implement all targets", root_causes: ["Missing implementation"],
  changes: Array.from({ length: 32 }, (_, group) => ({
    operation: "create", change: "Implement the file", expected_outcome: "File exists",
    targets: Array.from({ length: 24 }, (_, file) => `src/${group}/${file}/${"long-segment/".repeat(37)}a.ts`),
  })),
  validations: Array.from({ length: 12 }, (_, i) => ({
    kind: "finite_command", command: `npm run test -- case-${i}`, expected_outcome: "Pass",
  })),
  behavioral_validation: { kind: "finite_command", command: "npm test", expected_outcome: "Behavior passes" },
};
const turn = { workspaceKey: "/repo", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "sub" };
const run = { ...turn, runId: "run", attemptId: "attempt", parentRunId: null };
const command = { idempotencyKey: "contract", kind: "execute_tool", phase: "acting", run,
  payload: { toolName: "record_execution_contract", toolCallId: "contract-call", arguments: args } };
function append(state, draft) {
  const sequence = state?.nextSequence ?? 0;
  return rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, at: 100 + sequence, eventId: `event-${sequence}`, ...draft });
}
function scheduled() {
  let state = append(null, { type: "turn.admitted", strategy: "execute", turn, objective: "Implement all", constraints: [], acceptanceCriteria: ["Pass checks"] });
  state = append(state, { type: "run.started", run, phase: "acting" });
  return append(state, { type: "command.scheduled", run, command });
}
function checkpoint(state) {
  return rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.events.length, updatedAt: state.updatedAt });
}
function assertFullScope(contract) {
  assert.deepEqual(contract.changes.map(c => c.targets), args.changes.map(c => c.targets));
  assert.deepEqual(contract.validations.map(c => c.command), [...args.validations, args.behavioral_validation].map(c => c.command));
}

test("a large admitted contract survives bounded tool history, checkpoint serialization and process restart", async () => {
  const state = scheduled();
  const before = checkpoint(state);
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: [
    { id: command.payload.toolCallId, type: "function", function: { name: command.payload.toolName, arguments: JSON.stringify(args) } },
  ] });
  const ports = { live, context: { turnId: turn.turnId, runSessionKey: turn.sessionKey, runWorkspace: turn.workspaceKey, runtimeRunIntent: "execute", phaseLanguage: "en" },
    get: () => ({ config: {}, runtimeV2Checkpoints: { turn: before }, currentTurnExecutionConsent: { turnId: "turn", granted: true } }),
    now: () => 200, nextId: scope => scope, logStoreEvent() {} };
  const receipt = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
  assert.equal(receipt.status, "succeeded", receipt.modelContent?.slice(0, 300));
  assert.deepEqual(preflightCalls, [...args.validations, args.behavioral_validation].map(validation => ({
    command: validation.command, workspace: turn.workspaceKey, execution: { cwd: undefined },
  })));
  assert.ok(receipt.modelContent.length < 262144);
  const saved = rt.serializeRuntimeV2CheckpointMap({ turn: checkpoint(append(state, receipt)) });
  const restored = rt.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(saved.turn)));
  assert.ok(restored);
  assertFullScope(deriveRuntimeV2ExecutionContract(restored.aggregate));
});

test("historical versioned receipts retain all twelve ordinary checks plus the distinct behavioral check, even if display was truncated", () => {
  const content = serializeRuntimeV2ExecutionContractReceipt({ contract: parseRuntimeV2ExecutionContractArguments(args), revision: 1 });
  assert.ok(content.length > 262144);
  for (const modelContent of [content, content.slice(0, 262064) + "\n[Runtime v2 truncated this tool result for context safety.]"]) {
    const state = append(scheduled(), { type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [], modelContent });
    assertFullScope(deriveRuntimeV2ExecutionContract(state));
  }
});
