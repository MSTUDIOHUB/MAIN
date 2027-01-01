import { MAIN_CONTROL_TOOLS } from "./mainOperations";
import { summarizeApplyPatchTarget } from "./applyPatchTool";
import { formatPtyInputTarget } from "./ptyCommandRuntime";
import { resolveWorkspaceMutationTargets } from "./workspaceMutationTools";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, isArtifactTool } from "./runtime/workspaceReadPolicy";
import { MAX_REVIEW_IMAGES, MAX_IMAGE_PATH_LENGTH } from "./runtime/imageAcceptance";

/** Derive a short display target from tool arguments. */
export function getToolTarget(name: string, args: Record<string, unknown>): string {
  if (isArtifactTool(name)) return typeof args.name === "string" ? args.name.slice(0, 120) : "";
  const operation = MAIN_CONTROL_TOOLS.get(name);
  if (operation) return [operation, args.session_id, args.title, args.model_id, args.preference, args.skill_id, args.server, args.panel, args.path].filter(Boolean).join(" · ");
  const mutationTargets = resolveWorkspaceMutationTargets(name, args);
  if (mutationTargets.length > 0) return mutationTargets.join(", ");
  switch (name) {
    // The objective is durable ChatArea content, not a compact tool target.
    // Falling back to the full assignment here made Capsule cut a sentence in
    // half and left users without any complete account of the delegation.
    case "spawn_subagent": return (args.name as string) || "subagent";
    case "wait_subagents": return (args.subagent_ids as string) ||
      (args.collaboration_task_ids as string) || "all subagents";
    case "cancel_subagent": return (args.subagent_id as string) ||
      (args.collaboration_task_id as string) || "subagent";
    case "load_skill": return args.operation === "list"
      ? `Skills: ${(args.query as string) || (args.cursor as string) || "catalog"}`
      : args.resource
        ? `${(args.skill_id as string) || "Skill"} / ${args.resource}`
        : (args.skill_id as string) || "Skill";
    case "list_directory": return (args.path as string) || ".";
    case "read_file": return (args.path as string) || "";
    case "inspect_images": return Array.isArray(args.paths)
      ? args.paths.slice(0, MAX_REVIEW_IMAGES).filter(p => typeof p === "string").join(", ").slice(0, MAX_IMAGE_PATH_LENGTH) : "";
    case "read_document": return (args.path as string) || "";
    case "analyze_tabular_document": return (args.path as string) || "";
    case "query_tabular_document": return (args.path as string) || "";
    case "index_workspace_documents": return (args.path as string) || ".";
    case "knowledge_search": return (args.query as string) || "knowledge";
    case "knowledge_get_excerpt": return (args.chunk_id as string) || (args.chunkId as string) || "knowledge excerpt";
    case "glob_search": return (args.pattern as string) || "";
    case "grep_search": return (args.path as string) || (args.query as string) || "";
    case "web_search": return (args.query as string) || "web search";
    case "web_fetch": return (args.url as string) || "";
    case "repo_map_search": return (args.query as string) || "";
    case "repo_map_context": return (args.task as string) || "repo map context";
    case "repo_map_files": return (args.filter as string) || "repo map files";
    case "repo_map_impact": return (args.target as string) || "";
    case "repo_map_status": return "repo map";
    case "get_file_outline": return (args.path as string) || "";
    case "code_ast_query": return (args.path as string) || "";
    case "find_symbol_references": return (args.path as string) || (args.symbol as string) || "";
    case "git_status": return "git status";
    case "git_diff": return (args.path as string) || (args.filter as string) || "workspace diff";
    case "execute_command": return (args.command as string) || "";
    case "send_pty_input": return formatPtyInputTarget(
      typeof args.input === "string" ? args.input : "",
      typeof args.control === "string" ? args.control : undefined,
    );
    case "run_isolated_test":
    case "run_command": return (args.command as string) || "";
    case "browser_evaluate": return (args.url as string) || "";
    case "computer_use": return (args.app_name as string) || (args.appName as string) || (args.app as string) || "desktop app";
    case ENABLE_UNITY_OFFICIAL_MCP_TOOL: return "Unity Official MCP";
    case "list_workspace_sessions": return "workspace sessions";
    case "inspect_main": return "MAIN";
    case "read_workspace_session": return args.session_id != null ? `session #${args.session_id}` : "workspace session";
    case "search_workspace_sessions": return String(args.query || "workspace sessions");
    case "monitor_workspace_sessions": return String(args.session_ids || "workspace sessions");
    case "create_skill": return args.github_repository ? `GitHub · ${String(args.github_repository)} (${String(args.github_branch || "global")})` : `${String(args.name || "skill").trim() || "skill"} (${String(args.scope || "workspace").trim() || "workspace"})`;
    case "create_workspace_session": return String(args.title || "workspace session");
    case "send_workspace_session_message": return args.session_id != null ? `session #${args.session_id}` : "workspace session";
    case "cancel_workspace_session": return args.session_id != null ? `session #${args.session_id}` : "workspace session";
    case "read_pty_buffer": return "terminal";
    case "read_pty_tail": return "terminal tail";
    case "read_pty_since": return `terminal @ ${args.offset ?? 0}`;
    case "get_pty_status": return "terminal status";
    case "clear_pty_buffer": return "terminal buffer";
    case "replace_in_file": return (args.path as string) || "";
    case "write_file": return (args.path as string) || "";
    case "apply_patch": return summarizeApplyPatchTarget((args.patch as string) || "") || "workspace patch";
    // Extension tools commonly identify their effect with path/URI/URL/target
    // rather than the legacy generic input field. Preserve that structured
    // target in receipts so an MCP effect is not reduced to only its tool name.
    default: return (args.path as string) ||
      (args.uri as string) ||
      (args.url as string) ||
      (args.target as string) ||
      (args.input as string) ||
      name;
  }
}
