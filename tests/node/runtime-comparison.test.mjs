import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collaborationSummary, comparisonCommandAllowed, comparisonScopeOk, compareCollaboration, compareRuns, compareTaskEvaluations, coveredMs, formatTaskComparisonMarkdown, measuredUsage, requestOverlapMs, verdict } from "../../scripts/runtime-comparison.mjs";
import { summarizeTaskEvaluation } from "../../scripts/coding-agent-benchmark.mjs";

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

test("compareTaskEvaluations compares timing, interventions, whole-task tokens/cache hit rate, and formats Markdown", () => {
  const baseReport = {
    application: "main",
    task: "edit-theme",
    sample: 1,
    model: "local",
    endpoint: "loopback",
    fixtureHash: "fix-1",
    promptHash: "prompt-1",
    profileHash: "profile-1",
    oracleHash: "oracle-1",
    timeoutMs: 60_000,
    cacheMode: "warm-isolated",
    strategy: "execute",
    timingOrigin: "submitted",
    resultKind: "success",
    elapsedMs: 10_000,
    firstUsefulMs: 4_000,
    firstMutationMs: 6_000,
    providerRequests: 3,
    interventions: { total: 2, approvals: 1, questions: 1, planApprovals: 0, resumes: 2 },
    task: {
      childRunCount: 1,
      parentProviderRequests: 3,
      subagentProviderRequests: 2,
      totalProviderRequests: 5,
      usage: { inputTokens: 2000, cachedInputTokens: 1000, uncachedInputTokens: 1000, outputTokens: 200, isolated: true },
    },
    mutations: { directCommitted: 1, subagentCommitted: 1, committedTotal: 2, stagedBySubagents: 1, files: ["a.ts"], fileCount: 1 },
    validation: { passed: 1, failed: 0 },
  };
  const candReport = {
    ...baseReport,
    elapsedMs: 7_500,
    firstUsefulMs: 3_000,
    firstMutationMs: 4_500,
    interventions: { total: 0, approvals: 0, questions: 0, planApprovals: 0, resumes: 0 },
    task: {
      childRunCount: 1,
      parentProviderRequests: 2,
      subagentProviderRequests: 2,
      totalProviderRequests: 4,
      usage: { inputTokens: 2000, cachedInputTokens: 1600, uncachedInputTokens: 400, outputTokens: 160, isolated: true },
    },
  };

  const baseEval = { ...summarizeTaskEvaluation(baseReport, { label: "v2", acceptance: true, scopeOk: true }), task: "edit-theme" };
  const candEval = { ...summarizeTaskEvaluation(candReport, { label: "v3", acceptance: true, scopeOk: true }), task: "edit-theme" };
  const cmp = compareTaskEvaluations(baseEval, candEval);

  assert.equal(cmp.comparable, true);
  assert.equal(cmp.cacheComparable, true);
  assert.equal(cmp.bothPassed, true);
  assert.deepEqual(cmp.mismatch, []);
  assert.deepEqual(cmp.missingConditions, []);
  assert.equal(cmp.baselineVerdict, "passed");
  assert.equal(cmp.candidateVerdict, "passed");
  assert.deepEqual(cmp.elapsedMs, { baseline: 10_000, candidate: 7_500, delta: -2_500, deltaPct: -25 });
  assert.deepEqual(cmp.firstUsefulMs, { baseline: 4_000, candidate: 3_000, delta: -1_000, deltaPct: -25 });
  assert.deepEqual(cmp.firstMutationMs, { baseline: 6_000, candidate: 4_500, delta: -1_500, deltaPct: -25 });
  assert.equal(cmp.interventions.baseline, 2);
  assert.equal(cmp.interventions.candidate, 0);
  assert.equal(cmp.interventions.delta, -2);
  assert.deepEqual(cmp.totalProviderRequests, { baseline: 5, candidate: 4, delta: -1, deltaPct: -20 });
  assert.deepEqual(cmp.usage.uncachedInputTokens, { baseline: 1000, candidate: 400, delta: -600, deltaPct: -60 });
  assert.equal(cmp.usage.cacheHitRate.baseline, 0.5);
  assert.equal(cmp.usage.cacheHitRate.candidate, 0.8);
  assert.ok(Math.abs(cmp.usage.cacheHitRate.delta - 0.3) < 1e-9);

  const md = formatTaskComparisonMarkdown(cmp);
  assert.match(md, /\| Metric \| v2 \| v3 \| Delta \| Delta % \|/);
  assert.match(md, /\| Elapsed Time \| 10000 ms \| 7500 ms \| -2500 ms \| -25% \|/);
  assert.match(md, /\| Interventions \| 2 \| 0 \| -2 \| - \|/);
  assert.match(md, /\| Cache Hit Rate \| 50\.0% \| 80\.0% \| \+30\.0pp \| - \|/);

  // Non-comparable or non-passing comparisons withhold deltas; unisolated/missing cache withholds token deltas only.
  const failedCand = { ...summarizeTaskEvaluation(candReport, { label: "v3", acceptance: false, scopeOk: true }), task: "edit-theme" };
  const failedCmp = compareTaskEvaluations(baseEval, failedCand);
  assert.equal(failedCmp.bothPassed, false);
  assert.equal(failedCmp.elapsedMs.delta, null);
  assert.equal(failedCmp.interventions.delta, null);
  assert.equal(failedCmp.usage.uncachedInputTokens.delta, null);

  const mismatchCmp = compareTaskEvaluations(
    { ...baseEval, fixtureHash: "a" },
    { ...candEval, fixtureHash: "b" },
  );
  assert.equal(mismatchCmp.comparable, false);
  assert.deepEqual(mismatchCmp.mismatch, ["fixtureHash"]);
  assert.equal(mismatchCmp.elapsedMs.delta, null);

  // C-2: Both missing required metadata / isolation / cacheMode must NOT compare as true.
  const emptyMetaCmp = compareTaskEvaluations(
    { label: "a", verdict: "passed", elapsedMs: 100, usage: { inputTokens: 100, cachedInputTokens: 50, uncachedInputTokens: 50 } },
    { label: "b", verdict: "passed", elapsedMs: 80, usage: { inputTokens: 100, cachedInputTokens: 80, uncachedInputTokens: 20 } },
  );
  assert.equal(emptyMetaCmp.comparable, false);
  assert.ok(emptyMetaCmp.missingConditions.includes("model"));
  assert.equal(emptyMetaCmp.cacheComparable, false);
  assert.equal(emptyMetaCmp.elapsedMs.delta, null);
  assert.equal(emptyMetaCmp.usage.cacheHitRate.delta, null);

  const uncachedCmp = compareTaskEvaluations(
    { ...baseEval, cacheMode: "warm" },
    { ...candEval, cacheMode: "cold" },
  );
  assert.equal(uncachedCmp.comparable, true);
  assert.equal(uncachedCmp.cacheComparable, false);
  assert.equal(uncachedCmp.elapsedMs.delta, -2500);
  assert.equal(uncachedCmp.interventions.delta, -2);
  assert.equal(uncachedCmp.usage.inputTokens.delta, null);
  assert.equal(uncachedCmp.usage.cacheHitRate.delta, null);

  const nonIsolatedCmp = compareTaskEvaluations(
    { ...baseEval, usage: { ...baseEval.usage, isolated: false } },
    { ...candEval, usage: { ...candEval.usage, isolated: true } },
  );
  assert.equal(nonIsolatedCmp.comparable, true);
  assert.equal(nonIsolatedCmp.cacheComparable, false);
  assert.equal(nonIsolatedCmp.elapsedMs.delta, -2500);
  assert.equal(nonIsolatedCmp.usage.uncachedInputTokens.delta, null);

  // Cross-product comparison (e.g. MAIN vs Twinny) preserves comparability across distinct timing origins.
  const twinnyEval = summarizeTaskEvaluation({
    application: "twinny",
    task: "edit-theme",
    model: "local",
    fixtureHash: "fix-1",
    promptHash: "prompt-1",
    timeoutMs: 60_000,
    sample: 1,
    cacheMode: "warm-isolated",
    strategy: "execute",
    timingOrigin: "generation_start",
    elapsedMs: 12_000,
    firstFileReadMs: 4_000,
    firstMutationMs: 8_000,
    providerRequests: 6,
    usage: { inputTokens: 2500, cachedInputTokens: 1000, uncachedInputTokens: 1500, outputTokens: 250, isolated: true },
  }, { label: "twinny", acceptance: true, scopeOk: true });
  const crossCmp = compareTaskEvaluations({ ...twinnyEval, task: "edit-theme" }, candEval);
  assert.equal(crossCmp.comparable, true);
  assert.equal(crossCmp.elapsedMs.delta, -4_500);
});

test("runtime-comparison CLI supports --task and --task --markdown modes", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-comparison-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const basePath = path.join(dir, "baseline.json");
  const candPath = path.join(dir, "candidate.json");
  const meta = {
    task: "edit-theme",
    model: "local",
    endpoint: "loopback",
    fixtureHash: "fix-1",
    promptHash: "prompt-1",
    profileHash: "profile-1",
    oracleHash: "oracle-1",
    timeoutMs: 60_000,
    sample: 1,
    cacheMode: "warm-isolated",
  };
  const base = summarizeTaskEvaluation({
    application: "main",
    ...meta,
    strategy: "execute",
    timingOrigin: "submitted",
    resultKind: "success",
    elapsedMs: 1000,
    firstUsefulMs: 400,
    firstMutationMs: 600,
    providerRequests: 2,
    interventions: { total: 1, approvals: 1, questions: 0, planApprovals: 0, resumes: 1 },
    usage: { inputTokens: 500, cachedInputTokens: 250, uncachedInputTokens: 250, outputTokens: 50, isolated: true },
  }, { label: "base", acceptance: true, scopeOk: true });
  const cand = summarizeTaskEvaluation({
    application: "main",
    ...meta,
    strategy: "execute",
    timingOrigin: "submitted",
    resultKind: "success",
    elapsedMs: 800,
    firstUsefulMs: 300,
    firstMutationMs: 500,
    providerRequests: 2,
    interventions: { total: 0, approvals: 0, questions: 0, planApprovals: 0, resumes: 0 },
    usage: { inputTokens: 500, cachedInputTokens: 400, uncachedInputTokens: 100, outputTokens: 40, isolated: true },
  }, { label: "cand", acceptance: true, scopeOk: true });
  await fs.writeFile(basePath, JSON.stringify(base));
  await fs.writeFile(candPath, JSON.stringify(cand));

  const jsonOut = execFileSync(process.execPath, ["scripts/runtime-comparison.mjs", "--task", basePath, candPath], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.comparable, true);
  assert.equal(parsed.elapsedMs.delta, -200);
  assert.equal(parsed.interventions.delta, -1);

  const mdOut = execFileSync(process.execPath, ["scripts/runtime-comparison.mjs", "--task", "--markdown", basePath, candPath], {
    encoding: "utf8",
  });
  assert.match(mdOut, /## Task Comparison \(edit-theme #1\): base vs cand/);
  assert.match(mdOut, /\| Elapsed Time \| 1000 ms \| 800 ms \| -200 ms \| -20% \|/);

  await fs.writeFile(candPath, JSON.stringify({ ...cand, fixtureHash: "drifted" }));
  assert.throws(
    () => execFileSync(process.execPath, ["scripts/runtime-comparison.mjs", "--task", basePath, candPath], { encoding: "utf8" }),
    (err) => err.status === 1 && /"comparable": false/.test(err.stdout) && /"fixtureHash"/.test(err.stdout),
  );
});
