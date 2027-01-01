import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { scheduledCommandsByKey } from "./executionContract";
import { normalizeRuntimeV2FileIdentity } from "./fileIdentity";
import { runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";

/** The PNG-only readback check is available exclusively for direct native
 * exports. Any other change still needs the normal project validators. */
export function nativeImageExports(state: TurnAggregateV1) {
  const requirement = state.objective.completionRequirement;
  if (!state.run || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      requirement?.kind !== "workspace_change" || requirement.conditionalTargets || requirement.documentTargets ||
      requirement.requireUnityEditor || requirement.editorDiagnostics || requirement.waitForEditorVerification ||
      requirement.repairCompilation || state.objective.desktopValidationRequested) return;
  const requirements = state.objective.acceptanceEvidenceRequirements;
  if (!requirements?.includes("image") || requirements.some(r => r && r !== "image")) return;
  const commands = scheduledCommandsByKey(state);
  const files = new Map<string, { version: string }>();
  for (const receipt of runtimeV2WorkspaceChangeReceipts(state)) {
    if (receipt.type !== "tool.completed" || receipt.effectKind !== "workspace_change" ||
        !isSameCanonicalRunIdentity(receipt.run, state.run.identity) || receipt.presentation?.toolName !== "save_image") return;
    const command = commands.get(receipt.idempotencyKey);
    if (command?.kind !== "execute_tool" || command.payload.toolName !== "save_image" ||
        !isSameCanonicalRunIdentity(command.run, receipt.run)) return;
    const { path } = command.payload.arguments as { path?: unknown } ?? {};
    const writes = receipt.evidence.filter(item => item.kind === "mutation");
    const item = writes[0];
    if (writes.length !== 1 || item.previousVersion !== "deleted" || !item.version ||
        !/^sha256-[0-9a-f]{64}$/.test(item.version) || path !== item.target || !/\.png$/i.test(item.target)) return;
    const target = normalizeRuntimeV2FileIdentity(item.target, state.turn.workspaceKey);
    if (!target || files.has(target)) return;
    files.set(target, { version: item.version });
  }
  return files.size ? files : undefined;
}
