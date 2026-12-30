import { runtimeV2ProviderAnswerText } from "../../lib/runtime-v2/providerAnswer";
import { mainOperationProgress, mainSessionIncomplete, mainSessionWaitBlocker } from "../../lib/runtime-v2/mainOperationProgress";
import { describeMainControl, MAIN_CONTROL_CATALOG } from "../../lib/mainOperations";
import { runtimeV2CommandTaskReadyForConclusion, runtimeV2NaturalConclusionReady } from "../../lib/runtime-v2/completion";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime-v2/turnTaskReceipt";
import {
  RUNTIME_V2_PROVIDER_TOOL_STREAM_REPETITION,
  RUNTIME_V2_PROVIDER_VISIBLE_STREAM_REPETITION,
  RuntimeV2Controller,
  countDistinctRuntimeV2EvidenceFacts,
  currentRuntimeV2ValidationAnswer,
  decideRuntimeV2TerminalOutcome,
  deriveRuntimeV2PlanExecutionCoverage,
  deriveRuntimeV2ProviderRecoveryPressure,
  hasPendingDirectExecutionWork,
  latestRuntimeV2Answer,
  latestRuntimeV2ProviderConclusionText,
  runtimeV2DirectExecuteReadyForConclusion,
  runtimeV2ProviderRecoveryStallExpired,
  summarizeRuntimeV2ExecuteEvidence,
  type RuntimeV2ExecutePhaseTransition,
  type RuntimeV2ProviderRecoveryStallLease,
  type RuntimeV2ResultKind,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { sanitizeAssistantDisplayContent } from "../../lib/sanitize";
import { compilerHandoffStatus } from "./executionCompilerHandoff";
import { runtimeV2VerificationObstacleHandoffReady } from "./executionVerificationGuidance";
import { runtimeV2CommandFailureForReport, runtimeV2CommandToolAvailable, unresolvedRuntimeV2WebAnswer } from "../../lib/runtime-v2/completion";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { currentCSharpPrerequisite, deriveUnityCompilation, deriveUnityShaderImport, directUnityFailureForReport, requiresUnityCorrection, retryableUnityEditorCheck, unresolvedUnityEditorCheck, unityCompilationMessage, unityCompilerLocation } from "../../lib/runtime-v2/unityCompilation";
import { isRuntimeV2EditorDiagnosticRepair, runtimeV2EditorDiagnosticScope } from "../../lib/runtime-v2/editorConsoleEvidence";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractSlots, scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import { runtimeV2ContractValidationAttempts } from "../../lib/runtime-v2/executionContractCoverage";
import { runtimeV2DirectExecuteContractCoverage } from "../../lib/runtime-v2/phaseTransition";
import { runtimeV2PendingGuidance } from "../../lib/runtime-v2/guidance";
import { deriveRuntimeV2ReviewDispositionLedger } from "../../lib/runtime-v2/reviewFindings";
import { runtimeV2DeliveredWorkspacePaths } from "../../lib/runtime-v2/validationReceipt";
import { executionRecoveryOptions } from "./executionBlocker";
import { deriveRuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import { deriveRuntimeV2TerminalAcceptanceFacts } from "../../lib/runtime-v2/terminalFacts";
import { analyzeValidationCommand } from "../../lib/validationContract";
import { runtimeV2BuiltinCapabilityRestriction } from "./executionCapabilityRestrictions";
import { deriveRuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { runtimeV2ProviderToolCallIdentity } from "./providerReadReceipts";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { exhaustedReasoningStop } from "../../lib/runtime-v2/executionDeliveryProgress";
import { runtimeV2SubagentsForCurrentRun } from "../../lib/runtime-v2/subagents";

/** The final C# check already tried its eligible routes. Keep this fallback
 * local to a delivered direct repair with no other acceptance work to run. */
export function runtimeV2DirectUnityCSharpSettlement(
  aggregate: TurnAggregateV1,
  language: "en" | "zh",
  terminal: ReturnType<typeof runtimeV2ExecuteTerminalDecision>,
) {
  const requirement = aggregate.objective.completionRequirement;
  if (aggregate.strategy !== "execute" || aggregate.workPlan || aggregate.sealedWorkPlan ||
      aggregate.phase !== "validating" || aggregate.run?.status !== "running" ||
      aggregate.objective.desktopValidationRequested ||
      requirement?.kind === "requested_operation" ||
      requirement?.kind === "workspace_change" && requirement.waitForEditorVerification ||
      retryableUnityEditorCheck(aggregate)?.result.kind !== "csharp" ||
      !latestRuntimeV2Answer(aggregate) || runtimeV2PendingGuidance(aggregate) ||
      aggregate.recovery.exhausted || hasPendingDirectExecutionWork(aggregate) ||
      aggregate.objective.acceptanceEvidenceRequirements?.some(kind => kind === "behavioral" || kind === "interaction") ||
      deriveRuntimeV2ValidationCorrectionWindow(aggregate).active) return null;

  const compilation = deriveUnityCompilation(aggregate);
  const shader = deriveUnityShaderImport(aggregate);
  if (!compilation || shader && shader.receipt?.result.status !== "passed" ||
      runtimeV2EditorDiagnosticScope(aggregate)?.diagnostics.some(item => item.kind !== "csharp")) return null;
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(aggregate);
  if (!facts.deliveredFiles.length || facts.automatedValidations.missingRequiredCount ||
      facts.automatedValidations.currentFailedCount || facts.reviewLedger.pendingBlockingCount ||
      facts.reviewLedger.breaksAcceptance) return null;
  const compilerOnly = isRuntimeV2EditorDiagnosticRepair(aggregate) &&
    facts.deliveredFiles.every(path => compilation.targets.includes(path));
  if (terminal?.resultKind !== "partial" && !compilerOnly &&
      !runtimeV2DirectExecuteReadyForConclusion(aggregate)) return null;

  const buildPassed = facts.automatedValidations.passedTargets.some(target => {
    const spec = analyzeValidationCommand(target).spec;
    return spec?.kind === "finite_command" && spec.capability === "build";
  });
  const resultReason = language === "zh"
    ? `已保存 ${facts.deliveredFiles.length} 个文件的修改。${buildPassed ? "最新修改后的构建已通过。" : ""}未能从 Unity Editor 取得当前版本的 C# 验收结果。`
    : `Changes in ${facts.deliveredFiles.length} file(s) were saved. ${buildPassed ? "The build passed after the latest change. " : ""}Unity Editor could not verify C# for the current revisions.`;
  const finalMarkdown = terminal?.resultKind === "partial" ? terminal.finalMarkdown : undefined;
  return { resultKind: "partial" as const, resultReason, ...(finalMarkdown ? { finalMarkdown } : {}) };
}

const webReadNotices = {
  zh: {
    disabled: "本轮未开启网络搜索，无法核实网页资料。可开启网络搜索后重试。",
    unverified: "未取得可用的网页资料，无法核实所需信息。",
    search: "未取得搜索结果，以下回答依据直接读取的网页。",
    sources: "部分指定网址尚未核实。",
    incomplete: "仅核实了部分网络资料。",
  },
  en: {
    disabled: "Web access was off for this request. Enable web search and retry to verify the sources.",
    unverified: "No usable web source was obtained. The requested information could not be verified.",
    search: "Search returned no verified results. This answer uses the pages read directly.",
    sources: "Some requested URLs could not be verified.",
    incomplete: "Only part of the web lookup could be verified.",
  },
};

/** A narrow host action has an authoritative acknowledgement. The
 * ordinary acceptance checks still apply. Launched work, results to
 * summarize, user guidance and incomplete batches require another decision. */
function mainControlReport(state: TurnAggregateV1, language: "zh" | "en" = "zh") {
  const request = state.objective.completionRequirement;
  if (request?.kind !== "requested_operation" || request.channel !== "external" || !request.mainOperations?.length ||
      state.run?.status !== "running" || state.recovery.exhausted || state.scheduledCommands.length ||
      state.pendingToolCalls.length || state.events.some(e => e.type === "guidance.admitted") ||
      !request.mainOperations.every(goal => Object.prototype.hasOwnProperty.call(MAIN_CONTROL_CATALOG, goal.operation) && !goal.waitForResult) ||
      !runtimeV2CommandTaskReadyForConclusion(state)) return;
  const lines = mainOperationProgress(state).map(item => item.receipt && describeMainControl(item.receipt, language)).filter(Boolean);
  if (!lines.length) return;
  return (language === "en" ? "Completed " : "已完成") + lines.join(language === "en" ? ", " : "、") + (language === "en" ? "." : "。");
}

export function runtimeV2ExecuteTerminalDecision(input: {
  aggregate: ReturnType<RuntimeV2Controller["snapshot"]>["aggregate"];
  signal: AbortSignal;
  language?: "en" | "zh";
}): {
  resultKind: RuntimeV2ResultKind;
  resultReason: string;
  finalMarkdown?: string;
} | null {
  const { aggregate, signal } = input;
  if (!aggregate) return null;
  // Search cannot restore a forbidden tool. Preserve any authorized tool
  // that can provide the requested receipt without a general shell.
  const request = aggregate.objective.completionRequirement;
  if (!signal.aborted && aggregate.strategy === "execute" && !aggregate.workPlan && aggregate.run?.status === "running" &&
      request?.kind === "requested_operation" && request.channel === "command" &&
      !runtimeV2CommandToolAvailable(request, name =>
        !runtimeV2BuiltinCapabilityRestriction(aggregate.objective.capabilityRestrictions || [], name)) &&
      !aggregate.events.some(event => event.type === "command.scheduled")) {
    const reason = input.language === "en"
      ? "The shell cannot enforce all the restrictions in this request. I left the command unexecuted."
      : "通用命令工具无法保证遵守本轮的全部限制，指定的命令未执行。";
    return { resultKind: "blocked", resultReason: reason, finalMarkdown: reason };
  }
  if (!signal.aborted && runtimeV2CommandFailureForReport(aggregate)) {
    const report = sanitizeAssistantDisplayContent(latestRuntimeV2Answer(aggregate)).trim();
    if (report) {
      const reason = input.language === "en"
        ? "The requested command returned a non-zero exit code. The check failed."
        : "指定命令已执行，返回非零退出码，检查未通过。";
      return { resultKind: "partial", resultReason: reason, finalMarkdown: "> " + reason + "\n\n" + report };
    }
  }
  const unfinished = !signal.aborted && mainSessionIncomplete(aggregate, input.language ?? "zh");
  if (unfinished) return unfinished;
  const deferred = !signal.aborted && deferredContractValidation(aggregate, input.language);
  if (deferred) return deferred;
  const evidence = summarizeRuntimeV2ExecuteEvidence(aggregate, {
    isMutationToolName: isWorkspaceMutationToolName,
  });
  const report = !signal.aborted && mainControlReport(aggregate, input.language);
  const finalMarkdown = report || sanitizeAssistantDisplayContent(latestRuntimeV2ProviderConclusionText(aggregate)).trim();
  const decision = decideRuntimeV2TerminalOutcome(aggregate, {
    canceled: signal.aborted,
    mutationCount: runtimeV2DeliveredWorkspacePaths(aggregate).length,
    passedValidationCount: evidence.passedValidationCount,
    hasAcceptanceValidation:
      runtimeV2DirectExecuteReadyForConclusion(aggregate),
    failedValidationCount: evidence.failedValidationCount,
    stalledValidationCount: evidence.stalledValidationCount,
    hasProviderConclusion: !!finalMarkdown && !report,
    hasControlAcknowledgement: !!report,
  });
  const verificationObstacle = !signal.aborted ? runtimeV2VerificationObstacleHandoffReady(aggregate) : null;
  if (verificationObstacle && finalMarkdown && decision?.resultKind === "success") {
    const english = input.language === "en";
    const reason = english
      ? `Saved workspace edits, but live verification hit an obstacle (${verificationObstacle.code}). Follow the user verification steps.`
      : `修改已保存，但自动验证遇到阻碍（${verificationObstacle.code}），已转为指引用户完成剩余本机验证。`;
    return { resultKind: "partial", resultReason: reason, finalMarkdown };
  }
  if (!decision) {
    const web = unresolvedRuntimeV2WebAnswer(aggregate);
    if (!web || web.needsCorrection) return null;
    const { gap } = web;
    const reason = webReadNotices[input.language ?? "zh"][gap];
    if (gap === "disabled" || gap === "unverified") {
      return { resultKind: "blocked", resultReason: reason, finalMarkdown: reason };
    }
    const answer = sanitizeAssistantDisplayContent(latestRuntimeV2Answer(aggregate)).trim();
    return answer ? { resultKind: "partial", resultReason: reason, finalMarkdown: `> ${reason}\n\n${answer}` } : null;
  }
  const compilation = unresolvedUnityEditorCheck(aggregate);
  const missingPrerequisite = compilation?.result.source === "dotnet_roslyn" &&
    aggregate.strategy === "execute" && !aggregate.workPlan && !aggregate.sealedWorkPlan &&
    !deriveRuntimeV2ExecutionContract(aggregate) && currentCSharpPrerequisite(aggregate);
  if (compilation && (decision.resultKind === "success" ||
      decision.resultKind === "partial" && (missingPrerequisite || directUnityFailureForReport(aggregate)))) {
    const english = input.language === "en";
    const checkLabel = compilation.result.kind === "shader_import"
      ? (english ? "Shader import" : "Shader 导入")
      : compilation.result.source === "dotnet_roslyn"
        ? (english ? ".NET C# compilation" : ".NET C# 静态编译")
        : (english ? "Unity compilation" : "引擎编译");
    const reason = compilation.result.status === "failed"
      ? english ? `${checkLabel} still has errors. Changes were retained.` : `${checkLabel}仍有错误，修改已保留。`
      : compilation.result.status === "project_fragment"
        ? english
          ? "Workspace contains Unity source without a full Unity project; compiler check did not run, so edits remain partial."
          : "当前目录仅包含 Unity 源码且缺少完整 Unity 工程，编译器检查未执行，修改已保留为部分完成。"
        : english ? `No verified ${checkLabel} result was obtained. Changes were retained.` : `未取得${checkLabel}结果，修改已保留。`;
    return {
      resultKind: "partial",
      resultReason: [reason, unityCompilerLocation(compilation.result)].filter(Boolean).join(" "),
      ...(!missingPrerequisite && {
        finalMarkdown: finalMarkdown || [reason, unityCompilationMessage(compilation.result)].filter(Boolean).join("\n\n"),
      }),
    };
  }
  return {
    ...decision,
    ...(finalMarkdown ? { finalMarkdown } : {}),
  };
}

function deferredContractValidation(aggregate: TurnAggregateV1, language: "en" | "zh" = "zh") {
  if (aggregate.strategy !== "execute" || aggregate.workPlan || !["validating", "acting"].includes(aggregate.phase) ||
      aggregate.run?.status !== "running" || aggregate.pendingToolCalls.length || aggregate.scheduledCommands.length ||
      runtimeV2PendingGuidance(aggregate) || aggregate.subagents.some(job => job.status === "queued" || job.status === "running") ||
      deriveRuntimeV2ReviewDispositionLedger(aggregate).pendingBlockingCount > 0) return;
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  if (!contract || requiresUnityCorrection(aggregate)) return;
  const coverage = runtimeV2DirectExecuteContractCoverage(aggregate);
  if (coverage.pendingTargets.length) return;
  // A failed, skipped or unattempted check can still be repaired. Only a
  // confirmed missing prerequisite can settle outstanding contract checks.
  const missing = runtimeV2ExecutionContractSlots(contract).filter(({ index }) => coverage.missingValidationIndexes.includes(index));
  if (missing.length && !aggregate.objective.desktopValidationRequested &&
      missing.every(({ check }) => check.kind === "desktop")) {
    const resultKind = runtimeV2DeliveredWorkspacePaths(aggregate).length ? "partial" as const : "blocked" as const;
    const resultReason = language === "en" ? "Required validation is incomplete." : "部分必需验收尚未通过。";
    return { resultKind, resultReason };
  }
  if (aggregate.phase !== "validating") return;
  const compilation = unresolvedUnityEditorCheck(aggregate);
  if (compilation?.result.status !== "project_fragment" || deriveRuntimeV2ValidationCorrectionWindow(aggregate).active) return;
  if (coverage.missingValidationIndexes.length > 0) {
    const attempts = runtimeV2ContractValidationAttempts(aggregate, contract);
    // Only the root-bound Editor check is known to be unavailable here. Leave
    // unrun finite checks and actual failures on the normal execution path.
    if ((compilation.result.projectRoot ?? ".") !== "." ||
        missing.some(({ check, slotId }) => check.kind !== "unity_playmode" || attempts.has(slotId))) return;
  } else if (!runtimeV2DirectExecuteReadyForConclusion(aggregate)) return;
  const delivered = runtimeV2DeliveredWorkspacePaths(aggregate);
  const english = language === "en";
  if (delivered.length > 0) {
    return {
      resultKind: "partial" as const,
      resultReason: english
        ? "Workspace edits were saved. This Unity source fragment has no full project, so required Unity compilation evidence could not be obtained."
        : "修改已保存。当前目录缺少完整 Unity 工程，无法获取必需的 Unity 编译证据（project_fragment）。",
    };
  }
  return {
    resultKind: "blocked" as const,
    resultReason: english
      ? "The directory is a Unity source fragment without a full Unity project; no deliverables were committed and required compilation prerequisites are missing."
      : "当前目录缺少完整 Unity 工程（project_fragment），尚未产生可交付修改且缺少必需编译前提。",
  };
}

function directCompilerHandoff(aggregate: TurnAggregateV1, english: boolean, draft: string) {
  const eligible = compilerHandoffStatus(aggregate);
  if (!eligible) return;
  const { fragment, restricted, delivered } = eligible;
  const resultReason = restricted
    ? english ? "This task excludes running commands. The C# compiler did not run. Compilation and runtime behavior remain unverified."
      : "本轮要求不运行命令，未执行 C# 编译。编译结果和运行行为仍待验证。"
    : fragment
    ? english ? "Unity compilation and tests require a complete project. This workspace contains Unity source without a bound project."
      : "当前工作区只有 Unity 源码，缺少已绑定的完整工程，无法运行 Unity 编译和测试。"
    : english ? "The .NET compiler could not check the current changes because a prerequisite is missing."
      : ".NET 静态编译缺少必要条件，尚未验证当前改动。";
  // A clean answer signals the end of the edits. The original draft stays
  // in the ledger. Only the acceptance facts can describe verification.
  const finalMarkdown = !aggregate.objective.completionRequirement && fragment ? sanitizeAssistantDisplayContent(draft).trim() : "";
  return { resultKind: delivered ? "partial" as const : "blocked" as const, resultReason,
    ...(finalMarkdown ? { finalMarkdown } : {}) };
}

function directVerificationObstacleHandoff(aggregate: TurnAggregateV1, english: boolean, draft: string) {
  const obstacle = runtimeV2VerificationObstacleHandoffReady(aggregate);
  if (!obstacle) return;
  const resultReason = english
    ? `Saved workspace edits, but live verification hit an obstacle (${obstacle.code}). Remaining verification falls back to user guidance.`
    : `修改已保存，但自动验证遇到阻碍（${obstacle.code}），已转为指引用户完成剩余本机验证。`;
  const finalMarkdown = sanitizeAssistantDisplayContent(draft).trim();
  return { resultKind: "partial" as const, resultReason, ...(finalMarkdown ? { finalMarkdown } : {}) };
}

export function runtimeV2ValidationRecoveryDecision(input: {
  aggregate: NonNullable<ReturnType<RuntimeV2Controller["snapshot"]>["aggregate"]>;
  language?: "en" | "zh";
  hasProjectValidation: boolean;
  approvalPending?: boolean;
}): { resultKind: "partial" | "blocked"; resultReason: string; finalMarkdown?: string }
  | { pauseMessage: string; evidenceSequence: number }
  | null {
  const { aggregate } = input;
  if (input.approvalPending || (aggregate.phase !== "validating" && aggregate.phase !== "acting") || aggregate.run?.status !== "running" ||
      aggregate.scheduledCommands.length > 0 || aggregate.pendingToolCalls.length > 0 ||
      runtimeV2PendingGuidance(aggregate) ||
      aggregate.subagents.some(job => job.status === "queued" || job.status === "running")) return null;
  const answer = currentRuntimeV2ValidationAnswer(aggregate);
  if (!answer || answer.request.phase !== aggregate.phase) return null;
  const english = input.language === "en";
  if (!input.hasProjectValidation) {
    const handoff = directCompilerHandoff(aggregate, english, answer.text);
    if (handoff) return handoff;
    const obstacleHandoff = directVerificationObstacleHandoff(aggregate, english, answer.text);
    if (obstacleHandoff) return obstacleHandoff;
  }
  if (aggregate.phase !== "validating") return null;
  const pressure = deriveRuntimeV2ProviderRecoveryPressure(aggregate);
  if (pressure?.reason !== "non_actionable_response") return null;
  const previousPressure = answer.request.payload.recoveryPressure as typeof pressure | undefined;
  if (previousPressure?.stage !== "alternative" ||
      pressure.occurrence <= previousPressure.occurrence) return null;
  // The alternative recovery was actually offered and produced no validation
  // action at this frontier. Pause rather than resending that same work.
  return {
    evidenceSequence: answer.response.sequence,
    pauseMessage: english
      ? "The current changes still lack an applicable validation result. Provide a runnable project check or recheck the prerequisites."
      : "最新改动仍缺可核验的验证结果。请提供可运行的工程验证命令，或在前置条件就绪后重新检查。",
  };
}

export async function recoverRuntimeV2Validation(
  controller: RuntimeV2Controller,
  input: Parameters<typeof runtimeV2ValidationRecoveryDecision>[0],
  nextId: (scope: string) => string,
): Promise<boolean> {
  const recovery = runtimeV2ValidationRecoveryDecision(input);
  if (!recovery) return false;
  if ("resultKind" in recovery) {
    return controller.driveOnce(recovery);
  }
  await controller.pauseRun({
    requestId: nextId("execution-choice"),
    reasonCode: "recovery_stalled",
    evidenceSequence: recovery.evidenceSequence,
    message: recovery.pauseMessage,
    ...executionRecoveryOptions(input.aggregate),
  });
  return true;
}

export function truthfulRuntimeV2RecoveryStallDecision(input: {
  aggregate: NonNullable<
    ReturnType<RuntimeV2Controller["snapshot"]>["aggregate"]
  >;
  recoveryOccurrence: number;
}): {
  resultKind: "partial" | "error";
  resultReason: string;
  finalMarkdown?: string;
} {
  const evidence = summarizeRuntimeV2ExecuteEvidence(input.aggregate, {
    isMutationToolName: isWorkspaceMutationToolName,
  });
  const hasMutation = runtimeV2DeliveredWorkspacePaths(input.aggregate).length > 0;
  const planCoverage =
    deriveRuntimeV2PlanExecutionCoverage(input.aggregate);
  const missingTargets = planCoverage?.missingMutationTargets || [];
  const missingValidations =
    planCoverage?.missingRequiredValidationIndexes.map(
      (index) => `work-plan-validation-${index + 1}`,
    ) || [];
  const readOnlyEvidenceCount = input.aggregate.evidence.filter(
    (item) =>
      item.kind === "source" ||
      item.kind === "tool" ||
      item.kind === "subagent",
  );
  const distinctReadOnlyEvidenceCount =
    countDistinctRuntimeV2EvidenceFacts(readOnlyEvidenceCount);
  const details = [
    missingTargets.length > 0
      ? `未修改目标：${missingTargets.join("、")}`
      : "",
    missingValidations.length > 0
      ? `缺少验证：${missingValidations.join("、")}`
      : "",
    hasMutation && evidence.passedValidationCount === 0
      ? "最新修改之后没有通过有限验证"
      : "",
    evidence.failedValidationCount > 0
      ? "最近一次验证仍未通过"
      : "",
    !hasMutation && distinctReadOnlyEvidenceCount > 0
      ? `已完成 ${distinctReadOnlyEvidenceCount} 条只读证据收集`
      : "",
    evidence.failedProviderRequestCount > 0
      ? `模型有 ${evidence.failedProviderRequestCount} 次决策请求未形成可执行结果`
      : "",
    evidence.failedOperationCount > 0
      ? `${evidence.failedOperationCount} 个动作被拒绝或执行失败`
      : "",
  ].filter(Boolean);
  const resultKind = hasMutation ? "partial" as const : "error" as const;
  const resultReason = [
      `模型恢复已连续停滞，最近 ${input.recoveryOccurrence} 次决策没有形成新的可执行进展。`,
      hasMutation
        ? "已保留实际修改，但没有把未覆盖目标或条件表述为成功。"
        : "本轮没有形成可验收的实际修改。",
      hasMutation
        ? "自动验收尚未完成；请按原始用户场景手动验证，并可将结果在同一任务中继续反馈。"
        : "",
      ...details,
    ].filter(Boolean).join(" ");
  const providerHandoff = hasMutation
    ? sanitizeAssistantDisplayContent(
        latestRuntimeV2ProviderConclusionText(input.aggregate),
      ).trim().slice(0, 12_000)
    : "";
  const finalMarkdown = hasMutation
    ? [
        "### 部分完成：等待用户验证",
        resultReason,
        providerHandoff
          ? `#### 模型交接（未经自动验收）\n\n${providerHandoff}`
          : "",
      ].filter(Boolean).join("\n\n")
    : "";
  return {
    resultKind,
    resultReason,
    ...(finalMarkdown ? { finalMarkdown } : {}),
  };
}

export function isPostAlternativeRepetitionStall(
  before: TurnAggregateV1,
  providerRecoveryPressure: ReturnType<typeof deriveRuntimeV2ProviderRecoveryPressure>,
): boolean {
  const runId = before.run?.identity.runId;
  if (providerRecoveryPressure?.stage !== "alternative" || before.run?.status !== "running" ||
      before.pendingToolCalls.length || before.scheduledCommands.length || runtimeV2PendingGuidance(before) ||
      before.subagents.some(job => job.status === "queued" || job.status === "running")) return false;
  const requests = new Map(before.events.flatMap(event =>
    event.type === "command.scheduled" && event.run.runId === runId && event.command.kind === "request_model"
      ? [[event.command.idempotencyKey, event.command] as const] : [],
  ));
  // Only a repeated closed action after an actual alternative request can
  // pause early. A normal read, even a cache hit, is still eligible work.
  let replayTargets: string[] | undefined;
  let latestKey: string | undefined;
  for (let index = before.events.length - 1; index >= 0; index -= 1) {
    const event = before.events[index]!;
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, before.run.identity)) continue;
    if (event.type === "run.started" || event.type === "run.resumed" || event.type === "phase.changed" ||
        event.type === "tool.completed" || event.type === "validation.completed" || event.type === "observation.recorded" ||
        event.type === "subagent.completed" || event.type === "guidance.admitted") return false;
    if (event.type !== "command.completed" && event.type !== "provider.responded") continue;
    const request = requests.get(event.idempotencyKey);
    if (!request) continue;
    const pressure = request.payload.recoveryPressure as ReturnType<typeof deriveRuntimeV2ProviderRecoveryPressure>;
    if (providerRecoveryPressure.repeatedWithheldReply) {
      // Require an actual alternative decision made in response to the
      // repeat. A first retry or different answer still gets its own chance.
      return pressure?.stage === "alternative" && pressure.repeatedWithheldReply === true;
    }
    let key: string;
    if (event.type === "command.completed") {
      if (
        event.status !== "failed" ||
        (event.failureReasonCode !== RUNTIME_V2_PROVIDER_VISIBLE_STREAM_REPETITION &&
          event.failureReasonCode !== RUNTIME_V2_PROVIDER_TOOL_STREAM_REPETITION &&
          event.failureReasonCode !== "output_truncated")
      ) return false;
      key = event.failureReasonCode;
    } else {
      const receipts = event.result.actionReceipts;
      const requestGoal = before.objective.completionRequirement;
      if (!event.result.toolCalls.length && !receipts?.length && requestGoal?.kind === "requested_operation" &&
          requestGoal.channel === "external" && requestGoal.mainOperations?.length &&
          !runtimeV2CommandTaskReadyForConclusion(before) && !event.result.diagnostics.length) {
        // A second identical unverified answer after an actual alternative
        // decision cannot complete a missing MAIN receipt. New actions, input
        // and distinct replies continue through the ordinary recovery path.
        const answer = runtimeV2ProviderAnswerText(before, event).trim();
        if (!answer) return false;
        key = JSON.stringify(["unconfirmed", answer]);
      } else {
        if (event.result.toolCalls.length || !receipts?.length) return false;
        // A rejected batch can also contain work that was never attempted.
        // Match the blocker, not those deferred siblings. A different target,
        // corrected arguments or a successful intervening call reopens recovery.
        const denied = receipts.filter(r => r.status === "rejected");
        if (!denied.length || receipts.some(r => r.status !== "rejected" &&
            (r.status !== "not_executed" || r.reasonCode !== "provider_batch_predecessor_failed"))) return false;
        const identities: string[] = [];
        const visibleReads = receipts.every(r => r.status === "rejected" &&
          r.reasonCode === "source_already_visible" && r.call.name === "read_file");
        for (const receipt of denied) {
          const { actionIdentity, reasonCode, call } = receipt;
          if (!actionIdentity || (!latestKey && receipt.priorFeedbackObserved !== true)) return false;
          const invalid = reasonCode === "tool_surface_rejected" || reasonCode === "tool_arguments_rejected";
          if (visibleReads) {
            replayTargets ??= [...(deriveRuntimeV2ProviderEffectFacts(before).verifiedSourceReplays?.values() || [])]
              .filter(proof => proof.receipt !== undefined).map(proof => proof.target);
            if (actionIdentity !== runtimeV2ProviderToolCallIdentity(call) ||
                !replayTargets.some(path => sameRuntimeV2File(path, String(call.arguments.path || ""), before.turn.workspaceKey))) return false;
          } else if (!invalid && (call.name === "read_file" ||
              (reasonCode !== "already_rejected" && reasonCode !== "already_completed"))) return false;
          identities.push(JSON.stringify([reasonCode, actionIdentity]));
        }
        key = JSON.stringify(identities.sort());
      }
    }
    if (latestKey) return latestKey === key;
    if (pressure?.stage !== "alternative") return false;
    latestKey = key;
  }
  return false;
}

/** True when the only failures since the latest real progress are rejected or
 * blocked `update_tasks` submissions. A checklist update has no project effect,
 * so such a stall cannot make already verified work unverified. A prior
 * conclude request after that boundary disables this so it cannot loop. */
export function isUpdateTasksOnlyRecoveryStall(state: TurnAggregateV1): boolean {
  const run = state.run;
  if (!run || run.status !== "running" || state.pendingToolCalls.length) return false;
  const commands = scheduledCommandsByKey(state);
  let sawChecklistFailure = false;
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, run.identity)) continue;
    switch (event.type) {
      case "run.started": case "run.resumed": case "guidance.admitted":
      case "validation.completed": case "subagent.completed":
        return sawChecklistFailure;
      case "command.scheduled":
        if (event.command.kind === "request_model" && event.command.payload.mode === "conclude") return false;
        break;
      case "command.completed":
        if (event.status === "failed") return false;
        break;
      case "tool.completed": {
        const name = commands.get(event.idempotencyKey)?.payload.toolName;
        if (name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
          if (event.status !== "succeeded") sawChecklistFailure = true;
          break;
        }
        return event.status === "succeeded" ? sawChecklistFailure : false;
      }
      case "provider.responded": {
        const { toolCalls, actionReceipts, diagnostics } = event.result;
        if (diagnostics.some(item => item.code !== "repeated_action_rejected")) return false;
        if (!toolCalls.length && !actionReceipts?.length) return false;
        const rejected = (actionReceipts || []).filter(receipt => receipt.status === "rejected");
        if (rejected.some(receipt => receipt.call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME)) return false;
        if (rejected.length) sawChecklistFailure = true;
        break;
      }
    }
  }
  return false;
}

/** Verified work that stalls only on checklist bookkeeping is concluded with a
 * closed-tool report instead of an acceptance pause. */
export function shouldConcludeInsteadOfStallPause(input: {
  aggregate: TurnAggregateV1;
  pressure: ReturnType<typeof deriveRuntimeV2ProviderRecoveryPressure>;
  lease: RuntimeV2ProviderRecoveryStallLease | null;
  now: number;
}): boolean {
  const { aggregate, pressure } = input;
  return !!pressure &&
    (runtimeV2ProviderRecoveryStallExpired(input.lease, input.now) || isPostAlternativeRepetitionStall(aggregate, pressure)) &&
    runtimeV2DirectExecuteReadyForConclusion(aggregate) &&
    runtimeV2NaturalConclusionReady(aggregate) &&
    !runtimeV2PendingGuidance(aggregate) &&
    isUpdateTasksOnlyRecoveryStall(aggregate);
}

export async function concludeRuntimeV2ChecklistStall(
  controller: Pick<RuntimeV2Controller, "driveOnce">,
  input: {
    aggregate: TurnAggregateV1;
    pressure: ReturnType<typeof deriveRuntimeV2ProviderRecoveryPressure>;
    lease: RuntimeV2ProviderRecoveryStallLease | null;
    now: number;
    turnId: string;
    runId: string;
    logStoreEvent: (event: string, payload: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  if (!shouldConcludeInsteadOfStallPause(input)) return false;
  input.logStoreEvent("runtime_v2_checklist_stall_conclude", {
    turnId: input.turnId,
    runId: input.runId,
    phase: input.aggregate.phase,
    reason: input.pressure?.reason,
    occurrence: input.pressure?.occurrence,
  });
  return controller.driveOnce({ forceConclude: true });
}

export function runtimeV2ExecutionRecoveryBlocker(input: {
  aggregate: TurnAggregateV1;
  pressure: ReturnType<typeof deriveRuntimeV2ProviderRecoveryPressure>;
  lease: RuntimeV2ProviderRecoveryStallLease | null;
  now: number;
  language: "zh" | "en";
}) {
  const { aggregate, pressure } = input;
  const waiting = mainSessionWaitBlocker(aggregate, input.language);
  if (waiting) return { blocker: waiting, reason: waiting.reasonCode };
  const stop = exhaustedReasoningStop(aggregate);
  if (stop && !runtimeV2PendingGuidance(aggregate)) {
    if (runtimeV2SubagentsForCurrentRun(aggregate).some(job => job.status === "running" || job.status === "queued")) return;
    return { reason: stop, blocker: {
      reasonCode: "recovery_stalled" as const, evidenceSequence: aggregate.nextSequence - 1,
      message: stop === "reasoning_only_timeout"
        ? input.language === "zh"
          ? "本次推理和恢复已用完共享预算，仍未提交有效动作。已暂停自动重试，可补充指引后继续。"
          : "The shared reasoning and retry budget ran out without an action. Automatic retries are paused. You can provide guidance and continue."
        : input.language === "zh"
        ? "模型在恢复后仍重复推理，没有提交可执行动作。已暂停自动重试，可补充指引后继续。"
        : "Reasoning repeated after recovery without an action. Automatic retries are paused. You can provide guidance and continue.",
      ...executionRecoveryOptions(aggregate),
    } };
  }
  if (!pressure) return;
  if (!runtimeV2ProviderRecoveryStallExpired(input.lease, input.now) &&
      !isPostAlternativeRepetitionStall(aggregate, pressure)) return;
  const zh = input.language === "zh";
  const message = (() => {
    if (pressure.repeatedWithheldReply) return zh
      ? "模型多次返回相同说明，没有提交下一步操作。可补充指示后重试，或停止任务。"
      : "The model repeated the same reply without taking the next action. Provide guidance and retry, or stop the task.";
    switch (pressure.reason) {
      case "repeated_action_rejected":
        return zh
          ? "模型连续重复提交已拒绝或已完成的动作，恢复未产生新进展。请查看最近一次工具反馈并补充引导，或停止任务。"
          : "The model repeatedly proposed an already rejected or completed action without new progress. Review the latest tool feedback and provide guidance, or stop.";
      case "tool_execution_failed":
        return zh
          ? "工具连续执行失败且未产生新进展。请检查最近一次失败原因、依赖或环境后重新检查，或停止任务。"
          : "Tool execution repeatedly failed without new progress. Check the latest failure, dependencies, or environment and recheck, or stop.";
      case "output_truncated":
        return zh
          ? "模型连续达到输出上限导致回复被截断，未能提交完整动作或结论。可拆分更小范围、切换输出上限更高的模型后继续，或停止任务。"
          : "The model repeatedly hit the output limit before completing an action or conclusion. Narrow the task scope, switch to a model with a higher output limit to continue, or stop.";
      case "non_novel_evidence":
      case "non_actionable_response":
      case "empty_response":
      case "provider_response_rejected":
        return zh
          ? "恢复过程持续未产生新的有效进展。可补充具体指示后重试，或停止任务。"
          : "Recovery made no new actionable progress. Provide further guidance to continue, or stop.";
      default:
        return zh
          ? "恢复过程持续未产生新进展。请检查模型连接、所需资源或权限后重新检查，或停止任务。"
          : "Recovery made no new progress. Check model connectivity, prerequisites, or permissions and recheck, or stop.";
    }
  })();
  return { reason: pressure.reason, blocker: {
    reasonCode: "recovery_stalled" as const, evidenceSequence: aggregate.nextSequence - 1, message,
    ...executionRecoveryOptions(aggregate),
  } };
}

export function runtimeV2PhaseTransitionMessage(
  reason: RuntimeV2ExecutePhaseTransition["reason"],
): string {
  const messages = {
    pending_mutation_call: "模型已经提交结构化修改动作，开始实施最小修复。",
    pending_validation_call: "模型已经提交验证动作，开始检查当前工作区结果。",
    mutation_committed: "工作区修改已经真实落账；下一步执行有限验证。",
    unvalidated_mutation_pending:
      "本次修改没有落账；较早的工作区修改仍需有限验证。",
    validation_failed: "有限验证未通过；返回修改阶段，根据失败证据进行一次针对性修复。",
    delegated_mutation_active: "已向实现子任务委派写操作，进入实施阶段。",
    delegated_mutation_committed: "实现子任务修改已提交；继续完成其余计划目标。",
    contract_targets_pending: "仍有待处理的任务目标，继续核对剩余工作。",
    checklist_targets_pending: "本次检查已通过，继续核对清单中的剩余目标。",
    contract_validation_pending: "任务目标已完成，开始执行约定验证。",
  } as const;
  return messages[reason];
}
