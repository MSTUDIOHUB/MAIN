import { sha256Hex } from "../../lib/sha256";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import { parseApplyPatch } from "../../lib/applyPatchTool";
import { exactSourceLineRecords } from "../../lib/readFileWindow";
import {
  isWorkspaceMutationToolName,
  resolveWorkspaceMutationCreationTargets,
  resolveWorkspaceMutationRequests,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { runtimeV2FullAccess } from "./executionFullAccess";
import type { TurnAggregateV1 } from "../../lib/runtime-v2";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { approvedCrossFileUnityCorrectionVersion, requiresApprovedPlanRepairLease } from "./executionPlanAuthorization";
import type {
  RuntimeV2ExecutionPortsInput,
  RuntimeV2MaterializedSourceCoverage,
} from "./executionTypes";

export interface RuntimeV2MutationLease {
  readonly target: string;
  readonly authority: "materialized_provider_source";
  readonly evidenceId: string;
  readonly version: string;
  readonly complete: boolean;
  readonly windows: readonly {
    readonly startLine: number;
    readonly endLine: number;
    readonly content: string;
  }[];
}

export function approvedPlanMutationPostImages(
  aggregate: TurnAggregateV1, toolName: string, args: Record<string, unknown>, target: string,
  writeFileTarget?: WorkspaceWriteFileTargetFact,
): ReadonlyMap<string, string> | null {
  if (!isWorkspaceMutationToolName(toolName)) return null;
  const requests = writeFileTarget
    ? [{ target: writeFileTarget.path, operation: writeFileTarget.exists ? "modify" : "create" }]
    : resolveWorkspaceMutationRequests(toolName, args, target);
  const postImages = new Map(requests.flatMap(request => {
    const version = request.operation === "modify" && approvedCrossFileUnityCorrectionVersion(aggregate, request.target);
    const path = normalizeRuntimeV2FileIdentity(request.target, aggregate.turn.workspaceKey);
    return version && path ? [[path, version] as const] : [];
  }));
  return (toolName === "apply_patch" && requests.length > 1) || postImages.size > 0 ||
    requiresApprovedPlanRepairLease(aggregate, toolName, args, target) ? postImages : null;
}

export interface RuntimeV2MutationRecoveryExcerpt {
  readonly target: string;
  readonly version: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly diffHints?: readonly string[];
  /** Exact current-source bytes only. Provider-authored replacement content
   * is deliberately never copied into this recovery receipt. */
  readonly content: string;
}

/**
 * A mutation lease belongs to the exact provider response that proposed the
 * mutation. Historical model context, acceptance digests, and source that was
 * removed by final token bounding cannot manufacture write authority.
 */
export function runtimeV2MutationLeases(
  input: RuntimeV2ExecutionPortsInput,
  toolCallId: string,
): RuntimeV2MutationLease[] {
  const coverage =
    input.live.mutationSourceCoverageByToolCallId.get(toolCallId) || [];
  const eligible = coverage.filter(source => !isAbsoluteWorkspacePath(source.target) || runtimeV2FullAccess(input));
  return eligible.map((source) => ({
    target: source.target,
    authority: "materialized_provider_source" as const,
    evidenceId:
      `provider-request-source:${toolCallId}:${source.target}:${source.version}`,
    version: source.version,
    complete: source.complete,
    windows: source.windows,
  }));
}

export function runtimeV2MutationLease(
  input: RuntimeV2ExecutionPortsInput,
  toolCallId: string,
): RuntimeV2MutationLease | null {
  const leases = runtimeV2MutationLeases(input, toolCallId);
  return leases[leases.length - 1] || null;
}

/** Attribute a structurally invalid editor call to its active lease only for
 * recovery bookkeeping. The original empty/malformed arguments still reach
 * authorization unchanged and therefore cannot acquire write authority. */
export function runtimeV2MutationFailureContextTarget(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly requestedTarget: string;
}): string {
  if (input.requestedTarget) return input.requestedTarget;
  if (!isWorkspaceMutationToolName(input.toolName)) return "";
  return runtimeV2MutationLease(input.ports, input.toolCallId)?.target || "";
}

function joinedVisibleSourceWindows(
  lease: RuntimeV2MutationLease,
): Array<{
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}> {
  const ordered = [...lease.windows].sort((left, right) =>
    left.startLine - right.startLine || left.endLine - right.endLine
  );
  const groups: Array<{
    startLine: number;
    endLine: number;
    content: string;
  }> = [];
  for (const window of ordered) {
    const previous = groups[groups.length - 1];
    // A fresh postimage can overlap a surviving read. Join only when the
    // common lines are byte-identical, including their line endings.
    if (previous && window.startLine <= previous.endLine && window.endLine > previous.endLine) {
      const left = exactSourceLineRecords(previous.content);
      const right = exactSourceLineRecords(window.content);
      const overlap = previous.endLine - window.startLine + 1;
      if (left.length === previous.endLine - previous.startLine + 1 &&
          right.length === window.endLine - window.startLine + 1 &&
          left.slice(-overlap).join("") === right.slice(0, overlap).join("")) {
        previous.content += right.slice(overlap).join("");
        previous.endLine = window.endLine;
        continue;
      }
    }
    if (previous && window.startLine === previous.endLine + 1) {
      previous.content += `${
        /[\r\n]$/.test(previous.content) ? "" : "\n"
      }${window.content}`;
      previous.endLine = window.endLine;
    } else {
      groups.push({
        startLine: window.startLine,
        endLine: window.endLine,
        content: window.content,
      });
    }
  }
  return groups;
}

function visibleSourceContains(
  lease: RuntimeV2MutationLease,
  value: string,
  patch = false,
): boolean {
  if (!value) return false;
  const alternatives = patch && value.endsWith("\n")
    ? [value, value.slice(0, -1)]
    : [value];
  return joinedVisibleSourceWindows(lease).some((source) =>
    alternatives.some((candidate) =>
      !!candidate && source.content.includes(candidate)
    )
  );
}

/** A partial lease cannot choose between identical occurrences. Check the
 * actual matched bytes against both the version-checked preimage and the
 * staged document, where a previous hunk may have introduced a duplicate. */
export function acceptsRuntimeV2PatchMatch(
  lease: RuntimeV2MutationLease, original: string | undefined, staged: string, text: string,
): boolean {
  if (lease.complete) return true;
  const unique = (source: string) => {
    const at = source.indexOf(text);
    return at >= 0 && source.indexOf(text, at + 1) < 0;
  };
  return original !== undefined && visibleSourceContains(lease, text) &&
    unique(original) && (original === staged || unique(staged));
}

function matchingTextAt(
  source: string,
  searchText: string,
  sourceStart: number,
  searchStart = 0,
): number {
  const available = Math.min(
    searchText.length - searchStart,
    source.length - sourceStart,
  );
  let matched = 0;
  while (
    matched < available &&
    source.charCodeAt(sourceStart + matched) ===
      searchText.charCodeAt(searchStart + matched)
  ) {
    matched += 1;
  }
  return matched;
}

function bestSearchPrefixAlignment(
  source: string,
  searchText: string,
): {
  readonly sourceStart: number;
  readonly matched: number;
  readonly focusIndex: number;
} | null {
  if (!source || !searchText) return null;
  const seedLengths = [128, 64, 32, 16, 8]
    .map((length) => Math.min(length, searchText.length))
    .filter((length, index, lengths) =>
      length > 0 && lengths.indexOf(length) === index
    );
  let best: {
    sourceStart: number;
    matched: number;
    focusIndex: number;
  } | null = null;
  for (const seedLength of seedLengths) {
    const seed = searchText.slice(0, seedLength);
    let fromIndex = 0;
    let occurrenceCount = 0;
    while (fromIndex <= source.length && occurrenceCount < 64) {
      const sourceStart = source.indexOf(seed, fromIndex);
      if (sourceStart < 0) break;
      occurrenceCount += 1;
      const matched = matchingTextAt(
        source,
        searchText,
        sourceStart,
      );
      if (!best || matched > best.matched) {
        best = {
          sourceStart,
          matched,
          focusIndex: sourceStart + matched,
        };
      }
      fromIndex = sourceStart + Math.max(1, seed.length);
    }
    if (best?.matched === searchText.length) return best;
  }

  // A reconstructed prefix can align with the wrong copy of a duplicated
  // declaration. Probe exact later lines as resynchronization anchors and
  // score the entire continuous suffix from each anchor, rather than choosing
  // the first or longest single line. This keeps mutation matching exact but
  // centers recovery on the real discontinuity (for example a damaged token
  // followed by several verbatim current-source lines).
  let searchOffset = 0;
  let alignmentCandidates = 0;
  for (const line of searchText.split("\n")) {
    if (line.trim().length >= 8) {
      let fromIndex = 0;
      while (fromIndex <= source.length && alignmentCandidates < 512) {
        const occurrence = source.indexOf(line, fromIndex);
        if (occurrence < 0) break;
        alignmentCandidates += 1;
        const matched = matchingTextAt(
          source,
          searchText,
          occurrence,
          searchOffset,
        );
        if (!best || matched > best.matched) {
          best = {
            sourceStart: Math.max(0, occurrence - searchOffset),
            matched,
            // For a later resynchronization anchor, show where the exact
            // provider text rejoins current source. For a true prefix match,
            // show the first mismatching byte instead.
            focusIndex: searchOffset > 0
              ? occurrence
              : occurrence + matched,
          };
        }
        fromIndex = occurrence + Math.max(1, line.length);
      }
    }
    searchOffset += line.length + 1;
  }
  return best;
}

function describeLeadingWhitespace(indent: string): string {
  if (!indent) return "0 spaces";
  const spaces = (indent.match(/ /g) || []).length;
  const tabs = (indent.match(/\t/g) || []).length;
  if (tabs > 0 && spaces === 0) return `${tabs} tab${tabs === 1 ? "" : "s"}`;
  if (spaces > 0 && tabs === 0) return `${spaces} space${spaces === 1 ? "" : "s"}`;
  return `${spaces} spaces + ${tabs} tabs`;
}

function findTrimmedLineAlignment(
  source: string,
  searchText: string,
): {
  readonly startLineOffset: number;
  readonly endLineOffset: number;
  readonly focusLineOffset: number;
  readonly score: number;
} | null {
  const sourceLines = source.split("\n");
  const searchLines = searchText.split("\n");
  const firstNonEmptyIdx = searchLines.findIndex((line) => line.trim().length >= 4);
  if (firstNonEmptyIdx < 0) return null;
  const anchorTrimmed = searchLines[firstNonEmptyIdx]!.trim();
  let best: {
    startLineOffset: number;
    endLineOffset: number;
    focusLineOffset: number;
    score: number;
  } | null = null;
  for (let i = 0; i < sourceLines.length; i += 1) {
    if (sourceLines[i]!.trim() !== anchorTrimmed) continue;
    const blockStart = Math.max(0, i - firstNonEmptyIdx);
    let score = 0;
    let firstDiffLine = i;
    let sawDiff = false;
    let sIdx = blockStart;
    for (let k = 0; k < searchLines.length && sIdx < sourceLines.length; k += 1) {
      const sTrim = searchLines[k]!.trim();
      if (sourceLines[sIdx]!.trim() === sTrim) {
        score += sTrim.length > 0 ? 2 : 1;
        if (sourceLines[sIdx] !== searchLines[k] && !sawDiff) {
          firstDiffLine = sIdx;
          sawDiff = true;
        }
        sIdx += 1;
      } else if (sourceLines[sIdx]!.trim() === "" && sTrim !== "" && sIdx + 1 < sourceLines.length && sourceLines[sIdx + 1]!.trim() === sTrim) {
        if (!sawDiff) {
          firstDiffLine = sIdx;
          sawDiff = true;
        }
        sIdx += 2;
        score += 1;
      } else {
        if (!sawDiff) {
          firstDiffLine = sIdx;
          sawDiff = true;
        }
        sIdx += 1;
      }
    }
    const blockEnd = Math.min(sourceLines.length - 1, Math.max(i, sIdx - 1));
    if (!best || score > best.score) {
      best = {
        startLineOffset: blockStart,
        endLineOffset: blockEnd,
        focusLineOffset: firstDiffLine,
        score,
      };
    }
  }
  return best && best.score >= 2 ? best : null;
}

/** Explain differences only against bytes already visible to this decision.
 * Never repair a proposed match, or reflect the replacement in the receipt. */
function sourceDifferenceHints(
  searchText: string, replacement: string | undefined, content: string, firstLine: number,
): string[] {
  const hints: string[] = [];
  const proposed = searchText.split("\n");
  const current = content.split("\n");
  const locations = new Map<string, number>();
  for (const [index, line] of current.entries()) {
    const key = line.trim();
    // A repeated brace or declaration cannot identify the right indentation.
    if (key) locations.set(key, locations.has(key) ? -1 : index);
  }
  for (const [index, line] of proposed.entries()) {
    const column = line.indexOf("\uFFFD");
    if (column < 0 || locations.has(line.trim())) continue;
    const actual = locations.get(line.replace(/\uFFFD/g, "").trim());
    if (actual === undefined || actual < 0) continue;
    hints.push(`The proposed match has an extra U+FFFD at line ${index + 1}, column ${Array.from(line.slice(0, column)).length + 1}. Current source line ${firstLine + actual} has no such character. Leave unchanged lines out of the edit.`);
    break;
  }
  if (replacement !== undefined && proposed.length > 4) {
    const kept = new Set(replacement.split("\n"));
    for (const line of proposed) {
      if (line.length > 180 || line.trim().length < 8 || /^\s*(?:\/\/|\/\*|\*|#|<!--)/.test(line) || kept.has(line)) continue;
      const at = locations.get(line.trim());
      if (at === undefined || at < 0 || line !== current[at] || content.indexOf(line) !== content.lastIndexOf(line)) continue;
      hints.push(`For a focused change at source line ${firstLine + at}, an exact search_text candidate is ${JSON.stringify(current[at])}. Limit replace_text to that selection. Verify uniqueness in the file.`);
      break;
    }
  }
  for (const line of proposed) {
    const at = locations.get(line.trim());
    if (at === undefined || at < 0) continue;
    const source = current[at]!;
    const intended = line.match(/^[ \t]*/)![0];
    const actual = source.match(/^[ \t]*/)![0];
    if (intended !== actual) {
      hints.push(`Indentation difference at source line ${firstLine + at}: the proposed match uses ${describeLeadingWhitespace(intended)}, current file uses ${describeLeadingWhitespace(actual)}.`);
      break;
    }
  }
  // Compare the aligned body only. Context lines surrounding the excerpt
  // and a final newline are not missing blank lines in a partial search.
  const body = proposed.filter(line => line.trim());
  const start = locations.get(body[0]?.trim() || "");
  if (start !== undefined && start >= 0 && body.length >= 2) {
    const blanks: number[] = [];
    let cursor = start;
    for (const line of body) {
      while (cursor < current.length && !current[cursor]!.trim()) blanks.push(firstLine + cursor++);
      if (current[cursor++]?.trim() !== line.trim()) return hints;
    }
    const count = searchText.trim().split("\n").filter(line => !line.trim()).length;
    if (count !== blanks.length) {
      hints.push(`Blank-line difference: the proposed match has ${count} internal blank line(s), while the current file block has ${blanks.length}${blanks.length ? " (lines " + blanks.slice(0, 4).join(", ") + ")" : ""}.`);
    }
  }
  return hints;
}

function buildMismatchRecoveryExcerpt(
  lease: RuntimeV2MutationLease,
  searchText: string,
  replacement?: string,
): RuntimeV2MutationRecoveryExcerpt | null {
  let best: {
    readonly source: ReturnType<typeof joinedVisibleSourceWindows>[number];
    readonly startOffset: number;
    readonly endOffset: number;
    readonly centerLineOffset: number;
    readonly score: number;
  } | null = null;
  for (const source of joinedVisibleSourceWindows(lease)) {
    const trimmedMatch = findTrimmedLineAlignment(source.content, searchText);
    const alignment = bestSearchPrefixAlignment(
      source.content,
      searchText,
    );
    const lines = source.content.split("\n");
    if (trimmedMatch && (!alignment || alignment.matched < Math.min(searchText.length, 48))) {
      const startOffset = Math.max(0, trimmedMatch.startLineOffset - 2);
      const endOffset = Math.min(lines.length - 1, trimmedMatch.endLineOffset + 2);
      const candidate = {
        source,
        startOffset,
        endOffset,
        centerLineOffset: trimmedMatch.focusLineOffset,
        score: trimmedMatch.score * 100,
      };
      if (!best || candidate.score > best.score) best = candidate;
    } else if (alignment) {
      const mismatchIndex = Math.min(source.content.length, alignment.focusIndex);
      const centerLineOffset = source.content.slice(0, mismatchIndex).split("\n").length - 1;
      const startLineOffset = Math.max(0, source.content.slice(0, alignment.sourceStart).split("\n").length - 1);
      const searchLineSpan = Math.max(1, searchText.split("\n").length);
      const startOffset = Math.max(0, Math.min(startLineOffset, centerLineOffset) - 3);
      const endOffset = Math.min(lines.length - 1, Math.max(centerLineOffset + 6, startLineOffset + searchLineSpan + 2));
      const candidate = {
        source,
        startOffset,
        endOffset,
        centerLineOffset,
        score: alignment.matched,
      };
      if (!best || candidate.score > best.score) best = candidate;
    }
  }
  if (!best) return null;

  const sourceLines = best.source.content.split("\n");
  let startOffset = best.startOffset;
  let endOffset = best.endOffset;
  let content = sourceLines.slice(startOffset, endOffset + 1).join("\n");
  while (
    content.length > 6_000 &&
    (startOffset < best.centerLineOffset || endOffset > best.centerLineOffset)
  ) {
    if (
      best.centerLineOffset - startOffset >=
      endOffset - best.centerLineOffset
    ) {
      startOffset += 1;
    } else {
      endOffset -= 1;
    }
    content = sourceLines.slice(startOffset, endOffset + 1).join("\n");
  }
  if (!content) return null;
  const diffHints = sourceDifferenceHints(searchText, replacement, content.slice(0, 6_000), best.source.startLine + startOffset);
  return {
    target: lease.target,
    version: lease.version,
    startLine: best.source.startLine + startOffset,
    endLine: best.source.startLine + endOffset,
    ...(diffHints.length > 0 ? { diffHints } : {}),
    content: content.slice(0, 6_000),
  };
}

function matchMutationSource(
  toolName: string,
  args: Record<string, unknown>,
  target: string,
  lease: RuntimeV2MutationLease,
  workspace: string,
): boolean | { unmatched: string } {
  if (toolName === "replace_in_file") {
    // The mutation preflight and executor both require search_text to be
    // unique in the complete current file. The lease therefore needs to prove
    // only that the exact proposed block was visible to the model; it does not
    // force an unrelated prefix read for a focused large-file correction.
    const searchText = String(
      args.search_text ?? args.old_text ?? "",
    );
    if (!searchText) return false;
    return visibleSourceContains(lease, searchText) || { unmatched: searchText };
  }
  if (toolName === "apply_patch") {
    const parsed = parseApplyPatch(String(args.patch || ""));
    if (!parsed.ok) return false;
    const operations = parsed.operations.filter((operation) =>
      sameRuntimeV2File(operation.path, target, workspace)
    );
    if (operations.length === 0) return false;
    for (const operation of operations) {
      // Moving a file removes the original even when no hunk changes its bytes.
      if ((operation.kind === "delete" || operation.newPath) && !lease.complete) return false;
      if (operation.kind !== "update") continue;
      const missing = operation.hunks.find(hunk => !visibleSourceContains(lease, hunk.oldText, true));
      if (missing) return lease.complete && missing.oldText ? { unmatched: missing.oldText } : false;
    }
    return true;
  }
  return lease.complete;
}

/**
 * Decide whether the exact source that survived the latest provider request
 * covers the current-source side of a previously rejected mutation. A same-
 * file prefix is not enough for a focused patch elsewhere in a large file.
 * This helper never publishes the rejected patch; it only keeps the
 * target-locked read window open until the required old block is genuinely
 * visible.
 */
export function runtimeV2MaterializedSourceCoversMutation(input: {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly target?: string;
  readonly sourceCoverage: readonly RuntimeV2MaterializedSourceCoverage[];
  readonly workspace?: string;
}): boolean {
  const workspace = String(input.workspace || "");
  const args = input.args as Record<string, unknown>;
  const requestedTargets = resolveWorkspaceMutationTargets(
    input.toolName,
    args,
    String(input.target || ""),
  );
  if (requestedTargets.length === 0) return false;

  const additions = input.toolName === "apply_patch" ? resolveWorkspaceMutationCreationTargets(input.toolName, args) : [];
  return requestedTargets.every((path) => {
    const target = normalizeRuntimeV2FileIdentity(path, workspace);
    if (!target) return false;
    if (additions.some(addition => sameRuntimeV2File(addition, target, workspace))) return true;
    const coverage = input.sourceCoverage.find((candidate) =>
      sameRuntimeV2File(candidate.target, target, workspace)
    );
    if (!coverage) return false;
    const lease: RuntimeV2MutationLease = {
      target,
      authority: "materialized_provider_source",
      evidenceId: `provider-request-source:corrective:${target}:${coverage.version}`,
      version: coverage.version,
      complete: coverage.complete,
      windows: coverage.windows,
    };
    return matchMutationSource(input.toolName, args, target, lease, workspace) === true;
  });
}

export function validateRuntimeV2MutationLease(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
  readonly requireApprovedPlanSource?: boolean;
  readonly approvedPostImages?: ReadonlyMap<string, string>;
}): {
  readonly allowed: boolean;
  readonly lease: RuntimeV2MutationLease | null;
  readonly leases: readonly RuntimeV2MutationLease[];
  readonly unexpectedTargets: readonly string[];
  readonly recoveryExcerpt: RuntimeV2MutationRecoveryExcerpt | null;
  readonly reasonCode:
    | "mutation_source_lease_missing"
    | "mutation_source_text_mismatch"
    | "mutation_target_lease_mismatch";
} | null {
  const leases = runtimeV2MutationLeases(
    input.ports,
    input.toolCallId,
  );
  const aggregate = aggregateForCurrentTurn(input.ports);
  if (aggregate?.strategy === "plan" && !input.writeFileTarget && !input.requireApprovedPlanSource) return null;
  const workspace = input.ports.context.runWorkspace || "";
  const requestedTargets = resolveWorkspaceMutationTargets(
    input.toolName,
    input.args,
    input.target,
  ).map(target => normalizeRuntimeV2FileIdentity(target, workspace) ?? target);
  const creationTargets = new Set(
    (input.writeFileTarget?.exists ? [] : resolveWorkspaceMutationCreationTargets(
      input.toolName,
      input.args,
      input.target,
    )).map((target) =>
      normalizeRuntimeV2FileIdentity(target, workspace)
    ),
  );
  const leasesByTarget = new Map(
    leases.map((lease) => [lease.target, lease]),
  );
  const hasMatchingApprovedVersion = (target: string) => {
    const version = input.approvedPostImages?.get(target);
    return !version || leasesByTarget.get(target)?.version === version;
  };
  const requiresLeasedRecoveryMutation =
    input.ports.live.latestProviderActionWindow !== null;
  const mismatches: { lease: RuntimeV2MutationLease; unmatched: string }[] = [];
  const unexpectedTargets = requestedTargets.filter(
    (target) => {
      if (!hasMatchingApprovedVersion(target)) return true;
      // Preflight checks absence and the executor creates exclusively. A
      // visible read can neither prove absence nor turn creation into overwrite.
      if (creationTargets.has(target) && !requiresLeasedRecoveryMutation) return false;
      const lease = leasesByTarget.get(target);
      if (input.writeFileTarget?.exists && lease?.version !== `sha256-${sha256Hex(input.writeFileTarget.content)}`) return true;
      if (!lease) return true;
      const match = matchMutationSource(input.toolName, input.args, target, lease, workspace);
      if (typeof match === "object") mismatches.push({ lease, ...match });
      return match !== true;
    },
  );
  if (
    leases.length === 0 &&
    unexpectedTargets.length > 0 &&
    !aggregate && !input.writeFileTarget
  ) {
    return null;
  }
  // Only replay visible source when every failed target is an exact-text
  // mismatch. Missing coverage and expired versions require a current read.
  const mismatch = mismatches.length === unexpectedTargets.length ? mismatches[0] : undefined;
  return {
    lease: requestedTargets
      .map((target) => leasesByTarget.get(target))
      .find(Boolean) || leases[leases.length - 1] || null,
    leases,
    unexpectedTargets,
    recoveryExcerpt: mismatch ? buildMismatchRecoveryExcerpt(mismatch.lease, mismatch.unmatched,
      input.toolName === "replace_in_file" && typeof input.args.replace_text === "string"
        ? input.args.replace_text : undefined) : null,
    allowed: requestedTargets.length > 0 &&
      unexpectedTargets.length === 0,
    reasonCode: leases.length === 0
      ? "mutation_source_lease_missing"
      : mismatch
        ? "mutation_source_text_mismatch"
        : "mutation_target_lease_mismatch",
  };
}
