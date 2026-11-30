import type { TurnAggregateV1 } from "./aggregate";
import { sha256Hex } from "../sha256";
import {
  areRuntimeV2SubagentWriteScopesDisjoint,
  RUNTIME_V2_SUBAGENT_MAX_SCOPE_PATHS,
  type RuntimeV2SubagentScopeCandidate,
} from "./subagents";

const proactiveSkipReasons = ["no_independent_scope", "no_parallel_capacity", "slots_in_use", "workspace_read_restricted", "insufficient_runway"] as const;
export type RuntimeV2ProactiveSkipReason = typeof proactiveSkipReasons[number];

export interface RuntimeV2OptionalDelegationScope extends RuntimeV2SubagentScopeCandidate {
  readonly proactiveKey: string;
  readonly primaryEvidence: readonly { readonly path: string; readonly id: string }[];
  readonly parentPaths: readonly string[];
}

export interface RuntimeV2DelegationSourceTarget {
  readonly path: string;
  readonly id: string;
  readonly version: string;
  readonly parentOnly?: true;
}

export type RuntimeV2ProactiveCollaboration =
  | { readonly candidate: RuntimeV2OptionalDelegationScope; readonly alternatives?: readonly RuntimeV2OptionalDelegationScope[] }
  | { readonly sourceTargets: readonly RuntimeV2DelegationSourceTarget[] }
  | { readonly reason: RuntimeV2ProactiveSkipReason };

function delegationScopes(value?: RuntimeV2ProactiveCollaboration): readonly RuntimeV2OptionalDelegationScope[] {
  return value && "candidate" in value ? [value.candidate, ...value.alternatives || []] : [];
}

export function runtimeV2DelegationRequiresProposal(preference: string | undefined, requirement: TurnAggregateV1["subagentRequirement"]): boolean {
  return requirement !== "required" && (preference === "preferred" || preference === "allowed" && requirement === "optional");
}

export function runtimeV2CanAdvertiseSubagentSpawn(payload: Readonly<Record<string, unknown>>): boolean {
  const requiresProposal = payload.collaborationRequiresProposal === true ||
    payload.collaborationRequiresProposal === undefined && payload.collaborationPreferred === true && payload.collaborationRequired !== true;
  return payload.collaborationAllowed === true && (!requiresProposal ||
    Array.isArray(payload.delegationHints) && payload.delegationHints.length > 0 ||
    Array.isArray(payload.delegationSourceTargets) && payload.delegationSourceTargets.length > 1);
}

export function runtimeV2DelegationHints(value?: RuntimeV2ProactiveCollaboration) {
  return delegationScopes(value).slice(0, 6).map(scope => ({
    taskKind: scope.taskKind,
    objective: scope.objective,
    primaryEvidence: scope.primaryEvidence,
    allowedPaths: scope.allowedPaths,
    parentPaths: scope.parentPaths,
  }));
}

function proposedList(value: unknown): readonly string[] {
  return typeof value === "string" ? [...new Set(value.split(/[,\n]/).map(item => item.trim()).filter(Boolean))] : [];
}

/** A pending call from an older request can only inherit its exact offered hint. */
function restoreLegacySourceProposal(input: {
  readonly state: TurnAggregateV1;
  readonly toolCallId?: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly targets: readonly RuntimeV2DelegationSourceTarget[];
}): Readonly<Record<string, unknown>> {
  const { state, toolCallId, args, targets } = input;
  if (!toolCallId || args.parent_paths !== undefined || typeof args.parent_work !== "string") return args;
  const runId = state.run?.identity.runId;
  const response = [...state.events].reverse().find(event => event.type === "provider.responded" &&
    event.run.runId === runId && event.result.toolCalls.some(call => call.id === toolCallId && call.name === "spawn_subagent"));
  if (response?.type !== "provider.responded") return args;
  const request = state.events.find(event => event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.kind === "request_model" && event.command.idempotencyKey === response.idempotencyKey);
  if (request?.type !== "command.scheduled" || request.command.payload.delegationSourceTargets !== undefined ||
      !Array.isArray(request.command.payload.delegationHints)) return args;

  const paths = proposedList(args.required_paths);
  const references = proposedList(args.evidence_refs);
  const allowed = proposedList(args.allowed_paths);
  const parentWork = args.parent_work;
  const hints = request.command.payload.delegationHints as ReturnType<typeof runtimeV2DelegationHints>;
  for (const hint of hints) {
    if (hint?.taskKind !== "review" || !Array.isArray(hint.primaryEvidence) || !Array.isArray(hint.allowedPaths) ||
        !Array.isArray(hint.parentPaths) || hint.primaryEvidence.length !== paths.length || references.length !== paths.length ||
        !allowed.every(path => hint.allowedPaths.includes(path))) continue;
    const parentPath = hint.parentPaths.find(path => typeof path === "string" && parentWork.includes(path) &&
      targets.some(target => target.path === path));
    if (!parentPath || !hint.primaryEvidence.every(evidence => evidence && paths.includes(evidence.path) &&
        (references.includes(evidence.id) || references.includes(evidence.path)) &&
        targets.some(target => target.path === evidence.path && target.id === evidence.id))) continue;
    return { ...args, parent_paths: parentPath, evidence_refs: hint.primaryEvidence.map(evidence => evidence.id).join("\n") };
  }
  return args;
}

function sourceDelegationProposal(input: {
  readonly state: TurnAggregateV1;
  readonly targets: readonly RuntimeV2DelegationSourceTarget[];
  readonly args: Readonly<Record<string, unknown>>;
  readonly paths: readonly string[];
  readonly allowed: readonly string[];
  readonly references: readonly string[];
}): Readonly<Record<string, unknown>> {
  const { state, args, paths, references } = input;
  const reject = (reason: string) => ({ optionalDelegationRejected: reason });
  const runId = state.run?.identity.runId;
  const parentPaths = proposedList(args.parent_paths);
  const allowed = input.allowed.length ? input.allowed : paths;
  const targets = new Map(input.targets.map(target => [target.path, target]));
  if (!runId || !parentPaths.length) return reject("incomplete_proposal");
  if (args.task_kind && args.task_kind !== "review") return reject("optional_requires_review_scope");
  if (allowed.length > RUNTIME_V2_SUBAGENT_MAX_SCOPE_PATHS || parentPaths.length > RUNTIME_V2_SUBAGENT_MAX_SCOPE_PATHS ||
      !paths.every(path => allowed.includes(path))) return reject("invalid_source_scope");
  if (!areRuntimeV2SubagentWriteScopesDisjoint(paths, parentPaths)) return reject("overlapping_parent_scope");
  const scoped = [...new Set([...allowed, ...parentPaths])].map(path => targets.get(path));
  const primary = [...paths].sort().map(path => targets.get(path));
  if (!scoped.every(target => target !== undefined) || !primary.every(target => target !== undefined) ||
      primary.length !== references.length || primary.some(target => target.parentOnly || !references.includes(target.id))) {
    return reject("source_evidence_mismatch");
  }
  const scopeVersion = primary.map(({ path, version }) => [path, version]);
  const scopeKey = `proactive-v2:review:${sha256Hex(JSON.stringify([["source_review"], scopeVersion]))}`;
  const proactiveKey = sha256Hex(JSON.stringify([runId, scopeKey]));
  const jobs = state.subagents.filter(job => job.parentRunId === runId);
  if (jobs.some(job => job.proactiveKey === proactiveKey || job.scopeKey === scopeKey) ||
      state.events.some(event => event.type === "command.scheduled" && event.run.runId === runId &&
        event.command.kind === "schedule_subagents" && event.command.payload.proactiveKey === proactiveKey)) {
    return reject("already_delegated");
  }
  if (jobs.some(job => (job.status === "queued" || job.status === "running") &&
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, [...allowed, ...parentPaths]))) {
    return reject("overlapping_scope");
  }
  return {
    proactiveKey,
    optionalSourceVersions: scoped.map(({ path, id, version }) => ({ path, id, version })),
    arguments: {
      ...args,
      allowed_paths: allowed.join("\n"),
      required_paths: paths.join("\n"),
      parent_paths: parentPaths.join("\n"),
      task_key: scopeKey,
      task_kind: "review",
      access_mode: "read",
    },
  };
}

/** A preferred turn may send a concrete proposal through spawn_subagent. The
 * decision binds its primary targets to a live, independent ledger scope. */
export function runtimeV2OptionalDelegationProposal(input: {
  readonly state: TurnAggregateV1;
  readonly collaboration?: RuntimeV2ProactiveCollaboration;
  readonly toolCallId?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
  const reject = (reason: string) => ({ optionalDelegationRejected: reason });
  if (!input.collaboration) return reject("no_independent_scope");
  if ("reason" in input.collaboration) return reject(input.collaboration.reason);
  const args = "sourceTargets" in input.collaboration
    ? restoreLegacySourceProposal({ state: input.state, toolCallId: input.toolCallId,
        args: input.arguments, targets: input.collaboration.sourceTargets })
    : input.arguments;
  const paths = proposedList(args.required_paths);
  const allowed = proposedList(args.allowed_paths);
  const references = proposedList(args.evidence_refs);
  const deliverable = typeof args.success_criteria === "string" ? args.success_criteria.trim() : "";
  const parentWork = typeof args.parent_work === "string" ? args.parent_work.trim() : "";
  if (!paths.length || !references.length || !deliverable || !parentWork ||
      typeof args.objective !== "string" || !args.objective.trim()) return reject("incomplete_proposal");
  if (args.access_mode === "write" || args.task_kind === "implement") return reject("optional_requires_read_scope");
  if ("sourceTargets" in input.collaboration) {
    return sourceDelegationProposal({ state: input.state, targets: input.collaboration.sourceTargets, args, paths, allowed, references });
  }
  const scope = delegationScopes(input.collaboration).find(candidate =>
    (!args.task_kind || args.task_kind === candidate.taskKind) && candidate.primaryEvidence.length === paths.length &&
    candidate.primaryEvidence.every(evidence => paths.includes(evidence.path) &&
      (references.includes(evidence.id) || references.includes(evidence.path))) &&
    references.every(ref => candidate.primaryEvidence.some(evidence => ref === evidence.id || ref === evidence.path)) &&
    allowed.every(path => candidate.allowedPaths.includes(path)) &&
    candidate.allowedPaths.length > 0);
  if (!scope || (allowed.length && !paths.every(path => allowed.includes(path)))) return reject("no_independent_scope");
  if (scope.parentPaths.length && !scope.parentPaths.some(path => parentWork.includes(path))) return reject("parent_work_not_in_scope");
  const jobs = input.state.subagents.filter(job => job.parentRunId === input.state.run?.identity.runId);
  if (jobs.some(job => job.proactiveKey === scope.proactiveKey || job.scopeKey === scope.scopeKey)) return reject("already_delegated");
  if (jobs.some(job => (job.status === "queued" || job.status === "running") &&
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, allowed.length ? allowed : paths))) return reject("overlapping_scope");
  return {
    proactiveKey: scope.proactiveKey,
    arguments: {
      ...args,
      task_key: scope.scopeKey,
      task_kind: scope.taskKind,
      objective: `${scope.objective}\nModel's requested deliverable: ${args.objective}`,
    },
  };
}

export function latestRuntimeV2ProactiveSkipReason(state: TurnAggregateV1 | null | undefined): RuntimeV2ProactiveSkipReason | undefined {
  if (!state?.run) return;
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index];
    if (event.type === "command.scheduled" && event.command.kind === "schedule_subagents" &&
        event.run.runId === state.run.identity.runId && typeof event.command.payload.proactiveKey === "string") return;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" && event.run.runId === state.run.identity.runId) {
      return proactiveSkipReasons.find(reason => reason === event.command.payload.proactiveSkipReason);
    }
  }
}
