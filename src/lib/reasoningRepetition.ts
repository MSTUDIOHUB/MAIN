import { sha256Hex } from "./sha256";

/** A live owner holds no reasoning data. The caller advances progress on
 * new evidence, changed instructions or an execution boundary. */
export interface ReasoningRepetitionScope {
  readonly owner: object;
  readonly lane: string;
  readonly progress: string | number;
}

export type ReasoningRepetition = "within_request" | "across_requests";

// Require three complete, adjacent copies. Short phrases must repeat many
// more times to reach the same threshold. Compare the full cycle, including
// numbers and identifiers, so enumerating similar options stays legitimate.
const MIN_CYCLE = 256;
const MAX_CYCLE = 8_192;
const PROBE_INTERVAL = 64;
const PARAGRAPH_MIN_LENGTH = 300;
const PARAGRAPH_WINDOW_CHARS = 24_000;
const PARAGRAPH_MIN_REPEATS = 3;
const PARAGRAPH_PROBE_MIN = 2_400;

function repeatsSubstantialParagraph(text: string): boolean {
  if (text.length < PARAGRAPH_PROBE_MIN) return false;
  const window = text.slice(-PARAGRAPH_WINDOW_CHARS);
  const paragraphs = window.split(/\n\s*\n+/);
  const counts = new Map<string, number>();
  for (const raw of paragraphs) {
    const normalized = raw
      .replace(/^\s*(?:\d+[.)]|[-*•])\s+/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    if (normalized.length < PARAGRAPH_MIN_LENGTH) continue;
    const next = (counts.get(normalized) ?? 0) + 1;
    if (next >= PARAGRAPH_MIN_REPEATS) return true;
    counts.set(normalized, next);
  }
  return false;
}

function repeatsAtTail(text: string): boolean {
  const tail = text.slice(-3 * MAX_CYCLE).replace(/\s+/g, " ");
  const end = tail.length;
  const largest = Math.min(MAX_CYCLE, Math.floor(end / 3));
  if (largest < MIN_CYCLE) return false;
  const anchor = tail.slice(-32);
  let offset = end - anchor.length - MIN_CYCLE;
  while (offset >= 0) {
    const index = tail.lastIndexOf(anchor, offset);
    const width = end - anchor.length - index;
    if (index < 0 || width > largest) break;
    const unit = tail.slice(-width);
    if (tail.endsWith(unit, end - width) && tail.endsWith(unit, end - 2 * width)) return true;
    offset = index - 1;
  }
  return false;
}

// A common introduction alone isn't a loop. Require two previous settled
// attempts with the same substantial prefix in the same progress window.
const PREFIX_CHARS = 4_096;
type Window = { progress: string | number; digest?: string; repeats: number };
const history = new WeakMap<object, Map<string, Window>>();
const salt = Math.random().toString(36);

/** Probe the decoder's buffer in place. Only a process-local salted digest
 * and a counter survive a request. Neither is returned to diagnostics. */
export function createReasoningRepetitionGuard(scope: ReasoningRepetitionScope) {
  const { owner, lane, progress } = scope;
  const lanes = history.get(owner) ?? new Map<string, Window>();
  history.set(owner, lanes);
  const previous = lanes.get(lane);
  const window: Window = previous?.progress === progress ? { ...previous } : { progress, repeats: 0 };
  lanes.set(lane, window);
  let nextProbe = 3 * MIN_CYCLE;
  let settled = false;
  let digest: string | undefined;
  const prefix = (text: string) => {
    if (text.length < PREFIX_CHARS) return;
    return digest ??= sha256Hex(salt + text.slice(0, PREFIX_CHARS));
  };
  return {
    inspect(text: string): ReasoningRepetition | undefined {
      if (settled || text.length < nextProbe) return;
      nextProbe = text.length + PROBE_INTERVAL;
      if (repeatsAtTail(text) || repeatsSubstantialParagraph(text)) return "within_request";
      if (window.repeats >= 2 && window.digest && prefix(text) === window.digest) return "across_requests";
    },
    settle(text: string) {
      // A fetch timeout and reader cleanup can both build the result.
      // Count the dispatch once and ignore superseded transports.
      if (settled || lanes.get(lane) !== window) return;
      settled = true;
      const current = prefix(text);
      window.repeats = current ? (current === window.digest ? window.repeats + 1 : 1) : 0;
      window.digest = current;
    },
  };
}
