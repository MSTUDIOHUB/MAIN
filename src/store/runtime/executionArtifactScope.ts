import { isInvestigationOnlyExecute } from "../../lib/runtime/completionRequirement";
import { CREATE_ARTIFACT_TOOL_NAME, supportsChatArtifact } from "../../lib/runtime/workspaceReadPolicy";
import type { RuntimeV2Command } from "../../lib/runtime";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { artifactHasFileSource, hasLoadedExecutableScriptSkill } from "./readOnlyPolicy";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export function artifactScopeDenial(
  ports: RuntimeV2ExecutionPortsInput, toolName: string, source: string | null, command?: RuntimeV2Command,
): string | undefined {
  const aggregate = aggregateForCurrentTurn(ports);
  const requirement = aggregate?.objective.completionRequirement;
  if (requirement?.kind === "requested_operation" && requirement.channel === "artifact" &&
      !hasLoadedExecutableScriptSkill({
        aggregate,
        liveMessages: ports.live?.messages,
        skillCatalog: ports.context.skillCatalog,
        hasExecutionAccess: Boolean(ports.context.runWorkspace?.trim() || ports.context.fullAccess),
      }) &&
      (source !== "built_in" || !supportsChatArtifact(toolName, artifactHasFileSource(ports)))) {
    if (toolName === "read_file") return "No local input files in this turn. Read Skill references with load_skill using skill_id and resource.";
    return "A conversation attachment cannot perform project writes, run scripts or control external services.";
  }
  if (toolName === CREATE_ARTIFACT_TOOL_NAME && (source !== "built_in" || command?.kind !== "execute_tool" ||
      aggregate?.strategy !== "execute" || aggregate.workPlan || aggregate.sealedWorkPlan || isInvestigationOnlyExecute(aggregate))) {
    return "Creating an attachment requires a direct execution turn.";
  }
}
