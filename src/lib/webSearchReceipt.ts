const DEFAULT_MIN_USEFUL_SNIPPET_CHARS = 60;

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function truncateUnicodeChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join("");
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/**
 * Bound a `web_search` tool response to `maxChars` while ALWAYS returning valid JSON.
 * Reduction order:
 *   1. Drop diagnostic fields (`attempts`, `sourceUrl`, `fallbackReason`, `fallbackProvider`).
 *   2. Shorten result `snippet` values (preserving `url`, `title`, `source`, `matchedProviders`).
 *   3. Drop trailing results and record `omittedResults`.
 *   4. If not even one result fits, return an explicit `budgetExceeded: true` envelope.
 */
export function boundWebSearchToolResult(output: unknown, maxChars: number): string {
  const limit = Math.max(1, Math.floor(Number(maxChars) || 12_000));
  const full = typeof output === "string" ? output : JSON.stringify(output ?? null);
  if (full.length <= limit) return full;

  const data = parseRecord(output);
  if (!data || !Array.isArray(data.results)) {
    const note = "Web search receipt exceeded the context budget and could not be serialized as structured results.";
    const fallback = JSON.stringify({
      error: "budget_exceeded",
      truncated: true,
      budgetExceeded: true,
      note,
    });
    return fallback.length <= limit ? fallback : JSON.stringify({ truncated: true, budgetExceeded: true });
  }

  const rawResults = data.results.filter(
    (item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
  const originalTruncated = data.truncated === true;
  const base: Record<string, unknown> = {
    query: typeof data.query === "string" ? data.query : "",
    provider: typeof data.provider === "string" ? data.provider : "",
    ...(data.partial === true ? { partial: true } : {}),
  };

  const compactItem = (item: Record<string, unknown>, snippetLimit: number): Record<string, unknown> => {
    const snippet = typeof item.snippet === "string" ? item.snippet : "";
    const out: Record<string, unknown> = {
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      snippet: snippet.length > snippetLimit ? truncateUnicodeChars(snippet, snippetLimit) : snippet,
      source: typeof item.source === "string" ? item.source : "",
    };
    if (Array.isArray(item.matchedProviders) && item.matchedProviders.length > 0) {
      out.matchedProviders = item.matchedProviders.filter((v): v is string => typeof v === "string");
    }
    return out;
  };

  // Step 1: Drop diagnostic metadata only (keep full items)
  const stripped = JSON.stringify({
    ...base,
    results: rawResults.map((item) => compactItem(item, 1_000_000)),
    truncated: originalTruncated,
  });
  if (stripped.length <= limit) return stripped;

  // Step 2: Shrink snippets progressively across all results
  for (const snippetLimit of [280, 180, 100, DEFAULT_MIN_USEFUL_SNIPPET_CHARS, 0]) {
    const shrunk = JSON.stringify({
      ...base,
      results: rawResults.map((item) => compactItem(item, snippetLimit)),
      truncated: true,
    });
    if (shrunk.length <= limit) return shrunk;
  }

  // Step 3: Drop trailing whole results while keeping URL + title + source + matchedProviders
  const selected = rawResults.map((item) => compactItem(item, DEFAULT_MIN_USEFUL_SNIPPET_CHARS));
  while (selected.length > 0) {
    const candidate = JSON.stringify({
      ...base,
      results: selected,
      omittedResults: rawResults.length - selected.length,
      truncated: true,
    });
    if (candidate.length <= limit) return candidate;
    selected.pop();
  }

  // Step 3b: Try keeping at least one result with empty snippet
  if (rawResults.length > 0) {
    const singleNoSnippet = JSON.stringify({
      ...base,
      results: [compactItem(rawResults[0]!, 0)],
      omittedResults: rawResults.length - 1,
      truncated: true,
    });
    if (singleNoSnippet.length <= limit) return singleNoSnippet;
  }

  // Step 4: Explicitly report budget shortfall
  const gap = JSON.stringify({
    ...base,
    results: [],
    omittedResults: rawResults.length,
    truncated: true,
    budgetExceeded: true,
    note: "No search result fits the available read budget.",
  });
  if (gap.length <= limit) return gap;
  return JSON.stringify({
    results: [],
    omittedResults: rawResults.length,
    truncated: true,
    budgetExceeded: true,
  });
}

/**
 * Bound a `web_fetch` tool response to `maxChars` while ALWAYS returning valid JSON.
 */
export function boundWebFetchToolResult(output: unknown, maxChars: number): string {
  const limit = Math.max(1, Math.floor(Number(maxChars) || 12_000));
  const full = typeof output === "string" ? output : JSON.stringify(output ?? null);
  if (full.length <= limit) return full;

  const data = parseRecord(output);
  if (!data || typeof data.content !== "string") {
    const fallback = JSON.stringify({
      error: "budget_exceeded",
      truncated: true,
      budgetExceeded: true,
      note: "Web fetch receipt exceeded the context budget.",
    });
    return fallback.length <= limit ? fallback : JSON.stringify({ truncated: true, budgetExceeded: true });
  }

  const original = data.content;
  const envelope = (end: number, extra: Record<string, unknown> = {}) => {
    const slice = original.slice(0, end);
    return JSON.stringify({
      url: typeof data.url === "string" ? data.url : "",
      finalUrl: typeof data.finalUrl === "string" ? data.finalUrl : (typeof data.final_url === "string" ? data.final_url : ""),
      title: typeof data.title === "string" ? data.title : "",
      content: slice,
      contentType: typeof data.contentType === "string" ? data.contentType : "",
      charCount: typeof data.charCount === "number" ? data.charCount : original.length,
      truncated: true,
      source: typeof data.source === "string" ? data.source : "web",
      ...(data.retrieval ? { retrieval: data.retrieval } : {}),
      ...extra,
    });
  };

  if (envelope(0).length > limit) {
    const minimal = JSON.stringify({
      url: typeof data.url === "string" ? data.url : "",
      finalUrl: typeof data.finalUrl === "string" ? data.finalUrl : "",
      content: "",
      truncated: true,
      budgetExceeded: true,
    });
    return minimal.length <= limit ? minimal : JSON.stringify({ truncated: true, budgetExceeded: true });
  }

  let low = 0;
  let high = Math.min(original.length, limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (envelope(mid).length <= limit) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/.test(original[low - 1]!) && /[\uDC00-\uDFFF]/.test(original[low] || "")) {
    low -= 1;
  }
  return envelope(low);
}
