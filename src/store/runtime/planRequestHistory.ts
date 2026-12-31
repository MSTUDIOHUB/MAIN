import type { AgentMessage } from "../../lib/agentMessages";
import { createTerminalCredentialProjection, projectTerminalCredentialModelMessages } from "../../lib/terminalCredentialHistory";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { PlanLedger } from "./planLedger";
import { planTextEnvelopeTranscript } from "./planModelProtocol";
import { projectPlanSkillGuidance } from "./planSkillGuidance";
import {
  boundReadOnlyHistory, createReadOnlyHistoryCompactionState, referenceDuplicatePlanSourceReceipts,
  type ReadOnlyHistoryCompactionState,
} from "./readOnlyHistory";
import type { RuntimeV2SubmissionContext } from "./submissionContext";

const compactionByLedger = new WeakMap<PlanLedger, ReadOnlyHistoryCompactionState>();

/** Project credentials before attaching the catalog and measuring history.
 * Negotiated retries share their ledger's retained source groups. */
export function buildPlanRequestHistory(input: {
  ledger: PlanLedger;
  context: RuntimeV2SubmissionContext;
  compactRecovery?: boolean;
  maxOutputTokens?: number;
  messages: AgentMessage[];
  offeredTools: readonly ToolDefinition[];
  envelopeTools?: readonly ToolDefinition[];
  toolRequired: boolean;
}) {
  const { ledger, context, messages, envelopeTools } = input;
  const budget = context.runtimeContextBudget;
  const project = createTerminalCredentialProjection({ events: ledger.snapshot()?.events, agentMessages: messages });
  const safe = projectTerminalCredentialModelMessages(messages, project);
  const unbounded = envelopeTools
    ? planTextEnvelopeTranscript(safe, envelopeTools, context.phaseLanguage, input.toolRequired)
    : safe;
  let stickyState = compactionByLedger.get(ledger);
  if (!stickyState) {
    stickyState = createReadOnlyHistoryCompactionState();
    compactionByLedger.set(ledger, stickyState);
  }
  const requestMessages = budget
    ? boundReadOnlyHistory(unbounded, {
        contextLimit: budget.contextLimit,
        reservedOutputTokens: input.maxOutputTokens || budget.outputBudget,
        tools: input.offeredTools,
        preserveUserMessages: true,
        compactSkillGuidance: true,
        stickyState,
      })
    : projectPlanSkillGuidance(referenceDuplicatePlanSourceReceipts(unbounded));
  const disposition = input.compactRecovery ? "compacted_recovery" as const : budget ? stickyState.lastDisposition : undefined;
  return { requestMessages, disposition, messagesBeforeBudget: unbounded.length };
}
