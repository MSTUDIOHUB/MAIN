import {
  runtimeV2SubagentStartHasRunway,
  type RuntimeV2Command,
} from "../../lib/runtime";
import { attachFailureReasonCode, describeWorkspaceToolFailure } from "../../lib/workspaceToolFailure";
import { appendRuntimeV2ToolResultHistory } from "./executionProviderHistory";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

function boundedArgument(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function closeCollaborationToolCall(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  content: string,
): void {
  if (!command.payload.toolCallId) return;
  appendRuntimeV2ToolResultHistory(
    input.live,
    boundedArgument(command.payload.toolCallId, 256),
    content.trim().slice(0, 8_000),
  );
}

export function assertRuntimeV2SubagentScheduleRunway(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
): void {
  if (runtimeV2SubagentStartHasRunway({
    now: input.now(),
    lifecycleDeadlineAt: input.lifecycleDeadlineAt,
  })) return;

  const detail =
    "The shared lifecycle has less than two minutes remaining, so a new child cannot be admitted safely. Continue the parent task directly.";
  closeCollaborationToolCall(
    input,
    command,
    `SUBAGENT_SCHEDULE_REJECTED [code=subagent_insufficient_runway]: ${detail}`,
  );
  input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    reason: "insufficient_lifecycle_runway",
    lifecycleDeadlineAt: input.lifecycleDeadlineAt ?? null,
  });
  throw attachFailureReasonCode(new Error(detail), "subagent_insufficient_runway");
}

export function optionalDelegationFeedback(reason: string, rejectedPlanOffer: boolean): string {
  switch (reason) {
    case "automatic_delegation_only":
      return "The scheduler owns assignment for this turn. Continue independent work without submitting a child proposal.";
    case "automatic_review_unavailable":
      return "The review no longer has a current independent scope or available capacity. Continue the parent task directly.";
    case "automatic_task_unavailable":
      return "The assignment is no longer ready. Continue the parent task with current permissions and evidence.";
    case "explore_targets_absent":
      return "The target paths do not exist on disk yet, so read-only exploration was skipped. Create or modify them directly or via an authorized implementation contract.";
    case "memory_pressure_constrained":
      return "Local memory headroom is constrained, so this optional child task was skipped to keep the parent run responsive. Continue the parent task directly.";
    case "proposal_scope_mismatch":
      if (rejectedPlanOffer) return "The requested paths, task kind or evidence did not match an offered planning scope. Continue the parent task directly and use authorized reads for any missing facts.";
      return "No child started. Match one current suggestion's task_kind, required_paths and evidence_refs exactly. Omit allowed_paths or include all required_paths within that suggestion. You can continue directly.";
    case "previous_read_failed":
      return "An earlier child could not complete this read assignment. Check its available evidence and take over any remaining checks in the parent. Changing citations or auxiliary files cannot restart it.";
    case "invalid_source_scope":
      return "Use workspace-relative paths. Omit allowed_paths or include all required_paths in it.";
    case "no_independent_scope":
      return "No current suggestion matches these evidence references. Handle this work directly or propose a separate fresh investigation without evidence_refs.";
    case "already_delegated":
      return "This work is already assigned. Use its findings when available.";
    case "source_evidence_mismatch":
    case "stale_source_evidence":
      return "The assignment needs current primary evidence for the selected files.";
    case "missing_implementation_operation":
      return "No child started. Your write proposal omitted implementation_operation. If you still want to delegate, resend the proposal with implementation_operation set to the exact create, modify or delete operation from the current contract or ready approved step.";
    case "invalid_implementation_scope":
      return "Assign independent pending contract or ready approved plan files with the same authorized operation and implementation_plan. Otherwise continue directly.";
    default:
      return describeWorkspaceToolFailure(reason, "en")?.modelHint ??
        "An independent read needs an objective, narrow workspace-relative required_paths and spare capacity. Continue any independent work.";
  }
}
