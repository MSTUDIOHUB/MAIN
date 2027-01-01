import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { imageSizes, type ArtMode } from "../../../lib/canvasArtwork";
import type { PixelOptions } from "../../../lib/canvasPixelArt";
import type { LocalImageModel } from "../../../lib/localImageModels";
import { IconImageIcon, IconRefresh, IconFolderOpen, IconChevronDown } from "../../Icons";
import { IconPixel } from "./ArtIcons";

export type Settings = {
  mode: ArtMode; modelPath: string; prompt: string; previousPrompt?: string; width: number; height: number;
  steps: string; strength: number; seed: string;
};
type ModelPickerProps = { zh: boolean; value: string; onSelect: (path: string) => void };

function ModelPicker({ zh, value, onSelect }: ModelPickerProps) {
  const [models, setModels] = useState<LocalImageModel[]>([]);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void invoke<LocalImageModel[]>("list_local_image_models", { selected: value || null }).then(list => {
      if (active) { setModels(Array.isArray(list) ? list : []); setError(""); }
    }).catch(error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, [value, reload]);
  const browse = async () => {
    try {
      const folder = await open({ directory: true, multiple: false });
      if (typeof folder === "string") onSelect(folder);
    } catch (error) { setError(String(error)); }
  };
  const matching = models.find(m => m.path === value);
  const browseTitle = zh ? "选择权重文件夹" : "Choose weights folder";
  const refresh = zh ? "重新扫描模型" : "Rescan models";
  return <div className="art-model">
    <label htmlFor="art-model">{zh ? "本地图片模型" : "Local image model"}</label>
    <div className="art-line">
      <select id="art-model" value={value} title={value} onChange={e => onSelect(e.target.value)}>
        <option value="">{zh ? "选择模型" : "Select model"}</option>
        {value && !matching && <option value={value}>{value.split(/[\\/]/).pop()}</option>}
        {models.map(m => <option key={m.path} value={m.path} disabled={!m.complete}>
          {m.name}{m.complete ? "" : zh ? " · 下载未完成" : " · Incomplete"}</option>)}
      </select>
      <button type="button" aria-label={browseTitle} title={browseTitle} onClick={browse}><IconFolderOpen className="canvas-glyph" /></button>
      <button type="button" aria-label={refresh} title={refresh} onClick={() => setReload(r => r + 1)}><IconRefresh className="canvas-glyph" /></button>
    </div>
    {error && <small role="alert">{error}</small>}
    {matching?.complete === false && <small>{zh ? "权重未齐，请完成下载后重新扫描。" : "Finish downloading and rescan."}</small>}
  </div>;
}

export function ArtControls({ zh, settings: s, change, url, onImport, useSaved, onReference, children }: {
  children: React.ReactNode;
  zh: boolean; settings: Settings; change: (patch: Partial<Settings>) => void; url?: string; onImport: () => void;
  useSaved?: boolean; onReference: (useSaved: boolean) => void;
}) {
  const [custom, setCustom] = useState(false);
  const ratio = imageSizes.findIndex(([w, h]) => w === s.width && h === s.height);
  return <>
    <ModelPicker zh={zh} value={s.modelPath} onSelect={modelPath => change({ modelPath })} />
    {s.mode === "reference" && <>
      <button className="art-reference" onClick={onImport}>
        {url ? <img src={url} alt=""/> : <IconImageIcon className="canvas-glyph" />}
        <span>{url ? zh ? "更换参考图" : "Replace reference" : zh ? "选择参考图" : "Select reference"}
          <small>{zh ? "居中裁切至目标比例，透明区填白" : "Center crop, white under alpha"}</small></span>
        <IconFolderOpen className="canvas-glyph" />
      </button>
      {useSaved !== undefined && <label className="art-key-select">{zh ? "参考内容" : "Reference"}
        <select value={useSaved ? "saved" : "source"} onChange={e => onReference(e.target.value === "saved")}>
          <option value="source">{zh ? "未经处理的原图" : "Original source"}</option>
          <option value="saved">{zh ? "已保存的效果图" : "Saved result"}</option>
        </select>
      </label>}
      <label className="art-range"><span>{zh ? "重绘幅度" : "Denoise"}</span>
        <input type="range" min="5" max="100" step="1" value={Math.round(s.strength*100)}
          onChange={e => change({ strength: +e.target.value / 100 })}/><b>{Math.round(s.strength*100)}%</b>
      </label>
    </>}
    {children}
    <div className="art-sizes">
      <span>{zh ? "画幅" : "Canvas size"}</span>
      <div className="art-line">
        <select aria-label={zh ? "画幅比例" : "Aspect ratio"} value={custom || ratio < 0 ? -1 : ratio}
          onChange={e => {
            const index = +e.target.value;
            setCustom(index === -1);
            if (index >= 0) change({ width: imageSizes[index][0], height: imageSizes[index][1] });
          }}>
          {["1:1", "4:3", "3:4", "16:9", "9:16", zh ? "自定" : "Custom"].map((r, index) =>
            <option key={r} value={index === 5 ? -1 : index}>{r}</option>)}
        </select>
        {(["width", "height"] as const).map(key => <label key={key}>
          {key === "height" && "×"}
          <input type="number" min={256} max={1536} step={16} aria-label={key === "width" ? "W" : "H"} value={s[key] || ""}
            onChange={e => { setCustom(true); change({ [key]: +e.target.value }); }} />
        </label>)}
      </div>
    </div>
    <details className="art-section">
      <summary>{zh ? "推理步数与种子" : "Steps and seed"}<IconChevronDown className="canvas-glyph" /></summary>
      <div className="art-pair">
        <label>{zh ? "步数" : "Steps"}<input type="number" min={s.mode === "text" ? 1 : 2} max={60}
          placeholder={zh ? "模型默认" : "Default"} value={s.steps} onChange={e => change({ steps: e.target.value })}/></label>
        <label>{zh ? "种子" : "Seed"}<input type="number" min="0" max="4294967295"
          placeholder={zh ? "随机" : "Random"} value={s.seed} onChange={e => change({ seed: e.target.value })}/></label>
      </div>
      <small>{zh ? "步数影响扩散采样，增加步数会延长耗时。相同设置与种子可复现。" : "Steps affect sampling time. Reuse the seed and settings to repeat."}</small>
    </details>
  </>;
}

export function ArtOutput({ zh, options: p, change, requireMatte }: {
  requireMatte?: boolean;
  zh: boolean; options: PixelOptions; change: (patch: Partial<PixelOptions>) => void;
}) {
  return <div className="art-output">
    <span>{zh ? "输出风格" : "Output style"}</span>
    <div className="art-style">
      <button type="button" aria-pressed={!p.pixel} onClick={() => change({ pixel: false })}>
        <IconImageIcon className="canvas-glyph" />{zh ? "原画" : "Original"}</button>
      <button type="button" aria-pressed={p.pixel} onClick={() => change({ pixel: true })}>
        <IconPixel className="canvas-glyph" />{zh ? "像素画" : "Pixel art"}</button>
    </div>
    {p.pixel && <>
      <div className="art-pair">
        <label>{zh ? "目标高度 · px" : "Height · px"}
          <input data-testid="art-height" type="number" min={8} max={1024} value={p.height || ""} onChange={e => change({ height: +e.target.value })}/>
        </label>
        <label>{zh ? "色数上限" : "Palette size"}
          <select value={p.colors} onChange={e => change({ colors: +e.target.value })}>
            {[4, 8, 16, 32, 48, 64, 128, 256, 0].map(n => <option value={n} key={n}>{n || (zh ? "不限" : "Unlimited")}</option>)}
          </select>
        </label>
      </div>
      <div className="art-presets">{[32, 64, 128, 256, 512].map(h =>
        <button key={h} aria-pressed={h === p.height} onClick={() => change({ height: h })}>{h}</button>)}</div>
      <div className="art-line">
        <select aria-label={zh ? "缩小方式" : "Sampling"} value={p.style} onChange={e => change({ style: e.target.value as PixelOptions["style"] })}>
          <option value="detail">{zh ? "细节优先" : "Detail"}</option><option value="retro">{zh ? "复古色块" : "Retro"}</option>
        </select>
        <label><input type="checkbox" checked={p.outline} onChange={e => change({ outline: e.target.checked })}/>{zh ? "描边" : "Outline"}</label>
        <label><input type="checkbox" checked={p.dither} disabled={!p.colors}
          onChange={e => change({ dither: e.target.checked })}/>{zh ? "抖色" : "Dither"}</label>
      </div>
      <small>{zh ? "高度决定像素网格，色数决定明暗层次。可反复调整，无需重新生图。" : "Height sets the grid. More colors retain tones. Change these without inference."}</small>
    </>}
    <label className="art-key-select">{zh ? "背景" : "Background"}
      <select aria-label={zh ? "背景" : "Background"} value={p.key} onChange={e => change({ key: e.target.value as PixelOptions["key"] })}>
        {!requireMatte && <option value="none">{zh ? "保留背景" : "Keep background"}</option>}
        <option value="auto">{zh ? "自动抠纯色" : "Auto chroma key"}</option>
        <option value="custom">{zh ? "指定颜色" : "Choose color"}</option>
      </select>
      {(p.key === "custom" || (p.key === "auto" && requireMatte)) && <input type="color" title={zh ? "背景色" : "Key color"} value={p.keyColor}
        onChange={e => change({ keyColor: e.target.value })}/>}
    </label>
    {p.key === "auto" && <small>{zh ? "从边缘采样纯色。背景复杂或已有透明通道时保留原图。" : "Samples flat edges. Preserves complex or transparent backgrounds."}</small>}
    {p.key !== "none" && <>
      <label className="art-range"><span>{zh ? "容差" : "Tolerance"}</span><input type="range" min={0} max={100}
        value={p.tolerance} onChange={e => change({ tolerance: +e.target.value })}/><b>{p.tolerance}</b></label>
      <label><input type="checkbox" checked={p.cleanIslands !== false} onChange={e => change({ cleanIslands: e.target.checked })}/>
        {zh ? "移除分离的背景色残块" : "Remove detached key fragments"}</label>
      <label><input type="checkbox" checked={!!p.removeShadows} onChange={e => change({ removeShadows: e.target.checked })}/>
        {zh ? "清除接触主体的底色投影" : "Remove touching backdrop shadows"}</label>
    </>}
    <label><input type="checkbox" checked={p.trim} onChange={e => change({ trim: e.target.checked })}/>
      {zh ? "裁去透明边缘" : "Trim transparent margins"}</label>
  </div>;
}
