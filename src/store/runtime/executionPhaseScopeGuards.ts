import { listAdmittedExternalSkillRoots } from "../../lib/agentSkills";
import { parseApplyPatch } from "../../lib/applyPatchTool";
import { isolatedTestPreflight, shellPermissionPreflight } from "../../lib/ipc";
import { isAllowedBySessionAutoApprove } from "../../lib/runtimeTools";
import {
  canApplyShellAutoReview,
  resolveShellAutoApproval,
} from "../../lib/shellAutoApproval";
import { getShellToolCwd, validateShellToolCwd } from "../../lib/toolExecutionContract";
import type { ToolRiskLevel } from "../../lib/toolCapabilities";
import { isWorkspaceMutationToolName, resolveWorkspaceMutationTargets } from "../../lib/workspaceMutationTools";
import {
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2Command,
} from "../../lib/runtime";
import { pendingValidationFailures, sameUnavailableValidation } from "../../lib/runtime/validationRetry";
import { isRuntimeV2ReadOnlyToolName } from "../../lib/runtime/workspaceReadPolicy";
import { artifactScopeDenial } from "./executionArtifactScope";
import {
  authorizationFor,
  isolatedRequestForReview,
  isRuntimeV2EffectRisk,
  isRuntimeV2ObservationRisk,
  runtimeV2CatalogToolSource,
  runtimeV2ToolRiskForCall,
  type RuntimeV2ToolAuthorizationResult,
} from "./executionAuthorizationContext";
import { RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME } from "./executionContract";
import { desktopControlPreapprovalRejection } from "./executionDesktopValidation";
import { fullAccessCriticalShellDecision, resolveRuntimeV2ShellTarget } from "./executionFullAccess";
import {
  validateRecordExecutionContractToolAuthorization,
  validateResolveReviewFindingToolAuthorization,
  validateUpdateTurnTasksToolAuthorization,
  type RuntimeV2PlanToolAuthorizationResult,
} from "./executionPlanAuthorization";
import {
  activeRuntimeV2ChildWriteConflict,
  activeRuntimeV2SubagentJobWriteConflict,
} from "./executionSubagentWriteScope";
import { browserEvaluateStartCwd } from "./executionToolOutcome";
import type { RuntimeV2ExecutionAuthorization, RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { finiteValidationCommandRejection, isShellInputPreflightRejected } from "./executionValidationCommand";
import { isChatContext } from "./readOnlyPolicy";
import type { TurnAggregateV1 } from "../../lib/runtime/aggregate";

/** Validate phase, read-only, tool-source, contract/task, child-conflict and patch syntax guards before lease checks. */
export function validatePhaseAndReadOnlyToolScope(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly aggregate: TurnAggregateV1 | null;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
}): RuntimeV2PlanToolAuthorizationResult | null {
  const { aggregate } = input;
  if (input.toolName === "save_image" && (aggregate?.strategy !== "execute" || aggregate.workPlan || aggregate.sealedWorkPlan ||
      input.command.kind !== "execute_tool" || !input.ports.context.runWorkspace ||
      runtimeV2CatalogToolSource(authorizationFor(input.ports), input.toolName) !== "built_in")) {
    return { allowed: false, reason: "Saving an image requires a direct project execution.",
      failureKind: "not_authorized", reasonCode: "save_image_scope" };
  }
  if (input.toolName === "inspect_images" && (aggregate?.strategy !== "execute" || aggregate.workPlan ||
      !input.ports.context.runWorkspace || runtimeV2CatalogToolSource(authorizationFor(input.ports), input.toolName) !== "built_in")) {
    return { allowed: false, reason: "Image inspection requires a direct execution workspace.",
      failureKind: "not_authorized", reasonCode: "image_inspection_scope" };
  }
  if (input.toolName === "run_isolated_test" && (aggregate?.strategy !== "execute" ||
      input.command.kind !== "execute_tool" || !input.ports.context.runWorkspace || runtimeV2CatalogToolSource(authorizationFor(input.ports), input.toolName) !== "built_in")) {
    return { allowed: false, reason: "An isolated check needs a direct execution workspace. It cannot replace a reviewed validator.",
      failureKind: "not_authorized", reasonCode: "isolated_test_scope" };
  }
  if (input.toolName === "computer_use") {
    const rejection = desktopControlPreapprovalRejection(input);
    if (rejection) return rejection;
  }
  const durableChildWritePending = (aggregate?.subagents || []).some(
    (job) =>
      (job.status === "queued" || job.status === "running") &&
      job.taskKind === "implement" &&
      job.accessMode === "write",
  );
  const authorization = authorizationFor(input.ports);
  const catalogSource = runtimeV2CatalogToolSource(
    authorization,
    input.toolName,
  );
  const denial = artifactScopeDenial(input.ports, input.toolName, catalogSource, input.command);
  if (denial) return { allowed: false, reason: denial, failureKind: "not_authorized", reasonCode: "chat_artifact_scope" };
  const catalogRisk = runtimeV2ToolRiskForCall(
    authorization,
    input.toolName,
    input.args,
    {
      workspace: input.ports.context.runWorkspace,
      workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input.ports),
      approvedLocalFileReadPaths:
        input.ports.get()?.approvedLocalFileReadPaths,
    },
  );
  if (
    ["knowledge_search", "knowledge_get_excerpt"].includes(input.toolName) &&
    (!input.ports.context.knowledgeContext?.references.length || ["stale", "error"].includes(input.ports.context.knowledgeContext.state))
  ) return { allowed: false, reason: "本条消息没有可用的已选择资料范围。", failureKind: "not_authorized", reasonCode: "knowledge_scope_required" };
  if (
    (aggregate?.strategy === "chat" || isChatContext(input.ports)) &&
    (catalogSource !== "built_in" || !["load_skill", "tool_search", "web_search", "web_fetch", "knowledge_search", "knowledge_get_excerpt"].includes(input.toolName) || input.command.kind === "execute_validation")
  ) {
    return { allowed: false, reason: "Chat 仅允许已接纳的 Skill 与网络读取。", failureKind: "not_authorized", reasonCode: "chat_read_only_authority" };
  }
  if (
    input.command.kind === "execute_validation" &&
    catalogSource !== "built_in"
  ) {
    return {
      allowed: false,
      reason:
        "当前验收窗口只接受 Runtime 拥有结构化判定契约的内置 validator；MCP transport success 不能作为验收结果。",
      failureKind: "protocol_invalid",
      reasonCode: "validation_tool_source_untrusted",
    };
  }
  if (input.toolName === RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME) {
    return validateResolveReviewFindingToolAuthorization(aggregate, input.args);
  }
  if (input.toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
    return validateUpdateTurnTasksToolAuthorization(
      input.args,
      aggregate?.turn.workspaceKey || input.ports.context.runWorkspace || undefined,
    );
  }
  if (input.toolName === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME) {
    return validateRecordExecutionContractToolAuthorization(aggregate, input.args);
  }
  if (
    input.command.kind === "execute_validation" &&
    (
      (input.ports.live.childWriteScopes?.size || 0) > 0 ||
      durableChildWritePending
    )
  ) {
    return {
      allowed: false,
      reason:
        "实现子智能体仍持有待汇合的写入事务；必须先 wait_subagents 并提交或丢弃这些事务，才能验证最终工作区版本。",
      failureKind: "not_authorized",
      reasonCode: "active_child_write_pending",
    };
  }
  if (
    input.command.kind === "execute_validation" &&
    input.toolName === "run_command"
  ) {
    const command = String(
      input.args.command || input.args.cmd || "",
    ).trim();
    const rejection = finiteValidationCommandRejection(command);
    if (rejection) {
      return {
        allowed: false,
        reason: rejection.message,
        failureKind: "protocol_invalid",
        reasonCode: rejection.reasonCode,
      };
    }
    if (aggregate?.strategy === "execute") {
      if (
        pendingValidationFailures(aggregate).some(failure =>
          sameUnavailableValidation(aggregate, failure, input.args, input.command.payload.projectValidationManifestVersion))
      ) {
        return {
          allowed: false,
          reason:
            `上次在目录 ${JSON.stringify(getShellToolCwd(input.args))} 启动 ${JSON.stringify(command)} 时失败。请核对项目脚本、工作目录和依赖。可在授权范围内纠正目录，仍须满足原验收要求。`,
          failureKind: "not_authorized",
          reasonCode: "failed_validation_command_repeated",
        };
      }
    }
  }
  if (
    aggregate?.strategy === "analyze" &&
    (
      (
        !(catalogSource === "built_in" && isRuntimeV2ReadOnlyToolName(input.toolName)) &&
        !(
          catalogSource === "mcp" &&
          isRuntimeV2ObservationRisk(catalogRisk)
        )
      ) ||
      input.command.kind === "execute_validation"
    )
  ) {
    return {
      allowed: false,
      reason: "工作区只读任务没有修改或验证效果权限。",
      failureKind: "not_authorized",
      reasonCode: "workspace_read_only_authority",
    };
  }
  if (
    aggregate?.strategy === "plan" &&
    catalogSource === "mcp" &&
    isRuntimeV2EffectRisk(catalogRisk)
  ) {
    return {
      allowed: false,
      reason:
        "已批准 WorkPlan 只为精确工作区操作授予效果范围；当前 MCP 效果没有可验证的 Plan 目标契约。",
      failureKind: "not_authorized",
      reasonCode: "approved_plan_mcp_effect_scope_missing",
    };
  }
  if (
    input.command.kind === "execute_tool" &&
    isWorkspaceMutationToolName(input.toolName)
  ) {
    const requestedTargets = resolveWorkspaceMutationTargets(
      input.toolName,
      input.args,
      input.target,
    );
    const childConflict = activeRuntimeV2ChildWriteConflict({
      live: input.ports.live,
      targets: requestedTargets,
    }) || activeRuntimeV2SubagentJobWriteConflict({
      jobs: aggregate?.subagents || [],
      targets: requestedTargets,
    });
    if (childConflict) {
      return {
        allowed: false,
        reason: [
          "目标正由实现子智能体持有排他写入所有权。",
          `child=${childConflict.jobId}`,
          `scope=${childConflict.scope.join(", ")}`,
          "请继续处理不重叠工作，并在需要这些修改时 wait_subagents。",
        ].join(" "),
        failureKind: "not_authorized",
        reasonCode: "active_child_write_scope_conflict",
      };
    }
  }
  if (input.toolName === "apply_patch") {
    const parsed = parseApplyPatch(String(input.args.patch || ""));
    if (!parsed.ok) return {
      allowed: false, reason: parsed.error || "Invalid patch.",
      failureKind: "protocol_invalid", reasonCode: "mutation_preflight_invalid_patch",
    };
  }
  return null;
}

/** Authorize shell, isolated test, and browser_evaluate invocations using live policy and preflight. */
export async function authorizeShellCommandForCurrentTurn(params: {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly state: any;
  readonly authorization: RuntimeV2ExecutionAuthorization;
  readonly aggregate: TurnAggregateV1 | null;
  readonly exposedName: string;
  readonly args: Record<string, unknown>;
  readonly scopedCall?: { readonly command: RuntimeV2Command; readonly target: string };
  readonly catalogSource: "built_in" | "mcp";
  readonly fullAccess: boolean;
  readonly risk: ToolRiskLevel;
  readonly hasConsent: boolean;
  readonly manualReview: {
    allowed: false;
    reason: string;
    allowExternalLocalRead: boolean;
    approvalRequired: boolean;
    approvalRequiredCapability: import("../../lib/turnCapabilities").TurnCapability;
    risk: ToolRiskLevel;
    localFileReadPath?: string;
  } | null;
}): Promise<RuntimeV2ToolAuthorizationResult> {
  const { input, state, authorization, aggregate, exposedName, args, scopedCall, catalogSource, fullAccess, risk, hasConsent, manualReview } = params;
  const local = exposedName === "run_isolated_test"
    ? isolatedRequestForReview(aggregate, input.context, scopedCall?.command, args) : undefined;
  if (local && "denial" in local) return local.denial;
  const isolatedRequest = local?.request;
  const target = resolveRuntimeV2ShellTarget(input, scopedCall?.command, exposedName, fullAccess);
  if ("denial" in target) return target.denial;
  const shellCwd = exposedName === "run_command" ? getShellToolCwd(args) : ".";
  const isWorkspaceRootCwd = (shellCwd.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".") === ".";
  const forwardShellCwd = exposedName === "run_command" && !isWorkspaceRootCwd && !validateShellToolCwd(shellCwd);
  const extraReadRoots = exposedName === "run_command" && typeof listAdmittedExternalSkillRoots === "function"
    ? listAdmittedExternalSkillRoots(input.context.skillCatalog)
    : [];
  const extraRootsOption = extraReadRoots.length > 0 ? { extraReadRoots } : {};
  const shell = await resolveShellAutoApproval({
    toolName: exposedName,
    args: isolatedRequest ? { ...isolatedRequest } : args,
    workspace: target.workspace,
    preflight: isolatedRequest ? () => isolatedTestPreflight(target.workspace, isolatedRequest)
      : exposedName === "browser_evaluate" ? (command, workspace) => shellPermissionPreflight(command, workspace, { cwd: browserEvaluateStartCwd(args) })
      : target.fullCommand || scopedCall?.command.kind === "execute_validation"
      ? (command, workspace) => shellPermissionPreflight(command, workspace, { cwd: getShellToolCwd(args), ...(target.fullCommand ? { fullAccess: true } : {}), ...extraRootsOption })
      : forwardShellCwd
      ? (command, workspace) => shellPermissionPreflight(command, workspace, { cwd: shellCwd, ...extraRootsOption })
      : extraReadRoots.length > 0
      ? (command, workspace) => shellPermissionPreflight(command, workspace, extraRootsOption)
      : shellPermissionPreflight,
  });
  if (shell.error || shell.decision?.decision === "deny") {
    const inputPreflightRejected = isShellInputPreflightRejected(exposedName, shell);
    return {
      allowed: false,
      reason: shell.error || shell.decision?.reviewReason || "该 Shell 命令已被权限策略拒绝。",
      allowExternalLocalRead: false,
      ...(inputPreflightRejected ? { inputPreflightRejected: true } : {}),
      ...(shell.decision ? { shellPermissionDecision: shell.decision } : {}),
    };
  }
  const binding = isolatedRequest ? { isolatedRequest } : {};
  const critical = fullAccessCriticalShellDecision(target.fullCommand, shell.decision, authorization.policy.disabledRiskLevels, manualReview);
  if (critical) return critical;
  if (manualReview) return { ...manualReview, ...binding, ...(shell.decision ? { shellPermissionDecision: shell.decision } : {}) };
  const autoReviewAllowed = state.autoApproveTools === true &&
    isAllowedBySessionAutoApprove(risk, catalogSource, state.autoApproveToolScopes, authorization.policy) &&
    (exposedName !== "browser_evaluate" || isAllowedBySessionAutoApprove("shell", catalogSource, state.autoApproveToolScopes, authorization.policy));
  if (!hasConsent || !canApplyShellAutoReview(shell) ||
    (shell.decision?.decision === "ask" && !autoReviewAllowed)) {
    return {
      allowed: false,
      ...binding,
      reason: "该 Shell 命令需要单独审批，未执行。",
      allowExternalLocalRead: false,
      approvalRequired: true,
      risk,
      ...(shell.decision ? { shellPermissionDecision: shell.decision } : {}),
    };
  }
  return {
    allowed: true,
    reason: null,
    allowExternalLocalRead: false,
    ...binding,
    ...(shell.approval ? { shellPermissionApproval: shell.approval } : {}),
  };
}
