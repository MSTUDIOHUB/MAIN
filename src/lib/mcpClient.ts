// lib/mcpClient.ts
// MCP (Model Context Protocol) HTTP Client — Streamable HTTP transport.
// Implements tool discovery (tools/list) and tool execution (tools/call)
// with session initialization compatible with Unity MCP / OpenCode style flows.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";

export interface MCPServer {
  name: string;
  type: "http" | "stdio";
  url: string;
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  presetId?: string;
  approvedCommandDigest?: string;
}

export interface StdioMcpProbeResult {
  executable: string;
  found: boolean;
  resolvedPath?: string | null;
}

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: any;
  /**
   * MAIN-owned discovery identity. MCP servers never author this field.
   * Keeping the remote name and server identity on the discovered value lets
   * the ToolCatalog resolve duplicate bare names without relying on discovery
   * completion order.
   */
  _mainMcpOrigin?: MCPToolOrigin;
}

export interface MCPToolOrigin {
  serverName: string;
  serverUrl: string;
  remoteName: string;
  connector?: "unity" | "unity_official";
}

export interface UnityMcpWorkspaceBinding {
  readonly serverUrl: string;
  readonly projectHash: string;
  readonly instanceId: string;
  readonly editorVersion: string;
}

export function getMcpToolOrigin(tool: MCPTool): MCPToolOrigin | undefined {
  const origin = tool._mainMcpOrigin;
  if (!origin?.serverUrl || !origin.remoteName) return undefined;
  return origin;
}

export function getMcpToolServerUrl(
  tool: MCPTool,
  fallbackMap?: Record<string, string>,
): string | undefined {
  return getMcpToolOrigin(tool)?.serverUrl || fallbackMap?.[tool.name];
}

export function getMcpToolRemoteName(tool: MCPTool): string {
  return getMcpToolOrigin(tool)?.remoteName || tool.name;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | null;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

interface ProxyDetailedResponse {
  status: number;
  ok: boolean;
  body: string;
  contentType?: string;
  headers?: Record<string, string>;
}

interface McpSessionState {
  sessionId?: string;
  initialized: boolean;
  protocolVersion: string;
  serverName?: string;
  initializing?: Promise<void>;
}

type InvokeFn = <T = any>(command: string, args?: Record<string, unknown>) => Promise<T>;

const MCP_ACCEPT_HEADER = "application/json, text/event-stream";
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_SESSION_HEADER = "mcp-session-id";
const UNITY_EDIT_TOOL_NAMES = new Set(["apply_text_edits", "script_apply_edits"]);

export type MCPDiagnosticCategory =
  | "ok"
  | "unreachable"
  | "route_mismatch"
  | "header_mismatch"
  | "rpc_error"
  | "empty_tools"
  | "http_error"
  | "invalid_response";

export interface MCPDiagnostic {
  category: MCPDiagnosticCategory;
  message: string;
  status?: number;
  statusText?: string;
  responseSnippet?: string;
}

export interface MCPServerTestResult extends MCPDiagnostic {
  serverName: string;
  url: string;
  toolCount: number;
  ok: boolean;
}

export type MCPServerConnectionState = "connected" | "failed" | "disabled";

export interface MCPServerStatusSnapshot {
  serverName: string;
  url: string;
  enabled: boolean;
  status: MCPServerConnectionState;
  toolCount: number;
  category?: MCPDiagnosticCategory;
  message?: string;
  httpStatus?: number;
  cached?: boolean;
}

export interface DiscoverAllMcpToolsOptions {
  forceRefresh?: boolean;
  useFailureBackoff?: boolean;
  failureBackoffMs?: number;
  nowMs?: number;
  logFailures?: boolean;
}

class MCPRequestError extends Error {
  readonly category: Exclude<MCPDiagnosticCategory, "ok" | "empty_tools">;
  readonly url: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly responseSnippet?: string;
  readonly sessionId?: string;

  constructor(params: {
    category: Exclude<MCPDiagnosticCategory, "ok" | "empty_tools">;
    message: string;
    url: string;
    status?: number;
    statusText?: string;
    responseSnippet?: string;
    sessionId?: string;
  }) {
    super(params.message);
    this.name = "MCPRequestError";
    this.category = params.category;
    this.url = params.url;
    this.status = params.status;
    this.statusText = params.statusText;
    this.responseSnippet = params.responseSnippet;
    this.sessionId = params.sessionId;
  }
}

let rpcIdCounter = 0;
let invoke: InvokeFn | null = tauriInvoke;
const mcpSessions = new Map<string, McpSessionState>();
const MCP_DISCOVERY_FAILURE_BACKOFF_MS = 60_000;
const MCP_DISCOVERY_FAILURE_BACKOFF_CATEGORIES = new Set<MCPDiagnosticCategory>([
  "unreachable",
  "invalid_response",
]);
const mcpDiscoveryFailureCache = new Map<string, { snapshot: MCPServerStatusSnapshot; expiresAt: number }>();
const stdioServerRegistry = new Map<string, MCPServer>();

const STDIO_DIGEST_SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const STDIO_DIGEST_SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const bitLength = bytes.length * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const state: number[] = [...STDIO_DIGEST_SHA256_INIT];
  const schedule = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) schedule[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const p15 = schedule[i - 15]!;
      const p2 = schedule[i - 2]!;
      const s0 = rotr32(p15, 7) ^ rotr32(p15, 18) ^ (p15 >>> 3);
      const s1 = rotr32(p2, 17) ^ rotr32(p2, 19) ^ (p2 >>> 10);
      schedule[i] = (schedule[i - 16]! + s0 + schedule[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e!, 6) ^ rotr32(e!, 11) ^ rotr32(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (h! + s1 + ch + STDIO_DIGEST_SHA256_K[i]! + schedule[i]!) >>> 0;
      const s0 = rotr32(a!, 2) ^ rotr32(a!, 13) ^ rotr32(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d! + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0]! + a!) >>> 0;
    state[1] = (state[1]! + b!) >>> 0;
    state[2] = (state[2]! + c!) >>> 0;
    state[3] = (state[3]! + d!) >>> 0;
    state[4] = (state[4]! + e!) >>> 0;
    state[5] = (state[5]! + f!) >>> 0;
    state[6] = (state[6]! + g!) >>> 0;
    state[7] = (state[7]! + h!) >>> 0;
  }
  return state.map((word) => word.toString(16).padStart(8, "0")).join("");
}

export function stdioServerUrl(name: string): string {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "server";
  return `stdio:${slug}`;
}

export function computeStdioCommandDigest(
  server: Pick<MCPServer, "command" | "args" | "env" | "cwd">,
): string {
  const command = String(server.command || "").trim();
  const args = Array.isArray(server.args) ? server.args.map((arg) => String(arg ?? "")) : [];
  const envEntries = server.env && typeof server.env === "object"
    ? Object.entries(server.env)
        .map(([key, value]) => [String(key), String(value ?? "")] as const)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    : [];
  const cwd = String(server.cwd || "").trim();
  return sha256HexSync(JSON.stringify({ command, args, env: envEntries, cwd }));
}

export function isStdioServerApproved(server: MCPServer): boolean {
  if (server.type !== "stdio") return false;
  if (!String(server.command || "").trim()) return false;
  const approvedDigest = String(server.approvedCommandDigest || "").trim();
  if (!approvedDigest) return false;
  return approvedDigest === computeStdioCommandDigest(server);
}

function isGenericStdioServer(server: MCPServer): boolean {
  return server.type === "stdio" && server.url !== "stdio:unity-official-mcp";
}

function normalizeStdioRegistryEntry(server: MCPServer): MCPServer {
  const name = String(server.name || "").trim();
  const url = String(server.url || "").trim() || stdioServerUrl(name);
  return { ...server, name, url, type: "stdio" };
}

export function registerStdioMcpServers(servers: readonly MCPServer[]): void {
  stdioServerRegistry.clear();
  for (const server of servers) {
    if (!server || !isGenericStdioServer(server)) continue;
    const entry = normalizeStdioRegistryEntry(server);
    if (!entry.name || !entry.url || entry.url === "stdio:unity-official-mcp") continue;
    stdioServerRegistry.set(entry.url, entry);
  }
}

let toolServerMap: Record<string, string> = {};

export function setMcpToolServerMap(map: Record<string, string>): void {
  toolServerMap = { ...map };
}

export function getMcpToolServerMap(): Record<string, string> {
  return toolServerMap;
}

export function isMcpTool(name: string): boolean {
  return name in toolServerMap;
}

export function getMcpServerUrl(toolName: string): string | undefined {
  return toolServerMap[toolName];
}

export function __setMcpInvokeForTests(replacement: InvokeFn | null): void {
  invoke = replacement;
}

export function __clearMcpDiscoveryFailureCacheForTests(): void {
  mcpDiscoveryFailureCache.clear();
  mcpSessions.clear();
  stdioServerRegistry.clear();
  rpcIdCounter = 0;
}

function getMcpDiscoveryFailureCacheKey(server: MCPServer): string {
  if (isGenericStdioServer(server)) {
    const url = server.url || stdioServerUrl(server.name);
    return `${server.name}\u0000${url}\u0000${computeStdioCommandDigest(server)}\u0000${server.approvedCommandDigest || ""}`;
  }
  return `${server.name}\u0000${server.url}`;
}

function cloneMcpStatusSnapshot(snapshot: MCPServerStatusSnapshot, cached: boolean): MCPServerStatusSnapshot {
  return { ...snapshot, cached };
}

function getCachedMcpDiscoveryFailure(
  server: MCPServer,
  options: DiscoverAllMcpToolsOptions,
): MCPServerStatusSnapshot | null {
  if (options.forceRefresh === true || options.useFailureBackoff === false) return null;
  const key = getMcpDiscoveryFailureCacheKey(server);
  const entry = mcpDiscoveryFailureCache.get(key);
  const now = options.nowMs ?? Date.now();
  if (!entry || entry.expiresAt <= now) {
    if (entry) mcpDiscoveryFailureCache.delete(key);
    return null;
  }
  return cloneMcpStatusSnapshot(entry.snapshot, true);
}

function rememberMcpDiscoveryFailure(
  server: MCPServer,
  snapshot: MCPServerStatusSnapshot,
  options: DiscoverAllMcpToolsOptions,
): void {
  if (options.useFailureBackoff === false) return;
  const key = getMcpDiscoveryFailureCacheKey(server);
  if (!snapshot.category || !MCP_DISCOVERY_FAILURE_BACKOFF_CATEGORIES.has(snapshot.category)) {
    mcpDiscoveryFailureCache.delete(key);
    return;
  }
  const ttl = Math.max(0, options.failureBackoffMs ?? MCP_DISCOVERY_FAILURE_BACKOFF_MS);
  if (ttl <= 0) return;
  mcpDiscoveryFailureCache.set(key, {
    snapshot: cloneMcpStatusSnapshot(snapshot, false),
    expiresAt: (options.nowMs ?? Date.now()) + ttl,
  });
}

function getSession(url: string): McpSessionState {
  const existing = mcpSessions.get(url);
  if (existing) return existing;
  const created: McpSessionState = {
    initialized: false,
    protocolVersion: MCP_PROTOCOL_VERSION,
  };
  mcpSessions.set(url, created);
  return created;
}

function resetSession(url: string): void {
  mcpSessions.set(url, {
    initialized: false,
    protocolVersion: MCP_PROTOCOL_VERSION,
  });
}

function getResponseSnippet(text: string): string | undefined {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.slice(0, 260);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isUnityEditEmptyResult(toolName: string, result: unknown): boolean {
  if (!UNITY_EDIT_TOOL_NAMES.has(toolName)) return false;
  if (isPlainObject(result) && Object.keys(result).length === 0) return true;
  if (!isPlainObject(result)) return false;
  const content = result.content;
  if (!Array.isArray(content)) return false;
  if (content.length === 0) return true;
  const merged = content
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (isPlainObject(entry) && typeof entry.text === "string") return entry.text;
      return JSON.stringify(entry ?? "");
    })
    .join("")
    .trim();
  return merged.length === 0;
}

function extractSessionId(headers?: Record<string, string>): string | undefined {
  if (!headers) return undefined;
  return headers[MCP_SESSION_HEADER] || headers["Mcp-Session-Id"] || headers["MCP-Session-Id"];
}

function isMatchingRpcResponse(
  response: JsonRpcResponse | null,
  requestId: number | undefined,
  allowUncorrelatedError: boolean,
): boolean {
  if (!response || typeof response !== "object") return false;
  if (requestId === undefined) return true;
  if (response.id === requestId && ("result" in response || "error" in response)) return true;
  return allowUncorrelatedError && response.id == null && !!response.error;
}

function parseSseJsonRpc(
  body: string,
  requestId: number | undefined,
  allowUncorrelatedError: boolean,
): JsonRpcResponse | null {
  const payloads: string[] = [];
  const dataLines: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
      continue;
    }
    if (!line.trim() && dataLines.length > 0) {
      payloads.push(dataLines.join("\n"));
      dataLines.length = 0;
    }
  }
  if (dataLines.length > 0) payloads.push(dataLines.join("\n"));

  let uncorrelatedError: JsonRpcResponse | null = null;
  for (const payload of payloads) {
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      // A server may log progress before sending the response and may
      // interleave frames for other requests. Only this request settles it.
      if (isMatchingRpcResponse(parsed, requestId, false)) return parsed;
      if (isMatchingRpcResponse(parsed, requestId, allowUncorrelatedError)) uncorrelatedError = parsed;
    } catch {
      // ignore invalid chunk
    }
  }
  return uncorrelatedError;
}

function parseJsonRpcBody(
  body: string,
  contentType: string | undefined,
  requestId: number | undefined,
  allowUncorrelatedError: boolean,
): JsonRpcResponse | null {
  const text = String(body || "").trim();
  if (!text) return null;
  const normalizedType = String(contentType || "").toLowerCase();

  if (normalizedType.includes("text/event-stream") || text.startsWith("event:") || text.includes("\ndata:")) {
    return parseSseJsonRpc(text, requestId, allowUncorrelatedError);
  }

  try {
    const parsed = JSON.parse(text) as JsonRpcResponse;
    return isMatchingRpcResponse(parsed, requestId, allowUncorrelatedError) ? parsed : null;
  } catch {
    return null;
  }
}

function categorizeHttpStatus(status: number): Exclude<MCPDiagnosticCategory, "ok" | "empty_tools"> {
  if (status === 404 || status === 405) return "route_mismatch";
  if (status === 406) return "header_mismatch";
  return "http_error";
}

function buildHttpErrorMessage(
  category: Exclude<MCPDiagnosticCategory, "ok" | "empty_tools">,
  status: number,
  responseSnippet?: string,
): string {
  if (category === "route_mismatch") {
    return `HTTP ${status}. MCP route mismatch; check whether the URL should include "/mcp".`;
  }
  if (category === "header_mismatch") {
    return `HTTP ${status}. MCP server requires Accept: ${MCP_ACCEPT_HEADER}.`;
  }
  if (status === 400 && /missing session id/i.test(String(responseSnippet || ""))) {
    return `HTTP ${status}. MCP session is required; the client needs to initialize and reuse mcp-session-id.`;
  }
  return `HTTP ${status}.`;
}

async function requestViaRustProxy(
  url: string,
  method: "GET" | "POST" | "DELETE",
  headers: Record<string, string>,
  body?: string,
): Promise<ProxyDetailedResponse> {
  if (!invoke) {
    throw new MCPRequestError({
      category: "unreachable",
      message: "Rust HTTP proxy unavailable in current runtime.",
      url,
    });
  }

  try {
    return await invoke<ProxyDetailedResponse>("proxy_request_detailed", {
      url,
      method,
      headers,
      body: body ?? null,
    });
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : String(err);
    throw new MCPRequestError({
      category: "unreachable",
      message: `Unable to reach MCP server (${url}). ${reason}`,
      url,
    });
  }
}

async function sendJsonRpcRequest(
  url: string,
  request: JsonRpcRequest,
  session: McpSessionState,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    Accept: MCP_ACCEPT_HEADER,
    "Content-Type": "application/json",
  };
  if (session.sessionId) headers[MCP_SESSION_HEADER] = session.sessionId;
  if (session.protocolVersion) headers["mcp-protocol-version"] = session.protocolVersion;

  const response = await requestViaRustProxy(url, "POST", headers, JSON.stringify(request));
  const sessionIdFromHeader = extractSessionId(response.headers);
  if (sessionIdFromHeader) session.sessionId = sessionIdFromHeader;

  const snippet = getResponseSnippet(response.body);
  const json = parseJsonRpcBody(response.body, response.contentType, request.id, !response.ok);

  if (!response.ok) {
    if (json?.error) {
      throw new MCPRequestError({
        category: "rpc_error",
        message: `MCP error [${json.error.code}] ${json.error.message}`,
        url,
        status: response.status,
        statusText: `HTTP ${response.status}`,
        responseSnippet: snippet,
        sessionId: sessionIdFromHeader,
      });
    }
    const category = categorizeHttpStatus(response.status);
    throw new MCPRequestError({
      category,
      message: buildHttpErrorMessage(category, response.status, snippet),
      url,
      status: response.status,
      statusText: `HTTP ${response.status}`,
      responseSnippet: snippet,
      sessionId: sessionIdFromHeader,
    });
  }

  if (!json || typeof json !== "object") {
    throw new MCPRequestError({
      category: "invalid_response",
      message: "MCP server returned a non-JSON response.",
      url,
      status: response.status,
      statusText: `HTTP ${response.status}`,
      responseSnippet: snippet,
      sessionId: sessionIdFromHeader,
    });
  }

  if (json.error) {
    throw new MCPRequestError({
      category: "rpc_error",
      message: `MCP error [${json.error.code}] ${json.error.message}`,
      url,
      status: response.status,
      statusText: `HTTP ${response.status}`,
      responseSnippet: snippet,
      sessionId: sessionIdFromHeader,
    });
  }

  return json;
}

function shouldRecoverSession(err: unknown): boolean {
  if (!(err instanceof MCPRequestError)) return false;
  if (err.category !== "rpc_error" && err.category !== "http_error") return false;
  const msg = (err.message || "").toLowerCase();
  return msg.includes("missing session") || msg.includes("unknown session") || msg.includes("invalid session");
}

function isMcpDispatchAbortOrRevokedError(err: unknown): boolean {
  if (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") {
    return true;
  }
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError" || /\baborted\b/i.test(err.message)) return true;
  return /^(?:MCP_TOOL_REVOKED|UNITY_OFFICIAL_MCP_DISABLED|MCP_UNITY_CHECK_DEADLINE|MCP_UNITY_WORKSPACE_SCOPE_MISMATCH|MCP_STDIO_APPROVAL_REQUIRED)\b/.test(
    err.message,
  );
}

function createMcpDispatchGate(assertDispatchAllowed?: () => void) {
  let gateFailure: unknown = null;
  let failed = false;
  const check = assertDispatchAllowed
    ? () => {
        try {
          assertDispatchAllowed();
        } catch (err) {
          failed = true;
          gateFailure = err;
          throw err;
        }
      }
    : undefined;
  return {
    check,
    isGateError: (err: unknown) =>
      (failed && err === gateFailure) || isMcpDispatchAbortOrRevokedError(err),
  };
}

async function ensureMcpInitialized(
  server: MCPServer,
  session: McpSessionState,
  assertDispatchAllowed?: () => void,
): Promise<void> {
  if (session.initializing) {
    await session.initializing;
    assertDispatchAllowed?.();
    return;
  }
  if (session.initialized) {
    assertDispatchAllowed?.();
    return;
  }
  assertDispatchAllowed?.();
  const initializing = initializeMcpSession(server, session, assertDispatchAllowed);
  session.initializing = initializing;
  try { await initializing; }
  finally { if (session.initializing === initializing) delete session.initializing; }
}

async function initializeMcpSession(
  server: MCPServer,
  session: McpSessionState,
  assertDispatchAllowed?: () => void,
): Promise<void> {
  const initializeRequest: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: ++rpcIdCounter,
    method: "initialize",
    params: {
      protocolVersion: session.protocolVersion || MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: "MAIN",
        version: "1.6.1",
      },
    },
  };

  const runInitialize = async () => {
    assertDispatchAllowed?.();
    return sendJsonRpcRequest(server.url, initializeRequest, session);
  };

  let initialized = false;
  try {
    const initJson = await runInitialize();
    session.serverName = String(initJson.result?.serverInfo?.name || "");
    const protocolVersion = String(initJson.result?.protocolVersion || "").trim();
    if (protocolVersion) session.protocolVersion = protocolVersion;
    initialized = true;
  } catch (err) {
    if (isMcpDispatchAbortOrRevokedError(err)) throw err;
    if (err instanceof MCPRequestError && err.sessionId && !session.sessionId) {
      session.sessionId = err.sessionId;
      const initJson = await runInitialize();
      session.serverName = String(initJson.result?.serverInfo?.name || "");
      const protocolVersion = String(initJson.result?.protocolVersion || "").trim();
      if (protocolVersion) session.protocolVersion = protocolVersion;
      initialized = true;
    } else {
      throw err;
    }
  }

  if (!initialized) return;
  session.initialized = true;

  // Best-effort notification for streamable MCP initialization lifecycle.
  try {
    assertDispatchAllowed?.();
    await sendJsonRpcRequest(server.url, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, session);
  } catch (err) {
    if (isMcpDispatchAbortOrRevokedError(err)) throw err;
    // Some servers ignore or reject this notification; discovery can still proceed.
  }
}

function toMcpDiagnostic(err: unknown): MCPDiagnostic {
  if (err instanceof MCPRequestError) {
    return {
      category: err.category,
      message: err.message,
      status: err.status,
      statusText: err.statusText,
      responseSnippet: err.responseSnippet,
    };
  }
  return {
    category: "invalid_response",
    message: err instanceof Error ? err.message : String(err),
  };
}

interface StdioMcpListResponse {
  serverName?: string | null;
  serverVersion?: string | null;
  tools?: MCPTool[];
}

function toStdioMcpConfig(server: MCPServer) {
  const cwd = String(server.cwd || "").trim();
  return {
    name: String(server.name || "").trim(),
    command: String(server.command || "").trim(),
    args: Array.isArray(server.args) ? server.args.map((arg) => String(arg ?? "")) : [],
    env: server.env && typeof server.env === "object" ? { ...server.env } : {},
    cwd: cwd || null,
  };
}

function normalizeDiscoveredStdioTools(rawTools: unknown): MCPTool[] {
  if (!Array.isArray(rawTools)) return [];
  return rawTools
    .filter((tool): tool is Record<string, unknown> => isPlainObject(tool) && typeof tool.name === "string" && tool.name.trim().length > 0)
    .map((tool) => ({
      ...tool,
      name: String(tool.name).trim(),
      description: typeof tool.description === "string" ? tool.description : "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
}

function toStdioInvokeError(err: unknown, url: string): MCPRequestError {
  if (err instanceof MCPRequestError) return err;
  const message = err instanceof Error && err.message ? err.message : String(err);
  const category: Exclude<MCPDiagnosticCategory, "ok" | "empty_tools"> =
    /MCP_STDIO_RPC_ERROR|JSON-RPC|rpc_error/i.test(message) ? "rpc_error" : "unreachable";
  return new MCPRequestError({ category, message, url });
}

async function invokeStdioListCommand(
  command: "mcp_stdio_list_tools" | "mcp_stdio_test_server",
  server: MCPServer,
): Promise<MCPTool[]> {
  const url = server.url || stdioServerUrl(server.name);
  if (!isStdioServerApproved(server)) {
    throw new MCPRequestError({
      category: "unreachable",
      message: "Requires explicit approval before launching local command.",
      url,
    });
  }
  if (!invoke) {
    throw new MCPRequestError({
      category: "unreachable",
      message: "Stdio MCP runner unavailable in current runtime.",
      url,
    });
  }
  try {
    const response = await invoke<StdioMcpListResponse | MCPTool[]>(command, {
      config: toStdioMcpConfig(server),
      approved: true,
    });
    const tools = Array.isArray(response) ? response : response?.tools;
    return normalizeDiscoveredStdioTools(tools);
  } catch (err) {
    throw toStdioInvokeError(err, url);
  }
}

export async function stopStdioMcpServer(name: string): Promise<boolean> {
  const trimmed = String(name || "").trim();
  if (!trimmed) return false;
  if (!invoke) return false;
  try {
    return Boolean(await invoke<boolean>("mcp_stdio_stop_server", { name: trimmed }));
  } catch {
    return false;
  }
}

export async function probeLocalExecutables(executables: string[]): Promise<StdioMcpProbeResult[]> {
  const normalized = Array.isArray(executables)
    ? executables.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  if (normalized.length === 0) return [];
  const fallback = (): StdioMcpProbeResult[] =>
    normalized.map((executable) => ({ executable, found: false, resolvedPath: null }));
  if (!invoke) return fallback();
  try {
    const response = await invoke<StdioMcpProbeResult[]>("mcp_probe_executables", {
      executables: normalized,
    });
    if (!Array.isArray(response)) return fallback();
    return response.map((item, index) => ({
      executable: String(item?.executable || normalized[index] || ""),
      found: Boolean(item?.found),
      resolvedPath: item?.resolvedPath ?? null,
    }));
  } catch {
    return fallback();
  }
}

export async function discoverMcpTools(server: MCPServer): Promise<MCPTool[]> {
  if (server.type === "stdio") {
    if (server.url === "stdio:unity-official-mcp") {
      throw new MCPRequestError({
        category: "unreachable",
        message: "Unity Official MCP uses dedicated workspace discovery.",
        url: server.url,
      });
    }
    return invokeStdioListCommand("mcp_stdio_list_tools", server);
  }

  const session = getSession(server.url);
  await ensureMcpInitialized(server, session);

  const request: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: ++rpcIdCounter,
    method: "tools/list",
    params: {},
  };

  try {
    const json = await sendJsonRpcRequest(server.url, request, session);
    return json.result?.tools ?? [];
  } catch (err) {
    if (shouldRecoverSession(err)) {
      resetSession(server.url);
      const refreshed = getSession(server.url);
      await ensureMcpInitialized(server, refreshed);
      const retried = await sendJsonRpcRequest(server.url, request, refreshed);
      return retried.result?.tools ?? [];
    }
    throw err;
  }
}

export async function testMcpServer(server: MCPServer): Promise<MCPServerTestResult> {
  const targetUrl = server.url || (server.type === "stdio" ? stdioServerUrl(server.name) : "");
  try {
    if (server.type === "stdio") {
      if (server.url === "stdio:unity-official-mcp") {
        return {
          serverName: server.name,
          url: targetUrl,
          ok: false,
          toolCount: 0,
          category: "unreachable",
          message: "Unity Official MCP uses dedicated workspace discovery.",
        };
      }
      if (!isStdioServerApproved(server)) {
        return {
          serverName: server.name,
          url: targetUrl,
          ok: false,
          toolCount: 0,
          category: "unreachable",
          message: "Requires explicit approval before launching local command.",
        };
      }
    }
    const tools = server.type === "stdio"
      ? await invokeStdioListCommand("mcp_stdio_test_server", server)
      : await discoverMcpTools(server);
    if (tools.length === 0) {
      return {
        serverName: server.name,
        url: targetUrl,
        ok: false,
        toolCount: 0,
        category: "empty_tools",
        message: "Connected to MCP server but no tools were returned.",
      };
    }
    return {
      serverName: server.name,
      url: targetUrl,
      ok: true,
      toolCount: tools.length,
      category: "ok",
      message: `Connected and discovered ${tools.length} tool(s).`,
    };
  } catch (err) {
    const diagnostic = toMcpDiagnostic(err);
    return {
      serverName: server.name,
      url: targetUrl,
      ok: false,
      toolCount: 0,
      ...diagnostic,
    };
  }
}

export async function discoverAllMcpTools(
  servers: MCPServer[],
  options: DiscoverAllMcpToolsOptions = {},
): Promise<{
  tools: MCPTool[];
  toolServerMap: Record<string, string>;
  serverStatuses: MCPServerStatusSnapshot[];
}> {
  const allTools: MCPTool[] = [];
  const map: Record<string, string> = {};
  const statusSnapshots: MCPServerStatusSnapshot[] = [];
  const targetServers = servers.filter((s) => s.type === "http" || isGenericStdioServer(s));
  const resolvedServerUrl = (server: MCPServer): string =>
    server.url || (isGenericStdioServer(server) ? stdioServerUrl(server.name) : "");
  const statusOrder = new Map(
    targetServers.map((server, index) => [`${server.name}\u0000${resolvedServerUrl(server)}`, index]),
  );

  const results = await Promise.allSettled(
    targetServers.map(async (rawServer) => {
      const serverUrl = resolvedServerUrl(rawServer);
      const server = isGenericStdioServer(rawServer)
        ? normalizeStdioRegistryEntry({ ...rawServer, url: serverUrl })
        : rawServer;
      if (isGenericStdioServer(server) && server.name && serverUrl && serverUrl !== "stdio:unity-official-mcp") {
        stdioServerRegistry.set(serverUrl, server);
      }

      if (server.enabled === false) {
        mcpDiscoveryFailureCache.delete(getMcpDiscoveryFailureCacheKey(server));
        statusSnapshots.push({
          serverName: server.name,
          url: serverUrl,
          enabled: false,
          status: "disabled",
          toolCount: 0,
          category: "ok",
          message: "Server is disabled in settings.",
        });
        return;
      }

      if (isGenericStdioServer(server) && !isStdioServerApproved(server)) {
        mcpDiscoveryFailureCache.delete(getMcpDiscoveryFailureCacheKey(server));
        statusSnapshots.push({
          serverName: server.name,
          url: serverUrl,
          enabled: true,
          status: "disabled",
          toolCount: 0,
          category: "ok",
          message: "Requires explicit approval before launching local command.",
        });
        return;
      }

      const cachedFailure = getCachedMcpDiscoveryFailure(server, options);
      if (cachedFailure) {
        statusSnapshots.push(cachedFailure);
        return;
      }
      try {
        const tools = await discoverMcpTools(server);
        mcpDiscoveryFailureCache.delete(getMcpDiscoveryFailureCacheKey(server));
        const isUnityHttp = server.type === "http" && getSession(serverUrl).serverName === "mcp-for-unity-server";
        for (const tool of tools) {
          allTools.push({
            ...tool,
            _mainMcpOrigin: {
              serverName: server.name,
              serverUrl,
              remoteName: tool.name,
              ...(isUnityHttp ? { connector: "unity" as const } : {}),
            },
          });
          map[tool.name] = serverUrl;
        }
        statusSnapshots.push({
          serverName: server.name,
          url: serverUrl,
          enabled: true,
          status: "connected",
          toolCount: tools.length,
          category: tools.length > 0 ? "ok" : "empty_tools",
          message: tools.length > 0
            ? `Connected and discovered ${tools.length} tool(s).`
            : "Connected to MCP server but no tools were returned.",
        });
      } catch (err) {
        const diagnostic = toMcpDiagnostic(err);
        const failureSnapshot: MCPServerStatusSnapshot = {
          serverName: server.name,
          url: serverUrl,
          enabled: true,
          status: "failed",
          toolCount: 0,
          category: diagnostic.category,
          message: diagnostic.message,
          httpStatus: diagnostic.status,
        };
        statusSnapshots.push(failureSnapshot);
        rememberMcpDiscoveryFailure(server, failureSnapshot, options);
        if (options.logFailures !== false) {
          console.warn("[MCP] Discovery diagnostics", {
            category: diagnostic.category,
            status: diagnostic.status,
          });
        }
      }
    }),
  );

  for (const r of results) {
    if (r.status === "rejected" && options.logFailures !== false) {
      const diagnostic = toMcpDiagnostic(r.reason);
      console.warn("[MCP] Unexpected rejection during discovery:", {
        category: diagnostic.category,
        status: diagnostic.status,
      });
    }
  }

  statusSnapshots.sort((a, b) => {
    const keyA = `${a.serverName}\u0000${a.url}`;
    const keyB = `${b.serverName}\u0000${b.url}`;
    return (statusOrder.get(keyA) ?? Number.MAX_SAFE_INTEGER) - (statusOrder.get(keyB) ?? Number.MAX_SAFE_INTEGER);
  });

  return { ...orderedMcpDiscovery(allTools, map), serverStatuses: statusSnapshots };
}

/** Merge same-name registrations by their MAIN-owned origins. A disabled or
 * replaced server must not hide a different server's copy of the same tool. */
export function orderedMcpDiscovery(allTools: MCPTool[], map: Record<string, string>) {
  allTools.sort((left, right) => {
    const leftOrigin = getMcpToolOrigin(left);
    const rightOrigin = getMcpToolOrigin(right);
    const leftKey = `${leftOrigin?.serverName || ""}\u0000${leftOrigin?.serverUrl || ""}\u0000${leftOrigin?.remoteName || left.name}`;
    const rightKey = `${rightOrigin?.serverName || ""}\u0000${rightOrigin?.serverUrl || ""}\u0000${rightOrigin?.remoteName || right.name}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  // Preserve the legacy bare-name map for callers that have not adopted the
  // ToolCatalog yet, but make its fallback winner deterministic. The catalog
  // retains every registration and never uses this lossy map for conflicts.
  const deterministicToolServerMap: Record<string, string> = {};
  for (const tool of allTools) {
    const serverUrl = getMcpToolServerUrl(tool, map);
    if (serverUrl && !(tool.name in deterministicToolServerMap)) {
      deterministicToolServerMap[tool.name] = serverUrl;
    }
  }

  return { tools: allTools, toolServerMap: deterministicToolServerMap };
}

const mcpToolCalls = new Map<string, Promise<unknown>>();

async function unityMcpInstances(url: string, session: McpSessionState): Promise<Array<Record<string, unknown>>> {
  if (session.serverName !== "mcp-for-unity-server") return [];
  const response = await sendJsonRpcRequest(url, {
    jsonrpc: "2.0", id: ++rpcIdCounter, method: "resources/read",
    params: { uri: "mcpforunity://instances" },
  }, session);
  const data = JSON.parse(response.result?.contents?.[0]?.text || "{}");
  return data.success === true && Array.isArray(data.instances) ? data.instances : [];
}

export async function bindUnityMcpWorkspace(input: {
  serverUrl: string;
  canonicalWorkspace: string;
  editorVersion: string;
}): Promise<UnityMcpWorkspaceBinding | null> {
  const root = input.canonicalWorkspace.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!root || !input.editorVersion || !globalThis.crypto?.subtle) return null;
  // MCP for Unity uses the SHA-1 of Application.dataPath, truncated to
  // 16 hex characters, as the HTTP project's routing identity.
  const bytes = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${root}/Assets`));
  const projectHash = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("").slice(0, 16);
  const session = getSession(input.serverUrl);
  const matches = (await unityMcpInstances(input.serverUrl, session)).filter(instance =>
    instance.hash === projectHash && instance.unity_version === input.editorVersion &&
    typeof instance.id === "string" && instance.id.endsWith(`@${projectHash}`));
  return matches.length === 1
    ? { serverUrl: input.serverUrl, projectHash, instanceId: String(matches[0]!.id), editorVersion: input.editorVersion }
    : null;
}

async function selectUnityMcpWorkspace(
  binding: UnityMcpWorkspaceBinding,
  session: McpSessionState,
  assertDispatchAllowed?: () => void,
) {
  assertDispatchAllowed?.();
  const instances = await unityMcpInstances(binding.serverUrl, session);
  const matches = instances.filter(instance =>
    instance.hash === binding.projectHash && instance.id === binding.instanceId &&
    instance.unity_version === binding.editorVersion);
  if (matches.length !== 1) throw new Error("MCP_UNITY_WORKSPACE_UNAVAILABLE");
  assertDispatchAllowed?.();
  const response = await sendJsonRpcRequest(binding.serverUrl, {
    jsonrpc: "2.0", id: ++rpcIdCounter, method: "tools/call",
    params: { name: "set_active_instance", arguments: { instance: binding.instanceId } },
  }, session);
  const selected = response.result?.structuredContent || JSON.parse(formatMcpToolCallResult("set_active_instance", response.result));
  if (response.result?.isError || selected.success !== true || selected.data?.instance !== binding.instanceId) {
    throw new Error("MCP_UNITY_WORKSPACE_SELECTION_FAILED");
  }
}

async function callStdioMcpTool(
  serverUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  assertDispatchAllowed?: () => void,
): Promise<string> {
  const gate = createMcpDispatchGate(assertDispatchAllowed);
  gate.check?.();
  const server = stdioServerRegistry.get(serverUrl);
  if (!server) {
    throw new Error(`MCP_CALL_FAILURE[unreachable] Stdio MCP server "${serverUrl}" is not registered.`);
  }
  if (server.enabled === false) {
    throw new Error(`MCP_CALL_FAILURE[disabled] Stdio MCP server "${server.name}" is disabled.`);
  }
  if (!isStdioServerApproved(server)) {
    throw new Error(
      `MCP_STDIO_APPROVAL_REQUIRED: Stdio MCP server "${server.name}" requires explicit approval before launching local command.`,
    );
  }
  if (!invoke) {
    throw new Error("MCP_CALL_FAILURE[unreachable] Stdio MCP runner unavailable in current runtime.");
  }
  gate.check?.();
  let result: unknown;
  try {
    result = await invoke("mcp_stdio_call_tool", {
      config: toStdioMcpConfig(server),
      approved: true,
      toolName,
      arguments: args,
    });
  } catch (err) {
    if (gate.isGateError(err)) throw err;
    const message = err instanceof Error && err.message ? err.message : String(err);
    if (/MCP_STDIO_APPROVAL_REQUIRED/.test(message)) throw new Error(message);
    const diagnostic = toMcpDiagnostic(toStdioInvokeError(err, serverUrl));
    throw new Error(`MCP_CALL_FAILURE[${diagnostic.category}] ${diagnostic.message}`);
  }
  return formatMcpToolCallResult(toolName, result);
}

export async function executeMcpTool(
  serverUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  binding?: UnityMcpWorkspaceBinding,
  assertDispatchAllowed?: () => void,
): Promise<string> {
  if (serverUrl.startsWith("stdio:") && serverUrl !== "stdio:unity-official-mcp") {
    if (binding) {
      throw new Error("MCP_UNITY_WORKSPACE_SCOPE_MISMATCH");
    }
    return serializeUnityMcpRequest(serverUrl, () =>
      callStdioMcpTool(serverUrl, toolName, args, assertDispatchAllowed),
    );
  }
  if (binding && (binding.serverUrl !== serverUrl || toolName === "set_active_instance")) {
    throw new Error("MCP_UNITY_WORKSPACE_SCOPE_MISMATCH");
  }
  if (!binding && getSession(serverUrl).serverName !== "mcp-for-unity-server" && !mcpToolCalls.has(serverUrl)) {
    return callMcpTool(serverUrl, toolName, args, undefined, assertDispatchAllowed);
  }
  return serializeUnityMcpRequest(serverUrl, () => callMcpTool(serverUrl, toolName, args, binding, assertDispatchAllowed));
}

async function serializeUnityMcpRequest<T>(serverUrl: string, task: () => Promise<T>): Promise<T> {
  const predecessor = mcpToolCalls.get(serverUrl) || Promise.resolve();
  const call = predecessor.catch(() => {}).then(task);
  mcpToolCalls.set(serverUrl, call);
  try { return await call; }
  finally { if (mcpToolCalls.get(serverUrl) === call) mcpToolCalls.delete(serverUrl); }
}

export function readBoundUnityMcpEditorState(binding: UnityMcpWorkspaceBinding, assertDispatchAllowed?: () => void): Promise<unknown> {
  return serializeUnityMcpRequest(binding.serverUrl, async () => {
    const gate = createMcpDispatchGate(assertDispatchAllowed);
    gate.check?.();
    const session = getSession(binding.serverUrl);
    await ensureMcpInitialized({ name: "MCP", type: "http", url: binding.serverUrl }, session, gate.check);
    await selectUnityMcpWorkspace(binding, session, gate.check);
    gate.check?.();
    const response = await sendJsonRpcRequest(binding.serverUrl, {
      jsonrpc: "2.0", id: ++rpcIdCounter, method: "resources/read",
      params: { uri: "mcpforunity://editor/state" },
    }, session);
    return JSON.parse(response.result?.contents?.[0]?.text || "null");
  });
}

async function callMcpTool(
  serverUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  binding?: UnityMcpWorkspaceBinding,
  assertDispatchAllowed?: () => void,
): Promise<string> {
  const gate = createMcpDispatchGate(assertDispatchAllowed);
  gate.check?.();
  const session = getSession(serverUrl);
  await ensureMcpInitialized({ name: "MCP", type: "http", url: serverUrl }, session, gate.check);

  const request: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: ++rpcIdCounter,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  };

  let json: JsonRpcResponse;
  try {
    if (binding) await selectUnityMcpWorkspace(binding, session, gate.check);
    gate.check?.();
    json = await sendJsonRpcRequest(serverUrl, request, session);
  } catch (err) {
    try {
      if (gate.isGateError(err) || !shouldRecoverSession(err)) throw err;
      gate.check?.();
      resetSession(serverUrl);
      const refreshed = getSession(serverUrl);
      await ensureMcpInitialized({ name: "MCP", type: "http", url: serverUrl }, refreshed, gate.check);
      if (binding) await selectUnityMcpWorkspace(binding, refreshed, gate.check);
      gate.check?.();
      json = await sendJsonRpcRequest(serverUrl, request, refreshed);
    } catch (finalErr) {
      if (gate.isGateError(finalErr)) throw finalErr;
      const diagnostic = toMcpDiagnostic(finalErr);
      const category = /session/i.test(diagnostic.message) ? "session" : diagnostic.category;
      throw new Error(`MCP_CALL_FAILURE[${category}] ${diagnostic.message}`);
    }
  }

  if (isUnityEditEmptyResult(toolName, json.result)) {
    throw new Error(
      toolName === "apply_text_edits"
        ? "MCP_CALL_FAILURE[empty_result] apply_text_edits returned an empty result ({}). Treat this as a failed edit and switch to script_apply_edits or re-run with strict coordinates + precondition SHA."
        : "MCP_CALL_FAILURE[empty_result] script_apply_edits returned an empty result ({}). Treat this as failed and retry with explicit edits/anchors or verify the target script/class/method names.",
    );
  }

  return formatMcpToolCallResult(toolName, json.result);
}

/** Normalize the MCP CallToolResult boundary before orchestration sees it. */
export function formatMcpToolCallResult(toolName: string, result: any): string {
  const content = result?.content;
  const formatted = Array.isArray(content)
    ? content
        .map((c: any) => (typeof c === "string" ? c : c?.text ?? JSON.stringify(c)))
        .join("\n")
    : JSON.stringify(result ?? {});
  if (result?.isError === true) {
    const diagnostic = formatted.trim() || "MCP tool returned isError=true without diagnostic content.";
    throw new Error(`MCP_TOOL_ERROR[${toolName}] ${diagnostic}`);
  }
  const structured = result?.structuredContent;
  const hasSingleTextRepresentation = !Array.isArray(content) || (content.length <= 1 && content.every(block =>
    typeof block === "string" || (typeof block?.text === "string" && (!block.type || block.type === "text"))));
  if (hasSingleTextRepresentation && structured && typeof structured === "object" && !Array.isArray(structured)) {
    return JSON.stringify(structured);
  }
  return formatted;
}
