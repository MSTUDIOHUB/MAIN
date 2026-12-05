import { assertWorkspaceFiles } from "../../lib/ipc";
import { isRuntimeV2LifecycleDeadlineError, runtimeV2EvidenceVersion, type RuntimeV2Command } from "../../lib/runtime-v2";
import { deriveRuntimeV2ExecutionContract, RUNTIME_V2_FILE_ASSERTION_TOOL_NAME, runtimeV2ExecutionContractSlots } from "../../lib/runtime-v2/executionContract";
import { canonicalJson } from "../../lib/canonicalJson";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions } from "./executionCapabilityRestrictions";
import { nextEvidenceId, validationResultEvent } from "./executionEvidence";
import { executeRuntimeV2ToolWithDeadline, logRuntimeV2ToolDeadline, RUNTIME_V2_SOURCE_TOOL_TIMEOUT_MS } from "./executionToolDeadline";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export async function executeRuntimeV2FileAssertions(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  signal: AbortSignal,
) {
  const toolName = RUNTIME_V2_FILE_ASSERTION_TOOL_NAME;
  const aggregate = aggregateForCurrentTurn(ports);
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const workspace = ports.context.runWorkspace;
  const authority = command.payload.validationAuthority as import("../../lib/runtime-v2").RuntimeV2ExecutionValidationAuthority | undefined;
  const slot = contract && authority?.contractSlot?.revision === contract.revision
    ? runtimeV2ExecutionContractSlots(contract).find(candidate => candidate.slotId === authority.contractSlot?.slotId)
    : undefined;
  const assertions = slot?.check.fileAssertions;
  const args = command.payload.arguments as Record<string, unknown> | undefined;
  const reasonCode = "workspace_file_assertion_unavailable";
  const english = ports.context.phaseLanguage === "en";
  const blocked = (message: string) => validationResultEvent(ports, command, false, [], "not_executed", {
    toolName, target: slot?.check.expectedOutcome || toolName, message,
  }, reasonCode);
  if (!workspace || aggregate?.strategy !== "execute" || aggregate.workPlan || aggregate.phase !== "validating" ||
      aggregate.run?.identity.runId !== command.run.runId || command.kind !== "execute_validation" ||
      command.payload.toolCallId || authority?.kind !== "direct_execute" || !assertions ||
      canonicalJson(assertions) !== canonicalJson(args?.file_assertions) ||
      runtimeV2CapabilityRestrictions(ports).includes("workspace_read") || runtimeV2ApprovalRequiredCapabilities(ports).includes("workspace_read")) {
    return blocked(english ? "The static assertion has no current workspace read authority." : "当前验收缺少此静态文件检查所需的工作区读取权限。");
  }
  const target = slot.check.expectedOutcome;
  let results: Awaited<ReturnType<typeof assertWorkspaceFiles>>;
  try {
    signal.throwIfAborted();
    results = await executeRuntimeV2ToolWithDeadline({
      toolName, toolTimeoutMs: RUNTIME_V2_SOURCE_TOOL_TIMEOUT_MS, lifecycleDeadlineAt: ports.lifecycleDeadlineAt,
      activity: { toolName, target, run: command.run, commandKey: command.idempotencyKey, signal, validation: true },
      now: ports.now,
      onTimeout: (timeoutMs, boundary) => logRuntimeV2ToolDeadline({ ports, command, toolName, target, timeoutMs, boundary }),
      task: () => assertWorkspaceFiles(workspace, assertions),
    });
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    if (isRuntimeV2LifecycleDeadlineError(error)) throw error;
    ports.logStoreEvent("runtime_v2_file_assertions_unavailable", {
      turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
      reason: error instanceof Error ? error.message : String(error),
    });
    return blocked(english ? "The workspace file assertions could not run." : "无法运行工作区文件断言。");
  }
  if (!Array.isArray(results as unknown) || results.length !== assertions.length || !results.every((result, index) =>
    result?.path === assertions[index]?.path && result.operator === assertions[index]?.operator &&
    ["passed", "failed", "unavailable"].includes(result.status))) {
    return blocked(english ? "The file assertion result was incomplete." : "文件断言回执不完整。");
  }
  const hasFailure = results.some(result => result.status === "failed");
  const passed = results.every(result => result.status === "passed");
  const labels = english ? { passed: "passed", failed: "failed", unavailable: "unavailable" }
    : { passed: "通过", failed: "未通过", unavailable: "无法检查" };
  const message = results.map(result => `${result.path} · ${result.operator} · ${labels[result.status]}`).join("\n");
  const evidence = passed || hasFailure ? [{
    id: nextEvidenceId(ports.live), kind: "validation" as const, target, version: runtimeV2EvidenceVersion(results),
  }] : [];
  ports.logStoreEvent("runtime_v2_file_assertions_completed", {
    turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
    passed, failed: results.filter(result => result.status === "failed").length,
    unavailable: results.filter(result => result.status === "unavailable").length,
  });
  return validationResultEvent(ports, command, passed, evidence,
    passed ? undefined : hasFailure ? "assertion_failed" : "not_executed",
    { toolName, target, message, observationSummary: message },
    passed ? undefined : hasFailure ? "workspace_file_assertion_failed" : reasonCode);
}
