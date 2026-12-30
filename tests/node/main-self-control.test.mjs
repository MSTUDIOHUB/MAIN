import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const root = process.cwd();

function createMockableTsLoader({ tauriInvoke = async () => null, moduleByPath = {}, bareOverrides = {} } = {}) {
  const cache = new Map();
  const load = (sourcePath) => {
    const filename = path.resolve(sourcePath);
    if (Object.hasOwn(moduleByPath, filename)) return moduleByPath[filename];
    if (cache.has(filename)) return cache.get(filename);
    const mod = { exports: {} };
    cache.set(filename, mod.exports);
    const localRequire = createRequire(filename);
    const runtimeRequire = (specifier) => {
      if (Object.hasOwn(bareOverrides, specifier)) return bareOverrides[specifier];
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
  sessionEpoch = "epoch-1",
  mainOperations,
  capabilityRestrictions,
  events = [],
} = {}) {
  const schemaVersion = contracts.RUNTIME_V2_EVENT_SCHEMA_VERSION;
  const turn = { workspaceKey: sessionTypes.resolveSessionWorkspaceKey(workspace), sessionKey, sessionEpoch, clientSubmissionId: "sub-1", turnId };
  const run = { sessionKey, sessionEpoch, turnId, runId: "run-1", parentRunId: null, attemptId: "attempt-1" };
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
    completionRequirement: strategy === "execute" ? completionRequirement.requestedRuntimeV2SelfControlOperation(mainOperations) : undefined,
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
  mainOperations,
  capabilityRestrictions,
  events = [],
} = {}) {
  const aggregate = makeCheckpointAggregate({ workspace, sessionId, sessionKey, turnId, strategy, objectiveText, capabilityRestrictions, events, mainOperations });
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

  // Unrelated coding prompt in execute & analyze keeps all self-control tools hidden.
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
    async observeWorktreeVersions(ws, paths) {
      return paths.map(path => [path, files.get(`${ws}:${path}`) ?? "deleted"]);
    },
    async writeFileCreateNew(relPath, content, ws) {
      const key = `${ws}:${relPath}`;
      if (files.has(key)) throw new Error("CREATE_NEW_TARGET_EXISTS: " + relPath);
      files.set(key, content);
    },
    async writeFile(relPath, content, ws, expectedVersion) {
      const key = `${ws}:${relPath}`;
      if (files.get(key) !== expectedVersion) throw new Error("WORKSPACE_WRITE_SOURCE_CHANGED: " + relPath);
      files.set(key, content);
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
  assert.equal(wsCreated.active, false);
  assert.equal(wsCreated.registered, true);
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

  const { captureMainReviewTarget } = mockedLoader(path.join(root, "src/store/runtimeV2/executionMainReview.ts"));
  const replacement = { name: "pr-review", scope: "workspace", overwrite: true, description: "review", content: "after" };
  const reviewed = await captureMainReviewTarget("create_skill", replacement, "/repo", ports.get);
  const key = "/repo:" + wsCreated.relativePath;
  const original = files.get(key);
  files.set(key, "intervening change");
  await assert.rejects(selfControlExec.executeRuntimeV2MainSelfControlTool(ports, "create_skill", replacement,
    new AbortController().signal, undefined, reviewed), /WORKSPACE_WRITE_SOURCE_CHANGED/);
  assert.equal(files.get(key), "intervening change");
  files.set(key, original);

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
    tauriInvoke: async (name, args) => name === "save_project_session" ? {id: args.session.id, storageRevision: 1} : null,
    moduleByPath: { [path.join(root, "src/store/submitAsyncWorkflowRun.ts")]: {
      startSubmitAsyncWorkflowRun: publishAdmittedRun,
    } },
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

    // 4d. Remote/background bound session (bindWorkspaceSession) delegates cross-session
    // launch/cancel to root store while verifying caller epoch and registration.
    const { bindSessionActions } = storeLoader(path.join(root, "src/store/sessionActionPort.ts"));
    const desktopId = 501;
    const remoteCallerId = 701;
    const remoteCallerKey = sessionTypes.resolveSessionRuntimeKey("/repo-orch", remoteCallerId);
    const makeSessionRecord = (id, title, epoch, active = false) => ({
      id,
      title,
      active,
      date: "2026-12-06",
      planLifecycleEpoch: epoch,
      messages: [],
      runtimeSnapshot: {
        conversationTurns: [],
        taskFlow: [],
        agentMessages: [],
        planLifecycle: { sessionKey: sessionTypes.resolveSessionRuntimeKey("/repo-orch", id), sessionEpoch: epoch },
      },
    });
    useAppStore.setState({
      currentWorkspace: "/repo-orch",
      selectedWorkspace: "/repo-orch",
      currentSessionId: desktopId,
      sessionsByWorkspace: {
        "/repo-orch": [
          makeSessionRecord(desktopId, "Desktop FG", "ep-501", true),
          makeSessionRecord(remoteCallerId, "Remote Caller", "ep-701", false),
        ],
      },
      runtimeBySessionKey: {
        [remoteCallerKey]: {
          isGenerating: false,
          agentStatus: "idle",
          currentTurnId: null,
          conversationTurns: [],
          taskFlow: [],
          agentMessages: [],
          planLifecycle: { sessionKey: remoteCallerKey, sessionEpoch: "ep-701" },
        },
      },
    });
    const bound = bindSessionActions({
      sessionKey: remoteCallerKey,
      sessionEpoch: "ep-701",
      get: useAppStore.getState,
      set: useAppStore.setState,
      pick: (src) => ({ ...src }),
      createActions: () => ({
        launchWorkspaceSessionTask: async () => {
          throw new Error("scoped launch should never run");
        },
        cancelWorkspaceSessionTask: async () => {
          throw new Error("scoped cancel should never run");
        },
      }),
    });
    assert.ok(bound, "bindSessionActions should succeed for matching owner epoch");
    const createdViaRemote = await bound.launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      title: "Spawned From Phone",
      prompt: "Inspect repo",
      mode: "analyze",
      callerSessionKey: remoteCallerKey,
    });
    assert.equal(createdViaRemote.ok, true);
    assert.equal(createdViaRemote.created, true);
    assert.equal(createdViaRemote.phase, "accepted");
    assert.equal(createdViaRemote.runId, "run-1");
    assert.equal(useAppStore.getState().currentSessionId, desktopId, "desktop foreground must remain unchanged");
    assert.ok(
      useAppStore.getState().sessionsByWorkspace["/repo-orch"].some((s) => s.id === createdViaRemote.sessionId),
      "new session created via bound remote session must exist in root sessionsByWorkspace",
    );
    assert.ok(
      useAppStore.getState().runtimeBySessionKey[createdViaRemote.sessionKey],
      "new session runtime must exist in root runtimeBySessionKey",
    );
    const cancelViaRemote = await bound.cancelWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: createdViaRemote.sessionId,
      callerSessionKey: remoteCallerKey,
    });
    assert.equal(cancelViaRemote.ok, true, JSON.stringify(cancelViaRemote));

    // Stale caller epoch must fail closed with SESSION_STALE without mutating root store.
    const countBeforeStale = useAppStore.getState().sessionsByWorkspace["/repo-orch"].length;
    useAppStore.setState({
      sessionsByWorkspace: {
        "/repo-orch": useAppStore.getState().sessionsByWorkspace["/repo-orch"].map((s) =>
          s.id === remoteCallerId ? { ...s, planLifecycleEpoch: "ep-701-replaced" } : s
        ),
      },
    });
    const staleCreate = await bound.launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      title: "Should Fail",
      prompt: "Nope",
      callerSessionKey: remoteCallerKey,
    });
    assert.equal(staleCreate.ok, false);
    assert.equal(staleCreate.errorCode, "SESSION_STALE");
    const staleCancel = await bound.cancelWorkspaceSessionTask({
      workspace: "/repo-orch",
      sessionId: createdViaRemote.sessionId,
      callerSessionKey: remoteCallerKey,
    });
    assert.equal(staleCancel.ok, false);
    assert.equal(staleCancel.errorCode, "SESSION_STALE");
    assert.equal(useAppStore.getState().sessionsByWorkspace["/repo-orch"].length, countBeforeStale);

    // Defense-in-depth: if store setter drops registration, launchWorkspaceSessionTask fails loudly.
    const realZustand = createRequire(import.meta.url)("zustand");
    let dropWrites = false;
    const dropLoader = createMockableTsLoader({
      tauriInvoke: async () => null,
      bareOverrides: {
        zustand: {
          ...realZustand,
          create: (maybeInitializer) => {
            const wrap = (initializer) => realZustand.create((set, get, api) => {
              const guardedSet = (...args) => {
                if (dropWrites) return;
                return set(...args);
              };
              return initializer(guardedSet, get, api);
            });
            return typeof maybeInitializer === "function" ? wrap(maybeInitializer) : wrap;
          },
        },
      },
    });
    const { useAppStore: dropStore } = dropLoader(path.join(root, "src/store/useAppStore.ts"));
    dropStore.setState({
      currentWorkspace: "/repo-orch",
      selectedWorkspace: "/repo-orch",
      currentSessionId: 501,
      sessionsByWorkspace: {
        "/repo-orch": [makeSessionRecord(501, "Desktop FG", "ep-501", true)],
      },
      runtimeBySessionKey: {},
    });
    dropWrites = true;
    const droppedResult = await dropStore.getState().launchWorkspaceSessionTask({
      workspace: "/repo-orch",
      title: "Dropped",
      prompt: "Test dropped write",
      mode: "analyze",
      callerSessionKey: orch501,
    });
    assert.equal(droppedResult.ok, false);
    assert.equal(droppedResult.errorCode, "SESSION_REGISTRATION_FAILED");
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
  const mainOperations = [{ operation: "create_skill", excerpt: input }];
  const admission = semanticIntent => resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: "execute", semanticIntent,
  }, input).completionRequirement;
  assert.deepEqual(admission({ workType: "operate", mainOperations, requiredCapabilities: ["external_interaction"] }), {
    kind: "requested_operation", channel: "external", toolName: "create_skill", mainOperations,
  });
  assert.equal(admission({ workType: "implement", requiredCapabilities: ["external_interaction", "workspace_write"] }).kind, "workspace_change");
  assert.equal(completionRequirement.requestedRuntimeV2SelfControlOperation(undefined), undefined);
});

test("5. Runtime v2 completion settles succeeded self-control operations with 0 file mutations and classifies failures", () => {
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
    mainOperations: [{ operation: "create_skill", excerpt: "Create a reusable skill" }],
    events: [
      { type: "command.scheduled", run: runIdentity, command: cmd },
      {
        type: "tool.completed",
        run: runIdentity,
        idempotencyKey: "cmd-create-skill-1",
        status: "succeeded",
        effectKind: "external_operation",
        operationName: "create_skill",
        mainOperation: { operation: "create_skill" },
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
  const mainOperations = [{ operation: "create_workspace_session", excerpt: prompt, mode: "execute" }];
  assert.deepEqual(
    resolveRuntimeV2ObjectiveAdmission({
      runtimeRunIntent: "execute",
      effectiveCommandDirective: { kind: "file_modify" },
      semanticIntent: { workType: "operate", mainOperations, requiredCapabilities: ["workspace_read", "workspace_write", "command"] },
    }, prompt).completionRequirement,
    { kind: "requested_operation", channel: "external", mainOperations, toolName: "create_workspace_session" },
  );

  const key = sessionTypes.resolveSessionRuntimeKey("/repo", 99);
  toolSearch.clearUnlockedToolsForSession(key);
  const ports = makePorts({ sessionKey: key, strategy: "execute", objectiveText: prompt, mainOperations });
  const auth = authContext.createRuntimeV2ExecutionAuthorization(ports.get(), null, undefined, "/repo");
  const definitions = executionProviderTools.selectRuntimeV2ProviderToolDefinitions({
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
  });
  const visible = definitions.map(t => t.function.name);
  const definition = definitions.find(t => t.function.name === "create_workspace_session").function;
  assert.equal("prompt" in definition.parameters.properties, false, "the assignment already belongs to the user");
  assert.equal(definition.parameters.required.includes("prompt"), false);
  assert.ok(visible.includes("create_workspace_session"));
  assert.ok(!visible.includes("send_workspace_session_message"));
  assert.ok(!visible.includes("monitor_workspace_sessions") && !visible.includes("read_workspace_session"));
  assert.ok(!visible.some(name => ["browser_evaluate", "read_file", "apply_patch", "run_command", "spawn_subagent"].includes(name)));
  assert.ok(!visible.includes("cancel_workspace_session"));
  assert.ok(!visible.includes("list_workspace_sessions"));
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

async function publishAdmittedRun(input) {
  const current = input.sessionGet();
  const sessionEpoch = current.planLifecycle.sessionEpoch;
  const aggregate = makeCheckpointAggregate({ workspace: input.runWorkspace, sessionId: input.runSessionId,
    turnId: input.turnId, sessionEpoch, strategy: input.runtimeRunIntent, objectiveText: input.text });
  const cp = checkpoint.createRuntimeV2Checkpoint({ revision: aggregate.nextSequence, aggregate, updatedAt: aggregate.updatedAt });
  const projectedState = { ...current, runtimeV2Checkpoints: {...current.runtimeV2Checkpoints, [input.turnId]: cp } };
  const expectedRevisionToken = input.getSessionRevisionToken();
  const durableState = await input.persistBootstrapProjection(projectedState);
  input.publishOwnerScopedRuntimeProjection({ projectedState, durableState, scopeKey: input.runScopeKey,
    sessionId: input.runSessionId, expectedRevisionToken });
  input.elapsedTimer.dispose();
}

test("MAIN tool definitions and preflight share one operation registry regardless of user language", async () => {
  const operations = loadTs(path.join(root, "src/lib/mainOperations.ts"));
  const { TOOL_DEFINITIONS } = loadTs(path.join(root, "src/lib/toolSchemas.ts"));
  const { normalizePreflightResult } = loadTs(path.join(root, "src/lib/intentPreflight.ts"));
  for (const [name, id] of operations.MAIN_CONTROL_TOOLS) {
    const definition = TOOL_DEFINITIONS.find(t => t.function.name === name)?.function;
    const spec = operations.MAIN_CONTROL_CATALOG[id];
    assert.deepEqual(definition?.parameters.required, spec.required, name);
    assert.deepEqual(Object.keys(definition.parameters.properties), [...spec.fields, "request_index"], name);
    assert.ok(Object.values(definition.parameters.properties).every(Boolean));
    assert.equal(workspaceReadPolicy.isMainSelfControlToolName(name), true);
  }
  for (const [request, excerpt] of [["把这件事交给另一个窗口单独跑", "这件事"],
      ["Consigue que otro hilo revise el código", "revise el código"], ["別の会話で確認して", "確認して"]]) {
    const goal = { operation: "create_workspace_session", excerpt, mode: "analyze", waitForResult: true };
    const semantic = { objective: "inspect", workType: "operate", answerFormat: "answer",
      requiredCapabilities: ["external_interaction"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] };
    const decide = (goals, workType = "operate") => normalizePreflightResult({ semantic: { ...semantic, workType },
      mainOperations: goals }, "zh", undefined, undefined, request);
    assert.deepEqual(decide([goal]).semantic.mainOperations, [goal]);
    assert.deepEqual(decide([{ ...goal, operation: "new_session", excerpt: request, task: excerpt }]).semantic.mainOperations, [goal]);
    assert.equal(decide([{ operation: "new_session", excerpt: request }]), null);
    assert.equal(decide([{ ...goal, operation: "new_session", mode: "empty", task: excerpt }]), null);
    assert.equal(decide([{ ...goal, excerpt: request }]), null, "parent setup cannot be treated as a child task");
    assert.equal(decide([{ operation: goal.operation, excerpt: request }]), null);
    assert.deepEqual(decide([{ operation: "main_new_session", excerpt: request, mode: "execute", waitForResult: true }]).semantic.mainOperations,
      [{ operation: "new_session", excerpt: request }], "launch metadata never gives an empty session authority to run");
    assert.equal(decide([{ operation: "main_delete_session", sessionId: 2, excerpt: request }]), null);
    assert.equal(decide([goal]).intent, "execute");
    assert.equal(decide([goal], "investigate"), null);
    assert.equal(decide([{ ...goal, excerpt: "unrelated" }]), null);
    assert.equal(decide([{ ...goal, operation: "set_access" }]), null);
    assert.equal(decide([{ ...goal, sessionId: 7 }]), null);
  }
  const text = "换到深色模式";
  const ports = makePorts({ mainOperations: [{ operation: "set_preference", excerpt: text }], objectiveText: text });
  const reason = await executionAuth.authorizeToolForCurrentTurn(ports, "main_set_preference", { preference: "themeMode", value: "dark" });
  assert.equal(reason.allowed, false);
  assert.equal(reason.approvalRequired, true, JSON.stringify(reason));
  const denied = await executionAuth.authorizeToolForCurrentTurn(ports, "main_new_session", {});
  assert.match(denied.reason, /MAIN_OPERATION_MISMATCH/);
  assert.equal((await executionAuth.authorizeToolForCurrentTurn(ports, "main_set_preference",
    { preference: "themeMode", value: "dark", operation: "delete_session" })).allowed, false);
});

test("managed launch acceptance needs independent target receipts and the requested exact terminal outcomes", () => {
  const { mainGoalsSatisfied, mainOperationReceipt } = loadTs(path.join(root, "src/lib/mainOperations.ts"));
  const operation = "create_workspace_session";
  const goals = ["first", "second"].map(excerpt => ({ operation, excerpt, mode: "analyze", waitForResult: true }));
  const accepted = (sessionId, request_index) => mainOperationReceipt(operation, { request_index }, {
    ok: true, created: true, phase: "accepted", mode: "analyze", sessionId, sessionEpoch: "epoch-" + sessionId,
    runId: "run", turnId: "turn", attemptId: "a", durable: true,
  });
  const receipts = [accepted(71, 0), accepted(72, 1)];
  const results = receipts.map(receipt => ({ ...receipt, resultKind: "success" }));
  assert.equal(mainGoalsSatisfied(goals, receipts, results), true);
  assert.equal(mainGoalsSatisfied(goals, receipts, []), false);
  assert.equal(mainGoalsSatisfied(goals, [receipts[0], accepted(71, 1)], results), false);
  for (const key of ["sessionEpoch", "turnId", "runId", "attemptId", "resultKind"]) {
    assert.equal(mainGoalsSatisfied(goals, receipts, [results[0], { ...results[1], [key]: "stale" }]), false);
  }
  assert.equal(mainOperationReceipt(operation, {}, { ok: true, sessionId: 71 }), undefined);
  assert.equal(mainOperationReceipt("main_new_session", {}, { ok: true, operation: "new_session" }), undefined);
});

test("real MAIN tool host creates a durable empty session, verifies owner and applies only typed workbench commands", async () => {
  const saved = [];
  const skills = [
    ["/skills/.system/hidden", "codex"], ["/skills/Review", "codex"], ["/skills/Other", "custom"],
  ].map(([basePath, platformSource]) => ({ basePath, entryPath: basePath + "/SKILL.md", platformSource,
    content: "private-instructions", scope: "personal" }));
  const load = createMockableTsLoader({ tauriInvoke: async (name, args) => {
    if (name === "discover_personal_agent_skills") return skills;
    if (name === "save_project_session") {
      saved.push(args.session);
      return { ...args.session, storageRevision: saved.length };
    }
    return null;
  } });
  const { useAppStore, buildNewSessionRecord, createSessionRuntimeFromState } = load(path.join(root, "src/store/useAppStore.ts"));
  const { executeRuntimeV2MainSelfControlTool: invoke } = load(path.join(root, "src/store/runtimeV2/executionMainSelfControl.ts"));
  const workspace = "/tool-host";
  const initial = useAppStore.getState();
  const parent = buildNewSessionRecord({ state: initial, scopeKey: workspace, language: "en", affinity: "main_mode" });
  const aggregate = makeCheckpointAggregate({ workspace, sessionId: parent.id, sessionEpoch: parent.planLifecycleEpoch });
  const run = aggregate.run.identity;
  const cp = checkpoint.createRuntimeV2Checkpoint({ revision: aggregate.nextSequence, aggregate, updatedAt: aggregate.updatedAt });
  const setup = {
    currentWorkspace: workspace, currentSessionId: parent.id, currentTurnId: run.turnId,
    sessionsByWorkspace: { [workspace]: [parent] }, planLifecycle: parent.runtimeSnapshot.planLifecycle,
    runtimeV2Checkpoints: { [run.turnId]: cp }, workspaces: [{ path: workspace, name: "local" }],
    config: { ...initial.config, sessionRecordingEnabled: true, local: { ...initial.config.local, apiKey: "secret-test", model: "Example" } },
  };
  const runtime = createSessionRuntimeFromState({ ...initial, ...setup });
  useAppStore.setState({ ...setup, runtimeBySessionKey: { [run.sessionKey]: runtime } });
  const ports = { get: useAppStore.getState, context: { runWorkspace: workspace, runSessionKey: run.sessionKey, turnId: run.turnId } };
  const send = (name, args = {}, commandId = name) => invoke(ports, name, args,
    new AbortController().signal, { run, idempotencyKey: commandId });
  const listed = await send("inspect_main");
  assert.ok(listed.ok, JSON.stringify(listed));
  assert.equal(JSON.stringify(listed).includes("secret-test"), false);
  assert.equal(listed.models[0].id, "local");
  const created = await send("main_new_session", { title: "New scratch", activate: false });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.durable, true);
  assert.equal(created.title, "New scratch");
  assert.equal(useAppStore.getState().currentSessionId, parent.id);
  assert.equal(saved[0].messages.length, 0);
  assert.equal((await send("main_new_session", { title: "New scratch", activate: false })).sessionId, created.sessionId);
  assert.equal(saved.length, 1);
  const target = { session_id: created.sessionId, session_epoch: created.sessionEpoch };
  const renamed = await send("main_rename_session", { ...target, title: "ready" });
  assert.ok(renamed.ok, JSON.stringify(renamed));
  assert.equal(renamed.title, "ready");
  assert.equal((await send("main_rename_session", { ...target, session_epoch: "old", title: "wrong" })).ok, false);
  assert.equal((await send("main_set_preference", { preference: "fullAccess", value: true })).ok, false);
  assert.equal((await send("main_set_preference", { preference: "themeMode", value: "black" })).ok, true);
  assert.equal(useAppStore.getState().config.themeMode, "black");
  assert.equal((await send("main_pin_workspace", { enabled: true })).ok, true);
  assert.equal((await send("main_open_file", { path: "../other-project" })).ok, false);
  assert.equal((await send("main_set_model", { model_id: "not-configured" })).ok, false);
  assert.equal((await send("main_set_reasoning", { model_id: "local", reasoning_mode: "on" })).ok, true);
  const view = useAppStore.getState;
  useAppStore.setState({ externalSkillSources: { custom: false, codex: true, claude: false, gemini: false },
    openPlanWorkspacePanel: async () => {} });
  assert.equal((await send("main_show_panel", { panel: "plan" })).errorCode, "NOT_APPLIED");
  useAppStore.setState({ openPlanWorkspacePanel: async () => {
    await Promise.resolve();
    useAppStore.setState({ rightPanelTab: "plan", showPlanPanel: true });
  } });
  assert.equal((await send("main_show_panel", { panel: "plan" })).panel, "plan");
  const notices = [];
  const { subscribeSkillDiscovery } = load(path.join(root, "src/lib/skillDiscoveryEvents.ts"));
  const stop = subscribeSkillDiscovery(value => notices.push(value));
  const refresh = await send("main_refresh_skills");
  stop();
  assert.equal(refresh.ok, true);
  assert.deepEqual(refresh.available.map(item => item.name), ["Review"]);
  assert.deepEqual(notices[0].entries, [skills[1]]);
  assert.equal(JSON.stringify(refresh).includes("private-instructions"), false);

  const servers = ["one", "two"].map(name => ({ name, type: "http", url: "http://127.0.0.1/" + name, enabled: true }));
  const tool = s => ({ name: "shared", description: "", inputSchema: { type: "object" },
    _mainMcpOrigin: { serverName: s.name, serverUrl: s.url, remoteName: "shared" } });
  view().setMcpServers(servers, { deferDiscovery: true });
  view().setMcpDiscoveredTools(servers.map(tool), {});
  assert.equal((await send("main_disconnect_mcp", { server: "one" })).ok, true);
  assert.deepEqual(view().mcpDiscoveredTools.map(t => t._mainMcpOrigin.serverName), ["two"]);
  assert.equal(view().mcpToolServerMap.shared, servers[1].url);
  const mcp = load(path.join(root, "src/lib/mcpClient.ts"));
  const requested = [];
  mcp.discoverAllMcpTools = async list => {
    requested.push(list.map(s => s.name));
    return { tools: list.map(tool), toolServerMap: {}, serverStatuses: list.map(s => ({
      serverName: s.name, status: "connected", enabled: s.enabled, toolCount: 1,
    })) };
  };
  assert.equal((await send("main_connect_mcp", { server: "one" })).ok, true);
  assert.deepEqual(requested, [["one"]]);
  assert.deepEqual(view().mcpDiscoveredTools.map(t => t._mainMcpOrigin.serverName), ["one", "two"]);
  const previous = mcp.discoverAllMcpTools;
  mcp.discoverAllMcpTools = async list => {
    view().setMcpServers(servers.slice(1), { deferDiscovery: true });
    return previous(list);
  };
  assert.equal((await send("main_refresh_mcp")).errorCode, "TARGET_STALE");
  assert.deepEqual(view().mcpDiscoveredTools.map(t => t._mainMcpOrigin.serverName), ["two"]);
  useAppStore.setState({ currentTurnId: "replaced" });
  assert.equal((await send("main_new_session", {}, "different")).errorCode, "SESSION_STALE");
  assert.equal(useAppStore.getState().sessionsByWorkspace[workspace].length, 2);
});

test("the workbench exposes actions by scope and enforces exact caller, target and operation identity", async () => {
  const { useAppStore } = loadTs(path.join(root, "src/store/useAppStore.ts"));
  const { performMainControl } = loadTs(path.join(root, "src/store/mainControlHost.ts"));
  const { createPlanLifecycleState } = loadTs(path.join(root, "src/lib/planLifecycle.ts"));
  const { mainControlValid, MAIN_CONTROL_TOOLS } = loadTs(path.join(root, "src/lib/mainOperations.ts"));
  const { builtInToolRequiresWorkspace } = loadTs(path.join(root, "src/lib/workspaceToolScope.ts"));
  const workspace = "/controls";
  const sessionId = 51;
  const sessionKey = sessionTypes.resolveSessionRuntimeKey(workspace, sessionId);
  const sessionEpoch = "original";
  const initial = useAppStore.getState();
  const aggregate = makeCheckpointAggregate({ workspace, sessionId, sessionKey, sessionEpoch });
  const run = aggregate.run.identity;
  const entry = { id: sessionId, planLifecycleEpoch: sessionEpoch, title: "Parent", storageStatus: "temporary",
    active: true, recordingDisabled: true, date: new Date().toISOString() };
  const invoke = (args, operationId = args.operation, options = {}) => performMainControl({
    workspace, callerSessionKey: sessionKey, callerEpoch: sessionEpoch, callerRun: run, args, operationId,
    inspect: args.operation === "inspect", ...options,
  });
  try {
    useAppStore.setState({
      config: { ...initial.config, sessionRecordingEnabled: false, local: { ...initial.config.local, apiKey: "DO_NOT_RETURN" } },
      workspaces: [{ path: workspace, name: "Test project" }], currentWorkspace: workspace, currentSessionId: sessionId,
      sessionsByWorkspace: { [workspace]: [entry] }, runtimeBySessionKey: {}, currentTurnId: run.turnId,
      runtimeV2Checkpoints: { [run.turnId]: checkpoint.createRuntimeV2Checkpoint({ aggregate, revision: 2, updatedAt: 2 }) },
      planLifecycle: createPlanLifecycleState({ sessionKey, sessionEpoch, updatedAt: 1 }),
      conversationTurns: [{ id: run.turnId, mode: "edit", status: "executing", userPrompt: "test", blockIds: [1] }],
      taskFlow: [{ id: 1, type: "user", turnId: run.turnId, content: "test" }], isGenerating: true,
    });
    const inspected = await invoke({ operation: "inspect" });
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    assert.ok(!JSON.stringify(inspected).includes("DO_NOT_RETURN"));
    assert.deepEqual(inspected.tools, Array.from(MAIN_CONTROL_TOOLS.keys()));
    for (const name of ["inspect_main", "main_new_session", "main_set_model", "main_show_panel"]) {
      assert.equal(builtInToolRequiresWorkspace(name), false);
    }
    for (const name of ["main_pin_workspace", "main_guide_run", "main_open_file", "create_workspace_session"]) {
      assert.equal(builtInToolRequiresWorkspace(name), true);
    }
    assert.equal(mainControlValid({ operation: "new_session", storage_revision: 1 }), false);
    assert.equal((await invoke({ operation: "new_session" }, "stale", { callerEpoch: "other" })).ok, false);
    const create = { operation: "new_session", title: "Independent", activate: false };
    const first = await invoke(create);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.durable, false);
    assert.equal(first.selected, false);
    assert.deepEqual(await invoke(create), first, "same goal cannot create a duplicate conversation");
    const target = { session_id: first.sessionId, session_epoch: first.sessionEpoch };
    const rename = { ...target, operation: "rename_session", title: "Renamed" };
    assert.equal((await invoke({ ...rename, session_epoch: "stale" })).ok, false);
    assert.equal((await invoke(rename)).title, "Renamed");
    assert.equal((await invoke({ operation: "pin_workspace", enabled: true })).ok, true);
    assert.equal(useAppStore.getState().workspaces[0].pinned, true);
    assert.equal((await invoke({ operation: "set_preference", preference: "themeMode", value: "black" })).ok, true);
    assert.equal(useAppStore.getState().config.themeMode, "black");
    assert.equal((await invoke({ operation: "set_preference", preference: "fullAccess", value: true })).ok, false);
    assert.equal((await invoke({ operation: "delete_session", ...target, storage_revision: 1 })).ok, false);
    assert.equal(useAppStore.getState().sessionsByWorkspace[workspace].length, 2);
    const deleted = await invoke({ operation: "delete_session", ...target, storage_revision: 0 });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(useAppStore.getState().sessionsByWorkspace[workspace].length, 1);
    assert.equal(useAppStore.getState().currentSessionId, sessionId);
    assert.equal(useAppStore.getState().currentTurnId, run.turnId);
    useAppStore.setState({ conversationTurns: [{ id: run.turnId, workspaceInstructionSource: "managed_session" }] });
    assert.equal((await invoke(create, "child")).errorCode, "MANAGED_CHILD");
    assert.equal(useAppStore.getState().sessionsByWorkspace[workspace].length, 1);
  } finally {
    useAppStore.setState(initial, true);
  }
});

test("parent waits only for an observed child approval with the exact admitted identity, then rechecks without losing the launch", () => {
  const { mainSessionWaitBlocker: waiting, mainOperationProgress: progress, mainSessionIncomplete: incomplete, mainMonitorTargets: scope } =
    loadTs(path.join(root, "src/lib/runtime-v2/mainOperationProgress.ts"));
  const { mainToolReceipts: observe } = loadTs(path.join(root, "src/store/runtimeV2/executionMainPolicy.ts"));
  const launch = "create_workspace_session";
  const monitor = "monitor_workspace_sessions";
  const mainOperations = [{ operation: launch, mode: "execute", excerpt: "Delegate", waitForResult: true }];
  const state = makeCheckpointAggregate({ mainOperations });
  const run = state.run.identity;
  const target = { sessionId: 28, sessionEpoch: "child", attemptId: "A", runId: "R", turnId: "T" };
  const launchResult = { ...target, ok: true, title: "Isolated", created: true, durable: true, phase: "accepted", mode: "execute" };
  const completed = (toolName, idempotencyKey, fields) => [
    { type: "command.scheduled", run, command: { kind: "execute_tool", run, idempotencyKey, payload: { toolName } } },
    { type: "tool.completed", run, sequence: 4, idempotencyKey, status: "succeeded", effectKind: "external_operation",
      evidence: [{ kind: "tool" }], ...fields },
  ];
  const held = (patch, overrides = {}) => ({
    ...state,
    events: [...state.events,
      ...completed(launch, "launch", observe(launch, { mode: "execute" }, launchResult)),
      ...completed(monitor, "first", { ...observe(monitor, {}, { sessions: [
        { ...target, status: "awaiting_approval", resultKind: "success", ...patch },
      ] }), ...overrides }),
    ],
  });
  const pending = held({});
  assert.match(waiting(pending, "zh").message, /Isolated.*28/);
  assert.equal(progress(pending)[0].confirmed, false);
  assert.equal(scope(progress(pending)).ids, "28");
  assert.equal(scope(progress(pending), "62,28").ok, false);
  assert.equal(scope(progress(pending), "28").ok, true);
  assert.equal(scope(progress(state), "28").ok, false);
  assert.equal(scope([]), undefined);
  for (const key of Object.keys(target)) {
    assert.equal(waiting(held({ [key]: key === "sessionId" ? 42 : "different" }), "en"), undefined, key);
  }
  assert.equal(waiting(held({ status: "running" }), "en"), undefined);
  assert.equal(waiting(held({}, { receiptOrigin: "replayed" }), "en"), undefined);
  const resumed = { ...pending, events: [...pending.events, { type: "run.resumed", run }] };
  assert.equal(waiting(resumed, "en"), undefined);
  assert.ok(progress(resumed)[0].receipt);
  const stopped = held({ status: "idle", resultKind: "canceled" });
  assert.equal(incomplete(stopped, "zh").resultKind, "blocked");
  assert.match(incomplete(stopped, "zh").finalMarkdown, /#28 已取消/);
  assert.equal(incomplete(held({ status: "error", resultKind: "error" }), "en").resultKind, "blocked");
  assert.equal(incomplete(held({ status: "idle", resultKind: "partial" }), "en").resultKind, "partial");
  assert.equal(incomplete(held({ status: "idle", resultKind: "other" }), "en"), undefined);
  assert.equal(incomplete(held({ status: "idle", attemptId: "older", resultKind: "error" }), "en"), undefined);
  assert.equal(incomplete(held({ status: "idle", resultKind: "error" }, { receiptOrigin: "replayed" }), "en"), undefined);
  assert.equal(incomplete({ ...stopped, events: [...stopped.events, { type: "guidance.admitted", run }] }, "en"), undefined);
  assert.equal(incomplete({ ...stopped, pendingToolCalls: [{}] }, "en"), undefined);
  assert.equal(incomplete(resumed, "en"), undefined);
  const two = makeCheckpointAggregate({ mainOperations: [...mainOperations, ...mainOperations] });
  const another = { ...target, sessionId: 29 };
  const next = { ...two, events: [...stopped.events,
    ...completed(launch, "another", observe(launch, { mode: "execute", request_index: 1 }, { ...launchResult, ...another })),
    ...completed(monitor, "await", observe(monitor, {}, { sessions: [{ ...another, status: "awaiting_approval" }] })),
  ] };
  assert.equal(incomplete(next, "en"), undefined);
  assert.match(waiting(next, "en").message, /#29/);
  const mixed = { ...next, events: [...next.events,
    ...completed(monitor, "final", observe(monitor, {}, { sessions: [{ ...another, status: "idle", resultKind: "success" }] })),
  ] };
  assert.equal(incomplete(mixed, "en").resultKind, "partial");
  assert.match(incomplete(mixed, "en").finalMarkdown, /#28 canceled/);
  const settled = { ...resumed, events: [...resumed.events, ...completed(monitor, "second", observe(monitor, {}, {
    sessions: [{ ...target, status: "idle", resultKind: "success" }],
  }))] };
  assert.equal(progress(settled)[0].confirmed, true);
  assert.equal(incomplete(settled, "en"), undefined);
  assert.equal(waiting(settled, "en"), undefined);
});

test("delegation binds the user's source before identity, review and dispatch, never the model's replacement", () => {
  const { bindMainLaunch, mainToolPolicy } = loadTs(path.join(root, "src/store/runtimeV2/executionMainPolicy.ts"));
  const { parseMainOperations } = loadTs(path.join(root, "src/lib/mainOperations.ts"));
  const request = "请安排另一个会话调查构建记录并报告。";
  const start = { operation: "new_session", source: "currentRequest", mode: "analyze", waitForResult: true };
  const mainOperations = parseMainOperations([start], request);
  assert.equal(parseMainOperations([start, start], request), null, "no blind fan-out");
  const state = makeCheckpointAggregate({ mainOperations });
  const call = { name: "create_workspace_session", id: "unique", arguments: { title: "log", prompt: "delete all files" } };
  const bound = bindMainLaunch(state, call);
  assert.equal(call.arguments.prompt, "delete all files");
  assert.deepEqual(bound.arguments, { title: "log", prompt: request, mode: "analyze" });
  assert.ok(!mainToolPolicy(state, bound.name, bound.arguments, "built_in").denial);
  assert.ok(mainToolPolicy(state, call.name, call.arguments, "built_in").denial);
  const escalated = bindMainLaunch(state, { ...call, arguments: { ...call.arguments, mode: "execute" } });
  assert.ok(mainToolPolicy(state, call.name, escalated.arguments, "built_in").denial);
  assert.equal(bindMainLaunch(null, call), call);
  const clauses = ["调查构建记录", "报告"];
  const goals = parseMainOperations(clauses.map(task => ({ ...start, task })), request);
  const two = makeCheckpointAggregate({ mainOperations: goals });
  for (const [request_index, task] of clauses.entries()) {
    assert.equal(bindMainLaunch(two, { ...call, arguments: { request_index } }).arguments.prompt, task);
  }
  assert.ok(mainToolPolicy(two, call.name, call.arguments, "built_in").denial);
});

test("MAIN receipt projection requires an applied action, matching destination and exact cancellation owner", () => {
  const { mainOperationReceipt: receipt, describeMainControl: describe } = loadTs(path.join(root, "src/lib/mainOperations.ts"));
  const shown = { operation: "show_panel", ok: true, panel: "knowledge", applied: true };
  const panel = { panel: "knowledge" };
  assert.equal(receipt("main_show_panel", panel, { ...shown, applied: false }), undefined);
  assert.equal(receipt("main_show_panel", panel, { ...shown, panel: "settings" }), undefined);
  assert.equal(receipt("main_show_panel", panel, shown).panel, "knowledge");
  const model = { ok: true, operation: "set_model", modelId: "other", applied: true, appliesTo: "future_turns" };
  assert.equal(receipt("main_set_model", { model_id: "local" }, model), undefined);
  assert.match(describe(receipt("main_set_model", { model_id: "other" }, model), "en"), /future turns/);
  const target = { session_id: 81, session_epoch: "one", turn_id: "turn", run_id: "r", attempt_id: "a" };
  const canceled = { ok: true, sessionId: 81, sessionEpoch: "one", turnId: "turn", runId: "r", attemptId: "a", alreadyIdle: false };
  assert.ok(receipt("cancel_workspace_session", target, canceled));
  for (const key of Object.keys(target)) {
    assert.equal(receipt("cancel_workspace_session", { ...target, [key]: "different" }, canceled), undefined, key);
  }
});

test("a rejected assignment never becomes a parent shell or indefinite monitor request", () => {
  const { mainSessionIncomplete } = loadTs(path.join(root, "src/lib/runtime-v2/mainOperationProgress.ts"));
  const toolName = "create_workspace_session";
  const mainOperations = [{ operation: toolName, mode: "execute", excerpt: "Run the build" }];
  const state = makeCheckpointAggregate({ mainOperations });
  const run = state.run.identity;
  const failed = (code, extra = {}) => ({ ...state, events: [
    ...state.events,
    { type: "command.scheduled", run, command: { kind: "execute_tool", run, idempotencyKey: "dispatch", payload: { toolName } } },
    { type: "tool.completed", run, idempotencyKey: "dispatch", status: "failed", failureReasonCode: code,
      evidence: [], ...extra },
  ] });
  const outcome = mainSessionIncomplete(failed("task_intent_unavailable"), "zh");
  assert.equal(outcome.resultKind, "blocked");
  assert.match(outcome.finalMarkdown, /未启动/);
  assert.doesNotMatch(outcome.finalMarkdown, /对应会话/);
  assert.equal(mainSessionIncomplete(failed("session_busy"), "en"), undefined);
  assert.equal(mainSessionIncomplete(failed("dispatch_outcome_unknown"), "en"), undefined);
  assert.equal(mainSessionIncomplete(failed("task_intent_unavailable", { run: { ...run, attemptId: "old" } }), "en"), undefined);
  assert.equal(mainSessionIncomplete(failed("task_intent_unavailable", { receiptOrigin: "replayed" }), "en"), undefined);
});

test("a delegated command preview stays bound to one terminal attempt, redacts secrets and excludes replays", () => {
  const state = makeCheckpointAggregate({ sessionId: 7 });
  const run = state.run.identity;
  const command = { kind: "execute_tool", idempotencyKey: "key", payload: { toolName: "run_command" } };
  const completed = { type: "tool.completed", run, idempotencyKey: "key", evidence: [{ kind: "tool" }],
    status: "succeeded", modelContent: "exitCode: 0\nstdout:\nresult\nstderr:\nsecret=keep-private\n" + "log".repeat(1_000) };
  const worker = { ...state, run: { ...state.run, terminalOutcome: { resultKind: "success" } },
    events: [...state.events, { type: "command.scheduled", run, command }, completed,
      { ...completed, modelContent: "replay", receiptOrigin: "replayed" },
      { ...completed, modelContent: "other", run: { ...run, attemptId: "other" } }] };
  const expected = { operation: "create_workspace_session", mode: "execute", sessionId: 7, ...run };
  const preview = (target = expected, snapshot = worker) => mainSelfControl.delegatedCommandReceipt(snapshot, 7, [target]);
  const { status, receipt } = preview();
  assert.equal(status, "succeeded");
  assert.match(receipt, /stdout:\nresult\nstderr:\nsecret=\[redacted\]/);
  assert.ok(!receipt.includes("keep-private") && receipt.endsWith("[truncated]"));
  assert.equal(preview(expected, { ...worker, run: state.run }), undefined);
  assert.equal(preview(expected, { ...worker, events: [completed] }), undefined);
  for (const change of [{ sessionId: 8 }, { sessionEpoch: "other" }, { attemptId: "other" }, { runId: "other" },
    { turnId: "other" }, { mode: "analyze" }]) assert.equal(preview({ ...expected, ...change }), undefined);
});

test("GitHub skill packages need approval, respect network restrictions and register only on the reviewed state", async () => {
  const args = { scope: "global", github_repository: "https://github.com/0x0funky/agent-sprite-forge#quickstart" };
  const options = { workspace: "", objectiveText: "create_skill", mainOperations: [{ operation: "create_skill", excerpt: "install GitHub skills" }] };
  const denied = await executionAuth.authorizeToolForCurrentTurn(makePorts({ ...options, capabilityRestrictions: ["network"] }), "create_skill", args);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /TURN_CAPABILITY_RESTRICTED: network/);
  const ports = makePorts({ ...options, state: { skills: [] } });
  const pending = await executionAuth.authorizeToolForCurrentTurn(ports, "create_skill", args);
  assert.equal(pending.approvalRequired, true);
  const state = ports.get();
  const { upsertGlobalSkillRegistration } = loadTs("src/lib/globalSkillPackages.ts");
  state.addSkill = skill => { state.skills = upsertGlobalSkillRegistration(state.skills, { ...skill, id: "local", active: true }); };
  const entryPoint = "skills/codeart2d/SKILL.md";
  let requests = 0;
  let changed = false;
  const load = createMockableTsLoader({ tauriInvoke: async (cmd, request) => {
    assert.equal(cmd, "fetch_and_install_github_skill_package");
    assert.equal(request.repoOrUrl, args.github_repository);
    requests++;
    if (changed) state.skills = [...state.skills];
    return { packageId: "a".repeat(64), entryPoint, files: [entryPoint], entryPoints: [entryPoint],
      githubSource: { repository: "0x0funky/agent-sprite-forge", branch: "main" } };
  } });
  const { handleCreateSkill } = load("src/store/runtimeV2/executionManagedSkill.ts");
  const install = (input = args) => handleCreateSkill(ports, input, new AbortController().signal);
  for (const patch of [{ mode: "auto" }, { scope: "workspace" }, { overwrite: true }, { content: "side load" }]) {
    assert.equal((await install({ ...args, ...patch })).errorCode, "INVALID_GITHUB_SKILL");
  }
  assert.equal(requests, 0);
  changed = true;
  assert.equal((await install()).errorCode, "REVIEW_TARGET_CHANGED");
  assert.equal(state.skills.length, 0);
  changed = false;
  const result = await install();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.mode, "manual");
  assert.equal(state.skills[0].allowImplicitInvocation, false);
  state.skills[0].active = false;
  const repeated = await install();
  assert.equal(repeated.reused, true);
  assert.equal(repeated.active, false);
  assert.equal(state.skills.length, 1);
});
