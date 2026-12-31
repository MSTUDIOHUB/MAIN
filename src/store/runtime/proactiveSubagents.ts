import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { latestTurnTaskReceipt } from "../../lib/runtime/turnTaskReceipt";
import { taskSourceIndex } from "../../lib/runtime/turnTaskTargets";
import { deriveRuntimeV2TurnTasks } from "../../lib/runtime/turnTasks";
import { sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import { scheduledCommandsByKey } from "../../lib/runtime/executionContract";
import { isReadOnlyShellInspectionToolCall } from "../../lib/repetitionGuard";
import { hasRuntimeV2ValidationVerdict, isIsolatedTestAttempt } from "../../lib/runtime/validationAttempt";
import { diagnosticSourceHints } from "../../lib/runtime/validationDiagnostics";
import { pendingValidationFailures } from "../../lib/runtime/validationRetry";
import { validationDependencyMissing, validationRunnerUnavailable } from "../../lib/runtime/validationRunnerUnavailable";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import type { ProjectBaselineContext } from "../../lib/projectBaseline";
import { sha256Hex } from "../../lib/sha256";
import { isProjectBaselineForWorkspace } from "../../lib/workspaceAdmission";
import { isRuntimeV2EditorDiagnosticRepair, runtimeV2EditorDiagnosticScope, type RuntimeV2ConsoleDiagnostic } from "../../lib/runtime/editorConsoleEvidence";
import { isRuntimeV2FileVersion, runtimeV2DirectExecuteMutationTargets, runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime/validationReceipt";
import { runtimeV2ObservedWorkspaceVersions } from "../../lib/runtime/toolReceipt";
import { referencedShaderInclude, unityCompilationTarget } from "../../lib/runtime/unityCompilation";
import { runtimeV2PendingGuidance } from "../../lib/runtime/guidance";
import { runtimeV2UnityRepairContext } from "../../lib/runtime/unityRepairLoop";
import { extractExactReadFileWindow, type ExactReadFileWindow } from "../../lib/readFileWindow";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import {
  hasPendingDirectExecutionContractTargets,
  runtimeV2DirectExecuteReadyForConclusion,
} from "../../lib/runtime/executeEvidence";
import {
  areRuntimeV2SubagentWriteScopesDisjoint as scopesDisjoint,
  deriveRuntimeV2PlanExecutionCoverage,
  deriveRuntimeV2PlanExecutionFrontier,
  RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX,
  runtimeV2SubagentScopeFits,
  runtimeV2JobMatchesSchedule,
  type RuntimeV2Command,
  runtimeV2DelegationRequiresProposal,
  runtimeV2DirectContractReviews,
  runtimeV2SubagentStartHasRunway,
  type RuntimeV2DecisionInput,
  type RuntimeV2DelegationSourceTarget,
  type RuntimeV2OptionalDelegationScope,
  type TurnAggregateV1,
} from "../../lib/runtime";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { PLAN_REVISION_PATH_OBSERVATION } from "./planRevisionEvidence";
import { resolveApprovedRuntimeV2WorkPlanFromAggregate } from "./workPlanAdapter";

type Decision = NonNullable<RuntimeV2DecisionInput["proactiveCollaboration"]>;

type FileSnapshot = {
  readonly version: string;
  readonly evidenceId: string;
  readonly sourceRead?: true;
  readonly fullRead?: ExactReadFileWindow;
};

/** Discovery tool receipts can point to a file, but only an actual read or a
 * committed write can supply the byte version used in a delegation identity. */
function currentFileSnapshots(state: TurnAggregateV1, workspace: string, revisionTargets: readonly string[], beforeSequence = Infinity) {
  const runId = state.run?.identity.runId;
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  const readPaths = new Map<string, string>();
  const files = new Map<string, FileSnapshot>();
  for (const event of state.events) {
    if (event.sequence >= beforeSequence) break;
    if (!("run" in event) || event.run.runId !== runId) continue;
    if (event.type === "command.scheduled" && event.command.kind === "execute_tool" && event.command.payload.toolName === "read_file") {
      const args = event.command.payload.arguments as Record<string, unknown> | undefined;
      const path = normalizeValidationWorkspaceCwd(args?.path, workspace);
      if (path && path !== ".") readPaths.set(event.command.idempotencyKey, path);
    }
    if (event.type === "tool.completed") {
      for (const item of runtimeV2ObservedWorkspaceVersions(event)) {
        const path = normalizeValidationWorkspaceCwd(item.target, workspace);
        if (path && files.get(path)?.version === item.previousVersion && item.version !== item.previousVersion) files.delete(path);
      }
    }
    if ((event.type === "tool.completed" || event.type === "subagent.completed") && writes.has(event)) {
      for (const evidence of event.evidence) {
        if (evidence.kind !== "mutation") continue;
        const path = normalizeValidationWorkspaceCwd(evidence.target, workspace);
        if (!path || path === ".") continue;
        if (!evidence.version || !isRuntimeV2FileVersion(evidence.version) || evidence.version.startsWith("deleted")) {
          files.delete(path);
        } else {
          const version = evidence.version.startsWith("sha256-") ? evidence.version : `sha256-${evidence.version}`;
          if (files.get(path)?.version !== version) files.set(path, { version, evidenceId: evidence.id });
        }
      }
    }
    const revisionRead = event.type === "observation.recorded" && event.modelContent?.startsWith(PLAN_REVISION_PATH_OBSERVATION) &&
      revisionTargets.includes(event.evidence.target);
    const providerRead = event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed";
    if (!revisionRead && !providerRead || !event.modelContent) continue;
    const path = event.type === "observation.recorded" ? event.evidence.target : readPaths.get(event.idempotencyKey);
    if (!path) continue;
    const receipts = event.type === "observation.recorded" ? [event.evidence] : event.evidence;
    const receipt = receipts.find(evidence => evidence.kind === "source" &&
      normalizeValidationWorkspaceCwd(evidence.target, workspace) === path);
    const version = receipt?.version;
    if (!receipt || !version || !/^sha256-[a-f0-9]{64}$/.test(version)) continue;
    const heading = revisionRead ? PLAN_REVISION_PATH_OBSERVATION : `[${receipt.id}] ${receipt.target}\n`;
    const source = event.modelContent.startsWith(heading) ? event.modelContent.slice(heading.length) : event.modelContent;
    const window = extractExactReadFileWindow(source);
    if (!window || window.metadata.contentVersion !== version ||
        normalizeValidationWorkspaceCwd(window.metadata.path, workspace) !== path) continue;
    const { metadata } = window;
    const fullRead = !metadata.truncated && metadata.returnedChars === metadata.totalChars &&
      metadata.returnedEndLine === metadata.totalLines && metadata.returnedStartLine === (metadata.totalLines ? 1 : 0);
    if (fullRead) files.set(path, { version, evidenceId: receipt.id, sourceRead: true, fullRead: window });
    else if (files.get(path)?.version !== version || !files.get(path)?.sourceRead) {
      files.set(path, { version, evidenceId: receipt.id, sourceRead: true });
    }
  }
  return files;
}

function connectedGroups<T>(items: Iterable<T>, related: (left: T, right: T) => boolean): T[][] {
  const groups: T[][] = [];
  for (const item of items) {
    const linked = groups.filter(group => group.some(other => related(item, other)));
    const first = linked[0];
    if (!first) {
      groups.push([item]);
      continue;
    }
    first.push(item);
    for (const group of linked.slice(1)) {
      first.push(...group);
      groups.splice(groups.indexOf(group), 1);
    }
  }
  return groups;
}

function csharpAssemblyDependencies(state: TurnAggregateV1, sources: ReadonlyMap<string, FileSnapshot>) {
  const inspection = runtimeV2UnityRepairContext(state).assemblyReport;
  const workspace = state.turn.workspaceKey;
  const proofs = new Map<string, { owner: string; dependencies: Map<string, string> }>();
  if (!inspection?.report.complete || runtimeV2WorkspaceChangeReceipts(state).some(event =>
    event.sequence > inspection.sequence && event.evidence.some(item => item.kind === "mutation" &&
      /(?:\.(?:asmdef|asmref|dll|rsp)(?:\.meta)?$|^Packages\/(?:manifest|packages-lock)\.json$|^ProjectSettings\/ProjectVersion\.txt$)/i.test(
        normalizeValidationWorkspaceCwd(item.target, workspace) ?? "")))) return proofs;

  for (const source of inspection.report.sources) {
    const snapshot = sources.get(source.path);
    const assembly = source.assembly;
    if (!snapshot?.fullRead || snapshot.version !== source.sourceVersion || !assembly?.path || assembly.predefined ||
        !Array.isArray(assembly.dependencyClosure) || !assembly.dependencyClosure.length || assembly.dependencyClosure.length > 48) continue;
    const dependencies = new Map<string, string>();
    for (const entry of assembly.dependencyClosure) {
      const path = normalizeValidationWorkspaceCwd(entry?.path, workspace);
      if (!path || path !== entry.path || !/^(?:Assets|Packages|Library\/PackageCache)\/.*\.asmdef$/i.test(path) ||
          !/^sha256-[a-f0-9]{64}$/.test(entry.version) || dependencies.has(path) ||
          (sources.has(path) && sources.get(path)?.version !== entry.version)) break;
      dependencies.set(path, entry.version);
    }
    if (dependencies.size === assembly.dependencyClosure.length && dependencies.get(assembly.path) === assembly.version) {
      proofs.set(source.path, { owner: assembly.path, dependencies });
    }
  }
  return proofs;
}

function currentDiagnosticBranches(state: TurnAggregateV1, sources: ReadonlyMap<string, FileSnapshot>) {
  const scope = runtimeV2EditorDiagnosticScope(state);
  const compiler = runtimeV2UnityRepairContext(state).diagnostic?.result;
  if (!scope && !compiler) return [];
  const compilerRows = compiler?.status === "failed" && Array.isArray(compiler.diagnostics) && compiler.errorCount === compiler.diagnostics.length
    ? compiler.diagnostics.flatMap(row => {
      const path = typeof row?.file === "string" && unityCompilationTarget(row.file, state.turn.workspaceKey);
      return path && /\.cs$/i.test(path) && typeof row.message === "string" && /^CS\d+$/i.test(row.code) ? [{ ...row, path }] : [];
    }) : [];
  const diagnostics = scope?.complete ? scope.diagnostics.filter(item => !compiler || item.kind !== "csharp") : [];
  const files = new Map<string, RuntimeV2ConsoleDiagnostic>();
  const compilerKeys = new Map<string, Set<string>>();
  for (const { path, ...row } of compilerRows.length === compiler?.errorCount ? compilerRows : []) {
    if (!files.has(path)) files.set(path, { kind: "csharp", path, code: row.code, line: row.line });
    const keys = compilerKeys.get(path) ?? new Set<string>();
    keys.add(JSON.stringify([row.code.toUpperCase(), row.message.replace(/\s+/g, " ").trim()]));
    compilerKeys.set(path, keys);
  }
  for (const item of diagnostics) if (item.path && item.kind !== "runtime" && !files.has(item.path)) files.set(item.path, item);
  const csharp = csharpAssemblyDependencies(state, sources);
  const includes = new Map<string, Set<string>>();
  for (const path of files.keys()) {
    if (files.get(path)?.kind === "csharp") continue;
    const window = sources.get(path)?.fullRead;
    if (!window) continue;
    const references = new Set<string>();
    for (const match of window.content.matchAll(/^\s*#\s*include(?:_with_pragmas)?\s+["<]([^">]+)[">]/gm)) {
      const include = match[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
      references.add(include);
      const fullPath = referencedShaderInclude(path, include);
      if (fullPath) references.add(fullPath);
    }
    includes.set(path, references);
  }
  const related = (left: string, right: string) => {
    if (files.get(left)?.kind !== files.get(right)?.kind) return false;
    if (files.get(left)?.kind === "csharp") {
      const a = csharp.get(left), b = csharp.get(right);
      const leftKeys = compilerKeys.get(left), rightKeys = compilerKeys.get(right);
      return !a || !b || !leftKeys || !rightKeys || [...a.dependencies.keys()].some(path => b.dependencies.has(path)) ||
        [...leftKeys].some(key => rightKeys.has(key));
    }
    const a = includes.get(left), b = includes.get(right);
    if (!a || !b) return true;
    return [...a].some(include => b.has(include) || right === include || right.endsWith(`/${include}`)) ||
      [...b].some(include => left === include || left.endsWith(`/${include}`));
  };
  const groups = connectedGroups(files.keys(), related);
  const committed = runtimeV2DirectExecuteMutationTargets(state);
  return groups.filter(group => !committed.length || group.some(path => scopesDisjoint([path], committed)))
    .map(group => ({
      group,
      kind: files.get(group[0]!)?.kind,
      hasFullReads: group.every(path => sources.get(path)?.fullRead),
      codes: [...new Set([...diagnostics, ...compilerRows].filter(item => item.path && group.includes(item.path)).map(item => item.code).filter(Boolean))].sort(),
      assemblyPaths: [...new Set(group.flatMap(path => csharp.get(path)?.owner ?? []))],
      assemblyVersions: group.flatMap(path => [...(csharp.get(path)?.dependencies ?? [])]),
    }));
}

/** A file read shows what the parent knows. For an edit, only a separate
 * decision about a user condition or an unresolved, file-local check gives
 * another reader work. Never split the frames of one failure into jobs. */
function independentEditQuestions(state: TurnAggregateV1, conditionalTargets: readonly string[] = []) {
  const questions = new Map<string, string>();
  const workspace = state.turn.workspaceKey;
  const run = state.run?.identity;
  if (!run) return questions;
  for (const target of conditionalTargets) {
    const path = normalizeValidationWorkspaceCwd(target, workspace);
    if (path) questions.set(path, "Determine whether the user's condition for changing this file is met.");
  }
  const commands = scheduledCommandsByKey(state);
  for (const failure of pendingValidationFailures(state)) {
    const command = commands.get(failure.idempotencyKey);
    if (!isSameCanonicalRunIdentity(failure.run, run) ||
        command?.kind !== "execute_validation" || command.payload.toolName !== "run_command" ||
        !isSameCanonicalRunIdentity(command.run, run) ||
        failure.failureKind !== "assertion_failed" && failure.failureReasonCode !== "command_exit_nonzero") continue;
    const args = command.payload.arguments as Record<string, unknown> | undefined;
    const message = failure.presentation?.message;
    if (!message || !args || validationRunnerUnavailable(message) || validationDependencyMissing(message)) continue;
    const hints = diagnosticSourceHints(message, workspace, getShellToolCwd(args));
    const first = hints[0];
    if (!first || hints.some(hint => hint.target !== first.target)) continue;
    const path = normalizeValidationWorkspaceCwd(first.target, workspace);
    if (path) questions.set(path, `Identify the cause of the unresolved validation failure reported at line ${first.line}.`);
  }
  return questions;
}

/** Parallel reads in the same tool batch can cover both inspections before
 * the scheduler sees the checklist. An open, independent inspection can
 * still receive a version-bound review. Never infer new scope from its title. */
function independentReviewSources(state: TurnAggregateV1, sources: RuntimeV2DelegationSourceTarget[]):
    (RuntimeV2DelegationSourceTarget & { question?: string })[] {
  const list = latestTurnTaskReceipt(state);
  const requirement = state.objective.completionRequirement;
  if (!list && state.strategy === "execute" && requirement?.kind === "workspace_change") {
    const questions = independentEditQuestions(state, requirement.conditionalTargets);
    return sources.flatMap(source => {
      const question = questions.get(source.path);
      return question ? [{ ...source, question }] : [];
    });
  }
  if (!list) return sources;
  if (state.strategy !== "analyze" || !state.run || !isSameCanonicalRunIdentity(list.event.run, state.run.identity)) return [];
  return list.tasks.flatMap(task => {
    if (task.kind !== "inspect" || (task.status !== "pending" && task.status !== "in_progress") ||
        task.depends_on?.length || task.command || task.evidenceIds?.length || task.directories?.length ||
        task.targets?.length !== 1) return [];
    const path = task.targets[0]!;
    if (list.tasks.some(other => other !== task && (other.targets?.length || other.directories?.length) &&
        !scopesDisjoint([path], [...(other.targets ?? []), ...(other.directories ?? [])]))) return [];
    const source = sources.find(item => item.path === path);
    return source ? [{ source, active: task.status === "in_progress" }] : [];
  }).sort((a, b) => Number(b.active) - Number(a.active)).map(item => item.source);
}

export function deriveProactiveCollaboration(input: {
  readonly state: TurnAggregateV1;
  readonly preference: RuntimeV2DecisionInput["subagentPreference"];
  readonly capacity: number;
  readonly requestMode: "parallel" | "serialized";
  readonly baseline?: ProjectBaselineContext | null;
  readonly workspace?: string | null;
  readonly lifecycleDeadlineAt?: number;
  readonly planningHasExecutableChoice?: boolean;
  /** Exact workspace targets from the verified approved Plan revision source. */
  readonly revisionTargetPaths?: readonly string[];
  readonly language?: "zh" | "en";
  /** Revalidate the already admitted assignment without counting its own slot. */
  readonly checkingSchedule?: RuntimeV2Command;
  readonly now: number;
}): Decision | undefined {
  const { state } = input;
  if (
    !runtimeV2DelegationRequiresProposal(input.preference, state.subagentRequirement) ||
    state.run?.status !== "running" || state.planPurpose === "rules"
  ) return;
  if (
    !input.workspace?.trim() || input.workspace.trim() !== state.turn.workspaceKey ||
    state.objective.capabilityRestrictions?.includes("workspace_read") ||
    state.objective.approvalRequiredCapabilities?.includes("workspace_read")
  ) return { reason: "workspace_read_restricted" };
  if (input.requestMode === "serialized" || input.capacity <= 0) return { reason: "no_parallel_capacity" };
  if (!runtimeV2SubagentStartHasRunway(input)) return { reason: "insufficient_runway" };

  const runId = state.run.identity.runId;
  const checking = input.checkingSchedule;
  const jobs = state.subagents.filter(job => job.parentRunId === runId &&
    !(checking && runtimeV2JobMatchesSchedule(job, checking)));
  const activeJobs = jobs.filter(job => job.status === "queued" || job.status === "running");
  if (activeJobs.length >= input.capacity) return { reason: "slots_in_use" };
  const attempts = new Map(state.events.flatMap(event => event.type === "command.scheduled" &&
    event.command.kind === "schedule_subagents" && event.run.runId === runId &&
    event.command.idempotencyKey !== checking?.idempotencyKey && typeof event.command.payload.proactiveKey === "string"
    ? [[event.command.payload.proactiveKey, event] as const] : []));
  const approved = resolveApprovedRuntimeV2WorkPlanFromAggregate(state);
  const frontier = approved ? deriveRuntimeV2PlanExecutionFrontier(state) : null;
  const contract = state.strategy === "execute" ? deriveRuntimeV2ExecutionContract(state) : null;
  const ready = frontier?.steps.filter(step => step.status === "ready" && step.operation !== "preserve") || [];
  const writes = approved?.plan.draft.steps.filter(step => step.operation !== "preserve").flatMap(step => step.targets) ||
    contract?.changes.filter(change => change.operation !== "preserve").flatMap(change => change.targets) || [];
  const workspace = input.workspace || state.turn.workspaceKey;
  const revisionTargets = input.revisionTargetPaths || [];
  const files = currentFileSnapshots(state, workspace, revisionTargets);
  const planValidations = approved?.plan.draft.validations.filter(check => check.required && check.kind !== "advisory") || [];
  const validations = planValidations.length ? planValidations : contract?.validations || [];
  const hasValidation = validations.length > 0;
  const validationInFlight = state.phase === "validating" &&
    Boolean(approved && deriveRuntimeV2PlanExecutionCoverage(state)?.missingRequiredValidationIndexes.length);
  const planning = state.strategy === "plan" && state.phase === "planning" && !approved;
  const candidates: RuntimeV2OptionalDelegationScope[] = [];
  if (contract && input.preference === "preferred" && (state.phase === "observing" || state.phase === "acting") &&
      !runtimeV2PendingGuidance(state)) {
    for (const { proof, candidate } of runtimeV2DirectContractReviews(state)) {
      if (attempts.has(candidate.proactiveKey) || activeJobs.some(job =>
        !scopesDisjoint(job.allowedPaths, [proof.target, proof.parentTarget]))) continue;
      candidates.push({ ...candidate, directContractReview: proof,
        primaryEvidence: [{ path: proof.target, id: proof.evidenceId }], parentPaths: [proof.parentTarget] });
    }
  }
  const legacySnapshots = new Map<number, ReadonlyMap<string, FileSnapshot>>();
  const snapshotsAt = (sequence: number) => {
    let original = legacySnapshots.get(sequence);
    if (!original) {
      original = currentFileSnapshots(state, workspace, revisionTargets, sequence);
      legacySnapshots.set(sequence, original);
    }
    return original;
  };
  const add = (
    taskKind: "explore" | "review" | "validate",
    name: string,
    paths: readonly string[],
    objective: string,
    purpose: readonly unknown[],
    primaryPaths = paths,
    parentPaths: readonly string[] = [],
    dependencyVersions: readonly [string, string][] = [],
    scopePrefix?: string,
  ) => {
    const allowedPaths = [...new Set(paths)].sort();
    if (!allowedPaths.length || !runtimeV2SubagentScopeFits(allowedPaths) ||
        allowedPaths.some(path => /[,\r`'"]/.test(path))) return;
    const primary = [...new Set(primaryPaths)].sort();
    if (!primary.length || primary.some(path => !allowedPaths.includes(path) || !files.has(path))) return;
    const scopeVersion = primary.map(path => [path, files.get(path)?.version]);
    const versions = new Map<string, string>();
    for (const path of [...allowedPaths, ...parentPaths]) {
      const file = files.get(path);
      if (file) versions.set(path, file.version);
    }
    for (const [path, version] of dependencyVersions) {
      if (versions.has(path) && versions.get(path) !== version) return;
      versions.set(path, version);
    }
    const scopeKey = `${scopePrefix ?? `proactive-v2:${taskKind}:`}${sha256Hex(JSON.stringify([purpose, scopeVersion]))}`;
    const proactiveKey = sha256Hex(JSON.stringify([runId, scopeKey]));
    if (attempts.has(proactiveKey) || jobs.some(job => job.scopeKey === scopeKey) ||
      [...activeJobs, ...jobs.filter(job => !job.proactiveKey && job.taskKind === taskKind)].some(job => !scopesDisjoint(job.allowedPaths, allowedPaths))) return;
    // A restored job can predate the current key recipe. Keep its result for
    // the original targets unless a trusted version proves a real change.
    if (jobs.some(job => {
      if (!job.proactiveKey || job.taskKind !== taskKind || !job.scopeKey.startsWith("proactive:") ||
          !primary.every(path => job.allowedPaths.includes(path))) return false;
      const attempt = attempts.get(job.proactiveKey);
      if (!attempt) return true;
      const original = snapshotsAt(attempt.sequence);
      return !primary.some(path => original.get(path) && original.get(path)?.version !== files.get(path)?.version);
    })) return;
    candidates.push({
      scopeKey, proactiveKey, taskKind, accessMode: "read", name, allowedPaths, objective,
      primaryEvidence: primary.map(path => ({ path, id: files.get(path)!.evidenceId })),
      reviewVersions: Array.from(versions, ([path, version]) => ({ path, version })),
      parentPaths: [...new Set(parentPaths)].sort(),
      successCriteria: "Return only actionable findings tied to exact file evidence, with any uncertainty stated.",
    });
  };

  if (planning && input.workspace && input.revisionTargetPaths?.length) {
    add("review", input.language === "zh" ? "变更文件审查" : "Review changed plan targets",
      input.revisionTargetPaths.filter(path => files.has(path)),
      "Inspect the current assigned files. Report concrete findings for the plan revision, including what to preserve and which planned checks the findings affect. The parent prepares the remaining plan independently.",
      ["plan_revision_review"]);
  }
  const directExecute = state.strategy === "execute" && !approved && !contract &&
    (state.phase === "observing" || state.phase === "acting" || state.phase === "validating");
  if (directExecute) {
    const [parent, ...branches] = currentDiagnosticBranches(state, files);
    for (const branch of branches) {
      if (!parent || !branch.hasFullReads || !scopesDisjoint(parent.group, branch.group)) continue;
      const shader = branch.kind === "shader_import";
      const name = shader ? input.language === "zh" ? "Shader 报错调查" : "Investigate Shader diagnostics"
        : input.language === "zh" ? "C# 报错调查" : "Investigate C# diagnostics";
      add("review", name, [...branch.group, ...branch.assemblyPaths],
        `Trace the reported ${shader ? "Shader import" : "C# compiler"} errors in ${branch.group.join(", ")}. Identify the exact cause and minimal compatible fix supported by the admitted source and project version. Return paths, symbols or includes, and the Editor check that should confirm the fix. The parent handles ${parent.group.join(", ")}.`,
        ["editor_diagnostic", branch.kind, branch.codes], branch.group, [...parent.group, ...parent.assemblyPaths],
        [...branch.assemblyVersions, ...parent.assemblyVersions]);
    }
  }
  if (input.workspace &&
      (directExecute && !isRuntimeV2EditorDiagnosticRepair(state) || state.strategy === "analyze" && state.phase === "observing")) {
    // A checklist (including blocked dependencies) owns the assignment.
    // A current read can support a file-local review only.
    const sourceTargets: RuntimeV2DelegationSourceTarget[] = [];
    for (const [path, file] of files) {
      if (!file.sourceRead || /[,\r\n`'"]/.test(path) || activeJobs.some(job => !scopesDisjoint(job.allowedPaths, [path]))) continue;
      // Assignment follows the primary files and their versions, independently
      // of whether the child was asked to explore, validate or review.
      const assigned = jobs.some(job => {
        if (job.accessMode === "write" || !job.allowedPaths.includes(path)) return false;
        const attempt = job.proactiveKey ? attempts.get(job.proactiveKey) : undefined;
        if (!attempt) return true;
        const args = attempt.command.payload.arguments as Record<string, unknown> | undefined;
        const primaryPaths = typeof args?.required_paths === "string" ? args.required_paths.split(/[,\n]/).map(item => item.trim()) : job.allowedPaths;
        if (!primaryPaths.includes(path)) return false;
        const original = snapshotsAt(attempt.sequence).get(path);
        if (original) return original.version === file.version;
        // An exploratory child may read first. Its result digest describes a
        // window, so only a subsequent confirmed write proves a new revision.
        return !runtimeV2WorkspaceChangeReceipts(state).some(receipt => receipt.sequence > attempt.sequence &&
          receipt.evidence.some(item => item.kind === "mutation" && item.version === file.version &&
            normalizeValidationWorkspaceCwd(item.target, workspace) === path));
      });
      sourceTargets.push({ path, id: file.evidenceId, version: file.version, ...(assigned ? { parentOnly: true } : {}) });
    }
    if ((sourceTargets.length > 1 || (activeJobs.length > 0 && sourceTargets.length > 0)) && sourceTargets.some(target => !target.parentOnly)) {
      if (input.preference !== "preferred") return { sourceTargets };
      if (!runtimeV2PendingGuidance(state) && !runtimeV2WorkspaceChangeReceipts(state).length) {
        const { currentRunReads, currentReads } = taskSourceIndex(state);
        const [parent, ...remaining] = independentReviewSources(state,
          sourceTargets.filter(item => currentRunReads.has(item.path) && currentReads.get(item.path) === item.version));
        for (const target of remaining) {
          if (target.parentOnly || !parent || !scopesDisjoint([parent.path], [target.path])) continue;
          add("review", input.language === "zh" ? "文件审查" : "Source review", [target.path],
            `Review ${target.path} against the requested goal. ${target.question ? target.question + " " : ""}Use the existing source evidence. Report only file-local findings and their impact. The parent handles ${parent.path} and integration.`,
            ["independent_read"], [target.path], [parent.path]);
        }
      }
    }
  }
  if (
    state.strategy === "execute" &&
    !approved &&
    input.preference === "preferred" &&
    state.phase === "validating" &&
    !runtimeV2PendingGuidance(state) &&
    !isRuntimeV2EditorDiagnosticRepair(state) &&
    !runtimeV2DirectExecuteReadyForConclusion(state) &&
    (!contract || !hasPendingDirectExecutionContractTargets(state))
  ) {
    const mutationInfo = new Map<string, { count: number; firstSequence: number; latestSequence: number }>();
    for (const receipt of runtimeV2WorkspaceChangeReceipts(state)) {
      if (!("run" in receipt) || receipt.run.runId !== runId) continue;
      for (const evidence of receipt.evidence) {
        if (evidence.kind !== "mutation") continue;
        const path = normalizeValidationWorkspaceCwd(evidence.target, workspace);
        if (!path || path === "." || /[,\r\n`'"]/.test(path) || !files.has(path)) continue;
        if (!evidence.version || !isRuntimeV2FileVersion(evidence.version) || evidence.version.startsWith("deleted")) continue;
        const existing = mutationInfo.get(path);
        if (!existing) {
          mutationInfo.set(path, { count: 1, firstSequence: receipt.sequence, latestSequence: receipt.sequence });
        } else {
          existing.count += 1;
          existing.latestSequence = Math.max(existing.latestSequence, receipt.sequence);
        }
      }
    }
    if (mutationInfo.size > 0) {
      const firstMutationSequence = Math.min(...[...mutationInfo.values()].map(item => item.firstSequence));
      const latestAllMutationSeq = Math.max(...[...mutationInfo.values()].map(item => item.latestSequence));
      let latestValidatingPhaseSeq = 0;
      let latestPostMutationFailureSeq = 0;
      let latestPostMutationPassSeq = 0;
      for (const event of state.events) {
        if (!("run" in event) || event.run.runId !== runId) continue;
        if (event.type === "phase.changed" && event.phase === "validating") {
          latestValidatingPhaseSeq = Math.max(latestValidatingPhaseSeq, event.sequence);
        }
        if (event.sequence <= firstMutationSequence || event.type !== "validation.completed" ||
            !hasRuntimeV2ValidationVerdict(event)) continue;
        if (event.passed) {
          latestPostMutationPassSeq = Math.max(latestPostMutationPassSeq, event.sequence);
        } else {
          latestPostMutationFailureSeq = Math.max(latestPostMutationFailureSeq, event.sequence);
        }
      }
      const postEditVerificationFrontierSeq = Math.max(latestAllMutationSeq, latestValidatingPhaseSeq);
      const commands = scheduledCommandsByKey(state);
      // A diagnostic command may run outside the acceptance contract. Reads,
      // permission denials and replayed receipts are not verification attempts.
      const hasDiagnosticAttempt = state.events.some(event => {
        if (event.sequence <= postEditVerificationFrontierSeq || event.type !== "tool.completed" ||
            event.run.runId !== runId || event.receiptOrigin === "replayed" || event.status === "blocked") return false;
        if (isIsolatedTestAttempt(event)) return true;
        const command = commands.get(event.idempotencyKey);
        return command?.kind === "execute_tool" && command.payload.toolName === "run_command" &&
          (event.status === "succeeded" || event.failureKind === "execution_failed") &&
          !isReadOnlyShellInspectionToolCall("run_command", (command.payload.arguments ?? {}) as Record<string, unknown>);
      });
      const sortedTargets = [...mutationInfo.entries()].sort((a, b) => b[1].latestSequence - a[1].latestSequence);
      for (const [path, info] of sortedTargets) {
        if (latestPostMutationPassSeq > info.latestSequence && latestPostMutationFailureSeq <= latestPostMutationPassSeq) {
          continue;
        }
        const hasValidationFailure = latestPostMutationFailureSeq > Math.max(info.firstSequence, latestPostMutationPassSeq);
        const hasIterativeRevision = info.count >= 2;
        if (!hasValidationFailure && !hasIterativeRevision && !hasDiagnosticAttempt) continue;

        let priorScheduledSeq = 0;
        for (const job of jobs) {
          if (!job.scopeKey.startsWith(RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX) ||
              !job.allowedPaths.includes(path) ||
              job.status !== "completed") continue;
          let seq = job.proactiveKey ? (attempts.get(job.proactiveKey)?.sequence ?? 0) : 0;
          if (!seq) {
            const matchingSchedule = state.events.find(event =>
              event.type === "command.scheduled" &&
              event.command.kind === "schedule_subagents" &&
              event.run.runId === runId &&
              runtimeV2JobMatchesSchedule(job, event.command),
            );
            seq = matchingSchedule?.sequence ?? 0;
          }
          priorScheduledSeq = Math.max(priorScheduledSeq, seq);
        }
        if (priorScheduledSeq > 0 &&
            !(latestPostMutationFailureSeq > priorScheduledSeq && info.latestSequence > priorScheduledSeq)) {
          continue;
        }

        const contractItem = contract?.changes.find(change =>
          change.operation !== "preserve" && change.targets.includes(path),
        );
        const matchingTask = !contractItem
          ? deriveRuntimeV2TurnTasks(state).find(task =>
              task.targets?.some(target => sameRuntimeV2File(target, path, input.workspace || state.turn?.workspaceKey || "")),
            )
          : undefined;
        const scopeContext = contractItem
          ? `Contract change: ${contractItem.change}\nExpected outcome: ${contractItem.expectedOutcome}`
          : matchingTask
            ? `Task scope for ${path}: ${matchingTask.title}${matchingTask.reason ? ` (${matchingTask.reason.slice(0, 160)})` : ""}`
            : `Review ${path} against the overall goal in PARENT_CONTEXT_CAPSULE.`;
        const objective = [
          `Read the current post-mutation version of ${path} and conduct an independent advisory code review.`,
          scopeContext,
          hasValidationFailure
            ? "A post-mutation verification check has failed in this run; inspect for subtle logic bugs, off-by-one/indexing errors, edge cases, and spec mismatches."
            : "Inspect spec compliance, edge cases, boundary conditions, and subtle regressions.",
          "Cite exact file paths and line evidence from your own read_file receipt. Keep findings advisory and do not run acceptance checks.",
        ].join("\n");
        add(
          "review",
          input.language === "zh" ? "改动独立复核" : "Independent change review",
          [path],
          objective,
          ["direct_post_mutation_review", path],
          [path],
          [],
          [],
          RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX,
        );
      }
    }
  }
  const baseline = input.baseline;
  if (isProjectBaselineForWorkspace(baseline, input.workspace || "")) {
    const metadata = baseline.anchors.filter(anchor => (anchor.kind === "manifest" || anchor.kind === "config") && files.has(anchor.path));
    const configPaths = metadata.map(anchor => anchor.path);
    const primaryConfig = (paths: readonly string[]) => {
      const entry = metadata.find(anchor => anchor.kind === "manifest" && paths.includes(anchor.path)) ||
        metadata.find(anchor => paths.includes(anchor.path));
      return entry ? [entry.path] : [];
    };
    if (planning && (input.planningHasExecutableChoice || state.objective.acceptanceEvidenceRequirements?.some(Boolean)) &&
      [...files.keys()].some(path => scopesDisjoint([path], configPaths))) {
      add("explore", input.language === "zh" ? "验收前置条件调查" : "Explore verification prerequisites", configPaths,
        "Find the verification entry point and any unmet prerequisites for the requested acceptance checks. Return concrete requirements with source evidence while the parent designs the changes.",
        ["plan_verification_prerequisites", state.objective.acceptanceEvidenceRequirements || []], primaryConfig(configPaths));
    } else if (hasValidation && (ready.length > 0 || (!approved && writes.length > 0 && state.phase !== "validating"))) {
      const available = configPaths.filter(path => scopesDisjoint([path], writes));
      add("validate", input.language === "zh" ? "验收准备" : "Verification preparation", available,
        "Check test prerequisites and existing configuration for the declared validation. Return concrete requirements for the parent; do not run the validation.",
        ["verification_preparation", validations.map(check => JSON.stringify([check.kind, check.command, "cwd" in check ? check.cwd : null])).sort()],
        primaryConfig(available), ready.length ? ready.flatMap(step => step.targets) : writes);
    }
  }
  if (approved && frontier && (ready.length > 0 || validationInFlight || !hasValidation)) {
    const otherWrites = frontier.steps
      .filter((step) => step.status !== "completed" && step.operation !== "preserve")
      .flatMap((step) => step.targets);
    const dependentsByStep = new Map<number, number[]>();
    approved.plan.draft.steps.forEach((planStep, stepIndex) => {
      for (const depIndex of planStep.dependsOn) {
        const list = dependentsByStep.get(depIndex) || [];
        list.push(stepIndex);
        dependentsByStep.set(depIndex, list);
      }
    });
    const manualVerificationMode = !hasValidation;
    for (const step of frontier.steps) {
      if (step.status !== "completed" || step.operation === "preserve" || step.operation === "delete") continue;
      if (otherWrites.length > 0 && !scopesDisjoint(step.targets, otherWrites)) continue;
      const planStep = approved.plan.draft.steps[step.stepIndex]!;
      const sharesContractEdge = planStep.dependsOn.length > 0 || (dependentsByStep.get(step.stepIndex)?.length || 0) > 0;
      const lacksRequiredValidation = manualVerificationMode || Boolean(
        planStep.criterionIds?.some((criterionId) =>
          !approved.plan.draft.validations.some((v) =>
            v.required && (!v.criterionIds?.length || v.criterionIds.includes(criterionId)),
          ),
        ),
      );
      if (!sharesContractEdge && !lacksRequiredValidation) continue;
      const prerequisitePaths = [...new Set(
        planStep.dependsOn.flatMap((depIndex) => {
          const depStep = approved.plan.draft.steps[depIndex];
          if (!depStep || depStep.operation === "delete") return [];
          return depStep.targets.filter((target) => otherWrites.length === 0 || scopesDisjoint([target], otherWrites));
        }),
      )];
      const auditTargets = [...new Set([...step.targets, ...prerequisitePaths])];
      const contractQuestion = prerequisitePaths.length > 0
        ? `First verify spec compliance (no missing behavior or out-of-scope edits), then check interface compatibility, type conformance, inheritance contracts, edge cases, and test rigor against prerequisite files (${prerequisitePaths.join(", ")}).`
        : "First verify spec compliance (no missing behavior or out-of-scope edits), then check type safety, interface conformance, edge cases, and test rigor.";
      add(
        "review",
        input.language === "zh" ? "高风险改动合同审查" : "Risk review of committed changes",
        auditTargets,
        `Review ${step.targets.join(", ")} against step outcome (${planStep.expectedOutcome}). ${contractQuestion} Prefix any concrete spec-breaking, compile, type, inheritance, or contract-breaking defect with [BLOCKING] (naming exact file path and symbol); prefix clean confirmations or minor notes with [ADVISORY].`,
        ["committed_change_review", step.operation, [...planStep.criterionIds || []].sort()],
        step.targets,
      );
    }
  }
  const [candidate, ...alternatives] = candidates;
  return candidate ? { candidate, alternatives } : { reason: "no_independent_scope" };
}
