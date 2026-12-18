import type { AttachedFile } from "../lib/attachments";
import type { KnowledgeReference } from "../lib/knowledgeReferences";
import { isRuntimeV2ReadOnlyToolName } from "../lib/runtime-v2/workspaceReadPolicy";
import type { TaskBlock } from "../lib/taskTypes";
import { normalizeSubagentDelegationPreference } from "../lib/turnIntake";
import { resolveTurnPresentationLifecycle } from "../lib/turnPresentation";
import { buildUserContextItems } from "../lib/userContextItems";
import type { ConversationTurn } from "../lib/workflowModels";
import type { WorkspaceInstructionLedgerEntry } from "../lib/workspaceInstruction";
import type { WorkspaceComposerIntentSnapshot } from "./workspaceComposerIntentAdmission";
import { normalizeInstructionPayload } from "./workspaceTurnQueue";

export type UserMessage = Extract<TaskBlock, { type: "user" }>;

export function isInterruptedMessage(turn: ConversationTurn, block: UserMessage): boolean {
  if (block.turnId !== turn.id || block.runtimeGuidance || turn.uiVisibility === "internal" ||
      turn.approvedPlanContinuation || turn.sourcePlanDraft ||
      (turn.workspaceInstructionSource && !["composer", "slash_command"].includes(turn.workspaceInstructionSource))) return false;
  const lifecycle = resolveTurnPresentationLifecycle(turn.status, false, turn.runtimeOutcome);
  return ["canceled", "error", "failed", "no_action", "resumable"].includes(lifecycle);
}

export function canArchiveCancellation(turn: ConversationTurn): boolean {
  return resolveTurnPresentationLifecycle(turn.status, false, turn.runtimeOutcome) === "canceled" &&
    !turn.durableContext?.execution?.modifiedFiles?.length;
}

/** Keep the old Run and its receipts intact for late events and recovery.
 * Only a changed instruction can replace a canceled, unmodified turn. */
export function archiveEditedCancellation(turns: ConversationTurn[], editedTurnId: unknown): ConversationTurn[] {
  if (!editedTurnId) return turns;
  return turns.map(turn => turn.id === editedTurnId && canArchiveCancellation(turn)
    ? { ...turn, uiVisibility: "internal" } : turn);
}

/** A new request may duplicate an earlier write, even when that tool reported failure. */
export function hasPriorEffects(turn: ConversationTurn, blocks: readonly TaskBlock[]): boolean {
  return !!turn.durableContext?.execution?.modifiedFiles?.length || blocks.some(block =>
    block.turnId === turn.id && block.type === "tool" && (block.workspaceEffect || block.diff ||
      (block.toolStatus !== "pending" && block.toolStatus !== "rejected" &&
       block.toolOutcome !== "not_executed" && block.toolOutcome !== "blocked" &&
       !isRuntimeV2ReadOnlyToolName(block.executionName || block.toolName))));
}

/** Historical context is data only. Require the original receipt, never match by prompt alone. */
function readComposerPayload(
  turn: ConversationTurn, block: UserMessage,
  ledger: readonly WorkspaceInstructionLedgerEntry[], sessionKey: string, sessionEpoch: string | null,
) {
  const entry = ledger.find(({ receipt, returnedToComposer }) =>
    !returnedToComposer && receipt.sessionKey === sessionKey && receipt.sessionEpoch === sessionEpoch &&
    receipt.turnId === turn.id && receipt.userBlockId === block.id && receipt.acceptedAt === turn.createdAt &&
    receipt.receiptId === turn.workspaceInstructionReceiptId && receipt.clientSubmissionId === turn.clientSubmissionId);
  if (!entry) return null;
  try {
    const data = JSON.parse(entry.payloadIdentity);
    if (data.source !== "composer" || data.remoteContext || data.text !== block.content) return null;
    return normalizeInstructionPayload({
      ...data, dispatchHints: data.dispatchHints ?? undefined,
      attachedFiles: data.attachedFiles.map((file: AttachedFile) => ({
        ...file, sourcePath: file.sourcePath ?? undefined, workspace: file.workspace ?? undefined,
      })),
    });
  } catch {
    return null;
  }
}

/** Restore only visible references. Never forward approval, continuation, or execution hints. */
export function prepareInterruptedMessage(
  turn: ConversationTurn, block: UserMessage,
  ledger: readonly WorkspaceInstructionLedgerEntry[], sessionKey: string, sessionEpoch: string | null,
) {
  const payload = readComposerPayload(turn, block, ledger, sessionKey, sessionEpoch);
  const hints = payload?.dispatchHints;
  const intent = hints?.explicitIntent;
  const workspaceComposerIntentSnapshot: WorkspaceComposerIntentSnapshot = {
    fromHistory: true, mainModeKey: "main_mode",
    lockedComposerIntent: intent === "analyze" || intent === "report" || intent === "summarize" ||
      (intent === "plan" && hints?.planInterviewMode !== "grill") ? intent : null,
    ...(hints?.planPurpose === "rules" ? { lockedComposerRules: true } : {}),
    ...(hints?.planInterviewMode === "grill" || hints?.planInterviewMode === "grill_then_plan" ? { lockedComposerGrill: true } : {}),
    subagentPreference: normalizeSubagentDelegationPreference(hints?.subagentPreference),
  };
  const originals = buildUserContextItems({
    images: [...(payload?.images || [])], attachedFiles: [...(payload?.attachedFiles || [])],
    knowledgeReferences: payload?.knowledgeReferences, contextMentions: [...(payload?.contextMentions || [])],
  });
  const images: string[] = [];
  const contextMentions: string[] = [];
  const attachedFiles: AttachedFile[] = [];
  const knowledgeReferences: KnowledgeReference[] = [];
  const missing: string[] = [];
  const labels: string[] = [];
  let imageIndex = 0;
  for (const item of block.contextItems || []) {
    const original = originals.find(candidate => candidate.id === item.id && candidate.kind === item.kind && candidate.path === item.path);
    const file = original?.attachment ?? item.attachment;
    const reference = original?.knowledgeReference ?? item.knowledgeReference;
    const image = item.kind === "image" ? block.images?.[imageIndex++] ?? item.previewDataUrl ?? original?.previewDataUrl : null;
    if (item.kind === "image" && image?.startsWith("data:image/")) images.push(image);
    else if (item.kind === "attachment" && file) attachedFiles.push({ ...file });
    else if (item.kind === "mention" && item.path) contextMentions.push(item.path);
    else if (item.kind === "knowledge" && reference) knowledgeReferences.push({ ...reference });
    else { missing.push(item.label); continue; }
    labels.push(item.label);
  }
  for (const image of block.images?.slice(imageIndex) || []) {
    if (image.startsWith("data:image/")) images.push(image);
  }
  return {
    images, missing, labels, workspaceComposerIntentSnapshot,
    workspaceSubmissionPayloadSnapshot: { contextMentions, attachedFiles, knowledgeReferences },
  };
}
