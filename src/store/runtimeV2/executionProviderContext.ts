import {
  deriveProviderAdapterCapabilities,
  deriveStreamSettings,
} from "../../lib/providerLaneSettings";
import {
  DEFAULT_PROVIDER_LANE_PROFILE_V1,
  approvedRuntimeV2PlanContinuation,
  deriveRuntimeV2PlanExecutionCoverage,
  workPlanValidationTool,
  deriveRuntimeV2PlanExecutionFrontier,
  deriveRuntimeV2PlanSourceFreshness,
  deriveRuntimeV2ReviewDispositionLedger,
  deriveRuntimeV2ValidationBoundary,
  runtimeV2DirectExecuteContractCoverage,
  type ProviderLaneProfileV1,
  type RuntimeV2Event,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { deriveUnityCompilation, unresolvedUnityEditorCheck } from "../../lib/runtime-v2/unityCompilation";
import { runtimeV2DocumentReadback } from "../../lib/runtime-v2/documentReadback";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime-v2/validationAttempt";
import { analyzeValidationCommand } from "../../lib/validationContract";
import { projectLanguageChecks } from "../../lib/projectValidationOptions";
import { runtimeV2DirectExecuteMutationTargets, runtimeV2ValidationHasObservedDrift } from "../../lib/runtime-v2/validationReceipt";
import { latestRuntimeV2DirectExecuteValidationSequence } from "../../lib/runtime-v2/executeEvidence";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { isProjectBaselineForWorkspace } from "../../lib/workspaceAdmission";
import {
  aggregateForCurrentTurn,
  approvedPlanForCurrentTurn,
} from "./executionAggregate";
import { RUNTIME_V2_CONTEXT_ANCHOR_PREFIX, hasSentProviderBoundary, upsertRuntimeV2ContextAnchor } from "./executionProviderAnchors";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { approvedCrossFileUnityCorrectionVersion } from "./executionPlanAuthorization";
import { resolveApprovedRuntimeV2WorkPlanFromAggregate } from "./workPlanAdapter";
import { collaborationRole } from "./sessionCollaborationTools";
import type {
  RuntimeV2ExecutionPortsInput,
} from "./executionTypes";

export function containsProviderTextEnvelopePrompt(
  language: "zh" | "en",
  toolRequired: boolean,
): string {
  if (language === "en") {
    return toolRequired
      ? "Native tools are unavailable for this request. A structured tool call is required now. Output `<tool_call>{\"name\":\"tool_name\",\"arguments\":{}}</tool_call>` with valid JSON and no prose."
      : "Native tools are unavailable for this request. If a tool is needed, output `<tool_call>{\"name\":\"tool_name\",\"arguments\":{}}</tool_call>` with valid JSON and no prose.";
  }
  return toolRequired
    ? "本次请求不使用原生工具，当前阶段必须提交一个结构化工具调用。只输出完整的 `<tool_call>{\"name\":\"tool_name\",\"arguments\":{}}</tool_call>` JSON 调用块，不要混入说明文字。"
    : "本次请求不使用原生工具。若需要工具，只输出一个完整的 `<tool_call>{\"name\":\"tool_name\",\"arguments\":{}}</tool_call>` JSON 调用块，不要混入说明文字。";
}

export function baseProviderProfile(state: any): ProviderLaneProfileV1 {
  const settings = deriveStreamSettings(state.config);
  const adapterCapabilities = deriveProviderAdapterCapabilities(settings);
  const nativeTools =
    String(settings.toolProtocol || "auto").toLowerCase() !== "xml" &&
    adapterCapabilities.nativeToolRoundTrip;
  return {
    ...DEFAULT_PROVIDER_LANE_PROFILE_V1,
    nativeTools,
    requiredToolChoice: false,
    textToolEnvelope: true,
  };
}

export function recordApprovedPlanContext(
  input: RuntimeV2ExecutionPortsInput,
  aggregate = aggregateForCurrentTurn(input),
  offeredTools?: ReadonlySet<string>,
) {
  const prefix = `${RUNTIME_V2_CONTEXT_ANCHOR_PREFIX} approved-work-plan]`;
  const messages = input.live.messages;
  let existing = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "system" && typeof message.content === "string" && message.content.startsWith(prefix)) {
      existing = i;
      break;
    }
  }
  const approved = resolveApprovedRuntimeV2WorkPlanFromAggregate(aggregate);
  const approvalEvent = aggregate && approved && [...aggregate.events].reverse().find(
    (event): event is Extract<RuntimeV2Event, { type: "work_plan.approved" }> =>
      event.type === "work_plan.approved" &&
      event.run.sessionKey === approved.commit.review.sessionKey &&
      event.run.sessionEpoch === approved.commit.review.sessionEpoch &&
      event.run.turnId === approved.commit.review.turnId &&
      event.run.runId === approved.commit.review.runId &&
      event.run.parentRunId === approved.commit.review.parentRunId &&
      event.workPlan.id === approved.commit.authority.id &&
      event.workPlan.revision === approved.commit.authority.revision &&
      event.workPlan.digest === approved.commit.authority.digest &&
      event.workPlan.projectionHash === approved.commit.authority.projectionHash,
  );
  if (!aggregate || !approved || !approvalEvent) {
    if (existing >= 0) {
      const revoked = "Previous WorkPlan approval is no longer effective. Do not execute any action based on that approval.";
      if (existing === messages.length - 1 && !hasSentProviderBoundary(messages[existing]!) &&
          !messages.slice(0, existing).some(m => m.role === "system" && String(m.content).startsWith(prefix))) {
        messages.pop();
      } else {
        upsertRuntimeV2ContextAnchor(input.live, { key: "approved-work-plan", content: revoked });
      }
    }
    return null;
  }
  const continuation = approvedRuntimeV2PlanContinuation(aggregate.events)?.continuation;
  const content = [
    continuation
      ? "MAIN verified the exact previously approved WorkPlan for the current continuation. Execute only its remaining bounded steps and validations under the current request's restrictions. Carry forward the confirmed choices and committed progress. Earlier interview answers supplied information, not execution approval. Changed plans, out-of-scope actions and separately gated high-risk operations still require their own approval. Existing source leases and tool permission checks remain in force. Execute continuously without pausing for routine confirmation between steps: resolve minor in-scope ambiguities with sound engineering judgment and briefly note the rationale, stopping to ask only for destructive/irreversible actions, security-sensitive changes, out-of-scope edits, or genuinely contradictory plan blockers."
      : "The user has already separately approved this exact WorkPlan through MAIN's plan-review request. This independent plan-review approval is effective now: execute only its bounded steps and validations. Earlier interview answers supplied information, not execution approval. Changed plans, out-of-scope actions and separately gated high-risk operations still require their own approval. Existing source leases and tool permission checks remain in force. Execute continuously without pausing for routine confirmation between steps: resolve minor in-scope ambiguities with sound engineering judgment and briefly note the rationale, stopping to ask only for destructive/irreversible actions, security-sensitive changes, out-of-scope edits, or genuinely contradictory plan blockers.",
    JSON.stringify({
      status: "approved_for_execution",
      approvalReceipt: {
        eventType: approvalEvent.type,
        eventId: approvalEvent.eventId,
        sequence: approvalEvent.sequence,
        at: approvalEvent.at,
        requestId: approved.commit.review.requestId,
        owner: {
          sessionKey: approvalEvent.run.sessionKey,
          sessionEpoch: approvalEvent.run.sessionEpoch,
          turnId: approvalEvent.run.turnId,
          runId: approvalEvent.run.runId,
          parentRunId: approvalEvent.run.parentRunId,
        },
        authority: approved.commit.authority,
        documentRef: approved.commit.artifact.documentRef ?? null,
      },
      objective: approved.plan.draft.objective,
      ...(approved.plan.decisionJournal ? { confirmedChoices: approved.plan.decisionJournal } : {}),
      summary: approved.plan.draft.summary,
      findings: approved.plan.draft.findings,
      steps: approved.plan.draft.steps,
      validations: approved.plan.draft.validations,
      risks: approved.plan.draft.risks,
      assumptions: approved.plan.draft.assumptions,
    }),
  ].join("\n\n");
  // Keep the immutable approval in the cacheable prefix. Only the decision
  // instruction at the end carries the changing execution frontier.
  upsertRuntimeV2ContextAnchor(input.live, { key: "approved-work-plan", content });
  const freshness = deriveRuntimeV2PlanSourceFreshness(aggregate);
  const frontier = deriveRuntimeV2PlanExecutionFrontier(aggregate);
  const coverage = deriveRuntimeV2PlanExecutionCoverage(aggregate);
  const reviewLedger = deriveRuntimeV2ReviewDispositionLedger(aggregate);
  const compileFailed = unresolvedUnityEditorCheck(aggregate)?.result.status === "failed";
  const compilerRepairTargets = compileFailed
    ? deriveUnityCompilation(aggregate)?.targets.filter(target => approvedCrossFileUnityCorrectionVersion(aggregate, target)) || []
    : [];
  const outstandingChecks = coverage?.missingRequiredValidationIndexes.map(index => {
    const check = approved.plan.draft.validations[index]!;
    const tool = workPlanValidationTool(check.kind);
    return {
      id: `V${index + 1}`, tool, kind: check.kind,
      ...(tool && offeredTools ? { available: offeredTools.has(tool) } : {}),
      ...(check.command ? { command: check.command, cwd: check.cwd ?? "." } : {}),
      expectedOutcome: check.expectedOutcome,
    };
  }) ?? [];
  const interactionPending = outstandingChecks.some(check => check.kind === "desktop" || check.kind === "browser");
  const manualVerificationOnly = !!frontier?.validationReady &&
    !!coverage &&
    coverage.missingRequiredValidationIndexes.length === 0 &&
    approved.plan.draft.validations.some(validation => !validation.required);
  const sessionCollaboration = !!collaborationRole(input);
  const delegableReadySteps = frontier && !sessionCollaboration
    ? frontier.steps
        .filter((step) => step.status === "ready" && step.operation !== "preserve")
        .map((step) => ({
          stepId: `S${step.stepIndex + 1}`,
          operation: step.operation,
          targets: step.targets,
        }))
    : [];
  const pendingBlockingFindings = reviewLedger.pendingBlockingFindings.map((finding) => ({
    findingId: finding.findingId,
    jobId: finding.jobId,
    targetPaths: finding.targetPaths,
    statement: finding.statement,
  }));
  const pendingTargets = frontier
    ? [...new Set([
        ...frontier.readyMutationTargets,
        ...frontier.steps
          .filter((step) => step.status !== "completed" && step.operation !== "preserve")
          .flatMap((step) => step.targets),
      ])]
    : [];
  return {
    approvalKey: approvalEvent.eventId,
    pendingTargets,
    frontierInstruction: [
      "Approved WorkPlan progress:",
      JSON.stringify({
        sourceFreshness: freshness ? {
          allFresh: freshness.allFresh,
          missingTargets: freshness.missingTargets,
          staleTargets: freshness.staleTargets,
          unversionedTargets: freshness.unversionedTargets,
        } : null,
        executionFrontier: frontier ? {
          appliedStepIndexes: frontier.completedStepIndexes,
          readyStepIndexes: frontier.readyStepIndexes,
          blockedStepIndexes: frontier.blockedStepIndexes,
          readyMutationTargets: frontier.readyMutationTargets,
          ...(!sessionCollaboration && { delegableReadySteps }),
          ...(compilerRepairTargets.length > 0 ? { compilerRepairTargets } : {}),
          validationReady: frontier.validationReady && !compileFailed,
          passedChecks: coverage?.passedRequiredValidationIndexes.map(index => `V${index + 1}`),
          outstandingChecks,
        } : null,
        ...(pendingBlockingFindings.length > 0 ? { pendingBlockingFindings } : {}),
      }),
      "An applied step has recorded changes. The reviewed validation checks its behavior.",
      compileFailed ? "Resolve the current compiler diagnostics before PlayMode. Use an independently ready approved target or a listed compiler repair target with current source."
        : pendingBlockingFindings.length > 0
        ? "Independently verify every pending [BLOCKING] review finding against current source or tests rather than agreeing blindly: repair confirmed defects within authorized scope (repaired) or refute false positives with evidence (falsified), and call resolve_review_finding before concluding."
        : manualVerificationOnly
        ? "All planned file changes are applied and no required automated checks remain. Write the final summary clearly separating completed automated checks (if any) from the user-confirmed manual/external verification checklist; never claim automated tests passed when none ran."
        : frontier?.validationReady
        ? outstandingChecks.length ? [
          "Address the outstanding checks. Optional reviews and unrelated commands cannot close them.",
          interactionPending ? "Use the listed interaction tool with an in-scope action and observable post-action checks. A screenshot, file size or shell probe cannot substitute for its receipt." : "",
          "If verification is unavailable or the plan conflicts with the requested scope, explain the precise gap and request a decision. Do not repeat failed probes or expand scope.",
        ].filter(Boolean).join(" ") : "All required checks have current receipts."
        : sessionCollaboration
        ? "Follow the approved WorkPlan frontier and dependency order."
        : "Follow the approved WorkPlan frontier and dependency order; independent ready steps may execute directly or via bounded implement subagents with exact non-overlapping targets.",
    ].join(" "),
  };
}

/** Resolve only a finite validator that already belongs to the Turn's sealed
 * authority. Workspace manifests cannot silently promote a convenient build
 * command into acceptance evidence. A direct Execute contract is as binding
 * here as an approved WorkPlan: after mutation MAIN can force the model onto
 * the validator it explicitly promised instead of reopening tool selection. */
export function preferredFiniteValidationCommand(
  input: RuntimeV2ExecutionPortsInput,
): string {
  const aggregate = aggregateForCurrentTurn(input);
  const approved = approvedPlanForCurrentTurn(input);
  const coverage = aggregate
    ? deriveRuntimeV2PlanExecutionCoverage(aggregate)
    : null;
  const approvedValidation = approved && coverage
    ? coverage.missingRequiredValidationIndexes
      .map((index) => approved.plan.draft.validations[index])
      .find((validation) =>
        validation?.kind === "finite_command" &&
        String(validation.command || "").trim()
      )
    : approved?.plan.draft.validations.find((validation) =>
      validation.required &&
      validation.kind === "finite_command" &&
      String(validation.command || "").trim()
    );
  const approvedCommand = String(approvedValidation?.command || "").trim();
  if (approvedCommand) return approvedCommand;
  // Once every required WorkPlan validator has a current passing receipt,
  // do not reopen the first command merely because it remains in the sealed
  // catalog. Completion owns the next transition.
  if (approved && coverage) return "";
  const contract = deriveRuntimeV2ExecutionContract(
    aggregate,
  );
  const missing = aggregate ? runtimeV2DirectExecuteContractCoverage(aggregate).missingValidationIndexes : [];
  const contractedValidation = contract?.validations.find((validation, index) =>
    missing.includes(index) && validation.kind === "finite_command" &&
    String(validation.command || "").trim()
  );
  return String(contractedValidation?.command || "").trim();
}

/** Project scripts are suggestions for the next decision. Acceptance still
 * requires a matching validation receipt under the current authority. */
export function projectFiniteValidationCommands(input: Pick<RuntimeV2ExecutionPortsInput, "context">, state?: TurnAggregateV1 | null) {
  if (state && runtimeV2DocumentReadback(state)) return [];
  const baseline = input.context.projectBaselineContext;
  if (!isProjectBaselineForWorkspace(baseline, input.context.runWorkspace || "")) return [];
  const paths = state ? runtimeV2DirectExecuteMutationTargets(state) : [];
  const languageChecks = paths.length && baseline.anchors && baseline.topology ? projectLanguageChecks(baseline, paths) : [];
  if (languageChecks.length) return languageChecks.filter(check => !paths.includes(check.manifestPath));
  // Do not assign a front-end script to an unrelated backend change just
  // because both projects live in the same workspace.
  if (paths.some(path => !/\.(?:[cm]?[jt]sx?|vue|svelte|html|css|sass|scss|less|json|mdx?)$/i.test(path)) ||
      paths.includes("package.json")) return [];
  return baseline.facts.scripts.flatMap(script => {
    if (!script.invocation || script.provenance.path !== "package.json") return [];
    const spec = analyzeValidationCommand(script.invocation).spec;
    return spec?.kind === "finite_command" ? [{ command: spec.command, capability: spec.capability,
      manifestPath: script.provenance.path, manifestVersion: script.provenance.contentHash }] : [];
  });
}

export function projectValidationRecoveryReceipt(aggregate: TurnAggregateV1 | null): string {
  if (!aggregate?.run) return "";
  const runId = aggregate.run.identity.runId;
  const commands = new Map(aggregate.events.flatMap(event => event.type === "command.scheduled" &&
    event.run.runId === runId && (event.command.payload.projectValidationManifestVersion || event.command.payload.unityPlayModeBinding ||
      (event.command.kind === "execute_validation" && Number.isInteger(event.command.payload.retryValidationSequence)))
    ? [[event.command.idempotencyKey, event.command.payload] as const] : []));
  const result = [...aggregate.events].reverse().find(event => event.type === "validation.completed" &&
    event.run.runId === runId && commands.has(event.idempotencyKey));
  if (result?.type !== "validation.completed" || result.mutationBoundarySequence !== deriveRuntimeV2ValidationBoundary(aggregate, []).mutationBoundarySequence) return "";
  const payload = commands.get(result.idempotencyKey);
  if (result.passed && result.commandScope?.reason) {
    return "[Project validation receipt] The command exited successfully with limited scope (" + result.commandScope.reason +
      "). Covered changes " + JSON.stringify(result.commandScope.targets.slice(0, 8)) + ". Check the remaining changes directly.";
  }
  // A runtime recheck has no assistant tool call. Its successful receipt
  // otherwise never reaches the next decision after the prior failure.
  if (Number.isInteger(payload?.retryValidationSequence) && result.passed) {
    if (result.run.attemptId !== aggregate.run.identity.attemptId ||
        latestRuntimeV2DirectExecuteValidationSequence(aggregate) !== result.sequence ||
        runtimeV2ValidationHasObservedDrift(aggregate, result.validatedMutationVersions ?? [])) return "";
    const args = (payload?.arguments ?? {}) as Record<string, unknown>;
    const invocation = JSON.stringify({ command: result.presentation?.target, cwd: getShellToolCwd(args) });
    return `[Project validation receipt] MAIN reran the failed check after the latest changes. It passed for the current files. ${invocation}`;
  }
  const status = result.passed ? "passed" : isRuntimeV2ValidationAttempt(result) ? "failed" : "not executed";
  const details = payload?.unityPlayModeBinding && !result.passed ? result.presentation?.message : undefined;
  return [`[Project validation receipt] ${result.presentation?.target || "run_command"}: ${status}${result.failureReasonCode ? ` (${result.failureReasonCode})` : ""}.`,
    details].filter(Boolean).join("\n");
}

export function normalizeRuntimeV2WorkspacePath(
  value: string,
  workspace: string,
): string {
  let normalized = value.trim()
    .replace(/^file:\s+/i, "")
    .replace(/^file:\/\//i, "")
    .replace(/^file:(?=\/)/i, "")
    .replace(/\\/g, "/")
    .replace(/^(["'`])([\s\S]*)\1$/, "$2")
    .replace(/^\.\//, "");
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep a literal percent sign usable when the diagnostic is not a URI.
  }
  const root = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return root && normalized.startsWith(`${root}/`)
    ? normalized.slice(root.length + 1)
    : normalized;
}
