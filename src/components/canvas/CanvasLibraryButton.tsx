import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  IconCanvas, IconCheck, IconChevronDown, IconClose, IconEdit, IconFileText, IconFolderOpen, IconPlus, IconSave, IconTrash,
} from "../Icons";
import type { CanvasLibrary, CanvasLibraryAction } from "./useCanvasBoard";
import "./CanvasLibraryButton.css";

interface Props {
  library: CanvasLibrary;
  language: "zh" | "en";
  workspaceName: string;
  global: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: () => void;
}

export default function CanvasLibraryButton(props: Props) {
  const title = props.language === "zh" ? "画布与草稿" : "Canvases and drafts";
  return <>
    <button type="button" className="canvas-rail-button canvas-library-trigger" data-testid="canvas-library"
      title={title} aria-label={title} aria-haspopup="dialog" aria-expanded={props.open}
      onClick={() => props.onOpenChange(true)}>
      <IconCanvas className="canvas-rail-icon" aria-hidden="true" />
    </button>
    {props.open && <CanvasLibraryDialog {...props} title={title} />}
  </>;
}

function CanvasLibraryDialog({ library, language, workspaceName, global, title, onOpenChange, onSelect }: Props & { title: string }) {
  const zh = language === "zh";
  const { current, documents } = library;
  const projects = documents.filter(meta => !meta.origin);
  const drafts = documents.filter(meta => meta.origin);
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [action, setAction] = useState<CanvasLibraryAction>("open");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const currentName = current?.name || workspaceName;
  const names = {
    open: title,
    create: zh ? "新建画布" : "New canvas",
    copy: !current?.origin ? (zh ? "另存为副本" : "Save a copy")
      : global ? (zh ? "另存为画布" : "Save as canvas") : (zh ? "另存为项目画布" : "Save as project canvas"),
    merge: zh ? "添加到已有画布" : "Add to existing canvas",
    rename: zh ? "重命名" : "Rename",
    delete: zh ? "删除" : "Delete",
  };
  const mode = action === "open" ? "list" : action === "merge" ? "target" : action === "delete" ? "delete" : "name";
  const close = () => onOpenChange(false);
  const start = (next: CanvasLibraryAction) => {
    setError("");
    setValue(next === "rename" ? currentName : next === "copy"
      ? (current?.origin ? currentName : `${currentName} ${zh ? "副本" : "copy"}`).slice(0, 120) : "");
    setAction(next);
  };

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  useLayoutEffect(() => {
    if (input.current) { input.current.focus(); input.current.select(); }
    else if (dialog.current) {
      const panel = dialog.current;
      (panel.querySelector<HTMLElement>('[aria-current="true"]') ??
        panel.querySelector<HTMLElement>("select, [data-library-focus]"))?.focus();
    }
  }, [action]);

  const perform = async (arg: string) => {
    if (busy) return;
    const namingDraft = action === "rename" && current?.origin;
    if (mode === "name" &&
        (namingDraft ? drafts : projects).some(item => !(action === "rename" && item.id === current?.id) &&
          (item.name || workspaceName).toLowerCase() === arg.trim().toLowerCase())) {
      setError(namingDraft
        ? (zh ? "已有同名草稿，请换一个名称。" : "A draft already uses this name.")
        : (zh ? "已有同名画布，请换一个名称。" : "A canvas already uses this name."));
      return;
    }
    setError("");
    setBusy(true);
    try {
      await library.perform(action, arg);
      if (!dialog.current?.isConnected) return;
      if (action !== "rename") onSelect();
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const group = (draft: boolean) => {
    const list = draft ? drafts : projects;
    const Glyph = draft ? IconFileText : IconCanvas;
    return <section className="canvas-library-group" data-testid={draft ? "canvas-library-drafts" : "canvas-library-boards"}>
      <h3>{draft ? (zh ? "回答草稿" : "Answer drafts") : global ? (zh ? "全局画布" : "Global canvases") : (zh ? "项目画布" : "Project canvases")}
        <span>{list.length}</span></h3>
      {!list.length && <p>{draft
        ? (zh ? "在回答预览中点击「创建画布草稿」，即可在这里继续编辑。" : "Select Create canvas draft in a preview to start a draft.")
        : (zh ? "新建画布，或将回答草稿另存到这里。" : "Create a canvas or save a draft here.")}</p>}
      {list.map(item => <button key={item.id} type="button" className="canvas-library-row"
        title={item.name || workspaceName} data-document-id={item.id}
        aria-current={item.id === current?.id ? "true" : undefined}
        onClick={() => void perform(item.id)}>
        <Glyph className="canvas-glyph" aria-hidden="true" /><span>{item.name || workspaceName}</span>
        {item.error && <small className="canvas-library-error">{zh ? "需重试" : "Retry needed"}</small>}
        {item.id === current?.id && <IconCheck className="canvas-glyph" aria-hidden="true" />}
      </button>)}
    </section>;
  };

  return <dialog ref={dialog} className="canvas-library-dialog" data-testid="canvas-library-dialog"
    aria-labelledby={heading} onCancel={event => {
      event.preventDefault();
      if (!busy) action === "open" ? close() : start("open");
    }}
    onPointerDown={event => { if (event.target === event.currentTarget && !busy) close(); }}
    onKeyDown={event => event.stopPropagation()}>
    <form onSubmit={event => { event.preventDefault(); if (mode !== "list") void perform(value); }}>
      <header>
        <div><h2 id={heading}>{names[action]}</h2><p title={workspaceName}>{workspaceName}</p></div>
        <button type="button" aria-label={zh ? "关闭" : "Close"} onClick={close} disabled={busy}><IconClose className="canvas-glyph" aria-hidden="true" /></button>
      </header>
      <fieldset disabled={busy || !library.ready}>
        {mode === "list" ? <>
          <button type="button" className="canvas-library-row create" data-testid="canvas-library-create" data-library-focus
            onClick={() => start("create")}><IconPlus className="canvas-glyph" aria-hidden="true" />{names.create}</button>
          <div className="canvas-library-list">{group(false)}{group(true)}</div>
          {current && library.editable && <section className="canvas-library-actions">
            <h3 title={currentName}>{zh ? "当前" : "Current"} · {currentName}</h3>
            <button type="button" className="wide" data-testid="canvas-library-copy" onClick={() => start("copy")}>
              <IconSave className="canvas-glyph" aria-hidden="true" />{names.copy}
            </button>
            {current.origin && <button type="button" className="wide" data-testid="canvas-library-merge" disabled={!projects.length || !library.hasNodes}
              onClick={() => start("merge")}><IconFolderOpen className="canvas-glyph" aria-hidden="true" />{names.merge}</button>}
            <button type="button" data-testid="canvas-library-rename" onClick={() => start("rename")}><IconEdit className="canvas-glyph" aria-hidden="true" />{names.rename}</button>
            {library.persisted && <button type="button" data-testid="canvas-library-delete" onClick={() => start("delete")}>
              <IconTrash className="canvas-glyph" aria-hidden="true" />{names.delete}
            </button>}
          </section>}
        </> : <div className="canvas-library-form">
          {mode === "name" && <label>
            {zh ? "名称" : "Name"}
            <input ref={input} data-testid="canvas-library-name" maxLength={120} required
              value={value} onChange={event => setValue(event.currentTarget.value)} />
          </label>}
          {action === "copy" && <p>{zh ? "保存一份独立副本，原内容仍会保留。" : "Save an independent copy and keep the original."}</p>}
          {mode === "target" && <>
            <p>{zh ? `将「${currentName}」的节点和连线复制到所选画布，保留原草稿。`
              : `Copy the nodes and connections from “${currentName}” into the selected canvas. The draft stays separate.`}</p>
            <label>{zh ? "目标画布" : "Destination canvas"}
              <span className="canvas-library-picker">
                <select value={value} required data-testid="canvas-library-destination" onChange={event => setValue(event.currentTarget.value)}>
                  <option value="" disabled>{zh ? "请选择画布" : "Select a canvas"}</option>
                  {projects.map(item => <option key={item.id} value={item.id} disabled={!!item.error}>{item.name || workspaceName}</option>)}
                </select>
                <IconChevronDown className="canvas-glyph" aria-hidden="true" />
              </span>
            </label>
          </>}
          {mode === "delete" && <p>{zh
            ? `确定永久删除「${currentName}」吗？原会话、其他画布和项目文件将保留。`
            : `Permanently delete “${currentName}”? The original conversation, other canvases and project files will remain.`}</p>}
          <footer>
            <button type="button" data-library-focus onClick={() => start("open")}>{zh ? "取消" : "Cancel"}</button>
            <button type="submit" className={mode === "delete" ? "danger" : "primary"} data-testid="canvas-library-confirm"
              disabled={mode !== "delete" && !value.trim()}>
              {mode === "delete" ? names.delete : mode === "target" ? (zh ? "确认添加" : "Add to canvas") : (zh ? "保存" : "Save")}
            </button>
          </footer>
        </div>}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </form>
  </dialog>;
}
