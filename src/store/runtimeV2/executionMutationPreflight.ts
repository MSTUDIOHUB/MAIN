import { runtimeV2FileRoot, runtimeV2FullAccess } from "./executionFullAccess";
import {
  checkSourceSyntax,
  findSymbolReferences,
  getFileMetadata,
  observeWorktreeAbsence,
} from "../../lib/ipc";
import {
  executeTool,
  type ToolExecutionOptions,
} from "../../lib/toolExecutor";
import {
  buildToolDiffPreview,
  type ToolDiffPreview,
} from "../../lib/toolDiff";
import type {
  RuntimeV2Command,
  RuntimeV2EventDraft,
  TurnAggregateV1,
} from "../../lib/runtime-v2";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { inferMutationRecoveryRange, preflightWorkspaceMutation, type WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import { parseApplyPatch } from "../../lib/applyPatchTool";
import { sha256Hex } from "../../lib/sha256";
import { sourceGateDiagnostic } from "./executionSourceDiagnostics";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { isWorkspaceUnityProject } from "../../lib/unityAssemblyReferences";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import {
  executeRuntimeV2ToolWithDeadline,
  type RuntimeV2ToolDeadlineBoundary,
} from "./executionToolDeadline";
import {
  recordToolResultHistory,
  toolCompletionFor,
} from "./executionEvidence";
import {
  runtimeV2ProviderToolCallIdentity,
} from "./providerToolSurface";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { acceptsRuntimeV2PatchMatch, runtimeV2MutationLeases, validateRuntimeV2MutationLease } from "./correctiveMutationPolicy";
import { runtimeV2ToolApprovalCapability, runtimeV2ToolCapabilityRestriction } from "./executionAuthorizationContext";
import { MUTATION_SOURCE_CHANGED_REASON, runtimeV2MutationLeaseRejectionReason, runtimeV2MutationSourceRefreshInstruction } from "./executionMutationRejection";

type RuntimeV2MutationPreparation =
  | {
      readonly allowed: true;
      readonly diffPreview?: ToolDiffPreview;
      readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
    }
  | {
      readonly allowed: false;
      readonly completion: RuntimeV2EventDraft;
    };

type RuntimeV2MutationPreflightFailureKind =
  | "source_mismatch"
  | "target_invalid"
  | "mutation_rejected"
  | "protocol_invalid";

function canObserveTarget(ports: RuntimeV2ExecutionPortsInput, path: string) {
  return !runtimeV2ToolCapabilityRestriction(ports, "read_file", { path }) &&
    !runtimeV2ToolApprovalCapability(ports, "read_file", { path });
}

/** An already satisfied file operation needs no write. It cannot count as a
 * mutation or provide source authority to a later call. */
function preparationReceipt(
  input: { ports: RuntimeV2ExecutionPortsInput; command: RuntimeV2Command; args: Record<string, unknown> },
  toolName: "write_file" | "delete_workspace_path", target: string, message: string, reasonCode?: string,
): RuntimeV2EventDraft {
  const { ports, command, args } = input;
  const status = reasonCode ? "blocked" : "succeeded";
  const content = reasonCode ? message : JSON.stringify({ success: true, noOp: true, path: target, message });
  recordToolResultHistory({ ports, command, toolName, target, status, content });
  if (!reasonCode) ports.logStoreEvent("runtime_v2_tool_execution_completed", {
    turnId: command.run.turnId, runId: command.run.runId, sessionKey: command.run.sessionKey,
    commandKey: command.idempotencyKey, commandKind: command.kind, toolName, target, status,
    noOp: true, effectKind: "observation", mutationCommitted: false, effectCommitted: false,
    validationPassed: null, evidenceVersions: [],
  });
  const completion = toolCompletionFor(ports, command, toolName, args, target, content, status,
    reasonCode ? "protocol_invalid" : undefined, undefined, undefined, reasonCode);
  return completion.type === "tool.completed" && !reasonCode
    ? { ...completion, modelContent: content, ...(toolName === "delete_workspace_path" ? { observedAbsentDeleteTarget: target } : {}) }
    : completion;
}

const SHA256_VERSION_RE = /^sha256-[a-f0-9]{64}$/;

/** Track whether a file was created within this exact Run and has not been
 * deleted or externally modified/observed by a shell command since. Rust's
 * delete_workspace_path still enforces live disk sha256 equality at commit. */
export function latestSameRunCreatedFileVersion(
  aggregate: TurnAggregateV1 | null | undefined,
  target: string,
  workspaceKey: string,
): string | undefined {
  const run = aggregate?.run?.identity;
  if (!aggregate || !run || !target) return undefined;
  let createdInRun = false;
  let latestVersion: string | undefined;
  for (const event of aggregate.events) {
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, run)) continue;
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    if (
      event.observedWorkspaceVersions?.some((entry) => sameRuntimeV2File(entry.target, target, workspaceKey)) ||
      event.observedWorkspaceRemovals?.some((entry) => sameRuntimeV2File(entry.target, target, workspaceKey))
    ) {
      createdInRun = false;
      latestVersion = undefined;
      continue;
    }
    if (event.effectKind === "workspace_change") {
      for (const req of event.mutationRequests || []) {
        if (!sameRuntimeV2File(req.target, target, workspaceKey)) continue;
        if (req.operation === "create") {
          createdInRun = true;
        } else if (req.operation === "delete") {
          createdInRun = false;
          latestVersion = undefined;
        }
      }
      for (const item of event.evidence) {
        if (
          item.kind === "mutation" &&
          sameRuntimeV2File(item.target, target, workspaceKey) &&
          typeof item.version === "string" &&
          SHA256_VERSION_RE.test(item.version)
        ) {
          latestVersion = item.version;
        }
      }
    }
    if (createdInRun) {
      for (const item of event.evidence) {
        if (
          item.kind === "source" &&
          sameRuntimeV2File(item.target, target, workspaceKey) &&
          typeof item.version === "string" &&
          SHA256_VERSION_RE.test(item.version)
        ) {
          latestVersion = item.version;
        }
      }
    }
  }
  return createdInRun ? latestVersion : undefined;
}

export async function prepareRuntimeV2DirectDelete(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly path: string; readonly expectedVersion: string } | { readonly completion: RuntimeV2EventDraft }> {
  const { ports, command, args, signal } = input;
  const workspace = runtimeV2FileRoot(ports, command);
  const fullAccess = runtimeV2FullAccess(ports, command);
  const target = workspace && (fullAccess
    ? normalizeRuntimeV2FileIdentity(args.path, workspace) : normalizeValidationWorkspaceCwd(args.path, workspace));
  const finish = (message: string, reasonCode?: string) =>
    preparationReceipt(input, "delete_workspace_path", target || input.target, message, reasonCode);
  if (!target || target === ".") {
    return { completion: finish(fullAccess
      ? "Use an exact file path without parent traversal. Outside the workspace, specify an absolute local path."
      : "Use the exact workspace-relative file listed in the delete contract.", "invalid_delete_target") };
  }
  if (canObserveTarget(ports, target)) {
    const absent = await observeWorktreeAbsence(workspace, [target], fullAccess).then(paths => Array.isArray(paths) && paths.includes(target), () => false);
    signal.throwIfAborted();
    if (absent) {
      return { completion: finish("The target is already absent.") };
    }
  }
  const lease = validateRuntimeV2MutationLease({
    ports, toolCallId: String(command.payload.toolCallId || ""), toolName: "delete_workspace_path", args, target: input.target,
  });
  const expectedVersion = lease?.allowed && lease.lease?.version;
  if (expectedVersion && SHA256_VERSION_RE.test(expectedVersion)) return { path: target, expectedVersion };
  const createdVersion = latestSameRunCreatedFileVersion(aggregateForCurrentTurn(ports), target, workspace);
  if (createdVersion && SHA256_VERSION_RE.test(createdVersion)) return { path: target, expectedVersion: createdVersion };
  const content = runtimeV2MutationLeaseRejectionReason({
    toolName: "delete_workspace_path", unexpectedTargets: lease?.unexpectedTargets.length ? lease.unexpectedTargets : [target],
    leaseTargets: lease?.leases.map(entry => entry.target) || [],
  });
  return { completion: finish(content, lease?.reasonCode || "mutation_source_lease_missing") };
}

/** Build the single canonical rejection receipt consumed by provider history,
 * the durable effect ledger, projections, and terminal diagnostics. */
export function runtimeV2MutationPreflightFailureReceipt(input: {
  readonly message?: string | null;
  readonly reason?: string | null;
  readonly recoveryKind?: string | null;
  readonly sourceRefreshHint?: string | null;
}): {
  readonly content: string;
  readonly failureKind: RuntimeV2MutationPreflightFailureKind;
  readonly failureReasonCode: string;
} {
  const reason = String(input.reason || "invalid_mutation").trim() ||
    "invalid_mutation";
  const normalizedReason = reason
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "invalid_mutation";
  const recoveryKind = String(input.recoveryKind || "").trim();
  return {
    content: [
      String(input.message || "").trim() ||
        `MUTATION_PREFLIGHT_BLOCKED: ${reason}`,
      String(input.sourceRefreshHint || "").trim(),
    ].filter(Boolean).join("\n"),
    failureKind: recoveryKind === "source_mismatch"
      ? "source_mismatch"
      : recoveryKind === "target_invalid"
        ? "target_invalid"
        : recoveryKind === "mutation_rejected"
          ? "mutation_rejected"
          : "protocol_invalid",
    failureReasonCode: `mutation_preflight_${normalizedReason}`,
  };
}

/**
 * Run the source-safety gate and prepare a bounded diff before the Tool port
 * commits a workspace mutation. This module owns mutation preparation only;
 * authorization and the eventual write remain Tool-port responsibilities.
 */
export async function prepareRuntimeV2Mutation(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly failureContextTarget: string;
  readonly toolExecutionOptions: ToolExecutionOptions;
}): Promise<RuntimeV2MutationPreparation> {
  const workspace = runtimeV2FileRoot(input.ports, input.command);
  const leases = input.toolName === "replace_in_file" || input.toolName === "apply_patch"
    ? runtimeV2MutationLeases(input.ports, String(input.command.payload.toolCallId || ""))
    : [];
  const preparedSources = new Map<string, string>();
  const changedSources = new Map<string, string>();
  const preflight = await preflightWorkspaceMutation({
    toolName: input.toolName,
    args: input.args,
    language: input.ports.context.phaseLanguage,
    sessionKey: input.ports.context.runSessionKey,
    workspaceRoot: workspace,
    fullAccess: input.toolExecutionOptions.fullAccess?.(),
    unityProject: isWorkspaceUnityProject(input.ports.context.projectBaselineContext, workspace),
    includeRecoverySource: false,
    acceptPatchMatch: (path, staged, text) => {
      const lease = leases.find(entry => sameRuntimeV2File(entry.target, path, workspace));
      return !lease || acceptsRuntimeV2PatchMatch(lease, preparedSources.get(path), staged, text);
    },
    readFile: async (path) => {
      const current = String(await executeRuntimeV2ToolWithDeadline({
        toolName: "read_file",
        lifecycleDeadlineAt: input.ports.lifecycleDeadlineAt,
        now: input.ports.now,
        onTimeout: (
          timeoutMs: number,
          boundary: RuntimeV2ToolDeadlineBoundary,
        ) => {
          input.ports.logStoreEvent(
            boundary === "lifecycle"
              ? "runtime_v2_lifecycle_deadline_reached"
              : "runtime_v2_tool_deadline_exceeded",
            {
              turnId: input.command.run.turnId,
              runId: input.command.run.runId,
              commandKind: input.command.kind,
              toolName: "read_file",
              target: path,
              timeoutMs,
              lifecycleDeadlineAt: boundary === "lifecycle"
                ? input.ports.lifecycleDeadlineAt
                : null,
            },
          );
        },
        task: () => executeTool(
          "read_file",
          { path, __raw: true },
          workspace,
          input.ports.context.runSessionKey,
          { ...input.toolExecutionOptions, skipSessionToolUnlock: true },
        ),
      }));
      const lease = leases.find(entry => sameRuntimeV2File(entry.target, path, workspace));
      if (lease && /^sha256-[a-f0-9]{64}$/.test(lease.version) && lease.version !== `sha256-${sha256Hex(current)}`) {
        changedSources.set(path, current);
        throw new Error("Source version changed before mutation preparation.");
      }
      preparedSources.set(path, current);
      return current;
    },
    probeFileAvailability: async (path) => {
      try {
        await getFileMetadata(path, workspace, input.toolExecutionOptions.fullAccess?.());
        return "exists";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error || "");
        return message.startsWith("FILE_METADATA_NOT_FOUND:") ? "absent" : "unknown";
      }
    },
    checkSyntax: checkSourceSyntax,
    findReferences: (symbol) => findSymbolReferences({
      symbol,
      maxResults: 80,
    }, workspace),
  });
  if (preflight.reason === "identical_content" && preflight.path && canObserveTarget(input.ports, preflight.path)) {
    return { allowed: false, completion: preparationReceipt(input, "write_file", preflight.path, "The file already has this content.") };
  }
  if (!preflight.ok || changedSources.size > 0) {
    const rejectedActionIdentity =
      runtimeV2ProviderToolCallIdentity({
        name: input.toolName,
        arguments: input.args,
      });
    const staleSource = changedSources.entries().next().value;
    const mismatchPath = staleSource?.[0] || preflight.patchRecoveryMismatch?.target || preflight.path || input.target;
    const mismatchRange = preflight.patchRecoveryMismatch?.target === mismatchPath
      ? preflight.patchRecoveryMismatch?.requestedRange
      : null;
    const sourceMismatch = preflight.recoveryKind === "source_mismatch";
    const requiresCurrentRead = sourceMismatch || !!staleSource;
    let recoveryRange = mismatchRange;
    if (staleSource && !recoveryRange) {
      const current = staleSource[1];
      const anchors = input.toolName === "apply_patch"
        ? parseApplyPatch(String(input.args.patch || "")).operations
          .filter(operation => sameRuntimeV2File(operation.path, mismatchPath, workspace))
          .flatMap(operation => operation.hunks.map(hunk => hunk.oldText))
        : [String(input.args.search_text || "")];
      const anchor = anchors.find(text => !current.includes(text.replace(/\n$/, ""))) || anchors[0];
      if (anchor) recoveryRange = inferMutationRecoveryRange(current, anchor);
    }
    const failureReceipt = requiresCurrentRead
      ? {
          content: [
            `MUTATION_SOURCE_CHANGED: ${mismatchPath}. The edit was rejected before writing.`,
            runtimeV2MutationSourceRefreshInstruction({ target: mismatchPath, requestedRange: recoveryRange }),
          ].join("\n"),
          failureKind: "source_mismatch" as const,
          failureReasonCode: MUTATION_SOURCE_CHANGED_REASON,
        }
      : runtimeV2MutationPreflightFailureReceipt({
          message: preflight.message,
          reason: preflight.reason,
          recoveryKind: preflight.recoveryKind,
        });
    const receiptTarget = requiresCurrentRead ? mismatchPath : preflight.path || input.failureContextTarget;
    const content = failureReceipt.content;
    recordToolResultHistory({
      ports: input.ports,
      command: input.command,
      toolName: input.toolName,
      target: receiptTarget,
      status: "failed",
      content,
    });
    input.ports.logStoreEvent("runtime_v2_mutation_preflight_rejected", {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKey: input.command.idempotencyKey,
      ...(requiresCurrentRead ? sourceGateDiagnostic(input, [mismatchPath], !!staleSource) : {}),
      commandKind: input.command.kind,
      toolName: input.toolName,
      target: receiptTarget || null,
      reason: requiresCurrentRead ? MUTATION_SOURCE_CHANGED_REASON : preflight.reason || "invalid_mutation",
      recoveryKind: requiresCurrentRead ? "source_mismatch" : preflight.recoveryKind || null,
      mismatchTarget: requiresCurrentRead ? mismatchPath : null,
      mismatchStartLine: recoveryRange?.startLine || null,
      mismatchEndLine: recoveryRange?.endLine || null,
      message: preflight.message?.slice(0, 1_000) || null,
      actionIdentity: rejectedActionIdentity,
    });
    return {
      allowed: false,
      completion: toolCompletionFor(
        input.ports,
        input.command,
        input.toolName,
        input.args,
        receiptTarget,
        content,
        "failed",
        failureReceipt.failureKind,
        undefined,
        undefined,
        failureReceipt.failureReasonCode,
      ),
    };
  }
  input.toolExecutionOptions.preparedSources = preparedSources;
  try {
    return {
      allowed: true,
      writeFileTarget: preflight.writeFileTarget,
      diffPreview: await buildToolDiffPreview(
        input.toolName,
        input.args,
        {
          workspace, preparedSources,
          sessionKey: input.ports.context.runSessionKey,
        },
      ),
    };
  } catch (error) {
    input.ports.logStoreEvent("runtime_v2_tool_diff_preview_failed", {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKind: input.command.kind,
      toolName: input.toolName,
      target: input.target || null,
      error: error instanceof Error ? error.message : String(error),
    });
    return { allowed: true, writeFileTarget: preflight.writeFileTarget };
  }
}
