import type { CanvasAnswer } from "../../lib/canvasAnswer";
import { IconArrowRight, IconPlus } from "../Icons";

const labels = {
  attachment: ["产物预览", "Output preview"],
  validation_visual: ["截图批注", "Screenshot review"],
  chart: ["交互预览", "Interactive preview"],
  visual: ["交互预览", "Interactive preview"],
  compute: ["交互试算", "Calculation"],
  model3d: ["3D 模型", "3D model"],
  table: ["数据预览", "Data preview"],
  compare: ["方案对比", "Comparison"],
  diagram: ["关系图", "Diagram"],
  mermaid: ["图表预览", "Diagram preview"],
  structure: ["结构分析", "Structure analysis"],
  impact: ["依赖分析", "Dependency analysis"],
} satisfies Record<CanvasAnswer["view"], [string, string]>;

interface Props {
  language: "zh" | "en";
  view: CanvasAnswer["view"];
  active: "preview" | "draft";
  onReturn: () => void;
  onSwitch: () => void;
  create?: boolean;
  disabled?: boolean;
  title?: string;
}

export default function CanvasAnswerNavigation({ language, view, active, onReturn, onSwitch, create, disabled, title }: Props) {
  const zh = language === "zh";
  const back = zh ? "返回会话" : "Back to chat";
  const preview = labels[view][zh ? 0 : 1];
  const draft = zh ? "画布草稿" : "Canvas draft";
  return <nav className="canvas-answer-nav" aria-label={zh ? "回答视图" : "Answer views"}>
    <button type="button" className="canvas-answer-return" data-testid="return-to-conversation"
      title={back} aria-label={back} onClick={onReturn}>
      <IconArrowRight className="size-4 rotate-180" aria-hidden="true" /><span>{back}</span>
    </button>
    <div className="canvas-answer-tabs">
      {active === "preview" ? <>
        <span aria-current="page">{preview}</span>
        <button type="button" title={title} data-testid="open-full-canvas" disabled={disabled} onClick={onSwitch}>
          {create && <IconPlus className="size-3.5" aria-hidden="true" />}
          {create ? (zh ? "创建画布草稿" : "Create canvas draft") : draft}
        </button>
      </> : <>
        <button type="button" title={title} data-testid="canvas-reopen-preview" onClick={onSwitch}>{preview}</button>
        <span aria-current="page">{draft}</span>
      </>}
    </div>
  </nav>;
}
