import { useEffect, useMemo, useRef, useState } from "react";
import { createCanvasBoard, type CanvasBoard } from "../../../lib/canvasBoard";
import { appendExperiment } from "../../../lib/canvasExperiments";
import { generateModel, type ModelRequestOptions } from "../../../lib/canvasModelGenerate";
import { proposeAdjustment, type ModelAdjustment, type AdjustmentSource } from "../../../lib/canvasModelAdjust";
import { listCanvasModelOptions } from "../../../lib/canvasRunner";
import { IconArrowRight, IconStop } from "../../Icons";
import { useModel } from "./ModelContext";
import { visionInput } from "./modelImages";
import { modelError } from "./ModelPreview";

type PromptProps =
  | { source?: undefined; add: (board: CanvasBoard) => void; image?: string }
  | { source: AdjustmentSource; add: (proposal: ModelAdjustment) => void; image?: undefined };

export function DescribeModel({ add, image, source }: PromptProps) {
  const { language, config, queue } = useModel();
  const zh = language === "zh";
  const options = useMemo(() => listCanvasModelOptions(config), [config]);
  const [model, setModel] = useState("active");
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const job = useRef<AbortController | null>(null);
  const sample = source ? (source.program.steps.some(n => n.op === "roof")
    ? zh ? "房宽改成 8 米，屋顶换成砖红色。" : "Make the house 8 m wide with a brick red roof."
    : zh ? "把第一个形体的尺寸放大 20%，其他参数保持不变。" : "Increase the first shape’s dimensions by 20%. Keep all other settings.")
    : image ? (zh ? "按图中主体的比例和颜色建模，保留主要结构，简化细节。" :
    "Model the main object with similar proportions and colors. Keep major features and simplify the details.")
    : zh ? "做一个蓝色金属法兰盘，直径 80 mm，厚 8 mm，中心孔直径 20 mm，外圈均匀分布 6 个直径 6 mm 的通孔，分布圆半径 28 mm。"
    : "A blue metal flange, 80 mm diameter, 8 mm thick. Add a 20 mm center bore and six evenly spaced 6 mm holes on a ring of radius 28 mm.";
  const textarea = useRef<HTMLTextAreaElement>(null);
  const activeModel = config.activeProfile === "local" ? config.local.model : config.cloud.model;
  const configured = model === "active" ? !!activeModel : model === "local" ? !!config.local.model
    : config.cloudServers?.some(server => 'cloud:' + server.id === model && server.model);
  useEffect(() => () => job.current?.abort(), []);
  function cancel() {
    job.current?.abort();
    job.current = null;
    setStatus("");
  }
  async function start() {
    if (job.current || (!image && !input.trim()) || !configured) return;
    const controller = job.current = new AbortController();
    const signal = controller.signal;
    setError("");
    setStatus(zh ? "正在生成节点…" : "Generating nodes…");
    try {
      const options: ModelRequestOptions = {
        prompt: input.trim() || sample, image: image ? await visionInput(image) : undefined,
        language, config, modelRef: model, signal,
        repairing: () => setStatus(zh ? "正在修正节点…" : "Correcting nodes…"),
        check: async code => {
          setStatus(zh ? "正在验证实体…" : "Validating solid…");
          await queue.run({ code, format: "glb" }, signal);
        },
      };
      if (source) {
        const proposal = await proposeAdjustment(options, source);
        if (!signal.aborted) add(proposal);
      } else {
        const group = await generateModel(options);
        if (!signal.aborted) add(appendExperiment(createCanvasBoard(), group, { x: 0, y: 0 }));
      }
    } catch (e) {
      if (!signal.aborted) setError(modelError(e, zh));
    } finally {
      if (!signal.aborted) { job.current = null; setStatus(""); }
    }
  }
  return <form className="model-prompt" onSubmit={e => { e.preventDefault(); void start(); }}>
    <div className="model-section-title">
      <label htmlFor="model-description">{source ? (zh ? "想改什么？" : "What should change?")
        : image ? (zh ? "补充尺寸或细节（可选）" : "Dimensions or details (optional)")
        : zh ? "描述你想做的模型" : "Describe your model"}</label>
      <button type="button" disabled={!!status} onClick={() => { setInput(sample); textarea.current?.focus(); }}>
        {zh ? "填入示例" : "Try an example"}</button>
    </div>
    <textarea ref={textarea} data-initial-focus id="model-description" data-testid="model-description"
      value={input} placeholder={image || source ? sample : zh ? "例如，做一块 80 × 40 × 6 mm 的铝板，中间开一个直径 12 mm 的通孔…" :
        "Try an 80 × 40 × 6 mm aluminum plate with a 12 mm hole through the center…"}
      maxLength={3000} rows={image ? 2 : 3} onChange={e => setInput(e.target.value)} readOnly={!!status}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void start();
        }
      }} />
    <div className="model-prompt-actions">
      <select aria-label={zh ? "建模使用的 AI 模型" : "AI model for modeling"} value={model} disabled={!!status}
        onChange={e => setModel(e.target.value)}>
        {options.map(option => <option key={option.ref} value={option.ref}>
          {zh ? option.label.replace(/^Active model$/, "当前模型").replace(/^Active · /, "当前 · ").replace(/^Local · /, "本地 · ") : option.label}
        </option>)}
      </select>
      {status ? <>
        <span role="status">{status}</span>
        <button type="button" onClick={cancel}><IconStop className="canvas-glyph" />{zh ? "停止" : "Stop"}</button>
      </> : <button type="submit" data-testid="model-generate" disabled={(!image && !input.trim()) || !configured} className="model-primary">
        {source ? (zh ? "预览修改" : "Preview edits") : zh ? "生成模型" : "Generate model"}<IconArrowRight className="canvas-glyph" />
      </button>}
    </div>
    <p>{source ? (configured ? zh ? "向所选模型发送描述和当前节点的参数关系。原图保留在本机。连线控制的数值请在上游调整。" :
      "Sends your description, steps and settings to the selected model. Images stay local. Edit wired values upstream."
      : zh ? "请先在设置中选择 AI 模型。" : "Choose an AI model in Settings.")
      : image ? (configured ? zh ? "点击「生成模型」会将缩小的参考图、描述和建模规则发给所选模型。请选择支持图片的模型。" :
      "Generate sends a resized image, your description and modeling rules to the selected model. Choose one with vision."
      : zh ? "请在设置中选择支持图片的模型。" : "Choose a vision model in Settings.")
      : configured ? zh ? "仅将描述与建模规则发送给所选模型。下方示例和基础形体可离线使用。" :
      "Only your description and modeling rules go to the selected model. Examples and shapes work offline."
      : zh ? "描述建模需先在设置中选择 AI 模型。可直接使用下方离线示例和基础形体。" :
        "Choose an AI model in Settings for text modeling, or start offline below."}</p>
    {error && <div role="alert" className="model-alert">{source ? (zh ? "尚未修改。" : "No changes applied. ") :
      zh ? "未添加模型。" : "No model added. "}{error}</div>}
  </form>;
}
