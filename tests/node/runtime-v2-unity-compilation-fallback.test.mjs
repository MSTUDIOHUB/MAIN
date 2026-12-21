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
test("compiler gaps stay explicit for native and editor reports without granting complete evidence", () => {
  const { unityCompilationMessage, hasCompleteUnityDiagnostics } = load("src/lib/runtime-v2/unityCompilation.ts");
  const { newUnityMcpDiagnostics } = load("src/store/runtimeV2/executionUnityMcpDiagnostics.ts");
  const all = newUnityMcpDiagnostics({ before: [], kind: "csharp", workspace: "/fixture", targets: [target],
    after: Array.from({length: 15}, (_, n) => ({ type: "Error", file: target, line: n + 2,
      message: target + "(" + (n + 2) + ",1): error CS1002: syntax" })) });
  assert.equal(all.length, 15);
  const report = { status: "failed", diagnostics: all.slice(0, 12), errorCount: all.length };
  assert.match(unityCompilationMessage(report), /Showing 12 of 15/);
  assert.equal(hasCompleteUnityDiagnostics(report), false);
  assert.match(unityCompilationMessage({ ...report, errorCount: undefined }), /may be omitted/);
  assert.equal(hasCompleteUnityDiagnostics({ ...report, errorCount: 12 }), true);
  assert.doesNotMatch(unityCompilationMessage({ ...report, errorCount: 12 }), /Showing|omitted/);
});

const version = `sha256-${"a".repeat(64)}`;
const compile = "unity recompile --project-path . --format json --timeout 30 --non-interactive";
const build = "dotnet build Fixture.csproj -nologo -v q";
const directAnswer = "Saved the current C# repair and ran the build.";
const output = {
  exitCode: 0,
  stdout: JSON.stringify({ success: true, data: { result: { status: "completed", failed: false } } }),
};

function compilationFixture({ command = compile, cwd = ".", result = output, editorDiagnostics = false,
  beforeConsole, afterConsole, editorResult, skipValidation = false,
  availability, message, avoidUnityEditor = false, editorIssue, probedProject = ".", reconnect = false,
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
    completionRequirement: { kind: "workspace_change", ...(avoidUnityEditor ? { avoidUnityEditor: true } : {}),
      ...(editorDiagnostics ? { editorDiagnostics: true } : {}),
      ...(waitForEditorVerification ? { waitForEditorVerification: true } : {}) },
  });
  append("run.started", { phase: "acting" });
  const consoleSample = (key, editorConsole) => {
    schedule("execute_tool", key, { toolName: editorConsole.instanceId.startsWith("unity-cli:") ? "unity_cli_console" : "unity_official_mcp_console", arguments: {} });
    append("tool.completed", { idempotencyKey: key, status: "succeeded", evidence: [], editorConsole });
  };
  if (beforeConsole) consoleSample("before", beforeConsole);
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
    modelContent: JSON.stringify({ status: editorStatus, kind: "csharp", projectRoot: ".", availability, message,
      ...(dotnet ? { source: "dotnet_roslyn", targets: [{ path: target, version }], sdkVersion: "9.0.100", assemblies: ["Fixture"],
        errorCount: editorStatus === "failed" ? 1 : 0, diagnostics: editorStatus === "failed"
          ? [{ file: target, code: "CS0029", line: 8, column: 2, message: "Cannot convert type", origin: "new" }] : [] }
        : editorStatus === "unavailable" ? { message: "UNITY_EDITOR_UNREACHABLE: fixture Editor has no Pipeline" } : {
        editor: "connected", editorPid: 42, editorVersion: "6000.7.0f1", targets: [{ path: target, version }], ...editorResult,
      }) }),
  });
  if (afterConsole) consoleSample("after", afterConsole);
  if (skipValidation) return runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(state.events)));
  if (editorIssue) {
    schedule("execute_tool", "probe-editor", { toolName: "run_command", arguments: { command: compile, cwd: probedProject } });
    append("tool.completed", { idempotencyKey: "probe-editor", status: "blocked", evidence: [], failureReasonCode: editorIssue });
    if (reconnect) {
      schedule("execute_tool", "refresh", { toolName: "run_command", arguments: { command: "unity status", cwd: probedProject } });
      append("tool.completed", { idempotencyKey: "refresh", status: "succeeded", evidence: [] });
    }
  }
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
  assert.deepEqual(turnValidationSummary(state, "en").stages.map(stage => stage.status), ["not_run", "passed"]);
});

test("a current Roslyn result is a static C# check only, in both the answer and the chat footer", () => {
  const state = compilationFixture({ command: build, editorStatus: "passed", dotnet: true });
  const summary = turnValidationSummary(state, "zh");
  assert.deepEqual(summary.stages.map(stage => stage.status), ["passed", "not_run"]);
  assert.match(summary.label, /\.NET C# 静态编译通过/);
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(state);
  const markdown = runtime.renderRuntimeV2AcceptanceSection(facts, "en");
  assert.match(markdown, /\.NET C# static compilation passed/);
  assert.match(markdown, /Unity Editor.*not run/);
  assert.doesNotMatch(markdown, /Play Mode|Test Runner|Open the full project/);
  assert.doesNotMatch(markdown, /Unity compilation check: C# compilation passed/);
  for (const [editorStatus, observedDrift, expected] of [
    ["failed", false, "failed"], ["unavailable", false, "unverified"], ["passed", true, "unverified"],
  ]) {
    const next = compilationFixture({ command: build, dotnet: true, editorStatus, observedDrift });
    const display = turnValidationSummary(next, "en");
    assert.deepEqual(display.stages.map(stage => stage.status), [expected, "not_run"]);
    assert.notEqual(display.level, "passed");
  }
});

test("a scoped connector observation survives replay without adding unrequested manual checks", () => {
  const { withUnityAvailability } = load("src/store/runtimeV2/executionUnityOfficialMcp.ts");
  const ports = { live: {}, context: { runWorkspace: turn.workspaceKey, workspaceMcpSnapshot: {
    workspace: turn.workspaceKey, unityMcpProbe: "not_connected", unityOfficialMcpIssue: "disabled", unityCliIssue: "unavailable",
  } } };
  const receipt = { projectRoot: ".", status: "unavailable", source: "dotnet_roslyn" };
  const { availability } = withUnityAvailability(ports, receipt, [target]);
  assert.deepEqual(availability, { mcp: "not_connected", officialMcp: "disabled", cli: "unavailable" });
  assert.equal(withUnityAvailability(ports, { ...receipt, projectRoot: "other" }, ["other/" + target]).availability, undefined);
  const state = compilationFixture({ command: build, dotnet: true, availability,
    message: "DOTNET_REFERENCE_UNAVAILABLE: SomePackage.dll (com.vendor.package) PRIVATE" });
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(state);
  for (const language of ["zh", "en"]) {
    const answer = runtime.renderRuntimeV2AcceptanceSection(facts, language);
    const { stages } = turnValidationSummary(state, language);
    for (const stage of stages) {
      assert.ok(stage.reason && answer.includes(stage.reason));
      assert.equal(stage.manual, "");
    }
    assert.match(answer, /SomePackage\.dll/);
    assert.match(answer, /com\.vendor\.package/);
    assert.match(answer, /Package Manager/);
    assert.match(answer, /Unity CLI/);
    assert.match(answer, /Unity MCP/);
    assert.doesNotMatch(answer, /Console|Test Runner|Play Mode/);
    assert.doesNotMatch(answer, /PRIVATE|已关闭|未启动|was closed/);
    if (language === "zh") assert.match(answer, /自定义 Unity MCP 未连接，官方 Unity MCP 未启用/);
  }
  const local = compilationFixture({ command: build, dotnet: true, message: "DOTNET_REFERENCE_UNAVAILABLE: Local.dll" });
  const issue = turnValidationSummary(local, "en").stages[0].reason;
  assert.match(issue, /Local\.dll/);
  assert.doesNotMatch(issue, /Package Manager|package lock/);
});

test("a static verdict keeps optional Editor discovery out of the answer and the chat footer", () => {
  for (const editorStatus of ["passed", "failed"]) {
    for (const availability of [
      { cli: "not_connected", mcp: "not_connected", officialMcp: "disabled" },
      { cli: "connected", officialMcp: "bound" },
      { cli: "timeout", mcp: "not_bound" },
    ]) {
      const state = compilationFixture({ dotnet: true, command: build, editorStatus, availability, skipValidation: true });
      const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(state);
      assert.deepEqual(facts.unityChecks[0].availability, availability);
      for (const language of ["zh", "en"]) {
        const summary = turnValidationSummary(state, language);
        assert.deepEqual(summary.stages.map(stage => stage.status), [editorStatus, "not_run"]);
        assert.equal(summary.stages[1].reason, "");
        assert.equal(summary.stages[1].manual, "");
        const markdown = runtime.renderRuntimeV2AcceptanceSection(facts, language);
        assert.match(markdown, /Unity Editor.*(?:未执行|not run)/);
        assert.doesNotMatch(markdown, /CLI|MCP|not_connected/);
        if (editorStatus === "failed") assert.match(markdown, /CS0029/);
      }
    }
  }
});

test("required Editor probes distinguish a failed connection, a binding mismatch and a user exclusion", () => {
  const advice = availability => turnValidationSummary(
    compilationFixture({ command: build, availability, waitForEditorVerification: true }), "zh").stages;
  assert.doesNotMatch(advice()[1].reason, /未启动|未连接|不可用|MCP|CLI/);
  assert.match(advice({ cli: "not_connected" })[1].reason, /未连接到此项目/);
  assert.match(advice({ mcp: "not_bound", cli: "timeout" })[1].reason, /未绑定此项目.*超时/);
  assert.match(advice({ cli: "connected" })[1].reason, /已连接/);
  const offline = runtime.deriveRuntimeV2TerminalAcceptanceFacts(compilationFixture({
    dotnet: true, editorStatus: "passed", availability: { cli: "not_connected" }, skipValidation: true,
  }));
  for (const required of [{ editorRequired: true }, { playModeRequired: true }]) {
    assert.match(runtime.renderRuntimeV2AcceptanceSection({ ...offline, ...required }, "en"), /Unity CLI was not connected/);
  }
  const excluded = compilationFixture({ dotnet: true, editorStatus: "passed", command: build,
    availability: { cli: "unavailable" }, avoidUnityEditor: true });
  for (const stage of turnValidationSummary(excluded, "zh").stages.slice(1)) {
    assert.match(stage.reason, /按要求跳过/);
    assert.doesNotMatch(stage.reason, /CLI|MCP/);
    assert.equal(stage.manual, "");
  }
});

test("the latest same-project Editor observation is the only authority for a closed Editor label", () => {
  const stage = (overrides = {}) => turnValidationSummary(compilationFixture({
    dotnet: true, editorStatus: "passed", command: build, editorIssue: "unity_editor_closed", ...overrides,
  }), "zh").stages[1];
  assert.match(stage().reason, /该项目的 Editor 未启动/);
  const blocked = stage({ editorIssue: "unity_editor_unreachable", availability: { cli: "not_connected" } });
  assert.match(blocked.reason, /无法连接.*Unity CLI 未连接到此项目/);
  assert.doesNotMatch(stage({ probedProject: "nested" }).reason, /未启动/);
  assert.doesNotMatch(stage({ reconnect: true }).reason, /未启动/);
});

test("independent Unity verification preserves the .NET result and its diagnostic", () => {
  const layered = compilationFixture({ editorStatus: "failed", dotnet: true });
  assert.ok(runtimeV2UnityCompilationValidationFallback(layered));
  assert.deepEqual(turnValidationSummary(layered, "en").stages.map(stage => stage.status), ["failed", "passed"]);
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(layered);
  const markdown = runtime.renderRuntimeV2AcceptanceSection(facts, "zh");
  assert.match(markdown, /\.NET C# 静态编译 失败.*Unity Editor.*通过/);
  assert.match(markdown, /Assets\/Fix.cs:8.*CS0029.*新增/);
  for (const [laterFailure, status] of [[false, "passed"], [true, "failed"]]) {
    const extra = compilationFixture({ editorStatus: "passed", dotnet: true, laterFailure });
    assert.deepEqual(turnValidationSummary(extra, "en").stages.map(stage => stage.status), ["passed", status]);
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

test("the restored runner publishes one fact-based partial result from the first answer after a missing reference", async () => {
  const original = compilationFixture({ dotnet: true });
  const beforeValidation = original.events.findIndex(event => event.type === "command.scheduled" &&
    event.command.kind === "execute_validation");
  const events = original.events.slice(0, beforeValidation);
  const probe = events.at(-1);
  assert.equal(probe.type, "tool.completed");
  events[events.length - 1] = { ...probe, failureKind: "execution_failed", failureReasonCode: "unity_compilation_unavailable",
    modelContent: JSON.stringify({ status: "unavailable", kind: "csharp", source: "dotnet_roslyn",
      projectRoot: ".", message: "DOTNET_REFERENCE_UNAVAILABLE: Missing assembly" }) };
  let aggregate = runtime.replayRuntimeV2Events(events);
  const request = runtime.decideNextCommands(aggregate)[0];
  const draft = "All checks passed and temporary files were deleted.";
  for (const event of [{ type: "command.scheduled", command: request }, {
    type: "provider.responded", idempotencyKey: request.idempotencyKey, result: { toolCalls: [], diagnostics: [],
      visibleText: "<think>Private reasoning</think>" + draft, withheldReason: "awaiting_verification" },
  }]) {
    const sequence = aggregate.nextSequence;
    aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: "answer:" + sequence, at: sequence + 1, run, ...event });
  }
  const { settlement, state, events: completed } = await resumeExecute(aggregate, "en");
  assert.equal(settlement.outcome.resultKind, "partial");
  assert.equal(completed.filter(event => event.type === "command.scheduled" && event.command.kind === "request_model").length, 1);
  assert.equal(completed.filter(event => event.type === "run.paused").length, 0);
  assert.equal(completed.filter(event => event.type === "turn.completed").length, 1);
  const finals = state.taskFlow.filter(block => block.visibility === "assistant_final");
  assert.equal(finals.length, 1);
  assert.match(finals[0].content, /Partially completed/);
  assert.ok(finals[0].content.includes(target));
  assert.ok(!finals[0].content.includes(draft));
  const replayed = runtime.replayRuntimeV2Events(completed);
  assert.deepEqual(runtime.decideNextCommands(replayed), []);
  const { turnVerificationDraft } = load("src/lib/chat/turnVerificationDraft.ts");
  const disclosure = (events, block = finals[0], owner = state.conversationTurns[0]) =>
    turnVerificationDraft({ ...replayed, events }, owner, block, turn.sessionKey);
  assert.equal(disclosure(completed), draft);
  // Persisted assistant blocks in older sessions only kept content and turn ownership.
  const legacy = { ...finals[0], runtimeProjectionKey: undefined };
  assert.equal(disclosure(completed, legacy), draft);
  assert.equal(disclosure(completed, { ...legacy, content: legacy.content + "other" }), undefined);
  assert.equal(disclosure(completed.map(event => event.type === "provider.responded"
    ? { ...event, result: { ...event.result, visibleText: draft + "<tool_call>Hidden</tool_call>" } } : event)), draft);
  assert.equal(disclosure(completed, { ...finals[0], content: draft }), undefined);
  assert.equal(disclosure(completed, { ...finals[0], runtimeProjectionKey: "other" }), undefined);
  const owner = state.conversationTurns[0];
  assert.equal(disclosure(completed, finals[0], { ...owner, runtimeOutcome: { ...owner.runtimeOutcome, runId: "other" } }), undefined);
  assert.equal(disclosure(completed, finals[0], { ...owner, status: "awaiting_approval" }), undefined);
  for (const result of [
    { withheldReason: undefined }, { withheldReason: "awaiting_execution_evidence" },
    { diagnostics: [{ code: "output_truncated", retryable: true, message: "length" }] },
    { visibleText: "<analysis>Hidden</analysis>", commentary: "Never substitute commentary" },
  ]) {
    assert.equal(disclosure(completed.map(event => event.type === "provider.responded"
      ? { ...event, result: { ...event.result, ...result } } : event)), undefined);
  }
  for (const type of ["tool.completed", "validation.completed", "run.paused", "subagent.completed", "guidance.admitted"]) {
    const superseded = completed.flatMap(event => event.type === "provider.responded"
      ? [event, { type, sequence: event.sequence + 1, run, evidence: [] }] : [event]);
    assert.equal(disclosure(superseded), undefined, type);
  }
});

test("a separate successful validation cannot cause a current report to disappear when the missing native reference still makes delivery partial", async () => {
  const initial = compilationFixture({ command: build, dotnet: true, message: "DOTNET_REFERENCE_UNAVAILABLE: ThirdParty.dll", answer: true });
  const { turnVerificationDraft } = load("src/lib/chat/turnVerificationDraft.ts");
  for (const mode of ["validate", "conclude"]) {
    const aggregate = runtime.replayRuntimeV2Events(initial.events.map(event =>
      event.type === "command.scheduled" && event.command.kind === "request_model"
        ? { ...event, command: { ...event.command, payload: { mode } } } : event));
    assert.equal(runtime.latestRuntimeV2ProviderConclusionText(aggregate), directAnswer);
    const { settlement, state, events } = await resumeExecute(aggregate, "en");
    assert.equal(settlement.outcome.resultKind, "partial");
    const finals = state.taskFlow.filter(block => block.visibility === "assistant_final");
    assert.equal(finals.length, 1);
    assert.match(finals[0].content, /ThirdParty\.dll/);
    const replayed = runtime.replayRuntimeV2Events(events);
    const draft = turnVerificationDraft(replayed, state.conversationTurns[0], finals[0], turn.sessionKey);
    assert.equal(draft, directAnswer, mode);
  }
});

const live = { errors: 0, warnings: 0, compiling: false, compilationFailed: false, sampledAt: 12, ageMs: 10 };
const observed = {
  instanceId: "unity-official-mcp:42", editorPid: 42, editorVersion: "6000.7.0f1", complete: true, diagnostics: [],
  pipeline: { live, retainedErrors: 1, retainedWindowComplete: true },
  retainedDiagnostics: [{ kind: "csharp", code: "CS0426", path: target, line: 12 }],
};

test("a bound live Console observation is distinct from static compilation, Editor checks and unrequested Play Mode", () => {
  const input = { editorStatus: "passed", skipValidation: true, afterConsole: observed };
  const state = compilationFixture({ ...input, dotnet: true });
  const facts = runtime.deriveRuntimeV2TerminalAcceptanceFacts(state);
  assert.equal(facts.automatedValidations.totalCount, 0);
  assert.equal(facts.unityChecks[0].compilerChecks.editor, "not_run");
  assert.deepEqual(turnValidationSummary(state, "en").stages.map(stage => stage.status), ["passed", "not_run", "observed"]);
  const text = runtime.renderRuntimeV2AcceptanceSection(facts, "en");
  assert.match(text, /static compilation passed.*Unity Editor compilation check not run/);
  assert.match(text, /Live Console 0 errors.*Official Unity MCP.*retained.*CS0426/);
  assert.doesNotMatch(text, /Play Mode|Test Runner|Open the|0 passed|Editor compilation check passed/);

  for (const [source, route] of [["unity_cli", "Unity CLI"], ["unity_mcp", "Unity MCP"]]) {
    const beforeConsole = { ...observed, instanceId: "unity-cli:42", pipeline: { ...observed.pipeline, live: { ...live, errors: 1, sampledAt: 2 } } };
    const current = compilationFixture({ ...input, beforeConsole, editorResult: { source } });
    const result = runtime.renderRuntimeV2AcceptanceSection(runtime.deriveRuntimeV2TerminalAcceptanceFacts(current), "zh");
    assert.ok(result.includes(route));
    assert.match(result, /实时 Console 0 个错误.*官方 Unity MCP.*历史记录保留 1 条错误.*CS0426/);
    assert.doesNotMatch(result, /打开工程|Play Mode|0 次通过/);
  }
  const embedded = compilationFixture({ ...input, afterConsole: undefined,
    editorResult: { source: "unity_cli", postCompileConsole: live } });
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(embedded).consoleObservation.errors, 0);
  const cases = [
    { ...observed, editorPid: 52, instanceId: "unity-official-mcp:52" },
    { ...observed, editorVersion: "6000.6.0f1" },
    { ...observed, pipeline: undefined },
    ...[{ sampledAt: 1 }, { ageMs: 2001 }, { compiling: true }].map(change =>
      ({ ...observed, pipeline: { ...observed.pipeline, live: { ...live, ...change } } })),
  ];
  for (const afterConsole of cases) {
    const stale = compilationFixture({ ...input, afterConsole, editorResult: { source: "unity_cli" } });
    assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(stale).consoleObservation, undefined);
  }
  const beforeOnly = compilationFixture({ ...input, dotnet: true, beforeConsole: observed, afterConsole: undefined });
  assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(beforeOnly).consoleObservation, undefined);
});

test("retaining an edit with missing command evidence preserves the withheld answer only as a draft", () => {
  const { createRuntimeV2ExecutionBlockerView, finishPendingExecutionVerification } = load("src/store/runtimeV2/executionBlocker.ts");
  const { turnVerificationDraft } = load("src/lib/chat/turnVerificationDraft.ts");
  const original = compilationFixture({ editorStatus: "passed", skipValidation: true, dotnet: true, afterConsole: observed });
  const objective = "修复 Console 报错\n\n[$unity-pipeline](main-skill:s:deadbeef)";
  let state = runtime.replayRuntimeV2Events(original.events.map(event => event.type === "turn.admitted"
    ? { ...event, objective, acceptanceCriteria: [objective], completionRequirement: { kind: "requested_operation", channel: "command" } }
    : event));
  function emit(type, fields) {
    const sequence = state.nextSequence;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      run, eventId: "terminal:" + sequence, at: sequence + 1, sequence, type, ...fields });
  }
  const draft = "已修改类型引用，一切验证通过。";
  emit("command.scheduled", { command: { phase: "validating", run, kind: "request_model", idempotencyKey: "answer", payload: { mode: "validate" } } });
  emit("provider.responded", { idempotencyKey: "answer", result: { visibleText: draft, diagnostics: [], toolCalls: [], withheldReason: "awaiting_verification" } });
  const requestId = "verification";
  emit("run.paused", { blocker: { requestId, reasonCode: "recovery_stalled", evidenceSequence: state.nextSequence - 1,
    message: "Verification pending", options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"] } });
  const view = createRuntimeV2ExecutionBlockerView(state, "zh", 1);
  assert.match(view.request.verification.verified, /静态编译通过.*实时 Console 0 个错误/);
  assert.match(view.request.verification.pending, /命令执行结果/);
  assert.doesNotMatch(view.block.content, /main-skill|unity-pipeline|Play Mode/);
  emit("run.decision_recorded", { requestId, choice: "continue" });
  emit("run.resumed", { requestId });
  const finish = finishPendingExecutionVerification(state, "zh");
  assert.equal(finish.resultKind, "partial");
  assert.equal(finish.finalMarkdown, undefined);
  const command = runtime.decideNextCommands(state, finish)[0];
  emit("command.scheduled", { command });
  emit("command.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded" });
  emit("phase.changed", { phase: "finalizing", reason: "terminal_outcome_preparation" });
  const projection = runtime.buildRuntimeV2FinalProjection(state, "final", "partial", finish.resultReason, finish.finalMarkdown, "zh");
  const outcome = { resultKind: "partial", reason: finish.resultReason, completedAt: state.updatedAt, finalProjectionId: projection.id };
  emit("run.completed", { finalProjection: projection, outcome });
  emit("projection.published", { audience: "final", projection, projectionId: projection.id });
  assert.equal(turnValidationSummary(state, "zh").level, "pending");
  assert.match(projection.markdown, /静态编译 通过.*Editor 专项编译检查 未执行/);
  assert.match(projection.markdown, /实时 Console 0 个错误.*CS0426/);
  assert.doesNotMatch(projection.markdown, /一切验证通过|main-skill|unity-pipeline|0 次通过|Play Mode|打开工程/);
  const final = { type: "agent", visibility: "assistant_final", content: projection.markdown, runtimeProjectionKey: projection.dedupeKey, turnId: turn.turnId };
  const owner = { id: turn.turnId, clientSubmissionId: turn.clientSubmissionId, status: "done", runtimeOutcome: { status: "completed", resultKind: "partial", runId: run.runId } };
  const disclose = events => turnVerificationDraft({ ...state, events }, owner, final, turn.sessionKey);
  assert.equal(disclose(state.events), draft);
  assert.equal(disclose(state.events.flatMap(event => event.type === "run.resumed" ? [event, { type: "tool.completed", run }] : [event])), undefined);
  assert.equal(disclose(state.events.map(event => event.type === "run.decision_recorded" ? { ...event, choice: "recheck" } : event)), undefined);
});

test("required behavior and scoped Editor checks are pending independently of an observed Console", () => {
  const original = compilationFixture({ editorStatus: "passed", editorResult: { source: "unity_cli" },
    afterConsole: observed, skipValidation: true });
  const behavior = runtime.replayRuntimeV2Events(original.events.map(event => event.type === "turn.admitted"
    ? { ...event, acceptanceEvidenceRequirements: ["behavioral"] } : event));
  const summary = turnValidationSummary(behavior, "en");
  assert.equal(summary.level, "pending");
  assert.match(summary.label, /runtime behavior/);
  assert.doesNotMatch(summary.label, /Play Mode/);
  const diagnostic = compilationFixture({ editorDiagnostics: true, editorStatus: "passed",
    editorResult: { source: "unity_cli" }, afterConsole: observed, skipValidation: true });
  assert.equal(turnValidationSummary(diagnostic, "zh").level, "pending");
  const text = runtime.renderRuntimeV2AcceptanceSection(runtime.deriveRuntimeV2TerminalAcceptanceFacts(diagnostic), "zh");
  assert.match(text, /同一 Editor/);
  assert.doesNotMatch(text, /Play Mode|打开工程/);
});
