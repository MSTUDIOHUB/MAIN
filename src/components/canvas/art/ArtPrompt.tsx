import { useLayoutEffect, useRef, useState } from "react";
import type { AppConfig } from "../../../lib/appTypes";
import { imageDirections, optimizeArtPrompt, type ArtBrief, type PromptInput } from "../../../lib/canvasArtPrompt";
import { IconChevronDown, IconRefresh } from "../../Icons";
import { IconWand } from "./ArtIcons";
import "./ArtPrompt.css";

type Props = {
  zh: boolean;
  config: AppConfig;
  input: PromptInput;
  onBrief: (brief: ArtBrief) => void;
  previousPrompt?: string;
  onPrompt: (value: string, previousPrompt?: string) => void;
};

export function ArtPrompt({ zh, config, input, onBrief, onPrompt, previousPrompt }: Props) {
  const { brief, prompt, mode } = input;
  const [state, setState] = useState<{ loading?: boolean; draft?: string; error?: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const current = useRef<AbortController | null>(null);
  const local = config.activeProfile === "local";
  const engine = local ? config.local : config.cloud;
  const name = engine.model || (zh ? "未选择执行模型" : "No execution model");
  const directions = imageDirections(input);
  const title = zh ? "优化提示词" : "Optimize prompt";
  const original = zh ? "原始描述" : "Original";
  const action = zh ? "采用优化稿" : "Use suggestion";
  const label = (zh ? local ? "本地" : "云端" : local ? "Local" : "Cloud") + " · " + name;
  const change = (patch: Partial<ArtBrief>) => onBrief({ ...brief, ...patch });
  function close() {
    current.current?.abort();
    current.current = null;
    setState(undefined);
    dialog.current?.close();
  }
  // A suggestion belongs only to the description and active provider it came from.
  useLayoutEffect(() => {
    close();
    return () => { current.current?.abort(); current.current = null; };
  }, [config.activeProfile, engine.endpoint, engine.provider, engine.model, JSON.stringify(input)]);
  async function start() {
    if (current.current) return;
    const request = new AbortController();
    current.current = request;
    setState({ loading: true });
    if (!dialog.current?.open) dialog.current?.showModal();
    try {
      const draft = await optimizeArtPrompt(input, config, request.signal, zh);
      if (current.current === request) setState({ draft });
    } catch (error) {
      if (current.current === request) setState({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (current.current === request) current.current = null;
    }
  }
  return <>
    <section className="art-purpose">
      <label className="art-key-select">
        {zh ? "创作用途" : "Purpose"}
        <select value={brief.kind} onChange={e => change({ kind: e.target.value as ArtBrief["kind"] })}>
          <option value="free">{zh ? "自由创作" : "Free drawing"}</option>
          <option value="sprite">{zh ? "透明素材" : "Transparent asset"}</option>
          <option value="boss">{zh ? "Boss 分件" : "Boss parts"}</option>
        </select>
      </label>
      {brief.kind === "boss" && <>
        <div className="art-phases" role="group" aria-label={zh ? "绘制内容" : "Part output"}>
          {(["whole", "piece", "broken"] as const).map((phase,i) =>
            <button key={phase} aria-pressed={brief.phase === phase} onClick={() => change({phase})}>
              {(zh ? ["完整立绘","独立部件","破损状态"] : ["Whole","Single part","Damaged"])[i]}</button>)}
        </div>
        <label>{zh ? "分件说明" : "Anatomy and joints"}
          <textarea value={brief.parts} maxLength={1024} onChange={e => change({parts:e.target.value})}
            placeholder={zh ? "写下各部件、数量、朝向、连接点和前后遮挡…" : "Parts, counts, facing, joints and overlaps…"}/>
        </label>
        {brief.phase !== "whole" && <label>
          {brief.phase === "piece" ? zh ? "单独绘制" : "Part to isolate" : zh ? "破损区域" : "Damaged area"}
          <textarea value={brief.focus} maxLength={600} onChange={e => change({focus:e.target.value})}
            placeholder={brief.phase === "piece"
              ? zh ? "目标部件、关节和需补全的遮挡面…" : "Part, joint and hidden surfaces…"
              : zh ? "什么脱落、断口在哪、露出了什么…" : "What breaks, what remains and what is exposed…"}/>
        </label>}
        <small>{brief.phase === "whole" ? zh ? "生成后可到「图片处理」按原位手动分件。" : "Use Manual parts in Edit to extract aligned layers."
          : brief.phase === "piece" ? zh ? "单件会重新绘制。精确对位请用手动分件。" : "Redrawn part. Use Manual parts for exact alignment."
          : zh ? "在图生图中使用完整原画。重绘可能改变其他区域，请对比后再截取。" : "Use an intact reference in Image mode. Check changes outside the damaged area."}</small>
      </>}
      {brief.kind === "sprite" && <small>{zh ? "先绘制纯色底，再抠成透明 PNG。建议选与主体反差大的底色。" : "Key a flat backdrop into a transparent PNG. Pick a color distinct from the subject."}</small>}
    </section>
    <div className="art-prompt">
      <div className="art-prompt-line">
        <label htmlFor="art-prompt-input">{zh ? "画面描述" : "Prompt"}</label>
        <button type="button" title={title + " · " + label} disabled={!engine.model || !prompt.trim()}
          data-testid="art-optimize" onClick={() => void start()}><IconWand className="canvas-glyph"/>{title}</button>
      </div>
      <textarea id="art-prompt-input" data-testid="art-prompt" value={prompt} maxLength={4096}
        placeholder={mode === "reference" ? zh ? "描述变化后的画面，写明想保留的主体、光线与风格…" : "Describe the new scene and what to retain…"
          : zh ? "描述主体、构图、色彩与风格…" : "Subject, composition, lighting and style…"}
        onChange={e => onPrompt(e.target.value)}/>
      <div className="art-prompt-meta">
        <small title={label}>{zh ? "优化用 " : "Optimize with "}{label}</small>
        {previousPrompt && <button onClick={() => onPrompt(previousPrompt)}>
          {zh ? "还原原文" : "Undo rewrite"}</button>}
      </div>
      {!local && <small>{zh ? "点击优化将把文字发送到当前云端模型。直接生图仅在本机运行。" : "Optimization sends text to the active cloud model. Rendering stays local."}</small>}
      {directions.length > 0 && <details className="art-contract">
        <summary>{zh ? "附加给图片模型的要求" : "Rendering instructions"}<IconChevronDown className="canvas-glyph"/></summary>
        <small>{directions.join("\n")}</small>
      </details>}
    </div>
    <dialog ref={dialog} className="art-rewrite" data-testid="art-review" aria-label={title}
      onCancel={e => {e.stopPropagation(); e.preventDefault(); close();}}
      onPaste={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}
      onDrop={e => {e.stopPropagation(); e.preventDefault();}}>
      <header><strong>{title}</strong><small>{label}</small></header>
      <div className="art-rewrite-grid">
        <section><b>{original}</b><p>{prompt}</p></section>
        <section><b>{zh ? "优化稿 · 可编辑" : "Suggestion · editable"}</b>
          {state?.loading ? <div role="status"><IconRefresh className="art-spin"/>{zh ? "正在整理描述…" : "Refining…"}</div>
            : state?.error ? <p role="alert">{state.error}</p>
            : <textarea aria-label={zh ? "优化稿" : "Suggestion"} maxLength={4096} value={state?.draft ?? ""}
              onChange={e => setState({draft:e.target.value})}/>}
        </section>
      </div>
      <footer>
        <small>{zh ? "仅修改描述。采用后可还原，种子和画幅保持不变。" : "Only the description changes. The seed and canvas size stay the same."}</small>
        <button onClick={close}>{state?.loading ? zh ? "停止优化" : "Stop" : zh ? "保留原文" : "Keep original"}</button>
        {state?.error ? <button className="art-action" onClick={() => void start()}>{zh ? "重试" : "Retry"}</button>
          : <button className="art-action" disabled={!state?.draft?.trim()} onClick={() => {
            const applied = state?.draft?.trim();
            if (!applied) return;
            onPrompt(applied, applied === prompt ? previousPrompt : prompt);
            close();
          }}>{action}</button>}
      </footer>
    </dialog>
  </>;
}
