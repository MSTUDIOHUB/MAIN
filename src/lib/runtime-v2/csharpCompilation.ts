import { resolveWorkspaceMutationRequests } from "../workspaceMutationTools";
import type { TurnAggregateV1 } from "./aggregate";
import { runtimeV2EditorDiagnosticScope } from "./editorConsoleEvidence";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { runtimeV2RequiresUnityCompilerEvidence, unityCheckTargetInProject, unityCompilationTarget, UNITY_COMPILE_PROJECT_TOOL, type UnityCompilationResult } from "./unityCompilationContract";
import { runtimeV2DeliveredWorkspacePaths, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";

// A successful import can clear pending targets without regenerating the IDE
// project graph. Keep using the Editor while the Run changes that graph.
const isCSharpSource = (path: string) => /\.cs$/i.test(path);

export function useStaticCSharpCompiler(state: TurnAggregateV1, targets: readonly string[] = []): boolean {
  if (!targets.every(isCSharpSource) || runtimeV2DeliveredWorkspacePaths(state).some(path =>
    !isCSharpSource(path) && unityCompilationTarget(path, state.turn.workspaceKey))) return false;
  const requirement = state.objective.completionRequirement;
  if (requirement?.kind === "workspace_change") {
    if (requirement.avoidUnityEditor) return true;
    if (requirement.requireUnityEditor || requirement.waitForEditorVerification || requirement.editorDiagnostics) return false;
  }
  if (runtimeV2EditorDiagnosticScope(state)?.editorPid) return false;
  if (state.workPlan?.status === "approved" && (runtimeV2RequiresUnityCompilerEvidence(state) ||
      state.sealedWorkPlan?.draft.steps.some(step => step.operation !== "preserve" &&
        step.targets.some(path => /\.(?:asmdef|asmref)$/i.test(path))))) return false;
  return !deriveRuntimeV2ExecutionContract(state)?.validations.some(item => item.kind === "unity_playmode");
}

// Baselines are observations only. They never validate a later mutation and
// must come from this run, before its first write, including after a resume.
export function csharpBaselineReceipt(state: TurnAggregateV1) {
  const runId = state.run?.identity.runId;
  const firstWrite = runtimeV2WorkspaceChangeReceipts(state)[0]?.sequence ?? Infinity;
  const command = state.events.find(event => event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.kind === "execute_tool" && event.command.payload.toolName === UNITY_COMPILE_PROJECT_TOOL &&
    event.command.payload.runtimeOwnedCSharpBaseline === true);
  if (command?.type !== "command.scheduled") return;
  const event = state.events.find(event => event.type === "tool.completed" && event.run.runId === runId &&
    event.idempotencyKey === command.command.idempotencyKey && event.receiptOrigin !== "replayed" &&
    event.sequence > command.sequence && event.sequence < firstWrite);
  if (event?.type !== "tool.completed" || !event.modelContent || event.status !== "succeeded") return;
  try {
    const result = JSON.parse(event.modelContent) as UnityCompilationResult;
    if (result?.source === "dotnet_roslyn" && result.kind === "csharp" &&
        (result.status === "passed" || result.status === "failed")) return { sequence: event.sequence, result };
  } catch { /* A damaged observation cannot establish the origin of an error. */ }
}

export function nextCSharpBaseline(state: TurnAggregateV1, unityProject: boolean) {
  const requirement = state.objective.completionRequirement;
  if (!state.run || state.strategy !== "execute" || state.workPlan || requirement?.kind !== "workspace_change" ||
      runtimeV2WorkspaceChangeReceipts(state).length ||
      state.events.some(event => event.type === "command.scheduled" && event.run.runId === state.run?.identity.runId &&
        event.command.payload.runtimeOwnedCSharpBaseline === true)) return;
  const first = state.pendingToolCalls[0];
  const targets = first ? resolveWorkspaceMutationRequests(first.name, first.arguments)
    .flatMap(item => {
      const path = item.operation && unityCompilationTarget(item.target, state.turn.workspaceKey);
      return path ? [path] : [];
    }) : [];
  if (!useStaticCSharpCompiler(state, targets) || (!targets.length && !(unityProject && requirement.repairCompilation))) return;
  return { toolName: UNITY_COMPILE_PROJECT_TOOL, runtimeOwnedCSharpBaseline: true, targets: [...new Set(targets)] };
}

export function validCSharpVerdict(
  result: UnityCompilationResult,
  targets: readonly string[],
  expected: Readonly<Record<string, string | null>>,
): boolean {
  if (!targets.every(isCSharpSource) || result.source !== "dotnet_roslyn" || result.kind !== "csharp" || result.editor || !result.sdkVersion?.trim() ||
      !Array.isArray(result.assemblies) || !result.assemblies.length ||
      !result.assemblies.every(item => typeof item === "string" && item.trim()) ||
      !result.projectRoot || !Array.isArray(result.targets) || result.targets.length !== targets.length ||
      !targets.every(path => unityCheckTargetInProject(path, result.projectRoot) && result.targets!.some(item =>
        item.path === path && (item.version === null || /^sha256-[a-f0-9]{64}$/.test(item.version)) &&
        (!(path in expected) || expected[path] === item.version)))) return false;
  if (result.status === "passed") return result.errorCount === 0 && !result.diagnostics?.length;
  return result.status === "failed" && Number.isSafeInteger(result.errorCount) && (result.errorCount ?? 0) > 0 &&
    Array.isArray(result.diagnostics) && result.diagnostics.length > 0 && result.diagnostics.length <= result.errorCount! &&
    result.diagnostics.every(item => typeof item?.code === "string" && typeof item.message === "string");
}

export function withDiagnosticOrigins(result: UnityCompilationResult, baseline?: UnityCompilationResult): UnityCompilationResult {
  if (result.status !== "failed" || !result.diagnostics?.length) return result;
  const comparable = baseline && baseline.sdkVersion === result.sdkVersion && baseline.projectRoot === result.projectRoot &&
    result.assemblies?.every(name => baseline.assemblies?.includes(name)) &&
    (baseline.status === "passed" || baseline.status === "failed" && baseline.errorCount === baseline.diagnostics?.length);
  // Ignore line shifts, consume duplicates once. An incomplete or different
  // compilation does not tell us that an error is new.
  const remaining = [...(baseline?.diagnostics ?? [])];
  return { ...result, diagnostics: result.diagnostics.map(item => {
    if (!comparable || !item.file) return { ...item, origin: "unknown" };
    const index = remaining.findIndex(previous => previous.file === item.file && previous.code === item.code && previous.message === item.message);
    if (index < 0) return { ...item, origin: "new" };
    remaining.splice(index, 1);
    return { ...item, origin: "preexisting" };
  }) };
}
