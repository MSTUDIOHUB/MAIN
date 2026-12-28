import { questionRequestMode } from "../../lib/grillMe";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";

/** Only the user's own instruction can require a question before work.
 * Answers have already been validated and paired with their pause by the
 * reducer. A tool receipt, consent or a question in a different Run cannot
 * discharge this requirement. Derive it again on cold resume. */
export function executionQuestionPolicy(aggregate: TurnAggregateV1 | null | undefined) {
  if (aggregate?.strategy !== "execute" || !aggregate.run?.identity) return;
  const run = aggregate.run.identity;
  let mode = questionRequestMode(aggregate.objective?.text);
  const initiallyRequired = mode === "first";
  let requestId: string | undefined;
  for (const event of aggregate.events) {
    if (event.type !== "run.paused" && event.type !== "run.decision_recorded" && event.type !== "guidance.admitted") continue;
    if (!isSameCanonicalRunIdentity(run, event.run)) continue;
    if (event.type === "guidance.admitted") {
      mode = questionRequestMode(event.text) ?? mode;
    } else if (event.type === "run.paused") {
      requestId = event.blocker.questionnaire?.purpose === "execution_clarification" ? event.blocker.requestId : undefined;
    } else if (mode === "first" && requestId === event.requestId && event.answer && event.choice !== "stop") {
      mode = undefined;
    }
  }
  return { mode, initiallyRequired };
}
