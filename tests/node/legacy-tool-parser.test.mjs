import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ]) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return require(specifier);
  };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  parseExplicitCompatibilityTokenToolCalls,
  parseTextForTools,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/textToolParser.ts"),
);
const { sanitizeAIOutput } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/sanitize.ts"),
);
const { TOOL_DEFINITIONS } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/toolSchemas.ts"),
);
const { normalizeToolCallForExecution } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/toolCallNormalization.ts"),
);
const { resolveExecuteRecoveryBatchDecision } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/executeRecoveryTools.ts"),
);

test("native collaboration schema exposes bounded read and transactional write contracts", () => {
  const spawn = TOOL_DEFINITIONS.find((tool) => tool.function.name === "spawn_subagent");
  const wait = TOOL_DEFINITIONS.find((tool) => tool.function.name === "wait_subagents");
  const cancel = TOOL_DEFINITIONS.find((tool) => tool.function.name === "cancel_subagent");

  assert.ok(spawn);
  assert.deepEqual(
    spawn.function.parameters.required,
    ["objective", "required_paths"],
  );
  assert.deepEqual(spawn.function.parameters.properties.task_kind.enum, [
    "explore",
    "review",
    "validate",
    "implement",
  ]);
  assert.deepEqual(spawn.function.parameters.properties.access_mode.enum, [
    "read",
    "write",
  ]);
  assert.deepEqual(
    spawn.function.parameters.properties.implementation_operation.enum,
    ["create", "modify", "delete"],
  );
  assert.ok(spawn.function.parameters.properties.implementation_plan);
  assert.ok(wait.function.parameters.properties.collaboration_task_ids);
  assert.ok(cancel.function.parameters.properties.collaboration_task_id);
  assert.equal(
    TOOL_DEFINITIONS.some((tool) => tool.function.name === "followup_subagent"),
    false,
  );
});

test("strips malformed parameter fragments from visible text", () => {
  const visibleText = sanitizeAIOutput([
    "准备读取文件。",
    "</parametermax_lines\">100",
    "path=src/lib/orchestrator.ts",
  ].join("\n"));

  assert.equal(visibleText, "准备读取文件。");
});

