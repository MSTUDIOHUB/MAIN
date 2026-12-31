import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2NormalizedToolCall } from "./contracts";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractSlots } from "./executionContract";
import {
  deriveRuntimeV2ExecutionContractMutationCoverage,
  runtimeV2ContractSlotForCall,
  runtimeV2ContractValidationAttempts,
  runtimeV2ContractValidationInvocation,
} from "./executionContractCoverage";
import { runtimeV2PendingGuidance } from "./guidance";
import { INSPECT_IMAGES } from "./imageAcceptance";
import { currentRuntimeV2ArtifactDelivery } from "./skillArtifactEscape";
import { requiresUnityCorrection } from "./unityCompilation";
import { resolveRuntimeV2DirectExecuteValidationAuthority } from "./validationReceipt";

export function directContractValidationAuthority(state: TurnAggregateV1, call: RuntimeV2NormalizedToolCall) {
  const contract = deriveRuntimeV2ExecutionContract(state);
  const slot = contract && runtimeV2ContractSlotForCall(contract, call.name, call.arguments, state.turn.workspaceKey);
  const authority = resolveRuntimeV2DirectExecuteValidationAuthority({
    aggregate: state,
    turnId: state.turn.turnId,
    objective: state.objective,
    validationId: call.id,
    checkedCriterionIds: call.arguments.criterion_ids ?? slot?.check.criterionIds,
    ...(!contract && call.name === INSPECT_IMAGES && call.arguments.review !== undefined && {
      artifactImageTargets: [...currentRuntimeV2ArtifactDelivery(state).files.keys()],
    }),
  });
  if (!authority) return;
  return contract && slot && slot.check.kind !== "unity_playmode"
    ? { ...authority, contractSlot: { revision: contract.revision, slotId: slot.slotId } }
    : authority;
}

export function nextDirectContractValidation(state: TurnAggregateV1) {
  if (state.strategy !== "execute" || state.workPlan || state.phase !== "validating" ||
      runtimeV2PendingGuidance(state) || requiresUnityCorrection(state)) return;
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract || deriveRuntimeV2ExecutionContractMutationCoverage(state).pendingTargets.length) return;
  const attempts = runtimeV2ContractValidationAttempts(state, contract);
  for (const { check, slotId } of runtimeV2ExecutionContractSlots(contract)) {
    if (attempts.has(slotId) || (check.kind === "desktop" && !state.objective.desktopValidationRequested)) continue;
    const invocation = runtimeV2ContractValidationInvocation(check);
    if (!invocation) continue;
    const authority = resolveRuntimeV2DirectExecuteValidationAuthority({
      aggregate: state,
      turnId: state.turn.turnId,
      objective: state.objective,
      validationId: `contract:${contract.revision}:${slotId}`,
      checkedCriterionIds: check.criterionIds,
    });
    if (!authority) return;
    return {
      ...invocation,
      validationAuthority: { ...authority, contractSlot: { revision: contract.revision, slotId } },
    };
  }
}
