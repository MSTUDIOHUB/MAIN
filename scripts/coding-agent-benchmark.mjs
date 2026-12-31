import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseAgentRuntimeLog, READ_FILE_TOOL_NAMES, summarizeRuntimeInterventions } from "./analyze-agent-runtime-log.mjs";
import { snapshotHashes, snapshotUnityProject } from "./unity-project-snapshot.mjs";

// Prepare a fresh disposable workspace with --twinny-archive for each trial.
// Point REAL_OMLX_WORKSPACE at the reported workspace and use
// scripts/run-real-omlx-plan-e2e.mjs with REAL_OMLX_FIXTURE=mframework,
// REAL_OMLX_MUTATION_FILE=MFramework/Audio/AudioManager.cs,
// REAL_OMLX_TEST_GREP="coding benchmark", and
// REAL_OMLX_CODING_BENCHMARK=chat|analyze|repair|plan.
// Set REAL_OMLX_FIRST_RESPONSE=1 only for the experimental MAIN profile.
// Keep model, cache regime, working copy, and user context matched across runs.
// The Assets-only benchmark verifies isolated source effects. Its fixture
// leaves engine validation unavailable rather than launching a host shell.

const sha256 = value => createHash("sha256").update(value).digest("hex");
const finite = value => typeof value === "number" && Number.isFinite(value);
const sum = values => values.reduce((total, value) => total + value, 0);
const elapsed = (start, end) => finite(start) && finite(end) && end >= start
  ? Math.round(end - start) : null;
const earliest = (...times) => Math.min(...times.filter(finite));

export async function readBenchmarkWorkspaceFingerprint(workspace) {
  const files = snapshotHashes(await snapshotUnityProject(workspace, ["."]));
  return { files, sha256: sha256(JSON.stringify(files)) };
}

function nativeTime(value) {
  return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value);
}

export function summarizeBenchmarkUsage(rows) {
  const complete = key => rows.length > 0 && rows.every(row => finite(row[key]));
  const total = key => complete(key) ? sum(rows.map(row => row[key])) : null;
  const inputTokens = total("inputTokens");
  const cachedInputTokens = total("cachedInputTokens");
  return {
    inputTokens, cachedInputTokens, outputTokens: total("outputTokens"),
    maxInputTokens: complete("inputTokens") ? Math.max(...rows.map(row => row.inputTokens)) : null,
    uncachedInputTokens: inputTokens !== null && cachedInputTokens !== null
      ? inputTokens - cachedInputTokens : null,
  };
}

export function readChatCompletionUsage(sse) {
  for (const line of sse.split(/\r?\n/).reverse()) {
    if (!line.startsWith("data:") || line.trimEnd().endsWith("[DONE]")) continue;
    try {
      const { usage } = JSON.parse(line.slice(5));
      if (!finite(usage?.prompt_tokens) || !finite(usage?.completion_tokens)) continue;
      return { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens,
        cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? null };
    } catch { /* An incomplete or non-JSON SSE event has no usage. */ }
  }
  return null;
}

/** Record protocol shape only. Neither the intent JSON nor the answer is retained. */
export function classifyBenchmarkFirstResponse(sse) {
  let content = "";
  let tools = false;
  for (const line of sse.split(/\r?\n/)) {
    if (!line.startsWith("data: {")) continue;
    try {
      const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta;
      if (typeof delta?.content === "string") content += delta.content;
      if (delta?.tool_calls?.length) tools = true;
    } catch { /* The stream can be canceled with a partial trailing event. */ }
  }
  content = content.trimStart();
  const prefix = "MAIN_INTENT ";
  if (!content) return tools ? "tool_without_header" : "empty";
  if (!content.startsWith(prefix)) {
    if (prefix.startsWith(content)) return "partial_prefix";
    if (content.startsWith("{")) return "json_without_header";
    if (content.startsWith("```")) return "markdown_without_header";
    return "text_without_header";
  }
  const newline = content.indexOf("\n");
  try {
    JSON.parse(content.slice(prefix.length, newline < 0 ? undefined : newline));
  } catch {
    return newline < 0 ? "incomplete_header" : "invalid_header_json";
  }
  return tools ? "header_and_tool" : newline >= 0 && content.slice(newline + 1).trim()
    ? "header_and_answer" : "header_only";
}

function uniqueCommandRecords(events) {
  const seen = new Set();
  return events.filter(entry => {
    if (!entry.payload.commandKey) return true;
    // Browser fixture logs can include the same record through IPC and its
    // debug observer. A different attempt, stream, or result is still counted.
    const key = JSON.stringify([entry.event, entry.payload]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeCommittedTarget(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw ? raw.replace(/\\/g, "/").replace(/^\.\//, "") : "";
}

function uniqueSubagentCommitRecords(events) {
  const seen = new Set();
  return events.filter(entry => {
    const p = entry.payload || {};
    const evidenceIds = Array.isArray(p.evidenceIds) ? p.evidenceIds.filter(Boolean) : [];
    const key = JSON.stringify([p.jobId ?? null, p.childRunId ?? null, evidenceIds.length ? evidenceIds : null, p.targets ?? []]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueSubagentStagedRecords(events) {
  const seen = new Set();
  return events.filter(entry => {
    const p = entry.payload || {};
    const key = p.evidenceId || JSON.stringify([p.jobId ?? null, p.toolName ?? null, p.targets ?? [], entry.timestamp ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Summarize by canonical Run. When the submit timestamp is absent, report
 * timing from run admission separately. Avoid guessing the UI send time. */
export function summarizeMainBenchmark(events, { runId, submittedAt } = {}) {
  const allByRun = new Map();
  const turnScopedInterventions = new Map();
  for (const event of events) {
    if (!event?.event?.startsWith("store.runtime_v2_") || !event.payload) continue;
    const id = event.payload.runId;
    if (!id) {
      const turnKey = event.payload.planTurnId ?? event.payload.turnId;
      if (typeof turnKey === "string" && turnKey.trim() &&
          event.event === "store.runtime_v2_plan_approval_committed") {
        const normalizedKey = turnKey.trim();
        if (!turnScopedInterventions.has(normalizedKey)) turnScopedInterventions.set(normalizedKey, []);
        turnScopedInterventions.get(normalizedKey).push(event);
      }
      continue;
    }
    if (!allByRun.has(id)) allByRun.set(id, []);
    allByRun.get(id).push(event);
  }
  const targetEntries = runId
    ? (allByRun.has(runId) ? [[runId, allByRun.get(runId)]] : [])
    : [...allByRun].filter(([, runEvents]) => runEvents.some(entry =>
        /(?:chat|workspace_read|execute|plan)_admitted$/.test(entry.event) ||
        entry.payload.eventType === "run.started" ||
        /_provider_request_opened$/.test(entry.event) ||
        entry.event.endsWith("_provider_context_audit") ||
        (entry.event.endsWith("_provider_request_timing") && entry.payload.stage === "dispatched") ||
        entry.event.endsWith("_plan_run_summary") ||
        entry.event.endsWith("_tool_execution_completed") ||
        entry.event.endsWith("_subagent_mutation_committed") ||
        (entry.event.endsWith("_projection_published") && entry.payload.audience === "final") ||
        /(?:chat|workspace_read|execute|plan)_terminal$/.test(entry.event)
      ));
  const consumedTurnScoped = new Set();

  return targetEntries.map(([currentRunId, run]) => {
    const timeOf = event => event ? nativeTime(event.timestamp) : NaN;
    const admission = run.find(entry => /(?:chat|workspace_read|execute|plan)_admitted$/.test(entry.event))
      ?? run.find(entry => entry.payload.eventType === "run.started");
    const summary = run.findLast(entry => entry.event.endsWith("_plan_run_summary"));
    const finalProjection = run.find(entry => entry.event.endsWith("_projection_published") &&
      entry.payload.audience === "final" && entry.payload.storeDisposition !== "ignored");
    const final = finalProjection ?? run.findLast(entry => /(?:chat|workspace_read|execute|plan)_terminal$/.test(entry.event));
    const opened = uniqueCommandRecords(run.filter(entry => /_provider_request_opened$/.test(entry.event)));
    const timedDispatches = uniqueCommandRecords(run.filter(entry => entry.event.endsWith("_provider_request_timing") &&
      entry.payload.stage === "dispatched"));
    const auditDispatches = uniqueCommandRecords(run.filter(entry => entry.event.endsWith("_provider_context_audit")));
    const dispatch = timedDispatches[0] ?? auditDispatches[0] ?? opened[0];
    const result = uniqueCommandRecords(run.filter(entry => /_(?:provider_wire_shape|plan_provider_response_shape)$/.test(entry.event)));
    const settledAudit = uniqueCommandRecords(run.filter(entry => entry.event.endsWith("_provider_context_audit_settled")));
    const receipt = run.find(entry =>
      /_(?:plan_read_completed|tool_execution_completed)$/.test(entry.event) &&
      READ_FILE_TOOL_NAMES.has(entry.payload.toolName) &&
      (entry.event.endsWith("_plan_read_completed") || entry.payload.status === "succeeded"));
    const directMutations = uniqueCommandRecords(run.filter(entry => entry.event.endsWith("_tool_execution_completed") &&
      entry.payload.mutationCommitted === true));
    const subagentCommits = uniqueSubagentCommitRecords(run.filter(entry =>
      entry.event.endsWith("_subagent_mutation_committed")));
    const subagentStaged = uniqueSubagentStagedRecords(run.filter(entry =>
      entry.event.endsWith("_subagent_mutation_staged")));
    const allCommittedMutations = [...directMutations, ...subagentCommits].sort((a, b) => timeOf(a) - timeOf(b));
    const mutation = allCommittedMutations[0];
    const committedFiles = new Set();
    for (const entry of directMutations) {
      const evVersions = Array.isArray(entry.payload.evidenceVersions) ? entry.payload.evidenceVersions : [];
      let addedFromEvidence = false;
      for (const ev of evVersions) {
        if (ev?.kind === "mutation") {
          const normalized = normalizeCommittedTarget(ev.target);
          if (normalized) {
            committedFiles.add(normalized);
            addedFromEvidence = true;
          }
        }
      }
      if (!addedFromEvidence) {
        const fallback = normalizeCommittedTarget(entry.payload.target);
        if (fallback) committedFiles.add(fallback);
      }
    }
    for (const entry of subagentCommits) {
      const targets = Array.isArray(entry.payload.targets) ? entry.payload.targets : [];
      for (const target of targets) {
        const normalized = normalizeCommittedTarget(target);
        if (normalized) committedFiles.add(normalized);
      }
    }
    const validation = uniqueCommandRecords(run.filter(entry => entry.event.endsWith("_tool_execution_completed") &&
      typeof entry.payload.validationPassed === "boolean"));
    const firstRawText = result.find(entry => finite(entry.payload.firstPublicTextMs ??
      entry.payload.firstSemanticVisibleElapsedMs));
    const rawTextOffset = firstRawText?.payload.firstPublicTextMs ??
      firstRawText?.payload.firstSemanticVisibleElapsedMs;
    const matchingDispatch = timedDispatches.findLast(entry => entry.payload.commandKey === firstRawText?.payload.commandKey &&
      timeOf(entry) <= timeOf(firstRawText));
    const matchingOpen = opened.find(entry => entry.payload.commandKey === firstRawText?.payload.commandKey);
    const rawTextAt = finite(rawTextOffset) ? timeOf(matchingDispatch ?? matchingOpen) + rawTextOffset : NaN;
    const firstPublicText = run.find(entry => entry.event.endsWith("_provider_request_timing") &&
      entry.payload.stage === "first_public_text");
    const firstMilestone = run.find(entry => entry.event.endsWith("_projection_published") &&
      entry.payload.audience === "chat_milestone" && entry.payload.storeDisposition !== "ignored");
    const started = finite(submittedAt) && targetEntries.length === 1 ? submittedAt : timeOf(admission);
    const startedFrom = finite(submittedAt) && targetEntries.length === 1 ? "submitted" : "run_admission";
    const usageRowsForRun = (runEvents) => {
      const settled = uniqueCommandRecords(runEvents.filter(entry =>
        entry.event.endsWith("_provider_context_audit_settled"))).map(entry => entry.payload);
      if (settled.length > 0) return settled;
      const wire = uniqueCommandRecords(runEvents.filter(entry =>
        /_(?:provider_wire_shape|plan_provider_response_shape)$/.test(entry.event)));
      return wire.map(entry => entry.payload.providerUsage ?? entry.payload);
    };
    const usage = summarizeBenchmarkUsage(usageRowsForRun(run));
    const official = summary?.payload;
    const inputTokens = official?.providerInputTokens ?? usage.inputTokens;
    const cachedInputTokens = official?.providerCachedInputTokens ?? usage.cachedInputTokens;
    const resultKind = official?.resultKind ?? final?.payload.resultKind ?? null;
    const firstVisibleAt = earliest(timeOf(firstPublicText), timeOf(firstMilestone), timeOf(finalProjection));
    const firstUsefulAt = earliest(timeOf(firstMilestone), timeOf(receipt), timeOf(mutation), timeOf(validation[0]),
      resultKind === "success" || resultKind === "partial" ? timeOf(final) : NaN);
    const strategy = summary || opened.some(entry => entry.event.endsWith("_plan_provider_request_opened"))
      ? "plan" : admission?.payload.strategy ??
      ({ runtime_v2_chat_admitted: "chat", runtime_v2_workspace_read_admitted: "analyze",
         runtime_v2_execute_admitted: "execute", runtime_v2_plan_admitted: "plan" }[admission?.event.replace("store.", "")]) ?? null;
    const providerRequests = official?.modelRequestCount ??
      (timedDispatches.length || auditDispatches.length || opened.length);

    const childEntries = [...allByRun].filter(([candidateRunId, candidateEvents]) =>
      candidateRunId !== currentRunId && (
        candidateRunId.startsWith(`${currentRunId}:child:`) ||
        candidateEvents.some(entry => entry.payload.parentRunId === currentRunId)
      ),
    );
    const subagentProviderRequests = sum(childEntries.map(([, childEvents]) => {
      const childAudit = uniqueCommandRecords(childEvents.filter(entry => entry.event.endsWith("_provider_context_audit")));
      const childDispatches = uniqueCommandRecords(childEvents.filter(entry =>
        entry.event.endsWith("_provider_request_timing") && entry.payload.stage === "dispatched"));
      const childResults = childEvents.filter(entry => entry.event.endsWith("_subagent_provider_result"));
      return childAudit.length || childDispatches.length || childResults.length;
    }));
    const childStaged = uniqueSubagentStagedRecords(childEntries.flatMap(([, childEvents]) =>
      childEvents.filter(entry => entry.event.endsWith("_subagent_mutation_staged"))));
    const allStaged = uniqueSubagentStagedRecords([...subagentStaged, ...childStaged]);
    const parentUsageRows = usageRowsForRun(run);
    const childUsageRows = childEntries.flatMap(([, childEvents]) => usageRowsForRun(childEvents));
    const allUsageRows = [...parentUsageRows, ...childUsageRows];
    const totalExpectedRequests = providerRequests + subagentProviderRequests;
    const totalRequestsForCoverage = Math.max(totalExpectedRequests, allUsageRows.length);
    const inputCoveredRequests = allUsageRows.filter(row => finite(row?.inputTokens)).length;
    const cachedCoveredRequests = allUsageRows.filter(row =>
      finite(row?.inputTokens) &&
      finite(row?.cachedInputTokens) &&
      row.cachedInputTokens <= row.inputTokens
    ).length;
    const outputCoveredRequests = allUsageRows.filter(row => finite(row?.outputTokens)).length;
    const incompleteUsageStopReasons = {};
    const recordIncompleteReason = (reason) => {
      incompleteUsageStopReasons[reason] = (incompleteUsageStopReasons[reason] || 0) + 1;
    };
    for (const row of allUsageRows) {
      const inputOk = finite(row?.inputTokens);
      const cacheOk = inputOk && finite(row?.cachedInputTokens) && row.cachedInputTokens <= row.inputTokens;
      const outputOk = finite(row?.outputTokens);
      if (!inputOk || !cacheOk || !outputOk) {
        const stopReason = typeof row?.stopReason === "string" && row.stopReason.trim()
          ? row.stopReason.trim()
          : "missing_usage";
        recordIncompleteReason(stopReason);
      }
    }
    if (allUsageRows.length < totalRequestsForCoverage) {
      for (let i = 0; i < totalRequestsForCoverage - allUsageRows.length; i += 1) {
        recordIncompleteReason("unsettled");
      }
    }
    const usageCoverage = {
      totalRequests: totalRequestsForCoverage,
      inputCoveredRequests,
      cachedCoveredRequests,
      outputCoveredRequests,
      inputComplete: totalRequestsForCoverage > 0 && inputCoveredRequests === totalRequestsForCoverage,
      cachedComplete:
        totalRequestsForCoverage > 0 &&
        inputCoveredRequests === totalRequestsForCoverage &&
        cachedCoveredRequests === totalRequestsForCoverage,
      outputComplete: totalRequestsForCoverage > 0 && outputCoveredRequests === totalRequestsForCoverage,
      ...(Object.keys(incompleteUsageStopReasons).length > 0 ? { incompleteUsageStopReasons } : {}),
    };
    const taskUsage = childEntries.length === 0
      ? {
          inputTokens: usageCoverage.inputComplete ? inputTokens : null,
          cachedInputTokens: usageCoverage.cachedComplete ? cachedInputTokens : null,
          uncachedInputTokens: usageCoverage.cachedComplete && finite(inputTokens) && finite(cachedInputTokens)
            ? inputTokens - cachedInputTokens
            : null,
          outputTokens: usageCoverage.outputComplete ? (official?.providerOutputTokens ?? usage.outputTokens) : null,
        }
      : (() => {
          const paddedRows = allUsageRows.length < totalExpectedRequests
            ? [...allUsageRows, ...Array.from({ length: totalExpectedRequests - allUsageRows.length }, () => ({}))]
            : allUsageRows;
          const combined = summarizeBenchmarkUsage(paddedRows);
          return {
            inputTokens: usageCoverage.inputComplete ? combined.inputTokens : null,
            cachedInputTokens: usageCoverage.cachedComplete ? combined.cachedInputTokens : null,
            uncachedInputTokens: usageCoverage.cachedComplete ? combined.uncachedInputTokens : null,
            outputTokens: usageCoverage.outputComplete ? combined.outputTokens : null,
          };
        })();

    const isChildRun = currentRunId.includes(":child:") ||
      run.some(entry => Boolean(entry.payload.parentRunId));
    const taskEvents = [...run, ...childEntries.flatMap(([, childEvents]) => childEvents)];
    const turnScopedEvents = [];
    if (!isChildRun) {
      for (const entry of taskEvents) {
        const turnKey = entry.payload?.turnId ?? entry.payload?.planTurnId;
        if (typeof turnKey === "string" && turnKey.trim()) {
          const normalizedKey = turnKey.trim();
          if (turnScopedInterventions.has(normalizedKey) && !consumedTurnScoped.has(normalizedKey)) {
            consumedTurnScoped.add(normalizedKey);
            turnScopedEvents.push(...turnScopedInterventions.get(normalizedKey));
          }
        }
      }
    }
    const interventions = summarizeRuntimeInterventions([...taskEvents, ...turnScopedEvents]);

    return {
      application: "main", runId: currentRunId, strategy, resultKind, timingOrigin: startedFrom,
      firstDispatchMs: elapsed(started, timeOf(dispatch)),
      firstProviderTextMs: elapsed(started, rawTextAt),
      firstVisibleMs: elapsed(started, firstVisibleAt),
      firstUsefulMs: elapsed(started, firstUsefulAt),
      firstFileReadMs: elapsed(started, timeOf(receipt)),
      firstMutationMs: elapsed(started, timeOf(mutation)),
      elapsedMs: elapsed(started, timeOf(final)) ?? (startedFrom === "run_admission" ? official?.elapsedMs ?? null : null),
      providerRequests,
      providerWallMs: official?.modelRequestToResponseMs ??
        (result.length && result.every(entry => finite(entry.payload.dispatchElapsedMs))
          ? sum(result.map(entry => entry.payload.dispatchElapsedMs)) : null),
      usage: { ...usage, inputTokens, cachedInputTokens, outputTokens: official?.providerOutputTokens ?? usage.outputTokens,
        uncachedInputTokens: finite(inputTokens) && finite(cachedInputTokens) ? inputTokens - cachedInputTokens : null },
      validation: { passed: validation.filter(entry => entry.payload.validationPassed).length,
        failed: validation.filter(entry => !entry.payload.validationPassed).length },
      mutations: {
        directCommitted: directMutations.length,
        subagentCommitted: subagentCommits.length,
        committedTotal: directMutations.length + subagentCommits.length,
        stagedBySubagents: allStaged.length,
        files: [...committedFiles],
        fileCount: committedFiles.size,
      },
      task: {
        childRunCount: childEntries.length,
        parentProviderRequests: providerRequests,
        subagentProviderRequests,
        totalProviderRequests: providerRequests + subagentProviderRequests,
        stagedSubagentMutations: allStaged.length,
        committedMutations: directMutations.length + subagentCommits.length,
        committedMutationFiles: [...committedFiles],
        usage: taskUsage,
      },
      usageCoverage,
      interventions,
    };
  });
}

export function evaluateRunVerdict(run) {
  if (!run?.started) return "unverified";
  if (run.timeout) return "timeout";
  if (
    run.terminal !== "success" ||
    run.visibleFinals !== 1 ||
    run.scopeOk === false ||
    run.acceptance === false ||
    run.answerAccurate === false
  ) {
    return "incomplete";
  }
  if (run.requiredSubagent) {
    const field = run.requiredSubagent === "write" ? "adoptedWrites" : "adoptedReads";
    if (!(run.collaboration?.[field] > 0)) return "incomplete";
    if (run.answerAccurate !== true) return "unverified";
  }
  return run.scopeOk === true && run.acceptance === true ? "passed" : "unverified";
}

const EVALUATION_METADATA_KEYS = [
  "task",
  "sample",
  "model",
  "endpoint",
  "fixtureHash",
  "promptHash",
  "profileHash",
  "oracleHash",
  "timeoutMs",
  "cacheMode",
  "requiredSubagent",
  "collaboration",
  "buildRevision",
];

function asFiniteOrNull(value) {
  return finite(value) ? value : null;
}

function asNullableBool(value) {
  return typeof value === "boolean" ? value : null;
}

function normalizeEvaluationUsage(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      inputTokens: null,
      cachedInputTokens: null,
      uncachedInputTokens: null,
      outputTokens: null,
      cacheHitRate: null,
    };
  }
  const inputTokens = asFiniteOrNull(raw.inputTokens);
  let cachedInputTokens = asFiniteOrNull(raw.cachedInputTokens);
  if (inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > inputTokens) {
    cachedInputTokens = null;
  }
  const explicitUncached = asFiniteOrNull(raw.uncachedInputTokens);
  const uncachedInputTokens = explicitUncached !== null
    ? explicitUncached
    : (inputTokens !== null && cachedInputTokens !== null ? Math.max(0, inputTokens - cachedInputTokens) : null);
  const outputTokens = asFiniteOrNull(raw.outputTokens);
  const explicitRate = asFiniteOrNull(raw.cacheHitRate);
  const cacheHitRate = explicitRate !== null
    ? explicitRate
    : (inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? cachedInputTokens / inputTokens
      : null);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheHitRate,
    ...(typeof raw.isolated === "boolean" ? { isolated: raw.isolated } : {}),
  };
}

function normalizeEvaluationInterventions(raw, fallbackApprovals = null) {
  if (raw && typeof raw === "object") {
    const approvals = asFiniteOrNull(raw.approvals) ?? 0;
    const questions = asFiniteOrNull(raw.questions) ?? 0;
    const planApprovals = asFiniteOrNull(raw.planApprovals) ?? 0;
    const resumes = asFiniteOrNull(raw.resumes) ?? 0;
    const total = asFiniteOrNull(raw.total) ??
      (approvals + questions + planApprovals + Math.max(0, resumes - (approvals + questions)));
    return { total, approvals, questions, planApprovals, resumes };
  }
  if (finite(fallbackApprovals)) {
    return { total: fallbackApprovals, approvals: fallbackApprovals, questions: 0, planApprovals: 0, resumes: 0 };
  }
  return { total: 0, approvals: 0, questions: 0, planApprovals: 0, resumes: 0 };
}

export function summarizeTaskEvaluation(
  report,
  { label, acceptance, scopeOk, answerAccurate, started, timeout, visibleFinals } = {},
) {
  const primaryRun = Array.isArray(report?.runs) ? report.runs[0] ?? null : null;
  const src = report ?? {};
  const resultKind = src.resultKind ?? src.terminalResultKind ?? primaryRun?.resultKind ?? null;
  const elapsedMs = asFiniteOrNull(src.elapsedMs ?? primaryRun?.elapsedMs);
  const firstMutationMs = asFiniteOrNull(
    src.firstMutationMs ?? src.firstMutationElapsedMs ?? primaryRun?.firstMutationMs,
  );
  const rawFirstUseful = src.firstUsefulMs !== undefined ? src.firstUsefulMs : primaryRun?.firstUsefulMs;
  const firstUsefulMs = rawFirstUseful !== undefined
    ? asFiniteOrNull(rawFirstUseful)
    : (() => {
        const candidates = [src.firstFileReadMs ?? primaryRun?.firstFileReadMs, firstMutationMs].filter(finite);
        return candidates.length > 0 ? Math.min(...candidates) : null;
      })();

  const application = src.application ?? primaryRun?.application ?? null;
  const strategy = src.strategy ?? src.workflowMode ?? primaryRun?.strategy ?? null;
  const timingOrigin = src.timingOrigin ?? primaryRun?.timingOrigin ?? null;
  const runId = src.runId ?? src.taskRunId ?? primaryRun?.runId ?? null;

  const rawUsage = src.task?.usage ?? src.usage ?? primaryRun?.task?.usage ?? primaryRun?.usage ?? null;
  const rawCoverage = src.usageCoverage ?? primaryRun?.usageCoverage ?? null;
  const usage = normalizeEvaluationUsage(rawUsage);
  const usageCoverage = rawCoverage && typeof rawCoverage === "object"
    ? { ...rawCoverage }
    : null;
  if (usageCoverage?.cachedComplete === false) {
    usage.cachedInputTokens = null;
    usage.uncachedInputTokens = null;
    usage.cacheHitRate = null;
  }
  if (usageCoverage?.inputComplete === false) {
    usage.inputTokens = null;
    usage.uncachedInputTokens = null;
    usage.cacheHitRate = null;
  }
  if (usageCoverage?.outputComplete === false) {
    usage.outputTokens = null;
  }

  const parentProviderRequests = asFiniteOrNull(
    src.task?.parentProviderRequests ?? src.parentProviderRequests ?? src.providerRequests ?? primaryRun?.task?.parentProviderRequests ?? primaryRun?.providerRequests,
  );
  const subagentProviderRequests = asFiniteOrNull(
    src.task?.subagentProviderRequests ?? src.subagentProviderRequests ?? primaryRun?.task?.subagentProviderRequests,
  ) ?? 0;
  const totalProviderRequests = asFiniteOrNull(
    src.task?.totalProviderRequests ?? src.totalProviderRequests ?? primaryRun?.task?.totalProviderRequests,
  ) ?? (parentProviderRequests !== null ? parentProviderRequests + subagentProviderRequests : null);
  const childRunCount = asFiniteOrNull(
    src.task?.childRunCount ?? src.childRunCount ?? primaryRun?.task?.childRunCount,
  ) ?? 0;

  const mutationsSource = src.mutations ?? primaryRun?.mutations;
  const mutations = mutationsSource
    ? {
        directCommitted: asFiniteOrNull(mutationsSource.directCommitted) ?? 0,
        subagentCommitted: asFiniteOrNull(mutationsSource.subagentCommitted) ?? 0,
        committedTotal: asFiniteOrNull(mutationsSource.committedTotal) ?? 0,
        stagedBySubagents: asFiniteOrNull(mutationsSource.stagedBySubagents) ?? 0,
        files: Array.isArray(mutationsSource.files) ? [...mutationsSource.files] : [],
        fileCount: asFiniteOrNull(mutationsSource.fileCount) ??
          (Array.isArray(mutationsSource.files) ? mutationsSource.files.length : 0),
      }
    : finite(src.committedMutations) || finite(src.directCommittedMutations) || finite(src.subagentCommittedMutations)
      ? {
          directCommitted: asFiniteOrNull(src.directCommittedMutations) ?? 0,
          subagentCommitted: asFiniteOrNull(src.subagentCommittedMutations) ?? 0,
          committedTotal: asFiniteOrNull(src.committedMutations) ?? 0,
          stagedBySubagents: asFiniteOrNull(src.stagedSubagentMutations) ?? 0,
          files: Array.isArray(src.committedMutationFiles) ? [...src.committedMutationFiles] : [],
          fileCount: asFiniteOrNull(src.committedMutationFileCount) ??
            (Array.isArray(src.committedMutationFiles) ? src.committedMutationFiles.length : 0),
        }
      : {
          directCommitted: asFiniteOrNull(src.tools?.edit) ?? 0,
          subagentCommitted: 0,
          committedTotal: asFiniteOrNull(src.tools?.edit) ?? 0,
          stagedBySubagents: 0,
          files: [],
          fileCount: 0,
        };

  const validationSource = src.validation ?? primaryRun?.validation;
  const validation = validationSource
    ? {
        passed: asFiniteOrNull(validationSource.passed) ?? 0,
        failed: asFiniteOrNull(validationSource.failed) ?? 0,
      }
    : {
        passed: asFiniteOrNull(src.validationPasses) ?? 0,
        failed: asFiniteOrNull(src.validationFailures) ?? 0,
      };

  const interventions = normalizeEvaluationInterventions(
    src.interventions ?? primaryRun?.interventions,
    src.approvalRequests,
  );

  const resolvedTerminal = src.terminal ?? resultKind ??
    (application === "twinny" && elapsedMs !== null ? "success" : null);
  const resolvedStarted = started !== undefined
    ? Boolean(started)
    : typeof src.started === "boolean"
      ? src.started
      : Boolean(report && (elapsedMs !== null || resultKind !== null || runId !== null || (totalProviderRequests ?? 0) > 0));
  const resolvedTimeout = timeout !== undefined
    ? Boolean(timeout)
    : typeof src.timeout === "boolean"
      ? src.timeout
      : resolvedTerminal === "timeout";
  const resolvedVisibleFinals = visibleFinals !== undefined
    ? visibleFinals
    : finite(src.visibleFinals)
      ? src.visibleFinals
      : finite(src.finalProjectionCount)
        ? src.finalProjectionCount
        : resolvedTerminal === "success"
          ? 1
          : 0;

  const resolvedScopeOk = scopeOk !== undefined ? asNullableBool(scopeOk) : asNullableBool(src.scopeOk);
  const resolvedAcceptance = acceptance !== undefined ? asNullableBool(acceptance) : asNullableBool(src.acceptance);
  const resolvedAnswerAccurate = answerAccurate !== undefined
    ? asNullableBool(answerAccurate)
    : asNullableBool(src.answerAccurate);

  const metadata = {};
  for (const key of EVALUATION_METADATA_KEYS) {
    if (key === "task") {
      if (typeof src.task === "string") metadata.task = src.task;
      continue;
    }
    if (src[key] !== undefined) metadata[key] = src[key];
  }

  const record = {
    label: label ?? src.label ?? application ?? null,
    application,
    runId,
    strategy,
    timingOrigin,
    resultKind,
    terminal: resolvedTerminal,
    started: resolvedStarted,
    timeout: resolvedTimeout,
    visibleFinals: resolvedVisibleFinals,
    scopeOk: resolvedScopeOk,
    acceptance: resolvedAcceptance,
    answerAccurate: resolvedAnswerAccurate,
    elapsedMs,
    firstUsefulMs,
    firstMutationMs,
    interventions,
    ...(usageCoverage ? { usageCoverage } : {}),
    usage,
    requests: {
      parent: parentProviderRequests,
      subagent: subagentProviderRequests,
      total: totalProviderRequests,
      childRunCount,
    },
    totalProviderRequests,
    mutations,
    validation,
    ...metadata,
  };
  record.verdict = evaluateRunVerdict(record);
  return record;
}

function parseOmlxMetrics(log) {
  const completions = [];
  let cacheRestore = null;
  for (const line of log.split(/\r?\n/)) {
    const time = line.match(/^(\d{4}-\d{2}-\d{2}) (\d\d:\d\d:\d\d),(\d{3})/);
    if (!time) continue;
    const at = Date.parse(`${time[1]}T${time[2]}.${time[3]}`);
    const cache = line.match(/Prefix cache restore .*?cached=(\d+) suffix=(\d+)/);
    if (cache) cacheRestore = { at, cached: Number(cache[1]), suffix: Number(cache[2]) };
    const done = line.match(/Chat completion: model=([^,]+), (\d+) tokens in ([\d.]+)s .*?prompt: (\d+)/);
    if (!done) continue;
    const wallMs = Math.round(Number(done[3]) * 1000);
    const inputTokens = Number(done[4]);
    const cachedInputTokens = cacheRestore && cacheRestore.at >= at - wallMs - 100 &&
      cacheRestore.cached + cacheRestore.suffix === inputTokens ? cacheRestore.cached : 0;
    const timing = line.match(/stream_visible_ttft=([\d.]+)s/);
    completions.push({ at, wallMs, model: done[1], inputTokens, cachedInputTokens,
      outputTokens: Number(done[2]), firstVisibleMs: timing ? Math.round(Number(timing[1]) * 1000) : null });
    cacheRestore = null;
  }
  return completions;
}

/** Twinny starts its generation timer after editor context preparation. Its
 * file diagnostic receipt and optional shell receipts are kept distinct. */
export function summarizeTwinnyBenchmark(log, omlxLog = "") {
  const completions = parseOmlxMetrics(omlxLog);
  const turns = [];
  let turn = null;
  for (const line of log.split(/\r?\n/)) {
    const match = line.match(/^(\d{4}-\d{2}-\d{2}) (\d\d:\d\d:\d\d\.\d{3}) \[\w+\] (.*)$/);
    if (!match) continue;
    const at = Date.parse(`${match[1]}T${match[2]}`);
    const message = match[3];
    const start = message.match(/^Chat → (.+) \(([^)]+)\) ·/);
    if (start) {
      turn = { at, model: start[1], provider: start[2], steps: [], firstRead: null, firstWrite: null,
        readCount: 0, editCount: 0, failedReadCount: 0, failedEditCount: 0, ideDiagnostics: 0 };
      continue;
    }
    if (!turn) continue;
    if (/^Chat tools · request \d+ /.test(message)) turn.steps.push(at);
    if (message.startsWith("Chat tools · read `")) {
      turn.firstRead ??= at;
      turn.readCount++;
    }
    if (message.startsWith("Chat edited ")) {
      turn.firstWrite ??= at;
      turn.editCount++;
    }
    if (message.startsWith("Chat tools · read_file failed")) turn.failedReadCount++;
    if (message.startsWith("Chat tools · edit_file failed")) turn.failedEditCount++;
    if (message.startsWith("Chat tools · checked ")) turn.ideDiagnostics++;
    if (!message.startsWith("Chat ← ")) continue;

    const steps = turn.steps.length ? turn.steps : [turn.at];
    const candidates = completions.filter(request => request.at >= turn.at && request.at <= at + 25);
    const correlated = candidates.length === steps.length && candidates.every((request, index) =>
      request.model === turn.model && request.at >= steps[index] && request.at < (steps[index + 1] ?? at + 26) &&
      Math.abs(request.at - request.wallMs - steps[index]) <= 500);
    // The visible wire delta may carry a tool invocation rather than human
    // readable text. Keep it distinct from MAIN's public UI text metric.
    turns.push({
      application: "twinny", model: turn.model, provider: turn.provider,
      startedAt: new Date(turn.at).toISOString(), timingOrigin: "generation_start",
      strategy: turn.editCount ? "execute" : turn.steps.length ? "analyze" : "chat",
      elapsedMs: elapsed(turn.at, at), firstFileReadMs: elapsed(turn.at, turn.firstRead),
      firstMutationMs: elapsed(turn.at, turn.firstWrite), firstVisibleMs: null,
      firstProviderVisibleMs: correlated ? candidates[0].firstVisibleMs : null,
      providerRequests: steps.length, providerWallMs: correlated ? sum(candidates.map(request => request.wallMs)) : null,
      usage: summarizeBenchmarkUsage(correlated ? candidates : []),
      tools: { read: turn.readCount, edit: turn.editCount, failedRead: turn.failedReadCount,
        failedEdit: turn.failedEditCount, ideDiagnostics: turn.ideDiagnostics },
    });
    turn = null;
  }
  return turns;
}

/** Restore the pre-edit side of a recorded Twinny reply into a new fixture.
 * All recorded post-edit hashes must match the source before it is copied. */
export async function prepareTwinnyBenchmarkFixture(archive, parent = os.tmpdir()) {
  if (!path.isAbsolute(archive.root || "") || !Array.isArray(archive.files) || !archive.files.length) {
    throw new Error("A Twinny reply-change archive with an absolute source root is required.");
  }
  const original = await snapshotUnityProject(archive.root, ["."]);
  const files = new Map();
  for (const entry of archive.files) {
    const relative = entry.path;
    if (typeof relative !== "string" || relative.includes("\\") || path.isAbsolute(relative) ||
        relative.split("/").some(component => !component || component === "." || component === "..") ||
        files.has(relative) || entry.status !== "modified" || typeof entry.before !== "string") {
      throw new Error("Only unique, relative modified files with recorded before content are supported.");
    }
    if (!original.files[relative] || original.files[relative].sha256 !== entry.afterHash) {
      throw new Error(`Source changed since the Twinny recording: ${relative}`);
    }
    files.set(relative, entry.before);
  }
  const fixture = await fs.mkdtemp(path.join(parent, "main-twinny-baseline-"));
  try {
    await fs.mkdir(path.join(fixture, "workspace"));
    const workspace = path.join(fixture, "workspace");
    for (const directory of original.directories) await fs.mkdir(path.join(workspace, directory), { recursive: true });
    for (const [relative, file] of Object.entries(original.files)) {
      const bytes = files.has(relative) ? Buffer.from(files.get(relative), "utf8") : Buffer.from(file.content, "base64");
      await fs.writeFile(path.join(workspace, relative), bytes, { mode: file.mode & 0o777 });
    }
    const before = await readBenchmarkWorkspaceFingerprint(workspace);
    const manifest = {
      workspace, replayedFiles: [...files.keys()], fileCount: Object.keys(before.files).length, sha256: before.sha256,
      evidence: "Recorded pre-edit bytes for touched files. Untouched files use the current source snapshot.",
    };
    await fs.writeFile(path.join(fixture, "manifest.json"), JSON.stringify({ ...manifest, files: before.files }, null, 2));
    return manifest;
  } catch (error) {
    await fs.rm(fixture, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    "main-log": { type: "string" }, "twinny-log": { type: "string" }, "omlx-log": { type: "string" },
    "main-run": { type: "string" }, "twinny-archive": { type: "string" },
  } });
  const read = async name => values[name] ? fs.readFile(values[name], "utf8") : "";
  if (values["twinny-archive"]) {
    const archive = JSON.parse(await read("twinny-archive"));
    console.log(JSON.stringify(await prepareTwinnyBenchmarkFixture(archive), null, 2));
    return;
  }
  if (!values["main-log"] && !values["twinny-log"]) {
    throw new Error("Provide --main-log, --twinny-log (optionally --omlx-log), or --twinny-archive.");
  }
  const [mainLog, twinnyLog, omlxLog] = await Promise.all([read("main-log"), read("twinny-log"), read("omlx-log")]);
  console.log(JSON.stringify({
    main: summarizeMainBenchmark(parseAgentRuntimeLog(mainLog), { runId: values["main-run"] }),
    twinny: summarizeTwinnyBenchmark(twinnyLog, omlxLog),
  }, null, 2));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
