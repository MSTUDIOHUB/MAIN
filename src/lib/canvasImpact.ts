/** A local, dated projection of source relationships. Never contains file contents. */
export interface ImpactSnapshot {
  kind: "modules" | "assemblies" | "gdscript" | "markdown";
  root: number;
  paths: string[];
  links: Array<[importer: number, dependency: number, line: number, typeOnly: boolean]>;
  unresolved: number;
  skipped: number;
  truncated: boolean;
  capturedAt: number;
}

export interface ImpactRequest {
  path: string;
  direction: "dependents" | "dependencies";
  depth: 0 | 1 | 2 | 3;
  includeTypes: boolean;
  snapshot?: ImpactSnapshot;
  /** An explicitly selected file. The root denotes a cycle through that file. */
  focusPath?: string;
}

export function isImpactPath(path: unknown): path is string {
  return typeof path === "string" && !!path.trim() && !/[\\:\u0000-\u001f\u007f]/.test(path)
    && !path.split("/").some(segment => !segment || segment.startsWith("."))
    && new TextEncoder().encode(path).length <= 512
    && (/\.(?:[cm]?[jt]s|[jt]sx|gd|tscn|md|markdown)$/i.test(path)
      || /^(?:Assets|Packages)\/.+\.(?:cs|asmdef|asmref)$/.test(path));
}

export interface ImpactRow {
  id: number;
  path: string;
  depth: number;
  /** One shortest route, represented by parent pointers so long chains stay linear. */
  previous?: ImpactRow;
  line: number;
  typeOnly: boolean;
}

export function analyzeImpact({ snapshot, direction, depth, includeTypes }: ImpactRequest) {
  const rows: ImpactRow[] = [];
  let direct = 0;
  let cycle: ImpactRow | undefined;
  if (!snapshot) return { rows, direct, cycle };
  const { paths, links, root } = snapshot;
  const neighbors = new Map<number, { to: number; line: number; typeOnly: boolean }[]>();
  for (const [importer, dependency, line, typeOnly] of links) {
    if (!includeTypes && typeOnly) continue;
    const [from, to] = direction === "dependents" ? [dependency, importer] : [importer, dependency];
    const group = neighbors.get(from) ?? [];
    group.push({ to, line, typeOnly });
    neighbors.set(from, group);
  }
  const seen = new Set([root]);
  const queue: ImpactRow[] = [{ id: root, path: paths[root], depth: 0, line: 0, typeOnly: false }];
  for (let i = 0; i < queue.length; i++) {
    const previous = queue[i];
    if (depth && previous.depth >= depth) continue;
    for (const { to, line, typeOnly } of neighbors.get(previous.id) ?? []) {
      if (to === root && !cycle) cycle = { id: root, path: paths[root], depth: previous.depth + 1, previous, line, typeOnly };
      if (seen.has(to)) continue;
      seen.add(to);
      const row = { id: to, path: paths[to], depth: previous.depth + 1, previous, line, typeOnly };
      if (row.depth === 1) direct++;
      queue.push(row);
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
  return { rows, direct, cycle };
}

/** Always follow imports A → B, including when starting from “who uses B?”. */
export function importChain(row: ImpactRow, direction: ImpactRequest["direction"]) {
  const chain: { path: string; line: number; typeOnly: boolean }[] = [];
  for (let item: ImpactRow | undefined = row; item; item = item.previous) {
    chain.push({ path: item.path, line: item.line, typeOnly: item.typeOnly });
  }
  if (direction === "dependents") return chain;
  chain.reverse();
  return chain.map(({ path }, i) => ({ path, line: chain[i + 1]?.line ?? 0, typeOnly: chain[i + 1]?.typeOnly ?? false }));
}

export function impactScope(snapshot: ImpactSnapshot, language: "en" | "zh") {
  const zh = language === "zh";
  const { kind, paths, skipped, unresolved, truncated } = snapshot;
  return [
    kind === "modules"
      ? (zh ? `${paths.length} 个 JS/TS 文件 · 导入关系` : `${paths.length} JS/TS files · imports`)
      : kind === "gdscript"
        ? (zh ? `${paths.length} 个 Godot 文件 · 脚本与场景引用` : `${paths.length} Godot files · script & scene refs`)
        : kind === "markdown"
          ? (zh ? `${paths.length} 个文档/引用文件 · 互链与代码引用` : `${paths.length} doc/code files · links & code refs`)
          : (zh ? `${paths.length} 个程序集 · 显式引用` : `${paths.length} assemblies · explicit references`),
    truncated && (zh ? "部分扫描" : "Partial scan"),
    skipped && (zh ? `${skipped} 项不完整` : `${skipped} incomplete`),
    unresolved && (zh ? `${unresolved} 项未解析` : `${unresolved} unresolved`),
  ].filter(Boolean).join(" · ");
}

export function impactText(request: ImpactRequest, result: ReturnType<typeof analyzeImpact>, language: "zh" | "en") {
  const { snapshot, path, direction, depth, includeTypes } = request;
  const zh = language === "zh";
  if (!snapshot) return `${path} · ${zh ? "尚未扫描" : "Not scanned"}`;
  const { rows, direct, cycle } = result;
  const title = direction === "dependents" ? (zh ? "引用它的模块" : "Dependents") : (zh ? "它引用的模块" : "Dependencies");
  const type = snapshot.kind === "modules" && (includeTypes ? (zh ? "含纯类型" : "include type-only") : (zh ? "排除纯类型" : "exclude type-only"));
  const prefix = [title, depth ? (zh ? `${depth} 层` : `depth ${depth}`) : (zh ? "全部层级" : "all depths"), type].filter(Boolean).join(" · ");
  const selected = rows.find(row => row.path === request.focusPath);
  const sample = (selected ? [selected, ...rows.filter(row => row !== selected)] : rows).slice(0, 8);
  if (rows.length > 8 && direct >= 8 && rows.length > direct && !sample.some(row => row.depth > 1)) sample[7] = rows[direct];
  return [
    `${path} · ${prefix}`,
    snapshot.kind === "assemblies" && `${zh ? "所属程序集" : "Owning assembly"} · ${snapshot.paths[snapshot.root]}`,
    zh ? `静态关联 ${rows.length} 项，直接 ${direct}，间接 ${rows.length - direct}`
      : `${rows.length} static matches, ${direct} direct, ${rows.length - direct} indirect`,
    ...(cycle ? [cycle, ...sample] : sample).map(row => {
      const chain = importChain(row, direction);
      const route = chain.length > 6 ? [...chain.slice(0, 3), { path: "…", line: 0, typeOnly: false }, ...chain.slice(-2)] : chain;
      const prefix = row === cycle ? (zh ? "引用环 · " : "Cycle · ") : row === selected ? (zh ? "选中 · " : "Selected · ") : "";
      return prefix + route.map(item => item.path + (item.line ? `:${item.line}` : "") + (item.typeOnly ? " (type)" : "")).join(" → ");
    }),
    rows.length > sample.length && (zh ? `另有 ${rows.length - sample.length} 项` : `${rows.length - sample.length} more`),
    `${impactScope(snapshot, language)} · ${new Date(snapshot.capturedAt).toISOString()}`,
  ].filter(Boolean).join("\n");
}
