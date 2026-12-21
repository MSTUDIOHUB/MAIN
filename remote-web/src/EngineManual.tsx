import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { EngineManualPanel, engineManualLabels, engineManualName } from "../../src/components/EngineManualPanel";
import { IconCode } from "../../src/components/Icons";
import { getEngineManualDetails, type EngineManualPresetId } from "../../src/lib/engineManualDetails";
import type { RemoteEngineManualBinding, RemoteSnapshotPayload, RemoteWorkbenchResult } from "./protocol";
import type { Request } from "./ComposerPicker";
import { ownerKey } from "./useRemoteSession";
import "./engine-manual.css";

type Catalog = Extract<RemoteWorkbenchResult, { kind: "engineManual" }>;

export function useEngineManual({ snapshot, request, open, setOpen, compact, disabled, addButton }: {
  snapshot: RemoteSnapshotPayload;
  request: Request;
  open: boolean;
  setOpen: (next: boolean) => void;
  compact: boolean;
  addButton: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
}) {
  const { language, engineManual, sessionTarget } = snapshot;
  const owner = ownerKey(sessionTarget);
  const available = !!sessionTarget && !!engineManual && !snapshot.workspace.global;
  const copy = engineManualLabels[language];
  const panelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const [catalog, setCatalog] = useState<Catalog>();
  const [receipt, setReceipt] = useState<{ observed: RemoteEngineManualBinding; binding: RemoteEngineManualBinding }>();
  const [pending, setPending] = useState<EngineManualPresetId | null>();
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);

  // The command reply may precede the next snapshot. Any subsequent host
  // binding wins, including a change from the desktop or a second phone.
  const binding = receipt && receipt.observed === engineManual ? receipt.binding : engineManual;
  const selected = binding?.selected;
  const logo = selected && getEngineManualDetails(selected)?.logo;
  const title = selected ? copy.title + " · " + engineManualName(selected, language) : copy.title;
  const busy = pending !== undefined;
  useLayoutEffect(() => {
    setCatalog(undefined);
    setReceipt(undefined);
    setPending(undefined);
    setError("");
    setLoadError(false);
    return () => { generation.current++; };
  }, [owner, available]);
  useLayoutEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);
  // A disabled control loses keyboard focus in Chromium. Keep Escape and
  // keyboard navigation in the panel until the host acknowledges the change.
  useLayoutEffect(() => {
    if (open && document.activeElement === document.body) panelRef.current?.focus({ preventScroll: true });
  }, [open, busy, catalog, loadError]);

  function dismiss() {
    setOpen(false);
    (triggerRef.current ?? addButton.current)?.focus({ preventScroll: true });
  }

  async function load() {
    if (!available || disabled || busy) return;
    const token = ++generation.current;
    setLoadError(false);
    setError("");
    setCatalog(undefined);
    try {
      const next = await request({ kind: "engineManual" });
      if (generation.current !== token) return;
      if (next.kind !== "engineManual") throw new Error(copy.unavailable);
      setCatalog(next);
      setReceipt({ observed: engineManual, binding: { selected: next.selected, paused: next.paused } });
    } catch {
      if (generation.current === token) setLoadError(true);
    }
  }

  async function save(presetId: EngineManualPresetId | null, source: "row" | "switch") {
    if (!available || !binding || !catalog || busy || disabled) return;
    const token = ++generation.current;
    setError("");
    setPending(presetId);
    try {
      const next = await request({ kind: "engineManual", presetId,
        expected: { selected: binding.selected, paused: binding.paused } });
      if (generation.current !== token) return;
      if (next.kind !== "engineManual" || next.selected !== presetId) throw new Error(copy.saveFailed);
      setCatalog(next);
      setReceipt({ observed: engineManual, binding: { selected: next.selected, paused: next.paused } });
      if (source === "row" && panelRef.current) dismiss();
    } catch (cause) {
      if (generation.current === token) setError(cause instanceof Error ? cause.message : copy.saveFailed);
    } finally {
      if (generation.current === token) setPending(undefined);
    }
  }

  const trigger = available && <button type="button" ref={triggerRef}
    className={compact ? "engine-manual-more" : "panel-tab-icon-button" + (selected ? " is-active" : "")}
    data-testid="composer-engine-api-trigger" data-engine-preset={selected ?? undefined}
    title={title} aria-label={copy.title} aria-description={selected ? title : undefined}
    aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined}
    disabled={disabled || (busy && !open)}
    onClick={() => {
      setOpen(!open);
      if (!open) void load();
    }}>
    {logo ? <img className="icon" src={logo} alt="" draggable={false} /> : <IconCode className="icon" />}
    {compact && copy.title}
  </button>;
  const panel = available && open && binding && <EngineManualPanel
    {...{ panelId, panelRef, language, error, loadError }} selected={binding.selected} paused={binding.paused}
    presets={catalog?.presets} busy={disabled || busy || !catalog} downloadingId={pending ?? null}
    onRetry={() => void load()} onSelect={(id, source) => void save(id, source)}
    onKeyDown={e => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      dismiss();
    }} />;
  return { trigger, panel };
}
