import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { buildBlockRenderItems } from "../lib/chat/chatRenderItems";
import { fullToolTarget, TOOL_SUMMARY_GROUPS } from "../lib/chat/chatToolSummary";
import { getToolPresentationLabel, isShellCommandTool, type ToolPresentationLanguage } from "../lib/toolPresentation";
import type { ChatOperationCluster, ChatRenderSegment } from "../lib/toolUiGrouping";
import { commandActivityLabel, type TurnArchiveStep } from "../lib/turnProcessArchive";
import { isEphemeralPlanArtifactPath } from "../lib/workflowModels";
import { IconBook, IconChevronDown, IconChevronRight, IconCode, IconFileText, IconGlobe, IconNote, IconTerminal, IconTool } from "./Icons";
import { ActivityRequestFailure, TurnActivityToolRow, toolName, type ActivityTool } from "./TurnActivityToolRow";
import { renderCompactMarkdownInline } from "./compactMarkdown";

type Language = ToolPresentationLanguage;

function stepHeading(step: TurnArchiveStep, tools: ActivityTool[], cluster: ChatOperationCluster | undefined, language: Language) {
  const { status, activity } = step;
  const zh = language === "zh";
  const one = tools.length === 1 ? tools[0] : undefined;
  const command = tools.length > 0 && tools.every(item => isShellCommandTool(toolName(item)));
  const Icon = command || activity?.kind === "command" ? IconTerminal
    : activity?.kind === "browser" ? IconGlobe : activity?.kind === "edit" ? IconCode
    : activity?.kind === "exploring" ? IconBook : activity?.kind === "plan" ? IconFileText
    : !tools.length ? IconNote : IconTool;
  const issue = status !== "running" && status !== "done";
  const verb = one ? getToolPresentationLabel(toolName(one), language) : "";
  const target = one ? fullToolTarget(one.target, toolName(one), language) : "";
  const preview = target || cluster?.previewText || step.targets.slice(0, 3).join(zh ? "、" : ", ");
  if (command) return {
    Icon, label: commandActivityLabel(status, tools.length, language),
    preview: one ? target : "", reason: one?.toolIssueSummary,
  };
  if (one?.toolName === "Error") {
    return { Icon, label: zh ? "请求失败" : "Request failed", preview: (activity?.latestEvidence || one.message)?.split(/原始错误：|Original error:/)[0] };
  }
  if (issue && one) {
    const outcome = status === "not_executed" ? (zh ? "未执行" : "Not executed")
      : status === "blocked" ? (zh ? "被阻止" : "Blocked")
      : status === "rejected" ? (zh ? "已拒绝" : "Rejected")
      : zh ? "执行失败" : "Failed";
    return { Icon, label: `${verb} · ${outcome}`, preview, reason: one.toolIssueSummary };
  }
  if (status === "running" && tools.length) {
    return { Icon, label: [verb, zh ? "进行中" : "Running"].filter(Boolean).join(" · "), preview };
  }
  if (one?.toolOutcome === "succeeded" && one.observationSummary && one.diagnosticDetails) {
    // Canonical read receipts already have a localized line range or skill name.
    const label = one.observationSummary.replace(/[。.]$/, "");
    return { Icon, label, preview: label.includes(target) ? "" : target };
  }
  if (cluster) return { Icon, label: cluster.title, preview: cluster.previewText };
  if (tools.length) {
    const label = activity?.kind === "message" && verb ? verb : activity?.label || verb;
    return { Icon, label, preview };
  }
  const label = step.phase?.title || (step.kind === "message" ? (zh ? "步骤说明" : "Update") : activity?.label);
  return { Icon, label, preview: step.note || activity?.latestEvidence || step.intent };
}

export function TurnActivityStep({ step, language, renderArchivedItem, variant }: {
  step: TurnArchiveStep;
  language: Language;
  renderArchivedItem: (item: ChatRenderSegment) => ReactNode;
  variant: "archive" | "live";
}) {
  const isLive = variant === "live";
  const runningWithDetail = isLive && step.status === "running" && step.items.some(item =>
    ["done", "error", "failed"].includes(item?.status) || ["executed", "failed"].includes(item?.toolStatus));
  const [expanded, setExpanded] = useState((!isLive && step.expandedByDefault) || runningWithDetail);
  useEffect(() => {
    if (runningWithDetail) setExpanded(true);
  }, [runningWithDetail]);

  const items = useMemo(() => buildBlockRenderItems(step.items, false, false, language).filter(item => {
    if (item.kind !== "block") return true;
    const block = item.block;
    if (block.type === "progress") return false;
    return !(block.type === "tool" && TOOL_SUMMARY_GROUPS.edit.has(block.toolName || "") && isEphemeralPlanArtifactPath(block.target));
  }), [step.items, language]);
  const tools = items.flatMap(item => item.kind === "operationCluster" ? item.cluster.blocks :
    item.block.type === "tool" ? [item.block] : []) as ActivityTool[];
  const clusters = items.filter(item => item.kind === "operationCluster");
  const cluster = clusters.length === 1 && clusters[0].cluster.blocks.length === tools.length ? clusters[0].cluster : undefined;
  const { Icon, label, preview, reason } = stepHeading(step, tools, cluster, language);
  const canExpand = items.length > 0;
  const open = canExpand && expanded;
  const showVerb = new Set(tools.map(toolName)).size > 1;
  const emphasis = step.status === "failed" ? "text-[#f87171]"
    : step.status === "blocked" || step.status === "rejected" ? "text-[#fbbf24]"
    : step.status === "running" ? "text-[var(--accent)]" : "text-[var(--surface-text)]";
  const detail = open ? reason : preview;
  const header = (
    <>
      <Icon aria-hidden="true" className={`size-4 ${step.status === "done" ? "text-[var(--surface-text-muted)]" : emphasis}`} />
      <span data-testid="turn-archive-step-label" className={`min-w-0 max-w-[75%] truncate text-[12.5px] font-medium ${emphasis}`}>
        {label}
      </span>
      {detail && detail !== label && (
        <span data-testid="turn-archive-step-intent" className={`min-w-0 flex-1 text-[12px] text-[var(--surface-text-muted)] ${open ? "[overflow-wrap:anywhere]" : "truncate"}`} title={detail}>
          {tools.length ? detail : renderCompactMarkdownInline(detail, "activity-note")}
        </span>
      )}
      {canExpand && <span className="ml-auto text-[var(--surface-text-muted)]">
        {open ? <IconChevronDown aria-hidden="true" className="size-3.5" /> : <IconChevronRight aria-hidden="true" className="size-3.5" />}
      </span>}
    </>
  );
  const headerClass = "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left leading-5";
  return (
    <div data-testid={isLive ? "live-turn-step" : "turn-archive-step"} data-kind={step.kind} data-status={step.status}
      className="min-w-0 py-1">
      {canExpand ? (
        <button type="button" data-testid="turn-archive-step-toggle" aria-expanded={open}
          onClick={() => setExpanded(value => !value)}
          className={`${headerClass} transition-colors hover:bg-[var(--surface-1)] focus-visible:outline-[var(--accent)] focus-visible:-outline-offset-2`}>
          {header}
        </button>
      ) : <div className={headerClass}>{header}</div>}
      {open && (
        <div data-testid="turn-archive-step-details" className="turn-activity-body mb-1.5 mt-1 min-w-0 divide-y divide-[color-mix(in_srgb,var(--surface-text)_7%,transparent)] overflow-hidden rounded-lg bg-[color-mix(in_srgb,var(--surface-text)_4%,transparent)]">
          {items.map((item, index) => {
            const key = item.kind === "operationCluster" ? item.cluster.id : item.block.id ?? index;
            if (item.kind === "operationCluster") {
              return (
                <div key={key} data-testid="read-context-group-details" className="min-w-0 divide-y divide-[color-mix(in_srgb,var(--surface-text)_7%,transparent)]">
                  {item.cluster.items.map(entry => (
                    <div key={entry.key} data-testid="read-context-item">
                      <TurnActivityToolRow block={entry.block as ActivityTool} language={language} grouped={tools.length > 1}
                        showVerb={showVerb} repeats={entry.blocks as ActivityTool[]} cached={entry.cachedCount} />
                    </div>
                  ))}
                </div>
              );
            }
            if (item.block.type === "tool" && item.block.toolStatus !== "pending") {
              if (item.block.toolName === "Error") {
                return <ActivityRequestFailure key={key} block={item.block as ActivityTool} language={language} />;
              }
              return <TurnActivityToolRow key={key} block={item.block as ActivityTool} language={language}
                grouped={tools.length > 1} showVerb={showVerb} />;
            }
            return <Fragment key={key}>{renderArchivedItem(item)}</Fragment>;
          })}
        </div>
      )}
    </div>
  );
}
