import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { addCanvasEdge, createAssetNode, type CanvasBoard } from "../../../lib/canvasBoard";
import { modelGroup } from "../../../lib/canvasModel";
import { isModelImage, parameters } from "../../../lib/canvasModelNodes";
import { traceSolid, type TraceImage } from "../../../lib/canvasModelTrace";
import { ingestCanvasAssetBytes } from "../../../lib/canvasStorage";
import { IconArrowRight, IconImageIcon } from "../../Icons";
import { useModel } from "./ModelContext";
import { modelError, ModelThumbnail } from "./ModelPreview";
import { imageSource, rasterize, type ModelImage } from "./modelImages";

interface Props {
  selected?: ModelImage;
  add: (group: CanvasBoard) => void;
  children: (src: string) => ReactNode;
}

type Input = ModelImage | File;

export function ModelImageStart({ selected, add, children }: Props) {
  const { board, workspace, language, queue } = useModel();
  const zh = language === "zh";
  const sources = board.nodes.filter(isModelImage);
  const [input, setInput] = useState<Input | undefined>(selected ?? (sources.length === 1 ? sources[0] : undefined));
  const [image, setImage] = useState<{ input: Input; src: string; pixels: TraceImage }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"trace" | "lathe" | "vision">("trace");
  const vision = mode === "vision";
  const [threshold, setThreshold] = useState(parameters.threshold.initial);
  const [polarity, setPolarity] = useState(parameters.polarity.initial);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const current = image?.input === input ? image : undefined;
  const source = input instanceof File ? undefined : input;
  const choose = zh ? "选择图片" : "Choose image";
  const fileName = input instanceof File ? input.name : input?.title;

  useEffect(() => {
    if (!input) return;
    let url: string | undefined;
    const request = new AbortController();
    pending.current = request;
    setError("");
    setImage(undefined);
    void (async () => {
      try {
        if (input instanceof File) {
          if (input.size > 16 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(input.type)) throw new Error();
          url = URL.createObjectURL(input);
        }
        const src = input instanceof File ? url! : await imageSource(input, workspace);
        const pixels = await rasterize(src);
        if (!request.signal.aborted) setImage({ input, src, pixels });
      } catch {
        if (!request.signal.aborted) setError(zh ? "无法读取图片。请选择 16 MB 以内的 PNG、JPEG 或 WebP。" :
          "Could not load the image. Choose a PNG, JPEG or WebP up to 16 MB.");
      }
    })();
    return () => {
      request.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [input, workspace, zh]);

  const trace = useMemo(() => {
    if (!current || vision) return;
    const group = modelGroup(mode, language);
    const node = group.nodes[0];
    if (node.kind !== "model3d") return;
    Object.assign(node.params, { threshold, polarity });
    try {
      const solid = traceSolid(current.pixels, node.params, node.color!, zh, mode === "lathe");
      return { group, code: "result = " + solid + "\n" };
    } catch (e) { return { error: modelError(e, zh) }; }
  }, [current, mode, vision, language, threshold, polarity, zh]);

  async function insert() {
    const request = pending.current;
    if (!input || busy || !trace?.group || !request) return;
    setBusy(true);
    setError("");
    try {
      const asset = input instanceof File ? createAssetNode({ x: 0, y: 0 },
        await ingestCanvasAssetBytes(input.name, input.type, Array.from(new Uint8Array(await input.arrayBuffer())))) : input;
      if (request.signal.aborted) return;
      const group = trace.group;
      const nodes = source ? group.nodes : group.nodes.map(n => ({ ...n, x: n.x + 340 }));
      const wired = addCanvasEdge({ ...group, nodes: [asset, ...nodes] }, asset.id, nodes[0].id, "image");
      add(source ? { ...group, edges: wired.edges } : wired);
    } catch (e) {
      if (!request.signal.aborted) { setBusy(false); setError(modelError(e, zh)); }
    }
  }

  return <div className="model-image-start">
    <div className="model-section-title">
      {zh ? "选择参考图" : "Reference image"}
      {!!sources.length && <select aria-label={zh ? "画布中的图片" : "Image on canvas"} disabled={busy} value={source?.id ?? ""}
        onChange={e => setInput(sources.find(n => n.id === e.target.value))}>
        <option value="">{zh ? "从本机选择" : "From device"}</option>
        {sources.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
      </select>}
    </div>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden ref={picker} data-testid="model-image-file"
      onChange={e => {
        if (e.target.files?.length) setInput(e.target.files[0]);
        e.target.value = "";
      }} />
    <div className="model-image-pair">
      <button type="button" className="model-image-drop" onClick={() => picker.current?.click()} disabled={busy}
        onDragOver={e => { e.preventDefault(); e.stopPropagation(); }}
        onDrop={e => {
          e.preventDefault();
          e.stopPropagation();
          if (!busy && e.dataTransfer.files?.length) setInput(e.dataTransfer.files[0]);
        }}>
        {current ? <img src={current.src} alt={fileName} /> : <IconImageIcon className="canvas-glyph" />}
        <strong>{fileName ?? choose}</strong>
        <small>{current ? (zh ? "更换图片" : "Replace image") : "PNG · JPEG · WebP  /  16 MB"}</small>
      </button>
      {trace && <>
        <IconArrowRight className="canvas-glyph" />
        <div className="model-image-output" data-testid="model-trace-output">
          {trace.code ? <ModelThumbnail code={trace.code} queue={queue} /> : <span>{trace.error}</span>}
        </div>
      </>}
    </div>
    {error && <div role="alert" className="model-alert">{error}</div>}
    <div className="model-section-title">{zh ? "选择建模方式" : "Modeling method"}</div>
    <div className="model-tabs">
      <button type="button" aria-pressed={mode === "trace"} disabled={busy} onClick={() => setMode("trace")}>
        {zh ? "轮廓拉伸 · 离线" : "Extrude outline · Offline"}</button>
      <button type="button" aria-pressed={mode === "lathe"} disabled={busy} onClick={() => setMode("lathe")}>
        {zh ? "轮廓旋转 · 离线" : "Lathe profile · Offline"}</button>
      <button type="button" aria-pressed={vision} disabled={busy} onClick={() => setMode("vision")}>
        {zh ? "AI 参考图" : "AI reference"}</button>
    </div>
    {vision ? <>
      <p>{zh ? "适合房屋、道具等照片。根据可见结构生成可编辑节点，背面和尺寸为估计值。" :
        "For photos of houses or props. Turns visible features into editable nodes. Hidden sides and dimensions are estimates."}</p>
      {current && children(current.src)}
    </> : <>
      <p>{mode === "lathe" ? (zh ? "适合花瓶、灯座等轴对称道具。用直立正视图的外轮廓旋转成实心模型，忽略内部孔洞。可在下一步抽壳。" :
        "For vases and other round props. Revolves the outline of an upright front view into a solid. Internal holes are ignored. Add Shell to hollow it out.")
        : zh ? "适合图标、剪影和带透明背景的图片。在本机提取轮廓并保留孔洞，生成后可继续调尺寸、厚度和颜色。" :
        "For icons, silhouettes or transparent backgrounds. Extracts contours and holes locally. Edit dimensions, thickness and color on the canvas."}</p>
      {current && <div className="model-mask">
        <select aria-label={zh ? "前景" : "Mask"} value={polarity} disabled={busy} onChange={e => setPolarity(Number(e.target.value))}>
          {(zh ? ["自动识别", "深色", "浅色", "不透明区域"] : ["Auto", "Dark", "Light", "Opaque"]).map((name, i) =>
            <option key={i} value={i}>{name}</option>)}
        </select>
        <label>{zh ? "阈值" : "Threshold"}
          <input type="range" aria-label={zh ? "阈值" : "Threshold"} min={1} max={254} value={threshold}
            disabled={busy} onChange={e => setThreshold(Number(e.target.value))} />
          <output>{threshold}</output>
        </label>
      </div>}
      <div className="model-prompt-actions">
        <button type="button" data-testid="model-trace" disabled={busy || !trace?.code} className="model-primary" onClick={() => void insert()}>
          {busy ? (zh ? "添加中…" : "Adding…") : mode === "lathe" ? (zh ? "旋转并添加到画布" : "Revolve and add to canvas")
            : zh ? "拉伸并添加到画布" : "Extrude and add to canvas"}
          <IconArrowRight className="canvas-glyph" />
        </button>
      </div>
    </>}
  </div>;
}
