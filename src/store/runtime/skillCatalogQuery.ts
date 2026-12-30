import { isProjectBaselineForWorkspace } from "../../lib/workspaceAdmission";
import type { ConversationTurn } from "../../lib/workflowModels";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** Only orders the bounded metadata preview. Keep discovery, identity and
 * invocation policy on the original catalog, including its cursor order. */
export function mainSkillCatalogQuery(
  { context, get }: Pick<RuntimeV2ExecutionPortsInput, "context" | "get">,
): string {
  if (!context.skillCatalog?.entries.length) return "";
  const turn = get()?.conversationTurns?.find((item: ConversationTurn) => item.id === context.turnId);
  const objective = context.executeAdmission?.objective || turn?.userPrompt || context.semanticIntent?.objective;
  const baseline = context.projectBaselineContext;
  const runtimes = isProjectBaselineForWorkspace(baseline, context.runWorkspace || "")
    ? baseline.facts.runtimes.map(fact => fact.name) : [];
  return [objective, ...runtimes].join(" ");
}
