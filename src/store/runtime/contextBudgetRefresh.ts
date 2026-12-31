import {
  resolveRuntimeContextBudget,
  type RuntimeContextBudget, type RuntimeContextBudgetDependencies, type RuntimeContextConfigLike,
} from "../../lib/runtimeContextBudget";
import type { RuntimeV2SubmissionContext } from "./submissionContext";

export interface RuntimeV2BudgetRefresh {
  afterResponse(config: RuntimeContextConfigLike): Promise<void>;
  snapshot(config: RuntimeContextConfigLike): RuntimeContextBudget;
}

/** The first real model response gives us a loading-state transition to
 * check. Never wait for the probe on the provider, tool or shutdown path. */
export function createRuntimeV2BudgetRefresh(input: {
  config: RuntimeContextConfigLike;
  budget: RuntimeContextBudget | null;
  signal: AbortSignal;
  turnId: string;
  runId: string;
  logStoreEvent(event: string, data: Record<string, unknown>): void;
}, dependencies: RuntimeContextBudgetDependencies): RuntimeV2BudgetRefresh | undefined {
  const initial = input.budget;
  const local = { ...input.config.local };
  if (input.config.activeProfile !== "local" || !local.endpoint?.trim() || !local.model?.trim() || !initial ||
      (initial.source === "provider_and_memory" && initial.providerContextLimit === initial.contextLimit)) return;
  const matches = (config: RuntimeContextConfigLike) => !input.signal.aborted && config.activeProfile === "local" &&
    config.local?.provider === local.provider && config.local?.endpoint === local.endpoint &&
    config.local?.model === local.model && config.local?.apiKey === local.apiKey &&
    config.local?.contextLimit === local.contextLimit;
  let started = false;
  let candidate: RuntimeContextBudget | undefined;
  let reported = false;
  return {
    async afterResponse(config) {
      if (started || !matches(config)) return;
      started = true;
      try {
        const next = await resolveRuntimeContextBudget({ activeProfile: "local", local }, dependencies, initial);
        const alreadyLargeLoaded =
          initial.source === "provider_and_memory" &&
          initial.contextLimit >= 65_536;
        if (!input.signal.aborted && next && next.contextLimit > initial.contextLimit &&
            next.inputBudget > initial.inputBudget &&
            (!alreadyLargeLoaded || next.contextLimit >= Math.round(initial.contextLimit * 1.25))) candidate = next;
      } catch {
        // A capability probe is optional and cannot fail an admitted action.
      }
    },
    snapshot(config) {
      if (!candidate || !matches(config)) return initial;
      if (!reported) {
        reported = true;
        input.logStoreEvent("runtime_v2_context_budget_refreshed", {
          turnId: input.turnId, runId: input.runId, previousContextLimit: initial.contextLimit,
          previousInputBudget: initial.inputBudget, ...candidate,
        });
      }
      return candidate;
    },
  };
}

/** Snapshot once per decision, before estimation, message selection and lane admission. */
export function withRuntimeV2BudgetSnapshot<T extends {
  context: RuntimeV2SubmissionContext;
  get(): { config: RuntimeContextConfigLike };
}>(input: T): T {
  const budget = input.context.contextBudgetRefresh?.snapshot(input.get().config);
  return !budget || budget === input.context.runtimeContextBudget ? input
    : { ...input, context: { ...input.context, runtimeContextBudget: budget } };
}
