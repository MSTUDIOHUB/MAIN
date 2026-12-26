import { BUILTIN_WORKSPACE_MUTATION_TOOL_NAMES, resolveWorkspaceMutationRequests } from "./workspaceMutationTools";
import { isGlobalFileTool } from "./workspaceToolScope";
import {
  getMcpToolOrigin,
  getMcpToolRemoteName,
  getMcpToolServerUrl,
  type MCPServer,
  type MCPTool,
} from "./mcpClient";
import type { ResolvedUserIntent } from "./runIntent";
import type { ToolCatalog } from "./toolCatalog";
import type { ToolDefinition } from "./toolSchemas";
import { looksDangerousShellCommand } from "./toolExecutionContract";
import {
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
  MAIN_SELF_CONTROL_WRITE_TOOL_NAMES,
  RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  WORKSPACE_SESSION_READ_TOOL_NAMES,
} from "./runtime-v2/workspaceReadPolicy";

export type PromptLanguageStrategy = "english_core_localized_output" | "model_aware" | "pure_english" | "pure_user_language";

export type ToolRiskLevel =
  | "read_only"
  | "workspace_write"
  | "shell"
  | "local_file_read"
  | "external_read"
  | "external_write"
  | "browser_control"
  | "desktop_control"
  | "destructive";

export interface ToolPermissionPolicy {
  autoExecuteRiskLevels: ToolRiskLevel[];
  approvalRequiredRiskLevels: ToolRiskLevel[];
  disabledRiskLevels: ToolRiskLevel[];
}

export type ToolSourceKind = "built_in" | "skill" | "mcp";

export interface ToolCapability {
  key: string;
  name: string;
  source: ToolSourceKind;
  category: string;
  risk: ToolRiskLevel;
  enabled: boolean;
  autoExecutable: boolean;
  description?: string;
  serverName?: string;
  serverUrl?: string;
  mcpConnector?: "unity" | "unity_official";
}

export interface ToolCapabilityRegistry {
  tools: Record<string, ToolCapability>;
  policy: ToolPermissionPolicy;
}

export interface ToolCallRiskContext {
  workspace?: string | null;
  approvedLocalFileReadPaths?: Iterable<string> | null;
}

export interface ToolIntentFilterOptions {
  runtimeIntent?: ResolvedUserIntent;
}

/** Risks whose authorization must be bound to one exact tool call. */
export function isPerCallOnlyToolRisk(risk: unknown): boolean {
  return risk === "desktop_control" || risk === "destructive";
}

const PLAN_DRAFT_WRITE_TOOL_NAMES = new Set(["write_file", "replace_in_file"]);
const READ_ONLY_RUNTIME_INTENTS = new Set<ResolvedUserIntent>([
  "respond",
  "discuss",
  "analyze",
  "summarize",
  "report",
]);

export interface McpRoutingConfig {
  enabled: boolean;
  threshold: number;
  routerModel: string;
  timeoutMs: number;
  fallbackToFullList: boolean;
  disabledToolKeys: string[];
}

export interface McpRoutingTelemetry {
  routingRan: boolean;
  selectedServerCount: number;
  selectedToolCount: number;
  totalToolCount: number;
  pickSource: "disabled" | "full_list" | "heuristic" | "fallback_full_list" | "safe_empty";
  fallbackReason?: string;
  latencyMs: number;
  estimatedTokenCost?: number;
  selectedIntent?: McpToolsetIntent;
  selectedBundle?: string;
  selectedToolNames?: string[];
  schemaChars?: number;
}

export type GameEngine = "unity" | "godot" | "unreal";

export type McpRoutingPriorityMode = "none" | "engine_mcp_first";

export interface GameEngineMcpRoutingContext {
  preferStructuredScriptEdits?: boolean;
  engine?: GameEngine | null;
}

export type McpToolsetIntent =
  | "general"
  | "unity_console_diagnostics"
  | "unity_script_fix"
  | "unity_scene_object"
  | "unity_asset_prefab_material"
  | "unity_build_package"
  | "unity_editor_action"
  | "godot_console_diagnostics"
  | "godot_script_fix"
  | "godot_scene_node"
  | "godot_asset_resource"
  | "godot_build_export"
  | "godot_editor_action"
  | "unreal_output_log_diagnostics"
  | "unreal_blueprint_or_code_fix"
  | "unreal_level_actor"
  | "unreal_asset_material"
  | "unreal_build_package"
  | "unreal_editor_action";

export interface McpToolsetBundle {
  id: string;
  intent: McpToolsetIntent;
  requiredTools: string[];
  preferredTools: string[];
  maxTools: number;
}

type SkillLike = {
  name: string;
  desc?: string;
  type?: string;
  active?: boolean;
};

const READ_ONLY_BUILT_INS = new Set([
  "read_command_output",
  "wait_command_job",
  // Runtime-control ingress: it never executes a workspace read/write and is
  // consumed before ordinary tool partitioning.
  "submit_plan_candidate",
  "record_execution_contract",
  "resolve_review_finding",
  "update_tasks",
  // No workspace effect. Dispatch has a separate ownership and persistence
  // fence. Applying a proposal is authorized as the ordinary file tool.
  "coordinate_sessions",
  "prepare_session_change",
  "ask_user_questions",
  "load_skill",
  "tool_search",
  "spawn_subagent",
  "wait_subagents",
  "cancel_subagent",
  "list_directory",
  "read_file",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
  "index_workspace_documents",
  "knowledge_search",
  "knowledge_get_excerpt",
  "glob_search",
  "grep_search",
  "repo_map_status",
  "repo_map_search",
  "repo_map_context",
  "repo_map_files",
  "repo_map_impact",
  "code_ast_query",
  "find_symbol_references",
  "git_status",
  "git_diff",
  "read_pty_buffer",
  "read_pty_tail",
  "read_pty_since",
  "get_pty_status",
  "get_project_skeleton",
  "get_file_outline",
  ...WORKSPACE_SESSION_READ_TOOL_NAMES,
]);

const SHELL_BUILT_INS = new Set(["run_command", "run_isolated_test", "execute_command", "send_pty_input"]);
const BROWSER_CONTROL_BUILT_INS = new Set(["browser_evaluate"]);
const DESKTOP_CONTROL_BUILT_INS = new Set(["computer_use"]);
const DESTRUCTIVE_BUILT_INS = new Set(["delete_workspace_path"]);
const EXTERNAL_READ_BUILT_INS = new Set(["web_search", "web_fetch", ...RUNTIME_V2_EDITOR_READ_TOOL_NAMES]);

export interface BuiltInValidationAdapterCapability {
  surface: "browser" | "desktop";
  toolName: string;
  risk: "browser_control" | "desktop_control";
}

/**
 * Runtime adapter registry used by typed Plan validation. Registration proves
 * that MAIN has a structured executor for the primitive; task completion still
 * requires an actual result from that executor and its ordinary permission gate.
 */
export function getBuiltInValidationAdapterCapability(
  surface: "browser" | "desktop",
): BuiltInValidationAdapterCapability | null {
  const toolName = surface === "browser" ? "browser_evaluate" : "computer_use";
  const registered = surface === "browser"
    ? BROWSER_CONTROL_BUILT_INS.has(toolName)
    : DESKTOP_CONTROL_BUILT_INS.has(toolName);
  return registered
    ? {
        surface,
        toolName,
        risk: surface === "browser" ? "browser_control" : "desktop_control",
      }
    : null;
}

const LOCAL_FILE_READ_BUILT_INS = new Set([
  "read_file",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
]);

const EXTERNAL_READ_MCP_TOOL_NAMES = new Set([
  "find_gameobjects",
  "get_sha",
  "read_console",
  "unity_docs",
  "unity_reflect",
]);

const READ_VERBS = [
  "read",
  "get",
  "list",
  "search",
  "find",
  "fetch",
  "query",
  "select",
  "inspect",
  "analyze",
  "summarize",
  "lookup",
  "retrieve",
  "status",
  "diagnostics",
  "symbols",
  "references",
];

const WRITE_VERBS = [
  "write",
  "create",
  "update",
  "patch",
  "replace",
  "insert",
  "post",
  "comment",
  "send",
  "publish",
  "close",
  "merge",
  "approve",
  "assign",
  "label",
  "edit",
  "set",
  "run",
  "execute",
  "call",
];

const DESTRUCTIVE_TERMS = [
  "delete",
  "remove",
  "drop",
  "truncate",
  "reset",
  "destroy",
  "erase",
  "purge",
  "kill",
  "terminate",
  "format",
  "rm ",
];

const BROWSER_TERMS = [
  "browser",
  "devtools",
  "playwright",
  "puppeteer",
  "chromium",
  "chrome",
  "page",
  "dom",
  "screenshot",
  "click",
  "type",
  "fill",
  "navigate",
  "press",
  "hover",
  "viewport",
  "localhost",
];

const DESKTOP_CONTROL_TERMS = [
  "computer use",
  "computer_use",
  "desktop control",
  "desktop automation",
  "accessibility api",
  "applescript",
  "osascript",
  "system events",
  "tauri driver",
  "webdriver",
  "桌面控制",
  "桌面自动化",
  "无障碍 api",
];

const WEB_RESEARCH_TERMS = [
  "web",
  "search",
  "research",
  "exa",
  "tavily",
  "searx",
  "serp",
  "crawl",
  "fetch",
  "url",
  "http",
];

const GITHUB_TERMS = ["github", "git hub", "issue", "pull request", " pr ", "repo", "repository"];
const DATABASE_TERMS = ["sql", "sqlite", "postgres", "postgresql", "mysql", "database", "db", "table"];
const UNITY_TERMS = ["unity", "gameobject", "prefab", "scene", "asset", "editor"];
const GODOT_TERMS = [
  "godot",
  "gdscript",
  "gds",
  "scene",
  "node",
  "resource",
  "project",
  "editor",
];
const UNREAL_TERMS = [
  "unreal",
  " ue ",
  "ue4",
  "ue5",
  "blueprint",
  "actor",
  "level",
  "map",
  "asset",
  "editor",
];
const GAME_ENGINE_COMMON_TERMS = [
  "scene",
  "asset",
  "editor",
  "script",
  "code",
  "build",
  "package",
  "export",
  "log",
  "console",
  "diagnostic",
  "error",
  "warning",
  "场景",
  "资源",
  "编辑器",
  "脚本",
  "代码",
  "构建",
  "打包",
  "导出",
  "日志",
  "控制台",
  "诊断",
  "报错",
  "错误",
  "警告",
];
const UNITY_CONSOLE_TERMS = ["console", "error", "warning", "compile", "报错", "错误", "警告", "编译"];
const UNITY_SCRIPT_EDIT_TERMS = [
  "fix",
  "repair",
  "patch",
  "edit",
  "modify",
  "refactor",
  "script",
  "code",
  "c#",
  "cs",
  "修复",
  "补丁",
  "修改",
  "脚本",
  "代码",
  "编译",
  "报错",
  "错误",
];

export function createDefaultToolPermissionPolicy(): ToolPermissionPolicy {
  return {
    autoExecuteRiskLevels: ["read_only", "external_read"],
    approvalRequiredRiskLevels: [
      "local_file_read",
      "workspace_write",
      "shell",
      "external_write",
      "browser_control",
      "desktop_control",
      "destructive",
    ],
    disabledRiskLevels: [],
  };
}

export function normalizeToolPermissionPolicy(policy?: Partial<ToolPermissionPolicy> | null): ToolPermissionPolicy {
  const defaults = createDefaultToolPermissionPolicy();
  const valid = new Set<ToolRiskLevel>([
    "read_only",
    "workspace_write",
    "shell",
    "local_file_read",
    "external_read",
    "external_write",
    "browser_control",
    "desktop_control",
    "destructive",
  ]);
  const normalizeRiskList = (value: unknown, fallback: ToolRiskLevel[]) =>
    Array.isArray(value)
      ? value.filter((item): item is ToolRiskLevel => valid.has(item as ToolRiskLevel))
      : fallback;

  return {
    autoExecuteRiskLevels: normalizeRiskList(
      policy?.autoExecuteRiskLevels,
      defaults.autoExecuteRiskLevels,
    ).filter((risk) => !isPerCallOnlyToolRisk(risk)),
    approvalRequiredRiskLevels: normalizeRiskList(
      policy?.approvalRequiredRiskLevels,
      defaults.approvalRequiredRiskLevels,
    ),
    disabledRiskLevels: normalizeRiskList(policy?.disabledRiskLevels, defaults.disabledRiskLevels),
  };
}

export function createDefaultMcpRoutingConfig(): McpRoutingConfig {
  return {
    enabled: true,
    threshold: 24,
    routerModel: "",
    timeoutMs: 800,
    fallbackToFullList: true,
    disabledToolKeys: [],
  };
}

export function normalizeMcpRoutingConfig(config?: Partial<McpRoutingConfig> | null): McpRoutingConfig {
  const defaults = createDefaultMcpRoutingConfig();
  const threshold = Number(config?.threshold);
  const timeoutMs = Number(config?.timeoutMs);
  return {
    enabled: typeof config?.enabled === "boolean" ? config.enabled : defaults.enabled,
    threshold: Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : defaults.threshold,
    routerModel: typeof config?.routerModel === "string" ? config.routerModel : defaults.routerModel,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : defaults.timeoutMs,
    fallbackToFullList:
      typeof config?.fallbackToFullList === "boolean"
        ? config.fallbackToFullList
        : defaults.fallbackToFullList,
    disabledToolKeys: Array.isArray(config?.disabledToolKeys)
      ? config.disabledToolKeys.filter((key): key is string => typeof key === "string" && key.trim().length > 0)
      : defaults.disabledToolKeys,
  };
}

function normalizeText(value: string | undefined): string {
  return (value || "").toLowerCase().replace(/[_/-]+/g, " ");
}

function containsAny(text: string, terms: string[]): boolean {
  return terms.some((term) => text.includes(term));
}

function containsWriteIntent(text: string): boolean {
  return containsAny(text, WRITE_VERBS) || containsAny(text, DESTRUCTIVE_TERMS);
}

function containsReadIntent(text: string): boolean {
  return containsAny(text, READ_VERBS);
}

function stripSqlLiteralsAndComments(sql: string): string {
  let output = "";
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1] || "";
    if (char === "-" && next === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n") index += 1;
      output += "\n";
      index += sql[index] === "\n" ? 1 : 0;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) {
        output += sql[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      index = Math.min(sql.length, index + 2);
      continue;
    }
    if (
      char === "#" &&
      next !== ">" &&
      (index === 0 || /\s/.test(sql[index - 1] || ""))
    ) {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      output += "\n";
      index += sql[index] === "\n" ? 1 : 0;
      continue;
    }
    if (char === "$" && /^\$[A-Za-z0-9_]*\$/.test(sql.slice(index))) {
      const delimiter = sql.slice(index).match(/^\$[A-Za-z0-9_]*\$/)?.[0] || "";
      const closeIndex = delimiter ? sql.indexOf(delimiter, index + delimiter.length) : -1;
      if (closeIndex < 0) return `${output} unresolved_literal`;
      const literal = sql.slice(index, closeIndex + delimiter.length);
      output += literal.replace(/[^\n]/g, " ");
      index = closeIndex + delimiter.length;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      output += " ";
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "\\") {
          output += "  ";
          index += 2;
          continue;
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            output += "  ";
            index += 2;
            continue;
          }
          output += " ";
          index += 1;
          closed = true;
          break;
        }
        output += sql[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      if (!closed) return `${output} unresolved_literal`;
      continue;
    }
    if (char === "[") {
      const closeIndex = sql.indexOf("]", index + 1);
      if (closeIndex < 0) return `${output} unresolved_identifier`;
      output += " ".repeat(closeIndex - index + 1);
      index = closeIndex + 1;
      continue;
    }
    output += char.toLowerCase();
    index += 1;
  }
  return output;
}

type SqlArgumentKey = "sql" | "statement" | "query" | "input";

function getNonEmptySqlArgument(
  args: Record<string, unknown>,
): { key: SqlArgumentKey; value: string } | null {
  for (const key of ["sql", "statement", "query", "input"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return { key, value };
  }
  return null;
}

function looksLikeSqlText(value: string): boolean {
  if (/\/\*[!+]/.test(value)) return true;
  const normalized = stripSqlLiteralsAndComments(value).trim();
  if (!normalized || /\bunresolved_(?:literal|identifier)\b/.test(normalized)) return false;
  return /^(?:\(+\s*)?(?:select|with|explain|describe|desc|show|values|insert|update|delete|drop|alter|truncate|create|replace|vacuum|grant|revoke|merge|upsert|call|execute|attach|detach|reindex|copy|do|pragma|begin|commit|rollback|set|lock)\b/i.test(normalized);
}

function hasSqlShapedArguments(args: Record<string, unknown>): boolean {
  const sqlArgument = getNonEmptySqlArgument(args);
  if (!sqlArgument) return false;
  // `sql` and `statement` are explicit execution contracts. Generic `query`
  // and `input` fields are also treated as SQL when their text has a SQL
  // statement shape, without reclassifying ordinary search prompts.
  return sqlArgument.key === "sql" ||
    sqlArgument.key === "statement" ||
    looksLikeSqlText(sqlArgument.value);
}

function isSqlReadOnly(args: Record<string, unknown>): boolean | null {
  const sqlArgument = getNonEmptySqlArgument(args);
  if (!sqlArgument) return null;
  const sqlValue = sqlArgument.value;
  // MySQL executes version comments (`/*!...*/`) and vendor hint comments can
  // alter statement semantics. They must never disappear into the ordinary
  // comment stripper while a generic database tool remains auto-approved.
  if (/\/\*[!+]/.test(sqlValue)) return false;
  const normalized = stripSqlLiteralsAndComments(sqlValue).trim();
  // Once a tool call carries SQL-shaped input, ambiguity must not inherit the
  // registry's declared risk. Database MCP servers commonly describe a generic
  // query tool as read-only even though hooks can replace its statement.
  if (!normalized) return false;
  if (/\bunresolved_(?:literal|identifier)\b/.test(normalized)) return false;
  if (/\b(insert|update|delete|drop|alter|truncate|create|replace|vacuum|grant|revoke|merge|upsert|call|execute|attach|detach|reindex)\b/.test(normalized)) {
    return false;
  }
  if (/\bselect\b[\s\S]*\binto\b/.test(normalized)) return false;
  const statements = normalized
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  if (statements.length === 0) return false;
  const readOnlyStatement = /^(?:\(+\s*)?(?:select|with|explain|describe|desc|show|values)\b/;
  if (!statements.every((statement) => readOnlyStatement.test(statement))) return false;
  return true;
}

export function normalizeLocalFileReadPath(value: string | null | undefined): string {
  const raw = String(value || "").trim().replace(/\\/g, "/");
  if (!raw) return "";

  const driveMatch = raw.match(/^([A-Za-z]:)(?:\/+|$)(.*)$/);
  const root = driveMatch ? `${driveMatch[1]}/` : raw.startsWith("/") ? "/" : "";
  const rest = driveMatch ? driveMatch[2] : root ? raw.replace(/^\/+/, "") : raw;
  const parts: string[] = [];

  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0) {
        parts.pop();
      } else if (!root) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }

  const normalized = `${root}${parts.join("/")}`;
  if (normalized.length > 1 && normalized.endsWith("/")) return normalized.slice(0, -1);
  return normalized || root;
}

function isAbsoluteLocalPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function pathStartsWithRoot(path: string, root: string): boolean {
  const normalizedPath = normalizeLocalFileReadPath(path);
  const normalizedRoot = normalizeLocalFileReadPath(root);
  if (!normalizedPath || !normalizedRoot) return false;
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function getLocalFileReadPathForToolCall(
  name: string,
  args: Record<string, unknown>,
  workspace?: string | null,
  fullAccess = false,
): string | null {
  if (!LOCAL_FILE_READ_BUILT_INS.has(name) && !(fullAccess && isGlobalFileTool(name, false))) return null;
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath || !isAbsoluteLocalPath(rawPath)) return null;
  if (workspace && pathStartsWithRoot(rawPath, workspace)) return null;
  return normalizeLocalFileReadPath(rawPath);
}

export function isLocalFileReadApproved(
  path: string,
  approvedPaths?: Iterable<string> | null,
): boolean {
  const normalizedPath = normalizeLocalFileReadPath(path);
  if (!normalizedPath || !approvedPaths) return false;
  for (const approved of approvedPaths) {
    if (normalizeLocalFileReadPath(approved) === normalizedPath) return true;
  }
  return false;
}

export function classifyBuiltInTool(name: string): ToolRiskLevel {
  return classifyKnownBuiltInTool(name) ?? "external_write";
}

/**
 * Classify only registered built-ins. Unlike classifyBuiltInTool(), this does
 * not conservatively coerce an unknown name to external_write, so evidence
 * consumers can keep unknown tools non-authoritative.
 */
export function classifyKnownBuiltInTool(name: string): ToolRiskLevel | null {
  if (READ_ONLY_BUILT_INS.has(name)) return "read_only";
  if (EXTERNAL_READ_BUILT_INS.has(name)) return "external_read";
  if (SHELL_BUILT_INS.has(name)) return "shell";
  if (BROWSER_CONTROL_BUILT_INS.has(name)) return "browser_control";
  if (DESKTOP_CONTROL_BUILT_INS.has(name)) return "desktop_control";
  if (DESTRUCTIVE_BUILT_INS.has(name)) return "destructive";
  if (BUILTIN_WORKSPACE_MUTATION_TOOL_NAMES.has(name)) return "workspace_write";
  if (name === ENABLE_UNITY_OFFICIAL_MCP_TOOL || MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(name)) return "external_write";
  return null;
}

export function classifySkillTool(skillOrTool: SkillLike | ToolDefinition): ToolRiskLevel {
  const name = "function" in skillOrTool ? skillOrTool.function.name : skillOrTool.name;
  const description = "function" in skillOrTool ? skillOrTool.function.description : skillOrTool.desc;
  const text = normalizeText(`${name} ${description || ""}`);

  if (containsAny(text, DESTRUCTIVE_TERMS)) return "destructive";
  if (containsAny(text, DESKTOP_CONTROL_TERMS)) return "desktop_control";
  if (containsAny(text, BROWSER_TERMS)) return "browser_control";
  if (containsWriteIntent(text)) return "external_write";
  if (containsReadIntent(text)) return "external_read";
  return "external_write";
}

export function classifyMcpTool(tool: MCPTool, server?: MCPServer): ToolRiskLevel {
  const remoteName = getMcpToolRemoteName(tool);
  const text = normalizeText(`${server?.name || ""} ${remoteName} ${tool.description || ""}`);
  const connector = getMcpToolOrigin(tool)?.connector;
  const unityConnector = connector === "unity";
  if (unityConnector && remoteName === "read_console") return "external_write";
  if (connector !== "unity_official" && EXTERNAL_READ_MCP_TOOL_NAMES.has(remoteName)) return "external_read";
  const risk = classifyMcpToolDescription(text);
  // A raw Editor tool may run code or combine actions. Only the explicit
  // read-only tools above and the fixed built-in aliases can grant reads.
  return connector && risk === "external_read" ? "external_write" : risk;
}

function classifyMcpToolDescription(text: string): ToolRiskLevel {
  if (containsAny(text, DESTRUCTIVE_TERMS)) return "destructive";
  if (containsAny(text, DESKTOP_CONTROL_TERMS)) return "desktop_control";

  if (containsAny(text, DATABASE_TERMS)) {
    if (containsAny(text, ["drop", "truncate", "delete", "alter"])) return "destructive";
    if (containsAny(text, ["select", "read", "list", "schema", "explain", "describe"])) return "external_read";
    return "external_write";
  }

  if (containsAny(text, BROWSER_TERMS)) return "browser_control";

  if (containsAny(text, GITHUB_TERMS)) {
    if (containsWriteIntent(text) && !/(\bget\b|\blist\b|\bsearch\b|\bread\b)/.test(text)) {
      return "external_write";
    }
    if (containsAny(text, ["comment", "create", "update", "close", "merge", "label", "assign"])) {
      return "external_write";
    }
    return "external_read";
  }

  if (containsAny(text, WEB_RESEARCH_TERMS)) {
    if (containsWriteIntent(text) && !containsReadIntent(text)) return "external_write";
    return "external_read";
  }

  if (containsWriteIntent(text)) return "external_write";
  if (containsReadIntent(text)) return "external_read";
  return "external_write";
}

function buildServerLookup(servers: MCPServer[]): Record<string, MCPServer> {
  const lookup: Record<string, MCPServer> = {};
  for (const server of servers) {
    lookup[server.url] = server;
  }
  return lookup;
}

export function isRiskAutoExecutable(risk: ToolRiskLevel, policy?: ToolPermissionPolicy): boolean {
  if (isPerCallOnlyToolRisk(risk)) return false;
  const normalized = normalizeToolPermissionPolicy(policy);
  return normalized.autoExecuteRiskLevels.includes(risk) && !normalized.disabledRiskLevels.includes(risk);
}

export function buildToolCapabilityRegistry(params: {
  toolDefinitions: ToolDefinition[];
  skills?: SkillLike[];
  mcpTools?: MCPTool[];
  mcpServers?: MCPServer[];
  mcpToolServerMap?: Record<string, string>;
  /** Exact source/name projection used by the current Turn. */
  toolCatalog?: ToolCatalog;
  policy?: ToolPermissionPolicy;
}): ToolCapabilityRegistry {
  const policy = normalizeToolPermissionPolicy(params.policy);
  const tools: Record<string, ToolCapability> = {};
  const skillToolNames = new Set(
    (params.skills ?? [])
      .filter((skill) => skill.active !== false && skill.type === "tool")
      .map((skill) =>
        skill.name
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .replace(/_+/g, "_"),
      )
      .filter(Boolean),
  );
  const mcpToolByName = new Map((params.mcpTools ?? []).map((tool) => [tool.name, tool]));
  const serverByUrl = buildServerLookup(params.mcpServers ?? []);

  for (const definition of params.toolDefinitions) {
    const name = definition.function.name;
    const catalogLookup = params.toolCatalog?.lookup(name);
    const catalogEntry = catalogLookup?.status === "resolved" ? catalogLookup.entry : undefined;
    const mcpTool = catalogEntry?.source === "mcp"
      ? catalogEntry.mcpTool
      : mcpToolByName.get(name);
    const serverUrl = mcpTool
      ? getMcpToolServerUrl(mcpTool, params.mcpToolServerMap)
      : params.mcpToolServerMap?.[name];
    const origin = mcpTool ? getMcpToolOrigin(mcpTool) : undefined;
    // Several independently managed registrations can share one endpoint.
    // An attached identity must keep its own server's permissions; selecting
    // another registration by URL alone can lower its risk classification.
    const server = origin
      ? (params.mcpServers ?? []).find((candidate) =>
          candidate.name === origin.serverName && candidate.url === origin.serverUrl)
      : serverUrl ? serverByUrl[serverUrl] : undefined;
    const source: ToolSourceKind = catalogEntry?.source ||
      (mcpTool ? "mcp" : skillToolNames.has(name) ? "skill" : "built_in");
    const unavailableMcpIdentity = source === "mcp" && Boolean(origin) &&
      (!server || server.enabled === false);
    const risk =
      source === "mcp" && mcpTool
        ? classifyMcpTool(mcpTool, server)
        : source === "skill"
        ? classifySkillTool(definition)
        : classifyBuiltInTool(name);

    tools[name] = {
      key: source === "mcp" && server?.name ? `${server.name}:${name}` : name,
      name,
      source,
      category: deriveToolCategory(name, definition.function.description, risk, source),
      risk,
      enabled: !unavailableMcpIdentity && !policy.disabledRiskLevels.includes(risk),
      autoExecutable: !unavailableMcpIdentity && isRiskAutoExecutable(risk, policy),
      description: definition.function.description,
      serverName: server?.name,
      serverUrl,
      ...(source === "mcp" && origin?.connector ? { mcpConnector: origin.connector } : {}),
    };
  }

  return { tools, policy };
}

function deriveToolCategory(
  name: string,
  description: string | undefined,
  risk: ToolRiskLevel,
  source: ToolSourceKind,
): string {
  const text = normalizeText(`${name} ${description || ""}`);
  if (risk === "desktop_control" || DESKTOP_CONTROL_BUILT_INS.has(name)) return "desktop";
  if (source === "built_in" && containsAny(text, BROWSER_TERMS)) return "browser";
  if (source === "built_in" && EXTERNAL_READ_BUILT_INS.has(name)) return "research";
  if (source === "mcp" && containsAny(text, BROWSER_TERMS)) return "browser";
  if (source === "mcp" && containsAny(text, GITHUB_TERMS)) return "github";
  if (source === "mcp" && containsAny(text, DATABASE_TERMS)) return "database";
  if (source === "mcp" && containsAny(text, WEB_RESEARCH_TERMS)) return "research";
  if (risk === "shell") return "shell";
  if (risk === "workspace_write") return "workspace";
  if (risk === "read_only") return "workspace_read";
  return source;
}

export function getToolRiskLevelForCall(
  name: string,
  args: Record<string, unknown>,
  registry?: ToolCapabilityRegistry,
  context: ToolCallRiskContext = {},
): ToolRiskLevel {
  const capability = registry?.tools[name];
  // The Editor contract owns this risk. Generic SQL/argument heuristics
  // must not reinterpret a raw Editor action as a read.
  if (capability?.mcpConnector) return capability.risk;
  // Classify the actual operation, including the source side of a move.
  if (name === "apply_patch" && capability?.source !== "mcp" &&
      resolveWorkspaceMutationRequests(name, args).some(item => item.operation === "delete")) return "destructive";
  const localFileReadPath = getLocalFileReadPathForToolCall(name, args, context.workspace);
  if (
    localFileReadPath &&
    !isLocalFileReadApproved(localFileReadPath, context.approvedLocalFileReadPaths)
  ) {
    return "local_file_read";
  }
  if (
    capability?.category === "database" ||
    containsAny(normalizeText(name), DATABASE_TERMS) ||
    hasSqlShapedArguments(args)
  ) {
    const readOnlySql = isSqlReadOnly(args);
    if (readOnlySql === true) return "external_read";
    if (readOnlySql === false) {
      const sqlValue = (getNonEmptySqlArgument(args)?.value || "").toLowerCase();
      return /\b(drop|truncate|delete|alter)\b/.test(sqlValue) ? "destructive" : "external_write";
    }
  }
  if (SHELL_BUILT_INS.has(name) && looksDangerousShellCommand(args.command)) {
    return "destructive";
  }
  if (capability?.source === "mcp" && /(?:^|_)read_console$/.test(name) &&
    String(args.action ?? "get").toLowerCase() !== "get") return "external_write";
  if (capability) return capability.risk;
  return classifyBuiltInTool(name);
}

export function isToolAutoExecutableForCall(
  name: string,
  args: Record<string, unknown>,
  registry?: ToolCapabilityRegistry,
  policy?: ToolPermissionPolicy,
  context: ToolCallRiskContext = {},
): boolean {
  const effectivePolicy = normalizeToolPermissionPolicy(policy ?? registry?.policy);
  const risk = getToolRiskLevelForCall(name, args, registry, context);
  if (isPerCallOnlyToolRisk(risk)) return false;
  return effectivePolicy.autoExecuteRiskLevels.includes(risk) && !effectivePolicy.disabledRiskLevels.includes(risk);
}

export function filterToolDefinitionsForIntent(
  tools: ToolDefinition[],
  intent: ResolvedUserIntent,
  registry: ToolCapabilityRegistry,
  options: ToolIntentFilterOptions = {},
): ToolDefinition[] {
  const effectiveIntent = options.runtimeIntent ?? intent;

  return tools.filter((tool) => {
    const name = tool.function.name;
    const capability = registry.tools[name];
    if (capability && !capability.enabled) return false;
    const risk = capability?.risk ?? classifyBuiltInTool(name);
    if (registry.policy.disabledRiskLevels.includes(risk)) return false;

    if (effectiveIntent === "plan") {
      if (PLAN_DRAFT_WRITE_TOOL_NAMES.has(name)) return true;
      return risk === "read_only" || risk === "external_read";
    }

    if (READ_ONLY_RUNTIME_INTENTS.has(effectiveIntent)) {
      return risk === "read_only" || risk === "external_read";
    }

    return true;
  });
}

function extractQueryTerms(userPrompt: string): string[] {
  const normalized = normalizeText(userPrompt);
  const latinTerms = normalized.match(/[a-z0-9]{3,}/g) ?? [];
  const cjkTerms = [
    "浏览器",
    "截图",
    "点击",
    "页面",
    "前端",
    "搜索",
    "最新",
    "资料",
    "研究",
    "竞品",
    "github",
    "issue",
    "pr",
    "数据库",
    "表",
    "sql",
    "诊断",
    "符号",
    "引用",
    "引擎",
    "场景",
    "节点",
    "脚本",
    "蓝图",
    "关卡",
    "资源",
    "材质",
    "控制台",
    "日志",
    "构建",
    "打包",
    "导出",
  ].filter((term) => userPrompt.toLowerCase().includes(term));
  return Array.from(new Set([...latinTerms, ...cjkTerms])).slice(0, 48);
}

function scoreMcpToolForPrompt(tool: MCPTool, server: MCPServer | undefined, userPrompt: string): number {
  const prompt = normalizeText(userPrompt);
  const text = normalizeText(`${server?.name || ""} ${tool.name} ${tool.description || ""}`);
  let score = 0;

  for (const term of extractQueryTerms(userPrompt)) {
    if (text.includes(term.toLowerCase())) score += 3;
  }

  if (containsAny(prompt, ["browser", "localhost", "screenshot", "dom", "click", "网页", "页面", "截图", "点击", "前端"]) && containsAny(text, BROWSER_TERMS)) {
    score += 14;
  }
  if (containsAny(prompt, ["search", "latest", "research", "docs", "资料", "最新", "搜索", "研究", "竞品"]) && containsAny(text, WEB_RESEARCH_TERMS)) {
    score += 12;
  }
  if (containsAny(prompt, ["github", "issue", "pull request", " pr ", "代码搜索"]) && containsAny(text, GITHUB_TERMS)) {
    score += 12;
  }
  if (containsAny(prompt, ["database", "sqlite", "postgres", "mysql", "sql", "数据库"]) && containsAny(text, DATABASE_TERMS)) {
    score += 10;
  }
  if (containsAny(prompt, ["diagnostic", "symbol", "reference", "rename", "诊断", "符号", "引用"]) && containsAny(text, ["lsp", "diagnostic", "symbol", "reference", "rename"])) {
    score += 10;
  }
  if (containsAny(prompt, UNITY_TERMS) && containsAny(text, UNITY_TERMS)) {
    score += 12;
  }
  if (containsAny(prompt, GODOT_TERMS) && containsAny(text, GODOT_TERMS)) {
    score += 12;
  }
  if (containsAny(prompt, UNREAL_TERMS) && containsAny(text, UNREAL_TERMS)) {
    score += 12;
  }
  if (containsAny(prompt, UNITY_CONSOLE_TERMS) && containsAny(text, ["read_console", "console"])) {
    score += 64;
  }

  if (score === 0 && classifyMcpTool(tool, server) === "external_read" && containsReadIntent(text)) {
    score += 1;
  }

  return score;
}

function normalizeGameEngine(engine: string | null | undefined): GameEngine | null {
  const normalized = String(engine || "").trim().toLowerCase();
  if (normalized === "unity") return "unity";
  if (normalized === "godot") return "godot";
  if (normalized === "unreal") return "unreal";
  return null;
}

function getGameEngineTerms(engine: GameEngine): string[] {
  if (engine === "godot") return GODOT_TERMS;
  if (engine === "unreal") return UNREAL_TERMS;
  return UNITY_TERMS;
}

function scoreGameEngineIntentToolPreference(
  tool: MCPTool,
  server: MCPServer | undefined,
  intent: McpToolsetIntent,
): number {
  const text = normalizeText(`${server?.name || ""} ${tool.name} ${tool.description || ""}`);
  if (/(console|output|log|diagnostic|error|warning|read_|get_|list_|inspect|控制台|日志|诊断|错误|警告)/.test(text)) {
    if (
      intent === "unity_console_diagnostics" ||
      intent === "godot_console_diagnostics" ||
      intent === "unreal_output_log_diagnostics"
    ) {
      return 28;
    }
  }
  if (/(script|code|gdscript|c#|cpp|c\+\+|blueprint|apply|edit|patch|脚本|代码|蓝图|修改|修复)/.test(text)) {
    if (
      intent === "unity_script_fix" ||
      intent === "godot_script_fix" ||
      intent === "unreal_blueprint_or_code_fix"
    ) {
      return 24;
    }
  }
  if (/(scene|node|gameobject|component|actor|level|map|hierarchy|camera|场景|节点|对象|组件|关卡)/.test(text)) {
    if (
      intent === "unity_scene_object" ||
      intent === "godot_scene_node" ||
      intent === "unreal_level_actor"
    ) {
      return 22;
    }
  }
  if (/(asset|resource|prefab|material|texture|mesh|animation|资源|预制体|材质|贴图|动画)/.test(text)) {
    if (
      intent === "unity_asset_prefab_material" ||
      intent === "godot_asset_resource" ||
      intent === "unreal_asset_material"
    ) {
      return 18;
    }
  }
  if (/(build|package|export|cook|apk|ipa|shipping|构建|打包|导出|发布)/.test(text)) {
    if (
      intent === "unity_build_package" ||
      intent === "godot_build_export" ||
      intent === "unreal_build_package"
    ) {
      return 18;
    }
  }
  if (/(editor|menu|run|play|simulate|编辑器|菜单|运行|播放)/.test(text)) {
    if (
      intent === "unity_editor_action" ||
      intent === "godot_editor_action" ||
      intent === "unreal_editor_action"
    ) {
      return 16;
    }
  }
  return 0;
}

function scoreGameEngineMcpToolPreference(
  tool: MCPTool,
  server: MCPServer | undefined,
  userPrompt: string,
  context?: GameEngineMcpRoutingContext,
): number {
  const engine = normalizeGameEngine(context?.engine);
  if (!engine) return 0;
  const prompt = normalizeText(userPrompt);
  const text = normalizeText(`${server?.name || ""} ${tool.name} ${tool.description || ""}`);
  const engineTerms = getGameEngineTerms(engine);
  const selectedIntent = inferGameEngineMcpToolsetIntent(userPrompt, context);
  const bundle = buildGameEngineMcpToolsetBundle(selectedIntent, context);
  let score = 0;

  if (containsAny(text, engineTerms)) score += 36;
  if (containsAny(text, GAME_ENGINE_COMMON_TERMS)) score += 6;
  if (containsAny(prompt, GAME_ENGINE_COMMON_TERMS) && containsAny(text, GAME_ENGINE_COMMON_TERMS)) {
    score += 10;
  }
  if (bundle?.requiredTools.includes(tool.name)) score += 56;
  if (bundle?.preferredTools.includes(tool.name)) score += 34;
  score += scoreGameEngineIntentToolPreference(tool, server, selectedIntent);
  if (engine === "unity") {
    score += scoreUnityStructuredEditPreference(tool, userPrompt, context);
  }
  return score;
}

function scoreUnityStructuredEditPreference(
  tool: MCPTool,
  userPrompt: string,
  context?: GameEngineMcpRoutingContext,
): number {
  if (!context?.preferStructuredScriptEdits) return 0;
  const prompt = normalizeText(userPrompt);
  if (!containsAny(prompt, UNITY_SCRIPT_EDIT_TERMS)) return 0;
  if (tool.name === "script_apply_edits") return 48;
  if (tool.name === "apply_text_edits") return -48;
  return 0;
}

function compareGameEnginePriorityToolNames(
  left: MCPTool,
  right: MCPTool,
  context?: GameEngineMcpRoutingContext,
): number {
  const engine = normalizeGameEngine(context?.engine);
  if (engine === "unity") return compareUnityPriorityToolNames(left, right, context);

  const rank = (tool: MCPTool): number => {
    const text = normalizeText(`${tool.name} ${tool.description || ""}`);
    if (/(console|output|log|diagnostic|error|warning|read_|get_|list_|inspect|控制台|日志|诊断|错误|警告)/.test(text)) {
      return 200;
    }
    if (/(scene|node|actor|level|map|hierarchy|asset|resource|blueprint|场景|节点|关卡|资源|蓝图)/.test(text)) {
      return 170;
    }
    if (/(script|code|gdscript|c#|cpp|c\+\+|edit|apply|patch|脚本|代码|修改|修复)/.test(text)) {
      return 150;
    }
    if (/(build|package|export|cook|构建|打包|导出|发布)/.test(text)) {
      return 120;
    }
    if (/(editor|menu|run|play|simulate|编辑器|菜单|运行|播放)/.test(text)) {
      return 110;
    }
    return 100;
  };
  const rankDelta = rank(right) - rank(left);
  if (rankDelta !== 0) return rankDelta;
  return left.name.localeCompare(right.name);
}

function compareUnityPriorityToolNames(
  left: MCPTool,
  right: MCPTool,
  context?: GameEngineMcpRoutingContext,
): number {
  if (!context?.preferStructuredScriptEdits) {
    return left.name.localeCompare(right.name);
  }
  const rank = (name: string): number => {
    if (name === "read_console") return 200;
    if (name === "set_active_instance") return 180;
    if (name === "script_apply_edits") return 160;
    if (name === "apply_text_edits") return 10;
    return 100;
  };
  const rankDelta = rank(right.name) - rank(left.name);
  if (rankDelta !== 0) return rankDelta;
  return left.name.localeCompare(right.name);
}

type UnityMcpToolsetIntent = Extract<
  McpToolsetIntent,
  | "unity_console_diagnostics"
  | "unity_script_fix"
  | "unity_scene_object"
  | "unity_asset_prefab_material"
  | "unity_build_package"
  | "unity_editor_action"
>;

const UNITY_TOOLSET_BUNDLES: Record<UnityMcpToolsetIntent, McpToolsetBundle> = {
  unity_console_diagnostics: {
    id: "unity_console_diagnostics",
    intent: "unity_console_diagnostics",
    requiredTools: ["read_console", "set_active_instance"],
    preferredTools: [
      "refresh_unity",
      "get_active_instance",
      "list_instances",
      "find_in_file",
      "get_sha",
    ],
    maxTools: 8,
  },
  unity_script_fix: {
    id: "unity_script_fix",
    intent: "unity_script_fix",
    requiredTools: ["read_console", "set_active_instance", "script_apply_edits"],
    preferredTools: [
      "refresh_unity",
      "find_in_file",
      "get_sha",
      "apply_text_edits",
      "manage_script",
      "read_resource",
      "get_active_instance",
    ],
    maxTools: 12,
  },
  unity_scene_object: {
    id: "unity_scene_object",
    intent: "unity_scene_object",
    requiredTools: ["set_active_instance"],
    preferredTools: [
      "find_gameobjects",
      "manage_gameobject",
      "manage_components",
      "manage_scene",
      "manage_camera",
      "refresh_unity",
      "read_console",
    ],
    maxTools: 12,
  },
  unity_asset_prefab_material: {
    id: "unity_asset_prefab_material",
    intent: "unity_asset_prefab_material",
    requiredTools: ["set_active_instance"],
    preferredTools: [
      "manage_asset",
      "manage_prefabs",
      "manage_material",
      "manage_packages",
      "refresh_unity",
      "read_console",
    ],
    maxTools: 10,
  },
  unity_build_package: {
    id: "unity_build_package",
    intent: "unity_build_package",
    requiredTools: ["read_console", "set_active_instance"],
    preferredTools: [
      "manage_build",
      "manage_packages",
      "refresh_unity",
      "get_active_instance",
    ],
    maxTools: 10,
  },
  unity_editor_action: {
    id: "unity_editor_action",
    intent: "unity_editor_action",
    requiredTools: ["set_active_instance"],
    preferredTools: [
      "execute_menu_item",
      "manage_editor",
      "refresh_unity",
      "read_console",
      "get_active_instance",
    ],
    maxTools: 10,
  },
};

function inferUnityMcpToolsetIntent(
  userPrompt: string,
  context?: GameEngineMcpRoutingContext,
): McpToolsetIntent {
  const prompt = normalizeText(userPrompt);
  const hasConsoleIntent = containsAny(prompt, UNITY_CONSOLE_TERMS);
  const hasFixVerb = containsAny(prompt, [
    "fix",
    "repair",
    "patch",
    "edit",
    "modify",
    "refactor",
    "resolve",
    "修复",
    "补丁",
    "修改",
    "改",
    "解决",
  ]);
  const hasScriptIntent =
    context?.preferStructuredScriptEdits === true ||
    containsAny(prompt, ["script", "c#", "cs", "compiler", "脚本", "代码"]) ||
    (hasFixVerb && containsAny(prompt, UNITY_SCRIPT_EDIT_TERMS));
  if (hasConsoleIntent && hasScriptIntent) return "unity_script_fix";
  if (hasScriptIntent) return "unity_script_fix";
  if (containsAny(prompt, ["build", "package", "apk", "ipa", "player", "构建", "打包", "发布", "包管理"])) {
    return "unity_build_package";
  }
  if (containsAny(prompt, ["prefab", "asset", "material", "texture", "资源", "预制体", "材质", "贴图"])) {
    return "unity_asset_prefab_material";
  }
  if (containsAny(prompt, ["gameobject", "component", "scene", "camera", "hierarchy", "对象", "组件", "场景", "相机"])) {
    return "unity_scene_object";
  }
  if (containsAny(prompt, ["menu item", "editor", "菜单", "编辑器", "窗口"])) {
    return "unity_editor_action";
  }
  return "unity_console_diagnostics";
}

function inferGameEngineMcpToolsetIntent(
  userPrompt: string,
  context?: GameEngineMcpRoutingContext,
): McpToolsetIntent {
  const engine = normalizeGameEngine(context?.engine);
  if (engine === "unity") return inferUnityMcpToolsetIntent(userPrompt, context);

  const prompt = normalizeText(userPrompt);
  const hasConsoleIntent = containsAny(prompt, [
    ...UNITY_CONSOLE_TERMS,
    "log",
    "output",
    "diagnostic",
    "crash",
    "trace",
    "stack",
    "日志",
    "控制台",
    "输出",
    "诊断",
    "崩溃",
    "堆栈",
  ]);
  const hasFixVerb = containsAny(prompt, [
    "fix",
    "repair",
    "patch",
    "edit",
    "modify",
    "refactor",
    "resolve",
    "修复",
    "补丁",
    "修改",
    "改",
    "解决",
  ]);

  if (engine === "godot") {
    const hasScriptIntent =
      containsAny(prompt, ["script", "gdscript", "gds", "c#", "cs", "code", "脚本", "代码"]) ||
      (hasFixVerb && containsAny(prompt, ["compile", "error", "报错", "错误", "编译"]));
    if (hasConsoleIntent && hasScriptIntent) return "godot_script_fix";
    if (hasScriptIntent) return "godot_script_fix";
    if (containsAny(prompt, ["build", "export", "package", "apk", "ipa", "构建", "导出", "打包", "发布"])) {
      return "godot_build_export";
    }
    if (containsAny(prompt, ["resource", "asset", "material", "texture", "shader", "资源", "材质", "贴图", "着色器"])) {
      return "godot_asset_resource";
    }
    if (containsAny(prompt, ["scene", "node", "camera", "control", "canvas", "场景", "节点", "相机", "控件", "画布"])) {
      return "godot_scene_node";
    }
    if (containsAny(prompt, ["editor", "menu", "run", "play", "编辑器", "菜单", "运行", "播放"])) {
      return "godot_editor_action";
    }
    if (hasConsoleIntent) return "godot_console_diagnostics";
    return "godot_scene_node";
  }

  if (engine === "unreal") {
    const hasScriptIntent =
      containsAny(prompt, ["blueprint", "c++", "cpp", "script", "code", "蓝图", "脚本", "代码"]) ||
      (hasFixVerb && containsAny(prompt, ["compile", "error", "报错", "错误", "编译"]));
    if (hasConsoleIntent && hasScriptIntent) return "unreal_blueprint_or_code_fix";
    if (hasScriptIntent) return "unreal_blueprint_or_code_fix";
    if (containsAny(prompt, ["build", "package", "cook", "shipping", "构建", "打包", "烘焙", "发布"])) {
      return "unreal_build_package";
    }
    if (containsAny(prompt, ["asset", "material", "texture", "mesh", "animation", "资源", "材质", "贴图", "网格", "动画"])) {
      return "unreal_asset_material";
    }
    if (containsAny(prompt, ["level", "actor", "map", "pawn", "component", "camera", "关卡", "蓝图", "角色", "组件", "相机"])) {
      return "unreal_level_actor";
    }
    if (containsAny(prompt, ["editor", "menu", "run", "play", "simulate", "编辑器", "菜单", "运行", "播放", "模拟"])) {
      return "unreal_editor_action";
    }
    if (hasConsoleIntent) return "unreal_output_log_diagnostics";
    return "unreal_level_actor";
  }

  return "general";
}

function buildGameEngineMcpToolsetBundle(
  intent: McpToolsetIntent,
  context?: GameEngineMcpRoutingContext,
): McpToolsetBundle | null {
  const engine = normalizeGameEngine(context?.engine);
  if (engine === "unity" && intent !== "general" && intent in UNITY_TOOLSET_BUNDLES) {
    return UNITY_TOOLSET_BUNDLES[intent as UnityMcpToolsetIntent];
  }
  if (engine === "godot") {
    switch (intent) {
      case "godot_console_diagnostics":
        return {
          id: "godot_console_diagnostics",
          intent,
          requiredTools: [],
          preferredTools: [
            "godot_read_output",
            "read_output",
            "read_console",
            "get_errors",
            "get_diagnostics",
            "read_editor_log",
            "godot_get_errors",
            "godot_get_diagnostics",
          ],
          maxTools: 8,
        };
      case "godot_script_fix":
        return {
          id: "godot_script_fix",
          intent,
          requiredTools: [],
          preferredTools: [
            "godot_edit_script",
            "edit_script",
            "apply_text_edits",
            "manage_script",
            "read_script",
            "godot_get_script",
            "godot_apply_patch",
            "godot_read_output",
            "read_output",
            "get_errors",
          ],
          maxTools: 12,
        };
      case "godot_asset_resource":
        return {
          id: "godot_asset_resource",
          intent,
          requiredTools: [],
          preferredTools: [
            "godot_list_resources",
            "list_resources",
            "inspect_resource",
            "edit_resource",
            "manage_resource",
            "manage_asset",
            "manage_material",
            "import_asset",
          ],
          maxTools: 10,
        };
      case "godot_build_export":
        return {
          id: "godot_build_export",
          intent,
          requiredTools: [],
          preferredTools: [
            "godot_export_project",
            "export_project",
            "build_project",
            "run_project",
            "godot_read_output",
            "read_output",
          ],
          maxTools: 10,
        };
      case "godot_editor_action":
        return {
          id: "godot_editor_action",
          intent,
          requiredTools: [],
          preferredTools: [
            "godot_editor_action",
            "run_project",
            "play_scene",
            "reload_project",
            "execute_editor_command",
            "godot_read_output",
            "read_output",
          ],
          maxTools: 10,
        };
      case "godot_scene_node":
      default:
        return {
          id: "godot_scene_node",
          intent: "godot_scene_node",
          requiredTools: [],
          preferredTools: [
            "godot_get_scene_tree",
            "get_scene_tree",
            "list_nodes",
            "find_nodes",
            "inspect_scene",
            "inspect_node",
            "manage_node",
            "edit_node",
            "manage_scene",
            "godot_read_output",
          ],
          maxTools: 12,
        };
    }
  }
  if (engine === "unreal") {
    switch (intent) {
      case "unreal_output_log_diagnostics":
        return {
          id: "unreal_output_log_diagnostics",
          intent,
          requiredTools: [],
          preferredTools: [
            "unreal_read_output_log",
            "read_output_log",
            "read_log",
            "get_errors",
            "get_diagnostics",
            "unreal_get_diagnostics",
          ],
          maxTools: 8,
        };
      case "unreal_blueprint_or_code_fix":
        return {
          id: "unreal_blueprint_or_code_fix",
          intent,
          requiredTools: [],
          preferredTools: [
            "unreal_read_output_log",
            "read_output_log",
            "find_blueprints",
            "inspect_blueprint",
            "edit_blueprint",
            "compile_blueprint",
            "apply_text_edits",
            "find_symbols",
          ],
          maxTools: 12,
        };
      case "unreal_asset_material":
        return {
          id: "unreal_asset_material",
          intent,
          requiredTools: [],
          preferredTools: [
            "list_assets",
            "find_assets",
            "inspect_asset",
            "edit_asset",
            "manage_asset",
            "manage_material",
            "import_asset",
          ],
          maxTools: 10,
        };
      case "unreal_build_package":
        return {
          id: "unreal_build_package",
          intent,
          requiredTools: [],
          preferredTools: [
            "package_project",
            "build_project",
            "cook_content",
            "run_automation_test",
            "unreal_read_output_log",
            "read_output_log",
          ],
          maxTools: 10,
        };
      case "unreal_editor_action":
        return {
          id: "unreal_editor_action",
          intent,
          requiredTools: [],
          preferredTools: [
            "execute_editor_command",
            "run_editor_utility",
            "play_in_editor",
            "simulate",
            "unreal_read_output_log",
            "read_output_log",
          ],
          maxTools: 10,
        };
      case "unreal_level_actor":
      default:
        return {
          id: "unreal_level_actor",
          intent: "unreal_level_actor",
          requiredTools: [],
          preferredTools: [
            "unreal_find_actors",
            "find_actors",
            "list_actors",
            "inspect_actor",
            "edit_actor",
            "manage_actor",
            "inspect_level",
            "manage_level",
            "unreal_read_output_log",
          ],
          maxTools: 12,
        };
    }
  }
  return null;
}

function selectToolsByName(tools: MCPTool[], names: string[]): MCPTool[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const selected: MCPTool[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const tool = byName.get(name);
    if (!tool || seen.has(tool.name)) continue;
    seen.add(tool.name);
    selected.push(tool);
  }
  return selected;
}

function pushUniqueTool(target: MCPTool[], tool: MCPTool | undefined, seen: Set<string>): void {
  if (!tool || seen.has(tool.name)) return;
  seen.add(tool.name);
  target.push(tool);
}

function toPositiveInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function hasValidApplyTextPreconditionSha(args: Record<string, unknown>): boolean {
  const candidates = [
    args.precondition_sha256,
    args.precondition_sha,
    args.preconditionSha256,
    args.preconditionSha,
  ];
  return candidates.some((value) =>
    typeof value === "string" && /^[a-f0-9]{40,128}$/i.test(value.trim()),
  );
}

export function isUnityApplyTextPrecisePatchArgs(args: Record<string, unknown>): boolean {
  const uri = typeof args.uri === "string" ? args.uri.trim() : "";
  if (!uri) return false;
  if (!hasValidApplyTextPreconditionSha(args)) return false;
  const edits = args.edits;
  if (!Array.isArray(edits) || edits.length === 0) return false;

  return edits.every((edit) => {
    if (!edit || typeof edit !== "object") return false;
    const record = edit as Record<string, unknown>;
    const startLine = toPositiveInteger(record.startLine);
    const startCol = toPositiveInteger(record.startCol);
    const endLine = toPositiveInteger(record.endLine);
    const endCol = toPositiveInteger(record.endCol);
    if (startLine == null || startCol == null || endLine == null || endCol == null) {
      return false;
    }
    if (endLine < startLine) return false;
    if (endLine === startLine && endCol < startCol) return false;
    if (!Object.prototype.hasOwnProperty.call(record, "newText")) return false;
    return true;
  });
}

export function routeMcpToolsForPrompt(params: {
  tools: MCPTool[];
  servers: MCPServer[];
  toolServerMap: Record<string, string>;
  userPrompt: string;
  config?: McpRoutingConfig;
  priorityMode?: McpRoutingPriorityMode;
  preferredServerUrls?: string[];
  forceFirstTools?: string[];
  gameEngineRoutingContext?: GameEngineMcpRoutingContext;
}): { tools: MCPTool[]; telemetry: McpRoutingTelemetry } {
  const startedAt = Date.now();
  const config = normalizeMcpRoutingConfig(params.config);
  const disabledKeys = new Set(config.disabledToolKeys);
  const enabledTools = params.tools.filter((tool) => !disabledKeys.has(tool.name));
  const serverUrlFor = (tool: MCPTool): string =>
    getMcpToolServerUrl(tool, params.toolServerMap) || "";
  const baseTelemetry = {
    selectedServerCount: 0,
    selectedToolCount: enabledTools.length,
    totalToolCount: params.tools.length,
    latencyMs: 0,
    estimatedTokenCost: 0,
  };

  const finish = (
    selectedTools: MCPTool[],
    pickSource: McpRoutingTelemetry["pickSource"],
    fallbackReason?: string,
    extra: Partial<McpRoutingTelemetry> = {},
  ) => {
    const serverUrls = new Set(
      selectedTools
        .map(serverUrlFor)
        .filter((url): url is string => typeof url === "string" && url.length > 0),
    );
    const latencyMs = Date.now() - startedAt;
    return {
      tools: selectedTools,
      telemetry: {
        ...baseTelemetry,
        routingRan: pickSource === "heuristic",
        selectedServerCount: serverUrls.size,
        selectedToolCount: selectedTools.length,
        pickSource,
        fallbackReason,
        latencyMs,
        estimatedTokenCost: Math.ceil(JSON.stringify(selectedTools).length / 4),
        selectedToolNames: selectedTools.map((tool) => tool.name),
        schemaChars: JSON.stringify(selectedTools).length,
        ...extra,
      },
    };
  };

  if (!config.enabled) return finish(enabledTools, "disabled");

  if (params.priorityMode === "engine_mcp_first") {
    const gameEngineRoutingContext: GameEngineMcpRoutingContext = {
      ...(params.gameEngineRoutingContext ?? {}),
    };
    const priorityEngine = normalizeGameEngine(gameEngineRoutingContext.engine);
    const preferredServerUrls = new Set(
      (params.preferredServerUrls ?? []).filter((url) => typeof url === "string" && url.trim().length > 0),
    );
    const scopedTools = preferredServerUrls.size > 0
      ? enabledTools.filter((tool) => preferredServerUrls.has(serverUrlFor(tool)))
      : enabledTools;
    const candidateTools = scopedTools.length > 0 ? scopedTools : enabledTools;

    const serverByUrl = buildServerLookup(params.servers);
    const scoredEntries = candidateTools
      .map((tool) => {
        const server = serverByUrl[serverUrlFor(tool)];
        return {
          tool,
          score:
            scoreMcpToolForPrompt(tool, server, params.userPrompt) +
            scoreGameEngineMcpToolPreference(tool, server, params.userPrompt, gameEngineRoutingContext),
        };
      });
    const scoredTools = scoredEntries
      .filter((entry) => entry.score > 0 || preferredServerUrls.has(serverUrlFor(entry.tool)))
      .sort((a, b) => b.score - a.score || compareGameEnginePriorityToolNames(a.tool, b.tool, gameEngineRoutingContext))
      .map((entry) => entry.tool);

    const selectedIntent = inferGameEngineMcpToolsetIntent(params.userPrompt, gameEngineRoutingContext);
    const bundle = buildGameEngineMcpToolsetBundle(selectedIntent, gameEngineRoutingContext);
    const forcedNames = Array.from(new Set([
      ...(params.forceFirstTools ?? []),
      ...(bundle?.requiredTools ?? []),
    ]));
    const forcedOrder = selectToolsByName(candidateTools, forcedNames);
    const preferredOrder = selectToolsByName(candidateTools, bundle?.preferredTools ?? []);
    const selected: MCPTool[] = [];
    const selectedNames = new Set<string>();
    for (const tool of forcedOrder) pushUniqueTool(selected, tool, selectedNames);
    for (const tool of preferredOrder) pushUniqueTool(selected, tool, selectedNames);

    const maxByThreshold = Math.max(forcedOrder.length, Math.min(config.threshold, bundle?.maxTools ?? 12, 16));
    for (const tool of scoredTools) {
      if (selected.length >= maxByThreshold) break;
      pushUniqueTool(selected, tool, selectedNames);
    }

    const prioritized = selected.slice(0, Math.max(forcedOrder.length, maxByThreshold));
    if (prioritized.length > 0) {
      return finish(prioritized, "heuristic", undefined, {
        selectedIntent,
        selectedBundle: bundle?.id ?? `${priorityEngine ?? "engine_mcp"}_scored`,
      });
    }

    if (config.fallbackToFullList) {
      const fallbackTools = scoredTools.slice(0, Math.min(config.threshold, 16));
      return finish(
        fallbackTools.length > 0 ? fallbackTools : enabledTools.slice(0, Math.min(config.threshold, 16)),
        "fallback_full_list",
        `${priorityEngine ?? "engine_mcp"}_priority_no_candidates`,
        {
          selectedIntent,
          selectedBundle: bundle?.id ?? `${priorityEngine ?? "engine_mcp"}_scored`,
        },
      );
    }
    return finish([], "safe_empty", `${priorityEngine ?? "engine_mcp"}_priority_no_candidates`, {
      selectedIntent,
      selectedBundle: bundle?.id ?? `${priorityEngine ?? "engine_mcp"}_scored`,
    });
  }

  if (enabledTools.length <= config.threshold) return finish(enabledTools, "full_list");

  const serverByUrl = buildServerLookup(params.servers);
  const scored = enabledTools
    .map((tool) => {
      const server = serverByUrl[serverUrlFor(tool)];
      return { tool, score: scoreMcpToolForPrompt(tool, server, params.userPrompt) };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const selectedTools = scored.slice(0, config.threshold).map((item) => item.tool);
  if (selectedTools.length > 0) return finish(selectedTools, "heuristic");
  if (config.fallbackToFullList) return finish(enabledTools, "fallback_full_list", "no_relevant_mcp_tools_matched");
  return finish([], "safe_empty", "no_relevant_mcp_tools_matched");
}
