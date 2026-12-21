import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({
  "./executionSubagentRunner": { startRuntimeV2Child() { assert.fail("rejection started a child"); } },
});
const runtime = load("src/lib/runtime-v2/collaborationDecision.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
const run = { runId: "run", turnId: "turn" };
const first = {
  taskKind: "review", scopeKey: "ui", proactiveKey: "a".repeat(64),
  primaryEvidence: [{ path: "src/a.rs", id: "E1" }, { path: "src/b.rs", id: "E2" }],
  allowedPaths: ["src/a.rs", "src/b.rs", "cfg/types.rs"], parentPaths: ["main.rs"], objective: "Check the UI",
};
const other = {
  ...first, scopeKey: "cfg", proactiveKey: "b".repeat(64), primaryEvidence: [{ path: "cfg/types.rs", id: "E3" }],
  allowedPaths: ["cfg/types.rs"], objective: "Review configuration",
};
const scopes = { candidate: first, alternatives: [other] };
const args = {
  task_kind: "review", required_paths: "src/b.rs,src/a.rs", allowed_paths: "src/a.rs,src/b.rs,cfg/types.rs",
  evidence_refs: "E1,E2", success_criteria: "Report findings with citations",
  parent_work: "Review main.rs", objective: "Check rendering",
};
const request = (mode, offer) => ({
  kind: "request_model", idempotencyKey: "request",
  payload: { mode, delegationHints: runtime.runtimeV2DelegationHints(offer), collaborationAllowed: true,
    modelDelegationAllowed: true, collaborationRequiresProposal: true, remainingSubagentCapacity: 2 },
});
function propose(changes, { mode = "validate", offered = scopes, current = offered, jobs = [] } = {}) {
  const proposal = { ...args, ...changes };
  const events = [
    { type: "command.scheduled", run, command: request(mode, offered) },
    { type: "provider.responded", run, idempotencyKey: "request", result: { toolCalls: [
      { id: "prior", name: "spawn_subagent", arguments: args },
      { id: "spawn", name: "spawn_subagent", arguments: proposal },
    ] } },
  ];
  return runtime.runtimeV2OptionalDelegationProposal({
    state: { run: { identity: run }, events, subagents: jobs }, collaboration: current,
    toolCallId: "spawn", arguments: proposal,
  });
}
async function checkFeedback(rejected, pattern) {
  const live = { messages: [{ role: "assistant", tool_calls: [
    { id: "spawn", type: "function", function: { name: "spawn_subagent", arguments: "{}" } },
  ] }] };
  const port = createRuntimeV2SchedulerPort({ live, logStoreEvent() {}, now: () => 100 });
  const command = { kind: "schedule_subagents", run, payload: { toolCallId: "spawn", ...rejected } };
  await assert.rejects(port.prepareSchedule({ command }), pattern);
  assert.equal(live.messages.at(-1).tool_call_id, "spawn");
  assert.ok(live.messages.at(-1).content.includes("[reason=" + rejected.optionalDelegationRejected + "]"));
  assert.match(live.messages.at(-1).content, pattern);
}

test("execution and validation present one copyable set of arguments per read scope", async () => {
  for (const mode of ["execute", "validate"]) {
    const command = request(mode, scopes);
    command.payload.failedSubagents = [{ id: "job", status: "failed", objective: "x".repeat(700), summary: "Missing citations" }];
    const guidance = providerModeInstruction(command, "", { hasSpawnSubagent: true });
    assert.match(guidance, /job \(failed\).*Missing citations/);
    const offers = JSON.parse(guidance.match(/Optional read-only assignments: (\[.*?\])\. Select one/)[1]);
    assert.equal(offers.length, 2);
    for (const { parent_work_paths, ...offer } of offers) {
      assert.deepEqual(parent_work_paths, ["main.rs"]);
      assert.equal(propose(offer, { mode }).proactiveKey, offer.objective === first.objective ? first.proactiveKey : other.proactiveKey);
    }
    assert.equal(propose({ allowed_paths: undefined }, { mode }).proactiveKey, first.proactiveKey);
    for (const changes of [
      { allowed_paths: "cfg/types.rs" }, { allowed_paths: args.allowed_paths + ",outside.rs" },
      { required_paths: args.allowed_paths, evidence_refs: "E1,E2,E3" }, { evidence_refs: "E1,E2,E3" },
    ]) {
      assert.deepEqual(propose(changes, { mode }), { optionalDelegationRejected: "proposal_scope_mismatch" });
    }
    assert.equal(propose({ access_mode: "write" }, { mode }).optionalDelegationRejected, "optional_requires_read_scope");
  }
  await checkFeedback(propose({ allowed_paths: "cfg/types.rs" }), /one current suggestion.*required_paths.*evidence_refs/);
});

test("an offered path alias cannot silently bind to a new source version", () => {
  const changed = { ...first, primaryEvidence: [{ path: "src/a.rs", id: "new" }, first.primaryEvidence[1]] };
  assert.equal(propose({ evidence_refs: args.required_paths }, { current: { candidate: changed } })
    .optionalDelegationRejected, "stale_source_evidence");
});

test("the parent takes over a failed read without blocking other work or new versions", async () => {
  const failed = { parentRunId: run.runId, status: "failed", accessMode: "read", proactiveKey: first.proactiveKey,
    scopeKey: first.scopeKey, sourceToolCallId: "prior", allowedPaths: first.allowedPaths };
  const state = { jobs: [failed], offered: { candidate: other } };
  const retry = propose({}, state);
  assert.deepEqual(retry, { optionalDelegationRejected: "previous_read_failed" });
  assert.deepEqual(propose({ allowed_paths: "cfg/types.rs", evidence_refs: undefined }, state), retry);
  assert.deepEqual(propose({}, { ...state, jobs: [{ ...failed, status: "degraded" }] }), retry);
  await checkFeedback(retry, /take over any remaining checks/);
  assert.equal(propose({}, { ...state, jobs: [{ ...failed, parentRunId: "other" }] }).optionalDelegationRejected,
    "proposal_scope_mismatch");
  assert.equal(propose({ required_paths: "cfg/types.rs", allowed_paths: undefined, evidence_refs: "E3" }, state)
    .proactiveKey, other.proactiveKey);
  assert.ok(propose({ required_paths: "fresh.rs", evidence_refs: undefined, allowed_paths: undefined }, state).proactiveKey);
  const updated = { ...first, scopeKey: "ui-v2", proactiveKey: "c".repeat(64),
    primaryEvidence: [{ path: "src/a.rs", id: "E4" }, first.primaryEvidence[1]] };
  assert.equal(propose({ evidence_refs: "E4,E2" }, { ...state, offered: { candidate: updated } })
    .proactiveKey, updated.proactiveKey);
});
