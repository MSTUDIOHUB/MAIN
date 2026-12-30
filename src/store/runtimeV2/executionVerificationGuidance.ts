import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { isRuntimeV2EditorDiagnosticRepair } from "../../lib/runtime-v2/editorConsoleEvidence";
import { hasPendingDirectExecutionWork } from "../../lib/runtime-v2/executeEvidence";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { runtimeV2PendingGuidance } from "../../lib/runtime-v2/guidance";
import { deriveRuntimeV2TerminalAcceptanceFacts } from "../../lib/runtime-v2/terminalFacts";
import { pendingTurnTaskTargets } from "../../lib/runtime-v2/turnTaskReceipt";
import {
  deriveRuntimeV2ValidationBoundary,
  latestRuntimeV2WorkspaceChange,
  runtimeV2ValidationHasObservedDrift,
} from "../../lib/runtime-v2/validationReceipt";
import { unresolvedDirectChecks } from "../../lib/runtime-v2/validationRetry";
import { deriveRuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import { managedWebPreviewHint } from "./executionWebPreview";

export const SELF_VERIFICATION_OBSTACLE_CODES: ReadonlySet<string> = new Set([
  "browser_runtime_unavailable",
  "browser_service_not_ready",
  "browser_service_start_failed",
  "desktop_permission_denied",
  "desktop_unsupported_platform",
  "desktop_app_not_running",
  "desktop_launch_failed",
  "desktop_validation_not_requested",
]);

export interface RuntimeV2VerificationObstacle {
  readonly code: string;
  readonly toolName: string;
  readonly target: string | null;
}

function obstacleSurface(toolName: string): "browser" | "desktop" | null {
  if (toolName === "browser_evaluate") return "browser";
  if (toolName === "computer_use") return "desktop";
  return null;
}

/**
 * Inspect the current Run after the latest workspace change and return the
 * latest unresolved environment/permission/prerequisite obstacle observed by
 * `browser_evaluate` or `computer_use`.
 */
export function latestRuntimeV2VerificationObstacle(
  aggregate: TurnAggregateV1 | null | undefined,
): RuntimeV2VerificationObstacle | null {
  if (!aggregate) return null;
  const minSeq = latestRuntimeV2WorkspaceChange(aggregate)?.sequence ?? -1;
  const currentRunId = aggregate.run?.identity.runId;
  const currentAttemptId = aggregate.run?.identity.attemptId;
  const commands = new Map(
    aggregate.events.flatMap((event) =>
      event.type === "command.scheduled" ? [[event.command.idempotencyKey, event.command] as const] : [],
    ),
  );
  const obstaclesBySurface = new Map<"browser" | "desktop", RuntimeV2VerificationObstacle>();
  for (const event of aggregate.events) {
    if (event.sequence <= minSeq) continue;
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    if (currentRunId && event.run.runId !== currentRunId) continue;
    if (currentAttemptId && event.run.attemptId !== currentAttemptId) continue;
    const command = commands.get(event.idempotencyKey);
    const toolName = String(command?.payload.toolName ?? event.presentation?.toolName ?? "");
    const surface = obstacleSurface(toolName);
    if (!surface) continue;
    const succeeded = event.type === "validation.completed" ? event.passed : event.status === "succeeded";
    if (succeeded) {
      obstaclesBySurface.delete(surface);
      continue;
    }
    const reasonCode = String(event.failureReasonCode || "").trim();
    if (SELF_VERIFICATION_OBSTACLE_CODES.has(reasonCode)) {
      const args = command?.payload.arguments && typeof command.payload.arguments === "object" && !Array.isArray(command.payload.arguments)
        ? command.payload.arguments as Record<string, unknown>
        : null;
      const target =
        event.presentation?.target ??
        (typeof args?.url === "string"
          ? args.url
          : typeof args?.app_name === "string"
            ? args.app_name
            : null);
      obstaclesBySurface.set(surface, {
        code: reasonCode,
        toolName,
        target: target ? String(target) : null,
      });
    }
  }
  const latest = [...obstaclesBySurface.values()].pop();
  return latest ?? null;
}

/**
 * Only ordinary direct Execute turns with delivered files and zero remaining
 * actionable failures/contracts/plans may hand off to user verification when
 * live self-verification hits an environment, runtime, or permission obstacle.
 */
export function runtimeV2VerificationObstacleHandoffReady(
  aggregate: TurnAggregateV1 | null | undefined,
): RuntimeV2VerificationObstacle | null {
  if (!aggregate) return null;
  if (
    aggregate.strategy !== "execute" ||
    aggregate.workPlan ||
    aggregate.sealedWorkPlan ||
    aggregate.recovery.exhausted ||
    deriveRuntimeV2ExecutionContract(aggregate) ||
    runtimeV2PendingGuidance(aggregate) ||
    aggregate.subagents.some((job) => job.status === "queued" || job.status === "running") ||
    hasPendingDirectExecutionWork(aggregate) ||
    pendingTurnTaskTargets(aggregate).length > 0 ||
    isRuntimeV2EditorDiagnosticRepair(aggregate)
  ) {
    return null;
  }
  const obstacle = latestRuntimeV2VerificationObstacle(aggregate);
  if (!obstacle) return null;
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(aggregate);
  if (
    facts.deliveredFiles.length === 0 ||
    facts.reviewLedger.pendingBlockingCount > 0 ||
    facts.reviewLedger.breaksAcceptance ||
    facts.automatedValidations.currentFailedCount > 0 ||
    facts.automatedValidations.missingRequiredCount > 0 ||
    unresolvedDirectChecks(aggregate).length > 0 ||
    deriveRuntimeV2ValidationCorrectionWindow(aggregate).active ||
    runtimeV2ValidationHasObservedDrift(
      aggregate,
      deriveRuntimeV2ValidationBoundary(aggregate, facts.deliveredFiles).validatedMutationVersions,
    )
  ) {
    return null;
  }
  return obstacle;
}

export function runtimeV2SelfVerificationGuidance(input: {
  readonly managedBrowserAvailable?: boolean;
  readonly aggregate: TurnAggregateV1 | null;
  readonly requestMode: string;
  readonly toolNames: ReadonlySet<string>;
  readonly obstacle: RuntimeV2VerificationObstacle | null;
  readonly phaseLanguage?: "zh" | "en";
  readonly canReportValidation: boolean;
}): string {
  const { aggregate, requestMode, toolNames, obstacle, phaseLanguage = "zh", canReportValidation } = input;
  const english = phaseLanguage === "en";
  if (obstacle) {
    return english
      ? `Live verification encountered an obstacle (${obstacle.code}${obstacle.target ? ` on ${obstacle.target}` : ""}). Do not blindly repeat the blocked check. Finish any remaining independent feasible checks, then give the user clear, minimal local steps to verify the remaining items.`
      : `自动验证遇到环境或权限阻碍（${obstacle.code}${obstacle.target ? `，目标：${obstacle.target}` : ""}）。不要盲目重复已受阻的检查；完成其余仍可独立执行的检查后，用清晰、最简的步骤指引用户完成剩余本机验证。`;
  }
  if (aggregate && input.managedBrowserAvailable && !canReportValidation &&
      (requestMode === "execute" || requestMode === "validate") &&
      (toolNames.has("browser_evaluate") || toolNames.has("tool_search"))) {
    const hint = managedWebPreviewHint(aggregate, phaseLanguage);
    if (hint) return hint;
  }
  const hasMutations = Boolean(aggregate && latestRuntimeV2WorkspaceChange(aggregate));
  if (requestMode !== "validate" || canReportValidation || !hasMutations) return "";
  if (!toolNames.has("run_command") && !toolNames.has("tool_search") && !toolNames.has("browser_evaluate")) {
    return "";
  }
  if (input.managedBrowserAvailable === false) return english
    ? "Use available project checks. Report any runtime or interaction behavior you could not verify."
    : "使用当前可用的项目检查，如实说明尚未验证的运行或交互行为。";
  return english
    ? "MAIN runs on the local machine: run_command can execute local tests, scripts, or CLIs, and tool_search can unlock browser_evaluate (with optional managed start_command server and screenshots) for local UI checks. Syntax or type checks alone do not prove runtime or UI behavior; if a live check hits an environment, permission, or resource obstacle, stop retrying and guide the user through the exact remaining checks."
    : "MAIN 运行在本机：run_command 可直接执行本地测试、脚本或 CLI，tool_search 可解锁 browser_evaluate（支持 start_command 托管本地服务与截图回看）进行界面验证。语法或类型检查不能代替运行或交互验证；若实测遇到环境、权限或资源阻碍，停止盲目重试并明确指引用户完成剩余验证。";
}
