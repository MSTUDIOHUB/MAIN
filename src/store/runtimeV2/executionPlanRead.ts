import { extractExactReadFileWindow } from "../../lib/readFileWindow";
import type { RuntimeV2Event, TurnAggregateV1 } from "../../lib/runtime-v2";
import { workspacePathsReferToSameFile } from "../../lib/workspacePaths";

type ToolResult = Extract<RuntimeV2Event, { type: "tool.completed" }>;

// Keep the immutable receipt identity for the replay index's page cache.
// Plan scope, ordering and evidence eligibility are checked on every use.
const unwrapped = new WeakMap<ToolResult, { modelContent: string }>();

/** Plan labels its reads with evidence IDs. Execution restores the underlying
 * read_file receipt. History, replay and source checks must use identical
 * bytes without changing the committed planning event. */
export function approvedPlanReads(aggregate: TurnAggregateV1 | null) {
  if (aggregate?.workPlan?.status !== "approved") return;
  const plan = aggregate.sealedWorkPlan;
  if (!plan) return;
  const approval = [...aggregate.events].reverse().find(event =>
    event.type === "work_plan.approved" && event.workPlan.id === plan.id &&
    event.workPlan.revision === plan.revision && event.workPlan.digest === plan.digest
  );
  if (!approval) return;
  const targets = plan.draft.steps.flatMap(step => step.targets);
  const basis = new Set(plan.draft.steps.flatMap(step => step.basis));
  return {
    approval,
    receipt(event: ToolResult) {
      if (event.sequence >= approval.sequence || event.status !== "succeeded" ||
          event.receiptOrigin === "replayed" || !event.modelContent) return;
      const source = event.evidence.find(item => item.kind === "source" && item.version && (
        basis.has(item.id) || targets.some(path => workspacePathsReferToSameFile(path, item.target))
      ));
      if (!source) return;
      const header = `[${source.id}] ${source.target}\n`;
      const content = event.modelContent;
      const body = content.startsWith(header) ? content.slice(header.length) : content;
      const exact = extractExactReadFileWindow(body);
      if (!exact || exact.metadata.contentVersion !== source.version ||
          !workspacePathsReferToSameFile(exact.metadata.path, source.target)) return;
      if (body === content) return event;
      const previous = unwrapped.get(event);
      if (previous?.modelContent === body) return previous;
      const receipt = { modelContent: body };
      unwrapped.set(event, receipt);
      return receipt;
    },
  };
}
