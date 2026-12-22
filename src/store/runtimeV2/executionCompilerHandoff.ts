import { canonicalJson } from "../../lib/canonicalJson";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { isRuntimeV2EditorDiagnosticRepair } from "../../lib/runtime-v2/editorConsoleEvidence";
import { hasPendingDirectExecutionWork } from "../../lib/runtime-v2/executeEvidence";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { runtimeV2PendingGuidance } from "../../lib/runtime-v2/guidance";
import { deriveRuntimeV2TerminalAcceptanceFacts, type RuntimeV2TerminalAcceptanceFacts } from "../../lib/runtime-v2/terminalFacts";
import { pendingTurnTaskTargets } from "../../lib/runtime-v2/turnTaskReceipt";
import { currentCSharpPrerequisite, deriveUnityCompilation, restrictedCSharpCheck } from "../../lib/runtime-v2/unityCompilation";
import { deriveRuntimeV2ValidationBoundary, runtimeV2ValidationHasObservedDrift } from "../../lib/runtime-v2/validationReceipt";
import { unresolvedDirectChecks } from "../../lib/runtime-v2/validationRetry";
import { deriveRuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";

/** A launch failure or exit code cannot identify a product defect. An
 * observed discrepancy on delivered bytes warrants a decision. A corrected
 * harness can repeat the same comparison without reusing its old digest. */
function hasCurrentIsolatedMismatch(facts: RuntimeV2TerminalAcceptanceFacts, workspace: string) {
  const mismatches = new Set<string>();
  for (const test of facts.isolatedTests) {
    if (!test.current || !test.expectedOutputDigest) continue;
    const sources = Object.fromEntries(test.sources.map(source => [
      normalizeValidationWorkspaceCwd(source.path, workspace), source.version,
    ]));
    if (!facts.deliveredFiles.some(path => Object.prototype.hasOwnProperty.call(sources, path))) continue;
    const key = canonicalJson([sources, test.expectedOutputDigest]);
    if (test.outcome === "output_mismatch") mismatches.add(key);
    if (test.outcome === "output_matched") mismatches.delete(key);
  }
  return mismatches.size > 0;
}

/** An environment gap can end ordinary verification only when nothing
 * actionable remains. Typed user requirements and contracts keep their
 * own evidence and recovery paths, including a requested Editor wait. */
export function compilerHandoffStatus(aggregate: TurnAggregateV1, offering = false) {
  const requirement = aggregate.objective.completionRequirement;
  if (aggregate.strategy !== "execute" || aggregate.workPlan || aggregate.sealedWorkPlan ||
      aggregate.recovery.exhausted || aggregate.objective.desktopValidationRequested ||
      deriveRuntimeV2ExecutionContract(aggregate) || runtimeV2PendingGuidance(aggregate) ||
      aggregate.subagents.some(job => job.status === "queued" || job.status === "running") ||
      (offering ? pendingTurnTaskTargets(aggregate).length : hasPendingDirectExecutionWork(aggregate)) ||
      isRuntimeV2EditorDiagnosticRepair(aggregate)) return;
  const compilation = deriveUnityCompilation(aggregate);
  const fragment = compilation?.receipt?.result.status === "project_fragment";
  const restricted = !!restrictedCSharpCheck(aggregate);
  if (!compilation || !fragment && !restricted && !currentCSharpPrerequisite(aggregate)) return;
  // Older source-fragment turns have no typed completion requirement.
  if (requirement || !fragment) {
    if (requirement?.kind !== "workspace_change" || requirement.waitForEditorVerification ||
        requirement.requireUnityEditor || requirement.editorDiagnostics || requirement.documentTargets?.length ||
        aggregate.objective.acceptanceEvidenceRequirements?.some(kind => kind && kind !== "static")) return;
  }
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(aggregate);
  if (facts.reviewLedger.pendingBlockingCount || facts.reviewLedger.breaksAcceptance ||
      facts.automatedValidations.currentFailedCount || facts.automatedValidations.missingRequiredCount ||
      facts.unityChecks.some(check => check.kind === "shader_import" ? check.status !== "passed" : check.verifiedByUnityValidation) ||
      unresolvedDirectChecks(aggregate).length || deriveRuntimeV2ValidationCorrectionWindow(aggregate).active ||
      hasCurrentIsolatedMismatch(facts, aggregate.turn.workspaceKey) ||
      runtimeV2ValidationHasObservedDrift(aggregate,
        deriveRuntimeV2ValidationBoundary(aggregate, facts.deliveredFiles).validatedMutationVersions)) return;
  return { fragment, restricted, delivered: facts.deliveredFiles.length > 0 };
}
