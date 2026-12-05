import type { AgentMessage } from "../../lib/agentMessages";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import { providerAssistantHistory, providerToolResultId } from "./providerChatHistory";
import { filterRuntimeV2CapabilityRestrictedTools, runtimeV2ToolCapabilityRestriction, runtimeV2ToolApprovalCapability } from "./executionAuthorizationContext";
import {
  isSkillVisibleToModel,
  renderExplicitSkillActivationContext,
  renderSkillCatalogContext,
  skillCatalogContextCharBudget,
} from "../../lib/agentSkills";
import { isProjectBaselineForWorkspace, renderProjectBaselineContext } from "../../lib/workspaceAdmission";
import { extractExactReadFileWindow } from "../../lib/readFileWindow";
import { executeTool } from "../../lib/toolExecutor";
import { isSourceNavigationResult, sourceReadIntent } from "../../lib/sourceNavigation";
import { getToolTarget } from "../../lib/toolTarget";
import {
  advanceRuntimeV2ChildRecoveryStallLease,
  buildRuntimeV2SubagentReportRepairPrompt,
  compileRuntimeV2SubagentTextReport,
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  runtimeV2ChildRecoveryStallExpired,
  runtimeV2ChildEvidenceId,
  runtimeV2EvidenceVersion,
  runtimeV2SubagentFailureSummary,
  type RuntimeV2EvidenceReference,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2ChildRecoveryStallLease,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime-v2";
import { analyzeValidationCommand } from "../../lib/validationContract";
import {
  authorizationFor,
  authorizeToolForCurrentTurn,
  childScopeAllows,
  runtimeV2ContextBoundToolArguments,
  runtimeV2ParallelReadCount,
  type RuntimeV2ChildResult,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import type { RuntimeV2StagedChildMutation } from "./executionTypes";
import { aggregateForCurrentTurn } from "./executionAggregate";
import {
  deriveRuntimeV2ProviderEffectFacts,
} from "./executionProviderEffectFacts";
import {
  isRuntimeV2ValidationPassed,
  runtimeV2ValidationEvidenceVersion,
} from "./executionEvidence";
import {
  buildRuntimeV2SubagentContextCapsule,
  runtimeV2SubagentInheritedSourceTargets,
} from "./executionSubagentContext";
import { stageRuntimeV2ChildMutation } from "./executionSubagentMutation";
import {
  allAllowedTargetsStaged,
  upsertStagedChildMutation,
} from "./executionSubagentStaging";
import {
  normalizedRuntimeV2SubagentPath,
} from "./executionSubagentWriteScope";
import {
  completedRuntimeV2ProviderToolCallIdentities,
  runtimeV2ProviderToolCallIdentity,
} from "./providerToolSurface";
import {
  boundRuntimeV2ChildToolCalls,
  MUTATION_CHILD_TOOL_NAMES,
  READ_ONLY_CHILD_TOOL_NAMES,
  runtimeV2ChildClosedActionLoopDetected,
  runtimeV2ChildClosedObservationLoopDetected,
  runtimeV2ChildDeadlineAt,
  runtimeV2ChildDeadlineExceeded,
  runtimeV2ChildToolOutputContent,
  runtimeV2ChildTools,
  RuntimeV2ChildDeadlineError,
  VALIDATION_CHILD_TOOL_NAMES,
} from "./executionSubagentPolicy";
import { requestRuntimeV2ChildStep } from "./executionSubagentProvider";
import { ModelLaneResourceInterruption } from "../../lib/modelLaneCoordinator";

export {
  boundRuntimeV2ChildToolCalls,
  normalizeRuntimeV2ChildToolCalls,
  runtimeV2ChildClosedActionLoopDetected,
  runtimeV2ChildClosedObservationLoopDetected,
  runtimeV2ChildDeadlineAt,
  runtimeV2ChildDeadlineExceeded,
  runtimeV2ChildOutputTokenLimit,
  runtimeV2ChildToolOutputContent,
} from "./executionSubagentPolicy";

async function childToolAllowed(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly name: string;
  readonly args: Record<string, unknown>;
}): Promise<boolean> {
  if (runtimeV2ToolCapabilityRestriction(input.ports, input.name, input.args)) return false;
  // Child effects have no independent human ActionRequest owner. A matching
  // action must return to the parent and use its exact per-call review gate.
  if (runtimeV2ToolApprovalCapability(input.ports, input.name, input.args)) return false;
  if (READ_ONLY_CHILD_TOOL_NAMES.has(input.name)) {
    if (input.name === "load_skill") {
      if (input.args.operation === "list") {
        return !!input.ports.context.skillCatalog?.entries.some((entry) =>
          isSkillVisibleToModel(input.ports.context.skillCatalog, entry.id)
        );
      }
      return isSkillVisibleToModel(
        input.ports.context.skillCatalog,
        String(input.args.skill_id || ""),
      );
    }
    return childScopeAllows(input.job, input.args);
  }
  if (MUTATION_CHILD_TOOL_NAMES.has(input.name)) {
    return input.job.taskKind === "implement" &&
      input.job.accessMode === "write";
  }
  if (
    input.job.taskKind !== "validate" ||
    input.job.proactiveKey ||
    !VALIDATION_CHILD_TOOL_NAMES.has(input.name)
  ) {
    return false;
  }
  if (input.name === "run_command") {
    const analysis = analyzeValidationCommand(
      String(input.args.command ?? input.args.cmd ?? ""),
      { cwd: String(input.args.cwd ?? input.args.workdir ?? ".") },
    );
    if (
      analysis.spec?.kind !== "finite_command" ||
      !childScopeAllows(input.job, { cwd: analysis.spec.cwd || "." })
    ) {
      return false;
    }
  }
  return (await authorizeToolForCurrentTurn(
    input.ports,
    input.name,
    input.args,
  )).allowed;
}

function pathsOverlap(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  const a = normalize(left);
  const b = normalize(right);
  return !a || !b || a === "." || b === "." ||
    a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function inheritedReviewEvidence(
  ports: RuntimeV2ExecutionPortsInput,
  job: RuntimeV2SubagentJob,
): RuntimeV2EvidenceReference[] {
  if (job.taskKind !== "review") return [];
  return (aggregateForCurrentTurn(ports)?.evidence || [])
    .filter((evidence) =>
      job.allowedPaths.some((path) => pathsOverlap(evidence.target, path))
    )
    .slice(-16);
}

/** Return the interruption error only when the class exists in the loaded module graph. */
function asModelLaneResourceInterruption(error: unknown): ModelLaneResourceInterruption | null {
  return typeof ModelLaneResourceInterruption === "function" &&
      error instanceof ModelLaneResourceInterruption
    ? error
    : null;
}

function completedChildResult(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly summary: string;
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  readonly sourceEvidenceIds: ReadonlySet<string>;
  readonly stagedMutations: readonly RuntimeV2StagedChildMutation[];
}): RuntimeV2ChildResult {
  const report = compileRuntimeV2SubagentTextReport({
    summary: input.summary,
    evidence: input.evidence,
    inheritedEvidence: input.inheritedEvidence,
    sourceEvidence: input.evidence.filter((item) => input.sourceEvidenceIds.has(item.id)),
  });
  return {
    job: input.job,
    status: "completed",
    summary: report.summary,
    report,
    inheritedEvidence: input.inheritedEvidence,
    evidence: input.evidence,
    stagedMutations: input.stagedMutations,
  };
}

/** Build the terminal degraded/canceled/failed child result and close child telemetry. */
function childFailureResult(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly recoveryStalled: boolean;
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly error?: unknown;
  readonly telemetry?: { closedAt: number | null };
  readonly now: number;
}): RuntimeV2ChildResult {
  const deadlineExceeded = runtimeV2ChildDeadlineExceeded({ signal: input.signal, deadlineAt: input.deadlineAt });
  const canceled = input.signal.aborted && !deadlineExceeded;
  const resource = !canceled ? asModelLaneResourceInterruption(input.error)?.causeKind : undefined;
  const requestRejected = !canceled && classifyProviderRequestFailure(input.error)?.kind === "rejected";
  const status = canceled ? "canceled" : resource || input.evidence.length > 0 ? "degraded" : "failed";
  if (input.telemetry) input.telemetry.closedAt = input.now;
  return {
    job: input.job,
    status,
    ...(resource ? { resourceInterruption: resource } : {}),
    summary: (requestRejected ? "模型服务拒绝了子任务请求。" : "") + runtimeV2SubagentFailureSummary({
      canceled,
      recoveryStalled: input.recoveryStalled,
      deadlineExceeded,
      ...(resource ? { resource } : {}),
      evidence: input.evidence,
    }),
    report: null,
    inheritedEvidence: input.inheritedEvidence,
    evidence: input.evidence,
  };
}

async function runRuntimeV2Child(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly signal: AbortSignal;
}): Promise<RuntimeV2ChildResult> {
  const telemetry = input.ports.live.childTelemetry.get(input.job.id);
  const tools = filterRuntimeV2CapabilityRestrictedTools(input.ports, runtimeV2ChildTools(
    input.job,
    input.ports.context.skillCatalog,
  ));
  const aggregate = aggregateForCurrentTurn(input.ports);
  const allowAutomaticWorkspaceContext = !runtimeV2ToolCapabilityRestriction(input.ports, "get_project_skeleton") &&
    !runtimeV2ToolApprovalCapability(input.ports, "get_project_skeleton");
  const projectBaselineContext = allowAutomaticWorkspaceContext && isProjectBaselineForWorkspace(
    input.ports.context.projectBaselineContext,
    input.ports.context.runWorkspace || "",
  ) ? input.ports.context.projectBaselineContext : null;
  const context = buildRuntimeV2SubagentContextCapsule({
    aggregate,
    job: input.job,
    messages: input.ports.live.messages,
    effectFacts: deriveRuntimeV2ProviderEffectFacts(aggregate),
    workspace: input.ports.context.runWorkspace || "",
    projectBaselineContext,
    contextBudget:
      input.ports.context.runtimeContextBudget || undefined,
  });
  input.ports.logStoreEvent("runtime_v2_subagent_context_handoff", {
    turnId: input.job.run.turnId,
    runId: input.job.parentRunId,
    childRunId: input.job.run.runId,
    jobId: input.job.id,
    scopeKey: input.job.scopeKey,
    taskKind: input.job.taskKind || "explore",
    accessMode: input.job.accessMode || "read",
    implementationOperation: input.job.implementationOperation || null,
    implementationPlan:
      input.job.implementationPlan?.slice(0, 2_000) || null,
    objective: input.job.objective.slice(0, 1_000),
    allowedPaths: input.job.allowedPaths,
    parentContextChars: context.length,
    inheritedContext: context.length > 0,
  });
  const deadlineAt = runtimeV2ChildDeadlineAt(
    input.ports.lifecycleDeadlineAt,
  );
  const messages: AgentMessage[] = [{
    role: "system",
    content: [
      input.job.taskKind === "implement"
        ? "You are a transaction-scoped implementation child of the current MAIN turn."
        : "You are a read-only child of the current MAIN turn.",
      `Task kind: ${input.job.taskKind || "explore"}`,
      `Access mode: ${input.job.accessMode || "read"}`,
      `Role: ${input.job.role || (input.job.taskKind === "implement" ? "implementation owner" : "read-only reviewer")}`,
      `Allowed paths: ${input.job.allowedPaths.join(", ")}`,
      input.job.implementationOperation
        ? `Implementation operation: ${input.job.implementationOperation}`
        : "",
      input.job.implementationPlan
        ? `Parent implementation plan: ${input.job.implementationPlan}`
        : "",
      input.job.successCriteria
        ? `Success criteria: ${input.job.successCriteria}`
        : "",
      input.job.expectedOutput
        ? `Expected output: ${input.job.expectedOutput}`
        : "",
      input.job.taskKind === "implement"
        ? "You may stage coherent mutation calls matching the assigned operation and exclusive allowed_paths (one multi-file patch or one staged call per target file). Runtime stages each transaction without changing the live workspace; once every target is staged after CHILD_MUTATION_STAGED, cite its evidence ids and conclude. Do not broaden or redesign the parent plan."
        : input.job.taskKind === "review"
          ? "This child is read-only. Never request or simulate file changes. Verify actual source files rather than trusting summaries, in two stages: (1) Spec compliance—check for missing requirements, behavior drift, or out-of-scope edits against the objective and acceptance criteria; (2) Code quality—check compile/type/interface/inheritance contracts, edge cases, error handling, and whether tests verify real behavior instead of mocks or weak assertions. Format each distinct finding on its own line starting with [BLOCKING] for spec-breaking, compile/type/contract, or acceptance-breaking defects, or [ADVISORY] for clean confirmations and minor notes, citing exact file paths, symbols, or evidence ids."
          : "This child is read-only. Never request or simulate file changes.",
      input.job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN
        ? "Read the assigned source file yourself before drawing a conclusion and cite its source receipt. Keep findings advisory and scoped to the exact file."
        : "Use the parent context as current context; do not reread an unchanged fact merely to reconstruct the task.",
      input.job.taskKind === "validate" && !input.job.proactiveKey
        ? "You may use the provided finite validation tools. Your result is advisory until the parent validates the final mutation."
        : input.job.taskKind === "implement"
          ? "Use the provided read/search tools only for the assigned source, then stage one coherent mutation transaction. Final project validation remains the parent's responsibility."
          : "Use only the provided read/search tools.",
      "When the bounded task is answered, return one concise final summary in ordinary text. Cite supporting sources by their exact file paths or evidence ids. A file path must identify an unambiguous source actually read by this child; cite exact evidence ids for inherited context and other observations.",
      allowAutomaticWorkspaceContext && input.ports.context.workspaceInstructionContext
        ? [
            "LIVE_WORKSPACE_INSTRUCTIONS:",
            input.ports.context.workspaceInstructionContext,
          ].join("\n")
        : "",
      renderProjectBaselineContext(
        projectBaselineContext,
      ),
      renderSkillCatalogContext(
        input.ports.context.skillCatalog,
        skillCatalogContextCharBudget(
          input.ports.context.runtimeContextBudget?.contextLimit,
        ),
      ),
      renderExplicitSkillActivationContext(
        input.ports.context.skillCatalog,
        { maxChars: skillCatalogContextCharBudget(input.ports.context.runtimeContextBudget?.contextLimit) },
      ),
      context ? `PARENT_CONTEXT_CAPSULE:\n${context}` : "",
    ].filter(Boolean).join("\n"),
  }, {
    role: "user",
    content: input.job.objective,
  }];
  const inheritedEvidence = inheritedReviewEvidence(input.ports, input.job);
  const evidence: RuntimeV2EvidenceReference[] = [];
  const sourceEvidenceIds = new Set<string>();
  const stagedMutations: RuntimeV2StagedChildMutation[] = [];
  const observedTargets = new Set(
    runtimeV2SubagentInheritedSourceTargets({
      messages: input.ports.live.messages,
      effectFacts: deriveRuntimeV2ProviderEffectFacts(aggregate),
      workspace: input.ports.context.runWorkspace || "",
      allowedPaths: input.job.allowedPaths,
    }).map(normalizedRuntimeV2SubagentPath),
  );
  const fingerprints = new Set(
    inheritedEvidence.map((item) =>
      `${item.kind}:${item.target}:${item.version || "unversioned"}`
    ),
  );
  let ordinal = 0;
  let reportRepairAttempts = 0;
  let recoveryLease: RuntimeV2ChildRecoveryStallLease | null = null;
  let recoveryStalled = false;
  const rejectedClosedActionIdentities = new Set<string>();
  const rejectedClosedObservationFingerprints = new Set<string>();
  try {
    while (!input.signal.aborted && Date.now() < deadlineAt) {
      let result: RuntimeV2NormalizedProviderResult;
      try {
        result = await requestRuntimeV2ChildStep({
          ...input,
          messages,
          tools: allAllowedTargetsStaged(input.job.allowedPaths, stagedMutations)
            ? []
            : tools,
          responseMode: "action_or_final",
          deadlineAt,
          recoveryOccurrence: recoveryLease?.occurrence || 0,
        });
      } catch (error) {
        if (asModelLaneResourceInterruption(error) || classifyProviderRequestFailure(error)?.kind === "rejected") throw error;
        if (
          evidence.length + inheritedEvidence.length > 0 &&
          !input.signal.aborted
        ) break;
        throw error;
      }
      const calls = result.toolCalls;
      if (result.diagnostics.length > 0) {
        // The child hands incomplete work back without manufacturing a
        // report or replaying a large context through a report-only surface.
        input.ports.logStoreEvent("runtime_v2_subagent_incomplete_response", {
          turnId: input.job.run.turnId,
          runId: input.job.run.runId,
          jobId: input.job.id,
          evidenceCount: evidence.length,
          diagnosticCodes: result.diagnostics.map((item) => item.code),
        });
        break;
      }
      if (calls.length === 0) {
        const summary = result.visibleText || "";
        try {
          const completed = completedChildResult({
            job: input.job,
            summary,
            inheritedEvidence,
            evidence,
            sourceEvidenceIds,
            stagedMutations,
          });
          if (telemetry) telemetry.closedAt = input.ports.now();
          return completed;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (
            reason.startsWith("RUNTIME_V2_SUBAGENT_REPORT_INVALID") &&
            evidence.length + inheritedEvidence.length > 0 &&
            reportRepairAttempts < 1 &&
            !input.signal.aborted &&
            Date.now() < deadlineAt
          ) {
            reportRepairAttempts += 1;
            input.ports.logStoreEvent("runtime_v2_subagent_report_repair_requested", {
              turnId: input.job.run.turnId,
              runId: input.job.run.runId,
              jobId: input.job.id,
              evidenceCount: evidence.length,
              reason,
            });
            if (summary.trim()) messages.push(providerAssistantHistory(result) ?? { role: "assistant", content: summary });
            messages.push({
              role: "user",
              content: buildRuntimeV2SubagentReportRepairPrompt({
                evidence,
                inheritedEvidence,
                sourceEvidenceIds,
                hasPreviousSummary: Boolean(summary.trim()),
              }),
            });
            continue;
          }
          input.ports.logStoreEvent("runtime_v2_subagent_report_rejected", {
            turnId: input.job.run.turnId,
            runId: input.job.run.runId,
            jobId: input.job.id,
            evidenceCount: evidence.length,
            reason,
          });
          break;
        }
      }
      const acceptedCalls = boundRuntimeV2ChildToolCalls(
        calls,
        completedRuntimeV2ProviderToolCallIdentities(messages),
      );
      const acceptedCallIds = new Set(
        acceptedCalls.map((call) => call.id),
      );
      const closedActionLoopDetected =
        runtimeV2ChildClosedActionLoopDetected({
          calls,
          acceptedCallIds,
          previouslyRejectedIdentities:
            rejectedClosedActionIdentities,
        });
      const assistant = providerAssistantHistory(result) ?? {
        role: "assistant" as const,
        content: result.visibleText || "",
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      };
      messages.push(assistant);
      const appendToolResult = (callId: string, content: string) => {
        const providerToolCallId = providerToolResultId(assistant, callId);
        messages.push({ role: "tool", tool_call_id: callId, content,
          ...(providerToolCallId ? { providerToolCallId } : {}) });
      };
      const parallelReadCount = runtimeV2ParallelReadCount(calls);
      let progressed = false;
      let closedObservationLoopDetected = false;
      for (const call of calls) {
        if (!acceptedCallIds.has(call.id)) {
          rejectedClosedActionIdentities.add(
            runtimeV2ProviderToolCallIdentity(call),
          );
          appendToolResult(call.id,
            "REPEATED_ACTION_REJECTED: this exact action already completed in the current child boundary. Use retained evidence, choose a different missing source, or conclude.");
          continue;
        }
        if (!await childToolAllowed({
          job: input.job,
          ports: input.ports,
          name: call.name,
          args: { ...call.arguments },
        })) {
          appendToolResult(call.id,
            "TOOL_BLOCKED: this action is outside the child's read-only scope. Choose an allowed bounded action or conclude from inherited evidence.");
          continue;
        }
        if (MUTATION_CHILD_TOOL_NAMES.has(call.name)) {
          const evidenceId = runtimeV2ChildEvidenceId(
            input.job,
            ++ordinal,
          );
          const stage = await stageRuntimeV2ChildMutation({
            ports: input.ports,
            job: input.job,
            call,
            observedTargets,
            evidenceId,
          });
          if (!stage.allowed || !stage.staged) {
            appendToolResult(call.id, stage.message);
            continue;
          }
          const upsert = upsertStagedChildMutation(stagedMutations, stage.staged);
          if (!upsert.ok) {
            appendToolResult(call.id, upsert.message);
            continue;
          }
          if (upsert.replacedEvidenceId) {
            const oldIndex = evidence.findIndex((item) => item.id === upsert.replacedEvidenceId);
            if (oldIndex >= 0) evidence.splice(oldIndex, 1);
          }
          const stagedEvidence: RuntimeV2EvidenceReference = {
            id: evidenceId,
            kind: "subagent",
            target: stage.staged.targets.join(", "),
            version: `staged:${runtimeV2EvidenceVersion(JSON.stringify({
              toolName: stage.staged.toolName,
              targets: stage.staged.targets,
              baseVersions: stage.staged.baseVersions,
            }))}`,
          };
          evidence.push(stagedEvidence);
          fingerprints.add(
            `${stagedEvidence.kind}:${stagedEvidence.target}:${stagedEvidence.version}`,
          );
          progressed = true;
          appendToolResult(call.id, stage.message);
          input.ports.logStoreEvent(
            "runtime_v2_subagent_mutation_staged",
            {
              turnId: input.job.run.turnId,
              runId: input.job.run.runId,
              jobId: input.job.id,
              evidenceId,
              operation: input.job.implementationOperation,
              toolName: stage.staged.toolName,
              targets: stage.staged.targets,
            },
          );
          continue;
        }
        try {
          const target = getToolTarget(
            call.name,
            call.arguments,
          ) || call.name;
          const rawOutput = await executeTool(
            call.name,
            runtimeV2ContextBoundToolArguments(
              call.name,
              { ...call.arguments },
              input.ports.context.runtimeContextBudget,
              { parallelReadCount },
            ),
            input.ports.context.runWorkspace || "",
            input.ports.context.runSessionKey,
            {
              toolCatalog: authorizationFor(input.ports).toolCatalog,
              skillCatalog: input.ports.context.skillCatalog,
              ...(call.name === "read_file" ? { sourceReadIntent: sourceReadIntent(call.arguments) } : {}),
            },
          );
          const output = runtimeV2ChildToolOutputContent(
            call.name,
            rawOutput,
            input.ports.context.runtimeContextBudget,
            { parallelReadCount },
          );
          if (isSourceNavigationResult(rawOutput)) {
            appendToolResult(call.id, output);
            progressed = true;
            input.ports.logStoreEvent("runtime_v2_subagent_source_navigation", {
              turnId: input.job.run.turnId, runId: input.job.run.runId, jobId: input.job.id,
              navigationReason: rawOutput.reason, symbolCount: rawOutput.symbols?.length ?? 0, resultChars: output.length,
            });
            continue;
          }
          const isValidation = VALIDATION_CHILD_TOOL_NAMES.has(
            call.name,
          );
          const passed = isValidation
            ? isRuntimeV2ValidationPassed(call.name, rawOutput)
            : true;
          const readWindow = input.job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN && call.name === "read_file"
            ? extractExactReadFileWindow(output) : null;
          const sourceVersion = readWindow && normalizedRuntimeV2SubagentPath(readWindow.metadata.path) === normalizedRuntimeV2SubagentPath(target)
            ? readWindow.metadata.contentVersion : null;
          const version = isValidation
            ? runtimeV2ValidationEvidenceVersion(rawOutput)
            : sourceVersion || runtimeV2EvidenceVersion(output);
          const fingerprint =
            `subagent:${target}:${version || "unversioned"}`;
          if (call.name === "read_file") {
            observedTargets.add(normalizedRuntimeV2SubagentPath(target));
          }
          const isNewEvidence = !fingerprints.has(fingerprint);
          if (
            runtimeV2ChildClosedObservationLoopDetected({
              fingerprint,
              isNewEvidence,
              previouslyRejectedFingerprints:
                rejectedClosedObservationFingerprints,
            })
          ) {
            closedObservationLoopDetected = true;
          }
          const childEvidence: RuntimeV2EvidenceReference | null =
            isNewEvidence
              ? {
                  id: runtimeV2ChildEvidenceId(
                    input.job,
                    ++ordinal,
                  ),
                  kind: sourceVersion ? "source" : "subagent",
                  target,
                  version,
                }
              : null;
          if (childEvidence) {
            progressed = true;
            rejectedClosedObservationFingerprints.clear();
            fingerprints.add(fingerprint);
            evidence.push(childEvidence);
            if (call.name === "read_file") sourceEvidenceIds.add(childEvidence.id);
            input.ports.logStoreEvent(
              "runtime_v2_subagent_evidence_recorded",
              {
                turnId: input.job.run.turnId,
                runId: input.job.run.runId,
                jobId: input.job.id,
                evidenceId: childEvidence.id,
                target,
                validationPassed: isValidation ? passed : null,
              },
            );
          } else {
            rejectedClosedObservationFingerprints.add(fingerprint);
          }
          appendToolResult(call.id, [
              childEvidence
                ? `CHILD_EVIDENCE_ID: ${childEvidence.id}`
                : "CHILD_EVIDENCE_REPEAT",
              `TARGET: ${target}`,
              isValidation
                ? `VALIDATION_PASSED: ${passed}`
                : "",
              childEvidence
                ? output
                : [
                    `VERSION: ${version || "unversioned"}`,
                    "The unchanged result is already retained in this child context; use it or conclude instead of rereading it.",
                  ].join("\n"),
            ].filter(Boolean).join("\n"));
        } catch (error) {
          appendToolResult(call.id, `TOOL_FAILED: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (closedActionLoopDetected || closedObservationLoopDetected) {
        recoveryStalled = true;
        input.ports.logStoreEvent(
          closedObservationLoopDetected
            ? "runtime_v2_subagent_closed_observation_loop"
            : "runtime_v2_subagent_closed_action_loop",
          {
            turnId: input.job.run.turnId,
            runId: input.job.run.runId,
            jobId: input.job.id,
            actionIdentities: calls.map(
              runtimeV2ProviderToolCallIdentity,
            ),
            closedObservationLoopDetected,
            evidenceCount: evidence.length,
          },
        );
        break;
      }
      recoveryLease = advanceRuntimeV2ChildRecoveryStallLease({
        current: recoveryLease,
        progressed,
        now: input.ports.now(),
      });
      if (
        runtimeV2ChildRecoveryStallExpired(
          recoveryLease,
          input.ports.now(),
        )
      ) {
        recoveryStalled = true;
        input.ports.logStoreEvent(
          "runtime_v2_subagent_recovery_stall_reached",
          {
            turnId: input.job.run.turnId,
            runId: input.job.run.runId,
            jobId: input.job.id,
            occurrence: recoveryLease?.occurrence || 0,
            recoveryStartedAt: recoveryLease?.startedAt || null,
          },
        );
        break;
      }
    }
  } catch (error) {
    return childFailureResult({
      job: input.job,
      signal: input.signal,
      deadlineAt,
      recoveryStalled,
      evidence,
      inheritedEvidence,
      error,
      telemetry,
      now: input.ports.now(),
    });
  }
  return childFailureResult({
    job: input.job,
    signal: input.signal,
    deadlineAt,
    recoveryStalled,
    evidence,
    inheritedEvidence,
    telemetry,
    now: input.ports.now(),
  });
}

export async function startRuntimeV2Child(
  input: RuntimeV2ExecutionPortsInput,
  job: RuntimeV2SubagentJob,
  parentSignal: AbortSignal,
): Promise<RuntimeV2ChildResult> {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) abortFromParent();
  else parentSignal.addEventListener("abort", abortFromParent, { once: true });
  input.live.childAbortControllers.set(job.id, controller);
  const deadlineAt = runtimeV2ChildDeadlineAt(
    input.lifecycleDeadlineAt,
  );
  const timeout = Number.isFinite(deadlineAt)
    ? setTimeout(() => {
        controller.abort(new RuntimeV2ChildDeadlineError(
          "Runtime v2 child deadline exceeded.",
        ));
      }, Math.max(1, deadlineAt - Date.now()))
    : null;
  try {
    return await runRuntimeV2Child({
      job,
      ports: input,
      signal: controller.signal,
    });
  } finally {
    if (timeout) clearTimeout(timeout);
    parentSignal.removeEventListener("abort", abortFromParent);
    input.live.childAbortControllers.delete(job.id);
  }
}

/** Compatibility alias for callers persisted before implement/write jobs. */
export const startRuntimeV2ReadOnlyChild = startRuntimeV2Child;
