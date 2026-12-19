import { exactSourceLineRecords, extractReadFileWindowBody, extractReadFileWindowMetadata } from "./readFileWindow";
import { sha256Hex } from "./sha256";

function overlay(target: string[], start: number, parts: Iterable<string>): boolean {
  for (const part of parts) {
    if (target[start] !== undefined && target[start] !== part) return false;
    target[start++] = part;
  }
  return true;
}

/** Check a readback already scoped to one file and version. The caller owns
 * receipt provenance. Reassembled pages never grant edit authority. */
export function readFileWindowsMatchVersion(contents: readonly string[], version: string): boolean {
  const lines: string[] = [];
  const chars: string[] = [];
  // Bound sparse indices by actual input, even for malformed range headers.
  const available = contents.reduce((sum, item) => sum + item.length, 0);
  let totalChars = 0;
  let totalLines = 0;
  for (const item of contents) {
    const page = extractReadFileWindowMetadata(item);
    const body = extractReadFileWindowBody(item);
    if (!page || !body || !item.endsWith("\n---CONTENT END---") ||
        !Number.isSafeInteger(page.totalChars) || page.totalChars > available ||
        !Number.isSafeInteger(page.totalLines) || page.totalLines < 1 || page.totalLines > page.totalChars ||
        page.returnedChars !== Array.from(body).length || page.returnedChars > page.totalChars ||
        page.truncated !== (page.returnedChars < page.totalChars)) return false;
    if (totalChars && (totalChars !== page.totalChars || totalLines !== page.totalLines)) return false;
    totalChars = page.totalChars;
    totalLines = page.totalLines;
    if (page.returnedStartChar !== undefined) {
      if (page.returnedStartLine || page.returnedEndLine || page.returnedEndChar !== page.returnedStartChar + page.returnedChars ||
          page.returnedEndChar > totalChars || !overlay(chars, page.returnedStartChar, body)) return false;
    } else {
      const records = exactSourceLineRecords(body);
      if (page.returnedStartLine < 1 || page.returnedEndLine > totalLines ||
          page.returnedEndLine !== page.returnedStartLine + records.length - 1 ||
          (page.returnedEndLine < totalLines && !/[\r\n]$/.test(body)) ||
          !overlay(lines, page.returnedStartLine, records)) return false;
    }
  }

  // Resolve a line's absolute Unicode offset only after covering its prefix.
  // A long line can arrive entirely in character pages, including a split CRLF.
  let offset = 0;
  for (let line = 1; line <= totalLines; line++) {
    if (lines[line] && !overlay(chars, offset, lines[line])) return false;
    do {
      const char = chars[offset++];
      if (char === undefined) return false;
      if (char === "\n" || (char === "\r" && chars[offset] !== "\n")) break;
    } while (offset < totalChars);
  }
  if (offset !== totalChars || chars.length !== totalChars) return false;
  const text = chars.join("");
  return !!text.trim() && `sha256-${sha256Hex(text)}` === version;
}
