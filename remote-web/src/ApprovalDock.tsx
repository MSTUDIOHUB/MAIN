import { useState } from "react";
import { ACTION_REQUEST_SCHEMA_VERSION } from "../../src/lib/userChoiceContract";
import { UserQuestionnaireForm } from "../../src/components/UserQuestionnaireForm";
import { IconColumns, IconInfo, IconShield, IconTerminal, IconTool } from "../../src/components/Icons";
import { autoReviewDescription } from "./AutoReviewButton";
import type { RemoteCollaboration, RemoteActionRequest, RemoteCanonicalRunIdentity, RemoteRunDecision, RemoteTaskBlock } from "./protocol";
import type { SendAction } from "./useRemoteSession";
import "../../src/components/ToolReview.css";
import "./approval.css";

interface ApprovalProps {
  req: RemoteActionRequest | RemoteRunDecision;
  blocks: RemoteTaskBlock[];
  send: SendAction;
  disabled: boolean;
  language: "zh" | "en";
  openPlan: () => void;
  openDiff?: () => void;
  stopTarget?: RemoteCanonicalRunIdentity | null;
  collaboration?: RemoteCollaboration;
}

const risks: Record<string, [string, string]> = {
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

export function ApprovalDock({ req, send, disabled, language, openPlan, openDiff, stopTarget, blocks, collaboration }: ApprovalProps) {
  const [collaborate, setCollaborate] = useState<boolean>();
  const [text, setText] = useState("");
  const zh = language === "zh";
  if (req.kind === "run_decision") {
    const execution = req.decisionKind === "execution_consent";
    const decide = (choice: string) => send(commandId => ({
      type: "resolve_run_decision", commandId, identity: req.identity, choice,
    }));
    return (
      <section className="approval-dock" data-testid="approval-dock-run">
        <strong>{execution ? (zh ? "允许开始执行本轮改动？" : "Allow this turn to start making changes?")
          : req.title || (zh ? "选择下一步" : "Choose the next step")}</strong>
        <div>{req.reason}</div>
        {req.target && <pre className="approval-preview">{req.target}</pre>}
        {execution ? <div className="approval-hint">{autoReviewDescription(zh)}</div> :
          <ol className="approval-options">{req.options.map(option => (
            <li key={option.id}><button disabled={disabled} onClick={() => void decide(option.id)}>
              {option.label}
            </button></li>
          ))}</ol>}
        <div className="tool-review-actions">
          <button disabled={disabled} onClick={() => void decide("cancel")}>{zh ? "取消/继续调整" : "Cancel / Adjust"}</button>
          {execution && <>
            <button disabled={disabled} onClick={() => void decide("approve_thread")} title={autoReviewDescription(zh)}>
              {zh ? "开启自动审查并执行" : "Auto Review And Run"}<IconInfo className="icon" aria-hidden="true" />
            </button>
            <button className="theme-plan-primary" disabled={disabled} onClick={() => void decide("approve_once")}>
              {zh ? "直接执行本轮" : "Run This Turn"}
            </button>
          </>}
        </div>
      </section>
    );
  }
  const canStop = stopTarget && stopTarget.sessionKey === req.identity.sessionKey &&
    stopTarget.turnId === req.identity.turnId && stopTarget.runId === req.identity.runId;
  const endTurn = canStop && <button type="button" className="tool-review-end" disabled={disabled}
    onClick={() => void send(commandId => ({ type: "stop_generation", commandId, target: stopTarget }))}>
    {zh ? "结束本轮" : "End Turn"}
  </button>;
  if (req.kind === "tool_permission") {
    const decide = (decision: "allow_once" | "allow_session" | "reject") => send(commandId => ({
      type: "tool_permission_decision", commandId, decision, identity: req.identity,
    }));
    const detail = req.argumentDisclosure;
    const ToolIcon = req.toolName === "run_command" || req.toolName === "execute_command" ? IconTerminal : IconTool;
    const hasDiff = blocks.some(block => block.id === req.identity.taskId &&
      block.turnId === req.identity.turnId && block.diff);
    return (
      <section className="approval-dock" data-testid="approval-dock-tool" aria-label={zh ? "待审批" : "Pending Review"}>
        <div className="tool-review">
          <div className="tool-review-body">
            <div className="tool-review-summary">
              <div className="tool-review-risk" data-risk={req.risk}>
                <IconShield className="icon" aria-hidden="true" />
                {(risks[req.risk || "unknown"] ?? risks.unknown)[zh ? 0 : 1]}
              </div>
              <p>{req.perCallExplanation || (zh ? "请选择审批方式" : "Choose an approval option")}</p>
            </div>
            <div className="tool-review-request">
              <div className="tool-review-name"><ToolIcon className="icon" aria-hidden="true" />{req.toolName}</div>
              {!detail?.sameTarget && <div className="tool-review-target">{req.target || req.preview}</div>}
              {detail && <>
                {!detail.sameTarget && <div className="tool-review-argument-label">
                  {zh ? "最终执行参数" : "Final execution argument"} · {detail.argumentName}
                </div>}
                <pre className="tool-review-argument" tabIndex={0}>{detail.detail}</pre>
              </>}
            </div>
          </div>
          <div className="tool-review-actions">
            {endTurn}
            {hasDiff && openDiff && <button onClick={openDiff}>
              <IconColumns className="icon" aria-hidden="true" />{zh ? "查看变更" : "Open Diff"}
            </button>}
            <button disabled={disabled} onClick={() => void decide("reject")}>{zh ? "拒绝" : "Reject"}</button>
            {req.requiresPerCallOnly === false && (
              <button data-testid="execution-capsule-tool-approve-session" disabled={disabled}
                title={autoReviewDescription(zh)} onClick={() => void decide("allow_session")}>
                {zh ? "开启自动审查并批准" : "Turn On Auto Review"}<IconInfo className="icon" aria-hidden="true" />
              </button>
            )}
            <button className="theme-plan-primary" data-testid="execution-capsule-tool-approve-once"
              disabled={disabled} onClick={() => void decide("allow_once")}>
              {req.requiresPerCallOnly ? (zh ? "仅批准这次操作" : "Approve This Action Only")
                : (zh ? "批准此工具请求" : "Approve This Request")}
            </button>
          </div>
        </div>
      </section>
    );
  }
  if (req.kind === "plan_review") {
    const complete = !!req.markdownPreview.trim() && !req.markdownTruncated;
    const revising = !!text.trim();
    const decide = (decision: "approve" | "revise" | "reject") => send(commandId => ({
      type: "plan_review_decision", commandId, decision, identity: req.identity,
      ...(decision === "approve" && collaboration && { sessionCollaboration: collaborate ?? !!collaboration.active }),
      ...(decision === "revise" ? { feedback: text.trim() } : {}),
    }));
    return (
      <section className="approval-dock" data-testid="approval-dock-plan">
        <strong>{zh ? "审阅计划" : "Review plan"} · Rev {req.planRevision}</strong>
        {!complete && <div className="approval-warn">{zh ? "未取得该版本完整正文，不能批准。" : "The full revision is unavailable. Approval is disabled."}</div>}
        <textarea className="composer-input" rows={2} aria-label={zh ? "计划修改意见" : "Plan feedback"}
          placeholder={zh ? "补充要求或说明需要修改的内容，提交后重新审阅" : "Add requirements or describe changes for a new review"}
          value={text} onChange={e => setText(e.target.value)} />
        {collaboration && <label className="collab-plan"><input type="checkbox" data-testid="plan-collaborate"
          checked={collaborate ?? !!collaboration.active} onChange={e => setCollaborate(e.target.checked)}
          disabled={disabled || revising}/> {zh ? "多会话协作" : "Collaborate across sessions"}</label>}
        <div className="tool-review-actions">
          <button onClick={openPlan}>{zh ? "查看计划" : "Open Plan"}</button>
          <button disabled={disabled} onClick={() => void decide("reject")}>{zh ? "拒绝计划" : "Reject"}</button>
          <button className={revising ? "theme-plan-primary" : ""} disabled={disabled || !revising}
            onClick={() => void decide("revise")}>{zh ? "补充或修改" : "Request changes"}</button>
          <button className={revising ? "" : "theme-plan-primary"} disabled={disabled || !complete || revising}
            onClick={() => void decide("approve")}>{zh ? "批准并执行" : "Approve and run"}</button>
        </div>
      </section>
    );
  }
  // Labels from a different blocker can have a different meaning, even
  // when its raw option value happens to match.
  const choices = blocks.find(block =>
    block.choiceRequest?.requestId === req.requestId && block.choiceRequest.sessionKey === req.identity.sessionKey &&
    block.choiceRequest.turnId === req.identity.turnId && block.choiceRequest.runId === req.identity.runId)?.options;
  const choose = (value: string, custom = false) => send(commandId => ({
    type: "user_choice_decision", commandId, kind: "reply_option", optionValue: value,
    isCustomReply: custom, identity: req.identity,
  }));
  return (
    <section className="approval-dock" data-testid="approval-dock-choice">
      {req.verification && <div className="approval-preview">
        {[req.verification.verified, req.verification.pending, req.verification.next].map((v, i) => <div key={i}>{v}</div>)}
      </div>}
      {req.questionnaire ? (
        <UserQuestionnaireForm
          request={{ ...req.identity, ...req, schemaVersion: ACTION_REQUEST_SCHEMA_VERSION, createdAt: 0 }}
          language={language}
          disabled={disabled}
          onSubmit={async answer => {
            const result = await send(commandId => ({
              type: "user_choice_decision", commandId, kind: "structured", identity: req.identity,
              answer: { ...answer, answers: answer.answers.map(item => ({ ...item, selectedValues: [...item.selectedValues] })) },
            }));
            return !!result?.ok;
          }}
        />
      ) : (
        <>
          <strong>{req.question || req.title}</strong>
          <ol className="approval-options">
            {req.optionValues.map(option => (
              <li key={option}><button disabled={disabled} onClick={() => void choose(option)}>
                {choices?.find(o => (o.value || o.label) === option)?.label || option}
              </button></li>
            ))}
          </ol>
          {(req.allowCustomReply || endTurn) && <div className="tool-review-actions">
            {endTurn}
            {req.allowCustomReply && <>
              <input className="composer-input" placeholder={zh ? "输入你的想法作为选项" : "Type your own choice"}
                value={text} onChange={e => setText(e.target.value)} />
              <button className="theme-plan-primary" disabled={disabled || !text.trim()} onClick={() => void choose(text.trim(), true)}>{zh ? "确认" : "Confirm"}</button>
            </>}
          </div>}
        </>
      )}
    </section>
  );
}
