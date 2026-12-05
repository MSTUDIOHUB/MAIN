import type { RuntimeV2MutationRecoveryExcerpt } from "./correctiveMutationPolicy";
import type { RecoveryReadLease } from "../../lib/executeRecoveryTools";
import { buildPostMutationReadFileWindowForModel } from "../../lib/readFileWindow";
import type { RuntimeV2EventDraft } from "../../lib/runtime-v2";
import type { ToolDiffPreview } from "../../lib/toolDiff";

export const MUTATION_SOURCE_CHANGED_REASON = "mutation_source_changed";

export function runtimeV2MutationSourceRefreshInstruction(input: {
  target: string;
  requestedRange?: RecoveryReadLease["requestedRange"];
}): string {
  const start = input.requestedRange?.startLine;
  const end = input.requestedRange?.endLine;
  const bounded = start && end && end >= start
    ? { path: input.target, start_line: start, end_line: Math.min(end, start + 79) }
    : null;
  return bounded
    ? `Refresh the exact source with read_file(${JSON.stringify(bounded)}). Use its current version and bytes to propose a smaller edit.`
    : `Locate the relevant symbol in ${JSON.stringify(input.target)} and use read_file on the smallest relevant line range. Use its current version and bytes before proposing a new edit.`;
}

export function formatRuntimeV2PostWriteVersionReminder(
  toolName: string,
  evidence: readonly { readonly kind: string; readonly target: string; readonly version: string | null }[],
): string {
  if (toolName !== "replace_in_file" && toolName !== "write_file") return "";
  return evidence
    .filter((entry) => entry.kind === "mutation" && entry.version)
    .map((entry) => `[updated_version ${entry.target}: ${entry.version}] Prior source leases for ${entry.target} are superseded; use read_file on updated lines before any follow-up edit to ${entry.target}.`)
    .join("\n");
}

export function applyRuntimeV2PostWriteSourceReceipt(input: {
  readonly toolName: string;
  readonly completion: RuntimeV2EventDraft;
  readonly diffPreview?: ToolDiffPreview;
  readonly replaceText: string;
  readonly maxChars?: number;
  readonly consoleReceipt: string;
  readonly output: string;
}): {
  readonly completion: RuntimeV2EventDraft;
  readonly modelReceiptText: string;
} {
  const { toolName, completion, diffPreview, replaceText, maxChars, consoleReceipt, output } = input;
  if (
    completion.type !== "tool.completed" ||
    completion.effectKind !== "workspace_change" ||
    completion.status !== "succeeded"
  ) {
    return { completion, modelReceiptText: output };
  }
  const mutationEvidence = completion.evidence.filter((entry) => entry.kind === "mutation");
  const postWriteSourceWindow =
    toolName === "replace_in_file" &&
    mutationEvidence.length === 1 &&
    typeof diffPreview?.new === "string" &&
    mutationEvidence[0]?.version &&
    /^sha256-[a-f0-9]{64}$/.test(mutationEvidence[0].version)
      ? buildPostMutationReadFileWindowForModel({
          path: mutationEvidence[0].target,
          newContent: diffPreview.new,
          contentVersion: mutationEvidence[0].version,
          replaceText,
          maxChars,
        })
      : "";
  if (postWriteSourceWindow) {
    return {
      completion: {
        ...completion,
        modelContent: `${completion.modelContent || consoleReceipt}\n${postWriteSourceWindow}`,
      },
      modelReceiptText: `${output}\n${postWriteSourceWindow}`,
    };
  }
  const postWriteReminder = formatRuntimeV2PostWriteVersionReminder(toolName, completion.evidence);
  return {
    completion,
    modelReceiptText: postWriteReminder ? `${output}\n${postWriteReminder}` : output,
  };
}

export function runtimeV2MutationLeaseRejectionReason(input: {
  readonly toolName: string;
  readonly unexpectedTargets: readonly string[];
  readonly leaseTargets: readonly string[];
  readonly recoveryExcerpt?: RuntimeV2MutationRecoveryExcerpt | null;
}): string {
  const visibleTargets = new Set(input.leaseTargets);
  const missingTargets = input.unexpectedTargets.filter(
    (target) => !visibleTargets.has(target),
  );
  if (missingTargets.length > 0) {
    return [
      "MUTATION_SOURCE_NOT_VISIBLE:",
      `修改前必须先读取当前请求中尚不可见的目标：${missingTargets.join(", ")}。`,
    ].join(" ");
  }
  if (input.toolName === "replace_in_file") {
    const source = input.recoveryExcerpt;
    return [
      "REPLACE_SEARCH_TEXT_NOT_VISIBLE:",
      "search_text 与当前请求中已经可见的版本化源码不完全匹配。",
      "上一修改没有执行，工作区没有因此发生变化。请从下面的当前源码中复制最小且唯一的精确 search_text，再提交范围更小的修改。",
      source
        ? [
            `CURRENT_VERSIONED_SOURCE target=${JSON.stringify(source.target)} version=${JSON.stringify(source.version)} lines=${source.startLine}-${source.endLine}`,
            ...(source.diffHints && source.diffHints.length > 0
              ? source.diffHints.map((hint) => `DIFF_HINT: ${hint}`)
              : []),
            "---CURRENT SOURCE START---",
            source.content,
            "---CURRENT SOURCE END---",
          ].join("\n")
        : "当前请求没有可安全重放的相关片段；只读取确实缺失的精确范围。",
    ].join(" ");
  }
  return [
    "MUTATION_SOURCE_RANGE_NOT_VISIBLE:",
    `拟修改内容未被当前请求中的版本化源码安全覆盖：${input.unexpectedTargets.join(", ") || "未解析目标"}。`,
  ].join(" ");
}
