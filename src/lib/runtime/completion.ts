import { mainOperationProgress } from "./mainOperationProgress";
import { isChatArtifact } from "../chatArtifact";
import { sha256Hex } from "../sha256";
import type { TurnAggregateV1 } from "./aggregate";
import { verifiedDirectDocumentReadbackSequence } from "./documentReadback";
import type { RuntimeV2CompletionRequirement, RuntimeV2ResultKind } from "./contracts";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { deriveRuntimeV2ReviewDispositionLedger } from "./reviewFindings";
import { canFinalizeApprovedWorkPlanWithoutModel, deriveRuntimeV2TerminalAcceptanceCore } from "./terminalAcceptanceCore";
import { latestRuntimeV2Answer } from "./providerAnswer";
import {
  deriveRuntimeV2ExecutionContract,
  scheduledCommandsByKey,
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
} from "./executionContract";
import { RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME } from "./reviewFindings";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "./turnTaskReceipt";
import { latestRuntimeV2DirectExecuteValidationSequence, runtimeV2DirectExecuteReadyForConclusion, summarizeRuntimeV2ExecuteEvidence } from "./executeEvidence";
import { isWorkspaceMutationToolName } from "../workspaceMutationTools";
import { hasExecutableLanguageValidationRule } from "../projectValidationOptions";
import { hasPendingRuntimeV2ImplementationTasks, pendingTurnTaskTargets } from "./turnTaskReceipt";
import { unresolvedDirectChecks } from "./validationRetry";
import {
  CREATE_ARTIFACT_TOOL_NAME, isRuntimeV2ReadOnlyToolName,
  MAIN_SELF_CONTROL_WRITE_TOOL_NAMES,
  RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES,
  RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES,
} from "./workspaceReadPolicy";
import { getShellToolCwd } from "../toolExecutionContract";
import { analyzeValidationCommand, commandContainsFiniteValidator, normalizeValidationWorkspaceCwd } from "../validationContract";
import { isRuntimeV2ValidationAttempt, isUnexecutedIsolatedProbe } from "./validationAttempt";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import { effectiveRuntimeV2CompletionRequirement } from "./completionRequirement";
import { uncertainEffects } from "./effectDispatch";
import { normalizedEvidenceUrl } from "./readOnlyProgress";
import { runtimeV2PendingGuidance } from "./guidance";
import { canReviewStaticUnityChanges, directUnityFailureForReport, requiresUnityCorrection } from "./unityCompilation";
import { ASK_USER_QUESTIONS } from "../userQuestions";
import { isReadOnlyHttpProbeShellCommand, isReadOnlyShellInspectionToolCall } from "../repetitionGuard";

/** Facts supplied by a store adapter after it has inspected actual tool and
 * validation receipts. Provider wording is intentionally reduced to a
 * boolean: prose cannot independently conclude a Turn. */
export interface RuntimeV2CompletionFacts {
  readonly canceled: boolean;
  readonly mutationCount: number;
  readonly passedValidationCount: number;
  readonly hasAcceptanceValidation: boolean;
  readonly failedValidationCount: number;
  readonly stalledValidationCount: number;
  readonly hasProviderConclusion: boolean;
  readonly hasControlAcknowledgement?: boolean;
}

export interface RuntimeV2CompletionDecision {
  readonly resultKind: RuntimeV2ResultKind;
  readonly resultReason: string;
}

type RequestedOperation = Extract<RuntimeV2CompletionRequirement, { kind: "requested_operation" }>;

function matchedRequestedOperation(requirement: RequestedOperation | undefined, name: string, args: Readonly<Record<string, unknown>>, operationName?: string, workspace?: string): string | null {
  if (!requirement || (requirement.toolName && requirement.toolName !== name && requirement.toolName !== operationName)) return null;
  if (requirement.channel === "artifact") return name === CREATE_ARTIFACT_TOOL_NAME ? "requested" : null;
  if (requirement.channel === "network") {
    if (requirement.toolName && name !== requirement.toolName) return null;
    if (!requirement.targetUrls?.length) return "requested";
    if (name !== "web_fetch") return null;
    const url = normalizedEvidenceUrl(args.url);
    return requirement.targetUrls.includes(url) ? url : null;
  }
  if (requirement.channel === "external") {
    return name !== "run_command" && (!requirement.action || args.action === requirement.action) ? "requested" : null;
  }
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (requirement.exactCwd) {
    const required = normalizeValidationWorkspaceCwd(requirement.exactCwd, workspace);
    if (!required || required !== normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace)) return null;
  }
  if (requirement.exactCommand) return name === "run_command" && command === requirement.exactCommand.trim() ? "requested" : null;
  if (requirement.action?.startsWith("git:")) {
    const action = requirement.action.slice(4);
    const verb = name === "git_status" || name === "git_diff" ? name.slice(4)
      : name === "run_command" ? /^git\s+([a-z][a-z-]*)\b/.exec(command)?.[1] : undefined;
    if (action === "commit_push") return verb === "commit" || verb === "push" ? verb : null;
    return verb && (action === "git" || action === verb) ? "requested" : null;
  }
  if (name !== "run_command") return null;
  if (requirement.action === "test" || requirement.action === "build" || requirement.action === "start") {
    const validation = analyzeValidationCommand(command).spec;
    const matches = requirement.action === "start" ? validation?.kind === "service_observation"
      : validation?.kind === "finite_command" && validation.capability === requirement.action;
    return matches ? "requested" : null;
  }
  return "requested";
}

/** Use the same accepted receipts for routing and for settlement. */
export function runtimeV2CommandToolAvailable(request: RequestedOperation, available: (name: string) => boolean): boolean {
  return available("run_command") || [...RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES].some(name =>
    matchedRequestedOperation(request, name, {}) !== null && available(name));
}

type WebGap = "search" | "sources" | "incomplete" | "unverified" | "disabled";

/** One canonical action frontier shared by command and mutation completion.
 * No control-plane receipt or skipped sibling can manufacture an effect. */
type ActionReceipt = Extract<TurnAggregateV1["events"][number], { type: "tool.completed" | "validation.completed" }>;

function isRecoverableShellPreflightRejection(
  event: Extract<ActionReceipt, { type: "tool.completed" }>,
): boolean {
  if (
    event.status !== "blocked" ||
    event.receiptOrigin === "replayed" ||
    event.effectKind ||
    event.evidence.length > 0
  ) {
    return false;
  }
  // New pre-launch trusted-shell / argument rejections carry failureKind "protocol_invalid".
  if (event.failureKind === "protocol_invalid") return true;
  // Backwards compatibility with older persisted ledgers / fixtures where trusted shell
  // preflight rejections recorded failureKind "not_authorized" with a shell_* or trusted_execution_rejected code.
  const reasonCode = String(event.failureReasonCode || "").trim();
  return (
    reasonCode === "trusted_execution_rejected" ||
    (reasonCode.startsWith("shell_") && reasonCode !== "shell_validation_policy_denied")
  );
}

function hasExplicitAuthorizationDenial(aggregate: TurnAggregateV1): boolean {
  const runId = aggregate.run?.identity.runId;
  if (!runId) return false;
  return aggregate.events.some(
    (event) =>
      event.type === "tool.completed" &&
      event.run.runId === runId &&
      event.status === "blocked" &&
      event.failureKind === "not_authorized" &&
      !isRecoverableShellPreflightRejection(event) &&
      !isUnexecutedIsolatedProbe(event),
  );
}

function completedRuntimeV2ActionFacts(
  aggregate: TurnAggregateV1,
  afterSequence = -1,
  requirement?: RequestedOperation,
): { hasOperation: boolean; allSettled: boolean; unsettled?: ActionReceipt; webGap?: WebGap; lookupFailed?: boolean } {
  if (!aggregate.run) return { hasOperation: false, allSettled: false };

  // Unlike recovery fingerprints, this key preserves every normalized tool
  // argument. Failed operations remain distinct from alternative web sources.
  const actionKey = (toolName: string, args: unknown): string => JSON.stringify(
    [toolName, args],
    (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
      : value,
  );
  const commands = new Map<string, { key: string; name: string; args: Readonly<Record<string, unknown>>; readOnly: boolean }>();
  const completedKeys = new Set<string>();
  const results = new Map<string, {
    settled: boolean; operation: string | null; receipt: ActionReceipt;
    commandName: string; sequence: number; recoverableCommandFailure?: boolean; readOnlyShell?: boolean;
    passingIsolatedProbe?: boolean; recoverableIsolatedProbe?: boolean;
    webSource?: number; webMiss?: number; failedLookup?: boolean; unusable?: boolean;
  }>();
  const webRequest = requirement?.channel === "network" && aggregate.networkRead?.enabled === true;
  const effectiveRequirement = effectiveRuntimeV2CompletionRequirement(aggregate);
  const isRequestedCommandTurn =
    requirement?.channel === "command" ||
    (effectiveRequirement?.kind === "requested_operation" && effectiveRequirement.channel === "command");
  const hasWorkspaceForArtifactEscape = Boolean(
    aggregate.turn?.workspaceKey &&
    !aggregate.turn.workspaceKey.startsWith("__MAIN_GLOBAL_CHAT__"),
  );
  const artifactEscapedViaSkill =
    requirement?.channel === "artifact" &&
    hasWorkspaceForArtifactEscape &&
    aggregate.events.some(
      (event) =>
        event.type === "tool.completed" &&
        event.status === "succeeded" &&
        event.presentation?.toolName === "load_skill",
    );
  for (const event of aggregate.events) {
    if (!("run" in event) || event.run.runId !== aggregate.run.identity.runId) continue;
    if (event.type === "command.scheduled") {
      const command = event.command;
      if (command.kind !== "execute_tool" && command.kind !== "execute_validation") continue;
      const name = String(command.payload.toolName || "");
      // Questions settle through pause/decision events. Checklist submissions
      // have no project effect: a corrected list necessarily has different
      // arguments, so an invalid list must never create an open action key.
      // Pending change targets are checked from the last accepted list.
      if (name === ASK_USER_QUESTIONS || name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) continue;
      const key = actionKey(name, command.payload.arguments || {});
      const readOnly = isRuntimeV2ReadOnlyToolName(name);
      const args = (command.payload.arguments || {}) as Readonly<Record<string, unknown>>;
      commands.set(command.idempotencyKey, { key, name, args, readOnly });
      continue;
    }
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    const command = commands.get(event.idempotencyKey);
    if (!command) continue;
    completedKeys.add(event.idempotencyKey);
    if (event.sequence <= afterSequence) continue;
    // This post-validation frontier follows an admitted pass. An isolated
    // probe denied before launch neither invalidates it nor earns coverage.
    if (afterSequence >= 0 && command.name === "run_isolated_test" && isUnexecutedIsolatedProbe(event)) continue;
    const skipped = event.type === "validation.completed"
      ? !isRuntimeV2ValidationAttempt(event)
      : event.failureReasonCode === "provider_batch_predecessor_failed" ||
        event.failureReasonCode === "provider_batch_predecessor_unsettled";
    // A skipped sibling was not attempted. Its real predecessor failure
    // remains in this frontier until that same action actually succeeds.
    if (skipped) continue;
    const succeeded = event.type === "validation.completed" ? event.passed : event.status === "succeeded";
    const executed = event.type === "validation.completed" || event.receiptOrigin !== "replayed";
    const hasEffect = executed && event.evidence.some((evidence) =>
      evidence.kind === "tool" || evidence.kind === "mutation" || evidence.kind === "validation",
    );
    const readOnly = command.readOnly || event.type === "tool.completed" && event.effectKind === "observation";
    const networkRead = RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(command.name);
    const webObservation = networkRead && event.type === "tool.completed" &&
      (!event.effectKind || event.effectKind === "observation");
    const webAttempt = webObservation && executed;
    const hasNetworkResult = webAttempt && event.evidence.some(evidence => evidence.kind === "tool" && !!evidence.version);
    const failedLookup = webAttempt && event.status === "failed" &&
      (!event.failureKind || event.failureKind === "execution_failed");
    const emptyLookup = webAttempt && succeeded && event.evidence.length === 0;
    const unusable = webObservation && succeeded && !emptyLookup && !hasNetworkResult;
    // A real connector lookup is an external operation with a read-only
    // receipt. The catalog supplies its operation name at the tool boundary.
    const connectorRead = requirement?.channel === "external" && event.type === "tool.completed" &&
      event.effectKind === "observation" && !!event.operationName && !MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(event.operationName) &&
      !!event.modelContent?.trim() &&
      event.evidence.some(item => item.kind === "tool" && !!item.version);
    const attachment = requirement?.channel === "artifact" && command.name === CREATE_ARTIFACT_TOOL_NAME &&
      event.type === "tool.completed" && event.effectKind === "observation" && event.status === "succeeded" &&
      event.presentation?.toolName === CREATE_ARTIFACT_TOOL_NAME && isChatArtifact(event.presentation.artifact) &&
      event.presentation.artifact.name === command.args.name && event.evidence.some(evidence => evidence.kind === "tool" &&
        evidence.target === command.args.name && evidence.version === "sha256-" + sha256Hex(event.presentation!.artifact!.dataUrl));
    const recoverableCommandFailure =
      event.type === "tool.completed" &&
      command.name === "run_command" &&
      isRecoverableShellPreflightRejection(event);
    const readOnlyShell =
      command.name === "run_command" &&
      isReadOnlyShellInspectionToolCall(command.name, command.args);
    const rawShellCommand = command.name === "run_command"
      ? String(command.args.command || command.args.cmd || "").trim()
      : "";
    const escapedArtifactEffect =
      artifactEscapedViaSkill &&
      event.type === "tool.completed" &&
      event.status === "succeeded" &&
      (event.effectKind === "workspace_change" ||
        (command.name === "run_command" && !readOnlyShell));
    const matchesEffect = requirement?.channel === "artifact"
      ? (attachment || escapedArtifactEffect)
      : requirement?.channel === "network"
        ? !!aggregate.networkRead?.enabled && hasNetworkResult
        : requirement?.channel !== "external" || connectorRead || (event.type === "tool.completed" && event.effectKind === "external_operation");
    const readOnlyProbeShell =
      command.name === "run_command" &&
      (readOnlyShell || isReadOnlyHttpProbeShellCommand(command.name, command.args));
    const isValidationShell =
      command.name === "run_command" &&
      (analyzeValidationCommand(rawShellCommand).spec?.kind === "finite_command" ||
        commandContainsFiniteValidator(rawShellCommand));
    const supplementaryReadOnlyProbe =
      afterSequence >= 0 &&
      !isRequestedCommandTurn &&
      event.type === "tool.completed" &&
      command.name === "run_command" &&
      executed &&
      event.status === "failed" &&
      event.failureKind === "execution_failed" &&
      event.failureReasonCode === "command_exit_nonzero" &&
      readOnlyProbeShell &&
      !isValidationShell &&
      !(event.observedWorkspaceVersions?.length || event.observedWorkspaceRemovals?.length);
    const passingIsolatedProbe =
      event.type === "tool.completed" &&
      command.name === "run_isolated_test" &&
      succeeded &&
      executed &&
      event.isolatedTest?.sourcesCurrent !== false;
    const recoverableIsolatedProbe =
      event.type === "tool.completed" &&
      command.name === "run_isolated_test" &&
      executed &&
      (isUnexecutedIsolatedProbe(event) || event.status === "failed");
    results.set(command.key, {
      receipt: event,
      commandName: command.name,
      sequence: event.sequence,
      ...(recoverableCommandFailure ? { recoverableCommandFailure: true } : {}),
      ...(readOnlyProbeShell ? { readOnlyShell: true } : {}),
      ...(passingIsolatedProbe ? { passingIsolatedProbe: true } : {}),
      ...(recoverableIsolatedProbe ? { recoverableIsolatedProbe: true } : {}),
      settled: (succeeded && (networkRead ? hasNetworkResult : readOnly || hasEffect)) || supplementaryReadOnlyProbe,
      ...(webRequest && succeeded && hasNetworkResult ? { webSource: event.sequence } : {}),
      ...(webRequest && (failedLookup || emptyLookup) ? { webMiss: event.sequence, failedLookup } : {}),
      ...(webRequest && unusable ? { unusable: true } : {}),
      operation: succeeded && matchesEffect && hasEffect &&
        command.name !== RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME &&
        command.name !== RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME &&
        (!readOnly || connectorRead || attachment || requirement?.channel === "command" || requirement?.channel === "network")
        ? (escapedArtifactEffect ? "requested" : matchedRequestedOperation(requirement, command.name, command.args, event.type === "tool.completed" ? event.operationName : undefined, aggregate.turn?.workspaceKey)) : null,
    });
  }
  const operations = new Set([...results.values()].map(result => result.operation));
  const hasOperation = requirement?.channel === "external" && requirement.mainOperations?.length
    ? afterSequence < 0 && mainOperationProgress(aggregate).filter(item => item.confirmed).length === requirement.mainOperations.length
    : requirement?.channel === "network" && requirement.targetUrls?.length
    ? requirement.targetUrls.every(url => operations.has(url))
    : requirement?.channel === "command" && requirement.action === "git:commit_push" && !requirement.exactCommand
      ? operations.has("commit") && operations.has("push")
      : operations.has("requested");
  const closed = [...commands.keys()].every(key => completedKeys.has(key));
  const attempts = [...results.values()];
  const unsettled = attempts.find(result => !result.settled)?.receipt;
  const allSettled = closed && !unsettled;
  if (requirement?.channel === "artifact" && closed && hasOperation && !allSettled) {
    // A corrected payload necessarily changes the tool arguments. Supersede
    // only failed local renders for the same delivered filename.
    const recovered = attempts.every(attempt => attempt.settled ||
      (attempt.commandName === CREATE_ARTIFACT_TOOL_NAME && attempt.receipt.type === "tool.completed" &&
       attempt.receipt.failureReasonCode === "chat_artifact_invalid" &&
       attempts.some(next => next.operation && next.sequence > attempt.sequence &&
         next.receipt.presentation?.target === attempt.receipt.presentation?.target)));
    if (recovered) return { hasOperation, allSettled: true };
  }
  if (allSettled && requirement?.channel === "network" && !webRequest) {
    return { hasOperation: false, allSettled: false, webGap: "disabled" };
  }
  if (closed && !allSettled && (afterSequence >= 0 || (requirement?.channel === "command" && hasOperation))) {
    const specificRequirement = Boolean(
      requirement?.channel === "command" &&
      (requirement.exactCommand || (requirement.action && requirement.action !== "git:git")),
    );
    const newestPassingIsolatedSeq = attempts.reduce(
      (seq, result) => result.settled && result.passingIsolatedProbe ? Math.max(seq, result.sequence) : seq,
      -1,
    );
    const newestSupersedingCommandSeq = attempts.reduce(
      (seq, result) => result.settled && (
        (specificRequirement && result.operation !== null) ||
        (result.commandName === "run_command" && !result.readOnlyShell)
      ) ? Math.max(seq, result.sequence) : seq,
      -1,
    );
    const newestAnyCommandSeq = attempts.reduce(
      (seq, result) => result.settled && result.commandName === "run_command" ? Math.max(seq, result.sequence) : seq,
      -1,
    );
    const isSuperseded = (result: (typeof attempts)[number]): boolean => {
      if (result.settled) return true;
      if (result.recoverableIsolatedProbe && result.sequence < newestPassingIsolatedSeq) return true;
      if (result.recoverableCommandFailure) {
        const baseBoundary = result.readOnlyShell ? newestAnyCommandSeq : newestSupersedingCommandSeq;
        const recoveryBoundary = afterSequence >= 0 ? Math.max(baseBoundary, newestPassingIsolatedSeq) : baseBoundary;
        return result.sequence < recoveryBoundary;
      }
      return false;
    };
    const remainingUnsettled = attempts.find(result => !isSuperseded(result))?.receipt;
    if (!remainingUnsettled) {
      return { hasOperation, allSettled: true };
    }
    return { hasOperation, allSettled: false, unsettled: remainingUnsettled };
  }
  if (webRequest && closed && attempts.every(result => result.settled || result.webMiss !== undefined || result.unusable)) {
    // Failed discovery is history, not a permanent obligation to rerun that
    // exact query. Only newer, real evidence for the admitted lookup suffices.
    const newest = attempts.reduce((seq, result) => Math.max(seq, result.webSource ?? -1), -1);
    if (hasOperation && attempts.every(result => result.settled || (result.webMiss ?? Infinity) < newest)) {
      return { hasOperation, allSettled: true };
    }
    const webGap = newest < 0 ? "unverified" : !hasOperation && requirement.targetUrls?.length ? "sources"
      : requirement.toolName === "web_search" && !hasOperation ? "search" : "incomplete";
    return { hasOperation, allSettled: false, webGap, lookupFailed: attempts.some(result => result.failedLookup) };
  }
  return { hasOperation, allSettled, unsettled };
}

export function runtimeV2PostValidationActions(aggregate: TurnAggregateV1) {
  return completedRuntimeV2ActionFacts(aggregate, latestRuntimeV2DirectExecuteValidationSequence(aggregate));
}

function standaloneOperation(aggregate: TurnAggregateV1): boolean {
  return !!aggregate.run && aggregate.strategy === "execute" &&
    !aggregate.workPlan && !aggregate.sealedWorkPlan &&
    !aggregate.objective.acceptanceEvidenceRequirements?.some(requirement => requirement !== null) &&
    !deriveRuntimeV2ExecutionContract(aggregate) &&
    summarizeRuntimeV2ExecuteEvidence(aggregate, {
      isMutationToolName: isWorkspaceMutationToolName,
    }).mutationCount === 0;
}

/** A requested run can produce an unsuccessful observation. Offer the
 * parent a partial report without satisfying the success predicate or
 * turning a request for the output into authorization to repair the project. */
export function runtimeV2CommandFailureForReport(aggregate: TurnAggregateV1) {
  const request = aggregate.objective.completionRequirement;
  if (request?.kind !== "requested_operation" || request.channel !== "command" ||
      aggregate.run?.status !== "running" || aggregate.recovery.exhausted ||
      aggregate.objective.desktopValidationRequested || runtimeV2PendingGuidance(aggregate) ||
      uncertainEffects(aggregate).length || !standaloneOperation(aggregate) || pendingTurnTaskTargets(aggregate).length ||
      deriveRuntimeV2ReviewDispositionLedger(aggregate).pendingBlockingCount) return;
  const commands = scheduledCommandsByKey(aggregate);
  for (let i = aggregate.events.length - 1; i >= 0; i--) {
    const event = aggregate.events[i]!;
    if (event.type !== "validation.completed" && event.type !== "tool.completed") continue;
    if (event.run.runId !== aggregate.run.identity.runId || event.run.attemptId !== aggregate.run.identity.attemptId) return;
    const command = commands.get(event.idempotencyKey);
    const name = String(command?.payload.toolName ?? "");
    if (isRuntimeV2ReadOnlyToolName(name) || name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) continue;
    // A newer operation supersedes the earlier result. A denial, timeout,
    // replay or syntactically valid tool call alone does not show an exit.
    const args = command?.payload.arguments as Record<string, unknown> | undefined;
    if (name !== "run_command" || !command?.payload.toolCallId || typeof args?.command !== "string" ||
        !args.command.trim() || event.failureKind !== "execution_failed" || event.failureReasonCode !== "command_exit_nonzero" ||
        !matchedRequestedOperation(request, name, args, undefined, aggregate.turn.workspaceKey)) return;
    if (event.type === "validation.completed") {
      if (command.kind === "execute_validation" && !event.passed && isRuntimeV2ValidationAttempt(event) &&
          event.evidence.some(item => item.kind === "validation" && item.version)) return event;
    } else if (command.kind === "execute_tool" && event.status === "failed" &&
        event.receiptOrigin !== "replayed" && event.diagnosticVersion) return event;
    return;
  }
}

/** Keep an answer grounded in a fallback source without claiming a missing
 * requested operation. A missing source gets one chance to be read, never
 * an unbounded series of summaries of the same receipts. */
export function unresolvedRuntimeV2WebAnswer(aggregate: TurnAggregateV1): { gap: WebGap; needsCorrection: boolean } | undefined {
  const requirement = effectiveRuntimeV2CompletionRequirement(aggregate);
  if (requirement?.kind !== "requested_operation" || requirement.channel !== "network" ||
      aggregate.run?.status !== "running" || aggregate.recovery.exhausted ||
      aggregate.objective.desktopValidationRequested || runtimeV2PendingGuidance(aggregate) ||
      !standaloneOperation(aggregate) || !latestRuntimeV2Answer(aggregate) ||
      deriveRuntimeV2ReviewDispositionLedger(aggregate).pendingBlockingCount) return;
  const facts = completedRuntimeV2ActionFacts(aggregate, -1, requirement);
  if (!facts.webGap) return;
  const gap = facts.webGap;
  const response = [...aggregate.events].reverse().find(event => event.type === "provider.responded");
  if (response?.type !== "provider.responded") return;
  const request = aggregate.events.find(event => event.type === "command.scheduled" &&
    event.command.kind === "request_model" && event.command.idempotencyKey === response.idempotencyKey);
  if (request?.type !== "command.scheduled") return;
  const needsCorrection = gap !== "disabled" && !(facts.lookupFailed && gap !== "unverified") &&
    request.command.payload.webReadGap !== gap;
  return { gap, needsCorrection };
}

/** A conditional edit may already be satisfied. The model decides whether to
 * stop after inspecting every named target. A cached observation, a failed
 * action, or any outstanding effect is not evidence for this outcome. */
function inspectedConditionalTargets(aggregate: TurnAggregateV1): boolean {
  const requirement = aggregate.objective.completionRequirement;
  if (requirement?.kind !== "workspace_change" || !requirement.conditionalTargets?.length ||
      requirement.editorDiagnostics || requirement.requireUnityEditor || requirement.repairCompilation ||
      aggregate.objective.desktopValidationRequested || runtimeV2PendingGuidance(aggregate) ||
      deriveRuntimeV2ReviewDispositionLedger(aggregate).breaksAcceptance) return false;
  const missing = new Set(requirement.conditionalTargets);
  const commands = scheduledCommandsByKey(aggregate);
  for (const event of aggregate.events) {
    if (!("run" in event) || event.run.runId !== aggregate.run?.identity.runId) continue;
    if (event.type === "guidance.admitted" || event.type === "validation.completed") return false;
    if (event.type !== "tool.completed") continue;
    if (event.effectKind === "external_operation" || event.effectKind === "workspace_change") return false;
    if (event.status !== "succeeded" || event.receiptOrigin === "replayed" || !event.modelContent?.trim()) continue;
    if (commands.get(event.idempotencyKey)?.payload.toolName !== "read_file") continue;
    for (const evidence of event.evidence) {
      if (evidence.kind === "source" && evidence.version) missing.delete(evidence.target);
    }
  }
  return !missing.size && completedRuntimeV2ActionFacts(aggregate).allSettled;
}

function supportingCommandMutationsSatisfied(
  aggregate: TurnAggregateV1,
  requirement: RuntimeV2CompletionRequirement | undefined,
): boolean {
  if (
    !aggregate.run ||
    aggregate.strategy !== "execute" ||
    aggregate.workPlan ||
    aggregate.sealedWorkPlan ||
    aggregate.objective.acceptanceEvidenceRequirements?.some(req => req !== null) ||
    aggregate.objective.desktopValidationRequested ||
    deriveRuntimeV2ExecutionContract(aggregate) ||
    requirement?.kind !== "requested_operation" ||
    requirement.channel !== "command"
  ) {
    return false;
  }
  if (
    unresolvedDirectChecks(aggregate).length > 0 ||
    requiresUnityCorrection(aggregate) ||
    pendingTurnTaskTargets(aggregate).length > 0
  ) {
    return false;
  }
  if (
    summarizeRuntimeV2ExecuteEvidence(aggregate, {
      isMutationToolName: isWorkspaceMutationToolName,
    }).failedValidationCount > 0
  ) {
    return false;
  }
  const deliveredPaths = runtimeV2DeliveredWorkspacePaths(aggregate);
  if (
    deliveredPaths.length === 0 ||
    deliveredPaths.some(path => hasExecutableLanguageValidationRule(path))
  ) {
    return false;
  }
  const latestMutationSequence = latestRuntimeV2WorkspaceChange(aggregate)?.sequence ?? -1;
  if (latestMutationSequence < 0) return false;
  const scheduled = scheduledCommandsByKey(aggregate);
  const runId = aggregate.run.identity.runId;
  const hasPostMutationCommandSuccess = aggregate.events.some(event =>
    event.type === "tool.completed" &&
    event.run.runId === runId &&
    event.sequence > latestMutationSequence &&
    event.status === "succeeded" &&
    event.receiptOrigin !== "replayed" &&
    scheduled.get(event.idempotencyKey)?.payload.toolName === "run_command"
  );
  if (!hasPostMutationCommandSuccess) return false;
  const facts = completedRuntimeV2ActionFacts(aggregate, -1, requirement);
  return facts.hasOperation && facts.allSettled;
}

/** A requested operation or a verified conditional check can settle without a file artifact. */
export function runtimeV2CommandTaskReadyForConclusion(
  aggregate: TurnAggregateV1,
): boolean {
  const requirement = effectiveRuntimeV2CompletionRequirement(aggregate);
  if (!standaloneOperation(aggregate)) {
    return supportingCommandMutationsSatisfied(aggregate, requirement);
  }
  if (requirement?.kind === "workspace_change") return inspectedConditionalTargets(aggregate);
  if (requirement?.kind === "requested_operation") {
    const facts = completedRuntimeV2ActionFacts(aggregate, -1, requirement);
    return facts.hasOperation && facts.allSettled;
  }
  const hasSelfControlWrite = aggregate.events.some((event) =>
    "run" in event &&
    event.run.runId === aggregate.run!.identity.runId &&
    event.type === "tool.completed" &&
    event.status === "succeeded" &&
    event.effectKind === "external_operation" &&
    !!event.operationName &&
    MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(event.operationName),
  );
  if (!hasSelfControlWrite) return false;
  const facts = completedRuntimeV2ActionFacts(aggregate, -1, {
    kind: "requested_operation",
    channel: "external",
  });
  return facts.hasOperation && facts.allSettled;
}

export function isRuntimeV2OpenWorkspaceProseReady(
  aggregate: TurnAggregateV1,
): boolean {
  return (
    aggregate.strategy === "execute" &&
    !aggregate.workPlan &&
    !aggregate.sealedWorkPlan &&
    aggregate.objective.completionRequirement?.kind === "open_workspace" &&
    runtimeV2WorkspaceChangeReceipts(aggregate).length === 0 &&
    !deriveRuntimeV2ExecutionContract(aggregate) &&
    !hasPendingRuntimeV2ImplementationTasks(aggregate) &&
    !(aggregate.subagents || []).some(
      (job) => job.status === "queued" || job.status === "running",
    ) &&
    unresolvedDirectChecks(aggregate).length === 0
  );
}

/** Share the evidence boundary with the provider without closing the action surface. */
export function runtimeV2NaturalConclusionReady(aggregate: TurnAggregateV1): boolean {
  // The compiler failure already limits this outcome to partial. Once all
  // declared checks have passed, an unsuccessful supplementary observation
  // remains in history without forcing a rewrite of the partial report.
  const partialUnityReport = !!directUnityFailureForReport(aggregate) ||
    canReviewStaticUnityChanges(aggregate) && runtimeV2DirectExecuteReadyForConclusion(aggregate);
  return runtimeV2CommandTaskReadyForConclusion(aggregate) ||
    isRuntimeV2OpenWorkspaceProseReady(aggregate) || (
    aggregate.strategy === "execute" && !aggregate.workPlan && !aggregate.sealedWorkPlan &&
    (partialUnityReport || !deriveRuntimeV2ExecutionContract(aggregate) &&
      runtimeV2DirectExecuteReadyForConclusion(aggregate) &&
      runtimeV2PostValidationActions(aggregate).allSettled &&
      !(effectiveRuntimeV2CompletionRequirement(aggregate)?.kind === "requested_operation" &&
        hasExplicitAuthorizationDenial(aggregate)))
  );
}

/** Ordinary Execute may finish through a clean natural response after real
 * command results or current mutation validation. Neither receipts nor an
 * intermediate pass forces the model to stop its remaining authorized work. */
export function latestRuntimeV2ProviderConclusionText(
  aggregate: TurnAggregateV1,
): string {
  return (
    latestRuntimeV2Answer(aggregate, true) ||
    (runtimeV2NaturalConclusionReady(aggregate)
      ? latestRuntimeV2Answer(aggregate)
      : "")
  );
}

export function exhaustedRuntimeV2ResultKind(
  aggregate: TurnAggregateV1,
): Extract<RuntimeV2ResultKind, "partial" | "error"> {
  if (aggregate.strategy === "chat" || aggregate.strategy === "analyze") return "error";
  const mutationRequired = aggregate.strategy === "execute" ||
    (
      aggregate.strategy === "plan" &&
      aggregate.workPlan?.status === "approved"
    );
  if (mutationRequired) {
    return runtimeV2DeliveredWorkspacePaths(aggregate).length > 0
      ? "partial"
      : "error";
  }
  return aggregate.evidence.length > 0 ? "partial" : "error";
}

/**
 * Determine only outcomes that the runtime can prove from structured facts.
 * A provider response without a tool call is a finish signal after verified
 * mutations or actual command results. Prose alone never creates evidence.
 */
export function decideRuntimeV2TerminalOutcome(
  aggregate: TurnAggregateV1,
  facts: RuntimeV2CompletionFacts,
): RuntimeV2CompletionDecision | null {
  if (facts.canceled) {
    return {
      resultKind: "canceled",
      resultReason: "用户已停止本轮执行；已保留此前已提交的证据和修改。",
    };
  }
  if (aggregate.recovery.exhausted) {
    return {
      resultKind: exhaustedRuntimeV2ResultKind(aggregate),
      resultReason: aggregate.recovery.exhausted.reason,
    };
  }
  const hasActiveSubagent = (aggregate.subagents || []).some(
    (job) => job.status === "queued" || job.status === "running",
  );
  const reviewLedger = deriveRuntimeV2ReviewDispositionLedger(aggregate);
  if (hasActiveSubagent || reviewLedger.pendingBlockingCount > 0) {
    return null;
  }
  if (aggregate.strategy === "execute") {
    const requirement = effectiveRuntimeV2CompletionRequirement(aggregate);
    const commandReady = runtimeV2CommandTaskReadyForConclusion(aggregate);
    if (requirement?.kind === "unspecified" && !commandReady) return null;
    const hasVerifiedEffect =
      facts.mutationCount > 0 &&
      facts.hasAcceptanceValidation &&
      (facts.failedValidationCount === 0 || !!deriveRuntimeV2ExecutionContract(aggregate));
    if (requirement?.kind === "requested_operation") {
      const operation = completedRuntimeV2ActionFacts(aggregate, -1, requirement);
      if (!operation.hasOperation) return null;
      const settled = operation.allSettled || (
        hasVerifiedEffect &&
        requirement.channel === "command" &&
        !hasExplicitAuthorizationDenial(aggregate) &&
        runtimeV2PostValidationActions(aggregate).allSettled
      );
      if (!settled) return null;
    }
    if (!facts.hasProviderConclusion && !(facts.hasControlAcknowledgement && commandReady &&
        requirement?.kind === "requested_operation" && requirement.channel === "external" && requirement.mainOperations?.length)) return null;
    if (hasVerifiedEffect) {
      if (reviewLedger.breaksAcceptance) {
        const blockingDetail = reviewLedger.deferredUnresolvedFindings
          .filter((item) => item.breaksAcceptance)
          .map((item) => `${item.findingId}(${item.dispositionSummary || item.statement})`)
          .join("；");
        return {
          resultKind: "partial",
          resultReason: `已确认存在阻碍验收条件成立的未解决缺陷：${blockingDetail}。`,
        };
      }
      return {
        resultKind: "success",
        resultReason: verifiedDirectDocumentReadbackSequence(aggregate) >= 0
          ? "已完整回读最新版本的交付文档，并根据实际证据生成完成报告。"
          : deriveRuntimeV2TerminalAcceptanceCore(aggregate).automatedValidations.staticChecksOnly
          ? "workspace_static_checks_passed"
          : "最新工作区效果已由后续有限验证确认，并已生成基于实际证据的完成报告。",
      };
    }
    if (commandReady) {
      if (reviewLedger.breaksAcceptance) {
        const blockingDetail = reviewLedger.deferredUnresolvedFindings
          .filter((item) => item.breaksAcceptance)
          .map((item) => `${item.findingId}(${item.dispositionSummary || item.statement})`)
          .join("；");
        return {
          resultKind: "partial",
          resultReason: `已确认存在阻碍验收条件成立的未解决缺陷：${blockingDetail}。`,
        };
      }
      return {
        resultKind: "success",
        resultReason: requirement?.kind === "workspace_change"
          ? "已检查指定文件，模型判断无需修改，未写入文件。"
          : "已取得所请求操作的成功回执，并根据实际结果生成报告。",
      };
    }
    if (facts.mutationCount === 0 && isRuntimeV2OpenWorkspaceProseReady(aggregate)) {
      return {
        resultKind: "success",
        resultReason: "已根据工作区证据直接完成回复。",
      };
    }
    return facts.mutationCount > 0
      ? {
          resultKind: "partial",
          resultReason:
            "模型已结束本轮，但最新修改尚未获得与用户目标匹配的完整验收证据。",
        }
      : null;
  }
  const approvedPlanCoverage = deriveRuntimeV2PlanExecutionCoverage(aggregate);
  if (approvedPlanCoverage) {
    if (
      !approvedPlanCoverage.allMutationTargetsCovered ||
      !approvedPlanCoverage.allRequiredValidationsPassed
    ) {
      if (!facts.hasProviderConclusion) return null;
      const missingTargets =
        approvedPlanCoverage.missingMutationTargets;
      const missingValidationIds =
        approvedPlanCoverage.missingRequiredValidationIndexes.map(
          (index) => `work-plan-validation-${index + 1}`,
        );
      const detail = [
        missingTargets.length > 0
          ? `未覆盖修改目标：${missingTargets.join("、")}。`
          : "",
        missingValidationIds.length > 0
          ? `未通过必需验证：${missingValidationIds.join("、")}。`
          : "",
      ].filter(Boolean).join(" ");
      return facts.mutationCount > 0
        ? {
            resultKind: "partial",
            resultReason:
              `模型已结束本轮；已保留实际修改，但已批准 WorkPlan 尚未完整闭环。${detail}`,
          }
        : {
            resultKind: "error",
            resultReason:
              `模型已结束本轮，但已批准 WorkPlan 没有形成可验收的实际修改。${detail}`,
          };
    }
    if (!facts.hasProviderConclusion && !canFinalizeApprovedWorkPlanWithoutModel(aggregate)) {
      return null;
    }
    if (reviewLedger.breaksAcceptance) {
      const blockingDetail = reviewLedger.deferredUnresolvedFindings
        .filter((item) => item.breaksAcceptance)
        .map((item) => `${item.findingId}(${item.dispositionSummary || item.statement})`)
        .join("；");
      return {
        resultKind: "partial",
        resultReason: `已确认存在阻碍原验收条件成立的未解决缺陷：${blockingDetail}。`,
      };
    }
    return {
      resultKind: "success",
      resultReason: approvedPlanCoverage.requiredValidationIndexes.length === 0
        ? "已批准 WorkPlan 的全部修改目标已完成；按已确认方案保留人工/外部验收清单，未运行自动测试。"
        : "已批准 WorkPlan 的全部修改目标和必需验证均由最终修改后的匹配回执覆盖。",
    };
  }
  return null;
}
