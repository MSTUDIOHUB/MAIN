import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { AppConfig } from "../../../lib/appTypes";
import { updateCanvasNode, type CanvasBoard, type CanvasPoint } from "../../../lib/canvasBoard";
import { type LocalFrame } from "../../../lib/canvasCompute";
import {
  captureModelState, sameModelState, restoreModelState, type ModelState, type PositionModel,
} from "../../../lib/canvasModelEdit";
import { isModelNode, type ModelLanguage, type ModelNode } from "../../../lib/canvasModelNodes";
import { IconCube, IconUndo } from "../../Icons";
import { useModelQueue } from "./ModelPreview";
import type { ModelWorkerQueue } from "./modelWorkerQueue";
import { useTraceImages } from "./modelImages";
import type { TraceImages } from "../../../lib/canvasModelTrace";

export type ModelDialog =
  | { type: "start"; position?: CanvasPoint; selected?: string }
  | { type: "next"; id: string }
  | { type: "edit"; id: string };

export interface ModelProps {
  workspace: string;
  board: CanvasBoard;
  frames: ReadonlyMap<string, LocalFrame>;
  config: AppConfig;
  language: ModelLanguage;
  dialog?: ModelDialog;
  open: (state?: ModelDialog) => void;
  onChange: (change: (board: CanvasBoard) => CanvasBoard) => void;
  insert: (group: CanvasBoard, position?: CanvasPoint) => void;
  focus: (ids: string[]) => void;
  place: PositionModel;
}

interface ModelServices extends ModelProps {
  images: TraceImages;
  models: ModelNode[];
  queue: ModelWorkerQueue;
  active?: string;
  activate: (id: string) => void;
  patch: (id: string, patch?: Partial<ModelNode>, preview?: boolean) => void;
  undo?: () => void;
  redo?: () => void;
}
const Context = createContext<ModelServices | null>(null);
export function useModel() { return useContext(Context)!; }

export function ModelProvider({ children, ...props }: ModelProps & { children: ReactNode }) {
  const queue = useModelQueue();
  const { board, onChange } = props;
  const images = useTraceImages(board, props.workspace, props.language === "zh");
  const [active, activate] = useState<string>();
  const [draft, setDraft] = useState<{ id: string; patch: Partial<ModelNode> }>();
  const liveBoard = useMemo(() => draft ? updateCanvasNode(board, draft.id, draft.patch) : board, [board, draft]);
  const models = useMemo(() => liveBoard.nodes.filter(isModelNode), [liveBoard.nodes]);
  const previews = models.filter(n => n.op === "preview");
  const current = previews.find(n => n.id === active) ?? previews[previews.length - 1];
  const [history] = useState(() => ({
    current: captureModelState(board), undo: [] as ModelState[], redo: [] as ModelState[],
  }));
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    const h = history;
    if (!h.current.nodes.length && !board.nodes.some(isModelNode)) return;
    const next = captureModelState(board);
    if (sameModelState(h.current, next)) return;
    h.undo.push(h.current);
    if (h.undo.length > 40) h.undo.shift();
    h.redo = [];
    h.current = next;
    refresh(n => n + 1);
  }, [board.nodes, board.edges, board.visualEdges]);
  function restore(direction: "undo" | "redo") {
    const h = history;
    const state = h[direction].pop();
    if (!state || !h.current) return;
    h[direction === "undo" ? "redo" : "undo"].push(h.current);
    setDraft(undefined);
    onChange(previous => {
      const next = restoreModelState(previous, state);
      h.current = captureModelState(next);
      return next;
    });
  }
  const service: ModelServices = {
    ...props, board: liveBoard, models, queue, images, active: current?.id, activate,
    patch: (id, patch, preview) => {
      setDraft(preview && patch ? { id, patch } : undefined);
      if (patch && !preview) onChange(previous => updateCanvasNode(previous, id, patch));
    },
    undo: history.undo.length ? () => restore("undo") : undefined,
    redo: history.redo.length ? () => restore("redo") : undefined,
  };
  return <Context.Provider value={service}>{children}</Context.Provider>;
}

export function ModelHistoryButtons() {
  const { undo, redo, language } = useModel();
  if (!undo && !redo) return null;
  const zh = language === "zh";
  const back = zh ? "撤销 3D 操作" : "Undo 3D edit";
  const forward = zh ? "重做 3D 操作" : "Redo 3D edit";
  return <div className="model-history">
    <button type="button" onClick={undo} title={back} aria-label={back} disabled={!undo}><IconUndo className="canvas-glyph" /></button>
    <button type="button" onClick={redo} title={forward} aria-label={forward} disabled={!redo}><IconUndo className="canvas-glyph" /></button>
  </div>;
}

export function ModelDock() {
  const { active, open, language } = useModel();
  return <>
    {active && <button type="button" className="canvas-button model-dock-edit" data-testid="model-dock-edit"
      onClick={() => open({ type: "edit", id: active })}>
      <IconCube className="canvas-glyph" />{language === "zh" ? "编辑模型" : "Edit model"}
    </button>}
    <ModelHistoryButtons />
  </>;
}
