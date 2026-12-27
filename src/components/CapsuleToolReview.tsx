import { IconColumns, IconShield, IconTerminal, IconTool } from "./Icons";
import { ApprovalActions, type ApprovalActionsProps } from "./CapsuleControls";
import "./ToolReview.css";

const riskLabels: Record<string, [string, string]> = {
  read_only: ["只读", "Read only"],
  workspace_write: ["工作区写入", "Workspace write"],
  shell: ["Shell 命令", "Shell command"],
  local_file_read: ["工作区外文件读取", "External file read"],
  external_read: ["外部数据读取", "External data read"],
  external_write: ["外部系统写入", "External system write"],
  browser_control: ["浏览器控制", "Browser control"],
  desktop_control: ["桌面控制", "Desktop control"],
  destructive: ["破坏性操作", "Destructive operation"],
  write: ["写入", "Write"],
  unknown: ["未知风险", "Unknown risk"],
};

interface ToolReviewProps extends ApprovalActionsProps {
  onReject: NonNullable<ApprovalActionsProps["onReject"]>;
  risk?: string;
  toolName: string;
  target: string;
  explanation?: string | null;
  requiresHumanReview?: boolean;
  argument?: { argumentName: string; detail: string; summaryTruncated: boolean } | null;
  sameTarget?: boolean;
  onOpenDiff?: () => void;
}

export function CapsuleToolReview({
  risk, toolName, target, explanation, requiresHumanReview, argument, sameTarget, onOpenDiff, ...actions
}: ToolReviewProps) {
  const zh = actions.language === "zh";
  const riskLabel = riskLabels[risk || "unknown"] || riskLabels.unknown;
  const ToolIcon = toolName === "run_command" || toolName === "execute_command" ? IconTerminal : IconTool;
  const prompt = requiresHumanReview
    ? (zh ? "本轮要求逐次单独审批" : "This Turn requires separate approval for each call")
    : (zh ? "请选择审批方式" : "Choose an approval option");
  return (
    <section data-testid="execution-capsule-tool-review" className="tool-review" aria-label={zh ? "待审批" : "Pending Review"}>
      <div className="tool-review-body">
        <div className="tool-review-summary">
          <div data-testid="execution-capsule-tool-review-risk" data-risk={risk} className="tool-review-risk">
            <IconShield className="tool-review-icon" aria-hidden="true" />{riskLabel[zh ? 0 : 1]}
          </div>
          {(!explanation || requiresHumanReview) && <p>{prompt}</p>}
          {explanation && <p data-testid={requiresHumanReview
            ? "execution-capsule-required-human-review" : "execution-capsule-tool-review-reason"}>{explanation}</p>}
        </div>
        <div className="tool-review-request">
          {toolName && <div data-testid="execution-capsule-tool-review-name" className="tool-review-name">
            <ToolIcon className="tool-review-icon" aria-hidden="true" />{toolName}
          </div>}
          {target && !sameTarget && <div data-testid="execution-capsule-tool-review-target" className="tool-review-target">
            {target}
          </div>}
          {argument?.detail && <div data-testid={sameTarget ? "execution-capsule-tool-review-target" : undefined}>
            {!sameTarget && <div className="tool-review-argument-label">
              {zh ? "最终执行参数" : "Final execution argument"} · {argument.argumentName}
              {argument.summaryTruncated && (zh ? "（摘要已截断）" : " (summary truncated)")}
            </div>}
            <pre data-testid="execution-capsule-tool-review-argument" className="tool-review-argument" tabIndex={0}>
              {argument.detail}
            </pre>
          </div>}
          {onOpenDiff && <button type="button" className="capsule-link" onClick={onOpenDiff}>
            <IconColumns className="tool-review-icon" aria-hidden="true" />{zh ? "查看变更" : "Open Diff"}
          </button>}
        </div>
      </div>
      <ApprovalActions {...actions} />
    </section>
  );
}
