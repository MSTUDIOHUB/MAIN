import { commandObservation } from "../../lib/runtime/commandObservation";
import { createRuntimeV2SourceReplayIndex, type RuntimeV2SourceReplay } from "./executionSourceReplay";
import { approvedPlanReads } from "./executionPlanRead";
import type {
  RuntimeV2Command,
  TurnAggregateV1,
} from "../../lib/runtime";
import {
  isWorkspaceMutationToolName,
  PATCH_TOOL_NAMES,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import {
  runtimeV2ProviderToolCallIdentity,
} from "./providerReadReceipts";
import { EFFECT_OUTCOME_UNKNOWN } from "../../lib/runtime/effectDispatch";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime/validationAttempt";
import { commandContainsFiniteValidator } from "../../lib/validationContract";
import { isRuntimeV2UnexecutedToolReceipt, runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "../../lib/runtime/toolReceipt";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import { runtimeV2WorkspaceChangeReceipts } from "../../lib/runtime/validationReceipt";
import { RUNTIME_V2_KNOWLEDGE_READ_TOOL_NAMES, RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES, UNITY_GAME_VIEW_TOOL } from "../../lib/runtime/workspaceReadPolicy";
import type { KnowledgeReference } from "../../lib/knowledgeReferences";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { MUTATION_SOURCE_CHANGED_REASON } from "./executionMutationRejection";

import { revalidateSourceFragments, verifiedSourceEdit, type SourceVersionFact } from "./executionSourceRevalidation";

export interface RuntimeV2ProviderEffectFacts {
  readonly workspaceMayHaveChanged: boolean;
  readonly workspaceKey?: string;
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
  /** Standard tool pairs closed without executing a canceled dependency or a deferred wait.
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
  /** Tool-call ids for replayed source reads -> requested target path, kept even
   * after a later mutation invalidates the replay proof. */
  readonly replayedSourceTargetsByToolCallId?: ReadonlyMap<string, string>;
  /** Count of cached source receipts re-materialized since the latest
   * committed mutation. The first replay is allowed to restore an evicted
   * source; once that exact source is visible again, another inspection
   * decision would be workset cycling rather than a new evidence frontier. */
  readonly replayedSourceReceiptCountSinceMutation: number;
  /** Successful reads and post-write versions proven by the effect ledger. Failed/rejected
   * tool text must never replace a current source artifact in the workset. */
  readonly sourceReadVersionsByToolCallId: ReadonlyMap<string, SourceVersionFact>;
  /** Re-materializations tied to an earlier successful same-attempt read. */
  readonly verifiedSourceReplays?: ReadonlyMap<string, RuntimeV2SourceReplay>;
  /** A blocked proposal still needs exact coverage in the current request. */
  readonly replayRepairableActions?: ReadonlySet<string>;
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
  const planReads = approvedPlanReads(aggregate);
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
  const replays = createRuntimeV2SourceReplayIndex(aggregate?.turn?.workspaceKey, invalidatedSourceReadToolCallIds);
  const workspaceReads = new Set<string>();
  const latestSourceVersion = new Map<string, string>();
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
      const source = fact || replays.proofs.get(id);
      const stillUnchanged = source && verifiedUnchanged?.some(entry =>
        entry.version === (fact?.laterWriteVersion || source.version) && sameFile(entry.target, source.target)
      );
      if (stillUnchanged) continue;
      invalidatedSourceReadToolCallIds.add(id);
      workspaceReads.delete(id);
    }
    replayedSourceReceiptCountSinceMutation = 0;
  };
  const invalidateWrittenSources = (event: Extract<TurnAggregateV1["events"][number],
    { type: "tool.completed" | "subagent.completed" }>) => {
    const mutations = event.evidence.filter(item => item.kind === "mutation");
    const keys = mutations.map(item => normalizeRuntimeV2FileIdentity(item.target, aggregate?.turn?.workspaceKey));
    // A partially specified change cannot prove that any sibling was untouched.
    if (!keys.length || !keys.every((key): key is string => !!key && key !== "*")) {
      invalidateWorkspaceReads();
      return;
    }
    replays.invalidate(keys);
    keys.forEach((key, index) => {
      const version = mutations[index]?.version;
      if (version) latestSourceVersion.set(key, version);
    });
    let edit: ReturnType<typeof verifiedSourceEdit> | null = null;
    for (const [id, fact] of sourceReadVersionsByToolCallId) {
      const change = mutations.find(item => sameFile(item.target, fact.target));
      if (!change) continue;
      const version = change.version;
      if (event.run?.runId !== aggregate?.run?.identity.runId || !version || !/^sha256-[a-f0-9]{64}$/.test(version)) {
        invalidatedSourceReadToolCallIds.add(id);
      } else {
        // A new read may be allowed, but a cached response must never
        // purport to be a read at the new version. Keep the old receipt.
        let revalidated: SourceVersionFact["revalidated"];
        if (fact.receipt && version !== fact.version && event.type === "tool.completed" &&
            !invalidatedSourceReadToolCallIds.has(id) && change.previousVersion === (fact.laterWriteVersion ?? fact.version)) {
          if (edit === null) edit = verifiedSourceEdit(event, commandsByIdempotencyKey.get(event.idempotencyKey),
            aggregate?.run?.identity, aggregate?.turn?.workspaceKey);
          if (edit) revalidated = revalidateSourceFragments(fact, edit, aggregate?.turn?.workspaceKey);
        }
        sourceReadVersionsByToolCallId.set(id, { ...fact, laterWriteVersion: version, revalidated });
      }
    }
    for (const [id, target] of replayedSourceTargetsByToolCallId) {
      if (keys.some(key => sameFile(key, target))) invalidatedSourceReadToolCallIds.add(id);
    }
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
    readonly replayIds?: Set<string>;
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
    const completed = event.type === "command.completed" && event.status === "succeeded"
      ? commandsByIdempotencyKey.get(event.idempotencyKey) : undefined;
    const deferredWait = event.type === "command.completed" && completed?.kind === "join_subagents" &&
      Array.isArray(completed.payload.deferredJobIds);
    if (skippedTool || skippedValidation || deferredWait) {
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
      if (event.type === "subagent.completed") invalidateWrittenSources(event);
      else invalidateWorkspaceReads();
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
    if (writes.has(event)) {
      invalidateWrittenSources(event);
    } else if (event.status === "succeeded" && event.receiptOrigin !== "replayed" &&
        event.effectKind === "workspace_change") {
      // A malformed change receipt has no authority to prove a bounded edit.
      invalidateWorkspaceReads();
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
          if (rejectedTargets.some(target => sameFile(target, source.target))) {
            invalidatedSourceReadToolCallIds.add(readCallId);
          }
        }
        for (const [readCallId, target] of replayedSourceTargetsByToolCallId) {
          if (rejectedTargets.some(drifted => sameFile(drifted, target))) {
            invalidatedSourceReadToolCallIds.add(readCallId);
          }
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
          const allowReplay = leasePrerequisiteRejected && (
            event.failureReasonCode === "mutation_source_lease_missing" || event.failureReasonCode === "mutation_target_lease_mismatch"
          );
          sourcePrerequisites.set(identity, { command, remainingTargets: rejectedTargets,
            ...(allowReplay && { replayIds: new Set<string>() }) });
        } else {
          sourcePrerequisites.delete(identity);
          sourceReadProtectedIdentities.add(identity);
        }
      }
    }
    if (event.status === "succeeded" && isWorkspaceMutationToolName(toolName) && sourcePrerequisites.size) {
      // A successful call consumes its proposal even if the executor did
      // not report a versioned workspace change. Never infer a new write.
      const identity = runtimeV2ProviderToolCallIdentity({ name: toolName, arguments: argumentsValue });
      if (sourcePrerequisites.delete(identity)) rejectedActionIdentities.delete(identity);
    }
    const currentRead = command?.kind === "execute_tool" && toolName === "read_file" &&
      event.status === "succeeded" && command.run && event.run && isSameCanonicalRunIdentity(command.run, event.run) &&
      (!aggregate?.run || isSameCanonicalRunIdentity(event.run, aggregate.run.identity));
    if (toolCallId && event.receiptOrigin === "replayed") {
      replayedToolCallIds.add(toolCallId);
      if (toolName === "read_file" && typeof argumentsValue.path === "string") {
        replayedSourceTargetsByToolCallId.set(toolCallId, argumentsValue.path);
        if (currentRead && aggregate?.run) {
          replays.replay(toolCallId, argumentsValue.path, event, command.payload.reusedReadReceiptDigest);
        }
      }
      replayedSourceReceiptCountSinceMutation += 1;
    }
    const source = event.status === "succeeded" && event.receiptOrigin !== "replayed"
      ? event.evidence.find(evidence => evidence.kind === "source") : undefined;
    if (runtimeV2ToolMayChangeWorkspace(command, event)) {
      invalidateWorkspaceReads(event.verifiedUnchangedWorkspaceVersions);
      if (toolCallId) latestWorkspaceCommand = { id: toolCallId, observed: runtimeV2ObservedWorkspaceVersions(event) };
    }
    if (toolCallId && (source || targets.length || RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(toolName))) {
      workspaceReads.add(toolCallId);
    }
    if (toolCallId && source) {
      const read = currentRead ? planReads?.receipt(event) ?? event : event;
      const target = String(source.target || "").trim();
      const version = String(source.version || "").trim();
      const key = normalizeRuntimeV2FileIdentity(target, aggregate?.turn?.workspaceKey);
      if (currentRead && key && version && sameFile(String(argumentsValue.path || ""), target)) {
        // Never let an older, wider window fill holes in a changed file.
        const priorVersion = latestSourceVersion.get(key);
        if (priorVersion && priorVersion !== version) {
          workspaceMayHaveChanged = true;
          for (const id of workspaceReads) {
            const prior = sourceReadVersionsByToolCallId.get(id) || replays.proofs.get(id);
            if (prior && (sourceReadVersionsByToolCallId.get(id)?.laterWriteVersion ?? prior.version) !== version &&
                sameFile(prior.target, target)) {
              invalidatedSourceReadToolCallIds.add(id);
              workspaceReads.delete(id);
            }
          }
        }
        latestSourceVersion.set(key, version);
        if (!replays.read(target, { id: toolCallId, version, event: read })) invalidatedSourceReadToolCallIds.add(toolCallId);
      } else if (toolName === "read_file" && aggregate?.run) {
        invalidatedSourceReadToolCallIds.add(toolCallId);
      }
      sourceReadVersionsByToolCallId.set(toolCallId, { target, version,
        ...(currentRead && read.modelContent !== undefined && { receipt: read.modelContent }) });
    }
    const replay = toolCallId && replays.proofs.get(toolCallId);
    const supplied = source || (replay && !replay.characterPage && replay.receipt !== undefined ? replay : undefined);
    if (toolCallId && currentRead && !invalidatedSourceReadToolCallIds.has(toolCallId) && supplied?.version &&
        sameFile(String(argumentsValue.path || ""), supplied.target)) {
      for (const [identity, prerequisite] of sourcePrerequisites) {
        if (!prerequisite.command.run || !isSameCanonicalRunIdentity(prerequisite.command.run, command.run) ||
            (replay && !prerequisite.replayIds)) continue;
        const remaining = prerequisite.remainingTargets.filter(target => !sameFile(target, supplied.target));
        if (remaining.length === prerequisite.remainingTargets.length) continue;
        if (replay) prerequisite.replayIds!.add(toolCallId);
        prerequisite.remainingTargets = remaining;
        if (remaining.length || prerequisite.replayIds?.size) continue;
        // Only the proposal reopens. Actual execution still requires
        // a current ToolPort lease, scope, permission and preflight.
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
  // A later write can restore the original whole-file digest. The transcript
  // verifies the full body in that case. Fragment chains cannot restart.
  for (const [id, fact] of sourceReadVersionsByToolCallId) {
    if (fact.laterWriteVersion && fact.laterWriteVersion !== fact.version && !fact.revalidated) {
      invalidatedSourceReadToolCallIds.add(id);
    }
  }
  for (const [id, proof] of replays.proofs) {
    if (invalidatedSourceReadToolCallIds.has(id) || proof.sourceCallIds.some(origin => invalidatedSourceReadToolCallIds.has(origin))) {
      replays.proofs.delete(id);
    }
  }
  const replayRepairableActions = new Set<string>();
  for (const [identity, prerequisite] of sourcePrerequisites) {
    if (!prerequisite.remainingTargets.length && prerequisite.replayIds?.size &&
        [...prerequisite.replayIds].every(id => replays.proofs.has(id))) replayRepairableActions.add(identity);
  }
  return {
    workspaceKey: aggregate?.turn?.workspaceKey,
    ...(knowledge?.receipts.size ? { knowledge } : {}),
    unexecutedToolCallIds,
    workspaceMayHaveChanged,
    latestWorkspaceCommand,
    ...(latestCheckByIdentity.size ? { postMutationCheckToolCallIds: new Set(latestCheckByIdentity.values()) } : {}),
    committedMutationTargetsByToolCallId,
    replayedToolCallIds,
    replayedSourceTargetsByToolCallId,
    replayedSourceReceiptCountSinceMutation,
    sourceReadVersionsByToolCallId,
    verifiedSourceReplays: replays.proofs,
    replayRepairableActions,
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
