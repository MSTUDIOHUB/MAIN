import { useEffect, useRef, useState } from "react";
import "../../src/components/ExecutionCapsule.css";
import {
  IconClose, IconColumns, IconDiff, IconFolder, IconFocusView, IconLogoM, IconNote,
  IconPhone, IconPlus, IconSearch, IconShield, IconSubagent,
} from "../../src/components/Icons";
import { WorkbenchSurfaceSwitcher } from "../../src/components/WorkbenchSurfaceSwitcher";
import { Sidebar, sidebarTools } from "./Sidebar";
import { useTheme, type MobileThemeController } from "./useTheme";
import { MobileThemeSettings, ThemeModeSelect } from "./MobileThemeSettings";
import { iconLabel } from "./iconLabel";
import { ApprovalDock } from "./ApprovalDock";
import { ExecutionCapsule } from "./ExecutionCapsule";
import { PairingGuide } from "./PairingGuide";
import { isDirectLan } from "./transport";
import { Composer, useDrafts } from "./Composer";
import { Timeline, DiffPanel, PlanPanel, useThreadHistory } from "./Timeline";
import { SubagentsPane } from "./SubagentsPane";
import { clearWorkbenchViews, WorkbenchTools, type WorkbenchTab } from "./WorkbenchTools";
import { ownerKey, useRemoteSession } from "./useRemoteSession";
import { usePanels, type Layout } from "./usePanels";
import { isIosSafariWithoutStandalone, registerWebPush, type ConnectionState } from "./wsClient";
import type { RemoteSnapshotPayload, RemoteTaskBlock } from "./protocol";

const states: Record<ConnectionState | "syncing", [string, string]> = {
  connected: ["已加密连接", "Encrypted"],
  syncing: ["等待电脑同步", "Waiting for desktop"],
  connecting: ["正在连接…", "Connecting…"],
  pairing: ["正在配对…", "Pairing…"],
  reconnecting: ["断线重连中…", "Reconnecting…"],
  desktop_offline: ["电脑端离线", "Host offline"],
  revoked: ["设备已移除", "Device removed"],
  replaced: ["本页连接已暂停", "Active in another tab"],
  error: ["连接异常", "Connection failed"],
  pair_retry: ["配对中断", "Pairing interrupted"],
  rescan: ["请重新扫码", "Scan again"],
  unpaired: ["未配对", "Not paired"],
};

type Remote = ReturnType<typeof useRemoteSession>;
type Panels = ReturnType<typeof usePanels>;
type Tab = Exclude<WorkbenchTab, "files"> | "plan" | "diff";
const tools = [
  ["plan", "计划", "Plan", IconNote], ["agents", "子智能体", "Agents", IconSubagent],
  ["files", "文件", "Files", IconFolder],
  ["diff", "Diff", "Diff", IconDiff],
] as const;
const sidebarAndTopTabs: WorkbenchTab[] = sidebarTools.map(([id]) => id);
type Theme = MobileThemeController;

function ConnectionDialog({ remote, panels, preference, close }: { preference: Theme; remote: Remote; panels: Panels; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [pushMessage, setPushMessage] = useState("");
  const [pending, setPending] = useState(false);
  const zh = remote.snapshot?.language !== "en";
  const { creds } = remote;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  async function enablePush() {
    if (!creds) return;
    setPending(true);
    try {
      setPushMessage((await registerWebPush(creds)).message);
    } catch {
      setPushMessage(zh ? "未能开启通知，请检查网络与浏览器权限。" : "Check your network and notification permissions.");
    } finally {
      setPending(false);
    }
  }
  return <dialog className="settings-dialog" ref={ref} onCancel={close}>
    <div className="dialog-body">
      <div className="tool-head">
        <strong>{zh ? "连接与通知" : "Connection & notifications"}</strong>
        <button onClick={close}>{zh ? "关闭" : "Close"}</button>
      </div>
      <div className="muted">{creds?.relayOrigin} · {states[remote.state][zh ? 0 : 1]}</div>
      {remote.lastSync && <div className="muted">{zh ? "最后同步" : "Last synced"} {remote.lastSync.toLocaleString()}</div>}
      <MobileThemeSettings preference={preference} zh={zh} variant="dialog" />
      <label>{zh ? "本页布局" : "Web layout"}
        <select value={panels.layout} onChange={e => panels.setLayout(e.target.value as Layout)}>
          <option value="auto">{zh ? "自动" : "Auto"}</option>
          <option value="full">{zh ? "紧凑多栏" : "Compact columns"}</option>
          <option value="focus">{zh ? "专注当前面板" : "Focus"}</option>
        </select>
      </label>
      <button className="btn" onClick={panels.reset}>{zh ? "恢复默认栏宽" : "Reset column widths"}</button>
      <button className="btn" onClick={() => { remote.reconnect(); close(); }}>
        {remote.state === "replaced" ? (zh ? "接管连接" : "Take over") : (zh ? "立即重新连接" : "Reconnect")}
      </button>
      {isDirectLan ? <div className="muted">{zh
        ? "当前通过局域网直连电脑，请保持在同一网络。直连不支持 Web Push。"
        : "Direct LAN connection. Stay on the same network. Web Push is unavailable."}</div> : <>
        <button className="btn" disabled={pending || !creds} onClick={() => void enablePush()}>
          {zh ? "开启锁屏通知（Web Push）" : "Enable Web Push"}
        </button>
        {isIosSafariWithoutStandalone() && <div className="muted">iOS Safari 请通过「分享 → 添加到主屏幕」打开后开启锁屏通知。</div>}
        {pushMessage && <div role="status">{pushMessage}</div>}
      </>}
      <button className="btn danger" onClick={() => {
        if (confirm(zh ? "清除此浏览器的配对信息？" : "Clear this browser’s pairing?")) {
          close();
          void remote.disconnect();
        }
      }}>{zh ? "断开并清除本机配对" : "Forget this device"}</button>
    </div>
  </dialog>;
}

function Workspace({ remote, snapshot, panels, preference, showConnections }: { showConnections: () => void; remote: Remote; snapshot: RemoteSnapshotPayload; panels: Panels; preference: Theme }) {
  const { send, connected, sending, request, notify } = remote;
  const { sessionTarget: target, workspace } = snapshot;
  const req = snapshot.activeActionRequest?.status === "pending" ? snapshot.activeActionRequest : snapshot.pendingRunDecision;
  const key = ownerKey(target);
  const zh = snapshot.language === "zh";
  const disabled = !connected || sending;
  const [tab, setTab] = useState<Tab>(req?.kind === "plan_review" ? "plan" : "diff");
  const surfaceTrigger = useRef<HTMLButtonElement>(null);
  const globalChat = !!workspace.global;
  const [selectedDiff, setSelectedDiff] = useState<{ owner: string; id: number }>();
  const [reverting, setReverting] = useState(false);
  const [visited, setVisited] = useState<{ key: string; tabs: WorkbenchTab[] }>({ key, tabs: [] });
  const [agentLink, setAgentLink] = useState<{ key: string; turnId?: string }>();
  const drafts = useDrafts(snapshot);
  const history = useThreadHistory(snapshot, remote);
  function renderTool(id: WorkbenchTab) {
    const required = id === "files" || id === "canvas" || id === "git" ? "files"
      : id === "skills" || id === "knowledge" ? "library" : null;
    if (required && snapshot.capabilities && !snapshot.capabilities.includes(required)) {
      return <div className="rw-panel" role="status">{zh
        ? "当前电脑端未开放此功能，请更新桌面端 MAIN。"
        : "Update MAIN on the computer to use this feature."}</div>;
    }
    return <WorkbenchTools key={key} tab={id} fileLink={id === "files" && fileLink?.key === key ? fileLink : undefined}
      agentLink={id === "agents" && agentLink?.key === key ? agentLink : undefined}
      {...{ snapshot, request, connected, preference, onReference }} onKnowledge={globalChat ? undefined : onKnowledge} />;
  }
  const active = (id: Tab) => panels.tools && tab === id;
  function open(id: Tab | "files", turnId?: string) {
    if (id === "files") {
      panels.choose("files");
      return;
    }
    if (id === "agents") setAgentLink({ key, turnId });
    if (id !== "plan" && id !== "diff" && !(id === "agents" && snapshot.subagents !== undefined)) {
      const previous = visited.key === key ? visited.tabs : [];
      if (!previous.includes(id)) setVisited({ key, tabs: [...previous, id] });
    }
    setTab(id);
    panels.choose("tools");
  }
  const onReference = (path: string) => {
    drafts.reference(path);
    panels.choose("chat");
  };
  const onKnowledge = (kbId: string, indexRevision: string, name: string) => {
    drafts.addKnowledge(kbId, indexRevision, name);
    panels.choose("chat");
  };
  const setDiff = (id: number) => setSelectedDiff({ owner: key, id });
  async function revert(block: RemoteTaskBlock) {
    const path = block.diff?.path;
    if (!path || reverting || !confirm(zh ? `确认回退此处对 ${path} 的变更？` : `Revert this change to ${path}?`)) return;
    setReverting(true);
    try {
      const result = await request({ kind: "revert", taskId: block.id, turnId: block.turnId, path });
      if (result.kind !== "revert") throw new Error(zh ? "未收到回退结果" : "Missing revert result");
      notify(result.message);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    } finally {
      setReverting(false);
    }
  }

  const [search, setSearch] = useState<{ key: string; text: string }>();
  const searching = search?.key === key;
  const [fileLink, setFileLink] = useState<{ key: string; path: string }>();
  const onOpenFile = !globalChat && target && (!snapshot.capabilities || snapshot.capabilities.includes("files"))
    ? (path: string) => { setFileLink({ key, path }); open("files"); } : undefined;
  const models = snapshot.models || [];
  const activeModel = models.find(m => m.active);
  const { draft, edit } = drafts;
  const selectedModelId = draft.modelId || activeModel?.id || "";
  const toggle = (id: Tab | "files") => {
    if (id === "files" && panels.files) panels.closeFiles();
    else if (id !== "files" && active(id)) panels.closeTools();
    else open(id);
  };
  const canvasMode = tab === "canvas" && panels.toolsSelected;
  // Selecting an already active view must leave it open.
  const surfaceSwitcher = <WorkbenchSurfaceSwitcher key={workspace.path} triggerRef={surfaceTrigger}
    zh={zh} canvas={canvasMode}
    onSelect={!globalChat && workspace.available ? canvas => {
      if (canvas) open("canvas");
      else if (canvasMode) panels.closeTools();
      else panels.choose("chat");
    } : undefined} />;
  const toggleSearch = () => setSearch(searching ? undefined : { key, text: "" });
  const title = [...tools, ...sidebarTools].find(t => t[0] === tab)?.[zh ? 1 : 2];
  const selectDiff = (id: number) => { setDiff(id); open("diff"); };
  const showPlan = !!target && (req?.kind === "plan_review" || snapshot.planArtifacts.length > 0);
  const pendingButton = !panels.chat && req?.status === "pending" &&
    <button className="pending-button" {...iconLabel(zh ? "返回待确认的对话" : "Review pending request")}
      onClick={() => panels.choose("chat")}><IconShield className="icon" /></button>;
  const focusButton = <button {...iconLabel(panels.focused ? (zh ? "恢复布局" : "Restore") : (zh ? "专注" : "Focus"))}
    aria-pressed={panels.focused} onClick={panels.toggleFocus}>
    <IconFocusView className="icon" />
  </button>;
  // WebKit does not necessarily focus toolbar buttons on tap. Listen outside
  // the panes so Escape also works when the document body keeps focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "f" && panels.chat) {
        e.preventDefault();
        setSearch({ key, text: search?.key === key ? search.text : "" });
        document.querySelector<HTMLInputElement>(".chat-search input")?.select();
      }
      if (e.key !== "Escape") return;
      if (panels.navOnly) panels.toggleNav();
      else if (searching && panels.chat) setSearch(undefined);
      else if (panels.files && (panels.focus === "files" || !panels.tools)) panels.closeFiles();
      else if (panels.tools) panels.closeTools();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panels, key, search, searching]);
  return (
    <div className="panes" ref={panels.root} style={{ gridTemplateColumns: panels.columns }}>
      <Sidebar snapshot={snapshot} hidden={!panels.nav} {...{ send, disabled, active, toggle, showConnections }}
        surfaceSwitcher={panels.nav && surfaceSwitcher}
        close={panels.toggleNav} showChat={() => panels.choose("chat")} />
      {panels.divider("nav", zh ? "项目栏宽度" : "Sidebar width")}
      <main className="chat pane" hidden={!panels.chat}
        onFocusCapture={() => panels.choose("chat")} onPointerDownCapture={() => panels.choose("chat")}>
        <header className="chat-head">
          {!panels.nav && <button ref={active("canvas") ? undefined : surfaceTrigger}
            {...iconLabel(zh ? "项目" : "Projects")} onClick={panels.toggleNav}><IconColumns className="icon" /></button>}
          <div className="model-control">
            <span className={"status-dot " + remote.state} title={states[remote.state][zh ? 0 : 1]} />
            {models.length ? <select aria-label={zh ? "模型" : "Model"} value={selectedModelId}
              disabled={disabled}
              onChange={e => {
                const nextId = e.target.value;
                if (!nextId || nextId === selectedModelId) return;
                if (!target) {
                  edit({ modelId: nextId === activeModel?.id ? undefined : nextId });
                  return;
                }
                edit({ modelId: nextId === activeModel?.id ? undefined : nextId });
                void send(commandId => ({ type: "set_active_model", commandId, target, modelId: nextId })).then(ack => {
                  if (ack?.ok) edit({ modelId: undefined });
                  else if (ack && ack.code !== "unknown_command") edit({ modelId: undefined });
                });
              }}>
              {draft.modelId && !models.some(m => m.id === draft.modelId) && <option disabled value={draft.modelId}>{zh ? "模型不可用" : "Unavailable"}</option>}
              {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select> : <span>{workspace.name || "MAIN"}</span>}
          </div>
          <div className="tool-strip" aria-label={zh ? "面板" : "Panels"}>
            {!target && workspace.available && <button disabled={disabled}
              {...iconLabel(zh ? "在此新建对话" : "Start a conversation here")}
              onClick={() => void send(commandId => ({ type: "create_session", commandId, workspaceKey: workspace.path }))}>
              <IconPlus className="icon" />
            </button>}
            {target && <button {...iconLabel(zh ? "搜索对话" : "Search chat")} aria-pressed={searching}
              onClick={toggleSearch}><IconSearch className="icon" /></button>}
            {tools.map(([id, cn, en, Icon]) => (id === "plan" ? showPlan : !globalChat) &&
              <button key={id} data-testid={"top-" + id + "-panel-button"} {...iconLabel(zh ? cn : en)}
                aria-pressed={id === "files" ? panels.files : active(id)}
                onClick={() => toggle(id)}><Icon className="icon" />{id === "plan" && <span>{zh ? cn : en}</span>}</button>)}
          </div>
        </header>
        {searching && <div className="chat-search">
          <input type="search" autoFocus value={search.text} aria-label={zh ? "搜索对话" : "Search chat"}
            placeholder={zh ? "搜索当前对话" : "Search this chat"} onChange={e => setSearch({ key, text: e.target.value })} />
          <button {...iconLabel(zh ? "关闭搜索" : "Close search")} onClick={toggleSearch}><IconClose className="icon" /></button>
        </div>}
        <Timeline key={key} snapshot={snapshot} history={history} disabled={disabled || !target}
          filter={searching ? search.text : ""} onOpenFile={onOpenFile} onAgents={turnId => open("agents", turnId)}
          onReuse={text => {
            drafts.edit(prev => ({ text: prev.text ? prev.text + "\n" + text : text }));
            panels.choose("chat");
          }}
          onFork={turnId => {
            if (target) void send(commandId => ({ type: "fork_session", commandId, target, turnId }));
          }} onDiff={selectDiff} />
        <ExecutionCapsule snapshot={snapshot} active={panels.chat} request={req}>
          {req?.status === "pending" && <ApprovalDock key={JSON.stringify(req.identity)}
            req={req} blocks={snapshot.blocks} send={send} language={snapshot.language} disabled={disabled || !panels.chat}
            stopTarget={snapshot.stopTarget} openDiff={req.kind === "tool_permission" ? () => selectDiff(req.identity.taskId) : undefined}
            openPlan={() => open("plan")} />}
        </ExecutionCapsule>
        <Composer snapshot={snapshot} values={drafts} disabled={disabled} send={send} notify={notify} request={request}
          openFiles={() => open("files")} openKnowledge={() => open("knowledge")} />
      </main>
      {panels.divider("files", zh ? "文件栏宽度" : "File panel width")}
      <aside className="file-pane pane" hidden={!panels.files}
        onPointerDownCapture={() => panels.choose("files")} onFocusCapture={() => panels.choose("files")}>
        <div className="pane-heading">
          <strong>{zh ? "项目文件" : "Files"}</strong>
          {pendingButton}
          {focusButton}
          <button onClick={panels.closeFiles} {...iconLabel(zh ? "关闭文件面板" : "Close files")}><IconClose className="icon" /></button>
        </div>
        {!globalChat && panels.filesOpen && <div className="tool-content">{renderTool("files")}</div>}
      </aside>
      {panels.divider("tools", zh ? "工具栏宽度" : "Tools width")}
      <aside className="tools-pane pane" hidden={!panels.tools}
        onPointerDownCapture={() => panels.choose("tools")} onFocusCapture={() => panels.choose("tools")}>
        <div className="pane-heading">
          {!panels.nav && active("canvas") && surfaceSwitcher}
          <strong>{title}</strong>
          {pendingButton}
          {focusButton}
          <button onClick={panels.closeTools} {...iconLabel(zh ? "关闭右侧面板" : "Close panel")}><IconClose className="icon" /></button>
        </div>
        <div className="tool-content" hidden={tab !== "plan"}><PlanPanel key={key} snapshot={snapshot} onOpenFile={onOpenFile} /></div>
        <div className="tool-content" hidden={tab !== "diff"}>
          <DiffPanel key={key} blocks={history.blocks} zh={zh} selected={selectedDiff?.owner === key ? selectedDiff.id : null}
            select={setDiff} fullDiffs={remote.fullDiffs} requestDiff={remote.requestDiff} connected={connected}
            reverting={reverting} onRevert={revert} />
        </div>
        <div className="tool-content" hidden={tab !== "agents"}>
          {snapshot.subagents !== undefined ? (
            <SubagentsPane
              key={key}
              snapshot={snapshot}
              agentLink={agentLink?.key === key ? agentLink : undefined}
              connected={connected}
              request={request}
              notify={notify}
              onOpenFile={onOpenFile}
              onClose={panels.closeTools}
            />
          ) : (
            visited.key === key && visited.tabs.includes("agents") && renderTool("agents")
          )}
        </div>
        {sidebarAndTopTabs.map(id => visited.key === key && visited.tabs.includes(id) &&
          <div className="tool-content" key={id} hidden={tab !== id}>{renderTool(id)}</div>)}
      </aside>
    </div>
  );
}

export default function App() {
  const remote = useRemoteSession();
  const panels = usePanels(ownerKey(remote.snapshot?.sessionTarget), !remote.snapshot?.workspace.global);
  const { state, message, snapshot, toast } = remote;
  const [settings, setSettings] = useState(false);
  useEffect(() => {
    if (state === "revoked" || state === "unpaired") { clearWorkbenchViews(); setSettings(false); }
  }, [state]);
  const preference = useTheme();
  const zh = snapshot?.language !== "en";
  const status = states[state][zh ? 0 : 1];
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    // Safari may overlay the soft keyboard without changing layout viewport units.
    function fit() {
      if (viewport!.scale === 1) document.documentElement.style.setProperty("--app-height", viewport!.height + "px");
      else document.documentElement.style.removeProperty("--app-height");
    }
    fit();
    viewport.addEventListener("resize", fit);
    return () => viewport.removeEventListener("resize", fit);
  }, []);
  const retry = state === "pair_retry" || state === "replaced" || (state === "error" && !!remote.creds) ||
    (state === "syncing" && !!message);
  return (
    <div className="app-shell">
      {!snapshot && <header className="topbar">
        <div className="brand"><IconLogoM className="icon" style={{}} />MAIN</div>
        <div className="status-line"><span className={`status-dot ${state}`} />{status}</div>
        <ThemeModeSelect preference={preference} zh={zh} compactLabel />
        {remote.creds && <button {...iconLabel(zh ? "连接与通知" : "Connections")} onClick={() => setSettings(true)}><IconPhone className="icon" /></button>}
      </header>}
      {(toast || message || snapshot?.pendingWarning || (snapshot && !remote.connected)) && <div className="banner" role="status">
        <span>{message || toast || snapshot?.pendingWarning || status}</span>
        {retry && <button className="icon-btn" onClick={remote.reconnect}>
          {state === "replaced" ? "接管连接" : state === "pair_retry" ? "重试配对" : "重新同步"}
        </button>}
      </div>}
      {snapshot
        ? <Workspace showConnections={() => setSettings(true)} remote={remote} snapshot={snapshot} panels={panels} preference={preference} />
        : state === "unpaired" || state === "revoked" || state === "rescan" ? <PairingGuide />
        : <main className="empty-state">
            <IconLogoM className="hero-logo" style={{}} />
            <h1>MAIN 网页工作台</h1>
            <p>{state === "syncing" && !message ? "正在同步桌面端状态…" : status}</p>
            {state === "error" && !remote.creds && <button className="btn" onClick={() => location.reload()}>刷新页面</button>}
          </main>}
      {settings && remote.creds && <ConnectionDialog preference={preference} remote={remote} panels={panels} close={() => setSettings(false)} />}
    </div>
  );
}
