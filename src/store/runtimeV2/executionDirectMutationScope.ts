import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { compilerRepairDiagnostics } from "../../lib/runtime-v2/compilerRepairScope";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { userWriteDirectoryRejection } from "../../lib/runtime-v2/userWriteDirectory";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import { comparableMutationVersion, runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime-v2/validationReceipt";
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
  const createdInTurn = new Set<string>();
  for (const receipt of runtimeV2WorkspaceChangeReceipts(aggregate)) {
    if (receipt.run.turnId !== aggregate.turn.turnId || receipt.run.sessionEpoch !== aggregate.turn.sessionEpoch ||
        receipt.run.sessionKey !== aggregate.turn.sessionKey) continue;
    for (const item of receipt.evidence) {
      if (item.kind !== "mutation") continue;
      const targetId = identity(item.target);
      if (!targetId) continue;
      const nextVersion = comparableMutationVersion(item.version);
      const prevVersion = comparableMutationVersion(item.previousVersion);
      const createdByRequest = receipt.type === "tool.completed" &&
        Boolean(receipt.mutationRequests?.some(request => request.operation === "create" && identity(request.target) === targetId));
      if (nextVersion === "deleted") createdInTurn.delete(targetId);
      else if (prevVersion === "deleted" || createdByRequest) createdInTurn.add(targetId);
    }
  }
  const matchesOperation = (operation: string, requested: string | null, targetId: string) => {
    if (operation === "create" && createdInTurn.has(targetId)) {
      if (input.toolName === "write_file") return true;
      return requested === "create" || requested === "modify";
    }
    if (input.toolName !== "write_file") return operation === requested;
    if (!input.writeFileTarget) return operation === "modify" || operation === "create";
    return operation === (input.writeFileTarget.exists ? "modify" : "create");
  };

  if (contract) {
    const inside = requests.length > 0 && requests.every(request => {
      const targetId = identity(request.target);
      return contract.changes.some(change => change.operation !== "preserve" &&
        matchesOperation(change.operation, request.operation, targetId) &&
        change.targets.some(target => identity(target) === targetId));
    });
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
    const modify = matchesOperation("modify", request.operation, identity(request.target));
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
