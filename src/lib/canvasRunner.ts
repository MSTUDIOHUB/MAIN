import type { AppConfig } from "./appTypes";
import type {
  CanvasBoard,
  CanvasNode,
  CanvasNoteNode,
  CanvasTableColumn,
  CanvasTableEditMode,
  CanvasTableNode,
  CanvasTableRow,
} from "./canvasBoard";
import {
  collectUpstreamContext,
  computeCanvasNodeInputHash,
  isCanvasNodeStale,
  planDownstreamExecution,
  type CanvasUpstreamContext,
} from "./canvasGraph";
import { applyTableAiOutput, tableToJson } from "./canvasTable";
import { cloudConfigFromServer } from "./cloudServers";
import { deriveStreamSettings } from "./providerLaneSettings";
import type { StreamResult, StreamSettings, streamChatCompletion, resolveJsonObjectOutputOptions } from "./streaming";

type StreamFn = typeof streamChatCompletion;
type ChatMessage = Parameters<StreamFn>[0][number];
type StreamModule = { streamChatCompletion: StreamFn; resolveJsonObjectOutputOptions: typeof resolveJsonObjectOutputOptions };

export interface CanvasModelOption {
  /** "active" | "local" | `cloud:${serverId}` — stored in node.modelRef. */
  ref: string;
  label: string;
  provider?: string;
  group: "active" | "local" | "cloud";
}

export function listCanvasModelOptions(config: AppConfig): CanvasModelOption[] {
  const activeLocal = config.activeProfile === "local";
  const activeModel = activeLocal ? config.local.model : config.cloud.model;
  const options: CanvasModelOption[] = [{
    ref: "active",
    label: activeModel ? `Active · ${activeModel}` : "Active model",
    provider: activeLocal ? config.local.provider : config.cloud.provider,
    group: "active",
  }];
  if (config.local.model) {
    options.push({ ref: "local", label: `Local · ${config.local.model}`, provider: config.local.provider, group: "local" });
  }
  for (const server of config.cloudServers ?? []) {
    options.push({
      ref: `cloud:${server.id}`,
      label: server.model ? `${server.name} · ${server.model}` : server.name,
      provider: server.provider,
      group: "cloud",
    });
  }
  return options;
}

export function resolveCanvasStreamSettings(config: AppConfig, modelRef?: string): StreamSettings {
  const ref = (modelRef ?? "active").trim() || "active";
  if (ref === "active") return deriveStreamSettings(config);
  if (ref === "local") return deriveStreamSettings({ ...config, activeProfile: "local" });
  if (ref.startsWith("cloud:")) {
    const id = ref.slice("cloud:".length);
    const server = (config.cloudServers ?? []).find(candidate => candidate.id === id);
    if (!server) throw new Error(`Cloud model "${id}" is no longer configured.`);
    return deriveStreamSettings({
      ...config,
      cloud: { ...config.cloud, ...cloudConfigFromServer(server) },
      activeProfile: "cloud",
    });
  }
  throw new Error(`Unknown model reference "${ref}".`);
}

export interface CanvasNodeRunResult {
  nodeId: string;
  kind: "note" | "table";
  /** Final note Markdown or table JSON text. */
  text: string;
  markdown?: string;
  title?: string;
  columns?: CanvasTableColumn[];
  rows?: CanvasTableRow[];
  unavailable: string[];
  imageCount: number;
  inputHash?: string;
}

export interface CanvasRunnerDeps {
  stream?: StreamModule;
  collectContext?: typeof collectUpstreamContext;
}

export interface RunCanvasNodeParams {
  board: CanvasBoard;
  nodeId: string;
  instruction: string;
  modelRef?: string;
  config: AppConfig;
  workspace?: string;
  language: "zh" | "en";
  signal?: AbortSignal;
  onStreamText?: (text: string) => void;
  deps?: CanvasRunnerDeps;
}

const EXISTING_CONTENT_CHARS = 6000;

async function loadStreamModule(deps?: CanvasRunnerDeps): Promise<StreamModule> {
  return deps?.stream ?? await import("./streaming");
}

type RunnableCanvasNode = CanvasNoteNode | CanvasTableNode;

function systemPromptFor(
  node: RunnableCanvasNode,
  language: "zh" | "en",
  tableMode: CanvasTableEditMode = "replace",
): string {
  const respond = language === "zh" ? "Respond in Simplified Chinese unless the instruction says otherwise." : "Respond in English unless the instruction says otherwise.";
  if (node.kind === "table") {
    if (tableMode === "append-rows") {
      return [
        "You append NEW rows to an existing canvas table. Do NOT repeat existing rows. Use the exact existing column names.",
        'Return exactly one JSON object and nothing else: {"columns": [string, ...], "rows": [[string, ...], ...]}.',
        "Every row must have as many cells as columns; all cell values are strings.",
        respond,
      ].join("\n");
    }
    if (tableMode === "fill-empty") {
      return [
        "You fill ONLY empty cells of an existing canvas table. Never alter cells that already have non-empty values.",
        'Return exactly one JSON object and nothing else: {"updates": [{"row": number, "values": {"ColumnName": "value"}}]}.',
        "Row indices are 0-based matching the current table snapshot provided below.",
        respond,
      ].join("\n");
    }
    if (tableMode === "add-column") {
      return [
        "You add ONE new column to an existing canvas table without modifying existing columns or cells.",
        'Return exactly one JSON object and nothing else: {"column": string, "values": [string, ...]}.',
        "The values array must have one string entry per existing row, in order.",
        respond,
      ].join("\n");
    }
    return [
      "You fill a data table on a canvas. Use the upstream context as ground truth; never invent facts it does not support, and leave a cell empty when unknown.",
      'Return exactly one JSON object and nothing else (no prose, no code fences): {"title": string, "columns": [string, ...], "rows": [[string, ...], ...]}.',
      "Every row must have exactly as many cells as columns; all cell values are strings.",
      respond,
    ].join("\n");
  }
  return [
    "You write a note on a canvas. Ground the note in the upstream context provided, state clearly when the sources do not cover something, and mention conflicts between sources.",
    "Return clean Markdown only, without wrapping the whole answer in a code fence.",
    respond,
  ].join("\n");
}

function buildUserContent(
  node: RunnableCanvasNode,
  instruction: string,
  context: CanvasUpstreamContext,
  tableMode: CanvasTableEditMode = "replace",
): ChatMessage["content"] {
  const parts = [`## Instruction\n${instruction.trim()}`];
  if (context.promptSection) parts.push(context.promptSection);
  if (context.unavailable.length) parts.push(`## Unavailable references\n${context.unavailable.map(item => `- ${item}`).join("\n")}`);
  const existing = node.kind === "table"
    ? (node.rows.length
      ? (tableMode === "fill-empty" || tableMode === "add-column"
        ? JSON.stringify(node.rows.map((r, row) => ({
            row,
            ...Object.fromEntries(node.columns.map(c => [c.name, r.cells[c.id] ?? ""])),
          })), null, 2)
        : tableToJson(node))
      : "")
    : node.markdown.trim();
  if (existing) {
    const clipped = existing.length > EXISTING_CONTENT_CHARS ? `${existing.slice(0, EXISTING_CONTENT_CHARS)}\n…[truncated]` : existing;
    parts.push(`## Current content of "${node.title}" (mode: ${node.kind === "table" ? tableMode : "revise"})\n${clipped}`);
  }
  const text = parts.join("\n\n");
  if (!context.images.length) return text;
  return [
    { type: "text", text },
    ...context.images.flatMap(image => [
      { type: "text" as const, text: `Image: ${image.label}` },
      { type: "image_url" as const, image_url: { url: image.dataUrl } },
    ]),
  ];
}

function abortError(): Error {
  const error = new Error("Canvas generation was cancelled.");
  error.name = "AbortError";
  return error;
}

export async function runCanvasNodeGeneration(params: RunCanvasNodeParams): Promise<CanvasNodeRunResult> {
  const { board, nodeId, config, signal } = params;
  const node = board.nodes.find(candidate => candidate.id === nodeId);
  if (!node || (node.kind !== "note" && node.kind !== "table")) {
    throw new Error("Only note and table nodes can be generated.");
  }
  if (!params.instruction.trim()) throw new Error("Write an instruction for this node first.");
  if (signal?.aborted) throw abortError();
  const settings = resolveCanvasStreamSettings(config, params.modelRef);
  if (!settings.baseUrl || !settings.model) throw new Error("No model is configured for this canvas node.");

  const inputHash = computeCanvasNodeInputHash(board, nodeId);
  const collect = params.deps?.collectContext ?? collectUpstreamContext;
  const context = await collect(board, nodeId, { workspace: params.workspace });
  if (signal?.aborted) throw abortError();
  const stream = await loadStreamModule(params.deps);

  const effectiveMode: CanvasTableEditMode =
    node.kind === "table" && node.rows.length > 0 && node.editMode ? node.editMode : "replace";
  const messages: ChatMessage[] = [
    { role: "system", content: systemPromptFor(node, params.language, effectiveMode) },
    { role: "user", content: buildUserContent(node, params.instruction, context, effectiveMode) },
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
    onError: (error: Error) => { failure = error; },
  };
  const options = {
    ...(node.kind === "table" ? stream.resolveJsonObjectOutputOptions(settings) : {}),
    contextOwnership: "caller" as const,
  };
  let result: StreamResult;
  try {
    result = await stream.streamChatCompletion(messages, settings, callbacks, signal, [], undefined, options);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (signal?.aborted) throw abortError();
  if (failure) throw failure;
  const raw = (result.semanticContent?.trim() || result.content?.trim() || "");
  if (!raw) throw new Error("The model returned no content.");
  const base = { nodeId, unavailable: context.unavailable, imageCount: context.images.length, inputHash };
  if (node.kind === "note") {
    return { ...base, kind: "note", text: raw, markdown: raw };
  }
  const parsed = applyTableAiOutput(node, raw, effectiveMode);
  return { ...base, kind: "table", text: raw, title: parsed.title, columns: parsed.columns, rows: parsed.rows };
}

export type CanvasNodePatch = Partial<CanvasNoteNode> | Partial<CanvasTableNode>;

/** Converts a run result into the patch to apply onto the node (clears lastError). */
export function canvasRunResultToPatch(result: CanvasNodeRunResult, node?: CanvasNode, now = Date.now()): CanvasNodePatch {
  const hashPatch = result.inputHash !== undefined ? { lastInputHash: result.inputHash } : {};
  if (result.kind === "note") {
    return { markdown: result.markdown ?? result.text, ...hashPatch, lastRunAt: now, lastError: undefined };
  }
  const retitle = result.title && (!node || !node.title.trim() || node.title === "Table");
  return {
    columns: result.columns,
    rows: result.rows,
    ...(retitle ? { title: result.title } : {}),
    ...hashPatch,
    lastRunAt: now,
    lastError: undefined,
  };
}

export type CanvasNodeRunStatus = "running" | "done" | "error" | "skipped";

export interface RunCanvasCascadeParams {
  getBoard: () => CanvasBoard;
  applyNodeUpdate: (nodeId: string, patch: CanvasNodePatch) => void;
  startNodeId: string;
  includeSelf?: boolean;
  staleOnly?: boolean;
  config: AppConfig;
  workspace?: string;
  language: "zh" | "en";
  signal?: AbortSignal;
  onNodeStatus?: (nodeId: string, status: CanvasNodeRunStatus, detail?: string) => void;
  onNodeStreamText?: (nodeId: string, text: string) => void;
  deps?: CanvasRunnerDeps & { runNode?: typeof runCanvasNodeGeneration };
}

/**
 * Runs downstream table/note nodes in topological order. Nodes with an empty
 * `prompt` are treated as manual content and skipped. Stops at the first failure.
 */
export async function runCanvasCascade(
  params: RunCanvasCascadeParams,
): Promise<{ completed: string[]; skipped: string[]; failed?: { nodeId: string; error: string } }> {
  const completed: string[] = [];
  const skipped: string[] = [];
  const runNode = params.deps?.runNode ?? runCanvasNodeGeneration;
  const plan = planDownstreamExecution(params.getBoard(), params.startNodeId, params.includeSelf ?? false);
  for (const nodeId of plan) {
    if (params.signal?.aborted) return { completed, skipped, failed: { nodeId, error: "cancelled" } };
    const board = params.getBoard();
    const node = board.nodes.find(candidate => candidate.id === nodeId);
    if (!node || (node.kind !== "note" && node.kind !== "table")) continue;
    const instruction = node.prompt?.trim() ?? "";
    if (!instruction) {
      skipped.push(nodeId);
      params.onNodeStatus?.(nodeId, "skipped", "no prompt");
      continue;
    }
    const isExplicitStart = nodeId === params.startNodeId && Boolean(params.includeSelf);
    if (params.staleOnly && !isExplicitStart && typeof node.lastRunAt === "number" && !isCanvasNodeStale(board, nodeId)) {
      skipped.push(nodeId);
      params.onNodeStatus?.(nodeId, "skipped", "up to date");
      continue;
    }
    params.onNodeStatus?.(nodeId, "running");
    try {
      const result = await runNode({
        board,
        nodeId,
        instruction,
        modelRef: node.modelRef,
        config: params.config,
        workspace: params.workspace,
        language: params.language,
        signal: params.signal,
        onStreamText: text => params.onNodeStreamText?.(nodeId, text),
        deps: params.deps,
      });
      params.applyNodeUpdate(nodeId, canvasRunResultToPatch(result, node));
      completed.push(nodeId);
      params.onNodeStatus?.(nodeId, "done");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!params.signal?.aborted) params.applyNodeUpdate(nodeId, { lastError: message });
      params.onNodeStatus?.(nodeId, "error", message);
      return { completed, skipped, failed: { nodeId, error: message } };
    }
  }
  return { completed, skipped };
}
