import { sha256Hex } from "./sha256";

export interface PlanSourceObservation {
  observationRef: string;
  path: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  excerptHash: string;
  versionToken: string;
  requestSignature: string;
}

const MAX_SOURCE_OBSERVATION_CHARS = 16_000;
const MAX_SOURCE_OBSERVATIONS = 4;

function normalizedSource(value: string): string {
  return String(value || "").replace(/\r\n?/g, "\n");
}

export function buildPlanSourceObservationRef(input: {
  path: string;
  startLine: number;
  endLine: number;
  excerptHash: string;
  versionToken: string;
  requestSignature: string;
}): string {
  return `source-observation-sha256-${sha256Hex(JSON.stringify({
    path: String(input.path || "").replace(/\\/g, "/"),
    startLine: Math.floor(Number(input.startLine) || 0),
    endLine: Math.floor(Number(input.endLine) || 0),
    excerptHash: String(input.excerptHash || ""),
    versionToken: String(input.versionToken || ""),
    requestSignature: String(input.requestSignature || ""),
  }))}`;
}

export function normalizePlanSourceObservations(
  values: unknown,
): PlanSourceObservation[] {
  if (!Array.isArray(values)) return [];
  const result: PlanSourceObservation[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    const path = String(item.path || "").trim();
    const excerpt = normalizedSource(String(item.excerpt || ""));
    const startLine = Math.floor(Number(item.startLine));
    const endLine = Math.floor(Number(item.endLine));
    const excerptHash = String(item.excerptHash || "").trim();
    const versionToken = String(item.versionToken || "").trim();
    const requestSignature = String(item.requestSignature || "").trim();
    const observationRef = String(item.observationRef || "").trim();
    const computedHash = `source-sha256-${sha256Hex(excerpt)}`;
    const computedRef = buildPlanSourceObservationRef({
      path,
      startLine,
      endLine,
      excerptHash,
      versionToken,
      requestSignature,
    });
    if (
      !path || !excerpt.trim() || excerpt.length > MAX_SOURCE_OBSERVATION_CHARS ||
      startLine <= 0 || endLine < startLine ||
      endLine - startLine + 1 !== excerpt.split("\n").length ||
      excerptHash !== computedHash ||
      !versionToken || versionToken === "unknown-version" ||
      !requestSignature || requestSignature === "unknown-request" ||
      observationRef !== computedRef
    ) continue;
    const identity = `${path}:${startLine}-${endLine}:${excerptHash}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push({
      observationRef,
      path,
      startLine,
      endLine,
      excerpt,
      excerptHash,
      versionToken,
      requestSignature,
    });
    if (result.length >= MAX_SOURCE_OBSERVATIONS) break;
  }
  return result;
}
