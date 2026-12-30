import type { CanvasBoard, CanvasNode, CanvasNodeBase, CanvasReplySource } from "./canvasBoard";
import { analyzeStructure, structureText, type StructureRequest } from "./canvasStructure";
import { analyzeImpact, impactText, type ImpactRequest } from "./canvasImpact";

export interface NumberRange {
  min: number;
  max: number;
  step: number;
}

export const MAX_STEPS = 2000;

export function validRange({ min, max, step }: NumberRange) {
  return [min, max, step].every(n => Number.isFinite(n) && Math.abs(n) <= 1e9)
    && min < max && step >= 1e-6 && step <= max - min + 1e-12 && (max - min) / step <= MAX_STEPS + 1e-8;
}

export function rangeValue(range: NumberRange, index: number) {
  const raw = range.min + Math.max(0, Math.min(index, rangeSteps(range))) * range.step;
  return Math.min(range.max, Number(raw.toFixed(10)));
}

export function rangeSteps({ min, max, step }: NumberRange) {
  return Math.min(MAX_STEPS, Math.floor((max - min) / step + 1e-8));
}

export function snapValue(range: NumberRange, value: number) {
  return rangeValue(range, Math.round((value - range.min) / range.step));
}

export const operations = ["add", "subtract", "multiply", "divide", "min", "max"] as const;
export const comparisons = ["gte", "lte", "gt", "lt", "eq"] as const;
export type Arithmetic = typeof operations[number];
export type Comparison = typeof comparisons[number];
export type InputPort = "left" | "right" | "value";

interface LocalBase extends CanvasNodeBase {
  source?: CanvasReplySource;
}

export interface ParameterNode extends LocalBase, NumberRange {
  kind: "parameter";
  value: number;
  unit?: string;
}
export interface ConstantNode extends LocalBase {
  kind: "constant";
  value: number;
  unit?: string;
}
export interface CalculateNode extends LocalBase {
  kind: "calculate";
  op: Arithmetic;
  unit?: string;
}
export interface CheckNode extends LocalBase {
  kind: "check";
  op: Comparison;
  threshold: number;
  unit?: string;
}
export interface DisplayNode extends LocalBase {
  kind: "display";
}
export interface ImpactNode extends LocalBase, ImpactRequest {
  kind: "impact";
}
export interface StructureNode extends LocalBase, StructureRequest {
  kind: "structure";
}
export type LocalNode = ParameterNode | ConstantNode | CalculateNode | CheckNode | DisplayNode | ImpactNode | StructureNode;
export interface LocalGraph extends CanvasBoard { nodes: LocalNode[] }

export function isLocalNode(node: CanvasNode): node is LocalNode {
  return node.kind === "parameter" || node.kind === "constant" || node.kind === "calculate" ||
    node.kind === "check" || node.kind === "display" || node.kind === "impact" || node.kind === "structure";
}

export const localNames = {
  zh: { parameter: "参数", constant: "常量", calculate: "计算", check: "条件判断", display: "结果", impact: "依赖分析", structure: "代码结构" },
  en: { parameter: "Parameter", constant: "Constant", calculate: "Calculation", check: "Condition", display: "Result", impact: "Dependencies", structure: "Code structure" },
};
export const opSymbol = {
  add: "+", subtract: "−", multiply: "×", divide: "÷", min: "min", max: "max",
  gte: "≥", lte: "≤", gt: ">", lt: "<", eq: "=",
};

export function inputPorts(node: LocalNode): InputPort[] {
  if (node.kind === "check" || node.kind === "display") return ["value"];
  if (node.kind === "calculate") return ["left", "right"];
  return [];
}

/** Explicit numeric sockets never consume model text, files, or a visual edge. */
export function availableInput(board: CanvasBoard, source: CanvasNode, target: LocalNode, preferred?: string | null) {
  if (!isLocalNode(source) || source.kind === "display") return;
  if (target.kind !== "display" && source.kind === "check") return;
  return inputPorts(target).find(port => (!preferred || port === preferred)
    && !board.edges.some(edge => edge.target === target.id && edge.targetHandle === port));
}

export function formatNumber(n: number): string {
  return String(Number(n.toPrecision(10)));
}

type CalcError = "testing" | "pending" | "missing" | "division" | "range" | "upstream" | "units" | "cycle";
const errors = {
  zh: { testing: "待验证", pending: "等待扫描", missing: "缺少输入", division: "除数不能为零", range: "数值超出范围", upstream: "上游输入无效", units: "输入单位不一致", cycle: "存在循环依赖" },
  en: { testing: "Awaiting tests", pending: "Awaiting scan", missing: "Missing input", division: "Division by zero", range: "Value out of range", upstream: "Invalid upstream input", units: "Unit mismatch", cycle: "Circular input" },
};

export interface LocalFrame {
  node: LocalNode;
  inputs: Partial<Record<InputPort, LocalFrame>>;
  value: number | boolean | null;
  unit: string;
  error?: CalcError;
  impact?: ReturnType<typeof analyzeImpact>;
  structure?: ReturnType<typeof analyzeStructure>;
}

export function formatResult(frame: LocalFrame, language: "zh" | "en") {
  if (frame.error) return errors[language][frame.error];
  if (frame.value === null) return "—";
  if (typeof frame.value === "boolean") return language === "zh"
    ? (frame.value ? "通过" : "未通过") : (frame.value ? "Pass" : "Fail");
  return [formatNumber(frame.value), frame.unit].filter(Boolean).join(" ");
}

function evaluate(node: LocalNode, inputs: LocalFrame["inputs"]): LocalFrame {
  const fail = (error: CalcError): LocalFrame => ({ node, inputs, error, unit: "", value: null });
  const output = (value: number | boolean, unit = ""): LocalFrame =>
    typeof value === "number" && !Number.isFinite(value) ? fail("range") : { node, inputs, value, unit };
  if (node.kind === "constant") return output(node.value, node.unit);
  if (node.kind === "parameter") {
    return !validRange(node) || node.value < node.min || node.value > node.max
      ? fail("range") : output(node.value, node.unit);
  }
  if (node.kind === "structure") {
    if (!node.snapshot) return fail("pending");
    const structure = analyzeStructure(node);
    const value = node.metric === "failures" ? structure.review?.failures : structure.count;
    return { ...(value == null ? fail("testing") : output(value)), structure };
  }
  if (node.kind === "impact") {
    if (!node.snapshot) return fail("pending");
    const impact = analyzeImpact(node);
    return { ...output(impact.rows.length), impact };
  }
  const { value, left, right } = inputs;
  if (node.kind === "display" || node.kind === "check") {
    if (!value) return fail("missing");
    if (value.value === null) return fail(value.error ?? "upstream");
    if (node.kind === "display") return output(value.value, value.unit);
    if (typeof value.value !== "number") return fail("upstream");
    if (value.unit && node.unit && value.unit !== node.unit) return fail("units");
    const a = value.value, b = node.threshold;
    const equal = Math.abs(a - b) <= Number.EPSILON * 8 * Math.max(Math.abs(a), Math.abs(b));
    switch (node.op) {
      case "gte": return output(equal || a > b);
      case "lte": return output(equal || a < b);
      case "gt": return output(!equal && a > b);
      case "lt": return output(!equal && a < b);
      case "eq": return output(equal);
    }
  }
  if (!left || !right) return fail("missing");
  if (typeof left.value !== "number" || typeof right.value !== "number") return fail(left.error ?? right.error ?? "upstream");
  const a = left.value, b = right.value;
  const sameDimension = node.op !== "multiply" && node.op !== "divide";
  if (sameDimension && left.unit && right.unit && left.unit !== right.unit) return fail("units");
  const unit = node.unit || (sameDimension ? left.unit || right.unit : "");
  switch (node.op) {
    case "add": return output(a + b, unit);
    case "subtract": return output(a - b, unit);
    case "multiply": return output(a * b, unit);
    case "divide": return b === 0 ? fail("division") : output(a / b, unit);
    case "min": return output(Math.min(a, b), unit);
    case "max": return output(Math.max(a, b), unit);
  }
}

/** Topological evaluation. Frames are transient; unchanged input identities
 * reuse previous results. No saved result or model-supplied expression runs. */
export function evaluateCanvas(board: CanvasBoard, previous?: ReadonlyMap<string, LocalFrame>) {
  const local = new Map(board.nodes.filter(isLocalNode).map(node => [node.id, node]));
  const incoming = new Map<string, Map<InputPort, string>>();
  const outgoing = new Map<string, string[]>();
  const pending = new Map<string, number>();
  const frames = new Map<string, LocalFrame>();
  for (const { source, target, targetHandle } of board.edges) {
    if ((targetHandle !== "left" && targetHandle !== "right" && targetHandle !== "value")
      || !local.has(source) || !local.has(target)) continue;
    const slots = incoming.get(target) ?? new Map<InputPort, string>();
    slots.set(targetHandle, source);
    incoming.set(target, slots);
    const sinks = outgoing.get(source) ?? [];
    sinks.push(target);
    outgoing.set(source, sinks);
    pending.set(target, (pending.get(target) ?? 0) + 1);
  }
  const queue = [...local.keys()].filter(id => !pending.has(id));
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i], node = local.get(id)!;
    const inputs: LocalFrame["inputs"] = {};
    for (const [port, source] of incoming.get(id) ?? []) inputs[port] = frames.get(source);
    const prev = previous?.get(id);
    frames.set(id, prev?.node === node && prev.inputs.left === inputs.left && prev.inputs.right === inputs.right &&
      prev.inputs.value === inputs.value ? prev : evaluate(node, inputs));
    for (const target of outgoing.get(id) ?? []) {
      const count = pending.get(target)! - 1;
      pending.set(target, count);
      if (!count) queue.push(target);
    }
  }
  for (const [id, node] of local) if (!frames.has(id)) {
    frames.set(id, { node, inputs: {}, value: null, error: "cycle", unit: "" });
  }
  return frames;
}

export function frameFormula(frame: LocalFrame, language: "zh" | "en") {
  const { node, inputs } = frame;
  const label = (f?: LocalFrame) => f ? formatResult(f, language) : "?";
  if (node.kind === "calculate") {
    const a = label(inputs.left), b = label(inputs.right);
    return node.op === "min" || node.op === "max"
      ? `${node.op}(${a}, ${b})` : `${a} ${opSymbol[node.op]} ${b}`;
  }
  if (node.kind === "check") {
    return [label(inputs.value), opSymbol[node.op], formatNumber(node.threshold), node.unit || inputs.value?.unit].filter(Boolean).join(" ");
  }
  return "";
}

export function frameSnapshot(frame: LocalFrame, language: "zh" | "en") {
  const { node } = frame;
  if (node.kind === "structure" && frame.structure) return structureText(node, frame.structure, language);
  if (node.kind === "impact" && frame.impact) return impactText(node, frame.impact, language);
  const formula = frameFormula(frame, language);
  return `${node.title} · ${formula ? formula + " → " : ""}${formatResult(frame, language)}`;
}

export function inputFrames(target: LocalFrame) {
  const seen = new Set<LocalFrame>([target]);
  for (const frame of seen) {
    for (const input of Object.values(frame.inputs)) if (input) seen.add(input);
  }
  return [...seen].reverse();
}

export function localSnapshot(target: LocalFrame, language: "zh" | "en") {
  if (target.node.kind === "impact" || target.node.kind === "structure") return frameSnapshot(target, language);
  const frames = inputFrames(target);
  return [language === "zh" ? "画布 · 本地计算" : "Canvas · Local calculation",
    ...frames.map(frame => frameSnapshot(frame, language))].join("\n");
}

/** Exhaust the configured discrete range rather than assuming monotonicity. */
export function solveCondition(target: LocalFrame, parameter: ParameterNode, mode: "min" | "max" = "min") {
  const inputs = inputFrames(target);
  if (target.node.kind !== "check" || !validRange(parameter) || inputs.length > 64 ||
      !inputs.some(f => f.node === parameter)) return null;
  // Collect the dependency order once, including shared ancestors only once.
  const ordered = new Set<LocalFrame>();
  function visit(frame: LocalFrame) {
    if (ordered.has(frame)) return;
    for (const f of Object.values(frame.inputs)) if (f) visit(f);
    ordered.add(frame);
  }
  visit(target);
  const candidates = new Map<LocalFrame, LocalFrame>();
  for (let i = 0; i <= rangeSteps(parameter); i++) {
    const value = rangeValue(parameter, mode === "min" ? i : rangeSteps(parameter) - i);
    for (const frame of ordered) {
      const fields: LocalFrame["inputs"] = {};
      for (const port of inputPorts(frame.node)) {
        const input = frame.inputs[port];
        if (input) fields[port] = candidates.get(input);
      }
      // Reuse unaffected branches (especially dependency snapshots) across the search.
      const unchanged = frame.node !== parameter && fields.left === frame.inputs.left
        && fields.right === frame.inputs.right && fields.value === frame.inputs.value;
      candidates.set(frame, unchanged ? frame : evaluate(frame.node === parameter ? { ...parameter, value } : frame.node, fields));
    }
    if (candidates.get(target)?.value === true) return value;
  }
  return null;
}
