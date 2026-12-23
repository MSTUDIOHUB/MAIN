import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({
  "./executionSubagentRunner": { startRuntimeV2Child() { assert.fail("rejection started a child"); } },
});
const runtime = load("src/lib/runtime-v2/collaborationDecision.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { subagentSpawnTool } = load("src/store/runtimeV2/executionProviderTools.ts");
const { planDelegationOffer } = load("src/store/runtimeV2/planDelegationOffer.ts");
const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
const run = { runId: "run", turnId: "turn" };

test("ordinary execution reads keep the preferred split visible alongside the actual permitted read tool", () => {
  const definition = { type: "function", function: { name: "spawn_subagent", description: "original",
    parameters: { type: "object", properties: { objective: { type: "string" }, required_paths: { type: "string" } } } } };
  const payload = { mode: "execute", collaborationPreferred: true, collaborationAllowed: true,
    modelDelegationAllowed: true, remainingSubagentCapacity: 1, collaborationRequestMode: "parallel",
    effectPressure: { reason: "source_only_frontier", mutationBoundarySequence: 0, sourceBoundarySequence: 5 },
    delegationSourceTargets: [{ path: "docs/design.md", id: "read" }] };
  const instruction = (patch, phaseLanguage = "en") => providerModeInstruction({ payload: { ...payload, ...patch } }, "", {
    phaseLanguage,
    hasSpawnSubagent: true, hasMutation: true, workspaceChange: "pending", sourceOnlyFrontier: true,
    materializedSourceCoverage: [{ target: "docs/design.md", windows: [], complete: true }],
  });
  const tool = patch => subagentSpawnTool(definition, true, { ...payload, ...patch }).function;
  assert.match(instruction(), /prefers collaboration.*spawn_subagent alongside/i);
  const prefetch = { recoveryPressure: { reason: "non_novel_evidence", occurrence: 1, stage: "reconsider" } };
  assert.match(instruction(prefetch, "zh"), /优先协作.*spawn_subagent.*只读调查.*required_paths/);
  assert.match(planDelegationOffer(null, "run", payload, "zh").guidance, /优先协作.*约束或依赖/);
  assert.match(tool().description, /one focused read-only question about the assigned files/i);
  assert.deepEqual(Object.keys(tool().parameters.properties).sort(), ["objective", "required_paths"]);
  assert.equal(definition.function.description, "original");
  const stableDescription = tool().description;
  for (const change of [{ collaborationPreferred: false }, { remainingSubagentCapacity: 0 },
    { recoveryPressure: { reason: "repeated_action_rejected" } }, { allSubagentsSettled: true },
    { recoveryPressure: { reason: "non_novel_evidence", occurrence: 3, stage: "alternative" } },
    { activeSubagents: [{ id: "reader" }] }, { collaborationRequestMode: "serialized" }]) {
    assert.doesNotMatch(instruction(change), /prefers collaboration/i);
    assert.doesNotMatch(instruction(change, "zh"), /优先协作/);
    assert.equal(tool(change).description, stableDescription);
  }
});

test("preferred parallel work gives a usable first split even when the parent already sees every source", () => {
  const targets = ["src/view.ts", "tests/timing.ts", "models/state.ts"].map((path, i) => ({ path, id: "own-id-" + i }));
  const payload = { collaborationPreferred: true, collaborationAllowed: true, modelDelegationAllowed: true,
    remainingSubagentCapacity: 1, collaborationRequestMode: "parallel", delegationSourceTargets: targets, mode: "execute" };
  const prompt = (patch = {}, surface = {}) => providerModeInstruction({ payload: { ...payload, ...patch } }, "", {
    hasSpawnSubagent: true, hasReadFile: true, hasMutation: true, materializedSourceCoverage: targets.map(t => ({
      target: t.path, version: "v1", complete: true, windows: [],
    })), ...surface });
  for (const mode of ["execute", "analyze"]) {
    const guidance = prompt({ mode });
    assert.match(guidance, /speed or quality.*call spawn_subagent/i);
    assert.match(guidance, /objective.*required_paths/);
    assert.match(guidance, /src\/view\.ts.*tests\/timing\.ts/);
    assert.match(guidance, /continue.*independent/i);
    assert.doesNotMatch(guidance, /own-id-|must delegate|implementation_plan/i);
  }
  assert.match(prompt({ delegationSourceTargets: [] }), /before reading/i);
  assert.match(prompt({}, { workspaceChange: "started" }), /independent read-only check/i);
  assert.match(prompt({ mode: "validate" }), /while you verify/i);
  assert.match(planDelegationOffer(null, "run", payload).guidance, /speed or quality.*spawn_subagent/i);
  for (const override of [
    { collaborationPreferred: false }, { modelDelegationAllowed: false }, { collaborationAllowed: false },
    { collaborationRequestMode: "serialized" }, { activeSubagents: [{ id: "reader" }] },
    { remainingSubagentCapacity: 0 }, { mode: "conclude" }, { allSubagentsSettled: true },
    { collaborationRequired: true }, { recoveryPressure: { reason: "repeated_action_rejected" } },
  ]) assert.doesNotMatch(prompt(override), /speed or quality|independent read-only check/);
  assert.doesNotMatch(prompt({}, { hasSpawnSubagent: false }), /spawn_subagent/);
  assert.doesNotMatch(prompt({}, { validationOutcome: "publish" }), /spawn_subagent/);
  assert.doesNotMatch(planDelegationOffer(null, "run", { ...payload, collaborationPreferred: false }).guidance,
    /speed or quality/);
});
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
