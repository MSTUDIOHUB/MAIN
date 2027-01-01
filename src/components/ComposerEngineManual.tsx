import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent } from "react";
import { getPausedWorkspaceEngineManual, getWorkspaceEngineManualBinding, setWorkspaceEngineManualBinding, subscribeWorkspaceEngineManual } from "../lib/engineManualBinding";
import { getEngineManualDetails, isEngineManualIndexed } from "../lib/engineManualDetails";
import type { EngineManualPresetId } from "../lib/engineManualSkills";
import { knowledgeBootstrapPreset, knowledgeListBases, knowledgeListPresets, type EngineManualPreset, type KnowledgeBase } from "../lib/ipc";
import { useAppStore } from "../store/useAppStore";
import { IconCode } from "./Icons";
import { EngineManualPanel, engineManualLabels, engineManualName } from "./EngineManualPanel";

export default function ComposerEngineManual({ workspace, language, onOpen, compactMenu }: {
  workspace?: string | null;
  language: "zh" | "en";
  onOpen: () => void;
  compactMenu?: boolean;
}) {
  const copy = engineManualLabels[language];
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
  const selected = useSyncExternalStore(subscribeWorkspaceEngineManual, () => getWorkspaceEngineManualBinding(workspace));
  const paused = useSyncExternalStore(subscribeWorkspaceEngineManual, () => getPausedWorkspaceEngineManual(workspace));
  const savedName = selected ? engineManualName(selected, language) : "";
  const selectedDetails = selected ? getEngineManualDetails(selected) : undefined;
  const active = open || selected !== null;
  const indexedIds = new Set(catalog?.bases.filter(isEngineManualIndexed).map((base) => base.presetId));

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

  function saveSelection(presetId: EngineManualPresetId | null, source: "row" | "switch") {
    if (!workspace || !mountedRef.current) return;
    try {
      setWorkspaceEngineManualBinding(workspace, presetId);
      setError("");
      if (source === "row") {
        dismiss(!!panelRef.current && (document.activeElement === document.body || panelRef.current.contains(document.activeElement)));
      }
    } catch {
      setError(copy.saveFailed);
    }
  }

  async function choose(presetId: EngineManualPresetId, source: "row" | "switch") {
    if (!workspace || downloadRef.current) return;
    setError("");
    if (indexedIds.has(presetId)) {
      saveSelection(presetId, source);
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
      // A phone can change this workspace during the download.
      if (selected !== getWorkspaceEngineManualBinding(workspace) || paused !== getPausedWorkspaceEngineManual(workspace)) {
        setError(copy.saveFailed);
        return;
      }
      upsertBase(base);
      setCatalog((current) => current && { ...current, bases: [...current.bases, base] });
      saveSelection(presetId, source);
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : copy.noIndex);
    } finally {
      downloadRef.current = false;
      if (mountedRef.current) setDownloadingId(null);
    }
  }

  const triggerTitle = !workspace ? copy.noWorkspace : selected ? `${copy.title} · ${savedName}` : copy.title;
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
        {compactMenu && <>
          <span>{copy.title}</span>
          <small>{savedName || (language === "en" ? "Not linked" : "未关联")}</small>
        </>}
      </button>
      {open && (
        <EngineManualPanel
          {...{ panelRef, panelId, language, selected, paused, downloadingId, loadError, error }}
          presets={catalog?.presets.map(preset => ({ ...preset, indexed: indexedIds.has(preset.presetId) }))}
          busy={downloadingId !== null}
          onRetry={() => { setLoadError(false); setRetry(value => value + 1); }}
          onSelect={(id, source) => id ? void choose(id, source) : saveSelection(null, source)}
          onKeyDown={handleEscape}
          onBlur={handleBlur}
        />
      )}
    </>
  );
}
