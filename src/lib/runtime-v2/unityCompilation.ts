import { csharpBaselinePrerequisite, csharpProjectInputChanged, missingCSharpPrerequisite, scopedMissingPackage, useStaticCSharpCompiler, validCSharpVerdict } from "./csharpCompilation";
import { compilerRepairCandidates } from "./compilerRepairScope";
import { canonicalJson } from "../canonicalJson";
import { workspacePathsReferToSameFile } from "../workspacePaths";
import { analyzeValidationCommand, commandContainsShellExecutable, normalizeValidationWorkspaceCwd, unityValidationInvocations } from "../validationContract";
import { isUnityStatusQuery, unityCommandArguments, unityValidationInvocation } from "../unityValidation";
import { FILE_EDIT_TOOL_NAMES, resolveWorkspaceMutationRequests, UNITY_CREATE_SCENE_TOOL } from "../workspaceMutationTools";
import type { TurnAggregateV1 } from "./aggregate";
import { approvedRuntimeV2PlanContinuation } from "./planContinuationBaseline";
import { freshRuntimeV2PipelineConsoleSample, hasRuntimeV2ConsoleSourceRead, runtimeV2EditorDiagnosticScope, isRuntimeV2EditorDiagnosticRepair, sameRuntimeV2ConsoleEditor } from "./editorConsoleEvidence";
import { comparableMutationVersion, deriveRuntimeV2ValidationBoundary, isRuntimeV2FileVersion, isRuntimeV2FileVersionSourceReceipt, runtimeV2DirectExecuteMutationTargets, runtimeV2ValidationBoundaryMatchesCurrent, runtimeV2ValidationHasObservedDrift, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import { pendingTurnTaskTargets } from "./turnTaskReceipt";
import { runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";
import { extractExactReadFileWindow } from "../readFileWindow";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { deriveRuntimeV2PlanExecutionFrontier } from "./planExecution";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES } from "./workspaceReadPolicy";

import { runtimeV2RequiresUnityCompilerEvidence, unityCheckTargetInProject, unityCompilationTarget,
  UNITY_COMPILE_PROJECT_TOOL, UNITY_BASELINE_CHECK_KIND, type UnityCompilationResult, type UnityEditorCheckKind } from "./unityCompilationContract";
export * from "./unityCompilationContract";

// The native Unity Editor check accepts at most this many versioned targets.
const UNITY_EDITOR_CHECK_TARGET_LIMIT = 24;

export function unityCompilerLocation(result: UnityCompilationResult): string {
  const first = result.diagnostics?.[0];
  if (!first || typeof first.file !== "string" || !first.file || !/^[A-Z]+\d+$/.test(first.code)) return "";
  return `${first.file}${first.line > 0 ? `:${first.line}` : ""} · ${first.code}`;
}

export function unityEditorCheckSourceSummary(result: UnityCompilationResult, language: "zh" | "en"): string | undefined {
  if (result.source === "dotnet_roslyn") {
    const zh = language === "zh";
    const label = result.status === "passed" ? (zh ? "静态编译通过" : "static compilation passed")
      : result.status === "failed" ? (zh ? "静态编译失败" : "static compilation failed")
        : zh ? "静态编译不可用" : "static compilation unavailable";
    return [`.NET C# ${label}`, unityCompilerLocation(result)].filter(Boolean).join(" · ");
  }
  if (result.source === "unity_mcp") return language === "zh" ? "Unity MCP 已调用" : "Unity MCP called";
  if (result.source !== "unity_cli" && result.source !== "unity_editor_batch") return;
  const zh = language === "zh";
  const route = result.source === "unity_cli" ? "Unity CLI" : zh ? "Unity 批处理" : "Unity Editor batch mode";
  if (result.status === "passed") return zh ? `${route} 已验证` : `Verified by ${route}`;
  if (result.status === "failed") {
    const label = zh ? `${route} 检查未通过` : `${route} check failed`;
    return [label, unityCompilerLocation(result)].filter(Boolean).join(" · ");
  }
  if (result.status === "unavailable" && result.source === "unity_editor_batch") {
    return [zh ? "Unity 批处理未取得编译结论" : "No Unity batch compile verdict",
      result.batchAttempts && result.batchAttempts > 1 && (zh ? `已尝试 ${result.batchAttempts} 次` : `${result.batchAttempts} attempts`),
      Number.isInteger(result.batchExitCode) && (zh ? `退出码 ${result.batchExitCode}` : `exit ${result.batchExitCode}`),
    ].filter(Boolean).join(" · ");
  }
}

function latestExplicitRecheck(state: TurnAggregateV1): number {
  const requested = new Set<string>();
  let resumed = -1;
  for (const event of state.events) {
    if (!("run" in event) || event.run.runId !== state.run?.identity.runId) continue;
    if (event.type === "run.decision_recorded" && event.choice === "recheck") requested.add(event.requestId);
    if (event.type === "run.resumed" && requested.delete(event.requestId)) resumed = event.sequence;
  }
  return resumed;
}

export function runtimeV2UnityBaselineReceipt(state: TurnAggregateV1, scope: NonNullable<ReturnType<typeof runtimeV2EditorDiagnosticScope>>) {
  if (!scope.editorPid || !state.run) return;
  const runId = state.run.identity.runId;
  const recheckedAfter = latestExplicitRecheck(state);
  const commands = new Map<string, number>();
  for (const event of state.events) {
    if (event.type !== "command.scheduled" || event.run.runId !== runId) continue;
    const { payload } = event.command;
    if (event.command.kind === "execute_tool" && payload.toolName === UNITY_COMPILE_PROJECT_TOOL &&
        payload.runtimeOwnedUnityBaselineCompile === true && payload.editorCheckKind === UNITY_BASELINE_CHECK_KIND &&
        payload.editorPid === scope.editorPid && payload.editorVersion === scope.editorVersion && typeof payload.consoleSequence === "number") {
      commands.set(event.command.idempotencyKey, payload.consoleSequence);
    }
  }
  for (const event of [...state.events].reverse()) {
    if ((event.type !== "tool.completed" && event.type !== "command.completed") || event.run.runId !== runId) continue;
    const consoleSequence = commands.get(event.idempotencyKey);
    if (consoleSequence === undefined || consoleSequence >= event.sequence) continue;
    try {
      const result = event.type === "tool.completed" && event.receiptOrigin !== "replayed" && event.modelContent
        ? JSON.parse(event.modelContent) as UnityCompilationResult | null : null;
      if (result && (result.status === "passed" || result.status === "failed") && result.kind === "csharp" &&
          result.editor === "connected" && result.projectRoot === "." && result.editorPid === scope.editorPid &&
          result.editorVersion === scope.editorVersion) return { sequence: event.sequence, consoleSequence, result };
      if (result?.status === "unavailable" && event.sequence > recheckedAfter) return { sequence: event.sequence, consoleSequence, result };
    } catch { /* An interrupted or malformed result cannot prove current diagnostics. */ }
    return event.sequence > recheckedAfter
      ? { sequence: event.sequence, consoleSequence, result: { status: "unavailable", kind: "csharp" } as UnityCompilationResult }
      : undefined;
  }
}

export interface ApprovedPlanExecutionRepair {
  readonly kind: "compiler_scope" | "playmode_route";
  readonly target: string;
  readonly diagnostic?: string;
}

export function approvedPlanExecutionRepair(aggregate: TurnAggregateV1 | null): ApprovedPlanExecutionRepair | undefined {
  if (!aggregate?.run || aggregate.workPlan?.status !== "approved") return;
  for (let index = aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = aggregate.events[index]!;
    if (event.type === "work_plan.approved") return;
    if ((event.type === "tool.completed" || event.type === "validation.completed") &&
        event.run.runId === aggregate.run.identity.runId && event.approvedPlanRepair) return event.approvedPlanRepair;
  }
}

export function unityShaderImportTarget(path: string, workspace: string): string | null {
  const relative = normalizeValidationWorkspaceCwd(path, workspace);
  return relative && /^(?:Assets|Packages)\/.*\.(?:shader|hlsl|cginc|compute)$/i.test(relative) ? relative : null;
}

export function referencedShaderInclude(owner: string, include: string): string | null {
  if (/^(?:\/|[a-z]:)|[\\\u0000-\u001f]/i.test(include)) return null;
  const segments = /^(?:Assets|Packages)\//.test(include) ? [] : owner.split("/").slice(0, -1);
  for (const part of include.split("/")) {
    if (part === "..") {
      if (segments.length < 2) return null;
      segments.pop();
    } else if (part && part !== ".") segments.push(part);
  }
  return segments.join("/");
}

/** Import exact Shader owners while version-fencing any changed includes.
 * A literal dependency must come from the same source version we verify. */
function shaderImportsCoveringTargets(state: TurnAggregateV1, targets: readonly string[], versions: ReadonlyMap<string, string | null>) {
  const shaders = targets.filter(path => /\.(?:shader|compute)$/i.test(path) && versions.get(path) !== null);
  if (!shaders.length) return;
  if (shaders.length === targets.length) return shaders;
  const commands = scheduledCommandsByKey(state);
  const includes = new Set<string>();
  for (const event of state.events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded" || !event.modelContent ||
        !isRuntimeV2FileVersionSourceReceipt(event, commands)) continue;
    const source = extractExactReadFileWindow(event.modelContent);
    const path = source && normalizeValidationWorkspaceCwd(source.metadata.path, state.turn.workspaceKey);
    const hash = source?.metadata.contentVersion?.replace(/^sha256-/, "");
    if (!source || !path || !hash || !shaders.includes(path) || versions.get(path) !== `sha256-${hash}` ||
        !event.evidence.some(item => item.kind === "source" && item.version?.replace(/^sha256-/, "") === hash &&
          normalizeValidationWorkspaceCwd(item.target, state.turn.workspaceKey) === path)) continue;
    const content = source.content.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of content.matchAll(/^\s*#\s*include(?:_with_pragmas)?\s+["<]([^">\r\n]+)[">]/gm)) {
      const include = referencedShaderInclude(path, match[1]!);
      if (include) includes.add(include);
    }
  }
  return targets.every(path => shaders.includes(path) || versions.get(path) && includes.has(path)) ? shaders : undefined;
}

function unityDescriptorRoot(path: string, workspace: string): string | undefined {
  const relative = normalizeValidationWorkspaceCwd(path, workspace);
  const suffix = /(?:^|\/)projectsettings\/projectversion\.txt$/i;
  if (relative && suffix.test(relative)) return relative.replace(suffix, "") || ".";
}

// The compiler records a confirmed absence as null. A missing or invalid
// version is unknown and must never stand in for that observation.
function compilerTargetVersion(version: string | null) {
  if (!isRuntimeV2FileVersion(version)) return undefined;
  const current = comparableMutationVersion(version);
  return current === "deleted" ? null : current;
}

function computeUnityEditorCheck(aggregate: TurnAggregateV1, kind: UnityEditorCheckKind) {
  const run = aggregate?.run;
  if (!run || (aggregate.strategy !== "execute" &&
      !(aggregate.strategy === "plan" && aggregate.workPlan?.status === "approved"))) return null;
  const workspace = aggregate.turn.workspaceKey;
  const consoleRepair = isRuntimeV2EditorDiagnosticRepair(aggregate);
  const directBuild = kind === "csharp" && aggregate.strategy === "execute" && !aggregate.workPlan;
  const baseline = directBuild ? csharpBaselinePrerequisite(aggregate) : undefined;
  const changes = new Set(runtimeV2WorkspaceChangeReceipts(aggregate));
  const scheduled = scheduledCommandsByKey(aggregate);
  const continuation = approvedRuntimeV2PlanContinuation(aggregate.events);
  let sequence = -1;
  let targets: string[] = [];
  const versions = new Map<string, string | null>();
  const compileCommands = new Map<string, { sequence: number; hasImportTargets: boolean }>();
  let receipt: { boundary: number; sequence: number; result: UnityCompilationResult; hasImportTargets: boolean } | undefined;
  // Presentation only. Identical text can be a partial diagnostic listing.
  const priorOutput = new Set<string>();
  let previousOutput = "";
  let notUnityProjectReceipt: { sequence: number; result: UnityCompilationResult; hasImportTargets: boolean } | undefined;
  let recheckRequestId: string | undefined;
  for (const event of aggregate.events) {
    if (!("run" in event) || event.run.runId !== run.identity.runId) continue;
    if (baseline && event.sequence === baseline.sequence) {
      receipt = { boundary: -1, sequence: baseline.sequence, result: baseline.result, hasImportTargets: false };
    }
    const changed = (event.type === "tool.completed" || event.type === "subagent.completed") && changes.has(event)
      ? event.evidence.filter(item => item.kind === "mutation")
      : event.type === "work_plan.approved" && event.sequence === continuation?.sequence
        ? continuation.continuation.carriedTargets.map(item => ({ target: item.target, version: item.version ?? "deleted" })) : [];
    const descriptorChanges = changed.map(item => unityDescriptorRoot(item.target, workspace)).filter(root => root !== undefined);
    const negativeRoot = notUnityProjectReceipt?.result.projectRoot ?? ".";
    const observedSources = isRuntimeV2FileVersionSourceReceipt(event, scheduled)
      ? event.type === "observation.recorded"
        ? [event.evidence]
        : event.type === "tool.completed" && event.status === "succeeded"
          ? event.evidence
          : []
      : [];
    const discoveredDescriptor = notUnityProjectReceipt && observedSources.some(item =>
      item.kind === "source" && isRuntimeV2FileVersion(item.version) && !item.version?.startsWith("deleted") &&
      unityDescriptorRoot(item.target, workspace) === negativeRoot);
    if (discoveredDescriptor || descriptorChanges.includes(negativeRoot)) notUnityProjectReceipt = undefined;
    // A command or incomplete rollback can change inputs outside the tracked targets.
    // Retire the verdict, keeping the original version checks and edit evidence.
    const command = event.type === "tool.completed" ? scheduled.get(event.idempotencyKey) : undefined;
    let recheck = !!receipt && event.type === "tool.completed" && runtimeV2ToolMayChangeWorkspace(command, event);
    const observed = event.type === "tool.completed" ? runtimeV2ObservedWorkspaceVersions(event) : [];
    if (receipt?.result.source === "dotnet_roslyn" && receipt.result.projectRoot) {
      const projectRoot = receipt.result.projectRoot;
      const blocked = missingCSharpPrerequisite(receipt.result);
      if (blocked) {
        // A nonzero exit or timeout does not rule out an earlier restore.
        // Observed versions cover tracked files only, not all dependencies.
        if (recheck && event.type === "tool.completed" && event.failureReasonCode !== "workspace_rollback_incomplete" &&
            command?.payload.toolName === "run_command" &&
            isUnityStatusQuery((command.payload.arguments as Record<string, unknown> | undefined)?.command)) recheck = false;
        recheck ||= event.type === "guidance.admitted" || event.type === "run.resumed";
      }
      const scope = receipt.sequence === baseline?.sequence ? baseline.targets : targets;
      const packageGap = blocked && scopedMissingPackage(receipt.result, scope);
      recheck ||= [...changed, ...observed].some(item =>
        csharpProjectInputChanged(item, workspace, projectRoot, blocked ? scope : undefined, packageGap));
    }
    for (const item of observed) {
      const path = normalizeValidationWorkspaceCwd(item.target, workspace);
      const version = compilerTargetVersion(item.version);
      if (path && versions.has(path) && version !== undefined && versions.get(path) === compilerTargetVersion(item.previousVersion)) {
        versions.set(path, version);
        recheck = true;
      }
    }
    if (recheck || descriptorChanges.some(root => receipt
      ? (receipt.result.projectRoot ?? ".") === root
      : targets.some(target => unityCheckTargetInProject(target, root))) ||
      discoveredDescriptor && (receipt?.result.projectRoot ?? ".") === negativeRoot) {
      receipt = undefined;
      if (targets.length) sequence = event.sequence;
    }
    const resolveTarget = kind === "csharp" ? unityCompilationTarget : unityShaderImportTarget;
    const affected = changed.flatMap(item => {
      const target = resolveTarget(item.target, workspace);
      if (!target) return [];
      const version = compilerTargetVersion(item.version);
      if (version === undefined) versions.delete(target);
      else versions.set(target, version);
      return [target];
    });
    if (affected.length) {
      // A direct build must attest to earlier delivered versions too. Carry
      // them while a single native project check can still verify the set.
      const batch = [...new Set([...targets, ...affected])];
      const passed = receipt?.boundary === sequence && receipt.result.status === "passed";
      const split = passed && !consoleRepair && receipt?.result.source !== "dotnet_roslyn" &&
        (!directBuild || batch.length > UNITY_EDITOR_CHECK_TARGET_LIMIT || !singleUnityProject(batch));
      sequence = event.sequence;
      targets = split ? [...new Set(affected)] : batch;
    }
    if (event.type === "run.paused" && event.blocker.reasonCode === "unity_editor_verification_pending" &&
        event.blocker.evidenceSequence === receipt?.sequence) recheckRequestId = event.blocker.requestId;
    if (event.type === "run.decision_recorded" && event.requestId === recheckRequestId && event.choice !== "recheck") {
      recheckRequestId = undefined;
    }
    if (event.type === "run.resumed" && event.requestId === recheckRequestId) {
      if (receipt?.boundary === sequence) receipt = undefined;
      recheckRequestId = undefined;
    }
    if (event.type === "command.scheduled" && event.command.kind === "execute_tool" &&
        event.command.payload.toolName === UNITY_COMPILE_PROJECT_TOOL && event.command.payload.runtimeOwnedUnityCompile === true &&
        (event.command.payload.editorCheckKind ?? "csharp") === kind) {
      compileCommands.set(event.command.idempotencyKey, { sequence: Number(event.command.payload.mutationSequence),
        hasImportTargets: Array.isArray(event.command.payload.shaderImportTargets) });
    }
    if (event.type !== "tool.completed" && event.type !== "command.completed") continue;
    const boundary = compileCommands.get(event.idempotencyKey);
    if (boundary?.sequence !== sequence) continue;
    let result: UnityCompilationResult = { status: "unavailable", kind, message: "The Unity Editor check did not return a verified verdict." };
    if (event.type === "tool.completed" && event.modelContent) {
      try {
        const parsed = JSON.parse(event.modelContent) as UnityCompilationResult | null;
        if (parsed?.status) result = parsed;
      } catch { /* Invalid receipt remains unavailable. */ }
    }
    const previous = receipt?.result;
    if (result.status === "failed" && previous?.status === "failed" &&
        result.source && result.source === previous.source && result.projectRoot && result.projectRoot === previous.projectRoot &&
        result.editorVersion && result.editorVersion === previous.editorVersion && result.editorPid === previous.editorPid &&
        result.editorInstanceId === previous.editorInstanceId && result.editor === previous.editor) {
      previousOutput = unityCompilationMessage(previous);
      if (previousOutput) priorOutput.add(previousOutput);
    } else {
      previousOutput = "";
      priorOutput.clear();
    }
    receipt = { boundary: boundary.sequence, sequence: event.sequence, result, hasImportTargets: boundary.hasImportTargets };
    if (result.status === "not_unity_project" || result.status === "project_fragment") {
      notUnityProjectReceipt = {
        sequence: event.sequence,
        result,
        hasImportTargets: boundary.hasImportTargets,
      };
    }
  }
  if (sequence < 0) return null;
  const consoleScope = runtimeV2EditorDiagnosticScope(aggregate);
  if (consoleScope?.editorPid && receipt && (receipt.result.status === "passed" || receipt.result.status === "failed") &&
      (receipt.result.editorPid !== consoleScope.editorPid || receipt.result.editorVersion !== consoleScope.editorVersion)) receipt = undefined;
  if (consoleScope?.editorPid && receipt && (receipt.result.status === "unavailable" || receipt.result.status === "deferred_closed") &&
      aggregate.events.some(event => event.type === "tool.completed" && event.sequence > receipt!.sequence &&
        event.run.runId === run.identity.runId && event.editorConsole === consoleScope)) receipt = undefined;
  const diagnosticTargets = consoleScope?.diagnostics.flatMap(item => item.kind === kind && item.path ? [item.path] : []) || [];
  targets = [...new Set([...targets, ...diagnosticTargets])];
  if (consoleRepair && kind === "shader_import") {
    for (const evidence of [...aggregate.evidence].reverse()) {
      const path = evidence.kind === "source" && unityShaderImportTarget(evidence.target, workspace);
      if (path && diagnosticTargets.includes(path) && !versions.has(path) && /^(?:sha256-)?[a-f0-9]{64}$/.test(evidence.version || "")) {
        const version = evidence.version!;
        versions.set(path, version.startsWith("sha256-") ? version : `sha256-${version}`);
      }
    }
  }
  const expectedVersions = Object.fromEntries([...versions].filter(([target]) => targets.includes(target)));
  const importTargets = kind === "shader_import" ? shaderImportsCoveringTargets(aggregate, targets, versions) : undefined;
  if (importTargets && receipt?.result.status === "unavailable" && !receipt.hasImportTargets &&
      receipt.result.message?.startsWith("UNITY_SHADER_INCLUDE_OWNER_UNVERIFIED:")) receipt = undefined;
  if (consoleRepair && receipt?.result.status === "passed" && targets.some(path =>
    !receipt?.result.targets?.some(item => item.path === path))) receipt = undefined;
  if (receipt?.boundary === sequence && receipt.result.source === "dotnet_roslyn" &&
      (receipt.result.status === "passed" || receipt.result.status === "failed") &&
      (!useStaticCSharpCompiler(aggregate) || !validCSharpVerdict(receipt.result, targets, expectedVersions) ||
        targets.some(path => !(path in expectedVersions)))) {
    receipt = { ...receipt, result: { status: "unavailable", source: "dotnet_roslyn", kind,
      message: "DOTNET_INVALID_RECEIPT: invalid compiler scope or version." } };
  }
  const effectiveReceipt = receipt && (receipt.boundary === sequence ||
    (missingCSharpPrerequisite(receipt.result) && useStaticCSharpCompiler(aggregate, targets) &&
      (receipt.sequence !== baseline?.sequence || baseline.targets.every(path => targets.includes(path)) &&
        (baseline.targets.length === targets.length || scopedMissingPackage(receipt.result, targets))) &&
      targets.every(path => unityCheckTargetInProject(path, receipt!.result.projectRoot))))
    ? { ...receipt, boundary: sequence }
    : notUnityProjectReceipt && targets.every(path => unityCheckTargetInProject(path, notUnityProjectReceipt.result.projectRoot))
      ? { boundary: sequence, ...notUnityProjectReceipt }
      : undefined;
  // Automatic checks have no provider tool turn of their own. Give the
  // decision view one prior finding without extending the current verdict.
  const current = effectiveReceipt?.result;
  const previousFailure = current?.status === "failed" ? previousOutput.split("\n", 1)[0]?.slice(0, 512) || undefined : undefined;
  const repeatedOutput = current?.status === "failed" && priorOutput.size > 0 && priorOutput.has(unityCompilationMessage(current));
  return { kind, sequence, targets, expectedVersions, importTargets, receipt: effectiveReceipt, previousFailure, repeatedOutput };
}

const checksByAggregate = new WeakMap<TurnAggregateV1, readonly [
  ReturnType<typeof computeUnityEditorCheck>, ReturnType<typeof computeUnityEditorCheck>,
]>();
function deriveUnityEditorChecks(aggregate: TurnAggregateV1 | null) {
  if (!aggregate) return [null, null] as const;
  const cached = checksByAggregate.get(aggregate);
  if (cached) return cached;
  const checks = [computeUnityEditorCheck(aggregate, "csharp"), computeUnityEditorCheck(aggregate, "shader_import")] as const;
  checksByAggregate.set(aggregate, checks);
  return checks;
}

export function deriveUnityCompilation(aggregate: TurnAggregateV1 | null) {
  return deriveUnityEditorChecks(aggregate)[0];
}

/** Only a native check at the current project boundary can establish a
 * prerequisite gap. A replay, transport error or mismatched root cannot. */
export function currentCSharpPrerequisite(aggregate: TurnAggregateV1) {
  const check = deriveUnityCompilation(aggregate);
  const receipt = check?.receipt;
  if (!check || !receipt || !missingCSharpPrerequisite(receipt.result) ||
      !useStaticCSharpCompiler(aggregate, check.targets) ||
      !check.targets.every(path => unityCheckTargetInProject(path, receipt.result.projectRoot))) return;
  const event = aggregate.events.find(item => item.sequence === receipt.sequence);
  if (event?.type !== "tool.completed" || event.receiptOrigin === "replayed") return;
  const payload = scheduledCommandsByKey(aggregate).get(event.idempotencyKey)?.payload;
  if (payload?.runtimeOwnedUnityCompile && event.status === "failed" ||
      payload?.runtimeOwnedCSharpBaseline && event.status === "succeeded") return receipt;
}

/** An admitted command restriction and a current runtime check together
 * explain why the compiler could not run. Preserve its unverified status. */
export function restrictedCSharpCheck(aggregate: TurnAggregateV1) {
  if (!aggregate.objective.capabilityRestrictions?.includes("command")) return;
  const receipt = deriveUnityCompilation(aggregate)?.receipt;
  if (receipt?.result.status !== "unavailable" || receipt.result.source !== "dotnet_roslyn" ||
      !receipt.result.message?.startsWith("DOTNET_PERMISSION_REQUIRED:")) return;
  const event = aggregate.events.find(item => item.sequence === receipt.sequence);
  if (event?.type === "tool.completed" && event.status === "failed" && event.receiptOrigin !== "replayed" &&
      scheduledCommandsByKey(aggregate).get(event.idempotencyKey)?.payload.runtimeOwnedUnityCompile === true) return receipt;
}

export function deriveUnityShaderImport(aggregate: TurnAggregateV1 | null) {
  return deriveUnityEditorChecks(aggregate)[1];
}

/** A structure observation informs the UI. Only an Editor receipt can settle compilation. */
export function hasRuntimeV2UnityProjectFragment(aggregate: TurnAggregateV1 | null | undefined): boolean {
  if (!aggregate?.run) return false;
  const checks = deriveUnityEditorChecks(aggregate);
  if (checks.some(check => check?.receipt?.result.status === "project_fragment")) return true;
  if (checks.some(check => check?.receipt && check.receipt.result.status !== "unavailable" &&
      (check.receipt.result.projectRoot ?? ".") === ".")) return false;
  const { runId } = aggregate.run.identity;
  const commands = scheduledCommandsByKey(aggregate);
  for (let index = aggregate.events.length - 1; index >= 0; index--) {
    const event = aggregate.events[index]!;
    if (!("run" in event) || event.run.runId !== runId) continue;
    if (event.type === "observation.recorded" && event.unityProjectFragment) return true;
    const evidence = event.type === "tool.completed" || event.type === "subagent.completed" ? event.evidence
      : event.type === "observation.recorded" ? [event.evidence] : [];
    const allowSourceVersion = event.type === "subagent.completed" || isRuntimeV2FileVersionSourceReceipt(event, commands);
    if (evidence.some(item => (item.kind === "mutation" || (item.kind === "source" && allowSourceVersion)) && isRuntimeV2FileVersion(item.version) &&
        !item.version?.startsWith("deleted") &&
        unityDescriptorRoot(item.target, aggregate.turn.workspaceKey) === ".")) return false;
  }
  return false;
}

function unityCompilationProjectRoot(target: string): string | undefined {
  const segments = target.split("/");
  const assetRoots = segments.flatMap((part, index) => /^(?:Assets|Packages)$/i.test(part) ? [index] : []);
  if (assetRoots.length === 1) return segments.slice(0, assetRoots[0]).join("/") || ".";
}

function singleUnityProject(paths: readonly string[]) {
  const project = unityCompilationProjectRoot(paths[0] ?? "");
  return project && paths.every(path => unityCompilationProjectRoot(path) === project) ? project : undefined;
}

export function requiresCurrentUnityCompilation(call: TurnAggregateV1["pendingToolCalls"][number]): boolean {
  if (call.boundEditorObservation || RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(call.name) || call.name === UNITY_CREATE_SCENE_TOOL) {
    return true;
  }
  if (!["run_command", "execute_command", "send_pty_input"].includes(call.name) || typeof call.arguments.command !== "string") return false;
  const command = call.arguments.command;
  return unityCommandArguments(command) !== null || unityValidationInvocations(command).length > 0 ||
    commandContainsShellExecutable(command, "unity") || commandContainsShellExecutable(command, "tuanjie");
}

function canCoalesceUnityCompilation(aggregate: TurnAggregateV1, check: NonNullable<ReturnType<typeof computeUnityEditorCheck>>): boolean {
  const { targets, kind } = check;
  if (targets.length >= UNITY_EDITOR_CHECK_TARGET_LIMIT ||
      aggregate.pendingToolCalls.some(requiresCurrentUnityCompilation)) return false;
  const project = singleUnityProject(targets);
  if (!project) return false;
  const resolveTarget = kind === "csharp" ? unityCompilationTarget : unityShaderImportTarget;
  const resolve = (path: string) => resolveTarget(path, aggregate.turn.workspaceKey);
  const queuedTargets = aggregate.pendingToolCalls.flatMap(call =>
    resolveWorkspaceMutationRequests(call.name, call.arguments).flatMap(request => {
      const path = request.operation && resolve(request.target);
      return path ? [path] : [];
    }));
  if (queuedTargets.some(path => unityCompilationProjectRoot(path) !== project) ||
      new Set([...targets, ...queuedTargets]).size > UNITY_EDITOR_CHECK_TARGET_LIMIT) return false;
  const direct = aggregate.strategy === "execute" && !aggregate.workPlan;
  // A Console repair needs fresh Editor feedback after each fix. Ordinary
  // Execute can finish related edits under the same contract before compiling.
  if (direct && (aggregate.phase !== "acting" || isRuntimeV2EditorDiagnosticRepair(aggregate))) return false;
  // Import may itself create files. Finish the admitted file edits before
  // observing the project, even when the remaining files are not compiler inputs.
  if (aggregate.pendingToolCalls.length && aggregate.pendingToolCalls.every(call => FILE_EDIT_TOOL_NAMES.has(call.name))) return true;
  if (kind !== "csharp") return false;
  if (direct && queuedTargets.length > 0) return true;
  let pending: readonly string[] | undefined;
  if (!direct) pending = deriveRuntimeV2PlanExecutionFrontier(aggregate)?.readyMutationTargets;
  else if (deriveRuntimeV2ExecutionContract(aggregate)) {
    pending = deriveRuntimeV2ExecutionContractMutationCoverage(aggregate).pendingTargets;
  } else {
    // A checklist is only a scheduling hint. Give the next provider action a
    // chance to commit the companion edit, never wait on an idle checklist.
    const mutation = deriveUnityCompilation(aggregate)?.sequence;
    if (mutation === undefined || aggregate.events.some(event =>
      event.type === "provider.responded" && event.sequence > mutation)) return false;
    pending = pendingTurnTaskTargets(aggregate);
  }
  return !!pending?.some(path => {
    const target = resolve(path);
    return target && unityCompilationProjectRoot(target) === project;
  });
}

/** Related edits can share a compiler request. Editor calls and settlement
 * must still check the exact current versions. */
export function nextUnityEditorCheck(aggregate: TurnAggregateV1 | null, options: { readonly flush?: boolean } = {}) {
  // The tuple puts C# first. Shader import can evaluate C# in the Editor.
  const next = deriveUnityEditorChecks(aggregate).find(check => check && !check.receipt);
  if (!aggregate || !next) return null;
  return !options.flush && canCoalesceUnityCompilation(aggregate, next) ? null : next;
}

/** An initial real compiler failure anchors a repair even when the selected
 * Pipeline connector cannot enumerate current Console row identities. */
export function runtimeV2PipelineCompilerBaseline(state: TurnAggregateV1) {
  const scope = runtimeV2EditorDiagnosticScope(state);
  const sample = freshRuntimeV2PipelineConsoleSample(scope?.pipeline?.live);
  if (!scope || !scope.editorPid || !sample?.compilationFailed || !sample.errors) return;
  const baseline = state.events.find(event => event.type === "tool.completed" && event.editorConsole === scope);
  if (!baseline) return;
  const writes = runtimeV2WorkspaceChangeReceipts(state);
  const index = writes.findIndex(event => event.sequence > baseline.sequence);
  if (index < 0) return;
  const firstWrite = writes[index]!.sequence;
  const previousWrite = writes[index - 1]?.sequence ?? -1;
  const checked = runtimeV2UnityBaselineReceipt(state, scope);
  const observed = checked && state.events.find(event => event.sequence === checked.consoleSequence);
  if (checked && checked.sequence < firstWrite && observed?.type === "tool.completed" && observed.sequence > previousWrite &&
      observed.status === "succeeded" && observed.run.runId === state.run?.identity.runId && observed.receiptOrigin !== "replayed" &&
      observed.editorConsole && sameRuntimeV2ConsoleEditor(scope, observed.editorConsole)) {
    if (checked.result.status === "failed") return { scope, sample };
    if (checked.result.status === "passed") return;
  }
  return hasRuntimeV2ConsoleSourceRead(state, scope, previousWrite, firstWrite) ? { scope, sample } : undefined;
}

/** The original Console diagnostics and the final file revisions must both
 * be covered by successful Editor-owned checks for each diagnostic kind. */
export function verifiedUnityConsoleRepair(state: TurnAggregateV1) {
  const scope = runtimeV2EditorDiagnosticScope(state);
  const mutationTargets = runtimeV2DirectExecuteMutationTargets(state);
  const baseline = scope?.pipeline && runtimeV2PipelineCompilerBaseline(state);
  if (!scope || (!baseline && (!scope.complete || !scope.diagnostics.length)) || !mutationTargets.length ||
      scope.diagnostics.some(item => item.kind !== "runtime" && !item.path)) return null;
  const workspace = state.turn.workspaceKey;
  const checks = deriveUnityEditorChecks(state).filter(check => check !== null);
  const requiresBehavioralValidation = scope.diagnostics.some(item => item.kind === "runtime") ||
    mutationTargets.some(path => !unityCompilationTarget(path, workspace) && !unityShaderImportTarget(path, workspace));
  if ((baseline && !checks.some(check => check.kind === "csharp")) ||
      scope.diagnostics.some(item => item.kind !== "runtime" && !checks.some(check => check.kind === item.kind))) return null;
  const results = checks.flatMap(check => {
    const receipt = check.receipt;
    const event = receipt && state.events.find(item => item.sequence === receipt.sequence);
    if (event?.type !== "tool.completed" || event.status !== "succeeded" || event.receiptOrigin === "replayed" ||
        event.run.runId !== state.run?.identity.runId) return [];
    if (!receipt || receipt.result.status !== "passed" || (receipt.result.errorCount ?? 0) !== 0 || receipt.result.editorVersion !== scope.editorVersion ||
        (receipt.result.editor !== "connected" && (check.kind !== "csharp" || receipt.result.editor !== "closed")) ||
        (receipt.result.editorInstanceId && receipt.result.editorInstanceId !== scope.instanceId) ||
        (receipt.result.editor === "connected" && scope.editorPid !== undefined && receipt.result.editorPid !== scope.editorPid) ||
        (receipt.result.editor === "connected" && !receipt.result.editorInstanceId && !(Number(receipt.result.editorPid) > 0))) return [];
    const writesCovered = mutationTargets.flatMap(target => {
      const path = (check.kind === "csharp" ? unityCompilationTarget : unityShaderImportTarget)(target, workspace);
      return path ? [path] : [];
    }).every(path => Object.prototype.hasOwnProperty.call(check.expectedVersions, path) &&
      receipt.result.targets?.some(target => target.path === path && target.version === check.expectedVersions[path]));
    const targetsCovered = check.targets.every(path => receipt.result.targets?.some(target => target.path === path &&
      (target.version === null && check.kind === "csharp" && check.expectedVersions[path] === null || /^sha256-[a-f0-9]{64}$/.test(target.version || ""))));
    const importsCovered = check.kind !== "shader_import" || check.importTargets?.every(path =>
      (receipt.result.importedPaths ?? receipt.result.targets?.filter(target => /\.(?:shader|compute)$/i.test(target.path)).map(target => target.path))?.includes(path));
    return writesCovered && targetsCovered && importsCovered ? [receipt] : [];
  });
  const nativeInstances = new Set(results.flatMap(item => item.result.editorPid ? [item.result.editorPid] : []));
  if ((!checks.length && !requiresBehavioralValidation) || results.length !== checks.length || nativeInstances.size > 1) return null;
  if (baseline) {
    const compiler = results.find(item => item.result.kind === "csharp");
    if (compiler?.result.editor !== "connected" || compiler.result.editorPid !== scope.editorPid ||
        compiler.result.projectRoot !== ".") return null;
    const lastCheck = Math.max(...results.map(result => result.sequence));
    const writes = runtimeV2WorkspaceChangeReceipts(state);
    const lastWrite = writes[writes.length - 1]?.sequence ?? -1;
    const after = Math.max(lastCheck, lastWrite);
    const newer = [...state.events].reverse().find(event => event.sequence > after && event.type === "tool.completed" &&
      event.run.runId === state.run?.identity.runId && event.status === "succeeded" && event.receiptOrigin !== "replayed" && event.editorConsole?.pipeline);
    const later = newer?.type === "tool.completed" && newer.editorConsole && sameRuntimeV2ConsoleEditor(scope, newer.editorConsole)
      ? newer.editorConsole.pipeline?.live : undefined;
    const checked = newer ? later : results.find(result => result.sequence === after)?.result.postCompileConsole;
    const final = freshRuntimeV2PipelineConsoleSample(checked);
    if (!final || final.compilationFailed || final.errors !== 0 || final.sampledAt <= baseline.sample.sampledAt) return null;
    // An embedded sample is taken within the check. A separate observation
    // must be newer than the completed check and all subsequent edits.
    const boundary = newer ? after : lastWrite;
    if (final.sampledAt < (state.events.find(event => event.sequence === boundary)?.at ?? Infinity)) return null;
  }
  return { receipts: results, requiresBehavioralValidation };
}

export function unityCompilationMessage(result: UnityCompilationResult): string {
  const diagnostics = result.diagnostics?.map(diagnostic =>
    `${diagnostic.file ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ` : ""}${diagnostic.code} ${diagnostic.message}`.trim()) ?? [];
  const count = result.errorCount;
  const gap = count !== undefined && count > diagnostics.length
    ? "Showing " + diagnostics.length + " of " + count + " reported errors. Additional diagnostics unavailable."
    : count === undefined && diagnostics.length >= 12
      ? "Diagnostic limit reached. Further errors may be omitted." : "";
  return [result.message, gap, ...diagnostics].filter(Boolean).join("\n");
}

function unityFragmentBlocksAcceptance(aggregate: TurnAggregateV1): boolean {
  return runtimeV2RequiresUnityCompilerEvidence(aggregate) ||
    (aggregate.strategy === "execute" && !aggregate.workPlan && Boolean(deriveRuntimeV2ExecutionContract(aggregate)));
}

/** The native compiler is a finite build for an ordinary static direct edit.
 * It cannot settle a named validator, a Console repair or a behavioral test.
 * Require the actual runtime-owned receipt for every delivered version. */
export function verifiedDirectUnityBuild(state: TurnAggregateV1) {
  return currentDirectUnityBuild(state, "passed");
}

function currentDirectUnityBuild(state: TurnAggregateV1, status: "passed" | "failed") {
  if (state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.objective.desktopValidationRequested || !state.objective.acceptanceCriteria.length ||
      state.objective.acceptanceEvidenceRequirements?.some(kind => kind && kind !== "static") ||
      isRuntimeV2EditorDiagnosticRepair(state) || deriveRuntimeV2ExecutionContract(state)) return;
  const check = deriveUnityCompilation(state);
  const receipt = check?.receipt;
  if (!check || !receipt || receipt.result.status !== status || receipt.result.kind !== "csharp") return;
  const result = receipt.result;
  const batch = result.source === "unity_editor_batch" && result.editor === "closed" &&
    (status === "failed" || result.batchExitCode === undefined || result.batchExitCode === 0);
  const connected = result.source === "unity_cli" && result.editor === "connected" && Number(result.editorPid) > 0;
  const requirement = state.objective.completionRequirement;
  const staticCheck = result.source === "dotnet_roslyn" && !requirement.waitForEditorVerification &&
    !requirement.requireUnityEditor && useStaticCSharpCompiler(state) &&
    validCSharpVerdict(result, check.targets, check.expectedVersions);
  if (!staticCheck && ((!batch && !connected) || !result.editorVersion?.trim()) ||
      !result.projectRoot || !Array.isArray(result.targets)) return;
  if (status === "passed" && ((result.errorCount ?? 0) !== 0 || result.diagnostics?.length)) return;
  const event = state.events.find(item => item.sequence === receipt.sequence);
  if (event?.type !== "tool.completed" || event.status !== (status === "passed" ? "succeeded" : "failed") || event.receiptOrigin === "replayed" ||
      event.run.runId !== state.run?.identity.runId || pendingTurnTaskTargets(state).length) return;
  const paths = runtimeV2DirectExecuteMutationTargets(state);
  // A recreated file drops out of net delivery but still invalidates the build.
  const versions = deriveRuntimeV2ValidationBoundary(state, check.targets).validatedMutationVersions;
  if (!paths.length || runtimeV2ValidationHasObservedDrift(state, versions) ||
      state.events.some(item => item.sequence > check.sequence && isRuntimeV2ValidationAttempt(item) && !item.passed)) return;
  const covered = paths.every(target => {
    const path = unityCompilationTarget(target, state.turn.workspaceKey);
    const item = versions.find(version => version.target === path);
    return path && item && unityCompilationProjectRoot(path) === result.projectRoot && item.mutationSequence <= check.sequence &&
      check.expectedVersions[path] !== undefined && check.expectedVersions[path] === compilerTargetVersion(item.version) &&
      result.targets!.some(target => target.path === path && target.version === check.expectedVersions[path]);
  });
  if (covered) return receipt;
}

/** A verified project-scoped compiler or Editor test can settle the compiler
 * operation after the same edit boundary. Generic shell success cannot. */
export function runtimeV2UnityCompilationValidationFallback(aggregate: TurnAggregateV1 | null) {
  if (!aggregate) return;
  const status = deriveUnityCompilation(aggregate)?.receipt?.result.status;
  if (status !== "failed" && status !== "unavailable") return;
  const latest = latestScopedUnityValidation(aggregate);
  if (latest?.passed && !latest.failureKind && latest.evidence.some(item => item.kind === "validation")) return latest;
}

/** Keep the project-bound Editor verdict visible independently of Roslyn. */
export function latestScopedUnityValidation(aggregate: TurnAggregateV1, compilerOnly = false) {
  const compilation = deriveUnityCompilation(aggregate);
  const receipt = compilation?.receipt;
  if (!compilation || !receipt || isRuntimeV2EditorDiagnosticRepair(aggregate)) return;
  const commands = scheduledCommandsByKey(aggregate);
  const workspace = aggregate.turn.workspaceKey;
  const projectRoot = normalizeValidationWorkspaceCwd(receipt.result.projectRoot, workspace);
  if (!projectRoot) return;
  const latest = [...aggregate.events].reverse().find((event): event is Extract<typeof event, { type: "validation.completed" }> => {
    if (!isRuntimeV2ValidationAttempt(event) || !event.authority ||
        event.sequence <= receipt.sequence || event.run.runId !== aggregate.run?.identity.runId) return false;
    const command = commands.get(event.idempotencyKey);
    const args = command?.payload.arguments as Readonly<Record<string, unknown>> | undefined;
    if (command?.kind !== "execute_validation" || command.run.runId !== event.run.runId ||
        command.payload.toolName !== "run_command" ||
        canonicalJson(command.payload.validationAuthority) !== canonicalJson(event.authority)) return false;
    const text = String(args?.command || "");
    const analysis = analyzeValidationCommand(text);
    if (analysis.spec?.kind !== "finite_command" || analysis.segments.length !== 1) return false;
    const invocation = unityValidationInvocation(text);
    const cwd = normalizeValidationWorkspaceCwd(args?.cwd ?? args?.workdir, workspace);
    const projectBound = cwd === projectRoot && invocation !== null &&
      (invocation.kind !== "batch" || event.authority.useProjectEditor === true && projectRoot === ".");
    const targetPaths = event.authority.targetPaths;
    return projectBound && (!compilerOnly || invocation.kind === "recompile") &&
      runtimeV2ValidationBoundaryMatchesCurrent({ aggregate, targetPaths,
        mutationBoundarySequence: event.mutationBoundarySequence, validatedMutationVersions: event.validatedMutationVersions }) &&
      compilation.targets.every(path => path in compilation.expectedVersions &&
        targetPaths.some(target => normalizeValidationWorkspaceCwd(target, workspace) === path));
  });
  if (latest && !runtimeV2ValidationHasObservedDrift(aggregate, latest.validatedMutationVersions ?? [])) return latest;
}

export function unresolvedUnityCompilation(aggregate: TurnAggregateV1 | null) {
  const receipt = deriveUnityCompilation(aggregate)?.receipt;
  if (aggregate && receipt?.result.status === "project_fragment") {
    return unityFragmentBlocksAcceptance(aggregate) ? receipt : null;
  }
  if (!receipt || (receipt.result.status !== "failed" && receipt.result.status !== "unavailable")) return null;
  return runtimeV2UnityCompilationValidationFallback(aggregate) ? null : receipt;
}

export function unresolvedUnityShaderImport(aggregate: TurnAggregateV1 | null) {
  const receipt = deriveUnityShaderImport(aggregate)?.receipt;
  if (aggregate && receipt?.result.status === "project_fragment") {
    return unityFragmentBlocksAcceptance(aggregate) ? receipt : null;
  }
  return receipt && ["failed", "unavailable", "deferred_closed"].includes(receipt.result.status) ? receipt : null;
}

export function unresolvedUnityEditorCheck(aggregate: TurnAggregateV1 | null) {
  const pending = [unresolvedUnityCompilation(aggregate), unresolvedUnityShaderImport(aggregate)];
  return pending.find(receipt => receipt?.result.status === "failed") ?? pending.find(Boolean) ?? null;
}

/** Native checks retain up to twelve findings. At the limit a total is
 * required to distinguish a complete set from the start of a longer list. */
export function hasCompleteUnityDiagnostics(result: UnityCompilationResult): result is UnityCompilationResult & {
  diagnostics: NonNullable<UnityCompilationResult["diagnostics"]>;
} {
  const issues = result.diagnostics;
  return Array.isArray(issues) && issues.length > 0 &&
    (result.errorCount !== undefined ? result.errorCount === issues.length : issues.length < 12);
}

/** A failed project compilation still prevents success. If every reported
 * location is outside a delivered, version-bound script contract, however,
 * it must not force repeated changes before independent checks can run.
 * The location alone proves neither root cause nor a pre-existing defect. */
export function unityErrorsOutsideDirectTargets(state: TurnAggregateV1): boolean {
  const requirement = state.objective.completionRequirement;
  if (state.strategy !== "execute" || state.workPlan || requirement?.kind !== "workspace_change" ||
      requirement.waitForEditorVerification || requirement.editorDiagnostics || unresolvedUnityShaderImport(state)) return false;
  const compilation = deriveUnityCompilation(state);
  const result = compilation?.receipt?.result;
  if (!compilation || result?.status !== "failed" || result.kind !== "csharp" ||
      (result.source !== "unity_editor_batch" && result.source !== "unity_cli" && result.source !== "dotnet_roslyn") ||
      !hasCompleteUnityDiagnostics(result) ||
      !Array.isArray(result.targets) || result.targets.length !== compilation.targets.length ||
      !compilation.targets.every(path => unityCheckTargetInProject(path, result.projectRoot) &&
        !!compilation.expectedVersions[path] && result.targets!.some(t => t.path === path && t.version === compilation.expectedVersions[path]))) return false;
  if (result.source === "dotnet_roslyn" && compilerRepairCandidates(state, compilation).length) return false;
  const event = state.events.find(item => item.sequence === compilation.receipt?.sequence);
  if (event?.type !== "tool.completed" || event.status !== "failed" || event.receiptOrigin === "replayed" ||
      event.run.runId !== state.run?.identity.runId) return false;
  const contract = deriveRuntimeV2ExecutionContract(state);
  // Files edited so far do not define the scope of a project-wide repair.
  if (!contract && requirement.repairCompilation && !requirement.fixedChangeScope) return false;
  if (contract && !contract.validations.every(check => check.kind === "assertion" && check.fileAssertions?.length ||
      check.kind === "finite_command" && !unityValidationInvocations(check.command || "").length)) return false;
  if (!contract && !currentDirectUnityBuild(state, "failed")) return false;
  const coverage = contract ? deriveRuntimeV2ExecutionContractMutationCoverage(state)
    : { committedTargets: compilation.targets, pendingTargets: [] };
  if (!coverage.committedTargets.length || coverage.pendingTargets.length ||
      !coverage.committedTargets.every(path => /\.cs$/i.test(path))) return false;
  return result.diagnostics.every(item => {
    const file = typeof item?.file === "string" && unityCompilationTarget(item.file, state.turn.workspaceKey);
    return file && /\.cs$/i.test(file) && unityCheckTargetInProject(file, result.projectRoot) && /^CS\d+$/.test(item.code) &&
      !coverage.committedTargets.some(target => workspacePathsReferToSameFile(file, target)) &&
      !compilation.targets.some(target => workspacePathsReferToSameFile(file, target));
  });
}

/** File assertions alone cannot distinguish multiple implementations in
 * one source. Leave the ordinary action surface available for a final review
 * when project diagnostics cannot verify the implementation either. */
export function canReviewStaticUnityChanges(state: TurnAggregateV1): boolean {
  if (!unityErrorsOutsideDirectTargets(state)) return false;
  const contract = deriveRuntimeV2ExecutionContract(state);
  return !!contract?.validations.length && contract.validations.every(check => check.kind === "assertion");
}

/** A current failed check can support a partial report. It never passes a
 * validator, covers a contract or authorizes edits to diagnostic locations. */
export function directUnityFailureForReport(state: TurnAggregateV1) {
  return !deriveRuntimeV2ExecutionContract(state) && unityErrorsOutsideDirectTargets(state)
    ? deriveUnityCompilation(state)?.receipt : undefined;
}

export function requiresUnityCorrection(state: TurnAggregateV1): boolean {
  return unresolvedUnityEditorCheck(state)?.result.status === "failed" && !unityErrorsOutsideDirectTargets(state);
}

export function retryableUnityEditorCheck(aggregate: TurnAggregateV1) {
  const receipt = unresolvedUnityEditorCheck(aggregate);
  if (receipt?.result.status !== "unavailable") return null;
  return /^UNITY_(?:EDITOR_UNREACHABLE|EDITOR_INSTANCE_CHANGED|EDITOR_NOT_READY|CLI_UNAVAILABLE|COMPILE_VERDICT_UNAVAILABLE|SHADER_IMPORT_UNVERIFIED):/.test(
    receipt.result.message || "",
  ) ? receipt : null;
}

export function readyUnityEditorRoute(
  result: UnityCompilationResult,
  observation: unknown,
): string | null {
  if (result.status !== "unavailable" || !observation || typeof observation !== "object") return null;
  const { route, pid, version } = observation as { route?: unknown; pid?: number; version?: unknown };
  if (typeof version !== "string" || !version) return null;
  const connectionIssue = /^UNITY_(?:EDITOR_UNREACHABLE|EDITOR_INSTANCE_CHANGED|EDITOR_NOT_READY|CLI_UNAVAILABLE):/.test(result.message || "");
  if (route === "closed") return result.kind !== "shader_import" && connectionIssue ? `closed:${version}` : null;
  if (route !== "connected" || !Number.isSafeInteger(pid) || Number(pid) <= 0) return null;
  const changedInstance = result.editorPid != null && result.editorPid !== pid;
  const opened = result.editor === "closed";
  return connectionIssue || changedInstance || opened ? `connected:${version}:${pid}` : null;
}
