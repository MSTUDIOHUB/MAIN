import { isImageTool } from "../imageTools";
import { MAIN_CONTROL_TOOLS, mainOperationTool, type MainOperationGoal } from "../mainOperations";
/** Intake can only propose scoped reads. The ordinary provider surface and
 * runtime authorization still decide whether each proposal can run. */
export const PREPARED_WORKSPACE_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "grep_search", "glob_search", "list_directory",
]);

export const RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES = new Set([
  ...PREPARED_WORKSPACE_READ_TOOLS,
  "repo_map_search",
  "repo_map_context",
  "code_ast_query",
  "find_symbol_references",
  "get_file_outline",
  "git_status",
  "git_diff",
  "get_project_skeleton",
]);

export const RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES = new Set([
  "web_search",
  "web_fetch",
]);

export const UNITY_MCP_CONSOLE_TOOL = "unity_mcp_console";
export const UNITY_CLI_CONSOLE_TOOL = "unity_cli_console";
export const UNITY_OFFICIAL_MCP_CONSOLE_TOOL = "unity_official_mcp_console";
export const UNITY_GAME_VIEW_TOOL = "capture_unity_game_view";
export const ENABLE_UNITY_OFFICIAL_MCP_TOOL = "enable_unity_official_mcp";
export const CREATE_SKILL_TOOL_NAME = "create_skill";
export const CREATE_ARTIFACT_TOOL_NAME = "create_artifact";
export function isArtifactTool(name: string) {
  return name === CREATE_ARTIFACT_TOOL_NAME || isImageTool(name);
}
export const WORKSPACE_SESSION_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "inspect_main",
  "list_workspace_sessions",
  "read_workspace_session",
  "search_workspace_sessions",
  "monitor_workspace_sessions",
]);
export const WORKSPACE_SESSION_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MAIN_CONTROL_TOOLS.keys(),
  "create_workspace_session",
  "send_workspace_session_message",
  "cancel_workspace_session",
]);
export const MAIN_SELF_CONTROL_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  CREATE_SKILL_TOOL_NAME,
  ...WORKSPACE_SESSION_WRITE_TOOL_NAMES,
]);
/** A caller that delegates a task has no reason to run its own write,
 * command or connector as a substitute. Projection and dispatch share this
 * policy, even for a stale tool menu or a fabricated provider action. */
export function supportsMainOperation(goals: readonly MainOperationGoal[], name: string, launched: boolean) {
  // A newly requested conversation has no id or history until admission.
  // Expose dependent observations only after the first launch receipt.
  if (!launched && WORKSPACE_SESSION_READ_TOOL_NAMES.has(name) &&
      goals.every(goal => goal.operation === "new_session" || goal.operation === "create_workspace_session")) return false;
  return goals.some(goal => mainOperationTool(goal.operation) === name) ||
    WORKSPACE_SESSION_READ_TOOL_NAMES.has(name) || RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
    name === "ask_user_questions" || name === "update_tasks" ||
    (goals.some(goal => goal.operation === CREATE_SKILL_TOOL_NAME) && RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name));
}

export function isMainSelfControlToolName(toolName: string): boolean {
  return WORKSPACE_SESSION_READ_TOOL_NAMES.has(toolName) || MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(toolName);
}
export const UNITY_CONSOLE_TOOL_NAMES: ReadonlySet<string> = new Set([UNITY_OFFICIAL_MCP_CONSOLE_TOOL, UNITY_MCP_CONSOLE_TOOL, UNITY_CLI_CONSOLE_TOOL]);
/** Live Editor observations have no file-version authority or source replay. */
export const RUNTIME_V2_EDITOR_READ_TOOL_NAMES: ReadonlySet<string> = new Set(["unity_mcp_scene", UNITY_GAME_VIEW_TOOL, ...UNITY_CONSOLE_TOOL_NAMES]);

/** Reads immutable Turn guidance, not workspace source. Keeping this separate
 * prevents a Skill body from satisfying source-version or mutation leases. */
export const RUNTIME_V2_SKILL_READ_TOOL_NAMES = new Set([
  "load_skill",
  "tool_search",
]);

export const RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES = new Set([
  "read_file",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
]);

export const RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES = new Set(["knowledge_search", "knowledge_get_excerpt"]);

export const RUNTIME_V2_SOURCE_READ_TOOL_NAMES = new Set([
  ...RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES,
  ...RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES,
]);

/** A conversation-only deliverable can use admitted sources but never grants
 * a project write, external operation, script or shell. */
export function supportsChatArtifact(name: string, hasSource: boolean) {
  return isArtifactTool(name) || name === "ask_user_questions" || name === "update_tasks" ||
    RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) || (hasSource && (name === "inspect_images" || RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(name))) ||
    RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES.has(name) || RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name);
}

export function isRuntimeV2WorkspaceReadToolName(toolName: string): boolean {
  return RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(toolName) ||
    RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(toolName);
}

export function isRuntimeV2ReadOnlyToolName(toolName: string): boolean {
  return toolName === "inspect_images" || toolName === "read_command_output" || toolName === "wait_command_job" || RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(toolName) ||
    RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(toolName) ||
    RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(toolName) ||
    RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(toolName) ||
    RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES.has(toolName) ||
    WORKSPACE_SESSION_READ_TOOL_NAMES.has(toolName);
}

export function isRuntimeV2ReadOnlyToolCall(call: { readonly name: string; readonly boundEditorObservation?: true }): boolean {
  return call.boundEditorObservation === true || isRuntimeV2ReadOnlyToolName(call.name);
}
