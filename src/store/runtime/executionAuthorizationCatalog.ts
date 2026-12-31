import {
  buildToolCapabilityRegistry,
  normalizeMcpRoutingConfig,
  normalizeToolPermissionPolicy,
  routeMcpToolsForPrompt,
} from "../../lib/toolCapabilities";
import { buildToolCatalog, type ToolCatalogEntry } from "../../lib/toolCatalog";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { getUnlockedToolsForSession, namedToolIdentifiers } from "../../lib/toolSearch";
import { builtInToolRequiresWorkspace, isGlobalFileTool } from "../../lib/workspaceToolScope";
import { indexMcpServersByUrl, mcpEntryMatchesDisabledKey } from "./executionMcpDispatchGuard";
import { runtimeV2ToolDefinitions } from "./executionToolDefinitions";
import type { RuntimeV2ExecutionAuthorization } from "./executionTypes";

function resolvedCatalogEntry(
  authorization: RuntimeV2ExecutionAuthorization,
  name: string,
): ToolCatalogEntry | null {
  const resolution = authorization.toolCatalog.lookup(name);
  return resolution.status === "resolved" ? resolution.entry : null;
}

/** Keep the native provider schema bounded while retaining every MCP tool the
 * user named exactly. Authorization still uses the complete frozen catalog,
 * so routing is presentation-only and never grants a missing capability. */
export function runtimeV2ProviderToolDefinitionsForPrompt(
  authorization: RuntimeV2ExecutionAuthorization,
  userPrompt: string,
  sessionKey?: string,
): ToolDefinition[] {
  const mcpEntries = authorization.toolCatalog.entries.filter((entry) =>
    entry.source === "mcp" &&
    !!entry.mcpTool &&
    authorization.capabilityRegistry.tools[entry.exposedName]?.enabled === true
  );

  const servers = [...new Map(
    mcpEntries
      .filter((entry) => entry.serverUrl)
      .map((entry) => [entry.serverUrl!, {
        name: entry.serverName || "MCP",
        type: "http" as const,
        url: entry.serverUrl!,
        enabled: true,
      }]),
  ).values()];
  const hasToolSearch = authorization.toolDefinitions.some((definition) =>
    definition.function.name === "tool_search"
  );
  const named = namedToolIdentifiers(userPrompt);
  const explicitEntries = mcpEntries.filter(entry =>
    [entry.exposedName, entry.canonicalName, entry.executionName].some(name => named.has(name.toLowerCase())));
  const threshold = Math.max(1, authorization.mcpRouting.threshold);
  const selectedNames = new Set(
    explicitEntries.map((entry) => entry.exposedName),
  );
  const promptTrimmed = userPrompt.trim();
  const routedResult = routeMcpToolsForPrompt({
    tools: mcpEntries.map((entry) => entry.mcpTool!),
    servers,
    toolServerMap: authorization.toolCatalog.mcpToolServerMap,
    userPrompt,
    config: hasToolSearch && promptTrimmed.length > 0 && mcpEntries.length > 2
      ? {
          ...authorization.mcpRouting,
          threshold: Math.min(threshold, mcpEntries.length - 1),
          fallbackToFullList: false,
        }
      : hasToolSearch
        ? { ...authorization.mcpRouting, fallbackToFullList: false }
        : authorization.mcpRouting,
  });
  const routedTools = new Set(routedResult.tools);
  const shouldIncludeRouted =
    routedResult.telemetry.pickSource === "heuristic" ||
    routedResult.telemetry.pickSource === "disabled" ||
    (routedResult.telemetry.pickSource === "full_list" && (!hasToolSearch || mcpEntries.length <= 2 || promptTrimmed.length === 0)) ||
    (!hasToolSearch && routedResult.telemetry.pickSource === "fallback_full_list");
  if (shouldIncludeRouted) {
    for (const entry of mcpEntries) {
      if (selectedNames.size >= Math.max(threshold, explicitEntries.length)) {
        break;
      }
      if (entry.mcpTool && routedTools.has(entry.mcpTool)) {
        selectedNames.add(entry.exposedName);
      }
    }
  }
  const unlocked = getUnlockedToolsForSession(sessionKey);
  for (const entry of mcpEntries) if (unlocked.has(entry.exposedName)) selectedNames.add(entry.exposedName);

  const available = authorization.toolDefinitions.filter((definition) => {
    const entry = resolvedCatalogEntry(
      authorization,
      definition.function.name,
    );
    return entry?.source === "built_in" ||
      (entry?.source === "mcp" && selectedNames.has(entry.exposedName));
  });
  const consoleIndex = available.findIndex(definition => definition.function.name === "unity_mcp_console");
  const rawConsoleIndex = available.findIndex(definition => {
    const entry = resolvedCatalogEntry(authorization, definition.function.name);
    return entry?.source === "mcp" && entry.executionName === "read_console";
  });
  if (rawConsoleIndex >= 0 && consoleIndex > rawConsoleIndex) available.splice(rawConsoleIndex, 0, ...available.splice(consoleIndex, 1));
  return available;
}

/** Freeze built-ins, discovered MCP schemas and their shared permission
 * policy for this Runtime Turn. Unknown and executable Skill tools remain
 * fail-closed at this boundary. */
export function createRuntimeV2ExecutionAuthorization(
  state: any,
  skillCatalog?: import("../../lib/agentSkills").SkillCatalogSnapshot | null,
  knowledgeContext?: import("../../lib/knowledgeReferences").KnowledgeContextPacket,
  runWorkspace?: string,
  globalFileAccess?: "read" | "execute",
): RuntimeV2ExecutionAuthorization {
  const builtInDefinitions = runtimeV2ToolDefinitions(state, skillCatalog, knowledgeContext);
  const policy = normalizeToolPermissionPolicy(
    state?.config?.toolPermissionPolicy,
  );
  const mcpTools = Array.isArray(state?.mcpDiscoveredTools)
    ? [...state.mcpDiscoveredTools]
    : [];
  const mcpServers = Array.isArray(state?.mcpServers)
    ? [...state.mcpServers]
    : [];
  const mcpToolServerMap = state?.mcpToolServerMap &&
      typeof state.mcpToolServerMap === "object"
    ? { ...state.mcpToolServerMap }
    : {};
  const completeCatalog = buildToolCatalog({
    builtInDefinitions,
    mcpTools,
    mcpServers,
    mcpToolServerMap,
  });
  // Assign MCP identities before filtering built-ins, so a remote tool cannot
  // acquire a removed built-in's bare name. The frozen Run scope owns this
  // availability view; mutable workspace selection does not supply a root.
  const unavailable = new Set(runWorkspace !== undefined && !runWorkspace.trim()
    ? completeCatalog.entries.filter(entry => entry.source === "built_in" &&
      builtInToolRequiresWorkspace(entry.executionName) &&
      !(globalFileAccess && isGlobalFileTool(entry.executionName, globalFileAccess === "execute")))
        .map(entry => entry.exposedName)
    : []);
  const toolCatalog = unavailable.size === 0 ? completeCatalog : {
    ...completeCatalog,
    entries: completeCatalog.entries.filter(entry => !unavailable.has(entry.exposedName)),
    toolDefinitions: completeCatalog.toolDefinitions.filter(tool => !unavailable.has(tool.function.name)),
    lookup: (name: string): ReturnType<typeof completeCatalog.lookup> => {
      const result = completeCatalog.lookup(name);
      return result.status === "resolved" && result.entry.source === "built_in" &&
          unavailable.has(result.entry.exposedName)
        ? { status: "unknown", requestedName: name } : result;
    },
  };
  const toolDefinitions = toolCatalog.toolDefinitions;
  const mcpRouting = normalizeMcpRoutingConfig(state?.config?.mcpRouting);
  const discoveredCapabilityRegistry = buildToolCapabilityRegistry({
    toolDefinitions,
    toolCatalog,
    mcpTools,
    mcpServers,
    mcpToolServerMap,
    policy,
  });
  const capabilityRegistry = {
    ...discoveredCapabilityRegistry,
    tools: Object.fromEntries(Object.entries(
      discoveredCapabilityRegistry.tools,
    ).map(([name, capability]) => {
      const resolution = toolCatalog.lookup(name);
      const disabled = resolution.status === "resolved" &&
        mcpEntryMatchesDisabledKey(
          resolution.entry,
          mcpRouting.disabledToolKeys,
        );
      return [name, disabled
        ? { ...capability, enabled: false, autoExecutable: false }
        : capability];
    })),
  };
  return {
    toolDefinitions,
    toolCatalog,
    capabilityRegistry,
    policy,
    mcpRouting,
    initialMcpServersByUrl: indexMcpServersByUrl(mcpServers),
  };
}
