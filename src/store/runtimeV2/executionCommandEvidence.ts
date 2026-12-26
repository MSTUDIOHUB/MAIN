import type { RuntimeV2Command, RuntimeV2EventDraft, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime-v2";
import { inspectCommandOutput } from "../../lib/runtime-v2/commandObservation";
import { latestRuntimeV2WorkspaceChange } from "../../lib/runtime-v2/validationReceipt";
import { analyzeValidationCommand, commandContainsFiniteValidator } from "../../lib/validationContract";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { observeCommandScope } from "./executionCommandScope";
import { commandArtifactObserver } from "./executionEffectEvidence";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { validationCommandFixHint } from "./executionValidationCommand";

/** Capture the baseline before dispatch. A missing observation can only
 * narrow the receipt. It must never trigger a second invocation. */
export async function beginCommandObservation(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    authority: RuntimeV2ExecutionValidationAuthority | undefined) {
  const before = await observeCommandScope(ports, command, authority);
  const artifact = await commandArtifactObserver(ports, command);
  return async (result: RuntimeV2EventDraft, native: Record<string, unknown> | null): Promise<RuntimeV2EventDraft> => {
    if (result.type === "validation.completed" && result.passed && before) {
      const after = await observeCommandScope(ports, command, authority);
      return { ...result, commandScope: after && before.manifestVersion === after.manifestVersion
        ? before : { targets: [], reason: "scope_changed" } };
    }
    if (result.type !== "tool.completed" || result.status !== "succeeded" || !native) return result;
    const observation = inspectCommandOutput(command.payload.arguments as Record<string, unknown>,
      String(native.stdout ?? ""), String(native.stderr ?? ""));
    const output = await artifact?.();
    return { ...result, ...(observation ? { commandObservation: observation } : {}),
      ...(output ? { commandArtifact: output } : {}) };
  };
}

export function commandFeedback(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, receipt: RuntimeV2EventDraft) {
  const scope = receipt.type === "validation.completed" ? receipt.commandScope : undefined;
  if (scope?.reason) return "Check scope (" + scope.reason + "). Covered changes " + JSON.stringify(scope.targets.slice(0, 8)) +
    ". Use a required check for the remaining files, or an assertion that fails on incorrect behavior.";
  if (receipt.type === "tool.completed" && receipt.commandObservation?.kind === "inconclusive") {
    return "Inspection inconclusive. A later stage could mask the exit status. Check the exact path and run the relevant stage directly.";
  }
  if (command.kind !== "execute_tool" || command.payload.toolName !== "run_command") return "";
  const text = String((command.payload.arguments as Record<string, unknown>)?.command || "");
  const reason = analyzeValidationCommand(text).rejectionReason;
  if (!reason) return "";
  const state = aggregateForCurrentTurn(ports);
  return command.phase === "validating" || reason === "inline_check_unscoped" ||
    state && latestRuntimeV2WorkspaceChange(state) && commandContainsFiniteValidator(text)
    ? "Shell result only (" + reason + "). " + validationCommandFixHint(reason) : "";
}
