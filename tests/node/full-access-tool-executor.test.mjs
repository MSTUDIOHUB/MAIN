import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const native = { invoke: async name => assert.fail(`Unexpected native call: ${name}`) };
const load = createTsModuleLoader({ "@tauri-apps/api/core": native });
const { executeTool } = load("src/lib/toolExecutor.ts");
const { extractExactReadFileWindow } = load("src/lib/readFileWindow.ts");
const workspace = "/projects/site";
const sessionKey = `${workspace}:42`;
const path = "/Users/test/Library/Caches/Example App/index.txt";
const version = text => `sha256-${createHash("sha256").update(text).digest("hex")}`;
const fullAccess = () => true;

test("Full Access reads the original external source and version without creating an attachment", async t => {
  const content = "cached entry";
  const window = { path, content, contentVersion: version(content), startLine: 1, endLine: 1,
    totalLines: 1, totalChars: content.length, returnedChars: content.length, truncated: false };
  const invoke = t.mock.method(native, "invoke", async (name, args) => {
    assert.equal(args.path, path);
    assert.equal(args.workspace, workspace);
    assert.equal(args.fullAccess, true);
    return name === "read_source_navigation" ? { kind: "source", window } : window;
  });
  for (const args of [{ path }, { path, view: "source" }]) {
    const result = await executeTool("read_file", args, workspace, sessionKey, { fullAccess, allowExternalLocalRead: true });
    const source = extractExactReadFileWindow(result);
    assert.equal(source.content, content);
    assert.equal(source.metadata.path, path);
    assert.equal(source.metadata.contentVersion, version(content));
  }
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments[0]), ["read_source_navigation", "read_file_window"]);
});

test("ordinary read approval still copies only the approved file and ignores model-supplied grants", async t => {
  const attachment = { path: ".MAIN-chat-attachments/index.txt", workspace: "/chat-temp/42" };
  const invoke = t.mock.method(native, "invoke", async name => name === "ingest_attachment_file" ? attachment : "copy");
  const args = { path, __raw: true, fullAccess: true, full_access: true };
  await assert.rejects(executeTool("read_file", args, workspace, sessionKey), /requires user approval/);
  await assert.rejects(executeTool("read_file", args, workspace, undefined, { fullAccess }), /active session/);
  assert.equal(await executeTool("read_file", args, workspace, sessionKey, { allowExternalLocalRead: true }), "copy");
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments), [
    ["ingest_attachment_file", { sessionKey, sourcePath: path }],
    ["read_file", attachment],
  ]);
});

test("model arguments cannot widen native command or directory access", async t => {
  const invoke = t.mock.method(native, "invoke", async () => { throw new Error("outside workspace"); });
  const forged = { fullAccess: true, full_access: true };
  await assert.rejects(executeTool("list_directory", { ...forged, path: "/Users/test" }, workspace, sessionKey), /outside workspace/);
  await assert.rejects(executeTool("run_command", { ...forged, command: "du -sk /Users/test" }, workspace, sessionKey), /outside workspace/);
  assert.equal(invoke.mock.callCount(), 2);
  for (const { arguments: [, args] } of invoke.mock.calls) {
    assert.equal(args.workspace, workspace);
    assert.equal(Object.hasOwn(args, "fullAccess") || Object.hasOwn(args, "full_access"), false);
  }
});

test("external overwrite and deletion bind the reviewed versions at native dispatch", async t => {
  const invoke = t.mock.method(native, "invoke", async (name, args) =>
    name === "delete_workspace_path" ? { changed: true, previousVersion: args.expectedVersion } : undefined);
  const before = "cache v1";
  const content = "cache v2";
  const write = await executeTool("write_file", { path, content }, workspace, sessionKey, {
    fullAccess, writeFileTarget: { path, exists: true, content: before },
  });
  const deletion = await executeTool("delete_workspace_path", { path, expectedVersion: "forged" }, workspace, sessionKey, {
    fullAccess, workspaceDeleteTarget: { path, expectedVersion: version(content) },
  });
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments), [
    ["write_file", { path, workspace, content, expectedVersion: version(before), fullAccess: true }],
    ["delete_workspace_path", { path, workspace, expectedVersion: version(content), fullAccess: true }],
  ]);
  assert.deepEqual(JSON.parse(write).mutationVersions, [{ path, previousVersion: version(before), version: version(content) }]);
  assert.deepEqual(JSON.parse(deletion).mutationVersions, [{ path, previousVersion: version(content), version: "deleted" }]);
});

test("revoking Full Access during a read prevents the following edit from using the old grant", async t => {
  let granted = true;
  const invoke = t.mock.method(native, "invoke", async (name, args) => {
    if (name === "read_file") {
      assert.equal(args.fullAccess, true);
      granted = false;
      return "old entry";
    }
    assert.equal(name, "write_file");
    assert.equal(Object.hasOwn(args, "fullAccess"), false);
    throw new Error("outside workspace");
  });
  await assert.rejects(executeTool("replace_in_file", {
    path, search_text: "old", replace_text: "new", fullAccess: true,
  }, workspace, sessionKey, { fullAccess: () => granted }), /outside workspace/);
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments[0]), ["read_file", "write_file"]);
});
