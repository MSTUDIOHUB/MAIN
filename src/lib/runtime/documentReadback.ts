import { isNonExecutableDocumentPath } from "../projectValidationOptions";
import { extractReadFileWindowMetadata } from "../readFileWindow";
import { readFileWindowsMatchVersion } from "../readFileWindowCoverage";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey } from "./executionContract";
import { runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";
import { pendingTurnTaskTargets } from "./turnTaskReceipt";
import { requiresUnityCorrection } from "./unityCompilation";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import {
  comparableMutationVersion,
  deriveRuntimeV2ValidationBoundary,
  deriveRuntimeV2WorkspaceNetChanges,
  isRuntimeV2FileVersion,
  runtimeV2ValidationHasObservedDrift,
} from "./validationReceipt";
import { unresolvedDirectChecks } from "./validationRetry";

interface DocumentReadback {
  readonly missingTargets: readonly (string | null)[];
  readonly pendingTargets: readonly string[];
  readonly verifiedSequence: number;
}

const byState = new WeakMap<TurnAggregateV1, DocumentReadback | null>();

export function verifiedDirectDocumentReadbackSequence(state: TurnAggregateV1): number {
  return runtimeV2DocumentReadback(state)?.verifiedSequence ?? -1;
}

/** An alternative source of delivery evidence only for admitted standalone
 * prose. Never infer the task from the subset of files written so far. */
export function runtimeV2DocumentReadback(state: TurnAggregateV1): DocumentReadback | null {
  const requirement = state.objective?.completionRequirement;
  if (requirement?.kind !== "workspace_change" || !requirement.documentTargets?.length) return null;
  const cached = byState.get(state);
  if (cached !== undefined) return cached;
  const result = state.strategy === "execute" && state.run && !state.workPlan && !state.sealedWorkPlan &&
    !state.objective.desktopValidationRequested && !requirement.conditionalTargets &&
    !requirement.requireUnityEditor && !requirement.editorDiagnostics && !requirement.waitForEditorVerification &&
    !requirement.repairCompilation && state.objective.acceptanceCriteria.length > 0 &&
    state.objective.acceptanceCriteria.every(text => text === state.objective.text) &&
    !state.objective.acceptanceEvidenceRequirements?.some(Boolean) && !deriveRuntimeV2ExecutionContract(state) &&
    !pendingTurnTaskTargets(state).length && !requiresUnityCorrection(state) && !unresolvedDirectChecks(state).length
    ? collectReadback(state, requirement.documentTargets) : null;
  byState.set(state, result);
  return result;
}

function collectReadback(state: TurnAggregateV1, requested: readonly (string | null)[]): DocumentReadback | null {
  const pathFor = (path: unknown) => normalizeValidationWorkspaceCwd(path, state.turn.workspaceKey);
  const changes = deriveRuntimeV2WorkspaceNetChanges(state).filter(change => change.status !== "unchanged");
  const named = new Set(requested.filter(path => path !== null).map(pathFor));
  const targets = new Map(changes.map(change => [change.target, change.version]));
  if (!changes.length || state.events.some(event => event.type === "guidance.admitted") ||
      [...named].some(path => !path || !isNonExecutableDocumentPath(path, true)) ||
      changes.some(change => change.status === "deleted" || change.status === "unverified" ||
        !isNonExecutableDocumentPath(change.target, named.has(change.target)))) return null;

  // A project check can pass while a requested document is still missing.
  // An unnamed deliverable can only be matched to a distinct additional file.
  const unnamed = requested.filter(path => path === null);
  const extras = changes.filter(change => !named.has(change.target));
  const missingTargets = [...[...named].filter(path => !path || !targets.has(path)), ...unnamed.slice(extras.length)];
  if (missingTargets.length) return { missingTargets, pendingTargets: [], verifiedSequence: -1 };

  const { mutationBoundarySequence, validatedMutationVersions: versions } =
    deriveRuntimeV2ValidationBoundary(state, changes.map(change => change.target));
  if (versions.length !== changes.length || runtimeV2ValidationHasObservedDrift(state, versions)) return null;
  const windows = new Map<string, { version: string; after: number; contents: string[]; last: number }>();
  for (const item of versions) {
    const version = comparableMutationVersion(item.version);
    if (!version || !isRuntimeV2FileVersion(version) || version !== targets.get(item.target)) return null;
    windows.set(item.target, { version, after: item.mutationSequence, contents: [], last: -1 });
  }
  const commands = scheduledCommandsByKey(state);
  for (const event of state.events) {
    if (event.sequence > mutationBoundarySequence && isRuntimeV2ValidationAttempt(event) && !event.passed) return null;
    if (event.type !== "tool.completed" || event.receiptOrigin === "replayed") continue;
    // Net changes deliberately omit unversioned writes. They cannot be used
    // to establish that every change was confined to the delivered documents.
    if (event.status === "succeeded" && event.effectKind === "workspace_change" &&
        (!event.evidence.some(item => item.kind === "mutation") || event.evidence.some(item =>
          item.kind === "mutation" && (!isRuntimeV2FileVersion(item.version) || !pathFor(item.target))))) return null;
    const command = commands.get(event.idempotencyKey);
    if (runtimeV2ToolMayChangeWorkspace(command, event)) {
      for (const [path, entry] of windows) {
        if (event.sequence <= entry.after || event.verifiedUnchangedWorkspaceVersions?.some(item =>
          pathFor(item.target) === path && comparableMutationVersion(item.version) === entry.version)) continue;
        entry.contents = [];
        entry.last = -1;
      }
    }
    if (event.status !== "succeeded" || event.effectKind && event.effectKind !== "observation" ||
        event.run.runId !== state.run?.identity.runId ||
        command?.kind !== "execute_tool" || command.payload.toolName !== "read_file" || !event.modelContent) continue;
    const args = command.payload.arguments as Record<string, unknown> | undefined;
    const path = pathFor(args?.path);
    const entry = path && windows.get(path);
    if (!entry || event.sequence <= entry.after) continue;
    const meta = extractReadFileWindowMetadata(event.modelContent);
    if (!meta?.returnedChars || pathFor(meta.path) !== path || comparableMutationVersion(meta.contentVersion) !== entry.version ||
        !event.evidence.some(item => item.kind === "source" && pathFor(item.target) === path &&
          comparableMutationVersion(item.version) === entry.version)) continue;
    // A fresh complete window supersedes earlier excerpts, including damaged ones.
    if (!meta.truncated) entry.contents = [];
    entry.contents.push(event.modelContent);
    entry.last = event.sequence;
  }
  const pendingTargets = [...windows].flatMap(([path, entry]) =>
    readFileWindowsMatchVersion(entry.contents, entry.version) ? [] : [path]);
  const verifiedSequence = pendingTargets.length ? -1 : Math.max(...[...windows.values()].map(entry => entry.last));
  return { missingTargets, pendingTargets, verifiedSequence };
}
