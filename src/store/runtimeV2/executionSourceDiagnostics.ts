import { parseApplyPatch } from "../../lib/applyPatchTool";
import { exactSourceLineRecords, extractExactReadFileWindow } from "../../lib/readFileWindow";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { resolveWorkspaceMutationTargets } from "../../lib/workspaceMutationTools";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { deriveRuntimeV2ProviderEffectFacts, type RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { isRevalidatedSourceWindow } from "./executionProviderSourceCoverage";
import type { RuntimeV2ExecutionPortsInput, RuntimeV2MaterializedSourceCoverage as Coverage,
  RuntimeV2MaterializedSourceWindow as Window } from "./executionTypes";
import type { RuntimeV2Command } from "../../lib/runtime-v2";

type Range = Pick<Window, "startLine" | "endLine">;

function union(windows: readonly Range[]) {
  const result: Array<{ startLine: number; endLine: number }> = [];
  for (const { startLine, endLine } of [...windows].sort((a, b) => a.startLine - b.startLine)) {
    const last = result[result.length - 1];
    if (last && startLine <= last.endLine + 1) last.endLine = Math.max(last.endLine, endLine);
    else result.push({ startLine, endLine });
  }
  return result;
}

function subtract(from: readonly Range[], covered: readonly Range[]) {
  const keep = union(covered);
  const missing: Range[] = [];
  let i = 0;
  for (const { startLine, endLine } of union(from)) {
    let next = startLine;
    while (i < keep.length && keep[i].startLine <= endLine) {
      if (keep[i].startLine > next) missing.push({ startLine: next, endLine: keep[i].startLine - 1 });
      next = Math.max(next, keep[i].endLine + 1);
      if (next > endLine) break;
      i++;
    }
    if (next <= endLine) missing.push({ startLine: next, endLine });
  }
  return missing;
}

function ranges(windows: readonly Range[]) {
  const items = union(windows);
  return items.slice(0, 8).map(w => w.startLine + "-" + w.endLine).join(",") + (items.length > 8 ? ",…" : "");
}

/** Compare the canonical input and bounded projection, never the cumulative evidence count. */
export function sourceProjectionDiagnostic(initial: readonly Coverage[], visible: readonly Coverage[]) {
  if (!initial.length && !visible.length) return {};
  const files = new Map(visible.map(item => [item.target, item]));
  let omittedLines = 0;
  for (const source of initial) {
    const final = files.get(source.target);
    for (const range of subtract(source.windows, final?.version === source.version ? final.windows : [])) {
      if (range.startLine > 0) omittedLines += range.endLine - range.startLine + 1;
    }
  }
  const windows = visible.flatMap(item => item.windows);
  const reused = windows.filter(isRevalidatedSourceWindow).length;
  return { editable: { files: visible.length, windows: windows.length,
    ...(omittedLines && { omittedLines }), ...(reused && { revalidatedWindows: reused }) } };
}

function locate(block: string, windows: readonly Window[]) {
  const text = block.replace(/\n$/, "");
  if (!text) return;
  const matches = new Set<number>();
  for (const w of windows) {
    const at = w.content.indexOf(text);
    if (at < 0) continue;
    if (w.content.indexOf(text, at + 1) >= 0) return;
    matches.add(w.startLine + w.content.slice(0, at).split(/\r\n|\r|\n/).length - 1);
  }
  if (matches.size !== 1) return;
  const [startLine] = matches;
  return { startLine, endLine: startLine + exactSourceLineRecords(text).length - 1 };
}

const digest = (version?: string) => version && /^sha256-[a-f0-9]{64}$/.test(version) ? version.slice(7, 19) : undefined;

// This is an explanation of a decision already made. Neither inferred lines
// nor earlier versions flow back into the gate or its recovery instructions.
export function explainSourceCoverage(facts: RuntimeV2ProviderEffectFacts, visible: readonly Coverage[],
  target: string, toolName: string, args: Record<string, unknown>, workspace: string) {
  const matches = (path: string) => sameRuntimeV2File(path, target, workspace);
  const active = visible.find(item => matches(item.target));
  const before: Window[] = [], eligible: Window[] = [], proven: Window[] = [];
  const priorReads = new Map<string, Window[]>();
  let previousVersion: string | undefined, lastWriteVersion: string | undefined;
  for (const [id, fact] of facts.sourceReadVersionsByToolCallId) {
    if (!fact.receipt || !matches(fact.target)) continue;
    const read = extractExactReadFileWindow(fact.receipt);
    if (!read || !read.metadata.returnedStartLine) continue;
    const window = { startLine: read.metadata.returnedStartLine, endLine: read.metadata.returnedEndLine, content: read.content };
    before.push(window);
    if (fact.laterWriteVersion && fact.laterWriteVersion !== fact.version) {
      previousVersion = fact.version;
      if (!priorReads.has(previousVersion)) priorReads.set(previousVersion, []);
      priorReads.get(previousVersion)!.push(window);
      lastWriteVersion = digest(fact.laterWriteVersion);
    }
    if (facts.invalidatedSourceReadToolCallIds.has(id)) continue;
    if (fact.revalidated) {
      eligible.push(...fact.revalidated.windows);
      proven.push(...fact.revalidated.windows);
    } else if (!fact.laterWriteVersion || fact.version === fact.laterWriteVersion) eligible.push(window);
  }
  const shown = active?.windows ?? [];
  const lost = subtract(eligible, shown);
  const expired = subtract(before, [...eligible, ...shown]);
  const patch = toolName === "apply_patch" ? parseApplyPatch(String(args.patch ?? "")).operations.find(op => matches(op.path)) : null;
  const whole = toolName === "write_file" || toolName === "delete_workspace_path" || patch?.kind === "delete" || !!patch?.newPath;
  const anchors = patch?.hunks.map(h => h.oldText) ?? [String(args.search_text ?? "")];
  const inspected = anchors.slice(0, 8);
  const needed = inspected.flatMap(block => locate(block, [...eligible, ...shown]) ?? []);
  // Old line numbers are hints only. They may have shifted after a write.
  const previous = previousVersion ? priorReads.get(previousVersion)! : before;
  const historical = needed.length < inspected.length ? inspected.flatMap(block => locate(block, previous) ?? []) : [];
  const previouslyMatched = historical.filter(old => expired.some(w => old.startLine <= w.endLine && old.endLine >= w.startLine));
  const missing = subtract(needed, shown);
  return {
    visible: ranges(shown), complete: active?.complete ?? false,
    ...(previousVersion && { previousVersion: digest(previousVersion), lastWriteVersion }), version: digest(active?.version),
    ...(lost.length && { notProjected: ranges(lost) }), ...(expired.length && { expired: ranges(expired) }),
    ...(proven.length && { revalidated: ranges(proven) }),
    ...(previouslyMatched.length && { priorMatchedLines: ranges(previouslyMatched) }),
    ...(needed.length && { matchedLines: ranges(needed) }),
    coverageReason: whole && !active?.complete ? "whole_file_required" :
      (missing.length || !active) && lost.length ? "range_not_projected" :
      !active && !before.length ? "no_exact_read" :
      previouslyMatched.length || (!active && expired.length) ? "version_unproven" :
      whole || (needed.length > 0 && needed.length === anchors.length && !missing.length) ? "covered" : "match_unknown",
  };
}

export function sourceGateDiagnostic(input: { ports: RuntimeV2ExecutionPortsInput; command: RuntimeV2Command;
  toolName: string; target: string; args: Record<string, unknown> }, missing?: readonly string[], diskChanged = false) {
  try {
    const { ports, command, toolName, target, args } = input;
    const workspace = ports.context.runWorkspace || "";
    const visible = ports.live.mutationSourceCoverageByToolCallId.get(String(command.payload.toolCallId)) ?? [];
    const requested = resolveWorkspaceMutationTargets(toolName, args, target);
    const targets = missing?.length ? missing : requested;
    if (!targets.length) return {};
    const state = aggregateForCurrentTurn(ports);
    const facts = deriveRuntimeV2ProviderEffectFacts(state);
    const detail = explainSourceCoverage(facts, visible, targets[0], toolName, args, workspace);
    const response = state?.events.slice().reverse().find(event => event.type === "provider.responded" &&
      isSameCanonicalRunIdentity(event.run, command.run) && event.result.toolCalls.some(call => call.id === command.payload.toolCallId));
    return { source: { ...detail, ...(diskChanged && { coverageReason: "disk_changed" }),
      ...(requested.length > 1 && { missingTargets: targets.length,
        targetIndex: requested.findIndex(path => sameRuntimeV2File(path, targets[0], workspace)) }),
      responseSequence: response?.sequence,
      requestKey: response?.type === "provider.responded" ? response.idempotencyKey : undefined } };
  } catch { return { source: { coverageReason: "unavailable" } }; }
}
