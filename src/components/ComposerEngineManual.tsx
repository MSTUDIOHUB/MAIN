import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { getWorkspaceEngineManualBinding, setWorkspaceEngineManualBinding } from "../lib/engineManualBinding";
import { engineManualFamilyId, engineManualPresetId, engineManualVersion, getEngineManualDetails, isEngineManualIndexed } from "../lib/engineManualDetails";
import type { EngineManualFamilyId, EngineManualPresetId } from "../lib/engineManualSkills";
import { knowledgeBootstrapPreset, knowledgeListBases, knowledgeListPresets, type EngineManualPreset, type KnowledgeBase } from "../lib/ipc";
import { useAppStore } from "../store/useAppStore";
import { IconChevronDown, IconCode, IconCheck, IconRefresh } from "./Icons";

const labels = {
  zh: {
    title: "引擎 API", scope: "用于当前工作区", noWorkspace: "打开工作区后可选择引擎 API", loading: "正在加载手册…",
    empty: "暂无可用的引擎手册。", unavailable: "无法读取引擎手册，请重试。", retry: "重试", download: "获取并关联",
    downloading: "正在获取索引…", noIndex: "未获取到可搜索的索引，请重试。", saveFailed: "无法保存引擎手册关联。",
    selected: "已关联", disconnect: "解除关联", rolling: "滚动文档",
  },
  en: {
    title: "Engine API", scope: "Use in this workspace", noWorkspace: "Open a workspace to choose an engine API", loading: "Loading manuals…",
    empty: "No engine manuals are available.", unavailable: "Couldn't load engine manuals. Try again.", retry: "Retry", download: "Download and link",
    downloading: "Downloading index…", noIndex: "Couldn't get a searchable index. Try again.", saveFailed: "Couldn't save the engine manual selection.",
    selected: "Linked", disconnect: "Disconnect", rolling: "Rolling docs",
  },
};

type ManualChoice = { id: EngineManualPresetId; preset: EngineManualPreset; version: string | null };

export default function ComposerEngineManual({ workspace, language, onOpen }: {
  workspace?: string | null;
  language: "zh" | "en";
  onOpen: () => void;
}) {
  const copy = labels[language];
  const headingId = useId();
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const downloadRef = useRef(false);
  const upsertBase = useAppStore((state) => state.upsertKnowledgeBase);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<{ presets: EngineManualPreset[]; bases: KnowledgeBase[] } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [downloadingId, setDownloadingId] = useState<EngineManualPresetId | null>(null);
  const selected = getWorkspaceEngineManualBinding(workspace);
  const selectedFamily = selected ? engineManualFamilyId(selected) : null;
  const selectedDetails = selected ? getEngineManualDetails(selected) : undefined;
  const selectedVersion = selected ? engineManualVersion(selected) : null;
  const selectedEngineName = selectedFamily === "unity6" ? "Unity" : selectedDetails?.[language];
  const selectedName = selectedVersion ? `${selectedEngineName} ${selectedVersion}` : selectedEngineName;
  const active = open || selected !== null;
  const groups = new Map<EngineManualFamilyId, ManualChoice[]>();
  for (const preset of catalog?.presets ?? []) {
    const id = engineManualPresetId(preset.presetId);
    const family = engineManualFamilyId(preset.presetId);
    if (!id || !family) continue;
    const choices = groups.get(family) ?? [];
    choices.push({ id, preset, version: engineManualVersion(id) });
    groups.set(family, choices);
  }

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let current = true;
    Promise.all([knowledgeListPresets(), knowledgeListBases()]).then(([presets, bases]) => {
      if (current) setCatalog({ presets, bases });
    }).catch(() => {
      if (current) setLoadError(true);
    });
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      current = false;
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, retry]);

  function dismiss(focusTrigger: boolean) {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  }

  function handleEscape(event: KeyboardEvent) {
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    dismiss(true);
  }

  function handleBlur(event: FocusEvent) {
    const next = event.relatedTarget;
    if (next && !panelRef.current?.contains(next) && !triggerRef.current?.contains(next)) dismiss(false);
  }

  function saveSelection(presetId: EngineManualPresetId | null) {
    if (!workspace || !mountedRef.current) return;
    try {
      setWorkspaceEngineManualBinding(workspace, presetId);
      dismiss(!!panelRef.current && (document.activeElement === document.body || panelRef.current.contains(document.activeElement)));
    } catch {
      setError(copy.saveFailed);
    }
  }

  async function choose(presetId: EngineManualPresetId, indexed: boolean) {
    if (!workspace || downloadRef.current) return;
    setError("");
    if (indexed) {
      saveSelection(presetId);
      return;
    }

    downloadRef.current = true;
    setDownloadingId(presetId);
    try {
      const base = await knowledgeBootstrapPreset(presetId);
      if (base?.presetId !== presetId || !isEngineManualIndexed(base)) {
        if (mountedRef.current) setError(copy.noIndex);
        return;
      }
      if (!mountedRef.current) return;
      upsertBase(base);
      saveSelection(presetId);
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : copy.noIndex);
    } finally {
      downloadRef.current = false;
      if (mountedRef.current) setDownloadingId(null);
    }
  }

  function renderManualChoice({ id, preset, version: exactVersion }: ManualChoice, grouped = false) {
    const details = getEngineManualDetails(id);
    const indexed = catalog?.bases.some((base) => base.presetId === id && isEngineManualIndexed(base)) ?? false;
    const isSelected = id === selected;
    const isDownloading = id === downloadingId;
    const version = preset.documentationVersion?.toLowerCase().includes("rolling") ? copy.rolling : preset.documentationVersion;
    const channel = preset.releaseChannel?.trim();
    const releaseChannel = channel?.toLowerCase() === "lts" ? "LTS" : channel;
    const subtitle = [grouped ? null : version, releaseChannel].filter(Boolean).join(" · ");
    const title = grouped ? exactVersion ?? version ?? preset.name : details?.[language] ?? preset.name;

    return (
      <button
        key={id}
        type="button"
        data-testid={`composer-engine-api-${id}`}
        aria-pressed={isSelected}
        disabled={downloadingId !== null}
        onClick={() => void choose(id, indexed)}
        className={`flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-offset-[-2px] transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:cursor-wait ${isSelected ? "bg-[var(--accent-subtle)] text-[var(--surface-text-strong)]" : "hover:bg-[var(--surface-3)]"} ${grouped ? "pl-10" : ""}`}
      >
        {!grouped && details && <img className="h-5 w-5 shrink-0 object-contain" src={details.logo} alt="" draggable={false} />}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{title}</span>
          {subtitle && <span className="block text-[10px] leading-tight text-[var(--surface-text-muted)]">{subtitle}</span>}
        </span>
        {isDownloading ? <><IconRefresh className="h-3.5 w-3.5 motion-safe:animate-spin" aria-hidden="true" /><span className="sr-only" role="status">{copy.downloading}</span></>
          : indexed && isSelected ? <><IconCheck className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" /><span className="sr-only">{copy.selected}</span></>
          : !indexed ? <span className="text-[10px] text-[var(--surface-text-muted)]">{copy.download}</span> : null}
      </button>
    );
  }

  const triggerTitle = !workspace ? copy.noWorkspace : selectedName ? `${copy.title} · ${selectedName}` : copy.title;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-engine-api-trigger"
        data-engine-preset={selected ?? undefined}
        onClick={() => {
          if (open) { dismiss(false); return; }
          setLoadError(false);
          setError("");
          setCatalog(null);
          setOpen(true);
          onOpen();
        }}
        onKeyDown={handleEscape}
        disabled={!workspace}
        className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150 ${active ? "is-active" : ""}`}
        title={triggerTitle}
        aria-label={copy.title}
        aria-description={triggerTitle !== copy.title ? triggerTitle : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
      >
        {selectedDetails ? (
          <img src={selectedDetails.logo} alt="" draggable={false} className="h-4 w-4 object-contain" />
        ) : <IconCode className="h-4 w-4" aria-hidden="true" />}
      </button>
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          data-testid="composer-engine-api-panel"
          role="dialog"
          aria-labelledby={headingId}
          tabIndex={-1}
          onKeyDown={handleEscape}
          onBlur={handleBlur}
          className="absolute bottom-[calc(100%+10px)] left-0 z-50 w-[min(17rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] text-[var(--surface-text)] shadow-2xl outline-none"
        >
          <div className="flex items-baseline justify-between gap-2 border-b border-[var(--surface-border)] px-3 py-2.5">
            <span id={headingId} className="text-[12px] font-semibold">{copy.title}</span>
            <span className="text-[11px] text-[var(--surface-text-muted)]">{copy.scope}</span>
          </div>
          <div className="max-h-[50vh] overflow-y-auto p-1.5" aria-busy={!loadError && !catalog}>
            {loadError ? (
              <div className="flex items-baseline gap-2 px-2 py-2 text-xs" role="status">
                <span>{copy.unavailable}</span>
                <button type="button" className="shrink-0 underline" onClick={() => { setLoadError(false); setRetry((value) => value + 1); }}>{copy.retry}</button>
              </div>
            ) : !catalog ? <p className="px-2 py-2 text-xs text-[var(--surface-text-muted)]" role="status">{copy.loading}</p>
              : groups.size === 0 ? <p className="px-2 py-2 text-xs text-[var(--surface-text-muted)]">{copy.empty}</p>
              : Array.from(groups, ([family, choices]) => {
                if (choices.length === 1) return renderManualChoice(choices[0]);
                const details = getEngineManualDetails(family);
                const name = family === "unity6" ? "Unity" : details?.[language] ?? family;
                const slug = family === "unity6" ? "unity" : family;
                choices.sort((left, right) => (right.version ?? "").localeCompare(left.version ?? "", "en", { numeric: true }));
                return (
                  <details key={family} name={panelId} open={family === (selectedFamily ?? "unity6")} data-testid={`composer-engine-api-${slug}-versions`} className="group mb-1 border-b border-[var(--surface-border)] pb-1">
                    <summary className="flex cursor-pointer list-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
                      {details && <img className="h-5 w-5 shrink-0 object-contain" src={details.logo} alt="" draggable={false} />}
                      <span className="flex-1">{name}</span>
                      <IconChevronDown className="h-3.5 w-3.5 shrink-0 -rotate-90 text-[var(--surface-text-muted)] group-open:rotate-0" aria-hidden="true" />
                    </summary>
                    {choices.map((choice) => renderManualChoice(choice, true))}
                  </details>
                );
              })}
            {error && <p className="px-2 py-2 text-xs text-[var(--surface-text)]" role="alert">{error}</p>}
          </div>
          {selected && (
            <div className="border-t border-[var(--surface-border)] p-1.5">
              <button
                type="button"
                data-testid="composer-engine-api-disconnect"
                disabled={downloadingId !== null}
                onClick={() => saveSelection(null)}
                className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                {copy.disconnect}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
