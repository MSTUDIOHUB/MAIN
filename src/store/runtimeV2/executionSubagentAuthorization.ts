import { isSkillVisibleToModel } from "../../lib/agentSkills";
import type { RuntimeV2SubagentJob } from "../../lib/runtime-v2/contracts";
import { analyzeValidationCommand } from "../../lib/validationContract";
import {
  runtimeV2ToolApprovalCapability,
  runtimeV2ToolCapabilityRestriction,
} from "./executionAuthorizationContext";
import {
  authorizeToolForCurrentTurn,
  childScopeAllows,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import {
  MUTATION_CHILD_TOOL_NAMES,
  READ_ONLY_CHILD_TOOL_NAMES,
  VALIDATION_CHILD_TOOL_NAMES,
} from "./executionSubagentPolicy";

export async function childToolAllowed(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly name: string;
  readonly args: Record<string, unknown>;
}): Promise<boolean> {
  if (runtimeV2ToolCapabilityRestriction(input.ports, input.name, input.args)) return false;
  // Child effects have no independent human ActionRequest owner. A matching
  // action must return to the parent and use its exact per-call review gate.
  if (runtimeV2ToolApprovalCapability(input.ports, input.name, input.args)) return false;
  if (READ_ONLY_CHILD_TOOL_NAMES.has(input.name)) {
    if (input.name === "load_skill") {
      if (input.args.operation === "list") {
        return !!input.ports.context.skillCatalog?.entries.some((entry) =>
          isSkillVisibleToModel(input.ports.context.skillCatalog, entry.id)
        );
      }
      return isSkillVisibleToModel(
        input.ports.context.skillCatalog,
        String(input.args.skill_id || ""),
      );
    }
    return childScopeAllows(input.job, input.args);
  }
  if (MUTATION_CHILD_TOOL_NAMES.has(input.name)) {
    return input.job.taskKind === "implement" &&
      input.job.accessMode === "write";
  }
  if (
    input.job.taskKind !== "validate" ||
    input.job.proactiveKey ||
    !VALIDATION_CHILD_TOOL_NAMES.has(input.name)
  ) {
    return false;
  }
  if (input.name === "run_command") {
    const analysis = analyzeValidationCommand(
      String(input.args.command ?? input.args.cmd ?? ""),
      { cwd: String(input.args.cwd ?? input.args.workdir ?? ".") },
    );
    if (
      analysis.spec?.kind !== "finite_command" ||
      !childScopeAllows(input.job, { cwd: analysis.spec.cwd || "." })
    ) {
      return false;
    }
  }
  return (await authorizeToolForCurrentTurn(
    input.ports,
    input.name,
    input.args,
  )).allowed;
}
