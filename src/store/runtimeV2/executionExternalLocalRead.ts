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
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { dismissRuntimeV2UnityOfficialMcpOffer } from "./executionUnityOfficialMcp";
import { isTrustedValidationPreflightRejection, TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE, TRUSTED_VALIDATION_PREFLIGHT_REASON } from "./executionValidationCommand";

const shellDenialRecovery = new Map([
  ["trusted_execution::CommandSubstitution", {
    code: "trusted_execution_rejected",
    en: "Run the inner command separately and use its returned value as a literal argument.",
    zh: "先单独执行内部命令，再将返回值作为字面量参数传入。",
  }],
  ["trusted_execution::PathnameExpansion", {
    code: "shell_pathname_expansion",
    en: 'Reuse exact paths from earlier results. For filename patterns use glob_search or pass a quoted pattern to find -name, such as "*.hlsl". Use grep_search for text.',
    zh: '复用前面返回的精确路径。文件名模式用 glob_search 或把 "*.hlsl" 这样的模式作为带引号的 find -name 参数。搜索正文用 grep_search。',
  }],
  ["trusted_execution::WorkingDirectoryChange", {
    code: "shell_working_directory_change",
    en: "Set the run_command cwd field to the exact workspace-relative directory and use literal paths in the command.",
    zh: "把精确的工作区相对目录填入 run_command 的 cwd 字段，命令内使用确定的路径。",
  }],
  ["trusted_execution::WorkspacePathEscape", {
    code: "shell_workspace_path_escape",
    en: "Paths resolve relative to the effective cwd (the workspace root '.' when cwd is omitted). Use workspace-relative paths that remain inside the workspace from the effective cwd (or run from the workspace root '.'). For project dependencies, reuse the resolved package path inside the workspace. Use run_isolated_test for disposable probes when available.",
    zh: "命令中的路径相对于当前生效的 cwd 解析（未指定 cwd 时默认为工作区根目录 '.'）。请使用在当前生效 cwd 下仍留在工作区内的工作区相对路径（或改从工作区根目录 '.' 运行）。调查项目依赖时复用工作区内实际解析的包路径。如需一次性测试，可选用工具列表中的 run_isolated_test。",
  }],
  ["trusted_execution::VariableExpansion", {
    code: "shell_variable_expansion",
    en: "run_command already captures and returns the exit code automatically, so appending $? (or using shell variables like $VAR) is unnecessary and disallowed. Re-run with literal arguments without $? or variable expansion.",
    zh: "run_command 会自动捕获并返回退出码，无需也不允许追加 $? 或使用 Shell 变量（如 $VAR）。请去掉 $? 与变量展开，改用字面量参数直接执行。",
  }],
  ["trusted_execution::Newline", {
    code: "shell_multiline_command",
    en: "Use one shell line per call. Join dependent steps with && or split into separate calls.",
    zh: "每次调用请使用单行命令；有依赖的步骤用 && 连接，或拆分为多次调用。",
  }],
]);

const isolatedShellDenialRecovery = new Map([
  ["trusted_execution::WorkingDirectoryChange", {
    code: "shell_working_directory_change",
    en: "Isolated tests do not allow cd and have no cwd parameter. Commands run from the staging root where staged sources keep their workspace-relative paths; reference staged relative paths directly or place a test script in files.",
    zh: "隔离测试不允许使用 cd，也没有 cwd 参数。命令从临时目录根执行，源码保留工作区相对路径；请直接引用相对路径（如 subdir/file），或将测试脚本写入 files 后单行运行。",
  }],
  ["trusted_execution::WorkspacePathEscape", {
    code: "shell_workspace_path_escape",
    en: "Command referenced a path outside the staging directory or used '..'. Staged sources live at their workspace-relative paths under the staging root; use relative paths without '..'.",
    zh: "命令引用了隔离目录外的路径或包含 ..，未执行。隔离测试中的源码位于临时目录根下的工作区相对路径，请直接使用不带 .. 的相对路径。",
  }],
  ["trusted_execution::Newline", {
    code: "shell_multiline_command",
    en: "Isolated test commands must be a single shell line (multi-line heredocs are not permitted). Place multi-line scripts in files and run that file in one line.",
    zh: "隔离测试命令必须为单行（不支持多行 heredoc）。请将多行测试脚本写入 files，再用单行命令运行该临时文件。",
  }],
]);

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
  const isolatedMultilineFallback = input.toolName === "run_isolated_test" && !matchedRule &&
    typeof authorization.reason === "string" && authorization.reason.includes("Use one shell line per call")
    ? isolatedShellDenialRecovery.get("trusted_execution::Newline")
    : undefined;
  const correction = input.toolName === "run_isolated_test"
    ? isolatedShellDenialRecovery.get(matchedRule) || shellDenialRecovery.get(matchedRule) || isolatedMultilineFallback
    : shellDenialRecovery.get(matchedRule);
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
      : correction?.[input.ports.context.phaseLanguage],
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
