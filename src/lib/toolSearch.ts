/// <reference lib="es2022.intl" />
import { MAIN_CONTROL_CATALOG, MAIN_CONTROL_TOOLS } from "./mainOperations";
import { PREPARED_WORKSPACE_READ_TOOLS } from "./runtime/workspaceReadPolicy";
import { FILE_EDIT_TOOL_NAMES } from "./workspaceMutationTools";
import type { UnityCliCatalog } from "./unityCli";
import type { ToolCatalog } from "./toolCatalog";
import type { ToolDefinition } from "./toolSchemas";

export const TOOL_SEARCH_TOOL_NAME = "tool_search";

/**
 * Inspired by gg-framework / ggcoder:
 * Keep the default exposed tool surface small and
 * stable across turns to improve prefix cache reuse and limit overlapping schemas.
 */
export const CORE_DEFAULT_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Intake can propose these reads before any discovery call. The runtime
  // still filters candidates by the admitted workspace and capabilities.
  ...PREPARED_WORKSPACE_READ_TOOLS,
  ...FILE_EDIT_TOOL_NAMES,
  "run_command",
  "run_isolated_test",
  "load_skill",
  TOOL_SEARCH_TOOL_NAME,
]);

export const TOOL_SEARCH_DEFINITION: ToolDefinition = {
  type: "function",
  function: {
    name: TOOL_SEARCH_TOOL_NAME,
    description:
      "Use a listed tool directly. Find additional tools by exact name or specific capability, including local image generation/editing, saving PNGs, Git, code, browser, documents, sessions, questions, skills and MCP. Matches become available on the next request with normal permission checks. Use all to preview names without loading tools.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Tool name, keyword, or all for a catalog summary.",
        },
        limit: {
          type: "number",
          description: "Max matches (default 8, up to 20).",
        },
      },
      required: ["query"],
    },
  },
};

const DEFAULT_SESSION_KEY = "__default__";
const unlockedToolsBySession = new Map<string, Set<string>>();

function normalizeSessionKey(sessionKey?: string | null): string {
  const trimmed = String(sessionKey || "").trim();
  return trimmed || DEFAULT_SESSION_KEY;
}

export function getUnlockedToolsForSession(
  sessionKey?: string | null,
): ReadonlySet<string> {
  return unlockedToolsBySession.get(normalizeSessionKey(sessionKey)) || new Set();
}

export function unlockToolsForSession(
  sessionKey: string | null | undefined,
  toolNames: Iterable<string>,
): string[] {
  const key = normalizeSessionKey(sessionKey);
  let set = unlockedToolsBySession.get(key);
  if (!set) {
    set = new Set<string>();
    unlockedToolsBySession.set(key, set);
  }
  const newlyUnlocked: string[] = [];
  for (const rawName of toolNames) {
    const name = String(rawName || "").trim();
    if (!name || CORE_DEFAULT_TOOL_NAMES.has(name)) continue;
    if (!set.has(name)) {
      set.add(name);
      newlyUnlocked.push(name);
    }
  }
  return newlyUnlocked;
}

export function clearUnlockedToolsForSession(sessionKey?: string | null): void {
  unlockedToolsBySession.delete(normalizeSessionKey(sessionKey));
}

const EXTENDED_TOOL_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  knowledge_search: ["knowledge", "manual", "docs", "api", "tuanjie", "unity", "verse", "godot", "gdscript", "知识库", "代码手册", "团结引擎"],
  knowledge_get_excerpt: ["knowledge", "excerpt", "chunk", "manual", "知识库", "原文", "片段"],
  list_directory: ["directory", "folder", "ls", "tree", "目录", "文件夹"],
  get_project_skeleton: ["skeleton", "architecture", "tree", "overview", "unity", "骨架", "目录树", "架构"],
  get_file_outline: ["outline", "signature", "symbol", "class", "interface", "大纲", "签名"],
  code_ast_query: ["ast", "symbol", "definition", "syntax", "语法树", "符号定义"],
  find_symbol_references: ["references", "usages", "callers", "symbol", "引用", "调用方"],
  repo_map_search: ["repomap", "repo_map", "symbol", "search", "仓库索引"],
  repo_map_context: ["repomap", "repo_map", "context", "dependencies", "上下文"],
  inspect_images: ["image", "images", "picture", "preview", "sprite", "png", "silhouette", "查看图片", "看图", "审图", "轮廓"],
  read_document: ["pdf", "docx", "doc", "document", "markdown", "文档"],
  analyze_tabular_document: ["csv", "xlsx", "excel", "table", "tabular", "schema", "表格", "数据分析"],
  query_tabular_document: ["csv", "xlsx", "excel", "sql", "filter", "group", "aggregate", "表格查询"],
  apply_patch: ["patch", "diff", "edit", "补丁"],
  delete_workspace_path: ["delete", "remove", "unlink", "rm", "删除"],
  git_status: ["git", "status", "staged", "modified", "版本控制"],
  git_diff: ["git", "diff", "changes", "patch", "差异"],
  browser_evaluate: ["browser", "playwright", "web", "dom", "ui", "screenshot", "layout", "hover", "drag", "audio", "dev", "浏览器", "前端验证", "界面", "布局", "交互", "截图"],
  create_artifact: ["artifact", "attachment", "download", "export", "chat", "pixelspec", "附件", "产物", "下载"],
  computer_use: ["desktop", "desktop app", "macos", "accessibility", "gui", "app", "window", "桌面", "桌面应用", "窗口", "窗口控制"],
  spawn_subagent: ["subagent", "delegate", "parallel", "child", "子智能体", "并行"],
  wait_subagents: ["subagent", "wait", "join", "子智能体", "等待"],
  web_search: ["web", "search", "internet", "google", "bing", "联网", "搜索"],
  web_fetch: ["web", "fetch", "url", "http", "抓取", "网页"],
  create_skill: ["skill", "create_skill", "save_skill", "install_skill", "github_repository", "workflow", "技能", "创建技能", "保存技能", "安装技能", "导入技能包"],
  list_workspace_sessions: ["session", "conversation", "history", "summarize", "对话", "会话", "历史", "列表", "总结"],
  inspect_main: ["MAIN", "workbench", "status", "preferences", "工作台", "状态", "设置"],
  read_workspace_session: ["session", "conversation", "history", "turn", "transcript", "summarize", "对话", "会话", "记录", "读取", "总结"],
  search_workspace_sessions: ["session", "conversation", "history", "search", "summarize", "对话", "会话", "检索", "搜索", "总结"],
  monitor_workspace_sessions: ["session", "conversation", "parallel", "monitor", "watch", "poll", "status", "progress", "对话", "会话", "并行", "监控", "进度"],
  create_workspace_session: ["session", "conversation", "parallel", "create", "spawn", "thread", "对话", "会话", "并行", "新建"],
  send_workspace_session_message: ["session", "conversation", "message", "followup", "send", "dispatch", "对话", "会话", "发送", "派发"],
  cancel_workspace_session: ["session", "conversation", "cancel", "stop", "abort", "对话", "会话", "取消", "停止"],
};

/** Match literal tool identifiers, never a keyword-to-action mapping. */
export function namedToolIdentifiers(prompt = ""): ReadonlySet<string> {
  return new Set(prompt.toLowerCase().match(/[a-z][a-z0-9_-]*/g));
}

export function filterToCoreAndUnlockedTools(
  definitions: readonly ToolDefinition[],
  options: {
    readonly sessionKey?: string | null;
    readonly prompt?: string;
    readonly alwaysInclude?: Iterable<string>;
    readonly appendAfterCore?: Iterable<string>;
  } = {},
): ToolDefinition[] {
  if (
    definitions.length <= 8 &&
    !definitions.some((def) => def.function.name === TOOL_SEARCH_TOOL_NAME)
  ) {
    return [...definitions];
  }
  // Naming a tool makes its schema available for this request only. A
  // catalog search can unlock other tools without changing their authority.
  const named = namedToolIdentifiers(options.prompt);
  const unlocked = getUnlockedToolsForSession(options.sessionKey);
  const always = new Set(options.alwaysInclude || []);
  const afterCore = new Set(options.appendAfterCore || []);

  // Keep core tools first in their exact canonical order, then append unlocked
  // and dynamically admitted extended tools in stable order so the prefix
  // remains cache-friendly.
  const core: ToolDefinition[] = [];
  const extended: ToolDefinition[] = [];
  for (const def of definitions) {
    const name = def.function.name;
    if (CORE_DEFAULT_TOOL_NAMES.has(name) || always.has(name)) {
      core.push(def);
    } else if (afterCore.has(name) || unlocked.has(name) || named.has(name.toLowerCase())) {
      extended.push(def);
    }
  }
  return [...core, ...extended];
}

function describeMatch({ function: tool }: ToolDefinition) {
  return { name: tool.name, description: tool.description.slice(0, 160), requiredParameters: tool.parameters.required || [] };
}

// Only return descriptions for matching commands. These are lookup results,
// never executable schemas or permission to run a shell command.
function searchUnityCliCatalog(catalog: UnityCliCatalog, query: string, limit: number) {
  const terms = query.toLowerCase().split(/[\s,;+|/]+/).filter(Boolean);
  const matches = catalog.commands.flatMap(({ name, description }) => {
    const key = name.toLowerCase();
    const text = `unity command ${key} ${description.toLowerCase()}`;
    if (!terms.every(term => text.includes(term))) return [];
    const score = terms.reduce((total, term) => total + Number(key.includes(term)), 0);
    return [{ name, description: description.slice(0, 180), score }];
  }).sort((a, b) => b.score - a.score);
  if (!matches.length) return undefined;
  return {
    via: "run_command", editorPid: catalog.editorPid, editorVersion: catalog.editorVersion,
    total: matches.length,
    commands: matches.slice(0, limit).map(({ name, description }) => ({ name, description })),
  };
}

// Search vocabulary comes from the catalog. Split unspaced scripts using
// the platform's word boundaries, keeping literal tool ids intact.
const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
function toolSearchWords(text: string): string[] {
  if (!/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) return [text];
  const words = segmenter
    ? Array.from(segmenter.segment(text), part => part.isWordLike ? part.segment : "").filter(word => word.length > 1)
    : Array.from(text).slice(1).map((_, i) => text.slice(i, i + 2));
  return words.length ? words : [text];
}

export function executeToolSearch(
  args: Record<string, unknown>,
  options: {
    readonly sessionKey?: string;
    readonly toolCatalog?: ToolCatalog;
    readonly availableToolNames?: ReadonlySet<string>;
    readonly advertisedToolNames?: ReadonlySet<string>;
    readonly readOnlyMode?: boolean;
    readonly unityCliCatalog?: UnityCliCatalog;
  } = {},
): string {
  const rawQuery = String(args.query || "").trim();
  const limit = Math.max(
    1,
    Math.min(20, Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : 8),
  );
  const catalogDefinitions = options.toolCatalog?.toolDefinitions || [];
  const advertised = options.advertisedToolNames;
  const eligible = catalogDefinitions.filter((def) =>
    !options.availableToolNames || options.availableToolNames.has(def.function.name));
  const candidates = eligible.filter((def) => !CORE_DEFAULT_TOOL_NAMES.has(def.function.name));
  const unityCli = options.availableToolNames?.has("run_command") &&
    eligible.some(def => def.function.name === "run_command") ? options.unityCliCatalog : undefined;
  const previousUnlocks = getUnlockedToolsForSession(options.sessionKey);
  const isAlreadyAvailable = (name: string) => advertised?.has(name) || previousUnlocks.has(name);

  if (!rawQuery || rawQuery === "*" || rawQuery.toLowerCase() === "all") {
    const names = candidates.map((def) => def.function.name);
    const alreadyAvailable = names.filter(isAlreadyAvailable);
    return JSON.stringify(
      {
        type: "tool_search.result",
        query: rawQuery || "all",
        matchedCount: candidates.length,
        newlyUnlocked: [],
        alreadyAvailable,
        ...(advertised ? { matchedAdvertised: names.filter(name => advertised.has(name)) } : {}),
        ...(unityCli ? { unityCli: { via: "run_command", total: unityCli.commands.length } } : {}),
        availableExtendedTools: candidates.map(describeMatch),
      },
    );
  }

  const terms = rawQuery.toLowerCase().split(/[\s,;+|/]+/).filter(Boolean);
  const tokens = [...new Set(terms.flatMap(toolSearchWords))];
  const tokenizeText = (value: string): Set<string> =>
    new Set(value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).flatMap(toolSearchWords));
  const searchable = advertised ? eligible.filter((def) => def.function.name !== TOOL_SEARCH_TOOL_NAME &&
    (!CORE_DEFAULT_TOOL_NAMES.has(def.function.name) || advertised.has(def.function.name))) : candidates;
  const frequencies = new Map<string, number>();
  const docCount = Math.max(1, eligible.length);
  const docs = new Map(eligible.map(def => {
    const name = def.function.name.toLowerCase();
    const nameSegments = tokenizeText(name);
    const desc = def.function.description.toLowerCase();
    const descTokens = tokenizeText(desc);
    const operation = MAIN_CONTROL_TOOLS.get(name);
    const extraKeywordList = [
      ...(EXTENDED_TOOL_KEYWORDS[name] || []),
      ...(operation ? [MAIN_CONTROL_CATALOG[operation].zh, MAIN_CONTROL_CATALOG[operation].en] : []),
    ].map(word => word.toLowerCase());
    const extraKeywordTokens = new Set(extraKeywordList.flatMap(kw => [...tokenizeText(kw)]));
    for (const word of new Set([...nameSegments, ...descTokens, ...extraKeywordTokens])) {
      frequencies.set(word, (frequencies.get(word) || 0) + 1);
    }
    return [def, { name, nameSegments, desc, descTokens, extraKeywordList, extraKeywordTokens }] as const;
  }));
  const isSpecificToken = (token: string): boolean => {
    const df = frequencies.get(token) ?? 0;
    return df / docCount < 0.35 || (docCount <= 6 && df <= 2);
  };
  const idfWeight = (token: string): number => {
    const df = frequencies.get(token) ?? 0;
    const raw = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    const maxIdf = Math.log(1 + (docCount + 0.5) / 1.5);
    return Math.max(0.15, maxIdf > 0 ? raw / maxIdf : 1);
  };

  const explicitBrowserOrArtifactTerms = /\b(?:browser|playwright|web|dom|page|url|localhost|screenshot|artifact|attachment|download|pixelspec|create|make|generate|render|svg|csv|markdown)\b|浏览器|网页|截图|附件|产物|下载|生成|创建/i;
  const pureImageViewQuery =
    !explicitBrowserOrArtifactTerms.test(rawQuery) &&
    (/\b(?:view|viewer|inspect|open|read|check|look|show|display)\b.*\b(?:image|img|png|jpg|jpeg|webp|picture|photo|sprite|preview)\b|\b(?:image|img|png|jpg|jpeg|webp|picture|photo|sprite|preview)\b.*\b(?:view|viewer|inspect|open|read|check|look|show|display)\b|查看图|看图|打开图片|预览图|检查图片/i.test(rawQuery));

  let bestCoverage = 0;
  const nonAsciiRe = /[^\x00-\x7f]/;
  const matches = searchable
    .map((def) => {
      const { name, nameSegments, desc, descTokens, extraKeywordList, extraKeywordTokens } = docs.get(def)!;
      let score = 0;
      let hasExactOrMcpMatch = false;
      let hasNameOrKeywordMatch = false;
      let specificMatchedCount = 0;
      for (const token of tokens) {
        const weight = idfWeight(token);
        const isNonAscii = nonAsciiRe.test(token);
        let matchedThisToken = false;
        if (name === token) {
          score += 100;
          hasExactOrMcpMatch = true;
          hasNameOrKeywordMatch = true;
          matchedThisToken = true;
        } else if (nameSegments.has(token)) {
          score += 40 * weight;
          hasNameOrKeywordMatch = true;
          matchedThisToken = true;
        } else if (token.length >= 3 && name.includes(token)) {
          score += 20 * weight;
          hasNameOrKeywordMatch = true;
          matchedThisToken = true;
        }
        if (extraKeywordTokens.has(token)) {
          score += 30 * weight;
          hasNameOrKeywordMatch = true;
          matchedThisToken = true;
        } else if (
          token.length >= 2 &&
          extraKeywordList.some((kw) =>
            isNonAscii
              ? kw.includes(token)
              : token.length >= 4 && tokenizeText(kw).has(token),
          )
        ) {
          score += 25 * weight;
          hasNameOrKeywordMatch = true;
          matchedThisToken = true;
        }
        if (descTokens.has(token)) {
          score += 12 * weight;
          matchedThisToken = true;
        } else if (isNonAscii && token.length >= 2 && desc.includes(token)) {
          score += 8 * weight;
          matchedThisToken = true;
        }
        if (token === "mcp" && options.toolCatalog?.lookup(def.function.name).status === "resolved") {
          const entry = options.toolCatalog.lookup(def.function.name);
          if (entry.status === "resolved" && entry.entry.source === "mcp") {
            score += 50;
            hasExactOrMcpMatch = true;
            hasNameOrKeywordMatch = true;
            matchedThisToken = true;
          }
        }
        if (matchedThisToken && isSpecificToken(token)) specificMatchedCount += 1;
      }
      if ((MAIN_CONTROL_TOOLS.has(name) || name === "create_artifact") && !hasNameOrKeywordMatch) {
        score = 0;
      } else if (pureImageViewQuery && (name === "browser_evaluate" || name === "create_artifact")) {
        score = 0;
      } else if (tokens.length >= 2 && !hasExactOrMcpMatch && !hasNameOrKeywordMatch && specificMatchedCount < 2) {
        score = 0;
      } else if (tokens.length >= 2 && !hasExactOrMcpMatch && specificMatchedCount === 0) {
        score = 0;
      }
      bestCoverage = Math.max(bestCoverage, specificMatchedCount);
      return { def, score, specificMatchedCount, hasExactOrMcpMatch, hasNameOrKeywordMatch };
    });
  const scored = matches
    .filter(item => {
      if (item.score <= 0) return false;
      if (terms.length === 1 && tokens.length > 1 && !item.hasExactOrMcpMatch && item.specificMatchedCount !== bestCoverage) {
        return false;
      }
      if (tokens.length >= 2 && bestCoverage >= 2 && !item.hasExactOrMcpMatch && !item.hasNameOrKeywordMatch) {
        return item.specificMatchedCount >= bestCoverage - 1 && item.score >= 15;
      }
      return true;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const cliMatches = unityCli && searchUnityCliCatalog(unityCli, rawQuery, limit);
  const matchedDefs = scored.map((item) => item.def);
  const matchedCount = matchedDefs.length + (cliMatches?.commands.length || 0);
  const matchedNames = matchedDefs.map((def) => def.function.name);
  const matchedAdvertised = matchedNames.filter((name) => advertised?.has(name));
  const alreadyAvailable = matchedNames.filter(isAlreadyAvailable);
  const newlyUnlocked = unlockToolsForSession(options.sessionKey, matchedNames.filter((name) => !advertised?.has(name)));
  const unlockedDefs = advertised ? matchedDefs.filter((def) => newlyUnlocked.includes(def.function.name)) : matchedDefs;
  const imageViewQuery = /\b(?:image|png|jpg|jpeg|webp|picture|photo|screenshot)\b|图片|查看图|看图/i.test(rawQuery);

  return JSON.stringify(
    {
      type: "tool_search.result",
      query: rawQuery,
      matchedCount,
      ...(options.readOnlyMode === true && matchedCount === 0 ? {
        readOnlyMode: true,
        note: "This turn is read-only; workspace write and shell execution tools are disabled.",
      } : imageViewQuery && matchedCount === 0 ? {
        note: "No standalone image-viewer tool is needed; generated images from commands are automatically surfaced when captured, or use browser_evaluate for interactive visual checks.",
      } : {}),
      ...(cliMatches ? { unityCli: cliMatches } : {}),
      newlyUnlocked,
      ...(advertised ? { matchedAdvertised, alreadyAvailable } : {}),
      unlockedTools: unlockedDefs.map(describeMatch),
    },
  );
}
