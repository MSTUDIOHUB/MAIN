import {
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  runtimeV2SubagentFindingRef,
  runtimeV2SubagentHandoffRequiresChildCitations,
  runtimeV2SubagentModelHandle,
  type RuntimeV2Event,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { isRuntimeV2FileVersion } from "../../lib/runtime-v2/validationReceipt";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderAnchors";
import type { RuntimeV2ChildResult, RuntimeV2LiveExecutionState } from "./executionTypes";

/** Only evidence actually delivered by this child can back a short reference. */
export function runtimeV2SubagentFindingLabel(
  prefix: string | undefined,
  index: number,
  evidenceIds: readonly string[],
  delivered: ReadonlySet<string>,
): string {
  return prefix && evidenceIds.some(id => delivered.has(id))
    ? `[${runtimeV2SubagentFindingRef(prefix, index)}] `
    : "";
}

/** Build both model views from the same evidence set and original report order. */
export function recordRuntimeV2JoinedChildAnchor(
  live: RuntimeV2LiveExecutionState,
  result: RuntimeV2ChildResult,
  reportOnly = false,
  prefix?: string,
) {
  const { job } = result;
  const contextEntryId = `child:${job.id}`;
  const proposed = runtimeV2SubagentHandoffRequiresChildCitations(job);
  const automaticReview = job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
  const findings = result.status === "completed" ? result.report?.findings ?? [] : [];
  const cited = new Set(findings.flatMap(finding => finding.evidenceIds));
  const deliveredIds = new Set(result.evidence.map(item => item.id).filter(id => !proposed || cited.has(id)));
  const evidenceIds = [...deliveredIds];
  const status = `Status: ${result.status} (${job.accessMode === "write" ? "implementation" : "read-only report"})`;
  // Children describe their staging view. Only the parent publishes
  // mutation receipts, after writeback and readback. Replay the same fact.
  const written = job.taskKind === "implement" && job.accessMode === "write" &&
    result.status === "completed" && !result.stagedMutations?.length
    ? result.evidence.filter(item => deliveredIds.has(item.id) && item.kind === "mutation" &&
      isRuntimeV2FileVersion(item.version)).map(item => item.target) : [];
  const receipt = written.length
    ? `Parent verified the workspace change at join (${job.implementationOperation}): ${JSON.stringify(written)}.`
    : "";
  const header = [`Handle: ${runtimeV2SubagentModelHandle(job)}`, status, receipt].filter(Boolean);
  if (proposed && !evidenceIds.length) {
    return { contextEntryId, evidenceIds, delivered: false, citationPrefix: undefined, toolContent: header.join("\n") };
  }

  const labels: string[] = [];
  let blocking = false;
  const lines = findings.flatMap((finding, index) => {
    const label = runtimeV2SubagentFindingLabel(prefix, index, finding.evidenceIds, deliveredIds);
    const ids = finding.evidenceIds.filter(id => deliveredIds.has(id));
    if (proposed && !ids.length) return [];
    if (!label && job.taskKind !== "review" && !proposed) return [];
    if (label) labels.push(label.trim());
    const severity = automaticReview ? "advisory" :
      finding.severity || (/\[BLOCKING\]/i.test(finding.statement) ? "blocking" : "advisory");
    const findingId = finding.id?.trim() || `${job.id}:f${index + 1}`;
    const review = !reportOnly && job.taskKind === "review";
    if (review && severity === "blocking") blocking = true;
    const resolution = review ? `finding_id=${findingId} ` : "";
    const refs = !reportOnly && !label && ids.length ? ` (evidence: ${ids.join(", ")})` : "";
    return [`- ${label}${resolution}[${severity.toUpperCase()}] ${finding.statement}${refs}`];
  });
  const citationPrefix = labels.length ? prefix : undefined;
  const citation = !citationPrefix && !reportOnly && evidenceIds.length
    ? "When relying on a child fact, explicitly cite its exact evidence id in the next structured action or final answer."
    : "";
  const details = [
    ...(!citationPrefix ? [`Evidence ids: ${evidenceIds.join(", ") || "none"}`] : []),
    ...(!proposed && !(reportOnly && citationPrefix)
      ? [`${receipt ? "Child report before join" : "Report"}: ${result.summary}`] : []),
    ...(lines.length ? ["Findings:", ...lines] : []),
    citation,
  ].filter(Boolean);
  const content = [
    `Scope: ${job.scopeKey} (${job.allowedPaths.join(", ")})`,
    status,
    receipt,
    ...details,
    reportOnly && lines.length
      ? "Verify material findings with available read-only tools as needed. Give exact locations, severity and evidence for confirmed issues. Identify uncertainty and describe possible changes as recommendations."
      : blocking
      ? "Action required: independently verify each [BLOCKING] finding against current source/validation rather than agreeing blindly; repair confirmed defects within authorized scope (repaired), or refute false positives with concrete evidence (falsified), and settle every blocking finding with resolve_review_finding using its original finding_id."
      : "",
  ].filter(Boolean).join("\n");
  upsertRuntimeV2ContextAnchor(live, { key: contextEntryId, content });
  const delivered = live.messages.some(message => message.role === "system" &&
    message.content === `[runtime-v2 context: ${contextEntryId}]\n${content}`);
  return {
    contextEntryId, evidenceIds, delivered,
    citationPrefix: delivered ? citationPrefix : undefined,
    toolContent: delivered && citationPrefix
      ? [...header, `Findings in the child report: ${labels.join(" ")}`].join("\n")
      : [...header, ...details].join("\n"),
  };
}

/** Rebuild only committed current-Run deliveries. Never assign a prefix on replay. */
export function runtimeV2ChildHistoryRestorer(
  live: RuntimeV2LiveExecutionState,
  aggregate: TurnAggregateV1,
) {
  const completions = new Map<string, Extract<RuntimeV2Event, { type: "subagent.completed" }>>();
  return (event: RuntimeV2Event) => {
    if (event.type !== "subagent.completed" && event.type !== "subagent.handoff_delivered") return;
    if (event.run.runId !== aggregate.run?.identity.runId) return;
    if (event.type === "subagent.completed") {
      completions.set(event.jobId, event);
      return;
    }
    const job = aggregate.subagents.find(candidate => candidate.id === event.jobId);
    const completion = completions.get(event.jobId);
    if (!job || !completion) return;
    const ids = new Set(event.evidenceIds);
    recordRuntimeV2JoinedChildAnchor(live, {
      job, status: completion.status, summary: completion.summary, report: completion.report ?? null,
      inheritedEvidence: completion.inheritedEvidence ?? [],
      evidence: completion.evidence.filter(item => ids.has(item.id)),
    }, aggregate.strategy === "analyze", event.citationPrefix);
  };
}
