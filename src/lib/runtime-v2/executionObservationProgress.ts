import { READ_COMMAND_OUTPUT } from "../commandDiagnostics";
import { extractReadFileWindowMetadata, recordReadWindowCoverage } from "../readFileWindow";
import type { TurnAggregateV1 } from "./aggregate";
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

/** A new receipt is useful only when it supplies a previously unseen fact. */
export function runtimeV2NovelExecutionObservationSequences(state: TurnAggregateV1): ReadonlySet<number> {
  const novelSequences = new Set<number>();
  const facts = new Set<string>();
  const coverage = new Map<string, Array<[number, number]>>();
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
  for (const event of state.events) {
    if ("run" in event && event.run.runId !== state.run?.identity.runId) continue;
    if (event.type === "tool.completed" && (event.receiptOrigin === "replayed" ||
        commands.get(event.idempotencyKey)?.payload.toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME)) continue;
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
    const discovery = tool === "grep_search" || tool === "glob_search" ||
      (event.type === "tool.completed" && shell?.kind === "execute_tool" &&
        !runtimeV2ToolMayChangeWorkspace(shell, event));
    const window = tool === "read_file" && event.type === "tool.completed" ? extractReadFileWindowMetadata(event.modelContent ?? "") : null;
    for (const item of evidence) {
      if (discovery && (!item.version || item.version === EMPTY_SEARCH || item.version === EMPTY_SEARCH_OBSERVATION)) continue;
      if (window && item.kind === "source" && window.contentVersion === item.version) {
        if (recordReadWindowCoverage(coverage, JSON.stringify([item.target, item.version]), window)) {
          novelSequences.add(event.sequence);
          discoveryOpen = false;
        }
        continue;
      }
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
