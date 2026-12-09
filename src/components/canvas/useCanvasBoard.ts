import { useCallback, useEffect, useReducer, useRef } from "react";
import { createCanvasBoard, normalizeCanvasBoard, type CanvasBoard } from "../../lib/canvasBoard";
import { loadCanvasBoard, saveCanvasBoard } from "../../lib/canvasStorage";
import { safeConfirmAsync } from "../../lib/safeConfirm";

interface BoardEntry {
  board: CanvasBoard | null;
  saved: CanvasBoard | null;
  revision: number;
  loading: boolean;
  savingInFlight: boolean;
  saving: boolean;
  error: string | null;
}

function newEntry(): BoardEntry {
  return { board: null, saved: null, revision: 0, loading: false, savingInFlight: false, saving: false, error: null };
}

async function loadBoard(scope: string, entry: BoardEntry, notify: () => void) {
  if (entry.loading) return;
  entry.loading = true;
  entry.error = null;
  notify();
  try {
    const loaded = await loadCanvasBoard(scope);
    entry.board = loaded?.board ? normalizeCanvasBoard(loaded.board) : createCanvasBoard();
    entry.saved = entry.board;
    entry.revision = loaded?.revision ?? 0;
  } catch (error) {
    entry.error = String(error);
  } finally {
    entry.loading = false;
    notify();
  }
}

async function saveBoard(scope: string, entry: BoardEntry, notify: () => void) {
  if (entry.savingInFlight || !entry.board || entry.saved === entry.board || entry.error) return;
  entry.savingInFlight = true;
  const timer = globalThis.setTimeout(() => {
    if (!entry.savingInFlight) return;
    entry.saving = true;
    notify();
  }, 250);
  try {
    while (entry.board && entry.board !== entry.saved) {
      const board = entry.board;
      entry.revision = await saveCanvasBoard(scope, entry.revision, board);
      entry.saved = board;
    }
  } catch (error) {
    entry.error = String(error);
  } finally {
    globalThis.clearTimeout(timer);
    const wasVisibleSaving = entry.saving;
    entry.savingInFlight = false;
    entry.saving = false;
    if (wasVisibleSaving || entry.error) notify();
  }
}

export function useCanvasBoard(scope: string, enabled: boolean, language: "zh" | "en") {
  const entries = useRef(new Map<string, BoardEntry>());
  const [, notify] = useReducer((value: number) => value + 1, 0);

  useEffect(() => {
    if (!enabled) return;
    const entry = entries.current.get(scope) ?? newEntry();
    entries.current.set(scope, entry);
    if (!entry.board && !entry.error) void loadBoard(scope, entry, notify);
  }, [enabled, scope]);

  const update = useCallback((change: (board: CanvasBoard) => CanvasBoard) => {
    const entry = entries.current.get(scope);
    if (!entry?.board || entry.loading) return;
    const next = change(entry.board);
    if (next === entry.board) return;
    entry.board = next;
    notify();
    void saveBoard(scope, entry, notify);
  }, [scope]);

  const retry = useCallback(async () => {
    const entry = entries.current.get(scope);
    if (!entry || entry.loading || entry.savingInFlight) return;
    if (entry.error?.includes("CANVAS_REVISION_CONFLICT:")) {
      const reload = await safeConfirmAsync(
        language === "en"
          ? "Another window saved this canvas. Load its latest version and discard unsaved changes in this window?"
          : "另一窗口已保存这张画布。要载入最新版本并放弃本窗口未保存的修改吗？",
        { source: "canvas", action: "reload_after_conflict" },
      );
      if (reload) await loadBoard(scope, entry, notify);
    } else if (entry.board) {
      entry.error = null;
      void saveBoard(scope, entry, notify);
    } else {
      await loadBoard(scope, entry, notify);
    }
  }, [language, scope]);

  const entry = entries.current.get(scope);
  return { board: entry?.board ?? null, saving: entry?.saving ?? false, error: entry?.error ?? null, update, retry };
}
