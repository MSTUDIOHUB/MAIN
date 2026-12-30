import { analyzeValidationCommand, checkedSourceFiles, normalizeValidationWorkspaceCwd, optionalPackageScript,
  type CommandValidationScope as CommandScope } from "./validationContract";
import { sameRuntimeV2File } from "./runtime-v2/fileIdentity";

export const packageCompiler = /^(?:npx\s+)?(?:vue-)?tsc\b/;
export function packageScript(command: string) {
  if (/[;&|\n\r]/.test(command) || optionalPackageScript(command)) return;
  return /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(\w[\w.:-]*)(?:\s|$)/.exec(command)?.[1];
}

/** Resolve simple aliases without executing or copying project script bodies
 * into the ledger. A wrapper can narrow a verdict, never upgrade one. */
export function packageScriptScope(text: string, scripts: Record<string, unknown>, cwd: string, workspace: string,
    targets: readonly string[]): CommandScope {
  const { segments } = analyzeValidationCommand(text);
  const covered = new Set<string>();
  let reason: CommandScope["reason"];
  const prefix = cwd === "." ? "" : cwd + "/";
  for (const segment of segments) {
    if (segment.role !== "validator") continue;
    const seen = new Set<string>();
    let command = segment.command;
    while (true) {
      const alias = packageScript(command);
      if (!alias) break;
      const body = scripts[alias];
      if (seen.has(alias) || typeof body !== "string" || !body.trim()) {
        command = "";
        break;
      }
      seen.add(alias);
      command = body.trim();
    }
    // Package managers put local binaries on PATH. Classify them using
    // the same validator grammar, without running or rewriting any script.
    const check = analyzeValidationCommand(command.replace(/^(?=(?:tsc|vitest|jest|playwright|cypress)\b)/, "npx "));
    if (optionalPackageScript(command) || check.segments.some(item => optionalPackageScript(item.command)) && !check.spec) {
      reason = "optional_script";
      continue;
    }
    if (check.spec?.kind !== "finite_command" ||
        check.spec.segments.some(s => s.role === "validator" && packageScript(s.command)) ||
        segment.capability === "test" &&
          !check.spec.segments.some(s => s.capability === "test" || s.capability === "inline_assertion")) {
      reason = "unverified_script";
      continue;
    }
    const files = checkedSourceFiles(command, cwd, workspace);
    for (const target of targets) {
      const local = normalizeValidationWorkspaceCwd(target, workspace);
      if (!local || !local.startsWith(prefix)) continue;
      if (files && !files.some(file => sameRuntimeV2File(file, local, workspace))) continue;
      if (!files && packageCompiler.test(command) && !/\.[cm]?tsx?$/i.test(local) &&
          !(/\s--(?:allowJs|checkJs)\b/.test(command) && /\.[cm]?jsx?$/i.test(local))) continue;
      covered.add(target);
    }
  }
  return { targets: [...covered], ...(covered.size < targets.length ? { reason: reason ?? "unrelated_targets" } : {}) };
}
