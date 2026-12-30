import { readFileWindow } from "../../lib/ipc";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd,
  type CommandValidationScope as CommandScope } from "../../lib/validationContract";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import type { RuntimeV2Command, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime-v2";
import { runtimeV2ToolApprovalCapability, runtimeV2ToolCapabilityRestriction } from "./executionAuthorizationContext";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { packageCompiler, packageScript, packageScriptScope } from "../../lib/packageScriptScope";
export { packageScriptScope } from "../../lib/packageScriptScope";

export async function observeCommandScope(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    authority: RuntimeV2ExecutionValidationAuthority | undefined): Promise<CommandScope | undefined> {
  if (command.kind !== "execute_validation" || command.payload.toolName !== "run_command" ||
      authority?.kind !== "direct_execute" || authority.contractSlot || !authority.targetPaths.length) return;
  const args = command.payload.arguments as Record<string, unknown>;
  const text = String(args.command || "");
  const { segments } = analyzeValidationCommand(text);
  const needsManifest = segments.some(s => s.role === "validator" && packageScript(s.command));
  if (!needsManifest && !segments.some(s => packageCompiler.test(s.command))) return;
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
