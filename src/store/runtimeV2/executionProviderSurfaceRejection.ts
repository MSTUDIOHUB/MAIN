import { FILE_EDIT_TOOL_NAMES } from "../../lib/workspaceMutationTools";
import type {
  RuntimeV2Command,
  RuntimeV2NormalizedProviderResult,
} from "../../lib/runtime-v2";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  normalizeWorkspacePathIdentity,
  workspacePathsReferToSameFile,
} from "../../lib/workspacePaths";
import {
  appendRuntimeV2ProviderFeedbackHistory,
  appendRuntimeV2RejectedToolCallBatchHistory,
  rememberRuntimeV2ProviderResult,
} from "./executionProviderHistory";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import {
  runtimeV2ProviderToolCallIdentity,
  unexpectedRuntimeV2ProviderToolNames,
  runtimeV2SequentialBatchKind,
} from "./providerToolSurface";
import {
  latestRuntimeV2CorrectiveMutationFailure,
  type RuntimeV2ProviderEffectFacts,
} from "./executionProviderEffectFacts";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { deriveRuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import {
  formatRuntimeV2ToolSchemaHint,
  runtimeV2ProviderToolArgumentViolation,
} from "./executionProviderTools";
import { providerAssistantHistory, withProviderToolCallIds } from "./providerChatHistory";
import { ASK_USER_QUESTIONS } from "./executionQuestionControl";

function rejectedProviderResult(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly result: RuntimeV2NormalizedProviderResult;
  readonly rejectedCall: RuntimeV2NormalizedProviderResult["toolCalls"][number];
  readonly feedbackCode: string;
  readonly feedback: string;
  readonly reason: string;
  readonly actionIdentity?: string;
  readonly logData?: Readonly<Record<string, unknown>>;
}): RuntimeV2NormalizedProviderResult {
  const actionIdentity = input.actionIdentity ||
    runtimeV2ProviderToolCallIdentity(input.rejectedCall);
  appendRuntimeV2ProviderFeedbackHistory(input.ports.live, {
    code: input.feedbackCode,
    feedback: input.feedback,
  });
  const actionReceipts = input.result.toolCalls.map((call) => {
    const rejected = call.id === input.rejectedCall.id || (input.reason === "tool_surface_rejected" && call.name === input.rejectedCall.name);
    const identity = input.actionIdentity && call.id === input.rejectedCall.id ? input.actionIdentity
      : input.reason === "tool_surface_rejected" ? runtimeV2UnavailableToolSemanticIdentity(call) : runtimeV2ProviderToolCallIdentity(call);
    const safeCall = { ...call, id: input.ports.nextId("provider-settled-tool-call"), arguments: FILE_EDIT_TOOL_NAMES.has(call.name)
      ? { runtime_v2_rejected_action: identity, effect: "none" } : call.arguments };
    const feedback = rejected ? input.feedback : "ACTION_NOT_EXECUTED: provider_batch_predecessor_failed. No effect ran; propose this action again after correcting the rejected batch.";
    return { call: safeCall, actionIdentity: identity, status: rejected ? "rejected" as const : "not_executed" as const,
      reasonCode: rejected ? input.reason : "provider_batch_predecessor_failed", feedback,
      priorFeedbackObserved: rejected && input.ports.live.latestProviderRequestRejectedIdentities?.has(identity) === true };
  });
  const rejectedResult = withProviderToolCallIds({
    ...input.result,
    visibleText: "",
    toolCalls: [],
    actionReceipts,
    diagnostics: [
      ...input.result.diagnostics,
      {
        code: "repeated_action_rejected",
        message:
          `${input.reason}:${input.rejectedCall.name}:${actionIdentity}`,
        retryable: true,
      },
    ],
  }, input.result.toolCalls, actionReceipts.map(receipt => receipt.call));
  if (!providerAssistantHistory(rejectedResult)) {
    appendRuntimeV2RejectedToolCallBatchHistory(input.ports.live, actionReceipts);
  }
  rememberRuntimeV2ProviderResult(input.ports, rejectedResult, input.command);
  input.ports.logStoreEvent("runtime_v2_provider_action_rejected", {
    turnId: input.command.run.turnId,
    runId: input.command.run.runId,
    toolName: input.rejectedCall.name,
    reason: input.reason,
    actionIdentity,
    ...input.logData,
  });
  return rejectedResult;
}

/**
 * Once a tool is absent from the advertised surface, transport parameters no
 * longer make repeated requests materially different. In particular, changing
 * only read_file.start_line is still the same attempt to escape a closed
 * observation branch. Keep the resource identity when one exists so unrelated
 * files do not collapse into one diagnostic, but discard paging/query churn.
 */
export function runtimeV2UnavailableToolSemanticIdentity(
  call: RuntimeV2NormalizedProviderResult["toolCalls"][number],
): string {
  const rawResource = [
    call.arguments.path,
    call.arguments.file_path,
    call.arguments.target,
    call.arguments.directory,
    call.arguments.root,
  ].find((value) => typeof value === "string" && value.trim());
  const resource = normalizeWorkspacePathIdentity(
    typeof rawResource === "string" ? rawResource : "",
  );
  return runtimeV2ProviderToolCallIdentity({
    name: call.name,
    arguments: resource ? { resource } : {},
  });
}

/**
 * An unavailable tool name is a closed semantic action, not a transport
 * failure. Return it through the canonical provider-result ledger and retain
 * one assistant/tool rejection pair so a local model sees that its exact
 * action was attempted and will not be executed. Throwing here used to leave
 * only a coalesced system sentence, allowing deterministic native-tool replay.
 */
export function rejectRuntimeV2UnexpectedProviderTool(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly tools: readonly ToolDefinition[];
  readonly result: RuntimeV2NormalizedProviderResult;
}): RuntimeV2NormalizedProviderResult | null {
  const unexpected = unexpectedRuntimeV2ProviderToolNames(
    input.tools,
    input.result.toolCalls,
  );
  if (unexpected.length === 0) return null;
  const rejectedCall = input.result.toolCalls.find((call) =>
    unexpected.includes(call.name)
  );
  if (!rejectedCall) return null;
  const allowedToolNames = input.tools.map((tool) => tool.function.name);
  const exactActionIdentity = runtimeV2ProviderToolCallIdentity(rejectedCall);
  const actionIdentity = runtimeV2UnavailableToolSemanticIdentity(
    rejectedCall,
  );
  const feedback = [
    `TOOL_SURFACE_REJECTED: ${unexpected.join(", ")} is not available in this decision.`,
    `Allowed tools: ${allowedToolNames.join(", ")}.`,
    "No action in this batch ran. Use an advertised tool with corrected arguments, or explain the exact missing prerequisite. Do not invent a tool or a filesystem location for a managed resource.",
  ].join("\n");
  return rejectedProviderResult({
    ...input,
    rejectedCall,
    feedbackCode: "tool_surface_rejected",
    feedback,
    reason: "tool_surface_rejected",
    actionIdentity,
    logData: {
      allowedToolNames,
      exactActionIdentity,
      semanticActionIdentity: actionIdentity,
    },
  });
}

/** An earlier rejected effect cannot silently disappear and release its dependent tail. */
export function rejectRuntimeV2FailedPredecessor(input: {
  ports: RuntimeV2ExecutionPortsInput;
  command: RuntimeV2Command;
  result: RuntimeV2NormalizedProviderResult;
  rejectedIdentities: ReadonlySet<string>;
  accepted: RuntimeV2NormalizedProviderResult["toolCalls"];
}): RuntimeV2NormalizedProviderResult | null {
  const calls = input.result.toolCalls;
  const edits = runtimeV2SequentialBatchKind(calls) === "sequential_write_batch";
  const effect = (call: typeof calls[number]) => edits ? FILE_EDIT_TOOL_NAMES.has(call.name) : call.name === "run_command";
  const index = calls.findIndex(call => effect(call) && input.rejectedIdentities.has(runtimeV2ProviderToolCallIdentity(call)));
  if (index < 0 || !calls.slice(index + 1).some(effect) ||
      calls.slice(0, index).some(call => input.accepted.includes(call))) return null;
  return rejectedProviderResult({ ...input, rejectedCall: input.result.toolCalls[index]!, reason: "already_rejected",
    feedbackCode: "provider_batch_predecessor_failed",
    feedback: "ACTION_NOT_EXECUTED: an earlier action was blocked or failed. No action in this batch ran. Check the prerequisite or propose independent work separately." });
}

export function rejectRuntimeV2MixedQuestionBatch(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly result: RuntimeV2NormalizedProviderResult;
}): RuntimeV2NormalizedProviderResult | null {
  if (input.result.toolCalls.length < 2) return null;
  const question = input.result.toolCalls.find(call => call.name === ASK_USER_QUESTIONS);
  return question ? rejectedProviderResult({ ...input, rejectedCall: question, reason: "question_requires_isolated_call",
    feedbackCode: "question_requires_isolated_call",
    actionIdentity: runtimeV2ProviderToolCallIdentity({ name: "mixed_question_batch", arguments: question.arguments }),
    feedback: "ACTION_NOT_EXECUTED: ask_user_questions must be the only call in the response. Send the questions alone and wait for the user's answer before proposing dependent actions." }) : null;
}

/** OpenAI-compatible servers may return native tool arguments that violate
 * the exact schema they acknowledged. Reject those calls before scheduling;
 * path/command enums are a Runtime boundary, not a best-effort hint. */
export function rejectRuntimeV2InvalidProviderToolArguments(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly tools: readonly ToolDefinition[];
  readonly result: RuntimeV2NormalizedProviderResult;
}): RuntimeV2NormalizedProviderResult | null {
  const violation = runtimeV2ProviderToolArgumentViolation(
    input.result.toolCalls,
    input.tools,
  );
  if (!violation) return null;
  const feedback = [
    `TOOL_ARGUMENTS_REJECTED: ${violation.call.name} did not satisfy the exact advertised argument schema; no tool ran.`,
    violation.reason,
    formatRuntimeV2ToolSchemaHint(violation.call.name, input.tools, violation.fieldPath),
    "Use only the currently advertised enum values and required fields. Submit one corrected structured action; do not narrate or repeat the rejected arguments.",
  ].filter(Boolean).join("\n");
  return rejectedProviderResult({
    ...input,
    rejectedCall: violation.call,
    feedbackCode: "tool_arguments_rejected",
    feedback,
    reason: "tool_arguments_rejected",
    logData: {
      schemaViolation: violation.reason,
    },
  });
}

/** A missing mutation source opens one target-locked recovery read. Native
 * tool schemas guide compliant models; this semantic boundary prevents a
 * provider from swapping in an unrelated unread file to escape the window. */
export function rejectRuntimeV2InvalidCorrectiveSourceRead(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly result: RuntimeV2NormalizedProviderResult;
  readonly effects: RuntimeV2ProviderEffectFacts;
}): RuntimeV2NormalizedProviderResult | null {
  if (input.ports.live.latestProviderActionWindow !== "corrective_source") {
    return null;
  }
  const allowedTargets = [...new Set(
    (latestRuntimeV2CorrectiveMutationFailure(input.effects)?.targets || [])
      .map((target) => String(target || "").trim())
      .filter(Boolean),
  )];
  const correction = deriveRuntimeV2ValidationCorrectionWindow(
    typeof input.ports.get === "function"
      ? aggregateForCurrentTurn(input.ports)
      : null,
  );
  const focusedHints = correction.diagnosticSourceHints.filter((hint) =>
    allowedTargets.some((target) =>
      workspacePathsReferToSameFile(hint.target, target)
    )
  );
  let rejection: {
    readonly call: RuntimeV2NormalizedProviderResult["toolCalls"][number];
    readonly reason: "target" | "range";
  } | null = null;
  for (const call of input.result.toolCalls) {
    if (call.name !== "read_file") {
      rejection = { call, reason: "target" };
      break;
    }
    const requested = String(call.arguments.path || "").trim();
    if (
      !requested ||
      !allowedTargets.some((target) =>
        workspacePathsReferToSameFile(requested, target)
      )
    ) {
      rejection = { call, reason: "target" };
      break;
    }
    const targetHints = focusedHints.filter((hint) =>
      workspacePathsReferToSameFile(hint.target, requested)
    );
    if (targetHints.length === 0) continue;
    const startLine = Math.floor(Number(call.arguments.start_line));
    const endLine = Math.floor(Number(call.arguments.end_line));
    const focused =
      Number.isFinite(startLine) &&
      Number.isFinite(endLine) &&
      startLine > 0 &&
      endLine >= startLine &&
      endLine - startLine + 1 <= 160 &&
      targetHints.some((hint) =>
        hint.line >= startLine && hint.line <= endLine
      );
    if (!focused) {
      rejection = { call, reason: "range" };
      break;
    }
  }
  if (!rejection) return null;
  const focusedRanges = focusedHints.map((hint) =>
    `${hint.target}:${hint.startLine}-${hint.endLine}`
  );
  const feedback = rejection.reason === "range"
    ? [
        "CORRECTIVE_SOURCE_RANGE_REJECTED: the failed acceptance receipt already named the causal source line; this broad or unrelated window did not run.",
        `Submit one exact focused read with both start_line and end_line: ${focusedRanges.join(", ")}.`,
        "Do not restart at line 1, page the file, or request the whole target. One successful batch closes reading and reopens a materially different mutation.",
      ].join("\n")
    : [
        "CORRECTIVE_SOURCE_REJECTED: this source is not the latest rejected mutation target; no read ran.",
        `Allowed exact target${allowedTargets.length === 1 ? "" : "s"}: ${allowedTargets.join(", ") || "none"}.`,
        focusedRanges.length > 0
          ? `Read the acceptance-diagnostic range now: ${focusedRanges.join(", ")}.`
          : "Read one smallest focused range on that target now.",
        "After one successful batch Runtime closes reading and reopens the corrective mutation tools.",
      ].join("\n");
  return rejectedProviderResult({
    ...input,
    rejectedCall: rejection.call,
    feedbackCode: rejection.reason === "range"
      ? "corrective_source_range_rejected"
      : "corrective_source_rejected",
    feedback,
    reason: rejection.reason === "range"
      ? "corrective_source_range_mismatch"
      : "corrective_source_target_mismatch",
    logData: { allowedTargets, focusedRanges },
  });
}
