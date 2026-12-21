import { csharpBaselineReceipt, useStaticCSharpCompiler } from "../../lib/runtime-v2/csharpCompilation";
import { compilerRepairCandidates } from "../../lib/runtime-v2/compilerRepairScope";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { deriveUnityCompilation, deriveUnityShaderImport, hasRuntimeV2UnityProjectFragment, runtimeV2PipelineCompilerBaseline, unresolvedUnityCompilation, unityCompilationMessage, unityCompilationTarget, unityErrorsOutsideDirectTargets, verifiedUnityConsoleRepair } from "../../lib/runtime-v2/unityCompilation";
import { freshRuntimeV2PipelineConsoleSample, isRuntimeV2EditorDiagnosticRepair, runtimeV2EditorDiagnosticScope, runtimeV2EditorRepairInstruction } from "../../lib/runtime-v2/editorConsoleEvidence";
import { runtimeV2DirectExecuteReadyForConclusion } from "../../lib/runtime-v2/phaseTransition";
import { deriveRuntimeV2TerminalAcceptanceCore } from "../../lib/runtime-v2/terminalAcceptanceCore";
import { unityEditorRouteRelevant } from "../../lib/runtime-v2/unityVerificationGuidance";
import { unityEditorShellRoute } from "../../lib/validationContract";
import { UNITY_CONSOLE_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import { decodeRuntimeV2UnityAssemblyReport, runtimeV2UnityCompilerDecision, runtimeV2UnityRepairContext, type RuntimeV2UnityAssemblyReference, type RuntimeV2UnityAssemblyReport } from "../../lib/runtime-v2/unityRepairLoop";
import { normalizeMcpWorkspace, type WorkspaceMcpSnapshot } from "../../lib/workspaceMcp";
import { unityPredefinedScriptReferenceIssues } from "../../lib/unityAssemblyReferences";

function packageAssemblyIdentity(definition: RuntimeV2UnityAssemblyReference["resolved"] | RuntimeV2UnityAssemblyReference["candidate"]) {
  if (!definition?.package || !definition.packageVersion || typeof definition.path !== "string" ||
      !definition.path.startsWith("Library/PackageCache/") ||
      !/^sha256-[a-f0-9]{64}$/.test(definition.version || "")) return;
  return JSON.stringify([definition.package, definition.packageVersion, definition.path, definition.version, definition.name]);
}

function namespaceGuide(assembly: string, namespace: string) {
  return `Preserve the verified C# namespace ${JSON.stringify(namespace)} in source imports. Use ${JSON.stringify(assembly)} only as the assembly reference.`;
}

function retainedNamespaceGuidance(aggregate: TurnAggregateV1, report: RuntimeV2UnityAssemblyReport, sequence: number) {
  // An earlier namespace observation still applies when the new inspection
  // independently resolves the same installed package and exact definition.
  const resolved = new Set(report.sources.flatMap(source => source.assembly?.references.flatMap(reference => {
    const identity = reference.status === "resolved" && packageAssemblyIdentity(reference.resolved);
    return identity ? [identity] : [];
  }) ?? []));
  if (!resolved.size) return [];
  const runId = aggregate.run?.identity.runId;
  const inspections = new Set(aggregate.events.flatMap(event => event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.payload.runtimeOwnedUnityAssemblyDiagnosis === true ? [event.command.idempotencyKey] : []));
  const guidance = new Set<string>();
  for (const event of [...aggregate.events].reverse()) {
    if (event.sequence >= sequence || event.type !== "tool.completed" || event.run.runId !== runId || event.status !== "succeeded" ||
        event.receiptOrigin === "replayed" || !event.modelContent || !inspections.has(event.idempotencyKey)) continue;
    try {
      const earlier = decodeRuntimeV2UnityAssemblyReport(JSON.parse(event.modelContent));
      for (const source of earlier?.sources ?? []) {
        for (const { candidate } of source.assembly?.references ?? []) {
          const identity = packageAssemblyIdentity(candidate);
          if (identity && resolved.has(identity) && candidate?.namespace && candidate.namespace !== candidate.name) {
            guidance.add(namespaceGuide(candidate.name, candidate.namespace));
          }
        }
      }
    } catch { /* A malformed historical observation carries no namespace evidence. */ }
    if (guidance.size >= 4) break;
  }
  return [...guidance].slice(0, 4);
}

function assemblyRepairGuide(aggregate: TurnAggregateV1 | null) {
  const inspection = aggregate && runtimeV2UnityRepairContext(aggregate).assemblyReport;
  if (!aggregate || !inspection) return "";
  const predefinedEdges = unityPredefinedScriptReferenceIssues(inspection.report);
  const predefinedKeys = new Set(predefinedEdges.map(edge => JSON.stringify([edge.ownerPath, edge.reference])));
  const hints = new Set<string>();
  for (const { path, assembly } of inspection.report.sources) {
    if (!assembly?.path || assembly.predefined) continue;
    const owner = JSON.stringify(assembly.path);
    for (const reference of assembly.references) {
      if (reference.status === "resolved" || predefinedKeys.has(JSON.stringify([assembly.path, reference.reference]))) continue;
      const candidate = reference.candidate;
      const origin = candidate ? `The installed ${JSON.stringify(candidate.package)} ${JSON.stringify(candidate.packageVersion)} declares ${JSON.stringify(candidate.name)} in ${JSON.stringify(candidate.path)}.` : "";
      const namespace = candidate?.namespace && candidate.namespace !== candidate.name ? namespaceGuide(candidate.name, candidate.namespace) : "";
      hints.add([`${owner} has ${reference.status} reference ${JSON.stringify(reference.reference)}.`, origin, namespace].filter(Boolean).join(" "));
    }
    if (inspection.report.complete && assembly.references.every(reference => reference.status === "resolved")) {
      const names = assembly.references.slice(0, 8).map(item => item.resolved?.name || item.reference);
      hints.add(`${JSON.stringify(path)} belongs to ${owner} (${JSON.stringify(assembly.name)}). Explicit references (${names.length} of ${assembly.references.length}) ${JSON.stringify(names)}.`);
    }
  }
  return [
    ...(predefinedEdges.length ? [
      "The current assembly inspection confirms an unsupported reference from a named assembly to a Unity predefined script assembly. A C# using directive does not supply that assembly reference.",
      ...predefinedEdges.slice(0, 8).map(edge => inspection.report.complete
        ? `${JSON.stringify(edge.sourcePath)} belongs to ${JSON.stringify(edge.ownerPath)} (${JSON.stringify(edge.ownerName)}), which references the predefined script assembly ${JSON.stringify(edge.reference)}.`
        : `${JSON.stringify(edge.ownerPath)} (${JSON.stringify(edge.ownerName)}) references ${JSON.stringify(edge.reference)}. Verify that ${JSON.stringify(edge.sourcePath)} belongs to this definition because the inspection was incomplete.`),
      "Locate the actual source declarations for the unresolved compiler symbols and inspect their owning .asmdef or .asmref. If the declarations already have a named owner, use its declared name or GUID. If they are in a predefined script assembly, identify the smallest coherent source folder that can own a named assembly, verify the affected scripts and their dependencies, and reference that assembly from the consuming definition. Read the exact files at their current versions and stay within the authorized change scope. MAIN will compile the committed version.",
    ] : []),
    ...retainedNamespaceGuidance(aggregate, inspection.report, inspection.sequence),
    ...[...hints].slice(0, 8),
  ].join("\n");
}

function staticCheckDescription(state: TurnAggregateV1) {
  const requirement = state.objective.completionRequirement;
  const editor = requirement?.kind === "workspace_change" && requirement.avoidUnityEditor
    ? "The request excludes Unity Editor."
    : "Assembly changes require Unity verification when permitted.";
  return `MAIN checks C# source with Roslyn without launching Unity. ${editor} PlayMode is separate.`;
}

function staticCompilerGuidance(state: TurnAggregateV1) {
  const compilation = deriveUnityCompilation(state);
  const result = compilation?.receipt?.result;
  const baseline = !compilation && csharpBaselineReceipt(state)?.result;
  const compiler = result ?? baseline;
  if (!compiler || compiler.source !== "dotnet_roslyn" || !["passed", "failed", "unavailable"].includes(compiler.status)) return "";
  if (result?.status === "passed" && runtimeV2DirectExecuteReadyForConclusion(state)) {
    return "Roslyn static compilation passed for the affected assemblies at the current source versions without launching Unity. This result covers compilation only.";
  }
  const requirement = state.objective.completionRequirement;
  const repair = requirement?.kind === "workspace_change" && requirement.repairCompilation;
  const candidate = compilerRepairCandidates(state, compilation)[0];
  const contract = deriveRuntimeV2ExecutionContract(state);
  return [
    staticCheckDescription(state),
    baseline ? "This is the pre-edit baseline. Prioritize the requested implementation. Only address earlier errors when the user requested compilation repair." : "",
    compiler.status === "passed" ? baseline ? "The baseline compiled before any changes." :
      "The affected assemblies compiled after the edits. Complete any remaining requested checks, then report the static result."
      : compiler.status === "unavailable" ? "Static compilation is unavailable. Continue the requested work and independent checks. Report any remaining gap."
      : candidate ? [
        `The ${candidate.origin} diagnostic ${candidate.code} is at ${JSON.stringify(candidate.path)} line ${candidate.line}.`,
        !candidate.ready ? "Use read_file to inspect that exact line and its surrounding implementation now. Check whether the failure was caused by your changes before widening scope."
          : contract ? `For the smallest in-scope fix here, first call record_execution_contract with ONLY repair_target=${JSON.stringify(candidate.path)} and revision_reason explaining why this file is needed. Existing changes and validations are retained. Edit after that revision succeeds.`
          : "Use the current source for the smallest in-scope fix now.",
        "Preserve existing API and runtime behavior. MAIN will recompile after the edit.",
      ].join(" ")
      : !baseline && unityErrorsOutsideDirectTargets(state) ?
        "The diagnostic is outside the authorized edits. Finish independent checks and report the file, line and code without claiming a successful build."
      : baseline && !repair ? "Retain the baseline diagnostics for comparison after the requested edits."
      : "Use read_file at the diagnostic and inspect the affected declarations. Fix the cause within the authorized scope, preserving API and behavior. MAIN will recompile automatically after the edit.",
    compiler.status === "passed" ? "" : unityCompilationMessage(compiler),
  ].filter(Boolean).join("\n");
}

/** Compact facts for both native and text-envelope providers. Keep the
 * inventory and project-supplied descriptions out of the system message. */
export function runtimeV2UnityRouteGuidance(
  aggregate: TurnAggregateV1 | null, tools: ReadonlySet<string>, snapshot: WorkspaceMcpSnapshot | null | undefined,
  workspace: string | undefined,
) {
  const requirement = aggregate?.objective.completionRequirement;
  if (!workspace || snapshot?.workspace !== normalizeMcpWorkspace(workspace) || !tools.has("run_command") ||
      (requirement?.kind === "workspace_change" && requirement.avoidUnityEditor)) return "";
  const editor = snapshot.unityCliCatalog ?? snapshot.unityCliConsole ?? snapshot.unityOfficialMcp;
  if (!editor) {
    const issue = snapshot.unityCliIssue;
    if (!aggregate || !snapshot.unityGameViewSupported || !issue) return "";
    const requested = requirement?.kind === "requested_operation" && requirement.channel === "command" &&
      requirement.exactCommand && unityEditorShellRoute({ command: requirement.exactCommand }, workspace);
    const facts = deriveRuntimeV2TerminalAcceptanceCore(aggregate);
    const needsLiveCommand = requested && !requested.refresh && requested.projectRoot === ".";
    if (!needsLiveCommand && !unityEditorRouteRelevant(facts)) return "";
    // The live binding can come from a shared MCP probe. It says nothing
    // about the result of an independent compiler or batch invocation.
    switch (issue) {
      case "unavailable": return "The Unity CLI executable was unavailable during discovery. Independent source checks may still be available.";
      case "not_connected": return "No live Editor connection through Pipeline was confirmed for this project. This affects interactive CLI and official MCP calls. Offline checks are independent. Batch operations can launch an Editor process when permitted.";
      case "not_bound": return "Discovery could not match the live Editor to this project and version.";
      case "console_unavailable": return "The live Editor Console could not be read through Unity CLI.";
      case "timeout": return "Discovery of this project's live Editor timed out. Its connection state is unknown.";
      case "inconclusive": return "Discovery could not confirm a live Editor for this project.";
      default: return "";
    }
  }
  if (!editor.editorVersion.startsWith("6000.")) return "";
  return [
    `Unity CLI is the primary Editor interface. Direct calls for Unity ${editor.editorVersion} use run_command with cwd "." and unity command <name> --project-path . --pid ${editor.editorPid}.`,
    snapshot.unityCliCatalog && tools.has("tool_search")
      ? `tool_search can filter the ${snapshot.unityCliCatalog.commands.length} Editor commands already discovered.` : "",
    snapshot.unityOfficialMcp ? "Unity Official MCP groups the same Pipeline operations. Choose one interface for an action and verify uncertain effects before retrying." : "",
  ].filter(Boolean).join(" ");
}

export function runtimeV2ExecutionEditorGuidance(aggregate: TurnAggregateV1 | null, toolNames: ReadonlySet<string>) {
  const consoleTool = [...UNITY_CONSOLE_TOOL_NAMES].find(name => toolNames.has(name));
  const baseline = aggregate ? runtimeV2UnityRepairContext(aggregate).baseline?.result : undefined;
  const compilation = deriveUnityCompilation(aggregate);
  const latestCompiler = compilation?.receipt?.result;
  const compiler = (latestCompiler?.status === "passed" ? latestCompiler : unresolvedUnityCompilation(aggregate)?.result) ?? baseline;
  const offline = aggregate ? staticCompilerGuidance(aggregate) : "";
  if (!offline && aggregate && compiler && unityErrorsOutsideDirectTargets(aggregate)) {
    return { editorRepair: false, instruction: [
      "Project compilation failed outside the edited files. Check whether your changes caused it. Stay in scope, complete independent checks and report any remaining errors with file and line.",
      unityCompilationMessage(compiler),
    ].join("\n") };
  }
  const scriptGuidance = !compiler && aggregate?.strategy === "execute" && !aggregate.workPlan &&
    !hasRuntimeV2UnityProjectFragment(aggregate) && aggregate.evidence.some(item =>
      item.kind === "source" && item.version && unityCompilationTarget(item.target, aggregate.turn.workspaceKey))
    ? useStaticCSharpCompiler(aggregate)
      ? `${staticCheckDescription(aggregate)} Use file_assertions for static contracts.`
      : "MAIN checks Unity script edits with the matching project Editor. Keep separately required tests, including PlayMode, distinct from compilation. Use assertion with file_assertions for source checks."
    : "";
  const details = compiler && unityCompilationMessage(compiler);
  const previous = compiler === latestCompiler && compilation?.previousFailure;
  const compilerGuidance = !compiler || compiler.status === "not_unity_project" ? scriptGuidance
    : compiler.status === "passed"
      ? compiler === baseline ? "The current Editor reported no compiler errors in the baseline check. Use current evidence for any remaining Console issue."
        : "Unity compiled the current version successfully. Compilation alone does not test runtime behavior."
      : [
          compiler.status === "failed"
            ? "Unity compilation failed. MAIN recompiles after changes. PlayMode requires a passing compile."
            : "Compilation is unverified. Check the Editor status or report the missing prerequisite.",
          details || "The Editor returned no diagnostic detail.",
          previous && !details?.includes(previous) ? `Previous build only (first diagnostic): ${JSON.stringify(previous)}` : "",
        ].filter(Boolean).join("\n");
  const shaderBoundary = deriveUnityShaderImport(aggregate);
  const shaderImport = shaderBoundary?.receipt?.result;
  const editorRepair = isRuntimeV2EditorDiagnosticRepair(aggregate);
  const editorRepairComplete = editorRepair && !!aggregate && runtimeV2DirectExecuteReadyForConclusion(aggregate);
  const consoleScope = aggregate ? runtimeV2EditorDiagnosticScope(aggregate) : undefined;
  const compilerBaseline = !compiler && freshRuntimeV2PipelineConsoleSample(consoleScope?.pipeline?.live)?.compilationFailed;
  const retainedCompilerHint = consoleScope?.retainedDiagnostics?.find(item => item.kind === "csharp" && item.path);
  const shaderGuidance = !shaderImport || ["not_unity_project", "deferred_closed"].includes(shaderImport.status) ? ""
    : shaderImport.status === "passed"
      ? "The connected Editor imported the current Shader assets and returned diagnostics for them."
      : [
          shaderImport.status === "failed"
            ? "Shader import reported errors. Inspect the named Shader assets and resolve their diagnostics within the authorized scope."
            : `Shader import could not be verified for ${shaderBoundary?.targets.join(", ") || "the modified assets"}. Keep Shader verification pending.`,
          unityCompilationMessage(shaderImport),
        ].filter(Boolean).join("\n");
  const instruction = [
    assemblyRepairGuide(aggregate),
    offline || compilerGuidance,
    runtimeV2UnityCompilerDecision(aggregate)?.repeated
      ? "The compiler reported the same findings earlier in this run. Recheck your assumption against the actual declaration and its dependencies."
      : compiler === latestCompiler && compilation?.repeatedOutput
        ? "This compiler output has appeared before. Compare the failed attempts and check the underlying dependency or declaration."
        : "",
    shaderGuidance,
    offline ? "" : editorRepairComplete ? "Verified Editor receipts cover the Console repair. Report the actual files changed and the completed checks."
      : editorRepair && aggregate && verifiedUnityConsoleRepair(aggregate)
        ? "Current Editor checks cover the Console repair. Reuse them and address any remaining targets or required tests."
      : compiler?.status === "failed" ? ""
      : latestCompiler?.status === "passed" && aggregate && consoleScope?.pipeline && !runtimeV2PipelineCompilerBaseline(aggregate)
        ? "The original live compiler failure could not be verified before the edit. Repeated Console reads can only describe the current state. Report the verified checks and this limitation."
      : compiler?.status === "passed" && consoleScope?.pipeline && consoleTool
        ? `The Console repair still lacks a verified result. ${consoleTool} provides live Editor errors. Historical rows alone cannot prove the current state.`
      : compilerBaseline ? `The live Editor sample has already confirmed a compilation failure.${retainedCompilerHint ? ` The retained buffer points to ${JSON.stringify(retainedCompilerHint.path)}${retainedCompilerHint.line ? ` at line ${retainedCompilerHint.line}` : ""}. Confirm the candidate issue against current source and assembly definitions.` : " Inspect the current project source for the failing compilation boundary."} The next authorized source change will be checked by the Editor.`
      : runtimeV2EditorRepairInstruction(aggregate, [
        ...(compiler?.status === "passed" ? ["csharp" as const] : []),
        ...(shaderImport?.status === "passed" ? ["shader_import" as const] : []),
      ], consoleTool),
  ].filter(Boolean).join("\n");
  return { editorRepair, instruction };
}
