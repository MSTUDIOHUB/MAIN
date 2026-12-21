import { useId, useMemo, useState, type ReactNode } from "react";
import {
  IconCheck, IconChevronDown, IconChevronRight, IconClose, IconCode, IconDiff, IconFileText, IconFolder, IconTerminal,
} from "../../src/components/Icons";
import { describeCapsuleToolActivity } from "../../src/lib/capsuleToolActivity";
import { parseWorkspaceFileLink } from "../../src/lib/chat/workspaceFileLinks";
import { buildToolResultPresentation } from "../../src/lib/toolResultPresentation";
import type { RemoteTaskBlock } from "./protocol";
import { activityModel, type ActivityStep } from "./timelineModel";
import { MarkdownView, type MessageTextProps } from "./MarkdownView";

const toolLabels: Record<string, string> = {
  pending: "待处理", running: "进行中", executed: "已执行", succeeded: "已成功", done: "完成",
  failed: "失败", rejected: "已拒绝", not_executed: "未执行", blocked: "受阻",
};

interface ActivityProps extends Omit<MessageTextProps, "text"> {
  blocks: RemoteTaskBlock[];
  zh: boolean;
  live: boolean;
  searching: boolean;
  onDiff: (id: number) => void;
  more: (block: RemoteTaskBlock) => ReactNode;
}

function DiffLink({ block, onDiff }: { block: RemoteTaskBlock; onDiff: ActivityProps["onDiff"] }) {
  const diff = block.diff!;
  const label = diff.path || block.target || "Diff";
  return <button type="button" className="turn-diff" title={label} onClick={() => onDiff(block.id)}>
    <IconDiff className="icon" /><span>{label}</span>
    <span className="add">+{diff.added}</span><span className="remove">−{diff.removed}</span>
  </button>;
}

function ToolStep({ step, props }: { step: ActivityStep; props: ActivityProps }) {
  const { searching, workspace, onOpenFile, onDiff, zh } = props;
  const Icon = step.kind === "blocked" || step.status === "failed" || step.status === "rejected" ? IconClose
    : step.kind === "inspect" ? IconFileText : step.kind === "discover" ? IconFolder
      : step.kind === "edit" ? IconCode : step.kind === "verify" || step.kind === "command" ? IconTerminal : IconCheck;
  return <details className="activity-step" data-status={step.status} open={searching}>
    <summary>
      <Icon className="icon" />
      <span>{step.activity?.title || step.intent}</span>
      <small>{zh ? toolLabels[step.status] : step.status.replaceAll("_", " ")}</small>
      <IconChevronRight className="icon disclosure" />
    </summary>
    {step.items.map((block: RemoteTaskBlock) => {
      const status = block.toolOutcome || block.toolStatus || block.status || "";
      const toolName = block.executionName || block.toolName || "";
      const language = zh ? "zh" : "en";
      const description = describeCapsuleToolActivity({
        toolName, language, target: block.target, workspaceKey: workspace,
      });
      const result = buildToolResultPresentation({ toolName, language, message: block.message });
      const file = block.target && description.target && workspace && onOpenFile
        ? parseWorkspaceFileLink(block.target, workspace) : null;
      return <div key={block.id} className="activity-evidence">
        <div className="activity-label">
          <span title={block.toolName}>{description.title}</span>
          <span>{result.statusLabel || (zh ? toolLabels[status] || status : status.replaceAll("_", " "))}</span>
        </div>
        {block.diff ? <DiffLink block={block} onDiff={onDiff} />
          : file && onOpenFile ? <button type="button" className="message-file" onClick={() => onOpenFile(file.path)}>
            <IconFileText className="icon" />{file.path}
          </button> : block.target && <div className="tool-target">{block.target}</div>}
        {result.meta.length > 0 && result.meta.join(" · ") !== result.text && <div>{result.meta.join(" · ")}</div>}
        {result.text && result.text !== block.target && <div className="activity-output">{result.text}</div>}
      </div>;
    })}
  </details>;
}

function ActivityItem({ block, props }: { block: RemoteTaskBlock; props: ActivityProps }) {
  const { searching, zh, onOpenFile, workspace, more } = props;
  const body = <>
    <MarkdownView zh={zh} text={block.content || ""} workspace={workspace} onOpenFile={onOpenFile} />
    {more(block)}
  </>;
  if (block.type === "thought") return <details open={searching}>
    <summary>{zh ? "思考过程" : "Reasoning"}{block.duration ? " · " + Math.round(block.duration / 1000) + "s" : ""}</summary>
    {body}
  </details>;
  return body;
}

export function TurnActivity(props: ActivityProps) {
  const { blocks, zh, workspace, live, searching, onDiff } = props;
  const [expanded, setExpanded] = useState(searching);
  const detailsId = useId();
  const language = zh ? "zh" : "en";
  const { steps, entries, issues, changedFiles, tools } = useMemo(() => activityModel(blocks, language), [blocks, language]);
  const current = [...tools].reverse().find(b => b.toolStatus === "running" || b.toolStatus === "pending");
  const running = live || !!current || blocks.some(block => block.streaming);
  const tone = running ? "running" : issues.failed ? "failed" : issues.blocked || issues.notRun ? "blocked" : tools.length ? "done" : "";
  const trouble = [
    issues.failed && (zh ? "失败 " + issues.failed : issues.failed + " failed"),
    issues.blocked && (zh ? "受阻 " + issues.blocked : issues.blocked + " blocked"),
    issues.notRun && (zh ? "未执行 " + issues.notRun : issues.notRun + " not run"),
  ].filter(Boolean).join(" · ");
  const count = steps.length;
  const changes = tools.filter(b => b.diff);
  const currentActivity = current && describeCapsuleToolActivity({
    toolName: current.executionName || current.toolName || "", target: current.target, workspaceKey: workspace, language, live: true,
  });
  const summary = current?.toolStatus === "pending" ? (zh ? "等待审批" : "Awaiting approval")
    : currentActivity ? [currentActivity.title, currentActivity.target].filter(Boolean).join(" ")
    : running ? (zh ? "进行中" : "In progress")
    : count ? <>
      {zh ? <><span>{trouble ? "共" : "已执行"}</span> {count} 步</> : count + (count === 1 ? " step" : " steps")}
      {changedFiles > 0 && (zh ? " · 修改 " + changedFiles + " 个文件" : " · " + changedFiles + (changedFiles === 1 ? " file changed" : " files changed"))}
    </> : blocks.every(b => b.type === "thought") ? (zh ? "思考过程" : "Reasoning")
      : zh ? "进度记录" : "Progress";
  return <article className="turn-activity">
    <button type="button" className="activity-toggle" aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(!expanded)}>
      {expanded ? <IconChevronDown className="icon" /> : <IconChevronRight className="icon" />}
      <span aria-hidden="true" className="activity-dot" data-status={tone} />
      <strong>{zh ? "本轮活动" : "Turn activity"}</strong>
      <span className="activity-summary">{summary}</span>
      {trouble && <span className="activity-issues" title={trouble}>{trouble}</span>}
    </button>
    <div id={detailsId} hidden={!expanded} className="activity-details">
      {expanded && blocks.map(block => {
        const step = entries.get(block.id);
        if (!step) return <ActivityItem key={block.id} block={block} props={props} />;
        return step.items[0].id === block.id ? <ToolStep key={block.id} step={step} props={props} /> : null;
      })}
    </div>
    {!!changes.length && !expanded && <div className="turn-changes">
      {changes.slice(0, 3).map(block => <DiffLink key={block.id} block={block} onDiff={onDiff} />)}
      {changes.length > 3 && <button type="button" onClick={() => setExpanded(true)}>+{changes.length - 3}</button>}
    </div>}
  </article>;
}
