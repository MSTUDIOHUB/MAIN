import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();

async function loadCommonJs(relativePath, dependencies = {}) {
  const sourcePath = path.join(workspaceRoot, relativePath);
  const source = await fs.readFile(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const loadTs = createTsModuleLoader();
  const localRequire = (id) => Object.hasOwn(dependencies, id) ? dependencies[id]
    : id.startsWith(".")
      ? loadTs(path.relative(workspaceRoot, path.resolve(path.dirname(sourcePath), `${id}.ts`)))
      : require(id);
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, localRequire);
  return module.exports;
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function loadIpcWithInvoke(invoke, coordinatorOptions = null) {
  const keyedAsyncQueue = await loadCommonJs("src/lib/keyedAsyncQueue.ts");
  const projectSessionMutationCoordinator = await loadCommonJs(
    "src/lib/projectSessionMutationCoordinator.ts",
    { "./keyedAsyncQueue": keyedAsyncQueue },
  );
  const coordinatorDependency = coordinatorOptions
    ? {
        ...projectSessionMutationCoordinator,
        createProjectSessionMutationCoordinator: () =>
          projectSessionMutationCoordinator.createProjectSessionMutationCoordinator(
            undefined,
            coordinatorOptions,
          ),
      }
    : projectSessionMutationCoordinator;
  return loadCommonJs("src/lib/ipc.ts", {
    "@tauri-apps/api/core": { invoke },
    "@tauri-apps/api/event": {
      listen: async () => () => {},
    },
    "./projectSessionMutationCoordinator": coordinatorDependency,
  });
}

test("workspace discovery IPC adapters fail closed on malformed nullable payloads", async () => {
  const calls = [];
  const ipc = await loadIpcWithInvoke(async (command) => {
    calls.push(command);
    return null;
  });

  assert.deepEqual(await ipc.listDirectory("src", "/workspace/ipc-contract"), []);
  assert.deepEqual(await ipc.globSearch("src/**/*.ts", "/workspace/ipc-contract"), []);
  assert.equal(await ipc.getProjectSkeleton(3, "/workspace/ipc-contract"), "");
  assert.deepEqual(calls, ["list_directory", "glob_search", "get_project_skeleton"]);
});

test("workspace discovery IPC adapters retain only values from their declared contract", async () => {
  const ipc = await loadIpcWithInvoke(async (command) => {
    if (command === "list_directory") {
      return [null, "src/main.ts", { name: "src", path: "src", is_dir: true }];
    }
    if (command === "glob_search") {
      return ["src/main.ts", null, 7, "src/App.tsx"];
    }
    if (command === "get_project_skeleton") return { unexpected: true };
    throw new Error(`Unexpected IPC command: ${command}`);
  });

  assert.deepEqual(await ipc.listDirectory(".", "/workspace/ipc-contract"), [
    { name: "src", path: "src", is_dir: true },
  ]);
  assert.deepEqual(await ipc.globSearch("src/**/*", "/workspace/ipc-contract"), [
    "src/main.ts",
    "src/App.tsx",
  ]);
  assert.equal(await ipc.getProjectSkeleton(3, "/workspace/ipc-contract"), "");
});

test("partial Project Session saves merge transcript rows by id at the TypeScript queue head", async () => {
  const workspace = "/workspace/partial-transcript";
  const sessionId = 31;
  const calls = [];
  let persisted = null;
  const existing = {
    id: sessionId,
    storageRevision: 8,
    messages: [
      { id: 1, content: "old one" },
      { id: 2, content: "old two" },
      { id: 3, content: "old three" },
    ],
    runtimeSnapshot: {
      conversationTurns: [
        { id: "turn-1", summary: "old one" },
        { id: "turn-2", summary: "old two" },
      ],
    },
  };
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    calls.push(command);
    if (command === "load_project_session") return existing;
    if (command === "save_project_session") {
      persisted = args.session;
      return { ...args.session, storageRevision: args.session.storageRevision + 1 };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });

  await ipc.saveProjectSession(workspace, {
    id: sessionId,
    storageRevision: 8,
    messages: [
      { id: "2", content: "new two" },
      { id: 4, content: "new four" },
    ],
    runtimeSnapshot: {
      transcriptPartial: true,
      conversationTurns: [
        { id: "turn-2", summary: "new two" },
        { id: "turn-3", summary: "new three" },
      ],
    },
  });

  assert.deepEqual(calls, ["load_project_session", "save_project_session"]);
  assert.equal(persisted.storageRevision, 8);
  assert.deepEqual(persisted.messages.map((row) => row.content), [
    "old one",
    "new two",
    "old three",
    "new four",
  ]);
  assert.deepEqual(persisted.runtimeSnapshot.conversationTurns.map((row) => row.summary), [
    "old one",
    "new two",
    "new three",
  ]);
  assert.deepEqual(persisted.runtimeSnapshot.taskFlow, persisted.messages);
  assert.equal(persisted.messageCount, 4);
  assert.equal(persisted.turnCount, 3);
});

test("returning a queued workspace Turn survives partial saves and already-enqueued stale snapshots", async () => {
  const workspace = "/workspace/returned-instruction";
  const sessionId = 34;
  const sessionEpoch = "epoch-34";
  const receipt = {
    schemaVersion: 1, kind: "workspace_turn_receipt", receiptId: "receipt-queued",
    clientSubmissionId: "submission-queued", sessionKey: `${workspace}:${sessionId}`, sessionEpoch,
    turnId: "turn-queued", userBlockId: 2, acceptedAt: 9,
  };
  const entry = { clientSubmissionId: receipt.clientSubmissionId, payloadIdentity: "payload-queued", receipt };
  const oldTurn = { id: "turn-old" };
  const queuedTurn = { id: receipt.turnId, clientSubmissionId: receipt.clientSubmissionId, workspaceInstructionReceiptId: receipt.receiptId };
  const newTurn = { id: "turn-new" };
  const oldBlock = { id: 1, type: "user", turnId: oldTurn.id };
  const queuedBlock = { id: receipt.userBlockId, type: "user", turnId: receipt.turnId };
  const newBlock = { id: 3, type: "user", turnId: newTurn.id };
  const queueOwner = { sessionKey: receipt.sessionKey, sessionEpoch };
  let durable = {
    id: sessionId, planLifecycleEpoch: sessionEpoch, storageRevision: 8,
    messages: [oldBlock, queuedBlock],
    runtimeSnapshot: {
      conversationTurns: [oldTurn, queuedTurn], workspaceInstructionLedger: [entry],
      workspaceTurnQueue: { ...queueOwner, version: 1, entries: [{ receipt }] },
    },
  };
  const firstSaveStarted = deferred();
  const releaseFirstSave = deferred();
  const saves = [];
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    if (command === "load_project_session") return durable;
    if (command !== "save_project_session") throw new Error(`Unexpected IPC command: ${command}`);
    saves.push(args.session);
    if (saves.length === 1) {
      firstSaveStarted.resolve();
      await releaseFirstSave.promise;
    }
    durable = { ...args.session, storageRevision: args.session.storageRevision + 1 };
    return durable;
  });

  const staleSnapshot = {
    ...durable,
    messages: [...durable.messages, newBlock],
    runtimeSnapshot: { ...durable.runtimeSnapshot, conversationTurns: [oldTurn, queuedTurn, newTurn] },
  };
  const returned = ipc.saveProjectSession(workspace, {
    ...durable,
    messages: [newBlock],
    runtimeSnapshot: {
      transcriptPartial: true, conversationTurns: [newTurn],
      workspaceInstructionLedger: [{ ...entry, returnedToComposer: true }],
      workspaceTurnQueue: { ...queueOwner, version: 2, entries: [], returnedDrafts: [{ text: "unsent draft" }] },
    },
  });
  await firstSaveStarted.promise;
  const stale = ipc.saveProjectSession(workspace, staleSnapshot);
  releaseFirstSave.resolve();
  await Promise.all([returned, stale]);

  assert.deepEqual(saves.map(session => session.storageRevision), [8, 9]);
  for (const session of saves) {
    assert.deepEqual(session.messages, [oldBlock, newBlock]);
    assert.deepEqual(session.runtimeSnapshot.taskFlow, session.messages);
    assert.deepEqual(session.runtimeSnapshot.conversationTurns, [oldTurn, newTurn]);
    assert.deepEqual(session.runtimeSnapshot.workspaceInstructionLedger, [{ ...entry, returnedToComposer: true }]);
    assert.deepEqual(session.runtimeSnapshot.workspaceTurnQueue.entries, []);
    assert.deepEqual(session.runtimeSnapshot.workspaceTurnQueue.returnedDrafts, [{ text: "unsent draft" }]);
    assert.equal(session.turnCount, 2);
    assert.equal(session.messageCount, 2);
  }

  const stalePage = { conversationTurns: [queuedTurn], taskFlow: [queuedBlock], ledger: durable.runtimeSnapshot.workspaceInstructionLedger };
  assert.deepEqual(ipc.filterReturnedWorkspaceTranscript({ ...stalePage, sessionKey: receipt.sessionKey, sessionEpoch }), {
    conversationTurns: [], taskFlow: [],
  });
  assert.deepEqual(ipc.filterReturnedWorkspaceTranscript({ ...stalePage, sessionKey: receipt.sessionKey, sessionEpoch: "replacement-epoch" }), {
    conversationTurns: [queuedTurn], taskFlow: [queuedBlock],
  });
  const replacementTurn = { ...queuedTurn, workspaceInstructionReceiptId: "replacement-receipt" };
  assert.deepEqual(ipc.filterReturnedWorkspaceTranscript({
    ...stalePage, conversationTurns: [replacementTurn], sessionKey: receipt.sessionKey, sessionEpoch,
  }), { conversationTurns: [replacementTurn], taskFlow: [queuedBlock] });

  const staleDraft = durable;
  const consumed = ipc.saveProjectSession(workspace, {
    ...durable,
    runtimeSnapshot: { ...durable.runtimeSnapshot, workspaceTurnQueue: { ...queueOwner, version: 3, entries: [] } },
  });
  await Promise.all([consumed, ipc.saveProjectSession(workspace, staleDraft)]);
  assert.deepEqual(durable.runtimeSnapshot.workspaceTurnQueue, { ...queueOwner, version: 3, entries: [] });
});

test("full Project Session saves replace the transcript without loading an old snapshot", async () => {
  const workspace = "/workspace/full-transcript";
  const sessionId = 32;
  let persisted = null;
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    if (command === "load_project_session") {
      throw new Error("full transcript replacement must not load an old snapshot");
    }
    if (command === "save_project_session") {
      persisted = args.session;
      return { ...args.session, storageRevision: args.session.storageRevision + 1 };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });
  const incomingMessages = [{ id: 9, content: "replacement" }];
  const incomingTurns = [{ id: "turn-9", summary: "replacement" }];

  await ipc.saveProjectSession(workspace, {
    id: sessionId,
    storageRevision: 4,
    messages: incomingMessages,
    runtimeSnapshot: {
      transcriptPartial: false,
      conversationTurns: incomingTurns,
    },
  });

  assert.deepEqual(persisted.messages, incomingMessages);
  assert.deepEqual(persisted.runtimeSnapshot.conversationTurns, incomingTurns);
  assert.deepEqual(persisted.runtimeSnapshot.taskFlow, incomingMessages);
  assert.equal(persisted.messageCount, 1);
  assert.equal(persisted.turnCount, 1);
  assert.equal(persisted.storageRevision, 4);
});

test("an empty incoming transcript preserves the durable history before CAS", async () => {
  const workspace = "/workspace/empty-transcript";
  const sessionId = 33;
  let persisted = null;
  const existing = {
    id: sessionId,
    storageRevision: 12,
    messages: [{ id: 1, content: "durable message" }],
    runtimeSnapshot: {
      conversationTurns: [{ id: "turn-1", summary: "durable turn" }],
    },
  };
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    if (command === "load_project_session") return existing;
    if (command === "save_project_session") {
      persisted = args.session;
      return { ...args.session, storageRevision: args.session.storageRevision + 1 };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });

  await ipc.saveProjectSession(workspace, {
    id: sessionId,
    storageRevision: 12,
    messages: [],
    runtimeSnapshot: {
      transcriptPartial: false,
      conversationTurns: [],
    },
  });

  assert.deepEqual(persisted.messages, existing.messages);
  assert.deepEqual(
    persisted.runtimeSnapshot.conversationTurns,
    existing.runtimeSnapshot.conversationTurns,
  );
  assert.equal(persisted.storageRevision, 12);
  assert.equal(persisted.messageCount, 1);
  assert.equal(persisted.turnCount, 1);
});

test("queued Project Session saves resolve the latest SQLite revision at queue head", async () => {
  const workspace = "/workspace/revision-cache";
  const sessionId = 41;
  const capturedRevision = 7;
  const firstSaveStarted = deferred();
  const releaseFirstSave = deferred();
  const invokedRevisions = [];

  const keyedAsyncQueue = await loadCommonJs("src/lib/keyedAsyncQueue.ts");
  const projectSessionMutationCoordinator = await loadCommonJs(
    "src/lib/projectSessionMutationCoordinator.ts",
    { "./keyedAsyncQueue": keyedAsyncQueue },
  );
  const ipc = await loadCommonJs("src/lib/ipc.ts", {
    "@tauri-apps/api/core": {
      invoke: async (command, args) => {
        if (command === "load_project_session") {
          return {
            id: sessionId,
            title: "loaded",
            storageRevision: capturedRevision,
          };
        }
        if (command === "save_project_session") {
          const revision = args.session.storageRevision;
          invokedRevisions.push(revision);
          if (invokedRevisions.length === 1) {
            firstSaveStarted.resolve();
            await releaseFirstSave.promise;
          }
          return {
            ...args.session,
            storageRevision: revision + 1,
          };
        }
        throw new Error(`Unexpected IPC command: ${command}`);
      },
    },
    "@tauri-apps/api/event": {
      listen: async () => () => {},
    },
    "./projectSessionMutationCoordinator": projectSessionMutationCoordinator,
  });

  await ipc.loadProjectSession(workspace, sessionId);
  const staleSnapshot = {
    id: sessionId,
    title: "captured at revision 7",
    storageRevision: capturedRevision,
    runtimeSnapshot: {
      conversationTurns: [{ id: "turn-1" }],
    },
  };
  const firstSave = ipc.saveProjectSession(workspace, {
    ...staleSnapshot,
    messages: [{ id: 1 }],
  });
  await firstSaveStarted.promise;
  const secondSave = ipc.saveProjectSession(workspace, {
    ...staleSnapshot,
    messages: [{ id: 1 }, { id: 2 }],
  });
  releaseFirstSave.resolve();

  const [firstSaved, secondSaved] = await Promise.all([firstSave, secondSave]);

  assert.deepEqual(invokedRevisions, [capturedRevision, capturedRevision + 1]);
  assert.equal(firstSaved.storageRevision, capturedRevision + 1);
  assert.equal(secondSaved.storageRevision, capturedRevision + 2);
});

test("queued stale autosave cannot erase turn.completed or replace the same Turn with a fork", async () => {
  const runtime = createTsModuleLoader()("src/lib/runtime/index.ts");
  const workspace = "/workspace/terminal-prefix", sessionId = 52, turnId = "turn-52";
  const owner = { workspaceKey: workspace, sessionKey: `${workspace}:${sessionId}`, sessionEpoch: "epoch", clientSubmissionId: "submission", turnId };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId, runId: "run", attemptId: "attempt", parentRunId: null };
  let state = null;
  const append = (type, payload) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { type, sequence, eventId: `e${sequence}`, at: sequence + 1,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...payload });
  };
  append("turn.admitted", { turn: owner, strategy: "execute", objective: "Repair the fixture", constraints: [], acceptanceCriteria: [] });
  append("run.started", { run, phase: "finalizing" });
  const final = runtime.buildRuntimeV2FinalProjection(state, "final", "partial", "Verified changes pending", "Existing final text");
  const outcome = { resultKind: "partial", reason: "Verified changes pending", completedAt: 3, finalProjectionId: final.id };
  append("run.completed", { run, outcome, finalProjection: final });
  const missingProjection = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  append("projection.published", { run, audience: "final", projectionId: final.id, projection: final });
  const old = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const newest = runtime.recoverRuntimeV2TerminalCheckpoint(old);
  for (const prefix of [missingProjection, old]) {
    const recovered = runtime.recoverRuntimeV2TerminalCheckpoint(prefix);
    assert.equal(runtime.isRuntimeV2TurnTerminallyClosed(recovered.aggregate), true);
    assert.equal(runtime.recoverRuntimeV2TerminalCheckpoint(recovered), recovered);
    assert.equal(recovered.events.filter(item => item.type === "projection.published").length, 1);
    assert.equal(recovered.events.filter(item => item.type === "turn.completed").length, 1);
    assert.equal(runtime.runtimeV2TerminalProjection(recovered.aggregate).markdown, final.markdown);
  }
  const row = (checkpoint) => ({ id: sessionId, storageRevision: 8, messages: [{ id: 1 }], runtimeSnapshot: {
    conversationTurns: [{ id: turnId }], runtimeV2Checkpoints: { [turnId]: checkpoint },
  } });
  let durable = row(old);
  const began = deferred(), release = deferred();
  const writes = [];
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    if (command === "load_project_session" || command === "load_project_session_meta") return durable;
    assert.equal(command, "save_project_session");
    assert.equal(args.session.storageRevision, durable.storageRevision);
    writes.push(args.session.runtimeSnapshot.runtimeV2Checkpoints[turnId].revision);
    if (writes.length === 1) { began.resolve(); await release.promise; }
    durable = { ...args.session, storageRevision: durable.storageRevision + 1 };
    return durable;
  });
  await ipc.loadProjectSession(workspace, sessionId);
  const close = ipc.saveProjectSession(workspace, row(newest));
  await began.promise;
  const autosave = ipc.saveProjectSession(workspace, row(old));
  release.resolve();
  await Promise.all([close, autosave]);
  assert.deepEqual(writes, [newest.revision, newest.revision]);

  const forkedEvents = old.events.map((item, index) => index === 0 ? { ...item, objective: "Different admitted task" } : item);
  const forked = runtime.replayRuntimeV2Events(forkedEvents);
  const fork = runtime.createRuntimeV2Checkpoint({ aggregate: forked, revision: old.revision, updatedAt: forked.updatedAt });
  await assert.rejects(ipc.saveProjectSession(workspace, { ...row(fork), storageRevision: durable.storageRevision }), { code: "runtime_v2_checkpoint_fork" });
  assert.equal(writes.length, 2);
});

test("a nonempty stale transcript cannot discard newer completed workspace rows when only the checkpoint cache survived", async () => {
  const rt = createTsModuleLoader()("src/lib/runtime/index.ts");
  const workspace = "/workspace/stale-tail";
  const owner = { workspaceKey: workspace, sessionKey: workspace + ":35", sessionEpoch: "e", clientSubmissionId: "edit", turnId: "last" };
  const run = { ...owner, runId: "run", attemptId: "a", parentRunId: null };
  let state;
  const append = (type, payload) => {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state ?? null, { type, sequence, eventId: "e" + sequence, at: sequence + 20,
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...payload });
  };
  append("turn.admitted", { turn: owner, strategy: "execute", objective: "Repair", constraints: [], acceptanceCriteria: [] });
  append("run.started", { run, phase: "finalizing" });
  const final = rt.buildRuntimeV2FinalProjection(state, "summary", "partial", "Compiler pending", "Saved");
  append("run.completed", { run, outcome: { resultKind: "partial", reason: "Compiler pending", completedAt: 22, finalProjectionId: final.id }, finalProjection: final });
  const checkpoint = rt.recoverRuntimeV2TerminalCheckpoint(rt.createRuntimeV2Checkpoint({ aggregate: state, revision: 3, updatedAt: 22 }));
  const earlier = { id: "earlier", createdAt: 1, blockIds: [1] };
  const messages = [{ id: 1, type: "user", turnId: "earlier" }, { id: 2, type: "user", turnId: "last" },
    { id: 3, type: "agent", turnId: "last", visibility: "assistant_final", content: final.markdown }];
  const durable = {
    id: 35, workspaceRoot: workspace, planLifecycleEpoch: "e", storageRevision: 10, messages,
    runtimeSnapshot: {
      currentTurnId: "last", taskFlow: messages,
      conversationTurns: [earlier, { id: "last", clientSubmissionId: "edit", createdAt: 19, blockIds: [2, 3] }],
      runtimeV2Checkpoints: rt.serializeRuntimeV2CheckpointMap({ last: checkpoint }),
      workspaceInstructionLedger: [{ clientSubmissionId: "edit" }],
    },
  };
  let saved;
  const ipc = await loadIpcWithInvoke(async (name, args) => {
    if (name === "load_project_session_meta") return { ...durable, messages: [], runtimeSnapshot: {
      runtimeV2Checkpoints: durable.runtimeSnapshot.runtimeV2Checkpoints } };
    if (name === "load_project_session") return durable;
    assert.equal(name, "save_project_session");
    saved = args.session;
    return { ...saved, storageRevision: 11 };
  });
  await ipc.loadProjectSessionMeta(workspace, 35);
  const stale = { ...durable, messages: [messages[0]], runtimeSnapshot: {
    currentTurnId: "earlier", taskFlow: [messages[0]], conversationTurns: [earlier], runtimeV2Checkpoints: {}, workspaceInstructionLedger: [],
  } };
  await ipc.saveProjectSession(workspace, stale);
  assert.deepEqual(saved.messages, messages);
  assert.equal(saved.runtimeSnapshot.currentTurnId, "last");
  assert.equal(saved.runtimeSnapshot.conversationTurns.length, 2);
  assert.equal(saved.runtimeSnapshot.workspaceInstructionLedger.length, 1);
  assert.equal(saved.runtimeSnapshot.runtimeV2Checkpoints.last.revision, checkpoint.revision);
  const reset = ipc.prepareProjectSessionSnapshotForSave({ ...stale, planLifecycleEpoch: "reset" }, durable, workspace);
  assert.equal(reset.messages.length, 1);
});

test("an explicitly stale caller revision is not upgraded from the owner cache", async () => {
  const workspace = "/workspace/revision-conflict";
  const sessionId = 42;
  const cachedRevision = 8;
  const staleCallerRevision = 7;
  let invokedRevision = null;

  const keyedAsyncQueue = await loadCommonJs("src/lib/keyedAsyncQueue.ts");
  const projectSessionMutationCoordinator = await loadCommonJs(
    "src/lib/projectSessionMutationCoordinator.ts",
    { "./keyedAsyncQueue": keyedAsyncQueue },
  );
  const ipc = await loadCommonJs("src/lib/ipc.ts", {
    "@tauri-apps/api/core": {
      invoke: async (command, args) => {
        if (command === "load_project_session_meta") {
          return {
            id: sessionId,
            storageRevision: cachedRevision,
          };
        }
        if (command === "save_project_session") {
          invokedRevision = args.session.storageRevision;
          const conflict = new Error("Session snapshot revision conflict");
          conflict.code = "revision_conflict";
          throw conflict;
        }
        throw new Error(`Unexpected IPC command: ${command}`);
      },
    },
    "@tauri-apps/api/event": {
      listen: async () => () => {},
    },
    "./projectSessionMutationCoordinator": projectSessionMutationCoordinator,
  });

  await ipc.loadProjectSessionMeta(workspace, sessionId);
  await assert.rejects(
    ipc.saveProjectSession(workspace, {
      id: sessionId,
      storageRevision: staleCallerRevision,
      messages: [{ id: 1 }],
      runtimeSnapshot: {
        conversationTurns: [{ id: "turn-1" }],
      },
    }),
    (error) => error?.code === "revision_conflict",
  );

  assert.equal(invokedRevision, staleCallerRevision);
});

test("a lost save response cannot poison the IPC owner queue or reuse its stale CAS revision", async () => {
  const workspace = "/workspace/lost-save-response";
  const sessionId = 43;
  const never = new Promise(() => {});
  let durableRevision = 9;
  let saveInvocations = 0;
  const invokedRevisions = [];
  const mutationDeadlines = [];
  const commands = [];
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    commands.push(command);
    if (command === "load_project_session_meta") {
      return { id: sessionId, storageRevision: durableRevision };
    }
    if (command === "save_project_session") {
      saveInvocations += 1;
      invokedRevisions.push(args.session.storageRevision);
      mutationDeadlines.push(args.mutationDeadlineMs);
      durableRevision = args.session.storageRevision + 1;
      if (saveInvocations === 1) return never;
      return { ...args.session, storageRevision: durableRevision };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  }, {
    saveSettlementTimeoutMs: 30,
    deadlineLeadMs: 5,
  });

  await ipc.loadProjectSessionMeta(workspace, sessionId);
  const captured = {
    id: sessionId,
    storageRevision: 9,
    messages: [{ id: 1 }],
    runtimeSnapshot: { conversationTurns: [{ id: "turn-1" }] },
  };
  await assert.rejects(
    ipc.saveProjectSession(workspace, captured, { settlementTimeoutMs: 30 }),
    (error) => error?.code === "project_session_save_timed_out",
  );

  const saved = await ipc.saveProjectSession(workspace, {
    ...captured,
    messages: [{ id: 1 }, { id: 2 }],
    runtimeSnapshot: {
      conversationTurns: [{ id: "turn-1" }, { id: "turn-2" }],
    },
  }, { settlementTimeoutMs: 30 });

  assert.equal(saved.storageRevision, 11);
  assert.deepEqual(invokedRevisions, [9, 10]);
  assert.equal(mutationDeadlines.length, 2);
  assert.ok(mutationDeadlines.every(Number.isSafeInteger));
  assert.deepEqual(commands, [
    "load_project_session_meta",
    "save_project_session",
    "load_project_session_meta",
    "save_project_session",
  ]);
});

test("saveProjectSession requests compactResponse and merges envelope metadata with queued payload", async () => {
  const workspace = "/workspace/compact-save";
  const sessionId = 41;
  let capturedArgs = null;
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    if (command === "save_project_session") {
      capturedArgs = args;
      return {
        id: sessionId,
        workspaceRoot: workspace,
        storageRevision: 5,
        storageStatus: "ok",
        updatedAtMs: 12345,
        turnCount: 2,
        messageCount: 2,
      };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });
  const saved = await ipc.saveProjectSession(workspace, {
    id: sessionId,
    storageRevision: 4,
    messages: [{ id: 1, content: "a" }, { id: 2, content: "b" }],
    runtimeSnapshot: {
      conversationTurns: [{ id: "t1" }, { id: "t2" }],
    },
  });
  assert.equal(capturedArgs.compactResponse, true);
  assert.equal(saved.storageRevision, 5);
  assert.equal(saved.storageStatus, "ok");
  assert.equal(saved.turnCount, 2);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.runtimeSnapshot.conversationTurns.length, 2);
});

test("appendProjectSessionCheckpointEvent forwards aggregateDigest and owner and falls back when missing", async () => {
  const workspace = "/workspace/append-checkpoint";
  const sessionId = 51;
  const owner = {
    workspaceKey: workspace,
    sessionKey: `${workspace}:${sessionId}`,
    sessionEpoch: "epoch-51",
    clientSubmissionId: "sub-51",
    turnId: "turn-51",
  };
  const invokes = [];
  const ipc = await loadIpcWithInvoke(async (command, args) => {
    invokes.push({ command, args });
    if (command === "load_project_session_meta") {
      return { id: sessionId, storageRevision: 3 };
    }
    if (command === "append_project_session_checkpoint_event") {
      return {
        fallbackRequired: false,
        storageRevision: args.expectedSessionRevision + 1,
        checkpointRevision: args.expectedCheckpointRevision + 1,
        checkpointUpdatedAt: args.event.at,
        updatedAtMs: args.updatedAtMs,
      };
    }
    throw new Error(`Unexpected IPC command: ${command}`);
  });

  await ipc.loadProjectSessionMeta(workspace, sessionId);

  const missingDigest = await ipc.appendProjectSessionCheckpointEvent(workspace, sessionId, {
    turnId: owner.turnId,
    expectedSessionRevision: 3,
    expectedCheckpointRevision: 1,
    event: { eventId: "e1", sequence: 1, at: 200, type: "run.started" },
    updatedAtMs: 200,
    owner,
  });
  assert.equal(missingDigest.fallbackRequired, true);
  assert.equal(missingDigest.storageRevision, 3);
  assert.equal(invokes.filter(item => item.command === "append_project_session_checkpoint_event").length, 0);

  const missingOwner = await ipc.appendProjectSessionCheckpointEvent(workspace, sessionId, {
    turnId: owner.turnId,
    expectedSessionRevision: 3,
    expectedCheckpointRevision: 1,
    event: { eventId: "e1", sequence: 1, at: 200, type: "run.started" },
    updatedAtMs: 200,
    aggregateDigest: "runtime-v2-aggregate-sha256-next",
  });
  assert.equal(missingOwner.fallbackRequired, true);
  assert.equal(missingOwner.storageRevision, 3);
  assert.equal(invokes.filter(item => item.command === "append_project_session_checkpoint_event").length, 0);

  const appended = await ipc.appendProjectSessionCheckpointEvent(workspace, sessionId, {
    turnId: owner.turnId,
    expectedSessionRevision: 3,
    expectedCheckpointRevision: 1,
    event: { eventId: "e1", sequence: 1, at: 200, type: "run.started" },
    updatedAtMs: 200,
    aggregateDigest: "runtime-v2-aggregate-sha256-next",
    owner,
    nextCheckpoint: { revision: 2 },
  });
  assert.equal(appended.fallbackRequired, false);
  assert.equal(appended.storageRevision, 4);
  const call = invokes.find(item => item.command === "append_project_session_checkpoint_event");
  assert.ok(call);
  assert.equal(call.args.aggregateDigest, "runtime-v2-aggregate-sha256-next");
  assert.deepEqual(call.args.owner, owner);
  assert.equal("nextCheckpoint" in call.args, false);
});
