import { useEffect, useMemo, useRef, useState } from "react";
import { createAssetNode, type CanvasBoard } from "../../../lib/canvasBoard";
import { compileModel } from "../../../lib/canvasModel";
import { houseFromViews, type ViewHouse } from "../../../lib/canvasModelMulti";
import { houseViews, isModelImage, parameters, type HouseView, type ModelField, type ViewCorners } from "../../../lib/canvasModelNodes";
import { estimateHouse, fullView, viewNames } from "../../../lib/canvasModelViews";
import type { TraceImage } from "../../../lib/canvasModelTrace";
import { ingestCanvasAssetBytes } from "../../../lib/canvasStorage";
import { IconArrowRight, IconCheck, IconImageIcon, IconPlus } from "../../Icons";
import { useModel } from "./ModelContext";
import { ModelPreview, modelError } from "./ModelPreview";
import { imageSource, photoRaster, type ModelImage } from "./modelImages";
import { AlignPhoto, ViewImage, type Photo } from "./ViewAlignment";
import { exampleView } from "./viewExample";
import "./multiView.css";

interface Reference {
  photo: Photo;
  node: ModelImage;
  file?: File;
  corners: ViewCorners;
}
type References = Partial<Record<HouseView, Reference>>;
type Settings = Partial<Record<ModelField, string>>;

async function decode(source: File | ModelImage, workspace: string): Promise<Reference> {
  if (!(source instanceof File)) {
    const photo = await photoRaster(await imageSource(source, workspace));
    return { node: source, photo, corners: fullView };
  }
  if (source.size > 16 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(source.type)) throw new Error("SCULTA_IMAGE");
  const url = URL.createObjectURL(source);
  try {
    const photo = await photoRaster(url);
    const node = createAssetNode({ x: 0, y: 0 }, {
      assetId: "", fileName: source.name, assetKind: "image", mime: source.type, sizeBytes: source.size,
    });
    return { node, file: source, photo, corners: fullView };
  } finally { URL.revokeObjectURL(url); }
}

function makeDraft(refs: References, values: Settings) {
  const sources: ViewHouse["sources"] = {}, alignment: ViewHouse["alignment"] = {};
  const images = new Map<string, TraceImage>();
  const photos: Partial<Record<HouseView, Photo>> = {};
  for (const view of houseViews) {
    const face = refs[view];
    if (!face) continue;
    const { photo, node, corners } = face;
    photos[view] = photo;
    alignment[view] = corners;
    sources[view] = node;
    images.set(node.id, { ...photo, photo });
  }
  const number = (key: ModelField, fallback = parameters[key].initial) =>
    values[key] === undefined ? fallback : values[key] === "" ? NaN : Number(values[key]);
  const buildingWidth = number("buildingWidth");
  const estimate = estimateHouse(buildingWidth, photos, alignment);
  const dimensions = {
    buildingWidth, buildingDepth: number("buildingDepth", estimate.buildingDepth), wallHeight: number("wallHeight", estimate.wallHeight),
    entryWidth: number("entryWidth"), entryCenter: number("entryCenter"), doorHeight: number("doorHeight"),
  };
  const recipe: ViewHouse = { dimensions, alignment, sources, roofRise: number("roofRise", 1600) };
  return { recipe, images };
}

export function MultiViewStart({ selected, add }: { selected?: ModelImage; add: (board: CanvasBoard) => void }) {
  const { workspace, board, language, queue } = useModel();
  const zh = language === "zh";
  const [refs, setRefs] = useState<References>({});
  const [values, setValues] = useState<Settings>({});
  const [view, setView] = useState<HouseView>("front");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [ready, setReady] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const assets = board.nodes.filter(isModelImage);
  const current = refs[view];
  const hasSide = !!(refs.left || refs.right);
  const complete = !!refs.front && !!refs.back && hasSide;
  const title = viewNames[view][language];
  const remaining = [!refs.front && (zh ? "正面" : "front"), !hasSide && (zh ? "任一侧面" : "one side"),
    !refs.back && (zh ? "背面" : "back")].filter(Boolean);
  const draft = useMemo(() => makeDraft(refs, values), [refs, values]);
  const program = useMemo(() => {
    if (!preview || !complete) return;
    const group = houseFromViews(draft.recipe, language);
    return compileModel(group, group.nodes[group.nodes.length - 1].id, language, undefined, draft.images);
  }, [draft, language, preview, complete]);

  function task() {
    pending.current?.abort();
    setBusy(true);
    setError("");
    return pending.current = new AbortController();
  }
  function replace(face?: Reference) {
    setError("");
    setRefs(previous => ({ ...previous, [view]: face }));
  }
  async function choose(input: File | ModelImage | "example") {
    const job = task();
    try {
      if (input === "example") {
        const examples: References = {};
        for (const slot of houseViews) {
          examples[slot] = await decode(await exampleView(slot), workspace);
          if (job.signal.aborted) return;
        }
        setRefs(examples);
        setValues({ buildingWidth: "8600", entryCenter: "30" });
        setView("front");
      } else {
        const face = await decode(input, workspace);
        if (!job.signal.aborted) replace(face);
      }
    } catch {
      if (!job.signal.aborted) setError(zh ? "无法读取图片。请选择 16 MB 以内的 PNG、JPEG 或 WebP。" :
        "Cannot load image. Choose a PNG, JPEG or WebP up to 16 MB.");
    } finally {
      if (!job.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (selected) void choose(selected);
    return () => pending.current?.abort();
  }, [selected?.id, workspace]);

  async function insert() {
    if (!ready || !program?.code || busy) return;
    const job = task();
    try {
      const sources: ViewHouse["sources"] = {};
      const existing = new Set<string>();
      for (const slot of houseViews) {
        const face = refs[slot];
        if (!face) continue;
        if (face.file) {
          const bytes = new Uint8Array(await face.file.arrayBuffer());
          if (job.signal.aborted) return;
          const meta = await ingestCanvasAssetBytes(face.file.name, face.file.type, Array.from(bytes));
          if (job.signal.aborted) return;
          sources[slot] = createAssetNode({ x: 0, y: 0 }, meta);
        } else {
          sources[slot] = face.node;
          existing.add(face.node.id);
        }
      }
      const group = houseFromViews({ ...draft.recipe, sources }, language);
      const nodes = group.nodes.filter(n => !existing.has(n.id));
      const shift = nodes.some(isModelImage) ? 0 : 346;
      add({ ...group, nodes: nodes.map(n => ({ ...n, x: n.x - shift })) });
    } catch (e) {
      if (!job.signal.aborted) { setBusy(false); setError(modelError(e, zh)); }
    }
  }
  function field(key: ModelField, label: string) {
    const spec = parameters[key];
    const value = key === "roofRise" ? draft.recipe.roofRise : draft.recipe.dimensions[key];
    const invalid = !Number.isFinite(value) || value! < spec.min || value! > spec.max;
    return <label className="mv-field" data-invalid={invalid}>
      <span>{label}</span>
      <input type="number" step="any" min={spec.min} max={spec.max} value={values[key] ?? (Number.isFinite(value) ? value : "")}
        data-testid={"mv-" + key} aria-label={label} aria-invalid={invalid} disabled={busy}
        onChange={e => setValues({ ...values, [key]: e.target.value })} />
      <small>{spec.unit}</small>
    </label>;
  }
  const cornerHint = view === "overhead"
    ? zh ? "框选完整屋顶，正面朝向图的下边。" : "Frame the whole roof. Front edge at the bottom."
    : zh ? "拖动四角框选檐口到地面的外墙，排除屋顶、天空和地面。" : "Drag corners around the wall from eaves to ground. Leave the roof and sky out.";
  return <div className="mv-start" data-testid="multi-view">
    <div className="mv-header">
      <h4>{preview ? zh ? "2 / 2　确认尺寸与贴图" : "2 / 2　Scale & preview" : zh ? "1 / 2　选择并对齐参考图" : "1 / 2　Add & align views"}</h4>
      {preview ? <button type="button" disabled={busy} onClick={() => { setPreview(false); setReady(false); setError(""); }}>
        {zh ? "返回调整图片" : "Back to images"}</button> :
        !houseViews.some(key => refs[key]) && <button type="button" disabled={busy} data-testid="mv-example" onClick={() => void choose("example")}>
          {zh ? "试用示例图" : "Try sample images"}</button>}
    </div>
    {!preview ? <>
      <div className="mv-slots">
        {houseViews.map(slot => {
          const face = refs[slot];
          const optional = slot === "overhead" || ((slot === "right" || slot === "left") && hasSide && !face);
          return <button key={slot} type="button" data-testid={"mv-slot-" + slot} aria-pressed={view === slot}
            disabled={busy} onClick={() => { setView(slot); setError(""); }}>
            <span>{face ? <ViewImage photo={face.photo} /> : <IconPlus className="canvas-glyph" />}</span>
            <strong>{viewNames[slot][language]}{face ? <IconCheck className="canvas-glyph" /> : optional ? <small>{zh ? "可选" : "Optional"}</small> : null}</strong>
          </button>;
        })}
      </div>
      <div className="mv-source" onDragOver={e => { e.preventDefault(); e.stopPropagation(); }} onDrop={e => {
        e.preventDefault(); e.stopPropagation();
        if (busy) return;
        if (e.dataTransfer.files.length === 1) void choose(e.dataTransfer.files[0]);
        else setError(zh ? "每个方向放入一张图片。" : "Drop one image per view.");
      }}>
        <input type="file" hidden ref={picker} accept="image/png,image/jpeg,image/webp" data-testid="mv-file" onChange={e => {
          const file = e.target.files?.[0];
          if (file) void choose(file);
          e.target.value = "";
        }} />
        <div className="mv-tools">
          <strong>{title}</strong>
          <span title={current?.node.title}>{current?.node.title}</span>
          {!!assets.length && <select disabled={busy} value={current && !current.file ? current.node.id : ""}
            aria-label={zh ? "使用画布素材" : "Use canvas image"} onChange={event => {
              const asset = assets.find(n => n.id === event.target.value);
              if (asset) void choose(asset);
            }}>
            <option value="" disabled>{zh ? "从画布选择" : "From canvas"}</option>
            {assets.map(node => <option key={node.id} value={node.id}>{node.title}</option>)}
          </select>}
          {current && <>
            <button type="button" disabled={busy} onClick={() => replace({ ...current, corners: fullView })}>{zh ? "恢复整图" : "Use full image"}</button>
            <button type="button" disabled={busy} onClick={() => picker.current?.click()}>{zh ? "替换" : "Replace"}</button>
            <button type="button" disabled={busy} data-testid="mv-remove" onClick={() => replace()}>{zh ? "移除" : "Remove"}</button>
          </>}
        </div>
        {current ? <AlignPhoto key={current.photo.revision} language={language} photo={current.photo} corners={current.corners}
          onChange={corners => replace({ ...current, corners })} /> :
          <button type="button" className="mv-drop" disabled={busy} onClick={() => picker.current?.click()}>
            <IconImageIcon className="canvas-glyph" />
            <strong>{zh ? "选择或拖入" + title + "图" : "Choose or drop a " + title.toLowerCase() + " image"}</strong>
            <small>PNG / JPEG / WebP　≤ 16 MB</small>
          </button>}
        <p>{cornerHint}</p>
      </div>
    </> : <div className="mv-review">
      <div>
        {program && <ModelPreview large draft queue={queue} language={language} title="" program={program} onReady={setReady} />}
        <p>{zh ? "外墙照片按四角校正。门窗默认是贴图，缺图的一侧使用墙体底色。"
          : "Each photo is projected onto a wall. Doors and windows are painted on. Missing sides use the wall color."}</p>
      </div>
      <div className="mv-params">
        <strong>{zh ? "输入已知房宽" : "Set the measured width"}</strong>
        <p>{zh ? "按图片比例估算进深和墙高，可用实测值覆盖。" : "Depth and height are estimates. Enter measurements for a closer fit."}</p>
        {field("buildingWidth", zh ? "房宽" : "Wall width")}
        {field("buildingDepth", zh ? "进深" : "Depth")}
        {field("wallHeight", zh ? "墙高" : "Height")}
        <button type="button" disabled={busy} onClick={() => setValues({ ...values, wallHeight: undefined, buildingDepth: undefined })}>
          {zh ? "按比例重新估算" : "Restore estimates"}</button>
        {field("roofRise", zh ? "屋脊抬高" : "Roof rise")}
        <label className="model-check"><input type="checkbox" disabled={busy} data-testid="mv-door" checked={values.entryWidth !== undefined}
          onChange={e => setValues({ ...values, entryWidth: e.target.checked ? "1200" : undefined })} />
          {zh ? "切出可通行的正面门洞" : "Cut a front doorway"}</label>
        {values.entryWidth !== undefined && <>
          {field("entryWidth", zh ? "门洞宽" : "Door width")}
          {field("doorHeight", zh ? "门高" : "Door height")}
          {field("entryCenter", zh ? "门中心距左边" : "Center from left")}
        </>}
      </div>
    </div>}
    {error && <div className="model-alert" role="alert">{error}</div>}
    <footer className="mv-footer">
      <span>{busy ? zh ? "处理中…" : "Working…" : !complete ? (zh ? "还需" : "Add ") + remaining.join(zh ? "、" : ", ") :
        zh ? "在本机生成，图片不会发送给 AI。" : "Processed locally. No images are sent to AI."}</span>
      <button type="button" className="model-primary" data-testid={preview ? "mv-create" : "mv-preview"}
        disabled={!complete || busy || (preview && (!ready || !!program?.error))}
        onClick={() => { if (preview) void insert(); else { setPreview(true); setError(""); } }}>
        {preview ? zh ? "添加到画布" : "Add to canvas" : zh ? "预览房屋" : "Preview house"}<IconArrowRight className="canvas-glyph" />
      </button>
    </footer>
  </div>;
}
