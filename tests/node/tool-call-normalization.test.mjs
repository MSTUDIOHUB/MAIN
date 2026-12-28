import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const workspaceRoot = process.cwd();
const sourcePath = path.join(workspaceRoot, "src/lib/toolCallNormalization.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: sourcePath,
}).outputText;
const module = { exports: {} };
new Function("exports", "module", transpiled)(module.exports, module);

const { normalizeToolCallForExecution } = module.exports;
const workspace = "/Users/example/Documents/Vibe Coding Projects/MD Viewer";

test("shell normalization converts a literal leading workspace cd into structured cwd", () => {
  assert.deepEqual(
    normalizeToolCallForExecution("run_command", {
      command: `cd "${workspace}" && grep -n "未命名文档" src/main.js`,
      description: "verify title changes",
    }, workspace),
    {
      command: 'grep -n "未命名文档" src/main.js',
      description: "verify title changes",
      cwd: ".",
    },
  );

  assert.deepEqual(
    normalizeToolCallForExecution("run_command", {
      command: "cd src-tauri && cargo check",
      description: "check Rust",
      cwd: ".",
    }, workspace),
    {
      command: "cargo check",
      description: "check Rust",
      cwd: "src-tauri",
    },
  );
});

test("shell normalization leaves dynamic and out-of-workspace cd for Rust to reject", () => {
  for (const command of [
    "cd $TARGET && npm test",
    "cd src* && npm test",
    "cd pkg[12] && npm test",
    "cd {app,src} && npm test",
    "cd ../outside && npm test",
    "cd /tmp/outside && npm test",
    "cd \"/tmp/outside\" && npm test",
  ]) {
    const normalized = normalizeToolCallForExecution("run_command", {
      command,
      description: "unsafe cwd remains visible",
    }, workspace);
    assert.equal(normalized.command, command);
    assert.equal(normalized.cwd, undefined);
  }
});

test("replace mutation compatibility aliases normalize into the canonical schema", () => {
  assert.deepEqual(
    normalizeToolCallForExecution("replace_in_file", {
      target: `${workspace}/src/components/statusbar.js`,
      old_content: "const title = filePath;",
      new_content: "const title = filePath || '未命名文档';",
    }, workspace),
    {
      path: "src/components/statusbar.js",
      search_text: "const title = filePath;",
      replace_text: "const title = filePath || '未命名文档';",
    },
  );
});

test("structured strings preserve their literal bytes through tool argument normalization", () => {
  for (const content of ["  key: ", "  line 1\r\n\tline 2\r\n", "'quoted'", "\n", "<content>body</content>",
    '<parameter name="path">demo</parameter>', "  `keep indentation`  "]) {
    const args = { path: "docs/text.txt", content };
    assert.deepEqual(normalizeToolCallForExecution("write_file", args, workspace, {
      properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"],
    }), args);
  }
  const args = { path: "src/demo.js", search_text: "    call();\n", replace_text: "    return;\n" };
  assert.deepEqual(normalizeToolCallForExecution("replace_in_file", args, workspace), args);
});
