import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { impactScope, importChain, type ImpactRequest } from "../../lib/canvasImpact";
import type { ImpactNode, LocalFrame } from "../../lib/canvasCompute";
import { scanCanvasDependencies } from "../../lib/canvasStorage";
import { IconArrowRight, IconCanvas, IconCode, IconExternalLink, IconRefresh, IconSearch } from "../Icons";

export type ImportRoute = ReturnType<typeof importChain>;

interface Props {
  node: ImpactNode;
  result: LocalFrame["impact"];
  workspace?: string;
  language: "zh" | "en";
  startScan?: boolean;
  onUpdate: (id: string, patch: Partial<ImpactNode>) => void;
  onPreview: (path: string, line?: number) => void;
  onExpand?: (route: ImportRoute) => void;
  onBusy?: (busy: boolean) => void;
}

function errorText(reason: string, zh: boolean) {
  if (reason.includes("NO_ASSEMBLY")) return zh
    ? "此文件没有明确的程序集定义。请选择 .asmdef 或属于它的脚本。"
    : "No explicit assembly found. Choose an .asmdef or one of its scripts.";
  if (reason.includes("AMBIGUOUS")) return zh ? "无法唯一确定所属程序集。" : "Ambiguous assembly boundary.";
  if (reason.includes("BUSY")) return zh ? "已有扫描在进行，请稍后重试。" : "Another scan is running. Try again soon.";
  if (reason.includes("UNSUPPORTED")) return zh ? "请选择项目内的 JS、TS 或 Unity 程序集文件。" : "Choose a JS, TS or Unity assembly file in this project.";
  return zh ? "未能读取入口，检查文件路径和大小后重试。" : "Cannot read this entry. Check the path and size, then retry.";
}

export default function CanvasImpactPanel({ node, result, workspace, language, startScan, onPreview, onUpdate, onExpand, onBusy }: Props) {
  const zh = language === "zh";
  const { snapshot, path, direction, depth, includeTypes } = node;
  const modules = snapshot ? snapshot.kind === "modules" : !/\.(asmref|asmdef|cs)$/.test(path);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(80);
  const [request, setRequest] = useState(startScan && !snapshot ? 1 : 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const callbacks = useRef({ onUpdate, onBusy });
  callbacks.current = { onUpdate, onBusy };
  // A request comes from a user action. Restoring a project, filtering and dragging never run a scan.
  useEffect(() => {
    if (!request || !workspace) return;
    let current = true;
    setBusy(true);
    setError("");
    callbacks.current.onBusy?.(true);
    void scanCanvasDependencies(workspace, path).then(data => {
      if (current) callbacks.current.onUpdate(node.id, { snapshot: data, focusPath: undefined });
    }, reason => {
      if (current) setError(String(reason));
    }).finally(() => {
      if (current) {
        setRequest(0);
        setBusy(false);
        callbacks.current.onBusy?.(false);
      }
    });
    return () => { current = false; };
  }, [request, workspace, node.id, path]);

  const change = (patch: Partial<ImpactRequest>) => {
    setLimit(80);
    // Keep the selected module when a filter changes its shortest route.
    onUpdate(node.id, node.focusPath === snapshot?.paths[snapshot.root] ? { ...patch, focusPath: undefined } : patch);
  };
  const changeFocus = (focusPath?: string) => onUpdate(node.id, { focusPath });
  const search = query.trim().toLowerCase();
  const rows = result?.rows ?? [];
  const visible = search ? rows.filter(r => r.path.toLowerCase().includes(search)) : rows;
  const isCycle = !!result?.cycle && node.focusPath === result.cycle.path && !search;
  const chosen = isCycle ? result?.cycle : visible.find(row => row.path === node.focusPath) ?? visible[0];
  useLayoutEffect(() => {
    const host = list.current;
    if (!host || !node.focusPath || isCycle) return;
    const index = visible.findIndex(row => row.path === node.focusPath);
    if (index < 0) return;
    if (index >= limit) { setLimit(index + 1); return; }
    const item = host.children.item(index);
    if (item) {
      const a = host.getBoundingClientRect(), b = item.getBoundingClientRect();
      if (b.bottom > a.bottom || b.top < a.top) host.scrollTop = (item as HTMLElement).offsetTop - host.clientHeight * .35;
    }
  }, [node.focusPath, search, limit, isCycle, result]);
  const chain = chosen && importChain(chosen, direction);
  const file = (name: string) => name.slice(name.lastIndexOf("/") + 1);
  const scanLabel = busy ? (zh ? "扫描中" : "Scanning") : snapshot ? (zh ? "重新扫描" : "Rescan") : (zh ? "扫描项目" : "Scan project");
  const title = modules
    ? (zh ? "仅检查项目内 JS / TS 相对导入，忽略包名、路径别名和非字面量。结果仅表示静态关系。" : "Relative JS / TS imports only. Excludes packages, aliases and computed paths. Static relationships only.")
    : (zh ? "按所属 .asmdef 的显式引用分析，未推断脚本调用关系。" : "Explicit .asmdef references only. Script-level calls are not inferred.");
  return <section className="impact-panel nodrag nopan nowheel" data-testid="impact-panel" aria-busy={busy}>
    <div className="impact-entry">
      <IconCode className="size-4 shrink-0" />
      <button type="button" className="impact-path" title={path} disabled={!workspace} onClick={() => onPreview(path)}>
        <span>{path}</span>
      </button>
      <button type="button" data-testid="impact-scan" className="impact-scan" onClick={() => setRequest(n => n + 1)} disabled={!workspace || busy}>
        <IconRefresh className={busy ? "size-3.5 animate-spin" : "size-3.5"} />{scanLabel}
      </button>
    </div>
    {!modules && snapshot && <div className="impact-owner" title={snapshot.paths[snapshot.root]}>
      {zh ? "所属程序集" : "Assembly"} · {file(snapshot.paths[snapshot.root])}
    </div>}
    <div className="impact-controls">
      <div className="impact-group" role="group" aria-label={zh ? "引用方向" : "Direction"}>
        <button type="button" aria-pressed={direction === "dependents"} onClick={() => change({ direction: "dependents" })}>
          {zh ? "谁引用它" : "Dependents"}
        </button>
        <button type="button" aria-pressed={direction === "dependencies"} onClick={() => change({ direction: "dependencies" })}>
          {zh ? "它引用谁" : "Dependencies"}
        </button>
      </div>
      <select aria-label={zh ? "依赖层数" : "Depth"} value={depth}
        onChange={e => change({ depth: Number(e.target.value) as ImpactRequest["depth"] })}>
        <option value={1}>{zh ? "仅直接" : "Direct"}</option>
        <option value={2}>{zh ? "2 层" : "2 levels"}</option>
        <option value={3}>{zh ? "3 层" : "3 levels"}</option>
        <option value={0}>{zh ? "全部层级" : "All levels"}</option>
      </select>
      {modules && <label className="impact-types">
        <input type="checkbox" checked={includeTypes} onChange={e => change({ includeTypes: e.target.checked })} />
        {zh ? "含纯类型" : "Type-only"}
      </label>}
    </div>
    {error && <div className="impact-error" role="alert">{errorText(error, zh)} {snapshot && (zh ? "保留上次快照。" : "Previous snapshot retained.")}</div>}
    {snapshot && result ? <>
      <div className="impact-stats">
        <strong data-testid="impact-count">{rows.length}</strong>
        <span>{modules ? (zh ? "个关联文件" : "files") : (zh ? "个关联程序集" : "assemblies")}</span>
        <span>{zh ? "直接" : "Direct"} <b>{result.direct}</b></span>
        <span>{zh ? "间接" : "Indirect"} <b>{rows.length - result.direct}</b></span>
        {result.cycle && <button type="button" className="impact-cycle" aria-pressed={isCycle} data-testid="impact-cycle"
          onClick={() => { setQuery(""); changeFocus(isCycle ? undefined : result.cycle?.path); }}>
          {isCycle ? (zh ? "返回列表" : "Back to list") : (zh ? "查看环路" : "View cycle")}
        </button>}
      </div>
      {rows.length || isCycle ? <div className="impact-evidence">
        <div className="impact-column">
          <label className="impact-search"><IconSearch className="size-3.5" /><input type="search" value={query}
            aria-label={zh ? "查找关联文件" : "Find a match"} placeholder={zh ? "查找路径" : "Filter paths"}
            onChange={e => {
              setQuery(e.target.value);
              setLimit(80);
              if (isCycle || (node.focusPath && !node.focusPath.toLowerCase().includes(e.target.value.trim().toLowerCase()))) changeFocus();
            }} /></label>
          <div ref={list} className="impact-list" key={`${direction}-${depth}-${includeTypes}-${search}`}>
            {visible.slice(0, limit).map(row => <button type="button" className="impact-row" key={row.id}
              data-testid="impact-row" title={row.path} aria-label={row.path} aria-pressed={row.id === chosen?.id}
              onClick={() => changeFocus(row.path)}>
              <span>{file(row.path)}</span><small>{zh ? `${row.depth} 层` : `L${row.depth}`}</small>
            </button>)}
            {!visible.length && <p>{zh ? "没有匹配的路径" : "No matching paths"}</p>}
            {visible.length > limit && <button type="button" onClick={() => setLimit(n => n + 80)}>{zh ? "显示更多" : "Show more"}</button>}
          </div>
        </div>
        {chain && <div className="impact-column impact-trace">
          <div className="impact-trace-head">
            <span>{isCycle ? (zh ? "回到入口的环路" : "Cycle through entry") : (zh ? "最短引用路径" : "Shortest path")}</span>
            {onExpand && chain.length <= 32 && <button type="button" data-testid="impact-expand" onClick={() => onExpand(chain)}
              title={zh ? "在画布上展开为文件节点" : "Expand as file nodes in Canvas"}>
              <IconCanvas className="size-3.5" />{zh ? "展开" : "Expand"}
            </button>}
          </div>
          <div className="impact-steps" key={chosen.id} data-testid="impact-chain">
            {chain.map(({ path: target, line, typeOnly }, i) => <div className="impact-step" key={i}>
              <button type="button" onClick={() => onPreview(target, line)} title={target + (line ? `:${line}` : "")}>
                <span><b>{file(target)}{line > 0 && <em>:{line}</em>}</b>
                  <small>{target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "./"}</small></span>
                <IconExternalLink className="size-3 shrink-0" />
              </button>
              {i < chain.length - 1 && <span><IconArrowRight className="size-3 rotate-90" />
                {typeOnly ? (zh ? "纯类型引用" : "Type-only") : (zh ? "引用" : "References")}
              </span>}
            </div>)}
          </div>
        </div>}
      </div> : <div className="impact-empty">{zh ? "在当前层数和扫描范围内未找到引用。" : "No references within this depth and scan scope."}</div>}
      <div className="impact-scope" title={title + ((snapshot.skipped || snapshot.unresolved)
        ? (zh ? " 部分条目无法完整读取或解析，实际范围可能更大。" : " Some entries could not be read or resolved fully. Other matches may exist.") : "")}>
        <span>{impactScope(snapshot, language)}</span>
        <time title={new Date(snapshot.capturedAt).toLocaleString()}>{zh ? "快照" : "Snapshot"} {new Date(snapshot.capturedAt).toLocaleTimeString(zh ? "zh-CN" : "en-GB", {hour: "2-digit", minute: "2-digit"})}</time>
      </div>
    </> : <div className="impact-empty" role="status">
      <b>{!workspace ? (zh ? "请在项目会话中分析依赖" : "A project session is required") :
        busy ? (zh ? "正在本地分析引用关系…" : "Analyzing local references…") : (zh ? "等待本地扫描" : "Ready for a local scan")}</b>
      <p>{title}</p>
    </div>}
  </section>;
}
