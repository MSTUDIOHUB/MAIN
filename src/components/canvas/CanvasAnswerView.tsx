import { ModelAnswerPreview } from "./model/ModelPreview";
import {
  Background, BackgroundVariant, Handle, Position, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow,
  type Node, type NodeProps, type OnNodesChange,
} from "@xyflow/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CanvasPoint, CanvasReplySource } from "../../lib/canvasBoard";
import type { CanvasDraftImage } from "../../lib/canvasDraftImages";
import { canvasAnswerMarkdown, diagramPositions, previewNodeSize, type CanvasAnswer, type CanvasAnswerTable, type CanvasDiagram } from "../../lib/canvasAnswer";
import { ingestCanvasAssetBytes } from "../../lib/canvasStorage";
import { originalImage } from "../../lib/chat/imageSnapshot";
import { snapshotBytes } from "../../lib/chat/snapshot";
import { decodeImageDataUrlToAssetBytes, getValidationVisualSourceDescriptor } from "../../lib/validationVisual";
import { loadValidationWorkspaceImage } from "../../lib/validationVisualImageCache";
import { IconArrowUp, IconCanvas, IconCheck, IconClose, IconConversation, IconExpand, IconImageIcon, IconPlus, IconRelations } from "../Icons";
import CanvasAnswerNavigation from "./CanvasAnswerNavigation";
import CanvasFocusButton, { type FocusProps } from "./CanvasFocusButton";
import MermaidBlock from "../MermaidBlock";
import { useEffectiveThemeMode } from "../useThemePalette";
import { buildVisualEdges, visualEdgeTypes } from "./CanvasVisualEdge";
import { VisualizeWidget } from "./VisualizeWidget";
import CanvasExperimentView from "./CanvasExperimentView";
import CanvasValidationVisualView from "./CanvasValidationVisualView";
import { formatAnnotations } from "./CanvasValidationImage";
import { useValidationReview } from "./useValidationReview";
import "./CanvasAnswerView.css";

interface Props extends FocusProps {
  source: CanvasReplySource;
  answer: CanvasAnswer;
  boardName: string;
  pinned: boolean;
  error: string | null;
  loading: boolean;
  workspace?: string;
  onPreviewFile: (path: string, line?: number) => void;
  onOpenFullCanvas: (answer: CanvasAnswer, layout?: CanvasPoint[]) => void;
  onRetry: () => void;
  onReturn: () => void;
  onDraft: (snapshot: string, options?: { images?: CanvasDraftImage[]; returnToChat?: boolean }) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[]; append?: boolean }) => void;
}

type DiagramNode = Node<{ title: string; detail?: string; index: number }, "visual">;
function DiagramCard({ data, selected }: NodeProps<DiagramNode>) {
  return <article className="canvas-story-node" data-selected={selected} data-testid="canvas-diagram-node">
    <Handle type="target" position={Position.Left} />
    <span className="canvas-story-index">{String(data.index + 1).padStart(2, "0")}</span>
    <h3>{data.title}</h3>
    {data.detail && <p>{data.detail}</p>}
    <Handle type="source" position={Position.Right} />
  </article>;
}
const nodeTypes = { visual: DiagramCard };

interface SelectionProps {
  selected?: number;
  onSelect: (index?: number) => void;
  zh: boolean;
}

function Diagram({ diagram, selected, onSelect, zh, layout }: SelectionProps & {
  diagram: CanvasDiagram;
  layout: React.RefObject<CanvasPoint[] | undefined>;
}) {
  const theme = useEffectiveThemeMode();
  const container = useRef<HTMLDivElement>(null);
  const initialNodes = useMemo<DiagramNode[]>(() => {
    const positions = diagramPositions(diagram, 364, 224);
    return diagram.nodes.map((n, index) => ({
      id: `v-${index}`, type: "visual", position: positions[index], data: { title: n.title, detail: n.detail, index },
      ariaLabel: n.title, ...previewNodeSize,
    }));
  }, [diagram]);
  const [layoutNodes, , updateLayout] = useNodesState(initialNodes);
  // Only the preview owns selection. Keep it out of the layout state so an
  // old React Flow selection cannot overwrite the next click.
  const nodes = useMemo(() => layoutNodes.map((node, i) =>
    i === selected ? { ...node, selected: true } : node), [layoutNodes, selected]);
  const onNodesChange = useCallback<OnNodesChange<DiagramNode>>(changes => {
    const selection = changes.filter(change => change.type === "select");
    if (selection.length) {
      const next = selection.find(change => change.selected);
      onSelect(initialNodes.find(node => node.id === next?.id)?.data.index);
    }
    const layoutChanges = changes.filter(change => change.type !== "select");
    if (layoutChanges.length) updateLayout(layoutChanges);
  }, [initialNodes, onSelect, updateLayout]);
  useEffect(() => {
    const moved = layoutNodes.some(({ position }, i) =>
      position.x !== initialNodes[i].position.x || position.y !== initialNodes[i].position.y);
    layout.current = moved ? layoutNodes.map(node => node.position) : undefined;
  }, [layoutNodes, initialNodes, layout]);
  const edges = useMemo(() => {
    const ids = new Map(diagram.nodes.map((n, i) => [n.id, `v-${i}`]));
    return buildVisualEdges(diagram.edges.map(({ from, to, label }, i) =>
      ({ id: `link-${i}`, source: ids.get(from)!, target: ids.get(to)!, label })));
  }, [diagram]);
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(() => { void fitView({ padding: .18, maxZoom: 1.15 }); });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [fitView]);
  return <div className="canvas-answer-graph" ref={container} data-testid="canvas-answer-graph">
    <ReactFlow<DiagramNode> nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={visualEdgeTypes}
      nodesConnectable={false} edgesFocusable={false} deleteKeyCode={null} multiSelectionKeyCode={null}
      colorMode={theme === "light" ? "light" : "dark"} onNodesChange={onNodesChange}
      fitView fitViewOptions={{ padding: .18, maxZoom: 1.15 }} minZoom={.08} maxZoom={2.2}
      panOnScroll zoomOnDoubleClick={false} proOptions={{ hideAttribution: true }}>
      <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--canvas-grid)" />
    </ReactFlow>
    <div className="canvas-answer-zoom">
      <button type="button" title={zh ? "缩小" : "Zoom out"} onClick={() => void zoomOut()}>−</button>
      <button type="button" title={zh ? "适应视图" : "Fit view"} onClick={() => void fitView({ padding: .18, maxZoom: 1.15 })}>
        <IconExpand className="size-4" />
      </button>
      <button type="button" title={zh ? "放大" : "Zoom in"} onClick={() => void zoomIn()}><IconPlus className="size-4" /></button>
    </div>
  </div>;
}

function AnswerTable({ table, selected, onSelect, zh }: SelectionProps & { table: CanvasAnswerTable }) {
  const [sort, setSort] = useState<{ column: number; direction: number }>();
  const rows = useMemo(() => {
    const indices = table.rows.map((_, index) => index);
    if (!sort) return indices;
    const collator = new Intl.Collator(zh ? "zh" : "en", { numeric: true });
    return indices.sort((a, b) => sort.direction * collator.compare(table.rows[a][sort.column], table.rows[b][sort.column]));
  }, [sort, table, zh]);
  return <div className="canvas-preview-table">
    <table aria-label={table.title}>
      <thead><tr>{table.columns.map((column, i) => <th key={i} scope="col"
        aria-sort={sort?.column === i ? sort.direction === 1 ? "ascending" : "descending" : "none"}>
        <button type="button" onClick={() => setSort({ column: i, direction: sort?.column === i ? -sort.direction : 1 })}>
          {column}<IconArrowUp className={sort?.column === i && sort.direction < 0 ? "size-3 rotate-180" : "size-3"} />
        </button>
      </th>)}</tr></thead>
      <tbody>{rows.map(i => <tr key={i} data-selected={selected === i}
        onClick={() => onSelect(selected === i ? undefined : i)}>
        {table.rows[i].map((value, j) => <td key={j}>{j === 0
          ? <button type="button" aria-pressed={selected === i} aria-label={zh ? `选择第 ${i + 1} 行` : `Select row ${i + 1}`}>
            {value || "—"}</button> : value}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

export default function CanvasAnswerView(props: Props) {
  const { boardName, language, onReturn, onDraft, onOpenFullCanvas, onRetry, error, pinned, loading } = props;
  const [editedAnswer, setAnswer] = useState(props.answer);
  const answer = props.answer.view === "validation_visual" ? props.answer : editedAnswer;
  const [busy, setBusy] = useState(false);
  const [importError, setImportError] = useState("");
  const interactive = "graph" in answer;
  const scanned = answer.view === "impact" || answer.view === "structure";
  const markdownMap = answer.view === "structure" && answer.graph.nodes.some(n => n.kind === "structure" && (n.domain === "markdown" || n.snapshot?.domain === "markdown"));
  const gdscriptMap = answer.view === "structure" && answer.graph.nodes.some(n => n.kind === "structure" && (n.domain === "gdscript" || n.snapshot?.domain === "gdscript"));
  const typescriptMap = answer.view === "structure" && answer.graph.nodes.some(n => n.kind === "structure" && (n.domain === "typescript" || n.snapshot?.domain === "typescript"));
  const reviewing = !markdownMap && answer.view === "structure" && answer.graph.nodes.some(n => n.kind === "structure" && n.review);
  const noWorkspace = scanned && !props.workspace;
  const pending = scanned && !answer.graph.nodes.some(n => (n.kind === "impact" || n.kind === "structure") && n.snapshot);
  const zh = language === "zh";
  const review = useValidationReview(props.source, answer.view === "validation_visual" ? answer : undefined);
  const [selection, setSelected] = useState<number>();
  const selected = review?.selected ?? selection;
  const [scale, setScale] = useState(1);
  const stored = answer.view === "attachment" && answer.artifact.assetId ? answer.artifact : undefined;
  const [resolved, setResolved] = useState<{ id: string; url?: string }>();
  useEffect(() => {
    if (!stored?.assetId) return;
    const id = stored.assetId;
    let active = true;
    originalImage(stored).then(url => { if (active) setResolved({ id, url }); },
      () => { if (active) setResolved({ id }); });
    return () => { active = false; };
  }, [stored]);
  const fullImage = resolved && resolved.id === stored?.assetId ? resolved : undefined;
  const pixelArt = answer.view === "attachment" && answer.artifact.width && answer.artifact.pixelArt !== false;
  const pixelScale = answer.view === "attachment" && pixelArt && answer.artifact.width
    ? Math.max(1, Math.min(16, Math.floor(320 / Math.max(answer.artifact.width, answer.artifact.height || 1))))
    : 1;
  const [attachValidationImage, setAttachValidationImage] = useState(false);
  const [resolvedVisualUrls, setResolvedVisualUrls] = useState<Readonly<Record<string, string>>>({});
  const titleRef = useRef<HTMLHeadingElement>(null);
  const layout = useRef<CanvasPoint[] | undefined>(undefined);
  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, []);
  const option = answer.view === "compare" && selected !== undefined ? String.fromCharCode(65 + selected) : null;
  const node = answer.view === "diagram" && selected !== undefined ? answer.nodes[selected] : null;
  const activeValidationFrame = answer.view === "validation_visual"
    ? answer.frames[Math.min(Math.max(0, selected ?? 0), Math.max(0, answer.frames.length - 1))]
    : null;
  useLayoutEffect(() => setAttachValidationImage(false), [props.source, activeValidationFrame?.id]);
  const activeValidationImageUrl = activeValidationFrame
    ? resolvedVisualUrls[activeValidationFrame.id] || activeValidationFrame.previewDataUrl || activeValidationFrame.thumbnailDataUrl
    : undefined;
  const annotated = answer.view === "validation_visual" ? answer.frames.flatMap((frame, index) => {
    const items = review?.annotations.get(frame.id)?.items;
    return items?.length ? [{ frame, frameNumber: index + 1, items }] : [];
  }) : [];
  const currentNotes = annotated.find(item => item.frame === activeValidationFrame);
  const showBatch = answer.view === "validation_visual" && answer.frames.length > 1 && annotated.length > 0;
  const noteCount = annotated.reduce((sum, { items }) => sum + items.length, 0);
  function quoteAllAnnotations() {
    const images: CanvasDraftImage[] = [];
    const sections = annotated.map(({ frame, frameNumber, items }) => {
      const path = frame.evidence.screenshotPath || frame.evidence.title;
      const dataUrl = resolvedVisualUrls[frame.id] || frame.previewDataUrl || frame.thumbnailDataUrl;
      if (dataUrl) images.push({ path, dataUrl, frameNumber });
      return [
        `### ${frame.evidence.title}`,
        path !== frame.evidence.title ? path : "",
        !dataUrl ? (zh ? "截图不可用，已保留批注" : "Image unavailable. Annotations retained.") : "",
        formatAnnotations(items, frameNumber, zh),
      ].filter(Boolean).join("\n\n");
    });
    onDraft(sections.join("\n\n"), { images, returnToChat: true });
  }
  const metricKeys = answer.view === "compare"
    ? Array.from(new Set(answer.options.flatMap(item => Object.keys(item.metrics ?? {})))) : [];
  const boardAction = pinned
    ? (zh ? "继续编辑这条回答的独立草稿" : "Continue editing existing nodes in the answer draft")
    : (zh ? `在「${boardName}」中创建独立草稿，自动保存编辑` : `Create a separate, autosaved draft in ${boardName}`);
  const referenceLabel = option ? (zh ? `引用 ${option} 到会话` : `Quote ${option} in chat`)
    : answer.view === "validation_visual"
      ? (attachValidationImage
        ? (zh ? "引用说明与当前截图" : "Quote notes & image")
        : showBatch ? (zh ? `仅引用图 #${(selected ?? 0) + 1} 的说明` : `Quote frame #${(selected ?? 0) + 1} only`)
          : (zh ? "引用验证说明到会话" : "Quote notes in chat"))
    : selected === undefined ? (zh ? "引用到会话" : "Quote in chat") : (zh ? "引用所选内容" : "Quote selection");
  // An older image import must not switch a new answer or session to its draft.
  const importRequest = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => importRequest.current?.abort(), [props.answer]);
  const handleOpenFullCanvas = useCallback(async () => {
    if (pinned || (answer.view !== "validation_visual" && answer.view !== "attachment")) {
      onOpenFullCanvas(answer, layout.current);
      return;
    }
    const request = new AbortController();
    importRequest.current = request;
    setBusy(true);
    setImportError("");
    try {
      if (answer.view === "attachment") {
        const { name, mimeType, dataUrl } = answer.artifact;
        if (answer.artifact.assetId) {
          if (!fullImage?.url) throw Error(zh ? "原图尚不可用" : "Original unavailable");
          onOpenFullCanvas({ ...answer, assetMeta: { assetId: answer.artifact.assetId, mime: mimeType,
            fileName: name, sizeBytes: answer.artifact.byteLength, assetKind: "image" } }, layout.current);
          return;
        }
        // Keep SVG as inert source in the editable board. It never becomes a document.
        const svg = mimeType === "image/svg+xml";
        const assetMeta = await ingestCanvasAssetBytes(svg ? name + ".txt" : name,
          svg ? "text/plain" : mimeType, Array.from(snapshotBytes(dataUrl)));
        if (!request.signal.aborted) onOpenFullCanvas({ ...answer, assetMeta }, layout.current);
        return;
      }
      const preparedFrames = await Promise.all(answer.frames.map(async (frame, idx) => {
        if (frame.assetMeta) return frame;
        let dataUrl = resolvedVisualUrls[frame.id] || frame.previewDataUrl;
        if (!dataUrl && frame.evidence.screenshotPath && props.workspace) {
          const loaded = await loadValidationWorkspaceImage(props.workspace, frame.evidence.screenshotPath, frame.evidence.imageDigest);
          if (loaded.status === "ready") dataUrl = loaded.dataUrl;
        }
        dataUrl = dataUrl || frame.thumbnailDataUrl;
        if (!dataUrl || request.signal.aborted) return frame;
        const descriptor = getValidationVisualSourceDescriptor(frame.evidence.source);
        const decoded = decodeImageDataUrlToAssetBytes(dataUrl, `${descriptor.filePrefix}-${idx + 1}`);
        if (!decoded) return frame;
        try {
          const assetMeta = await ingestCanvasAssetBytes(decoded.fileName, decoded.mime, decoded.bytes);
          return { ...frame, assetMeta };
        } catch {
          return frame;
        }
      }));
      if (!request.signal.aborted) onOpenFullCanvas({ ...answer, frames: preparedFrames }, layout.current);
    } catch (e) {
      if (!request.signal.aborted) setImportError(String(e));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }, [fullImage, answer, onOpenFullCanvas, pinned, props.workspace, resolvedVisualUrls]);
  return <section className="canvas-answer-view" data-testid="canvas-answer-view" data-view={answer.view}>
    <header className="canvas-answer-header" data-tauri-drag-region>
      <CanvasAnswerNavigation language={language} view={answer.view} active="preview" onReturn={onReturn}
        create={!pinned} title={boardAction} disabled={loading || Boolean(error) || busy || noWorkspace || (!!stored && !fullImage?.url)}
        onSwitch={() => void handleOpenFullCanvas()} />
      <span className="canvas-answer-scope">{boardName}</span>
      <CanvasFocusButton language={language} focused={props.focused} canFocus={props.canFocus} onFocusChange={props.onFocusChange} />
    </header>
    <div className="canvas-answer-intro">
      <div className="canvas-answer-kicker">
        {answer.view === "diagram" ? <IconRelations className="size-4" />
          : answer.view === "validation_visual" || answer.view === "attachment" ? <IconImageIcon className="size-4" />
          : <IconCanvas className="size-4" />}
        {zh ? "会话预览" : "Answer preview"}
        <span>·</span>
        {answer.view === "compare" ? (zh ? "方案对比" : "Comparison")
          : answer.view === "visual" ? (zh ? "交互预览" : "Interactive preview")
          : answer.view === "chart" ? (zh ? "交互图表" : "Interactive chart")
          : answer.view === "attachment" ? (zh ? "本轮产物" : "Turn output")
          : answer.view === "validation_visual" ? (zh ? "批注仅在当前窗口暂存" : "Annotations stay in this window")
          : answer.view === "table" ? (zh ? "数据表" : "Table")
          : answer.view === "compute" ? (zh ? "本地试算" : "Local calculation")
          : answer.view === "model3d" ? (zh ? "3D 模型" : "3D model")
          : reviewing ? (zh ? "变更与测试" : "Changes & tests")
          : markdownMap ? (zh ? "文档图谱" : "Document map")
          : gdscriptMap ? (zh ? "GDScript 结构" : "GDScript structure")
          : typescriptMap ? (zh ? "TS/JS 结构" : "TS/JS structure")
          : answer.view === "structure" ? (zh ? "代码结构" : "Code structure")
          : answer.view === "impact" ? (zh ? "依赖分析" : "Dependencies") : (zh ? "关系图" : "Diagram")}
      </div>
      <h2 ref={titleRef} tabIndex={-1}>{answer.title}</h2>
      {answer.summary && answer.view !== "validation_visual" && <p>{answer.summary}</p>}
    </div>
    {answer.view === "validation_visual" && review ? (
      <CanvasValidationVisualView
        answer={answer}
        review={review}
        language={language}
        workspace={props.workspace}
        onPreviewFile={props.onPreviewFile}
        onResolvedUrlsChange={setResolvedVisualUrls}
      />
    ) : answer.view === "diagram" ? <>
      <ReactFlowProvider>
        <Diagram diagram={answer} layout={layout} zh={zh} selected={selected} onSelect={setSelected} />
      </ReactFlowProvider>
      {node && <div className="canvas-node-detail">
        <div>
          <strong>{node.title}</strong>{node.detail && <span>{node.detail}</span>}
          {answer.view === "diagram" && answer.edges.filter(edge => edge.from === node.id || edge.to === node.id)
            .map(({ from, to, label }, i) => <p key={i}>
              {answer.nodes.find(item => item.id === from)?.title} → {answer.nodes.find(item => item.id === to)?.title}
              {label && <span> · {label}</span>}
            </p>)}
        </div>
        <button type="button" onClick={() => setSelected(undefined)} title={zh ? "取消选择" : "Clear selection"}><IconClose className="size-4" /></button>
      </div>}
    </> : <div className="canvas-answer-scroll">
      {answer.view === "attachment" && (answer.artifact.mimeType.startsWith("image/") ?
        <div className="turn-asset-view">
          {stored && fullImage && !fullImage.url && <span role="alert">{zh ? "原图不可用，当前只显示缩略图" : "Original unavailable. Thumbnail only."}</span>}
          <div className="turn-asset-grid">
            <img src={fullImage?.url || answer.artifact.dataUrl} alt={answer.title} data-testid="canvas-artifact-image"
              style={{ width: (answer.artifact.width ?? 768) * Math.max(1 / 16, pixelScale * scale), imageRendering: pixelArt ? "pixelated" : "auto" }} />
          </div>
          <div className="flex items-center justify-center gap-3 py-3 text-xs">
            <button type="button" onClick={() => setScale(s => Math.max(pixelArt ? 1 / pixelScale : 0.0625, s / 2))} aria-label={zh ? "缩小" : "Zoom out"}>−</button>
            <button type="button" onClick={() => setScale(1)}>{pixelArt ? scale * pixelScale + "×" : Math.round(scale * 100) + "%"}</button>
            <button type="button" onClick={() => setScale(s => Math.min(4, s * 2))} aria-label={zh ? "放大" : "Zoom in"}>+</button>
          </div>
        </div> : <pre className="whitespace-pre-wrap break-words text-xs">{new TextDecoder().decode(snapshotBytes(answer.artifact.dataUrl))}</pre>)}
      {answer.view === "model3d" && <ModelAnswerPreview board={answer.model} language={language} />}
      {(answer.view === "chart" || answer.view === "visual") && <div className="vz-preview">
        <VisualizeWidget widget={answer} language={language}
          onChange={state => setAnswer(current => current.view === "visual" || current.view === "chart"
            ? { ...current, state } : current)} />
      </div>}
      {interactive && (!loading || answer.view === "compute" || !!error) && <CanvasExperimentView graph={answer.graph} language={language}
        onHandOffToChat={props.onHandOffToChat}
        workspace={props.workspace} onPreview={props.onPreviewFile} onBusy={setBusy} startScan={!loading && (!pinned || pending)}
        onChange={update => setAnswer(current => "graph" in current ? { ...current, graph: update(current.graph) } : current)} />}
      {answer.view === "compare" && <div className="canvas-alternatives">
        {answer.options.map((item, index) => <button key={index} type="button" className="canvas-alternative"
          aria-pressed={selected === index} onClick={() => setSelected(index === selected ? undefined : index)}>
          <span className="canvas-alternative-mark">
            <b>{String.fromCharCode(65 + index)}</b>
            <span className="canvas-alternative-choice">{selected === index && <IconCheck className="size-3" />}</span>
          </span>
          <strong>{item.title}</strong>
          <span className="canvas-alternative-detail">{item.detail}</span>
          {metricKeys.length > 0 && <span className="canvas-alternative-metrics">
            {metricKeys.map(key => <span key={key}><span>{key}</span><b>
              {item.metrics && Object.prototype.hasOwnProperty.call(item.metrics, key) ? item.metrics[key] : "—"}
            </b></span>)}
          </span>}
        </button>)}
      </div>}
      {answer.view === "table" && <AnswerTable table={answer} selected={selected} onSelect={setSelected} zh={zh} />}
      {answer.view === "mermaid" && <div className="canvas-answer-mermaid">
        <div style={{ width: `${scale * 100}%` }}><MermaidBlock code={answer.code} /></div>
        <div className="canvas-answer-zoom">
          <button type="button" title={zh ? "缩小" : "Zoom out"} onClick={() => setScale(s => Math.max(.5, s - .25))}>−</button>
          <button type="button" title={zh ? "重置" : "Reset"} onClick={() => setScale(1)}>{Math.round(scale * 100)}%</button>
          <button type="button" title={zh ? "放大" : "Zoom in"} onClick={() => setScale(s => Math.min(4, s + .25))}>+</button>
        </div>
      </div>}
    </div>}
    {importError && <div className="canvas-error-banner" role="alert">{importError}</div>}
    {error && <div className="canvas-error-banner" role="alert">
      {error} <button type="button" onClick={onRetry}>{zh ? "重试" : "Retry"}</button>
    </div>}
    <footer className="canvas-answer-footer">
      <span>{answer.view === "diagram" ? (zh ? "说明性连线，不参与执行" : "Illustrative links only")
        : answer.view === "validation_visual"
          ? showBatch
            ? (zh ? `${annotated.length} 张截图 · ${noteCount} 条批注 · 本次会话暂存`
              : `${annotated.length} ${annotated.length === 1 ? "frame" : "frames"} · ${noteCount} ${noteCount === 1 ? "note" : "notes"} · Session only`)
          : (currentNotes
            ? (zh ? "批注在本次会话暂存。引用包含全部区域，勾选后附图。" : "Notes stay in this session. Quotes include all regions. Attach the image separately.")
            : (zh ? "勾选后才将当前截图加入下次提问" : "Opt in to attach this single screenshot"))
        : answer.view === "model3d" ? (zh ? "打开画布草稿可调整参数、连接节点，并导出模型" : "Open the canvas draft to edit parameters, wire nodes and export")
        : interactive && pinned ? (zh ? "打开画布草稿可继续编辑已保存的节点" : "Open the canvas draft to edit your saved nodes")
        : reviewing ? (zh ? "只追踪静态直接调用。测试记录对应扫描快照。" : "Static direct calls only. Results refer to the scanned snapshot.")
        : markdownMap ? (zh ? "只解析本地文档链接与代码引用，点击行号查看原文。" : "Local doc links and code refs only. Select a line to view source.")
        : answer.view === "structure" ? (zh ? "静态分析可能遗漏动态调用，点击行号查看源码" : "Static analysis can miss dynamic calls. Select a line to see source.")
        : answer.view === "impact" && answer.graph.nodes.length > 1 ? (zh ? "静态引用仅供排查，耗时为估算" : "Static references only. Times are estimates.")
        : answer.view === "impact" ? (zh ? "仅统计静态引用，点击路径可查看源码" : "Static references only. Open a path to inspect its source.")
        : interactive ? (zh ? "本地即时计算，引用保留当前数值" : "Computed locally. Quotes capture current values.")
        : (zh ? "引用后可在会话中编辑" : "Edit the quote before sending")}</span>
      {answer.view === "validation_visual" && activeValidationImageUrl && (
        <label className="canvas-vv-attach-toggle" data-testid="canvas-vv-attach-image-toggle">
          <input
            type="checkbox"
            checked={attachValidationImage}
            onChange={(event) => setAttachValidationImage(event.target.checked)}
          />
          <span>{showBatch
            ? (zh ? `附带图 #${(selected ?? 0) + 1}` : `Attach frame #${(selected ?? 0) + 1}`)
            : (zh ? "附带当前截图（1 张）" : "Attach current image (1)")}</span>
        </label>
      )}
      <button type="button" className={showBatch ? undefined : "canvas-answer-quote"}
        disabled={busy || noWorkspace || pending || (!!stored && !fullImage?.url)}
        onClick={() => {
          const annotation = currentNotes && formatAnnotations(currentNotes.items, currentNotes.frameNumber, zh);
          const snapshot = [canvasAnswerMarkdown(answer, selected, language), annotation].filter(Boolean).join("\n\n");
          if (answer.view === "validation_visual" && attachValidationImage && activeValidationFrame && activeValidationImageUrl) {
            onDraft(snapshot, {
              images: [{
                path: activeValidationFrame.evidence.screenshotPath || activeValidationFrame.evidence.title,
                dataUrl: activeValidationImageUrl,
              }],
            });
            return;
          }
          if (answer.view === "attachment" && answer.artifact.mimeType === "image/png") {
            onDraft(snapshot, { images: [{ path: answer.title, dataUrl: fullImage?.url || answer.artifact.dataUrl }] });
          } else onDraft(snapshot);
        }}
        data-testid="quote-canvas-answer">
        <IconConversation className="size-4" />{answer.view === "attachment" && answer.artifact.mimeType === "image/png"
          ? (zh ? "引用图片到会话" : "Quote image in chat") : referenceLabel}
      </button>
      {showBatch && <button type="button" className="canvas-answer-quote" data-testid="quote-annotated-frames"
        disabled={busy} onClick={quoteAllAnnotations}>
        <IconImageIcon className="size-4" aria-hidden="true" />
        {zh ? `引用全部批注与截图（${annotated.length} 张）` : `Quote all notes & images (${annotated.length})`}
      </button>}
    </footer>
  </section>;
}
