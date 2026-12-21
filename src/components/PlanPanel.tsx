import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import DocumentReader from "./DocumentReader";
import PlanDocumentCard from "./PlanDocumentCard";
import { readPlanDocument } from "../lib/ipc";
import { samePlanDocumentRef, type PlanDocumentRef } from "../lib/planDocuments";
import { formatSavedPlanDraftForDisplay, type PlanDraftRecord } from "../lib/planDrafts";
import { IconCheck, IconChevronDown, IconChevronRight, IconClose, IconFileText, IconSave } from "./Icons";
import { buildPlanTaskEvidenceAudit, canonicalizePlanArtifactPath, extractPlanTasks, isPlanConversationTurn, isPlanTaskAwaitingBrowserValidation, isPlanTaskAwaitingExternalValidation, isPlanTaskTrustedComplete, type ConversationTurn, type PlanArtifact, type PlanExecutionEvidenceEntry, type PlanStage, type PlanTask } from "../lib/workflowModels";
import {
  resolvePlanPresentationBehavior,
  resolveTurnPresentationLifecycle,
  type TurnPresentationModel,
} from "../lib/turnPresentation";
import { buildTypedPlanApprovalIdentity } from "../lib/planApprovalIdentity";
import { RUNTIME_V2_PLAN_ARTIFACT_PATH, type RuntimeV2PlanPanelProjection } from "../lib/runtime-v2";
import type { RuntimeV2PlanProgressPresentation } from "../lib/runtime-v2/planProgressPresentation";
import "./PlanPanel.css";

interface PlanPanelProps {
  presentation?: TurnPresentationModel;
  runtimeV2Review?: RuntimeV2PlanPanelProjection | null;
  runtimeV2Progress?: RuntimeV2PlanProgressPresentation | null;
  artifacts: PlanArtifact[];
  tasks: PlanTask[];
  evidenceLedger?: PlanExecutionEvidenceEntry[];
  stage: PlanStage;
  isAwaitingApproval: boolean;
  isAwaitingInput?: boolean;
  canApproveExecution: boolean;
  canContinuePlanning?: boolean;
  canResumeExecution?: boolean;
  isTemporaryWorkspace?: boolean;
  isApproved: boolean;
  language?: "zh" | "en";
  turns: ConversationTurn[];
  fallbackPreview?: string;
  fallbackTitle?: string;
  onDeletePlanFiles?: () => void;
  onDeleteBrowserValidationFiles?: () => void;
  onContinuePlanning?: () => void;
  onResumeExecution?: () => void;
  onContinueApprovedWorkPlan?: () => Promise<boolean>;
  onReviseApprovedWorkPlan?: () => Promise<boolean>;
  continuationIssues?: readonly string[];
  executionRepair?: import("../lib/runtime-v2/unityCompilation").ApprovedPlanExecutionRepair;
  onSaveDocument?: (document: { title: string; suggestedFileName: string; content: string; sourcePath?: string }) => Promise<boolean> | boolean;
  onClose: () => void;
}

const COPY = {
  zh: {
    workspaceTitle: "计划",
    previewTitle: "方案预览",
    draftPreview: "候选草稿",
    draftPreviewHint: "尚未形成通过校验的正式计划",
    pendingApproval: "待审批",
    awaitingChoice: "待选择",
    actionRequired: "待处理",
    paused: "已暂停",
    stopped: "未执行",
    failed: "失败",
    taskProgress: "任务进度",
    changeProgress: "修改进度",
    requiredValidations: "必需验证",
    runtimeStep: {
      applied: "改动已写入",
      ready: "待执行",
      dependency_blocked: "等待前置步骤",
      preserve: "保留项",
    },
    runtimeValidation: { passed: "通过", pending: "待验证", failed: "失败" },
    runtimeStage: {
      executing: "执行中",
      validating: "验证中",
      paused: "已暂停",
      success: "已完成",
      partial: "部分完成",
      blocked: "已受阻",
      error: "失败",
      canceled: "已取消",
    },
    retained: "保留记录",
    completed: "完成",
    inProgress: "进行中",
    missingEvidence: "待验证",
    autoValidation: "自动验证",
    userValidation: "待用户验证",
    pending: "待办",
    deletePlanFiles: "删除计划文件",
    deleteBrowserValidationFiles: "清理验证截图",
    continuePlanning: "继续生成正式计划",
    resumeExecution: "继续执行剩余任务",
    continueApprovedPlan: "继续完成",
    continuingApprovedPlan: "正在继续执行…",
    continueApprovedPlanFailed: "无法继续执行当前计划，请重试。",
    reviseApprovedPlan: "复核并修订",
    revisingApprovedPlan: "正在开启计划复核…",
    reviseApprovedPlanFailed: "无法开启计划复核，请重试。",
    continuationIssueHeading: "以下路径与已批准计划的记录不一致，请先复核。",
    saveDocument: "保存当前文档",
    savingDocument: "保存中...",
    savedDocument: "已保存",
    saveFailed: "保存失败",
    waitingChoiceHint: "请在聊天区选择下一步。",
    emptyHint: "暂时没有计划正文。",
    temporaryWorkspaceHint: "临时计划。使用右上角的保存按钮导出。",
    documentPicker: "计划文档",
    stage: {
      idle: "待生成",
      plan: "计划阶段",
      requirements: "需求阶段",
      design: "历史计划",
      tasks: "任务阶段",
      bugfix: "修复阶段",
      ready_to_execute: "等待执行",
      executing: "执行中",
      completed: "已完成",
    } as Record<PlanStage, string>,
  },
  en: {
    workspaceTitle: "Plan",
    previewTitle: "Plan Preview",
    draftPreview: "Candidate Draft",
    draftPreviewHint: "A validated plan artifact has not been created yet",
    pendingApproval: "Awaiting Approval",
    awaitingChoice: "Awaiting Choice",
    actionRequired: "Action Required",
    paused: "Paused",
    stopped: "No Action",
    failed: "Failed",
    taskProgress: "Task Progress",
    changeProgress: "Change Progress",
    requiredValidations: "Required Validation",
    runtimeStep: {
      applied: "Applied",
      ready: "Pending",
      dependency_blocked: "Waiting for Dependencies",
      preserve: "Preserve",
    },
    runtimeValidation: { passed: "Passed", pending: "Pending", failed: "Failed" },
    runtimeStage: {
      executing: "Executing",
      validating: "Validating",
      paused: "Paused",
      success: "Completed",
      partial: "Partially Completed",
      blocked: "Blocked",
      error: "Failed",
      canceled: "Canceled",
    },
    retained: "Retained",
    completed: "Done",
    inProgress: "In Progress",
    missingEvidence: "Needs Evidence",
    autoValidation: "Auto Validation",
    userValidation: "User Validation",
    pending: "Pending",
    deletePlanFiles: "Delete Plan Files",
    deleteBrowserValidationFiles: "Clear Validation Shots",
    continuePlanning: "Continue Planning",
    resumeExecution: "Resume Execution",
    continueApprovedPlan: "Continue Plan",
    continuingApprovedPlan: "Continuing…",
    continueApprovedPlanFailed: "Could not continue this plan. Try again.",
    reviseApprovedPlan: "Review and Revise",
    revisingApprovedPlan: "Opening Plan Review…",
    reviseApprovedPlanFailed: "Could not open plan review. Try again.",
    continuationIssueHeading: "These paths differ from the approved plan. Review them before continuing.",
    saveDocument: "Save Current Doc",
    savingDocument: "Saving...",
    savedDocument: "Saved",
    saveFailed: "Save Failed",
    waitingChoiceHint: "Choose the next step in chat.",
    emptyHint: "No plan document yet.",
    temporaryWorkspaceHint: "Temporary plan. Use the save button to export it.",
    documentPicker: "Plan documents",
    stage: {
      idle: "Idle",
      plan: "Plan",
      requirements: "Requirements",
      design: "Legacy Plan",
      tasks: "Tasks",
      bugfix: "Bugfix",
      ready_to_execute: "Ready To Execute",
      executing: "Executing",
      completed: "Completed",
    } as Record<PlanStage, string>,
  },
} as const;

function getStageTone(stage: PlanStage): string {
  switch (stage) {
    case "ready_to_execute":
      return "waiting";
    case "executing":
      return "active";
    case "completed":
      return "complete";
    case "bugfix":
      return "error";
    default:
      return "neutral";
  }
}

const RUNTIME_V2_STAGE_TONE = {
  executing: "executing",
  validating: "executing",
  paused: "ready_to_execute",
  success: "completed",
  partial: "ready_to_execute",
  blocked: "ready_to_execute",
  error: "bugfix",
  canceled: "design",
} as const;

export function PlanPanelToolbar({ language, title, status, statusTone, children, onClose }: {
  language: "zh" | "en";
  title?: string;
  status?: string;
  statusTone?: string;
  children?: ReactNode;
  onClose: () => void;
}) {
  const closeLabel = language === "zh" ? "关闭右侧面板" : "Close right panel";
  return (
    <header className="plan-panel-toolbar">
      <IconFileText aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--surface-text-muted)]" />
      <h2 data-testid="plan-panel-heading" title={title}>{title || COPY[language].workspaceTitle}</h2>
      {status && <span data-testid="plan-stage-badge" data-tone={statusTone} className="plan-panel-status">{status}</span>}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {children}
        <button type="button" data-testid="right-panel-close" aria-label={closeLabel} title={closeLabel} onClick={onClose} className="plan-panel-icon-button">
          <IconClose aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
}

export function VersionedPlanPanel({ reference, draft, language, inlineMarkdown, onClose, ...controls }: {
  reference: PlanDocumentRef;
  draft: PlanDraftRecord | null;
  language: "zh" | "en";
  inlineMarkdown?: string;
  onClose: () => void;
  onCompleteValidation?: (supplement?: string) => Promise<boolean>;
  continuationDisabled: boolean;
}) {
  const zh = language === "zh";
  // A restored turn may have only the saved reference. Never substitute a different revision.
  const [loaded, setLoaded] = useState<string | null>();
  useEffect(() => {
    if (inlineMarkdown) return;
    let canceled = false;
    readPlanDocument(reference).then(result => {
      if (!canceled) setLoaded(samePlanDocumentRef(result, reference) && result.markdown ? result.markdown : null);
    }).catch(() => { if (!canceled) setLoaded(null); });
    return () => { canceled = true; };
  }, [reference, inlineMarkdown]);
  const markdown = inlineMarkdown || loaded || "";
  const content = draft ? formatSavedPlanDraftForDisplay(markdown, draft) : markdown;
  return (
    <div data-testid="versioned-plan-panel" className="plan-panel-versioned flex h-full min-h-0 flex-col">
      <DocumentReader kind="plan" title={reference.title} subtitle={`v${reference.revision}`} text={content} zh={zh}
        path={reference.path} sourceId={`plan-panel:${reference.documentId}:${reference.revision}`}
        toolbar={actions => <PlanPanelToolbar language={language} onClose={onClose}>{actions}</PlanPanelToolbar>}>
        <PlanDocumentCard reference={reference} draft={draft} language={language} inline {...controls} />
        {!markdown && (loaded === null
          ? <p role="alert" className="plan-panel-note">{zh ? "无法读取此版本文档，请检查文件是否被移动或修改。" : "Could not read this document revision. Check whether its file was moved or changed."}</p>
          : <p role="status" className="plan-panel-note">{zh ? "读取中…" : "Loading…"}</p>)}
      </DocumentReader>
    </div>
  );
}

export default function PlanPanel({
  presentation,
  runtimeV2Review = null,
  runtimeV2Progress = null,
  artifacts,
  tasks,
  evidenceLedger = [],
  stage,
  isAwaitingApproval,
  isAwaitingInput = false,
  canApproveExecution,
  canContinuePlanning = false,
  canResumeExecution = false,
  isTemporaryWorkspace = false,
  isApproved,
  language = "zh",
  turns,
  fallbackPreview = "",
  fallbackTitle,
  onDeletePlanFiles,
  onDeleteBrowserValidationFiles,
  onContinuePlanning,
  onResumeExecution,
  onContinueApprovedWorkPlan,
  onReviseApprovedWorkPlan,
  continuationIssues = [],
  executionRepair,
  onSaveDocument,
  onClose,
}: PlanPanelProps) {
  const copy = COPY[language];
  const runtimeV2Artifact = useMemo(() => runtimeV2Review
    ? {
        kind: "plan" as const,
        path: RUNTIME_V2_PLAN_ARTIFACT_PATH,
        title: runtimeV2Review.title,
        content: runtimeV2Review.markdown,
        revision: runtimeV2Review.authority.revision,
      }
    : null, [runtimeV2Review]);
  const [activeArtifactPath, setActiveArtifactPath] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [expandedProgressKey, setExpandedProgressKey] = useState<string | null>(null);
  const [planAction, setPlanAction] = useState<{
    key: string; kind: "continue" | "revise"; status: "pending" | "error";
  } | null>(null);
  const progressDetailsId = useId();
  const previewMarkdown = fallbackPreview.trim();
  const hasReviewablePlanArtifact = useMemo(
    () => !!runtimeV2Review || !!buildTypedPlanApprovalIdentity(artifacts),
    [artifacts, runtimeV2Review],
  );
  const displayArtifacts = useMemo(
    () => runtimeV2Artifact
      ? [runtimeV2Artifact]
      : (hasReviewablePlanArtifact || !previewMarkdown ? artifacts : []),
    [artifacts, hasReviewablePlanArtifact, previewMarkdown, runtimeV2Artifact],
  );

  useEffect(() => {
    if (activeArtifactPath && !displayArtifacts.some((artifact) => artifact.path === activeArtifactPath)) {
      setActiveArtifactPath("");
    }
  }, [displayArtifacts, activeArtifactPath]);

  useEffect(() => setActiveArtifactPath(""), [presentation?.turnId, presentation?.requestId]);

  const activeArtifact = displayArtifacts.find((artifact) => artifact.path === activeArtifactPath) ||
    displayArtifacts.find((artifact) => artifact.kind === "plan") ||
    displayArtifacts.find((artifact) => canonicalizePlanArtifactPath(artifact.path) === RUNTIME_V2_PLAN_ARTIFACT_PATH) ||
    displayArtifacts[displayArtifacts.length - 1];
  useEffect(() => {
    setSaveState("idle");
  }, [activeArtifact?.path, activeArtifact?.revision, fallbackPreview, fallbackTitle]);
  const isCandidateOnly = !hasReviewablePlanArtifact && previewMarkdown.length > 0;
  const displayTasks = useMemo(
    () => runtimeV2Review ? [] : tasks.length > 0 ? tasks : extractPlanTasks(previewMarkdown),
    [tasks, previewMarkdown, runtimeV2Review],
  );
  const taskAudit = useMemo(
    () => buildPlanTaskEvidenceAudit({ tasks: displayTasks, evidenceLedger }),
    [displayTasks, evidenceLedger],
  );
  const firstReadyStepId = runtimeV2Progress?.status === "executing"
    ? runtimeV2Progress.steps.find((s) => s.status === "ready")?.id ?? null
    : null;
  const progressRows = runtimeV2Progress
    ? runtimeV2Progress.steps.map((step) => ({
      id: step.id,
      text: step.title,
      label: copy.runtimeStep[step.status],
      requirementRef: step.id,
      dependsOnIds: step.dependsOnIds,
      retained: false,
      complete: step.status === "applied",
      active: firstReadyStepId !== null && step.id === firstReadyStepId,
    }))
    : taskAudit.tasks.map((task) => {
      const complete = isPlanTaskTrustedComplete(task);
      const active = task.status === "in_progress";
      return {
        id: task.id,
        text: task.text,
        requirementRef: task.requirementRef,
        dependsOnIds: undefined as readonly string[] | undefined,
        retained: task.retained,
        complete,
        active,
        label: complete ? copy.completed
          : isPlanTaskAwaitingExternalValidation(task) ? copy.userValidation
          : isPlanTaskAwaitingBrowserValidation(task) ? copy.autoValidation
          : task.claimedStatus === "completed" && task.evidenceStatus !== "satisfied" ? copy.missingEvidence
          : active ? copy.inProgress : copy.pending,
      };
    });
  const totalCount = runtimeV2Progress?.totalCount ?? taskAudit.totalCount;
  const doneCount = runtimeV2Progress?.completedCount ?? taskAudit.completedCount;
  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
  const activeTurn = (
    presentation?.turnId
      ? turns.find((turn) => turn.id === presentation.turnId)
      : null
  ) || [...turns].reverse().find((turn) => isPlanConversationTurn(turn)) || turns[turns.length - 1];
  const showTaskProgress = !!runtimeV2Progress ||
    ((isApproved || stage === "executing" || stage === "completed") && progressRows.length > 0);
  const progressKey = JSON.stringify([
    activeTurn?.id, runtimeV2Review?.authority ?? [activeArtifact?.path, activeArtifact?.revision],
  ]);
  const progressExpanded = expandedProgressKey === progressKey;
  const currentPlanAction = planAction?.key === progressKey ? planAction : null;
  const validationRows = runtimeV2Progress?.requiredValidations ?? [];
  const passedValidationCount = validationRows.filter((validation) => validation.status === "passed").length;
  const hasFailedValidation = validationRows.some((validation) => validation.status === "failed");
  const handleApprovedPlanAction = async (kind: "continue" | "revise", action: () => Promise<boolean>) => {
    if (currentPlanAction?.status === "pending") return;
    setPlanAction({ key: progressKey, kind, status: "pending" });
    let accepted = false;
    try {
      accepted = await action();
    } catch (error) {
      console.error("[PlanPanel] approved plan action failed", error);
    }
    setPlanAction((current) => current?.key !== progressKey
      ? current
      : accepted ? null : { key: progressKey, kind, status: "error" });
  };
  const legacyLifecycle = resolveTurnPresentationLifecycle(
    isAwaitingApproval
      ? "awaiting_approval"
      : isAwaitingInput
      ? "awaiting_input"
      : canContinuePlanning || canResumeExecution
      ? "paused"
      : stage === "completed"
      ? "done"
      : stage === "executing"
      ? "executing"
      : "planning",
  );
  const presentationBehavior = resolvePlanPresentationBehavior({
    lifecycle: presentation?.lifecycle || legacyLifecycle,
    actionKind: presentation?.actionKind || (
      !presentation && isAwaitingApproval
        ? "plan_review"
        : !presentation && isAwaitingInput
        ? "user_choice"
        : undefined
    ),
    canApproveExecution,
    canContinuePlanning,
    canResumeExecution,
  });
  const stageLabel = runtimeV2Progress
    ? copy.runtimeStage[runtimeV2Progress.status]
    : presentationBehavior.mode === "review"
    ? copy.pendingApproval
    : presentationBehavior.mode === "choice"
    ? copy.awaitingChoice
    : presentationBehavior.mode === "action_required"
    ? copy.actionRequired
    : isCandidateOnly
    ? copy.draftPreview
    : presentationBehavior.mode === "resumable"
    ? copy.paused
    : presentationBehavior.mode === "success"
    ? copy.stage.completed
    : presentationBehavior.mode === "no_action"
    ? copy.stopped
    : presentationBehavior.mode === "failed"
    ? copy.failed
    : copy.stage[stage];
  const stageTone = runtimeV2Progress
    ? getStageTone(RUNTIME_V2_STAGE_TONE[runtimeV2Progress.status])
    : presentationBehavior.mode === "failed"
    ? getStageTone("bugfix")
    : presentationBehavior.mode === "success"
    ? getStageTone("completed")
    : presentationBehavior.mode === "review" ||
      presentationBehavior.mode === "choice" ||
      presentationBehavior.mode === "action_required" ||
      presentationBehavior.mode === "resumable"
    ? getStageTone("ready_to_execute")
    : presentationBehavior.mode === "no_action" || (stage === "idle" && previewMarkdown)
    ? getStageTone("design")
    : getStageTone(stage);

  const currentDocument = activeArtifact
    ? {
        title: activeArtifact.title,
        suggestedFileName: activeArtifact.path.split("/").pop() || `${activeArtifact.title}.md`,
        content: activeArtifact.content,
        sourcePath: activeArtifact.path,
      }
    : previewMarkdown
    ? {
        title: fallbackTitle || activeTurn?.title || copy.previewTitle,
        suggestedFileName: `${(fallbackTitle || activeTurn?.title || copy.previewTitle)
          .replace(/[\\/:*?"<>|]+/g, "-")
          .replace(/\s+/g, "-")
          .toLowerCase() || "plan-preview"}.md`,
        content: previewMarkdown,
      }
    : null;

  const handleSaveDocument = async () => {
    if (!currentDocument || !onSaveDocument) return;
    setSaveState("saving");
    try {
      const saved = await onSaveDocument(currentDocument);
      setSaveState(saved ? "saved" : "idle");
    } catch (error) {
      console.error("[PlanPanel] failed to save document:", error);
      setSaveState("error");
    }
  };

  const saveButtonLabel =
    saveState === "saving"
      ? copy.savingDocument
      : saveState === "saved"
      ? copy.savedDocument
      : saveState === "error"
      ? copy.saveFailed
      : copy.saveDocument;

  const resumeExecution = presentationBehavior.showResumeExecution && onResumeExecution;
  const continuePlanning = presentationBehavior.showContinuePlanning && onContinuePlanning;
  const clearPlanFiles = presentationBehavior.mode !== "review" && !resumeExecution && !isApproved && artifacts.length > 0 && onDeletePlanFiles;
  const clearValidationFiles = !resumeExecution && isApproved && onDeleteBrowserValidationFiles;

  return (
    <div
      data-testid="plan-review-panel"
      data-turn-id={presentation?.turnId}
      data-run-id={presentation?.runId}
      data-request-id={presentation?.requestId}
      data-turn-lifecycle={presentation?.lifecycle}
      data-action-kind={presentation?.actionKind}
      data-plan-presentation={presentationBehavior.mode}
      data-plan-document-kind={runtimeV2Review ? "runtime_v2" : hasReviewablePlanArtifact ? "artifact" : isCandidateOnly ? "candidate" : "empty"}
      className="plan-review-panel flex h-full min-h-0 flex-col"
    >
      <DocumentReader kind="plan" key={progressKey} zh={language === "zh"}
        title={currentDocument?.title || copy.workspaceTitle} subtitle={stageLabel} text={currentDocument?.content || ""}
        toolbar={actions => (
          <PlanPanelToolbar language={language} title={runtimeV2Review?.title} status={stageLabel} statusTone={stageTone} onClose={onClose}>
            {actions}
            {currentDocument && onSaveDocument && (
              <button
                type="button"
                data-testid="plan-save-button"
                data-save-state={saveState}
                onClick={() => void handleSaveDocument()}
                disabled={saveState === "saving"}
                title={saveButtonLabel}
                aria-label={saveButtonLabel}
                className="plan-panel-icon-button"
              >
                {saveState === "saved" ? <IconCheck aria-hidden="true" className="h-4 w-4" /> : <IconSave aria-hidden="true" className="h-4 w-4" />}
              </button>
            )}
          </PlanPanelToolbar>
        )}
      >
        {isCandidateOnly && <p className="plan-panel-note">{copy.draftPreviewHint}</p>}
        {isTemporaryWorkspace && currentDocument && onSaveDocument && <p className="plan-panel-note">{copy.temporaryWorkspaceHint}</p>}
        {showTaskProgress && (
          <div data-testid="plan-task-progress" className="rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-1)] p-3">
            <button
              type="button"
              data-testid="plan-task-progress-toggle"
              aria-expanded={progressExpanded}
              aria-controls={progressDetailsId}
              onClick={() => setExpandedProgressKey(progressExpanded ? null : progressKey)}
              className="flex w-full min-w-0 flex-wrap items-center gap-1.5 rounded text-left text-[11px] text-[var(--surface-text-muted)] hover:text-[var(--surface-text-strong)]"
            >
              {progressExpanded
                ? <IconChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                : <IconChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{runtimeV2Progress ? copy.changeProgress : copy.taskProgress}</span>
              {totalCount > 0 && <span className="shrink-0 tabular-nums">{doneCount}/{totalCount}</span>}
              {validationRows.length > 0 && (
                <span className="shrink-0 tabular-nums">
                  {copy.requiredValidations} {passedValidationCount}/{validationRows.length}
                  {hasFailedValidation ? ` · ${copy.runtimeValidation.failed}` : ""}
                </span>
              )}
            </button>
            {runtimeV2Progress?.compilation && (
              <div data-testid="plan-compilation-status" className="mt-1 text-[11px] text-[var(--surface-text-muted)]">
                {language === "zh" ? "引擎编译" : "Editor compilation"} · {runtimeV2Progress.compilation === "not_applicable"
                  ? language === "zh" ? "当前目录不适用 Unity 编译检查" : "Not applicable to this directory"
                  : runtimeV2Progress.compilation === "unavailable"
                    ? language === "zh" ? "未取得结果" : "Unavailable"
                    : copy.runtimeValidation[runtimeV2Progress.compilation]}
              </div>
            )}
            {(runtimeV2Progress?.unresolvedFindingsCount ?? 0) > 0 && (
              <div data-testid="plan-unresolved-findings" className="plan-panel-warning mt-1 text-[11px]">
                {language === "zh"
                  ? `未解决审查发现 · ${runtimeV2Progress?.unresolvedFindingsCount}`
                  : `Unresolved review findings · ${runtimeV2Progress?.unresolvedFindingsCount}`}
              </div>
            )}
            {totalCount > 0 && (
              <div
                role="progressbar"
                aria-label={runtimeV2Progress ? copy.changeProgress : copy.taskProgress}
                aria-valuemin={0}
                aria-valuemax={totalCount}
                aria-valuenow={doneCount}
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--surface-3)]"
              >
                <div
                  className="theme-plan-progress h-full rounded-full transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            )}
            <div id={progressDetailsId} hidden={!progressExpanded} data-testid="plan-task-progress-details">
              {progressExpanded && <div className="mt-3 space-y-2">
                {progressRows.map((task) => (
                  <div
                    key={task.id}
                    data-testid="plan-task-row"
                    className="flex items-start gap-2 rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] px-3 py-2"
                  >
                    <span
                      className={`mt-[2px] h-4 w-4 shrink-0 rounded-full border flex items-center justify-center ${
                        task.complete
                          ? "plan-progress-complete"
                          : task.active
                          ? "border-[var(--accent)] bg-[var(--accent)]"
                          : "border-[var(--surface-border)] bg-transparent"
                      }`}
                    >
                      {task.complete && (
                        <svg className="h-2.5 w-2.5" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.5 6L5 8.5L9.5 3.5" />
                        </svg>
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-[12px] leading-relaxed text-[var(--surface-text)]">{task.text}</div>
                      {(task.requirementRef || task.retained || (task.dependsOnIds && task.dependsOnIds.length > 0)) && (
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          {task.requirementRef && (
                            <span className="text-[10px] text-[var(--surface-text-muted)]">{task.requirementRef}</span>
                          )}
                          {task.dependsOnIds && task.dependsOnIds.length > 0 && (
                            <span
                              data-testid="plan-task-deps"
                              className="rounded border border-[var(--surface-border-soft)] bg-[var(--surface-1)] px-1.5 py-0.5 text-[10px] text-[var(--surface-text-muted)]"
                            >
                              {language === "zh"
                                ? `前置: ${task.dependsOnIds.join(", ")}`
                                : `Depends on: ${task.dependsOnIds.join(", ")}`}
                            </span>
                          )}
                          {task.retained && (
                            <span className="plan-panel-warning text-[10px]">
                              {copy.retained}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <div data-testid="plan-task-status" className="shrink-0 max-w-[40%] break-words text-right text-[10px] text-[var(--surface-text-muted)]">
                      {task.label}
                    </div>
                  </div>
                ))}
              </div>}
              {progressExpanded && validationRows.length > 0 && (
                <div data-testid="plan-required-validations" className="mt-3 space-y-2">
                  <div className="text-[11px] text-[var(--surface-text-muted)]">{copy.requiredValidations}</div>
                  {validationRows.map((validation) => (
                    <div key={validation.id} data-testid="plan-validation-row" className="flex items-start gap-2 rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] px-3 py-2">
                      <span className="shrink-0 text-[10px] text-[var(--surface-text-muted)]">{validation.id}</span>
                      <span className="min-w-0 flex-1 break-words text-[12px] text-[var(--surface-text)]">{validation.description}</span>
                      <span className="shrink-0 text-[10px] text-[var(--surface-text-muted)]">{copy.runtimeValidation[validation.status]}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
        {continuationIssues.length > 0 && (
          <div data-testid="approved-work-plan-issues" className="rounded-lg border border-[var(--surface-border)] px-3 py-2 text-[11px] text-[var(--surface-text)]">
            <p>{copy.continuationIssueHeading}</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {continuationIssues.map((path) => (
                <li key={path}><code className="[overflow-wrap:anywhere]">{path}</code></li>
              ))}
            </ul>
          </div>
        )}
        {executionRepair && (
          <div data-testid="approved-work-plan-repair" className="rounded-lg border border-[var(--surface-border)] px-3 py-2 text-[11px] text-[var(--surface-text)]">
            <p>{executionRepair.kind === "compiler_scope"
              ? language === "zh" ? "编译修复需要复核文件操作。" : "Review the file operation needed to fix compilation."
              : language === "zh" ? "当前工程已打开，请复核在线 PlayMode 验收方式。" : "The project is open. Review the connected Editor PlayMode route."}</p>
            <code className="mt-1 block [overflow-wrap:anywhere]">{executionRepair.target}</code>
          </div>
        )}
        {(onContinueApprovedWorkPlan || onReviseApprovedWorkPlan || currentPlanAction?.status === "error") && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              {onContinueApprovedWorkPlan && (
                <button
                  type="button"
                  data-testid="continue-approved-work-plan"
                  disabled={currentPlanAction?.status === "pending"}
                  onClick={() => void handleApprovedPlanAction("continue", onContinueApprovedWorkPlan)}
                  className="plan-panel-button plan-panel-primary"
                >
                  {currentPlanAction?.status === "pending" && currentPlanAction.kind === "continue"
                    ? copy.continuingApprovedPlan : copy.continueApprovedPlan}
                </button>
              )}
              {onReviseApprovedWorkPlan && (
                <button
                  type="button"
                  data-testid="revise-approved-work-plan"
                  disabled={currentPlanAction?.status === "pending"}
                  onClick={() => void handleApprovedPlanAction("revise", onReviseApprovedWorkPlan)}
                  className="plan-panel-button plan-panel-primary"
                >
                  {currentPlanAction?.status === "pending" && currentPlanAction.kind === "revise"
                    ? copy.revisingApprovedPlan : copy.reviseApprovedPlan}
                </button>
              )}
            </div>
            {currentPlanAction?.status === "error" && (
              <div role="status" className="text-[11px] text-[var(--surface-text-muted)]">
                {currentPlanAction.kind === "continue" ? copy.continueApprovedPlanFailed : copy.reviseApprovedPlanFailed}
              </div>
            )}
          </div>
        )}

        {displayArtifacts.length > 1 && (
          <div role="group" aria-label={copy.documentPicker} className="flex flex-wrap gap-1.5">
            {displayArtifacts.map((artifact) => (
              <button
                key={artifact.path}
                type="button"
                aria-pressed={artifact.path === activeArtifact?.path}
                onClick={() => setActiveArtifactPath(artifact.path)}
                className="plan-panel-button min-w-0 max-w-full"
              >
                <span className="truncate" title={artifact.title}>{artifact.title}</span>
              </button>
            ))}
          </div>
        )}
        {!currentDocument?.content && (
          <p className="plan-panel-note">{presentationBehavior.showChoiceCheckpoint ? copy.waitingChoiceHint : copy.emptyHint}</p>
        )}
      </DocumentReader>

      {(clearPlanFiles || clearValidationFiles || resumeExecution || continuePlanning) && (
        <footer className="plan-panel-footer">
          {clearPlanFiles && <button type="button" onClick={clearPlanFiles} className="plan-panel-button">{copy.deletePlanFiles}</button>}
          {clearValidationFiles && <button type="button" onClick={clearValidationFiles} className="plan-panel-button">{copy.deleteBrowserValidationFiles}</button>}
          {continuePlanning && <button type="button" onClick={continuePlanning} className="plan-panel-button plan-panel-primary">{copy.continuePlanning}</button>}
          {resumeExecution && (
            <button type="button" data-testid="plan-resume-button" onClick={resumeExecution} className="plan-panel-button plan-panel-primary">
              {copy.resumeExecution}
            </button>
          )}
        </footer>
      )}
    </div>
  );
}
