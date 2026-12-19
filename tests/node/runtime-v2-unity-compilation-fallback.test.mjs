import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const { runtimeV2StructuredToolOutcome } = load("src/store/runtimeV2/executionToolOutcome.ts");
const { runtimeV2UnityCompilationValidationFallback, unresolvedUnityCompilation } = load("src/lib/runtime-v2/unityCompilation.ts");
const { resolveRuntimeV2DirectExecuteValidationAuthority } = load("src/lib/runtime-v2/validationReceipt.ts");
const { runSubmitRuntimeV2Execute } = load("src/store/runtimeV2/executeRunner.ts");
const { runtimeV2DirectUnityCSharpSettlement, runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
const { createRuntimeV2PlanReviewCommit, toRuntimeV2WorkPlanReference } = load("src/store/runtimeV2/workPlanAdapter.ts");

const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "run" };
const target = "Assets/Fix.cs";
const version = `sha256-${"a".repeat(64)}`;
const compile = "unity recompile --project-path . --format json --timeout 30 --non-interactive";
const build = "dotnet build Fixture.csproj -nologo -v q";
const directAnswer = "Saved the current C# repair and ran the build.";
const output = {
  exitCode: 0,
  stdout: JSON.stringify({ success: true, data: { result: { status: "completed", failed: false } } }),
};

function compilationFixture({ command = compile, cwd = ".", result = output, editorDiagnostics = false,
  staleVersion = false, observedDrift = false, laterFailure = false, replayed = false, editorStatus = "unavailable", answer = false,
  waitForEditorVerification = false, desktopValidationRequested = false, dotnet = false } = {}) {
  let state = null;
  const append = (type, fields) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: `${type}:${sequence}`, at: sequence + 1, sequence, type, run, ...fields,
    });
  };
  const schedule = (kind, key, payload) => append("command.scheduled", {
    command: { run, phase: state.phase, idempotencyKey: key, kind, payload },
  });
  append("turn.admitted", {
    turn, strategy: "execute", objective: "Fix the original CS1739 diagnostic", constraints: [],
    acceptanceCriteria: ["C# compiles"], acceptanceCriterionIds: ["compile"],
    ...(desktopValidationRequested ? { desktopValidationRequested: true } : {}),
    completionRequirement: { kind: "workspace_change", ...(editorDiagnostics ? { editorDiagnostics: true } : {}),
      ...(waitForEditorVerification ? { waitForEditorVerification: true } : {}) },
  });
  append("run.started", { phase: "acting" });
  schedule("execute_tool", "write", { toolName: "replace_in_file", arguments: { path: target } });
  append("tool.completed", {
    idempotencyKey: "write", status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "mutation", kind: "mutation", target, previousVersion: "absent", version }],
  });
  append("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const check = runtime.decideNextCommands(state, { checkUnityCompilation: true })[0];
  append("command.scheduled", { command: check });
  append("tool.completed", {
    idempotencyKey: check.idempotencyKey, status: editorStatus === "passed" ? "succeeded" : "failed", evidence: [],
    modelContent: JSON.stringify({ status: editorStatus, kind: "csharp", projectRoot: ".",
      ...(dotnet ? { source: "dotnet_roslyn", targets: [{ path: target, version }], sdkVersion: "9.0.100", assemblies: ["Fixture"],
        errorCount: editorStatus === "failed" ? 1 : 0, diagnostics: editorStatus === "failed"
          ? [{ file: target, code: "CS0029", line: 8, column: 2, message: "Cannot convert type", origin: "new" }] : [] }
        : editorStatus === "unavailable" ? { message: "UNITY_EDITOR_UNREACHABLE: fixture Editor has no Pipeline" } : {
        editor: "connected", editorPid: 42, editorVersion: "6000.7.0f1", targets: [{ path: target, version }],
      }) }),
  });
  const authority = resolveRuntimeV2DirectExecuteValidationAuthority({
    aggregate: state, objective: state.objective, turnId: turn.turnId, validationId: "finite-check",
  });
  const args = { command, cwd };
  schedule("execute_validation", "finite-check", { toolName: "run_command", arguments: args, validationAuthority: authority });
  const boundary = runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths);
  const passed = runtimeV2StructuredToolOutcome("run_command", result, args, authority).status === "succeeded";
  append("validation.completed", {
    idempotencyKey: "finite-check", authority, ...boundary, passed,
    ...(staleVersion ? { validatedMutationVersions: boundary.validatedMutationVersions.map(version => ({ ...version, version: `sha256-${"b".repeat(64)}` })) } : {}),
    ...(replayed ? { reusedValidationEventId: "previous-check" } : {}),
    evidence: passed ? [{ id: "validator", kind: "validation", target: command, version: "verified" }] : [],
    presentation: { toolName: "run_command", target: command },
  });
  if (observedDrift) {
    append("observation.recorded", { evidence: { id: "changed-on-disk", kind: "source", target,
      version: `sha256-${"c".repeat(64)}` } });
  }
  if (laterFailure) {
    schedule("execute_validation", "strict-check", { toolName: "run_command",
      arguments: { command: `${compile} --strict`, cwd }, validationAuthority: authority });
    append("validation.completed", { idempotencyKey: "strict-check", authority, ...boundary,
      passed: false, failureKind: "execution_failed", evidence: [] });
  }
  if (answer) {
    schedule("request_model", "answer", { mode: "validate" });
    append("provider.responded", { idempotencyKey: "answer",
      result: { toolCalls: [], diagnostics: [], visibleText: directAnswer } });
  }
  return runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(state.events)));
}

test("the completed project-scoped Unity validation settles an unavailable compiler after replay", () => {
  const state = compilationFixture();
  assert.deepEqual(state.scheduledCommands, []);
  assert.equal(unresolvedUnityCompilation(state), null);
  assert.equal(runtimeV2UnityCompilationValidationFallback(state), state.events.at(-1));
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(state).unityChecks[0].verifiedByUnityValidation, true);
  assert.deepEqual(turnValidationSummary(state, "en").stages.map(stage => stage.status), ["not_run", "passed", "not_run"]);
});

test("a current Roslyn result is a static C# check only, in both the answer and the chat footer", () => {
  const state = compilationFixture({ command: build, editorStatus: "passed", dotnet: true });
  const summary = turnValidationSummary(state, "zh");
  assert.deepEqual(summary.stages.map(stage => stage.status), ["passed", "not_run", "not_run"]);
  assert.match(summary.label, /\.NET C# 静态编译通过/);
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(state);
  const markdown = runtime.renderRuntimeV2AcceptanceSection(facts, "en");
  assert.match(markdown, /\.NET C# static compilation passed/);
  assert.match(markdown, /Unity Editor.*not run/);
  assert.match(markdown, /Play Mode.*not run/);
  assert.doesNotMatch(markdown, /Unity compilation check: C# compilation passed/);
  for (const [editorStatus, observedDrift, expected] of [
    ["failed", false, "failed"], ["unavailable", false, "unverified"], ["passed", true, "unverified"],
  ]) {
    const next = compilationFixture({ command: build, dotnet: true, editorStatus, observedDrift });
    const display = turnValidationSummary(next, "en");
    assert.deepEqual(display.stages.map(stage => stage.status), [expected, "not_run", "not_run"]);
    assert.notEqual(display.level, "passed");
  }
});

test("independent Unity verification preserves the .NET result and its diagnostic", () => {
  const layered = compilationFixture({ editorStatus: "failed", dotnet: true });
  assert.ok(runtimeV2UnityCompilationValidationFallback(layered));
  assert.deepEqual(turnValidationSummary(layered, "en").stages.map(stage => stage.status), ["failed", "passed", "not_run"]);
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(layered);
  const markdown = runtime.renderRuntimeV2AcceptanceSection(facts, "zh");
  assert.match(markdown, /\.NET C# 静态编译 失败.*Unity Editor.*通过/);
  assert.match(markdown, /Assets\/Fix.cs:8.*CS0029.*新增/);
  for (const [laterFailure, status] of [[false, "passed"], [true, "failed"]]) {
    const extra = compilationFixture({ editorStatus: "passed", dotnet: true, laterFailure });
    assert.deepEqual(turnValidationSummary(extra, "en").stages.map(stage => stage.status), ["passed", status, "not_run"]);
    assert.equal(runtimeV2UnityCompilationValidationFallback(extra), undefined);
  }
});

async function resumeExecute(aggregate, language = "zh") {
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt,
  });
  let taskId = 0;
  let state = {
    currentWorkspace: turn.workspaceKey, currentSessionId: 1, currentTurnId: turn.turnId,
    config: { language, activeProfile: "local", local: { provider: "fixture", model: "fixture" }, sessionRecordingEnabled: false },
    sessionsByWorkspace: { [turn.workspaceKey]: [{ id: 1, planLifecycleEpoch: turn.sessionEpoch, recordingDisabled: true, messages: [] }] },
    conversationTurns: [{ id: turn.turnId, clientSubmissionId: turn.clientSubmissionId,
      userPrompt: aggregate.objective.text, title: "C# repair", status: "executing", blockIds: [] }],
    harnessRunMarker: { ...run, status: "running", startedAt: 1, instanceId: "fixture" },
    runtimeV2Checkpoints: { [turn.turnId]: checkpoint },
    taskFlow: [], agentMessages: [], runtimeEvents: [], _nextTaskId: () => ++taskId,
  };
  const settlement = await runSubmitRuntimeV2Execute({
    get: () => state,
    set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
    context: {
      turnId: turn.turnId, uiDisplayTurnId: turn.turnId, runScopeKey: turn.workspaceKey,
      runSessionKey: turn.sessionKey, runSessionEpoch: turn.sessionEpoch, runSessionId: 1,
      runWorkspace: turn.workspaceKey, harnessRunId: run.runId, abortCtrl: new AbortController(),
      phaseLanguage: language, runtimeRunIntent: "execute",
      turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
    },
    getSessionRevisionToken: () => state,
    sanitizeTaskBlocksForPersist: blocks => blocks,
    buildSessionRuntimeSnapshot: current => ({ runtimeV2Checkpoints: current.runtimeV2Checkpoints }),
    publishOwnerScopedRuntimeProjection: ({ projectedState }) => {
      state = projectedState;
      return { published: true, disposition: "published" };
    },
    persistSessionRecord: async () => { throw new Error("Fixture uses in-memory persistence."); },
    logStoreEvent() {},
  });
  return { settlement, state, events: state.runtimeV2Checkpoints[turn.turnId].aggregate.events };
}

test("the production Execute runner finalizes a repaired C# task once after restore", async () => {
  for (const editorStatus of ["passed", "unavailable"]) {
    const aggregate = compilationFixture({ command: build, editorStatus, answer: true });
    const { settlement, state, events } = await resumeExecute(aggregate);
    assert.equal(settlement.outcome.resultKind, editorStatus === "passed" ? "success" : "partial");
    assert.equal(events.filter(event => event.type === "run.paused").length, 0);
    assert.equal(events.filter(event => event.type === "run.completed").length, 1);
    assert.equal(events.filter(event => event.type === "turn.completed").length, 1);
    assert.equal(events.filter(event => event.type === "projection.published" && event.audience === "final").length, 1);
    assert.equal(state.activeActionRequest ?? null, null);
    const finals = state.taskFlow.filter(block => block.visibility === "assistant_final");
    assert.equal(finals.length, 1);
    assert.equal(finals[0].content.split(directAnswer).length - 1, 1);
    if (editorStatus === "unavailable") {
      assert.match(finals[0].content, /构建已通过/);
      assert.match(finals[0].content, /未能从 Unity Editor 取得/);
      assert.doesNotMatch(finals[0].content, /CS1739/);
      assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(aggregate).unityChecks[0].errorCount, null);
    }
  }
});

test("an approved Unity plan preserves its complete conclusion and reports the unverified compilation once", async () => {
  const plan = runtime.sealWorkPlanV1({
    createdAt: 1, evidence: [],
    draft: {
      schemaVersion: runtime.WORK_PLAN_V1_SCHEMA_VERSION,
      objective: "Create the Unity repair fixture", summary: "Create the fixture", findings: [], risks: [], assumptions: [], blockingQuestions: [],
      steps: [{ title: "Create script", operation: "create", targets: [target], basis: [], change: "Add fixed C# script", expectedOutcome: "Script present", dependsOn: [] }],
      validations: [{ kind: "advisory", stepIndexes: [0], command: "manual_verification", expectedOutcome: "Exercise the script in the Editor", required: false }],
    },
  });
  const review = createRuntimeV2PlanReviewCommit({ plan, turn, run, requestId: "review", createdAt: 1 });
  let aggregate = null;
  const append = (type, fields) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, eventId: `plan:${sequence}`, sequence, at: sequence + 1, run, ...fields,
    });
  };
  const schedule = (kind, idempotencyKey, payload) => append("command.scheduled", {
    command: { run, phase: aggregate.phase, idempotencyKey, kind, payload },
  });
  append("turn.admitted", { turn, strategy: "plan", objective: plan.draft.objective, constraints: [], acceptanceCriteria: [] });
  append("run.started", { phase: "planning" });
  append("work_plan.sealed", { workPlan: toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit: review });
  append("work_plan.approved", { workPlan: toRuntimeV2WorkPlanReference(plan, "approved") });
  append("phase.changed", { phase: "acting", reason: "plan_approved" });
  schedule("execute_tool", "write", { toolName: "write_file", arguments: { path: target, content: "// fixture" } });
  append("tool.completed", {
    idempotencyKey: "write", status: "succeeded", effectKind: "workspace_change", mutationRequests: [{ target, operation: "create" }],
    evidence: [{ id: "mutation", kind: "mutation", target, previousVersion: "absent", version }],
  });
  append("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const check = runtime.decideNextCommands(aggregate, { checkUnityCompilation: true })[0];
  assert.equal(check.payload.toolName, "unity_compile_project");
  append("command.scheduled", { command: check });
  append("tool.completed", {
    idempotencyKey: check.idempotencyKey, status: "failed", evidence: [],
    modelContent: JSON.stringify({ status: "unavailable", kind: "csharp", projectRoot: ".", message: "UNITY_BATCH_COMPILE_VERDICT_UNAVAILABLE (exit 198)" }),
  });
  assert.equal(runtime.canFinalizeApprovedWorkPlanWithoutModel(aggregate), false);
  const body = ["# Implementation summary", ...Array.from({ length: 435 }, (_, index) =>
    `Change ${index + 1}. Updated the fixture behavior and bound its file revision.`), "Final note. Unity verification is pending."].join("\n\n");
  assert.ok(body.length > 24_000 && body.length < 32_000);
  schedule("request_model", "answer", { mode: "conclude" });
  append("provider.responded", { idempotencyKey: "answer", result: { toolCalls: [], diagnostics: [], visibleText: body } });

  const { settlement, state, events } = await resumeExecute(aggregate, "en");
  assert.equal(settlement.outcome.resultKind, "partial");
  assert.equal(events.filter(event => event.type === "run.completed").length, 1);
  assert.equal(events.filter(event => event.type === "turn.completed").length, 1);
  assert.equal(events.filter(event => event.type === "command.scheduled" && event.command.kind === "request_model").length, 1);
  const finalize = events.find(event => event.type === "command.scheduled" && event.command.kind === "finalize_turn");
  assert.equal(finalize.command.payload.finalMarkdown, body);
  const projected = events.filter(event => event.type === "projection.published" && event.audience === "final");
  assert.equal(projected.length, 1);
  assert.ok(projected[0].projection.markdown.startsWith(`### 已部分完成\n\n${body}\n\n#### 验收与交付事实`));
  const finals = state.taskFlow.filter(block => block.visibility === "assistant_final");
  assert.equal(finals.length, 1);
  assert.ok(finals[0].content.startsWith(`### Partially completed\n\n${body}\n\n#### Delivery & Acceptance Facts`));
  assert.match(finals[0].content, /Unity compilation check: pending Unity Editor or compiler verification/);
  assert.equal(finals[0].content.split(body).length - 1, 1);
  assert.equal(state.conversationTurns[0].runtimeOutcome.resultKind, "partial");
  const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(events)));
  assert.deepEqual(runtime.decideNextCommands(restored), []);
});

test("explicit requests to wait remain pausible for an unavailable Editor", async () => {
  const admission = request => resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: "execute", semanticIntent: { workType: "implement" },
  }, request).completionRequirement;
  assert.equal(admission("修复 Console 报错，等待 Unity Editor 就绪后再验收。").waitForEditorVerification, true);
  assert.equal(admission("Fix C# and wait for the Editor to reconnect.").waitForEditorVerification, true);
  assert.equal(admission("Fix C#. Do not wait for the Editor to reconnect.").waitForEditorVerification, undefined);
  assert.equal(admission("修复 C#。\n> 等待 Unity Editor 就绪后再验收。").waitForEditorVerification, undefined);
  const { events, state } = await resumeExecute(compilationFixture({
    command: build, answer: true, waitForEditorVerification: true,
  }));
  assert.equal(events.at(-1).blocker?.reasonCode, "unity_editor_verification_pending");
  assert.equal(state.activeActionRequest?.kind, "user_choice");
  assert.equal(events.filter(event => event.type === "turn.completed").length, 0);
});

test("an actual compiler failure stays distinct from an unavailable connector", () => {
  const aggregate = compilationFixture({ command: build, editorStatus: "failed", answer: true });
  const terminal = runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal });
  assert.equal(runtimeV2DirectUnityCSharpSettlement(aggregate, "zh", terminal), null);
  assert.equal(unresolvedUnityCompilation(aggregate)?.result.status, "failed");
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(aggregate).unityChecks[0].status, "failed");
  assert.notEqual(terminal?.resultKind, "success");
});

test("the automatic C# settlement leaves separately requested desktop validation pending", () => {
  const aggregate = compilationFixture({ command: build, answer: true, desktopValidationRequested: true });
  const terminal = runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal });
  assert.equal(runtimeV2DirectUnityCSharpSettlement(aggregate, "zh", terminal), null);
});

test("compiler fallback requires the Unity verdict for the current project and file versions", () => {
  for (const options of [
    { command: "dotnet build Fixture.csproj" },
    { command: `cd OtherUnityProject && ${compile}` },
    { cwd: "OtherUnityProject" },
    { result: { exitCode: 0, stdout: "command completed" } },
    { staleVersion: true },
    { observedDrift: true },
    { laterFailure: true },
    { replayed: true },
    { editorDiagnostics: true },
  ]) {
    const state = compilationFixture(options);
    assert.equal(runtimeV2UnityCompilationValidationFallback(state), undefined, JSON.stringify(options));
    assert.equal(unresolvedUnityCompilation(state)?.result.status, "unavailable", JSON.stringify(options));
  }
});
