import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
const patch = { name: "replace_in_file", arguments: { path: "target.txt", search_text: "before", replace_text: "after" } };

function fixture() {
  let reply;
  let sequence = 0;
  let id = 0;
  let aggregate = null;
  let failNextMutation = false;
  const files = new Map([["target.txt", "before\n"], ["other.txt", "unrelated\n"]]);
  const effects = [];
  const load = createTsModuleLoader({
    "../../lib/streaming": {
      isLocalProfile: () => true,
      isStreamOutputLimited: () => false,
      streamChatCompletion: async () => ({
        content: "",
        toolCalls: [{ id: "wire-call", name: reply.name, arguments: JSON.stringify(reply.arguments) }],
        usage: {},
        protocolViolation: null,
      }),
    },
    "../../lib/providerLaneSettings": {
      deriveBudgetedStreamSettings: () => ({ provider: "OMLX", apiProtocol: "openai", toolProtocol: "native", model: "fixture", contextLimit: 32768 }),
      deriveProviderAdapterCapabilities: () => ({ nativeToolRoundTrip: true, reasoningToggle: false }),
    },
    "../../lib/modelLaneCoordinator": { acquireModelLane: async () => ({ markFirstToken() {}, reportFailure() {}, release() {}, setPressureHandler() {} }) },
    "../../lib/toolExecutor": { executeTool: async (name, args) => {
      if (name === "read_file") return files.get(args.path);
      assert.equal(name, "replace_in_file");
      const source = files.get(args.path);
      assert.ok(source.includes(args.search_text), "the actual mutation still checks current source");
      files.set(args.path, source.replace(args.search_text, args.replace_text));
      effects.push(args.path);
      if (failNextMutation) { failNextMutation = false; throw new Error("Mutation failed after a partial write"); }
      return JSON.stringify({ success: true, changedPaths: [args.path] });
    } },
    "../../lib/toolDiff": { buildToolDiffPreview: async () => undefined },
    "../../lib/ipc": { checkSourceSyntax: async () => ({ applicable: false, hasErrors: false, errors: [] }) },
  });
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const live = createRuntimeV2LiveExecutionState();
  live.providerLaneProfile = { schemaVersion: "provider-lane.v1", nativeTools: true, requiredToolChoice: false, streaming: true, textToolEnvelope: true, reasoning: false, imageInput: false, toolResultRole: "tool" };
  live.messages = [{ role: "system", content: "[MAIN RUNTIME V2] fixture authority" }, { role: "user", runtimeTurnId: turn.turnId, content: "Change before to after in target.txt using its current source." }];
  const state = { config: { language: "en", activeProfile: "local", local: { provider: "OMLX", model: "fixture", toolProtocol: "native" } },
    conversationTurns: [{ id: turn.turnId, userPrompt: "Change before to after in target.txt", status: "executing", blockIds: [] }],
    agentMessages: [], runtimeV2Checkpoints: {}, currentTurnId: turn.turnId, currentTurnExecutionConsent: { turnId: turn.turnId, granted: true }, autoApproveTools: true, autoApproveToolScopes: ["workspace_write"],
    _nextTaskId: () => ++id };
  const append = (type, fields) => {
    aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence: sequence++, eventId: `event-${sequence}`, at: sequence, ...fields });
    state.runtimeV2Checkpoints[turn.turnId] = runtime.createRuntimeV2Checkpoint({ aggregate, revision: sequence, updatedAt: sequence });
  };
  append("turn.admitted", { turn, strategy: "execute", objective: "Change before to after", acceptanceCriteria: [], constraints: [] });
  append("run.started", { run, phase: "acting" });
  const ports = { get: () => state, set: updater => Object.assign(state, typeof updater === "function" ? updater(state) : updater), live,
    context: { turnId: turn.turnId, runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: turn.sessionKey, phaseLanguage: "en", runtimeContextBudget: { contextLimit: 32768, inputBudget: 28672, outputBudget: 4096, readWindowChars: 18000 } },
    nextId: scope => `${scope}-${++id}`, now: () => sequence, logStoreEvent() {} };
  const provider = load("src/store/runtimeV2/executionProviderPort.ts").createRuntimeV2ProviderPort(ports);
  const tool = load("src/store/runtimeV2/executionToolPort.ts").createRuntimeV2ToolPort(ports);
  const propose = async call => {
    reply = call;
    const recoveryPressure = runtime.deriveRuntimeV2ProviderRecoveryPressure(aggregate);
    const command = { kind: "request_model", idempotencyKey: `request-${++id}`, phase: "acting", run,
      payload: { mode: "execute", ...(recoveryPressure && { recoveryPressure }) } };
    append("command.scheduled", { run, command });
    const result = await provider.request({ command, signal: new AbortController().signal });
    append("provider.responded", { run, idempotencyKey: command.idempotencyKey, result });
    return result;
  };
  const execute = async call => {
    const command = { kind: "execute_tool", idempotencyKey: `tool-${++id}`, phase: "acting", run, payload: { toolName: call.name, arguments: call.arguments, toolCallId: call.id } };
    append("command.scheduled", { run, command });
    const receipt = await tool.execute({ command, signal: new AbortController().signal });
    append(receipt.type, receipt);
    return receipt;
  };
  const reject = (status = "blocked", failureKind = "protocol_invalid", failureReasonCode = "mutation_source_lease_missing") => {
    const command = { kind: "execute_tool", idempotencyKey: `rejected-${++id}`, phase: "acting", run, payload: { toolName: patch.name, arguments: patch.arguments, toolCallId: `rejected-call-${id}` } };
    append("command.scheduled", { run, command });
    append("tool.completed", { run, idempotencyKey: command.idempotencyKey, status, failureKind, failureReasonCode, evidence: [] });
  };
  const read = async path => execute((await propose({ name: "read_file", arguments: { path } })).toolCalls[0]);
  const restore = () => {
    const saved = runtime.serializeRuntimeV2CheckpointMap(state.runtimeV2Checkpoints);
    const checkpoint = runtime.normalizeRuntimeV2Checkpoint(saved[turn.turnId]);
    aggregate = checkpoint.aggregate;
    state.runtimeV2Checkpoints[turn.turnId] = checkpoint;
    const fresh = createRuntimeV2LiveExecutionState();
    fresh.messages = live.messages.slice(0, 2);
    fresh.providerLaneProfile = live.providerLaneProfile;
    load("src/store/runtimeV2/executionProviderHistory.ts").restoreRuntimeV2ExecutionHistory(fresh, aggregate);
    Object.assign(live, fresh);
  };
  return { propose, execute, reject, read, files, effects, live, load, append, restore, failMutation: () => { failNextMutation = true; }, get aggregate() { return aggregate; } };
}

test("ProviderPort retries an unexecuted missing-source patch after a fresh ToolPort source receipt in the same Run", async () => {
  const f = fixture();
  const first = await f.execute((await f.propose(patch)).toolCalls[0]);
  assert.equal(first.status, "blocked");
  assert.equal(first.failureReasonCode, "mutation_source_lease_missing");
  assert.deepEqual(first.missingSourceTargets, ["target.txt"]);
  assert.deepEqual(f.effects, []);
  const read = await f.read("target.txt");
  assert.equal(read.status, "succeeded");
  assert.ok(read.evidence.some(entry => entry.kind === "source" && entry.version));
  const retry = await f.propose(patch);
  assert.equal(retry.toolCalls.length, 1, "fresh source repairs the prerequisite; the exact patch must reach its original guard again");
  const committed = await f.execute(retry.toolCalls[0]);
  assert.equal(committed.status, "succeeded");
  assert.equal(f.files.get("target.txt"), "after\n");
  assert.deepEqual(f.effects, ["target.txt"]);
  assert.equal(f.aggregate.events.filter(event => event.type === "run.started").length, 1);
  assert.equal(f.aggregate.terminalOutcome, null, "source recovery does not create completion or validation");
});

test("reopening proposal eligibility never grants a source lease for text missing from the fresh read", async () => {
  const f = fixture();
  await f.execute((await f.propose(patch)).toolCalls[0]);
  f.files.set("target.txt", "different current text\n");
  await f.read("target.txt");
  const retry = await f.propose(patch);
  assert.equal(retry.toolCalls.length, 1);
  const guarded = await f.execute(retry.toolCalls[0]);
  assert.equal(guarded.status, "blocked");
  assert.equal(guarded.failureReasonCode, "mutation_source_text_mismatch");
  assert.equal(f.files.get("target.txt"), "different current text\n");
  assert.deepEqual(f.effects, []);
});

test("a real ToolPort partial execution failure stays closed after a new parent source receipt", async () => {
  const f = fixture();
  await f.read("target.txt");
  f.failMutation();
  const failed = await f.execute((await f.propose(patch)).toolCalls[0]);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failureKind, "execution_failed");
  assert.equal(f.files.get("target.txt"), "after\n", "the failed executor already produced an effect");
  const call = { id: "post-failure-fresh-read", name: "read_file", arguments: { path: "target.txt" } };
  f.live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] });
  const source = await f.execute(call);
  assert.equal(source.status, "succeeded");
  assert.ok(source.evidence.some(entry => entry.kind === "source" && entry.version));
  assert.equal((await f.propose(patch)).toolCalls.length, 0);
  assert.deepEqual(f.effects, ["target.txt"], "a new read cannot replay an executor that already ran");
});

test("a verified cache replay after an evicted edit restores eligibility, without new evidence or a second write", async () => {
  const f = fixture();
  await f.read("target.txt");
  const edit = (await f.propose(patch)).toolCalls[0];
  f.live.mutationSourceCoverageByToolCallId.set(edit.id, []); // The original pair did not survive this decision.
  assert.equal((await f.execute(edit)).failureReasonCode, "mutation_source_lease_missing");
  const replay = await f.read("target.txt");
  assert.equal(replay.receiptOrigin, "replayed");
  assert.deepEqual(replay.evidence, []);
  assert.deepEqual(f.effects, []);
  f.restore();
  const retry = await f.propose(patch);
  assert.equal(retry.toolCalls.length, 1);
  assert.equal((await f.execute(retry.toolCalls[0])).status, "succeeded");
  assert.deepEqual(f.effects, ["target.txt"]);
  assert.equal((await f.propose(patch)).toolCalls.length, 0);
});

test("the same visible cache request after explicit alternative feedback pauses, a distinct call stays open", async () => {
  const f = fixture();
  const call = { name: "read_file", arguments: { path: "target.txt" } };
  const runtime = f.load("src/lib/runtime-v2/index.ts");
  const { isPostAlternativeRepetitionStall } = f.load("src/store/runtimeV2/executionOutcome.ts");
  const stalled = state => isPostAlternativeRepetitionStall(state, runtime.deriveRuntimeV2ProviderRecoveryPressure(state));
  await f.read("target.txt");
  assert.equal((await f.read("target.txt")).receiptOrigin, "replayed");
  assert.equal((await f.propose(call)).actionReceipts[0].reasonCode, "source_already_visible");
  assert.equal(stalled(f.aggregate), false);
  assert.equal((await f.propose(call)).actionReceipts[0].priorFeedbackObserved, true);
  assert.equal(stalled(f.aggregate), false, "alternative not yet offered");
  assert.equal((await f.propose(call)).actionReceipts[0].priorFeedbackObserved, true);
  assert.equal(stalled(f.aggregate), true);
  assert.equal(stalled(runtime.replayRuntimeV2Events(f.aggregate.events)), true);
  const { runtimeV2ExecutionRecoveryBlocker } = f.load("src/store/runtimeV2/executionOutcome.ts");
  const { blocker } = runtimeV2ExecutionRecoveryBlocker({
    aggregate: f.aggregate, pressure: runtime.deriveRuntimeV2ProviderRecoveryPressure(f.aggregate),
    lease: null, now: 100, language: "zh",
  });
  const requestId = "recover";
  f.append("run.paused", { run, blocker: { ...blocker, requestId } });
  f.restore();
  assert.equal(f.aggregate.run.blocker.reasonCode, "recovery_stalled");
  assert.deepEqual(runtime.decideNextCommands(f.aggregate), []);
  assert.equal(f.aggregate.terminalOutcome, null);
  f.append("run.decision_recorded", { run, requestId, choice: "recheck" });
  f.append("run.resumed", { run, requestId });
  assert.equal(stalled(f.aggregate), false);
  assert.equal((await f.propose(patch)).toolCalls.length, 1);
  assert.equal(stalled(f.aggregate), false);
});

test("an exact limited read replays once, then names the visible page without blocking continuation", async () => {
  const f = fixture();
  const { formatReadFileWindowForModel, ensureVersionedReadFileResultForModel } = f.load("src/lib/readFileWindow.ts");
  const text = "first\nsecond\nthird\n";
  const args = { path: "target.txt", max_chars: 7 };
  const version = "sha256-" + f.load("src/lib/sha256.ts").sha256Hex(text);
  f.files.set(args.path, ensureVersionedReadFileResultForModel(args.path, formatReadFileWindowForModel(args.path, text, args), version));
  const call = { name: "read_file", arguments: args };
  const first = await f.execute((await f.propose(call)).toolCalls[0]);
  assert.match(first.modelContent, /returnedLines: 1-1/);
  assert.equal((await f.execute((await f.propose(call)).toolCalls[0])).receiptOrigin, "replayed");
  const repeated = await f.propose(call);
  assert.equal(repeated.toolCalls.length, 0, "an identical page is already visible");
  assert.equal(repeated.actionReceipts[0].reasonCode, "source_already_visible");
  const continuation = await f.propose({ ...call, arguments: { ...args, start_line: 2 } });
  assert.equal(continuation.toolCalls.length, 1);
  assert.equal(continuation.toolCalls[0].reusedReadReceiptDigest, undefined);
});

for (const control of ["executed_failure", "permission_denied", "mismatched_target", "old_read", "later_permission_denied", "earlier_execution_failure", "earlier_permission_denied"]) test(`source prerequisite retry does not reopen ${control}`, async () => {
  const f = fixture();
  if (control === "old_read") await f.read("target.txt");
  if (control === "earlier_execution_failure") f.reject("failed", "execution_failed", "mutation_execution_failed");
  if (control === "earlier_permission_denied") f.reject("blocked", "not_authorized", "turn_capability_restricted");
  if (control === "executed_failure") f.reject("failed", "execution_failed", "mutation_execution_failed");
  else if (control === "permission_denied") f.reject("blocked", "not_authorized", "turn_capability_restricted");
  else f.reject();
  if (control === "later_permission_denied") f.reject("blocked", "not_authorized", "turn_capability_restricted");
  if (control !== "old_read") await f.read(control === "mismatched_target" ? "other.txt" : "target.txt");
  const retry = await f.propose(patch);
  assert.equal(retry.toolCalls.length, 0);
  assert.ok(retry.diagnostics.some(entry => entry.code === "repeated_action_rejected"));
  assert.deepEqual(f.effects, []);
});

test("a mixed patch reopens once its missing source arrives without reading the same good file again", async () => {
  const f = fixture();
  const batch = { name: "apply_patch", arguments: { patch: [
    "*** Begin Patch", "*** Update File: target.txt", "@@", "-before", "+after",
    "*** Update File: other.txt", "@@", "-unrelated", "+changed", "*** End Patch",
  ].join("\n") } };
  await f.read("target.txt");
  const receipt = await f.execute((await f.propose(batch)).toolCalls[0]);
  assert.equal(receipt.status, "blocked");
  assert.deepEqual(receipt.missingSourceTargets, ["other.txt"]);
  assert.deepEqual(f.effects, []);
  const duplicate = await f.propose(batch);
  assert.equal(duplicate.toolCalls.length, 0);
  const feedback = duplicate.actionReceipts[0].feedback;
  assert.match(feedback, /read_file/);
  assert.match(feedback, /other\.txt/);
  assert.doesNotMatch(feedback, /target\.txt|materially different|\+changed/);
  await f.read("other.txt");
  const runtime = f.load("src/lib/runtime-v2/index.ts");
  const replay = runtime.replayRuntimeV2Events(f.aggregate.events);
  const facts = f.load("src/store/runtimeV2/executionProviderEffectFacts.ts").deriveRuntimeV2ProviderEffectFacts(replay);
  assert.equal(facts.rejectedActionIdentities.size, 0);
  assert.equal((await f.propose(batch)).toolCalls.length, 1);
  assert.deepEqual(f.effects, []);
});

test("source prerequisites survive replay without a provider call ID or per-path rejection detail", async () => {
  const f = fixture();
  f.reject();
  const runtime = f.load("src/lib/runtime-v2/index.ts");
  const { deriveRuntimeV2ProviderEffectFacts } = f.load("src/store/runtimeV2/executionProviderEffectFacts.ts");
  const replay = () => deriveRuntimeV2ProviderEffectFacts(runtime.replayRuntimeV2Events(f.aggregate.events.map(event => {
    if (event.type !== "command.scheduled" || event.command.payload.toolName !== patch.name) return event;
    const { toolCallId, ...payload } = event.command.payload;
    return { ...event, command: { ...event.command, payload } };
  })));
  assert.equal(replay().rejectedActionIdentities.size, 1);
  await f.read("other.txt");
  assert.equal(replay().rejectedActionIdentities.size, 1);
  await f.read("target.txt");
  assert.equal(replay().rejectedActionIdentities.size, 0);
  assert.deepEqual(f.effects, []);
});

test("missing sources are computed across the whole patch before limiting the displayed list", () => {
  const feedback = createTsModuleLoader()("src/store/runtimeV2/executionProviderFeedback.ts").runtimeV2RepeatedActionFeedback;
  const paths = Array.from({length: 10}, (_, i) => `part-${i}.txt`);
  const call = { name: "apply_patch", arguments: { patch: [
    "*** Begin Patch", ...paths.flatMap(path => [`*** Update File: ${path}`, "@@", "-x", "+y"]), "*** End Patch",
  ].join("\n") } };
  const text = feedback({ call, reason: "already_rejected", workspace: "/fixture", visibleSourceTargets: paths.slice(0, 8) });
  assert.match(text, /part-8\.txt.*part-9\.txt/);
  assert.doesNotMatch(text, /part-0\.txt|already visible|\+y/);
});

test("an already visible character page closes without granting a mutation lease or blocking the next offset", async () => {
  const f = fixture();
  const { formatReadFileWindowForModel, ensureVersionedReadFileResultForModel } = f.load("src/lib/readFileWindow.ts");
  const text = "before 🌿 " + "a".repeat(60);
  const args = { path: "target.txt", max_chars: 9 };
  const version = "sha256-" + f.load("src/lib/sha256.ts").sha256Hex(text);
  f.files.set(args.path, ensureVersionedReadFileResultForModel(args.path, formatReadFileWindowForModel(args.path, text, args), version));
  const call = { name: "read_file", arguments: args };
  const first = await f.execute((await f.propose(call)).toolCalls[0]);
  assert.match(first.modelContent, /returnedCharRange: 0-9/);
  assert.equal((await f.execute((await f.propose(call)).toolCalls[0])).receiptOrigin, "replayed");
  const repeated = await f.propose(call);
  assert.deepEqual(f.live.latestProviderRequestSourceCoverage, []);
  assert.equal(repeated.toolCalls.length, 0);
  assert.equal(repeated.actionReceipts[0].reasonCode, "source_already_visible");
  const continuation = await f.propose({ ...call, arguments: { ...args, start_char: 9 } });
  assert.equal(continuation.toolCalls.length, 1);
  assert.equal(continuation.toolCalls[0].reusedReadReceiptDigest, undefined);
});

test("a replay cannot overwrite disk drift or keep the next actual read closed", async () => {
  const f = fixture();
  const call = { name: "read_file", arguments: { path: "target.txt" } };
  await f.read("target.txt");
  const edit = (await f.propose(patch)).toolCalls[0];
  f.live.mutationSourceCoverageByToolCallId.set(edit.id, []);
  assert.equal((await f.execute(edit)).failureReasonCode, "mutation_source_lease_missing");
  assert.equal((await f.read("target.txt")).receiptOrigin, "replayed");
  assert.equal((await f.propose(call)).actionReceipts[0].reasonCode, "source_already_visible");
  f.files.set("target.txt", "external edit\n");
  const reattempt = (await f.propose(patch)).toolCalls[0];
  const denied = await f.execute(reattempt);
  assert.equal(denied.failureReasonCode, "mutation_source_changed");
  assert.deepEqual(f.effects, []);
  f.restore();
  const next = await f.propose(call);
  assert.equal(next.toolCalls.length, 1);
  assert.equal(next.toolCalls[0].reusedReadReceiptDigest, undefined);
  const current = await f.execute(next.toolCalls[0]);
  assert.match(current.modelContent, /external edit/);
  assert.equal(f.files.get("target.txt"), "external edit\n");
});

test("a cached prefix missing the patch text cannot reopen a rejected mutation", async () => {
  const f = fixture();
  const { formatReadFileWindowForModel, ensureVersionedReadFileResultForModel } = f.load("src/lib/readFileWindow.ts");
  const text = "unrelated\nbefore\n";
  const path = "target.txt";
  const args = { path, end_line: 1 };
  const version = "sha256-" + f.load("src/lib/sha256.ts").sha256Hex(text);
  f.files.set(path, ensureVersionedReadFileResultForModel(path, formatReadFileWindowForModel(path, text, args), version));
  const call = { name: "read_file", arguments: args };
  await f.execute((await f.propose(call)).toolCalls[0]);
  f.reject();
  const replay = await f.execute((await f.propose(call)).toolCalls[0]);
  assert.equal(replay.receiptOrigin, "replayed");
  assert.equal((await f.propose(patch)).toolCalls.length, 0);
  assert.deepEqual(f.effects, []);
});
