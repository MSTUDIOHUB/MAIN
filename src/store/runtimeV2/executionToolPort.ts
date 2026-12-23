import { resolveRuntimeV2ToolNativeRoot, runtimeV2FullAccessOption } from "./executionFullAccess";
import { READ_COMMAND_OUTPUT } from "../../lib/commandDiagnostics";
import { formatCommandJobReceipt, WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { cancelTurnCommandJobs, startCommandJob, waitCommandJob } from "../../lib/ipc";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { captureCommandFailure, commandReceiptLimit, executeCommandLookup } from "./executionCommandDiagnostics";
import { executeIsolatedTest } from "./executionIsolatedTest";
import { compactDebugString } from "../../lib/debugLog";
import { analyzeValidationCommand, commandContainsFiniteValidator } from "../../lib/validationContract";
import { latestRuntimeV2WorkspaceChange } from "../../lib/runtime-v2/validationReceipt";
import { sha256Hex } from "../../lib/sha256";
import { classifyWorkspaceReadFailure, describeWorkspaceToolFailure, readFailureReasonCode } from "../../lib/workspaceToolFailure";
import { withToolPresentation } from "./executionEvidence";
import { knowledgeSearchTraceFields } from "../../lib/knowledgeReferences";
import {
  runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions, runtimeV2KnowledgeMayFetch,
} from "./executionCapabilityRestrictions";
import { withRuntimeV2ModelReceipt, runtimeV2ToolModelContent } from "./readOnlyToolReceipt";
import { readOnlyNetworkPolicy, runtimeV2WebToolOptions } from "./readOnlyPolicy";
import { getToolTarget } from "../../lib/toolTarget";
import { ensureVersionedReadFileResultForModel, extractReadFileWindowMetadata } from "../../lib/readFileWindow";
import { executeTool, type ToolExecutionOptions } from "../../lib/toolExecutor";
import { isSourceNavigationResult, parseSourceNavigationReceipt, sourceReadIntent } from "../../lib/sourceNavigation";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { RESERVED_READ_RECEIPT_UNAVAILABLE } from "../../lib/runtime-v2/toolReceipt";
import {
  executeUpdateTurnTasksReceiptJson,
  isRuntimeV2LifecycleDeadlineError,
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2ExecutionValidationAuthority,
  type ToolPort,
} from "../../lib/runtime-v2";
import { executeResolveReviewFindingReceiptJson } from "./executionPlanAuthorization";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, isMainSelfControlToolName, RUNTIME_V2_SOURCE_READ_TOOL_NAMES, UNITY_CLI_CONSOLE_TOOL, UNITY_GAME_VIEW_TOOL, UNITY_MCP_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { enableRuntimeV2UnityOfficialMcp, recoverRuntimeV2UnityConsole, runtimeV2WorkspaceMcpSnapshot, runtimeV2ConnectorForCall } from "./executionUnityOfficialMcp";
import { executeRuntimeV2MainSelfControlTool } from "./executionMainSelfControl";
import {
  RUNTIME_V2_VALIDATION_TOOL_NAMES,
  aggregateForCurrentTurn,
  authorizationFor,
  deriveRuntimeV2ProviderEffectFacts,
  toolResultStatusForCompletion,
  nextEvidenceId,
  resolveRuntimeV2AdmittedReadWindowChars,
  resolveRuntimeV2PostWriteMaxChars,
  recordToolResultHistory,
  runtimeV2ContextBoundToolArguments,
  stringValue,
  toolCompletionFor,
  toolDefinitionExists,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import { resolveRuntimeV2SourceEvidenceVersion } from "./sourceEvidenceVersion";
import {
  executeRuntimeV2ToolWithDeadline,
  logRuntimeV2ToolDeadline,
  type RuntimeV2ToolDeadlineBoundary,
} from "./executionToolDeadline";
import { collectRuntimeV2WorkspaceObservation } from "./executionObservation";
import {
  runtimeV2ProviderReusableReadReceipt,
  runtimeV2ProviderToolCallIdentity,
} from "./providerToolSurface";
import { runtimeV2MutationFailureContextTarget } from "./correctiveMutationPolicy";
import { applyRuntimeV2PostWriteSourceReceipt, MUTATION_SOURCE_CHANGED_REASON, runtimeV2MutationSourceRefreshInstruction } from "./executionMutationRejection";
import { WorkspaceMutationSourceMismatch } from "../../lib/workspaceMutationPreflight";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  recordAdmittedRuntimeV2Contract,
} from "./executionContract";
import { logRuntimeV2SkillLoad } from "./executionToolDefinitions";
import { attachRuntimeV2WorkspaceObservations, boundUnityWorkspaceWriteVersions, notifyRuntimeV2WorkspaceGitStatusMayChange, recordRuntimeV2CommittedToolEffect } from "./executionEffectEvidence";
import { continuedPlanDriftReceipt, prepareRuntimeV2AuthorizedMutation, projectValidationManifestDriftReceipt, resolveRuntimeV2ToolEffectGate, runtimeV2ToolAuthorizationRejectionReceipt, runtimeV2ToolPreExecutionReceipt } from "./executionToolGateReceipt";
import { browserEvaluateToolTimeoutMs, runCommandToolTimeoutMs, runtimeV2StructuredToolOutcome, unityValidationToolTimeoutMs } from "./executionToolOutcome";
import { captureRuntimeV2ValidationVisual } from "./executionValidationVisual";
import { runtimeV2CatalogToolSource, discoverableRuntimeV2ToolNames } from "./executionAuthorizationContext";
import { parseResultRecord } from "./executionEvidence";
import { executeRuntimeV2UnityTool } from "./executionUnityRepair";
import { ASK_USER_QUESTIONS, settleExecutionQuestion } from "./executionQuestionControl";
import { boundRuntimeV2UnityPlayMode, executeManagedUnityPlayMode, rejectedUnityPlayModeBinding, unityPlayModeConsoleFailure, unityPlayModePrerequisiteFailureReason } from "./executionUnityPlayMode";
import { isRuntimeV2EditorDiagnosticRepair, runtimeV2EditorConsoleDebugSummary, type RuntimeV2PipelineConsoleSample } from "../../lib/runtime-v2/editorConsoleEvidence";
import { captureRuntimeV2UnityGameView } from "./executionUnityGameView";
import { RUNTIME_V2_FILE_ASSERTION_TOOL_NAME } from "../../lib/runtime-v2/executionContract";
import { executeRuntimeV2FileAssertions } from "./executionFileAssertions";
import { isTrustedValidationPreflightRejection, preflightRuntimeV2ContractValidators, validationCommandFixHint, TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE, TRUSTED_VALIDATION_PREFLIGHT_REASON } from "./executionValidationCommand";

export function createRuntimeV2ToolPort(ports: RuntimeV2ExecutionPortsInput): ToolPort {
  return withRuntimeV2ModelReceipt(ports, {
    async execute({ command, signal }) {
      signal.throwIfAborted();
      const budget = ports.live.parentDecisionBudget;
      const input = !budget || budget === ports.context.runtimeContextBudget ? ports
        : { ...ports, context: { ...ports.context, runtimeContextBudget: budget } };
      const editorCheck = executeRuntimeV2UnityTool(input, command, signal);
      if (editorCheck) return editorCheck;
      const activity = (toolName: string, target: string) => ({
        run: command.run,
        commandKey: command.idempotencyKey,
        signal,
        toolName,
        target,
        validation: command.kind === "execute_validation",
      });
      if (command.kind === "collect_observation") {
        return collectRuntimeV2WorkspaceObservation(input, command, signal);
      }
      if (command.kind !== "execute_tool" && command.kind !== "execute_validation") {
        throw new Error(`Unsupported Runtime v2 tool command: ${command.kind}`);
      }
      const toolName = stringValue(command.payload.toolName, 256);
      if (toolName === ASK_USER_QUESTIONS) return settleExecutionQuestion(aggregateForCurrentTurn(input), command, input.live);
      const args = command.payload.arguments && typeof command.payload.arguments === "object" && !Array.isArray(command.payload.arguments)
        ? command.payload.arguments as Record<string, unknown>
        : {};
      const target = getToolTarget(toolName, args);
      const deadline = (name: string) => ({
        lifecycleDeadlineAt: input.lifecycleDeadlineAt,
        now: input.now,
        onTimeout: (timeoutMs: number, boundary: RuntimeV2ToolDeadlineBoundary) => logRuntimeV2ToolDeadline({
          ports: input, command, toolName: name, target: target || null, timeoutMs, boundary,
        }),
      });
      const toolCallId = String(command.payload.toolCallId || "");
      const parallelReadCount = input.live.parallelReadCountByToolCallId.get(toolCallId) || 1;
      input.live.parallelReadCountByToolCallId.delete(toolCallId);
      const admittedReadWindowChars = resolveRuntimeV2AdmittedReadWindowChars(command.payload);
      // Attribute a target-less failed edit to its lease for recovery without changing the authorized arguments.
      const failureContextTarget = runtimeV2MutationFailureContextTarget({
        ports: input, toolCallId, toolName, requestedTarget: target,
      });
      const playMode = boundRuntimeV2UnityPlayMode(input, command);
      const blockedReceipt = runtimeV2ToolPreExecutionReceipt({ ports: input, command, toolName, args, target }) ??
        rejectedUnityPlayModeBinding(input, command, args, target, playMode);
      if (blockedReceipt) return blockedReceipt;
      if (toolName === RUNTIME_V2_FILE_ASSERTION_TOOL_NAME) return executeRuntimeV2FileAssertions(input, command, signal);
      const cachedReceipt = input.live.coveredReadToolResults.get(toolCallId) ?? null;
      input.live.coveredReadToolResults.delete(toolCallId);
      if (!toolDefinitionExists(input, toolName)) {
        recordToolResultHistory({
          ports: input,
          command,
          toolName,
          target: failureContextTarget,
          status: "failed",
          content: `UNKNOWN_TOOL: ${toolName}`,
        });
        input.logStoreEvent("runtime_v2_tool_execution_rejected", {
          turnId: command.run.turnId,
          runId: command.run.runId,
          commandKind: command.kind,
          toolName,
          target: target || null,
          reason: "unknown_tool",
        });
        return toolCompletionFor(
          input,
          command,
          toolName,
          args,
          failureContextTarget,
          `UNKNOWN_TOOL: ${toolName}`,
          "failed",
          "protocol_invalid",
        );
      }
      if (command.kind === "execute_validation" && !RUNTIME_V2_VALIDATION_TOOL_NAMES.has(toolName)) {
        recordToolResultHistory({
          ports: input,
          command,
          toolName,
          target: failureContextTarget,
          status: "failed",
          content: `VALIDATION_TOOL_REJECTED: ${toolName}`,
        });
        input.logStoreEvent("runtime_v2_tool_execution_rejected", {
          turnId: command.run.turnId,
          runId: command.run.runId,
          commandKind: command.kind,
          toolName,
          target: target || null,
          reason: "validation_tool_required",
        });
        return toolCompletionFor(
          input,
          command,
          toolName,
          args,
          failureContextTarget,
          `VALIDATION_TOOL_REJECTED: ${toolName}`,
          "failed",
          "protocol_invalid",
        );
      }
      const effectInput = { ports: input, command, toolName, args, target, failureContextTarget, signal };
      const effectGate = await resolveRuntimeV2ToolEffectGate(effectInput);
      if ("completion" in effectGate) return effectGate.completion;
      const { authorization, preparedDelete } = effectGate;
      if (toolName === READ_COMMAND_OUTPUT) {
        return executeCommandLookup(input, command, args, commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars), signal);
      }
      if (toolName === WAIT_COMMAND_JOB) {
        const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
        if (!jobId) {
          const message = "INVALID_WAIT_COMMAND_JOB: missing required string parameter 'job_id'.";
          recordToolResultHistory({ ports: input, command, toolName, target: toolName, status: "failed", content: message });
          return toolCompletionFor(input, command, toolName, args, toolName, message, "failed", "protocol_invalid", undefined, undefined, "invalid_command_job_input");
        }
        const action: "wait" | "cancel" = args.action === "cancel" ? "cancel" : "wait";
        const rawWait = typeof args.wait_ms === "string" ? Number(args.wait_ms.trim()) : args.wait_ms;
        const waitMs = typeof rawWait === "number" && Number.isFinite(rawWait) && rawWait > 0
          ? Math.max(1_000, Math.min(300_000, Math.floor(rawWait)))
          : 60_000;
        const rawStall = typeof args.stall_timeout_ms === "string" ? Number(args.stall_timeout_ms.trim()) : args.stall_timeout_ms;
        const stallTimeoutMs = typeof rawStall === "number" && Number.isFinite(rawStall) && rawStall > 0
          ? Math.max(5_000, Math.min(180_000, Math.floor(rawStall)))
          : 45_000;
        const owner = { sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId };
        const onAbort = () => {
          if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
            void cancelTurnCommandJobs(owner).catch(() => {});
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const snapshot = await executeRuntimeV2ToolWithDeadline({
            toolName: WAIT_COMMAND_JOB,
            toolTimeoutMs: action === "cancel" ? 10_000 : waitMs + 5_000,
            activity: activity(WAIT_COMMAND_JOB, jobId),
            logStoreEvent: input.logStoreEvent,
            ...deadline(WAIT_COMMAND_JOB),
            task: () => waitCommandJob({ jobId, owner, waitMs, stallTimeoutMs, action }),
          });
          if (snapshot.status !== "running") {
            input.live.activeCommandJobs?.delete(jobId);
          }
          const outcome = runtimeV2StructuredToolOutcome(WAIT_COMMAND_JOB, snapshot, args);
          const formatted = formatCommandJobReceipt(snapshot, commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars));
          recordToolResultHistory({ ports: input, command, toolName: WAIT_COMMAND_JOB, target: jobId, status: outcome.status, content: formatted });
          return withToolPresentation(
            toolCompletionFor(
              input, command, WAIT_COMMAND_JOB, args, jobId, formatted,
              outcome.status, outcome.failureKind, undefined, undefined, outcome.failureReasonCode,
            ),
            WAIT_COMMAND_JOB, formatted, input.context.phaseLanguage, false, null,
          );
        } catch (error) {
          signal.throwIfAborted();
          const detail = error instanceof Error ? error.message : String(error);
          if (detail.includes("COMMAND_JOB_NOT_FOUND")) {
            input.live.activeCommandJobs?.delete(jobId);
          }
          const message = `COMMAND_JOB_WAIT_FAILED: ${detail}`;
          recordToolResultHistory({ ports: input, command, toolName: WAIT_COMMAND_JOB, target: jobId, status: "failed", content: message });
          return toolCompletionFor(input, command, WAIT_COMMAND_JOB, args, jobId, message, "failed", "execution_failed", undefined, undefined, "command_job_wait_failed");
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
      const receiptDigest = command.payload.reusedReadReceiptDigest;
      const cachedSourceReceipt = cachedReceipt ?? (typeof receiptDigest === "string"
        ? runtimeV2ProviderReusableReadReceipt(
            { id: toolCallId, name: toolName, arguments: args },
            input.live.messages,
            deriveRuntimeV2ProviderEffectFacts(aggregateForCurrentTurn(input)),
          )
        : null);
      if (typeof receiptDigest === "string" &&
          (!cachedSourceReceipt || sha256Hex(cachedSourceReceipt) !== receiptDigest)) {
        const message = "ACTION_NOT_EXECUTED: The reserved read receipt could not be restored. Request a focused read if this source is still needed.";
        recordToolResultHistory({ ports: input, command, toolName, target, status: "blocked", content: message });
        return toolCompletionFor(
          input, command, toolName, args, target, message, "blocked", "not_executed",
          undefined, undefined, RESERVED_READ_RECEIPT_UNAVAILABLE,
        );
      }
      if (cachedSourceReceipt) {
        const replayedActionIdentity = runtimeV2ProviderToolCallIdentity({ name: toolName, arguments: args });
        const navigation = parseSourceNavigationReceipt(cachedSourceReceipt);
        const replayed = navigation && !receiptDigest
          ? runtimeV2ToolModelContent(input, toolName, navigation, { parallelReadCount, maxWindowChars: admittedReadWindowChars })
          : cachedSourceReceipt;
        recordToolResultHistory({ ports: input, command, toolName, target, status: "succeeded", content: replayed });
        const replayedVersion = extractReadFileWindowMetadata(cachedSourceReceipt)?.contentVersion || null;
        input.logStoreEvent("runtime_v2_source_receipt_replayed", {
          turnId: command.run.turnId, runId: command.run.runId, toolName, target: target || null,
          sourceVersion: replayedVersion, actionIdentity: replayedActionIdentity,
        });
        const replayCompletion = toolCompletionFor(
          input, command, toolName, args, target, navigation ?? replayed, "succeeded", undefined, replayedVersion || undefined,
        );
        return replayCompletion.type === "tool.completed"
          ? {
              ...replayCompletion,
              evidence: [],
              receiptOrigin: "replayed",
            }
          : replayCompletion;
      }
      try {
        const nativeRoot = resolveRuntimeV2ToolNativeRoot(input, command, toolName);
        const toolExecutionOptions: ToolExecutionOptions = {
          networkRead: readOnlyNetworkPolicy(input),
          ...runtimeV2WebToolOptions(input, toolName, signal),
          toolCatalog: authorizationFor(input).toolCatalog,
          ...(toolName === "tool_search" ? {
            availableToolNames: discoverableRuntimeV2ToolNames(input, command.run.runId),
            advertisedToolNames: input.live.advertisedToolNames,
          } : {}),
          workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input),
          ...(toolName === UNITY_MCP_CONSOLE_TOOL && isRuntimeV2EditorDiagnosticRepair(aggregateForCurrentTurn(input)) ? { unityConsoleRepairScope: true } : {}),
          unityConsoleSignal: signal,
          isUnityOfficialMcpEnabled: () => input.get().config.unityOfficialMcpEnabled === true,
          skillCatalog: input.context.skillCatalog,
          knowledgeReferences: input.context.knowledgeContext?.references || [],
          ...(toolName === "knowledge_search" ? {
            knowledgeLookup: {
              allowOfficialDocuments: runtimeV2KnowledgeMayFetch(
                runtimeV2CapabilityRestrictions(input),
                runtimeV2ApprovalRequiredCapabilities(input),
              ),
              signal,
            },
          } : {}),
          allowExternalLocalRead: authorization.allowExternalLocalRead,
          ...runtimeV2FullAccessOption(input, command, signal),
          ...(preparedDelete ? { workspaceDeleteTarget: preparedDelete } : {}),
          ...(toolName === "read_file" ? { sourceReadIntent: sourceReadIntent(args) } : {}),
          ...(toolName === "unity_create_scene" ? { unitySceneAuthority: { signal, lifecycleDeadlineAt: input.lifecycleDeadlineAt } } : {}),
          ...(authorization.shellPermissionApproval
            ? { shellPermissionApproval: authorization.shellPermissionApproval }
            : {}),
        };
        const preparation = isWorkspaceMutationToolName(toolName)
          ? await prepareRuntimeV2AuthorizedMutation({ ...effectInput, toolExecutionOptions }) : undefined;
        if (preparation && !preparation.allowed) return preparation.completion;
        const diffPreview = preparation?.diffPreview;
        const drift = await continuedPlanDriftReceipt({ ports: input, command, toolName, args, target, signal });
        if (drift) return drift;
        if (command.payload.projectValidationManifestVersion) {
          const manifestDrift = await projectValidationManifestDriftReceipt({ ports: input, command, toolName, args, target, signal });
          if (manifestDrift) return manifestDrift;
        }
        if (toolName === "run_isolated_test") return await executeIsolatedTest(input, command, args, target, authorization, signal,
          { parallelReadCount, maxWindowChars: admittedReadWindowChars });
        if (toolName === "run_command" && args.background === true) {
          if (command.kind === "execute_validation") {
            const message = "background: true is only supported for non-validation run_command calls; use timeout_ms up to 600000 for synchronous validation.";
            recordToolResultHistory({ ports: input, command, toolName, target, status: "blocked", content: message });
            return toolCompletionFor(input, command, toolName, args, target, message, "blocked", "protocol_invalid", undefined, undefined, "background_validation_not_supported");
          }
          const commandText = String(args.command || "").trim();
          const rawInitial = typeof args.initial_wait_ms === "string" ? Number(args.initial_wait_ms.trim()) : args.initial_wait_ms;
          const initialWaitMs = typeof rawInitial === "number" && Number.isFinite(rawInitial) && rawInitial > 0
            ? Math.max(500, Math.min(30_000, Math.floor(rawInitial)))
            : 5_000;
          const owner = { sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId };
          const fullAccessOption = runtimeV2FullAccessOption(input, command, signal);
          const snapshot = await executeRuntimeV2ToolWithDeadline({
            toolName: "run_command",
            toolTimeoutMs: initialWaitMs + 5_000,
            activity: activity("run_command", target),
            logStoreEvent: input.logStoreEvent,
            ...deadline("run_command"),
            task: () => startCommandJob({
              command: commandText,
              input: typeof args.input === "string" ? args.input : undefined,
              initialWaitMs,
              workspace: nativeRoot,
              permissionApproval: authorization.shellPermissionApproval,
              workingDirectory: getShellToolCwd(args),
              fullAccess: fullAccessOption.fullAccess?.(),
              owner,
            }),
          });
          if (snapshot.status === "running") {
            if (input.live.activeCommandJobs) {
              input.live.activeCommandJobs.set(snapshot.jobId, { command: commandText, startedAt: input.now() });
            } else {
              (input.live as { activeCommandJobs?: Map<string, { readonly command: string; readonly startedAt: number }> }).activeCommandJobs =
                new Map([[snapshot.jobId, { command: commandText, startedAt: input.now() }]]);
            }
          }
          const outcome = runtimeV2StructuredToolOutcome("run_command", snapshot, args);
          const formatted = formatCommandJobReceipt(snapshot, commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars));
          recordToolResultHistory({ ports: input, command, toolName: "run_command", target, status: outcome.status, content: formatted });
          const completion = withToolPresentation(
            toolCompletionFor(
              input, command, "run_command", args, target, formatted,
              outcome.status, outcome.failureKind, undefined, undefined, outcome.failureReasonCode,
            ),
            "run_command", formatted, input.context.phaseLanguage, false, null,
          );
          if (snapshot.status === "running" && completion.type === "tool.completed") {
            return { ...completion, effectKind: "observation" };
          }
          return completion;
        }
        const unityTimeout = unityValidationToolTimeoutMs(toolName, args);
        const browserTimeout = browserEvaluateToolTimeoutMs(toolName, args);
        const commandTimeout = unityTimeout ?? browserTimeout ?? (command.kind === "execute_tool" ? runCommandToolTimeoutMs(toolName, args) : undefined);
        const approval = command.payload.validationAuthority as RuntimeV2ExecutionValidationAuthority | undefined;
        const managedEditorTest = command.kind === "execute_validation" && approval?.useProjectEditor === true;
        const executionArgs = runtimeV2ContextBoundToolArguments(
          toolName,
          unityTimeout ? { ...args, timeout_ms: unityTimeout } : args,
          input.context.runtimeContextBudget,
          { parallelReadCount, maxWindowChars: admittedReadWindowChars },
        );
        const recordedContract = toolName === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME
          ? recordAdmittedRuntimeV2Contract(aggregateForCurrentTurn(input), executionArgs)
          : undefined;
        if (recordedContract) {
          const { changes, validations } = recordedContract.receipt.contract;
          const plannedNewTargets = changes.filter(change => change.operation === "create").flatMap(change => change.targets);
          const rejection = await preflightRuntimeV2ContractValidators(validations, input.context.runWorkspace || "", signal, plannedNewTargets);
          if (rejection) return runtimeV2ToolAuthorizationRejectionReceipt({ ...effectInput, rejection: {
            allowed: false, reason: rejection, failureKind: "protocol_invalid", reasonCode: "execution_contract_validator_unavailable",
          } });
        }
        const ioStartedAt = input.now();
        let verifiedMcpWriteVersions: readonly { target: string; version: string; previousVersion: string }[] = [];
        let postPlayModeConsole: RuntimeV2PipelineConsoleSample | undefined;
        const rawOutput =
          recordedContract
            ? recordedContract.modelContent
            : toolName === RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME
              ? executeResolveReviewFindingReceiptJson(aggregateForCurrentTurn(input), executionArgs)
              : toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME
                ? executeUpdateTurnTasksReceiptJson(executionArgs)
                : await executeRuntimeV2ToolWithDeadline({
                toolName,
                toolTimeoutMs: commandTimeout ? commandTimeout + 3_000 : undefined,
                activity: activity(toolName, target),
                logStoreEvent: input.logStoreEvent,
                ...deadline(toolName),
                task: async (deadlineUnixMs, commandPermissionWatch) => {
                  if (toolName === UNITY_GAME_VIEW_TOOL && runtimeV2CatalogToolSource(authorizationFor(input), toolName) === "built_in")
                    return captureRuntimeV2UnityGameView(input, command, executionArgs, signal);
                  if (toolName === ENABLE_UNITY_OFFICIAL_MCP_TOOL)
                    return enableRuntimeV2UnityOfficialMcp(input, executionArgs, signal);
                  if (isMainSelfControlToolName(toolName))
                    return executeRuntimeV2MainSelfControlTool(input, toolName, executionArgs, signal);
                  if (managedEditorTest) {
                    const checked = await executeManagedUnityPlayMode(input, command, executionArgs, authorization.shellPermissionApproval, signal, playMode);
                    postPlayModeConsole = checked.console;
                    return checked.result;
                  }
                  const verifyWrite = await boundUnityWorkspaceWriteVersions(input, toolName, executionArgs, target);
                  signal.throwIfAborted();
                  const options = toolName === "run_command"
                    ? { ...toolExecutionOptions, commandDeadlineUnixMs: deadlineUnixMs, commandPermissionWatch } : toolExecutionOptions;
                  const result = await executeTool(toolName, executionArgs, nativeRoot, input.context.runSessionKey, options);
                  if (commandPermissionWatch || toolName === "web_search" || toolName === "web_fetch") signal.throwIfAborted();
                  if (verifyWrite && parseResultRecord(result)?.success === true) verifiedMcpWriteVersions = await verifyWrite();
                  return result;
                },
              });
        if ((toolName === "browser_evaluate" || toolName === "computer_use") && !signal.aborted) {
          await captureRuntimeV2ValidationVisual(input, command, toolName, rawOutput, signal).catch(() => {});
        }
        if (toolName === "knowledge_search") {
          const trace = knowledgeSearchTraceFields(rawOutput);
          if (trace) input.logStoreEvent("runtime_v2_knowledge_retrieved", {
            sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId,
            commandKey: command.idempotencyKey, ...trace,
          });
        }
        const navigation = isSourceNavigationResult(rawOutput);
        const sourceVersion = RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(toolName) && !navigation
          ? await resolveRuntimeV2SourceEvidenceVersion({
              toolName,
              args,
              output: rawOutput,
              readExactFile: () => executeRuntimeV2ToolWithDeadline({
                toolName: "read_file",
                activity: activity("read_file", target),
                ...deadline("read_file"),
                task: () => executeTool(
                  "read_file",
                  { ...args, __raw: true },
                  nativeRoot,
                  input.context.runSessionKey,
                  toolExecutionOptions,
                ),
              }),
            })
          : undefined;
        const receiptOutput = toolName === "read_file" && !navigation
          ? ensureVersionedReadFileResultForModel(
              String(args.path || target || ""),
              rawOutput,
              sourceVersion || "",
            )
          : rawOutput;
        const connectorTool = runtimeV2ConnectorForCall(toolExecutionOptions, input.context.runWorkspace || "", toolName, executionArgs);
        const connectorResult = connectorTool ? parseResultRecord(rawOutput) : null;
        const unityConsoleSnapshot = toolName === UNITY_CLI_CONSOLE_TOOL || toolName === UNITY_OFFICIAL_MCP_CONSOLE_TOOL;
        const unverified = unityConsoleSnapshot ? connectorResult?.success !== true
          : connectorTool && (connectorResult?.success === false || !String(rawOutput || "").trim() || String(rawOutput).trim() === "{}");
        const toolOutcome = unverified
          ? { status: "failed" as const, failureKind: "execution_failed" as const,
              failureReasonCode: unityConsoleSnapshot ? "unity_console_result_unverified" : "mcp_result_unverified" }
          : runtimeV2StructuredToolOutcome(toolName, rawOutput, args, command.payload.validationAuthority);
        const consoleVerification = playMode && playMode.kind !== "direct_execute" && toolOutcome.status === "succeeded" ? unityPlayModeConsoleFailure(postPlayModeConsole) : undefined;
        const outcome = consoleVerification ? { status: "failed" as const, failureKind: consoleVerification.kind,
          failureReasonCode: consoleVerification.reason } : toolOutcome;
        const consoleFallback = unverified && unityConsoleSnapshot
          ? await recoverRuntimeV2UnityConsole(input, toolName, String(connectorResult?.message || ""), signal) : undefined;
        if (unverified && unityConsoleSnapshot) signal.throwIfAborted();
        const consoleReceipt = consoleFallback ? `${receiptOutput}\nThe Editor Console is available through ${consoleFallback}.` : receiptOutput;
        const failure = toolName === "run_command" && outcome.status === "failed"
          ? await captureCommandFailure(input, command, consoleReceipt,
              commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars), signal)
          : null;
        const content = failure?.content ?? runtimeV2ToolModelContent(input, toolName, consoleReceipt, { parallelReadCount, maxWindowChars: admittedReadWindowChars });
        const output = consoleVerification?.message ?? (outcome.failureReasonCode === "unity_validation_verdict_unverified"
          ? `The project Editor did not return a verified compilation or test result.\n${content}` : content);
        let completion = withToolPresentation(toolCompletionFor(
          input, command, toolName, args, target,
          consoleVerification || outcome.failureReasonCode === "unity_validation_verdict_unverified" ? output : consoleReceipt,
          outcome.status, outcome.failureKind, sourceVersion, diffPreview, outcome.failureReasonCode,
        ), toolName, content, input.context.phaseLanguage, !!connectorTool?.observation, failure);
        if (recordedContract && completion.type === "tool.completed" && completion.status === "succeeded") {
          completion = { ...completion, executionContractReceipt: recordedContract.receipt };
        }
        if (preparedDelete && completion.type === "tool.completed" && completion.status === "succeeded" &&
            parseResultRecord(rawOutput)?.noOp === true) {
          completion = { ...completion, observedAbsentDeleteTarget: preparedDelete.path, modelContent: String(rawOutput) };
        }
        if (completion.type === "tool.completed" && completion.status === "succeeded" && verifiedMcpWriteVersions.length > 0) {
          completion = { ...completion, effectKind: "workspace_change", evidence: verifiedMcpWriteVersions.map(item => ({
            id: nextEvidenceId(input.live), kind: "mutation", ...item,
          })) };
        }
        completion = await attachRuntimeV2WorkspaceObservations(input, command, completion);
        if (completion.type === "tool.completed" && completion.status === "succeeded" && connectorResult) {
          const editorConsole = connectorTool?.consoleEvidence(connectorResult);
          if (editorConsole) completion = { ...completion, editorConsole };
        }
        if (completion.type === "tool.completed" && completion.effectKind === "workspace_change" &&
            completion.status === "succeeded" && toolExecutionOptions.writeFileTarget) {
          completion = {
            ...completion,
            mutationRequests: [{
              target: toolExecutionOptions.writeFileTarget.path,
              operation: toolExecutionOptions.writeFileTarget.exists ? "modify" : "create",
            }],
          };
        }
        const semanticStatus = toolResultStatusForCompletion(completion);
        const effectKind = completion.type === "tool.completed" ? completion.effectKind : undefined;
        const effectCommitted = recordRuntimeV2CommittedToolEffect({
          ports: input,
          effectKind,
          status: semanticStatus,
          mutatedTargets: completion.type === "tool.completed" ? completion.evidence.filter((e) => e.kind === "mutation").map((e) => e.target) : [],
        });
        const postWrite = applyRuntimeV2PostWriteSourceReceipt({
          toolName, completion, diffPreview, aggregate: aggregateForCurrentTurn(input),
          replaceText: typeof args.replace_text === "string" ? args.replace_text : typeof args.new_text === "string" ? args.new_text : "",
          maxChars: resolveRuntimeV2PostWriteMaxChars(input.context.runtimeContextBudget, admittedReadWindowChars),
          consoleReceipt: String(consoleReceipt ?? ""),
          output,
        });
        completion = postWrite.completion;
        // An ordinary command can exit successfully even when its pipeline
        // hides a failed check. Keep the exit status and the validator's reason.
        const currentAggregate = aggregateForCurrentTurn(input);
        const rawShellCommand = String(args.command || "");
        const shellOnly = command.kind === "execute_tool" && toolName === "run_command"
          ? analyzeValidationCommand(rawShellCommand).rejectionReason : undefined;
        const notifyShellOnly = Boolean(
          shellOnly && (
            command.phase === "validating" ||
            shellOnly === "inline_check_unscoped" ||
            (currentAggregate && latestRuntimeV2WorkspaceChange(currentAggregate) && commandContainsFiniteValidator(rawShellCommand))
          ),
        );
        const modelReceiptText = completion.type === "tool.completed" && completion.observedAbsentDeleteTarget
          ? completion.modelContent || postWrite.modelReceiptText : postWrite.modelReceiptText;
        if (completion.type === "validation.completed") {
          input.live.correctiveValidationCommand = null;
          if (postPlayModeConsole) completion = { ...completion, postPlayModeConsole };
        }
        recordToolResultHistory({
          ports: input,
          command,
          toolName,
          target,
          status: semanticStatus,
          content: notifyShellOnly ? `Shell result only (${shellOnly}). ${validationCommandFixHint(shellOnly!)}\n${modelReceiptText}` : modelReceiptText,
          runtimeToolReceipt: authorization.approvalRequiredCapability ? "user_approved" : "executed",
        });
        const nativeCommand = toolName === "run_command" ? parseResultRecord(rawOutput) : null;
        input.logStoreEvent("runtime_v2_tool_execution_completed", {
          turnId: command.run.turnId,
          runId: command.run.runId,
          commandKind: command.kind,
          toolName,
          commandKey: command.idempotencyKey,
          sessionKey: command.run.sessionKey,
          target: toolName === "knowledge_search" || toolName === "run_command" ? null : target || null,
          status: semanticStatus,
          ioElapsedMs: input.now() - ioStartedAt,
          ...(typeof nativeCommand?.durationMs === "number" ? { processDurationMs: nativeCommand.durationMs } : {}),
          ...(nativeCommand && outcome.failureReasonCode ? { failureReasonCode: outcome.failureReasonCode } : {}),
          effectKind: effectKind ?? null,
          ...runtimeV2EditorConsoleDebugSummary(completion.type === "tool.completed" ? completion.editorConsole : undefined),
          mutationCommitted: effectCommitted && effectKind === "workspace_change",
          effectCommitted,
          validationPassed: completion.type === "validation.completed" ? completion.passed : null,
          executionContractRevision: recordedContract?.receipt.revision ?? null,
          ...(recordedContract ? { requiredValidationCount: recordedContract.receipt.contract.validations.length } : {}),
          evidenceVersions: completion.type === "tool.completed"
            ? completion.evidence.map((entry) => ({
                kind: entry.kind,
                target: entry.target,
                version: entry.version,
              }))
            : [],
          ...(navigation ? { navigationReason: rawOutput.reason, symbolCount: rawOutput.symbols?.length ?? 0, resultChars: content.length } : {}),
        });
        notifyRuntimeV2WorkspaceGitStatusMayChange({ ports: input, command, completion, effectKind, status: semanticStatus });
        logRuntimeV2SkillLoad({
          toolName,
          succeeded: semanticStatus === "succeeded",
          rawOutput,
          skillId: String(args.skill_id || ""),
          turnId: command.run.turnId,
          runId: command.run.runId,
          sessionKey: command.run.sessionKey, commandKey: command.idempotencyKey,
          logStoreEvent: input.logStoreEvent,
        });
        return completion;
      } catch (error) {
        signal.throwIfAborted();
        if (isRuntimeV2LifecycleDeadlineError(error)) throw error;
        const rawErr = error instanceof Error ? error.message : String(error);
        const expiredBeforeLaunch = toolName === "run_command" && rawErr.startsWith("RUN_COMMAND_NOT_STARTED:");
        const rejectedBeforeLaunch = toolName === "run_command" && isTrustedValidationPreflightRejection(rawErr);
        const rejectedBeforeValidation = command.kind === "execute_validation" && rejectedBeforeLaunch;
        const consoleFallback = (toolName === UNITY_OFFICIAL_MCP_CONSOLE_TOOL || toolName === UNITY_CLI_CONSOLE_TOOL) && !Object.keys(args).length
          ? await recoverRuntimeV2UnityConsole(input, toolName, rawErr, signal) : undefined;
        signal.throwIfAborted();
        const sourceMismatch = error instanceof WorkspaceMutationSourceMismatch ? error : null;
        const isReadTool = RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(toolName) || /^(?:list_directory|glob_search|grep_search|get_file_outline|get_project_skeleton)$/.test(toolName);
        const classified = isReadTool ? classifyWorkspaceReadFailure(rawErr) : undefined;
        const described = classified ? describeWorkspaceToolFailure(classified.code, input.context.phaseLanguage) : undefined;
        const failureTarget = sourceMismatch?.target || failureContextTarget;
        const playModeUnavailable = playMode && unityPlayModePrerequisiteFailureReason(rawErr);
        const blocked = rejectedBeforeLaunch || expiredBeforeLaunch;
        const failureReasonCode = expiredBeforeLaunch ? "command_expired_before_launch"
          : rejectedBeforeLaunch ? TRUSTED_VALIDATION_PREFLIGHT_REASON
          : playModeUnavailable ? playMode.kind === "direct_execute" ? playModeUnavailable : "unity_playmode_prerequisite_unavailable"
          : sourceMismatch ? MUTATION_SOURCE_CHANGED_REASON : classified?.code ?? readFailureReasonCode(error);
        const failureContent = expiredBeforeLaunch ? `TOOL_NOT_EXECUTED: ${rawErr}`
          : rejectedBeforeValidation ? `TOOL_NOT_EXECUTED: ${TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE}`
          : rejectedBeforeLaunch ? `TOOL_NOT_EXECUTED: ${rawErr}` : sourceMismatch
          ? `MUTATION_SOURCE_CHANGED: ${rawErr} The edit was rejected before writing.\n${runtimeV2MutationSourceRefreshInstruction(sourceMismatch)}`
          : classified ? `TOOL_ERROR: [code=${classified.code}] ${rawErr}${described?.modelHint ? ` (${described.modelHint})` : ""}`
            : `TOOL_ERROR: ${rawErr}${consoleFallback ? `\nThe Editor Console is available through ${consoleFallback}.` : ""}`;
        recordToolResultHistory({ ports: input, command, toolName, target: failureTarget, status: "failed", content: failureContent });
        input.logStoreEvent("runtime_v2_tool_execution_failed", {
          turnId: command.run.turnId, runId: command.run.runId, commandKind: command.kind, toolName, commandKey: command.idempotencyKey,
          sessionKey: command.run.sessionKey, target: /^(?:run_command|run_isolated_test|knowledge_search|web_search|web_fetch)$/.test(toolName) ? null : target || null,
          errorType: error instanceof Error ? error.name : typeof error, errorMessage: compactDebugString(rawErr, 320), ...(failureReasonCode ? { failureReasonCode } : {}),
        });
        return attachRuntimeV2WorkspaceObservations(input, command, toolCompletionFor(
          input, command, toolName, args, failureTarget, failureContent,
          blocked ? "blocked" : "failed",
          rejectedBeforeLaunch || playModeUnavailable || (expiredBeforeLaunch && command.kind === "execute_validation") ? "not_executed"
            : sourceMismatch ? "source_mismatch" : classified?.failureKind || "execution_failed",
          undefined, undefined, failureReasonCode,
        ));
      }
    },
  });
}
