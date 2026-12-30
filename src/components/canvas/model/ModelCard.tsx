import { Handle, Position } from "@xyflow/react";
import { useMemo, useRef, useState } from "react";
import { canConnectCanvasNodes } from "../../../lib/canvasBoard";
import { compileModel, isBooleanOp, isPrimitive, modelInputs, setModelInput, solidLabel, wiredValue } from "../../../lib/canvasModel";
import {
  isModelImage, modelOps, parameters, rims, validModelValue, type ModelField, type ModelNode, type ModelOp, type SolidPort,
} from "../../../lib/canvasModelNodes";
import { viewNames } from "../../../lib/canvasModelViews";
import { ViewAlignmentEditor } from "./ViewAlignment";
import { IconClose, IconExpand, IconPlus } from "../../Icons";
import { useModel } from "./ModelContext";
import { ModelIcon } from "./ModelIcon";
import { formatMeasure, ModelPreview } from "./ModelPreview";

const rimNames = {
  zh: ["竖直边", "顶部边缘", "底部边缘", "外边缘", "全部边缘"],
  en: ["Vertical edges", "Top rim", "Bottom rim", "Outer rim", "All edges"],
};

function NumberControl({ node, field }: { node: ModelNode; field: ModelField }) {
  const { language, patch } = useModel();
  const value = node.params[field];
  const spec = parameters[field];
  const [text, setText] = useState<string>();
  const [dragLimit, setDragLimit] = useState<number>();
  const moving = useRef<number | undefined>(undefined);
  const dragging = useRef(false);
  const escaped = useRef(false);
  const invalid = text !== undefined && (!text.trim() || !validModelValue(field, Number(text)));
  const signed = spec.min < 0;
  const max = dragLimit ?? Math.min(spec.max, Math.max(spec.slider, Math.ceil(Math.abs(value) / spec.slider) * spec.slider));
  const min = signed ? -max : spec.min;
  const label = spec[language];
  const setValue = (n: number, temporary?: boolean) => {
    if (validModelValue(field, n)) patch(node.id, { params: { ...node.params, [field]: n } }, temporary);
  };
  const finish = (cancel = false) => {
    if (!dragging.current) return;
    dragging.current = false;
    if (cancel) patch(node.id);
    else if (moving.current !== undefined) setValue(moving.current);
    moving.current = undefined;
    setDragLimit(undefined);
  };
  const range = spec.min + ' – ' + spec.max + ' ' + spec.unit;
  return <>
    <input type="range" min={min} max={max} step="any" value={value}
      aria-label={label + (language === "zh" ? " 滑块" : " slider")} data-field={field}
      onPointerDown={event => {
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragLimit(max);
      }}
      onChange={event => {
        const raw = Number(event.target.value);
        const n = Math.min(spec.max, Math.max(spec.min, Number((Math.round(raw / spec.step) * spec.step).toFixed(4))));
        if (!dragging.current) setValue(n);
        else {
          moving.current = n;
          setValue(n, true);
        }
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key.startsWith("Arrow")) {
          event.preventDefault();
          const sign = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : -1;
          setValue(Number((value + spec.step * sign * (event.shiftKey ? 10 : 1)).toFixed(6)));
        }
      }}
      onPointerCancel={() => finish(true)} onLostPointerCapture={() => finish()} onPointerUp={() => finish()} onBlur={() => finish()} />
    <div className="model-number" data-invalid={invalid} title={range}>
      <input type="number" step="any" min={spec.min} max={spec.max} value={text ?? value} aria-label={label}
        aria-invalid={invalid} data-testid={'model-field-' + field} onFocus={e => { escaped.current = false; e.target.select(); }}
        onChange={e => {
          setText(e.target.value);
          if (e.target.value.trim() && validModelValue(field, Number(e.target.value))) setValue(Number(e.target.value), true);
        }}
        onBlur={() => {
          if (text !== undefined && !invalid && !escaped.current) setValue(Number(text));
          else patch(node.id);
          setText(undefined);
        }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); escaped.current = true; }
          if (event.key === "Enter" || event.key === "Escape") event.currentTarget.blur();
        }} />
      {spec.unit && <small>{spec.unit}</small>}
      {invalid && <em role="alert">{range}</em>}
    </div>
  </>;
}

function ShapeControl({ node, port, source, handles }: { node: ModelNode; port: SolidPort; source?: string; handles: boolean }) {
  const { language, models, board, onChange } = useModel();
  const label = solidLabel(port, language);
  const options = useMemo(() => {
    const free = source ? setModelInput(board, node.id, port, "") : board;
    return models.filter(n => n.op !== "preview" || n.id === source)
      .filter(n => canConnectCanvasNodes(free, n.id, node.id, port));
  }, [board, models, node.id, port, source]);
  const unlink = language === "zh" ? "断开" : "Disconnect";
  const change = (id: string) => onChange(current => setModelInput(current, node.id, port, id));
  return <div className="model-field model-solid" data-missing={!source}>
    {handles && <Handle type="target" position={Position.Left} id={port} className="model-socket" title={label} />}
    <span>{label}</span>
    <select value={source ?? ""} onChange={event => change(event.target.value)} aria-label={label}>
      <option value="">{language === "zh" ? "选择或连线…" : "Select or wire…"}</option>
      {options.map(n => <option key={n.id} value={n.id}>{n.title}{models.filter(m => m.title === n.title).length > 1
        ? ' · ' + (models.indexOf(n) + 1) : ''}</option>)}
    </select>
    {source && <button type="button" title={unlink} aria-label={unlink + ' ' + label} onClick={() => change("")}><IconClose className="canvas-glyph" /></button>}
  </div>;
}

export function ModelFields({ node, handles = false }: { node: ModelNode; handles?: boolean }) {
  const { language, board, onChange, frames, patch } = useModel();
  const zh = language === "zh";
  const ports = modelInputs(board, node.id);
  const spec = modelOps[node.op];
  return <div className="model-fields nodrag nopan nowheel" onDoubleClick={e => e.stopPropagation()}>
    {spec.image && (spec.views ?? ["image" as const]).map(port => {
      const label = port === "image" ? zh ? "图片" : "Image" : viewNames[port][language];
      const optional = port === "overhead" || ((port === "right" || port === "left") && !!(ports.right || ports.left));
      const assets = board.nodes.filter(isModelImage);
      return <div key={port} className="model-field model-solid" data-missing={!optional && !ports[port]}>
        {handles && <Handle type="target" position={Position.Left} id={port} title={label} className="model-socket image" />}
        <span>{label}</span>
        <select value={ports[port] ?? ""} aria-label={label + (zh ? "来源" : " source")}
          onChange={e => { const id = e.target.value; onChange(current => setModelInput(current, node.id, port, id)); }}>
          <option value="">{optional ? zh ? "可选" : "Optional" : zh ? "选择或连线…" : "Select or wire…"}</option>
          {assets.map((n, index) => <option key={n.id} value={n.id}>{n.title}
            {assets.some(other => other.id !== n.id && other.title === n.title) ? " · " + (index + 1) : ""}</option>)}
        </select>
      </div>;
    })}
    {!handles && node.op === "elevations" && <ViewAlignmentEditor node={node} />}
    {isBooleanOp(node.op) && <div className="model-field">
      <span>{zh ? "布尔" : "Mode"}</span>
      <select aria-label={zh ? "布尔运算" : "Boolean operation"} value={node.op} onChange={e => {
        const op = e.target.value as ModelOp;
        patch(node.id, { op, ...(node.title === spec[language] && { title: modelOps[op][language] }) });
      }}>{(["cut", "union", "intersect"] as const).map(op => <option key={op} value={op}>{modelOps[op][language]}</option>)}</select>
    </div>}
    {spec.inputs.map(port => <ShapeControl key={port} node={node} port={port} source={ports[port]} handles={handles} />)}
    {node.op === "bevel" && <div className="model-field">
      <span>{zh ? "边缘" : "Edges"}</span>
      <select value={node.rim} aria-label={zh ? "边缘" : "Edges"} onChange={event => patch(node.id, { rim: event.target.value })}>
        {rims.map((key, i) => <option key={key} value={key}>{rimNames[language][i]}</option>)}
      </select>
    </div>}
    {spec.color && <div className="model-field">
      <span>{zh ? "颜色" : "Color"}</span>
      <input type="color" value={node.color} aria-label={zh ? "颜色" : "Color"} onChange={e => patch(node.id, { color: e.target.value })} />
      {Array.from(new Set([spec.color, "#3278cf", "#b65b43", "#367882", "#e2e7ed", "#303c51"])).map(color =>
        <button key={color} type="button" className="model-swatch" aria-label={color} style={{ backgroundColor: color }}
          onClick={() => patch(node.id, { color })} />)}
    </div>}
    {spec.fields.map(key => {
      const label = parameters[key][language];
      const link = ports[key];
      const frame = link ? frames.get(link) : undefined;
      const value = wiredValue(frame, key);
      const unlink = (zh ? "断开 " : "Disconnect ") + label;
      return <div key={key} className="model-field">
        {handles && <Handle type="target" position={Position.Left} id={key} className="model-socket numeric"
          title={zh ? '连接数值节点 · ' + label : 'Connect a numeric node · ' + label} />}
        <span title={label}>{label}</span>
        {link ? <>
          <output title={frame?.node.title}>{frame?.node.title} · {value === undefined ? "—" : formatMeasure(value) + parameters[key].unit}</output>
          <button type="button" aria-label={unlink} title={unlink}
            onClick={() => onChange(current => setModelInput(current, node.id, key, ""))}><IconClose className="canvas-glyph" /></button>
        </> : key === "polarity" ? <select value={node.params.polarity} aria-label={label}
          onChange={e => patch(node.id, { params: { ...node.params, polarity: Number(e.target.value) } })}>
          {(zh ? ["自动识别", "深色", "浅色", "不透明区域"] : ["Auto", "Dark", "Light", "Opaque"]).map((name, i) =>
            <option key={i} value={i}>{name}</option>)}</select>
          : <NumberControl node={node} field={key} />}
      </div>;
    })}
  </div>;
}

export function ModelCard({ node: saved, selected }: { node: ModelNode; selected?: boolean }) {
  const { board, frames, images, models, language, open, active, activate, queue, dialog } = useModel();
  const node = models.find(n => n.id === saved.id) ?? saved;
  const preview = node.op === "preview";
  const program = useMemo(() => preview ? compileModel(board, node.id, language, frames, images) : undefined,
    [preview, board.nodes, board.edges, frames, images, language, node.id]);
  const zh = language === "zh";
  const expand = zh ? "放大预览与编辑" : "Preview and edit";
  const next = zh ? "添加下一步" : "Add next step";
  const output = zh ? "实体输出" : "Solid output";
  const edit = () => open({ type: "edit", id: node.id });
  const label = modelOps[node.op][language];
  return <article className="model-card" data-testid={'model-card-' + node.op} data-selected={!!selected}
    data-group={preview ? "preview" : isPrimitive(node.op) ? "shape" : isBooleanOp(node.op) ? "boolean" : "modifier"}
    onDoubleClick={edit}>
    <header>
      <ModelIcon op={node.op} />
      <strong title={node.title}>{node.title}</strong>
      {node.title !== label && <small>{label}</small>}
      <button type="button" className="nodrag nopan" title={expand} aria-label={expand} onClick={edit}><IconExpand className="canvas-glyph" /></button>
      {(!preview || modelInputs(board, node.id).shape) && <button type="button" className="nodrag nopan model-next"
        title={next} aria-label={next} onClick={() => open({ type: "next", id: node.id })}><IconPlus className="canvas-glyph" />{preview && (zh ? "下一步" : "Next")}</button>}
      <Handle type="source" position={Position.Right} className="model-socket" title={output} />
    </header>
    <ModelFields node={node} handles />
    {program && <ModelPreview title={node.title} language={language} program={program} queue={queue}
      active={active === node.id} onActivate={() => activate(node.id)} suspended={dialog?.type === "edit"} />}
  </article>;
}
