import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

const moduleCache = new Map();
function loadTs(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: normalizedPath,
  }).outputText;
  const mod = { exports: {} };
  moduleCache.set(normalizedPath, mod.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ]) {
        if (fsSync.existsSync(candidate) && /\.tsx?$/.test(candidate)) {
          return loadTs(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(mod.exports, mod, runtimeRequire);
  return mod.exports;
}

const projector = loadTs(path.join(rootDir, "src/lib/remoteControl/projector.ts"));
const { RemoteCommandBridge } = loadTs(path.join(rootDir, "src/lib/remoteControl/bridge.ts"));

function makeBaseState(overrides = {}) {
  return {
    currentWorkspace: "/Users/test/project",
    sessionsByWorkspace: {
      "/Users/test/project": [
        { id: 10, title: "Main Session", updatedAtMs: 1000, active: true },
        { id: 11, title: "Other Session", updatedAtMs: 900, active: false },
      ],
    },
    currentSessionId: 10,
    currentSessionKey: "/Users/test/project::10",
    agentStatus: "idle",
    isGenerating: false,
    canGuide: false,
    guidanceTarget: null,
    taskFlow: [],
    activeActionRequest: null,
    planArtifacts: [],
    reasoningDisplay: "hidden",
    language: "zh",
    hasPersistingEntry: false,
    ...overrides,
  };
}

test("turn checklists ride visible block deltas without sending evidence, creating phantom messages or leaking to Global Chat", () => {
  const taskFlow = [
    { type: "user", turnId: "T", id: 2, content: "Check" },
    { type: "tool", turnId: "T", id: 3, toolName: "read_file", toolStatus: "executed" },
    { type: "thought", turnId: "T", id: 4, content: "private" },
    { type: "progress", turnId: "T", id: 5, audience: "internal", title: "private" },
  ];
  const resolveTurnTasks = page => {
    assert.deepEqual(page.map(b => b.id), [2, 3]);
    return new Map([[3, { turnId: "T", turnStatus: "executing", isLive: true, raw: "private",
      tasks: [{ id: "step", text: "Check settings", status: "pending", validationStatus: "browser", evidence: "private" }] }]]);
  };
  const state = makeBaseState({ taskFlow });
  const previous = projector.buildRemoteSnapshot(state, 1);
  const next = projector.buildRemoteSnapshot({ ...state, resolveTurnTasks }, 2);
  const delta = projector.diffSnapshots(previous, next);
  assert.deepEqual(delta.upsertBlocks.map(b => b.id), [3]);
  assert.equal(delta.upsertBlocks[0].taskProgress.tasks[0].validationStatus, "browser");
  assert.doesNotMatch(JSON.stringify(next), /private/);
  const clear = projector.diffSnapshots(next, projector.buildRemoteSnapshot(state, 3));
  assert.equal(clear.upsertBlocks[0].taskProgress, undefined);
  const global = "__MAIN_GLOBAL_CHAT__";
  const chat = projector.buildRemoteSnapshot({ ...state, currentWorkspace: global, resolveTurnTasks,
    workspaces: [{ path: global, name: "Global", global: true, available: true }] }, 4);
  assert.ok(chat.blocks.every(block => !block.taskProgress));
});

test("projector filters internal/hiddenProcess blocks and honors reasoningDisplay", () => {
  const blocks = [
    { id: 1, type: "user", content: "hi" },
    { id: 2, type: "system", content: "internal note", audience: "internal" },
    { id: 3, type: "agent", content: "secret process", hiddenProcess: true },
    { id: 4, type: "thought", content: "chain of thought" },
    { id: 5, type: "agent", content: "visible reply" },
  ];
  const hiddenSnap = projector.buildRemoteSnapshot(
    makeBaseState({ taskFlow: blocks, reasoningDisplay: "hidden" }),
    1,
  );
  assert.deepEqual(
    hiddenSnap.blocks.map((b) => b.id),
    [1, 5],
  );
  assert.equal(hiddenSnap.reasoningVisible, false);

  const visibleSnap = projector.buildRemoteSnapshot(
    makeBaseState({ taskFlow: blocks, reasoningDisplay: "expanded" }),
    2,
  );
  assert.deepEqual(
    visibleSnap.blocks.map((b) => b.id),
    [1, 4, 5],
  );
  assert.equal(visibleSnap.reasoningVisible, true);
});

test("projector builds compact truncated diff previews and diffSnapshots skips identical state", () => {
  const oldLines = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n");
  const newLines = Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? `changed ${i}` : `line ${i}`)).join("\n");
  const snap1 = projector.buildRemoteSnapshot(
    makeBaseState({
      taskFlow: [
        {
          id: 9,
          type: "tool",
          toolName: "apply_patch",
          target: "src/a.ts",
          status: "done",
          toolStatus: "executed",
          diff: { old: oldLines, new: newLines, path: "src/a.ts" },
        },
      ],
    }),
    1,
  );
  const diff = snap1.blocks[0].diff;
  assert.equal(diff.truncated, true);
  assert.ok(diff.lines.length <= 80);
  assert.ok(diff.added > 0 && diff.removed > 0);

  const snapSame = projector.buildRemoteSnapshot(
    makeBaseState({
      taskFlow: [
        {
          id: 9,
          type: "tool",
          toolName: "apply_patch",
          target: "src/a.ts",
          status: "done",
          toolStatus: "executed",
          diff: { old: oldLines, new: newLines, path: "src/a.ts" },
        },
      ],
    }),
    2,
  );
  assert.equal(projector.diffSnapshots(snap1, snapSame), null);

  const snapChanged = projector.buildRemoteSnapshot(
    makeBaseState({ agentStatus: "running", isGenerating: true }),
    3,
  );
  const delta = projector.diffSnapshots(snap1, snapChanged);
  assert.equal(delta.baseSeq, 1);
  assert.equal(delta.seq, 3);
  assert.equal(delta.isGenerating, true);
  assert.deepEqual(delta.removedBlockIds, [9]);
});

test("bridge enforces workspace_required, idempotency, exact identities, and per-call tool restriction", async () => {
  const calls = [];
  let hostState = {
    currentWorkspace: "",
    currentSessionId: null,
    currentSessionKey: null,
    isGenerating: false,
    activeActionRequest: null,
    hasPersistingEntry: false,
    guidanceTarget: null,
    canGuide: false,
  };
  const bridge = new RemoteCommandBridge({
    getState: () => hostState,
    acceptWorkspaceInstruction: async (input) => {
      calls.push(["accept", input]);
      return { accepted: true, disposition: "admitted" };
    },
    dispatchNextWorkspaceInstruction: (key) => {
      calls.push(["dispatch", key]);
      return true;
    },
    guideWorkspaceRun: async (input) => {
      calls.push(["guide", input]);
      return true;
    },
    stopGeneration: () => calls.push(["stop"]),
    allowToolAction: (taskId, id) => calls.push(["allow_once", taskId, id]),
    approvePendingReviewForSession: (id) => calls.push(["allow_session", id]),
    rejectToolAction: (taskId, id) => calls.push(["reject", taskId, id]),
    approvePlan: async (choice, id) => {
      calls.push(["approve_plan", choice, id]);
      return true;
    },
    requestPlanRevision: async (_req, text) => {
      calls.push(["revise_plan", text]);
      return true;
    },
    rejectPlan: (id) => {
      calls.push(["reject_plan", id]);
      return true;
    },
    resolveStructuredUserChoice: async (ans, id) => {
      calls.push(["structured_choice", ans, id]);
      return true;
    },
    switchSession: async (id) => {
      calls.push(["switch", id]);
      return true;
    },
    createSession: async () => {
      calls.push(["create"]);
      return true;
    },
  });

  // No workspace => workspace_required
  const noWs = await bridge.handleCommand("ph_1", {
    type: "send_instruction",
    commandId: "cmd_1",
    clientSubmissionId: "sub_1",
    text: "fix bug",
  });
  assert.equal(noWs.ok, false);
  assert.equal(noWs.code, "workspace_required");

  // Global chat scope (__MAIN_GLOBAL_CHAT__) => workspace_required & unavailable
  const globalSnap = projector.buildRemoteSnapshot(
    makeBaseState({ currentWorkspace: "__MAIN_GLOBAL_CHAT__" }),
    1,
  );
  assert.equal(globalSnap.workspace.available, false);
  hostState = {
    ...hostState,
    currentWorkspace: "__MAIN_GLOBAL_CHAT__",
  };
  const globalCmd = await bridge.handleCommand("ph_1", {
    type: "send_instruction",
    commandId: "cmd_global_1",
    clientSubmissionId: "sub_global_1",
    text: "fix bug in global chat",
  });
  assert.equal(globalCmd.ok, false);
  assert.equal(globalCmd.code, "workspace_required");

  // Open workspace + idempotency
  hostState = {
    ...hostState,
    currentWorkspace: "/repo",
    currentSessionId: 1,
    currentSessionKey: "/repo::1",
    sessionTarget: { workspaceKey: "/repo", sessionKey: "/repo::1", sessionEpoch: "ep_1" },
  };
  const sent1 = await bridge.handleCommand("ph_1", {
    type: "send_instruction",
    commandId: "cmd_2",
    clientSubmissionId: "sub_2",
    text: "run tests",
    target: hostState.sessionTarget,
  });
  const sent2 = await bridge.handleCommand("ph_1", {
    type: "send_instruction",
    commandId: "cmd_2",
    clientSubmissionId: "sub_2",
    text: "run tests",
    target: hostState.sessionTarget,
  });
  assert.equal(sent1.ok, true);
  assert.equal(sent2.disposition, "duplicate");
  assert.equal(calls.filter((c) => c[0] === "accept").length, 1);

  // Per-call destructive tool blocks allow_session
  const toolReq = {
    schemaVersion: 1,
    requestId: "req_tool_1",
    kind: "tool_permission",
    sessionKey: "/repo::1",
    turnId: "t1",
    runId: "r1",
    title: "Delete file",
    status: "pending",
    createdAt: 1,
    taskId: 42,
    toolName: "delete_file",
    target: "foo.ts",
    risk: "destructive",
  };
  hostState.activeActionRequest = toolReq;
  const wrongId = await bridge.handleCommand("ph_1", {
    type: "tool_permission_decision",
    commandId: "cmd_3",
    decision: "allow_once",
    identity: { sessionKey: "/repo::1", turnId: "t1", runId: "r1", requestId: "wrong", taskId: 42 },
  });
  assert.equal(wrongId.code, "identity_mismatch");

  const sessionBlocked = await bridge.handleCommand("ph_1", {
    type: "tool_permission_decision",
    commandId: "cmd_4",
    decision: "allow_session",
    identity: { sessionKey: "/repo::1", turnId: "t1", runId: "r1", requestId: "req_tool_1", taskId: 42 },
  });
  assert.equal(sessionBlocked.ok, false);
  assert.equal(sessionBlocked.code, "per_call_only");

  // Selecting a different web subscription cannot displace the pending desktop request.
  const switched = await bridge.handleCommand("ph_1", {
    type: "switch_session", commandId: "cmd_5", sessionId: 2, workspaceKey: "/repo",
  });
  assert.equal(switched.ok, true);
  assert.equal(hostState.activeActionRequest, toolReq);

  // Plan review exact identity checks sessionEpoch & artifactHash
  const planReq = {
    schemaVersion: 1,
    requestId: "req_plan_1",
    kind: "plan_review",
    sessionKey: "/repo::1",
    sessionEpoch: "ep_1",
    turnId: "t2",
    runId: "r2",
    title: "Plan",
    status: "pending",
    createdAt: 2,
    planRevision: 3,
    artifactHash: "hash_abc",
    artifactPaths: ["plan.md"],
  };
  hostState.activeActionRequest = planReq;
  const badEpoch = await bridge.handleCommand("ph_1", {
    type: "plan_review_decision",
    commandId: "cmd_7",
    decision: "approve",
    identity: {
      sessionKey: "/repo::1",
      sessionEpoch: "ep_OLD",
      turnId: "t2",
      runId: "r2",
      requestId: "req_plan_1",
      planRevision: 3,
      artifactHash: "hash_abc",
    },
  });
  assert.equal(badEpoch.code, "identity_mismatch");

  const goodRevise = await bridge.handleCommand("ph_1", {
    type: "plan_review_decision",
    commandId: "cmd_8",
    decision: "revise",
    feedback: "Add rollback step",
    identity: {
      sessionKey: "/repo::1",
      sessionEpoch: "ep_1",
      turnId: "t2",
      runId: "r2",
      requestId: "req_plan_1",
      planRevision: 3,
      artifactHash: "hash_abc",
    },
  });
  assert.equal(goodRevise.ok, true);
});

test("commands bind the Session generation and the exact live Run attempt; repeated in-flight commands dispatch once", async () => {
  const target = { workspaceKey: "/repo", sessionKey: "/repo:1", sessionEpoch: "epoch" };
  const run = { ...target, turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  const accepted = [];
  let stops = 0;
  const bridge = new RemoteCommandBridge({
    getState: () => makeBaseState({ currentWorkspace: "/repo", currentSessionKey: target.sessionKey, sessionTarget: target, stopTarget: run }),
    stopGeneration: () => { stops++; },
    acceptWorkspaceInstruction: async input => { accepted.push(input); return { accepted: true }; },
    dispatchNextWorkspaceInstruction: () => true,
  });
  const send = { type: "send_instruction", target, commandId: "send", text: "test" };
  for (const [i, value] of [undefined, { ...target, sessionKey: "/repo:2" }, { ...target, workspaceKey: "/wrong" }, { ...target, sessionEpoch: "stale" }].entries()) {
    assert.equal((await bridge.handleCommand("p", { ...send, commandId: "old" + i, target: value })).ok, false);
  }
  const acks = await Promise.all([bridge.handleCommand("p", send), bridge.handleCommand("p", send)]);
  assert.deepEqual(acks.map(ack => ack.ok), [true, true]);
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].contextMentions, []);
  assert.deepEqual(accepted[0].attachedFiles, []);
  for (const key of ["sessionEpoch", "turnId", "runId", "parentRunId", "attemptId"]) {
    const result = await bridge.handleCommand("p", { type: "stop_generation", commandId: "bad-" + key, target: { ...run, [key]: "old" } });
    assert.equal(result.code, "stop_target_mismatch");
  }
  assert.equal(stops, 0);
  await bridge.handleCommand("p", { type: "stop_generation", commandId: "good", target: run });
  assert.equal(stops, 1);
});

test("archived collaboration controls reject creation and continue to bind previews to the exact session", async () => {
  const target = { workspaceKey: "/repo", sessionKey: "/repo:1", sessionEpoch: "epoch" };
  let state = makeBaseState({currentWorkspace:"/repo", currentSessionKey:target.sessionKey, sessionTarget:target});
  const accepted = [], calls = [];
  const bridge = new RemoteCommandBridge({
    getState: () => state,
    collaborationArchive: async cmd => {
      calls.push(cmd.action);
      return cmd.action === "preview" ? {ok:true,preview:{report:"current " + calls.length}} : {ok:true};
    },
    acceptWorkspaceInstruction: async input => {accepted.push(input); return {accepted:true};},
    dispatchNextWorkspaceInstruction: () => true,
  });
  const send = command => bridge.handleCommand("phone", command);
  const start = {type:"session_collaboration", target, commandId:"start", action:"enable"};
  for (const action of ["enable", "resume", "member_permission"]) {
    assert.equal((await send({...start,commandId:action,action})).code,"unsupported_command");
  }
  assert.deepEqual(calls,[]);
  const view = {...start, commandId:"preview", action:"preview", memberId:2, memberEpoch:"m", batchId:"b", full:true};
  assert.equal((await send(view)).preview.report,"current 1");
  assert.equal((await send(view)).preview.report,"current 2");
  const instruction = {type:"send_instruction",commandId:"new",target,text:"update settings",
    preferSubagents:true, sessionCollaboration:true};
  assert.equal((await send(instruction)).ok,true);
  for (const plan of [{ explicitIntent: "plan" }, { text: "/计划 update settings" }]) {
    const response = await send({ ...instruction, ...plan, commandId: "mixed-" + JSON.stringify(plan) });
    assert.equal(response.ok, true);
  }
  assert.equal(accepted.length, 3);
  for (const input of accepted) {
    assert.equal(input.preferSubagents,true);
    assert.equal(input.sessionCollaboration,undefined);
  }
  state = {...state,sessionTarget:{...target,sessionEpoch:"recreated"}};
  assert.equal((await send(view)).ok,false);
  assert.equal((await send({...start,commandId:"old",action:"resume"})).ok,false);
  assert.deepEqual(calls,["preview","preview"]);
});
