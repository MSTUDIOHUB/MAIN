import type { TurnAggregateV1 } from "../runtime-v2/aggregate";
import { deriveRuntimeV2TerminalAcceptanceFacts, runtimeV2UnityVerificationStages, unityAcceptanceGap, type RuntimeV2TerminalAcceptanceFacts } from "../runtime-v2/terminalFacts";
import { isRuntimeV2ValidationAttempt } from "../runtime-v2/validationAttempt";

export type TurnValidationSummary = {
  level: "passed" | "failed" | "pending";
  label: string;
  compact: string;
  stages: ReturnType<typeof runtimeV2UnityVerificationStages>;
};

const cache = new WeakMap<TurnAggregateV1, Partial<Record<"zh" | "en", TurnValidationSummary | null>>>();

function pendingCheckDetail(checks: RuntimeV2TerminalAcceptanceFacts["automatedValidations"], zh: boolean): string {
  if (!checks.totalCount) return zh ? "必需检查未执行" : "Required checks not run";
  if (checks.missingRequiredCount) {
    const count = `${checks.passedRequiredCount}/${checks.requiredCount}`;
    return zh ? `待验证（必需检查已通过 ${count}）` : `Checks pending (${count} required checks passed)`;
  }
  if (checks.currentPassedCount) return zh ? "部分检查已通过，其余待验证" : "Some checks passed, others pending";
  return zh ? "当前版本待验证" : "Current version pending verification";
}

/** Use the same current-version facts as the final answer. Historical failed
 * attempts remain in the activity disclosure, separate from this verdict. */
export function turnValidationSummary(
  state: TurnAggregateV1 | undefined, language: "zh" | "en",
): TurnValidationSummary | null {
  if (!state) return null;
  const cached = cache.get(state) || {};
  if (cached[language] !== undefined) return cached[language];
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(state);
  const validation = facts.automatedValidations;
  const stages = runtimeV2UnityVerificationStages(facts, language);
  const zh = language === "zh";
  const failedLabel = zh ? "验证未通过" : "Checks failed";
  const pendingLabel = zh ? "待验证" : "Checks pending";
  const labels: string[] = [];
  let failed = false;
  let pending = false;
  if (facts.documentReadbackVerified) labels.push(zh ? "文档已回读" : "Documents read back");
  if (validation.missingRequiredCount > 0 ||
      (validation.totalCount && (!facts.documentReadbackVerified || validation.currentPassedCount))) {
    const current = state.events.filter(isRuntimeV2ValidationAttempt).filter(event => event.sequence > facts.latestMutationSequence);
    const fileOnly = current.length && current.every(event => event.presentation?.toolName === "assert_workspace_files");
    const direct = !facts.hasApprovedWorkPlan && !facts.hasExecutionContract;
    failed = facts.contractChecks.length ? facts.contractChecks.some(item => item.status === "failed")
      : validation.currentFailedCount > 0 && (!direct || !validation.allRequiredPassed);
    pending = !failed && (!validation.currentPassedCount || validation.missingRequiredCount > 0 ||
      direct && !validation.allRequiredPassed);
    labels.push(failed ? failedLabel : pending ? pendingCheckDetail(validation, zh)
      : fileOnly ? (zh ? "文件检查通过" : "File checks passed") : (zh ? "检查通过" : "Checks passed"));
  }
  for (const check of facts.unityChecks) {
    if (check.status === "not_unity_project") continue;
    const name = check.source === "dotnet_roslyn" ? stages.find(stage => stage.id === "dotnet")!.name
      : check.kind === "csharp" ? (zh ? "编译" : "Compilation") : (zh ? "Shader 导入" : "Shader import");
    failed ||= check.status === "failed";
    pending ||= check.status !== "passed" && check.status !== "failed";
    labels.push(name + (check.status === "passed" ? (zh ? "通过" : " passed")
      : check.status === "failed" ? (zh ? "失败" : " failed") : (zh ? "未确认" : " unverified")));
  }
  const console = stages.find(stage => stage.id === "console");
  if (console) labels.push(`${console.name} ${console.label}`);
  const editor = stages.find(stage => stage.id === "editor");
  if (editor && facts.editorRequired && editor.status !== "passed") {
    failed ||= editor.status === "failed";
    pending ||= editor.status !== "failed";
    if (facts.unityChecks.some(check => check.compilerChecks)) labels.push(`${editor.name} ${editor.label}`);
  }
  const gap = unityAcceptanceGap(facts, language);
  if (gap) {
    pending = true;
    labels.push(gap);
  }
  const playMode = stages.find(stage => stage.id === "playmode");
  if (playMode && (playMode.status !== "not_run" || facts.playModeRequired)) {
    labels.push(`${playMode.name} ${playMode.label}`);
    pending ||= playMode.status === "not_run";
  }
  failed ||= facts.playModeStatus === "failed";
  pending ||= facts.playModeStatus === "unverified";
  const summary: TurnValidationSummary | null = labels.length ? {
    stages,
    level: failed ? "failed" : pending ? "pending" : "passed",
    label: labels.join(" · "),
    compact: failed ? failedLabel : pending ? pendingLabel
      : labels.length === 1 ? labels[0]! : (zh ? "验证通过" : "Verified"),
  } : null;
  cached[language] = summary;
  cache.set(state, cached);
  return summary;
}
