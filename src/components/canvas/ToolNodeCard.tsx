import { Handle, NodeResizer, Position } from "@xyflow/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppConfig } from "../../lib/appTypes";
import type { CanvasToolNode } from "../../lib/canvasBoard";
import {
  discoverMcpTools,
  getMcpToolOrigin,
  getMcpToolRemoteName,
  getMcpToolServerMap,
  getMcpToolServerUrl,
  isStdioServerApproved,
  stdioServerUrl,
  type MCPServer,
  type MCPTool,
} from "../../lib/mcpClient";
import {
  IconChat, IconCheck, IconChevronDown, IconChevronRight, IconRefresh, IconSettings, IconStop, IconTool,
} from "../Icons";
import NodePromptBar, { type UpstreamNodeRef } from "./NodePromptBar";

export function isValidProjectRelativePath(raw: string): boolean {
  const path = raw.trim();
  if (!path) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (path.length >= 2 && path[1] === ":") return false;
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  if (path.split(/[/\\]/).some(part => part === "" || part === "." || part === "..")) return false;
  return true;
}

export function resolveMcpServerUrl(server: MCPServer): string {
  return server.url || (server.type === "stdio" ? stdioServerUrl(server.name) : "");
}

export function matchToolsForMcpServer(server: MCPServer, tools: readonly MCPTool[]): MCPTool[] {
  const serverUrl = resolveMcpServerUrl(server);
  const fallbackMap = getMcpToolServerMap();
  const seen = new Set<string>();
  const matched: MCPTool[] = [];
  for (const tool of tools) {
    const origin = getMcpToolOrigin(tool);
    const matchesOrigin = origin?.serverName === server.name;
    const toolUrl = getMcpToolServerUrl(tool, fallbackMap);
    const matchesUrl = Boolean(serverUrl) && toolUrl === serverUrl;
    if (!matchesOrigin && !matchesUrl) continue;
    const remoteName = getMcpToolRemoteName(tool) || tool.name;
    if (!remoteName || seen.has(remoteName)) continue;
    seen.add(remoteName);
    matched.push(tool);
  }
  return matched;
}

export interface ToolNodeCardProps {
  node: CanvasToolNode;
  selected: boolean;
  language: "zh" | "en";
  canImportFiles: boolean;
  config: AppConfig;
  mcpServers: MCPServer[];
  discoveredTools: MCPTool[];
  upstreamNodes: UpstreamNodeRef[];
  hasDownstream: boolean;
  stale?: boolean;
  staleDownstreamCount?: number;
  budget?: import("../../lib/canvasGraph").CanvasUpstreamBudgetSummary;
  running: boolean;
  streamPreview?: string;
  canUndo: boolean;
  onSelect: (nodeId: string) => void;
  onUpdate: (nodeId: string, patch: Partial<CanvasToolNode>) => void;
  onResize: (nodeId: string, width: number, height: number) => void;
  onPromptChange: (nodeId: string, prompt: string) => void;
  onModelChange: (nodeId: string, modelRef: string) => void;
  onRun: (nodeId: string) => void;
  onAbort: (nodeId: string) => void;
  onCascade: (nodeId: string) => void;
  onCascadeStale?: (nodeId: string) => void;
  onUndo: (nodeId: string) => void;
  onExpandPrompt: (nodeId: string) => void;
  onDraft?: (nodeId: string) => void;
  onOpenMcpSettings?: () => void;
  onToolsDiscovered?: (server: MCPServer, tools: MCPTool[]) => void;
}

type ServerStatusKind = "ready" | "connecting" | "error" | "approval" | "disabled" | "unconfigured";

const TOOL_COPY = {
  zh: {
    tool: "外部工具",
    select: "选择",
    doubleClickRename: "双击重命名",
    statusReady: "就绪",
    statusConnecting: "连接中…",
    statusError: "连接失败",
    statusApproval: "待授权",
    statusDisabled: "已禁用",
    statusUnconfigured: "未配置",
    serverLabel: "MCP 服务",
    selectServer: "选择 MCP 服务…",
    disabledSuffix: "已禁用",
    missingSuffix: "未配置",
    configureMcp: "配置 MCP",
    refreshTools: "刷新工具列表",
    refreshingTools: "正在发现工具…",
    actionLabel: "工具操作",
    autoAction: "自动 (由模型选择工具)",
    advancedToggle: "参数与输出目录",
    argsLabel: "工具参数 (JSON)",
    argsPlaceholder: '{\n  "prompt": "..."\n}',
    argsInvalid: "参数必须是合法的 JSON 对象。",
    outputDirLabel: "输出相对目录",
    outputDirPlaceholder: "assets/generated",
    outputDirInvalid: "请输入有效的项目相对路径。",
    runTool: "运行工具",
    stopRun: "停止",
    running: "正在运行工具…",
    sendToChat: "发送到主对话",
    discoverFailed: "工具发现失败",
  },
  en: {
    tool: "External Tool",
    select: "Select",
    doubleClickRename: "Double-click to rename",
    statusReady: "Ready",
    statusConnecting: "Connecting…",
    statusError: "Error",
    statusApproval: "Needs approval",
    statusDisabled: "Disabled",
    statusUnconfigured: "Unconfigured",
    serverLabel: "MCP Server",
    selectServer: "Select MCP server…",
    disabledSuffix: "disabled",
    missingSuffix: "missing",
    configureMcp: "Configure MCP",
    refreshTools: "Refresh tools",
    refreshingTools: "Discovering tools…",
    actionLabel: "Tool Action",
    autoAction: "Auto (AI selects tool)",
    advancedToggle: "Arguments & output",
    argsLabel: "Arguments (JSON)",
    argsPlaceholder: '{\n  "prompt": "..."\n}',
    argsInvalid: "Arguments must be a valid JSON object.",
    outputDirLabel: "Output directory",
    outputDirPlaceholder: "assets/generated",
    outputDirInvalid: "Enter a valid project-relative path.",
    runTool: "Run Tool",
    stopRun: "Stop",
    running: "Running tool…",
    sendToChat: "Send to Chat",
    discoverFailed: "Tool discovery failed",
  },
};

function isJsonObjectText(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function tagToolsWithOrigin(server: MCPServer, tools: MCPTool[]): MCPTool[] {
  const serverUrl = resolveMcpServerUrl(server);
  return tools.map(tool => ({
    ...tool,
    _mainMcpOrigin: getMcpToolOrigin(tool) ?? {
      serverName: server.name,
      serverUrl,
      remoteName: getMcpToolRemoteName(tool) || tool.name,
    },
  }));
}

function resolveServerStatus(server: MCPServer | undefined): ServerStatusKind {
  if (!server) return "unconfigured";
  if (server.enabled === false) return "disabled";
  if (
    server.type === "stdio" &&
    server.url !== "stdio:unity-official-mcp" &&
    !isStdioServerApproved(server)
  ) {
    return "approval";
  }
  return "ready";
}

const ToolNodeCard = memo(function ToolNodeCard({
  node,
  selected,
  language,
  canImportFiles,
  config,
  mcpServers,
  discoveredTools,
  upstreamNodes,
  hasDownstream,
  stale = false,
  staleDownstreamCount = 0,
  budget,
  running,
  streamPreview,
  canUndo,
  onSelect,
  onUpdate,
  onResize,
  onPromptChange,
  onModelChange,
  onRun,
  onAbort,
  onCascade,
  onCascadeStale,
  onUndo,
  onExpandPrompt,
  onDraft,
  onOpenMcpSettings,
  onToolsDiscovered,
}: ToolNodeCardProps) {
  const copy = TOOL_COPY[language];
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    Boolean(node.arguments?.trim() || (canImportFiles && node.outputDir?.trim())),
  );
  const [argsDraft, setArgsDraft] = useState(node.arguments ?? "");
  const [argsError, setArgsError] = useState("");
  const [outputDirDraft, setOutputDirDraft] = useState(node.outputDir ?? "");
  const [outputDirError, setOutputDirError] = useState("");
  const [localToolsByServer, setLocalToolsByServer] = useState<Record<string, MCPTool[]>>({});
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState("");
  const autoAttemptedRef = useRef(new Set<string>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setArgsDraft(node.arguments ?? "");
    setArgsError("");
  }, [node.arguments]);

  useEffect(() => {
    setOutputDirDraft(node.outputDir ?? "");
    setOutputDirError("");
  }, [node.outputDir]);

  const selectedServer = useMemo(
    () => mcpServers.find(server => server.name === node.serverName),
    [mcpServers, node.serverName],
  );
  const statusKind = resolveServerStatus(selectedServer);
  const displayStatus: ServerStatusKind =
    statusKind === "ready"
      ? (discovering ? "connecting" : discoverError ? "error" : "ready")
      : statusKind;
  const statusLabel =
    displayStatus === "ready"
      ? copy.statusReady
      : displayStatus === "connecting"
        ? copy.statusConnecting
        : displayStatus === "error"
          ? copy.statusError
          : displayStatus === "approval"
            ? copy.statusApproval
            : displayStatus === "disabled"
              ? copy.statusDisabled
              : copy.statusUnconfigured;

  const canDiscover =
    statusKind === "ready" &&
    Boolean(selectedServer) &&
    selectedServer!.url !== "stdio:unity-official-mcp";

  const selectedServerKey = selectedServer
    ? `${selectedServer.name}\u0000${resolveMcpServerUrl(selectedServer)}\u0000${selectedServer.approvedCommandDigest ?? ""}`
    : "";

  const serverTools = useMemo(() => {
    if (!selectedServer) return [];
    const localForServer = localToolsByServer[selectedServerKey] ?? [];
    return matchToolsForMcpServer(selectedServer, [...localForServer, ...discoveredTools]);
  }, [selectedServer, selectedServerKey, localToolsByServer, discoveredTools]);

  const runDiscovery = useCallback(async (server: MCPServer, key: string) => {
    setDiscovering(true);
    setDiscoverError("");
    try {
      const rawTools = await discoverMcpTools(server);
      const tagged = tagToolsWithOrigin(server, rawTools);
      if (!mountedRef.current) return;
      setLocalToolsByServer(prev => ({ ...prev, [key]: tagged }));
      onToolsDiscovered?.(server, tagged);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setDiscoverError(msg);
    } finally {
      if (mountedRef.current) setDiscovering(false);
    }
  }, [onToolsDiscovered]);

  useEffect(() => {
    if (!selectedServer || !canDiscover) {
      setDiscoverError("");
      return;
    }
    if (serverTools.length > 0 || autoAttemptedRef.current.has(selectedServerKey)) return;
    autoAttemptedRef.current.add(selectedServerKey);
    void runDiscovery(selectedServer, selectedServerKey);
  }, [selectedServer, selectedServerKey, canDiscover, serverTools.length, runDiscovery]);

  const commitTitle = () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next !== node.title) onUpdate(node.id, { title: next });
  };

  const handleArgsChange = (nextValue: string) => {
    setArgsDraft(nextValue);
    const trimmed = nextValue.trim();
    if (!trimmed) {
      setArgsError("");
      if (node.arguments !== undefined) onUpdate(node.id, { arguments: undefined });
      return;
    }
    if (isJsonObjectText(trimmed)) {
      setArgsError("");
      onUpdate(node.id, { arguments: nextValue });
    } else {
      setArgsError(copy.argsInvalid);
    }
  };

  const handleOutputDirChange = (nextValue: string) => {
    setOutputDirDraft(nextValue);
    const trimmed = nextValue.trim();
    if (!trimmed) {
      setOutputDirError("");
      if (node.outputDir !== undefined) onUpdate(node.id, { outputDir: undefined });
      return;
    }
    if (isValidProjectRelativePath(trimmed)) {
      setOutputDirError("");
      onUpdate(node.id, { outputDir: trimmed });
    } else {
      setOutputDirError(copy.outputDirInvalid);
    }
  };

  const hasMissingStoredServer =
    Boolean(node.serverName.trim()) && !mcpServers.some(s => s.name === node.serverName);
  const selectedToolName = node.toolName ?? "";
  const hasMissingStoredTool =
    Boolean(selectedToolName) &&
    !serverTools.some(t => (getMcpToolRemoteName(t) || t.name) === selectedToolName);

  const canRunTool =
    statusKind === "ready" &&
    Boolean(node.toolName?.trim() || node.prompt?.trim()) &&
    !argsError &&
    !outputDirError;

  const hasResultOutput = Boolean(node.lastOutput?.trim() || node.lastError?.trim());

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={320}
        minHeight={210}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResize(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-tool-card"
        data-testid="canvas-tool-card"
        data-canvas-node={node.id}
        data-selected={selected}
        data-running={running}
      >
        <Handle type="target" position={Position.Left} aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />

        <div className="canvas-card-heading">
          <span className="canvas-card-icon canvas-card-icon-tool" title={copy.tool} aria-hidden="true">
            <IconTool className="canvas-glyph" />
          </span>
          {editingTitle ? (
            <input
              type="text"
              className="canvas-inline-title nodrag nopan nokey"
              value={titleDraft}
              autoFocus
              onChange={event => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.key === "Enter") commitTitle();
                if (event.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              onClick={event => event.stopPropagation()}
            />
          ) : (
            <h3
              title={`${node.title} (${copy.doubleClickRename})`}
              onDoubleClick={event => {
                event.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
            >
              {node.title}
            </h3>
          )}
          {stale && !running && (
            <span className="canvas-stale-badge" data-testid="canvas-stale-badge">
              {language === "zh" ? "上游已更新" : "Upstream changed"}
            </span>
          )}
          <span
            className="canvas-tool-status-badge"
            data-testid="canvas-tool-status"
            data-status={displayStatus}
          >
            {statusLabel}
          </span>
          <span onDoubleClick={event => event.stopPropagation()}>
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={`${copy.select} ${node.title}`}
              title={`${copy.select} ${node.title}`}
              aria-pressed={selected}
              onClick={event => {
                event.stopPropagation();
                onSelect(node.id);
              }}
            >
              {selected
                ? <IconCheck className="canvas-glyph" aria-hidden="true" />
                : <span className="canvas-check-outline" aria-hidden="true" />}
            </button>
          </span>
        </div>

        {running && (
          <div className="canvas-running-strip" role="status">
            <span className="canvas-running-dot" aria-hidden="true" />
            <span className="canvas-running-text">
              {streamPreview ? `${copy.running} (${streamPreview.length} chars)` : copy.running}
            </span>
          </div>
        )}

        <div
          className="canvas-tool-body nodrag nopan"
          onDoubleClick={event => event.stopPropagation()}
          onWheel={event => event.stopPropagation()}
        >
          <div className="canvas-tool-row">
            <select
              data-testid="canvas-tool-server"
              className="canvas-tool-select nodrag nopan nokey"
              aria-label={copy.serverLabel}
              value={node.serverName}
              onClick={event => event.stopPropagation()}
              onChange={event => {
                const nextServer = event.target.value;
                setDiscoverError("");
                onUpdate(node.id, {
                  serverName: nextServer,
                  toolName: nextServer === node.serverName ? node.toolName : undefined,
                });
              }}
            >
              <option value="">{copy.selectServer}</option>
              {hasMissingStoredServer && (
                <option value={node.serverName}>
                  {`${node.serverName} (${copy.missingSuffix})`}
                </option>
              )}
              {mcpServers.map(server => (
                <option key={server.name} value={server.name}>
                  {server.enabled === false ? `${server.name} (${copy.disabledSuffix})` : server.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="canvas-icon-button canvas-tool-refresh nodrag nopan nokey"
              data-testid="canvas-tool-refresh"
              data-loading={discovering}
              aria-label={discovering ? copy.refreshingTools : copy.refreshTools}
              title={discovering ? copy.refreshingTools : copy.refreshTools}
              disabled={!canDiscover || discovering}
              onClick={event => {
                event.stopPropagation();
                if (selectedServer) void runDiscovery(selectedServer, selectedServerKey);
              }}
            >
              <IconRefresh className="canvas-glyph" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="canvas-card-mini canvas-tool-settings-btn nodrag nopan nokey"
              data-testid="canvas-tool-open-settings"
              onClick={event => {
                event.stopPropagation();
                onOpenMcpSettings?.();
              }}
            >
              <IconSettings className="canvas-glyph-xs" aria-hidden="true" />
              <span>{copy.configureMcp}</span>
            </button>
          </div>

          <div className="canvas-tool-row">
            <select
              data-testid="canvas-tool-action"
              className="canvas-tool-select nodrag nopan nokey"
              aria-label={copy.actionLabel}
              value={selectedToolName}
              onClick={event => event.stopPropagation()}
              onChange={event => {
                const nextTool = event.target.value;
                onUpdate(node.id, { toolName: nextTool || undefined });
              }}
            >
              <option value="">{copy.autoAction}</option>
              {hasMissingStoredTool && (
                <option value={selectedToolName}>{selectedToolName}</option>
              )}
              {serverTools.map(tool => {
                const remoteName = getMcpToolRemoteName(tool) || tool.name;
                return (
                  <option key={remoteName} value={remoteName} title={tool.description || remoteName}>
                    {remoteName}
                  </option>
                );
              })}
            </select>
          </div>

          {discoverError && (
            <p className="canvas-tool-discover-error" role="status" title={discoverError}>
              {copy.discoverFailed}: {discoverError}
            </p>
          )}

          <button
            type="button"
            className="canvas-tool-advanced-toggle nodrag nopan nokey"
            data-testid="canvas-tool-args-toggle"
            aria-expanded={advancedOpen}
            onClick={event => {
              event.stopPropagation();
              const nextOpen = !advancedOpen;
              setAdvancedOpen(nextOpen);
              if (node.height !== undefined) {
                onUpdate(node.id, { height: undefined });
              }
            }}
          >
            {advancedOpen
              ? <IconChevronDown className="canvas-glyph-xs" aria-hidden="true" />
              : <IconChevronRight className="canvas-glyph-xs" aria-hidden="true" />}
            <span>{copy.advancedToggle}</span>
          </button>

          {advancedOpen && (
            <div className="canvas-tool-advanced">
              <label className="canvas-tool-field">
                <span>{copy.argsLabel}</span>
                <textarea
                  data-testid="canvas-tool-args"
                  className="canvas-tool-args nodrag nopan nokey"
                  rows={3}
                  spellCheck={false}
                  placeholder={copy.argsPlaceholder}
                  value={argsDraft}
                  onClick={event => event.stopPropagation()}
                  onKeyDown={event => event.stopPropagation()}
                  onChange={event => handleArgsChange(event.target.value)}
                />
              </label>
              {argsError && <p className="canvas-tool-field-error" role="alert">{argsError}</p>}

              {canImportFiles && (
                <>
                  <label className="canvas-tool-field">
                    <span>{copy.outputDirLabel}</span>
                    <input
                      type="text"
                      data-testid="canvas-tool-output-dir"
                      className="canvas-tool-input nodrag nopan nokey"
                      placeholder={copy.outputDirPlaceholder}
                      value={outputDirDraft}
                      onClick={event => event.stopPropagation()}
                      onKeyDown={event => event.stopPropagation()}
                      onChange={event => handleOutputDirChange(event.target.value)}
                    />
                  </label>
                  {outputDirError && <p className="canvas-tool-field-error" role="alert">{outputDirError}</p>}
                </>
              )}
            </div>
          )}

          {hasResultOutput && (
            <div
              className="canvas-tool-output nodrag nopan nokey"
              data-testid="canvas-tool-output"
              data-error={Boolean(node.lastError?.trim())}
              onWheel={event => event.stopPropagation()}
            >
              {node.lastError?.trim() && (
                <p className="canvas-tool-output-error" role="alert">{node.lastError}</p>
              )}
              {node.lastOutput?.trim() && (
                <pre className="canvas-tool-output-text">{node.lastOutput}</pre>
              )}
            </div>
          )}
        </div>

        <div className="canvas-card-actions canvas-tool-footer" onDoubleClick={event => event.stopPropagation()}>
          {onDraft && (
            <button
              type="button"
              className="canvas-card-mini canvas-tool-chat-btn nodrag nopan nokey"
              onClick={event => {
                event.stopPropagation();
                onDraft(node.id);
              }}
            >
              <IconChat className="canvas-glyph-sm" aria-hidden="true" />
              <span>{copy.sendToChat}</span>
            </button>
          )}
          <button
            type="button"
            className="canvas-tool-run-btn nodrag nopan nokey"
            data-testid="canvas-tool-run"
            data-running={running}
            disabled={!running && !canRunTool}
            onClick={event => {
              event.stopPropagation();
              if (running) onAbort(node.id);
              else onRun(node.id);
            }}
          >
            {running ? <IconStop className="canvas-glyph-sm" aria-hidden="true" /> : <IconTool className="canvas-glyph-sm" aria-hidden="true" />}
            <span>{running ? copy.stopRun : copy.runTool}</span>
          </button>
        </div>
      </article>

      <NodePromptBar
        node={node}
        selected={selected}
        upstreamNodes={upstreamNodes}
        config={config}
        language={language}
        hasDownstream={hasDownstream}
        staleDownstreamCount={staleDownstreamCount}
        budget={budget}
        running={running}
        canUndo={canUndo}
        onPromptChange={onPromptChange}
        onModelChange={onModelChange}
        onRun={onRun}
        onAbort={onAbort}
        onCascade={onCascade}
        onCascadeStale={onCascadeStale}
        onUndo={onUndo}
        onExpandPrompt={onExpandPrompt}
      />
    </>
  );
});

export default ToolNodeCard;
