import type { TurnAggregateV1 } from "./aggregate";
import { sha256Hex } from "../sha256";
import { normalizeSubagentLists } from "../toolCallNormalization";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import { RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN, type RuntimeV2Command, type RuntimeV2EvidenceReference } from "./contracts";
import { deriveRuntimeV2ExecutionContractRevisions } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { optionalImplementationScope } from "./planSubagentAuthorization";
import { comparableMutationVersion, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import {
  areRuntimeV2SubagentWriteScopesDisjoint,
  runtimeV2SubagentScopeFits,
  type RuntimeV2SubagentScopeCandidate,
} from "./subagents";

const proactiveSkipReasons = ["no_independent_scope", "no_parallel_capacity", "slots_in_use", "workspace_read_restricted", "insufficient_runway"] as const;
export type RuntimeV2ProactiveSkipReason = typeof proactiveSkipReasons[number];

export interface RuntimeV2OptionalDelegationScope extends RuntimeV2SubagentScopeCandidate {
  readonly proactiveKey: string;
  readonly primaryEvidence: readonly { readonly path: string; readonly id: string }[];
  readonly parentPaths: readonly string[];
  readonly directContractReview?: RuntimeV2DirectContractReviewProof;
  /** Content proofs for runtime-owned investigations, including supporting files. */
  readonly reviewVersions?: readonly { readonly path: string; readonly version: string }[];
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

export interface RuntimeV2DirectContractReviewProof {
  readonly contractRevision: number;
  readonly target: string;
  readonly version: string;
  readonly evidenceId: string;
  readonly parentTarget: string;
}

type RuntimeV2DirectContractReview = {
  readonly proof: RuntimeV2DirectContractReviewProof;
  readonly candidate: RuntimeV2SubagentScopeCandidate & {
    readonly proactiveKey: string;
    readonly taskKind: "review";
    readonly accessMode: "read";
  };
};

/** A contract review concerns one completed, versioned change. Pending work
 * in another contract item gives the parent room to advance independently. */
export function runtimeV2DirectContractReviews(state: TurnAggregateV1): readonly RuntimeV2DirectContractReview[] {
  const runId = state.run?.identity.runId;
  if (!runId || state.run?.status !== "running" || state.strategy !== "execute" || state.workPlan ||
    state.subagentRequirement === "required" ||
    state.objective.capabilityRestrictions?.includes("workspace_read") ||
    state.objective.approvalRequiredCapabilities?.includes("workspace_read")) return [];

  const revisions = deriveRuntimeV2ExecutionContractRevisions(state);
  const contract = revisions[revisions.length - 1];
  if (!contract) return [];
  const { committedTargets, pendingTargets } = deriveRuntimeV2ExecutionContractMutationCoverage(state, revisions);
  if (!committedTargets.length || !pendingTargets.length) return [];

  const workspace = state.turn.workspaceKey;
  const latest = new Map<string, RuntimeV2EvidenceReference>();
  for (const receipt of runtimeV2WorkspaceChangeReceipts(state)) {
    if (receipt.run.runId !== runId) continue;
    for (const evidence of receipt.evidence) {
      if (evidence.kind !== "mutation") continue;
      const target = normalizeValidationWorkspaceCwd(evidence.target, workspace);
      if (target) latest.set(target, evidence);
    }
  }

  return contract.changes.flatMap(change => {
    const [target] = change.targets;
    if (!target || change.targets.length !== 1 || (change.operation !== "modify" && change.operation !== "create") ||
      !committedTargets.includes(target) || normalizeValidationWorkspaceCwd(target, workspace) !== target || /[,\r\n`'"]/.test(target)) return [];
    const parentTarget = pendingTargets.find(path => areRuntimeV2SubagentWriteScopesDisjoint([target], [path]));
    const evidence = latest.get(target);
    const version = comparableMutationVersion(evidence?.version);
    if (!parentTarget || !evidence || !version || !/^sha256-[a-f0-9]{64}$/.test(version)) return [];

    const scopeKey = `direct-contract-review:${sha256Hex(JSON.stringify([target, version]))}`;
    const proactiveKey = sha256Hex(JSON.stringify([runId, scopeKey]));
    return [{
      proof: { contractRevision: contract.revision, target, version, evidenceId: evidence.id, parentTarget },
      candidate: {
        scheduleOrigin: RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
        taskKind: "review",
        accessMode: "read",
        scopeKey,
        proactiveKey,
        name: target.split("/").pop(),
        role: "reviewer",
        allowedPaths: [target],
        objective: `Review the committed change in ${target} against this contract item: ${change.change}\nExpected outcome: ${change.expectedOutcome}`,
        successCriteria: "Read the exact assigned file and return advisory findings with current source citations. Limit conclusions to this file and do not run acceptance checks.",
      },
    }];
  });
}

function delegationScopes(value?: RuntimeV2ProactiveCollaboration): readonly RuntimeV2OptionalDelegationScope[] {
  return value && "candidate" in value ? [value.candidate, ...value.alternatives || []] : [];
}

export function runtimeV2DelegationRequiresProposal(preference: string | undefined, requirement: TurnAggregateV1["subagentRequirement"]): boolean {
  return requirement !== "required" && (preference === "preferred" || preference === "allowed" && requirement === "optional");
}

export function runtimeV2CanAdvertiseSubagentSpawn(payload: Readonly<Record<string, unknown>>): boolean {
  if (payload.automaticDelegation === true && payload.modelDelegationAllowed !== true) return false;
  const requiresProposal = payload.collaborationRequiresProposal === true ||
    payload.collaborationRequiresProposal === undefined && payload.collaborationPreferred === true && payload.collaborationRequired !== true;
  if (requiresProposal && payload.modelDelegationAllowed !== undefined) {
    return payload.collaborationAllowed === true && payload.modelDelegationAllowed === true;
  }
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

export function runtimeV2VisibleDelegationHints(value: unknown) {
  return Array.isArray(value) ? value.slice(0, 4) as ReturnType<typeof runtimeV2DelegationHints> : [];
}

export function runtimeV2PlanDelegationOfferKey(hints: ReturnType<typeof runtimeV2VisibleDelegationHints>): string {
  return sha256Hex(JSON.stringify(hints.map(hint => [
    hint.taskKind, hint.objective, hint.primaryEvidence.map(item => [item.path, item.id]), hint.allowedPaths, hint.parentPaths,
  ])));
}

function proposedList(value: unknown): readonly string[] {
  return typeof value === "string" ? [...new Set(value.split(/[,\n]/).map(item => item.trim()).filter(Boolean))] : [];
}

function requestForSpawn(state: TurnAggregateV1, toolCallId?: string) {
  if (!toolCallId) return;
  const runId = state.run?.identity.runId;
  const response = [...state.events].reverse().find(event => event.type === "provider.responded" &&
    event.run.runId === runId && event.result.toolCalls.some(call => call.id === toolCallId && call.name === "spawn_subagent"));
  if (response?.type !== "provider.responded") return;
  const request = state.events.find(event => event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.kind === "request_model" && event.command.idempotencyKey === response.idempotencyKey);
  const call = response.result.toolCalls.find(item => item.id === toolCallId && item.name === "spawn_subagent");
  if (request?.type === "command.scheduled" && call) return { request: request.command.payload, requestKey: response.idempotencyKey, call };
}

/** Only the paths explicitly chosen in the original read proposal can
 * combine fresh investigation with previously observed sources. */
export function runtimeV2OfferedReadSources(
  state: TurnAggregateV1, toolCallId: unknown, paths: readonly string[],
): readonly Pick<RuntimeV2DelegationSourceTarget, "path" | "id">[] {
  const origin = typeof toolCallId === "string" && requestForSpawn(state, toolCallId);
  if (!origin || origin.request.modelDelegationAllowed !== true ||
      !Array.isArray(origin.request.delegationSourceTargets)) return [];
  const args = normalizeSubagentLists(origin.call.arguments);
  if (!args || args.evidence_refs !== undefined || args.access_mode === "write" || args.task_kind === "implement") return [];
  const selected = proposedList(args.required_paths);
  if (selected.length !== paths.length || !selected.every(path => paths.includes(path))) return [];
  return origin.request.delegationSourceTargets
    .filter(target => selected.includes(target.path) && !target.parentOnly);
}

/** Resolve paths against the offer that produced this call, never newer evidence.
 * The live ledger and the scheduler still check the selected IDs and versions. */
function bindSourceProposal(
  request: RuntimeV2Command["payload"] | undefined,
  args: Readonly<Record<string, unknown>>,
  targets: readonly RuntimeV2DelegationSourceTarget[],
): Readonly<Record<string, unknown>> {
  if (!request) return args;
  const paths = proposedList(args.required_paths);
  if (Array.isArray(request.delegationSourceTargets)) {
    if (request.modelDelegationAllowed !== true || args.evidence_refs !== undefined ||
        args.access_mode === "write" || args.task_kind === "implement") return args;
    const offered = new Map(request.delegationSourceTargets.filter(item => !item.parentOnly).map(({ path, id }) => [path, id]));
    return paths.length && paths.every(path => offered.has(path))
      ? { ...args, evidence_refs: paths.map(path => offered.get(path)).join("\n") }
      : args;
  }
  // Older pending calls can only inherit their exact offered hint.
  if (args.parent_paths !== undefined || typeof args.parent_work !== "string" ||
      request.delegationSourceTargets !== undefined || !Array.isArray(request.delegationHints)) return args;
  const references = proposedList(args.evidence_refs);
  const allowed = proposedList(args.allowed_paths);
  const parentWork = args.parent_work;
  const hints = request.delegationHints as ReturnType<typeof runtimeV2DelegationHints>;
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
  if (!runId || (args.parent_paths !== undefined && !parentPaths.length)) return reject("incomplete_proposal");
  if (!paths.every(path => allowed.includes(path))) return reject("invalid_source_scope");
  if (parentPaths.length && !areRuntimeV2SubagentWriteScopesDisjoint(paths, parentPaths)) return reject("overlapping_parent_scope");
  const scoped = [...new Set([...allowed, ...parentPaths])].map(path => targets.get(path));
  const primary = [...paths].sort().map(path => targets.get(path));
  if (!scoped.every(target => target !== undefined) || !primary.every(target => target !== undefined) ||
      primary.length !== references.length || primary.some(target => !references.includes(target.id))) {
    return reject("source_evidence_mismatch");
  }
  if (primary.some(target => target.parentOnly)) return reject("already_delegated");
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
      ...(parentPaths.length ? { parent_paths: parentPaths.join("\n") } : {}),
      task_key: scopeKey,
      // Matching a source version supplies evidence, not a formal review mandate.
      task_kind: args.task_kind ?? "explore",
      access_mode: "read",
    },
  };
}

function latestSubagentEventSequence(
  state: TurnAggregateV1,
  runId: string,
  jobId: string,
): number {
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (!("run" in event) || event.run.runId !== runId) continue;
    if (event.type === "subagent.completed" && event.jobId === jobId) {
      return event.sequence;
    }
    if (
      event.type === "subagents.scheduled" &&
      event.jobs.some((job) => job.id === jobId)
    ) {
      return event.sequence;
    }
  }
  return 0;
}

function latestOverlappingMutationSequence(
  state: TurnAggregateV1,
  runId: string,
  scope: readonly string[],
): number {
  let latest = 0;
  for (const receipt of runtimeV2WorkspaceChangeReceipts(state)) {
    if (receipt.run.runId !== runId || receipt.sequence <= latest) continue;
    const overlaps = receipt.evidence.some((item) => {
      if (item.kind !== "mutation") return false;
      const target = normalizeValidationWorkspaceCwd(
        item.target,
        state.turn.workspaceKey,
      );
      return !!target && !areRuntimeV2SubagentWriteScopesDisjoint([target], scope);
    });
    if (overlaps) latest = receipt.sequence;
  }
  return latest;
}

/** The child can collect its own first evidence. No source receipt or write
 * capability is inferred from the model's proposed paths. */
function modelReadProposal(
  state: TurnAggregateV1, args: Readonly<Record<string, unknown>>,
  paths: readonly string[], allowed: readonly string[], versionedTargets: readonly string[],
  observed: readonly RuntimeV2DelegationSourceTarget[], requestKey: string,
) {
  const reject = (reason: string) => ({ optionalDelegationRejected: reason });
  const runId = state.run?.identity.runId;
  if (!runId) return reject("optional_requires_read_scope");
  const parent = proposedList(args.parent_paths);
  const scope = allowed.length ? allowed : paths;
  if ([...paths, ...allowed, ...parent].some(path => path === "." || path.length > 1024 ||
      /[*?`'"]/.test(path) || normalizeValidationWorkspaceCwd(path) !== path) ||
      !paths.every(path => scope.includes(path))) return reject("invalid_source_scope");
  if (parent.length && !areRuntimeV2SubagentWriteScopesDisjoint(paths, parent)) return reject("overlapping_parent_scope");
  const primary = paths.map(path => path.toLowerCase()).sort();
  const baseScopeKey = `model-read:${sha256Hex(JSON.stringify(primary))}`;
  const jobs = state.subagents.filter(job => job.parentRunId === runId);
  const activeJobs = jobs.filter(job => job.status === "queued" || job.status === "running");
  if (activeJobs.some(job => job.scopeKey === baseScopeKey)) return reject("already_delegated");
  // Two investigations in one model response can both consult the same
  // supporting source. Only exact, mutually optional entries can overlap.
  // A primary target, a broader directory, a writer or an older assignment
  // retains its original exclusion. Neither child's read grant is widened.
  const conflicts = (job: typeof jobs[number]) => {
    if (areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, [...scope, ...parent])) return false;
    if (job.accessMode !== "read" || !job.scopeKey.startsWith("model-read:") ||
        !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, [...paths, ...parent])) return true;
    const sibling = requestForSpawn(state, job.sourceToolCallId);
    if (!sibling || sibling.requestKey !== requestKey) return true;
    const required = proposedList(normalizeSubagentLists(sibling.call.arguments)?.required_paths);
    if (!areRuntimeV2SubagentWriteScopesDisjoint(required, scope)) return true;
    return job.allowedPaths.some(path => scope.some(other =>
      other !== path && !areRuntimeV2SubagentWriteScopesDisjoint([path], [other])));
  };
  if (activeJobs.some(conflicts)) return reject("overlapping_scope");
  const latestMutationSeq = latestOverlappingMutationSequence(state, runId, scope);
  const closedReadJobs = jobs.filter(
    job => job.status !== "queued" && job.status !== "running" && job.accessMode !== "write" &&
      (job.scopeKey === baseScopeKey || conflicts(job)),
  );
  if (closedReadJobs.some(job => latestMutationSeq <= latestSubagentEventSequence(state, runId, job.id))) {
    return reject("already_delegated");
  }
  const scopeKey = latestMutationSeq > 0
    ? `model-read:${sha256Hex(JSON.stringify([primary, latestMutationSeq]))}`
    : baseScopeKey;
  if (jobs.some(job => job.scopeKey === scopeKey)) return reject("already_delegated");
  const proactiveKey = sha256Hex(JSON.stringify([runId, scopeKey]));
  const fresh = scope.filter(path => !observed.some(item => item.path === path));
  if (versionedTargets.length && !areRuntimeV2SubagentWriteScopesDisjoint(versionedTargets, fresh)) {
    return reject("source_evidence_mismatch");
  }
  return {
    proactiveKey,
    ...(observed.length ? { optionalSourceVersions: observed } : {}),
    arguments: {
      ...args, task_key: scopeKey, task_kind: args.task_kind ?? "explore", access_mode: "read",
      required_paths: paths.join("\n"), allowed_paths: scope.join("\n"),
    },
  };
}

/** A proposal may start fresh investigation, or select a versioned review
 * from the ledger. Supplied references must always match the latter. */
export function runtimeV2OptionalDelegationProposal(input: {
  readonly state: TurnAggregateV1;
  readonly collaboration?: RuntimeV2ProactiveCollaboration;
  readonly toolCallId?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
  const reject = (reason: string) => ({ optionalDelegationRejected: reason });
  if (!input.collaboration) return reject("no_independent_scope");
  if ("reason" in input.collaboration && input.collaboration.reason !== "no_independent_scope") return reject(input.collaboration.reason);
  const normalized = normalizeSubagentLists(input.arguments);
  if (!normalized) return reject("invalid_source_scope");
  const origin = requestForSpawn(input.state, input.toolCallId);
  const request = origin?.request;
  // An older native tool schema can outlive its offer in the append-only
  // history. A matching citation is not permission to dispatch a second job.
  if (request?.automaticDelegation === true &&
      (request.modelDelegationAllowed !== true || normalized.evidence_refs !== undefined)) {
    return reject("automatic_delegation_only");
  }
  const args = "sourceTargets" in input.collaboration
    ? bindSourceProposal(request, normalized, input.collaboration.sourceTargets)
    : normalized;
  const paths = proposedList(args.required_paths);
  const allowed = proposedList(args.allowed_paths);
  const references = proposedList(args.evidence_refs);
  const deliverable = typeof args.success_criteria === "string" ? args.success_criteria.trim() : "";
  const parentWork = typeof args.parent_work === "string" ? args.parent_work.trim() : "";
  if (!paths.length || typeof args.objective !== "string" || !args.objective.trim()) return reject("incomplete_proposal");
  if (args.access_mode === "write" || args.task_kind === "implement") {
    if (!parentWork) return reject("incomplete_proposal");
    if (request?.modelImplementationAllowed !== true || request.modelDelegationAllowed !== true ||
        !runtimeV2CanAdvertiseSubagentSpawn(request) || !["execute", "validate"].includes(String(request.mode))) {
      return reject("optional_requires_read_scope");
    }
    if (args.implementation_operation === undefined) return reject("missing_implementation_operation");
    if (!runtimeV2SubagentScopeFits(paths, true)) return reject("subagent_path_limit_exceeded");
    const matches = optionalImplementationScope(input.state, paths, args.implementation_operation);
    if (args.access_mode !== "write" || args.task_kind !== "implement" ||
        typeof args.implementation_plan !== "string" || !args.implementation_plan.trim() ||
        !matches || paths.some(path => normalizeValidationWorkspaceCwd(path) !== path || /[*?`'"]/.test(path)) ||
        (allowed.length && (allowed.length !== paths.length || allowed.some(path => !paths.includes(path))))) {
      return reject("invalid_implementation_scope");
    }
    // Only a unique single-file item can supply its own acceptance criterion.
    // Never infer an operation, write permission or parent work from a hint.
    const criterion = deliverable || (args.success_criteria === undefined && matches.length === 1 && matches[0].assignment?.expectedOutcome);
    if (!criterion) return reject("incomplete_proposal");
    const parent = proposedList(args.parent_paths);
    if (parent.some(path => normalizeValidationWorkspaceCwd(path) !== path) ||
        (parent.length && !areRuntimeV2SubagentWriteScopesDisjoint(paths, parent))) return reject("overlapping_parent_scope");
    const runId = input.state.run?.identity.runId;
    const runWriteJobs = runId
      ? input.state.subagents.filter(job => job.parentRunId === runId && job.accessMode === "write")
      : [];
    if (runWriteJobs.some(job =>
      (job.status === "queued" || job.status === "running") &&
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, paths)
    )) return reject("overlapping_scope");
    const priorTargetWrites = runWriteJobs.filter(job =>
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, paths),
    );
    // A mutation on one sibling cannot reset the retry history of another.
    if (runId && priorTargetWrites.length && paths.some(path => {
      const latest = latestOverlappingMutationSequence(input.state, runId, [path]);
      return priorTargetWrites.filter(job =>
        (job.status === "failed" || job.status === "degraded") &&
        !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, [path]) &&
        latestSubagentEventSequence(input.state, runId, job.id) >= latest,
      ).length >= 2;
    })) return reject("already_delegated");
    const attempt = priorTargetWrites.length + 1;
    // Keep historic single-target keys, canonicalize grouped keys across permutations.
    const scope = paths.length === 1 ? paths[0] : [...paths].sort();
    const taskKey = `model-write:${sha256Hex(JSON.stringify([args.implementation_operation, scope, ...(attempt === 1 ? [] : [attempt])]))}`;
    // The choice is optional, but an admitted writer owns a real dependency.
    // Never mark it with the disposable proactiveKey used by advisory readers.
    return { optionalImplementation: true, arguments: {
      ...args, task_key: taskKey,
      required_paths: paths.join("\n"), allowed_paths: paths.join("\n"), success_criteria: criterion,
    } };
  }
  const kind = args.task_kind ?? "explore";
  if (typeof kind !== "string" || !["explore", "review", "validate"].includes(kind) ||
      (args.access_mode !== undefined && args.access_mode !== "read")) return reject("optional_requires_read_scope");
  if ([paths, allowed, proposedList(args.parent_paths)].some(list => !runtimeV2SubagentScopeFits(list))) {
    return reject("subagent_path_limit_exceeded");
  }
  // A failed optional reader leaves the offer list. Explain that disposition
  // even when a retry varies the citations or supporting files. A new version
  // with a live offer must still be matched against its current evidence.
  if ((request?.mode === "execute" || request?.mode === "validate") &&
      !("sourceTargets" in input.collaboration) &&
      !delegationScopes(input.collaboration).some(scope => scope.primaryEvidence.length === paths.length &&
        scope.primaryEvidence.every(item => paths.includes(item.path))) &&
      input.state.subagents.some(job => {
        if (job.parentRunId !== input.state.run?.identity.runId || !job.proactiveKey || job.accessMode !== "read" ||
            (job.status !== "failed" && job.status !== "degraded")) return false;
        const original = requestForSpawn(input.state, job.sourceToolCallId);
        const primary = original && proposedList(normalizeSubagentLists(original.call.arguments)?.required_paths);
        const assigned = primary?.length ? primary : job.allowedPaths;
        return assigned.length === paths.length && assigned.every(path => paths.includes(path));
      })) return reject("previous_read_failed");
  if (!references.length) {
    if (!request || request.modelDelegationAllowed !== true || !runtimeV2CanAdvertiseSubagentSpawn(request)) return reject("incomplete_proposal");
    // Do not let a missing citation turn an offered version-bound task into
    // an unrestricted investigation, even when the offer changed mid-batch.
    const versionedTargets = [
      ...("sourceTargets" in input.collaboration ? input.collaboration.sourceTargets.map(target => target.path) : []),
      ...(Array.isArray(request.delegationSourceTargets) ? request.delegationSourceTargets.map(target => target.path) : []),
      ...delegationScopes(input.collaboration).flatMap(scope => scope.primaryEvidence.map(item => item.path)),
      ...(Array.isArray(request.delegationHints) ? request.delegationHints.flatMap(hint =>
        hint.primaryEvidence.map((item: { path: string }) => item.path)) : []),
    ];
    const current = "sourceTargets" in input.collaboration ? input.collaboration.sourceTargets : [];
    const offered = args.evidence_refs === undefined && !allowed.length && !args.parent_paths
      ? runtimeV2OfferedReadSources(input.state, input.toolCallId, paths) : [];
    const observed = current.filter(item => !item.parentOnly &&
      offered.some(source => source.path === item.path && source.id === item.id));
    return modelReadProposal(input.state, args, paths, allowed, versionedTargets, observed, origin.requestKey);
  }
  if ("reason" in input.collaboration) return reject(input.collaboration.reason);
  if ("sourceTargets" in input.collaboration) {
    return sourceDelegationProposal({ state: input.state, targets: input.collaboration.sourceTargets, args, paths, allowed, references });
  }
  if (!deliverable || !parentWork) return reject("incomplete_proposal");
  const matchesProposal = (candidate: Pick<RuntimeV2OptionalDelegationScope, "taskKind" | "primaryEvidence" | "allowedPaths">) =>
    (!args.task_kind || args.task_kind === candidate.taskKind) && candidate.primaryEvidence.length === paths.length &&
    candidate.primaryEvidence.every(evidence => paths.includes(evidence.path) &&
      (references.includes(evidence.id) || references.includes(evidence.path))) &&
    references.every(ref => candidate.primaryEvidence.some(evidence => ref === evidence.id || ref === evidence.path)) &&
    allowed.every(path => candidate.allowedPaths.includes(path)) &&
    candidate.allowedPaths.length > 0 && (!allowed.length || paths.every(path => allowed.includes(path)));
  const offered = runtimeV2VisibleDelegationHints(request?.delegationHints);
  const offeredScope = offered.find(matchesProposal);
  if (!offeredScope && (offered.length || request?.mode === "plan")) return {
    ...reject("proposal_scope_mismatch"),
    ...(request?.mode === "plan" ? { rejectedPlanDelegationOfferKey: runtimeV2PlanDelegationOfferKey(offered) } : {}),
  };
  const scope = delegationScopes(input.collaboration).find(candidate => matchesProposal(candidate) &&
    (!offeredScope || candidate.primaryEvidence.every(evidence =>
      offeredScope.primaryEvidence.some(offered => offered.path === evidence.path && offered.id === evidence.id))));
  if (!scope) return reject(offeredScope ? "stale_source_evidence" : "no_independent_scope");
  if (scope.parentPaths.length && !scope.parentPaths.some(path => parentWork.includes(path))) return reject("parent_work_not_in_scope");
  const jobs = input.state.subagents.filter(job => job.parentRunId === input.state.run?.identity.runId);
  if (jobs.some(job => job.proactiveKey === scope.proactiveKey || job.scopeKey === scope.scopeKey)) return reject("already_delegated");
  if (jobs.some(job => (job.status === "queued" || job.status === "running") &&
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, allowed.length ? allowed : paths))) return reject("overlapping_scope");
  return {
    proactiveKey: scope.proactiveKey,
    ...(scope.directContractReview ? {
      scheduleOrigin: RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
      directContractReview: scope.directContractReview,
    } : {}),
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
