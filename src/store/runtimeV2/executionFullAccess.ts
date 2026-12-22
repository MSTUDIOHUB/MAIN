import type { RuntimeV2Command } from "../../lib/runtime-v2";
import type { ShellPermissionDecision } from "../../lib/ipc";
import { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey } from "../../lib/sessionTypes";
import { builtInToolRequiresWorkspace, isGlobalFileTool } from "../../lib/workspaceToolScope";
import { RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** A session grant widens the file boundary of its own admitted local Turn.
 * Neither the tool arguments nor a restored checkpoint can supply the grant. */
export function runtimeV2FullAccess(
  ports: RuntimeV2ExecutionPortsInput,
  command?: RuntimeV2Command,
): boolean {
  const { context } = ports;
  if (!context.fullAccess || !context.runSessionEpoch ||
      context.runtimeRunIntent === "plan" || context.readOnlyStrategy === "chat") return false;
  if (!context.runWorkspace && (context.runScopeKey !== GLOBAL_CHAT_KEY || !context.globalChatRoot ||
      (context.runtimeRunIntent !== "execute" && context.readOnlyStrategy !== "analyze" &&
        context.runtimeRunIntent !== "analyze"))) return false;
  const state = ports.get();
  if (state.fullAccess !== true || state.autoApproveTools !== true ||
      (state.currentWorkspace || "") !== (context.runWorkspace || "") ||
      resolveSessionRuntimeKey(state.currentWorkspace, state.currentSessionId) !== context.runSessionKey) return false;
  const session = state.sessionsByWorkspace?.[context.runScopeKey]?.find(
    (item: { id: number }) => item.id === context.runSessionId,
  );
  const epoch = session?.planLifecycleEpoch ||
    (state.planLifecycle?.sessionKey === context.runSessionKey && state.planLifecycle.sessionEpoch);
  if (epoch !== context.runSessionEpoch) return false;
  const owner = state.harnessRunMarker;
  if (owner?.sessionKey !== context.runSessionKey || owner.turnId !== context.turnId ||
      (owner.status !== "running" && owner.status !== "paused")) return false;
  if (!command) return true;
  const { run } = command;
  return run.sessionKey === context.runSessionKey && run.sessionEpoch === context.runSessionEpoch &&
    run.turnId === context.turnId && owner.runId === run.runId;
}

/** Never use the desktop's last selected project as Global Chat's working directory. */
export function runtimeV2FileRoot(ports: RuntimeV2ExecutionPortsInput, command?: RuntimeV2Command): string {
  return ports.context.runWorkspace ||
    (runtimeV2FullAccess(ports, command) ? ports.context.globalChatRoot || "" : "");
}

export function resolveRuntimeV2FullAccessBuiltIn(
  ports: RuntimeV2ExecutionPortsInput,
  source: string,
  executionName: string,
  command?: RuntimeV2Command,
): { fullAccess: boolean; denial?: { allowed: false; reason: string; allowExternalLocalRead: false } } {
  const fullAccess = source === "built_in" && !!command && runtimeV2FullAccess(ports, command);
  if (!ports.context.runWorkspace && !fullAccess && source === "built_in" &&
      builtInToolRequiresWorkspace(executionName)) {
    return {
      fullAccess: false,
      denial: { allowed: false, reason: "Global Chat requires active Full Access for this tool.", allowExternalLocalRead: false },
    };
  }
  return { fullAccess };
}

export function resolveRuntimeV2ShellTarget(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command | undefined,
  exposedName: string,
  fullAccess: boolean,
): { fullCommand: boolean; workspace: string } | { denial: { allowed: false; reason: string; allowExternalLocalRead: false } } {
  const fullCommand = fullAccess && exposedName === "run_command";
  const workspace = fullCommand ? runtimeV2FileRoot(ports, command) : ports.context.runWorkspace || "";
  if (!workspace.trim()) {
    return { denial: { allowed: false, reason: "No authorized directory is available for this command.", allowExternalLocalRead: false } };
  }
  return { fullCommand, workspace };
}

export function fullAccessCriticalShellDecision(
  fullCommand: boolean,
  decision: ShellPermissionDecision | undefined,
  disabledRiskLevels: string[],
  manualReview?: {
    allowed: false;
    reason: string;
    allowExternalLocalRead: boolean;
    approvalRequired: boolean;
    risk: string;
    localFileReadPath?: string;
    approvalRequiredCapability?: "workspace_read" | "workspace_write" | "command" | "external_interaction" | "network";
  } | null,
) {
  if (!fullCommand || decision?.riskLevel !== "critical") return null;
  if (disabledRiskLevels.includes("destructive")) {
    return { allowed: false as const, reason: "Destructive operations are disabled.", allowExternalLocalRead: false as const };
  }
  return {
    ...(manualReview || {}),
    allowed: false as const,
    approvalRequired: true as const,
    risk: "destructive" as const,
    reason: "This command requires one-time approval.",
    allowExternalLocalRead: false as const,
    shellPermissionDecision: decision,
  };
}

export function resolveRuntimeV2ToolNativeRoot(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command | undefined,
  toolName: string,
): string {
  const nativeRoot = isGlobalFileTool(toolName, true) || RUNTIME_V2_ATTACHMENT_READ_TOOL_NAMES.has(toolName)
    ? runtimeV2FileRoot(ports, command) : ports.context.runWorkspace || "";
  if (!nativeRoot && isGlobalFileTool(toolName, true)) throw new Error("FULL_ACCESS_OWNER_CHANGED");
  return nativeRoot;
}

export function runtimeV2FullAccessOption(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command | undefined,
  signal: AbortSignal,
): { fullAccess?: () => true } {
  if (!runtimeV2FullAccess(ports, command)) return {};
  return {
    fullAccess: () => {
      signal.throwIfAborted();
      if (!runtimeV2FullAccess(ports, command)) throw new Error("FULL_ACCESS_OWNER_CHANGED");
      return true;
    },
  };
}
