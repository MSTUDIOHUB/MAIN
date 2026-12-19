import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { archiveEditedCancellation, isInterruptedMessage, hasPriorEffects, prepareInterruptedMessage } = load("src/store/interruptedMessage.ts");
const { buildUserContextItems, sanitizeUserContextItemsForPersist } = load("src/lib/userContextItems.ts");
const { buildWorkspaceInstructionPayloadIdentity } = load("src/store/workspaceInstructionAdmission.ts");
const { acceptWorkspaceComposerInstruction } = load("src/store/workspaceComposerIntentAdmission.ts");
const turn = {
  id: "original", createdAt: 10, userPrompt: "Explain the references.", status: "done",
  workspaceInstructionReceiptId: "receipt", workspaceInstructionSource: "composer",
  clientSubmissionId: "submitted", runtimeOutcome: { status: "completed", resultKind: "canceled" },
};
const block = { type: "user", id: 21, turnId: turn.id, content: turn.userPrompt };

test("only interrupted user instructions offer resubmission, never approvals, active work or guidance", () => {
  for (const runtimeOutcome of [turn.runtimeOutcome, { status: "aborted" }, { status: "completed", resultKind: "error" },
    { status: "paused", pauseKind: "recoverable" }]) {
    assert.equal(isInterruptedMessage({ ...turn, runtimeOutcome }, block), true);
  }
  for (const status of ["paused", "error", "stopped_no_action", "stopped_no_output"]) {
    assert.equal(isInterruptedMessage({ ...turn, status, runtimeOutcome: null }, block), true);
  }
  for (const status of ["planning", "executing", "awaiting_approval", "awaiting_input", "done"]) {
    assert.equal(isInterruptedMessage({ ...turn, status, runtimeOutcome: null }, block), false);
  }
  for (const patch of [{ uiVisibility: "internal" }, { workspaceInstructionSource: "natural_language_approval" },
    { approvedPlanContinuation: {} }, { sourcePlanDraft: {} }, { workspaceInstructionSource: "im_adapter" },
    { runtimeOutcome: { status: "paused", pauseKind: "action_required" } },
    { status: "error", runtimeOutcome: { status: "completed", resultKind: "success" } }]) {
    assert.equal(isInterruptedMessage({ ...turn, ...patch }, block), false);
  }
  assert.equal(isInterruptedMessage(turn, { ...block, runtimeGuidance: { id: "guide" } }), false);
  assert.equal(isInterruptedMessage(turn, { ...block, turnId: "other" }), false);
});

test("an edited cancellation is archived by identity without replacing another turn or losing prior edits", () => {
  const sameText = { ...turn, id: "another" };
  const history = [turn, sameText];
  const after = archiveEditedCancellation(history, turn.id);
  assert.equal(after[0].uiVisibility, "internal");
  assert.equal(after[0].runtimeOutcome, turn.runtimeOutcome);
  assert.equal(after[1], sameText);
  assert.equal(turn.uiVisibility, undefined);
  assert.equal(archiveEditedCancellation(history, undefined), history);
  for (const source of [
    { ...turn, runtimeOutcome: { status: "completed", resultKind: "success" } },
    { ...turn, durableContext: { execution: { modifiedFiles: ["src/App.ts"] } } },
  ]) assert.equal(archiveEditedCancellation([source], turn.id)[0], source);
});

test("a legacy message cache cannot reintroduce an archived request into Plan or Analyze", () => {
  const { priorPlanConversationMessages } = load("src/store/runtimeV2/planConversationHistory.ts");
  const { providerHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
  const current = { id: "revised", userPrompt: "Read only the entry point." };
  const state = {
    config: { local: { contextLimit: 16384 } },
    conversationTurns: [...archiveEditedCancellation([turn], turn.id), current],
    agentMessages: [
      { role: "user", content: turn.userPrompt },
      { role: "assistant", runtimeTurnId: turn.id, content: "Canceled." },
      { role: "user", runtimeTurnId: current.id, content: current.userPrompt },
    ],
  };
  const analyze = () => providerHistory({ messages: [] }, {
    get: () => state,
    context: { turnId: current.id, runWorkspace: "/fixture", phaseLanguage: "en", runtimeRunIntent: "analyze", readOnlyStrategy: "analyze" },
  }).messages.filter(message => message.role !== "system").map(message => message.content);
  assert.deepEqual(analyze(), [current.userPrompt]);
  assert.deepEqual(priorPlanConversationMessages(state, current.id), []);
  state.conversationTurns.unshift({ id: "earlier", userPrompt: "Useful question", summary: "Useful answer" });
  assert.deepEqual(analyze(), ["Useful question", "Useful answer", current.userPrompt]);
  assert.deepEqual(priorPlanConversationMessages(state, current.id).map(m => m.content), ["Useful question", "Useful answer"]);
});

test("resend warns for possible writes and command effects, not rejected or read-only calls", () => {
  const tool = { turnId: turn.id, type: "tool", toolStatus: "executed", toolName: "write_file" };
  assert.equal(hasPriorEffects(turn, [tool]), true);
  assert.equal(hasPriorEffects(turn, [{ ...tool, toolName: "run_command", toolStatus: "failed" }]), true);
  assert.equal(hasPriorEffects(turn, [{ ...tool, workspaceEffect: "partial" }]), true);
  assert.equal(hasPriorEffects({ ...turn, durableContext: { execution: { modifiedFiles: ["changed.ts"] } } }, []), true);
  assert.equal(hasPriorEffects(turn, [{ ...tool, turnId: "another" }, { ...tool, toolStatus: "rejected" },
    { ...tool, toolName: "read_file" }, { ...tool, toolOutcome: "blocked" }]), false);
});

test("retry uses the exact message context and explicit mode without copying approval or old routing authority", async () => {
  const attachment = { id: "file", path: "logs/example.txt", displayName: "example.txt", kind: "text", readable: false };
  const reference = { kind: "source", kbId: "ref", sourceId: "guide", sourceRevision: "v1", label: "Guide" };
  const images = ["data:image/png;base64,source"];
  const input = { source: "composer", text: block.content, images, attachedFiles: [attachment],
    contextMentions: ["src/file.ts"], knowledgeReferences: [reference],
    dispatchHints: { explicitIntent: "analyze", subagentPreference: "forbidden",
      executionConsentGranted: true, skipIntentResolution: true, resolvedIntent: "execute",
      approvedPlanContinuation: { turnId: "old" }, runtimeIntentOverride: "execute" } };
  const receipt = { sessionKey: "session", sessionEpoch: "epoch", acceptedAt: turn.createdAt,
    turnId: turn.id, userBlockId: block.id, receiptId: turn.workspaceInstructionReceiptId, clientSubmissionId: turn.clientSubmissionId };
  const ledger = [{ receipt, clientSubmissionId: receipt.clientSubmissionId, payloadIdentity: buildWorkspaceInstructionPayloadIdentity(input) }];
  const live = { ...block, contextItems: buildUserContextItems(input) };
  const saved = { ...block, contextItems: sanitizeUserContextItemsForPersist(live.contextItems).map(item =>
    item.kind === "image" ? { ...item, thumbnailDataUrl: "data:image/jpeg;base64,thumbnail" } : item) };
  const chat = prepareInterruptedMessage(turn, live, [], "session", "epoch");
  assert.deepEqual(chat.images, images);
  assert.equal(chat.workspaceSubmissionPayloadSnapshot.attachedFiles[0].id, attachment.id);
  assert.deepEqual(chat.workspaceSubmissionPayloadSnapshot.knowledgeReferences, [reference]);
  assert.equal(saved.contextItems.some(item => item.attachment || item.knowledgeReference || item.previewDataUrl), false);
  const ready = prepareInterruptedMessage(turn, saved, ledger, "session", "epoch");
  assert.deepEqual(ready.missing, []);
  assert.deepEqual(ready.images, images);
  assert.deepEqual(ready.workspaceSubmissionPayloadSnapshot, chat.workspaceSubmissionPayloadSnapshot);
  const submitted = await acceptWorkspaceComposerInstruction({
    text: "Revised text.", images: ready.images, language: "en", intentSnapshot: ready.workspaceComposerIntentSnapshot,
    payloadSnapshot: ready.workspaceSubmissionPayloadSnapshot, acceptWorkspaceInstruction: async request => request,
  });
  assert.equal(submitted.text, "Revised text.");
  assert.equal(submitted.dispatchHints.fromHistory, true);
  assert.equal(submitted.dispatchHints.explicitIntent, "analyze");
  assert.equal(submitted.dispatchHints.subagentPreference, "forbidden");
  for (const key of ["skipIntentResolution", "executionConsentGranted", "resolvedIntent", "runtimeIntentOverride", "approvedPlanContinuation"]) {
    assert.equal(submitted.dispatchHints[key], undefined);
  }
  for (const other of [[], [{ ...ledger[0], returnedToComposer: true }], [{ ...ledger[0], payloadIdentity: "invalid" }],
    [{ ...ledger[0], receipt: { ...receipt, sessionEpoch: "old" } }], [{ ...ledger[0], receipt: { ...receipt, turnId: "other" } }]]) {
    const historical = prepareInterruptedMessage(turn, saved, other, "session", "epoch");
    assert.deepEqual(historical.images, [], "a thumbnail cannot stand in for an original");
    assert.equal(historical.missing.length, 3);
    assert.deepEqual(historical.workspaceSubmissionPayloadSnapshot.contextMentions, ["src/file.ts"]);
    assert.deepEqual(historical.workspaceSubmissionPayloadSnapshot.attachedFiles, []);
    assert.deepEqual(historical.workspaceSubmissionPayloadSnapshot.knowledgeReferences, []);
  }
});
