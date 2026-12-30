import { runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { deriveRuntimeV2ExecutionContract, deriveRuntimeV2ExecutionContractRevisions, RUNTIME_V2_FILE_ASSERTION_TOOL_NAME, runtimeV2ExecutionContractSlots, scheduledCommandsByKey, type RuntimeV2ExecutionContract, type RuntimeV2ExecutionContractValidation } from "./executionContract";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { getShellToolCwd } from "../toolExecutionContract";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd } from "../validationContract";
import { canonicalJson } from "../canonicalJson";
import { resolveWorkspaceMutationRequests, type WorkspaceMutationOperation } from "../workspaceMutationTools";
import {
  comparableMutationVersion,
  isRuntimeV2FileVersion,
  isRuntimeV2FileVersionSourceReceipt,
  runtimeV2DirectExecuteAuthorityDigest,
  runtimeV2DeliveredWorkspacePaths,
  runtimeV2ValidationBoundaryMatchesCurrent,
  runtimeV2WorkspaceChangeReceipts,
} from "./validationReceipt";

/** Keep same-Turn effects across a revision while the exact target and
 * operation stay in scope and the ledger still supports its written version. */
export function deriveRuntimeV2ExecutionContractMutationCoverage(
  state: TurnAggregateV1,
  revisions = deriveRuntimeV2ExecutionContractRevisions(state),
) {
  const contract = revisions[revisions.length - 1];
  const committedTargets: string[] = [];
  const satisfiedAbsentTargets: string[] = [];
  const pendingTargets: string[] = [];
  let latestMutationSequence: number | null = null;
  let latestMutationTargets: string[] = [];
  if (!contract) return { committedTargets, satisfiedAbsentTargets, pendingTargets, latestMutationSequence, latestMutationTargets };

  const pathFor = (target: string) => normalizeValidationWorkspaceCwd(target, state.turn.workspaceKey);
  const commands = scheduledCommandsByKey(state);
  const delivered = new Set(runtimeV2DeliveredWorkspacePaths(state).map(pathFor));
  const writeReceipts = new Set(runtimeV2WorkspaceChangeReceipts(state));
  const mutations = new Map<string, {
    sequence: number;
    operation?: WorkspaceMutationOperation | null;
    version: string | null;
    createdInTurn: boolean;
    firstBeforeVersion?: string | null;
    fromObservedCommand?: boolean;
  }>();
  const firstObservedVersions = new Map<string, string>();
  for (const event of state.events) {
    if (!("run" in event)) continue;
    const inCurrentTurn =
      event.run.turnId === state.turn.turnId &&
      event.run.sessionEpoch === state.turn.sessionEpoch &&
      event.run.sessionKey === state.turn.sessionKey;
    if (!inCurrentTurn) continue;
    if (
      (event.type === "observation.recorded" ||
        (event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed")) &&
      isRuntimeV2FileVersionSourceReceipt(event, commands)
    ) {
      const sourceEvidence = event.type === "observation.recorded" ? [event.evidence] : event.evidence;
      for (const item of sourceEvidence) {
        const path = pathFor(item.target);
        if (path && item.kind === "source" && item.version && isRuntimeV2FileVersion(item.version) && !firstObservedVersions.has(path)) {
          firstObservedVersions.set(path, comparableMutationVersion(item.version) ?? item.version);
        }
      }
    }
    if ((event.type === "tool.completed" || event.type === "subagent.completed") && writeReceipts.has(event)) {
      const command = event.type === "tool.completed" ? commands.get(event.idempotencyKey) : undefined;
      const toolName = String(command?.payload.toolName || "");
      const requests = event.type === "tool.completed" ? event.mutationRequests ?? resolveWorkspaceMutationRequests(
        toolName, command?.payload.arguments as Record<string, unknown> | undefined, event.presentation?.target,
      ) : undefined;
      const childOperation = event.type === "subagent.completed"
        ? state.subagents.find(job => job.id === event.jobId)?.implementationOperation
        : undefined;
      for (const item of event.evidence) {
        if (item.kind !== "mutation") continue;
        const path = pathFor(item.target);
        if (!path) continue;
        let operation = childOperation ?? requests?.find(request => pathFor(request.target) === path)?.operation;
        const prev = mutations.get(path);
        const previousVersion = comparableMutationVersion(item.previousVersion);
        const nextVersion = comparableMutationVersion(item.version);
        if (event.type === "tool.completed" && toolName === "write_file" && !event.mutationRequests) {
          // A historical write_file may either create a path or overwrite it.
          operation = previousVersion === "deleted" ? "create" : previousVersion ? "modify" : undefined;
        }
        const isDelete = operation === "delete" || nextVersion === "deleted";
        const isCreate = !isDelete && (operation === "create" || previousVersion === "deleted");
        const createdInTurn = isDelete ? false : (isCreate || Boolean(prev?.createdInTurn));
        const firstBeforeVersion = prev?.firstBeforeVersion ?? (previousVersion && isRuntimeV2FileVersion(previousVersion) ? previousVersion : firstObservedVersions.get(path) ?? null);
        mutations.set(path, { sequence: event.sequence, operation, version: item.version, createdInTurn, firstBeforeVersion, fromObservedCommand: false });
      }
      continue;
    }
    if (event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed") {
      const command = commands.get(event.idempotencyKey);
      if (!runtimeV2ToolMayChangeWorkspace(command, event)) continue;
      for (const observed of runtimeV2ObservedWorkspaceVersions(event)) {
        const path = pathFor(observed.target);
        if (!path) continue;
        const prevVersion = comparableMutationVersion(observed.previousVersion);
        const nextVersion = comparableMutationVersion(observed.version);
        if (!prevVersion || !nextVersion || !isRuntimeV2FileVersion(prevVersion) || !isRuntimeV2FileVersion(nextVersion) || prevVersion === nextVersion) {
          continue;
        }
        const prev = mutations.get(path);
        if (prev && prev.sequence > event.sequence) continue;
        const operation: WorkspaceMutationOperation =
          nextVersion === "deleted" ? "delete" : prevVersion === "deleted" ? "create" : "modify";
        const createdInTurn = operation === "delete" ? false : (operation === "create" || Boolean(prev?.createdInTurn));
        const firstBeforeVersion = prev?.firstBeforeVersion ?? firstObservedVersions.get(path) ?? prevVersion;
        mutations.set(path, { sequence: event.sequence, operation, version: nextVersion, createdInTurn, firstBeforeVersion, fromObservedCommand: true });
      }
    }
  }

  const observations = new Map<string, { sequence: number; version: string }>();
  const absentDeleteObservations = new Map<string, number>();
  for (const event of state.events) {
    if (event.type === "tool.completed") {
      for (const item of runtimeV2ObservedWorkspaceVersions(event)) {
        const path = pathFor(item.target);
        if (path && isRuntimeV2FileVersion(item.version)) {
          observations.set(path, { sequence: event.sequence, version: comparableMutationVersion(item.version)! });
        }
      }
    }
    if (event.type !== "observation.recorded" && (event.type !== "tool.completed" || event.status !== "succeeded" ||
        event.receiptOrigin === "replayed")) continue;
    if (isRuntimeV2FileVersionSourceReceipt(event, commands)) {
      const evidence = event.type === "observation.recorded" ? [event.evidence] : event.evidence;
      for (const item of evidence) {
        const path = pathFor(item.target);
        if (path && item.kind === "source" && item.version && isRuntimeV2FileVersion(item.version)) {
          observations.set(path, { sequence: event.sequence, version: comparableMutationVersion(item.version) ?? item.version });
        }
      }
    }
    if (event.type === "tool.completed") {
      if (event.observedAbsentDeleteTarget && event.effectKind === "observation" &&
          event.run.sessionEpoch === state.turn.sessionEpoch && event.run.sessionKey === state.turn.sessionKey &&
          event.run.turnId === state.turn.turnId) {
        const command = commands.get(event.idempotencyKey);
        const path = pathFor(event.observedAbsentDeleteTarget);
        const args = command?.payload.arguments as Record<string, unknown> | undefined;
        if (path && command?.kind === "execute_tool" && command.payload.toolName === "delete_workspace_path" &&
            typeof args?.path === "string" && pathFor(args.path) === path) {
          observations.set(path, { sequence: event.sequence, version: "deleted" });
          absentDeleteObservations.set(path, event.sequence);
        }
      }
    }
  }

  const firstContractSequence = revisions[0]!.recordedAtSequence;
  const latestPreContractMutationSequence = [...mutations.values()].reduce(
    (max, item) => item.sequence < firstContractSequence ? Math.max(max, item.sequence) : max,
    -1,
  );
  const preContractValidationFailed = latestPreContractMutationSequence >= 0 && (() => {
    const preContractValidations = state.events.filter(
      (event): event is ValidationReceipt =>
        isRuntimeV2ValidationAttempt(event) &&
        event.sequence > latestPreContractMutationSequence &&
        event.sequence < firstContractSequence,
    );
    if (!preContractValidations.length) return false;
    const latest = preContractValidations[preContractValidations.length - 1]!;
    return !latest.passed &&
      (latest.failureKind === "assertion_failed" || latest.failureKind === "execution_failed");
  })();

  const targetOperations = contract.changes.flatMap(change => change.operation === "preserve" ? [] :
    change.targets.map(target => ({ target, operation: change.operation })));
  for (const { target, operation } of targetOperations) {
    if (committedTargets.includes(target) || pendingTargets.includes(target) || satisfiedAbsentTargets.includes(target)) continue;
    const path = pathFor(target);
    if (!path) {
      pendingTargets.push(target);
      continue;
    }
    let admittedAt = contract.recordedAtSequence;
    let carriedFromFirstRevision = true;
    for (let index = revisions.length - 2; index >= 0; index -= 1) {
      const prior = revisions[index]!;
      if (!prior.changes.some(item => item.operation === operation && item.targets.some(candidate => pathFor(candidate) === path))) {
        carriedFromFirstRevision = false;
        break;
      }
      admittedAt = prior.recordedAtSequence;
    }
    const mutation = mutations.get(path);
    const observation = observations.get(path);
    const version = mutation && isRuntimeV2FileVersion(mutation.version) ? comparableMutationVersion(mutation.version) : null;
    const drifted = Boolean(mutation && version && observation && observation.sequence > mutation.sequence && observation.version !== version);
    const effective = mutation?.fromObservedCommand
      ? Boolean(
          version &&
          (version === "deleted") === (operation === "delete") &&
          (!mutation.firstBeforeVersion || version !== mutation.firstBeforeVersion),
        )
      : !version || (delivered.has(path) && (version === "deleted") === (operation === "delete"));
    const operationMatches = Boolean(
      mutation && (
        (operation === "create" && mutation.createdInTurn) ||
        !mutation.operation ||
        mutation.operation === operation
      ),
    );
    const explicitOperationMatches = Boolean(
      mutation && (
        (operation === "create" && mutation.createdInTurn) ||
        mutation.operation === operation
      ),
    );
    const preContractCommitted = Boolean(
      mutation &&
      carriedFromFirstRevision &&
      !preContractValidationFailed &&
      mutation.sequence < firstContractSequence &&
      Boolean(version) &&
      explicitOperationMatches &&
      !drifted &&
      effective,
    );
    const postContractCommitted = Boolean(
      mutation &&
      mutation.sequence > admittedAt &&
      operationMatches &&
      !drifted &&
      effective &&
      (mutation.sequence >= contract.recordedAtSequence || (Boolean(version) && explicitOperationMatches)),
    );
    const committed = preContractCommitted || postContractCommitted;
    const absentAt = absentDeleteObservations.get(path);
    if (!committed && operation === "delete" && absentAt !== undefined && absentAt > admittedAt && observation?.sequence === absentAt &&
        (!mutation || absentAt > mutation.sequence)) {
      satisfiedAbsentTargets.push(target);
      continue;
    }
    if (!mutation || !committed) {
      pendingTargets.push(target);
      continue;
    }
    committedTargets.push(target);
    if (latestMutationSequence === null || mutation.sequence > latestMutationSequence) {
      latestMutationSequence = mutation.sequence;
      latestMutationTargets = [];
    }
    if (mutation.sequence === latestMutationSequence) latestMutationTargets.push(target);
  }
  return { committedTargets, satisfiedAbsentTargets, pendingTargets, latestMutationSequence, latestMutationTargets };
}

type ValidationReceipt = Extract<RuntimeV2Event, { type: "validation.completed" }>;

export function runtimeV2ContractValidationInvocation(check: RuntimeV2ExecutionContractValidation) {
  if (check.fileAssertions) {
    return { toolName: RUNTIME_V2_FILE_ASSERTION_TOOL_NAME, arguments: { file_assertions: check.fileAssertions } };
  }
  if ((check.kind === "finite_command" || check.kind === "assertion") && check.command) {
    return { toolName: "run_command", arguments: { command: check.command, cwd: check.cwd || "." } };
  }
  if (!check.actions || !check.checks) return;
  if (check.kind === "browser" && check.url) return {
    toolName: "browser_evaluate", arguments: { url: check.url, actions: check.actions, checks: check.checks },
  };
  if (check.kind === "desktop" && check.appName) return {
    toolName: "computer_use", arguments: { app_name: check.appName, actions: check.actions, checks: check.checks },
  };
}

function matchesValidationInvocation(check: RuntimeV2ExecutionContractValidation, tool: string, args: Record<string, unknown>, workspace: string) {
  const suppliedCommand = String(args.command || args.cmd || "").trim();
  if (check.kind === "unity_playmode") return tool === "run_command" && suppliedCommand === check.command &&
    normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace) === ".";
  const invocation = runtimeV2ContractValidationInvocation(check);
  if (invocation) {
    if (invocation.toolName !== tool) return false;
    if (tool === RUNTIME_V2_FILE_ASSERTION_TOOL_NAME) {
      return canonicalJson(args.file_assertions) === canonicalJson(check.fileAssertions);
    }
    if (tool === "run_command") {
      const cwd = normalizeValidationWorkspaceCwd(check.cwd, workspace);
      return cwd !== null && suppliedCommand === check.command && normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace) === cwd;
    }
    return Object.entries(invocation.arguments).every(([name, value]) => String(args[name] || "").trim() === value);
  }
  if (check.kind === "browser") return tool === "browser_evaluate";
  if (check.kind === "desktop") return tool === "computer_use";
  const spec = analyzeValidationCommand(suppliedCommand).spec;
  return check.kind === "assertion" && tool === "run_command" && spec?.kind === "finite_command" && spec.capability === "inline_assertion";
}

export function runtimeV2ContractSlotForCall(contract: RuntimeV2ExecutionContract, tool: string, args: Record<string, unknown>, workspace: string) {
  const matching = runtimeV2ExecutionContractSlots(contract).filter(({ check }) => matchesValidationInvocation(check, tool, args, workspace));
  const [slot] = matching;
  return matching.length === 1 ? slot : undefined;
}

export function runtimeV2ContractValidationAttempts(state: TurnAggregateV1, contract: RuntimeV2ExecutionContract) {
  const commands = scheduledCommandsByKey(state);
  const slots = runtimeV2ExecutionContractSlots(contract);
  const mutations = runtimeV2WorkspaceChangeReceipts(state);
  const coverage = deriveRuntimeV2ExecutionContractMutationCoverage(
    state,
    deriveRuntimeV2ExecutionContractRevisions(state).filter(item => item.revision <= contract.revision),
  );
  const boundary = Math.max(
    mutations[mutations.length - 1]?.sequence ?? -1,
    coverage.latestMutationSequence ?? -1,
  );
  const workspace = state.turn.workspaceKey;
  const testObservations = new Map<string, { readonly sequence: number; readonly version: string }>();
  if (slots.some(({ check }) => check.kind === "unity_playmode")) {
    for (const event of state.events) {
      if (!isRuntimeV2FileVersionSourceReceipt(event, commands)) continue;
      const evidence = event.type === "observation.recorded" ? [event.evidence]
        : event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed" ? event.evidence : [];
      for (const item of evidence) {
        const path = item.kind === "source" && item.version && isRuntimeV2FileVersion(item.version) &&
          normalizeValidationWorkspaceCwd(item.target, workspace);
        if (path && item.version) testObservations.set(path, { sequence: event.sequence, version: item.version.replace(/^sha256-/, "") });
      }
    }
  }
  const attempts = new Map<string, ValidationReceipt>();
  for (const event of state.events) {
    if (event.type !== "validation.completed" || event.sequence <= Math.max(boundary, contract.recordedAtSequence) ||
        event.run.runId !== state.run?.identity.runId || event.run.turnId !== state.turn.turnId ||
        event.run.sessionKey !== state.turn.sessionKey || event.run.sessionEpoch !== state.turn.sessionEpoch ||
        event.failureReasonCode === "contract_validation_already_attempted" || event.reusedValidationEventId) continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.kind !== "execute_validation") continue;
    const authority = command.payload.validationAuthority as ValidationReceipt["authority"];
    const bound = authority?.contractSlot;
    const args = (command.payload.arguments || {}) as Record<string, unknown>;
    const tool = String(command.payload.toolName || "");
    const slot = bound
      ? bound.revision === contract.revision && slots.find(item => item.slotId === bound.slotId &&
        matchesValidationInvocation(item.check, tool, args, state.turn.workspaceKey))
      : runtimeV2ContractSlotForCall(contract, tool, args, state.turn.workspaceKey);
    if (!slot || (bound && (event.authority?.contractSlot?.revision !== bound.revision ||
        event.authority.contractSlot.slotId !== bound.slotId))) continue;
    if (slot.check.kind === "unity_playmode") {
      const binding = command.payload.unityPlayModeBinding as { expectedVersions?: Record<string, string | null> } | undefined;
      if (!bound || authority?.useProjectEditor !== true || !binding?.expectedVersions ||
          canonicalJson(authority.expectedTestCaseNames ?? []) !== canonicalJson(slot.check.expectedTestCaseNames ?? [])) continue;
      const drifted = (slot.check.testSourcePaths || []).some(target => {
        const path = normalizeValidationWorkspaceCwd(target, workspace);
        if (!path) return true;
        const observed = testObservations.get(path);
        return observed && observed.sequence > event.sequence &&
          observed.version !== binding.expectedVersions?.[path]?.replace(/^sha256-/, "");
      });
      if (drifted) continue;
    }
    const previous = attempts.get(slot.slotId);
    // A tool that never ran cannot contradict a pass from this same version.
    if (event.failureKind !== "not_executed" || !previous?.passed || previous.failureKind === "not_executed") {
      attempts.set(slot.slotId, event);
    }
  }
  return attempts;
}

export function reusableRuntimeV2ContractValidation(
  state: TurnAggregateV1,
  toolName: string,
  args: Record<string, unknown>,
): ValidationReceipt | undefined {
  const contract = deriveRuntimeV2ExecutionContract(state);
  const slot = contract && runtimeV2ContractSlotForCall(contract, toolName, args, state.turn.workspaceKey);
  if (!contract || !slot || slot.check.kind === "unity_playmode") return;
  const prior = runtimeV2ContractValidationAttempts(state, contract).get(slot.slotId);
  const authority = prior?.authority;
  if (!prior?.passed || !isRuntimeV2ValidationAttempt(prior) ||
      prior.run.attemptId !== state.run?.identity.attemptId || authority?.kind !== "direct_execute" ||
      authority.id !== state.turn.turnId || authority.digest !== runtimeV2DirectExecuteAuthorityDigest({ turnId: state.turn.turnId, objective: state.objective }) ||
      !prior.evidence.some(item => item.kind === "validation") ||
      canonicalJson(authority) !== canonicalJson(scheduledCommandsByKey(state).get(prior.idempotencyKey)?.payload.validationAuthority) ||
      !runtimeV2ValidationBoundaryMatchesCurrent({ aggregate: state, targetPaths: authority.targetPaths,
        mutationBoundarySequence: prior.mutationBoundarySequence, validatedMutationVersions: prior.validatedMutationVersions })) return;
  return prior;
}

export function deriveRuntimeV2ExecutionContractCoverage(
  state: TurnAggregateV1,
  currentPasses: readonly ValidationReceipt[],
) {
  const revisions = deriveRuntimeV2ExecutionContractRevisions(state);
  const contract = revisions[revisions.length - 1];
  if (!contract) return { complete: true, pendingTargets: [], missingValidationIndexes: [] };
  const { pendingTargets } = deriveRuntimeV2ExecutionContractMutationCoverage(state, revisions);
  const attempts = runtimeV2ContractValidationAttempts(state, contract);
  const missingValidationIndexes = runtimeV2ExecutionContractSlots(contract).flatMap(({ slotId, index }) => {
    const latest = attempts.get(slotId);
    const covered = latest?.passed && currentPasses.some(event => event.sequence === latest.sequence);
    return covered ? [] : [index];
  });
  return { complete: !pendingTargets.length && !missingValidationIndexes.length, pendingTargets, missingValidationIndexes };
}
