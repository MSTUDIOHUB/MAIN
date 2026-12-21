import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const networkReadMod = createTsModuleLoader()("src/lib/networkRead.ts");
const receiptMod = createTsModuleLoader()("src/lib/webSearchReceipt.ts");

test("toolExecutor fails closed when networkRead is missing or disabled and strips forged arguments", async () => {
  const calls = [];
  const load = createTsModuleLoader({
    "./ipc": {
      webSearch: async (query, provider, maxResults, allowFallback, policy) => {
        calls.push({ query, provider, maxResults, allowFallback, policy });
        return { query, provider, results: [], truncated: false };
      },
      webFetch: async (url) => {
        calls.push({ url });
        return { url, finalUrl: url, title: "T", content: "C", contentType: "text/plain", charCount: 1, truncated: false, source: "web" };
      },
    },
  });
  const { executeTool } = load("src/lib/toolExecutor.ts");

  for (const policy of [undefined, null, { version: 2, enabled: false, provider: "bing", engines: ["bing"], maxResults: 3 }]) {
    await assert.rejects(
      () => executeTool("web_search", { query: "hello" }, "", undefined, { networkRead: policy }),
      /NETWORK_READ_NOT_AUTHORIZED/,
    );
    await assert.rejects(
      () => executeTool("web_fetch", { url: "https://example.org/a" }, "", undefined, { networkRead: policy }),
      /NETWORK_READ_NOT_AUTHORIZED/,
    );
  }
  assert.deepEqual(calls, []);

  // Model attempts to override provider, raise max_results, or inject secrets/endpoints
  await executeTool(
    "web_search",
    {
      query: "release",
      provider: "baidu",
      max_results: 10,
      engines: ["yahoo"],
      apiKey: "FORGED_KEY",
      endpoint: "http://127.0.0.1:9999",
      allowFallback: true,
    },
    "",
    undefined,
    {
      networkRead: {
        version: 2,
        enabled: true,
        provider: "aggregate_custom",
        engines: ["quark", "bing"],
        maxResults: 3,
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "aggregate_custom");
  assert.equal(calls[0].maxResults, 3);
  assert.equal(calls[0].allowFallback, false);
  assert.deepEqual(calls[0].policy.engines, ["quark", "bing"]);
});

test("sanitizeWebSearchModelArguments keeps legacy valid provider while stripping forged or sensitive keys", () => {
  const sanitized = networkReadMod.sanitizeWebSearchModelArguments({
    query: "docs",
    provider: "bing",
    max_results: 4,
    engines: ["yahoo"],
    apiKey: "SENTINEL_KEY",
    api_key: "SENTINEL_KEY",
    endpoint: "http://localhost:8888",
    baseUrl: "http://localhost:8888",
    allowFallback: true,
    bindingRevision: "rev-1",
    headers: { "X-Subscription-Token": "SENTINEL_KEY" },
  });
  assert.deepEqual(sanitized, { query: "docs", provider: "bing", max_results: 4 });
  assert.doesNotMatch(JSON.stringify(sanitized), /SENTINEL_KEY|localhost|rev-1/);
});

test("boundWebSearchToolResult and boundWebFetchToolResult always produce valid JSON under tight budgets", () => {
  const searchPayload = {
    query: "long query",
    provider: "aggregate_custom",
    sourceUrl: "https://example.org/search?verbose=1",
    partial: true,
    attempts: [
      { provider: "quark", resultCount: 3, status: "ok", elapsedMs: 120 },
      { provider: "baidu", resultCount: 0, status: "timeout", errorCode: "timeout", elapsedMs: 15000 },
    ],
    results: Array.from({ length: 8 }, (_, idx) => ({
      title: `Result ${idx + 1}`,
      url: `https://example.org/page-${idx + 1}`,
      snippet: "S".repeat(400),
      source: "Quark",
      matchedProviders: ["quark", "bing"],
    })),
    truncated: false,
  };

  for (const limit of [2200, 900, 350, 120]) {
    const out = receiptMod.boundWebSearchToolResult(searchPayload, limit);
    const parsed = JSON.parse(out);
    assert.equal(typeof parsed, "object");
    assert.equal(parsed.truncated, true);
    if (limit === 120) {
      assert.equal(parsed.budgetExceeded, true);
      assert.deepEqual(parsed.results, []);
    } else {
      assert.ok(out.length <= limit, `length ${out.length} should fit within ${limit}`);
      assert.ok(Array.isArray(parsed.results));
    }
  }

  const fetchPayload = {
    url: "https://example.org/article",
    finalUrl: "https://example.org/article",
    title: "Article",
    content: "Body text ".repeat(500),
    contentType: "text/html",
    charCount: 5000,
    truncated: false,
    source: "web",
  };
  for (const limit of [800, 260, 110]) {
    const out = receiptMod.boundWebFetchToolResult(fetchPayload, limit);
    const parsed = JSON.parse(out);
    assert.equal(parsed.truncated, true);
    if (limit === 110) {
      assert.equal(parsed.budgetExceeded, true);
    } else {
      assert.ok(typeof parsed.content === "string");
      assert.ok(out.length <= limit);
    }
  }
});

test("explicit multi-URL web_fetch completion rejects when only one of two URLs has a usable receipt", () => {
  const load = createTsModuleLoader();
  const runtime = load("src/lib/runtime-v2/index.ts");
  const turn = { workspaceKey: "__MAIN_GLOBAL_CHAT__", sessionKey: "__MAIN_GLOBAL_CHAT__:1", sessionEpoch: "e1", clientSubmissionId: "t1", turnId: "t1" };
  const run = { sessionKey: "__MAIN_GLOBAL_CHAT__:1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "r1" };
  let agg = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted",
    sequence: 0,
    eventId: "admit",
    at: 1,
    turn,
    strategy: "execute",
    objective: "Read https://example.org/one and https://example.org/two",
    acceptanceCriteria: [],
    constraints: [],
    networkRead: { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: 5 },
    completionRequirement: {
      kind: "requested_operation",
      channel: "network",
      toolName: "web_fetch",
      targetUrls: ["https://example.org/one", "https://example.org/two"],
    },
  });
  agg = runtime.transition(agg, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "s", at: 2, run, phase: "observing" });
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled",
    sequence: 2,
    eventId: "c1",
    at: 3,
    run,
    command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k1", payload: { toolName: "web_fetch", toolCallId: "tc1", arguments: { url: "https://example.org/one" } } },
  });
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "tool.completed",
    sequence: 3,
    eventId: "t1",
    at: 4,
    run,
    idempotencyKey: "k1",
    status: "succeeded",
    evidence: [{ id: "E1", kind: "tool", target: "https://example.org/one", version: "v1" }],
    effectKind: "observation",
    modelContent: JSON.stringify({ url: "https://example.org/one", finalUrl: "https://example.org/one", content: "ok" }),
  });
  const req = runtime.decideNextCommands(agg)[0];
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled",
    sequence: 4,
    eventId: "m1",
    at: 5,
    run,
    command: req,
  });
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "provider.responded",
    sequence: 5,
    eventId: "pr1",
    at: 6,
    run,
    idempotencyKey: req.idempotencyKey,
    result: { visibleText: "Here is what I found from page one.", toolCalls: [], diagnostics: [] },
  });
  const unresolved = runtime.unresolvedRuntimeV2WebAnswer(agg);
  assert.ok(unresolved, "missing second URL must remain unresolved");
  assert.equal(unresolved.gap, "sources");
});

test("normalizeWebSearchIpcError preserves structured fields without [object Object]", () => {
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async () => null },
    "@tauri-apps/api/event": { listen: async () => () => {} },
  });
  const { normalizeWebSearchIpcError, WebSearchToolError } = load("src/lib/ipc.ts");
  const jsonErr = JSON.stringify({
    code: "configuration_changed",
    message: "Service binding changed",
    userActionRequired: true,
    provider: "brave",
    attempts: [],
  });
  const parsed = normalizeWebSearchIpcError(jsonErr);
  assert.ok(parsed instanceof WebSearchToolError);
  assert.equal(parsed.code, "configuration_changed");
  assert.equal(parsed.userActionRequired, true);
  assert.equal(parsed.message, "Service binding changed");

  const objErr = normalizeWebSearchIpcError({ code: "rate_limited", message: "Too many requests" });
  assert.ok(objErr instanceof WebSearchToolError);
  assert.doesNotMatch(objErr.message, /\[object Object\]/);
});

test("resolveEffectiveWebSearchMaxResults enforces snapshot cap and ignores invalid model inputs", () => {
  const v2 = { version: 2, enabled: true, provider: "aggregate", engines: ["yahoo", "duckduckgo", "bing"], maxResults: 3 };
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, 10), 3);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, 2), 2);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, 0), 3);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, -5), 3);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, 2.5), 3);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v2, "2"), 3);

  const v1 = { enabled: true, provider: "bing" };
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v1, 10), 8);
  assert.equal(networkReadMod.resolveEffectiveWebSearchMaxResults(v1, undefined), 5);
});
