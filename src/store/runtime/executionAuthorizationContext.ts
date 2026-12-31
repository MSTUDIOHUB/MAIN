import type { ToolDefinition } from "../../lib/toolSchemas";
import { getUnlockedToolsForSession } from "../../lib/toolSearch";
import { isChatContext, isReadOnlyContext, readOnlyNetworkPolicy, runtimeV2ChatToolNames } from "./readOnlyPolicy";
import { runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions, runtimeV2ForbiddenToolCapability } from "./executionCapabilityRestrictions";
import {
  buildToolCapabilityRegistry,
  classifyMcpTool,
  getToolRiskLevelForCall,
  normalizeMcpRoutingConfig,
  normalizeToolPermissionPolicy,
  routeMcpToolsForPrompt,
  type ToolCallRiskContext,
  type ToolRiskLevel,
} from "../../lib/toolCapabilities";
import {
  buildToolCatalog,
  type ToolCatalogEntry,
} from "../../lib/toolCatalog";
import type { RuntimeV2Command } from "../../lib/runtime";
import { bindIsolatedTestRequest } from "../../lib/runtime/isolatedTest";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { isRuntimeV2EditorDiagnosticRepair } from "../../lib/runtime/editorConsoleEvidence";
import { requiresCurrentUnityCompilation } from "../../lib/runtime/unityCompilation";
import { getShellPermissionCommandForTool } from "../../lib/shellAutoApproval";
import { CREATE_SKILL_TOOL_NAME, ENABLE_UNITY_OFFICIAL_MCP_TOOL, UNITY_CONSOLE_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { runtimeV2DesktopControlRequested } from "./executionDesktopValidation";
import {
  deriveRuntimeV2ProviderEffectFacts,
  latestRuntimeV2CorrectiveMutationFailure,
} from "./executionProviderEffectFacts";
import { buildRuntimeV2DecisionView } from "./executionProviderDecisionView";
import {
  materializedRuntimeV2SourceCoverage,
} from "./executionProviderSourceCoverage";
import { runtimeV2ProviderActionWindowFor } from "./executionProviderActionWindow";
import { runtimeV2ToolDefinitions } from "./executionToolDefinitions";
import { namedToolIdentifiers } from "../../lib/toolSearch";
import { builtInToolRequiresWorkspace, isGlobalFileTool } from "../../lib/workspaceToolScope";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { boundWorkspaceEditorObservation, type WorkspaceMcpSnapshot } from "../../lib/workspaceMcp";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import {
  buildRuntimeV2TextEnvelopeCatalog,
  selectRuntimeV2ProviderToolDefinitions,
} from "./executionProviderTools";
import type {
  RuntimeV2ExecutionAuthorization,
  RuntimeV2ExecutionPortsInput,
  RuntimeV2McpServerIdentity,
} from "./executionTypes";
import { getMcpToolOrigin, stdioServerUrl, type MCPServer } from "../../lib/mcpClient";
import { preferredFiniteValidationCommand } from "./executionProviderContext";
import {
  deriveRuntimeV2ExecutionContractAdvance,
} from "./executionContractAdvance";
import {
  deriveRuntimeV2ValidationCorrectionWindow,
} from "./executionValidationCorrection";

export const RUNTIME_V2_VALIDATION_TOOL_NAMES = new Set([
  "run_command", "browser_evaluate", "computer_use", "inspect_images",
]);

export interface RuntimeV2ToolAuthorizationResult {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly allowExternalLocalRead: boolean;
  readonly invalidInputReason?: "isolated_test_invalid_input";
  readonly inputPreflightRejected?: boolean;
  readonly isolatedRequest?: import("../../lib/isolatedTest").IsolatedTestRequest;
  readonly shellPermissionApproval?: import("../../lib/ipc").ShellPermissionApproval;
  readonly shellPermissionDecision?: import("../../lib/ipc").ShellPermissionDecision;
  readonly approvalRequired?: boolean;
  readonly approvalRequiredCapability?: import("../../lib/turnCapabilities").TurnCapability;
  readonly risk?: ToolRiskLevel;
  readonly localFileReadPath?: string;
}

/** Resolve the entire packet before shell policy, including a retry's
 * inherited files. Invalid inputs cannot be fixed by granting permission. */
export function isolatedRequestForReview(
  aggregate: ReturnType<typeof aggregateForCurrentTurn>, context: RuntimeV2ExecutionPortsInput["context"],
  command: RuntimeV2Command | undefined, args: Record<string, unknown>,
): { request: ReturnType<typeof bindIsolatedTestRequest> } | { denial: RuntimeV2ToolAuthorizationResult } {
  if (!aggregate?.run || !command || !isSameCanonicalRunIdentity(aggregate.run.identity, command.run) ||
      (context.runScopeKey?.trim() || context.runWorkspace) !== aggregate.turn.workspaceKey) {
    return { denial: { allowed: false, reason: "Isolated check owner changed.", allowExternalLocalRead: false } };
  }
  try {
    return { request: bindIsolatedTestRequest(aggregate, args) };
  } catch (error) {
    return { denial: { allowed: false, reason: error instanceof Error ? error.message : String(error),
      invalidInputReason: "isolated_test_invalid_input", allowExternalLocalRead: false } };
  }
}

function resolvedRuntimeV2CatalogEntry(
  authorization: RuntimeV2ExecutionAuthorization,
  name: string,
): ToolCatalogEntry | null {
  const resolution = authorization.toolCatalog.lookup(name);
  return resolution.status === "resolved" ? resolution.entry : null;
}

export function runtimeV2BoundEditorObservation(input: RuntimeV2ExecutionPortsInput, name: string, args: Readonly<Record<string, unknown>>) {
  const entry = resolvedRuntimeV2CatalogEntry(authorizationFor(input), name);
  return entry ? boundWorkspaceEditorObservation(runtimeV2WorkspaceMcpSnapshot(input), input.context.runWorkspace, entry, args) : null;
}

export function runtimeV2CatalogToolSource(
  authorization: RuntimeV2ExecutionAuthorization,
  name: string,
): ToolCatalogEntry["source"] | null {
  return resolvedRuntimeV2CatalogEntry(authorization, name)?.source || null;
}

export function runtimeV2ToolRiskForCall(
  authorization: RuntimeV2ExecutionAuthorization,
  name: string,
  args: Record<string, unknown> = {},
  context: ToolCallRiskContext & { readonly workspaceMcpSnapshot?: WorkspaceMcpSnapshot | null } = {},
): ToolRiskLevel | null {
  const entry = resolvedRuntimeV2CatalogEntry(authorization, name);
  if (!entry || entry.source === "skill") return null;
  if (boundWorkspaceEditorObservation(context.workspaceMcpSnapshot, context.workspace ?? undefined, entry, args)) return "external_read";
  return getToolRiskLevelForCall(
    entry.exposedName,
    args,
    authorization.capabilityRegistry,
    context,
  );
}

export function isRuntimeV2ObservationRisk(
  risk: ToolRiskLevel | null | undefined,
): boolean {
  return risk === "read_only" ||
    risk === "external_read" ||
    risk === "local_file_read";
}

export function isRuntimeV2EffectRisk(
  risk: ToolRiskLevel | null | undefined,
): boolean {
  return risk === "workspace_write" ||
    risk === "external_write" ||
    risk === "browser_control" ||
    risk === "desktop_control" ||
    risk === "destructive";
}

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
    const entry = resolvedRuntimeV2CatalogEntry(
      authorization,
      definition.function.name,
    );
    return entry?.source === "built_in" ||
      (entry?.source === "mcp" && selectedNames.has(entry.exposedName));
  });
  const consoleIndex = available.findIndex(definition => definition.function.name === "unity_mcp_console");
  const rawConsoleIndex = available.findIndex(definition => {
    const entry = resolvedRuntimeV2CatalogEntry(authorization, definition.function.name);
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

export function authorizationFor(
  input: RuntimeV2ExecutionPortsInput,
): RuntimeV2ExecutionAuthorization {
  if (!input.live.authorization) {
    const chat = isChatContext(input);
    const liveStoreState = input.get();
    const editorSnapshot = chat ? null : runtimeV2WorkspaceMcpSnapshot(input);
    const runtimes = input.context.projectBaselineContext?.facts?.runtimes ?? [];
    const unityGameViewSupported = !!input.context.runWorkspace && !chat && (
      editorSnapshot?.unityGameViewSupported === true ||
      (runtimes.some(fact => fact.name === "unity" && fact.version?.startsWith("6000.")) &&
        !runtimes.some(fact => fact.name === "tuanjie")));
    const state = { ...liveStoreState, ...(chat
      ? { mcpServers: [], mcpDiscoveredTools: [], mcpToolServerMap: {}, unityBindings: {}, unityCliConsole: undefined }
      : editorSnapshot || {}), unityGameViewSupported };
    const created = createRuntimeV2ExecutionAuthorization(
      { ...state, webSearchEnabled: readOnlyNetworkPolicy(input).enabled },
      input.context.skillCatalog,
      input.context.knowledgeContext,
      chat ? "" : String(input.context.runWorkspace || ""),
      !chat && !input.context.runWorkspace && runtimeV2FullAccess(input)
        ? isReadOnlyContext(input) ? "read" : "execute"
        : undefined,
    );
    input.live.authorization = {
      ...created,
      initialStoreMcpServersByUrl: chat ? new Map() : indexMcpServersByUrl(liveStoreState?.mcpServers),
      hasWorkspaceMcpSnapshot: Boolean(editorSnapshot),
    };
  }
  return input.live.authorization;
}

export function runtimeV2ToolCapabilityRestriction(
  input: RuntimeV2ExecutionPortsInput, name: string, args: Record<string, unknown> = {},
) {
  const authorization = authorizationFor(input);
  const requirement = aggregateForCurrentTurn(input)?.objective?.completionRequirement;
  const editorObservation = !!runtimeV2BoundEditorObservation(input, name, args);
  if (requirement?.kind === "workspace_change" && requirement.avoidUnityEditor) {
    const connector = resolvedRuntimeV2CatalogEntry(authorization, name)?.mcpTool?._mainMcpOrigin?.connector;
    const command = getShellPermissionCommandForTool(name, args) ?? args.command ?? args.cmd;
    if (editorObservation || connector === "unity" || connector === "unity_official" ||
        name === ENABLE_UNITY_OFFICIAL_MCP_TOOL ||
        requiresCurrentUnityCompilation({ id: "", name, arguments: { command } }) ||
        typeof command === "string" && /\b(?:open|start|start-process)\s+.*\b(?:Unity|Tuanjie)(?:\.app|\.exe)?(?:["'\s]|$)/i.test(command)) {
      return "external_interaction" as const;
    }
  }
  const source = runtimeV2CatalogToolSource(authorization, name);
  const restrictions = runtimeV2CapabilityRestrictions(input);
  // The built-in global destination stores an instruction in MAIN settings.
  // Omitted or unknown scopes use the workspace writer. Both still need review.
  const globalSkill = source === "built_in" && name === CREATE_SKILL_TOOL_NAME && args.scope === "global";
  if (globalSkill && args.github_repository != null && restrictions.includes("network")) return "network" as const;
  return runtimeV2ForbiddenToolCapability({
    restrictions: globalSkill ? restrictions.filter(item => item !== "workspace_write") : restrictions,
    toolName: name,
    risk: runtimeV2ToolRiskForCall(authorization, name, args, {
      workspace: input.context.runWorkspace,
      approvedLocalFileReadPaths: input.get()?.approvedLocalFileReadPaths,
      workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input),
    }),
    editorObservation, source,
  });
}

export function canSuggestManagedBrowser(ports: RuntimeV2ExecutionPortsInput): boolean {
  return authorizationFor(ports).capabilityRegistry.tools.browser_evaluate?.enabled === true &&
    !runtimeV2ToolCapabilityRestriction(ports, "browser_evaluate");
}

export function runtimeV2ToolApprovalCapability(
  input: RuntimeV2ExecutionPortsInput, name: string, args: Record<string, unknown> = {},
) {
  const authorization = authorizationFor(input);
  return runtimeV2ForbiddenToolCapability({
    restrictions: runtimeV2ApprovalRequiredCapabilities(input), toolName: name,
    risk: runtimeV2ToolRiskForCall(authorization, name, args, { workspace: input.context.runWorkspace, approvedLocalFileReadPaths: input.get()?.approvedLocalFileReadPaths, workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input) }),
    editorObservation: !!runtimeV2BoundEditorObservation(input, name, args),
    source: runtimeV2CatalogToolSource(authorization, name),
  });
}

export function filterRuntimeV2CapabilityRestrictedTools(
  input: RuntimeV2ExecutionPortsInput, tools: readonly ToolDefinition[],
): ToolDefinition[] {
  const globalOnly = !input.context.runWorkspace || runtimeV2CapabilityRestrictions(input).includes("workspace_write");
  return tools.filter(tool => runtimeV2ToolVisibleToProvider(input, tool.function.name)).map(tool => {
    if (!globalOnly || tool.function.name !== CREATE_SKILL_TOOL_NAME) return tool;
    const { parameters } = tool.function;
    return { ...tool, function: { ...tool.function,
      description: "Install a public GitHub skill package with scope=global and github_repository only, or save a global skill with name, description and content. Requires approval for this call.",
      parameters: { ...parameters, required: [...parameters.required, "scope"],
        properties: { ...parameters.properties, scope: { type: "string", enum: ["global"] } } },
    } };
  });
}

export function runtimeV2ToolVisibleToProvider(input: RuntimeV2ExecutionPortsInput, name: string): boolean {
  if (name === "computer_use" && !runtimeV2DesktopControlRequested(input)) return false;
  const probe = name === CREATE_SKILL_TOOL_NAME ? { scope: "global" } : {};
  if (runtimeV2ToolCapabilityRestriction(input, name, probe)) return false;
  const origin = resolvedRuntimeV2CatalogEntry(authorizationFor(input), name)?.mcpTool?._mainMcpOrigin;
  // Repair uses the Console adapter that yields bound, typed Editor evidence.
  return origin?.connector !== "unity_official" || origin.remoteName !== "console" ||
    !isRuntimeV2EditorDiagnosticRepair(aggregateForCurrentTurn(input)) ||
    ![...UNITY_CONSOLE_TOOL_NAMES].some(tool => runtimeV2BoundEditorObservation(input, tool, {}));
}

/** A search sees the same policy and phase as the request that issued it,
 * including eligible tools whose schemas were omitted to save context. */
export function discoverableRuntimeV2ToolNames(input: RuntimeV2ExecutionPortsInput, runId: string): ReadonlySet<string> {
  const request = [...(aggregateForCurrentTurn(input)?.events || [])].reverse().find(event =>
    event.type === "command.scheduled" && event.run.runId === runId && event.command.kind === "request_model");
  if (request?.type !== "command.scheduled") return new Set();
  const { toolDefinitions, capabilityRegistry } = authorizationFor(input);
  const eligible = toolDefinitions.filter(tool => capabilityRegistry.tools[tool.function.name]?.enabled);
  const candidates = selectRuntimeV2ProviderToolDefinitions({
    ports: input, command: request.command, discovery: true, capabilityRegistry,
    available: filterRuntimeV2CapabilityRestrictedTools(input, eligible),
    actionWindow: input.live.latestProviderActionWindow,
  });
  return new Set(candidates.map(tool => tool.function.name));
}

/** Explain the review UI on the affected tools only. The executor still
 * checks the actual arguments and resolves each approval independently. */
export function runtimeV2ParentTools(input: RuntimeV2ExecutionPortsInput, objective: string): ToolDefinition[] {
  const available = filterRuntimeV2CapabilityRestrictedTools(input, runtimeV2ProviderToolDefinitionsForPrompt(
    authorizationFor(input), objective, input.context.runSessionKey));
  if (!runtimeV2ApprovalRequiredCapabilities(input).length) return available;
  const review = input.context.phaseLanguage === "zh"
    ? "调用即申请授权。MAIN 在用户批准后才执行，成功回执表示本次调用已获批准。"
    : "Call to request approval. MAIN executes only after approval. A successful result confirms consent for that call.";
  return available.map(tool => runtimeV2ToolApprovalCapability(input, tool.function.name)
    ? { ...tool, function: { ...tool.function, description: `${review} ${tool.function.description}` } } : tool);
}

export function providerToolDefinitionsForCommand(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
): ToolDefinition[] {
  const aggregate = aggregateForCurrentTurn(input);
  if (isReadOnlyContext(input)) {
    input.live.latestProviderActionWindow = null;
    if (command.payload.conclusionKind === "read_only" ||
      ((command.payload.mode === "chat" || isChatContext(input)) && !runtimeV2ChatToolNames(input).size)) return [];
    const authorization = authorizationFor(input);
    const available = runtimeV2ParentTools(input, aggregate?.objective?.text || "");
    return selectRuntimeV2ProviderToolDefinitions({ ports: input, command, available, capabilityRegistry: authorization.capabilityRegistry });
  }
  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const executionContractAdvance =
    deriveRuntimeV2ExecutionContractAdvance(aggregate);
  const validationCorrection =
    deriveRuntimeV2ValidationCorrectionWindow(aggregate);
  // Tool selection runs before the next provider request rebuilds its final
  // decision view. Refresh this presentation-derived fact from the durable
  // transcript now so a just-completed corrective read can reopen mutation
  // immediately instead of forcing one redundant read decision.
  const currentSourceCoverage = materializedRuntimeV2SourceCoverage(
    buildRuntimeV2DecisionView(input.live.messages, effects),
    input.context.runWorkspace || "",
    effects,
  );
  input.live.latestProviderRequestSourceCoverage = currentSourceCoverage;
  const actionWindow = runtimeV2ProviderActionWindowFor({
    command,
    effects,
    sourceCoverage: currentSourceCoverage,
    workspace: input.context.runWorkspace || "",
    completedContractAwaitingValidation:
      executionContractAdvance.required &&
      executionContractAdvance.pendingTargets.length === 0,
    newerValidationFailureSequence: validationCorrection.active
      ? validationCorrection.failureSequence
      : null,
  });
  const correctiveSourceTargets = actionWindow === "corrective_source"
    ? [...new Set(
        (latestRuntimeV2CorrectiveMutationFailure(effects)?.targets || [])
          .map((target) => String(target || "").trim())
          .filter(Boolean),
      )]
    : [];
  input.live.latestProviderActionWindow = actionWindow;
  const authorization = authorizationFor(input);
  return selectRuntimeV2ProviderToolDefinitions({
    ports: input,
    command,
    available: runtimeV2ParentTools(input, aggregate?.objective?.text || ""),
    capabilityRegistry: authorization.capabilityRegistry,
    actionWindow,
    correctiveSourceTargets,
    correctiveValidationCommand:
      String(command.payload.mode || "").trim() === "validate"
        ? validationCorrection.validationCommandUnavailable
          ? ""
          : input.live.correctiveValidationCommand ||
            preferredFiniteValidationCommand(input)
        : "",
  });
}

export function compactTextEnvelopeCatalog(
  tools: readonly ToolDefinition[],
): string {
  return buildRuntimeV2TextEnvelopeCatalog(tools);
}
