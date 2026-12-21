import { resolveWorkspaceMutationRequests } from "../workspaceMutationTools";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2EvidenceReference } from "./contracts";
import { runtimeV2EditorDiagnosticScope } from "./editorConsoleEvidence";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { runtimeV2RequiresUnityCompilerEvidence, unityCheckTargetInProject, unityCompilationTarget, UNITY_COMPILE_PROJECT_TOOL, type UnityCompilationResult } from "./unityCompilationContract";
import { comparableMutationVersion, runtimeV2DeliveredWorkspacePaths, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";

// A successful import can clear pending targets without regenerating the IDE
// project graph. Keep using the Editor while the Run changes that graph.
const isCSharpSource = (path: string) => /\.cs$/i.test(path);

// Mirror the native project's input roots. Only generated projects next to
// the Unity descriptor are read; a nested, independent .csproj is not one.
// A literal DLL HintPath may instead point anywhere within this project.
export function csharpProjectInputChanged(
  { target, previousVersion, version }: Pick<RuntimeV2EvidenceReference, "target" | "previousVersion" | "version">,
  workspace: string, projectRoot: string, blockedSources?: readonly string[], missingPackage = false,
): boolean {
  const path = normalizeValidationWorkspaceCwd(target, workspace);
  const root = normalizeValidationWorkspaceCwd(projectRoot, workspace);
  if (!path || path === "." || !root) return true;
  if (root !== "." && !path.startsWith(root + "/")) return false;
  const local = root === "." ? path : path.slice(root.length + 1);
  if (blockedSources && isCSharpSource(local) && unityCheckTargetInProject(path, root)) {
    // The affected build still includes the package-dependent target.
    // Adding scripts cannot restore a package absent from the project lock.
    if (missingPackage) return !/^sha256-[a-f0-9]{64}$/.test(comparableMutationVersion(version) || "");
    // A different directory can have its own asmdef/asmref, package or
    // predefined Editor assembly. Adding/removing sources changes ownership
    // and local DLL resolution even within an existing source directory.
    const directory = (source: string) => source.slice(0, source.lastIndexOf("/"));
    return comparableMutationVersion(version) === "deleted" || comparableMutationVersion(previousVersion) === "deleted" ||
      !blockedSources.some(source => directory(source) === directory(path));
  }
  return /^[^/]+\.(?:csproj|slnx)$/i.test(local) || /\.dll$/i.test(local) ||
    /^(?:Assets|Packages)\/.+\.(?:asmdef|asmref)(?:\.meta)?$/i.test(local) ||
    /^(?:Packages\/(?:manifest|packages-lock)|Library\/PackageManager\/projectResolution)\.json$/i.test(local) ||
    /^(?:Packages|Library\/PackageCache)\/[^/]+\/package\.json$/i.test(local);
}

// Only a scoped native prerequisite failure is independent of the checked
// bytes. A compiler verdict, timeout or invalid receipt must never carry over.
export function missingCSharpPrerequisite(result?: UnityCompilationResult) {
  return result?.source === "dotnet_roslyn" && result.status === "unavailable" && result.kind === "csharp" &&
    typeof result.projectRoot === "string" && !!result.projectRoot &&
    /^DOTNET_(?:REFERENCE|PROJECT|SDK)_UNAVAILABLE:/.test(result.message ?? "");
}

export function scopedMissingPackage(result: UnityCompilationResult, targets: readonly string[]) {
  const gap = result.missingPackage;
  return !!gap && missingCSharpPrerequisite(result) && result.message?.startsWith("DOTNET_REFERENCE_UNAVAILABLE:") &&
    typeof gap.assembly === "string" && !!gap.assembly && typeof gap.package === "string" && !!gap.package &&
    typeof gap.reference === "string" && !!gap.reference && Array.isArray(result.targets) && !!result.targets.length &&
    result.targets.every(item => typeof item?.path === "string" && targets.includes(item.path) && unityCheckTargetInProject(item.path, result.projectRoot) &&
      isCSharpSource(item.path) && typeof item.version === "string" && /^sha256-[a-f0-9]{64}$/.test(item.version));
}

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
function csharpBaselineObservation(state: TurnAggregateV1) {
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
    if (result?.source === "dotnet_roslyn" && result.kind === "csharp") {
      return { sequence: event.sequence, result, targets: command.command.payload.targets };
    }
  } catch { /* A damaged observation cannot establish the origin of an error. */ }
}

export function csharpBaselineReceipt(state: TurnAggregateV1) {
  const baseline = csharpBaselineObservation(state);
  if (baseline && (baseline.result.status === "passed" || baseline.result.status === "failed")) {
    return { sequence: baseline.sequence, result: baseline.result };
  }
}

export function csharpBaselinePrerequisite(state: TurnAggregateV1) {
  const baseline = csharpBaselineObservation(state);
  const targets = baseline?.targets;
  if (baseline && missingCSharpPrerequisite(baseline.result) && Array.isArray(targets) && targets.length &&
      targets.every(path => typeof path === "string" && isCSharpSource(path) &&
        unityCheckTargetInProject(path, baseline.result.projectRoot))) {
    return { sequence: baseline.sequence, result: baseline.result, targets };
  }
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
  // Availability can accompany a static check. Evidence from an Editor
  // process, a batch invocation or a Console sample cannot come from Roslyn.
  if (!targets.every(isCSharpSource) || result.source !== "dotnet_roslyn" || result.kind !== "csharp" ||
      result.editor || result.editorPid != null || result.editorInstanceId || result.postCompileConsole || result.playMode ||
      result.batchAttempts != null || result.batchExitCode != null ||
      typeof result.sdkVersion !== "string" || !result.sdkVersion.trim() ||
      !Array.isArray(result.assemblies) || !result.assemblies.length ||
      !result.assemblies.every(item => typeof item === "string" && item.trim()) ||
      typeof result.projectRoot !== "string" || !result.projectRoot || !Array.isArray(result.targets) || result.targets.length !== targets.length ||
      !targets.every(path => unityCheckTargetInProject(path, result.projectRoot) && result.targets!.some(item =>
        item?.path === path && (item.version === null || typeof item.version === "string" && /^sha256-[a-f0-9]{64}$/.test(item.version)) &&
        (!(path in expected) || expected[path] === item.version)))) return false;
  if (result.status === "passed") return result.errorCount === 0 &&
    (result.diagnostics === undefined || Array.isArray(result.diagnostics) && !result.diagnostics.length);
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
