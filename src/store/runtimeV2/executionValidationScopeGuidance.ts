import { extractExactReadFileWindow } from "../../lib/readFileWindow";
import { packageScriptScope } from "../../lib/packageScriptScope";
import { getShellToolCwd, shellCommandIdentity } from "../../lib/toolExecutionContract";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { checkedMutationTargets, currentDirectExecuteValidationPasses } from "../../lib/runtime-v2/executeEvidence";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { taskSourceIndex } from "../../lib/runtime-v2/turnTaskTargets";
import { hasRuntimeV2ValidationVerdict } from "../../lib/runtime-v2/validationAttempt";
import { runtimeV2DirectExecuteMutationTargets, runtimeV2ValidationBoundaryMatchesCurrent } from "../../lib/runtime-v2/validationReceipt";

interface ScopeGap {
  missing: string[];
  limited: Map<string, { reason: string; manifestVersion?: string }>;
}

const cache = new WeakMap<TurnAggregateV1, ScopeGap | null>();

/** A successful process can still have no confirmed targets. Keep these
 * distinct from failed checks, which have their own mandatory retry rules.
 * Receipt coverage is determined by the same function as acceptance. */
function scopeGap(state: TurnAggregateV1): ScopeGap | null {
  const run = state.run?.identity;
  if (!run || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      state.objective.completionRequirement?.kind !== "workspace_change" || deriveRuntimeV2ExecutionContract(state)) return null;
  if (cache.has(state)) return cache.get(state)!;
  const workspace = state.turn.workspaceKey;
  const commands = scheduledCommandsByKey(state);
  const limited: ScopeGap["limited"] = new Map();
  for (const e of state.events) {
    if (e.type !== "validation.completed" || !e.passed || !e.commandScope?.reason || !hasRuntimeV2ValidationVerdict(e) ||
        e.authority?.kind !== "direct_execute" || e.authority.contractSlot || !isSameCanonicalRunIdentity(e.run, run) ||
        !e.evidence.some(item => item.kind === "validation")) continue;
    const cmd = commands.get(e.idempotencyKey);
    if (cmd?.kind !== "execute_validation" || !cmd.run || cmd.payload.toolName !== "run_command" || !isSameCanonicalRunIdentity(cmd.run, run)) continue;
    const args = cmd.payload.arguments as Record<string, unknown>;
    if (typeof args?.command !== "string" || !runtimeV2ValidationBoundaryMatchesCurrent({
      aggregate: state, targetPaths: e.authority.targetPaths, mutationBoundarySequence: e.mutationBoundarySequence,
      validatedMutationVersions: e.validatedMutationVersions,
    })) continue;
    const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace);
    limited.set(JSON.stringify([cwd, shellCommandIdentity(args.command)]),
      { reason: e.commandScope.reason, manifestVersion: e.commandScope.manifestVersion });
  }
  const covered = limited.size ? currentDirectExecuteValidationPasses(state).flatMap(e => checkedMutationTargets(state, e)) : [];
  const missing = limited.size ? runtimeV2DirectExecuteMutationTargets(state).filter(path =>
    !covered.some(target => sameRuntimeV2File(path, target, workspace))) : [];
  const result = missing.length ? { missing, limited } : null;
  cache.set(state, result);
  return result;
}

/** Consult only current, complete package reads already admitted to this
 * attempt. Never execute a script, expose its body or request another read. */
function knownRootScripts(state: TurnAggregateV1) {
  const path = "package.json";
  const index = taskSourceIndex(state);
  if (!index.currentRunReads.has(path)) return;
  const version = index.currentReads.get(path);
  const commands = scheduledCommandsByKey(state);
  for (let i = state.events.length - 1; i >= 0; i--) {
    const e = state.events[i]!;
    if (e.type !== "tool.completed" || !e.modelContent || e.status !== "succeeded" || e.receiptOrigin === "replayed" ||
        !isSameCanonicalRunIdentity(e.run, state.run!.identity) ||
        !e.evidence.some(item => item.kind === "source" && item.version === version &&
          sameRuntimeV2File(item.target, path, state.turn.workspaceKey))) continue;
    const cmd = commands.get(e.idempotencyKey);
    if (cmd?.kind !== "execute_tool" || !cmd.run || !isSameCanonicalRunIdentity(cmd.run, e.run) ||
        cmd.payload.toolName !== "read_file" || cmd.payload.reusedReadReceiptDigest) continue;
    const read = extractExactReadFileWindow(e.modelContent);
    if (!read || read.metadata.truncated || read.metadata.contentVersion !== version ||
        !sameRuntimeV2File(read.metadata.path, path, state.turn.workspaceKey)) continue;
    try {
      const scripts = JSON.parse(read.content)?.scripts;
      if (scripts && typeof scripts === "object") return { scripts, version };
    } catch { return; }
  }
}

/** This only removes ineffective suggestions. Explicit checks and execution
 * permissions remain under their original authorities. */
export function projectScriptSuggestions<T extends { command: string; manifestVersion: string }>(
  state: TurnAggregateV1, targets: readonly string[], options: T[],
) {
  if (!targets.length || !options.length || !state.run) return options;
  const gap = scopeGap(state);
  const manifest = knownRootScripts(state);
  return options.filter(option => {
    const receipt = gap?.limited.get(JSON.stringify([".", shellCommandIdentity(option.command)]));
    if (receipt && (!manifest || !receipt.manifestVersion || receipt.manifestVersion === manifest.version)) return false;
    return !manifest || manifest.version === option.manifestVersion &&
      packageScriptScope(option.command, manifest.scripts, ".", state.turn.workspaceKey, gap?.missing ?? targets).targets.length > 0;
  });
}

export function outstandingScopeGuidance(state: TurnAggregateV1, zh: boolean) {
  const gap = scopeGap(state);
  if (!gap) return "";
  const reasons = [...new Set(Array.from(gap.limited.values(), item => item.reason))].join(", ");
  const targets = JSON.stringify(gap.missing.slice(0, 12));
  return zh
    ? `检查正常退出但覆盖有限（${reasons}）。还有 ${gap.missing.length} 项改动需要验证，含 ${targets}。复用已有结果，避免重复相同脚本。选择直接覆盖这些改动的必跑检查，或用 run_command 直接执行内联断言，核对实际行为并在不符时非零退出。普通脚本正常退出不能证明断言已执行。尽量避免为探测新建工作区文件。`
    : `Checks exited zero with limited scope (${reasons}). Changes still needing verification (${gap.missing.length}): ${targets}. Reuse prior results and avoid repeating unchanged scripts. Use a required check covering the gaps or a finite inline assertion via run_command that exercises the requested behavior and exits nonzero on mismatch. A script's exit status alone cannot establish assertions. Prefer checking without creating workspace probe files.`;
}
