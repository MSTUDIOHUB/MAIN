import { getShellToolCwd, shellCommandIdentity } from "../toolExecutionContract";
import { analyzeValidationCommand, checkedSourceFiles, normalizeValidationReceiptPath, normalizeValidationWorkspaceCwd, unityValidationInvocations, type FiniteValidationCommandCapability } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey } from "./executionContract";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { latestRuntimeV2WorkspaceChange, resolveRuntimeV2DirectExecuteValidationAuthority, runtimeV2ValidationBoundaryMatchesCurrent, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import { validationRunnerUnavailable } from "./validationRunnerUnavailable";
import { diagnosticSourceHints } from "./validationDiagnostics";
import { normalizeRuntimeV2FileIdentity } from "./fileIdentity";
import { taskSourceIndex } from "./turnTaskTargets";

type Attempt = Extract<RuntimeV2Event, { type: "validation.completed" }>;

export function sameUnavailableValidation(
  state: TurnAggregateV1, failure: Attempt, candidate: Record<string, unknown>,
  currentManifest?: unknown,
) {
  if (failure.failureKind !== "execution_failed") return false;
  const prior = scheduledCommandsByKey(state).get(failure.idempotencyKey);
  const args = prior?.payload.arguments as Record<string, unknown> | undefined;
  const command = String(args?.command || args?.cmd || "").trim();
  if (!validationRunnerUnavailable(failure.presentation?.message || "", command)) return false;
  const root = state.turn?.workspaceKey;
  const cwd = normalizeValidationReceiptPath(getShellToolCwd(args ?? {}), root);
  if (!command || !cwd || prior?.payload.toolName !== "run_command" ||
      normalizeValidationReceiptPath(getShellToolCwd(candidate), root) !== cwd ||
      shellCommandIdentity(command) !== shellCommandIdentity(String(candidate.command || candidate.cmd || ""))) return false;

  const manifest = prior.payload.projectValidationManifestPath ??
    (/^(?:npm|pnpm|yarn|bun)\b/.test(command) ? (cwd === "." ? "" : cwd + "/") + "package.json" : undefined);
  const target = manifest ? normalizeValidationWorkspaceCwd(manifest, root) : null;
  let previous = prior.payload.projectValidationManifestVersion;
  // A new read of the same bytes is not a change in the validation runner.
  for (const event of state.events) {
    if (event.sequence > failure.sequence && event.type === "run.resumed") return false;
    if (!target) continue;
    const evidence = event.type === "observation.recorded" ? [event.evidence] :
      event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed" ||
      event.type === "subagent.completed" && event.status === "completed" ? event.evidence : [];
    for (const fact of evidence) {
      if ((fact.kind !== "source" && fact.kind !== "mutation") || !fact.version ||
          normalizeValidationWorkspaceCwd(fact.target, root) !== target) continue;
      if (event.sequence < failure.sequence) previous = fact.version;
      else if (fact.kind === "mutation" || previous && previous !== fact.version) return false;
    }
    if (event.type === "tool.completed" && event.sequence > failure.sequence && event.observedWorkspaceVersions?.some(
      change => change.version !== change.previousVersion && normalizeValidationWorkspaceCwd(change.target, root) === target)) return false;
  }
  return !previous || typeof currentManifest !== "string" || previous === currentManifest;
}

// A different passing command cannot erase a failed test. Ignore the
// transport id, description and timeout, which can change on every call.
export function validationKey(state: TurnAggregateV1, attempt: Attempt, commands: ReturnType<typeof scheduledCommandsByKey>) {
  const slot = attempt.authority?.contractSlot;
  if (slot) return JSON.stringify([slot.revision, slot.slotId]);
  const scheduled = commands.get(attempt.idempotencyKey);
  const args = scheduled?.payload.arguments as Record<string, unknown> | undefined;
  const cwd = normalizeValidationReceiptPath(getShellToolCwd(args ?? {}), state.turn?.workspaceKey ?? "");
  return JSON.stringify([scheduled?.payload.toolName ?? attempt.presentation?.toolName, cwd,
    typeof args?.command === "string" ? shellCommandIdentity(args.command) : attempt.presentation?.target]);
}

export function validationFailureWindow(state: TurnAggregateV1) {
  const commands = scheduledCommandsByKey(state);
  const resolved = new Set<string>();
  const failed = new Set<string>();
  const failures: Attempt[] = [];
  let repeated = 0;
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index]!;
    if (state.run && "run" in event && event.run?.runId !== state.run.identity.runId) continue;
    if ((event.type === "tool.completed" && event.status === "succeeded" ||
        event.type === "subagent.completed" && event.status === "completed") &&
        event.evidence.some(item => item.kind === "mutation")) break;
    if (!isRuntimeV2ValidationAttempt(event)) continue;
    const key = validationKey(state, event, commands);
    if (event.passed) resolved.add(key);
    else if (!resolved.has(key) && (event.failureKind === "assertion_failed" || event.failureKind === "execution_failed")) {
      // Count actual retries of this check since its last pass. Distinct
      // invocations can fail at the same boundary without repeating work.
      if (failed.has(key)) { repeated++; continue; }
      failed.add(key);
      failures.push(event);
    }
  }
  return { failures: failures.reverse(), repeated };
}

export function pendingValidationFailures(state: TurnAggregateV1): Attempt[] {
  return validationFailureWindow(state).failures;
}

/** Direct, uncontracted validators that actually failed during this run.
 * Plans and contract slots already re-run every required check separately.
 * Evidence is rebuilt from scheduled commands, never shell text in a log. */
export function unresolvedDirectChecks(state: TurnAggregateV1) {
  const outstanding = new Map<string, { command: string; cwd: string; sequence: number;
    checkedCriterionIds?: readonly string[];
    manifestVersion?: string; manifestPath?: string; timeoutMs?: number; needsCoverage?: boolean;
    requiredTargets?: readonly string[]; requiredCapability?: FiniteValidationCommandCapability }>();
  const explicitCoveringPasses: Array<{
    readonly capability: FiniteValidationCommandCapability;
    readonly coveredTargets: ReadonlySet<string>;
  }> = [];
  if (state.strategy !== "execute" || !state.run || state.workPlan || deriveRuntimeV2ExecutionContract(state)) return [];
  const mutation = latestRuntimeV2WorkspaceChange(state);
  if (!mutation) return [];
  const commands = scheduledCommandsByKey(state);
  for (const event of state.events) {
    if (!isRuntimeV2ValidationAttempt(event) || event.run.runId !== state.run.identity.runId) continue;
    // A baseline test can fail before the first mutation. Only a native
    // non-zero exit is eligible to schedule it again, under fresh authority.
    const baselineFailure = !event.authority && !event.passed && event.sequence < mutation.sequence &&
      event.failureReasonCode === "command_exit_nonzero" && event.evidence.some(item => item.kind === "validation");
    const authority = event.authority;
    if (!baselineFailure && (authority?.kind !== "direct_execute" || authority.contractSlot ||
        authority.useProjectEditor || !event.validatedMutationVersions?.length)) continue;
    const scheduled = commands.get(event.idempotencyKey);
    if (scheduled?.kind !== "execute_validation" || scheduled.payload.toolName !== "run_command") continue;
    const args = scheduled.payload.arguments as Record<string, unknown> | undefined;
    const command = typeof args?.command === "string" ? args.command.trim() : "";
    const cwd = normalizeValidationReceiptPath(getShellToolCwd(args ?? {}), state.turn.workspaceKey);
    if (!cwd || !command || !args || Object.keys(args).some(key => !["cwd", "workdir", "Cwd", "command", "description", "timeout_ms"].includes(key))) continue;
    const key = validationKey(state, event, commands);
    if (event.passed && authority) {
      if (event.sequence > mutation.sequence && event.evidence.some(item => item.kind === "validation") &&
          runtimeV2ValidationBoundaryMatchesCurrent({ aggregate: state, targetPaths: authority.targetPaths,
            mutationBoundarySequence: event.mutationBoundarySequence, validatedMutationVersions: event.validatedMutationVersions })) {
        // A zero exit without confirmed targets must neither erase the
        // coverage requirement nor cause another identical automatic run.
        const prior = outstanding.get(key);
        if (prior && event.commandScope && !event.commandScope.targets.length) {
          const priorAnalysis = analyzeValidationCommand(prior.command);
          const requiredCapability = priorAnalysis.spec?.kind === "finite_command"
            ? priorAnalysis.spec.capability
            : undefined;
          outstanding.set(key, {
            ...prior,
            needsCoverage: true,
            ...(event.commandScope.reason === "optional_script"
              ? { requiredTargets: authority.targetPaths, requiredCapability }
              : {}),
          });
        } else {
          outstanding.delete(key);
          if (scheduled.payload.retryValidationSequence == null) {
            const passAnalysis = analyzeValidationCommand(command);
            if (passAnalysis.spec?.kind === "finite_command" && passAnalysis.spec.capability !== "inline_assertion") {
              const files = checkedSourceFiles(command, getShellToolCwd(args), state.turn.workspaceKey);
              const scopeNorms = event.commandScope?.targets.map(file => normalizeRuntimeV2FileIdentity(file, state.turn.workspaceKey));
              const fileNorms = files?.map(file => normalizeRuntimeV2FileIdentity(file, state.turn.workspaceKey));
              const coveredTargets = new Set<string>();
              for (const target of authority.targetPaths) {
                const norm = normalizeRuntimeV2FileIdentity(target, state.turn.workspaceKey);
                if (!norm) continue;
                if ((!scopeNorms || scopeNorms.includes(norm)) && (!fileNorms || fileNorms.includes(norm))) {
                  coveredTargets.add(norm);
                }
              }
              if (coveredTargets.size > 0) {
                explicitCoveringPasses.push({ capability: passAnalysis.spec.capability, coveredTargets });
              }
            }
          }
        }
      }
      continue;
    }
    if (event.failureKind !== "execution_failed" && event.failureKind !== "assertion_failed") continue;
    if (validationRunnerUnavailable(event.presentation?.message || "", command)) continue;
    const analysis = analyzeValidationCommand(command);
    if (analysis.spec?.kind !== "finite_command" || analysis.spec.capability === "inline_assertion" ||
        analysis.segments.length !== 1 || unityValidationInvocations(command).length) continue;
    const { projectValidationManifestVersion, projectValidationManifestPath } = scheduled.payload;
    outstanding.set(key, { command, cwd, sequence: event.sequence,
      ...(authority?.checkedCriterionIds && { checkedCriterionIds: authority.checkedCriterionIds }),
      ...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
      ...(typeof projectValidationManifestVersion === "string" ? { manifestVersion: projectValidationManifestVersion } : {}),
      ...(typeof projectValidationManifestPath === "string" ? { manifestPath: projectValidationManifestPath } : {}),
    });
  }
  for (const [key, item] of outstanding) {
    if (!item.needsCoverage || !item.requiredTargets?.length || !item.requiredCapability) continue;
    const matchingCovered = new Set<string>();
    for (const pass of explicitCoveringPasses) {
      if (pass.capability === item.requiredCapability || item.requiredCapability === "check") {
        for (const target of pass.coveredTargets) matchingCovered.add(target);
      }
    }
    const requiredNorms = item.requiredTargets
      .map(target => normalizeRuntimeV2FileIdentity(target, state.turn.workspaceKey))
      .filter((norm): norm is string => Boolean(norm));
    if (requiredNorms.length > 0 && requiredNorms.every(norm => matchingCovered.has(norm))) {
      outstanding.delete(key);
    }
  }
  return [...outstanding.values()].map(({ requiredTargets: _requiredTargets, requiredCapability: _requiredCapability, ...item }) => item);
}

/** A partial repair can leave another already inspected diagnostic untouched.
 * Give the parent that evidence before launching an automatic rerun. A
 * provider can still recheck directly when a fix was indirect. */
function pendingRepairs(state: TurnAggregateV1, checks: ReturnType<typeof unresolvedDirectChecks>) {
  const pending = new Map<number, string[]>();
  if (!checks.length) return pending;
  const workspace = state.turn.workspaceKey;
  const changes = runtimeV2WorkspaceChangeReceipts(state);
  const diagnostics = new Map<number, Set<string>>();
  let addressed = false;
  for (const check of checks) {
    if (check.needsCoverage) continue;
    const event = state.events.find(e => e.sequence === check.sequence);
    if (event?.type !== "validation.completed" || !event.presentation?.message) continue;
    const untouched = new Set<string>();
    for (const hint of diagnosticSourceHints(event.presentation.message, workspace, check.cwd)) {
      const target = normalizeRuntimeV2FileIdentity(hint.target, workspace);
      if (!target) continue;
      if (changes.some(change => change.sequence > check.sequence && change.evidence.some(item =>
          item.kind === "mutation" && normalizeRuntimeV2FileIdentity(item.target, workspace) === target))) addressed = true;
      else untouched.add(target);
    }
    if (untouched.size) diagnostics.set(check.sequence, untouched);
  }
  if (!addressed || !diagnostics.size) return pending;
  const { currentRunReads } = taskSourceIndex(state);
  for (const [sequence, paths] of diagnostics) {
    const known = [...paths].filter(path => currentRunReads.has(path));
    if (known.length) pending.set(sequence, known);
  }
  return pending;
}

export function pendingRepairLocations(state: TurnAggregateV1, checks: ReturnType<typeof unresolvedDirectChecks>) {
  return [...new Set([...pendingRepairs(state, checks).values()].flat())];
}

// Re-submit a single bounded, plain command through the normal authorization
// and approval gates. Never replay shell pipelines, inline code or user input.
export function nextDirectValidationRetry(state: TurnAggregateV1) {
  if (state.phase !== "validating") return;
  const mutation = latestRuntimeV2WorkspaceChange(state);
  if (!mutation) return;
  const remaining = unresolvedDirectChecks(state);
  if (remaining.some(item => item.sequence > mutation.sequence)) return;
  const pending = pendingRepairs(state, remaining);
  for (const item of remaining) {
    if (item.needsCoverage || pending.has(item.sequence)) continue;
    if (!/^[\p{L}\p{M}\p{N}_./:@=+ "'-]+$/u.test(item.command) ||
        /(?:^|[ /'"])\.\.(?:[ /'"]|$)/.test(item.command)) continue;
    if (state.events.some(event => event.type === "command.scheduled" && event.sequence > mutation.sequence &&
        event.command.payload.retryValidationSequence === item.sequence)) continue;
    const validationAuthority = resolveRuntimeV2DirectExecuteValidationAuthority({ aggregate: state,
      checkedCriterionIds: item.checkedCriterionIds,
      turnId: state.turn.turnId, objective: state.objective, validationId: `recheck:${item.sequence}:${mutation.sequence}` });
    if (!validationAuthority) return;
    return { toolName: "run_command", arguments: { command: item.command, ...(item.cwd === "." ? {} : { cwd: item.cwd }),
        ...(item.timeoutMs !== undefined ? { timeout_ms: item.timeoutMs } : {}) },
      validationAuthority, retryValidationSequence: item.sequence,
      ...(item.manifestVersion ? { projectValidationManifestVersion: item.manifestVersion, projectValidationManifestPath: item.manifestPath ?? "package.json" } : {}) };
  }
}
