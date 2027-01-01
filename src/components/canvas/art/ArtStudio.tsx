import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createAssetNode, removeCanvasNodes, updateCanvasNode, type CanvasAssetNode, type CanvasBoard } from "../../../lib/canvasBoard";
import {
  fileStem, isArtInput, uniqueImageTitle, type ArtInput, type ArtMode, type RenderInfo,
} from "../../../lib/canvasArtwork";
import { DEFAULT_PIXEL_OPTIONS, type PixelOptions } from "../../../lib/canvasPixelArt";
import type { AppConfig } from "../../../lib/appTypes";
import { artBriefError, defaultArtBrief, imagePrompt, type ArtBrief, type PromptInput } from "../../../lib/canvasArtPrompt";
import { ArtPrompt } from "./ArtPrompt";
import { ArtParts } from "./ArtParts";
import { IconClose, IconCopy, IconFolderPlus, IconRefresh, IconSave, IconStop, IconTrash, IconPlus } from "../../Icons";
import { IconBrush, IconWand } from "./ArtIcons";
import { ArtControls, ArtOutput, type Settings } from "./ArtControls";
import { ArtLibrary } from "./ArtLibrary";
import { ArtPreview } from "./ArtPreview";
import { SpriteSheet } from "./SpriteSheet";
import { fromFile, openPicture, oversizedPng, processPicture, readPicture, smallerCopy, storePicture, surface, type Picture } from "./artData";
import { artFailure, useArtJob } from "./useArtJob";
import "./ArtStudio.css";

interface Props {
  board: CanvasBoard;
  name: string;
  workspace: string;
  initial?: string;
  config: AppConfig;
  zh: boolean;
  saveError: string | null;
  saving: boolean;
  update: (fn: (current: CanvasBoard) => CanvasBoard) => void;
  insert: (nodes: CanvasAssetNode[]) => void;
  onClose: () => void;
  onExport?: (id: string) => void;
}

type Document = {
  title: string;
  id?: string;
  master: Picture;
  saved?: Picture;
  render?: RenderInfo;
  original: PixelOptions;
};
type Preview = { source: Picture; options: PixelOptions; picture?: Picture; error?: string };
type Question = { title: string; body: string; action: () => void; accept: string };
const atOrigin = { x: 0, y: 0 };

function pictureNode(master: Picture, result: Picture, options: PixelOptions, title: string, render?: RenderInfo) {
  return storePicture(master, title).then(async source => {
    const png = result.url === master.url ? source : await storePicture(result, title);
    const node = createAssetNode(atOrigin, { ...png, fileName: title + ".png" });
    node.title = title;
    node.artwork = { masterId: source.assetId, width: result.width, height: result.height, options, render,
      clearPixels: result.clearPixels, missingMatte: result.missingMatte };
    return node;
  });
}

export default function ArtStudio({ board, name, workspace, initial, config, zh, saveError, saving, update, insert, onClose, onExport }: Props) {
  const root = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const task = useArtJob(zh);
  const [settings, setSettings] = useState<Settings>({
    mode: initial ? "edit" : "text", prompt: "", modelPath: config.local?.imageModel ?? "", width: 1024, height: 1024, steps: "", strength: .5, seed: "",
  });
  const [options, setOptions] = useState(DEFAULT_PIXEL_OPTIONS);
  const [generationOptions, setGenerationOptions] = useState(DEFAULT_PIXEL_OPTIONS);
  const [brief, setBrief] = useState(defaultArtBrief);
  const promptInput: PromptInput = {
    brief, prompt: settings.prompt, mode: settings.mode, width: settings.width, height: settings.height,
    pixel: generationOptions.pixel, keyColor: generationOptions.key === "none" ? undefined : generationOptions.keyColor,
  };
  function changeBrief(next: ArtBrief) {
    setError("");
    if (brief.kind !== next.kind) setGenerationOptions(prev => ({
      ...prev, key: next.kind === "free" ? "none" : prev.key === "none" ? "auto" : prev.key,
      trim: next.kind === "sprite", removeShadows: next.kind !== "free",
    }));
    setBrief(next);
  }
  const editing = settings.mode === "edit";
  const [useSaved, setUseSaved] = useState(false);
  const [doc, setDoc] = useState<Document>();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<Question>();
  const [history, setHistory] = useState<{ frames: Picture[]; cursor: number }>({ frames: [], cursor: 0 });
  const [mobileLibrary, setMobileLibrary] = useState(false);
  const activeAction = useRef(0);
  const assets = useMemo(() => board.nodes.filter(isArtInput), [board.nodes]);
  const current = assets.find(a => a.id === doc?.id);
  const master = history.frames[history.cursor];
  const hasVariant = !!doc?.saved && doc.saved.url !== master?.url && master === doc.master;
  const reference = useSaved && hasVariant ? doc?.saved : master;
  const currentPreview = preview?.source === master && preview?.options === options ? preview : undefined;
  const output = currentPreview?.picture;
  const pending = !!master && !currentPreview;
  const changed = doc && (master !== doc.master || JSON.stringify(doc.original) !== JSON.stringify(options));
  const edited = doc && (!doc.id || changed);
  const replace = current?.kind === "asset" && !current.source && master === doc?.master;
  const choose = () => input.current?.click();
  const change = (patch: Partial<Settings>) => setSettings(s => ({ ...s, ...patch }));
  const prepare = (next?: Document, mode: ArtMode = "edit") => {
    setDoc(next);
    setError("");
    setPreview(undefined);
    setOptions(next?.original ?? DEFAULT_PIXEL_OPTIONS);
    setHistory({ frames: next ? [next.master] : [], cursor: 0 });
    setMobileLibrary(false);
    setUseSaved(false);
    change({ mode });
  };

  useLayoutEffect(() => {
    const dialog = root.current!;
    dialog.showModal();
    dialog.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (busy || !master || !doc) return;
    if (doc.saved && !changed) {
      setPreview({ source: master, options, picture: doc.saved });
      return;
    }
    const control = new AbortController();
    const timer = setTimeout(() => {
      void processPicture(master, options, control.signal).then(picture => {
        if (!control.signal.aborted) setPreview({ source: master, options, picture });
      }).catch(error => {
        if (!control.signal.aborted) setPreview({ source: master, options, error: artFailure(error, zh) });
      });
    }, 85);
    return () => { clearTimeout(timer); control.abort(); };
  }, [busy, master, options, changed, doc, zh]);

  function guarded(action: () => void) {
    if (busy || question) return;
    if (!edited) { action(); return; }
    setQuestion({
      title: zh ? "放弃未保存的修改？" : "Discard unsaved changes?",
      body: zh ? "当前画面尚未保存到画布。" : "This edit has not been added to the board.",
      accept: zh ? "放弃修改" : "Discard", action,
    });
  }

  async function perform(fn: (valid: () => boolean) => Promise<void>, rethrow = false) {
    const id = ++activeAction.current;
    const valid = () => task.active.current && id === activeAction.current;
    setBusy(true);
    setError("");
    try { await fn(valid); }
    catch (error) {
      if (valid()) setError(artFailure(error, zh));
      if (rethrow) throw error;
    }
    finally { if (valid()) setBusy(false); }
  }

  function select(node: ArtInput, reference = settings.mode === "reference") {
    void perform(async valid => {
      const raw = await openPicture(await readPicture(node, workspace, true));
      const artwork = node.kind === "asset" ? node.artwork : undefined;
      const saved = node.kind === "asset" && artwork && artwork.masterId !== node.assetId
        ? await openPicture(await readPicture(node, workspace)) : raw;
      if (!valid()) return;
      prepare({ id: node.id, title: node.title, master: raw, saved: { ...saved, clearPixels: artwork?.clearPixels, missingMatte: artwork?.missingMatte },
        original: artwork?.options ?? DEFAULT_PIXEL_OPTIONS, render: artwork?.render }, reference ? "reference" : "edit");
    });
  }

  useEffect(() => {
    const node = assets.find(a => a.id === initial);
    if (node) select(node, false);
    else if (initial) change({ mode: "text" });
    return () => { ++activeAction.current; };
  }, [initial]);

  function load(file?: File) {
    if (!file) return;
    const add = async (master: Picture, valid: () => boolean) => {
      if (!valid()) return;
      const title = uniqueImageTitle(file.name, assets);
      const node = await pictureNode(master, master, DEFAULT_PIXEL_OPTIONS, title);
      if (!valid()) return;
      insert([node]);
      prepare({ title, id: node.id, master, saved: master, original: DEFAULT_PIXEL_OPTIONS },
        settings.mode === "reference" ? "reference" : "edit");
    };
    guarded(() => void perform(async valid => {
      const image = await openPicture(await fromFile(file));
      if (!valid()) return;
      if (!oversizedPng(image)) return add(image, valid);
      setQuestion({
        title: zh ? "导入缩小的副本？" : "Import a smaller copy?",
        body: zh ? "转换后的 PNG 超过 16 MiB。可以按比例缩小后添加到画布，原文件保留。" :
          "The converted PNG exceeds 16 MiB. Fit a copy to the limit and keep the original file.",
        accept: zh ? "缩小并导入" : "Resize and import",
        action: () => void perform(async valid => add(await smallerCopy(image), valid)),
      });
    }));
  }

  function blank() {
    guarded(() => {
      const { width, height } = settings;
      if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 1536)) {
        setError(zh ? "请设置有效画幅" : "Choose a valid canvas size");
        return;
      }
      const image = { url: surface(width, height).canvas.toDataURL(), width, height };
      prepare({ title: uniqueImageTitle(zh ? "未命名" : "Untitled", assets), master: image, original: DEFAULT_PIXEL_OPTIONS });
    });
  }

  function save(asCopy: boolean) {
    if (!master || !output || !doc || busy) return;
    void perform(async valid => {
      const title = asCopy ? uniqueImageTitle(doc.title, assets) : fileStem(doc.title);
      if (!title) throw Error(zh ? "请输入图片名称" : "Enter an image name");
      const fresh = await pictureNode(master, output, options, title, doc.render);
      if (!valid()) return;
      if (!asCopy && replace) {
        const { id, x, y, ...patch } = fresh;
        update(b => updateCanvasNode(b, current.id, patch));
      } else insert([fresh]);
      prepare({ id: !asCopy && replace ? current.id : fresh.id, title, master, saved: output, original: options, render: doc.render });
    });
  }

  function generate() {
    if (busy || settings.mode === "edit") return;
    if (!settings.prompt.trim() && settings.modelPath) {
      setError(zh ? "请描述要生成的画面" : "Describe the image");
      return;
    }
    const problem = artBriefError(promptInput, zh);
    if (problem) { setError(problem); return; }
    const prompt = imagePrompt(promptInput);
    const target = generationOptions;
    if (target.pixel && (target.height < 8 || target.height > 1024 || !Number.isInteger(target.height))) {
      setError(zh ? "像素高度须为 8–1024 之间的整数。" : "Use an integer height from 8 to 1024.");
      return;
    }
    const mode = settings.mode;
    void perform(async valid => {
      const result = await task.run({ ...settings, prompt }, reference);
      if (!result || !valid()) return;
      const { dataUrl, ...info } = result;
      const original = await openPicture(dataUrl);
      const render = { ...info, mode, prompt, description: settings.prompt.trim(), previousPrompt: settings.previousPrompt, brief, output: target,
        strength: mode === "reference" ? settings.strength : undefined };
      const subject = brief.kind === "boss" && brief.phase !== "whole" ? brief.focus : settings.prompt;
      const label = (subject.trim().split(/[\n。！.]/)[0] || name).slice(0, 26);
      const title = uniqueImageTitle(label, assets);
      const next = { master: original, title, render, original: DEFAULT_PIXEL_OPTIONS };
      if (!valid()) return;
      // Keep successful inference recoverable even when matting or vault ingestion fails.
      prepare(next);
      setOptions(target);
      const processed = await processPicture(original, target, new AbortController().signal);
      if (!valid()) return;
      const node = await pictureNode(original, processed, target, title, render);
      if (!valid()) return;
      insert([node]);
      prepare({ ...next, id: node.id, saved: processed, original: target });
    });
  }

  function remove() {
    if (!current || busy) return;
    setQuestion({
      title: zh ? "从画布移除图片？" : "Remove image from board?",
      body: zh ? `将移除“${current.title}”及相关连线。项目文件与其他副本会保留。`
        : `Remove “${current.title}” and its links? Project files and other copies are kept.`,
      accept: zh ? "移除" : "Remove", action: () => {
        update(b => removeCanvasNodes(b, [current.id]));
        prepare(undefined, "text");
      },
    });
  }

  function rename() {
    if (!doc) return;
    const title = fileStem(doc.title) || current?.title || (zh ? "未命名" : "Untitled");
    setDoc(prev => prev && { ...prev, title });
    if (current && title !== fileStem(current.title)) {
      const patch = current.kind === "asset" && current.artwork ? { title, fileName: title + ".png" } : { title };
      update(b => updateCanvasNode(b, current.id, patch));
    }
  }

  function paint(frame: Picture) {
    if (busy) return;
    setHistory(h => {
      // Bound history by encoded size as well as count for large imports.
      const frames = [...h.frames.slice(0, h.cursor + 1), frame];
      while (frames.length > 1 && (frames.length > 24 || frames.reduce((n, f) => n + f.url.length, 0) > 48_000_000)) frames.shift();
      return { frames, cursor: frames.length - 1 };
    });
  }
  const extract = async (pieces: { name: string; picture: Picture }[]) => {
    await perform(async valid => {
      const group: CanvasAssetNode[] = [];
      for (const { name, picture } of pieces) {
        if (!valid()) return;
        const title = uniqueImageTitle(`${(doc?.title || "Sprite").slice(0, 55)}-${name}`, [...assets, ...group]);
        group.push(await pictureNode(picture, picture, DEFAULT_PIXEL_OPTIONS, title));
      }
      if (valid()) insert(group);
    }, true);
  };
  const slice = (images: Picture[]) => extract(images.map((picture, i) => ({ name: String(i + 1).padStart(2, "0"), picture })));
  const exportImage = zh ? "转存到项目" : "Save to project";
  const close = zh ? "关闭" : "Close";
  const progress = task.status;
  const matteWarning = options.key !== "none" && (output?.missingMatte || output?.clearPixels === 0)
    ? zh ? "未检测到透明区域。请检查背景色和容差，或用橡皮擦修整。" : "No transparent pixels. Check the key and tolerance, or refine with the eraser."
    : output && output.clearPixels === output.width * output.height
      ? zh ? "结果完全透明，请检查底色与容差。" : "Empty image. Check key color and tolerance." : "";
  const warning = error || (editing && (currentPreview?.error || matteWarning)) || saveError;
  const showLibrary = mobileLibrary ? "visible" : "hidden";
  return <dialog className="art-studio" data-testid="art-studio" aria-label={zh ? "2D 绘图" : "2D studio"}
    ref={root} data-library={showLibrary}
    onCancel={event => { event.preventDefault(); if (question) setQuestion(undefined); else guarded(onClose); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.target instanceof Element && event.target.closest("input,textarea,select")) return;
      if (event.key.toLowerCase() === "z" && (event.metaKey || event.ctrlKey) && !busy) {
        event.preventDefault();
        setHistory(h => ({ ...h, cursor: Math.max(0, Math.min(h.frames.length - 1, h.cursor + (event.shiftKey ? 1 : -1))) }));
      }
    }}
    onDragOver={e => { e.stopPropagation(); e.preventDefault(); }}
    onDrop={e => { e.stopPropagation(); e.preventDefault(); load(e.dataTransfer.files[0]); }}
    onPaste={e => { if (e.clipboardData.files[0]) { e.preventDefault(); load(e.clipboardData.files[0]); } }}>
    <div className="art-body" inert={!!question}>
      <header className="art-header">
        <h2><IconBrush className="canvas-glyph" />{zh ? "2D 绘图" : "2D studio"}</h2>
        <button className="art-show-library" onClick={() => setMobileLibrary(v => !v)}>{zh ? "图片库" : "Library"}</button>
        <span>{name}</span>
        {doc && <input type="text" aria-label={zh ? "图片名称" : "Image name"} value={doc.title} maxLength={96}
          disabled={busy} onBlur={rename} onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
          onChange={e => setDoc({ ...doc, title: e.target.value })} />}
        <span className="art-save-label">{edited ? zh ? "未保存" : "Unsaved" : current && !saveError ?
          saving ? zh ? "正在保存" : "Saving" : zh ? "已在画布" : "On board" : ""}</span>
        {current && <button disabled={busy} title={zh ? "移除图片" : "Remove image"} onClick={remove}><IconTrash className="canvas-glyph" /></button>}
        {current?.kind === "asset" && onExport && <button title={exportImage} aria-label={exportImage}
          disabled={busy || !!edited} onClick={() => { onClose(); onExport(current.id); }}><IconFolderPlus className="canvas-glyph" /></button>}
        <button aria-label={close} title={close} disabled={busy} onClick={() => guarded(onClose)}><IconClose className="canvas-glyph" /></button>
      </header>
      <input hidden ref={input} data-testid="art-file" type="file" accept="image/png,image/jpeg,image/webp"
        onChange={e => { load(e.target.files?.[0]); e.target.value = ""; }} />
      <div className="art-grid">
        <fieldset disabled={busy} className="art-rail">
          <ArtLibrary assets={assets} zh={zh} current={doc?.id} workspace={workspace} onImport={choose} onNew={blank}
            onOpen={asset => { if (asset.id === doc?.id) { setMobileLibrary(false); return; } guarded(() => select(asset)); }} />
        </fieldset>
        <ArtPreview key={doc?.id ?? "new"} source={master} preview={settings.mode === "reference" ? reference : output}
          pixel={options.pixel && (settings.mode !== "reference" || useSaved)} busy={busy}
          pending={pending && editing} importFile={choose} onNew={blank} zh={zh} paint={paint} onError={setError}
          undo={() => setHistory(h => ({ ...h, cursor: h.cursor - 1 }))} redo={() => setHistory(h => ({ ...h, cursor: h.cursor + 1 }))}
          canUndo={history.cursor > 0} canRedo={history.cursor + 1 < history.frames.length} />
        <section className="art-panel">
          <fieldset className="art-tabs" disabled={busy}>
            {(["text", "reference", "edit"] as const).map((mode, i) =>
              <button key={mode} aria-pressed={settings.mode === mode} onClick={() => {
                setError(""); change({ mode }); setMobileLibrary(false);
              }}>{(zh ? ["文生图", "图生图", "图片处理"] : ["Text", "Image", "Edit"])[i]}</button>)}
          </fieldset>
          <fieldset className="art-settings" disabled={busy} key={settings.mode}>
            {settings.mode !== "edit"
              ? <ArtControls zh={zh} settings={settings} change={change} url={reference?.url} onImport={choose}
                useSaved={hasVariant ? useSaved : undefined} onReference={setUseSaved}>
                <ArtPrompt config={config} zh={zh} input={promptInput} onBrief={changeBrief} previousPrompt={settings.previousPrompt}
                  onPrompt={(prompt, previousPrompt) => { setError(""); change({ prompt, previousPrompt }); }} />
              </ArtControls>
              : doc ? <div className="art-source-info">
                <strong>{zh ? "原图" : "Original"}<span>{doc.master.width} × {doc.master.height}</span></strong>
                {doc.render && <>
                  <small>{doc.render.model} · {doc.render.steps} {zh ? "步" : "steps"} · {zh ? "种子" : "seed"} {doc.render.seed}</small>
                  <p title={doc.render.prompt}>{doc.render.prompt}</p>
                  <button onClick={() => {
                    const r = doc.render!;
                    setBrief(r.brief ?? defaultArtBrief);
                    setGenerationOptions(r.output ?? DEFAULT_PIXEL_OPTIONS);
                    change({ prompt: r.description ?? r.prompt, previousPrompt: r.previousPrompt, width: r.width, height: r.height, strength: r.strength ?? .5,
                      steps: String(r.steps), seed: String(r.seed), mode: r.mode });
                  }}>{zh ? "复用生成参数" : "Reuse settings"}</button>
                </>}
              </div> : <button className="art-import" onClick={choose}><IconPlus className="canvas-glyph" />{zh ? "选择要处理的图片" : "Select an image"}</button>}
            <ArtOutput zh={zh} requireMatte={!editing && brief.kind !== "free"} options={editing ? options : generationOptions} change={patch => {
              setError("");
              const setOutputOptions = editing ? setOptions : setGenerationOptions;
              setOutputOptions(prev => ({ ...prev, ...patch }));
            }}/>
            {editing && output && <>
              <ArtParts zh={zh} image={output} disabled={busy || !!matteWarning} onExtract={extract} onError={setError}
                assistant={{ config, settings, pixel: options.pixel,
                  notes: doc?.render?.brief?.kind === "boss" ? doc.render.brief.parts : brief.kind === "boss" ? brief.parts : "" }}
                alternatives={assets.filter(a => a.id !== doc?.id)} read={node => readPicture(node, workspace)}/>
              <SpriteSheet zh={zh} image={output} disabled={busy} onSlice={slice} onError={setError}/>
            </>}
          </fieldset>
          <div className="art-bottom">
            {warning && <p role="alert">{warning}</p>}
            {progress ? <div role="status">
              <strong>{progress.total ? `${zh ? "推理中" : "Sampling"}  ${progress.step} / ${progress.total}`
                : zh ? "正在加载本地权重…" : "Loading local weights…"}</strong>
              <progress value={progress.total ? progress.step : undefined} max={progress.total || 1} />
              <button className="art-action" disabled={task.canceling} onClick={() => void task.cancel().catch(e => setError(artFailure(e, zh)))}>
                <IconStop className="canvas-glyph" />{task.canceling ? zh ? "正在取消" : "Canceling" : zh ? "取消生成" : "Cancel generation"}</button>
            </div> : busy ? <span role="status"><IconRefresh className="art-spin"/>{zh ? "正在处理…" : "Processing…"}</span>
            : settings.mode === "edit" ? <>
              {doc && <div className="art-reset">
                <button onClick={() => { setOptions(DEFAULT_PIXEL_OPTIONS); setHistory({ frames: [doc.master], cursor: 0 }); }}>
                  {zh ? "恢复原画" : "Original"}</button>
                <span>{output ? `${output.clearPixels && !matteWarning ? zh ? "透明 " : "Alpha " : ""}PNG · ${output.width} × ${output.height}${options.pixel ? " px" : ""}` : ""}</span>
              </div>}
              <div className="art-line">
                {replace && <button className="art-secondary" disabled={!output} onClick={() => save(true)}><IconCopy className="canvas-glyph" />
                  {zh ? "存副本" : "Copy"}</button>}
                <button className="art-action" disabled={!output || (replace && !changed)} onClick={() => save(!replace)}><IconSave className="canvas-glyph" />
                  {replace ? zh ? "更新图片" : "Update" : zh ? "保存到画布" : "Add to board"}</button>
              </div>
            </> : <>
              <button className="art-action" data-testid="art-generate" onClick={() => guarded(generate)}>
                <IconWand className="canvas-glyph" />{generationOptions.pixel ? zh ? "生成像素画" : "Generate pixel art" : zh ? "生成原画" : "Generate image"}</button>
              <small>{zh ? "本机推理 · 保留原图并添加到画布" : "Local inference · Keep source and add to board"}</small>
            </>}
          </div>
        </section>
      </div>
    </div>
    {question && <section role="alertdialog" className="art-question"><div>
      <strong>{question.title}</strong><p>{question.body}</p>
      <div className="art-line"><button autoFocus onClick={() => setQuestion(undefined)}>{zh ? "取消" : "Cancel"}</button>
        <button onClick={() => { setQuestion(undefined); question.action(); }}>{question.accept}</button></div>
    </div></section>}
  </dialog>;
}
