import type { SkillCatalogSnapshot } from "../../lib/agentSkills";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";

export interface RunContinuityEntry {
  readonly workspace: string;
  readonly skillCatalog?: SkillCatalogSnapshot | null;
  readonly runtimeContextBudget?: RuntimeContextBudget | null;
  readonly localModelKey?: string | null;
}

const MAX_RUN_CONTINUITY_ENTRIES = 16;
const entries = new Map<string, RunContinuityEntry>();

export function rememberRunContinuity(
  runId: string,
  patch: Partial<RunContinuityEntry> & { readonly workspace: string },
): void {
  const key = String(runId || "").trim();
  if (!key) return;
  const previous = entries.get(key);
  const next: RunContinuityEntry =
    previous && previous.workspace === patch.workspace
      ? {
          workspace: patch.workspace,
          skillCatalog: patch.skillCatalog !== undefined ? patch.skillCatalog : previous.skillCatalog,
          runtimeContextBudget: patch.runtimeContextBudget !== undefined ? patch.runtimeContextBudget : previous.runtimeContextBudget,
          localModelKey: patch.localModelKey !== undefined ? patch.localModelKey : previous.localModelKey,
        }
      : {
          workspace: patch.workspace,
          ...(patch.skillCatalog !== undefined ? { skillCatalog: patch.skillCatalog } : {}),
          ...(patch.runtimeContextBudget !== undefined ? { runtimeContextBudget: patch.runtimeContextBudget } : {}),
          ...(patch.localModelKey !== undefined ? { localModelKey: patch.localModelKey } : {}),
        };
  if (entries.has(key)) entries.delete(key);
  entries.set(key, next);
  while (entries.size > MAX_RUN_CONTINUITY_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function getRunContinuity(runId: string): RunContinuityEntry | undefined {
  const key = String(runId || "").trim();
  if (!key) return undefined;
  return entries.get(key);
}

export function clearRunContinuity(runId?: string): void {
  if (runId === undefined) {
    entries.clear();
    return;
  }
  const key = String(runId || "").trim();
  if (key) entries.delete(key);
}
