import { compactDebugString } from "../../lib/debugLog";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd, type ValidationCommandAnalysis } from "../../lib/validationContract";
import { shellPermissionPreflight } from "../../lib/ipc";
import { shellInputCorrection } from "../../lib/workspaceToolFailure";
import type { RuntimeV2ExecutionContractValidation } from "../../lib/runtime/executionContract";

export interface RuntimeV2FiniteValidationRejection {
  readonly reasonCode: "finite_validation_contract_required";
  readonly rejectionReason: string;
  readonly message: string;
}

export function isTrustedValidationPreflightRejection(message: string): boolean {
  return /^(?:TRUSTED_EXECUTION_REJECTED|WORKING_DIRECTORY_REJECTED):/.test(message);
}

export function isShellInputPreflightRejected(
  toolName: string,
  shell: { readonly error?: string | null; readonly decision?: { readonly matchedRule?: string | null } | null },
): boolean {
  if (toolName === "run_command" || toolName === "browser_evaluate") {
    return Boolean(shell.decision?.matchedRule?.startsWith("trusted_execution::")) ||
      (typeof shell.error === "string" && isTrustedValidationPreflightRejection(shell.error));
  }
  return toolName === "run_isolated_test" && (
    (typeof shell.error === "string" &&
      /^(?:ISOLATED_TEST_(?:NO_INPUT|INVALID_PATH|PATH_COLLISION|SOURCE_VERSION_REQUIRED|LONG_RUNNING)|TRUSTED_EXECUTION_REJECTED):/.test(shell.error) &&
      !shell.error.includes("shell path must remain within the canonical workspace")) ||
    (typeof shell.decision?.matchedRule === "string" &&
      /^trusted_execution::(?:Newline|WorkingDirectoryChange|BracketTest|PathnameExpansion|VariableExpansion|CommandSubstitution|NestedShell|InvalidSyntax|ControlOperator|UnsupportedControlOperator|BackgroundExecution|EmptyCommand)$/.test(shell.decision.matchedRule))
  );
}

export const TRUSTED_VALIDATION_PREFLIGHT_REASON = "trusted_execution_rejected";

export const TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE =
  "No validator started. Use a bounded project test/build command or record kind assertion with file_assertions for literal static source checks.";

export async function preflightRuntimeV2ContractValidators(
  validations: readonly RuntimeV2ExecutionContractValidation[],
  workspace: string,
  signal: AbortSignal,
  plannedNewTargets: readonly string[] = [],
  extraReadRoots: readonly string[] = [],
): Promise<string | undefined> {
  for (const [index, check] of validations.entries()) {
    if (!check.command || (check.kind !== "finite_command" && check.kind !== "assertion")) continue;
    signal.throwIfAborted();
    try {
      const decision = await shellPermissionPreflight(check.command, workspace, {
        cwd: check.cwd,
        ...(extraReadRoots.length > 0 ? { extraReadRoots } : {}),
      });
      signal.throwIfAborted();
      if (decision?.decision !== "deny") continue;
      const correction = shellInputCorrection(decision.matchedRule || "", "en", "run_command");
      if (correction?.hint) return `Validation ${index + 1} failed command preflight. No validator started. ${correction.hint}`;
      return `Validation ${index + 1} is denied by the workspace shell policy. ${TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE}`;
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      if (!isTrustedValidationPreflightRejection(message)) throw error;
      const cwd = normalizeValidationWorkspaceCwd(check.cwd, workspace);
      if (message.startsWith("WORKING_DIRECTORY_REJECTED: workspace path is missing:") && cwd && cwd !== "." &&
          plannedNewTargets.some(target => target.startsWith(`${cwd}/`))) continue;
      return `Validation ${index + 1} was rejected by native command preflight. ${TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE}`;
    }
  }
}

/** Validation execution requires a finite acceptance contract. Ordinary
 * shell actions use their own authorization path and cannot discharge this
 * validation debt merely because their process exits successfully. */
export function validationCommandFixHint(rejectionReason: string, analysis?: ValidationCommandAnalysis): string {
  switch (rejectionReason) {
    case "pipeline_exit_status_ambiguous":
      return "管道（如 | tail、| head）会掩盖真实退出码，本次结果未计入有效验收。请去掉管道直接运行检查命令（MAIN 会自动截断长输出并保留完整日志供按需查阅）。";
    case "non_fail_fast_connector":
      return "分开运行检查或用 && 串联，让失败及时返回。";
    case "unbounded_command_segment":
    case "no_validation_segment": {
      const validators = analysis?.segments.filter(segment => segment.role === "validator").map(segment => segment.command.trim()).filter(Boolean) || [];
      const unknowns = analysis?.segments.filter(segment => segment.role === "unknown").map(segment => segment.command.trim()).filter(Boolean) || [];
      if (validators.length > 0 && unknowns.length > 0) {
        return `该命令串联了未识别的普通命令（${compactDebugString(unknowns[0]!, 80)}）与可判定检查（${compactDebugString(validators.join(" && "), 120)}），因此整体未计入有效验收。请直接单独运行可判定检查命令（如 ${compactDebugString(validators.join(" && "), 120)}），并将复现用例并入正式测试套件而非留在临时脚本中。`;
      }
      if (unknowns.length > 0) {
        return `未识别到可判定的检查（${compactDebugString(unknowns[0]!, 80)} 属于普通命令或脚本，即使退出码为 0 也不计入自动验收）。请直接运行项目构建或测试，将复现断言写入正式测试套件并用测试运行器执行，或用 python3 -c、node -e 传入带引号且失败时非零退出的断言。静态契约也可用 file_assertions。`;
      }
      return "未识别到可判定的检查。可直接运行项目构建或测试，或用 python3 -c、node -e 传入带引号且失败时非零退出的断言。静态契约也可用 file_assertions。";
    }
    case "inline_check_unscoped":
      return "已识别条件退出码，尚无法确认检查覆盖的文件或行为。保留本次局部结果，项目验收需要与交付目标对应的检查。";
    case "inline_assertion_missing_failure_semantics":
      return "让内联断言失败时非零退出，例如使用 assert 或 throw。";
    default:
      return "可直接运行以退出码表明通过或失败的检查。";
  }
}

export function finiteValidationCommandRejection(
  value: unknown,
): RuntimeV2FiniteValidationRejection | null {
  const command = String(value || "").trim();
  const analysis = analyzeValidationCommand(command);
  if (analysis.spec?.kind === "finite_command") return null;
  const rejectionReason = analysis.rejectionReason ||
    "no_validation_segment";
  const commandPreview = command ? compactDebugString(command, 140) : "";
  return {
    reasonCode: "finite_validation_contract_required",
    rejectionReason,
    message: [
      "验证阶段需要能以退出状态证明结果的有限 build、test、lint、typecheck 或 check 命令。",
      "cat、grep、sed、head、tail、wc 等只读检查只能补充观察，不能作为验收。",
      `当前命令未满足有限验证契约：${rejectionReason}${commandPreview ? `（命令：${commandPreview}）` : ""}。`,
      validationCommandFixHint(rejectionReason, analysis),
    ].join(" "),
  };
}
