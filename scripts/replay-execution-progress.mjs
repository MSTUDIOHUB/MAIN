// Read-only companion to replay-execution-evidence.mjs. Every decision uses
// the actual preceding events. A hypothetical choice never supplies the next
// response, a new validation verdict, or a prediction of time saved.
import assert from "node:assert/strict";

function assertPaired(messages) {
  const pending = new Set();
  for (const m of messages) {
    if (m.role === "tool") {
      assert.ok(pending.delete(m.tool_call_id), "Unpaired tool receipt in compacted conversation");
    } else {
      assert.equal(pending.size, 0, "Tool calls missing receipts");
      for (const call of m.tool_calls ?? []) pending.add(call.id);
    }
  }
  assert.equal(pending.size, 0);
}

function compareCompaction({ state, prepared, audit, load, lib, port }) {
  // Raw model requests are not logged. Restore the exact available tool
  // receipts and reserve the same estimated overhead in both projections.
  const { estimateTokens, estimateMessagesTokens } = load("src/lib/contextTrim.ts");
  const { sameRuntimeV2File } = lib("fileIdentity");
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = port("executionProviderDecisionView");
  const { materializedRuntimeV2SourceCoverage } = port("executionProviderSourceCoverage");
  const workspace = state.turn.workspaceKey;
  const pending = lib("turnTaskReceipt").pendingTurnTaskTargets(state);
  const focus = port("executionProviderRequestContext").directDecisionTargets(state);
  const diagnostics = port("executionValidationCorrection").deriveRuntimeV2ValidationCorrectionWindow(state).diagnosticSourceHints;
  const live = port("executionTypes").createRuntimeV2LiveExecutionState();
  port("executionProviderHistory").restoreRuntimeV2ExecutionHistory(live, state);
  const messages = [{ role: "user", content: state.objective.text }, ...live.messages];
  const facts = port("executionProviderEffectFacts").deriveRuntimeV2ProviderEffectFacts(state);
  const inputBudget = prepared.inputBudget - (audit.estimates?.workspaceRules ?? 0) -
    (audit.estimates?.skillCatalog ?? 0) - estimateTokens("x".repeat(prepared.approximateToolSchemaChars));
  const matches = (paths, window) => paths.some(path => sameRuntimeV2File(path, window.target, workspace));
  const project = enabled => {
    const stickyState = createExecuteHistoryCompactionState();
    const out = boundRuntimeV2ProviderConversation(messages, {
      inputBudget, contextLimit: prepared.inputBudget + prepared.maxOutputTokens, reservedOutputTokens: prepared.maxOutputTokens,
      workspace, stickyState, pendingTargetPaths: enabled ? focus : [], diagnosticSourceHints: enabled ? diagnostics : [],
    }, facts);
    assertPaired(out);
    assert.ok(estimateMessagesTokens(out) <= inputBudget, "Budget exceeded");
    const current = materializedRuntimeV2SourceCoverage(out, workspace, facts);
    const active = current.filter(w => matches(focus, w));
    const unresolved = active.filter(w => matches(pending, w));
    return { pendingFiles: unresolved.length, pendingWindows: unresolved.reduce((n, w) => n + w.windows.length, 0),
      activeFiles: active.length, activeWindows: active.reduce((n, w) => n + w.windows.length, 0) };
  };
  return { pending: pending.length, withoutHints: project(false), withHints: project(true) };
}

// A synthetic proposal in an isolated prefix tests classification and
// authority only. Never dispatch it or supply an execution result.
function probeChecklistCommand(fork, request, recorded, lib, replay) {
  const task = lib("turnTaskReceipt").latestTurnTaskReceipt(fork)?.tasks.find(t =>
    t.kind === "verify" && t.command && (t.status === "pending" || t.status === "in_progress"));
  if (!task) return;
  const { schemaVersion, at, run } = recorded;
  const proposed = replay([...fork.events, { ...recorded, sequence: fork.nextSequence, command: request },
    { schemaVersion, at, run, type: "provider.responded", sequence: fork.nextSequence + 1,
      eventId: "probe-" + recorded.sequence, idempotencyKey: request.idempotencyKey,
      result: { diagnostics: [], toolCalls: [{ id: "probe-check-" + recorded.sequence, name: "run_command",
        arguments: { command: task.command, ...(task.cwd ? { cwd: task.cwd } : {}) } }] } }]);
  return lib("decision").decideNextCommands(proposed).some(c => c.kind === "execute_validation" && c.payload.validationAuthority);
}

export function replayExecutionProgress({ rows, events, aggregate, requests, feedbackBlocks, load, lib, port, replay, verify, onProgress }) {
  const { isSameCanonicalRunIdentity: same } = load("src/lib/turnRuntimeContract.ts");
  const { isWorkspaceMutationToolName } = load("src/lib/workspaceMutationTools.ts");
  const { collectCapsuleExecutionHistory: history } = load("src/lib/capsuleExecutionHistory.ts");
  const { decideRuntimeV2ExecutePhaseTransition: transition, runtimeV2DirectExecuteReadyForConclusion: ready } = lib("phaseTransition");
  const { beginRuntimeV2ActionReasoningScope: policy, recordRuntimeV2ReasoningSample: record,
    deriveRuntimeV2ReasoningOnlyTimeoutMs: timeout } = port("executionProviderRequestPolicy");
  const owner = aggregate.run.identity;
  const logged = name => rows.filter(r => r.event === "store.runtime_v2_" + name);
  const indexed = name => new Map(logged(name).map(r => [r.payload.commandKey, r]));
  const contexts = indexed("context_prepared");
  const stops = indexed("provider_reasoning_truncated");
  const retryKeys = new Set(logged("provider_request_timing").filter(r =>
    r.payload.stage === "dispatched" && r.payload.attempt === "reasoning_retry").map(r => r.payload.commandKey));
  const dispatch = p => JSON.stringify([p.processId, p.dispatchSequence]);
  const audits = logged("provider_context_audit").map(r => r.payload);
  const times = new Map(logged("provider_context_audit_settled").map(r => [dispatch(r.payload), r.payload.elapsedMs]));
  const answers = new Set(events.filter(e => e.type === "provider.responded" && same(e.run, owner)).map(e => e.idempotencyKey));
  const live = port("executionTypes").createRuntimeV2LiveExecutionState();
  const retryFacts = new Map();
  const compactions = [], transitions = [], trials = [], pressure = [];
  let recordedReuse = 0, productiveRetries = 0, interruptedMs = 0, retryMs = 0;
  for (const r of requests) {
    if (!same(r.command.run, owner)) continue;
    const key = r.command.idempotencyKey;
    const prepared = contexts.get(key)?.payload;
    if (!prepared) continue;
    const prefix = events.slice(0, r.sequence);
    const state = replay(prefix);
    const pending = lib("turnTaskReceipt").pendingTurnTaskTargets(state);
    const change = transition(state, { isMutationToolName: isWorkspaceMutationToolName });
    if (change?.to === "validating" && pending.length && r.command.payload.mode === "execute") {
      const fork = replay([...prefix, { schemaVersion: r.schemaVersion, sequence: r.sequence, at: r.at,
        run: owner, type: "phase.changed", eventId: "replay-" + r.sequence, phase: change.to, reason: change.reason }]);
      assert.deepEqual(lib("turnTaskReceipt").pendingTurnTaskTargets(fork), pending);
      const request = lib("decision").decideNextCommands(fork)[0];
      if (request?.kind === "request_model" && request.payload.mode === "validate") {
        assert.equal(ready(fork), false, "Interim validation cannot settle pending targets");
        transitions.push({ at: r.at, sequence: r.sequence, pending: pending.length,
          wouldScheduleChecklistCheck: probeChecklistCommand(fork, request, r, lib, replay) });
      }
    }
    const reads = lib("executionReadPressure").executionReadPressure(state);
    if (onProgress && (reads || r.command.payload.recoveryPressure)) {
      const { progress } = port("executionProgressDiagnostic").executionProgressDiagnostic(
        state, pending.length, r.command.payload.recoveryPressure?.reason, r.at);
      assert.ok(progress && !progress.unavailable, "Could not reconstruct execution progress");
      onProgress({ sequence: r.sequence, ...progress });
    }
    if (reads) {
      assert.ok(timeout({ isLocal: true, readPressure: reads }) < timeout({ isLocal: true }));
      pressure.push({ ...reads, existingPressure: !!r.command.payload.recoveryPressure });
    }
    const attempts = audits.filter(p => p.commandKey === key);
    if (!attempts.length) continue; // e.g. a prepared intake read with no wire request
    const first = attempts[0];
    if (prepared.stickyCompactionStatus?.startsWith("compacted") && prepared.inputBudget > 0 && pending.length) {
      compactions.push(compareCompaction({ state, prepared, audit: first, load, lib, port }));
    }
    // The logs do not store endpoint secrets. Use one opaque scope per
    // logged process and protocol, and the real owner, phase and guidance.
    const decision = policy({ live, aggregate: state, run: owner, mode: prepared.mode, directPhase: r.command.phase,
      eligible: prepared.reasoningOnlyTimeoutMs > 0 || !!prepared.reuseReasoningFallback,
      guidanceSequence: prefix.findLast(e => e.type === "guidance.admitted")?.sequence ?? 0,
      settings: { provider: first.protocol, model: first.processId, reasoningRequest: "auto", localReasoningMode: "auto" },
      textEnvelope: !!prepared.textEnvelope });
    if (prepared.reuseReasoningFallback) recordedReuse++;
    if (decision.reuseReasoningFallback) trials.push(r.sequence);
    if (!answers.has(key)) continue;
    const stop = stops.get(key);
    const elapsed = times.get(dispatch(first));
    const second = attempts[1] && times.get(dispatch(attempts[1]));
    let fact;
    if (stop?.payload.clientStopReason === "reasoning_only_timeout" && stop.payload.recovery === "provider_reasoning_toggle_off" &&
        retryKeys.has(key) && attempts.length === 2 && elapsed > 0 && second > 0) {
      fact = { reason: "reasoning_only_timeout", at: Math.round(stop.timestamp * 1000), elapsedMs: elapsed };
      retryFacts.set(key, fact);
      interruptedMs += elapsed;
      retryMs += second;
      const next = requests.find(q => q.sequence > r.sequence);
      if (port("executionReasoningCost").hasProductiveAction(replay(events.slice(0, next?.sequence)), key)) productiveRetries++;
    }
    // Feed only observed costs, including when the new policy would differ.
    if (decision.measureActionCost && elapsed > 0 && (fact || attempts.length === 1)) {
      record(live, key, 0, fact, !!prepared.reuseReasoningFallback, elapsed + (fact ? second : 0));
    }
  }
  const count = state => {
    const items = history(state, "zh");
    return Object.fromEntries(["write", "read", "retry", "validation", "reused", "blocked", "wait"]
      .map(kind => [kind, items.filter(row => row.kind === kind).length]));
  };
  // Older checkpoints did not have dispatch metadata. Overlay matched
  // transport facts only in this in-memory presentation projection.
  const enriched = replay(events.map(e => e.type === "provider.responded" && !e.result.retry && retryFacts.has(e.idempotencyKey)
    ? { ...e, result: { ...e.result, retry: retryFacts.get(e.idempotencyKey) } } : e));
  assert.deepEqual(enriched.terminalOutcome, aggregate.terminalOutcome);
  assert.deepEqual(enriched.evidence, aggregate.evidence);
  const feedback = state => load("src/lib/capsuleModelFeedback.ts").collectTurnModelFeedbackHistory({
    blocks: feedbackBlocks, aggregate: state, language: "zh", sessionKey: owner.sessionKey,
    displayTurnId: owner.turnId, logicalTurnId: owner.turnId,
  });
  assert.deepEqual(feedback(enriched), feedback(aggregate), "Execution facts must not change model commentary");
  const reads = events.filter(e => e.type === "tool.completed" && same(e.run, owner) &&
    e.presentation?.toolName === "read_file" && e.status === "succeeded");
  const sum = name => Object.fromEntries(["pendingFiles", "pendingWindows", "activeFiles", "activeWindows"]
    .map(k => [k, compactions.reduce((n, v) => n + v[name][k], 0)]));
  const report = {
    recordedOutcome: aggregate.terminalOutcome?.resultKind, finalProjections: events.filter(e =>
      e.type === "projection.published" && e.audience === "final").length,
    reasoning: { matchedTimeouts: retryFacts.size, productiveRetries, interruptedMs, retryMs,
      recordedReuse, eligiblePrefixes: trials.length, firstEligibleSequence: trials[0] },
    reads: { total: reads.length, cached: reads.filter(e => e.receiptOrigin === "replayed").length,
      flagged: pressure.length, mixed: pressure.filter(p => p.fresh).length,
      withoutExistingPressure: pressure.filter(p => !p.existingPressure).length },
    interimValidation: { eligiblePrefixes: transitions.length, first: transitions[0], firstWithOnePending: transitions.find(t => t.pending === 1),
      proposedChecks: transitions.filter(t => t.wouldScheduleChecklistCheck !== undefined).length,
      schedulableChecks: transitions.filter(t => t.wouldScheduleChecklistCheck).length },
    reconstructedCompaction: { comparisons: compactions.length, pendingFileOpportunities: compactions.reduce((n, c) => n + c.pending, 0),
      withoutHints: sum("withoutHints"), withHints: sum("withHints") },
    capsule: { modelFeedback: feedback(aggregate).length, checkpoint: count(aggregate), withLoggedRetryFacts: count(enriched) },
  };
  if (verify) {
    const c = report.reconstructedCompaction;
    assert.ok(productiveRetries >= 2 && trials.length, "No learned retry strategy reproduced");
    assert.ok(pressure.some(p => p.fresh && !p.existingPressure), "Missing mixed reread detection");
    assert.ok(transitions.length, "No interim validation reproduced");
    if (report.interimValidation.proposedChecks) assert.ok(report.interimValidation.schedulableChecks, "No proposed check scheduled");
    assert.ok(c.comparisons && c.withHints.pendingFiles >= c.withoutHints.pendingFiles &&
      c.withHints.pendingWindows > c.withoutHints.pendingWindows, "No increase in current pending source coverage");
    assert.equal(report.capsule.withLoggedRetryFacts.write, lib("validationReceipt").runtimeV2WorkspaceChangeReceipts(aggregate)
      .filter(e => same(e.run, owner)).length);
    assert.ok(report.capsule.withLoggedRetryFacts.retry >= retryFacts.size, "Retry projection incomplete");
  }
  return report;
}
