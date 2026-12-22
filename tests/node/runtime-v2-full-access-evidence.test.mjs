import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspace = "/workspace";
const local = "cache/notes.txt";
const external = "/other/cache/notes.txt";
const probes = [];
const load = createTsModuleLoader({
  "./executionAggregate": { aggregateForCurrentTurn: ports => ports.aggregate },
  "./executionPlanAuthorization": {},
  "./executionAuthorizationContext": {
    authorizationFor: () => ({ toolCatalog: { lookup: executionName => ({ status: "resolved", entry: { source: "built_in", executionName } }) } }),
    runtimeV2ToolCapabilityRestriction: () => false,
    runtimeV2ToolApprovalCapability: () => false,
  },
  "../../lib/ipc": { observeWorktreeVersions: async (root, paths, fullAccess) => {
    probes.push({ root, paths, fullAccess });
    return paths.map(path => [path, path === external ? "deleted" : version]);
  } },
});
const { sha256Hex } = load("src/lib/sha256.ts");
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { materializedRuntimeV2SourceCoverage } = load("src/store/runtimeV2/executionProviderSourceCoverage.ts");
const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
const { validateRuntimeV2MutationLease } = load("src/store/runtimeV2/correctiveMutationPolicy.ts");
const { runtimeV2ToolEvidenceProjection, observeRuntimeV2WorkspaceVersions } = load("src/store/runtimeV2/executionEffectEvidence.ts");
const text = "original";
const version = "sha256-" + sha256Hex(text);

function fixture() {
  const aggregate = { turn: { workspaceKey: workspace }, strategy: "execute", events: [] };
  const run = { turnId: "turn", runId: "run", sessionKey: workspace + ":1", sessionEpoch: "epoch" };
  const state = { fullAccess: true, autoApproveTools: true, currentWorkspace: workspace, currentSessionId: 1,
    planLifecycle: { sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch }, harnessRunMarker: { ...run, status: "running" } };
  const ports = { aggregate, get: () => state,
    context: { runWorkspace: workspace, runScopeKey: workspace, runSessionId: 1, runSessionKey: run.sessionKey,
      runSessionEpoch: run.sessionEpoch, turnId: run.turnId, runtimeRunIntent: "execute", fullAccess: true },
    live: { latestProviderActionWindow: null, mutationSourceCoverageByToolCallId: new Map() } };
  const add = (id, toolName, path, kind, version) => {
    const command = { kind: "execute_tool", idempotencyKey: id, payload: { toolName, toolCallId: id, arguments: { path } } };
    aggregate.events.push({ type: "command.scheduled", command }, { type: "tool.completed", status: "succeeded",
      idempotencyKey: id, evidence: [{ kind, target: path, version }] });
  };
  return { ports, aggregate, add, run, state };
}

test("global version probes use only the admitted chat root and stop after a session switch", async () => {
  probes.length = 0;
  const { ports, aggregate, add, run, state } = fixture();
  const global = "__MAIN_GLOBAL_CHAT__";
  const root = "/tmp/session-one";
  run.sessionKey = global + ":1";
  aggregate.turn.workspaceKey = global;
  Object.assign(ports.context, { runScopeKey: global, runWorkspace: "", runSessionKey: run.sessionKey, globalChatRoot: root });
  Object.assign(state, { currentWorkspace: "", harnessRunMarker: { ...run, status: "running" },
    planLifecycle: { sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch } });
  add("edit", "write_file", external, "mutation", version);
  await observeRuntimeV2WorkspaceVersions(ports, { run });
  state.currentSessionId = 2;
  await observeRuntimeV2WorkspaceVersions(ports, { run });
  assert.deepEqual(probes.splice(0), [{ root, paths: [external], fullAccess: true }]);
});

test("external source leases require the actual versioned target, visible bytes and a live grant", () => {
  const { ports, aggregate, add, state } = fixture();
  add("read", "read_file", external, "source", version);
  add("local", "write_file", local, "mutation", "sha256-" + sha256Hex("other"));
  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const coverage = path => materializedRuntimeV2SourceCoverage([
    { role: "assistant", tool_calls: [{ id: "read", function: { name: "read_file", arguments: JSON.stringify({ path: external }) } }] },
    { role: "tool", tool_call_id: "read", content: ensureVersionedReadFileResultForModel(path, text, version) },
  ], workspace, effects);
  assert.deepEqual(coverage(local), []);
  assert.deepEqual(coverage("/workspace/" + local), []);
  const source = coverage(external);
  assert.equal(source[0].complete, true);
  ports.live.mutationSourceCoverageByToolCallId.set("change", source);
  const check = (toolName, path, content = text) => validateRuntimeV2MutationLease({
    ports, toolCallId: "change", toolName, args: { path, search_text: text }, target: path,
    ...(toolName === "write_file" ? { writeFileTarget: { path, exists: true, content } } : {}),
  }).allowed;
  for (const tool of ["replace_in_file", "write_file", "delete_workspace_path"]) {
    assert.equal(check(tool, external), true);
    assert.equal(check(tool, local), false);
    assert.equal(check(tool, "/other2/" + local), false);
  }
  assert.equal(check("write_file", external, "changed"), false);
  state.fullAccess = false;
  assert.equal(check("delete_workspace_path", external), false);
});

test("external file mutation receipts survive projection, and a downgraded session probes only workspace paths", async () => {
  const { ports, add, run, state } = fixture();
  for (const toolName of ["write_file", "replace_in_file", "delete_workspace_path"]) {
    const entry = { path: external, version: toolName === "delete_workspace_path" ? "deleted" : version };
    const receipt = runtimeV2ToolEvidenceProjection({ ports, toolName, target: external, args: { path: external },
      result: { success: true, mutationVersions: [entry] } });
    assert.equal(receipt.effectKind, "workspace_change");
    assert.deepEqual(receipt.targets, [{ target: external, version: entry.version }]);
  }
  add("edit", "write_file", external, "mutation", version);
  add("read", "read_file", local, "source", version);
  const result = await observeRuntimeV2WorkspaceVersions(ports, { run });
  assert.deepEqual(result.changed, [{ target: external, previousVersion: version, version: "deleted" }]);
  assert.deepEqual(result.unchanged, [{ target: local, version }]);
  state.fullAccess = false;
  assert.deepEqual((await observeRuntimeV2WorkspaceVersions(ports, { run })).changed, []);
  assert.deepEqual(probes, [
    { root: workspace, paths: [external, local], fullAccess: true },
    { root: workspace, paths: [local], fullAccess: false },
  ]);
});
