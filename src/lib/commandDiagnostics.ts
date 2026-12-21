/** The ledger keeps the bounded preview and this opaque locator, never
 * the retained streams or a reusable filesystem/permission grant. */
export interface CommandDiagnostic {
  readonly id: string;
  readonly expiresAt: number;
  readonly persistent: boolean;
  readonly requiresFullAccess: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface CommandDiagnosticOwner {
  readonly sessionId: string;
  readonly sessionEpoch: string;
  readonly turnId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly commandKey: string;
  readonly resultId: string;
  readonly requiresFullAccess: boolean;
}

export interface CommandStreams {
  stdout: string;
  stderr: string;
}
export const READ_COMMAND_OUTPUT = "read_command_output";
export const COMMAND_DETAIL_TTL_MS = 72 * 60 * 60 * 1000;
const GAP = "\n[…]\n";

function previewSlice(text: string, start: number, end: number): string {
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start] || "")) start++;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end] || "")) end--;
  return text.slice(start, Math.max(start, end));
}

export function diagnosticPreview(
  result: CommandStreams & { exitCode: number; timedOut?: boolean; stdoutTruncated?: boolean; stderrTruncated?: boolean },
  limit: number, ref?: CommandDiagnostic,
): string {
  const head = [
    "exitCode: " + result.exitCode, result.timedOut && "timedOut: true",
    ref && (READ_COMMAND_OUTPUT + " result_id=" + ref.id),
    result.stdoutTruncated || result.stderrTruncated ? "Partial capture (gaps in " +
      [result.stderrTruncated && "stderr", result.stdoutTruncated && "stdout"].filter(Boolean).join(", ") + ")."
      : "Partial preview.",
  ].filter(Boolean).join("\n");
  const streams = (["stderr", "stdout"] as const).filter(s => result[s]);
  const share = Math.floor((limit - head.length - 32) / Math.max(1, streams.length));
  let preview = head;
  for (const stream of streams) {
    if (share < 32) break;
    const raw = result[stream];
    preview += "\n" + stream + ":\n";
    if (raw.length <= share) {
      preview += raw;
      continue;
    }
    const first = Math.floor(share / 4);
    const last = Math.floor(share / 3);
    const middle = raw.slice(first, raw.length - last);
    const match = /(?:\berror\b|\bfailed\b|exception|panic|fatal|traceback|错误|失败|[.:]\d+:\d+)/i.exec(middle);
    const index = match ? first + match.index : first;
    const around = Math.max(first, raw.lastIndexOf("\n", index) + 1, index - 200);
    const end = around + share - first - last - GAP.length * 2;
    preview += previewSlice(raw, 0, first) + GAP + previewSlice(raw, around, Math.min(end, raw.length - last)) +
      GAP + previewSlice(raw, raw.length - last, raw.length);
  }
  return previewSlice(preview, 0, limit);
}

/** The preview samples noncontiguous ranges. Reuse the result envelope
 * without fabricating a single source range. Charge JSON escaping to the
 * admission budget, while keeping actual line breaks for diagnostic parsing. */
export function diagnosticResultWindow(
  result: Parameters<typeof diagnosticPreview>[0], limit: number, diagnostic?: CommandDiagnostic,
) {
  const encode = (content: string) => JSON.stringify({
    type: "tool.result_window", truncated: true, contentFormat: "diagnostic_preview",
    content, continuationAvailable: !!diagnostic,
  });
  const capacity = limit - encode("").length;
  if (capacity < 32) {
    const preview = diagnosticPreview(result, limit, diagnostic);
    return { diagnostic, preview, content: preview };
  }
  // Start with the full share. On escape-heavy streams, resample instead
  // of cutting the end off a serialized receipt or dropping its tail.
  let size = capacity;
  for (;;) {
    const preview = diagnosticPreview(result, size, diagnostic);
    const content = encode(preview);
    if (content.length <= limit) return { diagnostic, preview, content };
    const smaller = Math.min(size - 1, Math.floor(size * capacity / (content.length - limit + capacity)));
    size = Math.min(smaller, Math.floor(size * 0.95));
  }
}

export function diagnosticRequest(args: Record<string, unknown>) {
  const { result_id: id, stream, query, offset = 0 } = args;
  if (Object.keys(args).some(key => !["result_id", "stream", "query", "offset"].includes(key)) ||
      typeof id !== "string" || !/^[a-z0-9-]{16,64}$/i.test(id) ||
      (stream !== "stdout" && stream !== "stderr") ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      (query !== undefined && (typeof query !== "string" || !query || query.length > 256))) return null;
  return { id, stream: stream as keyof CommandStreams, query, offset };
}

/** UTF-16 offsets always refer to the same redacted retained stream.
 * Match literal text, with no regex or shell interpretation. */
export function diagnosticWindow(text: string, request: NonNullable<ReturnType<typeof diagnosticRequest>>,
  partial: boolean, limit: number) {
  const { query, offset, stream } = request;
  const capacity = Math.min(4096, limit) - 160;
  if (capacity < Math.max(8, query?.length ?? 0)) return null;
  const hit = query ? text.indexOf(query, offset) : offset;
  if (hit < 0 || hit >= text.length) return {
    content: ("No match in retained " + stream + (partial ? " (capture has gaps)." : ".")).slice(0, limit),
    excerpt: "",
  };
  let start = Math.max(0, hit - (query ? Math.min(180, Math.floor((capacity - query.length) / 2)) : 0));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  let end = Math.min(start + capacity, text.length);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  const excerpt = text.slice(start, end);
  const header = ["Retained " + stream + " UTF16[" + start + "," + end + ")/" + text.length,
    partial && "capture has gaps (original length unknown)", end < text.length && "next offset=" + end].filter(Boolean).join(", ");
  return { content: header + "\n" + excerpt, excerpt };
}
