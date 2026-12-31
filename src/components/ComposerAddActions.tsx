import { IconAt, IconBook, IconCheck, IconFile, IconImageIcon, IconParameter, IconTool } from "./Icons";

export type ComposerAddAction = "attach" | "skill" | "file" | "knowledge" | "mode";
export type ComposerTaskMode = "chat" | "plan" | "execute";

export function ComposerModeActions({ zh, selected, onChoose }: {
  zh: boolean;
  selected?: ComposerTaskMode;
  onChoose: (mode?: ComposerTaskMode) => void;
}) {
  const labels = zh ? { chat: "对话", plan: "计划", execute: "执行" } : { chat: "Chat", plan: "Plan", execute: "Execute" };
  return <>{([undefined, "chat", "plan", "execute"] as const).map(mode =>
    <button type="button" key={mode || "auto"} aria-pressed={selected === mode} onClick={() => onChoose(mode)}>
      {mode ? labels[mode] : (zh ? "自动" : "Auto")}
      {selected === mode && <IconCheck className="icon ml-auto h-4 w-4" />}
    </button>)}</>;
}

/** Both composers expose the same actions. A paired browser can only upload images. */
export function ComposerAddActions({ zh, project, imagesOnly, onChoose }: {
  zh: boolean;
  project: boolean;
  imagesOnly?: boolean;
  onChoose: (action: ComposerAddAction) => void;
}) {
  const Attach = imagesOnly ? IconImageIcon : IconFile;
  const attachment = imagesOnly ? (zh ? "添加图片" : "Attach images") : (zh ? "添加附件" : "Attach files");
  const icon = "icon h-4 w-4 shrink-0";
  return <>
    <button type="button" onClick={() => onChoose("attach")}><Attach className={icon} />{attachment}</button>
    <button type="button" onClick={() => onChoose("skill")}><IconTool className={icon} />{zh ? "选择技能" : "Choose a Skill"}
      <kbd aria-hidden="true">$</kbd></button>
    {project && <>
      <button type="button" onClick={() => onChoose("file")}><IconAt className={icon} />{zh ? "引用项目文件" : "Reference file"}
        <kbd aria-hidden="true">@</kbd></button>
      <button type="button" onClick={() => onChoose("knowledge")}><IconBook className={icon} />{zh ? "引用知识库" : "Reference knowledge base"}
        <kbd aria-hidden="true">#</kbd></button>
      <button type="button" onClick={() => onChoose("mode")}><IconParameter className={icon} />{zh ? "任务模式" : "Mode"}</button>
    </>}
  </>;
}
