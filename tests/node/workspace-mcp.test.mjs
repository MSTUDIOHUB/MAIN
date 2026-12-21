import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const cache = new Map();
function loadTs(file) {
  const absolute = path.resolve(file);
  if (cache.has(absolute)) return cache.get(absolute);
  const module = { exports: {} };
  cache.set(absolute, module.exports);
  const local = createRequire(absolute);
  const output = ts.transpileModule(fs.readFileSync(absolute, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "module", "require", output)(module.exports, module, (name) => {
    if (name.startsWith(".")) {
      const base = path.resolve(path.dirname(absolute), name);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && /\.tsx?$/.test(candidate)) return loadTs(candidate);
      }
    }
    return local(name);
  });
  return module.exports;
}

const mcp = loadTs("src/lib/workspaceMcp.ts");
const server = (name, enabled = true) => ({ name, type: "http", url: `http://localhost/${name}/mcp`, enabled });
const tool = (name, source) => ({
  name, description: name, inputSchema: { type: "object", properties: { target: { type: "string" } } },
  _mainMcpOrigin: { serverName: source.name, serverUrl: source.url, remoteName: name },
});
const snapshot = (overrides = {}) => mcp.resolveWorkspaceMcpView({
  workspace: "/a", manualServers: [], manualTools: [], manualToolServerMap: {}, ...overrides,
});

test("Unity observations require the exact project and version and select it before calling the fixed read action", async () => {
  const client = loadTs("src/lib/mcpClient.ts");
  client.__clearMcpDiscoveryFailureCacheForTests();
  const configured = server("editor");
  const hash = createHash("sha1").update("/a/Assets").digest("hex").slice(0, 16);
  const instance = { id: `a@${hash}`, hash, unity_version: "2022.3.62t16" };
  const calls = [];
  client.__setMcpInvokeForTests(async (_command, payload) => {
    const request = JSON.parse(payload.body);
    calls.push(request);
    let result = {};
    if (request.method === "initialize") result = { serverInfo: { name: "mcp-for-unity-server" } };
    if (request.method === "tools/list") result = { tools: ["set_active_instance", "manage_scene", "read_console"].map(name => ({ name, inputSchema: {} })) };
    if (request.method === "resources/read") result = { contents: [{ text: JSON.stringify({ success: true, instances: [instance] }) }] };
    if (request.params?.name === "set_active_instance") result = { structuredContent: { success: true, data: { instance: instance.id } } };
    if (request.params?.name === "read_console") result = { content: [{ text: "fixture diagnostics" }] };
    return { status: 200, ok: true, body: JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) };
  });
  try {
    const found = await client.discoverAllMcpTools([configured]);
    const view = snapshot({ manualServers: [configured], manualTools: found.tools, manualToolServerMap: found.toolServerMap });
    const unmatched = await mcp.bindWorkspaceUnityMcpView(view, "6000.0.1f1");
    assert.deepEqual(unmatched.mcpDiscoveredTools, []);
    assert.equal(mcp.workspaceUnityAvailability(unmatched, "/a").mcp, "not_bound");
    const bound = await mcp.bindWorkspaceUnityMcpView(view, instance.unity_version);
    assert.equal(mcp.workspaceUnityAvailability(bound, "/a").mcp, "bound");
    assert.equal(mcp.workspaceUnityAvailability(bound, "/a").cli, "not_probed");
    assert.deepEqual(mcp.workspaceEditorObservationTools(bound).map(tool => tool.function.name), ["unity_mcp_scene", "unity_mcp_console"]);
    let cliProbes = 0;
    assert.equal(await mcp.bindWorkspaceUnityCliConsole(bound, instance.unity_version, async () => { cliProbes++; }), bound);
    assert.equal(cliProbes, 0);
    assert.ok(!bound.mcpDiscoveredTools.some(tool => tool.name === "set_active_instance"));
    await assert.rejects(mcp.executeUnityMcpObservation({ snapshot: bound, workspace: "/b", name: "unity_mcp_console", args: {} }), /SCOPE_MISMATCH/);
    await assert.rejects(mcp.executeUnityMcpObservation({ snapshot: bound, workspace: "/a", name: "unity_mcp_console", args: { action: "clear" } }), /SCOPE_MISMATCH/);
    const result = await mcp.executeUnityMcpObservation({ snapshot: bound, workspace: "/a", name: "unity_mcp_console", args: {} });
    assert.equal(result, "fixture diagnostics");
    assert.deepEqual(calls.filter(call => call.method === "tools/call").map(call => call.params), [
      { name: "set_active_instance", arguments: { instance: instance.id } },
      { name: "read_console", arguments: { action: "get", types: ["error", "warning"], count: 25, format: "json" } },
    ]);
  } finally {
    client.__setMcpInvokeForTests(null);
  }
});

test("workspace normalization preserves filesystem roots", () => {
  assert.equal(mcp.normalizeMcpWorkspace("/"), "/");
  assert.equal(mcp.normalizeMcpWorkspace("C:\\"), "C:/");
  assert.equal(mcp.normalizeMcpWorkspace("/repo/"), "/repo");
});

test("manual MCP snapshots exclude disabled and unregistered discovery results", () => {
  const enabled = server("enabled");
  delete enabled.enabled; // Existing manual configurations default to enabled.
  const disabled = server("disabled", false);
  const foreign = server("foreign");
  const view = snapshot({
    manualServers: [enabled, disabled],
    manualTools: [tool("ping", enabled), tool("disabled", disabled), tool("foreign", foreign), { name: "unknown" }],
  });
  assert.deepEqual(view.mcpServers, [enabled, disabled], "configured server state remains available to the existing permission owner");
  assert.deepEqual(view.mcpDiscoveredTools.map((entry) => entry.name), ["ping"]);
  assert.deepEqual(view.mcpToolServerMap, { ping: enabled.url });
});

test("workspace Console discovery uses a verified Unity CLI when MCP is disabled", async () => {
  const view = snapshot({ manualServers: [server("editor", false)] });
  const editorVersion = "6000.6.5f1";
  const seen = [];
  const bound = await mcp.bindWorkspaceUnityCliConsole(view, editorVersion, async (workspace, version) => {
    seen.push([workspace, version]);
    return { editorPid: 30663, editorVersion };
  });
  assert.deepEqual(seen, [["/a", editorVersion]]);
  assert.deepEqual(mcp.workspaceEditorObservationTools(bound).map(tool => tool.function.name), ["unity_cli_console"]);
  assert.deepEqual(bound.mcpDiscoveredTools, []);
  assert.ok(Object.isFrozen(bound.unityCliConsole));

  const unavailable = await mcp.bindWorkspaceUnityCliConsole(view, editorVersion, async () => null);
  assert.equal(unavailable.unityCliIssue, "inconclusive");
  assert.deepEqual(mcp.workspaceEditorObservationTools(unavailable), []);
  const mismatched = await mcp.bindWorkspaceUnityCliConsole(view, editorVersion, async () => ({
    editorPid: 30663, editorVersion: "2022.3.62t16",
  }));
  assert.equal(mismatched.unityCliIssue, "not_bound");
  assert.deepEqual(mcp.workspaceEditorObservationTools(mismatched), []);
});

test("workspace probes distinguish unavailable, unconnected, unbound and skipped without disclosing IPC output", async () => {
  const view = snapshot();
  const editorVersion = "6000.6.5f1";
  assert.equal(mcp.workspaceUnityAvailability(await mcp.bindWorkspaceUnityCliConsole(view, undefined,
    () => assert.fail("no version to match")), "/a"), undefined);
  const admitted = await mcp.bindWorkspaceUnityMcpView(view, editorVersion);
  for (const [code, cli] of [
    ["UNITY_CLI_UNAVAILABLE", "unavailable"], ["UNITY_CONSOLE_EDITOR_UNAVAILABLE", "not_connected"],
    ["UNITY_CONSOLE_SCOPE_MISMATCH", "not_bound"], ["UNITY_OPERATION_TIMEOUT", "timeout"],
    ["UNITY_CONSOLE_UNAVAILABLE", "console_unavailable"], ["Unknown failure", "inconclusive"],
  ]) {
    const probed = await mcp.bindWorkspaceUnityCliConsole(admitted, editorVersion, async () => {
      throw new Error(code + ": PRIVATE /hidden/path");
    });
    assert.deepEqual(mcp.workspaceEditorObservationTools(probed), []);
    assert.equal(mcp.workspaceUnityAvailability(probed, "/b"), undefined);
    assert.deepEqual(mcp.workspaceUnityAvailability(probed, "/a"), { cli, mcp: "not_connected", officialMcp: undefined });
    assert.doesNotMatch(JSON.stringify(probed), /PRIVATE|hidden/);
    const connected = await mcp.bindWorkspaceUnityCliConsole(probed, editorVersion, async () => ({ editorVersion, editorPid: 9 }));
    assert.equal(mcp.workspaceUnityAvailability(connected, "/a").cli, "connected");
    assert.equal(connected.unityCliIssue, undefined);
  }
});

test("attached MCP provenance takes precedence over a legacy server map", () => {
  const enabled = server("enabled");
  const disabled = server("disabled", false);
  const ping = tool("ping", enabled);
  const legacy = { name: "legacy", description: "Legacy", inputSchema: { type: "object" } };
  const view = snapshot({
    manualServers: [enabled, disabled], manualTools: [ping, legacy, tool("blocked", disabled)],
    manualToolServerMap: { ping: disabled.url, legacy: enabled.url, blocked: enabled.url, missing: enabled.url },
  });
  assert.deepEqual(view.mcpDiscoveredTools, [ping, legacy]);
  assert.deepEqual(view.mcpDiscoveredTools[0]._mainMcpOrigin, ping._mainMcpOrigin);
  assert.deepEqual(view.mcpToolServerMap, { ping: enabled.url, legacy: enabled.url },
    "a fallback map cannot revive disabled attached provenance or add an undiscovered tool");
});

test("duplicate remote tool names retain each configured server's exact provenance", () => {
  const first = server("first");
  const second = server("second");
  const tools = [tool("ping", first), tool("ping", second)];
  const view = snapshot({ manualServers: [first, second], manualTools: tools });
  assert.deepEqual(view.mcpDiscoveredTools, tools);
  assert.notEqual(view.mcpDiscoveredTools[0]._mainMcpOrigin.serverUrl, view.mcpDiscoveredTools[1]._mainMcpOrigin.serverUrl);
});

test("new Run MCP snapshots cannot mutate or acquire capabilities from another Run's inputs", () => {
  const configured = server("manual");
  const ping = tool("ping", configured);
  const input = { manualServers: [configured], manualTools: [ping], manualToolServerMap: { ping: configured.url } };
  const first = snapshot({ ...input, workspace: "/a/" });
  assert.equal(first.workspace, "/a");
  for (const value of [first, first.mcpServers, first.mcpDiscoveredTools, first.mcpToolServerMap]) assert.ok(Object.isFrozen(value));
  configured.enabled = false;
  ping.inputSchema.properties.target.type = "number";
  ping._mainMcpOrigin.remoteName = "changed";
  input.manualToolServerMap.ping = "http://unrelated/mcp";
  const second = snapshot({ ...input, workspace: "/b" });
  assert.equal(second.workspace, "/b");
  assert.deepEqual(second.mcpDiscoveredTools, []);
  assert.equal(first.mcpServers[0].enabled, true);
  assert.equal(first.mcpDiscoveredTools[0].inputSchema.properties.target.type, "string");
  assert.equal(first.mcpDiscoveredTools[0]._mainMcpOrigin.remoteName, "ping");
  assert.deepEqual(first.mcpToolServerMap, { ping: configured.url });
});

test("a manually configured HTTP server discovers and calls tools over a real HTTP connection", async () => {
  const client = loadTs("src/lib/mcpClient.ts");
  const methods = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    methods.push(rpc.method);
    response.setHeader("Content-Type", "application/json");
    response.setHeader("mcp-session-id", "fixture-session");
    if (rpc.method === "notifications/initialized") {
      response.statusCode = 202;
      response.end();
      return;
    }
    const result = rpc.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "manual-fixture", version: "1" } }
      : rpc.method === "tools/list"
        ? { tools: [{ name: "manual_ping", description: "Read a fixture value", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "manual-http-ok" }] };
    if (rpc.method !== "initialize") assert.equal(request.headers["mcp-session-id"], "fixture-session");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  client.__setMcpInvokeForTests(async (command, args) => {
    assert.equal(command, "proxy_request_detailed");
    const response = await fetch(args.url, { method: args.method, headers: args.headers, body: args.body || undefined });
    return { status: response.status, ok: response.ok, body: await response.text(), contentType: response.headers.get("content-type"), headers: Object.fromEntries(response.headers) };
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    const configured = { name: "manual-fixture", type: "http", url, enabled: true };
    const discovery = await client.discoverAllMcpTools([configured]);
    assert.equal(discovery.serverStatuses[0].status, "connected");
    const view = snapshot({ manualServers: [configured], manualTools: discovery.tools, manualToolServerMap: discovery.toolServerMap });
    assert.equal(view.mcpDiscoveredTools[0].name, "manual_ping");
    assert.equal(view.mcpDiscoveredTools[0]._mainMcpOrigin.serverName, configured.name);
    assert.match(await client.executeMcpTool(url, "manual_ping", {}), /manual-http-ok/);
    assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  } finally {
    client.__setMcpInvokeForTests(null);
    await new Promise((resolve) => server.close(resolve));
  }
});

const unity = loadTs("src/lib/workspaceUnity.ts");
const unityCli = loadTs("src/lib/unityCli.ts");
const unity6 = "6000.7.0f1";
function integration(view, enabled = false, signal = new AbortController().signal) {
  return unity.bindWorkspaceUnityIntegration(view, unity6, { tuanjie: false, officialEnabled: () => enabled, signal });
}
function unityBridge(t, handler) {
  const original = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke: handler } };
  t.after(() => { globalThis.window = original; });
}

test("a single CLI listing scopes the command catalog and Console to this Editor with MCP off", async t => {
  const calls = [];
  let commands = [{ name: "scene save", description: "Save a scene" }, { name: "console get", description: "Read logs" }];
  unityBridge(t, async (name, { workspace, editorVersion }) => {
    calls.push([name, workspace, editorVersion]);
    return { editorVersion, editorPid: 31, commands };
  });
  const view = await integration(snapshot());
  assert.deepEqual(calls, [["unity_cli_catalog", "/a", unity6]]);
  assert.ok(Object.isFrozen(view.unityCliCatalog.commands[0]));
  assert.equal(view.unityCliConsole.editorPid, 31);
  assert.equal(view.unityOfficialMcpIssue, "disabled");
  assert.equal(view.mcpDiscoveredTools.length, 0);
  assert.equal(await integration(view), view);
  assert.equal(await mcp.bindWorkspaceUnityCliConsole(view, unity6), view);
  assert.equal(calls.length, 1);
  commands = commands.slice(0, 1);
  const other = await integration(snapshot({ workspace: "/b" }));
  assert.equal(other.unityCliConsole, undefined);
  assert.equal(other.unityCliCatalog.commands.length, 1);
  assert.equal(mcp.workspaceUnityAvailability(other, "/b").cli, "connected");
  assert.equal(view.unityCliCatalog.commands.length, 2);
});

test("concurrent Unity listings share only in-flight work, cancel independently and never reuse an old PID", async t => {
  const calls = [];
  const pending = [];
  unityBridge(t, (name, args) => {
    calls.push({ name, args });
    if (name === "cancel_unity_editor_operation") return Promise.resolve();
    return new Promise(resolve => pending.push(pid => resolve({
      editorVersion: args.editorVersion, editorPid: pid, commands: [{ name: "console get", description: "" }],
    })));
  });
  const first = new AbortController();
  const a = integration(snapshot(), false, first.signal);
  const b = integration(snapshot());
  const other = integration(snapshot({ workspace: "/other" }));
  assert.equal(calls.length, 2);
  first.abort();
  await assert.rejects(a, { name: "AbortError" });
  assert.equal(calls.length, 2);
  pending[0](8);
  pending[1](7);
  assert.equal((await b).unityCliConsole.editorPid, 8);
  assert.equal((await other).unityCliConsole.editorPid, 7);
  const last = new AbortController();
  const c = integration(snapshot(), false, last.signal);
  last.abort();
  await assert.rejects(c, { name: "AbortError" });
  assert.equal(calls[3].name, "cancel_unity_editor_operation");
  assert.equal(calls[3].args.operationId, calls[2].args.operationId);
  const d = integration(snapshot());
  pending[2](8);
  pending[3](10);
  assert.equal((await d).unityCliConsole.editorPid, 10);
  assert.equal(calls.length, 5);
});

test("MCP opt-in shares Editor discovery and avoids retrying a missing Pipeline through the CLI", async t => {
  const calls = [];
  let failure;
  unityBridge(t, async (name, args) => {
    calls.push(name);
    if (name === "unity_cli_catalog") return { editorVersion: args.editorVersion, editorPid: 20,
      commands: [{ name: "console get", description: "" }] };
    if (failure) throw new Error(failure);
    return { editorPid: 20, tools: [{ name: "console", inputSchema: { type: "object" } }] };
  });
  const on = await integration(snapshot(), true);
  assert.equal(await integration(on, true), on);
  assert.deepEqual(calls, ["unity_official_mcp"]);
  assert.deepEqual(mcp.workspaceEditorObservationTools(on).map(tool => tool.function.name), ["unity_official_mcp_console"]);
  failure = "UNITY_OFFICIAL_MCP_PIPELINE_MISSING";
  const missing = await integration(snapshot(), true);
  assert.equal(missing.unityCliIssue, "not_connected");
  assert.deepEqual(calls, ["unity_official_mcp", "unity_official_mcp"]);
  failure = "UNITY_OFFICIAL_MCP_LIST_INVALID";
  const degraded = await integration(snapshot(), true);
  assert.equal(degraded.unityCliConsole.editorPid, 20);
  assert.equal(degraded.unityOfficialMcp, undefined);
  assert.equal(degraded.unityOfficialMcpIssue, "unavailable");
  assert.deepEqual(calls.slice(2), ["unity_official_mcp", "unity_cli_catalog"]);
  failure = "UNITY_COMPILE_POLICY_DENIED: unity mcp";
  const denied = await integration(snapshot(), true);
  assert.ok(!denied.unityCliCatalog);
  assert.deepEqual(calls.slice(4), ["unity_official_mcp"]);
});

test("invalid CLI inventory cannot bind the Editor or manufacture commands", async t => {
  let reply;
  unityBridge(t, async () => reply);
  const command = { name: "console get", description: "" };
  for (const patch of [{ editorPid: -2 }, { editorVersion: "6000.0.1f1" }, { commands: [] },
    { commands: [command, command] }, { commands: [{ name: "" }] }]) {
    reply = { editorVersion: unity6, editorPid: 50, commands: [command], ...patch };
    await assert.rejects(unityCli.discoverUnityCli("/a", unity6, new AbortController().signal), /UNITY_CLI_CATALOG_INVALID/);
  }
});
