import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { requestedRuntimeV2NetworkRead } = load("src/lib/runtime-v2/completionRequirement.ts");
const outcome = aggregate => runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal });
const turn = { workspaceKey: "__MAIN_GLOBAL_CHAT__", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
let id = 0;
const apply = (state, type, fields) => runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
  type, eventId: `web-completion-${++id}`, at: (state?.updatedAt || 0) + 1, sequence: state?.nextSequence || 0, ...fields });
const web = toolName => ({ kind: "requested_operation", channel: "network", toolName });
function base(requirement = null, completionRequirement = web("web_fetch")) {
  const admitted = apply(null, "turn.admitted", { turn, strategy: "execute", objective: "Inspect the requested remote source.", completionRequirement,
    networkRead: { enabled: true, provider: "bing" }, acceptanceCriteria: ["Answer from the actual result."],
    acceptanceCriterionIds: ["goal"], acceptanceEvidenceRequirements: [requirement], constraints: [] });
  return apply(admitted, "run.started", { run, phase: "observing" });
}
function provider(state, result) {
  const request = runtime.decideNextCommands(state)[0];
  assert.equal(request.kind, "request_model");
  state = apply(state, "command.scheduled", { run, command: request });
  return apply(state, "provider.responded", { run, idempotencyKey: request.idempotencyKey,
    result: { toolCalls: [], diagnostics: [], ...result } });
}
function tool(state, name, { status = "succeeded", evidence = [{ id: `E${++id}`, kind: "tool", target: "remote-source", version: "v1" }], receiptOrigin, args, effectKind } = {}) {
  state = provider(state, { toolCalls: [{ id: `call-${++id}`, name, arguments: args ||
    (name === "web_search" ? { query: "source" } : name === "web_fetch" ? { url: "https://example.test/source" } : { path: "source.txt" }) }] });
  const command = runtime.decideNextCommands(state)[0];
  state = apply(state, "command.scheduled", { run, command });
  return apply(state, "tool.completed", { run, idempotencyKey: command.idempotencyKey, status, evidence, ...(receiptOrigin ? { receiptOrigin } : {}), ...(effectKind ? { effectKind } : {}) });
}
const answer = state => provider(state, { visibleText: "The requested source has been read; this is the complete answer." });

test("a network capability accepts a direct source and closes the first answer after failed discovery", () => {
  const requirement = requestedRuntimeV2NetworkRead("Compare the latest release notes", true);
  assert.deepEqual(requirement, { kind: "requested_operation", channel: "network" });
  const start = base(null, requirement);
  assert.equal(outcome(answer(tool(start, "web_fetch")))?.resultKind, "success");
  let state = tool(start, "web_search", { status: "failed", evidence: [], args: { query: "release" } });
  state = tool(state, "web_fetch");
  state = tool(state, "web_search", { status: "failed", evidence: [], args: { query: "history" } });
  state = tool(state, "web_fetch", { args: { url: "https://example.test/releases" } });
  assert.equal(outcome(state), null);
  const settled = answer(state);
  const result = outcome(runtime.replayRuntimeV2Events(settled.events));
  assert.equal(result?.resultKind, "success");
  assert.equal(result.finalMarkdown, settled.events.at(-1).result.visibleText);
  assert.equal(runtime.decideNextCommands(settled, result)[0].kind, "finalize_turn");
  assert.equal(settled.events.filter(e => e.type === "tool.completed" && e.status === "failed").length, 2);
});

test("an explicit search that failed can deliver an honest partial from a successful direct read", () => {
  const requested = requestedRuntimeV2NetworkRead("Search the web for release notes", true);
  assert.deepEqual(requested, web("web_search"));
  const failed = tool(base(null, requested), "web_search", { status: "failed", evidence: [] });
  const state = answer(tool(failed, "web_fetch"));
  const result = outcome(state);
  assert.equal(result?.resultKind, "partial");
  assert.match(result.finalMarkdown, /搜索/);
  assert.ok(result.finalMarkdown.includes(state.events.at(-1).result.visibleText));
  const retry = tool(failed, "web_search", { args: { query: "different query" } });
  assert.equal(outcome(answer(retry))?.resultKind, "success");
  assert.equal(outcome(answer(tool(failed, "web_fetch", { receiptOrigin: "replayed" }))), null);
  assert.equal(outcome(answer(tool(failed, "web_fetch", { evidence: [] }))), null);
});

test("unmet web requirements get one corrective opportunity and cannot loop on full answers", () => {
  const required = requestedRuntimeV2NetworkRead("Read https://example.test/one and https://example.test/two", true);
  const first = answer(tool(base(null, required), "web_fetch", { args: { url: required.targetUrls[0] } }));
  assert.equal(outcome(first), null);
  const correction = runtime.decideNextCommands(first)[0];
  assert.equal(correction.payload.webReadGap, "sources");
  const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
  const instruction = providerModeInstruction(correction, "", {
    hasReadFile: false, hasMutation: false, hasSpawnSubagent: false, hasWaitSubagents: false,
  });
  assert.match(instruction, /web_fetch/);
  assert.match(instruction, /URL/);
  const second = answer(first);
  assert.equal(outcome(second)?.resultKind, "partial");
  assert.match(outcome(second).finalMarkdown, /网址/);
  assert.equal(outcome(answer(tool(first, "web_fetch", { args: { url: required.targetUrls[1] } })))?.resultKind, "success");
  const failed = answer(tool(base(), "web_fetch", { status: "failed", evidence: [] }));
  assert.equal(outcome(failed), null);
  assert.equal(outcome(answer(failed))?.resultKind, "blocked");
  assert.ok(!outcome(answer(failed)).finalMarkdown.includes(failed.events.at(-1).result.visibleText));
});

test("network disabled, empty and replayed receipts never turn an ungrounded repeated answer into a fact", () => {
  const start = base();
  for (const issue of [{ receiptOrigin: "replayed" }, { evidence: [] },
    { evidence: [{ id: "unversioned", kind: "tool", target: "web", version: null }] }]) {
    const first = answer(tool(start, "web_fetch", issue));
    assert.equal(outcome(first), null);
    const afterFeedback = answer(runtime.replayRuntimeV2Events(first.events));
    assert.equal(outcome(afterFeedback)?.resultKind, "blocked");
  }
  const offline = answer({ ...start, networkRead: { enabled: false, provider: "bing" } });
  assert.equal(outcome(offline)?.resultKind, "blocked");
  assert.match(outcome(offline)?.finalMarkdown, /未开启/);
});

test("fallback web sources cannot settle missing permission, real operation debt or an invalid final", () => {
  const requirement = requestedRuntimeV2NetworkRead("Compare releases", true);
  const start = base(null, requirement);
  const blocked = tool(start, "web_search", { status: "blocked", evidence: [] });
  const command = tool(start, "run_command", { status: "failed", args: { command: "service status" } });
  for (const prior of [blocked, command, base("behavioral", requirement)]) {
    assert.equal(outcome(answer(answer(tool(prior, "web_fetch")))), null);
  }
  const observed = tool(start, "web_fetch");
  assert.equal(outcome(provider(observed, { visibleText: "Partial text", diagnostics: [{code: "output_truncated"}] })), null);
  const canceled = new AbortController();
  canceled.abort();
  assert.equal(runtimeV2ExecuteTerminalDecision({ aggregate: answer(observed), signal: canceled.signal }).resultKind, "canceled");
});

test("the exact real MDN ledger reaches one natural final through the production outcome/controller without new evidence", async () => {
  // Exact events 0..21 from the real failed run, ending at its first complete
  // 1651-character answer. No synthetic source/validation facts are appended.
  const events = JSON.parse(fs.readFileSync(new URL("./fixtures/mdn-web-completion-events.json", import.meta.url), "utf8"));
  const state = runtime.replayRuntimeV2Events(events);
  assert.deepEqual(state.events, events);
  assert.equal(state.phase, "observing");
  assert.equal(state.evidence.length, 1);
  assert.equal(state.evidence[0].kind, "tool");
  assert.deepEqual(state.objective.acceptanceEvidenceRequirements, [null]);
  assert.equal(state.pendingToolCalls.length, 0);
  assert.equal(state.scheduledCommands.length, 0);
  const expected = events.at(-1).result.visibleText;
  assert.equal(runtime.runtimeV2ProviderAnswerText(state, events.at(-1)).length, 1651);
  const decision = outcome(state);
  assert.equal(decision?.resultKind, "success");
  assert.equal(decision.finalMarkdown, expected);
  let checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: events.length, updatedAt: state.updatedAt });
  const original = JSON.stringify(checkpoint);
  let clock = state.updatedAt;
  const finals = [];
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: { append: async input => {
      const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
      if (result.checkpoint) checkpoint = result.checkpoint;
      return result;
    } },
    provider: { request: async () => { throw new Error("A complete answer must not trigger resynthesis"); } },
    tool: { execute: async () => { throw new Error("No additional source or effects are required"); } },
    projection: { publish: async input => { if (input.projection.audience === "final") finals.push(input.projection); } },
    clockId: { now: () => ++clock, nextId: kind => `${kind}-${++id}`, nextIdempotencyKey: ({ kind }) => `${kind}-${++id}` },
  }, { aggregate: runtime.normalizeRuntimeV2Checkpoint(JSON.parse(original)).aggregate, revision: checkpoint.revision });
  await controller.driveOnce(decision);
  await controller.resumeTerminalProjection();
  const completed = controller.snapshot().aggregate;
  assert.deepEqual(completed.events.slice(0, events.length), events);
  assert.deepEqual(completed.evidence, state.evidence);
  assert.equal(completed.terminalOutcome.resultKind, "success");
  assert.equal(completed.events.filter(event => event.type === "run.completed").length, 1);
  assert.equal(completed.events.filter(event => event.type === "turn.completed").length, 1);
  assert.equal(new Set(finals.map(projection => projection.id)).size, 1);
  assert.equal(finals[0].markdown.split(expected).length - 1, 1, "the existing status projection preserves the complete natural answer exactly once");
});

test("both successful web reads support an optional later natural answer but do not force finalization", () => {
  for (const name of ["web_search", "web_fetch"]) {
    const observed = tool(base(null, web(name)), name);
    assert.equal(outcome(observed), null, "a receipt alone cannot finish a task");
    assert.equal(runtime.decideNextCommands(observed)[0].payload.mode, "execute");
    const settled = answer(observed);
    assert.equal(outcome(settled)?.resultKind, "success", name);
    assert.deepEqual(outcome(runtime.replayRuntimeV2Events(settled.events)), outcome(settled));
  }
});

test("source, guidance and discovery receipts never become network completion evidence", () => {
  for (const name of ["read_file", "get_project_skeleton", "load_skill", "tool_search"]) {
    assert.equal(outcome(answer(tool(base(), name))), null, name);
  }
});

test("failed, blocked, empty or replayed web receipts cannot support success", () => {
  for (const name of ["web_search", "web_fetch"]) {
    for (const options of [{ status: "failed" }, { status: "blocked" }, { evidence: [] }, { receiptOrigin: "replayed" },
      { evidence: [{ id: "not-tool", kind: "source", target: "file.txt", version: "v1" }] },
      { evidence: [{ id: "not-tool", kind: "validation", target: "test", version: "pass" }] }]) {
      assert.equal(outcome(answer(tool(base(null, web(name)), name, options))), null, `${name} ${JSON.stringify(options)}`);
    }
  }
});

test("a previous failed command remains unresolved after an unrelated successful web read", () => {
  let state = tool(base(), "run_command", { status: "failed", args: { command: "service status", cwd: "." } });
  state = answer(tool(state, "web_fetch"));
  assert.equal(outcome(state), null);
});

test("one successful web read cannot discharge another web call that has only an empty acknowledgement", () => {
  let state = tool(base(), "web_fetch");
  state = answer(tool(state, "web_search", { evidence: [] }));
  assert.equal(outcome(state), null);
});

test("new pending work after a successful web answer cannot reuse that answer", () => {
  let state = answer(tool(base(), "web_fetch"));
  state = provider(state, { toolCalls: [{ id: "pending-read", name: "read_file", arguments: { path: "source.txt" } }] });
  assert.equal(outcome(state), null);
  assert.equal(state.pendingToolCalls.length, 1);
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(state), "");
});

test("explicit typed acceptance, file mutation and implementation contract debts still block a web-based natural final", () => {
  for (const requirement of ["static", "behavioral", "interaction"]) {
    assert.equal(outcome(answer(tool(base(requirement), "web_fetch"))), null, requirement);
  }
  const mutated = tool(base(), "write_file", { evidence: [{ id: "mutation", kind: "mutation", target: "file.txt", version: "v2" }] });
  assert.equal(outcome(answer(tool(mutated, "web_fetch"))), null, "a real mutation still needs matching validation");
  const contracted = tool(base(), "record_execution_contract", { evidence: [], args: {
    summary: "Implement a file", changes: [{ operation: "create", targets: ["file.txt"], change: "Implement", expected_outcome: "Works" }],
    validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Passes" }],
  } });
  assert.equal(outcome(answer(tool(contracted, "web_fetch"))), null, "declared implementation coverage remains mandatory");
  const pendingPlan = { ...answer(tool(base(), "web_fetch")), workPlan: { id: "plan", revision: 1, digest: "digest", status: "reviewing" } };
  assert.equal(outcome(pendingPlan), null, "a WorkPlan keeps its independent review/execution boundary");
});

test("ordinary command and MCP operation receipts retain their existing natural completion path", () => {
  const command = { kind: "requested_operation", channel: "command", exactCommand: "service status" };
  const mcp = { kind: "requested_operation", channel: "external", toolName: "mcp__service__apply", action: "apply" };
  assert.equal(outcome(answer(tool(base(null, command), "run_command", { args: { command: "service status", cwd: "." } })))?.resultKind, "success");
  const actual = { args: { action: "apply" }, effectKind: "external_operation" };
  assert.equal(outcome(answer(tool(base(null, mcp), mcp.toolName, actual)))?.resultKind, "success");
  assert.equal(outcome(answer(tool(base(null, mcp), mcp.toolName, { ...actual, effectKind: "observation" }))), null);
});

test("an Execute web lookup requires results for the explicitly requested URLs", () => {
  const first = "https://example.test/first";
  const second = "https://example.test/second";
  const requirement = requestedRuntimeV2NetworkRead(`Open ${first} and ${second}.`);
  const fetched = (state, url) => tool(state, "web_fetch", { args: { url } });
  assert.deepEqual(requirement.targetUrls, [first, second]);
  const one = fetched(base(null, requirement), first);
  assert.equal(outcome(answer(fetched(one, "https://example.test/other"))), null);
  assert.equal(outcome(answer(fetched(one, second)))?.resultKind, "success");
  assert.equal(outcome(answer(fetched(base(null, { kind: "unspecified" }), first))), null);
});
