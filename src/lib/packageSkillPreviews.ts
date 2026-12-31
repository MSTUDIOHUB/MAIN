import type { Skill, SkillInvocationMode } from "./appTypes";
import { isExternalSkillImplicitAllowed, MAX_SKILL_BODY_CHARS, parseSkillDocument } from "./agentSkills";
import { loadGlobalSkillPackageCatalog, readFile } from "./ipc";
import { getProtocolPackageEntryPath, isProtocolPackageApplicableToWorkspace, isSafeGlobalSkillRelativePath } from "./protocolPackages";
import { globalSkillPackageId } from "./globalSkillPackages";

export interface PackageSkillPreview {
  entryPoint: string;
  name: string;
  description: string;
  authorAllowsAuto: boolean;
  warning?: boolean;
  unavailable?: boolean;
}

export async function readPackagePreviews(
  skill: Pick<Skill, "name" | "packagePath" | "packageStorage" | "entryPoints" | "entryPoint">,
  workspace: string,
): Promise<PackageSkillPreview[]> {
  const { packagePath, packageStorage: storage, entryPoints, entryPoint, name } = skill;
  const batch = storage ? await loadGlobalSkillPackageCatalog(storage.packageId).catch(() => null) : null;
  const catalog = batch && batch.meta.packageId === storage?.packageId ? batch : null;
  const documents = new Map(catalog?.documents.map((document) => [document.relativePath, document.content]));
  const files = new Set(catalog?.meta.files);
  const paths = catalog?.meta.entryPoints?.length ? catalog.meta.entryPoints : entryPoints;
  const entries = new Set(paths?.length ? paths : [entryPoint || "SKILL.md"]);
  return Promise.all([...entries].map(async (entry) => {
    const fallback = entry.replace(/\\/g, "/").split("/").slice(-2, -1)[0] || name;
    try {
      if (storage && (!isSafeGlobalSkillRelativePath(entry) || !files.has(entry))) throw new Error("Invalid Skill entry");
      const path = storage ? entry : getProtocolPackageEntryPath({ packagePath, entryPoint: entry });
      const content = storage ? documents.get(path) : await readFile(path, workspace);
      if (!content?.trim() || content.length > MAX_SKILL_BODY_CHARS) throw new Error("Skill document unavailable");
      const configPath = path.slice(0, path.lastIndexOf("/") + 1) + "agents/openai.yaml";
      const config = storage ? (files.has(configPath) ? documents.get(configPath) : undefined)
        : await readFile(configPath, workspace).catch(() => null);
      if (files.has(configPath) && config == null) throw new Error("Skill policy unavailable");
      const parsed = parseSkillDocument(content, name || fallback, "");
      return {
        entryPoint: entry, name: parsed.name.slice(0, 128), description: parsed.description.slice(0, 1024),
        authorAllowsAuto: isExternalSkillImplicitAllowed(config, parsed), warning: parsed.warnings.length > 0,
      };
    } catch {
      return { entryPoint: entry, name: fallback, description: "", authorAllowsAuto: false, unavailable: true };
    }
  }));
}

export function canReadPackageSkills(skill: Skill, workspace: string) {
  return skill.type === "package" && (!!globalSkillPackageId(skill) ||
    isProtocolPackageApplicableToWorkspace({ ...skill, active: true }, workspace));
}

export function packageSkillModePatch(skill: Skill, entry: PackageSkillPreview, mode: SkillInvocationMode | null) {
  if (!skill.active || entry.unavailable || (mode === "auto" && !entry.authorAllowsAuto) ||
    (mode !== null && mode !== "auto" && mode !== "manual" && mode !== "disabled")) {
    throw new Error("无法设置此技能的调用方式");
  }
  const modes = { ...skill.packageEntryModes };
  if (mode === null) delete modes[entry.entryPoint];
  else modes[entry.entryPoint] = mode;
  return { packageEntryModes: Object.keys(modes).length ? modes : undefined };
}

export function briefSkillDescription(description: string): string {
  if (description.length <= 256) return description;
  const text = description.slice(0, 256);
  const sentence = text.match(/^.{40,}[。！？]|^.{40,}[.!?](?=\s)/su);
  if (sentence) return sentence[0];
  const end = text.lastIndexOf(" ");
  return (end >= 210 ? text.slice(0, end) : text).trimEnd() + "…";
}
