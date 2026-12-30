import type { ResolvedRunIntent } from "./runIntent";
import type { RuntimeEngineVersion } from "./runtime/contracts";
import type { TurnCapability } from "./turnCapabilities";

/**
 * The kernel is selected once at Turn admission and never inferred from
 * provider prose. "v2" is the persisted admission marker across releases.
 */
export function selectRuntimeEngineVersionForNewTurn(
  intent: ResolvedRunIntent | null | undefined,
): RuntimeEngineVersion {
  return intent === "execute" ||
      intent === "plan" ||
      isRuntimeV2ChatIntent(intent)
    ? "v2"
    : "legacy";
}

export function isRuntimeV2ChatIntent(
  intent: ResolvedRunIntent | null | undefined,
): boolean {
  return intent === "respond" ||
    intent === "discuss" ||
    intent === "analyze" ||
    intent === "summarize" ||
    intent === "report";
}

/** Network is a capability of Chat; only admitted local sources select analyze. */
export function isRuntimeV2GlobalChatTurn(
  intent: ResolvedRunIntent | null | undefined,
  runWorkspace: string | null | undefined,
  options?: { webSearchEnabled?: boolean; hasAttachedFiles?: boolean },
): boolean {
  return isRuntimeV2ChatIntent(intent) &&
    String(runWorkspace || "").trim().length === 0 &&
    options?.hasAttachedFiles !== true;
}

export function isRuntimeV2WorkspaceReadTurn(
  intent: ResolvedRunIntent | null | undefined,
  runWorkspace: string | null | undefined,
  options?: { webSearchEnabled?: boolean; hasAttachedFiles?: boolean },
): boolean {
  return isRuntimeV2ChatIntent(intent) && (
    String(runWorkspace || "").trim().length > 0 ||
    options?.hasAttachedFiles === true
  );
}

export type RuntimeV2VisibleRunnerKind =
  | "execute"
  | "plan"
  | "chat"
  | "workspace_read";

export function resolveRuntimeV2VisibleRunnerKind(input: {
  readonly effectiveIntent: ResolvedRunIntent | null | undefined;
  readonly runtimeIntent: ResolvedRunIntent | null | undefined;
  readonly runWorkspace: string | null | undefined;
  readonly hasAttachedFiles?: boolean;
  readonly globalFileAccess?: boolean;
  readonly webSearchEnabled?: boolean;
  readonly requiredCapabilities?: readonly TurnCapability[];
  readonly checkpointStrategy?: "chat" | "analyze";
}): RuntimeV2VisibleRunnerKind | null {
  // runtimeIntent is the immutable admission authority. effectiveIntent is
  // retained only as diagnostic input; a later UI projection must never
  // redirect the admitted Turn or force it back to another executor.
  if (input.runtimeIntent === "execute") return "execute";
  if (input.runtimeIntent === "plan") return "plan";
  if (!isRuntimeV2ChatIntent(input.runtimeIntent)) return null;
  if (input.checkpointStrategy) return input.checkpointStrategy === "analyze" ? "workspace_read" : "chat";
  if (input.hasAttachedFiles === true) return "workspace_read";
  if (!String(input.runWorkspace || "").trim()) {
    return input.globalFileAccess && (input.runtimeIntent === "analyze" ||
      input.requiredCapabilities?.includes("workspace_read")) ? "workspace_read" : "chat";
  }
  // Older submissions did not capture semantic capabilities and used the
  // project-bound strategy for every read-only turn.
  return input.requiredCapabilities === undefined ||
    input.requiredCapabilities.includes("workspace_read") || input.runtimeIntent === "analyze"
    ? "workspace_read"
    : "chat";
}

/** Persisted pre-v2 turns stay readable without a history rewrite. */
export function resolveRuntimeEngineVersion(value: unknown): RuntimeEngineVersion {
  return value === "v2" ? "v2" : "legacy";
}
