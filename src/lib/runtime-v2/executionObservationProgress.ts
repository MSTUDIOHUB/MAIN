import { commandObservation } from "./commandObservation";
import { READ_COMMAND_OUTPUT } from "../commandDiagnostics";
import { TOOL_SEARCH_TOOL_NAME } from "../toolSearch";
import { extractReadFileWindowMetadata, recordReadWindowCoverage } from "../readFileWindow";
import { resolveWorkspaceMutationTargets } from "../workspaceMutationTools";
import { normalizeRuntimeV2FileIdentity } from "./fileIdentity";
import { EFFECT_OUTCOME_UNKNOWN } from "./effectDispatch";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command } from "./contracts";
import type { RuntimeV2Event } from "./events";
import { scheduledCommandsByKey } from "./executionContract";
import { runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "./turnTaskReceipt";
import { hasRuntimeV2ValidationVerdict, isIsolatedTestAttempt } from "./validationAttempt";
import { comparableMutationVersion } from "./validationReceipt";
import { validationKey } from "./validationRetry";
import { runtimeV2EvidenceVersion, runtimeV2ObservationDigest } from "./evidenceVersion";
import { runtimeV2UnityRepairObservations, runtimeV2UnityRepairObservationKey } from "./unityRepairLoop";

const EMPTY_SEARCH = runtimeV2EvidenceVersion([]);
const EMPTY_SEARCH_OBSERVATION = runtimeV2ObservationDigest([]);

const SOURCE_VISIBILITY_REASON_CODES = new Set([
  "mutation_source_lease_missing",
  "mutation_target_lease_mismatch",
]);
const SOURCE_VISIBILITY_CONTENT_PATTERN = /^MUTATION_SOURCE_(?:RANGE_)?NOT_VISIBLE:/;

export function isRuntimeV2SourceVisibilityRejection(event: RuntimeV2Event): boolean {
  if (event.type !== "tool.completed" || event.status === "succeeded") return false;
  if (event.failureReasonCode && SOURCE_VISIBILITY_REASON_CODES.has(event.failureReasonCode)) {
    return true;
  }
  return typeof event.modelContent === "string" &&
    SOURCE_VISIBILITY_CONTENT_PATTERN.test(event.modelContent.trim());
}

export function sourceVisibilityRejectionTargets(
  event: Extract<RuntimeV2Event, { readonly type: "tool.completed" }>,
  command?: RuntimeV2Command,
): string[] {
  const fromArgs = command?.payload.toolName
    ? resolveWorkspaceMutationTargets(
        String(command.payload.toolName),
        (command.payload.arguments || {}) as Record<string, unknown>,
      )
    : [];
  const targets = fromArgs.length > 0
    ? fromArgs
    : typeof event.presentation?.target === "string"
      ? event.presentation.target.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
  return [...new Set(targets)];
}

/** One forward pass for the controller and recovery projection. The same
 * verified range may restore visibility once per target/version. Editing an
 * unrelated file must not renew this allowance. */
export function sourceWindowProgress(state: TurnAggregateV1, commands = scheduledCommandsByKey(state)) {
  const coverage = new Map<string, Array<[number, number]>>();
  const pending = new Set<string>();
  const restored = new Map<string, Set<string>>();
  const identity = (value: string) => normalizeRuntimeV2FileIdentity(value, state.turn?.workspaceKey);
  function reset(target: string | null) {
    if (target) {
      pending.delete(target);
      restored.delete(target);
    } else {
      pending.clear();
      restored.clear();
    }
  }
  return (event: RuntimeV2Event, command?: RuntimeV2Command): boolean | undefined => {
    if (!("run" in event) || event.run.runId !== state.run?.identity.runId) return;
    if (event.type === "command.completed" && event.failureReasonCode === EFFECT_OUTCOME_UNKNOWN) reset(null);
    if (event.type !== "tool.completed" && event.type !== "subagent.completed") return;
    if (event.type === "tool.completed" && event.receiptOrigin === "replayed") return;
    const scheduled = event.type === "tool.completed" ? command ?? commands.get(event.idempotencyKey) : undefined;
    for (const item of event.evidence) {
      if (item.kind === "mutation") reset(identity(item.target));
    }
    if (event.type !== "tool.completed") return;
    if (isRuntimeV2SourceVisibilityRejection(event)) {
      for (const target of sourceVisibilityRejectionTargets(event, scheduled)) {
        const path = identity(target);
        if (path) pending.add(path);
      }
      return;
    }
    if (event.status !== "succeeded" || (scheduled?.payload.toolName ?? event.presentation?.toolName) !== "read_file") return;
    const window = extractReadFileWindowMetadata(event.modelContent ?? "");
    if (!window) return;
    let progress: boolean | undefined;
    for (const item of event.evidence) {
      if (item.kind !== "source" || item.version !== window.contentVersion) continue;
      const target = identity(item.target);
      if (!target) continue;
      const requested = pending.delete(target);
      const novel = recordReadWindowCoverage(coverage, JSON.stringify([target, item.version]), window);
      if (novel || !requested) {
        progress = novel || !!progress;
        continue;
      }
      const key = JSON.stringify([item.version, window.returnedStartLine, window.returnedEndLine,
        window.returnedStartChar, window.returnedEndChar]);
      const used = restored.get(target) ?? new Set<string>();
      progress = !used.has(key) || !!progress;
      used.add(key);
      restored.set(target, used);
    }
    return progress;
  };
}

/** A new receipt is useful only when it supplies a previously unseen fact. */
export function runtimeV2NovelExecutionObservationSequences(state: TurnAggregateV1): ReadonlySet<number> {
  const novelSequences = new Set<number>();
  const facts = new Set<string>();
  const commands = scheduledCommandsByKey(state);
  const editorObservations = runtimeV2UnityRepairObservations(state);
  let discoveryOpen = false;
  const remember = (key: string, sequence: number, discovery = false) => {
    if (facts.has(key)) return false;
    facts.add(key);
    if (discovery && discoveryOpen) return false;
    novelSequences.add(sequence);
    return true;
  };
  const observeWindow = sourceWindowProgress(state, commands);
  for (const event of state.events) {
    if ("run" in event && event.run.runId !== state.run?.identity.runId) continue;
    if (event.type === "tool.completed") {
      const name = commands.get(event.idempotencyKey)?.payload.toolName ?? event.presentation?.toolName;
      // Finding a tool changes the available actions, never the evidence for
      // the task. Query text and newly advertised schemas cannot buy retries.
      if (event.receiptOrigin === "replayed" || name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME ||
          name === TOOL_SEARCH_TOOL_NAME) continue;
    }
    const windowProgress = observeWindow(event);
    if (windowProgress !== undefined) {
      if (windowProgress) {
        novelSequences.add(event.sequence);
        discoveryOpen = false;
      }
      continue;
    }
    if (event.type === "tool.completed" && event.presentation?.toolName === READ_COMMAND_OUTPUT) {
      // IDs, offsets and queries carry no novelty. Only the actual returned data does.
      if (event.status === "succeeded" && event.diagnosticVersion &&
          remember("diagnostic:" + event.diagnosticVersion, event.sequence)) discoveryOpen = false;
      continue;
    }
    if (isIsolatedTestAttempt(event)) {
      const test = event.isolatedTest;
      if (remember(JSON.stringify(["local", test.sources, test.outcome, test.exitCode, test.expectedOutputDigest,
        test.sourcesCurrent, test.cleanup.verified, event.diagnosticVersion]), event.sequence)) discoveryOpen = false;
      continue;
    }
    if (event.type === "validation.completed") {
      // Timings and receipt ids change on every run, even for the same check.
      if (hasRuntimeV2ValidationVerdict(event)) {
        const key = JSON.stringify(["check", event.mutationBoundarySequence, validationKey(state, event, commands),
          event.passed, event.failureKind, event.failureReasonCode]);
        if (remember(key, event.sequence)) discoveryOpen = false;
      }
      continue;
    }
    const observed = editorObservations.get(event.sequence) ?? runtimeV2UnityRepairObservationKey(state, event);
    if (observed !== undefined) {
      if (remember(observed, event.sequence)) discoveryOpen = false;
      continue;
    }
    const evidence = event.type === "tool.completed" && event.status === "succeeded" ? event.evidence
      : event.type === "observation.recorded" ? [event.evidence]
      : event.type === "subagent.completed" && event.status === "completed" ? event.evidence : [];
    const tool = event.type === "tool.completed" ? event.presentation?.toolName : undefined;
    // Switching from a search tool to a read-only shell inspection does
    // not restart discovery. File reads and validation have their own evidence.
    const shell = event.type === "tool.completed" && tool === "run_command"
      ? commands.get(event.idempotencyKey) : undefined;
    const inspection = event.type === "tool.completed" && shell && commandObservation(shell, event);
    if (inspection) {
      if (inspection.digest && inspection.kind === "content") {
        if (remember("content:" + inspection.digest, event.sequence)) discoveryOpen = false;
      } else if (inspection.digest && inspection.kind === "discovery" &&
          remember("discovery:" + inspection.digest, event.sequence, true)) discoveryOpen = true;
      continue;
    }
    const discovery = tool === "grep_search" || tool === "glob_search" ||
      (event.type === "tool.completed" && shell?.kind === "execute_tool" &&
        !runtimeV2ToolMayChangeWorkspace(shell, event));
    for (const item of evidence) {
      if (discovery && (!item.version || item.version === EMPTY_SEARCH || item.version === EMPTY_SEARCH_OBSERVATION)) continue;
      // A patch and a full write can produce the same bytes and different receipts.
      const key = item.kind === "mutation"
        ? JSON.stringify([item.kind, item.target, comparableMutationVersion(item.version)])
        : discovery
        ? JSON.stringify([tool, item.version])
        : JSON.stringify([item.kind, item.target, item.version, event.type === "tool.completed" ? event.modelContent : undefined]);
      if (!remember(key, event.sequence, discovery)) continue;
      if (discovery) discoveryOpen = true;
      else if (tool === "read_file" || item.kind === "mutation" || event.type === "subagent.completed") discoveryOpen = false;
    }
  }
  return novelSequences;
}
