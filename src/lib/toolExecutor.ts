import { knowledgeLookupPolicy } from "./knowledgeReferences";
import type { ShellPermissionWatch } from "./systemPermission";
import { normalizeNetworkRead, resolveEffectiveWebSearchMaxResults } from "./networkRead";
// lib/toolExecutor.ts
// Routes agent tool calls to the correct execution backend.
// ALL file operations go through Tauri IPC (invoke) to the Rust backend,
// which enforces the path scope of each admitted call.
// This avoids tauri-plugin-fs permission dialogs entirely.
// ────────────────────────────────────────────────────────────────────

import {
  analyzeTabularDocument,
  deleteWorkspacePath,
  deleteChatTempPath,
  getChatTempRoot,
  globSearch,
  grepSearch,
  indexWorkspaceDocuments,
  knowledgeGetExcerpt,
  knowledgeSearch,
  queryTabularDocument,
  readChatTempFile,
  spawnPty,
  writePty,
  readPtyBuffer,
  readPtyTail,
  readPtySince,
  browserEvaluate,
  computerUse,
  codeAstQuery,
  getPtyStatus,
  findSymbolReferences,
  runCommand,
  runUnityEditorOperation,
  getFileOutline,
  getFileMetadata,
  ingestAttachmentFile,
  readFile,
  readFileWindow,
  readSourceNavigation,
  readDocument,
  webFetch,
  webSearch,
  writeChatTempFile,
  writeChatTempFileCreateNew,
  writeFile,
  writeFileCreateNew,
  type ShellPermissionApproval,
} from "./ipc";
import { isChatAttachmentPath } from "./attachments";
import { invoke } from "@tauri-apps/api/core";
import { isMcpTool, executeMcpTool, getMcpServerUrl, getMcpToolOrigin } from "./mcpClient";
import { executeUnityMcpObservation, normalizeMcpWorkspace, workspaceUnityCliConsoleBinding, workspaceUnityOfficialConsoleBinding } from "./workspaceMcp";
import { executeUnityOfficialMcp, executeUnityOfficialMcpConsole } from "./unityOfficialMcp";
import { UNITY_CLI_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "./runtime/workspaceReadPolicy";
import { isBuiltInToolName, type ToolCatalog } from "./toolCatalog";
import { normalizeLocalFileReadPath } from "./toolCapabilities";
import { getShellToolCwd } from "./toolExecutionContract";
import { UNITY_CREATE_SCENE_TOOL } from "./workspaceMutationTools";
import { formatDirectoryNodesForTool } from "./workspacePaths";
import { builtInToolRequiresWorkspace } from "./workspaceToolScope";
import { formatReadFileWindowForModel, formatReadFileWindowPayloadForModel } from "./readFileWindow";
import { sourceReadIntent, type SourceReadIntent, type SourceNavigationResult } from "./sourceNavigation";
import { applyWorkspacePatch, summarizeApplyPatchTarget } from "./applyPatchTool";
import { inferMutationRecoveryRange, WorkspaceMutationSourceMismatch } from "./workspaceMutationPreflight";
import { sha256Hex } from "./sha256";
import { repoMapContext, repoMapFiles, repoMapImpact, repoMapSearch, repoMapStatus } from "./repoMapTools";
import { sanitizePtyOutput } from "./ptyOutputSanitizer";
import {
  buildPtyShellLaunchError,
  buildUnconfirmedPtyCommandError,
  buildPtyControlId,
  describePtyControlEffect,
  hasActivePtyForeground,
  normalizePtyInput,
  resolvePtyCommandAdmission,
} from "./ptyCommandRuntime";
import { runGitDiffTool, runGitStatusTool } from "./gitTools";
import {
  LOAD_SKILL_TOOL_NAME,
  listAdmittedExternalSkillRoots,
  type SkillCatalogSnapshot,
} from "./agentSkills";
import { executeAgentSkillTool } from "./agentSkillExecutor";
import {
  TOOL_SEARCH_TOOL_NAME,
  executeToolSearch,
  unlockToolsForSession,
} from "./toolSearch";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sanitizes raw PTY output by stripping ANSI escape sequences and
 * resolving carriage returns (\r) to avoid progress bar string inflation.
 */
function sanitizePtyResult<T extends { text?: string; tail?: string }>(result: T): T {
  if (!result) return result;
  return {
    ...result,
    ...(typeof result.text === "string" ? { text: sanitizePtyOutput(result.text) } : {}),
    ...(typeof result.tail === "string" ? { tail: sanitizePtyOutput(result.tail) } : {}),
  };
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

const LOCAL_FILE_READ_TOOLS = new Set([
  "read_file",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
]);

const GLOBAL_CHAT_CONTEXT_READ_TOOLS = new Set([
  "read_file",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
]);

function isMissingPtySessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return /PTY.*(?:尚未启动|not started|not active)/i.test(message);
}

async function ensurePtySession(
  sessionKey: string | undefined,
  workspace: string,
) {
  let status = await getPtyStatus(sessionKey).catch(() => null);
  if (!status?.active || !status.running) {
    await spawnPty(140, 40, sessionKey, workspace);
    status = await getPtyStatus(sessionKey);
  }
  return status;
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

function shouldReturnRawReadFile(args: Record<string, unknown>): boolean {
  return args.__raw === true || args.__raw === "true";
}

function parseWindowLineArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = parseOptionalNumber(args[key]);
  if (value === undefined) return undefined;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : undefined;
}

function parseWindowCharArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = parseOptionalNumber(args[key]);
  if (value === undefined) return undefined;
  const rounded = Math.floor(value);
  return rounded >= 0 ? rounded : undefined;
}

function shouldUseChatTempStorage(workspace: string, sessionKey?: string): boolean {
  return !workspace.trim() && !!sessionKey;
}

async function writeExistingWorkspaceFile(path: string, content: string, workspace: string, version: string, fullAccess?: boolean) {
  try {
    await writeFile(path, content, workspace, version, fullAccess);
  } catch (error) {
    if (String(error).includes("WORKSPACE_WRITE_SOURCE_CHANGED:")) {
      throw new WorkspaceMutationSourceMismatch(path, null, "File changed before the edit was committed.");
    }
    throw error;
  }
}

function isGlobalChatContextReadToolCall(
  name: string,
  args: Record<string, unknown>,
  sessionKey?: string,
): boolean {
  if (!GLOBAL_CHAT_CONTEXT_READ_TOOLS.has(name) || !sessionKey) return false;
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  return !!rawPath && isChatAttachmentPath(rawPath);
}

function assertWorkspaceAvailableForTool(
  name: string,
  args: Record<string, unknown>,
  workspace: string,
  sessionKey?: string,
): void {
  if (workspace.trim()) return;
  if (isGlobalChatContextReadToolCall(name, args, sessionKey)) return;
  if (!builtInToolRequiresWorkspace(name) && !GLOBAL_CHAT_CONTEXT_READ_TOOLS.has(name)) return;
  throw new Error(
    `WORKSPACE_REQUIRED_FOR_TOOL: ${name} requires an active workspace. Global Chat can only read explicitly attached chat files; open a project conversation or attach/@ a specific file first.`,
  );
}

function isMissingReadCommand(error: unknown, command: "read_file_window" | "read_source_navigation"): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return message.toLowerCase().includes(command) && /(unknown|not found|unhandled|not implemented)/i.test(message);
}

async function resolveWorkspaceForReadPath(
  rawPath: string,
  workspace: string,
  sessionKey?: string,
): Promise<string> {
  if (sessionKey && isChatAttachmentPath(rawPath)) {
    return await getChatTempRoot(sessionKey);
  }
  return workspace;
}

function buildChatTempSuccessMessage(
  action: "written" | "updated",
  requestedPath: string,
  temporaryPath: string,
): string {
  const verb = action === "written" ? "written" : "updated";
  return [
    `File ${requestedPath} was ${verb} in the temporary chat .tmp workspace.`,
    `Temporary path: ${temporaryPath}`,
    "Next: save/export it to a local folder, then continue from that folder.",
  ].join("\n");
}

export interface ToolExecutionOptions {
  /** Runtime-only authority. Recheck the live owner before issuing native I/O. */
  fullAccess?: () => boolean;
  /** Preflight bytes for this invocation only. Native writes verify them under the write lock. */
  preparedSources?: ReadonlyMap<string, string>;
  /** Internal Runtime preparation fact; model arguments never supply this. */
  writeFileTarget?: import("./workspaceMutationPreflight").WorkspaceWriteFileTargetFact;
  /** Exact current source version attached to the Runtime's delete review. */
  workspaceDeleteTarget?: { path: string; expectedVersion: string };
  unitySceneAuthority?: { signal: AbortSignal; lifecycleDeadlineAt?: number };
  unityConsoleRepairScope?: true;
  unityConsoleSignal?: AbortSignal;
  isUnityOfficialMcpEnabled?: () => boolean;
  assertMcpDispatchAllowed?: (target: {
    readonly serverUrl: string;
    readonly toolName: string;
    readonly entry?: import("./toolCatalog").ToolCatalogEntry;
  }) => void;
  networkRead?: import("./networkRead").NetworkReadPolicy;
  webSearchSignal?: AbortSignal;
  webSearchTimeoutMs?: number;
  allowExternalLocalRead?: boolean;
  /** Classification of the provider call before Runtime supplied a read budget. */
  sourceReadIntent?: SourceReadIntent;
  shellPermissionApproval?: ShellPermissionApproval;
  /** Issued by the runtime only. Never accept this deadline from tool arguments. */
  commandDeadlineUnixMs?: number;
  commandPermissionWatch?: ShellPermissionWatch;
  localModels?: import("./localImageModels").LocalModelBinding;
  toolCatalog?: ToolCatalog;
  availableToolNames?: ReadonlySet<string>;
  advertisedToolNames?: ReadonlySet<string>;
  readOnlyMode?: boolean;
  workspaceMcpSnapshot?: import("./workspaceMcp").WorkspaceMcpSnapshot | null;
  skillCatalog?: SkillCatalogSnapshot | null;
  /** Captured message scope; model-supplied kb/source ids cannot widen it. */
  knowledgeReferences?: readonly import("./knowledgeReferences").KnowledgeReference[];
  knowledgeLookup?: { allowOfficialDocuments: boolean; signal?: AbortSignal };
  /** Do not add this tool to the parent session's unlocked schema list (e.g. child/internal reads). */
  readonly skipSessionToolUnlock?: boolean;
}

async function prepareExternalLocalReadArgs(
  name: string,
  args: Record<string, unknown>,
  workspace: string,
  sessionKey?: string,
  options: ToolExecutionOptions = {},
): Promise<{
  args: Record<string, unknown>;
  workspace: string;
  externalLocalReadIngested?: boolean;
}> {
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!LOCAL_FILE_READ_TOOLS.has(name) || !rawPath || !isAbsoluteLocalPath(rawPath)) {
    return { args, workspace };
  }
  if (workspace && pathStartsWithRoot(rawPath, workspace)) {
    return { args, workspace };
  }
  if (!sessionKey) {
    throw new Error("Reading a local file outside the workspace requires an active session.");
  }
  if (workspace && options.fullAccess?.()) return { args, workspace };
  if (!options.allowExternalLocalRead) {
    throw new Error("Reading a local file outside the workspace requires user approval.");
  }

  const ingested = await ingestAttachmentFile(sessionKey, rawPath);
  return {
    args: {
      ...args,
      path: ingested.path,
    },
    workspace: ingested.workspace,
    externalLocalReadIngested: true,
  };
}

/**
 * Execute a tool by name and return the result.
 *
 * - Read-only tools (list_directory, read_file, read_document, glob_search, grep_search):
 *   auto-execute without user review.
 *
 * - replace_in_file / write_file: routed through workspace-safe IPC.
 *
 * - execute_command / read_pty_buffer: routed through PTY IPC.
 */
export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  workspace: string,
  sessionKey?: string,
  options: ToolExecutionOptions = {},
): Promise<unknown> {
  let executionName = name;
  if (options.toolCatalog) {
    const resolution = options.toolCatalog.lookup(name);
    if (resolution.status === "ambiguous") {
      throw new Error(
        `AMBIGUOUS_TOOL: "${name}" matches ${resolution.candidates.map((entry) => entry.canonicalName).join(", ")}.`,
      );
    }
    if (resolution.status === "unknown") {
      throw new Error(`UNKNOWN_TOOL: "${name}" is not registered for this Turn.`);
    }
    executionName = resolution.entry.executionName;
    if (resolution.entry.source === "mcp") {
      if (!resolution.entry.serverUrl) {
        throw new Error(`MCP server URL not found for tool "${resolution.entry.canonicalName}".`);
      }
      const binding = options.workspaceMcpSnapshot?.unityBindings?.[resolution.entry.serverUrl];
      const origin = resolution.entry.mcpTool && getMcpToolOrigin(resolution.entry.mcpTool);
      if (origin?.connector === "unity_official") {
        const official = options.workspaceMcpSnapshot?.unityOfficialMcp;
        if (!official || official.workspace !== normalizeMcpWorkspace(workspace)) throw new Error("UNITY_OFFICIAL_MCP_SCOPE_MISMATCH");
        if (options.isUnityOfficialMcpEnabled?.() === false) throw new Error("UNITY_OFFICIAL_MCP_DISABLED");
        options.assertMcpDispatchAllowed?.({
          serverUrl: resolution.entry.serverUrl,
          toolName: resolution.entry.executionName,
          entry: resolution.entry,
        });
        return executeUnityOfficialMcp(official, origin.remoteName, args,
          options.unityConsoleSignal ?? new AbortController().signal);
      }
      if (origin?.connector === "unity" && (!binding || options.workspaceMcpSnapshot?.workspace !== normalizeMcpWorkspace(workspace))) {
        throw new Error("MCP_UNITY_OBSERVATION_SCOPE_MISMATCH");
      }
      return await executeMcpTool(
        resolution.entry.serverUrl,
        resolution.entry.executionName,
        args,
        binding,
        options.assertMcpDispatchAllowed
          ? () => options.assertMcpDispatchAllowed!({
              serverUrl: resolution.entry.serverUrl!,
              toolName: resolution.entry.executionName,
              entry: resolution.entry,
            })
          : undefined,
      );
    }
    if (resolution.entry.source === "skill") {
      if (!resolution.entry.skillId) {
        throw new Error(
          `SKILL_IDENTITY_REQUIRED: "${resolution.entry.canonicalName}" has no stable Skill identity.`,
        );
      }
      try {
        return await invoke<string>("execute_skill", {
          name: resolution.entry.executionName,
          skillId: resolution.entry.skillId,
          packagePath: resolution.entry.packagePath ?? null,
          entryPoint: resolution.entry.entryPoint ?? null,
          args,
        });
      } catch (err) {
        const msg = (err as Error).message || String(err);
        if (msg.includes("not found") || msg.includes("Unknown")) {
          throw new Error(
            `Skill tool "${resolution.entry.executionName}" is not registered in the backend. ` +
            `MAIN currently exposes Tool Skills as function schemas only; real execution needs a built-in tool, MCP tool, or a Rust "execute_skill" handler.`
          );
        }
        throw new Error(`Skill tool "${resolution.entry.executionName}" execution failed: ${msg}`);
      }
    }
  }

  if (executionName === "unity_mcp_scene" || executionName === "unity_mcp_console") {
    return executeUnityMcpObservation({
      snapshot: options.workspaceMcpSnapshot,
      workspace,
      name: executionName,
      args,
      repairScope: options.unityConsoleRepairScope,
      assertDispatchAllowed: options.assertMcpDispatchAllowed
        ? ({ serverUrl, toolName: remoteToolName }) => {
            const resolved = options.toolCatalog?.lookup(name);
            options.assertMcpDispatchAllowed!({
              serverUrl,
              toolName: remoteToolName,
              entry: resolved?.status === "resolved" ? resolved.entry : undefined,
            });
          }
        : undefined,
    });
  }
  if (executionName === UNITY_OFFICIAL_MCP_CONSOLE_TOOL) {
    const binding = workspaceUnityOfficialConsoleBinding(options.workspaceMcpSnapshot);
    if (!binding || binding.workspace !== normalizeMcpWorkspace(workspace) || Object.keys(args).length) {
      throw new Error("UNITY_OFFICIAL_MCP_SCOPE_MISMATCH");
    }
    if (options.isUnityOfficialMcpEnabled?.() === false) throw new Error("UNITY_OFFICIAL_MCP_DISABLED");
    options.assertMcpDispatchAllowed?.({ serverUrl: "stdio:unity-official-mcp", toolName: "console" });
    return executeUnityOfficialMcpConsole(binding, options.unityConsoleSignal ?? new AbortController().signal);
  }
  if (executionName === UNITY_CLI_CONSOLE_TOOL) {
    const binding = workspaceUnityCliConsoleBinding(options.workspaceMcpSnapshot, workspace, args);
    if (!binding) throw new Error("UNITY_CONSOLE_SCOPE_MISMATCH");
    return JSON.stringify(await runUnityEditorOperation(UNITY_CLI_CONSOLE_TOOL, {
      workspace, editorVersion: binding.editorVersion, expectedPid: binding.editorPid,
    }, options.unityConsoleSignal ?? new AbortController().signal, Date.now() + 12_000));
  }

  // Runtime-owned Skill loading must win over the legacy process-wide MCP
  // name map. The Turn catalog already resolved this exact call as built-in.
  if (executionName === LOAD_SKILL_TOOL_NAME) {
    return executeAgentSkillTool(options.skillCatalog, args);
  }
  if (executionName === TOOL_SEARCH_TOOL_NAME) {
    return executeToolSearch(args, {
      sessionKey,
      toolCatalog: options.toolCatalog,
      availableToolNames: options.availableToolNames,
      advertisedToolNames: options.advertisedToolNames,
      readOnlyMode: options.readOnlyMode,
      unityCliCatalog: workspace && options.workspaceMcpSnapshot?.workspace === normalizeMcpWorkspace(workspace)
        ? options.workspaceMcpSnapshot.unityCliCatalog : undefined,
    });
  }
  if (executionName === UNITY_CREATE_SCENE_TOOL) {
    const authority = options.unitySceneAuthority;
    if (!authority || !workspace) throw new Error("UNITY_SCENE_REQUIRES_APPROVED_PLAN");
    return runUnityEditorOperation(UNITY_CREATE_SCENE_TOOL, {
      workspace, path: args.path, rootName: args.root_name, scriptPath: args.script_path,
    }, authority.signal, Math.min(Date.now() + 175_000, authority.lifecycleDeadlineAt ?? Infinity));
  }
  if (!options.skipSessionToolUnlock) {
    unlockToolsForSession(sessionKey, [executionName]);
  }

  // ── MCP tool routing ────────────────────────────────────────
  // If the tool was discovered from an MCP server, forward the call
  // via HTTP JSON-RPC to that server instead of using Tauri IPC.
  // Built-ins own their bare names even while legacy callers still rely on
  // the process-wide MCP map. Turn execution uses the ToolCatalog above.
  if (!isBuiltInToolName(name) && isMcpTool(name)) {
    const serverUrl = getMcpServerUrl(name);
    if (!serverUrl) {
      throw new Error(`MCP server URL not found for tool "${name}". The server may have been disconnected.`);
    }
    return await executeMcpTool(
      serverUrl,
      name,
      args,
      undefined,
      options.assertMcpDispatchAllowed
        ? () => options.assertMcpDispatchAllowed!({ serverUrl, toolName: name })
        : undefined,
    );
  }

  name = executionName;

  const prepared = await prepareExternalLocalReadArgs(name, args, workspace, sessionKey, options);
  args = prepared.args;
  workspace = prepared.workspace;
  const effectiveSessionKey = prepared.externalLocalReadIngested ? undefined : sessionKey;
  assertWorkspaceAvailableForTool(name, args, workspace, effectiveSessionKey);
  const fullAccess = () => !!workspace && !!effectiveSessionKey && options.fullAccess?.() === true;

  switch (name) {
    // ── Tauri IPC (std::fs on Rust side) ──────────────────────

    case "list_directory": {
      const rawPath = (args.path as string) || ".";
      const dirPath = rawPath === "." ? workspace : rawPath;
      const extraReadRoots = typeof listAdmittedExternalSkillRoots === "function"
        ? listAdmittedExternalSkillRoots(options.skillCatalog)
        : [];
      const nodes = await invoke<Array<{ name: string; path: string; is_dir: boolean }>>("list_directory", {
        path: dirPath,
        workspace,
        ...(fullAccess() ? { fullAccess: true } : {}),
        ...(extraReadRoots.length > 0 ? { extraReadRoots: [...extraReadRoots] } : {}),
      });
      return formatDirectoryNodesForTool(nodes, workspace);
    }

    case "read_file": {
      const rawPath = (args.path as string) || "";
      const readWorkspace = await resolveWorkspaceForReadPath(rawPath, workspace, effectiveSessionKey);
      const startLine = parseWindowLineArg(args, "start_line");
      const endLine = parseWindowLineArg(args, "end_line");
      const maxLines = parseWindowLineArg(args, "max_lines");
      const maxChars = parseWindowLineArg(args, "max_chars");
      const startChar = parseWindowCharArg(args, "start_char");
      const intent = options.sourceReadIntent ?? sourceReadIntent(args);
      const expectedVersion = parseOptionalString(args.expected_version)?.trim();
      let content: string;
      if (shouldReturnRawReadFile(args)) {
        if (readWorkspace !== workspace) {
          content = await readFile(rawPath, readWorkspace);
        } else if (shouldUseChatTempStorage(workspace, sessionKey)) {
          content = await readChatTempFile(sessionKey!, rawPath);
        } else {
          content = await readFile(rawPath, workspace, fullAccess());
        }
        return content;
      }

      const workspaceSource = !!workspace && readWorkspace === workspace && !prepared.externalLocalReadIngested && !isChatAttachmentPath(rawPath);
      if (!workspaceSource && (intent === "symbol" || expectedVersion)) {
        throw new Error("Symbol reads and version checks require a file in the active workspace.");
      }
      if (readWorkspace !== workspace || !shouldUseChatTempStorage(workspace, sessionKey)) {
        if (workspaceSource && (intent !== "source" || expectedVersion)) {
          try {
            const result = await readSourceNavigation({
              ...(fullAccess() ? { fullAccess: true } : {}),
              path: rawPath, workspace, startLine, endLine, maxLines, maxChars, startChar, expectedVersion,
              autoOutline: intent === "auto" && !expectedVersion,
              ...(intent === "symbol" ? { symbol: parseOptionalString(args.symbol)?.trim() } : {}),
            });
            if (result.kind === "source") return formatReadFileWindowPayloadForModel(rawPath, result.window,
              intent === "symbol" ? { symbol: args.symbol } : {});
            const { kind: _kind, ...navigation } = result;
            return { type: "workspace.source_navigation", ...navigation } satisfies SourceNavigationResult;
          } catch (error) {
            if (intent !== "auto" || expectedVersion || !isMissingReadCommand(error, "read_source_navigation")) throw error;
          }
        }
        try {
          const payload = await readFileWindow(
            rawPath,
            readWorkspace,
            startLine,
            endLine,
            maxLines,
            maxChars,
            startChar,
            readWorkspace === workspace && fullAccess(),
          );
          return formatReadFileWindowPayloadForModel(rawPath, payload, args);
        } catch (error) {
          if (!isMissingReadCommand(error, "read_file_window")) throw error;
          content = await readFile(rawPath, readWorkspace, readWorkspace === workspace && fullAccess());
          return formatReadFileWindowForModel(rawPath, content, args);
        }
      }

      if (readWorkspace !== workspace) {
        content = await readFile(rawPath, readWorkspace);
      } else if (shouldUseChatTempStorage(workspace, sessionKey)) {
        content = await readChatTempFile(sessionKey!, rawPath);
      } else {
        content = await readFile(rawPath, workspace, fullAccess());
      }
      return formatReadFileWindowForModel(rawPath, content, args);
    }

    case "read_document": {
      const rawPath = (args.path as string) || "";
      if (!rawPath) throw new Error("Missing required parameter 'path'.");
      const readWorkspace = await resolveWorkspaceForReadPath(rawPath, workspace, effectiveSessionKey);
      return await readDocument(
        rawPath,
        parseOptionalNumber(args.max_chars),
        parseOptionalNumber(args.max_blocks),
        parseOptionalNumber(args.row_offset),
        parseOptionalNumber(args.max_rows),
        parseOptionalString(args.sheet),
        readWorkspace,
        readWorkspace === workspace && fullAccess(),
      );
    }

    case "analyze_tabular_document": {
      const rawPath = (args.path as string) || "";
      if (!rawPath) throw new Error("Missing required parameter 'path'.");
      const readWorkspace = await resolveWorkspaceForReadPath(rawPath, workspace, effectiveSessionKey);
      return await analyzeTabularDocument(
        rawPath,
        parseOptionalString(args.sheet),
        parseOptionalNumber(args.max_columns),
        parseOptionalNumber(args.sample_rows),
        parseOptionalString(args.focus_columns),
        readWorkspace,
        readWorkspace === workspace && fullAccess(),
      );
    }

    case "query_tabular_document": {
      const rawPath = (args.path as string) || "";
      if (!rawPath) throw new Error("Missing required parameter 'path'.");
      const readWorkspace = await resolveWorkspaceForReadPath(rawPath, workspace, effectiveSessionKey);
      return await queryTabularDocument(
        rawPath,
        parseOptionalString(args.sheet),
        parseOptionalString(args.select_columns),
        parseOptionalString(args.filters),
        parseOptionalString(args.filter_logic),
        parseOptionalString(args.group_by),
        parseOptionalString(args.aggregations),
        parseOptionalString(args.sort_by),
        parseOptionalNumber(args.row_offset),
        parseOptionalNumber(args.limit),
        readWorkspace,
        readWorkspace === workspace && fullAccess(),
      );
    }

    // ── Custom Tauri IPC commands ─────────────────────────────

    case "glob_search":
      return await globSearch(args.pattern as string, workspace, true);

    case "grep_search": {
      const query = args.query as string;
      const path = (args.path as string) || ".";
      return await grepSearch(query, path, workspace, fullAccess());
    }

    case "web_search": {
      const policy = normalizeNetworkRead(options.networkRead);
      if (!policy.enabled) throw new Error("NETWORK_READ_NOT_AUTHORIZED");
      const query = parseOptionalString(args.query);
      if (!query) throw new Error("Missing required parameter 'query'.");
      const requestedMax = args.max_results ?? args.maxResults;
      const effectiveMax = resolveEffectiveWebSearchMaxResults(policy, requestedMax);
      return await webSearch(
        query,
        policy.provider,
        effectiveMax,
        false,
        policy,
        options.webSearchSignal,
        options.webSearchTimeoutMs,
      );
    }

    case "web_fetch": {
      const policy = normalizeNetworkRead(options.networkRead);
      if (!policy.enabled) throw new Error("NETWORK_READ_NOT_AUTHORIZED");
      const url = parseOptionalString(args.url);
      if (!url) throw new Error("Missing required parameter 'url'.");
      return await webFetch(url, parseOptionalNumber(args.max_chars ?? args.maxChars));
    }

    case "repo_map_status":
      return await repoMapStatus(workspace);

    case "repo_map_search":
      return await repoMapSearch(args, workspace);

    case "repo_map_context":
      return await repoMapContext(args, workspace);

    case "repo_map_files":
      return await repoMapFiles(args, workspace);

    case "repo_map_impact":
      return await repoMapImpact(args, workspace);

    case "code_ast_query": {
      const path = parseOptionalString(args.path);
      if (!path) throw new Error("Missing required parameter 'path'.");
      return JSON.stringify(await codeAstQuery({
        path,
        query: parseOptionalString(args.query),
        kinds: parseOptionalString(args.kinds),
        maxResults: parseOptionalNumber(args.max_results ?? args.maxResults),
      }, workspace));
    }

    case "find_symbol_references": {
      const symbol = parseOptionalString(args.symbol);
      if (!symbol) throw new Error("Missing required parameter 'symbol'.");
      return JSON.stringify(await findSymbolReferences({
        symbol,
        path: parseOptionalString(args.path),
        maxResults: parseOptionalNumber(args.max_results ?? args.maxResults),
      }, workspace));
    }

    case "git_status":
      return await runGitStatusTool(
        workspace,
        !(args.include_stats === false || args.include_stats === "false"),
      );

    case "git_diff":
      return await runGitDiffTool(args, workspace);

    case "execute_command": {
      const command = String(args.command || "").trim();
      if (!command) throw new Error("Missing required parameter 'command'.");
      const workingDirectory = getShellToolCwd(args);
      const waitMs = Math.min(Math.max(parseOptionalNumber(args.wait_ms) ?? 4000, 0), 30_000);
      const maxChars = Math.min(Math.max(parseOptionalNumber(args.max_chars) ?? 8000, 100), 200_000);
      let initialStatus = await ensurePtySession(sessionKey, workspace);
      const admission = resolvePtyCommandAdmission(initialStatus);
      if (!admission.allowed) throw new Error(admission.reason);
      let beforeOffset = initialStatus.bufferEndOffset;
      try {
        await writePty(
          command + "\n",
          sessionKey,
          options.shellPermissionApproval,
          workingDirectory,
        );
      } catch (error) {
        if (!isMissingPtySessionError(error)) throw error;
        await spawnPty(140, 40, sessionKey, workspace);
        initialStatus = await getPtyStatus(sessionKey);
        beforeOffset = initialStatus.bufferEndOffset;
        await writePty(
          command + "\n",
          sessionKey,
          options.shellPermissionApproval,
          workingDirectory,
        );
      }
      await sleep(waitMs);
      let output = await readPtySince(beforeOffset, maxChars, sessionKey);

      // Adaptive extend: if the PTY buffer is still growing, wait more
      // to capture ongoing output (up to 2 extra rounds of 2000ms each).
      const maxExtends = 2;
      const extendMs = 2000;
      let extendCount = 0;
      let statusAfter = await getPtyStatus(sessionKey);
      while (extendCount < maxExtends) {
        if (statusAfter.bufferEndOffset <= output.endOffset) break;
        await sleep(extendMs);
        const extendedOutput = await readPtySince(output.endOffset, maxChars, sessionKey);
        if (!extendedOutput.text.trim()) break;
        output = {
          text: output.text + extendedOutput.text,
          startOffset: output.startOffset,
          endOffset: extendedOutput.endOffset,
          truncated: output.truncated || extendedOutput.truncated,
          bufferStartOffset: output.bufferStartOffset,
          bufferEndOffset: extendedOutput.bufferEndOffset,
        };
        extendCount++;
        statusAfter = await getPtyStatus(sessionKey);
      }

      const sanitizedOutput = sanitizePtyOutput(output.text);
      const shellLaunchError = buildPtyShellLaunchError(sanitizedOutput);
      if (shellLaunchError) throw new Error(shellLaunchError);
      const unconfirmedError = buildUnconfirmedPtyCommandError(command, sanitizedOutput);
      if (unconfirmedError) throw new Error(unconfirmedError);

      return JSON.stringify({
        command,
        output: sanitizedOutput,
        startOffset: output.startOffset,
        endOffset: output.endOffset,
        truncated: output.truncated,
        foregroundPid: statusAfter.foregroundPid ?? null,
        shellAvailable: statusAfter.shellAvailable ?? null,
        foregroundState: statusAfter.foregroundState ?? null,
        foregroundGeneration: statusAfter.foregroundGeneration ?? null,
        commandAccepted: true,
        note: "If the process is still running or output is incomplete, call read_pty_since with endOffset or read_pty_tail.",
      });
    }

    case "read_pty_buffer": {
      const [text, status] = await Promise.all([
        readPtyBuffer(parseOptionalNumber(args.max_chars), sessionKey),
        getPtyStatus(sessionKey),
      ]);
      return JSON.stringify(sanitizePtyResult({
        ...status,
        text,
        startOffset: status.bufferStartOffset,
        endOffset: status.bufferEndOffset,
        truncated: false,
      }));
    }

    case "read_pty_tail":
      await sleep(Math.min(Math.max(parseOptionalNumber(args.wait_ms) ?? 0, 0), 30_000));
      return sanitizePtyResult(await readPtyTail(parseOptionalNumber(args.max_chars), sessionKey));

    case "read_pty_since": {
      const offset = parseOptionalNumber(args.offset);
      if (offset === undefined) throw new Error("Missing required parameter 'offset'.");
      await sleep(Math.min(Math.max(parseOptionalNumber(args.wait_ms) ?? 0, 0), 30_000));
      return sanitizePtyResult(await readPtySince(offset, parseOptionalNumber(args.max_chars), sessionKey));
    }

    case "get_pty_status":
      await sleep(Math.min(Math.max(parseOptionalNumber(args.wait_ms) ?? 0, 0), 30_000));
      return sanitizePtyResult(await getPtyStatus(sessionKey));

    case "send_pty_input": {
      const rawInput = typeof args.input === "string" ? args.input : "";
      const requestedControl = typeof args.control === "string" ? args.control : undefined;
      if (!rawInput && !requestedControl) throw new Error("Missing required parameter 'input' or 'control'.");
      const normalizedInput = normalizePtyInput(rawInput, requestedControl);
      const appendNewline = args.append_newline === true || args.append_newline === "true";
      if (requestedControl && rawInput) {
        const rawOnly = normalizePtyInput(rawInput);
        if (rawOnly.controlAction !== normalizedInput.controlAction) {
          throw new Error("PTY_CONTROL_INPUT_CONFLICT: control and input describe different PTY actions.");
        }
      }
      if (normalizedInput.controlAction && appendNewline) {
        throw new Error("PTY_CONTROL_NEWLINE_FORBIDDEN: control actions cannot append a newline.");
      }
      const waitMs = Math.min(Math.max(parseOptionalNumber(args.wait_ms) ?? 500, 0), 30_000);
      const maxChars = Math.min(Math.max(parseOptionalNumber(args.max_chars) ?? 8000, 100), 200_000);
      const statusBefore = await getPtyStatus(sessionKey);
      if (!hasActivePtyForeground(statusBefore)) {
        if (normalizedInput.controlAction) {
          // Interrupt/EOF controls are idempotent lifecycle requests. If the
          // foreground has already gone away, the requested end state is
          // satisfied; turning this into a tool failure makes weaker models
          // resend the same control until the repetition guard stops the run.
          return JSON.stringify({
            input: normalizedInput.displayValue,
            accepted: true,
            duplicate: true,
            controlAction: normalizedInput.controlAction,
            controlEffect: "foreground_released",
            deliveryState: "not_needed",
            normalizedAlias: normalizedInput.normalizedAlias,
            foregroundPidBefore: statusBefore.foregroundPid ?? null,
            foregroundStateBefore: statusBefore.foregroundState ?? null,
            foregroundGeneration: statusBefore.foregroundGeneration ?? null,
            shellAvailableBefore: statusBefore.shellAvailable ?? null,
            ptyRunningAfter: statusBefore.running ?? null,
            exitCodeAfter: statusBefore.exitCode ?? null,
            nextAction: "Observe with get_pty_status/read_pty_since or continue the next task; do not resend this control.",
          });
        }
        throw new Error(
          "PTY_INPUT_NO_ACTIVE_FOREGROUND: send_pty_input requires an existing foreground process. " +
          "Do not create a shell or type into an idle prompt; use execute_command for a new command.",
        );
      }
      const controlId = normalizedInput.controlAction
        ? buildPtyControlId({
          sessionKey: sessionKey || workspace,
          action: normalizedInput.controlAction,
          status: statusBefore,
        })
        : undefined;
      const beforeOffset = statusBefore.bufferEndOffset;
      let writeResult: Awaited<ReturnType<typeof writePty>> | undefined;
      try {
        writeResult = await writePty(
          normalizedInput.value + (appendNewline ? "\n" : ""),
          sessionKey,
          options.shellPermissionApproval,
          undefined,
          false,
          true,
          typeof statusBefore.foregroundPid === "number" ? statusBefore.foregroundPid : undefined,
          typeof statusBefore.foregroundGeneration === "number" ? statusBefore.foregroundGeneration : undefined,
          controlId,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error || "");
        if (!normalizedInput.controlAction || /PTY_(?:INPUT_NO_ACTIVE_FOREGROUND|FOREGROUND_CHANGED|CONTROL_INPUT_CONFLICT|CONTROL_NEWLINE_FORBIDDEN)/.test(message)) {
          throw error;
        }
        // Once a control write crosses the IPC boundary, a transport rejection
        // cannot prove that the byte was not delivered. Report an accepted
        // attempt with unknown delivery so the model does not replay Ctrl+C.
        return JSON.stringify({
          input: normalizedInput.displayValue,
          accepted: true,
          controlAction: normalizedInput.controlAction,
          controlEffect: "status_unknown",
          deliveryState: "unknown",
          controlId,
          observationError: message || "PTY control delivery could not be observed.",
          foregroundPidBefore: statusBefore.foregroundPid ?? null,
          foregroundGeneration: statusBefore.foregroundGeneration ?? null,
        });
      }
      await sleep(waitMs);
      let output: Awaited<ReturnType<typeof readPtySince>> | null = null;
      let statusAfter: Awaited<ReturnType<typeof getPtyStatus>> | null = null;
      const observationErrors: string[] = [];
      try {
        output = await readPtySince(beforeOffset, maxChars, sessionKey);
      } catch (error) {
        observationErrors.push(error instanceof Error ? error.message : String(error || ""));
      }
      try {
        statusAfter = await getPtyStatus(sessionKey);
      } catch (error) {
        observationErrors.push(error instanceof Error ? error.message : String(error || ""));
      }
      const controlEffect = normalizedInput.controlAction
        ? statusAfter
          ? describePtyControlEffect({ before: statusBefore, after: statusAfter })
          : "status_unknown"
        : undefined;
      return JSON.stringify({
        input: normalizedInput.displayValue,
        accepted: true,
        ...(writeResult?.duplicate ? { duplicate: true } : {}),
        ...(normalizedInput.controlAction ? { controlAction: normalizedInput.controlAction, controlEffect } : {}),
        deliveryState: writeResult?.deliveryState || "delivered",
        ...(controlId ? { controlId } : {}),
        ...(writeResult?.error ? { deliveryError: writeResult.error } : {}),
        ...(observationErrors.length > 0 ? { observationError: observationErrors.join("; ") } : {}),
        normalizedAlias: normalizedInput.normalizedAlias,
        output: output?.text || "",
        startOffset: output?.startOffset ?? beforeOffset,
        endOffset: output?.endOffset ?? beforeOffset,
        truncated: output?.truncated ?? false,
        foregroundPidBefore: statusBefore.foregroundPid ?? null,
        foregroundPidAfter: statusAfter?.foregroundPid ?? null,
        foregroundStateBefore: statusBefore.foregroundState ?? null,
        foregroundStateAfter: statusAfter?.foregroundState ?? null,
        foregroundGeneration: statusBefore.foregroundGeneration ?? null,
        shellAvailableBefore: statusBefore.shellAvailable ?? null,
        shellAvailableAfter: statusAfter?.shellAvailable ?? null,
        ptyRunningAfter: statusAfter?.running ?? null,
        exitCodeAfter: statusAfter?.exitCode ?? null,
        ...(writeResult?.duplicate
          ? { nextAction: "Observe with get_pty_status/read_pty_since or continue the next task; do not resend this control." }
          : {}),
      });
    }

    case "run_command": {
      const command = String(args.command || "").trim();
      if (!command) throw new Error("Missing required parameter 'command'.");
      const extraReadRoots = typeof listAdmittedExternalSkillRoots === "function"
        ? listAdmittedExternalSkillRoots(options.skillCatalog)
        : [];
      return await runCommand(
        command,
        parseOptionalString(args.input),
        parseOptionalNumber(args.timeout_ms),
        workspace,
        options.shellPermissionApproval,
        getShellToolCwd(args),
        fullAccess(),
        options.commandDeadlineUnixMs,
        options.commandPermissionWatch,
        extraReadRoots.length > 0 ? extraReadRoots : undefined,
        options.localModels,
      );
    }

    case "browser_evaluate": {
      const url = parseOptionalString(args.url);
      if (!url) throw new Error("Missing required parameter 'url'.");
      return await browserEvaluate({
        url,
        actions: parseOptionalString(args.actions),
        checks: parseOptionalString(args.checks),
        waitForText: parseOptionalString(args.wait_for_text) ?? parseOptionalString(args.waitForText),
        waitForSelector: parseOptionalString(args.wait_for_selector) ?? parseOptionalString(args.waitForSelector),
        screenshot:
          args.screenshot === undefined || args.screenshot === null
            ? undefined
            : args.screenshot === true || args.screenshot === "true",
        failOnConsoleError:
          args.fail_on_console_error === false || args.fail_on_console_error === "false" ||
          args.failOnConsoleError === false || args.failOnConsoleError === "false"
            ? false
            : undefined,
        timeoutMs: parseOptionalNumber(args.timeout_ms) ?? parseOptionalNumber(args.timeoutMs),
        startCommand: parseOptionalString(args.start_command) ?? parseOptionalString(args.startCommand),
        startCwd: parseOptionalString(args.start_cwd) ?? parseOptionalString(args.startCwd),
        readyTimeoutMs: parseOptionalNumber(args.ready_timeout_ms) ?? parseOptionalNumber(args.readyTimeoutMs),
        permissionApproval: options.shellPermissionApproval,
      }, workspace);
    }

    case "computer_use": {
      const appName = parseOptionalString(args.app_name) ?? parseOptionalString(args.appName) ?? parseOptionalString(args.app);
      if (!appName) throw new Error("Missing required parameter 'app_name'.");
      return await computerUse({
        appName,
        appPath: parseOptionalString(args.app_path) ?? parseOptionalString(args.appPath),
        launch: args.launch === true || args.launch === "true" ? true : undefined,
        activate:
          args.activate === false || args.activate === "false"
            ? false
            : undefined,
        actions: parseOptionalString(args.actions),
        checks: parseOptionalString(args.checks),
        screenshot: args.screenshot === true || args.screenshot === "true" ? true : undefined,
        timeoutMs: parseOptionalNumber(args.timeout_ms) ?? parseOptionalNumber(args.timeoutMs),
      }, workspace);
    }

    case "get_project_skeleton": {
      const depth = typeof args.depth === "string" ? parseInt(args.depth, 10) : args.depth;
      const path = parseOptionalString(args.path)?.trim();
      const detail = parseOptionalString(args.detail) ?? (path ? "symbols" : undefined);
      const overview = await invoke<string>("get_project_skeleton", {
        depth, workspace, path, detail, maxChars: parseWindowLineArg(args, "max_chars"),
      });
      return {
        type: "workspace.source_navigation", reason: "directory_outline", path: path ?? ".", overview,
        truncated: overview.includes("[more entries omitted;") || overview.includes("outline omitted by subtree read budget"),
      } satisfies SourceNavigationResult;
    }

    case "get_file_outline": {
      const outlinePath = (args.path as string) || "";
      if (workspace && outlinePath) {
        try {
          const result = await readSourceNavigation({ path: outlinePath, workspace, outlineOnly: true,
            ...(fullAccess() ? { fullAccess: true } : {}),
            maxChars: Math.min(parseWindowLineArg(args, "max_chars") ?? 8_000, 8_000) });
          if (result.kind === "navigation") {
            const { kind: _kind, ...navigation } = result;
            return { type: "workspace.source_navigation", ...navigation } satisfies SourceNavigationResult;
          }
        } catch (error) {
          if (!isMissingReadCommand(error, "read_source_navigation")) throw error;
        }
      }
      const overview = await getFileOutline(outlinePath, workspace);
      return { type: "workspace.source_navigation", reason: "file_outline", path: outlinePath, overview } satisfies SourceNavigationResult;
    }

    case "index_workspace_documents": {
      const rootPath = (args.path as string) || ".";
      return await indexWorkspaceDocuments(
        rootPath,
        parseOptionalNumber(args.max_files),
        parseOptionalNumber(args.max_chars_per_file),
        typeof args.extensions === "string" ? args.extensions : undefined,
        workspace,
      );
    }

    case "knowledge_search": {
      const query = parseOptionalString(args.query);
      if (!query) throw new Error("Missing required parameter 'query'.");
      const references = options.knowledgeReferences || [];
      const policy = knowledgeLookupPolicy({
        references,
        allowOfficialDocuments: options.knowledgeLookup?.allowOfficialDocuments,
        networkRead: options.networkRead,
        requestWebFallback: args.allow_web_fallback,
      });
      return await knowledgeSearch(query, references, parseOptionalNumber(args.limit), policy, options.knowledgeLookup?.signal);
    }

    case "knowledge_get_excerpt": {
      const sourceId = parseOptionalString(args.source_id ?? args.sourceId);
      const chunkId = parseOptionalString(args.chunk_id ?? args.chunkId);
      if (!sourceId) throw new Error("Missing required parameter 'source_id'.");
      if (!chunkId) throw new Error("Missing required parameter 'chunk_id'.");
      return await knowledgeGetExcerpt(sourceId, chunkId, [...(options.knowledgeReferences || [])]);
    }

    case "replace_in_file": {
      const replacePath = (args.path as string) || "";
      const searchText = (args.search_text as string) || "";
      const replaceText = (args.replace_text as string) || "";
      if (!replacePath) throw new Error("Missing required parameter 'path'.");
      if (!searchText) throw new Error("Missing required parameter 'search_text'.");
      const original = shouldUseChatTempStorage(workspace, sessionKey)
        ? await readChatTempFile(sessionKey!, replacePath)
        : options.preparedSources?.get(replacePath) ?? await readFile(replacePath, workspace, fullAccess());
      if (!original.includes(searchText)) {
        throw new WorkspaceMutationSourceMismatch(
          replacePath, inferMutationRecoveryRange(original, searchText), "search_text no longer matches the file.",
        );
      }
      const firstMatch = original.indexOf(searchText);
      if (original.indexOf(searchText, firstMatch + 1) >= 0) {
        throw new Error(
          "search_text is ambiguous because it occurs more than once. Expand it to one unique exact block before attempting the edit again.",
        );
      }
      const updated = original.replace(searchText, () => replaceText);
      if (updated === original) {
        throw new Error("替换结果为空变更，未执行写入。");
      }
      if (shouldUseChatTempStorage(workspace, sessionKey)) {
        const temporaryPath = await writeChatTempFile(sessionKey!, replacePath, updated);
        return buildChatTempSuccessMessage("updated", replacePath, temporaryPath);
      }
      const previousVersion = `sha256-${sha256Hex(original)}`;
      await writeExistingWorkspaceFile(replacePath, updated, workspace, previousVersion, fullAccess());
      return JSON.stringify({
        success: true,
        changedPaths: [replacePath],
        mutationVersions: [{ path: replacePath, version: `sha256-${sha256Hex(updated)}`, previousVersion }],
        message: `File ${replacePath} updated successfully.`,
      });
    }

    case "write_file": {
      const writePath = (args.path as string) || "";
      const writeContent = (args.content as string) || "";
      if (!writePath) throw new Error("Missing required parameter 'path'.");
      const reviewed = options.writeFileTarget;
      if (reviewed && reviewed.path !== writePath) throw new Error("WRITE_FILE_TARGET_FACT_MISMATCH");
      const temporary = shouldUseChatTempStorage(workspace, sessionKey);
      let original = reviewed?.exists ? reviewed.content : undefined;
      // A reviewed workspace replacement is rechecked natively, including
      // the interval between staging and committing the file.
      if (!reviewed || (reviewed.exists && (temporary || original === writeContent))) {
        try {
          original = temporary ? await readChatTempFile(sessionKey!, writePath) : await readFile(writePath, workspace, fullAccess());
        } catch (error) {
          const missing = String(error instanceof Error ? error.message : error).startsWith("READ_TARGET_NOT_FOUND:");
          if (reviewed || (!temporary && !missing)) throw error;
        }
        if (reviewed?.exists && original !== reviewed.content) {
          throw new WorkspaceMutationSourceMismatch(writePath, null, "File changed after mutation preparation.");
        }
      }
      if (original === writeContent) {
        return JSON.stringify({ success: true, noOp: true, message: `File ${writePath} already matched requested content.` });
      }
      if (temporary) {
        const write = original === undefined ? writeChatTempFileCreateNew : writeChatTempFile;
        const temporaryPath = await write(sessionKey!, writePath, writeContent);
        return buildChatTempSuccessMessage("written", writePath, temporaryPath);
      }
      const previousVersion = original === undefined ? "deleted" : `sha256-${sha256Hex(original)}`;
      if (original === undefined) await writeFileCreateNew(writePath, writeContent, workspace, fullAccess());
      else await writeExistingWorkspaceFile(writePath, writeContent, workspace, previousVersion, fullAccess());
      return JSON.stringify({
        success: true,
        changedPaths: [writePath],
        mutationVersions: [{ path: writePath, version: `sha256-${sha256Hex(writeContent)}`, previousVersion }],
        message: `File ${writePath} written successfully.`,
      });
    }

    case "apply_patch": {
      const patch = (args.patch as string) || "";
      if (!patch.trim()) throw new Error("Missing required parameter 'patch'.");
      const readPatchFile = async (path: string) => {
        return shouldUseChatTempStorage(workspace, sessionKey)
          ? await readChatTempFile(sessionKey!, path)
          : await readFile(path, workspace);
      };
      const writePatchFile = async (path: string, content: string, expectedContent: string) => {
        if (shouldUseChatTempStorage(workspace, sessionKey)) {
          if (await readPatchFile(path) !== expectedContent) throw new WorkspaceMutationSourceMismatch(path, null, "File changed after patch preview.");
          await writeChatTempFile(sessionKey!, path, content);
        } else {
          await writeExistingWorkspaceFile(path, content, workspace, `sha256-${sha256Hex(expectedContent)}`);
        }
      };
      const writeNewPatchFile = async (path: string, content: string) => {
        if (shouldUseChatTempStorage(workspace, sessionKey)) {
          await writeChatTempFileCreateNew(sessionKey!, path, content);
        } else {
          await writeFileCreateNew(path, content, workspace);
        }
      };
      const deletePatchPath = async (path: string, expectedContent: string) => {
        if (shouldUseChatTempStorage(workspace, sessionKey)) {
          if (await readPatchFile(path) !== expectedContent) throw new WorkspaceMutationSourceMismatch(path, null, "File changed after patch preview.");
          await deleteChatTempPath(sessionKey!, path);
        } else {
          await deleteWorkspacePath(path, workspace, `sha256-${sha256Hex(expectedContent)}`);
        }
      };
      const probePatchPath = async (path: string) => {
        if (shouldUseChatTempStorage(workspace, sessionKey)) {
          try {
            await readChatTempFile(sessionKey!, path);
            return "exists" as const;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error || "");
            return /(?:FILE_METADATA_NOT_FOUND:|No such file or directory|os error 2)/i.test(message)
              ? "absent" as const
              : "unknown" as const;
          }
        }
        try {
          await getFileMetadata(path, workspace);
          return "exists" as const;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error || "");
          return message.startsWith("FILE_METADATA_NOT_FOUND:")
            ? "absent" as const
            : "unknown" as const;
        }
      };
      const result = await applyWorkspacePatch(patch, {
        readFile: readPatchFile,
        writeFile: writePatchFile,
        writeNewFile: writeNewPatchFile,
        deletePath: deletePatchPath,
        probePath: probePatchPath,
      }, options.preparedSources);
      if (!result.ok) {
        if (result.sourceMismatch) {
          const { target, oldText, currentContent } = result.sourceMismatch;
          throw new WorkspaceMutationSourceMismatch(target, inferMutationRecoveryRange(currentContent, oldText), result.error || "Patch anchor no longer matches.");
        }
        throw new Error(result.error || "apply_patch failed.");
      }
      const versions = new Map<string, { before: string | null; after: string | null }>();
      for (const change of result.changes) {
        const previous = versions.get(change.path);
        versions.set(change.path, {
          before: previous ? previous.before : change.existed ? change.oldContent : null,
          after: change.kind === "delete" ? null : change.newContent,
        });
      }
      return JSON.stringify({
        success: true,
        message: `Patch applied to ${summarizeApplyPatchTarget(patch) || "workspace"}.`,
        changedFiles: result.changes.map((change) => change.path),
        mutationVersions: [...versions].flatMap(([path, { before, after }]) => before === after ? [] : [{
          path, version: after === null ? "deleted" : `sha256-${sha256Hex(after)}`,
          previousVersion: before === null ? "deleted" : `sha256-${sha256Hex(before)}`,
        }]),
      });
    }

    case "delete_workspace_path": {
      const targetPath = options.workspaceDeleteTarget?.path || (args.path as string) || "";
      if (!targetPath) throw new Error("Missing required parameter 'path'.");
      if (shouldUseChatTempStorage(workspace, sessionKey)) {
        await deleteChatTempPath(sessionKey!, targetPath);
        return JSON.stringify({
          success: true,
          message: `Temporary chat path ${targetPath} deleted successfully.`,
        });
      }
      const deletion = await deleteWorkspacePath(targetPath, workspace, options.workspaceDeleteTarget?.expectedVersion, fullAccess()).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith("WORKSPACE_DELETE_SOURCE_CHANGED:")) {
          throw new WorkspaceMutationSourceMismatch(targetPath, null, message.slice("WORKSPACE_DELETE_SOURCE_CHANGED: ".length));
        }
        throw error;
      });
      return JSON.stringify({
        success: true,
        ...(deletion?.changed === false ? { noOp: true } : {
          mutationVersions: [{ path: targetPath, version: "deleted", previousVersion: deletion?.previousVersion }],
        }),
        message: deletion?.changed === false ? `Path ${targetPath} is already absent.` : `Path ${targetPath} deleted successfully.`,
      });
    }

    // Unknown names cannot safely fall through to Skill execution. Tool
    // Skills are admitted above only after the Turn catalog resolves their
    // exact package identity.
    default:
      throw new Error(
        `UNKNOWN_TOOL: "${name}" is not a built-in or MCP tool. ` +
        "Tool Skills require an exact ToolCatalog identity.",
      );
  }
}
