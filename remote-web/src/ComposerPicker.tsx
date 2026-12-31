import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { IconAt, IconBook, IconCanvas, IconCircleHelp, IconClose, IconFile, IconFolder, IconNote, IconTool } from "../../src/components/Icons";
import { GRILL_ME_COMMAND, GRILL_ME_COMMAND_ALIASES, parseGrillMeCommand } from "../../src/lib/grillMe";
import { applyKnowledgePickerSelection, getKnowledgePickerSession } from "../../src/lib/knowledgePicker";
import { getMainIntentShortcuts } from "../../src/lib/runIntent";
import { filterSkillPickerCandidates, getSkillPickerSession, removeSkillPickerToken, skillSourceLabel, type SkillPickerItem } from "../../src/lib/skillPickerInput";
import type { SkillMention } from "../../src/lib/skillMentions";
import { getVisualizePrefix, VISUALIZE_COMMAND } from "../../src/lib/visualizeCommand";
import type { RemoteSnapshotPayload, RemoteWorkbenchAction, RemoteWorkbenchResult } from "./protocol";

export type Request = (action: RemoteWorkbenchAction) => Promise<RemoteWorkbenchResult>;
type Selection =
  | { type: "plan" }
  | { type: "interview" }
  | { type: "visualize" }
  | { type: "skill"; skill: SkillMention }
  | { type: "file"; path: string }
  | { type: "knowledge"; kbId: string; indexRevision: string; name: string };
type Choice = { label: string; detail?: string; action: Selection | { type: "folder"; path: string } };
type Trigger = { token: "/" | "@" | "#" | "$"; start: number; end: number; query: string; atStart?: boolean; search?: string };

// The phone sends both commands as text. Keep a bare interview alias editable
// until selection or a separator, since /grill also begins /grill-me.
export function composerCommandPrefix(value: string, project: boolean): string {
  const visualize = getVisualizePrefix(value);
  if (visualize || !project) return visualize;
  const interview = parseGrillMeCommand(value);
  if (!interview) return "";
  const end = value.search(/\S/) + interview.command.length;
  return end < value.length ? value.slice(0, end + 1) : "";
}

function triggerAt(text: string, cursor: number): Trigger | undefined {
  const skill = getSkillPickerSession(text, cursor);
  if (skill) return { token: "$", start: skill.anchor, end: cursor, query: skill.query };
  const knowledge = getKnowledgePickerSession(text, cursor);
  if (knowledge) return { token: "#", start: knowledge.anchor, end: cursor, query: knowledge.query };
  const before = text.slice(0, cursor);
  const match = before.match(/(?:^|\s)([@/])([^\s@#]*)$/u);
  if (!match) return;
  const start = cursor - match[2].length - 1;
  return { token: match[1] as Trigger["token"], start, end: cursor, query: match[2], atStart: !before.slice(0, start).trim() };
}

// Only fetch the directory or library the user opened. Filter typed queries locally.
export function useComposerPicker(
  snapshot: RemoteSnapshotPayload, request: Request, input: RefObject<HTMLTextAreaElement | null>,
  prefixSelected: boolean,
  onSelect: (selection: Choice["action"], text: string) => void,
) {
  const { language, workspace } = snapshot;
  const zh = language === "zh";
  const [session, setTrigger] = useState<Trigger & { request: Request }>();
  const trigger = session?.request === request ? session : undefined;
  const [directory, setDirectory] = useState(".");
  const [loaded, setLoaded] = useState<{ entries: Choice[]; skills?: SkillPickerItem[]; error?: string }>();
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  // Restore the caret as the controlled value commits. A deferred frame may
  // run after the user has already selected text for their next edit.
  const pendingCaret = useRef<{ field: HTMLTextAreaElement; value: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (!pending) return;
    pendingCaret.current = null;
    if (input.current === pending.field && pending.field.value === pending.value) {
      pending.field.setSelectionRange(pending.offset, pending.offset);
    }
  });
  const token = trigger?.token;
  const plan = getMainIntentShortcuts(language).find(s => s.intent === "plan");
  const query = (trigger?.search ?? trigger?.query ?? "").toLowerCase();
  const choices: Choice[] = token === "/" ? [] : loaded?.entries.filter(entry => entry.label.toLowerCase().includes(query)) ?? [];
  if (token === "$" && loaded?.skills) {
    for (const item of filterSkillPickerCandidates(loaded.skills, query)) {
      const { name, reference, packageName, manualOnly, description } = item;
      const detail = [skillSourceLabel(item, language), packageName, manualOnly && (zh ? "仅手动" : "Manual only"), description]
        .filter(Boolean).join(" · ");
      choices.push({ label: name, detail, action: { type: "skill", skill: { name, reference } } });
    }
  }
  if (token === "/") {
    if (!workspace.global && plan && [plan.command.slice(1), ...plan.aliases].some(name => name.startsWith(query))) {
      choices.push({ label: plan.command, detail: plan.description, action: { type: "plan" } });
    }
    if (trigger?.atStart && !prefixSelected && !workspace.global && GRILL_ME_COMMAND_ALIASES.some(name => name.slice(1).startsWith(query))) {
      choices.push({ label: GRILL_ME_COMMAND[language], detail: zh ? "先提问，澄清需求" : "Clarify requirements first", action: { type: "interview" } });
    }
    if (trigger?.atStart && !prefixSelected && Object.values(VISUALIZE_COMMAND).some(name => name.slice(1).startsWith(query))) {
      choices.push({ label: VISUALIZE_COMMAND[language], detail: zh ? "在回复中生成交互图表或演示" : "Create an interactive chart or demo in chat",
        action: { type: "visualize" } });
    }
  }
  const open = !!token && (token !== "/" || choices.length > 0);

  useEffect(() => {
    if (token !== "@" && token !== "#" && token !== "$") return;
    let active = true;
    setLoaded(undefined);
    request(token === "@" ? { kind: "list", path: directory } : { kind: token === "$" ? "skillPicker" : "knowledge" }).then(result => {
      if (!active) return;
      const entries: Choice[] = [];
      if (token === "$") {
        if (result.kind !== "skillPicker") throw new Error("不支持的工作台操作");
        setLoaded({ entries, skills: result.entries });
        return;
      } else if (result.kind === "list") {
        for (const f of result.files) {
          const path = directory === "." ? f.name : directory + "/" + f.name;
          entries.push({ label: f.name, action: { type: f.directory ? "folder" : "file", path } });
        }
      } else if (result.kind === "knowledge") {
        for (const kb of result.entries) {
          if (kb.enabled && kb.indexRevision) entries.push({
            label: kb.name, detail: kb.description,
            action: { type: "knowledge", kbId: kb.id, indexRevision: kb.indexRevision, name: kb.name },
          });
        }
      }
      setLoaded({ entries });
    }).catch(error => {
      const message = String(error.message ?? error);
      if (active) setLoaded({ entries: [], error: token === "$" && message === "不支持的工作台操作"
        ? (zh ? "请更新电脑端 MAIN 后再选择技能。" : "Update MAIN on your computer to choose skills.") : message });
    });
    return () => { active = false; };
  }, [token, directory, request, zh]);

  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index, trigger]);

  const close = useCallback(() => {
    setTrigger(undefined);
    setLoaded(undefined);
    setDirectory(".");
  }, []);

  function update(textarea: HTMLTextAreaElement) {
    const { value, selectionStart, selectionEnd } = textarea;
    const hidden = composerCommandPrefix(value, !workspace.global).length;
    const body = value.slice(hidden);
    const caret = Math.max(0, selectionStart - hidden);
    if (hidden) pendingCaret.current = { field: textarea, value: body, offset: caret };
    const next = selectionStart === selectionEnd ? triggerAt(body, caret) : undefined;
    if (!next || (workspace.global && next.token !== "/" && next.token !== "$")) return close();
    if (next.token !== token) setLoaded(undefined);
    if (next.start !== trigger?.start || next.token !== token) setDirectory(".");
    setTrigger({ ...next, request });
    setIndex(0);
  }

  function openSkills() {
    const field = input.current;
    if (!field) return;
    const end = field.selectionStart;
    const typed = end === field.selectionEnd && getSkillPickerSession(field.value, end);
    const query = typed ? typed.query : "";
    setTrigger({ token: "$", start: typed ? typed.anchor : end, end, query, search: query, request });
    setIndex(0);
  }

  function choose(action: Choice["action"]) {
    const field = input.current;
    if (!field || !trigger) return;
    const { start, end, token } = trigger;
    if (action.type === "skill") {
      close();
      const selection = start === end ? { value: field.value, cursor: end }
        : removeSkillPickerToken(field.value, end, { anchor: start, query: trigger.query });
      if (!selection) return;
      pendingCaret.current = { field, value: selection.value, offset: selection.cursor };
      onSelect(action, selection.value);
      field.focus();
      return;
    }
    if (field.value.slice(start, end) !== token + trigger.query) return close();
    const isFolder = action.type === "folder";
    if (isFolder) {
      setDirectory(action.path);
      setLoaded(undefined);
      setIndex(0);
      setTrigger({ ...trigger, query: "", end: start + 1 });
    } else close();
    const command = action.type === "visualize" ? VISUALIZE_COMMAND[language] : action.type === "interview" ? GRILL_ME_COMMAND[language] : "";
    const replacement = isFolder ? "@" : command && command + (/^\s/.test(field.value.slice(end)) ? "" : " ");
    const caret = start + (command ? command.length + 1 : replacement.length);
    const nextValue = token === "#"
      ? applyKnowledgePickerSelection(field.value, end, { anchor: start, query: trigger.query })?.value
      : field.value.slice(0, start) + replacement + field.value.slice(end);
    if (nextValue === undefined) return;
    const hidden = composerCommandPrefix(nextValue, !workspace.global).length;
    pendingCaret.current = { field, value: nextValue.slice(hidden), offset: Math.max(0, caret - hidden) };
    onSelect(action, nextValue);
    field.focus();
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === "Escape") close();
    else if (event.key === "ArrowDown") setIndex(Math.min(index + 1, Math.max(choices.length - 1, 0)));
    else if (event.key === "ArrowUp") setIndex(Math.max(index - 1, 0));
    else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.altKey) {
      if (choices[index]) choose(choices[index].action);
      else if (event.key === "Tab") return false;
    } else return false;
    event.preventDefault();
    return true;
  }

  const Label = token === "@" ? IconAt : token === "#" ? IconBook : token === "$" ? IconTool : IconNote;
  const title = token === "@" ? (directory === "." ? (zh ? "项目文件" : "Project files") : directory)
    : token === "$" ? (zh ? "技能" : "Skills")
    : token === "#" ? (zh ? "知识库" : "Knowledge") : (zh ? "MAIN 快捷入口" : "MAIN Shortcut");
  const search = zh ? "搜索技能" : "Search skills";
  const popup = open && <div className="composer-popup composer-picker">
    <div className="composer-picker-title"><Label className="icon" />
      {trigger?.search !== undefined
        ? <input type="search" aria-label={search} placeholder={search} autoComplete="off" value={trigger.search}
            onKeyDown={keyDown} onChange={e => { setTrigger({ ...trigger, search: e.target.value }); setIndex(0); }} />
        : <span>{title}</span>}
      {token === "$" && <button aria-label={zh ? "关闭技能列表" : "Close skill list"} onClick={close}><IconClose className="icon" /></button>}
    </div>
    <div ref={list} role="listbox" id="composer-picker" aria-label={title}>
      {token === "@" && directory !== "." && <button onClick={() => choose({
        type: "folder", path: directory.split("/").slice(0, -1).join("/") || ".",
      })}><IconFolder className="icon" />{zh ? "上一级" : "Parent folder"}</button>}
      {!choices.length && <p>{loaded?.error || (!loaded ? (zh ? "加载中…" : "Loading…")
        : token === "$" && !loaded.skills?.length ? (zh ? "暂无可用技能，请在电脑端启用技能。" : "Enable skills on your computer first.")
        : (zh ? "无匹配项" : "No matches"))}</p>}
      {choices.map(({ label, detail, action }, i) => {
        const Icon = action.type === "folder" ? IconFolder : action.type === "file" ? IconFile : action.type === "interview" ? IconCircleHelp
          : action.type === "visualize" ? IconCanvas : Label;
        return <button role="option" id={"composer-option-" + i} aria-selected={i === index} key={i}
          onPointerDown={e => { if (e.pointerType === "mouse") e.preventDefault(); }}
          onClick={() => choose(action)}>
          <Icon className="icon" /><span>{label}{detail && <small>{detail}</small>}</span>
        </button>;
      })}
    </div>
  </div>;
  return { popup, update, close, openSkills, keyDown, activeId: open && choices[index] ? "composer-option-" + index : undefined };
}
