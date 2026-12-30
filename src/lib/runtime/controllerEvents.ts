import { normalizeTurnApprovalCapabilities, normalizeTurnCapabilityRestrictions } from "../turnCapabilities";
import type { TurnAggregateV1 } from "./aggregate";
import type {
  RuntimeV2AcceptanceEvidenceRequirementSlot,
  RuntimeV2CompletionRequirement,
  RuntimeV2Strategy,
  RuntimeV2TurnIdentity,
  RuntimeV2RunIdentity,
} from "./contracts";
import type { RuntimeV2EventDraft } from "./events";

export interface RuntimeV2Admission {
  readonly desktopValidationRequested?: true;
  readonly workspaceInstructionContext?: string;
  readonly knowledgeContext?: import("../knowledgeReferences").KnowledgeContextPacket;
  readonly networkRead?: import("../networkRead").NetworkReadPolicy;
  readonly turn: RuntimeV2TurnIdentity;
  readonly run: RuntimeV2RunIdentity;
  readonly strategy: RuntimeV2Strategy;
  readonly objective: string;
  readonly subagentRequirement?: TurnAggregateV1["subagentRequirement"];
  readonly completionRequirement?: RuntimeV2CompletionRequirement;
  readonly capabilityRestrictions?: readonly import("../turnCapabilities").TurnCapability[];
  readonly approvalRequiredCapabilities?: readonly import("../turnCapabilities").TurnCapability[];
  readonly constraints?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly acceptanceCriterionIds?: readonly string[];
  readonly acceptanceEvidenceRequirements?: readonly RuntimeV2AcceptanceEvidenceRequirementSlot[];
  readonly initialPhase?: "preparing" | "observing" | "planning" | "acting" | "validating" | "finalizing";
}

export function admissionDraft(input: RuntimeV2Admission): RuntimeV2EventDraft {
  return {
    type: "turn.admitted",
    ...(typeof input.workspaceInstructionContext === "string" ? { workspaceInstructionContext: input.workspaceInstructionContext } : {}),
    ...(input.knowledgeContext ? { knowledgeContext: input.knowledgeContext } : {}),
    ...(input.networkRead ? { networkRead: input.networkRead } : {}),
    turn: input.turn,
    strategy: input.strategy,
    objective: input.objective,
    ...(input.desktopValidationRequested === true ? { desktopValidationRequested: true } : {}),
    ...(input.subagentRequirement ? { subagentRequirement: input.subagentRequirement } : {}),
    ...(input.completionRequirement ? { completionRequirement: input.completionRequirement } : {}),
    ...(input.capabilityRestrictions !== undefined ? {
      capabilityRestrictions: normalizeTurnCapabilityRestrictions(input.capabilityRestrictions),
    } : {}),
    ...(input.approvalRequiredCapabilities !== undefined ? {
      approvalRequiredCapabilities: normalizeTurnApprovalCapabilities(input.approvalRequiredCapabilities),
    } : {}),
    constraints: input.constraints || [],
    acceptanceCriteria: input.acceptanceCriteria || [],
    ...(input.acceptanceCriterionIds
      ? { acceptanceCriterionIds: input.acceptanceCriterionIds }
      : {}),
    ...(input.acceptanceEvidenceRequirements
      ? {
          acceptanceEvidenceRequirements:
            input.acceptanceEvidenceRequirements,
        }
      : {}),
  };
}

export type RuntimeV2Observation = { id: string; kind: "source" | "tool" | "validation" | "subagent" | "user"; target: string; version?: string | null; unityProjectFragment?: true };

export function observationDraft(input: RuntimeV2Observation, run: RuntimeV2RunIdentity): RuntimeV2EventDraft {
  return {
    type: "observation.recorded",
    run,
    ...(input.unityProjectFragment ? { unityProjectFragment: true } : {}),
    evidence: {
      id: input.id,
      kind: input.kind,
      target: input.target,
      version: input.version || null,
    },
  };
}
