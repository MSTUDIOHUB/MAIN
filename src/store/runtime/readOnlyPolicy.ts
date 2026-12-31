import type { AgentMessage } from "../../lib/agentMessages";
import { isExecutableScriptSkillEntry, resolveSkillId, type SkillCatalogSnapshot } from "../../lib/agentSkills";
import { normalizeNetworkRead } from "../../lib/networkRead";
import type { TurnAggregateV1 } from "../../lib/runtime";
import { isRuntimeV2ChatIntent, resolveRuntimeV2VisibleRunnerKind } from "../../lib/runtimeEngineSelection";
import { RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES, RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** Check whether an admitted script-backed Skill has already been loaded via
 * load_skill in the current turn, independent of execution access. */
export function hasAnyLoadedExecutableScriptSkill(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly liveMessages?: readonly AgentMessage[];
  readonly skillCatalog?: SkillCatalogSnapshot | null;
}): boolean {
  if (!input.skillCatalog?.entries.length) return false;
  const scriptSkillIds = new Set(
    input.skillCatalog.entries.filter(isExecutableScriptSkillEntry).map((entry) => entry.id),
  );
  if (scriptSkillIds.size === 0) return false;
  if (input.liveMessages?.length) {
    for (const window of runtimeV2TranscriptSkillGuidanceWindows(input.liveMessages)) {
      try {
        const parsedKey = JSON.parse(window.documentKey);
        if (Array.isArray(parsedKey) && typeof parsedKey[0] === "string" && scriptSkillIds.has(parsedKey[0])) {
          return true;
        }
      } catch {
        // Ignore malformed document keys.
      }
      const resolved = resolveSkillId(input.skillCatalog, window.readTarget.skill_id);
      if (resolved && scriptSkillIds.has(resolved)) return true;
    }
  }
  for (const event of input.aggregate?.events || []) {
    if (input.aggregate?.run && "run" in event && event.run.runId !== input.aggregate.run.identity.runId) continue;
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    if (event.presentation?.toolName !== "load_skill") continue;
    if (event.skillLoad) {
      if (event.skillLoad.hasExecutableScripts && scriptSkillIds.has(event.skillLoad.skillId)) {
        return true;
      }
      continue;
    }
    if (typeof event.modelContent === "string") {
      try {
        const parsed = JSON.parse(event.modelContent);
        if (
          (parsed?.type === "skill.loaded" || parsed?.type === "skill.resource") &&
          typeof parsed.id === "string" &&
          scriptSkillIds.has(parsed.id)
        ) {
          return true;
        }
      } catch {
        // Malformed modelContent does not qualify as a loaded Skill.
      }
      continue;
    }
    const target = event.presentation?.target?.split(" / ")[0]?.trim();
    if (target) {
      const resolved = resolveSkillId(input.skillCatalog, target);
      if (resolved && scriptSkillIds.has(resolved)) return true;
    }
  }
  return false;
}

/** Check whether an admitted script-backed Skill has already been loaded via
 * load_skill in the current turn with execution access available. */
export function hasLoadedExecutableScriptSkill(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly liveMessages?: readonly AgentMessage[];
  readonly skillCatalog?: SkillCatalogSnapshot | null;
  readonly hasExecutionAccess: boolean;
}): boolean {
  return input.hasExecutionAccess && hasAnyLoadedExecutableScriptSkill(input);
}

export interface ArtifactTurnSurface {
  readonly isArtifactChannel: boolean;
  readonly hasLoadedScriptSkill: boolean;
  readonly escapedViaScriptSkill: boolean;
  readonly strictArtifactSurface: boolean;
}

export function resolveArtifactTurnSurface(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly liveMessages?: readonly AgentMessage[];
  readonly skillCatalog?: SkillCatalogSnapshot | null;
  readonly hasExecutionAccess: boolean;
}): ArtifactTurnSurface {
  const requirement = input.aggregate?.objective.completionRequirement;
  const isArtifactChannel =
    requirement?.kind === "requested_operation" &&
    requirement.channel === "artifact";
  const hasLoadedScriptSkill = hasAnyLoadedExecutableScriptSkill(input);
  const escapedViaScriptSkill =
    isArtifactChannel && input.hasExecutionAccess && hasLoadedScriptSkill;
  return {
    isArtifactChannel,
    hasLoadedScriptSkill,
    escapedViaScriptSkill,
    strictArtifactSurface: isArtifactChannel && !escapedViaScriptSkill,
  };
}

export function isReadOnlyContext(input: Pick<RuntimeV2ExecutionPortsInput, "context">): boolean {
  return isRuntimeV2ChatIntent(input.context.runtimeRunIntent);
}

/** A selected Skill has its own confined resource reader. It does not make
 * an otherwise file-free Global Chat attachment a local path operation. */
export function artifactHasFileSource({ context }: Pick<RuntimeV2ExecutionPortsInput, "context">) {
  return Boolean(context.turnInputContextSignals?.attachedFilePaths?.length ||
    context.turnInputContextSignals?.mentionedFilePaths?.length ||
    (context.semanticIntent?.requiredCapabilities ?? context.requiredCapabilities)?.includes("workspace_read"));
}

/** The runner resolves this from the admission ledger on restore. */
export function readOnlyNetworkPolicy(input: Pick<RuntimeV2ExecutionPortsInput, "context">) {
  return normalizeNetworkRead(input.context.networkRead);
}

/** Web tools inherit the tool call's abort signal and remaining lifecycle budget. */
export function runtimeV2WebToolOptions(
  input: Pick<RuntimeV2ExecutionPortsInput, "lifecycleDeadlineAt" | "now">,
  toolName: string,
  signal: AbortSignal,
): { webSearchSignal?: AbortSignal; webSearchTimeoutMs?: number } {
  if (toolName !== "web_search" && toolName !== "web_fetch") return {};
  return {
    webSearchSignal: signal,
    ...(Number.isFinite(input.lifecycleDeadlineAt)
      ? { webSearchTimeoutMs: Math.max(1, Math.min(15_000, Math.floor(Number(input.lifecycleDeadlineAt) - input.now()))) }
      : {}),
  };
}

export function isChatContext(input: Pick<RuntimeV2ExecutionPortsInput, "context">): boolean {
  const context = input.context;
  if (context.readOnlyStrategy) return context.readOnlyStrategy === "chat";
  return resolveRuntimeV2VisibleRunnerKind({
    effectiveIntent: context.effectiveRunIntent,
    runtimeIntent: context.runtimeRunIntent,
    runWorkspace: context.runWorkspace,
    globalFileAccess: !!context.globalChatRoot && context.fullAccess,
    hasAttachedFiles: !!(context.turnInputContextSignals?.attachedFilePaths?.length || context.turnInputContextSignals?.mentionedFilePaths?.length),
    requiredCapabilities: context.requiredCapabilities,
  }) === "chat";
}

export function runtimeV2ChatToolNames(input: Pick<RuntimeV2ExecutionPortsInput, "context">): ReadonlySet<string> {
  const names = new Set<string>();
  if (readOnlyNetworkPolicy(input).enabled) {
    for (const name of RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES) names.add(name);
  }
  const knowledge = input.context.knowledgeContext;
  const hasWorkspace = !!input.context.runWorkspace?.trim();
  if (knowledge && knowledge.state !== "error" && knowledge.state !== "stale" &&
    knowledge.references.some(reference => reference.kind !== "base" || reference.activationMode !== "workspace_active" ||
      (hasWorkspace && !!reference.presetId))) {
    for (const name of RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES) names.add(name);
  }
  if (input.context.skillCatalog?.explicitSkillIds.length) names.add("load_skill");
  return names;
}
