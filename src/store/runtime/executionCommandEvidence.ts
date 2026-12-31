import type { RuntimeV2Command, RuntimeV2EventDraft, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime";
import { inspectCommandOutput } from "../../lib/runtime/commandObservation";
import { isReadOnlyShellInspectionToolCall, isSocketInspection } from "../../lib/repetitionGuard";
import { latestRuntimeV2WorkspaceChange } from "../../lib/runtime/validationReceipt";
import { analyzeValidationCommand, commandContainsFiniteValidator } from "../../lib/validationContract";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { observeCommandScope } from "./executionCommandScope";
import { commandArtifactObserver } from "./executionEffectEvidence";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { validationCommandFixHint } from "./executionValidationCommand";

function noExitDiagnostic(native: Record<string, unknown>) {
  return typeof native.exitCode === "number" && native.exitCode !== 0 && !native.timedOut &&
    !native.truncated && !native.stdoutTruncated && !native.stderrTruncated &&
    ![native.stdout, native.stderr, native.error, native.message].some(value => String(value ?? "").trim());
}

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
    if (result.type !== "tool.completed" || !native) return result;
    if (result.status === "failed" && result.failureReasonCode === "command_exit_nonzero" &&
        native.exitCode === 1 && noExitDiagnostic(native) &&
        isSocketInspection(command.payload.arguments as Record<string, unknown>)) {
      return { ...result, commandObservation: { kind: "inconclusive", reason: "empty_socket_probe" } };
    }
    if (result.status !== "succeeded") return result;
    const observation = inspectCommandOutput(command.payload.arguments as Record<string, unknown>,
      String(native.stdout ?? ""), String(native.stderr ?? ""));
    const output = await artifact?.();
    return { ...result, ...(observation ? { commandObservation: observation } : {}),
      ...(output ? { commandArtifact: output } : {}) };
  };
}

export function commandFeedback(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, receipt: RuntimeV2EventDraft,
    native?: Record<string, unknown> | null) {
  const scope = receipt.type === "validation.completed" ? receipt.commandScope : undefined;
  if (scope?.reason) return "Check scope (" + scope.reason + "). Covered changes " + JSON.stringify(scope.targets.slice(0, 8)) +
    ". Use a required check for the remaining files, or an assertion that fails on incorrect behavior.";
  if (receipt.type === "tool.completed" && receipt.commandObservation?.kind === "inconclusive") {
    if (receipt.commandObservation.reason === "empty_socket_probe") {
      return "Socket query exited 1 with no matches or diagnostics. Service readiness is unknown. Use independent evidence instead of repeating this query unchanged.";
    }
    return "Inspection inconclusive. A later stage could mask the exit status. Check the exact path and run the relevant stage directly.";
  }
  if (command.kind !== "execute_tool" || command.payload.toolName !== "run_command") return "";
  if (receipt.type === "tool.completed" && receipt.status === "failed" &&
      receipt.failureReasonCode === "command_exit_nonzero" && native && noExitDiagnostic(native)) {
    return "The process exited without diagnostic output. Interpret the exit code using this command's semantics. If the observation is still needed, use an independent check.";
  }
  const args = command.payload.arguments as Record<string, unknown> | undefined;
  const text = String(args?.command || "");
  const analysis = analyzeValidationCommand(text);
  const reason = analysis.rejectionReason;
  if (!reason) return "";
  const state = aggregateForCurrentTurn(ports);
  const hasValidator = commandContainsFiniteValidator(text);
  const hasCriterionIds = Array.isArray(args?.criterion_ids) && args.criterion_ids.length > 0;
  const isStructuralRejection = reason === "pipeline_exit_status_ambiguous" || reason === "non_fail_fast_connector";
  const shouldReport =
    reason === "inline_check_unscoped" ||
    hasValidator ||
    hasCriterionIds ||
    (command.phase === "validating" && isStructuralRejection);
  if (!shouldReport) {
    if (command.phase !== "validating") return "";
    if (receipt.type === "tool.completed" && receipt.status !== "succeeded") return "";
    if (args && isReadOnlyShellInspectionToolCall("run_command", args)) return "";
    const boundarySeq = state ? (latestRuntimeV2WorkspaceChange(state)?.sequence ?? -1) : -1;
    const prefix = `Shell result only (${reason})`;
    const alreadyNotified = Boolean(state?.events.some((event) =>
      event.type === "tool.completed" &&
      event.sequence > boundarySeq &&
      typeof event.modelContent === "string" &&
      event.modelContent.includes(prefix),
    ));
    if (alreadyNotified) return "";
  }
  return "Shell result only (" + reason + "). " + validationCommandFixHint(reason, analysis);
}
