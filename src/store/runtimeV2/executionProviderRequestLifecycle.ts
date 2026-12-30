import { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import {
  runtimeV2PublicProgressCommentary,
  type RuntimeV2Command,
  type RuntimeV2NormalizedProviderResult,
} from "../../lib/runtime-v2";
import type { OpenAiToolChoice } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2NextRequestReadBudgetContext } from "./executionBatchReadBudget";
import type { RuntimeV2ExecutionPortsInput, RuntimeV2LiveExecutionState } from "./executionTypes";
import { RuntimeV2InputRebuild } from "./executionInputRecovery";
import { withRuntimeV2VisualFallbacks } from "./executionValidationVisual";

export interface RuntimeV2ProviderRequestInput {
  preparedRead?: RuntimeV2NormalizedProviderResult | null;
  allowInputRebuild?: boolean;
  onInputRebuild?: () => void;
  live: RuntimeV2LiveExecutionState;
  ports: RuntimeV2ExecutionPortsInput;
  command: RuntimeV2Command;
  tools: ToolDefinition[];
  textEnvelope: boolean;
  toolChoice: OpenAiToolChoice | null;
  signal: AbortSignal;
  timeoutMs?: number;
  deferPresentationCleanup?: (cleanup: () => void) => void;
}

export type RuntimeV2ProviderRequestResult = RuntimeV2NormalizedProviderResult & {
  /** Consumed by the provider port after it admits the normalized tool call. */
  readonly reasoningActionScope?: string;
  readonly canConcludeWithProse?: boolean;
  readonly canReportPartial?: boolean;
  /** Process-local next-request budget snapshot used to size admitted tool batches. */
  readonly nextRequestReadBudget?: RuntimeV2NextRequestReadBudgetContext;
};

export async function runProviderRequestLifecycle(
  input: RuntimeV2ProviderRequestInput,
  perform: (
    input: RuntimeV2ProviderRequestInput,
    activity: ReturnType<typeof beginCapsuleModelActivity>,
    rebuild?: RuntimeV2InputRebuild,
  ) => Promise<RuntimeV2ProviderRequestResult>,
): Promise<RuntimeV2ProviderRequestResult> {
  const activity = beginCapsuleModelActivity(input.command.run, input.command.idempotencyKey, input.signal);
  let deferred = false;
  try {
    let result: RuntimeV2ProviderRequestResult;
    try {
      result = await withRuntimeV2VisualFallbacks(input.ports, input.command, input.signal,
        () => perform(input, activity));
    } catch (error) {
      input.signal.throwIfAborted();
      if (!(error instanceof RuntimeV2InputRebuild)) throw error;
      // This is the same decision, deadline and tool surface. No new Run,
      // tool call, extra summarizer or transport negotiation is involved.
      try {
        input.onInputRebuild?.();
        result = await perform(input, activity, error);
        input.live.parentDecisionBudget = error.budget;
      } catch (retryError) {
        input.live.latestProviderRequestSourceCoverage = [];
        input.live.latestProviderRequestSkillGuidanceWindows = [];
        input.signal.throwIfAborted();
        throw retryError;
      }
    }
    // Keep streamed text until the command commits its presentation decision.
    // Only admission can say why a reply was withheld.
    const awaitingAdmission = (input.command.payload.mode === "execute" || input.command.payload.mode === "validate") &&
      !result.canConcludeWithProse && !result.toolCalls.length && !result.diagnostics.length && result.visibleText?.trim();
    if (input.deferPresentationCleanup && !input.signal.aborted && !input.textEnvelope &&
        (awaitingAdmission || runtimeV2PublicProgressCommentary(result))) {
      input.deferPresentationCleanup(activity.finish);
      deferred = true;
    }
    return result;
  } finally {
    if (!deferred) activity.finish();
  }
}
