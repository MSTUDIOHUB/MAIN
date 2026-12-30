import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { beginRuntimeV2ActionReasoningScope: begin, recordRuntimeV2ReasoningSample: record,
  deriveRuntimeV2ReasoningOnlyTimeoutMs: timeout } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const { advanceReasoningCost: advance, hasProductiveAction: productive } = load("src/store/runtimeV2/executionReasoningCost.ts");
const { executionReadPressure: pressure } = load("src/lib/runtime-v2/executionReadPressure.ts");
const { executionRecoveryContext: guidance } = load("src/store/runtimeV2/executionRecoveryContext.ts");
const { collectCapsuleExecutionHistory: history } = load("src/lib/capsuleExecutionHistory.ts");
const { beginCapsuleModelActivity, getCapsuleLiveActivitySnapshot } = load("src/lib/capsuleLiveActivity.ts");
const run = { sessionKey: "team", sessionEpoch: "epoch", turnId: "task", runId: "run", parentRunId: null, attemptId: "a" };
const retry = { reason: "reasoning_only_timeout", elapsedMs: 85000, at: 95000 };
const version = "sha256-" + "1".repeat(64);
const state = events => ({
  run: { identity: run, status: "running" }, turn: { workspaceKey: "/work" }, strategy: "execute",
  objective: { completionRequirement: { kind: "workspace_change" } },
  events: events.map((item, sequence) => ({ at: 100000 + sequence, sequence, run, ...item })),
});

function batch(key, tools, extra = {}) {
  const toolCalls = tools.map(({ name }, i) => ({ id: key + "-" + i, name, arguments: {} }));
  return [
    { type: "provider.responded", idempotencyKey: key, result: { toolCalls, diagnostics: [], ...extra } },
    ...tools.flatMap(({ name, ...fields }, index) => {
      const idempotencyKey = key + "-effect-" + index;
      return [
        { type: "command.scheduled", command: { run, kind: "execute_tool", idempotencyKey,
          payload: { toolName: name, toolCallId: toolCalls[index].id, arguments: {} } } },
        { type: "tool.completed", idempotencyKey, effectKind: "observation", status: "succeeded",
          presentation: { toolName: name, target: "private arguments", message: "private output" }, evidence: [], ...fields },
      ];
    }),
  ];
}
const read = target => ({ name: "read_file", evidence: [{ id: "read", kind: "source", target, version }] });
const replay = { name: "read_file", receiptOrigin: "replayed" };
const write = { name: "write_file", effectKind: "workspace_change",
  evidence: [{ id: "write", kind: "mutation", target: "/work/lib/edit.ts", version }] };

test("measured useful retries survive an intervening automatic decision but expire after a bounded trial", () => {
  const live = {};
  const settings = { model: "any", baseUrl: "local", reasoningRequest: "auto", localReasoningMode: "auto" };
  const step = (events, changes) => begin({ live, settings, eligible: true, run, mode: "execute", directPhase: "acting",
    aggregate: state(events), ...changes });
  const first = batch("a", [read("lib/a.ts")]);
  const second = [...first, ...batch("b", [read("lib/b.ts")])];
  assert.equal(step([]).reuseReasoningFallback, false);
  record(live, "a", 0, retry, false, 105000);
  assert.equal(step(first).reuseReasoningFallback, false);
  record(live, "x", 0, undefined, false, 22000);
  assert.equal(step([...first, ...batch("x", [write])]).reuseReasoningFallback, false);
  record(live, "b", 0, retry, false, 115000);
  assert.equal(step(second).reuseReasoningFallback, true);
  const learned = live.reasoningCost;
  for (const override of [
    { run: { ...run, attemptId: "other" } }, { run: { ...run, sessionEpoch: "other" } },
    { settings: { ...settings, baseUrl: "other" } }, { settings: { ...settings, localReasoningMode: "on" } },
    { settings: { ...settings, reasoningRequest: "explicit" } }, { eligible: false }, { mode: "validate" },
    { approvalKey: "approved" }, { guidanceSequence: 5 },
  ]) {
    const isolated = { ...live };
    assert.equal(step(second, { live: isolated, ...override }).reuseReasoningFallback, false);
    assert.equal(isolated.reasoningCost, undefined);
  }
  record(live, "c", 0, undefined, true, 15000);
  assert.equal(step([...second, ...batch("c", [write])]).reuseReasoningFallback, true);
  record(live, "d", 0, undefined, true, 30000);
  assert.equal(step([...second, ...batch("d", [replay])]).reuseReasoningFallback, false);
  assert.equal(advance(learned, { kind: "auto", elapsedMs: 400000 }, true), undefined);
  assert.equal(advance(learned, { kind: "reuse", elapsedMs: 180000 }, true), undefined);
  assert.equal(advance(learned, { kind: "retry", interruptedMs: 1000, elapsedMs: 2000 }, true), undefined);
});

test("a proposed action must earn a receipt in its own batch and attempt", () => {
  for (const tool of [replay, { name: "update_tasks" }, { ...write, status: "blocked" }, { ...write, status: "failed" }]) {
    assert.equal(productive(state([...batch("prior", [write]), ...batch("now", [tool])]), "now"), false);
  }
  const calls = batch("now", [write]);
  assert.equal(productive(state(calls), "now"), true);
  assert.equal(productive(state(calls), "prior"), false);
  assert.equal(productive(state(calls.map(e => e.type === "tool.completed" ? { ...e, run: { ...run, attemptId: "other" } } : e)), "now"), false);
  assert.equal(productive(state([...batch("prior", [read("same")]), ...batch("now", [read("same")])]), "now"), false);
  for (const extra of [{ failureKind: "not_executed" }, { failureKind: "protocol_invalid" }, { reusedValidationEventId: "pass" }]) {
    assert.equal(productive(state([...calls.slice(0, -1), { ...calls.at(-1), type: "validation.completed", passed: true, ...extra }]), "now"), false);
  }
  const validatingWrite = state(calls);
  validatingWrite.phase = "validating";
  assert.equal(productive(validatingWrite, "now"), false, "unvalidated mutations in validating do not earn reasoning-off reuse");
});

test("interleaved discoveries do not hide repeated reads or consume the authorization for a real repair read", () => {
  const first = batch("a", [read("seed"), replay, replay]);
  const events = [...first, ...batch("b", [{ name: "grep_search" }]), ...batch("c", [read("new"), replay])];
  const aggregate = state(events);
  assert.equal(pressure(state(first)), null);
  assert.deepEqual(pressure(aggregate), { repeated: 3, fresh: 2, batches: 2 });
  assert.match(guidance(aggregate, { run, payload: {} }), /uncovered range/);
  assert.equal(guidance(aggregate, { run: { ...run, sessionEpoch: "stale" }, payload: {} }), "");
  assert.ok(timeout({ isLocal: true, readPressure: pressure(aggregate) }) < timeout({ isLocal: true }));
  assert.equal(timeout({ isLocal: false, readPressure: pressure(aggregate) }), timeout({ isLocal: false }));
  assert.equal(pressure(state([...events, ...batch("d", [read("fresh-1"), read("fresh-2")])])), null);
  for (const boundary of [batch("d", [write]), batch("d", [{ name: "replace_in_file", status: "blocked" }]),
    [{ type: "validation.completed", passed: false }], [{ type: "guidance.admitted" }]]) {
    assert.equal(pressure(state([...events, ...boundary, ...batch("e", [read("resume")])])), null);
  }
  assert.equal(pressure({ ...aggregate, strategy: "plan" }), null);
});

test("Capsule history uses owned dispatch facts, versioned changes and actual check outcomes without private output", () => {
  const activity = beginCapsuleModelActivity(run, "request", new AbortController().signal);
  try {
    activity.retrying(retry);
    activity.requestDispatched();
    const live = getCapsuleLiveActivitySnapshot()[0];
    assert.equal(history(state([]), "zh", live)[0].kind, "retry");
    assert.equal(history(state([]), "zh", { ...live, run: { ...run, attemptId: "old" } }).length, 0);
    const events = [
      ...batch("request", [read("a"), replay, write, { ...write, receiptOrigin: "replayed" }], { retry, visibleText: "private draft" }),
      ...batch("old", [write]).map(e => ({ ...e, run: { ...run, sessionEpoch: "old" } })),
      ...batch("unknown", [{ ...write, evidence: [] }, { name: "run_command", status: "failed" }]),
      { type: "validation.completed", passed: true, evidence: [], failureKind: "not_executed" },
      { type: "validation.completed", passed: true, evidence: [{ kind: "validation" }] },
      { type: "validation.completed", passed: false, evidence: [] },
      { type: "validation.completed", passed: true, evidence: [], reusedValidationEventId: "first" },
    ];
    const items = history(state(events), "zh", live);
    assert.deepEqual(items.map(i => i.kind), ["retry", "read", "write", "blocked", "blocked", "validation", "validation", "reused"]);
    assert.match(items[0].detail, /85 秒/);
    assert.match(items[1].detail, /1 次复用/);
    assert.equal(items[2].detail, "lib/edit.ts");
    assert.match(items[4].title, /未执行/);
    assert.match(items[5].title, /通过/);
    assert.match(items[6].title, /未通过/);
    assert.match(items[7].title, /复用/);
    assert.doesNotMatch(JSON.stringify(items), /private/);
    assert.deepEqual(history(state(events), "zh"), items);
  } finally {
    activity.finish();
  }
});

test("compaction ranks the validation receipt and its exact current window above unrelated newer targets", () => {
  const { boundRuntimeV2ProviderConversation: bound, createExecuteHistoryCompactionState: sticky } =
    load("src/store/runtimeV2/executionProviderDecisionView.ts");
  const { materializedRuntimeV2SourceCoverage: coverage } = load("src/store/runtimeV2/executionProviderSourceCoverage.ts");
  const pair = (id, name, args, content) => [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
    { role: "tool", tool_call_id: id, content },
  ];
  const source = (id, path) => pair(id, "read_file", { path }, "x".repeat(800) + "\nline two");
  const messages = [
    { role: "user", content: "Update and check both files." },
    ...source("diagnostic", "lib/a.ts"), ...source("unrelated", "lib/b.ts"),
    ...pair("write", "replace_in_file", { path: "lib/c.ts" }, "saved"),
    ...pair("check", "run_command", { command: "check" }, "failed at lib/a.ts line 2"),
    ...pair("latest", "grep_search", {}, "result"),
  ];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([["write", ["lib/c.ts"]]]), replayedToolCallIds: new Set(),
    invalidatedSourceReadToolCallIds: new Set(), failedValidationToolCallIds: new Set(["check"]),
    sourceReadVersionsByToolCallId: new Map([["diagnostic", { target: "lib/a.ts", version }],
      ["unrelated", { target: "lib/b.ts", version }]]),
  };
  const measureMessages = list => list.reduce((n, m) => n + 20 + m.content.length, 0);
  const opts = { contextLimit: 2000, reservedOutputTokens: 600, inputBudget: 1150, workspace: "/work",
    pendingTargetPaths: ["lib/b.ts"], diagnosticSourceHints: [{ target: "/work/lib/a.ts", line: 2 }],
    measureMessages, stickyState: sticky() };
  const out = bound(messages, opts, effects);
  assert.ok(measureMessages(out) <= opts.inputBudget);
  assert.deepEqual(out.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), out.flatMap(m => m.tool_call_id ?? []));
  assert.ok(out.some(m => m.tool_call_id === "check"));
  assert.deepEqual(coverage(out, "/work", effects).map(w => w.target), ["lib/a.ts"]);
  assert.deepEqual(bound(messages, { ...opts, pendingTargetPaths: [], diagnosticSourceHints: [] }, effects), out,
    "changing the preference alone must not rewrite a sticky prefix");
  const stale = { ...effects, invalidatedSourceReadToolCallIds: new Set(["diagnostic"]) };
  const next = bound(messages, { ...opts, stickyState: sticky() }, stale);
  assert.deepEqual(coverage(next, "/work", stale).map(w => w.target), ["lib/b.ts"]);
  const wrongProject = bound(messages, { ...opts, stickyState: sticky(),
    diagnosticSourceHints: [{ target: "/different/lib/a.ts", line: 2 }] }, effects);
  assert.deepEqual(coverage(wrongProject, "/work", effects).map(w => w.target), ["lib/b.ts"]);
});
