import type { RuntimeV2CheckpointV4 } from "./runtime-v2/checkpoint";
import {
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  type RuntimeV2EvidenceReference,
  type RuntimeV2SubagentJob,
} from "./runtime-v2/contracts";
import type { RuntimeV2Event } from "./runtime-v2/events";
import { runtimeV2SubagentFindingRef } from "./runtime-v2/subagentHandoff";
import type { SubagentFinding, SubagentRunRecord } from "./subagents";

// Ordinary child receipts mix file observations, directory listings and other
// tool targets. Keep only scoped file targets, never the assignment itself.
function observedFile(item: RuntimeV2EvidenceReference, job: RuntimeV2SubagentJob): string | undefined {
  if (item.kind !== "source" && item.kind !== "mutation" && item.kind !== "subagent") return;
  const path = item.target.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.length > 1024 || /[\x00-\x1f"<>:*?|{}`]/.test(path) ||
      path.split("/").some(part => !part || part === "." || part === "..")) return;
  const exact = job.allowedPaths.includes(path);
  if (!exact && !job.allowedPaths.some(root => root === "." || path.startsWith(root + "/"))) return;
  if (item.kind === "subagent" && (
    item.version?.startsWith("staged:") ||
    (job.taskKind === "validate" && !exact) ||
    !/\.[^\s/.]+$/.test(path)
  )) return;
  return path;
}

/** The canonical checkpoint already owns the entire report. Derive panel
 * details locally so neither the report nor its findings enter the UI log. */
export function projectSubagentFindings(record: SubagentRunRecord, checkpoint: RuntimeV2CheckpointV4): void {
  if (!record.returnedCount || !record.runId || !record.parentRunId ||
      checkpoint.owner?.sessionKey !== record.threadId || checkpoint.owner.turnId !== record.parentTurnId ||
      !checkpoint.events?.length) return;

  let job: RuntimeV2SubagentJob | undefined;
  let completed: Extract<RuntimeV2Event, { type: "subagent.completed" }> | undefined;
  const files = new Map<string, string>();
  const observed = new Set<string>();
  for (const event of checkpoint.events) {
    if (event.type !== "subagents.scheduled" && event.type !== "subagent.completed" &&
        event.type !== "subagent.handoff_delivered") continue;
    if (event.run?.runId !== record.parentRunId || event.run.turnId !== record.parentTurnId ||
        event.run.sessionKey !== record.threadId || event.run.sessionEpoch !== checkpoint.owner.sessionEpoch) continue;
    if (event.type === "subagents.scheduled") {
      job ??= event.jobs.find(child => child.id === record.id && child.run?.runId === record.runId &&
        child.parentRunId === record.parentRunId);
      continue;
    }
    if (!job || event.jobId !== record.id) continue;
    if (event.type === "subagent.completed") {
      completed = event;
      for (const item of event.evidence) {
        const path = observedFile(item, job);
        if (!path) continue;
        files.set(item.id, path);
        if (item.kind !== "mutation") observed.add(path);
      }
      record.readPaths = [...observed];
      continue;
    }
    if (!record.deliveredCount || completed?.status !== "completed" || !completed.report) continue;
    const delivered = new Set(event.evidenceIds);
    const findings: SubagentFinding[] = [];
    for (const [index, finding] of completed.report.findings.entries()) {
      const ids = finding.evidenceIds.filter(id => delivered.has(id));
      if (!ids.length) continue;
      const severity = job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN ? "advisory" : finding.severity;
      findings.push({
        ...(event.citationPrefix ? { ref: runtimeV2SubagentFindingRef(event.citationPrefix, index) } : {}),
        statement: finding.statement,
        ...(severity ? { severity } : {}),
        paths: [...new Set(ids.flatMap(id => files.get(id) ?? []))],
      });
    }
    record.findings = findings;
    return;
  }
}
