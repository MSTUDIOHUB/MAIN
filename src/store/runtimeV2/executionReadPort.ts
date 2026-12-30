import { sha256Hex } from "../../lib/sha256";
import { authorizeToolForCurrentTurn, validateToolAgainstPhaseAndPlan } from "./executionAuthorization";
import { PREPARED_WORKSPACE_READ_TOOLS } from "../../lib/runtime-v2/workspaceReadPolicy";
import { RESERVED_READ_RECEIPT_UNAVAILABLE } from "../../lib/runtime-v2/toolReceipt";
import { runtimeV2ProviderReusableReadReceipt, runtimeV2ProviderToolCallIdentity } from "./providerToolSurface";
import type { RuntimeV2Command, RuntimeV2EventDraft } from "../../lib/runtime-v2";
import { getToolTarget } from "../../lib/toolTarget";
import { extractReadFileWindowMetadata } from "../../lib/readFileWindow";
import { parseSourceNavigationReceipt } from "../../lib/sourceNavigation";
import { runtimeV2CatalogToolSource } from "./executionAuthorizationContext";
import { runtimeV2ToolModelContent } from "./readOnlyToolReceipt";
import {
  aggregateForCurrentTurn,
  authorizationFor,
  deriveRuntimeV2ProviderEffectFacts,
  recordToolResultHistory,
  toolCompletionFor,
  type RuntimeV2ExecutionPortsInput,
} from "./executionContext";

export async function canOverlapRead(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command): Promise<boolean> {
  const toolName = String(command.payload.toolName);
  if (!ports.context.runWorkspace || command.kind !== "execute_tool" ||
      !PREPARED_WORKSPACE_READ_TOOLS.has(toolName) ||
      runtimeV2CatalogToolSource(authorizationFor(ports), toolName) !== "built_in" ||
      ports.live.coveredReadToolResults.has(String(command.payload.toolCallId))) return false;
  const args = command.payload.arguments as Record<string, unknown>;
  const target = getToolTarget(toolName, args);
  if (!validateToolAgainstPhaseAndPlan({ ports, command, toolName, args, target }).allowed) return false;
  const check = await authorizeToolForCurrentTurn(ports, toolName, args, { command, target });
  return check.allowed && !check.allowExternalLocalRead && !check.approvalRequired;
}

/** A reserved receipt must replay exactly or fail closed. No reservation means normal dispatch. */
export function replayReservedRead({
  input, command, toolName, toolCallId, args, target, cachedReceipt, parallelReadCount, admittedReadWindowChars,
}: {
  input: RuntimeV2ExecutionPortsInput;
  command: RuntimeV2Command;
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
  target: string;
  cachedReceipt: string | null;
  parallelReadCount: number;
  admittedReadWindowChars: number | undefined;
}): RuntimeV2EventDraft | undefined {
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
}
