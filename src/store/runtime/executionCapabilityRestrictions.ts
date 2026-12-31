import { MAIN_CONTROL_TOOLS, MANAGED_SESSION_OPERATIONS } from "../../lib/mainOperations";
import { normalizeTurnApprovalCapabilities, normalizeTurnCapabilityRestrictions, type TurnCapability } from "../../lib/turnCapabilities";
import { classifyKnownBuiltInTool, type ToolRiskLevel } from "../../lib/toolCapabilities";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES, RUNTIME_V2_SOURCE_READ_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { isInvestigationOnlyExecute } from "../../lib/runtime/completionRequirement";

/** Replay authority wins over mutable context. Missing legacy restrictions
 * retain the prior contract; model requirements never become permissions. */
export function runtimeV2CapabilityRestrictions(input: RuntimeV2ExecutionPortsInput): readonly TurnCapability[] {
  const aggregate = aggregateForCurrentTurn(input);
  return normalizeTurnCapabilityRestrictions(aggregate
    ? aggregate.objective.capabilityRestrictions
    : input.context.capabilityRestrictions);
}

/** A manual-review requirement only narrows the admitted invocation. */
export function runtimeV2ApprovalRequiredCapabilities(input: RuntimeV2ExecutionPortsInput): readonly TurnCapability[] {
  const aggregate = aggregateForCurrentTurn(input);
  return normalizeTurnApprovalCapabilities(aggregate
    ? aggregate.objective.approvalRequiredCapabilities
    : input.context.approvalRequiredCapabilities);
}

/** Reuse the catalog's risk classification. Opaque executors cannot prove
 * they will respect a narrower write/network/command restriction, so approval
 * cannot make them exceptions. Known file tools remain distinct from shell. */
export function runtimeV2ForbiddenToolCapability(input: {
  readonly restrictions: readonly TurnCapability[];
  readonly toolName: string;
  readonly risk: ToolRiskLevel | null;
  readonly source?: "built_in" | "mcp" | "skill" | null;
  readonly editorObservation?: boolean;
}): TurnCapability | null {
  // Managed dispatch is not an opaque shell: the child receives these
  // exact limits before bootstrap, including future approval requirements.
  if (input.source === "built_in" && (MANAGED_SESSION_OPERATIONS as readonly string[]).includes(input.toolName)) {
    return input.restrictions.includes("external_interaction") ? "external_interaction" : null;
  }
  const control = input.source === "built_in" && MAIN_CONTROL_TOOLS.get(input.toolName);
  if (control) {
    // These calls use narrow host APIs. Connecting an arbitrary configured
    // server and guiding an existing run remain opaque, unlike a new run.
    if (control !== "connect_mcp" && control !== "refresh_mcp" && control !== "guide_run") {
      return input.restrictions.find(item => item === "external_interaction" ||
        (item === "workspace_read" && (control === "open_file" || control === "refresh_skills"))) ?? null;
    }
  }
  const mutation = isWorkspaceMutationToolName(input.toolName);
  const opaque = !mutation && ["shell", "external_write", "browser_control", "desktop_control", "destructive"].includes(input.risk || "");
  for (const restriction of input.restrictions) {
    if (restriction === "workspace_read" && (
      input.toolName === "inspect_images" || input.toolName === "read_command_output" || input.toolName === "wait_command_job" || RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(input.toolName) || RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(input.toolName) || input.editorObservation ||
      input.risk === "local_file_read" || opaque
    )) return restriction;
    if (restriction === "workspace_write" && (
      mutation || input.risk === "workspace_write" || opaque
    )) return restriction;
    if (restriction === "command" && opaque) return restriction;
    if ((restriction === "network" || restriction === "external_interaction") && (
      input.source === "mcp" || input.risk === "external_read" || opaque
    )) return restriction;
  }
  return null;
}

/** Plan's fixed built-in read surface uses the same predicate without
 * constructing another authorization registry or consulting model prose. */
export function runtimeV2BuiltinCapabilityRestriction(
  restrictions: readonly TurnCapability[], toolName: string,
): TurnCapability | null {
  return runtimeV2ForbiddenToolCapability({ restrictions, toolName, risk: classifyKnownBuiltInTool(toolName), source: "built_in" });
}


export function runtimeV2KnowledgeMayFetch(
  restrictions: readonly TurnCapability[],
  approvalRequired: readonly TurnCapability[],
): boolean {
  return !runtimeV2BuiltinCapabilityRestriction(restrictions, "web_fetch") &&
    !runtimeV2BuiltinCapabilityRestriction(approvalRequired, "web_fetch");
}

export function runtimeV2InvestigationWriteRejection(
  input: RuntimeV2ExecutionPortsInput,
  hasScopedCall: boolean,
  exposedName: string,
): string | null {
  if (!hasScopedCall || !isInvestigationOnlyExecute(aggregateForCurrentTurn(input))) return null;
  if (!isWorkspaceMutationToolName(exposedName) && classifyKnownBuiltInTool(exposedName) !== "workspace_write") return null;
  return input.context.phaseLanguage === "en"
    ? "This turn is an investigation without workspace write scope. Report findings and recommendations without modifying workspace files."
    : "本轮为调查分析任务，不包含工作区文件写入范围。请基于调查结果直接给出结论与建议，不要修改工作区文件。";
}
