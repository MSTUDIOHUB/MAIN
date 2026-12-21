import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";
const runtime = createTsModuleLoader()("src/lib/runtime-v2/index.ts");

function fixture(userPrompt, contextOverrides) {
  const context = { turnId: "turn", runWorkspace: "/fixture", runScopeKey: "/fixture", runSessionKey: "/fixture:1", runSessionId: 1, runSessionEpoch: "epoch", harnessRunId: "run", phaseLanguage: "en",
    capabilityRestrictions: ["workspace_write"], approvalRequiredCapabilities: ["command"], networkRead: { enabled: true, provider: "fixture" },
    turnInputContextSignals: { subagentRequirement: "required" }, ...contextOverrides };
  let state = { currentTurnId: "turn", currentSessionId: 1, runtimeV2Checkpoints: {}, taskFlow: [],
    harnessRunMarker: { runId: "run", sessionKey: "/fixture:1", status: "running" }, _nextTaskId: () => 1,
    conversationTurns: [{ id: "turn", userPrompt, clientSubmissionId: "submit" }] };
  const get = () => state;
  const set = patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; };
  const load = createTsModuleLoader({ "./checkpointPort": {
    getRuntimeV2Checkpoint: () => state.runtimeV2Checkpoints.turn,
    createRuntimeV2CheckpointPort: () => ({ append: async input => {
      const result = runtime.appendRuntimeV2Checkpoint({ checkpoint: state.runtimeV2Checkpoints.turn, ...input });
      if (result.checkpoint) set({ runtimeV2Checkpoints: { turn: result.checkpoint } }); return result;
    } }),
  } });
  const { handleRuntimeV2IntentClarification: handle } = load("src/store/runtimeV2/intentClarification.ts");
  const input = { context, get, set, logStoreEvent() {} };
  return {
    run: kind => handle(input, kind),
    state: get,
    aggregate: () => state.runtimeV2Checkpoints.turn.aggregate,
    reply(text) {
      const checkpoint = state.runtimeV2Checkpoints.turn;
      const aggregate = checkpoint.aggregate;
      const event = { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: `choice-${aggregate.nextSequence}`,
        at: aggregate.updatedAt + 1, sequence: aggregate.nextSequence,
        type: "run.decision_recorded", run: aggregate.run.identity, requestId: aggregate.run.blocker.requestId, choice: "recheck", reply: text };
      const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, owner: aggregate.turn, expectedRevision: checkpoint.revision, event });
      assert.equal(result.disposition, "committed");
      set({ runtimeV2Checkpoints: runtime.normalizeRuntimeV2CheckpointMap(runtime.serializeRuntimeV2CheckpointMap({ turn: result.checkpoint })) });
    },
  };
}

for (const kind of ["execute", "workspace_read", "plan"]) test(`grounded clarification preserves ${kind} admission and resumes the same canonical owner`, async () => {
  const run = fixture("Inspect staging or production.", {
    semanticIntent: { clarification: { kind: "target_ambiguity", field: "target", evidence: "staging or production", question: "Which?", choices: ["staging", "production"] } },
  });
  assert.equal((await run.run(kind)).outcome.status, "paused");
  let aggregate = run.aggregate();
  assert.equal(aggregate.strategy, kind === "workspace_read" ? "analyze" : kind);
  assert.deepEqual(aggregate.objective.capabilityRestrictions, ["workspace_write"]);
  assert.deepEqual(aggregate.objective.approvalRequiredCapabilities, ["command"]);
  assert.equal(aggregate.networkRead.enabled, true);
  assert.equal(aggregate.subagentRequirement, "required");
  assert.equal(aggregate.terminalOutcome, null);
  assert.equal(aggregate.events.some(event => event.type === "command.scheduled"), false);
  assert.equal(run.state().activeActionRequest.kind, "user_choice");
  assert.equal(run.state().activeActionRequest.question, "Which?");
  const { normalizeActionRequest } = createTsModuleLoader()("src/lib/actionRequest.ts");
  assert.equal(normalizeActionRequest(JSON.parse(JSON.stringify(run.state().activeActionRequest)))?.question, "Which?");
  assert.equal(run.state().taskFlow.at(-1).choiceRequest.question, "Which?");
  run.reply("staging");
  assert.equal(await run.run(kind), null);
  aggregate = run.aggregate();
  assert.equal(aggregate.run.status, "running");
  assert.equal(aggregate.run.identity.runId, "run");
  assert.equal(aggregate.events.filter(event => event.type === "run.started").length, 1);
  assert.equal(aggregate.events.filter(event => event.type === "run.resumed").length, 1);
  assert.equal(aggregate.events.filter(event => event.type === "run.decision_recorded")[0].reply, "staging");
});

test("a semantic operation reaches the model without a second command-spelling interview", async () => {
  const load = createTsModuleLoader();
  const { normalizePreflightResult } = load("src/lib/intentPreflight.ts");
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
  for (const [text, capability, expected] of [
    ["运行项目单元测试并报告失败原因", "command", { channel: "command", action: "test" }],
    ["Run the tests", "command", { channel: "command", action: "test" }],
    ["运行构建", "command", { channel: "command", action: "build" }],
    ["运行 git status", "command", { channel: "command", action: "git:status" }],
    ["Run `git status --short`", "command", { channel: "command", exactCommand: "git status --short" }],
    ["用项目自带的自检脚本检查环境", "command", { channel: "command" }],
    ["Open the preview in the browser", "external_interaction", { channel: "external" }],
  ]) {
    const preflight = normalizePreflightResult({ semantic: { workType: "operate", objective: text, answerFormat: "answer",
      requiredCapabilities: [capability], forbiddenCapabilities: [], approvalRequiredCapabilities: [capability] } }, "en", undefined, undefined, text);
    const context = { runtimeRunIntent: preflight.intent, semanticIntent: preflight.semantic,
      requiredCapabilities: preflight.semantic.requiredCapabilities, effectiveCommandDirective: preflight.commandDirective,
      approvalRequiredCapabilities: preflight.semantic.approvalRequiredCapabilities };
    const admission = resolveRuntimeV2ObjectiveAdmission(context, text);
    assert.deepEqual(admission.completionRequirement, { kind: "requested_operation", ...expected }, text);
    assert.deepEqual(admission.approvalRequiredCapabilities, [capability]);
    const run = fixture(text, context);
    assert.equal(await run.run("execute"), null, text);
    assert.equal(run.state().activeActionRequest, undefined);
  }
});

test("composer Skill selections are separate from the request and cannot supply preflight evidence", () => {
  const load = createTsModuleLoader();
  const { buildIntentPreflightPrompt, normalizePreflightResult } = load("src/lib/intentPreflight.ts");
  const { encodeSkillDraft, decodeSkillDraft } = load("src/lib/skillMentions.ts");
  const skills = [{ name: "guide.md", reference: "s:12345678" }, { name: "画面 調整", reference: "s:12345678:2" }];
  const text = "リリース手順を確認してください。\n\nKeep $notes and @reviewer in the text.";
  const input = encodeSkillDraft(text, skills);
  const { userPrompt } = buildIntentPreflightPrompt({ input, language: "en", mainModeKey: "main_mode" });
  assert.deepEqual(JSON.parse(userPrompt), { currentRequest: text, selectedSkills: skills.map(skill => skill.name) });
  assert.deepEqual(decodeSkillDraft(input), { text, skills });
  const semantic = { objective: text, workType: "plan", answerFormat: "answer",
    requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] };
  const normalize = proposal => normalizePreflightResult(proposal, "en", undefined, undefined, input);
  assert.equal(normalize({ semantic, planRequestExcerpt: "guide.md" }).intent, "analyze");
  const edit = { ...semantic, workType: "implement", requiredCapabilities: ["workspace_write"] };
  assert.equal(normalize({ semantic: edit, conditionalTargets: ["guide.md"] }).semantic.conditionalTargets, undefined);
  assert.equal(normalize({ semantic: edit, documentTargets: ["guide.md"] }).semantic.documentTargets, undefined);
});

test("fallback routing keeps the exact command separate from selected Skills", () => {
  const load = createTsModuleLoader();
  const { inferCommandDirective, resolveTurnRunIntent } = load("src/lib/runIntent.ts");
  const { encodeSkillDraft } = load("src/lib/skillMentions.ts");
  const text = "npm test";
  const input = encodeSkillDraft(text, [{ name: "unity-pipeline", reference: "s:12345678" }]);
  const context = { hasWorkspace: true, mainModeKey: "main_mode", language: "en" };
  assert.deepEqual(resolveTurnRunIntent(input, context), resolveTurnRunIntent(text, context));
  assert.deepEqual(inferCommandDirective(input, "execute"), inferCommandDirective(text, "execute"));
  assert.equal(inferCommandDirective(input, "execute").exactCommand, text);
});

test("execute admission with Skill selections preserves the task, its limits and any additional requirements", () => {
  const load = createTsModuleLoader();
  const { resolveRuntimeV2ObjectiveAdmission: admit } = load("src/store/runtimeV2/submissionContext.ts");
  const { encodeSkillDraft } = load("src/lib/skillMentions.ts");
  const skills = [{ name: "use-computer_use", reference: "s:12345678" }, { name: "review", reference: "s:87654321" }];
  const context = { runtimeRunIntent: "execute", semanticIntent: { workType: "implement" },
    requiredCapabilities: ["workspace_read", "workspace_write"], capabilityRestrictions: ["network"],
    approvalRequiredCapabilities: ["workspace_write"] };
  const text = "Fix the current Unity Console errors!";
  const marked = encodeSkillDraft(text, skills);
  const admission = admit(context, marked);
  assert.deepEqual(admission, admit(context, text));
  assert.deepEqual(admission.completionRequirement, { kind: "workspace_change", editorDiagnostics: true });
  assert.deepEqual(admission.capabilityRestrictions, ["network"]);
  assert.deepEqual(admission.approvalRequiredCapabilities, ["workspace_write"]);
  assert.equal(admission.desktopValidationRequested, undefined);
  assert.equal(admit({ ...context, runtimeRunIntent: "analyze" }, marked).completionRequirement, undefined);
  const extra = "\n\n请同时补充测试，保留 $notes。";
  const combined = admit(context, marked + extra);
  assert.equal(combined.completionRequirement.editorDiagnostics, undefined);
  assert.equal(combined.objective, text + extra);
  assert.deepEqual(combined.acceptanceCriteria, [{ id: "criterion-user-objective", text: text + extra }]);
  const inline = text + " " + encodeSkillDraft("", skills);
  assert.equal(admit(context, inline).objective, inline);
  const executeAdmission = { objective: "Parent objective", acceptanceCriteria: [{ id: "parent", text: "Parent criterion" }] };
  const supplied = admit({ ...context, executeAdmission }, marked);
  assert.equal(supplied.objective, executeAdmission.objective);
  assert.deepEqual(supplied.acceptanceCriteria, executeAdmission.acceptanceCriteria);
});

test("unclassified Execute pauses before any operation and persists the clarified command on the same Run", async () => {
  const run = fixture("Do it for me.", { runtimeRunIntent: "execute" });
  assert.equal((await run.run("execute")).outcome.status, "paused");
  const initial = run.aggregate();
  assert.equal(initial.objective.completionRequirement.kind, "unspecified");
  assert.equal(initial.run.blocker.clarification.field, "objective");
  assert.equal(initial.events.some(event => event.type === "command.scheduled"), false);
  run.reply("The usual one.");
  assert.equal((await run.run("execute")).outcome.status, "paused");
  assert.notEqual(run.aggregate().run.blocker.requestId, initial.run.blocker.requestId);

  const exactCommand = "printf 'two  spaces'";
  run.reply(`Run \`${exactCommand}\` and report the output.`);
  assert.equal(await run.run("execute"), null);
  const resolved = run.aggregate();
  assert.deepEqual(resolved.run.identity, initial.run.identity);
  assert.deepEqual(resolved.objective.capabilityRestrictions, ["workspace_write"]);
  assert.deepEqual(resolved.objective.approvalRequiredCapabilities, ["command"]);
  const expected = { kind: "requested_operation", channel: "command", exactCommand };
  assert.deepEqual(resolved.objective.completionRequirement, expected);
  assert.deepEqual(runtime.replayRuntimeV2Events(resolved.events).objective.completionRequirement, expected);
});
