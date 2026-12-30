import { useEffect, useMemo, useState } from "react";
import { compileModel } from "../../../lib/canvasModel";
import { applyAdjustment, type ModelAdjustment } from "../../../lib/canvasModelAdjust";
import { modelOps, type ModelNode } from "../../../lib/canvasModelNodes";
import { IconPlus } from "../../Icons";
import { ModelFields } from "./ModelCard";
import { ModelHistoryButtons, useModel } from "./ModelContext";
import { ModelIcon } from "./ModelIcon";
import { ModelPreview } from "./ModelPreview";
import { DescribeModel } from "./ModelPrompt";

function ModelStep({ node, index }: { node: ModelNode; index: number }) {
  const { language, patch } = useModel();
  const [title, setTitle] = useState<string>();
  const zh = language === "zh";
  return <section className="model-step">
    <header>
      <span>{String(index + 1).padStart(2, "0")}</span>
      <ModelIcon op={node.op} />
      <input value={title ?? node.title} maxLength={120} aria-label={zh ? "节点名称" : "Node name"}
        onChange={e => setTitle(e.target.value)} onKeyDown={event => {
          if (event.key === "Escape") { setTitle(undefined); event.preventDefault(); }
          if (event.key === "Enter") event.currentTarget.blur();
        }} onBlur={() => {
          if (title?.trim()) patch(node.id, { title: title.trim() });
          setTitle(undefined);
        }} />
      {node.title !== modelOps[node.op][language] && <small>{modelOps[node.op][language]}</small>}
    </header>
    <ModelFields node={node} />
  </section>;
}

export function ModelEditor({ node }: { node: ModelNode }) {
  const { language, board, frames, images, queue, open, onChange } = useModel();
  const zh = language === "zh";
  const [prompt, setPrompt] = useState(false);
  const [proposal, setProposal] = useState<ModelAdjustment>();
  const [original, setOriginal] = useState(false);
  const program = useMemo(() => compileModel(board, node.id, language, frames, images), [board, node.id, frames, images, language]);
  useEffect(() => { setProposal(undefined); setOriginal(false); }, [program.code, program.projection?.key, node.id]);
  const close = () => { setPrompt(false); setProposal(undefined); setOriginal(false); };
  const reviewed = proposal && !original ? proposal.program : program;
  const valid = proposal?.changes.every(change => board.nodes.includes(change.before));
  const shared = proposal && board.edges.some(edge => proposal.changes.some(c => c.before.id === edge.source)
    && !program.steps.some(step => step.id === edge.target));
  return <div className="model-editor" data-testid="model-editor">
    <ModelPreview program={reviewed} title={node.title} queue={queue} language={language} large reviewing={!!proposal} />
    {prompt ? <aside className="model-adjust model-start">
      <div className="model-section-title">{zh ? "用文字修改" : "Edit with text"}
        <button type="button" onClick={close}>{zh ? "返回参数" : "Back to settings"}</button></div>
      {proposal ? <>
        <div className="model-tabs">
          <button type="button" aria-pressed={original} onClick={() => setOriginal(true)}>{zh ? "原模型" : "Original"}</button>
          <button type="button" aria-pressed={!original} onClick={() => setOriginal(false)}>{zh ? "修改预览" : "Proposed"}</button>
        </div>
        <div className="model-step-list" data-testid="model-changes">
          {proposal.changes.map(({before,fields}) => <section className="model-step" key={before.id}>
            <header><ModelIcon op={before.op} />{before.title}</header>
            {fields.map(({name,from,to}) => <div key={name} className="model-diff">
              <span>{name}</span><del>{from}</del>→<strong>{to}</strong>
            </div>)}
          </section>)}
          {shared && <p>{zh ? "其他连接到这些节点的分支也会一起更新。" : "Branches using these nodes will also update."}</p>}
          {!valid && <p role="alert">{zh ? "节点已变化，请重新预览。" : "Model changed. Preview again."}</p>}
        </div>
        <div className="model-prompt-actions">
          <button type="button" onClick={() => { setProposal(undefined); setOriginal(false); }}>{zh ? "重新描述" : "Revise"}</button>
          <button type="button" className="model-primary" data-testid="model-apply" disabled={!valid} onClick={() => {
            onChange(current => applyAdjustment(current, proposal.changes));
            close();
          }}>{zh ? "应用修改" : "Apply edits"}</button>
        </div>
      </> : <DescribeModel source={{board, frames, program, images}} add={setProposal} />}
    </aside> : <aside>
      <div className="model-section-title">{zh ? "建模步骤" : "Model steps"}<ModelHistoryButtons /></div>
      <div className="model-step-list">
        {program.steps.map((step, index) => <ModelStep key={step.id} node={step} index={index} />)}
      </div>
      <div className="model-edit-actions">
        <button type="button" data-testid="model-edit-text" disabled={!program.code} onClick={() => setPrompt(true)}>
          {zh ? "用文字修改" : "Edit with text"}</button>
        <button type="button" className="model-continue" onClick={() => open({ type: "next", id: node.id })}>
          <IconPlus className="canvas-glyph" />{zh ? "添加下一步" : "Add next step"}
        </button>
      </div>
    </aside>}
  </div>;
}
