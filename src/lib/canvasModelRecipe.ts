import { addCanvasEdge, createCanvasBoard, type CanvasBoard } from "./canvasBoard";
import { compileModel, createModelNode } from "./canvasModel";
import { modelOps, rims, validModelValue, type ModelLanguage, type ModelOp } from "./canvasModelNodes";

export const modelRecipeGuide = [
  'For a requested editable 3D solid use {"view":"model3d","title":"Drilled plate","nodes":[{"id":"a","op":"box","params":{"sizeX":80,"sizeY":40,"height":6}},{"id":"b","op":"cylinder","params":{"radius":5,"height":12}},{"id":"c","op":"cut","shape":"a","tool":"b"}]}.',
  "Use 1–32 nodes in build order. Each has a unique short ASCII id, op, optional localized title and optional params with numeric fields. The last solid is the output. Use every node. Shapes are centered, Z up, mm, degrees. Use shape for the previous solid id, tool for the second operand. No code, coordinates for UI layout or export paths.",
  "Operations and params: " + (Object.keys(modelOps) as ModelOp[]).filter(op => op !== "preview" && !modelOps[op].image)
    .map(op => op + "(" + [...modelOps[op].inputs, ...modelOps[op].fields].join(",") + ")").join(" ") + ".",
  "All numbers go inside params. Put shape, tool, bevel rim (vertical/top_rim/bottom_rim/outer_rim/all) and material color (#RRGGBB) on the node outside params. Gear bore is radius. Array dx/dy/dz are offsets per copy. Radial places a centered solid on the ring at distance from Z, no preceding move. Shell opens the top.",
  "For a cottage use room → facade → roof, directly linked by shape. Each accepts optional color outside params. Defaults in mm: room 7600 × 5400 × 3200, walls 180, door 1200 × 2200, windows 1250 × 1350, sill 900, roof rise 2100. No booleans on a multi-part building.",
].join("\n");

function record(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw);
}
function label(raw: unknown, max = 120): raw is string {
  return typeof raw === "string" && !!raw.trim() && raw.length <= max && !/[\x00-\x1f]/.test(raw);
}

/** The model supplies a recipe, never an executable script or a document.
 * References are backwards only and are remapped before any board insertion. */
export function parseModelRecipe(raw: unknown, language: ModelLanguage): CanvasBoard {
  const zh = language === "zh";
  const invalid = (where: string): never => {
    throw new Error((zh ? "建模节点无效，请检查 " : "Invalid model recipe at ") + where);
  };
  if (!record(raw) || !label(raw.title) || raw.view !== "model3d" ||
    (raw.version !== undefined && raw.version !== 1) || (raw.summary !== undefined && !label(raw.summary, 480)) ||
    Object.keys(raw).some(k => !["version", "view", "title", "summary", "nodes"].includes(k)) ||
    !Array.isArray(raw.nodes) || !raw.nodes.length || raw.nodes.length > 32) return invalid("model3d / nodes");
  let board: CanvasBoard = { ...createCanvasBoard(), schemaVersion: 5 };
  const index = new Map<string, { id: string; rank: number }>();
  const layers: number[] = [];
  for (const [i, input] of raw.nodes.entries()) {
    const at = `nodes[${i}]`;
    if (!record(input) || (input.params !== undefined && !record(input.params))) return invalid(at);
    // Some providers flatten parameter objects. Accept the same operation-specific
    // fields in either position, never conflicting keys or arbitrary properties.
    const entry = { ...input };
    delete entry.params;
    for (const [key, value] of Object.entries(input.params ?? {})) {
      if (["op", "title", "id", "params"].includes(key) || key in entry) return invalid(at + ".params." + key);
      entry[key] = value;
    }
    if (!record(entry) || !label(entry.id, 32) || !/^[a-zA-Z0-9_-]+$/.test(entry.id) || index.has(entry.id)
      || typeof entry.op !== "string" || entry.op === "preview" || !Object.prototype.hasOwnProperty.call(modelOps, entry.op) || modelOps[entry.op as ModelOp].image) return invalid(at);
    const op = entry.op as ModelOp;
    const spec = modelOps[op];
    const allowed: string[] = ["id", "op", "title", ...spec.inputs, ...spec.fields];
    if (op === "bevel") allowed.push("rim");
    if (spec.color) allowed.push("color");
    const extra = Object.keys(entry).find(k => !allowed.includes(k));
    if (extra !== undefined) return invalid(at + "." + extra);
    const node = createModelNode(op, language);
    node.id = "part-" + i;
    if (entry.title !== undefined) {
      if (!label(entry.title)) return invalid(at + ".title");
      node.title = entry.title.trim();
    }
    if (entry.rim !== undefined) {
      if (typeof entry.rim !== "string" || !rims.includes(entry.rim)) return invalid(at + ".rim");
      node.rim = entry.rim;
    }
    if (entry.color !== undefined) {
      if (typeof entry.color !== "string" || !/^#[\da-f]{6}$/i.test(entry.color)) return invalid(at + ".color");
      node.color = entry.color;
    }
    for (const key of spec.fields) {
      const value = entry[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !validModelValue(key, value)) return invalid(at + ".params." + key);
      node.params[key] = value;
    }
    board.nodes.push(node);
    let rank = 0;
    for (const port of spec.inputs) {
      const ref = entry[port];
      const source = typeof ref === "string" ? index.get(ref) : undefined;
      if (!source) return invalid(at + "." + port);
      rank = Math.max(rank, source.rank + 1);
      board = addCanvasEdge(board, source.id, node.id, port);
    }
    node.x = rank * 308;
    node.y = (layers[rank] ?? 0) * 352;
    layers[rank] = (layers[rank] ?? 0) + 1;
    index.set(entry.id, { id: node.id, rank });
  }
  const rows = Math.max(...layers);
  for (const node of board.nodes) node.y += (rows - layers[node.x / 308]) * 176;
  const result = board.nodes[board.nodes.length - 1];
  const view = createModelNode("preview", language, { x: result.x + 308, y: Math.max(0, result.y - 84) });
  view.id = "model-view";
  view.title = raw.title.trim();
  board.nodes.push(view);
  board = addCanvasEdge(board, result.id, view.id, "shape");
  const program = compileModel(board, view.id, language);
  if (program.error) throw new Error(program.error);
  if (program.steps.length !== board.nodes.length) return invalid("unused nodes");
  return board;
}
