import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ];
      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  prepareSubmitTurnDraft,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/store/submitTurnDraft.ts"),
);
const checkpointRuntime = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/turnRuntimeCheckpoint.ts"),
);
const canonicalRuntime = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/turnRuntimeContract.ts"),
);

function admittedCheckpoint(turnId, signals) {
  let canonical = canonicalRuntime.createCanonicalTurnRuntime({
    turn: {
      workspaceKey: "/tmp/project",
      sessionKey: "/tmp/project:7",
      sessionEpoch: "epoch-7",
      clientSubmissionId: `submission-${turnId}`,
      turnId,
    },
    strategy: "plan",
    admittedAt: 10,
  });
  const started = canonicalRuntime.reduceCanonicalTurnRuntime(canonical, {
    schemaVersion: canonicalRuntime.TURN_RUNTIME_CONTRACT_SCHEMA_VERSION,
    type: "run.started",
    sequence: canonical.nextSequence,
    at: 11,
    run: {
      sessionKey: "/tmp/project:7",
      sessionEpoch: "epoch-7",
      turnId,
      runId: "run-parent",
      parentRunId: null,
      attemptId: "run-parent",
    },
    phase: "planning",
  });
  assert.equal(started.disposition, "applied");
  canonical = started.state;
  return checkpointRuntime.createTurnRuntimeCheckpoint({
    canonical,
    admittedUserContext: signals,
    updatedAt: 11,
  });
}

function conversationTurn(overrides = {}) {
  return {
    id: "turn-existing",
    userPrompt: "Fix camera shake",
    title: "Existing Camera Fix",
    mode: "edit",
    status: "executing",
    summary: "",
    blockIds: [],
    collapsed: false,
    createdAt: 1,
    ...overrides,
  };
}

function baseInput(overrides = {}) {
  return {
    sessionGet: () => ({
      _nextTaskId: () => 100,
      sessionsByWorkspace: {
        "/tmp/project": [
          {
            id: 7,
            title: "New Conversation",
            titleSource: "default",
            messages: [],
          },
        ],
      },
    }),
    conversationTurns: [conversationTurn()],
    text: "Fix the player camera shake",
    images: [],
    mentionSnapshot: [],
    attachedFilesSnapshot: [],
    runWorkspace: "/tmp/project",
    preferredLanguage: "en",
    effectiveRunIntent: "execute",
    isMainDebugShortcut: false,
    reuseCurrentTurn: false,
    reusableTurnId: null,
    ensuredSessionId: 7,
    sessionScopeKey: "/tmp/project",
    createTurnId: () => "turn-created",
    ...overrides,
  };
}

test("submit turn draft builds deterministic new turn context and title seed", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    mentionSnapshot: ["/tmp/project/src/App.tsx"],
    attachedFilesSnapshot: ["/tmp/project/docs/notes.md"],
    images: ["data:image/png;base64,abc"],
  }));

  assert.equal(draft.nextTaskId(), 100);
  assert.equal(draft.turnId, "turn-created");
  assert.equal(draft.uiDisplayTurnId, "turn-created");
  assert.equal(draft.currentImages.length, 1);
  assert.deepEqual(draft.turnInputContextSignals.mentionedFilePaths, ["/tmp/project/src/App.tsx"]);
  assert.deepEqual(draft.turnInputContextSignals.attachedFilePaths, ["/tmp/project/docs/notes.md"]);
  assert.deepEqual(draft.userContextItems.map((item) => item.kind), [
    "mention",
    "attachment",
    "image",
  ]);
  assert.equal(draft.titleDecision.shouldSeedSessionTitleForTurn, true);
  assert.equal(draft.titleDecision.seededSessionTitleCandidate, draft.titleDecision.turnTitle);
});

test("captured subagent preference wins over later mutable Session state", () => {
  const capturedPreferred = prepareSubmitTurnDraft(baseInput({
    preferSubagents: false,
    subagentPreference: "preferred",
  }));
  const capturedUnspecified = prepareSubmitTurnDraft(baseInput({
    preferSubagents: true,
    subagentPreference: "unspecified",
  }));

  assert.equal(capturedPreferred.turnInputContextSignals.subagentPreference, "preferred");
  assert.equal(capturedUnspecified.turnInputContextSignals.subagentPreference, "unspecified");
  assert.equal(capturedPreferred.turnInputContextSignals.subagentRequirement, "optional");
});

test("submit admission distinguishes explicit subagent requirements from the Composer preference", () => {
  const required = prepareSubmitTurnDraft(baseInput({
    text: "请使用一个子智能体独立检查测试策略。",
    preferSubagents: false,
  }));
  const preferredOnly = prepareSubmitTurnDraft(baseInput({
    text: "检查测试策略",
    preferSubagents: true,
  }));

  assert.equal(required.turnInputContextSignals.subagentPreference, "preferred");
  assert.equal(required.turnInputContextSignals.subagentRequirement, "required");
  assert.equal(preferredOnly.turnInputContextSignals.subagentPreference, "preferred");
  assert.equal(preferredOnly.turnInputContextSignals.subagentRequirement, "optional");
});

test("submit admission preserves the user's multi-Agent imperative", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    text: "过程中也使用多Agent功能看看MAIN的多Agent是否合理并运行正常",
    preferSubagents: false,
  }));

  assert.equal(draft.turnInputContextSignals.subagentPreference, "preferred");
  assert.equal(draft.turnInputContextSignals.subagentRequirement, "required");
});

test("submit turn draft preserves typed diagnosis outcome authority", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    diagnosisRequirement: "required",
  }));
  assert.equal(draft.turnInputContextSignals.diagnosisRequirement, "required");
});

test("raw user prohibition overrides a captured preferred subagent preference", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    text: "检查启动和菜单模块，但本轮不要使用子智能体。",
    preferSubagents: true,
    subagentPreference: "preferred",
  }));

  assert.equal(draft.turnInputContextSignals.subagentPreference, "forbidden");
  assert.equal(draft.turnInputContextSignals.subagentRequirement, "optional");
});

test("permissive user wording does not downgrade the captured Composer collaboration switch", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    text: "找到这些问题的根本原因并修复，可以启动子智能体协作。",
    preferSubagents: true,
    subagentPreference: "preferred",
  }));

  assert.equal(draft.turnInputContextSignals.subagentPreference, "preferred");
  assert.equal(draft.turnInputContextSignals.subagentRequirement, "optional");
});

test("an active session batch isolates the coordinator from the toggle, raw text and prior plan preferences", () => {
  const turn = conversationTurn({ blockIds: [41], collaboration: { state: "active", assignments: [] } });
  const checkpoint = admittedCheckpoint(turn.id, {
    imageParts: 0, mentionedFilePaths: ["theme.ts"], attachedFilePaths: [],
    subagentPreference: "preferred", subagentRequirement: "required",
  });
  for (const reuseCurrentTurn of [false, true]) {
    const draft = prepareSubmitTurnDraft(baseInput({
      text: "请使用子智能体给设置页增加多套配色。",
      conversationTurns: [turn], turnIdOverride: turn.id, reuseCurrentTurn, reusableTurnId: turn.id,
      adoptExistingTurn: !reuseCurrentTurn, admittedUserBlockId: 41,
      subagentPreference: "preferred", runSessionKey: "/tmp/project:7",
      sessionGet: () => ({ ...baseInput().sessionGet(),
        turnRuntimeCheckpoints: reuseCurrentTurn ? { [turn.id]: checkpoint } : {} }),
    }));
    assert.equal(draft.turnId, turn.id);
    assert.equal(draft.turnInputContextSignals.subagentPreference, "unspecified");
    assert.equal(draft.turnInputContextSignals.subagentRequirement, "optional");
    if (reuseCurrentTurn) assert.deepEqual(draft.turnInputContextSignals.mentionedFilePaths, ["theme.ts"]);
  }
  assert.equal(checkpoint.input.admittedUserContext.subagentRequirement, "required");
  const next = prepareSubmitTurnDraft(baseInput({ conversationTurns: [turn], preferSubagents: true }));
  assert.equal(next.turnInputContextSignals.subagentPreference, "preferred");
});

test("submit turn draft reuses existing turn title and UI parent", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    reuseCurrentTurn: true,
    reusableTurnId: "turn-existing",
    uiParentTurnId: "turn-parent",
    optionTurnTitle: "Ignored option title",
  }));

  assert.equal(draft.turnId, "turn-existing");
  assert.equal(draft.uiDisplayTurnId, "turn-parent");
  assert.equal(draft.existingTurn?.id, "turn-existing");
  assert.equal(draft.titleDecision.turnTitle, "Existing Camera Fix");
});

test("same-Turn recovery draft inherits first admission metadata without reattaching image bytes", () => {
  const checkpoint = admittedCheckpoint("turn-existing", {
    imageParts: 1,
    mentionedFilePaths: ["src/App.tsx"],
    attachedFilePaths: ["notes/incident.md"],
    subagentPreference: "preferred",
    subagentRequirement: "required",
    diagnosisRequirement: "required",
  });
  const sessionGet = () => ({
    _nextTaskId: () => 100,
    sessionsByWorkspace: {
      "/tmp/project": [{
        id: 7,
        title: "New Conversation",
        titleSource: "default",
        messages: [],
      }],
    },
    turnRuntimeCheckpoints: { "turn-existing": checkpoint },
  });
  const childDraft = prepareSubmitTurnDraft(baseInput({
    sessionGet,
    text: "请在新的恢复上下文中继续执行已批准计划。",
    images: [],
    mentionSnapshot: [],
    attachedFilesSnapshot: [],
    runSessionKey: "/tmp/project:7",
    reuseCurrentTurn: true,
    reusableTurnId: "turn-existing",
  }));

  assert.deepEqual(childDraft.currentImages, [], "child Run must not duplicate the data URL");
  assert.deepEqual(childDraft.turnInputContextSignals, checkpoint.input.admittedUserContext);

  const newTurnDraft = prepareSubmitTurnDraft(baseInput({
    sessionGet,
    runSessionKey: "/tmp/project:7",
    reuseCurrentTurn: false,
    reusableTurnId: null,
  }));
  assert.equal(newTurnDraft.turnId, "turn-created");
  assert.equal(newTurnDraft.turnInputContextSignals.imageParts, 0);
  assert.deepEqual(newTurnDraft.turnInputContextSignals.mentionedFilePaths, []);
});

test("a rejected reuse override cannot create a duplicate logical Turn id", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    reuseCurrentTurn: false,
    reusableTurnId: null,
    turnIdOverride: "turn-existing",
  }));

  assert.equal(draft.turnId, "turn-created");
  assert.equal(draft.existingTurn, null);
});

test("a preallocated fresh Turn id remains valid for a new continuation", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    reuseCurrentTurn: false,
    reusableTurnId: null,
    turnIdOverride: "turn-preallocated",
  }));

  assert.equal(draft.turnId, "turn-preallocated");
});

test("durable admission adopts the exact open Turn and linked user block", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    conversationTurns: [conversationTurn({
      id: "turn-admitted",
      status: "awaiting_input",
      blockIds: [41],
    })],
    adoptExistingTurn: true,
    admittedUserBlockId: 41,
    turnIdOverride: "turn-admitted",
    createTurnId: () => {
      throw new Error("adoption must not allocate another Turn id");
    },
  }));

  assert.deepEqual(draft.adoptionDecision, {
    kind: "adopted",
    turnId: "turn-admitted",
    userBlockId: 41,
  });
  assert.equal(draft.turnId, "turn-admitted");
  assert.equal(draft.existingTurn?.id, "turn-admitted");
});

test("durable admission replaces its provisional title with an exact intent title", () => {
  const draft = prepareSubmitTurnDraft(baseInput({
    conversationTurns: [conversationTurn({
      id: "turn-admitted-debug",
      title: "/MDEBUG Terminal output is missing",
      status: "planning",
      blockIds: [43],
    })],
    text: "[MDEBUG: USER FEEDBACK SELF-REPAIR]",
    effectiveRunIntent: "plan",
    isMainDebugShortcut: true,
    optionTurnTitle: "MDEBUG：用户反馈自修复",
    adoptExistingTurn: true,
    admittedUserBlockId: 43,
    turnIdOverride: "turn-admitted-debug",
  }));

  assert.equal(draft.adoptionDecision.kind, "adopted");
  assert.equal(draft.titleDecision.turnTitle, "MDEBUG：用户反馈自修复");
});

test("durable admission deterministically rejects missing and closed Turns", () => {
  const missing = prepareSubmitTurnDraft(baseInput({
    adoptExistingTurn: true,
    admittedUserBlockId: 41,
    turnIdOverride: "turn-missing",
  }));
  assert.deepEqual(missing.adoptionDecision, {
    kind: "rejected",
    reason: "turn_not_found",
    turnId: "turn-missing",
    userBlockId: 41,
  });
  assert.equal(missing.existingTurn, null);

  const closed = prepareSubmitTurnDraft(baseInput({
    conversationTurns: [conversationTurn({
      id: "turn-closed",
      status: "done",
      blockIds: [42],
    })],
    adoptExistingTurn: true,
    admittedUserBlockId: 42,
    turnIdOverride: "turn-closed",
  }));
  assert.deepEqual(closed.adoptionDecision, {
    kind: "rejected",
    reason: "turn_closed",
    turnId: "turn-closed",
    userBlockId: 42,
  });
  assert.equal(closed.existingTurn, null);
});
