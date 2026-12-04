import type { TaskBlock } from "./taskTypes";
import { classifyKnownBuiltInTool } from "./toolCapabilities";
import { buildCanonicalCompletedTurnMessages } from "./turnContext";
import {
  isEphemeralPlanArtifactPath,
  type DurableTurnContext,
  type DurableTurnExecutionSummary,
} from "./workflowModels";
import { classifyCommandResultOutcome } from "./planEvidence";
import { isNoOpToolFeedback } from "./toolFeedbackEnvelope";

const VALIDATION_TARGET_RE = /(?:\btest\b|pytest|vitest|jest|playwright|\bbuild\b|\blint\b|typecheck|\btsc\b|cargo\s+check|go\s+test)/i;

/**
 * Every closed logical turn sheds transient recovery/control messages before
 * the next turn is assembled. Error is retained only for persisted legacy
 * sessions; new runtime errors close as completed with resultKind=error.
 */
export function shouldCanonicalizeTerminalTurnContext(status: string): boolean {
  return status === "completed" || status === "aborted" || status === "error";
}

function compact(value: unknown, maxChars = 260): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 3))}...`;
}

function unique(values: string[], maxItems = 24): string[] {
  return [...new Set(values.map((value) => compact(value)).filter(Boolean))].slice(0, maxItems);
}

function extractReportedChangedPaths(resultText: string): string[] {
  const source = String(resultText || "").trim();
  if (!source.startsWith("{")) return [];
  try {
    const payload = JSON.parse(source) as Record<string, unknown>;
    const values = Array.isArray(payload.changedFiles)
      ? payload.changedFiles
      : Array.isArray(payload.changedPaths)
        ? payload.changedPaths
        : [];
    return values
      .map((value) => compact(value))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function buildDurableTurnContext(input: {
  turnId: string;
  turnBlocks: TaskBlock[];
  fallbackAssistantText?: string;
  inspectedFiles?: string[];
  artifactPaths?: string[];
  unfinished?: string[];
  advisories?: string[];
  now?: number;
}): DurableTurnContext | null {
  const canonicalMessages = buildCanonicalCompletedTurnMessages({
    turnBlocks: input.turnBlocks,
    fallbackAssistantText: input.fallbackAssistantText,
  });
  const visibleUserMessages = canonicalMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content);
  const finalAssistantAnswer = [...canonicalMessages]
    .reverse()
    .find((message) => message.role === "assistant")?.content || "";
  if (visibleUserMessages.length === 0 || !finalAssistantAnswer) return null;

  const execution = collectDurableTurnExecutionSummary({
    turnBlocks: input.turnBlocks,
    inspectedFiles: input.inspectedFiles,
    artifactPaths: input.artifactPaths,
    unfinished: input.unfinished,
    advisories: input.advisories,
  });

  return {
    schemaVersion: 1,
    turnId: input.turnId,
    visibleUserMessages,
    finalAssistantAnswer,
    execution,
    committedAt: input.now ?? Date.now(),
  };
}

/**
 * Derive user-safe execution evidence without requiring a model-authored final
 * answer. The terminal presentation layer uses this when a completed run ends
 * on a tool-only or blank model turn.
 */
export function collectDurableTurnExecutionSummary(input: {
  turnBlocks: TaskBlock[];
  inspectedFiles?: string[];
  artifactPaths?: string[];
  unfinished?: string[];
  advisories?: string[];
}): DurableTurnExecutionSummary {
  const decisions: string[] = [];
  const modifiedFiles: string[] = [];
  const rawInspectedFiles: string[] = [...(input.inspectedFiles || [])];
  const validations: string[] = [];
  const persistentFailures: string[] = [];
  const unresolvedToolFailures = new Map<string, string>();

  for (const block of input.turnBlocks) {
    if (block.type === "agent" && block.selectedOption) {
      decisions.push(block.selectedOption);
      continue;
    }
    if (block.type === "system" && /^\s*❌/.test(block.content || "")) {
      persistentFailures.push(block.content);
      continue;
    }
    if (block.type !== "tool") continue;
    const risk = classifyKnownBuiltInTool(block.toolName);
    const target = compact(block.diff?.path || block.target || block.toolName);
    const resultText = String(
      (block as typeof block & { output?: string }).output ||
      block.message ||
      block.evidence ||
      "",
    );
    const commandOutcome = block.toolStatus === "executed"
      ? classifyCommandResultOutcome(block.toolName, resultText)
      : null;
    const commandFailed = commandOutcome === "failed";
    const noOp = isNoOpToolFeedback(resultText);
    const failureKey = [
      String(block.executionName || block.toolName || "").trim().toLowerCase(),
      String(block.target || "").trim().replace(/\s+/g, " ").toLowerCase(),
    ].join("::");
    if (
      block.toolStatus === "executed" &&
      !noOp &&
      block.toolName === "read_file" &&
      target &&
      target !== "." &&
      target !== "read_file" &&
      !isEphemeralPlanArtifactPath(target)
    ) {
      rawInspectedFiles.push(target);
    }
    if (
      block.toolStatus === "executed" &&
      !noOp &&
      (risk === "workspace_write" || risk === "destructive")
    ) {
      const reportedChangedPaths = extractReportedChangedPaths(resultText);
      const mutationTargets = reportedChangedPaths.length > 0
        ? reportedChangedPaths
        : [target];
      modifiedFiles.push(...mutationTargets.filter((path) =>
        !isEphemeralPlanArtifactPath(path)
      ));
    }
    if (
      block.toolStatus === "executed" &&
      (
        risk === "browser_control" ||
        risk === "desktop_control" ||
        (risk === "shell" && commandOutcome === "succeeded" && VALIDATION_TARGET_RE.test(block.target || ""))
      )
    ) {
      validations.push(`${block.toolName}: ${target}`);
    }
    if (block.toolStatus === "failed" || commandFailed) {
      unresolvedToolFailures.set(failureKey, `${block.toolName}: ${target}`);
    } else if (block.toolStatus === "executed" && !noOp) {
      // The durable terminal summary represents unresolved outcomes, while
      // the process timeline still retains every failed attempt. A later
      // successful retry of the same runtime capability and target therefore
      // reconciles the earlier failure instead of poisoning future Turn
      // context after the acceptance boundary has passed.
      unresolvedToolFailures.delete(failureKey);
    }
  }

  const dedupedModifiedFiles = unique(modifiedFiles);
  const modifiedSet = new Set(dedupedModifiedFiles);
  const inspectedFiles = unique(
    rawInspectedFiles.filter((path) =>
      path &&
      path !== "." &&
      !isEphemeralPlanArtifactPath(path) &&
      !path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().startsWith(".main/plans/") &&
      !modifiedSet.has(path)
    ),
    48,
  );

  return {
    decisions: unique(decisions),
    modifiedFiles: dedupedModifiedFiles,
    ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
    validations: unique(validations),
    failures: unique([
      ...persistentFailures,
      ...unresolvedToolFailures.values(),
    ]),
    unfinished: unique(input.unfinished || []),
    advisories: unique(input.advisories || []),
    artifacts: unique(input.artifactPaths || []),
  };
}

export function serializeDurableTurnContextForModel(
  context: DurableTurnContext | null | undefined,
): string {
  if (!context) return "";
  const execution = context.execution;
  const hasStructuredExecution = Object.values(execution).some(
    (values) => Array.isArray(values) && values.length > 0,
  );
  if (!hasStructuredExecution) return "";
  return [
    "[durable_turn_context]",
    "grounding: historical_clues_only_reverify_with_read_file_before_patching",
    `turnId: ${context.turnId}`,
    `decisions: ${JSON.stringify(execution.decisions)}`,
    `modifiedFiles: ${JSON.stringify(execution.modifiedFiles)}`,
    ...(execution.inspectedFiles?.length
      ? [`inspectedFiles: ${JSON.stringify(execution.inspectedFiles)}`]
      : []),
    `validations: ${JSON.stringify(execution.validations)}`,
    `failures: ${JSON.stringify(execution.failures)}`,
    `unfinished: ${JSON.stringify(execution.unfinished)}`,
    `advisories: ${JSON.stringify(execution.advisories || [])}`,
    `artifacts: ${JSON.stringify(execution.artifacts)}`,
    "[/durable_turn_context]",
  ].join("\n");
}
