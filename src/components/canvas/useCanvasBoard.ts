import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  createCanvasBoard, createCanvasNodeId, normalizeCanvasBoard, type CanvasBoard, type CanvasPoint,
} from "../../lib/canvasBoard";
import type { CanvasAnswerTarget } from "../../lib/canvasAnswer";
import { answerDraftOrigin, appendCanvasDraft, createAnswerDraft } from "../../lib/canvasDocuments";
import {
  deleteCanvasBoard, listCanvasBoards, loadCanvasBoard, saveCanvasBoard, observeRemoteCanvasSaves, type CanvasBoardMeta,
} from "../../lib/canvasStorage";
import { safeConfirmAsync } from "../../lib/safeConfirm";

interface BoardEntry {
  meta: CanvasBoardMeta;
  board: CanvasBoard | null;
  saved: CanvasBoard | null;
  savedMeta: CanvasBoardMeta;
  revision: number;
  loading: boolean;
  writing?: Promise<void>;
  saving: boolean;
  error: string | null;
}

interface Catalog {
  entries: Map<string, BoardEntry>;
  selected: string;
  ready: boolean;
  loading: boolean;
  error: string | null;
}

const defaultMeta: CanvasBoardMeta = { id: "default", name: "", origin: null };
const selectionKey = (scope: string) => `main.workbench.canvas.active:${scope}`;

function newEntry(meta: CanvasBoardMeta, board: CanvasBoard | null = null, revision = 0): BoardEntry {
  return {
    meta, board, saved: revision ? board : null, savedMeta: meta, revision,
    loading: false, saving: false, error: null,
  };
}

function isPlaceholder(entry: BoardEntry) {
  return entry.meta.id === defaultMeta.id && !entry.revision && !!entry.board &&
    entry.board === entry.saved && entry.meta === entry.savedMeta;
}

function remember(scope: string, catalog: Catalog, id: string) {
  const empty = catalog.entries.get(defaultMeta.id);
  if (id !== defaultMeta.id && empty && isPlaceholder(empty)) catalog.entries.delete(defaultMeta.id);
  catalog.selected = id;
  localStorage.setItem(selectionKey(scope), id);
}

function ensureSelection(scope: string, catalog: Catalog) {
  if (!catalog.entries.size) {
    const board = createCanvasBoard();
    // An empty workspace does not get a stored board until the first edit.
    catalog.entries.set(defaultMeta.id, { ...newEntry(defaultMeta, board), saved: board });
  }
  if (!catalog.entries.has(catalog.selected)) {
    const items = Array.from(catalog.entries.values());
    remember(scope, catalog, (items.find(item => !item.meta.origin) ?? items[0]).meta.id);
  }
}

async function loadCatalog(scope: string, catalog: Catalog, notify: () => void) {
  if (catalog.loading) return;
  catalog.loading = true;
  catalog.error = null;
  notify();
  try {
    const list = await listCanvasBoards(scope);
    const entries = new Map(list.map(meta => [meta.id, newEntry(meta)]));
    // A conflict on one document must not discard unsaved changes on another.
    for (const [id, entry] of catalog.entries) {
      if (entry.writing || entry.error) entries.set(id, entry);
    }
    catalog.entries = entries;
    ensureSelection(scope, catalog);
    catalog.ready = true;
  } catch (error) {
    catalog.error = String(error);
  } finally {
    catalog.loading = false;
    notify();
  }
}

async function loadBoard(scope: string, entry: BoardEntry, notify: () => void) {
  if (entry.loading) return;
  entry.loading = true;
  entry.error = null;
  notify();
  try {
    const loaded = await loadCanvasBoard(scope, entry.meta.id);
    if (!loaded || loaded.id !== entry.meta.id || loaded.origin !== entry.meta.origin) {
      throw new Error("CANVAS_REVISION_CONFLICT: Canvas no longer exists.");
    }
    entry.board = entry.saved = normalizeCanvasBoard(loaded.board);
    entry.meta = entry.savedMeta = { id: loaded.id, name: loaded.name, origin: loaded.origin };
    entry.revision = loaded.revision;
  } catch (error) {
    entry.error = String(error);
  } finally {
    entry.loading = false;
    notify();
  }
}

// Each document owns its revision and write queue, including after a scope or tab switch.
function saveBoard(scope: string, entry: BoardEntry, notify: () => void) {
  if (entry.writing || entry.error || !entry.board) return;
  const firstSave = !entry.revision;
  const timer = globalThis.setTimeout(() => {
    entry.saving = true;
    notify();
  }, 250);
  entry.writing = Promise.resolve().then(async () => {
    try {
      while (entry.board && (entry.board !== entry.saved || entry.meta !== entry.savedMeta)) {
        const { board, meta } = entry;
        entry.revision = await saveCanvasBoard(scope, meta, entry.revision, board);
        entry.saved = board;
        entry.savedMeta = meta;
      }
    } catch (error) {
      entry.error = String(error);
    } finally {
      // Release the queue in the same microtask as the last dirty check.
      // A separate .finally() could lose an edit arriving between them.
      globalThis.clearTimeout(timer);
      const refresh = firstSave || entry.saving || entry.error;
      entry.saving = false;
      entry.writing = undefined;
      if (refresh) notify();
    }
  });
}

export type CanvasLibraryAction = "open" | "create" | "copy" | "rename" | "delete" | "merge";

export function useCanvasBoard(
  scope: string, enabled: boolean, language: "zh" | "en", answer: CanvasAnswerTarget | null,
) {
  const catalogs = useRef(new Map<string, Catalog>());
  const [, notify] = useReducer((value: number) => value + 1, 0);
  useEffect(() => observeRemoteCanvasSaves((changedScope, saved) => {
    const existing = catalogs.current.get(changedScope);
    if (!existing?.ready || saved.origin) return;
    const prev = existing.entries.get(saved.id);
    if (prev && (prev.writing || prev.error || prev.board !== prev.saved ||
        prev.meta !== prev.savedMeta || prev.revision >= saved.revision)) return;
    const meta = { id: saved.id, name: saved.name, origin: null };
    existing.entries.set(saved.id, existing.selected === saved.id
      ? newEntry(meta, normalizeCanvasBoard(saved.board), saved.revision)
      : newEntry(meta));
    notify();
  }), []);
  let catalog = catalogs.current.get(scope);
  if (!catalog) {
    catalog = { entries: new Map(), selected: localStorage.getItem(selectionKey(scope)) ?? "",
      ready: false, loading: false, error: null };
    catalogs.current.set(scope, catalog);
  }
  const origin = answer ? answerDraftOrigin(answer.source, answer.answer.id) : null;
  // A reply may resolve only to its draft. In particular, never load the active
  // project document as a backing store for an unsaved preview.
  const entry = origin
    ? Array.from(catalog.entries.values()).find(item => item.meta.origin === origin)
    : catalog.entries.get(catalog.selected);

  useEffect(() => {
    if (!enabled) return;
    if (!catalog.ready && !catalog.error) void loadCatalog(scope, catalog, notify);
    if (!entry) return;
    // Looking up the source draft for an answer preview must not select it.
    if (!entry.board && !entry.error) void loadBoard(scope, entry, notify);
    // Keep only metadata for closed, clean documents. Structure snapshots can
    // be large, and another window may edit an inactive canvas.
    for (const [id, other] of catalog.entries) {
      if (other !== entry && other.board && other.revision && !other.writing && !other.error) {
        catalog.entries.set(id, newEntry(other.meta));
      }
    }
  }, [catalog, enabled, entry, scope]);

  const update = useCallback((change: (board: CanvasBoard) => CanvasBoard) => {
    if (!entry?.board || entry.loading || catalog.entries.get(entry.meta.id) !== entry) return;
    const next = change(entry.board);
    if (next === entry.board) return;
    entry.board = next;
    notify();
    saveBoard(scope, entry, notify);
  }, [catalog, entry, scope]);

  const openDraft = useCallback((target: CanvasAnswerTarget, layout?: readonly CanvasPoint[]) => {
    if (!catalog.ready || !origin || origin !== answerDraftOrigin(target.source, target.answer.id)) return false;
    const existing = Array.from(catalog.entries.values()).find(item => item.meta.origin === origin);
    if (existing) {
      if (!existing.board) return false;
      remember(scope, catalog, existing.meta.id);
      return true;
    }
    const { meta, board } = createAnswerDraft(target, layout);
    const names = new Set(Array.from(catalog.entries.values()).filter(item => item.meta.origin).map(item => item.meta.name));
    const title = meta.name;
    for (let count = 2; names.has(meta.name); count++) {
      const suffix = ` (${count})`;
      meta.name = title.slice(0, 120 - suffix.length).trimEnd() + suffix;
    }
    const draft = newEntry(meta, board);
    catalog.entries.set(meta.id, draft);
    remember(scope, catalog, meta.id);
    notify();
    saveBoard(scope, draft, notify);
    return true;
  }, [catalog, origin, scope]);

  const retry = useCallback(async () => {
    if (catalog.error) return loadCatalog(scope, catalog, notify);
    if (!entry || entry.loading || entry.writing) return;
    if (entry.error?.includes("CANVAS_REVISION_CONFLICT:")) {
      const reload = await safeConfirmAsync(
        language === "en"
          ? "Another window changed this canvas. Reload it and discard unsaved changes in this window?"
          : "另一窗口已更改这张画布。要重新加载并放弃本窗口未保存的修改吗？",
        { source: "canvas", action: "reload_after_conflict" },
      );
      if (reload) {
        catalog.entries.delete(entry.meta.id);
        await loadCatalog(scope, catalog, notify);
      }
    } else if (entry.board) {
      entry.error = null;
      saveBoard(scope, entry, notify);
    } else {
      await loadBoard(scope, entry, notify);
    }
  }, [catalog, entry, language, scope]);

  const perform = async (action: CanvasLibraryAction, value: string) => {
    const zh = language === "zh";
    if (!catalog.ready || catalog.error) throw new Error(zh ? "请先重新加载画布列表。" : "Reload the canvas list first.");
    const select = (id: string) => { remember(scope, catalog, id); notify(); };
    if (action === "open") {
      if (catalog.entries.has(value)) select(value);
      return;
    }
    const name = value.trim();
    if (action === "create" || action === "copy" || action === "rename") {
      if (!name || name.length > 120) throw new Error(zh ? "请输入 1–120 个字符的名称。" : "Enter a name of 1–120 characters.");
    }
    if (action === "create" || action === "copy") {
      const meta = { id: createCanvasNodeId(), name, origin: null };
      const board = action === "copy" ? entry?.board : createCanvasBoard();
      if (!board) return;
      const revision = await saveCanvasBoard(scope, meta, 0, board);
      catalog.entries.set(meta.id, newEntry(meta, board, revision));
      select(meta.id);
      return;
    }
    if (!entry?.board) return;
    await entry.writing;
    if (entry.error) throw new Error(entry.error);
    if (action === "rename") {
      entry.meta = { ...entry.meta, name };
      saveBoard(scope, entry, notify);
      await entry.writing;
      if (entry.error) throw new Error(entry.error);
    } else if (action === "delete") {
      await deleteCanvasBoard(scope, entry.meta.id, entry.revision);
      catalog.entries.delete(entry.meta.id);
      ensureSelection(scope, catalog);
      notify();
    } else if (action === "merge") {
      const target = catalog.entries.get(value);
      if (!target || target.meta.origin || !entry.meta.origin) throw new Error(zh ? "请选择项目画布。" : "Select a saved canvas.");
      await target.writing;
      if (target.error) throw new Error(target.error);
      const saved = await loadCanvasBoard(scope, value);
      if (!saved || saved.origin || saved.id !== value) throw new Error(zh ? "目标画布已不存在。" : "Canvas no longer exists.");
      const destination = normalizeCanvasBoard(saved.board);
      const next = appendCanvasDraft(destination, entry.board, entry.meta.origin);
      if (next === destination) {
        throw new Error(zh ? "这张画布已包含该回答，未重复添加。" : "This canvas already contains the answer. Nothing was added.");
      }
      const meta = { id: saved.id, name: saved.name, origin: null };
      const revision = await saveCanvasBoard(scope, meta, saved.revision, next);
      catalog.entries.set(meta.id, newEntry(meta, next, revision));
      select(meta.id);
    }
  };

  return {
    board: entry?.board ?? null, meta: entry?.meta,
    loading: !catalog.ready || Boolean(entry && !entry.board),
    saving: entry?.saving ?? false, error: catalog.error ?? entry?.error ?? null,
    update, retry, openDraft,
    library: {
      documents: Array.from(catalog.entries.values())
        .filter(item => !isPlaceholder(item))
        .map(item => ({ ...item.meta, error: item.error })),
      current: entry && !isPlaceholder(entry) ? entry.meta : undefined,
      ready: catalog.ready && !catalog.error, editable: Boolean(entry?.board),
      hasNodes: Boolean(entry?.board?.nodes.length), persisted: Boolean(entry?.revision), perform,
    },
  };
}

export type CanvasLibrary = ReturnType<typeof useCanvasBoard>["library"];
