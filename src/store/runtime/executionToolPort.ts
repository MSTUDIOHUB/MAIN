import { beginCommandObservation, commandFeedback } from "./executionCommandEvidence";
import { listAdmittedExternalSkillRoots, resolveSkillId, skillReference } from "../../lib/agentSkills";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { executeImageInspection } from "./executionImageInspection";
import { observeCommandImages, type CommandImageBaseline } from "./executionCommandVisuals";
import { mainToolReceipts } from "./executionMainPolicy";
import { resolveRuntimeV2ToolNativeRoot, runtimeV2FullAccessOption } from "./executionFullAccess";
import { READ_COMMAND_OUTPUT } from "../../lib/commandDiagnostics";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { executeBackgroundRunCommand, executeWaitCommandJob } from "./executionCommandJob";
import { handleRuntimeV2ToolExecutionFailure } from "./executionToolFailure";
import { captureCommandFailure, commandReceiptLimit, executeCommandLookup } from "./executionCommandDiagnostics";
import { executeIsolatedTest } from "./executionIsolatedTest";
import { createChatArtifact, type ChatArtifact } from "../../lib/chatArtifact";
import { CREATE_ARTIFACT_TOOL_NAME } from "../../lib/runtime/workspaceReadPolicy";
import { withToolPresentation } from "./executionEvidence";
import { knowledgeSearchTraceFields } from "../../lib/knowledgeReferences";
import {
  runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions, runtimeV2KnowledgeMayFetch,
} from "./executionCapabilityRestrictions";
import { canOverlapRead, replayReservedRead } from "./executionReadPort";
import { withRuntimeV2ModelReceipt, runtimeV2ToolModelContent } from "./readOnlyToolReceipt";
import { isReadOnlyContext, readOnlyNetworkPolicy, runtimeV2WebToolOptions } from "./readOnlyPolicy";
import { getToolTarget } from "../../lib/toolTarget";
import { ensureVersionedReadFileResultForModel } from "../../lib/readFileWindow";
import { executeTool, type ToolExecutionOptions } from "../../lib/toolExecutor";
import { isSourceNavigationResult, sourceReadIntent } from "../../lib/sourceNavigation";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import {
  executeUpdateTurnTasksReceiptJson,
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2ExecutionValidationAuthority,
  type ToolPort,
  type RuntimeV2EventDraft,
} from "../../lib/runtime";
import { sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import { executeResolveReviewFindingReceiptJson } from "./executionPlanAuthorization";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, isMainSelfControlToolName, RUNTIME_V2_SOURCE_READ_TOOL_NAMES, UNITY_CLI_CONSOLE_TOOL, UNITY_GAME_VIEW_TOOL, UNITY_MCP_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime/workspaceReadPolicy";
import { enableRuntimeV2UnityOfficialMcp, recoverRuntimeV2UnityConsole, runtimeV2WorkspaceMcpSnapshot, runtimeV2ConnectorForCall } from "./executionUnityOfficialMcp";
import { assertRuntimeV2McpDispatchAllowed, runtimeV2ToolRiskForCall } from "./executionAuthorizationContext";
import { executeRuntimeV2MainSelfControlTool } from "./executionMainSelfControl";
import {
  RUNTIME_V2_VALIDATION_TOOL_NAMES,
  aggregateForCurrentTurn,
  authorizationFor,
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
import { runtimeV2MutationFailureContextTarget } from "./correctiveMutationPolicy";
import { applyRuntimeV2PostWriteSourceReceipt } from "./executionMutationRejection";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  recordAdmittedRuntimeV2Contract,
} from "./executionContract";
import { logRuntimeV2SkillLoad } from "./executionToolDefinitions";
import { attachRuntimeV2WorkspaceObservations, boundUnityWorkspaceWriteVersions, notifyRuntimeV2WorkspaceGitStatusMayChange, recordRuntimeV2CommittedToolEffect } from "./executionEffectEvidence";
import { continuedPlanDriftReceipt, prepareRuntimeV2AuthorizedMutation, projectValidationManifestDriftReceipt, resolveRuntimeV2ToolEffectGate, runtimeV2ToolAuthorizationRejectionReceipt, runtimeV2ToolPreExecutionReceipt } from "./executionToolGateReceipt";
import { browserEvaluateToolTimeoutMs, runCommandToolTimeoutMs, runtimeV2StructuredToolOutcome, unityValidationToolTimeoutMs } from "./executionToolOutcome";
import { getValidationVisualSourceByTool } from "../../lib/validationVisual";
import { captureRuntimeV2CommandVisuals, captureRuntimeV2ValidationVisual, logVisualCaptureFailure } from "./executionValidationVisual";
import { runtimeV2CatalogToolSource, discoverableRuntimeV2ToolNames } from "./executionAuthorizationContext";
import { parseResultRecord } from "./executionEvidence";

/** Abort in-flight automatic read-only reviews whose target file was just
 * mutated by the parent so the child does not waste tokens on a stale version. */
export function abortStaleAutomaticReviewsForMutations(params: {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly parentRunId: string;
  readonly turnId: string;
  readonly mutatedPaths: readonly string[];
}): string[] {
  const { input, parentRunId, turnId, mutatedPaths } = params;
  if (!mutatedPaths.length) return [];
  const aggregate = aggregateForCurrentTurn(input);
  const workspace = input.context.runWorkspace || aggregate?.turn.workspaceKey || "";
  if (!aggregate?.subagents?.length || !workspace) return [];
  const aborted: string[] = [];
  for (const job of aggregate.subagents) {
    if (job.parentRunId !== parentRunId) continue;
    if (job.status !== "queued" && job.status !== "running") continue;
    if (job.taskKind !== "review" || job.accessMode !== "read" || !job.proactiveKey) continue;
    const touchesMutated = job.allowedPaths.some((allowed) =>
      mutatedPaths.some((mutated) => sameRuntimeV2File(allowed, mutated, workspace)),
    );
    if (!touchesMutated) continue;
    const controller = input.live.childAbortControllers.get(job.id);
    if (!controller || controller.signal.aborted) continue;
    controller.abort("stale_review_target_mutated");
    aborted.push(job.id);
    input.logStoreEvent("runtime_v2_subagent_stale_review_aborted", {
      turnId,
      runId: parentRunId,
      jobId: job.id,
      mutatedPaths: [...mutatedPaths],
    });
  }
  return aborted;
}
import { executeRuntimeV2UnityTool } from "./executionUnityRepair";
import { ASK_USER_QUESTIONS, settleExecutionQuestion } from "./executionQuestionControl";
import { boundRuntimeV2UnityPlayMode, executeManagedUnityPlayMode, rejectedUnityPlayModeBinding, unityPlayModeConsoleFailure } from "./executionUnityPlayMode";
import { isRuntimeV2EditorDiagnosticRepair, runtimeV2EditorConsoleDebugSummary, type RuntimeV2PipelineConsoleSample } from "../../lib/runtime/editorConsoleEvidence";
import { captureRuntimeV2UnityGameView } from "./executionUnityGameView";
import { RUNTIME_V2_FILE_ASSERTION_TOOL_NAME } from "../../lib/runtime/executionContract";
import { executeRuntimeV2FileAssertions } from "./executionFileAssertions";
import { preflightRuntimeV2ContractValidators } from "./executionValidationCommand";

import { buildCommandLogDiagnostics } from "./executionCommandLog";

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
                task: async (deadlineUnixMs, commandPermissionWatch) => {
                  if (toolName === "inspect_images") return executeImageInspection(input, command, executionArgs, signal);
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
                  let toolCallArgs = executionArgs;
                  if (
                    toolName === "load_skill" &&
                    typeof executionArgs.resource === "string" &&
                    executionArgs.resource.trim() &&
                    typeof executionArgs.expected_version === "string" &&
                    executionArgs.expected_version.trim() &&
                    executionArgs.start_line === undefined &&
                    executionArgs.start_char === undefined &&
                    executionArgs.section === undefined &&
                    executionArgs.section_cursor === undefined
                  ) {
                    const catalog = input.context.skillCatalog;
                    const skillIdArg = typeof executionArgs.skill_id === "string" ? executionArgs.skill_id : "";
                    const resolvedId = resolveSkillId(catalog, skillIdArg);
                    const entry = resolvedId ? catalog?.entries.find((candidate) => candidate.id === resolvedId) : undefined;
                    if (entry && executionArgs.expected_version.trim() === entry.version) {
                      const requestedResource = executionArgs.resource.trim();
                      const requestedDocKey = JSON.stringify([entry.id, requestedResource]);
                      const alreadyLoadedInTranscript = runtimeV2TranscriptSkillGuidanceWindows(input.live.messages)
                        .some((window) => window.documentKey === requestedDocKey);
                      const alreadyLoadedInEvents = (aggregateForCurrentTurn(input)?.events || []).some((event) => {
                        if (event.type !== "tool.completed" || event.status !== "succeeded" || typeof event.modelContent !== "string") return false;
                        if (event.presentation?.toolName !== "load_skill") return false;
                        try {
                          const parsed = JSON.parse(event.modelContent);
                          return parsed?.type === "skill.resource" && parsed?.id === entry.id && parsed?.resource === requestedResource;
                        } catch {
                          return false;
                        }
                      });
                      if (!alreadyLoadedInTranscript && !alreadyLoadedInEvents && catalog && skillReference(catalog, entry.id)) {
                        const { expected_version: _parentVersion, ...withoutVersion } = executionArgs;
                        toolCallArgs = withoutVersion;
                      }
                    }
                  }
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
        const nativeCommand = toolName === "run_command" ? parseResultRecord(rawOutput) : null;
        const content = failure?.content ?? runtimeV2ToolModelContent(input, toolName, consoleReceipt, { parallelReadCount, maxWindowChars: admittedReadWindowChars });
        const output = consoleVerification?.message ?? (outcome.failureReasonCode === "unity_validation_verdict_unverified"
          ? `The project Editor did not return a verified compilation or test result.\n${content}` : content);
        let completion = withToolPresentation(toolCompletionFor(
          input, command, toolName, args, target,
          consoleVerification || outcome.failureReasonCode === "unity_validation_verdict_unverified" ? output : consoleReceipt,
          outcome.status, outcome.failureKind, sourceVersion, diffPreview, outcome.failureReasonCode,
        ), toolName, content, input.context.phaseLanguage, !!connectorTool?.observation, failure);
        if (finishObservation) completion = await finishObservation(completion, nativeCommand);
        if (artifact && completion.type === "tool.completed" && completion.status === "succeeded" && completion.presentation) {
          completion = { ...completion, presentation: { ...completion.presentation, artifact } };
        }
        if (completion.type === "tool.completed" && completion.status === "succeeded" &&
            isMainSelfControlToolName(toolName) && runtimeV2CatalogToolSource(authorizationFor(input), toolName) === "built_in") {
          completion = { ...completion, ...mainToolReceipts(toolName, executionArgs, rawOutput) };
        }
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
        const modelReceiptText = completion.type === "tool.completed" && completion.observedAbsentDeleteTarget
          ? completion.modelContent || postWrite.modelReceiptText : postWrite.modelReceiptText;
        if (completion.type === "validation.completed") {
          input.live.correctiveValidationCommand = null;
          if (postPlayModeConsole) completion = { ...completion, postPlayModeConsole };
        }
        const scope = completion.type === "validation.completed" ? completion.commandScope : undefined;
        const inspection = completion.type === "tool.completed" ? completion.commandObservation : undefined;
        const guidance = commandFeedback(input, command, completion, nativeCommand);
        recordToolResultHistory({
          ports: input,
          command,
          toolName,
          target,
          status: semanticStatus,
          content: guidance ? guidance + "\n" + modelReceiptText : modelReceiptText,
          runtimeToolReceipt: authorization.approvalRequiredCapability ? "user_approved" : "executed",
        });
        const evidenceVersions = completion.type === "tool.completed"
          ? completion.evidence.map(({ kind, target, version }) => ({ kind, target, version }))
          : [];
        const mutationCommitted = effectCommitted && effectKind === "workspace_change";
        if (mutationCommitted && completion.type === "tool.completed") {
          const mutatedPaths = completion.evidence
            .filter((item) => item.kind === "mutation" && item.target)
            .map((item) => item.target);
          abortStaleAutomaticReviewsForMutations({
            input,
            parentRunId: command.run.runId,
            turnId: command.run.turnId,
            mutatedPaths,
          });
        }
        const validationPassed = completion.type === "validation.completed" ? completion.passed : null;
        const executionContractRevision = recordedContract?.receipt.revision ?? null;
        input.logStoreEvent("runtime_v2_tool_execution_completed", {
          turnId: command.run.turnId,
          runId: command.run.runId,
          commandKind: command.kind,
          toolName,
          commandKey: command.idempotencyKey,
          sessionKey: command.run.sessionKey,
          target: toolName === "knowledge_search" || toolName === "run_command" ? null : target || null,
          status: semanticStatus,
          ...(inspection ? { inspection: inspection.kind } : {}),
          ...(scope ? { validationScope: scope.reason || "covered", coveredTargets: scope.targets.length } : {}),
          ioElapsedMs: input.now() - ioStartedAt,
          ...(typeof nativeCommand?.durationMs === "number" ? { processDurationMs: nativeCommand.durationMs } : {}),
          ...(nativeCommand && outcome.failureReasonCode ? { failureReasonCode: outcome.failureReasonCode } : {}),
          ...buildCommandLogDiagnostics({
            commandKind: command.kind, toolName, args, nativeCommand, rawOutput,
            workspace: input.context.runWorkspace, semanticStatus,
          }),
          ...(effectKind ? { effectKind } : {}),
          ...runtimeV2EditorConsoleDebugSummary(completion.type === "tool.completed" ? completion.editorConsole : undefined),
          ...(mutationCommitted ? { mutationCommitted: true } : {}),
          ...(effectCommitted ? { effectCommitted: true } : {}),
          ...(validationPassed !== null ? { validationPassed } : {}),
          ...(executionContractRevision !== null ? { executionContractRevision } : {}),
          ...(recordedContract ? { requiredValidationCount: recordedContract.receipt.contract.validations.length } : {}),
          ...(evidenceVersions.length > 0 ? { evidenceVersions } : {}),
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
        return timed(completion);
      } catch (error) {
        return timed(await handleRuntimeV2ToolExecutionFailure({ input, command, toolName, args, target, failureContextTarget, playMode, signal, error }));
      }
    },
  };
}
