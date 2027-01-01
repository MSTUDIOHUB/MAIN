import { MAIN_CONTROL_CATALOG, MAIN_CONTROL_TOOLS } from "./mainOperations";
import {
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
  RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  WORKSPACE_SESSION_READ_TOOL_NAMES,
  WORKSPACE_SESSION_WRITE_TOOL_NAMES,
} from "./runtime/workspaceReadPolicy";

const GLOBAL_FILE_READ_TOOLS = new Set(["list_directory", "grep_search", "get_file_outline"]);
const GLOBAL_FILE_EXECUTE_TOOLS = new Set(["run_command", "write_file", "replace_in_file", "delete_workspace_path"]);

/** These built-ins can use a locally authorized file root without a project.
 * Attachment tools keep their own read and approval guards. */
export function isGlobalFileTool(name: string, allowExecute: boolean): boolean {
  return GLOBAL_FILE_READ_TOOLS.has(name) || (allowExecute && GLOBAL_FILE_EXECUTE_TOOLS.has(name));
}

const WORKSPACE_REQUIRED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...GLOBAL_FILE_READ_TOOLS,
  ...GLOBAL_FILE_EXECUTE_TOOLS,
  ...RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  ...WORKSPACE_SESSION_READ_TOOL_NAMES,
  ...WORKSPACE_SESSION_WRITE_TOOL_NAMES,
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
  "glob_search",
  "repo_map_status",
  "repo_map_search",
  "repo_map_context",
  "repo_map_files",
  "repo_map_impact",
  "code_ast_query",
  "find_symbol_references",
  "get_project_skeleton",
  "index_workspace_documents",
  "save_image",
  "apply_patch",
  "unity_create_scene",
  "git_status",
  "git_diff",
  "inspect_images",
  "run_isolated_test",
  "read_command_output",
  "wait_command_job",
  "browser_evaluate",
  "computer_use",
  "execute_command",
  "send_pty_input",
  "read_pty_buffer",
  "read_pty_tail",
  "read_pty_since",
  "get_pty_status",
]);

export function builtInToolRequiresWorkspace(name: string): boolean {
  const operation = MAIN_CONTROL_TOOLS.get(name);
  if (operation) return MAIN_CONTROL_CATALOG[operation].workspaceRequired;
  return name !== "inspect_main" && WORKSPACE_REQUIRED_TOOL_NAMES.has(name);
}
