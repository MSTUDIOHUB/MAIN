import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) return loadTranspiledModuleSync(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const { stripAssistantPublicProgress } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/assistantPublicProgress.ts"),
);

test("terminal promotion strips assistant public progress metadata", () => {
  const finalBlock = {
    ...stripAssistantPublicProgress({
      id: 1,
      type: "agent",
      turnId: "turn-a",
      content: "让我先查看 src/main.js，确认文件打开事件入口。",
      streaming: true,
      hiddenProcess: false,
      visibility: "user_progress",
      publicProgress: {
        schemaVersion: 1,
        kind: "capsule_activity",
        source: "model_visible_content",
        sessionKey: "session-a",
        turnId: "turn-a",
        displayTurnId: "turn-a",
        runId: "run-a",
        parentRunId: null,
        createdAt: 20,
      },
    }),
    content: "最终结论",
    visibility: "assistant_final",
  };
  assert.equal(finalBlock.publicProgress, undefined);
});
