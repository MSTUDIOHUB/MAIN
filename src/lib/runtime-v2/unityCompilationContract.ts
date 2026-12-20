import { normalizeValidationWorkspaceCwd, unityValidationInvocations } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import { isRuntimeV2EditorDiagnosticRepair, type RuntimeV2PipelineConsoleSample } from "./editorConsoleEvidence";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";

export const UNITY_COMPILE_PROJECT_TOOL = "unity_compile_project";
export const UNITY_BASELINE_CHECK_KIND = "csharp_baseline";
export type UnityEditorCheckKind = "csharp" | "shader_import";

/** The workspace-scoped observations available at check time. These are
 * routing facts, never evidence that compilation or a test ran. */
export interface UnityEditorAvailability {
  readonly mcp?: "bound" | "not_connected" | "not_bound" | "timeout";
  readonly officialMcp?: "disabled" | "bound" | "not_connected" | "not_bound" | "unavailable" | "timeout";
  readonly cli?: "connected" | "not_probed" | "not_connected" | "not_bound" | "unavailable" | "console_unavailable" | "timeout" | "inconclusive";
}

export interface UnityCompilationResult {
  readonly status: "passed" | "failed" | "unavailable" | "deferred_closed" | "not_unity_project" | "project_fragment";
  readonly availability?: UnityEditorAvailability;
  readonly source?: "unity_cli" | "unity_editor_batch" | "unity_mcp" | "dotnet_roslyn";
  readonly sdkVersion?: string;
  readonly assemblies?: readonly string[];
  /** A generated assembly depends on a package absent from a readable lock. */
  readonly missingPackage?: { readonly assembly: string; readonly package: string; readonly reference: string };
  readonly addedSources?: readonly string[];
  readonly editor?: "connected" | "closed";
  readonly editorPid?: number | null;
  readonly editorInstanceId?: string;
  readonly editorVersion?: string;
  readonly batchAttempts?: number;
  readonly batchExitCode?: number;
  readonly projectRoot?: string;
  readonly kind?: UnityEditorCheckKind;
  readonly targets?: readonly { readonly path: string; readonly version: string | null }[];
  readonly importedPaths?: readonly string[];
  readonly message?: string;
  readonly errorCount?: number;
  readonly diagnostics?: readonly {
    readonly file: string | null;
    readonly version?: string;
    readonly origin?: "preexisting" | "new" | "unknown";
    readonly line: number;
    readonly column: number;
    readonly code: string;
    readonly message: string;
  }[];
  readonly postCompileConsole?: RuntimeV2PipelineConsoleSample;
  readonly playMode?: {
    readonly status: "discovered" | "unavailable";
    readonly suites: readonly { readonly filter: string; readonly cases: readonly string[] }[];
  };
}

export function unityCompilationTarget(path: string, workspace: string): string | null {
  const relative = normalizeValidationWorkspaceCwd(path, workspace);
  if (!relative || !/\.(?:cs|asmdef|asmref)$/i.test(relative)) return null;
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(workspace);
  const assets = windows ? /(?:^|\/)(?:assets|packages)\//i : /(?:^|\/)(?:Assets|Packages)\//;
  return assets.test(relative) ? relative : null;
}

export function unityCheckTargetInProject(path: string, projectRoot: string = "."): boolean {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  return path.startsWith(prefix) && /^(?:Assets|Packages)\//i.test(path.slice(prefix.length));
}

export function runtimeV2RequiresUnityCompilerEvidence(aggregate: TurnAggregateV1): boolean {
  const requiredPlanChecks = aggregate.workPlan?.status === "approved"
    ? aggregate.sealedWorkPlan?.draft.validations.filter(check => check.required) ?? []
    : [];
  const directChecks = deriveRuntimeV2ExecutionContract(aggregate)?.validations ?? [];
  return isRuntimeV2EditorDiagnosticRepair(aggregate) || [...requiredPlanChecks, ...directChecks].some(check =>
    check.kind === "finite_command" && unityValidationInvocations(check.command || "").length > 0);
}
