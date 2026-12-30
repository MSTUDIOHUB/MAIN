import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { correctedInspectionTasks } = load("src/lib/runtime-v2/inspectionTargetCorrection.ts");
const { runtimeV2ObservationDigest } = load("src/lib/runtime-v2/evidenceVersion.ts");
const { formatDirectoryNodesForTool } = load("src/lib/workspacePaths.ts");
const { projectExecutionTasks } = load("src/lib/runtime-v2/turnTaskEvidence.ts");
const { taskSourceIndex } = load("src/lib/runtime-v2/turnTaskTargets.ts");
const { latestTurnTaskReceipt, turnTaskReceipts } = load("src/lib/runtime-v2/turnTaskReceipt.ts");
const { optionalImplementationTargets } = load("src/lib/runtime-v2/planSubagentAuthorization.ts");
const run = { sessionKey: "s", turnId: "t", runId: "r", sessionEpoch: "e", attemptId: "a", parentRunId: null };
const version = "sha256-" + "a".repeat(64);
const edited = "sha256-" + "b".repeat(64);
const dir = "packages/video-template/src";
const expected = dir + "/index.ts";
const replacement = dir + "/index.tsx";
const entries = formatDirectoryNodesForTool(
  ["audiogram/", "components/", "compositions/", "frameIndex.ts", "index.tsx", "register.ts", "theme.ts", "types.ts"]
    .map(name => ({ name, path: "/repo/" + dir + "/" + name, is_dir: name.endsWith("/") })), "/repo");

function fixture(original = expected, actual = replacement) {
  const tasks = [
    { id: "inspect", title: "Inspect entry", kind: "inspect", status: "in_progress", targets: [original] },
    { id: "edit", title: "Repair entry", kind: "change", status: "pending", targets: [original], depends_on: ["inspect"] },
  ];
  const events = [];
  const emit = (type, fields) => events.push({ sequence: events.length, at: events.length, type, run, ...fields });
  const call = (toolName, args, fields = {}) => {
    const idempotencyKey = "key-" + events.length;
    const payload = { toolName, toolCallId: "call-" + events.length, arguments: args };
    emit("command.scheduled", { command: { kind: "execute_tool", run, payload, idempotencyKey } });
    emit("tool.completed", { status: "succeeded", evidence: [], idempotencyKey, ...fields });
  };
  call("update_tasks", { tasks });
  const list = { tasks, event: events.at(-1) };
  const state = () => ({ strategy: "execute", phase: "observing", turn: { ...run, workspaceKey: "/repo" },
    objective: { completionRequirement: { kind: "workspace_change" } }, run: { identity: run, status: "running" },
    events: structuredClone(events), scheduledCommands: [], subagents: [], evidence: [] });
  const miss = (extra = {}) => call("read_file", { path: original }, {
    status: "failed", failureKind: "target_invalid", failureReasonCode: "target_not_found", ...extra });
  const ls = (files = entries, path = dir, extra = {}) => call("list_directory", { path }, {
    modelContent: files.join(","), evidence: [{ id: "E1", kind: "source", target: path, version: runtimeV2ObservationDigest(files) }], ...extra });
  const read = (path = actual, extra = {}) => call("read_file", { path }, {
    evidence: [{ id: "E2", kind: "source", target: path, version }], ...extra });
  const corrected = () => correctedInspectionTasks(state(), list);
  return { state, events, call, emit, list, miss, ls, read, corrected, target: () => corrected()[0].targets[0] };
}

test("the original inspection is corrected only after a matching missing-file, directory and source chain", () => {
  const f = fixture();
  f.miss();
  f.ls();
  assert.equal(f.target(), expected);
  f.read();
  const before = structuredClone(f.events);
  const tasks = f.corrected();
  assert.deepEqual(tasks[0].targets, [replacement]);
  assert.equal(tasks[1], f.list.tasks[1]);
  assert.deepEqual(f.events, before);
  assert.equal(f.list.tasks[0].targets[0], expected);
  const state = f.state();
  assert.equal(latestTurnTaskReceipt(state).tasks[0].targets[0], replacement);
  assert.equal(turnTaskReceipts(state).next().value.tasks[0].targets[0], expected);
  const projected = projectExecutionTasks(state, { ...f.list, tasks }, taskSourceIndex(state));
  assert.equal(projected[0].status, "completed");
  assert.equal(projected[1].dependencyState, undefined);
  assert.deepEqual(projected[1].targets, [expected]);
  assert.deepEqual(optionalImplementationTargets(state), []);
});

test("correction works across languages, root paths and JSON array receipts", () => {
  for (const [wanted, real, path] of [["parser.c", "parser.cc", "."], ["src/lib.test.rb", "src/lib.test.py", "src"]]) {
    const f = fixture(wanted, real);
    f.miss();
    f.ls([real], path, { modelContent: path === "." ? JSON.stringify([real]) : [real] });
    f.read();
    assert.equal(f.target(), real);
  }
});

test("a unique stem must be demonstrated by a complete listing of the precise workspace directory", () => {
  for (const [files, path, extra] of [
    [[replacement, dir + "/index.js"]], [[expected, replacement]], [[replacement + "/"]],
    [[replacement], "packages"], [[replacement, "../outside/index.tsx"]], [["/outside/" + replacement]],
    [[replacement, dir + "/index.js"], dir, { modelContent: replacement }],
    [[dir + "/weird," + replacement]], [[replacement], dir, { evidence: [] }],
    [[replacement], dir, { status: "failed" }], [[replacement], dir, { receiptOrigin: "replayed" }],
  ]) {
    const f = fixture();
    f.miss();
    f.ls(files, path, extra);
    f.read();
    assert.equal(f.target(), expected, JSON.stringify({ files, path, extra }));
  }
});

test("foreign, out-of-order, replayed, unversioned or non-source receipts cannot correct a target", () => {
  for (const alter of [
    f => f.events[3].failureReasonCode = "permission_denied",
    f => f.events[3].status = "blocked",
    f => f.events[3].run = { ...run, attemptId: "earlier" },
    f => f.events[4].command.run = { ...run, sessionEpoch: "earlier" },
    f => f.events[7].run = { ...run, turnId: "other" },
    f => f.events[7].receiptOrigin = "replayed",
    f => f.events[7].evidence[0].target = "/outside/" + replacement,
    f => f.events[7].evidence[0].version = "obs:" + version,
    f => f.events[7].evidence[0].version = "deleted",
    f => f.events[6].command.payload.toolName = "grep_search",
    f => f.list.tasks[0].kind = "change",
    f => f.list.tasks[0].status = "skipped",
    f => f.list.tasks[0].targets.push(dir + "/index.js"),
  ]) {
    const f = fixture();
    f.miss(); f.ls(); f.read();
    alter(f);
    assert.equal(f.target(), expected, String(alter));
  }
  const f = fixture();
  f.miss(); f.read(); f.ls();
  assert.equal(f.target(), expected);
});

test("accepted parent and child edits retain the historical inspection without lending stale reads", () => {
  for (const child of [true, false]) {
    const f = fixture();
    f.miss(); f.ls(); f.read();
    const evidence = [{ kind: "mutation", target: replacement, previousVersion: version, version: edited }];
    if (child) f.emit("subagent.completed", { status: "completed", evidence });
    else f.call("write_file", { path: replacement }, { effectKind: "workspace_change", evidence });
    f.call("run_command", { command: "tool check" }, {
      verifiedUnchangedWorkspaceVersions: [{ target: replacement, version: edited }],
    });
    assert.equal(f.target(), replacement);
    const state = f.state();
    const index = taskSourceIndex(state);
    assert.equal(index.currentRunReads.has(replacement), false);
    const projected = projectExecutionTasks(state, latestTurnTaskReceipt(state), index);
    assert.equal(projected[0].status, "completed");
    assert.equal(projected[1].dependencyState, undefined);
    assert.equal(projected[1].targets[0], expected);
  }
});

test("a write cannot supply a missing inspection or keep an undelivered dependency ready", () => {
  for (const inspected of [false, true]) {
    const f = fixture();
    f.miss(); f.ls();
    if (inspected) f.read();
    f.emit("subagent.completed", { status: "completed",
      evidence: [{ kind: "mutation", target: replacement, previousVersion: null, version: edited }] });
    assert.equal(f.target(), inspected ? replacement : expected);
    const state = f.state();
    const projected = projectExecutionTasks(state, latestTurnTaskReceipt(state), taskSourceIndex(state));
    assert.equal(projected[1].dependencyState, "blocked");
  }
});

test("repeated absence retains proof, but reappearance requires a fresh missing-file receipt", () => {
  const f = fixture();
  f.miss(); f.ls(); f.read();
  f.miss(); f.ls();
  assert.equal(f.target(), replacement);
  f.ls([...entries, expected]);
  f.ls(); f.read();
  assert.equal(f.target(), expected);
  f.miss(); f.ls(); f.read();
  assert.equal(f.target(), replacement);
});

test("deletions, changed versions, ambiguous relisting and unknown shell effects retire stale corrections", () => {
  for (const alter of [
    f => f.read(expected),
    f => f.ls([...entries, dir + "/index.py"]),
    f => f.call("run_command", { command: "tool rewrite" }),
    f => f.emit("observation.recorded", { evidence: { kind: "source", target: replacement, version: edited } }),
    f => f.emit("subagent.completed", { status: "completed", evidence: [{ kind: "mutation", target: replacement, version: "deleted" }] }),
    f => f.call("write_file", { path: expected }, { effectKind: "workspace_change",
      evidence: [{ kind: "mutation", target: expected, version }] }),
  ]) {
    const f = fixture();
    f.miss(); f.ls(); f.read();
    f.call("write_file", { path: "unrelated.ts" }, { effectKind: "workspace_change",
      evidence: [{ kind: "mutation", target: "unrelated.ts", version }] });
    assert.equal(f.target(), replacement);
    alter(f);
    assert.equal(f.target(), expected, String(alter));
  }
});
