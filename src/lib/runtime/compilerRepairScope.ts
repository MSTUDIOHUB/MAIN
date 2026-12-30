import { extractExactReadFileWindow } from "../readFileWindow";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import { validCSharpVerdict } from "./csharpCompilation";
import { deriveRuntimeV2ExecutionContract, normalizeContractTarget, RUNTIME_V2_CONTRACT_LIMITS, scheduledCommandsByKey } from "./executionContract";
import type { UnityCompilationResult } from "./unityCompilationContract";
import { comparableMutationVersion } from "./validationReceipt";

type Compilation = {
  readonly targets: readonly string[];
  readonly expectedVersions: Readonly<Record<string, string | null>>;
  readonly receipt?: { readonly sequence: number; readonly result: UnityCompilationResult };
} | null;

/** A file named by the compiler is a candidate for investigation, never a
 * write lease. Cross-file repair needs the exact diagnosed source version and
 * a fresh read of the line. Mutation preflight separately enforces the lease. */
export function compilerRepairDiagnostics(state: TurnAggregateV1, compilation: Compilation) {
  const receipt = compilation?.receipt;
  const requirement = state.objective?.completionRequirement;
  if (!state.run || state.strategy !== "execute" || state.workPlan || requirement?.kind !== "workspace_change" ||
      !compilation || !receipt || receipt.result.status !== "failed" ||
      !validCSharpVerdict(receipt.result, compilation.targets, compilation.expectedVersions)) return [];
  const event = state.events.find(item => item.sequence === receipt.sequence);
  if (event?.type !== "tool.completed" || event.status !== "failed" || event.receiptOrigin === "replayed" ||
      event.run.runId !== state.run.identity.runId) return [];

  const workspace = state.turn.workspaceKey;
  const relative = (path: string) => normalizeValidationWorkspaceCwd(path, workspace);
  const root = relative(receipt.result.projectRoot!);
  if (!root) return [];
  const assets = relative((root === "." ? "" : root + "/") + "Assets");
  if (!assets) return [];
  const contract = deriveRuntimeV2ExecutionContract(state);
  const bound = new Set([...compilation.targets, ...(contract?.changes.flatMap(change =>
    change.operation === "modify" || change.operation === "create" ? change.targets : []) ?? [])].map(relative));
  const reads = state.events.filter((read): read is Extract<typeof read, { type: "tool.completed" }> =>
    read.sequence > receipt.sequence && read.type === "tool.completed" && read.status === "succeeded" &&
    read.run.runId === event.run.runId && read.receiptOrigin !== "replayed");
  const drift = reads.some(read => read.evidence.some(entry => {
    const key = entry.kind === "source" && relative(entry.target);
    return key && Object.prototype.hasOwnProperty.call(compilation.expectedVersions, key) &&
      comparableMutationVersion(entry.version) !== compilation.expectedVersions[key];
  }));
  const restricted = drift || requirement.fixedChangeScope || state.objective.constraints?.includes("read_only") ||
    state.objective.capabilityRestrictions?.some(item => item === "workspace_read" || item === "workspace_write") ||
    !!contract && contract.changes.length >= RUNTIME_V2_CONTRACT_LIMITS.changesMaxItems;
  const commands = scheduledCommandsByKey(state);
  const seen = new Set<string>();
  return receipt.result.diagnostics!.flatMap(item => {
    const path = item.file;
    const key = path && relative(path);
    if (!key || !path || !/\.cs$/i.test(path) || bound.has(key) || seen.has(key)) return [];
    seen.add(key);
    const origin = item.origin ?? "unknown";
    const preserved = contract?.changes.some(change => change.targets.some(target => relative(target) === key));
    const allowed = !restricted && (origin === "new" || requirement.repairCompilation === true) &&
      !preserved && normalizeContractTarget(path) === path && key.startsWith(assets + "/") &&
      Number.isSafeInteger(item.line) && item.line > 0 && /^CS\d+$/.test(item.code) &&
      /^sha256-[a-f0-9]{64}$/.test(item.version ?? "") &&
      compilation.targets.every(target => !!compilation.expectedVersions[target]);
    let ready = false;
    if (allowed) {
      for (const read of reads) {
        const evidence = read.evidence.find(entry => entry.kind === "source" && relative(entry.target) === key);
        if (!evidence) continue;
        if (comparableMutationVersion(evidence.version) !== item.version) return [{ path, code: item.code, line: item.line, origin, allowed: false, ready: false }];
        if (commands.get(read.idempotencyKey)?.payload.toolName !== "read_file" || !read.modelContent) continue;
        const window = extractExactReadFileWindow(read.modelContent)?.metadata;
        if (window && relative(window.path) === key && comparableMutationVersion(window.contentVersion) === item.version &&
            window.returnedStartLine <= item.line && window.returnedEndLine >= item.line) ready = true;
      }
    }
    return [{ path, code: item.code, line: item.line, origin, allowed, ready }];
  });
}

export function compilerRepairCandidates(state: TurnAggregateV1, compilation: Compilation) {
  return compilerRepairDiagnostics(state, compilation).filter(item => item.allowed);
}
