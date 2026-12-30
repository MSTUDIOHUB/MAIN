import { addCanvasEdge, createCanvasBoard, type CanvasBoard, type CanvasNode } from "./canvasBoard";
import { createModelNode } from "./canvasModel";
import { houseViews, type HouseView, type ModelLanguage, type ViewAlignment } from "./canvasModelNodes";

export interface ViewHouse {
  sources: Partial<Record<HouseView, CanvasNode>>;
  alignment: ViewAlignment;
  dimensions: Record<string, number>;
  roofRise?: number;
}

// Build a complete, typed graph before insertion. The UI removes any already
// existing image cards from this group but keeps their edge endpoints.
export function houseFromViews({ sources, dimensions, alignment, roofRise }: ViewHouse, language: ModelLanguage) {
  const images = new Map(Object.values(sources).map(node => [node.id, node]));
  const y = Math.max(0, (images.size * 260 - 548) / 2);
  const house = createModelNode("elevations", language, { x: 346, y });
  Object.assign(house.params, dimensions);
  const roof = createModelNode("roof", language, { x: 648, y: y + 54 });
  const hasRoof = roofRise !== undefined;
  const view = createModelNode("preview", language, { x: hasRoof ? 950 : 648, y: y + 16 });
  view.title = language === "zh" ? "多视图房屋预览" : "House preview";
  if (hasRoof) roof.params.roofRise = roofRise;
  let group: CanvasBoard = {
    ...createCanvasBoard(), schemaVersion: 5,
    nodes: [...Array.from(images.values(), (node, i) => ({ ...node, x: 0, y: i * 260 })), house, ...(hasRoof ? [roof] : []), view],
  };
  for (const key of houseViews) {
    const source = sources[key];
    if (source) group = addCanvasEdge(group, source.id, house.id, key);
  }
  house.alignment = alignment;
  if (hasRoof) group = addCanvasEdge(group, house.id, roof.id, "shape");
  return addCanvasEdge(group, hasRoof ? roof.id : house.id, view.id, "shape");
}
