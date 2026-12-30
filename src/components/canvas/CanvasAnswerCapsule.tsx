import { useState } from "react";
import type { CanvasAnswer, CanvasAnswerTarget } from "../../lib/canvasAnswer";
import type { CanvasReplySource } from "../../lib/canvasBoard";
import { IconArrowRight, IconCanvas, IconChevronRight, IconClose } from "../Icons";
import "./CanvasAnswerCapsule.css";

function describe(answer: CanvasAnswer, zh: boolean) {
  if (answer.summary && answer.view !== "impact" && answer.view !== "structure") return answer.summary;
  switch (answer.view) {
    case "attachment":
      return answer.artifact.name;
    case "model3d":
      return zh ? "旋转预览，创建画布草稿后可调整参数与连线。" : "Orbit the preview. Create a draft to edit parameters and connections.";
    case "chart":
      return zh ? "切换图表，选取数据点并引用到会话。" : "Switch chart types or quote a selected data point.";
    case "visual":
      return zh ? "在本地调整控件，将结果带回会话。" : "Adjust controls locally and bring the results back to chat.";
    case "compute":
      return zh ? "调整参数，立即查看计算结果。" : "Adjust parameters and see the result locally.";
    case "structure": {
      const entry = answer.graph.nodes.find(n => n.kind === "structure");
      const scope = entry?.symbol || entry?.path || (zh ? "当前项目" : "Current project");
      if (entry?.review) return scope + (zh ? " · 查看直接调用和关联测试，确认后才运行" : " · Inspect direct calls and related tests. Run only after confirmation.");
      return scope + (zh ? " · 打开后在本地扫描 C# 类型，查看模块和调用关系" : " · Open to scan C# types, modules and calls locally");
    }
    case "impact": {
      const entry = answer.graph.nodes.find(n => n.kind === "impact");
      return (entry?.path || answer.title) + (zh ? " · 打开后在本地扫描引用" : " · Open to scan references locally");
    }
    case "compare":
      return zh ? `保留了 ${answer.options.length} 个候选方案，可并排比较并引用到会话。`
        : `Compare ${answer.options.length} alternatives and bring your choice into the conversation.`;
    case "diagram":
      return zh ? `${answer.nodes.length} 个节点 · ${answer.edges.length} 条关系`
        : `${answer.nodes.length} nodes · ${answer.edges.length} connections`;
    case "table":
      return zh ? `${answer.rows.length} 行 · ${answer.columns.length} 列，可选取数据继续讨论。`
        : `${answer.rows.length} rows · ${answer.columns.length} columns. Select a row to discuss it.`;
    case "mermaid":
      return zh ? "放大查看图中的细节，或在画布草稿中编辑源码。" : "Zoom in for details or edit the source in a canvas draft.";
    case "validation_visual":
      return zh ? `共 ${answer.frames.length} 张验证截图，可在画布中检视回执与对比细节。`
        : `${answer.frames.length} validation screenshot(s). Inspect receipts or compare in Canvas.`;
  }
}

interface Props {
  language: "zh" | "en";
  blocks: CanvasAnswer[];
  source: CanvasReplySource;
  onOpen: (target: CanvasAnswerTarget) => void;
  onDismiss?: () => void;
  currentId?: string;
  activeId?: string;
  onPage?: (blockId: string) => void;
}

export default function CanvasAnswerCapsule({ language, blocks, source, onOpen, onDismiss, currentId, onPage, activeId }: Props) {
  const zh = language === "zh";
  const [localId, setLocalId] = useState<string>();
  const index = Math.max(0, blocks.findIndex(item => item.id === (onPage ? currentId : localId)));
  const changePage = (next: number) => (onPage ?? setLocalId)(blocks[next].id);
  const answer = blocks[index];
  if (!answer) return null;
  const active = answer.id === activeId;
  const label = answer.view === "compare"
    ? (zh ? "在画布中比较" : "Compare in Canvas")
    : answer.view === "structure" && answer.graph.nodes.some(n => n.kind === "structure" && n.review)
      ? (zh ? "在画布中检查变更" : "Review changes in Canvas")
    : answer.view === "structure" ? (zh ? "在画布中查看结构" : "Explore in Canvas")
    : answer.view === "impact" ? (zh ? "在画布中分析" : "Analyze in Canvas")
    : answer.view === "compute" ? (zh ? "在画布中试算" : "Calculate in Canvas")
    : answer.view === "model3d" ? (zh ? "预览 3D 模型" : "Preview 3D model")
    : (zh ? "在画布中查看" : "View in Canvas");
  return <section className="canvas-result" data-testid="canvas-answer-capsule" data-block-id={answer.id}
    data-message-id={source.messageId} data-current={active || undefined} aria-label={answer.title}>
    <div className="canvas-result-head">
      <IconCanvas className="size-4" aria-hidden="true" />
      <span className="canvas-result-title" title={answer.title}>{zh ? "画布" : "Canvas"} · {answer.title}</span>
      {blocks.length > 1 && <div className="canvas-result-pages">
        <button type="button" aria-label={zh ? "上一个可视化回答" : "Previous visual"}
          onClick={() => changePage((index + blocks.length - 1) % blocks.length)}>
          <IconChevronRight className="size-3.5 rotate-180" />
        </button>
        <span>{index + 1} / {blocks.length}</span>
        <button type="button" aria-label={zh ? "下一个可视化回答" : "Next visual"}
          onClick={() => changePage((index + 1) % blocks.length)}>
          <IconChevronRight className="size-3.5" />
        </button>
      </div>}
      {onDismiss && <button type="button" aria-label={zh ? "收回到原回复" : "Move to reply"} title={zh ? "收回到原回复" : "Move to reply"} onClick={onDismiss}>
        <IconClose className="size-3.5" />
      </button>}
    </div>
    {!active && <p aria-live="polite">{describe(answer, zh)}</p>}
    <button type="button" className={active ? "canvas-result-open" : "canvas-result-open theme-plan-primary"} data-testid="open-canvas-answer"
      onClick={() => onOpen({ source, answer })}>
      {active ? (zh ? "正在查看" : "Viewing") : label}<IconArrowRight className="capsule-decorative size-4" aria-hidden="true" />
    </button>
  </section>;
}
