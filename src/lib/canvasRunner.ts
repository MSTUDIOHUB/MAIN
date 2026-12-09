import type { AppConfig } from "./appTypes";
import type {
  CanvasBoard,
  CanvasNode,
  CanvasNoteNode,
  CanvasTableColumn,
  CanvasTableNode,
  CanvasTableRow,
  CanvasWebGameNode,
} from "./canvasBoard";
import {
  collectUpstreamContext,
  planDownstreamExecution,
  type CanvasUpstreamContext,
  type CanvasUpstreamSource,
} from "./canvasGraph";
import { parseAiTableOutput, tableToJson } from "./canvasTable";
import { extractWebGameHtml } from "./canvasWebGameBridge";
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
  kind: "note" | "table" | "webgame";
  /** Final note Markdown, table JSON text, or extracted WebGame HTML. */
  text: string;
  markdown?: string;
  html?: string;
  rawText?: string;
  upstreamSources?: CanvasUpstreamSource[];
  title?: string;
  columns?: CanvasTableColumn[];
  rows?: CanvasTableRow[];
  unavailable: string[];
  imageCount: number;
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

type RunnableCanvasNode = CanvasNoteNode | CanvasTableNode | CanvasWebGameNode;

function systemPromptFor(node: RunnableCanvasNode, language: "zh" | "en"): string {
  const respond = language === "zh" ? "Respond in Simplified Chinese unless the instruction says otherwise." : "Respond in English unless the instruction says otherwise.";
  if (node.kind === "table") {
    return [
      "You fill a data table on a canvas. Use the upstream context as ground truth; never invent facts it does not support, and leave a cell empty when unknown.",
      'Return exactly one JSON object and nothing else (no prose, no code fences): {"title": string, "columns": [string, ...], "rows": [[string, ...], ...]}.',
      "Every row must have exactly as many cells as columns; all cell values are strings.",
      respond,
    ].join("\n");
  }
  if (node.kind === "webgame") {
    const frameworkHint = node.framework && node.framework !== "html5"
      ? `Target framework: ${node.framework}.`
      : "Build a zero-dependency HTML5 Canvas game with inline CSS and JavaScript.";
    return [
      "You generate a complete, responsive, self-contained HTML5 game for a canvas node.",
      frameworkHint,
      "Read linked upstream tables and image assets from `window.__CANVAS_DATA__?.tables` (or `window.__CANVAS_DATA__?.tableList`) and `window.__CANVAS_DATA__?.assets`.",
      "Subscribe to live upstream edits via `window.onCanvasDataUpdate?.((data) => { ... })` so data updates apply immediately without reloading.",
      "Render a clean full-viewport layout with responsive sizing, keyboard/pointer controls, and a crisp HUD.",
      "Return only the complete HTML5 document (`<!DOCTYPE html>...</html>`), with no surrounding prose.",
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
): ChatMessage["content"] {
  const parts = [`## Instruction\n${instruction.trim()}`];
  if (node.kind === "webgame" && node.framework) {
    parts.push(`## Target framework\n${node.framework}`);
  }
  if (context.promptSection) parts.push(context.promptSection);
  if (context.unavailable.length) parts.push(`## Unavailable references\n${context.unavailable.map(item => `- ${item}`).join("\n")}`);
  const existing = node.kind === "table"
    ? (node.rows.length ? tableToJson(node) : "")
    : node.kind === "webgame"
      ? node.html.trim()
      : node.markdown.trim();
  if (existing) {
    const clipped = existing.length > EXISTING_CONTENT_CHARS ? `${existing.slice(0, EXISTING_CONTENT_CHARS)}\n…[truncated]` : existing;
    parts.push(`## Current content of "${node.title}" (revise or replace as the instruction requires)\n${clipped}`);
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
  if (!node || (node.kind !== "note" && node.kind !== "table" && node.kind !== "webgame")) {
    throw new Error("Only note, table, and webgame nodes can be generated.");
  }
  if (!params.instruction.trim()) throw new Error("Write an instruction for this node first.");
  if (signal?.aborted) throw abortError();
  const settings = resolveCanvasStreamSettings(config, params.modelRef);
  if (!settings.baseUrl || !settings.model) throw new Error("No model is configured for this canvas node.");

  const collect = params.deps?.collectContext ?? collectUpstreamContext;
  const context = await collect(board, nodeId, { workspace: params.workspace });
  if (signal?.aborted) throw abortError();
  const stream = await loadStreamModule(params.deps);

  const messages: ChatMessage[] = [
    { role: "system", content: systemPromptFor(node, params.language) },
    { role: "user", content: buildUserContent(node, params.instruction, context) },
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
  const base = { nodeId, unavailable: context.unavailable, imageCount: context.images.length };
  if (node.kind === "note") {
    return { ...base, kind: "note", text: raw, markdown: raw };
  }
  if (node.kind === "webgame") {
    const html = extractWebGameHtml(raw);
    const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const parsedTitle = titleMatch?.[1]?.replace(/\s+/g, " ").trim();
    const title = parsedTitle && parsedTitle !== "Web Game" ? parsedTitle : undefined;
    return {
      ...base,
      kind: "webgame",
      text: html,
      html,
      title,
      upstreamSources: context.sources,
      rawText: raw,
    };
  }
  const parsed = parseAiTableOutput(raw, node);
  return { ...base, kind: "table", text: raw, title: parsed.title, columns: parsed.columns, rows: parsed.rows };
}

export type CanvasNodePatch = Partial<CanvasNoteNode> | Partial<CanvasTableNode> | Partial<CanvasWebGameNode>;

/** Converts a run result into the patch to apply onto the node (clears lastError). */
export function canvasRunResultToPatch(result: CanvasNodeRunResult, node?: CanvasNode, now = Date.now()): CanvasNodePatch {
  if (result.kind === "note") return { markdown: result.markdown ?? result.text, lastRunAt: now, lastError: undefined };
  if (result.kind === "webgame") {
    const retitle = result.title && (!node || !node.title.trim() || node.title === "Web Game");
    return {
      html: result.html ?? result.text,
      ...(retitle ? { title: result.title } : {}),
      lastRunAt: now,
      lastError: undefined,
    };
  }
  const retitle = result.title && (!node || !node.title.trim() || node.title === "Table");
  return {
    columns: result.columns,
    rows: result.rows,
    ...(retitle ? { title: result.title } : {}),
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
  config: AppConfig;
  workspace?: string;
  language: "zh" | "en";
  signal?: AbortSignal;
  onNodeStatus?: (nodeId: string, status: CanvasNodeRunStatus, detail?: string) => void;
  onNodeStreamText?: (nodeId: string, text: string) => void;
  deps?: CanvasRunnerDeps & { runNode?: typeof runCanvasNodeGeneration };
}

/**
 * Runs downstream table/note/webgame nodes in topological order. Nodes with an empty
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
    if (!node || (node.kind !== "note" && node.kind !== "table" && node.kind !== "webgame")) continue;
    const instruction = node.prompt?.trim() ?? "";
    if (!instruction) {
      skipped.push(nodeId);
      params.onNodeStatus?.(nodeId, "skipped", "no prompt");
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
