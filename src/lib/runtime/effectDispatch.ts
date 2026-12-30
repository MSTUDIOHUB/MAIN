import { getShellToolCwd, shellCommandIdentity } from "../toolExecutionContract";
import { sha256Hex } from "../sha256";
import { normalizeValidationReceiptPath } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command } from "./contracts";
import { isRuntimeV2ReadOnlyToolName } from "./workspaceReadPolicy";

export const EFFECT_OUTCOME_UNKNOWN = "effect_outcome_unknown";
export const UNCERTAIN_EFFECT_NOTICE = "The operation may already have run. Its result was not saved. Inspect current evidence before making further changes. Do not replay it or report success. Independent work can continue.";

/** Treat opaque shell, external and validation calls as possible effects.
 * Read-only tools still go through the ordinary authorization path. */
export function needsEffectDispatch(command: RuntimeV2Command) {
  if (command.kind !== "execute_tool" && command.kind !== "execute_validation") return false;
  const name = String(command.payload.toolName ?? "");
  return !isRuntimeV2ReadOnlyToolName(name) &&
    !["assert_workspace_files", "record_execution_contract", "update_tasks", "resolve_review_finding", "ask_user_questions"].includes(name);
}

/** Only a schedule requiring a durable explicit handoff AND a missing handoff
 * proves non-dispatch. Historical schedules without `dispatchFenceDurable`
 * may have buffered the fence in memory and therefore prove nothing. */
export function mayHaveDispatched(state: TurnAggregateV1, command: RuntimeV2Command) {
  if (!needsEffectDispatch(command)) return false;
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index]!;
    if (event.type === "projection.published" && event.dispatchCommandKey === command.idempotencyKey) return true;
    if (event.type === "command.scheduled" && event.command.idempotencyKey === command.idempotencyKey) {
      return event.requiresDispatchCommit !== true || event.dispatchFenceDurable !== true;
    }
  }
  return true;
}

const unknownByLedger = new WeakMap<TurnAggregateV1["events"], readonly RuntimeV2Command[]>();
export function uncertainEffects(state: TurnAggregateV1 | null): readonly RuntimeV2Command[] {
  if (!state?.events) return [];
  const cached = unknownByLedger.get(state.events);
  if (cached) return cached;
  const keys = new Set<string>();
  for (const event of state.events) {
    if (event.type === "command.completed" && event.failureReasonCode === EFFECT_OUTCOME_UNKNOWN) keys.add(event.idempotencyKey);
  }
  const effects = keys.size ? state.events.flatMap(event =>
    event.type === "command.scheduled" && keys.has(event.command.idempotencyKey) ? [event.command] : []) : [];
  unknownByLedger.set(state.events, effects);
  return effects;
}

function executionIdentity(command: RuntimeV2Command, workspace: string) {
  const { toolName, arguments: raw, targets, editorCheckKind, target } = command.payload;
  const args = (raw ?? {}) as Record<string, unknown>;
  if (toolName === "run_command") {
    // A new description, timeout or transport id cannot make a replay safe.
    const cwd = getShellToolCwd(args);
    return JSON.stringify([toolName, normalizeValidationReceiptPath(cwd, workspace) ?? cwd,
      shellCommandIdentity(String(args.command ?? args.cmd ?? "")), args.input ?? null]);
  }
  // Only canonicalize known workspace tool path arguments. A connector
  // parameter named "path" may identify an entirely different resource.
  const file = args.path ?? args.file_path;
  const scoped = typeof file === "string" && (toolName === "write_file" || toolName === "replace_in_file" ||
    toolName === "delete_workspace_path") ? {
    ...args, file_path: undefined, path: normalizeValidationReceiptPath(file, workspace) ?? file,
  } : args;
  return JSON.stringify([toolName, scoped, targets, editorCheckKind, raw ? undefined : target], (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

/** Only the digest is carried across a user-requested session continuation. */
export function effectIdentityDigest(command: RuntimeV2Command, workspace: string) {
  return sha256Hex(executionIdentity(command, workspace));
}

export function repeatsUncertainEffect(state: TurnAggregateV1, command: RuntimeV2Command) {
  if (!needsEffectDispatch(command)) return false;
  const effects = uncertainEffects(state);
  if (!effects.length) return false;
  const identity = executionIdentity(command, state.turn.workspaceKey);
  return effects.some(previous => executionIdentity(previous, state.turn.workspaceKey) === identity);
}
