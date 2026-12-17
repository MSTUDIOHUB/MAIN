import { isChatContext, runtimeV2ChatToolNames } from "./readOnlyPolicy";
import { compilerRepairCandidates } from "../../lib/runtime-v2/compilerRepairScope";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import { type ToolDefinition } from "../../lib/toolSchemas";
import type { ToolCapabilityRegistry } from "../../lib/toolCapabilities";
import { isWorkspaceMutationToolName, UNITY_CREATE_SCENE_TOOL } from "../../lib/workspaceMutationTools";
import {
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  runtimeV2CanAdvertiseSubagentSpawn,
  type RuntimeV2Command,
} from "../../lib/runtime-v2";
import {
  CREATE_SKILL_TOOL_NAME,
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
  UNITY_GAME_VIEW_TOOL,
  RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES,
  RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES,
  RUNTIME_V2_SKILL_READ_TOOL_NAMES,
  RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES,
  RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES,
  WORKSPACE_SESSION_READ_TOOL_NAMES,
  WORKSPACE_SESSION_WRITE_TOOL_NAMES,
} from "../../lib/runtime-v2/workspaceReadPolicy";
import { filterToCoreAndUnlockedTools } from "../../lib/toolSearch";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { ASK_USER_QUESTIONS, EXECUTION_QUESTION_TOOL } from "./executionQuestionControl";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  deriveRuntimeV2ExecutionContract,
  runtimeV2ExecutionContractMutationTargets,
} from "./executionContract";
import type {
  RuntimeV2ExecutionPortsInput,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";

const VALIDATION_TOOL_NAMES = new Set([
  "run_command",
  "browser_evaluate",
  "computer_use",
]);

function runtimeV2CollaborationProviderToolNames(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
}): ReadonlySet<string> {
  const names = new Set<string>();
  const mode = String(input.command.payload.mode || "").trim();
  const active = Array.isArray(input.command.payload.activeSubagents)
    ? input.command.payload.activeSubagents
    : [];
  if (mode === "conclude") {
    if (
      input.command.payload.collaborationAllowed !== false &&
      active.length > 0
    ) {
      names.add("wait_subagents");
    }
    return names;
  }
  if (input.command.payload.collaborationAllowed !== true) return names;
  const hasWorkspace = !!String(input.ports.context.runWorkspace || "").trim();
  if (mode === "chat" || !hasWorkspace || isChatContext(input.ports)) {
    return names;
  }
  if (runtimeV2CanAdvertiseSubagentSpawn(input.command.payload)) names.add("spawn_subagent");
  if (active.length > 0) names.add("wait_subagents");
  return names;
}

/** A catalog search can reflect collaboration already exposed to its parent request. */
export function runtimeV2CollaborationDiscoveryToolNames(ports: RuntimeV2ExecutionPortsInput, runId: string): ReadonlySet<string> {
  const request = [...(aggregateForCurrentTurn(ports)?.events || [])].reverse().find(event =>
    event.type === "command.scheduled" && event.run.runId === runId && event.command.kind === "request_model");
  return request?.type === "command.scheduled" ? runtimeV2CollaborationProviderToolNames({ ports, command: request.command }) : new Set();
}

/**
 * Expose the compact core and session-unlocked tools while preserving the
 * collaboration tools admitted by the Run. Discovery must not hide an enabled
 * spawn capability, and cannot override capacity or phase restrictions.
 */
export function selectRuntimeV2ProviderToolDefinitions(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly available: readonly ToolDefinition[];
  readonly capabilityRegistry?: ToolCapabilityRegistry;
  readonly actionWindow?: RuntimeV2ProviderActionWindow | null;
  readonly correctiveSourceTargets?: readonly string[];
  readonly correctiveValidationCommand?: string;
}): ToolDefinition[] {
  const mode = String(input.command.payload.mode || "").trim();
  if (mode !== "conclude" && (mode === "chat" || isChatContext(input.ports))) {
    const names = runtimeV2ChatToolNames(input.ports);
    return input.available.filter(definition => names.has(definition.function.name));
  }
  const mcpRiskFor = (name: string) => {
    const capability = input.capabilityRegistry?.tools[name];
    return capability?.source === "mcp" && capability.enabled
      ? capability.risk
      : null;
  };
  const isMcpObservation = (name: string) => {
    const risk = mcpRiskFor(name);
    return risk === "read_only" ||
      risk === "external_read" ||
      risk === "local_file_read";
  };
  const isMcpEffect = (name: string) => {
    const risk = mcpRiskFor(name);
    return risk === "workspace_write" ||
      risk === "external_write" ||
      risk === "browser_control" ||
      risk === "desktop_control" ||
      risk === "destructive";
  };
  const collaboration = runtimeV2CollaborationProviderToolNames(input);
  const aggregate = typeof input.ports.get === "function"
    ? aggregateForCurrentTurn(input.ports)
    : null;
  const sessionKey = input.ports.context?.runSessionKey;
  const objectiveText = aggregate?.objective?.text || "";
  const hasWorkspace = !!String(input.ports.context.runWorkspace || "").trim();
  const isBoundEditorObservation = (name: string) => {
    const capability = input.capabilityRegistry?.tools[name];
    return hasWorkspace && RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name) &&
      (name !== UNITY_GAME_VIEW_TOOL || !input.ports.live?.unityGameViewImageRejected) &&
      capability?.source === "built_in" && capability.enabled;
  };
  const globalNetworkTools = hasWorkspace ? [] :
    [...RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES].filter(name =>
      input.capabilityRegistry?.tools[name]?.enabled === true);
  const hasActiveKnowledge = !!input.ports.context?.knowledgeContext?.references.length &&
    input.ports.context.knowledgeContext.state !== "stale" &&
    input.ports.context.knowledgeContext.state !== "error";
  const activeKnowledgeTools = hasActiveKnowledge
    ? [...RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES]
    : [];
  const knowledgeTool = (name: string) =>
    hasActiveKnowledge && RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES.has(name);
  const visibleObservations = input.available.map(tool => tool.function.name)
    .filter(name => isMcpObservation(name) || isBoundEditorObservation(name));

  if (mode === "conclude") {
    if (input.command.payload.conclusionKind === "read_only") return [];
    return input.available.filter((definition) =>
      definition.function.name === "wait_subagents" &&
      collaboration.has("wait_subagents")
    );
  }
  if (mode === "analyze") {
    const readCandidates = !String(input.ports.context.runWorkspace || "").trim()
      ? input.available.filter((definition) => {
          const name = definition.function.name;
          return RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(name) ||
            knowledgeTool(name) ||
            RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
            RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
            isMcpObservation(name);
        })
      : input.available.filter((definition) => {
          const name = definition.function.name;
          return RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name) ||
            WORKSPACE_SESSION_READ_TOOL_NAMES.has(name) ||
            knowledgeTool(name) ||
            RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
            RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
            isMcpObservation(name) || isBoundEditorObservation(name) ||
            collaboration.has(name);
        });
    return filterToCoreAndUnlockedTools(readCandidates, {
      sessionKey,
      prompt: objectiveText,
      // Runtime admission already checked collaboration, capacity and runway.
      // Tool discovery must not hide that admitted capability from this request.
      alwaysInclude: new Set([...collaboration, ...globalNetworkTools, ...activeKnowledgeTools, ...visibleObservations,
        ...(hasWorkspace && !input.ports.context.turnInputContextSignals?.mentionedFilePaths?.length &&
            !input.ports.context.turnInputContextSignals?.attachedFilePaths?.length ? ["get_project_skeleton"] : [])]),
    });
  }

  // Execute and Validate retain their authorized workspace tools throughout
  // recovery. Collaboration reflects the work available in this request.
  const hasCompletedReviewSubagent = Boolean(
    aggregate?.subagents.some((job) => job.taskKind === "review" && job.status === "completed"),
  );
  const unitySceneApproved = aggregate?.workPlan?.status === "approved" &&
    aggregate.sealedWorkPlan?.draft.steps.some(step => step.operation === "create" &&
      step.targets.some(target => target.endsWith(".unity")));
  const executeCandidates = input.available.filter((definition) => {
    const name = definition.function.name;
    if (name === ENABLE_UNITY_OFFICIAL_MCP_TOOL) return mode === "execute";
    if (name === UNITY_CREATE_SCENE_TOOL) return unitySceneApproved === true;
    if (name === RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME) return hasCompletedReviewSubagent;
    if (name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME || name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
      return aggregate?.strategy === "execute";
    }
    return RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name) ||
      (hasWorkspace && WORKSPACE_SESSION_READ_TOOL_NAMES.has(name)) ||
      name === CREATE_SKILL_TOOL_NAME ||
      (hasWorkspace && WORKSPACE_SESSION_WRITE_TOOL_NAMES.has(name)) ||
      (!hasWorkspace && RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(name)) ||
      knowledgeTool(name) ||
      RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
      RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
      isWorkspaceMutationToolName(name) ||
      VALIDATION_TOOL_NAMES.has(name) ||
      isMcpObservation(name) || isBoundEditorObservation(name) ||
      isMcpEffect(name) ||
      collaboration.has(name);
  });

  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const contractDeleteTargets = contract
    ? [...new Set(contract.changes.filter(change => change.operation === "delete").flatMap(change => change.targets))]
    : [];
  const selected = filterToCoreAndUnlockedTools(executeCandidates, {
    sessionKey,
    prompt: objectiveText,
    alwaysInclude: new Set([...collaboration, ...(aggregate?.strategy === "execute" ? [RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME] : []),
      ...(hasCompletedReviewSubagent ? [RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME] : []),
      ...globalNetworkTools, ...activeKnowledgeTools,
      ...visibleObservations, ...executeCandidates.map(tool => tool.function.name).filter(isMcpEffect),
      ...(contractDeleteTargets.length > 0 ? ["delete_workspace_path"] : []),
      ...(executeCandidates.some(tool => tool.function.name === ENABLE_UNITY_OFFICIAL_MCP_TOOL) ? [ENABLE_UNITY_OFFICIAL_MCP_TOOL] : []),
      ...(unitySceneApproved ? [UNITY_CREATE_SCENE_TOOL] : [])]),
  });
  const contractMutationTargets = runtimeV2ExecutionContractMutationTargets(contract);
  const definitions = selected.filter(definition => definition.function.name !== ASK_USER_QUESTIONS && (!contract || (
    definition.function.name === "delete_workspace_path" ? contractDeleteTargets.length > 0
      : contractMutationTargets.length > 0 || !isWorkspaceMutationToolName(definition.function.name)
  ))).map((definition) => {
    if (contract && isWorkspaceMutationToolName(definition.function.name) && definition.function.parameters.properties?.path) {
      const contractedDelete = definition.function.name === "delete_workspace_path";
      return {
        ...definition,
        function: {
          ...definition.function,
          ...(contractedDelete ? { description: "Delete one exact file listed for deletion in the current contract. Use this tool for contracted deletes. MAIN confirms the current file version with the user before deleting it. An already absent target settles without a write." } : {}),
          parameters: {
            ...definition.function.parameters,
            properties: {
              ...definition.function.parameters.properties,
              path: { ...definition.function.parameters.properties.path, enum: contractedDelete ? contractDeleteTargets : contractMutationTargets },
            },
          },
        },
      };
    }
    if (definition.function.name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME && contract && aggregate) {
      const repairs = compilerRepairCandidates(aggregate, deriveUnityCompilation(aggregate)).filter(item => item.ready);
      if (repairs.length) {
        const parameters = definition.function.parameters;
        return { ...definition, function: { ...definition.function,
          description: definition.function.description + " To append one diagnosed C# repair and keep all earlier changes and validators, supply ONLY repair_target and revision_reason. Full revisions must still supply all contract fields.",
          parameters: { ...parameters, required: ["revision_reason"], properties: { ...parameters.properties,
            repair_target: { type: "string", enum: repairs.map(item => item.path), description: "Append one in-scope source repair for this exact diagnostic." },
          } },
        } };
      }
    }
    if (definition.function.name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME &&
      aggregate?.objective.acceptanceEvidenceRequirements?.some(requirement =>
        requirement === "behavioral" || requirement === "interaction"
      )) {
      return {
        ...definition,
        function: {
          ...definition.function,
          description: `${definition.function.description} The admitted objective requires behavioral acceptance: build, lint, and typecheck alone are invalid.`,
          parameters: {
            ...definition.function.parameters,
            required: [...new Set([...(definition.function.parameters.required || []), "behavioral_validation"])],
          },
        },
      };
    }
    if (mode !== "validate" || definition.function.name !== "run_command") return definition;
    const sealedCommand = input.actionWindow === "validation_handoff"
      ? String(input.correctiveValidationCommand || "").trim()
      : "";
    return {
      ...definition,
      function: {
        ...definition.function,
        description: `${definition.function.description} Still-needed authorized ordinary shell actions remain available; they do not discharge file validation debt.`,
        ...(sealedCommand ? {
          parameters: {
            ...definition.function.parameters,
            properties: {
              ...definition.function.parameters.properties,
              command: {
                ...(definition.function.parameters.properties?.command || {}),
                enum: [sealedCommand],
              },
            },
          },
        } : {}),
      },
    };
  });
  if ((mode === "execute" || mode === "validate") &&
      (aggregate?.strategy === "execute" || aggregate?.workPlan?.status === "approved")) {
    definitions.push(EXECUTION_QUESTION_TOOL);
  }
  return definitions;
}

/**
 * Source-only pressure may prioritize an available mutation, but cannot revoke
 * reads or turn the observed files into mandatory mutation targets.
 */
export function prioritizeRuntimeV2ProviderToolDefinitions(input: {
  readonly command: RuntimeV2Command;
  readonly tools: readonly ToolDefinition[];
  readonly hasMaterializedSourceEvidence: boolean;
  readonly preserveOrderForPrefixCache?: boolean;
}): ToolDefinition[] {
  const pressure = input.command.payload.effectPressure as { reason?: string } | undefined;
  if (
    input.preserveOrderForPrefixCache ||
    !input.hasMaterializedSourceEvidence ||
    pressure?.reason !== "source_only_frontier"
  ) {
    return [...input.tools];
  }
  return [
    ...input.tools.filter((tool) => isWorkspaceMutationToolName(tool.function.name)),
    ...input.tools.filter((tool) => !isWorkspaceMutationToolName(tool.function.name)),
  ];
}

export {
  buildRuntimeV2TextEnvelopeCatalog,
  formatRuntimeV2ToolSchemaHint,
  normalizeRuntimeV2ProviderToolCalls,
  runtimeV2ProviderToolArgumentViolation,
} from "./executionProviderToolSchema";
