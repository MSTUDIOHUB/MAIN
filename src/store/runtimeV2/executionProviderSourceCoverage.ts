import type { AgentMessage } from "../../lib/agentMessages";
import { extractExactReadFileWindow } from "../../lib/readFileWindow";
import {
  normalizeRuntimeV2FileIdentity,
  sameRuntimeV2File,
} from "../../lib/runtime-v2/fileIdentity";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { minimumSourceWindowCover } from "./executionProviderSourceCover";
import {
  collectTranscriptToolGroups,
  sourceTargetsOverlap,
  transcriptSourceWindow,
  type RuntimeV2TranscriptToolGroup,
} from "./executionProviderSourceTranscript";
import type {
  RuntimeV2MaterializedSourceCoverage,
} from "./executionTypes";

function sourceFactsMatchTarget(
  factTarget: string,
  windowPath: string,
  workspace?: string,
): boolean {
  return workspace
    ? sameRuntimeV2File(factTarget, windowPath, workspace)
    : sourceTargetsOverlap(factTarget, windowPath);
}

/**
 * Verify that a replayed `read_file` tool message carries a complete,
 * exact `READ_FILE_RESULT` envelope whose canonical target and version match
 * an unchanged, non-invalidated entry in `effects.sourceReadVersionsByToolCallId`.
 * Keeps `receiptOrigin: "replayed"` and `evidence: []` untouched in the ledger.
 */
export function isVerifiedMaterializedReplayWindow(
  group: RuntimeV2TranscriptToolGroup,
  call: RuntimeV2TranscriptToolGroup["calls"][number],
  effects: RuntimeV2ProviderEffectFacts | undefined,
  workspace?: string,
): boolean {
  if (!effects || call.function.name !== "read_file") return false;
  if (effects.invalidatedSourceReadToolCallIds?.has(call.id)) return false;
  const result = group.resultsByCallId.get(call.id);
  if (!result || typeof result.content !== "string") return false;
  const exact = extractExactReadFileWindow(result.content);
  if (!exact) return false;
  const version = String(exact.metadata.contentVersion || "").trim();
  const rawPath = String(exact.metadata.path || "").trim();
  if (!version || !rawPath) return false;
  if (exact.metadata.returnedChars < 0 || Array.from(exact.content).length !== exact.metadata.returnedChars) {
    return false;
  }
  const normalizedTarget = workspace
    ? normalizeRuntimeV2FileIdentity(rawPath, workspace)
    : rawPath;
  if (!normalizedTarget) return false;
  if (isAbsoluteWorkspacePath(normalizedTarget) && !/^sha256-[a-f0-9]{64}$/.test(version)) {
    return false;
  }
  const ownFact = effects.sourceReadVersionsByToolCallId.get(call.id);
  if (ownFact) {
    return (!ownFact.laterWriteVersion || ownFact.laterWriteVersion === ownFact.version) &&
      ownFact.version === version &&
      sourceFactsMatchTarget(ownFact.target, rawPath, workspace);
  }
  for (const [factCallId, fact] of effects.sourceReadVersionsByToolCallId) {
    if (effects.invalidatedSourceReadToolCallIds?.has(factCallId)) continue;
    if (fact.laterWriteVersion && fact.laterWriteVersion !== fact.version) continue;
    if (fact.version !== version) continue;
    if (sourceFactsMatchTarget(fact.target, rawPath, workspace)) return true;
  }
  return false;
}

function completeSourceCoverage(
  totalLines: number,
  windows: readonly {
    readonly startLine: number;
    readonly endLine: number;
  }[],
): boolean {
  if (totalLines === 0) {
    return windows.some((window) =>
      window.startLine === 0 && window.endLine === 0
    );
  }
  const ordered = [...windows]
    .filter((window) =>
      window.startLine > 0 && window.endLine >= window.startLine
    )
    .sort((left, right) =>
      left.startLine - right.startLine || left.endLine - right.endLine
    );
  let coveredThrough = 0;
  for (const window of ordered) {
    if (window.startLine > coveredThrough + 1) return false;
    coveredThrough = Math.max(coveredThrough, window.endLine);
    if (coveredThrough >= totalLines) return true;
  }
  return false;
}

/**
 * Derive write authority from the exact standard source pairs that survived
 * the final outbound request projection. Metadata-only digests and compacted
 * excerpts are deliberately ignored.
 */
export function materializedRuntimeV2SourceCoverage(
  messages: readonly AgentMessage[],
  workspace: string,
  effects?: RuntimeV2ProviderEffectFacts,
): RuntimeV2MaterializedSourceCoverage[] {
  const byTarget = new Map<string, {
    version: string;
    totalLines: number;
    windows: Array<{
      startLine: number;
      endLine: number;
      content: string;
    }>;
  }>();
  const ambiguousTargets = new Set<string>();
  const groups = collectTranscriptToolGroups(messages);
  // The full ledger determines freshness. Only the projected messages can
  // prove which exact bytes are visible in this request.
  const projectedSources = minimumSourceWindowCover(
    groups.flatMap((group) =>
      group.calls.flatMap((call) => {
        const source = transcriptSourceWindow(group, call, effects, workspace);
        return source ? [source] : [];
      })
    ),
  );
  for (const source of projectedSources) {
    // Replay receipts never create write/mutation authority directly;
    // `isVerifiedMaterializedReplayWindow` is used solely by sticky KV prefix
    // retention to recognize complete version-verified replay envelopes in tail.
    if (effects && (source.replayed || !effects.sourceReadVersionsByToolCallId.has(source.callId))) continue;
    const target = normalizeRuntimeV2FileIdentity(source.path, workspace);
    const version = source.version;
    if (!target || !version) continue;
    if (isAbsoluteWorkspacePath(target) && (!effects || !/^sha256-[a-f0-9]{64}$/.test(version))) continue;
    const existing = byTarget.get(target);
    if (existing && existing.version !== version) {
      byTarget.delete(target);
      ambiguousTargets.add(target);
      continue;
    }
    if (ambiguousTargets.has(target)) continue;
    const coverage = existing || {
      version,
      totalLines: source.totalLines,
      windows: [],
    };
    if (coverage.totalLines !== source.totalLines) {
      byTarget.delete(target);
      ambiguousTargets.add(target);
      continue;
    }
    coverage.windows.push({
      startLine: source.startLine,
      endLine: source.endLine,
      content: source.content,
    });
    byTarget.set(target, coverage);
  }
  return [...byTarget.entries()].map(([target, coverage]) => ({
    target,
    version: coverage.version,
    totalLines: coverage.totalLines,
    windows: coverage.windows,
    complete: completeSourceCoverage(
      coverage.totalLines,
      coverage.windows,
    ),
  }));
}
