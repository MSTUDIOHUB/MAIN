import { memo, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { IconChevronDown, IconInfo } from "./Icons";
import { ApprovalActions, CapsuleStop, VerificationDetails, finishChoiceLabel, isFinishChoice } from "./CapsuleControls";
import { summarizePendingReviewText } from "../lib/pendingToolReview";
import { CapsuleToolReview } from "./CapsuleToolReview";
import type { ReplyOption } from "../lib/workflowModels";
import type { PendingRunDecision, PendingRunDecisionChoice } from "../lib/runIntent";
import {
  isOperationProposalApprovalOption,
  resolveCustomReplyOptionAction,
  simplifyOperationProposalReplyOptions,
} from "../lib/replyOptions";
import type { TurnPresentationModel } from "../lib/turnPresentation";
import { UserQuestionnaireForm } from "./UserQuestionnaireForm";
import type { UserChoiceAnswer } from "../lib/userQuestions";
import { toUserChoiceResolutionIdentity, type UserChoiceActionRequest, type UserChoiceResolutionIdentity } from "../lib/actionRequest";
import {
  perCallToolPermissionExplanation,
  requiresPerCallToolPermissionApproval,
  type ToolPermissionActionRequest,
  type ToolPermissionResolutionIdentity,
} from "../lib/actionRequest";

// region: ExecutionCapsule 属性定义
interface ExecutionCapsuleProps {
  title: string;
  presentation?: TurnPresentationModel;
  turnId?: string;
  runId?: string;
  requestId?: string;
  reviewHistory?: ReactNode;
  permissionIdentity?: ToolPermissionResolutionIdentity;
  permissionRisk?: ToolPermissionActionRequest["risk"];
  permissionApprovalRequiredCapability?: ToolPermissionActionRequest["approvalRequiredCapability"];
  permissionShellReviewReason?: string | null;
  permissionToolName?: string;
  permissionTarget?: string;
  permissionArgumentDisclosure?: {
    argumentName: string;
    detail: string;
    summaryTruncated: boolean;
  } | null;
  language: "zh" | "en";
  chatFontSize?: number;
  isRunActive?: boolean;
  isAwaitingChoice?: boolean;
  replyOptions?: ReplyOption[];
  choiceRequest?: UserChoiceActionRequest | null;
  onSubmitChoiceAnswer?: (answer: UserChoiceAnswer, identity: UserChoiceResolutionIdentity) => void | Promise<unknown>;
  allowCustomReply?: boolean;
  pendingRunDecision?: PendingRunDecision | null;
  activeDiffTask?: any;
  pendingToolReview?: any;
  autoApproveTools?: boolean;
  onSelectReplyOption?: (option: ReplyOption) => void;
  onCancelTurn?: () => void;
  onResolvePendingRunDecision?: (choice: PendingRunDecisionChoice | "approve_once" | "approve_thread" | "cancel") => void;
  onDismissPendingRunDecision?: () => void;
  onRejectDiff?: (identity: ToolPermissionResolutionIdentity) => void;
  onApproveDiffOnce?: (identity: ToolPermissionResolutionIdentity) => void;
  onApproveDiffSession?: (identity: ToolPermissionResolutionIdentity) => void;
  onOpenDiff: () => void;
}
// endregion

function isApprovalActionOption(option: ReplyOption): boolean {
  return (
    option.action === "continue_readonly_once" ||
    option.action === "allow_readonly_session"
  );
}

function getDisplayReplyOptionLabel(option: ReplyOption, language: "zh" | "en"): string {
  if (option.action === "approve_operation_once") {
    return option.label || option.value || (language === "zh" ? "批准执行本轮方案" : "Approve And Run This Plan");
  }
  if (option.action === "execute_once") {
    return option.label || option.value || (language === "zh" ? "直接执行本轮" : "Run This Choice");
  }
  if (option.action === "adjust_plan") {
    return option.label || option.value || (language === "zh" ? "继续调整方案" : "Keep Adjusting The Plan");
  }
  if (option.action === "cancel_operation") {
    return option.label || option.value || (language === "zh" ? "取消本轮操作" : "Cancel This Operation");
  }
  if (option.action === "continue_readonly_once") {
    return option.label || option.value || (language === "zh" ? "继续当前只读读取" : "Continue This Read");
  }
  if (option.action === "allow_readonly_session") {
    return option.label || option.value || (language === "zh" ? "当前会话只读步骤全部批准" : "Allow Read-Only Steps In Session");
  }
  return option.label || option.value || "";
}

function renderFormattedLabel(text: string): ReactNode {
  if (!text) return "";
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={index} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={index}
          className="font-mono"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

const ExecutionCapsule = memo(function ExecutionCapsule({
  title,
  presentation,
  turnId,
  runId,
  requestId,
  reviewHistory,
  permissionIdentity,
  permissionRisk,
  permissionApprovalRequiredCapability,
  permissionShellReviewReason,
  permissionToolName,
  permissionTarget,
  permissionArgumentDisclosure,
  language,
  chatFontSize = 13,
  isRunActive = false,
  isAwaitingChoice = false,
  replyOptions = [],
  choiceRequest,
  onSubmitChoiceAnswer,
  allowCustomReply = false,
  pendingRunDecision = null,
  activeDiffTask,
  pendingToolReview,
  autoApproveTools,
  onSelectReplyOption,
  onCancelTurn,
  onResolvePendingRunDecision,
  onDismissPendingRunDecision,
  onRejectDiff,
  onApproveDiffOnce,
  onApproveDiffSession,
  onOpenDiff,
}: ExecutionCapsuleProps) {
  const [customReplyText, setCustomReplyText] = useState("");
  const [choiceOptionsCollapsed, setChoiceOptionsCollapsed] = useState(false);
  const resolvedSessionKey = permissionIdentity?.sessionKey;
  const resolvedTurnId = permissionIdentity?.turnId || turnId || presentation?.turnId;
  const resolvedRunId = permissionIdentity?.runId || runId || presentation?.runId;
  const resolvedRequestId = permissionIdentity?.requestId || requestId || presentation?.requestId;

  const [activeTabIdx, setActiveTabIdx] = useState(0);
  const [tabSelections, setTabSelections] = useState<Record<string, string[]>>({});
  const [tabWriteIns, setTabWriteIns] = useState<Record<string, string>>({});
  const simplifiedReplyOptions = useMemo(
    () => simplifyOperationProposalReplyOptions(replyOptions),
    [replyOptions],
  );
  const hasOperationProposalApproval = useMemo(
    () => replyOptions.some((option) => isOperationProposalApprovalOption(option)),
    [replyOptions],
  );

  const tabGroups = useMemo(() => {
    if (choiceRequest?.executionBlocker || choiceRequest?.verification) return null;
    const hasTabPrefix = simplifiedReplyOptions.some(opt => /^\[([^\]]+)\]/.test(opt.label));
    if (!hasTabPrefix) return null;

    const groupsMap: Record<string, { category: string; cleanCategory: string; isMulti: boolean; options: ReplyOption[] }> = {};

    simplifiedReplyOptions.forEach(opt => {
      const match = opt.label.match(/^\[([^\]]+)\]\s*(.*)$/);
      if (match) {
        const fullCategory = match[1].trim();
        const cleanLabel = match[2].trim();
        const isMulti = /\((?:多选|multi|checkbox|multiple)\)/i.test(fullCategory);
        const cleanCategory = fullCategory.replace(/\((?:多选|multi|checkbox|multiple)\)/gi, "").trim();

        if (!groupsMap[cleanCategory]) {
          groupsMap[cleanCategory] = {
            category: fullCategory,
            cleanCategory,
            isMulti,
            options: [],
          };
        }
        groupsMap[cleanCategory].options.push({
          ...opt,
          label: cleanLabel,
        });
      } else {
        const cleanCategory = language === "zh" ? "其他" : "Other";
        if (!groupsMap[cleanCategory]) {
          groupsMap[cleanCategory] = {
            category: cleanCategory,
            cleanCategory,
            isMulti: false,
            options: [],
          };
        }
        groupsMap[cleanCategory].options.push(opt);
      }
    });

    return Object.values(groupsMap);
  }, [simplifiedReplyOptions, language, choiceRequest?.executionBlocker, choiceRequest?.verification]);
  const replyOptionsSignature = useMemo(
    () => simplifiedReplyOptions.map((option) => `${option.action || ""}:${option.value || option.label}`).join("|"),
    [simplifiedReplyOptions],
  );

  useEffect(() => {
    setChoiceOptionsCollapsed(false);
    setActiveTabIdx(0);
    setTabSelections({});
    setTabWriteIns({});
  }, [isAwaitingChoice, replyOptionsSignature]);

  const handleTabbedSubmit = () => {
    if (!tabGroups) return;
    const responses: string[] = [];

    tabGroups.forEach(group => {
      const selectedValues = tabSelections[group.cleanCategory] || [];
      const writeInText = tabWriteIns[group.cleanCategory]?.trim();
      const parts: string[] = [];
      if (selectedValues.length > 0) {
        parts.push(selectedValues.join(", "));
      }
      if (writeInText) {
        parts.push(`Other: ${writeInText}`);
      }
      if (parts.length > 0) {
        responses.push(`[${group.cleanCategory}] ${parts.join(" | ")}`);
      }
    });

    if (responses.length === 0) return;

    const summaryLabel = responses.map(r => r.replace(/^\[([^\]]+)\]\s*/, "$1: ")).join(" | ");
    const finalValue = language === "zh"
      ? `已确认以下规格选择：\n${responses.map(r => `- ${r}`).join("\n")}`
      : `Confirmed the following selections:\n${responses.map(r => `- ${r}`).join("\n")}`;

    onSelectReplyOption?.({
      label: summaryLabel,
      value: finalValue,
      source: "custom_reply",
    });
  };

  const realChoiceOptions = useMemo(
    () => simplifiedReplyOptions.filter((option) => !isApprovalActionOption(option)),
    [simplifiedReplyOptions],
  );
  const approvalActionOptions = useMemo(
    () => simplifiedReplyOptions.filter((option) => isApprovalActionOption(option)),
    [simplifiedReplyOptions],
  );
  const reviewTaskCandidate = pendingToolReview || activeDiffTask;
  const activeReviewTask = permissionIdentity &&
    reviewTaskCandidate?.id === permissionIdentity.taskId &&
    reviewTaskCandidate?.turnId === permissionIdentity.turnId
    ? reviewTaskCandidate
    : null;
  const requiresPerCallApproval = requiresPerCallToolPermissionApproval(permissionRisk, permissionApprovalRequiredCapability);
  const reviewExplanation = perCallToolPermissionExplanation(permissionRisk, permissionApprovalRequiredCapability, language, autoApproveTools) ||
    permissionShellReviewReason;
  const reviewTarget = String(permissionTarget || activeReviewTask?.target || "").trim();
  // Only suppress the compact summary when the disclosed argument is its
  // source. A separate file path, application or other target stays visible.
  const sameTarget = !!permissionArgumentDisclosure?.detail &&
    (reviewTarget === permissionArgumentDisclosure.detail ||
      reviewTarget === summarizePendingReviewText(permissionArgumentDisclosure.detail));
  const reviewToolName = String(permissionToolName || activeReviewTask?.toolName || "").trim();
  const hasActiveDiffPreview = !!activeReviewTask?.diff;
  const copy = useMemo(() => ({
    chooseToContinue: language === "zh" ? "选择下一步" : "Choose the next step",
    showOptions: language === "zh" ? "展开选项" : "Show Options",
    collapseOptions: language === "zh" ? "收起选项" : "Collapse Options",
    choicePrompt: language === "zh"
      ? hasOperationProposalApproval
        ? "批准即可执行；如需调整，请在下方说明具体修改点。"
        : "直接在这里点选即可继续当前回合。"
      : hasOperationProposalApproval
        ? "Approve to run, or describe the specific changes you want below."
        : "Choose an option here to continue the current turn.",
    approvalActionsTitle: language === "zh" ? "只读授权动作" : "Read-only Permission Actions",
    approvalActionsHint: language === "zh"
      ? "这些只会允许读取、搜索和分析，不会直接执行写入修改。"
      : "These only allow reading, searching, and analysis; they do not start write changes.",
    customChoicePlaceholder: language === "zh"
      ? hasOperationProposalApproval ? "说明需要如何调整，或提出其他要求" : "输入你的想法作为选项"
      : hasOperationProposalApproval ? "Describe changes or another request" : "Type your own choice",
    customChoiceSubmit: language === "zh"
      ? hasOperationProposalApproval ? "提交意见" : "确认"
      : hasOperationProposalApproval ? "Submit Feedback" : "Confirm",
    executionConsentTitle: language === "zh" ? "允许开始执行本轮改动？" : "Allow this turn to start making changes?",
    executionConsentHint: language === "zh"
      ? "这是本轮第一次写入或运行命令。确认后，MAIN 将开始执行。"
      : "This is the first write or command in this turn. MAIN will start after confirmation.",
    intentOptionInfo: language === "zh"
      ? "选择后 MAIN 会按这个意图重新处理当前输入。"
      : "Selecting this tells MAIN which intent to use for the current input.",
    replyOptionInfo: language === "zh"
      ? "选择后会把该选项作为用户回复发回当前回合。"
      : "Selecting this sends the option back as your reply for this turn.",
    approveOperationInfo: language === "zh"
      ? "选择此项将批准执行本轮模型提出的全部修改与优化方案。"
      : "Selecting this approves the execution of all proposed code modifications and optimization plans.",
    readonlyOnceInfo: language === "zh"
      ? "只批准这一次只读读取、搜索或分析请求。"
      : "Approves only this read/search/analysis request.",
    readonlySessionInfo: language === "zh"
      ? "本会话后续只读读取、搜索和分析会自动继续。"
      : "Allows later read/search/analysis steps in this session.",
  }), [hasOperationProposalApproval, language]);
  const normalizedCustomReply = customReplyText.replace(/\s+/g, " ").trim();
  const submitCustomReply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!normalizedCustomReply) return;
    const resolvedAction = resolveCustomReplyOptionAction(normalizedCustomReply, replyOptions);
    onSelectReplyOption?.({
      label: normalizedCustomReply,
      value: normalizedCustomReply,
      source: "custom_reply",
      ...(resolvedAction ? { action: resolvedAction } : {}),
    });
    setCustomReplyText("");
  };

  const zh = language === "zh";
  const verification = choiceRequest?.verification;
  const finish = (option: ReplyOption) =>
    isFinishChoice(option.value, !!choiceRequest?.executionBlocker, !!verification);
  const endings = realChoiceOptions.filter(finish).map(option => ({
    value: option.value,
    label: finishChoiceLabel(option.value, option.label, language, !!verification && !!choiceRequest?.optionValues.includes("continue")),
    run: () => onSelectReplyOption?.(option),
  }));
  const stop = <CapsuleStop showLabel={hasOperationProposalApproval || approvalActionOptions.length > 0} language={language} choices={endings}
    onStop={choiceRequest?.executionBlocker && !choiceRequest.questionnaire ? undefined : onCancelTurn} />;
  const questionTitle = choiceRequest?.questionnaire?.title || (verification ? title : copy.chooseToContinue);
  const execution = pendingRunDecision?.kind === "execution_consent";

  return (
    <div
      data-testid="execution-capsule-shell"
      data-run-active={isRunActive ? "true" : "false"}
      data-session-key={resolvedSessionKey || undefined}
      data-turn-id={resolvedTurnId || undefined}
      data-run-id={resolvedRunId || undefined}
      data-request-id={resolvedRequestId || undefined}
      data-task-id={permissionIdentity?.taskId ?? undefined}
      data-presentation-kind={presentation?.kind || undefined}
      data-turn-lifecycle={presentation?.lifecycle || undefined}
      className="execution-capsule-controls"
      style={{ fontSize: Math.max(12, chatFontSize) }}
    >
      {pendingRunDecision ? (
        <section data-testid="execution-capsule-pending-run-decision" className="capsule-stack">
          <h2 className="capsule-title">{execution ? copy.executionConsentTitle : pendingRunDecision.title || title}</h2>
          <p className="capsule-muted">{pendingRunDecision.reason}</p>
          {execution ? (
            <>
              {pendingRunDecision.target && <div className="tool-review-request">
                <div className="tool-review-target">{pendingRunDecision.target}</div>
              </div>}
              <p className="capsule-muted">{copy.executionConsentHint}</p>
            </>
          ) : (pendingRunDecision.options || []).map((option, index) => (
            <button type="button" key={option.id} data-testid={`execution-capsule-intent-option-${option.id}`}
              onClick={() => onResolvePendingRunDecision?.(option.id)} className="capsule-option" title={copy.intentOptionInfo}>
              <span className="capsule-number" data-testid={`execution-capsule-intent-option-badge-${index}`}>{index + 1}.</span>
              <span>{option.label}</span>
            </button>
          ))}
          {execution ? <ApprovalActions language={language} canAutoApprove
            onStop={() => onResolvePendingRunDecision?.("cancel")}
            onAutoApprove={() => onResolvePendingRunDecision?.("approve_thread")}
            onApprove={() => onResolvePendingRunDecision?.("approve_once")} /> :
            <div className="capsule-actions">
              <button type="button" data-action="reject" onClick={() => onResolvePendingRunDecision?.("cancel")}>
                {zh ? "取消本次" : "Cancel"}
              </button>
              {pendingRunDecision.kind === "intent_confirmation" && onDismissPendingRunDecision &&
                <button type="button" onClick={onDismissPendingRunDecision}>{zh ? "收起提示" : "Dismiss prompt"}</button>}
            </div>}
        </section>
      ) : activeReviewTask && permissionIdentity ? (
        <CapsuleToolReview historyControl={reviewHistory} language={language} toolName={reviewToolName} target={reviewTarget} risk={permissionRisk}
          explanation={reviewExplanation} requiresHumanReview={!!permissionApprovalRequiredCapability}
          argument={permissionArgumentDisclosure} sameTarget={sameTarget} onOpenDiff={hasActiveDiffPreview ? onOpenDiff : undefined}
          perCall={requiresPerCallApproval} canAutoApprove={!requiresPerCallApproval && !!onApproveDiffSession}
          rememberRead={permissionRisk === "local_file_read"} onStop={onCancelTurn}
          onReject={() => onRejectDiff?.(permissionIdentity)}
          onApprove={() => onApproveDiffOnce?.(permissionIdentity)}
          onAutoApprove={() => onApproveDiffSession?.(permissionIdentity)} />
      ) : isAwaitingChoice && (
        <section className="capsule-stack" data-testid={choiceOptionsCollapsed ? undefined : "execution-capsule-awaiting-choice"}>
          <div className="capsule-heading">
            <h2 className="capsule-title">{questionTitle}</h2>
            <button className="capsule-fold" type="button" aria-expanded={!choiceOptionsCollapsed}
              aria-label={choiceOptionsCollapsed ? copy.showOptions : copy.collapseOptions}
              title={choiceOptionsCollapsed ? copy.showOptions : copy.collapseOptions}
              data-testid={choiceOptionsCollapsed ? "execution-capsule-show-options" : "execution-capsule-collapse-options"}
              onClick={() => setChoiceOptionsCollapsed(!choiceOptionsCollapsed)}>
              <IconChevronDown aria-hidden="true" className="size-4" />
            </button>
          </div>
          <div className="capsule-stack" hidden={choiceOptionsCollapsed}>
            {choiceRequest?.questionnaire ? (
              <UserQuestionnaireForm key={JSON.stringify(toUserChoiceResolutionIdentity(choiceRequest))}
                request={choiceRequest} language={language} hideTitle disabled={!onSubmitChoiceAnswer || choiceOptionsCollapsed}
                onSubmit={(answer, identity) => onSubmitChoiceAnswer?.(answer, identity)} onCancel={onCancelTurn} />
            ) : <>
              {verification ? <VerificationDetails language={language} verification={verification} canFinish={!!endings.length} /> :
                (choiceRequest?.question || hasOperationProposalApproval) &&
                <p className="capsule-muted">{choiceRequest?.question || copy.choicePrompt}</p>}
              {tabGroups ? <>
                <div className="capsule-tabs">
                  {tabGroups.map((group, idx) => (
                    <button key={group.cleanCategory} type="button" aria-pressed={activeTabIdx === idx} onClick={() => setActiveTabIdx(idx)}>
                      {group.cleanCategory}{(tabSelections[group.cleanCategory]?.length || tabWriteIns[group.cleanCategory]?.trim()) ? " ✓" : ""}
                    </button>
                  ))}
                </div>
                {tabGroups[activeTabIdx] && (() => {
                  const group = tabGroups[activeTabIdx];
                  const key = group.cleanCategory;
                  const values = tabSelections[key] || [];
                  return <>
                    {group.options.map((option, i) => (
                      <label key={i} className="capsule-option">
                        <input type={group.isMulti ? "checkbox" : "radio"} checked={values.includes(option.value)}
                          onChange={() => setTabSelections(prev => ({ ...prev, [key]: !group.isMulti ? [option.value] :
                            values.includes(option.value) ? values.filter(v => v !== option.value) : [...values, option.value] }))} />
                        <span>{renderFormattedLabel(option.label)}</span>
                      </label>
                    ))}
                    <input className="capsule-field" aria-label={zh ? "其他" : "Other"} value={tabWriteIns[key] || ""}
                      placeholder={copy.customChoicePlaceholder} onChange={e => setTabWriteIns({ ...tabWriteIns, [key]: e.target.value })} />
                  </>;
                })()}
                <div className="capsule-actions">{stop}
                  <button onClick={handleTabbedSubmit} type="button" className="theme-plan-primary">{zh ? "提交选择" : "Submit Answers"}</button>
                </div>
              </> : <>
                {!verification && realChoiceOptions.map((option, index) => !finish(option) && (
                  <button key={index} type="button" data-testid={`execution-capsule-reply-option-${index}`}
                    onClick={() => onSelectReplyOption?.(option)} className="capsule-option"
                    data-action={option.action === "cancel_operation" ? "reject" : undefined}
                    title={option.action === "approve_operation_once" ? copy.approveOperationInfo : copy.replyOptionInfo}>
                    <span className="capsule-number" data-testid={`execution-capsule-reply-option-badge-${index}`}>{index + 1}.</span>
                    <span>{renderFormattedLabel(getDisplayReplyOptionLabel(option, language))}</span>
                    {option.action === "approve_operation_once" && <IconInfo className="size-4" />}
                  </button>
                ))}
                {approvalActionOptions.length > 0 && (
                  <div data-testid="execution-capsule-approval-actions" className="capsule-stack">
                    <strong>{copy.approvalActionsTitle}</strong>
                    <p className="capsule-muted">{copy.approvalActionsHint}</p>
                    {approvalActionOptions.map((option, index) => (
                      <button type="button" key={index} data-testid={`execution-capsule-approval-option-${index}`}
                        onClick={() => onSelectReplyOption?.(option)} className="capsule-option"
                        title={option.action === "allow_readonly_session" ? copy.readonlySessionInfo : copy.readonlyOnceInfo}>
                        <span>{renderFormattedLabel(getDisplayReplyOptionLabel(option, language))}</span>
                        <IconInfo className="size-4" />
                      </button>
                    ))}
                  </div>
                )}
                <form className="capsule-stack" onSubmit={submitCustomReply}
                  data-testid={allowCustomReply ? "execution-capsule-custom-reply-row" : undefined}>
                  {allowCustomReply && <label className="capsule-write">
                    <span className="capsule-number" data-testid="execution-capsule-custom-reply-badge">{realChoiceOptions.filter(o => !finish(o)).length + 1}.</span>
                    <input data-testid="execution-capsule-custom-reply-input" className="capsule-field" value={customReplyText}
                      onChange={event => setCustomReplyText(event.target.value)} aria-label={copy.customChoicePlaceholder}
                      placeholder={copy.customChoicePlaceholder} />
                  </label>}
                  <div className="capsule-actions">
                    {stop}
                    {verification && realChoiceOptions.map((option, index) => !finish(option) && (
                      <button type="button" className="theme-plan-primary" key={index}
                        data-testid={`execution-capsule-reply-option-${index}`} onClick={() => onSelectReplyOption?.(option)}>
                        {getDisplayReplyOptionLabel(option, language)}
                      </button>
                    ))}
                    {allowCustomReply && <button type="submit" data-testid="execution-capsule-custom-reply-submit"
                      disabled={!normalizedCustomReply || !onSelectReplyOption} className="theme-plan-primary">{copy.customChoiceSubmit}</button>}
                  </div>
                </form>
              </>}
            </>}
          </div>
        </section>
      )}
    </div>
  );
});

export default ExecutionCapsule;
