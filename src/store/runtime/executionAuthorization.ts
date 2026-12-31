import { mainToolPolicy } from "./executionMainPolicy";
import { artifactScopeDenial } from "./executionArtifactScope";
import { resolveRuntimeV2FullAccessBuiltIn } from "./executionFullAccess";
import { readOnlyNetworkPolicy } from "./readOnlyPolicy";
import {
  getLocalFileReadPathForToolCall,
  isLocalFileReadApproved,
  isPerCallOnlyToolRisk,
} from "../../lib/toolCapabilities";
import { getShellPermissionCommandForTool } from "../../lib/shellAutoApproval";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import { directMutationScopeRejection } from "./executionDirectMutationScope";
import { isAllowedBySessionAutoApprove } from "../../lib/runtimeTools";
import {
  approvedRuntimeV2PlanContinuation,
  type RuntimeV2Command,
} from "../../lib/runtime";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, CREATE_SKILL_TOOL_NAME } from "../../lib/runtime/workspaceReadPolicy";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { runtimeV2InvestigationWriteRejection } from "./executionCapabilityRestrictions";
import { approvedPlanMutationPostImages, validateRuntimeV2MutationLease } from "./correctiveMutationPolicy";
import { runtimeV2MutationLeaseRejectionReason } from "./executionMutationRejection";
import {
  assertRuntimeV2McpDispatchAllowed,
  authorizationFor,
  runtimeV2ToolCapabilityRestriction,
  runtimeV2ToolApprovalCapability,
  runtimeV2ToolRiskForCall,
  type RuntimeV2ToolAuthorizationResult,
} from "./executionAuthorizationContext";
import { desktopControlPreapprovalRejection } from "./executionDesktopValidation";
import {
  authorizeShellCommandForCurrentTurn,
  validatePhaseAndReadOnlyToolScope,
} from "./executionPhaseScopeGuards";
import {
  validateToolAgainstApprovedPlan,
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
  const phaseRejection = validatePhaseAndReadOnlyToolScope({
    ports: input.ports,
    aggregate,
    command: input.command,
    toolName: input.toolName,
    args: input.args,
    target: input.target,
  });
  if (phaseRejection) return phaseRejection;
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
    return authorizeShellCommandForCurrentTurn({
      input,
      state,
      authorization,
      aggregate,
      exposedName,
      args,
      scopedCall,
      catalogSource: catalogResolution.entry.source,
      fullAccess,
      risk,
      hasConsent,
      manualReview,
    });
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
