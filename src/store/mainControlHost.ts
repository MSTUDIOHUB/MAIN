import {
  MAIN_CONTROL_TOOLS, mainPanels, MAIN_PREFERENCES, mainControlValid,
} from "../lib/mainOperations";
import { GLOBAL_CHAT_KEY, parseSessionRuntimeKey, resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { normalizeManualSessionTitle } from "../lib/sessionFork";
import { discoverPersonalAgentSkills, saveProjectSession } from "../lib/ipc";
import { isInternalSystemSkillPath, parseSkillDocument } from "../lib/agentSkills";
import { publishSkillDiscovery } from "../lib/skillDiscoveryEvents";
import { directInvocationMode, resolveExternalSkillMode } from "../lib/externalSkillSelections";
import { isExternalSkillSourceEnabled } from "../lib/externalSkillSources";
import { discoverAllMcpTools, isStdioServerApproved, getMcpToolOrigin, getMcpToolServerUrl } from "../lib/mcpClient";
import {
  KIMI_REASONING_EFFORTS, LOCAL_REASONING_EFFORTS, LOCAL_REASONING_MODES, RESPONSES_REASONING_EFFORTS,
} from "../lib/remoteControl/bridge";
import type { LocalReasoningEffort, LocalReasoningMode, OpenAiReasoningEffort } from "../lib/cloudProtocol";
import { buildNewSessionRecord, selectCurrentTurnIngress, useAppStore, type Session } from "./useAppStore";
import {
  createRemoteSessionHost, ensureSessionLoaded, insertSession, modelOptions, projectReasoningControls,
  readRemoteSessionState, remoteSessionActions, watchRemoteQueue, type RemoteSessionSelection,
} from "./remoteSessionHost";
import {
  captureSessionCaller, managedCaller, sessionControlFailure as failure, staleCaller, staleTarget, sameSessionRun, type MainControlRequest,
} from "./managedSessionControl";
import { builtInToolRequiresWorkspace } from "../lib/workspaceToolScope";
import { workbenchSurface } from "./workbenchSurface";
import { isWorkspaceClearSubmissionBarrierActive } from "./workspaceClearSubmissionBarrier";

const get = useAppStore.getState;
const badArguments = () => failure("INVALID_ARGUMENTS", "Use the fields and exact identifiers returned by inspect_main or list_workspace_sessions.");
const notApplied = () => failure("NOT_APPLIED", "The requested state was not observed. Refresh before continuing.");

function inspect(selection: RemoteSessionSelection) {
  const state = readRemoteSessionState(selection);
  if (!state) return staleCaller();
  const { config, planLifecycle } = state;
  return {
    ok: true, sessionId: selection.sessionId, sessionEpoch: planLifecycle.sessionEpoch,
    activeSessionId: get().currentWorkspace === state.currentWorkspace ? get().currentSessionId : null,
    workspace: selection.workspaceKey, recording: config.sessionRecordingEnabled,
    tools: [...MAIN_CONTROL_TOOLS.keys()].filter(name => state.currentWorkspace || !builtInToolRequiresWorkspace(name)),
    panels: mainPanels(!!state.currentWorkspace), editable: MAIN_PREFERENCES,
    ...(!state.currentWorkspace && { sessions: (get().sessionsByWorkspace[GLOBAL_CHAT_KEY] || []).map(
      ({ id, planLifecycleEpoch, title, storageRevision, storageStatus }) => ({ sessionId: id,
        sessionEpoch: planLifecycleEpoch, title, storageRevision: storageRevision ?? (storageStatus === "temporary" ? 0 : undefined) }),
    ) }),
    preferences: { language: config.language, themeMode: config.themeMode,
      webSearchEnabled: state.webSearchEnabled, preferSubagents: state.preferSubagents },
    models: modelOptions(config), reasoning: projectReasoningControls(config),
    skills: state.skills.map(({ id, name, active }) => ({ id, name, active })),
    knowledge: state.knowledgeBases.map(({ id, name, enabled }) => ({ id, name, enabled })),
    servers: state.mcpServers.map(({ name, type, enabled }) => ({ name, type, enabled: enabled !== false })),
    discoveredTools: state.mcpDiscoveredTools.length,
    workspaces: state.workspaces.map(({ name, path, pinned }) => ({ name, current: path === state.currentWorkspace, pinned: !!pinned })),
  };
}

/** The host is shared with desktop and paired web actions. Every target is
 * selected explicitly. Neither the view selection nor a model-supplied string
 * is an authority to issue a command or to grant permission. */
export async function performMainControl(input: MainControlRequest): Promise<Record<string, unknown>> {
  const { workspace: workspaceKey, args, callerSessionKey, operationId } = input;
  const authorize = captureSessionCaller(get, workspaceKey, input);
  const current = () => authorize() && !isWorkspaceClearSubmissionBarrierActive(workspaceKey);
  const caller = parseSessionRuntimeKey(callerSessionKey);
  if (!caller || !input.callerRun || !operationId || !current()) return staleCaller();
  const callerSelection = { workspaceKey, sessionId: caller.sessionId };
  if (input.inspect) return inspect(callerSelection);
  if (!mainControlValid(args)) return badArguments();
  const { operation } = args;
  const record = (id: number) => get().sessionsByWorkspace[workspaceKey]?.find(s => s.id === id);
  if (managedCaller(get(), callerSessionKey, input.callerRun.turnId)) {
    return failure("MANAGED_CHILD", "A managed task cannot control its parent or the host workbench.");
  }
  const active = () => get().getCurrentSessionKey() === callerSessionKey;
  const ok = (result: Record<string, unknown> = {}) => current()
    ? { ok: true, operation, applied: true, ...result }
    : failure("CONTROL_OUTCOME_UNKNOWN", "Caller changed during the operation. Check the state before retrying.");
  const requireActive = () => failure("FOREGROUND_CHANGED", "Only the visible session can change the desktop view.");
  const select = async (id: number) => {
    const surface = workbenchSurface();
    const epoch = record(id)?.planLifecycleEpoch;
    if (!current() || !active() || !surface || !epoch) return false;
    await surface.select(workspaceKey, id);
    return get().getCurrentSessionKey() === resolveSessionRuntimeKey(workspaceKey, id) &&
      get().planLifecycle.sessionEpoch === epoch;
  };
  const sessionResult = async (session: Session, activate: boolean) => {
    const selected = get().getCurrentSessionKey() === resolveSessionRuntimeKey(workspaceKey, session.id) ||
      (activate && await select(session.id));
    const latest = record(session.id);
    if (!latest || latest.planLifecycleEpoch !== session.planLifecycleEpoch) return staleTarget();
    const result = { sessionId: session.id, sessionEpoch: session.planLifecycleEpoch, selected,
      title: session.title, durable: latest.storageStatus === "ok" && !!latest.storageRevision };
    if (activate && !selected) return { ...failure("ACTIVATION_FAILED", "The session exists. Switch to it without creating another one."), ...result };
    return ok(result);
  };
  if (operation === "new_session") {
    const activate = args.activate === true || (args.activate !== false && active() && !!workbenchSurface());
    const existing = get().sessionsByWorkspace[workspaceKey]?.find(item => item.creationOperationId === operationId);
    if (existing) return sessionResult(existing, activate);
    if (activate && (!active() || !workbenchSurface())) return requireActive();
    const title = typeof args.title === "string" ? normalizeManualSessionTitle(args.title) : undefined;
    if (args.title && !title) return badArguments();
    const state = get();
    const session: Session = {
      ...buildNewSessionRecord({ state, scopeKey: workspaceKey, language: state.config.language, affinity: "main_mode", title: title || undefined }),
      active: false, creationOperationId: operationId, ...(title && { titleSource: "manual" as const }),
    };
    if (!session.recordingDisabled) {
      const valid = () => current() && !record(session.id);
      const saved = await saveProjectSession(workspaceKey, session, { isCurrent: valid, exactStorageRevision: true });
      if (!valid() || !saved?.storageRevision) return failure("CREATE_OUTCOME_UNKNOWN", "Refresh the session list before retrying.");
      session.storageRevision = saved.storageRevision;
      session.storageStatus = "ok";
    }
    if (!insertSession(workspaceKey, session)) return staleTarget();
    return sessionResult(session, activate);
  }

  const sessionId = Number(args.session_id ?? caller.sessionId);
  if (record(sessionId)?.collaborationMember) return failure("COORDINATOR_REQUIRED", "This member belongs to a collaboration. Use its main session.");
  const self = sessionId === caller.sessionId;
  const sessionEpoch = args.session_epoch ?? (self ? input.callerEpoch : undefined);
  if (!sessionEpoch || sessionEpoch !== record(sessionId)?.planLifecycleEpoch) return staleTarget();
  const expected = () => {
    const target = record(sessionId);
    return current() && target?.planLifecycleEpoch === sessionEpoch && (operation !== "delete_session" ||
      args.storage_revision === (target.storageRevision ?? (target.storageStatus === "temporary" ? 0 : undefined)));
  };
  if (!expected()) return staleTarget();
  let selection = { workspaceKey, sessionId };
  if (!await ensureSessionLoaded(selection, expected) || !expected()) return staleTarget();
  const owner = readRemoteSessionState(selection);
  if (!owner || owner.planLifecycle.sessionEpoch !== sessionEpoch) return staleTarget();
  const target = { workspaceKey, sessionKey: owner.planLifecycle.sessionKey, sessionEpoch };
  const host = createRemoteSessionHost(() => selection, s => { selection = s; }, { isCurrent: expected, creationOperationId: operationId });
  const cmd = { commandId: operationId, target };
  const state = get();
  if (input.reviewCurrent && !input.reviewCurrent(state)) {
    return failure("REVIEW_TARGET_CHANGED", "The reviewed target changed. Inspect and review the updated target first.");
  }
  switch (operation) {
    case "switch_session":
      if (!args.session_id || !active()) return requireActive();
      return self || await select(sessionId) ? ok({ sessionId, sessionEpoch, selected: true }) : notApplied();
    case "rename_session":
    case "fork_session":
    case "delete_session": {
      if (operation === "delete_session" && (self || !args.session_id)) return badArguments();
      if (operation === "rename_session" && !args.title) return badArguments();
      if (operation === "fork_session") {
        const existing = state.sessionsByWorkspace[workspaceKey]?.find(s => s.creationOperationId === operationId);
        if (existing) return { ...await sessionResult(existing, args.activate === true), sourceSessionId: sessionId, sourceSessionEpoch: sessionEpoch };
        if (args.activate === true && (!active() || !workbenchSurface())) return requireActive();
      }
      const error = await host.manageSession(operation === "rename_session"
        ? { ...cmd, type: operation, title: String(args.title) }
        : operation === "fork_session"
          ? { ...cmd, type: operation, turnId: args.turn_id as string | undefined }
          : { ...cmd, type: operation, confirmed: true });
      if (error) return failure(error, "The session operation could not be applied to that target.");
      if (operation === "fork_session") {
        const fork = record(selection.sessionId);
        if (!fork || fork.id === sessionId) return notApplied();
        const result = await sessionResult(fork, args.activate === true);
        return { ...result, sourceSessionId: sessionId, sourceSessionEpoch: sessionEpoch };
      }
      if (operation === "delete_session" ? record(sessionId) : !expected() ||
          record(sessionId)?.title !== normalizeManualSessionTitle(String(args.title))) return notApplied();
      return ok({ sessionId, sessionEpoch, title: record(sessionId)?.title });
    }
    case "guide_run":
    case "queue_message": {
      if (self || !args.message || workspaceKey === GLOBAL_CHAT_KEY) return badArguments();
      const actions = remoteSessionActions(selection);
      if (!actions || !expected()) return staleTarget();
      if (operation === "guide_run") {
        const guidance = selectCurrentTurnIngress(owner).guidanceTarget;
        if (!guidance || !sameSessionRun(guidance, { sessionEpoch, turnId: String(args.turn_id),
            runId: String(args.run_id), attemptId: String(args.attempt_id) })) return staleTarget();
        const applied = await actions.guideWorkspaceRun({ text: String(args.message), target: guidance });
        return applied && expected() ? ok({ sessionId, sessionEpoch, turnId: guidance.turnId }) : notApplied();
      }
      const admission = await actions.acceptWorkspaceInstruction({
        source: "managed_session", text: String(args.message), clientSubmissionId: operationId,
        dispatchHints: { inheritedRestrictions: input.restrictions || [], inheritedApprovals: input.approvalRequired || [] },
      });
      if (!admission.accepted) return failure("QUEUE_REJECTED", String(admission.reason));
      if (!expected()) return staleTarget();
      watchRemoteQueue(target);
      return ok({ sessionId, sessionEpoch, disposition: admission.disposition, durability: admission.durability,
        receiptId: admission.receipt.receiptId, turnId: admission.receipt.turnId });
    }
    case "pin_workspace":
      if (typeof args.enabled !== "boolean" || !state.workspaces.some(w => w.path === workspaceKey)) return badArguments();
      state.setWorkspacePinned(workspaceKey, args.enabled);
      return get().workspaces.some(w => w.path === workspaceKey && !!w.pinned === args.enabled)
        ? ok({ pinned: args.enabled }) : notApplied();
    case "set_model": {
      const model = modelOptions(state.config).find(m => m.id === args.model_id);
      if (!model || !host.setActiveModel?.(target, model.id)) return badArguments();
      return modelOptions(get().config).some(m => m.active && m.id === model.id)
        ? ok({ modelId: model.id, appliesTo: "future_turns" }) : notApplied();
    }
    case "set_reasoning": {
      const model = projectReasoningControls(state.config).find(m => m.modelId === args.model_id);
      const mode = args.reasoning_mode as LocalReasoningMode | undefined;
      const effort = args.reasoning_effort as LocalReasoningEffort | OpenAiReasoningEffort | undefined;
      if (!model || (!mode && !effort) || !host.setReasoningControl) return badArguments();
      const supported = model.kind === "local" ? LOCAL_REASONING_EFFORTS
        : model.kind === "openai_responses" ? RESPONSES_REASONING_EFFORTS : KIMI_REASONING_EFFORTS;
      if ((mode && (model.kind !== "local" || !LOCAL_REASONING_MODES.has(mode))) ||
          (effort && !supported.has(effort)) || (mode === "auto" && effort && effort !== "auto")) return badArguments();
      host.setReasoningControl(target, { modelId: model.modelId, reasoningMode: mode, reasoningEffort: effort });
      const applied = projectReasoningControls(get().config).find(m => m.modelId === model.modelId);
      return applied && (!mode || (applied.kind === "local" && applied.reasoningMode === mode)) && (!effort || applied.reasoningEffort === effort)
        ? ok({ model: applied, appliesTo: "future_turns" }) : notApplied();
    }
    case "set_preference": {
      const key = args.preference as keyof typeof MAIN_PREFERENCES;
      if (key === "language" || key === "themeMode") {
        state.setConfig(previous => ({ ...previous, [key]: args.value }));
        if (get().config[key] !== args.value) return notApplied();
      } else {
        host.setComposerPreference(target, key, Boolean(args.value));
        if (readRemoteSessionState(selection)?.[key] !== args.value) return notApplied();
      }
      return ok({ preference: key, value: args.value });
    }
    case "set_skill": {
      const skill = state.skills.find(item => item.id === args.skill_id);
      if (!skill || typeof args.enabled !== "boolean") return badArguments();
      if (skill.active !== args.enabled) state.toggleSkill(skill.id);
      return get().skills.some(item => item.id === skill.id && item.active === args.enabled)
        ? ok({ skillId: skill.id, enabled: args.enabled }) : notApplied();
    }
    case "refresh_skills": {
      const sources = Object.keys(state.externalSkillSources).filter(source => isExternalSkillSourceEnabled(state.externalSkillSources, source));
      const workspace = owner.currentWorkspace || "";
      const entries = sources.length ? await discoverPersonalAgentSkills(workspace || undefined, sources) : [];
      if (!expected() || get().externalSkillSources !== state.externalSkillSources) return staleTarget();
      const visible = entries.filter(entry => !isInternalSystemSkillPath(entry.entryPath) &&
        isExternalSkillSourceEnabled(state.externalSkillSources, entry.platformSource));
      publishSkillDiscovery({ workspace, sources: state.externalSkillSources, entries: visible });
      const selections = get().externalSkillSelections;
      const available = visible.filter(s => !s.pathUnavailable).map(s => ({
        name: parseSkillDocument(s.content, s.basePath.split(/[\\/]/).pop() || "", "").name,
        source: s.platformSource, scope: s.scope,
        mode: resolveExternalSkillMode(s.scope === "workspace" ? selections.filter(x => x.workspaceScope !== null) : selections,
          s.entryPath, workspace) ?? directInvocationMode(s, workspace),
      }));
      return ok({ available });
    }
    case "connect_mcp":
    case "disconnect_mcp":
    case "refresh_mcp": {
      const servers = state.mcpServers;
      const single = operation !== "refresh_mcp";
      const matches = servers.filter(s => s.name === args.server);
      if (single && matches.length !== 1) return badArguments();
      const selected = single ? matches[0] : undefined;
      const update = (enabled: boolean) => state.setMcpServers(
        servers.map(s => s === selected ? { ...s, enabled } : s), { deferDiscovery: true });
      if (selected && operation === "disconnect_mcp") {
        update(false);
        return get().mcpServers.some(s => s.name === selected.name && s.enabled === false) &&
          !get().mcpDiscoveredTools.some(tool => getMcpToolOrigin(tool)?.serverName === selected.name)
          ? ok({ server: selected.name, enabled: false }) : notApplied();
      }
      if (selected?.type === "stdio" && !isStdioServerApproved(selected)) {
        return failure("APPROVAL_REQUIRED", "Approve the exact configured command in MCP settings first.");
      }
      const snapshot = state.mcpDiscoveredTools;
      const result = await discoverAllMcpTools(selected ? [{ ...selected, enabled: true }] : servers,
        { forceRefresh: true, logFailures: false });
      if (!current() || get().mcpServers !== servers || get().mcpDiscoveredTools !== snapshot) return staleTarget();
      const connections = result.serverStatuses.map(({ serverName, status, category, toolCount }) =>
        ({ serverName, status, category, toolCount }));
      if (selected) {
        if (!connections.some(s => s.serverName === selected.name && s.status === "connected")) {
          return { ...failure("CONNECTION_FAILED", "The configured server did not connect."), connections };
        }
        if (selected.enabled === false) update(true);
        const retained = snapshot.filter(tool => {
          const origin = getMcpToolOrigin(tool);
          return origin ? origin.serverName !== selected.name :
            getMcpToolServerUrl(tool, state.mcpToolServerMap) !== selected.url;
        });
        get().setMcpDiscoveredTools([...retained, ...result.tools], { ...state.mcpToolServerMap, ...result.toolServerMap });
        return ok({ server: selected.name, enabled: true, connections });
      }
      get().setMcpDiscoveredTools(result.tools, result.toolServerMap);
      if (result.serverStatuses.some(s => s.enabled && s.status !== "connected")) {
        return { ...failure("INCOMPLETE_DISCOVERY", "Some enabled servers were unavailable."), connections };
      }
      return ok({ connections });
    }
    case "open_canvas":
    case "show_panel":
    case "open_file": {
      if (!active()) return requireActive();
      if (operation === "open_file") {
        const path = String(args.path || "");
        if (!path || !owner.currentWorkspace || /[\\:\x00-\x1f]/.test(path) || path.split("/").some(s => !s || s === "." || s === "..")) return badArguments();
        await state.openFileViewer(path, workspaceKey, args.line as number | undefined);
        return active() && get().fileViewerPath === path && !get().fileViewerError && get().showFilePanel ? ok({ path }) : notApplied();
      }
      const panel = operation === "open_canvas" ? "canvas" : args.panel;
      if (panel !== "canvas" && !mainPanels(!!owner.currentWorkspace).includes(String(panel))) return badArguments();
      let shown = false;
      if (panel === "main" || panel === "canvas" || panel === "knowledge") {
        shown = workbenchSurface()?.show(panel) === true;
      } else if (panel === "settings") {
        state.setIsSettingsOpen(true);
        shown = get().isSettingsOpen;
      } else if (panel === "skills") {
        state.setIsSkillsOpen(true);
        shown = get().isSkillsOpen;
      } else if (panel === "files") {
        state.openFileTreePanel();
        shown = get().showFilePanel && !get().fileViewerPath;
      } else if (panel === "plan") {
        await state.openPlanWorkspacePanel();
        shown = get().rightPanelTab === panel && get().showPlanPanel;
      } else if (panel === "terminal" || panel === "diff" || panel === "subagents") {
        state.openRightPanelTab(panel);
        const view = get();
        shown = view.rightPanelTab === panel &&
          (panel === "terminal" ? view.showTerminal : panel === "diff" ? view.showDiff : true);
      }
      return shown && active() ? ok({ panel }) : notApplied();
    }
  }
}
