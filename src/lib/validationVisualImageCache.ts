import { readWorkspaceImage } from "./ipc";
import { validationImageDigest } from "./validationVisual";

export type ValidationImageLoadResult =
  | { readonly status: "ready"; readonly dataUrl: string }
  | { readonly status: "missing" };

const MAX_CACHED_IMAGES = 12;
const resolvedCache = new Map<string, ValidationImageLoadResult>();
const inflightReads = new Map<string, Promise<ValidationImageLoadResult>>();

function cacheKey(workspace: string, screenshotPath: string, digest?: string): string {
  return JSON.stringify([workspace, screenshotPath, digest]);
}

function storeResult(key: string, value: ValidationImageLoadResult) {
  resolvedCache.delete(key);
  resolvedCache.set(key, value);
  while (resolvedCache.size > MAX_CACHED_IMAGES) {
    const oldest = resolvedCache.keys().next().value;
    if (!oldest) break;
    resolvedCache.delete(oldest);
  }
}

export function peekCachedValidationImage(
  workspace: string | null | undefined,
  screenshotPath: string | null | undefined,
  digest?: string,
): ValidationImageLoadResult | undefined {
  if (!workspace || !screenshotPath) return undefined;
  const key = cacheKey(workspace, screenshotPath, digest);
  const existing = resolvedCache.get(key);
  if (!existing) return undefined;
  resolvedCache.delete(key);
  resolvedCache.set(key, existing);
  return existing;
}

/**
 * Lazily load a full-resolution validation screenshot from disk into a bounded
 * process-local LRU cache. Never persists pixels and degrades cleanly to
 * `{ status: "missing" }` if temporary validation files were cleared.
 */
export function loadValidationWorkspaceImage(
  workspace: string | null | undefined,
  screenshotPath: string | null | undefined,
  digest?: string,
): Promise<ValidationImageLoadResult> {
  if (!workspace || !screenshotPath) {
    return Promise.resolve({ status: "missing" });
  }
  const key = cacheKey(workspace, screenshotPath, digest);
  const cached = peekCachedValidationImage(workspace, screenshotPath, digest);
  if (cached) return Promise.resolve(cached);
  const inflight = inflightReads.get(key);
  if (inflight) return inflight;

  const promise = readWorkspaceImage(screenshotPath, workspace)
    .then((dataUrl): ValidationImageLoadResult => {
      // A later validation may have overwritten this path. Fall back to the
      // saved thumbnail rather than presenting new pixels as earlier evidence.
      if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/") &&
          (!digest || validationImageDigest(dataUrl) === digest)) {
        const result: ValidationImageLoadResult = { status: "ready", dataUrl };
        storeResult(key, result);
        return result;
      }
      const missing: ValidationImageLoadResult = { status: "missing" };
      storeResult(key, missing);
      return missing;
    })
    .catch((): ValidationImageLoadResult => {
      const missing: ValidationImageLoadResult = { status: "missing" };
      storeResult(key, missing);
      return missing;
    })
    .finally(() => {
      inflightReads.delete(key);
    });

  inflightReads.set(key, promise);
  return promise;
}
