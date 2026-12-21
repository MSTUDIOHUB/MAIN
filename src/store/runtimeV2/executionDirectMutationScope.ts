import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { compilerRepairDiagnostics } from "../../lib/runtime-v2/compilerRepairScope";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { userWriteDirectoryRejection } from "../../lib/runtime-v2/userWriteDirectory";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import { isWorkspaceMutationToolCall, resolveWorkspaceMutationRequests } from "../../lib/workspaceMutationTools";
import { normalizeWorkspacePathIdentity } from "../../lib/workspacePaths";
import { normalizeRuntimeV2WorkspacePath } from "./executionProviderContext";
import type { RuntimeV2PlanToolAuthorizationResult } from "./executionPlanAuthorization";

/** A direct Execute contract owns exact file operations. Without one,
 * a diagnostic can still narrow an otherwise available edit. This check
 * grants no source lease or permission and runs again after write preflight. */
export function directMutationScopeRejection(
  aggregate: TurnAggregateV1 | null,
  input: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly target: string;
    readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
  },
  workspace: string,
): RuntimeV2PlanToolAuthorizationResult | null {
  if (!aggregate) return null;
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const requests = resolveWorkspaceMutationRequests(input.toolName, input.args, input.target);
  const restriction = isWorkspaceMutationToolCall(input.toolName, input.args) &&
    userWriteDirectoryRejection(aggregate, requests.map(request => request.target));
  if (restriction) return {
    allowed: false, reason: restriction, failureKind: "not_authorized", reasonCode: "user_write_directory",
  };
  const identity = (path: string) => normalizeWorkspacePathIdentity(normalizeRuntimeV2WorkspacePath(path, workspace));
  const matchesOperation = (operation: string, requested: string | null) => {
    if (input.toolName !== "write_file") return operation === requested;
    if (!input.writeFileTarget) return operation === "modify" || operation === "create";
    return operation === (input.writeFileTarget.exists ? "modify" : "create");
  };

  if (contract) {
    const inside = requests.length > 0 && requests.every(request =>
      contract.changes.some(change => change.operation !== "preserve" &&
        matchesOperation(change.operation, request.operation) &&
        change.targets.some(target => identity(target) === identity(request.target))));
    return inside ? null : {
      allowed: false,
      reason: "The recorded execution contract does not authorize this exact file operation. Revise the contract from new evidence before broadening its scope.",
      failureKind: "not_authorized",
      reasonCode: "execution_contract_mutation_scope",
    };
  }

  const diagnostics = compilerRepairDiagnostics(aggregate, deriveUnityCompilation(aggregate));
  for (const request of requests) {
    const repair = diagnostics.find(item => identity(request.target) === identity(item.path));
    if (!repair) continue;
    const modify = matchesOperation("modify", request.operation);
    if (!repair.ready || !modify) return {
      allowed: false,
      reason: repair.allowed && modify
        ? "Read the exact compiler diagnostic line at its current source version before making this change."
        : "A compiler diagnostic alone does not authorize this additional file operation. Preserve the requested scope.",
      failureKind: "not_authorized",
      reasonCode: "compiler_repair_scope",
    };
  }
  return null;
}
