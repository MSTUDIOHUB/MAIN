import type { PlanDocumentRef } from "./planDocuments";
import { parseSessionRuntimeKey } from "./sessionTypes";

export type PlanFileAvailability = {
  readonly cleanupGenerations: ReadonlyMap<string, number>;
  readonly pendingScopes: ReadonlySet<string>;
  readonly removedDocuments: ReadonlySet<string>;
  readonly missingRevisions: ReadonlySet<string>;
  readonly unavailablePreviews: ReadonlySet<string>;
  readonly clearedLegacyAt: ReadonlyMap<string, number>;
};

export function createPlanFileAvailability(): PlanFileAvailability {
  return {
    cleanupGenerations: new Map(),
    pendingScopes: new Set(),
    removedDocuments: new Set(),
    missingRevisions: new Set(),
    unavailablePreviews: new Set(),
    clearedLegacyAt: new Map(),
  };
}

export function planCleanupScope(sessionKey: string | null | undefined): string | null {
  const owner = parseSessionRuntimeKey(sessionKey);
  return owner ? owner.currentWorkspace || sessionKey! : null;
}

export function planFileKey(scope: string | null, documentId: string): string {
  return JSON.stringify([scope, documentId]);
}

export function planFileRevisionKey(reference: PlanDocumentRef): string {
  const { owner, documentId, revision, contentHash } = reference;
  return JSON.stringify([owner.sessionKey, owner.sessionEpoch, owner.turnId, documentId, revision, contentHash]);
}

export function planPreviewKey(sessionKey: string, sessionEpoch: string, turnId: string): string {
  return JSON.stringify([sessionKey, sessionEpoch, turnId]);
}

export function isPlanDocumentAvailable(availability: PlanFileAvailability, reference?: PlanDocumentRef | null): boolean {
  if (reference?.kind !== "plan") return true;
  const scope = planCleanupScope(reference.owner?.sessionKey);
  return !!scope && !availability.removedDocuments.has(planFileKey(scope, reference.documentId)) &&
    !availability.missingRevisions.has(planFileRevisionKey(reference));
}

export function isPlanPreviewAvailable(availability: PlanFileAvailability, sessionKey: string | null | undefined, sessionEpoch: string | null | undefined, turnId: string | null | undefined): boolean {
  return !sessionKey || !sessionEpoch || !turnId || !availability.unavailablePreviews.has(planPreviewKey(sessionKey, sessionEpoch, turnId));
}

export function isPlanCleanupPending(availability: PlanFileAvailability, sessionKey: string | null | undefined): boolean {
  const scope = planCleanupScope(sessionKey);
  return scope !== null && availability.pendingScopes.has(scope);
}
