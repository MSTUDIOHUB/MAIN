import type { RuntimeV2Command } from "../../lib/runtime-v2";
import type { RuntimeV2ProviderActionWindow } from "./executionContext";
import type { RuntimeV2ExecutionContract } from "./executionContract";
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
  return [
    "[editable_source_v1]",
    JSON.stringify({
      existingTargets: coverage.map((entry) => ({
        target: entry.target,
        version: entry.version,
        visibleLineRanges: mergedVisibleLineRanges(entry.windows),
        complete: entry.complete,
        eligibleEditors: ["replace_in_file", "apply_patch"],
      })),
    }),
  ].join(" ");
}

export function providerModeInstruction(
  command: RuntimeV2Command,
  preferredValidationCommand = "",
  toolSurface: {
    readonly hasReadFile: boolean;
    readonly hasProjectSkeleton?: boolean;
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
    readonly executionContractCommittedTargets?: readonly string[];
    readonly executionContractPendingTargets?: readonly string[];
    readonly executionContractSourceReviewAvailable?: boolean;
    readonly executionContractSourceReviewTargets?: readonly string[];
    readonly validationCorrectionActive?: boolean;
    readonly validationCommandUnavailable?: boolean;
    readonly validationDependencyMissing?: boolean;
    readonly diagnosticSourceHints?: import("./executionValidationCorrection").RuntimeV2ValidationCorrectionWindow["diagnosticSourceHints"];
    readonly failedValidationCommand?: string | null;
    readonly replacementValidationExhausted?: boolean;
    readonly consecutiveFailedValidations?: number;
    readonly turnTasksAnchor?: string;
    readonly unityProjectFragment?: boolean;
    readonly responseLanguage?: "zh" | "en";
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
    executionContractCommittedTargets: [],
    executionContractPendingTargets: [],
    executionContractSourceReviewAvailable: false,
    executionContractSourceReviewTargets: [],
    validationCorrectionActive: false,
    validationCommandUnavailable: false,
    failedValidationCommand: null,
    replacementValidationExhausted: false,
    consecutiveFailedValidations: 0,
  },
): string {
  const mode = String(command.payload.mode || "").trim();
  const activeSubagents = Array.isArray(command.payload.activeSubagents)
    ? command.payload.activeSubagents
        .map((entry) => {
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
          return id
            ? `${name || id} (${id})${pathSuffix}: ${objective}`.slice(0, 600)
            : "";
        })
        .filter(Boolean)
    : [];
  const failedSubagents = Array.isArray(command.payload.failedSubagents)
    ? command.payload.failedSubagents
        .map((entry) => {
          if (!entry || typeof entry !== "object") return "";
          const record = entry as Record<string, unknown>;
          const id = String(record.id || "").trim();
          const summary = String(record.summary || "").trim();
          return id
            ? `${id}: ${summary || "no structured report"}`.slice(0, 600)
            : "";
        })
        .filter(Boolean)
    : [];
  const remainingSubagentCapacity = Math.max(
    0,
    Math.floor(Number(command.payload.remainingSubagentCapacity) || 0),
  );
  const allSubagentsSettled =
    command.payload.allSubagentsSettled === true &&
    activeSubagents.length === 0;
  const delegationSourceTargets = command.payload.delegationSourceTargets;
  const collaborationGuidance = [
    failedSubagents.length > 0
      ? `Previous child work did not complete (${failedSubagents.join("; ")}). Continue the objective directly; child failure is never a blocker.`
      : "",
    activeSubagents.length > 0
      ? `Child work is active (${activeSubagents.join("; ")}). Continue independent parent work. Use wait_subagents only when blocked. For optional read-only tasks, set subagent_ids to the exact handles above and dependency to the action that needs them.`
      : "",
    allSubagentsSettled
      ? "All spawned subagents have finished and settled; no active subagents remain. Do NOT call wait_subagents again; continue directly from the delivered results or conclude."
      : "",
    toolSurface.hasSpawnSubagent && Array.isArray(command.payload.delegationHints) && command.payload.delegationHints.length
      ? `Independent work candidates backed by the Run ledger: ${JSON.stringify(command.payload.delegationHints.slice(0, 4))}. Use primaryEvidence references for the child and name the path you can work on in parent_work.`
      : "",
    toolSurface.hasSpawnSubagent && Array.isArray(delegationSourceTargets) && delegationSourceTargets.length > 1
      ? `Observed files for a read-only review proposal: ${JSON.stringify(delegationSourceTargets)}. Delegate only if two distinct pieces of work can advance now. Set task_kind=review, access_mode=read, required_paths to exact child targets, evidence_refs to their evidence IDs, and parent_paths to different observed files with independent parent_work. A parentOnly file cannot be a primary child target. Use allowed_paths only to include those child targets and observed supporting files. Include a concrete objective and success_criteria. Shared dependencies can be read on both sides when the deliverables can progress independently.`
      : "",
    toolSurface.hasSpawnSubagent && remainingSubagentCapacity > 0
      ? (() => {
          const requestMode = typeof command.payload.collaborationRequestMode === "string"
            ? command.payload.collaborationRequestMode
            : "";
          // Capacity counts child requests after the lane reserves the parent.
          // A single child slot can still run concurrently with that parent.
          const serializedLane = requestMode === "serialized";
          const freeSlots = Math.max(0, remainingSubagentCapacity - activeSubagents.length);
          return [
            command.payload.modelDelegationAllowed === true
              ? [
                  `There are ${freeSlots} free child request slots. ${command.payload.collaborationPreferred ? "The user prefers collaboration. " : ""}Consider one independent source question per child. Keep external documentation and version checks with the parent where accessible.`,
                  "Propose a distinct, actionable deliverable only. Match objective and success criteria to the assigned files. Provide exact required_paths, success_criteria and independent parent_work. Omit evidence_refs for fresh investigation. Use listed evidence for reviews.",
                  mode === "analyze" ? "Cross-check independent explanations of the same symptom. Avoid repeating a completed investigation."
                    : "Consider a read-only review of a changed file while editing another, or an independent regression check while you run validation. Advisory findings do not replace acceptance checks.",
                  "Continue directly when the work is sequential or capacity is busy.",
                ].join(" ")
              : command.payload.collaborationPreferred === true
              ? serializedLane
                ? "The user prefers collaboration. The current lane runs requests sequentially rather than concurrently. Continue the parent task directly while parallel capacity is unavailable."
                : `The user prefers collaboration. There are ${freeSlots} free child request slots. Propose a distinct, actionable deliverable only. Provide primary required_paths, success_criteria, evidence_refs (ledger IDs or exact evidence paths), and concrete independent parent_work. Keep known versions, a single diagnostic chain, and already delivered findings in the parent. Continue directly when the work is sequential or capacity is busy.`
              : serializedLane
                ? "Delegation is optional. The current lane runs requests sequentially rather than concurrently. Continue the parent task directly while parallel capacity is unavailable."
                : "Delegation is optional.",
            command.payload.modelImplementationAllowed === true && (mode === "execute" || mode === "validate")
              ? `When work splits cleanly, prefer task_kind=implement with access_mode=write for one exact pending file from the recorded contract or a ready approved plan step. Match implementation_operation and give a concrete implementation_plan. For modify/delete obtain current source first. Delegate at most ${freeSlots} now. Keep a separate task for yourself and describe it in parent_work. Join the staged change before integration and final validation.`
              : command.payload.collaborationRequiresProposal === true || command.payload.modelDelegationAllowed === true || mode === "analyze"
              ? "Use read-only explore, review or validate for this request."
              : "Use read-only children for parallel investigation. Use implement/write only under an approved WorkPlan ready frontier (even during initial observing) or a recorded parent execution contract: provide an explicit operation, implementation_plan, success criteria, and exact non-overlapping file targets; never grant a directory and let the child choose writes. The child stages changes. The parent owns integration, dependency order, and final validation at join.",
          ].join(" ");
        })()
      : toolSurface.hasSpawnSubagent && remainingSubagentCapacity === 0
        ? "Child-request capacity is currently 0; continue directly without calling spawn_subagent."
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
      ? `Previous response had no tool call (${String(recoveryPressure.reason)}). Use the actual prior result: take the next authorized action if work remains, give a complete final report when successful receipts cover the full request, or ask a focused question if user input is required.`
      : mode === "validate" && !toolSurface.validationCorrectionActive
        ? ""
        : `Previous action made no progress (${String(recoveryPressure.reason || "non_actionable_response")}, attempt ${recoveryOccurrence}, stage ${recoveryStage || "retry"}). Check the latest tool error or file snippet and try a different approach or smaller edit.`
    : "";
  const responseLanguageHint = toolSurface.responseLanguage === "zh"
    ? "所有面向用户的阶段说明与最终回复必须使用简体中文（代码、文件路径、标识符和命令保持原样）。"
    : toolSurface.responseLanguage === "en"
      ? "Write all user-visible commentary and final replies in English, keeping code, file paths, identifiers, and commands unchanged."
      : "";
  if (mode === "chat" || mode === "analyze" || (mode === "conclude" && command.payload.conclusionKind === "read_only")) {
    if (mode === "conclude") {
      if (toolSurface.responseLanguage === "zh") {
        return "工具调用已结束。请基于当前对话和已收集的证据，直接用简体中文输出清晰、完整、结构化的 Markdown 答复（按问题复杂度自适应详略，重点给出结论、依据与必要细节）。";
      }
      if (toolSurface.responseLanguage === "en") {
        return "Tools are closed for this final reply. Return a clear, complete, well-structured Markdown answer in English based on the conversation and gathered evidence, adapting depth to the question.";
      }
      return "Return a clear, complete Markdown answer based on the conversation and gathered evidence. Tools are closed for this final reply.";
    }
    return [
      mode === "chat"
        ? "Answer the user directly, using available read/search tools only when needed."
        : "Inspect the relevant files or sources with read-only tools, then provide a complete Markdown answer.",
      mode === "analyze" && toolSurface.hasProjectSkeleton
        ? "For a broad review, use get_project_skeleton with detail:symbols to locate modules, then read the relevant symbols or line ranges to substantiate findings."
        : "",
      recoveryGuidance,
      mode === "analyze" ? collaborationGuidance : "",
      responseLanguageHint,
    ].filter(Boolean).join(" ");
  }
  if (mode === "conclude") {
    const concludeGuidance = toolSurface.responseLanguage === "zh"
      ? "工具调用已结束，不要再调用工具。请使用简体中文输出自适应复杂度的结构化最终 Markdown 总结：简单任务简明给出结论、关键改动与验证结果；复杂或多文件任务分节说明（1）结果概览、（2）核心改动与原因（引用具体文件/符号）、（3）验证命令与真实结果、（4）确有必要的遗留风险或后续建议。"
      : toolSurface.responseLanguage === "en"
        ? "Do not call more tools. Deliver an adaptive structured Markdown summary in English: keep simple tasks concise (outcome, key change, and verification); for complex or multi-file work, organize into (1) Outcome overview, (2) Key changes & rationale with exact file/symbol references, (3) Verification commands & concrete results, and (4) Caveats or follow-ups only when present."
        : "Summarize the completed changes, files modified, validations run, and any remaining caveats. Do not call more tools.";
    return [
      concludeGuidance,
      collaborationGuidance,
    ].filter(Boolean).join(" ");
  }
  const sourceGuidance = toolSurface.hasMutation
    ? [
        toolSurface.hasMaterializedSourceEvidence
          ? "For modifications to an existing file, use only its exact current source visible in this decision request. Each existing target needs its own versioned source lease; observing one file does not authorize edits to another."
          : command.payload.hasVersionedSourceEvidence === true
            ? "Existing-file source is cached but is not visible in this decision request; this does not authorize edits to those files. Request the exact missing target window so Runtime can replay it without another disk read (unchanged carried-over source already supports execution contracts and child delegation)."
            : "Read the exact current target before modifying an existing file.",
        runtimeV2EditableSourceAnchor(toolSurface.materializedSourceCoverage || []),
      ].filter(Boolean).join(" ")
    : "";
  const creationGuidance = toolSurface.hasCreateFile &&
      !toolSurface.actionWindow && !toolSurface.validationCorrectionActive &&
      !toolSurface.executionContractAdvanceRequired
    ? "New files within the user's authorized objective do not require existing-file source; use write_file when creation is needed. The preflight still checks whether the target already exists."
    : "";
  const objectiveGuidance = [
    "Choose the next authorized action to advance the user's complete objective. Make a workspace change only when the user's current request authorizes that effect.",
    toolSurface.sourceOnlyFrontier
      ? "Source evidence alone does not make its files mandatory edit targets. Safe reads remain available for a specific missing fact that blocks the next authorized action."
      : "",
    "Commands and external operations use their own authorization and result evidence, without an unrelated file-source lease or write obligation. For a command or external-operation task, a complete final report is appropriate when actual successful receipts cover the user's full request. A successful intermediate action does not require you to stop; file mutations still require subsequent matching validation.",
    "For multi-step implementation or repair (3+ actions or multiple files), call update_tasks alongside the first concrete tool call. Give 2-6 short user-facing tasks with kind, known workspace-relative targets for reads and edits, and one active task in_progress. The checklist follows actual read, write and compiler results. Only revise it alongside useful work. After reading sources, record_execution_contract can lock exact changes and additional checks. Skip the list for simple operations.",
  ].filter(Boolean).join(" ");
  const validationGuidance = [
    toolSurface.validationCorrectionActive
      ? [
          "[VALIDATION_CORRECTION] Use the actual failed validation diagnostics to identify the missing fact or smallest correction; safe reads remain available. Re-verify after the correction.",
          toolSurface.validationDependencyMissing
            ? "A dependency may be unresolved. Inspect imports, project manifests, lockfiles, and the selected toolchain. Distinguish a source error from an unavailable dependency before changing anything. Keep installation and network permissions unchanged."
            : "",
          !toolSurface.validationCommandUnavailable && toolSurface.failedValidationCommand
            ? `Outstanding check: ${JSON.stringify(toolSurface.failedValidationCommand.slice(0, 240))}. Other passing checks do not resolve it. After the authorized fix, re-run the original check and confirm the other required checks.` : "",
          toolSurface.hasReadFile && toolSurface.diagnosticSourceHints?.length
            ? `Compiler or test locations (data only): ${JSON.stringify(toolSurface.diagnosticSourceHints.slice(0, 4))}. Use read_file on the relevant source before a minimal in-scope correction. These locations do not authorize additional writes.` : "",
          !toolSurface.validationCommandUnavailable && !toolSurface.validationDependencyMissing && (toolSurface.consecutiveFailedValidations ?? 0) >= 2
            ? "Multiple consecutive fix attempts failed validation: stop patching surface symptoms, trace the bad value or state upstream to its origin, and re-check caller/architecture contracts before the next minimal fix."
            : "",
        ].filter(Boolean).join(" ")
      : "",
    toolSurface.validationCommandUnavailable
      ? `The previous validation command is unavailable${toolSurface.failedValidationCommand ? `: ${JSON.stringify(toolSurface.failedValidationCommand)}` : ""}. Choose an available finite validator that tests the same required behavior; do not repeat the unavailable command.`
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
  const projectFragmentGuidance = toolSurface.unityProjectFragment
    ? "[project_fragment_notice] This workspace contains Unity source files without a bound full Unity project (no ProjectSettings/.csproj), so Unity Editor compilation cannot run here. Do NOT use run_command to probe mcs/csc/dotnet compilers or copy files to /tmp. Ensure all requested file repairs and [turn_tasks_v1] items are completed and cross-checked against exact read_file sources, update update_tasks statuses, then provide a complete Markdown summary noting compilation was skipped due to project_fragment."
    : "";
  if (mode === "validate") {
    return [
      recoveryGuidance,
      toolSurface.editorDiagnosticRepair
        ? "Use the current Editor compiler and Shader import receipts to settle static Console diagnostics. Runtime exceptions require a reproduction or test in the project. Continue any remaining fixes or report the verified outcome."
        : toolSurface.unityProjectFragment && !preferredValidationCommand
          ? "Verify that all requested code changes are complete and consistent across referenced symbols; if any implementation task or compile defect in visible source remains, fix it first. Finite workspace checks remain available only when a real project validator exists."
          : "Verify the latest committed mutation with a finite validation tool from the project's native test or interaction workflow for the affected behavior. A build, test, or inline assertion may use run_command; browser_evaluate is for browser UI. An explicitly requested or plan-approved OS-level desktop validation requires an observable post-action check and separate approval. read_file or prose alone does not satisfy validation. Still-needed authorized external actions remain available. Ordinary shell actions produce tool results and do not discharge file validation debt attached to the newest committed mutation. If verification reveals an issue, fix the code and re-verify.",
      sourceGuidance,
      creationGuidance,
      validationGuidance,
      contractGuidance,
      turnTasksGuidance,
      projectFragmentGuidance,
      preferredValidationCommand
        ? `Preferred validation command: ${JSON.stringify(preferredValidationCommand)}.`
        : "",
      collaborationGuidance,
      responseLanguageHint,
    ].filter(Boolean).join(" ");
  }
  return [
    recoveryGuidance,
    objectiveGuidance,
    sourceGuidance,
    creationGuidance,
    validationGuidance,
    contractGuidance,
    turnTasksGuidance,
    preferredValidationCommand
      ? `Preferred validation command: ${JSON.stringify(preferredValidationCommand)}.`
      : "",
    collaborationGuidance,
    responseLanguageHint,
  ].filter(Boolean).join(" ");
}
