import { normalizeValidationWorkspaceCwd } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";

/** Only an unambiguous, single, workspace-relative directory in an explicit
 * edit restriction. Do not interpret arbitrary mentions, examples or lists.
 * The caller supplies current user prose without fenced or quoted passages. */
export function explicitWriteDirectory(prose: string): string | undefined {
  const roots = new Set<string>();
  for (const clause of prose.split(/[。！？；;\n]|\.(?=\s|$)/u)) {
    if (/^(?:if\b|for example\b|e\.g\.|例如|比如|如果|假设)/i.test(clause.trim())) continue;
    const text = clause.trim().split(/[，,]/u).at(-1)?.trim() ?? "";
    const match = /^(?:请\s*)?(?:只|仅)(?:能|允许|可)?\s*(?:改|修改|编辑|更新)\s*(\S+?)\s*(?:目录)?下(?:面)?的\s*(?:[\w#+.-]+(?:\s*(?:代码|文件|源码|脚本))?|代码|文件|源码|脚本)$/u.exec(text)
      ?? /^(?:please\s+)?only\s+(?:modify|edit|change|update)\s+(?:files|code|scripts)\s+(?:under|inside|in)\s+(\S+)$/i.exec(text);
    if (!match) continue;
    // "only change code in production" does not name a literal folder.
    if (/\bin\s+\S+$/i.test(text) && !/[\/`\\]/.test(match[1])) continue;
    const path = match[1].replace(/^`([^`]+)`$/, "$1").replace(/\\/g, "/");
    if (!/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\/?$/u.test(path)) return;
    const root = normalizeValidationWorkspaceCwd(path);
    if (!root || root === ".") return;
    roots.add(root);
  }
  if (roots.size === 1) return [...roots][0];
}

/** A user restriction only narrows writes. It supplies no authorization,
 * version, or filesystem containment guarantee of its own. */
export function userWriteDirectoryRejection(state: TurnAggregateV1, paths: readonly string[]): string | null {
  const requirement = state.objective?.completionRequirement;
  if (state.strategy !== "execute" || requirement?.kind !== "workspace_change" || !requirement.writeDirectory) return null;
  const workspace = state.turn.workspaceKey;
  const root = normalizeValidationWorkspaceCwd(requirement.writeDirectory, workspace);
  if (root && root !== "." && paths.length && paths.every(path =>
    normalizeValidationWorkspaceCwd(path, workspace)?.startsWith(root + "/"))) return null;
  return `User restricted file edits to ${requirement.writeDirectory}/. Keep all writes, including temporary files, in scope. An unavailable check does not broaden this scope.`;
}
