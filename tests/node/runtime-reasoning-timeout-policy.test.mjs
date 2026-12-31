import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({
  "@tauri-apps/api/core": {
    invoke: async () => {
      throw new Error("unexpected invoke");
    },
  },
  "@tauri-apps/api/event": {
    listen: async () => () => {},
  },
});
const policy = load("src/store/runtime/executionProviderRequestPolicy.ts");
const { resolveLocalBufferedToolTimeouts } = load("src/store/runtime/adaptiveReasoning.ts");
const { createReasoningOnlyTimer } = load("src/lib/streaming.ts");
const {
  RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS,
  deriveRuntimeV2ReasoningOnlyTimeoutMs,
  stalledReasoningCharLimit,
} = policy;

test("cloud requests stay at base timeout regardless of contention or context ratio", () => {
  assert.equal(RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS, 60_000);
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: false,
      activeLaneRequests: 1,
      estimatedInputTokens: 0,
      contextLimit: 128_000,
    }),
    60_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: false,
      activeLaneRequests: 6,
      estimatedInputTokens: 128_000,
      contextLimit: 128_000,
    }),
    60_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      baseTimeoutMs: 45_000,
      isLocal: false,
      activeLaneRequests: 4,
      estimatedInputTokens: 100_000,
      contextLimit: 100_000,
    }),
    45_000,
  );
});

test("local requests scale with active lane contention across 1, 2, 3, and capped overlapping requests", () => {
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({ isLocal: true, activeLaneRequests: 1 }),
    60_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({ isLocal: true, activeLaneRequests: 2 }),
    90_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({ isLocal: true, activeLaneRequests: 3 }),
    120_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({ isLocal: true, activeLaneRequests: 4 }),
    150_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({ isLocal: true, activeLaneRequests: 8 }),
    150_000,
  );
});

test("local requests scale smoothly with context ratio and ignore invalid context limits", () => {
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 16_384,
      contextLimit: 131_072,
    }),
    65_625,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 65_536,
      contextLimit: 131_072,
    }),
    82_500,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 131_072,
      contextLimit: 131_072,
    }),
    105_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 50_000,
      contextLimit: null,
    }),
    60_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 50_000,
      contextLimit: 0,
    }),
    60_000,
  );
  // Overflowing tokens clamp ratio at 1.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 1,
      estimatedInputTokens: 500_000,
      contextLimit: 100_000,
    }),
    105_000,
  );
});

test("local timeout caps combined contention and context scaling at 3x base", () => {
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 3,
      estimatedInputTokens: 131_072,
      contextLimit: 131_072,
    }),
    180_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      baseTimeoutMs: 40_000,
      isLocal: true,
      activeLaneRequests: 5,
      estimatedInputTokens: 131_072,
      contextLimit: 131_072,
    }),
    120_000,
  );
});

test("remaining deadline bounds derived timeout for cloud and local including sub-1000ms deadlines", () => {
  // Local derived 90s capped by 80% of 100s = 80s.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 2,
      remainingDeadlineMs: 100_000,
    }),
    80_000,
  );
  // Local derived 90s unaffected when 80% of deadline exceeds 90s.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 2,
      remainingDeadlineMs: 150_000,
    }),
    90_000,
  );
  // Cloud base 60s capped by 80% of 50s = 40s.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: false,
      remainingDeadlineMs: 50_000,
    }),
    40_000,
  );
  // Sub-1000ms deadlines floor directly to >= 1ms.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: true,
      activeLaneRequests: 3,
      remainingDeadlineMs: 750.9,
    }),
    750,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: false,
      remainingDeadlineMs: 0.4,
    }),
    1,
  );
  // Deadlines just above 1000ms never collapse below 1000ms.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      isLocal: false,
      remainingDeadlineMs: 1_100,
    }),
    1_000,
  );
  // Invalid baseTimeoutMs falls back to RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS.
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      baseTimeoutMs: Number.NaN,
      isLocal: false,
    }),
    60_000,
  );
  assert.equal(
    deriveRuntimeV2ReasoningOnlyTimeoutMs({
      baseTimeoutMs: -5,
      isLocal: true,
      activeLaneRequests: 2,
    }),
    90_000,
  );
});

test("a buffered tool can arrive after the reasoning budget, without exempting ongoing reasoning or a stalled stream", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const progress = { reasoningChars: 17, visibleChars: 0, toolCalls: [], finished: false };
  for (const next of ["tool", "text", "continued reasoning", "stall", "cancel"]) {
    let count = 0;
    const timer = createReasoningOnlyTimer(100, () => count++, { bufferedToolTimeoutMs: 600 });
    timer.observe(progress);
    t.mock.timers.tick(150);
    timer.observe({ ...progress, toolCalls: [{ name: "", arguments: "" }] });
    assert.equal(count, 0, "a quiet interval is not evidence of continued reasoning");
    if (next === "tool") timer.observe({ ...progress, toolCalls: [{ name: "write_file", arguments: "{}" }] });
    if (next === "text") timer.observe({ ...progress, visibleChars: 1 });
    if (next === "cancel") timer.clear();
    if (next === "continued reasoning") {
      timer.observe({ ...progress, reasoningChars: 18 });
      assert.equal(count, 1);
    }
    t.mock.timers.tick(450);
    assert.equal(count, Number(next === "stall" || next === "continued reasoning"), next);
    timer.clear();
  }
});

test("createReasoningOnlyTimer fires at expected time under constant timeout", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let firedCount = 0;
  let firedAt = null;
  const timer = createReasoningOnlyTimer(100, () => {
    firedCount += 1;
    firedAt = Date.now();
  });
  t.after(() => timer.clear());

  timer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(40);
  timer.observe({ reasoningChars: 25, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(59);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(1);
  assert.equal(firedCount, 1);
  assert.equal(firedAt, 1_100);

  // Subsequent observations or ticks must not double-fire.
  timer.observe({ reasoningChars: 40, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(200);
  assert.equal(firedCount, 1);
});

test("createReasoningOnlyTimer smoothly extends budget on mid-stream concurrency increase without firing at stale solo mark", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let budgetMs = 100;
  let firedCount = 0;
  let firedAt = null;
  const timer = createReasoningOnlyTimer(
    100,
    () => {
      firedCount += 1;
      firedAt = Date.now();
    },
    { resolveTimeoutMs: () => budgetMs },
  );
  t.after(() => timer.clear());

  timer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(40);
  // 40 / 100 = 0.40 consumed while solo.
  timer.observe({ reasoningChars: 20, visibleChars: 0, toolCalls: [], finished: false });

  t.mock.timers.tick(10);
  // Sibling joins: budget jumps 100 -> 250; 10 / 250 = 0.04 -> 0.44 consumed, 0.56 * 250 = 140ms remaining (fires at 1190).
  budgetMs = 250;
  timer.observe({ reasoningChars: 30, visibleChars: 0, toolCalls: [], finished: false });

  // Stale solo deadline (t=100) must not fire.
  t.mock.timers.tick(50);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(89);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(1);
  assert.equal(firedCount, 1);
  assert.equal(firedAt, 1_190);
});

test("createReasoningOnlyTimer reconciles and reschedules during a quiet stall when concurrency spikes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let budgetMs = 100;
  let firedCount = 0;
  let firedAt = null;
  const timer = createReasoningOnlyTimer(
    100,
    () => {
      firedCount += 1;
      firedAt = Date.now();
    },
    { resolveTimeoutMs: () => budgetMs },
  );
  t.after(() => timer.clear());

  timer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  // Concurrency spikes while stream emits no further chunks.
  t.mock.timers.tick(40);
  budgetMs = 250;

  // Original 100ms timer wakes at t=100, charges 100/250 = 0.40, reschedules for 150ms (t=250).
  t.mock.timers.tick(60);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(149);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(1);
  assert.equal(firedCount, 1);
  assert.equal(firedAt, 1_250);
});

test("createReasoningOnlyTimer preserves remaining normalized budget fraction when contention drops back to solo", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let budgetMs = 250;
  let firedCount = 0;
  let firedAt = null;
  const timer = createReasoningOnlyTimer(
    250,
    () => {
      firedCount += 1;
      firedAt = Date.now();
    },
    { resolveTimeoutMs: () => budgetMs },
  );
  t.after(() => timer.clear());

  timer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  // Spend 150ms under contention (150/250 = 0.60 consumed, exceeding the 100ms solo budget).
  t.mock.timers.tick(150);
  budgetMs = 100;
  timer.observe({ reasoningChars: 35, visibleChars: 0, toolCalls: [], finished: false });

  // Must not fire immediately when siblings finish; remaining 0.40 * 100 = 40ms (fires at 1190).
  assert.equal(firedCount, 0);

  t.mock.timers.tick(39);
  assert.equal(firedCount, 0);

  t.mock.timers.tick(1);
  assert.equal(firedCount, 1);
  assert.equal(firedAt, 1_190);
});

test("createReasoningOnlyTimer clears cleanly on visible output, tool call progress, or finish", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });

  // Visible text clears timer.
  let visibleFired = 0;
  const visibleTimer = createReasoningOnlyTimer(100, () => {
    visibleFired += 1;
  });
  t.after(() => visibleTimer.clear());
  visibleTimer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(50);
  visibleTimer.observe({ reasoningChars: 20, visibleChars: 1, toolCalls: [], finished: false });
  t.mock.timers.tick(300);
  assert.equal(visibleFired, 0);

  // Tool call name or arguments progress clears timer; whitespace-only placeholder does not.
  let toolFired = 0;
  const toolTimer = createReasoningOnlyTimer(100, () => {
    toolFired += 1;
  });
  t.after(() => toolTimer.clear());
  toolTimer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(40);
  toolTimer.observe({
    reasoningChars: 15,
    visibleChars: 0,
    toolCalls: [{ id: "tc-blank", name: "  ", arguments: " " }],
    finished: false,
  });
  t.mock.timers.tick(30);
  toolTimer.observe({
    reasoningChars: 20,
    visibleChars: 0,
    toolCalls: [{ id: "tc-1", name: "read_file", arguments: "" }],
    finished: false,
  });
  t.mock.timers.tick(300);
  assert.equal(toolFired, 0);

  // Tool call arguments delta alone clears timer.
  let argFired = 0;
  const argTimer = createReasoningOnlyTimer(100, () => {
    argFired += 1;
  });
  t.after(() => argTimer.clear());
  argTimer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(50);
  argTimer.observe({
    reasoningChars: 15,
    visibleChars: 0,
    toolCalls: [{ id: "tc-2", name: "", arguments: "{\"path\":" }],
    finished: false,
  });
  t.mock.timers.tick(300);
  assert.equal(argFired, 0);

  // Finished stream clears timer.
  let finishedFired = 0;
  const finishedTimer = createReasoningOnlyTimer(100, () => {
    finishedFired += 1;
  });
  t.after(() => finishedTimer.clear());
  finishedTimer.observe({ reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false });
  t.mock.timers.tick(50);
  finishedTimer.observe({ reasoningChars: 15, visibleChars: 0, toolCalls: [], finished: true });
  t.mock.timers.tick(300);
  assert.equal(finishedFired, 0);
});

test("stalledReasoningCharLimit bounds repeated non-novel and repeated-rejection stalls without guarding first-time or debugging reasoning", () => {
  for (const reason of ["non_novel_evidence", "repeated_action_rejected"]) {
    for (const stage of ["reframe", "alternative"]) {
      const pressure = { schemaVersion: "runtime-v2-provider-recovery.v1", reason, occurrence: stage === "reframe" ? 2 : 3, stage };
      assert.equal(stalledReasoningCharLimit(pressure, 8_192, true), 16_384, `${reason}:${stage}`);
      assert.equal(stalledReasoningCharLimit(pressure, 8_192, false), null, `${reason}:${stage}:non-local`);
      assert.equal(stalledReasoningCharLimit(pressure, 0, true), null, `${reason}:${stage}:zero`);
      assert.equal(stalledReasoningCharLimit(pressure, Number.NaN, true), null, `${reason}:${stage}:nan`);
      assert.equal(
        stalledReasoningCharLimit(pressure, 80_000, true),
        RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
        `${reason}:${stage}:cap`,
      );
    }
    const reconsider = { schemaVersion: "runtime-v2-provider-recovery.v1", reason, occurrence: 1, stage: "reconsider" };
    assert.equal(stalledReasoningCharLimit(reconsider, 8_192, true), null, `${reason}:reconsider`);
  }

  // First-time reasoning and active failure debugging stay unguarded.
  assert.equal(stalledReasoningCharLimit(null, 8_192, true), null);
  for (const reason of ["tool_execution_failed", "empty_response", "output_truncated"]) {
    for (const stage of ["reconsider", "reframe", "alternative"]) {
      assert.equal(
        stalledReasoningCharLimit(
          { schemaVersion: "runtime-v2-provider-recovery.v1", reason, occurrence: 3, stage },
          8_192,
          true,
        ),
        null,
        `${reason}:${stage}`,
      );
    }
  }
});

test("createReasoningOnlyTimer enforces bufferedToolSilenceTimeoutMs while respecting reasoning_budget and total deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const base = { reasoningChars: 10, visibleChars: 0, toolCalls: [], finished: false };

  // 1) Reasoning stops and goes silent -> fires buffered_tool_silence before bufferedToolTimeoutMs.
  const silenceReasons = [];
  const silenceTimer = createReasoningOnlyTimer(200, (r) => silenceReasons.push(r), {
    bufferedToolTimeoutMs: 600,
    bufferedToolSilenceTimeoutMs: 120,
  });
  silenceTimer.observe(base);
  t.mock.timers.tick(50);
  silenceTimer.observe({ ...base, reasoningChars: 20 });
  t.mock.timers.tick(119);
  assert.deepEqual(silenceReasons, []);
  t.mock.timers.tick(1);
  assert.deepEqual(silenceReasons, ["buffered_tool_silence"]);
  silenceTimer.clear();

  // 2) Continuous reasoning exhausts reasoningOnlyTimeoutMs -> fires reasoning_budget.
  const budgetReasons = [];
  const budgetTimer = createReasoningOnlyTimer(100, (r) => budgetReasons.push(r), {
    bufferedToolTimeoutMs: 600,
    bufferedToolSilenceTimeoutMs: 120,
  });
  budgetTimer.observe(base);
  t.mock.timers.tick(60);
  budgetTimer.observe({ ...base, reasoningChars: 25 });
  t.mock.timers.tick(45);
  budgetTimer.observe({ ...base, reasoningChars: 40 });
  assert.deepEqual(budgetReasons, ["reasoning_budget"]);
  budgetTimer.clear();

  // 3) Buffered tool arrives before silence timeout -> clears cleanly.
  const toolReasons = [];
  const toolTimer = createReasoningOnlyTimer(200, (r) => toolReasons.push(r), {
    bufferedToolTimeoutMs: 600,
    bufferedToolSilenceTimeoutMs: 120,
  });
  toolTimer.observe(base);
  t.mock.timers.tick(80);
  toolTimer.observe({ ...base, toolCalls: [{ id: "tc-1", name: "run_command", arguments: "{}" }] });
  t.mock.timers.tick(600);
  assert.deepEqual(toolReasons, []);
  toolTimer.clear();

  // 4) Total bufferedToolTimeoutMs caps cumulative wait even when reasoning keeps resetting silence window.
  const capReasons = [];
  const capTimer = createReasoningOnlyTimer(10_000, (r) => capReasons.push(r), {
    bufferedToolTimeoutMs: 250,
    bufferedToolSilenceTimeoutMs: 120,
  });
  capTimer.observe(base);
  t.mock.timers.tick(100);
  capTimer.observe({ ...base, reasoningChars: 20 });
  t.mock.timers.tick(100);
  capTimer.observe({ ...base, reasoningChars: 30 });
  t.mock.timers.tick(49);
  assert.deepEqual(capReasons, []);
  t.mock.timers.tick(1);
  assert.deepEqual(capReasons, ["reasoning_budget"]);
  capTimer.clear();
});

test("resolveLocalBufferedToolTimeouts scales with throughput, concurrency, role, and remaining deadline", () => {
  const defaultMain = resolveLocalBufferedToolTimeouts({ reasoningOnlyTimeoutMs: 150_000 });
  assert.deepEqual(defaultMain, { bufferedToolSilenceTimeoutMs: 102_400, bufferedToolTimeoutMs: 252_400 });

  const fastMain = resolveLocalBufferedToolTimeouts({
    reasoningOnlyTimeoutMs: 150_000,
    observedDecodeTokensPerSec: 300,
  });
  assert.equal(fastMain.bufferedToolSilenceTimeoutMs, 45_000);
  assert.equal(fastMain.bufferedToolTimeoutMs, 195_000);

  const slowConcurrent = resolveLocalBufferedToolTimeouts({
    reasoningOnlyTimeoutMs: 150_000,
    observedDecodeTokensPerSec: 60,
    activeLaneRequests: 2,
  });
  assert.equal(slowConcurrent.bufferedToolSilenceTimeoutMs, 150_000);
  assert.equal(slowConcurrent.bufferedToolTimeoutMs, 300_000);

  const subagent = resolveLocalBufferedToolTimeouts({
    reasoningOnlyTimeoutMs: 90_000,
    observedDecodeTokensPerSec: 300,
    isSubagent: true,
  });
  assert.equal(subagent.bufferedToolSilenceTimeoutMs, 35_000);
  assert.equal(subagent.bufferedToolTimeoutMs, 125_000);

  const subagentCapped = resolveLocalBufferedToolTimeouts({
    reasoningOnlyTimeoutMs: 90_000,
    observedDecodeTokensPerSec: 10,
    isSubagent: true,
  });
  assert.equal(subagentCapped.bufferedToolSilenceTimeoutMs, 120_000);
  assert.equal(subagentCapped.bufferedToolTimeoutMs, 210_000);

  const deadlineBound = resolveLocalBufferedToolTimeouts({
    reasoningOnlyTimeoutMs: 240_000,
    observedDecodeTokensPerSec: 60,
    remainingDeadlineMs: 40_000,
  });
  assert.deepEqual(deadlineBound, { bufferedToolTimeoutMs: 40_000, bufferedToolSilenceTimeoutMs: 40_000 });
});
