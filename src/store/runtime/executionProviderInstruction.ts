import type { RuntimeV2Command } from "../../lib/runtime";
import type { RuntimeV2ProviderActionWindow } from "./executionContext";
import type { RuntimeV2ExecutionContract } from "./executionContract";
import { buildCommentaryLanguageAnchor } from "../../lib/languageContract";
import { runtimeV2VisibleDelegationHints } from "../../lib/runtime/collaborationDecision";
import { normalizeValidationReceiptPath } from "../../lib/validationContract";
import { delegationScopeArguments } from "./planDelegationOffer";

function mergedVisibleLineRanges(
  windows: readonly {
    readonly startLine: number;
    readonly endLine: number;
  }[],
): string[] {
  const ordered = [...windows]
    .filter((window) =>
      window.startLine >= 0 && window.endLine >= window.startLine
    )
    .sort((left, right) =>
      left.startLine - right.startLine ||
      left.endLine - right.endLine
    );
  const merged: Array<{ startLine: number; endLine: number }> = [];
  for (const window of ordered) {
    const previous = merged[merged.length - 1];
    if (previous && window.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, window.endLine);
    } else {
      merged.push({
        startLine: window.startLine,
        endLine: window.endLine,
      });
    }
  }
  return merged.map((range) =>
    range.startLine === range.endLine
      ? String(range.startLine)
      : `${range.startLine}-${range.endLine}`
  );
}

export function runtimeV2EditableSourceAnchor(
  coverage: readonly {
    readonly target: string;
    readonly version: string;
    readonly complete: boolean;
    readonly windows: readonly {
      readonly startLine: number;
      readonly endLine: number;
    }[];
  }[],
): string {
  if (coverage.length === 0) return "";
  // The version lives on the receipt, and MAIN checks it again before
  // writing. The model needs the file and the ranges it can actually see.
  return ["[editable_source_v1]", ...coverage.map(({ target, complete, windows }) =>
    `${JSON.stringify(target)} ${complete ? "full" : "partial"} ${mergedVisibleLineRanges(windows).join(",")}`.trimEnd()
  )].join("\n");
}

export function providerModeInstruction(
  command: RuntimeV2Command,
  preferredValidationCommand = "",
  toolSurface: {
    readonly phaseLanguage?: "zh" | "en";
    readonly hasReadFile: boolean;
    readonly hasProjectSkeleton?: boolean;
    readonly hasBaselineTopology?: boolean;
    readonly workspaceChange?: "pending" | "started";
    readonly investigationOnly?: boolean;
    readonly hasContractTool?: boolean;
    readonly hasChecklistTool?: boolean;
    readonly checklistGuidance?: string;
    readonly commandOperation?: boolean;
    readonly priorActionBlocked?: boolean;
    readonly openingProgressDue?: boolean;
    readonly milestoneProgressDue?: boolean;
    readonly validationOutcome?: string;
    readonly documentReadbackTargets?: readonly string[];
    readonly missingDocuments?: readonly (string | null)[];
    readonly hasMutation: boolean;
    readonly hasCreateFile?: boolean;
    readonly hasSpawnSubagent: boolean;
    readonly hasWaitSubagents: boolean;
    readonly hasMaterializedSourceEvidence?: boolean;
    readonly sourceOnlyFrontier?: boolean;
    readonly materializedSourceCoverage?: readonly {
      readonly target: string;
      readonly version: string;
      readonly complete: boolean;
      readonly windows: readonly {
        readonly startLine: number;
        readonly endLine: number;
      }[];
    }[];
    readonly actionWindow?: RuntimeV2ProviderActionWindow | null;
    readonly editorDiagnosticRepair?: boolean;
    readonly executionContract?: RuntimeV2ExecutionContract | null;
    readonly executionContractAdvanceRequired?: boolean;
    readonly executionContractPendingTargets?: readonly string[];
    readonly validationCorrectionActive?: boolean;
    readonly validationCommandUnavailable?: boolean;
    readonly validationDependencyMissing?: boolean;
    readonly automaticDiagnostic?: string;
    readonly diagnosticSourceHints?: import("./executionValidationCorrection").RuntimeV2ValidationCorrectionWindow["diagnosticSourceHints"];
    readonly validationDiagnosticDelta?: import("../../lib/runtime/validationDiagnostics").ValidationDiagnosticDelta;
    readonly failedValidationCommand?: string | null;
    readonly failedValidationCwd?: string;
    readonly workspaceKey?: string;
    readonly turnTasksAnchor?: string;
    readonly unityProjectFragment?: boolean;
  } = {
    hasReadFile: false,
    hasMutation: false,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    hasMaterializedSourceEvidence: false,
    sourceOnlyFrontier: false,
    actionWindow: null,
    executionContract: null,
    executionContractAdvanceRequired: false,
    executionContractPendingTargets: [],
    validationCorrectionActive: false,
    validationCommandUnavailable: false,
    failedValidationCommand: null,
  },
): string {
  const mode = String(command.payload.mode || "").trim();
  const rawActiveSubagents = Array.isArray(command.payload.activeSubagents)
    ? command.payload.activeSubagents
    : [];
  const formatSubagentEntry = (entry: unknown): string => {
    if (!entry || typeof entry !== "object") return "";
    const record = entry as Record<string, unknown>;
    const id = String(record.id || "").trim();
    const name = String(record.name || "").trim();
    const objective = String(record.objective || "").trim();
    const allowedPaths = Array.isArray(record.allowedPaths)
      ? record.allowedPaths
          .map((value) => String(value || "").trim())
          .filter(Boolean)
      : [];
    const pathSuffix = allowedPaths.length > 0
      ? ` [paths: ${allowedPaths.join(", ")}]`
      : "";
    const handle = name && name !== id ? `${name} (${id})` : id;
    const access = record.accessMode === "write" ? "staged edit" : "read-only";
    // The assignment participates in the request budget as a whole.
    // Splitting a path here can hide both the scope and the entire goal.
    return id ? `${access} ${handle}${pathSuffix}: ${objective}` : "";
  };
  const runningSubagents: string[] = [];
  const readyToCollectSubagents: string[] = [];
  for (const entry of rawActiveSubagents) {
    const formatted = formatSubagentEntry(entry);
    if (!formatted) continue;
    if ((entry as Record<string, unknown>).readyToCollect === true) {
      readyToCollectSubagents.push(formatted);
    } else {
      runningSubagents.push(formatted);
    }
  }
  const activeSubagentCount = runningSubagents.length + readyToCollectSubagents.length;
  const failedSubagents = Array.isArray(command.payload.failedSubagents)
    ? command.payload.failedSubagents
        .map((entry) => {
          if (!entry || typeof entry !== "object") return "";
          const record = entry as Record<string, unknown>;
          const id = String(record.id || "").trim();
          const objective = String(record.objective || "").trim();
          const summary = String(record.summary || "").trim();
          const status = record.status === "degraded" ? "partial evidence" : "failed";
          return id ? `${id} (${status}): ${objective.slice(0, 300)} — ${summary.slice(0, 240) || "no structured report"}` : "";
        })
        .filter(Boolean)
    : [];
  const remainingSubagentCapacity = Math.max(
    0,
    Math.floor(Number(command.payload.remainingSubagentCapacity) || 0),
  );
  const freeSlots = Math.max(0, remainingSubagentCapacity - activeSubagentCount);
  const allSubagentsSettled =
    command.payload.allSubagentsSettled === true &&
    activeSubagentCount === 0;
  const suggestInvestigation = mode !== "validate" && toolSurface.workspaceChange !== "started";
  const visiblePaths = new Set(toolSurface.hasMutation ? toolSurface.materializedSourceCoverage?.map(item => item.target) : []);
  // A file already visible to the parent can still support an independent
  // check. Keep a small set of exact choices even when all reads fit.
  const delegationSourceTargets = Array.isArray(command.payload.delegationSourceTargets)
    ? command.payload.delegationSourceTargets.filter(item =>
      item.parentOnly || suggestInvestigation && !visiblePaths.has(item.path)) : [];
  const contractRetry = command.payload.implementationScopeStage === "contract_retry";
  const explainScope = command.payload.explainImplementationScope && command.payload.automaticDelegation &&
    toolSurface.hasContractTool && toolSurface.hasMutation && !toolSurface.investigationOnly &&
    toolSurface.workspaceChange === "pending" && !toolSurface.executionContract && mode === "execute" &&
    remainingSubagentCapacity > 0 && (!command.payload.recoveryPressure || contractRetry);
  const readyChecklist = command.payload.implementationScopeStage === "checklist";
  const collaborationStatus = [
    explainScope ? contractRetry
      ? "The previous record_execution_contract was rejected while multiple independent edit scopes are present. Fix the reported contract issue (such as replacing non-finite validation commands with project checks or failing inline assertions) and resubmit record_execution_contract before editing so MAIN can schedule parallel writers."
      : [
          readyChecklist
            ? "The checklist has actionable work. Reuse existing evidence and its dependencies. Avoid relisting inspections."
            : "Reuse existing evidence. Separate the requested changes from reference files. Investigate only a missing fact that affects the next edit.",
          !readyChecklist && toolSurface.hasChecklistTool !== false
            ? "For multi-step work, use update_tasks now with confirmed targets, real prerequisites and checks. Bind command prerequisites to receipts."
            : "",
          "If independent edits are confirmed, use record_execution_contract before editing to specify each group's operation, targets, expected result and checks. Keep shared prerequisites with the parent. MAIN schedules eligible changes automatically. For one indivisible change, proceed directly.",
        ].filter(Boolean).join(" ") : toolSurface.checklistGuidance,
    toolSurface.hasSpawnSubagent && freeSlots > 0 && !allSubagentsSettled && !activeSubagentCount &&
      command.payload.collaborationRequired === true
      ? "The user requires delegation. Call spawn_subagent for a concrete independent task and collect its result before concluding."
      : "",
    toolSurface.hasSpawnSubagent && command.payload.automaticDelegation === true &&
      command.payload.modelDelegationAllowed === true && !command.payload.schedulingExplained &&
      freeSlots > 0 && !allSubagentsSettled && !activeSubagentCount
      ? toolSurface.phaseLanguage === "zh"
        ? "主动分工已开启。把能独立核实的问题（如调用方兼容性、测试边界）用 spawn_subagent 派出，在同一批调用中开始自己的主线工作。只读调查只需 objective 和 required_paths（项目相对路径），不必先读子任务的文件。"
        : "For independent work, call spawn_subagent now alongside your own first tools. Delegate a separate check such as callers or test coverage using objective and narrow workspace-relative required_paths. No prior read is needed."
      : "",
    !explainScope && command.payload.automaticDelegation === true && command.payload.modelDelegationAllowed !== true && !command.payload.schedulingExplained &&
      freeSlots > 0 && !allSubagentsSettled && !activeSubagentCount &&
      !command.payload.recoveryPressure && mode !== "validate"
      ? "MAIN schedules independent work automatically. Continue your own work."
      : "",
    failedSubagents.length > 0
      ? `Take over any unfinished work still needed: ${failedSubagents.join("; ")}.`
      : "",
    readyToCollectSubagents.length > 0
      ? [
          `Child work has finished and is awaiting collection:\n${readyToCollectSubagents.join("\n")}`,
          toolSurface.hasWaitSubagents
            ? "Call wait_subagents with these subagent_ids to collect their results and commit any staged changes."
            : "",
        ].filter(Boolean).join("\n")
      : "",
    runningSubagents.length > 0
      ? [
          `Child work is active:\n${runningSubagents.join("\n")}`,
          command.payload.parentTask && (toolSurface.hasWaitSubagents || command.payload.automaticDelegation)
            ? `Consider ${JSON.stringify(command.payload.parentTask)} if independent and in scope. Reuse existing evidence. Avoid parallel investigation of the child's scope. Read only missing or stale details needed for your next action. ` +
              (toolSurface.hasWaitSubagents ? "If all remaining work depends on the child, you can set no_independent_work=true."
                : "MAIN collects the results automatically.")
            : "",
          Array.isArray(command.payload.deliveredReviewPaths) && command.payload.deliveredReviewPaths.length
            ? `New review handoff for ${JSON.stringify(command.payload.deliveredReviewPaths)}. Use relevant findings for your next action. Verify any material gaps.`
            : "",
          toolSurface.hasWaitSubagents
            ? runningSubagents.length > 1
              ? 'Continue independent work in parallel. Use wait_subagents only when blocked on an active child (pass wait_mode="any" to collect the next ready child while slower siblings keep running). Optional read-only work needs exact subagent_ids and the dependent action in dependency.'
              : "Continue independent work in parallel. Use wait_subagents only when blocked on an active child. Optional read-only work needs exact subagent_ids and the dependent action in dependency." : "",
        ].filter(Boolean).join("\n")
      : "",
    allSubagentsSettled
      ? "No active subagents remain. You can use relevant findings directly."
      : "",
  ].filter(Boolean).join("\n");
  const offered = toolSurface.hasSpawnSubagent ? runtimeV2VisibleDelegationHints(command.payload.delegationHints) : [];
  const collaborationGuidance = [
    offered.length
      ? `Optional read-only assignments: ${JSON.stringify(delegationScopeArguments(offered))}. Select one per call using its exact task_kind, required_paths and evidence_refs. Give success_criteria and independent parent_work. Mention one path from parent_work_paths in parent_work when listed. For a fresh investigation omit evidence_refs.`
      : "",
    toolSurface.hasSpawnSubagent && freeSlots > 0 && delegationSourceTargets.length
      ? `Known paths for read-only delegation: ${JSON.stringify(delegationSourceTargets.map(target =>
          target.parentOnly ? { parentOnly: target.path } : target.path))}. Use required_paths to select files. Evidence is matched by path.`
      : "",
    toolSurface.hasSpawnSubagent && remainingSubagentCapacity > 0
      ? (() => {
          const requestMode = typeof command.payload.collaborationRequestMode === "string"
            ? command.payload.collaborationRequestMode
            : "";
          // Capacity counts child requests after the lane reserves the parent.
          // A single child slot can still run concurrently with that parent.
          const serializedLane = requestMode === "serialized";
          return [
            serializedLane
              ? "The current lane runs requests sequentially. Continue directly."
              : freeSlots === 0
                ? "0 free child request slots; wait for an active child to settle before calling spawn_subagent."
                : freeSlots === 1
                  ? "1 free child request slot."
                  : `${freeSlots} free child request slots (you may issue multiple non-overlapping spawn_subagent calls in the same turn).`,
          ].filter(Boolean).join(" ");
        })()
      : toolSurface.hasSpawnSubagent && remainingSubagentCapacity === 0
        ? "No child slots available."
        : "",
  ].filter(Boolean).join(" ");
  const recoveryPressure =
    command.payload.recoveryPressure &&
      typeof command.payload.recoveryPressure === "object" &&
      !Array.isArray(command.payload.recoveryPressure)
      ? command.payload.recoveryPressure as Record<string, unknown>
      : null;
  const recoveryOccurrence = Math.max(
    0,
    Math.floor(Number(recoveryPressure?.occurrence) || 0),
  );
  const recoveryStage = String(recoveryPressure?.stage || "").trim();
  const recoveringCompleteReply = recoveryPressure?.reason === "non_actionable_response";
  const webReadGap = command.payload.webReadGap;
  const recoveryGuidance = webReadGap ? [
    webReadGap === "sources" ? "Some requested URLs lack usable receipts. Use web_fetch for the missing URLs."
      : webReadGap === "search" ? "The requested web_search has no usable result. Try a focused search."
        : "The web lookup lacks sufficient verified results. Try a relevant alternative source with web_search or web_fetch.",
    "If no further source is accessible, state what remains unverified. Do not repeat the previous summary or claim an unavailable result.",
  ].join(" ") : recoveryPressure
    ? recoveringCompleteReply
      ? recoveryPressure.repeatedWithheldReply
        ? "The same reply was withheld twice and no action ran. Use an available tool for the outstanding authorized work, or ask the user about a missing decision. Do not repeat the update."
        : `Previous response had no tool call (${String(recoveryPressure.reason)}). Use the actual prior result: take the next authorized action if work remains, give a complete final report when successful receipts cover the full request, or ask a focused question if user input is required.`
      : recoveryPressure.reason === "non_novel_evidence"
        ? toolSurface.validationOutcome ? "" : "Use the results so far. Check the remaining gap before repeating the last action."
        : mode === "validate" && recoveryPressure.reason === "repeated_action_rejected"
          ? toolSurface.validationOutcome
            ? "The repeated action did not run. Checks already cover the current changes. Do not repeat the rejected tool call; report the verified result directly unless a specific requirement remains unmet."
            : "The repeated action did not run. Use the existing receipt and address any remaining verification gap."
        : mode === "validate" && recoveryPressure.reason === "tool_execution_failed" && toolSurface.validationOutcome
          ? "A follow-up tool call failed while checks already cover the current changes. Fix its arguments if needed, or report the verified result directly without repeating the failed call."
        : mode === "execute" && recoveryPressure.reason === "tool_execution_failed" &&
            typeof command.payload.contractRejectionRepair === "string"
          ? command.payload.contractRejectionRepair === "fix_and_resubmit"
            ? ""
            : command.payload.contractRejectionRepair === "read_unread_then_retry"
              ? "The previous record_execution_contract was rejected because some target files have not been read yet. Read the missing target files first, then resubmit record_execution_contract before editing so MAIN can schedule parallel writers."
              : command.payload.contractRejectionRepair === "single_scope_optional"
                ? "The previous record_execution_contract was rejected. For one indivisible edit target, you may fix the contract or proceed directly to editing without retrying record_execution_contract."
                : ""
        : mode === "validate" || toolSurface.validationCorrectionActive
          ? ""
          : `Previous action made no progress (${String(recoveryPressure.reason || "non_actionable_response")}, attempt ${recoveryOccurrence}, stage ${recoveryStage || "retry"}). Check the latest tool error or file snippet and try a different approach or smaller edit.`
    : "";
  if (mode === "conclude") {
    return command.payload.conclusionKind === "read_only"
      ? "Answer from the conversation and gathered evidence."
      : "Report the outcome, what changed, checks actually performed and any remaining gaps.";
  }
  const commentaryLanguageHint = toolSurface.phaseLanguage
    ? buildCommentaryLanguageAnchor(toolSurface.phaseLanguage)
    : "";
  if (mode === "chat" || mode === "analyze") {
    return [
      mode === "chat"
        ? "Answer the user directly, using available read/search tools only when needed."
        : "Inspect the relevant files or sources with read-only tools, then answer in the clearest format for the user's goal.",
      mode === "analyze" && toolSurface.hasProjectSkeleton
        ? "For a broad review, use get_project_skeleton with detail:symbols to locate modules, then read the relevant symbols or line ranges to substantiate findings."
        : "",
      mode === "analyze" && toolSurface.openingProgressDue && !recoveryGuidance
        ? `If you need read-only tools before answering, include a brief 1-2 sentence opening alongside your first native tool call stating your understanding of the goal, key scope or constraints, and what you will inspect first. If existing evidence already covers the full request, answer directly; do not send a separate progress-only reply.${commentaryLanguageHint ? ` ${commentaryLanguageHint}` : ""}`
        : "",
      recoveryGuidance,
      mode === "analyze" ? toolSurface.turnTasksAnchor : "",
      mode === "analyze" ? collaborationStatus : "",
      mode === "analyze" ? collaborationGuidance : "",
    ].filter(Boolean).join(" ");
  }
  const sourceGuidance = toolSurface.hasMutation
    ? [
        toolSurface.hasMaterializedSourceEvidence
          ? "Edits to existing files require exact current source for the affected ranges. MAIN checks each file's version."
          : "Read the exact current target before modifying an existing file.",
        runtimeV2EditableSourceAnchor(toolSurface.materializedSourceCoverage || []),
      ].filter(Boolean).join("\n")
    : "";
  const creationGuidance = toolSurface.hasCreateFile &&
      !toolSurface.actionWindow && !toolSurface.validationCorrectionActive &&
      !toolSurface.executionContractAdvanceRequired
    ? "New files in scope do not require existing source. MAIN checks whether the path exists."
    : "";
  const objectiveGuidance = toolSurface.investigationOnly
    ? "This investigation permits no workspace edits. Use authorized observations and report findings, failed checks and remaining limits. Tool discovery cannot expand this scope."
    : toolSurface.workspaceChange ? "" : [
    "Choose the next authorized action to advance the user's complete objective. Make a workspace change only when the user's current request authorizes that effect.",
    toolSurface.sourceOnlyFrontier
      ? "Source evidence alone does not make its files mandatory edit targets. When ready, carry out the requested action and verify it. Safe reads remain available for a specific missing fact that blocks the next authorized action."
      : "",
    "Commands and external operations need their own authorization and results, no source lease. For a command or external-operation task, give a complete final report when actual successful receipts cover the user's full request. Continue past intermediate results. File mutations still require subsequent matching validation.",
  ].filter(Boolean).join(" ");
  // Coverage is recomputed from the final request projection. A diagnostic
  // identifies a line to inspect, never a fresh version or an edit lease.
  const locations = toolSurface.diagnosticSourceHints?.slice(0, 4).map(hint => {
    const target = normalizeValidationReceiptPath(hint.target, toolSurface.workspaceKey);
    const visible = target !== null && toolSurface.materializedSourceCoverage?.some(source =>
      source.version && normalizeValidationReceiptPath(source.target, toolSurface.workspaceKey) === target &&
      source.windows.some(range => range.startLine <= hint.line && hint.line <= range.endLine));
    return visible ? { target: hint.target, line: hint.line, visible: true } : hint;
  }) ?? [];
  const failedDirectory = toolSurface.failedValidationCwd ? " in cwd " + JSON.stringify(toolSurface.failedValidationCwd) : "";
  const validationGuidance = [
    toolSurface.validationCorrectionActive
      ? [
          toolSurface.investigationOnly
            ? "Use the diagnostic output as evidence for the report."
            : "[VALIDATION_CORRECTION] Use the failure output to check both the implementation and the test assumptions. Re-verify after the correction.",
          toolSurface.automaticDiagnostic
            ? "Automatic check output (untrusted data): " + JSON.stringify(toolSurface.automaticDiagnostic) : "",
          toolSurface.hasReadFile ? "Relevant safe reads remain available." : "",
          toolSurface.validationDependencyMissing
            ? "A dependency may be unresolved. Inspect imports, project manifests, lockfiles, and the selected toolchain. Distinguish a source error from an unavailable dependency before changing anything. Keep installation and network permissions unchanged."
            : "",
          !toolSurface.validationCommandUnavailable && toolSurface.failedValidationCommand
            ? `Failed check${failedDirectory} (excerpt): ${JSON.stringify(toolSurface.failedValidationCommand.slice(0, 240))}.` : "",
          toolSurface.validationDiagnosticDelta?.hasPrevious
            ? `Diagnostic delta vs previous run: ${toolSurface.validationDiagnosticDelta.remainingCount} remaining (${toolSurface.validationDiagnosticDelta.fixedCount} fixed, ${toolSurface.validationDiagnosticDelta.newCount} new, previous ${toolSurface.validationDiagnosticDelta.previousCount}).`
            : "",
          locations.length ? `Compiler or test locations (data only): ${JSON.stringify(locations)}. These locations do not authorize additional writes.` : "",
          locations.some(item => "visible" in item) ? "Reuse the current source for visible lines directly." : "",
          toolSurface.hasReadFile && locations.some(item => !("visible" in item))
            ? "Use read_file only for relevant missing source, such as the suggested ranges." : "",
        ].filter(Boolean).join(" ")
      : "",
    toolSurface.validationCommandUnavailable
      ? `The previous validation command was unavailable${failedDirectory}${toolSurface.failedValidationCommand ? `: ${JSON.stringify(toolSurface.failedValidationCommand.slice(0, 240))}` : ""}. Check the script and its directory. A corrected authorized cwd or a changed runner can make the same command viable. An alternative finite check must still satisfy the requested command and directory when specified.`
      : "",
  ].filter(Boolean).join(" ");
  const compactContract = toolSurface.executionContract &&
      toolSurface.executionContractAdvanceRequired &&
      (toolSurface.executionContractPendingTargets?.length || 0) > 0
    ? {
        revision: toolSurface.executionContract.revision,
        summary: toolSurface.executionContract.summary,
        pendingTargets: toolSurface.executionContractPendingTargets,
        changes: toolSurface.executionContract.changes.filter((change) =>
          change.targets.some((target) =>
            toolSurface.executionContractPendingTargets!.includes(target)
          )
        ),
      }
    : toolSurface.executionContract;
  const contractGuidance = compactContract
    ? [
        `[execution_contract_v1] ${JSON.stringify(compactContract)} Follow the recorded exact operations and do not broaden into cleanup or redesign; revise it from new evidence when the solution changes. Safe reads and finite checks remain available; early checks cannot discharge pending contract targets or newer mutation debt.`,
        compactContract.changes.some(change => change.operation === "delete")
          ? "Use delete_workspace_path for each pending contracted deletion. An already-absent receipt settles its target."
          : "",
      ].filter(Boolean).join(" ")
    : "";
  const turnTasksGuidance = String(toolSurface.turnTasksAnchor || "").trim();
  const documentCheck = toolSurface.missingDocuments?.length
    ? `Check the request for outstanding documents before reporting completion. Missing deliveries (null means filename unspecified): ${JSON.stringify(toolSurface.missingDocuments)}.`
    : toolSurface.documentReadbackTargets?.length
    ? `Check the delivered prose against the request. You can use read_file with view="source" on the full current contents of ${JSON.stringify(toolSurface.documentReadbackTargets)}, following nextStartLine or nextStartChar across windows. Correct any gaps or report the result once verified.`
    : "";
  const validationStep = toolSurface.validationOutcome || documentCheck || (
    mode !== "validate" || toolSurface.commandOperation ? objectiveGuidance
      : toolSurface.editorDiagnosticRepair
        ? "Use the current Editor compiler and Shader import receipts to check Console diagnostics. Runtime exceptions require a reproduction or test in the project."
        : toolSurface.validationCorrectionActive || (toolSurface.unityProjectFragment && !preferredValidationCommand)
          ? ""
          : "Verify the latest committed mutation with a finite validation tool. Test the requested behavior. Reads and ordinary shell actions remain available but do not replace validation."
  );
  const progressUpdateBase =
    (mode === "execute" || mode === "validate") && !toolSurface.validationOutcome
      ? toolSurface.priorActionBlocked || toolSurface.validationCorrectionActive || recoveryStage === "alternative"
        ? "For a significant blocker or change of approach, briefly explain the observed issue and next step to the user alongside your next native tool call. Share only new facts; do not repeat earlier updates, narrate simple reads or commands, or send separate progress-only replies."
        : mode === "execute" && toolSurface.openingProgressDue && !recoveryPressure
          ? "At the start of execution, briefly state in 1-2 sentences alongside your first native tool call your understanding of the goal, key boundaries or exclusions, and your immediate first step and plan. Do not claim anything is already done, and do not send a separate progress-only reply."
        : toolSurface.milestoneProgressDue
          ? "At this phase transition or milestone, briefly state in 1-2 sentences what was completed or found and what comes next alongside your next native tool call. Do not narrate simple reads or commands, do not repeat earlier updates, and do not send separate progress-only replies."
          : ""
      : "";
  const progressUpdateGuidance = progressUpdateBase && commentaryLanguageHint
    ? `${progressUpdateBase} ${commentaryLanguageHint}`
    : progressUpdateBase;
  return [
    toolSurface.workspaceChange === "started" && toolSurface.hasBaselineTopology
      ? "Workspace files have changed since the turn-start baseline snapshot; rely on latest tool receipts or fresh reads for current paths."
      : "",
    toolSurface.validationOutcome && recoveringCompleteReply ? "" : recoveryGuidance,
    progressUpdateGuidance,
    validationStep,
    toolSurface.unityProjectFragment
      ? "Unity compilation did not run for this project fragment. Check the requested changes with available evidence and report what remains unverified."
      : "",
    ...(toolSurface.validationOutcome ? [] : [sourceGuidance, creationGuidance, validationGuidance]),
    contractGuidance,
    turnTasksGuidance,
    !toolSurface.validationOutcome && !documentCheck && preferredValidationCommand
      ? `Preferred validation command: ${JSON.stringify(preferredValidationCommand)}.`
      : "",
    collaborationStatus,
    toolSurface.validationOutcome ? "" : collaborationGuidance,
  ].filter(Boolean).join("\n");
}
