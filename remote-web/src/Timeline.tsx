import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconBook, IconChevronRight, IconEdit, IconFork, IconGlobe, IconImageIcon, IconLogoM, IconPaperclip, IconSubagent, IconZap } from "../../src/components/Icons";
import TurnTaskProgressCard from "../../src/components/TurnTaskProgressCard";
import type { RemoteDiffPreview, RemoteSnapshotPayload, RemoteTaskBlock } from "./protocol";
import { iconLabel } from "./iconLabel";
import { decodeSkillDraft, displaySkillMentions } from "../../src/lib/skillMentions";
import { CopyButton, MarkdownView, UserText } from "./MarkdownView";
import { transcriptRows } from "./timelineModel";
import { TurnActivity } from "./TurnActivity";
import { RemoteValidationVisualCard } from "./ValidationVisualCard";
import { ownerKey, type useRemoteSession } from "./useRemoteSession";
import "./timeline.css";
import "./turn-tasks.css";

const VisualReply = lazy<typeof import("./VisualReply").default>(() =>
  import("./VisualReply").catch(() => ({ default: props => <MarkdownView {...props} /> })));

interface HistoryPage {
  key: string;
  older: RemoteTaskBlock[];
  more?: boolean;
  expanded: Record<number, { preview?: string; text: string }>;
}

export function useThreadHistory(snapshot: RemoteSnapshotPayload, remote: ReturnType<typeof useRemoteSession>) {
  const key = ownerKey(snapshot.sessionTarget) + String(snapshot.reasoningVisible);
  const [previous, setPage] = useState<HistoryPage>();
  const [loading, setLoading] = useState(false);
  const page = previous?.key === key ? previous : undefined;
  const blocks = useMemo(() => {
    if (!page) return snapshot.blocks;
    const live = new Set(snapshot.blocks.map(b => b.id));
    return [...page.older.filter(b => !live.has(b.id)), ...snapshot.blocks].map(block => {
      const full = page.expanded[block.id];
      return full && block.contentTruncated && full.preview === block.content
        ? { ...block, content: full.text, contentTruncated: false } : block;
    });
  }, [page, snapshot.blocks]);
  const load = async (message?: RemoteTaskBlock) => {
    if (loading) return;
    setLoading(true);
    try {
      const result = await remote.request(message
        ? { kind: "message", taskId: message.id }
        : { kind: "history", before: blocks[0]?.id });
      const state = page || { key, older: [], expanded: {} };
      if (result.kind === "history") {
        setPage({ ...state, older: [...result.blocks, ...state.older], more: result.more });
      } else if (message && result.kind === "message") {
        const preview = blocks.find(block => block.id === message.id)?.content;
        setPage({ ...state, expanded: { ...state.expanded, [message.id]: { preview, text: result.text } } });
      }
    } catch (error) {
      remote.notify(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  };
  return { blocks, loading, load, more: page?.more ?? snapshot.hasOlderBlocks };
}

interface TimelineProps {
  filter?: string;
  onOpenFile?: (path: string) => void;
  snapshot: RemoteSnapshotPayload;
  disabled: boolean;
  onFork: (turnId: string) => void;
  onReuse: (text: string) => void;
  onDiff: (id: number) => void;
  onAgents: (turnId: string) => void;
  history: ReturnType<typeof useThreadHistory>;
}

// The workspace recreates its pane callbacks on every keystroke. A stable
// handler keeps parsed Markdown intact while the composer or run changes.
function useFileLinks(snapshot: RemoteSnapshotPayload, open?: TimelineProps["onOpenFile"]) {
  const handler = useRef(open);
  useLayoutEffect(() => { handler.current = open; }, [open]);
  const onOpenFile = useCallback((path: string) => handler.current?.(path), []);
  const available = open && snapshot.workspace.available && !snapshot.workspace.global &&
    (!snapshot.capabilities || snapshot.capabilities.includes("files"));
  return available ? { workspace: snapshot.workspace.path, onOpenFile } : {};
}

export function Timeline({ snapshot, disabled, onFork, onReuse, onDiff, onAgents, onOpenFile: open, history, filter = "" }: TimelineProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  const zh = snapshot.language === "zh";
  const { workspace, onOpenFile } = useFileLinks(snapshot, open);
  const query = filter.trim();
  const rows = useMemo(() => transcriptRows(history.blocks, query, snapshot.workspace.global),
    [history.blocks, query, snapshot.workspace.global]);
  let lastContent = rows.length - 1;
  while (rows[lastContent]?.kind === "tasks" || rows[lastContent]?.kind === "agents") lastContent--;
  const activeTurnId = snapshot.stopTarget?.turnId ?? snapshot.guidanceTarget?.turnId;
  const more = (block: RemoteTaskBlock) => block.contentTruncated && !block.streaming &&
    <button className="text-action" disabled={disabled || history.loading}
      onClick={() => void history.load(block)}>{zh ? "加载全文" : "Read full message"}</button>;
  const rememberAnchor = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const list = viewport.current!;
    const group = content.current!;
    let anchor: HTMLElement | null = null;
    let offset = 0;
    function remember() {
      if (!list.clientHeight) return;
      anchor = null;
      if (list.scrollHeight - list.scrollTop - list.clientHeight < 24) return;
      for (const child of group.querySelectorAll("article")) {
        if (child instanceof HTMLElement && child.offsetTop + child.offsetHeight >= list.scrollTop) {
          anchor = child;
          offset = list.scrollTop - anchor.offsetTop;
          break;
        }
      }
    }
    function restore() {
      if (!list.clientHeight) return;
      if (query) return;
      if (!anchor) list.scrollTop = list.scrollHeight;
      else {
        if (!anchor.isConnected) anchor = group.querySelector<HTMLElement>("article");
        if (anchor) list.scrollTop = anchor.offsetTop + offset;
        if (list.scrollHeight - list.scrollTop - list.clientHeight < 24) anchor = null;
      }
    }
    // A disclosure can add a screenful of content while the viewport is
    // pinned to the bottom. Keep the tapped row in place as it opens.
    rememberAnchor.current = () => {
      const block = [...group.querySelectorAll<HTMLElement>("article")].find(el => el.offsetTop + el.offsetHeight >= list.scrollTop);
      if (block) {
        anchor = block;
        offset = list.scrollTop - block.offsetTop;
      }
    };
    if (query) list.scrollTop = 0;
    else restore();
    const observer = new ResizeObserver(restore);
    observer.observe(list);
    observer.observe(group);
    list.addEventListener("scroll", remember);
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", remember);
    };
  }, [query]);

  return <div className="timeline" ref={viewport}>
    <div className="transcript" ref={content} onClickCapture={event => {
      if ((event.target as Element).closest("button[aria-expanded], summary, .text-action, .history-button")) {
        rememberAnchor.current();
      }
    }}>
      {history.more && <button className="history-button" disabled={disabled || history.loading}
        onClick={() => void history.load()}>{zh ? "加载更早的消息" : "Load earlier messages"}</button>}
      {!rows.length && <div className="empty-state">{query
        ? zh ? "未找到匹配消息" : "No matches"
        : snapshot.sessionTarget
          ? zh ? "当前会话暂无消息，发送一条任务开始。" : "Send a message to start."
          : snapshot.workspace.available
            ? zh ? "点击上方 + 新建对话，或从侧栏选择已有会话。" : "Tap + to start a conversation or select one in the sidebar."
            : zh ? "请选择项目并打开会话。" : "Choose a project and session."}</div>}
      {rows.map((row, index) => {
        if (row.kind === "header") {
          const { turn } = row;
          return <article key={"header-" + turn.turnId} className="turn-header" data-turn-id={turn.turnId}>
            <strong data-status={turn.status}>{turn.statusLabel}</strong>
            {!!turn.elapsedSeconds && <span>{turn.elapsedSeconds}s</span>}
            {turn.webSearchEnabled && <span role="img" {...iconLabel(zh ? "本轮已开启联网搜索" : "Web search enabled for this turn")}>
              <IconGlobe className="icon" /></span>}
            {turn.collaborationPreferred && <span role="img" {...iconLabel(zh ? "本轮已开启子智能体" : "Subagents enabled for this turn")}>
              <IconSubagent className="icon" /></span>}
            <span className="turn-title" title={turn.title}>{turn.title}</span>
          </article>;
        }
        if (row.kind === "agents") {
          const { turnId, subagents, delegationNotice } = row.turn;
          return <article key={"agents-" + turnId} className="turn-agents" data-turn-id={turnId} data-testid="subagent-activity-notice">
            {subagents ? <button onClick={() => onAgents(turnId)} title={zh ? "查看子智能体执行详情" : "Inspect subagent activity"}>
              <span><IconSubagent className="icon" />
                {zh ? `子智能体 ${subagents.created}` : `Subagents ${subagents.created}`}
                {!!subagents.active && (zh ? ` · 运行中 ${subagents.active}` : ` · ${subagents.active} active`)}
                {!!subagents.closed && (zh ? ` · 已关闭 ${subagents.closed}` : ` · ${subagents.closed} closed`)}
                <IconChevronRight className="icon" />
              </span>
              {subagents.recent.map((run, i) => <span key={i}>
                {run.active && <i className="activity-dot" data-status="running" />}
                <span>{run.name} · {run.label}</span>
              </span>)}
            </button> : <div><IconSubagent className="icon" />{delegationNotice}</div>}
          </article>;
        }
        if (row.kind === "tasks") {
          const { turnId, ...progress } = row.progress;
          return <article className="turn-tasks" key={"tasks-" + turnId + (query ? "-search" : "")} data-turn-id={turnId}>
            <TurnTaskProgressCard {...progress} language={snapshot.language} processFontStyle={{}} />
          </article>;
        }
        if (row.kind === "activity") {
          const live = snapshot.isGenerating && (activeTurnId && row.turnId ? row.turnId === activeTurnId : index === lastContent);
          return <TurnActivity key={"activity-" + row.blocks[0].id + "-" + query} blocks={row.blocks}
            {...{ zh, workspace, onOpenFile, more, onDiff, live }} searching={!!query} />;
        }
        if (row.kind === "visuals") {
          return <RemoteValidationVisualCard
            key={"visuals-" + row.blocks[0].id + "-" + row.blocks.length}
            blocks={row.blocks}
            language={snapshot.language}
            onOpenFile={onOpenFile}
          />;
        }
        const { block } = row;
        const text = block.content || "";
        if (block.type === "user") {
          const draft = decodeSkillDraft(text);
          const images = block.contextItems?.filter(item => item.kind === "image").length || 0;
          const missingLabels = (block.imageCount || 0) - images;
          return <article key={block.id} className="user-message">
            <div className="user-bubble">
              {block.isGuidance && <div className="user-guidance"><IconZap className="icon" />{zh ? "引导指令" : "Guidance"}</div>}
              <div className="pre-wrap"><UserText text={displaySkillMentions(draft.text)} {...{ workspace, onOpenFile }} /></div>
              {draft.skills.map(skill => <span className="user-skill" key={skill.reference}>$ {skill.name}</span>)}
              {block.contextItems?.map((item, i) => {
                const Icon = item.kind === "image" ? IconImageIcon : item.kind === "knowledge" ? IconBook : IconPaperclip;
                return <span className="user-context" key={i} data-status={item.status}>
                  <Icon className="icon" />{item.kind === "mention"
                    ? <UserText text={item.label} {...{ workspace, onOpenFile }} /> : item.label}
                </span>;
              })}
              {missingLabels > 0 && <span className="user-context">
                <IconImageIcon className="icon" />{zh ? missingLabels + " 张图片" : missingLabels + (missingLabels === 1 ? " image" : " images")}
              </span>}
              {more(block)}
            </div>
            {!!text && !block.contentTruncated && <div className="message-actions">
              <CopyButton text={displaySkillMentions(text)} zh={zh} label={zh ? "复制消息" : "Copy message"} />
              <button {...iconLabel(zh ? "将文字加入草稿" : "Add text to draft")} onClick={() => onReuse(text)}>
                <IconEdit className="icon" />
              </button>
            </div>}
          </article>;
        }
        const visual = !block.streaming && !block.contentTruncated && !block.choiceRequest && !block.options?.length &&
          (!block.visibility || block.visibility === "assistant_final") &&
          (row.visualizeRequested || /present_(?:canvas|visual)/i.test(text));
        if (block.type === "agent") return <article key={block.id} className="agent-message">
          <IconLogoM className="agent-mark" style={{}} />
          <div className="chat-agent-content">
            {visual ? <Suspense fallback={<span role="status">{zh ? "正在加载预览…" : "Loading preview…"}</span>}>
              <VisualReply {...{ text, zh, workspace, onOpenFile }} requested={!!row.visualizeRequested} onQuote={onReuse} />
            </Suspense> : <MarkdownView text={text} {...{ zh, workspace, onOpenFile }} />}
            {block.selectedOption && <div className="muted">{block.options?.find(opt => opt.value === block.selectedOption)?.label || block.selectedOption}</div>}
            {more(block)}
            {block.streaming ? <span className="streaming-mark" role="status" aria-label={zh ? "正在生成" : "Streaming"} />
              : <div className="message-actions">
                {text && !block.contentTruncated && <CopyButton text={text} zh={zh} label={zh ? "复制回复" : "Copy reply"} />}
                {block.turnId && <button {...iconLabel(zh ? "从此处分叉" : "Fork here")} disabled={disabled}
                  onClick={() => onFork(block.turnId!)}>
                  <IconFork className="icon" />
                </button>}
              </div>}
          </div>
        </article>;
        return <article className="system-message" key={block.id}>
          <MarkdownView text={text} {...{ zh, workspace, onOpenFile }} />
          {more(block)}
        </article>;
      })}
    </div>
  </div>;
}

export function PlanPanel({ snapshot, onOpenFile }: Pick<TimelineProps, "snapshot" | "onOpenFile">) {
  const links = useFileLinks(snapshot, onOpenFile);
  const req = snapshot.activeActionRequest;
  const zh = snapshot.language === "zh";
  if (req?.kind === "plan_review") return (
    <div className="reader" key={req.requestId}>
      <strong>{zh ? "待审批版本" : "Review revision"} · Rev {req.planRevision}</strong>
      {req.artifactPaths.map(p => <div key={p} className="tool-target">{p}</div>)}
      {req.markdownPreview && !req.markdownTruncated
        ? <MarkdownView text={req.markdownPreview} zh={zh} {...links} />
        : <p className="approval-warn">{zh ? "未取得当前版本完整正文，批准已禁用。" : "The full revision is unavailable. Approval is disabled."}</p>}
    </div>
  );
  return <div className="reader">
    {!snapshot.planArtifacts.length && <p className="muted">{zh ? "当前会话暂无计划。" : "No plans in this session."}</p>}
    {snapshot.planArtifacts.map(art => <section key={art.id}>
      <strong>{art.title}</strong>
      <MarkdownView text={art.contentPreview} zh={zh} {...links} />
      {art.truncated && <div className="muted">{zh ? "以上为计划摘要。" : "Preview only."}</div>}
    </section>)}
  </div>;
}

interface DiffPanelProps {
  blocks: RemoteTaskBlock[];
  zh: boolean;
  selected: number | null;
  select: (taskId: number) => void;
  fullDiffs: Record<number, RemoteDiffPreview>;
  requestDiff: (taskId: number) => void;
  connected: boolean;
  reverting: boolean;
  onRevert: (block: RemoteTaskBlock) => void;
}

export function DiffPanel({ blocks, zh, selected, select, fullDiffs, requestDiff, connected, reverting, onRevert }: DiffPanelProps) {
  const available = blocks.filter(block => block.diff).reverse();
  const active = available.find(block => block.id === selected) || available[0];
  if (!active) return <div className="reader muted">{zh ? "当前会话暂无文件变更。" : "No changes in this session."}</div>;
  const diff = fullDiffs[active.id] || active.diff!;
  return (
    <>
      <nav className="diff-files">
        {available.map(block => <button key={block.id} aria-pressed={active.id === block.id} onClick={() => select(block.id)}>
          <span>{block.diff!.path || block.target || "Diff"}</span>
          <span className="add">+{block.diff!.added}</span><span className="remove">−{block.diff!.removed}</span>
        </button>)}
      </nav>
      <div className="diff-lines" key={active.id}>
        {diff.binary ? <div className="muted">{zh ? "二进制文件变更" : "Binary change"}</div> :
          diff.lines.map((line, i) => <div key={i} className={`diff-line ${line.type}`}>
            {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}{line.text}
          </div>)}
      </div>
      {diff.path && diff.existed !== undefined && !diff.binary && active.toolStatus === "executed" &&
        <button className="text-action" disabled={!connected || reverting} onClick={() => onRevert(active)}>
          {zh ? "回退此处变更" : "Revert change"}
        </button>}
      {diff.truncated && <div className="reader muted">
        {zh ? `显示 ${diff.lines.length} / ${diff.totalLines} 行` : `${diff.lines.length} / ${diff.totalLines} lines`}
        {!fullDiffs[active.id] && <button className="icon-btn" disabled={!connected} onClick={() => requestDiff(active.id)}>
          {zh ? "加载更多 Diff" : "Load more"}
        </button>}
      </div>}
    </>
  );
}
