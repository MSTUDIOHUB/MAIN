import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const policy = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const {
  RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS,
  deriveRuntimeV2ReasoningOnlyTimeoutMs,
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
