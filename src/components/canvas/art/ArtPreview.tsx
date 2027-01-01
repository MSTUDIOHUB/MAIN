import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { IconMinus, IconPan, IconPlus, IconUndo, IconImageIcon, IconTableGrid, IconRefresh } from "../../Icons";
import { IconBrush, IconCenter, IconEraser, IconFlip, IconSpin, IconSplit } from "./ArtIcons";
import { decode, surface, type Picture } from "./artData";

type Instrument = "pan" | "brush" | "erase" | "split" | "tile";
type PreviewProps = {
  zh: boolean;
  source?: Picture;
  preview?: Picture;
  pixel: boolean;
  busy: boolean;
  pending: boolean;
  importFile: () => void;
  onNew: () => void;
  paint: (image: Picture) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onError: (message: string) => void;
};

function snapshot(canvas: HTMLCanvasElement): Picture {
  return { width: canvas.width, height: canvas.height, url: canvas.toDataURL() };
}

export function ArtPreview({ zh, source, preview, pixel, busy, pending, importFile, onNew, paint, undo, redo, canUndo, canRedo, onError }: PreviewProps) {
  const [tool, setTool] = useState<Instrument>("pan");
  const [brush, setBrush] = useState({ width: 12, color: "#f7b738" });
  const [split, setSplit] = useState(50);
  const [size, setSize] = useState({ width: 640, height: 480 });
  const [view, setView] = useState({ zoom: 0, x: 0, y: 0 });
  const [background, setBackground] = useState("checker");
  const port = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLCanvasElement>(null);
  const lastStroke = useRef<Picture | null>(null);
  const operation = useRef<{ pointer: number; x: number; y: number; moved: boolean } | null>(null);
  const drawing = tool === "brush" || tool === "erase";
  const target = drawing ? source : preview ?? source;
  const fit = Math.min((size.width - 54) / (target?.width || 1), (size.height - 52) / (target?.height || 1));
  const zoom = view.zoom || Math.max(0.02, fit);
  const reset = () => setView({ zoom: 0, x: 0, y: 0 });
  const magnify = (v: number) => setView({ ...view, zoom: Math.max(.02, Math.min(32, v)) });

  useLayoutEffect(() => {
    const measure = new ResizeObserver(([entry]) => setSize(entry.contentRect));
    if (port.current) measure.observe(port.current);
    return () => measure.disconnect();
  }, []);
  useLayoutEffect(reset, [source?.width, source?.height, tool === "tile"]);
  useLayoutEffect(() => {
    if (!drawing || !source || !layer.current) { lastStroke.current = null; return; }
    // The live drawing already contains this stroke. Do not hide or reload
    // the canvas between two rapid strokes. Undo/redo still reload the bitmap.
    if (source === lastStroke.current) return;
    lastStroke.current = null;
    const canvas = layer.current;
    let current = true;
    canvas.style.visibility = "hidden";
    void decode(source.url).then(image => {
      if (!current) return;
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      canvas.style.visibility = "";
    }).catch(error => { if (current) onError(String(error)); });
    return () => { current = false; operation.current = null; };
  }, [source, drawing, onError]);

  function transform(rotate: boolean) {
    if (!source || busy) return;
    const { width: w, height: h } = source;
    const ctx = surface(rotate ? h : w, rotate ? w : h);
    ctx.translate(rotate ? h : w, 0);
    if (rotate) ctx.rotate(Math.PI / 2);
    else ctx.scale(-1, 1);
    const bitmap = layer.current;
    if (!bitmap) return;
    ctx.drawImage(bitmap, 0, 0);
    paint(snapshot(ctx.canvas));
    reset();
  }

  function move(e: PointerEvent<HTMLDivElement>, start: boolean) {
    const f = frame.current;
    if (!target || !f || busy) return;
    if (start) {
      if (e.button !== 0 || operation.current) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      operation.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    }
    const op = operation.current;
    if (!op || op.pointer !== e.pointerId) return;
    const box = f.getBoundingClientRect();
    if (tool === "split") {
      setSplit(Math.min(100, Math.max(0, (e.clientX - box.left) / box.width * 100)));
    } else if (drawing) {
      const ctx = layer.current?.getContext("2d");
      if (!ctx || ctx.canvas.style.visibility === "hidden") return;
      const x = target.width / box.width, y = target.height / box.height;
      ctx.save();
      ctx.globalCompositeOperation = tool === "erase" ? "destination-out" : "source-over";
      ctx.strokeStyle = brush.color;
      ctx.lineCap = "round";
      ctx.lineWidth = brush.width;
      ctx.beginPath();
      ctx.moveTo((op.x - box.left) * x, (op.y - box.top) * y);
      ctx.lineTo((e.clientX - box.left) * x + (start ? .01 : 0), (e.clientY - box.top) * y);
      ctx.stroke();
      ctx.restore();
      op.moved = true;
      op.x = e.clientX;
      op.y = e.clientY;
    } else if (tool === "pan") {
      const dx = e.clientX - op.x, dy = e.clientY - op.y;
      setView(prev => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
      op.x = e.clientX;
      op.y = e.clientY;
    }
  }

  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (operation.current?.pointer !== e.pointerId) return;
    if (drawing && operation.current.moved && layer.current) {
      lastStroke.current = snapshot(layer.current);
      paint(lastStroke.current);
    }
    operation.current = null;
  };
  const instrument = (key: Instrument, label: string, icon: React.ReactNode, disabled = false) => (
    <button type="button" title={label} aria-label={label} disabled={(disabled && tool !== key) || !source}
      aria-pressed={tool === key} onClick={() => { setTool(tool === key ? "pan" : key); reset(); }}>{icon}</button>
  );
  const allowCompare = preview && source && preview.url !== source.url;
  const frameWidth = (target?.width ?? 0) * zoom, frameHeight = (target?.height ?? 0) * zoom;
  return <main className="art-preview">
    <fieldset className="art-tools" disabled={busy || !source}>
      {instrument("pan", zh ? "平移" : "Pan", <IconPan className="canvas-glyph" />)}
      {instrument("brush", zh ? "画笔" : "Brush", <IconBrush className="canvas-glyph" />)}
      {instrument("erase", zh ? "橡皮擦" : "Eraser", <IconEraser className="canvas-glyph" />)}
      <i/>
      <button title={zh ? "撤销" : "Undo"} disabled={!canUndo} onClick={undo}><IconUndo className="canvas-glyph" /></button>
      <button title={zh ? "重做" : "Redo"} disabled={!canRedo} onClick={redo}><IconUndo className="art-mirror" /></button>
      <i/>
      {instrument("split", zh ? "滑动对比原画与效果" : "Compare with original", <IconSplit className="canvas-glyph" />, !allowCompare)}
      {instrument("tile", zh ? "平铺检查接缝" : "Inspect tile seams", <IconTableGrid className="canvas-glyph" />)}
    </fieldset>
    <div className="art-viewport" ref={port} data-tool={tool}
      onPointerDown={e => move(e, true)} onPointerMove={e => move(e, false)}
      onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onWheel={e => { if (target && !busy && tool !== "tile") magnify(zoom * (e.deltaY > 0 ? .9 : 1.1)); }}>
      {!target ? <div className="art-placeholder">
        <div className="art-placeholder-symbol"><IconImageIcon className="canvas-glyph" /></div>
        <h3>{zh ? "从描述或图片开始" : "Start with a prompt or image"}</h3>
        <p>{zh ? "拖放或粘贴图片，也可以从空白开始画。" : "Drop or paste an image, or draw from scratch."}</p>
        <div><button onClick={importFile}>{zh ? "选择图片" : "Choose image"}</button>
          <button onClick={onNew}>{zh ? "新建空白图" : "New blank"}</button></div>
      </div> : <div ref={frame} className="art-image-frame" data-bg={background}
        style={tool === "tile" ? { width: "100%", height: "100%" } : {
          width: frameWidth, height: frameHeight, transform: `translate(${view.x}px, ${view.y}px)`,
        }}>
        {drawing ? <canvas ref={layer} data-testid="art-paint" /> : tool === "tile" ?
          <div className="art-repeat" style={{ backgroundImage: `url("${target.url}")`,
            backgroundSize: `${frameWidth/3}px ${frameHeight/3}px` }} data-pixel={pixel}/> :
          <img src={target.url} data-testid="art-result" draggable={false} alt={zh ? "预览" : "Preview"} data-pixel={pixel}
            style={tool === "split" && allowCompare ? { clipPath: `inset(0 0 0 ${split}%)` } : undefined} />}
        {tool === "split" && allowCompare && <><img className="art-compare" draggable={false}
          style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} alt={zh ? "原画" : "Original"} src={source.url}/>
          <span className="art-divider" style={{ left: split + "%" }}><IconSplit className="canvas-glyph" /></span>
        </>}
      </div>}
      {tool === "split" && allowCompare && <label className="art-split-control">
        {zh ? "原画" : "Original"}<input type="range" min="0" max="100" value={split}
          onPointerDown={e => e.stopPropagation()} onChange={e => setSplit(+e.target.value)} />{zh ? "效果" : "Result"}</label>}
      {drawing && source && <fieldset className="art-pens" disabled={busy} onPointerDown={e => e.stopPropagation()}>
        {tool === "brush" && <input type="color" value={brush.color} title={zh ? "颜色" : "Color"}
          onChange={e => setBrush({ ...brush, color: e.target.value })}/>}
        <input type="range" min={1} max={Math.min(200, source.width)} value={brush.width} title={zh ? "大小" : "Size"}
          onChange={e => setBrush({ ...brush, width: +e.target.value })}/><span>{brush.width} px</span>
        <button title={zh ? "水平翻转" : "Flip horizontal"} onClick={() => transform(false)}><IconFlip className="canvas-glyph" /></button>
        <button title={zh ? "顺时针旋转" : "Rotate clockwise"} onClick={() => transform(true)}><IconSpin className="canvas-glyph" /></button>
        <button onClick={() => setTool("pan")}>{zh ? "完成" : "Done"}</button>
      </fieldset>}
    </div>
    <footer className="art-zoom">
      <span>{pending ? <IconRefresh className="art-spin"/> : null}{drawing ? (zh ? "编辑原图" : "Drawing") : ""}
        {target ? ` ${target.width} × ${target.height}` : ""}</span>
      <div>
        <button disabled={!target} title={zh ? "缩小" : "Zoom out"} onClick={() => magnify(zoom / 1.25)}><IconMinus className="canvas-glyph" /></button>
        <button disabled={!target} title="1:1" onClick={() => setView({ zoom: 1, x: 0, y: 0 })}>{target ? Math.round(zoom * 100) + "%" : "—"}</button>
        <button disabled={!target} title={zh ? "放大" : "Zoom in"} onClick={() => magnify(zoom * 1.25)}><IconPlus className="canvas-glyph" /></button>
        <button disabled={!target} title={zh ? "适应画面" : "Fit"} onClick={reset}><IconCenter className="canvas-glyph" /></button>
      </div>
      <div>{["checker", "dark", "light"].map((key, i) => <button key={key} className="art-swatch" data-bg={key}
        title={(zh ? ["透明网格", "深色背景", "浅色背景"] : ["Transparency grid", "Dark background", "Light background"])[i]}
        aria-pressed={key === background} onClick={() => setBackground(key)} />)}</div>
    </footer>
  </main>;
}
