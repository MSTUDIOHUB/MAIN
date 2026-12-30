// Report only measurements from explicitly supplied, disposable runs.
// The caller owns the original evidence and independent acceptance checks.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { evaluateRunVerdict, summarizeBenchmarkUsage } from "./coding-agent-benchmark.mjs";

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
  return evaluateRunVerdict(run);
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

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizedUsageMetrics(run) {
  const raw = run?.task?.usage ?? run?.usage ?? run?.runs?.[0]?.task?.usage ?? run?.runs?.[0]?.usage;
  if (!raw || typeof raw !== "object") {
    return {
      inputTokens: null,
      cachedInputTokens: null,
      uncachedInputTokens: null,
      outputTokens: null,
      cacheHitRate: null,
    };
  }
  const inputTokens = finiteOrNull(raw.inputTokens);
  let cachedInputTokens = finiteOrNull(raw.cachedInputTokens);
  if (inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > inputTokens) {
    cachedInputTokens = null;
  }
  const explicitUncached = finiteOrNull(raw.uncachedInputTokens);
  const uncachedInputTokens = explicitUncached !== null
    ? explicitUncached
    : (inputTokens !== null && cachedInputTokens !== null ? Math.max(0, inputTokens - cachedInputTokens) : null);
  const outputTokens = finiteOrNull(raw.outputTokens);
  const explicitRate = finiteOrNull(raw.cacheHitRate);
  const cacheHitRate = explicitRate !== null
    ? explicitRate
    : (inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null ? cachedInputTokens / inputTokens : null);
  return {
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheHitRate,
    ...(typeof raw.isolated === "boolean" ? { isolated: raw.isolated } : {}),
  };
}

function normalizedInterventionMetrics(run) {
  const raw = run?.interventions ?? run?.runs?.[0]?.interventions;
  if (!raw || typeof raw !== "object") return null;
  const approvals = finiteOrNull(raw.approvals) ?? 0;
  const questions = finiteOrNull(raw.questions) ?? 0;
  const planApprovals = finiteOrNull(raw.planApprovals) ?? 0;
  const resumes = finiteOrNull(raw.resumes) ?? 0;
  const total = finiteOrNull(raw.total) ??
    (approvals + questions + planApprovals + Math.max(0, resumes - (approvals + questions)));
  return { total, approvals, questions, planApprovals, resumes };
}

function compareScalarMetric(baselineValue, candidateValue, allowDelta, includePct = true) {
  const baseline = finiteOrNull(baselineValue);
  const candidate = finiteOrNull(candidateValue);
  const delta = allowDelta && baseline !== null && candidate !== null
    ? candidate - baseline
    : null;
  if (!includePct) return { baseline, candidate, delta };
  const deltaPct = delta !== null && baseline > 0
    ? Number(((delta / baseline) * 100).toFixed(2))
    : null;
  return { baseline, candidate, delta, deltaPct };
}

function resolveEvaluationVerdict(run) {
  if (run?.started !== undefined) return verdict(run);
  if (typeof run?.verdict === "string") return run.verdict;
  return verdict(run ?? {});
}

export function compareTaskEvaluations(baseline, candidate) {
  const b = baseline ?? {};
  const c = candidate ?? {};
  const baselineVerdict = resolveEvaluationVerdict(b);
  const candidateVerdict = resolveEvaluationVerdict(c);
  const bothPassed = baselineVerdict === "passed" && candidateVerdict === "passed";

  const bApp = b.application ?? b.runs?.[0]?.application ?? null;
  const cApp = c.application ?? c.runs?.[0]?.application ?? null;
  const crossProduct = Boolean(bApp && cApp && bApp !== cApp);
  const bTimingOrigin = b.timingOrigin ?? b.runs?.[0]?.timingOrigin ?? null;
  const cTimingOrigin = c.timingOrigin ?? c.runs?.[0]?.timingOrigin ?? null;
  const requiredConditions = crossProduct
    ? ["task", "model", "fixtureHash", "promptHash", "timeoutMs"]
    : ["task", "model", "endpoint", "fixtureHash", "promptHash", "profileHash", "oracleHash", "timeoutMs"];
  const optionalConditions = ["sample"];
  const mismatch = [];
  const missingConditions = [];
  const conditionValue = (entry, key) => (key === "task" && entry[key] && typeof entry[key] === "object" ? undefined : entry[key]);
  const isPresent = (value) => value !== undefined && value !== null && value !== "";
  for (const key of requiredConditions) {
    const bVal = conditionValue(b, key);
    const cVal = conditionValue(c, key);
    if (!isPresent(bVal) || !isPresent(cVal)) {
      missingConditions.push(key);
      continue;
    }
    if (bVal !== cVal) {
      mismatch.push(key);
    }
  }
  for (const key of optionalConditions) {
    const bVal = conditionValue(b, key);
    const cVal = conditionValue(c, key);
    if (!isPresent(bVal) && !isPresent(cVal)) continue;
    if (!isPresent(bVal) || !isPresent(cVal) || bVal !== cVal) {
      mismatch.push(key);
    }
  }
  if ((b.requiredSubagent ?? null) !== (c.requiredSubagent ?? null)) {
    mismatch.push("requiredSubagent");
  }
  if (!crossProduct && (bTimingOrigin !== null || cTimingOrigin !== null) &&
      bTimingOrigin !== cTimingOrigin) {
    mismatch.push("timingOrigin");
  }
  const comparable = mismatch.length === 0 && missingConditions.length === 0;

  const bUsage = normalizedUsageMetrics(b);
  const cUsage = normalizedUsageMetrics(c);
  const hasTokenTelemetry = [bUsage, cUsage].every(usage =>
    Number.isFinite(usage.inputTokens) &&
    Number.isFinite(usage.cachedInputTokens) &&
    Number.isFinite(usage.uncachedInputTokens)
  );
  const coverageOk = b.usageCoverage?.cachedComplete !== false && c.usageCoverage?.cachedComplete !== false;
  const isolatedOk = bUsage.isolated === true && cUsage.isolated === true;
  const cacheModeOk = Boolean(b.cacheMode && c.cacheMode && b.cacheMode === c.cacheMode);
  const cacheComparable = hasTokenTelemetry && coverageOk && isolatedOk && cacheModeOk;

  const allowMetricDelta = comparable && bothPassed;
  const allowTokenDelta = comparable && bothPassed && cacheComparable;

  const bInterventions = normalizedInterventionMetrics(b);
  const cInterventions = normalizedInterventionMetrics(c);
  const bRequests = b.totalProviderRequests ?? b.requests?.total ?? b.task?.totalProviderRequests ??
    b.providerRequests ?? b.runs?.[0]?.task?.totalProviderRequests ?? b.runs?.[0]?.providerRequests ?? null;
  const cRequests = c.totalProviderRequests ?? c.requests?.total ?? c.task?.totalProviderRequests ??
    c.providerRequests ?? c.runs?.[0]?.task?.totalProviderRequests ?? c.runs?.[0]?.providerRequests ?? null;
  const bFirstMutation = b.firstMutationMs ?? b.firstMutationElapsedMs ?? b.runs?.[0]?.firstMutationMs ?? null;
  const cFirstMutation = c.firstMutationMs ?? c.firstMutationElapsedMs ?? c.runs?.[0]?.firstMutationMs ?? null;
  const bFirstUseful = b.firstUsefulMs ?? b.runs?.[0]?.firstUsefulMs ?? null;
  const cFirstUseful = c.firstUsefulMs ?? c.runs?.[0]?.firstUsefulMs ?? null;

  return {
    baselineLabel: b.label ?? bApp ?? "baseline",
    candidateLabel: c.label ?? cApp ?? "candidate",
    task: conditionValue(b, "task") ?? conditionValue(c, "task") ?? null,
    sample: b.sample ?? c.sample ?? null,
    baselineResultKind: b.resultKind ?? b.terminalResultKind ?? b.terminal ?? null,
    candidateResultKind: c.resultKind ?? c.terminalResultKind ?? c.terminal ?? null,
    baselineTimingOrigin: bTimingOrigin,
    candidateTimingOrigin: cTimingOrigin,
    mismatch,
    missingConditions,
    comparable,
    cacheComparable,
    baselineVerdict,
    candidateVerdict,
    bothPassed,
    elapsedMs: compareScalarMetric(b.elapsedMs, c.elapsedMs, allowMetricDelta),
    firstUsefulMs: compareScalarMetric(bFirstUseful, cFirstUseful, allowMetricDelta),
    firstMutationMs: compareScalarMetric(bFirstMutation, cFirstMutation, allowMetricDelta),
    interventions: {
      baseline: bInterventions?.total ?? null,
      candidate: cInterventions?.total ?? null,
      delta: allowMetricDelta && bInterventions && cInterventions
        ? cInterventions.total - bInterventions.total
        : null,
      approvals: compareScalarMetric(bInterventions?.approvals, cInterventions?.approvals, allowMetricDelta, false),
      questions: compareScalarMetric(bInterventions?.questions, cInterventions?.questions, allowMetricDelta, false),
      planApprovals: compareScalarMetric(bInterventions?.planApprovals, cInterventions?.planApprovals, allowMetricDelta, false),
      resumes: compareScalarMetric(bInterventions?.resumes, cInterventions?.resumes, allowMetricDelta, false),
    },
    totalProviderRequests: compareScalarMetric(bRequests, cRequests, allowMetricDelta),
    usage: {
      inputTokens: compareScalarMetric(bUsage.inputTokens, cUsage.inputTokens, allowTokenDelta),
      cachedInputTokens: compareScalarMetric(bUsage.cachedInputTokens, cUsage.cachedInputTokens, allowTokenDelta),
      uncachedInputTokens: compareScalarMetric(bUsage.uncachedInputTokens, cUsage.uncachedInputTokens, allowTokenDelta),
      outputTokens: compareScalarMetric(bUsage.outputTokens, cUsage.outputTokens, allowTokenDelta),
      cacheHitRate: compareScalarMetric(bUsage.cacheHitRate, cUsage.cacheHitRate, allowTokenDelta, false),
    },
  };
}

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|");
}

function formatNumberCell(value, unit = "") {
  if (!Number.isFinite(value)) return "n/a";
  return unit ? `${value} ${unit}` : String(value);
}

function formatDeltaCell(value, unit = "") {
  if (!Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : "";
  return unit ? `${sign}${value} ${unit}` : `${sign}${value}`;
}

function formatPctCell(value) {
  if (!Number.isFinite(value)) return "-";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value}%`;
}

function formatRateCell(rate) {
  if (!Number.isFinite(rate)) return "n/a";
  return `${(rate * 100).toFixed(1)}%`;
}

function formatRateDeltaCell(delta) {
  if (!Number.isFinite(delta)) return "n/a";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${(delta * 100).toFixed(1)}pp`;
}

export function formatTaskComparisonMarkdown(comparison) {
  const c = comparison ?? {};
  const baseLabel = escapeCell(c.baselineLabel ?? "baseline");
  const candLabel = escapeCell(c.candidateLabel ?? "candidate");
  const titleSuffix = c.task != null
    ? ` (${escapeCell(c.task)}${c.sample != null ? ` #${escapeCell(c.sample)}` : ""})`
    : "";
  const lines = [
    `## Task Comparison${titleSuffix}: ${baseLabel} vs ${candLabel}`,
    "",
    `- **Verdicts**: ${baseLabel}=\`${c.baselineVerdict ?? "unverified"}\`, ${candLabel}=\`${c.candidateVerdict ?? "unverified"}\` (bothPassed: \`${Boolean(c.bothPassed)}\`)`,
    `- **Comparable**: \`${Boolean(c.comparable)}\`${c.mismatch?.length ? ` (mismatch: \`${c.mismatch.join("`, `")}\`)` : ""}${c.missingConditions?.length ? ` (missing: \`${c.missingConditions.join("`, `")}\`)` : ""} | **Cache Comparable**: \`${Boolean(c.cacheComparable)}\``,
    "",
    `| Metric | ${baseLabel} | ${candLabel} | Delta | Delta % |`,
    "| --- | ---: | ---: | ---: | ---: |",
    `| Verdict | ${escapeCell(c.baselineVerdict ?? "unverified")} | ${escapeCell(c.candidateVerdict ?? "unverified")} | - | - |`,
    `| Elapsed Time | ${formatNumberCell(c.elapsedMs?.baseline, "ms")} | ${formatNumberCell(c.elapsedMs?.candidate, "ms")} | ${formatDeltaCell(c.elapsedMs?.delta, "ms")} | ${formatPctCell(c.elapsedMs?.deltaPct)} |`,
    `| First Useful | ${formatNumberCell(c.firstUsefulMs?.baseline, "ms")} | ${formatNumberCell(c.firstUsefulMs?.candidate, "ms")} | ${formatDeltaCell(c.firstUsefulMs?.delta, "ms")} | ${formatPctCell(c.firstUsefulMs?.deltaPct)} |`,
    `| First Mutation | ${formatNumberCell(c.firstMutationMs?.baseline, "ms")} | ${formatNumberCell(c.firstMutationMs?.candidate, "ms")} | ${formatDeltaCell(c.firstMutationMs?.delta, "ms")} | ${formatPctCell(c.firstMutationMs?.deltaPct)} |`,
    `| Interventions | ${formatNumberCell(c.interventions?.baseline)} | ${formatNumberCell(c.interventions?.candidate)} | ${formatDeltaCell(c.interventions?.delta)} | - |`,
    `| Provider Requests | ${formatNumberCell(c.totalProviderRequests?.baseline)} | ${formatNumberCell(c.totalProviderRequests?.candidate)} | ${formatDeltaCell(c.totalProviderRequests?.delta)} | ${formatPctCell(c.totalProviderRequests?.deltaPct)} |`,
    `| Input Tokens | ${formatNumberCell(c.usage?.inputTokens?.baseline)} | ${formatNumberCell(c.usage?.inputTokens?.candidate)} | ${formatDeltaCell(c.usage?.inputTokens?.delta)} | ${formatPctCell(c.usage?.inputTokens?.deltaPct)} |`,
    `| Cached Input Tokens | ${formatNumberCell(c.usage?.cachedInputTokens?.baseline)} | ${formatNumberCell(c.usage?.cachedInputTokens?.candidate)} | ${formatDeltaCell(c.usage?.cachedInputTokens?.delta)} | ${formatPctCell(c.usage?.cachedInputTokens?.deltaPct)} |`,
    `| Uncached Input Tokens | ${formatNumberCell(c.usage?.uncachedInputTokens?.baseline)} | ${formatNumberCell(c.usage?.uncachedInputTokens?.candidate)} | ${formatDeltaCell(c.usage?.uncachedInputTokens?.delta)} | ${formatPctCell(c.usage?.uncachedInputTokens?.deltaPct)} |`,
    `| Output Tokens | ${formatNumberCell(c.usage?.outputTokens?.baseline)} | ${formatNumberCell(c.usage?.outputTokens?.candidate)} | ${formatDeltaCell(c.usage?.outputTokens?.delta)} | ${formatPctCell(c.usage?.outputTokens?.deltaPct)} |`,
    `| Cache Hit Rate | ${formatRateCell(c.usage?.cacheHitRate?.baseline)} | ${formatRateCell(c.usage?.cacheHitRate?.candidate)} | ${formatRateDeltaCell(c.usage?.cacheHitRate?.delta)} | - |`,
  ];
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let collaboration = false;
  let taskMode = false;
  let markdown = false;
  const files = [];
  for (const arg of args) {
    if (arg === "--collaboration") collaboration = true;
    else if (arg === "--task") taskMode = true;
    else if (arg === "--markdown") markdown = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else files.push(arg);
  }
  if (collaboration && taskMode) throw new Error("--task and --collaboration cannot be combined");
  if (markdown && !taskMode) throw new Error("--markdown is only supported with --task");
  if (files.length !== 2) throw new Error("Supply baseline and candidate measurement JSON paths");
  const runs = await Promise.all(files.map(async file => JSON.parse(await readFile(file, "utf8"))));
  const result = taskMode
    ? compareTaskEvaluations(...runs)
    : collaboration
      ? compareCollaboration(...runs)
      : compareRuns(...runs);
  console.log(taskMode && markdown ? formatTaskComparisonMarkdown(result) : JSON.stringify(result, null, 2));
  if (taskMode ? !result.comparable : result.mismatch.length) process.exitCode = 1;
}
