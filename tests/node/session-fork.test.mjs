import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);

  const source = fs.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith("@tauri-apps/")) {
      return {
        invoke: async () => null,
        isTauri: () => false,
        listen: async () => () => {},
        open: async () => null,
        relaunch: async () => {},
        exit: async () => {},
        check: async () => null,
      };
    }
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
        path.join(basePath, "index.tsx"),
      ]) {
        if (fs.existsSync(candidate) && /\.tsx?$/.test(candidate)) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };

  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  buildForkedSessionSnapshot,
  buildForkSessionTitle,
  hasForkableCompletedTurn,
  isForkableCompletedTurn,
  normalizeManualSessionTitle,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/sessionFork.ts"));
const {
  canUpdateSeedSessionTitle,
  shouldSeedSessionTitle,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/intentTitlePolicy.ts"));
const {
  prepareProjectSessionSnapshotForSave,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/ipc.ts"));
const {
  buildRestoredSessionRuntimePatch,
  sanitizeTaskBlocksForPersist,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/store/useAppStore.ts"));
const {
  providerHistory,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderHistory.ts"));
const {
  priorPlanConversationMessages,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/store/runtimeV2/planConversationHistory.ts"));

function makeCompletedTurn(id, prompt, answer, blockIds, createdAt, extra = {}) {
  return {
    id,
    userPrompt: prompt,
    title: prompt.slice(0, 24),
    mode: "edit",
    status: "done",
    runtimeOutcome: {
      status: "completed",
      reason: "completed",
      resultKind: "success",
      runId: `run-${id}`,
      parentRunId: null,
      updatedAt: createdAt + 1000,
    },
    summary: answer,
    durableContext: {
      schemaVersion: 1,
      turnId: id,
      visibleUserMessages: [prompt],
      finalAssistantAnswer: answer,
      execution: {
        decisions: [],
        modifiedFiles: [],
        validations: [],
        failures: [],
        unfinished: [],
        advisories: [],
        artifacts: [],
      },
      committedAt: createdAt + 1000,
    },
    blockIds,
    collapsed: true,
    createdAt,
    ...extra,
  };
}

function makeRichSourceSession() {
  const scopeKey = "/tmp/fork-test-workspace";
  const turn1 = makeCompletedTurn("turn-1", "First question", "First answer", [1, 2], 1_000, {
    clientSubmissionId: "sub-1",
    workspaceInstructionReceiptId: "rcpt-1",
    planDraft: { title: "Draft" },
    approvedPlanContinuation: { planTurnId: "turn-1" },
  });
  const turn2 = makeCompletedTurn("turn-2", "Second question about SECRET_FUTURE", "Second answer SECRET_FUTURE", [3, 4], 2_000);
  const taskFlow = [
    { id: 1, turnId: "turn-1", type: "user", content: "First question" },
    {
      id: 2,
      turnId: "turn-1",
      type: "agent",
      content: "First answer",
      visibility: "assistant_final",
      options: [{ label: "Yes", value: "yes" }],
      choiceRequest: { status: "pending", requestId: "req-old", runId: "run-turn-1" },
    },
    { id: 3, turnId: "turn-2", type: "user", content: "Second question about SECRET_FUTURE" },
    { id: 4, turnId: "turn-2", type: "agent", content: "Second answer SECRET_FUTURE", visibility: "assistant_final" },
  ];
  const session = {
    id: 1000,
    planLifecycleEpoch: "epoch-parent-1",
    title: "Parent Session",
    titleSource: "semantic",
    date: new Date(1_000).toISOString(),
    updatedAt: new Date(2_000).toISOString(),
    updatedAtMs: 2_000,
    active: true,
    sessionModeAffinity: "main_mode",
    modelConfig: {
      provider: "openai",
      endpoint: "https://example.invalid/v1",
      model: "gpt-test",
      activeProfile: "cloud",
    },
    activeSkills: ["skill-alpha"],
    messages: taskFlow,
    runtimeSnapshot: {
      conversationTurns: [turn1, turn2],
      taskFlow,
      agentMessages: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Second question about SECRET_FUTURE" },
        { role: "assistant", content: "Second answer SECRET_FUTURE" },
      ],
      contextMemoryState: { summary: "Mentions SECRET_FUTURE" },
      contextMemoryStateByRuntimeKey: { "cloud:gpt-test": { summary: "Mentions SECRET_FUTURE" } },
      runtimeV2Checkpoints: { "turn-1": { version: "fake-parent-checkpoint" } },
      turnRuntimeCheckpoints: { "turn-1": { version: "fake-legacy-checkpoint" } },
      runtimeV2EmergencyTerminalEnvelopes: { "turn-1": { outcome: "done" } },
      subagentClosureReceiptLedger: { version: 1, entries: [{ id: "parent-only" }] },
      runtimeEvents: [{ type: "turn.started", turnId: "turn-1" }],
      harnessRunMarker: { sessionKey: `${scopeKey}:1000`, turnId: "turn-1", runId: "run-1", status: "running" },
      activeActionRequest: { kind: "plan_review", status: "pending", turnId: "turn-1", requestId: "req-1" },
      workspaceTurnQueue: { version: 3, sessionKey: `${scopeKey}:1000`, sessionEpoch: "epoch-parent-1", entries: [] },
      workspaceInstructionLedger: [{ receipt: { id: "rcpt-1" } }],
      planArtifacts: [{ path: ".MAIN/plans/plan.md" }],
      planTasks: [{ id: "t1", title: "Task 1", status: "pending" }],
      planStage: "ready_to_execute",
      isPlanApproved: true,
      planApprovalChoice: "approve",
      autoApproveTools: true,
      autoApproveToolScopes: ["file_write"],
      approvedShellPermissionRules: ["npm test"],
      preferSubagents: true,
      webSearchEnabled: true,
      webSearchProvider: "duckduckgo",
      selectedMainModeKey: "main_mode",
      sessionModeAffinity: "main_mode",
    },
    storageStatus: "ok",
    storageRevision: 7,
  };
  return { scopeKey, session };
}

test("whole-session fork inherits non-destructive prefs and resets permissions, checkpoints, and leases", () => {
  const { scopeKey, session } = makeRichSourceSession();
  const result = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession: session,
    sourceTitle: session.title,
    sourceRuntime: session.runtimeSnapshot,
    existingSessions: [session],
    language: "zh",
    sessionRecordingEnabled: true,
    nowMs: 50_000,
    sanitizeTaskBlocks: sanitizeTaskBlocksForPersist,
  });

  assert.equal(result.ok, true);
  const forked = result.session;
  assert.ok(forked.id > session.id);
  assert.notEqual(forked.planLifecycleEpoch, session.planLifecycleEpoch);
  assert.equal(forked.storageRevision, 0);
  assert.equal(forked.storageStatus, "temporary");
  assert.equal(forked.recordingDisabled, false);
  assert.equal(forked.title, "Parent Session (分支)");
  assert.equal(forked.titleSource, "manual");
  assert.deepEqual(forked.forkedFrom, {
    sourceSessionId: 1000,
    sourceTitle: "Parent Session",
    sourceTurnId: null,
    sourceTurnNumber: null,
    forkedAt: 50_000,
  });

  // Inherited non-destructive preferences
  assert.deepEqual(forked.modelConfig, session.modelConfig);
  assert.deepEqual(forked.activeSkills, ["skill-alpha"]);
  assert.equal(forked.runtimeSnapshot.preferSubagents, true);
  assert.equal(forked.runtimeSnapshot.webSearchEnabled, true);
  assert.equal(forked.runtimeSnapshot.webSearchProvider, "duckduckgo");

  // Reset security / runtime state
  assert.equal(forked.runtimeSnapshot.autoApproveTools, false);
  assert.deepEqual(forked.runtimeSnapshot.autoApproveToolScopes, []);
  assert.deepEqual(forked.runtimeSnapshot.approvedShellPermissionRules, []);
  assert.deepEqual(forked.runtimeSnapshot.runtimeV2Checkpoints, {});
  assert.deepEqual(forked.runtimeSnapshot.turnRuntimeCheckpoints, {});
  assert.deepEqual(forked.runtimeSnapshot.runtimeV2EmergencyTerminalEnvelopes, {});
  assert.equal(forked.runtimeSnapshot.subagentClosureReceiptLedger, null);
  assert.deepEqual(forked.runtimeSnapshot.runtimeEvents, []);
  assert.equal(forked.runtimeSnapshot.harnessRunMarker, null);
  assert.equal(forked.runtimeSnapshot.activeActionRequest, null);
  assert.equal(forked.runtimeSnapshot.workspaceTurnQueue, null);
  assert.deepEqual(forked.runtimeSnapshot.workspaceInstructionLedger, []);
  assert.equal(forked.runtimeSnapshot.isPlanApproved, false);
  assert.equal(forked.runtimeSnapshot.planStage, "idle");
  assert.deepEqual(forked.runtimeSnapshot.planArtifacts, []);
  assert.deepEqual(forked.runtimeSnapshot.planTasks, []);

  // Parent turn credentials & pending choice buttons stripped
  assert.equal(forked.runtimeSnapshot.conversationTurns[0].clientSubmissionId, undefined);
  assert.equal(forked.runtimeSnapshot.conversationTurns[0].workspaceInstructionReceiptId, undefined);
  assert.equal(forked.runtimeSnapshot.conversationTurns[0].planDraft, undefined);
  assert.equal(forked.runtimeSnapshot.conversationTurns[0].approvedPlanContinuation, undefined);
  const agentBlock1 = forked.messages.find((block) => block.id === 2);
  assert.equal(agentBlock1.options, undefined);
  assert.equal(agentBlock1.choiceRequest, undefined);
  assert.equal(agentBlock1.archivedAfterChoice, true);

  // Mutation isolation from parent
  forked.activeSkills.push("new-skill");
  assert.deepEqual(session.activeSkills, ["skill-alpha"]);
});

test("turn-level fork truncates cleanly to 0..T with zero future-turn leakage across restore and model history", () => {
  const { scopeKey, session } = makeRichSourceSession();
  const result = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession: session,
    sourceTitle: session.title,
    sourceRuntime: session.runtimeSnapshot,
    existingSessions: [session],
    language: "en",
    sessionRecordingEnabled: true,
    targetTurnId: "turn-1",
    nowMs: 60_000,
    sanitizeTaskBlocks: sanitizeTaskBlocksForPersist,
  });

  assert.equal(result.ok, true);
  assert.equal(result.keptTurnCount, 1);
  assert.equal(result.sourceTurnNumber, 1);
  assert.equal(result.session.title, "Parent Session (Fork)");
  assert.equal(result.session.forkedFrom.sourceTurnId, "turn-1");
  assert.equal(result.session.forkedFrom.sourceTurnNumber, 1);
  assert.equal(result.session.runtimeSnapshot.contextMemoryState, null);
  assert.deepEqual(result.session.runtimeSnapshot.contextMemoryStateByRuntimeKey, {});
  assert.equal(result.session.runtimeSnapshot.conversationTurns.length, 1);
  assert.equal(result.session.runtimeSnapshot.conversationTurns[0].id, "turn-1");
  assert.ok(!JSON.stringify(result.session).includes("SECRET_FUTURE"));

  // Round-trip through buildRestoredSessionRuntimePatch
  const restored = buildRestoredSessionRuntimePatch({
    snapshot: result.session.runtimeSnapshot,
    fallbackState: {
      config: { language: "en" },
      autoApproveTools: true,
      autoApproveToolScopes: ["shell"],
      preferSubagents: false,
      webSearchEnabled: false,
    },
    workspacePath: scopeKey,
    expectedSessionKey: result.sessionKey,
    expectedSessionEpoch: result.session.planLifecycleEpoch,
    taskFlow: result.session.messages,
    conversationTurns: result.session.runtimeSnapshot.conversationTurns,
    currentTurnId: result.session.runtimeSnapshot.currentTurnId,
    resetPanels: true,
  });

  assert.equal(restored.autoApproveTools, false);
  assert.deepEqual(restored.autoApproveToolScopes, []);
  assert.equal(restored.preferSubagents, true);
  assert.equal(restored.webSearchEnabled, true);
  assert.equal(restored.conversationTurns.length, 1);
  assert.ok(!JSON.stringify(restored.agentMessages).includes("SECRET_FUTURE"));

  // Verify next-turn providerHistory & priorPlanConversationMessages see ONLY turn-1
  const nextTurnId = "turn-next";
  const nextState = {
    ...restored,
    conversationTurns: [
      ...restored.conversationTurns,
      {
        id: nextTurnId,
        userPrompt: "Continue from turn 1",
        title: "Continue",
        mode: "edit",
        status: "executing",
        summary: "",
        blockIds: [],
        collapsed: false,
        createdAt: 70_000,
      },
    ],
  };
  const live = { messages: [] };
  const history = providerHistory(live, {
    get: () => nextState,
    context: {
      turnId: nextTurnId,
      runWorkspace: scopeKey,
      requiredCapabilities: ["read_file"],
    },
  });
  const historyText = JSON.stringify(history.messages);
  assert.ok(historyText.includes("First question"));
  assert.ok(historyText.includes("First answer"));
  assert.ok(!historyText.includes("SECRET_FUTURE"));

  const planHistory = priorPlanConversationMessages(nextState, nextTurnId);
  const planHistoryText = JSON.stringify(planHistory);
  assert.ok(planHistoryText.includes("First question"));
  assert.ok(!planHistoryText.includes("SECRET_FUTURE"));
});

test("running, queued, paused, and empty session edge cases are handled safely", () => {
  const scopeKey = "/tmp/edge-ws";
  const doneTurn = makeCompletedTurn("t-done", "Done Q", "Done A", [1, 2], 100);
  const runningTurn = {
    id: "t-run",
    userPrompt: "Still running",
    title: "Running",
    mode: "edit",
    status: "executing",
    summary: "",
    blockIds: [3, 4],
    collapsed: false,
    createdAt: 200,
  };
  const queuedTurn = {
    id: "t-queue",
    userPrompt: "Queued prompt",
    title: "Queued",
    mode: "edit",
    status: "done",
    summary: "",
    blockIds: [5],
    collapsed: false,
    createdAt: 300,
  };
  const approvalTurn = {
    id: "t-approval",
    userPrompt: "Plan awaiting approval",
    title: "Approval",
    mode: "plan",
    status: "awaiting_approval",
    summary: "",
    blockIds: [6],
    collapsed: false,
    createdAt: 400,
  };
  const sourceSession = {
    id: 200,
    title: "Busy Session",
    messages: [
      { id: 1, turnId: "t-done", type: "user", content: "Done Q" },
      { id: 2, turnId: "t-done", type: "agent", content: "Done A", visibility: "assistant_final" },
      { id: 3, turnId: "t-run", type: "user", content: "Still running" },
      { id: 4, turnId: "t-run", type: "agent", content: "Partial...", streaming: true },
      { id: 5, turnId: "t-queue", type: "user", content: "Queued prompt" },
      { id: 6, turnId: "t-approval", type: "user", content: "Plan awaiting approval" },
    ],
    runtimeSnapshot: {
      conversationTurns: [doneTurn, runningTurn, queuedTurn, approvalTurn],
      taskFlow: [
        { id: 1, turnId: "t-done", type: "user", content: "Done Q" },
        { id: 2, turnId: "t-done", type: "agent", content: "Done A", visibility: "assistant_final" },
        { id: 3, turnId: "t-run", type: "user", content: "Still running" },
        { id: 4, turnId: "t-run", type: "agent", content: "Partial...", streaming: true },
        { id: 5, turnId: "t-queue", type: "user", content: "Queued prompt" },
        { id: 6, turnId: "t-approval", type: "user", content: "Plan awaiting approval" },
      ],
      isGenerating: true,
      agentStatus: "running",
      currentTurnId: "t-run",
      activeActionRequest: { kind: "plan_review", status: "pending", turnId: "t-approval", requestId: "req-plan-1" },
      workspaceTurnQueue: {
        entries: [{ status: "queued", turnId: "t-queue" }],
      },
    },
  };

  assert.equal(hasForkableCompletedTurn(sourceSession, sourceSession.runtimeSnapshot), true);
  assert.equal(isForkableCompletedTurn(queuedTurn, { queuedTurnIds: new Set(["t-queue"]) }), false);
  assert.equal(isForkableCompletedTurn(approvalTurn, { pendingActionTurnIds: new Set(["t-approval"]) }), false);

  const wholeFork = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession,
    sourceTitle: sourceSession.title,
    sourceRuntime: sourceSession.runtimeSnapshot,
    existingSessions: [sourceSession],
    language: "zh",
    sessionRecordingEnabled: false,
    nowMs: 500,
  });
  assert.equal(wholeFork.ok, true);
  assert.equal(wholeFork.keptTurnCount, 1);
  assert.equal(wholeFork.sourceTurnNumber, 1);
  assert.equal(wholeFork.session.forkedFrom.sourceTurnId, "t-done");
  assert.equal(wholeFork.session.recordingDisabled, true);
  assert.equal(wholeFork.session.runtimeSnapshot.conversationTurns[0].id, "t-done");
  assert.ok(!JSON.stringify(wholeFork.session).includes("Still running"));
  assert.ok(!JSON.stringify(wholeFork.session).includes("Queued prompt"));
  assert.ok(!JSON.stringify(wholeFork.session).includes("Plan awaiting approval"));

  const targetApproval = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession,
    sourceTitle: sourceSession.title,
    sourceRuntime: sourceSession.runtimeSnapshot,
    existingSessions: [sourceSession],
    language: "zh",
    sessionRecordingEnabled: false,
    targetTurnId: "t-approval",
  });
  assert.deepEqual(targetApproval, { ok: false, reason: "target_turn_not_completed" });

  const targetRunning = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession,
    sourceTitle: sourceSession.title,
    sourceRuntime: sourceSession.runtimeSnapshot,
    existingSessions: [sourceSession],
    language: "zh",
    sessionRecordingEnabled: false,
    targetTurnId: "t-run",
  });
  assert.deepEqual(targetRunning, { ok: false, reason: "target_turn_not_completed" });

  const emptySession = { id: 201, title: "Empty", storageStatus: "temporary", messages: [], runtimeSnapshot: { conversationTurns: [], taskFlow: [] } };
  assert.equal(hasForkableCompletedTurn(emptySession, emptySession.runtimeSnapshot), false);
  const emptyFork = buildForkedSessionSnapshot({
    scopeKey,
    sourceSession: emptySession,
    sourceTitle: "Empty",
    existingSessions: [emptySession],
    language: "zh",
    sessionRecordingEnabled: true,
  });
  assert.deepEqual(emptyFork, { ok: false, reason: "no_completed_turns" });
});

test("fork title deduplication, numbering, and manual title protection work for zh and en", () => {
  assert.equal(buildForkSessionTitle("Alpha", ["Alpha"], "zh"), "Alpha (分支)");
  assert.equal(buildForkSessionTitle("Alpha", ["Alpha", "Alpha (分支)"], "zh"), "Alpha (分支 2)");
  assert.equal(buildForkSessionTitle("Alpha (分支)", ["Alpha", "Alpha (分支)"], "zh"), "Alpha (分支 2)");
  assert.equal(buildForkSessionTitle("Alpha (分支 2)", ["Alpha", "Alpha (分支)", "Alpha (分支 2)"], "zh"), "Alpha (分支 3)");
  assert.equal(buildForkSessionTitle("Alpha", ["Alpha"], "en"), "Alpha (Fork)");
  assert.equal(buildForkSessionTitle("Alpha (Fork)", ["Alpha", "Alpha (Fork)"], "en"), "Alpha (Fork 2)");

  assert.equal(normalizeManualSessionTitle("  Hello\n  World  "), "Hello World");
  assert.equal(normalizeManualSessionTitle("   \n\t "), null);

  const manualSession = { title: "Alpha (分支)", titleSource: "manual", messages: [{ id: 1 }] };
  assert.equal(shouldSeedSessionTitle(manualSession), false);
  assert.equal(canUpdateSeedSessionTitle({ session: manualSession, seededTitle: "New Auto Title" }), false);
});

test("metadata-only rename merge preserves transcript, epoch, fork lineage, and updatedAtMs", () => {
  const existing = {
    id: 500,
    planLifecycleEpoch: "epoch-keep",
    forkedFrom: { sourceSessionId: 400, sourceTitle: "Origin", forkedAt: 1000 },
    title: "Old Title",
    titleSource: "semantic",
    updatedAt: "2026-12-01T00:00:00.000Z",
    updatedAtMs: 1_796_000_000_000,
    modelConfig: { provider: "openai", endpoint: "http://x", model: "m", activeProfile: "local" },
    messages: [{ id: 1, turnId: "t1", type: "user", content: "Keep me" }],
    runtimeSnapshot: {
      conversationTurns: [{ id: "t1", userPrompt: "Keep me", title: "Keep" }],
      taskFlow: [{ id: 1, turnId: "t1", type: "user", content: "Keep me" }],
    },
  };
  const incomingRename = {
    id: 500,
    title: "Renamed Manually",
    titleSource: "manual",
    forkedFrom: undefined,
    planLifecycleEpoch: undefined,
    updatedAtMs: 1_796_000_000_000,
  };
  const merged = prepareProjectSessionSnapshotForSave(incomingRename, existing, "/tmp/ws");
  assert.equal(merged.title, "Renamed Manually");
  assert.equal(merged.titleSource, "manual");
  assert.equal(merged.planLifecycleEpoch, "epoch-keep");
  assert.deepEqual(merged.forkedFrom, existing.forkedFrom);
  assert.deepEqual(merged.modelConfig, existing.modelConfig);
  assert.equal(merged.updatedAtMs, 1_796_000_000_000);
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.runtimeSnapshot.conversationTurns.length, 1);
});
