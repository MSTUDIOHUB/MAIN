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
  if (transpiledModuleCache.has(normalizedPath)) return transpiledModuleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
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
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  buildSystemPrompt,
  buildToolProtocolCard,
  detectInstructionLanguage,
  SYSTEM_PROMPT_TARGET_CHARS,
  SYSTEM_PROMPT_MAX_CHARS,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/systemPrompt.ts"));

const tools = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "READ_SCHEMA_SENTINEL",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path" },
          start_line: { type: "number", description: "First line" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "replace_in_file",
      description: "REPLACE_SCHEMA_SENTINEL",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          search_text: { type: "string" },
          replace_text: { type: "string" },
        },
        required: ["path", "search_text", "replace_text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "RUN_SCHEMA_SENTINEL",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          description: { type: "string" },
          cwd: { type: "string" },
        },
        required: ["command", "description"],
      },
    },
  },
];

function buildPrompt({
  intent = "execute",
  available = tools.map((tool) => tool.function.name),
  native = true,
  toolDefinitions = tools,
  instructions = null,
  mainMode = "main_mode",
  gameEngine,
  priority,
  goal,
  model = "qwen3.6",
} = {}) {
  return buildSystemPrompt(
    [],
    "/tmp/workspace",
    mainMode,
    "[D] src\n[F] package.json",
    [],
    [],
    intent === "plan" ? "plan" : intent === "execute" || intent === "goal" ? "edit" : "chat",
    "zh",
    instructions,
    gameEngine,
    intent,
    "english_core_localized_output",
    available,
    null,
    priority,
    { displayLanguage: "zh", resolvedResponseLanguage: "zh" },
    {
      activeProfile: "local",
      provider: "OMLX",
      model,
      toolProtocol: native ? "native" : "xml",
      nativeToolsEnabled: native,
      toolDefinitions,
    },
    undefined,
    goal,
  );
}

test("native mode treats provider schemas as the sole tool truth and does not duplicate descriptions", () => {
  const card = buildToolProtocolCard({
    activeProfile: "local",
    provider: "OMLX",
    toolProtocol: "native",
    nativeToolsEnabled: true,
    availableToolNames: tools.map((tool) => tool.function.name),
    toolDefinitions: tools,
    language: "en",
  });
  assert.match(card, /native schemas are the sole source of truth/i);
  assert.doesNotMatch(card, /READ_SCHEMA_SENTINEL|REPLACE_SCHEMA_SENTINEL|RUN_SCHEMA_SENTINEL/);
  assert.doesNotMatch(card, /search_text: string/);
  assert.doesNotMatch(card, /<tool_use>/);
});

test("XML fallback derives exact argument names, optionality, descriptions, and example from schemas", () => {
  const card = buildToolProtocolCard({
    activeProfile: "local",
    provider: "OMLX",
    toolProtocol: "xml",
    nativeToolsEnabled: false,
    availableToolNames: tools.map((tool) => tool.function.name),
    toolDefinitions: tools,
    language: "en",
  });
  assert.match(card, /read_file\(path: string, start_line\?: number\)/);
  assert.match(card, /replace_in_file\(path: string, search_text: string, replace_text: string\)/);
  assert.match(card, /run_command\(command: string, description: string, cwd\?: string\)/);
  assert.match(card, /REPLACE_SCHEMA_SENTINEL/);
  assert.match(card, /<tool_call>\s*\{"name":"read_file","arguments":\{"path":"src\/example\.ts"\}\}\s*<\/tool_call>/);
  assert.doesNotMatch(card, /replace_in_file\(path, search, replace\)/);
});

test("XML fallback uses only the filtered active definitions", () => {
  const card = buildToolProtocolCard({
    activeProfile: "local",
    provider: "OMLX",
    toolProtocol: "xml",
    nativeToolsEnabled: false,
    availableToolNames: ["run_command"],
    toolDefinitions: tools,
    language: "en",
  });
  assert.match(card, /run_command\(/);
  assert.doesNotMatch(card, /read_file\(|replace_in_file\(/);
});

test("auto protocol selection depends on the active capability surface, not provider profile", () => {
  const base = {
    provider: "provider-is-metadata-only",
    toolProtocol: "auto",
    nativeToolsEnabled: false,
    availableToolNames: ["read_file"],
    toolDefinitions: [tools[0]],
    language: "en",
  };
  const local = buildToolProtocolCard({ ...base, activeProfile: "local" });
  const cloud = buildToolProtocolCard({ ...base, activeProfile: "cloud" });

  assert.equal(local, cloud);
  assert.match(local, /protocol=xml-text/);
  assert.match(local, /read_file\(path: string, start_line\?: number\)/);
  assert.doesNotMatch(local, /provider-is-metadata-only|profile=/);
});

test("game-engine MCP production modules contain no removed Studio lifecycle terminology", () => {
  const targets = [
    "src/lib/systemPrompt.ts",
    "src/lib/toolCapabilities.ts",
    "src/lib/turnProcessArchive.ts",
    "src/lib/chat/chatToolSummary.ts",
    "src/lib/runtimeTools.ts",
    "src/lib/replyOptions.ts",
    "src/lib/streamDisplayPolicy.ts",
  ];
  const source = targets
    .map((target) => fsSync.readFileSync(path.join(workspaceRoot, target), "utf8"))
    .join("\n");

  assert.doesNotMatch(
    source,
    /GameStudio|gameStudio|game_studio|Game Studio|studio_workflow|activeStudioAgent|studio_auto|game-studio\//i,
  );
  assert.match(source, /GameEngine/);
  assert.match(source, /engine_mcp_first/);
});

test("systemPrompt no longer contains a second hardcoded tool-description catalog", () => {
  const source = fsSync.readFileSync(path.join(workspaceRoot, "src/lib/systemPrompt.ts"), "utf8");
  assert.doesNotMatch(source, /addToolDescription|TOOL_REQUIRED_ARGUMENTS/);
  assert.doesNotMatch(source, /replace_in_file:.*search, replace/);
});
