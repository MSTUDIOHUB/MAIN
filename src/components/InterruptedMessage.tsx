import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { decodeSkillDraft, encodeSkillDraft } from "../lib/skillMentions";
import type { ConversationTurn } from "../lib/workflowModels";
import { getRunIntentLabel } from "../lib/runIntent";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { getPendingSessionCancellation } from "../store/sessionCancellationBarrier";
import { canArchiveCancellation, hasPriorEffects, isInterruptedMessage, prepareInterruptedMessage, type UserMessage } from "../store/interruptedMessage";
import { resolveActiveSessionPlanLifecycleEpoch, useAppStore } from "../store/useAppStore";
import { IconEdit, IconRefresh } from "./Icons";
import "./InterruptedMessage.css";

type PreparedMessage = ReturnType<typeof prepareInterruptedMessage>;

interface Props {
  turn: ConversationTurn;
  block: UserMessage;
  sessionKey: string;
  sessionEpoch: string | null;
  language: "zh" | "en";
  fontSize: number;
  busy: boolean;
  children: ReactNode;
  onSendMessage: (text: string, images: string[], options: Pick<PreparedMessage,
    "workspaceComposerIntentSnapshot" | "workspaceSubmissionPayloadSnapshot">) => Promise<boolean>;
  onSent: () => void;
}

export default function InterruptedMessage({
  turn, block, sessionKey, sessionEpoch, language, fontSize, busy, children, onSendMessage, onSent,
}: Props) {
  const en = language === "en";
  const [edit, setEdit] = useState<null | { text: string; payload: PreparedMessage; effects: boolean }>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitting = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const original = decodeSkillDraft(block.content);
  const disabled = busy || pending;
  const editLabel = en ? "Edit instruction" : "修改指令";
  const retryLabel = en ? "Retry" : "重试";
  const replacing = edit && edit.text.trim() !== original.text.trim() && canArchiveCancellation(turn);
  const canSend = edit && !disabled && (edit.text.trim() || original.skills.length ||
    edit.payload.labels.length || edit.payload.images.length);

  useLayoutEffect(() => {
    const field = textarea.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
  }, [edit?.text]);

  const cancel = () => {
    if (submitting.current) return;
    setEdit(null);
    setFailed(false);
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  };

  const act = async (action: "edit" | "retry" | "send") => {
    if (disabled || submitting.current || (action === "send" && !canSend)) return;
    const state = useAppStore.getState();
    const owner = state.conversationTurns.find(t => t.id === turn.id);
    const message = state.taskFlow.find((b): b is UserMessage => b.turnId === turn.id && b.type === "user");
    if (state.getCurrentSessionKey() !== sessionKey || resolveActiveSessionPlanLifecycleEpoch(state, sessionKey) !== sessionEpoch ||
        !owner || owner.createdAt !== turn.createdAt || !message || message.id !== block.id ||
        message.content !== block.content || !isInterruptedMessage(owner, message) ||
        state.isGenerating || state.agentStatus === "running" || state.agentStatus === "pending_review" ||
        state.activeActionRequest?.status === "pending" || state.pendingRunDecision || state.queuedUserMessage ||
        state.workspaceTurnQueue?.entries.length || getPendingSessionCancellation(sessionKey)) {
      setFailed(true);
      return;
    }
    const payload = edit?.payload ?? prepareInterruptedMessage(owner, message, state.workspaceInstructionLedger, sessionKey, sessionEpoch);
    const effects = hasPriorEffects(owner, state.taskFlow) || !!normalizeRuntimeV2Checkpoint(
      state.runtimeV2Checkpoints[owner.id], { sessionKey, turnId: owner.id, ...(sessionEpoch ? { sessionEpoch } : {}) },
    )?.aggregate.evidence.some(item => item.kind === "mutation");
    setFailed(false);
    if (action === "edit" || (action === "retry" && (payload.missing.length || effects)) ||
        (effects && !edit?.effects)) {
      setEdit({ text: edit?.text ?? original.text, payload, effects });
      return;
    }
    submitting.current = true;
    setPending(true);
    try {
      const text = edit ? encodeSkillDraft(edit.text, original.skills) : message.content;
      const accepted = await onSendMessage(text, payload.images, {
        workspaceComposerIntentSnapshot: replacing
          ? { ...payload.workspaceComposerIntentSnapshot, editedTurnId: owner.id }
          : payload.workspaceComposerIntentSnapshot,
        workspaceSubmissionPayloadSnapshot: payload.workspaceSubmissionPayloadSnapshot,
      });
      if (!accepted) { setFailed(true); return; }
      setEdit(null);
      const latest = useAppStore.getState();
      if (latest.getCurrentSessionKey() === sessionKey && resolveActiveSessionPlanLifecycleEpoch(latest, sessionKey) === sessionEpoch) onSent();
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  const mode = edit?.payload.workspaceComposerIntentSnapshot.lockedComposerIntent;
  const labels = [...(mode ? [getRunIntentLabel(mode, language)] : []),
    ...original.skills.map(skill => "$" + skill.name), ...(edit?.payload.labels ?? [])];
  return (
    <div className="flex w-full flex-col items-end" data-testid="interrupted-message">
      {edit ? (
        <div className="message-edit" data-testid="message-edit">
          <textarea
            ref={textarea} autoFocus value={edit.text} readOnly={pending} rows={2}
            aria-label={editLabel} data-testid="message-edit-textarea" style={{ fontSize }}
            onChange={event => setEdit({ ...edit, text: event.target.value })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void act("send");
              }
            }}
          />
          {!!labels.length && <div className="mb-2 break-words">{labels.join(" · ")}</div>}
          {!!edit.payload.missing.length && <div role="alert" className="mb-2 break-words">
            {en ? "These originals are unavailable and will be omitted — " : "以下原件不可用，本次发送将跳过它们 · "}
            {edit.payload.missing.join("、")}
          </div>}
          {edit.effects && <div role="alert" className="mb-2">
            {en ? "Earlier changes remain in place. Sending again may repeat an operation."
              : "上次操作可能已生效，重新发送可能重复执行。已有更改会保留。"}
          </div>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto">{replacing
              ? en ? "Replaces the canceled message in chat" : "发送后替换已取消的消息"
              : en ? "Send as a new message" : "将作为新消息发送"}</span>
            <button type="button" disabled={pending} onClick={cancel}>{en ? "Cancel" : "取消"}</button>
            <button type="button" data-testid="message-edit-send" disabled={!canSend}
              onClick={() => void act("send")}>{en ? "Resend" : "重新发送"}</button>
          </div>
        </div>
      ) : (
        <div className="interrupted-message-row flex w-full items-center justify-end">
          <div className="message-actions" data-testid="message-actions">
            <button ref={editButton} type="button" title={editLabel} aria-label={editLabel}
              data-testid="message-edit-button" disabled={disabled} onClick={() => void act("edit")}>
              <IconEdit className="h-4 w-4" />
            </button>
            <button type="button" title={retryLabel} aria-label={retryLabel}
              data-testid="message-retry-button" disabled={disabled} onClick={() => void act("retry")}>
              <IconRefresh className="h-4 w-4" />
            </button>
          </div>
          {children}
        </div>
      )}
      {failed && <div role="alert" className="mt-2 text-xs text-[var(--surface-text-muted)]">
        {en ? "Couldn’t resend. Check the current conversation and try again." : "未能重新发送，请检查当前会话后重试。"}
      </div>}
    </div>
  );
}
