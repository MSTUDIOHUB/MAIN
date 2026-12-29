import { extractExactReadFileWindow } from "../../lib/readFileWindow";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { looksLongRunningShellCommand } from "../../lib/toolExecutionContract";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { taskSourceIndex } from "../../lib/runtime-v2/turnTaskTargets";

/** Offer a web-only check once a rejected launcher and a current frontend
 * manifest are both visible. Never execute or echo a project script body.
 * This is a suggestion, not a tool grant or an acceptance receipt. */
export function managedWebPreviewHint(state: TurnAggregateV1, language: "zh" | "en"): string {
  if (!state.run || state.strategy !== "execute") return "";
  const run = state.run.identity;
  let lastResponse = -1;
  let rejected: string | undefined;
  let rejectionSequence = -1;
  const manifests = new Map<string, { version: string; body: string; sequence: number }>();
  for (let i = state.events.length - 1; i >= 0; i--) {
    const e = state.events[i]!;
    if (e.type === "provider.responded" && lastResponse < 0 && isSameCanonicalRunIdentity(e.run, run)) {
      lastResponse = e.sequence;
      if (!rejected && !manifests.size) return "";
    }
    if (e.type !== "tool.completed" && e.type !== "validation.completed") continue;
    if (!isSameCanonicalRunIdentity(e.run, run)) continue;
    if (e.presentation?.toolName === "browser_evaluate") return "";
    if (e.type !== "tool.completed" || e.receiptOrigin === "replayed") continue;
    if (e.failureReasonCode === "shell_requires_managed_service" ||
        (e.status === "failed" && !e.failureReasonCode && e.presentation?.toolName === "run_command" &&
          looksLongRunningShellCommand(e.presentation.target))) {
      if (!rejected) {
        rejected = e.idempotencyKey;
        rejectionSequence = e.sequence;
      }
      continue;
    }
    if (e.status !== "succeeded" || e.presentation?.toolName !== "read_file" || !e.modelContent) continue;
    const source = e.evidence.find(item => item.kind === "source" && /(?:^|[\\/])package\.json$/.test(item.target));
    const path = normalizeValidationWorkspaceCwd(source?.target, state.turn.workspaceKey);
    if (!source?.version || !path || path === "." || manifests.has(path)) continue;
    const file = extractExactReadFileWindow(e.modelContent);
    if (!file || file.metadata.truncated || file.metadata.contentVersion !== source.version ||
        normalizeValidationWorkspaceCwd(file.metadata.path, state.turn.workspaceKey) !== path) continue;
    manifests.set(path, { version: source.version, body: file.content, sequence: e.sequence });
  }
  if (!rejected || !manifests.size) return "";
  const failed = scheduledCommandsByKey(state).get(rejected);
  if (failed?.payload.toolName !== "run_command" || !isSameCanonicalRunIdentity(failed.run, run)) return "";
  const args = failed.payload.arguments as Record<string, unknown>;
  const invocation = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-zA-Z][\w:.-]*)$/.exec(String(args?.command || "").trim());
  if (!invocation?.[2]) return "";
  const [, manager, script] = invocation;
  const { currentReads, currentRunReads } = taskSourceIndex(state);
  let directory: string | undefined;
  for (const [path, manifest] of manifests) {
    if (!currentRunReads.has(path) || currentReads.get(path) !== manifest.version) continue;
    let body: unknown;
    try { body = JSON.parse(manifest.body)?.scripts?.[script]; } catch { continue; }
    if (typeof body !== "string" || !/^vite(?:\s+(?:dev|serve))?$/.test(body.trim())) continue;
    // Do not guess between packages or repeat the hint on unrelated reads.
    if (directory || Math.max(rejectionSequence, manifest.sequence) <= lastResponse) return "";
    directory = path.slice(0, -"package.json".length).replace(/\/$/, "") || ".";
  }
  if (!directory) return "";
  const options = JSON.stringify({ start_cwd: directory, start_command: manager + " run " + script });
  return language === "en"
    ? "The inspected frontend script starts Vite directly. For a headless web check, prefer browser_evaluate (via tool_search if needed) with " + options + ". Reuse the server configuration for the loopback URL and check the requested behavior. Native windows and IPC require separate evidence."
    : "已读的前端脚本可直接启动 Vite。验证网页时优先用 browser_evaluate 做无头测试，必要时通过 tool_search 获取。服务参数可用 " + options + "。复用项目配置确定本机回环 URL，检查目标行为。原生窗口和 IPC 需单独验证。";
}
