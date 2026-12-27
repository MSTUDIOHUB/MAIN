import { analyzeReview, reviewText, type EditModeReport } from "./canvasStructureReview";

/** Read-only static C#, GDScript, TS/JS or Markdown index produced by the workspace scanner, never by the model. */
export type StructureDomain = "csharp" | "gdscript" | "markdown" | "typescript";
export type BrokenLinkReason = "missing_file" | "missing_anchor" | "ambiguous";
export interface StructureBrokenLink {
  source: number;
  line: number;
  target: string;
  reason: BrokenLinkReason;
}
export type StructureKind = "inherits" | "implements" | "calls" | "creates" | "uses" | "links" | "embeds" | "references";
export type RelationFilter = "all" | "contracts" | "calls" | "uses";
export type StructureLink = [from: number, to: number, kind: StructureKind, line: number, caller: string, callee: string];

export interface StructureType {
  file: number;
  name: string;
  namespace: string;
  arity: number;
  kind: "class" | "interface" | "struct" | "enum" | "record" | "delegate" | "doc" | "code" | "module" | "script" | "autoload" | "scene";
  line: number;
  methods: [name: string, line: number][];
  methodHashes?: string[];
  /** Zero denotes a plain test, a positive count denotes explicit TestCases,
   * null represents a discovered test outside the runnable subset. */
  tests?: [methodIndex: number, variants: number | null][];
  tags?: string[];
}
export interface StructureSnapshot {
  domain?: StructureDomain;
  scope: string;
  capturedAt: number;
  revision?: string;
  editor?: string;
  files: { path: string; assembly: number | null; digest?: string }[];
  assemblies: { name: string; path: string; digest?: string; references: number[]; external: number }[];
  types: StructureType[];
  links: StructureLink[];
  brokenLinks?: StructureBrokenLink[];
  skipped: number;
  ambiguous: number;
  truncated: boolean;
}
export interface StructureRequest {
  path: string;
  domain?: StructureDomain;
  symbol?: string;
  includeExtras: boolean;
  relation: RelationFilter;
  snapshot?: StructureSnapshot;
  /** Absent until review is first opened. False returns to the graph while tracking changes. */
  review?: boolean;
  baseline?: StructureSnapshot;
  report?: EditModeReport;
  /** Explicit board output. Opening review alone never changes an existing wire. */
  metric?: "failures";
  folder?: string;
  focus?: number;
  method?: string;
  /** Indices of the direct calls or links followed by the user. */
  trail?: number[];
  selected?: number;
}
export const isMarkdownStructure = (data?: StructureSnapshot, domain?: StructureDomain) =>
  (data?.domain ?? domain) === "markdown";
export const isGdscriptStructure = (data?: StructureSnapshot, domain?: StructureDomain) =>
  (data?.domain ?? domain) === "gdscript";
export const isTypescriptStructure = (data?: StructureSnapshot, domain?: StructureDomain) =>
  (data?.domain ?? domain) === "typescript";
export const relationLabels = {
  zh: { implements: "实现", inherits: "继承", calls: "调用", creates: "创建", uses: "引用", links: "链接", embeds: "嵌入", references: "引用文件" },
  en: { implements: "implements", inherits: "inherits", calls: "calls", creates: "creates", uses: "uses", links: "links", embeds: "embeds", references: "references" },
};
export const filterLabels = {
  zh: { all: "全部", contracts: "继承与实现", calls: "调用与创建", uses: "类型引用" },
  en: { all: "All", contracts: "Inheritance & interfaces", calls: "Calls & creation", uses: "Type uses" },
};
export const markdownFilterLabels = {
  zh: { all: "全部", calls: "文档互链", uses: "代码引用" },
  en: { all: "All", calls: "Doc links", uses: "Code refs" },
};
export const brokenReasonLabels = {
  zh: { missing_file: "文件不存在", missing_anchor: "锚点未找到", ambiguous: "重名歧义" },
  en: { missing_file: "Missing file", missing_anchor: "Missing heading", ambiguous: "Ambiguous link" },
};

export function isStructurePath(path: unknown): path is string {
  return typeof path === "string" && (path === "" || (path.trim() === path && new TextEncoder().encode(path).length <= 512 &&
    !/[\u0000-\u001f\u007f\\:]/.test(path) && !/\.(?:asmref|csproj|sln|json|txt|py|exe|dll)$/i.test(path)
    && path.split("/").every(p => p && !p.startsWith(".") && !p.endsWith("~")
      && !/^(?:Library|Logs|obj|bin|node_modules|Temp|UserSettings|Build|build|dist|out|target|coverage|PackageCache|vendor|Binaries|DerivedDataCache|Intermediate|Saved|test-results)$/.test(p))));
}

export function typeName(t: StructureType) {
  return t.name + (t.arity ? "<" + ",".repeat(t.arity - 1) + ">" : "");
}
export const parentDir = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const isExtra = (path: string) =>
  /(^|\/)(?:__tests__|tests?|editor|addons)(\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(^|\/)(?:test_[^/]+|[^/]+_test)\.gd$/i.test(path);
const qualified = (type: StructureType) => [type.namespace, typeName(type)].filter(Boolean).join(".");

/** Numeric IDs belong to a single scan. A rescan must never select a different type by accident. */
export function withStructure(req: StructureRequest, snapshot: StructureSnapshot): Partial<StructureRequest> {
  const markdown = isMarkdownStructure(snapshot, req.domain);
  const gdscript = isGdscriptStructure(snapshot, req.domain);
  const typescript = isTypescriptStructure(snapshot, req.domain);
  const { types, files } = snapshot;
  const previous = req.focus === undefined ? undefined : req.snapshot?.types[req.focus];
  const symbol = previous ? [qualified(previous), req.method].filter(Boolean).join(".") : req.symbol?.replace(/\(\)$/, "");
  const all = types.map((t, id) => ({ t, id, path: files[t.file].path }));
  const names = (t: StructureType) => [qualified(t), typeName(t), t.name, [t.namespace, t.name].filter(Boolean).join(".")];
  let method = previous ? req.method : undefined;
  let matches = all.filter(({ t, path }) => {
    if (previous) {
      if (markdown) {
        return path === req.snapshot!.files[previous.file].path && t.kind === previous.kind
          && (!method || t.methods.some(([m]) => m === method));
      }
      return path === req.snapshot!.files[previous.file].path && qualified(t) === qualified(previous)
        && (!method || t.methods.some(([m]) => m === method));
    }
    if (symbol) return names(t).includes(symbol);
    return !req.snapshot && path === req.path;
  });
  // Prefer a fully qualified type over a type.method interpretation.
  if (symbol?.includes(".") && !matches.length && !previous && !markdown) {
    const split = symbol.lastIndexOf(".");
    method = symbol.slice(split + 1);
    matches = all.filter(({ t }) => names(t).includes(symbol.slice(0, split)) && t.methods.some(([m]) => m === method));
  }
  const baseFileStem = fileName(req.path).replace(/\.(?:cs|gd|tscn|md|markdown|[cm]?[jt]s|[jt]sx)$/i, "");
  const candidates = matches.length > 1 ? matches.filter(m => m.path === req.path &&
    (symbol || m.t.name === baseFileStem || (markdown && m.t.kind === "doc") || (typescript && m.t.kind === "module"))) : matches;
  const selected = candidates.length === 1 ? candidates[0] : undefined;
  const folder = req.folder !== undefined && files.some(f => parentDir(f.path) === req.folder) ? req.folder
    : !req.snapshot && !symbol && !selected && matches.length ? parentDir(req.path) : undefined;
  // The first snapshot in review mode is the baseline. Avoid storing an
  // identical second copy until there is actually a change.
  const base = req.baseline ?? (req.review !== undefined ? req.snapshot : undefined);
  const sameDomain = (base?.domain ?? "csharp") === (snapshot.domain ?? "csharp");
  return {
    ...(markdown ? { domain: "markdown" as const } : gdscript ? { domain: "gdscript" as const } : typescript ? { domain: "typescript" as const } : {}),
    baseline: sameDomain && base?.revision && snapshot.revision && base.scope === snapshot.scope && (req.baseline || base.revision !== snapshot.revision)
      ? base : undefined,
    snapshot, focus: selected?.id, folder: selected ? undefined : folder,
    selected: undefined, trail: undefined, symbol: selected ? undefined : symbol, method: selected ? method : undefined,
    relation: markdown ? (req.relation === "contracts" ? "all" : req.relation) : (selected && method ? "calls" : req.relation),
    includeExtras: markdown ? false : (req.includeExtras || isExtra(selected?.path ?? folder ?? snapshot.scope)
      || files.every(f => isExtra(f.path))),
  };
}

export interface TypeGroup {
  folder: string;
  assembly: number | null;
  ids: number[];
}
export interface StructurePeer { id: number; evidence: number[] }

const rank: Record<StructureKind, number> = {
  implements: 0, inherits: 1, calls: 2, creates: 3, uses: 4, links: 2, embeds: 3, references: 4,
};
function accepts(kind: StructureKind, filter: RelationFilter) {
  if (filter === "all") return true;
  if (kind === "links" || kind === "embeds") return filter === "calls";
  if (kind === "references") return filter === "uses";
  return filter === (rank[kind] < 2 ? "contracts" : kind === "uses" ? "uses" : "calls");
}

/** Output is a type count, never a count of methods, paths or repeated call sites. */
export function analyzeStructure(req: StructureRequest) {
  const data = req.snapshot!;
  const markdown = isMarkdownStructure(data, req.domain);
  const gdscript = isGdscriptStructure(data, req.domain);
  const typescript = isTypescriptStructure(data, req.domain);
  const { files, types, links } = data;
  const review = req.review || (!markdown && !gdscript && req.metric) ? analyzeReview(req) : undefined;
  const visible = markdown ? files.map(() => true) : files.map(f => req.includeExtras || !isExtra(f.path));
  const active = types.map((_, id) => id).filter(i => visible[types[i].file]);
  const focus = req.focus !== undefined && active.includes(req.focus) ? req.focus : undefined;
  const groups = new Map<string, TypeGroup>();
  const neighbors = new Map<number, StructurePeer>();
  const degree = types.map(() => new Set<number>());
  for (const id of active) {
    const { path, assembly } = files[types[id].file];
    const folder = parentDir(path);
    if (!groups.has(folder)) groups.set(folder, { folder, assembly, ids: [] });
    groups.get(folder)!.ids.push(id);
  }
  links.forEach(([a, b, kind, , caller, callee], index) => {
    if (!visible[types[a].file] || !visible[types[b].file]) return;
    degree[a].add(b);
    degree[b].add(a);
    if ((a !== focus && b !== focus) || !accepts(kind, req.relation)) return;
    if (req.method && (a === focus ? caller : callee) !== req.method) return;
    const id = a === focus ? b : a;
    if (!neighbors.has(id)) neighbors.set(id, { id, evidence: [] });
    neighbors.get(id)!.evidence.push(index);
  });
  const byDegree = (a: number, b: number) => degree[b].size - degree[a].size || types[a].name.localeCompare(types[b].name);
  const byEvidence = (i: number, j: number) => rank[links[i][2]] - rank[links[j][2]] || links[i][3] - links[j][3];
  const peers = Array.from(neighbors.values());
  for (const p of peers) p.evidence.sort(byEvidence);
  // When tracing a method, prefer the next call over the site we came from.
  const direction = (p: StructurePeer) => req.method && links[p.evidence[0]][0] === focus ? 0 : 1;
  peers.sort((a, b) => rank[links[a.evidence[0]][2]] - rank[links[b.evidence[0]][2]]
    || direction(a) - direction(b)
    || b.evidence.length - a.evidence.length || types[a.id].name.localeCompare(types[b.id].name));
  const folders = Array.from(groups.values());
  for (const g of folders) g.ids.sort(byDegree);
  const assemblies = Array.from(new Set(folders.map(g => g.assembly))).map(id => ({
    id, definition: id === null ? undefined : data.assemblies[id],
    folders: folders.filter(g => g.assembly === id).sort((a, b) => byDegree(a.ids[0], b.ids[0])),
  })).sort((a, b) => b.folders.length - a.folders.length);
  const group = req.folder === undefined ? undefined : groups.get(req.folder);
  const brokenLinks = data.brokenLinks ?? [];
  const focusedBrokenLinks = focus !== undefined ? brokenLinks.filter(b => b.source === focus) : brokenLinks;
  const orphanIds = markdown ? active.filter(id => types[id].kind === "doc" && degree[id].size === 0).sort((a, b) => types[a].name.localeCompare(types[b].name)) : [];
  const docCount = markdown ? active.filter(id => types[id].kind === "doc").length : 0;
  const codeCount = markdown ? active.filter(id => types[id].kind === "code").length : 0;
  const autoloadIds = gdscript ? active.filter(id => types[id].kind === "autoload").sort((a, b) => types[a].name.localeCompare(types[b].name)) : [];
  const scriptCount = gdscript ? active.filter(id => types[id].kind !== "scene").length : 0;
  const sceneCount = gdscript ? active.filter(id => types[id].kind === "scene").length : 0;
  const count = focus !== undefined ? peers.length : group?.ids.length ?? (markdown ? docCount : active.length);
  return {
    data, markdown, gdscript, typescript, review, searchAll: !!req.review && !markdown, active: active.sort(byDegree),
    assemblies, folders, group, peers, focus, method: req.method, count, trail: req.trail ?? [],
    fileCount: visible.filter(Boolean).length, degrees: degree.map(set => set.size),
    brokenLinks, focusedBrokenLinks, orphanIds, docCount, codeCount,
    autoloadIds, scriptCount, sceneCount,
  };
}
export type StructureView = ReturnType<typeof analyzeStructure>;

/** Resolve search results to declarations. Overloads share one method filter. */
export function structureMatches(view: StructureView, query: string) {
  const { data, group, active } = view;
  const results: { id: number; method?: string; line: number; rank: number }[] = [];
  const needle = query.trim().toLowerCase();
  const bare = needle.replace(/\(\)$/, "");
  const candidates = view.searchAll ? data.types.keys() : active;
  for (const id of needle ? candidates : group?.ids ?? []) {
    const t = data.types[id];
    if (!needle) {
      results.push({ id, line: t.line, rank: 0 });
      continue;
    }
    const name = t.name.toLowerCase();
    const full = qualified(t).toLowerCase();
    const exact = needle === name || needle === typeName(t).toLowerCase() || needle === full;
    const tagMatch = !!t.tags?.some(tag => tag.toLowerCase().includes(needle.replace(/^#/, "")));
    if (exact || full.includes(needle) || data.files[t.file].path.toLowerCase().includes(needle) || tagMatch) {
      results.push({ id, line: t.line, rank: exact ? 0 : name.includes(needle) ? 2 : tagMatch ? 2 : 3 });
    }
    if (!bare) continue;
    const seen = new Set<string>();
    for (const [method, line] of t.methods) {
      if (seen.has(method)) continue;
      seen.add(method);
      const m = method.toLowerCase();
      const precise = bare === m || bare === name + "." + m || bare === full + "." + m;
      if (precise || m.includes(bare) || (bare.includes(".") && (name + "." + m).startsWith(bare))) {
        results.push({ id, method, line, rank: precise ? 1 : 3 });
      }
    }
  }
  return results.sort((a, b) => a.rank - b.rank);
}

export function linkCaption(data: StructureSnapshot, index: number) {
  const [a, b, kind, , caller, callee] = data.links[index];
  const sep = isMarkdownStructure(data) ? " · " : ".";
  const from = typeName(data.types[a]) + (caller ? sep + caller : "");
  const to = typeName(data.types[b]) + (callee ? sep + callee : "");
  return { from, to, kind };
}

/** Trace explicit directed calls or links only. A different member starts a new path,
 * and going back to a previous node never implies a reverse edge. */
export function followCall(view: StructureView, index: number): Partial<StructureRequest> {
  const { data, focus, trail, markdown } = view;
  const [a, b, kind, , caller, callee] = data.links[index];
  const forward = a === focus;
  const next = forward ? b : a;
  const member = forward ? callee : caller;
  if (markdown) {
    const isDocLink = kind === "links" || kind === "embeds" || kind === "references";
    const heading = kind !== "references" && data.types[next].methods.some(([m]) => m === member) ? member : undefined;
    const result: Partial<StructureRequest> = { focus: next, method: heading, selected: undefined, trail: undefined };
    if (!isDocLink) return result;
    const back = trail.findIndex(i => data.links[i][0] === next && (!heading || data.links[i][4] === heading));
    if (back >= 0) result.trail = trail.slice(0, back);
    else if (forward) {
      const prev = trail.length && data.links[trail[trail.length - 1]];
      const continuous = prev && prev[1] === a;
      result.trail = [...(continuous ? trail : []), index].slice(-8);
    }
    return result;
  }
  const method = kind === "calls" && data.types[next].methods.some(([m]) => m === member) ? member : undefined;
  const result: Partial<StructureRequest> = { focus: next, method, selected: undefined, trail: undefined };
  if (!method || !caller) return result;
  const back = trail.findIndex(i => data.links[i][0] === next && data.links[i][4] === member);
  if (back >= 0) result.trail = trail.slice(0, back);
  else if (forward) {
    const prev = trail.length && data.links[trail[trail.length - 1]];
    const continuous = prev && prev[1] === a && prev[5] === caller;
    result.trail = [...(continuous ? trail : []), index].slice(-8);
  }
  return result;
}

export const PAGE_SIZE = 10;
/** Balance a star around its center while keeping incoming links on the left when possible. */
export function structurePage(view: StructureView, page: number) {
  const { data, focus, peers } = view;
  const batch = peers.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const incoming = batch.filter(p => data.links[p.evidence[0]][1] === focus);
  const outgoing = batch.filter(p => data.links[p.evidence[0]][0] === focus);
  if (batch.length === 1 || (incoming.length && outgoing.length && Math.max(incoming.length, outgoing.length) <= PAGE_SIZE / 2))
    return [incoming, outgoing];
  const sorted = [...incoming, ...outgoing];
  const mid = Math.ceil(sorted.length / 2);
  return [sorted.slice(0, mid), sorted.slice(mid)];
}

export function structureText(req: StructureRequest, view: StructureView, language: "zh" | "en") {
  const zh = language === "zh";
  const { data, markdown, focus, group, assemblies, peers } = view;
  const type = focus !== undefined ? data.types[focus] : undefined;
  if (markdown) {
    const parts = [
      zh ? "画布 · 项目文档图谱 · 本地静态快照" : "Canvas · Markdown knowledge map · Local static snapshot",
      [data.scope || (zh ? "当前项目" : "Current project"), new Date(data.capturedAt).toISOString()].join(" · "),
    ];
    if (data.truncated || data.skipped || data.ambiguous) parts.push(zh
      ? `部分结果 · 异常或跳过 ${data.skipped} · 歧义 ${data.ambiguous}`
      : `Partial · ${data.skipped} issues or skipped · ${data.ambiguous} ambiguous`);
    if (view.review) return reviewText(req, language, view.review);
    if (type) {
      const loc = type.methods.find(([name]) => name === req.method)?.[1] ?? type.line;
      parts.push(`${[typeName(type), req.method].filter(Boolean).join(" · ")} · ${data.files[type.file].path}:${loc}`);
      if (type.tags?.length) parts.push((zh ? "标签：" : "Tags: ") + type.tags.map(tag => "#" + tag).join(" "));
      parts.push(`${markdownFilterLabels[language][req.relation === "contracts" ? "all" : req.relation]} · ${view.count} ${zh ? "个关联节点" : "related items"}`);
      const evidence = peers.map(p => req.selected !== undefined && p.evidence.includes(req.selected) ? req.selected : p.evidence[0]);
      if (req.selected !== undefined && evidence.includes(req.selected)) evidence.unshift(...evidence.splice(evidence.indexOf(req.selected), 1));
      for (const i of new Set([...view.trail, ...evidence.slice(0, 12)])) {
        const { from, to, kind } = linkCaption(data, i);
        const [a, , , line] = data.links[i];
        parts.push(`${from} → ${to} · ${relationLabels[language][kind]} · ${data.files[data.types[a].file].path}:${line}`);
      }
      if (evidence.length > 12) parts.push("…");
    } else if (group) {
      parts.push(`${group.folder || "/"} · ${view.count} ${zh ? "个文档" : "docs"}`);
      for (const id of group.ids.slice(0, 20)) {
        const t = data.types[id];
        parts.push(`${t.kind === "code" ? "[code] " : ""}${typeName(t)} · ${data.files[t.file].path}:${t.line}`);
      }
      if (group.ids.length > 20) parts.push("…");
    } else {
      parts.push(zh
        ? `${view.docCount} 篇文档 · ${data.links.length} 条链接 · ${view.codeCount} 个关联代码 · ${view.brokenLinks.length} 处断链 · ${view.orphanIds.length} 篇孤立`
        : `${view.docCount} docs · ${data.links.length} links · ${view.codeCount} code refs · ${view.brokenLinks.length} broken · ${view.orphanIds.length} orphan`);
      for (const g of view.folders.slice(0, 16)) {
        parts.push(`${g.folder || "/"} (${g.ids.length})`);
      }
      if (view.folders.length > 16) parts.push("…");
    }
    for (const b of view.focusedBrokenLinks.slice(0, 15)) {
      const srcPath = data.files[data.types[b.source].file].path;
      parts.push(`[${brokenReasonLabels[language][b.reason]}] ${srcPath}:${b.line} → ${b.target}`);
    }
    if (view.focusedBrokenLinks.length > 15) parts.push("…");
    return parts.join("\n").slice(0, 4000);
  }
  const parts = [
    view.gdscript
      ? (zh ? "画布 · GDScript 代码结构 · 本地静态快照" : "Canvas · GDScript structure · Local static snapshot")
      : view.typescript
      ? (zh ? "画布 · TS/JS 代码结构 · 本地静态快照" : "Canvas · TS/JS structure · Local static snapshot")
      : (zh ? "画布 · C# 代码结构 · 本地静态快照" : "Canvas · C# structure · Local static snapshot"),
    [data.scope || (zh ? "当前项目" : "Current project"), req.includeExtras
      ? (zh ? "含编辑器和测试" : "Including editor and tests") : (zh ? "排除编辑器和测试" : "Excluding editor and tests"),
    new Date(data.capturedAt).toISOString()].join(" · ")];
  if (data.truncated || data.skipped || data.ambiguous) parts.push(zh
    ? `部分结果 · 异常或跳过 ${data.skipped} · 歧义 ${data.ambiguous}`
    : `Partial · ${data.skipped} issues or skipped · ${data.ambiguous} ambiguous`);
  if (view.review) return reviewText(req, language, view.review);
  if (type) {
    const loc = type.methods.find(([name]) => name === req.method)?.[1] ?? type.line;
    parts.push(`${[qualified(type), req.method].filter(Boolean).join(".")} · ${data.files[type.file].path}:${loc}`,
      `${filterLabels[language][req.relation]} · ${view.count} ${zh ? "个关联顶层类型" : "related top-level types"}`);
    const evidence = peers.map(p => req.selected !== undefined && p.evidence.includes(req.selected) ? req.selected : p.evidence[0]);
    if (req.selected !== undefined && evidence.includes(req.selected)) evidence.unshift(...evidence.splice(evidence.indexOf(req.selected), 1));
    for (const i of new Set([...view.trail, ...evidence.slice(0, 12)])) {
      const { from, to, kind } = linkCaption(data, i);
      const [a, , , line] = data.links[i];
      parts.push(`${from} → ${to} · ${relationLabels[language][kind]} · ${data.files[data.types[a].file].path}:${line}`);
    }
    if (evidence.length > 12) parts.push("…");
  } else if (group) {
    parts.push(`${group.folder || "/"} · ${view.count} ${zh ? "个类型" : "types"}`);
    for (const id of group.ids.slice(0, 20)) {
      const t = data.types[id];
      parts.push(`${t.kind} ${qualified(t)} · ${data.files[t.file].path}:${t.line}`);
    }
    if (group.ids.length > 20) parts.push("…");
  } else {
    if (view.gdscript) {
      parts.push(zh
        ? `${view.scriptCount} 个脚本 · ${view.sceneCount} 个场景 · ${view.autoloadIds.length} 个 Autoload`
        : `${view.scriptCount} scripts · ${view.sceneCount} scenes · ${view.autoloadIds.length} autoloads`);
      if (view.autoloadIds.length) {
        parts.push("Autoload: " + view.autoloadIds.slice(0, 12).map(id => typeName(data.types[id])).join(", "));
      }
      for (const g of view.folders.slice(0, 16)) {
        parts.push(`${g.folder || "/"} (${g.ids.length})`);
      }
      if (view.folders.length > 16) parts.push("…");
    } else if (view.typescript) {
      parts.push(zh ? `${view.fileCount} 个模块文件 · ${view.count} 个模块与类型` : `${view.fileCount} module files · ${view.count} modules & types`);
      for (const g of view.folders.slice(0, 16)) {
        parts.push(`${g.folder || "/"} (${g.ids.length})`);
      }
      if (view.folders.length > 16) parts.push("…");
    } else {
      parts.push(zh ? `${view.fileCount} 个文件 · ${view.count} 个顶层类型` : `${view.fileCount} files · ${view.count} top-level types`);
      for (const { definition, folders } of assemblies.slice(0, 12)) {
        const refs = definition?.references.map(i => data.assemblies[i].name);
        parts.push((definition?.name ?? (zh ? "无显式程序集" : "No explicit assembly")) + (refs?.length ? " → " + refs.join(", ") : ""),
          folders.slice(0, 16).map(g => `${fileName(g.folder) || "/"} (${g.ids.length})`).join(", ") + (folders.length > 16 ? " …" : ""));
      }
      if (assemblies.length > 12) parts.push("…");
    }
  }
  return parts.join("\n").slice(0, 4000);
}

/** Infers a 1-based inclusive line slice for a focused type, doc heading, or method. */
export function inferStructureSliceRange(
  data: StructureSnapshot,
  focus: number,
  method?: string,
  fileContent?: string,
): { startLine: number; endLine: number; symbol: string } {
  const t = data.types[focus];
  if (!t) return { startLine: 1, endLine: 1, symbol: "" };
  const markdown = isMarkdownStructure(data);
  const gdscript = isGdscriptStructure(data);
  const symbol = method
    ? (markdown ? `${t.name} · ${method}` : `${typeName(t)}.${method}`)
    : typeName(t);
  const methodLine = method ? t.methods.find(([m]) => m === method)?.[1] : undefined;
  const startLine = Math.max(1, methodLine ?? t.line ?? 1);

  if (fileContent !== undefined) {
    const lines = fileContent.split(/\r?\n/);
    const total = Math.max(1, lines.length);
    const start = Math.min(startLine, total);
    if (!method && (markdown || gdscript)) {
      return { startLine: 1, endLine: total, symbol };
    }
    if (markdown) {
      const heading = /^(#{1,6})\s+/.exec(lines[start - 1] ?? "");
      if (!heading) return { startLine: start, endLine: total, symbol };
      const level = heading[1].length;
      let fence: string | null = null;
      let end = total;
      for (let i = start; i < total; i += 1) {
        const line = lines[i];
        const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trimStart());
        if (fenceMatch) {
          const ch = fenceMatch[1][0];
          if (!fence) fence = ch;
          else if (fence === ch) fence = null;
          continue;
        }
        if (fence) continue;
        const nextHeading = /^(#{1,6})\s+/.exec(line);
        if (nextHeading && nextHeading[1].length <= level) {
          end = i;
          break;
        }
      }
      while (end > start && !lines[end - 1].trim()) end -= 1;
      return { startLine: start, endLine: Math.max(start, end), symbol };
    }
    if (gdscript) {
      const indentWidth = (s: string) => {
        let w = 0;
        for (const ch of s) {
          if (ch === " ") w += 1;
          else if (ch === "\t") w += 4;
          else break;
        }
        return w;
      };
      const baseIndent = indentWidth(lines[start - 1] ?? "");
      let end = total;
      for (let i = start; i < total; i += 1) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (indentWidth(lines[i]) <= baseIndent && !trimmed.startsWith("@")) {
          end = i;
          break;
        }
      }
      while (end > start && !lines[end - 1].trim()) end -= 1;
      return { startLine: start, endLine: Math.max(start, end), symbol };
    }
    // Brace-delimited languages (C#, TS, JS).
    let depth = 0;
    let sawOpen = false;
    let inString: string | null = null;
    let inBlockComment = false;
    for (let i = start - 1; i < total; i += 1) {
      const line = lines[i];
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        const next = line[j + 1];
        if (inBlockComment) {
          if (ch === "*" && next === "/") { inBlockComment = false; j += 1; }
          continue;
        }
        if (inString) {
          if (ch === "\\") { j += 1; continue; }
          if (ch === inString) inString = null;
          continue;
        }
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") { inBlockComment = true; j += 1; continue; }
        if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
        if (ch === "{") { depth += 1; sawOpen = true; }
        else if (ch === "}") {
          depth -= 1;
          if (sawOpen && depth <= 0) {
            return { startLine: start, endLine: i + 1, symbol };
          }
        } else if (!sawOpen && ch === ";" && i - (start - 1) <= 5) {
          return { startLine: start, endLine: i + 1, symbol };
        }
      }
    }
    return { startLine: start, endLine: Math.min(total, start + 40), symbol };
  }

  const nextMethodLine = t.methods
    .map(([, l]) => l)
    .filter(l => l > startLine)
    .sort((a, b) => a - b)[0];
  return {
    startLine,
    endLine: nextMethodLine ? Math.max(startLine, nextMethodLine - 1) : startLine + 40,
    symbol,
  };
}
