import type { AgentMessage } from "../../lib/agentMessages";
import { computeContextBudgets } from "../../lib/contextTrim";
import { resolveReactiveContextLimit } from "../../lib/contextWindow";
import { readWindowCharsForInputBudget, type RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import { RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import type { StreamSettings } from "../../lib/streaming";
import { runtimeV2CurrentObjectiveIndex } from "./executionProviderFeedback";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";

/** Process-only transition between two assemblies of one model decision.
 * The first lane must be released before sizing or acquiring the second. */
export class RuntimeV2InputRebuild extends Error {
  readonly budget: RuntimeContextBudget;
  readonly requiredFailure?: string;
  readonly outputTokens: number;
  readonly previousTokens: number;
  readonly previousChars: number;
  readonly matches: (settings: StreamSettings) => boolean;

  constructor(input: {
    rejection: string; budget?: RuntimeContextBudget | null; tokens: number; chars: number;
    outputTokens: number; settings: StreamSettings; messages: AgentMessage[]; effects: RuntimeV2ProviderEffectFacts;
  }) {
    super("The provider rejected the request input.");
    const { budget, tokens, settings, effects } = input;
    const { contextLimit: reportedOrEstimate, reportedContextLimit } = resolveReactiveContextLimit(tokens, input.rejection);
    // When no prior runtime budget existed (for example an unprobed cloud
    // endpoint), scale the retry output reservation to the reported window so
    // an unprobed 32k ceiling does not swallow a smaller provider context.
    const outputTokens =
      !budget && reportedContextLimit !== null
        ? Math.min(input.outputTokens, computeContextBudgets(reportedContextLimit).outputBudget)
        : input.outputTokens;
    // The fallback estimate is a fraction of the rejected INPUT. A reported
    // context window, in contrast, must also accommodate the entire answer.
    const inputBudget = Math.min(
      Math.floor(tokens * 0.90), budget?.inputBudget ?? Infinity,
      (budget?.contextLimit ?? Infinity) - outputTokens,
      reportedContextLimit === null ? reportedOrEstimate : reportedContextLimit - outputTokens,
    );
    if (!(inputBudget > 0)) throw new RuntimeContextBudgetExceededError(
      "RUNTIME_CONTEXT_BUDGET_EXCEEDED: provider input window cannot accommodate the reserved output",
    );
    this.budget = {
      source: budget?.source ?? "configured",
      capabilityContextLimit: budget?.capabilityContextLimit,
      availableMemoryBytes: budget?.availableMemoryBytes ?? null,
      totalMemoryBytes: budget?.totalMemoryBytes ?? null,
      memoryPressureLevel: budget?.memoryPressureLevel ?? null,
      preserveAssistantReasoning: budget?.preserveAssistantReasoning ?? null,
      providerContextLimit: reportedContextLimit ?? budget?.providerContextLimit ?? null,
      providerOutputLimit: budget?.providerOutputLimit ?? null,
      contextLimit: inputBudget + outputTokens, inputBudget, outputBudget: outputTokens,
      readWindowChars: Math.min(budget?.readWindowChars ?? Infinity, readWindowCharsForInputBudget(inputBudget)),
    };
    this.previousTokens = tokens;
    this.previousChars = input.chars;
    this.outputTokens = outputTokens;
    this.matches = next => next.baseUrl === settings.baseUrl && next.model === settings.model &&
      next.apiProtocol === settings.apiProtocol && next.apiFormat === settings.apiFormat;
    const results = input.messages.filter(message => message.role === "tool").reverse();
    this.requiredFailure = results.find(message => effects.failedValidationToolCallIds?.has(message.tool_call_id!))?.tool_call_id
      ?? results.find(message => effects.failedToolCallIds?.has(message.tool_call_id!))?.tool_call_id;
  }

  verify(original: AgentMessage[], retained: AgentMessage[], settings: StreamSettings, tokens: number, chars: number) {
    const objective = original[runtimeV2CurrentObjectiveIndex(original)];
    const latestGuidance = [...original].reverse().find(message => message.runtimeGuidanceId);
    const hasMessage = (item?: AgentMessage) => !item || retained.some(message =>
      message.role === item.role && message.runtimeTurnId === item.runtimeTurnId &&
      message.runtimeGuidanceId === item.runtimeGuidanceId && JSON.stringify(message.content) === JSON.stringify(item.content));
    if (tokens > this.budget.inputBudget || chars >= this.previousChars || !this.matches(settings) ||
        !hasMessage(objective) || !hasMessage(latestGuidance) || (this.requiredFailure && !retained.some(
          message => message.role === "tool" && message.tool_call_id === this.requiredFailure))) {
      throw new RuntimeContextBudgetExceededError(
        "RUNTIME_CONTEXT_BUDGET_EXCEEDED: cannot shrink the provider request while retaining the current objective and failure",
      );
    }
  }
}
