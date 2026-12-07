import type { Ref } from "react";
import type { SkillPickerCandidate } from "../lib/skillPicker";
import { IconBook } from "./Icons";

const copyByLanguage = {
  zh: {
    title: "选择技能", list: "MAIN 技能", scope: "本条消息",
    loading: "正在加载可用技能…", error: "无法加载技能，请关闭后重试。",
    noMatch: "没有匹配的技能。", empty: "尚无可用技能。", manage: "管理技能",
    keyboard: "↑↓ 浏览 · Enter 选择 · Esc 关闭", manual: "仅手动",
  },
  en: {
    title: "Choose a Skill", list: "MAIN Skills", scope: "This message",
    loading: "Loading available Skills…", error: "Could not load Skills. Close and retry.",
    noMatch: "No matching Skills.", empty: "No Skills available.", manage: "Manage Skills",
    keyboard: "↑↓ Browse · Enter Select · Esc Close", manual: "Manual only",
  },
};

const sourceNames: Record<string, string> = {
  "内置技能": "Built-in Skill", "自定义规则": "Custom Skill", "技能包": "Skill Package",
  "项目技能": "Project Skill", "本机技能": "Local Skill",
};

export const skillPickerListId = "main-skill-picker-menu";
export const skillPickerOptionId = (index: number) => `main-skill-picker-option-${index}`;

export default function ComposerSkillPicker({
  popupRef, language, query, items, highlighted, loading, loadError,
  onHighlight, onSelect, onManage,
}: {
  popupRef: Ref<HTMLDivElement>;
  language: "zh" | "en";
  query: string;
  items: readonly SkillPickerCandidate[];
  highlighted: number;
  loading: boolean;
  loadError: boolean;
  onHighlight: (index: number) => void;
  onSelect: (candidate: SkillPickerCandidate) => void;
  onManage?: () => void;
}) {
  const copy = copyByLanguage[language];
  return (
    <div ref={popupRef}
      data-testid="skill-picker-menu" className="absolute inset-x-4 bottom-full z-50 mb-2 flex max-h-[min(24rem,55vh)] max-w-[34rem] flex-col overflow-hidden rounded-xl border shadow-xl"
      style={{ background: "var(--surface-1)", borderColor: "var(--surface-border)", color: "var(--surface-text)" }}>
      <div className="flex items-center gap-2 border-b px-3 py-2.5 text-xs" style={{ borderColor: "var(--surface-border)" }}>
        <IconBook className="h-4 w-4" aria-hidden="true" />
        <strong>{copy.title}</strong>
        <span className="ml-auto text-[11px]" style={{ color: "var(--surface-text-muted)" }}>{copy.scope}</span>
      </div>
      {(loading || loadError || items.length === 0) && (
        <p role="status" className="px-3 py-4 text-xs" style={{ color: "var(--surface-text-muted)" }}>
          {loading ? copy.loading : loadError ? copy.error : query ? copy.noMatch : copy.empty}
        </p>
      )}
      <div id={skillPickerListId} role="listbox" aria-label={copy.list} className="min-h-0 overflow-y-auto p-1">
        {!loading && !loadError && items.map((candidate, index) => (
          <button type="button" key={candidate.id} id={skillPickerOptionId(index)} role="option" tabIndex={-1}
            aria-selected={index === highlighted} data-skill-id={candidate.id} title={candidate.entryPath || candidate.name}
            onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => onHighlight(index)} onClick={() => onSelect(candidate)}
            className="block w-full rounded-md px-3 py-2 text-left"
            style={{ background: index === highlighted ? "var(--accent-subtle)" : undefined }}>
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-xs font-semibold" style={{ color: "var(--surface-text-strong)" }}>{candidate.name}</span>
              <span className="text-[11px]" style={{ color: "var(--surface-text-muted)" }}>
                {(language === "en" ? sourceNames[candidate.sourceLabel] : undefined) || candidate.sourceLabel}
                {candidate.packageName ? ` · ${candidate.packageName}` : ""}{candidate.manualOnly ? ` · ${copy.manual}` : ""}
              </span>
            </span>
            {candidate.description && <span className="mt-0.5 line-clamp-2 text-[11px] leading-snug" style={{ color: "var(--surface-text-muted)" }}>{candidate.description}</span>}
          </button>
        ))}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-[11px]"
        style={{ borderColor: "var(--surface-border)", color: "var(--surface-text-muted)" }}>
        <span>{copy.keyboard}</span>
        {onManage && <button type="button" onClick={onManage} className="shrink-0 rounded-md px-2 py-1 font-semibold hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          style={{ color: "var(--surface-text)" }}>{copy.manage}</button>}
      </div>
    </div>
  );
}
