import { useLayoutEffect, useMemo, useRef } from "react";
import { evaluateCanvas, type LocalFrame, type LocalGraph, type LocalNode } from "../../lib/canvasCompute";
import { updateCanvasNode } from "../../lib/canvasBoard";
import { readImpact } from "../../lib/canvasExperiments";
import { IconCalculate } from "../Icons";
import { ComputeBody, ComputeTitle } from "./ComputeNodeCard";

interface Props {
  graph: LocalGraph;
  language: "zh" | "en";
  workspace?: string;
  startScan?: boolean;
  onChange: (update: (previous: LocalGraph) => LocalGraph) => void;
  onPreview: (path: string, line?: number) => void;
  onBusy: (busy: boolean) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[]; append?: boolean }) => void;
}

export default function CanvasExperimentView({ graph, language, workspace, startScan, onChange, onPreview, onBusy, onHandOffToChat }: Props) {
  const zh = language === "zh";
  const previous = useRef<Map<string, LocalFrame>>(undefined);
  const frames = useMemo(() => evaluateCanvas(graph, previous.current), [graph]);
  useLayoutEffect(() => { previous.current = frames; }, [frames]);
  const onUpdate = (id: string, patch: Partial<LocalNode>) =>
    onChange(current => updateCanvasNode(current, id, patch) as LocalGraph);
  const structure = graph.nodes.find(n => n.kind === "structure");
  if (structure) return <ComputeBody frame={frames.get(structure.id)!}
    {...{ language, workspace, startScan, onPreview, onUpdate, onBusy }}
    onHandOffToChat={onHandOffToChat && (payload => onHandOffToChat({ ...payload, append: true }))} />;
  const impact = graph.nodes.find(n => n.kind === "impact");
  const render = (node: LocalNode) => {
    const frame = frames.get(node.id)!;
    return <article key={node.id} className="compute-preview-node" data-testid="compute-preview-node" data-kind={node.kind}>
      <div className="compute-heading"><ComputeTitle frame={frame} language={language} /></div>
      <ComputeBody {...{ frame, language, workspace, startScan, onPreview, onUpdate, onBusy }} />
    </article>;
  };
  const controls = graph.nodes.filter(n => n.kind === "constant" || n.kind === "parameter");
  const derived = [...frames.values()].map(f => f.node).filter(n => n.kind !== "parameter" && n.kind !== "constant" && n.kind !== "impact");
  function addReview() {
    if (!impact) return;
    const template = readImpact({ path: impact.path, review: { minutesPerFile: 8, budgetMinutes: 120 } }, language);
    if (template) onChange(current => ({ ...template, nodes: [current.nodes[0], ...template.nodes.slice(1)] }));
  }
  return <div className="compute-preview" data-testid="compute-preview" data-has-impact={!!impact} data-single={graph.nodes.length === 1}>
    <div className="compute-stack">
      {impact ? render(impact) : controls.map(render)}
      {impact && graph.nodes.length === 1 && workspace && <button type="button" className="compute-add-review" onClick={addReview}>
        <IconCalculate className="size-4" />{zh ? "用关联数量估算评审耗时" : "Estimate review time from this count"}
      </button>}
    </div>
    {graph.nodes.length > 1 && <div className="compute-stack">
      {impact && controls.map(render)}
      {derived.map(render)}
    </div>}
  </div>;
}
