import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
const cache = new Map();
function load(file) {
  file = path.resolve(file);
  if (cache.has(file)) return cache.get(file);
  const module = { exports: {} }; cache.set(file, module.exports);
  const native = createRequire(file);
  const requireModule = name => {
    if (name.startsWith(".")) {
      const base = path.resolve(path.dirname(file), name);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) if (candidate.endsWith(".ts") && fs.existsSync(candidate)) return load(candidate);
    }
    return native(name);
  };
  new Function("exports", "module", "require", ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: file,
  }).outputText)(module.exports, module, requireModule);
  return module.exports;
}
const runtime = load("src/lib/runtime-v2/index.ts");
const owner = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "epoch-1", clientSubmissionId: "submission-1", turnId: "turn-1" };
const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "run-1", parentRunId: null, attemptId: "run-1" };
const questionnaire = { revision: 1, purpose: "plan_interview", title: "Constraints", questions: [{ id: "constraints", prompt: "Select constraints", selectionMode: "multiple", options: [{ id: "api", label: "Keep API" }, { id: "offline", label: "Offline" }], required: true }] };
function append(state, type, fields) {
  return runtime.tryTransition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state?.nextSequence || 0, eventId: `${type}:${state?.nextSequence || 0}`, at: (state?.updatedAt || 0) + 1, type, ...fields });
}
function paused() {
  let state = append(null, "turn.admitted", { turn: owner, strategy: "plan", objective: "Design a bounded change", constraints: [], acceptanceCriteria: [] }).state;
  state = append(state, "run.started", { run, phase: "planning" }).state;
  return append(state, "run.paused", { run, blocker: { requestId: "request-1", reasonCode: "user_questionnaire", evidenceSequence: state.nextSequence - 1, message: questionnaire.title, options: ["recheck", "stop"], questionnaire } }).state;
}
test("kernel rejects invalid selections and stale revisions, and preserves multi answers across ledger replay", () => {
  const state = paused();
  const answer = { requestId: "request-1", revision: 1, answers: [{ questionId: "constraints", selectedValues: ["api", "offline"] }] };
  for (const invalid of [{ ...answer, revision: 0 }, { ...answer, answers: [{ questionId: "constraints", selectedValues: ["foreign"] }] }]) {
    assert.equal(append(state, "run.decision_recorded", { run, requestId: "request-1", choice: "recheck", answer: invalid }).disposition, "rejected");
  }
  const decided = append(state, "run.decision_recorded", { run, requestId: "request-1", choice: "recheck", answer });
  assert.equal(decided.disposition, "applied");
  assert.deepEqual(decided.state.run.blocker.decisionAnswer, answer);
  assert.equal(decided.state.workPlan, null, "information confirmation is not execution approval");
  let replayed = null;
  for (const event of decided.state.events) replayed = runtime.transition(replayed, event);
  assert.deepEqual(replayed.run.blocker.decisionAnswer, answer);
  assert.equal(append(decided.state, "run.decision_recorded", { run, requestId: "request-1", choice: "recheck", answer }).disposition, "rejected", "double submit is rejected");
});

for (const purpose of ["plan_confirmation", "plan_interview", "rules_interview"]) test(`kernel rejects an all-empty optional ${purpose} answer and Stop cannot become confirmation`, () => {
  let state = append(null, "turn.admitted", { turn: owner, strategy: "plan", objective: "Confirm real user decisions", constraints: [], acceptanceCriteria: [] }).state;
  state = append(state, "run.started", { run, phase: "planning" }).state;
  const optional = { ...questionnaire, purpose, questions: questionnaire.questions.map(question => ({ ...question, required: false })) };
  state = append(state, "run.paused", { run, blocker: { requestId: "optional-request", reasonCode: "user_questionnaire", evidenceSequence: state.nextSequence - 1, message: optional.title, options: ["recheck", "stop"], questionnaire: optional } }).state;
  const answer = { requestId: "optional-request", revision: 1, answers: [{ questionId: "constraints", selectedValues: [] }] };
  assert.equal(append(state, "run.decision_recorded", { run, requestId: "optional-request", choice: "recheck", answer }).disposition, "rejected");
  const stopped = append(state, "run.decision_recorded", { run, requestId: "optional-request", choice: "stop" });
  assert.equal(stopped.disposition, "applied");
  assert.equal(stopped.state.events.some(event => event.type === "run.decision_recorded" && event.answer && event.choice !== "stop"), false);
  assert.equal(stopped.state.workPlan, null);
  assert.equal(append(stopped.state, "run.resumed", { run, requestId: "optional-request" }).disposition, "rejected");
});

test("a requested plain-text clarification can pause Execute but never grants permission or completes the task", () => {
  const { pendingExecutionQuestion } = load("src/store/runtimeV2/executionQuestionControl.ts");
  const { requestsExplicitPlanInterview } = load("src/lib/grillMe.ts");
  const objective = "撰写说明。如有不清楚的地方，向我提问。";
  assert.equal(requestsExplicitPlanInterview(objective), false, "no compulsory Plan interview");
  const question = "目标读者是初学者还是专业用户？我建议面向初学者，可以吗？";
  const respond = (visibleText, objectiveText = objective, extra = {}) => {
    let state = append(null, "turn.admitted", { turn: owner, strategy: "execute", objective: objectiveText,
      constraints: [], acceptanceCriteria: [] }).state;
    state = append(state, "run.started", { run, phase: "observing" }).state;
    const command = runtime.decideNextCommands(state)[0];
    state = append(state, "command.scheduled", { run, command }).state;
    return append(state, "provider.responded", { run, idempotencyKey: command.idempotencyKey,
      result: { toolCalls: [], diagnostics: [], visibleText, withheldReason: "awaiting_execution_evidence", ...extra } }).state;
  };
  const state = respond(question);
  const blocker = pendingExecutionQuestion(state);
  assert.equal(blocker.questionnaire.questions[0].prompt, question);
  assert.equal(blocker.questionnaire.questions[0].selectionMode, "text");
  assert.equal(blocker.questionnaire.questions[0].required, true);
  assert.equal(state.terminalOutcome, null);
  assert.equal(pendingExecutionQuestion(respond("现在开始撰写。")), null);
  assert.equal(pendingExecutionQuestion(respond("？？？？")), null);
  assert.equal(pendingExecutionQuestion(respond("Title: What is ML?", "Write an FAQ")), null);
  assert.equal(pendingExecutionQuestion(respond("<think>private</think>问题？")), null);
  assert.equal(pendingExecutionQuestion(respond(question, objective, { diagnostics: [{ code: "output_truncated" }] })), null);
});

test("an Execute question receipt survives restart and a committed answer resumes only its owning turn", async () => {
  const { pendingExecutionQuestion, settleExecutionQuestion } = load("src/store/runtimeV2/executionQuestionControl.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { installRuntimeV2ExecutionDecisionReplay } = load("src/store/runtimeV2/executionDecisionReplay.ts");
  const { executionQuestionPolicy } = load("src/store/runtimeV2/executionQuestionPolicy.ts");
  let aggregate = append(null, "turn.admitted", { turn: owner, strategy: "execute", objective: "Ask me questions first, then run an approved check", constraints: [], acceptanceCriteria: [] }).state;
  const commit = (type, fields) => {
    const result = append(aggregate, type, { run, ...fields });
    assert.equal(result.disposition, "applied", type);
    aggregate = result.state;
  };
  commit("run.started", { phase: "observing" });
  const model = runtime.decideNextCommands(aggregate)[0];
  commit("command.scheduled", { command: model });
  const call = { id: "ask-1", name: "ask_user_questions", arguments: { title: "Choose a mode", questions: [
    { id: "mode", prompt: "What is the scope of this check?", selectionMode: "text", options: [], required: true },
  ] } };
  commit("provider.responded", { idempotencyKey: model.idempotencyKey, result: { toolCalls: [call], diagnostics: [] } });
  const command = runtime.decideNextCommands(aggregate)[0];
  commit("command.scheduled", { command });
  const receipt = settleExecutionQuestion(aggregate, command, createRuntimeV2LiveExecutionState());
  assert.equal(receipt.status, "succeeded");
  assert.deepEqual(receipt.evidence, []);
  assert.equal(aggregate.run.status, "running");
  commit(receipt.type, receipt);

  const coldCheckpoint = () => {
    const raw = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
    const wire = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ [owner.turnId]: raw })));
    return runtime.normalizeRuntimeV2Checkpoint(wire[owner.turnId]);
  };
  aggregate = coldCheckpoint().aggregate;
  assert.equal(executionQuestionPolicy(aggregate).mode, "first", "a question receipt alone does not release execution");
  const blocker = pendingExecutionQuestion(aggregate);
  assert.equal(blocker.questionnaire.purpose, "execution_clarification");
  assert.equal(blocker.evidenceSequence, aggregate.events.at(-1).sequence);
  commit("run.paused", { blocker });
  const answer = { requestId: blocker.requestId, revision: blocker.questionnaire.revision, answers: [{ questionId: "mode", selectedValues: [], text: "Registry only" }] };
  commit("run.decision_recorded", { requestId: blocker.requestId, choice: "recheck", answer });
  const checkpoint = coldCheckpoint();
  assert.equal(executionQuestionPolicy(checkpoint.aggregate).mode, undefined, "a committed answer releases the interview on replay");
  const dispatches = [];
  let currentSession = "/other:1";
  const state = { runtimeV2Checkpoints: { [owner.turnId]: checkpoint }, activeActionRequest: null, currentTurnId: owner.turnId,
    currentSessionId: 1, sessionsByWorkspace: { [owner.workspaceKey]: [{ id: 1, planLifecycleEpoch: owner.sessionEpoch }] },
    getCurrentSessionKey: () => currentSession, harnessRunMarker: { turnId: owner.turnId, sessionKey: owner.sessionKey, runId: run.runId, status: "paused" },
    conversationTurns: [{ id: owner.turnId, userPrompt: aggregate.objective.text }],
    sendMessage: (text, _, options) => { dispatches.push({ text, options }); return true; } };
  let replay;
  installRuntimeV2ExecutionDecisionReplay({ getState: () => state, subscribe: listener => { replay = listener; return () => {}; } });
  await Promise.resolve();
  assert.equal(dispatches.length, 0);
  currentSession = owner.sessionKey;
  replay();
  await Promise.resolve();
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].options.turnIdOverride, owner.turnId);
  assert.equal(dispatches[0].options.runIdOverride, run.runId);
  assert.equal(dispatches[0].options.executionResumeRequestId, blocker.requestId);
  assert.equal(dispatches[0].options.runtimeIntentOverride, "execute");
  commit("run.resumed", { requestId: blocker.requestId });
  assert.equal(pendingExecutionQuestion(aggregate), null);
  assert.equal(aggregate.workPlan, null);
});
