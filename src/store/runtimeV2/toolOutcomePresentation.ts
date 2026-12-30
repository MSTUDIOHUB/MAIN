import type { RuntimeV2Event } from "../../lib/runtime-v2/events";
import type { RuntimeV2ToolPresentation } from "../../lib/runtime-v2/contracts";
import type { ToolDiffPreview } from "../../lib/toolDiff";
import { isRuntimeV2UnexecutedToolReceipt } from "../../lib/runtime-v2/toolReceipt";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime-v2/validationAttempt";
import { buildToolResultPresentation } from "../../lib/toolResultPresentation";
import { isShellCommandTool } from "../../lib/toolPresentation";
import { describeWorkspaceToolFailure } from "../../lib/workspaceToolFailure";
import { UNITY_COMPILE_PROJECT_TOOL, unityEditorCheckSourceSummary, type UnityCompilationResult } from "../../lib/runtime-v2/unityCompilation";

type Completion = Extract<RuntimeV2Event, { type: "tool.completed" | "validation.completed" }>;

// Keep the original output behind the debug disclosure. Only read the exit
// status from the diagnosticPreview header or the top-level command result.
function commandExitCode(message: string): number | undefined {
  const header = /^exitCode: (-?\d+)(?:\r?\n|$)/.exec(message);
  if (header) return Number(header[1]);
  if (message.trimStart().startsWith("{")) {
    try { return JSON.parse(message).exitCode; } catch { /* truncated preview */ }
  }
}

function toolIssueSummary(completion: Completion, language: "zh" | "en") {
  const { presentation, failureReasonCode } = completion;
  const zh = language === "zh";
  if (failureReasonCode === "provider_batch_predecessor_failed") return zh ? "前序操作失败" : "A preceding operation failed";
  if (failureReasonCode === "provider_batch_predecessor_unsettled") return zh ? "前序操作尚无结果" : "A preceding operation has no result yet";
  if (failureReasonCode === "scope_denied") return zh ? "超出授权范围" : "Outside the allowed scope";
  if (!presentation || !isShellCommandTool(presentation.toolName)) return;
  if (failureReasonCode === "command_timed_out") return zh ? "运行超时" : "Timed out";
  if (failureReasonCode === "command_exit_nonzero") {
    const code = commandExitCode(presentation.message || "");
    if (Number.isSafeInteger(code) && code !== 0) return zh ? `退出码 ${code}` : `Exit code ${code}`;
    return zh ? "返回了非零退出码" : "Non-zero exit code";
  }
}

function compilationSummary(completion: Completion, language: "zh" | "en") {
  if (completion.type !== "tool.completed" || completion.presentation?.toolName !== UNITY_COMPILE_PROJECT_TOOL ||
      !completion.modelContent || completion.status !== "failed") return;
  try {
    const result: UnityCompilationResult = JSON.parse(completion.modelContent);
    if (result?.status !== "failed" && result?.status !== "unavailable") return;
    const route = unityEditorCheckSourceSummary(result, language);
    if (route) return route;
    // Legacy closed-Editor interruptions carried a reason code but no source.
    const exit = /^UNITY_BATCH_COMPILE_VERDICT_UNAVAILABLE \(exit (-?\d+)\)$/.exec(result.message || "");
    if (exit) return language === "zh" ? `未取得编译结论 · 退出码 ${exit[1]}` : `No compiler verdict · exit ${exit[1]}`;
  } catch { /* Fall back to the saved presentation for older receipts. */ }
}

/** UI copy only. Canonical receipts and provider feedback retain their exact
 * contents; a transport settlement never becomes an attempted operation. */
export function runtimeV2ToolOutcomePresentation(completion: Completion, language: "zh" | "en") {
  const notExecuted = isRuntimeV2UnexecutedToolReceipt(completion) ||
    (completion.type === "validation.completed" && !isRuntimeV2ValidationAttempt(completion));
  const blocked = completion.type === "tool.completed" && completion.status === "blocked";
  const failed = completion.type === "tool.completed" ? completion.status === "failed" : !completion.passed;
  const toolOutcome = notExecuted ? "not_executed" : blocked ? "blocked" : failed ? "failed" : "succeeded";
  const presentation = completion.presentation;
  // Display previews may be truncated in the middle of an owned JSON/read
  // envelope. Parse its intact canonical model receipt before formatting;
  // neither the receipt nor the execution outcome is changed here.
  const readMessage = completion.type === "tool.completed" ? completion.modelContent || presentation?.message : presentation?.message;
  const readPresentation = toolOutcome === "succeeded" && presentation
    ? buildToolResultPresentation({ toolName: presentation.toolName, message: readMessage || "", language }) : undefined;
  const readableRead = readPresentation?.kind === "text" && readPresentation.parsed ? readPresentation : undefined;
  const failure = toolOutcome !== "succeeded"
    ? describeWorkspaceToolFailure(completion.failureReasonCode, language, presentation?.toolName)?.cardMessage
    : undefined;
  const emptyProbe = completion.type === "tool.completed" && completion.commandObservation?.reason === "empty_socket_probe";
  const message = toolOutcome === "not_executed"
    ? failure ||
      (language === "zh" ? "本操作未执行，没有产生成功或失败结果。" : "This operation was not executed and produced no success or failure result.")
    : toolOutcome === "blocked"
    ? failure ||
      (language === "zh" ? "本操作被阻止，未执行。请根据权限或前置条件调整后续操作。" : "This operation was blocked before execution. Adjust the next action to its permissions and prerequisites.")
    : toolOutcome === "failed" && completion.type === "tool.completed"
    ? (() => {
        if (emptyProbe) return language === "zh"
          ? "端口查询退出码为 1，未返回匹配项或诊断信息，服务状态仍需确认。"
          : "Socket query exited 1 with no matches or diagnostics. Service readiness is unknown.";
        if (failure) {
          return language === "zh" ? `执行失败：${failure}` : `Execution failed: ${failure}`;
        }
        return language === "zh" ? "执行失败，原始输出已保留在调试详情中。" : "Execution failed. The original output is available in debug details.";
      })()
    : readableRead ? readMessage || "" : presentation?.message || (failed
      ? language === "zh" ? "验证未通过，请检查失败输出。" : "Validation did not pass; inspect the failure output."
      : "");
  const diagnosticDetails = toolOutcome === "succeeded" && !readableRead ? undefined : [
    completion.failureKind,
    completion.failureReasonCode,
    presentation?.message,
    presentation?.observationSummary,
    completion.type === "tool.completed" ? completion.modelContent : undefined,
  ].filter((value, index, all) => value && all.indexOf(value) === index).join("\n");
  const receiptSummary = notExecuted || blocked ? undefined : compilationSummary(completion, language) || presentation?.receiptSummary;
  return { toolOutcome, message, diagnosticDetails, target: readableRead?.displayTarget,
    toolIssueSummary: toolOutcome === "succeeded" ? undefined : emptyProbe ? message : failure || toolIssueSummary(completion, language),
    observationSummary: receiptSummary || (completion.type === "validation.completed" && !notExecuted
      ? presentation?.observationSummary || message : readableRead?.meta[0] || message) } as const;
}

function compactDiffText(
  value: string,
  start: number,
  end: number,
): string {
  const prefixOmitted = start > 0;
  const suffixOmitted = end < value.length;
  return [
    prefixOmitted ? "[... earlier unchanged content omitted ...]\n" : "",
    value.slice(start, end),
    suffixOmitted ? "\n[... later unchanged content omitted ...]" : "",
  ].join("");
}

export function boundedPresentationDiff(
  preview: ToolDiffPreview | undefined,
): RuntimeV2ToolPresentation["diff"] | undefined {
  if (!preview) return undefined;
  const oldText = String(preview.old || "");
  const newText = String(preview.new || "");
  const maxCombinedChars = 120_000;
  if (oldText.length + newText.length <= maxCombinedChars) {
    return {
      old: oldText,
      new: newText,
      ...(preview.path ? { path: preview.path } : {}),
      ...(typeof preview.existed === "boolean"
        ? { existed: preview.existed }
        : {}),
      ...(typeof preview.fullFile === "boolean"
        ? { fullFile: preview.fullFile }
        : {}),
    };
  }
  let commonPrefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (
    commonPrefix < maxPrefix &&
    oldText.charCodeAt(commonPrefix) === newText.charCodeAt(commonPrefix)
  ) {
    commonPrefix += 1;
  }
  let commonSuffix = 0;
  while (
    commonSuffix < oldText.length - commonPrefix &&
    commonSuffix < newText.length - commonPrefix &&
    oldText.charCodeAt(oldText.length - 1 - commonSuffix) ===
      newText.charCodeAt(newText.length - 1 - commonSuffix)
  ) {
    commonSuffix += 1;
  }
  const contextChars = 24_000;
  const oldStart = Math.max(0, commonPrefix - contextChars);
  const newStart = Math.max(0, commonPrefix - contextChars);
  const oldEnd = Math.min(
    oldText.length,
    oldText.length - commonSuffix + contextChars,
  );
  const newEnd = Math.min(
    newText.length,
    newText.length - commonSuffix + contextChars,
  );
  return {
    old: compactDiffText(oldText, oldStart, oldEnd),
    new: compactDiffText(newText, newStart, newEnd),
    ...(preview.path ? { path: preview.path } : {}),
    ...(typeof preview.existed === "boolean"
      ? { existed: preview.existed }
      : {}),
    ...(typeof preview.fullFile === "boolean"
      ? { fullFile: preview.fullFile }
      : {}),
  };
}
