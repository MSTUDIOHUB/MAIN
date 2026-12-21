// Report only measurements from explicitly supplied, disposable runs.
// The caller owns the original evidence and independent acceptance checks.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { summarizeBenchmarkUsage } from "./coding-agent-benchmark.mjs";

// Require the same observer, grader and fixture builder on both revisions.
// Never trust a manifest copied from a different test harness.
export async function comparisonOracleHash() {
  const hash = createHash("sha256");
  for (const file of ["tests/e2e/runtimeToolBridge.ts", "tests/e2e/runtimeComparison.ts", "tests/e2e/real-omlx-plan-flow.spec.ts",
    "tests/e2e/realOmlxDirectEditFixture.ts", "scripts/runtime-comparison.mjs", "scripts/coding-agent-benchmark.mjs",
    "scripts/prepare-runtime-comparison.mjs", "scripts/check-runtime-split.mjs",
    "tests/e2e/runtime-comparison-oracles.spec.ts", "tests/fixtures/unity/testcli-multiball/MultiballAcceptance.cs",
    "tests/fixtures/unity/testcli-multiball/Breakout.Comparison.PlayModeTests.asmdef"]) {
    hash.update(file + "\0").update(await readFile(file)).update("\0");
  }
  return hash.digest("hex");
}

// Include transient writes even when the model later restores the original bytes.
export function comparisonScopeOk(allowed, changed, writes) {
  return [...changed, ...writes].every(file =>
    file && !/(?:^|\/)\.\.?(?:\/|$)|^\/|\\/.test(file) &&
    allowed.some(prefix => prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix));
}

// Native shell preflight still runs. The extra comparison boundary admits
// simple fixture directory listings, never arbitrary find predicates or pipes.
export function comparisonCommandAllowed(value) {
  if (typeof value !== "string" || /[\r\n]/.test(value)) return false;
  const command = value.trim();
  if (["npm test", "npm run test", "npm run build", "node --check src/main.js", "pwd"].includes(command)) return true;
  if (/^ls(?: +-[alh1]+)*(?: +(?:\.\/?|(?:\.\/)?[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9_-]+)*\/?))?$/.test(command)) return true;
  return /^find +(?:\.|src|tests)\/?(?: +-type +f)? +-name +(?:"\*\.[a-z]+"|'\*\.[a-z]+')(?: +\| +grep +-E +"[a-zA-Z0-9_|() .-]{1,64}")?(?: +\| +head +-\d{1,2})?$/.test(command);
}

export function measuredUsage(wire, before, after) {
  const usage = summarizeBenchmarkUsage(wire.map(attempt => attempt.usage ?? {}));
  const delta = key => Number.isFinite(before?.[key]) && Number.isFinite(after?.[key]) &&
    after[key] >= before[key] ? after[key] - before[key] : null;
  const isolated = wire.length > 0 && delta("total_requests") === wire.length &&
    [before, after].every(s => s.active_requests === 0 && s.waiting_requests === 0);
  if (isolated) {
    usage.inputTokens ??= delta("total_prompt_tokens");
    usage.cachedInputTokens ??= delta("total_cached_tokens");
    usage.outputTokens ??= delta("total_completion_tokens");
  }
  if (usage.inputTokens !== null && usage.cachedInputTokens > usage.inputTokens) usage.cachedInputTokens = null;
  usage.uncachedInputTokens = usage.inputTokens !== null && usage.cachedInputTokens !== null
    ? usage.inputTokens - usage.cachedInputTokens : null;
  return { ...usage, isolated };
}

// Compute the union within one lane. Persistence, inference and tool spans
// can overlap. These intervals must never be subtracted from one another.
export function coveredMs(spans) {
  if (spans.some(s => !Number.isFinite(s.at) || !Number.isFinite(s.ms) || s.ms < 0)) return null;
  let end = -Infinity, total = 0;
  for (const { at, ms } of [...spans].sort((a, b) => a.at - b.at)) {
    total += Math.max(0, at + ms - Math.max(at, end));
    end = Math.max(end, at + ms);
  }
  return total;
}

// Request overlap is wall time during which two or more HTTP requests were
// outstanding. It cannot establish simultaneous inference on the device.
export function requestOverlapMs(spans) {
  if (spans.some(s => !Number.isFinite(s.at) || !Number.isFinite(s.ms) || s.ms < 0)) return null;
  const points = spans.flatMap(s => [[s.at, 1], [s.at + s.ms, -1]]).sort((a, b) => a[0] - b[0]);
  let count = 0, total = 0, previous = 0;
  for (const [at, delta] of points) {
    if (count >= 2) total += at - previous;
    count += delta;
    previous = at;
  }
  return total;
}

// The preference, actual scheduling, a delivered report and evidence used
// by the parent are four independent observations. Avoid publishing prompts,
// child findings, workspace paths, job identities or provider arguments.
export function collaborationSummary(aggregate, wire, spans) {
  const events = aggregate?.events ?? [];
  const jobs = aggregate?.subagents ?? [];
  const requests = events.filter(e => e.type === "command.scheduled" && e.command.kind === "request_model")
    .map(e => e.command.payload);
  const completed = events.filter(e => e.type === "subagent.completed");
  const receivers = type => new Set(events.filter(e => e.type === type).map(e => e.jobId));
  const delivered = receivers("subagent.handoff_delivered");
  const applied = receivers("subagent.handoff_applied");
  const capacities = requests.map(r => r.maxActiveSubagents).filter(Number.isFinite);
  // Require one and the same child to complete, report, hand off and be
  // used. A delivered read and an unrelated failed write are not a write.
  const adopted = jobs.filter(job => job.status === "completed" && delivered.has(job.id) && applied.has(job.id) &&
    completed.some(e => e.jobId === job.id && e.status === "completed" && e.report && e.evidence?.length &&
      (job.accessMode !== "write" || e.evidence.some(item => item.kind === "mutation"))));
  return {
    requirement: aggregate?.subagentRequirement ?? null,
    favored: requests.some(r => r.collaborationPreferred),
    offered: wire.some(r => r.tools?.includes("spawn_subagent")),
    maxCapacity: capacities.length ? Math.max(...capacities) : null,
    scheduled: jobs.length,
    completed: jobs.filter(j => j.status === "completed").length,
    writeJobs: jobs.filter(j => j.accessMode === "write").length,
    delivered: jobs.filter(j => delivered.has(j.id)).length,
    applied: jobs.filter(j => applied.has(j.id)).length,
    reported: completed.filter(e => e.report).length,
    adoptedReads: adopted.filter(j => j.accessMode === "read").length,
    adoptedWrites: adopted.filter(j => j.accessMode === "write").length,
    childEvidenceCount: new Set(completed.flatMap(e => e.evidence.map(item => item.id))).size,
    statuses: jobs.map(j => j.status),
    requestOverlapMs: requestOverlapMs(spans),
  };
}

export function verdict(run) {
  if (!run.started) return "unverified";
  if (run.timeout) return "timeout";
  if (run.terminal !== "success" || run.visibleFinals !== 1 || run.scopeOk === false ||
      run.acceptance === false || run.answerAccurate === false) return "incomplete";
  if (run.requiredSubagent) {
    const field = run.requiredSubagent === "write" ? "adoptedWrites" : "adoptedReads";
    if (!(run.collaboration?.[field] > 0)) return "incomplete";
    if (run.answerAccurate !== true) return "unverified";
  }
  return run.scopeOk === true && run.acceptance === true ? "passed" : "unverified";
}

export function compareRuns(baseline, candidate) {
  const conditions = ["task", "sample", "model", "endpoint", "fixtureHash", "promptHash", "profileHash", "oracleHash", "timeoutMs"];
  const mismatch = conditions.filter(k => baseline[k] == null || baseline[k] === "" || baseline[k] !== candidate[k]);
  if (baseline.requiredSubagent !== candidate.requiredSubagent) mismatch.push("requiredSubagent");
  const cacheComparable = [baseline, candidate].every(run => run.usage?.isolated === true &&
    Number.isFinite(run.usage?.uncachedInputTokens) && run.cacheMode === baseline.cacheMode && !!run.cacheMode);
  const bothPassed = [baseline, candidate].every(run => verdict(run) === "passed");
  const delta = (a, b) => !mismatch.length && bothPassed && cacheComparable &&
    Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
  return { task: baseline.task, sample: baseline.sample, mismatch, cacheComparable,
    baseline: verdict(baseline), candidate: verdict(candidate),
    elapsedDeltaMs: delta(baseline.elapsedMs, candidate.elapsedMs),
    uncachedDelta: delta(baseline.usage?.uncachedInputTokens, candidate.usage?.uncachedInputTokens) };
}

// A separate experiment varies just the Composer preference on one build.
// Do not relax the normal old/new version gate or confuse preference with use.
export function compareCollaboration(off, on) {
  if (off.preferSubagents !== false || on.preferSubagents !== true ||
      !off.buildRevision || off.buildRevision !== on.buildRevision ||
      !off.fixedProfileHash || off.fixedProfileHash !== on.fixedProfileHash ||
      !off.profileHash || !on.profileHash || off.profileHash === on.profileHash) {
    throw Error("Use the same build and fixed settings, with collaboration off then on");
  }
  const fixed = run => ({ ...run, profileHash: run.fixedProfileHash });
  return { ...compareRuns(fixed(off), fixed(on)), scheduled: on.collaboration?.scheduled ?? null,
    applied: on.collaboration?.applied ?? null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const collaboration = files[0] === "--collaboration";
  if (collaboration) files.shift();
  if (files.length !== 2) throw new Error("Supply baseline and candidate measurement JSON paths");
  const runs = await Promise.all(files.map(async file => JSON.parse(await readFile(file, "utf8"))));
  const result = collaboration ? compareCollaboration(...runs) : compareRuns(...runs);
  console.log(JSON.stringify(result, null, 2));
  if (result.mismatch.length) process.exitCode = 1;
}
