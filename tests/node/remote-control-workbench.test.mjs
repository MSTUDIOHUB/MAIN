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
    "@tauri-apps/api/core": { invoke: async (name, args) => {
      if (name === "discover_personal_agent_skills") {
        calls.push(["discover", args.workspace]);
        return state.documents || [];
      }
      if (name === "load_global_skill_package_catalog") return state.catalog;
      if (name === "glob_search") return [];
      calls.push(name);
    } },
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
    { kind: "list", path: "." }, { kind: "git", operation: "commit" }, { kind: "skills" }, { kind: "skillPicker" },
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

test("skill picker uses the selected project, hides disabled entries and never sends file paths or bodies", async () => {
  const f = fixture();
  const action = { kind: "skillPicker" };
  assert.equal(f.isWorkbenchMutation(action), false);
  const panel = { type: "instruction", active: true, name: "review", content: "private instructions", desc: "Inspect a diff" };
  f.state.skills = [
    { ...panel, id: "/secret/a" }, { ...panel, id: "/secret/b", allowImplicitInvocation: false },
    { ...panel, id: "disabled", active: false }, { ...panel, id: "elsewhere", workspaceScope: "/other" },
    { ...panel, id: "local", name: "project-only", workspaceScope: workspace },
  ];
  f.state.documents = ["personal", "disabled", "blocked"].map(name => ({
    entryPath: "/secret/" + name + "/SKILL.md", basePath: "/secret/" + name,
    content: "---\nname: " + name + "\ndescription: Summary\n---\nprivate instructions",
    scope: "personal", platformSource: name === "blocked" ? "claude" : "codex",
  }));
  f.state.externalSkillSelections = [{ entryPath: f.state.documents[1].entryPath, workspaceScope: null, mode: "disabled" }];
  f.state.externalSkillSources = { claude: false };
  const { entries } = await f.run(action);
  assert.deepEqual(entries.map(e => e.name), ["review", "review", "project-only", "personal"]);
  assert.deepEqual(entries.map(e => e.manualOnly), [false, true, false, true]);
  assert.equal(new Set(entries.map(e => e.reference)).size, 4);
  assert.ok(entries.every(e => /^s:[a-f0-9]{8}/.test(e.reference)));
  assert.doesNotMatch(JSON.stringify(entries), /secret|private instructions|entryPath|basePath|panel:/);
  assert.deepEqual(f.calls[0], ["discover", workspace]);
  let valid = true;
  const pending = f.run(action, () => valid);
  valid = false;
  await assert.rejects(pending, /会话已切换/);
  const stale = f.run(action);
  f.state.skills = [...f.state.skills];
  await assert.rejects(stale, /技能设置已变化/);
  f.state.currentWorkspace = "";
  const global = await f.runRemoteWorkbench({ ...target, workspaceKey: "__MAIN_GLOBAL_CHAT__" }, action, f.state, () => true, "global");
  assert.deepEqual(f.calls.at(-1), ["discover", undefined]);
  assert.deepEqual(global.entries.map(e => e.name), ["review", "review", "personal"]);
});

test("phone package settings use host policy, preserve siblings and reject stale or unauthorized changes", async () => {
  const f = fixture();
  const paths = ["one", "two", "three"].map(n => "private/" + n + "/SKILL.md");
  const policy = "private/two/agents/openai.yaml";
  const id = "tools";
  const packageId = "a".repeat(64);
  const read = { kind: "skills", openPackageId: id };
  const change = (reference, mode) => ({ ...read, change: { reference, mode } });
  f.state.externalSkillSelections = [];
  f.state.skills = [{ id, type: "package", name: "Tools", active: true, desc: "",
    packageStorage: { kind: "global", packageId }, entryPoint: paths[0], entryPoints: paths,
    packageEntryModes: { [paths[1]]: "auto", [paths[2]]: "disabled" },
  }];
  f.state.updateSkill = (key, patch) => {
    assert.equal(key, id);
    f.state.skills = [{ ...f.state.skills[0], ...patch }];
  };
  f.state.catalog = {
    meta: { packageId, files: [...paths, policy], entryPoints: paths, entryPoint: paths[0] },
    documents: [...paths.map(relativePath => ({ relativePath, content: "---\nname: " + relativePath.split("/")[1] +
      "\ndescription: Short summary.\n---\nconfidential instructions" })),
    { relativePath: policy, content: "policy:\n  allow_implicit_invocation: false" }],
  };
  const list = () => f.run(read).then(result => result.entries[0].packageEntries);
  const [one, two, three] = await list();
  assert.deepEqual([one.mode, two.mode, three.mode], ["auto", "manual", "disabled"]);
  assert.equal(two.authorAllowsAuto, false);
  assert.doesNotMatch(JSON.stringify([one, two, three]), /private|confidential|SKILL\.md|agents\/openai/);
  assert.equal(f.isWorkbenchMutation(read), false);
  assert.equal(f.isWorkbenchMutation(change(one.reference, "manual")), true);
  await assert.rejects(f.run(change(two.reference, "auto")), /无法设置/);
  await assert.rejects(f.run(change(paths[0], "manual")), /已变化/);
  await assert.rejects(f.run(change(one.reference, "other")), /无法设置/);
  const saved = await f.run(change(one.reference, "manual"));
  const current = saved.entries[0].packageEntries;
  assert.deepEqual(current.map(s => s.mode), ["manual", "manual", "disabled"]);
  const picked = await f.run({ kind: "skillPicker" });
  assert.deepEqual(picked.entries.map(e => [e.name, e.manualOnly]), [["one", true], ["two", true]]);
  await assert.rejects(f.run(change(one.reference, "auto")), /已变化/);
  let valid = true;
  const lost = f.run(change(current[0].reference, null), () => valid);
  valid = false;
  await assert.rejects(lost, /会话已切换/);
  assert.equal(f.state.skills[0].packageEntryModes[paths[0]], "manual");
  const reset = await f.run(change(current[0].reference, null));
  assert.equal(reset.entries[0].packageEntries[0].mode, "auto");
  const pending = f.run(change(reset.entries[0].packageEntries[0].reference, "disabled"));
  f.state.skills = [{ ...f.state.skills[0], packageStorage: { kind: "global", packageId: "b".repeat(64) } }];
  await assert.rejects(pending, /已变化/);
  assert.equal(f.state.skills[0].packageEntryModes[paths[0]], undefined);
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
