import { useLayoutEffect, useRef, useState } from "react";
import type { CanvasBoard } from "../../lib/canvasBoard";
import type { StructureNode } from "../../lib/canvasCompute";
import {
  brokenReasonLabels, fileName, isExtra, isGdscriptStructure, isMarkdownStructure, isTypescriptStructure,
  parentDir, structureMatches, typeName, withStructure, type StructureDomain, type StructureSnapshot, type StructureView,
} from "../../lib/canvasStructure";
import { isRunnableGodotEditor } from "../../lib/canvasStructureReview";
import { scanCanvasStructure } from "../../lib/canvasStorage";
import { IconArrowRight, IconChevronRight, IconDiff, IconExternalLink, IconFolder, IconRefresh, IconSearch, IconStructure } from "../Icons";
import CanvasStructureGraph from "./CanvasStructureGraph";
import CanvasStructureReview from "./CanvasStructureReview";
import { useCanvasScan } from "./useCanvasScan";
import "./CanvasStructure.css";
import "./CanvasStructureReview.css";

interface Props {
  node: StructureNode;
  view?: StructureView;
  workspace?: string;
  language: "zh" | "en";
  startScan?: boolean;
  onUpdate: (id: string, patch: Partial<StructureNode>) => void;
  onPreview: (path: string, line?: number) => void;
  onExpandStructure?: (diagram: CanvasBoard) => void;
  onAddZeroCheck?: (nodeId: string) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[] }) => void;
  onPinStructureSlice?: (req: { nodeId: string; path: string; title: string; focus: number; method?: string; snapshot: StructureSnapshot }) => void;
  onOpenMarkdownAsNote?: (req: { nodeId: string; path: string; title: string }) => void;
  onBusy?: (busy: boolean) => void;
}

function errorText(reason: string, zh: boolean) {
  if (reason.includes("EMPTY")) return zh ? "没有找到可读取的 GDScript、C#、TS/JS 或 Markdown 文件。请检查目录。" : "No readable GDScript, C#, TS/JS or Markdown files found. Check the folder.";
  if (reason.includes("BUSY")) return zh ? "另一个结构扫描正在进行，请稍后重试。" : "Another structure scan is running. Try again shortly.";
  if (reason.includes("LIMIT")) return zh ? "索引过大。请指定更小的目录。" : "This index is too large. Choose a smaller folder.";
  return zh ? "无法读取该入口。请检查项目目录或文件路径。" : "Cannot read this entry. Check the folder or file path.";
}

function GdscriptOverview({ view, zh, onFolder, onFocus }: {
  view: StructureView; zh: boolean; onFolder: (folder: string) => void; onFocus: (id: number) => void;
}) {
  const { data, folders, active, autoloadIds, scriptCount, sceneCount } = view;
  const [limit, setLimit] = useState(60);
  if (!active.length) return <div className="structure-message">{zh ? "没有游戏脚本，试试勾选「测试与插件」。" : "No runtime scripts. Try enabling tests & addons."}</div>;
  return <div className="structure-overview" data-testid="structure-overview">
    <div className="structure-stats">
      <span><b data-testid="structure-count">{scriptCount}</b>{zh ? "脚本" : "Scripts"}</span>
      <span><b>{sceneCount}</b>{zh ? "场景" : "Scenes"}</span>
      <span><b>{autoloadIds.length}</b>Autoload</span>
      <span><b>{folders.length}</b>{zh ? "目录" : "Folders"}</span>
      <span><b>{data.links.length}</b>{zh ? "关系" : "Links"}</span>
    </div>
    {autoloadIds.length > 0 && <div className="structure-shortcuts" data-testid="structure-autoloads">
      <span>Autoload</span>
      {autoloadIds.slice(0, 6).map(i => <button type="button" key={i} onClick={() => onFocus(i)}
        title={data.files[data.types[i].file].path}><span>{typeName(data.types[i])}</span></button>)}
      {autoloadIds.length > 6 && <small>+{autoloadIds.length - 6}</small>}
    </div>}
    <div className="structure-shortcuts">
      <span>{zh ? "关联最多" : "Most connected"}</span>
      {active.slice(0, 3).map(i => <button type="button" key={i} onClick={() => onFocus(i)}
        title={typeName(data.types[i])}><span>{typeName(data.types[i])}</span> <small>{view.degrees[i]}</small></button>)}
    </div>
    <section className="structure-assembly">
      <div className="structure-tiles">
        {folders.slice(0, limit).map(({ folder, ids }) => <button type="button" key={folder} data-testid="structure-folder"
          title={folder || "/"} className="structure-tile" onClick={() => onFolder(folder)}>
          <span><IconFolder className="size-3.5" /><strong>{fileName(folder) || "/"}</strong><b>{ids.length}</b></span>
          <small>{typeName(data.types[ids[0]])}</small>
        </button>)}
      </div>
      {folders.length > limit && <button type="button" onClick={() => setLimit(n => n + 60)}>{zh ? "更多目录" : "More folders"}</button>}
    </section>
  </div>;
}

function TypescriptOverview({ view, zh, onFolder, onFocus }: {
  view: StructureView; zh: boolean; onFolder: (folder: string) => void; onFocus: (id: number) => void;
}) {
  const { data, folders, active, fileCount } = view;
  const [limit, setLimit] = useState(60);
  if (!active.length) return <div className="structure-message">{zh ? "没有业务模块，试试勾选「含测试文件」。" : "No source modules. Try enabling tests."}</div>;
  return <div className="structure-overview" data-testid="structure-overview">
    <div className="structure-stats">
      <span><b>{fileCount}</b>{zh ? "模块文件" : "Files"}</span>
      <span><b>{folders.length}</b>{zh ? "目录" : "Folders"}</span>
      <span><b data-testid="structure-count">{active.length}</b>{zh ? "模块与类型" : "Modules & types"}</span>
      <span><b>{data.links.length}</b>{zh ? "关系" : "Links"}</span>
    </div>
    <div className="structure-shortcuts">
      <span>{zh ? "关联最多" : "Most connected"}</span>
      {active.slice(0, 3).map(i => <button type="button" key={i} onClick={() => onFocus(i)}
        title={typeName(data.types[i])}><span>{typeName(data.types[i])}</span> <small>{view.degrees[i]}</small></button>)}
    </div>
    <section className="structure-assembly">
      <div className="structure-tiles">
        {folders.slice(0, limit).map(({ folder, ids }) => <button type="button" key={folder} data-testid="structure-folder"
          title={folder || "/"} className="structure-tile" onClick={() => onFolder(folder)}>
          <span><IconFolder className="size-3.5" /><strong>{fileName(folder) || "/"}</strong><b>{ids.length}</b></span>
          <small>{typeName(data.types[ids[0]])}</small>
        </button>)}
      </div>
      {folders.length > limit && <button type="button" onClick={() => setLimit(n => n + 60)}>{zh ? "更多目录" : "More folders"}</button>}
    </section>
  </div>;
}

function MarkdownOverview({ view, zh, onFolder, onPreview, onFocus }: {
  view: StructureView; zh: boolean; onFolder: (folder: string) => void;
  onPreview: Props["onPreview"]; onFocus: (id: number) => void;
}) {
  const { data, folders, brokenLinks, orphanIds, docCount, codeCount } = view;
  const [limit, setLimit] = useState(60);
  const [brokenLimit, setBrokenLimit] = useState(20);
  return <div className="structure-overview" data-testid="structure-overview">
    <div className="structure-stats">
      <span><b data-testid="structure-count">{docCount}</b>{zh ? "文档" : "Docs"}</span>
      <span><b>{folders.length}</b>{zh ? "目录" : "Folders"}</span>
      <span><b>{data.links.length}</b>{zh ? "链接" : "Links"}</span>
      <span><b>{codeCount}</b>{zh ? "关联代码" : "Code refs"}</span>
      <span><b data-testid="structure-broken-count">{brokenLinks.length}</b>{zh ? "断链" : "Broken"}</span>
      <span><b data-testid="structure-orphan-count">{orphanIds.length}</b>{zh ? "孤立" : "Orphans"}</span>
    </div>
    {orphanIds.length > 0 && <div className="structure-shortcuts" data-testid="structure-orphans">
      <span>{zh ? "孤立文档" : "Orphan docs"}</span>
      {orphanIds.slice(0, 6).map(i => <button type="button" key={i} onClick={() => onFocus(i)}
        title={data.files[data.types[i].file].path}><span>{typeName(data.types[i])}</span></button>)}
      {orphanIds.length > 6 && <small>+{orphanIds.length - 6}</small>}
    </div>}
    {brokenLinks.length > 0 && <section className="structure-assembly structure-health" data-testid="structure-broken-links">
      <div className="structure-row">
        <strong className="structure-warning">{zh ? `断链体检 · ${brokenLinks.length} 处` : `Broken links · ${brokenLinks.length}`}</strong>
      </div>
      <div className="structure-broken-list">
        {brokenLinks.slice(0, brokenLimit).map((b, idx) => {
          const srcPath = data.files[data.types[b.source].file].path;
          return <button type="button" key={idx} className="structure-broken-item" data-testid="structure-broken-item"
            title={`${srcPath}:${b.line} → ${b.target}`} onClick={() => onPreview(srcPath, b.line)}>
            <b>{brokenReasonLabels[zh ? "zh" : "en"][b.reason]}</b>
            <span>{fileName(srcPath)}:{b.line}</span>
            <small>→ {b.target}</small>
          </button>;
        })}
        {brokenLinks.length > brokenLimit && <button type="button" onClick={() => setBrokenLimit(n => n + 20)}>
          {zh ? `显示更多 (+${brokenLinks.length - brokenLimit})` : `Show more (+${brokenLinks.length - brokenLimit})`}
        </button>}
      </div>
    </section>}
    <section className="structure-assembly">
      <div className="structure-tiles">
        {folders.slice(0, limit).map(({ folder, ids }) => <button type="button" key={folder} data-testid="structure-folder"
          title={folder || "/"} className="structure-tile" onClick={() => onFolder(folder)}>
          <span><IconFolder className="size-3.5" /><strong>{fileName(folder) || "/"}</strong><b>{ids.length}</b></span>
          <small>{typeName(data.types[ids[0]])}</small>
        </button>)}
      </div>
      {folders.length > limit && <button type="button" onClick={() => setLimit(n => n + 60)}>{zh ? "更多目录" : "More folders"}</button>}
    </section>
  </div>;
}

function Overview({ view, zh, onFolder, onPreview, onFocus, entry }: {
  view: StructureView; zh: boolean; onFolder: (folder: string) => void;
  onPreview: Props["onPreview"]; onFocus: (id: number) => void; entry: string;
}) {
  const { data, assemblies, folders, active, fileCount } = view;
  const sections = useRef(new Map<number, HTMLElement>());
  const [limit, setLimit] = useState(60);
  const definitionCount = assemblies.filter(a => a.definition).length;
  const sorted = [...assemblies].sort((a, b) => Number(b.definition?.path === entry) - Number(a.definition?.path === entry));
  const [highlight, setHighlight] = useState(data.assemblies.findIndex(a => a.path === entry));
  const reveal = (id: number) => {
    setHighlight(id);
    sections.current.get(id)?.scrollIntoView({ block: "nearest" });
  };
  if (!active.length) return <div className="structure-message">{zh ? "没有运行时类型，试试包含编辑器和测试。" : "No runtime types. Include editor and tests."}</div>;
  return <div className="structure-overview" data-testid="structure-overview">
    <div className="structure-stats">
      <span><b>{definitionCount}</b>{zh ? "程序集" : "Assemblies"}</span>
      <span><b>{folders.length}</b>{zh ? "目录" : "Folders"}</span>
      <span><b>{fileCount}</b>{zh ? "文件" : "Files"}</span>
      <span><b data-testid="structure-count">{active.length}</b>{zh ? "顶层类型" : "Top-level types"}</span>
    </div>
    <div className="structure-shortcuts">
      <span>{zh ? "关联最多" : "Most connected"}</span>
      {active.slice(0, 3).map(i => <button type="button" key={i} onClick={() => onFocus(i)}
        title={typeName(data.types[i])}><span>{typeName(data.types[i])}</span> <small>{view.degrees[i]}</small></button>)}
    </div>
    {sorted.map(({ id, definition, folders: groups }) => <section className="structure-assembly" key={id ?? "loose"}
      data-testid="structure-assembly" data-active={id === highlight} ref={element => {
        if (id !== null) {
          if (element) sections.current.set(id, element);
          else sections.current.delete(id);
        }
      }}>
      <div className="structure-row">
        <IconStructure className="size-4" />
        {definition ? <button type="button" className="structure-asm-name" title={definition.path} onClick={() => onPreview(definition.path)}>
          <strong>{definition.name}</strong><IconExternalLink className="size-3" />
        </button> : <strong>{zh ? "未归入显式程序集" : "No explicit assembly"}</strong>}
        {!!definition?.references.length && <div className="structure-refs">
          <IconArrowRight className="size-3.5" />
          {definition.references.map(i => <button type="button" key={i} title={data.assemblies[i].path}
            onClick={() => sections.current.has(i) ? reveal(i) : onPreview(data.assemblies[i].path)}>{data.assemblies[i].name}</button>)}
        </div>}
        {!!definition?.external && <small>{zh ? `另有 ${definition.external} 个范围外或未解析引用` : `${definition.external} external or unresolved`}</small>}
      </div>
      <div className="structure-tiles">
        {groups.slice(0, limit).map(({ folder, ids }) => <button type="button" key={folder} data-testid="structure-folder"
          title={folder || "/"} className="structure-tile" onClick={() => onFolder(folder)}>
          <span><IconFolder className="size-3.5" /><strong>{fileName(folder) || "/"}</strong><b>{ids.length}</b></span>
          <small>{typeName(data.types[ids[0]])}</small>
        </button>)}
      </div>
      {groups.length > limit && <button type="button" onClick={() => setLimit(n => n + 60)}>{zh ? "更多目录" : "More folders"}</button>}
    </section>)}
  </div>;
}

function TypeList({ view, query, onFocus, zh }: {
  view: StructureView; query: string; onFocus: (id: number, method?: string) => void; zh: boolean;
}) {
  const { data, group } = view;
  const [limit, setLimit] = useState(80);
  const matches = structureMatches(view, query);
  return <div className="structure-list" data-testid="structure-list">
    <div className="structure-row"><strong>{query ? (zh ? "搜索结果" : "Search results") : group!.folder || "/"}</strong>
      <span className="structure-count" data-testid="structure-count">{matches.length} {query ? (zh ? "个结果" : "results") : (zh ? "个类型" : "types")}</span>
    </div>
    {!matches.length && <div className="structure-message">{view.searchAll
      ? (zh ? "未找到匹配项。试试缩短关键词。" : "No matches. Try a shorter name.")
      : (zh ? "未找到匹配项。试试缩短关键词或包含编辑器和测试。" : "No matches. Try a shorter name or include editor and tests.")}</div>}
    <div className="structure-types">
      {matches.slice(0, limit).map(({ id: i, line, method }) => {
        const t = data.types[i];
        const path = data.files[t.file].path;
        const badge = t.kind === "doc" ? "MD" : t.kind === "code" ? "</>" : t.kind === "autoload" ? "A"
          : t.kind === "script" ? "GD" : t.kind === "scene" ? "S" : t.kind === "module" ? "M" : t.kind[0].toUpperCase();
        const kindLabel = t.kind === "doc" ? (zh ? "文档" : "doc") : t.kind === "code" ? (zh ? "代码" : "code")
          : t.kind === "script" ? (zh ? "脚本" : "script") : t.kind === "scene" ? (zh ? "场景" : "scene")
          : t.kind === "module" ? (zh ? "模块" : "module") : t.kind;
        return <button type="button" key={`${i}:${method ?? ""}`} data-testid="structure-type" className="structure-type"
          title={`${t.namespace || t.tags?.map(tag => "#" + tag).join(" ") || ""} · ${path}:${line}`} onClick={() => onFocus(i, method)}>
          <span className="structure-letter" data-kind={t.kind}>{badge}</span>
          <span><strong>{typeName(t)}{method && (view.markdown ? ` · ${method}` : `.${method}()`)}</strong>
            <small>{kindLabel} · {fileName(path)}:{line}</small></span>
          <span className="structure-degree">{view.degrees[i]}<IconChevronRight className="size-3.5" /></span>
        </button>;
      })}
    </div>
    {matches.length > limit && <button type="button" onClick={() => setLimit(n => n + 80)}>{zh ? "显示更多" : "Show more"}</button>}
  </div>;
}

export default function CanvasStructurePanel({ node, view, workspace, language, startScan, onPreview, onExpandStructure, onAddZeroCheck, onHandOffToChat, onPinStructureSlice, onOpenMarkdownAsNote, onUpdate, onBusy }: Props) {
  const zh = language === "zh";
  const { snapshot, path, includeExtras } = node;
  const [search, setSearch] = useState("");
  const [verifying, setVerifying] = useState(false);
  const review = !!node.review;
  const setReviewBusy = (busy: boolean) => {
    setVerifying(busy);
    onBusy?.(busy);
  };
  const markdown = isMarkdownStructure(snapshot, node.domain);
  const gdscript = isGdscriptStructure(snapshot, node.domain);
  const typescript = isTypescriptStructure(snapshot, node.domain);
  const activeDomain: StructureDomain = markdown ? "markdown" : gdscript ? "gdscript" : typescript ? "typescript" : "csharp";
  const query = search.trim().toLowerCase();
  const body = useRef<HTMLDivElement>(null);
  const { error, busy, rescan } = useCanvasScan(workspace, node.id, path, !!startScan && !snapshot,
    (w, p) => scanCanvasStructure(w, p, node.domain), data => onUpdate(node.id, withStructure(node, data)), onBusy,
    () => { if (node.report) onUpdate(node.id, { report: undefined }); }, node.domain ?? "");
  const onChange = (patch: Partial<StructureNode>) => onUpdate(node.id, patch);
  const navigate = (patch: Partial<StructureNode>) => {
    setSearch("");
    onChange({ focus: undefined, symbol: undefined, method: undefined, trail: undefined, folder: undefined, selected: undefined, relation: "all", ...patch });
  };
  const onFocus = (focus: number, method?: string) => navigate({ focus, method, relation: !markdown && method ? "calls" : "all",
    includeExtras: markdown ? false : (includeExtras || !!(snapshot && isExtra(snapshot.files[snapshot.types[focus].file].path))) });
  const onFolder = (folder: string) => navigate({ folder });
  const switchDomain = (nextDomain: StructureDomain) => {
    if (nextDomain === activeDomain) return;
    setSearch("");
    onChange({
      domain: nextDomain,
      path: "",
      snapshot: undefined,
      baseline: undefined,
      report: undefined,
      focus: undefined,
      symbol: undefined,
      folder: undefined,
      method: undefined,
      trail: undefined,
      selected: undefined,
      metric: undefined,
      relation: "all",
    });
    rescan();
  };
  const canSwitchDomain = !!snapshot && !verifying && !busy && (!node.path || !/\.(?:cs|asmdef|gd|tscn|md|markdown|[cm]?[jt]s|[jt]sx)$/i.test(node.path));
  const focus = view?.focus;
  const current = snapshot && focus !== undefined ? snapshot.types[focus] : undefined;
  const folder = snapshot && current ? parentDir(snapshot.files[current.file].path) : view?.group?.folder;
  const scope = (snapshot ? snapshot.scope : path) || (zh ? "当前项目" : "Current project");
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [focus, folder, query, snapshot, review, node.method]);
  const scanLabel = busy ? (zh ? "扫描中" : "Scanning") : snapshot ? (zh ? "重新扫描" : "Rescan") : (zh ? "扫描项目" : "Scan project");
  return <section className="structure-panel nodrag nopan nowheel" data-testid="structure-panel" aria-busy={busy || verifying}>
    <div className="structure-bar">
      <div className="structure-crumbs">
        <button type="button" data-testid="structure-home" disabled={verifying} onClick={() => navigate({})} title={scope}>
          {review ? <><IconDiff className="size-4" />{markdown ? (zh ? "变更与体检" : "Changes & health") : (zh ? "测试总览" : "Test overview")}</>
            : <><IconStructure className="size-4" />{markdown ? (zh ? "文档总览" : "Doc overview") : (zh ? "结构总览" : "Overview")}</>}</button>
        {folder !== undefined && !query && <><IconChevronRight className="size-3" /><button type="button"
          title={folder} disabled={verifying} onClick={() => onFolder(folder)}>{fileName(folder) || "/"}</button></>}
        {current && !query && <><IconChevronRight className="size-3" /><strong title={typeName(current)}>{typeName(current)}</strong></>}
      </div>
      {canSwitchDomain && <div className="structure-domain-switch" role="group" aria-label={zh ? "图谱视角" : "Map domain"}>
        <button type="button" data-testid="structure-domain-gdscript" aria-pressed={activeDomain === "gdscript"}
          onClick={() => switchDomain("gdscript")}>GDScript</button>
        <button type="button" data-testid="structure-domain-csharp" aria-pressed={activeDomain === "csharp"}
          onClick={() => switchDomain("csharp")}>C#</button>
        <button type="button" data-testid="structure-domain-typescript" aria-pressed={activeDomain === "typescript"}
          onClick={() => switchDomain("typescript")}>TS/JS</button>
        <button type="button" data-testid="structure-domain-markdown" aria-pressed={activeDomain === "markdown"}
          onClick={() => switchDomain("markdown")}>{zh ? "文档" : "Docs"}</button>
      </div>}
      {view && <>
        <label className="structure-search"><IconSearch className="size-3.5" />
          <input type="search"
            placeholder={markdown ? (zh ? "搜索文档、章节或标签" : "Doc, heading or tag")
              : gdscript ? (zh ? "搜索脚本、场景或函数" : "Script, scene or func")
              : typescript ? (zh ? "搜索模块、类或函数" : "Module, class or function")
              : (zh ? "搜索类型或方法" : "Type or method")}
            aria-label={markdown ? (zh ? "搜索文档、章节或标签" : "Find doc, heading or tag") : (zh ? "搜索类型、文件或方法" : "Find type, file or method")}
            data-testid="structure-search" disabled={verifying} value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
              if (e.key === "Enter" && query) body.current?.querySelector<HTMLButtonElement>(".structure-type")?.click();
              if (e.key === "Escape" && search) { e.preventDefault(); e.stopPropagation(); setSearch(""); }
            }} />
        </label>
        {!review && !markdown && <label className="structure-extras"><input type="checkbox" checked={includeExtras} data-testid="structure-extras"
          onChange={e => {
            const includeExtras = e.target.checked;
            if (!includeExtras && folder !== undefined && isExtra(folder)) navigate({ includeExtras });
            else onChange({ includeExtras, selected: undefined, trail: node.trail?.some(i =>
              isExtra(view.data.files[view.data.types[view.data.links[i][0]].file].path)) ? undefined : node.trail });
          }} />{gdscript ? (zh ? "测试与插件" : "Tests & addons")
            : typescript ? (zh ? "含测试文件" : "Include tests")
            : (zh ? "编辑器与测试" : "Editor & tests")}</label>}
        <button type="button" className="structure-review-toggle" data-testid="structure-review-toggle" disabled={verifying || busy}
          aria-pressed={review} onClick={() => { setSearch(""); onChange({ review: !review }); }}>
          {review ? <IconStructure className="size-3.5" /> : <IconDiff className="size-3.5" />}
          {review ? (markdown ? (zh ? "返回图谱" : "Back to map") : (zh ? "返回结构" : "Back to structure"))
            : (markdown ? (zh ? "变更与体检" : "Changes & health") : (zh ? "变更与测试" : "Changes & tests"))}
        </button>
      </>}
      <button type="button" className="structure-refresh" data-testid="structure-scan" onClick={rescan} disabled={!workspace || busy || verifying}
        aria-label={scanLabel} title={scanLabel}><IconRefresh className="size-3.5" /><span>{scanLabel}</span></button>
    </div>
    {error && <p className="structure-warning" role="alert">{errorText(error, zh)} {snapshot && (zh ? "保留了上次快照。" : "Previous snapshot retained.")}</p>}
    {snapshot && node.symbol && !query && <p className="structure-warning" role="status">
      {zh ? `无法唯一定位 ${node.symbol}，请搜索或选择条目。` : `Could not uniquely identify ${node.symbol}. Search or select an item.`}
    </p>}
    <div className="structure-body" ref={body}>
      {view && snapshot
        ? query || (view.group && !review) ? <TypeList key={query || folder} {...{ query, view, zh, onFocus }} />
          : review && view.review ? <CanvasStructureReview review={view.review} key={JSON.stringify([workspace, node.id, snapshot.capturedAt, focus, node.method])}
            {...{ node, language, workspace, onChange, onFocus, onPreview, onHandOffToChat }} scanning={busy} onBusy={setReviewBusy} />
          : current ? <CanvasStructureGraph {...{ view, node, language, onChange, onPreview, onExpandStructure, onPinStructureSlice, onOpenMarkdownAsNote }}
            onFocus={focus => navigate({ focus, relation: node.relation })} />
          : markdown ? <MarkdownOverview {...{ view, zh, onFolder, onPreview, onFocus }} />
          : gdscript ? <GdscriptOverview {...{ view, zh, onFolder, onFocus }} />
          : typescript ? <TypescriptOverview {...{ view, zh, onFolder, onFocus }} />
          : <Overview {...{ view, zh, onFolder, onPreview, onFocus }} entry={path} />
        : <div className="structure-message" role="status">{!workspace ? (zh ? "请在项目会话中打开项目图谱。" : "Open project map in a project chat.")
          : busy ? (zh ? "正在本地读取项目结构或文档链接…" : "Scanning project structure or doc links locally…")
          : (zh ? "扫描范围" : "Scan scope") + " · " + scope}</div>}
    </div>
    {snapshot && view && <div className="structure-foot">
      <span title={scope}>{review ? (zh ? "源码快照" : "Source snapshot") : (zh ? "静态快照" : "Static snapshot")} · {new Date(snapshot.capturedAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" })} · {scope}</span>
      {(snapshot.skipped > 0 || snapshot.ambiguous > 0 || snapshot.truncated) && <span className="structure-warning">
        {zh ? `部分结果 · 异常或跳过 ${snapshot.skipped} · 歧义 ${snapshot.ambiguous}`
          : `Partial · ${snapshot.skipped} issues or skipped · ${snapshot.ambiguous} ambiguous`}
      </span>}
      {!markdown && (!gdscript || isRunnableGodotEditor(snapshot.editor)) && onExpandStructure && (review || node.metric) ? <div className="review-metric">
        {zh ? "输出" : "Output"}
        <select aria-label={zh ? "结构节点输出" : "Structure output"} data-testid="review-metric" value={node.metric ?? "types"}
          onChange={e => onChange({ metric: e.target.value === "failures" ? "failures" : undefined })}>
          <option value="types">{current ? (zh ? "关联类型数" : "Related types") : (zh ? "类型数" : "Types")}</option>
          <option value="failures">{zh ? "失败测试数" : "Failed tests"}</option>
        </select>
        <strong data-testid="review-value" title={zh ? "全部关联测试在此快照有明确结果后，才能输出失败数" : "Requires a verdict for every related test on this snapshot"}>
          {node.metric ? view.review?.failures ?? (zh ? "待验证" : "Awaiting tests") : view.count}
        </strong>
        {node.metric === "failures" && onAddZeroCheck && <button type="button" data-testid="review-check" disabled={verifying || busy}
          title={zh ? "连接或定位一个判断输入是否为零的条件节点" : "Connect or locate a check for zero"}
          onClick={() => onAddZeroCheck(node.id)}>{zh ? "连接判断" : "Connect check"} = 0</button>}
      </div> : markdown ? <span>{zh ? "输出" : "Output"} · {view.count} {current ? (zh ? "个关联节点" : "related items") : (zh ? "篇文档" : "docs")}</span>
        : gdscript ? <span>{zh ? "输出" : "Output"} · {view.count} {current ? (zh ? "个关联节点" : "related items") : (zh ? "个脚本与场景" : "scripts & scenes")}</span>
        : review ? <span>{zh ? "含测试与编辑器代码 · 仅直接调用" : "Includes Editor & tests · Direct calls only"}</span>
        : <span>{zh ? "输出" : "Output"} · {view.count} {current ? (zh ? "个关联顶层类型" : "related top-level types") : (zh ? "个类型" : "types")}</span>}
    </div>}
  </section>;
}
