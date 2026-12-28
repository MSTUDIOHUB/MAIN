import { useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { IconCheck, IconEdit, IconExpand, IconPlus, IconTrash } from "../Icons";

interface Props {
  src: string;
  title: string;
  language: "zh" | "en";
  draft?: FrameAnnotations;
  onChange: (draft: FrameAnnotations) => void;
}

// Tenths of a percent in image space stay stable across zoom, scrolling and thumbnail replacement.
type Point = { x: number; y: number };
type Region = Point & { width: number; height: number };
type Annotation = { id: number; region: Region; note: string };
export interface FrameAnnotations {
  items: Annotation[];
  nextId: number;
  editing: boolean;
  selectedId?: number;
  zoom?: number | "fit";
}
const emptyDraft: FrameAnnotations = { items: [], nextId: 1, editing: false };
const extent = 1000;
const percent = (n: number) => `${n / 10}%`;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function position(event: MouseEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: clamp(Math.round((event.clientX - bounds.left) / bounds.width * extent), 0, extent),
    y: clamp(Math.round((event.clientY - bounds.top) / bounds.height * extent), 0, extent),
  };
}

function rectangle(start: Point, end: Point): Region {
  return {
    x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y),
  };
}

function coordinates(region: Region, zh: boolean) {
  return `x=${percent(region.x)}, y=${percent(region.y)} · ${zh ? "宽" : "W"} ${percent(region.width)} × ${zh ? "高" : "H"} ${percent(region.height)}`;
}

export function formatAnnotations(items: Annotation[], frameNumber: number, zh: boolean) {
  if (!items.length) return "";
  return [
    `**${zh ? "用户批注 · 截图" : "User annotation · Frame"} #${frameNumber}**`,
    zh ? "以图片左上角为原点" : "Relative to the image’s top-left corner",
    ...items.map(({ id, region, note }) => [
      `**${zh ? "区域" : "Region"} ${id}** · ${coordinates(region, zh)}`,
      note.trim(),
    ].filter(Boolean).join("\n")),
  ].join("\n\n");
}

function RegionBox({ region, children, selected }: { region: Region; children?: ReactNode; selected?: boolean }) {
  return (
    <span className="canvas-vv-region" data-testid={children ? "canvas-vv-region" : undefined} data-selected={selected || undefined}
      style={{ left: percent(region.x), top: percent(region.y), width: percent(region.width), height: percent(region.height) }}>
      {children}
    </span>
  );
}

export default function CanvasValidationImage({ src, title, language, draft = emptyDraft, onChange }: Props) {
  const zh = language === "zh";
  const { items, editing, selectedId, zoom = "fit" } = draft;
  const setZoom = (value: number | "fit") => onChange({ ...draft, zoom: value });
  const current = items.find(item => item.id === selectedId);
  const [preview, setPreview] = useState<Region>();
  const drag = useRef<{ id: number; start: Point; clientX: number; clientY: number } | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const scale = zoom === "fit" ? 1 : zoom;

  function stopDrag() {
    drag.current = null;
    setPreview(undefined);
  }

  function edit(id?: number) {
    stopDrag();
    onChange({ ...draft, editing: true, selectedId: id });
    surface.current?.focus({ preventScroll: true });
  }

  function finish() {
    stopDrag();
    onChange({ ...draft, editing: false, selectedId: undefined });
    toggle.current?.focus({ preventScroll: true });
  }

  function add(region: Region) {
    const id = draft.nextId;
    onChange({ ...draft, editing: true, nextId: id + 1, selectedId: id, items: [...items, { id, region, note: "" }] });
  }

  function update(change: Partial<Pick<Annotation, "region" | "note">>) {
    onChange({ ...draft, items: items.map(item => item.id === selectedId ? { ...item, ...change } : item) });
  }

  function remove() {
    const index = items.findIndex(item => item.id === selectedId);
    stopDrag();
    onChange({
      ...draft, selectedId: (items[index + 1] ?? items[index - 1])?.id,
      items: items.filter(item => item.id !== selectedId),
    });
    surface.current?.focus({ preventScroll: true });
  }

  function selectAt(point: Point) {
    const hit = [...items].reverse().find(({ region: r }) =>
      point.x >= r.x && point.x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height);
    if (hit) edit(hit.id);
  }

  function select(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const gesture = drag.current;
    if (gesture?.id !== event.pointerId) return;
    const end = position(event);
    // A tap selects an existing region. Dragging can add one even inside another.
    if (Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 4) {
      if (!commit) return setPreview(undefined);
      stopDrag();
      selectAt(end);
      return;
    }
    const next = rectangle(gesture.start, end);
    if (!commit) return setPreview(next);
    stopDrag();
    if (next.width && next.height) add(next);
  }

  function adjust(event: KeyboardEvent<HTMLDivElement>) {
    if (!editing || drag.current || event.currentTarget !== event.target) return;
    if (event.key === "Enter" && current) {
      event.preventDefault();
      input.current?.focus();
      return;
    }
    const dx = event.key === "ArrowLeft" ? -10 : event.key === "ArrowRight" ? 10 : 0;
    const dy = event.key === "ArrowUp" ? -10 : event.key === "ArrowDown" ? 10 : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    event.stopPropagation();
    const { x, y, width, height } = current?.region ?? { x: 400, y: 400, width: 200, height: 200 };
    const region = event.shiftKey
      ? { x, y, width: clamp(width + dx, 1, extent - x), height: clamp(height + dy, 1, extent - y) }
      : { x: clamp(x + dx, 0, extent - width), y: clamp(y + dy, 0, extent - height), width, height };
    if (current) update({ region });
    else add(region);
  }

  return (
    <div className="canvas-vv-image-editor" onKeyDown={(event) => {
      if (editing && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        if (drag.current) stopDrag();
        else finish();
      }
    }}>
      <div className="canvas-vv-viewport">
        <div
          className="canvas-vv-image-surface"
          ref={surface}
          data-editing={editing || undefined}
          style={zoom === "fit" ? undefined : { width: `${zoom * 100}%`, maxWidth: "none" }}
          tabIndex={editing ? 0 : -1}
          role="group"
          aria-label={zh ? "截图区域" : "Screenshot region"}
          aria-describedby={editing ? hintId : undefined}
          onKeyDown={adjust}
          onClick={event => { if (!editing && items.length) selectAt(position(event)); }}
          onPointerDown={(event) => {
            if (!editing || !event.isPrimary || event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { id: event.pointerId, start: position(event), clientX: event.clientX, clientY: event.clientY };
          }}
          onPointerMove={(event) => select(event, false)}
          onPointerUp={(event) => select(event, true)}
          onLostPointerCapture={(event) => { if (event.pointerId === drag.current?.id) stopDrag(); }}
        >
          <img src={src} alt={title} className="canvas-vv-stage-img" draggable={!editing} data-testid="canvas-vv-stage-image" />
          {items.map(item => (
            <RegionBox key={item.id} region={item.region} selected={selectedId === item.id}>
              <button type="button" className="canvas-vv-region-number"
                aria-label={zh ? `编辑区域 ${item.id}` : `Edit region ${item.id}`}
                onPointerDown={event => event.stopPropagation()}
                onClick={event => { event.stopPropagation(); edit(item.id); }}>
                {item.id}
              </button>
            </RegionBox>
          ))}
          {preview && <RegionBox region={preview} selected />}
        </div>
      </div>
      <div className="canvas-vv-image-tools">
        <button ref={toggle} type="button" className="canvas-vv-annotate" data-testid="canvas-vv-annotate"
          aria-pressed={editing} onClick={() => editing ? finish() : edit()}>
          {editing ? <IconCheck className="size-3.5" aria-hidden="true" /> : <IconEdit className="size-3.5" aria-hidden="true" />}
          {editing ? (zh ? "完成批注" : "Done") : (zh ? "框选批注" : "Annotate region")}
        </button>
        {editing && current && (
          <button type="button" data-testid="canvas-vv-annotation-add" onClick={() => edit()}>
            <IconPlus className="size-3.5" aria-hidden="true" />
            {zh ? "新增批注" : "Add region"}
          </button>
        )}
        <div className="canvas-answer-zoom">
          <button type="button" title={zh ? "缩小" : "Zoom out"} onClick={() => setZoom(Math.max(0.5, scale - 0.25))}>−</button>
          <button type="button" title={zh ? "适应画幅 / 100%" : "Toggle Fit / 100%"} onClick={() => setZoom(zoom === "fit" ? 1 : "fit")}>
            {zoom === "fit" ? <IconExpand className="size-3.5" /> : `${Math.round(zoom * 100)}%`}
          </button>
          <button type="button" title={zh ? "放大" : "Zoom in"} onClick={() => setZoom(Math.min(3, scale + 0.25))}>
            <IconPlus className="size-3.5" />
          </button>
        </div>
      </div>
      {(editing || items.length > 0) && (
        <div className="canvas-vv-annotation">
          {items.length > 0 && (
            <div className="canvas-vv-annotation-list" role="group" aria-label={zh ? "本图批注" : "Frame annotations"}>
              {items.map(({ id, note }) => (
                <button type="button" key={id} data-testid="canvas-vv-annotation-select" aria-pressed={id === selectedId}
                  title={note.trim() || undefined} onClick={() => edit(id)}>
                  <span>{id}</span>
                  <span>{note.trim() || (zh ? "未填写意见" : "No comment")}</span>
                </button>
              ))}
            </div>
          )}
          {editing && <div className="canvas-vv-annotation-detail">
            <p id={hintId} aria-live="polite">{current
              ? `${zh ? "区域" : "Region"} ${current.id} · ${coordinates(current.region, zh)}`
              : (zh ? "拖动可连续框选。方向键移动选区，按住 Shift 调整大小。"
                : "Drag to add regions. Use arrows to move a region or Shift and arrows to resize.")}</p>
            {current && <button type="button" data-testid="canvas-vv-annotation-delete" onClick={remove}>
              <IconTrash className="size-3.5" aria-hidden="true" />
              {zh ? "删除批注" : "Delete note"}
            </button>}
          </div>}
          {current && <textarea ref={input} key={current.id} rows={2} aria-label={zh ? "批注意见" : "Annotation"}
            placeholder={zh ? "描述这里需要调整的地方，引用时一起带入会话" : "Describe the change to include when quoting this region"}
            data-testid="canvas-vv-annotation" value={current.note} onChange={(event) => update({ note: event.target.value })} />}
        </div>
      )}
    </div>
  );
}
