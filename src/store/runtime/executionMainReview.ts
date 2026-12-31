import { MAIN_CONTROL_TOOLS } from "../../lib/mainOperations";
import { buildManagedSkillMarkdown } from "../../lib/mainSelfControl";
import { observeWorktreeVersions } from "../../lib/ipc";
import type { AppState } from "../useAppStore";

/** Kept on the command's stack only. Neither a model argument nor a
 * restored review can manufacture the observed target version. */
export interface MainReviewTarget {
  current: (state: AppState) => boolean;
  skillVersion?: string;
}

export function managedSkillInput(args: Record<string, unknown>) {
  return buildManagedSkillMarkdown({
    name: String(args.name || "").trim(),
    description: String(args.description || "").trim(),
    content: String(args.content || ""),
    manualOnly: args.mode === "manual",
    triggers: Array.isArray(args.triggers)
      ? args.triggers.map(item => typeof item === "string" ? item.trim() : "").filter(Boolean)
      : undefined,
  });
}

export async function captureMainReviewTarget(
  toolName: string, args: Record<string, unknown>, workspace: string, get: () => AppState,
): Promise<MainReviewTarget | undefined> {
  const op = MAIN_CONTROL_TOOLS.get(toolName);
  if (!op && toolName !== "create_skill") return;
  const state = get();
  if (op === "connect_mcp" || op === "disconnect_mcp" || op === "refresh_mcp") {
    const servers = state.mcpServers;
    return { current: live => live.mcpServers === servers };
  }
  if (op === "set_model" || op === "set_reasoning") {
    // A profile id can be reused for a different endpoint while review is open.
    const target = (s: AppState) => args.model_id === "local"
      ? s.config.local : s.config.cloudServers?.find(server => "cloud:" + server.id === args.model_id);
    const original = target(state);
    return { current: live => {
      const latest = target(live);
      return !!original && !!latest && (original === latest || JSON.stringify(original) === JSON.stringify(latest));
    } };
  }
  if (toolName === "create_skill" && args.github_repository != null) {
    const skills = state.skills;
    return { current: live => live.skills === skills };
  }
  if (op === "set_skill" || (toolName === "create_skill" && args.scope === "global")) {
    const target = (s: AppState) => s.skills?.find(skill => op === "set_skill"
      ? skill.id === args.skill_id : skill.name.trim().toLowerCase() === String(args.name).trim().toLowerCase());
    const original = target(state);
    return { current: live => target(live) === original };
  }
  if (toolName !== "create_skill") return;
  const built = managedSkillInput(args);
  if (!built.ok || !workspace) return;
  const path = built.relativePath;
  const version = args.overwrite === true
    ? new Map(await observeWorktreeVersions(workspace, [path])).get(path) : "deleted";
  return { current: () => !!version, skillVersion: version };
}
