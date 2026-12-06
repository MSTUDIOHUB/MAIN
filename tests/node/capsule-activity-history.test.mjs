import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const modules = new Map();
function loadTs(file) {
  file = path.resolve(file);
  if (modules.has(file)) return modules.get(file);
  const module = { exports: {} };
  modules.set(file, module.exports);
  const requireNative = createRequire(file);
  function requireSource(name) {
    if (name.startsWith(".")) {
      const base = path.resolve(path.dirname(file), name);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (candidate.endsWith(".ts") && fs.existsSync(candidate)) return loadTs(candidate);
      }
    }
    return requireNative(name);
  }
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: file,
  });
  new Function("exports", "module", "require", outputText)(module.exports, module, requireSource);
  return module.exports;
}

const { describeCapsuleToolActivity } = loadTs("src/lib/capsuleToolActivity.ts");

test("live and historic labels expose only approved display fields", () => {
  const describe = (toolName, target, options = {}) => describeCapsuleToolActivity({
    toolName, target, workspaceKey: "/fixture", language: "zh", ...options,
  });
  assert.deepEqual(describe("read_file", "/fixture/SampleScene.unity", { live: true }), {
    title: "正在读取", target: "SampleScene.unity",
  });
  assert.equal(describe("read_file", "/Users/someone/project/Assets/Scene.unity").target, "Scene.unity");
  assert.equal(describe("browser_evaluate", "https://user:secret@example.com/path?token=secret").target, "example.com");
  assert.equal(describe("run_command", "TOKEN=secret node script").target, undefined);
  assert.equal(describe("grep_search", "private input").target, undefined);
  assert.deepEqual(describe("__proto__", "raw tool payload", { language: "en" }), { title: "Run tool" });
});
