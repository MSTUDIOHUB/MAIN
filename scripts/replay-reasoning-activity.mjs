// node scripts/replay-reasoning-activity.mjs --run RUN_ID [--log FILE]
// Read-only replay of local main-lane requests. No provider, database or raw text is needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createTsModuleLoader } from "../tests/node/tsModuleLoader.mjs";
import { parseAgentRuntimeLog } from "./analyze-agent-runtime-log.mjs";
import { analyzeProviderContextAudit } from "./provider-context-audit.mjs";

const load = createTsModuleLoader();
const { deriveStreamSettings } = load("src/lib/providerLaneSettings.ts");
const { adaptiveReasoningPolicy, deriveRuntimeV2ReasoningOnlyTimeoutMs } = load("src/store/runtimeV2/adaptiveReasoning.ts");
const { createReasoningOnlyTimer } = load("src/lib/streaming.ts");
const { createRuntimeV2WireCallbacks } = load("src/store/runtimeV2/executionProviderStream.ts");
const { beginCapsuleModelActivity, getCapsuleLiveActivitySnapshot } = load("src/lib/capsuleLiveActivity.ts");

function simulate(effort, input, gapMs) {
  const config = { activeProfile: "local", local: { provider: "OMLX",
    reasoningMode: effort === "auto" ? "auto" : "on", reasoningEffort: effort } };
  const policy = adaptiveReasoningPolicy(config, deriveStreamSettings(config));
  assert.ok(policy.enabled, `Missing ${effort} timeout`);
  const budgetMs = deriveRuntimeV2ReasoningOnlyTimeoutMs({ ...input, effort: policy.effort,
    reserveRetry: policy.manual, isLocal: true, activeLaneRequests: 1 });
  let now = 0, fired = false;
  const timer = createReasoningOnlyTimer(budgetMs, () => { fired = true; }, {
    now: () => now, bufferedToolTimeoutMs: 600_000,
  });
  const observe = reasoningChars => timer.observe({ reasoningChars, visibleChars: 0, toolCalls: [], finished: false });
  try {
    observe(1);
    now = Math.max(0, gapMs - 1);
    observe(2); // Hypothetical new reasoning immediately before the first text or tool.
    return { budgetMs, wouldTimeoutIfStillGrowing: fired };
  } finally { timer.clear(); }
}

// The trace stores a final count only. Inject one count into the normal main-lane callback,
// checking that the clock starts on this update and the activity belongs to this command.
function checkCapsule(owner, { commandKey, firstTextMs, firstToolMs }, reasoningChars) {
  const activity = beginCapsuleModelActivity(owner, commandKey, new AbortController().signal);
  try {
    const wire = createRuntimeV2WireCallbacks({ activity, localReasoning: true, showLocalReasoningDetails: () => false,
      lane: { markFirstToken() {} }, logRequestTiming() {}, appendStreamedText() {} })("initial");
    const receive = wire.onRequestDispatched();
    receive();
    const current = () => getCapsuleLiveActivitySnapshot().find(a => a.run === owner && a.commandKey === commandKey);
    const before = Date.now();
    wire.onOutputCounts({ reasoningChars, answerChars: 0 });
    const { reasoning, publicCommentary } = current();
    assert.equal(reasoning?.chars, reasoningChars);
    assert.ok(reasoning.startedAt >= before && reasoning.startedAt <= Date.now());
    assert.ok(!publicCommentary);
    if (firstToolMs != null && firstToolMs <= (firstTextMs ?? Infinity)) wire.onToolStarted();
    else if (firstTextMs != null) wire.onOutputCounts({ reasoningChars, answerChars: 1 });
    else return;
    assert.ok(current().reasoning.finishedAt >= reasoning.startedAt);
  } finally { activity.finish(); }
}

export function replayReasoningActivity(text, runId) {
  const rows = parseAgentRuntimeLog(text).filter(r => r.payload.runId === runId);
  const turns = new Set(rows.map(r => r.payload.turnId).filter(Boolean));
  assert.equal(turns.size, 1, "Expected one Turn matching --run");
  const owner = { turnId: [...turns][0], runId, parentRunId: null, sessionKey: "replay", sessionEpoch: "1", attemptId: "1" };
  const steps = analyzeProviderContextAudit(rows).get(runId)?.steps.filter(s => s.lane === "main") ?? [];
  const prepared = new Map(), shapes = new Map(), dispatches = new Map();
  let contextLimit;
  for (const { event, payload: p } of rows) {
    if (event === "store.runtime_v2_context_budget_resolved")
      contextLimit = p.profile === "local" ? p.contextLimit : undefined;
    if (event === "store.runtime_v2_context_budget_refreshed" && contextLimit)
      contextLimit = p.contextLimit;
    if (event === "store.runtime_v2_context_prepared" && ["execute", "validate", "analyze"].includes(p.mode))
      prepared.set(p.commandKey, { estimatedInputTokens: p.estimatedInputTokens, contextLimit, readPressure: p.repeatedReads });
    if (event === "store.runtime_v2_provider_wire_shape") shapes.set(p.commandKey, p);
  }
  for (const s of steps) dispatches.set(s.commandKey, (dispatches.get(s.commandKey) ?? 0) + 1);
  const observed = [], estimates = [];
  for (const s of steps) {
    const input = prepared.get(s.commandKey);
    const shape = shapes.get(s.commandKey);
    // Wire shapes describe logical commands. Avoid attaching a retry's count to its first attempt.
    if (!s.commandKey || dispatches.get(s.commandKey) !== 1 || s.attempt !== "initial" || !s.settled ||
        s.outcome !== "returned" || !s.toolCount || !input?.contextLimit || !Number.isFinite(input.estimatedInputTokens) ||
        shape?.reasoningFallbackApplied || !Number.isSafeInteger(shape?.reasoningChars) || shape.reasoningChars < 1 ||
        s.firstModelMs == null) continue;
    const { step, firstModelMs, firstTextMs, firstToolMs, elapsedMs, reasoningBudgetMs } = s;
    const { reasoningChars } = shape;
    checkCapsule(owner, s, reasoningChars);
    observed.push({ step, firstModelMs, firstTextMs, firstToolMs, elapsedMs, reasoningChars, reasoningBudgetMs });
    const gapMs = Math.min(firstTextMs ?? Infinity, firstToolMs ?? Infinity) - firstModelMs;
    if (Number.isFinite(gapMs) && gapMs > 0 && reasoningChars > 1)
      estimates.push({ step, gapMs, auto: simulate("auto", input, gapMs), xhigh: simulate("xhigh", input, gapMs) });
  }
  assert.ok(observed.length, "No unambiguous, settled local main-lane reasoning samples");
  return {
    runId, mainDispatches: steps.length, observed,
    simulated: {
      capsuleCountsChecked: observed.length,
      autoOverBudget: estimates.filter(e => e.auto.wouldTimeoutIfStillGrowing).length,
      xhighOverBudget: estimates.filter(e => e.xhigh.wouldTimeoutIfStillGrowing).length,
      assumptions: "Single local oMLX lane, logged read pressure, no deadline. Final counts injected once. Logs cannot distinguish buffered tool silence from ongoing reasoning or predict actual retries.",
      estimates,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: { run, log } } = parseArgs({ options: {
    run: { type: "string" }, log: { type: "string", default: join(homedir(), "Library/Logs/com.localagent.ide/main-debug.log") },
  } });
  if (!run) throw Error("Specify --run RUN_ID and optionally --log FILE");
  console.log(JSON.stringify(replayReasoningActivity(readFileSync(log, "utf8"), run), null, 2));
}
