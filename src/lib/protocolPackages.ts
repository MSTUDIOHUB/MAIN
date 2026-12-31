import type { Skill, SkillInvocationMode } from "./appTypes";

export interface ProtocolPackageLike {
  active?: boolean;
  type?: string;
  packagePath?: string | null;
  entryPoint?: string | null;
  workspaceScope?: string | null;
  name?: string;
  packageStorage?: { kind: string; packageId?: string } | null;
}

export function globalProtocolPackageId(pkg: ProtocolPackageLike): string | null {
  const storage = pkg.packageStorage;
  return pkg.active && pkg.type === "package" && storage?.kind === "global" &&
    typeof storage.packageId === "string" && /^[a-f0-9]{64}$/.test(storage.packageId)
    ? storage.packageId : null;
}

/** No roots, schemes, traversal or fuzzy basename resolution for resources. */
export function isSafeGlobalSkillRelativePath(value: string): boolean {
  return !!value && !/^[\\/]|^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) &&
    !value.includes("\\") && !value.includes("\0") &&
    value.split("/").every((part) => !!part && part !== "." && part !== "..");
}

/** The package switch and author rules always apply, including after an update. */
export function resolvePackageSkillMode(
  skill: Pick<Skill, "active" | "allowImplicitInvocation" | "packageEntryModes">,
  entryPoint: string,
  authorAllowsAuto: boolean,
): SkillInvocationMode {
  const mode = skill.packageEntryModes?.[entryPoint];
  if (!skill.active || mode === "disabled") return "disabled";
  if (!authorAllowsAuto || mode === "manual") return "manual";
  return mode === "auto" || skill.allowImplicitInvocation !== false ? "auto" : "manual";
}

/** Keep only decisions that still belong to this registration's entry paths. */
export function normalizePackageEntryModes(
  value: unknown, entryPoints?: readonly string[],
): Skill["packageEntryModes"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const allowed = entryPoints && new Set(entryPoints);
  const modes: Record<string, SkillInvocationMode> = {};
  for (const [path, mode] of Object.entries(value)) {
    if ((!allowed || allowed.has(path)) && isSafeGlobalSkillRelativePath(path) &&
      (mode === "auto" || mode === "manual" || mode === "disabled")) modes[path] = mode;
  }
  return Object.keys(modes).length ? modes : undefined;
}

function normalizeSlashPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+/g, "/").trim();
}

function trimPathEdges(value: string, trimLeadingSlash = false): string {
  let normalized = normalizeSlashPath(value);
  if (trimLeadingSlash && !isAbsoluteFilePath(normalized)) {
    normalized = normalized.replace(/^\/+/, "");
  }
  return normalized.replace(/\/+$/, "");
}

function isAbsoluteFilePath(value: string): boolean {
  return /^\/|^[a-zA-Z]:[\\/]/.test(value);
}

function hasUnsafePathSegment(value: string): boolean {
  return normalizeSlashPath(value)
    .split("/")
    .some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\0"));
}

export function isSafeProtocolPackagePath(
  packagePath: string,
  entryPoint: string,
): boolean {
  const root = trimPathEdges(packagePath || "");
  const entry = trimPathEdges(entryPoint || "SKILL.md", true);
  if (!root || !entry || isAbsoluteFilePath(root) || isAbsoluteFilePath(entry)) {
    return false;
  }
  if (!root.startsWith(".protocols/") || hasUnsafePathSegment(root) || hasUnsafePathSegment(entry)) {
    return false;
  }
  return true;
}

function normalizeWorkspaceScope(value: string | null | undefined): string {
  return normalizeSlashPath(value || "").replace(/\/+$/, "");
}

export function isProtocolPackageApplicableToWorkspace(
  pkg: Pick<ProtocolPackageLike, "active" | "type" | "packagePath" | "entryPoint" | "workspaceScope" | "packageStorage">,
  workspace: string,
): boolean {
  if (!pkg.active || pkg.type !== "package" || !pkg.packagePath) return false;
  if (pkg.packageStorage != null) return false;

  const workspaceScope = normalizeWorkspaceScope(pkg.workspaceScope);
  if (workspaceScope) {
    return workspaceScope === normalizeWorkspaceScope(workspace) &&
      isSafeProtocolPackagePath(
        pkg.packagePath,
        pkg.entryPoint || "SKILL.md",
      );
  }

  // A legacy package without an installation workspace has no trustworthy
  // authority boundary. Keep the record visible in UI, but fail closed until
  // the user reinstalls it into an explicit workspace.
  return false;
}

export function getApplicableProtocolPackagesForWorkspace<T extends ProtocolPackageLike>(
  skills: T[],
  workspace: string,
): T[] {
  return skills.filter((skill) => isProtocolPackageApplicableToWorkspace(skill, workspace));
}

export function getProtocolPackageEntryPath(pkg: Pick<ProtocolPackageLike, "packagePath" | "entryPoint">): string {
  const entry = trimPathEdges(pkg.entryPoint || "SKILL.md", true);
  const root = trimPathEdges(pkg.packagePath || "");

  if (!isSafeProtocolPackagePath(root, entry)) {
    throw new Error("Invalid protocol package path: entry must stay within .protocols/.");
  }

  if (!entry) return root;
  if (!root || isAbsoluteFilePath(entry)) return entry;
  if (entry === root || entry.startsWith(`${root}/`)) return entry;
  return `${root}/${entry}`;
}

export function resolveProtocolPackageReadPath(
  requestedPath: string,
  skills: ProtocolPackageLike[],
  workspace: string,
): string {
  const normalizedPath = normalizeSlashPath(requestedPath || "");
  if (!normalizedPath) return normalizedPath;
  if (isAbsoluteFilePath(normalizedPath)) return normalizedPath;

  const matches = getApplicableProtocolPackagesForWorkspace(skills, workspace)
    .map((skill) => {
      const entry = trimPathEdges(skill.entryPoint || "SKILL.md", true);
      const entryPath = getProtocolPackageEntryPath(skill);
      const entryBase = entry.split("/").pop() || entry;
      return { entry, entryBase, entryPath };
    })
    .filter(({ entry, entryBase, entryPath }) =>
      normalizedPath === entryPath ||
      normalizedPath === entry ||
      normalizedPath === entryBase,
    );

  if (matches.length !== 1) return normalizedPath;
  return matches[0].entryPath;
}
