export function parseBrowserValidationRecord(result: string): Record<string, unknown> | null {
  const raw = String(result || "").trim();
  if (!raw) return null;
  const candidates = [raw];
  const marker = "BROWSER_VALIDATION_FAILED:";
  const markerIndex = raw.lastIndexOf(marker);
  if (markerIndex >= 0) {
    const payloadStart = raw.indexOf("\n", markerIndex + marker.length);
    if (payloadStart >= 0) candidates.unshift(raw.slice(payloadStart + 1).trim());
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Reused validation feedback may contain guidance before the structured
      // BROWSER_VALIDATION_FAILED payload. Try every bounded candidate.
    }
  }
  return null;
}
