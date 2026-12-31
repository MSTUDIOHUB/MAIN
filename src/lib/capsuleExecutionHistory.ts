import type { CapsuleLiveActivity } from "./capsuleLiveActivity";
import { capsuleReceiptStatus } from "./capsuleModelFeedback";
import type { TurnAggregateV1 } from "./runtime/aggregate";
import type { RuntimeV2NormalizedProviderResult } from "./runtime/contracts";
import { normalizeRuntimeV2FileIdentity } from "./runtime/fileIdentity";
import { hasRuntimeV2ValidationVerdict, isIsolatedTestAttempt } from "./runtime/validationAttempt";
import { deriveRuntimeV2ValidationDiagnosticDelta } from "./runtime/validationDiagnosticDelta";
import { runtimeV2WorkspaceChangeReceipts } from "./runtime/validationReceipt";
import { isSameCanonicalRunIdentity } from "./turnRuntimeContract";

export interface CapsuleExecutionItem {
  readonly key: string;
  readonly at: number;
  readonly kind: "write" | "read" | "retry" | "blocked" | "validation" | "reused" | "wait";
  readonly title: string;
  readonly detail?: string;
}

/** Project only owned receipts and dispatch facts. Never render tool arguments,
 * command output, model drafts or diagnostic text as a public update. */
export function collectCapsuleExecutionHistory(
  state: TurnAggregateV1 | null | undefined, language: "zh" | "en",
  live?: Pick<Extract<CapsuleLiveActivity, { kind: "model" }>, "retry" | "run" | "commandKey">,
): CapsuleExecutionItem[] {
  const owner = state?.run?.identity;
  if (!owner || !state) return [];
  const zh = language === "zh";
  const items: CapsuleExecutionItem[] = [];
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  let reads = 0, cached = 0, readAt = 0, readKey = "";
  function flushReads() {
    if (!reads) return;
    items.push({ key: readKey, at: readAt, kind: "read",
      title: zh ? `读取文件 ${reads} 次` : `${reads} file read${reads > 1 ? "s" : ""}`,
      detail: cached ? (zh ? `其中 ${cached} 次复用已有结果` : `${cached} from cache`) : undefined });
    reads = cached = 0;
  }
  const retries = new Set<string>();
  function retry(id: string, fact: NonNullable<RuntimeV2NormalizedProviderResult["retry"]>) {
    if (retries.has(id) || !Number.isFinite(fact.at) || !Number.isFinite(fact.elapsedMs)) return;
    retries.add(id);
    flushReads();
    const timeout = fact.reason === "reasoning_only_timeout";
    const seconds = Math.max(0, Math.round(fact.elapsedMs / 1000));
    items.push({ key: "retry-" + id, kind: "retry", at: fact.at,
      title: fact.reason === "reasoning_repetition" ? (zh ? "检测到重复推理，已重试" : "Retried after repeated reasoning")
        : timeout ? (zh ? "推理超时，已重试" : "Retried after reasoning timeout")
        : (zh ? "输出截断，已重试" : "Retried after truncated output"),
      detail: zh ? `上次请求耗时 ${seconds} 秒` : `Previous request took ${seconds}s` });
  }
  for (const e of state.events) {
    if (!("run" in e) || !isSameCanonicalRunIdentity(e.run, owner)) continue;
    const key = String(e.sequence);
    const add = (kind: CapsuleExecutionItem["kind"], title: string, detail?: string) => {
      flushReads();
      items.push({ key, at: e.at, kind, title, detail });
    };
    if (e.type === "provider.responded" && e.result.retry) {
      retry(e.idempotencyKey, e.result.retry);
    } else if ((e.type === "tool.completed" || e.type === "subagent.completed") && writes.has(e)) {
      const paths = e.evidence.flatMap(item => {
        const path = item.kind === "mutation" && normalizeRuntimeV2FileIdentity(item.target, state.turn.workspaceKey);
        return path && !/^(?:\/|[a-z]:\/|\.\.\/)/i.test(path) ? [path] : [];
      });
      add("write", zh ? "已保存修改" : "Changes saved", [...new Set(paths)].join(" · "));
    } else if (e.type === "tool.completed") {
      if (e.status === "succeeded" && e.presentation?.toolName === "read_file") {
        if (!reads) readKey = key;
        reads++;
        if (e.receiptOrigin === "replayed") cached++;
        readAt = e.at;
      } else if (isIsolatedTestAttempt(e) || e.status !== "succeeded") {
        const status = capsuleReceiptStatus(e, language);
        if (status) add(isIsolatedTestAttempt(e) ? "validation" : "blocked", status);
      }
    } else if (e.type === "validation.completed") {
      if (e.reusedValidationEventId) add("reused", zh ? "复用此前验证结果" : "Reused a previous check");
      else add(hasRuntimeV2ValidationVerdict(e) ? "validation" : "blocked",
        capsuleReceiptStatus(e, language, 1, deriveRuntimeV2ValidationDiagnosticDelta(state, e)) ??
        (zh ? "未取得验证结果" : "No check result"));
    } else if (e.type === "run.wait_started") {
      add("wait", zh ? "等待用户决定" : "Waiting for your decision");
    } else if (e.type === "run.paused") {
      add("blocked", zh ? "执行已暂停" : "Execution paused");
    } else if (e.type === "command.completed" && e.status === "failed" && e.providerRetryAt) {
      add("retry", zh ? "请求失败，已安排重试" : "Request failed, retry scheduled");
    }
  }
  flushReads();
  if (live?.retry && isSameCanonicalRunIdentity(live.run, owner)) retry(live.commandKey, live.retry);
  return items;
}
