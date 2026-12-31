import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useAppStore } from "./useAppStore";
import { parseSessionRuntimeKey, resolveSessionWorkspaceKey } from "../lib/sessionTypes";
import { subscribeTurnProviderUsage } from "../lib/providerTokenUsage";
import { subscribeWorkspaceEngineManual } from "../lib/engineManualBinding";
import {
  ensureOmlxReasoningCapabilities,
  subscribeOmlxReasoningCapabilities,
} from "../lib/omlxReasoningCapabilities";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import { subscribeSubagentLiveProgress } from "../lib/subagentLiveProgress";
import { projectRemoteCapsule } from "../lib/remoteControl/capsule";
import { RemoteCommandBridge, sameRemoteSession } from "../lib/remoteControl/bridge";
import { extractDiffDetailForTask } from "../lib/remoteControl/projector";
import { RemoteStream } from "../lib/remoteControl/stream";
import { RemoteFrameAssembler } from "../lib/remoteControl/framing";
import { RemoteNotifications } from "../lib/remoteControl/notifications";
import {
  REMOTE_STREAM_THROTTLE_MS,
  type RemoteAppDesktopToPhone,
  type RemoteAppPhoneToDesktop,
} from "../lib/remoteControl/protocol";
import { isRemoteWorkspaceAllowed, remoteAccessRevision, subscribeRemoteAccess } from "./remoteAccess";
import {
  createRemoteSessionHost, readProjectableState, readRemoteSessionState, readRemoteTranscript, remoteSessionActions,
  type RemoteSessionSelection, type RemoteSessionCallbacks,
} from "./remoteSessionHost";
import { checkWorkbenchAccess, isWorkbenchMutation, runRemoteWorkbench } from "./remoteWorkbench";

export type { RemoteSessionCallbacks } from "./remoteSessionHost";

export function mountRemoteControlController(callbacks: RemoteSessionCallbacks): () => void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return () => {};

  let disposed = false;
  let enabled: boolean | undefined;
  const unlisteners: UnlistenFn[] = [];
  const notifications = new Map<number, RemoteSessionSelection>();
  let pushSeq = Date.now();
  const tracker = new RemoteNotifications((event, sessionKey, toolName) => {
    const selection = parseSessionRuntimeKey(sessionKey);
    if (!selection || !isRemoteWorkspaceAllowed(selection.workspaceKey)) return;
    const seq = ++pushSeq;
    notifications.set(seq, selection);
    if (notifications.size > 256) notifications.delete(notifications.keys().next().value!);
    void invoke("remote_control_trigger_push", { event, seq, toolName: toolName ?? null }).catch(() => {});
  });

  function observeRuns() {
    const state = useAppStore.getState();
    const key = state.getCurrentSessionKey();
    if (key) tracker.observe(key, state);
    for (const item of getCapsuleLiveActivitySnapshot()) {
      tracker.observeSystemPermission(item, () => {
        const selection = parseSessionRuntimeKey(item.run.sessionKey);
        const session = selection && readRemoteSessionState(selection);
        if (!session || session.planLifecycle.sessionEpoch !== item.run.sessionEpoch) return false;
        return !!projectRemoteCapsule(session, "en", item.key)?.systemPermission;
      });
    }
    for (const [id, runtime] of Object.entries(state.runtimeBySessionKey)) {
      if (id !== key && (runtime.harnessRunMarker || runtime.isGenerating || runtime.activeActionRequest)) {
        tracker.observe(id, runtime);
      }
    }
  }

  function createPeer(phoneId: string) {
    let selection: RemoteSessionSelection | null = null;
    let connected = false;
    let generation = 0;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = 0;
    let commands = Promise.resolve();
    const input = new RemoteFrameAssembler();
    const stream = new RemoteStream(payload =>
      invoke<number>("remote_control_send_payload", { payload, targetPhoneId: phoneId }));
    type Receipt = Extract<RemoteAppDesktopToPhone, { type: "workbench_result" }>;
    const results = new Map<string, { revision: number; reply: Receipt }>();
    const select = (next: RemoteSessionSelection) => {
      selection = next;
      stream.invalidate();
    };
    const read = () => {
      const state = readProjectableState(selection);
      if (!selection && state.currentSessionId && state.currentWorkspace) {
        selection = { workspaceKey: state.currentWorkspace, sessionId: state.currentSessionId };
      }
      return state;
    };
    const bridge = new RemoteCommandBridge(createRemoteSessionHost(() => selection, select, callbacks));

    function publish(force: boolean) {
      const revision = remoteAccessRevision();
      return stream.publish(read, force, state =>
        revision === remoteAccessRevision() && (!state.currentWorkspace || isRemoteWorkspaceAllowed(state.currentWorkspace))
      ).catch(() => false);
    }

    function schedule(force = false) {
      if (disposed || !connected || (!force && pending)) return;
      if (force) clearTimeout(timer);
      pending = true;
      timer = setTimeout(async () => {
        const token = generation;
        const sent = await publish(force || retry > 0);
        if (generation !== token || disposed || !connected) return;
        pending = false;
        if (!sent) {
          retry = Math.min(6, retry + 1);
          schedule();
        } else {
          retry = 0;
          if (dirty) schedule();
        }
      }, force ? 0 : REMOTE_STREAM_THROTTLE_MS * (1 << retry));
      dirty = false;
    }
    let dirty = false;
    function update() {
      if (pending) dirty = true;
      else schedule();
    }
    function presence(value: boolean) {
      if (connected === value) return;
      connected = value;
      generation++;
      clearTimeout(timer);
      pending = false;
      retry = 0;
      stream.invalidate();
      input.reset();
      if (value) {
        warmOmlxCapabilities();
        schedule(true);
      }
    }

    async function handle(cmd: Exclude<RemoteAppPhoneToDesktop, { type: "chunk" }>, token: number) {
      if (disposed || !connected || generation !== token) return;
      if (cmd.type === "request_snapshot") {
        const dest = cmd.notificationSeq && notifications.get(cmd.notificationSeq);
        if (dest && isRemoteWorkspaceAllowed(dest.workspaceKey) && readRemoteSessionState(dest)) select(dest);
        schedule(true);
        return;
      }
      if (cmd.type === "request_diff") {
        const state = read();
        const revision = remoteAccessRevision();
        const valid = () => generation === token && !disposed && revision === remoteAccessRevision() &&
          sameRemoteSession(read().sessionTarget, cmd.target);
        if (!sameRemoteSession(state.sessionTarget, cmd.target)) return schedule(true);
        let blocks = state.taskFlow;
        if (state.transcriptPartial && !blocks.some(b => b.id === cmd.taskId)) {
          const session = readRemoteSessionState(selection);
          if (session) blocks = await readRemoteTranscript(session).catch(() => []);
        }
        const diff = extractDiffDetailForTask(blocks, cmd.taskId, cmd.maxLines);
        await stream.send({ type: "diff_detail", target: cmd.target, taskId: cmd.taskId,
          ...(diff ? { ok: true, diff } : { ok: false, message: "Diff unavailable" }) }, valid);
        return;
      }
      const commandId = cmd.commandId;
      if (typeof commandId !== "string" || !commandId || commandId.length > 256) return;
      if (cmd.type === "workbench") {
        const revision = remoteAccessRevision();
        const valid = () => {
          if (disposed || !connected || token !== generation || revision !== remoteAccessRevision()) return false;
          const state = readRemoteSessionState(selection);
          return !!state && state.planLifecycle.sessionKey === cmd.target.sessionKey &&
            state.planLifecycle.sessionEpoch === cmd.target.sessionEpoch && resolveSessionWorkspaceKey(state.currentWorkspace) === cmd.target.workspaceKey;
        };
        if (!valid()) throw new Error("当前会话已变化，请刷新");
        checkWorkbenchAccess(cmd.target.workspaceKey, cmd.action);
        const key = JSON.stringify([cmd.target.sessionKey, cmd.target.sessionEpoch, cmd.action.kind, commandId]);
        const prior = results.get(key);
        if (prior && prior.revision !== revision) throw new Error("授权已变化，请核对操作状态");
        let reply = prior?.reply;
        if (!reply) {
          const sessionAction = cmd.action.kind === "revert" ||
            (cmd.action.kind === "agents" && Boolean(cmd.action.stopId || cmd.action.stopAll || cmd.action.clearEnded));
          const state = sessionAction ? remoteSessionActions(selection) : readRemoteSessionState(selection);
          if (!state) throw new Error("会话不可用");
          const result = await runRemoteWorkbench(cmd.target, cmd.action, state, valid, commandId);
          reply = { type: "workbench_result", commandId, ok: true, result };
          if (isWorkbenchMutation(cmd.action)) {
            const receipt: Receipt = JSON.stringify(result).length < 32_000 ? reply : {
              type: "workbench_result", commandId, ok: false, message: "操作已执行，请刷新后核对结果",
            };
            results.set(key, { revision, reply: receipt });
            if (results.size > 200) results.delete(results.keys().next().value!);
          }
        }
        if (!valid()) throw new Error("会话或权限已改变，请重新核对");
        checkWorkbenchAccess(cmd.target.workspaceKey, cmd.action);
        await stream.send(reply, valid);
        return;
      }
      const ack = await bridge.handleCommand(phoneId, cmd);
      if (disposed || !connected || generation !== token) return;
      // A tap followed by Send must use the newly selected value. Publish
      // before the acknowledgement unlocks the phone's composer.
      if (ack?.ok && (cmd.type === "set_composer_preference" || cmd.type === "set_auto_review" || cmd.type === "set_reasoning_control" || cmd.type === "set_active_model")) {
        const sent = await publish(false);
        if (disposed || !connected || generation !== token) return;
        if (!sent) schedule(true);
      }
      if (ack) await stream.send(ack);
      schedule(cmd.type === "switch_session" || cmd.type === "create_session" || !ack?.ok);
    }
    function receive(message: RemoteAppPhoneToDesktop) {
      if (enabled === false || disposed) return;
      if (!connected) presence(true);
      let cmd;
      try { cmd = input.accept(message); }
      catch { schedule(true); return; }
      if (!cmd) return;
      const token = generation;
      const failed = async (error: unknown) => {
        if (generation !== token || disposed) return;
        if ("commandId" in cmd) {
          const message = error instanceof Error ? error.message : String(error);
          await stream.send({ type: cmd.type === "workbench" ? "workbench_result" : "command_ack",
            commandId: cmd.commandId, ok: false, message: message.slice(0, 400) }).catch(() => false);
        }
        schedule(true);
      };
      // A read-only catalog fetch must not hold up stop or approval. Writes
      // stay ordered so the next instruction observes the selected manual.
      if (cmd.type === "workbench" && (cmd.action?.kind === "skillPicker" ||
          (cmd.action?.kind === "skills" && cmd.action.openPackageId && !isWorkbenchMutation(cmd.action)) ||
          (cmd.action?.kind === "engineManual" && !("presetId" in cmd.action)))) {
        void handle(cmd, token).catch(failed);
      } else {
        commands = commands.then(() => handle(cmd, token)).catch(failed);
      }
    }
    return { presence, receive, update, connected: () => connected };
  }

  const peers = new Map<string, ReturnType<typeof createPeer>>();
  function warmOmlxCapabilities() {
    const local = useAppStore.getState()?.config?.local;
    if (local?.provider === "OMLX" && local.endpoint?.trim()) {
      void ensureOmlxReasoningCapabilities(local.endpoint, local.apiKey);
    }
  }
  function getPeer(id: string) {
    if (!peers.has(id)) peers.set(id, createPeer(id));
    return peers.get(id)!;
  }
  let flush: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    if (disposed || enabled === false || flush !== undefined) return;
    flush = setTimeout(() => {
      flush = undefined;
      if (disposed || enabled === false) return;
      observeRuns();
      if (Array.from(peers.values()).some(peer => peer.connected())) warmOmlxCapabilities();
      peers.forEach(peer => peer.update());
    }, 0);
  };
  const unsubscribe = useAppStore.subscribe(update);
  const unsubscribeUsage = subscribeTurnProviderUsage(update);
  const unsubscribeManual = subscribeWorkspaceEngineManual(update);
  const unsubscribeCapsule = subscribeCapsuleLiveActivity(update);
  const unsubscribeSubagentLive = subscribeSubagentLiveProgress(update);
  const unsubscribeOmlxCapabilities = subscribeOmlxReasoningCapabilities(update);
  const unwatch = subscribeRemoteAccess(update);
  void (async () => {
    const setEnabled = (value: boolean) => {
      if (enabled === value) return;
      enabled = value;
      if (value) update();
      else {
        peers.forEach(peer => peer.presence(false));
        peers.clear();
        notifications.clear();
        tracker.reset();
      }
    };
    const syncPeers = (ids: string[]) => {
      if (enabled === false || disposed) return;
      const online = new Set(ids);
      for (const id of online) getPeer(id).presence(true);
      peers.forEach((peer, id) => { if (!online.has(id)) peer.presence(false); });
      if (peers.size > 32) for (const [id, peer] of peers) {
        if (!peer.connected()) peers.delete(id);
        if (peers.size <= 32) break;
      }
    };
    const presence = await listen<{ onlinePhoneIds?: string[] }>("remote-control-presence",
      event => syncPeers(event.payload?.onlinePhoneIds ?? []));
    if (disposed) return presence();
    unlisteners.push(presence);
    const command = await listen<{ phoneId: string; payload: RemoteAppPhoneToDesktop }>(
      "remote-control-command", event => {
        const { phoneId, payload } = event.payload || {};
        if (phoneId && payload && typeof payload === "object") getPeer(phoneId).receive(payload);
      });
    if (disposed) return command();
    unlisteners.push(command);
    type HostStatus = { enabled: boolean; onlinePhoneIds?: string[] };
    const applyStatus = (value: HostStatus) => {
      if (disposed || typeof value?.enabled !== "boolean") return;
      setEnabled(value.enabled);
      // An already-running host need not emit another peer_presence when a
      // webview reattaches. Seed streams from its filtered device list too.
      if (value.enabled && value.onlinePhoneIds) syncPeers(value.onlinePhoneIds);
    };
    const status = await listen<HostStatus>("remote-control-status", event => applyStatus(event.payload));
    if (disposed) return status();
    unlisteners.push(status);
    await invoke("remote_control_start_if_enabled");
    if (enabled === undefined && !disposed) {
      const initial = await invoke<HostStatus>("remote_control_get_state");
      if (enabled === undefined) applyStatus(initial);
    }
  })().catch(() => {});
  return () => {
    disposed = true;
    clearTimeout(flush);
    unsubscribe();
    unsubscribeUsage();
    unsubscribeManual();
    unsubscribeCapsule();
    unsubscribeSubagentLive();
    unsubscribeOmlxCapabilities();
    unwatch();
    peers.forEach(peer => peer.presence(false));
    unlisteners.forEach(unlisten => unlisten());
  };
}
