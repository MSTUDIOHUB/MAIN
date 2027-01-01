import { IMAGE_TOOL_NAMES } from "../../lib/imageTools";
import { mainOperationProgress } from "../../lib/runtime/mainOperationProgress";
import { managedCaller } from "../managedSessionControl";
import { MAIN_CONTROL_TOOLS, mainOperationTool } from "../../lib/mainOperations";
import { READ_COMMAND_OUTPUT } from "../../lib/commandDiagnostics";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { hasCommandDiagnostics } from "./executionCommandDiagnostics";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { isGlobalFileTool } from "../../lib/workspaceToolScope";
import { artifactHasFileSource, isChatContext, resolveArtifactTurnSurface, runtimeV2ChatToolNames } from "./readOnlyPolicy";
import { compilerRepairCandidates } from "../../lib/runtime/compilerRepairScope";
import { deriveUnityCompilation } from "../../lib/runtime/unityCompilation";
import { READ_ONLY_SUBAGENT_ACCESS_MODES, READ_ONLY_SUBAGENT_TASK_KINDS, type ToolDefinition } from "../../lib/toolSchemas";
import type { ToolCapabilityRegistry } from "../../lib/toolCapabilities";
import { isWorkspaceMutationToolName, UNITY_CREATE_SCENE_TOOL } from "../../lib/workspaceMutationTools";
import {
  deriveRuntimeV2ReviewDispositionLedger,
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  runtimeV2CanAdvertiseSubagentSpawn,
  workPlanValidationTool,
  type RuntimeV2Command,
} from "../../lib/runtime";
import {
  CREATE_SKILL_TOOL_NAME,
  CREATE_ARTIFACT_TOOL_NAME, isArtifactTool,
  supportsChatArtifact,
  MAIN_SELF_CONTROL_WRITE_TOOL_NAMES,
  supportsMainOperation,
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
} from "../../lib/runtime/workspaceReadPolicy";
import { isInvestigationOnlyExecute } from "../../lib/runtime/completionRequirement";
import { directOutcomeIds } from "../../lib/runtime/validationReceipt";

export { isInvestigationOnlyExecute };
import { filterToCoreAndUnlockedTools, TOOL_SEARCH_TOOL_NAME } from "../../lib/toolSearch";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { ASK_USER_QUESTIONS } from "../../lib/userQuestions";
import { executionQuestionPolicy } from "./executionQuestionPolicy";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  deriveRuntimeV2ExecutionContract,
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
export function subagentSpawnTool(
  source: ToolDefinition,
  requiresProposal: boolean,
  request?: RuntimeV2Command["payload"],
  options?: { readonly canUnlockImplementation?: boolean; readonly preserveImplementationSurface?: boolean },
): ToolDefinition {
  if (source.function.name !== "spawn_subagent") return source;
  const implementationAllowed = request?.modelImplementationAllowed === true &&
    (request.mode === "execute" || request.mode === "validate");
  const implementationSurface = implementationAllowed || options?.preserveImplementationSurface === true;
  const parameters = source.function.parameters;
  const properties = { ...parameters.properties };
  const readDescription =
    "Delegate a focused read-only question about the assigned files, even before you read them. You can issue multiple non-overlapping spawn_subagent calls in the same turn up to the free child slots; children return findings in parallel." +
    (options?.canUnlockImplementation ? "" : " You handle the edits.");
  if (!implementationSurface) properties.objective = {
    type: "string", description: "只读调查或复核的问题。子任务返回有依据的结论，文件修改由父任务完成。",
  };
  if (requiresProposal && !implementationSurface &&
      (request?.modelDelegationAllowed === true || request?.collaborationRequiresProposal === true) &&
      !(Array.isArray(request?.delegationHints) && request.delegationHints.length)) {
    const { required_paths, objective } = properties;
    return { ...source, function: {
      ...source.function,
      description: readDescription,
      parameters: { ...parameters, properties: { required_paths, objective }, additionalProperties: false },
    } };
  }
  if (requiresProposal) {
    // The scheduler derives the task key from the selected scope. Leave only
    // fields the parent can actually use in a proposal for this turn.
    for (const key of ["task_key", "scope", "depends_on", "delegation_reason", "independent_review_of", "goal_slice_id"]) {
      delete properties[key];
    }
    if (!implementationSurface && request && !(Array.isArray(request.delegationHints) && request.delegationHints.length)) delete properties.evidence_refs;
    if (!implementationSurface && !(Array.isArray(request?.delegationSourceTargets) && request.delegationSourceTargets.length)) {
      delete properties.parent_paths;
    }
  }
  if (!implementationSurface) {
    delete properties.implementation_operation;
    delete properties.implementation_plan;
    properties.task_kind = { type: "string", enum: [...READ_ONLY_SUBAGENT_TASK_KINDS] };
    properties.access_mode = { type: "string", enum: [...READ_ONLY_SUBAGENT_ACCESS_MODES] };
  } else {
    properties.success_criteria = { type: "string", description: "独立文件的实现任务可沿用匹配的契约项或已批准步骤的验收标准。" };
  }
  return { ...source, function: {
    ...source.function,
    description: [
      implementationSurface
        ? options?.canUnlockImplementation === true
          ? 'Delegate an independent read or staged edit. You can issue multiple non-overlapping spawn_subagent calls in the same turn up to the free child slots. For a read-only question, pass objective and required_paths (no contract needed). For parallel staged edits on non-overlapping files, first call record_execution_contract to record parent changes and checks (unlisted files stay read-only and do not need preserve; parent-only edits do not need a contract), then pass task_kind="implement", access_mode="write", required_paths (pending files with the same operation), implementation_operation, implementation_plan, and parent_work (what you will do on a different file). Join before validation.'
          : 'Delegate an independent read or staged edit. You can issue multiple non-overlapping spawn_subagent calls in the same turn up to the free child slots. For an edit include task_kind="implement", access_mode="write", required_paths (pending files with the same operation), implementation_operation, implementation_plan and parent_work (what you will do on a different file). Join before validation.'
        : readDescription,
      requiresProposal
        ? "Pass objective and required_paths, e.g. a dependency check on another component."
        : request ? "Join the child to review its findings before concluding."
        : "A planning child explicitly required by the user must be joined before submitting the WorkPlan.",
    ].join(" "),
    parameters: {
      ...parameters,
      required: requiresProposal && implementationSurface
        ? ["objective", "required_paths"]
        : parameters.required,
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
  if (input.command.payload.automaticDelegation === true && input.command.payload.modelDelegationAllowed !== true &&
      input.command.payload.schedulingExplained !== true) {
    if (active.length || input.command.payload.settledSubagentCount) names.add("wait_subagents");
    return names;
  }
  const freshProposalDuringRecovery = input.actionWindow && input.command.payload.modelDelegationAllowed === true;
  const canSpawn = !freshProposalDuringRecovery && runtimeV2CanAdvertiseSubagentSpawn(input.command.payload);
  const hasSettledChildren = Number(input.command.payload.settledSubagentCount) > 0 || input.command.payload.allSubagentsSettled === true;
  const slotsTemporarilyFull = !freshProposalDuringRecovery && (
    input.command.payload.proactiveSkipReason === "slots_in_use" ||
    (active.length > 0 && Number(input.command.payload.remainingSubagentCapacity) > 0)
  );
  if (canSpawn || slotsTemporarilyFull || (!freshProposalDuringRecovery && hasSettledChildren)) {
    names.add("spawn_subagent");
  }
  if (active.length > 0 || canSpawn || hasSettledChildren) {
    names.add("wait_subagents");
  }
  return names;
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
  readonly discovery?: boolean;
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
  const proposal = input.command.payload.modelDelegationAllowed === true ||
    input.command.payload.collaborationRequiresProposal === true;
  const aggregate = typeof input.ports.get === "function"
    ? aggregateForCurrentTurn(input.ports)
    : null;
  const sessionKey = input.ports.context?.runSessionKey;
  const objectiveText = aggregate?.objective?.text || "";
  const fullAccess = runtimeV2FullAccess(input.ports, input.command);
  const hasWorkspace = !!String(input.ports.context.runWorkspace || "").trim();
  const investigationOnly = isInvestigationOnlyExecute(aggregate);
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const hasMutationCandidate = !investigationOnly && input.available.some(tool => isWorkspaceMutationToolName(tool.function.name));
  const hasContractCandidate = !investigationOnly && input.available.some(tool => tool.function.name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME);
  const canDelegateDirectExecuteWrites =
    (mode === "execute" || mode === "validate") &&
    (collaboration.has("spawn_subagent") || input.command.payload.automaticDelegation === true) &&
    hasWorkspace &&
    hasMutationCandidate &&
    hasContractCandidate &&
    aggregate?.strategy === "execute" &&
    !aggregate.workPlan &&
    !aggregate.sealedWorkPlan &&
    (
      Boolean(contract) ||
      (!proposal && aggregate.subagentRequirement === "required") ||
      (proposal && aggregate.subagentRequirement === "optional" && input.command.payload.collaborationAllowed === true) ||
      input.command.payload.collaborationPreferred === true
    );
  const canDelegateApprovedPlanWrites =
    (mode === "execute" || mode === "validate") &&
    collaboration.has("spawn_subagent") &&
    hasWorkspace &&
    hasMutationCandidate &&
    aggregate?.strategy === "plan" &&
    aggregate.workPlan?.status === "approved" &&
    Boolean(aggregate.sealedWorkPlan?.draft.steps.some(step => step.operation !== "preserve"));
  const available = proposal || mode === "analyze" || canDelegateDirectExecuteWrites || canDelegateApprovedPlanWrites
    ? input.available.map(tool => subagentSpawnTool(tool, proposal, input.command.payload, {
        canUnlockImplementation: canDelegateDirectExecuteWrites,
        preserveImplementationSurface: canDelegateDirectExecuteWrites || canDelegateApprovedPlanWrites,
      }))
    : input.available;
  // The frozen catalog may outlive a grant. Recheck it for both the model
  // request and tool_search, including tools already unlocked by the session.
  const globalFileTool = (name: string) => fullAccess && isGlobalFileTool(name, mode === "execute" || mode === "validate") &&
    input.capabilityRegistry?.tools[name]?.enabled === true;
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
  const autoWait = input.command.payload.automaticDelegation === true && !collaboration.has("spawn_subagent") &&
    collaboration.has("wait_subagents");
  const coreCollaboration = autoWait ? [] : collaboration;
  if (mode === "analyze") {
    const readCandidates = !hasWorkspace
      ? input.available.filter((definition) => {
          const name = definition.function.name;
          return name === "inspect_main" || RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(name) ||
            globalFileTool(name) ||
            knowledgeTool(name) ||
            RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
            RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
            isMcpObservation(name);
        })
      : available.filter((definition) => {
          const name = definition.function.name;
          return RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name) ||
            (fullAccess && RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(name)) ||
            name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME ||
            WORKSPACE_SESSION_READ_TOOL_NAMES.has(name) ||
            knowledgeTool(name) ||
            RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
            RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
            isMcpObservation(name) || isBoundEditorObservation(name) ||
            collaboration.has(name);
        });
    return input.discovery ? readCandidates : filterToCoreAndUnlockedTools(readCandidates, {
      sessionKey,
      prompt: objectiveText,
      appendAfterCore: autoWait ? ["wait_subagents"] : [],
      // Runtime admission already checked collaboration, capacity and runway.
      // Tool discovery must not hide that admitted capability from this request.
      alwaysInclude: new Set([...coreCollaboration, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, ...globalNetworkTools, ...activeKnowledgeTools, ...visibleObservations,
        ...(hasWorkspace && !input.ports.context.turnInputContextSignals?.mentionedFilePaths?.length &&
            !input.ports.context.turnInputContextSignals?.attachedFilePaths?.length ? ["get_project_skeleton"] : [])]),
    });
  }

  // Execute and Validate retain their authorized workspace tools throughout
  // recovery. Collaboration reflects the work available in this request.
  const hasBlockingReviewFindings = Boolean(
    aggregate && deriveRuntimeV2ReviewDispositionLedger(aggregate).pendingBlockingCount > 0,
  );
  const unitySceneApproved = aggregate?.workPlan?.status === "approved" &&
    aggregate.sealedWorkPlan?.draft.steps.some(step => step.operation === "create" &&
      step.targets.some(target => target.endsWith(".unity")));
  const hasActiveCommandJobs = (input.ports.live?.activeCommandJobs?.size ?? 0) > 0;
  const hasCurrentCommandDiagnostics = hasCommandDiagnostics(input.ports, input.command, aggregate);
  const hasRunCommand = available.some((definition) => definition.function.name === "run_command");
  const canUseDynamicExecuteTools = (mode === "execute" || mode === "validate") && hasWorkspace;
  const admittedDynamic = input.ports.live?.admittedDynamicToolNames;
  if (canUseDynamicExecuteTools && hasRunCommand && hasActiveCommandJobs) {
    admittedDynamic?.add(WAIT_COMMAND_JOB);
  }
  if (hasBlockingReviewFindings) {
    admittedDynamic?.add(RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME);
  }
  const hasWaitCommandJob = hasRunCommand && (hasActiveCommandJobs || Boolean(admittedDynamic?.has(WAIT_COMMAND_JOB)));
  const hasReadCommandOutput = hasCurrentCommandDiagnostics;
  const hasReviewFindingTool = hasBlockingReviewFindings ||
    Boolean(admittedDynamic?.has(RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME));
  const requirement = aggregate?.objective.completionRequirement;
  const artifactSurface = resolveArtifactTurnSurface({
    aggregate,
    liveMessages: input.ports.live?.messages,
    skillCatalog: input.ports.context.skillCatalog,
    hasExecutionAccess: hasWorkspace || fullAccess,
  });
  const attachment = artifactSurface.isArtifactChannel;
  const strictArtifactSurface = artifactSurface.strictArtifactSurface;
  const requestedControls = requirement?.kind === "requested_operation" && requirement.channel === "external"
    ? requirement.mainOperations || [] : [];
  const launched = !!(requestedControls.length && aggregate && mainOperationProgress(aggregate).some(item => item.receipt?.runId));
  const managed = sessionKey && aggregate && managedCaller(input.ports.get(), sessionKey, aggregate.turn.turnId);
  const executeCandidates = available.filter((definition) => {
    const name = definition.function.name;
    if (managed && MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(name)) return false;
    if (strictArtifactSurface && !supportsChatArtifact(name, artifactHasFileSource(input.ports))) return false;
    if (name === "save_image") return hasWorkspace && !investigationOnly && aggregate?.strategy === "execute" && !aggregate.workPlan;
    if (isArtifactTool(name)) return !investigationOnly && aggregate?.strategy === "execute" && !aggregate.workPlan;
    if (requestedControls.length && !supportsMainOperation(requestedControls, name, launched)) return false;
    if (!hasWorkspace && isGlobalFileTool(name, true)) return globalFileTool(name);
    if (name === ASK_USER_QUESTIONS) return (mode === "execute" || mode === "validate") &&
      (aggregate?.strategy === "execute" || aggregate?.workPlan?.status === "approved");
    if (name === ENABLE_UNITY_OFFICIAL_MCP_TOOL) return mode === "execute" || mode === "validate";
    if (name === UNITY_CREATE_SCENE_TOOL) return unitySceneApproved === true;
    if (name === READ_COMMAND_OUTPUT) return canUseDynamicExecuteTools && hasReadCommandOutput;
    if (name === WAIT_COMMAND_JOB) return canUseDynamicExecuteTools && hasWaitCommandJob;
    if (name === "inspect_images") return hasWorkspace && aggregate?.strategy === "execute" && !aggregate.workPlan;
    if (name === "run_isolated_test") return hasWorkspace && aggregate?.strategy === "execute";
    if (name === RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME) return hasReviewFindingTool;
    if (name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME || name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
      return aggregate?.strategy === "execute" &&
        (!investigationOnly || name !== RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME);
    }
    return RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name) ||
      name === "inspect_main" || (!investigationOnly && MAIN_CONTROL_TOOLS.has(name)) ||
      (hasWorkspace && WORKSPACE_SESSION_READ_TOOL_NAMES.has(name)) ||
      (!investigationOnly && name === CREATE_SKILL_TOOL_NAME) ||
      (!investigationOnly && hasWorkspace && WORKSPACE_SESSION_WRITE_TOOL_NAMES.has(name)) ||
      ((!hasWorkspace || fullAccess) && RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(name)) ||
      knowledgeTool(name) ||
      RUNTIME_V2_SKILL_READ_TOOL_NAMES.has(name) ||
      RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name) ||
      (!investigationOnly && isWorkspaceMutationToolName(name)) ||
      VALIDATION_TOOL_NAMES.has(name) ||
      isMcpObservation(name) || isBoundEditorObservation(name) ||
      (isMcpEffect(name) && (!investigationOnly || !["workspace_write", "destructive"].includes(mcpRiskFor(name) || ""))) ||
      collaboration.has(name);
  });

  // This is also the admission surface for prepared reads and tool_search.
  // The wire prefix stays append-only even if a new user instruction narrows it.
  const questions = executionQuestionPolicy(aggregate);
  if (questions?.mode === "first") {
    return executeCandidates.filter(tool => tool.function.name === ASK_USER_QUESTIONS);
  }
  const editor = input.ports.live && runtimeV2WorkspaceMcpSnapshot(input.ports);
  const directCli = editor?.unityCliCatalog && executeCandidates.some(tool => tool.function.name === "run_command");
  const deferMcpActivation = (directCli || editor?.unityCliIssue) &&
    executeCandidates.some(tool => tool.function.name === TOOL_SEARCH_TOOL_NAME);
  // Required validation tools already have an explicit purpose. Only promote
  // schemas in the authorized catalog, leaving per-call consent unchanged.
  const planTools = aggregate?.workPlan?.status === "approved"
    ? aggregate.sealedWorkPlan?.draft.validations.flatMap(check => {
        const tool = check.required && workPlanValidationTool(check.kind);
        return tool ? [tool] : [];
      }) ?? [] : [];
  const requiredCapabilities =
    input.ports.context.requiredCapabilities ??
    input.ports.context.semanticIntent?.requiredCapabilities ??
    [];
  const externalInteractionRequested =
    hasWorkspace &&
    !investigationOnly &&
    requiredCapabilities.includes("external_interaction");
  const outcomes = aggregate?.strategy === "execute" && !aggregate.workPlan ? directOutcomeIds(aggregate.objective) : [];
  const imageOutcomes = outcomes.filter(id => {
    const index = aggregate?.objective.acceptanceCriterionIds?.indexOf(id) ?? -1;
    return aggregate?.objective.acceptanceEvidenceRequirements?.[index] === "image";
  });
  const otherOutcomes = outcomes.filter(id => !imageOutcomes.includes(id));
  const capabilityBrowserTools = externalInteractionRequested
    ? executeCandidates
        .map((tool) => tool.function.name)
        .filter((name) => {
          const cap = input.capabilityRegistry?.tools[name];
          return cap?.source === "built_in" && cap.enabled && cap.risk === "browser_control";
        })
    : [];
  const selected = input.discovery ? executeCandidates : filterToCoreAndUnlockedTools(executeCandidates, {
    sessionKey,
    prompt: objectiveText,
    alwaysInclude: new Set([...coreCollaboration, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, ASK_USER_QUESTIONS, ...planTools,
      ...(aggregate?.objective.acceptanceEvidenceRequirements?.includes("image") ? ["inspect_images"] : []),
      ...(attachment ? [CREATE_ARTIFACT_TOOL_NAME, ...IMAGE_TOOL_NAMES,
        ...(artifactHasFileSource(input.ports) ? ["inspect_images"] : [])] : imageOutcomes.length ? [...IMAGE_TOOL_NAMES, "save_image"] : []),
      ...(contract || canDelegateDirectExecuteWrites ? [RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME] : []),
      ...(!investigationOnly && requestedControls.length
        ? [...requestedControls.map(goal => mainOperationTool(goal.operation)), "list_workspace_sessions", "inspect_main",
          ...(requestedControls.some(goal => goal.operation === "create_workspace_session" ||
            goal.operation === "send_workspace_session_message" || goal.operation === "cancel_workspace_session")
            ? ["monitor_workspace_sessions", "read_workspace_session"] : [])] : []),
      ...globalNetworkTools, ...activeKnowledgeTools,
      ...visibleObservations, ...executeCandidates.map(tool => tool.function.name).filter(isMcpEffect),
      ...(!deferMcpActivation && executeCandidates.some(tool => tool.function.name === ENABLE_UNITY_OFFICIAL_MCP_TOOL) ? [ENABLE_UNITY_OFFICIAL_MCP_TOOL] : []),
      ...(unitySceneApproved ? [UNITY_CREATE_SCENE_TOOL] : [])]),
    appendAfterCore: new Set([
      ...(autoWait ? ["wait_subagents"] : []),
      ...capabilityBrowserTools,
      ...(hasReadCommandOutput ? [READ_COMMAND_OUTPUT] : []),
      ...(hasWaitCommandJob ? [WAIT_COMMAND_JOB] : []),
      ...(hasReviewFindingTool ? [RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME] : []),
    ]),
  });
  // A pause creates a fresh live state on resume. Preserve the original
  // question-only prefix when appending the newly available tools.
  const ordered = questions?.initiallyRequired && !input.discovery
    ? [...selected.filter(t => t.function.name === ASK_USER_QUESTIONS), ...selected.filter(t => t.function.name !== ASK_USER_QUESTIONS)]
    : selected;
  const visibleTools = strictArtifactSurface && !input.discovery &&
      !executeCandidates.some(
        (tool) => tool.function.name !== TOOL_SEARCH_TOOL_NAME && !ordered.includes(tool),
      )
    ? ordered.filter((tool) => tool.function.name !== TOOL_SEARCH_TOOL_NAME)
    : ordered;
  return visibleTools.map((definition) => {
    const checkable = definition.function.name === "inspect_images" ? imageOutcomes : otherOutcomes;
    if (checkable.length && ["run_command", "browser_evaluate", "computer_use", "inspect_images"].includes(definition.function.name)) {
      const { parameters } = definition.function;
      definition = { ...definition, function: { ...definition.function, parameters: {
        ...parameters, properties: { ...parameters.properties,
          criterion_ids: { type: "array", items: { type: "string", enum: checkable },
            description: "For a verification, link only outcomes this check actually exercises. Does not change permissions." },
        },
      } } };
    }
    if (requestedControls.some(goal => goal.mode && goal.operation === definition.function.name)) {
      const { parameters } = definition.function;
      const { prompt: _boundPrompt, ...properties } = parameters.properties;
      return { ...definition, function: { ...definition.function,
        description: definition.function.description + " 任务已绑定用户原文，只选择目标。多项请求用 request_index 区分。",
        parameters: { ...parameters, properties, required: parameters.required.filter(key => key !== "prompt") },
      } };
    }
    if (definition.function.name === TOOL_SEARCH_TOOL_NAME && !input.discovery) {
      const deferred = (name: string) => executeCandidates.some(
        tool => tool.function.name === name && !selected.includes(tool),
      );
      const hints = [
        deferred(RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME) && "record_execution_contract defines checks and changes for staged delegation",
        deferred("main_new_session") && "inspect_main and main_* control MAIN conversations, preferences, models, panels and installed tools",
        deferred("create_workspace_session") && "create_workspace_session/send_workspace_session_message/cancel_workspace_session/list_workspace_sessions create and manage independent parallel workspace sessions in MAIN",
        deferred(CREATE_SKILL_TOOL_NAME) && "create_skill installs a GitHub skill package or saves a reusable MAIN skill",
        directCli && "connected Unity CLI commands searchable by name or function without rescanning",
        deferred(ENABLE_UNITY_OFFICIAL_MCP_TOOL) && "Unity Official MCP activation with approval",
        deferred("browser_evaluate") && "browser_evaluate runs local Playwright UI checks with optional managed start_command server and screenshots",
        deferred("computer_use") && "computer_use controls a real macOS desktop app with per-call approval",
      ].filter(Boolean);
      if (!hints.length) return definition;
      return { ...definition, function: { ...definition.function,
        description: definition.function.description + " Optional tools include " + hints.join(", ") + ".",
      } };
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
    if (!outcomes.length && definition.function.name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME &&
      aggregate?.objective.acceptanceEvidenceRequirements?.some(requirement =>
        requirement === "behavioral" || requirement === "interaction" || requirement === "visual"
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
    if (mode !== "validate" || definition.function.name !== "run_command" ||
        input.actionWindow !== "validation_handoff") return definition;
    const sealedCommand = String(input.correctiveValidationCommand || "").trim();
    if (!sealedCommand) return definition;
    const { parameters } = definition.function;
    return {
      ...definition,
      function: {
        ...definition.function,
        parameters: {
          ...parameters,
          properties: {
            ...parameters.properties,
            command: { ...parameters.properties?.command, enum: [sealedCommand] },
          },
        },
      },
    };
  });
}

export {
  buildRuntimeV2TextEnvelopeCatalog,
  formatRuntimeV2ToolSchemaHint,
  normalizeRuntimeV2ProviderToolCalls,
  runtimeV2ProviderToolArgumentViolation,
} from "./executionProviderToolSchema";
