import type { AppState, SessionRuntimeState } from "./useAppStore";
import { parseSessionRuntimeKey, resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { cloudConfigFromServer } from "../lib/cloudServers";
import { resolveWorkspaceAwareWorkflowMode } from "../lib/runIntent";

type StoreSetter = (update: (state: AppState) => Partial<AppState>) => void;

export function sessionModelOverride(config: AppState["config"], id: string) {
  if (id === "local" && config.local.model.trim()) return { activeProfile: "local" as const };
  const server = config.cloudServers.find(item => "cloud:" + item.id === id && item.model.trim());
  return server ? {
    activeProfile: "cloud" as const,
    activeCloudServerId: server.id,
    cloud: cloudConfigFromServer(server),
  } : null;
}

// These values belong to the desktop view, even when both clients are reading
// the very same Session. They are neither authorizations nor remote inputs.
const desktopOnly = [
  "input", "attachedFiles", "contextMentions", "lockedComposerIntent", "lockedComposerCommand",
  "showPlanPanel", "showDiff", "showTerminal", "showFilePanel", "rightPanelTab", "selectedDiffTaskId",
  "fileViewerPath", "fileViewerContent", "fileViewerWindow", "fileViewerError", "fileViewerLoading",
] as const;

/**
 * Bind existing Store actions to one Session generation without activating it.
 * Reads always observe the live runtime. Every write merges only this owner's
 * runtime and durable record into the latest Store, including after an await.
 * The submission facade still mints and checks its own per-Run ownership token.
 */
export function bindSessionActions(input: {
  sessionKey: string;
  sessionEpoch: string;
  modelId?: string;
  get: () => AppState;
  set: StoreSetter;
  createActions: (set: (patch: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void, get: () => AppState) => AppState;
  pick: (source: Partial<AppState>) => Partial<SessionRuntimeState>;
}): AppState | null {
  const { sessionKey, sessionEpoch } = input;
  const owner = parseSessionRuntimeKey(sessionKey);
  if (!owner || !sessionEpoch) return null;
  const { workspaceKey, currentWorkspace, sessionId } = owner;
  const initial = input.get();
  const override = input.modelId ? sessionModelOverride(initial.config, input.modelId) : {};
  if (!override) return null;
  const owns = (runtime?: Partial<SessionRuntimeState>) =>
    runtime?.planLifecycle?.sessionKey === sessionKey && runtime.planLifecycle.sessionEpoch === sessionEpoch;
  const valid = (s: AppState) => owns(s.runtimeBySessionKey[sessionKey]) &&
    s.sessionsByWorkspace[workspaceKey]?.some(r => r.id === sessionId && r.planLifecycleEpoch === sessionEpoch);
  if (!valid(initial)) return null;
  // The desktop switches its selected id before hydrating the next Session.
  // During that interval even a matching id can still show the old runtime.
  const visible = (s: AppState) => owns(s) &&
    resolveSessionRuntimeKey(s.currentWorkspace, s.currentSessionId) === sessionKey;
  const actions: Partial<AppState> = {};
  const view = (s: AppState): AppState => ({
    ...s, ...actions, ...(visible(s) ? {} : s.runtimeBySessionKey[sessionKey]),
    currentWorkspace, currentSessionId: sessionId,
    config: { ...s.config, ...override, workspace: currentWorkspace,
      workflowMode: currentWorkspace ? resolveWorkspaceAwareWorkflowMode(s.config.workflowMode, true) : "chat" },
    input: "", contextMentions: [], attachedFiles: [], lockedComposerIntent: null, lockedComposerCommand: null,
  });
  const get = (): AppState => {
    const s = input.get();
    // Keep continuations from ever inheriting the new foreground Session.
    return valid(s) ? view(s) : { ...defaults, ...actions, currentWorkspace, currentSessionId: null };
  };
  const defaults = input.createActions(patch => input.set(s => {
    if (!valid(s)) return {};
    const scoped = view(s);
    const change = typeof patch === "function" ? patch(scoped) : patch;
    if (!change || change === scoped) return {};
    const result: Partial<AppState> = {};
    const runtime = s.runtimeBySessionKey[sessionKey];
    const explicit = change.runtimeBySessionKey?.[sessionKey];
    const fields = input.pick(change);
    for (const key of desktopOnly) delete fields[key];
    if ((explicit && explicit !== runtime) || Object.keys(fields).length) {
      // Runtime facades use an opaque symbol to distinguish new runs. Carry
      // their replacement object across this boundary without copying another
      // Session's cache or replacing the user's current draft.
      const next = { ...runtime, ...explicit, ...fields };
      for (const key of desktopOnly) Object.assign(next, { [key]: runtime[key] });
      result.runtimeBySessionKey = { ...s.runtimeBySessionKey, [sessionKey]: next };
      if (visible(s)) Object.assign(result, fields);
    }
    const records = change.sessionsByWorkspace?.[workspaceKey];
    if (records && records !== s.sessionsByWorkspace[workspaceKey]) {
      const record = records.find(r => r.id === sessionId && r.planLifecycleEpoch === sessionEpoch);
      if (record) result.sessionsByWorkspace = {
        ...s.sessionsByWorkspace,
        [workspaceKey]: s.sessionsByWorkspace[workspaceKey].map(r => r.id === sessionId ? { ...record, active: r.active } : r),
      };
    }
    if (change.planFileAvailability) result.planFileAvailability = change.planFileAvailability;
    if (change.workspaceContentVersion !== undefined) result.workspaceContentVersion = change.workspaceContentVersion;
    return result;
  }), get);
  for (const [name, value] of Object.entries(defaults)) {
    if (typeof value === "function") Object.assign(actions, { [name]: value });
  }
  // Cross-session workspace management actions must mutate the root Store's
  // sessionsByWorkspace / runtimeBySessionKey maps rather than this session's
  // single-owner scopedSet (which drops other sessions' records and runtimes).
  actions.performMainControl = async (params) => {
    const latest = input.get();
    if (!valid(latest) || params.callerSessionKey !== sessionKey || params.workspace !== workspaceKey ||
        params.callerEpoch !== sessionEpoch) {
      return { ok: false, errorCode: "SESSION_STALE", message: "This operation belongs to a different session." };
    }
    return latest.performMainControl({ ...params, callerSessionKey: sessionKey, callerEpoch: sessionEpoch });
  };
  actions.launchWorkspaceSessionTask = async (params) => {
    const latest = input.get();
    if (!valid(latest)) {
      return {
        ok: false,
        errorCode: "SESSION_STALE",
        message: "The calling session is no longer active.",
      };
    }
    if (params.callerSessionKey !== sessionKey || params.workspace.trim() !== workspaceKey ||
        (params.callerEpoch && params.callerEpoch !== sessionEpoch)) {
      return { ok: false, errorCode: "SESSION_STALE", message: "This action belongs to a different session." };
    }
    return latest.launchWorkspaceSessionTask({ ...params, callerSessionKey: sessionKey, callerEpoch: sessionEpoch });
  };
  actions.guideCollaborationMember = async params => {
    const latest = input.get();
    if (!valid(latest) || params.callerSessionKey !== sessionKey || params.workspace !== workspaceKey ||
        params.callerEpoch !== sessionEpoch) return false;
    return latest.guideCollaborationMember({ ...params, callerSessionKey: sessionKey, callerEpoch: sessionEpoch });
  };
  actions.cancelWorkspaceSessionTask = async (params) => {
    const latest = input.get();
    if (!valid(latest)) {
      return {
        ok: false,
        errorCode: "SESSION_STALE",
        message: "The calling session is no longer active.",
      };
    }
    if (params.callerSessionKey !== sessionKey || params.workspace.trim() !== workspaceKey ||
        (params.callerEpoch && params.callerEpoch !== sessionEpoch)) {
      return { ok: false, errorCode: "SESSION_STALE", message: "This action belongs to a different session." };
    }
    return latest.cancelWorkspaceSessionTask({ ...params, callerSessionKey: sessionKey, callerEpoch: sessionEpoch });
  };
  return get();
}
