import { useEffect, useRef, useState } from "react";
import { modelInputs } from "../../../lib/canvasModel";
import { houseViews, type HouseView, type ModelLanguage, type ModelNode, type ViewCorners } from "../../../lib/canvasModelNodes";
import type { TraceImage } from "../../../lib/canvasModelTrace";
import { fullView, validCorners, viewNames } from "../../../lib/canvasModelViews";
import { useModel } from "./ModelContext";

export type Photo = NonNullable<TraceImage["photo"]>;
export function ViewImage({ photo }: { photo: Photo }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(photo.width, photo.height);
    image.data.set(photo.data);
    ctx.putImageData(image, 0, 0);
  }, [photo]);
  return <canvas width={photo.width} height={photo.height} ref={canvas} />;
}

interface Props {
  photo: Photo;
  corners: ViewCorners;
  language: ModelLanguage;
  onChange: (value: ViewCorners) => void;
}

export function AlignPhoto({ photo, corners, language, onChange }: Props) {
  const [draft, setDraft] = useState<ViewCorners>();
  const current = draft ?? corners;
  const labels = language === "zh" ? ["左上", "右上", "右下", "左下"] : ["Top left", "Top right", "Bottom right", "Bottom left"];
  const stage = useRef<HTMLDivElement>(null);
  const move = (i: number, x: number, y: number, commit = false) => {
    const point = (v: number) => Math.max(0, Math.min(1, Math.round(v * 10000) / 10000));
    const next = [...current] as ViewCorners;
    next[i] = point(x);
    next[i + 1] = point(y);
    if (validCorners(next)) {
      if (commit) onChange(next);
      else setDraft(next);
    }
  };
  return <div className="mv-stage">
    <div className="mv-frame" ref={stage} style={{ width: "min(100%, calc(var(--mv-height) * " + photo.width / photo.height + "))" }}>
      <ViewImage photo={photo} />
      <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        <path d={"M0 0H1V1H0Z M" + current.join(" ") + "Z"} fill="rgba(10,18,25,.6)" fillRule="evenodd" />
        <polygon points={current.join(" ")} fill="none" stroke="#6bf1cd" strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      {labels.map((label, j) => {
        const i = j * 2, x = current[i], y = current[i + 1];
        return <button key={j} type="button" style={{ left: 100 * x + "%", top: 100 * y + "%" }}
          title={label} aria-label={label} data-testid={"view-corner-" + j}
          onPointerDown={e => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const rect = stage.current!.getBoundingClientRect();
            move(i, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
          }}
          onPointerUp={() => { if (draft) onChange(draft); setDraft(undefined); }}
          onLostPointerCapture={() => setDraft(undefined)}
          onKeyDown={e => {
            if (!e.key.startsWith("Arrow")) return;
            e.stopPropagation(); e.preventDefault();
            const d = e.shiftKey ? .02 : .002;
            move(i, x + (e.key === "ArrowLeft" ? -d : e.key === "ArrowRight" ? d : 0),
              y + (e.key === "ArrowUp" ? -d : e.key === "ArrowDown" ? d : 0), true);
          }}>{j + 1}</button>;
      })}
    </div>
  </div>;
}

export function ViewAlignmentEditor({ node }: { node: ModelNode }) {
  const { images, language, patch, board } = useModel();
  const zh = language === "zh";
  const [active, setActive] = useState<HouseView>("front");
  const ports = modelInputs(board, node.id);
  const connected = houseViews.filter(view => ports[view]);
  const view = ports[active] ? active : connected[0];
  if (!view) return null;
  const photo = images.get(ports[view]!);
  function change(value: ViewCorners) {
    patch(node.id, { alignment: { ...node.alignment, [view]: value } });
  }
  return <details className="mv-align">
    <summary>{zh ? "重新对齐图片" : "Realign images"}</summary>
    <div className="mv-tools">
      <select value={view} aria-label={zh ? "校正视图" : "View to align"} onChange={e => setActive(e.target.value as HouseView)}>
        {connected.map(key => <option key={key} value={key}>{viewNames[key][language]}</option>)}
      </select>
      <button type="button" onClick={() => change(fullView)}>{zh ? "恢复整图" : "Use full image"}</button>
    </div>
    {photo && typeof photo !== "string" && photo.photo &&
      <AlignPhoto key={photo.photo.revision} language={language} photo={photo.photo} corners={node.alignment?.[view] ?? fullView} onChange={change} />}
    <p>{view === "overhead" ? zh ? "屋顶俯视图下边对应正面。" : "Front edge at the bottom."
      : zh ? "把四角拖到墙面的檐口和地面。门洞宽设为 0 即封闭。" : "Align eaves and ground. Set Doorway to 0 for a closed wall."}</p>
  </details>;
}
