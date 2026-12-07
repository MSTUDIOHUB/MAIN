import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { engineManualFamilyId, getEngineManualDetails, isEngineManualIndexed } from "../lib/engineManualDetails";
import {
  knowledgeBootstrapPreset,
  knowledgeCancelImportUrl,
  knowledgeCreateBase,
  knowledgeDeleteBase,
  knowledgeImportSource,
  knowledgeImportUrl,
  knowledgeListBases,
  knowledgeListPresets,
  knowledgeListSources,
  knowledgeRebuildBase,
  knowledgeRefreshGodotVersions,
  knowledgeRefreshTuanjieVersions,
  knowledgeRefreshUnityVersions,
  knowledgeSearch,
  knowledgeSetBaseEnabled,
  type EngineManualPreset,
  type KnowledgeBase,
  type KnowledgeCatalogMatch,
  type KnowledgeSearchHit,
  type KnowledgeSource,
} from "../lib/ipc";
import { useAppStore } from "../store/useAppStore";
import ToggleSwitch from "./ToggleSwitch";
import {
  IconBook, IconChevronDown, IconClose, IconCode, IconEllipsis,
  IconExternalLink, IconFile, IconFolder, IconGlobe, IconPlus, IconRefresh, IconSearch, IconTrash,
} from "./Icons";
import "./KnowledgeModal.css";

const COPY = {
  zh: {
    title: "知识库", navigation: "知识库分类", close: "关闭", personal: "个人资料", engines: "引擎 API",
    create: "新建知识库", save: "创建", cancel: "取消", name: "名称", description: "描述（选填）", noBases: "还没有个人知识库",
    mentionHint: "聊天时输入 # 引用资料。", hidden: "已从 # 菜单隐藏", hide: "从 # 菜单隐藏", show: "在 # 菜单中显示",
    documents: "资料", sourceCount: (count: number) => `${count} 份资料`, noSources: "这个知识库还是空的", manage: "管理知识库",
    import: "导入资料", importFile: "本地文件", importWeb: "网页链接", importFailed: "导入失败", url: "网页地址",
    webOptions: "抓取设置", followLinks: "同时导入子页面", maxDepth: "抓取层数", maxPages: "页数上限", importing: "正在导入…",
    rebuild: "重建索引", delete: "删除知识库", confirmDelete: (name: string) => `删除「${name}」及其中的资料？`,
    search: "搜索", searching: "正在搜索…", searchPersonal: "搜索这座知识库", searchApi: "搜索 API 名称", apiExample: (symbol: string) => `例如 ${symbol}`,
    noMatches: "没有找到匹配的资料。", noApiMatches: "当前文档中没有找到匹配的 API。", online: "联网查找",
    catalogOnly: "找到了目录条目，暂未读到官方正文。",
    officialSite: "官方文档", officialPage: "官方原文", openSource: "打开原文", builtinSummary: "内置摘要", cachedApi: "已缓存正文", directoryMatch: "仅目录",
    documentVersion: "文档版本", rolling: "官方滚动文档", fetchVersions: "获取版本",
    fetchingVersions: "正在获取官方文档版本…", versionsRefreshed: "版本列表已更新。", noVersions: "没有获取到官方文档版本。",
    sync: "获取索引", update: "更新索引", syncing: "正在获取索引…", notDownloaded: "尚未获取索引",
    indexedSymbols: (count: string) => `${count} 个目录条目`, cachedPages: (count: string) => `${count} 个官方页面已缓存`,
    coverage: "目录用于定位 API，正文按需获取。", partial: "部分官方资料获取失败。",
    loading: "加载中…", noPresets: "没有可用的引擎 API 文档。",
    needsOcr: "需 OCR", unverified: "待重新核验", needsIndex: "待索引", sourceError: "索引失败",
    desktopOnly: "请在 MAIN 桌面应用中管理知识库。",
  },
  en: {
    title: "Knowledge", navigation: "Knowledge sections", close: "Close", personal: "Personal", engines: "Engine APIs",
    create: "New knowledge base", save: "Create", cancel: "Cancel", name: "Name", description: "Description (optional)", noBases: "No personal knowledge bases yet",
    mentionHint: "Type # in chat to reference your sources.", hidden: "Hidden from the # menu", hide: "Hide from the # menu", show: "Show in the # menu",
    documents: "Sources", sourceCount: (count: number) => `${count} ${count === 1 ? "source" : "sources"}`, noSources: "This knowledge base is empty", manage: "Manage knowledge base",
    import: "Import sources", importFile: "Local files", importWeb: "Web link", importFailed: "Import failed", url: "Web page URL",
    webOptions: "Crawl options", followLinks: "Include linked pages", maxDepth: "Depth limit", maxPages: "Page limit", importing: "Importing…",
    rebuild: "Rebuild index", delete: "Delete knowledge base", confirmDelete: (name: string) => `Delete “${name}” and its sources?`,
    search: "Search", searching: "Searching…", searchPersonal: "Search this knowledge base", searchApi: "Search by API name", apiExample: (symbol: string) => `e.g. ${symbol}`,
    noMatches: "No matching sources found.", noApiMatches: "No matching API found in the available documentation.", online: "Search online",
    catalogOnly: "Index entries found. The official pages are unavailable.",
    officialSite: "Official documentation", officialPage: "Official page", openSource: "Open source", builtinSummary: "Built-in summary", cachedApi: "Cached page", directoryMatch: "Index entry only",
    documentVersion: "Documentation version", rolling: "Rolling official documentation", fetchVersions: "Get versions",
    fetchingVersions: "Fetching official documentation versions…", versionsRefreshed: "Version list updated.", noVersions: "No official documentation versions were found.",
    sync: "Get index", update: "Update index", syncing: "Getting index…", notDownloaded: "Index not downloaded",
    indexedSymbols: (count: string) => `${count} directory entries`, cachedPages: (count: string) => `${count} official pages cached`,
    coverage: "The index locates APIs. Pages are fetched as needed.", partial: "Some official sources could not be fetched.",
    loading: "Loading…", noPresets: "No engine API documentation available.",
    needsOcr: "Needs OCR", unverified: "Verification needed", needsIndex: "Not indexed", sourceError: "Indexing failed",
    desktopOnly: "Manage knowledge bases in the MAIN desktop app.",
  },
};

type Copy = typeof COPY.zh;
type ModalProps = { isOpen: boolean; onClose: () => void; currentWorkspace?: string };
type Progress = { kbId: string; presetId?: string; current: number; total: number };
type SearchResult = { query: string; hits: KnowledgeSearchHit[]; catalogMatches: KnowledgeCatalogMatch[]; online: boolean };
type VersionPicker = { testId: string; refresh: () => Promise<EngineManualPreset[]> };

const versionPickers: Readonly<Partial<Record<string, VersionPicker>>> = {
  unity6: { testId: "unity", refresh: knowledgeRefreshUnityVersions },
  godot: { testId: "godot", refresh: knowledgeRefreshGodotVersions },
  tuanjie: { testId: "tuanjie", refresh: knowledgeRefreshTuanjieVersions },
};

const documentExtensions = ["pdf", "docx", "xlsx", "xls", "csv", "tsv", "txt", "md", "markdown", "rst", "html", "htm"];

function presetGroupId(preset: EngineManualPreset): string {
  return engineManualFamilyId(preset.presetId) ?? preset.presetId;
}

function documentationVersion(preset: EngineManualPreset, copy: Copy): string {
  return preset.documentationVersion.toLowerCase().includes("rolling") ? copy.rolling : preset.documentationVersion;
}

function errorMessage(error: unknown, copy: Copy) {
  const message = error instanceof Error ? error.message : String(error);
  if (/^KNOWLEDGE_(?:(?:UNITY|GODOT)_RELEASE_SELECTOR|TUANJIE_(?:SELECTOR|RELEASE_SOURCE|CURRENT_RELEASE))_/.test(message)) return copy.noVersions;
  return /__TAURI__|reading ['"]invoke['"]/i.test(message) ? copy.desktopOnly : message;
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getSourceStatus(source: KnowledgeSource, copy: Copy) {
  if (source.provenance === "unverified_legacy") return copy.unverified;
  if (source.status === "indexed") return null;
  if (source.status === "needs_ocr") return copy.needsOcr;
  return source.status === "error" ? copy.sourceError : copy.needsIndex;
}

function OfficialLink({ url, children, onError }: { url: string; children: ReactNode; onError: (error: unknown) => void }) {
  if (!/^https?:\/\//i.test(url)) return null;
  return <a className="knowledge-link" href={url} target="_blank" rel="noreferrer" onClick={(event) => {
    if (!isTauri()) return;
    event.preventDefault();
    void openUrl(url).catch(onError);
  }}>
    {children}<IconExternalLink className="h-3 w-3" aria-hidden="true" />
  </a>;
}

function ActionMenu({ trigger, label, disabled, children }: {
  trigger: ReactNode;
  label?: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  function dismiss() {
    setMenuOpen(false);
    button.current?.focus();
  }
  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMenuOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen]);
  return <div ref={root} className="knowledge-menu" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false);
  }} onKeyDown={(event) => {
    if (menuOpen && event.key === "Escape") {
      event.preventDefault();
      dismiss();
    }
  }}>
    <button ref={button} type="button" className={`knowledge-button ${label ? "knowledge-icon-button" : "knowledge-primary"}`}
      title={label} aria-label={label} aria-expanded={menuOpen} disabled={disabled} onClick={() => setMenuOpen(!menuOpen)}>{trigger}</button>
    {menuOpen && <div className="knowledge-menu-popover" onClick={(event) => {
      if (event.target instanceof Element && event.target.closest("button")) dismiss();
    }}>{children}</div>}
  </div>;
}

function SearchBox({ copy, base, preset, disabled, onCacheUpdated }: {
  copy: Copy;
  base: KnowledgeBase;
  preset?: EngineManualPreset;
  disabled: boolean;
  onCacheUpdated?: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState("");
  const [searching, setSearching] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const inputId = useId();
  const apiSearch = !!preset;
  const example = preset && getEngineManualDetails(preset.presetId)?.example;
  useEffect(() => () => requestRef.current?.abort(), []);

  async function runSearch(online = false) {
    const submittedQuery = query.trim();
    if (disabled || !submittedQuery || (online && !preset)) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    setResult(null);
    setSearching(true);
    setError("");
    try {
      const bases = await knowledgeListBases();
      request.signal.throwIfAborted();
      const current = bases.find((item) => item.id === base.id);
      if (!current) throw new Error(copy.noBases);
      const result = await knowledgeSearch(submittedQuery, [{
        kind: "base", kbId: current.id, indexRevision: current.indexRevision,
        ...(online && preset ? { activationMode: "workspace_active" as const, presetId: preset.presetId } : {}),
      }], 6, online ? { mode: "officialToc" } : { mode: "local" }, request.signal);
      if (request.signal.aborted) return;
      setResult({ query: submittedQuery, hits: result.hits, catalogMatches: result.catalogMatches ?? [], online });
      if (result.hydratedCount) onCacheUpdated?.(current.id);
    } catch (err) {
      if (!request.signal.aborted) setError(errorMessage(err, copy));
    } finally {
      if (requestRef.current === request) {
        requestRef.current = null;
        if (!request.signal.aborted) setSearching(false);
      }
    }
  }

  return <section className="knowledge-search">
    <form onSubmit={(event) => { event.preventDefault(); void runSearch(); }}>
      <label htmlFor={inputId} className="knowledge-section-label">{apiSearch ? copy.searchApi : copy.searchPersonal}</label>
      <div className="knowledge-search-input">
        <IconSearch className="h-4 w-4" aria-hidden="true" />
        <input id={inputId} placeholder={example ? copy.apiExample(example) : undefined} autoComplete="off" spellCheck={!apiSearch}
          value={query} onChange={(event) => setQuery(event.target.value)} disabled={disabled} />
        <button type="submit" className="knowledge-button" disabled={disabled || searching || !query.trim()}>{copy.search}</button>
      </div>
      {apiSearch && <button type="button" className="knowledge-link knowledge-online" disabled={disabled || searching || !query.trim()}
        onClick={() => void runSearch(true)}>
        <IconGlobe className="h-3.5 w-3.5" aria-hidden="true" />{copy.online}
      </button>}
    </form>
    {searching && <p className="knowledge-muted" role="status">{copy.searching}</p>}
    {error && <p className="knowledge-error" role="alert">{error}</p>}
    {result && <div className="knowledge-results" aria-label={result.query} aria-live="polite">
      {result.hits.length === 0 && result.catalogMatches.length === 0 && <p className="knowledge-muted">{apiSearch ? copy.noApiMatches : copy.noMatches}</p>}
      {result.online && result.catalogMatches.length > 0 && !result.hits.some((hit) => hit.citation.sourceKind === "official_document") &&
        <p className="knowledge-muted" role="status">{copy.catalogOnly}</p>}
      {result.hits.map((hit) => <article key={`${hit.citation.sourceId}:${hit.citation.chunkId}`} className="knowledge-result">
        <div className="knowledge-result-heading">
          <strong>{hit.citation.sourceTitle || hit.citation.sourceId}{hit.citation.page != null && ` · p.${hit.citation.page}`}</strong>
          {hit.citation.sourceUrl && <OfficialLink url={hit.citation.sourceUrl} onError={(err) => setError(errorMessage(err, copy))}>{apiSearch ? copy.officialPage : copy.openSource}</OfficialLink>}
        </div>
        {(hit.citation.sourceKind || hit.citation.documentationVersion) && <div className="knowledge-muted">
          {[hit.citation.sourceKind === "builtin_summary" ? copy.builtinSummary : hit.citation.sourceKind === "official_document" ? copy.cachedApi : null,
            hit.citation.documentationVersion].filter(Boolean).join(" · ")}
        </div>}
        <p>{hit.excerpt || hit.text}</p>
      </article>)}
      {result.catalogMatches.filter((entry) => !result.hits.some((hit) => hit.citation.sourceKind === "official_document" && hit.citation.sourceUrl === entry.url)).map((entry) =>
        <article key={`${entry.symbol}:${entry.url}`} className="knowledge-result">
          <div className="knowledge-result-heading">
            <strong>{entry.symbol || entry.title}</strong>
            <OfficialLink url={entry.url} onError={(err) => setError(errorMessage(err, copy))}>{copy.officialPage}</OfficialLink>
          </div>
          <div className="knowledge-muted">{entry.cached ? copy.cachedApi : copy.directoryMatch}</div>
        </article>)}
    </div>}
  </section>;
}

function WebImportForm({ copy, onCancel, onImport }: {
  copy: Copy;
  onCancel: () => void;
  onImport: (url: string, recursive: boolean, depth: number, limit: number) => void;
}) {
  const [url, setUrl] = useState("");
  const [recursive, setRecursive] = useState(false);
  const [depth, setDepth] = useState(2);
  const [limit, setLimit] = useState(50);
  return <form className="knowledge-form" onSubmit={(event) => {
    event.preventDefault();
    if (url.trim()) onImport(url.trim(), recursive, depth, limit);
  }}>
    <label>{copy.url}<input autoFocus type="url" value={url} placeholder="https://…" onChange={(event) => setUrl(event.target.value)} required /></label>
    <details className="knowledge-advanced">
      <summary>{copy.webOptions}</summary>
      <div className="knowledge-inline"><ToggleSwitch checked={recursive} onCheckedChange={setRecursive} aria-label={copy.followLinks} />{copy.followLinks}</div>
      {recursive && <div className="knowledge-inline">
        <label>{copy.maxDepth}<select value={depth} onChange={(event) => setDepth(Number(event.target.value))}>{[1, 2, 3].map((value) => <option key={value}>{value}</option>)}</select></label>
        <label>{copy.maxPages}<select value={limit} onChange={(event) => setLimit(Number(event.target.value))}>{[10, 20, 50, 100].map((value) => <option key={value}>{value}</option>)}</select></label>
      </div>}
    </details>
    <div className="knowledge-form-actions">
      <button type="button" className="knowledge-button" onClick={onCancel}>{copy.cancel}</button>
      <button type="submit" className="knowledge-button knowledge-primary" disabled={!url.trim()}>{copy.import}</button>
    </div>
  </form>;
}

function KnowledgeDialog({ onClose, currentWorkspace }: Omit<ModalProps, "isOpen">) {
  const language = useAppStore((state) => state.config.language) === "en" ? "en" : "zh";
  const copy = COPY[language];
  const bases = useAppStore((state) => state.knowledgeBases);
  const setBases = useAppStore((state) => state.setKnowledgeBases);
  const upsertBase = useAppStore((state) => state.upsertKnowledgeBase);
  const removeBase = useAppStore((state) => state.removeKnowledgeBase);
  const [view, setView] = useState<"personal" | "engines">("personal");
  const [personalId, setPersonalId] = useState("");
  const [engineGroupId, setEngineGroupId] = useState("unity6");
  const [selectedPresetIds, setSelectedPresetIds] = useState<Record<string, string>>({});
  const [refreshedGroupId, setRefreshedGroupId] = useState("");
  const [presets, setPresets] = useState<EngineManualPreset[] | null>(null);
  const [panel, setPanel] = useState<"create" | "web" | "delete" | null>(null);
  const [sources, setSources] = useState<{ baseId: string; items: KnowledgeSource[] } | null>(null);
  const [busy, setBusy] = useState<string | null>("load");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<Progress | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  const personalBases = bases.filter((base) => !base.presetId);
  const personalBase = personalBases.find((base) => base.id === personalId) ?? personalBases[0];
  const hasLoadedPresets = Boolean(presets?.length);
  const engineGroups = new Map<string, EngineManualPreset[]>();
  for (const preset of presets ?? []) {
    const groupId = presetGroupId(preset);
    const versions = engineGroups.get(groupId);
    if (versions) versions.push(preset);
    else engineGroups.set(groupId, [preset]);
  }
  const selectedGroupId = engineGroups.has(engineGroupId) ? engineGroupId : engineGroups.keys().next().value ?? "";
  const versions = engineGroups.get(selectedGroupId) ?? [];
  const versionPicker = versionPickers[selectedGroupId];
  const preferredPresetId = selectedPresetIds[selectedGroupId] ?? selectedGroupId;
  const selectedPreset = versions.find((preset) => preset.presetId === preferredPresetId) ?? versions[0];
  const engineBase = selectedPreset && bases.find((base) => base.presetId === selectedPreset.presetId);
  const baseId = personalBase?.id;
  const baseRevision = personalBase?.indexRevision;
  const currentSources = sources && sources.baseId === baseId ? sources.items : null;
  const engineReady = !!engineBase && isEngineManualIndexed(engineBase);
  const locale = language === "zh" ? "zh-CN" : "en";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    closeRef.current?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    let active = true;
    knowledgeListBases().then((items) => {
      if (active) setBases(items);
    }).catch((err) => {
      if (active) setError(errorMessage(err, copy));
    }).finally(() => {
      if (active) setBusy(null);
    });
    return () => { active = false; };
  }, [copy, setBases]);

  useEffect(() => {
    if (view !== "engines" || hasLoadedPresets) return;
    let active = true;
    knowledgeListPresets().then((items) => {
      if (active) setPresets(items || []);
    }).catch((err) => {
      if (active) { setError(errorMessage(err, copy)); setPresets([]); }
    });
    return () => { active = false; };
  }, [copy, hasLoadedPresets, view]);

  useEffect(() => {
    if (!baseId || view !== "personal") return;
    let active = true;
    knowledgeListSources(baseId).then((items) => {
      if (active) setSources({ baseId, items });
    }).catch((err) => {
      if (active) setError(errorMessage(err, copy));
    });
    return () => { active = false; };
  }, [baseId, baseRevision, copy, view]);

  useEffect(() => {
    const progressOwner = busy === "web" ? baseId : busy === "sync" ? selectedPreset?.presetId : undefined;
    if (!progressOwner) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) => listen<Progress>("knowledge-import-progress", ({ payload }) => {
      if (active && (busy === "web" ? payload.kbId === progressOwner : payload.presetId === progressOwner)) setProgress(payload);
    })).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [baseId, busy, selectedPreset?.presetId]);

  function navigate(nextView: typeof view, id?: string) {
    if (busy) return;
    setError("");
    setPanel(null);
    setView(nextView);
    if (id && nextView === "personal") setPersonalId(id);
    if (id && nextView === "engines") setEngineGroupId(id);
  }

  async function perform(action: string, fn: () => Promise<void>) {
    if (busy) return;
    setError("");
    setProgress(null);
    setBusy(action);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err, copy));
    } finally {
      setBusy(null);
    }
  }

  function createBase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    if (!name) return;
    void perform("create", async () => {
      const base = await knowledgeCreateBase(name, String(data.get("description") ?? "").trim());
      upsertBase(base);
      setPersonalId(base.id);
      setPanel(null);
    });
  }

  function importFiles(base: KnowledgeBase) {
    void perform("files", async () => {
      try {
        const selected = await open({ multiple: true, filters: [{ name: copy.documents, extensions: documentExtensions }] });
        for (const file of typeof selected === "string" ? [selected] : selected ?? []) {
          const result = await knowledgeImportSource(base.id, file, currentWorkspace || undefined);
          upsertBase(result.base);
        }
      } catch (err) {
        throw new Error(`${copy.importFailed} · ${errorMessage(err, copy)}`);
      }
    });
  }

  function syncEngine(preset: EngineManualPreset) {
    void perform("sync", async () => upsertBase(await knowledgeBootstrapPreset(preset.presetId)));
  }

  function selectVersion(groupId: string, presetId: string) {
    setSelectedPresetIds((previous) => ({ ...previous, [groupId]: presetId }));
  }

  function refreshVersions(selected: EngineManualPreset, picker: VersionPicker) {
    const groupId = presetGroupId(selected);
    setRefreshedGroupId("");
    void perform("manual-versions", async () => {
      const updated = await picker.refresh();
      if (!updated.some((preset) => presetGroupId(preset) === groupId)) throw new Error(copy.noVersions);
      const selectedIds = new Set([...Object.values(selectedPresetIds), selected.presetId]);
      const updatedIds = new Set(updated.map((preset) => preset.presetId));
      setPresets((previous) => [
        ...updated,
        ...(previous ?? []).filter((preset) => selectedIds.has(preset.presetId) && !updatedIds.has(preset.presetId)),
      ]);
      selectVersion(groupId, selected.presetId);
      setRefreshedGroupId(groupId);
    });
  }

  function refreshEngineCache(id: string) {
    void knowledgeListBases().then((items) => {
      const current = items.find((base) => base.id === id);
      if (current) upsertBase(current);
    }).catch(() => {});
  }

  function selectPanel(next: typeof panel) {
    setError("");
    setPanel(next);
  }

  return <dialog ref={dialogRef} aria-labelledby={titleId} className="knowledge-dialog" onCancel={(event) => {
    event.preventDefault();
    if (panel && !busy) selectPanel(null);
    else onClose();
  }}>
    <div className="knowledge-shell">
      <header className="knowledge-topbar">
        <h2 id={titleId}><IconBook className="h-4 w-4" aria-hidden="true" />{copy.title}</h2>
        <nav aria-label={copy.navigation} className="knowledge-sections">
          <button type="button" aria-pressed={view === "personal"} disabled={!!busy} onClick={() => navigate("personal")}>
            <IconFolder className="h-3.5 w-3.5" aria-hidden="true" />{copy.personal}
          </button>
          <button type="button" aria-pressed={view === "engines"} disabled={!!busy} onClick={() => navigate("engines")}>
            <IconCode className="h-3.5 w-3.5" aria-hidden="true" />{copy.engines}
          </button>
        </nav>
        <button ref={closeRef} type="button" className="knowledge-button knowledge-icon-button knowledge-close" onClick={onClose} aria-label={copy.close} title={copy.close}>
          <IconClose className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>
      <div className="knowledge-body">
        <aside className="knowledge-rail" aria-label={view === "personal" ? copy.personal : copy.engines}>
          {view === "personal" ? <>
            <button type="button" disabled={!!busy} className="knowledge-button knowledge-new" onClick={() => selectPanel("create")}>
              <IconPlus className="h-4 w-4" aria-hidden="true" />{copy.create}
            </button>
            <ul className="knowledge-rail-list">
              {personalBases.map((base) => <li key={base.id}>
                <button type="button" className="knowledge-rail-item" disabled={!!busy} aria-current={panel !== "create" && base.id === personalBase?.id ? "true" : undefined}
                  onClick={() => navigate("personal", base.id)}>
                  <IconBook className="h-4 w-4" aria-hidden="true" /><span><strong>{base.name}</strong><small>{copy.sourceCount(base.sourceCount)}</small></span>
                </button>
              </li>)}
            </ul>
            <p className="knowledge-rail-hint">{copy.mentionHint}</p>
          </> : <ul className="knowledge-rail-list">
            {Array.from(engineGroups, ([groupId, group]) => {
              const details = getEngineManualDetails(groupId);
              const label = groupId === "unity6" ? "Unity" : details?.[language] ?? group[0].name;
              return <li key={groupId}>
                <button type="button" className="knowledge-rail-item" disabled={!!busy} aria-current={selectedGroupId === groupId ? "true" : undefined}
                  onClick={() => navigate("engines", groupId)}>
                  {details ? <img className="knowledge-engine-logo" src={details.logo} width={20} height={20} alt="" draggable={false} />
                    : <IconCode className="h-4 w-4" aria-hidden="true" />}
                  <span><strong>{label}</strong></span>
                </button>
              </li>;
            })}
          </ul>}
        </aside>
        <section className="knowledge-main" aria-busy={busy === "load" || undefined}>
          {error && <p className="knowledge-error" role="alert">{error}</p>}
          {busy === "load" ? <p className="knowledge-empty" role="status">{copy.loading}</p>
            : view === "personal" ? panel === "create" ? <>
              <div className="knowledge-main-heading"><h3>{copy.create}</h3></div>
              <form className="knowledge-form" onSubmit={createBase}>
                <label>{copy.name}<input name="name" required autoFocus /></label>
                <label>{copy.description}<input name="description" /></label>
                <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" disabled={!!busy} onClick={() => selectPanel(null)}>{copy.cancel}</button>
                  <button type="submit" className="knowledge-button knowledge-primary" disabled={!!busy}>{copy.save}</button>
                </div>
              </form>
            </> : personalBase ? <>
              <div className="knowledge-main-heading">
                <div>
                  <h3>{personalBase.name}</h3>
                  {personalBase.description && <p>{personalBase.description}</p>}
                  {!personalBase.enabled && <p>{copy.hidden}</p>}
                </div>
                <div className="knowledge-inline">
                  <ActionMenu key={`import:${personalBase.id}`} disabled={!!busy} trigger={<>
                    <IconPlus className="h-4 w-4" aria-hidden="true" />{copy.import}<IconChevronDown className="h-3 w-3" aria-hidden="true" />
                  </>}>
                    <button type="button" onClick={() => importFiles(personalBase)}><IconFile className="h-4 w-4" aria-hidden="true" />{copy.importFile}</button>
                    <button type="button" onClick={() => selectPanel("web")}><IconGlobe className="h-4 w-4" aria-hidden="true" />{copy.importWeb}</button>
                  </ActionMenu>
                  <ActionMenu key={`manage:${personalBase.id}`} disabled={!!busy} label={copy.manage} trigger={<IconEllipsis className="h-4 w-4" aria-hidden="true" />}>
                    <button type="button" onClick={() => void perform("enabled", async () => upsertBase(await knowledgeSetBaseEnabled(personalBase.id, !personalBase.enabled)))}>
                      <span aria-hidden="true">#</span>{personalBase.enabled ? copy.hide : copy.show}
                    </button>
                    <button type="button" disabled={!personalBase.sourceCount} onClick={() => void perform("rebuild", async () => upsertBase(await knowledgeRebuildBase(personalBase.id)))}>
                      <IconRefresh className="h-4 w-4" aria-hidden="true" />{copy.rebuild}
                    </button>
                    <button type="button" className="knowledge-danger" onClick={() => selectPanel("delete")}><IconTrash className="h-4 w-4" aria-hidden="true" />{copy.delete}</button>
                  </ActionMenu>
                </div>
              </div>
              {panel === "web" && busy !== "web" && <WebImportForm key={personalBase.id} copy={copy} onCancel={() => selectPanel(null)}
                onImport={(url, recursive, depth, limit) => void perform("web", async () => {
                  upsertBase(await knowledgeImportUrl(personalBase.id, url, recursive, depth, limit));
                  setPanel(null);
                })} />}
              {busy === "web" && <div className="knowledge-progress">
                <p role="status">{copy.importing}{progress?.total ? ` ${progress.current}/${progress.total}` : ""}</p>
                <button type="button" className="knowledge-button" onClick={() => void knowledgeCancelImportUrl(personalBase.id).catch((err) => setError(errorMessage(err, copy)))}>{copy.cancel}</button>
              </div>}
              {panel === "delete" && <div className="knowledge-form">
                <p>{copy.confirmDelete(personalBase.name)}</p>
                <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" disabled={!!busy} onClick={() => selectPanel(null)}>{copy.cancel}</button>
                  <button type="button" className="knowledge-button knowledge-danger" disabled={!!busy} onClick={() => void perform("delete", async () => {
                    await knowledgeDeleteBase(personalBase.id);
                    removeBase(personalBase.id);
                    setPersonalId("");
                    setPanel(null);
                  })}>{copy.delete}</button>
                </div>
              </div>}
              {!!personalBase.sourceCount && <SearchBox key={`${personalBase.id}:${personalBase.indexRevision}`} base={personalBase} copy={copy} disabled={!!busy || !!panel} />}
              <div className="knowledge-source-list">
                <h4 className="knowledge-section-label">{copy.sourceCount(personalBase.sourceCount)}</h4>
                {personalBase.sourceCount === 0 ? <p className="knowledge-empty knowledge-empty-small">{copy.noSources}</p>
                  : currentSources ? <ul>{currentSources.map((source) => {
                    const status = getSourceStatus(source, copy);
                    return <li key={source.id}>
                      <IconFile className="h-4 w-4" aria-hidden="true" />
                      <span title={source.title}>{source.title}{status && <small>{status}</small>}</span>
                      <small>{formatSize(source.size)}</small>
                    </li>;
                  })}</ul> : <p className="knowledge-muted" role="status">{copy.loading}</p>}
              </div>
            </> : <div className="knowledge-empty">
              <span className="knowledge-glyph"><IconFolder className="h-5 w-5" aria-hidden="true" /></span>
              <h3>{copy.noBases}</h3>
            </div> : selectedPreset ? <>
              <div className="knowledge-main-heading">
                <div>
                  <h3>{selectedGroupId === "unity6" ? "Unity" : getEngineManualDetails(selectedGroupId)?.[language] ?? selectedPreset.name}</h3>
                  {!versionPicker && <p>{copy.documentVersion} · {documentationVersion(selectedPreset, copy)}</p>}
                </div>
                <div className="knowledge-inline">
                  <OfficialLink url={selectedPreset.entryUrl} onError={(err) => setError(errorMessage(err, copy))}>{copy.officialSite}</OfficialLink>
                  <button type="button" className={`knowledge-button ${engineReady ? "" : "knowledge-primary"}`} disabled={!!busy} onClick={() => syncEngine(selectedPreset)}><IconRefresh className="h-3.5 w-3.5" aria-hidden="true" />{engineReady ? copy.update : copy.sync}</button>
                </div>
              </div>
              {versionPicker && <div className="knowledge-versions">
                <div className="knowledge-inline">
                  <label>
                    <span className="knowledge-section-label">{copy.documentVersion}</span>
                    <span className="knowledge-version-control">
                      <select data-testid={`knowledge-${versionPicker.testId}-version`} value={selectedPreset.presetId} disabled={!!busy} onChange={(event) => {
                        setError("");
                        selectVersion(selectedGroupId, event.currentTarget.value);
                      }}>
                        {versions.map((preset) => <option key={preset.presetId} value={preset.presetId}>
                          {documentationVersion(preset, copy)}{preset.releaseChannel && ` · ${preset.releaseChannel}`}
                        </option>)}
                      </select>
                      <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                  </label>
                  <button type="button" className="knowledge-button" data-testid={`knowledge-refresh-${versionPicker.testId}-versions`} disabled={!!busy} onClick={() => refreshVersions(selectedPreset, versionPicker)}>
                    <IconRefresh className="h-3.5 w-3.5" aria-hidden="true" />{copy.fetchVersions}
                  </button>
                </div>
                {(busy === "manual-versions" || refreshedGroupId === selectedGroupId) && <p role="status" className="knowledge-muted">{busy === "manual-versions" ? copy.fetchingVersions : copy.versionsRefreshed}</p>}
              </div>}
              <div className="knowledge-coverage">
                {busy === "sync" ? <p role="status">{copy.syncing}{progress?.total ? ` ${progress.current}/${progress.total}` : ""}</p> : engineReady ? <>
                  <p>{copy.indexedSymbols((engineBase?.tocEntryCount ?? 0).toLocaleString(locale))}{engineBase?.officialPageCount != null && ` · ${copy.cachedPages(engineBase.officialPageCount.toLocaleString(locale))}`}</p>
                  <p className="knowledge-muted">{copy.coverage}</p>
                </> : <p>{copy.notDownloaded}</p>}
                {busy !== "sync" && engineBase?.presetSyncStatus === "partial" && <p className="knowledge-muted" role="status">{copy.partial}</p>}
              </div>
              {engineReady && engineBase && busy !== "sync" && <SearchBox key={engineBase.id} base={engineBase} preset={selectedPreset} copy={copy} disabled={!!busy}
                onCacheUpdated={refreshEngineCache} />}
            </> : <p className="knowledge-empty" role="status">{presets === null ? copy.loading : copy.noPresets}</p>}
        </section>
      </div>
    </div>
  </dialog>;
}

export default function KnowledgeModal({ isOpen, ...props }: ModalProps) {
  return isOpen ? <KnowledgeDialog {...props} /> : null;
}
