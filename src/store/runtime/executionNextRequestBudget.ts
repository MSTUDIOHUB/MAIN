import { buildCommentaryLanguageAnchor } from "../../lib/languageContract";
import { executionRecoveryContext } from "./executionRecoveryContext";
import { projectProviderToolPrefix } from "./providerToolPrefix";
import { runtimeV2CommandTaskReadyForConclusion } from "../../lib/runtime/completion";
import { isInvestigationOnlyExecute } from "../../lib/runtime/completionRequirement";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { taskSourceIndex } from "../../lib/runtime/turnTaskTargets";
import { executionDeliveryProgress } from "../../lib/runtime/executionDeliveryProgress";
import { directOutcomeCoverage } from "../../lib/runtime/executeEvidence";
import { mainOperationProgress } from "../../lib/runtime/mainOperationProgress";
import { mainOperationTool } from "../../lib/mainOperations";
import { FILE_EDIT_TOOL_NAMES } from "../../lib/workspaceMutationTools";
import type { AgentMessage } from "../../lib/agentMessages";
import { estimateTokens } from "../../lib/contextTrim";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import {
  areRuntimeV2SubagentWriteScopesDisjoint,
  deriveRuntimeV2TurnTasks,
  formatRuntimeV2TurnTasksAnchor,
  isRuntimeV2MilestoneCommentaryDue,
  isRuntimeV2OpeningCommentaryDue,
  optionalImplementationTargets,
  runtimeV2DirectExecuteContractCoverage,
  runtimeV2DirectExecuteReadyForConclusion,
  runtimeV2PostValidationActions,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2Command,
  type TurnAggregateV1,
} from "../../lib/runtime";
import { isNonExecutableDocumentPath, sourceValidationHints } from "../../lib/projectValidationOptions";
import { latestRuntimeV2WorkspaceChange, runtimeV2DirectExecuteMutationTargets } from "../../lib/runtime/validationReceipt";
import { pendingRepairLocations, unresolvedDirectChecks } from "../../lib/runtime/validationRetry";
import { deriveUnityCompilation } from "../../lib/runtime/unityCompilation";
import { isolatedTestReminder } from "../../lib/runtime/isolatedTest";
import { outstandingScopeGuidance } from "./executionValidationScopeGuidance";
import { runtimeV2DocumentReadback } from "../../lib/runtime/documentReadback";
import { runtimeV2DeclaredUnityPlayModeInstruction } from "../../lib/runtime/unityPlayMode";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  authorizationFor,
  runtimeV2ParentTools,
} from "./executionAuthorizationContext";
import {
  extractProtectedNextRequestAnchors,
  type RuntimeV2NextRequestReadBudgetContext,
} from "./executionBatchReadBudget";
import { RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, runtimeV2ExecutionContractMutationTargets, type deriveRuntimeV2ExecutionContract } from "./executionContract";
import type { RuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import {
  compactTextEnvelopeCatalog,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import {
  containsProviderTextEnvelopePrompt,
  type projectFiniteValidationCommands,
  type recordApprovedPlanContext,
} from "./executionProviderContext";
import type { deriveRuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { UNCERTAIN_EFFECT_NOTICE, uncertainEffects } from "../../lib/runtime/effectDispatch";
import {
  latestRuntimeV2VerificationObstacle,
  runtimeV2SelfVerificationGuidance,
  runtimeV2VerificationObstacleHandoffReady,
} from "./executionVerificationGuidance";
import { providerModeInstruction } from "./executionProviderInstruction";
import { runtimeV2CurrentToolSurfaceInstruction } from "./executionProviderRequestPolicy";
import { executionQuestionPolicy } from "./executionQuestionPolicy";
import { ASK_USER_QUESTIONS } from "../../lib/userQuestions";
import { selectRuntimeV2ProviderToolDefinitions } from "./executionProviderTools";
import type {
  RuntimeV2MaterializedSourceCoverage,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";
import type { runtimeV2GameViewRequestContext } from "./executionUnityGameView";
import type { RuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";

export interface RuntimeV2DecisionInstructionInput {
  readonly managedBrowserAvailable?: boolean;
  readonly command: RuntimeV2Command;
  readonly aggregate: TurnAggregateV1 | null;
  readonly tools: readonly ToolDefinition[];
  readonly coverage: readonly RuntimeV2MaterializedSourceCoverage[];
  readonly sourceOnlyFrontier: boolean;
  readonly actionWindow: RuntimeV2ProviderActionWindow | null;
  readonly preferredValidation: string;
  readonly hasBaselineTopology?: boolean;
  readonly approvedPlan: ReturnType<typeof recordApprovedPlanContext>;
  readonly fullAccess?: boolean;
  readonly globalChatRoot?: string;
  readonly hasExplicitScriptSkill?: boolean;
  readonly hasLoadedScriptSkill?: boolean;
  readonly escapedArtifactViaScriptSkill?: boolean;
  readonly priorPartialLengthTruncation?: {
    readonly outputTokens: number | null;
    readonly toolNames: readonly string[];
  } | null;
  readonly editorInstruction: string;
  readonly editorDiagnosticRepair: boolean;
  readonly projectValidationReceipt: string;
  readonly executionContract: ReturnType<typeof deriveRuntimeV2ExecutionContract>;
  readonly executionContractAdvance: RuntimeV2ExecutionContractAdvance;
  readonly validationCorrection: RuntimeV2ValidationCorrectionWindow;
  readonly projectValidationCommands: ReturnType<typeof projectFiniteValidationCommands>;
  readonly structuredActionRequired: boolean;
  readonly textEnvelope?: boolean;
  readonly phaseLanguage: "zh" | "en";
  readonly commentaryLanguageReminder?: boolean;
  readonly gameViewInstruction: () => string;
  readonly canReportValidation?: boolean;
  readonly canReportPartial?: boolean;
}

export type RuntimeV2DecisionInstructionBase = Omit<
  RuntimeV2DecisionInstructionInput,
  "command" | "tools" | "coverage" | "sourceOnlyFrontier" | "actionWindow" | "structuredActionRequired"
>;

/** Illustrate one or more parallel splits using live, single-file assignments.
 * The parent still chooses whether they are independent and submits the calls. */
export function implementationSuggestion(
  state: TurnAggregateV1,
  coverage: readonly RuntimeV2MaterializedSourceCoverage[],
  freeSlots?: number,
): string {
  const items = optionalImplementationTargets(state).filter(item => item.assignment && !/[,\r\n]/.test(item.target));
  const eligible = items.filter(item => item.operation === "create" || coverage.some(source =>
    source.target === item.target && source.version && (item.operation !== "delete" || source.complete)));
  const firstChild = eligible[0];
  if (!firstChild?.assignment) return "";
  const disjointItems = items.filter(item => areRuntimeV2SubagentWriteScopesDisjoint([firstChild.target], [item.target]));
  const parent = disjointItems.find(item => !eligible.includes(item)) ?? disjointItems[disjointItems.length - 1];
  if (!parent?.assignment) return "";
  const maxChildren = Math.floor(freeSlots ?? eligible.length);
  if (maxChildren <= 0) return "";
  const children = [firstChild];
  for (const item of eligible) {
    if (children.length >= maxChildren) break;
    if (item === firstChild || !item.assignment) continue;
    if (!areRuntimeV2SubagentWriteScopesDisjoint([item.target], [parent.target])) continue;
    if (!children.every(selected => areRuntimeV2SubagentWriteScopesDisjoint([item.target], [selected.target]))) continue;
    children.push(item);
  }
  const toProposal = (child: typeof firstChild) => ({
    task_kind: "implement", access_mode: "write", required_paths: child.target,
    parent_work: `${parent.assignment!.change} in ${parent.target}`, implementation_operation: child.operation,
    objective: child.assignment!.change, success_criteria: child.assignment!.expectedOutcome,
    implementation_plan: child.assignment!.change, name: child.target.split("/").pop(), role: "developer",
  });
  let selected = children.map(toProposal);
  while (selected.length > 1 && JSON.stringify(selected).length > 2800) {
    selected = selected.slice(0, -1);
  }
  if (selected.length === 1) {
    const proposal = JSON.stringify(selected[0]);
    if (proposal.length > 1600) return "";
    return `One possible split, only if the tasks are independent. Keep ${parent.target} with the parent. If you choose it, call spawn_subagent once with all fields including implementation_operation and success_criteria from this proposal, refining the implementation_plan as needed. Do not delegate parent_work. ${proposal}`;
  }
  return `Possible parallel split, only if the tasks are independent. Keep ${parent.target} with the parent. You may call spawn_subagent in parallel in the same turn (non-overlapping files with the same operation) with all fields including implementation_operation and success_criteria from these proposals, refining each implementation_plan as needed. Do not delegate parent_work. ${JSON.stringify(selected)}`;
}

/** Keep attribution visible after intervening source reads, including on
 * tool-free conclusions. Only committed deliveries can enable this hint. */
function childCitationInstruction({ aggregate, command, phaseLanguage }: Omit<RuntimeV2DecisionInstructionInput, "coverage">): string {
  const prefixes = (aggregate?.events || []).flatMap(event =>
    event.type === "subagent.handoff_delivered" && event.citationPrefix &&
    event.run.runId === command.run.runId ? [event.citationPrefix] : []
  );
  if (!prefixes.length) return "";
  return phaseLanguage === "zh"
    ? `\n子任务引用（${prefixes.join("、")}）仅在答复采用报告结论时，在对应结论后写出报告中的完整编号 [前缀.F数字]。多项逐个标注。`
    : `\nChild citations (${prefixes.join(", ")}). In your answer, copy each full [prefix.Fnumber] label next to the finding you use. Label only findings you adopt.`;
}

/** Build the per-decision frontier system instruction for current or projected tool surfaces. */
export function buildRuntimeV2DecisionInstruction(
  input: RuntimeV2DecisionInstructionInput,
): AgentMessage {
  return prepareRuntimeV2DecisionInstruction(input)(input.coverage);
}

/** Use the existing model requests. Never require a discovery round trip,
 * a checklist call or another read just to satisfy a progress reminder. */
function checklistGuidance(state: TurnAggregateV1, zh: boolean, suggestChecklist: boolean) {
  const run = state.run?.identity;
  if (!run) return "";
  const lastResponse = [...state.events].reverse().find(event =>
    event.type === "provider.responded" && isSameCanonicalRunIdentity(event.run, run));
  const progress = executionDeliveryProgress(state);
  // A checkpoint already contains the decision that consumed this milestone.
  // Rendering another candidate context must not consume or repeat it.
  if (progress && progress.stage !== "discovering") {
    if (lastResponse && lastResponse.sequence > progress.stageSequence) return "";
    if (progress.stage === "stalled") {
      const target = progress.hasChanges
        ? zh ? "核对尚未满足的验收项，处理剩余改动或验证已有成果。" : "Check outstanding criteria, finish remaining edits or validate the changes."
        : zh ? "调查持续推进，但还没有实际修改。优先完成证据支持的最小改动并验证。" : "Investigation has continued without an edit. Prioritize the smallest supported change and verify it.";
      return [target, zh ? "仅为会改变下一步决定的具体缺口补查。已有阻塞时说明依据。" :
        "Only investigate a specific missing fact that changes the next decision. Identify any concrete blocker.",
        suggestChecklist && (zh ? "多步骤工作可用 update_tasks 记录目标与验收项。" :
          "For multi-step work, record targets and checks in update_tasks.")].filter(Boolean).join(" ");
    }
    if (!suggestChecklist) return "";
    if (progress.stage === "diagnosed") return zh
      ? "已有失败的验证回执。用它确定下一步修复和复验范围。多步骤工作可用 update_tasks 关联已确认的文件与检查，复用已读内容。"
      : "Use the failed check to identify the repair and retest scope. For multi-step work, link confirmed targets and checks in update_tasks. Reuse existing reads.";
    if (progress.stage === "handoff") return zh
      ? "结合已交接的证据确认剩余改动。多步骤工作可用 update_tasks 记录独立目标和验证，直接推进已明确的部分。"
      : "Use the delivered findings to identify remaining edits. For multi-step work, record independent targets and checks in update_tasks and proceed with the confirmed work.";
  } else if (!suggestChecklist || progress && lastResponse) return "";
  if (!lastResponse && (progress?.stage === "discovering" || !taskSourceIndex(state).currentRunReads.size)) {
    return zh
      ? "先明确用户要的结果和验收条件。范围不明时，复用现有证据，做必要的简短调查再列清单。简单任务直接处理。"
      : "Identify the requested outcome and acceptance criteria. If scope is uncertain, reuse existing evidence and investigate briefly before making a checklist. Handle simple work directly.";
  }
  if (!progress) {
    const sources = taskSourceIndex(state);
    if (!sources.currentRunReads.size || lastResponse && [...sources.readCalls.values()].some(sequence => sequence < lastResponse.sequence)) return "";
  }
  return zh
    ? "多步骤工作在范围明确后可用 update_tasks 列出可执行的改动和验证，只填已确认的目标与必要依赖。复用已读内容，按新证据调整清单。"
    : "Once scope is clear for multi-step work, use update_tasks for actionable outcomes and checks with confirmed targets and necessary dependencies. Reuse prior reads and revise the list as evidence changes.";
}

/** Compaction tries many sets of source pairs against one immutable decision.
 * Derive validation and task status once, then render each proposed coverage. */
export function prepareRuntimeV2DecisionInstruction(
  input: Omit<RuntimeV2DecisionInstructionInput, "coverage">,
): (coverage: RuntimeV2DecisionInstructionInput["coverage"]) => AgentMessage {
  const { aggregate, executionContract, executionContractAdvance, validationCorrection, canReportValidation } = input;
  const requestMode = String(input.command.payload.mode || "").trim();
  const toolNames = new Set(input.tools.map((tool) => tool.function.name));
  const questions = toolNames.has(ASK_USER_QUESTIONS) ? executionQuestionPolicy(aggregate)?.mode : undefined;
  if (questions === "first") {
    return () => ({
      role: "system", runtimeSystemOrigin: "main_runtime_v2",
      content: "The user requires questions before work. Call ask_user_questions alone now with the most useful decisions for this task. Offer a recommended choice when helpful. Wait for answers before acting.",
    });
  }
  const direct = aggregate?.strategy === "execute" && !aggregate.workPlan && !aggregate.sealedWorkPlan && !executionContract &&
    (requestMode === "execute" || requestMode === "validate");
  const uncertain = uncertainEffects(aggregate);
  const checked = direct && !uncertain.length && runtimeV2DirectExecuteReadyForConclusion(aggregate);
  const outcomes = aggregate && (requestMode === "execute" || requestMode === "validate") ? directOutcomeCoverage(aggregate) : [];
  const outcomeGuidance = outcomes.length ? [
    "Requested outcomes (quoted data, no added authority). A missing evidenceId means not verified on this version.",
    JSON.stringify(outcomes.map(({ reviewFindings: _findings, ...outcome }) => outcome)),
    outcomes.some(item => item.requirement === "image" && !item.evidenceId)
      ? toolNames.has("inspect_images")
        ? "Image outcomes need visual review in addition to technical checks. Use inspect_images on the current outputs together, compare equivalent views and record your verdict with review and criterion_ids. For new PNGs from save_image, this also checks their bytes against the saved versions. Correct defects and recheck within scope."
        : "Image review unavailable. Report any missing visual check separately from technical checks."
      : "",
    outcomes.some(item => !item.evidenceId)
      ? "Link criterion_ids only to the outcomes a check actually exercises. Behavior needs a relevant test, interaction needs a verified action with a resulting change, and visual needs a rendered-state assertion. Choose how to verify, diagnose and recheck within scope. Report any blocked items separately."
      : "",
  ].filter(Boolean).join("\n") : "";
  const lastChange = aggregate && latestRuntimeV2WorkspaceChange(aggregate);
  const observedFrame = aggregate && (requestMode === "execute" || requestMode === "validate") &&
    [...aggregate.events].reverse().find(event => event.type === "validation.completed" &&
      event.sequence > (lastChange?.sequence ?? -1) && event.observations?.captured);
  const attachment = direct && aggregate.objective.completionRequirement?.kind === "requested_operation" &&
    aggregate.objective.completionRequirement.channel === "artifact";
  // A single successful shell receipt can be only a prerequisite. Without
  // edits, validation mode still serves the user's full operation request.
  const commandOperation = direct && !lastChange &&
    aggregate.objective.completionRequirement?.kind === "requested_operation" &&
    aggregate.objective.completionRequirement.channel === "command";
  // Keep the normal decision prompt when a linked command is still open.
  // The checklist guides the model without authorizing a command or adding
  // a new acceptance requirement.
  const commandReceiptReady = commandOperation && !uncertain.length && !input.canReportPartial &&
    runtimeV2CommandTaskReadyForConclusion(aggregate) &&
    !deriveRuntimeV2TurnTasks(aggregate, input.phaseLanguage).some(task =>
      task.command && (task.status === "pending" || task.status === "in_progress"));
  const controls = direct && !uncertain.length && aggregate ? mainOperationProgress(aggregate) : [];
  const controlStatus = controls.map(({ goal, receipt, result, index, rejection }) => ({
    request_index: index, tool: mainOperationTool(goal.operation),
    ...(!receipt && goal.mode ? { mode: goal.mode, assignment: "bound to the user's request" } : {}),
    ...(!receipt && goal.activate !== undefined ? { activate: goal.activate } : {}),
    ...(receipt?.sessionId ? { session_id: receipt.sessionId } : {}),
    state: rejection ?? (!receipt ? "pending" : goal.waitForResult ? result?.resultKind ?? "awaiting_result" : "confirmed"),
  }));
  const documentReadback = direct && !checked ? runtimeV2DocumentReadback(aggregate) : null;
  const pending = checked && !canReportValidation ? runtimeV2PostValidationActions(aggregate).unsettled : undefined;
  const tool = pending?.presentation?.toolName;
  const verificationObstacle = direct ? latestRuntimeV2VerificationObstacle(aggregate) : null;
  const verificationObstacleHandoff = input.canReportPartial && aggregate
    ? runtimeV2VerificationObstacleHandoffReady(aggregate)
    : null;
  const validationOutcome = input.canReportPartial && commandOperation
    ? input.phaseLanguage === "zh"
      ? "指定命令已返回非零退出码。可按需查询本次实际输出，信息足够后直接报告结果、失败原因和未知项。遵守用户对运行次数及修改范围的限制。"
      : "The requested command returned a non-zero exit code. Inspect its actual output as needed, then report the result, failure and unknowns. Respect the requested run count and scope."
    : input.canReportPartial && aggregate?.objective.capabilityRestrictions?.includes("command")
    ? input.phaseLanguage === "zh"
      ? "本轮限制了命令执行。完成授权内可行的检查后，可以直接说明改动、已核对内容和余下的验证方法。未执行的检查保持未验证。"
      : "Commands are restricted. After feasible authorized checks, you may report changes, actual coverage and remaining verification steps. Keep unrun checks unverified."
    : verificationObstacleHandoff
    ? input.phaseLanguage === "zh"
      ? `自动验证遇到阻碍（${verificationObstacleHandoff.code}）。完成剩余需求和仍可执行的独立检查后，可以直接交付部分结果：说明实际改动、已验证范围、受阻原因，并给出最简本机验证步骤指引用户核实。`
      : `Live verification encountered an obstacle (${verificationObstacleHandoff.code}). After finishing remaining work and feasible independent checks, you may report partial results covering actual changes, checks performed, the exact obstacle, and minimal local steps for the user to verify the rest.`
    : input.canReportPartial
    ? input.phaseLanguage === "zh"
      ? "编译前提缺失。完成剩余需求和可行的检查后，可以直接交付部分结果。说明实际改动、验证范围、未验证项和人工验证方法。局部测试不能解决项目编译阻塞。"
      : "Compilation prerequisites are missing. Finish outstanding work and feasible checks, then report partial results, actual coverage, gaps and manual checks. Local probes cannot resolve the project compilation gap."
    : commandReceiptReady
    ? input.phaseLanguage === "zh"
      ? "已收到符合要求的命令回执。依据标准输出和诊断信息直接回答，保留用户要求的原始结果。展示已有输出无需再次执行命令。若还有独立要求未满足，继续处理。"
      : "A matching command receipt is available. Report requested values directly from stdout and distinguish diagnostics. Displaying existing results requires no further command. Continue if a separate requirement remains."
    : canReportValidation && !commandOperation && (requestMode === "validate" || checked)
    ? input.phaseLanguage === "zh"
      ? "现在可以直接答复，说明结果和实际验证范围。如有影响交付的风险，请一并说明。若仍有具体需求未满足或发现回归，继续处理。"
      : "You can now report the result and what the checks verified. Mention material risks when relevant. Continue if a specific requirement remains unmet or you found a regression."
    : pending
      ? `Checks cover the current changes. A later action remains unresolved: ${JSON.stringify({
          tool, target: tool && FILE_EDIT_TOOL_NAMES.has(tool) ? pending.presentation?.target?.slice(0, 240) : undefined,
          reason: pending.failureReasonCode,
        })}.`
      : "";
  const needsChecks = direct && !checked && !canReportValidation && toolNames.has("run_command");
  const outstanding = needsChecks ? unresolvedDirectChecks(aggregate) : [];
  const retry = outstanding.filter(check => !check.needsCoverage);
  const coverageGaps = outstanding.filter(check => check.needsCoverage);
  const pendingLocations = aggregate ? pendingRepairLocations(aggregate, retry) : [];
  const compilation = deriveUnityCompilation(aggregate);
  const changed = needsChecks ? runtimeV2DirectExecuteMutationTargets(aggregate) : [];
  const hints = !input.projectValidationCommands.length && !compilation ? sourceValidationHints(changed) : [];
  const suggestContentCheck = !documentReadback && !hints.length && !retry.length && changed.length &&
    changed.every(path => isNonExecutableDocumentPath(path)) && !aggregate?.objective.acceptanceEvidenceRequirements?.some(Boolean);
  const uncompiled = compilation?.receipt?.result.status === "passed"
    ? changed.filter(path => !compilation.targets.includes(path)) : [];
  const lastCheck = needsChecks && requestMode === "validate" && [...aggregate.events].reverse().find(event =>
    event.type === "validation.completed" && !event.reusedValidationEventId);
  const manifests = [...new Set(input.projectValidationCommands.map(item => item.manifestPath))];
  const limitedScope = needsChecks && !retry.length && !coverageGaps.length && !validationCorrection.active &&
    !controls.length && !commandReceiptReady && !input.canReportPartial && !compilation
    ? outstandingScopeGuidance(aggregate, input.phaseLanguage === "zh") : "";
  const workspaceChange = requestMode === "execute" && aggregate?.objective.completionRequirement?.kind === "workspace_change"
    ? lastChange ? "started" : "pending" : undefined;
  const latestResult = aggregate && [...aggregate.events].reverse().find(event =>
    event.type === "tool.completed" || event.type === "validation.completed" || event.type === "provider.responded");
  const hasMutationTool = [...toolNames].some(name => FILE_EDIT_TOOL_NAMES.has(name));
  const escapedArtifact = attachment &&
    (input.escapedArtifactViaScriptSkill === true || toolNames.has("run_command") || hasMutationTool);
  const confinedAttachment = attachment && !escapedArtifact;
  const turnTasksAnchor = formatRuntimeV2TurnTasksAnchor(aggregate);
  const suggestChecklist = !controls.length && !commandReceiptReady && (requestMode === "analyze" || requestMode === "execute") &&
    toolNames.has(UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) && !turnTasksAnchor && !executionContract && !lastChange;
  const checklist = aggregate && (suggestChecklist || requestMode === "execute" && !controls.length &&
      hasMutationTool && !checked && !uncertain.length)
    ? checklistGuidance(aggregate, input.phaseLanguage === "zh", suggestChecklist) : "";
  const contractCoverage = aggregate?.strategy === "execute" && executionContract
    ? runtimeV2DirectExecuteContractCoverage(aggregate) : null;
  const playMode = requestMode === "validate" ? runtimeV2DeclaredUnityPlayModeInstruction(aggregate) : "";
  const recovery = direct && !checked && !canReportValidation && !validationCorrection.active &&
    aggregate.objective.completionRequirement?.kind === "workspace_change"
    ? executionRecoveryContext(aggregate, input.command) : "";
  const citations = childCitationInstruction(input);
  const localCheck = aggregate && toolNames.has("run_isolated_test") ? isolatedTestReminder(aggregate) : "";
  const verification = verificationObstacleHandoff ? "" : runtimeV2SelfVerificationGuidance({
    managedBrowserAvailable: input.managedBrowserAvailable,
    aggregate, requestMode, toolNames, obstacle: verificationObstacle,
    phaseLanguage: input.phaseLanguage,
    canReportValidation: Boolean(canReportValidation),
  });
  const needsChecklistReminder = Boolean(
    aggregate?.run && aggregate.turn?.workspaceKey &&
    !checklist &&
    !turnTasksAnchor &&
    !executionContract &&
    toolNames.has(UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) &&
    taskSourceIndex(aggregate).currentRunReads.size >= 2,
  );
  const canRecordParallelContract =
    needsChecklistReminder &&
    input.command.payload.automaticDelegation === true &&
    Number(input.command.payload.remainingSubagentCapacity) > 0 &&
    input.command.payload.collaborationRequestMode !== "serialized" &&
    toolNames.has(RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME);
  const commentaryLanguageHint = input.phaseLanguage
    ? buildCommentaryLanguageAnchor(input.phaseLanguage)
    : "";
  return coverage => {
    const modeInstruction = controls.length ? [
      "MAIN control receipts: " + JSON.stringify(controlStatus),
      controls.some(item => !item.receipt && !item.rejection) ? "Use the requested tool for each pending goal. Do not repeat an accepted call." : "",
      controls.some(item => item.receipt && item.goal.waitForResult && !item.result)
        ? "Call monitor_workspace_sessions with session_ids and a positive wait_ms to collect outstanding results. Surface any approval or blocker."
        : controls.every(item => !!item.receipt)
          ? "Report verified outcomes directly. Distinguish accepted work from completed results. For requested command output, use the matching lastCommand receipt to check the worker summary." : "",
      turnTasksAnchor,
    ].filter(Boolean).join("\n") : providerModeInstruction(input.command, input.preferredValidation, {
      phaseLanguage: input.phaseLanguage,
      workspaceChange,
      commandOperation,
      investigationOnly: isInvestigationOnlyExecute(aggregate),
      priorActionBlocked: latestResult?.type === "tool.completed" ? latestResult.status !== "succeeded"
        : latestResult?.type === "validation.completed" && !latestResult.passed,
      openingProgressDue: (requestMode === "execute" || requestMode === "analyze") && !validationOutcome &&
        !input.textEnvelope && input.tools.length > 0 && isRuntimeV2OpeningCommentaryDue(aggregate),
      milestoneProgressDue: (requestMode === "execute" || requestMode === "validate") && !validationOutcome &&
        isRuntimeV2MilestoneCommentaryDue(aggregate),
      validationOutcome,
      missingDocuments: documentReadback?.missingTargets,
      documentReadbackTargets: toolNames.has("read_file") ? documentReadback?.pendingTargets : undefined,
      hasReadFile: toolNames.has("read_file"),
      hasProjectSkeleton: toolNames.has("get_project_skeleton"),
      hasBaselineTopology: input.hasBaselineTopology,
      editorDiagnosticRepair: input.editorDiagnosticRepair,
      hasMutation: hasMutationTool,
      hasContractTool: toolNames.has(RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME),
      hasChecklistTool: toolNames.has(UPDATE_RUNTIME_V2_TASKS_TOOL_NAME),
      checklistGuidance: checklist,
      hasCreateFile: toolNames.has("write_file"),
      hasSpawnSubagent: toolNames.has("spawn_subagent"),
      hasWaitSubagents: toolNames.has("wait_subagents"),
      hasMaterializedSourceEvidence: coverage.length > 0,
      sourceOnlyFrontier: input.sourceOnlyFrontier && coverage.length > 0,
      materializedSourceCoverage: [...coverage],
      workspaceKey: aggregate?.turn?.workspaceKey,
      actionWindow: input.actionWindow,
      executionContract: validationCorrection.active ? null : executionContract,
      executionContractAdvanceRequired: executionContractAdvance.required,
      executionContractPendingTargets: executionContractAdvance.pendingTargets,
      validationCorrectionActive: validationCorrection.active && !(input.canReportPartial && commandOperation),
      validationDependencyMissing: validationCorrection.validationDependencyMissing,
      automaticDiagnostic: validationCorrection.automaticDiagnostic,
      diagnosticSourceHints: validationCorrection.diagnosticSourceHints,
      validationDiagnosticDelta: validationCorrection.diagnosticDelta,
      validationCommandUnavailable: validationCorrection.validationCommandUnavailable,
      failedValidationCommand: validationCorrection.failedValidationCommand,
      failedValidationCwd: validationCorrection.failedValidationCwd,
      turnTasksAnchor,
      unityProjectFragment:
        compilation?.receipt?.result.status === "project_fragment" &&
        input.projectValidationCommands.length === 0,
    });
    return {
    role: "system" as const,
    runtimeSystemOrigin: "main_runtime_v2" as const,
    content: [
      input.approvedPlan?.frontierInstruction || "",
      input.editorInstruction,
      toolNames.has("save_image") && toolNames.has("edit_image")
        ? "For project artwork use inspect_images for existing inputs (read_file is text only). Generate or edit a chat PNG with the local tools, then save_image writes an attachment to a requested new project path. An attachment alone never proves a project write."
        : toolNames.has("tool_search") && toolNames.has("write_file")
          ? "Project image tools are discoverable by name (inspect_images for binary files, generate_image, edit_image, remove_background, pixelize_image, segment_image, save_image)."
          : "",
      confinedAttachment && toolNames.has("create_artifact")
        ? runtimeV2CommandTaskReadyForConclusion(aggregate)
          ? "Verified conversation attachment available. Refer to it by filename. Mention any code-drawn image is rendered locally without an image model. Finish when all requested outputs are attached."
          : input.hasExplicitScriptSkill || input.hasLoadedScriptSkill
            ? "Deliver a conversation attachment with create_artifact only if it satisfies the request and the selected Skill's rules. No project writes, shell or Python are available in this turn. Read Skill references via load_skill(skill_id, resource). If the selected Skill requires running local scripts or an external generator unavailable here, report the missing capability honestly or ask before falling back to code-drawn PixelSpec."
            : "Use the built-in image tools for artwork and image edits. Compose a visual prompt from the request, preserving explicit prompts and settings. Use create_artifact for documents, SVG or code-drawn PixelSpec. If local generation is unavailable, describe the setup needed, never silently substitute a code drawing. No project writes, shell or Python. A text block alone cannot deliver a file."
        : escapedArtifact
          ? runtimeV2CommandTaskReadyForConclusion(aggregate)
            ? "Verified deliverable available. Refer to delivered workspace files or attachments accurately. Mention any code-drawn image is rendered locally without an image model. Finish when all requested outputs are ready."
            : "Workspace execution and shell tools are unlocked for the loaded Skill. Follow its workflow. If the script supports -o, --out or --output, pass one literal output path so the runtime can verify the file. Keep the final non-empty file available for any required checks."
          : "",
      input.priorPartialLengthTruncation
        ? `The previous model response hit the output token limit (finish_reason=length${
            input.priorPartialLengthTruncation.outputTokens
              ? `, ${input.priorPartialLengthTruncation.outputTokens} output tokens`
              : ""
          }) after emitting [${input.priorPartialLengthTruncation.toolNames.join(", ")}]; any trailing text or unclosed tool call was truncated and discarded by the server. Keep your next tool call concise, avoid giant inline payloads (such as huge create_artifact content), and use scripts or targeted files instead.`
        : "",
      input.fullAccess && !confinedAttachment ? [
        input.globalChatRoot
          ? "Full Access is on in Global Chat. There is no project. Use absolute local paths for files on this computer. Relative paths and the default command cwd refer to this session's temporary folder " + JSON.stringify(input.globalChatRoot) + "."
          : "Full Access is on for this session. Available file tools accept literal absolute local paths outside the workspace. Relative paths and apply_patch stay workspace-scoped.",
        toolNames.has("run_command") ? "run_command accepts absolute paths and cwd. Use exact paths without ~ or variable expansion. For directory or binary maintenance, verify targets and use a precise command. Destructive operations require individual approval." : "",
      ].filter(Boolean).join(" ") : "",
      localCheck,
      playMode,
      recovery,
      input.projectValidationReceipt,
      suggestContentCheck
        ? "For a prose deliverable, a finite command can assert expected file contents and exit nonzero on mismatch. File statistics alone cannot establish correctness. Keep any other requested work and checks in scope."
        : "",
      uncompiled.length
        ? `Changed files outside the compiler check (${uncompiled.length}): ${JSON.stringify(uncompiled.slice(0, 12))}. Check these directly, for example with a finite assertion on the expected contents or relationships.`
        : "",
      lastCheck && lastCheck.type === "validation.completed" && lastCheck.failureKind === "not_executed" &&
          lastCheck.sequence > (lastChange?.sequence ?? -1)
        ? "The last validation did not run. Choose an available check that can actually fail on an incorrect result."
        : "",
      contractCoverage
        ? (() => {
            const allowedTargets = runtimeV2ExecutionContractMutationTargets(executionContract);
            const deleteTargets = executionContract
              ? [...new Set(executionContract.changes.filter(change => change.operation === "delete").flatMap(change => change.targets))]
              : [];
            const scopeNote = allowedTargets.length === 0
              ? "Contract is preserve-only: no workspace file edits or deletions are authorized; revise the contract first if a change is needed."
              : `Authorized contract file scope: ${JSON.stringify(allowedTargets)}${deleteTargets.length ? ` (deletions: ${JSON.stringify(deleteTargets)})` : " (no deletions authorized)"}.`;
            return `Execution contract coverage (current mutation boundary): ${JSON.stringify(contractCoverage)}. ${scopeNote} Complete the missing targets and declared checks before a success report.`;
          })()
        : "",
      latestResult?.type === "tool.completed" && latestResult.receiptOrigin === "replayed"
        ? input.phaseLanguage === "zh" ? "上次读取复用了已有结果。" : "The last read reused a cached result." : "",
      uncertain.length
        ? "Interrupted: " + JSON.stringify(uncertain.slice(-4).map(item => item.payload.toolName)) + ". " + UNCERTAIN_EFFECT_NOTICE
        : "",
      !uncertain.length && workspaceChange === "pending" && !input.command.payload.explainImplementationScope &&
        input.command.payload.contractRejectionRepair !== "read_unread_then_retry" &&
        !(checklist && aggregate && executionDeliveryProgress(aggregate)?.stage === "stalled")
        ? canRecordParallelContract
          ? input.phaseLanguage === "zh"
            ? "用户要求的修改还未落地。已有信息足以确定改动时，若涉及多步骤或多文件，先用 update_tasks 列出目标与验收项（需并行修改多个独立文件时先调用 record_execution_contract），再动手实施并验证；单一简单改动可直接修改。"
            : "The requested workspace change is still pending. Once you have enough evidence, for multi-step or multi-file work record targets and checks with update_tasks first (and call record_execution_contract before editing independent files in parallel), then implement and verify; for a single simple edit, proceed directly."
          : needsChecklistReminder
            ? input.phaseLanguage === "zh"
              ? "用户要求的修改还未落地。已有信息足以确定改动时，若涉及多步骤或多文件，先用 update_tasks 列出目标与验收项再动手实施并验证；单一简单改动可直接修改。"
              : "The requested workspace change is still pending. Once you have enough evidence, for multi-step or multi-file work record targets and checks with update_tasks first, then implement and verify; for a single simple edit, proceed directly."
            : input.phaseLanguage === "zh"
              ? "用户要求的修改还未落地。已有信息足以确定下一步改动时，就动手实施并验证。"
              : "The requested workspace change is still pending. Once you have enough evidence for the next change, implement it and verify the result."
        : "",
      modeInstruction,
      !attachment && !controls.length && !commandReceiptReady && !canReportValidation && !checked && input.projectValidationCommands.length
        ? `Project validation commands from ${manifests.join(", ")}: ${input.projectValidationCommands.map((option) => JSON.stringify(option.command)).join(", ")}. Call run_command with a command that covers the outstanding check, then continue from its result.`
        : "",
      retry.length ? `Outstanding failed checks: ${JSON.stringify(retry.map(({ command, cwd }) => ({ command, cwd })))}. Recheck after addressing the cause. An unrelated pass cannot clear a failure.` : "",
      coverageGaps.length ? `Checks exited zero without confirmed coverage: ${JSON.stringify(coverageGaps.map(({ command, cwd }) => ({ command, cwd })))}. Do not repeat them unchanged. Use a scoped required check or an execution contract that covers the affected inputs.` : "",
      pendingLocations.length ? `Other diagnostics refer to unchanged sources already inspected: ${JSON.stringify(pendingLocations)}. Reuse their evidence. Correct remaining causes or run the check directly if an indirect fix addresses them.` : "",
      limitedScope || (hints.length ? `Select finite checks for all changed languages. Use required checks that actually cover the changes. If scripts can silently skip work or only launch a probe, use direct inline assertions that exit nonzero on mismatch. These are suggestions only: ${JSON.stringify(hints)}. Syntax checks cannot establish behavior. Correct actual failures and rerun affected checks.` : ""),
      runtimeV2CurrentToolSurfaceInstruction(
        input.tools,
        input.structuredActionRequired,
      ),
      questions === "if_needed"
        ? "The user welcomes clarification. If a material choice remains unclear after checking available evidence, call ask_user_questions alone with a recommendation and alternatives. Otherwise continue."
        : "",
      !validationOutcome && aggregate && input.command.payload.modelImplementationAllowed === true && toolNames.has("spawn_subagent")
        ? implementationSuggestion(
            aggregate,
            coverage,
            Math.max(
              0,
              Math.floor(Number(input.command.payload.remainingSubagentCapacity) || 0) -
                (Array.isArray(input.command.payload.activeSubagents) ? input.command.payload.activeSubagents.length : 0),
            ),
          ) : "",
      verification,
      outcomeGuidance,
      observedFrame && observedFrame.type === "validation.completed"
        ? `Most recent check with an image ${JSON.stringify({ passed: observedFrame.passed, ...observedFrame.observations })}. Only true fields were observed. Compare the actual state with the request and any adopted findings. A capture alone proves neither behavior nor visual correctness. Investigate mismatches or state what remains unverified.`
        : "",
      input.gameViewInstruction(),
      input.commentaryLanguageReminder &&
        !canReportValidation &&
        (requestMode === "execute" || requestMode === "validate") &&
        commentaryLanguageHint &&
        !modeInstruction.includes(commentaryLanguageHint)
        ? commentaryLanguageHint
        : "",
    ].filter(Boolean).join("\n") + citations,
    };
  };
}

function resolveWorstCaseNextToolDefinitions(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly currentTools: readonly ToolDefinition[];
  readonly objectiveText: string;
  readonly readOnly: boolean;
  readonly preferredValidation: string;
}): ToolDefinition[] {
  if (input.readOnly || !input.ports.live?.authorization) {
    return [...input.currentTools];
  }
  const authorization = authorizationFor(input.ports);
  const available = runtimeV2ParentTools(input.ports, input.objectiveText);
  const collaborationAllowed = input.command.payload.collaborationAllowed !== false;
  const baseCommand: RuntimeV2Command = {
    ...input.command,
    payload: {
      ...input.command.payload,
      mode: "execute",
      collaborationAllowed,
      ...(collaborationAllowed ? {
        remainingSubagentCapacity: Math.max(
          1,
          Number(input.command.payload.remainingSubagentCapacity) || 1,
        ),
        delegationHints: Array.isArray(input.command.payload.delegationHints) &&
            input.command.payload.delegationHints.length > 0
          ? input.command.payload.delegationHints
          : [{ id: "budget-probe" }],
        activeSubagents: [{ id: "budget-probe" }],
      } : {}),
    },
  };
  const executeTools = selectRuntimeV2ProviderToolDefinitions({
    ports: input.ports,
    command: baseCommand,
    available,
    capabilityRegistry: authorization.capabilityRegistry,
    actionWindow: null,
  });
  const validateTools = selectRuntimeV2ProviderToolDefinitions({
    ports: input.ports,
    command: {
      ...baseCommand,
      payload: { ...baseCommand.payload, mode: "validate" },
    },
    available,
    capabilityRegistry: authorization.capabilityRegistry,
    actionWindow: "validation_handoff",
    correctiveValidationCommand: input.preferredValidation,
  });
  const candidates = [input.currentTools, executeTools, validateTools].map(tools =>
    projectProviderToolPrefix(input.ports.live, input.command.run, tools));
  return candidates.reduce<ToolDefinition[]>(
    (widest, candidate) =>
      JSON.stringify(candidate).length > JSON.stringify(widest).length
        ? [...candidate]
        : widest,
    [...input.currentTools],
  );
}

/** Snapshot next-request fixed token bounds using worst-case post-read tool schemas and phase instructions. */
export function buildRuntimeV2NextRequestReadBudget(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly aggregate: TurnAggregateV1 | null;
  readonly providerTools: readonly ToolDefinition[];
  readonly canonicalDecisionConversation: readonly AgentMessage[];
  readonly providerEffectFacts: ReturnType<typeof deriveRuntimeV2ProviderEffectFacts>;
  readonly pruneStaleExamplesForAlternativeRecovery: boolean;
  readonly readOnly: boolean;
  readonly preferredValidation: string;
  readonly budget?: RuntimeContextBudget | null;
  readonly inputBudget: number | null;
  readonly maxOutputTokens: number;
  readonly needsConcludePrompt: boolean;
  readonly toolSchemaTokens: number;
  readonly textEnvelope: boolean;
  readonly concludeInstructions: readonly AgentMessage[];
  readonly gameView: { readonly messages: ReturnType<typeof runtimeV2GameViewRequestContext>["messages"] };
  readonly projectHistory: (messages: AgentMessage[]) => AgentMessage[];
  readonly measureMessages: (messages: AgentMessage[]) => number;
  readonly decisionBase: RuntimeV2DecisionInstructionBase;
  readonly decisionInstructionFor: (coverage: readonly RuntimeV2MaterializedSourceCoverage[]) => AgentMessage;
}): RuntimeV2NextRequestReadBudgetContext | undefined {
  const { budget } = input;
  const nextRequestInputBudget = budget
    ? input.readOnly
      ? Math.min(
          input.inputBudget ?? Infinity,
          Math.max(0, budget.contextLimit - input.maxOutputTokens - (input.needsConcludePrompt ? 40 : 0)),
        )
      : input.inputBudget
    : null;
  if (!budget || nextRequestInputBudget === null) return undefined;

  const worstCaseNextTools = resolveWorstCaseNextToolDefinitions({
    ports: input.ports,
    command: input.command,
    currentTools: input.providerTools,
    objectiveText: input.aggregate?.objective?.text || "",
    readOnly: input.readOnly,
    preferredValidation: input.preferredValidation,
  });
  const protectedAnchorMessages = extractProtectedNextRequestAnchors({
    canonicalDecisionConversation: input.canonicalDecisionConversation,
    effects: input.providerEffectFacts,
    pruneStaleExamplesForAlternativeRecovery: input.pruneStaleExamplesForAlternativeRecovery,
    readOnly: input.readOnly,
  });

  return {
    inputBudget: nextRequestInputBudget,
    staticReadWindowChars: budget.readWindowChars,
    measureMessages: input.measureMessages,
    protectedAnchorMessages,
    measureNextFixedTokens: (acceptedReadTargets) => {
      const syntheticTargets = [
        ...new Set(acceptedReadTargets.map((target) => target.trim()).filter(Boolean)),
      ];
      // Only the incoming batch must fit. Older source pairs and their
      // editable ranges compete for spare room when the request is assembled.
      const syntheticCoverage = syntheticTargets.map(target => ({
        target,
        version: `sha256-${"0".repeat(64)}`,
        totalLines: 9_999,
        windows: [{ startLine: 1, endLine: 9_999, content: "" }],
        complete: true,
      }));
      const nextDecisionCandidates = [
        input.decisionInstructionFor(syntheticCoverage),
        input.decisionInstructionFor([]),
      ];
      if (!input.readOnly) {
        const buildWorstCaseDecision = (
          modeOverride: "execute" | "validate",
          sourceOnly: boolean,
        ) =>
          buildRuntimeV2DecisionInstruction({
            ...input.decisionBase,
            command: {
              ...input.command,
              payload: { ...input.command.payload, mode: modeOverride },
            },
            tools: worstCaseNextTools,
            coverage: syntheticCoverage,
            sourceOnlyFrontier: sourceOnly && syntheticCoverage.length > 0,
            actionWindow: null,
            structuredActionRequired: true,
          });
        nextDecisionCandidates.push(
          buildWorstCaseDecision("execute", true),
          buildWorstCaseDecision("validate", false),
        );
      }
      const nextProtocolInstructions = input.textEnvelope
        ? [
            {
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: containsProviderTextEnvelopePrompt(
                input.ports.context.phaseLanguage,
                true,
              ),
            },
            {
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: compactTextEnvelopeCatalog(worstCaseNextTools),
            },
            ...input.concludeInstructions,
          ]
        : input.concludeInstructions;
      const prefix: AgentMessage[] = [{ role: "user", content: "" }];
      const prefixTokens = input.measureMessages(prefix);
      const worstToolTokens = input.textEnvelope
        ? 0
        : Math.max(input.toolSchemaTokens, estimateTokens(JSON.stringify(worstCaseNextTools)));
      const worstInstructionTokens = Math.max(
        ...nextDecisionCandidates.map((decisionMessage) =>
          input.measureMessages([
            ...prefix,
            ...input.projectHistory([decisionMessage, ...nextProtocolInstructions]),
            ...input.gameView.messages,
          ]) - prefixTokens
        ),
      );
      return worstToolTokens + worstInstructionTokens;
    },
  };
}
