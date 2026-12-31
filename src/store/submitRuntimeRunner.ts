import { normalizeTurnApprovalCapabilities, normalizeTurnCapabilityRestrictions } from "../lib/turnCapabilities";
import type {
  SubmissionRuntimeContext,
  SubmissionRuntimeStorePorts,
} from "../lib/submissionRuntimeContracts";
import type { RuntimeRunSettlement } from "../lib/runtimeRunSettlement";
import {
  appendProjectSessionCheckpointEvent,
  knowledgeListBases,
  knowledgeSearch,
  saveProjectSession,
} from "../lib/ipc";
import {
  resolveRuntimeV2VisibleRunnerKind,
  resolveRuntimeEngineVersion,
} from "../lib/runtimeEngineSelection";
import { computeRuntimeContextBudget, resolveRuntimeContextBudget } from "../lib/runtimeContextBudget";
import { refreshModelLaneMemorySnapshot } from "../lib/modelLaneCoordinator";
import { runSubmitRuntimeV2Chat } from "./runtime/chatRunner";
import { runSubmitRuntimeV2Execute } from "./runtime/executeRunner";
import { runSubmitRuntimeV2Plan } from "./runtime/planRunner";
import { runSubmitRuntimeV2WorkspaceRead } from "./runtime/workspaceReadRunner";
import { withRuntimeV2ContextBudget } from "./runtime/submissionContext";
import { getRunContinuity, rememberRunContinuity } from "./runtime/runContinuityCache";
import { createRuntimeV2BudgetRefresh } from "./runtime/contextBudgetRefresh";
import { handleRuntimeV2IntentClarification } from "./runtime/intentClarification";
import { prepareKnowledgeContext } from "./prepareKnowledgeContext";
import { estimateMessagesTokens } from "../lib/contextTrim";
import { normalizeKnowledgeReferences } from "../lib/knowledgeReferences";
import { getWorkspaceEngineManualBinding, resolveActiveEngineKnowledgeReferences } from "../lib/engineManualBinding";
import { mergeEngineNavigatorSkillsIntoCatalog } from "../lib/agentSkills";
import { resolveWorkspaceEngineProfile } from "../lib/workspaceEngineProfile";

type SubmitRuntimeStoreGet = () => any;
type SubmitRuntimeStoreSet = any;

type SubmitRuntimePortInputs = Pick<
  SubmissionRuntimeStorePorts,
  | "sanitizeTaskBlocksForPersist"
  | "buildSessionRuntimeSnapshot"
  | "getSessionRevisionToken"
  | "publishOwnerScopedRuntimeProjection"
  | "logStoreEvent"
>;

export interface RunSubmitRuntimeInput extends SubmitRuntimePortInputs {
  get: SubmitRuntimeStoreGet;
  set: SubmitRuntimeStoreSet;
  context: SubmissionRuntimeContext;
  /** Injection seam shared by submission and Runtime checkpoint persistence. */
  persistSessionRecord?: SubmissionRuntimeStorePorts["persistSessionRecord"];
  /** Optional incremental checkpoint event appender (defaults to IPC when persistSessionRecord is omitted). */
  appendCheckpointEvent?: Parameters<typeof runSubmitRuntimeV2Execute>[0]["appendCheckpointEvent"];
}

export async function runSubmitRuntime(
  input: RunSubmitRuntimeInput,
): Promise<RuntimeRunSettlement> {
  const turn = input.get().conversationTurns?.find((candidate: any) => candidate.id === input.context.turnId);
  const admittedVersion = resolveRuntimeEngineVersion(turn?.runtimeEngineVersion);
  const runtimeV2RunnerKind = resolveRuntimeV2VisibleRunnerKind({
    effectiveIntent: input.context.effectiveRunIntent,
    runtimeIntent: input.context.runtimeRunIntent,
    runWorkspace: input.context.runWorkspace,
    globalFileAccess: !!input.context.globalChatRoot && input.context.fullAccess,
    hasAttachedFiles:
      input.context.turnInputContextSignals.attachedFilePaths.length > 0 ||
      !!input.context.turnInputContextSignals.mentionedFilePaths?.length,
    requiredCapabilities: input.context.requiredCapabilities,
    checkpointStrategy: input.context.restoredReadOnlyStrategy,
  });
  if (admittedVersion !== "v2") {
    input.logStoreEvent("runtime_v2_turn_marker_missing", {
      turnId: input.context.turnId,
      runtimeIntent: input.context.runtimeRunIntent,
      admittedVersion,
      action: "fail_closed_without_legacy_fallback",
    });
    throw new Error("RUNTIME_V2_TURN_ADMISSION_REQUIRED");
  }
  const boundPresetId = getWorkspaceEngineManualBinding(input.context.runWorkspace);
  const clarification = await handleRuntimeV2IntentClarification({ ...input, persistSessionRecord: input.persistSessionRecord || saveProjectSession }, runtimeV2RunnerKind);
  if (clarification) return clarification;
  const runtimeConfig = input.get().config || {};
  const runtimeContextBudgetPromise = runtimeConfig.activeProfile === "local" && runtimeV2RunnerKind === "chat" && input.context.preparedChatAnswer && !boundPresetId
    ? computeRuntimeContextBudget({ configuredContextLimit: runtimeConfig.local?.contextLimit, providerContextLimit: null,
      modelLoaded: null, availableMemoryBytes: null })
    : resolveRuntimeContextBudget(runtimeConfig, { getSystemMemory: refreshModelLaneMemorySnapshot });
  const rawExplicitReferences =
    input.context.knowledgeReferences || input.context.options?.knowledgeReferencesSnapshot || [];
  const explicitReferences = normalizeKnowledgeReferences(rawExplicitReferences);
  const contextPaths = [...new Set([
    ...(input.context.turnInputContextSignals.mentionedFilePaths || []),
    ...input.context.turnInputContextSignals.attachedFilePaths,
  ])];
  const prompt = turn?.userPrompt || "";
  const engineSpecificRequest =
    /\b(?:unity|tuanjie|godot|gdscript|unreal|ue[456]|uefn|monobehaviour|uobject|projectversion|build\.cs)\b|团结引擎|引擎版本/i.test(prompt);
  const engineSourcePaths = contextPaths.some(path =>
    /\.(?:cs|asmdef|asmref|gd|gdshader|godot|uproject|uefnproject|cpp|h|hpp|verse)(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)?$/i.test(path));
  const projectCodingLane = runtimeV2RunnerKind === "execute" || runtimeV2RunnerKind === "plan";
  const projectDetailsRelevant = engineSpecificRequest || input.context.requiredCapabilities?.includes("command") ||
    (projectCodingLane && (boundPresetId || engineSourcePaths || !!input.context.sourceInvestigationTurnId));
  const canInspectEngine = runtimeV2RunnerKind !== "chat" && !!input.context.runWorkspace && projectDetailsRelevant &&
    !normalizeTurnCapabilityRestrictions(input.context.capabilityRestrictions).includes("workspace_read") &&
    !normalizeTurnApprovalCapabilities(input.context.approvalRequiredCapabilities).includes("workspace_read");
  // Workspace descriptors provide project facts. The selected reference's scope comes from the workspace preference.
  const [runtimeContextBudget, engineProfile, resolvedEngineManuals] = await Promise.all([
    runtimeContextBudgetPromise,
    canInspectEngine ? resolveWorkspaceEngineProfile(input.context.runWorkspace, { contextPaths }) : null,
    boundPresetId && explicitReferences
      ? resolveActiveEngineKnowledgeReferences({
          boundPresetId,
          knowledgeBases: Array.isArray(input.get().knowledgeBases) ? input.get().knowledgeBases : [],
          explicitReferences,
        }, { listBases: knowledgeListBases })
      : null,
  ]);
  const localModelKey = runtimeConfig.activeProfile === "local"
    ? JSON.stringify([
        runtimeConfig.local?.provider || "",
        runtimeConfig.local?.endpoint || "",
        runtimeConfig.local?.model || "",
        runtimeConfig.local?.contextLimit || "",
      ])
    : null;
  const runWorkspace = input.context.runWorkspace || "";
  const isExecutionResume = Boolean(input.context.options?.executionResumeRequestId);
  let effectiveRuntimeContextBudget = runtimeContextBudget;
  if (isExecutionResume && runtimeContextBudget) {
    const cached = getRunContinuity(input.context.harnessRunId);
    if (
      cached?.runtimeContextBudget &&
      cached.workspace === runWorkspace &&
      cached.localModelKey === localModelKey
    ) {
      const memoryShrank = runtimeContextBudget.contextLimit < cached.runtimeContextBudget.contextLimit;
      const upgradedFromCold =
        cached.runtimeContextBudget.source !== "provider_and_memory" &&
        runtimeContextBudget.source === "provider_and_memory";
      if (!memoryShrank && !upgradedFromCold) {
        effectiveRuntimeContextBudget = cached.runtimeContextBudget;
      }
    }
  }
  if (effectiveRuntimeContextBudget) {
    rememberRunContinuity(input.context.harnessRunId, {
      workspace: runWorkspace,
      runtimeContextBudget: effectiveRuntimeContextBudget,
      localModelKey,
    });
  }
  const budgetedContext = withRuntimeV2ContextBudget(input.context, effectiveRuntimeContextBudget);
  const effectiveReferences = resolvedEngineManuals ? resolvedEngineManuals.references : rawExplicitReferences;
  const knowledgeContext = effectiveReferences.length ? await prepareKnowledgeContext({
    references: effectiveReferences,
    query: turn?.userPrompt || "",
    budget: effectiveRuntimeContextBudget,
    reservedInputTokens: estimateMessagesTokens(input.get().agentMessages || []),
    signal: input.context.abortCtrl.signal,
  }, { search: knowledgeSearch }) : undefined;
  const activePresetIds = resolvedEngineManuals?.activePresetIds || [];
  const hasWorkspaceManual = activePresetIds.length > 0;
  const skillCatalog = hasWorkspaceManual
    ? mergeEngineNavigatorSkillsIntoCatalog(budgetedContext.skillCatalog, activePresetIds)
    : budgetedContext.skillCatalog;
  if (hasWorkspaceManual) input.context.preparedChatAnswer?.dispose?.();
  const runtimeContext = {
    ...budgetedContext,
    contextBudgetRefresh: createRuntimeV2BudgetRefresh({
      config: runtimeConfig, budget: effectiveRuntimeContextBudget, signal: input.context.abortCtrl.signal,
      turnId: input.context.turnId, runId: input.context.harnessRunId, logStoreEvent: input.logStoreEvent,
    }, { getSystemMemory: refreshModelLaneMemorySnapshot }),
    knowledgeContext,
    skillCatalog,
    ...(hasWorkspaceManual ? { preparedChatAnswer: undefined, preparedWorkspaceRead: undefined } : {}),
    ...(canInspectEngine ? {
      workspaceInstructionContext: [budgetedContext.workspaceInstructionContext,
        engineProfile ? `[WORKSPACE ENGINE METADATA]\n${JSON.stringify(engineProfile)}\nRead-only project facts. Use existing project validation commands from this root when authorized. A version, editor diagnostic, or language parse is not proof of a project build or test.`
          : "[WORKSPACE ENGINE METADATA]\nNo unique engine project root was resolved inside the admitted workspace. Source inspection can proceed. Use an existing workspace validation command when available. If a project-level check needs another root and there are multiple plausible choices, ask for the intended project. Report unavailable verification when the workspace only contains source files."].filter(Boolean).join("\n\n"),
    } : {}),
  };
  input.logStoreEvent("runtime_v2_context_budget_resolved", {
    turnId: input.context.turnId,
    runId: input.context.harnessRunId,
    runnerKind: runtimeV2RunnerKind,
    runtimeIntent: input.context.runtimeRunIntent,
    semanticWorkType: input.context.semanticIntent?.workType,
    requiredCapabilities: input.context.requiredCapabilities,
    directiveKind: input.context.effectiveCommandDirective?.kind,
    profile: input.get().config?.activeProfile === "cloud"
      ? "cloud"
      : "local",
    contextLimit: effectiveRuntimeContextBudget?.contextLimit ?? null,
    inputBudget: effectiveRuntimeContextBudget?.inputBudget ?? null,
    outputBudget: effectiveRuntimeContextBudget?.outputBudget ?? null,
    readWindowChars: effectiveRuntimeContextBudget?.readWindowChars ?? null,
    source: effectiveRuntimeContextBudget?.source ?? "provider_managed",
    capabilityContextLimit:
      effectiveRuntimeContextBudget?.capabilityContextLimit ?? null,
    providerContextLimit:
      effectiveRuntimeContextBudget?.providerContextLimit ?? null,
    providerOutputLimit:
      effectiveRuntimeContextBudget?.providerOutputLimit ?? null,
    preserveAssistantReasoning:
      effectiveRuntimeContextBudget?.preserveAssistantReasoning ?? null,
    availableMemoryBytes:
      effectiveRuntimeContextBudget?.availableMemoryBytes ?? null,
    totalMemoryBytes:
      effectiveRuntimeContextBudget?.totalMemoryBytes ?? null,
    memoryPressureLevel:
      effectiveRuntimeContextBudget?.memoryPressureLevel ?? null,
  });
  const appendCheckpointEvent = input.appendCheckpointEvent ?? (input.persistSessionRecord ? undefined : appendProjectSessionCheckpointEvent);
  if (runtimeV2RunnerKind === "execute") {
    return runSubmitRuntimeV2Execute({
      get: input.get,
      set: input.set,
      context: runtimeContext,
      getSessionRevisionToken: input.getSessionRevisionToken,
      sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
      buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
      publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
      persistSessionRecord: input.persistSessionRecord || saveProjectSession,
      appendCheckpointEvent,
      logStoreEvent: input.logStoreEvent,
    });
  }
  if (runtimeV2RunnerKind === "plan") {
    return runSubmitRuntimeV2Plan({
      get: input.get,
      set: input.set,
      context: runtimeContext,
      getSessionRevisionToken: input.getSessionRevisionToken,
      sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
      buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
      publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
      persistSessionRecord: input.persistSessionRecord || saveProjectSession,
      appendCheckpointEvent,
      logStoreEvent: input.logStoreEvent,
    });
  }
  if (runtimeV2RunnerKind === "chat") {
    return runSubmitRuntimeV2Chat({
      get: input.get,
      set: input.set,
      context: runtimeContext,
      getSessionRevisionToken: input.getSessionRevisionToken,
      sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
      buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
      publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
      persistSessionRecord: input.persistSessionRecord || saveProjectSession,
      appendCheckpointEvent,
      logStoreEvent: input.logStoreEvent,
    });
  }
  if (runtimeV2RunnerKind === "workspace_read") {
    return runSubmitRuntimeV2WorkspaceRead({
      get: input.get,
      set: input.set,
      context: runtimeContext,
      getSessionRevisionToken: input.getSessionRevisionToken,
      sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
      buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
      publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
      persistSessionRecord: input.persistSessionRecord || saveProjectSession,
      appendCheckpointEvent,
      logStoreEvent: input.logStoreEvent,
    });
  }
  input.logStoreEvent("runtime_v2_unsupported_intent", {
    turnId: input.context.turnId,
    effectiveIntent: input.context.effectiveRunIntent,
    runtimeIntent: input.context.runtimeRunIntent,
  });
  throw new Error(
    `RUNTIME_V2_UNSUPPORTED_INTENT:${input.context.runtimeRunIntent}`,
  );
}
