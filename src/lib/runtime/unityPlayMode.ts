import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command, RuntimeV2ExecutionValidationAuthority } from "./contracts";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractSlots } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { freshRuntimeV2PipelineConsoleSample, isRuntimeV2EditorDiagnosticRepair } from "./editorConsoleEvidence";
import { deriveUnityCompilation, verifiedUnityConsoleRepair } from "./unityCompilation";
import {
  comparableMutationVersion,
  deriveRuntimeV2ValidationBoundary,
  latestRuntimeV2WorkspaceChange,
  resolveRuntimeV2DirectExecuteValidationAuthority,
  runtimeV2ValidationBoundaryMatchesCurrent,
} from "./validationReceipt";
import { projectEditorPlayModeFilter } from "../unityValidation";
import { canonicalJson } from "../canonicalJson";
import { normalizeValidationWorkspaceCwd } from "../validationContract";

type UnityPlayModeConsoleBinding = { readonly editorPid: number; readonly editorVersion: string };

type UnityPlayModeBinding = {
  readonly kind?: never;
  readonly compilerSequence: number;
  readonly consoleBinding: UnityPlayModeConsoleBinding;
  readonly expectedVersions: Readonly<Record<string, string | null>>;
} | {
  readonly kind: "direct_execute";
  readonly mutationBoundarySequence: number;
  readonly editorVersion?: string;
  readonly consoleBinding?: UnityPlayModeConsoleBinding;
  readonly testSourcePaths: readonly string[];
  readonly expectedVersions: Readonly<Record<string, string | null>>;
};

interface UnityPlayModePayload {
  readonly toolName: "run_command";
  readonly arguments: { readonly command: string; readonly cwd: "." };
  readonly validationAuthority: RuntimeV2ExecutionValidationAuthority;
  readonly unityPlayModeBinding: UnityPlayModeBinding;
}

function requiredDiagnosticPlayMode(state: TurnAggregateV1 | null) {
  if (!state?.run || state.strategy !== "execute" || state.workPlan ||
      deriveRuntimeV2ExecutionContract(state) || !isRuntimeV2EditorDiagnosticRepair(state)) return;
  const receipt = deriveUnityCompilation(state)?.receipt;
  const result = receipt?.result;
  if (!result?.playMode || !receipt || result.status !== "passed" || result.projectRoot !== "." ||
      result.editor !== "connected" || !result.editorPid || !result.editorVersion ||
      !verifiedUnityConsoleRepair(state)) return;
  const targets = result.targets ?? [];
  if (!targets.length || targets.some(target => target.version !== null && !/^sha256-[a-f0-9]{64}$/.test(target.version))) return;
  const binding: UnityPlayModeBinding = { compilerSequence: receipt.sequence,
    consoleBinding: { editorPid: result.editorPid, editorVersion: result.editorVersion },
    expectedVersions: Object.fromEntries(targets.map(target => [target.path, target.version])) };
  const suites = result.playMode.suites;
  if (result.playMode.status !== "discovered" || !Array.isArray(suites) || suites.length > 16 ||
      suites.some(suite => !suite || !projectEditorPlayModeFilter(`unity test . --mode PlayMode --filter ${suite.filter}`) ||
        !Array.isArray(suite.cases) || !suite.cases.length || suite.cases.length > 256 || new Set(suite.cases).size !== suite.cases.length ||
        suite.cases.some((name: unknown) => typeof name !== "string" || !name.startsWith(`${suite.filter}.`) || name.length > 500))) {
    return { binding, requirements: [], unavailable: true as const };
  }
  if (!suites.length) return;
  const requirements = suites.flatMap(suite => {
    const validationAuthority = resolveRuntimeV2DirectExecuteValidationAuthority({ aggregate: state, turnId: state.turn.turnId,
      objective: state.objective, validationId: `unity-playmode:${binding.compilerSequence}:${suite.filter}` });
    return validationAuthority ? [{ toolName: "run_command", arguments: { command: `unity test . --mode PlayMode --filter ${suite.filter}`, cwd: "." },
      validationAuthority: { ...validationAuthority, useProjectEditor: true, expectedTestCases: suite.cases.length, expectedTestCaseNames: suite.cases },
      unityPlayModeBinding: binding } satisfies UnityPlayModePayload] : [];
  });
  return { binding, requirements, unavailable: requirements.length !== suites.length };
}

function declaredPlayModeContract(state: TurnAggregateV1) {
  if (!state.run || state.strategy !== "execute" || state.workPlan) return;
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract?.validations.some(check => check.kind === "unity_playmode") ||
      deriveRuntimeV2ExecutionContractMutationCoverage(state).pendingTargets.length) return;
  return contract;
}

function projectFileVersions(state: TurnAggregateV1, paths: readonly string[]) {
  const pathFor = (target: string) => normalizeValidationWorkspaceCwd(target, state.turn.workspaceKey);
  const boundary = deriveRuntimeV2ValidationBoundary(state, paths);
  const mutations = new Map(boundary.validatedMutationVersions.map(item => [pathFor(item.target), item]));
  const observations = new Map<string, { sequence: number; version: string }>();
  for (const event of state.events) {
    const evidence = event.type === "observation.recorded" ? [event.evidence]
      : event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed" ? event.evidence : [];
    for (const item of evidence) {
      if (item.kind !== "source") continue;
      const path = pathFor(item.target);
      const version = comparableMutationVersion(item.version);
      if (path && version && /^sha256-[a-f0-9]{64}$/.test(version)) {
        observations.set(path, { sequence: event.sequence, version });
      }
    }
  }
  const versions = new Map<string, string | null>();
  const changed = new Set<string>();
  for (const target of paths) {
    const path = pathFor(target);
    if (!path || path === ".") continue;
    const mutation = mutations.get(path);
    const observed = observations.get(path);
    const version = mutation ? comparableMutationVersion(mutation.version) : observed?.version;
    if (mutation && observed && observed.sequence > mutation.mutationSequence && observed.version !== version) {
      changed.add(path);
    } else if (version === "deleted") {
      versions.set(path, null);
    } else if (version && /^sha256-[a-f0-9]{64}$/.test(version)) {
      versions.set(path, version);
    }
  }
  return { versions, changed, mutationBoundarySequence: boundary.mutationBoundarySequence };
}

export function runtimeV2DeclaredUnityPlayModeSourceGaps(state: TurnAggregateV1 | null) {
  const contract = state && declaredPlayModeContract(state);
  if (!state || !contract) return { missing: [], changed: [] };
  const sources = [...new Set(contract.validations.flatMap(check => check.kind === "unity_playmode" ? check.testSourcePaths ?? [] : [])
    .map(path => normalizeValidationWorkspaceCwd(path, state.turn.workspaceKey)).filter(path => path !== null))];
  const { versions, changed } = projectFileVersions(state, sources);
  return { missing: sources.filter(path => !versions.get(path) && !changed.has(path)), changed: [...changed] };
}

export function runtimeV2DeclaredUnityPlayModeInstruction(state: TurnAggregateV1 | null): string {
  const { missing, changed } = runtimeV2DeclaredUnityPlayModeSourceGaps(state);
  return [
    missing.length ? `Read only the declared Unity PlayMode test files that still need current source versions: ${JSON.stringify(missing)}. MAIN runs the exact declared suite after those versions are available.` : "",
    changed.length ? `The following Unity PlayMode test sources changed after the latest confirmed write: ${JSON.stringify(changed)}. Resolve the version drift before relying on those results.` : "",
  ].filter(Boolean).join(" ");
}

function declaredPlayModeRequirements(state: TurnAggregateV1): UnityPlayModePayload[] {
  const contract = declaredPlayModeContract(state);
  if (!contract) return [];
  const compiler = deriveUnityCompilation(state)?.receipt?.result;
  if (compiler?.status === "failed") return [];
  const rootCompiler = compiler?.projectRoot === "." && compiler.status === "passed" ? compiler : undefined;
  const consoleBinding = rootCompiler?.editor === "connected" && rootCompiler.editorPid && rootCompiler.editorVersion
    ? { editorPid: rootCompiler.editorPid, editorVersion: rootCompiler.editorVersion }
    : undefined;
  const workspace = state.turn.workspaceKey;
  return runtimeV2ExecutionContractSlots(contract).flatMap(({ slotId, check }) => {
    if (check.kind !== "unity_playmode" || !check.command || !projectEditorPlayModeFilter(check.command)) return [];
    const baseAuthority = resolveRuntimeV2DirectExecuteValidationAuthority({
      aggregate: state, turnId: state.turn.turnId, objective: state.objective,
      validationId: `unity-playmode:${contract.revision}:${slotId}`,
      checkedCriterionIds: check.criterionIds,
    });
    if (!baseAuthority || !check.expectedTestCaseNames?.length || !check.testSourcePaths?.length) return [];
    const testSourcePaths = check.testSourcePaths.map(path => normalizeValidationWorkspaceCwd(path, workspace));
    const paths = [...new Set([...baseAuthority.targetPaths.map(path => normalizeValidationWorkspaceCwd(path, workspace)), ...testSourcePaths])];
    if (paths.some(path => path === null || path === ".")) return [];
    const exactPaths = paths.filter(path => path !== null);
    const exactTestPaths = testSourcePaths.filter(path => path !== null);
    const { versions, mutationBoundarySequence } = projectFileVersions(state, exactPaths);
    if (versions.size !== exactPaths.length || exactTestPaths.some(path => !versions.get(path))) return [];
    return [{
      toolName: "run_command", arguments: { command: check.command, cwd: "." },
      validationAuthority: {
        ...baseAuthority, useProjectEditor: true, expectedTestCases: check.expectedTestCaseNames.length,
        expectedTestCaseNames: check.expectedTestCaseNames, contractSlot: { revision: contract.revision, slotId },
      },
      unityPlayModeBinding: {
        kind: "direct_execute", mutationBoundarySequence,
        ...(rootCompiler?.editorVersion ? { editorVersion: rootCompiler.editorVersion } : {}),
        ...(consoleBinding ? { consoleBinding } : {}), expectedVersions: Object.fromEntries(versions), testSourcePaths: exactTestPaths,
      },
    }];
  });
}

function admittedPlayModeCommands(state: TurnAggregateV1, requirement: UnityPlayModePayload) {
  return state.events.flatMap(event => event.type === "command.scheduled" && event.run.runId === state.run?.identity.runId &&
    event.command.kind === "execute_validation" && samePayload(event.command, requirement) ? [event.command.idempotencyKey] : []);
}

function samePayload(command: RuntimeV2Command, expected: UnityPlayModePayload) {
  return Object.entries(expected).every(([key, value]) => canonicalJson(command.payload[key]) === canonicalJson(value));
}

export function nextRuntimeV2UnityPlayModeValidation(state: TurnAggregateV1): UnityPlayModePayload | undefined {
  if (state.phase !== "validating" || state.pendingToolCalls.length) return;
  const current = requiredDiagnosticPlayMode(state);
  const requirements = current?.unavailable ? [] : current?.requirements ?? declaredPlayModeRequirements(state);
  return requirements.find(requirement => !admittedPlayModeCommands(state, requirement).length);
}

export function runtimeV2UnityPlayModeBindingForCommand(state: TurnAggregateV1 | null, command: RuntimeV2Command) {
  if (command.kind !== "execute_validation" || !state || state.run?.status !== "running" ||
      state.run.identity.runId !== command.run.runId) return;
  const queued = state.scheduledCommands.find(item => item.idempotencyKey === command.idempotencyKey && item.kind === command.kind &&
    item.run.runId === command.run.runId);
  if (!queued) return;
  const requirements = requiredDiagnosticPlayMode(state)?.requirements ?? declaredPlayModeRequirements(state);
  const requirement = requirements.find(item => samePayload(queued, item) && samePayload(command, item));
  return requirement?.unityPlayModeBinding;
}

export function runtimeV2UnityPlayModeCovered(state: TurnAggregateV1): boolean {
  const current = requiredDiagnosticPlayMode(state);
  if (!current) return true;
  if (current.unavailable) return false;
  return current.requirements.every(requirement => {
    const commands = admittedPlayModeCommands(state, requirement);
    const attempt = [...state.events].reverse().find(event => event.type === "validation.completed" &&
      event.run.runId === state.run?.identity.runId && commands.includes(event.idempotencyKey));
    const console = attempt?.type === "validation.completed" ? freshRuntimeV2PipelineConsoleSample(attempt.postPlayModeConsole) : undefined;
    return attempt?.type === "validation.completed" && attempt.passed && !!attempt.authority &&
      console?.errors === 0 && !console.compilationFailed &&
      canonicalJson(attempt.authority) === canonicalJson(requirement.validationAuthority) &&
      attempt.evidence.some(evidence => evidence.kind === "validation") &&
      runtimeV2ValidationBoundaryMatchesCurrent({ aggregate: state, targetPaths: requirement.validationAuthority.targetPaths,
        mutationBoundarySequence: attempt.mutationBoundarySequence, validatedMutationVersions: attempt.validatedMutationVersions });
  });
}

export function runtimeV2UnityPlayModeUnavailable(state: TurnAggregateV1) {
  const current = requiredDiagnosticPlayMode(state);
  if (current?.unavailable) return { sequence: current.binding.compilerSequence, reason: "discovery" as const };
  const boundary = latestRuntimeV2WorkspaceChange(state)?.sequence;
  if (!current || boundary === undefined) return;
  const commands = current.requirements.flatMap(requirement => admittedPlayModeCommands(state, requirement));
  const attempt = [...state.events].reverse().find(event => event.type === "validation.completed" &&
    commands.includes(event.idempotencyKey) && event.sequence > boundary);
  if (attempt?.type === "validation.completed" && !attempt.passed && attempt.failureKind === "not_executed") {
    return { sequence: current.binding.compilerSequence, reason: "test" as const, reasonCode: attempt.failureReasonCode };
  }
}
