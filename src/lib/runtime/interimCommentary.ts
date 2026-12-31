import type { RuntimeV2RunIdentity } from "./contracts";
import type { RuntimeV2Event } from "./events";

interface CommentarySentence {
  readonly key: string;
  readonly normKey: string;
  readonly from: number;
  readonly to: number;
}

interface CommentaryEntry {
  readonly anchors: ReadonlySet<string>;
  readonly negations: readonly [number, number];
  readonly features: ReadonlySet<string>;
}

interface InterimCommentaryHistory {
  readonly publishedCurrent: boolean;
  readonly messages: ReadonlySet<string>;
  readonly normalizedMessages: ReadonlySet<string>;
  readonly sentences: ReadonlySet<string>;
  readonly normalizedSentences: ReadonlySet<string>;
  readonly updates: readonly (readonly CommentarySentence[])[];
  readonly entries: readonly CommentaryEntry[];
}

const ENGLISH_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "with",
  "at", "by", "is", "are", "was", "were", "be", "i", "we", "will", "now",
  "next", "then",
]);

function comparisonText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

function normalizedComparisonKey(text: string): string {
  return text
    .normalize("NFC")
    .trim()
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/[。！？：:!?.;；]+$/, "")
    .trim()
    .toLowerCase();
}

function completeSentences(text: string): CommentarySentence[] {
  const sentences: CommentarySentence[] = [];
  let from = 0;
  for (const match of text.matchAll(/```[\s\S]*?```|`[^`\r\n]*`|[。！？!?]+|\.(?=\s|$)|\r?\n[\t ]*\r?\n/g)) {
    if (match[0].startsWith("`")) continue;
    const to = match.index! + match[0].length;
    const raw = text.slice(from, to);
    const key = comparisonText(raw);
    if (key) sentences.push({ key, normKey: normalizedComparisonKey(raw), from, to });
    from = to;
  }
  return sentences;
}

function extractAnchors(text: string): Set<string> {
  const source = text.normalize("NFC");
  const anchors = new Set<string>();
  for (const match of source.matchAll(/\d+/g)) {
    anchors.add(`num:${match[0]}`);
  }
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    for (const segment of match[1].toLowerCase().split(/[/\\:\s]+/)) {
      const cleaned = segment.replace(/^[.,;:()[\]{}"']+|[.,;:()[\]{}"']+$/g, "");
      if (cleaned.length >= 2) anchors.add(`code:${cleaned}`);
    }
  }
  for (const match of source.matchAll(/[A-Za-z0-9_./\\:-]+/g)) {
    const token = match[0];
    const isPath = token.includes("/") || token.includes("\\") || /[A-Za-z0-9]\.[A-Za-z]{1,6}(?:$|:)/.test(token);
    const isIdent = token.includes("_") || /[a-z][A-Z]/.test(token) || /^[A-Z]{2,}[0-9]*$/.test(token) || /[A-Za-z]\d|\d[A-Za-z]/.test(token);
    if (!isPath && !isIdent) continue;
    for (const segment of token.toLowerCase().split(/[/\\:]+/)) {
      const cleaned = segment.replace(/^[.-_]+|[.-_]+$/g, "");
      if (cleaned.length >= 2) anchors.add(`code:${cleaned}`);
    }
  }
  return anchors;
}

function extractNegations(text: string): [number, number] {
  const normalized = text.normalize("NFC").toLowerCase();
  const zhCount = (normalized.match(/(?:并非|没有|未能|未|不|无|非)/g) || []).length;
  const enCount = (normalized.match(/\b(?:not|no|never|without|cannot|can't|won't|didn't|doesn't|isn't|aren't|failed|fail)\b/g) || []).length;
  return [zhCount, enCount];
}

function featureSet(text: string): Set<string> {
  const normalized = normalizedComparisonKey(text);
  const features = new Set<string>();
  for (const run of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const value = run[0];
    if (value.length === 1) {
      features.add(`zh:${value}`);
    } else {
      for (let i = 0; i < value.length - 1; i += 1) {
        features.add(`zh:${value.slice(i, i + 2)}`);
      }
    }
  }
  for (const word of normalized.matchAll(/[a-z0-9]+/g)) {
    const value = word[0];
    if (value.length >= 2 && !ENGLISH_STOPWORDS.has(value)) {
      features.add(`w:${value}`);
    }
  }
  return features;
}

function isNearDuplicateCommentary(candidateText: string, previous: CommentaryEntry): boolean {
  const candidateFeatures = featureSet(candidateText);
  if (candidateFeatures.size < 8 || previous.features.size < 8) return false;
  const candidateAnchors = extractAnchors(candidateText);
  for (const anchor of candidateAnchors) {
    if (!previous.anchors.has(anchor)) return false;
  }
  const candidateNegations = extractNegations(candidateText);
  if (candidateNegations[0] !== previous.negations[0] || candidateNegations[1] !== previous.negations[1]) {
    return false;
  }
  let shared = 0;
  for (const feature of candidateFeatures) {
    if (previous.features.has(feature)) shared += 1;
  }
  const dice = (2 * shared) / (candidateFeatures.size + previous.features.size);
  const overlap = shared / candidateFeatures.size;
  const minSize = Math.min(candidateFeatures.size, previous.features.size);
  return (minSize < 30 && dice >= 0.80) || (minSize >= 30 && dice >= 0.68 && overlap >= 0.65);
}

/** Only already published provider commentary from this exact Run can be repeated. */
export function buildInterimCommentaryHistory(
  events: readonly RuntimeV2Event[],
  run: RuntimeV2RunIdentity | undefined,
  commandKey: string,
): InterimCommentaryHistory {
  const messages = new Set<string>();
  const normalizedMessages = new Set<string>();
  const sentences = new Set<string>();
  const normalizedSentences = new Set<string>();
  const updates: CommentarySentence[][] = [];
  const entries: CommentaryEntry[] = [];
  let publishedCurrent = false;
  if (run) {
    const prefix = `${run.turnId}:provider-commentary:`;
    for (const event of events) {
      if (event.type !== "projection.published" || event.audience !== "chat_milestone" || !event.projection?.dedupeKey.startsWith(prefix)) continue;
      const owner = event.run;
      if (owner.sessionKey !== run.sessionKey || owner.sessionEpoch !== run.sessionEpoch || owner.turnId !== run.turnId ||
        owner.runId !== run.runId || owner.parentRunId !== run.parentRunId || owner.attemptId !== run.attemptId) continue;
      if (event.projection.dedupeKey === `${prefix}${commandKey}`) {
        publishedCurrent = true;
        continue;
      }
      const message = event.projection.markdown;
      const key = comparisonText(message);
      if (!key || messages.has(key)) continue;
      messages.add(key);
      const normKey = normalizedComparisonKey(message);
      if (normKey) normalizedMessages.add(normKey);
      const parts = completeSentences(message);
      for (const part of parts) {
        sentences.add(part.key);
        if (part.normKey) normalizedSentences.add(part.normKey);
      }
      const lastTo = parts.length ? parts[parts.length - 1].to : 0;
      const normTail = normalizedComparisonKey(message.slice(lastTo));
      if (normTail) normalizedSentences.add(normTail);
      updates.push(parts);
      entries.push({
        anchors: extractAnchors(message),
        negations: extractNegations(message),
        features: featureSet(message),
      });
    }
  }
  return { publishedCurrent, messages, normalizedMessages, sentences, normalizedSentences, updates, entries };
}

function hasSmallWordingChange(previous: string, next: string): boolean {
  const shorterLength = Math.min(previous.length, next.length);
  const longerLength = Math.max(previous.length, next.length);
  let prefix = 0;
  while (prefix < shorterLength && previous[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shorterLength - prefix && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix += 1;
  return prefix >= 12 && suffix >= 4 && longerLength - prefix - suffix <= 3;
}

function isRepeatedSentence(part: CommentarySentence, history: InterimCommentaryHistory): boolean {
  return history.sentences.has(part.key) || (part.normKey !== "" && history.normalizedSentences.has(part.normKey));
}

function matchesSentence(left: CommentarySentence, right: CommentarySentence): boolean {
  return left.key === right.key || (left.normKey !== "" && left.normKey === right.normKey);
}

/** Trim published openings, embedded repeated sentences, formatting-only
 * variants, and anchor-free paraphrases. New facts, changed paths/symbols/
 * line numbers, negations, and adjacent wording fixes remain visible. */
export function trimRepeatedInterimCommentary(
  text: string,
  history: InterimCommentaryHistory,
  streaming = false,
): string {
  const source = text.trim();
  if (!source || !history.messages.size) return source;
  const sourceNormKey = normalizedComparisonKey(source);
  if (history.messages.has(comparisonText(source)) || (sourceNormKey !== "" && history.normalizedMessages.has(sourceNormKey))) {
    return "";
  }

  const parts = completeSentences(source);
  let index = 0;
  while (index < parts.length && isRepeatedSentence(parts[index], history)) index += 1;

  const remainingTail = (start: number): string => {
    const tail = source.slice(start).trim();
    if (!tail) return "";
    const key = comparisonText(tail);
    const normTail = normalizedComparisonKey(tail);
    if (streaming) {
      if ([...history.sentences, ...history.messages].some((previous) => previous.startsWith(key))) return "";
      if (normTail.length >= 2 && [...history.normalizedSentences, ...history.normalizedMessages].some((previous) => previous.startsWith(normTail))) {
        return "";
      }
      return tail;
    }
    if (history.messages.has(key) || (normTail !== "" && (history.normalizedSentences.has(normTail) || history.normalizedMessages.has(normTail)))) {
      return "";
    }
    return tail;
  };

  if (index === parts.length) {
    return remainingTail(index ? parts[index - 1].to : 0);
  }

  const different = parts[index];
  const preceding = parts[index - 1];
  const following = parts[index + 1];
  const partialFollowing = streaming && !following ? comparisonText(source.slice(different.to)) : "";
  const adjacentMatch = preceding && (following || partialFollowing) && history.updates.some((update) =>
    update.some((candidate, position) => {
      const previousPreceding = update[position - 1];
      const previousFollowing = update[position + 1];
      return previousPreceding && matchesSentence(previousPreceding, preceding) && previousFollowing &&
        (following ? matchesSentence(following, previousFollowing) : previousFollowing.key.startsWith(partialFollowing)) &&
        hasSmallWordingChange(candidate.key, different.key);
    }));
  if (adjacentMatch) {
    const changed = source.slice(different.from, different.to).trim();
    if (!following) return changed;
    index += 2;
    while (index < parts.length && isRepeatedSentence(parts[index], history)) index += 1;
    const tail = remainingTail(parts[index - 1].to);
    return [changed, tail].filter(Boolean).join("\n\n");
  }

  const lastTo = parts[parts.length - 1].to;
  const tail = remainingTail(lastTo);
  const keptFlags = parts.slice(index).map((part) => !isRepeatedSentence(part, history));
  const hasSkippedInterior = keptFlags.some((kept) => !kept);
  let candidate: string;
  if (!hasSkippedInterior) {
    const rawFromIndex = source.slice(parts[index].from, lastTo).trimStart();
    candidate = tail ? `${rawFromIndex}${source.slice(lastTo, source.length)}`.trim() : rawFromIndex.trim();
  } else {
    const chunks: string[] = [];
    let rangeStart = -1;
    let rangeEnd = -1;
    for (let offset = 0; offset < keptFlags.length; offset += 1) {
      if (keptFlags[offset]) {
        const part = parts[index + offset];
        if (rangeStart < 0) rangeStart = part.from;
        rangeEnd = part.to;
      } else if (rangeStart >= 0) {
        const chunk = source.slice(rangeStart, rangeEnd).trim();
        if (chunk) chunks.push(chunk);
        rangeStart = -1;
        rangeEnd = -1;
      }
    }
    if (rangeStart >= 0) {
      const chunk = source.slice(rangeStart, rangeEnd).trim();
      if (chunk) chunks.push(chunk);
    }
    if (tail) chunks.push(tail);
    candidate = chunks.join("\n\n").trim();
  }

  if (!candidate) return "";
  if (!streaming && history.entries.some((entry) => isNearDuplicateCommentary(candidate, entry))) {
    return "";
  }
  return candidate;
}
