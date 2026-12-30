import type { CanvasBoard } from "./canvasBoard";
import type { LocalFrame } from "./canvasCompute";
import { compileModel, modelInputs, wiredValue, type ModelProgram } from "./canvasModel";
import { requestModel, type ModelRequestOptions } from "./canvasModelGenerate";
import { modelOps, parameters, validModelValue, type ModelLanguage, type ModelNode } from "./canvasModelNodes";
import type { TraceImages } from "./canvasModelTrace";

export interface AdjustmentSource {
  board: CanvasBoard;
  program: ModelProgram;
  frames: ReadonlyMap<string, LocalFrame>;
  images: TraceImages;
}

interface Change {
  before: ModelNode;
  after: ModelNode;
  fields: { name: string; from: string; to: string }[];
}

export interface ModelAdjustment {
  changes: Change[];
  program: ModelProgram;
}

/** Preserve unrelated edits and never reapply a proposal to a replacement node. */
export function applyAdjustment(board: CanvasBoard, changes: Change[]) {
  if (!changes.length || changes.some(c => !board.nodes.includes(c.before))) return board;
  const byNode = new Map(changes.map(c => [c.before.id, c.after]));
  return { ...board, nodes: board.nodes.map(n => byNode.get(n.id) ?? n) };
}

function describe({ program, board, frames }: AdjustmentSource) {
  const number = (id?: string) => id && program.steps.findIndex(n => n.id === id) + 1;
  return program.steps.flatMap((node, i) => {
    if (node.op === "preview") return [];
    const links = modelInputs(board, node.id);
    const params: Record<string, number> = {}, locked: Record<string, number | undefined> = {};
    for (const key of modelOps[node.op].fields) {
      const id = links[key];
      if (id) locked[key] = wiredValue(frames.get(id), key);
      else params[key] = node.params[key];
    }
    return [{ step: i + 1, op: node.op, shape: number(links.shape), tool: number(links.tool), params, color: node.color, locked }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// AI can propose values only for existing unconnected fields and color swatches.
// All edges, titles, files, external inputs and unrelated branches stay local.
export function readAdjustment(raw: unknown, source: AdjustmentSource, language: ModelLanguage): ModelAdjustment {
  const zh = language === "zh";
  const { program, board, frames, images } = source;
  const reject = (message: string): never => { throw new Error(message); };
  const bad = zh ? "只可修改现有参数和颜色。" : "Only existing settings and colors can change.";
  if (!isRecord(raw) || Object.keys(raw).length !== 1 || !Array.isArray(raw.changes) ||
      raw.changes.length > program.steps.length) return reject(bad);
  const changes: Change[] = [];
  const seen = new Set<number>();
  for (const item of raw.changes) {
    if (!isRecord(item) || typeof item.step !== "number" || !Number.isInteger(item.step) || seen.has(item.step) ||
        Object.keys(item).some(k => !["step","params","color"].includes(k))) return reject(bad);
    const before = program.steps[item.step - 1];
    if (!before || before.op === "preview") return reject(bad);
    seen.add(item.step);
    const after = { ...before, params: { ...before.params } };
    const fields: Change["fields"] = [];
    const inputs = modelInputs(board, before.id);
    if (item.params !== undefined) {
      if (!isRecord(item.params)) return reject(bad);
      for (const [key, value] of Object.entries(item.params)) {
        const field = modelOps[before.op].fields.find(f => f === key);
        if (!field || typeof value !== "number") return reject(bad);
        if (inputs[field]) return reject(zh ? "已连线的参数请在上游调整。" : "Adjust wired parameters upstream.");
        const spec = parameters[field];
        if (!validModelValue(field, value)) return reject(field + " · " + spec.min + "–" + spec.max + spec.unit);
        if (value === before.params[field]) continue;
        fields.push({ name: spec[language], from: before.params[field] + spec.unit, to: value + spec.unit });
        after.params[field] = value;
      }
    }
    if (item.color !== undefined) {
      if (!before.color || typeof item.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(item.color)) return reject(bad);
      if (before.color.toLowerCase() !== item.color.toLowerCase()) {
        fields.push({ name: zh ? "颜色" : "Color", from: before.color, to: item.color });
        after.color = item.color;
      }
    }
    if (fields.length) changes.push({ before, after, fields });
  }
  if (!changes.length) return reject(zh ? "没有可应用的变化。请指定现有参数，或用「下一步」添加新的操作。" :
    "No changes. Specify an existing field, or add a new operation with Next.");
  const next = applyAdjustment(board, changes);
  const target = program.steps[program.steps.length - 1];
  if (next === board || !target) return reject(bad);
  const preview = compileModel(next, target.id, language, frames, images);
  if (preview.error || !preview.code) return reject(zh ? "尺寸相互冲突，请检查各部件的比例。" : "Conflicting sizes. Check the proportions.");
  return { program: preview, changes };
}

export function proposeAdjustment(args: ModelRequestOptions, source: AdjustmentSource) {
  return requestModel(args, [
    {role:"system",content:[
      'Adjust an existing editable solid. Return one JSON object {"changes":[{"step":1,"params":{"height":45}},{"step":3,"color":"#cb5240"}]}.',
      "Use the listed step numbers. Include only requested changes. Parameters may only use numeric fields already in params for that step. Never change locked values, shape, tool, step numbers or operations.",
      "Use millimeters and degrees. Diameter is twice radius. The color key is available only if already on the step. A facade controls window and door trim. Return an empty changes array if the request cannot be met. No code, markdown or extra keys.",
    ].join("\n")},
    {role:"user",content:JSON.stringify({request:args.prompt.trim(),steps:describe(source)})},
  ], async raw => {
    const adjustment = readAdjustment(raw,source,args.language);
    await args.check(adjustment.program.code);
    return adjustment;
  });
}
