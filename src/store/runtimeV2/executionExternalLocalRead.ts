import { captureMainReviewTarget, type MainReviewTarget } from "./executionMainReview";
import { runtimeV2FullAccess } from "./executionFullAccess";
import type {
  RuntimeV2Command,
  RuntimeV2EventDraft,
} from "../../lib/runtime-v2";
import {
  authorizeToolForCurrentTurn,
  type RuntimeV2ToolAuthorizationResult,
} from "./executionAuthorization";
import {
  recordToolResultHistory,
  toolCompletionFor,
} from "./executionEvidence";
import { requestRuntimeV2ToolPermission } from "./executionToolPermission";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { getShellPermissionCommandForTool } from "../../lib/shellAutoApproval";
import { shellInputCorrection } from "../../lib/workspaceToolFailure";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { dismissRuntimeV2UnityOfficialMcpOffer } from "./executionUnityOfficialMcp";
import { isTrustedValidationPreflightRejection, TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE, TRUSTED_VALIDATION_PREFLIGHT_REASON } from "./executionValidationCommand";

export type RuntimeV2ToolAuthorizationResolution =
  | {
      readonly allowed: true;
      readonly authorization: RuntimeV2ToolAuthorizationResult;
      readonly mainReview?: MainReviewTarget;
    }
  | {
      readonly allowed: false;
      readonly completion: RuntimeV2EventDraft;
    };

/**
 * Resolve authorization at the effect boundary. Missing Turn consent and
 * concrete per-call review requirements await the existing ActionRequest UI.
 * Policy denials remain ordinary blocked tool completions.
 */
export async function resolveRuntimeV2ToolAuthorization(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly failureContextTarget: string;
  readonly signal?: AbortSignal;
}): Promise<RuntimeV2ToolAuthorizationResolution> {
  input.signal?.throwIfAborted();
  let mainReview: MainReviewTarget | undefined;
  let authorization = await authorizeToolForCurrentTurn(
    input.ports,
    input.toolName,
    input.args,
    { command: input.command, target: input.target },
  );
  input.signal?.throwIfAborted();
  if (
    !authorization.allowed &&
    authorization.approvalRequired === true &&
    authorization.risk
  ) {
    const requestedPath = authorization.localFileReadPath || input.target;
    if (!requestedPath) {
      return {
        allowed: false,
        completion: toolCompletionFor(
          input.ports,
          input.command,
          input.toolName,
          input.args,
          input.failureContextTarget,
          "TOOL_BLOCKED: the per-call approval target is missing.",
          "blocked",
          "not_authorized",
        ),
      };
    }
    mainReview = await captureMainReviewTarget(input.toolName, input.args, input.ports.context.runWorkspace ?? "", input.ports.get);
    input.signal?.throwIfAborted();
    const review = await requestRuntimeV2ToolPermission({
      ports: input.ports,
      command: input.command,
      toolName: input.toolName,
      args: authorization.isolatedRequest ? { ...authorization.isolatedRequest } : input.args,
      target: input.target,
      risk: authorization.risk,
      approvalRequiredCapability: authorization.approvalRequiredCapability,
      permissionTarget: requestedPath,
      shellPermissionDecision: authorization.shellPermissionDecision,
      signal: input.signal,
    });
    // The owner cancellation transaction settles an instruction that never
    // ran. Returning an authorization failure here would race its checkpoint.
    input.signal?.throwIfAborted();
    if (review.action === "reject") {
      const externalRead = authorization.risk === "local_file_read";
      const reason = input.ports.context.phaseLanguage === "en"
        ? externalRead
          ? `The user denied access to the local file outside the workspace: ${requestedPath}.`
          : `The user denied the ${authorization.risk} operation on ${requestedPath}.`
        : externalRead
          ? `用户拒绝了对工作区外本地文件 ${requestedPath} 的读取授权。`
          : `用户拒绝了对 ${requestedPath} 执行 ${authorization.risk} 操作。`;
      const finalMarkdown = input.ports.context.phaseLanguage === "en"
        ? externalRead
          ? `Did not read \`${requestedPath}\`: permission to access this local file outside the workspace was denied. The file was not ingested or read.`
          : `Did not execute \`${input.toolName}\` on \`${requestedPath}\`: the per-call operation was denied.`
        : externalRead
          ? `未读取 \`${requestedPath}\`：你拒绝了工作区外本地文件访问。本轮未导入或读取该文件。`
          : `未对 \`${requestedPath}\` 执行 \`${input.toolName}\`：你拒绝了这次单独授权。`;
      if (input.toolName === ENABLE_UNITY_OFFICIAL_MCP_TOOL) {
        dismissRuntimeV2UnityOfficialMcpOffer(input.ports);
      } else {
        input.ports.live.permissionRejection = { reason, finalMarkdown };
      }
      recordToolResultHistory({
        ports: input.ports,
        command: input.command,
        toolName: input.toolName,
        target: requestedPath,
        status: "blocked",
        content: finalMarkdown,
      });
      input.ports.logStoreEvent("runtime_v2_tool_permission_rejected", {
        turnId: input.command.run.turnId,
        runId: input.command.run.runId,
        commandIdempotencyKey: input.command.idempotencyKey,
        toolName: input.toolName,
        target: requestedPath,
      });
      return {
        allowed: false,
        completion: toolCompletionFor(
          input.ports,
          input.command,
          input.toolName,
          input.args,
          requestedPath,
          finalMarkdown,
          "blocked",
          "not_authorized",
        ),
      };
    }
    if (review.action === "accept") {
      const pendingAuthorization = authorization;
      authorization = await authorizeToolForCurrentTurn(input.ports, input.toolName, input.args, { command: input.command, target: input.target });
      input.signal?.throwIfAborted();
      const sameReview = authorization.approvalRequired === true &&
        authorization.risk === pendingAuthorization.risk &&
        authorization.approvalRequiredCapability === pendingAuthorization.approvalRequiredCapability;
      // The existing permission adapter has fenced this exact Run, command,
      // arguments and (when external) granted path. A new policy denial wins;
      // only that invocation's still-required review is satisfied here.
      if (!authorization.allowed && !sameReview) {
        // Preserve the new denial for the ordinary blocked receipt below.
      } else if (pendingAuthorization.risk === "local_file_read") {
        authorization = { ...authorization, allowed: true, reason: null, approvalRequired: false, allowExternalLocalRead: true };
      } else if (authorization.shellPermissionDecision || pendingAuthorization.shellPermissionDecision) {
        const decision = authorization.shellPermissionDecision || pendingAuthorization.shellPermissionDecision!;
        const command = getShellPermissionCommandForTool(input.toolName, input.args);
        const packet = review.shellPermissionApproval;
        const approved = !!command && decision.command === command &&
          decision.decision !== "deny" &&
          (input.toolName !== "run_isolated_test" || (!!decision.requestDigest &&
            decision.requestDigest === pendingAuthorization.shellPermissionDecision?.requestDigest &&
            decision.requestDigest === packet?.requestDigest && packet.scope === "once")) &&
          (!decision.requiresApproval || packet?.command === command);
        authorization = {
          ...authorization,
          allowed: approved,
          reason: approved ? null : "The shell approval did not match the pending command.",
          approvalRequired: false,
          ...(approved && packet ? { shellPermissionApproval: packet } : {}),
        };
      } else {
        // Per-call risks are intentionally not persisted in policy. The
        // accepted ActionRequest authorizes this exact invocation only.
        authorization = {
          ...authorization,
          allowed: true,
          reason: null,
          approvalRequired: false,
        };
      }
    }
  }
  if (authorization.allowed) {
    return { allowed: true, authorization, ...(mainReview ? { mainReview } : {}) };
  }

  const matchedRule = authorization.shellPermissionDecision?.matchedRule || "";
  const isolatedNewline = input.toolName === "run_isolated_test" && !matchedRule &&
    authorization.reason?.includes("Use one shell line per call");
  const correction = shellInputCorrection(
    isolatedNewline ? "trusted_execution::Newline" : matchedRule,
    input.ports.context.phaseLanguage, input.toolName,
  );
  const trustedShellPreflight =
    input.toolName === "run_command" &&
    (matchedRule.startsWith("trusted_execution::") || isTrustedValidationPreflightRejection(authorization.reason || ""));
  const explicitPath = input.toolName === "run_command" && runtimeV2FullAccess(input.ports, input.command) &&
    (correction?.code === "shell_workspace_path_escape" || correction?.code === "shell_working_directory_change");
  const shellValidation = input.command.kind === "execute_validation" && input.toolName === "run_command";
  const rejectedBeforeValidation = shellValidation && isTrustedValidationPreflightRejection(authorization.reason || "");
  const deniedBeforeValidation = shellValidation && authorization.shellPermissionDecision?.decision === "deny";
  const reasonCode = authorization.invalidInputReason ?? (
    rejectedBeforeValidation
      ? TRUSTED_VALIDATION_PREFLIGHT_REASON
      : correction?.code ||
        (trustedShellPreflight ? TRUSTED_VALIDATION_PREFLIGHT_REASON : undefined) ||
        (deniedBeforeValidation ? "shell_validation_policy_denied" : undefined)
  );
  const zh = input.ports.context.phaseLanguage === "zh";
  const hasExplicitCwd = [input.args.cwd, input.args.workdir, input.args.Cwd]
    .some((value) => typeof value === "string" && value.trim().length > 0);
  const effectiveCwd = getShellToolCwd(input.args);
  const effectiveCwdNote = input.toolName === "run_command" && correction?.code === "shell_workspace_path_escape"
    ? effectiveCwd === "."
      ? zh
        ? hasExplicitCwd
          ? '当前生效 cwd："."（工作区根目录）。'
          : '当前生效 cwd："."（未指定 cwd，默认为工作区根目录）。'
        : hasExplicitCwd
          ? 'Effective cwd: "." (workspace root).'
          : 'Effective cwd: "." (workspace root; cwd was omitted).'
      : zh
        ? `当前生效 cwd：${JSON.stringify(effectiveCwd.slice(0, 160))}。`
        : `Effective cwd: ${JSON.stringify(effectiveCwd.slice(0, 160))}.`
    : undefined;
  const content = [
    authorization.invalidInputReason ? `TOOL_NOT_EXECUTED: ${authorization.reason}`
      : rejectedBeforeValidation ? `TOOL_NOT_EXECUTED: ${TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE}`
      : `TOOL_BLOCKED: ${authorization.reason || `${input.toolName} is not authorized for this Turn.`}`,
    rejectedBeforeValidation ? undefined : explicitPath
      ? zh
        ? "请使用本机绝对路径，工作目录填入 cwd，避免在命令中切换目录、使用 ~、变量或 ..。"
        : "Use literal absolute local paths and set cwd directly. Avoid cd, ~, variables and .. in the command."
      : correction?.hint,
    rejectedBeforeValidation ? undefined : effectiveCwdNote,
  ].filter(Boolean).join("\n");
  recordToolResultHistory({
    ports: input.ports,
    command: input.command,
    toolName: input.toolName,
    target: input.failureContextTarget,
    status: "blocked",
    content,
  });
  input.ports.logStoreEvent("runtime_v2_tool_execution_blocked", {
    turnId: input.command.run.turnId,
    runId: input.command.run.runId,
    commandKey: input.command.idempotencyKey,
    commandKind: input.command.kind,
    toolName: input.toolName,
    target: input.toolName === "run_isolated_test" ? null : input.target || null,
    reason: authorization.reason || "authorization_required",
    ...(reasonCode ? { reasonCode } : {}),
  });
  return {
    allowed: false,
    completion: toolCompletionFor(
      input.ports,
      input.command,
      input.toolName,
      input.args,
      input.failureContextTarget,
      content,
      "blocked",
      authorization.invalidInputReason || authorization.inputPreflightRejected || rejectedBeforeValidation || deniedBeforeValidation ? "not_executed" : "not_authorized",
      undefined,
      undefined,
      reasonCode,
    ),
  };
}
