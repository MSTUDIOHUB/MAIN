import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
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
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) return loadTs(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(module.exports, module, runtimeRequire);
  cache.set(normalized, module.exports);
  return module.exports;
}

const { runRuntimeV2ChatLoop } = loadTs(
  path.join(workspaceRoot, "src/lib/runtime/chat.ts"),
);
const { buildRuntimeV2ChatIdentities } = loadTs(
  path.join(workspaceRoot, "src/store/runtime/chatRunner.ts"),
);
const runtime = loadTs(path.join(workspaceRoot, "src/lib/runtime/index.ts"));

const turn = {
  workspaceKey: "/fixture",
  sessionKey: "session-chat",
  sessionEpoch: "epoch-chat",
  clientSubmissionId: "submission-chat",
  turnId: "turn-chat",
};
const run = {
  sessionKey: "session-chat",
  sessionEpoch: "epoch-chat",
  turnId: "turn-chat",
  runId: "run-chat",
  parentRunId: null,
  attemptId: "run-chat",
};

function harness(providerResults, options = {}) {
  let revision = 0;
  let clock = options.clock ?? 100;
  let ordinal = 0;
  let aggregate = null;
  const projections = [];
  const requests = [];
  let toolCalls = 0;
  let schedulerCalls = 0;
  let providerCalls = 0;
  const abort = options.abort || new AbortController();
  const ports = {
    checkpoint: {
      async load() { return null; },
      async append({ event }) {
        aggregate = runtime.transition(aggregate, event);
        revision += 1;
        return {
          disposition: "committed",
          checkpoint: {
            schemaVersion: runtime.RUNTIME_V2_CHECKPOINT_SCHEMA_VERSION,
            revision,
            aggregate,
            updatedAt: clock,
          },
        };
      },
    },
    provider: {
      async request({ command }) {
        requests.push(command);
        providerCalls += 1;
        if (!providerResults.length) {
          abort.abort();
          throw new Error("Read-only fixture provider responses exhausted.");
        }
        const value = providerResults.shift();
        if (value instanceof Error) throw value;
        if (typeof value === "function") return value({ abort, advance: (ms) => { clock += ms; } });
        return value || { visibleText: "", toolCalls: [], diagnostics: [] };
      },
    },
    tool: {
      async execute(input) {
        toolCalls += 1;
        if (options.toolExecute) return options.toolExecute(input);
        throw new Error("tool port must be unreachable");
      },
    },
    scheduler: {
      prepareSchedule: options.prepareSchedule,
      async execute(input) {
        schedulerCalls += 1;
        if (options.schedulerExecute) return options.schedulerExecute(input);
        throw new Error("scheduler port must be unreachable");
      },
    },
    projection: {
      async publish(value) { projections.push(value); },
    },
    clockId: {
      now: () => clock,
      nextId: (scope) => `${scope}-${++ordinal}`,
      nextIdempotencyKey: ({ run: owner, kind }) => `${owner.runId}:${kind}:${++ordinal}`,
    },
  };
  return {
    abort,
    ports,
    projections,
    requests,
    read: () => ({ aggregate, providerCalls, toolCalls, schedulerCalls }),
    now: () => clock,
    advance: (ms) => { clock += ms; },
  };
}

const progress = loadTs(path.join(workspaceRoot, "src/lib/runtime/readOnlyProgress.ts"));
const history = loadTs(path.join(workspaceRoot, "src/store/runtime/readOnlyHistory.ts"));
const providerHistory = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderHistory.ts"));
const types = loadTs(path.join(workspaceRoot, "src/store/runtime/executionTypes.ts"));
const network = loadTs(path.join(workspaceRoot, "src/lib/networkRead.ts"));
const token = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
const auth = loadTs(path.join(workspaceRoot, "src/store/runtime/executionAuthorizationContext.ts"));
const toolPolicy = loadTs(path.join(workspaceRoot, "src/store/runtime/executionAuthorization.ts"));
const requestPolicy = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderRequestPolicy.ts"));
const enabled = { enabled: true, provider: "bing" };
const answer = { visibleText: "根据已取得的资料给出完整回答。", toolCalls: [], diagnostics: [] };
const resultData = (query, snippet = "same fact", url = "https://example.com/source") => ({ query, results: [{ url, title: "Source", snippet }] });
const call = (id, query) => ({ visibleText: "", toolCalls: [{ id, name: "web_search", arguments: { query } }], diagnostics: [] });
const runLoop = (h, extra = {}) => runRuntimeV2ChatLoop({ ports: h.ports, turn, run, objective: "查阅资料并回答", signal: h.abort.signal, now: h.now, networkRead: enabled, ...extra });
function receipt(command, data, extra = {}) {
  return { type: "tool.completed", run: command.run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [{ id: `E${command.payload.toolCallId.replace(/\D/g, "") || 1}`, kind: "tool", target: "query", version: progress.readOnlyEvidenceVersion("web_search", data) }], modelContent: JSON.stringify(data), ...extra };
}

test("framework analysis ends on the first complete Canvas reply after source reads, without a mutation receipt", async () => {
  const load = createTsModuleLoader({ "./streaming": {} });
  const { normalizePreflightResult } = load("src/lib/intentPreflight.ts");
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtime/submissionContext.ts");
  const objective = "总结当前框架结构的代码，在canvas中绘制关系图";
  const semantic = { objective, workType: "investigate", answerFormat: "canvas",
    requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] };
  const preflight = normalizePreflightResult({ semantic }, "zh", undefined, undefined, objective);
  assert.equal(preflight.intent, "analyze");
  const admission = resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: preflight.intent, semanticIntent: preflight.semantic,
    requiredCapabilities: preflight.semantic.requiredCapabilities, effectiveCommandDirective: preflight.commandDirective,
  }, objective);
  assert.equal(admission.completionRequirement, undefined);
  const files = ["Bootstrap", "MFrameworkApp", "IMFrameworkModule", "ServiceBase", "EventBus", "PoolService"];
  const reads = files.map((name, index) => ({
    visibleText: "", diagnostics: [],
    toolCalls: [{ id: `read-${index}`, name: "read_file", arguments: { path: `Runtime/${name}.cs` } }],
  }));
  const text = [
    "Bootstrap 负责初始化框架。", "", "| 类型 |", "| --- |", "| MFrameworkApp |", "",
    "```present_canvas",
    JSON.stringify({ view: "diagram", title: "框架结构", nodes: [{ id: "a", title: "Bootstrap" },
      { id: "b", title: "MFrameworkApp" }], edges: [{ from: "a", to: "b", label: "Initialize" }] }),
    "```",
  ].join("\n");
  const h = harness([...reads, { ...answer, visibleText: text }], {
    toolExecute: ({ command }) => {
      const target = command.payload.arguments.path;
      return receipt(command, { path: target }, {
        evidence: [{ id: command.payload.toolCallId, kind: "source", target, version: "v1" }],
      });
    },
  });
  const { aggregate, resultKind } = await runLoop(h, { strategy: preflight.intent, objective: admission.objective, networkRead: undefined });
  assert.equal(resultKind, "success");
  assert.equal(h.read().toolCalls, reads.length);
  assert.equal(h.read().providerCalls, reads.length + 1);
  assert.equal(aggregate.events.some(e => e.type === "soft_signal.observed" && e.signal === "no_tool_call"), false);
  assert.equal(aggregate.events.filter(e => e.type === "turn.completed").length, 1);
  assert.deepEqual(h.projections.filter(p => p.audience === "final").map(p => p.projection.markdown), [text]);
});

test("search recovery keeps authorized source reads available until the answer is complete", async () => {
  const fetch = { visibleText: "", toolCalls: [{ id: "f4", name: "web_fetch", arguments: { url: "https://example.com/source" } }], diagnostics: [] };
  const h = harness([call("s1", "one"), call("s2", "two"), call("s3", "three"), fetch, answer], {
    toolExecute: ({ command }) => receipt(command, command.payload.toolName === "web_fetch"
      ? { url: "https://example.com/source", content: "verified source fact" }
      : resultData(command.payload.arguments.query)),
  });
  const result = await runLoop(h);
  assert.equal(result.resultKind, "success");
  assert.equal(h.requests[3].payload.mode, "chat");
  assert.equal(h.requests[3].payload.recoveryPressure.reason, "non_novel_evidence");
  assert.equal(h.requests[3].payload.conclusionKind, undefined);
  const tools = auth.providerToolDefinitionsForCommand({ get: () => ({ config: {} }), context: { runtimeRunIntent: "respond", runWorkspace: "", networkRead: enabled, turnId: turn.turnId }, live: types.createRuntimeV2LiveExecutionState() }, h.requests[3]);
  assert.ok(tools.some((tool) => tool.function.name === "web_fetch"));
  assert.equal(h.read().toolCalls, 4);
});

test("analyze defers a premature wait, does independent work, auto-joins once and finishes without polling", async () => {
  const { deriveProactiveCollaboration } = loadTs(path.join(workspaceRoot, "src/store/runtime/proactiveSubagents.ts"));
  const { runtimeV2ModelSelectedSubagentCandidate } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionSubagentCandidate.ts"));
  const { createRuntimeV2SchedulerPort } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionSchedulerPort.ts"));
  const live = types.createRuntimeV2LiveExecutionState();
  const logs = [];
  const scheduler = createRuntimeV2SchedulerPort({ live, context: { readOnlyStrategy: "analyze", turnId: turn.turnId },
    get: () => ({}), now: () => h.now(), logStoreEvent: name => logs.push(name) });
  const calls = (...toolCalls) => ({ visibleText: "", toolCalls, diagnostics: [] });
  const report = { id: "child:E1", kind: "source", target: "src/parser.ts", version: "v1" };
  const summary = "The parser rejects missing headers [child:E1].";
  const reads = [];
  const h = harness([
    calls({ id: "tasks", name: "update_tasks", arguments: { tasks: [
      { title: "Investigate import failure", kind: "inspect", status: "pending", targets: ["src/parser.ts"] },
      { title: "Assess error messages", kind: "inspect", status: "in_progress", targets: ["ui/errors.ts"] },
    ] } }),
    calls({ id: "wait", name: "wait_subagents", arguments: { subagent_ids: "parser", dependency: "Need the cause to evaluate errors" } }),
    calls({ id: "read", name: "read_file", arguments: { path: "ui/errors.ts" } }),
    { ...answer, visibleText: "The parser rejects missing headers [A.F1]. The UI only shows a generic message." },
  ], {
    toolExecute: ({ command }) => {
      if (command.payload.toolName === "update_tasks") return receipt(command, command.payload.arguments, { evidence: [] });
      reads.push(command.payload.arguments.path);
      h.advance(800);
      const job = h.read().aggregate.subagents[0];
      live.childTelemetry.set(job.id, { closedAt: h.now(), firstTokenAt: null });
      live.childRuns.set(job.id, Promise.resolve({ job, status: "completed", summary, evidence: [report],
        report: runtime.compileRuntimeV2SubagentTextReport({ summary, evidence: [report] }), inheritedEvidence: [] }));
      return receipt(command, {}, { modelContent: "showError('Import failed')",
        evidence: [{ id: "E1", kind: "source", target: "ui/errors.ts", version: "v1" }] });
    },
    prepareSchedule: async ({ command }) => ({
      type: "subagents.scheduled", run: command.run, maxActiveSubagents: 1,
      jobs: runtime.scheduleRuntimeV2Subagents({ parentRun: command.run, maxActiveJobs: 1, requestedAt: h.now(),
        nextId: () => "parser", candidates: [runtimeV2ModelSelectedSubagentCandidate(command)] }).jobs,
    }),
    schedulerExecute: async input => {
      if (input.command.kind === "schedule_subagents") {
        return [{ type: "subagent.telemetry", run, telemetry: { jobId: "parser", phase: "request_opened", at: h.now() } }];
      }
      if (h.read().schedulerCalls > 3) { h.abort.abort(); return []; }
      return scheduler.execute(input);
    },
  });
  const result = await runLoop(h, { strategy: "analyze", decisionInput: state => ({
    subagentPreference: "preferred", subagentCapacity: 1, subagentRequestMode: "parallel",
    settledSubagentJobIds: [...live.childTelemetry.keys()],
    proactiveCollaboration: deriveProactiveCollaboration({ state, preference: "preferred", capacity: 1,
      requestMode: "parallel", workspace: turn.workspaceKey, now: h.now() }),
  }) });
  assert.equal(result.resultKind, "success");
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[0].payload.automaticDelegation, true);
  assert.equal(h.requests[0].payload.modelDelegationAllowed, true);
  assert.equal(h.requests[1].payload.parentTask.title, "Assess error messages");
  assert.equal(h.requests[2].payload.recoveryPressure, undefined);
  assert.deepEqual(reads, ["ui/errors.ts"]);
  assert.deepEqual(logs.filter(name => ["runtime_v2_subagent_wait_deferred", "runtime_v2_subagent_auto_join"].includes(name)),
    ["runtime_v2_subagent_wait_deferred", "runtime_v2_subagent_auto_join"]);
  for (const type of ["subagents.scheduled", "subagent.completed", "subagent.handoff_delivered", "subagent.handoff_applied",
    "run.completed", "turn.completed"]) assert.equal(result.aggregate.events.filter(e => e.type === type).length, 1, type);
  assert.equal(result.aggregate.events.filter(e => e.type === "projection.published" && e.projection.kind === "final").length, 1);
});

test("analyze joins an active child after a valid parent draft and regenerates the answer from its handoff", async () => {
  let joined = false;
  let schedulerAttempts = 0;
  const childEvidence = { id: "child-review:E1", kind: "subagent", target: "src/source.ts", version: "source-v1" };
  const childReport = runtime.compileRuntimeV2SubagentReport({ evidence: [childEvidence], draft: {
    summary: "The source implementation omits a required error path.",
    findings: [{ severity: "blocking", statement: "src/source.ts:2 omits a required error path.", evidence_ids: [childEvidence.id] }],
    unresolved: [],
  } });
  const completedAnswer = { visibleText: "严重问题：src/source.ts:2 缺少必要的错误处理[A.F1]。", toolCalls: [], diagnostics: [] };
  const surface = loadTs(path.join(workspaceRoot, "src/store/runtime/providerToolSurface.ts"));
  const { deriveProactiveCollaboration } = loadTs(path.join(workspaceRoot, "src/store/runtime/proactiveSubagents.ts"));
  const { runtimeV2ModelSelectedSubagentCandidate } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionSubagentCandidate.ts"));
  const { createRuntimeV2SchedulerPort } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionSchedulerPort.ts"));
  const { ensureVersionedReadFileResultForModel } = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  const live = types.createRuntimeV2LiveExecutionState();
  const scheduler = createRuntimeV2SchedulerPort({ live, context: { readOnlyStrategy: "analyze", turnId: turn.turnId },
    get: () => ({}), now: () => 100, logStoreEvent() {} });
  const assertReportGuidance = (messages) => {
    const handoff = String(messages.find(message => String(message.content).startsWith("[runtime-v2 context: child:child-review]"))?.content);
    assert.match(handoff, /\[A\.F1\] \[BLOCKING\] src\/source\.ts:2 omits a required error path/);
    assert.match(handoff, /Give exact locations, severity and evidence for confirmed issues/);
    assert.doesNotMatch(handoff, /resolve_review_finding|repair confirmed defects/);
  };
  const h = harness([
    { visibleText: "", toolCalls: [
      { id: "initial-read-parent", name: "read_file", arguments: { path: "src/main.ts" } },
      { id: "initial-read-child", name: "read_file", arguments: { path: "src/source.ts" } },
    ], diagnostics: [] },
    () => {
      assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(h.requests[0].payload), true);
      assert.deepEqual(h.requests[0].payload.delegationHints, []);
      assert.equal(schedulerAttempts, 0, "the parent can choose to read first");
      const request = h.requests[1];
      const tools = auth.providerToolDefinitionsForCommand({
        get: () => ({ config: {} }), context: { runtimeRunIntent: "analyze", runWorkspace: turn.workspaceKey, turnId: turn.turnId },
        live: types.createRuntimeV2LiveExecutionState(),
      }, request);
      assert.ok(tools.some(tool => tool.function.name === "spawn_subagent"), "the actual provider surface exposes the source-backed proposal");
      const source = request.payload.delegationSourceTargets.find(target => target.path === "src/source.ts");
      const decisionBatch = surface.boundRuntimeV2ProviderToolCalls([
        { id: "spawn-child", name: "spawn_subagent", arguments: {
          name: "Source reviewer", role: "Review source contracts", task_kind: "review", access_mode: "read",
          objective: "Review the source contract", required_paths: source.path, evidence_refs: source.id,
          parent_paths: "src/main.ts", parent_work: "Review main entry and ownership", success_criteria: "Return exact file evidence",
        } },
        { id: "parent-read-1", name: "read_file", arguments: { path: "README.md" } },
        { id: "parent-read-2", name: "read_file", arguments: { path: "src/main.ts" } },
      ], new Set(), new Set(), { maxSpawnSubagents: 1 });
      return { visibleText: "", toolCalls: decisionBatch.accepted, diagnostics: [] };
    },
    () => {
      assert.equal(h.read().toolCalls, 4, "the decision's independent reads execute before another provider request");
      return { visibleText: "交接前的完整父线程答复。", toolCalls: [], diagnostics: [] };
    },
    ({ abort }) => {
      // Bound the failing fixture: an unnecessary provider request before
      // joining cannot spin forever while the child is still in flight.
      if (!joined) abort.abort();
      assertReportGuidance(live.messages);
      return completedAnswer;
    },
    ({ abort }) => { abort.abort(); return { visibleText: "", toolCalls: [], diagnostics: [] }; },
  ], {
    toolExecute: ({ command }) => {
      const path = command.payload.arguments.path;
      const version = `sha256-${"a".repeat(64)}`;
      return receipt(command, {}, {
        modelContent: ensureVersionedReadFileResultForModel(path, `Source fact for ${path}`, version),
        evidence: [{ id: `E-${command.payload.toolCallId}`, kind: "source", target: path, version }],
      });
    },
    prepareSchedule: async ({ command }) => {
      assert.match(command.payload.proactiveKey, /^[a-f0-9]{64}$/);
      assert.equal(command.payload.optionalSourceVersions.length, 2);
      const candidate = runtimeV2ModelSelectedSubagentCandidate(command);
      return { type: "subagents.scheduled", run: command.run, maxActiveSubagents: 1,
        jobs: runtime.scheduleRuntimeV2Subagents({
          parentRun: command.run, maxActiveJobs: 1, requestedAt: 100,
          nextId: () => "child-review", candidates: [candidate],
        }).jobs };
    },
    schedulerExecute: async ({ command, scheduledSubagents }) => {
      const job = scheduledSubagents[0];
      // A broken join adapter must fail this finite fixture promptly too.
      if (++schedulerAttempts > 2) { h.abort.abort(); return []; }
      if (command.kind === "schedule_subagents") return [{ type: "subagent.telemetry", run: command.run, telemetry: { jobId: job.id, phase: "request_opened", at: 100 } }];
      assert.equal(command.kind, "join_subagents");
      assert.deepEqual(command.payload.jobIds, ["child-review"]);
      const beforeJoin = { ...h.read().aggregate, scheduledCommands: [] };
      assert.equal(progress.latestReadOnlyAnswer(beforeJoin), "", "a pending child draft cannot pass the ordinary acceptance gate");
      assert.equal(progress.latestReadOnlyAnswer(beforeJoin, { allowPendingChildJoin: true }), "交接前的完整父线程答复。");
      joined = true;
      live.childRuns.set(job.id, Promise.resolve({ job, status: "completed", summary: childReport.summary,
        evidence: [childEvidence], report: childReport, inheritedEvidence: [] }));
      return scheduler.execute({ command, run: command.run, signal: h.abort.signal, scheduledSubagents });
    },
  });
  const result = await runLoop(h, { strategy: "analyze", subagentRequirement: "optional", decisionInput: (state) => ({
    subagentPreference: "allowed", subagentCapacity: 1, subagentRequestMode: "parallel",
    proactiveCollaboration: deriveProactiveCollaboration({ state, preference: "allowed", capacity: 1,
      requestMode: "parallel", workspace: turn.workspaceKey, now: h.now() }),
  }) });
  assert.equal(result.resultKind, "success");
  assert.equal(h.requests.length, 4);
  assert.deepEqual(result.aggregate.events.filter((event) => event.type === "command.scheduled").map((event) => event.command.kind),
    ["request_model", "execute_tool", "execute_tool", "request_model", "schedule_subagents", "execute_tool", "execute_tool", "request_model", "join_subagents", "request_model", "finalize_turn"]);
  assert.equal(h.requests.at(-1).payload.mode, "analyze", "joining must preserve ordinary read authority");
  const restoredLive = types.createRuntimeV2LiveExecutionState();
  history.restoreReadOnlyHistory(restoredLive, result.aggregate);
  assertReportGuidance(restoredLive.messages);
  assert.equal(progress.latestReadOnlyAnswer({ ...result.aggregate, terminalOutcome: null }), completedAnswer.visibleText);
  const adoption = result.aggregate.events.find((event) => event.type === "subagent.handoff_applied");
  const parentResponse = result.aggregate.events.find((event) => event.eventId === adoption.sourceEventId);
  assert.deepEqual(adoption.findingRefs, ["A.F1"]);
  assert.deepEqual(adoption.evidenceIds, [childEvidence.id]);
  assert.equal(adoption.source, "provider_result");
  assert.equal(parentResponse.result.visibleText, completedAnswer.visibleText);
  const mismatchedAdoption = { ...result.aggregate, events: result.aggregate.events.map((event) => event === adoption ? { ...event, sourceEventId: "different-parent-response" } : event) };
  assert.equal(progress.latestReadOnlyAnswer(mismatchedAdoption), "", "an adoption for another parent response must not validate this answer");
  const newerDelivery = { ...result.aggregate, events: [...result.aggregate.events, { ...adoption, type: "subagent.handoff_delivered", eventId: "newer-handoff" }] };
  assert.equal(progress.latestReadOnlyAnswer(newerDelivery), "", "a newer child handoff invalidates the old synthesis");
  assert.equal(result.aggregate.events.filter((event) => event.type === "run.completed").length, 1);
  assert.equal(result.aggregate.events.filter((event) => event.type === "turn.completed").length, 1);
  assert.equal(result.aggregate.events.filter((event) => event.type === "projection.published" && event.projection.kind === "final").length, 1);
});

test("analyze lets the parent take over a slow child even when the join returns status without a report", async () => {
  for (const [status, delivered] of [["degraded", false], ["failed", false], ["degraded", true], ["failed", true]]) {
    const evidence = status === "degraded"
      ? [{ id: "slow-child:E1", kind: "subagent", target: "src/source.ts", version: "v1" }]
      : [];
    const h = harness([
      { visibleText: "", diagnostics: [], toolCalls: [{ id: "spawn", name: "spawn_subagent", arguments: { objective: "Review source" } }] },
      { visibleText: "", diagnostics: [], toolCalls: [{ id: "wait", name: "wait_subagents", arguments: { subagent_ids: "slow-child" } }] },
      answer,
    ], {
      prepareSchedule: async ({ command }) => ({
        type: "subagents.scheduled", run: command.run, maxActiveSubagents: 1,
        jobs: runtime.scheduleRuntimeV2Subagents({
          parentRun: command.run, maxActiveJobs: 1, requestedAt: h.now(), nextId: () => "slow-child",
          candidates: [{ scopeKey: "source", taskKind: "explore", accessMode: "read", objective: "Review source", allowedPaths: ["src/source.ts"], sourceToolCallId: command.payload.toolCallId }],
        }).jobs,
      }),
      schedulerExecute: async ({ command, scheduledSubagents }) => {
        const job = scheduledSubagents[0];
        if (command.kind === "schedule_subagents") return [{ type: "subagent.telemetry", run: command.run, telemetry: { jobId: job.id, phase: "request_opened", at: h.now() } }];
        assert.equal(command.kind, "join_subagents");
        // The production incident waited eleven minutes for report repair.
        // A failed child still resolves a delegated obligation for takeover.
        h.advance(11 * 60_000);
        return [
          { type: "subagent.telemetry", run: command.run, telemetry: { jobId: job.id, phase: "closed", at: h.now() } },
          { type: "subagent.completed", run: command.run, jobId: job.id, status, summary: "Parent must take over.", evidence },
          ...(delivered ? [{ type: "subagent.handoff_delivered", run: command.run, jobId: job.id, contextEntryId: `child:${job.id}`, evidenceIds: evidence.map((item) => item.id) }] : []),
        ];
      },
    });
    const result = await runLoop(h, { strategy: "analyze", decisionInput: () => ({ subagentPreference: "allowed", subagentCapacity: 1 }) });
    assert.equal(result.resultKind, "success", `${status} must return work to the parent`);
    assert.equal(h.requests.length, 3);
    assert.equal(h.requests[1].payload.recoveryPressure, undefined, "successful scheduling is orchestration progress");
    assert.equal(h.requests[2].payload.recoveryPressure, undefined, "the resolved child is a new parent decision boundary");
    assert.equal(result.aggregate.subagents[0].status, status);
    assert.equal(result.aggregate.subagents[0].report, null, "takeover does not fabricate a child report");
    assert.equal(result.aggregate.events.filter((event) => event.type === "run.completed").length, 1);
    assert.equal(result.aggregate.events.filter((event) => event.type === "turn.completed").length, 1);
    assert.equal(result.aggregate.events.filter((event) => event.type === "projection.published" && event.projection.kind === "final").length, 1);
  }
});

test("replayed child completions and deliveries cannot repeatedly renew read-only recovery", () => {
  const completed = { type: "subagent.completed", jobId: "child", status: "degraded", evidence: [] };
  const handoff = { type: "subagent.handoff_delivered", jobId: "child", evidenceIds: ["child:E1"] };
  const events = [
    { ...completed, at: 1 },
    { ...handoff, at: 1 },
    { type: "provider.responded", at: 2, result: { visibleText: "", toolCalls: [], diagnostics: [] } },
    { ...completed, at: 3 },
    { ...handoff, at: 3 },
  ].map((event, sequence) => ({ ...event, sequence }));
  const recovery = progress.deriveReadOnlyRecoveryWindow({ events, pendingToolCalls: [], scheduledCommands: [] });
  assert.equal(recovery.startedAt, 2);
  assert.equal(recovery.pressure.occurrence, 1);
});

test("network permission is frozen and absent/invalid legacy snapshots stay disabled", () => {
  const state = { webSearchEnabled: true, webSearchProvider: "bing" };
  const policy = network.captureNetworkRead(state);
  state.webSearchEnabled = false;
  state.webSearchProvider = "baidu";
  assert.deepEqual(policy, { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: 5 });
  assert.equal(Object.isFrozen(policy), true);
  assert.equal(network.normalizeNetworkRead(undefined).enabled, false);
  assert.equal(network.normalizeNetworkRead({ enabled: true, provider: "invalid" }).enabled, false);
});

test("new web selections default to Yahoo while explicit providers and offline restores retain their scope", () => {
  assert.equal(network.DEFAULT_WEB_SEARCH_PROVIDER, "yahoo");
  assert.deepEqual(network.captureNetworkRead({ webSearchEnabled: true }), { version: 2, enabled: true, provider: "yahoo", engines: ["yahoo"], maxResults: 5 });
  for (const provider of ["quark", "yahoo", "duckduckgo", "bing", "baidu"]) {
    assert.deepEqual(network.normalizeNetworkRead({ enabled: true, provider }), { enabled: true, provider });
    assert.deepEqual(network.captureNetworkRead({ webSearchEnabled: false, webSearchProvider: provider }), { version: 2, enabled: false, provider, engines: [provider], maxResults: 5 });
  }
  assert.deepEqual(network.normalizeNetworkRead(undefined), { version: 2, enabled: false, provider: "yahoo", engines: ["yahoo"], maxResults: 5 });
  assert.deepEqual(network.normalizeNetworkRead({ enabled: true, provider: "invalid" }), { version: 2, enabled: false, provider: "yahoo", engines: ["yahoo"], maxResults: 5 });
});

test("search version ignores query spelling, result order and tracking URLs but keeps changed facts", () => {
  const a = resultData("one");
  const b = resultData("two", "same fact", "https://example.com/source?utm_source=tracking#top");
  assert.equal(progress.readOnlyEvidenceVersion("web_search", a), progress.readOnlyEvidenceVersion("web_search", b));
  assert.notEqual(progress.readOnlyEvidenceVersion("web_search", a), progress.readOnlyEvidenceVersion("web_search", resultData("one", "new fact")));
  assert.notEqual(progress.readOnlyEvidenceVersion("web_fetch", { final_url: "https://example.com", content: "fact", truncated: true }), progress.readOnlyEvidenceVersion("web_fetch", { final_url: "https://example.com", content: "fact", truncated: false }));
});

test("Bing tracking identity and unverified reader pages cannot mint fresh source versions", () => {
  const target = "https://example.com/source";
  const encoded = Buffer.from(target).toString("base64url");
  assert.equal(progress.normalizedEvidenceUrl(`https://www.bing.com/ck/a?p=first&u=a1${encoded}&ntb=1`), target);
  assert.equal(progress.readOnlyEvidenceVersion("web_search", resultData("one", "fact", target)), progress.readOnlyEvidenceVersion("web_search", resultData("two", "fact", `https://www.bing.com/ck/a?p=other&u=a1${encoded}`)));
  const unavailable = { url: target, content: "An error page body", retrieval: { usable: false, readerStatus: 200, originStatus: 404, directError: "HTTP 404" } };
  assert.deepEqual(progress.webEvidenceVersions("web_fetch", unavailable), []);
});

test("search discovery without reading a source cannot indefinitely renew semantic progress", async () => {
  const h = harness([call("s1", "first"), call("s2", "different"), call("s3", "another"), answer], { toolExecute: ({ command }) => receipt(command, resultData(command.payload.arguments.query, "different snippet", `https://example.com/${command.payload.arguments.query}`)) });
  await runLoop(h);
  assert.equal(h.requests.at(-1).payload.conclusionKind, undefined);
  assert.equal(h.requests.at(-1).payload.recoveryPressure.occurrence, 2);
});

test("settled non-novel batches provide recovery guidance before a real answer", async () => {
  const h = harness([call("s1", "one"), call("s2", "two"), call("s3", "three"), answer], { toolExecute: ({ command }) => receipt(command, resultData(command.payload.arguments.query)) });
  const result = await runLoop(h);
  assert.equal(result.resultKind, "success");
  assert.deepEqual(h.requests.map((item) => item.payload.mode), ["chat", "chat", "chat", "chat"]);
  assert.equal(h.requests.at(-1).payload.conclusionKind, undefined);
  assert.equal(h.requests.at(-1).payload.recoveryPressure.reason, "non_novel_evidence");
  assert.equal(h.requests.at(-1).payload.recoveryPressure.occurrence, 2);
  const order = result.aggregate.events.filter((event) => event.type === "run.completed" || (event.type === "projection.published" && event.projection.kind === "final") || event.type === "turn.completed").map((event) => event.type);
  assert.deepEqual(order, ["run.completed", "projection.published", "turn.completed"]);
});

test("replayed successes with empty evidence do not clear pressure; new evidence does", async () => {
  const fetch = (id) => ({ visibleText: "", diagnostics: [], toolCalls: [{ id, name: "web_fetch", arguments: { url: "https://example.com/source" } }] });
  const h = harness([call("s1", "one"), call("s2", "replay"), fetch("s3"), fetch("s4"), answer], { toolExecute: ({ command }) => receipt(command, command.payload.toolName === "web_fetch" ? { url: "https://example.com/source", content: "new source fact" } : resultData("ignored"), command.payload.toolCallId === "s2" ? { receiptOrigin: "replayed", evidence: [] } : {}) });
  await runLoop(h);
  assert.equal(h.requests[2].payload.recoveryPressure.occurrence, 1);
  assert.equal(h.requests[3].payload.recoveryPressure, undefined);
  assert.equal(h.requests[4].payload.recoveryPressure.occurrence, 1);
});

test("novelty counts cumulative source coverage, not a reshaped overlapping window", () => {
  const events = [];
  for (const [i, start, end] of [[1, 1, 10], [2, 11, 20], [3, 5, 15]]) {
    const command = { idempotencyKey: `t${i}`, payload: { toolCallId: `s${i}` }, kind: "execute_tool" };
    events.push({ type: "provider.responded", at: i * 10, result: { toolCalls: [{ id: `s${i}`, name: "read_file", arguments: {} }], diagnostics: [] } }, { type: "command.scheduled", command }, {
      type: "tool.completed", at: i * 10 + 1, idempotencyKey: `t${i}`, status: "succeeded", evidence: [{ id: `E${i}`, kind: "source", target: "file.ts", version: "v1" }], modelContent: `READ_FILE_RESULT\npath: file.ts\ntotalLines: 20\ntotalChars: 80\nreturnedLines: ${start}-${end}\nreturnedChars: 40\n---CONTENT START---\ncontents`,
    });
  }
  const state = { events: events.map((event, sequence) => ({ ...event, sequence })), pendingToolCalls: [], scheduledCommands: [] };
  assert.equal(progress.deriveReadOnlyRecoveryWindow(state).pressure.occurrence, 1);
});

test("slow valid answers and slow new evidence survive more than ten minutes", async () => {
  const h = harness([({ advance }) => { advance(11 * 60_000); return call("s1", "new"); }, ({ advance }) => { advance(11 * 60_000); return answer; }], { toolExecute: ({ command }) => receipt(command, resultData("new")) });
  const result = await runLoop(h);
  assert.equal(result.resultKind, "success");
  assert.equal(h.now() > 22 * 60_000, true);
});

test("a valid slow recovery response wins over the old stall lease", async () => {
  const h = harness([{ visibleText: "", toolCalls: [], diagnostics: [] }, ({ advance }) => { advance(11 * 60_000); return answer; }]);
  assert.equal((await runLoop(h)).resultKind, "success");
});

test("recovery lease exhaustion without an answer is error even with evidence", async () => {
  const h = harness([call("s1", "one"), { visibleText: "", toolCalls: [], diagnostics: [] }, ({ advance }) => { advance(11 * 60_000); return { visibleText: "", toolCalls: [], diagnostics: [] }; }], { toolExecute: ({ command }) => receipt(command, resultData("one")) });
  const stalls = [];
  const result = await runLoop(h, { logEvent: (name, data) => {
    if (name === "runtime_v2_provider_recovery_stall_reached") stalls.push(data);
  } });
  assert.equal(result.resultKind, "error");
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].runId, run.runId);
  assert.equal(stalls[0].reason, "empty_response");
  assert.equal(stalls[0].occurrence, 2);
  assert.equal(result.aggregate.events[stalls[0].startedSequence].type, "provider.responded");
});

test("an empty or truncated conclusion recovers before a truthful final answer", async () => {
  for (const final of [{ visibleText: "", toolCalls: [], diagnostics: [] }, { visibleText: "unfinished", toolCalls: [], diagnostics: [{ code: "output_truncated", message: "length", retryable: false }] }]) {
    const h = harness([{ visibleText: "", toolCalls: [], diagnostics: [] }, { visibleText: "", toolCalls: [], diagnostics: [] }, final, answer]);
    assert.equal((await runLoop(h)).resultKind, "success");
    assert.equal(h.requests.length, 4);
    assert.equal(h.requests.at(-1).payload.mode, "chat");
  }
  assert.equal(requestPolicy.runtimeV2ProviderOutputWasTruncated({ finishReason: "length", toolCallCount: 0, availableToolCount: 0 }), true);
});

test("recovery survives repeated empty responses until a valid answer within its lease", async () => {
  const h = harness([...Array(6).fill({ visibleText: "", toolCalls: [], diagnostics: [] }), answer]);
  const result = await runLoop(h);
  assert.equal(result.resultKind, "success");
  assert.equal(h.requests.length, 7);
  assert.ok(h.requests.every((request) => request.payload.mode === "chat"));
});

test("the incident's repeated action commentary cannot finish Chat", async () => {
  const commentary = "让我尝试从东方财富网获取科创板芯片指数的数据。";
  const h = harness([{ ...call("s1", "source"), visibleText: commentary }, { ...answer, visibleText: commentary }, answer], { toolExecute: ({ command }) => receipt(command, resultData("source")) });
  const result = await runLoop(h);
  assert.equal(h.requests.length, 3);
  assert.equal(result.aggregate.events.find((event) => event.type === "projection.published" && event.projection.kind === "final").projection.markdown, answer.visibleText);
  assert.equal(h.requests[2].payload.recoveryPressure.occurrence, 1);
});

test("history preserves distinct evidence and tool pairs but references duplicate Web bodies even under budget", () => {
  const pair = (id, content) => [{ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "web_fetch", arguments: "{}" } }] }, { role: "tool", tool_call_id: id, content }];
  const messages = [{ role: "system", content: "instructions" }, { role: "user", content: "old question" }, { role: "assistant", content: "old answer" }, { role: "user", content: "current question" }, ...pair("one", "A ".repeat(1000)), ...pair("two", "B ".repeat(1000)), ...pair("again", "A ".repeat(1000))];
  const affordable = history.boundReadOnlyHistory(messages, { contextLimit: 100_000, reservedOutputTokens: 4_000 });
  assert.equal(affordable.length, messages.length);
  assert.equal(affordable.find((item) => item.tool_call_id === "one").content, "A ".repeat(1000));
  assert.equal(affordable.find((item) => item.tool_call_id === "two").content, "B ".repeat(1000));
  assert.equal(JSON.parse(affordable.find((item) => item.tool_call_id === "again").content).receiptReplayOf, "one");
  assert.equal(messages.at(-1).content, "A ".repeat(1000), "canonical history remains lossless");
  const bounded = history.boundReadOnlyHistory(messages, { contextLimit: 1500, reservedOutputTokens: 300 });
  assert.ok(token.estimateMessagesTokens(bounded) <= 1200);
  for (const item of bounded.filter((item) => item.role === "tool")) assert.ok(bounded.some((candidate) => candidate.tool_calls?.some((call) => call.id === item.tool_call_id)));
  for (const item of bounded.filter((item) => item.tool_calls?.length)) for (const call of item.tool_calls) assert.ok(bounded.some((candidate) => candidate.tool_call_id === call.id));
  assert.ok(bounded.some((item) => item.content === "current question"));
  for (const item of bounded.filter((item) => item.role === "tool" && String(item.content).includes('"receiptReplayOf"'))) {
    const original = bounded.find((candidate) => candidate.tool_call_id === JSON.parse(item.content).receiptReplayOf);
    assert.ok(original && !original.content.includes('"receiptReplayOf"'), "replay references always point to a retained original body");
  }
});

test("cold restore reconstructs exact tool pairs and evidence ordinals from the ledger", async () => {
  const h = harness([call("s1", "one"), answer], { toolExecute: ({ command }) => receipt(command, resultData("one")) });
  const result = await runLoop(h);
  const live = types.createRuntimeV2LiveExecutionState();
  history.restoreReadOnlyHistory(live, result.aggregate);
  assert.ok(live.messages.some((item) => item.tool_calls?.some((call) => call.id === "s1")));
  assert.equal(live.messages.find((item) => item.tool_call_id === "s1").content, JSON.stringify(resultData("one")));
  assert.equal(live.evidenceCounter, 1);
  assert.equal(progress.deriveReadOnlyRecoveryWindow(result.aggregate), null);
});

test("Cloud thinking Analyze settles both searches and replays the exact assistant and raw IDs after restore", async () => {
  const provider = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderPort.ts"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const { projectOpenAiChatHistory, resolveOpenAiChatConnectionIdentity } = loadTs(path.join(workspaceRoot, "src/lib/openAiChatReplay.ts"));
  for (const [endpoint, model, reasoningField] of [
    ["https://api.deepseek.com/v1", "deepseek-v4-pro", "reasoning_content"],
    ["https://api.siliconflow.cn/v1", "Qwen/Qwen3-Thinking", "reasoning"],
  ]) {
    const connectionIdentity = resolveOpenAiChatConnectionIdentity({
      baseUrl: endpoint, apiKey: "fixture", apiProtocol: "openai", apiFormat: "chat_completions", provider: "OpenAI",
    });
    const native = {
      connectionIdentity,
      model,
      content: "I will search the scripts.",
      reasoningContent: " \nSearch both ways.\n ",
      reasoningField,
      toolCalls: [
        { id: "provider-glob", name: "glob_search", arguments: '{ "pattern": "**/*.cs" }' },
        { id: "provider-grep", name: "grep_search", arguments: '{ "query": "Rigidbody|AddForce" }' },
      ],
    };
    const live = types.createRuntimeV2LiveExecutionState();
    const seenTools = [];
    const h = harness([], { toolExecute: ({ command }) => {
      const message = `${command.payload.toolName} result: Ball.cs`;
      seenTools.push(command.payload.toolName);
      providerHistory.appendRuntimeV2ToolResultHistory(live, command.payload.toolCallId, message);
      return receipt(command, {}, { modelContent: message });
    } });
    const state = {
      config: { activeProfile: "cloud", cloudServers: [], cloud: { provider: "OpenAI", model, endpoint, apiKey: "fixture", toolProtocol: "native" } },
      conversationTurns: [{ id: turn.turnId, userPrompt: "Find the Rigidbody scripts." }],
    };
    const port = provider.createRuntimeV2ProviderPort({
      get: () => state, live, now: Date.now, nextId: h.ports.clockId.nextId, logStoreEvent() {},
      context: { runtimeRunIntent: "analyze", readOnlyStrategy: "analyze", runWorkspace: "/fixture", requiredCapabilities: ["workspace_read"], phaseLanguage: "en", turnId: turn.turnId },
    });
    let providerFailure;
    h.ports.provider = {
      async request(input) {
        try { return await port.request(input); }
        catch (error) { providerFailure = error; h.abort.abort(); throw error; }
      },
    };
    const encode = (messages) => projectOpenAiChatHistory(messages, {
      connectionIdentity, model, nativeTools: true, includeReasoning: true, mapMessage: ({ role, content }) => ({ role, content }),
    });
    let sent = [];
    let attempts = 0;
    const original = streaming.streamChatCompletion;
    streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools) => {
      assert.ok(tools.some(tool => tool.function.name === "glob_search"));
      if (++attempts === 1) {
        return { content: native.content, semanticContent: native.content, finishReason: "tool_calls",
          toolCalls: native.toolCalls.map((call, index) => ({ ...call, index })), providerAssistantReplay: native };
      }
      sent = encode(messages).filter(message => message.role === "tool" || message.tool_calls?.length);
      return { content: "Ball.cs contains the Rigidbody code.", semanticContent: "Ball.cs contains the Rigidbody code.",
        finishReason: "stop", toolCalls: [],
        providerAssistantReplay: { connectionIdentity, model, content: "Ball.cs contains the Rigidbody code.", reasoningContent: "Both reads agree. ", reasoningField, toolCalls: [] } };
    };
    try {
      const result = await runLoop(h, { strategy: "analyze" });
      if (providerFailure) throw providerFailure;
      assert.equal(result.resultKind, "success");
      assert.equal(attempts, 2);
      assert.deepEqual(seenTools, ["glob_search", "grep_search"]);
      assert.deepEqual(sent, [
        { role: "assistant", content: native.content, [reasoningField]: native.reasoningContent,
          tool_calls: native.toolCalls.map(({ id, name, arguments: raw }) => ({ id, type: "function", function: { name, arguments: raw } })) },
        { role: "tool", content: "glob_search result: Ball.cs", tool_call_id: "provider-glob" },
        { role: "tool", content: "grep_search result: Ball.cs", tool_call_id: "provider-grep" },
      ]);
      const replayed = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(result.aggregate.events)));
      const restored = types.createRuntimeV2LiveExecutionState();
      history.restoreReadOnlyHistory(restored, replayed);
      assert.deepEqual(encode(restored.messages).filter(message => message.role === "tool" || message.tool_calls?.length), sent);
      assert.equal(encode(restored.messages).at(-1)?.[reasoningField], "Both reads agree. ");
      const projections = result.aggregate.events.filter(event => event.type === "projection.published").map(event => event.projection);
      assert.equal(projections.filter(projection => projection.kind === "final").length, 1);
      assert.ok(projections.every(projection => !projection.markdown.includes(native.reasoningContent.trim())));
    } finally { streaming.streamChatCompletion = original; }
  }
});

test("Chat tools use the snapshot, reject workspace tools, and conclude has an empty surface", async () => {
  let state = { config: {}, webSearchEnabled: false };
  const input = { get: () => state, context: { runtimeRunIntent: "respond", runWorkspace: "", networkRead: enabled, turnId: turn.turnId }, live: types.createRuntimeV2LiveExecutionState() };
  const names = auth.providerToolDefinitionsForCommand(input, { payload: { mode: "chat" } }).map((item) => item.function.name);
  assert.ok(names.includes("web_search") && names.includes("web_fetch"));
  assert.ok(names.every((name) => ["load_skill", "tool_search", "web_search", "web_fetch"].includes(name)));
  assert.equal((await toolPolicy.authorizeToolForCurrentTurn(input, "web_search", { query: "one" })).allowed, true);
  assert.deepEqual(auth.providerToolDefinitionsForCommand(input, { payload: { mode: "conclude", conclusionKind: "read_only" } }), []);
  state.webSearchEnabled = true;
  const legacy = { ...input, context: { ...input.context, networkRead: undefined }, live: types.createRuntimeV2LiveExecutionState() };
  assert.equal(auth.providerToolDefinitionsForCommand(legacy, { payload: { mode: "chat" } }).some((item) => item.function.name === "web_search"), false);
});

test("source-free Chat in a coding workspace does not build a tool catalog or replay project source", () => {
  const selector = loadTs(path.join(workspaceRoot, "src/lib/runtimeEngineSelection.ts"));
  const selection = { effectiveIntent: "respond", runtimeIntent: "respond", runWorkspace: "/fixture", requiredCapabilities: [] };
  assert.equal(selector.resolveRuntimeV2VisibleRunnerKind(selection), "chat");
  assert.equal(selector.resolveRuntimeV2VisibleRunnerKind({ ...selection, hasAttachedFiles: true }), "workspace_read");
  assert.equal(selector.resolveRuntimeV2VisibleRunnerKind({ ...selection, requiredCapabilities: ["workspace_read"] }), "workspace_read");
  assert.equal(selector.resolveRuntimeV2VisibleRunnerKind({ ...selection, checkpointStrategy: "analyze" }), "workspace_read");

  const state = {
    config: {},
    conversationTurns: [{ id: "prior", userPrompt: "Earlier question", summary: "Earlier visible answer" }, { id: turn.turnId, userPrompt: "Current question" }],
    agentMessages: [{ role: "user", content: "Appended earlier source bytes" }, { role: "user", content: "Current question", runtimeTurnId: turn.turnId }],
    mcpDiscoveredTools: [{ name: "unrelated_mcp" }],
  };
  const input = {
    get: () => state,
    context: { runtimeRunIntent: "respond", runWorkspace: "/fixture", requiredCapabilities: [], readOnlyStrategy: "chat", phaseLanguage: "en", turnId: turn.turnId, workspaceInstructionContext: "Project-only rule" },
    live: types.createRuntimeV2LiveExecutionState(),
  };
  assert.deepEqual(auth.providerToolDefinitionsForCommand(input, { payload: { mode: "chat" } }), []);
  assert.equal(input.live.authorization, null);
  const contents = providerHistory.providerHistory(input.live, input).messages.map(message => message.content).join("\n");
  assert.match(contents, /Earlier question\nEarlier visible answer\nCurrent question/);
  assert.doesNotMatch(contents, /\/fixture|Appended earlier source bytes|Project-only rule|unrelated_mcp/);
});

test("an explicitly selected manual supplies only its knowledge tools to workspace Chat", () => {
  const knowledgeContext = { state: "standby", query: "", hits: [], note: "",
    references: [{ kind: "base", kbId: "tuanjie-manual", label: "Tuanjie", indexRevision: "rev-1", activationMode: "workspace_active", presetId: "tuanjie" }] };
  const input = {
    get: () => ({ config: {}, conversationTurns: [{ id: turn.turnId, userPrompt: "官方ObjectPool对象池怎么使用？" }] }),
    context: { runtimeRunIntent: "respond", runWorkspace: "/fixture", requiredCapabilities: [], readOnlyStrategy: "chat", phaseLanguage: "zh", turnId: turn.turnId, knowledgeContext },
    live: types.createRuntimeV2LiveExecutionState(),
  };
  const command = { payload: { mode: "chat" } };
  const tools = auth.providerToolDefinitionsForCommand(input, command).map(tool => tool.function.name).sort();
  assert.deepEqual(tools, ["knowledge_get_excerpt", "knowledge_search"]);
  const instruction = providerHistory.providerHistory(input.live, input).messages[0].content;
  assert.match(instruction, /\[ACTIVE ENGINE MANUAL KNOWLEDGE BASE\] Tuanjie \(tuanjie\)/);
  assert.doesNotMatch(instruction, /\[WORKSPACE ENGINE METADATA\]/);
  const globalChat = { ...input, context: { ...input.context, runWorkspace: "" } };
  assert.deepEqual(auth.providerToolDefinitionsForCommand(globalChat, command), []);
});

test("prepared Chat streams through its canonical activity, is adopted once, and falls back when unavailable", async () => {
  const provider = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderPort.ts"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const activity = loadTs(path.join(workspaceRoot, "src/lib/capsuleLiveActivity.ts"));
  const request = (port, key, signal = new AbortController().signal) => port.request({ run, signal,
    command: { kind: "request_model", idempotencyKey: key, run, phase: "observing", payload: { mode: "chat" } },
  });
  const userPrompt = "请只回复 BENCH-742。";
  const state = { config: { activeProfile: "local", local: { provider: "omlx", endpoint: "http://fixture.invalid", model: "fixture", toolProtocol: "native" } },
    conversationTurns: [{ id: turn.turnId, userPrompt }],
  };
  const makePort = (read) => provider.createRuntimeV2ProviderPort({ get: () => state,
    context: { runtimeRunIntent: "respond", runWorkspace: "/fixture", requiredCapabilities: [], readOnlyStrategy: "chat", phaseLanguage: "en", turnId: turn.turnId, preparedChatAnswer: { read } },
    live: types.createRuntimeV2LiveExecutionState(), logStoreEvent() {},
  });
  const original = streaming.streamChatCompletion;
  let wireCount = 0;
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools) => {
    wireCount++;
    assert.deepEqual(tools, []);
    const latestUser = [...messages].reverse().find(message => message.role === "user");
    assert.deepEqual(latestUser, { role: "user", content: userPrompt });
    if (messages.every(message => message.role !== "assistant")) assert.equal(messages.at(-1), latestUser);
    return { content: "Ordinary answer.", semanticContent: "Ordinary answer.", toolCalls: [], finishReason: "stop" };
  };
  try {
    let preparedReads = 0;
    const port = makePort(async ({ onText }) => {
      preparedReads++;
      onText("Prepared ");
      onText("answer.");
      assert.equal(activity.getCapsuleLiveActivitySnapshot().find(item => item.run.runId === run.runId)?.publicCommentary, "Prepared answer.");
      return { visibleText: "Prepared answer." };
    });
    assert.equal((await request(port, "prepared")).visibleText, "Prepared answer.");
    assert.equal(wireCount, 0);
    assert.equal((await request(port, "next")).visibleText, "Ordinary answer.");
    assert.equal(wireCount, 1);
    assert.equal(preparedReads, 1);
    assert.equal((await request(makePort(async () => null), "fallback")).visibleText, "Ordinary answer.");
    assert.equal(wireCount, 2);
    const canceled = new AbortController();
    canceled.abort();
    await assert.rejects(() => request(makePort(async () => { preparedReads++; return null; }), "canceled", canceled.signal));
    assert.equal(preparedReads, 1);
    assert.equal(wireCount, 2);
  } finally { streaming.streamChatCompletion = original; }
});

test("prepared Analyze accepts only currently advertised, schema-valid source proposals", async () => {
  const provider = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderPort.ts"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const createPort = (name, args, capabilityRestrictions) => provider.createRuntimeV2ProviderPort({
    get: () => ({ config: { activeProfile: "local", local: { provider: "omlx", endpoint: "http://fixture.invalid", model: "fixture", toolProtocol: "native" } } }),
    context: { runtimeRunIntent: "analyze", runWorkspace: "/fixture", readOnlyStrategy: "analyze", phaseLanguage: "en", turnId: turn.turnId, capabilityRestrictions,
      preparedWorkspaceRead: { toolCalls: [{ index: 0, id: "prepared-read", name, arguments: JSON.stringify(args) }] } },
    live: types.createRuntimeV2LiveExecutionState(), nextId: () => "canonical-call", now: Date.now, logStoreEvent() {},
  });
  const request = (port, key) => port.request({ run, signal: new AbortController().signal,
    command: { kind: "request_model", idempotencyKey: key, run, phase: "observing", payload: { mode: "analyze" } },
  });
  const original = streaming.streamChatCompletion;
  let wireCount = 0;
  streaming.streamChatCompletion = async (_messages, _settings, _callbacks, _signal, tools) => {
    wireCount++;
    assert.ok(tools.every(tool => !["write_file", "run_command"].includes(tool.function.name)));
    return { content: "Ordinary answer.", semanticContent: "Ordinary answer.", toolCalls: [], finishReason: "stop" };
  };
  try {
    const port = createPort("read_file", { path: "src/example.cs" });
    const result = await request(port, "prepare-read");
    assert.deepEqual(result.toolCalls, [{ id: "canonical-call", name: "read_file", arguments: { path: "src/example.cs" } }]);
    for (const [name, args, expected = args] of [
      ["grep_search", { query: "a\\.b" }],
      ["grep_search", { pattern: "a\\.b" }, { query: "a\\.b" }],
      ["glob_search", { pattern: "src/**/*.cs" }],
      ["list_directory", { path: "." }],
    ]) {
      const read = await request(createPort(name, args), "prepare-" + name);
      assert.deepEqual(read.toolCalls, [{ id: "canonical-call", name, arguments: expected }], name);
    }
    assert.equal(wireCount, 0);
    await request(port, "next");
    for (const [name, args, restrictions] of [
      ["write_file", { path: "src/example.cs", content: "void X() {}" }],
      ["read_file", {}],
      ["read_file", { path: "../outside.cs" }],
      ["read_file", { path: "/other_workspace/Outside.cs" }],
      ["read_file", { path: "src/example.cs" }, ["workspace_read"]],
    ]) assert.equal((await request(createPort(name, args, restrictions), `reject-${wireCount}`)).visibleText, "Ordinary answer.");
    assert.equal(wireCount, 6);
  } finally { streaming.streamChatCompletion = original; }
});

test("preparedWorkspaceRead marks synthetic read and lets the first live Analyze request include the tail opening guidance once", async () => {
  const provider = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderPort.ts"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const analyzeTurn = { ...turn, turnId: "turn-analyze-opening" };
  const analyzeRun = { ...run, turnId: analyzeTurn.turnId, runId: "run-analyze-opening", attemptId: "run-analyze-opening" };
  let checkpoint = null;
  for (const event of [
    { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: "e1", sequence: 0, at: 100, type: "turn.admitted", turn: analyzeTurn, strategy: "analyze", objective: "分析模块边界，不修改任何文件", constraints: [], acceptanceCriteria: [] },
    { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: "e2", sequence: 1, at: 101, type: "run.started", run: analyzeRun, phase: "observing" },
  ]) {
    const seeded = runtime.appendRuntimeV2Checkpoint({
      checkpoint,
      owner: analyzeTurn,
      expectedRevision: checkpoint?.revision || 0,
      event,
    });
    assert.equal(seeded.disposition, "committed");
    checkpoint = seeded.checkpoint;
  }
  const state = {
    config: { activeProfile: "local", local: { provider: "omlx", endpoint: "http://fixture.invalid", model: "fixture", toolProtocol: "native" } },
    conversationTurns: [{ id: analyzeTurn.turnId, userPrompt: "分析模块边界，不修改任何文件" }],
    runtimeV2Checkpoints: { [analyzeTurn.turnId]: checkpoint },
  };
  const live = types.createRuntimeV2LiveExecutionState();
  const port = provider.createRuntimeV2ProviderPort({
    get: () => state,
    context: {
      runtimeRunIntent: "analyze",
      runWorkspace: "/fixture",
      readOnlyStrategy: "analyze",
      phaseLanguage: "zh",
      turnId: analyzeTurn.turnId,
      preparedWorkspaceRead: { toolCalls: [{ index: 0, id: "prepared-read", name: "read_file", arguments: JSON.stringify({ path: "src/example.cs" }) }] },
    },
    live,
    nextId: () => `call-${Date.now()}`,
    now: Date.now,
    logStoreEvent() {},
  });
  const captured = [];
  const original = streaming.streamChatCompletion;
  streaming.streamChatCompletion = async (messages) => {
    captured.push(messages.map(m => ({ role: m.role, content: String(m.content || "") })));
    if (captured.length === 1) {
      return {
        content: "我会先核对核心模块边界，保持只读不改文件。",
        semanticContent: "我会先核对核心模块边界，保持只读不改文件。",
        toolCalls: [{ id: "live-read-1", name: "read_file", arguments: JSON.stringify({ path: "src/other.cs" }) }],
        finishReason: "tool_calls",
      };
    }
    return { content: "分析已完成。", semanticContent: "分析已完成。", toolCalls: [], finishReason: "stop" };
  };
  const appendResponded = (key, result) => {
    const command = { kind: "request_model", idempotencyKey: key, run: analyzeRun, phase: "observing", payload: { mode: "analyze" } };
    const seq1 = checkpoint.aggregate.nextSequence;
    const scheduled = runtime.appendRuntimeV2Checkpoint({
      checkpoint,
      owner: analyzeTurn,
      expectedRevision: checkpoint.revision,
      event: {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        eventId: `sched-${seq1}`,
        sequence: seq1,
        at: 102 + seq1,
        type: "command.scheduled",
        run: analyzeRun,
        command,
      },
    });
    assert.equal(scheduled.disposition, "committed");
    checkpoint = scheduled.checkpoint;
    const seq2 = checkpoint.aggregate.nextSequence;
    const responded = runtime.appendRuntimeV2Checkpoint({
      checkpoint,
      owner: analyzeTurn,
      expectedRevision: checkpoint.revision,
      event: {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        eventId: `resp-${seq2}`,
        sequence: seq2,
        at: 102 + seq2,
        type: "provider.responded",
        run: analyzeRun,
        idempotencyKey: key,
        result,
      },
    });
    assert.equal(responded.disposition, "committed");
    checkpoint = responded.checkpoint;
    state.runtimeV2Checkpoints[analyzeTurn.turnId] = checkpoint;
  };
  try {
    const prepared = await port.request({
      run: analyzeRun,
      signal: new AbortController().signal,
      command: { kind: "request_model", idempotencyKey: "cmd-prepared", run: analyzeRun, phase: "observing", payload: { mode: "analyze" } },
    });
    assert.equal(prepared.preparedWorkspaceRead, true);
    assert.equal(captured.length, 0);
    appendResponded("cmd-prepared", prepared);

    const live1 = await port.request({
      run: analyzeRun,
      signal: new AbortController().signal,
      command: { kind: "request_model", idempotencyKey: "cmd-live-1", run: analyzeRun, phase: "observing", payload: { mode: "analyze" } },
    });
    assert.equal(captured.length, 1);
    assert.match(captured[0][0].content, /随首次原生工具调用附带 1-2 句简短说明/);
    assert.match(captured[0].at(-1).content, /If you need read-only tools before answering, include a brief 1-2 sentence opening alongside your first native tool call/);
    appendResponded("cmd-live-1", live1);

    await port.request({
      run: analyzeRun,
      signal: new AbortController().signal,
      command: { kind: "request_model", idempotencyKey: "cmd-live-2", run: analyzeRun, phase: "observing", payload: { mode: "analyze" } },
    });
    assert.equal(captured.length, 2);
    assert.doesNotMatch(captured[1].at(-1).content, /If you need read-only tools before answering/);
  } finally {
    streaming.streamChatCompletion = original;
  }
});

test("enabled Chat and analyze require source checks for current facts without forcing ordinary chat to search", () => {
  const question = "请分析今天上午的股票和基金行情。";
  for (const workspace of ["", "/fixture"]) {
    const state = {
      webSearchEnabled: false,
      conversationTurns: [{ id: turn.turnId, userPrompt: question }],
      agentMessages: [
        { role: "user", content: "能查询实时行情吗？" },
        { role: "assistant", content: "我无法获取实时行情。" },
        { role: "user", content: question, runtimeTurnId: turn.turnId },
      ],
    };
    const input = {
      get: () => state,
      context: { runtimeRunIntent: "analyze", runWorkspace: workspace, networkRead: enabled, turnId: turn.turnId, phaseLanguage: "zh" },
      live: types.createRuntimeV2LiveExecutionState(),
    };
    const messages = providerHistory.providerHistory(input.live, input).messages;
    const instruction = messages[0].content;
    assert.match(instruction, /For explicit web requests or current\/time-sensitive external facts, use web_search or web_fetch before answering/);
    assert.match(instruction, /Check actual results before claiming information is unavailable/);
    assert.match(instruction, /cite source URLs and dates/);
    assert.match(instruction, /Ordinary conversation does not require a search/);
    assert.match(instruction, /Search provider: bing/);
    assert.equal(messages.at(-1).content, question);
    assert.ok(messages.some((message) => message.content === "我无法获取实时行情。"), "prior assistant claims remain history, not capability facts");

    state.webSearchEnabled = true;
    const offline = { ...input, context: { ...input.context, networkRead: undefined }, live: types.createRuntimeV2LiveExecutionState() };
    const offlineInstruction = providerHistory.providerHistory(offline.live, offline).messages[0].content;
    assert.match(offlineInstruction, /General-purpose web tools are disabled for this Turn/);
    assert.doesNotMatch(offlineInstruction, /use web_search or web_fetch before answering/);
  }
});

test("terminal recovery closes every durable interruption boundary exactly once", async () => {
  const h = harness([answer]);
  const completed = await runLoop(h);
  const events = completed.aggregate.events;
  for (const boundary of ["run.completed", "projection.published"]) {
    const cut = events.findIndex((event) => event.type === boundary && (boundary !== "projection.published" || event.projection.kind === "final"));
    let aggregate = events.slice(0, cut + 1).reduce((state, event) => runtime.transition(state, event), null);
    let revision = cut + 1;
    const published = [];
    const controller = new runtime.RuntimeV2Controller({ ...h.ports, checkpoint: { async append({ event }) { aggregate = runtime.transition(aggregate, event); return { disposition: "committed", checkpoint: { revision: ++revision } }; } }, projection: { async publish({ projection }) { published.push(projection); } } }, { aggregate, revision });
    await controller.resumeTerminalProjection();
    await controller.resumeTerminalProjection();
    const restored = controller.snapshot().aggregate;
    assert.equal(restored.events.filter((event) => event.type === "run.completed").length, 1);
    assert.equal(restored.events.filter((event) => event.type === "turn.completed").length, 1);
    assert.equal(restored.events.filter((event) => event.type === "projection.published" && event.projection.kind === "final").length, 1);
    assert.ok(published.every((item) => item.markdown === answer.visibleText && item.id === restored.terminalOutcome.finalProjectionId));
  }
});

test("executor forces the captured provider and disables Rust cross-provider fallback", async () => {
  const ipc = loadTs(path.join(workspaceRoot, "src/lib/ipc.ts"));
  const executor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
  const original = ipc.webSearch;
  const calls = [];
  ipc.webSearch = async (...args) => { calls.push(args); return resultData(args[0]); };
  try {
    await executor.executeTool("web_search", { query: "test", provider: "baidu", max_results: 3 }, "", "session", { networkRead: enabled });
    assert.deepEqual(calls.map((entry) => entry.slice(0, 5)), [["test", "bing", 3, false, enabled]]);
    await assert.rejects(() => executor.executeTool("web_search", { query: "test" }, "", "session", { networkRead: network.normalizeNetworkRead(undefined) }), /NETWORK_READ_NOT_AUTHORIZED/);
  } finally { ipc.webSearch = original; }
});

test("legacy iteration signals do not withdraw safe read authority", async () => {
  const h = harness([answer]);
  const result = await runLoop(h);
  const last = result.aggregate.events.findIndex((event) => event.type === "command.scheduled" && event.command.kind === "request_model");
  let state = result.aggregate.events.slice(0, last).reduce((state, event) => runtime.transition(state, event), null);
  state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "soft_signal.observed", sequence: state.nextSequence, eventId: "old-limit", at: state.updatedAt, run, signal: "iteration_limit" });
  const next = runtime.decideNextCommands(state);
  assert.equal(state.terminalOutcome, null);
  assert.equal(next[0].kind, "request_model");
  assert.equal(next[0].payload.mode, "chat");
  assert.equal(next[0].payload.conclusionKind, undefined);
});

test("large Web receipts retain valid JSON and redirect identity for cold replay", () => {
  const modelReceipt = loadTs(path.join(workspaceRoot, "src/store/runtime/readOnlyToolReceipt.ts"));
  const data = { url: "https://example.com/redirect", finalUrl: "https://example.com/document", content: "source ".repeat(4000), truncated: true };
  const input = { context: { runtimeRunIntent: "respond" } };
  const text = modelReceipt.runtimeV2ToolModelContent(input, "web_fetch", data);
  assert.deepEqual(JSON.parse(text), data);
  assert.equal(progress.readOnlyEvidenceVersion("web_fetch", data), progress.readOnlyEvidenceVersion("web_fetch", { ...data, url: "https://example.com/another-redirect" }));
  assert.deepEqual(progress.webEvidenceVersions("web_fetch", { content: "", truncated: false }), []);
});

test("boundReadOnlyHistory with stickyState compacts once with hysteresis and stabilizes the prefix", () => {
  const stickyState = history.createReadOnlyHistoryCompactionState();
  const makePair = (id, ch) => [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `src/${id}.ts` }) } }] },
    { role: "tool", tool_call_id: id, content: `[${id}] ${ch.repeat(4000)}` },
  ];
  const header = [
    { role: "system", content: "Instructions" },
    { role: "user", content: "Inspect modules." },
  ];
  const transcript = [...header];
  for (let i = 1; i <= 10; i++) transcript.push(...makePair(`c${i}`, String.fromCharCode(64 + i)));
  const measure = (msgs) => msgs.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 100), 0);
  // Budget just above 10 pairs? No, force compaction at 10 pairs (~40,000 chars) with budget 32,000 (> 8,192 so 72% hysteresis applies -> target 23,040).
  const first = history.boundReadOnlyHistory(transcript, {
    contextLimit: 32_000, reservedOutputTokens: 0, preserveUserMessages: true,
    measureMessages: measure, stickyState,
  });
  assert.ok(measure(first) <= Math.floor(32_000 * 0.72), `expected hysteresis compaction <= 23040, got ${measure(first)}`);
  assert.ok(stickyState.droppedCallIds.size >= 4);
  assert.equal(stickyState.lastDisposition, "compacted_budget");

  // Append a new read pair (c11): must stay on fast path with identical compacted prefix!
  transcript.push(...makePair("c11", "K"));
  const second = history.boundReadOnlyHistory(transcript, {
    contextLimit: 32_000, reservedOutputTokens: 0, preserveUserMessages: true,
    measureMessages: measure, stickyState,
  });
  assert.equal(second.length, first.length + 2);
  assert.equal(stickyState.lastDisposition, "reused");
  assert.deepEqual(second.slice(0, first.length), first, "prefix must remain byte-for-byte identical while inside hysteresis runway");
});

test("a preview failure reuses only its own draft, closes dispatch and publishes a single corrected answer", async () => {
  const failed = { visibleText: "```present_visual\n<x-bad/>\n```", toolCalls: [],
    diagnostics: [{code: "visual_preview_invalid", message: "Unsupported element", retryable: true}] };
  const fixed = { ...answer, visibleText: "```present_visual\n<p>ok</p>\n```" };
  for (const strategy of ["chat","analyze"]) {
    const h = harness([failed, fixed]);
    const {aggregate, resultKind} = await runLoop(h, { strategy });
    assert.equal(resultKind, "success");
    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].payload.visualRepair, true);
    assert.deepEqual(h.requests[1].payload.allowedToolNames, []);
    assert.equal(h.read().toolCalls, 0);
    const finals = aggregate.events.filter(e => e.type === "projection.published" && e.audience === "final");
    assert.deepEqual(finals.map(e => e.projection.markdown), [fixed.visibleText]);
    const events = aggregate.events.slice(0,aggregate.events.findIndex(e => e.type === "provider.responded")+1);
    const {pendingVisualRepair} = loadTs(path.join(workspaceRoot, "src/lib/runtime/visualRepair.ts"));
    assert.equal(pendingVisualRepair({...aggregate, events}).draft,failed.visibleText);
    assert.equal(pendingVisualRepair({...aggregate, events, run:{ identity:{...run, attemptId:"other"} }}),undefined);
    assert.equal(pendingVisualRepair({...aggregate, events:[...events,{type:"guidance.admitted"}]}),undefined);
    const live={messages:[]};
    history.restoreReadOnlyHistory(live,{...aggregate,events});
    assert.equal(live.messages[0].content,failed.visibleText);
    assert.match(live.messages.at(-1).content,/visual_preview_invalid/);
  }
});
