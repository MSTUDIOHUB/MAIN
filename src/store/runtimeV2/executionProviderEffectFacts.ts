import { commandObservation } from "../../lib/runtime-v2/commandObservation";
import type {
  RuntimeV2Command,
  TurnAggregateV1,
} from "../../lib/runtime-v2";
import {
  isWorkspaceMutationToolName,
  PATCH_TOOL_NAMES,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import {
  runtimeV2ProviderToolCallIdentity,
} from "./providerReadReceipts";
import { EFFECT_OUTCOME_UNKNOWN } from "../../lib/runtime-v2/effectDispatch";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime-v2/validationAttempt";
import { commandContainsFiniteValidator } from "../../lib/validationContract";
import { isRuntimeV2UnexecutedToolReceipt, runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "../../lib/runtime-v2/toolReceipt";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime-v2/validationReceipt";
import { RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES, RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES, UNITY_GAME_VIEW_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { KnowledgeReference } from "../../lib/knowledgeReferences";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { MUTATION_SOURCE_CHANGED_REASON } from "./executionMutationRejection";

interface SourceVersionFact {
  readonly target: string;
  readonly version: string;
  /** A later committed write supersedes this window, even if its call was compacted. */
  readonly laterWriteVersion?: string;
}

export interface RuntimeV2ProviderEffectFacts {
  readonly workspaceMayHaveChanged: boolean;
  /** Manual lookups belong to the admitted references, independently of file edits. */
  readonly knowledge?: {
    readonly references: readonly KnowledgeReference[];
    readonly receipts: ReadonlyMap<string, { name: string; content: string }>;
  };
  /** Last command that could have changed paths since the latest file edit. */
  readonly latestWorkspaceCommand?: {
    readonly id: string;
    readonly observed: ReturnType<typeof runtimeV2ObservedWorkspaceVersions>;
  };
  /** Latest succeeded check receipt per action identity at the current mutation boundary. */
  readonly postMutationCheckToolCallIds?: ReadonlySet<string>;
  readonly inconclusiveInspectionIds?: ReadonlySet<string>;
  readonly failedToolCallIds?: ReadonlySet<string>;
  /** Standard tool pairs closed without executing a canceled dependency.
   * These are transport completions, never attempted semantic effects. */
  readonly unexecutedToolCallIds?: ReadonlySet<string>;
  /** Runtime-scoped provider tool-call id -> committed mutation targets.
   *
   * This projection is derived from the durable command/effect ledger. The
   * provider transcript is transport history and must never infer that a
   * mutation committed merely because a tool message exists. */
  readonly committedMutationTargetsByToolCallId:
    ReadonlyMap<string, readonly string[]>;
  /** Provider tool-call ids whose successful pair was closed with an
   * already-committed read receipt rather than a second workspace read.
   *
   * Replay is control state owned by the durable effect ledger. It must not
   * be encoded into the source text shown to the model. */
  readonly replayedToolCallIds: ReadonlySet<string>;
  /** Count of cached source receipts re-materialized since the latest
   * committed mutation. The first replay is allowed to restore an evicted
   * source; once that exact source is visible again, another inspection
   * decision would be workset cycling rather than a new evidence frontier. */
  readonly replayedSourceReceiptCountSinceMutation: number;
  /** Successful reads and post-write versions proven by the effect ledger. Failed/rejected
   * tool text must never replace a current source artifact in the workset. */
  readonly sourceReadVersionsByToolCallId: ReadonlyMap<string, SourceVersionFact>;
  /** Source and search results made stale by a child write, a shell
   * operation, or a proven disk mismatch carry no current authority. */
  readonly invalidatedSourceReadToolCallIds: ReadonlySet<string>;
  /** A correctable failed editor reopens one cache replay for that exact
   * target. This fact comes from the durable command/effect ledger so restart
   * cannot change the recovery surface. */
  readonly correctiveReplayTargetsByToolCallId?:
    ReadonlyMap<string, readonly string[]>;
  /** Correctable workspace-mutation failures whose bounded diagnostic must
   * remain in the active decision view across the source replay they request.
   * The rejected patch body stays redacted; this durable id set preserves the
   * causal result until a mutation commits and establishes a new boundary. */
  readonly correctiveMutationFailureToolCallIds?: ReadonlySet<string>;
  /** Exact failed editor request owned by each corrective failure. This is
   * control evidence only: it lets the action window prove that a newly
   * materialized source range actually covers the rejected mutation instead
   * of treating any prefix from the same file as sufficient. The provider
   * patch body is never rendered back into the recovery prompt. */
  readonly correctiveMutationRequirementsByToolCallId?: ReadonlyMap<
    string,
    {
      /** Durable event order for resolving competing recovery frontiers. */
      readonly sequence?: number;
      readonly toolName: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly target: string;
      readonly reasonCode: string;
    }
  >;
  /** Latest failed validation may remain beside newer source/recovery
   * frontiers. The durable validation ledger, never tool-result prose,
   * identifies which provider call owns that fact. */
  readonly failedValidationToolCallIds?: ReadonlySet<string>;
  /** Exact deterministic action failures since the latest committed mutation.
   * This set is derived from the canonical command/effect ledger, so it
   * survives checkpoint restore and has no process-local capacity limit. */
  readonly rejectedActionIdentities: ReadonlySet<string>;
  /** Observation or validation tools that returned the same non-empty result
   * for two materially different actions since the latest committed mutation.
   * Changing only query/path/command syntax cannot manufacture a new evidence
   * frontier from an equivalent diagnostic. */
  readonly repeatedObservationToolNames: ReadonlySet<string>;
}

const RESULT_SEMANTIC_TOOL_NAMES = new Set([
  "grep_search",
  "glob_search",
  "repo_map_search",
  "repo_map_context",
  "code_ast_query",
  "find_symbol_references",
  "git_status",
  "git_diff",
  "run_command",
  "browser_evaluate",
]);

const SOURCE_PREREQUISITE_REJECTION_CODES = new Set([
  "mutation_source_lease_missing",
  "mutation_source_text_mismatch",
  "mutation_target_lease_mismatch",
]);

export function deriveRuntimeV2ProviderEffectFacts(
  aggregate: TurnAggregateV1 | null,
): RuntimeV2ProviderEffectFacts {
  const writes = new Set(aggregate ? runtimeV2WorkspaceChangeReceipts(aggregate) : []);
  const sameFile = (a: string, b: string) => sameRuntimeV2File(a, b, aggregate?.turn?.workspaceKey);
  const packet = aggregate?.knowledgeContext;
  const knowledge = packet?.references.length && packet.state !== "stale" && packet.state !== "error"
    ? { references: packet.references, receipts: new Map<string, { name: string; content: string }>() }
    : undefined;
  const toolCallIdsByCommand = new Map<string, string>();
  const commandsByIdempotencyKey =
    new Map<string, RuntimeV2Command>();
  for (const event of aggregate?.events || []) {
    if (event.type !== "command.scheduled") continue;
    commandsByIdempotencyKey.set(
      event.command.idempotencyKey,
      event.command,
    );
    const toolCallId = String(
      event.command.payload.toolCallId || "",
    ).trim();
    if (toolCallId) {
      toolCallIdsByCommand.set(
        event.command.idempotencyKey,
        toolCallId,
      );
    }
  }

  const committedMutationTargetsByToolCallId =
    new Map<string, readonly string[]>();
  const replayedToolCallIds = new Set<string>();
  const replayedSourceTargetsByToolCallId = new Map<string, string>();
  let replayedSourceReceiptCountSinceMutation = 0;
  const sourceReadVersionsByToolCallId = new Map<string, SourceVersionFact>();
  const failedValidationToolCallIds = new Set<string>();
  const invalidatedSourceReadToolCallIds = new Set<string>();
  const workspaceReads = new Set<string>();
  let workspaceMayHaveChanged = writes.size > 0;
  let latestWorkspaceCommand: RuntimeV2ProviderEffectFacts["latestWorkspaceCommand"];
  const latestCheckByIdentity = new Map<string, string>();
  const invalidateWorkspaceReads = (
    verifiedUnchanged?: readonly { readonly target: string; readonly version: string }[],
  ) => {
    latestWorkspaceCommand = undefined;
    workspaceMayHaveChanged = true;
    for (const id of [...workspaceReads]) {
      const fact = sourceReadVersionsByToolCallId.get(id);
      const effectiveVersion = fact?.laterWriteVersion || fact?.version;
      const stillUnchanged = Boolean(
        verifiedUnchanged?.length &&
        fact &&
        effectiveVersion &&
        verifiedUnchanged.some(entry =>
          entry.version === effectiveVersion &&
          sameFile(entry.target, fact.target)
        ),
      );
      if (stillUnchanged) continue;
      invalidatedSourceReadToolCallIds.add(id);
      workspaceReads.delete(id);
    }
    replayedSourceReceiptCountSinceMutation = 0;
  };
  const correctiveReplayTargetsByToolCallId =
    new Map<string, readonly string[]>();
  const correctiveMutationFailureToolCallIds = new Set<string>();
  const correctiveMutationRequirementsByToolCallId = new Map<
    string,
    {
      readonly sequence?: number;
      readonly toolName: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly target: string;
      readonly reasonCode: string;
    }
  >();
  const rejectedActionIdentities = new Set<string>();
  const sourcePrerequisites = new Map<string, {
    readonly command: RuntimeV2Command;
    remainingTargets: readonly string[];
  }>();
  const sourceReadProtectedIdentities = new Set<string>();
  const inconclusiveInspectionIds = new Set<string>();
  const failedToolCallIds = new Set<string>();
  const unexecutedToolCallIds = new Set<string>();
  const observationActionsByFingerprint =
    new Map<string, Set<string>>();
  const repeatedObservationToolNames = new Set<string>();
  for (const event of aggregate?.events || []) {
    const skippedTool = isRuntimeV2UnexecutedToolReceipt(event);
    const skippedValidation = event.type === "validation.completed" &&
      !isRuntimeV2ValidationAttempt(event);
    if (skippedTool || skippedValidation) {
      const toolCallId = toolCallIdsByCommand.get(event.idempotencyKey);
      if (toolCallId) unexecutedToolCallIds.add(toolCallId);
    }
    if (!isRuntimeV2ValidationAttempt(event) || event.passed) continue;
    const toolCallId = toolCallIdsByCommand.get(event.idempotencyKey);
    if (toolCallId && !unexecutedToolCallIds.has(toolCallId)) failedValidationToolCallIds.add(toolCallId);
  }
  for (const event of aggregate?.events || []) {
    if (event.type === "provider.responded") {
      for (const receipt of event.result.actionReceipts || []) {
        // Both rejection and deferral close the provider call without running it.
        // The semantic rejection identity still governs whether it can be retried.
        unexecutedToolCallIds.add(receipt.call.id);
        // A repeated-rejection reflection carries no independent denial.
        // Reconstruct authority from its original receipt, including after
        // restoring a checkpoint written by the old unexecuted-action bug.
        if (
          receipt.status === "rejected" &&
          receipt.reasonCode !== "already_completed" &&
          receipt.reasonCode !== "already_rejected" &&
          receipt.reasonCode !== "source_already_visible"
        ) {
          rejectedActionIdentities.add(receipt.actionIdentity);
          sourcePrerequisites.delete(receipt.actionIdentity);
          sourceReadProtectedIdentities.add(receipt.actionIdentity);
        }
      }
    }
    if (event.type === "run.resumed") {
      const lastCapture = [...(aggregate?.events || [])].reverse().find(receipt =>
        receipt.sequence < event.sequence && receipt.type === "tool.completed" &&
        commandsByIdempotencyKey.get(receipt.idempotencyKey)?.payload.toolName === UNITY_GAME_VIEW_TOOL);
      if (lastCapture?.type === "tool.completed" && lastCapture.failureReasonCode === "unity_game_view_unavailable") {
        rejectedActionIdentities.delete(runtimeV2ProviderToolCallIdentity({ name: UNITY_GAME_VIEW_TOOL, arguments: {} }));
      }
      const paused = aggregate?.events.find(item => item.type === "run.paused" && item.blocker.requestId === event.requestId);
      if (paused?.type === "run.paused" && paused.blocker.actionIdentity) {
        const identity = paused.blocker.actionIdentity;
        // A failed command may already have produced effects. Recheck is not
        // authority to replay it; pre-execution denials remain recheckable.
        const executedFailure = aggregate?.events.some(receipt => {
          if (receipt.type !== "tool.completed" || receipt.sequence >= event.sequence || receipt.status !== "failed" || receipt.failureKind !== "execution_failed") return false;
          const command = commandsByIdempotencyKey.get(receipt.idempotencyKey);
          const name = String(command?.payload.toolName || "");
          return command && (name === "run_command" || name === "run_isolated_test" || isWorkspaceMutationToolName(name) || name === "mcp_call" || name === "computer_use") &&
            runtimeV2ProviderToolCallIdentity({ name, arguments: command.payload.arguments as Record<string, unknown> || {} }) === identity;
        });
        if (!executedFailure) {
          rejectedActionIdentities.delete(identity);
          sourcePrerequisites.delete(identity);
          sourceReadProtectedIdentities.delete(identity);
        }
      }
    }
    if ((event.type === "subagent.completed" && writes.has(event)) ||
        (event.type === "command.completed" && event.failureReasonCode === EFFECT_OUTCOME_UNKNOWN)) {
      const childMutationTargets = event.type === "subagent.completed" && event.status === "completed"
        ? event.evidence.filter(item => item.kind === "mutation")
          .map(item => normalizeRuntimeV2FileIdentity(item.target, aggregate?.turn?.workspaceKey)) : [];
      // One unknown target makes this an unbounded write, even when some
      // other targets were precisely identified in the same handoff.
      if (childMutationTargets.length && childMutationTargets.every((target): target is string => !!target) &&
          event.type === "subagent.completed") {
        for (const [id, fact] of sourceReadVersionsByToolCallId) {
          if (!childMutationTargets.some((target) => sameFile(target, fact.target))) continue;
          const version = event.evidence.find((item) => item.kind === "mutation" && sameFile(item.target, fact.target))?.version;
          if (event.run?.runId !== aggregate?.run?.identity.runId || !version || !/^sha256-[a-f0-9]{64}$/.test(version)) {
            invalidatedSourceReadToolCallIds.add(id);
          } else {
            sourceReadVersionsByToolCallId.set(id, { ...fact, laterWriteVersion: version });
          }
        }
        for (const [id, target] of replayedSourceTargetsByToolCallId) {
          if (childMutationTargets.some((mutationTarget) => sameFile(mutationTarget, target))) {
            invalidatedSourceReadToolCallIds.add(id);
          }
        }
      } else {
        invalidateWorkspaceReads();
      }
      latestCheckByIdentity.clear();
      observationActionsByFingerprint.clear();
      repeatedObservationToolNames.clear();
      correctiveMutationFailureToolCallIds.clear();
      correctiveMutationRequirementsByToolCallId.clear();
      rejectedActionIdentities.clear();
      sourcePrerequisites.clear();
      sourceReadProtectedIdentities.clear();
      continue;
    }
    if (event.type === "validation.completed") {
      if (isRuntimeV2ValidationAttempt(event) && event.passed) {
        const command = commandsByIdempotencyKey.get(event.idempotencyKey);
        const toolCallId = toolCallIdsByCommand.get(event.idempotencyKey);
        if (command && toolCallId && command.payload.toolName) {
          const identity = runtimeV2ProviderToolCallIdentity({
            name: String(command.payload.toolName),
            arguments: (command.payload.arguments as Record<string, unknown>) || {},
          });
          latestCheckByIdentity.set(identity, toolCallId);
        }
      }
      continue;
    }
    if (event.type !== "tool.completed") continue;
    if (isRuntimeV2UnexecutedToolReceipt(event)) continue;
    const command = commandsByIdempotencyKey.get(
      event.idempotencyKey,
    );
    const targets = writes.has(event) ? [...new Set(
      event.evidence
        .filter((evidence) => evidence.kind === "mutation")
        .map((evidence) => String(evidence.target || "").trim())
        .filter(Boolean),
    )] : [];
    if (targets.length) {
      for (const [id, fact] of sourceReadVersionsByToolCallId) {
        if (!targets.some(target => sameFile(target, fact.target))) continue;
        const version = event.evidence.find(item => item.kind === "mutation" && sameFile(item.target, fact.target))?.version;
        if (event.run?.runId !== aggregate?.run?.identity.runId || !version || !/^sha256-[a-f0-9]{64}$/.test(version)) {
          invalidatedSourceReadToolCallIds.add(id);
        } else {
          sourceReadVersionsByToolCallId.set(id, { ...fact, laterWriteVersion: version });
        }
      }
      for (const [id, target] of replayedSourceTargetsByToolCallId) {
        if (targets.some((mutationTarget) => sameFile(mutationTarget, target))) {
          invalidatedSourceReadToolCallIds.add(id);
        }
      }
    }
    const toolCallId = toolCallIdsByCommand.get(event.idempotencyKey);
    const rawArguments = command?.payload.arguments;
    const argumentsValue =
      rawArguments &&
        typeof rawArguments === "object" &&
        !Array.isArray(rawArguments)
        ? rawArguments as Record<string, unknown>
        : {};
    const toolName = String(
      command?.payload.toolName || "",
    ).trim();
    if (toolCallId && commandObservation(command, event)?.kind === "inconclusive") inconclusiveInspectionIds.add(toolCallId);
    if (toolCallId && event.status !== "succeeded") failedToolCallIds.add(toolCallId);
    if (knowledge && toolCallId && RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES.has(toolName) &&
        command?.kind === "execute_tool" && aggregate?.run && isSameCanonicalRunIdentity(event.run, aggregate.run.identity) &&
        isSameCanonicalRunIdentity(command.run, event.run) && event.status === "succeeded" &&
        event.receiptOrigin !== "replayed" && event.modelContent && event.evidence.some(item => item.kind === "tool")) {
      knowledge.receipts.set(toolCallId, { name: toolName, content: event.modelContent });
    }
    const mutationLeaseFailure = SOURCE_PREREQUISITE_REJECTION_CODES.has(event.failureReasonCode || "");
    const changedSourceRejection = event.failureKind === "source_mismatch" &&
      event.failureReasonCode === MUTATION_SOURCE_CHANGED_REASON;
    if (changedSourceRejection || event.observedAbsentDeleteTarget) workspaceMayHaveChanged = true;
    let rejectedTargets: readonly string[] = [];
    if (event.status !== "succeeded" && isWorkspaceMutationToolName(toolName) &&
        (event.failureKind === "source_mismatch" || event.failureKind === "mutation_rejected" || mutationLeaseFailure)) {
      const receiptTarget = event.presentation?.target || "";
      const candidates = event.missingSourceTargets?.length ? event.missingSourceTargets : [...new Set(
        resolveWorkspaceMutationTargets(toolName, argumentsValue, receiptTarget)
          .map(target => target.trim()).filter(Boolean),
      )];
      const needsFreshSource = event.failureKind === "source_mismatch" && (
        changedSourceRejection ||
        event.failureReasonCode === "mutation_preflight_search_text_mismatch" ||
        event.failureReasonCode === "mutation_preflight_invalid_patch"
      );
      rejectedTargets = needsFreshSource && candidates.some(target => sameFile(target, receiptTarget))
        ? [receiptTarget]
        : candidates;
      if (needsFreshSource) {
        for (const [readCallId, source] of sourceReadVersionsByToolCallId) {
          if (rejectedTargets.some(target => sameFile(target, source.target))) invalidatedSourceReadToolCallIds.add(readCallId);
        }
        for (const [readCallId, target] of replayedSourceTargetsByToolCallId) {
          if (rejectedTargets.some(drifted => sameFile(drifted, target))) invalidatedSourceReadToolCallIds.add(readCallId);
        }
      }
      if (toolCallId) {
        if (rejectedTargets.length) correctiveReplayTargetsByToolCallId.set(toolCallId, rejectedTargets);
        correctiveMutationFailureToolCallIds.add(toolCallId);
        correctiveMutationRequirementsByToolCallId.set(toolCallId, {
          ...(Number.isFinite(event.sequence) ? { sequence: event.sequence } : {}),
          toolName,
          arguments: argumentsValue,
          target: receiptTarget.trim(),
          reasonCode: String(event.failureReasonCode || "").trim(),
        });
      }
    }
    if (
      command?.kind === "execute_tool" &&
      event.status !== "succeeded" &&
      (
        event.failureKind === "protocol_invalid" ||
        event.failureKind === "not_authorized" ||
        event.failureKind === "execution_failed" ||
        event.failureKind === "mutation_rejected" ||
        event.failureKind === "source_mismatch" ||
        event.failureKind === "target_invalid"
      )
    ) {
      if (toolName) {
        const identity = runtimeV2ProviderToolCallIdentity({
          name: toolName,
          arguments: argumentsValue,
        });
        rejectedActionIdentities.add(identity);
        const leasePrerequisiteRejected = event.status === "blocked" &&
            (event.failureKind === "protocol_invalid" || event.failureKind === "source_mismatch") &&
            mutationLeaseFailure;
        // Only the missing inputs to the unexecuted action need a new read.
        // The actual ToolPort rechecks every target at execution time.
        if (!targets.length && rejectedTargets.length && (changedSourceRejection || leasePrerequisiteRejected) &&
            !sourceReadProtectedIdentities.has(identity)) {
          sourcePrerequisites.set(identity, { command, remainingTargets: rejectedTargets });
        } else {
          sourcePrerequisites.delete(identity);
          sourceReadProtectedIdentities.add(identity);
        }
      }
    }
    if (toolCallId && event.receiptOrigin === "replayed") {
      replayedToolCallIds.add(toolCallId);
      if (toolName === "read_file" && typeof argumentsValue.path === "string") replayedSourceTargetsByToolCallId.set(toolCallId, argumentsValue.path);
      replayedSourceReceiptCountSinceMutation += 1;
    }
    const source = event.evidence.find(
      (evidence) => evidence.kind === "source",
    );
    if (runtimeV2ToolMayChangeWorkspace(command, event)) {
      invalidateWorkspaceReads(event.verifiedUnchangedWorkspaceVersions);
      if (toolCallId) latestWorkspaceCommand = { id: toolCallId, observed: runtimeV2ObservedWorkspaceVersions(event) };
    }
    if (toolCallId && (source || targets.length || RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(toolName))) {
      workspaceReads.add(toolCallId);
    }
    if (toolCallId && source) {
      sourceReadVersionsByToolCallId.set(toolCallId, {
        target: String(source.target || "").trim(),
        version: String(source.version || "").trim(),
      });
    }
    if (event.status === "succeeded" && command?.kind === "execute_tool" &&
        toolName === "read_file" && source?.version) {
      for (const [identity, prerequisite] of sourcePrerequisites) {
        const priorRun = prerequisite.command.run;
        const readRun = command.run;
        if (!priorRun || !readRun ||
            priorRun.sessionKey !== readRun.sessionKey || priorRun.sessionEpoch !== readRun.sessionEpoch ||
            priorRun.turnId !== readRun.turnId || priorRun.runId !== readRun.runId ||
            priorRun.parentRunId !== readRun.parentRunId || priorRun.attemptId !== readRun.attemptId) continue;
        prerequisite.remainingTargets = prerequisite.remainingTargets.filter(target =>
          !sameFile(target, source.target));
        if (prerequisite.remainingTargets.length > 0) continue;
        // This only reopens provider eligibility for an unexecuted proposal.
        // The next request must still materialize current source and pass the
        // unchanged Tool-port lease, scope, permission and mutation preflight.
        rejectedActionIdentities.delete(identity);
        sourcePrerequisites.delete(identity);
      }
    }
    const observation = event.evidence.find((evidence) =>
      evidence.kind === "source" || evidence.kind === "tool"
    );
    const observationVersion = String(
      event.status === "succeeded" ? observation?.version || "" : event.diagnosticVersion || "",
    ).trim();
    const observationSummary = String(
      event.presentation?.observationSummary || "",
    ).trim();
    if (
      event.receiptOrigin !== "replayed" &&
      toolName &&
      RESULT_SEMANTIC_TOOL_NAMES.has(toolName) &&
      observationVersion &&
      observationSummary
    ) {
      const fingerprint = `${toolName}:${observationVersion}`;
      const actions = observationActionsByFingerprint.get(fingerprint) ||
        new Set<string>();
      actions.add(runtimeV2ProviderToolCallIdentity({
        name: toolName,
        arguments: argumentsValue,
      }));
      observationActionsByFingerprint.set(fingerprint, actions);
      if (actions.size >= 2) {
        repeatedObservationToolNames.add(toolName);
      }
    }
    if (
      event.status === "succeeded" &&
      event.receiptOrigin !== "replayed" &&
      !targets.length &&
      toolCallId &&
      committedMutationTargetsByToolCallId.size > 0 &&
      (toolName === "run_isolated_test" ||
        (toolName === "run_command" &&
          commandContainsFiniteValidator(String(argumentsValue.command || argumentsValue.cmd || ""))))
    ) {
      latestCheckByIdentity.set(
        runtimeV2ProviderToolCallIdentity({ name: toolName, arguments: argumentsValue }),
        toolCallId,
      );
    }
    if (
      event.status === "succeeded" &&
      toolCallId &&
      targets.length > 0
    ) {
      latestWorkspaceCommand = undefined;
      latestCheckByIdentity.clear();
      committedMutationTargetsByToolCallId.set(toolCallId, targets);
      if (
        targets.length === 1 && event.receiptOrigin !== "replayed" &&
        (toolName === "write_file" || (PATCH_TOOL_NAMES.has(toolName) &&
          typeof event.modelContent === "string" &&
          (event.modelContent.startsWith("READ_FILE_RESULT\n") || event.modelContent.includes("\nREAD_FILE_RESULT\n"))))
      ) {
        const mut = event.evidence.find((evidence) => evidence.kind === "mutation");
        if (mut?.target && mut.version && /^sha256-[a-f0-9]{64}$/.test(mut.version)) {
          sourceReadVersionsByToolCallId.set(toolCallId, {
            target: String(mut.target).trim(),
            version: String(mut.version).trim(),
          });
        }
      }
      correctiveMutationFailureToolCallIds.clear();
      correctiveMutationRequirementsByToolCallId.clear();
      rejectedActionIdentities.clear();
      sourcePrerequisites.clear();
      sourceReadProtectedIdentities.clear();
      observationActionsByFingerprint.clear();
      repeatedObservationToolNames.clear();
      replayedSourceReceiptCountSinceMutation = 0;
    }
  }
  // Keep cached reads and the provider's editable ranges on the same version.
  for (const [id, fact] of sourceReadVersionsByToolCallId) {
    if (fact.laterWriteVersion && fact.laterWriteVersion !== fact.version) invalidatedSourceReadToolCallIds.add(id);
  }
  return {
    ...(knowledge?.receipts.size ? { knowledge } : {}),
    unexecutedToolCallIds,
    workspaceMayHaveChanged,
    latestWorkspaceCommand,
    ...(latestCheckByIdentity.size ? { postMutationCheckToolCallIds: new Set(latestCheckByIdentity.values()) } : {}),
    committedMutationTargetsByToolCallId,
    replayedToolCallIds,
    replayedSourceReceiptCountSinceMutation,
    sourceReadVersionsByToolCallId,
    invalidatedSourceReadToolCallIds,
    correctiveReplayTargetsByToolCallId,
    correctiveMutationFailureToolCallIds,
    correctiveMutationRequirementsByToolCallId,
    failedValidationToolCallIds,
    rejectedActionIdentities, failedToolCallIds, inconclusiveInspectionIds,
    repeatedObservationToolNames,
  };
}

export interface RuntimeV2LatestCorrectiveMutationFailure {
  readonly toolCallId: string;
  readonly targets: readonly string[];
  readonly requirement: {
    readonly sequence?: number;
    readonly toolName: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly target: string;
    readonly reasonCode: string;
  } | null;
}

/** Older rejected editors are closed branches. Only the newest failed
 * mutation may own the next corrective source or mutation decision. */
export function latestRuntimeV2CorrectiveMutationFailure(
  effects: RuntimeV2ProviderEffectFacts,
): RuntimeV2LatestCorrectiveMutationFailure | null {
  const toolCallIds = [
    ...(effects.correctiveMutationFailureToolCallIds || []),
  ];
  const toolCallId = toolCallIds[toolCallIds.length - 1] || "";
  if (!toolCallId) return null;
  return {
    toolCallId,
    targets:
      effects.correctiveReplayTargetsByToolCallId?.get(toolCallId) || [],
    requirement:
      effects.correctiveMutationRequirementsByToolCallId?.get(toolCallId) ||
      null,
  };
}
