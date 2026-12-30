import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime-v2/index.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "s", sessionEpoch: "e", turnId: "t", clientSubmissionId: "user" };
const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "attempt" };
const read = path => ({ name: "read_file", arguments: { path } });
const write = { name: "replace_in_file", arguments: { path: "c", old_string: "v1", new_string: "v2" } };

async function fixture(calls, { allow, onExecute, admission } = {}) {
  let checkpoint = null;
  let next = 0;
  const controllerAbort = new AbortController();
  const snapshots = [];
  const executed = [];
  const state = () => checkpoint.aggregate;
  const ports = {
    clockId: { now: () => 100 + next, nextId: key => key + (++next) },
    checkpoint: {
      load: async () => checkpoint,
      append: async input => {
        const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
        assert.equal(result.disposition, "committed");
        checkpoint = result.checkpoint;
        snapshots.push(checkpoint);
        return result;
      },
    },
    projection: { publish: async () => {} },
    provider: { request: async () => ({
      visibleText: "", diagnostics: [], toolCalls: calls.map((call, index) => ({ ...call, id: "tool-" + index })),
    }) },
    tool: {
      canOverlapRead: allow || (async () => true),
      execute({ command }) {
        const { toolName, arguments: args } = command.payload;
        executed.push(toolName + ":" + args.path);
        const result = onExecute?.({ command, state, path: args.path, abort: () => controllerAbort.abort() });
        return Promise.resolve(result).then(extra => ({
          type: "tool.completed", run, idempotencyKey: command.idempotencyKey,
          status: "succeeded", evidence: [], ...extra,
        }));
      },
    },
  };
  const restore = saved => {
    checkpoint = saved;
    return new runtime.RuntimeV2Controller(ports, saved, { abortSignal: controllerAbort.signal });
  };
  const controller = restore(null);
  await controller.admit({ turn, run, strategy: "execute", objective: "Inspect the sources and fix c",
    constraints: [], acceptanceCriteria: [], initialPhase: "observing", ...admission });
  await controller.driveOnce();
  return { controller, executed, snapshots, state, restore };
}

test("local read batches stop before a write, preserve its dispatch fence, then read the new version", async () => {
  let version = "v1";
  const f = await fixture([read("a"), read("b"), write, read("c")], {
    onExecute({ command, state }) {
      if (command.payload.toolName === "replace_in_file") {
        assert.ok(state().events.some(event => event.type === "projection.published" &&
          event.dispatchCommandKey === command.idempotencyKey));
        version = "v2";
      }
      return { modelContent: version };
    },
  });
  await f.controller.driveOnce();
  assert.deepEqual(f.executed, ["read_file:a", "read_file:b"]);
  assert.equal(f.state().pendingToolCalls.length, 2);
  await f.controller.driveOnce();
  assert.equal(f.executed.at(-1), "replace_in_file:c");
  await f.controller.driveOnce();
  assert.equal(f.executed.at(-1), "read_file:c");
  assert.deepEqual(f.state().events.filter(e => e.type === "tool.completed").map(e => e.modelContent),
    ["v1", "v1", "v2", "v2"]);
  assert.deepEqual(runtime.replayRuntimeV2Events(f.state().events), f.state());
});

test("the first ineligible read is a barrier, including a failed preflight or a turn requiring approval", async () => {
  for (const mode of ["permission", "unavailable", "approval"]) {
    const f = await fixture(["a", "b", "c"].map(read), {
      allow: async command => {
        if (command.payload.arguments.path !== "b") return true;
        if (mode === "unavailable") throw new Error("unavailable");
        return false;
      },
      admission: mode === "approval" ? { approvalRequiredCapabilities: ["workspace_read"] } : {},
    });
    await f.controller.driveOnce();
    assert.deepEqual(f.executed, ["read_file:a"], mode);
    assert.equal(f.state().pendingToolCalls.length, 2);
  }
});

test("a four-read window recovers only the unfinished suffix, never the next unscheduled call", async () => {
  const f = await fixture(["a", "b", "c", "d", "e"].map(read));
  await f.controller.driveOnce();
  assert.deepEqual(f.executed, ["read_file:a", "read_file:b", "read_file:c", "read_file:d"]);
  const saved = f.snapshots.find(cp => cp.aggregate.events.at(-1).type === "tool.completed");
  assert.equal(saved.aggregate.scheduledCommands.length, 3);
  const restored = f.restore(saved);
  f.executed.length = 0;
  assert.equal(await restored.resumeScheduled(), true);
  assert.deepEqual(f.executed, ["read_file:b", "read_file:c", "read_file:d"]);
  assert.equal(f.state().pendingToolCalls.length, 1);
  assert.equal(await restored.resumeScheduled(), false);
  await restored.driveOnce();
  assert.equal(f.executed.at(-1), "read_file:e");
  assert.equal(f.state().events.filter(e => e.type === "tool.completed").length, 5);
  assert.deepEqual(runtime.replayRuntimeV2Events(f.state().events), f.state());
});

test("one throwing read cannot drop sibling results or retry a completed call", async () => {
  const f = await fixture(["a", "b", "c"].map(read), {
    onExecute({ path }) { if (path === "b") throw new Error("read failed"); },
  });
  await f.controller.driveOnce();
  assert.deepEqual(f.executed, ["read_file:a", "read_file:b", "read_file:c"]);
  assert.equal(f.state().scheduledCommands.length, 0);
  assert.equal(f.state().pendingToolCalls.length, 0);
  assert.equal(f.state().events.filter(e => e.type === "tool.completed" && e.status === "succeeded").length, 2);
  assert.equal(await f.controller.resumeScheduled(), false);
});

test("cancellation during parallel reads settles once without dispatching the following effect", async () => {
  const f = await fixture([read("a"), read("b"), write], {
    onExecute({ path, abort }) { if (path === "b") abort(); },
  });
  await f.controller.driveOnce();
  await f.controller.driveOnce();
  assert.deepEqual(f.executed, ["read_file:a", "read_file:b"]);
  assert.equal(f.state().terminalOutcome.resultKind, "canceled");
  assert.equal(f.state().scheduledCommands.length, 0);
  assert.equal(f.state().events.filter(e => e.type === "turn.completed").length, 1);
  assert.equal(f.state().events.some(e => e.dispatchCommandKey), false);
});
