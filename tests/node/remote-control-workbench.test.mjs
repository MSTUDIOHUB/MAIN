import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspace = "/fixture";
const target = { workspaceKey: workspace, sessionKey: workspace + ":4", sessionEpoch: "epoch" };

function fixture() {
  const state = { currentWorkspace: workspace, workspaces: [{ path: workspace }], config: { reasoningDisplay: "hidden" }, taskFlow: [] };
  const calls = [];
  const load = createTsModuleLoader({
    "./useAppStore": { useAppStore: { getState: () => state } },
    "./remoteSessionHost": {
      readRemoteTranscript: () => state.history || [],
      readRemoteHistoryState: () => ({ ...state, taskFlow: state.history || [], planLifecycle: target,
        conversationTurns: [], runtimeV2Checkpoints: {} }),
    },
    "@tauri-apps/api/core": { invoke: async name => { calls.push(name); } },
    "../lib/ipc": {
      listDirectory: async () => { calls.push("list"); return []; },
      readWorkspaceImage: async (path, root) => { calls.push(["image", path, root]); return "data:image/png;base64,example"; },
      getFileMetadata: async (path, root) => { calls.push(["metadata", path, root]); return {}; },
      readFileWindow: async (path, root) => {
        calls.push(["text", path, root]);
        return { content: "code", contentVersion: "v1", startLine: 1, totalLines: 302, nextStartLine: 301 };
      },
    },
    "../lib/canvasStorage": {},
  });
  const acl = load("src/store/remoteAccess.ts");
  const host = load("src/store/remoteWorkbench.ts");
  const run = (action, valid = () => true) => host.runRemoteWorkbench(target, action, state, valid, "cmd");
  return { ...host, ...acl, run, calls, state };
}

test("paired devices inherit open projects, Global Chat and supported desktop actions, without a shell", async () => {
  const f = fixture();
  const global = f.allowedRemoteWorkspaces().at(-1);
  assert.equal(global, "__MAIN_GLOBAL_CHAT__");
  for (const action of [
    { kind: "list", path: "." }, { kind: "git", operation: "commit" }, { kind: "skills" },
    { kind: "canvas" }, { kind: "knowledge" }, { kind: "settings", language: "en" }, { kind: "revert" },
  ]) {
    f.checkWorkbenchAccess(workspace, action);
    assert.throws(() => f.checkWorkbenchAccess("/unknown", action), /项目/);
  }
  const shell = { kind: "terminal", operation: "open" };
  assert.throws(() => f.checkWorkbenchAccess(workspace, shell), /不支持/);
  await assert.rejects(f.run(shell), /不支持/);
  assert.throws(() => f.checkWorkbenchAccess(global, { kind: "list", path: "." }), /不支持/);
  await assert.rejects(f.run({ kind: "git", operation: "commit" }), /核对/);
  assert.deepEqual(f.calls, []);
  await f.run({ kind: "list", path: "." });
  assert.deepEqual(f.calls, ["list"]);
  f.state.currentWorkspace = "/different";
  f.checkWorkbenchAccess(workspace, { kind: "list" });
  f.state.workspaces = [];
  assert.throws(() => f.checkWorkbenchAccess(workspace, { kind: "list" }), /项目/);
  assert.equal(f.isRemoteWorkspaceAllowed(workspace), false);
});

test("invalid relative paths, expired owners and hidden messages are rejected before returning workbench data", async () => {
  const f = fixture();
  for (const path of ["../outside", "a/../b", "/other", "C:/outside", "a//b", "a\\b", "a\u0000b", "./a"]) {
    await assert.rejects(f.run({ kind: "list", path }), /相对路径/);
  }
  assert.deepEqual(f.calls, []);
  f.state.history = [
    { type: "agent", id: 1, content: "valid" },
    { type: "agent", id: 2, content: "hidden", hiddenProcess: true },
    { type: "thought", id: 3, content: "private" },
    { type: "user", id: 4, content: "internal", audience: "internal" },
    { type: "user", id: 5, content: "recent" },
  ];
  const history = await f.run({ kind: "history", before: 5 });
  assert.deepEqual(history.blocks.map(b => b.content), ["valid"]);
  assert.equal((await f.run({ kind: "message", taskId: 1 })).text, "valid");
  for (const taskId of [2, 3, 4]) await assert.rejects(f.run({ kind: "message", taskId }), /不可用/);
  let calls = 0;
  await assert.rejects(f.run({ kind: "history", before: 5 }, () => ++calls === 1), /已切换/);
});


test("paired Files shares desktop image formats, enforces scope, and keeps text paging versioned", async () => {
  const f = fixture();
  for (const ext of ["ICNS", "png", "gif", "jpg", "JPEG", "bmp", "webp", "avif", "ico"]) {
    const path = "assets/main." + ext;
    const data = await f.run({ kind: "read", path });
    assert.deepEqual(f.calls.pop(), ["image", path, workspace]);
    assert.match(data.image, /^data:image/);
    assert.equal(data.text, "");
  }
  await assert.rejects(f.run({ kind: "read", path: "../private.icns" }), /相对路径/);
  assert.deepEqual(f.calls, []);
  let validCalls = 0;
  await assert.rejects(f.run({ kind: "read", path: "main.ico" }, () => ++validCalls < 3), /已切换/);
  assert.deepEqual(f.calls.pop(), ["image", "main.ico", workspace]);
  await f.run({ kind: "read", path: "archive.zip" });
  assert.deepEqual(f.calls.pop(), ["metadata", "archive.zip", workspace]);
  const page = await f.run({ kind: "read", path: "data.csv" });
  assert.deepEqual(f.calls.pop(), ["text", "data.csv", workspace]);
  assert.equal(page.nextLine, 301);
  assert.equal(page.version, "v1");
  await assert.rejects(f.run({ kind: "read", path: "data.csv", version: "v0" }), /已更新/);
});

test("remote settings never expose or mutate desktop themeMode", async () => {
  const f = fixture();
  let configPatch;
  f.state.config = {
    language: "zh",
    themeMode: "dark",
    activeProfile: "local",
    unityOfficialMcpEnabled: false,
    toolPermissionPolicy: "default",
    reasoningDisplay: "hidden",
  };
  f.state.setConfig = patch => {
    configPatch = patch;
    Object.assign(f.state.config, patch);
  };
  assert.equal(f.isWorkbenchMutation({ kind: "settings", themeMode: "light" }), false);
  assert.equal(f.isWorkbenchMutation({ kind: "settings", language: "en" }), true);
  const res = await f.run({ kind: "settings", themeMode: "light" });
  assert.equal(configPatch, undefined);
  assert.equal(f.state.config.themeMode, "dark");
  assert.equal(res.kind, "settings");
  assert.equal(res.entries.some(entry => entry.name === "Theme"), false);
  assert.equal(res.entries.some(entry => entry.name === "Language" && entry.value === "zh"), true);
});
