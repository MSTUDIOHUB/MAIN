import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const root = process.cwd();

function createMockableTsLoader({ tauriInvoke = async () => null, moduleByPath = {} } = {}) {
  const cache = new Map();
  const load = (sourcePath) => {
    const filename = path.resolve(sourcePath);
    if (Object.hasOwn(moduleByPath, filename)) return moduleByPath[filename];
    if (cache.has(filename)) return cache.get(filename);
    const mod = { exports: {} };
    cache.set(filename, mod.exports);
    const localRequire = createRequire(filename);
    const runtimeRequire = (specifier) => {
      if (specifier.startsWith("@tauri-apps/")) {
        return {
          invoke: (...args) => tauriInvoke(...args),
          isTauri: () => false,
          listen: async () => () => {},
          open: async () => null,
          relaunch: async () => {},
          exit: async () => {},
          check: async () => null,
        };
      }
      if (specifier.startsWith(".")) {
        const base = path.resolve(path.dirname(filename), specifier);
        for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
          const resolved = path.resolve(candidate);
          if (Object.hasOwn(moduleByPath, resolved)) return moduleByPath[resolved];
          if (/\.tsx?$/.test(resolved) && fs.existsSync(resolved)) return load(resolved);
        }
      }
      return localRequire(specifier);
    };
    const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    new Function("exports", "module", "require", compiled)(mod.exports, mod, runtimeRequire);
    return mod.exports;
  };
  return load;
}

const loadTs = createMockableTsLoader();

const workspaceReadPolicy = loadTs(path.join(root, "src/lib/runtime-v2/workspaceReadPolicy.ts"));
const contracts = loadTs(path.join(root, "src/lib/runtime-v2/contracts.ts"));
const checkpoint = loadTs(path.join(root, "src/lib/runtime-v2/checkpoint.ts"));
const completionRequirement = loadTs(path.join(root, "src/lib/runtime-v2/completionRequirement.ts"));
const completion = loadTs(path.join(root, "src/lib/runtime-v2/completion.ts"));
const reducer = loadTs(path.join(root, "src/lib/runtime-v2/reducer.ts"));
const mainSelfControl = loadTs(path.join(root, "src/lib/mainSelfControl.ts"));
const sessionTypes = loadTs(path.join(root, "src/lib/sessionTypes.ts"));
const toolSearch = loadTs(path.join(root, "src/lib/toolSearch.ts"));
const authContext = loadTs(path.join(root, "src/store/runtimeV2/executionAuthorizationContext.ts"));
const executionAuth = loadTs(path.join(root, "src/store/runtimeV2/executionAuthorization.ts"));
const executionProviderTools = loadTs(path.join(root, "src/store/runtimeV2/executionProviderTools.ts"));
const executionToolOutcome = loadTs(path.join(root, "src/store/runtimeV2/executionToolOutcome.ts"));
const submitRuntimeFacade = loadTs(path.join(root, "src/store/submitRuntimeFacade.ts"));

function makeCheckpointAggregate({
  workspace = "/repo",
  sessionId = 1,
  sessionKey = sessionTypes.resolveSessionRuntimeKey(workspace, sessionId),
  turnId = "turn-1",
  strategy = "execute",
  objectiveText = "Do work",
  capabilityRestrictions,
  events = [],
} = {}) {
  const schemaVersion = contracts.RUNTIME_V2_EVENT_SCHEMA_VERSION;
  const turn = { workspaceKey: sessionTypes.resolveSessionWorkspaceKey(workspace), sessionKey, sessionEpoch: "epoch-1", clientSubmissionId: "sub-1", turnId };
  const run = { sessionKey, sessionEpoch: "epoch-1", turnId, runId: "run-1", parentRunId: null, attemptId: "attempt-1" };
  let aggregate = reducer.transition(null, {
    schemaVersion,
    sequence: 0,
    eventId: "ev-0",
    at: 1,
    type: "turn.admitted",
    turn,
    strategy,
    objective: objectiveText,
    capabilityRestrictions,
    completionRequirement: strategy === "execute" ? completionRequirement.requestedRuntimeV2SelfControlOperation(objectiveText) : undefined,
    constraints: [],
    acceptanceCriteria: [],
  });
  aggregate = reducer.transition(aggregate, {
    schemaVersion,
    sequence: 1,
    eventId: "ev-1",
    at: 2,
    type: "run.started",
    run,
    phase: strategy === "analyze" ? "observing" : "acting",
  });
  for (let i = 0; i < events.length; i += 1) {
    aggregate = reducer.transition(aggregate, {
      schemaVersion,
      sequence: aggregate.nextSequence,
      eventId: `ev-${aggregate.nextSequence}`,
      at: 3 + i,
      ...events[i],
    });
  }
  return aggregate;
}

function makePorts({
  state = {},
  workspace = "/repo",
  sessionId = 1,
  sessionKey = sessionTypes.resolveSessionRuntimeKey(workspace, sessionId),
  turnId = "turn-1",
  strategy = "execute",
  objectiveText = "Fix bug",
  capabilityRestrictions,
  events = [],
} = {}) {
  const aggregate = makeCheckpointAggregate({ workspace, sessionId, sessionKey, turnId, strategy, objectiveText, capabilityRestrictions, events });
  const cp = checkpoint.createRuntimeV2Checkpoint({
    revision: aggregate.nextSequence,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const fullState = {
    config: { activeProfile: "cloud", language: "en", toolPermissionPolicy: "auto", sessionRecordingEnabled: false },
    mcpServers: [],
    mcpDiscoveredTools: [],
    mcpToolServerMap: {},
    approvedLocalFileReadPaths: [],
    approvedShellPermissionRules: [],
    autoApproveTools: true,
    autoApproveToolScopes: ["workspace_write", "shell", "local_file_read", "external_write", "browser_control", "mcp_action"],
    currentTurnExecutionConsent: { turnId, granted: true },
    ...state,
    runtimeV2Checkpoints: {
      [turnId]: cp,
    },
  };
  return {
    get: () => fullState,
    set: () => {},
    context: {
      turnId,
      uiDisplayTurnId: turnId,
      runWorkspace: workspace,
      runSessionKey: sessionKey,
      runSessionEpoch: "epoch-1",
      runSessionId: sessionId,
      runScopeKey: sessionTypes.resolveSessionWorkspaceKey(workspace),
      phaseLanguage: "en",
      effectiveRunIntent: strategy === "analyze" ? "analyze" : "execute",
      runtimeRunIntent: strategy === "analyze" ? "analyze" : "execute",
      skillCatalog: null,
      workspaceMcpSnapshot: null,
      abortCtrl: new AbortController(),
    },
    live: {
      messages: [],
      childRuns: new Map(),
      childAbortControllers: new Map(),
      childWriteScopes: new Map(),
      authorization: null,
    },
    nextId: (scope) => `${scope}-1`,
    now: () => Date.now(),
    logStoreEvent: () => {},
  };
}

test("1. self-control tools stay deferred until explicitly named or found with tool_search", () => {
  assert.ok(toolSearch.CORE_DEFAULT_TOOL_NAMES.size > 0);
  for (const name of toolSearch.CORE_DEFAULT_TOOL_NAMES) {
    assert.equal(workspaceReadPolicy.isMainSelfControlToolName(name), false);
  }

  // Unrelated coding prompt in execute & analyze keeps ALL 8 self-control tools hidden.
  for (const [strategy, objective] of [
    ["execute", "Fix the login null check in src/auth.ts and run tests"],
    ["analyze", "Explain how src/auth.ts validates JWT tokens"],
  ]) {
    const key = sessionTypes.resolveSessionRuntimeKey("/repo", strategy === "execute" ? 11 : 12);
    toolSearch.clearUnlockedToolsForSession(key);
    const ports = makePorts({ sessionKey: key, strategy, objectiveText: objective });
    const auth = authContext.createRuntimeV2ExecutionAuthorization(ports.get(), null, undefined, "/repo");
    const command = {
      kind: "request_model",
      idempotencyKey: `req-${strategy}`,
      phase: strategy === "analyze" ? "observing" : "acting",
      run: { sessionKey: key, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" },
      payload: { mode: strategy },
    };
    const promptAvailable = authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, objective, key);
    const visible = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
      ports,
      command,
      available: promptAvailable,
      capabilityRegistry: auth.capabilityRegistry,
    });
    assert.deepEqual(
      visible.map((t) => t.function.name).filter((n) => workspaceReadPolicy.isMainSelfControlToolName(n)),
      [],
      `${strategy} coding prompt must expose zero self-control tools`,
    );
    toolSearch.clearUnlockedToolsForSession(key);
  }

  // Free-form phrasing does not permanently unlock session-scoped tools.
  const skillKey = sessionTypes.resolveSessionRuntimeKey("/repo", 13);
  toolSearch.clearUnlockedToolsForSession(skillKey);
  const skillPrompt = "帮我创建一个 code-review skill 用于 PR 审查";
  const skillPorts = makePorts({ sessionKey: skillKey, strategy: "execute", objectiveText: skillPrompt });
  const skillAuth = authContext.createRuntimeV2ExecutionAuthorization(skillPorts.get(), null, undefined, "/repo");
  const skillTools = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
    ports: skillPorts,
    command: { kind: "request_model", idempotencyKey: "req-skill", phase: "acting", run: { sessionKey: skillKey, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" }, payload: { mode: "execute" } },
    available: authContext.runtimeV2ProviderToolDefinitionsForPrompt(skillAuth, skillPrompt, skillKey),
    capabilityRegistry: skillAuth.capabilityRegistry,
  }).map((t) => t.function.name);
  assert.ok(skillTools.includes("tool_search"));
  assert.ok(!skillTools.includes("create_skill"));
  assert.equal(skillTools.includes("create_workspace_session"), false);
  toolSearch.clearUnlockedToolsForSession(skillKey);

  // A deliberate search can expose read tools in Analyze, never writes.
  const summaryKey = sessionTypes.resolveSessionRuntimeKey("/repo", 14);
  toolSearch.clearUnlockedToolsForSession(summaryKey);
  const summaryPrompt = "总结当前工作区所有历史对话的修改要点";
  const summaryPorts = makePorts({ sessionKey: summaryKey, strategy: "analyze", objectiveText: summaryPrompt });
  const summaryAuth = authContext.createRuntimeV2ExecutionAuthorization(summaryPorts.get(), null, undefined, "/repo");
  toolSearch.executeToolSearch({ query: "session", limit: 20 }, { sessionKey: summaryKey, toolCatalog: summaryAuth.toolCatalog });
  const summaryTools = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
    ports: summaryPorts,
    command: { kind: "request_model", idempotencyKey: "req-sum", phase: "observing", run: { sessionKey: summaryKey, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" }, payload: { mode: "analyze" } },
    available: authContext.runtimeV2ProviderToolDefinitionsForPrompt(summaryAuth, summaryPrompt, summaryKey),
    capabilityRegistry: summaryAuth.capabilityRegistry,
  }).map((t) => t.function.name);
  assert.ok(summaryTools.includes("list_workspace_sessions"));
  assert.ok(summaryTools.includes("read_workspace_session"));
  assert.ok(summaryTools.includes("search_workspace_sessions"));
  assert.equal(summaryTools.includes("create_workspace_session"), false);
  assert.equal(summaryTools.includes("create_skill"), false);
  toolSearch.clearUnlockedToolsForSession(summaryKey);

  // tool_search manually unlocks self-control tools on demand.
  const searchKey = sessionTypes.resolveSessionRuntimeKey("/repo", 15);
  toolSearch.clearUnlockedToolsForSession(searchKey);
  const fullAuth = authContext.createRuntimeV2ExecutionAuthorization(makePorts({ sessionKey: searchKey }).get(), null, undefined, "/repo");
  const searched = JSON.parse(toolSearch.executeToolSearch({ query: "skill session", limit: 20 }, {
    sessionKey: searchKey,
    toolCatalog: fullAuth.toolCatalog,
    availableToolNames: new Set(fullAuth.toolDefinitions.map((d) => d.function.name)),
  }));
  assert.ok(searched.newlyUnlocked.includes("create_skill"));
  assert.ok(searched.newlyUnlocked.includes("list_workspace_sessions"));
  assert.ok(toolSearch.getUnlockedToolsForSession(searchKey).has("create_skill"));
  assert.ok(toolSearch.getUnlockedToolsForSession(searchKey).has("list_workspace_sessions"));
  toolSearch.clearUnlockedToolsForSession(searchKey);
});

test("global Skill storage has no workspace write, and still requires exact approval", async () => {
  const ports = makePorts({ objectiveText: "create_skill", capabilityRestrictions: ["workspace_write"] });
  const definition = authContext.runtimeV2ParentTools(ports, "create_skill").find(t => t.function.name === "create_skill");
  assert.deepEqual(definition.function.parameters.properties.scope.enum, ["global"]);
  assert.ok(definition.function.parameters.required.includes("scope"));
  const args = { name: "review", description: "Test", content: "Review." };
  for (const scope of [undefined, "workspace", "GLOBAL", "invalid"]) {
    const decision = await executionAuth.authorizeToolForCurrentTurn(ports, "create_skill", { ...args, scope });
    assert.equal(decision.allowed, false);
    assert.ok(!decision.approvalRequired);
    assert.match(decision.reason, /TURN_CAPABILITY_RESTRICTED: workspace_write/);
  }
  const global = await executionAuth.authorizeToolForCurrentTurn(ports, "create_skill", { ...args, scope: "global" });
  assert.equal(global.allowed, false);
  assert.equal(global.approvalRequired, true);
  const blocked = makePorts({ capabilityRestrictions: ["workspace_write", "external_interaction"] });
  assert.equal(authContext.runtimeV2ToolVisibleToProvider(blocked, "create_skill"), false);
  const denied = await executionAuth.authorizeToolForCurrentTurn(blocked, "create_skill", { ...args, scope: "global" });
  assert.match(denied.reason, /TURN_CAPABILITY_RESTRICTED: external_interaction/);
  assert.equal(authContext.runtimeV2ToolCapabilityRestriction(ports, "run_command", { ...args, scope: "global" }), "workspace_write");
});

test("2. create_skill always requires per-call approval, validates inputs, writes SKILL.md and loads via loadSkillCatalog", async () => {
  // Always requires manual human approval even when autoApproveTools === true.
  const approvalPorts = makePorts({ objectiveText: "Create a skill" });
  const authResult = await executionAuth.authorizeToolForCurrentTurn(approvalPorts, "create_skill", {
    name: "pr-review",
    description: "Check PR diffs for regressions",
    content: "## Steps\n1. Inspect diff.",
  });
  assert.equal(authResult.allowed, false);
  assert.equal(authResult.approvalRequired, true);
  assert.equal(authResult.approvalRequiredCapability, "external_interaction");

  // Validation rejects traversal, .system, empty content, and oversized payloads.
  assert.equal(mainSelfControl.buildManagedSkillMarkdown({ name: "../bad", description: "d", content: "c" }).errorCode, "INVALID_SKILL_NAME");
  assert.equal(mainSelfControl.buildManagedSkillMarkdown({ name: ".system/foo", description: "d", content: "c" }).errorCode, "INVALID_SKILL_NAME");
  assert.equal(mainSelfControl.buildManagedSkillMarkdown({ name: "good-skill", description: "d", content: "   " }).errorCode, "INVALID_SKILL_CONTENT");
  assert.equal(
    mainSelfControl.buildManagedSkillMarkdown({
      name: "huge",
      description: "d",
      content: "x".repeat(mainSelfControl.MAX_SELF_CREATED_SKILL_CHARS + 1),
    }).errorCode,
    "SKILL_CONTENT_TOO_LARGE",
  );
  const manualBuilt = mainSelfControl.buildManagedSkillMarkdown({
    name: "PR Checklist",
    description: "Review checklists",
    content: "# Checklist\n- Verify tests",
    manualOnly: true,
    triggers: ["review"],
  });
  assert.equal(manualBuilt.ok, true);
  assert.equal(manualBuilt.relativePath, ".agents/skills/pr-checklist/SKILL.md");
  assert.match(manualBuilt.markdown, /disable-model-invocation:\s*true/);

  // Real executionMainSelfControl + real agentSkills loadSkillCatalog backed by in-memory IPC filesystem.
  const files = new Map();
  const mockIpc = {
    async readFile(relPath, ws) {
      const key = `${ws}:${relPath}`;
      if (!files.has(key)) throw new Error("ENOENT");
      return files.get(key);
    },
    async writeFile(relPath, content, ws) {
      files.set(`${ws}:${relPath}`, content);
    },
    async discoverPersonalAgentSkills(ws) {
      const prefix = `${ws}:`;
      const out = [];
      for (const [key, content] of files.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rel = key.slice(prefix.length);
        const entryPath = `${ws}/${rel}`;
        const basePath = entryPath.slice(0, entryPath.lastIndexOf("/"));
        out.push({
          entryPath,
          basePath,
          content,
          openaiYaml: null,
          supportingFiles: [],
          platformSource: "codex",
          scope: rel.startsWith(".agents/") ? "workspace" : "personal",
        });
      }
      return out;
    },
    async listProjectSessions() { return []; },
    async loadProjectSession() { return null; },
    async loadProjectSessionPage() { return null; },
    async globSearch() { return []; },
    async readGlobalSkillPackageFile() { return ""; },
    async inspectGlobalSkillPackage() { throw new Error("unused"); },
    async loadGlobalSkillPackageCatalog() { throw new Error("unused"); },
  };
  const mockedLoader = createMockableTsLoader({
    moduleByPath: {
      [path.join(root, "src/lib/ipc.ts")]: mockIpc,
    },
  });
  const selfControlExec = mockedLoader(path.join(root, "src/store/runtimeV2/executionMainSelfControl.ts"));
  const agentSkills = mockedLoader(path.join(root, "src/lib/agentSkills.ts"));

  const selections = [];
  const panelSkills = [];
  let refreshCalls = 0;
  const storeState = {
    skills: panelSkills,
    externalSkillSelections: selections,
    externalSkillSources: { codex: false, claude: true, gemini: true, custom: true },
    setExternalSkillSelection: (sel) => {
      const idx = selections.findIndex((s) => s.entryPath === sel.entryPath && s.workspaceScope === sel.workspaceScope);
      if (idx >= 0) selections[idx] = sel;
      else selections.push(sel);
    },
    addSkill: (skill) => {
      panelSkills.push({ ...skill, id: `panel-${panelSkills.length + 1}`, active: true });
    },
    updateSkill: (id, patch) => {
      const idx = panelSkills.findIndex((s) => s.id === id);
      if (idx >= 0) panelSkills[idx] = { ...panelSkills[idx], ...patch };
    },
    refreshInstructionAndHookState: async () => { refreshCalls += 1; return null; },
  };
  const ports = { ...makePorts({ state: storeState }), get: () => storeState };

  // Create workspace skill when codex source toggle is disabled -> succeeds with clear warning.
  const wsCreated = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "create_skill",
    {
      name: "pr-review",
      description: "Inspect diffs carefully",
      content: "## Rules\nCheck edge cases.",
      scope: "workspace",
      mode: "auto",
    },
    new AbortController().signal,
  );
  assert.equal(wsCreated.ok, true);
  assert.equal(wsCreated.relativePath, ".agents/skills/pr-review/SKILL.md");
  assert.match(wsCreated.warning, /Codex\/Agents external skill source toggle is currently disabled/);
  assert.equal(refreshCalls, 1);

  // Duplicate create without overwrite fails cleanly.
  const duplicateFail = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "create_skill",
    { name: "pr-review", description: "Dup", content: "Body", scope: "workspace" },
    new AbortController().signal,
  );
  assert.equal(duplicateFail.ok, false);
  assert.equal(duplicateFail.errorCode, "SKILL_ALREADY_EXISTS");

  // Overwrite=true updates file & switches mode to manual.
  const wsUpdated = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "create_skill",
    {
      name: "pr-review",
      description: "Inspect diffs strictly",
      content: "## Rules v2\nCheck all edge cases.",
      scope: "workspace",
      mode: "manual",
      overwrite: true,
    },
    new AbortController().signal,
  );
  assert.equal(wsUpdated.ok, true);
  assert.equal(wsUpdated.overwritten, true);

  // Enable codex source and load catalog -> admits workspace skill for /repo ONLY, with manual mode respected!
  const catalogSameWs = await agentSkills.loadSkillCatalog({
    workspace: "/repo",
    skills: storeState.skills,
    externalSkillSelections: selections,
    externalSkillSources: { codex: true, claude: true, gemini: true, custom: true },
  });
  const matchedWsEntry = catalogSameWs.entries.find((e) => e.name === "pr-review");
  assert.ok(matchedWsEntry, "created workspace skill must be admitted by loadSkillCatalog");
  assert.equal(matchedWsEntry.allowImplicitInvocation, false);

  const catalogOtherWs = await agentSkills.loadSkillCatalog({
    workspace: "/other-repo",
    skills: storeState.skills,
    externalSkillSelections: selections,
    externalSkillSources: { codex: true, claude: true, gemini: true, custom: true },
  });
  assert.equal(catalogOtherWs.entries.some((e) => e.name === "pr-review"), false, "workspace skill must not leak to another workspace");

  // Global skill works even without workspace and loads in panel catalog.
  const globalPorts = { ...makePorts({ state: storeState, workspace: "" }), get: () => storeState };
  const globalCreated = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    globalPorts,
    "create_skill",
    { name: "global-helper", description: "Global workflow", content: "Always check tests.", scope: "global", mode: "auto" },
    new AbortController().signal,
  );
  assert.equal(globalCreated.ok, true);
  assert.equal(globalCreated.scope, "global");
  const globalOverwrite = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    globalPorts,
    "create_skill",
    { name: "global-helper", description: "Global workflow v2", content: "Updated body.", scope: "global", mode: "manual", overwrite: true },
    new AbortController().signal,
  );
  assert.equal(globalOverwrite.overwritten, true);
  const catalogGlobal = await agentSkills.loadSkillCatalog({ workspace: "/other-repo", skills: storeState.skills });
  const globalEntry = catalogGlobal.entries.find((e) => e.name === "global-helper");
  assert.ok(globalEntry);
  assert.equal(globalEntry.allowImplicitInvocation, false);
});

test("3. workspace session list/read/search supports disk pagination, wildcard summary, and workspace isolation", async () => {
  const session101Full = {
    id: 101,
    title: "Auth refactor",
    updatedAtMs: 5000,
    turnCount: 3,
    messages: [],
    runtimeSnapshot: {
      conversationTurns: [
        { id: "t1", title: "Inspect auth", userPrompt: "Check login token expiry", status: "done", summary: "Token TTL is 1h", blockIds: [], collapsed: false, createdAt: 1000, durableContext: { schemaVersion: 1, turnId: "t1", visibleUserMessages: ["Check login token expiry"], finalAssistantAnswer: "Token expiry is configured to 1 hour in auth.ts.", execution: { decisions: [], modifiedFiles: [], validations: [], failures: [], unfinished: [], advisories: [], artifacts: [] }, committedAt: 1001 } },
        { id: "t2", title: "Fix refresh", userPrompt: "Refresh JWT safely", status: "done", summary: "Added mutex around refresh", blockIds: [], collapsed: false, createdAt: 2000, durableContext: { schemaVersion: 1, turnId: "t2", visibleUserMessages: ["Refresh JWT safely"], finalAssistantAnswer: "Wrapped refreshToken with singleflight mutex.", execution: { decisions: [], modifiedFiles: ["src/auth.ts"], validations: [], failures: [], unfinished: [], advisories: [], artifacts: [] }, committedAt: 2001 } },
        { id: "t3", title: "Verify tests", userPrompt: "Run auth unit tests", status: "done", summary: "All 12 tests pass", blockIds: [], collapsed: false, createdAt: 3000, durableContext: { schemaVersion: 1, turnId: "t3", visibleUserMessages: ["Run auth unit tests"], finalAssistantAnswer: "12 auth tests passing.", execution: { decisions: [], modifiedFiles: [], validations: ["auth.test.ts"], failures: [], unfinished: [], advisories: [], artifacts: [] }, committedAt: 3001 } },
      ],
    },
  };
  const diskByWorkspace = {
    "/repo-a": [
      { id: 101, title: "Auth refactor", updatedAtMs: 5000, turnCount: 3, transcriptPartial: true, messages: [] },
      { id: 102, title: "Payment webhook", updatedAtMs: 4000, turnCount: 1, messages: [], runtimeSnapshot: { conversationTurns: [{ id: "p1", title: "Webhook HMAC", userPrompt: "Verify Stripe signature", status: "done", summary: "Validated sha256 HMAC", blockIds: [], collapsed: false, createdAt: 4000 }] } },
    ],
    "/repo-b": [
      { id: 999, title: "Secret other workspace", updatedAtMs: 9999, turnCount: 1, messages: [] },
    ],
  };

  const mockIpc = {
    async listProjectSessions(ws) { return diskByWorkspace[ws] || []; },
    async loadProjectSession(ws, id) {
      if (ws === "/repo-a" && Number(id) === 101) return session101Full;
      return (diskByWorkspace[ws] || []).find((s) => Number(s.id) === Number(id)) || null;
    },
    async loadProjectSessionPage(ws, id, beforeTurnIndex, limit) {
      if (ws !== "/repo-a" || Number(id) !== 101) return null;
      const all = session101Full.runtimeSnapshot.conversationTurns;
      const end = beforeTurnIndex == null ? all.length : Math.min(all.length, Number(beforeTurnIndex));
      const start = Math.max(0, end - (limit || 10));
      return {
        sessionId: String(id),
        turns: all.slice(start, end),
        messages: [],
        startTurnIndex: start,
        endTurnIndex: end,
        totalTurns: all.length,
        hasMore: start > 0,
        nextBeforeTurnIndex: start > 0 ? start : null,
      };
    },
    async readFile() { throw new Error("unused"); },
    async writeFile() {},
    async discoverPersonalAgentSkills() { return []; },
  };

  const mockedLoader = createMockableTsLoader({
    moduleByPath: { [path.join(root, "src/lib/ipc.ts")]: mockIpc },
  });
  const selfControlExec = mockedLoader(path.join(root, "src/store/runtimeV2/executionMainSelfControl.ts"));

  const currentKey100 = sessionTypes.resolveSessionRuntimeKey("/repo-a", 100);
  const storeState = {
    currentWorkspace: "/repo-a",
    currentSessionId: 100,
    sessionsByWorkspace: {
      "/repo-a": [
        { id: 100, title: "Current active tab", updatedAtMs: 6000, messages: [], runtimeSnapshot: { conversationTurns: [] } },
      ],
    },
    runtimeBySessionKey: {
      [currentKey100]: { currentTurnId: "t-cur", isGenerating: true, agentStatus: "running", conversationTurns: [{ id: "t-cur", title: "Now", userPrompt: "Summarize workspace", status: "executing", summary: "", blockIds: [], collapsed: false, createdAt: 6000 }], taskFlow: [] },
    },
    currentTurnId: "t-cur",
    agentStatus: "running",
    isGenerating: true,
    taskFlow: [],
    conversationTurns: [{ id: "t-cur", title: "Now", userPrompt: "Summarize workspace", status: "executing", summary: "", blockIds: [], collapsed: false, createdAt: 6000 }],
    agentMessages: [],
  };

  // No workspace returns WORKSPACE_REQUIRED.
  const noWs = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    { ...makePorts({ state: storeState, workspace: "" }), get: () => storeState },
    "list_workspace_sessions",
    {},
    new AbortController().signal,
  );
  assert.equal(noWs.ok, false);
  assert.equal(noWs.errorCode, "WORKSPACE_REQUIRED");

  const ports = {
    ...makePorts({ state: storeState, workspace: "/repo-a", sessionKey: currentKey100, sessionId: 100 }),
    get: () => storeState,
  };

  // list_workspace_sessions returns only /repo-a sessions (never /repo-b#999) and supports include_current=false.
  const listed = await selfControlExec.executeRuntimeV2MainSelfControlTool(ports, "list_workspace_sessions", { include_current: false }, new AbortController().signal);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.sessions.map((s) => s.sessionId), [101, 102]);
  assert.equal(listed.sessions.some((s) => s.sessionId === 999), false);

  // read_workspace_session paginates disk session 101 cleanly.
  const page1 = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "read_workspace_session",
    { session_id: 101, limit_turns: 2 },
    new AbortController().signal,
  );
  assert.equal(page1.ok, true);
  assert.equal(page1.totalTurns, 3);
  assert.equal(page1.startTurnIndex, 1);
  assert.equal(page1.endTurnIndex, 3);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBeforeTurnIndex, 1);
  assert.deepEqual(page1.turns.map((t) => t.turnId), ["t2", "t3"]);

  const page2 = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "read_workspace_session",
    { session_id: 101, limit_turns: 2, before_turn_index: page1.nextBeforeTurnIndex },
    new AbortController().signal,
  );
  assert.equal(page2.ok, true);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(page2.turns.map((t) => t.turnId), ["t1"]);

  // search_workspace_sessions supports both keyword lookup & '*' wildcard summary.
  const keywordRes = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "search_workspace_sessions",
    { query: "singleflight mutex" },
    new AbortController().signal,
  );
  assert.equal(keywordRes.ok, true);
  assert.equal(keywordRes.matches[0].sessionId, 101);
  assert.equal(keywordRes.matches[0].turnId, "t2");

  const wildcardRes = await selfControlExec.executeRuntimeV2MainSelfControlTool(
    ports,
    "search_workspace_sessions",
    { query: "*" },
    new AbortController().signal,
  );
  assert.equal(wildcardRes.ok, true);
  assert.ok(wildcardRes.totalMatches >= 4);
});

test("4. multi-session orchestration preserves runtime isolation, monitors wait_ms, and enforces recursion/concurrency guards", async () => {
  // 4a. submitRuntimeFacade seedSessionRuntime isolation test.
  const bgKey2 = sessionTypes.resolveSessionRuntimeKey("/repo", 2);
  let facadeState = {
    currentWorkspace: "/repo",
    currentSessionId: 1,
    taskFlow: [{ id: 10, turnId: "fg-turn", type: "user", content: "Foreground secret prompt" }],
    conversationTurns: [{ id: "fg-turn", userPrompt: "Foreground secret prompt", title: "FG", mode: "edit", status: "executing", summary: "", blockIds: [10], collapsed: false, createdAt: 1 }],
    agentMessages: [{ role: "user", content: "Foreground secret prompt" }],
    sessionsByWorkspace: {
      "/repo": [
        { id: 1, planLifecycleEpoch: "ep-1" },
        { id: 2, planLifecycleEpoch: "ep-2" },
      ],
    },
    runtimeBySessionKey: {
      [bgKey2]: {
        taskFlow: [{ id: 20, turnId: "bg-turn", type: "user", content: "Background isolated task" }],
        conversationTurns: [{ id: "bg-turn", userPrompt: "Background isolated task", title: "BG", mode: "chat", status: "executing", summary: "", blockIds: [20], collapsed: false, createdAt: 2 }],
        agentMessages: [],
        currentTurnId: "bg-turn",
        agentStatus: "running",
        isGenerating: true,
      },
    },
  };
  const facade = submitRuntimeFacade.createSubmitSessionRuntimeFacade({
    runSessionKey: bgKey2,
    get: () => facadeState,
    set: (updater) => {
      const patch = typeof updater === "function" ? updater(facadeState) : updater;
      facadeState = { ...facadeState, ...patch };
    },
    createRuntimeFromState: (partial) => ({
      taskFlow: partial.taskFlow || [],
      conversationTurns: partial.conversationTurns || [],
      agentMessages: partial.agentMessages || [],
      currentTurnId: partial.currentTurnId ?? null,
      agentStatus: partial.agentStatus || "idle",
      isGenerating: partial.isGenerating === true,
    }),
    pickRuntimePatch: (p) => p,
  });
  facade.seedSessionRuntime();
  assert.equal(facadeState.runtimeBySessionKey[bgKey2].conversationTurns[0].id, "bg-turn");
  assert.equal(facadeState.taskFlow[0].turnId, "fg-turn");

  // 4b. monitor_workspace_sessions wait_ms resolves early when background session completes & handles abort.
  const parentKey1 = sessionTypes.resolveSessionRuntimeKey("/repo", 1);
  const mockMonitorState = {
    currentWorkspace: "/repo",
    currentSessionId: 1,
    sessionsByWorkspace: {
      "/repo": [
        { id: 1, title: "Main" },
        { id: 2, title: "Worker A", managedByParentSessionKey: parentKey1 },
      ],
    },
    runtimeBySessionKey: {
      [bgKey2]: {
        currentTurnId: "t-w2",
        isGenerating: true,
        agentStatus: "running",
        conversationTurns: [{ id: "t-w2", title: "Worker A", userPrompt: "Audit A", status: "executing", summary: "", blockIds: [], collapsed: false, createdAt: 1 }],
        taskFlow: [],
      },
    },
    launchWorkspaceSessionTask: async () => ({ ok: true, sessionId: 3, sessionKey: sessionTypes.resolveSessionRuntimeKey("/repo", 3), turnId: "t3", title: "New", mode: "analyze", created: true }),
    cancelWorkspaceSessionTask: async () => ({ ok: true, sessionId: 2, sessionKey: bgKey2, turnId: "t-w2", alreadyIdle: false }),
  };
  const mockIpc = {
    async listProjectSessions() { return []; },
    async loadProjectSession() { return null; },
    async loadProjectSessionPage() { return null; },
    async readFile() { throw new Error("ENOENT"); },
    async writeFile() {},
    async discoverPersonalAgentSkills() { return []; },
  };
  const monitorLoader = createMockableTsLoader({ moduleByPath: { [path.join(root, "src/lib/ipc.ts")]: mockIpc } });
  const monitorExec = monitorLoader(path.join(root, "src/store/runtimeV2/executionMainSelfControl.ts"));
  const monitorPorts = { ...makePorts({ state: mockMonitorState, sessionKey: parentKey1, sessionId: 1 }), get: () => mockMonitorState };
  const finishTimer = setTimeout(() => {
    mockMonitorState.runtimeBySessionKey[bgKey2] = {
      currentTurnId: "t-w2",
      isGenerating: false,
      agentStatus: "idle",
      conversationTurns: [{
        id: "t-w2",
        title: "Worker A",
        userPrompt: "Audit A",
        status: "done",
        summary: "Worker A finished audit",
        blockIds: [],
        collapsed: false,
        createdAt: 1,
        durableContext: { schemaVersion: 1, turnId: "t-w2", visibleUserMessages: [], finalAssistantAnswer: "Audit complete.", execution: { decisions: [], modifiedFiles: [], validations: [], failures: [], unfinished: [], advisories: [], artifacts: [] }, committedAt: 2 },
      }],
      taskFlow: [],
    };
  }, 80);
  const monitored = await monitorExec.executeRuntimeV2MainSelfControlTool(
    monitorPorts,
    "monitor_workspace_sessions",
    { wait_ms: 5000, wait_for: "all" },
    new AbortController().signal,
  );
  clearTimeout(finishTimer);
  assert.equal(monitored.ok, true);
  assert.equal(monitored.allSettled, true);
  assert.equal(monitored.sessions[0].lastAnswerExcerpt, "Audit complete.");

  // AbortSignal cancels monitor wait promptly.
  mockMonitorState.runtimeBySessionKey[bgKey2].isGenerating = true;
  mockMonitorState.runtimeBySessionKey[bgKey2].agentStatus = "running";
  const abortCtrl = new AbortController();
  const abortTimer = setTimeout(() => abortCtrl.abort(new Error("user_aborted")), 50);
  await assert.rejects(
    () => monitorExec.executeRuntimeV2MainSelfControlTool(
      monitorPorts,
      "monitor_workspace_sessions",
      { wait_ms: 5000, wait_for: "all" },
      abortCtrl.signal,
    ),
    /user_aborted/,
  );
  clearTimeout(abortTimer);

  // 4c. Real useAppStore guards for launchWorkspaceSessionTask & cancelWorkspaceSessionTask.
  const storeLoader = createMockableTsLoader({
    tauriInvoke: async () => null,
  });
  const { useAppStore } = storeLoader(path.join(root, "src/store/useAppStore.ts"));
  const prevState = useAppStore.getState();
  const orch501 = sessionTypes.resolveSessionRuntimeKey("/repo-orch", 501);
  const orch502 = sessionTypes.resolveSessionRuntimeKey("/repo-orch", 502);
  const orch503 = sessionTypes.resolveSessionRuntimeKey("/repo-orch", 503);
  try {
    useAppStore.setState({
      currentWorkspace: "/repo-orch",
      selectedWorkspace: "/repo-orch",
      currentSessionId: 501,
      taskFlow: [{ id: 1, turnId: "fg", type: "user", content: "Stay untouched" }],
      conversationTurns: [{ id: "fg", userPrompt: "Stay untouched", title: "FG", mode: "edit", status: "done", summary: "", blockIds: [1], collapsed: false, createdAt: 1 }],
      sessionsByWorkspace: {
        "/repo-orch": [
          { id: 501, title: "Parent session", active: true, date: "2026-12-06", planLifecycleEpoch: "ep-501" },
          { id: 502, title: "Child worker", active: false, managedByParentSessionKey: orch501, date: "2026-12-06", planLifecycleEpoch: "ep-502" },
          { id: 503, title: "Idle peer", active: false, date: "2026-12-06", planLifecycleEpoch: "ep-503" },
        ],
      },
      runtimeBySessionKey: {
        [orch502]: { isGenerating: true, agentStatus: "running", currentTurnId: "t-502", conversationTurns: [], taskFlow: [], agentMessages: [] },
        [orch503]: { isGenerating: false, agentStatus: "idle", currentTurnId: null, conversationTurns: [], taskFlow: [], agentMessages: [] },
      },
    });

    // Cannot target current/caller session.
    const selfTarget = await useAppStore.getState().launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: 501,
      prompt: "Run something",
      callerSessionKey: orch501,
    });
    assert.equal(selfTarget.ok, false);
    assert.equal(selfTarget.errorCode, "CANNOT_TARGET_CURRENT_SESSION");

    // Cannot target busy session.
    const busyTarget = await useAppStore.getState().launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: 502,
      prompt: "Followup",
      callerSessionKey: orch501,
    });
    assert.equal(busyTarget.ok, false);
    assert.equal(busyTarget.errorCode, "SESSION_BUSY");

    // Recursion guard blocks child session (managedByParentSessionKey set) from spawning grandchildren.
    const recursionErr = await useAppStore.getState().launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      title: "Grandchild",
      prompt: "Nested spawn",
      callerSessionKey: orch502,
    });
    assert.equal(recursionErr.ok, false);
    assert.equal(recursionErr.errorCode, "RECURSION_DEPTH_EXCEEDED");

    // Cannot cancel current/caller session.
    const selfCancel = await useAppStore.getState().cancelWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: 501,
      callerSessionKey: orch501,
    });
    assert.equal(selfCancel.ok, false);
    assert.equal(selfCancel.errorCode, "CANNOT_CANCEL_CURRENT_SESSION");

    // Canceling idle session returns alreadyIdle=true.
    const idleCancel = await useAppStore.getState().cancelWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: 503,
      callerSessionKey: orch501,
    });
    assert.equal(idleCancel.ok, true);
    assert.equal(idleCancel.alreadyIdle, true);

    // Concurrency cap blocks 7th managed concurrent session while foreground stays completely untouched.
    const sixSessions = Array.from({ length: 6 }, (_, i) => ({
      id: 600 + i,
      title: `Worker ${i}`,
      active: false,
      managedByParentSessionKey: orch501,
      date: "2026-12-06",
      planLifecycleEpoch: `ep-${600 + i}`,
    }));
    const sixRuntimes = Object.fromEntries(
      sixSessions.map((s) => [sessionTypes.resolveSessionRuntimeKey("/repo-orch", s.id), { isGenerating: true, agentStatus: "running", currentTurnId: `t-${s.id}`, conversationTurns: [], taskFlow: [], agentMessages: [] }]),
    );
    useAppStore.setState({
      sessionsByWorkspace: {
        "/repo-orch": [{ id: 501, title: "Parent session", active: true, date: "2026-12-06", planLifecycleEpoch: "ep-501" }, ...sixSessions],
      },
      runtimeBySessionKey: sixRuntimes,
    });
    const capErr = await useAppStore.getState().launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      title: "7th worker",
      prompt: "Exceed concurrency cap",
      callerSessionKey: orch501,
    });
    assert.equal(capErr.ok, false);
    assert.equal(capErr.errorCode, "MAX_CONCURRENT_MANAGED_SESSIONS_REACHED");
    assert.equal(useAppStore.getState().currentSessionId, 501);
    assert.equal(useAppStore.getState().taskFlow[0].content, "Stay untouched");
  } finally {
    useAppStore.setState({
      currentWorkspace: prevState.currentWorkspace,
      selectedWorkspace: prevState.selectedWorkspace,
      currentSessionId: prevState.currentSessionId,
      sessionsByWorkspace: prevState.sessionsByWorkspace,
      runtimeBySessionKey: prevState.runtimeBySessionKey,
      taskFlow: prevState.taskFlow,
      conversationTurns: prevState.conversationTurns,
    });
  }
});

test("declared external work can create a Skill without promising an unrelated project edit", () => {
  const { resolveRuntimeV2ObjectiveAdmission } = loadTs(path.join(root, "src/store/runtimeV2/submissionContext.ts"));
  const input = "请在 MAIN 中创建一个名为 doc-format 的技能，用来规范中英文排版。";
  const admission = requiredCapabilities => resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: "execute", semanticIntent: { workType: "implement", requiredCapabilities },
  }, input).completionRequirement;
  assert.deepEqual(admission(["external_interaction"]), {
    kind: "requested_operation", channel: "external", toolName: "create_skill",
  });
  assert.equal(admission(["external_interaction", "workspace_write"]).kind, "workspace_change");
});

test("5. Runtime v2 completion settles succeeded self-control operations with 0 file mutations and classifies failures", () => {
  // Completion requirement recognition & question exclusion.
  assert.deepEqual(
    completionRequirement.requestedRuntimeV2SelfControlOperation("Create a reusable skill for checking React hooks"),
    { kind: "requested_operation", channel: "external", toolName: "create_skill" },
  );
  assert.deepEqual(
    completionRequirement.requestedRuntimeV2SelfControlOperation("创建两个并行对话分别分析模块 A 和模块 B"),
    { kind: "requested_operation", channel: "external" },
  );
  assert.equal(
    completionRequirement.requestedRuntimeV2SelfControlOperation("Can MAIN create a reusable skill?"),
    undefined,
  );
  assert.equal(
    completionRequirement.requestedRuntimeV2SelfControlOperation("请问能否创建多个对话？"),
    undefined,
  );

  // decideRuntimeV2TerminalOutcome settles cleanly on external_operation receipt with mutationCount === 0.
  const sessionKey = sessionTypes.resolveSessionRuntimeKey("/repo", 1);
  const runIdentity = { sessionKey, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" };
  const cmd = {
    kind: "execute_tool",
    idempotencyKey: "cmd-create-skill-1",
    phase: "acting",
    run: runIdentity,
    payload: {
      toolName: "create_skill",
      target: "skill:pr-review",
      arguments: { name: "pr-review", description: "Check PRs", content: "## Steps" },
    },
  };
  const reqCmd = {
    kind: "request_model",
    idempotencyKey: "req-final",
    phase: "acting",
    run: runIdentity,
    payload: { mode: "execute" },
  };
  const aggregate = makeCheckpointAggregate({
    sessionKey,
    objectiveText: "Create a reusable skill for PR review",
    events: [
      { type: "command.scheduled", run: runIdentity, command: cmd },
      {
        type: "tool.completed",
        run: runIdentity,
        idempotencyKey: "cmd-create-skill-1",
        status: "succeeded",
        effectKind: "external_operation",
        operationName: "create_skill",
        evidence: [{ id: "ev-1", kind: "tool", target: "skill:pr-review", summary: "created" }],
      },
      { type: "command.scheduled", run: runIdentity, command: reqCmd },
      {
        type: "provider.responded",
        run: runIdentity,
        idempotencyKey: "req-final",
        result: { visibleText: "Created and activated workspace skill `pr-review`.", toolCalls: [], diagnostics: [], finishReason: "stop" },
      },
    ],
  });
  const outcome = completion.decideRuntimeV2TerminalOutcome(aggregate, {
    canceled: false,
    mutationCount: 0,
    passedValidationCount: 0,
    hasAcceptanceValidation: false,
    failedValidationCount: 0,
    stalledValidationCount: 0,
    hasProviderConclusion: true,
  });
  assert.equal(outcome?.resultKind, "success");

  // Structured tool outcome classifies { ok: false, errorCode } as failure.
  const failedOutcome = executionToolOutcome.runtimeV2StructuredToolOutcome("send_workspace_session_message", {
    ok: false,
    errorCode: "SESSION_BUSY",
    message: "Busy",
  });
  assert.deepEqual(failedOutcome, {
    status: "failed",
    failureKind: "execution_failed",
    failureReasonCode: "session_busy",
  });
  const okOutcome = executionToolOutcome.runtimeV2StructuredToolOutcome("list_workspace_sessions", {
    ok: true,
    sessions: [],
  });
  assert.deepEqual(okOutcome, { status: "succeeded" });
});

test("6. combined new-session + task prompt resolves self-control completion and exposes session tools without mutating session unlocks", () => {
  const { resolveRuntimeV2ObjectiveAdmission } = loadTs(path.join(root, "src/store/runtimeV2/submissionContext.ts"));
  const prompt = "OK 请在工作区开启新的会话执行M5-推进计划";
  assert.equal(completionRequirement.isRuntimeV2WorkspaceSessionControlRequest(prompt), true);
  assert.equal(completionRequirement.isRuntimeV2WorkspaceSessionControlRequest("请新开一个会话做构建检查"), true);
  assert.equal(completionRequirement.isRuntimeV2WorkspaceSessionControlRequest("请问能否新建会话？"), false);
  assert.deepEqual(
    resolveRuntimeV2ObjectiveAdmission({
      runtimeRunIntent: "execute",
      effectiveCommandDirective: { kind: "file_modify" },
      semanticIntent: { workType: "operate", requiredCapabilities: ["workspace_read", "workspace_write", "command"] },
    }, prompt).completionRequirement,
    { kind: "requested_operation", channel: "external" },
  );

  const key = sessionTypes.resolveSessionRuntimeKey("/repo", 99);
  toolSearch.clearUnlockedToolsForSession(key);
  const ports = makePorts({ sessionKey: key, strategy: "execute", objectiveText: prompt });
  const auth = authContext.createRuntimeV2ExecutionAuthorization(ports.get(), null, undefined, "/repo");
  const visible = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: {
      kind: "request_model",
      idempotencyKey: "req-session-create",
      phase: "acting",
      run: { sessionKey: key, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" },
      payload: { mode: "execute" },
    },
    available: authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, prompt, key),
    capabilityRegistry: auth.capabilityRegistry,
  }).map((t) => t.function.name);
  assert.ok(visible.includes("create_workspace_session"));
  assert.ok(visible.includes("send_workspace_session_message"));
  assert.ok(visible.includes("cancel_workspace_session"));
  assert.ok(visible.includes("list_workspace_sessions"));
  assert.equal(toolSearch.getUnlockedToolsForSession(key).has("create_workspace_session"), false);

  // Regular execute prompts keep session tools deferred, with discoverable tool_search hint.
  const codingPrompt = "Fix the parser bug in src/index.ts";
  const codingPorts = makePorts({ sessionKey: key, strategy: "execute", objectiveText: codingPrompt });
  const codingAuth = authContext.createRuntimeV2ExecutionAuthorization(codingPorts.get(), null, undefined, "/repo");
  const codingTools = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
    ports: codingPorts,
    command: {
      kind: "request_model",
      idempotencyKey: "req-coding-hints",
      phase: "acting",
      run: { sessionKey: key, sessionEpoch: "epoch-1", turnId: "turn-1", runId: "run-1", parentRunId: null, attemptId: "attempt-1" },
      payload: { mode: "execute" },
    },
    available: authContext.runtimeV2ProviderToolDefinitionsForPrompt(codingAuth, codingPrompt, key),
    capabilityRegistry: codingAuth.capabilityRegistry,
  });
  assert.equal(codingTools.some((t) => t.function.name === "create_workspace_session"), false);
  const searchTool = codingTools.find((t) => t.function.name === "tool_search");
  assert.ok(searchTool && searchTool.function.description.includes("create_workspace_session"));
  toolSearch.clearUnlockedToolsForSession(key);
});
