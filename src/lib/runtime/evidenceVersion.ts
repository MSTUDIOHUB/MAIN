import { sha256Hex } from "../sha256";

function canonicalEvidencePayload(value: unknown): string {
  if (typeof value === "string") {
    return value.replace(/\r\n?/g, "\n");
  }
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value ?? "");
  }
}

/**
 * A deterministic, presentation-independent version for one observed tool
 * result. Display truncation must never change the approval authority.
 */
export function runtimeV2EvidenceVersion(value: unknown): string {
  return `sha256-${sha256Hex(canonicalEvidencePayload(value))}`;
}

/**
 * A deterministic digest for a non-file-content tool observation (such as a
 * search result, directory listing, outline, or unverified window). Prefixing
 * with `obs:` prevents callers from mistaking it for a disk file version via
 * `isRuntimeV2FileVersion`, while preserving novelty/deduplication fingerprints.
 */
export function runtimeV2ObservationDigest(value: unknown): string {
  return `obs:${runtimeV2EvidenceVersion(value)}`;
}
