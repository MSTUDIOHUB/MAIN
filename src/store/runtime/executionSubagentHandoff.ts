import {
  isRuntimeV2AdvisoryDirectReviewJob,
  runtimeV2InheritedSubagentAdvice,
  runtimeV2SubagentFindingRef,
  runtimeV2SubagentHandoffRequiresChildCitations,
  runtimeV2SubagentModelHandle,
  runtimeV2JobMatchesSchedule,
  type RuntimeV2Command,
  type RuntimeV2Event,
  type RuntimeV2SubagentJob,
  type TurnAggregateV1,
} from "../../lib/runtime";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { isRuntimeV2FileVersion } from "../../lib/runtime/validationReceipt";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderAnchors";
import type { RuntimeV2ChildResult, RuntimeV2LiveExecutionState } from "./executionTypes";

export function startedSubagentReceipt(jobs: readonly RuntimeV2SubagentJob[]): string {
  return [
    "SUBAGENT_STARTED",
    ...jobs.map(job => JSON.stringify({
      subagent_ids: runtimeV2SubagentModelHandle(job),
      access: job.accessMode === "write"
        ? "staged edit, pending review at join" : "read-only report, parent handles file changes",
    })),
  ].join("\n");
}

export function deferredSubagentWaitReceipt(parentTask: unknown): string {
  return [
    "SUBAGENT_WAIT_DEFERRED",
    `Child work continues. Consider ${JSON.stringify(parentTask)} if independent and in scope.`,
    "Reuse evidence. Avoid duplicate reads and delegation. Finished reports are collected automatically.",
    "If still blocked on active work, call wait_subagents again with the same IDs and dependency. No other action is required.",
  ].join("\n");
}

/** Restore the call/result pair only for a completed scheduler command.
 * The separate handoff event remains the sole source of child findings. */
export function restoredSubagentReceipt(
  aggregate: TurnAggregateV1,
  command: RuntimeV2Command | undefined,
  completedEvent?: Extract<RuntimeV2Event, { type: "command.completed" }>,
): readonly [string, string] | undefined {
  if (command?.kind !== "schedule_subagents" && command?.kind !== "join_subagents") return;
  if (!aggregate.run || !isSameCanonicalRunIdentity(command.run, aggregate.run.identity)) return;
  const { toolCallId, deferredJobIds, parentTask, jobIds } = command.payload;
  if (typeof toolCallId !== "string" || !toolCallId) return;
  if (command.kind === "schedule_subagents") {
    const jobs = aggregate.subagents.filter(job => runtimeV2JobMatchesSchedule(job, command));
    return jobs.length ? [toolCallId, startedSubagentReceipt(jobs)] : undefined;
  }
  if (Array.isArray(deferredJobIds) && deferredJobIds.length && parentTask) {
    return [toolCallId, deferredSubagentWaitReceipt(parentTask)];
  }
  if (!Array.isArray(jobIds) || !jobIds.length) return;
  const jobsById = new Map(
    aggregate.subagents
      .filter(job => job.parentRunId === command.run.runId)
      .map(job => [job.id, job] as const),
  );
  let settledJobs: RuntimeV2SubagentJob[];
  let remainingActiveJobs: RuntimeV2SubagentJob[] = [];
  if (Array.isArray(completedEvent?.settledJobIds)) {
    settledJobs = completedEvent.settledJobIds
      .map(id => jobsById.get(id))
      .filter((job): job is RuntimeV2SubagentJob => Boolean(job));
    remainingActiveJobs = (completedEvent.remainingActiveJobIds ?? [])
      .map(id => jobsById.get(id))
      .filter((job): job is RuntimeV2SubagentJob => Boolean(job));
    if (!settledJobs.length) return;
  } else if (completedEvent && Number.isFinite(completedEvent.sequence)) {
    const completedIndex = aggregate.events.indexOf(completedEvent);
    let batchEndSeq = completedEvent.sequence;
    if (completedIndex >= 0) {
      for (let index = completedIndex + 1; index < aggregate.events.length; index += 1) {
        const candidate = aggregate.events[index]!;
        if (candidate.type === "command.scheduled" || candidate.type === "command.completed") break;
        batchEndSeq = candidate.sequence;
      }
    }
    const statusAtBoundary = new Map<string, RuntimeV2SubagentJob["status"]>();
    for (const event of aggregate.events) {
      if (event.sequence > batchEndSeq) break;
      if (
        event.type === "subagent.completed" &&
        event.run.runId === command.run.runId &&
        jobIds.includes(event.jobId)
      ) {
        statusAtBoundary.set(event.jobId, event.status);
      }
    }
    settledJobs = jobIds
      .filter(id => statusAtBoundary.has(id))
      .map(id => {
        const job = jobsById.get(id);
        return job ? { ...job, status: statusAtBoundary.get(id)! } : undefined;
      })
      .filter((job): job is RuntimeV2SubagentJob => Boolean(job));
    if (command.payload.waitMode === "any") {
      if (!settledJobs.length) return;
      remainingActiveJobs = jobIds
        .filter(id => !statusAtBoundary.has(id))
        .map(id => jobsById.get(id))
        .filter((job): job is RuntimeV2SubagentJob => Boolean(job));
    } else if (settledJobs.length !== jobIds.length) {
      return;
    }
  } else {
    settledJobs = aggregate.subagents.filter(job => job.parentRunId === command.run.runId &&
      jobIds.includes(job.id) && job.status !== "queued" && job.status !== "running");
    if (!(command.payload.waitMode === "any" ? settledJobs.length > 0 : settledJobs.length === jobIds.length)) {
      return;
    }
  }
  const lines = [
    "SUBAGENT_RESULTS",
    ...settledJobs.map(job => `Handle: ${runtimeV2SubagentModelHandle(job)}\nStatus: ${job.status}`),
    ...(remainingActiveJobs.length > 0
      ? [
          `Still running in background (${remainingActiveJobs.length}): ${remainingActiveJobs
            .map(job => `${runtimeV2SubagentModelHandle(job)}${job.allowedPaths.length ? ` [${job.allowedPaths.join(", ")}]` : ""}`)
            .join(", ")}. Continue independent work or call wait_subagents when ready.`,
        ]
      : []),
  ];
  return [toolCallId, lines.join("\n")];
}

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
  result: RuntimeV2ChildResult & { readonly sequence?: number },
  reportOnly = false,
  prefix?: string,
  aggregate?: TurnAggregateV1 | null,
) {
  const { job } = result;
  const contextEntryId = `child:${job.id}`;
  const proposed = runtimeV2SubagentHandoffRequiresChildCitations(job);
  const advice = proposed && aggregate && result.inheritedEvidence.length
    ? runtimeV2InheritedSubagentAdvice(aggregate, job, result) : [];
  const automaticReview = isRuntimeV2AdvisoryDirectReviewJob(job);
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
  const remaining = written.length ? job.allowedPaths.filter(path => !written.includes(path)) : [];
  const receipt = written.length ? [
    `Parent verified the workspace change at join (${job.implementationOperation}): ${JSON.stringify(written)}.`,
    remaining.length
      ? `No child commit for ${JSON.stringify(remaining)}. The parent must assess the remaining targets before concluding.`
      : "",
  ].filter(Boolean).join("\n") : "";
  const header = [`Handle: ${runtimeV2SubagentModelHandle(job)}`, status, receipt].filter(Boolean);
  if (proposed && !evidenceIds.length && !advice.length) {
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
    ...(advice.length ? ["Advisory only, based on existing parent evidence. No new child evidence or validation.",
      ...advice.map(item => `- ${item.statement}`)] : []),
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
      sequence: completion.sequence,
    }, aggregate.strategy === "analyze", event.citationPrefix, aggregate);
  };
}
