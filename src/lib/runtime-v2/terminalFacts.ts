import { describeWorkspaceToolFailure } from "../workspaceToolFailure";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2ResultKind } from "./contracts";
import { runtimeV2CommandTaskReadyForConclusion } from "./completion";
import {
  canFinalizeApprovedWorkPlanWithoutModel,
  deriveRuntimeV2TerminalAcceptanceCore,
  type RuntimeV2TerminalAcceptanceFacts,
  type RuntimeV2TerminalManualCheckFact,
  type RuntimeV2TerminalUnityCheckFact,
  type VerificationStatus,
} from "./terminalAcceptanceCore";

export {
  canFinalizeApprovedWorkPlanWithoutModel,
  type RuntimeV2TerminalAcceptanceFacts,
  type RuntimeV2TerminalManualCheckFact,
  type RuntimeV2TerminalUnityCheckFact,
};

function markdownCode(value: string): string {
  const clean = value.trim().replace(/`/g, "");
  return clean ? `\`${clean}\`` : "";
}

const terminalFactsCache = new WeakMap<TurnAggregateV1, RuntimeV2TerminalAcceptanceFacts>();

export function deriveRuntimeV2TerminalAcceptanceFacts(
  aggregate: TurnAggregateV1,
): RuntimeV2TerminalAcceptanceFacts {
  const cached = terminalFactsCache.get(aggregate);
  if (cached) return cached;

  const core = deriveRuntimeV2TerminalAcceptanceCore(aggregate);
  const commandOperationVerified =
    aggregate.objective?.completionRequirement?.kind === "requested_operation" &&
    runtimeV2CommandTaskReadyForConclusion(aggregate);
  const facts: RuntimeV2TerminalAcceptanceFacts = {
    ...core,
    commandOperationVerified,
  };
  terminalFactsCache.set(aggregate, facts);
  return facts;
}

export function runtimeV2UnityVerificationStages(facts: RuntimeV2TerminalAcceptanceFacts, language: "zh" | "en") {
  const compile = facts.unityChecks.find(check => check.kind === "csharp" && check.status !== "not_unity_project");
  const checks = compile?.compilerChecks;
  if (!compile && facts.playModeStatus === "not_run") return [];
  const zh = language === "zh";
  const compilation = !compile || ["project_fragment", "deferred_closed", "pending"].includes(compile.status)
    ? "not_run" : compile.status === "passed" || compile.status === "failed" ? compile.status : "unverified";
  const labels = zh
    ? { passed: "通过", failed: "失败", unverified: "未确认", not_run: "未执行" }
    : { passed: "passed", failed: "failed", unverified: "unverified", not_run: "not run" };
  const origin = checks?.origin === "new" ? (zh ? "本轮新增" : "New in this turn")
    : checks?.origin === "preexisting" ? (zh ? "修改前已有" : "Pre-existing") : "";
  const stage = (id: string, name: string, status: VerificationStatus, detail = "") =>
    ({ id, name, status, label: labels[status], detail });
  return [
    stage("dotnet", zh ? ".NET C# 静态编译" : ".NET C# static compilation", checks?.dotnet ?? "not_run",
      checks?.location ? [checks.location, origin].filter(Boolean).join(" · ") : ""),
    stage("editor", zh ? "Unity Editor 验证" : "Unity Editor verification", checks?.editor ?? compilation),
    stage("playmode", "Play Mode", facts.playModeStatus),
  ];
}

function formatUnityCheckLine(
  check: RuntimeV2TerminalUnityCheckFact,
  language: "zh" | "en",
): string {
  const zh = language === "zh";
  if (check.kind === "csharp") {
    if (check.verifiedByUnityValidation) {
      return zh
        ? "- Unity 编译检查：当前文件版本已通过 Unity 项目验证。"
        : "- Unity compilation check: Unity project validation passed for the current file revisions.";
    }
    switch (check.status) {
      case "not_unity_project":
        return zh
          ? "- Unity 编译检查：当前目录不适用 Unity 编译检查。"
          : "- Unity compilation check: Unity compilation check not applicable to this directory.";
      case "project_fragment":
        return zh
          ? "- Unity 编译检查：工作区包含 Unity 源码，缺少完整 Unity 项目，编译未执行。"
          : "- Unity compilation check: the workspace contains Unity source and lacks a complete project. Compilation did not run.";
      case "passed":
        return zh
          ? "- Unity 编译检查：C# 编译通过。"
          : "- Unity compilation check: C# compilation passed.";
      case "failed":
        return zh
          ? `- Unity 编译检查：C# 编译存在错误${check.errorCount ? `（${check.errorCount} 个）` : ""}${check.message ? `（${check.message}）` : ""}。`
          : `- Unity compilation check: C# compilation failed${check.errorCount ? ` (${check.errorCount} error(s))` : ""}${check.message ? ` (${check.message})` : ""}.`;
      case "unavailable":
      case "deferred_closed":
      case "pending":
        return zh
          ? "- Unity 编译检查：待 Unity Editor 或编译器验证。"
          : "- Unity compilation check: pending Unity Editor or compiler verification.";
    }
  }
  switch (check.status) {
    case "not_unity_project":
      return zh
        ? "- Unity Shader 导入检查：当前目录不适用 Unity 编译检查。"
        : "- Unity shader import check: Unity compilation check not applicable to this directory.";
    case "project_fragment":
      return zh
        ? "- Unity Shader 导入检查：缺少完整 Unity 项目，导入未执行。"
        : "- Unity shader import check: the workspace lacks a complete project. Import did not run.";
    case "passed":
      return zh
        ? "- Unity Shader 导入检查：Shader 导入通过。"
        : "- Unity shader import check: passed.";
    case "failed":
      return zh
        ? `- Unity Shader 导入检查：存在错误${check.message ? `（${check.message}）` : ""}。`
        : `- Unity shader import check: failed${check.message ? ` (${check.message})` : ""}.`;
    case "unavailable":
    case "deferred_closed":
    case "pending":
      return zh
        ? "- Unity Shader 导入检查：待 Unity Editor 验证。"
        : "- Unity shader import check: pending Unity Editor verification.";
  }
}

export function renderRuntimeV2AcceptanceSection(
  facts: RuntimeV2TerminalAcceptanceFacts,
  language: "zh" | "en" = "zh",
  reason?: string,
): string {
  const zh = language === "zh";
  const lines: string[] = [];

  if (facts.deliveredFiles.length > 0) {
    const fileList = facts.deliveredFiles.map(markdownCode).filter(Boolean).join(zh ? "、" : ", ");
    lines.push(
      zh
        ? `- 实际交付文件（${facts.deliveredFiles.length} 个）：${fileList}`
        : `- Delivered files (${facts.deliveredFiles.length}): ${fileList}`,
    );
  } else {
    lines.push(
      zh
        ? "- 实际交付文件：本轮没有已提交的文件修改。"
        : "- Delivered files: no committed file changes in this turn.",
    );
  }

  if (facts.missingTargets.length > 0) {
    const missingList = facts.missingTargets.map(markdownCode).filter(Boolean).join(zh ? "、" : ", ");
    const contractMissing = facts.hasExecutionContract && !facts.hasApprovedWorkPlan;
    lines.push(
      zh
        ? `- ${contractMissing ? "尚未交付的契约目标" : "尚未交付的计划目标"}（${facts.missingTargets.length} 个）：${missingList}`
        : `- ${contractMissing ? "Remaining contract targets" : "Missing planned targets"} (${facts.missingTargets.length}): ${missingList}`,
    );
  }

  const auto = facts.automatedValidations;
  const formatUnexecutedReason = (code: string) => {
    if (code === "pending_contract_targets") {
      return zh
        ? `仍有 ${facts.missingTargets.length} 个契约目标未完成，在进入自动验收前已结束/取消`
        : `${facts.missingTargets.length} contract target(s) remained pending before automatic validation`;
    }
    if (code === "canceled_before_validation") {
      return zh ? "用户已在验收执行前取消" : "canceled by user before validation ran";
    }
    return zh ? "必需验收未执行" : "required validation did not run";
  };
  if (facts.documentReadbackVerified) {
    lines.push(zh ? "- 文档核验：已完整回读所有交付文档，内容与最新写入版本一致。"
      : "- Document verification: Complete readbacks matched the latest written versions of all delivered documents.");
  }
  if (auto.totalCount > 0) {
    if (auto.requiredCount > 0) {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：必选检查 ${auto.passedRequiredCount}/${auto.requiredCount} 通过（当前边界通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次，累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.passedRequiredCount}/${auto.requiredCount} required passed (${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary; ${auto.totalCount} total runs).`,
      );
    } else {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：当前边界通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次（累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary (${auto.totalCount} total runs).`,
      );
    }
  } else if (facts.isManualVerification) {
    lines.push(
      zh
        ? "- 自动测试：未运行（最新修改后的自动验证 0 次通过；已确认采用人工 / 外部验证，文件交付完成，人工验收待办）。"
        : "- Automated checks after latest change: 0 passed (manual / external verification confirmed; file delivery complete, manual acceptance pending).",
    );
  } else if ((facts.hasApprovedWorkPlan || facts.hasExecutionContract) && auto.requiredCount > 0) {
    const reasonText = auto.unexecutedReasons.map(formatUnexecutedReason).filter(Boolean).join(zh ? "；" : "; ");
    lines.push(
      zh
        ? `- 最新修改后的自动验证：0 次通过（必选检查 0/${auto.requiredCount} 完成${reasonText ? `；未运行原因：${reasonText}` : ""}）。`
        : `- Automated checks after latest change: 0 passed (0/${auto.requiredCount} required completed${reasonText ? `; reason: ${reasonText}` : ""}).`,
    );
  } else if (facts.commandOperationVerified) {
    lines.push(
      zh
        ? "- 命令操作验证：所请求命令及后续状态核验均已成功完成。"
        : "- Command verification: the requested operation and post-change command check succeeded.",
    );
  } else if (!facts.documentReadbackVerified) {
    lines.push(
      zh
        ? "- 最新修改后的自动验证：0 次通过。"
        : "- Automated checks after latest change: 0 passed.",
    );
  }

  if (facts.contractChecks.length) {
    const statuses = zh
      ? { passed: "通过", failed: "执行失败", not_executed: "未执行", unverified: "缺少当前版本的有效回执" }
      : { passed: "Passed", failed: "Failed", not_executed: "Not run", unverified: "Missing a valid current receipt" };
    const checks = facts.contractChecks.map(check => {
      const reason = check.reasonCode === "desktop_validation_not_requested"
        ? (zh ? "本轮未要求真实桌面验证" : "Real desktop validation was not requested")
        : describeWorkspaceToolFailure(check.reasonCode, language)?.cardMessage || check.detail;
      const detail = reason?.trim().replace(/\s+/g, " ").slice(0, 400);
      return `  - ${check.expectedOutcome.replace(/\s+/g, " ")} · ${statuses[check.status]}${detail ? ` · ${detail}` : ""}`;
    });
    lines.push(`${zh ? "- 当前契约验收清单" : "- Current contract checks"}\n${checks.join("\n")}`);
  }

  for (const unity of facts.unityChecks) {
    if (unity.compilerChecks && unity.status !== "project_fragment" && unity.status !== "not_unity_project") {
      const stages = runtimeV2UnityVerificationStages(facts, language);
      const summary = stages.map(stage => `${stage.name} ${stage.label}`).join(" · ");
      lines.push(`- ${summary}`);
      for (const stage of stages) if (stage.detail) lines.push(`  - ${markdownCode(stage.detail)}`);
    } else {
      lines.push(formatUnityCheckLine(unity, language));
    }
  }

  if (facts.manualChecklist.length > 0) {
    lines.push(
      zh
        ? `- 待你人工验收清单：\n${facts.manualChecklist.map((item) => `  - ${item.expectedOutcome}`).join("\n")}`
        : `- Manual verification checklist:\n${facts.manualChecklist.map((item) => `  - ${item.expectedOutcome}`).join("\n")}`,
    );
  }

  const review = facts.reviewLedger;
  if (review.reviewJobCount > 0 || review.findings.length > 0) {
    lines.push(
      zh
        ? `- 审查处置账本：送达 ${review.reviewDeliveredCount} 份，采纳 ${review.reviewAdoptedCount} 份，已修复 ${review.repairedFindings.length} 项，已证伪 ${review.falsifiedFindings.length} 项，待处理/遗留 ${review.unresolvedFindings.length} 项。`
        : `- Review ledger: ${review.reviewDeliveredCount} delivered, ${review.reviewAdoptedCount} adopted, ${review.repairedFindings.length} repaired, ${review.falsifiedFindings.length} falsified, ${review.unresolvedFindings.length} unresolved.`,
    );
    if (review.unresolvedFindings.length > 0) {
      lines.push(
        zh
          ? `- 未解决审查发现：\n${review.unresolvedFindings.map((item) => `  - [${item.findingId}] ${item.statement}${item.dispositionSummary ? `（${item.dispositionSummary}）` : ""}`).join("\n")}`
          : `- Unresolved review findings:\n${review.unresolvedFindings.map((item) => `  - [${item.findingId}] ${item.statement}${item.dispositionSummary ? ` (${item.dispositionSummary})` : ""}`).join("\n")}`,
      );
    }
  }

  if (reason && !/^[a-z][a-z0-9_:-]*$/.test(reason)) {
    lines.push(`- ${reason}`);
  }
  return lines.join("\n");
}

function deterministicHeader(
  facts: RuntimeV2TerminalAcceptanceFacts,
  resultKind: RuntimeV2ResultKind,
  language: "zh" | "en",
): string {
  const zh = language === "zh";
  if (resultKind === "success" && facts.isManualVerification) {
    return zh ? "### 文件交付完成，人工验收待办" : "### File delivery complete, manual acceptance pending";
  }
  if (resultKind === "success") {
    return zh ? "### 已完成" : "### Completed";
  }
  if (resultKind === "partial") {
    return zh ? "### 部分完成" : "### Partially completed";
  }
  if (resultKind === "blocked") {
    return zh ? "### 已阻塞" : "### Blocked";
  }
  if (resultKind === "canceled") {
    return zh ? "### 已取消" : "### Canceled";
  }
  return zh ? "### 执行失败" : "### Failed";
}

export function buildRuntimeV2DeterministicPlanSummary(
  aggregate: TurnAggregateV1,
  facts: RuntimeV2TerminalAcceptanceFacts,
  resultKind: RuntimeV2ResultKind,
  reason: string,
  language: "zh" | "en" = "zh",
): string {
  const zh = language === "zh";
  const planTitle = aggregate.sealedWorkPlan?.draft.objective?.trim();
  const titleLine = deterministicHeader(facts, resultKind, language);
  const introLine = planTitle
    ? zh
      ? `计划「${planTitle}」已完成执行汇总（计划步 ${facts.completedStepCount}/${facts.totalExecutableStepCount || facts.completedStepCount}）。`
      : `Execution summary for plan "${planTitle}" (${facts.completedStepCount}/${facts.totalExecutableStepCount || facts.completedStepCount} steps).`
    : "";
  const sectionTitle = zh ? "#### 验收与交付事实" : "#### Delivery & Acceptance Facts";
  const body = renderRuntimeV2AcceptanceSection(facts, language, reason);
  return [titleLine, introLine, sectionTitle, body].filter(Boolean).join("\n\n");
}
