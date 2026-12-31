import { literalInvocation } from "../../lib/runtime/commandReproduction";
import { currentRuntimeV2ArtifactDelivery } from "../../lib/runtime/skillArtifactEscape";
import { latestRuntimeV2WorkspaceChange } from "../../lib/runtime/validationReceipt";
import { sha256Hex } from "../../lib/sha256";
import { CREATE_ARTIFACT_TOOL_NAME } from "../../lib/runtime/workspaceReadPolicy";
import {
  BUILTIN_WORKSPACE_MUTATION_TOOL_NAMES,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import { getFileMetadata, observeWorktreeVersions, readFileWindow } from "../../lib/ipc";
import { getMcpToolOrigin } from "../../lib/mcpClient";
import { normalizeMcpWorkspace } from "../../lib/workspaceMcp";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import type { RuntimeV2Command, RuntimeV2EventDraft, RuntimeV2ToolEffectKind } from "../../lib/runtime";
import { runtimeV2ToolMayChangeWorkspace } from "../../lib/runtime/toolReceipt";
import { hasRuntimeV2ValidationVerdict } from "../../lib/runtime/validationAttempt";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime/turnTaskReceipt";
import { deriveRuntimeV2WorkspaceNetChanges, isRuntimeV2FileVersion } from "../../lib/runtime/validationReceipt";
import { ENABLE_UNITY_OFFICIAL_MCP_TOOL, RUNTIME_V2_SOURCE_READ_TOOL_NAMES, isRuntimeV2ReadOnlyToolName } from "../../lib/runtime/workspaceReadPolicy";
import {
  authorizationFor,
  isRuntimeV2ObservationRisk,
  isRuntimeV2EffectRisk,
  runtimeV2BoundEditorObservation,
  runtimeV2CatalogToolSource,
  runtimeV2ToolApprovalCapability,
  runtimeV2ToolCapabilityRestriction,
  runtimeV2ToolRiskForCall,
} from "./executionAuthorizationContext";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { deriveRuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { runtimeV2FileRoot, runtimeV2FullAccess } from "./executionFullAccess";
import { resolveArtifactTurnSurface } from "./readOnlyPolicy";

async function observeFileVersions(
  ports: RuntimeV2ExecutionPortsInput,
  workspace: string,
  paths: string[],
  command?: RuntimeV2Command,
) {
  // A historical receipt can identify a file after the grant has expired.
  // Only a live grant can authorize another native read outside the workspace.
  const external = paths.some(isAbsoluteWorkspacePath) && runtimeV2FullAccess(ports, command);
  const authorized = external ? paths : paths.filter(path => !isAbsoluteWorkspacePath(path));
  return new Map(authorized.length ? await observeWorktreeVersions(workspace, authorized, external) : []);
}

/** Positive observations only. Unknown, oversized, unauthorized and stale
 * paths cannot create artifact evidence. Never read content into the prompt. */
export async function commandArtifactObserver(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command) {
  if (command.kind !== "execute_tool" || command.payload.toolName !== "run_command") return;
  const workspace = runtimeV2FileRoot(ports, command);
  const state = aggregateForCurrentTurn(ports);
  if (!workspace || !state || state.strategy !== "execute" || state.workPlan) return;
  const inv = literalInvocation(command.payload.arguments as Record<string, unknown> || {}, workspace);
  if (!inv || inv.outputs.length !== 1) return;
  const latestMutationMatches = Boolean(
    inv.target &&
    latestRuntimeV2WorkspaceChange(state)?.evidence.some(
      item => item.kind === "mutation" && sameRuntimeV2File(item.target, inv.target!, workspace),
    ),
  );
  const escapedArtifactSkill = resolveArtifactTurnSurface({
    aggregate: state,
    liveMessages: ports.live?.messages,
    skillCatalog: ports.context.skillCatalog,
    hasExecutionAccess: Boolean(ports.context.runWorkspace?.trim() || runtimeV2FullAccess(ports, command)),
  }).escapedViaScriptSkill;
  if (!latestMutationMatches && !escapedArtifactSkill) return;
  const path = inv.outputs[0]!;
  const observe = async () => {
    if (runtimeV2ToolCapabilityRestriction(ports, "read_file") || runtimeV2ToolApprovalCapability(ports, "read_file") ||
        runtimeV2FileRoot(ports, command) !== workspace) return;
    try {
      return (await observeFileVersions(ports, workspace, [path], command)).get(path);
    } catch { return; }
  };
  const previousVersion = await observe();
  if (!previousVersion) return;
  return async () => {
    const version = await observe();
    if (version && version !== previousVersion && version !== "deleted" && version !== "sha256-" + sha256Hex("")) {
      return { path, previousVersion, version };
    }
  };
}

export async function observeRuntimeV2WorkspaceVersions(ports: RuntimeV2ExecutionPortsInput, command?: RuntimeV2Command,
    aggregate = aggregateForCurrentTurn(ports)) {
  const workspace = runtimeV2FileRoot(ports, command);
  if (!workspace || !aggregate || runtimeV2ToolCapabilityRestriction(ports, "read_file") ||
      runtimeV2ToolApprovalCapability(ports, "read_file")) {
    return { changed: [], unchanged: [] };
  }
  const candidates = new Map<string, string>();
  if (command?.kind !== "execute_validation") {
    for (const change of deriveRuntimeV2WorkspaceNetChanges(aggregate)) {
      if (change.version && isRuntimeV2FileVersion(change.version)) candidates.set(change.target, change.version);
    }
    const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
    for (const [callId, fact] of effects.sourceReadVersionsByToolCallId) {
      if (effects.invalidatedSourceReadToolCallIds.has(callId)) continue;
      const effectiveVersion = fact.laterWriteVersion || fact.version;
      if (!isRuntimeV2FileVersion(effectiveVersion)) continue;
      const normalized = normalizeRuntimeV2FileIdentity(fact.target, workspace);
      if (!normalized || candidates.has(normalized)) continue;
      candidates.set(normalized, effectiveVersion);
    }
  }
  // A declared command output may never have been read or written by a file tool.
  // Recheck it under the current grant when another command can change disk.
  for (const [target, file] of currentRuntimeV2ArtifactDelivery(aggregate).files) {
    candidates.set(target, file.version);
  }
  const entries = [...candidates.entries()].map(([target, version]) => ({ target, version }));
  const changed: { target: string; previousVersion: string; version: string }[] = [];
  const unchanged: { target: string; version: string }[] = [];
  // The native probe admits at most 32 paths per invocation.
  for (let start = 0; start < entries.length; start += 32) {
    const batch = entries.slice(start, start + 32);
    try {
      const current = await observeFileVersions(ports, workspace, batch.map(entry => entry.target), command);
      for (const { target, version: previousVersion } of batch) {
        const version = current.get(target);
        if (!version) continue;
        if (version === previousVersion && isRuntimeV2FileVersion(version)) {
          unchanged.push({ target, version });
        } else if (
          version !== previousVersion &&
          (isRuntimeV2FileVersion(version) || version === "deleted")
        ) {
          changed.push({ target, previousVersion, version });
        }
      }
    } catch {
      // Keep existing version checks for entries the native probe could not confirm.
    }
  }
  return { changed, unchanged };
}

export async function observeRuntimeV2WorkspaceVersionChanges(ports: RuntimeV2ExecutionPortsInput) {
  const workspace = runtimeV2FileRoot(ports);
  const aggregate = aggregateForCurrentTurn(ports);
  if (!workspace || !aggregate || runtimeV2ToolCapabilityRestriction(ports, "read_file") ||
      runtimeV2ToolApprovalCapability(ports, "read_file")) return [];
  const candidates = deriveRuntimeV2WorkspaceNetChanges(aggregate).filter(change => isRuntimeV2FileVersion(change.version));
  const observations: { target: string; previousVersion: string; version: string }[] = [];
  // The native probe admits at most 32 paths per invocation.
  for (let start = 0; start < candidates.length; start += 32) {
    const batch = candidates.slice(start, start + 32);
    try {
      const current = await observeFileVersions(ports, workspace, batch.map(change => change.target));
      for (const { target, version: previousVersion } of batch) {
        const version = current.get(target);
        if (previousVersion && version && version !== previousVersion && isRuntimeV2FileVersion(version)) {
          observations.push({ target, previousVersion, version });
        }
      }
    } catch {
      // Keep existing version checks for entries the native probe could not confirm.
    }
  }
  return observations;
}

export async function boundUnityWorkspaceWriteVersions(ports: RuntimeV2ExecutionPortsInput, name: string, args: Record<string, unknown>, target: string) {
  const entry = authorizationFor(ports).toolCatalog.lookup(name);
  const workspace = ports.context.runWorkspace;
  const snapshot = ports.context.workspaceMcpSnapshot;
  if (!workspace || snapshot?.workspace !== normalizeMcpWorkspace(workspace) || entry.status !== "resolved" || entry.entry.source !== "mcp" ||
      !entry.entry.mcpTool || !entry.entry.serverUrl || !snapshot.unityBindings?.[entry.entry.serverUrl] ||
      getMcpToolOrigin(entry.entry.mcpTool)?.connector !== "unity" || runtimeV2ToolCapabilityRestriction(ports, "read_file") ||
      runtimeV2ToolApprovalCapability(ports, "read_file")) return;
  const paths = [...new Set(resolveWorkspaceMutationTargets(entry.entry.executionName, args, target).flatMap(value => {
    const path = normalizeValidationWorkspaceCwd(value, workspace);
    return path && /^(?:Assets|Packages)\/.+\.cs$/i.test(path) ? [path] : [];
  }))];
  if (!paths.length) return;
  const sample = async (path: string): Promise<string | null> => {
    try {
      await getFileMetadata(path, workspace);
      const file = await readFileWindow(path, workspace, 1, 1, 1, 1);
      return /^sha256-[a-f0-9]{64}$/.test(file.contentVersion) ? file.contentVersion : null;
    } catch (error) {
      return String(error instanceof Error ? error.message : error).startsWith("FILE_METADATA_NOT_FOUND:") ? "deleted" : null;
    }
  };
  const previous = await Promise.all(paths.map(sample));
  return async () => {
    const current = await Promise.all(paths.map(sample));
    return paths.flatMap((path, index) => {
      const version = current[index];
      const previousVersion = previous[index];
      return version && previousVersion && version !== previousVersion ? [{ target: path, version, previousVersion }] : [];
    });
  };
}

export function runtimeV2ToolEvidenceProjection(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly commandKey: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly result: Record<string, unknown> | null;
}): {
  readonly targets: readonly { target: string; version?: string; previousVersion?: string | null }[];
  readonly kind: "source" | "mutation" | "tool";
  readonly effectKind?: RuntimeV2ToolEffectKind;
  readonly operationName?: string;
} {
  if (input.toolName === "inspect_images") {
    const capture = input.ports.live.validationVisualCapture;
    const files = capture?.command.idempotencyKey === input.commandKey ? capture.inspection?.files : undefined;
    return { kind: "tool", effectKind: "observation",
      targets: (files ?? []).map(({ path, digest }) => ({ target: path, version: digest })) };
  }
  // The checklist lives in the receipt. Editing it cannot add evidence or renew recovery.
  if (input.toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME || input.toolName === "run_isolated_test") {
    return { targets: [], kind: "tool", effectKind: "observation" };
  }
  if (input.toolName === ENABLE_UNITY_OFFICIAL_MCP_TOOL && input.result?.enabled === true) {
    return { targets: [{ target: input.target }], kind: "tool", effectKind: "external_operation", operationName: input.toolName };
  }
  const authorization = authorizationFor(input.ports);
  const tool = authorization.toolCatalog.lookup(input.toolName);
  const builtIn = tool.status === "resolved" && tool.entry.source === "built_in";
  if (builtIn && input.toolName === CREATE_ARTIFACT_TOOL_NAME) {
    const digest = input.result?.dataUrlDigest;
    const targets = typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)
      ? [{ target: input.target, version: "sha256-" + digest }] : [];
    return { targets, kind: "tool", effectKind: "observation" };
  }
  if (builtIn && BUILTIN_WORKSPACE_MUTATION_TOOL_NAMES.has(tool.entry.executionName) && input.result?.success === true) {
    const entries = tool.entry.executionName === "unity_create_scene"
      ? [{ path: input.result.path || input.target, version: input.result.version, previousVersion: "deleted" }]
      : input.result.mutationVersions;
    const targets = Array.isArray(entries) ? entries.flatMap(entry => {
      const target = normalizeRuntimeV2FileIdentity(entry?.path, input.ports.context.runWorkspace);
      const version = entry?.version;
      const previousVersion = entry?.previousVersion;
      return target && target !== "." && typeof version === "string" && /^(?:sha256-[a-f0-9]{64}|deleted)$/.test(version)
        ? [{ target, version, ...(previousVersion === null || typeof previousVersion === "string" &&
            /^(?:sha256-[a-f0-9]{64}|deleted|present)$/.test(previousVersion) ? { previousVersion } : {}) }]
        : [];
    }) : [];
    return targets.length ? { targets, kind: "mutation", effectKind: "workspace_change" }
      : { targets: [], kind: "tool", effectKind: "observation" };
  }
  const risk = runtimeV2ToolRiskForCall(authorization, input.toolName, input.args, { workspace: input.ports.context.runWorkspace });
  const observation = runtimeV2BoundEditorObservation(input.ports, input.toolName, input.args) ||
    isRuntimeV2ObservationRisk(risk) || isRuntimeV2ReadOnlyToolName(input.toolName);
  const externalOperation = !observation && isRuntimeV2EffectRisk(risk);
  return {
    targets: [{ target: input.target || input.toolName }],
    kind: RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(input.toolName) ? "source" : "tool",
    effectKind: observation ? "observation" : externalOperation ? "external_operation" : undefined,
    ...(tool.status === "resolved" && (externalOperation || tool.entry.source === "mcp")
      ? { operationName: tool.entry.executionName }
      : input.toolName === "resolve_review_finding"
        ? { operationName: "resolve_review_finding" }
        : {}),
  };
}

export async function attachRuntimeV2WorkspaceObservations<T extends RuntimeV2EventDraft>(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  completion: T,
): Promise<T> {
  const validator = completion.type === "validation.completed" && command.kind === "execute_validation" &&
    command.payload.toolName === "run_command" && hasRuntimeV2ValidationVerdict(completion);
  if (!validator && (completion.type !== "tool.completed" || !runtimeV2ToolMayChangeWorkspace(command, completion))) return completion;
  const aggregate = aggregateForCurrentTurn(ports);
  if (!aggregate) return completion;
  const files = currentRuntimeV2ArtifactDelivery(aggregate).files;
  if (validator && !files.size) return completion;
  const { changed, unchanged } = await observeRuntimeV2WorkspaceVersions(ports, command, aggregate);
  // A shell receipt carries changed versions directly. A validator can only
  // revoke delivery. A missing probe cannot confirm the old bytes in either case.
  const accounted = new Set(unchanged.map(item => item.target));
  if (!validator) for (const item of changed) accounted.add(item.target);
  const unconfirmedArtifactTargets = [...files.keys()].filter(target => !accounted.has(target));
  if (validator || !changed.length && !unchanged.length) {
    return unconfirmedArtifactTargets.length ? { ...completion, unconfirmedArtifactTargets } : completion;
  }
  return {
    ...completion,
    ...(unconfirmedArtifactTargets.length ? { unconfirmedArtifactTargets } : {}),
    ...(changed.length ? { observedWorkspaceVersions: changed } : {}),
    ...(unchanged.length ? { verifiedUnchangedWorkspaceVersions: unchanged } : {}),
  };
}

export function notifyRuntimeV2WorkspaceGitStatusMayChange(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly completion: RuntimeV2EventDraft;
  readonly effectKind: RuntimeV2ToolEffectKind | undefined;
  readonly status: "succeeded" | "failed" | "blocked";
}): void {
  if (
    input.status === "succeeded" &&
    input.ports.context.runWorkspace &&
    (input.effectKind === "workspace_change" ||
      (input.completion.type === "tool.completed" &&
        runtimeV2ToolMayChangeWorkspace(input.command, input.completion)))
  ) {
    input.ports.get()?.bumpWorkspaceGitStatusVersion?.(input.ports.context.runWorkspace);
  }
}

export function recordRuntimeV2CommittedToolEffect(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly effectKind: RuntimeV2ToolEffectKind | undefined;
  readonly status: "succeeded" | "failed" | "blocked";
  readonly mutatedTargets?: readonly string[];
}): boolean {
  if (input.status !== "succeeded" || !input.effectKind || input.effectKind === "observation") return false;
  if (input.effectKind !== "workspace_change") return true;
  input.ports.live.hasExecutedMutationEffect = true;
  input.ports.live.correctiveValidationCommand = null;
  const targets = (input.mutatedTargets || []).map((target) => String(target || "").trim()).filter(Boolean);
  if (targets.length === 0) {
    input.ports.live.mutationSourceCoverageByToolCallId.clear();
    input.ports.live.latestProviderRequestSourceCoverage = [];
    return true;
  }
  const overlapsMutated = (candidate: string) =>
    targets.some((target) => sameRuntimeV2File(target, candidate, input.ports.context.runWorkspace));
  for (const [callId, coverages] of [...input.ports.live.mutationSourceCoverageByToolCallId.entries()]) {
    const retained = coverages.filter((entry) => !overlapsMutated(entry.target));
    if (retained.length === 0) {
      input.ports.live.mutationSourceCoverageByToolCallId.delete(callId);
    } else if (retained.length !== coverages.length) {
      input.ports.live.mutationSourceCoverageByToolCallId.set(callId, retained);
    }
  }
  input.ports.live.latestProviderRequestSourceCoverage =
    input.ports.live.latestProviderRequestSourceCoverage.filter(
      (entry) => !overlapsMutated(entry.target),
    );
  return true;
}

const BUILT_IN_STRUCTURED_VALIDATORS = new Set([
  "inspect_images",
  "run_command",
  "browser_evaluate",
  "computer_use",
]);

/** MCP completion is an effect receipt. It cannot become acceptance evidence
 * until Runtime owns an explicit structured validator contract for its source. */
export function runtimeV2ToolHasStructuredValidatorContract(
  ports: RuntimeV2ExecutionPortsInput,
  toolName: string,
): boolean {
  const authorization = ports.live.authorization;
  if (!authorization) return BUILT_IN_STRUCTURED_VALIDATORS.has(toolName);
  return runtimeV2CatalogToolSource(authorization, toolName) === "built_in" &&
    BUILT_IN_STRUCTURED_VALIDATORS.has(toolName);
}
