import type { Skill } from "../../lib/appTypes";
import { globalSkillPackageId } from "../../lib/globalSkillPackages";
import { normalizeGithubSkillSource } from "../../lib/githubSkillSource";
import { fetchAndInstallGithubSkillPackage, discoverPersonalAgentSkills, writeFile, writeFileCreateNew } from "../../lib/ipc";
import { publishSkillDiscovery } from "../../lib/skillDiscoveryEvents";
import { isExternalSkillSourceEnabled } from "../../lib/externalSkillSources";
import { resolveExternalSkillMode } from "../../lib/externalSkillSelections";
import { resolveSessionWorkspaceKey } from "../../lib/sessionTypes";
import { captureSessionCaller, managedCaller, staleCaller } from "../managedSessionControl";
import type { RuntimeV2Command } from "../../lib/runtime-v2/contracts";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { captureMainReviewTarget, managedSkillInput, type MainReviewTarget } from "./executionMainReview";

export async function handleCreateSkill(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
  command?: RuntimeV2Command,
  review?: MainReviewTarget,
): Promise<Record<string, unknown>> {
  const name = String(args.name || "").trim();
  const description = String(args.description || "").trim();
  const scope = args.scope === "global" ? "global" : "workspace";
  const mode = args.mode === "manual" ? "manual" : "auto";
  const overwrite = args.overwrite === true;

  const state = ports.get();
  const workspace = String(ports.context.runWorkspace || "").trim();

  const key = ports.context.runSessionKey;
  const current = command ? captureSessionCaller(ports.get, resolveSessionWorkspaceKey(workspace), {
    callerRun: command.run, callerSessionKey: key, callerEpoch: command.run.sessionEpoch, signal,
  }) : () => !signal.aborted;
  if (!current()) return staleCaller();
  if (command && managedCaller(state, key, command.run.turnId)) {
    return { ok: false, errorCode: "MANAGED_CHILD", message: "A delegated task cannot install host skills." };
  }
  const reviewed = review ?? await captureMainReviewTarget("create_skill", args, workspace, ports.get);
  if (!current()) return staleCaller();
  if (reviewed && !reviewed.current(ports.get())) {
    return { ok: false, errorCode: "REVIEW_TARGET_CHANGED", message: "Review the current skill before writing." };
  }
  if (args.github_repository != null || args.github_branch != null) {
    const repository = typeof args.github_repository === "string" && args.github_repository.trim();
    if (scope !== "global" || !repository || overwrite || args.content || args.mode === "auto" ||
        (args.github_branch != null && typeof args.github_branch !== "string")) {
      return { ok: false, errorCode: "INVALID_GITHUB_SKILL", message: "For a public GitHub package pass only scope=global, github_repository and optional github_branch. Existing policies are preserved." };
    }
    // The native installer confines the host and archive, verifies the complete
    // payload, and caches bytes only. Registration is the separately owned effect.
    const meta = await fetchAndInstallGithubSkillPackage(repository, String(args.github_branch || "").trim() || undefined);
    if (!current()) return staleCaller();
    if (!reviewed?.current(ports.get())) return { ok: false, errorCode: "REVIEW_TARGET_CHANGED" };
    const source = normalizeGithubSkillSource(meta.githubSource);
    if (!source || !/^[a-f0-9]{64}$/.test(meta.packageId) || !meta.entryPoints.includes(meta.entryPoint) ||
        !meta.entryPoints.every(path => meta.files.includes(path))) {
      return { ok: false, errorCode: "GITHUB_SKILL_UNVERIFIED" };
    }
    const existing = state.skills.find((skill: Skill) => globalSkillPackageId(skill) === meta.packageId);
    if (!existing && state.skills.some((skill: Skill) =>
      skill.githubSource?.repository.toLowerCase() === source.repository.toLowerCase() && skill.githubSource.branch === source.branch)) {
      return { ok: false, errorCode: "SKILL_UPDATE_REQUIRES_REVIEW", message: "Review the updated version in the Skills panel." };
    }
    state.addSkill({
      name: source.repository.split("/")[1], desc: source.repository, content: "", type: "package",
      packageStorage: { kind: "global", packageId: meta.packageId }, githubSource: source,
      entryPoint: meta.entryPoint, entryPoints: meta.entryPoints, allowImplicitInvocation: false,
    });
    const installed = ports.get().skills.find((skill: Skill) => globalSkillPackageId(skill) === meta.packageId);
    if (!installed) return { ok: false, errorCode: "SKILL_REGISTRATION_FAILED" };
    return { ok: true, name: installed.name, scope, registered: true, active: installed.active,
      mode: installed.allowImplicitInvocation ? "auto" : "manual", repository: source.repository, branch: source.branch,
      reused: !!existing, entryCount: meta.entryPoints.length, entries: meta.entryPoints.slice(0, 32),
      message: installed.active ? "Available in MAIN from the next turn." : "Already installed and disabled. Enable it separately." };
  }
  const built = managedSkillInput(args);
  if (!built.ok) return { ok: false, errorCode: built.errorCode, message: built.message };
  if (scope === "global") {
    const existing = (Array.isArray(state?.skills) ? state.skills : []).find(
      (skill: { id?: string; name?: string; type?: string; isBuiltIn?: boolean }) =>
        skill?.type !== "package" &&
        !skill?.isBuiltIn &&
        String(skill?.name || "").trim().toLowerCase() === name.toLowerCase(),
    );
    if (existing && !overwrite) {
      return {
        ok: false,
        errorCode: "SKILL_ALREADY_EXISTS",
        message: `Global skill ${JSON.stringify(name)} already exists. Pass overwrite=true to replace it.`,
      };
    }
    if (existing) {
      state.updateSkill(existing.id, {
        name,
        desc: description,
        content: built.markdown,
        active: true,
        allowImplicitInvocation: mode === "auto",
      });
    } else {
      state.addSkill({
        name,
        desc: description,
        content: built.markdown,
        type: "instruction",
        allowImplicitInvocation: mode === "auto",
      });
    }
    const installed = ports.get().skills?.find((s: { id: string; name: string; active: boolean; desc: string }) =>
      s.name === name && s.active && s.desc === description && (!existing || s.id === existing.id));
    if (!installed) return { ok: false, errorCode: "SKILL_REGISTRATION_FAILED" };
    await state.refreshInstructionAndHookState?.([], { workspace, projectToUi: true }).catch(() => null);
    return {
      ok: true,
      scope: "global",
      name,
      slug: built.slug,
      mode,
      overwritten: Boolean(existing),
      active: true,
    };
  }

  if (!workspace) {
    return {
      ok: false,
      errorCode: "WORKSPACE_REQUIRED",
      message: "Creating a workspace skill requires an open workspace, or pass scope='global'.",
    };
  }

  signal.throwIfAborted();
  const version = reviewed?.skillVersion;
  if (!version) return { ok: false, errorCode: "SKILL_TARGET_UNVERIFIED" };
  const existed = version !== "deleted";
  try {
    if (existed && overwrite) await writeFile(built.relativePath, built.markdown, workspace, version);
    else await writeFileCreateNew(built.relativePath, built.markdown, workspace);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    if (message.startsWith("CREATE_NEW_TARGET_EXISTS:")) {
      return { ok: false, errorCode: "SKILL_ALREADY_EXISTS", message: "The skill already exists. Review a versioned overwrite first." };
    }
    throw error;
  }
  if (!current()) return { ...staleCaller(), written: true };
  const canonicalEntryPath = workspace.replace(/\\/g, "/").replace(/\/+$/, "") + "/" + built.relativePath;
  const sources = ports.get().externalSkillSources;
  const enabled = isExternalSkillSourceEnabled(sources, "codex");
  if (enabled) {
    const discovered = await discoverPersonalAgentSkills(workspace, ["codex"]).catch(() => []);
    if (!current()) return { ...staleCaller(), written: true };
    const matched = discovered.some(entry => !entry.pathUnavailable && entry.scope === "workspace" &&
      entry.entryPath.replace(/\\/g, "/") === canonicalEntryPath && entry.content === built.markdown);
    if (!matched || sources !== ports.get().externalSkillSources) {
      return { ok: false, written: true, active: false, relativePath: built.relativePath,
        errorCode: "SKILL_DISCOVERY_UNCONFIRMED", message: "The file was written. Refresh discovery before retrying." };
    }
  }
  state.setExternalSkillSelection({ entryPath: canonicalEntryPath, workspaceScope: workspace, mode });
  const registered = resolveExternalSkillMode(ports.get().externalSkillSelections, canonicalEntryPath, workspace) === mode;
  if (!registered) return { ok: false, written: true, active: false, errorCode: "SKILL_REGISTRATION_FAILED" };
  publishSkillDiscovery({ workspace, sources });
  const warning = enabled ? undefined
    : "The file was written and registered. The Codex/Agents external skill source toggle is currently disabled.";

  await state.refreshInstructionAndHookState?.([], { workspace, projectToUi: true }).catch(() => null);

  return {
    ok: true,
    scope: "workspace",
    name,
    slug: built.slug,
    relativePath: built.relativePath,
    entryPath: canonicalEntryPath,
    mode,
    overwritten: existed,
    written: true, registered, active: enabled,
    ...(warning ? { warning } : {}),
  };
}
