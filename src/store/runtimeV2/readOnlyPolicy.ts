import { normalizeNetworkRead } from "../../lib/networkRead";
import { isRuntimeV2ChatIntent, resolveRuntimeV2VisibleRunnerKind } from "../../lib/runtimeEngineSelection";
import { RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES, RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export function isReadOnlyContext(input: Pick<RuntimeV2ExecutionPortsInput, "context">): boolean {
  return isRuntimeV2ChatIntent(input.context.runtimeRunIntent);
}

/** A selected Skill has its own confined resource reader. It does not make
 * an otherwise file-free Global Chat attachment a local path operation. */
export function artifactHasFileSource({ context }: Pick<RuntimeV2ExecutionPortsInput, "context">) {
  return Boolean(context.runWorkspace || context.turnInputContextSignals?.attachedFilePaths?.length ||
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
