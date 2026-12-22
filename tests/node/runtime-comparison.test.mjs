import test from "node:test";
import assert from "node:assert/strict";
import { collaborationSummary, comparisonCommandAllowed, comparisonScopeOk, compareCollaboration, compareRuns, coveredMs, measuredUsage, requestOverlapMs, verdict } from "../../scripts/runtime-comparison.mjs";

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

test("the compiler cannot mask a reverted out-of-scope write or an incorrect status report", () => {
  const allowed = ["src/", "README.md"];
  assert.equal(comparisonScopeOk(allowed, ["src/ok.ts"], ["README.md"]), true);
  for (const path of ["other.ts", "src-copy/file.ts", "src/../extra.ts", "src/./extra.ts", "src/..\\a", "README.md.bak"]) {
    assert.equal(comparisonScopeOk(allowed, ["src/ok.ts"], [path]), false);
  }
  assert.equal(verdict({ ...row, answerAccurate: false }), "incomplete");
  assert.equal(compareRuns(row, { ...row, answerAccurate: false }).elapsedDeltaMs, null);
});

test("a required staged edit needs an actual mutation and a reviewed final report for that job", () => {
  const aggregate = { subagents: [
    { id: "x", status: "completed", accessMode: "write" }, { id: "y", status: "completed", accessMode: "read" },
  ], events: [
    { type: "subagent.completed", jobId: "x", report: {}, status: "completed", evidence: [{ id: "source", kind: "source" }] },
    { type: "subagent.completed", jobId: "y", report: {}, status: "completed", evidence: [{ id: "proof", kind: "subagent" }] },
    { type: "subagent.handoff_delivered", jobId: "x" }, { type: "subagent.handoff_delivered", jobId: "y" },
    { type: "subagent.handoff_applied", jobId: "y" },
  ] };
  const trial = () => ({ ...row, requiredSubagent: "write", collaboration: collaborationSummary(aggregate, [], []) });
  assert.equal(verdict(trial()), "incomplete");
  assert.equal(trial().collaboration.adoptedReads, 1);
  aggregate.events.push({ type: "subagent.handoff_applied", jobId: "x" });
  assert.equal(verdict(trial()), "incomplete");
  aggregate.events[0].evidence.push({ id: "write", kind: "mutation" });
  assert.equal(verdict(trial()), "unverified");
  const approved = { ...trial(), answerAccurate: true };
  assert.equal(verdict(approved), "passed");
  assert.equal(compareRuns(approved, row).elapsedDeltaMs, null);
});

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

test("a collaboration preference is distinct from scheduling, evidence delivery and use", () => {
  const a = { subagentRequirement: "optional", subagents: [], events: [
    { type: "command.scheduled", command: { kind: "request_model", payload: { collaborationPreferred: true, maxActiveSubagents: 1 } } },
  ] };
  const tools = [{ tools: ["spawn_subagent"] }];
  const summary = () => collaborationSummary(a, tools, []);
  assert.equal(summary().favored, true);
  assert.equal(summary().offered, true);
  assert.equal(summary().scheduled, 0);
  a.subagents.push({ id: "x", status: "completed", accessMode: "read" }, { id: "y", status: "degraded", accessMode: "write" });
  a.events.push({ type: "subagent.completed", jobId: "x", status: "completed", report: { summary: "PRIVATE" },
    evidence: [{ id: "source" }], inheritedEvidence: [{ id: "inherited" }] },
    { type: "subagent.handoff_delivered", jobId: "x" });
  assert.equal(summary().delivered, 1);
  assert.equal(summary().applied, 0);
  a.events.push({ type: "subagent.handoff_applied", jobId: "x" }, { type: "subagent.handoff_applied", jobId: "x" });
  assert.equal(summary().applied, 1);
  assert.equal(summary().completed, 1);
  assert.equal(summary().scheduled, 2);
  assert.equal(summary().writeJobs, 1);
  assert.equal(summary().childEvidenceCount, 1);
  assert.doesNotMatch(JSON.stringify(summary()), /PRIVATE|inherited/);
  assert.equal(requestOverlapMs([{ at: 0, ms: 15 }, { at: 2, ms: 8 }, { at: 5, ms: 10 }]), 13);
  assert.equal(requestOverlapMs([{ at: 1, ms: 3 }, { at: 4, ms: 2 }]), 0);
  assert.equal(requestOverlapMs([{ at: 0 }]), null);
});

test("compare collaboration as one setting on a fixed build with unchanged acceptance", () => {
  const off = { ...row, buildRevision: "same", preferSubagents: false, fixedProfileHash: "z" };
  const on = { ...off, profileHash: "enabled", preferSubagents: true, elapsedMs: 72, collaboration: { scheduled: 1, applied: 0 } };
  assert.equal(compareRuns(off, on).elapsedDeltaMs, null);
  assert.equal(compareCollaboration(off, on).elapsedDeltaMs, -8);
  assert.equal(compareCollaboration(off, on).applied, 0);
  for (const change of [{ buildRevision: "other" }, { fixedProfileHash: "other" }, { preferSubagents: false }]) {
    assert.throws(() => compareCollaboration(off, { ...on, ...change }));
  }
  for (const change of [{ acceptance: null }, { timeout: true }, { model: "other" }, { fixtureHash: "other" }]) {
    assert.equal(compareCollaboration(off, { ...on, ...change }).elapsedDeltaMs, null);
  }
});
