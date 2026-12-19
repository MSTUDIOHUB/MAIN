import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
const { restoreReadOnlyHistory } = load("src/store/runtimeV2/readOnlyHistory.ts");
const { restoreRuntimeV2ExecutionHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "parent", parentRunId: null, attemptId: "a" };
const job = {
  id: "second", parentRunId: run.runId, run: { ...run, runId: "parent:child:second", parentRunId: run.runId },
  sourceToolCallId: "spawn-2", scopeKey: "review-b", taskKind: "review", accessMode: "read",
  objective: "Review B", allowedPaths: ["b.ts"], status: "running", requestedAt: 1, firstTokenAt: 2, closedAt: 3,
  proactiveKey: "review-b",
};
const proof = { id: "child:0123456789abcdef0123456789abcdef:E1", kind: "source", target: "b.ts", version: "v1" };
const inherited = { id: "E0", kind: "source", target: "base.ts", version: "v0" };
const findings = [
  { statement: "Inherited detail", evidenceIds: [inherited.id] },
  { statement: "A null input throws in b.ts", evidenceIds: [proof.id], severity: "blocking" },
  { statement: "A second observation in b.ts", evidenceIds: [proof.id], severity: "advisory" },
];

async function join(strategy, overrides = {}, resultOverrides = {}) {
  const child = { ...job, ...overrides };
  const jobs = [
    { ...job, id: "older", parentRunId: "previous-run", status: "completed" },
    { ...job, id: "first", scopeKey: "review-a", status: "failed" },
    child,
  ];
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: [
    { id: "wait", type: "function", function: { name: "wait_subagents", arguments: "{}" } },
  ] });
  live.childRuns.set(child.id, Promise.resolve({
    job: child, status: "completed", evidence: [proof], inheritedEvidence: [inherited],
    summary: "Review of b.ts", report: { schemaVersion: "runtime-v2-subagent-report.v1", summary: "Review of b.ts", findings, unresolved: [] },
    ...resultOverrides,
  }));
  const port = createRuntimeV2SchedulerPort({
    live, context: { turnId: run.turnId, readOnlyStrategy: strategy === "analyze" ? "analyze" : undefined },
    get: () => ({ runtimeV2Checkpoints: {} }), now: () => 10, logStoreEvent() {},
  });
  const command = { run, kind: "join_subagents", idempotencyKey: "join", phase: "observing",
    payload: { jobIds: [child.id], toolCallId: "wait" } };
  const events = await port.execute({ command, run, signal: new AbortController().signal, scheduledSubagents: jobs });
  const delivery = events.find(event => event.type === "subagent.handoff_delivered");
  const aggregate = { run: { identity: run }, strategy, subagents: jobs, events, evidence: [proof] };
  return { delivery, aggregate, live };
}

const anchors = live => live.messages.filter(message => message.role === "system" &&
  message.content.startsWith("[runtime-v2 context: child:second]")).map(message => message.content);

for (const [strategy, restore] of [["analyze", restoreReadOnlyHistory], ["execute", restoreRuntimeV2ExecutionHistory]]) {
  test(`${strategy} keeps original child and finding ordinals in join, live anchor and restored history`, async () => {
    const { live, delivery, aggregate } = await join(strategy);
    assert.equal(delivery.citationPrefix, "B");
    assert.deepEqual(delivery.evidenceIds, [proof.id]);
    const wait = live.messages.find(message => message.role === "tool" && message.tool_call_id === "wait");
    const [anchor] = anchors(live);
    assert.match(wait.content, /completed \(read-only report\)/);
    assert.match(anchor, /completed \(read-only report\)/);
    assert.match(wait.content, /\[B\.F2\] \[B\.F3\]/);
    assert.doesNotMatch(wait.content, /null input|second observation|B\.F1|A\.F[123]|Inherited detail/);
    assert.match(anchor, /\[B\.F2\].*null input/);
    assert.match(anchor, /\[B\.F3\].*second observation/);
    assert.doesNotMatch(anchor, /B\.F1|A\.F[123]|Inherited detail|explicitly cite its exact evidence id|Evidence ids:/);
    assert.doesNotMatch(anchor, /Never use ranges|Copy each full bracketed reference/, "the decision carries the citation format once");
    if (strategy === "analyze") assert.doesNotMatch(anchor, /finding_id=|resolve_review_finding/);
    else assert.match(anchor, /finding_id=second:f2/);
    if (strategy === "execute") assert.match(anchor, /resolve_review_finding/);
    const restored = createRuntimeV2LiveExecutionState();
    restore(restored, aggregate);
    restore(restored, aggregate);
    assert.deepEqual(anchors(restored), [anchor]);
    const legacy = createRuntimeV2LiveExecutionState();
    delete delivery.citationPrefix;
    restore(legacy, aggregate);
    assert.match(anchors(legacy)[0], /null input/);
    assert.doesNotMatch(anchors(legacy)[0], /B\.F[123]/);
  });
}

test("only completed findings backed by delivered evidence receive short references", async () => {
  const plain = { proactiveKey: undefined, taskKind: "explore" };
  const supported = await join("analyze", plain);
  assert.equal(supported.delivery.citationPrefix, "B");
  assert.match(anchors(supported.live)[0], /\[B\.F2\]/);
  assert.doesNotMatch(anchors(supported.live)[0], /\[B\.F1\]/);
  for (const result of [{ status: "degraded", report: null }, { report: { findings: [findings[0]] } }]) {
    const { delivery, live } = await join("analyze", plain, result);
    assert.ok(delivery && !("citationPrefix" in delivery));
    assert.doesNotMatch(JSON.stringify(live.messages), /B\.F[123]/);
  }
});

test("the next decision still asks for exact attribution after the parent checks more files", () => {
  const { buildRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
  const delivery = { type: "subagent.handoff_delivered", run, citationPrefix: "B", jobId: job.id };
  const decision = (events, phaseLanguage = "zh", mode = "analyze") => buildRuntimeV2DecisionInstruction({
    command: { run, kind: "request_model", payload: { mode, ...(mode === "conclude" ? { conclusionKind: "read_only" } : {}) } },
    aggregate: { events, strategy: "analyze", subagents: [], run: { identity: run }, evidence: [] },
    preferredValidation: "", projectValidationCommands: [], tools: [], coverage: [], phaseLanguage,
    validationCorrection: { active: false }, executionContractAdvance: { required: false },
    gameViewInstruction: () => "", structuredActionRequired: false,
  }).content;
  const events = [delivery, { type: "tool.completed", run, evidence: [] }];
  for (const mode of ["analyze", "conclude"]) {
    assert.match(decision(events, "zh", mode), /子任务引用.*B.*仅在答复采用.*完整编号.*逐个/);
    assert.match(decision(events, "en", mode), /Child citations.*B.*full.*only findings you adopt/);
  }
  for (const missing of [[], [{ ...delivery, citationPrefix: undefined }], [{ ...delivery, run: { ...run, runId: "old" } }]]) {
    assert.doesNotMatch(decision(missing), /子任务引用/);
  }
});
