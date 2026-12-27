import type { RuntimeV2Command, TurnAggregateV1 } from "../../lib/runtime-v2";
import { commandObservation } from "../../lib/runtime-v2/commandObservation";
import { scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import { latestRuntimeV2WorkspaceChange } from "../../lib/runtime-v2/validationReceipt";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";

/** Small current-attempt index into the actual tool history. No transcript,
 * command arguments, file contents or provider reasoning in the system prompt. */
export function executionRecoveryContext(state: TurnAggregateV1, request: RuntimeV2Command) {
  const pressure = request.payload.recoveryPressure as { reason?: string; stage?: string } | undefined;
  if (!pressure || !state.run || !isSameCanonicalRunIdentity(request.run, state.run.identity) ||
      !["non_novel_evidence", "repeated_action_rejected", "tool_execution_failed"].includes(pressure.reason || "")) return "";
  const scheduled = scheduledCommandsByKey(state);
  const boundary = latestRuntimeV2WorkspaceChange(state)?.sequence ?? -1;
  const sources = new Set<string>();
  const replayedTargets = new Set<string>();
  const issues = new Set<string>();
  let latest: string | undefined;
  let nonzeroExits = 0;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (event.sequence <= boundary) break;
    if (event.type !== "tool.completed" ||
        !isSameCanonicalRunIdentity(event.run, request.run)) continue;
    const command = scheduled.get(event.idempotencyKey);
    if (event.receiptOrigin === "replayed") {
      if (command?.payload.toolName === "read_file" && event.status === "succeeded") {
        latest ??= "replayed_read";
        const rawPath = String(
          (command.payload.arguments as Record<string, unknown> | undefined)?.path ||
            event.presentation?.target ||
            "",
        ).trim();
        if (rawPath && rawPath.length <= 160 && replayedTargets.size < 4) replayedTargets.add(rawPath);
      }
      continue;
    }
    if (!command || command.payload.toolName === "update_tasks") continue;
    const observation = commandObservation(command, event);
    const issue = event.failureReasonCode || (observation?.kind === "inconclusive" ? "masked_exit" : undefined);
    latest ??= issue || observation?.kind || event.status;
    if (issue && issues.size < 4 && /^[a-z_]{1,60}$/.test(issue)) issues.add(issue);
    if (issue === "command_exit_nonzero" && event.diagnosticVersion) nonzeroExits++;
    if (event.status !== "succeeded" || command.payload.toolName !== "read_file") continue;
    for (const item of event.evidence) {
      if (item.kind === "source" && item.version && sources.size < 3 && /^E\d+$/.test(item.id)) sources.add(item.id);
    }
  }
  if (!latest || (pressure.stage === "reconsider" && latest !== "masked_exit")) return "";
  const facts = {
    latest,
    recentReadIds: [...sources],
    issues: [...issues],
    nonzeroExits,
    ...(replayedTargets.size ? { replayedTargets: [...replayedTargets] } : {}),
  };
  const next = latest === "replayed_read" && replayedTargets.size > 0
    ? "Cache hits add no new evidence. Check [editable_source_v1] for visible ranges. Read only missing lines or use the visible source to make the supported change or verify it."
    : latest === "masked_exit" || latest === "target_not_found" || [...issues].some(code => code.startsWith("shell_"))
      ? "Resolve one exact path from the returned names and cwd. Inspect that file or run the failing stage directly with literal arguments."
      : nonzeroExits
        ? "Compare the failing diagnostic with the source at the failure site. Test one specific cause before repeating an invocation."
        : sources.size
          ? "Use the source already read. Identify the missing fact and check it directly, or make the supported change."
          : "Open a relevant result or test a specific hypothesis instead of listing more candidates.";
  return "Since the last edit or attempt boundary " + JSON.stringify(facts) + ". " + next;
}
