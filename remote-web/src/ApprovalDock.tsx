import { useState } from "react";
import { ApprovalActions, CapsuleStop, VerificationDetails, finishChoiceLabel, isFinishChoice } from "../../src/components/CapsuleControls";
import PlanApprovalDialog from "../../src/components/PlanApprovalDialog";
import PlanReviewCapsule from "../../src/components/PlanReviewCapsule";
import { MarkdownView } from "./MarkdownView";
import { ACTION_REQUEST_SCHEMA_VERSION } from "../../src/lib/userChoiceContract";
import { UserQuestionnaireForm } from "../../src/components/UserQuestionnaireForm";
import { CapsuleToolReview } from "../../src/components/CapsuleToolReview";
import type { RemoteCollaboration, RemoteActionRequest, RemoteCanonicalRunIdentity, RemoteRunDecision, RemoteTaskBlock } from "./protocol";
import type { SendAction } from "./useRemoteSession";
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

export function ApprovalDock({ req, send, disabled, language, openPlan, openDiff, stopTarget, blocks, collaboration }: ApprovalProps) {
  const [reviewing, setReviewing] = useState(false);
  const [text, setText] = useState("");
  const zh = language === "zh";
  if (req.kind === "run_decision") {
    const execution = req.decisionKind === "execution_consent";
    const decide = (choice: string) => send(commandId => ({
      type: "resolve_run_decision", commandId, identity: req.identity, choice,
    }));
    return (
      <section className="approval-dock capsule-stack" data-testid="approval-dock-run">
        <strong className="capsule-title">{execution ? (zh ? "允许开始执行本轮改动？" : "Allow this turn to start making changes?")
          : req.title || (zh ? "选择下一步" : "Choose the next step")}</strong>
        <div>{req.reason}</div>
        {req.target && <pre className="approval-preview">{req.target}</pre>}
        {!execution &&
          <ol className="approval-options">{req.options.map(option => (
            <li key={option.id}><button className="capsule-option" disabled={disabled} onClick={() => void decide(option.id)}>
              {option.label}
            </button></li>
          ))}</ol>}
        {execution ? <ApprovalActions language={language} disabled={disabled} canAutoApprove
          onStop={() => decide("cancel")} onApprove={() => decide("approve_once")} onAutoApprove={() => decide("approve_thread")} /> :
          <div className="capsule-actions">
            <button type="button" data-action="reject" disabled={disabled} onClick={() => void decide("cancel")}>
              {zh ? "取消本次" : "Cancel"}
            </button>
          </div>}
      </section>
    );
  }
  const epoch = req.kind === "user_choice" ? req.identity.executionBlocker?.sessionEpoch : req.identity.sessionEpoch;
  const canStop = stopTarget && stopTarget.sessionKey === req.identity.sessionKey &&
    (!epoch || epoch === stopTarget.sessionEpoch) &&
    stopTarget.turnId === req.identity.turnId && stopTarget.runId === req.identity.runId;
  const endTurn = canStop
    ? async () => !!(await send(commandId => ({ type: "stop_generation", commandId, target: stopTarget })))?.ok
    : undefined;
  if (req.kind === "tool_permission") {
    const decide = (decision: "allow_once" | "allow_session" | "reject") => send(commandId => ({
      type: "tool_permission_decision", commandId, decision, identity: req.identity,
    }));
    const detail = req.argumentDisclosure;
    const hasDiff = blocks.some(block => block.id === req.identity.taskId &&
      block.turnId === req.identity.turnId && block.diff);
    return (
      <div className="approval-dock" data-testid="approval-dock-tool">
        <CapsuleToolReview language={language} toolName={req.toolName} target={req.target || req.preview || ""}
          risk={req.risk} explanation={req.perCallExplanation} argument={detail} sameTarget={detail?.sameTarget}
          onOpenDiff={hasDiff ? openDiff : undefined} disabled={disabled}
          perCall={req.requiresPerCallOnly} canAutoApprove={req.requiresPerCallOnly === false}
          rememberRead={req.risk === "local_file_read"} onStop={endTurn}
          onApprove={() => decide("allow_once")} onAutoApprove={() => decide("allow_session")}
          onReject={() => decide("reject")} />
      </div>
    );
  }
  if (req.kind === "plan_review") {
    const complete = !!req.markdownPreview.trim() && !req.markdownTruncated;
    const decide = async (decision: "approve" | "revise" | "reject", feedback?: string, collaborate?: boolean) => {
      const result = await send(commandId => ({
        type: "plan_review_decision", commandId, decision, identity: req.identity,
        ...(decision === "approve" && collaboration && { sessionCollaboration: collaborate }),
        ...(decision === "revise" && { feedback }),
      }));
      return !!result?.ok;
    };
    return (
      <section className="approval-dock" data-testid="approval-dock-plan">
        <PlanReviewCapsule request={req.identity} language={language} disabled={disabled}
          onViewPlan={openPlan} onOpenReview={complete ? () => setReviewing(true) : undefined}
          onRequestRevision={feedback => decide("revise", feedback)} onReject={() => decide("reject")} />
        {reviewing && complete && <PlanApprovalDialog
          request={req.identity} markdown={req.markdownPreview} language={language} disabled={disabled}
          canCollaborate={!!collaboration} initiallyCollaborating={collaboration?.active}
          onClose={() => setReviewing(false)} onApprove={(_request, collaborate) => decide("approve", undefined, collaborate)}>
          <MarkdownView text={req.markdownPreview} zh={zh} />
        </PlanApprovalDialog>}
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
  const options = req.optionValues.map(value => {
    const item = choices?.find(o => (o.value || o.label) === value);
    const finish = isFinishChoice(value, !!req.identity.executionBlocker, !!req.verification);
    const label = finish
      ? finishChoiceLabel(value, item?.label, language, !!req.verification && req.optionValues.includes("continue"))
      : item?.label || (req.verification && value === "recheck" ? (zh ? "重新验收" : "Retry verification") : value);
    return { value, finish, label, action: item?.action, run: () => choose(value) };
  });
  const endings = options.filter(option => option.finish);
  return (
    <section className="approval-dock capsule-stack" data-testid="approval-dock-choice">
      {req.questionnaire ? (
        <UserQuestionnaireForm
          request={{ ...req.identity, ...req, schemaVersion: ACTION_REQUEST_SCHEMA_VERSION, createdAt: 0 }}
          language={language}
          disabled={disabled}
          onCancel={endTurn}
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
          <strong className="capsule-title">{req.question || req.title}</strong>
          {req.verification && <VerificationDetails language={language} verification={req.verification} canFinish={!!endings.length} />}
          {!req.verification && options.filter(o => !o.finish).map(option => (
            <button key={option.value} type="button" disabled={disabled} className="capsule-option"
              data-action={option.action === "cancel_operation" ? "reject" : undefined}
              onClick={option.run}>{option.label}</button>
          ))}
          {req.allowCustomReply && <input className="capsule-field" placeholder={zh ? "输入你的想法作为选项" : "Type your own choice"}
            aria-label={zh ? "自定义回复" : "Custom reply"} value={text} onChange={e => setText(e.target.value)} />}
          <div className="capsule-actions">
            <CapsuleStop language={language} choices={endings} disabled={disabled}
              onStop={req.identity.executionBlocker ? undefined : endTurn} />
            {req.verification && options.filter(o => !o.finish).map(option => (
              <button key={option.value} className="theme-plan-primary" disabled={disabled} onClick={option.run}>{option.label}</button>
            ))}
            {req.allowCustomReply && <button className="theme-plan-primary" disabled={disabled || !text.trim()}
              onClick={() => void choose(text.trim(), true)}>{zh ? "确认" : "Confirm"}</button>}
          </div>
        </>
      )}
    </section>
  );
}
