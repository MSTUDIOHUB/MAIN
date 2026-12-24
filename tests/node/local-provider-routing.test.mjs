import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();

async function loadTranspiledModule(sourcePath) {
  const source = await fs.readFile(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, require);
  return module.exports;
}

test("local provider routing sends Ollama /v1 endpoints through the Rust proxy", async () => {
  const {
    endpointLooksOpenAiCompatible,
    shouldUseRustProxyForLocalProvider,
  } = await loadTranspiledModule(path.join(workspaceRoot, "src/lib/localProviderRouting.ts"));

  assert.equal(endpointLooksOpenAiCompatible("http://127.0.0.1:11434/v1"), true);
  assert.equal(endpointLooksOpenAiCompatible("http://127.0.0.1:11434/v1/"), true);
  assert.equal(endpointLooksOpenAiCompatible("http://127.0.0.1:11434/api/chat"), false);
  assert.equal(endpointLooksOpenAiCompatible("http://127.0.0.1:11434"), false);

  assert.equal(shouldUseRustProxyForLocalProvider("Ollama", "http://127.0.0.1:11434/v1"), true);
  assert.equal(shouldUseRustProxyForLocalProvider("Ollama", "http://127.0.0.1:11434"), false);
  assert.equal(shouldUseRustProxyForLocalProvider("LM Studio", "http://127.0.0.1:1234/v1"), true);
  assert.equal(shouldUseRustProxyForLocalProvider("OMLX", "http://127.0.0.1:11535/v1"), true);
});

function loadTsGraphSync(entryPath, mocks = {}) {
  const nodeFs = require("node:fs");
  const cache = new Map();
  function load(filePath) {
    const resolved = path.resolve(filePath);
    if (cache.has(resolved)) return cache.get(resolved);
    const source = nodeFs.readFileSync(resolved, "utf8");
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
      fileName: resolved,
    }).outputText;
    const module = { exports: {} };
    cache.set(resolved, module.exports);
    const localRequire = createRequire(resolved);
    const req = (spec) => {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
      if (spec.startsWith(".")) {
        const base = path.resolve(path.dirname(resolved), spec);
        for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
          if (nodeFs.existsSync(candidate)) return load(candidate);
        }
      }
      return localRequire(spec);
    };
    const factory = new Function("exports", "module", "require", transpiled);
    factory(module.exports, module, req);
    return module.exports;
  }
  return load(entryPath);
}

test("normalizeLocalConfig persists local reasoningMode and reasoningEffort with safe fallbacks", () => {
  const { normalizeLocalConfig } = loadTsGraphSync(
    path.join(workspaceRoot, "src/store/slices/configSlice.ts"),
  );

  const legacy = normalizeLocalConfig({
    provider: "OMLX",
    endpoint: "http://127.0.0.1:8000/v1",
    model: "Muse-Glimmer-1.5-30B-oQ4e",
  });
  assert.equal(legacy.reasoningMode, "auto");
  assert.equal(legacy.reasoningEffort, "auto");

  const custom = normalizeLocalConfig({
    provider: "OMLX",
    reasoningMode: "on",
    reasoningEffort: "medium",
  });
  assert.equal(custom.reasoningMode, "on");
  assert.equal(custom.reasoningEffort, "medium");

  const invalid = normalizeLocalConfig(
    { reasoningMode: "bogus", reasoningEffort: "extreme" },
    custom,
  );
  assert.equal(invalid.reasoningMode, "on");
  assert.equal(invalid.reasoningEffort, "medium");
});

test("deriveStreamSettings maps local reasoningMode and reasoningEffort into stream settings", () => {
  const { deriveStreamSettings } = loadTsGraphSync(
    path.join(workspaceRoot, "src/lib/providerLaneSettings.ts"),
  );

  const baseConfig = {
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Muse-Glimmer-1.5-30B-oQ4e",
      contextLimit: 16384,
      apiKey: "",
    },
  };

  const autoSettings = deriveStreamSettings(baseConfig);
  assert.equal(autoSettings.reasoningRequest, "auto");
  assert.equal(autoSettings.localReasoningMode, "auto");
  assert.equal(autoSettings.localReasoningEffort, "auto");

  const onLowSettings = deriveStreamSettings({
    ...baseConfig,
    local: { ...baseConfig.local, reasoningMode: "on", reasoningEffort: "low" },
  });
  assert.equal(onLowSettings.reasoningRequest, "auto");
  assert.equal(onLowSettings.localReasoningMode, "on");
  assert.equal(onLowSettings.localReasoningEffort, "low");

  const offSettings = deriveStreamSettings({
    ...baseConfig,
    local: { ...baseConfig.local, reasoningMode: "off", reasoningEffort: "xhigh" },
  });
  assert.equal(offSettings.reasoningRequest, "off");
  assert.equal(offSettings.localReasoningMode, "off");
  assert.equal(offSettings.localReasoningEffort, "xhigh");
});

test("parseOmlxModelReasoningCapabilities extracts Muse-Glimmer, Qwen4, and Qwen3-Coder status metadata", () => {
  const { parseOmlxModelReasoningCapabilities } = loadTsGraphSync(
    path.join(workspaceRoot, "src/lib/runtimeContextBudget.ts"),
    {
      "@tauri-apps/api/core": { invoke: async () => { throw new Error("unexpected invoke"); } },
      "./contextTrim": {},
      "./ipc": {},
    },
  );

  const parsed = parseOmlxModelReasoningCapabilities({
    models: [
      {
        id: "Muse-Glimmer-1.5-30B-oQ4e",
        config_model_type: "muse_glimmer",
        thinking_default: null,
        reasoning_efforts: ["low", "medium", "high", "xhigh"],
        reasoning_levels: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "Qwen4-35B-A3B-oQ4e-mtp",
        config_model_type: "qwen4_moe",
        thinking_default: true,
        reasoning_efforts: null,
        reasoning_levels: ["off", "LOW", "high", "xhigh", "low"],
      },
      {
        id: "Qwen3-Coder-30B-A3B-Instruct-4bit",
        config_model_type: "qwen3_moe",
        thinking_default: null,
        reasoning_efforts: null,
        reasoning_levels: [],
      },
    ],
  });

  assert.deepEqual(parsed["Muse-Glimmer-1.5-30B-oQ4e"], {
    configModelType: "muse_glimmer",
    thinkingDefault: null,
    reasoningLevels: ["low", "medium", "high", "xhigh"],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
  });
  assert.deepEqual(parsed["Qwen4-35B-A3B-oQ4e-mtp"], {
    configModelType: "qwen4_moe",
    thinkingDefault: true,
    reasoningLevels: ["off", "low", "high", "xhigh"],
    reasoningEfforts: [],
  });
  assert.deepEqual(parsed["Qwen3-Coder-30B-A3B-Instruct-4bit"], {
    configModelType: "qwen3_moe",
    thinkingDefault: null,
    reasoningLevels: [],
    reasoningEfforts: [],
  });
  assert.deepEqual(parseOmlxModelReasoningCapabilities(null), {});
});
