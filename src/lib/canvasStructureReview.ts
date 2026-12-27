import { brokenReasonLabels, isGdscriptStructure, isMarkdownStructure, isTypescriptStructure, type StructureBrokenLink, type StructureRequest, type StructureSnapshot, type StructureType } from "./canvasStructure";

export type EditModeOutcome = "passed" | "failed" | "skipped" | "inconclusive";
export interface EditModeReport {
  revision: string;
  finishedAt: number;
  cases: Record<string, EditModeOutcome[]>;
  summaries?: Record<string, string>;
}
export const MAX_EDITMODE_METHODS = 24;
export const outcomeLabels = {
  zh: { passed: "通过", failed: "失败", skipped: "跳过", inconclusive: "未定", pending: "未运行", stale: "已过期" },
  en: { passed: "Passed", failed: "Failed", skipped: "Skipped", inconclusive: "Inconclusive", pending: "Not run", stale: "Stale" },
};
export const changeLabels = {
  zh: { added: "新增", modified: "修改", removed: "移除" },
  en: { added: "Added", modified: "Modified", removed: "Removed" },
};

/** Count cases that actually ran separately from methods without a report. */
export function outcomeSummary(outcomes: EditModeOutcome[], language: "zh" | "en", pendingMethods = 0) {
  const counts = { passed: 0, failed: 0, skipped: 0, inconclusive: 0 };
  for (const outcome of outcomes) counts[outcome]++;
  const labels = outcomeLabels[language];
  const parts = (["passed", "failed", "skipped", "inconclusive"] as const)
    .filter(s => counts[s] > 0 || s === "passed" || s === "failed")
    .map(s => counts[s] + " " + labels[s].toLowerCase());
  if (pendingMethods) parts.push(pendingMethods + (language === "zh" ? " 个方法未运行"
    : pendingMethods === 1 ? " method not run" : " methods not run"));
  return parts.join(" · ");
}

type Change = keyof typeof changeLabels.en;
interface MemberChange {
  change: Change;
  focus?: number;
  type: string;
  method: string;
  line: number;
}
interface FileChange {
  path: string;
  change: Change;
  members: MemberChange[];
}
export interface ReviewCall {
  path: string;
  line: number;
  from: string;
  to: string;
  incoming: boolean;
  change?: Change;
  test?: {
    name: string; method: string; eligible: boolean; count: number;
    outcomes: EditModeOutcome[]; result: EditModeOutcome | "pending" | "stale";
  };
}

const qualified = (t: StructureType) => [t.namespace, t.name].filter(Boolean).join(".");
const keyOf = (data: StructureSnapshot, t: StructureType) => [data.files[t.file].path, t.namespace, t.name, t.arity].join("\0");
const signature = (data: StructureSnapshot, t: StructureType, method: string) =>
  isMarkdownStructure(data) ? t.name + (method ? " · " + method : "") : t.name + (method ? "." + method : "");

function members(data: StructureSnapshot, paths: Set<string>) {
  const map = new Map<string, { path: string; member: Omit<MemberChange, "change">; hashes: string[] }>();
  data.types.forEach((t, focus) => {
    const path = data.files[t.file].path;
    if (!paths.has(path)) return;
    const key = keyOf(data, t);
    t.methods.forEach(([method, line], i) => {
      const id = key + "\0" + method;
      // A method selection in the structure graph includes all its overloads.
      if (!map.has(id)) map.set(id, { path, member: { focus, type: t.name, method, line }, hashes: [] });
      map.get(id)!.hashes.push(t.methodHashes?.[i] ?? "");
    });
  });
  return map;
}

function changesBetween(base: StructureSnapshot, data: StructureSnapshot): FileChange[] {
  const entries = (s: StructureSnapshot) => new Map([...s.files, ...s.assemblies].map(f => [f.path, f.digest]));
  const before = entries(base);
  const after = entries(data);
  const files = new Map<string, FileChange>();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path)) files.set(path, {
      path, members: [], change: !after.has(path) ? "removed" : before.has(path) ? "modified" : "added",
    });
  }
  const paths = new Set(files.keys());
  const left = members(base, paths);
  const right = members(data, paths);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const previous = left.get(id);
    const current = right.get(id);
    if (previous && current && previous.hashes.sort().join() === current.hashes.sort().join()) continue;
    const { path, member } = (current ?? previous)!;
    files.get(path)!.members.push({ ...member, focus: current?.member.focus,
      change: !current ? "removed" : previous ? "modified" : "added" });
  }
  return [...files.values()];
}

export const isRunnableGodotEditor = (editor?: string) =>
  Boolean(editor && (editor.startsWith("GUT") || editor.startsWith("GdUnit4")));

export function godotTestCommand(editor: string, scope: string, names: string[]): string {
  const runner = editor.startsWith("GdUnit4") ? "GdUnit4" : "GUT";
  const pathArg = scope.trim() || ".";
  const files = [...new Set(names.map(n => n.slice(0, n.indexOf("::"))))].sort();
  const methods = [...new Set(names.map(n => n.slice(n.indexOf("::") + 2)))].sort();
  if (runner === "GdUnit4") {
    const prefix = scope.trim() ? `${scope.trim()}/` : "";
    const args = files.map(f => `-a res://${prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f}`).join(" ");
    return `godot --headless --path ${pathArg} -s addons/gdUnit4/runtest.gd --continue ${args}`;
  }
  return `godot --headless --path ${pathArg} -s addons/gut/gut_cmdln.gd -gselect=${files.join(",")} -gunit_test_name=${methods.join("|")} -gexit`;
}

function direct(data: StructureSnapshot, focus: number, method?: string) {
  const markdown = isMarkdownStructure(data);
  const gdscript = isGdscriptStructure(data);
  const typescript = isTypescriptStructure(data);
  const calls = new Map<string, ReviewCall>();
  const names = new Map<string, number>();
  if (!markdown) {
    for (const t of data.types) {
      if (typescript && t.kind !== "module") continue;
      for (const [m] of t.methods) {
        const name = (typescript || gdscript) ? `${data.files[t.file].path}::${m}` : qualified(t) + "." + m;
        names.set(name, (names.get(name) ?? 0) + 1);
      }
    }
  }
  for (const [a, b, kind, line, caller, callee] of data.links) {
    const accepted = markdown
      ? (kind === "links" || kind === "embeds" || kind === "references")
      : (kind === "calls" || kind === "creates");
    if (!accepted) continue;
    if (focus !== a && focus !== b || method && (focus === a ? caller : callee) !== method) continue;
    const src = data.types[a], dest = data.types[b];
    const id = [keyOf(data, src), caller, keyOf(data, dest), callee, kind].join("\0");
    const call: ReviewCall = { path: data.files[src.file].path, line, incoming: focus === b,
      from: signature(data, src, caller), to: signature(data, dest, callee) };
    const test = !markdown && focus === b ? src.tests?.find(([i]) => src.methods[i][0] === caller) : undefined;
    if (test) {
      const name = (typescript || gdscript) ? `${data.files[src.file].path}::${caller}` : qualified(src) + "." + caller;
      const eligible = gdscript
        ? isRunnableGodotEditor(data.editor) && !data.skipped && !data.truncated && test[1] !== null &&
          names.get(name) === 1 && name.length <= 384 && /^[^'"]+\.gd::test_[A-Za-z0-9_]+$/i.test(name)
        : !!data.editor && !data.skipped && !data.truncated && test[1] !== null && names.get(name) === 1 &&
          name.length <= 384 && (typescript
            ? (!caller.includes("::") && !name.includes("'"))
            : /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(name));
      call.test = { name, method: caller, eligible, count: test[1] || 1, outcomes: [], result: "pending" };
    }
    calls.set(id, call);
  }
  return calls;
}

/** Offer an entry point when a user asks about regression risk without naming
 * a symbol. Count test methods only, never unrelated references or test cases. */
function reviewTargets(data: StructureSnapshot, focus?: number, folder?: string) {
  const tests = new Set<string>();
  const methods = new Set<string>();
  data.types.forEach((t, id) => {
    t.tests?.forEach(([index]) => tests.add(id + "." + t.methods[index][0]));
    t.methods.forEach(([m]) => methods.add(id + "." + m));
  });
  const entries = new Map<string, { focus: number; method: string; callers: Set<string> }>();
  for (const [a, b, kind, , caller, method] of data.links) {
    if (kind !== "calls" || (focus !== undefined && b !== focus)) continue;
    const id = b + "." + method;
    const source = a + "." + caller;
    if (!tests.has(source) || !methods.has(id)) continue;
    const path = data.files[data.types[b].file].path;
    if (folder !== undefined && path.slice(0, Math.max(0, path.lastIndexOf("/"))) !== folder) continue;
    if (!entries.has(id)) entries.set(id, { focus: b, method, callers: new Set() });
    entries.get(id)!.callers.add(source);
  }
  return [...entries.values()].map(e => ({ focus: e.focus, method: e.method, count: e.callers.size }))
    .sort((a, b) => b.count - a.count || a.method.localeCompare(b.method));
}

export interface AffectedDoc {
  id: number;
  name: string;
  path: string;
  reasons: Array<{ target: string; change: Change; line: number }>;
}

/** Compare by declaration identity, never by a previous scan's numeric indices.
 * A candidate test proves a syntactic call, not coverage or a passing result. */
export function analyzeReview(req: StructureRequest) {
  const data = req.snapshot!;
  const markdown = isMarkdownStructure(data, req.domain);
  const base = req.baseline;
  const partial = !!(data.skipped || data.truncated || base?.skipped || base?.truncated);
  const files = base && !partial ? changesBetween(base, data) : [];
  const type = req.focus === undefined ? undefined : data.types[req.focus];
  const calls = new Map<string, ReviewCall>();
  const tests = new Map<string, ReviewCall & { test: NonNullable<ReviewCall["test"]> }>();
  const stale = !markdown && !!req.report && req.report.revision !== data.revision;
  if (type && req.focus !== undefined) {
    const current = direct(data, req.focus, req.method);
    const previous = new Map<string, ReviewCall>();
    if (base && base.revision !== data.revision && !partial) {
      const id = base.types.findIndex(t => keyOf(base, t) === keyOf(data, type));
      if (id !== -1) for (const [key, call] of direct(base, id, req.method)) previous.set(key, call);
    }
    for (const [key, call] of current) {
      if (base && base.revision !== data.revision && !partial && !previous.has(key)) call.change = "added";
      if (call.test) {
        const test = call.test;
        const result = req.report?.cases[test.name];
        if (result && stale) test.result = "stale";
        else if (result && result.length === test.count) {
          test.outcomes = result;
          test.result = (["failed", "inconclusive", "skipped", "passed"] as const).find(s => result.includes(s)) ?? "pending";
        }
        if (!tests.has(test.name)) tests.set(test.name, { ...call, test });
      } else calls.set(key, call);
    }
    // A removed site points into the baseline. Never link its old line to today's file.
    for (const [key, call] of previous) if (!current.has(key)) calls.set(key, { ...call, change: "removed" });
  }
  const sites = Array.from(calls.values()).sort((a, b) => Number(!!b.change) - Number(!!a.change) || a.line - b.line);
  const related = [...tests.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const line = type?.methods.find(([m]) => m === req.method)?.[1] ?? type?.line;
  // A subset, a skipped test or no tests at all must never turn a downstream
  // "failures == 0" condition green.
  const outcomes = related.flatMap(r => r.test.outcomes);
  const failures = !markdown && !partial && !stale && related.length > 0 && related.every(r =>
    r.test.eligible && r.test.outcomes.length === r.test.count) && outcomes.every(s => s === "passed" || s === "failed")
    ? outcomes.filter(s => s === "failed").length : null;
  const targets = markdown || req.method ? [] : reviewTargets(data, req.focus, req.folder);
  const pendingMethods = related.filter(r => r.test.result === "pending").length;
  const affectedDocs: AffectedDoc[] = [];
  if (markdown && base && !partial && files.length) {
    const changedMap = new Map(files.filter(f => f.change === "modified" || f.change === "removed").map(f => [f.path, f.change]));
    const byDoc = new Map<number, AffectedDoc>();
    for (const [a, b, , linkLine] of data.links) {
      if (data.types[a].kind !== "doc") continue;
      const docPath = data.files[data.types[a].file].path;
      const targetPath = data.files[data.types[b].file].path;
      const targetChange = changedMap.get(targetPath);
      if (!targetChange || targetPath === docPath) continue;
      if (!byDoc.has(a)) byDoc.set(a, { id: a, name: data.types[a].name, path: docPath, reasons: [] });
      const entry = byDoc.get(a)!;
      if (!entry.reasons.some(r => r.target === targetPath && r.line === linkLine)) {
        entry.reasons.push({ target: targetPath, change: targetChange, line: linkLine });
      }
    }
    affectedDocs.push(...[...byDoc.values()].sort((a, b) => b.reasons.length - a.reasons.length || a.path.localeCompare(b.path)));
  }
  const brokenLinks: StructureBrokenLink[] = data.brokenLinks ?? [];
  return { type, line, files, sites, related, stale, partial, failures, targets, outcomes, pendingMethods, affectedDocs, brokenLinks };
}

export function editModeCommand(names: string[]) {
  return `unity test . --mode EditMode --filter '${names.join(";")}'`;
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Deterministic approval command string matching Rust `canvas_js_tests::js_test_command`. */
export function jsTestCommand(runner: string, names: string[]): string {
  const files = [...new Set(names.map(n => n.slice(0, n.indexOf("::"))))].sort();
  const segments = new Set<string>();
  for (const name of names) {
    const title = name.slice(name.indexOf("::") + 2);
    if (runner === "node:test") {
      for (const seg of title.split(" > ")) segments.add(escapeRegexLiteral(seg.trim()));
    } else {
      segments.add(escapeRegexLiteral(title.replace(/ > /g, " ")));
    }
  }
  const pattern = `^(?:${[...segments].sort().join("|")})$`;
  if (runner === "vitest") return `vitest run ${files.join(" ")} -t '${pattern}'`;
  if (runner === "jest") return `jest ${files.join(" ")} -t '${pattern}'`;
  return `node --test ${files.join(" ")} --test-name-pattern '${pattern}'`;
}

export function reviewText(req: StructureRequest, language: "zh" | "en", review = analyzeReview(req)) {
  const zh = language === "zh";
  const data = req.snapshot!;
  const markdown = isMarkdownStructure(data, req.domain);
  const gdscript = isGdscriptStructure(data, req.domain);
  const typescript = isTypescriptStructure(data, req.domain);
  const { type, line, files, sites, related, stale, partial, failures, affectedDocs, brokenLinks } = review;
  const change = changeLabels[language];
  if (markdown) {
    const text = [
      zh ? "画布 · 文档变更与体检 · 本地静态快照" : "Canvas · Document changes & health · Local static snapshot",
      [data.scope || (zh ? "当前项目" : "Current project"), new Date(data.capturedAt).toISOString(), data.revision?.slice(0, 10)].filter(Boolean).join(" · "),
    ];
    if (!data.revision) text.push(zh ? "旧快照，请重新扫描。" : "Legacy snapshot. Rescan to review.");
    if (partial || data.ambiguous) text.push(zh ? "静态索引不完整，部分关系可能遗漏。" : "Partial static index. Some links may be missing.");
    if (type) text.push(`${[type.name, req.method].filter(Boolean).join(" · ")} · ${data.files[type.file].path}:${line}`);
    if (req.baseline && !partial) text.push((zh ? "对比基线" : "Baseline") + " · " + new Date(req.baseline.capturedAt).toISOString() +
      (zh ? ` · ${files.length} 个文件变化` : ` · ${files.length} changed files`));
    for (const f of files.slice(0, 10)) text.push(`[${change[f.change]}] ${f.path} ` +
      f.members.slice(0, 6).map(m => `${change[m.change]} ${m.method}`).join(", "));
    if (affectedDocs.length) {
      text.push(zh ? `疑似过期文档 · ${affectedDocs.length} 篇` : `Potentially stale docs · ${affectedDocs.length}`);
      for (const doc of affectedDocs.slice(0, 10)) {
        text.push(`${doc.path} ← ${doc.reasons.slice(0, 4).map(r => `${r.target}:${r.line} (${change[r.change]})`).join(", ")}`);
      }
    }
    const visibleBroken = req.focus !== undefined ? brokenLinks.filter(b => b.source === req.focus) : brokenLinks;
    if (visibleBroken.length) {
      text.push(zh ? `断链体检 · ${visibleBroken.length} 处` : `Broken links · ${visibleBroken.length}`);
      for (const b of visibleBroken.slice(0, 12)) {
        text.push(`[${brokenReasonLabels[language][b.reason]}] ${data.files[data.types[b.source].file].path}:${b.line} → ${b.target}`);
      }
    }
    for (const s of sites.slice(0, 10)) {
      const label = s.change ? `[${change[s.change]}] ` : "";
      text.push(`${label}${s.from} → ${s.to} · ${s.path}:${s.line}` + (s.change === "removed" ? (zh ? "（基线）" : " (baseline)") : ""));
    }
    return text.join("\n").slice(0, 4000);
  }
  const text = [
    gdscript
      ? (zh ? "画布 · GDScript 变更与测试 · 静态直接调用" : "Canvas · GDScript changes & tests · Static direct calls")
      : typescript
      ? (zh ? "画布 · TS/JS 变更与测试 · 静态直接调用" : "Canvas · TS/JS changes & tests · Static direct calls")
      : (zh ? "画布 · C# 变更与测试 · 静态直接调用" : "Canvas · C# changes & tests · Static direct calls"),
    [data.scope || (zh ? "当前项目" : "Current project"), new Date(data.capturedAt).toISOString(), data.revision?.slice(0, 10)].filter(Boolean).join(" · ")];
  if (req.metric === "failures") text.push((zh ? "失败测试数" : "Failed tests") + " · " + (failures ?? (zh ? "待验证" : "Awaiting tests")));
  if (!data.revision) text.push(zh ? "旧快照，请重新扫描。" : "Legacy snapshot. Rescan to review.");
  if (partial || data.ambiguous) text.push(zh ? "静态索引不完整，部分关系可能遗漏。" : "Partial static index. Some links may be missing.");
  if (type) text.push(`${[qualified(type), req.method].filter(Boolean).join(".")} · ${data.files[type.file].path}:${line}`);
  else for (const t of review.targets.slice(0, 8)) text.push(`${qualified(data.types[t.focus])}.${t.method} · ${t.count} ` +
    (zh ? "个直接关联测试" : "related test methods"));
  if (req.baseline && !partial) text.push((zh ? "对比基线" : "Baseline") + " · " + new Date(req.baseline.capturedAt).toISOString() +
    (zh ? ` · ${files.length} 个文件变化` : ` · ${files.length} changed files`));
  if (related.length) {
    const recorded = related.length > review.pendingMethods;
    text.push(req.report && recorded
      ? [data.editor, ...((typescript || gdscript) ? [] : ["EditMode"]), new Date(req.report.finishedAt).toISOString(), stale
        ? (zh ? "旧快照结果已过期" : "Previous results are stale") : (zh ? "此快照的运行记录" : "Run for this snapshot")].filter(Boolean).join(" · ")
      : zh ? "关联测试 · 本快照无运行记录" : "Related tests · No run for this snapshot");
    if (!stale && recorded) text.push(outcomeSummary(review.outcomes, language, review.pendingMethods));
    for (const { test, path, line } of [...related].sort((a, b) => Number(b.test.result === "failed") - Number(a.test.result === "failed")).slice(0, 12)) {
      const label = test.outcomes.length > 1 ? outcomeSummary(test.outcomes, language) : outcomeLabels[language][test.result];
      text.push(`[${label}] ${test.name}${test.count > 1 ? " × " + test.count : ""} · ${path}:${line}`);
      const summary = !stale && test.result === "failed" ? req.report?.summaries?.[test.name] : undefined;
      if (summary) text.push(`  ↳ ${summary.split("\n")[0]}`);
    }
    if (related.length > 12) text.push("…");
  } else if (type) text.push(zh ? "未发现直接关联测试，未验证覆盖范围。" : "No direct tests found. Coverage unknown.");
  for (const s of sites.slice(0, 10)) {
    const label = s.change ? `[${change[s.change]}] ` : "";
    text.push(`${label}${s.from} → ${s.to} · ${s.path}:${s.line}` + (s.change === "removed" ? (zh ? "（基线）" : " (baseline)") : ""));
  }
  for (const f of files.slice(0, 10)) text.push(`[${change[f.change]}] ${f.path} ` +
    f.members.slice(0, 6).map(m => `${change[m.change]} ${m.type}.${m.method}`).join(", "));
  return text.join("\n").slice(0, 4000);
}

export interface ReviewHandoffPayload {
  prompt: string;
  filePaths: string[];
}

function dedupeCap(paths: Iterable<string>, limit: number): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

/** Builds a main-chat fix request from failed tests on the focused structure symbol. */
export function buildReviewFixHandoff(
  req: StructureRequest,
  language: "zh" | "en",
  review = analyzeReview(req),
  liveDetails?: Record<string, string>,
): ReviewHandoffPayload | null {
  const data = req.snapshot;
  if (!data) return null;
  const failed = review.related.filter(r => r.test.result === "failed");
  if (!failed.length) return null;
  const zh = language === "zh";
  const change = changeLabels[language];
  const { type, line, sites, files } = review;
  const focusedPath = type ? data.files[type.file]?.path : undefined;
  const symbolLabel = type ? [qualified(type), req.method].filter(Boolean).join(".") : (req.path || data.scope);
  const callers = sites.filter(s => s.incoming && s.change !== "removed").slice(0, 10);
  const lines: string[] = [
    zh
      ? `请修复项目图谱中定位到的失败测试（根因排查并重新运行受影响测试验证）：${symbolLabel}${focusedPath ? ` (${focusedPath}:${line ?? 1})` : ""}`
      : `Please investigate and fix the failing tests found in Project Map for ${symbolLabel}${focusedPath ? ` (${focusedPath}:${line ?? 1})` : ""}, then re-run the affected tests.`,
  ];
  if (files.length) {
    lines.push("", zh ? "## 基线变更" : "## Changes since baseline");
    for (const f of files.slice(0, 10)) {
      const membersText = f.members.slice(0, 6).map(m => `${change[m.change]} ${m.type}.${m.method}`).join(", ");
      lines.push(`- [${change[f.change]}] ${f.path}${membersText ? ` (${membersText})` : ""}`);
    }
  }
  if (callers.length) {
    lines.push("", zh ? "## 直接非测试调用方" : "## Direct non-test callers");
    for (const c of callers) lines.push(`- ${c.from} → ${c.to} (${c.path}:${c.line})`);
  }
  lines.push("", zh ? "## 失败测试与摘要" : "## Failing tests & summaries");
  for (const r of failed.slice(0, 12)) {
    lines.push(`- ${r.test.name} (${r.path}:${r.line})`);
    const detail = liveDetails?.[r.test.name] || req.report?.summaries?.[r.test.name];
    if (detail?.trim()) {
      for (const dl of detail.trim().split(/\r?\n/).slice(0, 3)) {
        lines.push(`  > ${dl}`);
      }
    }
  }
  const filePaths = dedupeCap([
    ...(focusedPath ? [focusedPath] : []),
    ...failed.map(r => r.path),
    ...callers.slice(0, 3).map(c => c.path),
  ], 8);
  return { prompt: lines.join("\n"), filePaths };
}

/** Builds a main-chat doc-sync request for Markdown docs linked to changed source files. */
export function buildStaleDocsHandoff(
  req: StructureRequest,
  language: "zh" | "en",
  review = analyzeReview(req),
): ReviewHandoffPayload | null {
  if (!review.affectedDocs.length) return null;
  const zh = language === "zh";
  const change = changeLabels[language];
  const lines: string[] = [
    zh
      ? "以下代码或上游文档自基线后已变更，请对照最新实现同步更新受影响的 Markdown 文档："
      : "The following linked code or upstream docs changed since the baseline. Please inspect the diffs and sync the affected Markdown documentation:",
    "",
  ];
  const docPaths: string[] = [];
  const targetPaths: string[] = [];
  for (const doc of review.affectedDocs.slice(0, 12)) {
    docPaths.push(doc.path);
    const refs = doc.reasons.slice(0, 6).map(r => {
      targetPaths.push(r.target);
      return `${r.target}:${r.line} (${change[r.change]})`;
    }).join(", ");
    lines.push(`- **${doc.path}** ← ${refs}`);
  }
  return { prompt: lines.join("\n"), filePaths: dedupeCap([...docPaths, ...targetPaths], 10) };
}

/** Builds a main-chat repair request for broken Markdown links and anchors. */
export function buildBrokenLinksHandoff(
  req: StructureRequest,
  language: "zh" | "en",
  review = analyzeReview(req),
): ReviewHandoffPayload | null {
  const data = req.snapshot;
  if (!data) return null;
  const visibleBroken = req.focus !== undefined
    ? review.brokenLinks.filter(b => b.source === req.focus)
    : review.brokenLinks;
  if (!visibleBroken.length) return null;
  const zh = language === "zh";
  const lines: string[] = [
    zh
      ? `请修复项目文档中的 ${visibleBroken.length} 处断链或失效锚点（修正路径/标题或补齐缺失目标）：`
      : `Please fix the ${visibleBroken.length} broken Markdown links or anchors below (update paths/headings or restore missing targets):`,
    "",
  ];
  const sourcePaths: string[] = [];
  for (const b of visibleBroken.slice(0, 30)) {
    const srcPath = data.files[data.types[b.source]?.file]?.path ?? "";
    if (srcPath) sourcePaths.push(srcPath);
    lines.push(`- [${brokenReasonLabels[language][b.reason]}] ${srcPath}:L${b.line} → \`${b.target}\``);
  }
  return { prompt: lines.join("\n"), filePaths: dedupeCap(sourcePaths, 10) };
}
