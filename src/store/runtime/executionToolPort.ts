import { localModelBinding } from "../../lib/localImageModels";
import { beginCommandObservation } from "./executionCommandEvidence";
import { listAdmittedExternalSkillRoots } from "../../lib/agentSkills";
import { executeImageInspection } from "./executionImageInspection";
import { observeCommandImages, type CommandImageBaseline } from "./executionCommandVisuals";
import { resolveRuntimeV2ToolNativeRoot, runtimeV2FullAccessOption } from "./executionFullAccess";
import { READ_COMMAND_OUTPUT } from "../../lib/commandDiagnostics";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { executeBackgroundRunCommand, executeWaitCommandJob } from "./executionCommandJob";
import { handleRuntimeV2ToolExecutionFailure } from "./executionToolFailure";
import { commandReceiptLimit, executeCommandLookup } from "./executionCommandDiagnostics";
import { executeIsolatedTest } from "./executionIsolatedTest";
import { createChatArtifact, type ChatArtifact } from "../../lib/chatArtifact";
import { isImageTool } from "../../lib/imageTools";
import { CREATE_ARTIFACT_TOOL_NAME } from "../../lib/runtime/workspaceReadPolicy";
import {
  runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions, runtimeV2KnowledgeMayFetch,
} from "./executionCapabilityRestrictions";
import { canOverlapRead, replayReservedRead } from "./executionReadPort";
import { withRuntimeV2ModelReceipt } from "./readOnlyToolReceipt";
import { isReadOnlyContext, readOnlyNetworkPolicy, runtimeV2WebToolOptions } from "./readOnlyPolicy";
import { getToolTarget } from "../../lib/toolTarget";
import { executeTool, type ToolExecutionOptions } from "../../lib/toolExecutor";
import { sourceReadIntent } from "../../lib/sourceNavigation";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import {
  executeUpdateTurnTasksReceiptJson,
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2ExecutionValidationAuthority,
  type ToolPort,
  type RuntimeV2EventDraft,
} from "../../lib/runtime";
import { executeResolveReviewFindingReceiptJson } from "./executionPlanAuthorization";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, isMainSelfControlToolName, UNITY_GAME_VIEW_TOOL, UNITY_MCP_CONSOLE_TOOL } from "../../lib/runtime/workspaceReadPolicy";
import { enableRuntimeV2UnityOfficialMcp, runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { assertRuntimeV2McpDispatchAllowed, runtimeV2ToolRiskForCall } from "./executionAuthorizationContext";
import { executeRuntimeV2MainSelfControlTool } from "./executionMainSelfControl";
import {
  RUNTIME_V2_VALIDATION_TOOL_NAMES,
  aggregateForCurrentTurn,
  authorizationFor,
  resolveRuntimeV2AdmittedReadWindowChars,
  recordToolResultHistory,
  runtimeV2ContextBoundToolArguments,
  stringValue,
  toolCompletionFor,
  toolDefinitionExists,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";
import {
  executeRuntimeV2ToolWithDeadline,
  logRuntimeV2ToolDeadline,
  type RuntimeV2ToolDeadlineBoundary,
} from "./executionToolDeadline";
import { collectRuntimeV2WorkspaceObservation } from "./executionObservation";
import { runtimeV2MutationFailureContextTarget } from "./correctiveMutationPolicy";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  recordAdmittedRuntimeV2Contract,
} from "./executionContract";
import { boundUnityWorkspaceWriteVersions } from "./executionEffectEvidence";
import { continuedPlanDriftReceipt, prepareRuntimeV2AuthorizedMutation, projectValidationManifestDriftReceipt, resolveRuntimeV2ToolEffectGate, runtimeV2ToolAuthorizationRejectionReceipt, runtimeV2ToolPreExecutionReceipt } from "./executionToolGateReceipt";
import { browserEvaluateToolTimeoutMs, runCommandToolTimeoutMs, unityValidationToolTimeoutMs } from "./executionToolOutcome";
import { getValidationVisualSourceByTool } from "../../lib/validationVisual";
import { captureRuntimeV2CommandVisuals, captureRuntimeV2ValidationVisual, logVisualCaptureFailure } from "./executionValidationVisual";
import { runtimeV2CatalogToolSource, discoverableRuntimeV2ToolNames } from "./executionAuthorizationContext";
import { parseResultRecord } from "./executionEvidence";
import {
  abortStaleAutomaticReviewsForMutations,
  finalizeRuntimeV2ToolCompletion,
  normalizeLoadSkillResourceArgs,
} from "./executionToolPostProcess";
import { executeRuntimeV2UnityTool } from "./executionUnityRepair";
import { ASK_USER_QUESTIONS, settleExecutionQuestion } from "./executionQuestionControl";
import { boundRuntimeV2UnityPlayMode, executeManagedUnityPlayMode, rejectedUnityPlayModeBinding } from "./executionUnityPlayMode";
import { isRuntimeV2EditorDiagnosticRepair, type RuntimeV2PipelineConsoleSample } from "../../lib/runtime/editorConsoleEvidence";
import { captureRuntimeV2UnityGameView } from "./executionUnityGameView";
import { RUNTIME_V2_FILE_ASSERTION_TOOL_NAME } from "../../lib/runtime/executionContract";
import { executeRuntimeV2FileAssertions } from "./executionFileAssertions";
import { preflightRuntimeV2ContractValidators } from "./executionValidationCommand";

export { abortStaleAutomaticReviewsForMutations };

export function createRuntimeV2ToolPort(ports: RuntimeV2ExecutionPortsInput): ToolPort {
  const direct = createDirectToolPort(ports);
  return withRuntimeV2ModelReceipt(ports, {
    canOverlapRead: command => canOverlapRead(ports, command),
    async execute(request) {
      if (!request.earlierRead) return direct.execute(request);
      const pendingReadHistory: Array<() => void> = [];
      try {
        return await createDirectToolPort({ ...ports, pendingReadHistory }).execute(request);
      } finally {
        await request.earlierRead;
        if (!request.signal.aborted) for (const publish of pendingReadHistory) publish();
      }
    },
  });
}

function createDirectToolPort(ports: RuntimeV2ExecutionPortsInput): ToolPort {
  return {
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
        throw new Error(`Unsupported Runtime tool command: ${command.kind}`);
      }
      const toolName = stringValue(command.payload.toolName, 256);
      if (toolName === ASK_USER_QUESTIONS) return settleExecutionQuestion(aggregateForCurrentTurn(input), command, input.live);
      const args = command.payload.arguments && typeof command.payload.arguments === "object" && !Array.isArray(command.payload.arguments)
        ? command.payload.arguments as Record<string, unknown>
        : {};
      const target = getToolTarget(toolName, args);
      const logRejected = (reason: string) => input.logStoreEvent("runtime_v2_tool_execution_rejected", {
        turnId: command.run.turnId, runId: command.run.runId, commandKind: command.kind, toolName,
        target: target || null, reason,
      });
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
        logRejected("unknown_tool");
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
        logRejected("validation_tool_required");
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
        return executeWaitCommandJob({ input, command, args, parallelReadCount, admittedReadWindowChars, signal, activity, deadline });
      }
      const replay = replayReservedRead({
        input, command, toolName, toolCallId, args, target, cachedReceipt, parallelReadCount, admittedReadWindowChars,
      });
      if (replay) return replay;
      let systemPermissionWaitMs = 0;
      const timed = (receipt: RuntimeV2EventDraft): RuntimeV2EventDraft =>
        systemPermissionWaitMs && (receipt.type === "tool.completed" || receipt.type === "validation.completed")
          ? { ...receipt, systemPermissionWaitMs } : receipt;
      try {
        const nativeRoot = resolveRuntimeV2ToolNativeRoot(input, command, toolName);
        const toolExecutionOptions: ToolExecutionOptions = {
          networkRead: readOnlyNetworkPolicy(input),
          ...(toolName === "run_command" ? { localModels: localModelBinding(input.get().config) } : {}),
          ...runtimeV2WebToolOptions(input, toolName, signal),
          toolCatalog: authorizationFor(input).toolCatalog,
          ...(toolName === "tool_search" ? {
            availableToolNames: discoverableRuntimeV2ToolNames(input, command.run.runId),
            advertisedToolNames: input.live.advertisedToolNames,
            readOnlyMode: isReadOnlyContext(input),
          } : {}),
          workspaceMcpSnapshot: runtimeV2WorkspaceMcpSnapshot(input),
          ...(toolName === UNITY_MCP_CONSOLE_TOOL && isRuntimeV2EditorDiagnosticRepair(aggregateForCurrentTurn(input)) ? { unityConsoleRepairScope: true } : {}),
          unityConsoleSignal: signal,
          isUnityOfficialMcpEnabled: () => input.get().config.unityOfficialMcpEnabled === true,
          assertMcpDispatchAllowed: ({ serverUrl, toolName: mcpToolName, entry }) => {
            const liveState = input.get();
            const liveAuth = authorizationFor(input);
            const mcpSnapshot = runtimeV2WorkspaceMcpSnapshot(input);
            const riskContext = {
              workspace: input.context.runWorkspace,
              workspaceMcpSnapshot: mcpSnapshot,
              approvedLocalFileReadPaths: liveState.approvedLocalFileReadPaths,
            };
            const risk =
              (entry ? runtimeV2ToolRiskForCall(liveAuth, entry.exposedName, args, riskContext) : null) ??
              runtimeV2ToolRiskForCall(liveAuth, toolName, args, riskContext) ??
              authorization.risk ??
              null;
            assertRuntimeV2McpDispatchAllowed({
              state: liveState,
              authorization: liveAuth,
              serverUrl,
              toolName: mcpToolName,
              entry,
              risk,
              signal,
              workspaceMcpSnapshot: mcpSnapshot,
            });
          },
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
          return await executeBackgroundRunCommand({ input, command, args, target, nativeRoot, shellPermissionApproval: authorization.shellPermissionApproval, parallelReadCount, admittedReadWindowChars, signal, activity, deadline });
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
          const extraReadRoots = typeof listAdmittedExternalSkillRoots === "function"
            ? listAdmittedExternalSkillRoots(input.context.skillCatalog)
            : [];
          const rejection = await preflightRuntimeV2ContractValidators(
            validations,
            input.context.runWorkspace || "",
            signal,
            plannedNewTargets,
            extraReadRoots,
          );
          if (rejection) return runtimeV2ToolAuthorizationRejectionReceipt({ ...effectInput, rejection: {
            allowed: false, reason: rejection, failureKind: "protocol_invalid", reasonCode: "execution_contract_validator_unavailable",
          } });
        }
        const finishObservation = toolName === "run_command" ? await beginCommandObservation(input, command, approval) : undefined;
        signal.throwIfAborted();
        const ioStartedAt = input.now();
        let verifiedMcpWriteVersions: readonly { target: string; version: string; previousVersion: string }[] = [];
        let postPlayModeConsole: RuntimeV2PipelineConsoleSample | undefined;
        let commandStartedAtMs = ioStartedAt;
        let imageBaseline: CommandImageBaseline | undefined;
        let artifact: ChatArtifact | undefined;
        const rawOutput =
          recordedContract
            ? recordedContract.modelContent
            : toolName === RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME
              ? executeResolveReviewFindingReceiptJson(aggregateForCurrentTurn(input), executionArgs)
              : toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME
                ? executeUpdateTurnTasksReceiptJson(executionArgs, { workspaceRoot: input.context.runWorkspace || undefined })
                : await executeRuntimeV2ToolWithDeadline({
                toolName,
                toolTimeoutMs: commandTimeout ? commandTimeout + 3_000 : undefined,
                activity: activity(toolName, target),
                logStoreEvent: input.logStoreEvent,
                onPermissionWait: ms => { systemPermissionWaitMs = ms; },
                ...deadline(toolName),
                task: async (deadlineUnixMs, commandPermissionWatch, imageProgress) => {
                  if (toolName === "inspect_images") return executeImageInspection(input, command, executionArgs, signal);
                  if (toolName === "save_image") {
                    const { saveImageAttachment } = await import("./executionImageSource");
                    return saveImageAttachment(input, executionArgs, signal);
                  }
                  if (isImageTool(toolName)) {
                    try {
                      const { executeImageAttachment } = await import("./executionImageAttachment");
                      const result = await executeImageAttachment(input, command, toolName, executionArgs, signal, imageProgress);
                      artifact = result.artifact;
                      return result.receipt;
                    } catch (error) {
                      signal.throwIfAborted();
                      const reason = String(error instanceof Error ? error.message : error);
                      const detail = reason.includes("CANVAS_IMAGE_RUNTIME") ? "Set up the local MFLUX runtime." :
                        reason.includes("CANVAS_IMAGE_MODEL") ? "Check the configured local image weights." :
                        reason.includes("CANVAS_IMAGE_CANCELED") ? "Image generation canceled." : reason.slice(0, 300);
                      return { success: false, error: "Image unavailable. " + detail };
                    }
                  }
                  if (toolName === CREATE_ARTIFACT_TOOL_NAME) {
                    try {
                      const created = createChatArtifact(executionArgs);
                      artifact = created.artifact;
                      return created.receipt;
                    } catch (error) {
                      const detail = String(error instanceof Error ? error.message : error).slice(0, 240);
                      return { success: false, error: "Invalid attachment. " + detail + " Correct the input and try again." };
                    }
                  }
                  if (toolName === UNITY_GAME_VIEW_TOOL && runtimeV2CatalogToolSource(authorizationFor(input), toolName) === "built_in")
                    return captureRuntimeV2UnityGameView(input, command, executionArgs, signal);
                  if (toolName === ENABLE_UNITY_OFFICIAL_MCP_TOOL)
                    return enableRuntimeV2UnityOfficialMcp(input, executionArgs, signal);
                  if (isMainSelfControlToolName(toolName))
                    return executeRuntimeV2MainSelfControlTool(input, toolName, executionArgs, signal, command, effectGate.mainReview);
                  if (managedEditorTest) {
                    const checked = await executeManagedUnityPlayMode(input, command, executionArgs, authorization.shellPermissionApproval, signal, playMode);
                    postPlayModeConsole = checked.console;
                    return checked.result;
                  }
                  const verifyWrite = await boundUnityWorkspaceWriteVersions(input, toolName, executionArgs, target);
                  signal.throwIfAborted();
                  const options = toolName === "run_command"
                    ? { ...toolExecutionOptions, commandDeadlineUnixMs: deadlineUnixMs, commandPermissionWatch } : toolExecutionOptions;
                  if (toolName === "run_command") {
                    imageBaseline = await observeCommandImages(input.context.runWorkspace, executionArgs, signal);
                    commandStartedAtMs = input.now();
                  }
                  const toolCallArgs = toolName === "load_skill"
                    ? normalizeLoadSkillResourceArgs(input, executionArgs)
                    : executionArgs;
                  const result = await executeTool(toolName, toolCallArgs, nativeRoot, input.context.runSessionKey, options);
                  const catalogSource = runtimeV2CatalogToolSource(authorizationFor(input), toolName);
                  if (commandPermissionWatch || toolName === "web_search" || toolName === "web_fetch" ||
                      catalogSource === "mcp" || toolName === UNITY_MCP_CONSOLE_TOOL || toolName === "unity_mcp_scene") {
                    signal.throwIfAborted();
                  }
                  if (verifyWrite && parseResultRecord(result)?.success === true) verifiedMcpWriteVersions = await verifyWrite();
                  return result;
                },
              });
        // The operation has already run. Preview failures must not replay or fail it.
        try {
          if (toolName === "run_command" && !signal.aborted) {
            await captureRuntimeV2CommandVisuals(input, command, rawOutput, executionArgs, commandStartedAtMs, signal, imageBaseline);
          } else if (getValidationVisualSourceByTool(toolName)?.allowedRelativeDir && !signal.aborted) {
            await captureRuntimeV2ValidationVisual(input, command, toolName, rawOutput, signal, executionArgs);
          }
        } catch {
          if (!signal.aborted) logVisualCaptureFailure(input, command,
            toolName === "run_command" ? "command_screenshot" : toolName, "capture_exception");
        }
        const completion = await finalizeRuntimeV2ToolCompletion({
          input,
          command,
          toolName,
          args,
          executionArgs,
          target,
          rawOutput,
          nativeRoot,
          toolExecutionOptions,
          authorization,
          authorizationForInput: authorizationFor(input),
          diffPreview,
          artifact,
          recordedContract,
          preparedDelete,
          verifiedMcpWriteVersions,
          finishObservation,
          playMode,
          postPlayModeConsole,
          ioStartedAt,
          parallelReadCount,
          admittedReadWindowChars,
          signal,
          activity,
          deadline,
        });
        return timed(completion);
      } catch (error) {
        return timed(await handleRuntimeV2ToolExecutionFailure({ input, command, toolName, args, target, failureContextTarget, playMode, signal, error }));
      }
    },
  };
}
