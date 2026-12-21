import test from "node:test";
import assert from "node:assert/strict";
import { comparisonCommandAllowed, compareRuns, coveredMs, measuredUsage, verdict } from "../../scripts/runtime-comparison.mjs";

test("fixture listings accept simple local paths and reject traversal and extra shell actions", () => {
  for (const cmd of ["ls -la", "ls -la src/", "ls ./src/hooks", "pwd", "npm test",
    'find . -name "*.ts" | grep -E "(csv|type)" | head -10']) assert.equal(comparisonCommandAllowed(cmd), true, cmd);
  for (const cmd of ["ls /", "ls ../src", "ls --help", "ls ; echo no", "pwd\nnpm test",
    'find . -name "*" -exec pwd +', 'find . -name "*.ts" | grep -E "$(pwd)"']) assert.equal(comparisonCommandAllowed(cmd), false, cmd);
});

const row = { task: "repair", sample: 1, model: "local", endpoint: "loopback", fixtureHash: "a",
  promptHash: "b", profileHash: "c", oracleHash: "d", timeoutMs: 100, started: true, terminal: "success",
  elapsedMs: 80, visibleFinals: 1, scopeOk: true, acceptance: true, cacheMode: "warm-uncontrolled",
  usage: { isolated: true, uncachedInputTokens: 450 } };

test("cost deltas need matching independent acceptance, request conditions and usable counters", () => {
  assert.equal(compareRuns(row, { ...row, elapsedMs: 70 }).elapsedDeltaMs, -10);
  for (const change of [{ acceptance: null }, { acceptance: false }, { scopeOk: false }, { timeout: true },
    { visibleFinals: 2 }, { model: "other" }, { fixtureHash: "changed" }, { usage: null }, { cacheMode: "cold" }]) {
    const comparison = compareRuns(row, { ...row, ...change });
    assert.equal(comparison.elapsedDeltaMs, null);
    assert.equal(comparison.uncachedDelta, null);
  }
  assert.equal(verdict({ ...row, started: false }), "unverified");
  assert.equal(verdict({ ...row, terminal: null, timeout: true }), "timeout");
  assert.equal(verdict({ ...row, acceptance: null }), "unverified");
  assert.equal(verdict({ ...row, acceptance: false }), "incomplete");
});

test("count every dispatch, including retries and child streams, and avoid unrelated server usage", () => {
  const streams = [{ usage: { inputTokens: 23 } }, {}, { usage: { inputTokens: 5 } }];
  const start = { total_requests: 5, active_requests: 0, waiting_requests: 0, total_cached_tokens: 20, total_prompt_tokens: 30 };
  const end = { ...start, total_requests: 8, total_cached_tokens: 29, total_prompt_tokens: 65 };
  const usage = measuredUsage(streams, start, end);
  assert.equal(usage.uncachedInputTokens, 26);
  assert.equal(usage.outputTokens, null);
  for (const override of [{ active_requests: 1 }, { total_requests: 9 }, { total_cached_tokens: 1 }]) {
    assert.equal(measuredUsage(streams, start, { ...end, ...override }).uncachedInputTokens, null);
  }
  assert.equal(coveredMs([{ at: 9, ms: 3 }, { at: 5, ms: 5 }, { at: 5, ms: 1 }]), 7);
  assert.equal(coveredMs([{ at: 5 }]), null);
});
