import { getFileMetadata, readFileWindow } from "../../lib/ipc";
import {
  isRuntimeV2FileVersion,
  isRuntimeV2FileVersionSourceReceipt,
  normalizeRuntimeV2Checkpoint,
  type RuntimeV2EvidenceReference,
  type RuntimeV2RunIdentity,
  type WorkPlanRuntimeEvidence,
} from "../../lib/runtime";
import { scheduledCommandsByKey } from "../../lib/runtime/executionContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { isEphemeralPlanArtifactPath } from "../../lib/workflowModels";
import { nextEvidenceId } from "./executionEvidence";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";

export interface CarriedSessionSourceCandidate {
  readonly target: string;
  readonly version: string;
}

const DEFAULT_CARRYOVER_MAX_FILES = 48;

const OPTIONAL_WORKSPACE_RULE_PATHS = new Set([
  "agents.md",
  "agent.md",
  "claude.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
]);

function isOptionalWorkspaceRulePath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  return OPTIONAL_WORKSPACE_RULE_PATHS.has(normalized);
}

function isConcreteCarryoverFileTarget(target: string): boolean {
  return Boolean(target && target !== "." && !target.endsWith("/") &&
    !/[\u0000-\u001f\u007f]/.test(target));
}

export function canonicalCarryoverSha256Version(raw: unknown): string | null {
  const value = String(raw || "").trim().toLowerCase();
  if (!value || value.startsWith("deleted")) return null;
  if (/^sha256-[a-f0-9]{64}$/.test(value)) return value;
  if (/^[a-f0-9]{64}$/.test(value)) return `sha256-${value}`;
  return null;
}

function recordCandidateVersion(
  latestByTarget: Map<string, string>,
  workspaceKey: string,
  evidence: RuntimeV2EvidenceReference,
): void {
  if (evidence.kind !== "source" && evidence.kind !== "mutation") return;
  const rawTarget = String(evidence.target || "").trim();
  if (!isConcreteCarryoverFileTarget(rawTarget)) return;
  const target = normalizeValidationWorkspaceCwd(rawTarget, workspaceKey);
  if (
    !target ||
    !isConcreteCarryoverFileTarget(target) ||
    isEphemeralPlanArtifactPath(target) ||
    target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().startsWith(".main/plans/")
  ) return;
  if (String(evidence.version || "").trim().toLowerCase().startsWith("deleted")) {
    latestByTarget.delete(target);
    return;
  }
  if (!isRuntimeV2FileVersion(evidence.version)) return;
  const canonical = canonicalCarryoverSha256Version(evidence.version);
  if (!canonical) return;
  latestByTarget.delete(target);
  latestByTarget.set(target, canonical);
}

/** Collect latest SHA-256 file versions observed or written in earlier closed
 * turns of the same session & workspace so follow-up turns do not start blind. */
export function collectPriorSessionVersionedSources(input: {
  readonly state: any;
  readonly sessionKey: string;
  readonly workspaceKey: string;
  readonly excludeTurnId: string;
  readonly sourceTurnId?: string;
  readonly sessionEpoch?: string;
  readonly maxFiles?: number;
}): readonly CarriedSessionSourceCandidate[] {
  const sessionKey = String(input.sessionKey || "").trim();
  const workspaceKey = String(input.workspaceKey || "").trim();
  const checkpoints = input.state?.runtimeV2Checkpoints;
  if (!sessionKey || !workspaceKey || !checkpoints || typeof checkpoints !== "object") {
    return [];
  }
  const normalizedCheckpoints = Object.entries(checkpoints as Record<string, unknown>)
    .filter(([turnId]) => !input.sourceTurnId || input.sourceTurnId === turnId)
    .map(([turnId, raw]) =>
      normalizeRuntimeV2Checkpoint(raw, { sessionKey, turnId, ...(input.sessionEpoch ? { sessionEpoch: input.sessionEpoch } : {}) }),
    )
    .filter((cp): cp is NonNullable<typeof cp> =>
      Boolean(
        cp &&
        cp.owner.turnId !== input.excludeTurnId &&
        cp.owner.workspaceKey === workspaceKey &&
        cp.aggregate.terminalOutcome,
      ),
    )
    .sort((left, right) => {
      const timeDiff =
        (left.updatedAt || left.aggregate.updatedAt || 0) -
        (right.updatedAt || right.aggregate.updatedAt || 0);
      return timeDiff !== 0 ? timeDiff : left.owner.turnId.localeCompare(right.owner.turnId);
    });

  const latestByTarget = new Map<string, string>();
  for (const cp of normalizedCheckpoints) {
    let sawEventEvidence = false;
    const commands = scheduledCommandsByKey(cp.aggregate);
    for (const event of cp.aggregate.events) {
      if (event.type === "observation.recorded") {
        sawEventEvidence = true;
        recordCandidateVersion(latestByTarget, workspaceKey, event.evidence);
      } else if (event.type === "tool.completed" && event.status === "succeeded") {
        sawEventEvidence = true;
        const isSourceReceipt = isRuntimeV2FileVersionSourceReceipt(event, commands);
        for (const evidence of event.evidence) {
          if (isSourceReceipt || evidence.kind === "mutation") {
            recordCandidateVersion(latestByTarget, workspaceKey, evidence);
          }
        }
      } else if (event.type === "subagent.completed" && event.status === "completed") {
        sawEventEvidence = true;
        for (const evidence of event.evidence) {
          recordCandidateVersion(latestByTarget, workspaceKey, evidence);
        }
      }
    }
    if (!sawEventEvidence) {
      for (const evidence of cp.aggregate.evidence || []) {
        recordCandidateVersion(latestByTarget, workspaceKey, evidence);
      }
    }
  }

  const limit = Math.max(1, input.maxFiles ?? DEFAULT_CARRYOVER_MAX_FILES);
  return [...latestByTarget.entries()]
    .slice(-limit)
    .map(([target, version]) => ({ target, version }));
}

export async function defaultReadWorkspaceFileVersion(
  target: string,
  workspaceKey: string,
): Promise<string | null> {
  try {
    const windowResult = await readFileWindow(target, workspaceKey, 1, 1, 1, 1);
    return canonicalCarryoverSha256Version(windowResult?.contentVersion);
  } catch {
    return null;
  }
}

type SessionSourceVersionProbe =
  | { readonly status: "present"; readonly version: string }
  | { readonly status: "missing" }
  | { readonly status: "unavailable" };

export async function probeWorkspaceFilePresence(
  target: string,
  workspace: string,
): Promise<"present" | "missing" | "unavailable"> {
  const version = await defaultReadWorkspaceFileVersion(target, workspace);
  if (version !== null) return "present";
  try {
    await getFileMetadata(target, workspace);
    return "present";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (
      detail.startsWith("FILE_METADATA_NOT_FOUND:") ||
      detail.includes("READ_TARGET_NOT_FOUND")
    ) {
      return "missing";
    }
    if (detail.startsWith("FILE_METADATA_UNAVAILABLE:")) {
      return "present";
    }
  }
  return "unavailable";
}

async function probeWorkspaceFileVersion(target: string, workspace: string): Promise<SessionSourceVersionProbe> {
  const version = await defaultReadWorkspaceFileVersion(target, workspace);
  if (version !== null) return { status: "present", version };
  try {
    await getFileMetadata(target, workspace);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.startsWith("FILE_METADATA_NOT_FOUND:")) return { status: "missing" };
  }
  return { status: "unavailable" };
}

type ReadSessionSourceVersion = (target: string, workspace: string) => Promise<SessionSourceVersionProbe | string | null>;

/** Verify each candidate on disk and admit unchanged files as versioned source
 * observations. Unchanged files satisfy execution-contract & delegation checks,
 * while parent direct line-edits still enforce live window coverage. */
export interface AdmitReverifiedSessionSourcesResult {
  readonly admittedCount: number;
  readonly skippedStaleCount: number;
  readonly missingCount: number;
  readonly changedCount: number;
  readonly unavailableCount: number;
  readonly optionalRuleAbsentCount: number;
}

const EMPTY_CARRYOVER_RESULT: AdmitReverifiedSessionSourcesResult = Object.freeze({
  admittedCount: 0, skippedStaleCount: 0, missingCount: 0, changedCount: 0,
  unavailableCount: 0, optionalRuleAbsentCount: 0,
});

export async function admitReverifiedSessionSources(input: {
  readonly candidates: readonly CarriedSessionSourceCandidate[];
  readonly workspaceKey: string;
  readonly readFileVersion?: ReadSessionSourceVersion;
  readonly recordObservation: (evidence: {
    readonly id: string;
    readonly kind: "source";
    readonly target: string;
    readonly version: string;
  }) => Promise<unknown>;
  readonly nextEvidenceId: () => string;
  readonly signal?: AbortSignal;
}): Promise<AdmitReverifiedSessionSourcesResult> {
  if (!input.workspaceKey || input.candidates.length === 0) return EMPTY_CARRYOVER_RESULT;
  const readVersion = input.readFileVersion || probeWorkspaceFileVersion;
  let admittedCount = 0;
  let missingCount = 0;
  let changedCount = 0;
  let unavailableCount = 0;
  let optionalRuleAbsentCount = 0;
  const verified = await Promise.all(
    input.candidates.map(async (candidate) => {
      if (input.signal?.aborted) return null;
      const result = await readVersion(candidate.target, input.workspaceKey).catch(() => null);
      const probe: SessionSourceVersionProbe = typeof result === "string"
        ? { status: "present", version: result }
        : result ?? { status: "unavailable" };
      return { candidate, probe };
    }),
  );
  input.signal?.throwIfAborted();
  for (const entry of verified) {
    if (!entry) continue;
    if (entry.probe.status === "missing") {
      if (isOptionalWorkspaceRulePath(entry.candidate.target)) {
        optionalRuleAbsentCount += 1;
      } else {
        missingCount += 1;
      }
      continue;
    }
    if (entry.probe.status === "unavailable") {
      unavailableCount += 1;
      continue;
    }
    if (entry.probe.version !== entry.candidate.version) {
      changedCount += 1;
      continue;
    }
    input.signal?.throwIfAborted();
    await input.recordObservation({
      id: input.nextEvidenceId(),
      kind: "source",
      target: entry.candidate.target,
      version: entry.candidate.version,
    });
    admittedCount += 1;
  }
  return {
    admittedCount,
    skippedStaleCount: missingCount + changedCount,
    missingCount,
    changedCount,
    unavailableCount,
    optionalRuleAbsentCount,
  };
}

export async function carryOverPriorSessionSources(input: {
  readonly state: any;
  readonly sessionKey: string;
  readonly workspaceKey: string;
  readonly turnId: string;
  readonly runId: string;
  readonly sourceTurnId?: string;
  readonly sessionEpoch?: string;
  readonly signal?: AbortSignal;
  readonly readFileVersion?: ReadSessionSourceVersion;
  readonly recordObservation: (evidence: {
    readonly id: string;
    readonly kind: "source";
    readonly target: string;
    readonly version: string;
  }) => Promise<unknown>;
  readonly nextEvidenceId: () => string;
  readonly logStoreEvent?: (event: string, data?: Record<string, unknown>) => void;
}): Promise<AdmitReverifiedSessionSourcesResult> {
  const candidates = collectPriorSessionVersionedSources({
    state: input.state,
    sessionKey: input.sessionKey,
    workspaceKey: input.workspaceKey,
    excludeTurnId: input.turnId,
    sourceTurnId: input.sourceTurnId,
    sessionEpoch: input.sessionEpoch,
    ...(input.sourceTurnId ? { maxFiles: 12 } : {}),
  });
  if (candidates.length === 0) return EMPTY_CARRYOVER_RESULT;
  const result = await admitReverifiedSessionSources({
    candidates,
    workspaceKey: input.workspaceKey,
    readFileVersion: input.readFileVersion,
    recordObservation: input.recordObservation,
    nextEvidenceId: input.nextEvidenceId,
    signal: input.signal,
  });
  input.logStoreEvent?.("runtime_v2_session_sources_carried_over", {
    turnId: input.turnId,
    runId: input.runId,
    candidateCount: candidates.length,
    ...result,
  });
  return result;
}

export async function admitExecuteSessionSourceCarryover(input: {
  readonly state: any;
  readonly sessionKey: string;
  readonly workspaceKey: string;
  readonly turnId: string;
  readonly runId: string;
  readonly sourceTurnId?: string;
  readonly sessionEpoch?: string;
  readonly capabilityRestrictions?: readonly string[];
  readonly approvalRequiredCapabilities?: readonly string[];
  readonly live: RuntimeV2LiveExecutionState;
  readonly signal?: AbortSignal;
  readonly recordObservation: (evidence: {
    readonly id: string;
    readonly kind: "source";
    readonly target: string;
    readonly version: string;
  }) => Promise<unknown>;
  readonly logStoreEvent?: (event: string, data?: Record<string, unknown>) => void;
}): Promise<AdmitReverifiedSessionSourcesResult> {
  if (
    !input.workspaceKey ||
    input.capabilityRestrictions?.includes("workspace_read") ||
    input.approvalRequiredCapabilities?.includes("workspace_read")
  ) {
    return EMPTY_CARRYOVER_RESULT;
  }
  return carryOverPriorSessionSources({
    state: input.state,
    sessionKey: input.sessionKey,
    workspaceKey: input.workspaceKey,
    turnId: input.turnId,
    runId: input.runId,
    sourceTurnId: input.sourceTurnId,
    sessionEpoch: input.sessionEpoch,
    signal: input.signal,
    recordObservation: input.recordObservation,
    nextEvidenceId: () => nextEvidenceId(input.live),
    logStoreEvent: input.logStoreEvent,
  });
}

export async function admitPlanSessionSourceCarryover(input: {
  readonly state: any;
  readonly run: RuntimeV2RunIdentity;
  readonly workspaceKey: string;
  readonly ledger: { readonly append: (event: any) => Promise<unknown> };
  readonly evidence: WorkPlanRuntimeEvidence[];
  readonly evidenceContents: Map<string, string>;
  readonly signal?: AbortSignal;
  readonly logStoreEvent?: (event: string, data?: Record<string, unknown>) => void;
}): Promise<{ readonly admittedCount: number; readonly skippedStaleCount: number }> {
  const nextPlanEvidenceId = (): string => {
    const maxIndex = input.evidence.reduce(
      (max, entry) => Math.max(max, /^E\d+$/.test(entry.id) ? Number(entry.id.slice(1)) : 0),
      0,
    );
    return `E${maxIndex + 1}`;
  };
  return carryOverPriorSessionSources({
    state: input.state,
    sessionKey: input.run.sessionKey,
    workspaceKey: input.workspaceKey,
    turnId: input.run.turnId,
    runId: input.run.runId,
    signal: input.signal,
    nextEvidenceId: nextPlanEvidenceId,
    recordObservation: async (evidence) => {
      const marker = `[carried-over] ${evidence.target} (${evidence.version}) verified unchanged on disk from earlier session turn.`;
      input.evidence.push({
        id: evidence.id,
        target: evidence.target,
        version: evidence.version,
        statement: `已跨轮复核 ${evidence.target} 的当前文件内容未变化。`,
      });
      input.evidenceContents.set(evidence.id, marker);
      await input.ledger.append({
        type: "observation.recorded",
        run: input.run,
        modelContent: marker,
        evidence,
      });
    },
    logStoreEvent: input.logStoreEvent,
  });
}
