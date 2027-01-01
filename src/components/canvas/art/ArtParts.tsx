import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { damageIssue, drawPart, mapParts, MAX_PARTS, type PartRegion, type Vertex } from "../../../lib/canvasArtParts";
import type { ArtInput } from "../../../lib/canvasArtwork";
import { IconChevronRight, IconClose, IconMinus, IconPlus, IconTrash, IconUndo } from "../../Icons";
import { IconPixel, IconWand } from "./ArtIcons";
import { autoPartsIssue, usePartAssistant, type PartAssistant } from "./usePartAssistant";
import { decode, fromFile, oversizedPng, surface, type Picture } from "./artData";
import "./ArtParts.css";

type Props = {
  image: Picture;
  zh: boolean;
  disabled: boolean;
  assistant: PartAssistant;
  alternatives: ArtInput[];
  read: (node: ArtInput) => Promise<string>;
  onExtract: (pieces: Array<{ name: string; picture: Picture }>) => Promise<void>;
  onError: (message: string) => void;
};
type View = "edit" | "part" | "body" | "damage" | "repair" | "patches";

export function ArtParts(props: Props) {
  const [open, setOpen] = useState<"manual" | "auto">();
  const { config, settings } = props.assistant;
  const problem = autoPartsIssue(props.assistant, props.zh);
  const pairing = [config.local?.model, settings.modelPath.split(/[\\/]/).pop()].join(" → ");
  return <>
    <div className="art-auto-start">
      <button type="button" className="art-parts-launch" data-testid="art-auto-parts" disabled={props.disabled || !!problem}
        onClick={() => setOpen("auto")} title={problem || pairing}>
        <IconWand className="canvas-glyph" />{props.zh ? "自动分件并补画" : "Auto split & repair"}<IconChevronRight className="canvas-glyph" />
      </button>
      <small title={problem || pairing}>{problem || pairing}</small>
    </div>
    <button type="button" className="art-parts-launch" disabled={props.disabled} onClick={() => setOpen("manual")}>
      <IconPixel className="canvas-glyph" />{props.zh ? "手动分件" : "Manual parts"}<IconChevronRight className="canvas-glyph" />
    </button>
    {open && <Editor {...props} automatic={open === "auto"} close={() => setOpen(undefined)} />}
  </>;
}

async function pixels(url: string, width: number, height: number) {
  const decoded = await decode(url);
  if (decoded.width !== width || decoded.height !== height) return;
  const ctx = surface(width, height);
  ctx.drawImage(decoded, 0, 0);
  const data = ctx.getImageData(0, 0, width, height);
  ctx.canvas.width = 0;
  return data;
}

function Editor({ image, zh, disabled, assistant, automatic, alternatives, read, onExtract, onError, close }:
  Props & { automatic: boolean; close: () => void }) {
  const { width, height, url } = image;
  const tr = (cn: string, en: string) => zh ? cn : en;
  const partName = (n: number) => tr("部件 ", "Part ") + n;
  const bodyName = tr("剩余本体", "Body");
  const dialog = useRef<HTMLDialogElement>(null);
  const port = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const [source, setSource] = useState<ImageData>();
  const [parts, setParts] = useState<PartRegion[]>([{ name: partName(1), points: [] }]);
  const [selected, setSelected] = useState(0);
  const [drag, setDrag] = useState<{ vertex: number; point: Vertex }>();
  const [view, setView] = useState<View>("edit");
  const [fit, setFit] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const [damage, setDamage] = useState<{ index: number; data: ImageData }>();
  const [snap, setSnap] = useState(automatic);
  const [includeRepair, setIncludeRepair] = useState(true);
  const ai = usePartAssistant({
    initial: automatic, source, zh, assistant, onError: setError,
    receive: regions => { setParts(regions); switchPart(0); },
    onSuccess: () => { setView("repair"); setIncludeRepair(true); },
  });
  const busy = disabled || working || !!ai.stage;
  const current = parts[selected];
  const map = useMemo(() => source && mapParts(source, parts, snap), [source, parts, snap]);
  const scale = fit * zoom;
  const damageName = damage && parts[damage.index].name.trim() + tr("-破损", "-damaged");

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    const observer = new ResizeObserver(([entry]) => {
      const box = entry.contentRect;
      setFit(Math.max(.001, Math.min((box.width - 30) / width, (box.height - 30) / height)));
    });
    observer.observe(port.current!);
    return () => { observer.disconnect(); modal.close(); };
  }, [width, height]);

  useEffect(() => {
    active.current = true;
    let stale = false;
    void pixels(url, width, height).then(result => {
      if (stale) return;
      if (!result) throw Error(tr("画幅不匹配", "Image size changed"));
      setSource(result);
    }).catch(e => { if (!stale) setError(String(e)); });
    return () => { stale = true; active.current = false; };
  }, [url, width, height]);

  useLayoutEffect(() => {
    if (!source || !map || !preview.current) return;
    const ctx = preview.current.getContext("2d");
    if (!ctx) return;
    const frame = ctx.createImageData(width, height);
    if (view === "repair" && ai.repair) frame.data.set(ai.repair.data);
    else if (view === "patches" && ai.repair) {
      for (let p=0; p<map.owner.length; p++) {
        const i = p*4;
        if (map.owner[p] && ai.repair.data[i+3]) frame.data.set(ai.repair.data.subarray(i,i+4),i);
      }
    } else drawPart(source.data, map, view === "body" ? 0 : (view === "damage" && damage ? damage.index : selected) + 1,
      frame.data, view === "damage" ? damage?.data.data : undefined);
    ctx.putImageData(frame, 0, 0);
  }, [source, map, selected, view, damage, width, height, ai.repair]);

  const messages = {
    points: tr("在图上点选至少三个顶点。", "Add at least three corners on the image."),
    empty: tr("选区没有可见像素。", "This selection is empty."),
    overlap: tr("选区重叠，请移动顶点。", "Selections overlap. Move a corner."),
    name: tr("请使用有效的部件名称。", "Enter a valid part name."),
    duplicate: tr("请使用不同的名称。", "Choose distinct names."),
    body: tr("请为剩余本体保留像素。", "Leave some visible pixels in the body."),
    transparent: tr("这张图片完全透明。", "This image is empty."),
    opaque: tr("请先在图片处理中去除背景。", "Remove the background before separating parts."),
    size: tr("破损图尺寸须与原图一致。", "Use a damage painting with the same dimensions."),
    unchanged: tr("选区内没有变化。", "The selected area is unchanged."),
    large: tr("破损范围过大，请只改动一个部件。", "The change covers too much of the figure."),
    misaligned: tr("选区外差异过大，请检查图片对位。", "Too much changed outside the selection. Check registration."),
  };
  const warning = map?.issue;
  const repairName = ai.repair && includeRepair ? tr("补画本体", "Restored body") : undefined;
  const nameClash = parts.some(p => [bodyName, damageName, repairName].some(n => n?.toLowerCase() === p.name.trim().toLowerCase()));
  const issue = warning ? (warning.index >= 0 ? `#${warning.index + 1} · ` : "") + messages[warning.code]
    : nameClash ? messages.duplicate : "";
  const ready = !!source && !busy && !issue;

  function switchPart(index: number) {
    setSelected(index);
    setView("edit");
    setError("");
    setDrag(undefined);
  }
  function modify(patch: Partial<PartRegion>) {
    setParts(parts.map((part, index) => index === selected ? { ...part, ...patch } : part));
    if (patch.points) {
      ai.clear();
      if (snap || damage?.index === selected) setDamage(undefined);
    }
    setError("");
  }
  function remove() {
    ai.clear();
    if (snap) setDamage(undefined);
    else if (damage) setDamage(damage.index === selected ? undefined
      : { ...damage, index: damage.index - Number(damage.index > selected) });
    setParts(parts.length === 1 ? [{ name: partName(1), points: [] }] : parts.filter((_, i) => i !== selected));
    switchPart(Math.max(0, selected - 1));
  }
  function point(event: PointerEvent<SVGSVGElement>) {
    const r = event.currentTarget.getBoundingClientRect();
    const axis = (offset: number, span: number, max: number) => Math.max(0, Math.min(max, Math.round(offset * max / span)));
    return { x: axis(event.clientX - r.left, r.width, width), y: axis(event.clientY - r.top, r.height, height) };
  }
  function begin(event: PointerEvent<SVGSVGElement>) {
    if (busy || !source || !event.isPrimary || event.button !== 0) return;
    const vertex = (event.target as Element).getAttribute("data-vertex");
    if (vertex === null) modify({ points: [...current.points, point(event)] });
    else {
      event.currentTarget.setPointerCapture(event.pointerId);
      setDrag({ vertex: +vertex, point: current.points[+vertex] });
    }
  }
  function finish(event: PointerEvent<SVGSVGElement>) {
    if (!drag || !event.isPrimary) return;
    const next = point(event), old = current.points[drag.vertex];
    if (old.x !== next.x || old.y !== next.y)
      modify({ points: current.points.map((v, i) => i === drag.vertex ? next : v) });
    setDrag(undefined);
  }

  async function importDamage(input?: File | ArtInput) {
    if (!input || !ready || !map || !source) return;
    setWorking(true);
    setError("");
    try {
      const url = input instanceof File ? await fromFile(input) : await read(input);
      const raster = await pixels(url, width, height);
      if (!active.current) return;
      if (!raster) throw Error(messages.size);
      const problem = damageIssue(source.data, map, selected + 1, raster.data);
      if (problem) throw Error(messages[problem]);
      setDamage({ data: raster, index: selected });
      setView("damage");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }

  async function extract() {
    if (!ready || !map || !source) return;
    setWorking(true);
    setError("");
    let canvas: HTMLCanvasElement | undefined;
    try {
      const ctx = surface(width, height);
      canvas = ctx.canvas;
      const frame = ctx.createImageData(width, height);
      const outputs: Parameters<Props["onExtract"]>[0] = [];
      const names = [bodyName, ...parts.map(p => p.name.trim())];
      if (damageName) names.push(damageName);
      if (repairName) names.push(repairName);
      let bytes = 0;
      for (const [index, name] of names.entries()) {
        if (!active.current) return;
        const alternate = index === parts.length + 1 ? damage : undefined;
        if (name === repairName && ai.repair) frame.data.set(ai.repair.data);
        else drawPart(source.data, map, alternate ? alternate.index + 1 : index, frame.data, alternate?.data.data);
        ctx.putImageData(frame, 0, 0);
        const picture = { width, height, url: canvas.toDataURL("image/png") };
        bytes += picture.url.length * .75;
        if (!picture.url.startsWith("data:image/png;") || oversizedPng(picture) || bytes > 64 * 1024 * 1024)
          throw Error(tr("图层太大，请缩小原图或减少部件。", "PNG size limit exceeded. Reduce the image size or part count."));
        outputs.push({ name, picture });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      canvas.width = 0;
      canvas = undefined;
      if (!active.current) return;
      await onExtract(outputs);
      close();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (active.current) { setError(message); onError(message); }
    } finally {
      if (canvas) canvas.width = 0;
      setWorking(false);
    }
  }
  const requestClose = () => {
    if (busy) return;
    if (parts.some(p => p.points.length)) setDiscard(true);
    else close();
  };
  const title = automatic ? tr("自动分件并补画", "Auto split & repair") : tr("手动分件", "Manual parts");
  const progress = ai.stage === "vision" ? tr("正在识别部件和关节…", "Locating moving parts…")
    : ai.stage === "stopping" ? tr("正在停止…", "Stopping…")
    : tr("正在补画遮挡面", "Filling hidden surfaces") + (ai.status?.total ? ` · ${ai.status.step}/${ai.status.total}` : "…");
  const tabs: [View, string][] = [
    ["edit", tr("选区", "Masks")], ["part", tr("单件", "Part")], ["body", bodyName],
  ];
  if (damage) tabs.push(["damage", tr("破损", "Damaged")]);
  if (ai.repair) tabs.push(["repair", tr("补画本体", "Restored body")], ["patches", tr("新增像素", "New pixels")]);
  return <dialog ref={dialog} className="art-parts" aria-label={title}
    onCancel={e => { e.stopPropagation(); e.preventDefault(); if (discard) setDiscard(false); else requestClose(); }}
    onKeyDown={e => e.stopPropagation()} onPaste={e => e.stopPropagation()}
    onDragOver={e => { e.stopPropagation(); e.preventDefault(); }} onDrop={e => { e.stopPropagation(); e.preventDefault(); }}>
    <header><strong>{title}</strong><span>{width} × {height}</span>
      <button type="button" aria-label={tr("关闭分件", "Close parts")} disabled={busy} onClick={requestClose}><IconClose className="canvas-glyph" /></button>
    </header>
    <div className="art-parts-layout" inert={discard}>
      <section>
        <div className="art-parts-bar">{tabs.map(([id, label]) =>
          <button type="button" key={id} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}
        </div>
        <div className="art-parts-port" ref={port}>
          <div className="art-parts-frame" data-snapped={snap && !!ai.plan} style={{ width: width * scale, height: height * scale }}>
            {view === "edit" ? <>
              <img alt="" draggable={false} src={url} />
              {snap && ai.plan && <canvas ref={preview} width={width} height={height}/>}
              {!!fit && source && <svg data-testid="art-parts-mask" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
                onPointerDown={begin} onPointerUp={finish} onPointerCancel={() => setDrag(undefined)}
                onPointerMove={e => { if (drag && e.isPrimary) setDrag({ ...drag, point: point(e) }); }}>
                {parts.map((p, i) => {
                  const nodes = i === selected && drag ? p.points.map((v, j) => j === drag.vertex ? drag.point : v) : p.points;
                  return <g key={i} className={i === selected ? "is-selected" : ""}>
                    <polygon points={nodes.map(v => v.x + "," + v.y).join(" ")} />
                    {i === selected && nodes.map((v, j) => <circle key={j} data-vertex={j} cx={v.x} cy={v.y} r={5 / scale}/>)}
                  </g>;
                })}
              </svg>}
            </> : <canvas width={width} height={height} ref={preview} />}
          </div>
        </div>
        <div className="art-parts-bar">
          <button type="button" aria-label={tr("缩小", "Zoom out")} disabled={zoom <= 1} onClick={() => setZoom(zoom / 2)}><IconMinus className="canvas-glyph" /></button>
          <button type="button" title={tr("适应画面", "Fit")} onClick={() => setZoom(1)}>{Math.round(scale * 100)}%</button>
          <button type="button" aria-label={tr("放大", "Zoom in")} disabled={zoom >= 8} onClick={() => setZoom(zoom * 2)}><IconPlus className="canvas-glyph" /></button>
        </div>
      </section>
      <fieldset disabled={busy}>
        {automatic && ai.plan && <div className="art-fit-settings">
          <label><input type="checkbox" checked={snap} onChange={e => {
            setSnap(e.target.checked); ai.clear(); setDamage(undefined); switchPart(selected);
          }}/>{tr("沿轮廓吸附", "Fit silhouette")}</label>
          {view === "edit" && snap && <small>{tr("亮部为实际选区。关闭吸附可按顶点精确裁切。", "Bright pixels show the fitted part. Turn fitting off for exact cuts.")}</small>}
          {ai.repair && <label><input type="checkbox" checked={includeRepair} onChange={e => setIncludeRepair(e.target.checked)}/>
            {tr("另存补画本体", "Save restored body")} · {ai.repair.count.toLocaleString()} px</label>}
          <details>
            <summary>{tr("调整补画", "Repair options")}</summary>
            <label>{tr("接缝范围", "Reach")}<input type="range" min="25" max="200" value={Math.round(ai.reach*100)}
              onChange={e => ai.setReach(+e.target.value/100)}/>{Math.round(ai.reach*100)}%</label>
            <label>{tr("重绘幅度", "Redraw")}<input type="range" min="5" max="100" value={Math.round(ai.strength*100)}
              onChange={e => ai.setStrength(+e.target.value/100)}/>{Math.round(ai.strength*100)}%</label>
          </details>
          <button type="button" disabled={!ready} onClick={() => void ai.run(parts,snap)}>
            <IconWand className="canvas-glyph"/>{tr("按当前选区补画", "Repair current masks")}
          </button>
        </div>}
        <div className="art-parts-heading"><strong>{tr("部件", "Parts")}</strong>
          <button type="button" disabled={!ready || parts.length >= MAX_PARTS}
            onClick={() => {
              ai.clear();
              if (snap) setDamage(undefined);
              let n = parts.length + 1;
              while (parts.some(p => p.name === partName(n))) n++;
              setParts([...parts, { name: partName(n), points: [] }]);
              switchPart(parts.length);
            }}><IconPlus className="canvas-glyph" />{tr("添加部件", "Add part")}</button>
        </div>
        <div className="art-parts-list">{parts.map((part, i) => <button type="button" key={i} aria-pressed={i === selected} onClick={() => switchPart(i)}>
          <span>{part.name || partName(i + 1)}</span><small>{map?.counts[i + 1] ?? 0} px</small>
        </button>)}</div>
        <label>{tr("部件名称", "Part name")}
          <input type="text" value={current.name} maxLength={48} onChange={e => modify({ name: e.target.value })}/>
        </label>
        <small>{tr("单击添加顶点，满三点自动闭合。拖动顶点调整边界。", "Click to add corners. After three, the mask closes automatically. Drag corners to adjust.")}</small>
        <div className="art-parts-tools">
          <button type="button" disabled={!current.points.length} onClick={() => {
            modify({ points: current.points.slice(0, -1) }); setView("edit");
          }}><IconUndo className="canvas-glyph" />{tr("撤回一点", "Undo point")}</button>
          <button type="button" onClick={remove}><IconTrash className="canvas-glyph" />{tr("删除部件", "Delete part")}</button>
        </div>
        <div className="art-parts-variant">
          <input hidden type="file" ref={file} accept="image/png" onChange={e => { void importDamage(e.target.files?.[0]); e.target.value = ""; }}/>
          <button type="button" disabled={!ready} onClick={() => file.current?.click()}>{damage
            ? tr("替换破损图", "Replace damage art") : tr("导入对位破损图", "Import damage art")}</button>
          {damage && <button type="button" aria-label={tr("移除破损图", "Remove damage art")} onClick={() => { setDamage(undefined); setView("edit"); }}><IconClose className="canvas-glyph" /></button>}
        </div>
        {alternatives.length > 0 && <select className="art-damage-source" disabled={!ready} value=""
          aria-label={tr("画布中的破损图", "Damage art from board")}
          onChange={e => void importDamage(alternatives.find(a => a.id === e.target.value))}>
          <option value="" disabled>{tr("从画布选破损图…", "Choose damage art from board…")}</option>
          {alternatives.map(a => <option key={a.id} value={a.id}>{a.title}</option>)}
        </select>}
        <small>{damage ? damageName : tr("可选。同尺寸图片只替换当前选区，单独保存破损状态。", "Optional. Replace only this mask from an aligned image and save a separate damage state.")}</small>
      </fieldset>
    </div>
    <footer>{ai.stage ? <>
      <small role="status">{progress}</small>
      <button type="button" disabled={ai.stage === "stopping"} onClick={ai.stop}>{tr("停止", "Stop")}</button>
    </> : discard ? <>
      <strong>{tr("放弃当前分件？", "Discard these masks?")}</strong>
      <button type="button" onClick={() => setDiscard(false)}>{tr("继续编辑", "Keep editing")}</button>
      <button type="button" onClick={close}>{tr("放弃", "Discard")}</button>
    </> : <>
      <small role={error || issue ? "status" : undefined}>{error || issue || (ai.repair
        ? tr("补画只填充部件下方。两份本体择一使用，部件叠在上方。", "Use either body below the parts. New pixels are confined to covered joints.")
        : ai.plan ? tr("选区可手调。确认后可按当前选区补画。", "Adjust masks and run repair when ready.")
        : tr("等尺寸透明 PNG，保留原位。移除部件不会补画遮挡区域。", "Aligned transparent PNGs. Hidden areas are not filled automatically."))}</small>
      <button type="button" className="art-action" disabled={!ready} onClick={() => void extract()}>
        {working ? tr("处理中…", "Working…") : tr(`保存 ${parts.length + 1 + Number(!!damage) + Number(!!repairName)} 张图片`, `Save ${parts.length + 1 + Number(!!damage) + Number(!!repairName)} images`)}
      </button>
    </>}</footer>
  </dialog>;
}
