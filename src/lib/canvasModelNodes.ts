import type { CanvasBoard, CanvasNode, CanvasNodeBase, CanvasReplySource } from "./canvasBoard";
import { operations, parameters, rims } from "./canvasModelSpec.json";

export { parameters, rims };
export type ModelOp = keyof typeof operations;
export type ModelField = keyof typeof parameters;
export type SolidPort = "shape" | "tool";
export const wallViews = ["front", "right", "back", "left"] as const;
export const houseViews = [...wallViews, "overhead"] as const;
export type HouseView = typeof houseViews[number];
export type ViewCorners = [number, number, number, number, number, number, number, number];
export type ViewAlignment = Partial<Record<HouseView, ViewCorners>>;
export type ImagePort = "image" | HouseView;
export const isHouseView = (port?: string | null): port is HouseView => houseViews.some(k => k === port);
export type ModelPort = SolidPort | ModelField | ImagePort;
export type ModelLanguage = "zh" | "en";

export interface ModelNode extends CanvasNodeBase {
  kind: "model3d";
  source?: CanvasReplySource;
  op: ModelOp;
  params: Record<string, number>;
  color?: string;
  rim?: string;
  /** Clockwise normalized image coordinates. The only stored image data is a Canvas asset edge. */
  alignment?: ViewAlignment;
}

export const modelOps = operations as Record<ModelOp, {
  zh: string; en: string; inputs: SolidPort[]; fields: ModelField[]; color?: string; image?: boolean; views?: HouseView[];
}>;

export function isModelNode(node: CanvasNode): node is ModelNode {
  return node.kind === "model3d";
}

export function isModelImage(node: CanvasNode): node is Extract<CanvasNode, { kind: "file" | "asset" }> {
  return (node.kind === "asset" && node.assetKind === "image") ||
    (node.kind === "file" && /\.(png|jpe?g)$/i.test(node.path));
}

export function modelInput(board: CanvasBoard, source: CanvasNode, target: ModelNode, preferred?: string | null) {
  const spec = modelOps[target.op];
  if (spec.image && isModelImage(source)) {
    const ports: ImagePort[] = spec.views ?? ["image"];
    return ports.find(port => (!preferred || preferred === port) &&
      !board.edges.some(e => e.target === target.id && e.targetHandle === port));
  }
  const ports = isModelNode(source) ? spec.inputs
    : source.kind === "parameter" || source.kind === "constant" || source.kind === "calculate" ? spec.fields : [];
  return ports.find(port => (!preferred || port === preferred) &&
    !board.edges.some(e => e.target === target.id && e.targetHandle === port));
}

export function validModelValue(key: ModelField, value: number) {
  const field = parameters[key];
  return Number.isFinite(value) && value >= field.min && value <= field.max &&
    (field.unit !== "" || field.step !== 1 || Number.isInteger(value));
}
