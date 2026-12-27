import type { AppConfig } from "./appTypes";
import {
  canvasFileTitle,
  canvasRelativeFilePath,
  type CanvasBoard,
} from "./canvasBoard";
import { collectUpstreamContext, type CanvasUpstreamContext } from "./canvasGraph";
import { resolveCanvasStreamSettings } from "./canvasRunner";
import { getFileMetadata } from "./ipc";
import {
  executeMcpTool,
  getMcpToolRemoteName,
  isStdioServerApproved,
  stdioServerUrl,
  type MCPServer,
  type MCPTool,
} from "./mcpClient";
import type {
  StreamResult,
  resolveJsonObjectOutputOptions,
  streamChatCompletion,
} from "./streaming";

type StreamFn = typeof streamChatCompletion;
type ChatMessage = Parameters<StreamFn>[0][number];
type StreamModule = {
  streamChatCompletion: StreamFn;
  resolveJsonObjectOutputOptions: typeof resolveJsonObjectOutputOptions;
};

export type CanvasToolProducedArtifact = { kind: "file"; path: string; title: string };

export interface CanvasToolRunResult {
  toolName: string;
  argsUsed: Record<string, unknown>;
  rawOutput: string;
  summary: string;
  producedArtifacts: CanvasToolProducedArtifact[];
}

export interface CanvasToolRunnerDeps {
  stream?: StreamModule;
  collectContext?: typeof collectUpstreamContext;
  executeMcpTool?: typeof executeMcpTool;
  getFileMetadata?: (path: string, workspace?: string) => Promise<unknown>;
}

export interface RunCanvasToolNodeParams {
  board: CanvasBoard;
  nodeId: string;
  instruction?: string;
  server: MCPServer;
  availableTools: MCPTool[];
  config: AppConfig;
  workspace?: string;
  language: "zh" | "en";
  signal?: AbortSignal;
  onStreamText?: (text: string) => void;
  deps?: CanvasToolRunnerDeps;
}

const ARTIFACT_JSON_KEYS = new Set([
  "outputPath",
  "output_path",
  "filePath",
  "file_path",
  "path",
  "paths",
  "files",
  "exportedPath",
  "sheetPath",
  "glbPath",
  "imagePath",
  "artifacts",
  "output",
]);

const ARTIFACT_EXTENSIONS_PATTERN =
  "png|jpe?g|webp|gif|glb|gltf|obj|fbx|aseprite|json|csv|tmx|tmj|svg|wav|mp3|ogg";
const QUOTED_ARTIFACT_RE = new RegExp(
  `(["'\`])((?:[A-Za-z]:[\\\\/]|~\\/|\\/|\\.\\.?\\/)?[^"'\\r\\n\`]+?\\.(?:${ARTIFACT_EXTENSIONS_PATTERN}))\\1`,
  "gi",
);
const TOKEN_ARTIFACT_RE = new RegExp(
  `(?:https?:\\/\\/|[A-Za-z]+:\\/\\/|~\\/|\\/|\\.\\.?\\/|[A-Za-z]:[\\\\/])?[^\\s"'<>|(){}\\[\\]\`]+\\.(?:${ARTIFACT_EXTENSIONS_PATTERN})(?=$|[\\s"'<>|,;.:)}\\]\`])`,
  "gi",
);
const MAX_TOOL_LIST_JSON_CHARS = 24_000;
const MAX_SUMMARY_CHARS = 1200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function abortError(): Error {
  const error = new Error("Canvas tool execution was cancelled.");
  error.name = "AbortError";
  return error;
}

function stripCodeFences(text: string): string {
  const fenced = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/g;
  const blocks = [...text.matchAll(fenced)].map((match) => match[1].trim()).filter(Boolean);
  return blocks.length ? blocks.join("\n") : text.replace(/```[a-zA-Z0-9_-]*/g, "");
}

function* jsonCandidates(text: string): Generator<unknown> {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    yield JSON.parse(trimmed);
  } catch {
    // scan embedded objects/arrays below
  }
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) {
        if (char === "\\") i += 1;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === open) {
        depth += 1;
      } else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          try {
            yield JSON.parse(text.slice(start, i + 1));
          } catch {
            // continue scanning
          }
          break;
        }
      }
    }
  }
}

function normalizeCandidatePath(raw: string): string | null {
  let candidate = String(raw || "").trim();
  if (!candidate || candidate.includes("\n") || candidate.includes("\r")) return null;
  if (/^(?:https?|data|blob|mcp|mailto):/i.test(candidate)) return null;
  if (candidate.startsWith("file://")) {
    candidate = candidate.slice("file://".length);
    if (/^\/[A-Za-z]:/.test(candidate)) candidate = candidate.slice(1);
  }
  candidate = candidate.replace(/^[`"']+|[`"']+$/g, "").trim();
  if (!candidate || candidate === "." || candidate === ".." || candidate === "/") return null;
  return candidate;
}

function looksLikePathString(candidate: string, strictOutputKey: boolean): boolean {
  const hasSlash = candidate.includes("/") || candidate.includes("\\");
  const hasKnownExt = new RegExp(`\\.(?:${ARTIFACT_EXTENSIONS_PATTERN})$`, "i").test(candidate);
  const hasAnyExt = /\.[A-Za-z0-9]{1,10}$/.test(candidate);
  const startsWithRoot = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/]|\\\\)/.test(candidate);
  if (strictOutputKey) {
    if (startsWithRoot || hasKnownExt) return !/\s{2,}/.test(candidate) && (startsWithRoot || !/\s/.test(candidate) || hasSlash);
    return hasSlash && hasAnyExt && !/\s/.test(candidate);
  }
  return startsWithRoot || hasSlash || hasAnyExt;
}

function collectPathsFromJsonValue(
  value: unknown,
  found: string[],
  seen: Set<string>,
  textLeaves: string[],
  activeKey: string | null,
  depth = 0,
): void {
  if (depth > 12 || value == null) return;
  if (typeof value === "string") {
    textLeaves.push(value);
    if (activeKey && ARTIFACT_JSON_KEYS.has(activeKey)) {
      const normalized = normalizeCandidatePath(value);
      if (normalized && looksLikePathString(normalized, activeKey === "output") && !seen.has(normalized)) {
        seen.add(normalized);
        found.push(normalized);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPathsFromJsonValue(item, found, seen, textLeaves, activeKey, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const nextKey = ARTIFACT_JSON_KEYS.has(key) ? key : activeKey;
      collectPathsFromJsonValue(child, found, seen, textLeaves, nextKey, depth + 1);
    }
  }
}

function scanTextForArtifactPaths(text: string, found: string[], seen: Set<string>): void {
  const push = (raw: string) => {
    const normalized = normalizeCandidatePath(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    found.push(normalized);
  };
  for (const match of text.matchAll(QUOTED_ARTIFACT_RE)) {
    if (match[2]) push(match[2]);
  }
  for (const match of text.matchAll(TOKEN_ARTIFACT_RE)) {
    if (match[0]) push(match[0]);
  }
}

export function extractProducedArtifactPaths(rawOutput: string): string[] {
  const input = String(rawOutput || "");
  if (!input.trim()) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const textLeaves: string[] = [];

  for (const candidate of jsonCandidates(stripCodeFences(input))) {
    collectPathsFromJsonValue(candidate, found, seen, textLeaves, null);
  }
  for (const leaf of textLeaves) {
    scanTextForArtifactPaths(leaf, found, seen);
  }
  scanTextForArtifactPaths(input, found, seen);
  return found;
}

function isAbsoluteFilePath(candidate: string): boolean {
  return candidate.startsWith("/") || candidate.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(candidate);
}

async function resolveArtifact(
  candidate: string,
  workspace: string,
  deps?: CanvasToolRunnerDeps,
): Promise<CanvasToolProducedArtifact | null> {
  if (!workspace || candidate.startsWith("~/")) return null;
  const cleanedRelative = candidate.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
  const absolute = isAbsoluteFilePath(candidate)
    ? candidate
    : `${workspace.replace(/[\\/]+$/, "")}/${cleanedRelative}`;
  const relative = canvasRelativeFilePath(workspace, absolute);
  if (!relative) return null;

  // An MCP result is not permission to read a local file outside the project.
  try {
    const metadata = deps?.getFileMetadata ?? getFileMetadata;
    await metadata(relative, workspace);
    return { kind: "file", path: relative, title: canvasFileTitle(relative) };
  } catch {
    return null;
  }
}

function tryParseJsonObject(raw: string | undefined): { valid: boolean; value: Record<string, unknown> } {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { valid: false, value: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return { valid: true, value: parsed };
  } catch {
    // invalid JSON
  }
  return { valid: false, value: {} };
}

function buildPlannerSystemPrompt(
  server: MCPServer,
  preferredToolName: string | undefined,
  outputDir: string | undefined,
  workspace: string | undefined,
  language: "zh" | "en",
): string {
  const respond =
    language === "zh"
      ? "Write any text parameters in Simplified Chinese when appropriate unless technical identifiers require English."
      : "Use clear English parameter values unless the instruction specifies otherwise.";
  const lines = [
    `You select and parameterize one MCP tool from "${server.name}" to fulfill a Canvas tool node instruction.`,
    'Return exactly one JSON object and nothing else (no prose, no markdown fences): {"toolName": string, "arguments": object}.',
    "The toolName must match one of the provided available tool names exactly.",
  ];
  if (preferredToolName) {
    lines.push(`Preferred tool hint: "${preferredToolName}". Use it unless the instruction explicitly requires another tool.`);
  }
  if (outputDir) {
    const targetDir = workspace ? `${workspace.replace(/[\\/]+$/, "")}/${outputDir}` : outputDir;
    lines.push(`When the selected tool takes an output or export path, save files inside "${targetDir}".`);
  }
  lines.push(respond);
  return lines.join("\n");
}

function buildPlannerUserContent(params: {
  instruction: string;
  server: MCPServer;
  availableTools: MCPTool[];
  toolNameHint?: string;
  argumentsHint?: string;
  outputDir?: string;
  workspace?: string;
  context: CanvasUpstreamContext;
}): ChatMessage["content"] {
  const serializedTools = JSON.stringify(
    params.availableTools.map((tool) => ({
      name: getMcpToolRemoteName(tool) || tool.name,
      description: tool.description || "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    })),
    null,
    2,
  );
  const clippedTools =
    serializedTools.length > MAX_TOOL_LIST_JSON_CHARS
      ? `${serializedTools.slice(0, MAX_TOOL_LIST_JSON_CHARS)}\n...[truncated]`
      : serializedTools;

  const parts = [
    `## Instruction\n${params.instruction.trim()}`,
    `## MCP Server\n${params.server.name} (${params.server.url || stdioServerUrl(params.server.name)})`,
  ];
  if (params.toolNameHint) parts.push(`## Target tool hint\n${params.toolNameHint}`);
  if (params.argumentsHint) parts.push(`## Existing argument template\n${params.argumentsHint}`);
  if (params.outputDir) {
    const resolved = params.workspace
      ? `${params.workspace.replace(/[\\/]+$/, "")}/${params.outputDir}`
      : params.outputDir;
    parts.push(`## Output directory\n${resolved}`);
  }
  parts.push(`## Available MCP Tools\n${clippedTools}`);
  if (params.context.promptSection) parts.push(params.context.promptSection);
  if (params.context.unavailable.length) {
    parts.push(`## Unavailable references\n${params.context.unavailable.map((item) => `- ${item}`).join("\n")}`);
  }

  const text = parts.join("\n\n");
  if (!params.context.images.length) return text;
  return [
    { type: "text", text },
    ...params.context.images.flatMap((image) => [
      { type: "text" as const, text: `Image: ${image.label}` },
      { type: "image_url" as const, image_url: { url: image.dataUrl } },
    ]),
  ];
}

function parsePlannedToolCall(
  rawReply: string,
  availableTools: MCPTool[],
  serverName: string,
): { toolName: string; args: Record<string, unknown> } {
  const stripped = stripCodeFences(rawReply);
  for (const candidate of jsonCandidates(stripped)) {
    if (!isPlainObject(candidate)) continue;
    const rawToolName = typeof candidate.toolName === "string" ? candidate.toolName.trim() : "";
    if (!rawToolName) continue;
    const rawArgs = candidate.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      throw new Error("AI tool planner returned non-object arguments.");
    }
    if (availableTools.length > 0) {
      const matched = availableTools.find(
        (tool) => tool.name === rawToolName || getMcpToolRemoteName(tool) === rawToolName,
      );
      if (!matched) {
        throw new Error(`AI planner selected unknown tool "${rawToolName}" for server "${serverName}".`);
      }
      return {
        toolName: getMcpToolRemoteName(matched) || matched.name,
        args: rawArgs ? { ...rawArgs } : {},
      };
    }
    return { toolName: rawToolName, args: rawArgs ? { ...rawArgs } : {} };
  }
  throw new Error("AI tool planner did not return valid { toolName, arguments } JSON.");
}

function buildSummary(
  toolName: string,
  rawOutput: string,
  artifacts: CanvasToolProducedArtifact[],
): string {
  const trimmed = rawOutput.trim();
  const clipped =
    trimmed.length > MAX_SUMMARY_CHARS ? `${trimmed.slice(0, MAX_SUMMARY_CHARS)}\n…[truncated]` : trimmed;
  if (artifacts.length === 0) {
    return clipped || `[${toolName}] Completed.`;
  }
  const artifactLine = `[${toolName}] Produced ${artifacts.length} artifact(s): ${artifacts.map((a) => a.title).join(", ")}`;
  return clipped ? `${artifactLine}\n\n${clipped}` : artifactLine;
}

export async function runCanvasToolNode(
  params: RunCanvasToolNodeParams,
): Promise<CanvasToolRunResult> {
  const { board, nodeId, server, availableTools, config, signal } = params;
  const node = board.nodes.find((candidate) => candidate.id === nodeId);
  if (!node || node.kind !== "tool") {
    throw new Error("Only tool nodes can be executed.");
  }
  if (!server || server.enabled === false) {
    throw new Error(`MCP server "${server?.name || node.serverName || ""}" is disabled or unavailable.`);
  }
  if (server.type === "stdio" && server.url !== "stdio:unity-official-mcp" && !isStdioServerApproved(server)) {
    throw new Error(
      `MCP_STDIO_APPROVAL_REQUIRED: Stdio MCP server "${server.name}" requires explicit approval before launching local command.`,
    );
  }
  if (signal?.aborted) throw abortError();

  const collect = params.deps?.collectContext ?? collectUpstreamContext;
  const context = await collect(board, nodeId, { workspace: params.workspace });
  if (signal?.aborted) throw abortError();

  const directToolName = node.toolName?.trim() || "";
  const instructionText = params.instruction?.trim() || "";
  const rawArguments = node.arguments?.trim() || "";
  const parsedExistingArgs = tryParseJsonObject(rawArguments);
  const useDirectMode =
    Boolean(directToolName) && (!instructionText || (Boolean(rawArguments) && parsedExistingArgs.valid));

  let selectedToolName = directToolName;
  let argsUsed: Record<string, unknown> = {};

  if (useDirectMode) {
    if (rawArguments && !parsedExistingArgs.valid) {
      throw new Error("Tool node arguments must be a valid JSON object.");
    }
    argsUsed = parsedExistingArgs.valid ? { ...parsedExistingArgs.value } : {};
  } else {
    if (!instructionText) {
      throw new Error("Write an instruction or specify a tool name for this node first.");
    }
    if (!availableTools.length) {
      throw new Error(`No MCP tools discovered for server "${server.name}".`);
    }
    const settings = resolveCanvasStreamSettings(config, node.modelRef);
    if (!settings.baseUrl || !settings.model) {
      throw new Error("No model is configured for this canvas tool node.");
    }
    const stream = params.deps?.stream ?? (await import("./streaming"));
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: buildPlannerSystemPrompt(
          server,
          directToolName || undefined,
          node.outputDir?.trim() || undefined,
          params.workspace,
          params.language,
        ),
      },
      {
        role: "user",
        content: buildPlannerUserContent({
          instruction: instructionText,
          server,
          availableTools,
          toolNameHint: directToolName || undefined,
          argumentsHint: rawArguments || undefined,
          outputDir: node.outputDir?.trim() || undefined,
          workspace: params.workspace,
          context,
        }),
      },
    ];

    let failure: Error | null = null;
    let tokenText = "";
    let publicText: string | null = null;
    const callbacks = {
      onToken: (token: string) => {
        tokenText += token;
        if (publicText === null) params.onStreamText?.(tokenText);
      },
      onPublicText: (text: string) => {
        publicText = text;
        params.onStreamText?.(text);
      },
      onDone: () => {},
      onError: (error: Error) => {
        failure = error;
      },
    };
    const options = {
      ...stream.resolveJsonObjectOutputOptions(settings),
      contextOwnership: "caller" as const,
    };
    let streamResult: StreamResult;
    try {
      streamResult = await stream.streamChatCompletion(
        messages,
        settings,
        callbacks,
        signal,
        [],
        undefined,
        options,
      );
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (signal?.aborted) throw abortError();
    if (failure) throw failure;
    const rawReply = streamResult.semanticContent?.trim() || streamResult.content?.trim() || "";
    if (!rawReply) {
      throw new Error("The model returned no tool plan.");
    }
    const planned = parsePlannedToolCall(rawReply, availableTools, server.name);
    selectedToolName = planned.toolName;
    argsUsed = planned.args;
  }

  const serverUrl = server.url || (server.type === "stdio" ? stdioServerUrl(server.name) : "");
  const execTool = params.deps?.executeMcpTool ?? executeMcpTool;
  const rawOutput = await execTool(serverUrl, selectedToolName, argsUsed);
  if (signal?.aborted) throw abortError();

  const workspace = params.workspace?.trim() || "";
  const candidatePaths = workspace ? extractProducedArtifactPaths(rawOutput) : [];
  const producedArtifacts: CanvasToolProducedArtifact[] = [];
  const seenArtifactPaths = new Set<string>();

  for (const candidate of candidatePaths) {
    if (signal?.aborted) throw abortError();
    const artifact = await resolveArtifact(candidate, workspace, params.deps);
    if (!artifact || seenArtifactPaths.has(artifact.path)) continue;
    seenArtifactPaths.add(artifact.path);
    producedArtifacts.push(artifact);
  }

  return {
    toolName: selectedToolName,
    argsUsed,
    rawOutput,
    summary: buildSummary(selectedToolName, rawOutput, producedArtifacts),
    producedArtifacts,
  };
}
