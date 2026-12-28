import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  IconArrowUp, IconAt, IconBook, IconChat, IconCheck, IconCircleHelp, IconClose, IconParameter, IconGlobe,
  IconImageIcon, IconNote, IconPlus, IconStop, IconSubagent, IconZap,
} from "../../src/components/Icons";
import { conflictingPlanAndCollaboration, parseCollaborationCommand, planCollaborationConflict } from "../../src/lib/sessionCollaborationUI";
import { CollaborationNotices } from "./SessionCollaboration";
import { parseMainIntentShortcut } from "../../src/lib/runIntent";
import { parseGrillMeCommand } from "../../src/lib/grillMe";
import { useEngineManual } from "./EngineManual";
import { AutoReviewButton } from "./AutoReviewButton";
import { ComposerReasoningButton } from "./ComposerReasoningButton";
import { useComposerPicker, type Request } from "./ComposerPicker";
import { ComposerUsage } from "./ComposerUsage";
import { iconLabel } from "./iconLabel";
import { randomCommandId } from "./crypto";
import type { RemoteAppPhoneToDesktop, RemoteComposerPreferences, RemoteSnapshotPayload } from "./protocol";
import { ownerKey, type SendAction } from "./useRemoteSession";
import "./composer.css";

interface Draft {
  text: string;
  modelId?: string;
  intent?: "chat" | "plan" | "execute";
  collaborate?: boolean;
  // Hosts predating shared toggles only accept per-message overrides.
  localPreferences?: Partial<RemoteComposerPreferences>;
  preferencesEdited?: boolean;
  knowledge: { kbId: string; indexRevision: string; name: string }[];
  files: string[];
  images: string[];
}

const blank: Draft = { text: "", files: [], images: [], knowledge: [] };
type Submission = Extract<RemoteAppPhoneToDesktop, { type: "guide_run" | "send_instruction" }>;

export function useDrafts(snapshot: RemoteSnapshotPayload) {
  // No draft is read from the paired desktop or persisted in web storage.
  const [values, setValues] = useState<Record<string, Draft>>({});
  const key = ownerKey(snapshot.sessionTarget);
  const draft = values[key] || blank;
  const edit = (patch: Partial<Draft> | ((previous: Draft) => Partial<Draft>)) => {
    setValues(current => {
      const previous = current[key] || blank;
      return { ...current, [key]: { ...previous, ...(typeof patch === "function" ? patch(previous) : patch) } };
    });
  };
  const clearIfUnchanged = () => {
    setValues(current => current[key] === draft
      ? { ...current, [key]: {
          ...blank, modelId: draft.modelId,
          localPreferences: draft.localPreferences,
        } } : current);
  };
  const reference = (path: string) => edit(prev => ({ files: [...new Set([...prev.files, path])] }));
  const addKnowledge = (kbId: string, indexRevision: string, name: string) => edit(prev => ({
    knowledge: [...prev.knowledge.filter(item => item.kbId !== kbId), { kbId, indexRevision, name }],
  }));
  return { draft, edit, clearIfUnchanged, reference, addKnowledge };
}

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file.type === "image/jpg" ? file.slice(0, file.size, "image/jpeg") : file);
  });
}

interface ComposerProps {
  snapshot: RemoteSnapshotPayload;
  values: ReturnType<typeof useDrafts>;
  openFiles: () => void;
  openKnowledge: () => void;
  notify: (message: string) => void;
  disabled: boolean;
  send: SendAction;
  request: Request;
}

type Popup = "permissions" | "attachments" | "engine" | "mode" | "help" | "usage" | "reasoning";

// Measure the space left by the current run actions and optional usage ring.
// Secondary tools move into + when the chat column narrows, including on folds.
function useToolbar(hasUsage: boolean) {
  const toolbar = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState(6);
  useLayoutEffect(() => {
    const bar = toolbar.current!;
    const buttons = actions.current!;
    function measure() {
      const style = getComputedStyle(bar);
      const gap = parseFloat(style.columnGap);
      const step = parseFloat(style.getPropertyValue("--tool-size")) + gap;
      const usage = hasUsage ? step + parseFloat(style.getPropertyValue("--divider-width")) + gap : 0;
      const width = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      setSlots(Math.floor((width - buttons.offsetWidth - usage) / step));
    }
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(bar);
    observer.observe(buttons);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [hasUsage]);
  return { toolbar, actions, showEngine: slots >= 5, showHelp: slots >= 6 };
}

function resizeTextarea(input: HTMLTextAreaElement) {
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
}

export function Composer({ snapshot, values, openFiles, openKnowledge, disabled, send, notify, request }: ComposerProps) {
  const { draft, edit, clearIfUnchanged } = values;
  const { sessionTarget, stopTarget, guidanceTarget, isGenerating } = snapshot;
  const owner = ownerKey(sessionTarget);
  const zh = snapshot.language === "zh";
  const project = !snapshot.workspace.global;
  const collaboration = project ? snapshot.sessions.find(s => s.active)?.collaboration : undefined;
  const running = !!collaboration?.active;
  const enableNow = async (text: string, submitted = false) => {
    if (!sessionTarget || !stopTarget || disabled || !collaboration) return;
    if (collaboration.planning || conflictingPlanAndCollaboration(text, draft.intent === "plan", true)) {
      notify(planCollaborationConflict[zh ? "zh" : "en"]);
      return;
    }
    if (!running) {
      const ack = await send(commandId => ({ type: "session_collaboration", commandId,
        target: sessionTarget, action: "enable", run: stopTarget }));
      if (!ack?.ok) return;
    }
    // A menu choice never submits the unsent draft. A pasted command can
    // carry text guidance for this exact turn, never for a subsequent run.
    if (submitted && text && snapshot.canGuide && guidanceTarget && !hasFiles && !draft.modelId &&
        !draft.intent && !draft.preferencesEdited && guidanceTarget.turnId === stopTarget.turnId &&
        guidanceTarget.runId === stopTarget.runId && guidanceTarget.attemptId === stopTarget.attemptId) {
      const ack = await send(commandId => ({ type: "guide_run", commandId, text, target: guidanceTarget }));
      if (ack?.ok) return clearIfUnchanged();
    }
    edit(previous => previous === draft ? { text, collaborate: false } : {});
    if (text && submitted) notify(zh ? "协作已开启，补充内容仍保留在输入框" : "Collaboration enabled. Extra instructions remain in the composer.");
  };
  const { toolbar, actions, showEngine, showHelp } = useToolbar(!!snapshot.usage);
  const shell = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const compositionEnd = useRef(0);
  const imagePicker = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [uploading, setUploading] = useState(false);
  const [popup, setPopup] = useState<Popup>();
  const picker = useComposerPicker(snapshot, request, input, (choice, text) => {
    if (choice.type === "collaborate") {
      if (stopTarget) void enableNow(text);
      else edit({ text, collaborate: true, intent: draft.intent === "execute" ? "execute" : undefined });
      return;
    }
    if (choice.type === "file") values.reference(choice.path);
    if (choice.type === "knowledge") values.addKnowledge(choice.kbId, choice.indexRevision, choice.name);
    if (choice.type === "interview" && draft.intent !== "plan") edit({ text, intent: undefined });
    else edit(choice.type === "plan" ? { text, intent: "plan", collaborate: false } : { text });
  });
  const closePicker = picker.close;
  const engine = useEngineManual({
    snapshot, request, disabled, open: popup === "engine", compact: !showEngine, addButton,
    setOpen: next => {
      if (next) toggle("engine");
      else setPopup(previous => previous === "engine" ? undefined : previous);
    },
  });
  useLayoutEffect(() => {
    closePicker();
    setPopup(undefined);
  }, [owner, closePicker]);
  useEffect(() => {
    if (!popup && !picker.popup) return;
    const dismiss = (e: Event) => {
      if (e.target instanceof Node && shell.current?.contains(e.target)) return;
      setPopup(undefined);
      closePicker();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [popup, !!picker.popup, closePicker]);
  useLayoutEffect(() => resizeTextarea(input.current!), [draft.text, owner, zh]);
  useLayoutEffect(() => {
    const field = input.current!;
    let width = field.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => resizeTextarea(field));
    });
    observer.observe(field);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);
  function toggle(next: Popup) {
    closePicker();
    setPopup(previous => previous === next ? undefined : next);
  }

  // A retry after an uncertain acknowledgement must retain the original command
  // and identity. Guidance and queue are separate, explicit user actions.
  const retries = useRef(new WeakMap<Draft, Partial<Record<Submission["type"], Submission>>>());
  const hasFiles = draft.files.length + draft.images.length + draft.knowledge.length > 0;
  const collaborationText = collaboration ? parseCollaborationCommand(draft.text) : null;
  const collaborate = !!collaboration && (draft.collaborate === true || collaborationText !== null);
  const raw = collaborationText ?? draft.text;
  const shortcut = project ? parseMainIntentShortcut(raw) : null;
  const intent = shortcut?.intent === "plan" ? "plan" : draft.intent;
  const text = (shortcut?.intent === "plan" ? shortcut.rest : raw).trim();
  const interview = project && parseGrillMeCommand(text);
  const hasPayload = !!text || hasFiles || (!!stopTarget && collaborationText !== null);
  const shared = snapshot.composerPreferences;
  const preferences = shared === undefined ? draft.localPreferences : shared;
  const webSearchEnabled = preferences?.webSearchEnabled === true;
  const preferSubagents = project && !collaborate && !running && preferences?.preferSubagents === true;
  const unavailable = !sessionTarget || shared === null || (!!shared && disabled);
  const collaborationLocked = running || collaborate || !!shared && (isGenerating || snapshot.agentStatus === "running");
  async function togglePreference(preference: keyof RemoteComposerPreferences) {
    if (unavailable || !sessionTarget || (preference === "preferSubagents" && collaborationLocked)) return;
    setPopup(undefined);
    const enabled = !preferences?.[preference];
    if (shared === undefined) {
      edit({ localPreferences: { ...draft.localPreferences, [preference]: enabled }, preferencesEdited: true });
      return;
    }
    const ack = await send(commandId => ({
      type: "set_composer_preference", commandId, target: sessionTarget, preference, enabled,
    }));
    if (ack?.ok) edit({ preferencesEdited: true });
  }
  // Guidance only carries text. Inherited session defaults do not change a
  // running turn. A fresh selection belongs on a queued instruction.
  const canGuide = isGenerating && !collaborate && snapshot.canGuide && guidanceTarget && !hasFiles &&
    !draft.modelId && !intent && !interview && !(draft.preferencesEdited && (webSearchEnabled || preferSubagents));
  const disabledSend = disabled || !sessionTarget || uploading || !hasPayload;

  async function submit(action: Submission["type"] = "send_instruction") {
    if (disabledSend || !sessionTarget || (action === "guide_run" && !canGuide)) return;
    if (project && conflictingPlanAndCollaboration(draft.text, draft.intent === "plan", !!draft.collaborate)) {
      closePicker();
      notify(planCollaborationConflict[zh ? "zh" : "en"]);
      return;
    }
    if (stopTarget && collaborationText !== null) {
      await enableNow(collaborationText, true);
      closePicker();
      return;
    }
    setPopup(undefined);
    closePicker();
    const pending = retries.current.get(draft) ?? {};
    let command = pending[action];
    if (!command) {
      const commandId = randomCommandId();
      command = action === "guide_run" && guidanceTarget
        ? { type: "guide_run", commandId, text, target: guidanceTarget }
        : {
            type: "send_instruction", commandId, clientSubmissionId: commandId, target: sessionTarget,
            text, mode: isGenerating ? "queue" : "send", modelId: draft.modelId,
            explicitIntent: intent, images: draft.images, contextMentions: draft.files, attachedFiles: [],
            webSearchEnabled, preferSubagents, ...(collaborate && { sessionCollaboration: true }),
            knowledgeReferences: draft.knowledge.map(({ kbId, indexRevision }) => ({ kbId, indexRevision })),
          };
      pending[action] = command;
      retries.current.set(draft, pending);
    }
    const submission = command;
    const response = await send(() => submission, submission.commandId);
    if (!response) return;
    delete pending[action];
    if (response.ok) {
      clearIfUnchanged();
      if (response.disposition === "queued") notify(zh ? "已加入队列" : "Queued");
    }
  }

  async function attach(files: File[]) {
    if (!files.length || uploading) return;
    const total = files.reduce((bytes, f) => bytes + Math.ceil(f.size / 3) * 4 + 32, 0) +
      draft.images.reduce((bytes, data) => bytes + data.length, 0);
    if (total > 10 * 1024 * 1024 || files.some(file => !file.size || !/^image\/(png|jpe?g|webp|gif)$/i.test(file.type))) {
      notify(zh ? "支持 PNG、JPEG、WebP 或 GIF，编码后总计最多 10 MiB。" : "PNG, JPEG, WebP or GIF only, up to 10 MiB encoded.");
      return;
    }
    setUploading(true);
    try {
      const images = await Promise.all(files.map(readImage));
      edit(prev => ({ images: [...prev.images, ...images] }));
    } catch {
      notify(zh ? "无法读取图片。" : "Unable to read the image.");
    } finally {
      setUploading(false);
    }
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (files.length) {
      event.preventDefault();
      void attach(files);
    }
  }

  const modeLabel = {
    chat: zh ? "对话" : "Chat", plan: zh ? "计划" : "Plan", execute: zh ? "执行" : "Execute",
  };
  const modeTitle = zh ? "任务模式" : "Mode";
  const helpTitle = zh ? "打开 MAIN 使用指南" : "Open the MAIN quick guide";
  const imageTitle = zh ? "添加图片" : "Attach images";
  const placeholder = !sessionTarget ? (zh ? "请选择或新建会话" : "Choose or create a session")
    : !project ? (zh ? "输入需求..." : "Describe what you need...")
    : (zh ? "输入需求，/ 选指令，# 选资料…" : "Describe what you need, / for shortcuts, # for references...");
  const ModeIcon = intent === "plan" ? IconNote : intent === "chat" ? IconChat : intent === "execute" ? IconZap : IconParameter;
  const selectMode = (next: Draft["intent"]) => {
    edit({ intent: next, ...(shortcut?.intent === "plan" ? { text: shortcut.rest } : {}),
      ...((next === "chat" || next === "plan") && collaborate ? { collaborate: false, text } : {}) });
    setPopup(undefined);
    closePicker();
    input.current?.focus();
  };
  const pickImage = () => {
    setPopup(undefined);
    imagePicker.current?.click();
  };

  return (
    <footer className="composer" data-testid="composer-shell" ref={shell}
      onKeyDown={e => {
        if (e.key === "Escape" && (popup || picker.popup)) {
          e.preventDefault();
          closePicker();
          setPopup(undefined);
        }
      }}
      onDragOver={e => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={e => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        if (sessionTarget) void attach(Array.from(e.dataTransfer.files));
      }}>
      <div className="compose-box" data-testid="composer-input-shell">
        {picker.popup}
        {collaboration && sessionTarget && <CollaborationNotices state={collaboration} zh={zh} disabled={disabled}
          send={send} target={sessionTarget} selected={collaborate} preferSubagents={preferSubagents}
          remove={() => edit({ collaborate: false, text: raw })}/>}
        {hasFiles && <div className="composer-chips">
          {draft.files.map(path => <button key={path} title={path}
            aria-label={zh ? "移除引用 " + path : "Remove reference " + path}
            onClick={() => edit({ files: draft.files.filter(p => p !== path) })}>
            <IconAt className="icon" /><span>{path.split("/").pop()}</span><IconClose className="icon" /></button>)}
          {draft.images.map((data, i) => <button key={i} className="composer-image"
            aria-label={zh ? "移除图片 " + (i + 1) : "Remove image " + (i + 1)}
            onClick={() => edit({ images: draft.images.filter((_, idx) => idx !== i) })}>
            <img alt="" src={data} /><IconClose className="icon" /></button>)}
          {draft.knowledge.map(item => <button key={item.kbId} aria-label={zh ? "移除知识库 " + item.name : "Remove knowledge base " + item.name}
            onClick={() => edit({ knowledge: draft.knowledge.filter(kb => kb.kbId !== item.kbId) })}>
            <span># {item.name}</span><IconClose className="icon" /></button>)}
        </div>}
        <textarea
          className="composer-input" rows={2} ref={input} data-testid="composer-textarea"
          disabled={!sessionTarget} placeholder={placeholder}
          aria-label={zh ? "输入需求" : "Message"}
          role={picker.popup ? "combobox" : undefined}
          aria-expanded={picker.popup ? true : undefined}
          aria-controls={picker.popup ? "composer-picker" : undefined}
          aria-activedescendant={picker.activeId}
          value={draft.text} onPaste={paste}
          onPointerDown={() => { setPopup(undefined); closePicker(); }}
          onChange={e => {
            setPopup(undefined);
            edit({ text: e.target.value });
            picker.update(e.currentTarget);
          }}
          onCompositionEnd={() => { compositionEnd.current = Date.now(); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || Date.now() - compositionEnd.current < 140) return;
            if (picker.keyDown(e)) return;
            if (project && e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
              e.preventDefault();
              selectMode(intent === "plan" ? undefined : "plan");
              return;
            }
            // Keep Return available for newlines on an on-screen keyboard.
            if (e.key === "Enter" && !e.shiftKey && !e.altKey &&
                (e.metaKey || e.ctrlKey || !matchMedia("(pointer: coarse)").matches)) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <input hidden type="file" ref={imagePicker} multiple accept="image/png,image/jpeg,image/webp,image/gif" onChange={e => {
          void attach(Array.from(e.target.files || []));
          e.target.value = "";
        }} />
        <div ref={toolbar} className="composer-toolbar" data-testid="composer-input-toolbar">
          {popup === "attachments" && <div className="composer-popup" role="group" aria-label={zh ? "附加文件" : "Attach file"}>
            <button disabled={uploading} onClick={pickImage}><IconImageIcon className="icon" />{imageTitle}</button>
            <button onClick={() => { setPopup(undefined); openFiles(); }}>
              <IconAt className="icon" />{zh ? "引用项目文件" : "Reference file"}</button>
            <button onClick={() => { setPopup(undefined); openKnowledge(); }}>
              <IconBook className="icon" />{zh ? "引用知识库" : "Reference knowledge base"}</button>
            {!showEngine && engine.trigger}
            <button onClick={() => toggle("mode")}><ModeIcon className="icon" />{modeTitle}</button>
            {!showHelp && <button onClick={() => toggle("help")}>
              <IconCircleHelp className="icon" />{helpTitle}</button>}
          </div>}
          {engine.panel}
          {popup === "mode" && <div className="composer-popup" role="group" aria-label={modeTitle}>
            {([undefined, "chat", "plan", "execute"] as const).map(id =>
              <button key={id || "auto"} aria-pressed={intent === id} onClick={() => selectMode(id)}>
                {id ? modeLabel[id] : (zh ? "自动" : "Auto")}
                {intent === id && <IconCheck className="icon" />}
              </button>)}
          </div>}
          {popup === "help" && <div className="composer-popup composer-help" id="main-onboarding-panel">
            <div className="composer-picker-title">{zh ? "MAIN 使用指南" : "MAIN QUICK GUIDE"}
              <button {...iconLabel(zh ? "关闭指南" : "Close guide")} onClick={() => setPopup(undefined)}><IconClose className="icon" /></button>
            </div>
            <p><IconPlus className="icon" />{zh ? "添加图片，也可以直接粘贴。" : "Attach images or paste them into your message."}</p>
            {project && <>
              <p><IconNote className="icon" />{zh ? "输入 /计划 或按 Shift + Tab 起草计划。生成后，点顶部「计划」查看详情。" : "Use /plan or Shift + Tab to draft a plan. Open Plan in the title bar to see it."}</p>
              <p><IconSubagent className="icon" />{zh ? "子智能体可辅助检查。输入 /协作 可让主会话安排多个会话执行任务，本批暂时停用子智能体。" : "Use subagents for reviews. /collaborate lets this session coordinate a batch and suspends subagents for that batch."}</p>
              <p><IconAt className="icon" />{zh ? "输入 @ 引用项目文件，输入 # 引用知识库。" : "Type @ to reference project files or # to select a knowledge base."}</p>
            </>}
            <p><IconZap className="icon" />{zh ? "执行时，用闪电图标发送文字引导当前任务，用箭头排队。" : "During a run, use the bolt to guide with text or the arrow to queue."}</p>
          </div>}
          <div className="compose-controls">
            {snapshot.usage && <ComposerUsage usage={snapshot.usage} modelId={draft.modelId} text={draft.text} imageCount={draft.images.length}
              zh={zh} open={popup === "usage"} toggle={() => toggle("usage")} />}
            <button ref={addButton} className="panel-tab-icon-button" disabled={!sessionTarget || uploading}
              {...iconLabel(project ? (zh ? "附加文件" : "Attach file") : imageTitle)}
              aria-expanded={project ? popup === "attachments" : undefined}
              onClick={project ? () => toggle("attachments") : pickImage}><IconPlus className="icon" /></button>
            <button className="panel-tab-icon-button" data-testid="composer-web-search-toggle"
              disabled={unavailable} aria-pressed={webSearchEnabled} {...iconLabel(zh ? "联网搜索" : "Search web")}
              onClick={() => void togglePreference("webSearchEnabled")}>
              <IconGlobe className="icon" /></button>
            {project && <button className="panel-tab-icon-button" data-testid="composer-subagent-preference-toggle"
              disabled={unavailable || collaborationLocked} aria-pressed={preferSubagents} {...iconLabel(zh ? "子智能体偏好" : "Subagent preference")}
              aria-description={collaborationLocked ? (zh ? "本批结束后可更改子智能体偏好" : "Change delegation after the current run") : undefined}
              onClick={() => void togglePreference("preferSubagents")}>
              <IconSubagent className="icon" closed={!preferSubagents} /></button>}
            <AutoReviewButton snapshot={snapshot} disabled={disabled} send={send}
              open={popup === "permissions"}
              onOpenChange={open => open ? toggle("permissions") : setPopup(previous => previous === "permissions" ? undefined : previous)} />
            {showEngine && engine.trigger}
            {(!project || showHelp) && <button className="panel-tab-icon-button" data-testid="composer-help-button" {...iconLabel(helpTitle)}
              aria-expanded={popup === "help"} aria-controls="main-onboarding-panel" onClick={() => toggle("help")}>
              <IconCircleHelp className="icon" /></button>}
          </div>
          <div className="composer-actions" ref={actions}>
            {draft.intent && !shortcut && <button className="composer-mode" data-testid={"composer-mode-chip-" + draft.intent}
              aria-label={(zh ? "移除" : "Remove ") + modeLabel[draft.intent]} onClick={() => selectMode(undefined)}>
              {modeLabel[draft.intent]}<IconClose className="icon" /></button>}
            <ComposerReasoningButton
              snapshot={snapshot}
              modelId={draft.modelId}
              disabled={disabled}
              open={popup === "reasoning"}
              onOpenChange={open => open ? toggle("reasoning") : setPopup(previous => previous === "reasoning" ? undefined : previous)}
              send={send}
            />
            {isGenerating ? <>
              {canGuide && hasPayload && <button className="composer-guide" data-testid="composer-guidance-button"
                {...iconLabel(zh ? "引导" : "Guide")} disabled={disabledSend} onClick={() => void submit("guide_run")}>
                <IconZap className="icon" /></button>}
              {stopTarget && collaborationText !== null ? <button className="composer-queue" data-testid="enable-collaboration-now"
                disabled={disabled} onClick={() => void submit()}>{zh ? "开启协作" : "Collaborate"}</button> :
                (hasPayload || !stopTarget) && <button className="composer-queue" data-testid="composer-queue-button"
                {...iconLabel(zh ? "排队" : "Queue")} disabled={disabledSend} onClick={() => void submit()}>
                <IconArrowUp className="icon" /></button>}
              {stopTarget && <button className="composer-stop" data-testid="composer-stop-button"
                {...iconLabel(running ? (zh ? "停止整批协作" : "Stop entire batch") : (zh ? "停止运行" : "Stop"))} disabled={disabled}
                onClick={() => void send(commandId => ({ type: "stop_generation", commandId, target: stopTarget }))}>
                <IconStop className="icon" /></button>}
            </> : <button className="composer-send" data-testid="composer-send-button"
              {...iconLabel(zh ? "发送" : "Send")} disabled={disabledSend} onClick={() => void submit()}>
              <IconArrowUp className="icon" /></button>}
          </div>
        </div>
      </div>
    </footer>
  );
}
