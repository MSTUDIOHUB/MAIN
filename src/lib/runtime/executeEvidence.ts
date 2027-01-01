import { commandReproductions } from "./commandReproduction";
import { currentRuntimeV2ArtifactDelivery } from "./skillArtifactEscape";
import { hasExecutableLanguageValidationRule } from "../projectValidationOptions";
import { isWorkspaceMutationToolName } from "../workspaceMutationTools";
import { INSPECT_IMAGES, MAX_REVIEW_IMAGES, MAX_IMAGE_FINDINGS_LENGTH } from "./imageAcceptance";
import { nativeImageExports } from "./imageDelivery";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { runtimeV2DocumentReadback, verifiedDirectDocumentReadbackSequence } from "./documentReadback";
import { unresolvedDirectChecks } from "./validationRetry";
import { requiresUnityCorrection, verifiedDirectUnityBuild, verifiedUnityConsoleRepair } from "./unityCompilation";
import { isRuntimeV2EditorDiagnosticRepair } from "./editorConsoleEvidence";
import { runtimeV2UnityPlayModeCovered } from "./unityPlayMode";
import type {
  RuntimeV2AcceptanceEvidenceRequirementSlot,
} from "./contracts";
import type { RuntimeV2Event } from "./events";
import {
  deriveRuntimeV2ExecutionContractCoverage,
  deriveRuntimeV2ExecutionContractMutationCoverage,
  runtimeV2ContractValidationAttempts,
} from "./executionContractCoverage";
import { deriveRuntimeV2ExecutionContract, RUNTIME_V2_FILE_ASSERTION_TOOL_NAME, scheduledCommandsByKey } from "./executionContract";
import { getShellToolCwd } from "../toolExecutionContract";
import { analyzeValidationCommand, checkedSourceFiles, unityValidationInvocations } from "../validationContract";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { validationRunnerUnavailable } from "./validationRunnerUnavailable";
import { isRuntimeV2UnexecutedToolReceipt } from "./toolReceipt";
import { hasPendingRuntimeV2ImplementationTasks, latestTurnTaskReceipt, pendingTurnTaskTargets } from "./turnTaskReceipt";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "./fileIdentity";
import { canonicalJson } from "../canonicalJson";
import {
  comparableMutationVersion,
  deriveRuntimeV2ValidationBoundary,
  directOutcomeIds,
  isRuntimeV2FileVersion,
  runtimeV2DirectExecuteAuthorityDigest,
  runtimeV2DirectExecuteCriterionIds,
  runtimeV2DirectExecuteMutationTargets,
  runtimeV2WorkspaceChangeReceipts,
  latestRuntimeV2WorkspaceChange,
  runtimeV2ValidationBoundaryMatchesCurrent,
} from "./validationReceipt";

export interface RuntimeV2ExecutePhaseTransition {
  readonly from: "observing" | "acting" | "validating";
  readonly to: "acting" | "validating";
  readonly reason:
    | "pending_mutation_call"
    | "pending_validation_call"
    | "mutation_committed"
    | "unvalidated_mutation_pending"
    | "validation_failed"
    | "delegated_mutation_active"
    | "delegated_mutation_committed"
    | "contract_targets_pending"
    | "checklist_targets_pending"
    | "contract_validation_pending";
}

export function hasPendingDirectExecutionContractTargets(
  state: TurnAggregateV1,
): boolean {
  return state.strategy === "execute" &&
    !state.workPlan &&
    Boolean(deriveRuntimeV2ExecutionContract(state)) &&
    deriveRuntimeV2ExecutionContractMutationCoverage(state).pendingTargets.length > 0;
}

/** Direct edits can be checked between batches without closing the remaining
 * checklist. Plans and execution contracts keep their own validation gates. */
export function directInterimCheckMutation(
  state: TurnAggregateV1, mutation = latestRuntimeV2WorkspaceChange(state), contract = deriveRuntimeV2ExecutionContract(state),
) {
  return state.strategy === "execute" && !state.workPlan && !state.sealedWorkPlan && !contract &&
    mutation && state.run && isSameCanonicalRunIdentity(mutation.run, state.run.identity) ? mutation : null;
}

export function hasPendingDirectExecutionWork(state: TurnAggregateV1): boolean {
  if (hasPendingDirectExecutionContractTargets(state)) return true;
  if (!hasPendingRuntimeV2ImplementationTasks(state)) return false;
  // Progress notes written before a verified change can be stale. A
  // completed repair may still need separate behavioral validation.
  const list = latestTurnTaskReceipt(state);
  return state.strategy !== "execute" || !!state.workPlan || !list ||
    list.event.sequence >= (latestRuntimeV2WorkspaceChange(state)?.sequence ?? -1) ||
    pendingTurnTaskTargets(state).length > 0 ||
    !(verifiedUnityConsoleRepair(state) || runtimeV2DirectExecuteReadyForConclusion(state));
}

export interface RuntimeV2ExecutePhaseTransitionInput {
  /**
   * Tool capability classification belongs to the adapter. The Runtime core
   * consumes only this provider-neutral predicate and never branches on a
   * provider, model, natural-language response, or hard-coded tool list.
   */
  readonly isMutationToolName: (toolName: string) => boolean;
}

export function hasCompletedRuntimeV2InitialObservation(
  state: TurnAggregateV1,
): boolean {
  let boundaryIndex = -1;
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (
      event.type === "work_plan.approved" ||
      event.type === "run.started"
    ) {
      boundaryIndex = index;
      break;
    }
  }
  const scheduled = new Set(
    state.events
      .slice(boundaryIndex + 1)
      .filter((event): event is Extract<RuntimeV2Event, { type: "command.scheduled" }> =>
        event.type === "command.scheduled" &&
        event.command.kind === "collect_observation"
      )
      .map((event) => event.command.idempotencyKey),
  );
  return state.events.slice(boundaryIndex + 1).some((event) =>
    event.type === "command.completed" &&
    event.status === "succeeded" &&
    scheduled.has(event.idempotencyKey)
  );
}

export function currentPhaseEvents(state: TurnAggregateV1): readonly RuntimeV2Event[] {
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (
      (event.type === "phase.changed" && event.phase === state.phase) ||
      (event.type === "run.started" && event.phase === state.phase)
    ) {
      return state.events.slice(index + 1);
    }
  }
  return [];
}

export function isRuntimeV2ValidationToolCall(
  call: Pick<
    TurnAggregateV1["pendingToolCalls"][number],
    "name" | "arguments"
  >,
): boolean {
  if (call.name === INSPECT_IMAGES) return call.arguments.review !== undefined;
  if (call.name === "run_command") {
    const command = String(
      call.arguments.command || call.arguments.cmd || "",
    ).trim();
    return analyzeValidationCommand(command).spec?.kind ===
      "finite_command";
  }
  return call.name === "browser_evaluate" ||
    call.name === "computer_use";
}

export function latestSequence(values: readonly number[]): number {
  return values.length > 0 ? Math.max(...values) : -1;
}

export interface RuntimeV2ExecuteEvidenceSummary {
  readonly mutationCount: number;
  readonly passedValidationCount: number;
  readonly failedValidationCount: number;
  readonly stalledValidationCount: number;
  readonly failedOperationCount: number;
  readonly failedProviderRequestCount: number;
}

/** Three identical acceptance failures across mutation boundaries prove that
 * edits are not changing the observed defect. This is a semantic no-progress
 * boundary, not a wall-clock or total-step limit: any materially different
 * validation result resets the consecutive count. */
export const RUNTIME_V2_STALLED_VALIDATION_FAILURE_LIMIT = 3;

function validationSupportsRequirement(
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
  requirement: RuntimeV2AcceptanceEvidenceRequirementSlot | undefined,
  linkedOutcome = false,
): boolean {
  if (!event.passed) return false;
  const toolName = event.presentation?.toolName || "";
  if (requirement === "image" || toolName === INSPECT_IMAGES) {
    return requirement === "image" && toolName === INSPECT_IMAGES && linkedOutcome && !!event.observations?.imageReview;
  }
  if (toolName === RUNTIME_V2_FILE_ASSERTION_TOOL_NAME) return !requirement || requirement === "static";
  const interaction =
    toolName === "browser_evaluate" || toolName === "computer_use" ||
    (event.authority?.kind === "direct_execute" && !!event.authority.contractSlot &&
      event.authority.useProjectEditor === true && !!event.authority.expectedTestCaseNames?.length);
  const finite = toolName === "run_command"
    ? analyzeValidationCommand(event.presentation?.target || "").spec
    : null;
  const behavioral =
    interaction ||
    (
      finite?.kind === "finite_command" &&
      (
        finite.capability === "test" ||
        finite.capability === "inline_assertion"
      )
    );
  if (requirement === "static") {
    return interaction || finite?.kind === "finite_command";
  }
  if (requirement === "interaction") return interaction &&
    (!linkedOutcome || event.authority?.useProjectEditor === true || event.observations?.postAction === true);
  if (requirement === "visual") return event.observations?.rendered === true;
  if (requirement === "behavioral") return behavioral;
  // Direct Execute admission preserves the user's objective but does not
  // invent a semantic class from prose. Any real finite validator may cover
  // an absent or durably null unclassified criterion; typed Goal and WorkPlan
  // criteria retain their explicit stronger requirement.
  return interaction || finite?.kind === "finite_command";
}

function validationAuthorityWasAdmitted(
  state: TurnAggregateV1,
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
): boolean {
  const authority = event.authority;
  if (!authority) return false;
  const scheduled = validationCommand(state, event.idempotencyKey);
  if (scheduled?.kind !== "execute_validation" ||
      authority.checkedCriterionIds?.length && scheduled.payload.toolName !== event.presentation?.toolName) return false;
  const admitted = scheduled.payload.validationAuthority;
  if (
    !admitted ||
    typeof admitted !== "object" ||
    Array.isArray(admitted)
  ) {
    return false;
  }
  const value = admitted as Record<string, unknown>;
  const admittedCriterionIds = Array.isArray(value.criterionIds)
    ? value.criterionIds as unknown[]
    : [];
  const admittedTargetPaths = Array.isArray(value.targetPaths)
    ? value.targetPaths as unknown[]
    : [];
  return value.kind === authority.kind &&
    value.id === authority.id &&
    value.revision === authority.revision &&
    value.digest === authority.digest &&
    value.validationId === authority.validationId &&
    canonicalJson(value.checkedCriterionIds ?? null) === canonicalJson(authority.checkedCriterionIds ?? null) &&
    canonicalJson(value.contractSlot ?? null) === canonicalJson(authority.contractSlot ?? null) &&
    canonicalJson(value.expectedTestCaseNames ?? null) === canonicalJson(authority.expectedTestCaseNames ?? null) &&
    value.expectedTestCases === authority.expectedTestCases &&
    value.useProjectEditor === authority.useProjectEditor &&
    admittedCriterionIds.length === authority.criterionIds.length &&
    authority.criterionIds.every((id) =>
      admittedCriterionIds.includes(id)
    ) &&
    admittedTargetPaths.length === authority.targetPaths.length &&
    authority.targetPaths.every((target) =>
      admittedTargetPaths.some((candidate) =>
        sameRuntimeV2File(String(candidate), target, state.turn.workspaceKey)
      )
    );
}

const validationCommands = new WeakMap<TurnAggregateV1, ReturnType<typeof scheduledCommandsByKey>>();

function validationCommand(state: TurnAggregateV1, key: string) {
  const commands = validationCommands.get(state) ?? scheduledCommandsByKey(state);
  validationCommands.set(state, commands);
  return commands.get(key);
}

function isValidationRunnerUnavailableAttempt(
  state: TurnAggregateV1,
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
): boolean {
  if (event.failureKind !== "execution_failed") return false;
  const args = validationCommand(state, event.idempotencyKey)?.payload.arguments as Record<string, unknown> | undefined;
  const command = typeof args?.command === "string" ? args.command.trim() : "";
  return validationRunnerUnavailable(event.presentation?.message || "", command);
}

/** A validator's authority defines an upper bound. Its actual checked
 * inputs and any observed manifest scope may only narrow that set. */
export function checkedMutationTargets(state: TurnAggregateV1,
    event: Extract<RuntimeV2Event, { type: "validation.completed" }>) {
  const authority = event.authority;
  if (!authority) return [];
  const payload = validationCommand(state, event.idempotencyKey)?.payload;
  const args = payload?.arguments as Record<string, unknown> | undefined;
  const files = !authority.contractSlot && payload?.toolName === "run_command" && typeof args?.command === "string"
    ? checkedSourceFiles(args.command, getShellToolCwd(args), state.turn.workspaceKey) : undefined;
  return authority.targetPaths.filter(path => [files, event.commandScope?.targets].every(scope =>
    !scope || scope.some(file => sameRuntimeV2File(file, path, state.turn.workspaceKey))));
}

type ValidationAttempt = Extract<RuntimeV2Event, { type: "validation.completed" }>;
const currentChecks = new WeakMap<TurnAggregateV1, ValidationAttempt[]>();

/** Reconstruct the read -> delivered decision -> verdict chain from the ledger.
 * The read owns the versions. A model claim, stdout or screenshot flag cannot
 * supply them. A later observation of changed pixels supersedes the review. */
export function currentImageReview(state: TurnAggregateV1, event: ValidationAttempt, lastWrite: number) {
  const proof = event.observations?.imageReview;
  if (!proof || !Array.isArray(proof.files) || !proof.files.length || proof.files.length > MAX_REVIEW_IMAGES) return false;
  const read = validationCommand(state, proof.inspectionKey);
  const review = validationCommand(state, event.idempotencyKey);
  if (read?.kind !== "execute_tool" || read.payload.toolName !== INSPECT_IMAGES ||
      review?.payload.toolName !== INSPECT_IMAGES || !isSameCanonicalRunIdentity(read.run, event.run) ||
      !isSameCanonicalRunIdentity(review.run, event.run)) return false;
  const observation = state.events.find(item => item.type === "tool.completed" && item.idempotencyKey === proof.inspectionKey);
  if (observation?.type !== "tool.completed" || observation.status !== "succeeded" || observation.receiptOrigin === "replayed" ||
      observation.sequence <= lastWrite || !isSameCanonicalRunIdentity(observation.run, event.run) ||
      observation.evidence.length !== proof.files.length || !proof.files.every((file, index) =>
        file?.path && /^[a-f0-9]{64}$/.test(file.digest) && observation.evidence[index]?.kind === "tool" &&
        observation.evidence[index].target === file.path && observation.evidence[index].version === file.digest)) return false;
  const decision = state.events.find(item => item.type === "provider.responded" && item.idempotencyKey === proof.providerKey);
  if (decision?.type !== "provider.responded" || decision.sequence <= observation.sequence || decision.sequence >= event.sequence ||
      !isSameCanonicalRunIdentity(decision.run, event.run) ||
      !decision.result.toolCalls.some(call => call.id === review.payload.toolCallId && call.name === INSPECT_IMAGES)) return false;
  const args = review.payload.arguments as { review?: { verdict?: string; findings?: string } } | undefined;
  if (typeof proof.findings !== "string" || !proof.findings.trim() || proof.findings.length > MAX_IMAGE_FINDINGS_LENGTH ||
      typeof args?.review?.findings !== "string" || args.review.findings.trim() !== proof.findings ||
      args.review.verdict !== (event.passed ? "pass" : "fail")) return false;
  return !state.events.some(item => item.sequence > event.sequence && item.type === "tool.completed" &&
    item.presentation?.toolName === INSPECT_IMAGES && item.evidence.some(next =>
      proof.files.some(file => file.path === next.target && file.digest !== next.version)));
}

function reviewedCurrentArtifacts(state: TurnAggregateV1, event: ValidationAttempt) {
  const outputs = currentRuntimeV2ArtifactDelivery(state).files;
  let matched = false;
  for (const file of event.observations?.imageReview?.files ?? []) {
    const target = normalizeRuntimeV2FileIdentity(file.path, state.turn.workspaceKey);
    const output = target && outputs.get(target);
    if (!output) {
      if (file.fileVersion) return false; // A reviewed output disappeared. Reference images are allowed.
      continue;
    }
    // Older file-tool reviews already bind the original bytes at the mutation
    // boundary. Command-only outputs must supply the byte version in the proof.
    const version = file.fileVersion ?? event.validatedMutationVersions?.find(item =>
      sameRuntimeV2File(item.target, file.path, state.turn.workspaceKey))?.version;
    if (comparableMutationVersion(version) !== output.version) return false;
    matched = true;
  }
  return matched;
}

function currentDirectChecks(state: TurnAggregateV1): ValidationAttempt[] {
  const cached = currentChecks.get(state);
  if (cached) return cached;
  const mutationTargets = runtimeV2DirectExecuteMutationTargets(state);
  const requirement = state.objective.completionRequirement;
  const artifact = requirement?.kind === "requested_operation" && requirement.channel === "artifact"
    ? currentRuntimeV2ArtifactDelivery(state) : undefined;
  const commandOutputsOnly = !mutationTargets.length && !!artifact?.files.size;
  const targets = commandOutputsOnly ? [...artifact.files.keys()] : mutationTargets;
  const latestMutationSequence = latestRuntimeV2WorkspaceChange(state)?.sequence ?? -1;
  if (latestMutationSequence < 0 && !commandOutputsOnly) return [];
  const criterionIds = runtimeV2DirectExecuteCriterionIds(state.objective);
  if (criterionIds.length === 0 || !targets.length) return [];
  if (state.objective.completionRequirement?.kind === "workspace_change" &&
      deriveRuntimeV2ValidationBoundary(state, mutationTargets).validatedMutationVersions.some(item => !isRuntimeV2FileVersion(item.version))) return [];
  const expectedDigest = runtimeV2DirectExecuteAuthorityDigest({
    turnId: state.turn.turnId,
    objective: state.objective,
  });
  const validations = state.events.filter((
    event,
  ): event is Extract<RuntimeV2Event, { type: "validation.completed" }> =>
    isRuntimeV2ValidationAttempt(event) &&
    event.sequence > latestMutationSequence
  );
  const checks = validations.filter((event) => {
    const authority = event.authority;
    const image = event.presentation?.toolName === INSPECT_IMAGES;
    if (commandOutputsOnly && !image) return false;
    return (event.passed || event.failureKind === "execution_failed" || event.failureKind === "assertion_failed") &&
      authority?.kind === "direct_execute" && checkedMutationTargets(state, event).length > 0 &&
      authority.id === state.turn.turnId &&
      authority.revision === 1 &&
      authority.digest === expectedDigest &&
      authority.validationId.length > 0 &&
      authority.criterionIds.length > 0 &&
      authority.criterionIds.every((id) => criterionIds.includes(id)) &&
      authority.targetPaths.length > 0 &&
      authority.targetPaths.every(target => targets.some(path => sameRuntimeV2File(path, target, state.turn.workspaceKey))) &&
      validationAuthorityWasAdmitted(state, event) &&
      (!image || currentImageReview(state, event, Math.max(latestMutationSequence, artifact?.latestDeliverySequence ?? -1)) &&
        (!artifact || reviewedCurrentArtifacts(state, event))) &&
      event.evidence.some((evidence) => evidence.kind === "validation") &&
      runtimeV2ValidationBoundaryMatchesCurrent({
        aggregate: state,
        targetPaths: commandOutputsOnly ? [] : authority.targetPaths,
        mutationBoundarySequence: event.mutationBoundarySequence,
        validatedMutationVersions: event.validatedMutationVersions,
      });
  });
  currentChecks.set(state, checks);
  return checks;
}

export function currentDirectExecuteValidationPasses(state: TurnAggregateV1): ValidationAttempt[] {
  const validPasses = currentDirectChecks(state).filter(event => event.passed);
  // The overall verdict waits for correction. Individual outcomes can still
  // show an independent pass while the failed check is being investigated.
  if (validPasses.length === 0 || deriveRuntimeV2ExecutionContract(state)) return validPasses;
  const latestPassSequence = Math.max(
    ...validPasses.map((event) => event.sequence),
  );
  if (
    state.events.some((event) =>
      event.sequence > latestPassSequence && isRuntimeV2ValidationAttempt(event) &&
      !event.passed &&
      !isValidationRunnerUnavailableAttempt(state, event)
    )
  ) {
    return [];
  }
  return validPasses;
}

export function runtimeV2DirectExecuteContractCoverage(state: TurnAggregateV1) {
  return deriveRuntimeV2ExecutionContractCoverage(state, currentDirectExecuteValidationPasses(state));
}

/** A failed invocation repaired in this run can establish a narrow smoke
 * check for one untyped entry point. It cannot discharge an explicit test,
 * a reviewed plan, another edit or any outstanding validator failure. */
export function directReproductionCheck(state: TurnAggregateV1) {
  if (state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.objective.desktopValidationRequested || state.objective.acceptanceEvidenceRequirements?.some(Boolean) ||
      runtimeV2DirectExecuteCriterionIds(state.objective).length !== 1 ||
      deriveRuntimeV2ExecutionContract(state) || isRuntimeV2EditorDiagnosticRepair(state)) return;
  const targets = runtimeV2DirectExecuteMutationTargets(state);
  if (targets.length !== 1) return;
  const mutation = latestRuntimeV2WorkspaceChange(state);
  if (!mutation || state.events.some(event => event.sequence > mutation.sequence &&
      isRuntimeV2ValidationAttempt(event) && !event.passed)) return;
  const boundary = deriveRuntimeV2ValidationBoundary(state, targets);
  if (!runtimeV2ValidationBoundaryMatchesCurrent({ aggregate: state, targetPaths: targets, ...boundary })) return;
  return commandReproductions(state).find(item => item.artifactVerified &&
    sameRuntimeV2File(item.target, targets[0]!, state.turn.workspaceKey));
}

/** The latest admitted real pass at the current mutation boundary. Earlier
 * failed attempts may be superseded by this final workspace validation. */
export function latestRuntimeV2DirectExecuteValidationSequence(state: TurnAggregateV1): number {
  const editor = verifiedUnityConsoleRepair(state);
  return Math.max(verifiedDirectUnityBuild(state)?.sequence ?? -1,
    directReproductionCheck(state)?.passedSequence ?? -1,
    verifiedDirectDocumentReadbackSequence(state),
    latestSequence([...currentDirectExecuteValidationPasses(state), ...(editor?.receipts ?? [])].map(event => event.sequence)));
}

/** Match only current, authorized checks. Declaring an outcome on a call
 * cannot turn a static check into a behavioral pass or a screenshot into input. */
export function directOutcomeCoverage(state: TurnAggregateV1) {
  if (state.strategy !== "execute" || state.workPlan || !state.objective) return [];
  const ids = directOutcomeIds(state.objective);
  if (!ids.length) return [];
  const contract = deriveRuntimeV2ExecutionContract(state);
  const slots = contract && new Set(runtimeV2ContractValidationAttempts(state, contract).values());
  // Extra checks can fill an uncovered outcome. They cannot replace a
  // required contract slot or resurrect an earlier revision.
  const eligible = currentDirectChecks(state).filter(event => !contract ||
    (event.sequence > contract.recordedAtSequence && (!event.authority?.contractSlot || slots?.has(event)))).reverse();
  return ids.map(id => {
    const index = state.objective.acceptanceCriterionIds!.indexOf(id);
    const requirement = state.objective.acceptanceEvidenceRequirements?.[index];
    const match = eligible.find(event => (requirement === "image") === (event.presentation?.toolName === INSPECT_IMAGES) &&
      event.authority?.criterionIds.includes(id) &&
      event.authority.checkedCriterionIds?.includes(id) && (!event.passed || validationSupportsRequirement(event, requirement, true)));
    const receipt = match?.evidence.find(item => item.kind === "validation")?.id;
    return { id, text: state.objective.acceptanceCriteria[index]!, requirement,
      ...(requirement === "image" && match?.observations?.imageReview && { reviewFindings: match.observations.imageReview.findings }),
      evidenceId: match?.passed ? receipt : undefined, failedEvidenceId: match?.passed ? undefined : receipt };
  });
}

/** Attachments and script outputs share the same outstanding checks and typed outcomes. */
export function escapedArtifactDeliverySatisfied(state: TurnAggregateV1): boolean {
  if (!state.run || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      state.objective.desktopValidationRequested || deriveRuntimeV2ExecutionContract(state) ||
      unresolvedDirectChecks(state).length || requiresUnityCorrection(state) || pendingTurnTaskTargets(state).length) return false;
  const delivery = currentRuntimeV2ArtifactDelivery(state);
  if (delivery.latestDeliverySequence < 0) return false;
  const summary = summarizeRuntimeV2ExecuteEvidence(state, { isMutationToolName: isWorkspaceMutationToolName });
  if (summary.failedValidationCount > 0) return false;
  if (summary.mutationCount > 0 && delivery.latestDeliverySequence <= delivery.latestExecutableMutationSequence &&
      runtimeV2DirectExecuteMutationTargets(state).some(hasExecutableLanguageValidationRule)) return false;
  const requirements = state.objective.acceptanceEvidenceRequirements;
  if (!requirements?.some(Boolean)) return true;
  const covered = new Set(directOutcomeCoverage(state).filter(item => item.evidenceId).map(item => item.id));
  return requirements.every((req, index) => !req || covered.has(state.objective.acceptanceCriterionIds?.[index] ?? ""));
}

export function runtimeV2DirectExecuteReadyForConclusion(state: TurnAggregateV1): boolean {
  if (unresolvedDirectChecks(state).length || requiresUnityCorrection(state)) return false;
  const requirements = state.objective.acceptanceEvidenceRequirements || [];
  const outcomes = directOutcomeCoverage(state);
  if (outcomes.some(check => !check.evidenceId)) return false;
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract && state.strategy === "execute" && pendingTurnTaskTargets(state).length) return false;
  const editorRepair = isRuntimeV2EditorDiagnosticRepair(state);
  const editor = editorRepair ? verifiedUnityConsoleRepair(state) : null;
  if (editorRepair && !editor) return false;
  if (editor && !runtimeV2UnityPlayModeCovered(state)) return false;
  if (editor && !editor.requiresBehavioralValidation && !requirements.some(item => item && item !== "static") &&
      !contract) return true;
  const documents = runtimeV2DocumentReadback(state);
  if (documents?.missingTargets.length) return false;
  if (verifiedDirectUnityBuild(state) || documents && documents.verifiedSequence >= 0) return true;
  const passes = currentDirectExecuteValidationPasses(state);
  // A visual verdict alone cannot verify a file write. For a native PNG-only
  // delivery the same authorized read also compares every exported byte hash.
  const images = !contract && outcomes.length ? nativeImageExports(state) : undefined;
  if (images && [...images].every(([target, { version }]) => passes.some(event =>
    event.presentation?.toolName === INSPECT_IMAGES &&
    event.observations?.imageReview?.files.some(file => file.fileVersion === version &&
      sameRuntimeV2File(file.path, target, state.turn.workspaceKey)) &&
    event.validatedMutationVersions?.some(item => item.version === version &&
      sameRuntimeV2File(item.target, target, state.turn.workspaceKey))))) return true;
  const currentSlots = contract ? new Set(runtimeV2ContractValidationAttempts(state, contract).values()) : null;
  const validPasses = passes.filter(event => event.presentation?.toolName !== INSPECT_IMAGES &&
    (!currentSlots || currentSlots.has(event)) && (!editor?.requiresBehavioralValidation ||
    validationSupportsRequirement(event, "behavioral") && unityValidationInvocations(event.presentation?.target || "").length > 0));
  if (!validPasses.length) return !!directReproductionCheck(state);
  const criterionIds = runtimeV2DirectExecuteCriterionIds(state.objective);
  const mutationTargets = runtimeV2DirectExecuteMutationTargets(state);
  const allCriteriaCovered = criterionIds.every((criterionId, index) =>
    outcomes.some(check => check.id === criterionId) || validPasses.some((event) =>
      event.authority!.criterionIds.includes(criterionId) &&
      validationSupportsRequirement(event, requirements[index])
    )
  );
  const coveredTargets = validPasses.flatMap(event => checkedMutationTargets(state, event));
  const allMutationTargetsCovered = mutationTargets.every(path =>
    coveredTargets.some(target => sameRuntimeV2File(path, target, state.turn.workspaceKey)));
  return allCriteriaCovered && allMutationTargetsCovered &&
    deriveRuntimeV2ExecutionContractCoverage(state, validPasses).complete;
}

function validationFailureFingerprint(
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
): string {
  return [
    event.failureKind || "validation_failed",
    ...event.evidence
      .filter((evidence) => evidence.kind === "validation")
      .map((evidence) =>
        `${evidence.target}:${evidence.version || "unversioned"}`
      )
      .sort(),
  ].join("|");
}

function failedValidationSummarySinceLastPass(
  events: readonly RuntimeV2Event[],
): { total: number; stalled: number } {
  let count = 0;
  let stalled = 0;
  let latestFingerprint = "";
  let countingStalled = true;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (!isRuntimeV2ValidationAttempt(event)) continue;
    if (event.passed) break;
    count += 1;
    const fingerprint = validationFailureFingerprint(event);
    if (!latestFingerprint) latestFingerprint = fingerprint;
    if (countingStalled && fingerprint === latestFingerprint) {
      stalled += 1;
    } else {
      countingStalled = false;
    }
  }
  return { total: count, stalled };
}

/** Durable execution facts reconstructed from the ledger. Process-local
 * counters cannot be used for completion because they disappear on restore. */
export function summarizeRuntimeV2ExecuteEvidence(
  state: TurnAggregateV1 | null,
  _input: RuntimeV2ExecutePhaseTransitionInput,
): RuntimeV2ExecuteEvidenceSummary {
  if (!state) {
    return {
      mutationCount: 0,
      passedValidationCount: 0,
      failedValidationCount: 0,
      stalledValidationCount: 0,
      failedOperationCount: 0,
      failedProviderRequestCount: 0,
    };
  }
  const mutations = runtimeV2WorkspaceChangeReceipts(state);
  const latestMutationSequence = mutations[mutations.length - 1]?.sequence ?? -1;
  const failedValidations = failedValidationSummarySinceLastPass(
    state.events,
  );
  const editor = verifiedUnityConsoleRepair(state);
  if (editor && failedValidations.total > 0 && latestSequence(editor.receipts.map(item => item.sequence)) >
      latestSequence(state.events.filter(isRuntimeV2ValidationAttempt).map(item => item.sequence))) {
    failedValidations.total = 0;
    failedValidations.stalled = 0;
  }
  const providerRequestKeys = new Set(
    state.events.flatMap((event) =>
      event.type === "command.scheduled" &&
        event.command.kind === "request_model"
        ? [event.command.idempotencyKey]
        : []
    ),
  );
  const failedProviderDecisionKeys = new Set(
    state.events.flatMap((event) => {
      if (
        event.type === "command.completed" &&
        event.status === "failed" &&
        providerRequestKeys.has(event.idempotencyKey)
      ) {
        return [event.idempotencyKey];
      }
      if (
        event.type === "provider.responded" &&
        event.result.toolCalls.length === 0 &&
        (
          event.result.diagnostics.length > 0 ||
          !String(event.result.visibleText || "").trim()
        )
      ) {
        return [event.idempotencyKey];
      }
      return [];
    }),
  );
  return {
    mutationCount: mutations.length,
    passedValidationCount: state.events.filter((event) =>
      isRuntimeV2ValidationAttempt(event) &&
      event.passed && (event.authority?.kind !== "direct_execute" || checkedMutationTargets(state, event).length > 0) &&
      event.sequence > latestMutationSequence
    ).length + (editor?.receipts.length ?? 0) + (verifiedDirectUnityBuild(state) ? 1 : 0),
    failedValidationCount: failedValidations.total,
    stalledValidationCount: failedValidations.stalled,
    failedOperationCount: state.events.filter((event) =>
      (event.type === "tool.completed" && event.status !== "succeeded" && !isRuntimeV2UnexecutedToolReceipt(event)) ||
      (isRuntimeV2ValidationAttempt(event) && !event.passed)
    ).length,
    failedProviderRequestCount: failedProviderDecisionKeys.size,
  };
}

export function latestValidation(
  events: readonly RuntimeV2Event[],
): Extract<RuntimeV2Event, { type: "validation.completed" }> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (isRuntimeV2ValidationAttempt(event)) return event;
  }
  return null;
}
