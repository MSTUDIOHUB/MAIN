import { redactPendingReviewSecrets, redactTerminalCredentials } from "../terminalCredentials";
import {
  getToolPermissionResolutionIdentity,
  perCallToolPermissionExplanation,
  requiresPerCallToolPermissionApproval,
  toUserChoiceResolutionIdentity,
  type ActionRequest,
} from "../actionRequest";
import { buildLineDiff } from "../diff";
import { isInternalRuntimeProgressBlock } from "../runtimeProgressVisibility";
import { GLOBAL_CHAT_KEY } from "../sessionTypes";
import type { TaskBlock, ToolDiffSnapshot } from "../taskTypes";
import {
  extractValidationVisualFromBlock,
  groupValidationVisuals,
  isValidationVisualSystemBlock,
  sanitizeValidationVisualForPersist,
  sanitizeValidationVisualImageForPersist,
} from "../validationVisual";
import {
  REMOTE_DIFF_DETAIL_MAX_LINES,
  REMOTE_DIFF_PREVIEW_MAX_LINES,
  REMOTE_PROTOCOL_VERSION,
  type RemoteActionRequest,
  type RemoteCanonicalRunIdentity,
  type RemoteDeltaPayload,
  type RemoteDiffPreview,
  type RemoteModelOption,
  type RemotePlanArtifactSummary,
  type RemotePlanDocumentRef,
  type RemoteSessionSummary,
  type RemoteSessionTarget,
  type RemoteSnapshotPayload,
  type RemoteTaskBlock,
  type RemoteTurnDisplay,
  type RemoteTurnTaskProgress,
  type RemoteUserChoiceIdentity,
  type RemoteUserQuestionnaire,
  type RemoteValidationVisual,
  type RemoteWorkspaceInfo,
} from "./protocol";

const MAX_TEXT_PREVIEW_CHARS = 12_000;
const MAX_TOOL_MSG_CHARS = 2_000;
const MAX_BLOCKS_IN_SNAPSHOT = 160;
const MAX_REMOTE_VISUAL_THUMBNAILS = 8;

export interface RemoteProjectableSession {
  collaboration?: RemoteSessionSummary["collaboration"];
  id: number;
  title: string;
  updatedAtMs?: number;
  active?: boolean;
  forkedFrom?: { sourceSessionId: number } | null;
}

export interface RemoteProjectablePlanArtifact {
  documentId?: string;
  path: string;
  title: string;
  content: string;
  revision?: number;
  updatedAt: number;
}

export interface RemoteProjectableState {
  currentWorkspace: string;
  workspaces: RemoteWorkspaceInfo[];
  capabilities?: RemoteSnapshotPayload["capabilities"];
  appearance?: RemoteSnapshotPayload["appearance"];
  usage?: RemoteSnapshotPayload["usage"];
  engineManual?: RemoteSnapshotPayload["engineManual"];
  capsule?: RemoteSnapshotPayload["capsule"];
  models: RemoteModelOption[];
  reasoningControls?: RemoteSnapshotPayload["reasoningControls"];
  sessionTarget: RemoteSessionTarget | null;
  stopTarget: RemoteCanonicalRunIdentity | null;
  planMarkdown: string | null;
  sessionsByWorkspace: Record<string, RemoteProjectableSession[]>;
  currentSessionId: number | null;
  currentSessionKey: string | null;
  agentStatus: string;
  isGenerating: boolean;
  canGuide: boolean;
  guidanceTarget: RemoteCanonicalRunIdentity | null;
  taskFlow: TaskBlock[];
  resolveTurnTasks?: (page: TaskBlock[], display?: Map<number, RemoteTurnDisplay>) => ReadonlyMap<number, RemoteTurnTaskProgress>;
  transcriptPartial?: boolean;
  activeActionRequest: ActionRequest | null;
  autoReview?: RemoteSnapshotPayload["autoReview"];
  composerPreferences?: RemoteSnapshotPayload["composerPreferences"];
  pendingRunDecision?: RemoteSnapshotPayload["pendingRunDecision"];
  argumentDisclosure?: Extract<RemoteActionRequest, { kind: "tool_permission" }>["argumentDisclosure"];
  planArtifacts: RemoteProjectablePlanArtifact[];
  subagents?: RemoteSnapshotPayload["subagents"];
  reasoningDisplay: string;
  language: "zh" | "en";
  hasPersistingEntry: boolean;
}

function truncateText(text: string, maxChars: number): { value: string; truncated: boolean } {
  if (text.length <= maxChars) return { value: text, truncated: false };
  return {
    value: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

export function buildCompactDiffPreview(
  diff: ToolDiffSnapshot,
  maxLines = REMOTE_DIFF_PREVIEW_MAX_LINES,
): RemoteDiffPreview {
  if (diff.binary) {
    return {
      path: diff.path,
      added: 0,
      removed: 0,
      existed: diff.existed,
      binary: true,
      lines: [],
      truncated: false,
      totalLines: 0,
    };
  }
  const allLines = buildLineDiff(diff.old || "", diff.new || "");
  let added = 0, removed = 0;
  for (const line of allLines) {
    if (line.type === "added") added++;
    if (line.type === "removed") removed++;
  }

  // Keep changed lines plus up to 2 lines of context when truncating.
  const keepIndices = new Set<number>();
  if (allLines.length <= maxLines) {
    for (let i = 0; i < allLines.length; i += 1) keepIndices.add(i);
  } else {
    for (let i = 0; i < allLines.length; i += 1) {
      if (allLines[i].type !== "unchanged") {
        for (let c = Math.max(0, i - 2); c <= Math.min(allLines.length - 1, i + 2); c += 1) {
          keepIndices.add(c);
        }
      }
    }
    if (keepIndices.size === 0) {
      for (let i = 0; i < Math.min(maxLines, allLines.length); i += 1) keepIndices.add(i);
    }
  }
  const ordered = Array.from(keepIndices).sort((a, b) => a - b);
  const sliced: RemoteDiffPreview["lines"] = [];
  let remaining = maxLines <= REMOTE_DIFF_PREVIEW_MAX_LINES ? 16_000 : 1_500_000;
  let clipped = false;
  for (const idx of ordered.slice(0, maxLines)) {
    const line = allLines[idx];
    const part = truncateText(line.text, remaining);
    sliced.push({ type: line.type, text: part.value });
    remaining -= line.text.length;
    if (part.truncated) clipped = true;
    if (remaining <= 0) break;
  }
  return {
    path: diff.path,
    added,
    removed,
    existed: diff.existed,
    lines: sliced,
    truncated: clipped || allLines.length > sliced.length,
    totalLines: allLines.length,
  };
}

export function extractDiffDetailForTask(
  taskFlow: TaskBlock[],
  taskId: number,
  maxLines = REMOTE_DIFF_DETAIL_MAX_LINES,
): RemoteDiffPreview | null {
  const block = taskFlow.find((item) => item.id === taskId && item.type === "tool" && item.audience !== "internal");
  if (!block || block.type !== "tool" || !block.diff) return null;
  const boundedMax = Math.max(40, Math.min(maxLines, REMOTE_DIFF_DETAIL_MAX_LINES));
  return buildCompactDiffPreview(block.diff, boundedMax);
}

function projectUserChoiceIdentity(
  raw: ReturnType<typeof toUserChoiceResolutionIdentity>,
): RemoteUserChoiceIdentity {
  return {
    sessionKey: raw.sessionKey,
    turnId: raw.turnId,
    runId: raw.runId,
    requestId: raw.requestId,
    parentRunId: raw.parentRunId ?? null,
    optionValues: [...raw.optionValues],
    allowCustomReply: raw.allowCustomReply,
    status: raw.status,
    ...(raw.questionnaire
      ? { questionnaire: JSON.parse(JSON.stringify(raw.questionnaire)) as RemoteUserQuestionnaire }
      : {}),
    ...(raw.executionBlocker
      ? { executionBlocker: { sessionEpoch: raw.executionBlocker.sessionEpoch } }
      : {}),
  };
}

export function projectActionRequest(
  request: ActionRequest | null,
  planMarkdown: string | null,
  language: "zh" | "en",
  context?: Pick<RemoteProjectableState, "autoReview" | "argumentDisclosure" | "sessionTarget">,
): RemoteActionRequest | null {
  if (!request || request.status !== "pending") return null;

  if (request.kind === "tool_permission") {
    const requiresPerCallOnly = requiresPerCallToolPermissionApproval(
      request.risk,
      request.approvalRequiredCapability,
    );
    const explanation = perCallToolPermissionExplanation(
      request.risk,
      request.approvalRequiredCapability,
      language,
      context?.autoReview?.enabled,
    );
    return {
      kind: "tool_permission",
      requestId: request.requestId,
      status: request.status,
      title: request.title,
      toolName: request.toolName,
      target: request.target,
      risk: request.risk,
      preview: truncateText(request.target || "", 600).value,
      requiresPerCallOnly,
      perCallExplanation: explanation,
      ...(context?.argumentDisclosure ? { argumentDisclosure: context.argumentDisclosure } : {}),
      identity: {
        ...getToolPermissionResolutionIdentity(request),
        ...(context?.sessionTarget ? { sessionEpoch: context.sessionTarget.sessionEpoch } : {}),
      },
    };
  }

  if (request.kind === "plan_review") {
    return {
      kind: "plan_review",
      requestId: request.requestId,
      status: request.status,
      title: request.title,
      planRevision: request.planRevision,
      artifactPaths: [...request.artifactPaths],
      // Never substitute a same-path artifact. Only the reviewed revision is approvable.
      markdownPreview: typeof planMarkdown === "string" ? planMarkdown : "",
      markdownTruncated: false,
      identity: {
        sessionKey: request.sessionKey,
        ...(request.sessionEpoch ? { sessionEpoch: request.sessionEpoch } : {}),
        turnId: request.turnId,
        runId: request.runId,
        parentRunId: request.parentRunId ?? null,
        requestId: request.requestId,
        planRevision: request.planRevision,
        artifactHash: request.artifactHash,
        ...(request.documentRef
          ? {
              documentRef: JSON.parse(JSON.stringify(request.documentRef)) as RemotePlanDocumentRef,
            }
          : {}),
      },
    };
  }

  return {
    kind: "user_choice",
    requestId: request.requestId,
    status: request.status,
    title: request.title,
    question: request.question,
    ...(request.questionnaire
      ? { questionnaire: JSON.parse(JSON.stringify(request.questionnaire)) as RemoteUserQuestionnaire }
      : {}),
    ...(request.verification ? { verification: { ...request.verification } } : {}),
    optionValues: [...request.optionValues],
    allowCustomReply: request.allowCustomReply,
    identity: projectUserChoiceIdentity(toUserChoiceResolutionIdentity(request)),
  };
}

export function isRemoteBlockVisible(block: TaskBlock, reasoningVisible: boolean): boolean {
  if (isInternalRuntimeProgressBlock(block)) return false;
  if (block.type === "agent") return !block.hiddenProcess && block.visibility !== "hidden_process";
  return block.type !== "thought" || reasoningVisible;
}

export function projectHistoryPage(
  taskFlow: TaskBlock[],
  reasoningVisible: boolean,
  before?: number,
  resolveTurnTasks?: RemoteProjectableState["resolveTurnTasks"],
  language: "zh" | "en" = "zh",
) {
  const end = before === undefined ? taskFlow.length : taskFlow.findIndex(b => b.id === before);
  if (end < 0) throw new Error("历史定位已过期，请重新同步");
  const page: TaskBlock[] = [];
  for (let i = end - 1; i >= 0 && page.length <= MAX_BLOCKS_IN_SNAPSHOT; i--) {
    if (isRemoteBlockVisible(taskFlow[i], reasoningVisible)) page.push(taskFlow[i]);
  }
  const more = page.length > MAX_BLOCKS_IN_SNAPSHOT;
  if (more) page.pop();
  const blocks = projectTaskBlocks(page.reverse(), reasoningVisible, language);
  // Annotate a real visible block per turn. Changes to a checklist alone now
  // travel through the same ordered deltas, including when a new reply arrives.
  const display = new Map<number, RemoteTurnDisplay>();
  const progress = resolveTurnTasks?.(page, display);
  if (progress?.size || display.size) {
    for (const block of blocks) {
      const turn = display.get(block.id);
      if (turn && turn.turnId === block.turnId) block.turnDisplay = turn;
      const card = progress?.get(block.id);
      if (!card?.tasks.length) continue;
      const { turnId, currentPlanTaskId, turnStatus, isLive } = card;
      block.taskProgress = {
        turnId, currentPlanTaskId, turnStatus, isLive,
        tasks: card.tasks.map(({ id, text, status, validationStatus, statusReason }) => ({
          id, text: truncateText(redactPendingReviewSecrets(redactTerminalCredentials(text)), MAX_TOOL_MSG_CHARS).value,
          status, validationStatus,
          ...(statusReason && status !== "completed" ? {
            statusReason: truncateText(redactPendingReviewSecrets(redactTerminalCredentials(statusReason)), MAX_TOOL_MSG_CHARS).value,
          } : {}),
        })),
      };
    }
  }
  // History can contain many escaped strings and tool details. Budget the
  // actual UTF-8 representation and leave room for the current decision.
  let remaining = 1024 * 1024;
  const encoder = new TextEncoder();
  for (let i = blocks.length - 1; i >= 0; i--) {
    remaining -= encoder.encode(JSON.stringify(blocks[i])).length;
    if (remaining < 0 && i + 1 < blocks.length) return { blocks: blocks.slice(i + 1), more: true };
  }
  return { blocks, more };
}

function projectRemoteValidationVisual(
  block: Extract<TaskBlock, { type: "system" }>,
  language: "zh" | "en",
  includeThumbnail: boolean,
): RemoteValidationVisual | undefined {
  const frame = extractValidationVisualFromBlock(block, language);
  if (!frame) return undefined;
  const evidence = sanitizeValidationVisualForPersist(frame.evidence);
  if (!evidence) return undefined;
  const sanitizedImage = includeThumbnail ? sanitizeValidationVisualImageForPersist(block.image) : undefined;
  const thumbnailDataUrl = sanitizedImage?.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")
    ? sanitizedImage.thumbnailDataUrl
    : undefined;
  return {
    id: evidence.id,
    source: evidence.source,
    status: evidence.status,
    title: evidence.title,
    ...(evidence.summary ? { summary: evidence.summary } : {}),
    ...(evidence.screenshotPath ? { screenshotPath: evidence.screenshotPath } : {}),
    ...(evidence.dimensions ? { dimensions: evidence.dimensions } : {}),
    ...(evidence.facts.length > 0 ? { facts: evidence.facts.map((fact) => ({ ...fact })) } : {}),
    ...(evidence.diagnostics?.length ? { diagnostics: [...evidence.diagnostics] } : {}),
    ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
  };
}

export function projectTaskBlocks(
  taskFlow: TaskBlock[],
  reasoningVisible: boolean,
  language: "zh" | "en" = "zh",
): RemoteTaskBlock[] {
  const visible = taskFlow.filter((block) => isRemoteBlockVisible(block, reasoningVisible));
  const recent = visible.length > MAX_BLOCKS_IN_SNAPSHOT
    ? visible.slice(visible.length - MAX_BLOCKS_IN_SNAPSHOT)
    : visible;
  const bounded = groupValidationVisuals(recent, block => block.type === "system" ? block.validationVisual : undefined,
    block => block.turnId, (block, validationVisual) => block.type === "system" ? { ...block, validationVisual } : block, language);
  const thumbnailAllowedIds = new Set<number>();
  for (let i = bounded.length - 1; i >= 0 && thumbnailAllowedIds.size < MAX_REMOTE_VISUAL_THUMBNAILS; i -= 1) {
    const candidate = bounded[i];
    if (isValidationVisualSystemBlock(candidate)) {
      thumbnailAllowedIds.add(candidate.id);
    }
  }
  const projected: RemoteTaskBlock[] = [];
  for (const block of bounded) {

    if (block.type === "thought") {
      projected.push({
        id: block.id,
        type: "thought",
        turnId: block.turnId,
        content: truncateText(block.content || "", MAX_TEXT_PREVIEW_CHARS).value,
        ...(block.content?.length > MAX_TEXT_PREVIEW_CHARS ? { contentTruncated: true } : {}),
        streaming: block.isStreaming,
        duration: block.duration,
      });
      continue;
    }

    if (block.type === "user") {
      projected.push({
        id: block.id,
        type: "user",
        turnId: block.turnId,
        content: truncateText(block.content || "", MAX_TEXT_PREVIEW_CHARS).value,
        ...(block.content?.length > MAX_TEXT_PREVIEW_CHARS ? { contentTruncated: true } : {}),
        isGuidance: !!block.runtimeGuidance,
        // Project display labels only. Do not serialize attachments, image
        // previews, the path field or private knowledge handles.
        ...(block.contextItems?.length ? { contextItems: block.contextItems.map(({ kind, label, status }) => ({
          kind, label: truncateText(label || "", 256).value, status,
        })) } : {}),
        ...(block.images?.length ? { imageCount: block.images.length } : {}),
      });
      continue;
    }

    if (block.type === "agent") {
      projected.push({
        id: block.id,
        type: "agent",
        turnId: block.turnId,
        ...(block.visibility && block.visibility !== "hidden_process" ? { visibility: block.visibility } : {}),
        content: truncateText(block.content || "", MAX_TEXT_PREVIEW_CHARS).value,
        ...(block.content?.length > MAX_TEXT_PREVIEW_CHARS ? { contentTruncated: true } : {}),
        streaming: block.streaming,
        selectedOption: block.selectedOption,
        ...(block.options
          ? {
              options: block.options.map((opt) => ({
                label: opt.label,
                value: opt.value,
                action: opt.action,
              })),
            }
          : {}),
        ...(block.choiceRequest
          ? {
              choiceRequest: JSON.parse(
                JSON.stringify(block.choiceRequest),
              ) as RemoteUserChoiceIdentity,
            }
          : {}),
      });
      continue;
    }

    if (block.type === "tool") {
      projected.push({
        id: block.id,
        type: "tool",
        turnId: block.turnId,
        toolName: block.toolName,
        ...(block.executionName ? { executionName: block.executionName } : {}),
        target: truncateText(block.target || "", 400).value,
        status: block.status,
        toolStatus: block.toolStatus,
        toolOutcome: block.toolOutcome,
        message: block.message ? truncateText(block.message, MAX_TOOL_MSG_CHARS).value : undefined,
        diff: block.diff ? buildCompactDiffPreview(block.diff) : undefined,
      });
      continue;
    }

    if (block.type === "progress") {
      const text = [block.title, block.action, block.evidence].filter(Boolean).join(" · ");
      projected.push({
        id: block.id,
        type: "progress",
        turnId: block.turnId,
        content: truncateText(text, 400).value,
        toolName: block.toolName,
        target: block.target,
      });
      continue;
    }

    if (block.type === "jobList") {
      projected.push({
        id: block.id,
        type: "jobList",
        turnId: block.turnId,
        jobs: (block.jobs || []).map((job) => ({
          id: job.id,
          subject: job.subject,
          status: job.status,
        })),
      });
      continue;
    }

    if (block.type === "system") {
      const validationVisual = isValidationVisualSystemBlock(block)
        ? projectRemoteValidationVisual(block, language, thumbnailAllowedIds.has(block.id))
        : undefined;
      projected.push({
        id: block.id,
        type: "system",
        turnId: block.turnId,
        content: truncateText(block.content || "", MAX_TOOL_MSG_CHARS).value,
        ...(block.content?.length > MAX_TOOL_MSG_CHARS ? { contentTruncated: true } : {}),
        variant: block.variant,
        ...(validationVisual ? { validationVisual } : {}),
      });
    }
  }
  return projected;
}

export function workspaceBasename(path: string): string {
  const cleaned = path.replace(/[/\\]+$/, "");
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

export function buildRemoteSnapshot(
  state: RemoteProjectableState,
  seq: number,
): RemoteSnapshotPayload {
  const workspacePath = String(state.currentWorkspace || "").trim();
  const listed = state.workspaces?.find(w => w.path === workspacePath && w.available);
  const available = workspacePath.length > 0 && (workspacePath !== GLOBAL_CHAT_KEY || !!listed);
  const workspace: RemoteWorkspaceInfo = {
    path: available ? workspacePath : "",
    name: available ? listed?.name || workspaceBasename(workspacePath) : "",
    ...(available && workspacePath === GLOBAL_CHAT_KEY ? { global: true } : {}),
    available,
  };
  const sessions: RemoteSessionSummary[] = available
    ? (state.sessionsByWorkspace[workspacePath] || [])
        .map((s) => ({
          id: s.id,
          ...(s.collaboration && { collaboration: s.collaboration }),
          title: s.title || `Session ${s.id}`,
          ...(s.forkedFrom ? { forkedFromId: s.forkedFrom.sourceSessionId } : {}),
          updatedAtMs: s.updatedAtMs || 0,
          active: s.id === state.currentSessionId,
        }))
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    : [];
  const reasoningVisible = state.reasoningDisplay !== "hidden";
  const { blocks, more } = projectHistoryPage(state.taskFlow, reasoningVisible, undefined,
    workspace.available && !workspace.global ? state.resolveTurnTasks : undefined, state.language);
  const planArtifacts: RemotePlanArtifactSummary[] = (state.planArtifacts || [])
    .slice(-6)
    .map((art, index) => {
      const preview = truncateText(art.content || "", art.documentId ? 64_000 : 4000);
      return {
        id: art.documentId || art.path || `plan-${index}`,
        title: art.title || art.path,
        path: art.path,
        revision: art.revision,
        contentPreview: preview.value,
        truncated: preview.truncated,
      };
    });

  let pendingWarning: string | null = null;
  if (!available) {
    pendingWarning =
      state.language === "en"
        ? "No workspace is open on the desktop app. Open a project folder on your computer to send tasks."
        : "电脑端尚未打开工作区，请在桌面端打开项目目录后再发送任务。";
  } else if (state.hasPersistingEntry) {
    pendingWarning =
      state.language === "en"
        ? "A task submission is still being persisted on desktop."
        : "电脑端正在保存上一条提交。";
  }

  return {
    type: "snapshot",
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    seq,
    workspace,
    workspaces: state.workspaces || [],
    capabilities: state.capabilities,
    appearance: state.appearance,
    usage: state.usage ?? null,
    engineManual: state.engineManual ?? null,
    capsule: state.sessionTarget ? state.capsule ?? null : null,
    models: state.models || [],
    reasoningControls: state.reasoningControls ?? null,
    sessionTarget: state.sessionTarget ?? null,
    stopTarget: state.stopTarget ?? null,
    sessions,
    activeSessionId: available ? state.currentSessionId : null,
    activeSessionKey: available ? state.currentSessionKey : null,
    agentStatus: state.agentStatus,
    isGenerating: state.isGenerating,
    canGuide: state.canGuide,
    guidanceTarget: state.guidanceTarget,
    blocks,
    hasOlderBlocks: more || state.transcriptPartial === true,
    activeActionRequest: projectActionRequest(
      state.activeActionRequest,
      state.planMarkdown,
      state.language,
      state,
    ),
    autoReview: state.autoReview ?? null,
    composerPreferences: state.composerPreferences ?? null,
    pendingRunDecision: state.pendingRunDecision ?? null,
    planArtifacts,
    subagents: state.subagents ?? null,
    reasoningVisible,
    pendingWarning,
    language: state.language,
  };
}

export function diffSnapshots(
  prev: RemoteSnapshotPayload,
  next: RemoteSnapshotPayload,
): RemoteDeltaPayload | null {
  const prevById = new Map<number, string>();
  for (const b of prev.blocks) prevById.set(b.id, JSON.stringify(b));
  const nextIds = new Set<number>();
  const upsertBlocks: RemoteTaskBlock[] = [];
  for (const b of next.blocks) {
    nextIds.add(b.id);
    if (prevById.get(b.id) !== JSON.stringify(b)) {
      upsertBlocks.push(b);
    }
  }
  const removedBlockIds: number[] = [];
  for (const b of prev.blocks) {
    if (!nextIds.has(b.id)) removedBlockIds.push(b.id);
  }

  const delta: RemoteDeltaPayload = {
    type: "delta",
    seq: next.seq,
    baseSeq: prev.seq,
  };
  let changed = false;
  // Restored blocks, tool results and backfilled replies can have non-monotonic
  // ids. Preserve the order of the canonical transcript, even for a pure move.
  if (prev.blocks.length !== next.blocks.length || next.blocks.some((b, index) => prev.blocks[index]?.id !== b.id)) {
    delta.blockOrder = next.blocks.map(b => b.id);
    changed = true;
  }
  if (next.hasOlderBlocks !== prev.hasOlderBlocks) {
    delta.hasOlderBlocks = next.hasOlderBlocks;
    changed = true;
  }

  if (upsertBlocks.length > 0) {
    delta.upsertBlocks = upsertBlocks;
    changed = true;
  }
  if (removedBlockIds.length > 0) {
    delta.removedBlockIds = removedBlockIds;
    changed = true;
  }
  if (JSON.stringify(prev.workspace) !== JSON.stringify(next.workspace)) {
    delta.workspace = next.workspace;
    changed = true;
  }
  if (JSON.stringify(prev.workspaces) !== JSON.stringify(next.workspaces)) {
    delta.workspaces = next.workspaces;
    changed = true;
  }
  if (JSON.stringify(prev.capabilities) !== JSON.stringify(next.capabilities)) {
    delta.capabilities = next.capabilities ?? [];
    changed = true;
  }
  if (next.appearance && JSON.stringify(prev.appearance) !== JSON.stringify(next.appearance)) {
    delta.appearance = next.appearance;
    changed = true;
  }
  if (JSON.stringify(prev.usage) !== JSON.stringify(next.usage)) {
    delta.usage = next.usage ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.engineManual) !== JSON.stringify(next.engineManual)) {
    delta.engineManual = next.engineManual ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.capsule) !== JSON.stringify(next.capsule)) {
    delta.capsule = next.capsule ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.models) !== JSON.stringify(next.models)) {
    delta.models = next.models;
    changed = true;
  }
  if (JSON.stringify(prev.reasoningControls) !== JSON.stringify(next.reasoningControls)) {
    delta.reasoningControls = next.reasoningControls ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.sessionTarget) !== JSON.stringify(next.sessionTarget)) {
    delta.sessionTarget = next.sessionTarget;
    changed = true;
  }
  if (JSON.stringify(prev.stopTarget) !== JSON.stringify(next.stopTarget)) {
    delta.stopTarget = next.stopTarget;
    changed = true;
  }
  if (JSON.stringify(prev.sessions) !== JSON.stringify(next.sessions)) {
    delta.sessions = next.sessions;
    changed = true;
  }
  if (prev.activeSessionId !== next.activeSessionId) {
    delta.activeSessionId = next.activeSessionId;
    changed = true;
  }
  if (prev.activeSessionKey !== next.activeSessionKey) {
    delta.activeSessionKey = next.activeSessionKey;
    changed = true;
  }
  if (prev.agentStatus !== next.agentStatus) {
    delta.agentStatus = next.agentStatus;
    changed = true;
  }
  if (prev.isGenerating !== next.isGenerating) {
    delta.isGenerating = next.isGenerating;
    changed = true;
  }
  if (prev.canGuide !== next.canGuide) {
    delta.canGuide = next.canGuide;
    changed = true;
  }
  if (JSON.stringify(prev.guidanceTarget) !== JSON.stringify(next.guidanceTarget)) {
    delta.guidanceTarget = next.guidanceTarget;
    changed = true;
  }
  if (JSON.stringify(prev.activeActionRequest) !== JSON.stringify(next.activeActionRequest)) {
    delta.activeActionRequest = next.activeActionRequest;
    changed = true;
  }
  if (JSON.stringify(prev.composerPreferences) !== JSON.stringify(next.composerPreferences)) {
    delta.composerPreferences = next.composerPreferences ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.autoReview) !== JSON.stringify(next.autoReview)) {
    delta.autoReview = next.autoReview ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.pendingRunDecision) !== JSON.stringify(next.pendingRunDecision)) {
    delta.pendingRunDecision = next.pendingRunDecision ?? null;
    changed = true;
  }
  if (JSON.stringify(prev.planArtifacts) !== JSON.stringify(next.planArtifacts)) {
    delta.planArtifacts = next.planArtifacts;
    changed = true;
  }
  if (JSON.stringify(prev.subagents) !== JSON.stringify(next.subagents)) {
    delta.subagents = next.subagents ?? null;
    changed = true;
  }
  if (prev.reasoningVisible !== next.reasoningVisible) {
    delta.reasoningVisible = next.reasoningVisible;
    changed = true;
  }
  if (prev.pendingWarning !== next.pendingWarning) {
    delta.pendingWarning = next.pendingWarning;
    changed = true;
  }
  if (prev.language !== next.language) {
    delta.language = next.language;
    changed = true;
  }

  return changed ? delta : null;
}
