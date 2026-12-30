import type { RuntimeV2Command, RuntimeV2RunIdentity, RuntimeV2ToolPresentation } from "../../lib/runtime-v2/contracts";
import type { RuntimeV2Event } from "../../lib/runtime-v2/events";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { exactSourceLineRecords, extractExactReadFileWindow } from "../../lib/readFileWindow";
import { sha256Hex } from "../../lib/sha256";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { PATCH_TOOL_NAMES, resolveWorkspaceMutationRequests } from "../../lib/workspaceMutationTools";
import type { RuntimeV2MaterializedSourceWindow } from "./executionTypes";

export interface SourceVersionFact {
  readonly target: string;
  readonly version: string;
  /** The original read is immutable, even across several subsequent edits. */
  readonly receipt?: string;
  readonly laterWriteVersion?: string;
  readonly revalidated?: {
    readonly totalLines: number;
    readonly windows: readonly RuntimeV2MaterializedSourceWindow[];
  };
}

type Diff = NonNullable<RuntimeV2ToolPresentation["diff"]>;
interface FilePair {
  old: string;
  next: string;
  beforeVersion: string;
  afterVersion: string;
  before: string[];
  after: string[];
  beforeChars: number;
  comparableLines: number;
}

// Adjacent ledger snapshots share immutable receipts. Cache the byte work
// only. Ownership, intervening invalidations and visibility are checked anew.
const files = new WeakMap<Diff, FilePair>();
function filePair(diff: Diff, beforeVersion: string, afterVersion: string) {
  const cached = files.get(diff);
  if (cached && cached.old === diff.old && cached.next === diff.new &&
      cached.beforeVersion === beforeVersion && cached.afterVersion === afterVersion) return cached;
  if (typeof diff.old !== "string" || typeof diff.new !== "string" ||
      "sha256-" + sha256Hex(diff.old) !== beforeVersion || "sha256-" + sha256Hex(diff.new) !== afterVersion) return;
  const before = exactSourceLineRecords(diff.old);
  const after = exactSourceLineRecords(diff.new);
  // A change in line count can shift the entire suffix. Do not remap
  // occurrences (including repeated blank lines) beyond the first change.
  const mismatch = before.length === after.length ? -1 : before.findIndex((line, i) => line !== after[i]);
  const pair = { old: diff.old, next: diff.new, beforeVersion, afterVersion, before, after,
    beforeChars: Array.from(diff.old).length, comparableLines: mismatch < 0 ? before.length : mismatch };
  files.set(diff, pair);
  return pair;
}

/** A diff alone is presentation. Only complete images independently matching
 * both committed digests may attest bytes of a previous read. No filesystem
 * access, replayed read, child writeback or additional evidence is involved. */
export function verifiedSourceEdit(
  event: Extract<RuntimeV2Event, { type: "tool.completed" }>,
  command: RuntimeV2Command | undefined, owner: RuntimeV2RunIdentity | undefined, workspace?: string,
) {
  const diff = event.presentation?.diff;
  if (!owner || !event.run || !command?.run || !isSameCanonicalRunIdentity(event.run, owner) ||
      !isSameCanonicalRunIdentity(command.run, owner) || command.kind !== "execute_tool" ||
      event.status !== "succeeded" || event.effectKind !== "workspace_change" || event.receiptOrigin === "replayed" ||
      diff?.fullFile !== true || !diff.path) return;
  const mutations = event.evidence.filter(item => item.kind === "mutation");
  const change = mutations[0];
  const tool = String(command.payload.toolName || "");
  if (mutations.length !== 1 || !change?.previousVersion || !change.version ||
      !sameRuntimeV2File(diff.path, change.target, workspace) ||
      (event.presentation?.target && !sameRuntimeV2File(event.presentation.target, change.target, workspace)) ||
      (event.presentation?.toolName && event.presentation.toolName !== tool) ||
      (!PATCH_TOOL_NAMES.has(tool) && tool !== "write_file")) return;
  const actual = event.mutationRequests;
  if (actual && (actual.length !== 1 || actual[0]?.operation !== "modify" ||
      !sameRuntimeV2File(actual[0].target, change.target, workspace))) return;
  const edits = resolveWorkspaceMutationRequests(tool, command.payload.arguments as Record<string, unknown> || {});
  if (edits.length !== 1 || !sameRuntimeV2File(edits[0]!.target, change.target, workspace) ||
      (tool !== "write_file" && edits[0]!.operation !== "modify")) return;
  return filePair(diff, change.previousVersion, change.version);
}

/** Intersect the ranges that survived every intervening write. Never search
 * for similar text at another location or cross an omitted/changed line. */
export function revalidateSourceFragments(
  fact: SourceVersionFact, edit: FilePair, workspace?: string,
): SourceVersionFact["revalidated"] {
  if (!fact.receipt || (fact.laterWriteVersion ?? fact.version) !== edit.beforeVersion) return;
  let prior = fact.revalidated?.windows;
  if (!prior) {
    if (fact.laterWriteVersion) return;
    const read = extractExactReadFileWindow(fact.receipt);
    const meta = read?.metadata;
    if (!read || !meta || meta.contentVersion !== fact.version ||
        !sameRuntimeV2File(meta.path, fact.target, workspace) || meta.totalLines !== edit.before.length ||
        meta.totalChars !== edit.beforeChars ||
        meta.returnedStartLine < 1 || meta.returnedEndLine > meta.totalLines ||
        edit.before.slice(meta.returnedStartLine - 1, meta.returnedEndLine).join("") !== read.content) return;
    prior = [{ startLine: meta.returnedStartLine, endLine: meta.returnedEndLine, content: read.content }];
  }
  const windows: RuntimeV2MaterializedSourceWindow[] = [];
  for (const part of prior) {
    const end = Math.min(part.endLine, edit.comparableLines);
    let start = part.startLine - 1;
    for (let i = start; i <= end; i++) {
      if (i < end && edit.before[i] === edit.after[i]) continue;
      if (i > start) windows.push({ startLine: start + 1, endLine: i, content: edit.before.slice(start, i).join("") });
      start = i + 1;
    }
  }
  return windows.length ? { totalLines: edit.after.length, windows } : undefined;
}
