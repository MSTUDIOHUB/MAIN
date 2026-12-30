import { useMemo, useState } from "react";
import { type CanvasBoard, type CanvasPoint } from "../../../lib/canvasBoard";
import {
  compileModel, isBooleanOp, modelGroup, modelInputs, type ModelTemplate,
} from "../../../lib/canvasModel";
import { extendModel } from "../../../lib/canvasModelEdit";
import { isHouseView, isModelImage, isModelNode, modelOps, type ModelNode, type ModelOp } from "../../../lib/canvasModelNodes";
import { IconArrowRight, IconPlus } from "../../Icons";
import { useModel } from "./ModelContext";
import { ModelIcon } from "./ModelIcon";
import { MultiViewStart } from "./MultiViewStart";
import { ModelImageStart } from "./ModelImageStart";
import { DescribeModel } from "./ModelPrompt";
import { ModelThumbnail } from "./ModelPreview";

const primitives: ModelOp[] = ["box", "cylinder", "sphere", "cone", "torus", "gear"];
const sections: [string, string, ModelOp[]][] = [
  ["图片", "Image", ["trace", "lathe"]],
  ["房屋", "Architecture", ["room", "facade", "roof", "elevations"]],
  ["布尔运算", "Boolean", ["cut", "union", "intersect"]],
  ["变换与修改", "Modify", ["move", "rotate", "scale", "bevel", "shell", "material"]],
  ["复制与输出", "Repeat & preview", ["array", "radial", "preview"]],
];
const samples: [ModelTemplate, string, string][] = [
  ["cabin", "林间小屋", "Cottage"], ["plate", "开孔板", "Drilled plate"],
  ["wheel", "镂空齿轮", "Gear"], ["planter", "陶土花盆", "Clay planter"],
];

type AddGroup = (group: CanvasBoard) => void;

function Examples({ add }: { add: AddGroup }) {
  const { language, queue } = useModel();
  const templates = useMemo(() => samples.map(([id, cn, en]) => {
    const graph = modelGroup(id, language);
    return { id, graph, name: language === "zh" ? cn : en,
      code: compileModel(graph, graph.nodes[graph.nodes.length - 1].id, language).code };
  }), [language]);
  return <div className="model-examples">{templates.map(t =>
    <button key={t.id} type="button" data-testid={'model-template-' + t.id} onClick={() => add(t.graph)}>
      <div><ModelThumbnail code={t.code} queue={queue} /></div>
      <span>{t.name}</span>
    </button>)}</div>;
}

function OpButtons({ ops, select, value }: { ops: ModelOp[]; select: (op: ModelOp) => void; value?: ModelOp }) {
  const { language } = useModel();
  return <div className="model-ops">{ops.map(op => <button key={op} type="button"
    data-testid={'model-add-' + op} aria-pressed={value ? value === op : undefined} onClick={() => select(op)}>
    <ModelIcon op={op} />{modelOps[op][language]}
  </button>)}</div>;
}

export function ModelStart({ position, selected }: { position?: CanvasPoint; selected?: string }) {
  const { language, models, insert, open, activate, board, focus } = useModel();
  const zh = language === "zh";
  const image = board.nodes.filter(isModelImage).find(n => n.id === selected);
  const [tab, setTab] = useState<"create" | "image" | "views" | "nodes">(image ? "image" : "create");
  const manual = tab === "nodes";
  const [withPreview, setWithPreview] = useState(false);
  const target = models.find(n => n.id === selected);
  const add: AddGroup = group => {
    const sources = new Set(group.edges.filter(e => e.targetHandle === "image" || isHouseView(e.targetHandle)).map(e => e.source));
    const existing = board.nodes.filter(n => sources.has(n.id));
    insert(group, existing.length ? {
      x: Math.max(...existing.map(n => n.x + (n.width ?? 272))) + 70, y: Math.min(...existing.map(n => n.y)),
    } : position);
    if (existing.length) focus([...existing, ...group.nodes].map(n => n.id));
    const output = group.nodes.find(n => isModelNode(n) && n.op === "preview");
    if (output) activate(output.id);
    open();
  };
  const create = (op: ModelOp) => add(modelGroup(op, language, !manual || withPreview));
  return <div className="model-start">
    <div className="model-tabs">
      <button type="button" aria-pressed={tab === "create"} onClick={() => setTab("create")}>{zh ? "创建模型" : "Create model"}</button>
      <button type="button" aria-pressed={tab === "image"} onClick={() => setTab("image")}>{zh ? "图片转 3D" : "Image to 3D"}</button>
      <button type="button" aria-pressed={tab === "views"} data-testid="model-views-tab" onClick={() => setTab("views")}>{zh ? "多视图房屋" : "House from views"}</button>
      <button type="button" aria-pressed={manual} onClick={() => setTab("nodes")}>{zh ? "添加节点" : "Add nodes"}</button>
      {target && <button type="button" onClick={() => open({ type: "next", id: target.id })}>
        <IconPlus className="canvas-glyph" />{zh ? "接到所选节点" : "Extend selection"}</button>}
    </div>
    {tab === "views" ? <MultiViewStart selected={image} add={add} /> : tab === "image" ? <ModelImageStart selected={image} add={add}>
      {src => <DescribeModel key={src} add={add} image={src} />}
    </ModelImageStart> : <>
    {!manual && <>
      <DescribeModel add={add} />
      <div className="model-section-title">{zh ? "从示例开始" : "Start with an example"}</div>
      <Examples add={add} />
    </>}
    {manual && <p className="model-guide">{zh ? "从右侧输出拖到左侧输入。绿色接实体，橙色接图片，蓝色接「计算与交互」里的数值节点。" :
      "Drag a right output to a left input. Green accepts solids, orange accepts images and blue accepts numbers from Interactive nodes."}</p>}
    <div className="model-section-title">{zh ? "基础形体" : "Basic shapes"}
      {!manual && <small>{zh ? "自动连接预览" : "With live preview"}</small>}
    </div>
    <OpButtons select={create} ops={primitives} />
    {manual && <>
      {sections.map(([cn, en, ops]) => <div key={cn}><div className="model-section-title">{zh ? cn : en}</div>
        <OpButtons select={create} ops={ops} /></div>)}
      <label className="model-check"><input type="checkbox" checked={withPreview} onChange={e => setWithPreview(e.target.checked)} />
        {zh ? "为新节点连接预览" : "Connect a preview to the new node"}</label>
    </>}
    </>}
  </div>;
}

export function ModelNext({ node }: { node: ModelNode }) {
  const { language, board, models, place, onChange, focus, activate, open } = useModel();
  const zh = language === "zh";
  const source = node.op === "preview" ? models.find(n => n.id === modelInputs(board, node.id).shape) : node;
  const steps = source ? compileModel(board, source.id, language).steps : [];
  const assembled = steps.some(n => n.op === "facade" || n.op === "roof");
  const projected = steps.some(n => n.op === "elevations");
  const available = (op: ModelOp) => {
    if (projected) return op === "preview" || (source?.op === "elevations" && op === "roof");
    if (op === "room" || modelOps[op].image) return false;
    if (op === "facade") return source?.op === "room";
    if (op === "roof") return source?.op === "room" || source?.op === "facade";
    return !assembled || (!isBooleanOp(op) && op !== "bevel" && op !== "shell");
  };
  const [op, setOp] = useState<ModelOp>(source?.op === "room" ? "facade"
    : source?.op === "facade" || source?.op === "elevations" ? "roof" : projected ? "preview" : assembled ? "scale" : "cut");
  const [tool, setTool] = useState("new:cylinder");
  const [branch, setBranch] = useState(false);
  const [failed, setFailed] = useState(false);
  const options = models.filter(n => n.op !== "preview" && n !== source && !compileModel(board, n.id, language).steps.includes(node));
  const apply = () => {
    const selected = tool.startsWith("new:") ? { primitive: tool.slice(4) as ModelOp } : { id: tool };
    const extension = extendModel(board, node.id, op, language, place, selected, branch);
    if (!extension) { setFailed(true); return; }
    onChange(current => current === board ? extension.board : extendModel(current, node.id, op, language, place, selected, branch)?.board ?? current);
    focus(extension.focus);
    activate(extension.output);
    open();
  };
  return <div className="model-start">
    <div className="model-chain"><ModelIcon op={source?.op ?? "preview"} />{source?.title ?? "—"}
      {op !== "preview" && <><IconArrowRight className="canvas-glyph" /><strong>{modelOps[op][language]}</strong></>}
      <IconArrowRight className="canvas-glyph" /><ModelIcon op="preview" />{zh ? "预览" : "Preview"}</div>
    {projected && <p>{zh ? "在多视图房屋节点修改尺寸、门洞和贴图。添加预览可以从当前步骤新建分支。" :
      "Edit measurements, openings and textures in House from views. Add another preview to branch here."}</p>}
    {sections.map(([cn, en, ops]) => ops.some(available) && <div key={cn}><div className="model-section-title">{zh ? cn : en}</div>
      <OpButtons select={setOp} ops={ops.filter(available)} value={op} /></div>)}
    {isBooleanOp(op) && <div className="model-tool">
      <label>{zh ? "工具体" : "Tool"}
        <select value={tool} onChange={e => setTool(e.target.value)}>
          {primitives.map(id => <option value={'new:' + id} key={id}>{(zh ? "新建 · " : "New · ") + modelOps[id][language]}</option>)}
          {options.map(n => <option key={n.id} value={n.id}>{n.title} · {models.indexOf(n) + 1}</option>)}
        </select>
      </label>
      <p>{op === "cut" ? zh ? "用工具体在主体上挖孔，工具体的尺寸和位置可以继续调节。" : "Remove the tool from the shape. Adjust both on the canvas."
        : op === "union" ? zh ? "合并两个实体。" : "Combine both solids." : zh ? "只保留两个实体重叠的部分。" : "Keep the overlapping volume."}</p>
    </div>}
    {(!source || failed) && <div className="model-alert" role="alert">{zh ? "请先连接有效的主体，或更换工具体。" : "Connect a shape or choose another tool."}</div>}
    <footer className="model-prompt-actions">
      {op !== "preview" && <label className="model-check"><input type="checkbox" checked={branch} onChange={e => setBranch(e.target.checked)} />
        {zh ? "保留原预览，新建分支" : "Keep preview and branch"}</label>}
      <button type="button" className="model-primary" data-testid="model-extend" onClick={apply} disabled={!source}>
        {zh ? "添加并连接" : "Add and connect"}<IconArrowRight className="canvas-glyph" /></button>
    </footer>
  </div>;
}
