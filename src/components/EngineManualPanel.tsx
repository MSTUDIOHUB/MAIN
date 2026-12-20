import { useId, type FocusEventHandler, type KeyboardEventHandler, type Ref } from "react";
import {
  engineManualFamilyId, engineManualPresetId, engineManualVersion, getEngineManualDetails,
  type EngineManualFamilyId, type EngineManualPresetId,
} from "../lib/engineManualDetails";
import { IconChevronDown, IconCheck, IconDownload, IconRefresh } from "./Icons";
import ToggleSwitch from "./ToggleSwitch";

export const engineManualLabels = {
  zh: {
    title: "引擎 API", scope: "用于当前工作区", noWorkspace: "打开工作区后可选择引擎 API", loading: "正在加载手册…",
    empty: "暂无可用的引擎手册。", unavailable: "无法读取引擎手册，请重试。", retry: "重试", download: "获取并关联",
    downloading: "正在获取索引…", noIndex: "未获取到可搜索的索引，请重试。", saveFailed: "无法保存引擎手册关联。",
    selected: "已关联", rolling: "滚动文档", versions: (count: number) => `${count} 个版本`,
  },
  en: {
    title: "Engine API", scope: "Use in this workspace", noWorkspace: "Open a workspace to choose an engine API", loading: "Loading manuals…",
    empty: "No engine manuals are available.", unavailable: "Couldn't load engine manuals. Try again.", retry: "Retry", download: "Download and link",
    downloading: "Downloading index…", noIndex: "Couldn't get a searchable index. Try again.", saveFailed: "Couldn't save the engine manual selection.",
    selected: "Linked", rolling: "Rolling docs", versions: (count: number) => `${count} versions`,
  },
};

export interface EngineManualOption {
  presetId: string;
  name: string;
  documentationVersion?: string | null;
  releaseChannel?: string | null;
  indexed: boolean;
}

type ManualChoice = { id: EngineManualPresetId; preset: EngineManualOption; version: string | null };

const rowStyle = "flex w-full items-center gap-2.5 rounded-lg pr-2.5 text-left font-medium transition-colors hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] outline-offset-[-2px]";
const engineStyle = `${rowStyle} h-10 pl-2.5 text-[13px]`;
const selectedStyle = "bg-[var(--accent-subtle)] text-[var(--surface-text-strong)]";
const metaStyle = "shrink-0 text-[11px] font-normal tabular-nums text-[var(--surface-text-muted)]";

function engineName(id: EngineManualPresetId, language: "zh" | "en") {
  return engineManualFamilyId(id) === "unity6" ? "Unity" : getEngineManualDetails(id)?.[language] ?? id;
}

export function engineManualName(id: EngineManualPresetId, language: "zh" | "en") {
  return [engineName(id, language), engineManualVersion(id)].filter(Boolean).join(" ");
}

interface EngineManualPanelProps {
  panelId: string;
  panelRef: Ref<HTMLDivElement>;
  language: "zh" | "en";
  selected: EngineManualPresetId | null;
  paused: EngineManualPresetId | null;
  presets?: EngineManualOption[];
  downloadingId: EngineManualPresetId | null;
  busy: boolean;
  loadError: boolean;
  error: string;
  onRetry: () => void;
  onSelect: (id: EngineManualPresetId | null, source: "row" | "switch") => void;
  onKeyDown: KeyboardEventHandler;
  onBlur?: FocusEventHandler;
}

// Desktop and phone use the same manual catalog view. Each supplies its
// transport and owns the binding acknowledgement and focus lifecycle.
export function EngineManualPanel({
  panelId, panelRef, language, selected, paused, presets, downloadingId, busy, error, loadError,
  onRetry, onSelect, onKeyDown, onBlur,
}: EngineManualPanelProps) {
  const copy = engineManualLabels[language];
  const headingId = useId();
  const saved = selected ?? paused;
  const savedVersion = saved ? engineManualVersion(saved) : null;
  const savedName = saved ? engineManualName(saved, language) : "";
  const groups = new Map<EngineManualFamilyId, ManualChoice[]>();
  for (const preset of presets ?? []) {
    const id = engineManualPresetId(preset.presetId);
    const family = engineManualFamilyId(preset.presetId);
    if (!id || !family) continue;
    const choices = groups.get(family) ?? [];
    choices.push({ id, preset, version: engineManualVersion(id) });
    groups.set(family, choices);
  }

  function renderManualChoice({ id, preset, version: exactVersion }: ManualChoice, grouped = false) {
    const details = getEngineManualDetails(id);
    const indexed = preset.indexed;
    const isSelected = id === selected;
    const isDownloading = id === downloadingId;
    const version = exactVersion ?? (preset.documentationVersion?.toLowerCase().includes("rolling") ? copy.rolling : preset.documentationVersion);
    const channel = preset.releaseChannel?.trim();
    const releaseChannel = channel?.toLowerCase() === "lts" ? "LTS" : channel;
    const subtitle = [grouped ? null : version, releaseChannel].filter(Boolean).join(" · ");
    const title = grouped ? version ?? preset.name : engineName(id, language);

    return (
      <button
        key={id}
        type="button"
        data-testid={`composer-engine-api-${id}`}
        aria-pressed={isSelected}
        disabled={busy}
        title={!indexed ? copy.download : undefined}
        onClick={() => onSelect(id, "row")}
        className={`${grouped ? `${rowStyle} h-8 pl-10 text-xs tabular-nums` : engineStyle} disabled:cursor-wait ${isSelected ? selectedStyle : ""}`}
      >
        {!grouped && details && <img className="h-5 w-5 shrink-0 object-contain" src={details.logo} alt="" draggable={false} />}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {subtitle && <span className={metaStyle}>{subtitle}</span>}
        <span className="flex size-4 shrink-0 items-center justify-center text-[var(--surface-text-muted)]">
          {isDownloading ? <><IconRefresh className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" /><span className="sr-only" role="status">{copy.downloading}</span></>
            : !indexed ? <><IconDownload className="h-4 w-4" aria-hidden="true" /><span className="sr-only">{copy.download}</span></>
            : isSelected ? <><IconCheck className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" /><span className="sr-only">{copy.selected}</span></> : null}
        </span>
      </button>
    );
  }

  return (
    <div
      ref={panelRef}
      id={panelId}
      data-testid="composer-engine-api-panel"
      role="dialog"
      aria-labelledby={headingId}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      className="engine-manual-panel absolute bottom-[calc(100%+10px)] left-0 z-50 w-[min(18rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] text-[var(--surface-text)] shadow-2xl outline-none"
    >
      <div className="engine-manual-heading flex h-11 items-center gap-2 px-4 pt-1">
        <span id={headingId} className="mr-auto shrink-0 text-[13px] font-semibold text-[var(--surface-text-strong)]">{copy.title}</span>
        <span className="truncate text-[11px] text-[var(--surface-text-muted)]">{saved && !selected ? savedName : copy.scope}</span>
        {saved && (
          <ToggleSwitch
            data-testid="composer-engine-api-toggle"
            aria-labelledby={headingId}
            aria-description={`${copy.scope} · ${savedName}`}
            title={savedName}
            checked={selected !== null}
            disabled={busy || (!selected && !presets?.some((preset) => preset.presetId === saved))}
            onCheckedChange={enabled => onSelect(enabled ? saved : null, "switch")}
          />
        )}
      </div>
      <div className="engine-manual-list max-h-[50vh] space-y-0.5 overflow-y-auto px-1.5 pb-1.5" aria-busy={!loadError && !presets}>
        {loadError ? (
          <div className="flex items-baseline gap-2 px-2 py-2 text-xs" role="status">
            <span>{copy.unavailable}</span>
            <button type="button" className="shrink-0 underline" onClick={onRetry}>{copy.retry}</button>
          </div>
        ) : !presets ? <p className="px-2 py-2 text-xs text-[var(--surface-text-muted)]" role="status">{copy.loading}</p>
          : groups.size === 0 ? <p className="px-2 py-2 text-xs text-[var(--surface-text-muted)]">{copy.empty}</p>
          : Array.from(groups, ([family, choices]) => {
            if (choices.length === 1) return renderManualChoice(choices[0]);
            const details = getEngineManualDetails(family);
            const selectedGroup = choices.some((choice) => choice.id === selected);
            const slug = family === "unity6" ? "unity" : family;
            choices.sort((left, right) => (right.version ?? "").localeCompare(left.version ?? "", "en", { numeric: true }));
            return (
              <details key={family} name={panelId} data-selected={selectedGroup} data-testid={`composer-engine-api-${slug}-versions`} className="group">
                <summary className={`${engineStyle} cursor-pointer list-none [&::-webkit-details-marker]:hidden ${selectedGroup ? `${selectedStyle} group-open:bg-transparent` : ""}`}>
                  {details && <img className="h-5 w-5 shrink-0 object-contain" src={details.logo} alt="" draggable={false} />}
                  <span className="min-w-0 flex-1 truncate">{engineName(family, language)}</span>
                  {selectedGroup && <IconCheck className="h-4 w-4 text-[var(--accent)] group-open:hidden" aria-hidden="true" />}
                  <span className={metaStyle}>{selectedGroup ? savedVersion ?? copy.rolling : copy.versions(choices.length)}</span>
                  <IconChevronDown className="h-4 w-4 -rotate-90 text-[var(--surface-text-muted)] group-open:rotate-0 motion-safe:transition-transform" aria-hidden="true" />
                </summary>
                {choices.map((choice) => renderManualChoice(choice, true))}
              </details>
            );
          })}
        {error && <p className="px-2 py-2 text-xs text-[var(--surface-text)]" role="alert">{error}</p>}
      </div>
    </div>
  );
}
