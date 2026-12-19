import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import type { RuntimeV2EventDraft } from "./events";
import {
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  type RuntimeV2RunIdentity,
  type RuntimeV2SubagentHandoffApplicationSource,
  type RuntimeV2SubagentJob,
} from "./contracts";
import { explicitlyReferencesEvidenceId } from "./subagentReport";

type HandoffDeliveredEvent = Extract<
  RuntimeV2Event,
  { type: "subagent.handoff_delivered" }
>;
type HandoffAppliedEvent = Extract<
  RuntimeV2Event,
  { type: "subagent.handoff_applied" }
>;
type HandoffAppliedDraft = Extract<RuntimeV2EventDraft, { type: "subagent.handoff_applied" }>;

export function runtimeV2SubagentHandoffRequiresChildCitations(job: RuntimeV2SubagentJob): boolean {
  return !!job.proactiveKey && (!!job.sourceToolCallId || job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN);
}

/** The append-only parent schedule fixes names before any child finishes.
 * Failed jobs keep their slot, including across later dispatch batches. */
export function runtimeV2SubagentCitationPrefix(
  jobs: readonly RuntimeV2SubagentJob[],
  job: RuntimeV2SubagentJob,
): string | undefined {
  let ordinal = 0;
  for (const candidate of jobs) {
    if (candidate.parentRunId !== job.parentRunId) continue;
    ordinal++;
    if (candidate.id !== job.id) continue;
    let prefix = "";
    while (ordinal > 0) {
      ordinal--;
      prefix = String.fromCharCode(65 + ordinal % 26) + prefix;
      ordinal = Math.floor(ordinal / 26);
    }
    return prefix;
  }
  return undefined;
}

/** Always use the original, unfiltered report index. */
export function runtimeV2SubagentFindingRef(prefix: string, index: number): string {
  return `${prefix}.F${index + 1}`;
}

function boundedEvidenceIds(
  values: readonly string[],
): readonly string[] {
  return [...new Set(values
    .map((value) => String(value || "").trim().slice(0, 512))
    .filter(Boolean))];
}

function normalizedEvidenceIds(
  evidenceIds: readonly string[],
): readonly string[] | null {
  if (!Array.isArray(evidenceIds)) return null;
  const normalized = evidenceIds.map((id) =>
    typeof id === "string" ? id.trim() : ""
  );
  if (
    normalized.some((id) => !id || id.length > 512) ||
    new Set(normalized).size !== normalized.length
  ) {
    return null;
  }
  return normalized;
}

function sameEvidenceIdSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length &&
    left.every((id) => right.includes(id));
}

function sameRun(
  left: RuntimeV2RunIdentity,
  right: RuntimeV2RunIdentity,
): boolean {
  return left.sessionKey === right.sessionKey &&
    left.sessionEpoch === right.sessionEpoch &&
    left.turnId === right.turnId &&
    left.runId === right.runId &&
    left.parentRunId === right.parentRunId &&
    left.attemptId === right.attemptId;
}

function scalarStrings(
  value: unknown,
  depth = 0,
): readonly string[] {
  if (depth > 8 || value === null || value === undefined) return [];
  if (typeof value === "string") return [value];
  if (
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return [String(value)];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => scalarStrings(entry, depth + 1));
  }
  if (typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>)
    .flatMap((entry) => scalarStrings(entry, depth + 1));
}

export function runtimeV2SubagentHandoffApplicationSource(
  event: RuntimeV2Event,
): RuntimeV2SubagentHandoffApplicationSource | null {
  if (event.type === "provider.responded") return "provider_result";
  if (event.type === "work_plan.sealed") return "work_plan";
  if (event.type === "command.scheduled") {
    return event.command.kind === "finalize_turn" ? "final" : "command";
  }
  if (
    event.type === "projection.published" &&
    event.audience === "final"
  ) {
    return "final";
  }
  return null;
}

function referenceValues(event: RuntimeV2Event): readonly string[] {
  if (event.type === "provider.responded") {
    return [
      ...scalarStrings(event.result.visibleText),
      ...scalarStrings(event.result.commentary),
      ...event.result.toolCalls.flatMap((call) =>
        scalarStrings(call.arguments)
      ),
    ];
  }
  if (event.type === "command.scheduled") {
    if (event.command.kind === "request_model") return [];
    if (event.command.kind === "finalize_turn") {
      return scalarStrings({
        finalMarkdown: event.command.payload.finalMarkdown,
        resultReason: event.command.payload.resultReason,
      });
    }
    return scalarStrings(event.command.payload.arguments);
  }
  if (event.type === "work_plan.sealed") {
    return [
      ...event.sealedPlan.draft.findings.flatMap((finding) => finding.basis),
      ...event.sealedPlan.draft.steps.flatMap((step) => step.basis),
    ];
  }
  if (
    event.type === "projection.published" &&
    event.audience === "final"
  ) {
    return [event.projection.markdown];
  }
  return [];
}

/**
 * Canonical references remain valid for old checkpoints and structured
 * WorkPlan basis. The short form needs an explicit delivery and report.
 */
export function referencedRuntimeV2SubagentEvidenceIds(input: {
  readonly sourceEvent: RuntimeV2Event;
  readonly evidenceIds: readonly string[];
}): readonly string[] {
  if (!runtimeV2SubagentHandoffApplicationSource(input.sourceEvent)) {
    return [];
  }
  return referencedIds(referenceValues(input.sourceEvent), input.evidenceIds);
}

function referencedIds(values: readonly string[], evidenceIds: readonly string[]) {
  return boundedEvidenceIds(evidenceIds).filter((evidenceId) =>
    values.some((value) => explicitlyReferencesEvidenceId(value, evidenceId))
  );
}

/** Exclude identifier extensions, ranges and truncated tokens. Sentence
 * punctuation, Markdown delimiters and adjacent CJK text are boundaries. */
function shortReferences(values: readonly string[]): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const value of values) {
    for (const match of value.matchAll(/(?<![A-Za-z0-9_.:/~…–—-])[A-Z]+\.F[1-9]\d*(?![A-Za-z0-9_/~…–—-]|[.:][.A-Za-z0-9_])/g)) {
      refs.add(match[0]);
    }
  }
  return refs;
}

/** Derive the same receipts on live append and replay. A new finding may
 * cite evidence used earlier by another finding. Repeating the same finding
 * in the final command or projection never creates another receipt. */
export function runtimeV2SubagentHandoffApplicationDrafts(input: {
  readonly state: TurnAggregateV1;
  readonly sourceEvent: RuntimeV2Event;
}): readonly HandoffAppliedDraft[] {
  const { state, sourceEvent } = input;
  const source = runtimeV2SubagentHandoffApplicationSource(sourceEvent);
  if (!source || !state.run || !("run" in sourceEvent) ||
      !sameRun(state.run.identity, sourceEvent.run)) return [];
  // An approved plan continues in the same Turn with strategy "plan".
  // Planning responses remain drafts even if replayed after approval.
  if (state.strategy === "plan" && source !== "work_plan" &&
      (state.workPlan?.status !== "approved" || !state.events.some(event =>
        event.type === "work_plan.approved" && event.sequence < sourceEvent.sequence
      ))) return [];
  const deliveries: HandoffDeliveredEvent[] = [];
  const applied = new Map<string, { ids: Set<string>; refs: Set<string> }>();
  for (const event of state.events) {
    if (event.type === "subagent.handoff_delivered" && event.sequence < sourceEvent.sequence &&
        sameRun(event.run, sourceEvent.run)) deliveries.push(event);
    if (event.type !== "subagent.handoff_applied") continue;
    const used = applied.get(event.jobId) || { ids: new Set<string>(), refs: new Set<string>() };
    for (const id of event.evidenceIds) used.ids.add(id);
    for (const ref of event.findingRefs || []) used.refs.add(ref);
    applied.set(event.jobId, used);
  }
  if (!deliveries.length) return [];
  const values = referenceValues(sourceEvent);
  if (!values.length) return [];
  const refs = source === "work_plan" ? new Set<string>() : shortReferences(values);
  const drafts: HandoffAppliedDraft[] = [];
  for (const delivery of deliveries) {
    const used = applied.get(delivery.jobId);
    const ids = new Set(referencedIds(values, delivery.evidenceIds).filter(id => !used?.ids.has(id)));
    const findingRefs: string[] = [];
    const prefix = delivery.citationPrefix;
    if (prefix && refs.size) {
      const job = state.subagents.find(item => item.id === delivery.jobId);
      const delivered = new Set(delivery.evidenceIds);
      job?.report?.findings.forEach((finding, index) => {
        const ref = runtimeV2SubagentFindingRef(prefix, index);
        if (!refs.has(ref) || used?.refs.has(ref)) return;
        const owned = finding.evidenceIds.filter(id => delivered.has(id));
        if (!owned.length) return;
        findingRefs.push(ref);
        for (const id of owned) ids.add(id);
      });
    }
    if (!ids.size) continue;
    drafts.push({
      type: "subagent.handoff_applied",
      run: state.run.identity,
      jobId: delivery.jobId,
      evidenceIds: [...ids],
      ...(findingRefs.length ? { findingRefs } : {}),
      sourceEventId: sourceEvent.eventId,
      source,
    });
  }
  return drafts;
}

export function isValidRuntimeV2SubagentHandoffDelivery(input: {
  readonly state: TurnAggregateV1;
  readonly event: HandoffDeliveredEvent;
}): boolean {
  const { state, event } = input;
  const job = state.subagents.find((candidate) =>
    candidate.id === event.jobId
  );
  const completion = [...state.events].reverse().find((candidate) =>
    candidate.type === "subagent.completed" &&
    candidate.jobId === event.jobId
  );
  const evidenceIds = normalizedEvidenceIds(event.evidenceIds);
  const completionEvidenceIds = completion?.type === "subagent.completed"
    ? completion.evidence.map((evidence) => evidence.id)
    : [];
  const citedEvidenceIds = completion?.type === "subagent.completed" && completion.status === "completed"
    ? completion.report?.findings.flatMap(finding => finding.evidenceIds) || [] : [];
  return Boolean(
    job &&
    completion &&
    evidenceIds &&
    (event.citationPrefix === undefined || (
      event.citationPrefix === runtimeV2SubagentCitationPrefix(state.subagents, job) &&
      state.run && sameRun(event.run, state.run.identity) &&
      job.parentRunId === event.run.runId &&
      completion.type === "subagent.completed" && completion.status === "completed" &&
      evidenceIds.some(id => citedEvidenceIds.includes(id))
    )) &&
    event.contextEntryId === `child:${event.jobId}` &&
    (runtimeV2SubagentHandoffRequiresChildCitations(job)
      ? evidenceIds.length > 0 && evidenceIds.every(id => completionEvidenceIds.includes(id) && citedEvidenceIds.includes(id))
      : sameEvidenceIdSet(evidenceIds, completionEvidenceIds)) &&
    !state.events.some((candidate) =>
      candidate.type === "subagent.handoff_delivered" &&
      candidate.jobId === event.jobId
    )
  );
}

export function isValidRuntimeV2SubagentHandoffApplication(input: {
  readonly state: TurnAggregateV1;
  readonly event: HandoffAppliedEvent;
}): boolean {
  const { state, event } = input;
  const sourceEvent = state.events.find(candidate => candidate.eventId === event.sourceEventId);
  const ids = normalizedEvidenceIds(event.evidenceIds);
  if (!sourceEvent || !ids?.length || !state.run || !sameRun(state.run.identity, event.run) ||
      state.events.some(candidate => candidate.type === "subagent.handoff_applied" &&
        candidate.jobId === event.jobId && candidate.sourceEventId === event.sourceEventId)) return false;
  const expected = runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent })
    .find(draft => draft.jobId === event.jobId);
  if (!expected || expected.source !== event.source || !sameEvidenceIdSet(ids, expected.evidenceIds)) return false;
  if (!expected.findingRefs) return event.findingRefs === undefined;
  return Array.isArray(event.findingRefs) &&
    sameEvidenceIdSet(expected.findingRefs, event.findingRefs);
}
