import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fsSync.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (fsSync.existsSync(candidate) && candidate.endsWith(".ts")) return loadTs(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(module.exports, module, runtimeRequire);
  cache.set(normalized, module.exports);
  return module.exports;
}

const lanes = loadTs(path.join(workspaceRoot, "src/lib/modelLaneCoordinator.ts"));
const appConfig = loadTs(path.join(workspaceRoot, "src/lib/appConfig.ts"));
const estimateLib = loadTs(path.join(workspaceRoot, "src/lib/localConcurrencyEstimate.ts"));
const configSlice = loadTs(path.join(workspaceRoot, "src/store/slices/configSlice.ts"));

function localConfig(maxActiveRequests) {
  return {
    activeProfile: "local",
    local: {
      provider: "local-provider",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "fixture-model",
      ...(maxActiveRequests ? { maxActiveRequests } : {}),
    },
    cloud: {},
    cloudServers: [],
    activeCloudServerId: "",
  };
}

test("lane identity canonicalizes endpoint routing without retaining credentials", () => {
  const withSecrets = localConfig();
  withSecrets.local.endpoint =
    "HTTP://user:super-secret@127.0.0.1:8000/v1/?api_key=also-secret#fragment";
  const canonical = localConfig();
  canonical.local.endpoint = "http://127.0.0.1:8000/v1";

  const secretKey = appConfig.resolveRuntimeLaneKey(withSecrets);
  assert.equal(secretKey, appConfig.resolveRuntimeLaneKey(canonical));
  assert.doesNotMatch(secretKey, /super-secret|also-secret|user/i);
});

test("unknown local lanes expose one memory-guarded overlap probe", () => {
  lanes.resetModelLaneCoordinatorForTests();
  const unknown = lanes.getModelLaneCapacityObservation(localConfig());
  assert.equal(unknown.configured, false);
  assert.equal(unknown.maxActiveRequests, 2);
  assert.equal(unknown.maxActiveSubagents, 1);
  assert.equal(unknown.requestMode, "parallel");

  const configuredSerial =
    lanes.getModelLaneCapacityObservation(localConfig(1));
  assert.equal(configuredSerial.configured, true);
  assert.equal(configuredSerial.maxActiveRequests, 1);
  assert.equal(configuredSerial.maxActiveSubagents, 0);
  assert.equal(configuredSerial.requestMode, "serialized");

  const configured =
    lanes.getModelLaneCapacityObservation(localConfig(4));
  assert.equal(configured.configured, true);
  assert.equal(configured.maxActiveRequests, 4);
  assert.equal(configured.maxActiveSubagents, 3);
  assert.equal(configured.requestMode, "parallel");

  const oversized =
    lanes.getModelLaneCapacityObservation(localConfig(99));
  assert.equal(oversized.configured, true);
  assert.equal(oversized.requestLimitCeiling, 8);
  assert.equal(oversized.maxActiveRequests, 8);
  assert.equal(oversized.maxActiveSubagents, 7);
});

test("an unknown local lane proves overlap at 2 before expanding directly to memory-estimated capacity", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const events = [];
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 24,
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 24 * 1024 ** 3,
  }));
  await lanes.ensureFreshModelLaneMemorySnapshot(localConfig());
  const cold = lanes.getModelLaneCapacityObservation(localConfig());
  assert.equal(cold.maxActiveSubagents, 1, "stream probes are guarded");
  assert.ok(cold.maxScheduledSubagents > cold.maxActiveSubagents, "jobs can queue to the measured memory budget");
  assert.equal(lanes.getModelLaneCapacityObservation(localConfig(1)).maxScheduledSubagents, 0);
  assert.equal(lanes.getModelLaneCapacityObservation(localConfig(4)).maxScheduledSubagents, 3);
  const parent = await lanes.acquireModelLane({
    config: localConfig(),
    requestTokenBudget: 10_000,
    agentKind: "parent",
  });
  let admitted = false;
  const childPromise = lanes.acquireModelLane({
    config: localConfig(),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-serial",
    onDebugEvent: (event, data) => events.push({ event, data }),
  }).then((lease) => {
    admitted = true;
    return lease;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admitted, false);
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "queued" &&
    entry.data.queueReason === "cold_start_first_token" &&
    entry.data.limit === 2
  ));
  parent.markFirstToken();
  const child = await childPromise;
  assert.equal(admitted, true);
  child.markFirstToken();
  const confirmed = lanes.getModelLaneCapacityObservation(localConfig());
  assert.equal(confirmed.maxConfirmedActiveRequests, 2);
  assert.equal(confirmed.maxActiveRequests, 8);
  assert.equal(confirmed.maxActiveSubagents, 7);
  const secondChild = await lanes.acquireModelLane({
    config: localConfig(),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-progressive-2",
  });
  secondChild.markFirstToken();
  const expanded = lanes.getModelLaneCapacityObservation(localConfig());
  assert.equal(expanded.maxConfirmedActiveRequests, 3);
  assert.equal(expanded.maxActiveRequests, 8);
  assert.equal(expanded.maxActiveSubagents, 7);
  const thirdChild = await lanes.acquireModelLane({
    config: localConfig(),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-progressive-3",
  });
  thirdChild.release();
  secondChild.release();
  child.release();
  parent.release();
});

test("explicit local capacity allows parent and two child model requests to overlap", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const events = [];
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 20,
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 20 * 1024 ** 3,
  }));
  const parent = await lanes.acquireModelLane({
    config: localConfig(4),
    contextLimit: 131072,
    requestTokenBudget: 10_000,
    agentKind: "parent",
  });
  let admittedChildren = 0;
  const firstChildPromise = lanes.acquireModelLane({
    config: localConfig(4),
    contextLimit: 131072,
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-overlap-1",
    onDebugEvent: (event, data) => events.push({ event, data }),
  }).then((lease) => {
    admittedChildren += 1;
    return lease;
  });
  const secondChildPromise = lanes.acquireModelLane({
    config: localConfig(4),
    contextLimit: 131072,
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-overlap-2",
    onDebugEvent: (event, data) => events.push({ event, data }),
  }).then((lease) => {
    admittedChildren += 1;
    return lease;
  });
  await Promise.resolve();
  assert.equal(admittedChildren, 0);
  parent.markFirstToken();
  const firstChild = await firstChildPromise;
  firstChild.markFirstToken();
  const secondChild = await secondChildPromise;
  secondChild.markFirstToken();
  assert.equal(admittedChildren, 2);
  const observed =
    lanes.getModelLaneCapacityObservation(localConfig(4));
  assert.equal(observed.maxConfirmedActiveRequests, 3);
  assert.equal(observed.maxActiveSubagents, 3);
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.activeRequests === 3 &&
    entry.data.limit === 4
  ));
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "queued" &&
    entry.data.queueReason === "cold_start_first_token" &&
    entry.data.liveRequests?.some((request) => request.agentKind === "parent")
  ));
  secondChild.release();
  firstChild.release();
  parent.release();
});

test("explicit local capacity admits a fourth model request after healthy overlap", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const events = [];
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 24,
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 24 * 1024 ** 3,
  }));
  const parent = await lanes.acquireModelLane({
    config: localConfig(4),
    requestTokenBudget: 10_000,
    agentKind: "parent",
  });
  parent.markFirstToken();
  const firstChild = await lanes.acquireModelLane({
    config: localConfig(4),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-burst-1",
  });
  firstChild.markFirstToken();
  const secondChild = await lanes.acquireModelLane({
    config: localConfig(4),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-burst-2",
  });
  secondChild.markFirstToken();
  await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 10_000);
  await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 10_000);
  assert.equal(lanes.getModelLaneBurstAdmission(parent.laneKey).allowed, true);

  const thirdChild = await lanes.acquireModelLane({
    config: localConfig(4),
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "subagent-burst-3",
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "admitted" &&
    entry.data.activeRequests === 4 &&
    entry.data.limit === 4
  ));

  thirdChild.release();
  secondChild.release();
  firstChild.release();
  parent.release();
});

test("two local subagent streams overlap using measured request demand instead of full context", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const events = [];
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 20,
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 20 * 1024 ** 3,
  }));
  const first = await lanes.acquireModelLane({
    config: localConfig(2),
    contextLimit: 131072,
    requestTokenBudget: 12_000,
    agentKind: "subagent",
    subagentId: "subagent-first",
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  const secondPromise = lanes.acquireModelLane({
    config: localConfig(2),
    contextLimit: 131072,
    requestTokenBudget: 12_000,
    agentKind: "subagent",
    subagentId: "subagent-second",
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  first.markFirstToken();
  const second = await secondPromise;

  const admissionSample = events.find((entry) =>
    entry.event === "memory_pressure_sample" && entry.data.phase === "admission"
  );
  assert.ok(admissionSample);
  assert.equal(admissionSample.data.action, "sample");
  assert.ok(admissionSample.data.reserveBytes < 20 * 1024 ** 3);
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" && entry.data.overlapping === true
  ));

  second.release();
  first.release();
});

test("critical admission pressure queues the waiter safely without killing it and runs once parent releases", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const events = [];
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 3,
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 3 * 1024 ** 3,
  }));
  const parent = await lanes.acquireModelLane({
    config: localConfig(2),
    contextLimit: 32768,
    agentKind: "parent",
  });
  parent.markFirstToken();
  let childAdmitted = false;
  const childPromise = lanes.acquireModelLane({
    config: localConfig(2),
    contextLimit: 32768,
    agentKind: "subagent",
    subagentId: "subagent-pressure",
    onDebugEvent: (event, data) => events.push({ event, data }),
  }).then((lease) => {
    childAdmitted = true;
    return lease;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(childAdmitted, false);
  assert.ok(events.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "queued" &&
    (entry.data.queueReason === "memory_reserve" || entry.data.queueReason === "lane_full")
  ));
  parent.release();
  const child = await childPromise;
  assert.equal(childAdmitted, true);
  child.release();
});

test("optional streams skip memory pressure and two independent results can overlap their parent", { timeout: 8_000 }, async () => {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const config = localConfig();
  const gib = 1024 ** 3;
  let availableGb = 8.1;
  const logs = [];
  const parentRunId = "repair-run";
  lanes.setModelLaneMemoryReaderForTests(async () => ({ total_bytes: 68.7 * gib, available_bytes: availableGb * gib }));
  const childPromise = lanes.acquireModelLane({
    config,
    contextLimit: 262_144,
    requestTokenBudget: 262_144,
    agentKind: "subagent",
    optionalOverlap: true,
    parentRunId,
    subagentId: "optional-skip",
    onDebugEvent: (event, data) => logs.push({ event, ...data }),
  });
  const skipped = assert.rejects(childPromise, /memory_reserve/);
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 262_144,
    requestTokenBudget: 262_144,
    agentKind: "parent",
    parentRunId,
  });
  let child;
  let sibling;
  try {
    parent.markFirstToken();
    await skipped;
    assert.ok(logs.some(item => item.decision === "skipped" && item.queueReason === "memory_reserve" && Number.isFinite(item.waitMs)));
    availableGb = 30;
    child = await lanes.acquireModelLane({
      config, contextLimit: 262_144, requestTokenBudget: 262_144,
      agentKind: "subagent", optionalOverlap: true, parentRunId, subagentId: "shader-one",
      onDebugEvent: (event, data) => logs.push({ event, ...data }),
    });
    child.markFirstToken();
    sibling = await lanes.acquireModelLane({
      config,
      contextLimit: 262_144,
      requestTokenBudget: 262_144,
      agentKind: "subagent",
      optionalOverlap: true,
      parentRunId,
      subagentId: "shader-two",
      onDebugEvent: (event, data) => logs.push({ event, ...data }),
    });
    sibling.markFirstToken();
    const observed = lanes.getModelLaneCapacityObservation(config);
    assert.equal(observed.maxConfirmedOverlappingChildren, 2);
    assert.equal(observed.maxActiveSubagents, 7);
    assert.deepEqual(logs.filter(item => item.decision === "admitted" && item.overlapsParent).map(item => item.subagentId),
      ["shader-one", "shader-two"]);
  } finally {
    sibling?.release();
    child?.release();
    parent.release();
  }
});

test("an explicit dependency can finish its model request after the parent releases its lane", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const config = localConfig(2);
  const parentRunId = "r";
  const selected = lanes.acquireModelLane({ config, agentKind: "subagent", parentRunId, subagentId: "s", optionalOverlap: true });
  await new Promise(resolve => setImmediate(resolve));
  lanes.promoteModelLaneSubagentDependency("another-run", "s");
  lanes.promoteModelLaneSubagentDependency(parentRunId, "s");
  const child = await selected;
  child.release();
});

for (const failureMessage of ["OOM", "429 rate limited", "concurrency limit reached"]) {
  test(`capacity failure '${failureMessage}' hands the newest child back before the parent`, async () => {
    lanes.resetModelLaneCoordinatorForTests();
    lanes.setModelLaneMemoryReaderForTests(async () => ({
      total_gb: 64,
      available_gb: 30,
      total_bytes: 64 * 1024 ** 3,
      available_bytes: 30 * 1024 ** 3,
    }));
    const parent = await lanes.acquireModelLane({
      config: localConfig(4),
      contextLimit: 32768,
      agentKind: "parent",
    });
    parent.markFirstToken();
    const firstChild = await lanes.acquireModelLane({
      config: localConfig(4),
      contextLimit: 32768,
      agentKind: "subagent",
      subagentId: "subagent-failure-first",
    });
    firstChild.markFirstToken();
    const secondChild = await lanes.acquireModelLane({
      config: localConfig(4),
      contextLimit: 32768,
      agentKind: "subagent",
      subagentId: "subagent-failure-second",
    });
    let firstChildFailure = null;
    let secondChildFailure = null;
    firstChild.setPressureHandler((error) => { firstChildFailure = error; });
    secondChild.setPressureHandler((error) => { secondChildFailure = error; });
    assert.equal(parent.reportFailure(new Error(failureMessage)), true);
    assert.equal(firstChildFailure, null);
    assert.match(secondChildFailure?.message || "", /SUBAGENT_MEMORY_PRESSURE_DEGRADED/);
    parent.markFirstToken();
    secondChild.release();
    firstChild.release();
    parent.release();
  });
}

test("transport and semantic timeouts do not falsely degrade provider capacity", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const parent = await lanes.acquireModelLane({
    config: localConfig(),
    contextLimit: 32768,
    agentKind: "parent",
  });
  for (const message of [
    "connection reset",
    "524 gateway timeout",
    "STREAM_NO_VISIBLE_PROGRESS_TIMEOUT",
  ]) {
    assert.equal(parent.reportFailure(new Error(message)), false);
  }
  parent.release();
});

test("a transient memory probe failure recovers without restarting the lane", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  let attempts = 0;
  lanes.setModelLaneMemoryReaderForTests(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary probe failure");
    return {
      total_gb: 64,
      available_gb: 24,
      total_bytes: 64 * 1024 ** 3,
      available_bytes: 24 * 1024 ** 3,
    };
  });
  const parent = await lanes.acquireModelLane({
    config: localConfig(),
    requestTokenBudget: 10_000,
    agentKind: "parent",
  });
  parent.markFirstToken();
  assert.equal(
    await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 10_000),
    false,
  );
  assert.equal(
    lanes.getModelLaneBurstAdmission(parent.laneKey).reason,
    "memory_probe_unavailable",
  );
  assert.equal(
    await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 10_000),
    true,
  );
  assert.notEqual(
    lanes.getModelLaneBurstAdmission(parent.laneKey).reason,
    "memory_probe_unavailable",
  );
  parent.release();
});

test("estimateLocalConcurrencyFromMemory scales across 16G/32G/64G/128G, overrides, and configSlice clearing", async () => {
  const gib = 1024 ** 3;
  const est16Tight = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 16 * gib,
    availableBytes: 5 * gib,
    contextLimit: 131_072,
  });
  assert.equal(est16Tight.source, "memory");
  assert.equal(est16Tight.totalRequestsLimit, 1);
  assert.equal(est16Tight.recommendedSubagents, 0);
  assert.equal(est16Tight.memoryReserveBytes, 4 * gib);
  assert.equal(est16Tight.criticalMemoryBytes, 4 * gib);

  const est16 = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 16 * gib,
    availableBytes: 6.5 * gib,
    contextLimit: 131_072,
  });
  assert.equal(est16.totalRequestsLimit, 2);
  assert.equal(est16.recommendedSubagents, 1);

  const est32 = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 32 * gib,
    availableBytes: 10 * gib,
    contextLimit: 131_072,
  });
  assert.equal(est32.totalRequestsLimit, 3);
  assert.equal(est32.recommendedSubagents, 2);

  const est64 = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 64 * gib,
    availableBytes: 21 * gib,
    contextLimit: 131_072,
  });
  assert.equal(est64.totalRequestsLimit, 7);
  assert.equal(est64.recommendedSubagents, 6);
  assert.equal(est64.memoryReserveBytes, 64 * gib * 0.10);
  assert.equal(est64.criticalMemoryBytes, 64 * gib * 0.08);
  assert.equal(est64.perStreamBudgetBytes, 2.25 * gib);

  const est128 = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 128 * gib,
    availableBytes: 64 * gib,
    contextLimit: 150_000,
  });
  assert.equal(est128.totalRequestsLimit, 8);
  assert.equal(est128.recommendedSubagents, 7);
  assert.equal(est128.perStreamBudgetBytes, 2.25 * gib);

  assert.equal(
    estimateLib.estimateLocalConcurrencyFromMemory({ contextLimit: 16_384 }).perStreamBudgetBytes,
    1.75 * gib,
  );
  assert.equal(
    estimateLib.estimateLocalConcurrencyFromMemory({ contextLimit: 262_144 }).perStreamBudgetBytes,
    3.0 * gib,
  );

  const fallback = estimateLib.estimateLocalConcurrencyFromMemory({});
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.totalRequestsLimit, 2);
  assert.equal(fallback.recommendedSubagents, 1);

  const configured = estimateLib.estimateLocalConcurrencyFromMemory({
    totalBytes: 16 * gib,
    availableBytes: 4 * gib,
    configuredMaxActiveRequests: 99,
  });
  assert.equal(configured.source, "configured");
  assert.equal(configured.totalRequestsLimit, 8);
  assert.equal(configured.recommendedSubagents, 7);

  const withOverride = configSlice.normalizeLocalConfig({ maxActiveRequests: 6 });
  assert.equal("maxActiveRequests" in withOverride, false);
  const preserved = configSlice.normalizeLocalConfig({ model: "other" }, { ...withOverride, maxActiveRequests: 6 });
  assert.equal("maxActiveRequests" in preserved, false);
  const cleared = configSlice.normalizeLocalConfig(
    { ...withOverride, maxActiveRequests: undefined },
    { ...withOverride, maxActiveRequests: 6 },
  );
  assert.equal("maxActiveRequests" in cleared, false);

  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 16,
    available_gb: 5,
    total_bytes: 16 * gib,
    available_bytes: 5 * gib,
  }));
  const refreshed = await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(refreshed?.total_bytes, 16 * gib);
  assert.equal(lanes.getModelLaneCapacityObservation(localConfig()).maxActiveRequests, 1);
  lanes.primeModelLaneMemorySnapshot({
    total_gb: 64,
    available_gb: 21,
    total_bytes: 64 * gib,
    available_bytes: 21 * gib,
  });
  assert.equal(lanes.getModelLaneCapacityObservation(localConfig()).maxActiveRequests, 2);
});

test("post-cold-start concurrent requests stagger instead of blocking on cold_start_first_token and reach 5-7 parallel streams", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  const gib = 1024 ** 3;
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 21,
    total_bytes: 64 * gib,
    available_bytes: 21 * gib,
  }));
  lanes.setModelLaneStaggerMsForTests(25);
  const config = {
    ...localConfig(),
    local: { ...localConfig().local, contextLimit: 131_072 },
  };
  const events = [];
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "parent",
  });
  const child1Promise = lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "child-1",
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  parent.markFirstToken();
  const child1 = await child1Promise;
  child1.markFirstToken();
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 7);

  const eventsAfterConfirmStart = events.length;
  const extraChildren = await Promise.all(
    [2, 3, 4, 5, 6].map((idx) =>
      lanes.acquireModelLane({
        config,
        contextLimit: 131_072,
        agentKind: "subagent",
        subagentId: `child-${idx}`,
        onDebugEvent: (event, data) => events.push({ event, data }),
      })
    ),
  );
  const postConfirmEvents = events.slice(eventsAfterConfirmStart);
  assert.ok(
    postConfirmEvents.some((entry) =>
      entry.event === "model_lane_admission" &&
      entry.data.queueReason === "stagger_launch"
    ),
  );
  assert.equal(
    postConfirmEvents.some((entry) =>
      entry.event === "model_lane_admission" &&
      entry.data.queueReason === "cold_start_first_token"
    ),
    false,
    "confirmed concurrency must not block additional subagents on cold_start_first_token",
  );
  assert.equal(extraChildren.length, 5);
  for (const lease of extraChildren.reverse()) lease.release();
  child1.release();
  parent.release();
});

test("soft reserve pressure holds and steps down without killing active or queued children", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const gib = 1024 ** 3;
  let availableGb = 21;
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: availableGb,
    total_bytes: 64 * gib,
    available_bytes: availableGb * gib,
  }));
  const config = localConfig(7);
  const debugEvents = [];
  const activeAbortErrors = [];
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "parent",
    onDebugEvent: (event, data) => debugEvents.push({ event, data }),
  });
  parent.setPressureHandler((err) => activeAbortErrors.push({ id: "parent", err }));
  parent.markFirstToken();

  const activeChildren = [];
  for (let i = 1; i <= 4; i += 1) {
    const child = await lanes.acquireModelLane({
      config,
      contextLimit: 131_072,
      agentKind: "subagent",
      subagentId: `soft-active-${i}`,
      onDebugEvent: (event, data) => debugEvents.push({ event, data }),
    });
    child.setPressureHandler((err) => activeAbortErrors.push({ id: `soft-active-${i}`, err }));
    child.markFirstToken();
    activeChildren.push(child);
  }

  availableGb = 7.0; // between critical (5.12 GiB) and reserve (7.4 GiB)
  const waiterAbort = new AbortController();
  let queuedAdmitted = false;
  let queuedRejected = null;
  const queuedPromise = lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "soft-queued-waiter",
    signal: waiterAbort.signal,
    onDebugEvent: (event, data) => debugEvents.push({ event, data }),
  }).then((lease) => {
    queuedAdmitted = true;
    return lease;
  }).catch((error) => {
    queuedRejected = error;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queuedAdmitted, false);
  assert.equal(queuedRejected, null);
  assert.ok(debugEvents.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "queued" &&
    entry.data.queueReason === "memory_reserve"
  ));

  assert.equal(await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192), false);
  assert.equal(await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192), false);
  assert.ok(debugEvents.some((entry) =>
    entry.event === "memory_pressure_sample" &&
    entry.data.action === "step_down" &&
    entry.data.pressureReducedLimit === 6
  ));
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 6);
  assert.deepEqual(activeAbortErrors, []);
  assert.equal(queuedRejected, null);

  waiterAbort.abort();
  await queuedPromise;
  assert.equal(queuedRejected?.name, "AbortError");
  for (const child of activeChildren.reverse()) child.release();
  parent.release();
});

test("hard critical pressure aborts only newest active child and never kills queued waiter in async race", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const gib = 1024 ** 3;
  let availableGb = 24;
  let holdRead = null;
  lanes.setModelLaneMemoryReaderForTests(async () => {
    if (holdRead) {
      await holdRead.promise;
    }
    return {
      total_gb: 64,
      available_gb: availableGb,
      total_bytes: 64 * gib,
      available_bytes: availableGb * gib,
    };
  });
  const config = localConfig();
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "parent",
  });
  let parentError = null;
  parent.setPressureHandler((err) => { parentError = err; });
  parent.markFirstToken();

  const child1 = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "critical-older",
  });
  let child1Error = null;
  child1.setPressureHandler((err) => { child1Error = err; });
  child1.markFirstToken();

  const child2 = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "critical-newest",
  });
  let child2Error = null;
  child2.setPressureHandler((err) => { child2Error = err; });
  child2.markFirstToken();

  let resolveHold;
  holdRead = { promise: new Promise((resolve) => { resolveHold = resolve; }) };
  let queuedAdmitted = false;
  let queuedRejected = null;
  const queuedEvents = [];
  const queuedPromise = lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "critical-queued-waiter",
    onDebugEvent: (event, data) => queuedEvents.push({ event, data }),
  }).then((lease) => {
    queuedAdmitted = true;
    return lease;
  }).catch((error) => {
    queuedRejected = error;
  });

  await new Promise((resolve) => setImmediate(resolve));
  availableGb = 3; // below critical (5.12 GiB)
  holdRead = null;
  resolveHold();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(parentError, null);
  assert.equal(child1Error, null);
  assert.match(child2Error?.message || "", /SUBAGENT_MEMORY_PRESSURE_DEGRADED/);
  assert.equal(queuedRejected, null, "queued waiter must not be killed in critical async race");
  assert.equal(queuedAdmitted, false);
  assert.ok(queuedEvents.some((entry) =>
    entry.event === "model_lane_admission" &&
    entry.data.decision === "queued"
  ));

  availableGb = 24;
  child2.release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queuedRejected, null);
  child1.release();
  const queuedLease = await queuedPromise;
  assert.equal(queuedAdmitted, true);
  assert.equal(queuedRejected, null);
  queuedLease.release();
  parent.release();
});

test("elastic recovery restores concurrency after 8 healthy overlap samples or 16s window, and OOM cooldown is 16s", async () => {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const gib = 1024 ** 3;
  let now = 1_000_000;
  lanes.setModelLaneClockForTests(() => now);
  let availableGb = 21;
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: availableGb,
    total_bytes: 64 * gib,
    available_bytes: availableGb * gib,
  }));
  const config = localConfig(7);
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "parent",
  });
  parent.markFirstToken();

  const children = [];
  for (let i = 1; i <= 5; i += 1) {
    const child = await lanes.acquireModelLane({
      config,
      contextLimit: 131_072,
      agentKind: "subagent",
      subagentId: `elastic-child-${i}`,
    });
    child.markFirstToken();
    children.push(child);
  }

  availableGb = 7.0;
  await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192);
  await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192);
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 6);

  availableGb = 21;
  for (let i = 0; i < 7; i += 1) {
    assert.equal(await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192), true);
    assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 6);
  }
  assert.equal(await lanes.sampleModelLaneMemoryForTests(parent.laneKey, 8_192), true);
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 7);

  for (const child of children.slice(1).reverse()) child.release();
  // Active: parent + children[0] (2 active). Trigger hard OOM failure -> 16s cooldown lock to 1 and reduced limit 1.
  assert.equal(parent.reportFailure(new Error("OOM")), true);
  children[0].release();
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 1);

  now += 10_000; // 10s < 16s cooldown
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 1);

  now += 6_001; // 16.001s -> cooldown expired and recovery window elapsed
  const recoveredChild = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "elastic-post-oom-child",
  });
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 2);
  recoveredChild.release();
  parent.release();
});

function pressureFixture({ available, level, configured } = {}) {
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  const gib = 1024 ** 3;
  const config = localConfig(configured);
  const state = { available, level, reads: 0, now: 100_000 };
  lanes.setModelLaneClockForTests(() => state.now);
  lanes.setModelLaneMemoryReaderForTests(async () => {
    state.reads++;
    return { total_bytes: 64 * gib, available_bytes: state.available * gib, pressure_level: state.level };
  });
  const request = { config, contextLimit: 131_072, requestTokenBudget: 10_000, parentRunId: "run" };
  const capacity = () => lanes.getModelLaneCapacityObservation(config).maxActiveSubagents;
  const parent = async () => {
    const lease = await lanes.acquireModelLane({ ...request, agentKind: "parent" });
    lease.markFirstToken();
    return lease;
  };
  const child = (id = "child", { signal, onDebugEvent } = {}) => lanes.acquireModelLane({
    ...request, agentKind: "subagent", subagentId: id, optionalOverlap: true,
    signal, onDebugEvent,
  });
  return { state, parent, child, capacity };
}

test("a full lane queues a child continuation and preserves the next parent slot", { timeout: 3000 }, async t => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { parent, child } = pressureFixture({ available: 30, configured: 2 });
  const main = await parent();
  const first = await child("reader");
  first.release();
  const sibling = await child("sibling");
  const admissions = [];
  const continuation = child("reader", { onDebugEvent: (name, data) => {
    if (name === "model_lane_admission") admissions.push(data);
  } });
  await Promise.race([continuation, new Promise(resolve => setImmediate(resolve))]);
  assert.equal(admissions[0].decision, "queued");
  assert.equal(admissions[0].queueReason, "lane_full");
  main.release();
  const next = await parent();
  assert.ok(admissions.every(event => event.decision === "queued"));
  sibling.release();
  const resumed = await continuation;
  assert.equal(admissions.at(-1).decision, "admitted");
  assert.equal(admissions.at(-1).overlapsParent, true);
  resumed.release();
  next.release();
});

test("a saturated optional queue honors cancellation and explicit parent dependency", { timeout: 3000 }, async t => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { parent, child } = pressureFixture({ available: 30, configured: 2 });
  const main = await parent();
  const sibling = await child("sibling");
  const controller = new AbortController();
  const canceled = assert.rejects(child("unused", { signal: controller.signal }), { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await canceled;
  const dependency = child("dependency");
  await Promise.race([dependency, new Promise(resolve => setImmediate(resolve))]);
  main.release();
  lanes.promoteModelLaneSubagentDependency("run", "dependency");
  (await dependency).release();
  sibling.release();
});

test("a low sample cannot lock later parent-only decisions out of collaboration", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 3 });
  const initial = await parent();
  await assert.rejects(child(), /memory_reserve/);
  initial.release();
  assert.equal(capacity(), 0);
  state.available = 24;
  state.now += 60_000;
  const next = await parent();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(capacity(), 1, "the model must be able to propose the next child before a child acquires a lane");
  assert.ok(state.reads >= 2, "a parent alone refreshes stale pressure");
  const retry = await child();
  retry.release();
  next.release();
});

test("normal system pressure allows one probe even with little reclaimable memory, warnings stop expansion", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 0, level: "normal" });
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 1);
  const main = await parent();
  const first = await child();
  first.markFirstToken();
  let interruption;
  first.setPressureHandler(error => { interruption = error; });
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(interruption, undefined);
  assert.equal(capacity(), 1);
  state.level = "warning";
  state.available = 32;
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(capacity(), 0);
  assert.equal(interruption, undefined);
  await assert.rejects(child("another"), /memory_pressure_warning/);
  state.level = "critical";
  await assert.rejects(child("third"), /memory_pressure_critical/);
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(interruption?.reason, "critical memory threshold");
  first.release();
  main.release();
  state.level = "normal";
  state.now += 17_000;
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 1, "recovery is advertised before another child exists");
  const resumed = await parent();
  const retry = await child();
  retry.release();
  resumed.release();
});

test("byte-only estimates distinguish a zero reading from missing metadata and allow one modest probe", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 0 });
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 0);
  state.available = 7;
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 1);
  const main = await parent();
  const first = await child();
  first.release();
  main.release();
});

test("sustained real overlap calibrates additional streams without crossing the configured limit", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 10, level: "normal" });
  const main = await parent();
  const first = await child();
  first.markFirstToken();
  assert.equal(capacity(), 1);
  state.available = 9.75;
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(capacity(), 1, "a single sample is insufficient to expand");
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.ok(capacity() > 1 && capacity() <= 7);
  state.available = 7;
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(capacity(), 1);
  first.release();
  main.release();
});

test("system warning overrides manual concurrency and delayed provider recovery reopens only one probe", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 30, level: "warning", configured: 3 });
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 0);
  const main = await parent();
  await assert.rejects(child(), /memory_pressure_warning/);
  state.level = "normal";
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 2);
  main.reportFailure(new Error("429 rate limited"));
  assert.equal(capacity(), 0);
  await assert.rejects(child(), { causeKind: "provider_capacity" });
  state.now += 16_001;
  assert.equal(capacity(), 1);
  const next = await child();
  next.release();
  main.release();
});

test("new Run budget refreshes pressure before the first decision and never probes for cloud", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { resolveRuntimeContextBudget } = loadTs("src/lib/runtimeContextBudget.ts");
  const { state, capacity } = pressureFixture({ available: 20, level: "warning" });
  const dependencies = { getSystemMemory: lanes.refreshModelLaneMemorySnapshot, requestJson: async () => ({}) };
  const config = localConfig();
  await resolveRuntimeContextBudget(config, dependencies);
  assert.equal(capacity(), 0);
  const hold = config => lanes.getModelLaneCapacityObservation(config).subagentCapacityReason;
  assert.equal(hold(config), "memory_pressure_warning");
  assert.equal(hold(localConfig(1)), undefined, "a configured single request is not a pressure hold");
  state.level = "normal";
  const budget = await resolveRuntimeContextBudget(config, dependencies);
  assert.equal(budget.availableMemoryBytes, 20 * 1024 ** 3);
  assert.equal(capacity(), 1);
  assert.equal(hold(config), undefined);
  assert.equal(state.reads, 2);
  state.level = "critical";
  await resolveRuntimeContextBudget(config, dependencies);
  const cloud = { ...config, activeProfile: "cloud" };
  await resolveRuntimeContextBudget(cloud, dependencies);
  assert.equal(lanes.getModelLaneCapacityObservation(cloud).maxActiveSubagents, 1);
  assert.equal(hold(cloud), undefined);
  assert.equal(hold(config), "memory_pressure_critical");
  assert.equal(capacity(), 0);
  assert.equal(state.reads, 3);
});

test("a failed live check cannot reuse a healthy estimate or permanently block the next request", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { parent, child } = pressureFixture({ available: 24, level: "normal" });
  await lanes.refreshModelLaneMemorySnapshot();
  const main = await parent();
  lanes.setModelLaneMemoryReaderForTests(async () => null);
  await assert.rejects(child(), error => error.reason === "memory_probe_unavailable");
  lanes.setModelLaneMemoryReaderForTests(async () => ({ total_bytes: 64 * 1024 ** 3, available_bytes: 24 * 1024 ** 3 }));
  const retry = await child("fresh");
  retry.release();
  main.release();
});

test("a stream estimate survives parent release, expires and respects hard limits", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 10, level: "normal" });
  const main = await parent();
  const first = await child();
  first.markFirstToken();
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  main.release();
  first.release();
  assert.equal(capacity(), 7);
  state.now += 30_001;
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(capacity(), 1);
  assert.equal(lanes.getModelLaneCapacityObservation(localConfig(1)).maxActiveSubagents, 0);
});

test("adding a cheap child cannot dilute the measured peak for an earlier stream", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 14, level: "normal" });
  const main = await parent();
  const first = await child();
  first.markFirstToken();
  state.available = 12;
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(capacity(), 2);
  const second = await child("second");
  second.markFirstToken();
  await lanes.sampleModelLaneMemoryForTests(main.laneKey);
  assert.equal(capacity(), 2);
  second.release();
  first.release();
  main.release();
});

test("a budget and a concurrent admission share only the in-flight memory read", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, capacity } = pressureFixture({ available: 26, level: "warning" });
  await Promise.all([lanes.refreshModelLaneMemorySnapshot(), lanes.refreshModelLaneMemorySnapshot()]);
  assert.equal(state.reads, 1);
  assert.equal(capacity(), 0);
  state.level = "normal";
  await lanes.refreshModelLaneMemorySnapshot();
  assert.equal(state.reads, 2);
  assert.equal(capacity(), 1);
});

test("a warm lane admits an optionalOverlap subagent even when the parent buffers native tool_calls without an early token", { timeout: 3000 }, async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  lanes.setModelLaneStaggerMsForTests(20);
  const gib = 1024 ** 3;
  let now = 500_000;
  lanes.setModelLaneClockForTests(() => now);
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_bytes: 64 * gib,
    available_bytes: 24 * gib,
    pressure_level: "normal",
  }));
  const config = localConfig();
  const parentRunId = "warm-run";

  // Step 1: cold lane finishes one parent request so the lane is warm.
  const firstParent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 16_000,
    agentKind: "parent",
    parentRunId,
  });
  firstParent.markFirstToken();
  firstParent.release();

  // Step 2: next parent request has NOT yet emitted any decoded token.
  const secondParent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 16_000,
    agentKind: "parent",
    parentRunId,
  });
  const logs = [];
  let childAdmitted = false;
  const childPromise = lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 16_000,
    agentKind: "subagent",
    subagentId: "warm-child",
    parentRunId,
    optionalOverlap: true,
    onDebugEvent: (event, data) => logs.push({ event, ...data }),
  }).then((lease) => {
    childAdmitted = true;
    return lease;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(childAdmitted, false);
  assert.ok(logs.some((entry) => entry.decision === "queued" && entry.queueReason === "stagger_launch"));
  assert.ok(!logs.some((entry) => entry.queueReason === "cold_start_first_token"));

  now += 25;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const child = await childPromise;
  assert.equal(childAdmitted, true);
  assert.ok(logs.some((entry) => entry.decision === "admitted" && entry.overlapsParent === true));
  child.release();
  secondParent.release();
});

test("executionProviderStream marks first token on completed prompt_progress without logging first_model_progress early", () => {
  const { createRuntimeV2WireCallbacks, isPromptPrefillComplete } = loadTs(
    path.join(workspaceRoot, "src/store/runtime/executionProviderStream.ts"),
  );
  assert.equal(isPromptPrefillComplete({ processedTokens: 50, totalTokens: 100 }), false);
  assert.equal(isPromptPrefillComplete({ processedTokens: 100, totalTokens: 100 }), true);
  assert.equal(isPromptPrefillComplete({ percent: 99 }), false);
  assert.equal(isPromptPrefillComplete({ percent: 100 }), true);
  assert.equal(isPromptPrefillComplete({ processedTokens: 0, totalTokens: 0 }), false);

  let markCount = 0;
  const timings = [];
  const callbacks = createRuntimeV2WireCallbacks({
    lane: { markFirstToken: () => { markCount += 1; } },
    activity: {
      reportPromptProgress: () => {},
      reportPublicCommentary: () => {},
      requestDispatched: () => () => {},
    },
    logRequestTiming: (stage) => timings.push(stage),
    appendStreamedText: () => {},
  })("initial");

  callbacks.onLifecycle?.({ phase: "prompt_progress", processedTokens: 50, totalTokens: 100, percent: 50 });
  assert.equal(markCount, 0);
  callbacks.onLifecycle?.({ phase: "prompt_progress", processedTokens: 100, totalTokens: 100, percent: 100 });
  assert.equal(markCount, 1);
  assert.ok(!timings.includes("first_model_progress"), "prefill completion must not emit first_model_progress");
  callbacks.onLifecycle?.({ phase: "model_progress" });
  assert.equal(markCount, 2);
  assert.ok(timings.includes("first_model_progress"));
});

test("memory snapshot stays valid across a 10s turn without falling back to the 2-request fallback limit", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, parent, child, capacity } = pressureFixture({ available: 21 });
  const config = localConfig();
  const main = await parent();
  const first = await child("warm-confirm");
  first.markFirstToken();
  assert.equal(capacity(), 6);
  first.release();
  main.release();
  // Let the post-release background refresh settle before simulating a 10s gap between turns.
  await new Promise((resolve) => setImmediate(resolve));

  // Wait 10s between turns (below MEMORY_SNAPSHOT_TTL_MS = 15s, above old 4s TTL).
  state.now += 10_000;
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 7);
  assert.equal(capacity(), 6);
  const readsBefore = state.reads;

  await lanes.ensureFreshModelLaneMemorySnapshot(config);
  assert.equal(state.reads, readsBefore, "fresh snapshot within 15s must not re-probe");
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 7);

  // Past 15s TTL, snapshot expires and falls back until refreshed.
  state.now += 5_001;
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 2);
  await lanes.ensureFreshModelLaneMemorySnapshot(config);
  assert.equal(state.reads, readsBefore + 1);
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 7);
});

test("ensureFreshModelLaneMemorySnapshot refreshes stale local snapshots, no-ops for fresh or cloud, and never throws", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state, capacity } = pressureFixture({ available: 24, level: "normal" });
  const config = localConfig();
  const cloud = { ...config, activeProfile: "cloud" };

  await lanes.ensureFreshModelLaneMemorySnapshot(null);
  await lanes.ensureFreshModelLaneMemorySnapshot(undefined);
  await lanes.ensureFreshModelLaneMemorySnapshot(cloud);
  assert.equal(state.reads, 0);

  await lanes.ensureFreshModelLaneMemorySnapshot(config);
  assert.equal(state.reads, 1);
  assert.equal(capacity(), 1);

  // Still fresh at 10s -> no-op.
  state.now += 10_000;
  await lanes.ensureFreshModelLaneMemorySnapshot(config);
  assert.equal(state.reads, 1);

  // Stale at 15.001s -> refreshes even if probe fails, without throwing.
  state.now += 5_001;
  let failedReads = 0;
  lanes.setModelLaneMemoryReaderForTests(async () => {
    failedReads += 1;
    throw new Error("probe unavailable");
  });
  await assert.doesNotReject(() => lanes.ensureFreshModelLaneMemorySnapshot(config));
  assert.equal(failedReads, 1);

  // Valid recovery afterward.
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_bytes: 64 * 1024 ** 3,
    available_bytes: 24 * 1024 ** 3,
    pressure_level: "normal",
  }));
  await lanes.ensureFreshModelLaneMemorySnapshot(config);
  assert.equal(capacity(), 1);
});

test("parent admission refreshes missing local memory and release refreshes stale local snapshots and updates active request count", async (t) => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { state } = pressureFixture({ available: 24, level: "normal" });
  const config = localConfig();
  assert.equal(lanes.getModelLaneActiveRequestCount(null), 0);
  assert.equal(lanes.getModelLaneActiveRequestCount(undefined), 0);
  assert.equal(lanes.getModelLaneActiveRequestCount(config), 0);

  // Initially null snapshot: acquiring the sole parent must still kick off a background read.
  const main = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "parent",
    parentRunId: "r1",
  });
  assert.equal(lanes.getModelLaneActiveRequestCount(config), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.reads, 1, "sole parent admission must refresh missing memory snapshot");

  // Expire the snapshot while holding the parent lease, then release.
  state.now += 15_001;
  main.release();
  assert.equal(lanes.getModelLaneActiveRequestCount(config), 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.reads, 2, "release of a local entry must refresh a stale memory snapshot");
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 2);
});

test("scheduled reads make progress between short parent requests and leave a slot for the parent", { timeout: 3000 }, async t => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const { parent } = pressureFixture({ available: 30, configured: 2 });
  const args = { agentKind: "subagent", config: localConfig(2), parentRunId: "run", optionalOverlap: "reserved" };
  const first = await lanes.acquireModelLane({ ...args, subagentId: "a" });
  const queued = [];
  const sibling = lanes.acquireModelLane({ ...args, subagentId: "b", onDebugEvent: (event, data) => {
    if (event === "model_lane_admission") queued.push(data.decision);
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queued[0], "queued");
  const main = await parent();
  main.release();
  assert.ok(!queued.includes("admitted"));
  first.release();
  (await sibling).release();
  assert.equal(queued.at(-1), "admitted");
});

test("automatic reads stop when memory no longer permits the reserved parent slot", { timeout: 3000 }, async t => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  pressureFixture({ available: 30, configured: 3, level: "critical" });
  await assert.rejects(lanes.acquireModelLane({ agentKind: "subagent", config: localConfig(3),
    subagentId: "a", parentRunId: "run", optionalOverlap: "reserved" }), /memory_pressure_critical/);
});

test("healthy repeated memory samples are suppressed until state transition or periodic summary", async t => {
  t.after(lanes.resetModelLaneCoordinatorForTests);
  const gib = 1024 ** 3;
  const fixture = pressureFixture({ available: 28, configured: 8, level: "normal" });
  const events = [];
  const parentLease = await lanes.acquireModelLane({
    config: localConfig(8),
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "parent",
    parentRunId: "run",
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  parentLease.markFirstToken();

  // First admission probe logs, then 9 consecutive healthy overlap/admission probes within <30s stay silent.
  const childLease = await lanes.acquireModelLane({
    config: localConfig(8),
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "c1",
    parentRunId: "run",
    optionalOverlap: true,
    onDebugEvent: (event, data) => events.push({ event, data }),
  });
  for (let i = 0; i < 9; i++) {
    fixture.state.now += 2_000;
    assert.equal(await lanes.sampleModelLaneMemoryForTests(parentLease.laneKey, 10_000), true);
  }
  const healthySamplesBeforeTransition = events.filter(e => e.event === "memory_pressure_sample");
  // D-4: Only initial admission logs; all 10 healthy overlap samples remain suppressed until threshold/transition.
  assert.equal(healthySamplesBeforeTransition.length, 1);

  // Pressure transition immediately logs with suppressedHealthySamples summary.
  fixture.state.level = "warning";
  fixture.state.available = 8;
  fixture.state.now += 2_000;
  assert.equal(await lanes.sampleModelLaneMemoryForTests(parentLease.laneKey, 10_000), false);
  const warningSample = events.filter(e => e.event === "memory_pressure_sample").at(-1);
  assert.equal(warningSample.data.pressureLevel, "warning");
  assert.equal(warningSample.data.action, "hold");
  assert.equal(warningSample.data.suppressedHealthySamples, 9);
  assert.equal(warningSample.data.suppressedMinAvailableBytes, 28 * gib);

  // Recovery back to normal also logs immediately.
  fixture.state.level = "normal";
  fixture.state.available = 28;
  fixture.state.now += 2_000;
  assert.equal(await lanes.sampleModelLaneMemoryForTests(parentLease.laneKey, 10_000), true);
  const recoveredSample = events.filter(e => e.event === "memory_pressure_sample").at(-1);
  assert.equal(recoveredSample.data.pressureLevel, "normal");
  assert.equal(recoveredSample.data.action, "sample");

  childLease.release();
  parentLease.release();
});
