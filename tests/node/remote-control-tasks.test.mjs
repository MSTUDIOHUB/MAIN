import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { createRemoteTurnTaskResolver } = load("src/lib/remoteControl/turnTasks.ts");
const { projectHistoryPage } = load("src/lib/remoteControl/projector.ts");
const { GLOBAL_CHAT_KEY } = load("src/lib/sessionTypes.ts");
const { extractPlanTasks } = load("src/lib/workflowModels.ts");
const kernel = load("src/lib/runtime-v2/index.ts");
const { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, executeUpdateTurnTasksReceiptJson } = load("src/lib/runtime-v2/turnTasks.ts");

const owner = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submission" };
const turn = { id: "turn", mode: "edit", intent: "execute", status: "executing", clientSubmissionId: owner.clientSubmissionId };
const user = { id: 99, type: "user", turnId: turn.id, content: "Implement changes" };
const reply = { id: 3, type: "agent", turnId: turn.id, content: "Progress update" };
const jobs = { id: 23, type: "jobList", turnId: turn.id, jobs: [{ id: "a", subject: "Legacy job", status: "pending" }] };
function state(patch = {}) {
  return {
    currentWorkspace: owner.workspaceKey, currentSessionId: 1, currentTurnId: turn.id,
    planLifecycle: { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch },
    taskFlow: [user, reply], conversationTurns: [turn], runtimeV2Checkpoints: {},
    config: { reasoningDisplay: "hidden" }, isGenerating: true, agentStatus: "running",
    ...patch,
  };
}
function resolve(s) {
  return createRemoteTurnTaskResolver(s, "en")(s.taskFlow);
}

function checkpoint() {
  const run = { ...owner, runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = null;
  function append(draft) {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = kernel.transition(aggregate, {
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, eventId: "evt-" + sequence, at: sequence + 1, ...draft,
    });
  }
  append({ type: "turn.admitted", turn: owner, strategy: "execute", objective: "Private runtime objective", constraints: [], acceptanceCriteria: [] });
  append({ type: "run.started", run, phase: "acting" });
  const payload = { tasks: [
    { id: "check", title: "Inspect UI", status: "completed" },
    { id: "ship", title: "Add view", status: "in_progress" },
  ] };
  append({ type: "command.scheduled", run, command: {
    run, kind: "execute_tool", phase: "acting", idempotencyKey: "cmd",
    payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call", arguments: payload },
  } });
  append({ type: "tool.completed", run, idempotencyKey: "cmd", status: "succeeded",
    effectKind: "observation", modelContent: executeUpdateTurnTasksReceiptJson(payload), evidence: [] });
  return kernel.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
}

test("remote tasks use the desktop V2 receipt once, on the final visible block in timeline order", () => {
  const s = state({
    taskFlow: [user, jobs, reply, { ...reply, id: 4, hiddenProcess: true }, { id: 7, type: "thought", turnId: turn.id }],
    runtimeV2Checkpoints: { turn: checkpoint() },
  });
  const cards = resolve(s);
  assert.deepEqual([...cards.keys()], [reply.id]);
  assert.deepEqual(cards.get(reply.id), {
    turnId: turn.id, isLive: true, currentPlanTaskId: null, turnStatus: "executing",
    tasks: [
      { id: "check", text: "Inspect UI", status: "completed", validationStatus: "none" },
      { id: "ship", text: "Add view", status: "in_progress", validationStatus: "none" },
    ],
  });
  const stopped = resolve({ ...s, conversationTurns: [{ ...turn, runtimeOutcome: { status: "aborted" } }] }).get(reply.id);
  assert.equal(stopped.turnStatus, "canceled");
  assert.equal(stopped.isLive, false);
});

test("turn display updates from public session-owned child events even without a checklist", () => {
  const event = { threadId: owner.sessionKey, turnId: turn.id, subagentId: "child", runId: "child-run", parentRunId: "parent" };
  const subagent = { id: event.subagentId, parentTurnId: event.turnId, threadId: event.threadId,
    runId: event.runId, parentRunId: event.parentRunId, name: "UI audit", objective: "private objective",
    progress: { title: "Checking layout", target: "/private/path" }, status: "running", createdAt: 1 };
  const created = { ...event, type: "subagent.created", subagent };
  const other = { ...created, subagentId: "foreign", subagent: { ...subagent, id: "foreign", name: "private agent" } };
  const s = state({
    conversationTurns: [{ ...turn, title: "Inspect UI", networkRead: { enabled: true, provider: "yahoo" } }],
    runtimeEvents: [created, { ...other, threadId: "/foreign:1" }, { ...other, turnId: "offscreen" },
      { ...other, subagent: { ...other.subagent, parentTurnId: "unrelated" } }],
  });
  const view = (patch = {}) => projectHistoryPage(s.taskFlow, false, undefined, createRemoteTurnTaskResolver({ ...s, ...patch }, "en")).blocks;
  const live = view();
  assert.equal(live.filter(block => block.turnDisplay).length, 1);
  assert.equal(live[1].taskProgress, undefined);
  assert.equal(live[1].turnDisplay.webSearchEnabled, true);
  assert.deepEqual(live[1].turnDisplay.subagents, {
    created: 1, active: 1, closed: 0, recent: [{ name: "UI audit", label: "Checking layout", active: true }],
  });
  assert.doesNotMatch(JSON.stringify(live), /private|child-run/);
  const settled = view({
    conversationTurns: [{ ...turn, runtimeOutcome: { status: "completed", resultKind: "partial" }, elapsedTime: 45 }],
    runtimeEvents: [created, { ...event, type: "subagent.closed", reason: "failed", closedAt: 9 }],
  })[1].turnDisplay;
  assert.equal(settled.status, "partial");
  assert.equal(settled.elapsedSeconds, 45);
  assert.equal(settled.subagents.active, 0);
  assert.equal(settled.subagents.closed, 1);
  assert.equal(settled.subagents.recent[0].label, "Failed");
  assert.equal(view({ runtimeEvents: [created, { ...event, type: "subagent.dismissed" }] })[1].turnDisplay.subagents, undefined);
  for (const patch of [
    { conversationTurns: [{ ...turn, uiVisibility: "internal" }] },
    { planLifecycle: { sessionKey: owner.sessionKey, sessionEpoch: "later" }, runtimeV2Checkpoints: { turn: checkpoint() } },
    { currentWorkspace: GLOBAL_CHAT_KEY },
  ]) assert.ok(view(patch).every(block => !block.turnDisplay));
});

test("preferred collaboration with a recorded capacity limit explains the hold without inventing children", () => {
  const base = checkpoint().aggregate;
  const run = base.run.identity;
  const sequence = base.nextSequence;
  const aggregate = kernel.transition(base, {
    type: "command.scheduled", schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, eventId: "next", at: sequence + 1, run,
    command: { run, kind: "request_model", phase: "acting", idempotencyKey: "next", payload: {
      mode: "execute", collaborationPreferred: true, collaborationAllowed: true, proactiveSkipReason: "no_parallel_capacity",
    } },
  });
  const raw = kernel.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
  const s = state({ runtimeV2Checkpoints: { turn: raw } });
  const { turnDisplay } = projectHistoryPage(s.taskFlow, false, undefined, createRemoteTurnTaskResolver(s, "en")).blocks[1];
  assert.equal(turnDisplay.collaborationPreferred, true);
  assert.equal(turnDisplay.subagents, undefined);
  assert.match(turnDisplay.delegationNotice, /cannot run a child in parallel/);
});

test("remote tasks reject global, stale, internal and unrelated turns even after a cache hit", () => {
  const s = state({ runtimeV2Checkpoints: { turn: checkpoint() } });
  assert.equal(resolve(s).size, 1);
  for (const patch of [
    { currentWorkspace: "" },
    { currentWorkspace: GLOBAL_CHAT_KEY, planLifecycle: { sessionKey: GLOBAL_CHAT_KEY + ":1", sessionEpoch: owner.sessionEpoch } },
    { currentSessionId: 2 },
    { currentWorkspace: "/other", planLifecycle: { sessionKey: "/other:1", sessionEpoch: owner.sessionEpoch } },
    { planLifecycle: { sessionKey: owner.sessionKey, sessionEpoch: "new" } },
    { sessionsByWorkspace: { "/fixture": [{ id: 1, planLifecycleEpoch: "new" }] } },
    { conversationTurns: [{ ...turn, clientSubmissionId: "other" }] },
    { conversationTurns: [{ ...turn, uiVisibility: "internal" }] },
    { conversationTurns: [] },
    { taskFlow: [{ ...reply, visibility: "hidden_process" }] },
  ]) assert.equal(resolve({ ...s, ...patch }).size, 0, JSON.stringify(patch));
});

test("only an executing Plan owner receives audited tasks, the active task and validation hints", () => {
  const planTasks = extractPlanTasks([
    "- [x] 修改 `src/main.ts` 添加按钮。",
    "- [ ] Use Playwright to click `#open-button`, then assert `#save-dialog` remains not visible.",
    "- [ ] 用户手动确认结果正确。",
  ].join("\n"));
  planTasks[0].status = "completed"; // A checkbox without execution evidence cannot close this task.
  const plan = { ...turn, mode: "plan", intent: "plan" };
  const s = state({
    taskFlow: [{ ...jobs, id: 8, turnId: "prior" }, user, reply],
    conversationTurns: [{ ...plan, id: "prior" }, plan],
    planLifecycle: { ...state().planLifecycle, planTurnId: turn.id },
    runtimeV2Checkpoints: { turn: checkpoint() },
    planStage: "executing", isPlanApproved: true, planTasks, planExecutionEvidenceLedger: [],
    planExecutionProgressSnapshot: { turnId: turn.id, phase: "tool_start", currentTask: planTasks[0].text, currentTool: "private tool detail" },
  });
  const cards = resolve(s);
  assert.deepEqual([...cards.keys()], [reply.id]);
  const card = cards.get(reply.id);
  assert.equal(card.currentPlanTaskId, planTasks[0].id);
  assert.notEqual(card.tasks[0].status, "completed");
  assert.deepEqual(card.tasks.map(t => t.validationStatus), ["none", "browser", "user"]);
  assert.deepEqual(card.tasks.map(t => t.text), planTasks.map(t => t.text));
  assert.doesNotMatch(JSON.stringify(card), /private tool detail|evidence|blockedReason/i);
  const unapproved = { ...s, runtimeV2Checkpoints: {}, isPlanApproved: false, planStage: "review", planExecutionProgressSnapshot: null };
  assert.equal(resolve(unapproved).size, 0);
  assert.equal(resolve({ ...s, runtimeV2Checkpoints: {}, planLifecycle: { ...s.planLifecycle, planTurnId: "prior" } }).size, 0);
});

test("legacy progress uses only explicit visible lists, sanitizes embedded plans, and ignores tool prose", () => {
  const plan = label => "<plan>" + JSON.stringify([{ id: "b", subject: label, status: "in_progress" }]) + "</plan>";
  const hidden = plan("Private");
  const s = state({ taskFlow: [
    user,
    { ...jobs, audience: "internal" },
    { ...reply, id: 4, content: "<thinking>" + hidden + "</thinking>" },
    { ...reply, id: 5, content: "<tool_use>" + hidden + "</tool_use>" },
    { ...reply, id: 6, content: hidden, streaming: true },
    { ...reply, id: 7, content: hidden, hiddenProcess: true },
    { ...reply, id: 8, content: "- [ ] A normal response" },
    { id: 9, turnId: turn.id, type: "tool", toolName: "read_file", content: hidden },
  ] });
  assert.equal(resolve(s).size, 0);
  s.taskFlow.splice(1, 0, jobs, { ...reply, content: plan("Public") + "<thinking>" + hidden + "</thinking>" });
  assert.deepEqual(resolve(s).get(9).tasks, [{ id: "b", text: "Public", status: "in_progress", validationStatus: "none" }]);
});

test("long turns retain the latest visible legacy job list across page boundaries without replaying other turns", () => {
  const offscreen = { get id() { throw Error("unrelated history read"); } };
  const s = state({
    conversationTurns: [offscreen, turn],
    taskFlow: [
      { ...jobs, id: 1, turnId: "other" },
      jobs,
      { ...jobs, id: 22, audience: "internal", jobs: [{ id: "hidden", subject: "Private", status: "completed" }] },
      ...Array.from({ length: 170 }, (_, i) => ({ ...reply, id: i + 100 })),
    ],
  });
  const resolver = createRemoteTurnTaskResolver(s, "en");
  const page = projectHistoryPage(s.taskFlow, false, undefined, resolver);
  assert.equal(page.more, true);
  const cards = page.blocks.filter(b => b.taskProgress);
  assert.deepEqual(cards.map(b => b.id), [269]);
  assert.equal(cards[0].taskProgress.tasks[0].text, "Legacy job");
  const noList = state({ taskFlow: [s.taskFlow[0], ...s.taskFlow.slice(2)] });
  assert.equal(projectHistoryPage(noList.taskFlow, false, undefined, createRemoteTurnTaskResolver(noList, "en"))
    .blocks.some(b => b.taskProgress), false);
});

test("remote checklist keeps the public status reason without forwarding raw tool fields or credentials", () => {
  const tasks = [
    { id: "partial", text: "checking", status: "partial", statusReason: "missing target; token=hidden",
      evidence: "private", command: "private", validationStatus: "none" },
    { id: "done", text: "finished", status: "completed", statusReason: "stale" },
  ];
  const page = projectHistoryPage([reply], false, undefined, () => new Map([
    [reply.id, { tasks, turnId: turn.id, turnStatus: "partial", isLive: false }],
  ]));
  const card = page.blocks[0].taskProgress;
  assert.equal(card.tasks[0].statusReason, "missing target; token=[redacted]");
  assert.equal(card.tasks[0].status, "partial");
  assert.doesNotMatch(JSON.stringify(card), /private|hidden|stale/);
});
