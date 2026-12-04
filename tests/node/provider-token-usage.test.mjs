import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const modules = new Map();
function load(file) {
  const absolute = path.resolve(file);
  if (modules.has(absolute)) return modules.get(absolute).exports;
  const module = { exports: {} };
  modules.set(absolute, module);
  const require = createRequire(absolute);
  const code = ts.transpileModule(fs.readFileSync(absolute, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: absolute,
  }).outputText;
  new Function("exports", "module", "require", code)(module.exports, module, (name) => {
    if (name.startsWith("@tauri-apps/api/")) return {};
    if (!name.startsWith(".")) return require(name);
    const resolved = path.resolve(path.dirname(absolute), name + ".ts");
    return load(resolved);
  });
  return module.exports;
}

const { beginProviderUsageAttempt, getLiveTurnProviderUsage, subscribeTurnProviderUsage, summarizeTurnProviderUsage } = load("src/lib/providerTokenUsage.ts");
const { extractProviderTokenUsage } = load("src/lib/streaming.ts");
const { createAnthropicStreamProcessor } = load("src/lib/cloudProtocol.ts");

test("usage counts parallel requests once and keeps missing receipts and other Turns separate", () => {
  const owner = { sessionKey: "project:17", turnId: "turn-usage" };
  const parent = beginProviderUsageAttempt(owner);
  const child = beginProviderUsageAttempt(owner);
  const canceled = beginProviderUsageAttempt(owner);
  assert.equal(getLiveTurnProviderUsage(owner).pending, 3);
  child({ inputTokens: 70, outputTokens: 18, totalTokens: 88 });
  parent({ inputTokens: 1000, outputTokens: 25, totalTokens: 1025, cachedInputTokens: 800 });
  parent({ inputTokens: 1000, outputTokens: 25, totalTokens: 1025, cachedInputTokens: 800 });
  canceled();
  const { startedAt, ...usage } = getLiveTurnProviderUsage(owner);
  assert.ok(startedAt > 0);
  assert.deepEqual(usage, { pending: 0, unreported: 1, reported: 2, inputTokens: 1070,
    outputTokens: 43, totalTokens: 1113, cachedInputTokens: 800, cacheReports: 1 });
  assert.equal(getLiveTurnProviderUsage({ ...owner, sessionKey: "project:18" }), undefined);
  assert.equal(getLiveTurnProviderUsage({ ...owner, turnId: "next-turn" }), undefined);
});

test("restored provider responses add earlier usage without duplicating the live requests", () => {
  const owner = { sessionKey: "project:17", turnId: "restored-usage" };
  const earlier = { inputTokens: 100, outputTokens: 17, totalTokens: 117 };
  const latest = { inputTokens: 1000, outputTokens: 25, totalTokens: 1025, cachedInputTokens: 0 };
  beginProviderUsageAttempt(owner)(latest);
  const live = getLiveTurnProviderUsage(owner);
  const checkpoint = { owner, events: [
    { type: "provider.responded", at: live.startedAt - 1, result: { usage: earlier } },
    { type: "provider.responded", at: live.startedAt, result: { usage: latest } },
    { type: "provider.responded", at: live.startedAt + 1, result: {} },
  ] };
  assert.equal(summarizeTurnProviderUsage(owner, live, checkpoint).totalTokens, 1142);
  assert.equal(summarizeTurnProviderUsage(owner, live, checkpoint).restored, true);
  assert.equal(summarizeTurnProviderUsage(owner, undefined, checkpoint).unreported, 1);
  assert.equal(summarizeTurnProviderUsage({ ...owner, sessionKey: "project:18" }, undefined, checkpoint).totalTokens, 0);
});

test("a failing usage subscriber cannot interrupt request accounting", () => {
  const owner = { sessionKey: "project:17", turnId: "observer-failure" };
  const unsubscribe = subscribeTurnProviderUsage(() => { throw new Error("render failed"); });
  try {
    beginProviderUsageAttempt(owner)({ inputTokens: 8, outputTokens: 2, totalTokens: 10 });
    assert.equal(getLiveTurnProviderUsage(owner).totalTokens, 10);
  } finally {
    unsubscribe();
  }
});

test("provider usage retains explicit totals and uses each protocol's cache and reasoning fields", () => {
  assert.deepEqual(extractProviderTokenUsage({ usage: { prompt_tokens: 200, completion_tokens: 13,
    total_tokens: 213, prompt_cache_hit_tokens: 128 } }),
  { inputTokens: 200, outputTokens: 13, totalTokens: 213, cachedInputTokens: 128 });
  assert.deepEqual(extractProviderTokenUsage({ usage: { input_tokens: 111, output_tokens: 5,
    cache_read_input_tokens: 30, cache_creation_input_tokens: 3 } }),
  { inputTokens: 144, outputTokens: 5, totalTokens: 149, cachedInputTokens: 30 });
  assert.deepEqual(extractProviderTokenUsage({ usageMetadata: { promptTokenCount: 10,
    candidatesTokenCount: 20, toolUsePromptTokenCount: 30, thoughtsTokenCount: 40,
    totalTokenCount: 102, cachedContentTokenCount: 2 } }),
  { inputTokens: 40, outputTokens: 60, totalTokens: 102, cachedInputTokens: 2 });
  assert.deepEqual(extractProviderTokenUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  assert.equal(extractProviderTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: null } }), undefined);
});

test("Anthropic streaming combines input and output only after the final usage delta", () => {
  const receipts = [];
  const stream = createAnthropicStreamProcessor(() => {}, undefined, usage => receipts.push(usage));
  stream.processChunk('event: message_start\ndata: {"message":{"usage":{"input_tokens":4,"cache_read_input_tokens":60,"cache_creation_input_tokens":12}}}\n\n');
  assert.deepEqual(receipts, []);
  stream.processChunk('event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n');
  stream.flush();
  const expected = { inputTokens: 76, outputTokens: 20, totalTokens: 96, cachedInputTokens: 60 };
  assert.deepEqual(receipts, [expected]);
  assert.deepEqual(stream.getResult().usage, expected);
});
