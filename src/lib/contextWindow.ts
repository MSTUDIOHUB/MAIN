const EXPLICIT_CONTEXT_ERROR_PATTERNS = [
  /CONTEXT_LENGTH_EXCEEDED/i,
  /context_length_exceeded/i,
  /maximum context length/i,
  /max(?:imum)? context window/i,
  /prompt too long/i,
  /context too (?:large|long)/i,
  /prefill memory guard/i,
  /token limit(?: exceeded)?/i,
  /number of tokens to keep.*context length/i,
];

export function isExplicitContextWindowError(message: string): boolean {
  const text = String(message || "");
  if (!text.trim()) return false;
  if (/empty completion/i.test(text)) return false;
  return EXPLICIT_CONTEXT_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}
