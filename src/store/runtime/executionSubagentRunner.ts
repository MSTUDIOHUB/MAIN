import type { AgentMessage } from "../../lib/agentMessages";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import { providerAssistantHistory, providerToolResultId } from "./providerChatHistory";
import { filterRuntimeV2CapabilityRestrictedTools, runtimeV2ToolCapabilityRestriction, runtimeV2ToolApprovalCapability } from "./executionAuthorizationContext";
import {
  renderExplicitSkillActivationContext,
  renderSkillCatalogContext,
  skillCatalogContextCharBudget,
} from "../../lib/agentSkills";
import { isProjectBaselineForWorkspace, renderProjectBaselineContext } from "../../lib/workspaceAdmission";
import { extractExactReadFileWindow, recordReadWindowCoverage } from "../../lib/readFileWindow";
import { beginSubagentLiveProgress, type SubagentLiveProgressHandle } from "../../lib/subagentLiveProgress";
import { bindSubagentControl } from "../../lib/subagentControl";
import { executeTool } from "../../lib/toolExecutor";
import { isSourceNavigationResult, sourceReadIntent } from "../../lib/sourceNavigation";
import { getToolTarget } from "../../lib/toolTarget";
import {
  advanceRuntimeV2ChildRecoveryStallLease,
  buildRuntimeV2SubagentReportRepairPrompt,
  isRuntimeV2AdvisoryDirectReviewJob,
  runtimeV2ChildRecoveryStallExpired,
  runtimeV2ChildEvidenceId,
  runtimeV2EvidenceVersion,
  type RuntimeV2EvidenceReference,
  type RuntimeV2ChildRecoveryStallLease,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime";
import {
  authorizationFor,
  runtimeV2ContextBoundToolArguments,
  runtimeV2ParallelReadCount,
  type RuntimeV2ChildResult,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import type { RuntimeV2StagedChildMutation } from "./executionTypes";
import { withRuntimeV2BudgetSnapshot } from "./contextBudgetRefresh";
import { aggregateForCurrentTurn } from "./executionAggregate";
import {
  deriveRuntimeV2ProviderEffectFacts,
} from "./executionProviderEffectFacts";
import {
  isRuntimeV2ValidationPassed,
  runtimeV2ValidationEvidenceVersion,
} from "./executionEvidence";
import { childAssignmentInstructions } from "./executionSubagentInstruction";
import { childToolAllowed } from "./executionSubagentAuthorization";
import { buildRuntimeV2SubagentContextCapsule } from "./executionSubagentContext";
import { runtimeV2ProviderReadIsMaterialized } from "./providerReadReceipts";
import { defaultReadWorkspaceFileVersion } from "./sessionSourceCarryover";
import { runtimeV2ParentEvidenceLabel } from "../../lib/runtime/subagentReport";
import { stageRuntimeV2ChildMutation } from "./executionSubagentMutation";
import {
  allAllowedTargetsStaged,
  upsertStagedChildMutation,
} from "./executionSubagentStaging";
import {
  normalizedRuntimeV2SubagentPath,
  runtimeV2SubagentPathsOverlap,
} from "./executionSubagentWriteScope";
import {
  completedRuntimeV2ProviderToolCallIdentities,
  runtimeV2ProviderToolCallIdentity,
} from "./providerToolSurface";
import {
  boundRuntimeV2ChildToolCalls,
  MUTATION_CHILD_TOOL_NAMES,
  runtimeV2ChildClosedActionLoopDetected,
  runtimeV2ChildClosedObservationLoopDetected,
  runtimeV2ChildDeadlineAt,
  runtimeV2ChildToolOutputContent,
  runtimeV2ChildTools,
  RuntimeV2ChildDeadlineError,
  VALIDATION_CHILD_TOOL_NAMES,
} from "./executionSubagentPolicy";
import {
  requestRuntimeV2ChildStep,
  type RuntimeV2ChildRecoveryContext,
  type RuntimeV2ChildStepResult,
} from "./executionSubagentProvider";
import {
  asModelLaneResourceInterruption,
  buildRuntimeV2ChildOutputRecoveryPrompt,
  childFailureResult,
  completedChildResult,
} from "./executionSubagentResult";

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

async function runRuntimeV2Child(input: {
  readonly progress: SubagentLiveProgressHandle;
  readonly control: ReturnType<typeof bindSubagentControl>;
  readonly job: RuntimeV2SubagentJob;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly signal: AbortSignal;
}): Promise<RuntimeV2ChildResult> {
  let decisionPorts: RuntimeV2ExecutionPortsInput | undefined = withRuntimeV2BudgetSnapshot(input.ports);
  const initialBudget = decisionPorts.context.runtimeContextBudget;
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
  const effectFacts = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const { context, inheritedEvidence, sourceVersions, sourceCoverage } = buildRuntimeV2SubagentContextCapsule({
    aggregate,
    job: input.job,
    messages: input.ports.live.messages,
    effectFacts,
    workspace: input.ports.context.runWorkspace || "",
    projectBaselineContext,
    contextBudget: initialBudget || undefined,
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
      ...childAssignmentInstructions(input.job, inheritedEvidence.length > 0),
      allowAutomaticWorkspaceContext && input.ports.context.workspaceInstructionContext
        ? [
            "LIVE_WORKSPACE_INSTRUCTIONS:",
            input.ports.context.workspaceInstructionContext,
          ].join("\n")
        : "",
      renderProjectBaselineContext(projectBaselineContext, undefined, !effectFacts.workspaceMayHaveChanged),
      renderSkillCatalogContext(
        input.ports.context.skillCatalog,
        skillCatalogContextCharBudget(initialBudget?.contextLimit),
        input.job.objective,
      ),
      renderExplicitSkillActivationContext(
        input.ports.context.skillCatalog,
        { maxChars: skillCatalogContextCharBudget(initialBudget?.contextLimit) },
      ),
      context ? `PARENT_CONTEXT_CAPSULE:\n${context}` : "",
    ].filter(Boolean).join("\n"),
  }, {
    role: "user",
    content: input.job.objective,
  }];
  const evidence: RuntimeV2EvidenceReference[] = [];
  const sourceEvidenceIds = new Set<string>();
  const stagedMutations: RuntimeV2StagedChildMutation[] = [];
  const observedVersions = new Map<string, string>();
  for (const [target, version] of sourceVersions ?? []) {
    observedVersions.set(normalizedRuntimeV2SubagentPath(target), version);
  }
  const readCoverage = new Map<string, Array<[number, number]>>();
  const fingerprints = new Set(
    inheritedEvidence.map((item) =>
      `${item.kind}:${item.target}:${item.version || "unversioned"}`
    ),
  );
  let ordinal = 0;
  let reportRepairUsed = false;
  let retryWithoutReasoning: RuntimeV2ChildStepResult["retryWithoutReasoning"];
  let outputRecoveryMode: RuntimeV2ChildStepResult["outputRecoveryMode"];
  let reasoningRecoveryLimitMs: number | undefined;
  let reasoningRetryUsed = false;
  let tier2ReasoningFallbackUsed = false;
  // Only accepted child evidence, a staged change or new user guidance
  // renews the reasoning window. A hint or an inherited read cannot.
  let reasoningBoundary = 0;
  let readPressure = { repeated: 0, fresh: 0, batches: 0 };
  let reasonCode: RuntimeV2ChildResult["reasonCode"];
  let recoveryLease: RuntimeV2ChildRecoveryStallLease | null = null;
  let recoveryStalled = false;
  const rejectedClosedActionIdentities = new Set<string>();
  const rejectedClosedObservationFingerprints = new Set<string>();
  function appendGuidance(notes: string[]) {
    reasoningBoundary++;
    reasoningRecoveryLimitMs = undefined;
    readPressure = { repeated: 0, fresh: 0, batches: 0 };
    messages.push({ role: "user", content:
      "Apply these user clarifications within your original assignment. Keep its scope, permissions and acceptance criteria. " +
      JSON.stringify(notes) });
    input.ports.logStoreEvent("runtime_v2_subagent_guidance_appended", {
      turnId: input.job.run.turnId, runId: input.job.run.runId, jobId: input.job.id, count: notes.length,
    });
  }
  try {
    while (!input.signal.aborted && Date.now() < deadlineAt) {
      const notes = input.control.takeGuidance();
      if (notes) appendGuidance(notes);
      // Retries and citation repair keep this decision's budget. A fresh
      // decision after tool results can adopt a completed parent refresh.
      const ports = decisionPorts ??= withRuntimeV2BudgetSnapshot(input.ports);
      const recoveryOccurrence = recoveryLease?.occurrence || 0;
      let recoveryContext: RuntimeV2ChildRecoveryContext | undefined;
      if (recoveryOccurrence > 0) {
        const observedTargetByNorm = new Map<string, string>();
        for (const allowed of input.job.allowedPaths) {
          observedTargetByNorm.set(normalizedRuntimeV2SubagentPath(allowed), allowed);
        }
        for (const item of sourceCoverage ?? []) {
          observedTargetByNorm.set(normalizedRuntimeV2SubagentPath(item.target), item.target);
        }
        const availableSourceTargets = [...new Set([
          ...(sourceCoverage ?? []).map((item) => item.target),
          ...[...observedVersions.keys()].map((norm) => observedTargetByNorm.get(norm) ?? norm),
        ])];
        const stagedTargets = [...new Set(stagedMutations.flatMap((item) => item.targets))];
        const remainingAllowedTargets = input.job.allowedPaths.filter((allowed) =>
          !stagedMutations.some((staged) =>
            staged.targets.some((target) => runtimeV2SubagentPathsOverlap(allowed, target)),
          ),
        );
        const unreadAllowedTargets =
          input.job.taskKind === "implement" && input.job.implementationOperation !== "create"
            ? remainingAllowedTargets.filter((allowed) =>
                !observedVersions.has(normalizedRuntimeV2SubagentPath(allowed)),
              )
            : [];
        recoveryContext = {
          availableSourceTargets,
          inheritedEvidenceIds: inheritedEvidence.slice(0, 12).map((item) => runtimeV2ParentEvidenceLabel(item.id)),
          stagedTargets,
          remainingAllowedTargets,
          unreadAllowedTargets,
          canStageMutations:
            input.job.taskKind === "implement" &&
            input.job.accessMode === "write" &&
            remainingAllowedTargets.length > 0 &&
            (input.job.implementationOperation === "create" ||
              unreadAllowedTargets.length < remainingAllowedTargets.length),
        };
      }
      let result: RuntimeV2ChildStepResult;
      const priorOutputRecoveryMode = outputRecoveryMode;
      try {
        result = await requestRuntimeV2ChildStep({
          ...input,
          ports,
          messages,
          tools,
          responseMode: "action_or_final",
          retryWithoutReasoning,
          outputRecoveryMode,
          reasoningRecoveryLimitMs,
          reasoningBoundary,
          readPressure: readPressure.batches > 1 && readPressure.repeated >= readPressure.fresh
            ? readPressure : undefined,
          deadlineAt,
          recoveryOccurrence,
          recoveryContext,
        });
        // A citation repair or another action may share the negotiated
        // transport. Only the actual retry consumes its private allowance.
        reasoningRecoveryLimitMs = undefined;
        if (priorOutputRecoveryMode === "tier2_disable_reasoning") {
          retryWithoutReasoning = undefined;
          outputRecoveryMode = undefined;
        } else if (outputRecoveryMode === "lower_reasoning_effort") {
          outputRecoveryMode = "bounded_feedback";
        }
      } catch (error) {
        if (asModelLaneResourceInterruption(error) || classifyProviderRequestFailure(error)?.kind === "rejected") throw error;
        if (
          evidence.length + inheritedEvidence.length > 0 &&
          !input.signal.aborted
        ) break;
        throw error;
      }
      input.signal.throwIfAborted();
      const calls = result.toolCalls;
      if (result.diagnostics.length > 0) {
        input.ports.logStoreEvent("runtime_v2_subagent_incomplete_response", {
          turnId: input.job.run.turnId,
          runId: input.job.run.runId,
          jobId: input.job.id,
          evidenceCount: evidence.length,
          diagnosticCodes: result.diagnostics.map((item) => item.code),
        });
        if (result.diagnostics.some(item => item.code === "output_truncated")) {
          // Never append a partial answer or call. Start from the last complete
          // observation, once until further progress, under the same deadline and lane policy.
          // Reasoning that ends before any action can recover without prior
          // evidence when the child still has something to act on.
          const canRetryWithoutEvidence = result.reasoningOnlyTruncation === true &&
            (tools.length > 0 || inheritedEvidence.length > 0);
          if (result.retryWithoutReasoning && !reasoningRetryUsed &&
              (evidence.length > 0 || canRetryWithoutEvidence) &&
              !input.signal.aborted && Date.now() < deadlineAt) {
            reasoningRetryUsed = true;
            retryWithoutReasoning = result.retryWithoutReasoning;
            outputRecoveryMode = result.outputRecoveryMode;
            reasoningRecoveryLimitMs = result.reasoningRecoveryLimitMs;
            input.ports.logStoreEvent("runtime_v2_subagent_reasoning_retry", {
              turnId: input.job.run.turnId, runId: input.job.run.runId, parentRunId: input.job.parentRunId,
              jobId: input.job.id, transport: retryWithoutReasoning.variant, evidenceCount: evidence.length,
              recoveryMode: outputRecoveryMode || "disable_reasoning",
              ...(result.truncationReason ? { truncationReason: result.truncationReason } : {}),
            });
            messages.push({
              role: "user",
              content: buildRuntimeV2ChildOutputRecoveryPrompt({
                taskKind: input.job.taskKind,
                evidenceCount: evidence.length,
                inheritedEvidenceCount: inheritedEvidence.length,
                truncationReason: result.truncationReason,
              }),
            });
            continue;
          }
          if (result.tier2ReasoningOffFallback && !tier2ReasoningFallbackUsed &&
              (evidence.length > 0 || canRetryWithoutEvidence) &&
              !input.signal.aborted && Date.now() < deadlineAt) {
            tier2ReasoningFallbackUsed = true;
            retryWithoutReasoning = result.tier2ReasoningOffFallback;
            outputRecoveryMode = "tier2_disable_reasoning";
            reasoningRecoveryLimitMs = undefined;
            input.ports.logStoreEvent("runtime_v2_subagent_reasoning_retry", {
              turnId: input.job.run.turnId, runId: input.job.run.runId, parentRunId: input.job.parentRunId,
              jobId: input.job.id, transport: retryWithoutReasoning.variant, evidenceCount: evidence.length,
              recoveryMode: "tier2_reasoning_off_fallback",
              ...(result.truncationReason ? { truncationReason: result.truncationReason } : {}),
            });
            continue;
          }
          reasonCode = result.truncationReason === "reasoning_repetition" ? "reasoning_repetition" :
            result.truncationReason === "reasoning_only_timeout" ? "reasoning_timeout" : "output_truncated";
        }
        break;
      }
      if (calls.length === 0) {
        const summary = result.visibleText || "";
        // A clarification that arrived during the final stream still gets
        // one decision. Do not replay calls, change the scope or reset leases.
        const pending = input.control.takeGuidance();
        if (pending) {
          if (summary.trim()) messages.push(providerAssistantHistory(result) ?? { role: "assistant", content: summary });
          appendGuidance(pending);
          continue;
        }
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
            !reportRepairUsed &&
            !input.signal.aborted &&
            Date.now() < deadlineAt
          ) {
            reportRepairUsed = true;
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
                previousSummary: summary,
                rejectionReason: reason,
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
      // A citation correction stays on the recovered decision. Once the
      // child takes a fresh action, later steps use the normal model settings.
      // Recovery mode persists until the child makes real progress.
      decisionPorts = undefined;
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
      let repeated = 0, fresh = 0;
      let progressed = false;
      let closedObservationLoopDetected = false;
      const newlyRejectedReusedFingerprints = new Set<string>();
      for (const call of calls) {
        input.signal.throwIfAborted();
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
          ports,
          name: call.name,
          args: { ...call.arguments },
        })) {
          appendToolResult(call.id, input.job.taskKind === "implement"
            ? "TOOL_BLOCKED: use only the assigned files and permitted operation. The parent owns any action requiring additional approval."
            : "TOOL_BLOCKED: this action is outside the child's read-only scope. Choose an allowed bounded action or conclude from inherited evidence.");
          continue;
        }
        // Reuse only exact windows actually delivered to this child. A direct
        // contract review requires its own observation. A version probe is
        // never a child citation, a write lease or a fresh progress event.
        const workspace = ports.context.runWorkspace;
        if (call.name === "read_file" && workspace && sourceCoverage?.length &&
            !isRuntimeV2AdvisoryDirectReviewJob(input.job) &&
            !call.arguments.selector && !call.arguments.__raw) {
          const source = sourceCoverage.find(item => runtimeV2ProviderReadIsMaterialized(call, [item], workspace));
          const proof = source && inheritedEvidence.find(item => item.kind === "source" &&
            item.target === source.target && item.version === source.version);
          if (source && proof && observedVersions.get(normalizedRuntimeV2SubagentPath(source.target)) === source.version &&
              await defaultReadWorkspaceFileVersion(source.target, workspace) === source.version) {
            input.signal.throwIfAborted();
            repeated++;
            const reuseFingerprint = `parent_reused:${source.target}:${source.version}`;
            if (
              runtimeV2ChildClosedObservationLoopDetected({
                fingerprint: reuseFingerprint,
                isNewEvidence: false,
                previouslyRejectedFingerprints: rejectedClosedObservationFingerprints,
              })
            ) {
              closedObservationLoopDetected = true;
            } else {
              newlyRejectedReusedFingerprints.add(reuseFingerprint);
            }
            const label = runtimeV2ParentEvidenceLabel(proof.id);
            const remainingTargets = input.job.taskKind === "implement" && input.job.accessMode === "write"
              ? input.job.allowedPaths.filter((allowed) =>
                  !stagedMutations.some((staged) =>
                    staged.targets.some((target) => runtimeV2SubagentPathsOverlap(allowed, target)),
                  ),
                )
              : [];
            const implementHint = remainingTargets.length > 0
              ? ` You already have the current source for ${source.target}; stage your ${input.job.implementationOperation || "edit"} on [${remainingTargets.join(", ")}] or report the exact missing evidence/blocker instead of rereading.`
              : "";
            appendToolResult(
              call.id,
              `PARENT_EVIDENCE_REUSED: ${label} covers this request in PARENT_CONTEXT_CAPSULE. Cite ${label} for these unchanged lines.${implementHint}`,
            );
            input.ports.logStoreEvent("runtime_v2_subagent_source_reused", {
              turnId: input.job.run.turnId, runId: input.job.parentRunId, jobId: input.job.id,
              target: source.target, sourceVersion: source.version, evidenceId: label,
            });
            continue;
          }
          input.signal.throwIfAborted();
        }
        if (MUTATION_CHILD_TOOL_NAMES.has(call.name)) {
          const evidenceId = runtimeV2ChildEvidenceId(
            input.job,
            ++ordinal,
          );
          const path = call.arguments.path;
          const finishStage = input.progress.beginTool(call.name,
            typeof path === "string" && input.job.allowedPaths.includes(path) ? path : undefined);
          let stage;
          try {
            stage = await stageRuntimeV2ChildMutation({
              ports,
              job: input.job,
              call,
              observedVersions,
              evidenceId,
            });
          } finally {
            finishStage();
          }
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
          reasoningBoundary++;
          fingerprints.add(
            `${stagedEvidence.kind}:${stagedEvidence.target}:${stagedEvidence.version}`,
          );
          progressed = true;
          const allStaged = allAllowedTargetsStaged(input.job.allowedPaths, stagedMutations);
          const remainingTargets = input.job.allowedPaths.filter((allowed) =>
            !stagedMutations.some((staged) =>
              staged.targets.some((target) => runtimeV2SubagentPathsOverlap(allowed, target)),
            ),
          );
          const frontierNote = allStaged
            ? "All assigned target files are now staged. Do not call additional tools unless correcting a defect in a staged target; return your concise final summary now citing the staged evidence id(s)."
            : remainingTargets.length > 0
              ? `Remaining un-staged allowed targets: ${remainingTargets.join(", ")}. Stage them or conclude with your staged evidence id(s).`
              : "";
          appendToolResult(call.id, frontierNote ? `${stage.message}\n${frontierNote}` : stage.message);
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
        const shortTarget = call.name === "load_skill"
          ? call.arguments.operation === "list" ? undefined : call.arguments.skill_id
          : call.arguments.path;
        const finishTool = input.progress.beginTool(call.name, shortTarget);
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
              ports.context.runtimeContextBudget,
              { parallelReadCount },
            ),
            ports.context.runWorkspace || "",
            ports.context.runSessionKey,
            {
              toolCatalog: authorizationFor(ports).toolCatalog,
              skillCatalog: ports.context.skillCatalog,
              skipSessionToolUnlock: true,
              ...(call.name === "read_file" ? { sourceReadIntent: sourceReadIntent(call.arguments) } : {}),
            },
          );
          const output = runtimeV2ChildToolOutputContent(
            call.name,
            rawOutput,
            ports.context.runtimeContextBudget,
            { parallelReadCount },
          );
          if (isSourceNavigationResult(rawOutput)) {
            appendToolResult(call.id, output);
            const key = `navigation:${target}:${runtimeV2EvidenceVersion(output)}`;
            if (!fingerprints.has(key)) progressed = true;
            fingerprints.add(key);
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
          const readWindow = call.name === "read_file" ? extractExactReadFileWindow(output) : null;
          const source = readWindow && normalizedRuntimeV2SubagentPath(readWindow.metadata.path) === normalizedRuntimeV2SubagentPath(target)
            ? readWindow.metadata : null;
          const sourceVersion = isRuntimeV2AdvisoryDirectReviewJob(input.job)
            ? source?.contentVersion : null;
          const version = isValidation
            ? runtimeV2ValidationEvidenceVersion(rawOutput)
            : sourceVersion || runtimeV2EvidenceVersion(output);
          const fingerprint = `subagent:${target}:${source?.contentVersion || version || "unversioned"}`;
          if (source?.contentVersion) observedVersions.set(normalizedRuntimeV2SubagentPath(target), source.contentVersion);
          // A file version identifies its bytes, not which ranges the child has seen.
          const isNewEvidence = (source && recordReadWindowCoverage(readCoverage, fingerprint, source)) ||
            !fingerprints.has(fingerprint);
          if (source) {
            if (isNewEvidence) fresh++;
            else repeated++;
          }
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
                  ...(source?.contentVersion && input.job.accessMode === "read" && input.job.scopeKey?.startsWith("model-read:")
                    ? { childReadVersion: source.contentVersion } : {}),
                }
              : null;
          if (childEvidence) {
            progressed = true;
            fingerprints.add(fingerprint);
            evidence.push(childEvidence);
            reasoningBoundary++;
            if (source) input.progress.observeSource(source.path);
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
        } finally {
          finishTool();
        }
      }
      if (calls.some(call => MUTATION_CHILD_TOOL_NAMES.has(call.name) || VALIDATION_CHILD_TOOL_NAMES.has(call.name)) ||
          (!repeated && progressed)) readPressure = { repeated: 0, fresh: 0, batches: 0 };
      else if (repeated) readPressure = {
        repeated: readPressure.repeated + repeated, fresh: readPressure.fresh + fresh, batches: readPressure.batches + 1,
      };
      if (progressed) {
        reasoningRetryUsed = false;
        tier2ReasoningFallbackUsed = false;
        retryWithoutReasoning = undefined;
        outputRecoveryMode = undefined;
        reportRepairUsed = false;
        rejectedClosedActionIdentities.clear();
        rejectedClosedObservationFingerprints.clear();
      } else {
        for (const fingerprint of newlyRejectedReusedFingerprints) {
          rejectedClosedObservationFingerprints.add(fingerprint);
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
      language: input.ports.context.phaseLanguage,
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
    reasonCode,
    language: input.ports.context.phaseLanguage,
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
          "Runtime child deadline exceeded.",
        ));
      }, Math.max(1, deadlineAt - Date.now()))
    : null;
  const control = bindSubagentControl(job.run, job.id, controller);
  const progress = beginSubagentLiveProgress(job.run, job.id, parentSignal, input.live.childProgress);
  controller.signal.addEventListener("abort", progress.close, { once: true });
  try {
    const result = await runRuntimeV2Child({
      job,
      ports: input,
      signal: controller.signal,
      progress,
      control,
    });
    // The parent's Promise.all and transaction checks still have to finish.
    progress.awaitJoin();
    return result;
  } catch (error) {
    progress.close();
    throw error;
  } finally {
    control.close();
    controller.signal.removeEventListener("abort", progress.close);
    if (timeout) clearTimeout(timeout);
    parentSignal.removeEventListener("abort", abortFromParent);
    if (input.live.childAbortControllers.get(job.id) === controller) input.live.childAbortControllers.delete(job.id);
  }
}

/** Compatibility alias for callers persisted before implement/write jobs. */
export const startRuntimeV2ReadOnlyChild = startRuntimeV2Child;
