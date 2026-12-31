import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const root = process.cwd();
const cache = new Map();
const sideEffects = [];
function loadTs(file) {
  const source = path.resolve(file);
  if (source === path.join(root, "src/lib/toolExecutor.ts")) return {
    executeTool: async (...args) => { sideEffects.push(args); return "unexpected execution"; },
  };
  if (source === path.join(root, "src/lib/ipc.ts")) return {
    shellPermissionPreflight: async (...args) => { sideEffects.push(args); throw new Error("unexpected approval preflight"); },
  };
  if (cache.has(source)) return cache.get(source);
  const module = { exports: {} };
  cache.set(source, module.exports);
  const output = ts.transpileModule(fs.readFileSync(source, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: source,
  }).outputText;
  const require = createRequire(source);
  new Function("exports", "module", "require", output)(module.exports, module, (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(source), specifier);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (candidate.endsWith(".ts") && fs.existsSync(candidate)) return loadTs(candidate);
      }
    }
    return require(specifier);
  });
  return module.exports;
}

const surface = loadTs("src/store/runtime/providerToolSurface.ts");
const runtime = loadTs("src/lib/runtime/index.ts");
const { createRuntimeV2ToolPort } = loadTs("src/store/runtime/executionToolPort.ts");
const { createRuntimeV2LiveExecutionState } = loadTs("src/store/runtime/executionTypes.ts");
const { deriveRuntimeV2ProviderEffectFacts } = loadTs("src/store/runtime/executionProviderEffectFacts.ts");

const shellCalls = () => ["tool --version", "tool status", "tool inspect", "tool check"].map((command, index) => ({
  id: `shell-${index}`, name: "run_command", arguments: { command },
}));

test("shell retries compare process inputs while retaining the original approval description", () => {
  const identity = surface.runtimeV2ProviderToolCallIdentity;
  const first = { id: "one", name: "run_command", arguments: { command: "python3 check.py", description: "Check files" } };
  const next = { id: "two", name: first.name, arguments: { ...first.arguments, cwd: ".", description: "Verify output" } };
  const rejected = new Set([identity(first)]);
  assert.equal(identity(first), identity(next));
  assert.equal(surface.boundRuntimeV2ProviderToolCalls([next], new Set(), rejected).selection, "all_rejected");
  assert.deepEqual(surface.boundRuntimeV2ProviderToolCalls([next]).accepted, [next], "a cleared retry boundary permits rechecking");
  assert.equal(next.arguments.description, "Verify output");
  assert.equal(first.arguments.description, "Check files");
  assert.equal(identity({ ...first, arguments: { ...first.arguments, workdir: "src" } }),
    identity({ ...next, arguments: { ...next.arguments, cwd: "src" } }));
  for (const changed of [{ command: "python3 other.py" }, { cwd: "src" }, { input: "data" }, { timeout_ms: 2000 }]) {
    assert.notEqual(identity(first), identity({ ...next, arguments: { ...next.arguments, ...changed } }));
  }
  assert.notEqual(identity({ ...first, name: "mcp_call" }), identity({ ...first, name: "mcp_call",
    arguments: { ...first.arguments, description: "a new issue" } }));
});

function ledger(calls = shellCalls(), sourceEvidence = []) {
  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submission" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  let sequence = 0;
  const event = (type, fields) => ({ schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: sequence++, eventId: `event-${sequence}`, at: sequence, type, ...fields });
  let aggregate = runtime.transition(null, event("turn.admitted", { turn, strategy: "execute", objective: "Run the requested command checks", constraints: [], acceptanceCriteria: [] }));
  aggregate = runtime.transition(aggregate, event("run.started", { run, phase: "observing" }));
  for (const evidence of sourceEvidence) {
    aggregate = runtime.transition(aggregate, event("observation.recorded", { run, evidence }));
  }
  const provider = { kind: "request_model", phase: "observing", run, idempotencyKey: "provider", payload: { mode: "execute" } };
  aggregate = runtime.transition(aggregate, event("command.scheduled", { run, command: provider }));
  aggregate = runtime.transition(aggregate, event("provider.responded", { run, idempotencyKey: provider.idempotencyKey, result: { visibleText: "", toolCalls: calls, diagnostics: [] } }));
  return {
    run, turn, event,
    get aggregate() { return aggregate; },
    apply(type, fields) { aggregate = runtime.transition(aggregate, event(type, fields)); return aggregate; },
  };
}

test("the same source window is scheduled once per read batch, with separate transport receipts", () => {
  const first = { id: "read-1", name: "read_file", arguments: { path: "src/lib.rs", start_line: 10 } };
  const duplicate = { ...first, id: "read-2", arguments: { start_line: 10, path: "src/lib.rs" } };
  const next = { ...first, id: "read-3", arguments: { path: "src/lib.rs", start_line: 11 } };
  const spawn = { id: "child", name: "spawn_subagent", arguments: { objective: "Review" } };
  const bind = calls => surface.boundRuntimeV2ProviderToolCalls(calls, new Set(), new Set(), { allowSequentialEffects: true });
  const feedback = loadTs("src/store/runtime/executionProviderFeedback.ts");
  const tasks = { id: "tasks", name: "update_tasks", arguments: { items: [] } };
  for (const other of [[], [spawn], [tasks], [tasks, spawn]]) {
    const batch = bind([first, ...other, next, duplicate]);
    assert.deepEqual(batch.accepted, [first, ...other, next]);
    assert.deepEqual(batch.discarded, [duplicate]);
    const [receipt] = feedback.buildRuntimeV2UnexecutedActionReceipts({ calls: batch.discarded, nextId: () => "receipt-id",
      workspace: "/workspace", sourceAlreadyVisibleIdentities: new Set() });
    assert.equal(receipt.call.id, "receipt-id");
    assert.equal(receipt.actionIdentity, surface.runtimeV2ProviderToolCallIdentity(first));
    assert.equal(receipt.status, "not_executed");
    assert.equal(receipt.reasonCode, "provider_batch_deferred");
  }
  const shell = [first, shellCalls()[0], duplicate];
  assert.deepEqual(bind(shell).accepted, shell);
  assert.deepEqual(bind(shell).freshReadCalls, [duplicate]);
  const live = ["first", "second"].map(id => ({ id, name: "capture_unity_game_view", arguments: {} }));
  assert.deepEqual(bind(live).accepted, live);
});

test("a homogeneous shell decision retains every novel command for sequential Runtime fences", () => {
  const calls = shellCalls();
  const batch = surface.boundRuntimeV2ProviderToolCalls(calls);
  assert.deepEqual(batch.accepted, calls);
  assert.deepEqual(batch.discarded, []);
  assert.equal(batch.selection, "sequential_shell_batch");
});

test("shell batching preserves read companions while isolating file mutations and child scheduling", () => {
  for (const name of ["read_file", "load_skill"]) {
    const calls = [shellCalls()[0], { id: "observation", name, arguments: {} }];
    const batch = surface.boundRuntimeV2ProviderToolCalls(
      calls, new Set(), new Set(), { allowSequentialEffects: true },
    );
    assert.deepEqual(batch.accepted, calls);
    assert.deepEqual(batch.discarded, []);
    assert.equal(batch.selection, "sequential_shell_batch");
  }
  for (const name of ["replace_in_file", "spawn_subagent"]) {
    const calls = [shellCalls()[0], { id: "other", name, arguments: {} }];
    const batch = surface.boundRuntimeV2ProviderToolCalls(
      calls, new Set(), new Set(), { allowSequentialEffects: true },
    );
    assert.deepEqual(batch.accepted, [calls[0]]);
    assert.deepEqual(batch.discarded, [calls[1]]);
  }
});

test("shell batches skip successes and duplicates, but stop in order at a rejected command", () => {
  const calls = shellCalls();
  const batch = surface.boundRuntimeV2ProviderToolCalls(
    [...calls, { ...calls[2], id: "same-effect" }],
    new Set([surface.runtimeV2ProviderToolCallIdentity(calls[0])]),
    new Set([surface.runtimeV2ProviderToolCallIdentity(calls[1])]),
  );
  assert.deepEqual(batch.accepted, []);
  assert.equal(batch.selection, "all_rejected");
  const priorSuccess = new Set([surface.runtimeV2ProviderToolCallIdentity(calls[0])]);
  assert.deepEqual(surface.boundRuntimeV2ProviderToolCalls(
    [...calls, { ...calls[2], id: "same-effect" }], priorSuccess,
  ).accepted, calls.slice(1));
  assert.deepEqual(surface.boundRuntimeV2ProviderToolCalls(
    calls, priorSuccess, new Set([surface.runtimeV2ProviderToolCallIdentity(calls[2])]),
  ).accepted, [calls[1]]);
});

test("a parent preserves ordered file writes without batching reads or enlarging the child surface", () => {
  const calls = Array.from({ length: 13 }, (_, i) => ({ id: "write-" + i, name: "write_file",
    arguments: { path: "src/" + i + ".txt", content: "item " + i } }));
  const batch = (items, ...sets) => surface.boundRuntimeV2ProviderToolCalls(items,
    sets[0], sets[1], { allowSequentialEffects: true });
  assert.deepEqual(batch(calls).accepted, calls);
  assert.deepEqual(surface.boundRuntimeV2ProviderToolCalls(calls).accepted, calls.slice(0, 1));
  const withDuplicate = [...calls, { ...calls[1], id: "duplicate" }];
  assert.deepEqual(batch(withDuplicate, new Set([surface.runtimeV2ProviderToolCallIdentity(calls[0])])).accepted, calls.slice(1));
  for (const name of ["run_command", "read_file", "spawn_subagent"]) {
    const other = { ...calls[0], name };
    assert.deepEqual(batch([other, calls[1]]).accepted, [other]);
  }
  const f = ledger(calls);
  const interruption = loadTs("src/store/runtime/executionSequentialShellBatch.ts").runtimeV2SequentialShellBatchInterruption;
  for (const [index, call] of calls.entries()) {
    const [command] = runtime.decideNextCommands(f.aggregate);
    assert.equal(command.payload.toolCallId, call.id);
    assert.equal(interruption(f.aggregate, command)?.reasonCode,
      index > 1 ? "provider_batch_predecessor_failed" : undefined);
    f.apply("command.scheduled", { run: f.run, command });
    f.apply("tool.completed", { run: f.run, idempotencyKey: command.idempotencyKey,
      status: index === 0 ? "succeeded" : index === 1 ? "failed" : "blocked", evidence: [] });
  }
  assert.deepEqual(f.aggregate.pendingToolCalls, []);
});

test("file edits sharing a source version defer the ordered tail before stale preflight", () => {
  const batch = calls => surface.boundRuntimeV2ProviderToolCalls(calls, new Set(), new Set(), { allowSequentialEffects: true });
  const first = { id: "one", name: "write_file", arguments: { path: "src/new.txt", content: "first" } };
  const patch = { id: "two", name: "apply_patch", arguments: { patch:
    "*** Begin Patch\n*** Update File: src/old.txt\n*** Move to: src/renamed.txt\n@@\n-before\n+after\n*** End Patch" } };
  const last = { id: "last", name: "write_file", arguments: { path: "other.txt", content: "last" } };
  const receipts = loadTs("src/store/runtime/executionProviderFeedback.ts").buildRuntimeV2UnexecutedActionReceipts;
  assert.deepEqual(batch([first, patch, last]).accepted, [first, patch, last]);
  for (const conflict of [
    { name: "delete_workspace_path", arguments: { path: "./src/new.txt" } },
    { name: "replace_in_file", arguments: { path: "src/old.txt", old_text: "before", new_text: "again" } },
    { name: "write_file", arguments: { path: "src/renamed.txt", content: "again" } },
    { name: "apply_patch", arguments: { patch: "*** Begin Patch\n*** Delete File: src/new.txt\n*** End Patch" } },
  ]) {
    const next = { id: "conflict", ...conflict };
    const group = batch([first, patch, next, last]);
    assert.deepEqual(group.accepted, [first, patch]);
    assert.deepEqual(group.discarded, [next, last]);
    let id = 0;
    const blocked = receipts({ calls: group.discarded, nextId: () => "d" + ++id, workspace: "/sandbox",
      sourceAlreadyVisibleIdentities: new Set() });
    assert.deepEqual(blocked.map(item => item.reasonCode), ["provider_batch_deferred", "provider_batch_deferred"]);
    assert.ok(blocked.every(item => item.status === "not_executed"));
  }
});

test("the reducer schedules all retained shell commands one at a time with individual receipts", () => {
  const calls = shellCalls();
  const f = ledger(calls);
  for (const call of calls) {
    const [command] = runtime.decideNextCommands(f.aggregate);
    assert.equal(command.kind, "execute_tool");
    assert.equal(command.payload.toolCallId, call.id);
    f.apply("command.scheduled", { run: f.run, command });
    assert.deepEqual(runtime.decideNextCommands(f.aggregate), [], "another effect cannot start before the scheduled command settles");
    f.apply("tool.completed", { run: f.run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [] });
  }
  assert.deepEqual(f.aggregate.pendingToolCalls, []);
  assert.equal(f.aggregate.events.filter((event) => event.type === "tool.completed").length, 4);
});

test("canceling a queued shell batch stops before any remaining command is scheduled", async () => {
  const f = ledger();
  const abort = new AbortController();
  abort.abort();
  const invoked = [];
  let id = 0;
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: { append: async ({ expectedRevision }) => ({ disposition: "committed", checkpoint: { revision: expectedRevision + 1 } }) },
    provider: { request: async () => { invoked.push("provider"); throw new Error("Canceled batch requested inference"); } },
    tool: { execute: async () => { invoked.push("tool"); throw new Error("Canceled batch ran a command"); } },
    scheduler: { execute: async () => { invoked.push("scheduler"); throw new Error("Canceled batch scheduled work"); } },
    projection: { publish: async () => {} },
    clockId: { now: () => 100, nextId: (scope) => `${scope}-${++id}` },
  }, { aggregate: f.aggregate, revision: 1 }, { abortSignal: abort.signal });
  assert.equal(await controller.driveOnce(), false);
  assert.deepEqual(invoked, []);
  const after = controller.snapshot().aggregate;
  assert.equal(after.terminalOutcome.resultKind, "canceled");
  assert.equal(after.events.filter((event) => event.type === "command.scheduled" && event.command.kind === "execute_tool").length, 0);
});

test("a control-plane completion without an actual tool receipt cannot release the next shell command", async () => {
  sideEffects.length = 0;
  const f = ledger();
  const [first] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: first });
  f.apply("command.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status: "succeeded" });
  const [command] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command });
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: shellCalls().map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
  const port = createRuntimeV2ToolPort({
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }) } }),
    context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
    live, nextId: (scope) => `${scope}-1`, now: () => 100, logStoreEvent() {},
  });
  const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
  assert.equal(receipt.type, "tool.completed");
  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.failureReasonCode, "provider_batch_predecessor_unsettled");
  assert.deepEqual(sideEffects, []);
});

test("a malformed passed not-executed validator cannot release later shell effects", async () => {
  sideEffects.length = 0;
  const calls = [{ id: "unexecuted-validator", name: "run_command", arguments: { command: "npm test" } }, shellCalls()[1]];
  const f = ledger(calls);
  const [first] = runtime.decideNextCommands(f.aggregate);
  assert.equal(first.kind, "execute_validation");
  f.apply("command.scheduled", { run: f.run, command: first });
  f.apply("validation.completed", { run: f.run, idempotencyKey: first.idempotencyKey, passed: true, failureKind: "not_executed", evidence: [] });
  const [command] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command });
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
  const port = createRuntimeV2ToolPort({
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }) } }),
    context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
    live, nextId: (scope) => `${scope}-1`, now: () => 100, logStoreEvent() {},
  });
  const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
  assert.equal(receipt.type, "tool.completed");
  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.failureReasonCode, "provider_batch_predecessor_failed");
  assert.deepEqual(sideEffects, []);
});

for (const status of ["failed", "blocked"]) {
  test(`a ${status} predecessor closes the remaining shell pairs without approvals or execution`, async () => {
    sideEffects.length = 0;
    const calls = shellCalls();
    const f = ledger(calls);
    const [first] = runtime.decideNextCommands(f.aggregate);
    f.apply("command.scheduled", { run: f.run, command: first });
    f.apply("tool.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status, failureKind: "execution_failed", evidence: [] });
    const live = createRuntimeV2LiveExecutionState();
    live.messages.push({ role: "assistant", content: "", tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
    const port = createRuntimeV2ToolPort({
      get: () => ({ config: {}, currentTurnExecutionConsent: { turnId: "turn", granted: true }, runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }) } }),
      context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
      live, nextId: (scope) => `${scope}-${f.aggregate.nextSequence}`, now: () => 100, logStoreEvent() {},
    });
    for (const call of calls.slice(1)) {
      const [command] = runtime.decideNextCommands(f.aggregate);
      f.apply("command.scheduled", { run: f.run, command });
      const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
      assert.equal(receipt.type, "tool.completed");
      assert.equal(receipt.status, "blocked");
      assert.equal(receipt.failureReasonCode, "provider_batch_predecessor_failed");
      assert.deepEqual(receipt.evidence, []);
      assert.match(String(live.messages.at(-1)?.content), /not executed/i);
      assert.equal(live.messages.at(-1)?.tool_call_id, call.id);
      const { type, ...fields } = receipt;
      f.apply(type, fields);
    }
    assert.deepEqual(sideEffects, [], "skipped calls must not cross authorization, IPC or shell boundaries");
    assert.deepEqual(f.aggregate.pendingToolCalls, []);
    const effects = deriveRuntimeV2ProviderEffectFacts(f.aggregate);
    const attempted = surface.completedRuntimeV2ProviderToolCallIdentities(live.messages, effects);
    for (const call of calls.slice(1)) {
      assert.ok(effects.unexecutedToolCallIds.has(call.id));
      assert.ok(!attempted.has(surface.runtimeV2ProviderToolCallIdentity(call)), "a skipped command remains eligible for a fresh provider decision");
    }
  });
}

test("a skipped validator creates no validation evidence or failed-validator frontier", async () => {
  sideEffects.length = 0;
  const calls = [shellCalls()[0], { id: "validator", name: "run_command", arguments: { command: "npm test" } }];
  const f = ledger(calls);
  const [first] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: first });
  f.apply("tool.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status: "failed", failureKind: "execution_failed", evidence: [] });
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
  const [command] = runtime.decideNextCommands(f.aggregate);
  assert.equal(command.kind, "execute_validation");
  f.apply("command.scheduled", { run: f.run, command });
  const port = createRuntimeV2ToolPort({
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }) } }),
    context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
    live, nextId: (scope) => `${scope}-1`, now: () => 100, logStoreEvent() {},
  });
  const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
  assert.equal(receipt.type, "validation.completed");
  assert.equal(receipt.passed, false);
  assert.equal(receipt.failureKind, "not_executed");
  assert.equal(receipt.failureReasonCode, "provider_batch_predecessor_failed");
  assert.deepEqual(receipt.evidence, []);
  f.apply(receipt.type, receipt);
  const effects = deriveRuntimeV2ProviderEffectFacts(f.aggregate);
  assert.ok(effects.unexecutedToolCallIds.has("validator"));
  assert.ok(!effects.failedValidationToolCallIds.has("validator"));
  assert.ok(!surface.completedRuntimeV2ProviderToolCallIdentities(live.messages, effects).has(surface.runtimeV2ProviderToolCallIdentity(calls[1])));
  assert.deepEqual(sideEffects, []);
});

test("a new provider decision is not poisoned by a prior batch's failed predecessor", async () => {
  const f = ledger();
  const [first] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: first });
  f.apply("tool.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status: "failed", failureKind: "execution_failed", evidence: [] });
  const retry = { id: "fresh-inspection", name: "run_command", arguments: { command: "tool inspect" } };
  const request = { kind: "request_model", phase: "observing", run: f.run, idempotencyKey: "new-provider-decision", payload: { mode: "execute" } };
  f.apply("command.scheduled", { run: f.run, command: request });
  f.apply("provider.responded", { run: f.run, idempotencyKey: request.idempotencyKey, result: { visibleText: "", toolCalls: [retry], diagnostics: [] } });
  const [command] = runtime.decideNextCommands(f.aggregate);
  const { runtimeV2SequentialShellBatchInterruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  assert.equal(runtimeV2SequentialShellBatchInterruption(f.aggregate, command), null);
});


const observationCalls = () => [
  { id: "skill", name: "load_skill", arguments: { skill_id: "fixture-guidance" } },
  { id: "shell", name: "run_command", arguments: { command: "tool status" } },
  { id: "source", name: "read_file", arguments: { path: "src/current.ts" } },
  { id: "check", name: "run_command", arguments: { command: "npm test" } },
];

for (const failureIndex of [0, 1, 2]) {
  for (const failureStatus of ["failed", "blocked", "canceled"]) {
    test(`a mixed observation batch skips every sibling after ${failureStatus} member ${failureIndex} without authorization or execution`, async () => {
      sideEffects.length = 0;
      const calls = observationCalls();
      const f = ledger(calls);
      for (let index = 0; index <= failureIndex; index += 1) {
        const [command] = runtime.decideNextCommands(f.aggregate);
        assert.equal(command.payload.toolCallId, calls[index].id);
        f.apply("command.scheduled", { run: f.run, command });
        if (index === failureIndex && failureStatus === "canceled") {
          f.apply("command.completed", { run: f.run, idempotencyKey: command.idempotencyKey, status: "canceled" });
        } else {
          f.apply("tool.completed", {
            run: f.run, idempotencyKey: command.idempotencyKey,
            status: index === failureIndex ? failureStatus : "succeeded", evidence: [],
          });
        }
      }
      const live = createRuntimeV2LiveExecutionState();
      live.messages.push({ role: "assistant", content: "", tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
      live.coveredReadToolResults.set("source", "A cached read must not bypass the predecessor gate.");
      const port = createRuntimeV2ToolPort({
        get: () => ({ runtimeV2Checkpoints: { turn: JSON.parse(JSON.stringify(runtime.createRuntimeV2Checkpoint({ revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }))) } }),
        context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
        live, nextId: (scope) => `${scope}-${f.aggregate.nextSequence}`, now: () => 100, logStoreEvent() {},
      });
      for (const call of calls.slice(failureIndex + 1)) {
        const [command] = runtime.decideNextCommands(f.aggregate);
        assert.equal(command.payload.toolCallId, call.id);
        f.apply("command.scheduled", { run: f.run, command });
        const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
        assert.equal(receipt.failureReasonCode, failureStatus === "canceled" ? "provider_batch_predecessor_unsettled" : "provider_batch_predecessor_failed");
        assert.deepEqual(receipt.evidence, []);
        if (receipt.type === "validation.completed") {
          assert.equal(receipt.passed, false);
          assert.equal(receipt.failureKind, "not_executed");
        } else {
          assert.equal(receipt.type, "tool.completed");
          assert.equal(receipt.status, "blocked");
        }
        assert.equal(live.messages.at(-1).tool_call_id, call.id);
        assert.match(live.messages.at(-1).content, /not executed/i);
        f.apply(receipt.type, receipt);
      }
      assert.deepEqual(sideEffects, [], "blocked siblings cross neither permission preflight nor tool IPC");
      assert.deepEqual(f.aggregate.pendingToolCalls, []);
      const effects = deriveRuntimeV2ProviderEffectFacts(f.aggregate);
      const attempted = surface.completedRuntimeV2ProviderToolCallIdentities(live.messages, effects);
      for (const call of calls.slice(failureIndex + 1)) {
        assert.ok(effects.unexecutedToolCallIds.has(call.id));
        assert.ok(!attempted.has(surface.runtimeV2ProviderToolCallIdentity(call)), "a fresh provider decision may retry a skipped call");
      }
      assert.ok(!effects.failedValidationToolCallIds.has("check"));
    });
  }
}

test("nonzero diagnostic and validator exits allow all three fresh companion reads but keep dependent effects fenced", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const cases = [
    ["lsof -nP -i :1420", ["scripts/screenshot.mjs"]],
    ["pnpm --filter @podcraft/desktop typecheck", ["packages/video-template/src/audiogram/Main.tsx", "apps/desktop/src/components/PreviewInspector.tsx"]],
    ["cargo test", ["lib.rs"]],
    ["cargo check", ["missing.rs", "src/main.rs"], { status: "failed", failureKind: "execution_failed" }],
    ["cargo check", ["skipped.rs", "src/main.rs"], { status: "blocked", failureReasonCode: "provider_batch_predecessor_failed" }],
  ];
  for (const [shell, paths, firstRead] of cases) {
    const calls = [
      { id: "check", name: "run_command", arguments: { command: shell } },
      ...paths.map(path => ({ id: "read-" + path, name: "read_file", arguments: { path } })),
      { id: "dependent", name: "run_command", arguments: { command: "tool publish" } },
    ];
    const f = ledger(calls);
    for (const [index, call] of calls.entries()) {
      const [command] = runtime.decideNextCommands(f.aggregate);
      assert.equal(command.payload.toolCallId, call.id);
      if (call.id === "dependent") {
        assert.equal(interruption(f.aggregate, command)?.reasonCode, "provider_batch_predecessor_failed");
        break;
      }
      assert.equal(interruption(f.aggregate, command), null);
      if (index) {
        const cached = { ...command, payload: { ...command.payload, reusedReadReceiptDigest: "pre-command" } };
        assert.equal(interruption(f.aggregate, cached)?.reasonCode, "provider_batch_predecessor_failed");
      }
      f.apply("command.scheduled", { run: f.run, command });
      const receipt = { run: f.run, idempotencyKey: command.idempotencyKey, evidence: [] };
      if (index) f.apply("tool.completed", { ...receipt, status: "succeeded", ...(index === 1 ? firstRead : {}) });
      else {
        const failed = { ...receipt, failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" };
        if (command.kind === "execute_validation") f.apply("validation.completed", { ...failed, passed: false });
        else f.apply("tool.completed", { ...failed, status: "failed" });
      }
    }
  }
});

test("nonzero exits do not cascade to the five independent observations in the two recorded batches", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const probe = { id: "probe", name: "run_command", arguments: { command: "lsof -nP -i :1420" } };
  const batches = [
    [{ id: "check", name: "run_command", arguments: { command: "pnpm run typecheck" } }, probe,
      ...["vite.config.ts", "index.html", "src/main.tsx"].map(path => ({
        id: path, name: "read_file", arguments: { path: "apps/desktop/" + path },
      }))],
    [probe, { id: "find", name: "glob_search", arguments: { pattern: "**/screenshot.*" } }],
  ];
  for (const historical of [false, true]) {
    let independent = 0;
    for (const batch of batches) {
      const calls = [...batch, { id: "publish", name: "run_command", arguments: { command: "tool publish" } }];
      const f = ledger(calls);
      for (const [index, call] of calls.entries()) {
        const [command] = runtime.decideNextCommands(f.aggregate);
        assert.equal(command.payload.toolCallId, call.id);
        if (call.id === "publish") {
          assert.equal(interruption(f.aggregate, command)?.reasonCode, "provider_batch_predecessor_failed");
          break;
        }
        assert.equal(interruption(f.aggregate, command), null, call.id);
        if (index) independent++;
        f.apply("command.scheduled", { run: f.run, command });
        const receipt = { run: f.run, idempotencyKey: command.idempotencyKey, evidence: [] };
        if (historical && index) {
          f.apply("tool.completed", { ...receipt, status: "blocked", failureReasonCode: "provider_batch_predecessor_failed" });
        } else if (call.name === "run_command") {
          const failed = { ...receipt, failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" };
          if (command.kind === "execute_validation") f.apply("validation.completed", { ...failed, passed: false });
          else f.apply("tool.completed", { ...failed, status: "failed" });
        } else f.apply("tool.completed", { ...receipt, status: "succeeded" });
      }
    }
    assert.equal(independent, 5);
  }
});

test("only standalone bounded socket listings can cross a known exit, never an unresolved process or denial", () => {
  const { isSocketInspection } = loadTs("src/lib/repetitionGuard.ts");
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const probe = "lsof -nP -iTCP:9081 -sTCP:LISTEN";
  assert.equal(isSocketInspection({ command: probe }), true);
  for (const command of [probe + " -r1", probe + " -D ucache", probe + " > out", probe + " && tool deploy",
    probe + " | head", probe + " $(tool)", "lsof file", "./lsof -i", "FOO=value lsof -i"]) {
    assert.equal(isSocketInspection({ command }), false, command);
  }
  for (const reason of ["shell_workspace_path_escape", "command_timed_out", "permission_denied"]) {
    const f = ledger(["tool check", probe].map((command, i) => ({ id: "s" + i, name: "run_command", arguments: { command } })));
    const [command] = runtime.decideNextCommands(f.aggregate);
    f.apply("command.scheduled", { run: f.run, command });
    f.apply("tool.completed", { run: f.run, idempotencyKey: command.idempotencyKey, evidence: [],
      status: reason === "command_timed_out" ? "failed" : "blocked", failureReasonCode: reason });
    const [next] = runtime.decideNextCommands(f.aggregate);
    assert.equal(interruption(f.aggregate, next)?.reasonCode, "provider_batch_predecessor_failed");
  }
});

test("a persistent dev server is rejected before a finite shell tool asks for approval or starts a process", async () => {
  sideEffects.length = 0;
  const args = { command: "pnpm dev", background: true, initial_wait_ms: 30000 };
  const f = ledger([{ id: "dev", name: "run_command", arguments: args }]);
  const [command] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command });
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: "dev", type: "function",
    function: { name: "run_command", arguments: JSON.stringify(args) } }] });
  const port = createRuntimeV2ToolPort({
    get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({
      revision: f.aggregate.nextSequence, aggregate: f.aggregate, updatedAt: f.aggregate.updatedAt }) } }),
    context: { turnId: "turn", runtimeRunIntent: "execute", runWorkspace: "/fixture", runSessionKey: "/fixture:1", phaseLanguage: "en" },
    live, nextId: scope => scope + "-1", now: () => 100, logStoreEvent() {},
  });
  const receipt = await port.execute({ run: f.run, command, signal: new AbortController().signal });
  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.failureReasonCode, "shell_requires_managed_service");
  assert.match(String(live.messages.at(-1)?.content), /browser_evaluate.*start_command.*start_cwd/);
  assert.deepEqual(receipt.evidence, []);
  assert.deepEqual(sideEffects, []);
});

test("failed shell allows independent knowledge and Skill reads while fencing dependent operations", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const calls = [
    { id: "shell", name: "run_command", arguments: { command: "tool status" } },
    { id: "manual", name: "knowledge_search", arguments: { query: "Editor version" } },
    { id: "skill", name: "load_skill", arguments: { skill_id: "fixture-guidance" } },
    { id: "source", name: "read_file", arguments: { path: "src/current.ts" } },
  ];
  const f = ledger(calls);
  for (const [index, call] of calls.entries()) {
    const [command] = runtime.decideNextCommands(f.aggregate);
    assert.equal(command.payload.toolCallId, call.id);
    assert.equal(interruption(f.aggregate, command)?.reasonCode, index === 3 ? "provider_batch_predecessor_failed" : undefined);
    if (index === 3) break;
    f.apply("command.scheduled", { run: f.run, command });
    f.apply("tool.completed", { run: f.run, idempotencyKey: command.idempotencyKey, evidence: [],
      status: index === 0 ? "failed" : "succeeded" });
  }
});

test("blocked shell does not suppress independently bound Editor observations", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const calls = [
    { id: "shell", name: "run_command", arguments: { command: 'find / -name "*.hlsl"' } },
    { id: "source", name: "read_file", arguments: { path: "Assets/Generated.shader" } },
    { id: "console", name: "unity_mcp_console", arguments: {} },
    { id: "scene", name: "unity_mcp_scene", arguments: {} },
    { id: "dependent", name: "run_command", arguments: { command: "ls Assets" } },
  ];
  const f = ledger(calls);
  for (const [index, call] of calls.entries()) {
    const [command] = runtime.decideNextCommands(f.aggregate);
    assert.equal(command.payload.toolCallId, call.id);
    const blocked = index === 1 || index === 4;
    assert.equal(interruption(f.aggregate, command)?.reasonCode, blocked ? "provider_batch_predecessor_failed" : undefined);
    f.apply("command.scheduled", { run: f.run, command });
    f.apply("tool.completed", { run: f.run, idempotencyKey: command.idempotencyKey, evidence: [],
      status: index === 0 || blocked ? "blocked" : "succeeded" });
  }
});

test("a rejected read-only shell probe does not skip rereading a previously versioned file", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const calls = [
    { id: "shell", name: "run_command", arguments: { command: "ls /Applications" } },
    { id: "source", name: "read_file", arguments: { path: "src/current.ts" } },
    { id: "dependent", name: "read_file", arguments: { path: "src/generated.ts" } },
  ];
  const f = ledger(calls, [{ id: "previous-read", kind: "source", target: "src/current.ts", version: "source-v1" }]);
  const [shell] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: shell });
  f.apply("tool.completed", { run: f.run, idempotencyKey: shell.idempotencyKey, evidence: [],
    status: "blocked", failureReasonCode: "shell_workspace_path_escape" });
  const [source] = runtime.decideNextCommands(f.aggregate);
  assert.equal(interruption(f.aggregate, source), null);
  f.apply("command.scheduled", { run: f.run, command: source });
  f.apply("tool.completed", { run: f.run, idempotencyKey: source.idempotencyKey, evidence: [], status: "succeeded" });
  const [dependent] = runtime.decideNextCommands(f.aggregate);
  assert.equal(interruption(f.aggregate, dependent)?.reasonCode, "provider_batch_predecessor_failed");
});

test("mixed observation sequencing accepts only actual predecessor tool receipts", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  for (const status of ["succeeded", "canceled"]) {
    const f = ledger(observationCalls());
    const [first] = runtime.decideNextCommands(f.aggregate);
    f.apply("command.scheduled", { run: f.run, command: first });
    f.apply("command.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status });
    const [second] = runtime.decideNextCommands(f.aggregate);
    assert.equal(interruption(f.aggregate, second)?.reasonCode, "provider_batch_predecessor_unsettled", `${status} control completion is not an actual successful read receipt`);
  }

  const succeeded = ledger(observationCalls());
  for (let index = 0; index < observationCalls().length; index += 1) {
    const [command] = runtime.decideNextCommands(succeeded.aggregate);
    assert.equal(interruption(succeeded.aggregate, command), null);
    succeeded.apply("command.scheduled", { run: succeeded.run, command });
    succeeded.apply(command.kind === "execute_validation" ? "validation.completed" : "tool.completed", {
      run: succeeded.run, idempotencyKey: command.idempotencyKey,
      ...(command.kind === "execute_validation" ? { passed: true } : { status: "succeeded" }), evidence: [],
    });
    const duplicate = runtime.tryTransition(succeeded.aggregate, {
      ...succeeded.aggregate.events.at(-1),
      eventId: `duplicate-${index}`, sequence: succeeded.aggregate.nextSequence,
      ...(command.kind === "execute_validation" ? { passed: false } : { status: "failed" }),
    });
    assert.equal(duplicate.disposition, "rejected", "a second receipt cannot rewrite the settled predecessor or dispatch a sibling twice");
  }
  assert.deepEqual(succeeded.aggregate.pendingToolCalls, []);
});


test("canceling a queued mixed observation batch stops before any remaining command is scheduled", async () => {
  const f = ledger(observationCalls());
  const abort = new AbortController();
  abort.abort();
  const invoked = [];
  let id = 0;
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: { append: async ({ expectedRevision }) => ({ disposition: "committed", checkpoint: { revision: expectedRevision + 1 } }) },
    provider: { request: async () => { invoked.push("provider"); throw new Error("Canceled batch requested inference"); } },
    tool: { execute: async () => { invoked.push("tool"); throw new Error("Canceled batch ran a command"); } },
    scheduler: { execute: async () => { invoked.push("scheduler"); throw new Error("Canceled batch scheduled work"); } },
    projection: { publish: async () => {} },
    clockId: { now: () => 100, nextId: (scope) => `${scope}-${++id}` },
  }, { aggregate: f.aggregate, revision: 1 }, { abortSignal: abort.signal });
  assert.equal(await controller.driveOnce(), false);
  assert.deepEqual(invoked, []);
  const after = controller.snapshot().aggregate;
  assert.equal(after.terminalOutcome.resultKind, "canceled");
  assert.equal(after.events.filter((event) => event.type === "command.scheduled" && event.command.kind === "execute_tool").length, 0);
});


test("pure independent reads retain their existing failure semantics", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const f = ledger(observationCalls().filter((call) => call.name !== "run_command"));
  const [first] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: first });
  f.apply("tool.completed", { run: f.run, idempotencyKey: first.idempotencyKey, status: "failed", evidence: [] });
  const [next] = runtime.decideNextCommands(f.aggregate);
  assert.equal(interruption(f.aggregate, next), null);
});

test("blocked or failed update_tasks never cancels independent sibling file writes in the same batch", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const batch = [
    { id: "tasks-1", name: "update_tasks", arguments: { tasks: [{ id: "t1", title: "Inspect", status: "completed" }] } },
    { id: "write-1", name: "write_file", arguments: { path: "src/repro.mjs", content: "export const ok = true;\n" } },
  ];
  const f = ledger(batch);
  const [tasksCmd] = runtime.decideNextCommands(f.aggregate);
  assert.equal(tasksCmd.payload.toolName, "update_tasks");
  f.apply("command.scheduled", { run: f.run, command: tasksCmd });
  f.apply("tool.completed", {
    run: f.run, idempotencyKey: tasksCmd.idempotencyKey, status: "blocked",
    failureKind: "protocol_invalid", failureReasonCode: "turn_tasks_invalid", evidence: [],
  });
  const [writeCmd] = runtime.decideNextCommands(f.aggregate);
  assert.equal(writeCmd.payload.toolName, "write_file");
  assert.equal(interruption(f.aggregate, writeCmd), null);

  // Genuine write predecessor failures still fence subsequent writes.
  const writeBatch = [
    { id: "w1", name: "write_file", arguments: { path: "src/a.ts", content: "a" } },
    { id: "w2", name: "write_file", arguments: { path: "src/b.ts", content: "b" } },
  ];
  const g = ledger(writeBatch);
  const [firstWrite] = runtime.decideNextCommands(g.aggregate);
  g.apply("command.scheduled", { run: g.run, command: firstWrite });
  g.apply("tool.completed", { run: g.run, idempotencyKey: firstWrite.idempotencyKey, status: "failed", evidence: [] });
  const [secondWrite] = runtime.decideNextCommands(g.aggregate);
  assert.equal(interruption(g.aggregate, secondWrite)?.reasonCode, "provider_batch_predecessor_failed");
});

test("missing read_file target does not block unrelated sibling run_command or emit repeated_action on first miss", () => {
  const { runtimeV2SequentialShellBatchInterruption: interruption } = loadTs("src/store/runtime/executionSequentialShellBatch.ts");
  const { decideRuntimeV2SemanticFailureRecovery } = loadTs("src/lib/runtime/controllerRecovery.ts");
  const batch = [
    { id: "r-missing", name: "read_file", arguments: { path: "art/knight/pad.json" } },
    { id: "cmd-unrelated", name: "run_command", arguments: { command: "python3 master_still.py --spec art/mage.json" } },
    { id: "cmd-dependent", name: "run_command", arguments: { command: "python3 inspect.py art/knight/pad.json" } },
  ];
  const f = ledger(batch);
  const [readCmd] = runtime.decideNextCommands(f.aggregate);
  f.apply("command.scheduled", { run: f.run, command: readCmd });
  const missEvent = {
    run: f.run, idempotencyKey: readCmd.idempotencyKey, status: "failed",
    failureKind: "target_invalid", failureReasonCode: "target_not_found", evidence: [],
  };
  f.apply("tool.completed", missEvent);
  const recordedMiss = f.aggregate.events.at(-1);
  // First-time missing read-only target returns null (no repeated_action or budget drain).
  assert.equal(
    decideRuntimeV2SemanticFailureRecovery({ aggregate: f.aggregate, command: readCmd, event: recordedMiss }),
    null,
  );
  // Unrelated sibling run_command proceeds.
  const [unrelatedCmd] = runtime.decideNextCommands(f.aggregate);
  assert.equal(unrelatedCmd.payload.toolCallId, "cmd-unrelated");
  assert.equal(interruption(f.aggregate, unrelatedCmd), null);
  f.apply("command.scheduled", { run: f.run, command: unrelatedCmd });
  f.apply("tool.completed", { run: f.run, idempotencyKey: unrelatedCmd.idempotencyKey, status: "succeeded", evidence: [] });
  // Sibling run_command referencing the missing path remains blocked.
  const [dependentCmd] = runtime.decideNextCommands(f.aggregate);
  assert.equal(dependentCmd.payload.toolCallId, "cmd-dependent");
  assert.equal(interruption(f.aggregate, dependentCmd)?.reasonCode, "provider_batch_predecessor_failed");
});
