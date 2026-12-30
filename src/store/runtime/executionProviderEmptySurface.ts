import {
  isRuntimeV2LifecycleDeadlineError,
  isRuntimeV2ProviderProtocolError,
  runtimeV2ProviderAttemptFailure,
  type RuntimeV2Command,
  type RuntimeV2NormalizedProviderResult,
} from "../../lib/runtime";
import {
  executeRuntimeV2ProviderWithDeadline,
} from "./executionProviderDeadline";
import {
  recordLiveRuntimeV2ProviderResult,
} from "./executionProviderHistory";
import {
  requestRuntimeV2ProviderOnce,
  runtimeV2ExecutionProviderOutputTokenLimit,
} from "./executionProviderRequest";
import {
  rejectRuntimeV2UnexpectedProviderTool,
} from "./executionProviderSurfaceRejection";
import type {
  RuntimeV2ExecutionPortsInput,
} from "./executionTypes";
import type { RuntimeV2PreparedChatAnswer } from "../../lib/submissionRuntimeContracts";
import { readPreparedChatAnswer } from "./preparedReadOnlyResponse";
import { checkVisualAnswer } from "./visualPreviewAdmission";
import {
  scopeRuntimeV2ProviderToolCallIds,
} from "./providerToolSurface";

/**
 * Execute may legitimately expose no tools while asking for a concise final
 * response. Keep that request path separate from transport negotiation, but
 * still quarantine any structured action the provider emits against the
 * authoritative empty surface before it can receive an executable call id.
 */
export async function requestRuntimeV2ProviderWithEmptySurface(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly requestDeadlineAt?: number;
  readonly signal: AbortSignal;
  readonly preparedChatAnswer?: RuntimeV2PreparedChatAnswer;
}): Promise<RuntimeV2NormalizedProviderResult> {
  let result: RuntimeV2NormalizedProviderResult;
  let reporting: boolean | "partial" | undefined;
  try {
    result = await executeRuntimeV2ProviderWithDeadline({
      ports: input.ports,
      command: input.command,
      requestDeadlineAt: input.requestDeadlineAt,
      transport: null,
      signal: input.signal,
      task: async (request) => {
        if (input.preparedChatAnswer) {
          const prepared = await readPreparedChatAnswer({
            prepared: input.preparedChatAnswer,
            ports: input.ports,
            command: input.command,
            signal: request.signal,
          });
          if (prepared) return prepared;
        }
        input.ports.logStoreEvent("runtime_v2_provider_request_opened", {
          turnId: input.command.run.turnId, runId: input.command.run.runId,
          commandKey: input.command.idempotencyKey,
          phase: input.command.phase, mode: input.command.payload.mode,
          transport: null, allowedToolNames: [], hasFallback: false,
          timeoutMs: request.timeoutMs ?? null,
          maxOutputTokens: runtimeV2ExecutionProviderOutputTokenLimit(input.command, false, input.ports.context.runtimeContextBudget),
        });
        // Keep process-local request state (including estimators) out of provider.responded.
        const { reasoningActionScope: _scope, nextRequestReadBudget: _budget, canConcludeWithProse: allowed,
          canReportPartial, ...response } = await requestRuntimeV2ProviderOnce({
          live: input.ports.live,
          ports: input.ports,
          command: input.command,
          tools: [],
          textEnvelope: false,
          toolChoice: null,
          signal: request.signal,
          timeoutMs: request.timeoutMs,
        });
        reporting = canReportPartial ? "partial" : allowed;
        return response;
      },
    });
  } catch (error) {
    input.signal.throwIfAborted();
    if (isRuntimeV2LifecycleDeadlineError(error)) throw error;
    if (isRuntimeV2ProviderProtocolError(error)) throw error;
    throw runtimeV2ProviderAttemptFailure(error);
  }
  input.signal.throwIfAborted();
  const surfaceRejection = rejectRuntimeV2UnexpectedProviderTool({
    ports: input.ports,
    command: input.command,
    tools: [],
    result,
  });
  if (surfaceRejection) return surfaceRejection;
  result = {
    ...result,
    toolCalls: scopeRuntimeV2ProviderToolCallIds(
      result.toolCalls,
      () => input.ports.nextId("provider-tool-call"),
    ),
  };
  result = await checkVisualAnswer(input.ports, input.command, result, input.signal);
  return recordLiveRuntimeV2ProviderResult(input.ports, input.command, result, [], null, reporting);
}
