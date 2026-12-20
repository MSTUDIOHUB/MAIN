export interface DiffLine {
  type: "unchanged" | "removed" | "added";
  text: string;
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split("\n");
}

const MAX_LCS_CELLS = 2_000_000;
const MAX_DIFF_SPLIT_DEPTH = 16;

function findUniqueLineAnchors(
  oldLines: string[],
  newLines: string[],
): Array<{ oldIdx: number; newIdx: number }> {
  const oldCounts = new Map<string, number>();
  const oldFirstIdx = new Map<string, number>();
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i];
    const next = (oldCounts.get(line) || 0) + 1;
    oldCounts.set(line, next);
    if (next === 1) oldFirstIdx.set(line, i);
  }

  const newCounts = new Map<string, number>();
  const newFirstIdx = new Map<string, number>();
  for (let j = 0; j < newLines.length; j++) {
    const line = newLines[j];
    const next = (newCounts.get(line) || 0) + 1;
    newCounts.set(line, next);
    if (next === 1) newFirstIdx.set(line, j);
  }

  const matches: Array<{ oldIdx: number; newIdx: number }> = [];
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i];
    if (oldCounts.get(line) !== 1 || newCounts.get(line) !== 1) continue;
    matches.push({ oldIdx: oldFirstIdx.get(line)!, newIdx: newFirstIdx.get(line)! });
  }
  if (matches.length <= 1) return matches;

  // Compute Longest Increasing Subsequence of newIdx using patience tails.
  const tailIndices: number[] = [];
  const prevMatch = new Int32Array(matches.length).fill(-1);
  for (let i = 0; i < matches.length; i++) {
    const val = matches[i].newIdx;
    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (matches[tailIndices[mid]].newIdx < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prevMatch[i] = tailIndices[lo - 1];
    tailIndices[lo] = i;
  }

  const lis: Array<{ oldIdx: number; newIdx: number }> = [];
  let cursor = tailIndices[tailIndices.length - 1];
  while (cursor !== -1) {
    lis.push(matches[cursor]);
    cursor = prevMatch[cursor];
  }
  lis.reverse();
  return lis;
}

function diffLineSlices(
  oldSlice: string[],
  newSlice: string[],
  out: DiffLine[],
  depth = 0,
): void {
  if (oldSlice.length === 0) {
    for (const text of newSlice) out.push({ type: "added", text });
    return;
  }
  if (newSlice.length === 0) {
    for (const text of oldSlice) out.push({ type: "removed", text });
    return;
  }

  let prefixLen = 0;
  while (
    prefixLen < oldSlice.length &&
    prefixLen < newSlice.length &&
    oldSlice[prefixLen] === newSlice[prefixLen]
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldSlice.length - prefixLen &&
    suffixLen < newSlice.length - prefixLen &&
    oldSlice[oldSlice.length - 1 - suffixLen] === newSlice[newSlice.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  for (let i = 0; i < prefixLen; i++) {
    out.push({ type: "unchanged", text: oldSlice[i] });
  }

  const removedLines = oldSlice.slice(prefixLen, oldSlice.length - suffixLen);
  const addedLines = newSlice.slice(prefixLen, newSlice.length - suffixLen);

  if (removedLines.length === 0) {
    for (const text of addedLines) out.push({ type: "added", text });
  } else if (addedLines.length === 0) {
    for (const text of removedLines) out.push({ type: "removed", text });
  } else if (removedLines.length * addedLines.length <= MAX_LCS_CELLS) {
    // Use an exact LCS diff for the changed middle hunk. This avoids showing
    // a whole block as deleted+rewritten when a few lines changed in the middle.
    const width = addedLines.length + 1;
    const dp = new Uint32Array((removedLines.length + 1) * width);
    for (let i = removedLines.length - 1; i >= 0; i--) {
      for (let j = addedLines.length - 1; j >= 0; j--) {
        const idx = i * width + j;
        dp[idx] = removedLines[i] === addedLines[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < removedLines.length && j < addedLines.length) {
      if (removedLines[i] === addedLines[j]) {
        out.push({ type: "unchanged", text: removedLines[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        out.push({ type: "removed", text: removedLines[i++] });
      } else {
        out.push({ type: "added", text: addedLines[j++] });
      }
    }
    for (; i < removedLines.length; i++) out.push({ type: "removed", text: removedLines[i] });
    for (; j < addedLines.length; j++) out.push({ type: "added", text: addedLines[j] });
  } else if (depth < MAX_DIFF_SPLIT_DEPTH) {
    const anchors = findUniqueLineAnchors(removedLines, addedLines);
    if (anchors.length === 0) {
      for (const text of removedLines) out.push({ type: "removed", text });
      for (const text of addedLines) out.push({ type: "added", text });
    } else {
      let oldCursor = 0;
      let newCursor = 0;
      for (const anchor of anchors) {
        diffLineSlices(
          removedLines.slice(oldCursor, anchor.oldIdx),
          addedLines.slice(newCursor, anchor.newIdx),
          out,
          depth + 1,
        );
        out.push({ type: "unchanged", text: removedLines[anchor.oldIdx] });
        oldCursor = anchor.oldIdx + 1;
        newCursor = anchor.newIdx + 1;
      }
      diffLineSlices(
        removedLines.slice(oldCursor),
        addedLines.slice(newCursor),
        out,
        depth + 1,
      );
    }
  } else {
    for (const text of removedLines) out.push({ type: "removed", text });
    for (const text of addedLines) out.push({ type: "added", text });
  }

  for (let i = 0; i < suffixLen; i++) {
    out.push({ type: "unchanged", text: oldSlice[oldSlice.length - suffixLen + i] });
  }
}

export function buildLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const lines: DiffLine[] = [];
  diffLineSlices(oldLines, newLines, lines, 0);
  return lines;
}

export function getDiffStats(oldText: string, newText: string): { added: number; removed: number } {
  const lines = buildLineDiff(oldText, newText);
  let added = 0;
  let removed = 0;

  for (const line of lines) {
    if (line.type === "added") added++;
    if (line.type === "removed") removed++;
  }

  return { added, removed };
}
