import {
  exactSourceLineRecords, extractExactReadFileWindow, extractReadFileWindowBody,
  extractReadFileWindowMetadata, formatReplayedFileLines, resolveReadFileWindowRequest, type ReadFileWindowMetadata,
} from "../../lib/readFileWindow";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { sha256Hex } from "../../lib/sha256";

/** A cache hit can only show bytes of an earlier real read. It never
 * becomes a second source fact or advances the evidence frontier. */
export interface RuntimeV2SourceReplay {
  readonly sourceCallIds: readonly string[];
  readonly target: string;
  readonly version: string;
  readonly receipt?: string;
  readonly digest?: string;
  readonly characterPage?: true;
}

type ReadReceipt = { readonly modelContent?: string };
interface Page {
  readonly metadata: ReadFileWindowMetadata;
  readonly content: string;
  readonly lines: readonly string[];
  readonly characterPage: boolean;
  readonly complete: boolean;
}

function parsePage(receipt: string): Page | null {
  if (!receipt.endsWith("\n---CONTENT END---")) return null;
  const exact = extractExactReadFileWindow(receipt);
  const m = exact?.metadata ?? extractReadFileWindowMetadata(receipt);
  const content = exact?.content ?? extractReadFileWindowBody(receipt);
  if (!m?.contentVersion || content === null || !Number.isSafeInteger(m.totalLines) ||
      !Number.isSafeInteger(m.totalChars) || m.totalLines < 0 || m.totalChars < m.returnedChars ||
      Array.from(content).length !== m.returnedChars) return null;
  if (m.returnedStartChar !== undefined && m.truncated) {
    if (m.returnedEndChar === undefined || m.returnedEndChar > m.totalChars ||
        m.returnedEndChar - m.returnedStartChar !== m.returnedChars) return null;
    return { metadata: m, content, lines: [], characterPage: true, complete: false };
  }
  if (!exact) return null;
  const lines = exactSourceLineRecords(content);
  if (m.totalLines === 0 ? m.totalChars !== 0 :
      m.returnedStartLine < 1 || m.returnedEndLine < m.returnedStartLine || m.returnedEndLine > m.totalLines ||
      lines.length !== m.returnedEndLine - m.returnedStartLine + 1) return null;
  const complete = lines.length === m.totalLines;
  if (complete && (m.returnedChars !== m.totalChars || m.contentVersion !== "sha256-" + sha256Hex(content))) return null;
  return { metadata: m, content, lines, characterPage: false, complete };
}

// Immutable events are shared across adjacent ledger snapshots. Cache only
// the parsing of their bytes. Order, identity, versions and revocation are
// re-evaluated for each snapshot, including after a cold restore.
const pages = new WeakMap<ReadReceipt, { receipt: string; page: Page | null; digest?: string }>();

function pageFor(event: ReadReceipt, target: string, version: string, workspace?: string, digest?: string) {
  const receipt = event.modelContent;
  if (receipt === undefined) return null;
  let cached = pages.get(event);
  if (!cached || cached.receipt !== receipt) {
    cached = { receipt, page: parsePage(receipt) };
    pages.set(event, cached);
  }
  const page = cached.page;
  if (!page || page.metadata.contentVersion !== version ||
      !sameRuntimeV2File(page.metadata.path, target, workspace)) return null;
  if (digest && (cached.digest ??= sha256Hex(receipt)) !== digest) return null;
  return page;
}

/** Old checkpoints may lack modelContent. Only a full file whose bytes
 * independently match the original source digest can fill that gap. */
export function matchesRuntimeV2SourceReplay(
  proof: RuntimeV2SourceReplay, path: unknown, receipt: string, workspace?: string,
): boolean {
  if (typeof path !== "string" || !sameRuntimeV2File(path, proof.target, workspace)) return false;
  if (proof.receipt !== undefined) return receipt === proof.receipt;
  return !!pageFor({ modelContent: receipt }, proof.target, proof.version, workspace, proof.digest)?.complete;
}

interface Origin {
  readonly id: string;
  readonly version: string;
  readonly event: ReadReceipt;
}

function supplies(original: Page, replay: Page): boolean {
  const m = replay.metadata;
  const old = original.metadata;
  const offset = m.returnedStartLine - old.returnedStartLine;
  return !original.characterPage && !replay.characterPage &&
    m.totalLines === old.totalLines && m.totalChars === old.totalChars &&
    offset >= 0 && m.returnedEndLine <= old.returnedEndLine &&
    original.lines.slice(offset, offset + replay.lines.length).join("") === replay.content;
}

/** Resolve only the requested interval. Callers check canonical file identity
 * and the current attempt before offering any page. A gap, conflicting line
 * or split line invalidates the join, even if the line numbers appear to fit. */
function joinedLines(
  pages: readonly { id: string; page: Page }[],
  reference: ReadFileWindowMetadata, startLine: number, endLine: number,
) {
  if (!/^sha256-[a-f0-9]{64}$/.test(reference.contentVersion || "") || startLine < 1 ||
      endLine > reference.totalLines || endLine < startLine) return null;
  const lines = new Map<number, string>();
  const ids = new Set<string>();
  for (const { id, page } of pages) {
    const m = page.metadata;
    if (page.characterPage || m.returnedEndLine < startLine || m.returnedStartLine > endLine) continue;
    if (m.contentVersion !== reference.contentVersion || m.totalLines !== reference.totalLines ||
        m.totalChars !== reference.totalChars) return null;
    for (let n = Math.max(startLine, m.returnedStartLine); n <= Math.min(endLine, m.returnedEndLine); n++) {
      const line = page.lines[n - m.returnedStartLine]!;
      if (n < m.totalLines && !/[\r\n]$/.test(line)) return null;
      if (lines.has(n)) {
        if (lines.get(n) !== line) return null;
        continue;
      }
      lines.set(n, line);
      ids.add(id);
    }
  }
  if (lines.size !== endLine - startLine + 1) return null;
  const records = Array.from({ length: lines.size }, (_, i) => lines.get(startLine + i)!);
  if (records.length === reference.totalLines &&
      reference.contentVersion !== "sha256-" + sha256Hex(records.join(""))) return null;
  return { records, sourceCallIds: [...ids] };
}

export function replayRuntimeV2SourceWindows(
  windows: readonly { originId?: string; content: string }[], args: Record<string, unknown>,
) {
  if (windows.length < 2) return null;
  const pages = windows.flatMap(({ originId, content }) => {
    const page = originId && parsePage(content);
    return originId && page && !page.characterPage ? [{ id: originId, page }] : [];
  });
  if (pages.length < 2) return null;
  const reference = pages[pages.length - 1]!.page.metadata;
  const { startLine, endLine } = resolveReadFileWindowRequest(args, reference.totalLines);
  const joined = joinedLines(pages, reference, startLine, endLine);
  return joined && formatReplayedFileLines(reference, args, joined.records);
}

/** Look up only earlier real reads that remain valid for this file. */
export function createRuntimeV2SourceReplayIndex(workspace: string | undefined, invalidated: ReadonlySet<string>) {
  const origins = new Map<string, Origin[]>();
  const proofs = new Map<string, RuntimeV2SourceReplay>();
  return {
    proofs,
    invalidate(keys: readonly string[]) {
      for (const key of keys) origins.delete(key);
      for (const [id, proof] of proofs) if (keys.includes(proof.target)) proofs.delete(id);
    },
    read(target: string, origin: Origin) {
      const key = normalizeRuntimeV2FileIdentity(target, workspace);
      if (!key) return false;
      if (origin.event.modelContent?.startsWith("READ_FILE_RESULT\n") && /^sha256-[a-f0-9]{64}$/.test(origin.version) &&
          !pageFor(origin.event, key, origin.version, workspace)) return false;
      const reads = origins.get(key) || [];
      reads.push(origin);
      origins.set(key, reads);
      return true;
    },
    replay(id: string, path: string, event: ReadReceipt, expectedDigest: unknown) {
      const target = normalizeRuntimeV2FileIdentity(path, workspace);
      if (!target) return;
      const reads = origins.get(target);
      if (!reads?.length) return;
      const version = reads[reads.length - 1]!.version;
      const receipt = event.modelContent;
      const digest = typeof expectedDigest === "string" ? expectedDigest : undefined;
      const page = pageFor(event, target, version, workspace, digest);
      if (!page && receipt !== undefined) return;
      const candidates: { id: string; page: Page }[] = [];
      for (let i = reads.length - 1; i >= 0; i--) {
        const origin = reads[i]!;
        if (invalidated.has(origin.id) || origin.version !== version) continue;
        if (origin.event.modelContent !== undefined) {
          const original = pageFor(origin.event, target, version, workspace);
          if (!original) continue;
          if (!page && !original.complete) continue;
          if (page && receipt !== origin.event.modelContent && !supplies(original, page)) {
            if (!page.characterPage && !original.characterPage) candidates.push({ id: origin.id, page: original });
            continue;
          }
        } else if (page && !page.complete) continue;
        proofs.set(id, { target, version, sourceCallIds: [origin.id], receipt, digest,
          ...(page?.characterPage && { characterPage: true }) });
        return;
      }
      if (!page || candidates.length < 2) return;
      const m = page.metadata;
      const joined = joinedLines(candidates, m, m.returnedStartLine, m.returnedEndLine);
      if (joined && joined.records.join("") === page.content) {
        proofs.set(id, { target, version, sourceCallIds: joined.sourceCallIds, receipt, digest });
      }
    },
  };
}
