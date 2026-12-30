import type { RuntimeV2Command, RuntimeV2NormalizedProviderResult } from "../../lib/runtime/contracts";
import { canvasReplyDocument } from "../../lib/canvasReplyDocument";
import { VISUAL_PREVIEW_INVALID, pendingVisualRepair } from "../../lib/runtime/visualRepair";
import { describeVisualIssue } from "../../lib/visualizeDiagnostics";
import { hasVisualizePrefix } from "../../lib/visualizeCommand";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** Validate only complete candidate answers. No hidden reasoning, tool output
 * or intermediate narration is rendered. Never repeat an effect to fix a view. */
export async function checkVisualAnswer(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  result: RuntimeV2NormalizedProviderResult,
  signal: AbortSignal,
): Promise<RuntimeV2NormalizedProviderResult> {
  const text = result.visibleText;
  if (!text || result.diagnostics.length || result.toolCalls.length || result.actionReceipts?.length ||
      typeof document === "undefined" || !document.body) return result;
  const repair = command.payload.visualRepair === true;
  if (!repair && !/(?:`{3,}|~{3,})[ \t]*(?:present_(?:visual|canvas)|html)\b/i.test(text)) return result;
  const turn = ports.get().conversationTurns?.find((turn: { id: string }) => turn.id === command.run.turnId);
  const requested = hasVisualizePrefix(turn?.userPrompt || String(command.payload.objective || ""));
  const language = ports.context.phaseLanguage;
  let issue: string | undefined;
  let unchanged = false;
  let checked = 0;
  signal.throwIfAborted();
  try {
    const doc = canvasReplyDocument(text, language, requested, error => { issue ??= error; });
    if (repair && requested && !doc?.blocks.length) issue ??= "fence";
    let rejectedHtml: string | undefined;
    for (const block of doc?.blocks ?? []) {
      if (issue) break;
      if (block.view !== "visual") continue;
      const { verifyVisualHtml } = await import("../../components/canvas/visualizeFrame");
      checked++;
      issue = await verifyVisualHtml(block.html, signal);
      if (issue) rejectedHtml = block.html.trim();
    }
    if (issue && repair) {
      // Changed surrounding prose does not fix the rejected fragment.
      const previous = pendingVisualRepair(aggregateForCurrentTurn(ports));
      unchanged = previous?.draft.trim() === text.trim();
      if (!unchanged && previous && rejectedHtml) {
        const prior = canvasReplyDocument(previous.draft, language, requested);
        unchanged = !!prior?.blocks.some(candidate =>
          candidate.view === "visual" && candidate.html.trim() === rejectedHtml);
      }
    }
  } catch {
    signal.throwIfAborted();
    issue = "unavailable";
  }
  signal.throwIfAborted();
  if (!issue && !checked && !repair) return result;
  const detail = issue && describeVisualIssue(issue, "en");
  // Identical rejected output or a missing local engine cannot improve by
  // replaying the same model decision. Different failures use normal recovery.
  const retryable = issue !== "unavailable" && !unchanged;
  ports.logStoreEvent("runtime_v2_visual_preview_checked", {
    turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
    checked, repair, status: !issue ? "passed" : retryable ? "repair" : "failed",
    reason: issue?.split(":")[0], detail,
  });
  if (!issue) return result;
  const message = retryable ? [
    "Local visual preview rejected the previous answer.", detail,
    "Return the complete corrected answer with a single top-level visual fence. Preserve data, working controls and supported effects including local SVG filters and CSS animations. Do not replace them with labels. Keep the layout compact and responsive. Test each control both ways. Update the visual elements and reset stale classes, styles and visibility on return. No tool calls or project actions.",
  ].join(" ") : [
    language === "zh" ? "预览未通过本地验证，已保留回复供检查。" : "Preview verification failed. The reply is retained for inspection.",
    describeVisualIssue(issue, language),
  ].join(" ");
  return { ...result, diagnostics: [{ code: VISUAL_PREVIEW_INVALID, message, retryable }] };
}
