import type { Skill } from "./appTypes";
import { loadSkillCatalog, skillReference, type SkillCatalogSnapshot } from "./agentSkills";
import type { ExternalSkillSelection } from "./externalSkillSelections";
import type { ExternalSkillSources } from "./externalSkillSources";
import type { SkillPickerItem } from "./skillPickerInput";

export { filterSkillPickerCandidates, getSkillPickerSession, removeSkillPickerToken, type SkillPickerSession } from "./skillPickerInput";

export interface SkillPickerCandidate extends SkillPickerItem {
  readonly id: string;
  readonly entryPath: string | null;
}

/** Raw admitted entries include manual-only Skills for the user to select.
 * The model's implicit catalog deliberately omits those entries. */
export function buildSkillPickerCandidates(snapshot: SkillCatalogSnapshot): SkillPickerCandidate[] {
  return snapshot.entries.map((entry) => {
    const sourceLabel = entry.isBuiltIn ? "内置技能"
      : entry.source === "panel" ? "自定义规则"
        : entry.source === "package" ? "技能包"
          : entry.source === "workspace" ? "项目技能"
            : entry.platformSource === "codex" ? "Codex"
              : entry.platformSource === "claude" ? "Claude Code"
                : entry.platformSource === "gemini" ? "Gemini / Antigravity" : "本机技能";
    return {
      id: entry.id, name: entry.name, description: entry.description, sourceLabel,
      ...(entry.packageName ? { packageName: entry.packageName } : {}),
      entryPath: entry.entryPath, manualOnly: !entry.allowImplicitInvocation,
      reference: skillReference(snapshot, entry.id),
    };
  });
}

export async function loadSkillPickerCandidates(input: {
  readonly workspace: string;
  readonly skills: readonly Skill[];
  readonly externalSkillSelections: readonly ExternalSkillSelection[];
  readonly externalSkillSources?: ExternalSkillSources;
}): Promise<SkillPickerCandidate[]> {
  const snapshot = await loadSkillCatalog({
    workspace: input.workspace,
    skills: [...input.skills],
    externalSkillSelections: input.externalSkillSelections.map((selection) => ({ ...selection })),
    externalSkillSources: input.externalSkillSources ? { ...input.externalSkillSources } : undefined,
  });
  return buildSkillPickerCandidates(snapshot);
}
