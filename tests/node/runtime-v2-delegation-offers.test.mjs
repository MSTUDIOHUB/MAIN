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
  assert.match(planDelegationOffer(null, "run", payload, "zh").guidance, /优先协作.*约束、模块或依赖/);
  assert.match(tool().description, /multiple non-overlapping spawn_subagent calls/i);
  assert.deepEqual(Object.keys(tool().parameters.properties).sort(), ["objective", "required_paths"]);
  assert.equal(definition.function.description, "original");
  const stableDescription = tool().description;
  for (const change of [{ collaborationPreferred: false }, { remainingSubagentCapacity: 0 },
    { recoveryPressure: { reason: "repeated_action_rejected" } },
    { recoveryPressure: { reason: "non_novel_evidence", occurrence: 3, stage: "alternative" } },
    { activeSubagents: [{ id: "reader" }] }, { collaborationRequestMode: "serialized" }]) {
    assert.doesNotMatch(instruction(change), /prefers collaboration/i);
    assert.doesNotMatch(instruction(change, "zh"), /优先协作/);
    assert.equal(tool(change).description, stableDescription);
  }
  assert.match(instruction({ remainingSubagentCapacity: 3, activeSubagents: [{ id: "reader" }] }), /prefers collaboration.*spawn_subagent/i);
  assert.match(instruction({ remainingSubagentCapacity: 3, activeSubagents: [{ id: "reader" }] }, "zh"), /优先协作.*2 个空槽/);
  assert.match(instruction({ remainingSubagentCapacity: 2, allSubagentsSettled: true }), /prefers collaboration.*spawn_subagent/i);
  assert.match(instruction({ remainingSubagentCapacity: 2, allSubagentsSettled: true }, "zh"), /优先协作.*2 个空槽/);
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
    { remainingSubagentCapacity: 0 }, { mode: "conclude" },
    { collaborationRequired: true }, { recoveryPressure: { reason: "repeated_action_rejected" } },
  ]) assert.doesNotMatch(prompt(override), /speed or quality|independent read-only check/);
  const midLoop = prompt({ remainingSubagentCapacity: 3, activeSubagents: [{ id: "reader" }] });
  assert.match(midLoop, /speed or quality.*2 free slots.*spawn_subagent/i);
  assert.match(midLoop, /Known paths for read-only delegation/);
  const afterJoin = prompt({ remainingSubagentCapacity: 2, allSubagentsSettled: true });
  assert.match(afterJoin, /speed or quality.*2 free slots.*spawn_subagent/i);
  assert.match(afterJoin, /Known paths for read-only delegation/);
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

test("parallel read spawns keep the second observed source target bindable while the first child runs", () => {
  const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
  const { ensureVersionedReadFileResultForModel, formatReadFileWindowForModel } = load("src/lib/readFileWindow.ts");
  const { sha256Hex } = load("src/lib/sha256.ts");
  const workspace = "/fixture";
  const pathA = "src/a.ts";
  const pathB = "src/b.ts";
  const textA = "export const a = 1;\n";
  const textB = "export const b = 2;\n";
  const versionA = `sha256-${sha256Hex(textA)}`;
  const versionB = `sha256-${sha256Hex(textB)}`;
  const fullRun = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "run", parentRunId: null, attemptId: "a" };
  const sourceTargets = [
    { path: pathA, id: "ev-a", version: versionA },
    { path: pathB, id: "ev-b", version: versionB },
  ];
  const req = {
    kind: "request_model",
    idempotencyKey: "req-1",
    payload: {
      mode: "execute",
      collaborationAllowed: true,
      collaborationPreferred: true,
      collaborationRequiresProposal: true,
      modelDelegationAllowed: true,
      remainingSubagentCapacity: 2,
      collaborationRequestMode: "parallel",
      delegationSourceTargets: sourceTargets,
    },
  };
  const readCmd = (key, target) => ({
    kind: "execute_tool",
    idempotencyKey: key,
    payload: { toolName: "read_file", arguments: { path: target, view: "source" } },
  });
  const readDone = (seq, key, id, target, text, version) => ({
    sequence: seq,
    type: "tool.completed",
    run: fullRun,
    idempotencyKey: key,
    status: "succeeded",
    evidence: [{ id, kind: "source", target, version }],
    modelContent: `[${id}] ${target}\n${ensureVersionedReadFileResultForModel(target, formatReadFileWindowForModel(target, text), version)}`,
  });
  const spawnA = { id: "spawn-a", name: "spawn_subagent", arguments: { required_paths: pathA, objective: "Check a" } };
  const spawnB = { id: "spawn-b", name: "spawn_subagent", arguments: { required_paths: pathB, objective: "Check b" } };
  const state = {
    turn: { workspaceKey: workspace },
    strategy: "execute",
    phase: "observing",
    subagentRequirement: "optional",
    objective: { text: "Inspect a and b", capabilityRestrictions: [], approvalRequiredCapabilities: [] },
    run: { identity: fullRun, status: "running" },
    evidence: [
      { id: "ev-a", kind: "source", target: pathA, version: versionA },
      { id: "ev-b", kind: "source", target: pathB, version: versionB },
    ],
    events: [
      { sequence: 1, type: "command.scheduled", run: fullRun, command: readCmd("read-a", pathA) },
      readDone(2, "read-a", "ev-a", pathA, textA, versionA),
      { sequence: 3, type: "command.scheduled", run: fullRun, command: readCmd("read-b", pathB) },
      readDone(4, "read-b", "ev-b", pathB, textB, versionB),
      { sequence: 5, type: "command.scheduled", run: fullRun, command: req },
      { sequence: 6, type: "provider.responded", run: fullRun, idempotencyKey: "req-1", result: { toolCalls: [spawnA, spawnB] } },
    ],
    subagents: [
      {
        id: "child-a",
        parentRunId: fullRun.runId,
        status: "running",
        accessMode: "read",
        taskKind: "explore",
        allowedPaths: [pathA],
        scopeKey: "child-a",
        proactiveKey: "k".repeat(64),
      },
    ],
  };
  const collab = deriveProactiveCollaboration({
    state,
    preference: "preferred",
    capacity: 2,
    requestMode: "parallel",
    workspace,
    now: 1_000,
  });
  assert.ok(collab && "sourceTargets" in collab, "expected remaining sourceTarget to stay offered while first child runs");
  assert.deepEqual(collab.sourceTargets.map(target => target.path), [pathB]);
  const second = runtime.runtimeV2OptionalDelegationProposal({
    state,
    collaboration: collab,
    toolCallId: "spawn-b",
    arguments: spawnB.arguments,
  });
  assert.equal(second.optionalDelegationRejected, undefined);
  assert.equal(second.arguments.required_paths, pathB);
  assert.equal(second.arguments.evidence_refs, "ev-b");
});
