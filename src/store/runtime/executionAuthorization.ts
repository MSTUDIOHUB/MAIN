import { mainToolPolicy } from "./executionMainPolicy";
import { artifactScopeDenial } from "./executionArtifactScope";
import { fullAccessCriticalShellDecision, resolveRuntimeV2FullAccessBuiltIn, resolveRuntimeV2ShellTarget } from "./executionFullAccess";
import { isChatContext, readOnlyNetworkPolicy } from "./readOnlyPolicy";
import {
  getLocalFileReadPathForToolCall,
  isLocalFileReadApproved,
  isPerCallOnlyToolRisk,
} from "../../lib/toolCapabilities";
import { isolatedTestPreflight, shellPermissionPreflight } from "../../lib/ipc";
import { listAdmittedExternalSkillRoots } from "../../lib/agentSkills";
import { parseApplyPatch } from "../../lib/applyPatchTool";
import { pendingValidationFailures, sameUnavailableValidation } from "../../lib/runtime/validationRetry";
import { getShellToolCwd, validateShellToolCwd } from "../../lib/toolExecutionContract";
import {
  canApplyShellAutoReview,
  getShellPermissionCommandForTool,
  resolveShellAutoApproval,
} from "../../lib/shellAutoApproval";
import { isWorkspaceMutationToolName, resolveWorkspaceMutationTargets } from "../../lib/workspaceMutationTools";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import { directMutationScopeRejection } from "./executionDirectMutationScope";
import { isAllowedBySessionAutoApprove } from "../../lib/runtimeTools";
import {
  approvedRuntimeV2PlanContinuation,
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2Command,
} from "../../lib/runtime";
import {
  ENABLE_UNITY_OFFICIAL_MCP_TOOL, CREATE_SKILL_TOOL_NAME,
  isRuntimeV2ReadOnlyToolName,
} from "../../lib/runtime/workspaceReadPolicy";
import { aggregateForCurrentTurn } from "./executionAggregate";
import {
  activeRuntimeV2ChildWriteConflict,
  activeRuntimeV2SubagentJobWriteConflict,
} from "./executionSubagentWriteScope";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { finiteValidationCommandRejection, isShellInputPreflightRejected } from "./executionValidationCommand";
import { runtimeV2InvestigationWriteRejection } from "./executionCapabilityRestrictions";
import { approvedPlanMutationPostImages, validateRuntimeV2MutationLease } from "./correctiveMutationPolicy";
import { runtimeV2MutationLeaseRejectionReason } from "./executionMutationRejection";
import { RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME } from "./executionContract";
import {
  assertRuntimeV2McpDispatchAllowed,
  authorizationFor,
  isolatedRequestForReview,
  runtimeV2ToolCapabilityRestriction,
  runtimeV2ToolApprovalCapability,
  isRuntimeV2EffectRisk,
  isRuntimeV2ObservationRisk,
  runtimeV2CatalogToolSource,
  runtimeV2ToolRiskForCall,
  type RuntimeV2ToolAuthorizationResult,
} from "./executionAuthorizationContext";
import { browserEvaluateStartCwd } from "./executionToolOutcome";
import { desktopControlPreapprovalRejection } from "./executionDesktopValidation";
import {
  validateRecordExecutionContractToolAuthorization,
  validateResolveReviewFindingToolAuthorization,
  validateToolAgainstApprovedPlan,
  validateUpdateTurnTasksToolAuthorization,
  type RuntimeV2PlanToolAuthorizationResult,
} from "./executionPlanAuthorization";

export {
  authorizationFor,
  compactTextEnvelopeCatalog,
  createRuntimeV2ExecutionAuthorization,
  providerToolDefinitionsForCommand,
  RUNTIME_V2_VALIDATION_TOOL_NAMES,
  type RuntimeV2ToolAuthorizationResult,
} from "./executionAuthorizationContext";

export { runtimeV2ProviderActionWindowFor } from "./executionProviderActionWindow";
export {
  finiteValidationCommandRejection,
  type RuntimeV2FiniteValidationRejection,
} from "./executionValidationCommand";
export { runtimeV2MutationLeaseRejectionReason } from "./executionMutationRejection";

export function validateToolAgainstPhaseAndPlan(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
  readonly deferDirectDeleteSourceLease?: boolean;
}): RuntimeV2PlanToolAuthorizationResult {
  const aggregate = aggregateForCurrentTurn(input.ports);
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
  const leaseRejection = (requireApprovedPlanSource = false, approvedPostImages?: ReadonlyMap<string, string>) => {
    // write_file is creation-capable, not create-only. Its operation and lease
    // requirement cannot be decided until trusted preflight observes the target.
    if (input.toolName === "write_file" && !input.writeFileTarget) return null;
    const lease = validateRuntimeV2MutationLease({
      ports: input.ports, toolCallId: String(input.command.payload.toolCallId || ""),
      toolName: input.toolName, args: input.args, target: input.target,
      writeFileTarget: input.writeFileTarget, requireApprovedPlanSource, approvedPostImages,
    });
    if (!lease || lease.allowed) return null;
    return {
      allowed: false as const,
      reason: input.writeFileTarget?.exists
        ? "WRITE_FILE_SOURCE_NOT_CURRENT: Overwriting requires the exact target's complete current-version source in this provider request; internal preflight reads do not grant that lease. Read or replay the complete target before retrying."
        : runtimeV2MutationLeaseRejectionReason({
            toolName: input.toolName, unexpectedTargets: lease.unexpectedTargets,
            leaseTargets: lease.leases.map(entry => entry.target), recoveryExcerpt: lease.recoveryExcerpt,
          }),
      failureKind: lease.reasonCode === "mutation_source_text_mismatch" ? "source_mismatch" as const : "protocol_invalid" as const,
      reasonCode: lease.reasonCode,
      missingSourceTargets: lease.unexpectedTargets,
    };
  };
  if (input.toolName === "write_file" && input.writeFileTarget) {
    const rejected = leaseRejection();
    if (rejected) return rejected;
  }
  if (input.toolName === "unity_create_scene") {
    if (aggregate?.strategy === "plan") return validateToolAgainstApprovedPlan({ ...input, aggregate });
    return { allowed: false, reason: "Unity scene authoring requires an approved WorkPlan.",
      failureKind: "not_authorized", reasonCode: "approved_plan_unity_scene_scope" };
  }
  if (aggregate?.strategy !== "plan") {
    if (input.command.kind === "execute_tool" && isWorkspaceMutationToolName(input.toolName)) {
      const scope = directMutationScopeRejection(aggregate, input, input.ports.context.runWorkspace ?? "");
      if (scope) return scope;
      const deferredDelete = aggregate?.strategy === "execute" && input.toolName === "delete_workspace_path" && input.deferDirectDeleteSourceLease;
      const rejected = deferredDelete ? null : leaseRejection();
      if (rejected) return rejected;
    }
    return { allowed: true, reason: null, failureKind: null, reasonCode: null };
  }
  const plan = validateToolAgainstApprovedPlan({ ...input, aggregate });
  if (!plan.allowed) return plan;
  const postImages = input.command.kind === "execute_tool" &&
    approvedPlanMutationPostImages(aggregate, input.toolName, input.args, input.target, input.writeFileTarget);
  return postImages && leaseRejection(true, postImages) || plan;
}

export async function authorizeToolForCurrentTurn(
  input: RuntimeV2ExecutionPortsInput,
  name: string,
  args: Record<string, unknown>,
  scopedCall?: { readonly command: RuntimeV2Command; readonly target: string },
): Promise<RuntimeV2ToolAuthorizationResult> {
  const state = input.get();
  const authorization = authorizationFor(input);
  const catalogResolution = authorization.toolCatalog.lookup(name);
  if (
    catalogResolution.status !== "resolved" ||
    (
      catalogResolution.entry.source !== "built_in" &&
      catalogResolution.entry.source !== "mcp"
    )
  ) {
    return {
      allowed: false,
      reason: `当前运行时未提供工具 ${name}。`,
      allowExternalLocalRead: false,
    };
  }
  const exposedName = catalogResolution.entry.exposedName;
  const denial = artifactScopeDenial(input, exposedName, catalogResolution.entry.source, scopedCall?.command);
  if (denial) return { allowed: false, reason: denial, allowExternalLocalRead: false };
  const main = mainToolPolicy(aggregateForCurrentTurn(input), exposedName, args, catalogResolution.entry.source, input);
  if (main.denial) return { allowed: false, allowExternalLocalRead: false, reason: main.denial };
  if (exposedName === "computer_use") {
    const rejection = desktopControlPreapprovalRejection({ ports: input, command: scopedCall?.command, args });
    if (rejection) return { allowed: false, reason: rejection.reason, allowExternalLocalRead: false };
  }
  const restriction = runtimeV2ToolCapabilityRestriction(input, exposedName, args);
  if (restriction) return {
    allowed: false,
    reason: `TURN_CAPABILITY_RESTRICTED: ${restriction}`,
    allowExternalLocalRead: false,
  };
  const investigationDenial = runtimeV2InvestigationWriteRejection(input, Boolean(scopedCall), exposedName);
  if (investigationDenial) return { allowed: false, reason: investigationDenial, allowExternalLocalRead: false };
  const { fullAccess, denial: globalDenial } = resolveRuntimeV2FullAccessBuiltIn(
    input, catalogResolution.entry.source, catalogResolution.entry.executionName, scopedCall?.command,
  );
  if (globalDenial) return globalDenial;
  const localFileReadPath = getLocalFileReadPathForToolCall(
    exposedName,
    args,
    input.context.runWorkspace,
    fullAccess,
  );
  // Approval changes whether the call needs review; it must not erase the
  // fact that execution still crosses the workspace boundary. Preserve the
  // boundary risk so the executor receives allowExternalLocalRead exactly
  // for the approved target.
  const risk = localFileReadPath
    ? "local_file_read"
    : runtimeV2ToolRiskForCall(
        authorization,
        exposedName,
        args,
        {
          workspace: input.context.runWorkspace,
          workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input),
          approvedLocalFileReadPaths: state.approvedLocalFileReadPaths,
        },
      );
  const capability = authorization.capabilityRegistry.tools[exposedName];
  if (
    !risk ||
    !capability?.enabled ||
    authorization.policy.disabledRiskLevels.includes(risk)
  ) {
    return {
      allowed: false,
      reason: `工具 ${name} 的 ${risk} 权限已被当前策略禁用。`,
      allowExternalLocalRead: false,
    };
  }
  if (catalogResolution.entry.source === "mcp" && catalogResolution.entry.serverUrl) {
    try {
      assertRuntimeV2McpDispatchAllowed({
        state,
        authorization,
        serverUrl: catalogResolution.entry.serverUrl,
        toolName: catalogResolution.entry.executionName,
        entry: catalogResolution.entry,
        risk,
        workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input),
      });
    } catch (error) {
      return {
        allowed: false,
        reason: error instanceof Error ? error.message : String(error),
        allowExternalLocalRead: false,
      };
    }
  }
  if (exposedName === ENABLE_UNITY_OFFICIAL_MCP_TOOL && Object.keys(args).length) {
    return { allowed: false, reason: "The Unity Official MCP setting takes no arguments.", allowExternalLocalRead: false };
  }
  const approvalRequiredCapability = main.review || exposedName === ENABLE_UNITY_OFFICIAL_MCP_TOOL || exposedName === CREATE_SKILL_TOOL_NAME
    ? "external_interaction" : runtimeV2ToolApprovalCapability(input, exposedName, args);
  const manualReview = approvalRequiredCapability ? {
    allowed: false as const,
    reason: "This Turn requires separate human approval for this action.",
    allowExternalLocalRead: false,
    approvalRequired: true,
    approvalRequiredCapability,
    risk,
    ...(localFileReadPath ? { localFileReadPath } : {}),
  } : null;
  if (risk === "external_read") {
    const networkTool = catalogResolution.entry.source === "built_in" && (exposedName === "web_search" || exposedName === "web_fetch");
    if (networkTool && !readOnlyNetworkPolicy(input).enabled) {
      return { allowed: false, reason: "当前会话未启用网络访问。", allowExternalLocalRead: false };
    }
  }
  const shellCommand = risk === "shell" || getShellPermissionCommandForTool(exposedName, args);
  if (manualReview && !shellCommand) return manualReview;
  if (risk === "read_only" || risk === "external_read") {
    return { allowed: true, reason: null, allowExternalLocalRead: false };
  }
  if (risk === "local_file_read") {
    const pathApproved = !!localFileReadPath && isLocalFileReadApproved(localFileReadPath, state.approvedLocalFileReadPaths);
    const sessionApproved = state.autoApproveTools === true && isAllowedBySessionAutoApprove(
      risk, catalogResolution.entry.source, state.autoApproveToolScopes, authorization.policy,
    );
    const approved = pathApproved || sessionApproved;
    input.logStoreEvent?.("runtime_v2_local_read_authorized", {
      sessionKey: input.context.runSessionKey, turnId: input.context.turnId, risk, autoApproveTools: state.autoApproveTools === true,
      scopes: state.autoApproveToolScopes || [], decision: approved ? "allow" : "ask",
      source: pathApproved ? "exact_path" : sessionApproved ? "session_scope" : "human_required",
    });
    return approved
      ? { allowed: true, reason: null, allowExternalLocalRead: true }
      : {
          allowed: false,
          reason: "读取工作区外本地文件需要用户明确授权。",
          allowExternalLocalRead: false,
          approvalRequired: true,
          risk,
          ...(localFileReadPath ? { localFileReadPath } : {}),
        };
  }
  const consent = state.currentTurnExecutionConsent;
  const aggregate = scopedCall ? aggregateForCurrentTurn(input) : null;
  const continuedConsent = scopedCall && aggregate?.strategy === "plan" &&
    scopedCall.command.run.turnId === aggregate.turn.turnId && scopedCall.command.run.runId === aggregate.run?.identity.runId &&
    catalogResolution.entry.source === "built_in" &&
    ((risk === "workspace_write" && isWorkspaceMutationToolName(exposedName)) ||
      (risk === "shell" && exposedName === "run_command" && scopedCall.command.kind === "execute_validation")) &&
    approvedRuntimeV2PlanContinuation(aggregate.events) &&
    validateToolAgainstApprovedPlan({ ports: input, aggregate, command: scopedCall.command, toolName: exposedName, args, target: scopedCall.target }).allowed;
  const hasConsent = (consent?.turnId === input.context.turnId && consent.granted === true) || Boolean(continuedConsent);
  // A dangerous shell command is classified as destructive, but still needs
  // the shell guard's exact decision/approval packet at the execution boundary.
  if (shellCommand) {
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
      isAllowedBySessionAutoApprove(risk, catalogResolution.entry.source, state.autoApproveToolScopes, authorization.policy) &&
      (exposedName !== "browser_evaluate" || isAllowedBySessionAutoApprove("shell", catalogResolution.entry.source, state.autoApproveToolScopes, authorization.policy));
    // Turn consent authorizes the task, while only the explicit session
    // Auto Review scope may turn a shell-policy ask into an approval packet.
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
  if (!hasConsent) {
    return {
      allowed: false,
      reason: `执行 ${risk} 工具前需要本轮执行授权。`,
      allowExternalLocalRead: false,
      approvalRequired: true,
      risk,
    };
  }
  if (risk === "workspace_write") {
    return { allowed: true, reason: null, allowExternalLocalRead: false };
  }
  if (isPerCallOnlyToolRisk(risk)) {
    return {
      allowed: false,
      reason: `工具 ${name} 的 ${risk} 权限需要单次审批，不能复用本轮授权。`,
      allowExternalLocalRead: false,
      approvalRequired: true,
      risk,
    };
  }
  return {
    allowed: true,
    reason: null,
    allowExternalLocalRead: false,
  };
}
