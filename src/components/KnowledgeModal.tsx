import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { engineManualFamilyId, getEngineManualDetails, isEngineManualIndexed } from "../lib/engineManualDetails";
import {
  knowledgeBootstrapPreset,
  knowledgeCancelImport,
  knowledgeCancelImportUrl,
  knowledgeCreateBase,
  knowledgeDeleteBase,
  knowledgeDeleteSource,
  knowledgeGenerateEmbeddings,
  knowledgeGetEmbeddingConfig,
  knowledgeImportSources,
  knowledgeImportUrl,
  knowledgeInspectSource,
  knowledgeListBases,
  knowledgeListPresets,
  knowledgeListSources,
  knowledgeRebuildBase,
  knowledgeRefreshGodotVersions,
  knowledgeRefreshTuanjieVersions,
  knowledgeRefreshUnityVersions,
  knowledgeReindexSource,
  knowledgeSearch,
  knowledgeSetBaseEnabled,
  knowledgeSetEmbeddingConfig,
  type EngineManualPreset,
  type KnowledgeBase,
  type KnowledgeEmbeddingConfigView,
  type KnowledgeCatalogMatch,
  type KnowledgeSearchHit,
  type KnowledgeSource,
  type KnowledgeSourceInspection,
} from "../lib/ipc";
import { useAppStore } from "../store/useAppStore";
import ToggleSwitch from "./ToggleSwitch";
import {
  IconBook, IconChevronDown, IconClose, IconCode, IconEllipsis,
  IconExternalLink, IconFile, IconFileText, IconFolder, IconGlobe, IconPlus, IconRefresh, IconSearch, IconTrash,
} from "./Icons";
import "./KnowledgeModal.css";

const COPY = {
  zh: {
    title: "知识库", navigation: "知识库分类", close: "关闭", personal: "个人资料", engines: "引擎 API",
    create: "新建知识库", save: "创建", cancel: "取消", name: "名称", description: "描述（选填）", noBases: "还没有个人知识库",
    mentionHint: "聊天时输入 # 引用资料。", hidden: "已从 # 菜单隐藏", hide: "从 # 菜单隐藏", show: "在 # 菜单中显示",
    documents: "资料", sourceCount: (count: number) => `${count} 份资料`, noSources: "这个知识库还是空的", manage: "管理知识库",
    import: "导入资料", importFile: "本地文件", importFolder: "本地文件夹", importWeb: "网页链接", importFailed: "导入失败", url: "网页地址",
    webOptions: "抓取设置", followLinks: "同时导入子页面", maxDepth: "抓取层数", maxPages: "页数上限", importing: "正在导入…",
    importSummary: (imported: number, deduped: number, failed: number) =>
      `导入完成：新增 ${imported} 份${deduped ? `，跳过重复 ${deduped} 份` : ""}${failed ? `，失败 ${failed} 份` : ""}`,
    rebuild: "重建索引", delete: "删除知识库", confirmDelete: (name: string) => `删除「${name}」及其中的资料？`,
    deleteSource: "删除资料", confirmDeleteSource: "确认删除", reindexSource: "重新索引", previewSource: "预览内容",
    inspectTitle: "内容预览", inspectOutline: "章节目录", inspectChunks: "提取分块", inspectEmpty: "这份资料暂无可预览的分块内容。",
    inspectStats: (chunks: number, chars: string, embedded: number) =>
      `${chunks} 个分块 · ${chars} 字符${embedded ? ` · ${embedded} 块已向量化` : ""}`,
    inspectPrev: "上一页", inspectNext: "下一页", closePreview: "关闭预览",
    embeddingMenu: "语义向量检索", embeddingTitle: "语义向量检索（可选）",
    embeddingHint: "生成时会把资料分块发送到已保存的接口。启用后，检索会将查询发到匹配的接口。更换接口请重新填写密钥。没有兼容向量时使用本地全文检索。",
    embeddingDirty: "请先保存更改，再生成向量。", embeddingForce: "重新生成全部分块",
    embeddingEnable: "启用混合语义检索", embeddingEndpoint: "接口地址（Endpoint）", embeddingModel: "模型名称",
    embeddingApiKey: "API Key（选填）", embeddingKeySaved: "已保存 API Key（留空保持不变）", embeddingClearKey: "清除已保存的 Key",
    embeddingSave: "保存配置", embeddingSaved: "向量配置已保存。", embeddingBuild: "为当前知识库生成向量",
    embeddingBuilding: "正在生成向量…", embeddingDone: "向量索引已更新。",
    hybridMatch: "语义融合", semanticMatch: "向量匹配",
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
    needsOcr: "需 OCR", garbled: "编码乱码", emptyDoc: "空文档", unverified: "待重新核验", needsIndex: "待索引", sourceError: "索引失败",
    ocrRecovered: "OCR", partialPages: "部分页异常",
    desktopOnly: "请在 MAIN 桌面应用中管理知识库。",
  },
  en: {
    title: "Knowledge", navigation: "Knowledge sections", close: "Close", personal: "Personal", engines: "Engine APIs",
    create: "New knowledge base", save: "Create", cancel: "Cancel", name: "Name", description: "Description (optional)", noBases: "No personal knowledge bases yet",
    mentionHint: "Type # in chat to reference your sources.", hidden: "Hidden from the # menu", hide: "Hide from the # menu", show: "Show in the # menu",
    documents: "Sources", sourceCount: (count: number) => `${count} ${count === 1 ? "source" : "sources"}`, noSources: "This knowledge base is empty", manage: "Manage knowledge base",
    import: "Import sources", importFile: "Local files", importFolder: "Local folder", importWeb: "Web link", importFailed: "Import failed", url: "Web page URL",
    webOptions: "Crawl options", followLinks: "Include linked pages", maxDepth: "Depth limit", maxPages: "Page limit", importing: "Importing…",
    importSummary: (imported: number, deduped: number, failed: number) =>
      `Imported ${imported}${deduped ? `, skipped ${deduped} duplicate(s)` : ""}${failed ? `, ${failed} failed` : ""}`,
    rebuild: "Rebuild index", delete: "Delete knowledge base", confirmDelete: (name: string) => `Delete “${name}” and its sources?`,
    deleteSource: "Delete source", confirmDeleteSource: "Confirm delete", reindexSource: "Reindex", previewSource: "Preview",
    inspectTitle: "Source preview", inspectOutline: "Outline", inspectChunks: "Indexed chunks", inspectEmpty: "No previewable chunks for this source.",
    inspectStats: (chunks: number, chars: string, embedded: number) =>
      `${chunks} chunks · ${chars} chars${embedded ? ` · ${embedded} embedded` : ""}`,
    inspectPrev: "Previous", inspectNext: "Next", closePreview: "Close preview",
    embeddingMenu: "Semantic embeddings", embeddingTitle: "Semantic embeddings (optional)",
    embeddingHint: "Building sends chunks to the saved endpoint. Enabled search sends queries to a matching endpoint. Re-enter the key when switching endpoints. Local full-text search works without compatible vectors.",
    embeddingDirty: "Save the changes before building embeddings.", embeddingForce: "Rebuild all chunks",
    embeddingEnable: "Enable hybrid semantic search", embeddingEndpoint: "Endpoint URL", embeddingModel: "Model name",
    embeddingApiKey: "API key (optional)", embeddingKeySaved: "API key saved (leave blank to keep)", embeddingClearKey: "Clear saved key",
    embeddingSave: "Save settings", embeddingSaved: "Embedding settings saved.", embeddingBuild: "Embed this library",
    embeddingBuilding: "Generating embeddings…", embeddingDone: "Embeddings updated.",
    hybridMatch: "Hybrid", semanticMatch: "Semantic",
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
    needsOcr: "Needs OCR", garbled: "Garbled encoding", emptyDoc: "Empty", unverified: "Verification needed", needsIndex: "Not indexed", sourceError: "Indexing failed",
    ocrRecovered: "OCR", partialPages: "Partial pages",
    desktopOnly: "Manage knowledge bases in the MAIN desktop app.",
  },
};

type Copy = typeof COPY.zh;
type ModalProps = { isOpen: boolean; onClose: () => void; currentWorkspace?: string };
type Progress = { kbId: string; presetId?: string; fileName?: string; current: number; total: number };
type SearchResult = { query: string; hits: KnowledgeSearchHit[]; catalogMatches: KnowledgeCatalogMatch[]; online: boolean };
type VersionPicker = { testId: string; refresh: () => Promise<EngineManualPreset[]> };
type SourceStatusBadge = { label: string; tone: "danger" | "warn" | "muted" };

const versionPickers: Readonly<Partial<Record<string, VersionPicker>>> = {
  unity6: { testId: "unity", refresh: knowledgeRefreshUnityVersions },
  godot: { testId: "godot", refresh: knowledgeRefreshGodotVersions },
  tuanjie: { testId: "tuanjie", refresh: knowledgeRefreshTuanjieVersions },
};

const documentExtensions = [
  "epub", "pdf", "docx", "pptx", "xlsx", "xls", "csv", "tsv",
  "md", "markdown", "txt", "rst", "html", "htm", "json", "yaml", "yml", "toml", "xml",
];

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

function getSourceMetaInner(source: KnowledgeSource): Record<string, unknown> | null {
  const meta = source.metadata?.metadata;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : null;
}

function getSourceStatusBadge(source: KnowledgeSource, copy: Copy): SourceStatusBadge | null {
  if (source.provenance === "unverified_legacy") return { label: copy.unverified, tone: "warn" };
  if (source.status === "failed" || source.status === "error") return { label: copy.sourceError, tone: "danger" };
  if (source.status === "garbled") return { label: copy.garbled, tone: "danger" };
  if (source.status === "needs_ocr") return { label: copy.needsOcr, tone: "warn" };
  if (source.status === "empty") return { label: copy.emptyDoc, tone: "muted" };
  if (source.status === "indexed") {
    const inner = getSourceMetaInner(source);
    const qs = inner?.qualitySummary;
    const status = qs && typeof qs === "object" && !Array.isArray(qs) ? (qs as Record<string, unknown>).qualityStatus : inner?.qualityStatus;
    if (status === "ocr_recovered") return { label: copy.ocrRecovered, tone: "muted" };
    if (status === "partial") return { label: copy.partialPages, tone: "warn" };
    return null;
  }
  return { label: copy.needsIndex, tone: "muted" };
}

function getSourceDiagnosticText(source: KnowledgeSource): string | null {
  const inner = getSourceMetaInner(source);
  const err = inner?.importError;
  if (typeof err === "string" && err.trim()) return err.trim();
  const warn = inner?.warning;
  if (typeof warn === "string" && warn.trim() && source.status !== "indexed") return warn.trim();
  return null;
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
          <strong>
            {hit.citation.sourceTitle || hit.citation.sourceId}
            {hit.citation.heading ? ` · ${hit.citation.heading}` : ""}
            {hit.citation.page != null && ` · p.${hit.citation.page}`}
          </strong>
          {hit.citation.sourceUrl && <OfficialLink url={hit.citation.sourceUrl} onError={(err) => setError(errorMessage(err, copy))}>{apiSearch ? copy.officialPage : copy.openSource}</OfficialLink>}
        </div>
        {(hit.citation.sourceKind || hit.citation.documentationVersion || hit.retrievalKind === "hybrid_match" || hit.retrievalKind === "semantic_match") && <div className="knowledge-muted">
          {[hit.citation.sourceKind === "builtin_summary" ? copy.builtinSummary : hit.citation.sourceKind === "official_document" ? copy.cachedApi : null,
            hit.citation.documentationVersion,
            hit.retrievalKind === "hybrid_match" ? copy.hybridMatch : hit.retrievalKind === "semantic_match" ? copy.semanticMatch : null].filter(Boolean).join(" · ")}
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
  const [panel, setPanel] = useState<"create" | "web" | "delete" | "embedding" | null>(null);
  const [sources, setSources] = useState<{ baseId: string; items: KnowledgeSource[] } | null>(null);
  const [confirmDeleteSourceId, setConfirmDeleteSourceId] = useState<string | null>(null);
  const [inspection, setInspection] = useState<KnowledgeSourceInspection | null>(null);
  const [inspectOffset, setInspectOffset] = useState(0);
  const [notice, setNotice] = useState("");
  const [embEnabled, setEmbEnabled] = useState(false);
  const [embEndpoint, setEmbEndpoint] = useState("");
  const [embModel, setEmbModel] = useState("");
  const [embApiKey, setEmbApiKey] = useState("");
  const [savedEmbedding, setSavedEmbedding] = useState<KnowledgeEmbeddingConfigView | null>(null);
  const [forceEmbedding, setForceEmbedding] = useState(false);
  const embHasKey = savedEmbedding?.hasApiKey && savedEmbedding.endpoint === embEndpoint.trim();
  const [embClearKey, setEmbClearKey] = useState(false);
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
    const isImport = busy === "web" || busy === "files" || busy === "folder";
    const isEmbed = busy === "embedding";
    const progressOwner = isImport || isEmbed ? baseId : busy === "sync" ? selectedPreset?.presetId : undefined;
    if (!progressOwner) return;
    const eventName = isEmbed ? "knowledge-embedding-progress" : "knowledge-import-progress";
    let active = true;
    let dispose: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) => listen<Progress>(eventName, ({ payload }) => {
      if (active && ((isImport || isEmbed) ? payload.kbId === progressOwner : payload.presetId === progressOwner)) setProgress(payload);
    })).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [baseId, busy, selectedPreset?.presetId]);

  function navigate(nextView: typeof view, id?: string) {
    if (busy) return;
    setError("");
    setNotice("");
    setPanel(null);
    setConfirmDeleteSourceId(null);
    setInspection(null);
    setView(nextView);
    if (id && nextView === "personal") setPersonalId(id);
    if (id && nextView === "engines") setEngineGroupId(id);
  }

  async function perform(action: string, fn: () => Promise<void>) {
    if (busy) return;
    setError("");
    setNotice("");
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
        const paths = typeof selected === "string" ? [selected] : selected ?? [];
        if (!paths.length) return;
        const result = await knowledgeImportSources(base.id, paths, currentWorkspace || undefined);
        upsertBase(result.base);
        setSources({ baseId: base.id, items: await knowledgeListSources(base.id) });
        setNotice(copy.importSummary(result.imported, result.deduped, result.failed));
        if (result.errors.length) setError(result.errors.join("；"));
      } catch (err) {
        throw new Error(`${copy.importFailed} · ${errorMessage(err, copy)}`);
      }
    });
  }

  function importFolder(base: KnowledgeBase) {
    void perform("folder", async () => {
      try {
        const selected = await open({ directory: true });
        if (typeof selected !== "string" || !selected) return;
        const result = await knowledgeImportSources(base.id, [selected], currentWorkspace || undefined);
        upsertBase(result.base);
        setSources({ baseId: base.id, items: await knowledgeListSources(base.id) });
        setNotice(copy.importSummary(result.imported, result.deduped, result.failed));
        if (result.errors.length) setError(result.errors.join("；"));
      } catch (err) {
        throw new Error(`${copy.importFailed} · ${errorMessage(err, copy)}`);
      }
    });
  }

  function openSourcePreview(base: KnowledgeBase, sourceId: string, offset = 0) {
    void perform("inspect", async () => {
      const data = await knowledgeInspectSource(base.id, sourceId, offset, 8);
      setInspectOffset(offset);
      setInspection(data);
    });
  }

  function reindexSingleSource(base: KnowledgeBase, sourceId: string) {
    void perform("reindex", async () => {
      const result = await knowledgeReindexSource(base.id, sourceId);
      upsertBase(result.base);
      setSources({ baseId: base.id, items: await knowledgeListSources(base.id) });
      if (inspection?.source.id === sourceId) {
        setInspection(await knowledgeInspectSource(base.id, sourceId, inspectOffset, 8));
      }
    });
  }

  function deleteSingleSource(base: KnowledgeBase, sourceId: string) {
    void perform("delete-source", async () => {
      const updated = await knowledgeDeleteSource(base.id, sourceId);
      upsertBase(updated);
      setConfirmDeleteSourceId(null);
      if (inspection?.source.id === sourceId) setInspection(null);
      setSources({ baseId: base.id, items: await knowledgeListSources(base.id) });
    });
  }

  const embeddingDirty = !savedEmbedding || savedEmbedding.enabled !== embEnabled
    || savedEmbedding.endpoint !== embEndpoint.trim() || savedEmbedding.model !== embModel.trim()
    || !!embApiKey.trim() || embClearKey;

  function applyEmbeddingConfig(cfg: KnowledgeEmbeddingConfigView) {
    setSavedEmbedding(cfg);
    setEmbEnabled(cfg.enabled);
    setEmbEndpoint(cfg.endpoint);
    setEmbModel(cfg.model);
    setEmbApiKey("");
    setEmbClearKey(false);
    setForceEmbedding(false);
  }

  function openEmbeddingPanel() {
    void perform("embedding-load", async () => {
      applyEmbeddingConfig(await knowledgeGetEmbeddingConfig());
      setPanel("embedding");
    });
  }

  function saveEmbeddingSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform("embedding-save", async () => {
      const saved = await knowledgeSetEmbeddingConfig({
        enabled: embEnabled,
        endpoint: embEndpoint,
        model: embModel,
        apiKey: embApiKey || undefined,
        clearApiKey: embClearKey,
      });
      applyEmbeddingConfig(saved);
      setInspection(null);
      setNotice(copy.embeddingSaved);
    });
  }

  function buildEmbeddings(base: KnowledgeBase) {
    if (!savedEmbedding || embeddingDirty || !savedEmbedding.enabled) return;
    void perform("embedding", async () => {
      setInspection(null);
      const updated = await knowledgeGenerateEmbeddings(base.id, forceEmbedding, savedEmbedding);
      setForceEmbedding(false);
      upsertBase(updated);
      setNotice(copy.embeddingDone);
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
          {notice && <p className="knowledge-notice" role="status">{notice}</p>}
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
                    <button type="button" onClick={() => importFolder(personalBase)}><IconFolder className="h-4 w-4" aria-hidden="true" />{copy.importFolder}</button>
                    <button type="button" onClick={() => selectPanel("web")}><IconGlobe className="h-4 w-4" aria-hidden="true" />{copy.importWeb}</button>
                  </ActionMenu>
                  <ActionMenu key={`manage:${personalBase.id}`} disabled={!!busy} label={copy.manage} trigger={<IconEllipsis className="h-4 w-4" aria-hidden="true" />}>
                    <button type="button" onClick={() => void perform("enabled", async () => upsertBase(await knowledgeSetBaseEnabled(personalBase.id, !personalBase.enabled)))}>
                      <span aria-hidden="true">#</span>{personalBase.enabled ? copy.hide : copy.show}
                    </button>
                    <button type="button" onClick={openEmbeddingPanel}>
                      <IconSearch className="h-4 w-4" aria-hidden="true" />{copy.embeddingMenu}
                    </button>
                    <button type="button" disabled={!personalBase.sourceCount} onClick={() => void perform("rebuild", async () => upsertBase(await knowledgeRebuildBase(personalBase.id)))}>
                      <IconRefresh className="h-4 w-4" aria-hidden="true" />{copy.rebuild}
                    </button>
                    <button type="button" className="knowledge-danger" onClick={() => selectPanel("delete")}><IconTrash className="h-4 w-4" aria-hidden="true" />{copy.delete}</button>
                  </ActionMenu>
                </div>
              </div>
              {panel === "embedding" && <form className="knowledge-form" onSubmit={saveEmbeddingSettings}>
                <h4 className="knowledge-section-label">{copy.embeddingTitle}</h4>
                <p className="knowledge-muted">{copy.embeddingHint}</p>
                <label className="knowledge-checkbox-row">
                  <input disabled={!!busy} type="checkbox" checked={embEnabled} onChange={(e) => setEmbEnabled(e.target.checked)} />
                  <span>{copy.embeddingEnable}</span>
                </label>
                <label>{copy.embeddingEndpoint}<input disabled={!!busy} type="url" value={embEndpoint} placeholder="http://127.0.0.1:11434/v1" onChange={(e) => { setEmbEndpoint(e.target.value); setEmbClearKey(false); }} /></label>
                <label>{copy.embeddingModel}<input disabled={!!busy} value={embModel} placeholder="bge-m3 / nomic-embed-text" onChange={(e) => setEmbModel(e.target.value)} /></label>
                <label>{copy.embeddingApiKey}<input disabled={!!busy} type="password" value={embApiKey} placeholder={embHasKey ? copy.embeddingKeySaved : ""} onChange={(e) => { setEmbApiKey(e.target.value); setEmbClearKey(false); }} /></label>
                {embHasKey && <label className="knowledge-checkbox-row">
                  <input disabled={!!busy} type="checkbox" checked={embClearKey} onChange={(e) => { setEmbClearKey(e.target.checked); setEmbApiKey(""); }} />
                  <span>{copy.embeddingClearKey}</span>
                </label>}
                {embeddingDirty ? <p className="knowledge-muted" role="status">{copy.embeddingDirty}</p>
                  : embEnabled && <label className="knowledge-checkbox-row">
                    <input type="checkbox" disabled={!!busy} checked={forceEmbedding} onChange={(e) => setForceEmbedding(e.target.checked)} />
                    <span>{copy.embeddingForce}</span>
                  </label>}
                <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" disabled={!!busy} onClick={() => selectPanel(null)}>{copy.cancel}</button>
                  <button type="submit" className="knowledge-button" disabled={!!busy}>{copy.embeddingSave}</button>
                  <button type="button" className="knowledge-button knowledge-primary" disabled={!!busy || embeddingDirty || !personalBase.sourceCount || !embEnabled || !embModel.trim()} onClick={() => buildEmbeddings(personalBase)}>{copy.embeddingBuild}</button>
                </div>
              </form>}
              {panel === "web" && busy !== "web" && <WebImportForm key={personalBase.id} copy={copy} onCancel={() => selectPanel(null)}
                onImport={(url, recursive, depth, limit) => void perform("web", async () => {
                  upsertBase(await knowledgeImportUrl(personalBase.id, url, recursive, depth, limit));
                  setPanel(null);
                })} />}
              {(busy === "web" || busy === "files" || busy === "folder" || busy === "embedding") && <div className="knowledge-progress">
                <p role="status">
                  {busy === "embedding" ? copy.embeddingBuilding : copy.importing}
                  {progress?.total ? ` ${progress.current}/${progress.total}` : ""}
                  {progress?.fileName ? ` · ${progress.fileName}` : ""}
                </p>
                <button type="button" className="knowledge-button" onClick={() => void (busy === "web" ? knowledgeCancelImportUrl(personalBase.id) : knowledgeCancelImport(personalBase.id)).catch((err) => setError(errorMessage(err, copy)))}>{copy.cancel}</button>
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
                    const badge = getSourceStatusBadge(source, copy);
                    const diagnostic = getSourceDiagnosticText(source);
                    const confirming = confirmDeleteSourceId === source.id;
                    return <li key={source.id} data-source-id={source.id}>
                      <IconFile className="h-4 w-4" aria-hidden="true" />
                      <div className="knowledge-source-main">
                        <div className="knowledge-source-title" title={source.title}>
                          <strong>{source.title}</strong>
                          {badge && <span className={`knowledge-badge${badge.tone === "danger" ? " knowledge-badge-danger" : badge.tone === "warn" ? " knowledge-badge-warn" : ""}`}>{badge.label}</span>}
                        </div>
                        {diagnostic && <span className="knowledge-source-diag">{diagnostic}</span>}
                      </div>
                      <small className="knowledge-source-size">{formatSize(source.size)}</small>
                      <div className="knowledge-source-actions">
                        <button type="button" className="knowledge-button knowledge-icon-button" disabled={!!busy} aria-label={`${copy.previewSource} ${source.title}`} title={copy.previewSource} onClick={() => openSourcePreview(personalBase, source.id, 0)}>
                          <IconFileText className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button type="button" className="knowledge-button knowledge-icon-button" disabled={!!busy} aria-label={`${copy.reindexSource} ${source.title}`} title={copy.reindexSource} onClick={() => reindexSingleSource(personalBase, source.id)}>
                          <IconRefresh className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button type="button" className="knowledge-button knowledge-icon-button knowledge-danger" disabled={!!busy} aria-label={`${copy.deleteSource} ${source.title}`} title={copy.deleteSource} onClick={() => setConfirmDeleteSourceId(confirming ? null : source.id)}>
                          <IconTrash className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      {confirming && <div className="knowledge-source-confirm">
                        <button type="button" className="knowledge-button" disabled={!!busy} onClick={() => setConfirmDeleteSourceId(null)}>{copy.cancel}</button>
                        <button type="button" className="knowledge-button knowledge-danger" disabled={!!busy} onClick={() => deleteSingleSource(personalBase, source.id)}>{copy.confirmDeleteSource}</button>
                      </div>}
                    </li>;
                  })}</ul> : <p className="knowledge-muted" role="status">{copy.loading}</p>}
              </div>
              {inspection && <section className="knowledge-inspector" aria-label={`${copy.inspectTitle} ${inspection.source.title}`}>
                <div className="knowledge-inspector-head">
                  <div>
                    <h4>{copy.inspectTitle} · {inspection.source.title}</h4>
                    <p className="knowledge-muted">{copy.inspectStats(inspection.totalChunks, inspection.totalChars.toLocaleString(locale), inspection.embeddedChunks)}</p>
                  </div>
                  <button type="button" className="knowledge-button knowledge-icon-button" aria-label={copy.closePreview} title={copy.closePreview} onClick={() => setInspection(null)}>
                    <IconClose className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
                {inspection.outline.length > 0 && <div>
                  <h5 className="knowledge-section-label" style={{ marginBottom: 6 }}>{copy.inspectOutline}</h5>
                  <div className="knowledge-outline">
                    {inspection.outline.slice(0, 40).map((entry) => (
                      <button key={entry.chunkId} type="button" onClick={() => openSourcePreview(personalBase, inspection.source.id, entry.chunkIndex)}>
                        {entry.heading}{entry.page != null ? ` · p.${entry.page}` : ""}
                      </button>
                    ))}
                  </div>
                </div>}
                <div>
                  <h5 className="knowledge-section-label" style={{ marginBottom: 6 }}>{copy.inspectChunks}</h5>
                  {inspection.chunks.length === 0 ? <p className="knowledge-muted">{copy.inspectEmpty}</p> : <div className="knowledge-chunk-list">
                    {inspection.chunks.map((chunk) => (
                      <article key={chunk.chunkId} className="knowledge-chunk">
                        <div className="knowledge-chunk-meta">
                          <span>#{chunk.chunkIndex + 1}</span>
                          {chunk.heading && <span>{chunk.heading}</span>}
                          {chunk.page != null && <span>p.{chunk.page}</span>}
                          {chunk.embeddingStatus === "ready" && <span>{copy.semanticMatch}</span>}
                        </div>
                        <pre>{chunk.text}</pre>
                      </article>
                    ))}
                  </div>}
                </div>
                {inspection.totalChunks > 8 && <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" disabled={!!busy || inspectOffset === 0} onClick={() => openSourcePreview(personalBase, inspection.source.id, Math.max(0, inspectOffset - 8))}>{copy.inspectPrev}</button>
                  <button type="button" className="knowledge-button" disabled={!!busy || inspectOffset + 8 >= inspection.totalChunks} onClick={() => openSourcePreview(personalBase, inspection.source.id, inspectOffset + 8)}>{copy.inspectNext}</button>
                </div>}
              </section>}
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
