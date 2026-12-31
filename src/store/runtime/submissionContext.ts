import { isStandaloneChatArtifact, semanticOperationKind, explicitShellRequest, inferCommandDirective, isEditorDiagnosticRepairRequest, looksLikeExplicitWorkspaceMutationRequest, type CommandDirective, type ResolvedRunIntent, type SemanticTaskIntent } from "../../lib/runIntent";
import type { RuntimeV2CompletionRequirement } from "../../lib/runtime/contracts";
import {
  requestedRuntimeV2NetworkRead,
  requestedRuntimeV2SelfControlOperation,
} from "../../lib/runtime/completionRequirement";
import { normalizeTurnApprovalCapabilities, normalizeTurnCapabilityRestrictions, type TurnCapability } from "../../lib/turnCapabilities";
import { hasExplicitExecutableSkill, type SkillCatalogSnapshot } from "../../lib/agentSkills";
import { explicitWriteDirectory } from "../../lib/runtime/userWriteDirectory";
import { decodeSkillDraft } from "../../lib/skillMentions";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import type { ProjectBaselineContext } from "../../lib/projectBaseline";
import { documentTargetsMatchRequest } from "../../lib/projectValidationOptions";
import type { TurnInputContextSignals } from "../../lib/turnIntake";
import type { RuntimeV2PreparedChatAnswer, RuntimeV2PreparedWorkspaceRead } from "../../lib/submissionRuntimeContracts";

/**
 * Immutable admission facts consumed by Runtime runners.
 *
 * This intentionally excludes mutable stream fields owned by the former
 * executor. The submission adapter may pass a wider object because
 * TypeScript is structurally typed, but Runtime cannot observe or mutate
 * those legacy fields through this boundary.
 */
export interface RuntimeV2SubmissionContext {
  readonly networkRead?: import("../../lib/networkRead").NetworkReadPolicy;
  readonly knowledgeContext?: import("../../lib/knowledgeReferences").KnowledgeContextPacket;
  readonly planPurpose?: "plan" | "rules";
  readonly planInterviewMode?: import("../../lib/grillMe").PlanInterviewMode;
  readonly allowVoluntaryPlanQuestions?: boolean;
  readonly sourcePlanDraft?: import("../../lib/planDrafts").PlanDraftRecord;
  readonly approvedPlanContinuation?: import("../../lib/runtime/contracts").ApprovedWorkPlanContinuationReference;
  readonly turnId: string;
  readonly uiDisplayTurnId: string;
  readonly runWorkspace: string | undefined;
  readonly runSessionKey: string;
  /** Canonical Session owner frozen from the accepted admission. */
  readonly runSessionEpoch?: string;
  readonly fullAccess?: boolean;
  /** Native I/O base only. Global Chat has no project or project authority. */
  readonly globalChatRoot?: string;
  readonly runSessionId: number | null | undefined;
  readonly runScopeKey: string;
  readonly phaseLanguage: "zh" | "en";
  readonly effectiveRunIntent: ResolvedRunIntent;
  readonly runtimeRunIntent: ResolvedRunIntent;
  readonly requiredCapabilities?: readonly TurnCapability[];
  readonly preparedChatAnswer?: RuntimeV2PreparedChatAnswer;
  readonly preparedWorkspaceRead?: RuntimeV2PreparedWorkspaceRead;
  readonly sourceInvestigationTurnId?: string;
  /** Frozen by the read-only runner from the exact Turn checkpoint on restore. */
  readonly readOnlyStrategy?: "chat" | "analyze";
  readonly semanticIntent?: SemanticTaskIntent;
  readonly effectiveCommandDirective?: CommandDirective | null;
  readonly capabilityRestrictions?: readonly TurnCapability[];
  readonly approvalRequiredCapabilities?: readonly TurnCapability[];
  /** Exact live project rules captured at the Turn safe boundary. */
  readonly workspaceInstructionContext?: string;
  /** Frozen, deterministic workspace facts. This is not an instruction,
   * capability, validation receipt, or persisted Session truth. */
  readonly projectBaselineContext?: ProjectBaselineContext | null;
  /** Immutable catalog revision shared by parent, Plan and safe
   * tool execution for this Run. */
  readonly skillCatalog?: SkillCatalogSnapshot | null;
  /** Connector view resolved for this Run's workspace before execution. */
  readonly workspaceMcpSnapshot?: import("../../lib/workspaceMcp").WorkspaceMcpSnapshot | null;


  readonly abortCtrl: AbortController;
  readonly timerInterval: unknown;
  readonly harnessRunId: string;
  readonly turnInputContextSignals: TurnInputContextSignals;
  /** Immutable for one model decision and the actions it admits. */
  readonly runtimeContextBudget?: RuntimeContextBudget | null;
  /** Shared only by this live Run. A checkpoint restores its own budget. */
  readonly contextBudgetRefresh?: import("./contextBudgetRefresh").RuntimeV2BudgetRefresh;
  /** Optional parent-owned objective slice. Preserve its original criterion
   * ids instead of re-admitting a synthesized prompt as a new objective. */
  readonly executeAdmission?: {
    readonly objective: string;
    readonly constraints?: readonly string[];
    readonly acceptanceCriteria: readonly {
      readonly id: string;
      readonly text: string;
      readonly evidenceRequirement?:
        | "static"
        | "behavioral"
        | "interaction";
    }[];
  };
}

export interface RuntimeV2ObjectiveAdmission {
  readonly objective: string;
  readonly completionRequirement?: RuntimeV2CompletionRequirement;
  readonly desktopValidationRequested?: true;
  readonly capabilityRestrictions?: readonly TurnCapability[];
  readonly approvalRequiredCapabilities?: readonly TurnCapability[];
  readonly constraints: readonly string[];
  readonly acceptanceCriteria: readonly {
    readonly id: string;
    readonly text: string;
    readonly evidenceRequirement?: import("../../lib/runtime/contracts").RuntimeV2AcceptanceEvidenceRequirement;
  }[];
}

const DESKTOP_VALIDATION_SURFACE = /(?:\bcomputer_use\b|\b(?:desktop|os|system)[- ]level\b|\bdesktop\s+(?:control|input|automation|interaction|validation|mouse|keyboard)\b|\b(?:real|actual|system)\s+(?:[\w-]+\s+){0,3}(?:desktop|window|mouse|keyboard)\b|桌面(?:级|窗口|控制|输入|鼠标|键盘|操作|自动化|验证)|真实(?:的)?(?:桌面|系统|鼠标|窗口|键盘|按键)|系统(?:级|鼠标|键盘|窗口|辅助功能))/i;
const DESKTOP_OPERATION_REQUEST = /(?:\b(?:use|run|perform|test|verify|validate|check|drive|control|click|press|type|send|open|activate|inspect|take|capture)\b|使用|用|通过|执行|验证|验收|操作|点击|按下|发送|打开|切换|控制|检查|截取)/i;
const DESKTOP_OPERATION_EXCLUSION = /(?:^\s*(?:(?:why|whether|if|when|example|what|how|explain|discuss|describe)\b|为什么|是否|如果|假设|比如|例如|说明|解释)|\b(?:do not|don['’]t|must not|never|without|avoid|instead of|no|forbid|disable)\b|不要|不用|不使用|不得|禁止|避免|无需|不需要|仅限|只允许)/i;
const EDITOR_WAIT_ZH = /(?:等待|等到|等)\s*(?:Unity\s*)?(?:Editor|编辑器)\s*(?:恢复|就绪|重连|重新连接|完成编译)/i;
const EDITOR_WAIT_EN = /\bwait\s+(?:until\s+(?:the\s+)?(?:Unity\s+)?Editor\s+(?:is|becomes)\s+(?:ready|available)|for\s+(?:the\s+)?(?:Unity\s+)?Editor\s+to\s+(?:be(?:come)?\s+(?:ready|available)|reconnect|finish compiling))\b/i;
const EDITOR_WAIT_EXCLUSION = /(?:不要|不必|无需|不用|别|do not|don['’]t|no need to|without|never)\s*(?:继续\s*)?(?:等|wait)/i;

// Only an explicit request for Editor verification selects that route for
// ordinary script changes. Never infer it from a project name or a past quote.
export function unityEditorPreference(request: string) {
  const text = request.replace(/```[\s\S]*?(?:```|$)|^\s*>.*$|“[^”]*”|「[^」]*」|"[^"\n]*"/gm, " ");
  if (/(?:不(?:要|用|必|需(?:要)?|得)?|禁止|无需|别|避免)\s*(?:再|自动|在后台)?\s*(?:(?:启动|打开|运行|调用|使用|依赖|通过|进入)\s*)?(?:Unity\s*(?:Editor|编辑器)?|编辑器)|\b(?:without|avoid|never|do not|don['’]t|no)\s+(?:(?:open|run|launch|start|use|us|invok)(?:ing|e)?\s+)?(?:the\s+)?(?:Unity\b|Editor\b)/i.test(text)) {
    return { avoidUnityEditor: true as const };
  }
  if (/(?:用|在|通过|启动|打开)\s*Unity\s*(?:Editor|编辑器|批处理).{0,16}(?:编译|验证|检查)|\b(?:compile|verify|validate|check)\b.{0,30}\b(?:in|via|using|with)\s+(?:the\s+)?Unity\s+Editor\b|\b(?:use|run|launch)\s+(?:the\s+)?Unity\s+Editor\b.{0,30}(?:compil|verif|validat)/i.test(text)) {
    return { requireUnityEditor: true as const };
  }
}

// This distinction only applies to an already admitted implementation.
// Checking a build is not a request to change unrelated pre-existing errors.
function workspaceChangeRestrictions(request: string) {
  const prose = request.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$|“[^”]*”|「[^」]*」|"[^"\n]*"/gm, " ");
  const repair = [
    /(?:修复|修好|修正|解决|消除|处理)[^，。；,\n]{0,18}(?:编译(?:报错|失败|错误|问题|不通过)|CS\d{4})/i,
    /编译(?:检查|验证)?\s*(?:并且?|和|后|与)\s*(?:自动|直接)?修复|(?:确保|保证|直到|让).{0,20}(?:编译(?:成功|通过|无错)|通过编译|能(?:够)?编译)/,
    /\b(?:fix|resolve|repair|correct|eliminate)\s+(?:(?:the|all|any|remaining|existing|current|project|pre-existing|C#|Unity)\s+)*(?:compil(?:e|er|ation)|build)\s+(?:errors?|failures?|issues?)\b/i,
    /\b(?:compile|build)\s+(?:and|then)\s+(?:automatically\s+)?(?:fix|repair|resolve)\s+(?:any\s+|all\s+)?(?:errors?|issues?|failures?)\b|\b(?:ensure|make sure|get)\b.{0,32}\b(?:compiles|builds|to compile|to build)\b/i,
  ];
  const deny = /(?:不要|禁止|无需|不必|不用|别|不允许|不得|不)\s*(?:自动)?\s*(?:修复|修好|修正|解决|处理)|\b(?:do not|don['’]t|never|without|avoid)\s+(?:also\s+)?(?:fix|repair|resolv|correct)/i;
  const limited = [
    /仅限|(?:只|仅)(?:能|允许|可)?\s*(?:在|对|改|动|修改|更改|编写|更新|处理|调整|编辑|操作|修复(?!编译))/,
    /(?:不要|禁止|不得|别|不能|不允许|不要再)\s*(?:动|改|修改|变更|触碰|编辑|碰)/,
    /\b(?:only|exclusively)\s+(?:in|modify|edit|change|update|touch|alter|work on|fix(?!\s+(?:compil|build)))\b|\b(?:do not|don['’]t|never|avoid|without)\s+(?:touch|edit|chang|modif|alter|updat)/i,
    /\b(?:limit|restrict|confine)\b.{0,32}\bto\b|\b(?:edit|modify|change|update|touch|fix)\b.{0,64}\bonly\b/i,
  ];
  const forbidden = deny.test(prose);
  const writeDirectory = explicitWriteDirectory(prose);
  return {
    ...(repair.some(pattern => pattern.test(prose)) && !forbidden ? { repairCompilation: true as const } : {}),
    ...(writeDirectory ? { writeDirectory } : {}),
    ...(writeDirectory || forbidden || limited.some(pattern => pattern.test(prose)) ? { fixedChangeScope: true as const } : {}),
  };
}

function explicitlyRequestsEditorWait(request: string): boolean {
  const prose = request
    .replace(/\`\`\`[\s\S]*?(?:\`\`\`|$)/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/“[^”]*”|「[^」]*」|"[^"\n]*"/g, " ");
  return prose.split(/[。！？.!?\n]+/).some(clause =>
    (EDITOR_WAIT_ZH.test(clause) || EDITOR_WAIT_EN.test(clause)) && !EDITOR_WAIT_EXCLUSION.test(clause));
}

/** Opt in only from the current user's words at admission. In-game mouse or
 * keyboard behavior alone does not request OS-level control. */
export function explicitlyRequestsDesktopControl(request: string): boolean {
  const prose = request
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"/g, " ");
  const clauses = prose.split(/[。！？.!?；;\n]+/).filter(clause => DESKTOP_VALIDATION_SURFACE.test(clause));
  if (clauses.some(clause => DESKTOP_OPERATION_EXCLUSION.test(clause))) return false;
  return clauses.some(clause => DESKTOP_OPERATION_REQUEST.test(clause));
}

function executeCompletionRequirement(context: RuntimeV2SubmissionContext, request: string): RuntimeV2CompletionRequirement | undefined {
  if (context.runtimeRunIntent !== "execute") return;
  const directive = context.effectiveCommandDirective;
  // The accepted semantic decision owns both the capability set and the
  // effect. A secondary command hint cannot narrow a repair to its probe, or
  // upgrade an investigation into an edit.
  const required = context.semanticIntent?.requiredCapabilities ?? context.requiredCapabilities ?? [];
  const shellRequest = explicitShellRequest(request);
  const editorDiagnostics = isEditorDiagnosticRepairRequest(request);
  const selfControlOp = requestedRuntimeV2SelfControlOperation(context.semanticIntent?.mainOperations);
  const workspaceChange = editorDiagnostics || (!context.semanticIntent && directive?.kind === "file_modify") ||
    semanticOperationKind(context.semanticIntent?.workType, required) === "file_modify";
  const investigationOnly =
    context.semanticIntent?.workType === "investigate" &&
    !required.includes("workspace_write") &&
    !workspaceChange;
  const investigationScope = investigationOnly ? { investigationOnly: true as const } : {};
  if (selfControlOp) {
    return selfControlOp;
  }
  const authorizedScriptSkill = Boolean(context.runWorkspace?.trim() || context.fullAccess) &&
    hasExplicitExecutableSkill(context.skillCatalog);
  if (isStandaloneChatArtifact(context.semanticIntent) && !authorizedScriptSkill && !context.executeAdmission &&
      !editorDiagnostics && !shellRequest && !directive?.exactCommand && !explicitWriteDirectory(request)) {
    return { kind: "requested_operation", channel: "artifact" };
  }
  if (workspaceChange || (!context.semanticIntent && looksLikeExplicitWorkspaceMutationRequest(request))) {
    const conditionalTargets = !editorDiagnostics && !context.executeAdmission && context.semanticIntent?.conditionalTargets;
    const documents = context.semanticIntent?.documentTargets;
    const documentTargets = documents?.length && !context.executeAdmission && !context.sourceInvestigationTurnId &&
      !editorDiagnostics && !conditionalTargets &&
      !context.semanticIntent?.clarification && (!directive || directive.kind === "file_modify") &&
      !directive?.exactCommand && !shellRequest &&
      required.every(cap => cap === "workspace_read" || cap === "workspace_write") &&
      documentTargetsMatchRequest(request, documents) ? documents : undefined;
    return { kind: "workspace_change", ...(conditionalTargets ? { conditionalTargets } : {}),
      ...(documentTargets ? { documentTargets } : {}),
      ...unityEditorPreference(request), ...workspaceChangeRestrictions(request), ...(editorDiagnostics ? { editorDiagnostics: true } : {}),
      ...(explicitlyRequestsEditorWait(request) ? { waitForEditorVerification: true } : {}) };
  }
  const exactCommand = shellRequest?.command || directive?.exactCommand;
  if (exactCommand) return { kind: "requested_operation", channel: "command", exactCommand,
    ...(shellRequest?.cwd ? { exactCwd: shellRequest.cwd } : {}), ...investigationScope };
  // A known command narrows the receipt required for completion. A semantic
  // operation does not need a literal command to start inspecting the project.
  const command = required.includes("command") && !directive?.action ? inferCommandDirective(request, "execute") : directive;
  if (command?.kind === "git" && command.action && command.action !== "git") {
    return { kind: "requested_operation", channel: "command", action: `git:${command.action}`, ...investigationScope };
  }
  if (command?.kind === "shell" && command.action && ["test", "build", "start"].includes(command.action)) {
    return { kind: "requested_operation", channel: "command", action: command.action, ...investigationScope };
  }
  if (directive?.kind === "unity" && directive.action === "editor_execute") {
    return { kind: "requested_operation", channel: "external", toolName: "execute_code", action: "execute", ...investigationScope };
  }
  if (directive?.kind === "mcp" && directive.target && directive.target !== "mcp") {
    return { kind: "requested_operation", channel: "external", toolName: directive.target,
      ...(directive.action && !["tool_route", "mcp_context"].includes(directive.action) ? { action: directive.action } : {}),
      ...investigationScope };
  }
  const network = requestedRuntimeV2NetworkRead(request, required.includes("network"));
  if (network) return network;
  if (required.includes("command")) return { kind: "requested_operation", channel: "command", ...investigationScope };
  if (required.includes("external_interaction")) return { kind: "requested_operation", channel: "external", ...investigationScope };
  if (
    context.semanticIntent &&
    context.semanticIntent.workType !== "implement" &&
    context.semanticIntent.workType !== "operate"
  ) {
    return { kind: "open_workspace", ...investigationScope };
  }
  return { kind: "unspecified" };
}

/**
 * Keep the complete request. Additional direct checks only narrow acceptance,
 * never permissions, targets, or a parent/approved plan's existing criteria.
 */
export function resolveRuntimeV2ObjectiveAdmission(
  context: RuntimeV2SubmissionContext,
  fallbackObjective: string,
): RuntimeV2ObjectiveAdmission {
  const supplied = context.executeAdmission;
  // The Turn retains its encoded Skill references. Only its prose can request effects.
  const raw = String(fallbackObjective || "");
  const { text: request } = decodeSkillDraft(raw);
  const objective = request.trim() || raw.trim();
  const completionRequirement = executeCompletionRequirement(context, request);
  const restrictions = context.capabilityRestrictions === undefined ? {} : {
    capabilityRestrictions: normalizeTurnCapabilityRestrictions(context.capabilityRestrictions),
  };
  const review = context.approvalRequiredCapabilities === undefined ? {} : {
    approvalRequiredCapabilities: normalizeTurnApprovalCapabilities(context.approvalRequiredCapabilities),
  };
  const desktop = context.runtimeRunIntent === "execute" && explicitlyRequestsDesktopControl(request)
    ? { desktopValidationRequested: true as const } : {};
  if (supplied?.acceptanceCriteria.length) {
    return {
      objective: String(supplied.objective || objective).trim(),
      ...(completionRequirement ? { completionRequirement } : {}),
      ...restrictions,
      ...review,
      ...desktop,
      constraints: [...(supplied.constraints || [])],
      acceptanceCriteria: supplied.acceptanceCriteria.map((criterion) => ({
        ...criterion,
      })),
    };
  }
  const outcomes = context.runtimeRunIntent === "execute" && context.runWorkspace &&
      completionRequirement?.kind === "workspace_change" && !completionRequirement.conditionalTargets &&
      !completionRequirement.documentTargets && context.semanticIntent?.workType === "implement"
    ? context.semanticIntent.acceptanceChecks?.filter(check => check.excerpt?.trim() && check.excerpt.length <= 180 &&
        ["behavioral", "interaction", "visual", "image"].includes(check.evidence) && (check.source === "currentRequest"
          ? request.includes(check.excerpt) : check.source === "previousInvestigation" && !!context.sourceInvestigationTurnId)).slice(0, 8) ?? [] : [];
  return {
    objective,
    ...(completionRequirement ? { completionRequirement } : {}),
    ...restrictions,
    ...review,
    ...desktop,
    constraints: [],
    acceptanceCriteria: [{
      id: "criterion-user-objective",
      text: objective,
    }, ...outcomes.map((check, index) => ({
      id: `direct-outcome-${index + 1}`,
      text: check.excerpt,
      evidenceRequirement: check.evidence,
    }))],
  };
}

export function withRuntimeV2ContextBudget<
  T extends RuntimeV2SubmissionContext,
>(
  context: T,
  runtimeContextBudget: RuntimeContextBudget | null,
): T & { readonly runtimeContextBudget: RuntimeContextBudget | null } {
  return {
    ...context,
    runtimeContextBudget,
  };
}
