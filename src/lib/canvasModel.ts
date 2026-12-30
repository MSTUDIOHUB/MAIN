import { addCanvasEdge, createCanvasBoard, createCanvasNodeId, type CanvasBoard, type CanvasPoint } from "./canvasBoard";
import { evaluateCanvas, type LocalFrame } from "./canvasCompute";
import { houseProjection, type HouseProjection } from "./canvasModelViews";
import { photographedRoom, buildHouseStage, checkBuilding, finish, roomSolid, type Building, type ModelPart } from "./canvasModelHouse";
import { traceSolid, type TraceImages } from "./canvasModelTrace";
import {
  isModelNode, modelOps, parameters, rims, validModelValue,
  type ModelField, type ModelLanguage, type ModelNode, type ModelOp, type ModelPort, type SolidPort,
} from "./canvasModelNodes";

export type ModelTemplate = "plate" | "wheel" | "planter" | "cabin";
export const isBooleanOp = (op: ModelOp) => modelOps[op].inputs.length === 2;
export const isPrimitive = (op: ModelOp) => !modelOps[op].inputs.length;

export function createModelNode(op: ModelOp, language: ModelLanguage, point: CanvasPoint = { x: 0, y: 0 }): ModelNode {
  const type = modelOps[op];
  const params = Object.fromEntries(type.fields.map(k => [k, parameters[k].initial]));
  if (op === "array") params.dx = 40;
  if (op === "gear") params.height = 8;
  if (op === "cylinder") params.height = 36;
  return {
    id: createCanvasNodeId(), kind: "model3d", op, title: type[language], ...point,
    width: op === "preview" ? 410 : 246, params,
    ...(type.color && { color: type.color }),
    ...(op === "bevel" && { rim: "vertical" }),
  };
}

/** Recipes use exactly the same typed nodes and edges as manual authoring. */
export function modelGroup(kind: ModelTemplate | ModelOp, language: ModelLanguage, withPreview = true): CanvasBoard {
  let board: CanvasBoard = { ...createCanvasBoard(), schemaVersion: 5 };
  function add(op: ModelOp, x: number, y: number, overrides: Record<string, number> = {}, shape?: ModelNode, tool?: ModelNode) {
    const node = createModelNode(op, language, { x, y });
    Object.assign(node.params, overrides);
    board.nodes.push(node);
    if (shape) board = addCanvasEdge(board, shape.id, node.id, "shape");
    if (tool) board = addCanvasEdge(board, tool.id, node.id, "tool");
    return node;
  }
  if (kind === "cabin") {
    const room = add("room", 0, 0);
    const facade = add("facade", 306, 78, {}, room);
    const roof = add("roof", 612, 0, {}, facade);
    const view = add("preview", 918, 0, {}, roof);
    view.title = language === "zh" ? "林间小屋" : "Woodland cottage";
  } else if (kind === "plate") {
    const box = add("box", 0, 0, { sizeX: 80, height: 8 });
    const drill = add("cylinder", 0, 226, { radius: 7, height: 20 });
    const cut = add("cut", 308, 136, {}, box, drill);
    add("preview", 616, 20, {}, cut);
  } else if (kind === "wheel") {
    const gear = add("gear", 148, 0, { teeth: 28, bore: 6, height: 7 });
    const drill = add("cylinder", 0, 272, { radius: 4, height: 15, segments: 32 });
    const ring = add("radial", 308, 272, { count: 8, distance: 18 }, drill);
    const cut = add("cut", 614, 8, {}, gear, ring);
    add("preview", 922, 42, {}, cut);
  } else if (kind === "planter") {
    const cone = add("cone", 0, 0, { radius: 19, topRadius: 28, height: 45 });
    const shell = add("shell", 302, 34, { wall: 2 }, cone);
    const material = add("material", 598, 62, { metallic: 0.06, roughness: 0.68 }, shell);
    material.color = "#ce7252";
    add("preview", 898, 0, {}, material);
  } else {
    const node = add(kind, 0, 0);
    if (withPreview && kind !== "preview") add("preview", 310, 0, {}, node);
  }
  return board;
}

export function modelInputs(board: CanvasBoard, id: string) {
  const from: Partial<Record<ModelPort, string>> = {};
  for (const edge of board.edges) {
    if (edge.target === id && edge.targetHandle) from[edge.targetHandle as ModelPort] = edge.source;
  }
  return from;
}

export function setModelInput(board: CanvasBoard, id: string, port: ModelPort, source: string) {
  const current = board.edges.find(e => e.target === id && e.targetHandle === port);
  if ((current?.source ?? "") === source) return board;
  const base = current ? { ...board, edges: board.edges.filter(e => e !== current) } : board;
  if (!source) return base;
  const next = addCanvasEdge(base, source, id, port);
  return next === base ? board : next;
}

export function solidLabel(port: SolidPort, language: ModelLanguage) {
  if (port === "shape") return language === "zh" ? "主体" : "Shape";
  return language === "zh" ? "工具体" : "Tool";
}

export function wiredValue(frame: LocalFrame | undefined, key: ModelField): number | undefined {
  if (!frame || frame.error || typeof frame.value !== "number") return;
  const unit = frame.unit.trim().toLowerCase(), expected = parameters[key].unit;
  if (!unit || unit === expected || (expected === "°" && unit === "deg")) return frame.value;
  if (expected === "mm") {
    if (unit === "cm") return frame.value * 10;
    if (unit === "m") return frame.value * 1000;
    if (unit === "in") return frame.value * 25.4;
  }
}

// Only fixed operations and validated numbers enter Sculta. Canvas ids, user text,
// titles, file paths and visual edges never become executable expressions.
function expression(node: ModelNode, p: Record<string, number>, a: string, b: string) {
  switch (node.op) {
    case "room": return roomSolid(p, node.color!);
    case "elevations": case "facade": case "roof": case "trace": case "lathe": throw new Error("Expected a specialized modeling stage");
    case "box": return `box(${p.sizeX},${p.sizeY},${p.height})`;
    case "cylinder": return `cyl(${p.radius},${p.height},segs=${p.segments})`;
    case "sphere": return `sphere(${p.radius},segs=${p.segments})`;
    case "cone": return `cone(${p.radius},${p.topRadius},${p.height},segs=${p.segments})`;
    case "torus": return `torus(${p.radius},${p.tube},segs=${p.segments})`;
    case "gear": return `gear(${p.teeth},m=${p.module},h=${p.height},bore=${p.bore})`;
    case "cut": return `${a} | cut(${b})`;
    case "union": return `${a} | add(${b})`;
    case "intersect": return `${a} | intersect(${b})`;
    case "move": return `${a} | move(${p.dx},${p.dy},${p.dz})`;
    case "rotate": return `${a} | rot(${p.rx},${p.ry},${p.rz})`;
    case "scale": return `${a} | scale(${p.factor},${p.factor},${p.factor})`;
    case "bevel": return `${a} | bevel(${node.rim},${p.width},segs=${p.steps})`;
    case "shell": return `${a} | shell(${p.wall},open_top=true)`;
    case "array": return `${a} | array(${p.count},(${p.dx},${p.dy},${p.dz}))`;
    case "radial": return `${a} | radial(${p.count},r=${p.distance},axis=z)`;
    case "material": return a + finish(node.color!, "Surface", p.metallic, p.roughness);
    case "preview": return a;
  }
}

export interface ModelProgram {
  projection?: HouseProjection;
  code: string;
  steps: ModelNode[];
  error?: string;
}
interface Solid {
  name: string;
  copies: number;
  building?: Building;
  projection?: HouseProjection;
  extras?: ModelPart[];
}

/** Compile only ancestors of this output, once per shared node. Sculta's underscore
 * variables stay local so a cutter never leaks into a scene or the downloaded script. */
export function compileModel(board: CanvasBoard, target: string, language: ModelLanguage,
  frames: ReadonlyMap<string, LocalFrame> = evaluateCanvas(board), images?: TraceImages): ModelProgram {
  const zh = language === "zh";
  const nodes = new Map(board.nodes.filter(isModelNode).map(n => [n.id, n]));
  const steps: ModelNode[] = [];
  const lines = ['units("mm")'];
  const built = new Map<string, Solid>();
  const visited = new Set<string>();
  let error: string | undefined;
  function visit(id: string): Solid {
    const existing = built.get(id);
    if (existing) return existing;
    const node = nodes.get(id);
    if (!node || visited.has(id) || visited.size >= 128) {
      error ??= zh ? "请检查输入连线、循环或过长的建模链（最多 128 个节点）。" :
        "Check missing inputs, cycles or a chain exceeding 128 nodes.";
      return { name: "", copies: 0 };
    }
    visited.add(id);
    const inputs = modelInputs(board, id);
    const spec = modelOps[node.op];
    const params: Record<string, number> = {};
    const fail = (message: string) => { error ??= `${node.title} · ${message}`; };
    const solids = spec.inputs.map((port): Solid => {
      const source = inputs[port];
      if (source) return visit(source);
      fail(zh ? `请连接${solidLabel(port, language)}` : `Connect ${solidLabel(port, language)}`);
      return { name: "", copies: 0 };
    });
    for (const key of spec.fields) {
      const source = inputs[key];
      const value = source ? wiredValue(frames.get(source), key) : node.params[key];
      const field = parameters[key];
      if (value === undefined || !validModelValue(key, value)) {
        const range = `${field.min}–${field.max} ${field.unit}`;
        fail(zh ? `${field.zh} 需要有效输入（${range}），请检查数值和单位。` :
          `Check the value and unit for ${field.en} (${range}).`);
      } else params[key] = value;
    }
    if (spec.color && !/^#[\da-f]{6}$/i.test(node.color ?? "")) fail(zh ? "颜色无效" : "Invalid color");
    if (node.op === "bevel" && !rims.includes(node.rim ?? "")) fail(zh ? "倒角选择无效" : "Invalid bevel selection");
    const copies = (solids.reduce((sum, item) => sum + item.copies, 0) || 1) * (params.count ?? 1);
    if (copies > 512) fail(zh ? "阵列过大，请减少副本数量。" : "Too many repeated solids. Reduce copies.");
    const name = `_s${steps.length}`;
    steps.push(node);
    const result: Solid = { name, copies };
    const [a, b] = solids;
    if (!error && node.op === "elevations") {
      try {
        result.projection = houseProjection(node, inputs, images, zh);
        lines.push(name + " = " + photographedRoom(params, node.color!, zh));
        result.building = { room: params, facade: params, photographed: true };
        result.extras = [];
      } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
    } else if (!error && (a?.projection || b?.projection) && node.op !== "roof" && node.op !== "preview") {
      fail(zh ? "多视图房屋后可接坡屋顶或预览。请在房屋节点调整外形。" :
        "Use a gable roof or preview after a house from views. Adjust geometry in the house node.");
    } else if (!error && spec.image) {
      const image = inputs.image && images?.get(inputs.image);
      if (!inputs.image) fail(zh ? "请连接图片素材" : "Connect an image");
      else if (typeof image === "string") fail(image);
      else if (!image) fail(zh ? "正在读取图片…" : "Reading image…");
      else {
        try {
          lines.push(name + " = " + traceSolid(image, params, node.color!, zh, node.op === "lathe"));
        } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
      }
    } else if (!error && (node.op === "facade" || node.op === "roof")) {
      const invalid = checkBuilding(node.op, a.building, params, zh);
      if (invalid || !a.building) fail(invalid ?? "Room");
      else {
        result.projection = a.projection;
        result.building = { ...a.building, [node.op]: params };
        result.extras = [...(a.extras ?? []), ...buildHouseStage(node.op, a.building, params, a.name, name, node.color!, lines)];
      }
    } else if (!error) {
      if (node.op === "room") result.building = { room: params };
      if (node.op === "preview") {
        result.projection = a.projection;
        result.building = a.building;
        result.extras = a.extras;
      } else if (a?.extras?.length || b?.extras?.length) {
        if (isBooleanOp(node.op) || node.op === "bevel" || node.op === "shell") {
          fail(zh ? "此操作需要单个实体。请在组合房屋部件前使用。" : "This operation needs one solid. Apply it before assembling the house.");
        } else {
          result.extras = a.extras?.map((part, i) => {
            const ref = name + "_part" + i;
            lines.push(ref + " = " + expression(node, params, part.name, ""));
            return { ...part, name: ref };
          });
        }
      }
      if (!error) lines.push(`${name} = ${expression(node, params, a?.name, b?.name)}`);
    }
    built.set(id, result);
    return result;
  }
  const output = visit(target);
  if (output.extras) {
    const pieces = [{ name: output.name, role: "Walls" }, ...output.extras];
    for (const part of pieces) lines.push(part.role + " = " + part.name + " | unwrap(angle=45,margin=0.01)");
  } else lines.push("result = " + output.name);
  return { steps, error, projection: error ? undefined : output.projection, code: error ? "" : [...lines, ""].join("\n") };
}

export function modelSnapshot(board: CanvasBoard, node: ModelNode, language: ModelLanguage, frames?: ReadonlyMap<string, LocalFrame>) {
  const run = compileModel(board, node.id, language, frames);
  if (run.steps.some(step => modelOps[step.op].image)) {
    // A downstream note gets the authored parameters, never raw pixels,
    // original paths, a generated polygon dump or an image-loading status.
    const values = frames ?? evaluateCanvas(board);
    const steps = run.steps.map(step => {
      const { op, color, rim } = step;
      const { shape, tool, image, ...refs } = modelInputs(board, step.id);
      const params = { ...step.params };
      for (const key of modelOps[op].fields) {
        const ref = refs[key];
        if (ref) params[key] = wiredValue(values.get(ref), key) ?? NaN;
      }
      const index = (id?: string) => id && run.steps.findIndex(n => n.id === id) + 1;
      return { op, shape: index(shape), tool: index(tool), image, params, color, rim };
    });
    const label = language === "zh" ? "建模步骤（不含原图）" : "Model steps (source image excluded)";
    return label + " · " + node.title + "\n" + JSON.stringify(steps);
  }
  const label = language === "zh" ? "Sculta 建模脚本" : "Sculta model script";
  return [`${label} · ${node.title}`, run.error ?? run.code].join("\n");
}
