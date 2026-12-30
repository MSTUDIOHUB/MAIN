import { unityEditorShellRoute } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import { scheduledCommandsByKey } from "./executionContract";
import { deriveUnityCompilation, deriveUnityShaderImport } from "./unityCompilation";

/** Shared by the live-command gate and the retrospective explanation. Only
 * an actual closed-Editor observation can support the 'closed' label. */
export function currentUnityEditorIssue(state: TurnAggregateV1, projectRoot: string) {
  const workspace = state.turn.workspaceKey;
  const commands = scheduledCommandsByKey(state);
  const checks = [deriveUnityCompilation(state)?.receipt, deriveUnityShaderImport(state)?.receipt];
  let reason: "unity_editor_closed" | "unity_editor_unreachable" | undefined;
  for (const event of [...state.events].reverse()) {
    if (!("run" in event) || event.run.runId !== state.run?.identity.runId) continue;
    if (event.type === "guidance.admitted" || event.type === "run.resumed") break;
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    if (event.type === "tool.completed" && event.editorConsole) break;
    const check = checks.find(item => item?.sequence === event.sequence && item.result.projectRoot === projectRoot);
    if (check?.result.editor) {
      if (check.result.editor === "closed") reason = "unity_editor_closed";
      break;
    }
    const prior = commands.get(event.idempotencyKey)?.payload;
    if (prior?.toolName !== "run_command" || unityEditorShellRoute(prior.arguments as Record<string, unknown> || {}, workspace)?.projectRoot !== projectRoot) continue;
    if (event.failureReasonCode === "unity_editor_closed" || event.failureReasonCode === "unity_editor_unreachable") {
      reason = event.failureReasonCode;
      break;
    }
    if (event.type === "tool.completed" ? event.status === "succeeded" : event.passed) break;
  }
  return reason;
}
