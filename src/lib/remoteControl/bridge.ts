import { conflictingPlanAndCollaboration } from "../sessionCollaborationUI";
import {
  isExactPlanReviewResolutionIdentity,
  isExactToolPermissionResolutionIdentity,
  isExactUserChoiceResolutionIdentity,
  isMatchingUserChoiceResolution,
  requiresPerCallToolPermissionApproval,
  toUserChoiceResolutionIdentity,
  type ActionRequest,
  type PlanReviewActionRequest,
  type PlanReviewResolutionIdentity,
  type ToolPermissionResolutionIdentity,
  type UserChoiceResolutionIdentity,
} from "../actionRequest";
import { GLOBAL_CHAT_KEY } from "../sessionTypes";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { validateUserChoiceAnswer, type UserChoiceAnswer } from "../userQuestions";
import type { LocalReasoningEffort, LocalReasoningMode, OpenAiReasoningEffort } from "../cloudProtocol";
import type {
  RemoteAppPhoneToDesktop,
  RemoteAutoReview,
  RemoteCanonicalRunIdentity,
  RemoteCommandAckPayload,
  RemoteComposerPreferences,
  RemoteModelOption,
  RemoteReasoningControlModel,
  RemoteRunDecision,
  RemoteSessionTarget,
} from "./protocol";

export const LOCAL_REASONING_MODES = new Set<string>(["auto", "on", "off"]);
export const LOCAL_REASONING_EFFORTS = new Set<string>(["auto", "low", "medium", "high", "xhigh"]);
export const RESPONSES_REASONING_EFFORTS = new Set<string>(["none", "minimal", "low", "medium", "high", "xhigh"]);
export const KIMI_REASONING_EFFORTS = new Set<string>(["low", "high", "xhigh"]);

const MAX_IDEMPOTENCY_ENTRIES = 200;

type BridgeCommand = Exclude<RemoteAppPhoneToDesktop, { type: "request_snapshot" | "request_diff" | "workbench" | "chunk" }>;

export function sameRemoteSession(a: RemoteSessionTarget | null, b: RemoteSessionTarget | null): boolean {
  return !!a && !!b && !!a.sessionEpoch && a.workspaceKey === b.workspaceKey &&
    a.sessionKey === b.sessionKey && a.sessionEpoch === b.sessionEpoch;
}

function sameRun(a: RemoteCanonicalRunIdentity | null, b: RemoteCanonicalRunIdentity): boolean {
  return !!a && !!b && isSameCanonicalRunIdentity(a, b);
}

export interface RemoteBridgeHost {
  getState: () => {
    currentWorkspace: string;
    sessionTarget: RemoteSessionTarget | null;
    stopTarget: RemoteCanonicalRunIdentity | null;
    planMarkdown: string | null;
    currentSessionId: number | null;
    currentSessionKey: string | null;
    isGenerating: boolean;
    activeActionRequest: ActionRequest | null;
    autoReview?: RemoteAutoReview | null;
    agentStatus?: string;
    composerPreferences?: RemoteComposerPreferences | null;
    models?: RemoteModelOption[];
    reasoningControls?: RemoteReasoningControlModel[] | null;
    pendingRunDecision?: RemoteRunDecision | null;
    hasPersistingEntry: boolean;
    guidanceTarget: RemoteCanonicalRunIdentity | null;
    canGuide: boolean;
  };
  acceptWorkspaceInstruction: (input: {
    text: string;
    contextMentions: string[];
    attachedFiles: string[];
    images?: string[];
    modelId?: string;
    webSearchEnabled?: boolean;
    preferSubagents?: boolean;
    sessionCollaboration?: boolean;
    knowledgeReferences?: { kbId: string; indexRevision: string }[];
    source: "remote_web" | "custom_reply" | "plan_adjustment";
    clientSubmissionId?: string;
    dispatchHints?: Record<string, unknown>;
  }) => Promise<{ accepted: boolean; reason?: string; disposition?: string }>;
  dispatchNextWorkspaceInstruction: (expectedSessionKey?: string) => boolean;
  guideWorkspaceRun: (input: {
    text?: string;
    target: RemoteCanonicalRunIdentity;
  }) => Promise<boolean>;
  stopGeneration: () => void;
  setComposerPreference: (target: RemoteSessionTarget, preference: keyof RemoteComposerPreferences, enabled: boolean) => void;
  setActiveModel?: (target: RemoteSessionTarget, modelId: string) => boolean;
  setReasoningControl?: (
    target: RemoteSessionTarget,
    update: {
      modelId: string;
      reasoningMode?: LocalReasoningMode;
      reasoningEffort?: LocalReasoningEffort | OpenAiReasoningEffort;
    },
  ) => void;
  setAutoReview: (target: RemoteSessionTarget, enabled: boolean, fullAccess?: boolean) => void;
  resolveRunDecision: (identity: RemoteRunDecision["identity"], choice: string) => boolean;
  allowToolAction: (taskId: number, identity: ToolPermissionResolutionIdentity) => void;
  approvePendingReviewForSession: (identity: ToolPermissionResolutionIdentity) => void;
  rejectToolAction: (taskId: number, identity: ToolPermissionResolutionIdentity) => void;
  approvePlan: (
    approvalChoice?: string,
    expected?: PlanReviewResolutionIdentity,
    sessionCollaboration?: boolean,
  ) => Promise<boolean>;
  requestPlanRevision: (request: PlanReviewActionRequest, text: string) => Promise<boolean>;
  rejectPlan: (expected?: PlanReviewResolutionIdentity) => boolean;
  resolveStructuredUserChoice: (
    answer: UserChoiceAnswer,
    identity: UserChoiceResolutionIdentity,
  ) => Promise<boolean>;
  resolveExecutionChoice: (choice: string, identity: UserChoiceResolutionIdentity) => Promise<boolean>;
  switchSession: (workspaceKey: string, sessionId: number) => Promise<boolean>;
  createSession: (workspaceKey: string) => Promise<boolean>;
  collaborate?: (cmd: Extract<BridgeCommand, {type: "session_collaboration"}>) =>
    Promise<Omit<RemoteCommandAckPayload, "type" | "commandId">>;
  manageSession: (cmd: Extract<BridgeCommand, {type: "pin_workspace" | "rename_session" | "fork_session" | "delete_session"}>) => Promise<string | null>;
}

export class RemoteCommandBridge {
  private readonly host: RemoteBridgeHost;
  private readonly pending = new Map<string, Promise<RemoteCommandAckPayload>>();
  private readonly handled = new Map<string, RemoteCommandAckPayload>();

  constructor(host: RemoteBridgeHost) {
    this.host = host;
  }

  private remember(key: string, ack: RemoteCommandAckPayload): RemoteCommandAckPayload {
    this.handled.set(key, ack);
    if (this.handled.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.handled.keys().next().value;
      if (oldest !== undefined) this.handled.delete(oldest);
    }
    return ack;
  }

  private hasWorkspace(state: ReturnType<RemoteBridgeHost["getState"]>): boolean {
    const ws = String(state.currentWorkspace || "").trim();
    return ws.length > 0 && (ws !== GLOBAL_CHAT_KEY || state.sessionTarget?.workspaceKey === GLOBAL_CHAT_KEY);
  }

  async handleCommand(
    phoneId: string,
    cmd: RemoteAppPhoneToDesktop,
  ): Promise<RemoteCommandAckPayload | null> {
    if (cmd.type === "request_snapshot" || cmd.type === "request_diff" || cmd.type === "workbench" || cmd.type === "chunk") {
      return null;
    }

    const commandId = String(cmd.commandId || "").trim();
    if (!commandId) {
      return {
        type: "command_ack",
        commandId: "",
        ok: false,
        code: "invalid_command_id",
        message: "Missing commandId",
      };
    }

    // A read-only preview can contain private transcript text. Read it only
    // under current access and session epochs. Never retain it in ack history.
    if (cmd.type === "session_collaboration" && cmd.action === "preview") {
      return this.dispatch(cmd, commandId).catch((): RemoteCommandAckPayload =>
        ({ type: "command_ack", commandId, ok: false, code: "command_failed" }));
    }
    const cacheKey = `${phoneId}:${commandId}`;
    const existing = this.handled.get(cacheKey);
    if (existing) {
      return { ...existing, disposition: "duplicate" };
    }

    const pending = this.pending.get(cacheKey);
    if (pending) return { ...await pending, disposition: "duplicate" };
    const operation = this.dispatch(cmd, commandId).catch((): RemoteCommandAckPayload =>
      ({ type: "command_ack", commandId, ok: false, code: "command_failed" }));
    this.pending.set(cacheKey, operation);
    try {
      return this.remember(cacheKey, await operation);
    } finally {
      this.pending.delete(cacheKey);
    }
  }

  private async dispatch(
    cmd: BridgeCommand,
    commandId: string,
  ): Promise<RemoteCommandAckPayload> {
    const state = this.host.getState();

    if (cmd.type === "switch_session" || cmd.type === "create_session") {
      const ok = !!cmd.workspaceKey && (cmd.type === "switch_session"
        ? await this.host.switchSession(cmd.workspaceKey, cmd.sessionId)
        : await this.host.createSession(cmd.workspaceKey));
      return { type: "command_ack", commandId, ok, code: ok ? undefined : "session_unavailable" };
    }
    if (cmd.type === "pin_workspace" || cmd.type === "rename_session" ||
        cmd.type === "fork_session" || cmd.type === "delete_session") {
      if (cmd.type !== "pin_workspace" && !sameRemoteSession(state.sessionTarget, cmd.target)) {
        return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
      }
      const code = await this.host.manageSession(cmd);
      return { type: "command_ack", commandId, ok: !code, code: code ?? undefined };
    }

    switch (cmd.type) {
      case "session_collaboration": {
        if (!this.host.collaborate || !sameRemoteSession(state.sessionTarget, cmd.target) ||
            state.currentWorkspace === GLOBAL_CHAT_KEY) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        return { type: "command_ack", commandId, ...await this.host.collaborate(cmd) };
      }
      case "send_instruction": {
        if (!this.hasWorkspace(state)) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "workspace_required",
            message: "Desktop has no open workspace",
          };
        }
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        const text = String(cmd.text || "").trim();
        if (conflictingPlanAndCollaboration(text, cmd.explicitIntent === "plan", cmd.sessionCollaboration === true)) {
          return { type: "command_ack", commandId, ok: false, code: "plan_collaboration_conflict" };
        }
        if (!text && !cmd.images?.length && !cmd.attachedFiles?.length &&
            !cmd.contextMentions?.length && !cmd.knowledgeReferences?.length) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "empty_text",
            message: "Message cannot be empty",
          };
        }
        const acceptance = await this.host.acceptWorkspaceInstruction({
          text,
          source: "remote_web",
          contextMentions: cmd.contextMentions ?? [],
          attachedFiles: cmd.attachedFiles ?? [],
          images: cmd.images,
          modelId: cmd.modelId,
          webSearchEnabled: cmd.webSearchEnabled === true,
          preferSubagents: cmd.preferSubagents === true && !cmd.sessionCollaboration,
          ...(cmd.sessionCollaboration === true && { sessionCollaboration: true }),
          knowledgeReferences: cmd.knowledgeReferences,
          ...(cmd.explicitIntent === "chat" || cmd.explicitIntent === "plan" || cmd.explicitIntent === "execute"
            ? { dispatchHints: { explicitIntent: cmd.explicitIntent === "chat" ? "discuss" : cmd.explicitIntent } } : {}),
          clientSubmissionId: cmd.clientSubmissionId || commandId,
        });
        if (!acceptance.accepted) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: acceptance.reason || "admission_rejected",
            message: "Instruction rejected by desktop runtime",
          };
        }
        if (state.currentSessionKey) {
          this.host.dispatchNextWorkspaceInstruction(state.currentSessionKey);
        }
        return {
          type: "command_ack",
          commandId,
          ok: true,
          disposition: acceptance.disposition || "admitted",
        };
      }

      case "guide_run": {
        if (!this.hasWorkspace(state)) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "workspace_required",
            message: "Desktop has no open workspace",
          };
        }
        const text = String(cmd.text || "").trim();
        if (!text) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "empty_text",
            message: "Guidance cannot be empty",
          };
        }
        if (!state.canGuide || !state.guidanceTarget) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "guidance_unavailable",
            message: "No active run accepts guidance right now",
          };
        }
        if (!sameRun(state.guidanceTarget, cmd.target)) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "guidance_target_mismatch",
            message: "Active run changed",
          };
        }
        const ok = await this.host.guideWorkspaceRun({ text, target: cmd.target });
        return {
          type: "command_ack",
          commandId,
          ok,
          code: ok ? undefined : "guidance_rejected",
        };
      }

      case "stop_generation": {
        if (!sameRun(state.stopTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "stop_target_mismatch" };
        }
        this.host.stopGeneration();
        return { type: "command_ack", commandId, ok: true };
      }

      case "set_composer_preference": {
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        const { preference, enabled } = cmd;
        if (!state.composerPreferences || typeof enabled !== "boolean" ||
            (preference !== "webSearchEnabled" && preference !== "preferSubagents") ||
            (preference === "preferSubagents" && state.currentWorkspace === GLOBAL_CHAT_KEY)) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        if (state.composerPreferences[preference] !== enabled) {
          if (preference === "preferSubagents" && (state.isGenerating || state.agentStatus === "running")) {
            return { type: "command_ack", commandId, ok: false, code: "session_busy" };
          }
          this.host.setComposerPreference(cmd.target, preference, enabled);
        }
        const after = this.host.getState();
        const ok = sameRemoteSession(after.sessionTarget, cmd.target) && after.composerPreferences?.[preference] === enabled;
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "decision_not_applied" };
      }

      case "set_active_model": {
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        if (!this.host.setActiveModel || typeof cmd.modelId !== "string" || !cmd.modelId.trim()) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        if (state.isGenerating || state.agentStatus === "running") {
          return { type: "command_ack", commandId, ok: false, code: "session_busy" };
        }
        const applied = this.host.setActiveModel(cmd.target, cmd.modelId);
        const after = this.host.getState();
        const ok = applied &&
          sameRemoteSession(after.sessionTarget, cmd.target) &&
          Boolean(after.models?.some((model) => model.id === cmd.modelId && model.active));
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "model_unavailable" };
      }

      case "set_reasoning_control": {
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        if (!this.host.setReasoningControl || !state.reasoningControls?.length) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        const current = state.reasoningControls.find((item) => item.modelId === cmd.modelId);
        if (!current) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        if (state.isGenerating || state.agentStatus === "running") {
          return { type: "command_ack", commandId, ok: false, code: "session_busy" };
        }
        if (current.kind === "local") {
          const { reasoningMode: nextMode, reasoningEffort: nextEffort } = cmd;
          if (nextMode === undefined && nextEffort === undefined) {
            return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
          }
          if (nextMode !== undefined && !LOCAL_REASONING_MODES.has(nextMode)) {
            return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
          }
          if (nextEffort !== undefined && !LOCAL_REASONING_EFFORTS.has(nextEffort)) {
            return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
          }
          if (nextMode === "auto" && nextEffort !== undefined && nextEffort !== "auto") {
            return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
          }
          let expectedMode: LocalReasoningMode;
          let expectedEffort: LocalReasoningEffort;
          if (nextEffort !== undefined && nextMode === undefined) {
            expectedEffort = nextEffort as LocalReasoningEffort;
            expectedMode = expectedEffort === "auto"
              ? (current.reasoningMode === "off" ? "auto" : current.reasoningMode)
              : "on";
          } else if (nextMode !== undefined && nextEffort === undefined) {
            expectedMode = nextMode;
            expectedEffort = nextMode === "auto" ? "auto" : current.reasoningEffort;
          } else {
            expectedMode = nextMode!;
            expectedEffort = nextEffort as LocalReasoningEffort;
          }
          if (current.reasoningMode !== expectedMode || current.reasoningEffort !== expectedEffort) {
            this.host.setReasoningControl(cmd.target, {
              modelId: cmd.modelId,
              reasoningMode: nextMode,
              reasoningEffort: nextEffort,
            });
          }
          const after = this.host.getState();
          const updated = after.reasoningControls?.find((item) => item.modelId === cmd.modelId);
          const ok = sameRemoteSession(after.sessionTarget, cmd.target) &&
            updated?.kind === "local" &&
            updated.reasoningMode === expectedMode &&
            updated.reasoningEffort === expectedEffort;
          return { type: "command_ack", commandId, ok, code: ok ? undefined : "decision_not_applied" };
        }
        if (cmd.reasoningMode !== undefined || cmd.reasoningEffort === undefined) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        const allowedSet = current.kind === "openai_responses"
          ? RESPONSES_REASONING_EFFORTS
          : KIMI_REASONING_EFFORTS;
        if (!allowedSet.has(cmd.reasoningEffort)) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        const expectedEffort = cmd.reasoningEffort as OpenAiReasoningEffort;
        if (current.reasoningEffort !== expectedEffort) {
          this.host.setReasoningControl(cmd.target, {
            modelId: cmd.modelId,
            reasoningEffort: expectedEffort,
          });
        }
        const after = this.host.getState();
        const updated = after.reasoningControls?.find((item) => item.modelId === cmd.modelId);
        const ok = sameRemoteSession(after.sessionTarget, cmd.target) &&
          updated?.kind === current.kind &&
          updated.reasoningEffort === expectedEffort;
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "decision_not_applied" };
      }

      case "set_auto_review": {
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) {
          return { type: "command_ack", commandId, ok: false, code: "session_target_mismatch" };
        }
        const wantFullAccess = cmd.fullAccess === true;
        if (
          !state.autoReview ||
          typeof cmd.enabled !== "boolean" ||
          (cmd.fullAccess !== undefined && typeof cmd.fullAccess !== "boolean") ||
          (wantFullAccess && !cmd.enabled)
        ) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        const wasFullAccess = state.autoReview.fullAccess === true;
        const needsConfirmation =
          (wantFullAccess && !wasFullAccess) ||
          (cmd.enabled && !wantFullAccess && !wasFullAccess);
        if (needsConfirmation && cmd.confirmed !== true) {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        if (wantFullAccess !== wasFullAccess && state.autoReview.fullAccessLocked) {
          return { type: "command_ack", commandId, ok: false, code: "session_busy" };
        }
        if (!cmd.enabled && state.autoReview.locked) {
          return { type: "command_ack", commandId, ok: false, code: "session_busy" };
        }
        // Do not re-grant scopes on a stale "enable", or resolve any pending
        // request. Only an exact tool_permission_decision may do that.
        if (state.autoReview.enabled !== cmd.enabled || wasFullAccess !== wantFullAccess) {
          this.host.setAutoReview(cmd.target, cmd.enabled, wantFullAccess);
        }
        const after = this.host.getState();
        const ok =
          sameRemoteSession(after.sessionTarget, cmd.target) &&
          after.autoReview?.enabled === cmd.enabled &&
          Boolean(after.autoReview?.fullAccess) === wantFullAccess;
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "decision_not_applied" };
      }

      case "resolve_run_decision": {
        const pending = state.pendingRunDecision;
        if (!pending || state.activeActionRequest?.status === "pending" ||
            !sameRemoteSession(state.sessionTarget, cmd.identity) ||
            pending.identity.requestId !== cmd.identity.requestId ||
            pending.identity.turnId !== cmd.identity.turnId || pending.identity.runId !== cmd.identity.runId) {
          return { type: "command_ack", commandId, ok: false, code: "identity_mismatch" };
        }
        const valid = cmd.choice === "cancel" || (pending.decisionKind === "execution_consent"
          ? cmd.choice === "approve_once" || cmd.choice === "approve_thread"
          : pending.options.some(option => option.id === cmd.choice));
        if (!valid) return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        const ok = this.host.resolveRunDecision(pending.identity, cmd.choice);
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "decision_not_applied" };
      }

      case "tool_permission_decision": {
        const active = state.activeActionRequest;
        if (!isExactToolPermissionResolutionIdentity(active, cmd.identity) ||
            (cmd.identity.sessionEpoch !== undefined && cmd.identity.sessionEpoch !== state.sessionTarget?.sessionEpoch)) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "identity_mismatch",
            message: "Pending tool permission changed or already resolved",
          };
        }
        if (cmd.decision === "allow_session") {
          if (
            requiresPerCallToolPermissionApproval(
              active.risk,
              active.approvalRequiredCapability,
            )
          ) {
            return {
              type: "command_ack",
              commandId,
              ok: false,
              code: "per_call_only",
              message: "This action requires per-call approval",
            };
          }
          this.host.approvePendingReviewForSession(cmd.identity);
        } else if (cmd.decision === "allow_once") {
          this.host.allowToolAction(cmd.identity.taskId, cmd.identity);
        } else if (cmd.decision === "reject") {
          this.host.rejectToolAction(cmd.identity.taskId, cmd.identity);
        } else {
          return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        }
        if (this.host.getState().activeActionRequest?.requestId === active.requestId) {
          return { type: "command_ack", commandId, ok: false, code: "decision_not_applied" };
        }
        return { type: "command_ack", commandId, ok: true };
      }

      case "plan_review_decision": {
        const active = state.activeActionRequest;
        if (
          !active ||
          active.kind !== "plan_review" ||
          active.status !== "pending" ||
          !isExactPlanReviewResolutionIdentity(
            active,
            cmd.identity as PlanReviewResolutionIdentity,
          )
        ) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "identity_mismatch",
            message: "Pending plan review changed or already resolved",
          };
        }
        if (cmd.decision === "approve") {
          if (String(cmd.feedback ?? "").trim()) {
            return { type: "command_ack", commandId, ok: false, code: "conflicting_feedback" };
          }
          if (!state.planMarkdown?.trim()) {
            return { type: "command_ack", commandId, ok: false, code: "plan_unavailable" };
          }
          const ok = await this.host.approvePlan(
            cmd.approvalChoice,
            cmd.identity as PlanReviewResolutionIdentity,
            ...(typeof cmd.sessionCollaboration === "boolean" ? [cmd.sessionCollaboration] : []),
          );
          return { type: "command_ack", commandId, ok, code: ok ? undefined : "plan_approve_failed" };
        }
        if (cmd.decision === "revise") {
          const feedback = String(cmd.feedback || "").trim();
          if (!feedback) {
            return {
              type: "command_ack",
              commandId,
              ok: false,
              code: "empty_feedback",
              message: "Revision feedback cannot be empty",
            };
          }
          const ok = await this.host.requestPlanRevision(active, feedback);
          return { type: "command_ack", commandId, ok, code: ok ? undefined : "plan_revise_failed" };
        }
        if (cmd.decision !== "reject") return { type: "command_ack", commandId, ok: false, code: "invalid_decision" };
        const ok = this.host.rejectPlan(cmd.identity as PlanReviewResolutionIdentity);
        return { type: "command_ack", commandId, ok, code: ok ? undefined : "plan_reject_failed" };
      }

      case "user_choice_decision": {
        const active = state.activeActionRequest;
        if (!active || active.kind !== "user_choice" || active.status !== "pending") {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "identity_mismatch",
            message: "No matching pending user choice request",
          };
        }
        const currentIdentity = toUserChoiceResolutionIdentity(active);
        const submittedIdentity = cmd.identity as unknown as UserChoiceResolutionIdentity;
        if (!isExactUserChoiceResolutionIdentity(currentIdentity, submittedIdentity)) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "identity_mismatch",
            message: "User choice identity mismatch",
          };
        }
        if (cmd.kind === "structured") {
          if (!active.questionnaire || !cmd.answer) {
            return {
              type: "command_ack",
              commandId,
              ok: false,
              code: "invalid_answer",
              message: "Missing questionnaire answer",
            };
          }
          const validated = validateUserChoiceAnswer(
            active.questionnaire,
            cmd.answer,
            active.requestId,
          );
          if (!validated.ok) {
            return {
              type: "command_ack",
              commandId,
              ok: false,
              code: validated.reason,
              message: "Answer validation failed",
            };
          }
          const ok = await this.host.resolveStructuredUserChoice(
            validated.answer,
            currentIdentity,
          );
          return { type: "command_ack", commandId, ok, code: ok ? undefined : "choice_resolve_failed" };
        }

        const optionValue = String(cmd.optionValue || "").trim();
        if (
          !isMatchingUserChoiceResolution({
            identity: currentIdentity,
            sessionKey: active.sessionKey,
            turnId: active.turnId,
            optionValue,
            isCustomReply: cmd.isCustomReply,
          })
        ) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: "invalid_option",
            message: "Submitted option does not match pending request",
          };
        }
        if (active.executionBlocker) {
          const ok = await this.host.resolveExecutionChoice(optionValue, currentIdentity);
          return { type: "command_ack", commandId, ok, code: ok ? undefined : "choice_resolve_failed" };
        }
        const acceptance = await this.host.acceptWorkspaceInstruction({
          text: optionValue,
          contextMentions: [],
          attachedFiles: [],
          source: "custom_reply",
          clientSubmissionId: commandId,
          dispatchHints: {
            replyOptionSourceTurnId: active.turnId,
            selectedReplyOptionText: optionValue,
            replyOptionRequestIdentity: JSON.parse(JSON.stringify(currentIdentity)),
            replyOptionIsCustom: cmd.isCustomReply === true,
            ...(active.runId ? { parentRunIdOverride: active.runId } : {}),
          },
        });
        if (!acceptance.accepted) {
          return {
            type: "command_ack",
            commandId,
            ok: false,
            code: acceptance.reason || "admission_rejected",
          };
        }
        this.host.dispatchNextWorkspaceInstruction(active.sessionKey);
        return {
          type: "command_ack",
          commandId,
          ok: true,
          disposition: acceptance.disposition || "admitted",
        };
      }

      default:
        return { type: "command_ack", commandId, ok: false, code: "unknown_command" };
    }
  }
}
