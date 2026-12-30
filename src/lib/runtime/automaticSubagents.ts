import { sha256Hex } from "../sha256";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { SubagentCapacityPolicy, SubagentDelegationPreference } from "../subagents";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2SubagentJob } from "./contracts";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  deriveRuntimeV2ExecutionContract,
  normalizeContractTarget,
  parseRuntimeV2ExecutionContractArguments,
  scheduledCommandsByKey,
  versionedSourceEvidenceBefore,
} from "./executionContract";
import { sameRuntimeV2File } from "./fileIdentity";
import { executionDeliveryProgress } from "./executionDeliveryProgress";
import { directInterimCheckMutation } from "./executeEvidence";
import { runtimeV2PendingGuidance } from "./guidance";
import { delegableReadyStepsForAggregate, optionalImplementationScope, optionalImplementationTargets } from "./planSubagentAuthorization";
import { sharedInspectionGroups, subagentReadCandidates } from "./subagentReadCandidates";
import { areRuntimeV2SubagentWriteScopesDisjoint as separate, runtimeV2SubagentScopeFits, runtimeV2SubagentsForCurrentRun } from "./subagents";
import { projectExecutionTasks, wholeContractTask } from "./turnTaskEvidence";
import { isActiveTurnTask, readySharedInspections } from "./turnTaskDependencies";
import { latestTurnTaskReceipt, pendingTurnTaskTargets, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";
import { taskSourceIndex } from "./turnTaskTargets";
import { runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";

/** Registration may run ahead of the transport probe. Explicit provider
 * calls keep their original admission budget, including on checkpoint replay. */
export function subagentDispatchCapacity(
  policy: Pick<SubagentCapacityPolicy, "maxActiveRequests"> & Partial<Pick<SubagentCapacityPolicy, "maxConcurrentChildren">>,
  preference: SubagentDelegationPreference | undefined,
  requirement: TurnAggregateV1["subagentRequirement"],
) {
  return preference === "preferred" && requirement !== "required"
    ? policy.maxConcurrentChildren ?? policy.maxActiveRequests : policy.maxActiveRequests;
}

function automaticRun(state: TurnAggregateV1, capacity: number) {
  if (state.run?.status !== "running" || state.subagentRequirement === "required" ||
      state.pendingToolCalls.length || state.recovery.exhausted || runtimeV2PendingGuidance(state) ||
      state.objective.capabilityRestrictions?.includes("workspace_read") ||
      state.objective.approvalRequiredCapabilities?.includes("workspace_read") ||
      !Number.isSafeInteger(capacity) || capacity <= 0) return;
  const jobs = runtimeV2SubagentsForCurrentRun(state);
  const active = jobs.filter(job => job.status === "running" || job.status === "queued");
  return { run: state.run.identity, jobs, active };
}

export function automaticSubagentWindow(state: TurnAggregateV1, capacity: number) {
  const window = automaticRun(state, capacity);
  if (window && window.active.length < capacity) return window;
}

type Work = { id?: string; title: string; paths: string[]; change: boolean; readOnly?: boolean; active?: boolean; expected?: string };
const open = (task: RuntimeV2TurnTaskItem) =>
  ["pending", "in_progress", "partial", "needs_attention"].includes(task.status);
const distinct = (paths: readonly string[]) => [...new Set(paths)].sort();

function hasMultipleDisjointScopes(groups: readonly (readonly string[])[]): boolean {
  for (let i = 0; i < groups.length; i++) {
    const left = groups[i]!;
    if (!left.length) continue;
    for (let j = i + 1; j < groups.length; j++) {
      const right = groups[j]!;
      if (right.length && separate(left, right)) return true;
    }
  }
  return false;
}

export interface RuntimeV2RejectedExecutionContract {
  readonly rejectedSequence: number;
  readonly multiScope: boolean;
  readonly unreadTargets: readonly string[];
  readonly isImmediateFailure: boolean;
}

/**
 * Derive structured recovery state from the latest invalid direct-execute
 * contract submission in the current run since the last user guidance.
 */
export function latestRejectedExecutionContract(
  state: TurnAggregateV1,
): RuntimeV2RejectedExecutionContract | null {
  const run = state.run?.identity;
  if (!run || state.run?.status !== "running" || state.strategy !== "execute" ||
      state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.workPlan || state.sealedWorkPlan ||
      deriveRuntimeV2ExecutionContract(state) ||
      runtimeV2DeliveredWorkspacePaths(state).length > 0) {
    return null;
  }
  const commands = scheduledCommandsByKey(state);
  let rejectedEvent: Extract<TurnAggregateV1["events"][number], { type: "tool.completed" }> | null = null;
  let rejectedArgs: Readonly<Record<string, unknown>> | null = null;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (event.type === "guidance.admitted" && isSameCanonicalRunIdentity(event.run, run)) break;
    if (event.type !== "tool.completed" || !isSameCanonicalRunIdentity(event.run, run)) continue;
    if (event.failureReasonCode !== "execution_contract_invalid") continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.payload.toolName !== RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME) continue;
    const rawArgs = command.payload.arguments;
    rejectedEvent = event;
    rejectedArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs as Readonly<Record<string, unknown>>
      : {};
    break;
  }
  if (!rejectedEvent || !rejectedArgs) return null;

  const parsed = parseRuntimeV2ExecutionContractArguments(rejectedArgs);
  const contractGroups = parsed.changes
    .filter(change => change.operation !== "preserve")
    .map(change => distinct(change.targets.map(target => normalizeContractTarget(target)).filter(Boolean)))
    .filter(group => group.length > 0);
  const list = latestTurnTaskReceipt(state);
  const checklistGroups = list && isSameCanonicalRunIdentity(list.event.run, run)
    ? list.tasks
        .filter(task => task.kind === "change" && open(task) && !task.command && !task.evidenceIds)
        .map(task => distinct((task.targets ?? []).map(target => normalizeContractTarget(target)).filter(Boolean)))
        .filter(group => group.length > 0)
    : [];
  const multiScope = hasMultipleDisjointScopes(contractGroups) || hasMultipleDisjointScopes(checklistGroups);

  const sourceEvidence = versionedSourceEvidenceBefore(state);
  const unreadTargets = distinct(
    parsed.changes
      .filter(change => change.operation !== "create")
      .flatMap(change => change.targets.map(target => normalizeContractTarget(target)).filter(Boolean))
      .filter(target => !sourceEvidence.some(evidence =>
        sameRuntimeV2File(evidence.target, target, state.turn.workspaceKey),
      )),
  );

  const isImmediateFailure = !state.events.some(event =>
    event.sequence > rejectedEvent.sequence &&
    "run" in event &&
    isSameCanonicalRunIdentity(event.run, run) &&
    (event.type === "tool.completed" || event.type === "validation.completed" || event.type === "guidance.admitted"),
  );

  return {
    rejectedSequence: rejectedEvent.sequence,
    multiScope,
    unreadTargets,
    isImmediateFailure,
  };
}

/** A source map and a ready checklist answer different questions. Consuming
 * the first hint must not suppress the second, or require launching a reader.
 * Further reads and rewrites of the same checklist do not re-arm either. */
export function implementationScopeGuidance(state: TurnAggregateV1, capacity: number) {
  if (state.strategy !== "execute" || state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.workPlan || state.sealedWorkPlan || state.objective.capabilityRestrictions?.includes("workspace_write") ||
      state.objective.approvalRequiredCapabilities?.includes("workspace_write")) return;
  const window = automaticRun(state, capacity);
  if (!window || window.active.some(job => job.accessMode === "write") ||
      deriveRuntimeV2ExecutionContract(state) || runtimeV2DeliveredWorkspacePaths(state).length) return;
  const rejected = latestRejectedExecutionContract(state);
  if (rejected) {
    if (!rejected.multiScope || rejected.unreadTargets.length > 0) return;
    for (let i = state.events.length - 1; i >= 0; i--) {
      const event = state.events[i]!;
      if (event.type === "guidance.admitted" && isSameCanonicalRunIdentity(event.run, window.run)) break;
      if (event.type !== "command.scheduled" || event.command.kind !== "request_model" ||
          !isSameCanonicalRunIdentity(event.command.run, window.run)) continue;
      if (event.command.payload.implementationScopeStage === "contract_retry") return;
    }
    return "contract_retry";
  }
  const list = latestTurnTaskReceipt(state);
  const stage = list ? "checklist" : "sources";
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (event.type === "guidance.admitted" && isSameCanonicalRunIdentity(event.run, window.run)) break;
    if (event.type !== "command.scheduled" || event.command.kind !== "request_model" ||
        !isSameCanonicalRunIdentity(event.command.run, window.run)) continue;
    const payload = event.command.payload;
    if (payload.explainImplementationScope && (payload.implementationScopeStage === stage ||
        // Older checkpoints did not distinguish the two milestones.
        !payload.implementationScopeStage && (!list || event.sequence > list.event.sequence))) return;
  }
  if (!list) return (executionDeliveryProgress(state)?.sourceCount ?? 0) > 1 ? stage : undefined;
  if (!isSameCanonicalRunIdentity(list.event.run, window.run)) return;
  const sources = taskSourceIndex(state);
  if (sources.currentRunReads.size > 1 && projectExecutionTasks(state, list, sources)
    .some((task, i) => task.kind === "change" && open(task) && open(list.tasks[i]!) &&
      !task.command && !task.evidenceIds && !task.dependencyState)) return stage;
}

/** A checklist can describe a question but cannot authorize a write. Keep
 * shared files with the parent and use only the approved execution frontier. */
function branches(state: TurnAggregateV1, writable: ReturnType<typeof optionalImplementationTargets>): Work[] {
  const list = latestTurnTaskReceipt(state);
  const delivered = runtimeV2DeliveredWorkspacePaths(state);
  const scope = (paths: readonly string[]) => distinct(paths.filter(path =>
    normalizeContractTarget(path) === path && !/[,`'"\r\n]/.test(path) &&
    !delivered.some(done => !separate([path], [done]))));
  if (state.strategy === "plan") {
    // A later dependent step may modify the same path with the same operation.
    // Only the step currently on the approved frontier supplies instructions.
    return delegableReadyStepsForAggregate(state).flatMap(ready => {
      const step = state.sealedWorkPlan!.draft.steps[ready.stepIndex]!;
      const paths = scope(ready.targets.filter(path => writable.some(item =>
        item.target === path && item.operation === ready.operation)));
      return paths.length ? [{ title: step.change, paths, expected: step.expectedOutcome, change: true }] : [];
    });
  }
  const contract = deriveRuntimeV2ExecutionContract(state);
  const contractWork = () => (contract?.changes ?? []).flatMap(change => {
    if (change.operation === "preserve") return [];
    const paths = scope(change.targets);
    return paths.length ? [{ title: change.change, expected: change.expectedOutcome, paths, change: true }] : [];
  });
  // A progress-only checklist must not hide independent, authorized changes.
  // Once the checklist expresses a scope, prerequisite or stop, respect it.
  if (list && state.run && isSameCanonicalRunIdentity(list.event.run, state.run.identity) &&
      (!contract || list.tasks.some(task => !open(task) || task.depends_on?.length ||
        task.targets?.length || task.directories?.length || task.command || task.evidenceIds))) {
    const sources = taskSourceIndex(state);
    const inferred = subagentReadCandidates(state, list);
    const tasks = projectExecutionTasks(state, list, sources, inferred);
    // A common prerequisite does not establish which change owns which
    // file. Keep the two kinds of scope separate even after a review joins.
    const shared = state.strategy === "execute" && state.objective.completionRequirement?.kind === "workspace_change" &&
      readySharedInspections(list.tasks, tasks);
    if (shared) {
      if (contract) return contractWork();
      if (!delivered.length) return sharedInspectionGroups(shared, sources).flatMap(({ title, files }) => {
        const paths = scope(files);
        return paths.length ? [{ title, paths, change: false, readOnly: true }] : [];
      });
    }
    const whole = contract && wholeContractTask(list.tasks);
    const items = tasks.flatMap((task, index): Work[] => {
      if (!open(task) || !open(list.tasks[index]!) || task.command || task.evidenceIds ||
          task.dependencyState === "blocked") return [];
      const change = task.kind === "change" && state.strategy === "execute";
      if (!change && task.kind && task.kind !== "inspect") return [];
      // An early checklist can predate the actual repair targets. Once the
      // prerequisites settle, retain each independent contract assignment,
      // including its operation and expected outcome. Partial inspections
      // remain read-only and cannot unlock the contract.
      if (change && task.id === whole && !task.dependencyState) {
        return contractWork().map(item => ({ ...item, id: task.id, active: isActiveTurnTask(task) }));
      }
      const paths = scope(task.targets ?? inferred.get(task.id) ?? []).filter(path => {
        if (task.kind === "inspect") return !sources.currentRunReads.has(path) && !sources.directories.has(path);
        // A sibling's unresolved dependency must not make a shared file
        // temporarily look exclusive to the first branch to become ready.
        return !change || !tasks.some(other => other !== task && other.kind === "change" &&
          other.status !== "skipped" && other.targets?.length && !separate([path], other.targets));
      });
      return paths.length ? [{ id: task.id, title: task.title, change, paths,
        active: isActiveTurnTask(task), readOnly: task.dependencyState === "read_only" || inferred.has(task.id) }] : [];
    });
    // A preliminary inspection of the same files isn't a second branch.
    const edits = items.filter(item => item.change).flatMap(item => item.paths);
    return items.map(item => item.change ? item : {
      ...item, paths: item.paths.filter(path => !edits.length || separate([path], edits)),
    }).filter(item => item.paths.length);
  }
  return contractWork();
}

function implementationFor(
  state: TurnAggregateV1, item: Work, writable: ReturnType<typeof optionalImplementationTargets>,
) {
  if (!item.change || item.readOnly) return;
  const operation = writable.find(entry => entry.target === item.paths[0])?.operation;
  if (!operation || !runtimeV2SubagentScopeFits(item.paths, true)) return;
  if (state.strategy !== "plan" && operation !== "create" &&
      !item.paths.every(path => taskSourceIndex(state).currentRunReads.has(path))) return;
  const assignment = optionalImplementationScope(state, item.paths, operation);
  if (assignment) return { operation, assignment };
}

/** Recompute the same independent parent assignment at dispatch and wait. */
export function automaticSubagentWork(state: TurnAggregateV1, active: readonly RuntimeV2SubagentJob[]) {
  const writable = optionalImplementationTargets(state);
  const work = branches(state, writable).filter(item => state.phase !== "validating" || item.change);
  const independent = work.map(item => ({
    ...item, paths: item.paths.filter(path => work.every(other => other === item ||
      separate([path], other.paths)) && active.every(job => separate([path], job.allowedPaths))),
  })).filter(item => item.paths.length).map(item => ({ ...item, implementation: implementationFor(state, item, writable) }));
  // Keep work in progress with the parent. Otherwise let it handle missing
  // inputs so the only ready writer does not lose its slot to a reader.
  const parent = independent.find(item => item.active) ??
    independent.find(item => !item.implementation) ?? independent[0];
  return { writable, independent, parent };
}

/** Select the next job at the scheduler boundary. Each committed admission
 * changes occupancy, so a single decision loop fills as many independent
 * slots as are usable without a provider round trip between admissions. */
export function nextAutomaticSubagent(state: TurnAggregateV1, capacity: number, excludeCommand?: string) {
  const interim = state.phase === "validating" && !!directInterimCheckMutation(state) && pendingTurnTaskTargets(state).length > 0;
  if (!(state.phase === "observing" || state.phase === "acting" || interim) ||
      !(state.strategy === "analyze" || state.strategy === "execute" ||
        state.strategy === "plan" && state.workPlan?.status === "approved")) return;
  const window = automaticSubagentWindow(state, capacity);
  if (!window) return;
  const { run, jobs, active } = window;
  // Retain failed registrations too. A file-local review can precede the
  // first checklist, so a new checklist must not restart that review.
  const attemptedKeys = new Set<string>();
  const attempted = { read: [] as string[], write: [] as string[] };
  for (const event of state.events) {
    if (event.type !== "command.scheduled" || event.command.kind !== "schedule_subagents" ||
        event.command.idempotencyKey === excludeCommand || !isSameCanonicalRunIdentity(event.command.run, run)) continue;
    const payload = event.command.payload;
    if (typeof payload.automaticTaskKey === "string") attemptedKeys.add(payload.automaticTaskKey);
    else if (typeof payload.automaticReviewKey !== "string") continue;
    const args = payload.arguments as Record<string, unknown> | undefined;
    if (typeof args?.required_paths === "string") {
      attempted[args.access_mode === "write" ? "write" : "read"].push(...args.required_paths.split("\n"));
    }
  }
  const { independent, parent } = automaticSubagentWork(state, active);
  if (!parent) return;
  const { currentRunReads, currentReads } = taskSourceIndex(state);
  // Bid for each free slot with authorized implementations first, regardless
  // of checklist order. Recompute after each admission and on restore.
  const ranked = independent.filter(item => item !== parent)
    .sort((a, b) => Number(!!b.implementation) - Number(!!a.implementation));
  for (const item of ranked) {
    // Inferred read scopes can grow. Review the newly confirmed portion,
    // without splitting a proposed implementation or discarding new files.
    const paths = item.readOnly ? item.paths.filter(path =>
      (!attempted.read.length || separate([path], attempted.read)) &&
      jobs.every(job => separate(job.allowedPaths, [path]))) : item.paths;
    if (!paths.length) continue;
    const { operation, assignment } = item.implementation ?? {};
    const write = !!assignment;
    // A fully investigated edit awaiting an explicit operation is a scope
    // decision for the parent, not a fresh research question for a child.
    if (!write && item.change && !item.readOnly && !runtimeV2DeliveredWorkspacePaths(state).length &&
        paths.every(path => currentRunReads.has(path)) &&
        state.strategy === "execute" && !deriveRuntimeV2ExecutionContract(state) &&
        !state.objective.capabilityRestrictions?.includes("workspace_write") &&
        !state.objective.approvalRequiredCapabilities?.includes("workspace_write")) continue;
    if (!runtimeV2SubagentScopeFits(paths, write) ||
        jobs.some(job => (!write || job.accessMode === "write" || job.status === "canceled") &&
          !separate(job.allowedPaths, paths))) continue;
    const key = sha256Hex(JSON.stringify([run.runId, run.attemptId, write ? operation : "read", paths]));
    const prior = attempted[write ? "write" : "read"];
    if (attemptedKeys.has(key) || prior.length && !separate(paths, prior)) continue;
    const criteria = assignment && assignment.map(entry => entry.assignment?.expectedOutcome).filter(Boolean).join("\n");
    return {
      automaticTaskKey: key,
      ...(!write && paths.every(path => currentRunReads.has(path))
        ? { reviewVersions: paths.map(path => ({ path, version: currentReads.get(path)! })) } : {}),
      ...(write ? { optionalImplementation: true } : { proactiveKey: key }),
      arguments: {
        task_key: key, name: item.title, required_paths: paths.join("\n"),
        parent_work: parent.title,
        ...(write ? {
          task_kind: "implement", access_mode: "write", implementation_operation: operation,
          objective: item.title, implementation_plan: item.title,
          success_criteria: criteria || item.expected || item.title,
        } : {
          task_kind: "explore", access_mode: "read",
          objective: item.change ? "Investigate the required changes and risks for: " + item.title : item.title,
          success_criteria: "Report concrete findings with source citations for your scope. Leave edits and verification to the parent.",
        }),
      },
    };
  }
}
