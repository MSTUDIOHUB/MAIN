import { useId, useLayoutEffect, useRef, useState } from "react";
import type { QueuedUserMessage } from "../lib/sessionTypes";
import { displaySkillMentions } from "../lib/skillMentions";
import type { WorkspaceTurnQueueEntry } from "../lib/workspaceInstruction";
import { isQueuedChatGuidanceEligible, isQueuedWorkspaceGuidanceEligible } from "../store/workspaceGuidance";
import { IconChevronDown, IconDiscard, IconGuide, IconPaperclip, IconQueue, IconRecall } from "./Icons";
import "./ComposerQueue.css";

export type QueuedInstruction = WorkspaceTurnQueueEntry | QueuedUserMessage;
export type QueueAction = "guide" | "edit" | "delete";

interface ComposerQueueProps {
  language: "zh" | "en";
  entries: readonly WorkspaceTurnQueueEntry[];
  chatMessage: QueuedUserMessage | null;
  guideTurnId?: string;
  activeGuidance?: string;
  disabled: boolean;
  onAction: (item: QueuedInstruction, action: QueueAction) => Promise<boolean>;
  onUndoGuidance: () => void;
}

export default function ComposerQueue({
  language, entries, chatMessage, guideTurnId, activeGuidance, disabled, onAction, onUndoGuidance,
}: ComposerQueueProps) {
  const listId = useId();
  const listRef = useRef<HTMLOListElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const en = language === "en";
  const items: readonly QueuedInstruction[] = chatMessage ? [chatMessage] : entries;
  const count = items.length;
  const previousCount = useRef(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && count > previousCount.current) list.scrollTop = list.scrollHeight;
    previousCount.current = count;
  }, [count]);
  const heading = en ? `Queued · ${count} turn${count === 1 ? "" : "s"}` : `已排队 · ${count} 个回合`;
  const guide = en ? "Guide current turn" : "引导当前回合";
  const edit = en ? "Recall and edit" : "撤回编辑";
  const discard = en ? "Delete from queue" : "从队列删除";

  async function act(item: QueuedInstruction, id: string, action: QueueAction) {
    if (disabled || pending) return;
    setError(null);
    setPending(id);
    try {
      if (!await onAction(item, action)) setError(id);
    } catch {
      setError(id);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="composer-queue">
      {activeGuidance && (
        <div className="composer-queue-guiding" data-testid="composer-active-guidance">
          <IconGuide className="size-4" aria-hidden="true" />
          <strong>{en ? "Guiding current run" : "正在引导当前执行"}</strong>
          <span className="composer-queue-text" title={activeGuidance}>{activeGuidance}</span>
          <button type="button" data-testid="composer-guidance-undo-button" onClick={onUndoGuidance}
            aria-label={edit} title={edit}>
            <IconRecall className="size-4" aria-hidden="true" />
            <span>{edit}</span>
          </button>
        </div>
      )}
      {count > 0 && (
        <section data-testid="composer-queued-message" aria-label={en ? "Message queue" : "指令队列"}>
          <button type="button" className="composer-queue-heading" aria-expanded={!collapsed} aria-controls={listId}
            onClick={() => setCollapsed(value => !value)}>
            <IconQueue className="size-4" aria-hidden="true" />
            <span aria-live="polite">{heading}</span>
            <IconChevronDown className="size-4" aria-hidden="true" />
          </button>
          <ol ref={listRef} id={listId} hidden={collapsed}>
            {items.map((item, index) => {
              const workspace = "receipt" in item;
              const id = workspace ? item.receipt.receiptId : item.id;
              const payload = workspace ? item.instruction.payload : item;
              const canGuide = !!guideTurnId && (workspace ? isQueuedWorkspaceGuidanceEligible(item) :
                (!item.afterTurnId || item.afterTurnId === guideTurnId) && isQueuedChatGuidanceEligible(item));
              const saving = item.status === "persisting";
              const locked = disabled || !!pending;
              const contextCount = (payload.images?.length ?? 0) + (payload.attachedFiles?.length ?? 0) +
                (payload.contextMentions?.length ?? 0) + (payload.knowledgeReferences?.length ?? 0);
              const preview = displaySkillMentions(payload.text).trim() || payload.attachedFiles?.[0]?.displayName ||
                payload.contextMentions?.[0] || payload.knowledgeReferences?.[0]?.label ||
                (payload.images?.length ? (en ? "Image" : "图片") : (en ? "Reference" : "资料引用"));
              const previewId = `${listId}-item-${index}`;
              return (
                <li key={id} data-testid="composer-queued-item" aria-busy={saving || pending === id}>
                  <div className="composer-queue-row">
                    <span className="composer-queue-number" aria-hidden="true">{index + 1}</span>
                    <span id={previewId} className="composer-queue-text" title={preview}>{preview}</span>
                    {contextCount > 0 && <span className="composer-queue-context"
                      title={en ? "Attachments and references" : "附件和引用"}>
                      <IconPaperclip className="size-4" aria-hidden="true" />{contextCount}
                    </span>}
                    {saving ? <span className="composer-queue-saving">{en ? "Saving…" : "保存中…"}</span> : (
                      <div className="composer-queue-actions" role="group" aria-labelledby={previewId}>
                        {canGuide && <button type="button" data-testid="composer-guide-queued-message"
                          className="composer-queue-guide" aria-label={guide} title={guide}
                          disabled={locked} onClick={() => void act(item, id, "guide")}>
                          <IconGuide className="size-4" aria-hidden="true" />
                        </button>}
                        <button type="button" data-testid="composer-edit-queued-message" aria-label={edit} title={edit}
                          disabled={locked} onClick={() => void act(item, id, "edit")}>
                          <IconRecall className="size-4" aria-hidden="true" />
                        </button>
                        <button type="button" data-testid="composer-delete-queued-message" className="composer-queue-delete"
                          aria-label={discard} title={discard} disabled={locked} onClick={() => void act(item, id, "delete")}>
                          <IconDiscard className="size-4" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                  {error === id && <p role="alert">{en ? "Couldn’t update the queue. Check the current turn and try again."
                    : "队列未能更新，请核对当前回合后重试。"}</p>}
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </div>
  );
}
