import type { AgentMessage } from "../../lib/agentMessages";
import { RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import {
  boundRuntimeV2ProviderConversation,
  type ExecuteHistoryCompactionState,
} from "./executionProviderDecisionView";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { pruneAlternativeRecoveryStaleExamplesAndFeedback } from "./executionProviderFeedback";
import { materializedRuntimeV2SourceCoverage } from "./executionProviderSourceCoverage";
import type { RuntimeV2MaterializedSourceCoverage } from "./executionTypes";

interface ExecuteRequestContext {
  readonly workspace: string;
  readonly contextLimit?: number;
  readonly inputBudget: number | null;
  readonly maxOutputTokens: number;
  readonly toolSchemaTokens: number;
  readonly providerEffectFacts: RuntimeV2ProviderEffectFacts;
  readonly preferWorkset: boolean;
  readonly pruneStaleExamplesForAlternativeRecovery: boolean;
  readonly stickyState?: ExecuteHistoryCompactionState;
  readonly pendingTargetPaths?: readonly string[];
  readonly decisionInstructionFor: (coverage: RuntimeV2MaterializedSourceCoverage[]) => AgentMessage;
  readonly protocolInstructions: AgentMessage[];
  readonly visualMessages: AgentMessage[];
  readonly projectHistory: (messages: AgentMessage[]) => AgentMessage[];
  readonly measureMessages: (messages: AgentMessage[]) => number;
  readonly projectMessages?: (messages: AgentMessage[]) => AgentMessage[];
  readonly clearCoverage: () => void;
}

/** Each Execute attempt, including recovery, is measured before it can grant an exact source lease. */
export function createRuntimeV2ExecuteRequestAssembler(input: ExecuteRequestContext) {
  const { inputBudget, contextLimit, measureMessages, providerEffectFacts } = input;
  return (conversation: AgentMessage[]) => {
    input.clearCoverage();
    const materialized = (messages: AgentMessage[]) =>
      materializedRuntimeV2SourceCoverage(messages, input.workspace, providerEffectFacts);
    // The editable ranges belong to the retained receipts. Reserving the
    // entire history's list up front can exhaust a budget that fits the work.
    const withInstructions = (messages: AgentMessage[]) =>
      [...messages, input.decisionInstructionFor(materialized(messages)), ...input.protocolInstructions];
    const standard = contextLimit !== undefined && inputBudget !== null
      ? boundRuntimeV2ProviderConversation(conversation, {
          contextLimit,
          reservedOutputTokens: input.maxOutputTokens,
          inputBudget: inputBudget - input.toolSchemaTokens,
          preferWorkset: input.preferWorkset,
          pruneStaleExamplesForAlternativeRecovery: input.pruneStaleExamplesForAlternativeRecovery,
          stickyState: input.stickyState,
          pendingTargetPaths: input.pendingTargetPaths,
          workspace: input.workspace,
          measureMessages: messages => measureMessages([...withInstructions(messages), ...input.visualMessages]),
        }, providerEffectFacts)
      : input.pruneStaleExamplesForAlternativeRecovery
        ? pruneAlternativeRecoveryStaleExamplesAndFeedback(conversation)
        : conversation;
    const preparedMessages = [
      ...input.projectHistory(withInstructions(standard)),
      ...input.visualMessages,
    ];
    const tokens = measureMessages(preparedMessages) + input.toolSchemaTokens;
    if (inputBudget !== null && tokens > inputBudget) {
      throw new RuntimeContextBudgetExceededError(
        "RUNTIME_CONTEXT_BUDGET_EXCEEDED: complete provider request exceeds the Run input budget",
      );
    }
    const messages = input.projectMessages?.(preparedMessages) || preparedMessages;
    return { standard, preparedMessages, messages, coverage: materialized(messages), tokens };
  };
}
