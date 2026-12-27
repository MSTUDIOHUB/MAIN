import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2Command } from "../../lib/runtime-v2/contracts";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";

type Owner = RuntimeV2Command["run"];
type Prefix = { owner: Owner; tools: readonly ToolDefinition[] };
const prefixes = new WeakMap<RuntimeV2LiveExecutionState, Prefix>();

function sameAttempt(a: Owner, b: Owner): boolean {
  return a.runId === b.runId && a.attemptId === b.attemptId && a.sessionKey === b.sessionKey &&
    a.sessionEpoch === b.sessionEpoch && a.turnId === b.turnId;
}

/** The transport schema is not the current capability set. Keep every
 * previously sent entry byte-stable, including descriptions and ordering.
 * The decision frontier and dispatch continue to use current permissions.
 * Discovery and speculative budget probes must never commit a prefix. */
export function projectProviderToolPrefix(live: RuntimeV2LiveExecutionState, owner: Owner, current: readonly ToolDefinition[]) {
  const prior = prefixes.get(live);
  if (!prior || !sameAttempt(prior.owner, owner)) return [...current];
  const names = new Set(prior.tools.map(t => t.function.name));
  return [...prior.tools, ...current.filter(tool => !names.has(tool.function.name))];
}

export function commitProviderToolPrefix(live: RuntimeV2LiveExecutionState, owner: Owner, tools: readonly ToolDefinition[]) {
  prefixes.set(live, { owner, tools: [...tools] });
}
