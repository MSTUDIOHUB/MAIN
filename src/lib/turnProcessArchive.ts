import {
  compactToolPresentationTarget,
  deriveToolIntentSummary,
  deriveToolPhase,
  getToolPresentationLabel,
  isShellCommandTool,
  type ToolPresentationLanguage,
} from "./toolPresentation";
import type { ProgressNarrationPhase } from "./progressNarration";
import { isTurnInterimFeedbackBlock, isWorkPlanMilestoneBlock } from "./capsuleModelFeedback";
import { isInternalRuntimeProgressBlock } from "./runtimeProgressVisibility";
import { normalizeTurnRuntimePhase, type TurnRuntimePhase } from "./turnPhase";
import { deriveThoughtDisplay } from "./thoughtDisplay";
import { buildToolResultPresentation } from "./toolResultPresentation";
import {
  isPlanCandidateBlock,
  isPlanGenerationFailureBlock,
  isReviewablePlanBlock,
} from "./chat/chatBlockVisibility";
import { isValidationVisualSystemBlock } from "./validationVisual";

export type TurnArchiveStepKind = "thinking" | "discover" | "inspect" | "edit" | "command" | "verify" | "blocked" | "message";
export type TurnArchiveStepStatus = "running" | "done" | "failed" | "rejected" | "not_executed" | "blocked";

function isStoppedStepStatus(status: TurnArchiveStepStatus): boolean {
  return status === "failed" || status === "rejected" || status === "not_executed" || status === "blocked";
}

export interface TurnArchiveStep {
  id: string;
  kind: TurnArchiveStepKind;
  status: TurnArchiveStepStatus;
  intent: string;
  why: string;
  action: string;
  result: string;
  next: string;
  note: string;
  summary: string;
  phase?: TurnRuntimePhase;
  targets: string[];
  items: any[];
  activity?: ActivityCell;
  expandedByDefault: boolean;
  sourceIndex: number;
  sourceEndIndex: number;
}

export type ActivityCellKind =
  | "exploring"
  | "edit"
  | "command"
  | "browser"
  | "plan"
  | "approval"
  | "blocked"
  | "message"
  | "thinking";

export interface ActivityMetrics {
  tools: number;
  filesRead: number;
  directoriesListed: number;
  searches: number;
  outlinesRead: number;
  documentsRead: number;
  tablesAnalyzed: number;
  filesCreated: number;
  filesEdited: number;
  commandsRun: number;
  browserValidations: number;
  terminalReads: number;
  blocked: number;
  failed: number;
  cached: number;
}

export interface ActivityCell {
  kind: ActivityCellKind;
  status: TurnArchiveStepStatus;
  purposeKey: string;
  label: string;
  title: string;
  summary: string;
  targets: string[];
  metrics: ActivityMetrics;
  items: any[];
  latestEvidence: string;
  recoveryHint: string;
  evidenceExcerpt: string;
  observedFact: string;
  hypothesisStatus: "confirmed" | "unverified" | "blocked";
  sourceToolCallIds: string[];
}

export interface TurnProcessArchiveCounts {
  discover: number;
  inspect: number;
  edit: number;
  command: number;
  verify: number;
  blocked: number;
  failed: number;
  rejected: number;
  message: number;
  thought: number;
  table: number;
}

export interface TurnProcessArchiveModel {
  blocks: any[];
  steps: TurnArchiveStep[];
  counts: TurnProcessArchiveCounts;
  totalCount: number;
  stepCount: number;
  summaryText: string;
  currentJudgment: string;
  previewTargets: string[];
}

function normalizeLanguage(language?: ToolPresentationLanguage): ToolPresentationLanguage {
  return language === "en" ? "en" : "zh";
}

function isToolBlock(block: any): boolean {
  return block?.type === "tool";
}

function getSemanticToolName(block: any): string {
  return String(block?.executionName || block?.toolName || "");
}

function hasTerminalMutationDiff(block: any): boolean {
  if (!isToolBlock(block) || !block.diff) return false;
  const status = String(block.toolStatus || block.status || "").toLowerCase();
  return status === "executed" || status === "failed" || status === "error";
}

function isThoughtBlock(block: any): boolean {
  return block?.type === "thought" && String(block.content || "").trim().length > 0;
}

function isProgressBlock(block: any): boolean {
  return block?.type === "progress";
}

function isDurableRuntimeV2TimelineStep(step: Pick<TurnArchiveStep, "items">): boolean {
  return step.items.some((item) =>
    isProgressBlock(item) &&
    String(item.dedupeKey || "").startsWith("runtime-v2-timeline:")
  );
}

function getLatestThoughtBlock(blocks: any[]): any | null {
  return [...blocks].reverse().find(isThoughtBlock) || null;
}

function isFinalConclusionBlock(block: any, finalVisibleAgentIndex: number, blockIndex: number): boolean {
  return block?.type === "agent" && blockIndex === finalVisibleAgentIndex;
}

function isQuestionnaireAnchorBlock(block: any): boolean {
  if (!block || block.type !== "agent") return false;
  if (block.choiceRequest?.questionnaire) return true;
  return /^plan-questionnaire-\d+:/.test(String(block.choiceRequest?.requestId || ""));
}

function isProcessArchiveCandidate(block: any, finalVisibleAgentIndex: number, blockIndex: number): boolean {
  if (!block || block.type === "user") return false;
  if (isQuestionnaireAnchorBlock(block)) return false;
  if (isWorkPlanMilestoneBlock(block)) return false;
  if (isFinalConclusionBlock(block, finalVisibleAgentIndex, blockIndex)) return false;
  if (isPlanGenerationFailureBlock(block)) return false;
  if (isPlanCandidateBlock(block) && !isReviewablePlanBlock(block)) return false;
  if (block.type === "agent" && block.archivedProposal) return false;
  if (block.type === "system") {
    return block.variant !== "context_compression" &&
      block.variant !== "plan_quality_gate" &&
      block.variant !== "plan_execution_checkpoint" &&
      !isValidationVisualSystemBlock(block) &&
      block.variant !== "execution_checkpoint";
  }
  return block.type === "tool" || block.type === "progress" || block.type === "thought" || block.type === "jobList" || block.type === "agent" || block.type === "system";
}

function isLiveProcessCandidate(block: any): boolean {
  if (!block || block.type === "user" || block.type === "thought") return false;
  if (isQuestionnaireAnchorBlock(block)) return false;
  if (isWorkPlanMilestoneBlock(block)) return false;
  if (isPlanGenerationFailureBlock(block)) return false;
  if (block.type === "agent") {
    if (block.streaming || block.archivedProposal) return false;
    // The live choice control owns the pending decision. Counting its anchor
    // here would show a completed approval before the user has responded.
    if (block.choiceRequest && block.options?.length) return false;
    if (isPlanCandidateBlock(block) && !isReviewablePlanBlock(block)) return false;
    return (
      block.hiddenProcess === true ||
      block.visibility === "assistant_update" ||
      block.visibility === "stage_summary" ||
      block.visibility === "user_progress"
    );
  }
  if (block.type === "progress") return true;
  if (block.type === "system") {
    return block.variant !== "context_compression" &&
      block.variant !== "plan_quality_gate" &&
      block.variant !== "plan_execution_checkpoint" &&
      !isValidationVisualSystemBlock(block) &&
      block.variant !== "execution_checkpoint";
  }
  if (block.type === "tool") {
    const status = String(block.toolStatus || block.status || "").toLowerCase();
    return status === "executed" || status === "running" || status === "failed" || status === "error" || status === "rejected";
  }
  return block.type === "jobList" || block.type === "system";
}

function mapToolStatus(block: any): TurnArchiveStepStatus {
  if (block?.toolOutcome === "not_executed" || block?.toolOutcome === "blocked") return block.toolOutcome;
  const status = String(block?.toolStatus || block?.status || "").toLowerCase();
  if (status === "failed" || status === "error") return "failed";
  if (status === "rejected") return "rejected";
  if (status === "running" || status === "pending" || status === "pending_review") return "running";
  return "done";
}

/** One count per visible step, including retries. Separate failed requests
 * to start a child from failures during the work itself. */
export function summarizeTurnActivityIssues(
  steps: readonly Pick<TurnArchiveStep, "status" | "items">[],
  language: ToolPresentationLanguage,
  options: { readonly validationPassed?: boolean } = {},
) {
  const zh = language === "zh";
  let failed = 0, blocked = 0, notRun = 0, delegationFailed = 0, commandFailed = 0;
  for (const step of steps) {
    if (step.status === "blocked" || step.status === "rejected") blocked++;
    if (step.status === "not_executed") notRun++;
    if (step.status !== "failed") continue;
    failed++;
    const tools = step.items.filter(item => isToolBlock(item) && mapToolStatus(item) === "failed").map(getSemanticToolName);
    if (tools.length && tools.every(name => name === "spawn_subagent" || name === "schedule_subagents")) delegationFailed++;
    if (tools.length && tools.every(name => name === "run_command" || name === "execute_command")) commandFailed++;
  }
  const other = failed - delegationFailed;
  const commandsOnly = delegationFailed && commandFailed === other;
  // Earlier failed commands superseded by a passing current-version check are
  // debugging history, not open problems.
  const recovered = Boolean(options.validationPassed) && delegationFailed === 0 && other > 0 && commandFailed === other;
  const label = [
    other > 0 && (recovered
      ? zh ? `过程调试失败 ${other}（已通过复验）` : `${other} check ${other === 1 ? "retry" : "retries"} recovered`
      : commandsOnly
      ? zh ? `命令失败 ${other}` : `${other} commands failed`
      : zh ? `失败 ${other}` : `${other} failed`),
    delegationFailed > 0 && (zh ? `委派失败 ${delegationFailed}` : `${delegationFailed} delegations failed`),
    blocked > 0 && (zh ? `受阻 ${blocked}` : `${blocked} blocked`),
    notRun > 0 && (zh ? `未执行 ${notRun}` : `${notRun} not run`),
  ].filter(Boolean).join(" · ");
  return { failed, unresolvedFailed: recovered ? 0 : failed, recoveredFailed: recovered ? other : 0, delegationFailed, blocked, notRun, label };
}

function isContextPhase(kind: TurnArchiveStepKind): boolean {
  return kind === "discover" || kind === "inspect";
}

function getToolStepKind(block: any): TurnArchiveStepKind {
  const semanticToolName = getSemanticToolName(block);
  const status = mapToolStatus(block);
  if (
    EDIT_ACTIVITY_TOOL_NAMES.has(semanticToolName) &&
    (
      hasTerminalMutationDiff(block) ||
      status === "failed" ||
      status === "rejected"
    )
  ) {
    return "edit";
  }
  const phase = deriveToolPhase({
    toolName: semanticToolName,
    target: String(block?.target || ""),
    status: String(block?.status || ""),
    toolStatus: String(block?.toolStatus || ""),
  });
  if (phase === "blocked") return "blocked";
  return phase as TurnArchiveStepKind;
}

function getProgressStepKind(phase: ProgressNarrationPhase | string): TurnArchiveStepKind {
  if (phase === "blocked") return "blocked";
  if (phase === "editing") return "edit";
  if (phase === "verifying") return "verify";
  if (phase === "investigating") return "inspect";
  if (phase === "understanding" || phase === "summarizing") return "message";
  return "message";
}

function mapProgressStatus(block: any): TurnArchiveStepStatus {
  const status = String(block?.status || "").toLowerCase();
  if (status === "failed") return "failed";
  if (status === "running") return "running";
  return "done";
}

function compactTarget(block: any, language: ToolPresentationLanguage): string {
  if (isProgressBlock(block)) {
    const targets = Array.isArray(block.targets) ? block.targets : [];
    return String(targets[0] || block.target || "").trim();
  }
  if (!isToolBlock(block)) return "";
  return compactToolPresentationTarget(
    String(block.target || ""),
    getSemanticToolName(block),
    language,
  );
}

function uniqueTargets(blocks: any[], language: ToolPresentationLanguage): string[] {
  const targets: string[] = [];
  for (const block of blocks) {
    const target = compactTarget(block, language);
    if (target && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

function firstMeaningfulLine(text: string): string {
  return String(text || "")
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .find(Boolean) || "";
}

function compactLine(text: string, maxChars = 180): string {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trim()}...`;
}

function compactMarkdownSnippet(text: string, maxChars = 180): string {
  const normalized = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/<\/?(?:analysis|thought|thinking|reasoning)(?:\s[^>]*)?>/gi, " ")
    .replace(/\b(?:thought|analysis|thinking|reasoning)\b[:：]?/gi, " ")
    .replace(/^(?:因为|原因|下一步|正在做|证据)\s*[:：]\s*/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trim()}...`;
}

const PROCESS_NOTE_TARGET_RE = /`?(?:(?:\.{1,2}\/|\/)?(?:[\w@()[\]. -]+[\\/])+)?[\w@()[\]. -]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|sass|html?|mdx?|json|ya?ml|toml|rs|lock|svg|png|jpe?g|gif|webp|ico|icns)`?/gi;

function stripProcessNoteTargetNoise(text: string): string {
  return String(text || "")
    .replace(PROCESS_NOTE_TARGET_RE, "<target>")
    .replace(/`[^`]{1,120}`/g, (match) => {
      return /[\\/]|\.tsx?|\.jsx?|\.css|\.html?|\.mdx?|\.json|\.ya?ml|\.toml|\.rs|npm|node|cargo|npx|pnpm|bun|yarn/i.test(match)
        ? "`<target>`"
        : match;
    });
}

function normalizeProcessNoteForCompare(text: string): string {
  return stripProcessNoteTargetNoise(text)
    .toLowerCase()
    .replace(/[，。！？；：,.!?;:、"'“”‘’`*_~\-\s]+/g, "")
    .replace(/\s+/g, "")
    .trim();
}

function processNotesOverlap(left: string, right: string): boolean {
  const a = normalizeProcessNoteForCompare(left);
  const b = normalizeProcessNoteForCompare(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 14 && b.length >= 14 && (a.includes(b) || b.includes(a));
}

function isLowValueProcessNote(text: string): boolean {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  const normalizedWithoutTargets = stripProcessNoteTargetNoise(normalized).replace(/<target>/g, "目标文件");
  if (!normalized) return true;
  if (/^我会执行下一步工具动作[:：]/.test(normalized)) return true;
  if (/^I will run the next tool action:/i.test(normalized)) return true;
  if (/^(?:我(?:会|将|要|需要)?\s*)?(?:继续|先|再)?\s*(?:按(?:照)?|根据)?(?:同一)?(?:方案|计划|策略)?\s*(?:修改|编辑|更新|调整|处理|应用|落地)(?:目标|相关|当前|这些|上述|对应|项目)?(?:文件|代码|样式|内容|改动)?[。.!！]*$/i.test(normalizedWithoutTargets)) return true;
  if (/^(?:I(?:'ll| will| need to)?\s*)?(?:continue|first|next)?\s*(?:apply|make|perform|do|edit|update|change|modify)(?:\s+the)?(?:\s+planned|\s+target|\s+related|\s+current)?(?:\s+file|\s+files|\s+change|\s+changes|\s+edit|\s+edits)?\.?$/i.test(normalizedWithoutTargets)) return true;
  if (/^(?:让我|我(?:会|将|要|需要|继续|正在)|接下来|现在)?\s*(?:继续|再|先)?\s*(?:读取|检查|查看|分析|梳理|确认)(?:(?:剩余|更多|相关|关键|必要)\s*)*(?:的)?(?:文件|内容|上下文|实现|代码)?[。.!！]*$/i.test(normalized)) return true;
  if (/^(?:let me|i(?:'ll| will| need to| am going to)?|next)?\s*(?:continue|keep|first)?\s*(?:read|check|inspect|look at|analyze)\s+(?:the\s+)?(?:remaining|more|relevant|key)?\s*(?:files?|content|context|implementation|code)\.?$/i.test(normalized)) return true;
  if (/等待(?:可见回复|模型|下一步动作|工具结果)|waiting for (?:the )?(?:model|next step|tool result)/i.test(normalized)) return true;
  return false;
}

function extractReasoningNoteFromText(
  text: string,
  language: ToolPresentationLanguage,
  maxLines = 3,
): string {
  const display = deriveThoughtDisplay(String(text || ""), {
    language,
    mode: "latest",
    density: "adaptive",
    maxSummaryLines: maxLines,
  });
  const usefulLines = display.summaryLines
    .map((line) => line.trim())
    .filter((line) => line && !isLowValueProcessNote(line));
  if (usefulLines.length === 0) return "";
  return compactLine(usefulLines.join(language === "zh" ? " " : " "), 320);
}

function isReasoningSourceBlock(block: any, includeThoughts: boolean): boolean {
  if (!block) return false;
  if (block.type === "thought") return includeThoughts;
  if (block.type === "agent") return block.hiddenProcess === true && String(block.content || "").trim().length > 0;
  return false;
}

function findNearestReasoningNote(input: {
  sourceBlocks: any[];
  beforeIndex: number;
  kind: TurnArchiveStepKind;
  language: ToolPresentationLanguage;
  includeThoughts: boolean;
}): string {
  const maxLookback = 10;
  for (let index = Math.min(input.beforeIndex - 1, input.sourceBlocks.length - 1); index >= 0 && input.beforeIndex - index <= maxLookback; index -= 1) {
    const block = input.sourceBlocks[index];
    if (!isReasoningSourceBlock(block, input.includeThoughts)) continue;
    const note = extractReasoningNoteFromText(String(block.content || ""), input.language);
    if (note && noteMatchesStepKind(note, input.kind)) return note;
  }
  return "";
}

function noteMatchesStepKind(note: string, kind: TurnArchiveStepKind): boolean {
  const text = String(note || "").toLowerCase();
  if (!text) return false;
  if (kind === "message" || kind === "thinking" || kind === "blocked") return true;
  if (kind === "discover" || kind === "inspect") {
    return /定位|搜索|读取|检查|查看|确认|审计|日志|上下文|范围|实现|文件|代码|look|read|inspect|check|search|scope|context|log|implementation|file/.test(text) &&
      !/最终回复|整理验证结果|完成实现|final response|validation result/.test(text);
  }
  if (kind === "edit") {
    return /修改|修复|调整|实现|接入|补充|落到|改成|rewrite|change|fix|edit|implement|wire|update/.test(text);
  }
  if (kind === "verify") {
    return /验证|测试|回归|构建|build|test|verify|regression|check result/.test(text) &&
      !/准备验证|整理验证结果|prepare.*validat|organize.*validat/.test(text);
  }
  if (kind === "command") {
    return /命令|运行|执行|终端|command|run|terminal|shell/.test(text);
  }
  return true;
}

function getBlockResultLine(block: any, language: ToolPresentationLanguage): string {
  if (isProgressBlock(block)) return firstMeaningfulLine(String(block.evidence || block.action || block.why || block.title || ""));
  if (isToolBlock(block) && (block.toolStatus === "executed" || block.toolOutcome === "succeeded")) {
    const read = buildToolResultPresentation({ toolName: getSemanticToolName(block), message: block.message, language });
    if (read.kind === "text" && read.parsed) return read.meta[0] || firstMeaningfulLine(read.text);
  }
  return firstMeaningfulLine(String(block?.observationSummary || block?.message || block?.summary || block?.resultPreview || block?.output || block?.content || ""));
}

function makeTargetSummary(targets: string[], language: ToolPresentationLanguage): string {
  const visible = targets.slice(0, 3).filter(Boolean);
  const hiddenCount = Math.max(0, targets.length - visible.length);
  const joined = visible.join(language === "zh" ? "、" : ", ");
  if (!joined) return "";
  return hiddenCount > 0 ? `${joined} +${hiddenCount}` : joined;
}

function compactActivityTargetForTitle(target: string, toolName = ""): string {
  // A command is not a path. Its last slash may be in a redirect or a script.
  if (isShellCommandTool(toolName)) return compactLine(target, 80);
  const normalized = String(target || "").replace(/[\\/]+$/g, "").trim();
  if (!normalized) return "";
  if (toolName === "grep_search" || toolName === "glob_search" || toolName.startsWith("repo_map_")) {
    return compactLine(normalized, 72);
  }
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return compactLine(parts[parts.length - 1] || normalized, 56);
}

function toolActionForActivityTitle(block: any, language: ToolPresentationLanguage): string {
  if (!isToolBlock(block) && !isProgressBlock(block)) return "";
  const toolName = getSemanticToolName(block);
  const target = compactActivityTargetForTitle(String(block.target || compactTarget(block, language) || ""), toolName);
  const rawTarget = target || (language === "zh" ? "目标" : "target");
  if (language === "en") {
    if (toolName === "load_skill") return `read Skill ${rawTarget}`;
    if (toolName === "grep_search" || toolName === "glob_search" || toolName === "knowledge_search") return `searched ${rawTarget}`;
    if (toolName === "read_file" || toolName === "read_document" || toolName === "knowledge_get_excerpt") return `read ${rawTarget}`;
    if (toolName === "get_file_outline") return `outlined ${rawTarget}`;
    if (toolName === "list_directory" || toolName === "get_project_skeleton") return `scanned ${rawTarget}`;
    if (toolName === "analyze_tabular_document" || toolName === "query_tabular_document") return `analyzed ${rawTarget}`;
    if (toolName === "write_file") return `wrote ${rawTarget}`;
    if (EDIT_ACTIVITY_TOOL_NAMES.has(toolName)) return `edited ${rawTarget}`;
    if (toolName === "run_command" || toolName === "execute_command") return `ran ${rawTarget}`;
    if (toolName === "browser_evaluate") return `validated ${rawTarget}`;
    if (toolName === "computer_use") return `controlled ${rawTarget}`;
    if (toolName === "spawn_subagent" || toolName === "schedule_subagents") return `spawned subagent ${rawTarget}`;
    if (toolName === "wait_subagents" || toolName === "join_subagents") return `joined subagent ${rawTarget}`;
    return toolName ? `${toolName} ${rawTarget}` : "";
  }
  if (toolName === "load_skill") return `读取技能 ${rawTarget}`;
  if (toolName === "grep_search" || toolName === "glob_search" || toolName === "knowledge_search" || toolName.startsWith("repo_map_")) return `搜索 ${rawTarget}`;
  if (toolName === "read_file" || toolName === "read_document" || toolName === "knowledge_get_excerpt") return `读取 ${rawTarget}`;
  if (toolName === "get_file_outline") return `查看结构 ${rawTarget}`;
  if (toolName === "list_directory" || toolName === "get_project_skeleton") return `扫描 ${rawTarget}`;
  if (toolName === "analyze_tabular_document" || toolName === "query_tabular_document") return `分析 ${rawTarget}`;
  if (toolName === "write_file") return `写入 ${rawTarget}`;
  if (EDIT_ACTIVITY_TOOL_NAMES.has(toolName)) return `编辑 ${rawTarget}`;
  if (toolName === "run_command" || toolName === "execute_command") return `运行 ${rawTarget}`;
  if (toolName === "browser_evaluate") return `验证 ${rawTarget}`;
  if (toolName === "computer_use") return `控制 ${rawTarget}`;
  if (toolName === "spawn_subagent" || toolName === "schedule_subagents") return `派发子智能体 ${rawTarget}`;
  if (toolName === "wait_subagents" || toolName === "join_subagents") return `汇合子智能体 ${rawTarget}`;
  return toolName ? `${toolName} ${rawTarget}` : "";
}

function makeActivityActionSummary(items: any[], language: ToolPresentationLanguage): string {
  const actions: Array<{ text: string; count: number }> = [];
  const seen = new Map<string, number>();
  for (const item of items) {
    const action = toolActionForActivityTitle(item, language);
    if (!action) continue;
    const key = action.toLowerCase();
    const existingIndex = seen.get(key);
    if (existingIndex != null) {
      actions[existingIndex].count += 1;
      continue;
    }
    if (actions.length >= 3) continue;
    seen.set(key, actions.length);
    actions.push({ text: action, count: 1 });
  }
  const visibleActionCount = actions.reduce((sum, action) => sum + action.count, 0);
  const totalActionCount = items.filter((item) => isToolBlock(item) || isProgressBlock(item)).length;
  const extra = Math.max(0, totalActionCount - visibleActionCount);
  if (actions.length === 0) return "";
  const rendered = actions.map((action) =>
    action.count > 1 ? `${action.text} x${action.count}` : action.text
  );
  return `${rendered.join(language === "zh" ? "，" : ", ")}${extra > 0 ? (language === "zh" ? `，另 ${extra} 项` : `, +${extra}`) : ""}`;
}

function countToolItems(step: Pick<TurnArchiveStep, "items">): number {
  return step.items.filter(isToolBlock).length;
}

function emptyActivityMetrics(): ActivityMetrics {
  return {
    tools: 0,
    filesRead: 0,
    directoriesListed: 0,
    searches: 0,
    outlinesRead: 0,
    documentsRead: 0,
    tablesAnalyzed: 0,
    filesCreated: 0,
    filesEdited: 0,
    commandsRun: 0,
    browserValidations: 0,
    terminalReads: 0,
    blocked: 0,
    failed: 0,
    cached: 0,
  };
}

const EXPLORING_TOOL_NAMES = new Set([
  "load_skill",
  "get_project_skeleton",
  "list_directory",
  "glob_search",
  "grep_search",
  "repo_map_status",
  "repo_map_search",
  "repo_map_context",
  "repo_map_files",
  "repo_map_impact",
  "read_file",
  "read_document",
  "knowledge_search",
  "knowledge_get_excerpt",
  "analyze_tabular_document",
  "query_tabular_document",
  "index_workspace_documents",
  "get_file_outline",
]);

const GAME_ENGINE_EDITOR_ACTIVITY_TOOL_NAMES = new Set([
  "find_gameobjects",
  "find_in_file",
  "execute_code",
  "script_apply_edits",
  "manage_camera",
  "manage_gameobject",
  "manage_components",
  "manage_scene",
  "refresh_unity",
]);

function isGameEngineEditorActivityTool(block: any): boolean {
  const semanticName = getSemanticToolName(block).toLowerCase();
  if (GAME_ENGINE_EDITOR_ACTIVITY_TOOL_NAMES.has(semanticName)) return true;
  if (/^(?:unity|godot|unreal)(?:_|$)/.test(semanticName)) return true;

  const canonicalSegments = String(block?.toolName || "").toLowerCase().split("__");
  return canonicalSegments[0] === "mcp" && canonicalSegments
    .slice(1, 3)
    .some((segment) => /(?:^|[-_])(?:unity|godot|unreal)(?:[-_]|$)/.test(segment));
}

const EDIT_ACTIVITY_TOOL_NAMES = new Set([
  "replace_in_file",
  "write_file",
  "apply_patch",
  "script_apply_edits",
  "apply_text_edits",
  "manage_script",
  "create_script",
  "delete_script",
]);

const TERMINAL_READ_TOOL_NAMES = new Set([
  "read_pty_buffer",
  "read_pty_tail",
  "read_pty_since",
  "get_pty_status",
  "clear_pty_buffer",
]);

function isExploringToolName(toolName: string): boolean {
  return EXPLORING_TOOL_NAMES.has(toolName);
}

function isActivityCachedResult(block: any): boolean {
  const text = [
    block?.message,
    block?.observationSummary,
    block?.evidence,
    block?.resultPreview,
    block?.content,
  ].map((value) => String(value || "")).join("\n");
  return /FILE_UNCHANGED_STUB|READ_FILE_REPEAT_LIMIT|READ_ONLY_REPEAT_LIMIT|Repeated read-only tool call skipped/i.test(text);
}

function classifyToolActivityKind(
  toolName: string,
  status: TurnArchiveStepStatus,
): ActivityCellKind {
  if (isStoppedStepStatus(status)) {
    // A rejected edit is still an edit attempt even when the preflight
    // correctly prevented a diff. Calling it a generic blocked/paused step
    // falsely implies that the whole Turn stopped. Failed tool calls likewise
    // retain their tool family (e.g. command / message -> 动作受阻) instead of "paused".
    if (EDIT_ACTIVITY_TOOL_NAMES.has(toolName)) return "edit";
    if (isExploringToolName(toolName)) return "exploring";
    if (status === "failed") {
      if (toolName === "browser_evaluate") return "browser";
      if (toolName === "computer_use" || isShellCommandTool(toolName) || toolName === "send_pty_input" || TERMINAL_READ_TOOL_NAMES.has(toolName)) {
        return "command";
      }
      return "message";
    }
    return "blocked";
  }
  if (isExploringToolName(toolName)) return "exploring";
  if (toolName === "browser_evaluate") return "browser";
  if (toolName === "computer_use") return "command";
  if (EDIT_ACTIVITY_TOOL_NAMES.has(toolName)) return "edit";
  if (isShellCommandTool(toolName) || toolName === "send_pty_input" || TERMINAL_READ_TOOL_NAMES.has(toolName)) {
    return "command";
  }
  return "message";
}

function classifyBlockActivityKind(block: any): ActivityCellKind {
  if (isReviewablePlanBlock(block)) return "plan";
  if (isToolBlock(block)) {
    const status = mapToolStatus(block);
    const kind = classifyToolActivityKind(getSemanticToolName(block), status);
    return kind === "message" && isGameEngineEditorActivityTool(block)
      ? "command"
      : kind;
  }
  if (isProgressBlock(block)) {
    const toolName = getSemanticToolName(block);
    const phase = String(block.phase || "");
    if (phase === "verifying") {
      return toolName === "browser_evaluate" ? "browser" : "command";
    }
    if (toolName) return classifyToolActivityKind(toolName, mapProgressStatus(block));
    if (phase === "editing") return "edit";
    if (phase === "blocked") return "blocked";
    return phase === "investigating" ? "exploring" : "message";
  }
  if (block?.type === "thought") return "thinking";
  if (block?.type === "system") {
    const variant = String(block.variant || "");
    if (variant === "plan_execution_checkpoint" || variant === "execution_checkpoint") return "blocked";
    if (variant === "plan_execution_progress") return "message";
  }
  if (block?.type === "agent") {
    if (Array.isArray(block.options) && block.options.length > 0) return "approval";
  }
  return "message";
}

type PlanRuntimeArchivePhase =
  | "grounding"
  | "synthesis"
  | "drafting"
  | "needs_evidence"
  | "needs_rewrite"
  | "review_ready"
  | "blocked";

const PLAN_RUNTIME_ARCHIVE_PHASES = new Set<string>([
  "grounding",
  "synthesis",
  "drafting",
  "needs_evidence",
  "needs_rewrite",
  "review_ready",
  "blocked",
]);

function getPlanRuntimeArchivePhase(block: any): PlanRuntimeArchivePhase | "" {
  const phase = block?.turnPhase;
  if (!phase || phase.domain !== "plan_runtime") return "";
  const id = String(phase.id || "").replace(/^plan_/, "");
  return PLAN_RUNTIME_ARCHIVE_PHASES.has(id) ? id as PlanRuntimeArchivePhase : "";
}

function getFirstPlanRuntimeArchivePhase(items: any[]): PlanRuntimeArchivePhase | "" {
  for (const item of items) {
    const phase = getPlanRuntimeArchivePhase(item);
    if (phase) return phase;
  }
  return "";
}

function stripInternalPlanRuntimePresentation(block: any): any {
  if (!block || block.type === "progress" || block.turnPhase?.domain !== "plan_runtime") {
    return block;
  }
  const {
    turnPhase: _turnPhase,
    qualityGateReason: _qualityGateReason,
    planRecoveryReason: _planRecoveryReason,
    phaseReason: _phaseReason,
    ...visibleBlock
  } = block;
  return getPlanRuntimeArchivePhase(block) === "review_ready"
    ? { ...visibleBlock, turnPhase: block.turnPhase }
    : visibleBlock;
}

function planRuntimeArchiveGroupLabel(phase: PlanRuntimeArchivePhase, language: ToolPresentationLanguage): string {
  if (language === "en") {
    if (phase === "needs_evidence") return "Needs evidence";
    if (phase === "review_ready") return "Plan validated";
    if (phase === "blocked") return "Blocked";
    if (phase === "drafting" || phase === "needs_rewrite") return "Drafting";
    return "Exploring";
  }
  if (phase === "needs_evidence") return "Needs evidence";
  if (phase === "review_ready") return "计划已通过校验";
  if (phase === "blocked") return "Blocked";
  if (phase === "drafting" || phase === "needs_rewrite") return "Drafting";
  return "Exploring";
}

function planRuntimeArchiveKind(phase: PlanRuntimeArchivePhase): ActivityCellKind {
  if (phase === "blocked") return "blocked";
  if (phase === "review_ready" || phase === "drafting" || phase === "needs_rewrite") return "plan";
  return "exploring";
}

function extractQualityGateReason(items: any[], language: ToolPresentationLanguage): string {
  const rawReason = [...items].reverse().map((item) =>
    String(item?.qualityGateReason || item?.planRecoveryReason || "")
  ).find(Boolean) || "";
  if (rawReason) {
    return language === "zh" ? `质量门禁：${rawReason}` : `Quality gate: ${rawReason}`;
  }
  const systemText = [...items].reverse()
    .filter((item) => item?.type === "system" && item?.variant === "plan_quality_gate")
    .map((item) => firstMeaningfulLine(item.content))
    .find(Boolean) || "";
  return compactLine(systemText, 220);
}

function planRuntimeRecoveryHint(phase: PlanRuntimeArchivePhase, reason: string, language: ToolPresentationLanguage): string {
  if (!reason) return "";
  if (language === "en") {
    if (phase === "needs_evidence") return `Draft needs evidence: ${reason}`;
    if (phase === "needs_rewrite") return `Draft needs rewrite: ${reason}`;
    if (phase === "blocked") return `Blocked: ${reason}`;
    return reason;
  }
  if (phase === "needs_evidence") return `草稿需补证据：${reason}`;
  if (phase === "needs_rewrite") return `草稿需补用户目标/结构：${reason}`;
  if (phase === "blocked") return `已阻塞：${reason}`;
  return reason;
}

function addActivityMetricsFromBlock(metrics: ActivityMetrics, block: any): void {
  if (!isToolBlock(block)) return;
  const toolName = getSemanticToolName(block);
  metrics.tools += 1;
  const status = mapToolStatus(block);
  if (status === "failed") metrics.failed += 1;
  if (isStoppedStepStatus(status) || getToolStepKind(block) === "blocked") metrics.blocked += 1;
  if (isActivityCachedResult(block)) metrics.cached += 1;
  if (status === "not_executed" || status === "blocked") return;

  if (toolName === "read_file") metrics.filesRead += 1;
  else if (toolName === "read_document" || toolName === "knowledge_get_excerpt") metrics.documentsRead += 1;
  else if (toolName === "get_file_outline") metrics.outlinesRead += 1;
  else if (toolName === "list_directory" || toolName === "get_project_skeleton" || toolName === "index_workspace_documents") metrics.directoriesListed += 1;
  else if (toolName === "glob_search" || toolName === "grep_search" || toolName === "knowledge_search" || toolName.startsWith("repo_map_")) metrics.searches += 1;
  else if (toolName === "analyze_tabular_document" || toolName === "query_tabular_document") metrics.tablesAnalyzed += 1;
  else if (toolName === "browser_evaluate") metrics.browserValidations += 1;
  else if (TERMINAL_READ_TOOL_NAMES.has(toolName)) metrics.terminalReads += 1;
  else if (toolName === "execute_command" || toolName === "run_command" || toolName === "send_pty_input") metrics.commandsRun += 1;
  else if (EDIT_ACTIVITY_TOOL_NAMES.has(toolName) && hasTerminalMutationDiff(block)) {
    const diff = block.diff || {};
    const existed = typeof diff.existed === "boolean" ? diff.existed : String(diff.old || "").length > 0;
    if (toolName === "write_file" && !existed) metrics.filesCreated += 1;
    else metrics.filesEdited += 1;
  }
}

function addActivityMetrics(left: ActivityMetrics, right: ActivityMetrics): ActivityMetrics {
  const next = emptyActivityMetrics();
  for (const key of Object.keys(next) as Array<keyof ActivityMetrics>) {
    next[key] = (left[key] || 0) + (right[key] || 0);
  }
  return next;
}

function mergeActivityStatus(left: TurnArchiveStepStatus, right: TurnArchiveStepStatus): TurnArchiveStepStatus {
  if (left === "failed" || right === "failed") return "failed";
  if (left === "rejected" || right === "rejected") return "rejected";
  if (left === "blocked" || right === "blocked") return "blocked";
  if (left === "not_executed" || right === "not_executed") return "not_executed";
  if (left === "running" || right === "running") return "running";
  return "done";
}

function activityPurposeKey(kind: ActivityCellKind, block: any, language: ToolPresentationLanguage): string {
  if (kind === "exploring") return "exploring";
  if (kind === "browser") return "browser";
  if (kind === "edit") return "edit";
  if (kind === "command") {
    const phase = normalizeTurnRuntimePhase(block?.turnPhase, language);
    return `command:${phase?.domain || "general"}`;
  }
  if (kind === "plan") return "plan";
  if (kind === "approval") return "approval";
  if (kind === "blocked") return "blocked";
  if (kind === "thinking") return "thinking";
  return "message";
}

function countText(count: number, zhUnit: string, enSingular: string, enPlural: string, language: ToolPresentationLanguage): string {
  if (count <= 0) return "";
  return language === "zh"
    ? `${count} ${zhUnit}`
    : `${count} ${count === 1 ? enSingular : enPlural}`;
}

function makeActivityMetricParts(metrics: ActivityMetrics, language: ToolPresentationLanguage): string[] {
  const parts: string[] = [];
  const readCount = metrics.filesRead + metrics.documentsRead + metrics.outlinesRead + metrics.tablesAnalyzed;
  if (readCount > 0) parts.push(countText(readCount, language === "zh" ? "个文件" : "file", "file", "files", language));
  if (metrics.directoriesListed > 0) parts.push(countText(metrics.directoriesListed, language === "zh" ? "个目录" : "directory", "directory", "directories", language));
  if (metrics.searches > 0) parts.push(countText(metrics.searches, language === "zh" ? "次搜索" : "search", "search", "searches", language));
  if (metrics.filesCreated > 0) parts.push(language === "zh" ? `创建 ${metrics.filesCreated} 个文件` : countText(metrics.filesCreated, "", "created file", "created files", language));
  if (metrics.filesEdited > 0) parts.push(language === "zh" ? `编辑 ${metrics.filesEdited} 个文件` : countText(metrics.filesEdited, "", "edited file", "edited files", language));
  if (metrics.commandsRun > 0) parts.push(countText(metrics.commandsRun, language === "zh" ? "条命令" : "command", "command", "commands", language));
  if (metrics.browserValidations > 0) parts.push(countText(metrics.browserValidations, language === "zh" ? "次浏览器验证" : "browser validation", "browser validation", "browser validations", language));
  if (metrics.terminalReads > 0) parts.push(countText(metrics.terminalReads, language === "zh" ? "次终端读取" : "terminal read", "terminal read", "terminal reads", language));
  if (metrics.cached > 0) parts.push(language === "zh" ? `${metrics.cached} 次复用缓存` : `${metrics.cached} cached reuse${metrics.cached === 1 ? "" : "s"}`);
  return parts.filter(Boolean);
}

function makeExplorationRepeatParts(items: any[], language: ToolPresentationLanguage): string[] {
  const counts = new Map<string, { target: string; count: number; cached: number }>();
  for (const item of items) {
    if (!isToolBlock(item) || !isExploringToolName(getSemanticToolName(item))) continue;
    if (item.toolOutcome === "not_executed" || item.toolOutcome === "blocked") continue;
    const target = compactTarget(item, language);
    if (!target) continue;
    const key = `${getSemanticToolName(item)}:${target}`.toLowerCase();
    const current = counts.get(key) || { target, count: 0, cached: 0 };
    current.count += 1;
    if (isActivityCachedResult(item)) current.cached += 1;
    counts.set(key, current);
  }
  return [...counts.values()]
    .filter((entry) => entry.count > 1 || entry.cached > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map((entry) => {
      if (language === "en") {
        return `${entry.target} x${entry.count}${entry.cached ? ` (${entry.cached} cached)` : ""}`;
      }
      return `${entry.target} ×${entry.count}${entry.cached ? `（${entry.cached} 次缓存复用）` : ""}`;
    });
}

function makeUniqueExplorationMetricParts(items: any[], metrics: ActivityMetrics, language: ToolPresentationLanguage): string[] {
  const readTargets = new Set<string>();
  const directoryTargets = new Set<string>();
  let searches = 0;
  let terminalReads = 0;
  for (const item of items) {
    if (!isToolBlock(item)) continue;
    if (item.toolOutcome === "not_executed" || item.toolOutcome === "blocked") continue;
    const toolName = getSemanticToolName(item);
    const target = compactTarget(item, language);
    if (toolName === "read_file" || toolName === "read_document" || toolName === "knowledge_get_excerpt" || toolName === "get_file_outline" || toolName === "analyze_tabular_document" || toolName === "query_tabular_document") {
      if (target) readTargets.add(target);
    } else if (toolName === "list_directory" || toolName === "get_project_skeleton" || toolName === "index_workspace_documents") {
      if (target) directoryTargets.add(target);
    } else if (toolName === "glob_search" || toolName === "grep_search" || toolName === "knowledge_search") {
      searches += 1;
    } else if (TERMINAL_READ_TOOL_NAMES.has(toolName)) {
      terminalReads += 1;
    }
  }
  const parts: string[] = [];
  if (readTargets.size > 0) parts.push(countText(readTargets.size, language === "zh" ? "个文件" : "file", "file", "files", language));
  if (directoryTargets.size > 0) parts.push(countText(directoryTargets.size, language === "zh" ? "个目录" : "directory", "directory", "directories", language));
  if (searches > 0) parts.push(countText(searches, language === "zh" ? "次搜索" : "search", "search", "searches", language));
  if (terminalReads > 0) parts.push(countText(terminalReads, language === "zh" ? "次终端读取" : "terminal read", "terminal read", "terminal reads", language));
  if (metrics.cached > 0) parts.push(language === "zh" ? `${metrics.cached} 次复用缓存` : `${metrics.cached} cached reuse${metrics.cached === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts : makeActivityMetricParts(metrics, language);
}

function activityVerb(kind: ActivityCellKind, status: TurnArchiveStepStatus, language: ToolPresentationLanguage): string {
  if (status === "not_executed") return language === "zh" ? "未执行" : "Not executed";
  if (status === "blocked") return language === "zh" ? "被阻止" : "Blocked";
  const running = status === "running";
  const failed = status === "failed" || status === "rejected";
  if (language === "en") {
    if (kind === "exploring") return failed ? "Exploration blocked" : running ? "Exploring" : "Explored";
    if (kind === "edit") return failed ? "Edit not applied" : running ? "Editing" : "Edited";
    if (kind === "browser") return failed ? "Browser validation blocked" : running ? "Validating in browser" : "Validated in browser";
    if (kind === "command") return failed ? "Command blocked" : running ? "Running command" : "Ran";
    if (kind === "plan") return running ? "Preparing plan" : "Proposed plan";
    if (kind === "approval") return "Awaiting approval";
    if (kind === "blocked") return "Paused";
    if (kind === "thinking") return "Thinking";
    return running ? "Working" : failed ? "Action blocked" : "Recorded";
  }
  if (kind === "exploring") return failed ? "探索受阻" : running ? "正在探索" : "已探索";
  if (kind === "edit") return failed ? "修改未应用" : running ? "正在编辑" : "已编辑";
  if (kind === "browser") return failed ? "浏览器验证受阻" : running ? "正在浏览器验证" : "已执行浏览器验证";
  if (kind === "command") return failed ? "命令受阻" : running ? "正在运行命令" : "已运行";
  if (kind === "plan") return running ? "正在整理计划" : "已生成计划";
  if (kind === "approval") return "等待审批";
  if (kind === "blocked") return "已暂停";
  if (kind === "thinking") return "正在思考";
  return running ? "正在处理" : failed ? "动作受阻" : "已记录";
}

function makeActivitySummary(activity: Pick<ActivityCell, "kind" | "targets" | "metrics"> & { items?: any[] }, language: ToolPresentationLanguage): string {
  const metricParts = activity.kind === "exploring" && activity.items
    ? makeUniqueExplorationMetricParts(activity.items, activity.metrics, language)
    : makeActivityMetricParts(activity.metrics, language);
  const targetSummary = makeTargetSummary(activity.targets, language);
  const repeatParts = activity.kind === "exploring" && activity.items
    ? makeExplorationRepeatParts(activity.items, language)
    : [];
  if (activity.kind === "exploring" && targetSummary) {
    const prefix = language === "zh" ? "目标：" : "Targets: ";
    const repeatText = repeatParts.length > 0
      ? `${language === "zh" ? "重复：" : "Repeated: "}${repeatParts.join(language === "zh" ? "、" : ", ")}`
      : "";
    return compactLine([
      metricParts.join(language === "zh" ? "，" : ", "),
      repeatText,
      `${prefix}${targetSummary}`,
    ].filter(Boolean).join(" · "), 260);
  }
  if (targetSummary && metricParts.length > 0) return compactLine(`${metricParts.join(language === "zh" ? "，" : ", ")} · ${targetSummary}`, 220);
  if (metricParts.length > 0) return metricParts.join(language === "zh" ? "，" : ", ");
  return targetSummary;
}

export function commandActivityLabel(status: TurnArchiveStepStatus, count: number, language: ToolPresentationLanguage) {
  const zh = language === "zh";
  if (status === "failed") return zh ? "命令执行失败" : "Command failed";
  if (status === "blocked") return zh ? "命令被阻止" : "Command blocked";
  if (status === "rejected") return zh ? "命令已拒绝" : "Command rejected";
  if (status === "not_executed") return zh ? "命令未执行" : "Command not executed";
  const verb = activityVerb("command", status, language);
  if (count === 1) return status === "running" ? verb : zh ? "已运行命令" : "Ran command";
  if (status === "running") return zh ? `正在运行命令（共 ${count} 条）` : `Running commands (${count} total)`;
  return zh ? `已运行 ${count} 条命令` : `Ran ${count} commands`;
}

function makeActivityTitle(activity: Pick<ActivityCell, "kind" | "status" | "metrics"> & { items?: any[] }, language: ToolPresentationLanguage): string {
  const verb = activityVerb(activity.kind, activity.status, language);
  const metrics = activity.metrics;
  if (activity.kind === "command") {
    const tools = activity.items?.filter(isToolBlock);
    if (tools?.length && tools.every(tool => isShellCommandTool(getSemanticToolName(tool)))) {
      const label = commandActivityLabel(activity.status, tools.length, language);
      return tools.length === 1 && tools[0].target ? `${label} · ${compactLine(tools[0].target, 80)}` : label;
    }
  }
  const actionSummary = activity.items ? makeActivityActionSummary(activity.items, language) : "";
  if (actionSummary) {
    if (activity.kind === "exploring") {
      return compactLine(`${verb}：${actionSummary}`, 150);
    }
    if (activity.kind === "edit" || activity.kind === "command" || activity.kind === "browser" || (activity.kind === "message" && (activity.status === "failed" || activity.status === "rejected"))) {
      return compactLine(`${verb}：${actionSummary}`, 150);
    }
  }
  if (activity.kind === "exploring") {
    const count = metrics.filesRead + metrics.documentsRead + metrics.outlinesRead + metrics.tablesAnalyzed + metrics.directoriesListed + metrics.searches;
    return count > 0 ? `${verb} ${makeActivityMetricParts(metrics, language).join(language === "zh" ? "，" : ", ")}` : verb;
  }
  if (activity.kind === "edit") {
    if (language === "zh") {
      if (metrics.filesCreated > 0 && metrics.filesEdited > 0) return `已创建 ${metrics.filesCreated} 个文件，已编辑 ${metrics.filesEdited} 个文件`;
      if (metrics.filesCreated > 0) return `${activity.status === "running" ? "正在创建" : "已创建"} ${metrics.filesCreated} 个文件`;
      if (metrics.filesEdited > 0) return `${activity.status === "running" ? "正在编辑" : "已编辑"} ${metrics.filesEdited} 个文件`;
    }
    const count = metrics.filesCreated + metrics.filesEdited;
    if (count > 0) return `${verb} ${count} ${count === 1 ? "file" : "files"}`;
  }
  if (activity.kind === "command") {
    const count = metrics.commandsRun + metrics.terminalReads;
    if (count > 0) return language === "zh"
      ? `${activity.status === "running" ? "正在运行" : "已运行"} ${count} 条命令/终端操作`
      : `${verb} ${count} command${count === 1 ? "" : "s"}`;
  }
  if (activity.kind === "browser" && metrics.browserValidations > 0) {
    return language === "zh"
      ? `${activity.status === "running" ? "正在执行" : "已执行"} ${metrics.browserValidations} 次浏览器验证`
      : `${verb} ${metrics.browserValidations} browser validation${metrics.browserValidations === 1 ? "" : "s"}`;
  }
  return verb;
}

function buildActivityCellFromItems(
  items: any[],
  language: ToolPresentationLanguage,
  fallbackKind?: TurnArchiveStepKind,
): ActivityCell {
  const metrics = emptyActivityMetrics();
  for (const item of items) addActivityMetricsFromBlock(metrics, item);
  const status = items.reduce<TurnArchiveStepStatus>((current, item) => {
    if (isToolBlock(item)) return mergeActivityStatus(current, mapToolStatus(item));
    if (isProgressBlock(item)) return mergeActivityStatus(current, mapProgressStatus(item));
    return current;
  }, "done");
  const firstKind = items.map(classifyBlockActivityKind).find((kind) => kind !== "message") ||
    (fallbackKind === "thinking"
      ? "thinking"
      : fallbackKind === "blocked" && status !== "failed"
      ? "blocked"
      : "message");
  const targets = uniqueTargets(items, language);
  const latestEvidence = compactLine([...items].reverse().map(item => getBlockResultLine(item, language)).find(Boolean) || "", 180);
  const planRuntimePhase = getFirstPlanRuntimeArchivePhase(items);
  const progressItem = [...items].reverse().find(isProgressBlock);
  const observedFact = compactLine(
    String(progressItem?.observedFact || progressItem?.evidence || latestEvidence || ""),
    180,
  );
  const sourceToolCallIds = Array.from(new Set(items.flatMap((item) => {
    const ids: string[] = [];
    if (item?.toolCallId) ids.push(String(item.toolCallId));
    if (Array.isArray(item?.toolCallIds)) ids.push(...item.toolCallIds.map(String));
    if (Array.isArray(item?.sourceToolCallIds)) ids.push(...item.sourceToolCallIds.map(String));
    return ids.map((id) => id.trim()).filter(Boolean);
  }))).slice(0, 12);
  const hypothesisStatus: ActivityCell["hypothesisStatus"] =
    isStoppedStepStatus(status)
      ? "blocked"
      : status === "done"
      ? "confirmed"
      : progressItem?.hypothesisStatus === "confirmed" || progressItem?.hypothesisStatus === "blocked"
      ? progressItem.hypothesisStatus
      : "unverified";
  const recoveryHint = compactLine(
    [...items].reverse().map((item) => {
      if (item?.type === "system" && /暂停|paused|Recovery|重复|no progress/i.test(String(item.content || ""))) return String(item.content || "");
      return "";
    }).find(Boolean) || "",
    220,
  );
  const provisional: Pick<ActivityCell, "kind" | "status" | "metrics" | "targets"> = {
    kind: firstKind,
    status,
    metrics,
    targets,
  };
  const summary = makeActivitySummary({ ...provisional, items }, language);
  const validationDidNotPass =
    status === "failed" &&
    items.some((item) =>
      isProgressBlock(item) && String(item.phase || "") === "verifying"
    );
  if (planRuntimePhase) {
    const label = planRuntimeArchiveGroupLabel(planRuntimePhase, language);
    const planKind = planRuntimeArchiveKind(planRuntimePhase);
    const phaseSummary = compactLine(
      items.map((item) => String(item?.turnPhase?.summary || "")).find(Boolean) ||
      progressItem?.why ||
      summary,
      180,
    );
    const actionSummary = makeActivityActionSummary(items, language);
    const qualityReason = extractQualityGateReason(items, language);
    const evidence = latestEvidence ? compactLine(
      `${summary}${summary ? " · " : ""}${language === "zh" ? "结果：" : "Result: "}${latestEvidence}`,
      240,
    ) : summary;
    const combinedSummary = compactLine(
      [phaseSummary, evidence]
        .filter(Boolean)
        .filter((value, index, array) => array.indexOf(value) === index)
        .join(language === "zh" ? " · " : " · "),
      260,
    );
    return {
      kind: planKind,
      status,
      purposeKey: `plan_runtime:${label.toLowerCase().replace(/\s+/g, "_")}`,
      label,
      title: actionSummary ? compactLine(`${label}: ${actionSummary}`, 150) : label,
      summary: combinedSummary,
      targets,
      metrics,
      items,
      latestEvidence,
      recoveryHint: planRuntimeRecoveryHint(planRuntimePhase, qualityReason, language),
      evidenceExcerpt: compactLine(String(progressItem?.evidenceExcerpt || latestEvidence || ""), 180),
      observedFact,
      hypothesisStatus,
      sourceToolCallIds,
    };
  }
  return {
    kind: firstKind,
    status,
    purposeKey: activityPurposeKey(firstKind, items.find(isToolBlock) || items[0] || {}, language),
    label: validationDidNotPass
      ? language === "zh" ? "验证未通过" : "Validation did not pass"
      : activityVerb(firstKind, status, language),
    title: makeActivityTitle({ ...provisional, items }, language),
    summary: latestEvidence ? compactLine(`${summary}${summary ? " · " : ""}${language === "zh" ? "结果：" : "Result: "}${latestEvidence}`, 240) : summary,
    targets,
    metrics,
    items,
    latestEvidence,
    recoveryHint,
    evidenceExcerpt: compactLine(String(progressItem?.evidenceExcerpt || latestEvidence || ""), 180),
    observedFact,
    hypothesisStatus,
    sourceToolCallIds,
  };
}

function mergeActivityCells(left: ActivityCell, right: ActivityCell, language: ToolPresentationLanguage): ActivityCell {
  const items = [...left.items, ...right.items];
  const metrics = addActivityMetrics(left.metrics, right.metrics);
  const targets = uniqueTargets(items, language);
  const status = mergeActivityStatus(left.status, right.status);
  const isPlanRuntime = left.purposeKey.startsWith("plan_runtime:");
  const combinedEvidence = [left.latestEvidence, right.latestEvidence]
    .filter(Boolean)
    .filter((value, index, array) => array.indexOf(value) === index)
    .join(language === "zh" ? "；" : "; ");
  const base: Pick<ActivityCell, "kind" | "status" | "metrics" | "targets"> = {
    kind: left.kind,
    status,
    metrics,
    targets,
  };
  return {
    ...left,
    status,
    targets,
    metrics,
    items,
    title: isPlanRuntime
      ? (() => {
          const actionSummary = makeActivityActionSummary(items, language);
          return actionSummary ? compactLine(`${left.label}: ${actionSummary}`, 150) : left.label;
        })()
      : makeActivityTitle({ ...base, items }, language),
    summary: (() => {
      const mergedSummary = makeActivitySummary({ ...base, items }, language);
      const evidence = compactLine(combinedEvidence, 180);
      const prefix = isPlanRuntime
        ? [left.summary, right.summary]
            .filter(Boolean)
            .filter((value, index, array) => array.indexOf(value) === index)
            .join(language === "zh" ? " · " : " · ")
        : mergedSummary;
      return evidence ? compactLine(`${prefix}${prefix ? " · " : ""}${language === "zh" ? "结果：" : "Result: "}${evidence}`, 260) : prefix;
    })(),
    latestEvidence: compactLine(combinedEvidence, 180) || right.latestEvidence || left.latestEvidence,
    recoveryHint: right.recoveryHint || left.recoveryHint,
    evidenceExcerpt: compactLine(
      [left.evidenceExcerpt, right.evidenceExcerpt]
        .filter(Boolean)
        .filter((value, index, array) => array.indexOf(value) === index)
        .join(language === "zh" ? "；" : "; "),
      180,
    ) || right.evidenceExcerpt || left.evidenceExcerpt,
    observedFact: right.observedFact || left.observedFact,
    hypothesisStatus: mergeActivityStatus(left.status, right.status) === "failed"
      ? "blocked"
      : right.hypothesisStatus === "confirmed" || left.hypothesisStatus === "confirmed"
      ? "confirmed"
      : right.hypothesisStatus === "blocked" || left.hypothesisStatus === "blocked"
      ? "blocked"
      : "unverified",
    sourceToolCallIds: Array.from(new Set([...left.sourceToolCallIds, ...right.sourceToolCallIds])).slice(0, 12),
  };
}

function canMergeActivityCells(current: ActivityCell | null, next: ActivityCell): boolean {
  if (!current) return false;
  if (current.kind === "thinking" || next.kind === "thinking") return false;
  if (current.kind === "message" || next.kind === "message") return false;
  if (current.kind === "blocked" || next.kind === "blocked") return false;
  if (current.purposeKey.startsWith("plan_runtime:") || next.purposeKey.startsWith("plan_runtime:")) {
    return current.purposeKey === next.purposeKey;
  }
  if (current.kind === "exploring" && next.kind === "exploring") return true;
  if (isStoppedStepStatus(current.status)) return false;
  return current.purposeKey === next.purposeKey && current.kind === next.kind;
}

export function buildCodexActivityGroups(
  blocks: any[],
  language: ToolPresentationLanguage = "zh",
): ActivityCell[] {
  const groups: ActivityCell[] = [];
  for (const rawBlock of blocks) {
    if (!rawBlock || rawBlock.type === "user" || isInternalRuntimeProgressBlock(rawBlock)) continue;
    if (isPlanGenerationFailureBlock(rawBlock)) continue;
    if (isPlanCandidateBlock(rawBlock) && !isReviewablePlanBlock(rawBlock)) continue;
    const block = stripInternalPlanRuntimePresentation(rawBlock);
    const activity = buildActivityCellFromItems([block], normalizeLanguage(language));
    const current = groups[groups.length - 1] || null;
    if (canMergeActivityCells(current, activity)) {
      groups[groups.length - 1] = mergeActivityCells(current!, activity, normalizeLanguage(language));
    } else {
      groups.push(activity);
    }
  }
  return groups;
}

function defaultIntentForStep(kind: TurnArchiveStepKind, language: ToolPresentationLanguage): string {
  if (language === "en") {
    if (kind === "thinking") return "Summarize the current judgment before the next action.";
    if (kind === "discover" || kind === "inspect") return "Collect and confirm the relevant context before changing anything.";
    if (kind === "edit") return "Apply the planned file changes.";
    if (kind === "verify") return "Verify that the changes behave as expected.";
    if (kind === "command") return "Run the command and inspect the result.";
    if (kind === "blocked") return "Keep the blocked step visible so it can be recovered.";
    return "Keep the model note that led into this step.";
  }
  if (kind === "thinking") return "整理当前判断，再进入下一步动作。";
  if (kind === "discover" || kind === "inspect") return "收集并确认相关上下文，再决定修改范围。";
  if (kind === "edit") return "按方案实施文件修改。";
  if (kind === "verify") return "验证改动是否达到预期。";
  if (kind === "command") return "运行命令并查看结果。";
  if (kind === "blocked") return "保留受阻步骤，方便恢复处理。";
  return "保留模型对下一步的说明，便于追溯。";
}

function defaultNarrativeForStep(
  step: Pick<TurnArchiveStep, "kind" | "status" | "items" | "targets" | "summary">,
  language: ToolPresentationLanguage,
): Pick<TurnArchiveStep, "why" | "action" | "result" | "next"> {
  const targets = step.targets.length > 0
    ? step.targets.slice(0, 3).join(language === "zh" ? "、" : ", ")
    : language === "zh" ? "当前工作区" : "current workspace";
  const resultLine = compactLine(step.items.map(item => getBlockResultLine(item, language)).find(Boolean) || step.summary || "", 150);
  const failed = isStoppedStepStatus(step.status) || step.kind === "blocked";

  if (language === "en") {
    if (step.kind === "thinking") {
      return {
        why: "Keep the latest model judgment visible without stacking older thoughts.",
        action: "Summarized the newest useful reasoning step.",
        result: resultLine || "Latest thought summary is available.",
        next: "Use this judgment to guide the next operation.",
      };
    }
    if (step.kind === "discover") {
      return {
        why: "Narrow the task to relevant files and symbols before reading more.",
        action: `Searched or scanned ${targets}.`,
        result: resultLine || `Relevant targets were narrowed to ${targets}.`,
        next: "Read the smallest useful context next.",
      };
    }
    if (step.kind === "inspect") {
      return {
        why: "Confirm the current implementation before deciding the change.",
        action: `Read or inspected ${targets}.`,
        result: resultLine || `Context from ${targets} was captured for the turn.`,
        next: "Apply only the change supported by this context.",
      };
    }
    if (step.kind === "edit") {
      return {
        why: "Apply the approved change to the concrete project files.",
        action: `Edited ${targets}.`,
        result: step.summary || resultLine || "File changes were recorded with diff evidence.",
        next: "Verify the touched behavior.",
      };
    }
    if (step.kind === "verify") {
      return {
        why: "Check whether the implementation now satisfies the requested behavior.",
        action: `Ran verification for ${targets}.`,
        result: resultLine || step.summary || "Verification evidence was recorded.",
        next: failed ? "Fix the failure before claiming completion." : "Use the result as completion evidence when it matches the task.",
      };
    }
    if (step.kind === "command") {
      return {
        why: "Use command output as concrete feedback for the next step.",
        action: `Ran ${targets}.`,
        result: resultLine || step.summary || "Command output was recorded.",
        next: failed ? "Diagnose the failed command before retrying." : "Continue from the command result.",
      };
    }
    if (failed) {
      return {
        why: "Keep the blocked operation visible so recovery starts from the real failure.",
        action: `Attempted ${targets}.`,
        result: resultLine || "The operation did not complete successfully.",
        next: "Adjust the target, permission, or approach before retrying.",
      };
    }
    return {
      why: "Show the model's short rationale as its own transcript item.",
      action: "Recorded the model note before the next operation.",
      result: resultLine || "Model note was kept in the turn history.",
      next: "Keep tool operations separate from this explanation.",
    };
  }

  if (step.kind === "thinking") {
    return {
      why: "保留最新判断，避免旧思考在时间线里堆叠。",
      action: "提取最新一段有效思考摘要。",
      result: resultLine || "已生成最新思考摘要。",
      next: "用这段判断指导下一步操作。",
    };
  }
  if (step.kind === "discover") {
    return {
      why: "先把任务定位到相关文件或符号，减少无关读取。",
      action: `搜索或扫描了 ${targets}。`,
      result: resultLine || `已把范围收敛到 ${targets}。`,
      next: "下一步读取最小必要上下文。",
    };
  }
  if (step.kind === "inspect") {
    return {
      why: "在修改前确认当前实现，避免凭猜测改动。",
      action: `读取或检查了 ${targets}。`,
      result: resultLine || `已记录 ${targets} 的上下文。`,
      next: "只基于已确认的上下文实施修改。",
    };
  }
  if (step.kind === "edit") {
    return {
      why: "把已确认的方案落到具体项目文件。",
      action: `编辑了 ${targets}。`,
      result: step.summary || resultLine || "已记录文件 diff 证据。",
      next: "继续验证被影响的行为。",
    };
  }
  if (step.kind === "verify") {
    return {
      why: "确认改动是否真正满足任务，而不是只看文字总结。",
      action: `运行验证：${targets}。`,
      result: resultLine || step.summary || "已记录验证证据。",
      next: failed ? "先修复失败原因，再重新验证。" : "若证据匹配任务，可用于完成审计。",
    };
  }
  if (step.kind === "command") {
    return {
      why: "用命令输出作为下一步判断的真实反馈。",
      action: `执行了 ${targets}。`,
      result: resultLine || step.summary || "已记录命令输出。",
      next: failed ? "先诊断失败命令，再调整重试。" : "根据命令结果继续推进。",
    };
  }
  if (failed) {
    return {
      why: "保留受阻操作，恢复时从真实失败点继续。",
      action: `尝试处理 ${targets}。`,
      result: resultLine || "该操作没有成功完成。",
      next: "调整目标、权限或方案后再继续。",
    };
  }
  return {
    why: "把模型的简短判断作为独立历史项展示。",
    action: "记录了下一步操作前的模型说明。",
    result: resultLine || "模型说明已保留在本轮历史中。",
    next: "工具操作会作为单独步骤继续展示。",
  };
}

function makeNarrativeIntent(step: TurnArchiveStep, language: ToolPresentationLanguage): string {
  const note = String(step.note || "").trim();
  if (note && !isLowValueProcessNote(note)) {
    return compactLine(note, 320);
  }

  const targets = makeTargetSummary(step.targets, language);
  const toolCount = countToolItems(step);
  const failed = isStoppedStepStatus(step.status) || step.kind === "blocked";
  const firstToolIntent = step.items
    .filter(isToolBlock)
    .map((item) => compactLine(String(item.intentSummary || ""), 220))
    .find(Boolean);
  if (firstToolIntent && toolCount === 1) return firstToolIntent;
  if (language === "en") {
    if (step.kind === "edit" && toolCount > 1) {
      return compactLine(`Apply one edit strategy across ${toolCount} file changes${targets ? `: ${targets}` : ""}.`, 220);
    }
    if ((step.kind === "discover" || step.kind === "inspect") && toolCount > 1) {
      return compactLine(`Use one context-gathering pass across ${toolCount} operations${targets ? `: ${targets}` : ""}.`, 220);
    }
    if ((step.kind === "command" || step.kind === "verify") && toolCount > 1) {
      return compactLine(`Run ${toolCount} related ${step.kind === "verify" ? "verification" : "command"} steps${targets ? `: ${targets}` : ""}.`, 220);
    }
    if (step.kind === "discover") return compactLine(`Narrow the relevant scope${targets ? ` around ${targets}` : ""}.`, 180);
    if (step.kind === "inspect") return compactLine(`Check the necessary context${targets ? ` in ${targets}` : ""}.`, 180);
    if (step.kind === "edit") return compactLine(`Apply the focused change${targets ? ` in ${targets}` : ""}.`, 180);
    if (step.kind === "verify") return compactLine(`Verify the changed behavior${targets ? ` with ${targets}` : ""}.`, 180);
    if (step.kind === "command") return compactLine(`Run the command${targets ? `: ${targets}` : ""}.`, 180);
    if (failed) return compactLine(`This step is blocked${targets ? ` at ${targets}` : ""}; keep the evidence available.`, 180);
    return compactLine(step.summary || step.action || step.why || "Keep this process step available.", 180);
  }
  if (step.kind === "edit" && toolCount > 1) {
    return compactLine(`按同一修改策略完成 ${toolCount} 次文件修改${targets ? `：${targets}` : ""}。`, 220);
  }
  if ((step.kind === "discover" || step.kind === "inspect") && toolCount > 1) {
    return compactLine(`按同一上下文策略完成 ${toolCount} 次读取/搜索${targets ? `：${targets}` : ""}。`, 220);
  }
  if ((step.kind === "command" || step.kind === "verify") && toolCount > 1) {
    return compactLine(`连续执行 ${toolCount} 个相关${step.kind === "verify" ? "验证" : "命令"}步骤${targets ? `：${targets}` : ""}。`, 220);
  }
  if (step.kind === "discover") return compactLine(`收敛相关范围${targets ? `：${targets}` : ""}。`, 180);
  if (step.kind === "inspect") return compactLine(`核对必要上下文${targets ? `：${targets}` : ""}。`, 180);
  if (step.kind === "edit") return compactLine(`实施聚焦修改${targets ? `：${targets}` : ""}。`, 180);
  if (step.kind === "verify") return compactLine(`验证受影响行为${targets ? `：${targets}` : ""}。`, 180);
  if (step.kind === "command") return compactLine(`执行命令${targets ? `：${targets}` : ""}。`, 180);
  if (failed) return compactLine(`该步骤受阻${targets ? `：${targets}` : ""}，保留证据便于恢复。`, 180);
  return compactLine(step.summary || step.action || step.why || "保留过程步骤。", 180);
}

function resolveToolIntent(block: any, kind: TurnArchiveStepKind, language: ToolPresentationLanguage): string {
  const persisted = compactMarkdownSnippet(String(block?.intentSummary || ""), 260);
  if (persisted) return persisted;
  if (!isToolBlock(block)) return defaultIntentForStep(kind, language);
  return deriveToolIntentSummary({
    toolName: getSemanticToolName(block),
    target: String(block.target || ""),
    language,
    status: String(block.status || ""),
    toolStatus: String(block.toolStatus || ""),
  });
}

function makeSummaryForStep(step: TurnArchiveStep, language: ToolPresentationLanguage): string {
  const blocks = step.items;
  const targets = uniqueTargets(blocks, language);
  const hiddenCount = Math.max(0, targets.length - 3);
  const targetText = targets.slice(0, 3).join(language === "zh" ? "、" : ", ");
  const toolCount = blocks.filter(isToolBlock).length;
  const progressBlock = blocks.find(isProgressBlock);

  if (progressBlock) {
    const action = firstMeaningfulLine(String(progressBlock.action || ""));
    const evidence = firstMeaningfulLine(String(progressBlock.evidence || ""));
    const base = action || evidence || String(progressBlock.title || "");
    return compactLine(base, 180);
  }

  if (step.kind === "thinking") {
    const first = firstMeaningfulLine(String(blocks[0]?.content || ""));
    return language === "en" ? first || "Latest thought summary" : first || "最新一步思考摘要";
  }
  if (step.kind === "edit") {
    return language === "en"
      ? `${toolCount} file edit${toolCount > 1 ? "s" : ""}${targetText ? `: ${targetText}${hiddenCount ? ` +${hiddenCount}` : ""}` : ""}`
      : `${toolCount} 次文件修改${targetText ? `：${targetText}${hiddenCount ? ` +${hiddenCount}` : ""}` : ""}`;
  }
  if (step.kind === "verify" || step.kind === "command") {
    return targetText || (language === "en" ? `${toolCount} command operation${toolCount > 1 ? "s" : ""}` : `${toolCount} 次命令操作`);
  }
  if (step.kind === "blocked") {
    return targetText || (language === "en" ? "Blocked step" : "步骤受阻");
  }
  if (step.kind === "message") {
    return language === "en" ? "Model note before the next operation" : "下一步操作前的模型说明";
  }
  return language === "en"
    ? `${toolCount} context operation${toolCount > 1 ? "s" : ""}${targetText ? `: ${targetText}${hiddenCount ? ` +${hiddenCount}` : ""}` : ""}`
    : `${toolCount} 次上下文操作${targetText ? `：${targetText}${hiddenCount ? ` +${hiddenCount}` : ""}` : ""}`;
}

function canMergeSteps(current: TurnArchiveStep | null, next: TurnArchiveStep, mergeAdjacent: boolean): boolean {
  if (!mergeAdjacent) return false;
  if (!current) return false;
  if (current.phase || next.phase) return false;
  if (current.status !== next.status) return false;
  if (isStoppedStepStatus(current.status)) return false;
  if (isContextPhase(current.kind) && isContextPhase(next.kind)) return true;
  return current.kind === next.kind && current.kind !== "thinking" && current.kind !== "message" && current.kind !== "blocked";
}

function isToolStrategyStep(step: TurnArchiveStep): boolean {
  return step.kind !== "thinking" && step.kind !== "message" && step.kind !== "blocked";
}

function canMergeStrategyStep(current: TurnArchiveStep | null, next: TurnArchiveStep, pendingNote: string): boolean {
  if (!current) return false;
  if (isDurableRuntimeV2TimelineStep(current) || isDurableRuntimeV2TimelineStep(next)) {
    return false;
  }
  if (!isToolStrategyStep(current) || !isToolStrategyStep(next)) return false;
  if (current.status !== next.status) return false;
  if (isStoppedStepStatus(current.status)) return false;
  const samePhase = (isContextPhase(current.kind) && isContextPhase(next.kind)) || current.kind === next.kind;
  if (!samePhase) return false;
  if (!pendingNote || !current.note || processNotesOverlap(current.note, pendingNote)) return true;
  return false;
}

function mergeStrategySteps(steps: TurnArchiveStep[], language: ToolPresentationLanguage): TurnArchiveStep[] {
  const result: TurnArchiveStep[] = [];
  let current: TurnArchiveStep | null = null;
  let pendingMessageItems: any[] = [];
  let pendingNote = "";

  const flushCurrent = () => {
    if (!current) return;
    current.targets = uniqueTargets(current.items, language);
    result.push(current);
    current = null;
  };

  const flushPendingMessage = () => {
    if (!pendingNote && pendingMessageItems.length === 0) return;
    const first = pendingMessageItems[0];
    result.push({
      id: `turn-archive-step-message-${first?.id ?? result.length}`,
      kind: "message",
      status: "done",
      intent: defaultIntentForStep("message", language),
      why: "",
      action: "",
      result: "",
      next: "",
      note: pendingNote,
      summary: "",
      targets: [],
      items: pendingMessageItems,
      expandedByDefault: false,
      sourceIndex: steps.length > 0 ? Math.min(...pendingMessageItems.map((item) => Number(item?.sourceIndex ?? 0))) : 0,
      sourceEndIndex: steps.length > 0 ? Math.max(...pendingMessageItems.map((item) => Number(item?.sourceIndex ?? 0))) : 0,
    });
    pendingMessageItems = [];
    pendingNote = "";
  };

  for (const step of steps) {
    if (step.kind === "thinking") {
      flushCurrent();
      flushPendingMessage();
      result.push(step);
      continue;
    }

    if (step.kind === "message") {
      const note = String(step.note || "").trim();
      if (!note || isLowValueProcessNote(note)) {
        pendingMessageItems.push(...step.items);
        continue;
      }
      if (current && current.note && !processNotesOverlap(current.note, note)) {
        flushCurrent();
      }
      pendingMessageItems.push(...step.items);
      if (!pendingNote || !processNotesOverlap(pendingNote, note)) {
        pendingNote = pendingNote ? `${pendingNote} ${note}` : note;
        pendingNote = compactLine(pendingNote, 360);
      }
      continue;
    }

    if (!isToolStrategyStep(step)) {
      flushCurrent();
      flushPendingMessage();
      result.push(step);
      continue;
    }

    if (!canMergeStrategyStep(current, step, pendingNote)) {
      flushCurrent();
    }

    if (!current) {
      current = {
        ...step,
        id: `turn-archive-step-${step.kind}-${step.id}`,
        note: pendingNote || step.note,
        items: [...pendingMessageItems, ...step.items],
        sourceIndex: pendingMessageItems.length > 0 ? Math.min(step.sourceIndex, ...pendingMessageItems.map((item) => Number(item?.sourceIndex ?? step.sourceIndex))) : step.sourceIndex,
        sourceEndIndex: step.sourceEndIndex,
      };
    } else {
      current.items.push(...pendingMessageItems, ...step.items);
      current.targets = uniqueTargets(current.items, language);
      current.expandedByDefault = current.expandedByDefault || step.expandedByDefault;
      current.sourceEndIndex = step.sourceEndIndex;
      if (!current.note && pendingNote) current.note = pendingNote;
    }
    pendingMessageItems = [];
    pendingNote = "";
  }

  flushCurrent();
  flushPendingMessage();
  return result;
}

const MAX_PHASE_TOOL_ITEMS = Number.MAX_SAFE_INTEGER;

function getPhaseKey(step: TurnArchiveStep): string {
  const phase = step.phase;
  if (!phase) return "";
  if (isContextPhase(step.kind)) return [phase.id, "exploring", "exploring"].join(":");
  return [phase.id, phase.domain || "general", step.kind].join(":");
}

function mergeStepStatus(left: TurnArchiveStepStatus, right: TurnArchiveStepStatus): TurnArchiveStepStatus {
  if (left === "failed" || right === "failed") return "failed";
  if (left === "rejected" || right === "rejected") return "rejected";
  if (left === "blocked" || right === "blocked") return "blocked";
  if (left === "not_executed" || right === "not_executed") return "not_executed";
  if (left === "running" || right === "running") return "running";
  return "done";
}

function canMergePhasedStep(current: TurnArchiveStep | null, next: TurnArchiveStep): boolean {
  if (!current || !current.phase || !next.phase) return false;
  if (getPhaseKey(current) !== getPhaseKey(next)) return false;
  if (isStoppedStepStatus(current.status)) return false;
  const nextToolCount = countToolItems(next);
  return nextToolCount === 0 || countToolItems(current) + nextToolCount <= MAX_PHASE_TOOL_ITEMS;
}

function attachPendingPhaseMessages(
  step: TurnArchiveStep,
  pendingMessages: TurnArchiveStep[],
): TurnArchiveStep {
  const matchingMessages = pendingMessages.filter((message) =>
    message.phase?.id === step.phase?.id &&
    (!message.phase?.domain || !step.phase?.domain || message.phase.domain === step.phase.domain)
  );
  if (matchingMessages.length === 0) return step;
  const messageItems = matchingMessages.flatMap((message) => message.items);
  return {
    ...step,
    items: [...messageItems, ...step.items],
    sourceIndex: Math.min(step.sourceIndex, ...matchingMessages.map((message) => message.sourceIndex)),
  };
}

function makeStandalonePhaseMessage(
  messages: TurnArchiveStep[],
  language: ToolPresentationLanguage,
): TurnArchiveStep | null {
  const first = messages[0];
  if (!first?.phase) return null;
  const phase = first.phase;
  const items = messages.flatMap((message) => message.items);
  return {
    id: `turn-phase-${phase.id}-message-${first.id}`,
    kind: "message",
    status: "done",
    intent: phase.title || defaultIntentForStep("message", language),
    why: "",
    action: "",
    result: "",
    next: "",
    note: "",
    summary: phase.summary || "",
    phase,
    targets: [],
    items,
    expandedByDefault: false,
    sourceIndex: Math.min(...messages.map((message) => message.sourceIndex)),
    sourceEndIndex: Math.max(...messages.map((message) => message.sourceEndIndex)),
  };
}

function mergePhasedSteps(steps: TurnArchiveStep[], language: ToolPresentationLanguage): TurnArchiveStep[] {
  const result: TurnArchiveStep[] = [];
  let current: TurnArchiveStep | null = null;
  let pendingMessages: TurnArchiveStep[] = [];

  const flushCurrent = () => {
    if (!current) return;
    current.targets = uniqueTargets(current.items, language);
    result.push(current);
    current = null;
  };

  const flushPendingMessages = () => {
    if (pendingMessages.length === 0) return;
    const standalone = makeStandalonePhaseMessage(pendingMessages, language);
    if (standalone) result.push(standalone);
    pendingMessages = [];
  };

  for (const rawStep of steps) {
    const step = rawStep.phase ? { ...rawStep, note: "" } : rawStep;
    if (!step.phase) {
      flushCurrent();
      flushPendingMessages();
      result.push(step);
      continue;
    }

    if (step.kind === "message") {
      pendingMessages.push(step);
      continue;
    }

    const next = attachPendingPhaseMessages(step, pendingMessages);
    const nextPhase = next.phase;
    if (!nextPhase) {
      flushCurrent();
      result.push(next);
      continue;
    }
    pendingMessages = pendingMessages.filter((message) =>
      message.phase?.id !== step.phase?.id ||
      (!!message.phase?.domain && !!step.phase?.domain && message.phase.domain !== step.phase.domain)
    );

    if (!canMergePhasedStep(current, next)) {
      flushCurrent();
    }

    if (!current) {
      current = {
        ...next,
        id: `turn-phase-${nextPhase.id}-${nextPhase.domain || "general"}-${next.kind}-${result.length + 1}`,
        intent: nextPhase.title || next.intent,
        summary: nextPhase.summary || next.summary,
      };
    } else {
      current.items.push(...next.items);
      current.targets = uniqueTargets(current.items, language);
      current.status = mergeStepStatus(current.status, next.status);
      current.expandedByDefault = current.expandedByDefault || next.expandedByDefault;
      current.sourceEndIndex = next.sourceEndIndex;
    }
  }

  flushCurrent();
  flushPendingMessages();
  return result;
}

function attachActivityToStep(step: TurnArchiveStep, language: ToolPresentationLanguage): TurnArchiveStep {
  return {
    ...step,
    activity: buildActivityCellFromItems(step.items, language, step.kind),
  };
}

function canMergeCodexActivityStep(current: TurnArchiveStep | null, next: TurnArchiveStep): boolean {
  if (!current?.activity || !next.activity) return false;
  // Runtime v2 emits one durable progress record per concrete command. Those
  // rows are historical facts, not a replaceable "current phase" summary.
  if (isDurableRuntimeV2TimelineStep(current) || isDurableRuntimeV2TimelineStep(next)) {
    return false;
  }
  if (current.kind === "thinking" || next.kind === "thinking") return false;
  if (current.kind === "message" || next.kind === "message") return false;
  if (
    current.items.some(isGameEngineEditorActivityTool) ||
    next.items.some(isGameEngineEditorActivityTool)
  ) {
    return false;
  }
  if (isStoppedStepStatus(current.status)) return false;
  if (isStoppedStepStatus(next.status)) return false;
  if (current.activity.kind === "exploring" && next.activity.kind === "exploring") return true;
  return current.activity.kind === next.activity.kind && current.activity.purposeKey === next.activity.purposeKey;
}

function mergeCodexActivityStep(
  current: TurnArchiveStep,
  next: TurnArchiveStep,
  language: ToolPresentationLanguage,
): TurnArchiveStep {
  const items = [...current.items, ...next.items];
  const status = mergeStepStatus(current.status, next.status);
  const merged: TurnArchiveStep = {
    ...current,
    status,
    items,
    targets: uniqueTargets(items, language),
    expandedByDefault: current.expandedByDefault || next.expandedByDefault,
    sourceEndIndex: next.sourceEndIndex,
  };
  return attachActivityToStep(merged, language);
}

function makeStep(input: {
  block: any;
  index: number;
  language: ToolPresentationLanguage;
}): TurnArchiveStep {
  const { index, language } = input;
  const block = stripInternalPlanRuntimePresentation(input.block);
  const phase = normalizeTurnRuntimePhase(block?.turnPhase, language);
  if (block.type === "thought") {
    return {
      id: `turn-archive-step-thinking-${block.id ?? index}`,
      kind: "thinking",
      status: block.isStreaming ? "running" : "done",
      intent: defaultIntentForStep("thinking", language),
      why: "",
      action: "",
      result: "",
      next: "",
      note: extractReasoningNoteFromText(String(block.content || ""), language),
      summary: "",
      ...(phase ? { phase } : {}),
      targets: [],
      items: [block],
      expandedByDefault: true,
      sourceIndex: index,
      sourceEndIndex: index,
    };
  }

  if (isProgressBlock(block)) {
    const status = mapProgressStatus(block);
    const progressKind = getProgressStepKind(String(block.phase || ""));
    const kind = status === "failed" && progressKind !== "verify"
      ? "blocked"
      : progressKind;
    const targets = uniqueTargets([block], language);
    const sourceItem = block && typeof block === "object" ? { ...block, sourceIndex: index } : block;
    return {
      id: `turn-archive-step-progress-${block.id ?? index}`,
      kind,
      status,
      intent: compactLine(String(block.title || block.action || defaultIntentForStep(kind, language)), 220),
      why: String(block.why || ""),
      action: String(block.action || ""),
      result: String(block.evidence || ""),
      next: String(block.next || ""),
      note: String(block.why || block.action || ""),
      summary: String(block.action || block.evidence || ""),
      ...(phase ? { phase } : {}),
      targets,
      items: [sourceItem],
      expandedByDefault: status === "running" || status === "failed",
      sourceIndex: index,
      sourceEndIndex: index,
    };
  }

  if (isToolBlock(block)) {
    const status = mapToolStatus(block);
    const semanticKind = getToolStepKind(block);
    const kind = isStoppedStepStatus(status) && semanticKind !== "edit"
      ? "blocked"
      : semanticKind;
    const target = compactTarget(block, language);
    const isGameEngineTool = isGameEngineEditorActivityTool(block);
    return {
      id: `turn-archive-step-${kind}-${block.id ?? index}`,
      kind: isGameEngineTool && kind === "message" ? "command" : kind,
      status,
      intent: resolveToolIntent(block, isGameEngineTool && kind === "message" ? "command" : kind, language),
      why: "",
      action: "",
      result: "",
      next: "",
      note: "",
      summary: isGameEngineTool ? getToolPresentationLabel(getSemanticToolName(block), language) : "",
      ...(phase ? { phase } : {}),
      targets: target ? [target] : [],
      items: [block],
      expandedByDefault: isStoppedStepStatus(status),
      sourceIndex: index,
      sourceEndIndex: index,
    };
  }

  const note = block.type === "agent"
    ? extractReasoningNoteFromText(String(block.content || block.message || ""), language)
    : "";
  const sourceItem = block && typeof block === "object" ? { ...block, sourceIndex: index } : block;
  return {
    id: `turn-archive-step-message-${block.id ?? index}`,
    kind: "message",
    status: "done",
    intent: defaultIntentForStep("message", language),
    why: "",
    action: "",
    result: "",
    next: "",
    note,
    summary: "",
    ...(phase ? { phase } : {}),
    targets: [],
    items: [sourceItem],
    expandedByDefault: false,
    sourceIndex: index,
    sourceEndIndex: index,
  };
}

function finalizeStep(
  step: TurnArchiveStep,
  language: ToolPresentationLanguage,
  sourceBlocks: any[],
  includeThoughtNotes: boolean,
): TurnArchiveStep {
  const targets = uniqueTargets(step.items, language);
  const phase = normalizeTurnRuntimePhase(step.phase, language);
  const progressBlock = step.items.find(isProgressBlock);
  const baseSummary = makeSummaryForStep({ ...step, targets }, language);
  const summary = phase?.summary
    ? `${phase.summary}${baseSummary ? `${language === "zh" ? " · " : " · "}${baseSummary}` : ""}`
    : baseSummary;
  if (progressBlock) {
    const progressTitle = compactLine(String(progressBlock.title || step.intent || ""), 160);
    const progressWhy = compactMarkdownSnippet(String(progressBlock.why || step.why || ""), 220);
    const progressAction = compactMarkdownSnippet(String(progressBlock.action || step.action || ""), 220);
    const progressObserved = compactLine(String(progressBlock.observedFact || ""), 220);
    const progressExcerpt = compactLine(String(progressBlock.evidenceExcerpt || ""), 220);
    const progressEvidence = compactLine(String(progressObserved || progressExcerpt || progressBlock.evidence || step.result || ""), 220);
    const progressNext = compactLine(String(progressBlock.next || step.next || ""), 220);
    const intentParts = [
      progressAction || progressTitle,
      progressObserved || progressWhy,
    ].filter(Boolean);
    return {
      ...step,
      ...(phase ? { phase } : {}),
      targets,
      why: progressWhy,
      action: progressAction,
      result: progressEvidence,
      next: progressNext,
      note: progressWhy,
      intent: compactMarkdownSnippet(intentParts.join("\n"), 260),
      summary,
    };
  }
  const narrative = defaultNarrativeForStep({ ...step, targets, summary }, language);
  const persistedIntent = step.items.length === 1 ? compactLine(String(step.items[0]?.intentSummary || ""), 220) : "";
  const hasPersistedIntent = persistedIntent.length > 0;
  const note = step.note || (step.kind === "message" || step.kind === "thinking"
    ? findNearestReasoningNote({
        sourceBlocks,
        beforeIndex: step.sourceIndex,
        kind: step.kind,
        language,
        includeThoughts: includeThoughtNotes,
      })
    : "");
  const intent = hasPersistedIntent ? persistedIntent : step.items.length > 1 && phase ? phase.title : makeNarrativeIntent({ ...step, targets, ...narrative, note, summary }, language);
  return {
    ...step,
    ...(phase ? { phase } : {}),
    targets,
    ...narrative,
    note,
    intent,
    summary,
  };
}

function makeCounts(steps: TurnArchiveStep[]): TurnProcessArchiveCounts {
  const counts: TurnProcessArchiveCounts = {
    discover: 0,
    inspect: 0,
    edit: 0,
    command: 0,
    verify: 0,
    blocked: 0,
    failed: 0,
    rejected: 0,
    message: 0,
    thought: 0,
    table: 0,
  };
  for (const step of steps) {
    if (step.kind === "thinking") counts.thought += 1;
    else counts[step.kind] += 1;
    if (step.status === "failed") counts.failed += 1;
    if (step.status === "rejected") counts.rejected += 1;
    for (const item of step.items) {
      const toolName = getSemanticToolName(item);
      if (toolName === "analyze_tabular_document" || toolName === "query_tabular_document") {
        counts.table += 1;
      }
    }
  }
  return counts;
}

function makeSummaryText(steps: TurnArchiveStep[], counts: TurnProcessArchiveCounts, language: ToolPresentationLanguage): string {
  const parts: string[] = [];
  if (language === "en") {
    parts.push(`${steps.length} step${steps.length === 1 ? "" : "s"}`);
    const contextCount = counts.discover + counts.inspect;
    if (contextCount) parts.push(`${contextCount} context`);
    if (counts.edit) parts.push(`${counts.edit} edit`);
    if (counts.verify) parts.push(`${counts.verify} verify`);
    if (counts.command) parts.push(`${counts.command} command`);
    if (counts.blocked) parts.push(`${counts.blocked} blocked`);
    if (counts.thought) parts.push(`${counts.thought} thought`);
    return parts.join(" / ");
  }

  parts.push(`${steps.length} 步`);
  const contextCount = counts.discover + counts.inspect;
  if (contextCount) parts.push(`上下文 ${contextCount}`);
  if (counts.edit) parts.push(`编辑 ${counts.edit}`);
  if (counts.verify) parts.push(`验证 ${counts.verify}`);
  if (counts.command) parts.push(`命令 ${counts.command}`);
  if (counts.blocked) parts.push(`受阻 ${counts.blocked}`);
  if (counts.thought) parts.push(`思考 ${counts.thought}`);
  return parts.join(" / ");
}

function buildModelFromSteps(input: {
  blocks: any[];
  sourceBlocks?: any[];
  steps: TurnArchiveStep[];
  language: ToolPresentationLanguage;
  includeThoughtNotes?: boolean;
  mergeAdjacent?: boolean;
}): TurnProcessArchiveModel {
  const includeThoughtNotes = input.includeThoughtNotes !== false;
  const mergeAdjacent = input.mergeAdjacent !== false;
  const sourceBlocks = input.sourceBlocks || input.blocks;
  const hasPhaseSteps = input.steps.some((step) => !!step.phase);
  const strategySteps = hasPhaseSteps
    ? mergePhasedSteps(input.steps, input.language)
    : mergeStrategySteps(input.steps, input.language);
  const normalizedSteps: TurnArchiveStep[] = [];
  for (const next of strategySteps) {
    const current = normalizedSteps[normalizedSteps.length - 1] || null;
    if (canMergeSteps(current, next, mergeAdjacent)) {
      current!.items.push(...next.items);
      current!.targets = uniqueTargets(current!.items, input.language);
      current!.expandedByDefault = current!.expandedByDefault || next.expandedByDefault;
      current!.sourceEndIndex = next.sourceEndIndex;
      if (isContextPhase(current!.kind) && isContextPhase(next.kind)) {
        current!.intent = defaultIntentForStep(current!.kind, input.language);
      }
      continue;
    }
    normalizedSteps.push(next);
  }
  const finalizedStepsWithActivity = normalizedSteps
    .map((step) => attachActivityToStep(finalizeStep(step, input.language, sourceBlocks, includeThoughtNotes), input.language))
    .filter((step) => step.kind !== "message" || !!step.phase || String(step.note || "").trim().length > 0);
  const finalizedSteps: TurnArchiveStep[] = [];
  for (const step of finalizedStepsWithActivity) {
    const current = finalizedSteps[finalizedSteps.length - 1] || null;
    if (canMergeCodexActivityStep(current, step)) {
      finalizedSteps[finalizedSteps.length - 1] = mergeCodexActivityStep(current!, step, input.language);
      continue;
    }
    finalizedSteps.push(step);
  }
  const counts = makeCounts(finalizedSteps);
  const previewTargets: string[] = [];
  for (const step of finalizedSteps) {
    for (const target of step.targets) {
      if (target && previewTargets.length < 3 && !previewTargets.includes(target)) {
        previewTargets.push(target);
      }
    }
  }

  return {
    blocks: input.blocks,
    steps: finalizedSteps,
    counts,
    totalCount: input.blocks.length,
    stepCount: finalizedSteps.length,
    summaryText: makeSummaryText(finalizedSteps, counts, input.language),
    currentJudgment: "",
    previewTargets,
  };
}

export function buildTurnProcessArchiveModel(input: {
  blocks: any[];
  finalVisibleAgentIndex: number;
  language?: ToolPresentationLanguage;
  includeThoughts?: boolean;
  includeThoughtNotes?: boolean;
}): TurnProcessArchiveModel {
  const language = normalizeLanguage(input.language);
  const includeThoughts = input.includeThoughts !== false;
  const includeThoughtNotes = input.includeThoughtNotes !== false;
  const latestThoughtId = getLatestThoughtBlock(input.blocks)?.id ?? null;
  const archiveEntries = input.blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block, index }) => {
    if (isInternalRuntimeProgressBlock(block)) return false;
    if (!isProcessArchiveCandidate(block, input.finalVisibleAgentIndex, index)) return false;
    if (block.type === "thought" && !includeThoughts) return false;
    if (block.type === "thought" && block.id !== latestThoughtId) return false;
    return true;
  });
  const archiveBlocks = archiveEntries.map((entry) => entry.block);

  const steps: TurnArchiveStep[] = [];
  archiveEntries.forEach(({ block, index }) => {
    const next = makeStep({ block, index, language });
    steps.push(next);
  });

  return buildModelFromSteps({
    blocks: archiveBlocks,
    sourceBlocks: input.blocks,
    steps,
    language,
    includeThoughtNotes,
  });
}

export function buildLiveTurnProcessTimelineModel(input: {
  blocks: any[];
  language?: ToolPresentationLanguage;
  includeThoughts?: boolean;
  includeModelFeedback?: boolean;
}): TurnProcessArchiveModel {
  const language = normalizeLanguage(input.language);
  const includeThoughts = input.includeThoughts !== false;
  const liveBlocks: any[] = [];
  const steps: TurnArchiveStep[] = [];
  input.blocks.forEach((block, index) => {
    if (!block || block.type === "user") return;
    if (isInternalRuntimeProgressBlock(block)) return;
    if (block.type === "thought") {
      return;
    }
    if (!isLiveProcessCandidate(block)) {
      return;
    }
    if (input.includeModelFeedback === false && isTurnInterimFeedbackBlock(block)) return;

    liveBlocks.push(block);
    const next = makeStep({ block, index, language });
    steps.push(next);
  });

  return buildModelFromSteps({
    blocks: liveBlocks,
    sourceBlocks: input.blocks,
    steps,
    language,
    includeThoughtNotes: includeThoughts,
    mergeAdjacent: false,
  });
}
