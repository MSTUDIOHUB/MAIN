import type { AgentMessage } from "../../lib/agentMessages";
import { normalizeRuntimeV2FileIdentity } from "../../lib/runtime-v2/fileIdentity";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { minimumSourceWindowCover } from "./executionProviderSourceCover";
import {
  collectTranscriptToolGroups,
  transcriptSourceWindow,
  transcriptSourceWindows,
  verifiedTranscriptReplay,
  type RuntimeV2TranscriptToolGroup,
} from "./executionProviderSourceTranscript";
import type {
  RuntimeV2MaterializedSourceCoverage,
} from "./executionTypes";

// Diagnostic provenance only. Keep it out of the lease, transcript and checkpoint.
const fragmentWindows = new WeakSet<object>();
export function isRevalidatedSourceWindow(window: object) {
  return fragmentWindows.has(window);
}

/** Use the same event-ordered proof for prefix reuse and write coverage. */
export function isVerifiedMaterializedReplayWindow(
  group: RuntimeV2TranscriptToolGroup,
  call: RuntimeV2TranscriptToolGroup["calls"][number],
  effects: RuntimeV2ProviderEffectFacts | undefined,
  workspace?: string,
): boolean {
  return !!effects?.verifiedSourceReplays?.has(call.id) &&
    transcriptSourceWindow(group, call, effects, workspace)?.replayed === true;
}

/** Incomplete character pages are visible observations only. Do not add
 * them to the editable line ranges, even when the entire page survived. */
export function visibleRuntimeV2CharacterReplays(
  messages: readonly AgentMessage[], effects?: RuntimeV2ProviderEffectFacts,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!effects?.verifiedSourceReplays?.size) return ids;
  for (const group of collectTranscriptToolGroups(messages)) {
    for (const call of group.calls) {
      if (verifiedTranscriptReplay(group, call, effects)?.characterPage) ids.add(call.id);
    }
  }
  return ids;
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
  const visible = groups.flatMap(group => group.calls.flatMap(call =>
    transcriptSourceWindows(group, call, effects, workspace)
      .filter(source => !source.replayed || effects?.verifiedSourceReplays?.has(call.id))));
  const projectedSources = minimumSourceWindowCover(visible);
  // Local fragments support exact edits. Retain the existing stronger
  // requirement for a whole-file overwrite, deletion, or move.
  const partialTargets = new Set(visible.filter(source => source.revalidated)
    .map(source => normalizeRuntimeV2FileIdentity(source.path, workspace)));
  for (const source of projectedSources) {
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
    const window = {
      startLine: source.startLine,
      endLine: source.endLine,
      content: source.content,
    };
    if (source.revalidated) fragmentWindows.add(window);
    coverage.windows.push(window);
    byTarget.set(target, coverage);
  }
  return [...byTarget.entries()].map(([target, coverage]) => ({
    target,
    version: coverage.version,
    totalLines: coverage.totalLines,
    windows: coverage.windows,
    complete: completeSourceCoverage(
      coverage.totalLines,
      partialTargets.has(target)
        ? visible.filter(source => !source.revalidated && source.version === coverage.version &&
          normalizeRuntimeV2FileIdentity(source.path, workspace) === target)
        : coverage.windows,
    ),
  }));
}
