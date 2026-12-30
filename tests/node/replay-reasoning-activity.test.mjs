import assert from "node:assert/strict";
import test from "node:test";
import { replayReasoningActivity } from "../../scripts/replay-reasoning-activity.mjs";

test("reasoning replay isolates measured timings, synthetic guard checks and ambiguous retries", () => {
  const log = [];
  const add = (event, fields) => log.push(`[1796009980.000] [info] [store.runtime_v2_${event}] ` +
    JSON.stringify({ runId: "run", turnId: "turn", processId: "test", schemaVersion: 1, ...fields }));
  add("context_budget_resolved", { profile: "local", contextLimit: 100_000 });
  function sample(dispatchSequence, commandKey, extras, attempt = "initial") {
    add("context_prepared", { commandKey, mode: "validate", estimatedInputTokens: 60_000 });
    add("provider_context_audit", { dispatchSequence, commandKey, attempt, lane: "main", toolCount: 2 });
    add("provider_context_audit_settled", { dispatchSequence, outcome: "returned", elapsedMs: 150_000, firstModelMs: 5000, ...extras });
    add("provider_wire_shape", { commandKey, reasoningChars: 12345, content: "do not export" });
  }
  sample(1, "long", { firstToolMs: 149_000 });
  sample(2, "retry", { firstToolMs: 149_000 });
  sample(3, "retry", { firstToolMs: 30_000 }, "reasoning_retry");
  sample(4, "unknown", {});
  sample(5, "brief", { firstToolMs: 149_000, firstTextMs: 7000 });
  sample(6, "very-long", { elapsedMs: 290_000, firstToolMs: 289_000 });
  const result = replayReasoningActivity(log.join("\n"), "run");
  assert.deepEqual(result.observed.map(r => r.step), [1, 4, 5, 6]);
  assert.equal(result.simulated.capsuleCountsChecked, 4);
  assert.deepEqual(result.simulated.estimates.map(s => [s.step, s.gapMs, s.auto.wouldTimeoutIfStillGrowing,
    s.xhigh.wouldTimeoutIfStillGrowing]), [[1, 144000, true, false], [5, 2000, false, false], [6, 284000, true, true]]);
  assert.doesNotMatch(JSON.stringify(result), /do not export/u);
});
