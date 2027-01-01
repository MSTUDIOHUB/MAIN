import { useEffect, useRef, useState } from "react";
import { IconArrowLeft, IconArrowRight } from "../../Icons";
import {
  MAX_SHEET_FPS, MAX_SHEET_FRAMES, frameAt, frameCell, sheetGrid,
} from "../../../lib/canvasSpriteSheet";
import { decode, surface, type Picture } from "./artData";
import "./SpriteSheet.css";

type Props = {
  zh: boolean;
  image: Picture;
  disabled: boolean;
  onSlice: (frames: Picture[]) => Promise<void>;
  onError: (message: string) => void;
};

function sheetError(issue: string, zh: boolean) {
  switch (issue) {
    case "size": return zh ? "图片上限为单边 8192 像素、总计 16 MP" : "Up to 8192 px per side and 16 MP total";
    case "grid": return zh ? "行数、列数须为正整数" : "Enter positive, whole rows and columns";
    case "limit": return zh ? `每组最多 ${MAX_SHEET_FRAMES} 帧` : `Up to ${MAX_SHEET_FRAMES} frames per sheet`;
    case "uneven": return zh ? "图片宽度须能整除列数，高度须能整除行数。" : "Columns must divide the width and rows must divide the height evenly.";
    default: return zh ? "无法读取分帧图片，请重新选择。" : "Could not read the sheet. Select an image again.";
  }
}

function encode(canvas: HTMLCanvasElement, zh: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob || blob.size > 16 * 1024 * 1024) {
        reject(Error(zh ? "单帧 PNG 不能超过 16 MB" : "Each PNG must be at most 16 MB"));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    }, "image/png");
  });
}

export function SpriteSheet({ zh, image, disabled, onSlice, onError }: Props) {
  const [open, setOpen] = useState(false);
  const [columns, setColumns] = useState("1");
  const [rows, setRows] = useState("1");
  const [fps, setFps] = useState("8");
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [decoded, setDecoded] = useState<{ url: string; bitmap: HTMLImageElement } | null>();
  const preview = useRef<HTMLCanvasElement>(null);
  const revision = useRef(0);
  const { url, width, height } = image;
  const grid = sheetGrid(width, height, Number(columns), Number(rows));
  const count = typeof grid === "string" ? 0 : grid.count;
  const current = index < count ? index : 0;
  const rate = Number(fps);
  const validFps = Number.isInteger(rate) && rate >= 1 && rate <= MAX_SHEET_FPS;
  const busy = disabled || saving;
  const source = decoded?.url === url ? decoded.bitmap : null;
  const ready = !!source && count > 1 && !busy;

  useEffect(() => {
    setPlaying(false);
    setIndex(0);
    setDecoded(undefined);
    if (!open || sheetGrid(width, height, 1, 1) === "size") return;
    let active = true;
    void decode(url).then(bitmap => {
      if (active) setDecoded(bitmap.width === width && bitmap.height === height ? { url, bitmap } : null);
    }).catch(() => { if (active) setDecoded(null); });
    return () => { active = false; };
  }, [open, url, width, height]);

  // A stale encode must not send frames to a different image or document.
  useEffect(() => {
    if (disabled) setPlaying(false);
    return () => { revision.current++; };
  }, [open, url, disabled, width, height]);

  useEffect(() => {
    if (!playing || !ready || !validFps || !open) return;
    const start = performance.now();
    const timer = window.setInterval(() => {
      setIndex(frameAt(current, performance.now() - start, rate, count));
    }, 1000 / rate);
    return () => window.clearInterval(timer);
    // Capture the start frame once. Manual seeks stop playback first.
  }, [playing, ready, validFps, open, rate, count]);

  const cell = typeof grid === "string" ? undefined : frameCell(grid, current);
  useEffect(() => {
    const ctx = preview.current?.getContext("2d");
    if (!ctx || !source || !cell) return;
    const { width: w, height: h } = ctx.canvas;
    const scale = Math.min(w / cell.width, h / cell.height);
    const dw = Math.max(1, Math.round(cell.width * scale)), dh = Math.max(1, Math.round(cell.height * scale));
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(source, cell.x, cell.y, cell.width, cell.height,
      Math.floor((w - dw) / 2), Math.floor((h - dh) / 2), dw, dh);
  }, [source, cell?.x, cell?.y, cell?.width, cell?.height]);

  function seek(frame: number) {
    setPlaying(false);
    setIndex(frame);
  }

  async function save(all: boolean) {
    if (!ready || !source || typeof grid === "string") return;
    const version = revision.current;
    setPlaying(false);
    setSaving(true);
    try {
      const frames: Picture[] = [];
      const ctx = surface(grid.width, grid.height);
      for (let i = 0; i < (all ? count : 1); i++) {
        const frame = frameCell(grid, all ? i : current);
        ctx.clearRect(0, 0, frame.width, frame.height);
        ctx.drawImage(source, frame.x, frame.y, frame.width, frame.height, 0, 0, frame.width, frame.height);
        const png = await encode(ctx.canvas, zh);
        if (version !== revision.current) return;
        frames.push({ url: png, width: frame.width, height: frame.height });
      }
      await onSlice(frames);
    } catch (error) {
      if (version === revision.current) onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return <details className="art-section" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{zh ? "分帧与预览" : "Slice & preview"}</summary>
    {open && <div className="art-sheet-body">
      <div className="art-sheet-fields">
        <label>{zh ? "列数" : "Columns"}<input type="number" value={columns} min={1} max={MAX_SHEET_FRAMES}
          disabled={busy} onChange={e => { seek(0); setColumns(e.target.value); }} /></label>
        <label>{zh ? "行数" : "Rows"}<input type="number" value={rows} min={1} max={MAX_SHEET_FRAMES}
          disabled={busy} onChange={e => { seek(0); setRows(e.target.value); }} /></label>
        <label>FPS<input type="number" value={fps} min={1} max={MAX_SHEET_FPS} aria-invalid={!validFps}
          disabled={busy} onChange={e => { setPlaying(false); setFps(e.target.value); }} /></label>
      </div>
      {typeof grid === "string" || decoded === null
        ? <p className="art-sheet-tip" role="status">{sheetError(typeof grid === "string" ? grid : "decode", zh)}</p>
        : <>
          <div className="art-sheet-screen">
            <canvas ref={preview} width={480} height={256} aria-label={zh ? "当前帧预览" : "Frame preview"} />
            <span>{grid.width} × {grid.height} px</span>
          </div>
          <div className="art-sheet-transport">
            <button type="button" disabled={!ready} aria-label={zh ? "上一帧" : "Previous frame"}
              onClick={() => seek((current + count - 1) % count)}><IconArrowLeft className="canvas-glyph" /></button>
            <button type="button" disabled={!ready || !validFps} aria-pressed={playing}
              onClick={() => setPlaying(v => !v)}>{playing ? zh ? "暂停" : "Pause" : zh ? "播放" : "Play"}</button>
            <button type="button" disabled={!ready} aria-label={zh ? "下一帧" : "Next frame"}
              onClick={() => seek((current + 1) % count)}><IconArrowRight className="canvas-glyph" /></button>
            <input aria-label={zh ? "当前帧" : "Frame"} type="range" disabled={!ready} min={1}
              max={count} value={current + 1} onChange={e => seek(Number(e.target.value) - 1)}/>
            <span>{current + 1} / {count}</span>
          </div>
          {!validFps && <p className="art-sheet-tip" role="status">{zh ? "帧率须为 1–60 的整数" : "Use 1–60 whole FPS"}</p>}
          {count === 1 ? <p className="art-sheet-tip">{zh ? "增加列数或行数，按从左到右、从上到下的顺序切分。" : "Increase columns or rows to slice left to right, then down."}</p>
            : <div className="art-sheet-actions">
              <button type="button" disabled={!ready} onClick={() => void save(false)}>{zh ? "保存当前帧" : "Save frame"}</button>
              <button type="button" disabled={!ready} onClick={() => void save(true)}>{zh ? `保存全部 ${count} 帧` : `Save all ${count}`}</button>
            </div>}
        </>}
    </div>}
  </details>;
}
