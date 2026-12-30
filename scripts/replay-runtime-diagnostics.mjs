// Re-encode only this turn's info payloads in memory. Preserve unrelated
// lines, timestamps, warning bodies and native stream markers verbatim.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { analyzeAgentRuntimeLog, parseAgentRuntimeLog, parseAgentRuntimeLogLine } from "./analyze-agent-runtime-log.mjs";
import { replayExecutionProgress } from "./replay-execution-progress.mjs";
import { replaySourceReuse } from "./replay-source-reuse.mjs";

export function compareRuntimeLogs(text, run, load) {
  const filter = load("src/lib/runtimeDebugLog.ts").createRuntimeDebugLogFilter();
  let beforeBytes = 0, savedBytes = 0, unchangedWarnings = 0;
  const savings = {};
  const compact = text.split(/(?<=\n)/u).map(line => {
    const row = parseAgentRuntimeLogLine(line.trimEnd());
    if (row?.payload.runId !== run) return line;
    beforeBytes += Buffer.byteLength(line);
    if (row.level !== "info") {
      if (row.level === "warn" || row.level === "error") unchangedWarnings++;
      return line;
    }
    const event = row.event.replace(/^store\./, "");
    const data = filter(event, row.payload);
    if (data === row.payload || isDeepStrictEqual(data, row.payload)) return line;
    const updated = line.replace(/\{.*\}(?=\s*$)/u, () => JSON.stringify(data));
    assert.ok(isDeepStrictEqual(parseAgentRuntimeLogLine(updated.trimEnd()), { ...row, payload: data }), "Invalid filtered JSON");
    const bytes = Buffer.byteLength(line) - Buffer.byteLength(updated);
    savings[event] = (savings[event] ?? 0) + bytes;
    savedBytes += bytes;
    return updated;
  }).join("");
  const initial = analyzeAgentRuntimeLog(text);
  assert.ok(isDeepStrictEqual(initial, analyzeAgentRuntimeLog(compact)), "Runtime analysis changed after filtering");
  const select = raw => parseAgentRuntimeLog(raw).filter(r => r.payload.runId === run);
  const original = select(text), rows = select(compact);
  assert.ok(original.length && original.length === rows.length, "Missing run or lost events");
  assert.ok(isDeepStrictEqual(original, rows), "A log event did not round trip");
  const report = initial.runs.find(r => r.runId === run);
  const steps = report.contextAudit?.steps ?? [];
  return { rows, metrics: {
    records: rows.length, unchangedWarnings, beforeBytes, afterBytes: beforeBytes - savedBytes, savedBytes,
    savedPercent: Number((100 * savedBytes / beforeBytes).toFixed(2)), savings, eventsEqual: true, analysisEqual: true,
    compaction: {
      originalMarkers: original.filter(r => r.event === "store.runtime_v2_provider_context_audit" &&
        r.payload.prefixChanges?.includes("compaction")).length,
      correctedMarkers: steps.filter(s => s.prefixChanges.includes("compaction")).length,
      budget: report.budgetCompactions, invalidated: report.invalidatedCompactions, reused: report.stickyReuses,
      underBudget: report.underBudget, retryWithoutDisposition: steps.filter(s => s.disposition === "retry").length,
    },
    requests: { logical: report.providerRequests, physical: steps.length, settled: steps.filter(s => s.settled).length,
      elapsedKnown: steps.filter(s => s.elapsedMs != null).length, firstModelKnown: steps.filter(s => s.firstModelMs != null).length,
      reasoningRetries: report.reasoningRetryDispatches },
    feedback: report.feedback,
  } };
}

export async function verifyRuntimeDiagnostics(text, baseline, input) {
  const { rows, metrics } = compareRuntimeLogs(text, baseline.run, input.load);
  const samples = [], source = [];
  if (baseline.progress) {
    const after = replayExecutionProgress({ ...input, rows, onProgress: item => samples.push(item) });
    assert.ok(isDeepStrictEqual(baseline.progress, after), "Execution replay changed after filtering");
    metrics.progressEqual = true;
    metrics.reconstructedPressure = { samples: samples.length,
      longestGap: samples.filter(s => s.sinceEvidenceMs != null).sort((a, b) => b.sinceEvidenceMs - a.sinceEvidenceMs)[0] };
  }
  if (baseline.sourceReuse) {
    const after = await replaySourceReuse({ ...input, rows, onSource: item => source.push(item) });
    assert.ok(isDeepStrictEqual(baseline.sourceReuse, after), "Source replay changed after filtering");
    metrics.sourceEqual = true;
    metrics.reconstructedSource = source;
  }
  const { aggregate, feedbackBlocks, load } = input;
  const { turnId, sessionKey } = aggregate.run.identity;
  const history = load("src/lib/capsuleModelFeedback.ts").collectTurnModelFeedbackHistory({
    blocks: feedbackBlocks, aggregate, sessionKey, displayTurnId: turnId, logicalTurnId: turnId, language: "zh",
  });
  const feedback = load("src/lib/capsuleFeedbackDiagnostic.ts").capsuleFeedbackDiagnostic(aggregate, history, turnId, sessionKey);
  if (feedback) {
    const { turnId: _, runId: __, ...snapshot } = feedback;
    metrics.reconstructedCapsule = snapshot;
    if (baseline.progress) assert.equal(snapshot.historyItems, baseline.progress.capsule.modelFeedback);
  }
  return metrics;
}
