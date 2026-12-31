import { isReadOnlyHttpProbeShellCommand, isReadOnlyShellInspectionToolCall } from "../repetitionGuard";
import type { RuntimeV2Command } from "./contracts";
import type { RuntimeV2EventDraft } from "./events";

type ToolReceipt = Extract<RuntimeV2EventDraft, { type: "tool.completed" }>;

function executed(receipt: ToolReceipt) {
  // A nonzero exit or timeout can follow a successful change earlier in the command.
  return receipt.receiptOrigin !== "replayed" && (receipt.status === "succeeded" ||
    (receipt.status === "failed" && receipt.failureKind === "execution_failed" &&
      (receipt.failureReasonCode === "command_exit_nonzero" || receipt.failureReasonCode === "command_timed_out" ||
        receipt.failureReasonCode === "workspace_rollback_incomplete")));
}

export function runtimeV2ObservedWorkspaceVersions(receipt: ToolReceipt) {
  if (!executed(receipt)) return [];
  return receipt.observedWorkspaceVersions ?? receipt.observedWorkspaceRemovals?.map(item => ({
    target: item.target, previousVersion: item.priorMutationVersion, version: "deleted",
  })) ?? [];
}

/** A command or incomplete rollback may invalidate earlier observations.
 * Neither proves a particular file change without checking disk. */
export function runtimeV2ToolMayChangeWorkspace(
  command: RuntimeV2Command | undefined,
  receipt: ToolReceipt,
): boolean {
  if (command?.kind !== "execute_tool" || !executed(receipt)) return false;
  if (receipt.failureReasonCode === "workspace_rollback_incomplete") return true;
  if (command.payload.toolName !== "run_command") return false;
  if (receipt.effectKind) return receipt.effectKind === "external_operation" && receipt.operationName === "run_command";
  const shellArgs = command.payload.arguments as Record<string, unknown> || {};
  return !isReadOnlyShellInspectionToolCall("run_command", shellArgs) &&
    !isReadOnlyHttpProbeShellCommand("run_command", shellArgs);
}

export const RESERVED_READ_RECEIPT_UNAVAILABLE = "reserved_read_receipt_unavailable";

/** A settled provider pair can represent a canceled dependency, not an
 * attempted tool action. Keep this distinction in every ledger consumer. */
export function isRuntimeV2UnexecutedToolReceipt<T extends {
  readonly type: string;
  readonly failureReasonCode?: string;
}>(event: T): event is Extract<T, { readonly type: "tool.completed" }> & {
  readonly failureReasonCode: "provider_batch_predecessor_failed" | "provider_batch_predecessor_unsettled" |
    "browser_runtime_unavailable" | "browser_service_not_ready" | "browser_service_start_failed" |
    "desktop_permission_denied" | "desktop_unsupported_platform" | "desktop_app_not_running" |
    "desktop_launch_failed" | "unity_project_fragment" |
    "effect_replay_blocked" | typeof RESERVED_READ_RECEIPT_UNAVAILABLE;
} {
  return event.type === "tool.completed" &&
    (event.failureReasonCode === "provider_batch_predecessor_failed" ||
      event.failureReasonCode === "provider_batch_predecessor_unsettled" ||
      event.failureReasonCode === "browser_runtime_unavailable" ||
      event.failureReasonCode === "browser_service_not_ready" ||
      event.failureReasonCode === "browser_service_start_failed" ||
      event.failureReasonCode === "desktop_permission_denied" ||
      event.failureReasonCode === "desktop_unsupported_platform" ||
      event.failureReasonCode === "desktop_app_not_running" ||
      event.failureReasonCode === "desktop_launch_failed" ||
      event.failureReasonCode === "unity_project_fragment" ||
      event.failureReasonCode === "effect_replay_blocked" ||
      event.failureReasonCode === RESERVED_READ_RECEIPT_UNAVAILABLE);
}
