import { memo, useMemo, type ReactNode } from "react";
import type { CanvasAnswer, CanvasAnswerTarget } from "../lib/canvasAnswer";
import { artifactAnswer, CHAT_ATTACHMENT_PREFIX, snapshotBytes } from "../lib/chat/snapshot";
import { isChatArtifact, type ChatArtifact } from "../lib/chatArtifact";
import { validationVisualCanvasIdentity, type ValidationVisualFrame } from "../lib/validationVisual";
import { screenshotAnswer } from "./ValidationVisualStrip";
import { IconCanvas, IconChevronDown, IconFileText, IconImageIcon } from "./Icons";
import { SnapshotDownload } from "./SnapshotDownload";
import { ExtractedTable } from "./DocumentPreview";
import { turnQueryResults } from "../lib/chat/turnQueryResults";
import type { RuntimeV2Event } from "../lib/runtime-v2/events";
import "./TurnOutputs.css";

type Lang = "zh" | "en";
type Block = {
  type: string; id: number; turnId: string; toolStatus?: string; executionName?: string; artifact?: unknown;
  diff?: { new: string; fullFile?: boolean };
};
function AttachmentRow({ artifact, language, onOpen }: {
  artifact: ChatArtifact; language: Lang; onOpen?: () => void;
}) {
  const { name, mimeType, width, height, byteLength } = artifact;
  const image = mimeType.startsWith("image/");
  const zh = language === "zh";
  const info = [width && height ? width + " × " + height : "", name.split(".").pop()?.toUpperCase(),
    byteLength < 1024 ? byteLength + " B" : (byteLength / 1024).toFixed(1) + " KB"].filter(Boolean).join(" · ");
  return <div className="output-row" data-testid="turn-attachment">
    <button type="button" disabled={!onOpen} onClick={onOpen} className="output-main" title={name}>
      {image ? <span className="turn-asset-grid">
        <img src={artifact.dataUrl} alt={name} loading="lazy" style={{ imageRendering: width ? "pixelated" : "auto" }} />
      </span> : <IconFileText className="size-4" />}
      <span className="min-w-0"><strong>{name}</strong><small>{info}</small></span>
    </button>
    {onOpen && <button type="button" className="output-action" data-testid="attachment-canvas"
      title={zh ? "在画布中打开" : "Open in Canvas"} aria-label={zh ? "在画布中打开" : "Open in Canvas"}
      onClick={onOpen}><IconCanvas className="size-4" /></button>}
    <SnapshotDownload name={name} bytes={() => snapshotBytes(artifact.dataUrl)} language={language} />
  </div>;
}

/** Outputs stay reachable even when the process history is collapsed. A mention of a
 * filename in an assistant reply is never a download or authority to read it. */
export default memo(function TurnOutputs({ sessionKey, turnId, blocks, events, changes, children, language, onOpen, frames, answers, messageId }: {
  sessionKey?: string; turnId: string; events?: readonly RuntimeV2Event[]; blocks: readonly Block[]; language: Lang; onOpen?: (target: CanvasAnswerTarget) => void;
  frames: ValidationVisualFrame[]; changes: { taskId: number; displayTarget: string; workspaceEffect?: string }[];
  answers?: CanvasAnswer[]; messageId?: string; children?: ReactNode;
}) {
  const attachments = useMemo(() => blocks.flatMap(b => b.type === "tool" && b.turnId === turnId &&
    b.executionName === "create_artifact" && b.toolStatus === "executed" && isChatArtifact(b.artifact)
    ? [{ id: CHAT_ATTACHMENT_PREFIX + b.id, artifact: b.artifact }] : []), [blocks, turnId]);
  const zh = language === "zh";
  const queries = useMemo(() => turnQueryResults(events ?? []), [events]);
  const screenshots = frames.length > 0 ? validationVisualCanvasIdentity(turnId, frames) : undefined;
  const canOpen = !!onOpen && !!sessionKey;
  const open = (id: string, answer: CanvasAnswer) => {
    if (sessionKey && onOpen) onOpen({ source: { sessionKey, turnId, messageId: id }, answer });
  };
  const snapshots = changes.flatMap(item => {
    const block = blocks.find(b => b.id === item.taskId && b.turnId === turnId && b.type === "tool");
    return item.workspaceEffect !== "partial" && block?.toolStatus === "executed" && block.diff?.fullFile === true &&
      typeof block.diff.new === "string" ? [{ id: item.taskId, name: item.displayTarget, text: block.diff.new }] : [];
  });
  const total = attachments.length + queries.length + (answers?.length ?? 0) + (screenshots ? 1 : 0) + changes.length;
  // Standalone inline tables/diagrams and the native change card already have actions.
  if (!queries.length && !screenshots && !attachments.length && !snapshots.length && total <= Math.max(1, changes.length)) return <>{children}</>;
  const more = (canOpen && (screenshots || answers?.length)) || snapshots.length || frames.some(f => f.previewDataUrl);
  return <div data-testid="turn-outputs" className="turn-outputs">
    <div className="output-label">{zh ? "本轮产物" : "Turn outputs"} <span>{total}</span></div>
    {attachments.map(({ id, artifact }) => <div key={id} data-message-id={id}><AttachmentRow artifact={artifact} language={language}
      onOpen={canOpen ? () => open(id, artifactAnswer(artifact, id)) : undefined} /></div>)}
    {queries.map(query => <details className="output-list" key={query.id} data-testid="turn-query-result">
      <summary><IconChevronDown className="size-4" /><span className="truncate">
        {zh ? "查询结果" : "Query results"} · {query.name} · {query.rows.length - 1}{zh ? " 行" : " rows"}
      </span></summary>
      <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--surface-border-soft)]">
        <ExtractedTable rows={query.rows} language={language} />
      </div>
    </details>)}
    {!!more && <details className="output-list">
      <summary><IconChevronDown className="size-4" />{zh ? "查看预览与快照" : "Previews and snapshots"}</summary>
      {canOpen && messageId && answers?.map(answer => <button key={answer.id} type="button" className="output-main"
        onClick={() => open(messageId, answer)}><IconCanvas className="size-4" /><strong>{answer.title}</strong></button>)}
      {canOpen && screenshots && <button type="button" className="output-main"
        onClick={() => open(screenshots.messageId, screenshotAnswer(frames, screenshots.blockId, language))}>
        <IconImageIcon className="size-4" />{zh ? "验证截图" : "Validation screenshots"} · {frames.length}</button>}
      {frames.map(frame => {
        const url = frame.previewDataUrl;
        const ext = url?.match(/^data:image\/(png|jpeg|webp);base64,/)?.[1];
        if (!url || !ext) return null;
        return <div key={frame.id} className="output-row"><strong>{frame.evidence.title}</strong>
          <SnapshotDownload name={frame.evidence.title + "." + ext} bytes={() => snapshotBytes(url)} language={language} /></div>;
      })}
      {snapshots.map(({ id, name, text }) => <div key={id} className="output-row"><strong>{name}</strong>
        <SnapshotDownload name={name} language={language} bytes={() => new TextEncoder().encode(text)} /></div>)}
    </details>}
    {children}
  </div>;
});
