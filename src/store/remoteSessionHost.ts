import {
  bindWorkspaceSession, buildNewSessionRecord, buildRestoredSessionRuntimePatch,
  createSessionRuntimeFromState, sanitizeTaskBlocksForPersist, selectCurrentTurnIngress,
  syncTaskIdCounterFromBlocks, useAppStore, type AppState, type Session,
} from "./useAppStore";
import { allowedRemoteWorkspaces, remoteCapabilities, isRemoteWorkspaceAllowed } from "./remoteAccess";
import { sessionModelOverride } from "./sessionActionPort";
import { resolveSessionWebSearchPreview } from "../lib/networkRead";
import {
  normalizeCloudProtocol,
  normalizeLocalReasoningEffort,
  normalizeLocalReasoningMode,
  normalizeOpenAiReasoningEffort,
  resolveEffectiveCloudApiFormat,
  type LocalReasoningEffort,
  type LocalReasoningMode,
  type OpenAiReasoningEffort,
} from "../lib/cloudProtocol";
import { resolveOpenAiCloudCapabilities } from "../lib/openAiChatReplay";
import { getCachedOmlxReasoningCapabilities } from "../lib/omlxReasoningCapabilities";
import { isWorkspaceClearSubmissionBarrierActive } from "./workspaceClearSubmissionBarrier";
import { resolveRuntimeV2PlanReviewFromAggregate } from "./runtimeV2/workPlanAdapter";
import { matchesRuntimeV2PlanReviewRequest } from "./runtimeV2/planApproval";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { projectRemoteSessionList, remoteMemberPreview } from "./remoteSessionCollaboration";
import { deleteReviewedGroup, reviewCollaborationDeletion, hasCollaborationGroup, type DeletionReview } from "./sessionCollaborationDeletion";
import { activeCollaboration } from "../lib/sessionCollaboration";
import { respondToMemberApproval } from "./sessionCollaborationApproval";
import { resolveMemberSelection } from "./sessionCollaborationView";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { isSameCanonicalRunIdentity } from "../lib/turnRuntimeContract";
import { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey, resolveSessionWorkspaceKey } from "../lib/sessionTypes";
import { deriveThemePalette, resolveEffectiveThemeMode } from "../lib/themePresets";
import { estimateAgentMessagesTokens } from "../lib/tokenEstimation";
import { getLiveTurnProviderUsage, selectUsageTurnId, summarizeTurnProviderUsage } from "../lib/providerTokenUsage";
import { buildForkedSessionSnapshot, normalizeManualSessionTitle } from "../lib/sessionFork";
import { createPlanLifecycleSessionEpoch } from "../lib/planLifecycle";
import { buildTypedPlanApprovalIdentity, resolveTypedPlanReviewAuthority } from "../lib/planApprovalIdentity";
import { isPlanDocumentAvailable, isPlanPreviewAvailable } from "../lib/planFileAvailability";
import { resolveSessionPlanDocument, resolvePlanDocumentFromAggregate } from "../lib/planDocumentRecords";
import { samePlanDocumentRef } from "../lib/planDocuments";
import { isPlanConversationTurn } from "../lib/workflowModels";
import { isPlanReviewCapsulePresentationEligible } from "../lib/turnPresentation";
import { getHarnessActionRunId } from "../lib/harnessCrashTelemetry";
import { scheduleRuntimeTask } from "../lib/runtimeScheduling";
import { createAttachedFileDescriptor } from "../lib/attachments";
import {
  deleteChatSessionTempFiles, deleteProjectSession, filterReturnedWorkspaceTranscript,
  getFileMetadata, knowledgeListBases, loadProjectSession, prepareProjectSessionSnapshotForSave, saveProjectSession,
  type KnowledgeReference,
} from "../lib/ipc";
import type { WorkspaceJsonObject } from "../lib/workspaceInstruction";
import { shouldRenderPermissionCapsule, type UserChoiceResolutionIdentity } from "../lib/actionRequest";
import { getPendingToolReviewArgumentDisclosure, summarizePendingReviewText } from "../lib/pendingToolReview";
import { getCapsuleLiveActivitySnapshot, type CapsuleModelStage } from "../lib/capsuleLiveActivity";
import { getSubagentLiveProgressSnapshot, subagentLiveProgressFor } from "../lib/subagentLiveProgress";
import { dispositionForRun, isSubagentActiveStatus } from "../lib/subagentPresentation";
import { projectSubagentRuns, type SubagentRunRecord } from "../lib/subagents";
import type {
  RemoteModelOption,
  RemoteReasoningControlModel,
  RemoteRunDecision,
  RemoteSessionTarget,
  RemoteSubagentLiveProgress,
  RemoteSubagentsState,
  RemoteUsage,
} from "../lib/remoteControl/protocol";
import { workspaceBasename, type RemoteProjectableState } from "../lib/remoteControl/projector";
import { sameRemoteSession, type RemoteBridgeHost } from "../lib/remoteControl/bridge";
import { readRemoteEngineManual } from "../lib/remoteControl/engineManual";
import { createRemoteTurnTaskResolver } from "../lib/remoteControl/turnTasks";
import { projectRemoteCapsule } from "../lib/remoteControl/capsule";

export interface RemoteSessionSelection {
  workspaceKey: string;
  sessionId: number;
}

export interface RemoteSessionCallbacks {
  creationOperationId?: string;
  isCurrent?: () => boolean;
  refreshSessions?: (workspaceKey: string) => Promise<unknown>;
  isRestoring?: (sessionKey: string) => boolean;
}

function canAccess(workspace: string) {
  return isRemoteWorkspaceAllowed(workspace) && !isWorkspaceClearSubmissionBarrierActive(workspace);
}

function findRecord(state: AppState, selection: RemoteSessionSelection) {
  return state.sessionsByWorkspace[selection.workspaceKey]?.find(item => item.id === selection.sessionId && !item.collaborationMember);
}

function resolveSelection(selection?: RemoteSessionSelection | null) {
  const s = useAppStore.getState();
  return selection ?? { workspaceKey: resolveSessionWorkspaceKey(s.currentWorkspace), sessionId: s.currentSessionId ?? 0 };
}

/** Read-only projection. Never substitute the foreground for a missing owner. */
export function readRemoteSessionState(selection?: RemoteSessionSelection | null): AppState | null {
  const state = useAppStore.getState();
  const selected = resolveSelection(selection);
  const { workspaceKey, sessionId } = selected;
  const key = resolveSessionRuntimeKey(workspaceKey, sessionId);
  if (!key || !canAccess(workspaceKey)) return null;
  const record = findRecord(state, selected);
  if (!record?.planLifecycleEpoch) return null;
  const active = resolveSessionWorkspaceKey(state.currentWorkspace) === workspaceKey && state.currentSessionId === sessionId;
  const workspace = workspaceKey === GLOBAL_CHAT_KEY ? "" : workspaceKey;
  const runtime = active ? state : state.runtimeBySessionKey[key];
  if (!runtime || runtime.planLifecycle?.sessionKey !== key ||
      runtime.planLifecycle.sessionEpoch !== record.planLifecycleEpoch) return null;
  return active ? state : {
    ...state, ...runtime, currentWorkspace: workspace, currentSessionId: sessionId,
    config: { ...state.config, workspace },
  };
}

// A desktop Session can have only its latest page in memory. Reuse the
// existing transcript merge so a phone can read history without paging the
// desktop, overwriting newer blocks, or reviving returned queue entries.
async function completeRemoteSnapshot(state: AppState) {
  const workspaceKey = resolveSessionWorkspaceKey(state.currentWorkspace);
  const sessionId = state.currentSessionId;
  const { sessionKey, sessionEpoch } = state.planLifecycle;
  if (!sessionId || sessionKey !== resolveSessionRuntimeKey(workspaceKey, sessionId) ||
      !canAccess(workspaceKey)) throw new Error("会话已变更");
  const selection = { workspaceKey, sessionId };
  const record = findRecord(state, selection);
  if (!record || record.planLifecycleEpoch !== sessionEpoch) throw new Error("会话已变更");
  if (!state.transcriptPartial || record.storageStatus !== "ok") return state;
  const persisted = await loadProjectSession(workspaceKey, sessionId) as Session;
  const owner = persisted?.runtimeSnapshot?.planLifecycle;
  if (Number(persisted?.id) !== sessionId || persisted.storageStatus === "missing" ||
      (persisted.planLifecycleEpoch ?? owner?.sessionEpoch) !== sessionEpoch ||
      (owner && (owner.sessionEpoch !== sessionEpoch || owner.sessionKey !== sessionKey)) ||
      readRemoteSessionState(selection)?.planLifecycle.sessionEpoch !== sessionEpoch) {
    throw new Error("会话已变更");
  }
  return prepareProjectSessionSnapshotForSave({
    ...record, messages: state.taskFlow, transcriptPartial: true,
    runtimeSnapshot: { ...state.runtimeBySessionKey[sessionKey], conversationTurns: state.conversationTurns,
      runtimeEvents: state.runtimeEvents,
      runtimeV2Checkpoints: state.runtimeV2Checkpoints,
      workspaceInstructionLedger: state.workspaceInstructionLedger },
  }, persisted, workspaceKey).runtimeSnapshot as NonNullable<Session["runtimeSnapshot"]>;
}

export async function readRemoteTranscript(state: AppState): Promise<AppState["taskFlow"]> {
  if (!state.transcriptPartial) return state.taskFlow;
  return (await completeRemoteSnapshot(state)).taskFlow ?? [];
}

// A paged-out turn may have its task receipts only in the persisted checkpoint.
// Keep the merge local to this read and preserve the active session's identity.
export async function readRemoteHistoryState(state: AppState): Promise<AppState> {
  if (!state.transcriptPartial) return state;
  const full = await completeRemoteSnapshot(state);
  return {
    ...state,
    taskFlow: full.taskFlow ?? [],
    runtimeEvents: full.runtimeEvents ?? state.runtimeEvents,
    conversationTurns: full.conversationTurns ?? state.conversationTurns,
    runtimeV2Checkpoints: full.runtimeV2Checkpoints ?? state.runtimeV2Checkpoints,
  };
}

// Resolve "system" on the host, just like useActiveThemePalette. Send only
// the normalized colors used by the web UI, never the desktop preferences.
export const REMOTE_LIGHT_MODE_QUERY = "(prefers-color-scheme: light)";
function projectAppearance(config: AppState["config"]) {
  const light = typeof window !== "undefined" && window.matchMedia?.(REMOTE_LIGHT_MODE_QUERY).matches;
  const effectiveMode = resolveEffectiveThemeMode(config.themeMode, light);
  const { surfaces, accentTokens } = deriveThemePalette({
    effectiveMode, lightTheme: config.lightTheme, darkTheme: config.darkTheme,
    blackTheme: config.blackTheme, legacyThemeKey: config.theme,
  });
  return { effectiveMode, surfaces, accentTokens };
}

// Reuse estimates across peers while the same immutable transcript is live.
// Only totals leave the host. Each client adds its own draft and pending images.
const historyCosts = new WeakMap<AppState["agentMessages"], number>();
function projectUsage(state: AppState, session: RemoteSessionTarget): RemoteUsage {
  let historyTokens = historyCosts.get(state.agentMessages);
  if (historyTokens === undefined) {
    historyTokens = estimateAgentMessagesTokens(state.agentMessages);
    historyCosts.set(state.agentMessages, historyTokens);
  }
  const turnId = selectUsageTurnId(state);
  const owner = turnId ? { sessionKey: session.sessionKey, turnId } : null;
  const usage = owner && summarizeTurnProviderUsage(owner, getLiveTurnProviderUsage(owner),
    state.runtimeV2Checkpoints[owner.turnId]);
  return {
    profile: state.config.activeProfile, historyTokens, contextLimit: state.config.local.contextLimit,
    api: usage && {
      reported: usage.reported, unreported: usage.unreported, pending: usage.pending,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
      cachedInputTokens: usage.cachedInputTokens, cacheReports: usage.cacheReports, restored: usage.restored,
    },
  };
}

export function modelOptions(config: AppState["config"]): RemoteModelOption[] {
  const local = config.local.model.trim();
  return [
    ...(local ? [{ id: "local", label: local, active: config.activeProfile === "local" }] : []),
    ...config.cloudServers.filter(server => !!server.model.trim()).map(server => ({
      id: "cloud:" + server.id, label: [server.name, server.model].filter(Boolean).join(" · "),
      active: config.activeProfile === "cloud" && config.activeCloudServerId === server.id,
    })),
  ];
}

export function projectReasoningControls(config: AppState["config"]): RemoteReasoningControlModel[] {
  const localModel = config.local.model.trim();
  const isOmlxLocal = config.local.provider === "OMLX";
  const cap = isOmlxLocal
    ? getCachedOmlxReasoningCapabilities(config.local.endpoint, config.local.apiKey)[localModel]
    : undefined;
  const advertisedLevels = cap
    ? (cap.reasoningLevels.length > 0 ? cap.reasoningLevels : cap.reasoningEfforts)
    : [];
  const controls: RemoteReasoningControlModel[] = [
    {
      modelId: "local",
      active: config.activeProfile === "local",
      kind: "local",
      model: localModel,
      provider: config.local.provider,
      reasoningMode: normalizeLocalReasoningMode(config.local.reasoningMode),
      reasoningEffort: normalizeLocalReasoningEffort(config.local.reasoningEffort),
      advertisedLevels: [...advertisedLevels],
    },
  ];

  const cloudCandidates: Array<{ server: AppState["config"]["cloud"]; modelId: string; active: boolean }> =
    config.cloudServers.map(server => ({
      server,
      modelId: "cloud:" + server.id,
      active: config.activeProfile === "cloud" && config.activeCloudServerId === server.id,
    }));
  if (
    config.activeProfile === "cloud" &&
    !config.cloudServers.some(server => server.id === config.activeCloudServerId)
  ) {
    cloudCandidates.push({
      server: config.cloud,
      modelId: "cloud",
      active: true,
    });
  }

  for (const { server, modelId, active } of cloudCandidates) {
    const authMode = config.cloudExperimentalLoginEnabled === true && server.auth?.mode
      ? server.auth.mode
      : "api_key";
    const protocol = normalizeCloudProtocol(server.protocol);
    const apiFormat = resolveEffectiveCloudApiFormat({
      protocol: server.protocol,
      apiFormat: server.apiFormat,
      authMode,
    });
    const model = String(server.model || "").trim();
    if (protocol === "openai" && apiFormat === "responses") {
      controls.push({
        modelId,
        active,
        kind: "openai_responses",
        model,
        reasoningEffort: normalizeOpenAiReasoningEffort(server.reasoningEffort),
      });
      continue;
    }
    const capabilities = resolveOpenAiCloudCapabilities({
      baseUrl: server.endpoint || "",
      apiProtocol: protocol,
      apiFormat,
      authMode,
      tokenRef: server.auth?.tokenRef,
      apiKey: server.apiKey || "",
      customHeaders: server.customHeaders || "",
      provider: server.provider || "",
      model,
    });
    if (capabilities.reasoningControl === "kimi_reasoning_effort") {
      const raw = normalizeOpenAiReasoningEffort(server.reasoningEffort);
      controls.push({
        modelId,
        active,
        kind: "kimi_reasoning_effort",
        model,
        reasoningEffort: raw === "none" ? "low" : raw,
      });
    }
  }
  return controls;
}

// A saved V2 document remains readable after review. Never use this preview
// to populate an approval request, even when the paths happen to match.
function planPreviews(state: AppState, target: RemoteSessionTarget): RemoteProjectableState["planArtifacts"] {
  if (state.activeActionRequest?.kind === "plan_review" && state.activeActionRequest.status === "pending") return [];
  const turn = resolveSessionPlanDocument(state.conversationTurns, {
    ...target, isDocumentAvailable: ref => isPlanDocumentAvailable(state.planFileAvailability, ref) &&
      isPlanPreviewAvailable(state.planFileAvailability, target.sessionKey, target.sessionEpoch, ref.owner.turnId),
  });
  const ref = turn?.planDocument;
  if (!turn || !ref) {
    if (!state.planArtifacts?.length) return [];
    // A legacy copy at the same path must not revive a removed or stale revision.
    const versionedPaths = new Set(state.conversationTurns.map(item => item.planDocument?.path).filter(Boolean));
    return state.planArtifacts.filter(artifact => !versionedPaths.has(artifact.path));
  }
  const aggregate = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints[turn.id], {
    ...target, turnId: turn.id, clientSubmissionId: turn.clientSubmissionId,
  })?.aggregate;
  const saved = resolvePlanDocumentFromAggregate(aggregate);
  if (!saved || !samePlanDocumentRef(saved.documentRef, ref)) return [];
  return [{
    documentId: ref.documentId, path: ref.path, title: ref.title, revision: ref.revision,
    content: saved.markdown, updatedAt: turn.createdAt,
  }];
}

function reviewedMarkdown(state: AppState, target: RemoteSessionTarget): string | null {
  const req = state.activeActionRequest;
  if (req?.kind !== "plan_review" || req.status !== "pending" ||
      (req.sessionEpoch && req.sessionEpoch !== target.sessionEpoch) ||
      !isPlanConversationTurn(state.conversationTurns.find(t => t.id === req.turnId)) ||
      !isPlanDocumentAvailable(state.planFileAvailability, req.documentRef) ||
      !isPlanPreviewAvailable(state.planFileAvailability, target.sessionKey, target.sessionEpoch, req.turnId)) return null;
  const raw = state.runtimeV2Checkpoints[req.turnId];
  const aggregate = raw ? normalizeRuntimeV2Checkpoint(raw, { ...target, turnId: req.turnId })?.aggregate : null;
  const v2 = resolveRuntimeV2PlanReviewFromAggregate(aggregate);
  // Never fall back to a legacy file when the originating v2 commit is stale.
  if (raw && (!v2?.pending || !matchesRuntimeV2PlanReviewRequest(req, v2.commit))) return null;
  const legacy = !raw && !req.documentRef ? buildTypedPlanApprovalIdentity(state.planArtifacts) : null;
  const marker = state.harnessRunMarker;
  if (!isPlanReviewCapsulePresentationEligible({
    actionKind: req.kind, requestStatus: req.status, requestSessionKey: req.sessionKey,
    requestTurnId: req.turnId, requestRunId: req.runId, requestPlanRevision: req.planRevision,
    requestArtifactHash: req.artifactHash, markerStatus: marker?.status, markerSessionKey: marker?.sessionKey,
    markerTurnId: marker?.turnId, markerRunId: getHarnessActionRunId(marker),
    expectedSessionKey: target.sessionKey, expectedTurnId: state.currentTurnId,
    currentPlanRevision: v2?.commit.authority.revision ?? legacy?.revision,
    currentArtifactHash: v2?.commit.authority.projectionHash ?? legacy?.artifactHash,
  })) return null;
  if (v2) return v2.commit.artifact.content;
  const authority = resolveTypedPlanReviewAuthority(state.planArtifacts);
  return authority.ok ? authority.artifact.content : null;
}

// Two identical prompts may have different resolvers. Preserve the identity
// across refreshes, but never let a previous answer resolve the next prompt.
const decisionBindings = new WeakMap<NonNullable<AppState["pendingRunDecision"]>, {
  requestId: string;
  resolver: AppState["pendingRunDecisionResolver"];
}>();

function projectRunDecision(state: AppState, session: RemoteSessionTarget): RemoteRunDecision | null {
  const decision = state.pendingRunDecision;
  if (!decision || state.activeActionRequest?.status === "pending" ||
      (decision.turnId && decision.turnId !== state.currentTurnId)) return null;
  const execution = decision.kind === "execution_consent";
  const marker = state.harnessRunMarker;
  if (execution && (!state.pendingRunDecisionResolver || !state.currentTurnId ||
      (marker && ((marker.status !== "running" && marker.status !== "paused") || marker.sessionKey !== session.sessionKey ||
        marker.turnId !== state.currentTurnId)))) return null;
  let binding = decisionBindings.get(decision);
  if (!binding || binding.resolver !== state.pendingRunDecisionResolver) {
    binding = { requestId: crypto.randomUUID(), resolver: state.pendingRunDecisionResolver };
    decisionBindings.set(decision, binding);
  }
  return {
    kind: "run_decision", decisionKind: decision.kind, status: "pending",
    identity: { ...session, requestId: binding.requestId, turnId: decision.turnId ?? (execution ? state.currentTurnId : null),
      runId: execution && marker ? getHarnessActionRunId(marker) ?? null : null },
    title: decision.title, reason: decision.reason, target: decision.target,
    options: execution ? [] : (decision.options || []).map(({ id, label }) => ({ id, label })),
  };
}

function projectToolArgument(state: AppState, session: RemoteSessionTarget) {
  const request = state.activeActionRequest;
  const call = state.pendingToolCall;
  const marker = state.harnessRunMarker;
  if (request?.kind !== "tool_permission" || !request.toolCallId || request.toolCallId !== call?.toolCallId ||
      request.toolName !== call.name || marker?.status !== "running" || marker.sessionKey !== session.sessionKey ||
      !shouldRenderPermissionCapsule({ request, sessionKey: session.sessionKey, turnId: marker.turnId,
        runId: getHarnessActionRunId(marker), taskId: state.pendingReviewTaskId, requestId: request.requestId })) return;
  const disclosure = getPendingToolReviewArgumentDisclosure(call);
  if (disclosure) return {
    ...disclosure,
    sameTarget: request.target === disclosure.detail || request.target === summarizePendingReviewText(disclosure.detail),
  };
}

function boundText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= max ? value : `${value.slice(0, max)}\n…`;
}

function projectRemoteSubagents(state: AppState, target: RemoteSessionTarget): RemoteSubagentsState {
  const all = projectSubagentRuns(state.runtimeEvents.filter(e => e.threadId === target.sessionKey))
    .filter(run => run.threadId === target.sessionKey);
  const endedIds = new Set(all.filter(run => !isSubagentActiveStatus(run.status)).slice(-30).map(run => run.id));
  const selected = all.filter(run => isSubagentActiveStatus(run.status) || endedIds.has(run.id));
  const progress = getSubagentLiveProgressSnapshot();
  const requests = getCapsuleLiveActivitySnapshot();
  const liveById: Record<string, RemoteSubagentLiveProgress> = {};
  const stageById: Record<string, CapsuleModelStage> = {};
  const runs: SubagentRunRecord[] = selected.map(run => {
    if (isSubagentActiveStatus(run.status)) {
      const live = subagentLiveProgressFor(progress, run);
      if (live) {
        const { run: _run, ...rest } = live;
        liveById[run.id] = rest;
      }
      const request = requests.find(item => item.kind === "model" && item.run.runId === run.runId &&
        item.run.sessionKey === run.threadId && item.run.parentRunId === run.parentRunId && item.run.turnId === run.parentTurnId &&
        (!live || (item.run.sessionEpoch === live.run.sessionEpoch && item.run.attemptId === live.run.attemptId)));
      if (request?.kind === "model") stageById[run.id] = request.stage;
    }
    const { closureAudit: _closureAudit, ...clean } = run;
    return {
      ...clean,
      ...(clean.summary !== undefined ? { summary: boundText(clean.summary, 32_000) } : {}),
      ...(clean.error !== undefined ? { error: boundText(clean.error, 4_000) } : {}),
      findings: clean.findings.map(item => ({
        ...item,
        statement: boundText(item.statement, 8_000) ?? "",
      })),
      activities: clean.activities.slice(-60),
    };
  });
  const turnId = state.currentTurnId;
  const raw = turnId ? state.runtimeV2Checkpoints[turnId] : undefined;
  const aggregate = turnId && raw
    ? normalizeRuntimeV2Checkpoint(raw, { ...target, turnId })?.aggregate
    : undefined;
  const disposition = aggregate ? dispositionForRun(aggregate) : undefined;
  return {
    runs,
    liveById,
    stageById,
    ...(disposition ? { disposition } : {}),
  };
}

export function readProjectableState(selection?: RemoteSessionSelection | null): RemoteProjectableState {
  const store = useAppStore.getState();
  const selected = resolveSelection(selection);
  const { workspaceKey, sessionId } = selected;
  const currentWorkspace = canAccess(workspaceKey) ? workspaceKey : "";
  const s = readRemoteSessionState(selected);
  const sessionTarget = s ? {
    workspaceKey, sessionKey: resolveSessionRuntimeKey(workspaceKey, sessionId)!,
    sessionEpoch: s.planLifecycle.sessionEpoch,
  } : null;
  const ingress = s && selectCurrentTurnIngress(s);
  const guidanceTarget = ingress?.runtimeV2Guidance && !ingress.guidancePending ? ingress.guidanceTarget : null;
  const turnId = s?.currentTurnId;
  const raw = turnId && s?.runtimeV2Checkpoints[turnId];
  const checkpoint = turnId && sessionTarget && raw && ingress?.runtimeV2Guidance
    ? normalizeRuntimeV2Checkpoint(raw, { ...sessionTarget, turnId }) : null;
  const run = raw ? checkpoint?.aggregate.run : ingress?.activeTurn?.run;
  const marker = s?.harnessRunMarker;
  const markerMatches = !marker || (marker.sessionKey === sessionTarget?.sessionKey &&
    marker.turnId === turnId && getHarnessActionRunId(marker) === run?.identity.runId);
  const stopTarget = run && (run.status === "running" || run.status === "paused") &&
    markerMatches && !checkpoint?.aggregate.terminalOutcome && run.identity.turnId === turnId ? run.identity : null;
  const capabilities = remoteCapabilities(currentWorkspace);
  const language = store.config.language === "en" ? "en" : "zh";
  const planMarkdown = sessionTarget && s ? reviewedMarkdown(s, sessionTarget) : null;
  const activeActionRequest = s?.activeActionRequest?.sessionKey === sessionTarget?.sessionKey ? s?.activeActionRequest ?? null : null;
  const capsuleRequest = activeActionRequest?.kind === "plan_review" && !planMarkdown ? null : activeActionRequest;
  return {
    currentWorkspace,
    capabilities,
    appearance: projectAppearance(store.config),
    usage: s && sessionTarget ? projectUsage(s, sessionTarget) : null,
    engineManual: sessionTarget && capabilities.includes("library") ? readRemoteEngineManual(currentWorkspace) : null,
    workspaces: allowedRemoteWorkspaces().map(path => {
      const workspace = store.workspaces.find(w => w.path === path);
      const available = !isWorkspaceClearSubmissionBarrierActive(path);
      const global = path === GLOBAL_CHAT_KEY;
      // Send only visible navigation metadata. Open a session to load its transcript.
      const recentSessions = available && path !== currentWorkspace
        ? (store.sessionsByWorkspace[path] || []).filter(r => !r.collaborationMember && r.storageStatus !== "missing")
          .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0)).slice(0, 5)
          .map(r => ({ id: r.id, title: (r.title || `Session ${r.id}`).slice(0, 256) }))
        : undefined;
      return {
        path, name: global ? (store.config.language === "en" ? "Global chat" : "全局聊天") : workspace?.name || workspaceBasename(path),
        ...(global ? { global: true } : {}),
        available, pinned: workspace?.pinned === true, recentSessions,
      };
    }).sort((a,b) => Number(b.pinned) - Number(a.pinned)),
    models: modelOptions(store.config),
    reasoningControls: s ? projectReasoningControls(store.config) : null,
    sessionTarget, stopTarget,
    composerPreferences: s ? {
      webSearchEnabled: s.webSearchEnabled,
      preferSubagents: currentWorkspace !== GLOBAL_CHAT_KEY && s.preferSubagents,
    } : null,
    autoReview: s ? {
      enabled: s.autoApproveTools,
      locked: s.autoApproveTools && ingress?.mode !== "submit",
      fullAccess: s.fullAccess === true,
      fullAccessLocked: ingress?.mode !== "submit",
    } : null,
    pendingRunDecision: s && sessionTarget ? projectRunDecision(s, sessionTarget) : null,
    argumentDisclosure: s && sessionTarget ? projectToolArgument(s, sessionTarget) : undefined,
    planMarkdown,
    capsule: s && sessionTarget ? projectRemoteCapsule(
      capsuleRequest === s.activeActionRequest ? s : { ...s, activeActionRequest: capsuleRequest }, language,
    ) : null,
    sessionsByWorkspace: currentWorkspace
      ? { [currentWorkspace]: currentWorkspace === GLOBAL_CHAT_KEY
          ? (store.sessionsByWorkspace[currentWorkspace] ?? []).filter(r => !r.collaborationMember && r.storageStatus !== "missing")
          : projectRemoteSessionList(store, currentWorkspace, s) }
      : {},
    currentSessionId: s?.currentSessionId ?? null,
    currentSessionKey: sessionTarget?.sessionKey ?? null,
    agentStatus: s?.agentStatus ?? "idle",
    isGenerating: s?.isGenerating === true,
    canGuide: !!guidanceTarget,
    guidanceTarget,
    taskFlow: s?.taskFlow ?? [],
    resolveTurnTasks: s && currentWorkspace !== GLOBAL_CHAT_KEY ? createRemoteTurnTaskResolver(s, language) : undefined,
    transcriptPartial: s?.transcriptPartial === true,
    activeActionRequest,
    planArtifacts: s && sessionTarget ? planPreviews(s, sessionTarget) : [],
    subagents: s && sessionTarget && currentWorkspace !== GLOBAL_CHAT_KEY ? projectRemoteSubagents(s, sessionTarget) : null,
    reasoningDisplay: store.config.reasoningDisplay,
    language,
    hasPersistingEntry: s?.workspaceTurnQueue?.entries.some(e => e.status === "persisting") === true,
  };
}

function restoreRuntime(record: Session, workspaceKey: string) {
  const sessionKey = resolveSessionRuntimeKey(workspaceKey, record.id)!;
  const epoch = record.planLifecycleEpoch!;
  const snapshot = record.runtimeSnapshot;
  const filtered = filterReturnedWorkspaceTranscript({
    taskFlow: snapshot?.taskFlow?.length ? snapshot.taskFlow : record.messages || [],
    conversationTurns: snapshot?.conversationTurns || [], ledger: snapshot?.workspaceInstructionLedger,
    sessionKey, sessionEpoch: epoch,
  });
  const restored = buildRestoredSessionRuntimePatch({
    snapshot: snapshot ?? {}, workspacePath: workspaceKey,
    fallbackState: { config: useAppStore.getState().config },
    expectedSessionKey: sessionKey, expectedSessionEpoch: epoch, ...filtered,
    resetPanels: true,
  });
  const runtime = createSessionRuntimeFromState({
    ...restored, currentWorkspace: workspaceKey === GLOBAL_CHAT_KEY ? "" : workspaceKey, currentSessionId: record.id,
    config: useAppStore.getState().config,
  });
  if (runtime.planLifecycle.sessionKey !== sessionKey || runtime.planLifecycle.sessionEpoch !== epoch) {
    throw new Error("Session restore owner mismatch");
  }
  syncTaskIdCounterFromBlocks(runtime.taskFlow);
  return runtime;
}

export async function ensureSessionLoaded(selection: RemoteSessionSelection, isCurrent = () => true) {
  const { workspaceKey, sessionId } = selection;
  const key = resolveSessionRuntimeKey(workspaceKey, sessionId);
  if (!key || !canAccess(workspaceKey)) return false;
  const initial = useAppStore.getState();
  const record = findRecord(initial, selection);
  if (!record || record.storageStatus === "missing") return false;
  if (readRemoteSessionState(selection)) return true;
  if (initial.getCurrentSessionKey() === key || initial.runtimeBySessionKey[key]) return false;
  const needsLoad = record.storageStatus === "ok" && !record.recordingDisabled;
  const persisted = needsLoad ? await loadProjectSession(workspaceKey, sessionId) as Session : null;
  if (!isCurrent() || !canAccess(workspaceKey)) return false;
  if (readRemoteSessionState(selection)) return true;
  const latest = useAppStore.getState();
  const current = findRecord(latest, selection);
  if (!current || current.planLifecycleEpoch !== record.planLifecycleEpoch ||
      latest.getCurrentSessionKey() === key || latest.runtimeBySessionKey[key]) return false;
  if (needsLoad && !persisted) return false;
  if (persisted && (persisted.collaborationMember || Number(persisted.id) !== sessionId || persisted.storageStatus === "missing" ||
      (persisted.planLifecycleEpoch && record.planLifecycleEpoch &&
       persisted.planLifecycleEpoch !== record.planLifecycleEpoch))) return false;
  const hydrated: Session = {
    ...current, ...persisted, id: sessionId, active: current.active,
    planLifecycleEpoch: current.planLifecycleEpoch || persisted?.planLifecycleEpoch ||
      persisted?.runtimeSnapshot?.planLifecycle?.sessionEpoch || createPlanLifecycleSessionEpoch(),
  };
  const runtime = restoreRuntime(hydrated, workspaceKey);
  useAppStore.setState({
    runtimeBySessionKey: { ...latest.runtimeBySessionKey, [key]: runtime },
    sessionsByWorkspace: { ...latest.sessionsByWorkspace, [workspaceKey]: latest.sessionsByWorkspace[workspaceKey]
      .map(s => s.id === sessionId ? hydrated : s) },
  });
  return true;
}

export function insertSession(workspaceKey: string, record: Session) {
  const session = { ...record, active: false };
  const key = resolveSessionRuntimeKey(workspaceKey, session.id)!;
  const initial = useAppStore.getState();
  const existing = initial.sessionsByWorkspace[workspaceKey] || [];
  if (!canAccess(workspaceKey) || existing.some(r => r.id === session.id)) return false;
  const runtime = restoreRuntime(session, workspaceKey);
  useAppStore.setState({
    sessionsByWorkspace: { ...initial.sessionsByWorkspace, [workspaceKey]: [session, ...existing] },
    runtimeBySessionKey: { ...initial.runtimeBySessionKey, [key]: runtime },
  });
  return true;
}

function validPath(path: string) {
  return typeof path === "string" && path.trim() === path && !!path &&
    !/[\\:\x00-\x1f]/.test(path) && !path.split("/").some(part => ["", ".", ".."].includes(part));
}

export function remoteSessionActions(selection: RemoteSessionSelection | null): AppState | null {
  const state = readRemoteSessionState(selection);
  if (!state) return null;
  const key = state.planLifecycle.sessionKey;
  if (!state.runtimeBySessionKey[key] && useAppStore.getState().getCurrentSessionKey() === key) {
    state.saveCurrentRuntimeToSession();
  }
  return bindWorkspaceSession(key, state.planLifecycle.sessionEpoch);
}

// App's queue effect follows the visible desktop Session. An admitted phone
// turn also needs that wake-up if the previous Run finishes in the background.
// Browsing historical snapshots by itself never schedules a dispatch.
const watchedQueues = new Map<string, string>();
export function watchRemoteQueue({ sessionKey, sessionEpoch }: RemoteSessionTarget) {
  if (watchedQueues.get(sessionKey) === sessionEpoch) return;
  const ownsQueue = (s: AppState) => {
    const queue = s.runtimeBySessionKey[sessionKey]?.workspaceTurnQueue;
    return queue?.sessionKey === sessionKey && queue.sessionEpoch === sessionEpoch &&
      queue.entries.some(e => e.instruction.payload.dispatchHints?.remoteWeb === true);
  };
  if (!ownsQueue(useAppStore.getState())) return;
  watchedQueues.set(sessionKey, sessionEpoch);
  let scheduled = false;
  const unsubscribe = useAppStore.subscribe((s, previous) => {
    if (!ownsQueue(s)) {
      unsubscribe();
      if (watchedQueues.get(sessionKey) === sessionEpoch) watchedQueues.delete(sessionKey);
      return;
    }
    if (scheduled || s.getCurrentSessionKey() === sessionKey) return;
    const runtime = s.runtimeBySessionKey[sessionKey];
    const before = previous.runtimeBySessionKey[sessionKey];
    if (runtime.isGenerating || runtime.agentStatus === "running" ||
        (before?.isGenerating === runtime.isGenerating && before.agentStatus === runtime.agentStatus &&
         before.activeActionRequest === runtime.activeActionRequest &&
         before.runtimeEvents?.length === runtime.runtimeEvents?.length &&
         before.workspaceTurnQueue?.version === runtime.workspaceTurnQueue?.version)) return;
    scheduled = true;
    scheduleRuntimeTask(() => {
      scheduled = false;
      const current = useAppStore.getState();
      if (current.getCurrentSessionKey() === sessionKey || !ownsQueue(current)) return;
      const owner = bindWorkspaceSession(sessionKey, sessionEpoch);
      if (owner && !owner.isGenerating && owner.agentStatus !== "running") {
        owner.dispatchNextWorkspaceInstruction(sessionKey);
      }
    });
  });
}

async function sendGlobalChat(
  target: RemoteSessionTarget,
  input: Parameters<RemoteBridgeHost["acceptWorkspaceInstruction"]>[0],
) {
  const { sessionKey, sessionEpoch } = target;
  const state = bindWorkspaceSession(sessionKey, sessionEpoch, input.modelId);
  if (!state || !canAccess(GLOBAL_CHAT_KEY)) return { accepted: false, reason: "session_unavailable" };
  const hints = input.dispatchHints;
  const explicitIntent = hints?.explicitIntent === "plan" || hints?.explicitIntent === "discuss" ||
    hints?.explicitIntent === "execute" ? hints.explicitIntent : undefined;
  const dispatch = (s: AppState, queuedUserMessageId?: string) => {
    let preflight: Promise<{ kind: string }> | undefined;
    const accepted = s.sendMessage(input.text, input.images, {
      submissionOriginSessionKey: sessionKey, contextMentionsSnapshot: [], attachedFilesSnapshot: [],
      explicitIntent, queuedUserMessageId, remoteWebSubmission: true, webSearchEnabledOverride: input.webSearchEnabled === true,
      ...(queuedUserMessageId ? { runtimeIntentOverride: explicitIntent } : {}),
      ...(input.source === "custom_reply" ? {
        replyOptionRequestIdentity: hints?.replyOptionRequestIdentity as UserChoiceResolutionIdentity,
        replyOptionSourceTurnId: String(hints?.replyOptionSourceTurnId), selectedReplyOptionText: input.text,
        replyOptionIsCustom: hints?.replyOptionIsCustom === true,
      } : {}),
      onQueuedReplayPreflight: pending => { preflight = pending; },
    });
    return { accepted, preflight };
  };
  if (state.isGenerating || state.agentStatus === "running" || state.agentStatus === "pending_review") {
    // Global Chat has one pending slot. A second client cannot replace it.
    if (state.queuedUserMessage || !state.currentTurnId || input.source === "custom_reply") {
      return { accepted: false, reason: "session_busy" };
    }
    const queued = state.queueUserMessage(input.text, input.images, {
      afterTurnId: state.currentTurnId, contextMentions: [], attachedFiles: [], runtimeIntentOverride: explicitIntent,
      remoteWeb: { sessionEpoch, modelId: input.modelId, webSearchEnabled: input.webSearchEnabled === true },
    });
    if (!queued) return { accepted: false, reason: "queue_failed" };
    // The desktop Composer consumes the visible slot. If this chat remains
    // in the background, replay under the same owner and queue identity.
    const unsubscribe = useAppStore.subscribe(latest => {
      const runtime = latest.runtimeBySessionKey[sessionKey];
      if (runtime?.queuedUserMessage?.id !== queued.id || runtime.planLifecycle.sessionEpoch !== sessionEpoch) {
        unsubscribe();
        return;
      }
      if (latest.getCurrentSessionKey() === sessionKey || runtime.isGenerating ||
          !["idle", "error"].includes(runtime.agentStatus)) return;
      const outcome = runtime.conversationTurns.find(t => t.id === queued.afterTurnId)?.runtimeOutcome;
      if (runtime.currentTurnId !== queued.afterTurnId || outcome?.status !== "completed" ||
          !outcome.resultKind || outcome.resultKind === "canceled") return;
      unsubscribe();
      queueMicrotask(() => {
        const current = bindWorkspaceSession(sessionKey, sessionEpoch, input.modelId);
        if (!current || current.queuedUserMessage?.id !== queued.id || current.isGenerating ||
            useAppStore.getState().getCurrentSessionKey() === sessionKey) return;
        dispatch(current, queued.id);
      });
    });
    return { accepted: true, disposition: "queued" };
  }
  const { accepted, preflight } = dispatch(state);
  if (!accepted) return { accepted: false, reason: "submission_rejected" };
  if (preflight) {
    const result = await preflight;
    if (result.kind !== "resume" && result.kind !== "set_pending_decision") {
      return { accepted: false, reason: "submission_rejected" };
    }
  }
  return { accepted: true, disposition: "admitted" };
}

export function createRemoteSessionHost(
  getSelection: () => RemoteSessionSelection | null,
  setSelection: (value: RemoteSessionSelection) => void,
  callbacks: RemoteSessionCallbacks = {},
): RemoteBridgeHost {
  const getState = () => readProjectableState(getSelection());
  const actions = (expected?: RemoteSessionTarget) => {
    const target = getState().sessionTarget;
    if (!target || (expected && !sameRemoteSession(target, expected)) ||
        callbacks.isRestoring?.(target.sessionKey)) throw new Error("Session changed");
    const bound = remoteSessionActions(getSelection());
    if (!bound) throw new Error("Session unavailable");
    return bound;
  };
  const controls = (expected?: RemoteSessionTarget) => actions(expected);
  let reviewed: { id: string; review: DeletionReview; expires: number } | undefined;
  return {
    getState,
    acceptWorkspaceInstruction: async ({
      modelId, webSearchEnabled, preferSubagents, sessionCollaboration, knowledgeReferences: references = [], ...input
    }) => {
      const target = getState().sessionTarget;
      const reject = (reason: string) => ({ accepted: false, reason });
      if (!target) return reject("session_target_mismatch");
      if (input.source === "custom_reply" && !controls(target)) return reject("desktop_confirmation_required");
      const workspace = target.workspaceKey;
      if (modelId !== undefined && !sessionModelOverride(useAppStore.getState().config, modelId)) return reject("model_unavailable");
      const { contextMentions, attachedFiles, images = [] } = input;
      if (!Array.isArray(images) || images.some(v => typeof v !== "string" || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(v)) ||
          images.reduce((n, v) => n + v.length, 0) > 10 * 1024 * 1024) return reject("invalid_images");
      if (!Array.isArray(contextMentions) || !Array.isArray(attachedFiles)) return reject("invalid_files");
      if (!Array.isArray(references)) return reject("invalid_knowledge_references");
      const paths = [...contextMentions, ...attachedFiles];
      if (workspace === GLOBAL_CHAT_KEY) {
        if (sessionCollaboration) return reject("workspace_required");
        if (paths.length) return reject("files_not_allowed");
        if (references.length) return reject("knowledge_not_allowed");
        actions(target);
        return sendGlobalChat(target, { ...input, modelId, webSearchEnabled });
      }
      if (paths.length) {
        if (!paths.every(validPath)) return reject("files_not_allowed");
        await Promise.all(paths.map(path => getFileMetadata(path, workspace)));
      }
      const knowledgeReferences: KnowledgeReference[] = [];
      if (references.length) {
        const bases = await knowledgeListBases();
        for (const reference of references) {
          const base = bases.find(b => b.enabled && b.id === reference?.kbId);
          if (!base?.indexRevision || base.indexRevision !== reference.indexRevision) return reject("knowledge_stale");
          knowledgeReferences.push({
            kind: "base", kbId: base.id, label: base.name, indexRevision: base.indexRevision,
            activationMode: "explicit_message",
          });
        }
      }
      if (!canAccess(workspace)) return reject("session_target_mismatch");
      const files = attachedFiles.map(path => {
        const desc = createAttachedFileDescriptor(path);
        if (!desc) throw new Error("Unsupported attachment");
        return { ...desc, readable: true, workspace };
      });
      const result = await actions(target).acceptWorkspaceInstruction({
        ...input, attachedFiles: files, knowledgeReferences,
        dispatchHints: {
          ...input.dispatchHints, remoteWeb: true, ...(modelId ? { remoteModelId: modelId } : {}),
          ...(sessionCollaboration && { sessionCollaboration: true }),
          webSearchEnabled: webSearchEnabled === true,
          subagentPreference: !sessionCollaboration && preferSubagents === true ? "preferred" : "unspecified",
        } as WorkspaceJsonObject,
      });
      if (result.accepted && result.durability === "memory" && result.queuePosition === 0 &&
          result.disposition !== "duplicate") return reject("persistence_failed");
      if (result.accepted) {
        watchRemoteQueue(target);
        const current = useAppStore.getState().runtimeBySessionKey[target.sessionKey];
        const position = current?.workspaceTurnQueue?.entries.findIndex(e =>
          e.status === "queued" && e.receipt.receiptId === result.receipt.receiptId) ?? -1;
        if (result.disposition !== "duplicate" && position >= 0 && (position > 0 ||
            current.isGenerating || current.agentStatus === "running" || current.agentStatus === "pending_review")) {
          return { accepted: true, disposition: "queued" };
        }
      }
      return result;
    },
    dispatchNextWorkspaceInstruction: key => {
      const target = getState().sessionTarget;
      return !!target && target.workspaceKey !== GLOBAL_CHAT_KEY && key === target.sessionKey &&
        actions(target).dispatchNextWorkspaceInstruction(key);
    },
    guideWorkspaceRun: async input => controls()?.guideWorkspaceRun(input) ?? false,
    stopGeneration: () => actions().stopGeneration({ returnQueuedMessages: false }),
    setComposerPreference: (target, preference, enabled) => {
      const owner = controls(target);
      if (!owner) return;
      if (preference === "webSearchEnabled") {
        if (!enabled || resolveSessionWebSearchPreview(owner).valid) owner.setWebSearchEnabled(enabled);
      } else if (preference === "preferSubagents" && target.workspaceKey !== GLOBAL_CHAT_KEY) {
        owner.setPreferSubagents(enabled);
      }
    },
    setActiveModel: (target, modelId) => {
      actions(target);
      const override = sessionModelOverride(useAppStore.getState().config, modelId);
      if (!override) return false;
      useAppStore.getState().setConfig(prev => ({ ...prev, ...override }));
      return true;
    },
    setReasoningControl: (target, update) => {
      if (!controls(target)) return;
      if (update.modelId === "local") {
        useAppStore.getState().setConfig(prev => {
          const currentMode = normalizeLocalReasoningMode(prev.local.reasoningMode);
          const currentEffort = normalizeLocalReasoningEffort(prev.local.reasoningEffort);
          let nextMode: LocalReasoningMode;
          let nextEffort: LocalReasoningEffort;
          if (update.reasoningEffort !== undefined && update.reasoningMode === undefined) {
            nextEffort = normalizeLocalReasoningEffort(update.reasoningEffort);
            nextMode = nextEffort === "auto"
              ? (currentMode === "off" ? "auto" : currentMode)
              : "on";
          } else if (update.reasoningMode !== undefined && update.reasoningEffort === undefined) {
            nextMode = normalizeLocalReasoningMode(update.reasoningMode);
            nextEffort = nextMode === "auto" ? "auto" : currentEffort;
          } else {
            nextMode = normalizeLocalReasoningMode(update.reasoningMode);
            nextEffort = normalizeLocalReasoningEffort(update.reasoningEffort);
          }
          return {
            ...prev,
            local: {
              ...prev.local,
              reasoningMode: nextMode,
              reasoningEffort: nextEffort,
            },
          };
        });
        return;
      }
      if (update.modelId === "cloud" || update.modelId.startsWith("cloud:")) {
        const serverId = update.modelId === "cloud" ? "" : update.modelId.slice("cloud:".length);
        const nextEffort: OpenAiReasoningEffort = normalizeOpenAiReasoningEffort(update.reasoningEffort);
        useAppStore.getState().setConfig(prev => ({
          ...prev,
          cloud: serverId === "" || prev.activeCloudServerId === serverId
            ? { ...prev.cloud, reasoningEffort: nextEffort }
            : prev.cloud,
          cloudServers: Array.isArray(prev.cloudServers)
            ? prev.cloudServers.map(server =>
                server.id === serverId ? { ...server, reasoningEffort: nextEffort } : server,
              )
            : prev.cloudServers,
        }));
      }
    },
    setAutoReview: (target, enabled, fullAccess = false) => {
      const owner = actions(target);
      if (fullAccess) owner.setFullAccess(true);
      else owner.setAutoApproveTools(enabled);
    },
    resolveRunDecision: (identity, choice) => {
      const owner = controls(identity);
      if (!owner) return false;
      const decision = owner.pendingRunDecision;
      if (!decision || decisionBindings.get(decision)?.requestId !== identity.requestId) return false;
      const selected = choice === "cancel" ? choice : decision.kind === "execution_consent"
        ? (choice === "approve_once" || choice === "approve_thread" ? choice : null)
        : decision.options?.find(option => option.id === choice)?.id;
      if (!selected) return false;
      owner.resolvePendingRunDecision(selected);
      return getState().pendingRunDecision?.identity.requestId !== identity.requestId;
    },
    allowToolAction: (taskId, identity) => controls()?.allowToolAction(taskId, identity),
    approvePendingReviewForSession: identity => controls()?.approvePendingReviewForSession(identity),
    rejectToolAction: (taskId, identity) => controls()?.rejectToolAction(taskId, identity),
    approvePlan: async (choice, expected, collaborate) => controls()?.approvePlan(choice, expected, collaborate) ?? false,
    requestPlanRevision: async (request, text) => controls()?.requestPlanRevision(request, text) ?? false,
    rejectPlan: expected => controls()?.rejectPlan(expected) ?? false,
    resolveStructuredUserChoice: async (answer, id) => controls()?.resolveStructuredUserChoice(answer, id) ?? false,
    resolveExecutionChoice: async (choice, id) => controls()?.resolveExecutionChoice(choice, id) ?? false,
    switchSession: async (workspaceKey, sessionId) => {
      if (!canAccess(workspaceKey) || !Number.isSafeInteger(sessionId) || sessionId < 0) return false;
      const cached = useAppStore.getState().sessionsByWorkspace[workspaceKey];
      if (!cached?.length || (sessionId && !cached.some(s => s.id === sessionId))) {
        await callbacks.refreshSessions?.(workspaceKey);
      }
      if (!canAccess(workspaceKey)) return false;
      const records = useAppStore.getState().sessionsByWorkspace[workspaceKey] || [];
      const selected = { workspaceKey, sessionId: sessionId || records.find(s => !s.collaborationMember && s.storageStatus !== "missing")?.id || 0 };
      if (selected.sessionId && !await ensureSessionLoaded(selected)) return false;
      setSelection(selected);
      return true;
    },
    createSession: async workspaceKey => {
      if (!canAccess(workspaceKey)) return false;
      if (!useAppStore.getState().sessionsByWorkspace[workspaceKey]?.length) await callbacks.refreshSessions?.(workspaceKey);
      if (!canAccess(workspaceKey)) return false;
      const state = useAppStore.getState();
      const session = buildNewSessionRecord({ state, scopeKey: workspaceKey, affinity: "main_mode",
        language: state.config.language === "en" ? "en" : "zh" });
      if (!insertSession(workspaceKey, session)) return false;
      setSelection({ workspaceKey, sessionId: session.id });
      return true;
    },
    collaborate: async cmd => {
      const selection = resolveSelection(getSelection());
      const { workspaceKey, sessionId } = selection;
      const valid = () => canAccess(workspaceKey) && (callbacks.isCurrent?.() ?? true) &&
        sameRemoteSession(getState().sessionTarget, cmd.target);
      const state = readRemoteSessionState(selection);
      const stale = { ok: false, code: "session_target_mismatch" };
      if (!state || workspaceKey === GLOBAL_CHAT_KEY || !valid()) return stale;
      if (cmd.action === "enable") {
        const run = getState().stopTarget;
        if (!run || !cmd.run || !isSameCanonicalRunIdentity(run, cmd.run)) return stale;
        const ok = actions(cmd.target).enableSessionCollaboration(cmd.target.sessionKey, run.turnId);
        return ok ? { ok } : stale;
      }
      if (cmd.action === "recheck_stop") {
        const ok = await actions(cmd.target).recheckCollaborationStop(cmd.turnId);
        return ok ? { ok } : { ok: false, code: "session_busy" };
      }
      if (cmd.action === "resume") {
        const ok = await actions(cmd.target).continueSessionCollaboration(cmd.turnId);
        if (ok) watchRemoteQueue(cmd.target);
        return ok ? { ok } : stale;
      }
      if (cmd.action === "member_permission") {
        const batch = activeCollaboration(state, state.currentTurnId ?? undefined);
        const order = batch?.assignments.find(a => a.member?.sessionId === cmd.memberId);
        if (!batch || !order || typeof cmd.allow !== "boolean" ||
            !respondToMemberApproval(state, order, batch.id, cmd.requestId, cmd.allow)) return stale;
        return { ok: true };
      }
      if (cmd.action === "preview") {
        const selected = () => resolveMemberSelection(useAppStore.getState().sessionsByWorkspace[workspaceKey] ?? [], {
          workspace: workspaceKey, sessionId: cmd.memberId, epoch: cmd.memberEpoch,
        });
        const view = selected();
        if (!view || view.member.collaborationMember.batchId !== cmd.batchId) return stale;
        const preview = await remoteMemberPreview(state, workspaceKey, view.member, cmd.full === true);
        if (!preview || !valid() || selected()?.member.collaborationMember.batchId !== cmd.batchId) return stale;
        logCollaboration("preview", { origin: "mobile", link: view.member.collaborationMember, sessionId: cmd.memberId });
        return { ok: true, preview };
      }
      if (cmd.action === "review_delete") {
        reviewed = undefined;
        const review = await reviewCollaborationDeletion(workspaceKey, sessionId);
        if (!valid() || !review.current()) return stale;
        if (review.scope.running) return { ok: false, code: "session_busy" };
        const { members, drafts, batches, uncertain } = review.scope;
        reviewed = { id: cmd.commandId, review, expires: Date.now() + 120000 };
        return { ok: true, deletion: { reviewId: reviewed.id, members, drafts: drafts.slice(0, 20),
          draftCount: drafts.length, batches, uncertain } };
      }
      return stale;
    },
    manageSession: async cmd => {
      if (cmd.type === "pin_workspace") {
        if (cmd.workspaceKey === GLOBAL_CHAT_KEY || !canAccess(cmd.workspaceKey) ||
            typeof cmd.pinned !== "boolean") return "workspace_required";
        useAppStore.getState().setWorkspacePinned(cmd.workspaceKey, cmd.pinned);
        return null;
      }
      const selection = resolveSelection(getSelection());
      const { workspaceKey, sessionId } = selection;
      const { sessionKey } = cmd.target;
      const state = readRemoteSessionState(selection);
      const valid = () => (callbacks.isCurrent?.() ?? true) && sameRemoteSession(getState().sessionTarget, cmd.target);
      if (!state || !valid()) return "session_target_mismatch";
      const record = findRecord(state, selection)!;
      if (cmd.type === "rename_session") {
        const title = normalizeManualSessionTitle(cmd.title);
        if (!title) return "invalid_title";
        const patch: Partial<Session> = { title, titleSource: "manual" };
        if (state.config.sessionRecordingEnabled && !record.recordingDisabled && record.storageStatus === "ok") {
          const saved = await saveProjectSession(workspaceKey, { id: sessionId, ...patch,
            storageRevision: record.storageRevision, updatedAt: record.updatedAt, updatedAtMs: record.updatedAtMs },
            { isCurrent: valid });
          if (saved?.storageRevision != null) patch.storageRevision = saved.storageRevision;
        }
        if (!valid()) return "session_target_mismatch";
        state.updateSession(workspaceKey, sessionId, patch);
        return null;
      }
      if (cmd.type === "fork_session") {
        const sourceRuntime = await completeRemoteSnapshot(state);
        if (!valid()) return "session_target_mismatch";
        const fork = buildForkedSessionSnapshot({
          scopeKey: workspaceKey, sourceSession: record, sourceTitle: record.title,
          sourceRuntime, existingSessions: state.sessionsByWorkspace[workspaceKey],
          language: state.config.language, sessionRecordingEnabled: state.config.sessionRecordingEnabled,
          targetTurnId: cmd.turnId, sanitizeTaskBlocks: sanitizeTaskBlocksForPersist,
        });
        if (!fork.ok) return fork.reason;
        const forked: Session = { ...fork.session, active: false,
          ...(callbacks.creationOperationId && { creationOperationId: callbacks.creationOperationId }),
          runtimeSnapshot: fork.session.runtimeSnapshot as Session["runtimeSnapshot"] };
        if (state.config.sessionRecordingEnabled && !forked.recordingDisabled) {
          const saved = await saveProjectSession(workspaceKey, forked, {
            isCurrent: () => valid() && !findRecord(useAppStore.getState(), { workspaceKey, sessionId: forked.id }),
            exactStorageRevision: true,
          });
          if (!valid() || !saved?.storageRevision) return "session_target_mismatch";
          forked.storageRevision = saved.storageRevision;
          forked.storageStatus = "ok";
        }
        if (!insertSession(workspaceKey, forked)) return "session_unavailable";
        setSelection({ workspaceKey, sessionId: forked.id });
        return null;
      }
      if (cmd.confirmed !== true) return "confirmation_required";
      if (useAppStore.getState().getCurrentSessionKey() === sessionKey) return "desktop_active";
      if (state.isGenerating || state.activeActionRequest || state.workspaceTurnQueue?.entries.length ||
          state.queuedUserMessage || state.pendingRunDecision || state.agentStatus === "pending_review" ||
          state.agentStatus === "running" || state.abortController) return "session_busy";
      const unchangedAndIdle = () => {
        const current = useAppStore.getState();
        if (!valid() || current.getCurrentSessionKey() === sessionKey || !canAccess(workspaceKey)) return false;
        const latest = readRemoteSessionState(selection);
        const target = findRecord(current, selection);
        return !!latest && !!target && target.planLifecycleEpoch === cmd.target.sessionEpoch &&
          target.storageRevision === record.storageRevision && !latest.isGenerating && !latest.activeActionRequest &&
          !latest.workspaceTurnQueue?.entries.length && !latest.queuedUserMessage && !latest.pendingRunDecision &&
          latest.agentStatus !== "pending_review" && latest.agentStatus !== "running" && !latest.abortController;
      };
      if (!unchangedAndIdle()) return "session_target_mismatch";
      if (hasCollaborationGroup(state, workspaceKey, sessionId) || cmd.reviewId) {
        const receipt = reviewed;
        reviewed = undefined;
        if (!receipt || !receipt.id || receipt.id !== cmd.reviewId || receipt.expires < Date.now() ||
            receipt.review.workspace !== workspaceKey || receipt.review.parentId !== sessionId ||
            !receipt.review.current()) return "collaboration_review_required";
        await deleteReviewedGroup(receipt.review, cmd.discardDrafts === true, unchangedAndIdle);
        for (const id of receipt.review.memberIds) {
          state.removeSession(workspaceKey, id);
          void deleteChatSessionTempFiles(resolveSessionRuntimeKey(workspaceKey, id)!).catch(() => {});
        }
      } else if (record.storageStatus === "ok" || record.storageRevision) {
        if (!record.storageRevision || !record.planLifecycleEpoch) return "session_target_mismatch";
        await deleteProjectSession(workspaceKey, sessionId, { expectedRevision: record.storageRevision,
          expectedEpoch: record.planLifecycleEpoch, isCurrent: unchangedAndIdle });
        if (!unchangedAndIdle()) return "session_target_mismatch";
      }
      state.removeSession(workspaceKey, sessionId);
      setSelection({ workspaceKey, sessionId: 0 });
      await deleteChatSessionTempFiles(sessionKey);
      return null;
    },
  };
}
