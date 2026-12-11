import type { AgentMessage } from "../../lib/agentMessages";
import { RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import { ASK_USER_QUESTIONS } from "../../lib/userQuestions";
import { boundRuntimeV2ProviderConversation } from "./executionProviderDecisionView";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { pruneAlternativeRecoveryStaleExamplesAndFeedback } from "./executionProviderFeedback";
import { materializedRuntimeV2SourceCoverage } from "./executionProviderSourceCoverage";
import type { RuntimeV2MaterializedSourceCoverage } from "./executionTypes";

export function runtimeV2ExecutionQuestionInstruction(toolNames: ReadonlySet<string>): string {
  return toolNames.has(ASK_USER_QUESTIONS)
    ? "Use ask_user_questions alone at a check-in explicitly requested by the user, or before an action that depends on a consequential decision only they can make. Continue from confirmed answers within the existing scope."
    : "";
}

interface ExecuteRequestContext {
  readonly workspace: string;
  readonly contextLimit?: number;
  readonly inputBudget: number | null;
  readonly maxOutputTokens: number;
  readonly toolSchemaTokens: number;
  readonly providerEffectFacts: RuntimeV2ProviderEffectFacts;
  readonly preferWorkset: boolean;
  readonly pruneStaleExamplesForAlternativeRecovery: boolean;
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
    const instructions = (coverage: RuntimeV2MaterializedSourceCoverage[]) =>
      [input.decisionInstructionFor(coverage), ...input.protocolInstructions];

    // Reserve both authority shapes. Without a retained source receipt the
    // next-action guidance can be longer. Measure in its non-leading position.
    const prefix: AgentMessage[] = [{ role: "user", content: "" }];
    const prefixTokens = measureMessages(prefix);
    const fixedTokens = Math.max(...[materialized(conversation), []].map((coverage) =>
      measureMessages([...prefix, ...instructions(coverage), ...input.visualMessages]) - prefixTokens,
    ));
    const standard = contextLimit !== undefined && inputBudget !== null
      ? boundRuntimeV2ProviderConversation(conversation, {
          contextLimit,
          reservedOutputTokens: input.maxOutputTokens,
          inputBudget: inputBudget - input.toolSchemaTokens - fixedTokens,
          preferWorkset: input.preferWorkset,
          pruneStaleExamplesForAlternativeRecovery: input.pruneStaleExamplesForAlternativeRecovery,
          measureMessages,
        }, providerEffectFacts)
      : input.pruneStaleExamplesForAlternativeRecovery
        ? pruneAlternativeRecoveryStaleExamplesAndFeedback(conversation)
        : conversation;
    const preparedMessages = [
      ...input.projectHistory([...standard, ...instructions(materialized(standard))]),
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
