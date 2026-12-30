import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { capsuleReasoningSources: sources } = createTsModuleLoader()("src/components/capsuleReasoningSources.ts");
const owner = { sessionKey: "workspace/thread", sessionEpoch: "epoch", turnId: "turn", runId: "main", parentRunId: null, attemptId: "one" };
const run = { ...owner, parentRunId: owner.runId, runId: "child", attemptId: "two" };
const job = { parentRunId: owner.runId, run, status: "running", name: "Reader" };
const main = { kind: "model", run: owner, localReasoning: true };
const child = { kind: "model", run, reasoning: { startedAt: 12, lastAt: 13, chars: 100 } };

test("desktop reasoning keeps parent controls and each active child stream distinct", () => {
  assert.deepEqual(sources(owner, main, [job], [child, main], "zh"), [
    { activity: main }, { activity: child, childLabel: "子任务 Reader" },
  ]);
  assert.deepEqual(sources(owner, undefined, [job], [child], "en"), [
    { activity: child, childLabel: "Subagent Reader" },
  ]);
  assert.deepEqual(sources(owner, undefined, [], [main, child], "zh"), []);
  assert.deepEqual(sources(owner, undefined, [{ ...job, status: "completed" }], [child], "zh"), []);
});

test("stale requests never populate the desktop preview, including matching old jobs and activities", () => {
  for (const field of Object.keys(owner)) {
    assert.deepEqual(sources(owner, { ...main, run: { ...owner, [field]: "old" } }, [], [], "en"), []);
    const stale = { ...child, run: { ...run, [field]: "old" } };
    assert.deepEqual(sources(owner, undefined, [job], [stale], "en"), []);
    if (["sessionKey", "sessionEpoch", "turnId", "parentRunId"].includes(field)) {
      assert.deepEqual(sources(owner, undefined, [{ ...job, run: stale.run }], [stale], "en"), []);
    }
  }
});
