import { useId, useLayoutEffect, useRef } from "react";
import type { CanvasBoard } from "../../lib/canvasBoard";
import type { StructureNode } from "../../lib/canvasCompute";
import { structureDiagram } from "../../lib/canvasExperiments";
import {
  brokenReasonLabels, fileName, filterLabels, followCall, linkCaption, markdownFilterLabels, PAGE_SIZE,
  relationLabels, structurePage, typeName, type RelationFilter, type StructureSnapshot, type StructureView,
} from "../../lib/canvasStructure";
import { IconArrowRight, IconCanvas, IconChevronRight, IconClose, IconFileCode, IconFocusView, IconNote } from "../Icons";

interface Props {
  node: StructureNode;
  view: StructureView;
  language: "zh" | "en";
  onChange: (patch: Partial<StructureNode>) => void;
  onFocus: (id: number) => void;
  onPreview: (path: string, line?: number) => void;
  onExpandStructure?: (diagram: CanvasBoard) => void;
  onPinStructureSlice?: (req: { nodeId: string; path: string; title: string; focus: number; method?: string; snapshot: StructureSnapshot }) => void;
  onOpenMarkdownAsNote?: (req: { nodeId: string; path: string; title: string }) => void;
}

export default function CanvasStructureGraph({ node, view, language, onChange, onFocus, onPreview, onExpandStructure, onPinStructureSlice, onOpenMarkdownAsNote }: Props) {
  const marker = useId().replace(/[^a-z0-9]/gi, "") + "Arrow";
  const zh = language === "zh";
  const { data, markdown, peers, trail, focusedBrokenLinks } = view;
  const focus = view.focus!;
  const t = data.types[focus];
  const file = data.files[t.file].path;
  const index = node.selected === undefined ? -1 : peers.findIndex(p => p.evidence.includes(node.selected!));
  const peer = peers[Math.max(0, index)];
  const selected = index < 0 ? peer?.evidence[0] : node.selected!;
  const page = Math.floor(Math.max(0, index) / PAGE_SIZE);
  const pages = Math.ceil(peers.length / PAGE_SIZE);
  const sides = structurePage(view, page);
  const height = Math.max(234, Math.max(sides[0].length, sides[1].length) * 68 + 24);
  const vertices = sides.flatMap((side, right) => side.map((p, i) => {
    const n = i + .5 - side.length / 2;
    const x = right ? 739 : 261;
    const y = height / 2 + n * 68;
    const cx = right ? 641 : 359;
    const cy = height / 2 + n * 21;
    const active = peer === p;
    const link = active ? selected : p.evidence[0];
    const [source, , kind] = data.links[link];
    const mx = (x + cx) / 2;
    const incoming = source !== focus;
    const route = incoming ? `M ${x} ${y} C ${mx} ${y} ${mx} ${cy} ${cx} ${cy}`
      : `M ${cx} ${cy} C ${mx} ${cy} ${mx} ${y} ${x} ${y}`;
    return { p, y, active, right, kind, route, incoming };
  }));
  const caption = peer && linkCaption(data, selected);
  const source = peer && data.files[data.types[data.links[selected][0]].file].path;
  const line = peer && data.links[selected][3];
  const follow = peer && (markdown || node.relation === "calls") ? followCall(view, selected) : undefined;
  const chooseMethod = (name?: string) => onChange({
    relation: markdown ? "all" : "calls", method: node.method === name ? undefined : name, selected: undefined,
    trail: name && name !== node.method ? undefined : node.trail,
  });
  const activeFilters = markdown ? markdownFilterLabels[language] : filterLabels[language];
  const methods = useRef<HTMLDivElement>(null);
  const path = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = methods.current;
    const chosen = list?.querySelector<HTMLElement>("button[aria-pressed=true]");
    if (list) list.scrollTop = chosen ? chosen.offsetTop - list.clientHeight / 3 : 0;
    if (path.current) path.current.scrollLeft = path.current.scrollWidth;
  }, [focus, node.method, trail.length]);
  const step = (next: number) => onChange({ selected: peers[next * PAGE_SIZE].evidence[0] });
  return <div className="structure-graph" data-testid="structure-graph">
    {trail.length > 0 && <div className="structure-trail" data-testid="structure-trail" ref={path}>
      <span>{markdown ? (zh ? "引用路径" : "Link path") : (zh ? "调用路径" : "Call path")}</span>
      {trail.map((i, j) => {
        const [from, , , line, caller] = data.links[i];
        const type = data.types[from];
        const method = type.methods.some(([name]) => name === caller) ? caller : undefined;
        return <div key={j}>
          <button type="button" title={`${data.files[type.file].path}:${line}`}
            onClick={() => onChange({ focus: from, method, relation: markdown ? "all" : "calls", selected: i, trail: trail.slice(0, j) })}>
            {linkCaption(data, i).from}</button>
          <IconArrowRight className="size-3" />
        </div>;
      })}
      <strong>{linkCaption(data, trail[trail.length - 1]).to}</strong>
      <button type="button" onClick={() => onChange({ trail: undefined })} aria-label={markdown ? (zh ? "清除引用路径" : "Clear link path") : (zh ? "清除调用路径" : "Clear call path")}>
        <IconClose className="size-3" /></button>
    </div>}
    <div className="structure-row">
      <div className="structure-tabs" role="group" aria-label={zh ? "关系类型" : "Relationships"}>
        {(Object.keys(activeFilters) as RelationFilter[]).map(relation =>
          <button key={relation} type="button" data-testid={`structure-${relation}`} aria-pressed={node.relation === relation}
            onClick={() => onChange({ relation, method: undefined, selected: undefined })}>{activeFilters[relation as keyof typeof activeFilters]}</button>)}
      </div>
      {node.method && <button type="button" className="structure-cta structure-method-chip" data-testid="structure-method-clear"
        onClick={() => chooseMethod()} title={markdown ? (zh ? "清除章节筛选" : "Clear heading filter") : (zh ? "清除方法筛选" : "Clear method filter")}>
        <span>{markdown ? node.method : `${node.method}()`}</span><IconClose className="size-3" /></button>}
      <span className="structure-count" data-testid="structure-count">{peers.length} {markdown ? (zh ? "个关联节点" : "related items") : (zh ? "个关联顶层类型" : "related top-level types")}</span>
      {pages > 1 && <div className="structure-pages">
        <button type="button" disabled={!page} onClick={() => step(page - 1)} aria-label={zh ? "上一页" : "Previous page"}>
          <IconChevronRight className="size-3.5 rotate-180" /></button>
        {page + 1} / {pages}
        <button type="button" disabled={page + 1 >= pages} onClick={() => step(page + 1)} aria-label={zh ? "下一页" : "Next page"}>
          <IconChevronRight className="size-3.5" /></button>
      </div>}
      {onExpandStructure && (!!peer || trail.length > 0) && <button type="button" className="structure-cta" data-testid="structure-expand"
        onClick={() => onExpandStructure(structureDiagram(view, page, selected, language))}>
        <IconCanvas className="size-3.5" />{pages > 1 ? (zh ? "展开本页" : "Unfold page") : (zh ? "展开为节点" : "Unfold as nodes")}
      </button>}
      {onPinStructureSlice && <button type="button" className="structure-cta" data-testid="structure-pin-canvas"
        onClick={() => onPinStructureSlice({
          nodeId: node.id,
          path: file,
          title: node.method ? (markdown ? `${t.name} · ${node.method}` : `${typeName(t)}.${node.method}`) : typeName(t),
          focus,
          method: node.method,
          snapshot: data,
        })}>
        <IconFileCode className="size-3.5" />{zh ? "钉为切片" : "Pin slice"}
      </button>}
      {markdown && t.kind === "doc" && onOpenMarkdownAsNote && <button type="button" className="structure-cta" data-testid="structure-open-md-note"
        onClick={() => onOpenMarkdownAsNote({ nodeId: node.id, path: file, title: t.name })}>
        <IconNote className="size-3.5" />{zh ? "编辑为笔记" : "Open as .md note"}
      </button>}
    </div>
    <div className="structure-map" style={{ height }}>
      <svg aria-hidden="true" width="100%" height="100%" viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none">
        <defs>{["idle", "active"].map(state =>
          <marker key={state} id={marker + state} viewBox="0 0 8 8" refX={7.5} refY={4} orient="auto"
            markerWidth={8} markerHeight={8} markerUnits="userSpaceOnUse">
            <path d="M0,0 L8,4 L0,8 Z" fill={state === "active" ? "var(--compute-accent)" : "var(--structure-wire)"} />
          </marker>)}</defs>
        {vertices.map(({ p, route, active }) => <path key={p.id} fill="none" d={route} data-active={active}
          markerEnd={`url(#${marker}${active ? "active" : "idle"})`} />)}
      </svg>
      <div className="structure-origin" data-testid="structure-origin">
        <span className="structure-meta" title={t.namespace || file}>
          {t.kind === "doc" ? (zh ? "文档" : "doc")
            : t.kind === "code" ? (zh ? "代码文件" : "code file")
            : t.kind === "script" ? (zh ? "脚本" : "script")
            : t.kind === "scene" ? (zh ? "场景" : "scene")
            : t.kind === "module" ? (zh ? "模块" : "module")
            : t.kind === "autoload" ? "Autoload"
            : `${t.kind}${t.namespace ? " · " + t.namespace : ""}`}
        </span>
        <strong title={typeName(t)}>{typeName(t)}</strong>
        <button type="button" className="structure-source" data-testid="structure-definition" title={`${file}:${t.line}`}
          onClick={() => onPreview(file, t.line)}><IconFileCode className="size-3.5" />
          <span>{fileName(file)}</span><b>:{t.line}</b></button>
        {!!t.tags?.length && <div className="structure-tags" data-testid="structure-tags">
          {t.tags.map(tag => <span key={tag}>#{tag}</span>)}
        </div>}
        {!!t.methods.length && <div className="structure-methods" ref={methods}>
          {t.methods.map(([name, at], i) => <div key={i}>
            <button type="button" data-testid="structure-method" aria-pressed={node.method === name}
              title={markdown ? (zh ? `筛选章节 ${name} 中的引用` : `Filter links in heading ${name}`)
                : (zh ? `查看 ${name} 的调用与创建，合并同名重载` : `Show calls and creation for ${name}, including overloads`)}
              onClick={() => chooseMethod(name)}><span>{markdown ? name : `${name}()`}</span></button>
            <button type="button" title={`${file}:${at}`} onClick={() => onPreview(file, at)}><small>L{at}</small></button>
          </div>)}
        </div>}
      </div>
      {vertices.map(({ p, y, active, right, kind, incoming }) => {
        const target = data.types[p.id];
        const path = data.files[target.file].path;
        const label = typeName(target);
        const relation = relationLabels[language][kind];
        return <button type="button" key={p.id} data-testid="structure-peer" aria-pressed={active}
          className="structure-peer" data-right={!!right} style={{ top: y }}
          title={`${target.namespace ? target.namespace + "." : ""}${label}\n${path}:${target.line}`}
          onClick={() => onChange({ selected: p.evidence[0] })} onDoubleClick={() => onFocus(p.id)}>
          <span className="structure-letter" data-kind={target.kind}>
            {target.kind === "doc" ? "MD" : target.kind === "code" ? "</>" : target.kind === "autoload" ? "A"
              : target.kind === "script" ? "GD" : target.kind === "scene" ? "S" : target.kind === "module" ? "M"
              : target.kind[0].toUpperCase()}
          </span>
          <span className="structure-peer-copy">
            <strong>{label}</strong>
            <small><span className="structure-direction">{incoming !== !!right ? "→" : "←"}</span> {relation} · {fileName(path)}
              {p.evidence.length > 1 && ` · +${p.evidence.length - 1}`}</small>
          </span>
        </button>;
      })}
    </div>
    {peer ? <div className="structure-detail" data-testid="structure-detail">
      <div className="structure-row">
        <span className="structure-action">{relationLabels[language][caption.kind]}</span>
        <strong title={caption.from}>{caption.from}</strong><IconArrowRight className="size-3.5" />
        <strong title={caption.to}>{caption.to}</strong>
        <button type="button" className="structure-source" data-testid="structure-source" title={`${source}:${line}`}
          onClick={() => onPreview(source, line)}><IconFileCode className="size-3.5" /><span>{fileName(source)}</span><b>:{line}</b></button>
        <button type="button" className="structure-cta" data-testid="structure-center" onClick={() => follow ? onChange(follow) : onFocus(peer.id)}>
          <IconFocusView className="size-3.5" />{follow?.method
            ? <span>{zh ? "跟到" : "Follow"} {markdown ? follow.method : `${follow.method}()`}</span> : (zh ? "以它为中心" : "Recenter")}
        </button>
      </div>
      {peer.evidence.length > 1 && <div className="structure-evidence" role="group" aria-label={zh ? "源码位置" : "Source locations"}>
        {peer.evidence.map(i => {
          const [, , kind, at, , callee] = data.links[i];
          return <button key={i} type="button" data-testid="structure-evidence" aria-pressed={i === selected}
            onClick={() => onChange({ selected: i })}>{callee || relationLabels[language][kind]} · L{at}</button>;
        })}
      </div>}
    </div> : <div className="structure-message">{zh ? "当前筛选下没有找到可确认的直接关系。" : "No direct relationships resolved for this filter."}</div>}
    {markdown && focusedBrokenLinks.length > 0 && <div className="structure-health" data-testid="structure-focused-broken">
      <small className="structure-warning">{zh ? `本文档含 ${focusedBrokenLinks.length} 处断链` : `${focusedBrokenLinks.length} broken links in this doc`}</small>
      <div className="structure-broken-list">
        {focusedBrokenLinks.map((b, idx) => <button type="button" key={idx} className="structure-broken-item"
          title={`${file}:${b.line} → ${b.target}`} onClick={() => onPreview(file, b.line)}>
          <b>{brokenReasonLabels[language][b.reason]}</b>
          <span>L{b.line}</span>
          <small>→ {b.target}</small>
        </button>)}
      </div>
    </div>}
  </div>;
}
