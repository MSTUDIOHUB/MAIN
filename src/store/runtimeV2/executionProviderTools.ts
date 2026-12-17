import { isChatContext, runtimeV2ChatToolNames } from "./readOnlyPolicy";
import { compilerRepairCandidates } from "../../lib/runtime-v2/compilerRepairScope";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import { READ_ONLY_SUBAGENT_ACCESS_MODES, READ_ONLY_SUBAGENT_TASK_KINDS, type ToolDefinition } from "../../lib/toolSchemas";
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

/** Project the request's actual child capabilities without changing the shared schema. */
export function subagentSpawnTool(source: ToolDefinition, requiresProposal: boolean, implementationAllowed = false): ToolDefinition {
  if (source.function.name !== "spawn_subagent") return source;
  const parameters = source.function.parameters;
  const properties = { ...parameters.properties };
  if (requiresProposal) {
    // The scheduler derives the task key from the selected scope. Leave only
    // fields the parent can actually use in a proposal for this turn.
    for (const key of ["task_key", "scope", "depends_on", "delegation_reason", "independent_review_of", "goal_slice_id"]) {
      delete properties[key];
    }
    properties.parent_work = { type: "string", description: "必填。写出主线程同时负责的另一项具体工作，指明由主线程处理的文件。" };
    properties.allowed_paths = { type: "string", description: "通常省略。填写时逐项包含 required_paths 原路径，不用上级目录代替。只读任务可加获准的辅助文件，写入只限指定文件。最多 6 个工作区相对路径，逗号分隔。" };
  }
  if (!implementationAllowed) {
    delete properties.implementation_operation;
    delete properties.implementation_plan;
    properties.task_kind = { type: "string", enum: [...READ_ONLY_SUBAGENT_TASK_KINDS] };
    properties.access_mode = { type: "string", enum: [...READ_ONLY_SUBAGENT_ACCESS_MODES] };
  } else {
    properties.success_criteria = { type: "string", description: "只读任务必填。实现任务仅在精确匹配独立文件及其操作时，可沿用该契约项或已批准步骤的验收标准。" };
  }
  return { ...source, function: {
    ...source.function,
    description: [
      implementationAllowed
        ? 'Delegate an independent read or staged edit. For an edit include task_kind="implement", access_mode="write", required_paths (one pending file), implementation_operation, implementation_plan and parent_work (what you will do on a different file). Join before validation.'
        : "Give a read-only child one focused question answerable from the assigned files. List only the exact workspace-relative paths needed, up to six.",
      requiresProposal
        ? "State independent parent_work, objective and success_criteria. Omit evidence_refs for fresh investigation. Cite exact references for listed reviews."
        : "A planning child explicitly required by the user must be joined before submitting the WorkPlan.",
    ].join(" "),
    parameters: {
      ...parameters,
      required: requiresProposal ? [
        "task_kind", ...(implementationAllowed ? ["access_mode"] : []),
        "required_paths", "parent_work", "objective", ...(implementationAllowed ? [] : ["success_criteria"]),
        ...(parameters.required || []).filter(key => key === "name" || key === "role"),
      ] : parameters.required,
      properties,
    },
  } };
}

function runtimeV2CollaborationProviderToolNames(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly actionWindow?: RuntimeV2ProviderActionWindow | null;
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
  const freshProposalDuringRecovery = input.actionWindow && input.command.payload.modelDelegationAllowed === true;
  if (!freshProposalDuringRecovery && runtimeV2CanAdvertiseSubagentSpawn(input.command.payload)) names.add("spawn_subagent");
  if (active.length > 0) names.add("wait_subagents");
  return names;
}

/** A catalog search can reflect collaboration already exposed to its parent request. */
export function runtimeV2CollaborationDiscoveryToolNames(ports: RuntimeV2ExecutionPortsInput, runId: string): ReadonlySet<string> {
  const request = [...(aggregateForCurrentTurn(ports)?.events || [])].reverse().find(event =>
    event.type === "command.scheduled" && event.run.runId === runId && event.command.kind === "request_model");
  return request?.type === "command.scheduled"
    ? runtimeV2CollaborationProviderToolNames({ ports, command: request.command, actionWindow: ports.live?.latestProviderActionWindow }) : new Set();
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
  const implementationAllowed = input.command.payload.modelImplementationAllowed === true &&
    (mode === "execute" || mode === "validate");
  const available = input.command.payload.modelDelegationAllowed === true
    ? input.available.map(tool => subagentSpawnTool(tool, true, implementationAllowed)) : input.available;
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
      : available.filter((definition) => {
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
  const executeCandidates = available.filter((definition) => {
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
