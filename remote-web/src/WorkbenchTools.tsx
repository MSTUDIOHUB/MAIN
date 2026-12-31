import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RemoteSnapshotPayload, RemoteWorkbenchAction, RemoteWorkbenchResult } from "./protocol";
import type { RemoteNote, RemotePackageSkill } from "../../src/lib/remoteControl/workbench";
import {
  IconArrowUp, IconAt, IconChevronDown, IconFile, IconFolder, IconFolderOpen,
  IconGitBranch, IconGitCommit, IconGitPush, IconNote, IconPlus, IconRefresh, IconSave,
  IconStop, IconTrash, IconZap,
} from "../../src/components/Icons";
import { FilePreview } from "./FilePreview";
import { MobileThemeSettings } from "./MobileThemeSettings";
import { ToolButton } from "./ToolButton";
import { useBoardNavigation } from "./useBoardNavigation";
import type { MobileThemeController } from "./useTheme";
import "./workbench-tools.css";

export type WorkbenchTab = "files" | "git" | "agents" | "canvas" | "skills" | "knowledge" | "settings";

interface Props {
  tab: WorkbenchTab;
  fileLink?: { path: string };
  agentLink?: { turnId?: string };
  snapshot: RemoteSnapshotPayload;
  connected: boolean;
  preference: MobileThemeController;
  request: (action: RemoteWorkbenchAction) => Promise<RemoteWorkbenchResult>;
  onReference?: (path: string) => void;
  onKnowledge?: (kbId: string, indexRevision: string, name: string) => void;
}

type Board = NonNullable<Extract<RemoteWorkbenchResult, { kind: "canvas" }>["board"]>;
interface View {
  current?: RemoteWorkbenchAction;
  openedLink?: Props["fileLink"];
  scroll: number;
  gitText?: string;
  board?: Board;
  selected?: string;
  zoom?: number;
}
const views = new Map<string, View>();
export function clearWorkbenchViews() { views.clear(); }
function start(tab: WorkbenchTab): RemoteWorkbenchAction {
  if (tab === "files") return { kind: "list", path: "." };
  if (tab === "git") return { kind: "git", operation: "status" };
  return { kind: tab } as RemoteWorkbenchAction;
}

function PackageSkills({ entries, enabled, locked, zh, change }: {
  entries: RemotePackageSkill[]; enabled: boolean; locked: boolean; zh: boolean;
  change: (reference: string, mode: RemotePackageSkill["mode"] | null) => void;
}) {
  const [expanded, setExpanded] = useState<number | null>(null);
  if (!entries.length) return <p>{zh ? "无法读取技能" : "Skills unavailable"}</p>;
  return <div className="rw-package-entries">
    {entries.map((entry, index) => <div key={index}>
      <div className="rw-package-row">
        <button type="button" aria-expanded={expanded === index} onClick={() => setExpanded(expanded === index ? null : index)}>
          <IconChevronDown className="icon" aria-hidden="true" />{entry.name}
        </button>
        {entry.unavailable ? <small>{zh ? "技能不可用" : "Unavailable"}</small> :
          <select aria-label={entry.name + (zh ? ": 使用方式" : ": Invocation")} disabled={locked || !enabled} value={entry.mode}
            onChange={e => change(entry.reference, e.target.value as RemotePackageSkill["mode"])}>
            <option value="auto" disabled={!entry.authorAllowsAuto}>{zh ? "自动匹配" : "Automatic"}</option>
            <option value="manual">{zh ? "仅手动调用" : "Manual only"}</option>
            <option value="disabled">{zh ? "已停用" : "Disabled"}</option>
          </select>}
      </div>
      {expanded === index && <div className="rw-package-detail">
        <p>{entry.description || (zh ? "暂无简介" : "No description")}</p>
        {!entry.unavailable && !entry.authorAllowsAuto && <p>{zh ? "作者仅允许手动调用，可用 $ 选择此技能。" : "The author requires manual selection. Type $ to choose this Skill."}</p>}
        {enabled && entry.overridden && !entry.unavailable && <button type="button" disabled={locked} onClick={() => change(entry.reference, null)}>
          {zh ? "恢复技能包默认设置" : "Restore package default"}
        </button>}
      </div>}
    </div>)}
  </div>;
}

export function WorkbenchTools(props: Props) {
  const { snapshot, tab } = props;
  const target = snapshot.sessionTarget;
  if (!target) {
    if (tab === "settings") {
      return <div className="rw-panel"><MobileThemeSettings preference={props.preference} zh={snapshot.language !== "en"} variant="panel" /></div>;
    }
    return <div className="rw-panel">{snapshot.language === "en" ? "Choose a session" : "请先选择会话"}</div>;
  }
  const key = JSON.stringify([target.workspaceKey, target.sessionKey, target.sessionEpoch, tab]);
  return <Panel key={key} {...props} id={key} />;
}

function Panel({ id, tab, fileLink, agentLink, snapshot, preference, request, connected, onReference, onKnowledge }: Props & { id: string }) {
  const zh = snapshot.language !== "en";
  const [view] = useState<View>(() => {
    const entry = views.get(id) ?? { scroll: 0 };
    views.set(id, entry);
    if (views.size > 64) views.delete(views.keys().next().value!);
    return entry;
  });
  const root = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const [data, setData] = useState<RemoteWorkbenchResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [text, setText] = useState(view.gitText || "");
  const [branch, setBranch] = useState("");
  const [patch, setPatch] = useState("");
  const [board, setBoard] = useState(view.board);
  const [selected, setSelected] = useState(view.selected);
  const [loadingBoard, setLoadingBoard] = useState(false);
  function edit(next: Board | undefined) { setNotice(""); view.board = next; setBoard(next); }
  function select(id?: string) { view.selected = id; setSelected(id); }
  function changeText(value: string) { view.gitText = value; setText(value); }

  async function run(action: RemoteWorkbenchAction, restore = false) {
    if (!connected) return;
    const token = ++seq.current;
    setError("");
    setNotice("");
    setBusy(true);
    const submitted = action.kind === "canvas" && action.edit ? view.board : undefined;
    if (action.kind === "canvas") setLoadingBoard(!action.edit && !restore);
    try {
      const result = await request(action);
      if (token !== seq.current) return;
      if (result.kind === "gitDiff") { setPatch(result.path + "\n" + result.patch); return; }
      if (action.kind === "read" || action.kind === "list") view.current = action;
      if (result.kind === "git") {
        setPatch("");
        if (result.suggestion) changeText(result.suggestion);
        if (action.kind === "git" && ["commit", "branch", "push"].includes(action.operation)) {
          if (action.operation === "commit") changeText("");
          setBranch("");
          setNotice(zh ? "Git 操作已完成" : "Git operation completed");
        }
      }
      if (result.kind === "canvas" && action.kind === "canvas") {
        if (action.edit) {
          if (!result.board) throw new Error(zh ? "未收到保存后的画布，草稿已保留" : "Missing saved board. Draft kept.");
          // The user may still be typing, adding or moving nodes while the save is in flight.
          const latest = view.board;
          if (latest && latest !== submitted) {
            const { id, revision, edges } = result.board;
            edit({ ...latest, id, revision, edges });
            setNotice(zh ? "已保存上次提交，后续修改尚未保存" : "Earlier edits saved. Newer changes are unsaved.");
          } else {
            edit(undefined);
            setNotice(zh ? "画布已保存" : "Board saved");
          }
        }
        if (result.board) view.current = { kind: "canvas", id: result.board.id };
      }
      if (!restore && !submitted) view.scroll = 0;
      setData(result);
      return result;
    } catch (e) {
      if (token === seq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === seq.current) { setBusy(false); setLoadingBoard(false); }
    }
  }
  useEffect(() => {
    const token = seq.current;
    if (connected) queueMicrotask(() => {
      if (seq.current !== token) return;
      if (fileLink && view.openedLink !== fileLink) {
        view.openedLink = fileLink;
        void run({ kind: "read", path: fileLink.path });
      } else void run(view.current ?? start(tab), !agentLink);
    });
    return () => { seq.current++; };
  }, [tab, connected, request, fileLink, agentLink]);
  useLayoutEffect(() => {
    if (root.current && data) root.current.scrollTop = view.scroll;
  }, [data, view]);
  const active = board || (data?.kind === "canvas" ? data.board : undefined);
  const { zoom, changeZoom, bindings } = useBoardNavigation(view, (id, dx, dy) => {
    const node = active?.nodes.find(n => n.id === id);
    if (node && !loadingBoard) updateNode({ ...node, x: node.x + dx, y: node.y + dy });
  });

  const locked = !connected || busy;
  const list = (path: string) => run({ kind: "list", path: path || "." });
  const parent = (path: string) => list(path.split("/").slice(0, -1).join("/"));
  const selectedNode = active?.nodes.find(node => node.id === selected);
  function updateNode(node: RemoteNote) {
    if (active) edit({ ...active, nodes: active.nodes.map(n => n.id === node.id ? node : n) });
  }
  function newNode(file?: string) {
    if (!active) return;
    const node: RemoteNote = {
      id: crypto.randomUUID(), kind: file ? "file" : "note", title: file || (zh ? "笔记" : "Note"),
      x: (active.nodes.length % 3) * 220, y: Math.floor(active.nodes.length / 3) * 120,
      ...(file ? { path: file } : { markdown: "" }),
    };
    edit({ ...active, nodes: [...active.nodes, node] });
    select(node.id);
  }
  const left = Math.min(0, ...(active?.nodes.map(n => n.x) || [])) - 20;
  const top = Math.min(0, ...(active?.nodes.map(n => n.y) || [])) - 20;
  const nodePoint = (id: string) => active?.nodes.find(n => n.id === id);
  const git = (operation: "branch" | "commit" | "push" | "suggest", value?: string) => {
    if (data?.kind !== "git") return;
    if (operation !== "suggest") {
      const scope = [snapshot.workspace.path, data.branch, operation, value, data.changed + (zh ? " 个文件" : " files")].filter(Boolean).join("\n");
      if (!confirm(scope)) return;
    }
    void run({ kind: "git", operation, value, version: data.version });
  };

  return <div className="rw-panel" ref={root} onScroll={e => { view.scroll = e.currentTarget.scrollTop; }}>
    <div className="rw-bar rw-head">
      <strong>{tab === "files" && data && "path" in data && data.path !== "." ? data.path : snapshot.workspace.name}</strong>
      {tab === "files" && data?.kind === "read" && <>
        <ToolButton icon={<IconFolderOpen className="icon" />} label={zh ? "根目录" : "Root"} disabled={locked} onClick={() => void list(".")} />
        <ToolButton icon={<IconArrowUp className="icon" />} label={zh ? "上级目录" : "Parent"} disabled={locked} onClick={() => void parent(data.path)} />
        {onReference && <ToolButton icon={<IconAt className="icon" />} label={zh ? "引用" : "Attach"} onClick={() => onReference(data.path)} />}
      </>}
      <ToolButton icon={<IconRefresh className="icon" />} label={zh ? "刷新" : "Refresh"} disabled={locked}
        onClick={() => {
          if (board && !confirm(zh ? "放弃未保存的画布修改？" : "Discard board edits?")) return;
          edit(undefined);
          void run(view.current ?? start(tab));
        }} />
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {tab === "files" && error && <ToolButton icon={<IconFolderOpen className="icon" />} label={zh ? "回到根目录" : "Return to root"} disabled={locked} onClick={() => void list(".")} />}
    {data?.kind === "list" && <>
      {data.path !== "." && <ToolButton icon={<IconArrowUp className="icon" />} label={zh ? "上级目录" : "Parent"} disabled={locked} onClick={() => void parent(data.path)} />}
      {!data.files.length && <p>{zh ? "空目录" : "Empty folder"}</p>}
      {data.files.map(f => {
        const path = data.path === "." ? f.name : data.path + "/" + f.name;
        return <button key={f.name} className="rw-entry" disabled={locked} onClick={() =>
          void (f.directory ? list(path) : run({ kind: "read", path }))}>
          {f.directory ? <IconFolder aria-hidden className="icon" /> : <IconFile aria-hidden className="icon" />}{f.name}
        </button>;
      })}
    </>}
    {data?.kind === "read" && <FilePreview
      key={JSON.stringify([data.path, data.version, data.line, data.nextChar])}
      startChar={view.current?.kind === "read" ? view.current.char : undefined}
      data={data} zh={zh} locked={locked} read={action => void run(action)} />}
    {data?.kind === "git" && <>
      <strong>{data.branch} · {data.changed} {zh ? "个文件" : "files"} · ↑{data.ahead} ↓{data.behind}</strong>
      <p>{data.upstream || (zh ? "未设置上游分支" : "Upstream not set")}</p>
      {data.files.map(f => <button key={f.path} disabled={locked} className="rw-entry"
        onClick={() => void run({ kind: "gitDiff", path: f.path })}><span>{f.status}</span>{f.path}</button>)}
      {patch && <pre>{patch}</pre>}
      <textarea aria-label={zh ? "提交说明" : "Commit message"} placeholder={zh ? "提交说明" : "Commit message"} value={text} onChange={e => changeText(e.target.value)} />
      <div className="btn-row">
        <ToolButton icon={<IconZap className="icon" />} label={zh ? "生成说明" : "Suggest"} disabled={locked || !data.changed} onClick={() => git("suggest")} />
        <ToolButton icon={<IconGitCommit className="icon" />} label={zh ? "提交全部" : "Commit all"} className="primary" disabled={locked || !text.trim() || !data.changed} onClick={() => git("commit", text)} />
        <ToolButton icon={<IconGitPush className="icon" />} label={zh ? "推送" : "Push"} disabled={locked} onClick={() => git("push")} />
      </div>
      <div className="rw-bar"><input placeholder={zh ? "新分支名" : "Branch name"} value={branch} onChange={e => setBranch(e.target.value)} />
      <ToolButton icon={<IconGitBranch className="icon" />} label={zh ? "创建分支" : "New branch"} disabled={locked || !branch.trim()} onClick={() => git("branch", branch)} /></div>
    </>}
    {data?.kind === "agents" && <>
      {!data.agents.length && <p>{zh ? "本会话暂无子智能体" : "No subagents in this session"}</p>}
      {[...data.agents].sort((a, b) => Number(b.turnId === agentLink?.turnId) - Number(a.turnId === agentLink?.turnId))
      .map(a => <details key={a.id} className="rw-item" open={!!agentLink?.turnId && a.turnId === agentLink.turnId}>
        <summary>{a.name} · {a.statusLabel || a.status}</summary><p>{a.objective}</p>
        {a.progress && <p>{a.progress}</p>}{a.summary && <p>{a.summary}</p>}
        {a.active && <ToolButton icon={<IconStop className="icon" />} label={zh ? "停止" : "Stop"} className="danger" disabled={locked} onClick={async () => {
          const stopped = await run({ kind: "agents", stopId: a.id, runId: a.runId });
          if (stopped) void run({ kind: "agents" });
        }} />}
      </details>)}
    </>}
    {(data?.kind === "skills" || data?.kind === "knowledge") && <>
      {data.kind === "knowledge" && <form className="rw-bar" onSubmit={e => {
        e.preventDefault();
        const name = String(new FormData(e.currentTarget).get("name") || "").trim();
        if (name) void run({ kind: "knowledge", create: name });
      }}><input name="name" placeholder={zh ? "知识库名称" : "Knowledge base"} required /><ToolButton type="submit" icon={<IconPlus className="icon" />} label={zh ? "新建" : "Create"} disabled={locked} /></form>}
      {!data.entries.length && <p>{zh ? "暂无内容" : "No entries"}</p>}
      {data.entries.map(item => data.kind === "skills" && item.isPackage ? <div className="rw-item" key={item.id}>
        <div className="rw-package-row">
          <button type="button" disabled={locked} aria-expanded={!!item.packageEntries}
            onClick={() => void run({ kind: "skills", openPackageId: item.packageEntries ? undefined : item.id })}>
            <IconChevronDown className="icon" aria-hidden="true" />{item.name}
          </button>
          <input type="checkbox" aria-label={item.name + (zh ? ": 启用" : ": Enabled")} checked={item.enabled} disabled={locked}
            onChange={e => void run({ kind: "skills", toggleId: item.id, enabled: e.target.checked })} />
        </div>
        {item.packageEntries && <PackageSkills entries={item.packageEntries} enabled={item.enabled} locked={locked} zh={zh}
          change={(reference, mode) => void run({ kind: "skills", openPackageId: item.id, change: { reference, mode } })} />}
      </div> : <div className="rw-item" key={item.id}>
        <label className="rw-bar">{item.name}
          <input type="checkbox" checked={item.enabled} disabled={locked}
            onChange={e => void run({ kind: data.kind, toggleId: item.id, enabled: e.target.checked })} />
        </label>
        <small>{item.description}</small>
        {data.kind === "knowledge" && item.enabled && item.indexRevision && onKnowledge &&
          <ToolButton icon={<IconAt className="icon" />} label={zh ? "引用" : "Attach"} disabled={locked} onClick={() => onKnowledge(item.id, item.indexRevision!, item.name)} />}
        {data.kind === "knowledge" && <ToolButton icon={<IconRefresh className="icon" />} label={zh ? "重建索引" : "Rebuild"} disabled={locked}
          onClick={() => void run({ kind: "knowledge", rebuildId: item.id })} />}
      </div>)}
    </>}
    {tab === "settings" && <MobileThemeSettings preference={preference} zh={zh} variant="panel" />}
    {data?.kind === "settings" && <section className="rw-host-settings">
      <p>{zh ? "电脑端设置（不含主题）· 更改会同步到电脑" : "Host settings (excluding theme) · Changes apply on the computer"}</p>
      {data.entries.filter(({ name }) => name !== "Theme").map(({ name, value }) => <div className="rw-bar" key={name}>
        <span>{name}</span>
        {name === "Language" ? <select disabled={locked} aria-label={name} value={value}
          onChange={e => void run({ kind: "settings", language: e.target.value === "zh" ? "zh" : "en" })}>
          <option value="zh">中文</option><option value="en">English</option>
        </select> : <strong>{value}</strong>}
      </div>)}
    </section>}
    {tab === "canvas" && (data?.kind === "canvas" || board) && <>
      <div className="btn-row">
        {data?.kind === "canvas" && data.boards.map(b => <button key={b.id} className="btn" disabled={locked || !!board}
          onClick={() => { select(); void run({ kind: "canvas", id: b.id }); }}>{b.name || "Canvas"}</button>)}
        <ToolButton icon={<IconPlus className="icon" />} label={zh ? "新建画布" : "New board"} disabled={!!board || locked} onClick={() => {
          edit({ id: "", revision: 0, name: "Canvas", nodes: [], edges: [] }); select();
        }} />
      </div>
      {active && !loadingBoard && <>
        <input value={active.name} aria-label={zh ? "画布名称" : "Board name"} onChange={e => edit({ ...active, name: e.target.value })} />
        <div className="btn-row">
          <ToolButton icon={<IconNote className="icon" />} label={zh ? "新建笔记" : "New note"} onClick={() => newNode()} />
          <ToolButton icon={<IconFile className="icon" />} label={zh ? "添加文件" : "Add file"} onClick={() => {
            const file = prompt(zh ? "项目内相对路径" : "Project-relative path");
            if (file) newNode(file);
          }} />
          <ToolButton icon={<IconSave className="icon" />} label={zh ? "保存" : "Save"} className="primary" disabled={locked || !board} onClick={() => void run({
            kind: "canvas", id: active.id || undefined,
            edit: { revision: active.revision, name: active.name, nodes: active.nodes },
          })} />
        </div>
        <input type="range" aria-label={zh ? "缩放" : "Zoom"} min=".2" max="1.5" step=".05" value={zoom}
          onChange={e => changeZoom(Number(e.target.value))} />
        <div className="rw-board" {...bindings}>
          <div style={{ position: "relative", width: (Math.max(200, ...active.nodes.map(n => n.x + 210)) - left) * zoom,
            height: (Math.max(200, ...active.nodes.map(n => n.y + 120)) - top) * zoom }}>
            <svg width="100%" height="100%" aria-hidden="true">
              {active.edges.map((edge, i) => {
                const a = nodePoint(edge.source), b = nodePoint(edge.target);
                return a && b && <line key={i} x1={(a.x - left + 85) * zoom} y1={(a.y - top + 30) * zoom}
                  x2={(b.x - left + 85) * zoom} y2={(b.y - top + 30) * zoom} stroke="currentColor" />;
              })}
            </svg>
            {active.nodes.map(n => <button key={n.id} data-node-id={n.id} className="rw-node" aria-pressed={n.id === selected}
              style={{ left: (n.x - left) * zoom, top: (n.y - top) * zoom, width: Math.max(48, 175 * zoom) }}
              onClick={() => select(n.id)}>{n.title || n.kind}</button>)}
          </div>
        </div>
        {selectedNode && <>
          <input aria-label={zh ? "节点标题" : "Node title"} value={selectedNode.title}
            onChange={e => updateNode({ ...selectedNode, title: e.target.value })} />
          {selectedNode.kind === "note" && <textarea aria-label={zh ? "笔记正文" : "Note text"} value={selectedNode.markdown || ""}
            onChange={e => updateNode({ ...selectedNode, markdown: e.target.value })} />}
          {selectedNode.path && <p>{selectedNode.path}</p>}
          {["note", "file"].includes(selectedNode.kind) && <ToolButton icon={<IconTrash className="icon" />} label={zh ? "移除节点" : "Remove node"} className="danger" onClick={() => {
            edit({ ...active, nodes: active.nodes.filter(n => n.id !== selectedNode.id) }); select();
          }} />}
        </>}
      </>}
    </>}
  </div>;
}
