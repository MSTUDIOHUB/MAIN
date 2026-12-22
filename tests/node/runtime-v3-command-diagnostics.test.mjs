import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { diagnosticRequest, diagnosticWindow, diagnosticPreview, diagnosticResultWindow } = load("src/lib/commandDiagnostics.ts");
const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { providerToolDefinitionsForCommand } = load("src/store/runtimeV2/executionAuthorizationContext.ts");
const { restoreRuntimeV2ExecutionHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { runtimeV2NovelExecutionObservationSequences } = load("src/lib/runtime-v2/executionObservationProgress.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = load("src/store/runtimeV2/executionValidationCorrection.ts");
const runtime = load("src/lib/runtime-v2/index.ts");
const executor = load("src/lib/toolExecutor.ts");
const authorization = load("src/store/runtimeV2/executionAuthorization.ts");
const ipc = load("src/lib/ipc.ts");

const failure = { exitCode: 2, timedOut: false, success: false, stderr: "build failed\n",
  stdout: "start\n" + "progress\n".repeat(1200) + "src/model.cs:97: error BAD_NAME\n" +
    "padding\n".repeat(700) + "private detail for lookup\n" + "padding\n".repeat(700) + "last line" };

test("preview preserves error, head, tail, exit and omissions without charging a whole log", () => {
  const content = diagnosticPreview({ ...failure, stdoutTruncated: true }, 1200);
  for (const value of ["start", "last line", "exitCode: 2", "error BAD_NAME", "gaps", "build failed"]) assert.ok(content.includes(value));
  assert.ok(content.length <= 1200);
  assert.ok(!content.includes("private detail"));
  for (const limit of [1, 6, 111, 500, 3000]) assert.ok(diagnosticPreview(failure, limit).length <= limit);
});

test("diagnostic receipts pay for escaped JSON, preserve identity and never claim a continuous slice", () => {
  const ref = { id: "12345678-0000-4000-a000-000000000000" };
  for (const text of ["\u0000".repeat(20000), '"\\\n'.repeat(5000), "👋你好".repeat(3000)]) {
    for (const limit of [320, 540, 2048, 4096]) {
      const window = diagnosticResultWindow({ exitCode: 1, stdout: text, stderr: "" }, limit, ref);
      assert.ok(window.content.length <= limit);
      const model = JSON.parse(window.content);
      assert.equal(model.content, window.preview);
      assert.ok(window.preview.isWellFormed(), "preview samples preserve code points");
      assert.ok(model.content.includes(ref.id));
      assert.equal(model.type, "tool.result_window");
      assert.equal(model.truncated, true);
      assert.equal(model.continuationAvailable, true);
      assert.equal(model.returnedRange, undefined);
    }
  }
  const plain = diagnosticResultWindow(failure, 1300);
  assert.equal(JSON.parse(plain.content).continuationAvailable, false);
  assert.match(plain.preview, /\nsrc\/model.cs:97: error BAD_NAME/);
});

test("literal search and paging have a strict argument boundary and stable UTF-16 coordinates", () => {
  const args = { stream: "stdout", result_id: "opaque-result-1234" };
  for (const extra of [{ path: "../other" }, { sessionId: 5 }, { owner: {} }, { stream: "other" },
    { query: "" }, { query: "a".repeat(257) }, { offset: -1 }, { offset: 0.2 }, { result_id: "../other" }]) {
    assert.equal(diagnosticRequest({ ...args, ...extra }), null);
  }
  const text = "💻".repeat(20) + "[abc]" + "next".repeat(80);
  assert.equal(diagnosticWindow(text, diagnosticRequest({ ...args, query: ".*" }), true, 250).excerpt, "");
  const hit = diagnosticWindow(text, diagnosticRequest({ ...args, query: "[abc]" }), true, 250);
  assert.match(hit.content, /capture has gaps/);
  assert.match(hit.content, /original length unknown/);
  assert.ok(hit.content.length <= 250);
  assert.match(hit.excerpt, /\[abc\]/);
  const first = diagnosticWindow(text, diagnosticRequest(args), false, 191);
  assert.equal(first.excerpt.length, 30);
  assert.doesNotMatch(first.content, /original length unknown/);
  assert.match(first.content, /next offset=30/);
  const next = diagnosticWindow(text, diagnosticRequest({ ...args, offset: 30 }), false, 191);
  assert.equal(first.excerpt + next.excerpt, text.slice(0, 61));
  assert.equal(diagnosticWindow(text, diagnosticRequest(args), false, 8), null);
});

function task(t, workspace, options = {}) {
  const turn = { workspaceKey: workspace, sessionKey: workspace + ":5", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "send" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
    runId: "run", parentRunId: null, attemptId: "attempt" };
  const session = { id: 5, planLifecycleEpoch: "epoch", recordingDisabled: !options.record,
    storageStatus: options.temporary ? "temporary" : "ok" };
  const state = { currentSessionId: 5, currentWorkspace: workspace, config: { sessionRecordingEnabled: !!options.record },
    sessionsByWorkspace: { [workspace]: [session] }, runtimeV2Checkpoints: {} };
  const ports = { live: createRuntimeV2LiveExecutionState(), get: () => state, logStoreEvent() {}, now: Date.now, nextId: scope => scope,
    context: { ...turn, runSessionKey: turn.sessionKey, runScopeKey: workspace, runSessionId: 5,
      runWorkspace: workspace, runSessionEpoch: "epoch", phaseLanguage: "en", runtimeRunIntent: "execute" } };
  let aggregate = null, sequence = 0;
  const append = event => {
    aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: sequence++, eventId: "event-" + sequence, at: sequence, ...event });
    state.runtimeV2Checkpoints.turn = runtime.createRuntimeV2Checkpoint({ revision: sequence, aggregate, updatedAt: sequence });
    return aggregate;
  };
  append({ type: "turn.admitted", turn, strategy: "execute", objective: "Repair the importer", constraints: [],
    acceptanceCriteria: ["Tests pass"], acceptanceCriterionIds: ["criterion-user-objective"] });
  append({ type: "run.started", run, phase: "acting" });
  const command = (name, args, kind = "execute_tool", automatic = false) => {
    const id = "call-" + sequence;
    const payload = { toolName: name, arguments: args, ...(!automatic ? { toolCallId: id } : {}) };
    if (!automatic) {
      const request = { run, kind: "request_model", phase: "acting", idempotencyKey: "model-" + sequence, payload: { mode: "execute" } };
      append({ type: "command.scheduled", run, command: request });
      append({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
        result: { visibleText: "", toolCalls: [{ id, name, arguments: args }], diagnostics: [] } });
      ports.live.messages.push({ role: "assistant", content: "", tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] });
    }
    const cmd = { run, kind, phase: "acting", idempotencyKey: "cmd-" + sequence, payload };
    append({ type: "command.scheduled", run, command: cmd });
    return cmd;
  };
  const offered = () => providerToolDefinitionsForCommand(ports, {
    run, kind: "request_model", phase: "acting", payload: { mode: "execute" },
  }).some(t => t.function.name === "read_command_output");
  const execute = async command => {
    const event = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
    append(event);
    return event;
  };
  const read = (id, extra = {}) => execute(command("read_command_output", {
    result_id: id, stream: "stdout", query: "private detail", ...extra,
  }));
  const authorize = authorization.authorizeToolForCurrentTurn;
  t.mock.method(authorization, "authorizeToolForCurrentTurn", async (input, name, ...rest) =>
    name === "run_command" ? { allowed: true } : authorize(input, name, ...rest));
  return { session, state, ports, command, execute, read, offered, aggregate: () => aggregate };
}

for (const kind of ["execute_tool", "execute_validation"]) {
  test(kind + " forwards the runtime deadline to native code and rejects an expired command before launch", async t => {
    const f = task(t, "/fixture");
    const captured = [];
    const native = createTsModuleLoader({
      "@tauri-apps/api/core": {
        async invoke(name, args) {
          captured.push({ name, args });
          throw new Error("RUN_COMMAND_NOT_STARTED: command expired before launch");
        },
      },
    })("src/lib/ipc.ts");
    t.mock.method(ipc, "runCommand", native.runCommand);
    const before = Date.now();
    if (kind === "execute_tool") f.ports.lifecycleDeadlineAt = before + 8_000;
    const event = await f.execute(f.command("run_command", {
      command: "npm test", timeout_ms: 600_000, deadlineUnixMs: 42,
    }, kind));
    assert.equal(captured.length, 1);
    const [{ name, args }] = captured;
    assert.equal(name, "run_command");
    assert.equal(args.timeoutMs, 600_000);
    const budget = kind === "execute_tool" ? 8_000 : 120_000;
    assert.ok(args.deadlineUnixMs >= before + budget && args.deadlineUnixMs <= Date.now() + budget);
    if (kind === "execute_validation") assert.equal(event.failureKind, "not_executed");
    else assert.equal(event.status, "blocked");
    assert.equal(event.failureReasonCode, "command_expired_before_launch");
    assert.equal(event.evidence.length, 0);
    if (kind === "execute_validation") assert.equal(event.passed, false);
    assert.match(event.presentation.message, /TOOL_NOT_EXECUTED/);
  });

  test(kind + " distinguishes a timed-out process from a command that never started", async t => {
    const f = task(t, "/fixture");
    const traces = [];
    f.ports.logStoreEvent = (event, data) => traces.push({ event, data });
    t.mock.method(executor, "executeTool", async () => ({
      success: false, timedOut: true, durationMs: 1234, exitCode: -1, stdout: "", stderr: "",
    }));
    const event = await f.execute(f.command("run_command", { command: "npm test" }, kind));
    assert.equal(event.failureReasonCode, "command_timed_out");
    assert.equal(event.failureKind, "execution_failed");
    const log = traces.find(item => item.event === "runtime_v2_tool_execution_completed").data;
    assert.equal(log.processDurationMs, 1234);
    assert.equal(log.failureReasonCode, "command_timed_out");
    assert.equal(log.target, null);
    assert.ok(!JSON.stringify(log).includes("npm test"));
  });

  test(kind + " stores a small failure and exposes a scoped observation only after the receipt", async t => {
    const f = task(t, "/fixture");
    const execute = t.mock.method(executor, "executeTool", async () => failure);
    const save = t.mock.method(ipc, "storeCommandDiagnostic", async () => assert.fail("no disk write"));
    assert.equal(f.offered(), false);
    const event = await f.execute(f.command("run_command", { command: "npm test" }, kind));
    assert.equal(event.failureReasonCode, "command_exit_nonzero");
    assert.equal(event.diagnostic.persistent, false);
    assert.equal(save.mock.callCount(), 0);
    const id = event.diagnostic.id;
    assert.equal(f.offered(), true);
    assert.ok(event.modelContent.includes(id));
    assert.match(event.modelContent, /src\/model.cs:97: error BAD_NAME/);
    assert.equal(JSON.stringify(f.state).includes("private detail"), false);
    const hit = await f.read(id);
    assert.match(hit.modelContent, /private detail/);
    assert.equal(hit.effectKind, "observation");
    assert.deepEqual(hit.evidence, []);
    const first = f.aggregate().events.at(-1).sequence;
    await f.read(id);
    const seen = runtimeV2NovelExecutionObservationSequences(f.aggregate());
    assert.ok(seen.has(first) && !seen.has(f.aggregate().events.at(-1).sequence));
    assert.equal((await f.read(id, { path: "/tmp" })).status, "failed");
    f.state.config.toolPermissionPolicy = { disabledRiskLevels: ["shell"] };
    assert.equal(f.offered(), false);
    assert.equal((await f.read(id)).status, "failed");
    f.state.config.toolPermissionPolicy = undefined;
    f.state.currentSessionId = 8;
    assert.equal(f.offered(), false);
    assert.equal((await f.read(id)).status, "failed");
    f.state.currentSessionId = 5;
    f.session.planLifecycleEpoch = "other";
    assert.equal((await f.read(id)).status, "failed");
    assert.equal(execute.mock.callCount(), 1);
  });
}

test("a failed automatic check supplies data without a fabricated assistant/tool pair", async t => {
  const f = task(t, "/fixture", { record: true, temporary: true });
  const save = t.mock.method(ipc, "storeCommandDiagnostic", async () => {});
  t.mock.method(executor, "executeTool", async () => failure);
  const event = await f.execute(f.command("run_command", { command: "npm test" }, "execute_validation", true));
  assert.equal(event.passed, false);
  assert.equal(event.modelContent, undefined);
  assert.equal(f.ports.live.messages.length, 0);
  assert.equal(save.mock.callCount(), 0);
  const correction = deriveRuntimeV2ValidationCorrectionWindow(f.aggregate());
  assert.ok(correction.automaticDiagnostic.includes(event.diagnostic.id));
  assert.equal(correction.diagnosticSourceHints[0].line, 97);
});

test("storage failure retains live access but never promises persistence or alters the exit", async t => {
  const f = task(t, "/fixture", { record: true });
  const save = t.mock.method(ipc, "storeCommandDiagnostic", async () => { throw Error("disk full"); });
  t.mock.method(executor, "executeTool", async () => failure);
  const event = await f.execute(f.command("run_command", { command: "npm test" }));
  assert.equal(save.mock.callCount(), 1);
  assert.equal(event.status, "failed");
  assert.equal(event.diagnostic.persistent, false);
  assert.equal((await f.read(event.diagnostic.id)).status, "succeeded");
  f.ports.live = createRuntimeV2LiveExecutionState();
  assert.equal(f.offered(), false);
});

test("native commands and validation details survive a new process and the next decision",
  { skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1" }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "main-diagnostic-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const workspace = await fs.realpath(dir);
    const bridge = (cmd, args) => {
      const res = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", {
        input: JSON.stringify({ workspace, cmd, args, sessionStorePath: path.join(workspace, "session.db") }),
        encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
      }));
      if (!res.ok) throw Error(res.error);
      return res.body;
    };
    const f = task(t, workspace, { record: true });
    await fs.writeFile(path.join(workspace, "package.json"), '{"private":true,"scripts":{"test":"node logger.cjs"}}');
    await fs.writeFile(path.join(workspace, "logger.cjs"), [
      "console.log('padding\\n'.repeat(150000));",
      "console.log('src/model.cs:97: error BAD_NAME');",
      "console.log('API_KEY=private-example');",
      "console.log('padding\\n'.repeat(90000));",
      "console.log('end of failure'); process.exitCode = 2;",
    ].join("\n"));
    t.mock.method(executor, "executeTool", async (_, args) => bridge("run_command", args));
    t.mock.method(ipc, "storeCommandDiagnostic", async (_, owner, body) => bridge("store_command_diagnostic", { owner, body }));
    t.mock.method(ipc, "readCommandDiagnostic", async (_, owner, stream, fullAccess) =>
      bridge("read_command_diagnostic", { owner, stream, fullAccess }));
    let revision = 0;
    // The submit adapter marks pending projections temporary until the
    // native save commits. A committed row must contain the durable status.
    const save = () => bridge("save_project_session", { session: { ...f.session, storageStatus: "temporary", storageRevision: revision++,
      runtimeSnapshot: { runtimeV2Checkpoints: f.state.runtimeV2Checkpoints } } });
    for (const kind of ["execute_tool", "execute_validation"]) {
      const cmd = f.command("run_command", { command: "npm test" }, kind);
      save();
      const event = await f.execute(cmd);
      assert.equal(event.diagnostic.persistent, true);
      assert.ok(event.diagnostic.stdoutTruncated);
      assert.match(event.modelContent, /BAD_NAME/);
      assert.doesNotMatch(event.modelContent, /private-example/);
      save();
      const stored = bridge("load_project_session", { sessionId: 5 });
      const checkpoint = stored.runtimeSnapshot.runtimeV2Checkpoints.turn;
      f.state.runtimeV2Checkpoints.turn = checkpoint;
      f.ports.live = createRuntimeV2LiveExecutionState();
      const aggregate = runtime.normalizeRuntimeV2Checkpoint(checkpoint).aggregate;
      restoreRuntimeV2ExecutionHistory(f.ports.live, aggregate);
      assert.ok(f.offered());
      const history = f.ports.live.messages;
      assert.equal(history.at(-2).tool_calls[0].id, cmd.payload.toolCallId);
      assert.equal(history.at(-1).tool_call_id, cmd.payload.toolCallId);
      assert.equal(history.at(-1).content, event.modelContent);
      assert.ok(history.at(-1).content.includes(event.diagnostic.id));
      assert.doesNotMatch(JSON.stringify(history), /private-example/);
      const hit = await f.read(event.diagnostic.id, { query: "BAD_NAME" });
      assert.match(hit.modelContent, /BAD_NAME/);
      assert.doesNotMatch(hit.modelContent, /private-example/);
      assert.match(f.ports.live.messages.at(-1).content, /BAD_NAME/);
    }
  });
