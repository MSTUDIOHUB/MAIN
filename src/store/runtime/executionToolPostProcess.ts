import { isExecutableScriptSkillEntry, resolveSkillId, skillReference } from "../../lib/agentSkills";
import type { ChatArtifact } from "../../lib/chatArtifact";
import type { ToolDiffPreview } from "../../lib/toolDiff";
import { ensureVersionedReadFileResultForModel } from "../../lib/readFileWindow";
import { isSourceNavigationResult } from "../../lib/sourceNavigation";
import type { ToolExecutionOptions } from "../../lib/toolExecutor";
import { knowledgeSearchTraceFields } from "../../lib/knowledgeReferences";
import {
  runtimeV2EditorConsoleDebugSummary,
  type RuntimeV2PipelineConsoleSample,
} from "../../lib/runtime/editorConsoleEvidence";
import type { RuntimeV2Command, RuntimeV2EventDraft, RuntimeV2SkillLoadReceipt } from "../../lib/runtime";
import { sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import { isMainSelfControlToolName, RUNTIME_V2_SOURCE_READ_TOOL_NAMES, UNITY_CLI_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime/workspaceReadPolicy";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { runtimeV2CatalogToolSource, type RuntimeV2ToolAuthorizationResult } from "./executionAuthorizationContext";
import { captureCommandFailure, commandReceiptLimit } from "./executionCommandDiagnostics";
import { commandFeedback } from "./executionCommandEvidence";
import { buildCommandLogDiagnostics } from "./executionCommandLog";
import type { recordAdmittedRuntimeV2Contract } from "./executionContract";
import {
  attachRuntimeV2WorkspaceObservations,
  notifyRuntimeV2WorkspaceGitStatusMayChange,
  recordRuntimeV2CommittedToolEffect,
} from "./executionEffectEvidence";
import {
  nextEvidenceId,
  parseResultRecord,
  recordToolResultHistory,
  toolCompletionFor,
  toolResultStatusForCompletion,
  withToolPresentation,
} from "./executionEvidence";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { mainToolReceipts } from "./executionMainPolicy";
import { applyRuntimeV2PostWriteSourceReceipt } from "./executionMutationRejection";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { resolveRuntimeV2PostWriteMaxChars } from "./executionText";
import { logRuntimeV2SkillLoad } from "./executionToolDefinitions";
import { executeRuntimeV2ToolWithDeadline } from "./executionToolDeadline";
import { runtimeV2StructuredToolOutcome } from "./executionToolOutcome";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { recoverRuntimeV2UnityConsole, runtimeV2ConnectorForCall } from "./executionUnityOfficialMcp";
import { unityPlayModeConsoleFailure } from "./executionUnityPlayMode";
import { resolveRuntimeV2SourceEvidenceVersion } from "./sourceEvidenceVersion";
import { runtimeV2ToolModelContent } from "./readOnlyToolReceipt";
import { executeTool } from "../../lib/toolExecutor";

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

/** Omit a parent SKILL.md version when reading an unloaded Skill resource for the first time. */
export function normalizeLoadSkillResourceArgs(
  input: RuntimeV2ExecutionPortsInput,
  executionArgs: Record<string, unknown>,
): Record<string, unknown> {
  if (
    typeof executionArgs.resource !== "string" ||
    !executionArgs.resource.trim() ||
    typeof executionArgs.expected_version !== "string" ||
    !executionArgs.expected_version.trim() ||
    executionArgs.start_line !== undefined ||
    executionArgs.start_char !== undefined ||
    executionArgs.section !== undefined ||
    executionArgs.section_cursor !== undefined
  ) {
    return executionArgs;
  }
  const catalog = input.context.skillCatalog;
  const skillIdArg = typeof executionArgs.skill_id === "string" ? executionArgs.skill_id : "";
  const resolvedId = resolveSkillId(catalog, skillIdArg);
  const entry = resolvedId ? catalog?.entries.find((candidate) => candidate.id === resolvedId) : undefined;
  if (!entry || executionArgs.expected_version.trim() !== entry.version) return executionArgs;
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
    return withoutVersion;
  }
  return executionArgs;
}

/** Build the replayable `skillLoad` receipt field for a succeeded `load_skill` call. */
export function resolveLoadedSkillReceipt(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  rawOutput: unknown,
): RuntimeV2SkillLoadReceipt | undefined {
  if (typeof rawOutput !== "string") return undefined;
  const parsedSkill = parseResultRecord(rawOutput);
  if ((parsedSkill?.type !== "skill.loaded" && parsedSkill?.type !== "skill.resource") || typeof parsedSkill.id !== "string") {
    return undefined;
  }
  const entry = input.context.skillCatalog?.entries.find((candidate) => candidate.id === parsedSkill.id);
  if (!entry) return undefined;
  const workspace = input.context.runWorkspace?.trim();
  const globalAccess = !workspace && runtimeV2FullAccess(input, command);
  const hasExecutableScripts = isExecutableScriptSkillEntry(entry);
  return {
    skillId: entry.id,
    hasExecutableScripts,
    executionAccess: workspace ? "workspace" : globalAccess ? "full_access" : "none",
    ...(globalAccess && hasExecutableScripts && { globalChatRoot: input.context.globalChatRoot }),
  };
}

export async function finalizeRuntimeV2ToolCompletion(params: {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly executionArgs: Record<string, unknown>;
  readonly target: string;
  readonly rawOutput: unknown;
  readonly nativeRoot: string;
  readonly toolExecutionOptions: ToolExecutionOptions;
  readonly authorization: RuntimeV2ToolAuthorizationResult;
  readonly authorizationForInput: ReturnType<typeof import("./executionAuthorizationContext").authorizationFor>;
  readonly diffPreview?: ToolDiffPreview;
  readonly artifact?: ChatArtifact;
  readonly recordedContract?: ReturnType<typeof recordAdmittedRuntimeV2Contract>;
  readonly preparedDelete?: { readonly path: string };
  readonly verifiedMcpWriteVersions: readonly { target: string; version: string; previousVersion: string }[];
  readonly finishObservation?: (receipt: RuntimeV2EventDraft, native: Record<string, unknown> | null) => Promise<RuntimeV2EventDraft>;
  readonly playMode?: ReturnType<typeof import("./executionUnityPlayMode").boundRuntimeV2UnityPlayMode>;
  readonly postPlayModeConsole?: RuntimeV2PipelineConsoleSample;
  readonly ioStartedAt: number;
  readonly parallelReadCount: number;
  readonly admittedReadWindowChars?: number;
  readonly signal: AbortSignal;
  readonly activity: (toolName: string, target: string) => Parameters<typeof executeRuntimeV2ToolWithDeadline>[0]["activity"];
  readonly deadline: (name: string) => Pick<Parameters<typeof executeRuntimeV2ToolWithDeadline>[0], "lifecycleDeadlineAt" | "now" | "onTimeout">;
}): Promise<RuntimeV2EventDraft> {
  const {
    input, command, toolName, args, executionArgs, target, rawOutput, nativeRoot,
    toolExecutionOptions, authorization, authorizationForInput, diffPreview, artifact,
    recordedContract, preparedDelete, verifiedMcpWriteVersions, finishObservation,
    playMode, postPlayModeConsole, ioStartedAt, parallelReadCount, admittedReadWindowChars,
    signal, activity, deadline,
  } = params;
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
  if (toolName === "load_skill" && completion.type === "tool.completed" && completion.status === "succeeded") {
    const skillLoad = resolveLoadedSkillReceipt(input, command, rawOutput);
    if (skillLoad) completion = { ...completion, skillLoad };
  }
  if (completion.type === "tool.completed" && completion.status === "succeeded" &&
      isMainSelfControlToolName(toolName) && runtimeV2CatalogToolSource(authorizationForInput, toolName) === "built_in") {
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
    sessionKey: command.run.sessionKey,
    commandKey: command.idempotencyKey,
    logStoreEvent: input.logStoreEvent,
  });
  return completion;
}
