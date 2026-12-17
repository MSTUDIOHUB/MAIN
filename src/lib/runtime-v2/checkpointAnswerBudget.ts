import { canonicalJsonWithEncodedObjects } from "../canonicalJson";
import { sha256Hex } from "../sha256";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";

/** Early v5 no-tool answers included a process-local read budget. Its two
 * estimator methods encoded as literal undefined in the original digest, but
 * disappeared on JSON persistence. Verify that exact historical representation
 * before removing the unused budget, without installing executable callbacks. */
export function verifiedV5AnswerEvents(
  aggregate: TurnAggregateV1, expectedDigest: unknown,
): RuntimeV2Event[] | null {
  const encoded = new WeakMap<object, string>();
  const omittedMethod = {};
  encoded.set(omittedMethod, "undefined");
  let found = false;
  const events: RuntimeV2Event[] = [];
  for (const event of aggregate.events) {
    if (event.type !== "provider.responded" || !event.result || typeof event.result !== "object" ||
        !("nextRequestReadBudget" in event.result)) {
      events.push(event);
      continue;
    }
    const { nextRequestReadBudget, ...result } = event.result;
    const budget = nextRequestReadBudget as Record<string, unknown> | null;
    if (result.toolCalls?.length !== 0 || (!budget || typeof budget !== "object" || Array.isArray(budget)) ||
        Object.keys(budget).length !== 3 || !Number.isFinite(budget.inputBudget) ||
        !Number.isFinite(budget.staticReadWindowChars) || !Array.isArray(budget.protectedAnchorMessages)) return null;
    encoded.set(budget, canonicalJsonWithEncodedObjects({
      ...budget, measureMessages: omittedMethod, measureNextFixedTokens: omittedMethod,
    }, encoded));
    events.push({ ...event, result });
    found = true;
  }
  if (!found || typeof expectedDigest !== "string") return null;
  const original = canonicalJsonWithEncodedObjects(aggregate, encoded);
  if (expectedDigest !== `runtime-v2-aggregate-sha256-${sha256Hex(original)}`) return null;
  return events;
}
