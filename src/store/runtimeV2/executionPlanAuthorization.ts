import {
  approvedRuntimeV2PlanContinuation,
  deriveRuntimeV2PlanExecutionFrontier,
  deriveRuntimeV2ReviewDispositionLedger,
  isApprovedSameTurnDefectCorrection,
  resolveRuntimeV2PlanMutationScope,
  resolveRuntimeV2PlanValidationScope,
  validateResolveReviewFindingCall,
  validateRuntimeV2TurnTasksSubmission,
} from "../../lib/runtime-v2";
import { comparableMutationVersion, runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime-v2/validationReceipt";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { normalizeValidationWorkspaceCwd, unityValidationInvocations } from "../../lib/validationContract";
import { isWorkspaceMutationToolName, resolveWorkspaceMutationRequests, UNITY_CREATE_SCENE_TOOL } from "../../lib/workspaceMutationTools";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import type {
  RuntimeV2Command,
  TurnAggregateV1,
} from "../../lib/runtime-v2";
import { approvedPlanForCurrentTurn } from "./executionAggregate";
import { validateRuntimeV2ExecutionContractSubmission } from "./executionContract";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { deriveUnityCompilation, deriveUnityShaderImport, unityCheckTargetInProject, unityCompilationTarget, unityShaderImportTarget } from "../../lib/runtime-v2/unityCompilation";

/** A failed C# check can implicate an approved dependency other than the file
 * reporting the error. Both the compiler and this Run must own its current bytes. */
export function approvedCrossFileUnityCorrectionVersion(aggregate: TurnAggregateV1, target: string): string | null {
  if (aggregate.sealedWorkPlan?.draft.sameTurnDefectCorrection !== "authorized" ||
      aggregate.workPlan?.status !== "approved" || !aggregate.run) return null;
  const workspace = aggregate.turn.workspaceKey;
  const path = unityCompilationTarget(target, workspace);
  const check = deriveUnityCompilation(aggregate);
  const result = check?.receipt?.result;
  const root = result?.projectRoot;
  if (!path || !root || result?.status !== "failed" || !unityCheckTargetInProject(path, root) ||
      !result.diagnostics?.some(error => {
        const diagnosticPath = error.file && unityCompilationTarget(error.file, workspace);
        return diagnosticPath && unityCheckTargetInProject(diagnosticPath, root);
      })) return null;
  const version = check?.expectedVersions[path];
  if (!version || !result.targets?.some(entry =>
    unityCompilationTarget(entry.path, workspace) === path && comparableMutationVersion(entry.version) === version)) return null;
  const approval = [...aggregate.events].reverse().find(event => event.type === "work_plan.approved");
  if (!approval || !deriveRuntimeV2PlanExecutionFrontier(aggregate)?.steps.some(step =>
    step.status === "completed" && (step.operation === "create" || step.operation === "modify") &&
    (step.completionSequence ?? -1) > approval.sequence &&
    step.targets.some(candidate => unityCompilationTarget(candidate, workspace) === path))) return null;
  const receipts = runtimeV2WorkspaceChangeReceipts(aggregate);
  for (let index = receipts.length - 1; index >= 0; index--) {
    const event = receipts[index];
    if (event.sequence <= approval.sequence) break;
    if (event.run.runId !== aggregate.run.identity.runId) continue;
    const mutation = event.evidence.find(item => item.kind === "mutation" && unityCompilationTarget(item.target, workspace) === path);
    if (mutation) return comparableMutationVersion(mutation.version) === version ? version : null;
  }
  return null;
}

/** Preserve the exact diagnostic-path repair even for older approvals. */
export function isApprovedUnityCorrection(aggregate: TurnAggregateV1, target: string): boolean {
  if (approvedCrossFileUnityCorrectionVersion(aggregate, target)) return true;
  const workspace = aggregate.turn.workspaceKey;
  const shader = unityShaderImportTarget(target, workspace);
  const resolveTarget = shader ? unityShaderImportTarget : unityCompilationTarget;
  const path = resolveTarget(target, workspace);
  const check = (shader ? deriveUnityShaderImport(aggregate) : deriveUnityCompilation(aggregate))?.receipt?.result;
  if (!path || check?.status !== "failed" ||
      !check.diagnostics?.some(error => error.file && resolveTarget(error.file, workspace) === path)) return false;
  const approval = [...aggregate.events].reverse().find(event => event.type === "work_plan.approved");
  return !!approval && !!deriveRuntimeV2PlanExecutionFrontier(aggregate)?.steps.some(step =>
    step.status === "completed" && step.operation !== "delete" && step.operation !== "preserve" &&
    (step.completionSequence ?? -1) > approval.sequence &&
    step.targets.some(target => resolveTarget(target, workspace) === path));
}

function isApprovedPlanRepair(aggregate: TurnAggregateV1, target: string): boolean {
  return isApprovedUnityCorrection(aggregate, target) ||
    isApprovedSameTurnDefectCorrection({ aggregate, targetPath: target, operation: "modify" });
}

export interface RuntimeV2PlanToolAuthorizationResult {
  readonly missingSourceTargets?: readonly string[];
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly failureKind:
    | "not_authorized"
    | "protocol_invalid"
    | "source_mismatch"
    | null;
  readonly reasonCode: string | null;
}

export function validateToolAgainstApprovedPlan(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly aggregate: TurnAggregateV1;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
}): RuntimeV2PlanToolAuthorizationResult {
  const approved = approvedPlanForCurrentTurn(input.ports);
  if (!approved) {
    return {
      allowed: false,
      reason: "当前 Plan 的批准权威无效或已过期，运行时拒绝执行外部效果。",
      failureKind: "not_authorized",
      reasonCode: "approved_plan_authority_missing",
    };
  }
  const continued = approvedRuntimeV2PlanContinuation(input.aggregate.events);
  const patchRequests = input.toolName === "apply_patch"
    ? resolveWorkspaceMutationRequests(input.toolName, input.args, input.target)
    : undefined;
  const multiTargetPatch = (patchRequests?.length ?? 0) > 1;
  if ((continued || multiTargetPatch) && input.command.kind === "execute_tool" && isWorkspaceMutationToolName(input.toolName)) {
    const requests = input.writeFileTarget ? [{ target: input.writeFileTarget.path,
      operation: input.writeFileTarget.exists ? "modify" : "create" }] :
      patchRequests ?? resolveWorkspaceMutationRequests(input.toolName, input.args, input.target);
    const ready = deriveRuntimeV2PlanExecutionFrontier(input.aggregate)?.steps.filter(step => step.status === "ready") || [];
    const workspace = input.aggregate.turn.workspaceKey;
    const unresolvedWrite = input.toolName === "write_file" && !input.writeFileTarget;
    const scoped = requests.length > 0 && requests.every(request => {
      const target = normalizeValidationWorkspaceCwd(request.target, workspace);
      return target !== null && target !== "." && (ready.some(step =>
        (unresolvedWrite ? step.operation === "create" || step.operation === "modify" : step.operation === request.operation) &&
        step.targets.some(path => normalizeValidationWorkspaceCwd(path, workspace) === target)) ||
        (request.operation === "modify" || unresolvedWrite) && isApprovedPlanRepair(input.aggregate, target));
    });
    if (!scoped) return {
      allowed: false,
      reason: continued
        ? "A continued Plan allows only the exact pending, dependency-ready file operations in its approval."
        : "Each file operation in the patch needs a dependency-ready WorkPlan step or a current approved repair.",
      failureKind: "not_authorized",
      reasonCode: continued ? "continued_plan_mutation_scope" : "approved_plan_mutation_scope",
    };
  }
  if (continued && ["run_command", "execute_command", "send_pty_input"].includes(input.toolName)) {
    const command = typeof input.args.command === "string" ? input.args.command.trim() : "";
    const workspace = input.aggregate.turn.workspaceKey;
    const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(input.args), workspace);
    const exact = command && (input.args.input === undefined || input.args.input === "") && cwd !== null && approved.plan.draft.validations.some(validation =>
      validation.kind === "finite_command" && command === validation.command?.trim() &&
      cwd === normalizeValidationWorkspaceCwd(validation.cwd, workspace));
    if (input.command.kind !== "execute_validation" || !exact ||
      !resolveRuntimeV2PlanValidationScope({ plan: approved.plan, aggregate: input.aggregate, toolName: input.toolName, args: input.args }).allowed) {
      return { allowed: false, reason: "A continued Plan allows only an exact approved finite command from its reviewed validation scope.",
        failureKind: "not_authorized", reasonCode: "continued_plan_command_scope" };
    }
  }
  if (input.toolName === UNITY_CREATE_SCENE_TOOL) {
    const workspace = input.ports.context.runWorkspace || "";
    const scene = typeof input.args.path === "string" ? input.args.path : "";
    const script = typeof input.args.script_path === "string" ? input.args.script_path : "";
    const frontier = deriveRuntimeV2PlanExecutionFrontier(input.aggregate);
    const exactTarget = (paths: readonly string[], target: string) => {
      const normalized = normalizeValidationWorkspaceCwd(target, workspace);
      return normalized !== null && paths.some(path => normalizeValidationWorkspaceCwd(path, workspace) === normalized);
    };
    const sceneReady = scene.startsWith("Assets/") && scene.endsWith(".unity") &&
      frontier?.steps.some(step => step.operation === "create" && step.status === "ready" && exactTarget(step.targets, scene));
    const scriptReady = script.startsWith("Assets/") && script.endsWith(".cs") &&
      frontier?.steps.some(step => step.status === "completed" &&
        step.operation !== "delete" && exactTarget(step.targets, script));
    if (!sceneReady || !scriptReady) return {
      allowed: false, reason: "Unity scene authoring needs the exact approved ready scene and an already committed or preserved script from the Plan. Continue the listed file steps first.",
      failureKind: "not_authorized", reasonCode: "approved_plan_unity_scene_scope",
    };
  }
  if (input.toolName === "run_command" && input.command.kind === "execute_validation" &&
    unityValidationInvocations(String(input.args.command || "")).length > 0 &&
    !resolveRuntimeV2PlanValidationScope({ plan: approved.plan, aggregate: input.aggregate, toolName: input.toolName, args: input.args }).allowed) {
    return { allowed: false, reason: "Run the exact reviewed Unity validator after the approved implementation is complete.",
      failureKind: "not_authorized", reasonCode: "approved_plan_unity_validation_scope" };
  }
  if (input.toolName === "write_file" && input.writeFileTarget) {
    const scope = resolveRuntimeV2PlanMutationScope({
      plan: approved.plan,
      aggregate: input.aggregate,
      requestedTargets: [input.writeFileTarget.path],
      requestedMutations: [{ target: input.writeFileTarget.path, operation: input.writeFileTarget.exists ? "modify" : "create" }],
    });
    if (!scope.allowed && !(input.writeFileTarget.exists && isApprovedPlanRepair(input.aggregate, input.writeFileTarget.path))) return {
      allowed: false, reason: "The actual write_file operation does not match the approved Plan's exact target and create/modify scope.",
      failureKind: "not_authorized", reasonCode: "approved_plan_write_file_operation_scope",
    };
  }
  const hasFailedUnityCheck = [deriveUnityCompilation(input.aggregate), deriveUnityShaderImport(input.aggregate)]
    .some(check => check?.receipt?.result.status === "failed");
  const hasReviewFindings = deriveRuntimeV2ReviewDispositionLedger(input.aggregate).findings.length > 0;
  if (!continued && !multiTargetPatch && input.toolName !== "write_file" && input.command.kind === "execute_tool" &&
      isWorkspaceMutationToolName(input.toolName) &&
      (hasFailedUnityCheck || hasReviewFindings)) {
    const workspace = input.aggregate.turn.workspaceKey;
    const requests = resolveWorkspaceMutationRequests(input.toolName, input.args, input.target);
    const shouldEnforce = (hasFailedUnityCheck && requests.some(request =>
      unityCompilationTarget(request.target, workspace) || unityShaderImportTarget(request.target, workspace))) ||
      hasReviewFindings;
    if (shouldEnforce && !requests.every(request => resolveRuntimeV2PlanMutationScope({
      plan: approved.plan,
      aggregate: input.aggregate,
      requestedTargets: [request.target],
      requestedMutations: [request],
    }).allowed || (request.operation === "modify" && isApprovedPlanRepair(input.aggregate, request.target)))) {
      return { allowed: false, reason: "Fixes must stay within the exact reviewed Plan changes or pre-authorized same-turn repair scope.",
        failureKind: "not_authorized", reasonCode: "approved_plan_mutation_scope" };
    }
  }
  return { allowed: true, reason: null, failureKind: null, reasonCode: null };
}

export function validateResolveReviewFindingToolAuthorization(
  aggregate: TurnAggregateV1 | null,
  args: Readonly<Record<string, unknown>>,
): RuntimeV2PlanToolAuthorizationResult {
  if (!aggregate) {
    return {
      allowed: false,
      reason: "Missing Turn aggregate for resolve_review_finding.",
      failureKind: "not_authorized",
      reasonCode: "review_finding_aggregate_missing",
    };
  }
  const validation = validateResolveReviewFindingCall({ aggregate, args });
  return validation.ok
    ? { allowed: true, reason: null, failureKind: null, reasonCode: null }
    : {
        allowed: false,
        reason: validation.message,
        failureKind: "protocol_invalid",
        reasonCode: "review_finding_disposition_invalid",
      };
}

export function validateUpdateTurnTasksToolAuthorization(
  args: Readonly<Record<string, unknown>>,
  workspaceRoot?: string,
): RuntimeV2PlanToolAuthorizationResult {
  const validation = validateRuntimeV2TurnTasksSubmission(args, { workspaceRoot });
  return validation.ok
    ? { allowed: true, reason: null, failureKind: null, reasonCode: null }
    : {
        allowed: false,
        reason: validation.message,
        failureKind: "protocol_invalid",
        reasonCode: "turn_tasks_invalid",
      };
}

export function validateRecordExecutionContractToolAuthorization(
  aggregate: TurnAggregateV1 | null,
  args: Readonly<Record<string, unknown>>,
): RuntimeV2PlanToolAuthorizationResult {
  const validation = validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args,
  });
  return validation.allowed
    ? { allowed: true, reason: null, failureKind: null, reasonCode: null }
    : {
        allowed: false,
        reason: validation.reason,
        failureKind: "protocol_invalid",
        reasonCode: "execution_contract_invalid",
      };
}

export function executeResolveReviewFindingReceiptJson(
  aggregate: TurnAggregateV1 | null | undefined,
  executionArgs: Readonly<Record<string, unknown>>,
): string {
  if (!aggregate) throw new Error("Missing Turn aggregate for resolve_review_finding.");
  const res = validateResolveReviewFindingCall({ aggregate, args: executionArgs });
  if (!res.ok) throw new Error(res.message);
  return JSON.stringify({
    status: "review_finding_resolved",
    finding_id: res.finding.findingId,
    disposition: res.disposition,
    summary: res.summary,
    verification_evidence_ids: res.verificationEvidenceIds,
    target_paths: res.targetPaths,
    criterion_ids: res.criterionIds,
    breaks_acceptance: res.breaksAcceptance,
    target_hashes: res.targetHashes,
    effect: "no_workspace_change",
  });
}

export function requiresApprovedPlanRepairLease(
  aggregate: TurnAggregateV1,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  target: string,
): boolean {
  return isWorkspaceMutationToolName(toolName) &&
    resolveWorkspaceMutationRequests(toolName, { ...args }, target).some(request =>
      request.operation === "modify" && isApprovedPlanRepair(aggregate, request.target));
}
