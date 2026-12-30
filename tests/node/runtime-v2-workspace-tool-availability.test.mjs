import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const fileReads = [];
const shellChecks = [];
const load = createTsModuleLoader({
  "../../lib/ipc": {
    shellPermissionPreflight: async (command, workspace, options) => {
      shellChecks.push({ command, workspace, options });
      return { command, decision: "allow", riskLevel: "low", segmentDecisions: [] };
    },
  },
  "./ipc": {
    getChatTempRoot: async sessionKey => `/chat/${sessionKey}`,
    readFile: async (path, workspace) => { fileReads.push({ path, workspace }); return "attached bytes"; },
    ingestAttachmentFile: async () => ({ path: ".MAIN-chat-attachments/approved.txt", workspace: "/chat/approved" }),
  },
});
const runtime = load("src/lib/runtime-v2/index.ts");
const auth = load("src/store/runtimeV2/executionAuthorizationContext.ts");
const { authorizeToolForCurrentTurn } = load("src/store/runtimeV2/executionAuthorization.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const discovery = load("src/lib/toolSearch.ts");
const { executeTool } = load("src/lib/toolExecutor.ts");
const projectTools = ["glob_search", "grep_search", "replace_in_file", "write_file", "apply_patch", "run_command", "run_isolated_test", "get_project_skeleton", "git_status", "browser_evaluate", "computer_use"];
const attachmentTools = ["read_file", "read_document", "analyze_tabular_document", "query_tabular_document"];
const globalReads = ["list_directory", "grep_search", "get_file_outline"];
const globalActions = ["run_command", "write_file", "replace_in_file", "delete_workspace_path"];
let ordinal = 0;
const sessions = [];
test.afterEach(() => { for (const session of sessions.splice(0)) discovery.clearUnlockedToolsForSession(session); fileReads.length = 0; shellChecks.length = 0; });

function fixture(workspace, { objective = "Inspect the current service.", web = true, mcp = [], strategy = "execute", approvalRequiredCapabilities = [], capabilityRestrictions = [], mutableWorkspace = "/different-live-project", globalAccess = false, completionRequirement } = {}) {
  const sessionId = ++ordinal;
  const sessionKey = globalAccess ? `__MAIN_GLOBAL_CHAT__:${sessionId}` : `scope-availability-${sessionId}`;
  sessions.push(sessionKey);
  const turn = { workspaceKey: workspace || "__MAIN_GLOBAL_CHAT__", sessionKey, sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
  const run = { sessionKey, sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = runtime.transition(null, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn, strategy, approvalRequiredCapabilities, capabilityRestrictions, objective, ...(completionRequirement && { completionRequirement }), acceptanceCriteria: [], constraints: [] });
  aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "observing" });
  const command = { run, kind: "request_model", idempotencyKey: "model", phase: "observing", payload: { mode: strategy } };
  aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 2, eventId: "request", at: 3, run, command });
  const state = { currentWorkspace: mutableWorkspace, config: {}, webSearchEnabled: web, webSearchProvider: "bing",
    mcpServers: [{ name: "Fixture", url: "http://fixture.invalid/mcp", type: "http", enabled: true }],
    mcpDiscoveredTools: mcp, mcpToolServerMap: {},
    runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate, revision: 3, updatedAt: 3 }) } };
  const ports = { get: () => state, live: createRuntimeV2LiveExecutionState(), context: {
    turnId: "turn", runWorkspace: workspace, runSessionKey: sessionKey, runtimeRunIntent: strategy, phaseLanguage: "en",
    networkRead: { enabled: web, provider: "bing" },
    turnInputContextSignals: { attachedFilePaths: [".MAIN-chat-attachments/brief.txt"], mentionedFilePaths: [], imageParts: 0 },
  } };
  if (globalAccess) {
    Object.assign(state, { currentWorkspace: "", currentSessionId: sessionId, autoApproveTools: true, fullAccess: true,
      autoApproveToolScopes: ["local_file_read", "shell"],
      planLifecycle: { sessionKey, sessionEpoch: run.sessionEpoch }, harnessRunMarker: { ...run, status: "running" },
      currentTurnExecutionConsent: { turnId: run.turnId, granted: true } });
    ports.context.turnInputContextSignals.attachedFilePaths = [];
    if (strategy === "chat") ports.context.runtimeRunIntent = "respond";
    Object.assign(ports.context, { runScopeKey: turn.workspaceKey, runSessionId: sessionId, runSessionEpoch: run.sessionEpoch,
      globalChatRoot: "/home/fixture", fullAccess: true });
  }
  return { state, ports, command, sessionKey, authorization: () => auth.authorizationFor(ports),
    definitions: () => auth.providerToolDefinitionsForCommand(ports, command),
    selected: () => auth.providerToolDefinitionsForCommand(ports, command).map(tool => tool.function.name) };
}

test("workspace Analyze and Execute offer the optional checklist directly without exposing it to attachment-only reads", () => {
  const f = fixture("/repo");
  for (const mode of ["execute", "validate"]) {
    const definitions = auth.providerToolDefinitionsForCommand(f.ports, { ...f.command, payload: { mode } });
    assert.ok(definitions.some(tool => tool.function.name === "update_tasks"), mode);
    assert.doesNotMatch(definitions.find(tool => tool.function.name === "tool_search").function.description, /update_tasks/);
  }
  assert.ok(fixture("/repo", { strategy: "analyze" }).selected().includes("update_tasks"));
  const attachments = fixture("", { strategy: "analyze" });
  discovery.unlockToolsForSession(attachments.sessionKey, ["update_tasks"]);
  assert.ok(!attachments.selected().includes("update_tasks"));
});

test("Execute advertises questions directly, discovers contracts on demand and keeps permission scope", () => {
  const f = fixture("/repo");
  const auth = f.authorization();
  const initial = f.selected();
  assert.ok(initial.includes("tool_search"));
  const description = () => f.definitions().find(tool => tool.function.name === "tool_search").function.description;
  assert.match(description(), /record_execution_contract.*staged delegation/);
  assert.doesNotMatch(description(), /ask_user_questions/);
  assert.ok(initial.includes("ask_user_questions"));
  assert.ok(load("src/store/runtimeV2/executionAuthorizationContext.ts")
    .providerToolDefinitionsForCommand(f.ports, { ...f.command, payload: { mode: "validate" } })
    .some(tool => tool.function.name === "ask_user_questions"));
  const analyze = fixture("/repo", { strategy: "analyze" }).selected();
  assert.ok(!analyze.includes("ask_user_questions"));
  const restricted = fixture("/repo", { capabilityRestrictions: ["workspace_write"] }).selected();
  for (const tool of ["write_file", "replace_in_file", "apply_patch", "delete_workspace_path"]) {
    assert.ok(initial.includes(tool));
    assert.ok(!analyze.includes(tool));
    assert.ok(!restricted.includes(tool));
  }
  const name = "record_execution_contract";
  assert.ok(!initial.includes(name));
  const result = JSON.parse(discovery.executeToolSearch({ query: name, limit: 1 }, {
    sessionKey: f.sessionKey, toolCatalog: auth.toolCatalog,
  }));
  assert.deepEqual(result.newlyUnlocked, [name]);
  assert.ok(f.selected().includes(name));
  assert.ok(!description().includes(name), "no duplicate discovery hint once the tool is visible");
  assert.strictEqual(auth, f.authorization());
  assert.ok(!fixture("/repo").selected().includes(name));
});

test("discovery follows the issuing request, run, and current permissions even for a previously loaded tool", () => {
  for (const strategy of ["execute", "analyze"]) {
    const f = fixture("/repo", { strategy, capabilityRestrictions: ["command"] });
    discovery.unlockToolsForSession(f.sessionKey, ["run_command", "write_file", "record_execution_contract"]);
    assert.equal(auth.discoverableRuntimeV2ToolNames(f.ports, "old-run").size, 0);
    const names = auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId);
    assert.ok(names.has("get_project_skeleton"));
    assert.ok(!names.has("run_command"));
    assert.ok(names.has("update_tasks"));
    for (const tool of ["write_file", "record_execution_contract"]) {
      assert.equal(names.has(tool), strategy === "execute", tool);
    }
  }
});

test("review guidance stays on the affected schema without changing the catalog or another session", () => {
  const reviewed = fixture("/repo", { approvalRequiredCapabilities: ["workspace_read"] });
  const plain = fixture("/repo");
  const description = (f, name) => auth.providerToolDefinitionsForCommand(f.ports, f.command)
    .find(tool => tool.function.name === name).function.description;
  assert.match(description(reviewed, "read_file"), /request approval/);
  assert.equal(description(reviewed, "write_file"), description(plain, "write_file"));
  assert.equal(description(plain, "read_file"), reviewed.authorization().toolDefinitions
    .find(tool => tool.function.name === "read_file").function.description);
});

test("a search miss does not direct a restricted model toward unavailable commands or a different workflow", () => {
  const f = fixture("/repo", { strategy: "analyze", capabilityRestrictions: ["command"] });
  const wire = discovery.executeToolSearch({ query: "deployment_fixture" }, {
    sessionKey: f.sessionKey, toolCatalog: f.authorization().toolCatalog,
    availableToolNames: auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId),
  });
  assert.equal(JSON.parse(wire).matchedCount, 0);
  assert.doesNotMatch(wire, /run_command|write_file|提交计划/);
});

test("attachment-only delivery cannot borrow a live project or Full Access for commands or mutations", async () => {
  const completionRequirement = { kind: "requested_operation", channel: "artifact" };
  const withFile = fixture("", { completionRequirement });
  assert.ok(withFile.selected().includes("read_file"), "explicit file inputs retain their normal read permissions");
  for (const f of [fixture("", { globalAccess: true, completionRequirement }), fixture("/repo", { completionRequirement })]) {
    const discoveryNames = auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId);
    assert.ok(f.selected().includes("create_artifact"));
    if (!f.ports.context.runWorkspace) {
      assert.equal(discoveryNames.has("read_file"), false, "a Skill cannot authorize a local path");
      const command = { ...f.command, kind: "execute_tool", payload: { toolName: "read_file" } };
      const denied = await authorizeToolForCurrentTurn(f.ports, "read_file", { path: "/unrequested" }, { command, target: "/unrequested" });
      assert.equal(denied.allowed, false);
      assert.match(denied.reason, /load_skill/);
    }
    for (const name of ["write_file", "run_command", "create_skill", "main_new_session"]) {
      assert.equal(discoveryNames.has(name), false, name);
      const command = { ...f.command, kind: "execute_tool", payload: { toolName: name } };
      const denied = await authorizeToolForCurrentTurn(f.ports, name, {}, { command, target: "unexpected" });
      assert.equal(denied.allowed, false);
    }
  }
  assert.deepEqual(shellChecks, []);
  assert.equal(fixture("/repo", { strategy: "analyze" }).selected().includes("create_artifact"), false);
});

test("global catalog omits workspace-only built-ins using the frozen Run scope", () => {
  const f = fixture("");
  const catalog = f.authorization().toolCatalog;
  for (const name of projectTools) assert.equal(catalog.lookup(name).status, "unknown", `${name} cannot run without a workspace`);
  for (const name of attachmentTools) assert.equal(catalog.lookup(name).status, "resolved", `${name} still serves explicit files`);
  assert.equal(catalog.lookup("record_execution_contract").status, "resolved", "this patch does not invent a new control-tool policy");
});

test("global Execute advertises enabled web reads directly without guessing language or a tool-search keyword", () => {
  const f = fixture("");
  const selected = f.selected();
  for (const name of ["web_search", "web_fetch", "read_file", "tool_search"]) assert.ok(selected.includes(name), name);
  for (const name of projectTools) assert.ok(!selected.includes(name), name);
});

test("Global Chat Full Access exposes only file and shell tools and uses the authorized home for preflight", async () => {
  const f = fixture("", { globalAccess: true });
  const base = fixture("").authorization().toolCatalog.entries.map(entry => entry.exposedName);
  const extra = f.authorization().toolCatalog.entries.map(entry => entry.exposedName).filter(name => !base.includes(name));
  assert.deepEqual(extra.sort(), [...globalReads, ...globalActions].sort());
  const discoverable = auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId);
  discovery.unlockToolsForSession(f.sessionKey, [...projectTools, ...extra]);
  const selected = f.selected();
  for (const name of [...new Set([...projectTools, ...extra])]) {
    assert.equal(discoverable.has(name), extra.includes(name), name);
    assert.equal(selected.includes(name), extra.includes(name), name);
  }
  const path = "/other/cache/index.json";
  const fileCall = name => authorizeToolForCurrentTurn(f.ports, name, { path },
    { command: { ...f.command, kind: "execute_tool" }, target: path });
  for (const name of [...globalReads, "write_file", "replace_in_file"]) assert.equal((await fileCall(name)).allowed, true, name);
  assert.equal((await fileCall("delete_workspace_path")).approvalRequired, true);
  const cwd = "/other/cache";
  const commands = [["execute_tool", "du -sk ."], ["execute_validation", "node --test"]];
  for (const [kind, command] of commands) {
    const scoped = { command: { ...f.command, kind }, target: command };
    assert.equal((await authorizeToolForCurrentTurn(f.ports, "run_command", { command, cwd }, scoped)).allowed, true);
  }
  assert.deepEqual(shellChecks, commands.map(([, command]) => ({ command, workspace: "/home/fixture",
    options: { cwd, fullAccess: true } })));
});

test("Global Chat Full Access does not widen read-only, Plan or restricted tool authority", async () => {
  for (const strategy of ["analyze", "chat", "plan"]) {
    const f = fixture("", { globalAccess: true, strategy });
    const catalog = f.authorization().toolCatalog;
    discovery.unlockToolsForSession(f.sessionKey, [...globalReads, ...globalActions]);
    const selected = f.selected();
    for (const name of [...globalReads, ...globalActions]) {
      const allowed = strategy === "analyze" && globalReads.includes(name);
      assert.equal(catalog.lookup(name).status === "resolved", allowed, strategy + "/" + name);
      assert.equal(selected.includes(name), allowed, strategy + "/" + name);
    }
  }
  const f = fixture("", { globalAccess: true, capabilityRestrictions: ["workspace_write", "command"] });
  const eligible = auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId);
  for (const name of globalActions) assert.ok(!eligible.has(name), name);
  assert.equal((await authorizeToolForCurrentTurn(f.ports, "run_command", { command: "pwd" },
    { command: { ...f.command, kind: "execute_tool" }, target: "pwd" })).allowed, false);
  assert.deepEqual(shellChecks, []);
});

test("cached Global Chat tools cannot survive a grant change or a stale issuing Run", async () => {
  for (const change of [
    f => { f.state.fullAccess = false; },
    f => { f.state.harnessRunMarker.runId = "replacement"; },
    f => { f.ports.context.globalChatRoot = ""; },
  ]) {
    const f = fixture("", { globalAccess: true });
    assert.ok(f.selected().includes("run_command"));
    change(f);
    const eligible = auth.discoverableRuntimeV2ToolNames(f.ports, f.command.run.runId);
    const selected = f.selected();
    for (const name of [...globalReads, ...globalActions]) {
      assert.ok(!eligible.has(name) && !selected.includes(name), name);
      const scoped = { command: { ...f.command, kind: "execute_tool" }, target: "/other/cache" };
      assert.equal((await authorizeToolForCurrentTurn(f.ports, name, { command: "pwd", path: scoped.target }, scoped)).allowed, false, name);
    }
  }
  assert.deepEqual(shellChecks, []);
});

test("tool search and old session unlocks cannot resurrect workspace-only tools in global Execute", () => {
  const f = fixture("");
  discovery.unlockToolsForSession(f.sessionKey, projectTools);
  const result = JSON.parse(discovery.executeToolSearch({ query: "all", limit: 20 }, { sessionKey: f.sessionKey, toolCatalog: f.authorization().toolCatalog }));
  const discovered = result.availableExtendedTools.map(tool => tool.name);
  for (const name of projectTools) {
    assert.ok(!discovered.includes(name), name);
    assert.ok(!f.selected().includes(name), name);
  }
  assert.deepEqual(result.newlyUnlocked, []);
  assert.ok(!f.selected().includes("record_execution_contract"), "a catalog listing must not load unrelated schemas");
  for (const name of attachmentTools) {
    discovery.executeToolSearch({ query: name }, { sessionKey: f.sessionKey, toolCatalog: f.authorization().toolCatalog });
    assert.ok(f.selected().includes(name), `discovered ${name} remains callable for explicit files`);
  }
});

test("global web-off does not add network tools even after an old unlock", () => {
  const f = fixture("", { web: false });
  discovery.unlockToolsForSession(f.sessionKey, ["web_search", "web_fetch"]);
  for (const name of ["web_search", "web_fetch"]) {
    assert.equal(f.authorization().toolCatalog.lookup(name).status, "unknown");
    assert.ok(!f.selected().includes(name));
  }
});

test("an explicit interview precedes work, while conditional invitations leave the usual decisions open", () => {
  for (const objective of ["必须先向我提问，然后编写报告。", "先问我几个问题再改", "Ask me questions first, then implement it."]) {
    const f = fixture("/repo", { objective });
    assert.deepEqual(f.selected(), ["ask_user_questions"], objective);
    discovery.unlockToolsForSession(f.sessionKey, ["git_diff"]);
    assert.deepEqual(f.selected(), ["ask_user_questions"]);
  }
  for (const objective of ["如果有任何不清楚的地方向我提问", "如果缺少资料，请先向我提问。", "不要先向我提问，直接修改。",
    "把“必须先提问”写进帮助文档", "Ask me questions if unclear.", "Add the string `ask me questions first`."]) {
    const f = fixture("/repo", { objective });
    assert.ok(f.selected().includes("write_file"), objective);
    assert.ok(f.selected().includes("ask_user_questions"));
  }
});

test("real project scope offers all first reads and isolated tests beside shell commands on the first request", () => {
  const f = fixture("/fixture", { mutableWorkspace: "" });
  assert.deepEqual(f.selected(), ["list_directory", "glob_search", "grep_search", "read_file", "replace_in_file", "write_file", "apply_patch", "delete_workspace_path", "run_command", "run_isolated_test", "tool_search", "update_tasks", "ask_user_questions"]);
  assert.equal(f.authorization().toolCatalog.lookup("get_project_skeleton").status, "resolved");
  discovery.executeToolSearch({ query: "get_project_skeleton" }, { sessionKey: f.sessionKey, toolCatalog: f.authorization().toolCatalog });
  assert.ok(f.selected().includes("get_project_skeleton"));
});

test("global catalog filtering preserves namespaced MCP tools with a workspace-tool remote name", () => {
  const remote = { name: "run_command", description: "Remote service operation", inputSchema: { type: "object", properties: {} },
    _mainMcpOrigin: { serverName: "Fixture", serverUrl: "http://fixture.invalid/mcp", remoteName: "run_command" } };
  const f = fixture("", { mcp: [remote] });
  const entry = f.authorization().toolCatalog.entries.find(entry => entry.source === "mcp");
  assert.ok(entry);
  assert.equal(entry.executionName, "run_command");
  assert.equal(f.authorization().toolCatalog.lookup(entry.exposedName).status, "resolved");
  assert.notEqual(entry.exposedName, "run_command");
  assert.equal(f.authorization().toolCatalog.lookup("run_command").status, "unknown");
});

test("the shared native guard still rejects project tools while explicit files retain their original approval boundary", async () => {
  for (const name of projectTools) await assert.rejects(executeTool(name, {}, "", "global-session"), /WORKSPACE_REQUIRED_FOR_TOOL/);
  await assert.rejects(executeTool("read_file", { path: "unattached.txt", __raw: true }, "", "global-session"), /WORKSPACE_REQUIRED_FOR_TOOL/);
  await assert.rejects(executeTool("read_file", { path: "/private/secret.txt", __raw: true }, "", "global-session"), /requires user approval/);
  assert.equal(await executeTool("read_file", { path: ".MAIN-chat-attachments/brief.txt", __raw: true }, "", "global-session"), "attached bytes");
  assert.equal(await executeTool("read_file", { path: "/explicit/approved.txt", __raw: true }, "", "global-session", { allowExternalLocalRead: true }), "attached bytes");
  assert.deepEqual(fileReads, [{ path: ".MAIN-chat-attachments/brief.txt", workspace: "/chat/global-session" }, { path: ".MAIN-chat-attachments/approved.txt", workspace: "/chat/approved" }]);
});

test("a disposable directory never grants command or read authority", () => {
  for (const capability of ["workspace_read", "command"]) {
    const f = fixture("/fixture", { capabilityRestrictions: [capability] });
    assert.ok(!f.selected().includes("run_isolated_test"));
  }
  for (const strategy of ["analyze", "chat"]) {
    assert.ok(!fixture("/fixture", { strategy }).selected().includes("run_isolated_test"));
  }
});

test("an accepted repair or investigation owns completion even when older command hints disagree", () => {
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
  const inspect = ["workspace_read", "command"];
  const fix = [...inspect, "workspace_write"];
  const resolve = (workType, capabilities, stale, kind) => resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: "execute", effectiveCommandDirective: { kind }, requiredCapabilities: stale,
    semanticIntent: { workType, requiredCapabilities: capabilities },
  }, "Check output from project startup").completionRequirement;
  assert.equal(resolve("investigate", inspect, fix, "file_modify").investigationOnly, true);
  assert.equal(resolve("implement", fix, inspect, "shell").kind, "workspace_change");
  assert.equal(resolve("investigate", fix, inspect, "shell").kind, "workspace_change");
});

test("investigationOnly execute omits and blocks workspace writes while keeping run_command and run_isolated_test", async () => {
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
  const { optionalImplementationTargets, authorizeRuntimeV2WriteDelegation } = load("src/lib/runtime-v2/planSubagentAuthorization.ts");

  const investigateAdmission = resolveRuntimeV2ObjectiveAdmission({
    runtimeRunIntent: "execute",
    semanticIntent: {
      objective: "Inspect alignment logs and benchmark performance",
      workType: "investigate",
      answerFormat: "report",
      requiredCapabilities: ["workspace_read", "command"],
      forbiddenCapabilities: [],
      approvalRequiredCapabilities: [],
    },
  }, "Inspect logs and benchmark alignment speed");
  assert.equal(investigateAdmission.completionRequirement?.kind, "requested_operation");
  assert.equal(investigateAdmission.completionRequirement?.investigationOnly, true);

  for (const [workType, requiredCapabilities] of [
    ["operate", ["command"]],
    ["implement", ["workspace_read", "workspace_write", "command"]],
    ["investigate", ["workspace_read", "workspace_write", "command"]],
  ]) {
    const admission = resolveRuntimeV2ObjectiveAdmission({
      runtimeRunIntent: "execute",
      semanticIntent: {
        objective: "Task",
        workType,
        answerFormat: "answer",
        requiredCapabilities,
        forbiddenCapabilities: [],
        approvalRequiredCapabilities: [],
      },
    }, "Task");
    assert.notEqual(admission.completionRequirement?.investigationOnly, true, `${workType}:${requiredCapabilities.join(",")}`);
  }

  const sessionKey = `investigation-only-${++ordinal}`;
  sessions.push(sessionKey);
  const turn = { workspaceKey: "/fixture", sessionKey, sessionEpoch: "epoch", clientSubmissionId: "sub", turnId: "turn" };
  const run = { sessionKey, sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn, strategy: "execute", objective: investigateAdmission.objective,
    completionRequirement: investigateAdmission.completionRequirement, acceptanceCriteria: [], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "observing",
  });
  const command = { run, kind: "request_model", idempotencyKey: "model", phase: "observing", payload: { mode: "execute" } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "command.scheduled", sequence: 2, eventId: "request", at: 3, run, command,
  });
  const state = {
    currentWorkspace: "/fixture", config: {}, webSearchEnabled: true, webSearchProvider: "bing",
    mcpServers: [], mcpDiscoveredTools: [], mcpToolServerMap: {},
    currentTurnExecutionConsent: { turnId: "turn", granted: true },
    runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate, revision: 3, updatedAt: 3 }) },
  };
  const ports = {
    get: () => state, live: createRuntimeV2LiveExecutionState(),
    context: {
      turnId: "turn", runWorkspace: "/fixture", runSessionKey: sessionKey, runtimeRunIntent: "execute", phaseLanguage: "en",
      networkRead: { enabled: true, provider: "bing" },
      turnInputContextSignals: { attachedFilePaths: [], mentionedFilePaths: [], imageParts: 0 },
    },
  };
  const selected = auth.providerToolDefinitionsForCommand(ports, command).map(tool => tool.function.name);
  for (const writeTool of ["write_file", "replace_in_file", "apply_patch", "delete_workspace_path", "record_execution_contract"]) {
    assert.ok(!selected.includes(writeTool), `${writeTool} should be omitted`);
    const denied = await authorizeToolForCurrentTurn(ports, writeTool, { path: "src/a.ts", content: "x" }, {
      command: { ...command, kind: "execute_tool" }, target: "src/a.ts",
    });
    if (writeTool !== "record_execution_contract") {
      assert.equal(denied.allowed, false, `${writeTool} should be rejected`);
    }
  }
  assert.ok(selected.includes("run_command"));
  assert.ok(selected.includes("run_isolated_test"));
  assert.equal((await authorizeToolForCurrentTurn(ports, "run_command", { command: "ls" }, {
    command: { ...command, kind: "execute_tool" }, target: "ls",
  })).allowed, true);
  assert.deepEqual(optionalImplementationTargets(aggregate), []);
  assert.equal(authorizeRuntimeV2WriteDelegation({
    aggregate, workspace: "/fixture", taskKind: "implement", accessMode: "write", allowedPaths: ["src/a.ts"],
  }).allowed, false);
});
