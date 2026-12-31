import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const panel = "apps/desktop/src/components/PreviewInspector.tsx";
const app = "apps/desktop/src/App.tsx";
const store = "apps/desktop/src/store/useProjectStore.ts";
const directory = "packages/video-template/src";
const missing = directory + "/index.ts";
const template = directory + "/index.tsx";
const objective = "目前主题预览整个右侧面板有设计逻辑问题，右上角这些按钮跟“外观主题”里面的比例有很多冲突，做一个减法调整，只保留Audiogram作为目前唯一的模版，然后可以通过设置调整屏幕比例以及其他详情，请重新设计一套符合现代化的交互界面";
const tasks = [
  { id: "task-1", kind: "inspect", status: "in_progress", targets: [panel, app, store, missing], title: "读取右栏与模板/画幅现状" },
  { id: "task-2", kind: "change", status: "pending", depends_on: ["task-1"], title: "重设计右栏：Audiogram 唯一模板",
    reason: "减法：移除模板切换与顶部画幅按钮，画幅与详情收敛到设置区" },
  { id: "task-3", kind: "change", status: "pending", depends_on: ["task-1"], title: "Audiogram 适配多画幅",
    reason: "唯一模板下 16:9/9:16 需由 Audiogram 按设置渲染" },
  { id: "task-4", kind: "verify", status: "pending", depends_on: ["task-2", "task-3"], title: "typecheck 与界面验证" },
];
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };

test("shared inspection → review → contract alone → implementation and verified close", () => workflow(false));
test("shared inspection → review → targets then contract → implementation and verified close", () => workflow(true));
test("brief discovery before the checklist reuses the first read and leads to the same verified close",
  () => workflow(true, true));

async function workflow(bindTargets, discoverFirst = false) {
  // Use the production scheduler, authorization, staging, join and replay.
  // Simulate the provider, files, host capacity and command responses offline.
  let capacity = 3;
  const disk = new Map([[panel, 1057], [app, 12], [store, 140], [template, 15]].map(([path, count]) =>
    [path, Array.from({ length: count }, (_, i) => "// " + path + " old " + i).join("\n")]));
  const version = path => runtimeV2EvidenceVersion(disk.get(path));
  const child = new Map();
  const load = createTsModuleLoader({
    "../../lib/ipc": {
      async shellPermissionPreflight() { return { decision: "allow" }; },
      async checkSourceSyntax() { return { ok: true, diagnostics: [] }; },
      async findSymbolReferences() { return { references: [] }; },
    },
    "../../lib/toolExecutor": { async executeTool(name, args) {
      if (name === "read_file") return disk.get(args.path);
      assert.equal(name, "replace_in_file");
      assert.equal(args.path, template);
      disk.set(args.path, disk.get(args.path).replace("old", "new"));
      return JSON.stringify({ success: true });
    } },
    "../../lib/modelLaneCoordinator": {
      async ensureFreshModelLaneMemorySnapshot() {},
      getModelLaneMemoryHeadroomHold: () => null,
      promoteModelLaneSubagentDependency() {},
    },
    "../../lib/subagents": { resolveSubagentCapacityPolicy: () => ({ maxActiveRequests: capacity, modelRequestMode: "parallel" }) },
    "./sessionSourceCarryover": { defaultReadWorkspaceFileVersion: async path => disk.has(path) ? version(path) : null },
    "./executionSubagentRunner": { startRuntimeV2Child(ports, job) {
      const pending = Promise.withResolvers();
      const capsule = buildRuntimeV2SubagentContextCapsule({ aggregate: state, job,
        messages: ports.live.messages, effectFacts: deriveRuntimeV2ProviderEffectFacts(state), workspace: turn.workspaceKey });
      child.set(job.id, { capsule, resolve: pending.resolve });
      return pending.promise;
    } },
  });
  const rt = load("src/lib/runtime/index.ts");
  const { runtimeV2EvidenceVersion, runtimeV2ObservationDigest } = load("src/lib/runtime/evidenceVersion.ts");
  const { formatReadFileWindowPayloadForModel } = load("src/lib/readFileWindow.ts");
  const { executeUpdateTurnTasksReceiptJson } = load("src/lib/runtime/turnTaskReceipt.ts");
  const { deriveProactiveCollaboration } = load("src/store/runtime/proactiveSubagents.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtime/executionSchedulerPort.ts");
  const { stageRuntimeV2ChildMutation } = load("src/store/runtime/executionSubagentMutation.ts");
  const { buildRuntimeV2SubagentContextCapsule } = load("src/store/runtime/executionSubagentContext.ts");
  const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtime/executionProviderEffectFacts.ts");
  const { runtimeV2ProviderReadIsMaterialized } = load("src/store/runtime/providerReadReceipts.ts");
  const { createRuntimeV2ToolPort } = load("src/store/runtime/executionToolPort.ts");
  const { materializedRuntimeV2SourceCoverage } = load("src/store/runtime/executionProviderSourceCoverage.ts");
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtime/executionOutcome.ts");

  let state = null;
  let id = 0;
  const live = createRuntimeV2LiveExecutionState();
  const signal = new AbortController().signal;
  const checkpoint = () => rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const ports = { live, context: { turnId: turn.turnId, runSessionKey: turn.sessionKey, runWorkspace: turn.workspaceKey,
    runtimeRunIntent: "execute", phaseLanguage: "zh", turnInputContextSignals: { subagentPreference: "preferred" } },
    get: () => ({ config: {}, runtimeV2Checkpoints: { turn: checkpoint() }, currentTurnExecutionConsent: { turnId: "turn", granted: true } }),
    now: () => state.updatedAt + 1, nextId: scope => scope + "-" + ++id, logStoreEvent() {} };
  const scheduler = createRuntimeV2SchedulerPort(ports);
  const terminal = () => runtimeV2ExecuteTerminalDecision({ aggregate: state, signal, language: "zh" });
  const progress = () => rt.deriveRuntimeV2TurnTasks(state);
  function next(overrides) {
    const phase = () => rt.decideRuntimeV2ExecutePhaseTransition(state, { isMutationToolName: name => name === "replace_in_file" });
    const transition = phase();
    if (transition) {
      apply({ type: "phase.changed", run, phase: transition.to, reason: transition.reason });
      assert.equal(phase(), null, "phase transition must settle before the next command");
    }
    const settled = [...live.childTelemetry].filter(([, t]) => t.closedAt !== null).map(([id]) => id);
    return rt.decideNextCommands(state, {
      subagentCapacity: capacity, subagentRequestMode: "parallel", subagentPreference: "preferred",
      settledSubagentJobIds: settled, settledProactiveJobIds: settled,
      proactiveCollaboration: deriveProactiveCollaboration({ state, preference: "preferred", capacity,
        requestMode: "parallel", workspace: turn.workspaceKey, now: state.updatedAt }), ...overrides,
    })[0];
  }
  function apply(draft) {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: "event-" + sequence,
      sequence, at: sequence + 1, ...draft });
    assert.equal(state.events.at(-1)?.sequence, sequence, draft.type);
  }
  function schedule(command, kind) {
    assert.equal(command?.kind, kind);
    apply({ type: "command.scheduled", run, command });
  }
  async function batch(...tools) {
    const request = next();
    schedule(request, "request_model");
    live.latestProviderRequestSourceCoverage = materializedRuntimeV2SourceCoverage(
      live.messages, turn.workspaceKey, deriveRuntimeV2ProviderEffectFacts(state));
    const toolCalls = tools.map(([name, args]) => ({ id: ports.nextId("call"), name, arguments: args }));
    live.messages.push({ role: "assistant", content: "", tool_calls: toolCalls.map(call => ({ id: call.id,
      type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
    apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls } });
    for (const [name, , receipt] of tools) {
      const command = next();
      schedule(command, "execute_tool");
      assert.equal(command.payload.toolName, name);
      if (name === "record_execution_contract") {
        const result = await createRuntimeV2ToolPort(ports).execute({ command, signal });
        assert.equal(result.status, "succeeded", result.modelContent);
        apply(result);
      } else {
        if (name === "replace_in_file") receipt.evidence = [mutate(command.payload.arguments.path, ports.nextId("E"))];
        live.messages.push({ role: "tool", tool_call_id: command.payload.toolCallId, content: receipt.modelContent });
        apply({ type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [], ...receipt });
      }
    }
  }
  function mutate(target, evidenceId) {
    const previousVersion = version(target);
    disk.set(target, disk.get(target).replace("old", "new"));
    return { id: evidenceId, kind: "mutation", target, previousVersion, version: version(target) };
  }
  function edit(path) {
    const original = disk.get(path).split("\n")[0];
    return { path, diff: "<<<<<<< SEARCH\n" + original + "\n=======\n" + original.replace("old", "new") + "\n>>>>>>> REPLACE" };
  }
  function read(path, startLine, endLine) {
    const lines = disk.get(path).split("\n");
    const args = startLine ? { path, start_line: startLine, end_line: endLine } : { path };
    const content = lines.slice((startLine ?? 1) - 1, endLine).join("\n");
    return ["read_file", args, {
      modelContent: formatReadFileWindowPayloadForModel(path, { path, content, contentVersion: version(path),
        startLine: startLine ?? 1, endLine: endLine ?? lines.length, totalLines: lines.length,
        totalChars: disk.get(path).length, returnedChars: content.length, truncated: content !== disk.get(path) }, args),
      evidence: [{ id: ports.nextId("E"), kind: "source", target: path, version: version(path) }],
    }];
  }
  const outline = path => ["read_file", { path }, { modelContent: JSON.stringify({
    type: "workspace.source_navigation", path, reason: "file_outline", contentVersion: version(path), totalLines: disk.get(path).split("\n").length,
  }) }];
  async function drive(command, kind) {
    schedule(command, kind);
    const events = await rt.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal,
      getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
    events.forEach(apply);
  }
  async function dispatch(access, kind) {
    const command = next();
    assert.equal(command.kind, "schedule_subagents");
    assert.ok(command.payload.automaticTaskKey);
    assert.equal(command.payload.toolCallId, undefined);
    if (access === "read") assert.deepEqual(command.payload.reviewVersions, [{ path: template, version: version(template) }]);
    await drive(command, "schedule_subagents");
    const job = state.subagents.at(-1);
    assert.deepEqual([job.status, job.accessMode, job.taskKind, job.allowedPaths], ["running", access, kind, [template]]);
    assert.ok(child.has(job.id));
    assert.equal(next().kind, "request_model", "independent work must stay with the parent");
    return job;
  }
  async function collect(job) {
    const write = job.accessMode === "write";
    const evidenceId = rt.runtimeV2ChildEvidenceId(job, 1);
    const { sourceVersions, sourceCoverage, inheritedEvidence } = child.get(job.id).capsule;
    assert.deepEqual([...sourceVersions.keys()], [template]);
    assert.ok(runtimeV2ProviderReadIsMaterialized({ name: "read_file", arguments: { path: template } }, sourceCoverage, turn.workspaceKey));
    const observed = inheritedEvidence.find(source => source.target === template);
    assert.equal(observed?.version, version(template));
    const stage = await stageRuntimeV2ChildMutation({ ports, job, evidenceId,
      observedVersions: sourceVersions,
      call: { id: ports.nextId("edit"), name: "replace_in_file", arguments: edit(template) } });
    assert.equal(stage.allowed, write, stage.message);
    assert.equal(version(template), observed.version, "staging cannot change disk before join");
    // The review cites its inherited source instead of inventing another read.
    const evidence = write ? [{ id: evidenceId, kind: "mutation", target: template, version: "staged" }] : [];
    const summary = write ? "Updated " + template + " [" + evidenceId + "]." : "Reviewed " + template + " [parent:" + observed.id + "].";
    child.get(job.id).resolve({ job, status: "completed", summary, inheritedEvidence, evidence,
      report: rt.compileRuntimeV2SubagentTextReport({ summary, evidence, inheritedEvidence }),
      stagedMutations: write ? [stage.staged] : [] });
    live.childTelemetry.set(job.id, { firstTokenAt: state.updatedAt, closedAt: ports.now() });
    const join = next();
    assert.equal(join.payload.automaticJoinReason, "child_settled");
    await drive(join, "join_subagents");
    assert.equal(state.subagents.at(-1).status, "completed", state.subagents.at(-1).summary);
    assert.equal(version(template) !== observed.version, write);
    const handoffs = state.events.filter(e => e.type === "subagent.handoff_delivered" && e.jobId === job.id);
    assert.deepEqual(handoffs.map(e => e.evidenceIds), [write ? [evidenceId] : []]);
    state = rt.replayRuntimeV2Events(state.events);
    assert.deepEqual(state.evidence.filter(e => e.target === template && e.kind === "source"), [observed]);
    assert.equal(terminal(), null);
  }

  apply({ type: "turn.admitted", turn, strategy: "execute", objective, subagentRequirement: "optional", constraints: [],
    completionRequirement: { kind: "workspace_change" }, acceptanceCriteria: [objective], acceptanceCriterionIds: ["goal"], acceptanceEvidenceRequirements: [null] });
  apply({ type: "run.started", run, phase: "observing" });
  const list = items => ["update_tasks", { tasks: items }, { modelContent: executeUpdateTurnTasksReceiptJson({ tasks: items }) }];
  const inspected = { ...tasks[0], targets: [panel, app, store, template] };
  await batch(...(discoverFirst ? [] : [list(tasks)]), outline(panel), outline(store),
    ["read_file", { path: missing }, { status: "failed", failureKind: "execution_failed", failureReasonCode: "target_not_found", modelContent: "File not found" }]);
  const entries = [directory + "/components/", template, directory + "/types.ts"];
  await batch(["list_directory", { path: directory }, { modelContent: entries.join(","),
    evidence: [{ id: ports.nextId("E"), kind: "source", target: directory, version: runtimeV2ObservationDigest(entries) }] }], read(panel, 1, 210));
  if (discoverFirst) {
    assert.equal(progress().length, 0);
    await batch(list([inspected, ...tasks.slice(1)]));
    assert.equal(progress()[0].status, "partial", "previous reads survive first checklist creation");
  }
  await batch(read(panel, 211, 660), read(template));
  await batch(read(panel, 661, 1057), read(app));
  assert.notEqual(progress()[0].status, "completed", "source navigation does not cover the store");
  assert.equal(next().payload.explainImplementationScope, undefined);
  await batch(read(store, 1, 66));
  capacity = 4;
  assert.equal(progress()[0].status, "completed");
  assert.deepEqual(progress()[0].targets, [panel, app, store, template]);
  assert.ok(progress().slice(1, 3).every(t => !t.targets?.length), "a shared inspection does not assign edit ownership");
  assert.equal(progress()[3].dependencyState, "blocked");
  const review = await dispatch("read", "explore");
  assert.equal(next().payload.explainImplementationScope, true);
  assert.equal(live.childWriteScopes.size, 0);
  await batch(read(store, 67, 140));
  await collect(review);
  assert.equal(next().kind, "request_model", "do not repeat a delivered review after replay");
  assert.equal(next().payload.explainImplementationScope, undefined);

  if (bindTargets) {
    const scoped = [discoverFirst ? inspected : tasks[0], { ...tasks[1], targets: [panel] }, { ...tasks[2], targets: [template] }, tasks[3]];
    await batch(list(scoped));
    assert.equal(next().kind, "request_model", "explicit checklist targets alone cannot authorize a writer or relaunch the review");
  }
  const checks = ["pnpm run typecheck", "pnpm run test:ui"];
  await batch(["record_execution_contract", { summary: objective, root_causes: ["画幅控制重复且与渲染逻辑冲突"],
    changes: [panel, template].map((path, i) => ({ targets: [path], operation: "modify", change: tasks[i + 1].title, expected_outcome: tasks[i + 1].reason })),
    validations: checks.map(command => ({ kind: "finite_command", command, expected_outcome: "Pass" })),
  }]);
  const writer = await dispatch("write", "implement");
  assert.equal(state.phase, "acting");
  assert.equal(writer.implementationOperation, "modify");
  assert.deepEqual([...live.childWriteScopes.values()], [[template]]);
  await batch(["replace_in_file", edit(panel), { effectKind: "workspace_change", modelContent: "Replaced" }]);
  if (!bindTargets) assert.ok(progress().slice(1, 3).every(task => task.status !== "applied"));
  assert.equal(terminal(), null);
  await collect(writer);
  assert.equal(live.childWriteScopes.size, 0);
  assert.deepEqual(state.evidence.filter(e => e.kind === "mutation").map(e => e.target), [panel, template]);
  assert.equal(progress()[0].status, "completed");
  assert.deepEqual(progress().slice(1, 3).map(task => task.status), ["applied", "applied"]);
  if (!bindTargets) assert.ok(progress().slice(1, 3).every(task => !task.targets));
  for (const check of checks) {
    assert.notEqual(progress()[3].status, "completed", "still waiting for " + check);
    assert.equal(terminal(), null);
    const command = next();
    assert.equal(state.phase, "validating");
    schedule(command, "execute_validation");
    assert.equal(command.payload.arguments.command, check);
    const authority = command.payload.validationAuthority;
    apply({ type: "validation.completed", run, idempotencyKey: command.idempotencyKey, passed: true, authority,
      evidence: [{ id: ports.nextId("E"), kind: "validation", target: check, version: "passed" }],
      presentation: { toolName: "run_command", target: check }, ...rt.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths) });
  }
  assert.equal(progress()[3].status, "completed");
  const conclusion = next();
  assert.equal(conclusion.payload.mode, "conclude");
  schedule(conclusion, "request_model");
  apply({ type: "provider.responded", run, idempotencyKey: conclusion.idempotencyKey,
    result: { visibleText: "Changes applied and both checks passed.", toolCalls: [], diagnostics: [] } });
  const decision = terminal();
  assert.equal(decision?.resultKind, "success");
  assert.equal(next(decision).kind, "finalize_turn");
  let saved = checkpoint();
  const controllerPorts = { checkpoint: { async load() { return saved; }, async append(input) {
    const result = rt.appendRuntimeV2Checkpoint({ ...input, checkpoint: saved });
    assert.equal(result.disposition, "committed");
    saved = result.checkpoint;
    return result;
  } }, projection: { async publish() {} }, clockId: { now: ports.now, nextId: ports.nextId } };
  await new rt.RuntimeV2Controller(controllerPorts, saved).driveOnce(decision);
  await new rt.RuntimeV2Controller(controllerPorts, rt.normalizeRuntimeV2Checkpoint(structuredClone(saved))).resumeTerminalProjection();
  assert.equal(saved.aggregate.terminalOutcome?.resultKind, "success");
  assert.deepEqual(rt.decideNextCommands(saved.aggregate), []);
  assert.ok(rt.deriveRuntimeV2TurnTasks(saved.aggregate).every(task => task.status === "completed"));
  for (const type of ["run.completed", "turn.completed"]) assert.equal(saved.events.filter(e => e.type === type).length, 1);
  assert.equal(saved.events.filter(e => e.type === "projection.published" && e.audience === "final").length, 1);
}
