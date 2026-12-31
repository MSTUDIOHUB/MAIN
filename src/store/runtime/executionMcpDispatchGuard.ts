import { getMcpToolOrigin, stdioServerUrl, type MCPServer } from "../../lib/mcpClient";
import {
  classifyMcpTool,
  normalizeMcpRoutingConfig,
  normalizeToolPermissionPolicy,
  type ToolRiskLevel,
} from "../../lib/toolCapabilities";
import type { ToolCatalogEntry } from "../../lib/toolCatalog";
import type { WorkspaceMcpSnapshot } from "../../lib/workspaceMcp";
import type {
  RuntimeV2ExecutionAuthorization,
  RuntimeV2McpServerIdentity,
} from "./executionTypes";

export function mcpEntryMatchesDisabledKey(
  entry: ToolCatalogEntry,
  disabledToolKeys: readonly string[],
): boolean {
  if (entry.source !== "mcp") return false;
  const keys = [
    entry.executionName,
    entry.exposedName,
    entry.canonicalName,
    entry.mcpTool?.name,
    entry.serverName && `${entry.serverName}:${entry.executionName}`,
    entry.serverName && `${entry.serverName}:${entry.exposedName}`,
    entry.serverName && `${entry.serverName}/${entry.executionName}`,
    entry.serverUrl && `${entry.serverUrl}:${entry.executionName}`,
    entry.serverUrl && `${entry.serverUrl}#${entry.executionName}`,
  ].filter((value): value is string => !!value)
    .map((value) => value.trim().toLowerCase());
  const disabled = new Set(
    disabledToolKeys.map((value) => String(value).trim().toLowerCase()),
  );
  return keys.some((key) => disabled.has(key));
}

export function mcpServerUrlKey(
  server: Pick<MCPServer, "name" | "type" | "url">,
): string {
  const explicit = String(server?.url || "").trim();
  if (explicit) return explicit;
  return server?.type === "stdio" && server.name ? stdioServerUrl(server.name) : "";
}

export function indexMcpServersByUrl(
  servers: unknown,
): ReadonlyMap<string, RuntimeV2McpServerIdentity> {
  const indexed = new Map<string, RuntimeV2McpServerIdentity>();
  if (!Array.isArray(servers)) return indexed;
  for (const server of servers) {
    if (!server || typeof server !== "object") continue;
    const candidate = server as MCPServer;
    const url = mcpServerUrlKey(candidate);
    if (!url) continue;
    indexed.set(url, {
      name: String(candidate.name || ""),
      type: candidate.type,
      ...(candidate.command !== undefined ? { command: candidate.command } : {}),
      ...(Array.isArray(candidate.args) ? { args: [...candidate.args] } : {}),
      ...(candidate.cwd !== undefined ? { cwd: candidate.cwd } : {}),
    });
  }
  return indexed;
}

export function assertRuntimeV2McpDispatchAllowed(input: {
  readonly state: any;
  readonly authorization?: Pick<
    RuntimeV2ExecutionAuthorization,
    "initialMcpServersByUrl" | "initialStoreMcpServersByUrl" | "hasWorkspaceMcpSnapshot"
  >;
  readonly serverUrl: string;
  readonly toolName: string;
  readonly entry?: ToolCatalogEntry | null;
  readonly signal?: AbortSignal;
  readonly risk?: ToolRiskLevel | null;
  readonly workspaceMcpSnapshot?: WorkspaceMcpSnapshot | null;
  readonly initialStoreMcpServersByUrl?: ReadonlyMap<string, RuntimeV2McpServerIdentity>;
  readonly hasWorkspaceMcpSnapshot?: boolean;
}): void {
  input.signal?.throwIfAborted();
  const origin = input.entry?.mcpTool && getMcpToolOrigin(input.entry.mcpTool);
  const isUnityOfficial =
    origin?.connector === "unity_official" || input.serverUrl === "stdio:unity-official-mcp";
  if (isUnityOfficial && input.state?.config?.unityOfficialMcpEnabled === false) {
    throw new Error("MCP_TOOL_REVOKED: Unity Official MCP is disabled.");
  }

  const disabledToolKeys = normalizeMcpRoutingConfig(input.state?.config?.mcpRouting).disabledToolKeys;
  if (input.entry) {
    if (mcpEntryMatchesDisabledKey(input.entry, disabledToolKeys)) {
      throw new Error(`MCP_TOOL_REVOKED: MCP tool "${input.toolName}" is disabled by current routing policy.`);
    }
  } else if (disabledToolKeys.length > 0) {
    const candidateKeys = [
      input.toolName,
      input.serverUrl && `${input.serverUrl}:${input.toolName}`,
      input.serverUrl && `${input.serverUrl}#${input.toolName}`,
    ]
      .filter((value): value is string => !!value)
      .map((value) => value.trim().toLowerCase());
    const disabled = new Set(disabledToolKeys.map((value) => String(value).trim().toLowerCase()));
    if (candidateKeys.some((key) => disabled.has(key))) {
      throw new Error(`MCP_TOOL_REVOKED: MCP tool "${input.toolName}" is disabled by current routing policy.`);
    }
  }

  if (input.risk) {
    const disabledRisks = normalizeToolPermissionPolicy(input.state?.config?.toolPermissionPolicy).disabledRiskLevels;
    if (disabledRisks.includes(input.risk)) {
      throw new Error(`MCP_TOOL_REVOKED: Risk level "${input.risk}" is disabled by current policy.`);
    }
  }

  if (isUnityOfficial) return;

  const initial = input.authorization?.initialMcpServersByUrl?.get(input.serverUrl);
  const initialStore = input.initialStoreMcpServersByUrl ?? input.authorization?.initialStoreMcpServersByUrl;
  const hasSnapshot = input.hasWorkspaceMcpSnapshot ?? input.authorization?.hasWorkspaceMcpSnapshot ?? Boolean(input.workspaceMcpSnapshot);
  const wasInLiveStore = initialStore ? initialStore.has(input.serverUrl) : !hasSnapshot;

  if (Array.isArray(input.state?.mcpServers)) {
    const liveServer = input.state.mcpServers.find(
      (server: MCPServer) => server && mcpServerUrlKey(server) === input.serverUrl,
    ) as MCPServer | undefined;
    if (liveServer) {
      if (liveServer.enabled === false) {
        throw new Error(`MCP_TOOL_REVOKED: MCP server "${liveServer.name || input.serverUrl}" is disabled.`);
      }
      if (input.entry?.serverName && liveServer.name && liveServer.name !== input.entry.serverName) {
        throw new Error(`MCP_TOOL_REVOKED: MCP server identity changed for "${input.serverUrl}".`);
      }
      const expected = initial ?? initialStore?.get(input.serverUrl);
      if (
        expected &&
        (liveServer.type !== expected.type ||
          liveServer.name !== expected.name ||
          (liveServer.type === "stdio" &&
            (liveServer.command !== expected.command ||
              JSON.stringify(liveServer.args ?? []) !== JSON.stringify(expected.args ?? []) ||
              (liveServer.cwd || "") !== (expected.cwd || ""))))
      ) {
        throw new Error(`MCP_TOOL_REVOKED: MCP server configuration changed for "${input.serverUrl}".`);
      }
    } else if (wasInLiveStore) {
      throw new Error(`MCP_TOOL_REVOKED: MCP server "${input.serverUrl}" is no longer registered.`);
    } else if (input.workspaceMcpSnapshot?.mcpServers) {
      const snapshotServer = input.workspaceMcpSnapshot.mcpServers.find(
        (server) => server && mcpServerUrlKey(server) === input.serverUrl,
      );
      if (snapshotServer?.enabled === false) {
        throw new Error(`MCP_TOOL_REVOKED: MCP server "${snapshotServer.name || input.serverUrl}" is disabled.`);
      }
    }
  }
}

export function createPlanMcpDispatchGuard(input: {
  readonly get: () => any;
  readonly workspaceMcpSnapshot?: WorkspaceMcpSnapshot | null;
  readonly signal?: AbortSignal;
}) {
  const initialStoreMcpServersByUrl = indexMcpServersByUrl(input.get()?.mcpServers);
  const hasWorkspaceMcpSnapshot = Boolean(input.workspaceMcpSnapshot);
  return ({ serverUrl, toolName, entry }: {
    readonly serverUrl: string;
    readonly toolName: string;
    readonly entry?: ToolCatalogEntry;
  }) => {
    const origin = entry?.mcpTool && getMcpToolOrigin(entry.mcpTool);
    const risk: ToolRiskLevel = entry?.mcpTool
      ? (origin?.connector === "unity" || origin?.connector === "unity_official"
        ? "external_read"
        : classifyMcpTool(entry.mcpTool))
      : "external_read";
    return assertRuntimeV2McpDispatchAllowed({
      state: input.get(),
      serverUrl,
      toolName,
      entry,
      risk,
      signal: input.signal,
      workspaceMcpSnapshot: input.workspaceMcpSnapshot,
      initialStoreMcpServersByUrl,
      hasWorkspaceMcpSnapshot,
    });
  };
}
