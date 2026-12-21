import { getShellToolCwd } from "../toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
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

/** Only a schedule requiring an explicit handoff AND a missing handoff
 * proves non-dispatch. A historical schedule by itself proves nothing. */
export function mayHaveDispatched(state: TurnAggregateV1, command: RuntimeV2Command) {
  if (!needsEffectDispatch(command)) return false;
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index]!;
    if (event.type === "projection.published" && event.dispatchCommandKey === command.idempotencyKey) return true;
    if (event.type === "command.scheduled" && event.command.idempotencyKey === command.idempotencyKey) {
      return event.requiresDispatchCommit !== true;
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
    return JSON.stringify([toolName, normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace),
      String(args.command ?? args.cmd ?? "").trim(), args.input ?? null]);
  }
  return JSON.stringify([toolName, args, targets, editorCheckKind, raw ? undefined : target], (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

export function repeatsUncertainEffect(state: TurnAggregateV1, command: RuntimeV2Command) {
  if (!needsEffectDispatch(command)) return false;
  const effects = uncertainEffects(state);
  if (!effects.length) return false;
  const identity = executionIdentity(command, state.turn.workspaceKey);
  return effects.some(previous => executionIdentity(previous, state.turn.workspaceKey) === identity);
}
