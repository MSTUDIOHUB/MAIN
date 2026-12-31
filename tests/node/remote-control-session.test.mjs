import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

globalThis.window = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
const disk = new Map();
const native = { invoke: async (name, data) => {
  if (name === "knowledge_list_bases") return [
    { id: "guide", name: "Manual", enabled: true, indexRevision: "r2" },
    { id: "private", name: "Private", enabled: false, indexRevision: "r2" },
  ];
  if (name === "save_project_session") {
    const saved = structuredClone({ ...data.session, storageStatus: "ok", storageRevision: (data.session.storageRevision || 0) + 1 });
    disk.set(data.workspace + ":" + saved.id, saved);
    return saved;
  }
  if (name === "load_project_session" || name === "load_project_session_meta") {
    return structuredClone(disk.get(data.workspace + ":" + data.sessionId));
  }
  if (name === "delete_project_session") {
    disk.delete(data.workspace + ":" + data.sessionId);
    return [];
  }
  return null;
}, isTauri: () => false, listen: async () => () => {} };
const starts = [];
const intakes = [];
let needsUserChoice = false;
const load = createTsModuleLoader({
  "@tauri-apps/api/core": native, "@tauri-apps/api/event": native,
  "../lib/intentPreflight": { runIntentPreflight: async req => {
    intakes.push(req);
    return {
      intent: "plan", confidence: 1, needsUserChoice, semantic: { objective: req.input, workType: "plan", answerFormat: "plan",
        requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    };
  } },
  "./submitAsyncWorkflowRun": { startSubmitAsyncWorkflowRun: input => { input.elapsedTimer.dispose(); starts.push(input); } },
});
const store = load("src/store/useAppStore.ts");
const { useAppStore } = store;
const { readProjectableState, createRemoteSessionHost, remoteSessionActions, readRemoteTranscript } = load("src/store/remoteSessionHost.ts");
const { RemoteCommandBridge } = load("src/lib/remoteControl/bridge.ts");
const { buildRemoteSnapshot, projectHistoryPage } = load("src/lib/remoteControl/projector.ts");
const kernel = load("src/lib/runtime/index.ts");
const initial = useAppStore.getState();
const workspaceKey = "/fixture";
const sessionKey = "/fixture:1";
const sessionEpoch = "epoch-1";
const target = { workspaceKey, sessionKey, sessionEpoch };

function setup() {
  starts.length = 0;
  intakes.length = 0;
  needsUserChoice = false;
  const empty = store.buildEmptySessionRuntimeSnapshot(initial, "main_mode", { sessionKey, sessionEpoch, createdAt: 5 });
  const record = { id: 1, title: "Desktop", planLifecycleEpoch: sessionEpoch, active: true, storageStatus: "temporary", recordingDisabled: true, runtimeSnapshot: empty };
  useAppStore.setState({ ...initial, currentWorkspace: workspaceKey, currentSessionId: 1,
    workspaces: [{ path: workspaceKey }], sessionsByWorkspace: { [workspaceKey]: [record] },
    config: { ...initial.config, sessionRecordingEnabled: false, workspace: workspaceKey, workflowMode: "edit" },
    ...empty, input: "desktop", contextMentions: ["local.txt"], attachedFiles: ["photo.png"], lockedComposerIntent: "plan" });
  useAppStore.getState().saveCurrentRuntimeToSession();
  let selected = null;
  const host = createRemoteSessionHost(() => selected, next => { selected = next; });
  const bridge = new RemoteCommandBridge(host);
  return { host, state: () => readProjectableState(selected), selection: () => selected,
    send: cmd => bridge.handleCommand("device", { commandId: crypto.randomUUID(), ...cmd }) };
}

test("workspace and Session selection never activate the desktop, including background creation, queueing, removal and generation rollover", async () => {
  const f = setup();
  const before = useAppStore.getState();
  assert.deepEqual(f.state().sessionTarget, target);
  const created = await f.send({ type: "create_session", workspaceKey });
  assert.equal(created.ok, true, JSON.stringify(created));
  const second = f.state().sessionTarget;
  assert.ok(second);
  assert.notEqual(second.sessionKey, sessionKey);
  assert.equal(useAppStore.getState().currentSessionId, 1);
  assert.equal(useAppStore.getState().runtimeBySessionKey[sessionKey], before.runtimeBySessionKey[sessionKey]);
  assert.equal((await f.send({ type: "send_instruction", target, text: "stale" })).ok, false);
  const actions = remoteSessionActions(f.selection());
  actions.setWebSearchEnabled(true);
  assert.equal(useAppStore.getState().webSearchEnabled, false);
  useAppStore.getState().updateRuntimeForSession(second.sessionKey, { isGenerating: true, agentStatus: "running" });
  const submitted = await f.send({ type: "send_instruction", target: second, text: "hello", mode: "queue", explicitIntent: "plan" });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.disposition, "queued");
  const queued = useAppStore.getState().runtimeBySessionKey[second.sessionKey].workspaceTurnQueue.entries;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].instruction.payload.text, "hello");
  assert.equal(queued[0].instruction.payload.dispatchHints.explicitIntent, "plan");
  assert.equal(queued[0].receipt.networkRead.enabled, false);
  assert.equal(queued[0].instruction.payload.attachedFiles?.length || 0, 0);
  assert.equal(queued[0].instruction.payload.contextMentions?.length || 0, 0);
  assert.equal(useAppStore.getState().isGenerating, false);
  assert.equal(useAppStore.getState().input, "desktop");
  assert.equal(useAppStore.getState().lockedComposerIntent, "plan");
  assert.deepEqual(useAppStore.getState().attachedFiles, ["photo.png"]);
  assert.equal((await f.send({ type: "delete_session", target: second, confirmed: true })).code, "session_busy");
  useAppStore.getState().removeSession(workspaceKey, f.selection().sessionId);
  assert.equal(f.state().sessionTarget, null);
  assert.equal(f.state().taskFlow.length, 0);
  assert.equal((await f.send({ type: "send_instruction", target: second, text: "stale" })).ok, false);
  assert.equal((await f.send({ type: "switch_session", workspaceKey, sessionId: 1 })).ok, true);
  assert.deepEqual(f.state().sessionTarget, target);
  assert.equal((await f.send({ type: "delete_session", target, confirmed: true })).code, "desktop_active");
});

test("a background queue wakes up on completion and keeps phone preferences isolated from the desktop", async () => {
  const f = setup();
  await f.send({ type: "create_session", workspaceKey });
  const selected = f.state().sessionTarget;
  const { updateRuntimeForSession } = useAppStore.getState();
  updateRuntimeForSession(selected.sessionKey, { isGenerating: true, agentStatus: "running" });
  const sent = await f.send({ type: "send_instruction", target: selected, text: "Research", mode: "queue",
    explicitIntent: "plan", webSearchEnabled: true, preferSubagents: true });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const queued = useAppStore.getState().runtimeBySessionKey[selected.sessionKey].workspaceTurnQueue.entries[0];
  assert.equal(queued.receipt.networkRead.enabled, true);
  assert.equal(queued.instruction.payload.dispatchHints.subagentPreference, "preferred");
  await f.send({ type: "switch_session", workspaceKey, sessionId: 1 });
  assert.equal(starts.length, 0);
  updateRuntimeForSession(selected.sessionKey, { isGenerating: false, agentStatus: "idle" });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].runSessionKey, selected.sessionKey);
  assert.equal(starts[0].turnInputContextSignals.subagentPreference, "preferred");
  const s = useAppStore.getState();
  assert.equal(s.currentSessionId, 1);
  assert.equal(s.webSearchEnabled, false);
  assert.equal(s.preferSubagents, false);
  const runtime = s.runtimeBySessionKey[selected.sessionKey];
  assert.equal(runtime.webSearchEnabled, false);
  assert.equal(runtime.preferSubagents, false);
  assert.equal(runtime.conversationTurns.find(t => t.id === queued.receipt.turnId).networkRead.enabled, true);
});

test("knowledge references require an enabled base and current revision and cannot smuggle workspace authority", async () => {
  const f = setup();
  useAppStore.setState({ isGenerating: true, agentStatus: "running" });
  const send = (kbId, indexRevision) => f.send({ type: "send_instruction", target,
    text: "", knowledgeReferences: [{ kbId, indexRevision, label: "forged", activationMode: "workspace_active", presetId: "fake" }] });
  assert.equal((await send("guide", "r1")).code, "knowledge_stale");
  assert.equal((await send("private", "r2")).code, "knowledge_stale");
  assert.equal((await send("guide", "r2")).ok, true);
  const queue = useAppStore.getState().workspaceTurnQueue;
  assert.equal(queue.entries.length, 1);
  assert.deepEqual(queue.entries[0].instruction.payload.knowledgeReferences, [{
    kind: "base", kbId: "guide", indexRevision: "r2", label: "Manual", activationMode: "explicit_message",
  }]);
});

test("the remote command cannot inherit foreground attachments or change a selected desktop draft", async () => {
  const f = setup();
  useAppStore.setState({ isGenerating: true, agentStatus: "running" });
  const send = { type: "send_instruction", target, text: "plain text", mode: "queue" };
  assert.equal((await f.send(send)).ok, true);
  const s = useAppStore.getState();
  assert.equal(s.workspaceTurnQueue.entries.length, 1);
  const payload = s.workspaceTurnQueue.entries[0].instruction.payload;
  assert.equal(payload.contextMentions?.length || 0, 0);
  assert.equal(payload.attachedFiles?.length || 0, 0);
  assert.equal(s.input, "desktop");
  assert.deepEqual(s.contextMentions, ["local.txt"]);
  assert.deepEqual(s.attachedFiles, ["photo.png"]);
  assert.equal((await f.send({ ...send, attachedFiles: ["../outside"] })).ok, false);
  assert.equal((await f.send({ ...send, modelId: "not-configured" })).ok, false);
  assert.equal((await f.send({ type: "create_session", workspaceKey: "/other" })).ok, false);
  useAppStore.setState({ workspaces: [{ path: workspaceKey }, { path: "/other" }] });
  assert.equal((await f.send({ type: "create_session", workspaceKey: "/other" })).ok, true);
  assert.equal(f.state().sessionTarget.workspaceKey, "/other");
  useAppStore.setState({ workspaces: [{ path: workspaceKey }] });
  assert.equal(f.state().sessionTarget, null);
  assert.equal(f.state().currentWorkspace, "");
  assert.equal(useAppStore.getState().currentWorkspace, workspaceKey);
});

function turnFixture(strategy) {
  const turn = { ...target, turnId: "turn", clientSubmissionId: "submission" };
  const run = { sessionKey, sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = null;
  const append = draft => {
    const seq = aggregate?.nextSequence ?? 0;
    aggregate = kernel.transition(aggregate, { schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: seq, eventId: "event-" + seq, at: seq + 1, ...draft });
  };
  append({ type: "turn.admitted", turn, strategy, objective: "Add a view", constraints: [], acceptanceCriteria: ["Opens"] });
  append({ type: "run.started", run, phase: strategy === "plan" ? "planning" : "observing" });
  function project() {
    const checkpoint = kernel.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
    useAppStore.setState({
      runtimeV2Checkpoints: { turn: checkpoint }, currentTurnId: "turn",
      harnessRunMarker: { ...run, status: "paused", startedAt: 1, instanceId: "instance" },
      conversationTurns: [{ id: "turn", userPrompt: "Add a view", intent: strategy,
        mode: strategy === "plan" ? "plan" : "edit", blockIds: [], status: "paused", createdAt: 1 }],
    });
    return aggregate;
  }
  return { turn, run, append, project };
}

test("a Plan review shows the exact document even with no legacy artifact or a same-path decoy, rejects stale revisions", async () => {
  const f = setup();
  const { turn, run, append, project } = turnFixture("plan");
  const adapter = load("src/store/runtime/workPlanAdapter.ts");
  const { applyReviewProjection } = load("src/store/runtime/planReviewProjection.ts");
  const plan = kernel.sealWorkPlanV1({ id: "plan", revision: 2, createdAt: 2, evidence: [],
    draft: { schemaVersion: "work-plan.v1", objective: "Add a view", summary: "Render a single page.", findings: [],
      steps: [{ title: "Add view", operation: "create", targets: ["view.ts"], basis: [], change: "Render the page.", expectedOutcome: "Page opens.", dependsOn: [] }],
      validations: [{ stepIndexes: [0], kind: "finite_command", command: "npm test", expectedOutcome: "Tests pass.", required: true }], risks: [], assumptions: [], blockingQuestions: [] } });
  const documentRef = { owner: { workspace: workspaceKey, sessionKey, sessionEpoch, turnId: "turn" },
    documentId: "plan-doc", revision: 1, contentHash: createHash("sha256").update(plan.markdown).digest("hex"),
    path: "/fixture/.MAIN/plans/plan-doc/rev-1.md", title: plan.draft.objective, kind: "plan" };
  const commit = adapter.createRuntimeV2PlanReviewCommit({ plan, turn, run, requestId: "review", createdAt: 3, documentRef });
  append({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "planning", run, idempotencyKey: "save", payload: { toolName: "save_plan_document", runtimeOwnedPlanArtifact: true, target: documentRef.documentId } } });
  append({ type: "tool.completed", run, idempotencyKey: "save", status: "succeeded", modelContent: JSON.stringify({ planDocument: documentRef, markdown: plan.markdown }), evidence: [] });
  append({ type: "work_plan.sealed", run, workPlan: adapter.toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit: commit });
  project();
  applyReviewProjection({ set: useAppStore.setState }, commit);
  const current = () => buildRemoteSnapshot(f.state(), 1).activeActionRequest;
  assert.equal(current().markdownPreview, plan.markdown);
  assert.equal((await f.send({ type: "plan_review_decision", decision: "approve", identity: current().identity,
    feedback: "Change the scope first" })).code, "conflicting_feedback");
  useAppStore.setState({ planArtifacts: [{ content: "DECOY", path: documentRef.path }] });
  assert.equal(current().markdownPreview, plan.markdown);
  const request = useAppStore.getState().activeActionRequest;
  useAppStore.setState({ activeActionRequest: { ...request, documentRef: { ...documentRef, revision: 2 } } });
  assert.equal(current().markdownPreview, "");
  assert.equal((await f.send({ type: "plan_review_decision", decision: "approve", identity: current().identity })).code, "plan_unavailable");
  useAppStore.setState({ activeActionRequest: null });
  const snapshot = () => buildRemoteSnapshot(f.state(), 2);
  assert.equal(snapshot().planArtifacts.length, 1);
  assert.equal(snapshot().planArtifacts[0].contentPreview, plan.markdown);
  assert.equal(snapshot().planArtifacts[0].id, documentRef.documentId);
  assert.equal(snapshot().activeActionRequest, null);
  const visible = useAppStore.getState().conversationTurns[0];
  useAppStore.setState({ conversationTurns: [{ ...visible, planDocument: { ...documentRef, revision: 99 } }] });
  assert.deepEqual(snapshot().planArtifacts, []);
  useAppStore.setState({ conversationTurns: [{ ...visible, planDocument: {
    ...documentRef, owner: { ...documentRef.owner, sessionEpoch: "previous" },
  } }] });
  assert.deepEqual(snapshot().planArtifacts, []);
});

test("an execution blocker choice resumes the original Run instead of enqueueing a new message", async () => {
  const f = setup();
  const { run, append, project } = turnFixture("execute");
  append({ type: "run.paused", run, blocker: { requestId: "choice", reasonCode: "recovery_stalled", evidenceSequence: 1,
    message: "Check prerequisite", options: ["recheck", "stop"] } });
  const { projectRuntimeV2ExecutionBlocker } = load("src/store/runtime/executionBlocker.ts");
  projectRuntimeV2ExecutionBlocker({ aggregate: project(), get: useAppStore.getState, set: useAppStore.setState, language: "zh" });
  const snap = buildRemoteSnapshot(f.state(), 1);
  assert.equal(snap.stopTarget.attemptId, "attempt");
  const command = { type: "user_choice_decision", kind: "reply_option", optionValue: "recheck", identity: snap.activeActionRequest.identity };
  const ack = await f.send(command);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const s = useAppStore.getState();
  assert.equal(s.workspaceTurnQueue.entries.length, 0);
  assert.equal(s.activeActionRequest, null);
  assert.equal(s.runtimeV2Checkpoints.turn.aggregate.run.blocker.decision, "recheck");
  assert.equal((await f.send(command)).ok, false);
  assert.equal(s.input, "desktop");
  assert.deepEqual(s.contextMentions, ["local.txt"]);
  assert.deepEqual(s.attachedFiles, ["photo.png"]);
});

test("stop rejects a retired marker and cancels only the selected paused Run when desktop focus changes", async () => {
  const f = setup();
  const { run, append, project } = turnFixture("execute");
  append({ type: "run.paused", run, blocker: { requestId: "stop-test", reasonCode: "recovery_stalled", evidenceSequence: 1,
    message: "Check prerequisite", options: ["recheck", "stop"] } });
  const { projectRuntimeV2ExecutionBlocker } = load("src/store/runtime/executionBlocker.ts");
  projectRuntimeV2ExecutionBlocker({ aggregate: project(), get: useAppStore.getState, set: useAppStore.setState, language: "zh" });
  const marker = useAppStore.getState().harnessRunMarker;
  const snap = buildRemoteSnapshot(f.state(), 1);
  const stop = { type: "stop_generation", target: snap.stopTarget };
  useAppStore.setState({ harnessRunMarker: { ...marker, activeRunId: "new-run" } });
  assert.equal((await f.send(stop)).code, "stop_target_mismatch");
  useAppStore.setState({ harnessRunMarker: marker });
  assert.equal((await f.send({ type: "switch_session", workspaceKey, sessionId: 1 })).ok, true);
  const other = store.buildNewSessionRecord({ state: useAppStore.getState(), scopeKey: workspaceKey, affinity: "main_mode", language: "zh" });
  const abort = new AbortController();
  const { sessionsByWorkspace } = useAppStore.getState();
  useAppStore.setState({
    ...other.runtimeSnapshot, currentSessionId: other.id, input: "private desktop draft",
    abortController: abort, isGenerating: true, agentStatus: "running",
    sessionsByWorkspace: { [workspaceKey]: [other, ...sessionsByWorkspace[workspaceKey]] },
  });
  useAppStore.getState().saveCurrentRuntimeToSession();
  const accepted = await f.send(stop);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await new Promise(resolve => setTimeout(resolve, 60));
  const s = useAppStore.getState();
  assert.equal(s.currentSessionId, other.id);
  assert.equal(s.input, "private desktop draft");
  assert.equal(s.isGenerating, true);
  assert.equal(abort.signal.aborted, false);
  assert.equal(s.runtimeBySessionKey[sessionKey].conversationTurns[0].runtimeOutcome?.resultKind, "canceled");
  assert.equal((await f.send(stop)).code, "stop_target_mismatch");
});

test("a background remote instruction reaches the existing workflow with isolated model and Session ownership", async () => {
  const f = setup();
  const s = useAppStore.getState();
  useAppStore.setState({ config: { ...s.config, activeProfile: "cloud",
    local: { ...s.config.local, model: "local-fixture" } } });
  await f.send({ type: "create_session", workspaceKey });
  const selected = f.state().sessionTarget;
  const sent = await f.send({ type: "send_instruction", target: selected, modelId: "local", explicitIntent: "plan", text: "Plan this" });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await new Promise(resolve => setTimeout(resolve, 40));
  const latest = useAppStore.getState();
  assert.equal(starts.length, 1, JSON.stringify(f.state().taskFlow));
  assert.equal(starts[0].runSessionKey, selected.sessionKey);
  assert.equal(starts[0].sessionGet().config.activeProfile, "local");
  assert.equal(starts[0].hasSessionRuntimeOwnership(), true);
  assert.equal(latest.config.activeProfile, "cloud");
  assert.equal(latest.currentSessionId, 1);
  assert.equal(latest.input, "desktop");
  assert.equal(latest.taskFlow.length, 0);
  assert.equal(starts[0].mentionSnapshot.length, 0);
  assert.equal(starts[0].attachedFilesSnapshot.length, 0);
  starts[0].sessionSet({ elapsedTime: 10, input: "not desktop" });
  assert.equal(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].elapsedTime, 10);
  assert.equal(useAppStore.getState().elapsedTime, 0);
  assert.equal(useAppStore.getState().input, "desktop");
  assert.equal((await f.send({ type: "switch_session", workspaceKey, sessionId: 1 })).ok, true);
  starts[0].sessionSet({ elapsedTime: 11 });
  assert.equal(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].elapsedTime, 11);
  useAppStore.getState().removeSession(workspaceKey, starts[0].runSessionId);
  assert.equal(starts[0].hasSessionRuntimeOwnership(), false);
  starts[0].sessionSet({ elapsedTime: 12 });
  assert.equal(useAppStore.getState().runtimeBySessionKey[selected.sessionKey], undefined);
});

test("Global Chat is available after pairing and submits without a workspace, file context or desktop draft", async () => {
  const f = setup();
  const global = store.GLOBAL_CHAT_KEY;
  const create = { type: "create_session", workspaceKey: global };
  assert.ok(f.state().workspaces.some(w => w.global && w.available));
  assert.equal((await f.send(create)).ok, true);
  const snap = buildRemoteSnapshot(f.state(), 1);
  assert.equal(snap.workspace.global, true);
  assert.equal(snap.workspace.available, true);
  const remote = remoteSessionActions(f.selection());
  assert.equal(remote.currentWorkspace, "");
  assert.equal(remote.config.workflowMode, "chat");
  const send = { type: "send_instruction", text: "Make a plan", explicitIntent: "plan", target: snap.sessionTarget, webSearchEnabled: true };
  assert.equal((await f.send({ ...send, contextMentions: ["file.ts"] })).ok, false);
  const result = await f.send(send);
  assert.equal(result.ok, true, JSON.stringify(result));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(starts.length, 1, JSON.stringify(f.state().taskFlow));
  assert.equal(starts[0].runScopeKey, global);
  assert.equal(starts[0].options.remoteWebSubmission, true);
  assert.equal(starts[0].runWorkspace, "");
  assert.equal(starts[0].sessionGet().input, "");
  assert.equal(starts[0].sessionGet().conversationTurns.at(-1).networkRead.enabled, true);
  assert.equal(starts[0].sessionGet().webSearchEnabled, false);
  assert.equal(useAppStore.getState().currentSessionId, 1);
  assert.equal(useAppStore.getState().input, "desktop");
  assert.deepEqual(starts[0].mentionSnapshot, []);
  assert.deepEqual(starts[0].attachedFilesSnapshot, []);
});

test("a paired Global Chat selects one manual skill by reference and admits its instructions without changing the desktop draft", async () => {
  const f = setup();
  const skill = { name: "review", desc: "Inspect", type: "instruction", active: true, allowImplicitInvocation: false };
  useAppStore.setState({ skills: [
    { ...skill, id: "first", content: "Use the first checklist." },
    { ...skill, id: "second", content: "Use the second checklist." },
  ] });
  await f.send({ type: "create_session", workspaceKey: store.GLOBAL_CHAT_KEY });
  const target = f.state().sessionTarget;
  const { runRemoteWorkbench } = load("src/store/remoteWorkbench.ts");
  const { entries } = await runRemoteWorkbench(target, { kind: "skillPicker" }, remoteSessionActions(f.selection()), () => true, "picker");
  assert.equal(entries.length, 2);
  const { encodeSkillDraft } = load("src/lib/skillMentions.ts");
  const text = encodeSkillDraft("Check the text", [entries[1]]);
  const result = await f.send({ type: "send_instruction", target, text });
  assert.ok(result.ok, JSON.stringify(result));
  await new Promise(resolve => setTimeout(resolve, 40));
  const [run] = starts;
  assert.equal(run.runWorkspace, "");
  assert.equal(run.text, text);
  const { instructions } = await run.refreshWorkspaceAdmission(run.runWorkspace, run.text, { includeProjectBaseline: false, mcp: "cached" });
  assert.deepEqual(instructions.skillCatalog.explicitSkillIds, ["panel:second"]);
  const { systemInstruction } = load("src/store/runtime/executionProviderSystemInstruction.ts");
  const system = systemInstruction({ get: run.sessionGet, context: {
    ...run, readOnlyStrategy: "chat", skillCatalog: instructions.skillCatalog,
  } }, run.text);
  assert.match(system, /Use the second checklist/);
  assert.doesNotMatch(system, /Use the first checklist/);
  assert.equal(useAppStore.getState().input, "desktop");
});

async function setupVisibleGlobalChat() {
  const f = setup();
  await f.send({ type: "create_session", workspaceKey: store.GLOBAL_CHAT_KEY });
  const target = f.state().sessionTarget;
  const { config, runtimeBySessionKey } = useAppStore.getState();
  useAppStore.setState({
    ...runtimeBySessionKey[target.sessionKey], currentWorkspace: "", currentSessionId: f.selection().sessionId,
    config: { ...config, activeProfile: "local", local: { ...config.local, model: "phone" }, workspace: "", workflowMode: "chat" },
    fullAccess: true, autoApproveTools: true, lockedComposerIntent: null, input: "",
  });
  useAppStore.getState().saveCurrentRuntimeToSession();
  return { ...f, target };
}

test("a phone message inherits active Full Access and syncs desktop intent choice in a Full Access chat", async () => {
  const f = await setupVisibleGlobalChat();
  needsUserChoice = true;
  const result = await f.send({ type: "send_instruction", text: "Check my files", explicitIntent: "plan", target: f.target });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(useAppStore.getState().pendingRunDecision?.remoteWebSubmission, true);
  assert.ok(f.state().pendingRunDecision);
  assert.equal(starts.length, 0);
  needsUserChoice = false;
  useAppStore.getState().resolvePendingRunDecision("plan");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].options.remoteWebSubmission, true);
  assert.equal(intakes.length, 2);
  assert.ok(intakes.every(input => input.fullAccess === true));
  assert.equal(useAppStore.getState().fullAccess, true);
});

test("a visible queued phone message preserves overrides and active Full Access while keeping epoch guards", async () => {
  const f = await setupVisibleGlobalChat();
  useAppStore.setState({ isGenerating: true, agentStatus: "running", currentTurnId: "previous" });
  const result = await f.send({ type: "send_instruction", text: "Scan cache", explicitIntent: "plan", target: f.target,
    modelId: "local", webSearchEnabled: true });
  assert.equal(result.disposition, "queued", JSON.stringify(result));
  const queued = useAppStore.getState().queuedUserMessage;
  useAppStore.setState({ isGenerating: false, agentStatus: "idle" });
  let pending;
  const replay = () => useAppStore.getState().sendMessage(queued.text, undefined, {
    queuedUserMessageId: queued.id, submissionOriginSessionKey: f.target.sessionKey,
    runtimeIntentOverride: queued.runtimeIntentOverride, explicitIntent: "plan",
    onQueuedReplayPreflight: promise => { pending = promise; },
  });
  useAppStore.setState({ queuedUserMessage: { ...queued, remoteWeb: { ...queued.remoteWeb, sessionEpoch: "old" } } });
  assert.equal(replay(), false);
  useAppStore.setState({ queuedUserMessage: queued });
  assert.equal(replay(), true);
  await pending;
  assert.equal(starts.length, 1);
  assert.equal(starts[0].options.remoteWebSubmission, true);
  assert.equal(starts[0].options.webSearchEnabledOverride, true);
  assert.equal(intakes.length, 1);
  assert.equal(intakes[0].fullAccess, true);
  assert.equal(useAppStore.getState().queuedUserMessage, null);
});

test("a remote request reaching the busy send gate keeps its owner and overrides", async () => {
  const f = await setupVisibleGlobalChat();
  useAppStore.setState({ isGenerating: true, agentStatus: "running", currentTurnId: "previous" });
  const owner = remoteSessionActions(f.selection());
  let pending;
  owner.sendMessage("Check files", undefined, {
    submissionOriginSessionKey: f.target.sessionKey, remoteWebSubmission: true, webSearchEnabledOverride: true,
    onQueuedReplayPreflight: promise => { pending = promise; },
  });
  await pending;
  assert.deepEqual(useAppStore.getState().queuedUserMessage?.remoteWeb, {
    sessionEpoch: f.target.sessionEpoch, modelId: "local", webSearchEnabled: true,
  });
});

test("a phone sees popups and controls under Full Access and can respond or stop", async () => {
  const f = setup();
  const { run, append, project } = turnFixture("execute");
  append({ type: "run.paused", run, blocker: { requestId: "choice", reasonCode: "recovery_stalled", evidenceSequence: 1,
    message: "Check prerequisite", options: ["recheck", "stop"] } });
  const { projectRuntimeV2ExecutionBlocker } = load("src/store/runtime/executionBlocker.ts");
  projectRuntimeV2ExecutionBlocker({ aggregate: project(), get: useAppStore.getState, set: useAppStore.setState, language: "zh" });
  const identity = buildRemoteSnapshot(f.state(), 1).activeActionRequest.identity;
  useAppStore.setState({ fullAccess: true, autoApproveTools: true });
  assert.equal(f.state().activeActionRequest?.requestId, "choice");
  assert.deepEqual(f.state().autoReview, { enabled: true, locked: true, fullAccess: true, fullAccessLocked: true });
  assert.equal(f.state().stopTarget.runId, run.runId);
  assert.equal((await f.send({ type: "stop_generation", target: f.state().stopTarget })).ok, true);
});

test("a queued Global Chat preserves the chosen model and search setting, with no desktop message replacement", async () => {
  const f = setup();
  const global = store.GLOBAL_CHAT_KEY;
  const s = useAppStore.getState();
  useAppStore.setState({ config: { ...s.config, activeProfile: "cloud", local: { ...s.config.local, model: "phone" } } });
  await f.send({ type: "create_session", workspaceKey: global });
  const selected = f.state().sessionTarget;
  const turn = { id: "busy", status: "running", intent: "discuss", userPrompt: "Hi", blockIds: [], createdAt: 10 };
  s.updateRuntimeForSession(selected.sessionKey, {
    isGenerating: true, agentStatus: "running", conversationTurns: [turn], currentTurnId: turn.id,
  });
  const send = { type: "send_instruction", text: "Hello", explicitIntent: "chat", target: selected,
    modelId: "local", webSearchEnabled: true };
  assert.equal((await f.send(send)).disposition, "queued");
  assert.equal((await f.send({ ...send, text: "replacement" })).code, "session_busy");
  const queued = useAppStore.getState().runtimeBySessionKey[selected.sessionKey].queuedUserMessage;
  assert.equal(queued.text, "Hello");
  assert.deepEqual(store.normalizeQueuedUserMessage(queued).remoteWeb, {
    sessionEpoch: selected.sessionEpoch, modelId: "local", webSearchEnabled: true,
  });
  s.updateRuntimeForSession(selected.sessionKey, { isGenerating: false, agentStatus: "idle",
    conversationTurns: [{ ...turn, status: "done", runtimeOutcome: { status: "completed", resultKind: "success" } }] });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(starts.length, 1, JSON.stringify(f.state().taskFlow));
  assert.equal(starts[0].runSessionKey, selected.sessionKey);
  assert.equal(starts[0].options.remoteWebSubmission, true);
  assert.equal(starts[0].sessionGet().config.activeProfile, "local");
  assert.equal(starts[0].sessionGet().conversationTurns.at(-1).networkRead.enabled, true);
  assert.equal(useAppStore.getState().input, "desktop");
  assert.equal(useAppStore.getState().config.activeProfile, "cloud");
});

test("a recorded background admission is restored from the native persistence boundary, with a stale target rejected after replacement", async () => {
  const f = setup();
  useAppStore.setState({ config: { ...useAppStore.getState().config, sessionRecordingEnabled: true } });
  await f.send({ type: "create_session", workspaceKey });
  const selected = f.state().sessionTarget;
  const { sessionId } = f.selection();
  useAppStore.getState().updateRuntimeForSession(selected.sessionKey, { isGenerating: true, agentStatus: "running" });
  const sent = await f.send({ type: "send_instruction", target: selected, text: "keep this instruction", mode: "queue" });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const persisted = disk.get(selected.sessionKey);
  assert.equal(persisted.runtimeSnapshot.workspaceTurnQueue.entries[0].instruction.payload.text, "keep this instruction");
  assert.equal(persisted.runtimeSnapshot.workspaceTurnQueue.entries[0].instruction.payload.dispatchHints.remoteWeb, true);
  assert.equal(persisted.planLifecycleEpoch, selected.sessionEpoch);
  const state = useAppStore.getState();
  useAppStore.setState({
    runtimeBySessionKey: { [sessionKey]: state.runtimeBySessionKey[sessionKey] },
    sessionsByWorkspace: { [workspaceKey]: state.sessionsByWorkspace[workspaceKey].map(s => s.id === sessionId
      ? { ...s, messages: [], runtimeSnapshot: undefined, storageStatus: "ok" } : s) },
  });
  const restored = await f.send({ type: "switch_session", workspaceKey, sessionId });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.deepEqual(f.state().sessionTarget, selected);
  assert.ok(f.state().taskFlow.some(b => b.type === "user" && b.content === "keep this instruction"));
  const oldActions = remoteSessionActions(f.selection());
  state.updateSession(workspaceKey, sessionId, { planLifecycleEpoch: "replacement" });
  oldActions.setWebSearchEnabled(true);
  assert.equal(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].webSearchEnabled, false);
  assert.equal((await f.send({ type: "send_instruction", target: selected, text: "stale" })).ok, false);
  assert.equal(useAppStore.getState().currentSessionId, 1);
  assert.equal(useAppStore.getState().input, "desktop");
});

test("a partial desktop transcript exposes older pages on the phone without changing the desktop or reading a replaced generation", async () => {
  const f = setup();
  const older = { type: "user", id: 41, content: "older", turnId: "first" };
  const hidden = { type: "agent", id: 42, audience: "internal", content: "hidden", turnId: "first" };
  const latest = { type: "agent", id: 43, content: "newer", turnId: "second" };
  const prior = useAppStore.getState().sessionsByWorkspace[workspaceKey][0];
  const record = { ...prior, storageStatus: "ok", recordingDisabled: false };
  disk.set(sessionKey, { ...record, messages: [older, hidden, { ...latest, content: "stale" }] });
  try {
    useAppStore.setState({ sessionsByWorkspace: { [workspaceKey]: [record] }, transcriptPartial: true,
      transcriptLoadedTurns: 1, transcriptTotalTurns: 2, taskFlow: [latest] });
    const s = useAppStore.getState();
    const snap = buildRemoteSnapshot(f.state(), 1);
    assert.equal(snap.hasOlderBlocks, true);
    assert.deepEqual(snap.blocks.map(b => b.id), [43]);
    const full = await readRemoteTranscript(s);
    assert.equal(full.at(-1).content, "newer");
    const history = projectHistoryPage(full, true, latest.id);
    assert.deepEqual(history.blocks.map(b => b.id), [41]);
    assert.equal(history.more, false);
    assert.equal(useAppStore.getState().taskFlow, s.taskFlow);
    assert.equal(useAppStore.getState().input, "desktop");
    const changed = readRemoteTranscript(s);
    s.updateSession(workspaceKey, 1, { planLifecycleEpoch: "replacement" });
    await assert.rejects(changed, /会话已变更/);
    disk.set(sessionKey, { ...record, planLifecycleEpoch: "retired" });
    await assert.rejects(readRemoteTranscript(s), /会话已变更/);
  } finally {
    disk.delete(sessionKey);
  }
});

test("paged history restores a task receipt from disk without installing it in the desktop or disclosing the raw checkpoint", async () => {
  const f = setup();
  const { run, append, project } = turnFixture("execute");
  const args = { tasks: [{ title: "Check imported scene", status: "completed", id: "inspect" }] };
  append({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "observing", run,
    idempotencyKey: "tasks", payload: { toolName: "update_tasks", toolCallId: "internal-action-id", arguments: args } } });
  append({ type: "tool.completed", run, idempotencyKey: "tasks", status: "succeeded",
    effectKind: "observation", modelContent: JSON.stringify(args), evidence: [] });
  project();
  const prior = useAppStore.getState();
  const [turn] = prior.conversationTurns;
  const record = { ...prior.sessionsByWorkspace[workspaceKey][0], storageStatus: "ok", recordingDisabled: false };
  const older = { id: 21, turnId: "turn", type: "user", content: turn.userPrompt };
  const recent = { id: 22, turnId: "new", type: "user", content: "Later question" };
  disk.set(sessionKey, { ...record, messages: [older, recent], runtimeSnapshot: { ...record.runtimeSnapshot,
    conversationTurns: [{ ...turn, blockIds: [21] }], runtimeV2Checkpoints: prior.runtimeV2Checkpoints } });
  try {
    useAppStore.setState({ sessionsByWorkspace: { [workspaceKey]: [record] }, transcriptPartial: true,
      taskFlow: [recent], currentTurnId: "new", runtimeV2Checkpoints: {}, harnessRunMarker: null,
      conversationTurns: [{ ...turn, id: "new", userPrompt: recent.content, blockIds: [22] }] });
    assert.equal(buildRemoteSnapshot(f.state(), 1).blocks[0].taskProgress, undefined);
    const { runRemoteWorkbench } = load("src/store/remoteWorkbench.ts");
    const page = await runRemoteWorkbench(target, { kind: "history", before: recent.id },
      useAppStore.getState(), () => true, "earlier");
    assert.equal(page.blocks.length, 1);
    assert.equal(page.blocks[0].taskProgress.turnId, "turn");
    assert.equal(page.blocks[0].taskProgress.tasks[0].text, "Check imported scene");
    assert.doesNotMatch(JSON.stringify(page), /internal-action-id|command.scheduled|modelContent/);
    assert.deepEqual(useAppStore.getState().runtimeV2Checkpoints, {});
    assert.deepEqual(useAppStore.getState().taskFlow, [recent]);
  } finally {
    disk.delete(sessionKey);
  }
});

test("new, rename, pin, fork and delete affect only the selected project and branch", async () => {
  const f = setup();
  const now = Date.now();
  const completed = { id: "completed", userPrompt: "What changed?", title: "summary", status: "done",
    blockIds: [11, 12], mode: "edit", createdAt: now, runtimeOutcome: {
      status: "completed", resultKind: "success", reason: "done", updatedAt: now, runId: "run", parentRunId: null } };
  useAppStore.setState({ currentTurnId: completed.id, conversationTurns: [completed],
    taskFlow: [{ type: "user", id: 11, turnId: completed.id, content: completed.userPrompt },
      { type: "agent", id: 12, turnId: completed.id, content: "One file.", visibility: "assistant_final" }] });
  assert.equal((await f.send({ type: "pin_workspace", workspaceKey, pinned: true })).ok, true);
  assert.equal(f.state().workspaces[0].pinned, true);
  const fork = await f.send({ type: "fork_session", target, turnId: completed.id });
  assert.equal(fork.ok, true, JSON.stringify(fork));
  const forked = f.state().sessionTarget;
  assert.notEqual(forked.sessionKey, sessionKey);
  assert.equal(f.state().taskFlow.some(b => b.content === "One file."), true);
  assert.equal((await f.send({ type: "rename_session", target: forked, title: " New\nbranch " })).ok, true);
  const item = buildRemoteSnapshot(f.state(), 4).sessions.find(r => r.active);
  assert.equal(item.forkedFromId, 1);
  assert.equal(item.title, "New branch");
  assert.equal((await f.send({ type: "delete_session", target: forked })).code, "confirmation_required");
  assert.equal((await f.send({ type: "delete_session", target: forked, confirmed: true })).ok, true);
  assert.equal(f.state().sessionTarget, null);
  assert.equal(useAppStore.getState().currentSessionId, 1);
  assert.equal(useAppStore.getState().sessionsByWorkspace[workspaceKey].length, 1);
  assert.equal(useAppStore.getState().input, "desktop");
});

test("simultaneous clients can resolve a pending choice only once, with no desktop attachment replay", async () => {
  const f = setup();
  const { run, append, project } = turnFixture("execute");
  append({ type: "run.paused", run, blocker: { requestId: "choice", reasonCode: "intent_clarification", evidenceSequence: 1,
    message: "Engine?", options: ["recheck", "stop"], clarification: { question: "Name the target engine", choices: ["Unity", "Godot"] } } });
  const { projectRuntimeV2ExecutionBlocker } = load("src/store/runtime/executionBlocker.ts");
  projectRuntimeV2ExecutionBlocker({ aggregate: project(), get: useAppStore.getState, set: useAppStore.setState, language: "zh" });
  const identity = buildRemoteSnapshot(f.state(), 1).activeActionRequest.identity;
  const cmd = { type: "user_choice_decision", kind: "reply_option", identity };
  const replies = await Promise.all([
    f.send({ ...cmd, optionValue: "My engine", isCustomReply: true }),
    f.send({ ...cmd, optionValue: "Godot" }),
  ]);
  assert.equal(replies.filter(item => item.ok).length, 1, JSON.stringify(replies));
  assert.equal(useAppStore.getState().runtimeV2Checkpoints.turn.aggregate.run.blocker.decisionReply, "My engine");
  assert.equal(useAppStore.getState().workspaceTurnQueue.entries.length, 0);
});

test("only explicit composer toggles sync the exact session and survive a queued instruction", async () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const snapshot = seq => buildRemoteSnapshot(f.state(), seq);
  const first = snapshot(1);
  assert.deepEqual(first.composerPreferences, { webSearchEnabled: false, preferSubagents: false });
  useAppStore.getState().setWebSearchEnabled(true);
  assert.deepEqual(diffSnapshots(first, snapshot(2)).composerPreferences, { webSearchEnabled: true, preferSubagents: false });
  const toggle = { type: "set_composer_preference", target, preference: "preferSubagents", enabled: true };
  assert.equal((await f.send({ ...toggle, enabled: "true" })).ok, false);
  assert.equal((await f.send({ ...toggle, preference: "fullAccess" })).ok, false);
  assert.equal((await f.send({ ...toggle, target: { ...target, sessionEpoch: "old" } })).code, "session_target_mismatch");
  assert.equal((await f.send(toggle)).ok, true);
  assert.equal(useAppStore.getState().preferSubagents, true);
  assert.equal(useAppStore.getState().input, "desktop");
  assert.equal(useAppStore.getState().autoApproveTools, false);
  assert.equal(useAppStore.getState().fullAccess, false);
  assert.equal((await f.send({ type: "create_session", workspaceKey })).ok, true);
  const selected = f.state().sessionTarget;
  assert.deepEqual(snapshot(3).composerPreferences, first.composerPreferences);
  assert.equal((await f.send({ ...toggle, enabled: false })).code, "session_target_mismatch");
  assert.equal((await f.send({ ...toggle, target: selected })).ok, true);
  const set = patch => useAppStore.getState().updateRuntimeForSession(selected.sessionKey, patch);
  set({ isGenerating: true, agentStatus: "running" });
  assert.equal((await f.send({ ...toggle, target: selected, enabled: false })).code, "session_busy");
  assert.equal((await f.send({ ...toggle, target: selected, preference: "webSearchEnabled" })).ok, true);
  const both = { webSearchEnabled: true, preferSubagents: true };
  const queued = await f.send({ type: "send_instruction", target: selected, text: "Research", mode: "queue", ...both });
  assert.equal(queued.ok, true);
  assert.deepEqual(snapshot(4).composerPreferences, both);
  assert.equal(f.state().sessionTarget.sessionEpoch, selected.sessionEpoch);
  assert.equal((await f.send({ ...toggle, target: selected, preference: "webSearchEnabled", enabled: false })).ok, true);
  assert.equal(useAppStore.getState().webSearchEnabled, true);
  assert.equal(f.state().composerPreferences.webSearchEnabled, false);
  const saved = useAppStore.getState().runtimeBySessionKey[selected.sessionKey].workspaceTurnQueue.entries[0];
  assert.equal(saved.receipt.networkRead.enabled, true);
  assert.equal(saved.instruction.payload.dispatchHints.subagentPreference, "preferred");
  set({ fullAccess: true });
  assert.deepEqual(snapshot(5).composerPreferences, { webSearchEnabled: false, preferSubagents: true });
  assert.equal((await f.send({ ...toggle, target: selected, preference: "webSearchEnabled" })).ok, true);
});

test("Auto Review and Full Access sync in both directions for the selected generation, never changes another session, and locks during a run", async () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const snapshot = seq => buildRemoteSnapshot(f.state(), seq);
  const initialSnapshot = snapshot(1);
  assert.deepEqual(initialSnapshot.autoReview, { enabled: false, locked: false, fullAccess: false, fullAccessLocked: false });
  useAppStore.getState().setAutoApproveTools(true);
  assert.deepEqual(diffSnapshots(initialSnapshot, snapshot(2)).autoReview, { enabled: true, locked: false, fullAccess: false, fullAccessLocked: false });
  assert.equal((await f.send({ type: "set_auto_review", target, enabled: false })).ok, true);
  assert.equal(useAppStore.getState().autoApproveTools, false);
  assert.deepEqual(useAppStore.getState().autoApproveToolScopes, []);

  assert.equal((await f.send({ type: "create_session", workspaceKey })).ok, true);
  const selected = snapshot(3).sessionTarget;
  const enable = { type: "set_auto_review", target: selected, enabled: true, confirmed: true };
  assert.equal((await f.send({ ...enable, target })).code, "session_target_mismatch");
  assert.equal((await f.send({ ...enable, target: { ...selected, sessionEpoch: "retired" } })).code, "session_target_mismatch");
  assert.equal((await f.send({ ...enable, confirmed: undefined })).code, "invalid_decision");
  assert.equal((await f.send({ ...enable, enabled: "true" })).code, "invalid_decision");
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: true, fullAccess: true })).code, "invalid_decision");
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: false, fullAccess: true, confirmed: true })).code, "invalid_decision");
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: true, fullAccess: true, confirmed: true })).ok, true);
  assert.deepEqual(snapshot(4).autoReview, { enabled: true, locked: false, fullAccess: true, fullAccessLocked: false });
  assert.equal(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].fullAccess, true);
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: true })).ok, true);
  assert.deepEqual(snapshot(4).autoReview, { enabled: true, locked: false, fullAccess: false, fullAccessLocked: false });
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: false })).ok, true);
  assert.equal(snapshot(4).autoReview.enabled, false);
  const { updateRuntimeForSession } = useAppStore.getState();
  updateRuntimeForSession(selected.sessionKey, { isGenerating: true, agentStatus: "running" });
  assert.equal((await f.send({ type: "set_auto_review", target: selected, enabled: true, fullAccess: true, confirmed: true })).code, "session_busy");
  assert.equal((await f.send(enable)).ok, true);
  assert.deepEqual(snapshot(5).autoReview, { enabled: true, locked: true, fullAccess: false, fullAccessLocked: true });
  assert.equal(useAppStore.getState().autoApproveTools, false);
  assert.ok(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].autoApproveToolScopes.length);
  const disable = { type: "set_auto_review", target: selected, enabled: false };
  assert.equal((await f.send(disable)).code, "session_busy");
  assert.equal((await f.send({ ...disable, confirmed: true })).ok, false);
  updateRuntimeForSession(selected.sessionKey, { isGenerating: false, agentStatus: "idle" });
  assert.deepEqual(snapshot(6).autoReview, { enabled: true, locked: false, fullAccess: false, fullAccessLocked: false });
  assert.equal((await f.send(disable)).ok, true);
  assert.deepEqual(useAppStore.getState().runtimeBySessionKey[selected.sessionKey].autoApproveToolScopes, []);
});

test("Auto Review never answers the current request and only its exact decision can release a tool", async () => {
  const f = setup();
  const resolved = [];
  const snapshot = () => buildRemoteSnapshot(f.state(), 1);
  const request = { kind: "tool_permission", status: "pending", sessionKey, turnId: "turn", runId: "run",
    requestId: "request", taskId: 6, toolCallId: "call", toolName: "run_command", target: "build", risk: "shell" };
  const args = { command: "echo token=secret-value " + "a".repeat(500) + " && check-suffix" };
  const call = { name: "run_command", toolCallId: "call", arguments: args };
  useAppStore.setState({
    agentStatus: "pending_review", currentTurnId: "turn", pendingReviewTaskId: 6,
    harnessRunMarker: { status: "running", sessionKey, turnId: "turn", runId: "run" },
    pendingReviewResolve: result => resolved.push(result.action), pendingToolCall: call, activeActionRequest: request,
  });
  const review = snapshot().activeActionRequest;
  assert.match(review.argumentDisclosure.detail, /check-suffix$/);
  assert.doesNotMatch(JSON.stringify(review), /secret-value/);
  useAppStore.setState({ pendingToolCall: { ...call, toolCallId: "another" } });
  assert.equal(snapshot().activeActionRequest.argumentDisclosure, undefined);
  useAppStore.setState({ pendingToolCall: call });
  assert.equal((await f.send({ type: "set_auto_review", target, enabled: true, confirmed: true })).ok, true);
  assert.equal(snapshot().activeActionRequest.requestId, "request");
  assert.equal(snapshot().autoReview.locked, true);
  const reply = { type: "tool_permission_decision", decision: "allow_session", identity: review.identity };
  assert.equal(review.identity.sessionEpoch, sessionEpoch);
  useAppStore.setState({ fullAccess: true });
  assert.equal(snapshot().activeActionRequest.requestId, "request");
  useAppStore.setState({ fullAccess: false });
  assert.equal((await f.send({ ...reply, identity: { ...review.identity, sessionEpoch: "retired" } })).code, "identity_mismatch");
  assert.equal((await f.send({ ...reply, identity: { ...review.identity, requestId: "previous" } })).code, "identity_mismatch");
  for (const special of [{ risk: "destructive" }, { risk: "desktop_control" }, { approvalRequiredCapability: "shell" }]) {
    useAppStore.setState({ activeActionRequest: { ...request, ...special } });
    assert.equal(snapshot().activeActionRequest.requiresPerCallOnly, true);
    assert.ok(snapshot().activeActionRequest.perCallExplanation);
    assert.equal((await f.send(reply)).code, "per_call_only");
  }
  assert.deepEqual(resolved, []);
  useAppStore.setState({ activeActionRequest: request });
  assert.equal((await f.send(reply)).ok, true);
  assert.equal(snapshot().activeActionRequest, null);
  assert.equal((await f.send(reply)).code, "identity_mismatch");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(resolved, ["accept"]);
});

test("desktop preflight decisions keep input private, reject stale or unrelated answers, and release only the current resolver", async () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const snapshot = seq => buildRemoteSnapshot(f.state(), seq);
  const pending = { kind: "intent_confirmation", originalInput: "private input", originalImages: ["private image"],
    reason: "Choose", options: [{ id: "plan", label: "Review first", value: "private value" }] };
  useAppStore.setState({ pendingRunDecision: pending });
  const first = snapshot(1);
  assert.deepEqual(first.pendingRunDecision.options, [{ id: "plan", label: "Review first" }]);
  assert.doesNotMatch(JSON.stringify(first.pendingRunDecision), /private/);
  assert.equal(diffSnapshots(first, snapshot(2)), null);
  const cmd = { type: "resolve_run_decision", identity: first.pendingRunDecision.identity, choice: "approve_thread" };
  assert.equal((await f.send(cmd)).code, "invalid_decision");
  useAppStore.setState({ pendingRunDecision: { ...pending } });
  assert.equal((await f.send({ ...cmd, choice: "cancel" })).code, "identity_mismatch");
  assert.equal((await f.send({ ...cmd, identity: snapshot(3).pendingRunDecision.identity, choice: "cancel" })).ok, true);
  assert.equal(diffSnapshots(first, snapshot(4)).pendingRunDecision, null);
  assert.equal(snapshot(5).autoReview.enabled, false);

  const resolved = [];
  useAppStore.setState({ currentTurnId: "turn", pendingRunDecision: {
    ...pending, kind: "execution_consent", turnId: "turn", target: "project",
  } });
  assert.equal(snapshot(6).pendingRunDecision, null);
  useAppStore.setState({ pendingRunDecisionResolver: choice => resolved.push(choice) });
  const previous = snapshot(7).pendingRunDecision.identity;
  useAppStore.setState({ pendingRunDecisionResolver: choice => resolved.push(choice) });
  assert.equal((await f.send({ ...cmd, identity: previous })).code, "identity_mismatch");
  const { identity } = snapshot(8).pendingRunDecision;
  assert.equal((await f.send({ ...cmd, identity, choice: "plan" })).code, "invalid_decision");
  assert.equal((await f.send({ ...cmd, identity: { ...identity, sessionEpoch: "other" } })).code, "identity_mismatch");
  assert.equal((await f.send({ ...cmd, identity })).ok, true);
  assert.equal((await f.send({ ...cmd, identity })).code, "identity_mismatch");
  assert.equal(snapshot(9).autoReview.enabled, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(resolved, ["approve_thread"]);
});

test("desktop theme and OS color scheme are never projected into remote snapshots or deltas", () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const config = {
    ...useAppStore.getState().config, themeMode: "system",
    lightTheme: { background: "#FAFAFF", foreground: "#213243", accent: "#1a5678", privateKey: "secret" },
    darkTheme: { background: "#17181a", foreground: "#E1E2E3", accent: "url(private)" },
    blackTheme: { accent: "#FFABCD" }, privateConfig: "secret",
  };
  const snapshot = seq => buildRemoteSnapshot(f.state(), seq);
  const previous = window.matchMedia;
  try {
    let light = true;
    window.matchMedia = query => ({ matches: query === "(prefers-color-scheme: light)" && light });
    useAppStore.setState({ config });
    const a = snapshot(1);
    assert.equal(a.appearance, undefined);
    assert.doesNotMatch(JSON.stringify(a), /secret|privateKey|privateConfig|url\(private\)/);
    light = false;
    const b = snapshot(2);
    assert.equal(b.appearance, undefined);
    assert.equal(diffSnapshots(a, b), null);
    useAppStore.setState({ config: { ...config, themeMode: "black" } });
    const c = snapshot(3);
    assert.equal(c.appearance, undefined);
    assert.equal(diffSnapshots(b, c), null);
    useAppStore.setState({ config: { ...config, themeMode: "light" } });
    const d = snapshot(4);
    assert.equal(d.appearance, undefined);
    assert.equal(diffSnapshots(c, d), null);
  } finally {
    if (previous) window.matchMedia = previous;
    else delete window.matchMedia;
  }
});

test("the usage ring uses the selected history and visible Turn receipts without sharing provider messages or desktop drafts", async () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const { beginProviderUsageAttempt } = load("src/lib/providerTokenUsage.ts");
  const { estimateDraftTokens } = load("src/lib/tokenEstimation.ts");
  const snapshot = seq => buildRemoteSnapshot(f.state(), seq);
  const config = useAppStore.getState().config;
  useAppStore.setState({
    config: { ...config, activeProfile: "cloud", local: { ...config.local, contextLimit: 16384 } },
    input: "private user input", attachedFiles: ["private.jpg"],
    agentMessages: [
      { role: "tool", content: "private tool content".repeat(1000) },
      { role: "assistant", content: "hello" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "private image" } }] },
      { role: "assistant", content: "world" },
      { role: "user", content: "" },
    ],
    currentTurnId: "internal", conversationTurns: [{ id: "visible" }, { id: "internal", uiVisibility: "internal" }],
  });
  assert.equal(estimateDraftTokens("hello", 1), 1002);
  const report = beginProviderUsageAttempt({ sessionKey, turnId: "visible" });
  beginProviderUsageAttempt({ sessionKey, turnId: "internal" })({ inputTokens: 10, outputTokens: 20 });
  const a = snapshot(1);
  assert.equal(a.usage.historyTokens, 200 + 2 + 1000 + 2 + 50);
  assert.equal(a.usage.profile, "cloud");
  assert.equal(a.usage.contextLimit, 16384);
  assert.equal(a.usage.api.pending, 1);
  assert.equal(a.usage.api.reported, 0);
  assert.doesNotMatch(JSON.stringify(a), /private/);
  useAppStore.setState({ input: "other private input" });
  assert.equal(diffSnapshots(a, snapshot(2)), null);
  report({ inputTokens: 100, outputTokens: 8, cachedInputTokens: 40 });
  const b = snapshot(3);
  assert.deepEqual(diffSnapshots(a, b).usage.api, {
    pending: 0, unreported: 0, reported: 1, inputTokens: 100, outputTokens: 8, totalTokens: 108,
    cachedInputTokens: 40, cacheReports: 1, restored: false,
  });
  assert.equal((await f.send({ type: "create_session", workspaceKey })).ok, true);
  assert.equal(snapshot(4).usage.historyTokens, 0);
  assert.equal(snapshot(4).usage.api, null);
});

function engineManualFixture(t) {
  const f = setup();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const entries = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => entries.get(key) ?? null, removeItem: key => entries.delete(key),
    setItem: (key, value) => entries.set(key, value),
  } });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete globalThis.localStorage;
  });
  const binding = load("src/lib/engineManualBinding.ts");
  const { runRemoteWorkbench, checkWorkbenchAccess, isWorkbenchMutation } = load("src/store/remoteWorkbench.ts");
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const { readRemoteSessionState } = load("src/store/remoteSessionHost.ts");
  const calls = [];
  const catalog = [
    { presetId: "unity6", name: "Unity", documentationVersion: "6000.0", releaseChannel: "lts", entryUrl: "private-url" },
    { presetId: "godot-4.5", name: "Godot", documentationVersion: "4.5", releaseChannel: null, tocUrls: ["private"] },
    { presetId: "unknown", name: "Unsupported" },
  ];
  const bases = [{ id: "kb1", name: "Unity", presetId: "unity6", indexRevision: "r1", tocEntryCount: 8 }];
  const downloaded = { id: "kb2", name: "Godot", presetId: "godot-4.5", indexRevision: "r2", sourceCount: 12 };
  const ipc = {
    knowledge_list_presets: () => catalog,
    knowledge_list_bases: () => bases,
    knowledge_bootstrap_preset: () => { bases.push(downloaded); return downloaded; },
  };
  const originalInvoke = native.invoke;
  t.mock.method(native, "invoke", async (name, payload) => {
    if (!(name in ipc)) return originalInvoke(name, payload);
    calls.push([name, payload]);
    return ipc[name]();
  });
  const snapshot = (seq = 1) => buildRemoteSnapshot(f.state(), seq);
  const run = async action => {
    const selected = f.state().sessionTarget;
    checkWorkbenchAccess(selected.workspaceKey, action);
    return runRemoteWorkbench(selected, action, readRemoteSessionState(f.selection()),
      () => f.state().sessionTarget?.sessionKey === selected.sessionKey &&
        f.state().sessionTarget?.sessionEpoch === selected.sessionEpoch, crypto.randomUUID());
  };
  const select = (presetId, expected = snapshot().engineManual) => run({ kind: "engineManual", presetId, expected });
  return { ...f, snapshot, diffSnapshots, run, select, binding, calls, ipc, downloaded, checkWorkbenchAccess, isWorkbenchMutation };
}

test("Engine API reads the desktop catalog on demand, shares the exact workspace binding with submissions and supports pause and resume", async t => {
  const f = engineManualFixture(t);
  const query = { kind: "engineManual" };
  assert.equal(f.isWorkbenchMutation(query), false);
  assert.equal(f.isWorkbenchMutation({ ...query, presetId: null }), true);
  const a = f.snapshot();
  assert.deepEqual(a.engineManual, { selected: null, paused: null });
  assert.equal(f.calls.length, 0);
  const list = await f.run(query);
  assert.deepEqual(list.presets.map(p => [p.presetId, p.indexed]), [["unity6", true], ["godot-4.5", false]]);
  assert.doesNotMatch(JSON.stringify(list), /private|unknown|kb1/);
  assert.deepEqual(f.calls.map(([name]) => name), ["knowledge_list_presets", "knowledge_list_bases"]);
  assert.equal((await f.select("unity6")).selected, "unity6");
  assert.equal(f.calls.some(([name]) => name === "knowledge_bootstrap_preset"), false);
  const chosen = await f.select("godot-4.5");
  assert.equal(chosen.presets[1].indexed, true);
  assert.deepEqual(f.calls.at(-1), ["knowledge_bootstrap_preset", { presetId: "godot-4.5" }]);
  assert.equal(useAppStore.getState().knowledgeBases.find(b => b.id === "kb2").indexRevision, "r2");
  const b = f.snapshot(2);
  assert.deepEqual(f.diffSnapshots(a, b).engineManual, { selected: "godot-4.5", paused: null });
  // Exercise the actual desktop submission path up to the model runner. The
  // submitted instruction carries no manual override from the phone.
  const { runSubmitRuntime } = createTsModuleLoader({
    "../lib/engineManualBinding": f.binding, "../lib/ipc": {},
    "../lib/modelLaneCoordinator": {}, "../lib/runtimeContextBudget": { resolveRuntimeContextBudget: async () => null },
    "../lib/agentSkills": { mergeEngineNavigatorSkillsIntoCatalog: catalog => catalog },
    "../lib/workspaceEngineProfile": { resolveWorkspaceEngineProfile: async () => null },
    "./runtime/submissionContext": { withRuntimeV2ContextBudget: context => context },
    "./runtime/intentClarification": { handleRuntimeV2IntentClarification: async () => null },
    "./runtime/contextBudgetRefresh": { createRuntimeV2BudgetRefresh: () => undefined },
    "./runtime/chatRunner": {}, "./runtime/planRunner": {}, "./runtime/workspaceReadRunner": {},
    "./runtime/executeRunner": { runSubmitRuntimeV2Execute: ({ context }) => context.knowledgeContext },
  })("src/store/submitRuntimeRunner.ts");
  const submit = () => runSubmitRuntime({
    get: () => ({ ...useAppStore.getState(), conversationTurns: [{ id: "t", runtimeEngineVersion: "v2", userPrompt: "Draw a scene" }] }),
    context: { turnId: "t", runWorkspace: workspaceKey, runtimeRunIntent: "execute",
      turnInputContextSignals: { attachedFilePaths: [] }, abortCtrl: new AbortController() },
    logStoreEvent() {},
  });
  const knowledge = await submit();
  assert.equal(knowledge.state, "standby");
  assert.deepEqual(knowledge.references, [{ kind: "base", kbId: "kb2", indexRevision: "r2",
    activationMode: "workspace_active", label: "Godot", presetId: "godot-4.5" }]);
  assert.equal(f.binding.getWorkspaceEngineManualBinding("/different"), null);
  assert.equal((await f.send({ type: "create_session", workspaceKey })).ok, true);
  assert.deepEqual(f.snapshot().engineManual, b.engineManual);
  assert.equal((await f.select(null)).paused, "godot-4.5");
  assert.equal(await submit(), undefined);
  assert.equal((await f.select("godot-4.5")).paused, null);
  assert.equal(f.calls.filter(([name]) => name === "knowledge_bootstrap_preset").length, 1);
  f.binding.setWorkspaceEngineManualBinding(workspaceKey, "unity6");
  assert.deepEqual(f.diffSnapshots(b, f.snapshot(3)).engineManual, { selected: "unity6", paused: null });
});

test("Engine API rejects invalid catalogs, stale selections and downloads with a missing or different index", async t => {
  const f = engineManualFixture(t);
  assert.throws(() => f.checkWorkbenchAccess("__MAIN_GLOBAL_CHAT__", { kind: "engineManual" }), /不支持/);
  assert.throws(() => f.checkWorkbenchAccess("/other", { kind: "engineManual" }), /项目/);
  await assert.rejects(f.run({ kind: "engineManual", presetId: "unity6" }), /重新选择/);
  await assert.rejects(f.select("unity6", { selected: null, paused: "godot" }), /更改/);
  await assert.rejects(f.select("../manual"), /无效/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.select("unity-6000.8"), /目录/);
  assert.equal(f.calls.some(([name]) => name === "knowledge_bootstrap_preset"), false);
  for (const invalid of [{ ...f.downloaded, presetId: "unity6" }, { ...f.downloaded, sourceCount: 0 }]) {
    f.ipc.knowledge_bootstrap_preset = () => invalid;
    await assert.rejects(f.select("godot-4.5"), /索引/);
    assert.equal(f.snapshot().engineManual.selected, null);
  }
  f.ipc.knowledge_bootstrap_preset = () => {
    f.binding.setWorkspaceEngineManualBinding(workspaceKey, "unity6");
    return f.downloaded;
  };
  await assert.rejects(f.select("godot-4.5"), /更改/);
  assert.equal(f.snapshot().engineManual.selected, "unity6");
  f.ipc.knowledge_bootstrap_preset = async () => {
    await f.send({ type: "create_session", workspaceKey });
    return f.downloaded;
  };
  await assert.rejects(f.select("godot-4.5"), /切换/);
  assert.equal(f.snapshot().engineManual.selected, "unity6");
  assert.equal(useAppStore.getState().knowledgeBases.some(b => b.id === "kb2"), false);
  assert.equal((await f.send({ type: "create_session", workspaceKey: "__MAIN_GLOBAL_CHAT__" })).ok, true);
  assert.equal(f.snapshot().engineManual, null);
});

test("Reasoning controls project oMLX stops and cloud capabilities, sync bidirectionally, and enforce guards", async t => {
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const { setCachedOmlxReasoningCapabilities, clearOmlxReasoningCapabilitiesCache } = load("src/lib/omlxReasoningCapabilities.ts");
  t.after(() => clearOmlxReasoningCapabilitiesCache());
  clearOmlxReasoningCapabilitiesCache();

  const f = setup();
  const omlxEndpoint = "http://127.0.0.1:8000";
  setCachedOmlxReasoningCapabilities(omlxEndpoint, "", {
    "Qwen4-35B-A3B-oQ4e-mtp": {
      reasoningLevels: ["off", "low", "high", "xhigh"],
      reasoningEfforts: ["off", "low", "high", "xhigh"],
    },
  });

  const responsesServer = {
    id: "openai-r",
    name: "OpenAI Responses",
    provider: "OpenAI",
    protocol: "openai",
    apiFormat: "responses",
    endpoint: "https://api.openai.com/v1",
    model: "gpt-5.4",
    apiKey: "sk-test",
    reasoningEffort: "high",
  };
  const kimiServer = {
    id: "kimi-1",
    name: "Kimi",
    provider: "Moonshot",
    protocol: "openai",
    apiFormat: "chat_completions",
    endpoint: "https://api.moonshot.cn/v1",
    model: "kimi-k3",
    apiKey: "sk-kimi",
    reasoningEffort: "high",
  };
  const anthropicServer = {
    id: "claude-1",
    name: "Anthropic",
    provider: "Anthropic",
    protocol: "anthropic",
    apiFormat: "chat_completions",
    endpoint: "https://api.anthropic.com",
    model: "claude-sonnet-4",
    apiKey: "sk-ant",
  };

  useAppStore.getState().setConfig(prev => ({
    ...prev,
    activeProfile: "local",
    activeCloudServerId: responsesServer.id,
    local: {
      ...prev.local,
      provider: "OMLX",
      endpoint: omlxEndpoint,
      apiKey: "",
      model: "Qwen4-35B-A3B-oQ4e-mtp",
      reasoningMode: "auto",
      reasoningEffort: "auto",
    },
    cloudServers: [responsesServer, kimiServer, anthropicServer],
    cloud: { ...prev.cloud, ...responsesServer },
  }));

  const snap = seq => buildRemoteSnapshot(f.state(), seq);
  const first = snap(1);
  assert.deepEqual(
    first.reasoningControls.map(item => [item.modelId, item.kind, item.active]),
    [
      ["local", "local", true],
      ["cloud:openai-r", "openai_responses", false],
      ["cloud:kimi-1", "kimi_reasoning_effort", false],
    ],
  );
  assert.deepEqual(first.reasoningControls[0].advertisedLevels, ["off", "low", "high", "xhigh"]);

  // Local off -> effort xhigh auto-switches mode to on -> auto resets both.
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningMode: "off" })).ok, true);
  assert.equal(useAppStore.getState().config.local.reasoningMode, "off");
  const offSnap = snap(2);
  assert.equal(diffSnapshots(first, offSnap).reasoningControls[0].reasoningMode, "off");

  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningEffort: "xhigh" })).ok, true);
  assert.equal(useAppStore.getState().config.local.reasoningMode, "on");
  assert.equal(useAppStore.getState().config.local.reasoningEffort, "xhigh");

  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningMode: "auto" })).ok, true);
  assert.equal(useAppStore.getState().config.local.reasoningMode, "auto");
  assert.equal(useAppStore.getState().config.local.reasoningEffort, "auto");

  // Cloud override works even while desktop activeProfile is local.
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "cloud:openai-r", reasoningEffort: "none" })).ok, true);
  assert.equal(useAppStore.getState().config.cloudServers.find(s => s.id === "openai-r").reasoningEffort, "none");
  assert.equal(useAppStore.getState().config.cloud.reasoningEffort, "none");

  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "cloud:kimi-1", reasoningEffort: "low" })).ok, true);
  assert.equal(useAppStore.getState().config.cloudServers.find(s => s.id === "kimi-1").reasoningEffort, "low");

  // Guard rejections.
  assert.equal((await f.send({ type: "set_reasoning_control", target: { ...target, sessionEpoch: "stale" }, modelId: "local", reasoningMode: "off" })).code, "session_target_mismatch");
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "cloud:kimi-1", reasoningEffort: "none" })).code, "invalid_decision");
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "cloud:claude-1", reasoningEffort: "low" })).code, "invalid_decision");
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningMode: "auto", reasoningEffort: "high" })).code, "invalid_decision");

  useAppStore.setState({ isGenerating: true, agentStatus: "running" });
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningMode: "off" })).code, "session_busy");

  useAppStore.setState({ isGenerating: false, agentStatus: "idle", fullAccess: true });
  assert.ok(Array.isArray(snap(3).reasoningControls));
  assert.equal((await f.send({ type: "set_reasoning_control", target, modelId: "local", reasoningMode: "off" })).ok, true);
  assert.equal(useAppStore.getState().config.local.reasoningMode, "off");
});

test("real-time subagents project into snapshots/deltas and support stopAll and clearEnded workbench actions", async () => {
  const f = setup();
  const { diffSnapshots } = load("src/lib/remoteControl/projector.ts");
  const { runRemoteWorkbench } = load("src/store/remoteWorkbench.ts");
  const baseEvent = {
    schemaVersion: 1,
    threadId: sessionKey,
    turnId: "turn-sa",
    timestampMs: 1000,
    runId: "child-1",
    parentRunId: "parent-1",
  };
  useAppStore.setState({
    runtimeEvents: [
      {
        ...baseEvent,
        type: "subagent.created",
        subagentId: "sa-1",
        subagent: {
          id: "sa-1",
          threadId: sessionKey,
          parentTurnId: "turn-sa",
          runId: "child-1",
          parentRunId: "parent-1",
          name: "Builder",
          role: "worker",
          objective: "Edit files",
          status: "queued",
          profile: "local",
          provider: "OMLX",
          model: "qwen",
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
      { ...baseEvent, type: "subagent.updated", subagentId: "sa-1", patch: { status: "running", updatedAt: 1050 } },
      {
        ...baseEvent,
        type: "subagent.created",
        subagentId: "sa-2",
        runId: "child-2",
        subagent: {
          id: "sa-2",
          threadId: sessionKey,
          parentTurnId: "turn-sa",
          runId: "child-2",
          parentRunId: "parent-1",
          name: "Reviewer",
          role: "reviewer",
          objective: "Check code",
          status: "queued",
          profile: "local",
          provider: "OMLX",
          model: "qwen",
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
      { ...baseEvent, type: "subagent.updated", subagentId: "sa-2", runId: "child-2", patch: { status: "completed", updatedAt: 1100, summary: "All good" } },
    ],
  });
  const first = buildRemoteSnapshot(f.state(), 1);
  assert.equal(first.subagents.runs.length, 2);
  assert.equal(first.subagents.runs[0].id, "sa-1");
  assert.equal(first.subagents.runs[1].summary, "All good");
  const updated = { ...first.subagents, runs: first.subagents.runs.map(r => r.id === "sa-1" ? { ...r, summary: "Working" } : r) };
  assert.equal(diffSnapshots(first, { ...first, seq: 2, subagents: updated }).subagents.runs[0].summary, "Working");

  let stoppedAll = 0;
  let dismissed = 0;
  const origStopAll = useAppStore.getState().stopAllSubagents;
  const origDismiss = useAppStore.getState().dismissEndedSubagents;
  useAppStore.setState({
    stopAllSubagents: () => { stoppedAll += 1; return 1; },
    dismissEndedSubagents: () => { dismissed += 1; return 1; },
  });
  try {
    await runRemoteWorkbench(target, { kind: "agents", stopAll: true }, useAppStore.getState(), () => true, "cmd-1");
    await runRemoteWorkbench(target, { kind: "agents", clearEnded: true }, useAppStore.getState(), () => true, "cmd-2");
    assert.equal(stoppedAll, 1);
    assert.equal(dismissed, 1);
  } finally {
    useAppStore.setState({ stopAllSubagents: origStopAll, dismissEndedSubagents: origDismiss });
  }
});

test("set_active_model updates desktop active profile/server, syncs models and reasoningControls, and enforces guards", async () => {
  const f = setup();
  const base = useAppStore.getState().config;
  useAppStore.setState({
    config: {
      ...base,
      activeProfile: "cloud",
      activeCloudServerId: "srv-1",
      local: { ...base.local, provider: "OMLX", model: "qwen-local" },
      cloud: { ...base.cloud, model: "gpt-5" },
      cloudServers: [{
        id: "srv-1",
        name: "OpenAI",
        protocol: "openai",
        apiFormat: "responses",
        endpoint: "https://api.openai.com/v1",
        apiKey: "k",
        model: "gpt-5",
      }],
    },
  });
  const snap = seq => buildRemoteSnapshot(f.state(), seq);
  assert.equal(snap(1).models.find(m => m.active)?.id, "cloud:srv-1");
  assert.equal((await f.send({ type: "set_active_model", target, modelId: "local" })).ok, true);
  assert.equal(useAppStore.getState().config.activeProfile, "local");
  assert.equal(snap(2).models.find(m => m.active)?.id, "local");
  assert.equal(snap(2).reasoningControls.find(c => c.active)?.modelId, "local");
  assert.equal((await f.send({ type: "set_active_model", target, modelId: "cloud:srv-1" })).ok, true);
  assert.equal(useAppStore.getState().config.activeProfile, "cloud");
  assert.equal(useAppStore.getState().config.activeCloudServerId, "srv-1");
  assert.equal(snap(3).models.find(m => m.active)?.id, "cloud:srv-1");
  assert.equal((await f.send({ type: "set_active_model", target, modelId: "cloud:missing" })).code, "model_unavailable");
  assert.equal((await f.send({ type: "set_active_model", target: { ...target, sessionEpoch: "old" }, modelId: "local" })).code, "session_target_mismatch");
  useAppStore.setState({ isGenerating: true, agentStatus: "running" });
  assert.equal((await f.send({ type: "set_active_model", target, modelId: "local" })).code, "session_busy");
});
