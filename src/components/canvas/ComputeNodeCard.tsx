import { Handle, Position } from "@xyflow/react";
import { useState, type CSSProperties } from "react";
import {
  comparisons, formatNumber, formatResult, frameFormula, inputFrames, inputPorts, localNames, operations, opSymbol,
  rangeSteps, rangeValue, snapValue, solveCondition,
  type Arithmetic, type Comparison, type LocalFrame, type LocalNode, type ParameterNode,
} from "../../lib/canvasCompute";
import {
  IconCalculate, IconCondition, IconConversation, IconEdit, IconParameter, IconRelations, IconStructure, IconTableGrid,
} from "../Icons";
import CanvasStructurePanel from "./CanvasStructurePanel";
import type { CanvasBoard } from "../../lib/canvasBoard";
import type { StructureSnapshot } from "../../lib/canvasStructure";
import CanvasImpactPanel, { type ImportRoute } from "./CanvasImpactPanel";
import "./CanvasComputation.css";

export type UpdateLocal = (id: string, patch: Partial<LocalNode>) => void;
type Language = "zh" | "en";
interface Props {
  frame: LocalFrame;
  language: Language;
  workspace?: string;
  onUpdate: UpdateLocal;
  onPreview: (path: string, line?: number) => void;
  onExpand?: (route: ImportRoute) => void;
  onExpandStructure?: (diagram: CanvasBoard) => void;
  onAddZeroCheck?: (nodeId: string) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[] }) => void;
  onPinStructureSlice?: (req: { nodeId: string; path: string; title: string; focus: number; method?: string; snapshot: StructureSnapshot }) => void;
  onOpenMarkdownAsNote?: (req: { nodeId: string; path: string; title: string }) => void;
  startScan?: boolean;
  onBusy?: (busy: boolean) => void;
}

export const localIcon = {
  parameter: IconParameter, constant: IconTableGrid, calculate: IconCalculate,
  check: IconCondition, display: IconTableGrid, impact: IconRelations, structure: IconStructure,
};

function NumberField({ label, value, onChange, unit }: {
  label: string; value: number; onChange: (n: number) => void; unit?: string;
}) {
  const [draft, setDraft] = useState<string>();
  const invalid = draft !== undefined && (!draft.trim() || !Number.isFinite(Number(draft)) || Math.abs(Number(draft)) > 1e9);
  return <label className="compute-number">
    <input type="number" step="any" aria-label={label} aria-invalid={invalid} value={draft ?? value}
      onFocus={event => event.currentTarget.select()}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== undefined && !invalid) onChange(Number(draft));
        setDraft(undefined);
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") setDraft(undefined);
      }} />
    {unit && <span title={unit}>{unit}</span>}
  </label>;
}

function ConditionSolver({ frame, language, onUpdate }: Pick<Props, "frame" | "language" | "onUpdate">) {
  const zh = language === "zh";
  const [selection, setSelection] = useState("");
  const [answer, setAnswer] = useState<{ frame: LocalFrame; parameter: ParameterNode; value: number | null }>();
  const upstream = inputFrames(frame);
  if (frame.node.kind !== "check" || upstream.length > 64) return null;
  const parameters = upstream.map(f => f.node).filter((n): n is ParameterNode => n.kind === "parameter");
  const parameter = parameters.find(n => n.id === selection) ?? parameters[0];
  if (!parameter) return null;
  const mode = frame.node.op === "lt" || frame.node.op === "lte" ? "max" : "min";
  const label = mode === "min" ? (zh ? "求最小值" : "Find min") : (zh ? "求最大值" : "Find max");
  const found = answer?.frame === frame && answer.parameter === parameter ? answer : undefined;
  return <div className="compute-solver">
    {parameters.length > 1 ? <select value={parameter.id} aria-label={zh ? "求解参数" : "Solve for"} onChange={e => setSelection(e.target.value)}>
      {parameters.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
    </select> : <span title={parameter.title}>{parameter.title}</span>}
    {found ? found.value === null ? <span role="status">{zh ? "范围内无解" : "No solution"}</span>
      : <button type="button" className="compute-apply" data-testid="compute-apply"
        onClick={() => onUpdate(parameter.id, { value: found.value! })}>
        {zh ? "代入" : "Apply"} {formatNumber(found.value)} {parameter.unit}
      </button>
      : <button type="button" data-testid="compute-solve" disabled={frame.error === "pending" || frame.error === "missing"}
        onClick={() => setAnswer({ frame, parameter, value: solveCondition(frame, parameter, mode) })}>{label}</button>}
  </div>;
}

export function ComputeBody(props: Props) {
  const { frame, language, onUpdate } = props;
  const { node, inputs } = frame;
  const zh = language === "zh";
  const output = formatResult(frame, language);
  const status = frame.error ? "error" : typeof frame.value === "boolean" ? (frame.value ? "pass" : "fail") : "value";
  const result = <output className="compute-output" data-testid="compute-output" data-status={status} title={output}>{output}</output>;
  if (node.kind === "structure") return <CanvasStructurePanel {...props} node={node} view={frame.structure} />;
  if (node.kind === "impact") return <CanvasImpactPanel {...props} node={node} result={frame.impact} />;
  if (node.kind === "parameter" || node.kind === "constant") {
    const change = (n: number) => onUpdate(node.id, { value: node.kind === "parameter" ? snapValue(node, n) : n });
    return <div className="compute-body compute-control">
      <NumberField label={node.title} value={node.value} unit={node.unit} onChange={change} />
      {node.kind === "parameter" && <>
        <input className="compute-range" type="range" min={0} max={rangeSteps(node)}
          aria-valuetext={output} aria-label={node.title} value={Math.round((node.value - node.min) / node.step)}
          style={{ "--portion": `${100 * (node.value - node.min) / (node.step * rangeSteps(node))}%` } as CSSProperties}
          onChange={e => change(rangeValue(node, Number(e.target.value)))} />
        <div className="compute-range-labels"><span>{formatNumber(node.min)}</span>
          <span>{zh ? "步长" : "Step"} {formatNumber(node.step)}</span><span>{formatNumber(rangeValue(node, rangeSteps(node)))}</span>
        </div>
      </>}
    </div>;
  }
  if (node.kind === "display") return <div className="compute-body compute-display">
    {result}<span>{inputs.value?.node.title ?? (zh ? "连接一项计算或判断" : "Connect a value or condition")}</span>
  </div>;
  const formula = frameFormula(frame, language);
  return <div className="compute-body">
    {node.kind === "calculate" ? <>
      <div className="compute-equation">
        <span title={inputs.left?.node.title}>{inputs.left?.node.title ?? (zh ? "输入 A" : "Input A")}</span>
        <select aria-label={zh ? "运算" : "Operation"} value={node.op} onChange={e => onUpdate(node.id, { op: e.target.value as Arithmetic })}>
          {operations.map(op => <option key={op} value={op}>{opSymbol[op]}</option>)}
        </select>
        <span title={inputs.right?.node.title}>{inputs.right?.node.title ?? (zh ? "输入 B" : "Input B")}</span>
      </div>
      <div className="compute-formula" title={formula}>{formula}</div>
      {result}
    </> : <>
      <div className="compute-equation">
        <span title={inputs.value?.node.title}>{inputs.value ? formatResult(inputs.value, language) : (zh ? "输入" : "Input")}</span>
        <select aria-label={zh ? "条件" : "Comparison"} value={node.op} onChange={e => onUpdate(node.id, { op: e.target.value as Comparison })}>
          {comparisons.map(op => <option key={op} value={op}>{opSymbol[op]}</option>)}
        </select>
        <NumberField label={zh ? "阈值" : "Threshold"} value={node.threshold} unit={node.unit || inputs.value?.unit}
          onChange={threshold => onUpdate(node.id, { threshold })} />
      </div>
      {result}
      <ConditionSolver frame={frame} language={language} onUpdate={onUpdate} />
    </>}
  </div>;
}

export function ComputeTitle({ frame, language }: Pick<Props, "frame" | "language">) {
  const { node } = frame;
  const Icon = localIcon[node.kind];
  return <>
    <span className="compute-icon" title={localNames[language][node.kind]}><Icon className="size-4" /></span>
    <h3 title={node.title}>{node.title}</h3>
  </>;
}

export default function ComputeNodeCard(props: Props & {
  selected: boolean; onEdit: (node: LocalNode) => void; onDraft: (id: string) => void;
}) {
  const { frame, selected, language, onEdit, onDraft } = props;
  const { node } = frame;
  const zh = language === "zh";
  return <article className="canvas-card compute-card" data-testid="compute-card" data-kind={node.kind} data-canvas-node={node.id} data-selected={selected}>
    <div className="compute-heading">
      <ComputeTitle {...props} />
      <button type="button" className="nodrag nopan" aria-label={zh ? "编辑节点" : "Edit node"} title={zh ? "编辑节点" : "Edit node"}
        onClick={() => onEdit(node)}><IconEdit className="size-3.5" /></button>
      <button type="button" className="nodrag nopan" disabled={node.kind === "structure" && !node.snapshot} title={zh ? "引用到会话" : "Quote in chat"}
        aria-label={zh ? "引用到会话" : "Quote in chat"} onClick={() => onDraft(node.id)}><IconConversation className="size-3.5" /></button>
    </div>
    <div className="compute-interaction nodrag nopan nowheel" onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <ComputeBody {...props} />
    </div>
    {inputPorts(node).map(port => <Handle key={port} type="target" id={port} position={Position.Left}
      title={port === "value" ? (zh ? "输入" : "Input") : port === "left" ? "A" : "B"}
      data-port={port} style={{ top: port === "value" ? "50%" : port === "left" ? "36%" : "70%" }} />)}
    {node.kind !== "display" && <Handle type="source" position={Position.Right} title={formatResult(frame, language)} />}
  </article>;
}
