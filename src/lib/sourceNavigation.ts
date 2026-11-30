export type SourceReadIntent = "auto" | "source" | "symbol";

/** Evaluate the caller's arguments before the runtime adds a window budget. */
export function sourceReadIntent(args: Readonly<Record<string, unknown>>): SourceReadIntent {
  if (args.__raw === true || args.view === "source") return "source";
  const hasRange = [args.start_line, args.end_line, args.start_char].some((value) => value != null);
  const resumesSymbol = args.end_line == null &&
    (args.start_line == null) !== (args.start_char == null) &&
    typeof args.expected_version === "string" && !!args.expected_version.trim();
  if (typeof args.symbol === "string" && args.symbol.trim() && (!hasRange || resumesSymbol)) return "symbol";
  if (hasRange) return "source";
  return args.max_lines != null || args.max_chars != null ? "source" : "auto";
}

export interface SourceNavigationSymbol {
  readonly name: string;
  readonly qualifiedName: string;
  readonly signature: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly selector?: string;
}

export interface SourceNavigationResult {
  readonly type: "workspace.source_navigation";
  readonly path: string;
  readonly reason: string;
  readonly contentVersion?: string | null;
  readonly totalLines?: number | null;
  readonly symbols?: readonly SourceNavigationSymbol[];
  readonly overview?: string;
  readonly truncated?: boolean;
  readonly windowChars?: number;
}

export function isSourceNavigationResult(value: unknown): value is SourceNavigationResult {
  return !!value && typeof value === "object" &&
    (value as { type?: unknown }).type === "workspace.source_navigation";
}

export function parseSourceNavigationReceipt(text: string | null | undefined): SourceNavigationResult | null {
  if (!text?.startsWith('{"type":"workspace.source_navigation"')) return null;
  try {
    const result: unknown = JSON.parse(text);
    return isSourceNavigationResult(result) ? result : null;
  } catch {
    return null;
  }
}

export function formatSourceNavigationForModel(result: SourceNavigationResult, maxChars: number): string {
  const { overview, symbols, ...original } = result;
  const metadata = { ...original, windowChars: maxChars };
  const hint = overview !== undefined
    ? "Use read_file with a symbol or explicit lines to inspect the relevant source."
    : "Navigation only. Use read_file with a symbol selector and expected_version, or specify lines. Use view:source to start paging original text.";
  const outline = { ...metadata, hint, truncated: Boolean(result.truncated) };
  const formatted = JSON.stringify(result.overview !== undefined
    ? { ...outline, overview }
    : { ...outline, symbols });
  if (formatted.length <= maxChars) return formatted;

  const limited = { ...metadata, truncated: true };
  if (symbols?.length) {
    for (let count = symbols.length - 1; count > 0; count -= 1) {
      const response = JSON.stringify({ ...limited, hint, symbols: symbols.slice(0, count) });
      if (response.length <= maxChars) return response;
    }
  }
  if (overview) {
    const lines = overview.split("\n");
    while (lines.length > 0) {
      lines.pop();
      const response = JSON.stringify({ ...limited, hint, overview: lines.join("\n") });
      if (response.length <= maxChars) return response;
    }
  }
  const response = JSON.stringify(limited);
  if (response.length <= maxChars) return response;
  return "Navigation result exceeds this read share.".slice(0, maxChars);
}
