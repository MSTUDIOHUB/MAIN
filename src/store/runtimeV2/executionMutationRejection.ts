import { sha256Hex } from "../../lib/sha256";
import { PATCH_TOOL_NAMES } from "../../lib/workspaceMutationTools";
import type { RuntimeV2MutationRecoveryExcerpt } from "./correctiveMutationPolicy";
import type { RecoveryReadLease } from "../../lib/executeRecoveryTools";
import { buildPostMutationReadFileWindowForModel } from "../../lib/readFileWindow";
import type { RuntimeV2EventDraft, TurnAggregateV1 } from "../../lib/runtime-v2";
import { comparableMutationVersion, runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime-v2/validationReceipt";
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

export function applyRuntimeV2PostWriteSourceReceipt(input: {
  readonly toolName: string;
  readonly completion: RuntimeV2EventDraft;
  readonly aggregate?: TurnAggregateV1 | null;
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
    PATCH_TOOL_NAMES.has(toolName) && mutationEvidence.length === 1 &&
    diffPreview?.fullFile && diffPreview.path === mutationEvidence[0]?.target &&
    mutationEvidence[0]?.version === `sha256-${sha256Hex(diffPreview.new)}`
      ? buildPostMutationReadFileWindowForModel({
          path: mutationEvidence[0].target,
          newContent: diffPreview.new,
          contentVersion: mutationEvidence[0].version,
          replaceText,
          maxChars,
        })
      : "";
  // A return to earlier bytes can be intentional. Describe it without
  // rejecting the change or treating its earlier validation as current.
  const prior = input.aggregate ? runtimeV2WorkspaceChangeReceipts(input.aggregate) : [];
  const repeated = mutationEvidence.length > 0 && mutationEvidence.every(item =>
    item.version && prior.some(receipt => receipt.run.runId === completion.run.runId &&
      receipt.evidence.some(previous => previous.kind === "mutation" && previous.target === item.target &&
        comparableMutationVersion(previous.version) === comparableMutationVersion(item.version))));
  // Full writes already carry the text. A patch can carry only a delta.
  const source = postWriteSourceWindow || (PATCH_TOOL_NAMES.has(toolName) &&
    mutationEvidence.some(entry => entry.version && entry.version !== "deleted")
    ? "Updated text omitted. For further edits to these files, refresh the affected lines with read_file."
    : "");
  const detail = [
    repeated ? "Each affected path now matches a version already produced earlier in this run." : "",
    source,
  ].filter(Boolean).join("\n");
  if (!detail) return { completion, modelReceiptText: output };
  return {
    completion: { ...completion, modelContent: `${completion.modelContent || consoleReceipt}\n${detail}` },
    modelReceiptText: `${output}\n${detail}`,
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
      `本项未执行，提交时缺少 ${missingTargets.join(", ")} 的当前版本。先前写入会更新版本。请依据最新源码继续，只用 read_file 补齐缺失内容。`,
    ].join(" ");
  }
  if (input.toolName === "replace_in_file" || input.recoveryExcerpt) {
    const source = input.recoveryExcerpt;
    return [
      input.toolName === "apply_patch" ? "PATCH_CONTEXT_MISMATCH:" : "REPLACE_SEARCH_TEXT_NOT_VISIBLE:",
      "拟替换的原文与当前可见源码不完全匹配，本项未执行。请从当前源码复制最小且唯一的匹配片段，保留缩进和换行。",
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
