import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const invokeState = {
  payload: null,
  calls: [],
};

const loadTs = createTsModuleLoader({
  "@tauri-apps/api/core": {
    invoke: async (command, args) => {
      invokeState.calls.push({ command, args });
      return invokeState.payload;
    },
  },
  "@tauri-apps/api/event": {
    listen: async () => () => {},
  },
});
const ipc = loadTs("src/lib/ipc.ts");
const gitTools = loadTs("src/lib/gitTools.ts");

test("Git diff IPC normalizes a null empty payload for every consumer", async () => {
  invokeState.payload = null;
  invokeState.calls.length = 0;

  const entries = await ipc.getGitDiff("/workspace");

  assert.deepEqual(entries, []);
  assert.deepEqual(invokeState.calls, [{
    command: "get_git_diff",
    args: { workspace: "/workspace", path: undefined, filter: undefined },
  }]);
});

test("Git diff IPC removes malformed records and supplies safe display defaults", () => {
  assert.deepEqual(ipc.normalizeGitDiffEntries([
    null,
    {},
    { path: "" },
    {
      path: " src/main.ts ",
      status: "",
      old: null,
      new: "export const ready = true;\n",
    },
  ]), [{
    path: "src/main.ts",
    status: "M",
    old: "",
    new: "export const ready = true;\n",
    existed: false,
    fullFile: true,
  }]);
});

test("git_diff accepts omitted arguments and renders an empty result without throwing", async () => {
  invokeState.payload = null;
  invokeState.calls.length = 0;

  const result = JSON.parse(await gitTools.runGitDiffTool(undefined, "/workspace"));

  assert.deepEqual(result, {
    mode: "head_to_worktree",
    path: null,
    filter: null,
    changedFiles: 0,
    returnedFiles: 0,
    entries: [],
    truncated: false,
    note: "No HEAD-to-worktree differences matched this request. The empty result is valid and needs no pagination.",
  });
});

test("git_diff still formats a normalized bounded patch", async () => {
  invokeState.payload = [{
    path: "src/main.ts",
    status: "M",
    old: "const value = 1;\n",
    new: "const value = 2;\n",
    existed: true,
    fullFile: true,
    binary: false,
  }];

  const result = JSON.parse(await gitTools.runGitDiffTool({ context_lines: 0 }, "/workspace"));

  assert.equal(result.changedFiles, 1);
  assert.equal(result.returnedFiles, 1);
  assert.equal(result.entries[0].path, "src/main.ts");
  assert.equal(result.entries[0].added, 1);
  assert.equal(result.entries[0].removed, 1);
  assert.match(result.entries[0].patch, /-const value = 1;/);
  assert.match(result.entries[0].patch, /\+const value = 2;/);
});
