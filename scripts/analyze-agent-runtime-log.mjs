#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeProviderContextAudit } from "./provider-context-audit.mjs";
import { restoreRuntimeLog } from "./restore-runtime-log.mjs";

export const READ_FILE_TOOL_NAMES = new Set([
  "read_file",
]);

const SAFE_WORKSPACE_READ_TOOL_NAMES = new Set([
  "list_directory",
  "glob_search",
  "grep_search",
  "repo_map_search",
  "repo_map_context",
  "code_ast_query",
  "find_symbol_references",
  "read_file",
  "get_file_outline",
  "git_status",
  "git_diff",
  "get_project_skeleton",
]);

export const MUTATION_TOOL_NAMES = new Set([
  "apply_patch",
  "replace_in_file",
  "write_file",
]);

export const VALIDATION_TOOL_NAMES = new Set([
  "browser_evaluate",
  "execute_command",
  "get_pty_status",
  "read_pty_buffer",
  "read_pty_since",
  "read_pty_tail",
  "run_command",
  "send_pty_input",
]);

const NO_ACTION_STOP_REASONS = new Set([
  "approved_plan_completion_guard",
  "approved_plan_completion_guard_no_evidence",
  "approved_plan_read_file_repeat_limit",
  "approved_plan_reasoning_length_no_action",
  "approved_plan_repeated_browser_validation",
  "approved_plan_repeated_read_file",
  "empty_model_response",
  "execute_completion_claim_without_evidence",
  "execute_no_progress_batch_loop",
  "execute_read_only_no_action_checkpoint",
  "execute_replanning_text_without_evidence",
  "execute_xml_text_without_action",
  "execution_evidence_required",
  "force_plan_continuation_limit",
  "max_iterations_boundary",
  "missing_tool_reprompt_limit",
  "no_progress_batch_loop",
  "no_progress_cached_read_only_length",
  "plan_empty_response_checkpoint",
  "plan_execution_no_tool_checkpoint",
  "plan_recovery_prompt_limit",
  "plan_refine_long_output_limit",
  "read_file_repeat_limit_batch",
  "remaining_plan_tasks_limit",
  "repeat_edit_target_without_validation",
]);

const LOG_LINE_PATTERN = /^\s*\[([^\]]+)\]\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.+?)\s*$/;

function asString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNonNegativeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
}

function incrementCounter(counter, key, amount = 1) {
  const value = (Object.hasOwn(counter, key) ? counter[key] : 0) + amount;
  Object.defineProperty(counter, key, { value, enumerable: true, writable: true, configurable: true });
}

function localTestMetrics() {
  return { attempts: 0, reusedInputs: 0, cleanupVerified: 0, cleanupUnconfirmed: 0, outcomes: {}, diagnostics: {} };
}

export function parseAgentRuntimeLogLine(line) {
  const match = String(line).match(LOG_LINE_PATTERN);
  if (!match) return null;

  try {
    const payload = JSON.parse(match[4]);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    return {
      timestamp: match[1],
      level: match[2],
      event: match[3],
      payload,
    };
  } catch {
    return null;
  }
}

export function parseAgentRuntimeLog(logText) {
  return restoreRuntimeLog(String(logText)
    .split(/\r?\n/)
    .map(parseAgentRuntimeLogLine)
    .filter(Boolean));
}

function createRun(event, runIndex) {
  const { payload } = event;
  const runtimeVersion = event.event.startsWith("store.runtime_v2_")
    ? "v2"
    : "v1";
  return {
    runIndex,
    runtimeVersion,
    runId: asString(payload.runId),
    turnId: asString(payload.turnId),
    startedAt: event.timestamp,
    endedAt: event.timestamp,
    workflowMode: runtimeVersion === "v1" ? asString(payload.workflowMode) || asString(payload.strategy) : null,
    runtimeIntent: runtimeVersion === "v1" ? asString(payload.runtimeIntent) || asString(payload.strategy) : null,
    iterationLimit: asNonNegativeInteger(payload.maxIterations),
    maxIteration: 0,
    providerRequests: 0,
    ...emptyProviderLatency(),
    providerProtocolFailures: 0,
    providerTransportFailures: 0,
    providerRequestTimeouts: 0,
    toolDeadlineExceeded: 0,
    lifecycleDeadlineClosures: 0,
    providerRecoveryStallClosures: 0,
    providerActionRejections: 0,
    maxProviderRecoveryOccurrence: 0,
    sourceOnlyFrontierContexts: 0,
    providerActionWindows: 0,
    correctiveMutationActionWindows: 0,
    closedRecoveryActionWindows: 0,
    totalToolCalls: 0,
    unclassifiedToolCalls: 0,
    readFileCalls: 0,
    mutationToolCalls: 0,
    committedMutations: 0,
    directCommittedMutations: 0,
    stagedSubagentMutations: 0,
    subagentCommittedMutations: 0,
    committedMutationFiles: [],
    subagentCommittedMutationFiles: [],
    committedMutationFileCount: 0,
    replayedReadFileCalls: 0,
    repetitionAborts: 0,
    executionContractRevision: null,
    executionContractCommittedTargetCount: 0,
    executionContractPendingTargetCount: 0,
    requiredValidationCount: 0,
    passedRequiredValidationCount: 0,
    validationPassRatio: "0/0",
    unityCompilationExecuted: false,
    unityCompilationStatus: "not_executed",
    finalProjectionCount: 0,
    validationToolCalls: 0,
    isolatedTests: localTestMetrics(),
    firstMutationIteration: null,
    firstMutationTimestamp: null,
    firstMutationElapsedMs: null,
    noActionStops: 0,
    providerCompatibilityRetries: 0,
    contextPacks: 0,
    budgetCompactions: 0,
    invalidatedCompactions: 0,
    stickyReuses: 0,
    underBudget: 0,
    forcedContextPacks: 0,
    actualDroppedMessages: 0,
    subagentRequests: 0,
    subagentContextHandoffs: 0,
    subagentAutoJoins: 0,
    subagentClosedObservationLoops: 0,
    subagentsJoined: 0,
    degradedSubagents: 0,
    subagentOutputTruncations: 0,
    subagentReasoningOnlyTruncations: 0,
    subagentReasoningRetries: 0,
    completedSubagentsWithoutReport: 0,
    subagentProviderActions: 0,
    failedSubagentsWithoutEvidence: 0,
    providerRequestsAfterFailedSubagentJoin: 0,
    lastFailedSubagentJoinAt: null,
    recoveryExhaustions: 0,
    actionRecoveryExhaustions: 0,
    softSignals: 0,
    protocolDriftSignals: 0,
    repeatedActionSignals: 0,
    validationPasses: 0,
    validationFailures: 0,
    invalidValidationAttempts: 0,
    validationFallbacks: 0,
    failureReadWindows: 0,
    sourceMismatchRefreshes: 0,
    runtimeOwnedSourceRefreshes: 0,
    normalizedToolBatches: 0,
    discardedToolCalls: 0,
    mutationPreflightRejections: 0,
    oversizedMutationRejections: 0,
    outsideWorkspaceMutationRejections: 0,
    correctiveTargetRejections: 0,
    mutationSourceTextMismatches: 0,
    investigationMutationSurfaceViolations: 0,
    sourceGapMutationSurfaceViolations: 0,
    mutationRequestsWithoutLease: 0,
    mutationEditorFallbacks: 0,
    maxAvailableContextEntries: 0,
    maxDroppedContextEntries: 0,
    maxStrategyPivotRevision: 0,
    contextAnchorLosses: 0,
    discardedSafeReadBatches: 0,
    semanticProtocolFallbacks: 0,
    terminalResultKind: null,
    terminalReason: null,
    staticOnlyBehavioralCriterionIds: [],
    warnings: [],
    toolCallsByName: {},
    stopReasons: {},
    forcedContextReasons: {},
    executePolicies: {},
    mutationLeaseAuthorities: {},
    phaseTransitions: {},
    projections: {},
    eventCount: 0,
  };
}

function extractToolNames(payload) {
  const names = Array.isArray(payload.names)
    ? payload.names
    : Array.isArray(payload.toolNames)
      ? payload.toolNames
      : payload.toolNames &&
          typeof payload.toolNames === "object" &&
          Array.isArray(payload.toolNames.names)
        ? payload.toolNames.names
        : [];
  return names
    .filter((name) => typeof name === "string" && name.trim())
    .map((name) => name.trim());
}

function isNoActionStop(event) {
  if (event.event === "agent.stopped_no_action") return true;
  if (event.event === "store.non_actionable_stop") {
    const reason = asString(event.payload.reason);
    const recoveryReason = asString(event.payload.recoveryReason);
    return reason === "no_action" ||
      NO_ACTION_STOP_REASONS.has(recoveryReason) ||
      NO_ACTION_STOP_REASONS.has(reason);
  }
  return false;
}

function isRuntimeMetricEvent(event) {
  return event.event.startsWith("agent.") ||
    event.event === "store.non_actionable_stop" ||
    event.event.startsWith("store.runtime_v2_");
}

function recordToolName(run, name, iteration, commandKind = null) {
  if (!name) {
    run.unclassifiedToolCalls += 1;
    return;
  }
  incrementCounter(run.toolCallsByName, name);
  if (READ_FILE_TOOL_NAMES.has(name)) run.readFileCalls += 1;
  if (MUTATION_TOOL_NAMES.has(name)) {
    run.mutationToolCalls += 1;
    if (run.firstMutationIteration === null && iteration > 0) {
      run.firstMutationIteration = iteration;
    }
  }
  if (commandKind ? commandKind === "execute_validation" : VALIDATION_TOOL_NAMES.has(name)) run.validationToolCalls += 1;
}

const publishedFinalProjectionIds = new WeakMap();
const openedProviderCommands = new WeakMap();
const providerTimings = new WeakMap();
const emptyProviderLatency = () => ({
  providerDispatches: 0,
  reasoningOnlyTimeouts: 0,
  timedReasoningOnlyTimeouts: 0,
  reasoningOnlyTimeoutMs: 0,
  reasoningTimeoutsWithoutUsage: 0,
  reasoningRetryDispatches: 0,
  timedReasoningRetries: 0,
  reasoningRetryMs: 0,
  reasoningFallbackReuses: 0,
});
const providerLatencyMetrics = Object.keys(emptyProviderLatency());

// Debug timestamps are seconds. Durations below are per physical request,
// never accumulated into token usage or presented as Turn wall-clock time.
// A rotated log can contain just one end of a request.
function recordProviderLatency(run, { event, payload, timestamp }) {
  if (event === "store.runtime_v2_context_prepared" && payload.reuseReasoningFallback === true) {
    run.reasoningFallbackReuses++;
    return;
  }
  const dispatch = event === "store.runtime_v2_provider_request_timing" && payload.stage === "dispatched";
  const truncated = event === "store.runtime_v2_provider_reasoning_truncated";
  if (!dispatch && !truncated && event !== "store.runtime_v2_provider_wire_shape" &&
      event !== "store.runtime_v2_provider_transport_failed") return;
  const key = asString(payload.commandKey);
  const at = timestamp && Number.isFinite(Number(timestamp)) ? Math.round(Number(timestamp) * 1000) : null;
  let timings = providerTimings.get(run);
  if (!timings) {
    timings = { current: new Map(), seen: new Set() };
    providerTimings.set(run, timings);
  }
  if (key && at != null) {
    const identity = JSON.stringify([event, key, at, payload.attempt, payload.dispatchCount]);
    if (timings.seen.has(identity)) return;
    timings.seen.add(identity);
  }
  if (dispatch) {
    run.providerDispatches++;
    const retry = payload.attempt === "reasoning_retry";
    if (retry) run.reasoningRetryDispatches++;
    if (key) timings.current.set(key, { at, retry });
    return;
  }
  const start = key && timings.current.get(key);
  if (key) timings.current.delete(key);
  const duration = start && start.at != null && at != null && at >= start.at ? at - start.at : null;
  if (start?.retry && duration != null) {
    run.timedReasoningRetries++;
    run.reasoningRetryMs += duration;
  }
  if (truncated && payload.clientStopReason === "reasoning_only_timeout") {
    run.reasoningOnlyTimeouts++;
    if (duration != null) {
      run.timedReasoningOnlyTimeouts++;
      run.reasoningOnlyTimeoutMs += duration;
    }
    if (!Number.isFinite(payload.inputTokens) || !Number.isFinite(payload.outputTokens)) {
      run.reasoningTimeoutsWithoutUsage++;
    }
  }
}

const committedWriteCommandKeys = new WeakMap();
const committedMutationFileSets = new WeakMap();
const stagedSubagentMutationKeys = new WeakMap();
const subagentCommittedWriteKeys = new WeakMap();
const subagentCommittedFileSets = new WeakMap();
const openedPlanDispatchCommands = new WeakMap();
const childProviderResultCounts = new WeakMap();
const completedValidationCommands = new WeakMap();
const completedIsolatedTests = new WeakMap();

function toTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function recordCommittedMutationTime(run, timestamp) {
  const atMs = toTimestampMs(timestamp);
  if (atMs === null) return;
  if (run.firstMutationTimestamp === null || atMs < run.firstMutationTimestamp) {
    run.firstMutationTimestamp = atMs;
  }
  const startedMs = toTimestampMs(run.startedAt);
  if (startedMs !== null && run.firstMutationTimestamp >= startedMs) {
    run.firstMutationElapsedMs = run.firstMutationTimestamp - startedMs;
  }
}

// Count actual process receipts, independently of tool requests, generic
// completion events and project validators. Older runs lack diagnostics.
function recordIsolatedTest(run, payload) {
  const key = asString(payload.commandKey);
  if (key) {
    const completed = completedIsolatedTests.get(run) || new Set();
    if (completed.has(key)) return;
    completed.add(key);
    completedIsolatedTests.set(run, completed);
  }
  const local = run.isolatedTests;
  local.attempts++;
  if (payload.reusedInputs === true) local.reusedInputs++;
  if (payload.cleanupVerified === true) local.cleanupVerified++;
  else local.cleanupUnconfirmed++;
  incrementCounter(local.outcomes, asString(payload.outcome) || "unknown");
  const kind = asString(payload.diagnosticKind);
  if (kind) incrementCounter(local.diagnostics, [kind, asString(payload.diagnosticOrigin),
    asString(payload.diagnosticCode)].filter(Boolean).join("."));
}

function debugArrayCount(value) {
  if (Array.isArray(value)) return value.length;
  return Number.isSafeInteger(value?.count) && value.count >= 0 ? value.count : undefined;
}

function recordContractCoverage(run, payload) {
  const revision = payload.executionContractRevision;
  if (!Number.isInteger(revision) || revision <= 0 || revision < (run.executionContractRevision ?? 0)) return;
  const sequence = payload.executionContractCoverageSequence;
  if (revision === run.executionContractRevision && run.executionContractCoverageSequence != null &&
      (!Number.isInteger(sequence) || sequence < run.executionContractCoverageSequence)) return;
  if (revision !== run.executionContractRevision) {
    run.executionContractRevision = revision;
    run.executionContractCoverageSequence = null;
    run.executionContractCommittedTargetCount = null;
    run.executionContractPendingTargetCount = null;
    run.requiredValidationCount = null;
    run.passedRequiredValidationCount = null;
  }
  if (Number.isInteger(sequence)) {
    run.executionContractCoverageSequence = sequence;
    run.executionContractMutationBoundary = payload.executionContractMutationBoundary ?? null;
  }
  for (const [field, value] of [
    ["executionContractCommittedTargetCount", payload.executionContractCommittedTargetCount ?? debugArrayCount(payload.executionContractCommittedTargets)],
    ["executionContractPendingTargetCount", payload.executionContractPendingTargetCount ?? debugArrayCount(payload.executionContractPendingTargets)],
    ["requiredValidationCount", payload.requiredValidationCount],
    ["passedRequiredValidationCount", payload.passedRequiredValidationCount],
  ]) {
    if (Number.isSafeInteger(value) && value >= 0) run[field] = value;
  }
}

function validationRatio(passed, required) {
  return `${passed ?? "?"}/${required ?? "?"}`;
}

function normalizeCommittedTarget(value) {
  const raw = asString(value);
  if (!raw) return null;
  return raw.replace(/\\/g, "/").replace(/^\.\//, "");
}
function applyEventToRun(run, event) {
  const { payload } = event;
  run.endedAt = event.timestamp;
  run.eventCount += 1;
  recordProviderLatency(run, event);
  run.maxIteration = Math.max(run.maxIteration, asNonNegativeInteger(payload.iteration));

  if (event.event === "agent.tool_calls_detected") {
    const names = extractToolNames(payload);
    const reportedCount = asNonNegativeInteger(payload.count);
    run.totalToolCalls += Math.max(reportedCount, names.length);
    run.unclassifiedToolCalls += Math.max(0, reportedCount - names.length);

    for (const name of names) {
      recordToolName(run, name, asNonNegativeInteger(payload.iteration));
    }
  }

  if (event.event === "store.runtime_v2_provider_request_opened" ||
      event.event === "store.runtime_v2_plan_provider_request_opened") {
    // A logical command can open several transports. Physical dispatches
    // remain visible in contextAudit. Older logs have no command identity.
    const commandKey = asString(payload.commandKey);
    if (event.event === "store.runtime_v2_plan_provider_request_opened") {
      const planOpened = openedPlanDispatchCommands.get(run) || new Set();
      planOpened.add(commandKey || `${event.timestamp || ""}:${run.eventCount}`);
      openedPlanDispatchCommands.set(run, planOpened);
    }
    if (commandKey) {
      const opened = openedProviderCommands.get(run) || new Set();
      if (opened.has(commandKey)) return;
      opened.add(commandKey);
      openedProviderCommands.set(run, opened);
    }
    run.providerRequests += 1;
    if (
      run.lastFailedSubagentJoinAt !== null &&
      Number(event.timestamp) > run.lastFailedSubagentJoinAt
    ) {
      run.providerRequestsAfterFailedSubagentJoin += 1;
    }
    run.maxIteration = Math.max(run.maxIteration, run.providerRequests);
  }
  if (event.event === "store.runtime_v2_subagent_provider_result") {
    childProviderResultCounts.set(run, (childProviderResultCounts.get(run) || 0) + 1);
  }
  if (event.event === "store.runtime_v2_provider_protocol_failed") {
    run.providerProtocolFailures += 1;
    if (
      payload.repetitionAborted === true ||
      /STREAM_VISIBLE_TEXT_REPETITION/.test(String(payload.error || ""))
    ) {
      run.repetitionAborts += 1;
    }
    if (payload.protocolCode === "tool_arguments_rejected") {
      run.invalidValidationAttempts += 1;
    }
    if (
      payload.transportFallbackAllowed === true &&
      payload.protocolCode !== "required_tool_missing"
    ) {
      run.semanticProtocolFallbacks += 1;
    }
  }
  if (event.event === "store.runtime_v2_source_receipt_replayed") {
    run.replayedReadFileCalls += 1;
  }
  if (event.event === "store.runtime_v2_provider_transport_failed") {
    run.providerTransportFailures += 1;
    if (
      payload.timedOut === true ||
      /timeout/i.test(String(payload.error || ""))
    ) {
      run.providerRequestTimeouts += 1;
    }
  }
  if (event.event === "store.runtime_v2_tool_deadline_exceeded") {
    run.toolDeadlineExceeded += 1;
  }
  if (event.event === "store.runtime_v2_lifecycle_deadline_reached") {
    run.lifecycleDeadlineClosures += 1;
  }
  if (event.event === "store.runtime_v2_provider_recovery_stall_reached") {
    run.providerRecoveryStallClosures += 1;
    run.maxProviderRecoveryOccurrence = Math.max(
      run.maxProviderRecoveryOccurrence,
      asNonNegativeInteger(payload.occurrence),
    );
  }
  if (event.event === "store.runtime_v2_provider_action_rejected") {
    run.providerActionRejections += 1;
  }
  if (["store.runtime_v2_ledger_committed", "store.runtime_v2_context_prepared", "store.runtime_v2_tool_execution_completed",
    "store.runtime_v2_projection_published"].includes(event.event)) {
    recordContractCoverage(run, payload);
  }
  if (event.event === "store.runtime_v2_provider_result") {
    // Historical responseChars includes protocol output. Only a newer explicit
    // commentary route (or checkpoint replay) establishes public prose.
    const feedback = run.feedback ??= { results: 0, answers: 0, commentary: 0, withheld: 0,
      filtered: 0, toolOnly: 0, unclassifiedText: 0 };
    feedback.results++;
    if (payload.visibleChars > 0) feedback.answers++;
    else if (payload.feedbackRoute === "tool_commentary") feedback.commentary++;
    else if (payload.withheldReason) feedback.withheld++;
    else if (payload.feedbackRoute === "filtered") feedback.filtered++;
    else if (payload.responseChars > 0) feedback.unclassifiedText++;
    else if (payload.responseChars === 0 && extractToolNames(payload).length > 0) feedback.toolOnly++;
  }
  if (event.event === "store.runtime_v2_context_prepared" || event.event === "store.runtime_v2_plan_provider_request_opened") {
    const disposition = asString(payload.stickyCompactionStatus);
    if (disposition === "compacted_budget") {
      run.contextPacks++;
      run.budgetCompactions++;
    } else if (disposition?.startsWith("compacted_invalidated:")) {
      run.contextPacks++;
      run.invalidatedCompactions++;
      run.forcedContextPacks++;
      incrementCounter(run.forcedContextReasons, disposition.slice("compacted_invalidated:".length));
    } else if (disposition === "compacted_recovery") {
      run.contextPacks++;
      run.forcedContextPacks++;
      incrementCounter(run.forcedContextReasons, "plan_recovery");
    } else if (disposition === "reused") run.stickyReuses++;
    else if (disposition === "under_budget") run.underBudget++;
  }
  if (event.event === "store.runtime_v2_context_prepared") {
    if (Number.isFinite(payload.progress?.sinceEvidenceMs)) {
      run.maxSinceEvidenceMs = Math.max(run.maxSinceEvidenceMs ?? 0, asNonNegativeInteger(payload.progress.sinceEvidenceMs));
    }
    if (payload.sourceOnlyFrontier === true) {
      run.sourceOnlyFrontierContexts += 1;
    }
    const providerActionWindow = asString(payload.providerActionWindow);
    if (providerActionWindow) {
      run.providerActionWindows += 1;
      if (providerActionWindow === "corrective_mutation") {
        run.correctiveMutationActionWindows += 1;
      }
      if (providerActionWindow === "closed_recovery") {
        run.closedRecoveryActionWindows += 1;
      }
    }
    run.maxAvailableContextEntries = Math.max(
      run.maxAvailableContextEntries,
      asNonNegativeInteger(payload.availableContextEntries ?? payload.canonicalConversationMessages),
    );
    run.maxDroppedContextEntries = Math.max(
      run.maxDroppedContextEntries,
      asNonNegativeInteger(payload.droppedEvidenceEntries ?? payload.removedDecisionMessages),
    );
    run.maxStrategyPivotRevision = Math.max(
      run.maxStrategyPivotRevision,
      asNonNegativeInteger(payload.strategyPivotRevision),
    );
    run.maxProviderRecoveryOccurrence = Math.max(
      run.maxProviderRecoveryOccurrence,
      asNonNegativeInteger(payload.recoveryOccurrence),
    );
    const available = payload.contextSources &&
      typeof payload.contextSources === "object"
      ? payload.contextSources
      : {};
    const hasRetainedSources = payload.retainedContextSources &&
      typeof payload.retainedContextSources === "object";
    if (hasRetainedSources) {
      const retained = payload.retainedContextSources;
      for (const source of ["workspace", "subagent", "plan"]) {
        if (
          asNonNegativeInteger(available[source]) > 0 &&
          asNonNegativeInteger(retained[source]) === 0
        ) {
          run.contextAnchorLosses += 1;
        }
      }
    }
    const mode = asString(payload.mode);
    const executePolicy = asString(payload.executePolicy);
    if (executePolicy) incrementCounter(run.executePolicies, executePolicy);
    if (mode === "observe" && payload.mutationToolAvailable === true) {
      run.investigationMutationSurfaceViolations += 1;
    }
    if (
      executePolicy === "source_gap_allowed" &&
      payload.mutationToolAvailable === true
    ) {
      run.sourceGapMutationSurfaceViolations += 1;
    }
    const leaseAuthority = asString(payload.mutationLeaseAuthority);
    if (leaseAuthority) {
      incrementCounter(run.mutationLeaseAuthorities, leaseAuthority);
    }
    if (
      executePolicy === "mutation_required" &&
      payload.mutationToolAvailable === true &&
      !leaseAuthority &&
      run.workflowMode !== "plan"
    ) {
      run.mutationRequestsWithoutLease += 1;
    }
    if (asString(payload.excludedMutationTool)) {
      run.mutationEditorFallbacks += 1;
    }
  }

  if (event.event === "store.runtime_v2_tool_execution_started") {
    const name = asString(payload.toolName);
    run.totalToolCalls += 1;
    recordToolName(
      run,
      name,
      run.providerRequests || run.totalToolCalls,
      asString(payload.commandKind) || "execute_tool",
    );
  }
  if (event.event === "store.runtime_v2_isolated_test_finished") recordIsolatedTest(run, payload);
  if (event.event === "store.runtime_v2_unity_compilation_completed" && (payload.checkKind ?? "csharp") === "csharp") {
    run.unityCompilationStatus = asString(payload.status);
    run.unityCompilationExecuted ||= payload.status === "passed" || payload.status === "failed";
  }
  if (event.event === "store.runtime_v2_tool_execution_completed") {
    if (payload.toolName === "unity_compile_project" && payload.unityCompileStatus) {
      run.unityCompilationStatus = asString(payload.unityCompileStatus);
      run.unityCompilationExecuted ||= ["passed", "failed"].includes(payload.unityCompileStatus);
    }
    if (payload.mutationCommitted === true) {
      const writeKeys = committedWriteCommandKeys.get(run) || new Set();
      const writeKey = asString(payload.commandKey) ||
        `${event.timestamp || ""}:${asString(payload.toolName) || ""}:${asString(payload.target) || ""}:${run.eventCount}`;
      if (!writeKeys.has(writeKey)) {
        writeKeys.add(writeKey);
        committedWriteCommandKeys.set(run, writeKeys);
        run.directCommittedMutations += 1;
      }
      const fileSet = committedMutationFileSets.get(run) || new Set();
      const evVersions = Array.isArray(payload.evidenceVersions) ? payload.evidenceVersions : [];
      let addedFromEvidence = false;
      for (const entry of evVersions) {
        if (entry?.kind === "mutation") {
          const normalized = normalizeCommittedTarget(entry.target);
          if (normalized) {
            fileSet.add(normalized);
            addedFromEvidence = true;
          }
        }
      }
      if (!addedFromEvidence) {
        const fallbackTarget = normalizeCommittedTarget(payload.target);
        if (fallbackTarget) fileSet.add(fallbackTarget);
      }
      committedMutationFileSets.set(run, fileSet);
      run.committedMutations = Math.max(run.committedMutations, writeKeys.size);
      run.committedMutationFiles = [...fileSet];
      run.committedMutationFileCount = fileSet.size;
      recordCommittedMutationTime(run, event.timestamp);
    }
  }
  if (event.event === "store.runtime_v2_subagent_mutation_staged") {
    const stagedKeys = stagedSubagentMutationKeys.get(run) || new Set();
    const stagedKey = asString(payload.evidenceId) ||
      JSON.stringify([asString(payload.jobId), asString(payload.toolName), payload.targets ?? null, event.timestamp]);
    if (!stagedKeys.has(stagedKey)) {
      stagedKeys.add(stagedKey);
      stagedSubagentMutationKeys.set(run, stagedKeys);
      run.stagedSubagentMutations += 1;
    }
  }
  if (event.event === "store.runtime_v2_subagent_mutation_committed") {
    const evidenceIds = Array.isArray(payload.evidenceIds)
      ? payload.evidenceIds.map((id) => asString(id)).filter(Boolean)
      : [];
    const targets = Array.isArray(payload.targets) ? payload.targets : [];
    const commitKey = JSON.stringify([
      asString(payload.jobId),
      asString(payload.childRunId),
      evidenceIds.length > 0 ? evidenceIds : null,
      targets,
    ]);
    const subagentKeys = subagentCommittedWriteKeys.get(run) || new Set();
    const writeKeys = committedWriteCommandKeys.get(run) || new Set();
    if (!subagentKeys.has(commitKey)) {
      subagentKeys.add(commitKey);
      subagentCommittedWriteKeys.set(run, subagentKeys);
      run.subagentCommittedMutations += 1;
      writeKeys.add(`subagent:${commitKey}`);
      committedWriteCommandKeys.set(run, writeKeys);
    }
    const fileSet = committedMutationFileSets.get(run) || new Set();
    const subagentFileSet = subagentCommittedFileSets.get(run) || new Set();
    for (const target of targets) {
      const normalized = normalizeCommittedTarget(target);
      if (normalized) {
        fileSet.add(normalized);
        subagentFileSet.add(normalized);
      }
    }
    committedMutationFileSets.set(run, fileSet);
    subagentCommittedFileSets.set(run, subagentFileSet);
    run.committedMutations = Math.max(run.committedMutations, writeKeys.size);
    run.committedMutationFiles = [...fileSet];
    run.committedMutationFileCount = fileSet.size;
    run.subagentCommittedMutationFiles = [...subagentFileSet];
    recordCommittedMutationTime(run, event.timestamp);
    if (run.firstMutationIteration === null && run.providerRequests > 0) {
      run.firstMutationIteration = run.providerRequests;
    }
  }
  if (
    event.event === "store.runtime_v2_tool_execution_completed" &&
    payload.commandKind === "execute_validation"
  ) {
    const key = asString(payload.commandKey);
    const completed = completedValidationCommands.get(run) || new Set();
    if (!key || !completed.has(key)) {
      if (payload.validationPassed === true) run.validationPasses += 1;
      else if (payload.validationPassed === false) run.validationFailures += 1;
      if (key) {
        completed.add(key);
        completedValidationCommands.set(run, completed);
      }
    }
  }
  if (
    event.event === "store.runtime_v2_tool_execution_blocked" &&
    payload.reason === "finite_validation_contract_required"
  ) {
    run.invalidValidationAttempts += 1;
  }
  if (
    event.event === "store.runtime_v2_tool_execution_blocked" &&
    (
      payload.reason === "corrective_mutation_target_mismatch" ||
      payload.reason === "mutation_target_lease_mismatch" ||
      payload.reason === "mutation_source_lease_missing"
    )
  ) {
    run.correctiveTargetRejections += 1;
  }
  if (
    event.event === "store.runtime_v2_tool_execution_blocked" &&
    payload.reason === "mutation_source_text_mismatch"
  ) {
    run.mutationSourceTextMismatches += 1;
  }
  if (event.event === "store.runtime_v2_validation_fallback_selected") {
    run.validationFallbacks += 1;
  }
  if (event.event === "store.runtime_v2_failure_read_window_selected") {
    run.failureReadWindows += 1;
    if (
      payload.failureLabel === "apply_patch" ||
      payload.failureLabel === "replace_in_file"
    ) {
      run.sourceMismatchRefreshes += 1;
    }
  }
  if (event.event === "store.runtime_v2_source_refresh_fallback_selected") {
    run.runtimeOwnedSourceRefreshes += 1;
  }
  if (event.event === "store.runtime_v2_provider_tool_batch_normalized") {
    run.normalizedToolBatches += 1;
    run.discardedToolCalls += Array.isArray(payload.discardedToolNames)
      ? payload.discardedToolNames.length
      : Math.max(0, asNonNegativeInteger(payload.originalToolCount) - 1);
    if (
      !Array.isArray(payload.acceptedToolNames) &&
      Array.isArray(payload.discardedToolNames) &&
      payload.discardedToolNames.length > 0 &&
      payload.discardedToolNames.every((name) =>
        SAFE_WORKSPACE_READ_TOOL_NAMES.has(name)
      )
    ) {
      run.discardedSafeReadBatches += 1;
    }
  }
  if (event.event === "store.runtime_v2_mutation_preflight_rejected") {
    run.mutationPreflightRejections += 1;
    if (payload.reason === "oversized_change") {
      run.oversizedMutationRejections += 1;
    }
    if (payload.reason === "outside_workspace") {
      run.outsideWorkspaceMutationRejections += 1;
    }
  }

  if (event.event === "store.runtime_v2_subagent_request_opened") {
    run.subagentRequests += 1;
  }
  if (event.event === "store.runtime_v2_subagent_context_handoff") {
    run.subagentContextHandoffs += 1;
  }
  if (event.event === "store.runtime_v2_subagent_auto_join") {
    run.subagentAutoJoins += 1;
  }
  if (
    event.event === "store.runtime_v2_subagent_closed_observation_loop"
  ) {
    run.subagentClosedObservationLoops += 1;
  }
  if (event.event === "store.runtime_v2_subagent_joined") {
    run.subagentsJoined += 1;
    if (payload.status === "degraded") run.degradedSubagents += 1;
    if (
      payload.status === "completed" &&
      payload.structuredReport !== true
    ) {
      run.completedSubagentsWithoutReport += 1;
    }
    if (
      payload.status === "failed" &&
      (
        !Array.isArray(payload.evidenceTargets) ||
        payload.evidenceTargets.length === 0
      )
    ) {
      run.failedSubagentsWithoutEvidence += 1;
      run.lastFailedSubagentJoinAt = Number(event.timestamp);
    }
  }
  if (
    event.event === "store.runtime_v2_ledger_committed" &&
    payload.eventType === "recovery.exhausted"
  ) {
    run.recoveryExhaustions += 1;
    if (
      payload.recoveryScope === "action" ||
      payload.recoveryScope === "diagnostic"
    ) {
      run.actionRecoveryExhaustions += 1;
    }
  }
  if (
    event.event === "store.runtime_v2_ledger_committed" &&
    payload.eventType === "soft_signal.observed"
  ) {
    run.softSignals += 1;
    if (payload.signal === "protocol_drift") {
      run.protocolDriftSignals += 1;
    }
    if (payload.signal === "repeated_action") {
      run.repeatedActionSignals += 1;
    }
  }
  if (event.event === "store.runtime_v2_phase_transition") {
    incrementCounter(
      run.phaseTransitions,
      `${asString(payload.from) || "unknown"}->${asString(payload.to) || "unknown"}`,
    );
  }
  if (event.event === "store.runtime_v2_projection_published") {
    const finalId = payload.finalProjectionId || payload.projectionId;
    if (payload.audience === "final" && finalId) {
      const ids = publishedFinalProjectionIds.get(run) || new Set();
      if (ids.has(finalId)) return;
      ids.add(finalId);
      publishedFinalProjectionIds.set(run, ids);
    }
    if (payload.audience === "final" && payload.resultKind) {
      run.terminalResultKind = asString(payload.resultKind);
      run.terminalReason = asString(payload.reason);
    }
    if (payload.audience === "final" && payload.storeDisposition === "projected") {
      run.finalProjectionCount += 1;
    }
    incrementCounter(
      run.projections,
      `${asString(payload.audience) || "unknown"}:${asString(payload.storeDisposition) || "unknown"}`,
    );
  }
  if (["store.runtime_v2_execute_terminal", "store.runtime_v2_chat_terminal", "store.runtime_v2_workspace_read_terminal"].includes(event.event)) {
    run.terminalResultKind = asString(payload.resultKind);
    run.terminalReason = asString(payload.reason);
    run.committedMutations = Math.max(run.committedMutations, asNonNegativeInteger(payload.mutations));
    run.staticOnlyBehavioralCriterionIds =
      Array.isArray(payload.staticOnlyBehavioralCriterionIds)
        ? payload.staticOnlyBehavioralCriterionIds
            .filter((id) => typeof id === "string" && id.trim())
        : [];
    incrementCounter(
      run.stopReasons,
      `runtime_v2:${run.terminalResultKind || "unknown"}`,
    );
    if (
      asNonNegativeInteger(payload.mutations) === 0 &&
      run.terminalResultKind !== "success"
    ) {
      run.noActionStops += 1;
    }
  }

  if (event.event === "agent.provider_compatibility_retry") {
    run.providerCompatibilityRetries += 1;
  }

  if (event.event === "agent.context_pack_built") {
    run.contextPacks += 1;
    run.actualDroppedMessages += asNonNegativeInteger(payload.droppedMessageCount);
    const forceReason = asString(payload.forceReason);
    if (payload.forceManaged === true || forceReason) {
      run.forcedContextPacks += 1;
      incrementCounter(run.forcedContextReasons, forceReason || "unspecified");
    }
  }

  if (event.event === "agent.execute_recovery_context_compacted") {
    run.contextPacks += 1;
    run.forcedContextPacks += 1;
    run.actualDroppedMessages += asNonNegativeInteger(payload.droppedMessageCount);
    incrementCounter(
      run.forcedContextReasons,
      asString(payload.forceReason) || "execute_recovery",
    );
  }

  if (event.event === "agent.loop_stop") {
    incrementCounter(run.stopReasons, asString(payload.reason) || "unspecified");
  }
  if (isNoActionStop(event)) run.noActionStops += 1;
}

function finalizeRunWarnings(run) {
  const warnings = [];
  if (run.completedSubagentsWithoutReport > 0) {
    warnings.push("completed_subagent_without_structured_report");
  }
  if (run.subagentRequests > run.subagentContextHandoffs) {
    warnings.push("subagent_started_without_parent_context_handoff");
  }
  if (
    run.subagentProviderActions > 0 &&
    run.failedSubagentsWithoutEvidence > 0
  ) {
    warnings.push("failed_subagent_discarded_tool_evidence");
  }
  if (
    run.terminalResultKind &&
    run.failedSubagentsWithoutEvidence > 0 &&
    run.providerRequestsAfterFailedSubagentJoin === 0
  ) {
    warnings.push("parent_did_not_resume_after_subagent_failure");
  }
  if (
    run.terminalResultKind &&
    run.recoveryExhaustions > 0 &&
    (
      run.providerProtocolFailures > 0 ||
      run.protocolDriftSignals > 0
    )
  ) {
    warnings.push("protocol_drift_caused_action_terminal");
  }
  if (run.staticOnlyBehavioralCriterionIds.length > 0) {
    warnings.push("static_validation_claims_behavior_coverage");
  }
  if (
    run.terminalReason === "provider_transport_exhausted" &&
    run.providerTransportFailures === 0 &&
    run.providerProtocolFailures === 0
  ) {
    warnings.push("non_provider_failure_marked_transport_exhaustion");
  }
  if (run.discardedSafeReadBatches > 0) {
    warnings.push("safe_read_batch_discarded");
  }
  if (run.semanticProtocolFallbacks > 0) {
    warnings.push("semantic_protocol_used_transport_fallback");
  }
  if (
    run.providerProtocolFailures + run.providerActionRejections >= 3 &&
    run.providerRequests >= 3 &&
    run.maxStrategyPivotRevision === 0 &&
    run.maxProviderRecoveryOccurrence === 0
  ) {
    warnings.push("provider_livelock_without_strategy_pivot");
  }
  if (
    run.providerActionRejections >= 3 &&
    run.committedMutations === 0
  ) {
    warnings.push("provider_repeated_actions_without_effect");
  }
  if (
    run.terminalResultKind &&
    run.terminalResultKind !== "success" &&
    run.terminalResultKind !== "canceled" &&
    run.totalToolCalls > 0 &&
    run.committedMutations === 0 &&
    run.sourceOnlyFrontierContexts >= 2 &&
    run.providerRequests >= 2
  ) {
    warnings.push("source_only_frontier_ended_without_effect");
  }
  // Legacy logs may report attempts but omit both slot identity and the
  // number of required checks. Only zero observed passes is unambiguous.
  if (run.executionContractRevision && run.passedRequiredValidationCount === null && !run.validationPasses) {
    run.passedRequiredValidationCount = 0;
  }
  run.validationPassRatio = validationRatio(run.passedRequiredValidationCount, run.requiredValidationCount);
  run.warnings = warnings;
}

function buildAggregate(runs) {
  const aggregate = {
    runCount: runs.length,
    maxIteration: 0,
    totalObservedIterations: 0,
    totalToolCalls: 0,
    unclassifiedToolCalls: 0,
    readFileCalls: 0,
    mutationToolCalls: 0,
    committedMutations: 0,
    directCommittedMutations: 0,
    stagedSubagentMutations: 0,
    subagentCommittedMutations: 0,
    committedMutationFiles: [],
    committedMutationFileCount: 0,
    replayedReadFileCalls: 0,
    repetitionAborts: 0,
    executionContractRevision: null,
    executionContractCommittedTargetCount: 0,
    executionContractPendingTargetCount: 0,
    requiredValidationCount: 0,
    passedRequiredValidationCount: 0,
    validationPassRatio: "0/0",
    unityCompilationExecuted: false,
    unityCompilationStatus: "not_executed",
    finalProjectionCount: 0,
    validationToolCalls: 0,
    isolatedTests: localTestMetrics(),
    firstMutationIteration: null,
    runsWithMutation: 0,
    noActionStops: 0,
    providerCompatibilityRetries: 0,
    contextPacks: 0,
    budgetCompactions: 0,
    invalidatedCompactions: 0,
    stickyReuses: 0,
    underBudget: 0,
    forcedContextPacks: 0,
    actualDroppedMessages: 0,
    providerRequests: 0,
    ...emptyProviderLatency(),
    providerProtocolFailures: 0,
    providerTransportFailures: 0,
    providerRequestTimeouts: 0,
    toolDeadlineExceeded: 0,
    lifecycleDeadlineClosures: 0,
    providerRecoveryStallClosures: 0,
    providerActionRejections: 0,
    maxProviderRecoveryOccurrence: 0,
    sourceOnlyFrontierContexts: 0,
    providerActionWindows: 0,
    correctiveMutationActionWindows: 0,
    closedRecoveryActionWindows: 0,
    subagentRequests: 0,
    subagentContextHandoffs: 0,
    subagentAutoJoins: 0,
    subagentClosedObservationLoops: 0,
    subagentsJoined: 0,
    degradedSubagents: 0,
    subagentOutputTruncations: 0,
    subagentReasoningOnlyTruncations: 0,
    subagentReasoningRetries: 0,
    completedSubagentsWithoutReport: 0,
    subagentProviderActions: 0,
    failedSubagentsWithoutEvidence: 0,
    providerRequestsAfterFailedSubagentJoin: 0,
    recoveryExhaustions: 0,
    actionRecoveryExhaustions: 0,
    softSignals: 0,
    protocolDriftSignals: 0,
    repeatedActionSignals: 0,
    validationPasses: 0,
    validationFailures: 0,
    invalidValidationAttempts: 0,
    validationFallbacks: 0,
    failureReadWindows: 0,
    sourceMismatchRefreshes: 0,
    runtimeOwnedSourceRefreshes: 0,
    normalizedToolBatches: 0,
    discardedToolCalls: 0,
    mutationPreflightRejections: 0,
    oversizedMutationRejections: 0,
    outsideWorkspaceMutationRejections: 0,
    correctiveTargetRejections: 0,
    mutationSourceTextMismatches: 0,
    investigationMutationSurfaceViolations: 0,
    sourceGapMutationSurfaceViolations: 0,
    mutationRequestsWithoutLease: 0,
    mutationEditorFallbacks: 0,
    maxAvailableContextEntries: 0,
    maxDroppedContextEntries: 0,
    maxStrategyPivotRevision: 0,
    contextAnchorLosses: 0,
    discardedSafeReadBatches: 0,
    semanticProtocolFallbacks: 0,
    workflowModes: {},
    runtimeIntents: {},
    runtimeVersions: {},
    toolCallsByName: {},
    stopReasons: {},
    forcedContextReasons: {},
    executePolicies: {},
    mutationLeaseAuthorities: {},
    phaseTransitions: {},
    projections: {},
    warningCounts: {},
    totalWarnings: 0,
  };

  for (const run of runs) {
    for (const [field, value] of Object.entries(run.isolatedTests)) {
      if (typeof value === "number") aggregate.isolatedTests[field] += value;
      else for (const [key, count] of Object.entries(value)) incrementCounter(aggregate.isolatedTests[field], key, count);
    }
    aggregate.maxIteration = Math.max(aggregate.maxIteration, run.maxIteration);
    aggregate.totalObservedIterations += run.maxIteration;
    for (const field of [
      "totalToolCalls",
      "unclassifiedToolCalls",
      "readFileCalls",
      "mutationToolCalls",
      "committedMutations",
      "directCommittedMutations",
      "stagedSubagentMutations",
      "subagentCommittedMutations",
      "committedMutationFileCount",
      "replayedReadFileCalls",
      "repetitionAborts",
      "finalProjectionCount",
      "validationToolCalls",
      "noActionStops",
      "providerCompatibilityRetries",
      "contextPacks",
      "budgetCompactions", "invalidatedCompactions", "stickyReuses", "underBudget",
      "forcedContextPacks",
      "actualDroppedMessages",
      "providerRequests",
      ...providerLatencyMetrics,
      "providerProtocolFailures",
      "providerTransportFailures",
      "providerRequestTimeouts",
      "toolDeadlineExceeded",
      "lifecycleDeadlineClosures",
      "providerRecoveryStallClosures",
      "providerActionRejections",
      "sourceOnlyFrontierContexts",
      "providerActionWindows",
      "correctiveMutationActionWindows",
      "closedRecoveryActionWindows",
      "subagentRequests",
      "subagentContextHandoffs",
      "subagentAutoJoins",
      "subagentClosedObservationLoops",
      "subagentsJoined",
      "degradedSubagents",
      "subagentOutputTruncations",
      "subagentReasoningOnlyTruncations",
      "subagentReasoningRetries",
      "completedSubagentsWithoutReport",
      "subagentProviderActions",
      "failedSubagentsWithoutEvidence",
      "providerRequestsAfterFailedSubagentJoin",
      "recoveryExhaustions",
      "actionRecoveryExhaustions",
      "softSignals",
      "protocolDriftSignals",
      "repeatedActionSignals",
      "validationPasses",
      "validationFailures",
      "invalidValidationAttempts",
      "validationFallbacks",
      "failureReadWindows",
      "sourceMismatchRefreshes",
      "runtimeOwnedSourceRefreshes",
      "normalizedToolBatches",
      "discardedToolCalls",
      "mutationPreflightRejections",
      "oversizedMutationRejections",
      "outsideWorkspaceMutationRejections",
      "correctiveTargetRejections",
      "mutationSourceTextMismatches",
      "investigationMutationSurfaceViolations",
      "sourceGapMutationSurfaceViolations",
      "mutationRequestsWithoutLease",
      "mutationEditorFallbacks",
      "contextAnchorLosses",
      "discardedSafeReadBatches",
      "semanticProtocolFallbacks",
    ]) {
      aggregate[field] += run[field];
    }
    for (const warning of run.warnings) {
      aggregate.totalWarnings += 1;
      incrementCounter(aggregate.warningCounts, warning);
    }
    aggregate.maxAvailableContextEntries = Math.max(
      aggregate.maxAvailableContextEntries,
      run.maxAvailableContextEntries,
    );
    aggregate.maxDroppedContextEntries = Math.max(
      aggregate.maxDroppedContextEntries,
      run.maxDroppedContextEntries,
    );
    aggregate.maxStrategyPivotRevision = Math.max(
      aggregate.maxStrategyPivotRevision,
      run.maxStrategyPivotRevision,
    );
    aggregate.maxProviderRecoveryOccurrence = Math.max(
      aggregate.maxProviderRecoveryOccurrence,
      run.maxProviderRecoveryOccurrence,
    );
    if (run.firstMutationIteration !== null) {
      aggregate.runsWithMutation += 1;
      aggregate.firstMutationIteration = aggregate.firstMutationIteration === null
        ? run.firstMutationIteration
        : Math.min(aggregate.firstMutationIteration, run.firstMutationIteration);
    }
    incrementCounter(aggregate.workflowModes, run.workflowMode || "unknown");
    incrementCounter(aggregate.runtimeIntents, run.runtimeIntent || "unknown");
    incrementCounter(aggregate.runtimeVersions, run.runtimeVersion || "unknown");
    for (const field of [
      "toolCallsByName",
      "stopReasons",
      "forcedContextReasons",
      "executePolicies",
      "mutationLeaseAuthorities",
      "phaseTransitions",
      "projections",
    ]) {
      for (const [key, count] of Object.entries(run[field])) {
        incrementCounter(aggregate[field], key, count);
      }
    }
  }

  for (const field of ["requiredValidationCount", "passedRequiredValidationCount", "executionContractCommittedTargetCount", "executionContractPendingTargetCount"]) {
    aggregate[field] = runs.some(run => run[field] === null) ? null : runs.reduce((sum, run) => sum + run[field], 0);
  }
  // File and revision identities are scoped to their run. Keep per-run file
  // lists in dispatch order rather than merging unrelated workspaces by path.
  aggregate.committedMutationFiles = runs.flatMap(run => run.committedMutationFiles);
  aggregate.executionContractRevision = runs.length === 1 ? runs[0].executionContractRevision : null;
  aggregate.unityCompilationExecuted = runs.some(run => run.unityCompilationExecuted);
  const compilerStatuses = new Set(runs.map(run => run.unityCompilationStatus));
  aggregate.unityCompilationStatus = compilerStatuses.size > 1 ? "mixed" : runs[0]?.unityCompilationStatus ?? "not_executed";
  aggregate.validationPassRatio = validationRatio(aggregate.passedRequiredValidationCount, aggregate.requiredValidationCount);
  return aggregate;
}

function sumNullableMetric(values) {
  const finiteValues = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  return finiteValues.length > 0 ? finiteValues.reduce((sum, value) => sum + value, 0) : null;
}

function rootTaskRunIdFor(run) {
  if (run.runId && run.runId.includes(":child:")) {
    return run.runId.slice(0, run.runId.indexOf(":child:"));
  }
  if (run.contextAudit?.parentRunId) {
    return run.contextAudit.parentRunId;
  }
  return run.runId || `turn:${run.turnId || run.runIndex}`;
}

const USER_RUN_RESUMED_PATTERN = /^store\.runtime_v2_(?:chat|workspace_read|execute|plan)_resumed$/;
const QUESTION_BLOCKER_REASONS = new Set([
  "intent_clarification",
  "user_questionnaire",
  "clarification",
  "questionnaire",
  "plan_question",
  "plan_questionnaire",
  "execution_clarification",
]);

function interventionBlockerRecord(payload) {
  return payload?.blocker && typeof payload.blocker === "object" && !Array.isArray(payload.blocker)
    ? payload.blocker
    : payload;
}

function interventionBlockerReason(payload) {
  const blocker = interventionBlockerRecord(payload);
  return asString(
    payload?.pauseReasonCode ??
    blocker?.reasonCode ??
    payload?.blockerReasonCode ??
    payload?.reasonCode ??
    payload?.pauseKind ??
    payload?.blockerKind ??
    blocker?.kind ??
    payload?.kind ??
    (typeof payload?.blocker === "string" ? payload.blocker : null),
  );
}

function isQuestionBlockerPayload(payload) {
  const blocker = interventionBlockerRecord(payload);
  const reason = interventionBlockerReason(payload);
  return Boolean(
    payload?.pauseKind === "question" ||
    payload?.pauseKind === "clarification" ||
    blocker?.questionnaire ||
    blocker?.clarification ||
    payload?.questionnaire ||
    payload?.clarification ||
    (reason && QUESTION_BLOCKER_REASONS.has(reason)),
  );
}

function isApprovalBlockerPayload(payload) {
  if (isQuestionBlockerPayload(payload)) return false;
  const blocker = interventionBlockerRecord(payload);
  const reason = interventionBlockerReason(payload);
  return Boolean(
    payload?.pauseKind === "approval" ||
    blocker?.approval ||
    payload?.approval === true ||
    (reason && /(?:approval|permission)/i.test(reason)),
  );
}

function classifyInterventionEvent(entry, index) {
  const name = entry?.event;
  const p = entry?.payload;
  if (!name || !p || typeof p !== "object" || Array.isArray(p) || !name.startsWith("store.runtime_v2_")) {
    return null;
  }
  const blocker = interventionBlockerRecord(p);
  const requestId =
    asString(p.requestId) ||
    asString(p.pauseRequestId) ||
    asString(p.resumeRequestId) ||
    asString(blocker?.requestId);
  const commandKey = asString(p.commandKey) || asString(p.commandIdempotencyKey);
  const planId = asString(p.planId) || asString(p.workPlanId);
  const seqKey = Number.isSafeInteger(p.sequence) ? `seq:${p.sequence}` : null;
  const ts = asString(entry.timestamp);
  const fallbackKey = ts ? `${ts}:${name}:${JSON.stringify(p)}` : `idx:${index}`;

  if (
    (name !== "store.runtime_v2_subagent_request_resumed" && USER_RUN_RESUMED_PATTERN.test(name)) ||
    (name === "store.runtime_v2_ledger_committed" && p.eventType === "run.resumed")
  ) {
    return { category: "resumes", requestId, secondaryKey: commandKey ? `cmd:${commandKey}` : seqKey, fallbackKey };
  }
  if (name === "store.runtime_v2_plan_approval_committed") {
    const secondary = planId ? `plan:${planId}` : (commandKey ? `cmd:${commandKey}` : null);
    return { category: "planApprovals", requestId, secondaryKey: secondary, fallbackKey };
  }
  if (
    name === "store.runtime_v2_intent_clarification_paused" ||
    name === "store.runtime_v2_plan_question_paused" ||
    name === "store.runtime_v2_user_question_paused" ||
    name === "store.runtime_v2_questionnaire_paused" ||
    (name === "store.runtime_v2_action_requested" && isQuestionBlockerPayload(p)) ||
    (name === "store.runtime_v2_ledger_committed" && p.eventType === "run.paused" && isQuestionBlockerPayload(p))
  ) {
    const secondary = commandKey ? `cmd:${commandKey}` : seqKey;
    return { category: "questions", requestId, secondaryKey: secondary, fallbackKey };
  }
  if (
    name === "store.runtime_v2_tool_permission_requested" ||
    name === "store.runtime_v2_approval_requested" ||
    (name === "store.runtime_v2_action_requested" && !isQuestionBlockerPayload(p)) ||
    (name === "store.runtime_v2_ledger_committed" && p.eventType === "run.paused" && isApprovalBlockerPayload(p))
  ) {
    const secondary = commandKey ? `cmd:${commandKey}` : seqKey;
    return { category: "approvals", requestId, secondaryKey: secondary, fallbackKey };
  }
  return null;
}

function recordUniqueIntervention(state, item) {
  if (item.requestId) {
    if (state.requests.has(item.requestId)) return false;
    state.requests.add(item.requestId);
    if (item.secondaryKey) state.secondary.add(item.secondaryKey);
    return true;
  }
  if (item.secondaryKey) {
    if (state.secondary.has(item.secondaryKey)) return false;
    state.secondary.add(item.secondaryKey);
    return true;
  }
  if (state.fallbacks.has(item.fallbackKey)) return false;
  state.fallbacks.add(item.fallbackKey);
  return true;
}

export function summarizeRuntimeInterventions(events) {
  const trackers = {
    approvals: { requests: new Set(), secondary: new Set(), fallbacks: new Set() },
    questions: { requests: new Set(), secondary: new Set(), fallbacks: new Set() },
    planApprovals: { requests: new Set(), secondary: new Set(), fallbacks: new Set() },
    resumes: { requests: new Set(), secondary: new Set(), fallbacks: new Set() },
  };
  const counts = { approvals: 0, questions: 0, planApprovals: 0, resumes: 0 };
  for (let index = 0; index < events.length; index += 1) {
    const classified = classifyInterventionEvent(events[index], index);
    if (!classified) continue;
    if (recordUniqueIntervention(trackers[classified.category], classified)) {
      counts[classified.category] += 1;
    }
  }
  const total = counts.approvals + counts.questions + counts.planApprovals +
    Math.max(0, counts.resumes - (counts.approvals + counts.questions));
  return { total, ...counts };
}

const runInterventionEvents = new WeakMap();

function buildTaskSummaries(runs, turnScopedInterventions = new Map()) {
  const groups = new Map();
  for (const run of runs) {
    const taskRunId = rootTaskRunIdFor(run);
    if (!groups.has(taskRunId)) groups.set(taskRunId, []);
    groups.get(taskRunId).push(run);
  }
  const consumedTurnScoped = new Set();
  const taskEntries = [];
  for (const [taskRunId, group] of groups) {
    const parent =
      group.find((run) => run.runId === taskRunId) ??
      group.find((run) => !run.runId?.includes(":child:") && !run.contextAudit?.parentRunId) ??
      null;
    const children = group.filter((run) => run !== parent);
    const parentProviderRequests = parent ? (parent.providerRequests || parent.contextAudit?.requests || 0) : 0;
    const subagentProviderRequests = children.reduce(
      (sum, child) => sum + Math.max(
        child.contextAudit?.requests || 0,
        child.providerDispatches,
        child.providerRequests,
        childProviderResultCounts.get(child) || 0,
      ),
      0,
    );
    const parentProviderDispatches = parent ? parent.providerDispatches : 0;
    const subagentProviderDispatches = children.reduce(
      (sum, child) => sum + (child.providerDispatches || child.contextAudit?.requests || 0),
      0,
    );
    const committedFiles = [...new Set(group.flatMap((run) => run.committedMutationFiles))];
    const earliestMutationAt = group
      .map((run) => run.firstMutationTimestamp)
      .filter((ts) => typeof ts === "number" && Number.isFinite(ts))
      .sort((a, b) => a - b)[0] ?? null;
    const taskStartedAt = toTimestampMs(parent?.startedAt ?? group[0]?.startedAt);
    const firstMutationElapsedMs = earliestMutationAt !== null && taskStartedAt !== null && earliestMutationAt >= taskStartedAt
      ? earliestMutationAt - taskStartedAt
      : parent?.firstMutationElapsedMs ?? null;
    const requestRuns = group.filter(
      (run) => (run.contextAudit?.requests || run.providerDispatches || run.providerRequests || 0) > 0,
    );
    const runHasCompleteInput = (run) => {
      const audit = run.contextAudit;
      if (!audit || !Number.isFinite(audit.inputTokens)) return false;
      if (Number.isFinite(audit.requests) && audit.requests > 0 && Number.isFinite(audit.reportedInputRequests)) {
        return audit.reportedInputRequests === audit.requests;
      }
      return true;
    };
    const runHasCompleteCache = (run) => {
      const audit = run.contextAudit;
      if (!runHasCompleteInput(run) || !Number.isFinite(audit.cachedInputTokens)) return false;
      if (Number.isFinite(audit.requests) && audit.requests > 0 && Number.isFinite(audit.reportedCacheRequests)) {
        return audit.reportedCacheRequests === audit.requests;
      }
      return true;
    };
    const runHasCompleteOutput = (run) => {
      const audit = run.contextAudit;
      if (!audit || !Number.isFinite(audit.outputTokens)) return false;
      if (Number.isFinite(audit.requests) && audit.requests > 0 && Number.isFinite(audit.reportedOutputRequests)) {
        return audit.reportedOutputRequests === audit.requests;
      }
      return true;
    };
    const incompleteUsageStopReasons = {};
    for (const run of requestRuns) {
      const reasons = run.contextAudit?.incompleteUsageStopReasons;
      if (!reasons || typeof reasons !== "object") continue;
      for (const [reason, count] of Object.entries(reasons)) {
        if (Number.isFinite(count) && count > 0) {
          incompleteUsageStopReasons[reason] = (incompleteUsageStopReasons[reason] || 0) + count;
        }
      }
    }
    const inputCoveredRuns = requestRuns.filter(runHasCompleteInput).length;
    const cachedCoveredRuns = requestRuns.filter(runHasCompleteCache).length;
    const outputCoveredRuns = requestRuns.filter(runHasCompleteOutput).length;
    const usageCoverage = {
      totalRuns: requestRuns.length,
      inputCoveredRuns,
      cachedCoveredRuns,
      outputCoveredRuns,
      inputComplete: requestRuns.length > 0 && inputCoveredRuns === requestRuns.length,
      cachedComplete:
        requestRuns.length > 0 &&
        inputCoveredRuns === requestRuns.length &&
        cachedCoveredRuns === requestRuns.length,
      outputComplete: requestRuns.length > 0 && outputCoveredRuns === requestRuns.length,
      ...(Object.keys(incompleteUsageStopReasons).length > 0 ? { incompleteUsageStopReasons } : {}),
    };
    const inputTokens = usageCoverage.inputComplete
      ? sumNullableMetric(requestRuns.map((run) => run.contextAudit?.inputTokens))
      : null;
    const cachedInputTokens = usageCoverage.cachedComplete
      ? sumNullableMetric(requestRuns.map((run) => run.contextAudit?.cachedInputTokens))
      : null;
    const uncachedInputTokens = inputTokens !== null && cachedInputTokens !== null
      ? Math.max(0, inputTokens - cachedInputTokens)
      : null;
    const outputTokens = usageCoverage.outputComplete
      ? sumNullableMetric(requestRuns.map((run) => run.contextAudit?.outputTokens))
      : null;
    const cacheHitRate = inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? cachedInputTokens / inputTokens
      : null;

    const taskTurnId = parent?.turnId ?? group.find((run) => run.turnId)?.turnId ?? null;
    taskEntries.push({
      taskRunId,
      turnId: taskTurnId,
      workflowMode: parent?.workflowMode ?? group[0]?.workflowMode ?? null,
      terminalResultKind: parent?.terminalResultKind ?? null,
      parentRunId: parent?.runId ?? null,
      childRunIds: children.map((child) => child.runId).filter(Boolean),
      childRunCount: children.length,
      parentProviderRequests,
      subagentProviderRequests,
      totalProviderRequests: parentProviderRequests + subagentProviderRequests,
      parentProviderDispatches,
      subagentProviderDispatches,
      totalProviderDispatches: parentProviderDispatches + subagentProviderDispatches,
      stagedSubagentMutations: group.reduce((sum, run) => sum + run.stagedSubagentMutations, 0),
      directCommittedMutations: group.reduce((sum, run) => sum + run.directCommittedMutations, 0),
      subagentCommittedMutations: group.reduce((sum, run) => sum + run.subagentCommittedMutations, 0),
      committedMutations: group.reduce((sum, run) => sum + run.committedMutations, 0),
      committedMutationFiles: committedFiles,
      committedMutationFileCount: committedFiles.length,
      firstMutationElapsedMs,
      validationPasses: group.reduce((sum, run) => sum + run.validationPasses, 0),
      validationFailures: group.reduce((sum, run) => sum + run.validationFailures, 0),
      finalProjectionCount: parent?.finalProjectionCount ?? group.reduce((sum, run) => sum + run.finalProjectionCount, 0),
      usageCoverage,
      usage: {
        inputTokens,
        cachedInputTokens,
        uncachedInputTokens,
        outputTokens,
        cacheHitRate,
      },
      _groupEvents: group.flatMap((run) => runInterventionEvents.get(run) || []),
    });
  }
  const tasks = [];
  for (const entry of taskEntries) {
    const { _groupEvents, ...task } = entry;
    const extra = [];
    if (task.turnId && turnScopedInterventions.has(task.turnId) && !consumedTurnScoped.has(task.turnId)) {
      consumedTurnScoped.add(task.turnId);
      extra.push(...turnScopedInterventions.get(task.turnId));
    }
    task.interventions = summarizeRuntimeInterventions([..._groupEvents, ...extra]);
    tasks.push(task);
  }
  return tasks;
}

export function analyzeAgentRuntimeEvents(events, { logText } = {}) {
  const runs = [];
  let currentRun = null;
  const runtimeV2Runs = new Map();
  const childOutputEvents = [];
  const turnScopedInterventions = new Map();

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.event === "agent.loop_start") {
      currentRun = createRun(event, runs.length + 1);
      runs.push(currentRun);
    }
    let targetRun = currentRun;
    if (event.event.startsWith("store.runtime_v2_")) {
      const { payload } = event;
      const runId = asString(payload?.runId);
      if (!runId) {
        const turnKey = asString(payload?.planTurnId) || asString(payload?.turnId);
        if (turnKey && classifyInterventionEvent(event, 0)) {
          if (!turnScopedInterventions.has(turnKey)) turnScopedInterventions.set(turnKey, []);
          turnScopedInterventions.get(turnKey).push(event);
        }
        continue;
      }
      let entry = runtimeV2Runs.get(runId);
      // UI snapshots can also occur after a session is restored. Never open
      // a run or extend its elapsed time because someone opened the history.
      if (event.event === "store.runtime_v2_capsule_delivery") {
        if (entry && entry.run.turnId === payload.turnId) {
          const { historyItems, retained, commentary, historyOnly, projectedMissing, unpublished } = payload;
          entry.run.capsule = { historyItems, retained, commentary, historyOnly, projectedMissing, unpublished };
        }
        continue;
      }
      if (!entry) {
        entry = { run: createRun(event, runs.length + 1) };
        runtimeV2Runs.set(runId, entry);
        runs.push(entry.run);
      }
      targetRun = entry.run;
      targetRun.turnId ??= asString(payload.turnId) || asString(payload.planTurnId);
      // Budget and ledger records can precede admission. Only the original
      // run identity describes its intent, even across a Plan handoff.
      if (event.event === "store.runtime_v2_context_budget_resolved" ||
          (event.event === "store.runtime_v2_ledger_committed" && payload.eventType === "run.started") ||
          /^store\.runtime_v2_(?:chat|workspace_read|execute|plan)_(?:admitted|resumed)$/.test(event.event)) {
        entry.workflowMode ??= asString(payload.workflowMode);
        entry.runtimeIntent ??= asString(payload.runtimeIntent);
        entry.strategy ??= asString(payload.strategy);
        entry.runnerKind ??= asString(payload.runnerKind);
        // Context metrics, including source lease checks, depend on the mode
        // while events are applied. Prefer explicit fields over fallbacks.
        targetRun.workflowMode = entry.workflowMode || entry.strategy || entry.runnerKind || null;
        targetRun.runtimeIntent = entry.runtimeIntent || entry.strategy || null;
      }
      if (event.event === "store.runtime_v2_subagent_provider_result" && runId.includes(":child:")) {
        const parentRun = runtimeV2Runs.get(runId.slice(0, runId.indexOf(":child:")))?.run;
        if (parentRun) parentRun.subagentProviderActions += 1;
      }
      if (event.event === "store.runtime_v2_subagent_output_truncated" ||
          event.event === "store.runtime_v2_subagent_reasoning_retry") {
        childOutputEvents.push(event);
      }
    }
    if (targetRun && isRuntimeMetricEvent(event) && !event.event.startsWith("store.runtime_v2_provider_context_audit")) {
      if (classifyInterventionEvent(event, 0)) {
        let list = runInterventionEvents.get(targetRun);
        if (!list) {
          list = [];
          runInterventionEvents.set(targetRun, list);
        }
        list.push(event);
      }
      applyEventToRun(targetRun, event);
    }
  }

  const contextAudit = analyzeProviderContextAudit(events, logText);
  // A child dispatch can precede the first retained parent record. Attribute
  // each physical limit or retry once, without recounting later diagnostics.
  for (const { event, payload } of childOutputEvents) {
    const runId = asString(payload.runId);
    const parentId = asString(payload.parentRunId) || contextAudit.get(runId)?.parentRunId || runId.split(":child:")[0];
    const run = (runtimeV2Runs.get(parentId) || runtimeV2Runs.get(runId)).run;
    if (event === "store.runtime_v2_subagent_reasoning_retry") {
      run.subagentReasoningRetries += 1;
      continue;
    }
    run.subagentOutputTruncations += 1;
    const reasoningOnly = payload.reasoningOnly ?? (
      payload.stopSource === "provider" && payload.visibleTextChars === 0 &&
      payload.partialToolCalls === 0 && Number.isFinite(payload.reasoningChars) && payload.reasoningChars > 0
    );
    if (reasoningOnly === true) run.subagentReasoningOnlyTruncations += 1;
  }
  for (const run of runs) {
    finalizeRunWarnings(run);
    const audit = contextAudit.get(run.runId);
    if (audit) run.contextAudit = audit;
    if (run.providerDispatches === 0) {
      const planOpenedCount = openedPlanDispatchCommands.get(run)?.size || 0;
      const fallbackDispatches = audit?.requests || planOpenedCount;
      if (fallbackDispatches > 0) {
        run.providerDispatches = fallbackDispatches;
      }
    }
  }

  return {
    schemaVersion: 2,
    runs,
    tasks: buildTaskSummaries(runs, turnScopedInterventions),
    aggregate: buildAggregate(runs),
  };
}

export function analyzeAgentRuntimeLog(logText) {
  return analyzeAgentRuntimeEvents(parseAgentRuntimeLog(logText), { logText: String(logText) });
}

function resolveLogPath(inputPath) {
  if (!inputPath) {
    return path.join(os.homedir(), "Library/Logs/com.localagent.ide/main-debug.log");
  }
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) return path.join(os.homedir(), inputPath.slice(2));
  return path.resolve(inputPath);
}

async function main() {
  const sourcePath = resolveLogPath(process.argv[2]);
  const logText = await fs.readFile(sourcePath, "utf8");
  const report = analyzeAgentRuntimeLog(logText);
  process.stdout.write(`${JSON.stringify({ sourcePath, ...report }, null, 2)}\n`);
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
