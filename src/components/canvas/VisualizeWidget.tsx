import { lazy, Suspense, useState } from "react";
import type { VisualState, VisualWidget } from "../../lib/visualize";
import { canvasAnswerMarkdown, type CanvasAnswer } from "../../lib/canvasAnswer";
import { updateCanvasNode } from "../../lib/canvasBoard";
import { evaluateCanvas, formatResult, type LocalGraph } from "../../lib/canvasCompute";
import { IconCanvas, IconConversation, IconRefresh } from "../Icons";
import VisualizeChart from "./VisualizeChart";
import "./VisualizeWidget.css";

const VisualizeHtml = lazy(() => import("./VisualizeHtml"));
type Language = "zh" | "en";
export function VisualizeWidget({ widget, language, onChange }: {
  widget: VisualWidget; language: Language; onChange: (state: VisualState, interacted?: boolean) => void;
}) {
  const state = widget.state ?? {};
  return widget.view === "chart" ? <VisualizeChart spec={widget.spec} {...{ language, state, onChange }} />
    : <Suspense fallback={<small>{language === "zh" ? "正在加载…" : "Loading…"}</small>}>
      <VisualizeHtml title={widget.title} html={widget.html} {...{ language, state, onChange }} />
    </Suspense>;
}

export function canShowInline(answer: CanvasAnswer) {
  return answer.view === "visual" || answer.view === "chart" || answer.view === "compute";
}

function InlineCalculation({ graph, language, update }: {
  graph: LocalGraph; language: Language; update: (graph: LocalGraph) => void;
}) {
  const frames = evaluateCanvas(graph);
  return <div className="vz-calc">
    {graph.nodes.map(node => {
      const frame = frames.get(node.id)!;
      return <label key={node.id}>
        <span>{node.title}</span>
        <output data-error={!!frame.error} data-bool={typeof frame.value === "boolean" ? frame.value : undefined}>
          {formatResult(frame, language)}
        </output>
        {node.kind === "parameter" && <input type="range" aria-label={node.title} min={node.min} max={node.max}
          step={node.step} value={node.value}
          onChange={e => update(updateCanvasNode(graph, node.id, { value: e.currentTarget.valueAsNumber }) as LocalGraph)} />}
      </label>;
    })}
  </div>;
}

export function InlineVisual({ initial, language, onOpen, onQuote }: {
  initial: CanvasAnswer; language: Language; onOpen?: (answer: CanvasAnswer) => void; onQuote: (snapshot: string) => void;
}) {
  const [answer, setAnswer] = useState(initial);
  const [revision, setRevision] = useState(0);
  const zh = language === "zh";
  const reset = zh ? "重置预览" : "Reset preview";
  return <section className="vz-inline" data-testid="visualize-inline" aria-label={answer.title}>
    <div className="vz-head">
      <IconCanvas className="size-4" aria-hidden="true" />
      <strong>{answer.title}</strong>
      <button type="button" aria-label={reset} title={reset} onClick={() => {
        setRevision(r => r + 1); setAnswer(initial);
      }}><IconRefresh className="size-3.5" /></button>
    </div>
    {answer.summary && <p>{answer.summary}</p>}
    {answer.view === "compute" ? <InlineCalculation graph={answer.graph} language={language}
      update={graph => setAnswer({ ...answer, graph })} />
      : (answer.view === "visual" || answer.view === "chart") && <VisualizeWidget key={revision} widget={answer}
        language={language} onChange={state => setAnswer({ ...answer, state })} />}
    <div className="vz-actions">
      <small>Visualize · {zh ? "本地交互" : "Local preview"}</small>
      <button type="button" data-testid="visualize-quote" onClick={() => onQuote(canvasAnswerMarkdown(answer, undefined, language))}>
        <IconConversation className="size-3.5" />{zh ? "引用当前结果" : "Quote result"}
      </button>
      {onOpen && <button type="button" data-testid="open-canvas-answer" className="theme-plan-primary" onClick={() => onOpen(answer)}>
        {zh ? "在画布中打开" : "Open in Canvas"}
      </button>}
    </div>
  </section>;
}
