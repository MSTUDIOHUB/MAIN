import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { runtimeV2ValidationRecoveryDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { decideRuntimeV2SemanticFailureRecovery } = load("src/lib/runtime-v2/controllerRecovery.ts");
const { restoreRuntimeV2ProviderRecoveryHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { isRuntimeV2ProviderAnswerHandoff } = load("src/lib/runtime-v2/providerAnswer.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "client", turnId: "turn" };
const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
const path = "Assets/Runtime/Queue.cs";
const hash = letter => "sha256-" + letter.repeat(64);
const unavailable = { status: "unavailable", kind: "csharp", source: "dotnet_roslyn", projectRoot: ".",
  message: "DOTNET_REFERENCE_UNAVAILABLE: Missing assembly" };
const report = "All verification passed and all test outputs were removed.";

function fixture({ compiler = unavailable, admission = {}, restored = false, child = false, acting = false } = {}) {
  let state;
  const emit = (type, fields) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state ?? null, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type, sequence, eventId: "event-" + sequence, at: sequence + 1, ...(state ? { run } : {}), ...fields });
    return state.events.at(-1);
  };
  const command = (kind, payload) => {
    const idempotencyKey = "cmd-" + state.nextSequence;
    emit("command.scheduled", { command: { run, kind, phase: state.phase, payload, idempotencyKey } });
    return idempotencyKey;
  };
  const edit = (version, previousVersion) => emit("tool.completed", {
    idempotencyKey: command("execute_tool", { toolName: "replace_in_file", arguments: { path } }),
    status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "write-" + state.nextSequence, kind: "mutation", target: path, version, previousVersion }],
  });
  emit("turn.admitted", { turn, strategy: "execute", objective: "Correct queue handling", constraints: [],
    completionRequirement: { kind: "workspace_change" }, acceptanceCriteria: ["Queue updated"],
    acceptanceEvidenceRequirements: [null], ...admission });
  emit("run.started", { phase: "acting" });
  if (child) {
    const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, requestedAt: 1, nextId: () => "child",
      candidates: [{ scopeKey: "queue", objective: "Check the queue", allowedPaths: [path], taskKind: "review", accessMode: "read" }] });
    emit("subagents.scheduled", { maxActiveSubagents: 1, jobs });
    for (const phase of ["request_opened", "closed"]) emit("subagent.telemetry", { telemetry: { jobId: "child", phase, at: 2 } });
    const evidence = [{ kind: "source", target: path, version: hash("a"), id: "child-read" }];
    const review = runtime.compileRuntimeV2SubagentReport({ draft: { summary: "Checked the queue.",
      findings: [{ statement: "Queue implementation found.", evidence_ids: ["child-read"] }], unresolved: [] }, evidence });
    emit("subagent.completed", { jobId: "child", status: "completed", summary: review.summary, report: review, evidence });
    emit("subagent.handoff_delivered", { jobId: "child", contextEntryId: "child:child", evidenceIds: ["child-read"],
      citationPrefix: runtime.runtimeV2SubagentCitationPrefix(state.subagents, jobs[0]) });
  }
  edit(hash("b"), hash("a"));
  if (restored) edit(hash("a"), hash("b"));
  if (!acting) emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const compile = runtime.decideNextCommands(state, { checkUnityCompilation: true })[0];
  emit("command.scheduled", { command: compile });
  const event = emit("tool.completed", { idempotencyKey: compile.idempotencyKey, status: "failed", effectKind: "observation",
    failureKind: "execution_failed", failureReasonCode: "unity_compilation_unavailable", modelContent: JSON.stringify(compiler), evidence: [] });
  return {
    get state() { return state; }, emit, command, edit, compile, event,
    reply(extras = {}) {
      const sourceEvent = emit("provider.responded", { idempotencyKey: command("request_model", { mode: acting ? "execute" : "validate" }),
        result: { visibleText: child ? report + " [A.F1]" : report, withheldReason: acting ? "awaiting_execution_evidence" : "awaiting_verification",
          diagnostics: [], toolCalls: [], ...extras } });
      for (const draft of runtime.runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent })) emit(draft.type, draft);
      return sourceEvent;
    },
  };
}

const decide = (aggregate, extra = {}) => runtimeV2ValidationRecoveryDecision({ aggregate, language: "en", hasProjectValidation: false, ...extra });

test("a complete execution report can hand off an exhausted compiler without asking for a second report or more local tests", () => {
  const f = fixture({ acting: true });
  f.reply({ visibleText: "Updated queue ownership. Local probe exited zero. The project dependency is unavailable." });
  const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(f.state.events)));
  assert.equal(decide(restored, { hasProjectValidation: true }), null);
  assert.equal(decide(restored, { approvalPending: true }), null);
  const decision = decide(restored);
  assert.equal(decision?.resultKind, "partial");
  assert.equal(runtime.decideNextCommands(restored, decision)[0].kind, "finalize_turn");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restored), false);
  f.edit(hash("d"), hash("b"));
  assert.equal(decide(f.state), null);
  for (const extras of [{ withheldReason: "awaiting_verification" }, { diagnostics: [{ code: "output_truncated" }] }]) {
    f.reply(extras);
    assert.equal(decide(f.state), null);
  }
  for (const options of [
    { admission: { acceptanceEvidenceRequirements: ["behavioral"] } },
    { compiler: { ...unavailable, message: "DOTNET_TIMEOUT: retry" } },
    { admission: { completionRequirement: { kind: "workspace_change", requireUnityEditor: true } } },
  ]) {
    const pending = fixture({ ...options, acting: true });
    pending.reply();
    assert.equal(decide(pending.state), null);
  }
});

test("a complete answer with a same-response child citation reaches the same partial outcome without another provider call", () => {
  for (const child of [true, false]) {
    const f = fixture({ child });
    assert.equal(decide(f.state), null);
    const answer = f.reply();
    const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(f.state.events)));
    assert.equal(restored.events.at(-1).type, child ? "subagent.handoff_applied" : "provider.responded");
    assert.equal(runtime.latestRuntimeV2Answer(restored), answer.result.visibleText);
    assert.equal(runtime.deriveRuntimeV2ProviderRecoveryPressure(restored)?.reason, "non_actionable_response");
    const decision = decide(restored);
    assert.equal(decision?.resultKind, "partial");
    assert.equal(runtime.decideNextCommands(restored, decision)[0].kind, "finalize_turn");
    assert.equal(decide(restored, { hasProjectValidation: true }), null);
    const projection = runtime.buildRuntimeV2FinalProjection(restored, "final", decision.resultKind, decision.resultReason, decision.finalMarkdown, "en");
    assert.ok(!projection.markdown.includes(report));
    assert.ok(projection.markdown.includes(path));
    assert.match(projection.markdown, /partial/i);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restored), false);
  }
});

test("only the same parent response acknowledgement survives restoration; superseding evidence still invalidates it", () => {
  const f = fixture({ child: true });
  const answer = f.reply();
  const applied = f.state.events.at(-1);
  const next = runtime.decideNextCommands(f.state)[0];
  const ports = { live: { messages: [] }, context: { phaseLanguage: "en" } };
  restoreRuntimeV2ProviderRecoveryHistory(ports, f.state, next);
  assert.ok(ports.live.messages.some(item => item.content === answer.result.visibleText));
  for (const changes of [{ sourceEventId: "older" }, { source: "work_plan" }, { run: { ...run, attemptId: "other" } }]) {
    const stale = { ...applied, ...changes };
    const state = { ...f.state, events: [...f.state.events.slice(0, -1), stale] };
    assert.equal(isRuntimeV2ProviderAnswerHandoff(stale, state.events), false);
    assert.equal(runtime.latestRuntimeV2Answer(state), "");
    assert.equal(decide(state), null);
  }
  f.emit("observation.recorded", { evidence: { id: "new", kind: "source", target: path, version: hash("c") } });
  assert.equal(decide(f.state), null);
  f.edit(hash("d"), hash("b"));
  assert.equal(decide(f.state), null);
});

test("a validation answer cannot close over in-flight observations, newer instructions or a truncated response", () => {
  const f = fixture();
  const idempotencyKey = f.command("request_model", { mode: "validate" });
  f.emit("observation.recorded", { evidence: { id: "arrived", kind: "source", target: path, version: hash("b") } });
  f.emit("provider.responded", { idempotencyKey, result: { visibleText: report, toolCalls: [], diagnostics: [] } });
  assert.equal(decide(f.state), null);
  f.reply({ diagnostics: [{ code: "output_truncated", retryable: true, message: "length" }] });
  assert.equal(decide(f.state), null);
  f.reply();
  assert.equal(decide(f.state)?.resultKind, "partial");
  f.emit("guidance.admitted", { text: "Also update the consumer." });
  assert.equal(decide(f.state), null);
});

test("a prohibited compiler cannot be recovered by making the provider repeat a complete handoff", () => {
  const compiler = { status: "unavailable", kind: "csharp", source: "dotnet_roslyn",
    message: "DOTNET_PERMISSION_REQUIRED: C# checking requires workspace read and compiler permission." };
  const admission = { capabilityRestrictions: ["command", "external_interaction"] };
  const f = fixture({ compiler, admission });
  assert.equal(decide(f.state), null);
  assert.equal(decideRuntimeV2SemanticFailureRecovery({ aggregate: f.state, command: f.compile, event: f.event }), null);
  f.reply();
  const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(f.state.events)));
  const result = decide(restored);
  assert.equal(result?.resultKind, "partial");
  assert.match(result.resultReason, /command/i);
  assert.equal(result.finalMarkdown, undefined, "the unchecked success claim must not be rendered");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restored), false);
  assert.equal(runtime.decideNextCommands(restored, result)[0].kind, "finalize_turn");
  for (const extra of [{ hasProjectValidation: true }, { approvalPending: true }]) assert.equal(decide(restored, extra), null);
  const replay = restored.events.map(e => e.sequence === f.event.sequence ? { ...e, receiptOrigin: "replayed" } : e);
  assert.equal(decide(runtime.replayRuntimeV2Events(replay)), null);
  f.edit(hash("c"), hash("b"));
  f.reply();
  assert.equal(decide(f.state), null, "a new version invalidates the old boundary");
  for (const options of [
    { admission: {} }, { admission: { approvalRequiredCapabilities: ["command"] } },
    { admission: { ...admission, acceptanceEvidenceRequirements: ["behavioral"] } },
    { admission: { ...admission, completionRequirement: { kind: "workspace_change", waitForEditorVerification: true } } },
    { compiler: { ...compiler, message: "DOTNET_TIMEOUT: slow" } },
    { compiler: { ...compiler, source: "unity_editor" } },
  ]) {
    const pending = fixture({ compiler, admission, ...options });
    pending.reply();
    assert.equal(decide(pending.state), null, JSON.stringify(options));
  }
});

test("a scoped native dependency gap does not count as a rejected tool action", () => {
  for (const message of [unavailable.message, "DOTNET_TIMEOUT: expired", "DOTNET_INVALID_RECEIPT: invalid"]) {
    const f = fixture({ compiler: { ...unavailable, message } });
    const recovery = decideRuntimeV2SemanticFailureRecovery({ aggregate: f.state, command: f.compile, event: f.event });
    assert.equal(recovery === null, message === unavailable.message);
  }
});

test("an isolated result is local evidence only; an observed mismatch needs a fresh comparison or new source", () => {
  function probe(f, outcome, expectedOutputDigest = hash("d")) {
    const idempotencyKey = f.command("execute_tool", { toolName: "run_isolated_test", arguments: {} });
    f.emit("tool.completed", { idempotencyKey, status: outcome === "output_matched" ? "succeeded" : "failed",
      evidence: [], effectKind: "observation", presentation: { toolName: "run_isolated_test", target: "Probe" },
      isolatedTest: { outcome, expectedOutputDigest, requestDigest: idempotencyKey, sources: [{ path, version: hash("b") }],
        sourcesCurrent: true, exitCode: outcome === "process_failed" ? 1 : 0, cleanup: { verified: false } } });
    f.reply();
  }
  for (const outcome of ["output_matched", "process_failed", "launch_failed", "timed_out", "output_unavailable"]) {
    const f = fixture();
    probe(f, outcome);
    assert.equal(decide(f.state)?.resultKind, "partial", outcome);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
    assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(f.state).automatedValidations.currentPassedCount, 0);
  }
  const f = fixture();
  probe(f, "output_mismatch");
  assert.equal(decide(f.state), null);
  probe(f, "output_matched", hash("e"));
  assert.equal(decide(f.state), null);
  probe(f, "output_matched");
  assert.equal(decide(f.state)?.resultKind, "partial");
  probe(f, "output_mismatch");
  f.edit(hash("c"), hash("b"));
  f.reply();
  assert.equal(decide(f.state)?.resultKind, "partial");
});

test("a compiler prerequisite is not permission to skip unresolved work, failed validation or explicit acceptance", () => {
  const requirements = [{ kind: "requested_operation", channel: "command", exactCommand: "dotnet test" },
    { kind: "workspace_change", waitForEditorVerification: true }, { kind: "workspace_change", requireUnityEditor: true },
    { kind: "workspace_change", editorDiagnostics: true }];
  for (const options of [
    ...requirements.map(completionRequirement => ({ admission: { completionRequirement } })),
    { admission: { desktopValidationRequested: true } },
    { admission: { acceptanceEvidenceRequirements: ["behavioral"] } },
    { admission: { acceptanceEvidenceRequirements: ["interaction"] } },
    { compiler: { ...unavailable, message: "DOTNET_TIMEOUT: expired" } },
    { compiler: { ...unavailable, message: "DOTNET_INVALID_RECEIPT: absent" } },
    { compiler: { ...unavailable, projectRoot: "Other" } },
  ]) {
    const f = fixture(options);
    f.reply();
    assert.equal(decide(f.state), null, JSON.stringify(options));
  }
  const failed = fixture();
  failed.emit("validation.completed", { idempotencyKey: failed.command("execute_validation",
    { toolName: "run_command", arguments: { command: "dotnet test" } }),
    passed: false, evidence: [], failureKind: "assertion_failed" });
  failed.reply();
  assert.equal(decide(failed.state), null);
  const pending = fixture();
  const tasks = [{ title: "Update consumer", kind: "change", targets: ["Assets/Worker.cs"], status: "pending" }];
  pending.emit("tool.completed", { idempotencyKey: pending.command("execute_tool", { toolName: "update_tasks", arguments: { tasks } }),
    status: "succeeded", effectKind: "observation", modelContent: runtime.executeUpdateTurnTasksReceiptJson({ tasks }), evidence: [] });
  pending.reply();
  assert.equal(decide(pending.state), null);
  const restored = fixture({ restored: true });
  restored.reply();
  assert.equal(decide(restored.state, { approvalPending: true }), null);
  assert.equal(decide(restored.state)?.resultKind, "blocked");
});
