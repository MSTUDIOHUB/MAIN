import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

// Synthetic protocol frames only. All transports are in-memory mocks.
const scope = () => ({ owner: {}, lane: "parent", progress: 0 });
const series = n => Array.from({ length: n }, (_, i) => `fixture-${i}. 独立测试样本 ${n - i}\n`).join("");
const cycle = series(21);
const repeat = cycle.repeat(4);
const long = series(370);
const createGuard = createTsModuleLoader()("src/lib/reasoningRepetition.ts").createReasoningRepetitionGuard;

test("pure reasoning detects consecutive cycles independently of chunk and paragraph boundaries", () => {
  for (const unit of [cycle, "xyz", series(241), "重复片段。\n"]) {
    const guard = createGuard(scope());
    const all = "prefix: " + unit.repeat(Math.ceil(1_280 / unit.length) + 4);
    let match;
    for (let i = 1; i < all.length && !match; i += 29) match = guard.inspect(all.slice(0, i));
    assert.equal(match, "within_request");
  }
  assert.equal(createGuard(scope()).inspect(cycle + cycle.replaceAll(" ", "   ") + cycle), "within_request");
  for (const text of [long, cycle.repeat(2), "short".repeat(8), cycle + cycle + "new" + cycle]) {
    assert.equal(createGuard(scope()).inspect(text), undefined);
  }
});

test("cross-request comparison needs repeated substantial samples without progress in the same live lane", () => {
  const active = scope();
  const settle = (id, text) => {
    const guard = createGuard(id);
    const match = guard.inspect(text);
    guard.settle(text);
    guard.settle(text); // Timeout and reader finalization are one dispatch.
    return match;
  };
  for (const text of [cycle, cycle, cycle, long, long]) assert.equal(settle(active, text), undefined);
  assert.equal(settle({ ...active, lane: "child" }, long), undefined);
  assert.equal(settle({ ...active, owner: {} }, long), undefined);
  assert.equal(settle(active, long), "across_requests");
  assert.deepEqual(active.owner, {}, "session state must not carry a transcript or a digest");
  const stale = createGuard(active);
  active.progress++;
  assert.equal(settle(active, long), undefined);
  stale.settle(long);
  assert.equal(settle(active, long), undefined);
  assert.equal(settle(active, long.replace("fixture-0", "changed-0")), undefined);
  assert.equal(settle(active, long), undefined);
});

const delta = (delta, finish_reason) => "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n";
const thought = reasoning_content => delta({ reasoning_content });
const tool = delta({ tool_calls: [{ index: 0, id: "a", function: { name: "read_file", arguments: "{}" } }] });
const anthropic = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function transport(native = false) {
  const listeners = new Map();
  let frames;
  let canceled;
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": { async invoke(command, args) {
      if (command === "cancel_chat_stream") { canceled++; return; }
      assert.equal(command, "start_chat_stream");
      queueMicrotask(() => {
        const stream_id = args.streamId;
        for (const chunk of frames) listeners.get("chat-stream-chunk")?.({ payload: { stream_id, chunk } });
        listeners.get("chat-stream-done")?.({ payload: { stream_id, status: "ok", error: null } });
      });
    } },
    "@tauri-apps/api/event": { async listen(name, handler) {
      listeners.set(name, handler);
      return () => listeners.delete(name);
    } },
  });
  const { streamChatCompletion, isStreamOutputLimited } = load("src/lib/streaming.ts");
  return async (chunks, repetitionScope, protocol = "openai", timing = {}) => {
    const originalFetch = globalThis.fetch;
    const audit = [];
    frames = chunks;
    canceled = 0;
    let done = 0;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
      cancel() { canceled++; },
    }));
    try {
      const result = await streamChatCompletion(
        [{ role: "user", content: "fixture" }],
        { baseUrl: "https://fixture.invalid/v1", provider: protocol === "anthropic" ? "Anthropic" : "OpenAI",
          model: "fixture", apiProtocol: protocol, useRustProxy: native },
        { onToken() {}, onDone() { done++; }, onError(error) { throw error; },
          contextAudit: { runId: "run", turnId: "turn", commandKey: "command", lane: "main", log: (name, fields) => audit.push({ name, fields }) } },
        undefined, [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
        32_768, { contextOwnership: "caller", reasoningOnlyCharLimit: null, reasoningRepetitionScope: repetitionScope, ...timing },
      );
      assert.equal(done, 1);
      return { result, audit, canceled, limited: isStreamOutputLimited(result) };
    } finally {
      globalThis.fetch = originalFetch;
    }
  };
}

test("a late private delta is charged once, except when a buffered action arrives with it", async t => {
  const request = transport();
  const elapsed = [];
  let clock = 0;
  t.mock.method(performance, "now", () => clock += 135000);
  const options = { reasoningOnlyTimeoutMs:120000, onReasoningOnlyElapsedMs:ms => elapsed.push(ms) };
  for (const simultaneous of [tool, delta({content:"visible"})]) {
    const {result} = await request([thought("part one"), thought("part two") + simultaneous], scope(), "openai", options);
    assert.equal(result.clientStopReason,undefined);
    assert.deepEqual(elapsed,[]);
  }
  const {result} = await request([thought("part one"), thought("part two")], scope(), "openai", options);
  assert.equal(result.clientStopReason,"reasoning_only_timeout");
  assert.deepEqual(elapsed,[135000]);
});

for (const native of [false, true]) test(`${native ? "Rust" : "fetch"} cancels repeating reasoning once, with a recoverable reason and no private text or fingerprint`, async () => {
  const request = transport(native);
  for (const protocol of ["openai", "anthropic"]) {
    const frame = protocol === "openai" ? thought(repeat) :
      anthropic("content_block_delta", { delta: { type: "thinking_delta", thinking: repeat } });
    const { result, audit, limited, canceled } = await request([frame, ": keepalive\n\n"], scope(), protocol);
    assert.equal(limited, true);
    assert.equal(canceled, 1);
    assert.equal(result.clientStopReason, "reasoning_repetition");
    assert.equal(result.reasoningRepetition, "within_request");
    assert.equal(result.finishReason, null);
    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.reasoningContent, undefined);
    assert.equal(result.providerAssistantReplay, undefined);
    assert.equal(result.streamDiagnostics.reasoningChars, repeat.length);
    assert.equal(result.streamDiagnostics.reasoningHash, null);
    assert.equal(result.streamDiagnostics.normalizedReasoningHash, null);
    assert.equal(audit.at(-1).fields.stopReason, "reasoning_repetition");
    assert.doesNotMatch(JSON.stringify({ result, audit }), /fixture-0/);
  }
});

test("public text, pending tool arguments, same-chunk actions and provider termination take precedence", async () => {
  const request = transport();
  const visible = delta({ content: "public answer" });
  const pending = delta({ tool_calls: [{ index: 0, id: "a", function: { name: "read_file", arguments: "{" } }] });
  for (const chunks of [
    [visible, thought(repeat)], [pending, thought(repeat)],
    [thought(repeat) + tool], [thought(repeat) + visible],
    [thought(repeat) + tool.slice(0, 40), tool.slice(40, 50), tool.slice(50)],
    [delta({ reasoning_content: repeat }, "length")],
  ]) {
    const { result, canceled } = await request(chunks, scope());
    assert.equal(result.clientStopReason, undefined);
    assert.equal(canceled, 0);
  }
  assert.equal((await request([thought(repeat), tool])).result.toolCalls.length, 1, "unguarded streams remain unchanged");
});

test("actual requests compare settled prefixes but reset on new evidence", async () => {
  const request = transport();
  const active = scope();
  for (let i = 0; i < 2; i++) {
    const { result } = await request([thought(long), tool], active);
    assert.equal(result.toolCalls.length, 1);
  }
  const { result } = await request([thought(long), ": keepalive\n\n"], active);
  assert.equal(result.reasoningRepetition, "across_requests");
  active.progress++;
  assert.equal((await request([thought(long), tool], active)).result.toolCalls.length, 1);
});

test("paragraph-level repetition detects non-adjacent substantial loops without false-positiving on distinct items", () => {
  const guard = createGuard(scope());
  const repeatedPara = "I should check whether the CLI binary path under /opt/homebrew/bin/codex supports the feature flag --disable skill_search by inspecting cli_media.py lines 100 to 220 and comparing it with forge_doctor.py before rerunning master_still.py generate with the knight specification JSON file and checking the exit status carefully. ".trim();
  assert.ok(repeatedPara.length >= 300);
  const loopedText = [
    "1. " + repeatedPara,
    "Brief intermediate check of option A that differs completely.",
    "2. " + repeatedPara,
    "Another brief note about directory structure and environment variables.",
    "3. " + repeatedPara,
    Array.from({ length: 40 }, (_, i) => `Trailing distinct note number ${i} verifying step ${i + 1}.`).join(" "),
  ].join("\n\n");
  assert.equal(guard.inspect(loopedText), "within_request");

  const distinctGuard = createGuard(scope());
  const distinctText = [
    "1. " + repeatedPara.replace("knight", "knight-v1"),
    "2. " + repeatedPara.replace("knight", "mage-v1"),
    "3. " + repeatedPara.replace("knight", "rogue-v1"),
    Array.from({ length: 40 }, (_, i) => `Extra distinct observation ${i} covering case ${i + 1}.`).join(" "),
  ].join("\n\n");
  assert.equal(distinctGuard.inspect(distinctText), undefined);
});
