import { sha256Hex } from "../sha256";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { getShellToolCwd } from "../toolExecutionContract";
import { tokenizeSimpleShellSegment } from "../repetitionGuard";
import { normalizeValidationReceiptPath, normalizeValidationWorkspaceCwd } from "../validationContract";
import { isAbsoluteWorkspacePath } from "../workspacePaths";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { uncertainEffects } from "./effectDispatch";
import { scheduledCommandsByKey } from "./executionContract";
import { sameRuntimeV2File } from "./fileIdentity";
import { latestRuntimeV2WorkspaceChange, runtimeV2ValidationHasObservedDrift, deriveRuntimeV2ValidationBoundary,
  runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";

type Tool = Extract<RuntimeV2Event, { type: "tool.completed" }>;
export interface Reproduction {
  readonly target: string;
  readonly failedSequence: number;
  readonly passedSequence: number;
  readonly evidenceId: string;
  readonly artifactVerified?: boolean;
  readonly probeId?: string;
  readonly probeSequence?: number;
}

export function literalInvocation(args: Record<string, unknown>, workspace: string) {
  const command = String(args.command || "").trim();
  const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace);
  if (!cwd || !command || /[\n\r$\\|;&<>()\x60*?]/.test(command) ||
      Object.keys(args).some(key => !["command", "description", "timeout_ms", "cwd", "workdir", "Cwd"].includes(key))) return;
  const argv = tokenizeSimpleShellSegment(command);
  if (!argv?.length) return;
  const resolve = (name: string) => normalizeValidationReceiptPath(
    cwd === "." || isAbsoluteWorkspacePath(name) ? name : cwd + "/" + name, workspace);
  const outputs = argv.flatMap((arg, i) => {
    const match = /^(?:-o|--out|--output)(?:=(.+))?$/.exec(arg);
    const raw = match && (match[1] || argv[i + 1]);
    const path = raw && !raw.startsWith("-") && resolve(raw);
    return path && path !== "." ? [path] : [];
  });
  const script = /^(?:node|bun|python(?:\d+(?:\.\d+)?)?|ruby|php|perl|lua|bash|sh|zsh)$/.test(argv[0]!)
    ? argv[1] : argv[0]?.startsWith("./") ? argv[0] : undefined;
  return {
    argv, resolve, outputs, key: JSON.stringify([cwd, command, args.timeout_ms]),
    target: script && !script.startsWith("-") ? resolve(script) : null,
  };
}

const cache = new WeakMap<TurnAggregateV1, readonly Reproduction[]>();

/** Link a concrete failed invocation to a successful rerun of the edited
 * entry point. A subsequent consumer of its output path is an observation,
 * never proof of the artifact's contents or an assertion verdict. */
export function commandReproductions(state: TurnAggregateV1): readonly Reproduction[] {
  const saved = cache.get(state);
  if (saved) return saved;
  const mutation = latestRuntimeV2WorkspaceChange(state);
  if (!mutation || !state.run || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      !isSameCanonicalRunIdentity(mutation.run, state.run.identity) || uncertainEffects(state).length) return [];
  const workspace = state.turn.workspaceKey;
  const commands = scheduledCommandsByKey(state);
  const prior = new Map<string, Tool>();
  const passed = new Map<string, Reproduction>();
  const outputs = new Map<string, string>();
  const delivered = runtimeV2DeliveredWorkspacePaths(state);
  const current = mutation.evidence.filter(e => e.kind === "mutation" && e.version && e.previousVersion &&
    delivered.some(target => sameRuntimeV2File(target, e.target, workspace)) &&
    e.previousVersion !== e.version && /^sha256-[a-f0-9]{64}$/.test(e.previousVersion) && /^sha256-[a-f0-9]{64}$/.test(e.version));
  if (!current.length || runtimeV2ValidationHasObservedDrift(state,
    deriveRuntimeV2ValidationBoundary(state, current.map(e => e.target)).validatedMutationVersions)) return [];
  for (const e of state.events) {
    if (e.type !== "tool.completed" || e.receiptOrigin === "replayed" || !isSameCanonicalRunIdentity(e.run, state.run.identity)) continue;
    const call = commands.get(e.idempotencyKey);
    if (call?.kind !== "execute_tool" || !isSameCanonicalRunIdentity(call.run, e.run) ||
        call.payload.toolName !== "run_command" || !call.payload.toolCallId) continue;
    const inv = literalInvocation(call.payload.arguments as Record<string, unknown> || {}, workspace);
    if (!inv) continue;
    if (e.sequence < mutation.sequence) {
      if (e.failureKind === "execution_failed" && e.failureReasonCode === "command_exit_nonzero" && e.status === "failed" && e.diagnosticVersion) prior.set(inv.key, e);
      else prior.delete(inv.key);
      continue;
    }
    passed.delete(inv.key);
    for (const path of inv.outputs) {
      const owner = outputs.get(path);
      if (owner) passed.delete(owner);
      outputs.delete(path);
    }
    const receipt = e.evidence.find(item => item.kind === "tool" && item.version);
    if (!receipt || e.status !== "succeeded" || e.commandObservation?.kind === "inconclusive") continue;
    const unchanged = (target: string, version: string) => e.verifiedUnchangedWorkspaceVersions?.some(item =>
      item.version === version && sameRuntimeV2File(item.target, target, workspace));
    const entry = current.find(item => inv.target && sameRuntimeV2File(item.target, inv.target, workspace));
    const before = prior.get(inv.key);
    if (entry && before && unchanged(entry.target, entry.version!) &&
        before.verifiedUnchangedWorkspaceVersions?.some(item => item.version === entry.previousVersion &&
          sameRuntimeV2File(item.target, entry.target, workspace))) {
      const artifact = e.commandArtifact;
      const artifactVerified = !!artifact && inv.outputs.length === 1 && inv.outputs[0] === artifact.path &&
        !sameRuntimeV2File(artifact.path, entry.target, workspace) && artifact.previousVersion !== artifact.version &&
        artifact.version !== "sha256-" + sha256Hex("") &&
        /^(?:deleted|sha256-[a-f0-9]{64})$/.test(artifact.previousVersion) && /^sha256-[a-f0-9]{64}$/.test(artifact.version);
      passed.set(inv.key, { target: entry.target, failedSequence: before.sequence, passedSequence: e.sequence,
        evidenceId: receipt.id, ...(artifactVerified ? { artifactVerified } : {}) });
      if (inv.outputs.length === 1) outputs.set(inv.outputs[0]!, inv.key);
    } else if (inv.argv.length > 1) {
      const key = outputs.get(inv.resolve(inv.argv[inv.argv.length - 1]!) || "");
      const linked = key && passed.get(key);
      const version = linked && current.find(item => item.target === linked.target)?.version;
      if (key && linked && version && !linked.probeId && unchanged(linked.target, version)) {
        passed.set(key, { ...linked, probeId: receipt.id, probeSequence: e.sequence });
      }
    }
  }
  const facts = [...passed.values()];
  cache.set(state, facts);
  return facts;
}
