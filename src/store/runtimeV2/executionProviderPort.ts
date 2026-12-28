import { runtimeV2MaterializedSourceCoversMutation } from "./correctiveMutationPolicy";
import { bindMainLaunch } from "./executionMainPolicy";
import { bindSessionDraft, refreshSessionActions } from "./sessionWork";
import { collaborationRole } from "./sessionCollaborationTools";
import { activeCollaboration, COORDINATE_SESSIONS, hasOutstandingSessionWork } from "../../lib/sessionCollaboration";
import { runtimeV2ProviderCachedPageAlreadyVisible, runtimeV2ProviderOmittedKnowledgeCanReplay } from "./providerReadReceipts";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { runtimeV2ContractSlotForCall, runtimeV2ContractValidationAttempts } from "../../lib/runtime-v2/executionContractCoverage";
import { parseSourceNavigationReceipt } from "../../lib/sourceNavigation";
import { withRuntimeV2BudgetSnapshot } from "./contextBudgetRefresh";
import { sha256Hex } from "../../lib/sha256";
import { runtimeV2BoundEditorObservation } from "./executionAuthorizationContext";
import { UNITY_GAME_VIEW_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { runtimeV2UnityGameViewMessage } from "./executionUnityGameView";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { normalizePreparedWorkspaceRead } from "./preparedReadOnlyResponse";
import {
  providerActionEpochExhausted,
  recordProviderTransportAttempt,
  isRuntimeV2ProviderProtocolError,
  RuntimeV2ProviderTransportsUnavailableError,
  isRuntimeV2LifecycleDeadlineError,
  runtimeV2ProviderAttemptFailure,
  selectNextProviderTransportAttempt,
  type ProviderPort,
  type RuntimeV2TransportVariant,
} from "../../lib/runtime-v2";
import {
  appendRuntimeV2RejectedToolCallBatchHistory,
  appendRuntimeV2ProviderFeedbackHistory,
  aggregateForCurrentTurn,
  baseProviderProfile,
  deriveRuntimeV2ProviderEffectFacts,
  providerToolDefinitionsForCommand,
  recordLiveRuntimeV2ProviderResult,
  runtimeV2ParallelReadCount,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import {
  boundRuntimeV2ProviderToolCalls,
  completedRuntimeV2ProviderToolCallIdentities,
  runtimeV2ProviderCachedReadCanReplay,
  runtimeV2ProviderReusableReadReceipt,
  runtimeV2ProviderToolCallIdentity,
  scopeRuntimeV2ProviderToolCallIds,
} from "./providerToolSurface";
import {
  assertRuntimeV2ProviderRequestDeadline,
  executeRuntimeV2ProviderWithDeadline,
} from "./executionProviderDeadline";
import { classifyAndRecordRuntimeV2ProviderAttemptError } from "./executionProviderErrorClassification";
import { requestRuntimeV2ProviderWithEmptySurface } from "./executionProviderEmptySurface";
import {
  requestRuntimeV2ProviderOnce,
  runtimeV2ExecutionProviderOutputTokenLimit,
  runtimeV2ProviderProtocolError,
} from "./executionProviderRequest";
import { runtimeV2ExecutionProviderDeadlineAt } from "./executionProviderRequestPolicy";
import { normalizeRuntimeV2ProviderToolCalls } from "./executionProviderTools";
import { admitRuntimeV2BatchWithReadBudget, resolvePreliminaryRuntimeV2ReadShare } from "./executionBatchReadBudget";
import { buildRuntimeV2UnexecutedActionReceipts } from "./executionProviderFeedback";
import {
  rejectRuntimeV2InvalidCorrectiveSourceRead,
  rejectRuntimeV2InvalidProviderToolArguments,
  rejectRuntimeV2UnexpectedProviderTool,
  rejectRuntimeV2FailedPredecessor,
  rejectRuntimeV2MixedQuestionBatch,
} from "./executionProviderSurfaceRejection";
import { providerAssistantHistory, withProviderToolCallIds } from "./providerChatHistory";

export { runtimeV2RepeatedActionFeedback } from "./executionProviderFeedback";
export { runtimeV2ExecutionProviderDeadlineAt };

export function createRuntimeV2ProviderPort(
  ports: RuntimeV2ExecutionPortsInput,
): ProviderPort {
  let preparedChatAnswer = ports.context.preparedChatAnswer;
  let preparedWorkspaceRead = ports.context.preparedWorkspaceRead;
  let consecutiveMemberFailures = 0;
  return {
    async request({ command, signal, deferPresentationCleanup }) {
      signal.throwIfAborted();
      const input = withRuntimeV2BudgetSnapshot(ports);
      input.live.parentDecisionBudget = input.context.runtimeContextBudget;
      input.logStoreEvent("runtime_v2_provider_request_timing", {
        turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
        phase: command.phase, stage: "provider_entered",
      });
      const state = input.get();
      if (!input.live.providerLaneProfile) {
        input.live.providerLaneProfile = baseProviderProfile(state);
      }
      const profile = {
        ...input.live.providerLaneProfile,
        schemaVersion: "provider-lane.v1" as const,
        // Execute always lets the provider choose between a structured action
        // and an ordinary no-tool response. Completion remains evidence-gated.
        requiredToolChoice: false,
      };
      const tools = providerToolDefinitionsForCommand(input, command);
      const preparedAnswer = preparedChatAnswer;
      preparedChatAnswer = undefined;
      const allowedToolNames = tools.map((tool) => tool.function.name);
      input.live.advertisedToolNames = new Set(allowedToolNames);
      const requestDeadlineAt = runtimeV2ExecutionProviderDeadlineAt(
        Date.now(),
        input.lifecycleDeadlineAt,
      );
      assertRuntimeV2ProviderRequestDeadline({
        ports: input,
        command,
        requestDeadlineAt,
        transport: null,
      });
      const workspace = String(input.context.runWorkspace || "").trim();
      const preparedRead = preparedWorkspaceRead && (command.payload.mode === "analyze" || command.payload.mode === "execute") && workspace
        ? normalizePreparedWorkspaceRead(preparedWorkspaceRead, tools, workspace)
        : null;
      preparedWorkspaceRead = undefined;

      if (tools.length === 0) {
        return requestRuntimeV2ProviderWithEmptySurface({
          ports: input,
          command,
          requestDeadlineAt,
          signal,
          preparedChatAnswer: command.payload.mode === "chat" ? preparedAnswer : undefined,
        });
      }

      let epoch: {
        actionKey: string;
        attempted: readonly RuntimeV2TransportVariant[];
      } = {
        actionKey: command.idempotencyKey,
        attempted: [],
      };
      if (providerActionEpochExhausted(profile, epoch)) {
        // The adapter profile produced no compatible candidate before any
        // request was attempted. This structured capability fact, rather than
        // a nullish promise rejection, is the only hard transport boundary.
        throw new RuntimeV2ProviderTransportsUnavailableError();
      }
      let lastError: unknown = null;
      let rebuiltInput = false;
      while (
        !Number.isFinite(requestDeadlineAt) ||
        Date.now() < Number(requestDeadlineAt)
      ) {
        const preparedResult = epoch.attempted.length === 0 ? preparedRead : null;
        const attempt = selectNextProviderTransportAttempt(profile, epoch);
        if (!attempt) break;
        epoch = recordProviderTransportAttempt(epoch, attempt);
        const hasFallback =
          selectNextProviderTransportAttempt(profile, epoch) !== null;
        // A fallback is a capability negotiation path after an explicit
        // protocol error, not a retry for a slow or timed-out request.
        // Therefore the current supported transport is never interrupted by a
        // shorter adapter retry timer.
        try {
          const { reasoningActionScope, nextRequestReadBudget, canConcludeWithProse, canReportPartial, ...providerResult } = await executeRuntimeV2ProviderWithDeadline<Awaited<ReturnType<typeof requestRuntimeV2ProviderOnce>>>({
            ports: input,
            command,
            requestDeadlineAt,
            transport: attempt.variant,
            signal,
            task: (request) => {
              if (!preparedResult) input.logStoreEvent("runtime_v2_provider_request_opened", {
                turnId: command.run.turnId,
                runId: command.run.runId,
                commandKey: command.idempotencyKey,
                phase: command.phase,
                transport: attempt.variant,
                allowedToolNames,
                hasFallback,
                timeoutMs: request.timeoutMs ?? null,
                maxOutputTokens: runtimeV2ExecutionProviderOutputTokenLimit(
                  command,
                  attempt.textEnvelope,
                  input.context.runtimeContextBudget,
                  input.live.latestProviderActionWindow,
                ),
              });
              return requestRuntimeV2ProviderOnce({
                preparedRead: preparedResult,
                allowInputRebuild: epoch.attempted.length === 1,
                onInputRebuild: () => { rebuiltInput = true; },
                live: input.live,
                ports: input,
                command,
                tools,
                textEnvelope: attempt.textEnvelope,
                toolChoice: attempt.toolChoice,
                signal: request.signal,
                timeoutMs: request.timeoutMs,
                deferPresentationCleanup,
              });
            },
          });
          signal.throwIfAborted();
          consecutiveMemberFailures = 0;
          let result = {
            ...providerResult,
            toolCalls: normalizeRuntimeV2ProviderToolCalls(
              providerResult.toolCalls,
              tools,
              input.context.runWorkspace,
            ),
          };
          if (result.toolCalls.length > 0 && !preparedResult) {
            input.live.provenStructuredToolTransports.add(attempt.variant);
          }
          const truncated = result.diagnostics.find(diagnostic => diagnostic.code === "output_truncated");
          if (result.toolCalls.length === 0 && truncated) {
            const protocolError = runtimeV2ProviderProtocolError({
              ports: input,
              command,
              code: "output_truncated",
              detail: truncated.message,
              requestedToolNames: [],
              allowedToolNames,
            });
            appendRuntimeV2ProviderFeedbackHistory(input.live, {
              // A length-truncated draft is not a conclusion and often
              // contains a long unfinished analysis. Keep only the causal
              // transport fact so the retry does not inflate its own prompt.
              visibleText: "",
              code: "output_truncated",
              // The next request owns its tool list and action requirements.
              feedback: protocolError.message,
            });
            throw protocolError;
          }
          const surfaceRejection = rejectRuntimeV2UnexpectedProviderTool({
            ports: input,
            command,
            tools,
            result,
          });
          if (surfaceRejection) return surfaceRejection;
          const mixedQuestion = rejectRuntimeV2MixedQuestionBatch({ ports: input, command, result });
          if (mixedQuestion) return mixedQuestion;
          const argumentRejection =
            rejectRuntimeV2InvalidProviderToolArguments({
              ports: input,
              command,
              tools,
              result,
            });
          if (argumentRejection) return argumentRejection;
          if (!result.toolCalls.length && allowedToolNames.includes(COORDINATE_SESSIONS) &&
              hasOutstandingSessionWork(activeCollaboration(input.get(), command.run.turnId))) {
            // Preserve the provider's native replay. A prose answer cannot
            // discharge a member, confirm a write, or silently drop a draft.
            return recordLiveRuntimeV2ProviderResult(input, command, { ...result, visibleText: "",
              diagnostics: [...result.diagnostics, { code: "session_work_outstanding", retryable: true,
                message: "The batch still has outstanding work. Call coordinate_sessions to wait, review drafts, reassign a failed task or take it over. Verify before giving a final report." }] },
              tools, attempt.variant, false, providerResult.visibleText?.length ?? 0);
          }
          const owner = aggregateForCurrentTurn(input);
          const sessionEdits = new Map<string, import("../../lib/sessionCollaboration").SessionDraft>();
          if (result.toolCalls.length) result = { ...result, toolCalls: result.toolCalls.map(call =>
            bindSessionDraft(input, bindMainLaunch(owner, call), sessionEdits)) };
          const providerEffectFacts = deriveRuntimeV2ProviderEffectFacts(owner);
          const correctiveSourceRejection =
            rejectRuntimeV2InvalidCorrectiveSourceRead({
              ports: input,
              command,
              result,
              effects: providerEffectFacts,
            });
          if (correctiveSourceRejection) {
            return correctiveSourceRejection;
          }
          if (input.live.latestProviderActionWindow === "corrective_source") {
            result = { ...result, toolCalls: result.toolCalls.map((call) => call.name === "read_file"
              ? { ...call, arguments: { ...call.arguments, view: "source" } } : call) };
          }
          const coveredReadReceipts = new Map(
            result.toolCalls.flatMap((call) => {
              const receipt =
                runtimeV2ProviderReusableReadReceipt(
                  call,
                  input.live.messages,
                  providerEffectFacts,
                );
              return receipt
                ? [[
                    runtimeV2ProviderToolCallIdentity(call),
                    receipt,
                  ] as const]
                : [];
            }),
          );
          const schedulingCalls = result.toolCalls.map(call => runtimeV2BoundEditorObservation(input, call.name, call.arguments)
            ? { ...call, boundEditorObservation: true as const } : call);
          const staticReadWindowChars = input.live.parentDecisionBudget?.readWindowChars ?? 12_000;
          const readShare = resolvePreliminaryRuntimeV2ReadShare({
            schedulingCalls, coveredReadReceipts, providerResult, nextRequestReadBudget, staticReadWindowChars,
            assistantReasoning: input.live.latestProviderAssistantReasoning,
          });
          result = { ...result, toolCalls: schedulingCalls };
          const completedIdentities = new Set(
            completedRuntimeV2ProviderToolCallIdentities(
              input.live.messages,
              providerEffectFacts,
            ),
          );
          for (const rejected of providerEffectFacts.rejectedActionIdentities) completedIdentities.delete(rejected);
          const activeAggregate = aggregateForCurrentTurn(input);
          const activeContract = activeAggregate ? deriveRuntimeV2ExecutionContract(activeAggregate) : null;
          if (activeAggregate && activeContract) {
            const attemptedSlots = runtimeV2ContractValidationAttempts(activeAggregate, activeContract);
            for (const call of schedulingCalls) {
              const slot = runtimeV2ContractSlotForCall(
                activeContract,
                call.name,
                call.arguments,
                input.context.runWorkspace || activeAggregate.turn.workspaceKey,
              );
              if (slot && !attemptedSlots.has(slot.slotId)) {
                completedIdentities.delete(runtimeV2ProviderToolCallIdentity(call));
              }
            }
          }
          if (schedulingCalls.some(call => call.name === UNITY_GAME_VIEW_TOOL) &&
              !runtimeV2UnityGameViewMessage(aggregateForCurrentTurn(input), command.run, input.live.unityGameViewCapture)) {
            completedIdentities.delete(runtimeV2ProviderToolCallIdentity({ name: UNITY_GAME_VIEW_TOOL, arguments: {} }));
          }
          for (const call of schedulingCalls) {
            if (call.name === WAIT_COMMAND_JOB) {
              completedIdentities.delete(runtimeV2ProviderToolCallIdentity(call));
              continue;
            }
            // Selectors and version checks must run against the current file rather than reusing stale line anchors.
            if (call.name === "read_file" && (call.arguments.symbol || call.arguments.expected_version)) {
              completedIdentities.delete(runtimeV2ProviderToolCallIdentity(call));
              continue;
            }
            const identity = runtimeV2ProviderToolCallIdentity(call);
            const navigation = parseSourceNavigationReceipt(coveredReadReceipts.get(identity));
            if (navigation?.truncated && (navigation.windowChars ?? Infinity) < Math.min(readShare, 8_000) &&
                !navigation.symbols?.length && !navigation.overview) {
              coveredReadReceipts.delete(identity);
              completedIdentities.delete(identity);
              continue;
            }
            if (
              !coveredReadReceipts.has(
                runtimeV2ProviderToolCallIdentity(call),
              ) ||
              !runtimeV2ProviderCachedReadCanReplay(call)
            ) {
              continue;
            }
            completedIdentities.delete(
              runtimeV2ProviderToolCallIdentity(call),
            );
          }
          const skillWindows = runtimeV2TranscriptSkillGuidanceWindows(input.live.messages);
          for (const call of schedulingCalls.filter(call => call.name === "load_skill")) {
            const identity = runtimeV2ProviderToolCallIdentity(call);
            const prior = skillWindows.filter(window => runtimeV2ProviderToolCallIdentity({
              name: window.call.function.name, arguments: JSON.parse(window.call.function.arguments),
            }) === identity);
            const latest = prior[prior.length - 1];
            if (!latest) continue;
            const missing = prior.filter(window => window.documentKey === latest.documentKey && window.version === latest.version).some(window => {
              const coveredEnd = (input.live.latestProviderRequestSkillGuidanceWindows || [])
                .filter(visible => visible.documentKey === window.documentKey && visible.version === window.version)
                .sort((a, b) => a.returnedRange.startChar - b.returnedRange.startChar)
                .reduce((end, visible) => visible.returnedRange.startChar <= end
                  ? Math.max(end, visible.returnedRange.endChar) : end, window.returnedRange.startChar);
              return coveredEnd < window.returnedRange.endChar;
            });
            if (missing) completedIdentities.delete(identity);
          }
          const rejectedIdentities = new Set(
            providerEffectFacts.rejectedActionIdentities,
          );
          for (const call of schedulingCalls) {
            const identity = runtimeV2ProviderToolCallIdentity(call);
            if (providerEffectFacts.replayRepairableActions?.has(identity) && runtimeV2MaterializedSourceCoversMutation({
              toolName: call.name, args: call.arguments, workspace: input.context.runWorkspace,
              sourceCoverage: input.live.latestProviderRequestSourceCoverage,
            })) rejectedIdentities.delete(identity);
            if (call.name === COORDINATE_SESSIONS) refreshSessionActions(input, call, completedIdentities, rejectedIdentities);
            if (call.name === WAIT_COMMAND_JOB) {
              rejectedIdentities.delete(runtimeV2ProviderToolCallIdentity(call));
            }
          }
          const sourceAlreadyVisibleIdentities = new Set<string>();
          for (const call of schedulingCalls) {
            if (runtimeV2ProviderOmittedKnowledgeCanReplay(call, input.live.messages,
              input.context.knowledgeContext?.references || [], readShare)) {
              const identity = runtimeV2ProviderToolCallIdentity(call);
              completedIdentities.delete(identity);
              rejectedIdentities.delete(identity);
            }
          }
          for (const call of schedulingCalls) {
            const identity = runtimeV2ProviderToolCallIdentity(call);
            if (runtimeV2ProviderCachedPageAlreadyVisible(
              call, coveredReadReceipts.get(identity), input.live.messages, providerEffectFacts,
              input.live.latestProviderRequestSourceCoverage, input.context.runWorkspace, input.live.latestProviderRequestCharacterPages,
            )) {
              rejectedIdentities.add(identity);
              sourceAlreadyVisibleIdentities.add(identity);
            }
          }
          const batch = boundRuntimeV2ProviderToolCalls(
            schedulingCalls,
            completedIdentities,
            rejectedIdentities,
            {
              allowSequentialEffects: true,
              maxSpawnSubagents:
                Number(command.payload.remainingSubagentCapacity) > 0
                  ? schedulingCalls.filter((call) => call.name === "spawn_subagent").length
                  : 0,
            },
          );
          const failedPredecessor = rejectRuntimeV2FailedPredecessor({
            ports: input, command, result, rejectedIdentities, accepted: batch.accepted,
          });
          if (failedPredecessor) return failedPredecessor;
          const skippedReceipts = (calls: typeof schedulingCalls, idScope: string) =>
            buildRuntimeV2UnexecutedActionReceipts({
              calls, aggregate: aggregateForCurrentTurn(input),
              completedIdentities, rejectedIdentities, sourceAlreadyVisibleIdentities,
              workspace: input.context.runWorkspace || "",
              visibleSourceTargets: input.live.latestProviderRequestSourceCoverage.map(coverage => coverage.target),
              observed: input.live.latestProviderRequestRejectedIdentities,
              nextId: () => input.nextId(idScope),
            });
          if (batch.selection === "all_attempted" || batch.selection === "all_rejected") {
            const actionReceipts = skippedReceipts(schedulingCalls, "provider-rejected-tool-call");
            const { call: rejectedCall, actionIdentity, reasonCode: resolvedReason } =
              actionReceipts.find(receipt => receipt.status === "rejected") || actionReceipts[0]!;
            const feedback = actionReceipts.map(receipt => receipt.feedback).join("\n");
            result = withProviderToolCallIds({
              ...result,
              visibleText: "",
              toolCalls: [],
              actionReceipts,
              diagnostics: [
                ...result.diagnostics,
                { code: "repeated_action_rejected", message: `${resolvedReason}:${rejectedCall.name}:${actionIdentity}`, retryable: true },
              ],
            }, schedulingCalls, actionReceipts.map(receipt => receipt.call));
            if (!providerAssistantHistory(result)) appendRuntimeV2RejectedToolCallBatchHistory(input.live, actionReceipts);
            appendRuntimeV2ProviderFeedbackHistory(input.live, { code: "repeated_action_rejected", feedback });
            input.live.latestProviderAssistantReasoning = null;
            input.logStoreEvent("runtime_v2_provider_action_rejected", {
              turnId: command.run.turnId, runId: command.run.runId, toolName: rejectedCall.name, reason: resolvedReason, actionIdentity,
            });
            return recordLiveRuntimeV2ProviderResult(input, command, result, tools, attempt.variant,
              canConcludeWithProse, providerResult.visibleText?.length ?? 0);
          }
          const { selectedCalls, discardedCalls, freshReadCallKeys } = admitRuntimeV2BatchWithReadBudget({
            batchAccepted: batch.accepted, allCalls: schedulingCalls, batchFreshReadCalls: batch.freshReadCalls,
            batchSelection: batch.selection, coveredReadReceipts, providerResult, nextRequestReadBudget,
            staticReadWindowChars, turnId: command.run.turnId, runId: command.run.runId, logStoreEvent: input.logStoreEvent,
            assistantReasoning: input.live.latestProviderAssistantReasoning,
          });
          const coveredReads = selectedCalls.map((call) =>
            freshReadCallKeys.has(`${call.id}\u0000${call.name}`)
              ? null
              : coveredReadReceipts.get(runtimeV2ProviderToolCallIdentity(call)) ?? null,
          );
          const scopedCalls = scopeRuntimeV2ProviderToolCallIds(selectedCalls.map((call, index) => {
            const receipt = coveredReads[index];
            return receipt ? { ...call, reusedReadReceiptDigest: sha256Hex(receipt) } : call;
          }), () => input.nextId("provider-tool-call"));
          if (!signal.aborted && scopedCalls.some((_, i) => !coveredReads[i]) && reasoningActionScope) {
            input.live.actionReasoningScope = reasoningActionScope;
          }
          const parallelReadCount = runtimeV2ParallelReadCount(scopedCalls);
          scopedCalls.forEach((call, index) => {
            const draft = sessionEdits.get(selectedCalls[index]!.id);
            if (draft) (input.live.sessionDraftsByCall ??= new Map()).set(call.id, draft);
          });
          scopedCalls.forEach((call) => { input.live.parallelReadCountByToolCallId.set(call.id, parallelReadCount); });
          const deferredReceipts = discardedCalls.length
            ? skippedReceipts(discardedCalls, "provider-deferred-tool-call")
            : undefined;
          result = withProviderToolCallIds({
            ...result,
            toolCalls: scopedCalls,
            ...(deferredReceipts ? { actionReceipts: deferredReceipts } : {}),
          }, [...selectedCalls, ...discardedCalls], [...scopedCalls, ...(deferredReceipts || []).map(receipt => receipt.call)]);
          if (result.actionReceipts?.length && !providerAssistantHistory(result)) {
            appendRuntimeV2RejectedToolCallBatchHistory(input.live, result.actionReceipts);
          }
          scopedCalls.forEach((call, index) => {
            const covered = coveredReads[index];
            if (covered) input.live.coveredReadToolResults.set(call.id, covered);
          });
          return recordLiveRuntimeV2ProviderResult(input, command, result, tools, attempt.variant,
            canReportPartial ? "partial" : canConcludeWithProse, providerResult.visibleText?.length ?? 0);
        } catch (error) {
          if (isRuntimeV2LifecycleDeadlineError(error)) {
            lastError = error;
            break;
          }
          const classified = classifyAndRecordRuntimeV2ProviderAttemptError({
            error,
            signal,
            textEnvelope: attempt.textEnvelope,
            attemptVariant: attempt.variant,
            command,
            live: input.live,
            budget: input.live.parentDecisionBudget,
            logStoreEvent: input.logStoreEvent,
          });
          lastError = classified.lastError;
          // Changing the tool-call wire format is capability negotiation,
          // not a generic retry. A timeout, network failure, or semantic
          // rejection says nothing about whether text envelopes are safer.
          if (rebuiltInput || !classified.protocolFallbackAllowed) {
            break;
          }
        }
      }
      signal.throwIfAborted();
      if (isRuntimeV2LifecycleDeadlineError(lastError)) throw lastError;
      if (isRuntimeV2ProviderProtocolError(lastError)) throw lastError;
      // An exhausted provider attempt is positive failure evidence. Queuing
      // and slow responses never use this path. Let the coordinator recover
      // after the normal retry, retaining any draft already handed in.
      if (collaborationRole(input) === "member" && ++consecutiveMemberFailures >= 2) {
        input.live.memberTransportFailure = { reason: "session_member_transport_failed",
          finalMarkdown: input.context.phaseLanguage === "en"
            ? "The model connection failed twice. I returned the task and saved drafts to the coordinator."
            : "模型连接连续失败，任务和已有草稿已交回主会话。" };
      }
      throw runtimeV2ProviderAttemptFailure(lastError);
    },
  };
}
