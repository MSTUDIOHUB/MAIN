import { runtimeV2SequentialBatchKind } from "./providerToolSurface";
import type { RuntimeV2Command, RuntimeV2NormalizedToolCall, TurnAggregateV1 } from "../../lib/runtime";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime/validationAttempt";
import { PREPARED_WORKSPACE_READ_TOOLS, RUNTIME_V2_EDITOR_READ_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import { isReadOnlyShellInspectionToolCall, isSocketInspection } from "../../lib/repetitionGuard";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime/turnTaskReceipt";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { reusableRuntimeV2ContractValidation } from "../../lib/runtime/executionContractCoverage";

const independentRead = new Set(["knowledge_search", "knowledge_get_excerpt", "load_skill"]);

function commandReferencesPath(
  args: Record<string, unknown> | undefined,
  rawPath: string,
  workspace: string,
): boolean {
  if (!args || !rawPath.trim()) return false;
  const text = `${String(args.command || "")}\n${String(args.cwd || "")}`.replace(/\\/g, "/");
  const norm = normalizeValidationWorkspaceCwd(rawPath, workspace) || rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = norm.split("/").filter(Boolean).pop() || "";
  if (norm && norm !== "." && text.includes(norm)) return true;
  if (base && base.length >= 3) {
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[\\s/"'=:(])${escaped}($|[\\s/"'=:),;])`).test(text)) return true;
  }
  return false;
}

export interface RuntimeV2ShellBatchInterruption {
  readonly predecessorToolCallId: string;
  readonly reasonCode:
    | "provider_batch_predecessor_failed"
    | "provider_batch_predecessor_unsettled";
}

/** Reconstruct sequencing from the canonical provider/command/receipt ledger.
 * A batch can contain shell actions and reads, or ordered file writes.
 * A failed predecessor fences dependent siblings. A bound Editor observation
 * queries current state independently and still goes through its own authorization. */
export function runtimeV2SequentialShellBatchInterruption(
  aggregate: TurnAggregateV1 | null,
  command: RuntimeV2Command,
): RuntimeV2ShellBatchInterruption | null {
  const callId = String(command.payload.toolCallId || "");
  if (!aggregate || !callId) return null;
  let batchIndex = -1;
  let predecessors: readonly RuntimeV2NormalizedToolCall[] = [];
  let sourceReadWithPriorVersion = false;
  for (let index = aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = aggregate.events[index]!;
    if (event.type !== "provider.responded" || event.run.runId !== command.run.runId) continue;
    const calls = event.result.toolCalls;
    const currentIndex = calls.findIndex((call) => call.id === callId);
    if (currentIndex < 0) continue;
    if (currentIndex === 0 || !runtimeV2SequentialBatchKind(calls)) return null;
    if (calls[currentIndex]!.boundEditorObservation || RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(calls[currentIndex]!.name)) return null;
    batchIndex = index;
    const current = calls[currentIndex]!;
    const currentReadIsIndependent = independentRead.has(current.name);
    const workspace = aggregate.turn.workspaceKey;
    const readPath = current.name === "read_file" &&
      normalizeValidationWorkspaceCwd(String(current.arguments.path || ""), workspace);
    sourceReadWithPriorVersion = Boolean(readPath && aggregate.events.slice(0, index).some(event => {
      const evidence = event.type === "observation.recorded" ? [event.evidence]
        : event.type === "tool.completed" && event.status === "succeeded" ? event.evidence : [];
      return evidence.some(item => item.kind === "source" && item.version &&
        normalizeValidationWorkspaceCwd(item.target, workspace) === readPath);
    }));
    // Display-only checklist updates have no workspace/process effect and must
    // never fence independent sibling file edits, reads, or commands.
    predecessors = calls.slice(0, currentIndex)
      .filter(call =>
        call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME &&
        (!currentReadIsIndependent || call.name !== "run_command"),
      );
    break;
  }
  if (batchIndex < 0) return null;
  const predecessorIds = new Set(predecessors.map(call => call.id));
  const callsById = new Map(predecessors.map(call => [call.id, call]));
  const commandCalls = new Map<string, string>();
  const succeeded = new Map<string, boolean>();
  const shellDeniedBeforeDispatch = new Set<string>();
  const independentFailures = new Set<string>();
  const args = command.payload.arguments as Record<string, unknown> | undefined;
  const name = String(command.payload.toolName || "");
  const path = args?.path === undefined && name !== "read_file" ? "." : args?.path;
  const freshSourceRead = command.kind === "execute_tool" && PREPARED_WORKSPACE_READ_TOOLS.has(name) &&
    !command.payload.reusedReadReceiptDigest && !!args && typeof path === "string" && !!path.trim() &&
    !!normalizeValidationWorkspaceCwd(path, aggregate.turn.workspaceKey);
  const independentObservation = freshSourceRead || (name === "run_command" &&
    command.kind === "execute_tool" && !!args && isSocketInspection(args));
  for (const event of aggregate.events.slice(batchIndex + 1)) {
    if (!("run" in event) || event.run.runId !== command.run.runId) continue;
    if (event.type === "command.scheduled") {
      const id = String(event.command.payload.toolCallId || "");
      if (predecessorIds.has(id)) commandCalls.set(event.command.idempotencyKey, id);
    } else if (event.type === "tool.completed" || event.type === "validation.completed") {
      const id = commandCalls.get(event.idempotencyKey);
      if (!id) continue;
      const predecessor = callsById.get(id);
      // Only independently authorized observations may cross a known exit.
      // Scan every predecessor so a skipped observation cannot conceal an
      // earlier denial, an unsettled process, or a dependent write.
      if (independentObservation && predecessor?.name === "run_command" &&
          event.failureKind === "execution_failed" && event.failureReasonCode === "command_exit_nonzero" &&
          (event.type === "validation.completed" ? isRuntimeV2ValidationAttempt(event) && !event.passed
            : event.status === "failed" && event.receiptOrigin !== "replayed")) independentFailures.add(id);
      // A missing file (or an old checkpoint's skipped read) does not
      // determine another file's contents. Its own predecessors remain in
      // the scan, including any unsettled command or authorization refusal.
      if (independentObservation && predecessor && event.type === "tool.completed") {
        const source = PREPARED_WORKSPACE_READ_TOOLS.has(predecessor.name);
        const skipped = event.status === "blocked" && event.failureReasonCode === "provider_batch_predecessor_failed";
        if (source && event.status === "failed" && event.failureKind === "execution_failed" ||
            skipped && (source || predecessor.name === "run_command" && isSocketInspection(predecessor.arguments))) {
          independentFailures.add(id);
        }
      }
      if (command.kind === "execute_tool" && name === "run_command" &&
          predecessor && PREPARED_WORKSPACE_READ_TOOLS.has(predecessor.name) &&
          event.type === "tool.completed" && event.status === "failed" &&
          event.failureKind === "target_invalid" && event.failureReasonCode === "target_not_found") {
        const missingPath = String(predecessor.arguments?.path || "");
        if (missingPath && !commandReferencesPath(args, missingPath, aggregate.turn.workspaceKey)) {
          independentFailures.add(id);
        }
      }
      const reused = event.type === "validation.completed" && event.reusedValidationEventId && predecessor
        ? reusableRuntimeV2ContractValidation(aggregate, predecessor.name, predecessor.arguments) : undefined;
      succeeded.set(id, event.type === "validation.completed"
        ? (isRuntimeV2ValidationAttempt(event) && event.passed) ||
          (!!reused && reused.sequence < event.sequence && reused.eventId === event.reusedValidationEventId)
        : event.status === "succeeded");
      if (event.type === "tool.completed" && event.status === "blocked" &&
          event.failureReasonCode === "shell_workspace_path_escape") shellDeniedBeforeDispatch.add(id);
    }
  }
  for (const predecessor of predecessors) {
    const { id } = predecessor;
    if (independentFailures.has(id)) continue;
    // A fresh exact read of a previously observed file can stand on its own
    // after a non-mutating shell probe was denied before dispatch.
    if (sourceReadWithPriorVersion && shellDeniedBeforeDispatch.has(id) &&
        isReadOnlyShellInspectionToolCall(predecessor.name, predecessor.arguments)) continue;
    if (succeeded.get(id) !== true) return {
      predecessorToolCallId: id,
      reasonCode: succeeded.has(id)
        ? "provider_batch_predecessor_failed"
        : "provider_batch_predecessor_unsettled",
    };
  }
  return null;
}
