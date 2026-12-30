import type { CapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import type { RuntimeV2RunIdentity, RuntimeV2SubagentJob } from "../lib/runtime-v2/contracts";
import { isSameCanonicalRunIdentity } from "../lib/turnRuntimeContract";

type ModelActivity = Extract<CapsuleLiveActivity, { kind: "model" }>;
export type ReasoningSource = { activity: ModelActivity; childLabel?: string };

/** Only a running job in the current checkpoint can identify a child stream.
 * Keep requests separate, even if the model and the display names match. */
export function capsuleReasoningSources(
  owner: RuntimeV2RunIdentity,
  main: ModelActivity | undefined,
  jobs: readonly RuntimeV2SubagentJob[],
  activities: readonly CapsuleLiveActivity[],
  language: "zh" | "en",
): ReasoningSource[] {
  const sources: ReasoningSource[] = [];
  if (main && isSameCanonicalRunIdentity(owner, main.run) && (main.reasoning || main.localReasoning)) {
    sources.push({ activity: main });
  }
  for (const [i, job] of jobs.entries()) {
    if (job.status !== "running" || job.parentRunId !== owner.runId || job.run.parentRunId !== owner.runId ||
        job.run.sessionKey !== owner.sessionKey || job.run.sessionEpoch !== owner.sessionEpoch || job.run.turnId !== owner.turnId) continue;
    const activity = activities.find(a => a.kind === "model" && isSameCanonicalRunIdentity(a.run, job.run));
    if (activity?.kind !== "model" || !activity.reasoning) continue;
    const childLabel = (language === "zh" ? "子任务 " : "Subagent ") + (job.name?.trim() || i + 1);
    sources.push({ activity, childLabel });
  }
  return sources;
}
