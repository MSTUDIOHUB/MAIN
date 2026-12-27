import { readFileWindow } from "../../lib/ipc";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { analyzeValidationCommand, checkedSourceFiles, normalizeValidationWorkspaceCwd, optionalPackageScript,
  type CommandValidationScope as CommandScope } from "../../lib/validationContract";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import type { RuntimeV2Command, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime-v2";
import { runtimeV2ToolApprovalCapability, runtimeV2ToolCapabilityRestriction } from "./executionAuthorizationContext";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
const compiler = /^(?:npx\s+)?(?:vue-)?tsc\b/;
function packageScript(command: string) {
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
      if (!files && compiler.test(command) && !/\.[cm]?tsx?$/i.test(local) &&
          !(/\s--(?:allowJs|checkJs)\b/.test(command) && /\.[cm]?jsx?$/i.test(local))) continue;
      covered.add(target);
    }
  }
  return { targets: [...covered], ...(covered.size < targets.length ? { reason: reason ?? "unrelated_targets" } : {}) };
}

export async function observeCommandScope(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    authority: RuntimeV2ExecutionValidationAuthority | undefined): Promise<CommandScope | undefined> {
  if (command.kind !== "execute_validation" || command.payload.toolName !== "run_command" ||
      authority?.kind !== "direct_execute" || authority.contractSlot || !authority.targetPaths.length) return;
  const args = command.payload.arguments as Record<string, unknown>;
  const text = String(args.command || "");
  const { segments } = analyzeValidationCommand(text);
  const needsManifest = segments.some(s => s.role === "validator" && packageScript(s.command));
  if (!needsManifest && !segments.some(s => compiler.test(s.command))) return;
  const workspace = ports.context.runWorkspace;
  const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace);
  if (!workspace || !cwd || segments.some(s => /^cd\s/.test(s.command))) return { targets: [], reason: "unverified_script" };
  const unavailable = packageScriptScope(text, {}, cwd, workspace, authority.targetPaths);
  if (!needsManifest || runtimeV2ToolCapabilityRestriction(ports, "read_file") ||
      runtimeV2ToolApprovalCapability(ports, "read_file")) return unavailable;
  const path = cwd === "." ? "package.json" : cwd + "/package.json";
  try {
    const file = await readFileWindow(path, workspace, 1, undefined, 2000, 64000, 0);
    if (!file || file.truncated || !sameRuntimeV2File(path, file.path, workspace) ||
        !/^sha256-[a-f0-9]{64}$/.test(file.contentVersion)) return unavailable;
    const scripts = JSON.parse(file.content)?.scripts;
    if (!scripts || typeof scripts !== "object") return unavailable;
    return { ...packageScriptScope(text, scripts, cwd, workspace, authority.targetPaths), manifestVersion: file.contentVersion };
  } catch {
    return unavailable;
  }
}
