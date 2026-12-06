import type { PlanGoalFacetContract } from "./planAuthoringContract";

export interface PlanEvidenceComponent {
  id: string;
  evidenceRefs: string[];
  ownerRefs: string[];
  relationRefs: string[];
  /** Q-backed components must be assigned; exact orphan observations are optional. */
  requiredForClosure: boolean;
  /** True only when runtime-owned Q edges expose a causal or mismatch relation. */
  supportsDiagnosis: boolean;
}

export interface PlanGoalEvidenceBasis {
  goalRef: string;
  componentRef: string;
  evidenceRefs: string[];
  ownerRefs: string[];
  relationRefs: string[];
  diagnosisRefs: string[];
}

export interface PlanGoalEvidenceDiagnosisLike {
  id: string;
  certainty: "observed" | "inferred" | "hypothesis";
  evidenceRefs: string[];
  goalRefs: string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))];
}

function setsEqual(left: readonly string[], right: readonly string[]): boolean {
  const a = unique(left).sort();
  const b = unique(right).sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Validate the model-authored semantic G -> B mapping against runtime-owned B
 * components. Runtime verifies identities and independence, but never guesses
 * which component semantically belongs to a user's goal.
 */
export function validatePlanGoalEvidenceBases(input: {
  facets: readonly PlanGoalFacetContract[];
  components: readonly PlanEvidenceComponent[];
  mappings: readonly PlanGoalEvidenceBasis[];
  diagnoses: readonly PlanGoalEvidenceDiagnosisLike[];
  diagnosisRequired: boolean;
}): string[] {
  const failures: string[] = [];
  const goalIds = new Set(input.facets.map((goal) => goal.id));
  const componentById = new Map(input.components.map((component) => [component.id, component]));
  const diagnosisById = new Map(input.diagnoses.map((diagnosis) => [diagnosis.id, diagnosis]));
  const componentOwners = new Map<string, string>();

  for (const [index, mapping] of input.mappings.entries()) {
    const label = mapping.componentRef || String(index + 1);
    if (!goalIds.has(mapping.goalRef)) failures.push(`typed_goal_evidence_goal_invalid:${label}`);
    const component = componentById.get(mapping.componentRef);
    if (!component) {
      failures.push(`typed_goal_evidence_component_invalid:${label}`);
      continue;
    }
    const previousGoal = componentOwners.get(component.id);
    if (previousGoal && previousGoal !== mapping.goalRef) {
      failures.push(`typed_goal_evidence_component_reused:${component.id}:${previousGoal},${mapping.goalRef}`);
    } else if (previousGoal) {
      failures.push(`typed_goal_evidence_component_duplicate:${component.id}`);
    } else {
      componentOwners.set(component.id, mapping.goalRef);
    }
    if (!setsEqual(mapping.evidenceRefs, component.evidenceRefs)) {
      failures.push(`typed_goal_evidence_refs_mismatch:${component.id}`);
    }
    if (!setsEqual(mapping.ownerRefs, component.ownerRefs)) {
      failures.push(`typed_goal_evidence_owners_mismatch:${component.id}`);
    }
    if (!setsEqual(mapping.relationRefs, component.relationRefs)) {
      failures.push(`typed_goal_evidence_relations_mismatch:${component.id}`);
    }
    const mappedDiagnoses = unique(mapping.diagnosisRefs)
      .map((reference) => diagnosisById.get(reference));
    if (mappedDiagnoses.some((diagnosis) => !diagnosis)) {
      failures.push(`typed_goal_evidence_diagnosis_invalid:${component.id}`);
    }
    for (const diagnosis of mappedDiagnoses) {
      if (!diagnosis) continue;
      if (!diagnosis.goalRefs.includes(mapping.goalRef)) {
        failures.push(`typed_goal_evidence_diagnosis_goal_mismatch:${component.id}:${diagnosis.id}`);
      }
      if (!component.evidenceRefs.every((reference) => diagnosis.evidenceRefs.includes(reference))) {
        failures.push(`typed_goal_evidence_diagnosis_evidence_mismatch:${component.id}:${diagnosis.id}`);
      }
    }
    if (component.supportsDiagnosis || input.diagnosisRequired) {
      const confirmed = mappedDiagnoses.some((diagnosis) =>
        !!diagnosis && diagnosis.certainty !== "hypothesis" &&
        component.evidenceRefs.every((reference) => diagnosis.evidenceRefs.includes(reference))
      );
      if (!confirmed) failures.push(`typed_goal_evidence_diagnosis_missing:${component.id}`);
    }
  }

  for (const component of input.components) {
    if (component.requiredForClosure && !componentOwners.has(component.id)) {
      failures.push(`typed_goal_evidence_component_unmapped:${component.id}`);
    }
  }
  for (const goal of input.facets) {
    if (!input.mappings.some((mapping) => mapping.goalRef === goal.id)) {
      failures.push(`typed_goal_evidence_basis_missing:${goal.id}`);
    }
  }
  return unique(failures);
}
