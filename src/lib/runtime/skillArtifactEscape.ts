import { artifactDigest, isChatArtifact } from "../chatArtifact";
import { isImageTool } from "../imageTools";
import { hasExecutableLanguageValidationRule } from "../projectValidationOptions";
import { isReadOnlyShellInspectionToolCall } from "../repetitionGuard";
import { sha256Hex } from "../sha256";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { resolveWorkspaceMutationRequests } from "../workspaceMutationTools";
import type { TurnAggregateV1 } from "./aggregate";
import { literalInvocation } from "./commandReproduction";
import type { RuntimeV2Event, RuntimeV2SkillLoadReceipt } from "./events";
import { scheduledCommandsByKey } from "./executionContract";
import { normalizeRuntimeV2FileIdentity } from "./fileIdentity";
import { runtimeV2ObservedWorkspaceVersions } from "./toolReceipt";
import { hasRuntimeV2ValidationVerdict } from "./validationAttempt";
import {
  comparableMutationVersion, isRuntimeV2FileVersion,
  isRuntimeV2FileVersionSourceReceipt, runtimeV2WorkspaceChangeReceipts,
} from "./validationReceipt";
import { isArtifactTool } from "./workspaceReadPolicy";

type ToolCompletedEvent = Extract<RuntimeV2Event, { type: "tool.completed" }>;

const SHA256_FILE_VERSION_RE = /^sha256-[a-f0-9]{64}$/;
const EMPTY_SHA256_VERSION = `sha256-${sha256Hex("")}`;

function isValidSkillLoadReceipt(value: unknown): value is RuntimeV2SkillLoadReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.skillId === "string" &&
    candidate.skillId.trim().length > 0 &&
    typeof candidate.hasExecutableScripts === "boolean" &&
    (candidate.executionAccess === "workspace" ||
      candidate.executionAccess === "full_access" ||
      candidate.executionAccess === "none")
  );
}

/** Return replayable `load_skill` receipts recorded in the current Run. */
export function loadedExecutableScriptSkillReceipts(
  aggregate: TurnAggregateV1 | null,
): Array<{ readonly sequence: number; readonly skillLoad: RuntimeV2SkillLoadReceipt }> {
  if (!aggregate?.run) return [];
  const commands = scheduledCommandsByKey(aggregate);
  const loaded: Array<{ readonly sequence: number; readonly skillLoad: RuntimeV2SkillLoadReceipt }> = [];
  for (const event of aggregate.events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded" || event.receiptOrigin === "replayed") continue;
    if (!isSameCanonicalRunIdentity(event.run, aggregate.run.identity)) continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.kind !== "execute_tool" || command.payload.toolName !== "load_skill" ||
        !isSameCanonicalRunIdentity(command.run, event.run)) continue;
    if (!isValidSkillLoadReceipt(event.skillLoad) || !event.skillLoad.hasExecutableScripts) continue;
    loaded.push({ sequence: event.sequence, skillLoad: event.skillLoad });
  }
  return loaded;
}

function authorizedSkillLoad(aggregate: TurnAggregateV1 | null) {
  const requirement = aggregate?.objective.completionRequirement;
  if (requirement?.kind !== "requested_operation" || requirement.channel !== "artifact") return null;
  const hasWorkspace = Boolean(
    aggregate?.turn?.workspaceKey &&
    !aggregate.turn.workspaceKey.startsWith("__MAIN_GLOBAL_CHAT__"),
  );
  for (const load of loadedExecutableScriptSkillReceipts(aggregate)) {
    if (load.skillLoad.executionAccess === "full_access" ||
        load.skillLoad.executionAccess === "workspace" && hasWorkspace) return load;
  }
  return null;
}

/** Earliest sequence where an executable script Skill was loaded with valid execution access. */
export function authorizedRuntimeV2SkillEscapeSequence(aggregate: TurnAggregateV1 | null): number | null {
  return authorizedSkillLoad(aggregate)?.sequence ?? null;
}

function nonEmptyFile(version: string | undefined | null): version is string {
  return !!version && SHA256_FILE_VERSION_RE.test(version) && version !== EMPTY_SHA256_VERSION;
}

export function verifiedAttachment(event: ToolCompletedEvent, args: Readonly<Record<string, unknown>>, name: string): boolean {
  const artifact = event.presentation?.artifact;
  return event.effectKind === "observation" && event.presentation?.toolName === name &&
    isChatArtifact(artifact) && isImageTool(name) === !!artifact.assetId && artifact.name === args.name && event.evidence.some(item =>
      item.kind === "tool" && item.target === artifact.name && item.version === "sha256-" + artifactDigest(artifact));
}

function verifiedCommandOutput(event: ToolCompletedEvent, args: Readonly<Record<string, unknown>>, workspace: string) {
  const output = event.commandArtifact;
  if (!output || event.effectKind !== "external_operation" || event.commandObservation?.kind === "inconclusive" ||
      isReadOnlyShellInspectionToolCall("run_command", args) || !event.evidence.some(item => item.kind === "tool" && item.version) ||
      !nonEmptyFile(output.version) || output.version === output.previousVersion ||
      output.previousVersion !== "deleted" && !SHA256_FILE_VERSION_RE.test(output.previousVersion)) return;
  const invocation = literalInvocation(args, workspace);
  const target = normalizeRuntimeV2FileIdentity(output.path, workspace);
  if (!target || invocation?.outputs.length !== 1 || invocation.outputs[0] !== target || invocation.target === target) return;
  return { target, version: output.version, previousVersion: output.previousVersion };
}

interface ArtifactDelivery {
  readonly files: ReadonlyMap<string, { readonly sequence: number; readonly version: string }>;
  readonly sequences: ReadonlySet<number>;
  readonly latestDeliverySequence: number;
  readonly latestExecutableMutationSequence: number;
}

const deliveries = new WeakMap<TurnAggregateV1, ArtifactDelivery>();

/** Derive the surviving deliveries from the same ledger for live execution and
 * checkpoint restore. An observation can revoke a receipt, never create one. */
export function currentRuntimeV2ArtifactDelivery(aggregate: TurnAggregateV1): ArtifactDelivery {
  const saved = deliveries.get(aggregate);
  if (saved) return saved;
  const files = new Map<string, { sequence: number; version: string }>();
  const sequences = new Set<number>();
  let latestExecutableMutationSequence = -1;
  let latestDeliverySequence = -1;
  const requirement = aggregate.objective?.completionRequirement;
  if (!aggregate.run || requirement?.kind !== "requested_operation" || requirement.channel !== "artifact") {
    return { files, sequences, latestDeliverySequence, latestExecutableMutationSequence };
  }

  const escape = authorizedSkillLoad(aggregate);
  const globalRoot = escape?.skillLoad.globalChatRoot;
  const workspace = aggregate.turn.workspaceKey.startsWith("__MAIN_GLOBAL_CHAT__") && typeof globalRoot === "string"
    ? globalRoot : aggregate.turn.workspaceKey;
  const key = (path: string) => normalizeRuntimeV2FileIdentity(path, workspace);
  const commands = scheduledCommandsByKey(aggregate);
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(aggregate));
  // Reads, scripts and file tools may see the initial bytes before the first
  // workspace edit. Keep this baseline even when a later check revokes delivery.
  const initialVersions = new Map<string, string | null | undefined>();
  const observe = (path: string, version: string | null, source = false) => {
    const target = key(path);
    if (!target) return;
    const current = comparableMutationVersion(version);
    if (source && !initialVersions.has(target)) initialVersions.set(target, current);
    if (files.get(target)?.version !== current) files.delete(target);
  };

  for (const event of aggregate.events) {
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, aggregate.run.identity)) continue;
    if (event.type === "observation.recorded") {
      const item = event.evidence;
      if (item.kind === "source" && isRuntimeV2FileVersion(item.version)) observe(item.target, item.version, true);
      continue;
    }
    if (event.type === "subagent.completed" && writes.has(event)) {
      for (const item of event.evidence) if (item.kind === "mutation") observe(item.target, item.version);
      continue;
    }
    if (event.type === "validation.completed" && hasRuntimeV2ValidationVerdict(event)) {
      for (const target of event.unconfirmedArtifactTargets ?? []) observe(target, null);
      continue;
    }
    if (event.type !== "tool.completed" || event.receiptOrigin === "replayed") continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.kind !== "execute_tool" || !isSameCanonicalRunIdentity(command.run, event.run)) continue;
    const name = String(command.payload.toolName || "");
    const args = (command.payload.arguments || {}) as Readonly<Record<string, unknown>>;
    const succeeded = event.status === "succeeded";
    if (succeeded && isArtifactTool(name) && verifiedAttachment(event, args, name)) {
      sequences.add(event.sequence);
      latestDeliverySequence = event.sequence;
    }
    const authorized = escape !== null && event.sequence > escape.sequence;
    if (succeeded && event.effectKind === "workspace_change") {
      const targets = new Set(resolveWorkspaceMutationRequests(name, args)
        .filter(request => request.operation === "create" || request.operation === "modify")
        .map(request => key(request.target)));
      for (const item of event.evidence) {
        if (item.kind !== "mutation") continue;
        const target = key(item.target);
        if (!target) continue;
        const version = comparableMutationVersion(item.version);
        const created = event.mutationRequests?.some(request => request.operation === "create" && key(request.target) === target);
        const previous = comparableMutationVersion(item.previousVersion ?? (created ? "deleted" : item.previousVersion));
        const prior = files.get(target);
        observe(target, item.version);
        if (!initialVersions.has(target)) initialVersions.set(target, previous);
        if (hasExecutableLanguageValidationRule(target)) {
          if (isRuntimeV2FileVersion(item.version)) latestExecutableMutationSequence = event.sequence;
          continue;
        }
        const continuous = !prior || previous === undefined || previous === "present" || previous === prior.version;
        if (authorized && writes.has(event) && targets.has(target) && nonEmptyFile(version) &&
            continuous && previous !== null && previous !== version && version !== initialVersions.get(target)) {
          files.set(target, { sequence: event.sequence, version });
        }
      }
    }
    if (authorized && succeeded && name === "run_command" && event.commandArtifact) {
      observe(event.commandArtifact.path, event.commandArtifact.version);
      const output = verifiedCommandOutput(event, args, workspace);
      if (output) {
        const { target, previousVersion, version } = output;
        if (!initialVersions.has(target)) initialVersions.set(target, previousVersion);
        if (version !== initialVersions.get(target)) files.set(target, { sequence: event.sequence, version });
      }
    }
    if (succeeded && isRuntimeV2FileVersionSourceReceipt(event, commands)) {
      for (const item of event.evidence) {
        if (item.kind === "source" && isRuntimeV2FileVersion(item.version)) observe(item.target, item.version, true);
      }
    }
    if (succeeded && event.observedAbsentDeleteTarget) observe(event.observedAbsentDeleteTarget, "deleted");
    for (const item of runtimeV2ObservedWorkspaceVersions(event)) observe(item.target, item.version);
    for (const item of event.verifiedUnchangedWorkspaceVersions ?? []) observe(item.target, item.version);
    for (const target of event.unconfirmedArtifactTargets ?? []) observe(target, null);
  }
  for (const { sequence } of files.values()) {
    sequences.add(sequence);
    latestDeliverySequence = Math.max(latestDeliverySequence, sequence);
  }
  const delivery = { files, sequences, latestExecutableMutationSequence, latestDeliverySequence };
  deliveries.set(aggregate, delivery);
  return delivery;
}
