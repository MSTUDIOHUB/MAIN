import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  IconArrowUp, IconAt, IconCanvas, IconCircleHelp, IconClose, IconGlobe,
  IconNote, IconPlus, IconStop, IconSubagent, IconTool, IconZap,
} from "../../src/components/Icons";
import { ComposerAddActions, ComposerModeActions, type ComposerTaskMode } from "../../src/components/ComposerAddActions";
import { decodeSkillDraft, encodeSkillDraft, type SkillMention } from "../../src/lib/skillMentions";
import { CollaborationNotices } from "./SessionCollaboration";
import { parseMainIntentShortcut } from "../../src/lib/runIntent";
import { parseGrillMeCommand } from "../../src/lib/grillMe";
import { hasVisualizePrefix, withVisualizePrefix } from "../../src/lib/visualizeCommand";
import { useEngineManual } from "./EngineManual";
import { AutoReviewButton } from "./AutoReviewButton";
import { ComposerReasoningButton } from "./ComposerReasoningButton";
import { composerCommandPrefix, useComposerPicker, type Request } from "./ComposerPicker";
import { ComposerUsage } from "./ComposerUsage";
import { iconLabel } from "./iconLabel";
import { randomCommandId } from "./crypto";
import type { RemoteAppPhoneToDesktop, RemoteComposerPreferences, RemoteSnapshotPayload } from "./protocol";
import { ownerKey, type SendAction } from "./useRemoteSession";
import "./composer.css";

interface Draft {
  text: string;
  modelId?: string;
  intent?: ComposerTaskMode;
  // Hosts predating shared toggles only accept per-message overrides.
  localPreferences?: Partial<RemoteComposerPreferences>;
  preferencesEdited?: boolean;
  knowledge: { kbId: string; indexRevision: string; name: string }[];
  skills: SkillMention[];
  files: string[];
  images: string[];
}

const blank: Draft = { text: "", files: [], images: [], knowledge: [], skills: [] };
const mergeSkills = (previous: SkillMention[], added: SkillMention[]) =>
  [...new Map([...previous, ...added].map(skill => [skill.reference, skill])).values()];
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
  const clearSubmitted = () => {
    setValues(current => {
      const latest = current[key];
      if (latest === draft) return { ...current, [key]: {
        ...blank, modelId: draft.modelId, localPreferences: draft.localPreferences,
      } };
      // A delayed receipt only consumes the original chips, even if the user
      // already selected another skill or re-added the same one.
      if (!latest || !draft.skills.length) return current;
      const skills = latest.skills.filter(skill => !draft.skills.includes(skill));
      return { ...current, [key]: { ...latest, skills } };
    });
  };
  const reference = (path: string) => edit(prev => ({ files: [...new Set([...prev.files, path])] }));
  const addKnowledge = (kbId: string, indexRevision: string, name: string) => edit(prev => ({
    knowledge: [...prev.knowledge.filter(item => item.kbId !== kbId), { kbId, indexRevision, name }],
  }));
  const reuse = (message: string) => {
    const { text, skills } = decodeSkillDraft(message);
    edit(prev => ({
      text: [prev.text, text].filter(Boolean).join("\n"),
      skills: mergeSkills(prev.skills, skills),
    }));
  };
  return { draft, edit, clearSubmitted, reference, addKnowledge, reuse };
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
  const { draft, edit, clearSubmitted } = values;
  const { sessionTarget, stopTarget, guidanceTarget, isGenerating } = snapshot;
  const owner = ownerKey(sessionTarget);
  const zh = snapshot.language === "zh";
  const project = !snapshot.workspace.global;
  const collaboration = project ? snapshot.sessions.find(s => s.active)?.collaboration : undefined;
  const { toolbar, actions, showEngine, showHelp } = useToolbar(!!snapshot.usage);
  const shell = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const compositionEnd = useRef(0);
  const [composingCommand, setComposingCommand] = useState(false);
  const commandPrefix = composingCommand ? "" : composerCommandPrefix(draft.text, project);
  const visualize = hasVisualizePrefix(commandPrefix);
  const editorInput = draft.text.slice(commandPrefix.length);
  const withCommand = (body: string) => visualize ? withVisualizePrefix(commandPrefix, body) : commandPrefix + body;
  const imagePicker = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [uploading, setUploading] = useState(false);
  const [popup, setPopup] = useState<Popup>();
  const picker = useComposerPicker(snapshot, request, input, !!commandPrefix, (choice, body) => {
    const text = withCommand(body);
    if (choice.type === "skill") return edit(prev => ({ text, skills: mergeSkills(prev.skills, [choice.skill]) }));
    if (choice.type === "file") values.reference(choice.path);
    if (choice.type === "knowledge") values.addKnowledge(choice.kbId, choice.indexRevision, choice.name);
    if (choice.type === "interview" && draft.intent !== "plan") edit({ text, intent: undefined });
    else edit(choice.type === "plan" ? { text, intent: "plan" } : { text });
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
  useLayoutEffect(() => resizeTextarea(input.current!), [editorInput, owner, zh]);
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
  const hasAttachments = draft.files.length + draft.images.length + draft.knowledge.length + draft.skills.length > 0;
  const shortcut = project ? parseMainIntentShortcut(draft.text) : null;
  const intent = shortcut?.intent === "plan" ? "plan" : draft.intent;
  const text = (shortcut?.intent === "plan" ? shortcut.rest : draft.text).trim();
  const interview = project && parseGrillMeCommand(text);
  const hasPayload = !!(visualize ? editorInput.trim() : text) || hasAttachments;
  const shared = snapshot.composerPreferences;
  const preferences = shared === undefined ? draft.localPreferences : shared;
  const webSearchEnabled = preferences?.webSearchEnabled === true;
  const preferSubagents = project && preferences?.preferSubagents === true;
  const unavailable = !sessionTarget || shared === null || (!!shared && disabled);
  const subagentPreferenceLocked = !!shared && (isGenerating || snapshot.agentStatus === "running");
  async function togglePreference(preference: keyof RemoteComposerPreferences) {
    if (unavailable || !sessionTarget || (preference === "preferSubagents" && subagentPreferenceLocked)) return;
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
  const canGuide = isGenerating && snapshot.canGuide && guidanceTarget && !hasAttachments &&
    !draft.modelId && !intent && !interview && !(draft.preferencesEdited && (webSearchEnabled || preferSubagents));
  const disabledSend = disabled || !sessionTarget || uploading || !hasPayload;

  async function submit(action: Submission["type"] = "send_instruction") {
    if (disabledSend || !sessionTarget || (action === "guide_run" && !canGuide)) return;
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
            text: encodeSkillDraft(text, draft.skills), mode: isGenerating ? "queue" : "send", modelId: draft.modelId,
            explicitIntent: intent, images: draft.images, contextMentions: draft.files, attachedFiles: [],
            webSearchEnabled, preferSubagents,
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
      clearSubmitted();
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
  const addTitle = zh ? "附加文件" : "Attach file";
  const placeholder = !sessionTarget ? (zh ? "请选择或新建会话" : "Choose or create a session")
    : !project ? (zh ? "输入需求，$ 选技能…" : "Message, $ for skills…")
    : (zh ? "输入需求，/ 选指令，$ 选技能，# 选资料…" : "Message, / shortcuts, $ skills, # references…");
  const selectMode = (next: Draft["intent"]) => {
    edit({ intent: next, ...(shortcut?.intent === "plan" ? { text: shortcut.rest } : {}) });
    setPopup(undefined);
    closePicker();
    input.current?.focus();
  };
  const modeChips = [
    draft.intent && !shortcut && {
      id: draft.intent, label: modeLabel[draft.intent], remove: () => selectMode(undefined),
    },
    commandPrefix && {
      id: visualize ? "visualize" : "grill",
      label: visualize ? (zh ? "可视化" : "Visualize") : (zh ? "询问" : "Ask"),
      remove: () => {
        edit({ text: editorInput });
        setPopup(undefined);
        closePicker();
        input.current?.focus();
      },
    },
  ];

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
          send={send} target={sessionTarget} preferSubagents={preferSubagents}/>}
        {hasAttachments && <div className="composer-chips">
          {draft.skills.map(skill => <button key={skill.reference} data-testid="skill-selection-chip"
            aria-label={(zh ? "移除技能 " : "Remove Skill ") + skill.name}
            onClick={() => edit({ skills: draft.skills.filter(s => s.reference !== skill.reference) })}>
            <span>${skill.name}</span><IconClose className="icon" /></button>)}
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
          value={editorInput} onPaste={paste}
          onPointerDown={() => { setPopup(undefined); closePicker(); }}
          onChange={e => {
            setPopup(undefined);
            edit({ text: withCommand(e.target.value) });
            picker.update(e.currentTarget);
          }}
          onCompositionStart={() => setComposingCommand(!commandPrefix)}
          onCompositionEnd={() => { setComposingCommand(false); compositionEnd.current = Date.now(); }}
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
          {popup === "attachments" && <div className="composer-popup" role="group" aria-label={addTitle}>
            <ComposerAddActions zh={zh} project={project} imagesOnly onChoose={action => {
              setPopup(undefined);
              if (action === "attach") imagePicker.current?.click();
              if (action === "skill") picker.openSkills();
              if (action === "file") openFiles();
              if (action === "knowledge") openKnowledge();
              if (action === "mode") setPopup("mode");
            }} />
            {project && !showEngine && engine.trigger}
            {project && !showHelp && <button onClick={() => toggle("help")}>
              <IconCircleHelp className="icon" />{helpTitle}</button>}
          </div>}
          {engine.panel}
          {popup === "mode" && <div className="composer-popup" role="group" aria-label={modeTitle}>
            <ComposerModeActions zh={zh} selected={intent} onChoose={selectMode} />
          </div>}
          {popup === "help" && <div className="composer-popup composer-help" id="main-onboarding-panel">
            <div className="composer-picker-title">{zh ? "MAIN 使用指南" : "MAIN QUICK GUIDE"}
              <button {...iconLabel(zh ? "关闭指南" : "Close guide")} onClick={() => setPopup(undefined)}><IconClose className="icon" /></button>
            </div>
            <p><IconPlus className="icon" />{zh ? "添加图片，也可以直接粘贴。" : "Attach images or paste them into your message."}</p>
            <p><IconTool className="icon" />{zh ? "输入 $ 或点「＋ → 选择技能」，为这条消息添加技能。" : "Type $ or tap + → Choose a Skill to attach skills to this message."}</p>
            <p><IconCanvas className="icon" />{zh ? "在开头输入 /可视化，生成可交互的图表或演示。" : "Start with /visualize to generate an interactive chart or demo."}</p>
            {project && <>
              <p><IconNote className="icon" />{zh ? "输入 /计划 或按 Shift + Tab 起草计划。生成后，点顶部「计划」查看详情。" : "Use /plan or Shift + Tab to draft a plan. Open Plan in the title bar to see it."}</p>
              <p><IconSubagent className="icon" />{zh ? "开启子智能体后，MAIN 根据任务范围和可用容量分派独立工作，主智能体负责整合与验证。" : "Enable subagents to distribute independent work according to scope and available capacity. The main agent integrates and verifies the results."}</p>
              <p><IconAt className="icon" />{zh ? "输入 @ 引用项目文件，输入 # 引用知识库。" : "Type @ to reference project files or # to select a knowledge base."}</p>
            </>}
            <p><IconZap className="icon" />{zh ? "执行时，用闪电图标发送文字引导当前任务，用箭头排队。" : "During a run, use the bolt to guide with text or the arrow to queue."}</p>
          </div>}
          <div className="compose-controls">
            {snapshot.usage && <ComposerUsage usage={snapshot.usage} modelId={draft.modelId} text={draft.text} imageCount={draft.images.length}
              zh={zh} open={popup === "usage"} toggle={() => toggle("usage")} />}
            <button ref={addButton} className="panel-tab-icon-button" disabled={!sessionTarget || uploading}
              {...iconLabel(addTitle)} aria-expanded={popup === "attachments"}
              onClick={() => toggle("attachments")}><IconPlus className="icon" /></button>
            <button className="panel-tab-icon-button" data-testid="composer-web-search-toggle"
              disabled={unavailable} aria-pressed={webSearchEnabled} {...iconLabel(zh ? "联网搜索" : "Search web")}
              onClick={() => void togglePreference("webSearchEnabled")}>
              <IconGlobe className="icon" /></button>
            {project && <button className="panel-tab-icon-button" data-testid="composer-subagent-preference-toggle"
              disabled={unavailable || subagentPreferenceLocked} aria-pressed={preferSubagents} {...iconLabel(zh ? "子智能体偏好" : "Subagent preference")}
              aria-description={subagentPreferenceLocked ? (zh ? "本轮结束后可更改子智能体偏好" : "Change delegation after the current run") : undefined}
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
            {modeChips.map(chip => chip && <button key={chip.id} className="composer-mode" data-testid={"composer-mode-chip-" + chip.id}
              aria-label={(zh ? "移除" : "Remove ") + chip.label} onClick={chip.remove}>
              {chip.label}<IconClose className="icon" /></button>)}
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
              {(hasPayload || !stopTarget) && <button className="composer-queue" data-testid="composer-queue-button"
                {...iconLabel(zh ? "排队" : "Queue")} disabled={disabledSend} onClick={() => void submit()}>
                <IconArrowUp className="icon" /></button>}
              {stopTarget && <button className="composer-stop" data-testid="composer-stop-button"
                {...iconLabel(zh ? "停止运行" : "Stop")} disabled={disabled}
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
