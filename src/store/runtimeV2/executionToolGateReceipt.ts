import { currentUnityEditorIssue } from "../../lib/runtime-v2/unityEditorIssue";
import { FINITE_SHELL_ONLY, looksLongRunningShellCommand } from "../../lib/toolExecutionContract";
import { executionQuestionPolicy } from "./executionQuestionPolicy";
import { compactDebugString } from "../../lib/debugLog";
import type { RuntimeV2Command, RuntimeV2EventDraft, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime-v2";
import { authorizationFor, canSuggestManagedBrowser, runtimeV2ToolApprovalCapability, runtimeV2ToolCapabilityRestriction } from "./executionAuthorizationContext";
import { recordToolResultHistory, toolCompletionFor } from "./executionEvidence";
import { interruptedRuntimeV2ShellBatchReceipt } from "./executionSequentialShellBatchReceipt";
import type { RuntimeV2PlanToolAuthorizationResult } from "./executionPlanAuthorization";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { isWorkspaceMutationToolName, resolveWorkspaceMutationRequests } from "../../lib/workspaceMutationTools";
import { checkCarriedWorkPlanTargets } from "./approvedPlanContinuation";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { deriveUnityCompilation, unityCompilationMessage, unityCompilationTarget, type ApprovedPlanExecutionRepair } from "../../lib/runtime-v2/unityCompilation";
import { projectEditorPlayModeFilter, unityCommandArguments } from "../../lib/unityValidation";
import { commandContainsShellExecutable, normalizeValidationWorkspaceCwd, unityEditorShellRoute, unityValidationInvocations } from "../../lib/validationContract";
import { isRuntimeV2EditorDiagnosticRepair } from "../../lib/runtime-v2/editorConsoleEvidence";
import { readFileWindow, runUnityEditorOperation } from "../../lib/ipc";
import { deriveRuntimeV2ExecutionContract } from "../../lib/runtime-v2/executionContract";
import { reusableRuntimeV2ContractValidation, runtimeV2ContractSlotForCall, runtimeV2ContractValidationAttempts } from "../../lib/runtime-v2/executionContractCoverage";
import { validateToolAgainstPhaseAndPlan } from "./executionAuthorization";
import { resolveRuntimeV2ToolAuthorization } from "./executionExternalLocalRead";
import { prepareRuntimeV2DirectDelete, prepareRuntimeV2Mutation } from "./executionMutationPreflight";
import { sourceGateDiagnostic } from "./executionSourceDiagnostics";

/** Resolve effect permissions in order. An exact delete can establish that
 * its target is already absent before requesting approval for a write. */
export async function resolveRuntimeV2ToolEffectGate(input: Parameters<typeof resolveRuntimeV2ToolAuthorization>[0] & {
  readonly signal: AbortSignal;
}) {
  const { ports, command, toolName } = input;
  const directDelete = command.kind === "execute_tool" && toolName === "delete_workspace_path" &&
    aggregateForCurrentTurn(ports)?.strategy === "execute";
  const scope = validateToolAgainstPhaseAndPlan({ ...input, deferDirectDeleteSourceLease: directDelete });
  if (!scope.allowed) return { completion: runtimeV2ToolAuthorizationRejectionReceipt({ ...input, rejection: scope }) };

  const preparedDelete = directDelete ? await prepareRuntimeV2DirectDelete(input) : undefined;
  if (preparedDelete && "completion" in preparedDelete) return preparedDelete;
  const unityBlocked = unityPlayModePreExecutionReceipt(input);
  if (unityBlocked) return { completion: unityBlocked };

  const permission = await resolveRuntimeV2ToolAuthorization(input);
  if (!permission.allowed) return { completion: permission.completion };
  const unavailable = await unavailableUnityEditorReceipt(input);
  if (unavailable) return { completion: unavailable };
  if (preparedDelete) {
    const currentScope = validateToolAgainstPhaseAndPlan(input);
    if (!currentScope.allowed) {
      return { completion: runtimeV2ToolAuthorizationRejectionReceipt({ ...input, rejection: currentScope }) };
    }
  }
  return { authorization: permission.authorization, preparedDelete, mainReview: permission.mainReview };
}

/** An authorized live command cannot connect to a closed Editor. Reuse the
 * project-scoped observation until a refresh, reconnect or new user input. */
async function unavailableUnityEditorReceipt(input: Parameters<typeof resolveRuntimeV2ToolEffectGate>[0]) {
  const { ports, command, toolName, args, target, signal } = input;
  const workspace = ports.context.runWorkspace;
  if (toolName !== "run_command" || !workspace) return;
  const route = unityEditorShellRoute(args, workspace);
  if (!route || route.refresh) return;
  const state = aggregateForCurrentTurn(ports);
  if (!state || state.turn.workspaceKey !== workspace || state.run?.identity.runId !== command.run.runId) return;
  const requirement = state.objective.completionRequirement;
  if (requirement?.kind === "requested_operation" && requirement.channel === "command") return;
  const { projectRoot } = route;
  let reason = currentUnityEditorIssue(state, projectRoot);
  if (!reason) {
    if (!authorizationFor(ports).capabilityRegistry.tools.read_file?.enabled ||
        runtimeV2ToolCapabilityRestriction(ports, "read_file") || runtimeV2ToolApprovalCapability(ports, "read_file") ||
        runtimeV2ToolApprovalCapability(ports, toolName, args)) return;
    signal.throwIfAborted();
    try {
      const result = await runUnityEditorOperation("unity_probe_editor", { workspace, projectRoot }, signal,
        Math.min(Date.now() + 4_000, ports.lifecycleDeadlineAt ?? Infinity)) as { route?: string } | null;
      if (result?.route === "closed") reason = "unity_editor_closed";
    } catch (error) {
      if ((error instanceof Error ? error.message : String(error)).startsWith("UNITY_EDITOR_UNREACHABLE:")) reason = "unity_editor_unreachable";
    }
    signal.throwIfAborted();
  }
  if (!reason) return;
  const closed = reason === "unity_editor_closed";
  const content = ports.context.phaseLanguage === "zh"
    ? `项目 ${projectRoot} 的 Unity 编辑器${closed ? "未启动" : "无法连接"}，已跳过本次命令。可继续独立验证，重新连接后用 unity status 检查状态。`
    : `The Unity Editor for ${projectRoot} is ${closed ? "closed" : "unreachable"}. The live command was not executed. Continue independent checks. Use unity status without waiting to refresh after reconnecting.`;
  recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content });
  ports.logStoreEvent("runtime_v2_tool_execution_blocked", { turnId: command.run.turnId,
    runId: command.run.runId, commandKey: command.idempotencyKey, commandKind: command.kind, toolName, reasonCode: reason });
  return toolCompletionFor(ports, command, toolName, args, target, content, "blocked",
    command.kind === "execute_validation" ? "not_executed" : "execution_failed", undefined, undefined, reason);
}

/** The actual create or overwrite operation is only known after preflight. */
export async function prepareRuntimeV2AuthorizedMutation(input: Parameters<typeof prepareRuntimeV2Mutation>[0]) {
  const preparation = await prepareRuntimeV2Mutation(input);
  if (!preparation.allowed || !preparation.writeFileTarget) return preparation;
  const rejection = validateToolAgainstPhaseAndPlan({ ...input, writeFileTarget: preparation.writeFileTarget });
  if (!rejection.allowed) {
    return { allowed: false as const, completion: runtimeV2ToolAuthorizationRejectionReceipt({ ...input, rejection }) };
  }
  input.toolExecutionOptions.writeFileTarget = preparation.writeFileTarget;
  return preparation;
}

export async function projectValidationManifestDriftReceipt(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly signal: AbortSignal;
}): Promise<RuntimeV2EventDraft | null> {
  const { ports, command, toolName, args, target, signal } = input;
  const expected = command.payload.projectValidationManifestVersion;
  if (command.kind !== "execute_validation" || toolName !== "run_command" || typeof expected !== "string") return null;
  signal.throwIfAborted();
  const workspace = ports.context.runWorkspace;
  const path = normalizeValidationWorkspaceCwd(command.payload.projectValidationManifestPath ?? "package.json", workspace || "");
  const current = workspace && path && path !== "." ? await readFileWindow(path, workspace, 1, 1, 1, 1).catch(() => null) : null;
  signal.throwIfAborted();
  if (current?.contentVersion === expected) return null;
  const message = "PROJECT_VALIDATION_MANIFEST_CHANGED: Re-read the project manifest and confirm the current validation entry.";
  const receipt = toolCompletionFor(ports, command, toolName, args, target, message, "blocked", "not_executed",
    undefined, undefined, "project_validation_manifest_changed");
  return receipt.type === "validation.completed" ? { ...receipt, evidence: [] } : receipt;
}

export async function continuedPlanDriftReceipt(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly signal: AbortSignal;
}): Promise<RuntimeV2EventDraft | null> {
  const { ports, command, toolName, args, target } = input;
  if (!isWorkspaceMutationToolName(toolName) && command.kind !== "execute_validation") return null;
  const aggregate = aggregateForCurrentTurn(ports);
  if (!aggregate?.planContinuation) return null;
  const changed = await checkCarriedWorkPlanTargets(aggregate, ports.context.runWorkspace || "", input.signal);
  if (!changed.length) return null;
  const reason = ports.context.phaseLanguage === "en"
    ? "Previously committed files changed. Review them before continuing the plan."
    : "已提交的文件发生变化，请复核后继续计划。";
  const detail = [reason, "", ...changed.map(path => `- ${path}`)].join("\n");
  ports.live.permissionRejection = { reason, finalMarkdown: detail, continuationDriftTargets: changed };
  recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content: detail });
  return toolCompletionFor(ports, command, toolName, args, target, detail, "blocked", "source_mismatch");
}

/** Gate before cached observations, approval and execution. A prior approval
 * cannot override the current Turn's durable capability restrictions. */
export function runtimeV2ToolPreExecutionReceipt(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
}): RuntimeV2EventDraft | null {
  const { ports, command, toolName, args, target } = input;
  ports.logStoreEvent("runtime_v2_tool_execution_started", {
    turnId: command.run.turnId, runId: command.run.runId,
    commandKey: command.idempotencyKey, commandKind: command.kind, toolName,
    target: toolName === "run_isolated_test" ? null : target || null,
  });
  const interrupted = interruptedRuntimeV2ShellBatchReceipt(input);
  if (interrupted) return interrupted;
  const aggregate = aggregateForCurrentTurn(ports);
  const restriction = executionQuestionPolicy(aggregate)?.mode === "first"
    ? "The user requested questions before work. Call ask_user_questions alone and wait for the answer."
    : runtimeV2ToolCapabilityRestriction(ports, toolName, args);
  if (restriction) {
    const content = `TURN_CAPABILITY_RESTRICTED: ${restriction}`;
    recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content });
    const receipt = toolCompletionFor(ports, command, toolName, args, target, content,
      "blocked", "not_authorized", undefined, undefined, "turn_capability_restricted");
    return receipt.type === "validation.completed"
      ? { ...receipt, evidence: [], failureKind: "not_executed", failureReasonCode: "turn_capability_restricted" }
      : receipt;
  }
  // The native runner rejects persistent commands before starting a process.
  // Keep the same capability boundary before approval and effect dispatch.
  if (toolName === "run_command" && looksLongRunningShellCommand(args.command)) {
    const reason = "shell_requires_managed_service";
    const content = "TOOL_NOT_EXECUTED: " + FINITE_SHELL_ONLY + (canSuggestManagedBrowser(ports)
      ? " For a local web check, use browser_evaluate (via tool_search if needed) with a verified loopback url, start_command and start_cwd. Inspect package scripts first. If a desktop launcher wraps Vite, use the frontend package's Vite script directly. Headless results cover only the web UI."
      : "");
    recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content });
    ports.logStoreEvent("runtime_v2_tool_execution_blocked", { turnId: command.run.turnId,
      runId: command.run.runId, commandKey: command.idempotencyKey, toolName, reason });
    return toolCompletionFor(ports, command, toolName, args, target, content, "blocked", "not_executed",
      undefined, undefined, reason);
  }
  const contract = command.kind === "execute_validation" ? deriveRuntimeV2ExecutionContract(aggregate) : null;
  if (aggregate && contract) {
    const slot = runtimeV2ContractSlotForCall(contract, toolName, args, aggregate.turn.workspaceKey);
    const managedUnity = slot?.check.kind === "unity_playmode" && !command.payload.unityPlayModeBinding;
    const alreadyAttempted = !!slot && slot.check.kind !== "unity_playmode" &&
      runtimeV2ContractValidationAttempts(aggregate, contract).has(slot.slotId);
    if (managedUnity || alreadyAttempted) {
      const reused = alreadyAttempted ? reusableRuntimeV2ContractValidation(aggregate, toolName, args) : undefined;
      const reason = reused ? "contract_validation_reused" : managedUnity
        ? "contract_unity_managed_validation_required" : "contract_validation_already_attempted";
      const content = reused
        ? `VALIDATION_REUSED: the current contract and workspace version already passed this check. Receipt: ${reused.eventId}. No command ran again.`
        : managedUnity
        ? "Runtime runs this PlayMode check using the bound project Editor once compilation and the declared test files are ready."
        : "This validation already has a receipt for the current contract and workspace version. Use that receipt to finish or correct the underlying issue.";
      recordToolResultHistory({ ports, command, toolName, target, status: reused ? "succeeded" : "blocked", content });
      const receipt = toolCompletionFor(ports, command, toolName, args, target, content, "blocked", "not_executed", undefined, undefined, reason);
      return receipt.type === "validation.completed" && reused ? { ...receipt, reusedValidationEventId: reused.eventId } : receipt;
    }
  }
  const shell = toolName === "run_command" && typeof args.command === "string" ? args.command : "";
  if (!shell) return null;
  const inspectProcesses = commandContainsShellExecutable(shell, "ps");
  const wait = commandContainsShellExecutable(shell, "sleep");
  if (!inspectProcesses && !wait) return null;
  if (!isRuntimeV2EditorDiagnosticRepair(aggregate)) return null;
  const compile = wait ? deriveUnityCompilation(aggregate)?.receipt?.result : undefined;
  const reason = compile?.status === "failed" ? "unity_compilation_already_failed" : "unity_editor_status_requires_bound_probe";
  const content = compile?.status === "failed"
    ? `The bound Editor already returned a compilation failure. Inspect the reported source and assembly definitions using workspace tools, then correct the cause before rechecking.\n${unityCompilationMessage(compile)}`
    : "Use the bound Unity Console reader for this workspace's Editor connection and compilation state. The runtime performs bounded checks when the Editor is busy.";
  recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content });
  ports.logStoreEvent("runtime_v2_tool_execution_blocked", { turnId: command.run.turnId,
    runId: command.run.runId, commandKey: command.idempotencyKey, commandKind: command.kind, toolName, reasonCode: reason });
  const receipt = toolCompletionFor(ports, command, toolName, args, target, content,
    "blocked", "not_executed", undefined, undefined, reason);
  return receipt.type === "validation.completed" ? { ...receipt, evidence: [] } : receipt;
}

/** Automatic preparation requires a real project scope and cannot exercise a
 * capability requiring an explicit proposal. Settle preparation without claiming
 * an observation; model-proposed reads keep the ordinary deny/review gate. */
export function runtimeV2AutomaticObservationDeferredReceipt(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
): RuntimeV2EventDraft | null {
  const hasWorkspace = !!String(ports.context.runWorkspace || "").trim();
  const restriction = runtimeV2ToolCapabilityRestriction(ports, "get_project_skeleton");
  const requiredReview = runtimeV2ToolApprovalCapability(ports, "get_project_skeleton");
  if (hasWorkspace && !restriction && !requiredReview) return null;
  ports.logStoreEvent("runtime_v2_automatic_observation_deferred", {
    turnId: command.run.turnId, runId: command.run.runId,
    reason: !hasWorkspace ? "no_workspace" : restriction ? "turn_capability_restricted" : "turn_requires_human_review",
    capability: restriction || requiredReview,
  });
  return { type: "command.completed", run: command.run, idempotencyKey: command.idempotencyKey, status: "succeeded" };
}

export function unityPlayModePreExecutionReceipt(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
}): RuntimeV2EventDraft | null {
  const { ports, command, toolName, args, target } = input;
  if (toolName !== "run_command") return null;
  const shell = String(args.command || "");
  const checks = unityValidationInvocations(shell);
  const testCall = checks.some(check => check.kind !== "recompile") ||
    unityCommandArguments(shell)?.slice(0, 3).join(" ").toLowerCase() === "command test run";
  if (!testCall) return null;
  const aggregate = aggregateForCurrentTurn(ports);
  const compile = deriveUnityCompilation(aggregate)?.receipt?.result;
  const authority = command.payload.validationAuthority as RuntimeV2ExecutionValidationAuthority | undefined;
  const needsRevision = command.kind === "execute_validation" && authority?.kind === "work_plan" &&
    !authority.useProjectEditor && compile?.editor === "connected" && projectEditorPlayModeFilter(shell);
  const repair: ApprovedPlanExecutionRepair | undefined = needsRevision && compile?.status !== "failed" ? {
    kind: "playmode_route", target: shell,
    diagnostic: "The project is already open. Review the same suite with the project Editor route and the expected case count.",
  } : undefined;
  if (compile?.status !== "failed" && !repair) return null;
  const reason = repair ? "unity_playmode_route_requires_revision" : "unity_compilation_failed";
  const content = repair ? repair.diagnostic! : `Unity compilation must pass before tests run.\n${unityCompilationMessage(compile!)}`;
  recordToolResultHistory({ ports, command, toolName, target, status: "blocked", content });
  const receipt = toolCompletionFor(ports, command, toolName, args, target, content, "blocked", "not_executed", undefined, undefined, reason);
  return receipt.type === "validation.completed"
    ? { ...receipt, evidence: [], failureKind: "not_executed", failureReasonCode: reason, ...(repair ? { approvedPlanRepair: repair } : {}) }
    : receipt;
}

function summarizeGateToolArguments(
  toolName: string,
  args: Record<string, unknown>,
  target: string,
): string | null {
  if (toolName === "record_execution_contract") {
    const rawChanges = Array.isArray(args.changes) ? args.changes : [];
    const targets = rawChanges.flatMap((entry: any) =>
      Array.isArray(entry?.targets) ? entry.targets.map((item: unknown) => String(item || "").trim()).filter(Boolean) : []
    ).slice(0, 6);
    const rawValidations = Array.isArray(args.validations) ? args.validations : [];
    const commands = rawValidations
      .map((entry: any) => String(entry?.command || "").trim())
      .filter(Boolean)
      .slice(0, 3);
    return compactDebugString(JSON.stringify({ changesCount: rawChanges.length, targets, validationCommands: commands }), 220);
  }
  if (typeof args.command === "string" && args.command.trim()) {
    return compactDebugString(args.command, 160);
  }
  return target ? compactDebugString(target, 160) : null;
}

/** The same causal rejection receipt is used before approval and after
 * trusted mutation preparation has resolved the actual file operation. */
export function runtimeV2ToolAuthorizationRejectionReceipt(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly failureContextTarget: string;
  readonly rejection: RuntimeV2PlanToolAuthorizationResult;
}): RuntimeV2EventDraft {
  const { ports, command, toolName, args, target, failureContextTarget, rejection } = input;
  const content = `TOOL_BLOCKED: ${rejection.reason}`;
  const argSummary = summarizeGateToolArguments(toolName, args, target);
  recordToolResultHistory({ ports, command, toolName, target: failureContextTarget, status: "blocked", content });
  ports.logStoreEvent("runtime_v2_tool_execution_blocked", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    commandKey: command.idempotencyKey,
    commandKind: command.kind,
    toolName,
    target: target || null,
    reason: rejection.reasonCode,
    ...(rejection.missingSourceTargets?.length ? sourceGateDiagnostic(input, rejection.missingSourceTargets) : {}),
    detail: compactDebugString(rejection.reason || "", 320),
    ...(argSummary ? { argSummary } : {}),
  });
  const receipt = toolCompletionFor(ports, command, toolName, args, failureContextTarget, content,
    "blocked", rejection.failureKind || "not_authorized", undefined, undefined, rejection.reasonCode || undefined);
  if (receipt.type === "tool.completed" && rejection.missingSourceTargets?.length) {
    return { ...receipt, missingSourceTargets: rejection.missingSourceTargets };
  }
  if (receipt.type !== "tool.completed" || !["approved_plan_write_file_operation_scope", "approved_plan_mutation_scope",
      "continued_plan_mutation_scope"].includes(rejection.reasonCode || "")) return receipt;
  const aggregate = aggregateForCurrentTurn(ports);
  const compile = deriveUnityCompilation(aggregate)?.receipt?.result;
  if (aggregate?.workPlan?.status !== "approved" || compile?.status !== "failed") return receipt;
  const workspace = aggregate.turn.workspaceKey;
  const requested = resolveWorkspaceMutationRequests(toolName, args, target);
  const planned = new Set(aggregate.sealedWorkPlan?.draft.steps
    .filter(step => step.operation !== "preserve").flatMap(step => step.targets.map(path => unityCompilationTarget(path, workspace))));
  const repairTarget = requested.flatMap(request => {
    const path = unityCompilationTarget(request.target, workspace);
    return path && !planned.has(path) && (request.operation === "create" && /\.asm(?:def|ref)$/i.test(path) ||
      compile.diagnostics?.some(diagnostic => diagnostic.file && unityCompilationTarget(diagnostic.file, workspace) === path))
      ? [path] : [];
  })[0];
  return repairTarget ? { ...receipt, approvedPlanRepair: {
    kind: "compiler_scope", target: repairTarget, diagnostic: unityCompilationMessage(compile).slice(0, 1_600),
  } } : receipt;
}
