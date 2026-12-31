import { decodeSkillDraft, displaySkillMentions } from "../skillMentions";
import { redactPendingReviewSecrets } from "../terminalCredentials";
import { isolatedTestLines } from "./isolatedTest";
import { describeWorkspaceToolFailure } from "../workspaceToolFailure";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2ResultKind } from "./contracts";
import { runtimeV2CommandTaskReadyForConclusion } from "./completion";
import { playModeIssueDescription, unityVerificationGuidance } from "./unityVerificationGuidance";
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
    commandOperationPending: aggregate.objective?.completionRequirement?.kind === "requested_operation" &&
      aggregate.objective.completionRequirement.channel === "command" &&
      !commandOperationVerified && core.unityChecks.length > 0 && core.deliveredFiles.length > 0,
  };
  terminalFactsCache.set(aggregate, facts);
  return facts;
}

export function runtimeV2UnityVerificationStages(facts: RuntimeV2TerminalAcceptanceFacts, language: "zh" | "en") {
  const compile = facts.unityChecks.find(check => check.kind === "csharp" && check.status !== "not_unity_project");
  const checks = compile?.compilerChecks;
  if (!compile && !facts.consoleObservation && !facts.consoleRepairPending &&
      facts.playModeStatus === "not_run" && !facts.playModeRequired) return [];
  const zh = language === "zh";
  const compilation = !compile || ["project_fragment", "deferred_closed", "pending"].includes(compile.status)
    ? "not_run" : compile.status === "passed" || compile.status === "failed" ? compile.status : "unverified";
  const labels = zh
    ? { passed: "通过", failed: "失败", unverified: "未确认", not_run: "未执行" }
    : { passed: "passed", failed: "failed", unverified: "unverified", not_run: "not run" };
  const origin = checks?.origin === "new" ? (zh ? "本轮新增" : "New in this turn")
    : checks?.origin === "preexisting" ? (zh ? "修改前已有" : "Pre-existing") : "";
  const editor = checks?.editor ?? compilation;
  const guidance = unityVerificationGuidance(facts, compile, editor, zh);
  const stage = (id: keyof typeof guidance, name: string, status: VerificationStatus, detail = "") =>
    ({ id, name, status, label: labels[status], detail, ...guidance[id] });
  const route = compile?.source === "unity_cli" ? "Unity CLI" : compile?.source === "unity_mcp" ? "Unity MCP"
    : compile?.source === "unity_editor_batch" ? (zh ? "批处理" : "Batch mode") : "";
  const console = facts.consoleObservation;
  const source = console?.source === "cli" ? "Unity CLI" : console?.source === "official_mcp"
    ? (zh ? "官方 Unity MCP" : "Official Unity MCP") : console?.source === "mcp" ? "Unity MCP" : "";
  const retained = console?.retainedErrors
    ? (zh ? `历史记录保留 ${console.retainedErrors} 条错误` : `${console.retainedErrors} retained historical error(s)`) +
      (console.retainedCodes.length ? ` (${console.retainedCodes.join(", ")})` : "") : "";
  const flag = console?.compilationFailed === undefined ? "" : console.compilationFailed
    ? (zh ? "采样时编译失败" : "Compilation failure reported at sampling")
    : (zh ? "采样时未报告编译失败" : "No compilation failure reported at sampling");
  return [
    ...(compile ? [
      stage("dotnet", zh ? ".NET C# 静态编译" : ".NET C# static compilation", checks?.dotnet ?? "not_run",
        checks?.location ? [checks.location, origin].filter(Boolean).join(" · ") : ""),
      stage("editor", compile.verifiedByUnityValidation ? (zh ? "Unity Editor 项目验证" : "Unity Editor project verification")
        : (zh ? "Unity Editor 专项编译检查" : "Unity Editor compilation check"), editor, route),
    ] : []),
    ...(console ? [{
      id: "console" as const, name: zh ? "实时 Console" : "Live Console", status: "observed" as const,
      label: zh ? `${console.errors} 个错误` : `${console.errors} error${console.errors === 1 ? "" : "s"}`,
      detail: [source, flag, retained].filter(Boolean).join(" · "), reason: "", manual: "",
    }] : []),
    ...(facts.playModeRequired || facts.playModeStatus !== "not_run" ? [stage("playmode", "Play Mode", facts.playModeStatus)] : []),
  ];
}

/** A missing obligation may coexist with passing compiler and Console facts. */
export function unityAcceptanceGap(facts: RuntimeV2TerminalAcceptanceFacts, language: "zh" | "en") {
  const zh = language === "zh";
  if (facts.commandOperationPending) return zh
    ? "本轮按命令任务验收，尚未确认修改后的命令执行结果。"
    : "This turn requires command verification. The command result after the edit has not been confirmed.";
  if (facts.consoleRepairPending) return zh
    ? "尚未核实同一 Editor 中原始报错与本次修改后的复查结果。"
    : "The original diagnostics and the post-edit check have not been verified against the same Editor.";
  if (facts.behaviorCheckPending && !facts.playModeRequired && facts.playModeStatus === "not_run") return zh
    ? "本轮要求验证运行行为，当前版本尚无通过的行为测试结果。"
    : "The requested runtime behavior has no passing test for the current revision.";
  return "";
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

  lines.push(...isolatedTestLines(facts.isolatedTests || [], language));
  if (facts.frameWithoutRenderCheck) {
    lines.push(zh ? "- 已采集截图，当前版本没有通过的渲染状态断言。"
      : "- Screenshot captured. No rendered-state assertion passed on this version.");
  }
  const shownReviews = new Set<string>();
  for (const check of facts.outcomeChecks ?? []) {
    const kind = check.requirement === "image" ? (zh ? "图片复核" : "Image review")
      : zh ? check.requirement === "interaction" ? "交互" : check.requirement === "visual" ? "画面" : "行为"
      : check.requirement === "interaction" ? "Interaction" : check.requirement === "visual" ? "Rendering" : "Behavior";
    const status = check.evidenceId ? (zh ? "已验证" : "verified") + " (" + markdownCode(check.evidenceId) + ")"
      : check.failedEvidenceId ? (zh ? "检查未通过" : "check failed") + " (" + markdownCode(check.failedEvidenceId) + ")"
      : zh ? "尚未验证" : "unverified";
    lines.push(`- ${kind} · ${markdownCode(check.text.replace(/\s+/g, " "))} · ${status}`);
    const reviewId = check.evidenceId || check.failedEvidenceId;
    if (reviewId && check.reviewFindings && !shownReviews.has(reviewId)) {
      shownReviews.add(reviewId);
      const findings = redactPendingReviewSecrets(check.reviewFindings).replace(/\s+/g, " ");
      lines.push(`  - ${zh ? "模型观察" : "Model observations"} · ${markdownCode(findings)}`);
    }
  }
  if (facts.deniedIsolatedProbes) {
    lines.push(zh
      ? `- 本轮有 ${facts.deniedIsolatedProbes} 次临时检查因权限预检受阻，未执行，未计入项目验证。`
      : `- Permission checks blocked ${facts.deniedIsolatedProbes} isolated check request(s). They were not run or counted as project verification.`);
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
  for (const retry of auto.reproductions?.slice(0, 4) || []) {
    const file = markdownCode(retry.target);
    const detail = retry.artifactVerified
      ? (zh ? "，已核实输出文件内容发生变化" : ", output file content changed")
      : "";
    const probe = retry.probeId
      ? (zh ? "，后续引用该输出路径的命令也成功退出" : ", a subsequent command referencing the output path also exited successfully")
      : "";
    lines.push(zh ? `- ${file} 修改前失败的同一命令已成功复跑${detail}${probe}。`
      : `- The same invocation of ${file} failed before the edit and passed on rerun${detail}${probe}.`);
  }
  if (auto.totalCount > 0) {
    if (auto.standaloneNonzeroExitCount && auto.requiredCount === 0) {
      lines.push(zh
        ? `- 本轮共执行 ${auto.totalCount} 次自动检查，其中 ${auto.standaloneNonzeroExitCount} 次返回非零退出码。`
        : `- ${auto.standaloneNonzeroExitCount} of ${auto.totalCount} automated checks returned a non-zero exit code.`);
    } else if (auto.requiredCount > 0) {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：必选检查 ${auto.passedRequiredCount}/${auto.requiredCount} 通过（当前版本通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次，各项检查累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.passedRequiredCount}/${auto.requiredCount} required passed (${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary; ${auto.totalCount} total runs).`,
      );
    } else {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：当前边界通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次（累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary (${auto.totalCount} total runs).`,
      );
    }
    if (auto.unscopedPassedCount) {
      lines.push(zh ? `- 另有 ${auto.unscopedPassedCount} 次命令成功退出，但无法确认覆盖了修改文件，未计入通过次数。`
        : `- ${auto.unscopedPassedCount} successful exits lacked confirmed coverage of the changes and were excluded.`);
    }
    if (auto.staticChecksOnly?.length) {
      const labels = zh
        ? { build: "构建", typecheck: "类型检查", lint: "代码规范检查", check: "静态检查" }
        : { build: "build", typecheck: "type checking", lint: "lint", check: "static checks" };
      const checks = auto.staticChecksOnly.map(kind => labels[kind]).join(zh ? "、" : ", ");
      lines.push(zh
        ? `- 最新修改后通过的自动检查只涉及${checks}。仅凭这些检查无法确认运行时表现。`
        : `- The passing checks cover ${checks}. These results alone cannot verify runtime behavior.`);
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
  } else if (facts.isolatedTests?.length && !facts.documentReadbackVerified) {
    lines.push(zh ? "- 局部测试只反映隔离环境中的结果。当前版本没有通过项目级自动验收的记录。"
      : "- Local checks cover only the isolated environment. No project-level automated check passed for the current changes.");
  } else if (!auto.reproductions?.length && !facts.documentReadbackVerified && !facts.unityChecks.length && !facts.consoleObservation) {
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
        : playModeIssueDescription(check.reasonCode, zh) || describeWorkspaceToolFailure(check.reasonCode, language)?.cardMessage || check.detail;
      const detail = reason?.trim().replace(/\s+/g, " ").slice(0, 400);
      const expected = decodeSkillDraft(check.expectedOutcome).text.replace(/\s+/g, " ");
      const actual = check.executed;
      if (actual) {
        const name = actual.kind === "files" ? (zh ? "文件内容检查" : "File assertions")
          : actual.name ? markdownCode(actual.name) : (zh ? "命令检查" : "Command check");
        const exit = actual.kind === "command" && actual.exitedZero ? (zh ? " 退出码 0" : " exit code 0") : "";
        return `  - ${name}${exit} · ${statuses[check.status]} · ${zh ? "预期" : "Expected"} ${expected}`;
      }
      return `  - ${expected} · ${statuses[check.status]}${detail ? ` · ${detail}` : ""}`;
    });
    lines.push(`${zh ? "- 当前契约验收清单" : "- Current contract checks"}\n${checks.join("\n")}`);
  }

  const stages = runtimeV2UnityVerificationStages(facts, language);
  const staticCheck = facts.unityChecks.some(check => check.compilerChecks &&
    check.status !== "project_fragment" && check.status !== "not_unity_project");
  if (staticCheck) {
    lines.push(`- ${stages.filter(stage => stage.id === "dotnet" || stage.id === "editor")
      .map(stage => [stage.name, stage.label, stage.detail].filter(Boolean).join(" ")).join(" · ")}`);
  }
  for (const unity of facts.unityChecks) {
    if (staticCheck && unity.kind === "csharp") continue;
    const route = unity.kind === "csharp" ? stages.find(stage => stage.id === "editor")?.detail : "";
    lines.push([formatUnityCheckLine(unity, language), route].filter(Boolean).join(" · "));
  }
  for (const stage of stages) {
    if (stage.id === "console") {
      lines.push(`- ${stage.name} ${stage.label}${stage.detail ? ` · ${stage.detail}` : ""}`);
      continue;
    }
    const text = [stage.reason, stage.manual].filter(Boolean).join(zh ? "" : " ");
    if (text || stage.id === "playmode") {
      const title = staticCheck && stage.id !== "playmode" ? stage.name : `${stage.name} ${stage.label}`;
      lines.push(`- ${title}${text ? ` · ${text}` : ""}`);
    }
  }
  const gap = unityAcceptanceGap(facts, language);
  if (gap && !reason?.includes(gap)) lines.push(`- ${gap}`);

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
  return displaySkillMentions(lines.join("\n"));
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
  const planTitle = decodeSkillDraft(aggregate.sealedWorkPlan?.draft.objective || "").text.trim();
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
