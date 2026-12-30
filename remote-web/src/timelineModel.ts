/// <reference types="vite/client" />
import { buildTurnProcessArchiveModel, summarizeTurnActivityIssues, type TurnArchiveStep } from "../../src/lib/turnProcessArchive";
import { isTransparentToolNarrationBlock, shouldSuppressAgentToolEcho } from "../../src/lib/chat/chatBlockVisibility";
import { sanitizeAssistantDisplayContent, stripPlanBlocks } from "../../src/lib/sanitize";
import { deriveTurnProgressItems } from "../../src/lib/turnProgress";
import { buildTurnTaskProgressModel } from "../../src/lib/chat/turnTaskProgressModel";
import { hasVisualizePrefix } from "../../src/lib/visualizeCommand";
import type { RemoteTaskBlock, RemoteTurnDisplay, RemoteTurnTaskProgress } from "./protocol";

export type MessageRow = { kind: "message"; block: RemoteTaskBlock; visualizeRequested?: boolean };
export type ActivityRow = { kind: "activity"; blocks: RemoteTaskBlock[]; turnId?: string };
export type VisualsRow = { kind: "visuals"; blocks: RemoteTaskBlock[]; turnId?: string };
export type TasksRow = { kind: "tasks"; progress: RemoteTurnTaskProgress };
export type TranscriptRow = MessageRow | ActivityRow | VisualsRow | TasksRow
  | { kind: "header"; turn: RemoteTurnDisplay }
  | { kind: "agents"; turn: RemoteTurnDisplay };
export type ActivityStep = Pick<TurnArchiveStep, "kind" | "status" | "intent" | "activity"> & { items: RemoteTaskBlock[] };

const turnNotices = new Set([
  "context_compression", "plan_quality_gate", "plan_execution_checkpoint",
  "execution_checkpoint", "unity_game_view_capture", "validation_visual_capture", "game_studio_local_markdown",
]);

function isVisualBlock(block: RemoteTaskBlock): boolean {
  return block.type === "system" && (
    Boolean(block.validationVisual) ||
    block.variant === "validation_visual_capture" ||
    block.variant === "unity_game_view_capture"
  );
}

function isActivity(block: RemoteTaskBlock, index: number, blocks: RemoteTaskBlock[], hasTools: boolean, hasFinal: boolean) {
  if (block.type === "user") return false;
  if (block.type === "system") return hasTools && !turnNotices.has(block.variant || "");
  if (block.type !== "agent") return true;
  if (block.options?.length || block.choiceRequest || block.selectedOption) return false;
  if (block.visibility) {
    return block.visibility === "user_progress" ||
      ((hasTools || hasFinal) && (block.visibility === "assistant_update" || block.visibility === "stage_summary"));
  }
  // Older hosts send no visibility metadata. Keep the last reply and any
  // substantive intermediate message, folding only desktop-recognized echoes.
  return hasTools && !block.streaming && blocks.slice(index + 1).some(b => b.type === "agent" || b.type === "tool")
    && (shouldSuppressAgentToolEcho(blocks, index) || isTransparentToolNarrationBlock(block));
}

function matching(block: RemoteTaskBlock, query: string) {
  return [
    block.content,
    block.toolName,
    block.executionName,
    block.target,
    block.diff?.path,
    block.message,
    block.validationVisual?.title,
    block.validationVisual?.summary,
    block.validationVisual?.screenshotPath,
    ...(block.validationVisual?.diagnostics || []),
    ...(block.contextItems || []).map(item => item.label),
  ].some(value => value?.toLowerCase().includes(query));
}

/** Paginated and legacy snapshots can omit either the prompt or turn ids.
 * Split before filtering so search never joins unrelated activities. */
export function transcriptRows(blocks: RemoteTaskBlock[], filter = "", globalChat = false): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  const query = filter.trim().toLowerCase();
  const cards = new Map<string, TasksRow>();
  const projected = new Set<string>();
  const displays = new Map<string, RemoteTaskBlock>();
  const headers = new Set<string>();
  // Match before filtering. Guidance can split a turn, and a page can start mid-turn.
  const visualTurns = new Set(blocks.filter(block => block.type === "user" && !block.isGuidance &&
    block.turnId && hasVisualizePrefix(block.content || "")).map(block => block.turnId));
  if (!globalChat) for (const block of blocks) {
    if (block.turnId && block.turnDisplay?.turnId === block.turnId) displays.set(block.turnId, block);
  }
  let turn: RemoteTaskBlock[] = [];
  let turnId: string | undefined;

  function flush() {
    if (!turn.length) return;
    const visualizeRequested = turnId ? visualTurns.has(turnId) :
      turn[0].type === "user" && !turn[0].isGuidance && hasVisualizePrefix(turn[0].content || "");
    const anchor = turnId ? displays.get(turnId) : undefined;
    const display = anchor?.turnDisplay;
    if (display && !headers.has(display.turnId) && (!query ||
        [display.title, display.statusLabel].some(text => text.toLowerCase().includes(query)))) {
      headers.add(display.turnId);
      rows.push({ kind: "header", turn: display });
    }
    const source = !globalChat && [...turn].reverse().find(b =>
      b.taskProgress?.turnId === turnId && b.taskProgress?.tasks.length);
    const progress = source ? source.taskProgress : undefined;
    // Only public transcript blocks reach this point. Read legacy plan data
    // before stripping its protocol markup and before applying the search.
    const tasks = globalChat ? [] : progress?.tasks ?? deriveTurnProgressItems(turn);
    const key = turnId || "legacy-" + (turn.find(b => b.type === "jobList")?.id ?? turn[0].id);
    const hasTools = turn.some(b => b.type === "tool");
    const finals = new Set(turn.filter(b => b.type === "agent" && b.visibility === "assistant_final" && !b.contentTruncated)
      .map(b => b.content));
    let group: ActivityRow | undefined;
    let beforeReply: number | undefined;
    const visualBlocks: RemoteTaskBlock[] = [];
    turn.forEach((block, index) => {
      if (block.type === "jobList") return;
      if (isVisualBlock(block)) {
        if (!block.validationVisual && !block.content?.trim()) return;
        if (!query || matching(block, query)) visualBlocks.push(block);
        return;
      }
      const process = isActivity(block, index, turn, hasTools, finals.size > 0);
      if (block.type === "agent") {
        if (process && !block.contentTruncated && finals.has(block.content)) return;
        const content = stripPlanBlocks(block.content || "").trim();
        if (!content && !block.streaming && !block.contentTruncated && !block.selectedOption) return;
        block = { ...block, content };
      }
      if (!process) group = undefined;
      if (query && !matching(block, query)) return;
      if (!process) {
        if (block.type === "agent" && (block.visibility === "assistant_final" || !finals.size)) beforeReply = rows.length;
        rows.push({ kind: "message", block, ...(visualizeRequested && block.type === "agent" ? { visualizeRequested } : {}) });
      } else {
        if (!group) {
          group = { kind: "activity", blocks: [], turnId };
          rows.push(group);
        }
        group.blocks.push(block);
      }
    });
    const insertAt = beforeReply ?? rows.length;
    if (visualBlocks.length) {
      rows.splice(insertAt, 0, { kind: "visuals", turnId, blocks: visualBlocks });
    }
    if (tasks.length && (progress || !projected.has(key))) {
      // A page boundary or a guidance message can split one turn. The newest
      // explicit projection wins over old pages and legacy lists.
      const row: TasksRow = { kind: "tasks", progress: progress ?? { turnId: key, tasks } };
      if (progress) projected.add(key);
      cards.set(key, row);
      rows.splice(insertAt, 0, row);
    }
    if (display && (display.subagents || display.delegationNotice) && turn.some(block => block.id === anchor.id)) {
      const labels = [display.delegationNotice, ...(display.subagents?.recent.flatMap(run => [run.name, run.label]) ?? [])];
      if (!query || labels.some(text => text?.toLowerCase().includes(query))) {
        rows.splice(insertAt, 0, { kind: "agents", turn: display });
      }
    }
    turn = [];
    turnId = undefined;
  }

  for (const block of blocks) {
    const id = block.turnId || block.taskProgress?.turnId;
    if (block.type === "user" || (turnId && id && id !== turnId)) flush();
    turnId ??= id;
    turn.push(block.type === "agent" ? { ...block, content: sanitizeAssistantDisplayContent(block.content || "") } : block);
  }
  flush();
  return rows.filter(row => row.kind !== "tasks" || (
    cards.get(row.progress.turnId) === row &&
    buildTurnTaskProgressModel(row.progress).items.some(item => !query || item.title.toLowerCase().includes(query))
  ));
}

// Deltas keep unchanged receipt objects even when the host streams text.
// Don't rebuild hundreds of desktop archive steps for each text fragment.
const cachedActivities = new WeakMap<RemoteTaskBlock, ReturnType<typeof buildActivity>>();

export function activityModel(blocks: RemoteTaskBlock[], language: "zh" | "en") {
  const tools = blocks.filter(block => block.type === "tool");
  const previous = cachedActivities.get(tools[0]);
  if (previous && previous.language === language && previous.tools.length === tools.length &&
    tools.every((tool, i) => tool === previous.tools[i])) return previous;
  const model = buildActivity(tools, language);
  if (tools.length) cachedActivities.set(tools[0], model);
  return model;
}

function buildActivity(tools: RemoteTaskBlock[], language: "zh" | "en") {
  const archive = buildTurnProcessArchiveModel({
    blocks: tools.map(block => block.toolOutcome === "failed" ? { ...block, toolStatus: "failed" } : block),
    finalVisibleAgentIndex: -1, language, includeThoughts: false,
  });
  const steps: ActivityStep[] = [...archive.steps];
  const entries = new Map<number, ActivityStep>();
  for (const step of steps) {
    for (const item of step.items) entries.set(item.id, step);
  }
  // Localized or third-party tool names may have no desktop archive category.
  // Keep these receipts and their Diff links available inside the disclosure.
  for (const block of tools) {
    if (entries.has(block.id)) continue;
    const status = block.toolOutcome || block.toolStatus || block.status;
    const step: ActivityStep = {
      items: [block], kind: block.diff ? "edit" : "message",
      intent: block.toolName || (language === "zh" ? "调用工具" : "Run tool"),
      status: status === "not_executed" || status === "blocked" || status === "rejected" ? status
        : status === "failed" || status === "error" ? "failed"
        : status === "running" || status === "pending" ? "running" : "done",
    };
    steps.push(step);
    entries.set(block.id, step);
  }
  const changedFiles = new Set(tools.flatMap(b => b.diff ? [b.diff.path || b.target || b.id] : []));
  const issues = summarizeTurnActivityIssues(steps, language);
  return { steps, entries, issues, changedFiles: changedFiles.size, tools, language };
}
