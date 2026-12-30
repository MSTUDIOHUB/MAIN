import { useEffect, useMemo, useRef, useState } from "react";
import type { CanvasBoard } from "../../../lib/canvasBoard";
import { compileModel, type ModelProgram } from "../../../lib/canvasModel";
import type { ModelLanguage } from "../../../lib/canvasModelNodes";
import { modelFormats, type ModelFormat, type ModelResult } from "../../../lib/scultaEngine";
import { IconCheck, IconDownload, IconRefresh } from "../../Icons";
import { saveModelFile } from "./exportModel";
import type { CameraView, ModelViewport } from "./modelViewport";
import { ModelWorkerQueue } from "./modelWorkerQueue";
import "./model.css";

export function useModelQueue() {
  const [queue] = useState(() => new ModelWorkerQueue());
  useEffect(() => () => queue.dispose(), [queue]);
  return queue;
}

export function modelError(error: unknown, zh: boolean) {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error: /, "");
  if (message.includes("SCULTA_IMAGE")) return zh ? "图片分辨率异常，请重新选择。" : "Invalid image size. Choose another photo.";
  if (message.includes("SCULTA_TIMEOUT")) return zh ? "计算超时，请减少分段或阵列数量。" : "Timed out. Reduce segments or copies.";
  if (message.includes("SCULTA_EXPORT_SIZE")) return zh ? "导出结果为空或超过 64 MB。" : "Empty export or larger than 64 MB.";
  if (message.includes("SCULTA_WORKER")) return zh ? "建模引擎未能加载，请重试。" : "Could not load the modeling engine. Try again.";
  if (message.includes("SCULTA_INVALID_SOLID")) return zh ? "未得到封闭实体。请检查切割位置、壁厚或尺寸。" : "No closed solid. Check the cut, thickness or dimensions.";
  return message.slice(0, 350);
}

function useResult(queue: ModelWorkerQueue, code: string, thumbnail: boolean, enabled = true, projection?: ModelProgram["projection"]) {
  const [state, setState] = useState<{
    request: string; result?: ModelResult; thumbnail?: boolean; error?: unknown;
  }>({ request: "" });
  const [retry, setRetry] = useState(0);
  const request = [thumbnail, retry, code, projection?.key].join("|");
  const running = useRef<{ controller: AbortController; start: number } | undefined>(undefined);
  useEffect(() => () => { running.current?.controller.abort(); }, [queue]);
  useEffect(() => {
    if (!code || !enabled || request === state.request) {
      running.current?.controller.abort();
      running.current = undefined;
      return;
    }
    // Let a frame complete during slider drags, then request just the newest
    // inputs. Superseded heavy operations get a bounded grace period.
    const settle = running.current ? Math.max(0, 240 - (performance.now() - running.current.start)) : 0;
    const delay = window.setTimeout(() => {
      running.current?.controller.abort();
      const controller = new AbortController();
      running.current = { controller, start: performance.now() };
      queue.run({ code, projection, format: thumbnail ? "thumbnail" : "glb" }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        running.current = undefined;
        setState({ request, result, thumbnail });
      }, error => {
        if (controller.signal.aborted) return;
        running.current = undefined;
        setState({ request, error });
      });
    }, Math.max(thumbnail ? 100 : 0, settle));
    return () => clearTimeout(delay);
  }, [request, state.request, code, thumbnail, queue, enabled]);
  return {
    frame: enabled && code && thumbnail === state.thumbnail ? state.result : undefined,
    result: state.request === request && enabled ? state.result : undefined,
    error: state.request === request && enabled ? state.error : undefined,
    retry: () => setRetry(v => v + 1),
  };
}

function Png({ result }: { result: ModelResult }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([result.bytes], { type: "image/png" }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [result]);
  return url ? <img draggable={false} src={url} alt="" /> : null;
}

export function ModelThumbnail({ code, queue }: { code: string; queue: ModelWorkerQueue }) {
  const { result } = useResult(queue, code, true);
  return result ? <Png result={result} /> : null;
}

const formats: Record<ModelFormat, [string, string]> = {
  godot: ["Godot 4 · GLB 含静态碰撞", "Godot 4 · GLB + static colliders"],
  unitypackage: ["Unity URP · 含碰撞体", "Unity URP + colliders"],
  dae: ["米制网格", "Mesh in meters"],
  glb: ["模型与材质", "Model + materials"], stl: ["3D 打印", "3D printing"],
  "3mf": ["3D 打印", "3D printing"], step: ["CAD 交换", "CAD exchange"],
  obj: ["网格", "Mesh"], png: ["等轴测图", "Isometric image"], sculta: ["建模脚本", "Source script"],
};
const views: [CameraView, string, string][] = [
  ["iso", "等轴", "Iso"], ["front", "正视", "Front"], ["right", "右视", "Right"],
  ["back", "后视", "Back"], ["left", "左视", "Left"], ["top", "俯视", "Top"],
];

export function formatMeasure(value: number) {
  return Number(value.toPrecision(5)).toLocaleString("en", { maximumFractionDigits: 4, useGrouping: false });
}

interface PreviewProps {
  queue: ModelWorkerQueue; program: ModelProgram; language: ModelLanguage; title: string;
  active?: boolean; onActivate?: () => void; large?: boolean; suspended?: boolean; reviewing?: boolean; draft?: boolean; onReady?: (ready: boolean) => void;
}

export function ModelPreview({ queue, program, language, title, active = true, onActivate, large, suspended, reviewing, draft, onReady }: PreviewProps) {
  const zh = language === "zh";
  const host = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<ModelViewport>();
  const [fallback, setFallback] = useState(false);
  const [grid, setGrid] = useState(true);
  const [wire, setWire] = useState(false);
  const [format, setFormat] = useState<ModelFormat>(() => program.steps.some(n => n.op === "room" || n.op === "elevations") ? "unitypackage" : "glb");
  const [exporting, setExporting] = useState(false);
  const [saved, setSaved] = useState("");
  const [exportError, setExportError] = useState("");
  const saveJob = useRef<AbortController | null>(null);
  const { code, projection } = program;
  const thumb = !active || fallback;
  const { frame, result, error: failed, retry } = useResult(queue, code, thumb, !suspended, projection);
  const error = program.error || (failed && modelError(failed, zh)) || "";
  const [loaded, setLoaded] = useState<ModelResult>();
  const ready = !!result && (thumb || result === loaded);
  useEffect(() => { onReady?.(ready); }, [ready, onReady]);
  const [needsRenderer, setNeedsRenderer] = useState(false);
  useEffect(() => {
    if (frame && !thumb) setNeedsRenderer(true);
  }, [frame, thumb]);
  useEffect(() => {
    if (!needsRenderer || thumb || suspended) return;
    let cancelled = false, instance: ModelViewport | undefined;
    const onLost = () => { if (!cancelled) setFallback(true); };
    import("./modelViewport").then(({ createModelViewport }) => {
      if (!cancelled && host.current) {
        instance = createModelViewport(host.current, onLost);
        setViewer(instance);
      }
    }).catch(onLost);
    return () => {
      cancelled = true;
      instance?.dispose();
      setViewer(undefined);
      setLoaded(undefined);
    };
  }, [needsRenderer, thumb, suspended]);
  useEffect(() => {
    if (!viewer || !frame || thumb || suspended) return;
    let cancelled = false;
    viewer.load(frame.bytes).then(() => {
      if (!cancelled) setLoaded(frame);
    }).catch(() => { if (!cancelled) setFallback(true); });
    return () => { cancelled = true; };
  }, [frame, viewer, thumb, suspended]);
  useEffect(() => { viewer?.setWire(wire); }, [viewer, wire]);
  useEffect(() => { viewer?.setGrid(grid); }, [viewer, grid]);
  useEffect(() => {
    setSaved("");
    setExportError("");
    setExporting(false);
    return () => { saveJob.current?.abort(); };
  }, [code, format, projection?.key]);
  async function download() {
    if (!ready || !result || exporting) return;
    const job = saveJob.current = new AbortController();
    setExporting(true);
    setExportError("");
    setSaved("");
    try {
      const file = format === "glb" && !thumb ? result : await queue.run({ code, format, projection }, job.signal);
      if (job.signal.aborted) return;
      const path = await saveModelFile(format, title, file.bytes);
      if (path && !job.signal.aborted) setSaved(path);
    } catch (e) {
      if (!job.signal.aborted) setExportError(modelError(e, zh));
    } finally {
      if (!job.signal.aborted) setExporting(false);
    }
  }
  const help = zh ? "拖动旋转 · 滚轮缩放 · 右键平移" : "Drag to orbit · Scroll to zoom · Right drag to pan";
  const fit = zh ? "适应窗口" : "Fit view";
  const status = zh ? "正在建模…" : "Building…";
  return <div className={'model-preview nodrag nopan nowheel' + (large ? ' is-large' : '')}
    data-testid="model-preview" data-ready={ready} data-renderer={thumb ? "image" : "webgl"}
    onDoubleClick={event => event.stopPropagation()} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
    <div className="model-scene" data-invalid={!!error}>
      <div className="model-viewport" ref={host} aria-label={zh ? "三维视图" : "3D viewport"} />
      {thumb && result && <Png result={result} />}
      {active && !fallback && ready && <>
        <div className="model-view-bar">
          {views.filter(([v]) => large && projection || (v !== "back" && v !== "left")).map(([view, cn, en]) => <button key={view} type="button" onClick={() => viewer?.orient(view)}>{zh ? cn : en}</button>)}
          <button type="button" title={fit} aria-label={fit} onClick={() => viewer?.orient("fit")}><IconRefresh className="canvas-glyph" /></button>
        </div>
        <div className="model-view-bar model-display-mode">
          <button type="button" aria-pressed={wire} onClick={() => setWire(!wire)}>{zh ? "线框" : "Wire"}</button>
          <button type="button" aria-pressed={grid} onClick={() => setGrid(!grid)}>{zh ? "网格" : "Grid"}</button>
        </div>
        <span className="model-help">{help}</span>
      </>}
      {fallback && active && result && <button type="button" className="model-static" onClick={() => setFallback(false)}>
        {zh ? "静态预览 · 重试 3D" : "Static preview · Retry 3D"}</button>}
      {!active && !suspended && ready && <button type="button" className="model-activate" onClick={onActivate}>
        <span>{zh ? "进入 3D 预览" : "Activate 3D"}</span></button>}
      {error ? <div className="model-preview-message" role="alert">
        <span>{String(error)}</span>
        {!!failed && <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button>}
      </div> : !ready && !suspended ? <span className="model-progress" role="status">{status}</span> : null}
    </div>
    <div className="model-stats">
      {ready && result ? <>
        <strong data-testid="model-size" title="X × Y × Z">{result.size.map(formatMeasure).join(" × ")} mm</strong>
        <span title={zh ? "封闭网格" : "Closed mesh"}><IconCheck className="canvas-glyph" />{result.triangles.toLocaleString()} {zh ? "三角面" : "tris"}</span>
        {result.parts > 1 ? <span>{result.parts} {zh ? "个部件" : "parts"}</span>
          : large && <span>{formatMeasure(result.volume / 1000)} cm³ · {result.components} {zh ? "个连通体" : result.components === 1 ? "part" : "parts"}</span>}
      </> : <span>{error ? zh ? "请检查上游节点" : "Check upstream nodes" : "Sculta"}</span>}
    </div>
    {draft ? null : reviewing ? <div className="model-export-hint">{zh ? "比较修改结果，应用后即可导出。" : "Review and apply the edits before exporting."}</div> : <>
    {format === "godot" && <div className="model-export-hint">{zh ?
      "将 GLB 放进 Godot 4 项目，等待编辑器导入后拖入场景。自动生成静态碰撞体。" :
      "Copy the GLB into a Godot 4 project. After editor import, drag it into a scene with static collision."}</div>}
    {projection && !["unitypackage", "godot", "glb", "png"].includes(format) && <div className="model-export-hint">{zh ?
      "此格式不含照片贴图。需要贴图请选 GLB、Unity 或 Godot。" :
      "No photo textures in this format. Choose GLB, Unity or Godot to keep textures."}</div>}
    {format === "dae" && <div className="model-export-hint">{zh ?
      "Y 轴向上，底面归零。URP 项目建议选择 Unity 导入包。" :
      "Y up, base at zero. For URP, use the Unity package."}</div>}
    {format === "unitypackage" && <div className="model-export-hint">{zh ?
      "在 Unity 6 URP 项目中导入，再把 MAIN 文件夹下的模型拖入场景。" :
      "Import into Unity 6 URP, then drag the model from its MAIN folder into the scene."}</div>}
    {result && result.parts > 1 && (format === "stl" || format === "3mf") && <div className="model-export-hint">{zh ?
      "这是分件模型，部件间可能接触或重叠。打印前请检查切片。" :
      "Assembly parts may touch or overlap. Check the sliced layers before printing."}</div>}
    {result && result.warnings.length > 0 && <details className="model-warnings"><summary>{zh ? "建模提示" : "Model warnings"}</summary>
      {result.warnings.join(" · ")}</details>}
    <div className="model-save">
      <select aria-label={zh ? "导出格式" : "Export format"} value={format} disabled={exporting} onChange={e => setFormat(e.target.value as ModelFormat)}>
        {modelFormats.map(key => <option key={key} value={key}>{key === "unitypackage" || key === "godot" ? "" : key.toUpperCase() + " · "}{formats[key][zh ? 0 : 1]}</option>)}
      </select>
      <button type="button" className="model-primary" data-testid="model-export" onClick={download} disabled={!ready || exporting}>
        <IconDownload className="canvas-glyph" />{exporting ? zh ? "导出中…" : "Saving…" : zh ? "导出" : "Export"}
      </button>
    </div>
    {saved && <div className="model-saved" role="status" title={saved}><IconCheck className="canvas-glyph" />{zh ? "已导出 " : "Exported "}{saved.split(/[\\/]/).pop()}</div>}
    {exportError && <div className="model-alert" role="alert">{exportError}</div>}
    </>}
  </div>;
}

export function ModelAnswerPreview({ board, language }: { board: CanvasBoard; language: ModelLanguage }) {
  const queue = useModelQueue();
  const output = board.nodes[board.nodes.length - 1];
  const program = useMemo(() => compileModel(board, output.id, language), [board, language, output.id]);
  return <div className="model-answer"><ModelPreview large queue={queue} title={output.title} language={language} program={program} /></div>;
}
