import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { computeRuntimeContextBudget, resolveRuntimeContextBudget } = load("src/lib/runtimeContextBudget.ts");
const GiB = 1024 ** 3;
const config = { activeProfile: "local", local: { provider: "OMLX", model: "fixture", apiKey: "private-token",
  contextLimit: 20480, endpoint: "http://127.0.0.1:8000/v1" } };
const memory = { total_bytes: 16 * GiB, available_bytes: 7.5 * GiB, available_gb: 7.5, pressure_level: "normal" };
const cold = computeRuntimeContextBudget({ configuredContextLimit: config.local.contextLimit,
  providerContextLimit: 131072, modelLoaded: false, availableMemoryBytes: memory.available_bytes });
const capability = async url => url.endsWith("/status") ? { models: [{ id: "fixture", loaded: true }] }
  : { data: [{ id: "fixture", max_model_len: 131072 }] };

function fixture(initial = cold, overrides = {}, profile = config) {
  const { createRuntimeV2BudgetRefresh, withRuntimeV2BudgetSnapshot } = load("src/store/runtime/contextBudgetRefresh.ts");
  const events = [];
  const abort = new AbortController();
  let probes = 0;
  let current = profile;
  const refresh = createRuntimeV2BudgetRefresh({
    config: profile, budget: initial, signal: abort.signal, turnId: "turn", runId: "run",
    logStoreEvent(event, data) { events.push({ event, data }); },
  }, {
    getSystemMemory: async () => { probes++; return overrides.memory ? overrides.memory() : memory; },
    requestJson: overrides.requestJson || capability,
  });
  const ports = { get: () => ({ config: current }), context: { runtimeContextBudget: initial, contextBudgetRefresh: refresh } };
  return { abort, refresh, events, get probes() { return probes; },
    setConfig(next) { current = next; }, snap: () => withRuntimeV2BudgetSnapshot(ports).context.runtimeContextBudget,
    respond: () => refresh?.afterResponse(current) };
}

test("a native zero-byte memory reading remains zero even when the rounded GB value disagrees", async () => {
  const resolved = await resolveRuntimeContextBudget(config, {
    getSystemMemory: async () => ({ ...memory, available_bytes: 0 }), requestJson: capability,
  });
  assert.equal(resolved.availableMemoryBytes, 0);
  assert.equal(resolved.contextLimit, 4096);
  assert.equal(resolved.outputBudget, 1024);
  assert.equal(resolved.inputBudget, 3072);
  assert.equal(resolved.totalMemoryBytes, 16 * GiB);
  assert.equal(resolved.memoryPressureLevel, "normal");
});

test("one asynchronous remeasurement only affects future snapshots, including a small real capacity gain", async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(cold, { memory: () => wait });
  const first = f.snap();
  assert.equal(first.inputBudget, 16384);
  const probe = f.respond();
  f.respond();
  assert.equal(f.snap(), first);
  release(memory);
  await probe;
  const next = f.snap();
  assert.equal(f.probes, 1);
  assert.equal(next.contextLimit, 49152);
  assert.equal(next.inputBudget, 39322);
  assert.equal(next.outputBudget, 9830);
  assert.ok(next.readWindowChars > first.readWindowChars);
  assert.equal(first.inputBudget, 16384);
  await f.respond();
  assert.equal(f.snap(), next);
  assert.equal(f.probes, 1);
  assert.equal(f.events.filter(e => e.event === "runtime_v2_context_budget_refreshed").length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /private-token|127\.0\.0\.1/);
  const capped = computeRuntimeContextBudget({ configuredContextLimit: 20480,
    providerContextLimit: 131072, modelLoaded: true, availableMemoryBytes: 7 * GiB });
  const warm = fixture(capped);
  await warm.respond();
  assert.ok(warm.snap().inputBudget > capped.inputBudget);
  assert.ok(warm.snap().inputBudget - capped.inputBudget < 4096);
});

test("a new budget needs both a healthy memory sample and confirmed loaded capacity for the same local model", async () => {
  for (const overrides of [
    { memory: async () => { throw new Error("unavailable"); } },
    ...["warning", "critical"].map(pressure_level => ({ memory: async () => ({ ...memory, pressure_level }) })),
    { memory: async () => ({ ...memory, available_bytes: 0 }) },
    { memory: async () => ({ ...memory, available_bytes: GiB }) },
    { requestJson: async () => { throw new Error("offline"); } },
    ...[{ id: "other", loaded: true }, { id: "fixture", loaded: false },
      { id: "fixture", loaded: true, is_loading: true }].map(record => ({
      requestJson: async url => url.endsWith("/status") ? { models: [record] } : capability(url),
    })),
  ]) {
    const f = fixture(cold, overrides);
    await f.respond();
    await f.respond();
    assert.equal(f.snap(), cold);
    assert.equal(f.probes, 1);
    assert.ok(!f.events.some(e => e.event === "runtime_v2_context_budget_refreshed"));
  }
});

test("a completed probe does not cross cancellation, provider, endpoint, model, configuration or Run", async () => {
  for (const change of [{ model: "different" }, { provider: "different" }, { apiKey: "different" },
    { endpoint: "http://elsewhere" }, { contextLimit: 4096 }, null]) {
    const f = fixture();
    await f.respond();
    if (!change) f.abort.abort();
    else f.setConfig({ ...config, local: { ...config.local, ...change } });
    assert.equal(f.snap(), cold);
    assert.equal(fixture().snap(), cold);
  }
  const canceled = fixture();
  const pending = canceled.respond();
  canceled.abort.abort();
  await pending;
  assert.equal(canceled.snap(), cold);
  assert.deepEqual(canceled.events, []);
});

test("no capacity probes for cloud, unconfigured models or already fully used local capacity", async () => {
  const loaded = computeRuntimeContextBudget({ configuredContextLimit: 20480,
    providerContextLimit: 32768, modelLoaded: true, availableMemoryBytes: 10 * GiB });
  for (const f of [fixture(null, {}, { activeProfile: "cloud" }), fixture(loaded),
    fixture(cold, {}, { activeProfile: "local", local: {} })]) {
    await f.respond();
    assert.equal(f.probes, 0);
  }
});

test("refresh carries forward known provider limits when the new status omits them", async () => {
  const initial = computeRuntimeContextBudget({ configuredContextLimit: 20480, providerOutputLimit: 4096,
    providerContextLimit: 131072, preserveAssistantReasoning: true, modelLoaded: false, availableMemoryBytes: 8 * GiB });
  const f = fixture(initial);
  await f.respond();
  assert.equal(f.snap().contextLimit, 49152);
  assert.equal(f.snap().outputBudget, 4096);
  assert.equal(f.snap().preserveAssistantReasoning, true);
});

test("hysteresis skips small noise on already large loaded budgets and adopts >= 25% jumps", async () => {
  const large = computeRuntimeContextBudget({
    configuredContextLimit: 20_480,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 15 * GiB,
  });
  assert.ok(large.contextLimit >= 65_536);

  const smallBump = fixture(large, {
    memory: async () => ({ ...memory, available_bytes: 16.5 * GiB }),
    requestJson: async url => url.endsWith("/status")
      ? { models: [{ id: "fixture", loaded: true }] }
      : { data: [{ id: "fixture", max_model_len: 262_144 }] },
  });
  await smallBump.respond();
  assert.equal(smallBump.snap(), large);

  const bigJump = fixture(large, {
    memory: async () => ({ ...memory, available_bytes: 22 * GiB }),
    requestJson: async url => url.endsWith("/status")
      ? { models: [{ id: "fixture", loaded: true }] }
      : { data: [{ id: "fixture", max_model_len: 262_144 }] },
  });
  await bigJump.respond();
  assert.ok(bigJump.snap().contextLimit >= Math.round(large.contextLimit * 1.25));
});
