import { useCallback, useEffect, useRef, useState } from "react";
import { randomCommandId } from "./crypto";
import type {
  RemoteAppDesktopToPhone, RemoteAppPhoneToDesktop, RemoteCommandAckPayload, RemoteDeltaPayload,
  RemoteDiffPreview, RemoteSessionTarget, RemoteSnapshotPayload, RemoteWorkbenchAction, RemoteWorkbenchResult,
} from "./protocol";
import { clearCredentials, loadCredentials, removeLegacy, saveCredentials, type PairedCredentials } from "./storage";
import { extractAndClearPairingHash, RemoteWsClient, type ConnectionState } from "./wsClient";

type Action = Extract<RemoteAppPhoneToDesktop, { commandId: string }>;
type Response = Extract<RemoteAppDesktopToPhone, { commandId: string }>;
type Pending = (response: Response | null) => void;
export type SendAction = (
  build: (id: string) => Exclude<Action, { type: "workbench" }>,
  id?: string,
) => Promise<RemoteCommandAckPayload | null>;

const actionErrors: Record<string, [string, string]> = {
  desktop_active: ["电脑正在查看此会话，请先在电脑上切换会话再删除。", "Switch away from this session on the host before deleting it."],
  session_target_mismatch: ["会话已变化，请核对最新状态后重试。", "Session changed. Check its new state and retry."],
  session_unavailable: ["会话不可用，请重新选择项目或会话。", "Select an available project or session."],
  collaboration_review_required: ["协作记录已变化，请重新检查删除范围。", "Review the updated session group before deleting."],
  session_busy: ["会话仍在运行或等待操作，请先处理当前任务。", "Finish the pending task before continuing."],
  model_unavailable: ["当前模型不可用，请重新选择。", "Select another available model."],
  knowledge_not_allowed: ["请在项目会话中引用知识库，并确认电脑端 MAIN 已更新。", "Attach knowledge in a project session with an updated MAIN host."],
  knowledge_stale: ["知识库已更新，请重新引用。", "The index changed. Attach the knowledge base again."],
  files_not_allowed: ["请检查当前项目和文件路径。", "Check the project and file paths."],
  persistence_failed: ["电脑端没有保存此次提交，请核实状态。", "The host could not persist this submission."],
};

function applyDelta(prev: RemoteSnapshotPayload, delta: RemoteDeltaPayload): RemoteSnapshotPayload {
  const { upsertBlocks, removedBlockIds, blockOrder, baseSeq: _, ...fields } = delta;
  const byId = new Map(prev.blocks.map(b => [b.id, b]));
  for (const id of removedBlockIds || []) byId.delete(id);
  for (const b of upsertBlocks || []) byId.set(b.id, b);
  const blocks = blockOrder ? blockOrder.flatMap(id => byId.get(id) ?? []) : [...byId.values()];
  return { ...prev, ...fields, type: "snapshot", blocks };
}

export function ownerKey(target?: RemoteSessionTarget | null) {
  return target ? JSON.stringify([target.workspaceKey, target.sessionKey, target.sessionEpoch]) : "";
}

export function useRemoteSession() {
  const clientRef = useRef<RemoteWsClient | null>(null);
  const [pairingAttempt, setPairingAttempt] = useState(0);
  const current = useRef<RemoteSnapshotPayload | null>(null);
  const [state, setState] = useState<ConnectionState>("connecting");
  const [message, setMessage] = useState("");
  const [creds, setCreds] = useState<PairedCredentials | null>(null);
  const [snapshot, setSnapshot] = useState<RemoteSnapshotPayload | null>(null);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [ready, setReady] = useState(false);
  const [fullDiffs, setFullDiffs] = useState<Record<number, RemoteDiffPreview>>({});
  const [toast, setToast] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const pending = useRef(new Map<string, Pending>());
  const syncTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const notify = useCallback((value: string) => {
    clearTimeout(toastTimer.current);
    setToast(value);
    toastTimer.current = setTimeout(() => setToast(""), 4800);
  }, []);
  const awaitSync = useCallback(() => {
    // Keep the last view read-only, but only a fresh snapshot can make it
    // interactive again. Sequence numbers can repeat after a host restart.
    current.current = null;
    setReady(false);
    setMessage("");
    clearTimeout(syncTimer.current);
    // Presence only means the relay sees both sockets. Retry a missing
    // baseline once on the same connection, never a user command.
    syncTimer.current = setTimeout(() => {
      void clientRef.current?.requestSnapshot();
      syncTimer.current = setTimeout(() => {
        setMessage("未收到电脑状态，请重新同步。若电脑端显示「需重新配对」，请扫描新二维码。");
      }, 8_000);
    }, 4_000);
  }, []);

  // Opening the QR URL in a tab already on the relay home page may only
  // change the fragment. Start a fresh client even after a previous unpair.
  useEffect(() => {
    if (!["unpaired", "rescan", "revoked", "pair_retry"].includes(state)
      && !(state === "connected" && !ready && message)) return;
    const checkPairing = () => {
      const params = new URLSearchParams(location.hash.slice(1));
      if (params.get("r") && params.get("t") && params.get("pk")) setPairingAttempt(n => n + 1);
    };
    window.addEventListener("hashchange", checkPairing);
    return () => window.removeEventListener("hashchange", checkPairing);
  }, [state, ready, message]);

  useEffect(() => {
    let alive = true;
    let phoneId: string | undefined;
    const inFlight = pending.current;
    const client = new RemoteWsClient({
      onState(next, reason) {
        if (!alive) return;
        clearTimeout(syncTimer.current);
        setState(next);
        setMessage(reason || "");
        if (next === "connected") awaitSync();
        else {
          setReady(false);
          for (const done of inFlight.values()) done(null);
        }
        if (next === "rescan" || next === "revoked") {
          current.current = null;
          setSnapshot(null);
          setLastSync(null);
          setFullDiffs({});
        }
        if (next === "revoked") {
          setCreds(null);
          void clearCredentials(phoneId).catch(() => setMessage("请在浏览器设置中清除本网站的数据。"));
        }
      },
      async onPaired(next) {
        await saveCredentials(next);
        if (!alive) return;
        phoneId = next.phoneId;
        setCreds(next);
        notify("配对成功");
      },
      onAppMessage(msg) {
        if (!alive) return;
        if (msg.type === "snapshot" || msg.type === "delta") {
          if (msg.type === "snapshot" && !Object.hasOwn(msg, "sessionTarget")) {
            clearTimeout(syncTimer.current);
            setReady(false);
            setMessage("电脑端版本不支持此工作台，请更新 MAIN 后重新同步。");
            return;
          }
          const prev = current.current;
          let next: RemoteSnapshotPayload;
          if (msg.type === "delta") {
            if (!prev) return; // Already waiting for the full snapshot.
            if (msg.baseSeq !== prev.seq) {
              awaitSync();
              void client.requestSnapshot();
              return;
            }
            next = applyDelta(prev, msg);
          } else {
            next = msg;
          }
          if (ownerKey(prev?.sessionTarget) !== ownerKey(next.sessionTarget)) setFullDiffs({});
          client.setLastSnapshotSeq(next.seq);
          current.current = next;
          clearTimeout(syncTimer.current);
          setSnapshot(next);
          setLastSync(new Date());
          setMessage("");
          setReady(true);
        } else if (msg.type === "diff_detail") {
          if (!msg.target || ownerKey(msg.target) !== ownerKey(current.current?.sessionTarget)) return;
          const diff = msg.diff;
          if (msg.ok && diff) setFullDiffs(prev => ({ ...prev, [msg.taskId]: diff }));
          else notify(msg.message || "无法加载更多 Diff");
        } else if (msg.type === "command_ack" || msg.type === "workbench_result") {
          inFlight.get(msg.commandId)?.(msg);
        }
      },
    });
    clientRef.current = client;

    // Do not consume a single-use pairing link during React's development-only
    // setup/cleanup probe. Remove the fragment before any asynchronous storage I/O.
    queueMicrotask(async () => {
      if (!alive) return;
      const pairing = extractAndClearPairingHash();
      if (pairing) {
        removeLegacy();
        client.connectWithPairing(pairing);
        return;
      }
      const url = new URL(location.href);
      if (url.searchParams.has("notification")) {
        client.openNotification(Number(url.searchParams.get("notification")));
        url.searchParams.delete("notification");
        history.replaceState(null, "", url.pathname + url.search);
      }
      try {
        const saved = await loadCredentials();
        if (!alive) return;
        if (saved) {
          phoneId = saved.phoneId;
          setCreds(saved);
          client.connectWithCredentials(saved);
        } else setState("unpaired");
      } catch {
        if (alive) {
          setState("error");
          setMessage("无法读取配对信息。请允许浏览器使用网站存储后刷新页面。");
        }
      }
    });
    const wake = () => client.setPageVisible(document.visibilityState === "visible");
    const hide = () => client.setPageVisible(false);
    const restore = (event: PageTransitionEvent) => { if (event.persisted) wake(); };
    if (document.hidden) hide();
    const notification = (event: MessageEvent) => {
      if (event.data?.type !== "main_remote_notification") return;
      client.openNotification(event.data.seq);
      wake();
    };
    navigator.serviceWorker?.addEventListener("message", notification);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    window.addEventListener("online", wake);
    return () => {
      alive = false;
      client.dispose();
      clientRef.current = null;
      for (const done of inFlight.values()) done(null);
      clearTimeout(syncTimer.current);
      clearTimeout(toastTimer.current);
      navigator.serviceWorker?.removeEventListener("message", notification);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("online", wake);
    };
  }, [awaitSync, notify, pairingAttempt]);

  const connected = state === "connected" && ready;
  const submit = useCallback((command: Action): Promise<Response | null> => {
    const client = clientRef.current;
    if (!client || !connected) return Promise.resolve(null);
    return new Promise(resolve => {
      const { commandId } = command;
      const finish: Pending = reply => {
        if (pending.current.get(commandId) !== finish) return;
        pending.current.delete(commandId);
        clearTimeout(timer);
        resolve(reply);
      };
      const timer = setTimeout(() => finish(null), command.type === "workbench" ? 60_000 : 20_000);
      pending.current.set(commandId, finish);
      void client.sendCommand(command).then(sent => {
        if (!sent) finish(null);
      });
    });
  }, [connected]);

  const send = useCallback<SendAction>(async (build, id = randomCommandId()) => {
    if (!connected) return null;
    const command = build(id);
    // Opening a read-only preview cannot delay Stop or a pending decision.
    if (command.type === "session_collaboration" && command.action === "preview") {
      const result = await submit(command);
      return result?.type === "command_ack" ? result : null;
    }
    if (busy.current) return null;
    busy.current = true;
    setSending(true);
    try {
      const result = await submit(command);
      if (!result) notify("未收到回执，请核对最新状态后重试。");
      else if (!result.ok) {
        const code = "code" in result && result.code;
        const help = code && actionErrors[code]?.[current.current?.language === "en" ? 1 : 0];
        notify(help || result.message || "操作未执行，请检查目标会话。");
      } else setToast("");
      return result?.type === "command_ack" ? result : null;
    } finally {
      busy.current = false;
      setSending(false);
    }
  }, [submit, connected, notify]);

  const key = ownerKey(snapshot?.sessionTarget);
  const request = useCallback(async (action: RemoteWorkbenchAction): Promise<RemoteWorkbenchResult> => {
    const target = current.current?.sessionTarget;
    if (!target || ownerKey(target) !== key) throw new Error("会话已更改");
    const response = await submit({ type: "workbench", action, target, commandId: randomCommandId() });
    if (ownerKey(current.current?.sessionTarget) !== key) throw new Error("会话已更改");
    if (!response) throw new Error("未收到回执，请核对最新状态。");
    if (response.type !== "workbench_result" || !response.ok || !response.result) {
      throw new Error(response.message || "请求未完成");
    }
    return response.result;
  }, [key, submit]);

  async function disconnect() {
    clientRef.current?.dispose();
    clearTimeout(syncTimer.current);
    current.current = null;
    for (const done of pending.current.values()) done(null);
    setSnapshot(null);
    setFullDiffs({});
    setCreds(null);
    setReady(false);
    setMessage("");
    setState("unpaired");
    try {
      await clearCredentials(creds?.phoneId);
    } catch {
      setMessage("无法清除本机配对信息，请在浏览器设置中清除本网站的数据。");
    }
  }

  function reconnect() {
    if (state === "connected") awaitSync();
    clientRef.current?.reconnectNow(true);
  }

  async function requestDiff(taskId: number) {
    const target = snapshot?.sessionTarget;
    if (target && !await clientRef.current?.sendCommand({ type: "request_diff", taskId, target })) {
      notify("当前无法加载更多 Diff，请检查连接。");
    }
  }

  return {
    state: state === "connected" && !ready ? "syncing" as const : state,
    message, connected, creds, snapshot, lastSync, sending, fullDiffs, toast,
    notify, reconnect, disconnect, send, request, requestDiff,
  };
}
