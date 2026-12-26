import { discoverPersonalAgentSkills, writeFile, writeFileCreateNew } from "../../lib/ipc";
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
  const built = managedSkillInput(args);
  if (!built.ok) {
    return { ok: false, errorCode: built.errorCode, message: built.message };
  }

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
