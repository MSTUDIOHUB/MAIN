import { classifyPtyCommandFailure } from "./devServerRuntime";
import { type BrowserInteractionEvidence } from "./workflowModels";
import { type PlanGoalFacetContract } from "./planAuthoringContract";
import { type PlanStructuredEvidenceFact } from "./planStructuredEvidence";
import type { PlanCoverageObligation } from "./planCoverageContract";
import { type PlanSourceObservation } from "./planSourceObservation";
import { type PlanEvidenceComponent } from "./planEvidenceComponents";

export type { PlanStructuredEvidenceFact } from "./planStructuredEvidence";

export type { PlanCandidateChange } from "./planContract";

export interface PlanEvidenceFact {
  id: string;
  tool: string;
  target: string;
  summary: string;
  /** Typed contracts kept outside the bounded display summary. */
  structuredFacts?: PlanStructuredEvidenceFact[];
  sourceObservations?: PlanSourceObservation[];
  hash: string;
}

export interface PlanEvidenceBundle {
  bundleId: string;
  hash: string;
  turnId: string;
  objective: string;
  /** Frozen identities shared with the Plan authoring contract. */
  goalFacets?: PlanGoalFacetContract[];
  constraints: string[];
  facts: PlanEvidenceFact[];
  /** Source owners observed during planning; broader than deterministic changes. */
  observedTargets?: string[];
  changeTargets: string[];
  verificationTargets: string[];
  /** Runtime-owned defect/contract relationships that a Plan must close. */
  coverageObligations?: PlanCoverageObligation[];
  /** Runtime-owned independent evidence units; no G semantics are inferred. */
  evidenceComponents?: PlanEvidenceComponent[];
}

const COMMAND_EVIDENCE_TOOLS = new Set(["run_command", "execute_command"]);

export function commandResultLooksSuccessful(toolName: string, result: string): boolean {
  if (!COMMAND_EVIDENCE_TOOLS.has(toolName)) return true;
  try {
    const parsed = JSON.parse(result);
    const exitCode = parsed?.exitCode ?? parsed?.code ?? parsed?.status;
    if (typeof exitCode === "number") return exitCode === 0;
    if (typeof parsed?.success === "boolean") return parsed.success;
  } catch {
    // Plain-text adapters are accepted unless they carry a clear failure marker.
  }
  return !/\b(exit\s*code\s*[=:]\s*[1-9]\d*|command failed|error:)\b/i.test(result);
}

export type CommandResultOutcome = "succeeded" | "failed" | "running";

/** One lifecycle interpretation shared by evidence, UI, and durable context. */
export function classifyCommandResultOutcome(
  toolName: string,
  result: string,
): CommandResultOutcome {
  if (toolName === "execute_command" && classifyPtyCommandFailure(result).kind === "pty_occupied") {
    return "running";
  }
  return commandResultLooksSuccessful(toolName, result) ? "succeeded" : "failed";
}

function structuredStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, 50);
}

/** Parse the browser adapter result without inferring success from prose. */
export function parseBrowserInteractionEvidence(result: string): BrowserInteractionEvidence | null {
  try {
    const parsed = JSON.parse(result);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const actions = Array.isArray(record.actions)
      ? record.actions.flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const action = item as Record<string, unknown>;
          const kind = String(action.kind || action.type || "").trim();
          const target = String(action.target || action.value || action.selector || "").trim();
          if (!kind && !target) return [];
          const beforeState = action.beforeState && typeof action.beforeState === "object" && !Array.isArray(action.beforeState)
            ? action.beforeState as BrowserInteractionEvidence["actions"][number]["beforeState"]
            : null;
          const afterState = action.afterState && typeof action.afterState === "object" && !Array.isArray(action.afterState)
            ? action.afterState as BrowserInteractionEvidence["actions"][number]["afterState"]
            : null;
          return [{
            ...(String(action.id || "").trim() ? { id: String(action.id).trim() } : {}),
            kind: kind || "action",
            target,
            succeeded: action.ok === true || action.success === true,
            ...(beforeState ? { beforeState } : {}),
            ...(afterState ? { afterState } : {}),
            ...(typeof action.stateChanged === "boolean" ? { stateChanged: action.stateChanged } : {}),
            ...(Array.isArray(action.changedFields)
              ? { changedFields: action.changedFields.map((field) => String(field || "").trim()).filter(Boolean).slice(0, 24) }
              : {}),
            ...(Array.isArray(action.nativeChangedFields)
              ? { nativeChangedFields: action.nativeChangedFields.map((field) => String(field || "").trim()).filter(Boolean).slice(0, 24) }
              : {}),
            ...(Array.isArray(action.effectChangedFields)
              ? { effectChangedFields: action.effectChangedFields.map((field) => String(field || "").trim()).filter(Boolean).slice(0, 24) }
              : {}),
            ...(typeof action.effectStateChanged === "boolean"
              ? { effectStateChanged: action.effectStateChanged }
              : {}),
          }];
        }).slice(0, 50)
      : [];
    const assertions = Array.isArray(record.assertions)
      ? record.assertions.flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const assertion = item as Record<string, unknown>;
          const kind = String(assertion.kind || assertion.type || "").trim();
          const target = String(assertion.target || assertion.value || assertion.selector || "").trim();
          if (!kind && !target) return [];
          const detail = String(assertion.detail || "").trim();
          return [{
            kind: kind || "assertion",
            target,
            passed: assertion.passed === true,
            ...(detail ? { detail } : {}),
            ...(String(assertion.afterActionId || assertion.actionId || "").trim()
              ? { afterActionId: String(assertion.afterActionId || assertion.actionId).trim() }
              : {}),
            ...(typeof assertion.beforePassed === "boolean"
              ? { beforePassed: assertion.beforePassed }
              : {}),
            ...(typeof assertion.changedAfterAction === "boolean"
              ? { changedAfterAction: assertion.changedAfterAction }
              : {}),
            ...(typeof assertion.causallyLinked === "boolean"
              ? { causallyLinked: assertion.causallyLinked }
              : {}),
            ...(assertion.actual !== undefined ? { actual: assertion.actual } : {}),
          }];
        }).slice(0, 50)
      : [];
    return {
      actions,
      assertions,
      pageErrors: structuredStringList(record.pageErrors),
      consoleErrors: structuredStringList(record.consoleErrors),
    };
  } catch {
    return null;
  }
}

/** Keep the distinction between a captured frame, a rendered assertion,
 * and a successful action that changed an asserted state. */
export function validationObservations(toolName: string, output: unknown, captured: boolean) {
  const ui = toolName === "browser_evaluate" || toolName === "computer_use"
    ? parseBrowserInteractionEvidence(typeof output === "string" ? output : JSON.stringify(output)) : null;
  const postAction = ui?.assertions.some(check => check.passed &&
    (check.causallyLinked ?? (check.changedAfterAction && check.beforePassed === false)) &&
    ui.actions.some(action => action.succeeded && (check.afterActionId ? action.id === check.afterActionId : ui.actions.length === 1)));
  const rendered = ui?.assertions.some(check => check.passed && check.target &&
    (["visible", "in_viewport", "near", "rect_changed", "window"].includes(check.kind) ||
      (check.kind === "hidden" || check.kind === "not_window") && check.beforePassed === false));
  return {
    ...(captured && { captured: true as const }),
    ...(postAction && { postAction: true as const }),
    ...(rendered && { rendered: true as const }),
  };
}
