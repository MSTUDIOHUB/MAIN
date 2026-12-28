import type { RemoteEngineManualBinding, RemoteWorkbenchAction, RemoteWorkbenchResult } from "./workbench";
import type { DerivedThemePalette } from "../themePresets";
import type { ExplicitTurnTaskInput } from "../chat/turnTaskProgressModel";
import type { CapsuleActivityLine, CapsuleModelFeedbackItem } from "../capsuleModelFeedback";
import type { CapsuleModelStage } from "../capsuleLiveActivity";
import type { SubagentLiveProgress } from "../subagentLiveProgress";
import type { SubagentDisposition } from "../subagentPresentation";
import type { SubagentRunRecord } from "../subagents";
import type { LocalReasoningEffort, LocalReasoningMode, OpenAiReasoningEffort } from "../cloudProtocol";
export type { RemoteEngineManualBinding, RemoteEngineManualPreset, RemoteWorkbenchAction, RemoteWorkbenchResult } from "./workbench";

import type {
  ValidationVisualFactTone,
  ValidationVisualSourceKind,
  ValidationVisualStatus,
} from "../validationVisual";

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_MAX_FRAME_BYTES = 128 * 1024;
export const REMOTE_MAX_ONLINE_PHONES = 5;
export const REMOTE_PAIRING_TTL_MS = 5 * 60 * 1000;
export const REMOTE_DIFF_PREVIEW_MAX_LINES = 80;
export const REMOTE_DIFF_DETAIL_MAX_LINES = 600;
export const REMOTE_DELTA_RING_LIMIT = 50;
export const REMOTE_STREAM_THROTTLE_MS = 180;

export type RemoteDirection = "c2d" | "d2c";
export type RemoteRole = "desktop" | "phone";

export interface RemoteCipherFrame {
  type: "cipher";
  v: typeof REMOTE_PROTOCOL_VERSION;
  roomId: string;
  fromRole: RemoteRole;
  phoneId: string;
  dir: RemoteDirection;
  seq: number;
  epoch: number;
  nonceB64: string;
  ciphertextB64: string;
}

export type RemotePushEventKind =
  | "approval_needed"
  | "system_permission"
  | "plan_review"
  | "user_choice"
  | "task_done"
  | "task_failed"
  | "test";

export interface RemoteControlErrorPayload {
  type: "error";
  code: string;
  message: string;
  fatal?: boolean;
}

export type RemoteWireDesktopToRelay =
  | {
      type: "desktop_hello";
      protocolVersion: number;
      roomId: string;
      desktopToken: string;
      inviteCode?: string;
    }
  | {
      type: "register_pairing_token";
      tokenHash: string;
      expiresAt: number;
    }
  | {
      type: "pair_approve";
      pairReqId: string;
      phoneId: string;
      phoneAuthTokenHash: string;
      name: string;
      platform: string;
      pairCipher: RemoteCipherFrame;
    }
  | {
      type: "pair_reject";
      pairReqId: string;
      reason: string;
    }
  | {
      type: "revoke_phone";
      phoneId: string;
      epoch?: number;
    }
  | {
      type: "rotate_room_epoch";
      epoch: number;
    }
  | {
      type: "push_notify";
      requestId?: string;
      event: RemotePushEventKind;
      seq: number;
      badge?: number;
      toolName?: string;
    }
  | RemoteCipherFrame;

export type RemoteWirePhoneToRelay =
  | {
      type: "phone_pair";
      protocolVersion: number;
      roomId: string;
      pairingToken: string;
      pairCipher: RemoteCipherFrame;
    }
  | {
      type: "phone_hello";
      protocolVersion: number;
      roomId: string;
      phoneId: string;
      phoneAuthToken: string;
      lastSeq: number;
    }
  | RemoteCipherFrame;

export type RemoteWireRelayToPeer =
  | { type: "register_pairing_token_ack"; tokenHash: string; ok: boolean; code?: string }
  | {
      type: "hello_ok";
      protocolVersion: number;
      roomId: string;
      roomEpoch: number;
      desktopOnline?: boolean;
      onlinePhoneIds?: string[];
    }
  | {
      type: "phone_pair";
      pairReqId: string;
      pairCipher: RemoteCipherFrame;
    }
  | {
      type: "pair_ok";
      phoneId: string;
      roomEpoch: number;
      pairCipher: RemoteCipherFrame;
    }
  | {
      type: "pair_rejected";
      reason: string;
    }
  | {
      type: "peer_presence";
      desktopOnline: boolean;
      onlinePhoneIds: string[];
    }
  | {
      type: "revoked";
      phoneId: string;
    }
  | {
      type: "revoke_ack";
      phoneId: string;
    }
  | {
      type: "push_ack";
      requestId?: string;
      event: RemotePushEventKind;
      sent: number;
      failed: number;
    }
  | RemoteControlErrorPayload
  | RemoteCipherFrame;

export interface RemoteDiffLine {
  type: "unchanged" | "removed" | "added";
  text: string;
}

export interface RemoteDiffPreview {
  path?: string;
  added: number;
  removed: number;
  existed?: boolean;
  binary?: boolean;
  lines: RemoteDiffLine[];
  truncated: boolean;
  totalLines: number;
}

export interface RemoteJobItem {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed";
}

/** Display data only. The checkpoint, audit ledger and tool arguments stay on the host. */
export interface RemoteTurnTaskProgress {
  turnId: string;
  tasks: ExplicitTurnTaskInput[];
  currentPlanTaskId?: string | null;
  turnStatus?: string;
  isLive?: boolean;
}

/** The host projects these labels and counts from the same public turn as
 * the checklist. Child reports and commands stay behind the Agents panel. */
export interface RemoteTurnDisplay {
  turnId: string;
  title: string;
  status: string;
  statusLabel: string;
  elapsedSeconds?: number;
  webSearchEnabled?: boolean;
  collaborationPreferred?: boolean;
  delegationNotice?: string;
  subagents?: {
    created: number;
    closed: number;
    active: number;
    recent: { name: string; label: string; active: boolean }[];
  };
}

export interface RemoteValidationVisual {
  id: string;
  source: ValidationVisualSourceKind;
  status: ValidationVisualStatus;
  title: string;
  summary?: string;
  screenshotPath?: string;
  dimensions?: { width: number; height: number };
  facts?: Array<{ id: string; label: string; value: string; tone?: ValidationVisualFactTone }>;
  diagnostics?: string[];
  thumbnailDataUrl?: string;
}

export interface RemoteTaskBlock {
  id: number;
  type: "user" | "agent" | "tool" | "thought" | "progress" | "system" | "jobList";
  turnId?: string;
  taskProgress?: RemoteTurnTaskProgress;
  turnDisplay?: RemoteTurnDisplay;
  content?: string;
  contentTruncated?: boolean;
  streaming?: boolean;
  visibility?: "assistant_final" | "assistant_update" | "user_progress" | "stage_summary" | "substantive_plan_text";
  toolName?: string;
  executionName?: string;
  target?: string;
  status?: string;
  toolStatus?: "pending" | "executed" | "rejected" | "running" | "failed";
  toolOutcome?: "not_executed" | "blocked" | "failed" | "succeeded";
  message?: string;
  diff?: RemoteDiffPreview;
  jobs?: RemoteJobItem[];
  variant?: string;
  validationVisual?: RemoteValidationVisual;
  duration?: number;
  isGuidance?: boolean;
  contextItems?: Array<{
    kind: "mention" | "attachment" | "image" | "knowledge";
    label: string;
    status?: "ready" | "missing" | "failed" | "partial" | "omitted";
  }>;
  imageCount?: number;
  options?: Array<{ label: string; value?: string; action?: string }>;
  selectedOption?: string;
  choiceRequest?: RemoteUserChoiceIdentity;
}

export interface RemoteToolPermissionIdentity {
  sessionKey: string;
  sessionEpoch?: string;
  turnId: string;
  runId: string;
  requestId: string;
  taskId: number;
}

export interface RemotePlanDocumentRef {
  documentId: string;
  path: string;
  sha256?: string;
  [key: string]: unknown;
}

export interface RemotePlanReviewIdentity {
  sessionKey: string;
  sessionEpoch?: string;
  turnId: string;
  runId: string;
  parentRunId?: string | null;
  requestId: string;
  planRevision: number;
  artifactHash: string;
  documentRef?: RemotePlanDocumentRef;
}

export interface RemoteUserQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface RemoteUserQuestion {
  id: string;
  prompt: string;
  selectionMode: "single" | "multiple" | "text";
  options: RemoteUserQuestionOption[];
  required?: boolean;
  allowText?: boolean;
  minSelections?: number;
  maxSelections?: number;
}

export interface RemoteUserQuestionnaire {
  revision: number;
  purpose:
    | "plan_confirmation"
    | "plan_interview"
    | "rules_interview"
    | "plan_verification_confirmation"
    | "execution_clarification";
  title: string;
  summary?: string;
  questions: RemoteUserQuestion[];
}

export interface RemoteUserChoiceIdentity {
  sessionKey: string;
  turnId: string;
  runId: string;
  requestId: string;
  parentRunId?: string | null;
  optionValues: string[];
  allowCustomReply: boolean;
  status: "pending" | "resolved" | "cancelled" | "stale";
  questionnaire?: RemoteUserQuestionnaire;
  executionBlocker?: { sessionEpoch: string };
}

export interface RemoteUserChoiceAnswer {
  requestId: string;
  revision: number;
  answers: Array<{
    questionId: string;
    selectedValues: string[];
    text?: string;
  }>;
}

export interface RemoteSessionTarget {
  workspaceKey: string;
  sessionKey: string;
  sessionEpoch: string;
}

export interface RemoteComposerPreferences {
  webSearchEnabled: boolean;
  preferSubagents: boolean;
}

export interface RemoteAutoReview {
  enabled: boolean;
  locked: boolean;
  fullAccess?: boolean;
  fullAccessLocked?: boolean;
}

// Preflight decisions have no persisted ActionRequest. Bind the UI to a
// specific in-memory prompt without sending its original input or images.
export interface RemoteRunDecision {
  kind: "run_decision";
  decisionKind: "intent_confirmation" | "execution_consent" | "mode_switch";
  status: "pending";
  identity: RemoteSessionTarget & { requestId: string; turnId: string | null; runId: string | null };
  title?: string;
  reason: string;
  target?: string;
  options: { id: string; label: string }[];
}

export interface RemoteModelOption {
  id: string;
  label: string;
  active: boolean;
}

export type RemoteReasoningControlModel =
  | {
      modelId: "local";
      active: boolean;
      kind: "local";
      model: string;
      provider: string;
      reasoningMode: LocalReasoningMode;
      reasoningEffort: LocalReasoningEffort;
      advertisedLevels: string[];
    }
  | {
      modelId: string;
      active: boolean;
      kind: "openai_responses" | "kimi_reasoning_effort";
      model: string;
      reasoningEffort: OpenAiReasoningEffort;
    };

export interface RemoteCanonicalRunIdentity {
  sessionKey: string;
  sessionEpoch: string;
  turnId: string;
  runId: string;
  parentRunId: string | null;
  attemptId: string;
}

export type RemoteActionRequest =
  | {
      kind: "tool_permission";
      requestId: string;
      status: "pending" | "resolved" | "cancelled" | "stale";
      title: string;
      toolName: string;
      target: string;
      risk?: string;
      preview?: string;
      requiresPerCallOnly: boolean;
      perCallExplanation?: string | null;
      argumentDisclosure?: { argumentName: string; detail: string; summaryTruncated: boolean; sameTarget: boolean };
      identity: RemoteToolPermissionIdentity;
    }
  | {
      kind: "plan_review";
      requestId: string;
      status: "pending" | "resolved" | "cancelled" | "stale";
      title: string;
      planRevision: number;
      artifactPaths: string[];
      markdownPreview: string;
      markdownTruncated: boolean;
      identity: RemotePlanReviewIdentity;
    }
  | {
      kind: "user_choice";
      requestId: string;
      status: "pending" | "resolved" | "cancelled" | "stale";
      title: string;
      question?: string;
      questionnaire?: RemoteUserQuestionnaire;
      verification?: {
        verified: string;
        pending: string;
        next: string;
      };
      optionValues: string[];
      allowCustomReply: boolean;
      identity: RemoteUserChoiceIdentity;
    };

export interface RemoteCollaborationMember {
  id: number;
  epoch: string;
  batchId: string;
  startedAt: number;
  title: string;
  state: keyof typeof import("../sessionCollaborationUI").memberLabels;
  revision?: number;
}

export interface RemoteCollaboration {
  active?: boolean;
  planning?: boolean;
  temporary?: boolean;
  members: RemoteCollaborationMember[];
  resume?: { turnId: string; checklist: boolean; remaining: number; drafts: number; applied: number;
    state?: "stopping" | "stopped" | "paused"; uncertain?: number };
  approvals?: { memberId: number; requestId: string; tool: string; target: string }[];
}

export interface RemoteMemberPreview {
  title: string;
  targets: string[];
  report?: string;
  previousReports?: { message: string; blocked: boolean }[];
  activity: { kind: "agent" | "tool" | "user"; text: string }[];
  drafts: { path: string; before?: string; after: string }[];
  truncated: boolean;
}

export interface RemoteSessionSummary {
  collaboration?: RemoteCollaboration;
  id: number;
  title: string;
  forkedFromId?: number;
  updatedAtMs: number;
  active: boolean;
}

export interface RemoteWorkspaceInfo {
  path: string;
  name: string;
  available: boolean;
  global?: boolean;
  pinned?: boolean;
  recentSessions?: { id: number; title: string }[];
}

export interface RemotePlanArtifactSummary {
  id: string;
  title: string;
  path?: string;
  revision?: number;
  contentPreview: string;
  truncated: boolean;
}

export type RemoteWorkspaceCapability = "files" | "git" | "terminal" | "library";
export type RemoteAppearance = Pick<DerivedThemePalette, "effectiveMode" | "surfaces" | "accentTokens">;

export interface RemoteUsage {
  profile: "local" | "cloud";
  historyTokens: number;
  contextLimit: number;
  api: {
    pending: number;
    unreported: number;
    reported: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    cacheReports: number;
    restored: boolean;
  } | null;
}

/** Presentation only. Approvals and stop still use their original typed identities. */
export interface RemoteCapsule {
  turnId: string;
  runId?: string;
  status: string;
  line: CapsuleActivityLine;
  feedback?: CapsuleModelFeedbackItem;
  history: CapsuleModelFeedbackItem[];
  compact?: boolean;
  unityFragment?: boolean;
  systemPermission?: import("../systemPermission").SystemPermissionArea;
}

export type RemoteSubagentLiveProgress = Omit<SubagentLiveProgress, "run">;

export interface RemoteSubagentsState {
  runs: SubagentRunRecord[];
  liveById: Record<string, RemoteSubagentLiveProgress>;
  stageById: Record<string, CapsuleModelStage>;
  disposition?: SubagentDisposition;
}

export interface RemoteSnapshotPayload {
  type: "snapshot";
  protocolVersion: typeof REMOTE_PROTOCOL_VERSION;
  seq: number;
  workspace: RemoteWorkspaceInfo;
  workspaces: RemoteWorkspaceInfo[];
  capabilities?: RemoteWorkspaceCapability[];
  appearance?: RemoteAppearance;
  usage?: RemoteUsage | null;
  engineManual?: RemoteEngineManualBinding | null;
  capsule?: RemoteCapsule | null;
  models: RemoteModelOption[];
  reasoningControls?: RemoteReasoningControlModel[] | null;
  sessionTarget: RemoteSessionTarget | null;
  stopTarget: RemoteCanonicalRunIdentity | null;
  sessions: RemoteSessionSummary[];
  activeSessionId: number | null;
  activeSessionKey: string | null;
  agentStatus: string;
  isGenerating: boolean;
  canGuide: boolean;
  guidanceTarget: RemoteCanonicalRunIdentity | null;
  blocks: RemoteTaskBlock[];
  hasOlderBlocks?: boolean;
  activeActionRequest: RemoteActionRequest | null;
  autoReview?: RemoteAutoReview | null;
  composerPreferences?: RemoteComposerPreferences | null;
  pendingRunDecision?: RemoteRunDecision | null;
  planArtifacts: RemotePlanArtifactSummary[];
  subagents?: RemoteSubagentsState | null;
  reasoningVisible: boolean;
  pendingWarning: string | null;
  language: "zh" | "en";
}

export interface RemoteDeltaPayload {
  type: "delta";
  seq: number;
  baseSeq: number;
  workspace?: RemoteWorkspaceInfo;
  workspaces?: RemoteWorkspaceInfo[];
  capabilities?: RemoteWorkspaceCapability[];
  appearance?: RemoteAppearance;
  usage?: RemoteUsage | null;
  engineManual?: RemoteEngineManualBinding | null;
  capsule?: RemoteCapsule | null;
  models?: RemoteModelOption[];
  reasoningControls?: RemoteReasoningControlModel[] | null;
  sessionTarget?: RemoteSessionTarget | null;
  stopTarget?: RemoteCanonicalRunIdentity | null;
  sessions?: RemoteSessionSummary[];
  activeSessionId?: number | null;
  activeSessionKey?: string | null;
  agentStatus?: string;
  isGenerating?: boolean;
  canGuide?: boolean;
  guidanceTarget?: RemoteCanonicalRunIdentity | null;
  upsertBlocks?: RemoteTaskBlock[];
  blockOrder?: number[];
  hasOlderBlocks?: boolean;
  removedBlockIds?: number[];
  activeActionRequest?: RemoteActionRequest | null;
  autoReview?: RemoteAutoReview | null;
  composerPreferences?: RemoteComposerPreferences | null;
  pendingRunDecision?: RemoteRunDecision | null;
  planArtifacts?: RemotePlanArtifactSummary[];
  subagents?: RemoteSubagentsState | null;
  reasoningVisible?: boolean;
  pendingWarning?: string | null;
  language?: "zh" | "en";
}

export interface RemoteDiffDetailPayload {
  type: "diff_detail";
  target: RemoteSessionTarget;
  taskId: number;
  ok: boolean;
  diff?: RemoteDiffPreview;
  message?: string;
}

export interface RemoteCommandAckPayload {
  type: "command_ack";
  commandId: string;
  ok: boolean;
  code?: string;
  message?: string;
  disposition?: string;
  preview?: RemoteMemberPreview;
  deletion?: { reviewId: string; members: number; drafts: string[]; draftCount: number; batches: number; uncertain: number };
}

export interface RemoteEpochKeyUpdatePayload {
  type: "epoch_key_update";
  epoch: number;
  roomEpochKeyB64: string;
}

export interface RemoteChunk {
  type: "chunk";
  id: string;
  index: number;
  count: number;
  data: string;
}

export type RemoteAppDesktopToPhone =
  | RemoteChunk
  | { type: "workbench_result"; commandId: string; ok: boolean; message?: string; result?: RemoteWorkbenchResult }
  | RemoteSnapshotPayload
  | RemoteDeltaPayload
  | RemoteDiffDetailPayload
  | RemoteCommandAckPayload
  | RemoteEpochKeyUpdatePayload;

export type RemoteAppPhoneToDesktop =
  | RemoteChunk
  | { type: "workbench"; commandId: string; target: RemoteSessionTarget; action: RemoteWorkbenchAction }
  | { type: "request_snapshot"; lastSeq: number; notificationSeq?: number }
  | { type: "request_diff"; taskId: number; maxLines?: number; target: RemoteSessionTarget }
  | {
      type: "send_instruction";
      commandId: string;
      target: RemoteSessionTarget;
      modelId?: string;
      explicitIntent?: "chat" | "plan" | "execute";
      webSearchEnabled?: boolean;
      preferSubagents?: boolean;
      sessionCollaboration?: boolean;
      knowledgeReferences?: { kbId: string; indexRevision: string }[];
      images?: string[];
      contextMentions?: string[];
      attachedFiles?: string[];
      clientSubmissionId: string;
      text: string;
      mode?: "send" | "queue";
    }
  | {
      type: "guide_run";
      commandId: string;
      text: string;
      target: RemoteCanonicalRunIdentity;
    }
  | { type: "stop_generation"; commandId: string; target: RemoteCanonicalRunIdentity }
  | { type: "set_composer_preference"; commandId: string; target: RemoteSessionTarget; preference: keyof RemoteComposerPreferences; enabled: boolean }
  | {
      type: "set_active_model";
      commandId: string;
      target: RemoteSessionTarget;
      modelId: string;
    }
  | {
      type: "set_reasoning_control";
      commandId: string;
      target: RemoteSessionTarget;
      modelId: string;
      reasoningMode?: LocalReasoningMode;
      reasoningEffort?: LocalReasoningEffort | OpenAiReasoningEffort;
    }
  | { type: "set_auto_review"; commandId: string; target: RemoteSessionTarget; enabled: boolean; fullAccess?: boolean; confirmed?: true }
  | { type: "resolve_run_decision"; commandId: string; identity: RemoteRunDecision["identity"]; choice: string }
  | { type: "pin_workspace"; commandId: string; workspaceKey: string; pinned: boolean }
  | { type: "rename_session"; commandId: string; target: RemoteSessionTarget; title: string }
  | { type: "fork_session"; commandId: string; target: RemoteSessionTarget; turnId?: string }
  | { type: "delete_session"; commandId: string; target: RemoteSessionTarget; confirmed: true;
      reviewId?: string; discardDrafts?: boolean }
  | ({ type: "session_collaboration"; commandId: string; target: RemoteSessionTarget } & (
    | { action: "preview"; memberId: number; memberEpoch: string; batchId: string; full: boolean }
    | { action: "enable"; run: RemoteCanonicalRunIdentity }
    | { action: "resume" | "recheck_stop"; turnId: string }
    | { action: "review_delete" }
    | { action: "member_permission"; memberId: number; requestId: string; allow: boolean }
  ))
  | {
      type: "tool_permission_decision";
      commandId: string;
      decision: "allow_once" | "allow_session" | "reject";
      identity: RemoteToolPermissionIdentity;
    }
  | {
      type: "plan_review_decision";
      commandId: string;
      decision: "approve" | "revise" | "reject";
      approvalChoice?: string;
      sessionCollaboration?: boolean;
      feedback?: string;
      identity: RemotePlanReviewIdentity;
    }
  | {
      type: "user_choice_decision";
      commandId: string;
      kind: "structured" | "reply_option";
      answer?: RemoteUserChoiceAnswer;
      optionValue?: string;
      isCustomReply?: boolean;
      identity: RemoteUserChoiceIdentity;
    }
  | {
      type: "switch_session";
      commandId: string;
      workspaceKey: string;
      sessionId: number;
      force?: boolean;
    }
  | {
      type: "create_session";
      commandId: string;
      workspaceKey: string;
      force?: boolean;
    };

export function buildRemoteCipherAad(input: {
  v: number;
  roomId: string;
  fromRole: RemoteRole;
  phoneId: string;
  dir: RemoteDirection;
  seq: number;
  epoch: number;
}): string {
  return `v${input.v}|${input.roomId}|${input.fromRole}|${input.phoneId}|${input.dir}|${input.seq}|${input.epoch}`;
}

export function buildRemoteHkdfInfo(dir: RemoteDirection, pairing = false): string {
  return pairing ? `main-remote-v1:pair:${dir}` : `main-remote-v1:${dir}`;
}

export function isValidRemoteRelayUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function normalizeRemoteRelayOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isValidRemoteRelayUrl(trimmed)) return null;
  const parsed = new URL(trimmed);
  return `${parsed.protocol}//${parsed.host}`;
}
