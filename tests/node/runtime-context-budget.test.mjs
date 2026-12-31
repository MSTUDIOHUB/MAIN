import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        path.join(base, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTs(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(
    module.exports,
    module,
    runtimeRequire,
  );
  cache.set(normalized, module.exports);
  return module.exports;
}

const budget = loadTs(path.join(
  workspaceRoot,
  "src/lib/runtimeContextBudget.ts",
));
const providerSettings = loadTs(path.join(
  workspaceRoot,
  "src/lib/providerLaneSettings.ts",
));
const executionText = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionText.ts",
));
const submissionContext = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/submissionContext.ts",
));
const providerRequest = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderRequest.ts",
));

const GIB = 1024 ** 3;

test("provider model metadata and loaded status define a real local capability", () => {
  const capability = budget.parseOpenAiLocalModelCapability({
    model: "Qwen3.6-35B-A3B-6bit",
    modelsPayload: {
      data: [{
        id: "Qwen3.6-35B-A3B-6bit",
        max_model_len: 262_144,
      }],
    },
    statusPayload: {
      models: [{
        id: "Qwen3.6-35B-A3B-6bit",
        loaded: true,
        is_loading: false,
        max_tokens: 4_096,
        preserve_thinking_default: true,
      }],
    },
  });

  assert.deepEqual(capability, {
    providerContextLimit: 262_144,
    providerOutputLimit: null,
    loaded: true,
    preserveAssistantReasoning: true,
  });
});

test("only semantically explicit provider fields define a hard output limit", () => {
  const capability = budget.parseOpenAiLocalModelCapability({
    model: "bounded-output-model",
    modelsPayload: {
      data: [{
        id: "bounded-output-model",
        max_context_length: 65_536,
        max_output_tokens: 8_192,
      }],
    },
    statusPayload: {
      models: [{
        id: "bounded-output-model",
        loaded: true,
        max_tokens: 2_048,
      }],
    },
  });

  assert.equal(capability.providerOutputLimit, 8_192);
});

test("provider output metadata caps generation without shrinking the admitted input context", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    providerOutputLimit: 4_096,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
  });

  assert.ok(resolved.contextLimit > 32_768);
  assert.equal(resolved.outputBudget, 4_096);
  assert.equal(
    resolved.inputBudget,
    resolved.contextLimit - 4_096,
  );
  assert.equal(resolved.providerOutputLimit, 4_096);
});

test("healthy memory can expand a loaded model above the configured fallback without exceeding provider capacity", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
  });

  assert.ok(resolved.contextLimit > 32_768);
  assert.ok(resolved.contextLimit <= 262_144);
  assert.ok(resolved.inputBudget > 32_768);
  assert.ok(resolved.outputBudget > 8_192);
  assert.ok(resolved.readWindowChars > 32_000);
  assert.equal(resolved.source, "provider_and_memory");
});

test("unknown model capacity never guesses a larger context than configured", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: null,
    modelLoaded: null,
    availableMemoryBytes: 24 * GIB,
    reservedOutputTokens: 8_192,
  });

  assert.equal(resolved.contextLimit, 32_768);
  assert.equal(resolved.source, "configured");
});

test("memory pressure can lower the effective budget but never below the runtime minimum", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 131_072,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 900 * 1024 ** 2,
    reservedOutputTokens: 4_096,
  });

  assert.equal(resolved.contextLimit, 4_096);
  assert.equal(resolved.inputBudget, 0);
  assert.equal(resolved.readWindowChars, 4_000);
});

test("runtime budget resolver uses authenticated provider facts and current memory once", async () => {
  const requested = [];
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Qwen3.6-35B-A3B-6bit",
      apiKey: "secret-not-logged",
      contextLimit: 32_768,
      toolProtocol: "auto",
    },
  }, {
    getSystemMemory: async () => ({
      total_gb: 64,
      available_gb: 12,
      total_bytes: 64 * GIB,
      available_bytes: 12 * GIB,
    }),
    requestJson: async (url, headers) => {
      requested.push({
        url,
        authorizationPresent: Boolean(headers.authorization),
      });
      if (url.endsWith("/models/status")) {
        return {
          models: [{
            id: "Qwen3.6-35B-A3B-6bit",
            loaded: true,
            is_loading: false,
          }],
        };
      }
      return {
        data: [{
          id: "Qwen3.6-35B-A3B-6bit",
          max_model_len: 262_144,
        }],
      };
    },
  });

  assert.ok(resolved.contextLimit > 32_768);
  assert.deepEqual(
    requested.map((entry) => entry.url),
    [
      "http://127.0.0.1:8000/v1/models",
      "http://127.0.0.1:8000/v1/models/status",
    ],
  );
  assert.ok(requested.every((entry) => entry.authorizationPresent));
});

test("Ollama uses the loaded model's effective native context without guessing concurrency", async () => {
  const requested = [];
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      provider: "ollama",
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen3:30b",
      apiKey: "",
      contextLimit: 16_384,
    },
  }, {
    getSystemMemory: async () => ({
      total_gb: 64,
      available_gb: 12,
      total_bytes: 64 * GIB,
      available_bytes: 12 * GIB,
    }),
    requestJson: async (url) => {
      requested.push(url);
      return {
        models: [{
          name: "qwen3:30b",
          model: "qwen3:30b",
          context_length: 65_536,
        }],
      };
    },
  });

  assert.deepEqual(requested, [
    "http://127.0.0.1:11434/api/ps",
  ]);
  assert.equal(resolved.providerContextLimit, 65_536);
  assert.equal(resolved.contextLimit, 65_536);
  assert.equal(resolved.source, "provider_and_memory");
  assert.equal(resolved.providerOutputLimit, null);
});

test("an unloaded Ollama model keeps the configured context fallback", async () => {
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      provider: "Ollama",
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen3:30b",
      contextLimit: 24_576,
    },
  }, {
    getSystemMemory: async () => ({
      total_gb: 64,
      available_gb: 24,
      total_bytes: 64 * GIB,
      available_bytes: 24 * GIB,
    }),
    requestJson: async () => ({ models: [] }),
  });

  assert.equal(resolved.contextLimit, 24_576);
  assert.equal(resolved.providerContextLimit, null);
  assert.equal(resolved.source, "configured");
});

test("LM Studio uses the selected loaded instance's configured context", async () => {
  const requested = [];
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      provider: "LM Studio",
      endpoint: "http://127.0.0.1:1234/v1",
      model: "qwen/qwen3-coder",
      apiKey: "lm-token",
      contextLimit: 16_384,
    },
  }, {
    getSystemMemory: async () => ({
      total_gb: 64,
      available_gb: 12,
      total_bytes: 64 * GIB,
      available_bytes: 12 * GIB,
    }),
    requestJson: async (url, headers) => {
      requested.push({
        url,
        authorizationPresent: Boolean(headers.authorization),
      });
      return {
        models: [{
          key: "qwen/qwen3-coder",
          max_context_length: 131_072,
          loaded_instances: [{
            id: "qwen/qwen3-coder",
            config: {
              context_length: 65_536,
            },
          }],
        }],
      };
    },
  });

  assert.deepEqual(requested, [{
    url: "http://127.0.0.1:1234/api/v1/models",
    authorizationPresent: true,
  }]);
  assert.equal(resolved.providerContextLimit, 65_536);
  assert.equal(resolved.contextLimit, 65_536);
  assert.equal(resolved.source, "provider_and_memory");
  assert.equal(resolved.providerOutputLimit, null);
});

test("an unknown OpenAI-compatible provider keeps the configured fallback when loaded status is unavailable", async () => {
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      provider: "Custom Local",
      endpoint: "http://127.0.0.1:9000/v1",
      model: "custom-model",
      contextLimit: 20_480,
    },
  }, {
    getSystemMemory: async () => ({
      total_gb: 64,
      available_gb: 24,
      total_bytes: 64 * GIB,
      available_bytes: 24 * GIB,
    }),
    requestJson: async (url) => {
      if (url.endsWith("/models/status")) {
        throw new Error("unsupported endpoint");
      }
      return {
        data: [{
          id: "custom-model",
          max_context_length: 131_072,
        }],
      };
    },
  });

  assert.equal(resolved.providerContextLimit, 131_072);
  assert.equal(resolved.contextLimit, 20_480);
  assert.equal(resolved.source, "configured");
});

test("cloud Runs keep provider-managed context and do not probe local capacity", async () => {
  let probes = 0;
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "cloud",
    local: {
      endpoint: "http://127.0.0.1:8000/v1",
      model: "local-model",
      contextLimit: 32_768,
    },
  }, {
    getSystemMemory: async () => {
      probes += 1;
      throw new Error("must not be called");
    },
    requestJson: async () => {
      probes += 1;
      throw new Error("must not be called");
    },
  });

  assert.equal(resolved, null);
  assert.equal(probes, 0);
});

test("missing local endpoint or model uses configured fallback without probes", async () => {
  let probes = 0;
  const resolved = await budget.resolveRuntimeContextBudget({
    activeProfile: "local",
    local: {
      endpoint: "",
      model: "",
      contextLimit: 24_576,
    },
  }, {
    getSystemMemory: async () => {
      probes += 1;
      throw new Error("must not be called");
    },
    requestJson: async () => {
      probes += 1;
      throw new Error("must not be called");
    },
  });

  assert.equal(resolved.contextLimit, 24_576);
  assert.equal(resolved.source, "configured");
  assert.equal(probes, 0);
});

test("one resolved Run budget drives provider settings and read_file windows", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    preserveAssistantReasoning: true,
    availableMemoryBytes: 12 * GIB,
    reservedOutputTokens: 8_192,
  });
  const config = {
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Qwen3.6-35B-A3B-6bit",
      apiKey: "",
      contextLimit: 32_768,
      toolProtocol: "auto",
    },
  };
  const settings = providerSettings.deriveBudgetedStreamSettings(
    config,
    resolved,
  );
  const args = executionText.runtimeV2ContextBoundToolArguments(
    "read_file",
    { path: "src/main.js" },
    resolved,
  );
  const explicitSmaller = executionText.runtimeV2ContextBoundToolArguments(
    "read_file",
    { path: "src/main.js", max_chars: 12_000 },
    resolved,
  );
  const parallelBatch = executionText.runtimeV2ContextBoundToolArguments(
    "read_file",
    { path: "src/main.js" },
    resolved,
    { parallelReadCount: 3 },
  );

  assert.equal(settings.contextLimit, resolved.contextLimit);
  assert.equal(
    settings.reasoningRequest,
    "auto",
    "Runtime must preserve the local provider/model reasoning default",
  );
  assert.equal(settings.preserveAssistantReasoning, true);
  assert.deepEqual(
    providerSettings.deriveProviderAdapterCapabilities(settings),
    {
      nativeToolRoundTrip: true,
      reasoningToggle: true,
    },
  );
  assert.deepEqual(
    providerSettings.deriveProviderAdapterCapabilities({
      provider: "LM Studio",
    }),
    {
      nativeToolRoundTrip: true,
      reasoningToggle: false,
    },
  );
  assert.equal(args.max_chars, resolved.readWindowChars);
  assert.equal(explicitSmaller.max_chars, 12_000);
  assert.equal(
    parallelBatch.max_chars,
    Math.floor(resolved.readWindowChars / 3),
  );
  assert.equal(
    executionText.runtimeV2ParallelReadCount([
      { name: "read_file" },
      { name: "grep_search" },
      { name: "read_file" },
    ]),
    2,
  );
  assert.ok(args.max_chars > 32_000);
});

test("knowledge and Skill receipts share the same batch read window", () => {
  assert.equal(executionText.runtimeV2ParallelReadCount([{ name: "knowledge_search" }, { name: "knowledge_get_excerpt" }, { name: "read_file" }, { name: "load_skill" }]), 4);
});

test("Skill reference windows share the Run read budget and support explicit continuation", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768, providerContextLimit: 262_144,
    modelLoaded: true, availableMemoryBytes: 12 * GIB,
  });
  const initial = executionText.runtimeV2ContextBoundToolArguments("load_skill", { skill_id: "s:12345678" }, resolved);
  assert.ok(initial.max_chars < resolved.readWindowChars, "the default reference entry should leave room for task evidence");
  const calls = [{ name: "read_file" }, { name: "load_skill" }];
  const parallelReadCount = executionText.runtimeV2ParallelReadCount(calls);
  assert.equal(parallelReadCount, 2);
  const continuation = executionText.runtimeV2ContextBoundToolArguments("load_skill", {
    skill_id: "s:12345678", start_line: 100, expected_version: "12345678", max_chars: resolved.readWindowChars,
  }, resolved, { parallelReadCount });
  assert.equal(continuation.start_line, 100);
  assert.equal(continuation.expected_version, "12345678");
  assert.equal(continuation.max_chars, Math.floor(resolved.readWindowChars / 2));
  const providerManaged = executionText.runtimeV2ContextBoundToolArguments("load_skill", { skill_id: "s:12345678" });
  assert.ok(providerManaged.max_chars > 0);
  const planDefault = { skillDefaultWindowChars: 10_000 };
  assert.equal(executionText.runtimeV2ContextBoundToolArguments("load_skill", { skill_id: "s:12345678" }, undefined, planDefault).max_chars, 10_000);
  assert.equal(executionText.runtimeV2ContextBoundToolArguments("load_skill", {
    skill_id: "s:12345678", resource: "references/test.md", max_chars: 12_000,
  }, undefined, planDefault).max_chars, 12_000);
});

test("small and parallel Skill reads cannot exceed the admitted Run window", () => {
  const resolved = budget.computeRuntimeContextBudget({ configuredContextLimit: 4_096 });
  for (const count of [1, 2, 4]) {
    const max = Math.floor(resolved.readWindowChars / count);
    for (const args of [{ skill_id: "workflow" }, { skill_id: "workflow", max_chars: 100_000 },
      { skill_id: "workflow", resource: "references/check.md", max_chars: 100_000, expected_version: "resource-v1", start_line: 2 }]) {
      const actual = executionText.runtimeV2ContextBoundToolArguments("load_skill", args, resolved, { parallelReadCount: count });
      assert.ok(actual.max_chars <= max, `${count} reads: ${actual.max_chars} exceeds ${max}`);
      assert.ok(actual.max_chars > 0);
      for (const key of ["resource", "expected_version", "start_line"]) assert.equal(actual[key], args[key]);
    }
  }
  const requested = executionText.runtimeV2ContextBoundToolArguments("load_skill", { max_chars: 17 }, resolved);
  assert.equal(requested.max_chars, 17);
  const listing = { operation: "list", limit: 2 };
  assert.deepEqual(executionText.runtimeV2ContextBoundToolArguments("load_skill", listing, resolved), listing);
});

test("Runtime preserves a complete admitted read window instead of truncating it again", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
  });
  const content = [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "truncated: false",
    "---CONTENT START---",
    "x".repeat(48_000),
    "---CONTENT END---",
  ].join("\n");

  const retained = executionText.boundedRuntimeV2ToolContent(
    "read_file",
    content,
    resolved,
  );

  assert.equal(retained, content);
  assert.doesNotMatch(retained, /Runtime v2 truncated/);
});

test("native and compatibility tool protocols share a bounded decision output budget", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
  });
  const command = {
    payload: {
      toolExpectation: "required",
    },
  };

  assert.equal(
    providerRequest.runtimeV2ExecutionProviderOutputTokenLimit(
      command,
      false,
      resolved,
    ),
    Math.min(
      resolved.outputBudget,
      providerRequest.RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS,
    ),
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionProviderOutputTokenLimit(
      { payload: { mode: "execute" } },
      false,
      resolved,
      "closed_recovery",
    ),
    Math.min(
      resolved.outputBudget,
      providerRequest.RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS,
    ),
    "a closed action window uses the recovery ceiling on its first request",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionProviderOutputTokenLimit(
      command,
      true,
      resolved,
    ),
    Math.min(
      resolved.outputBudget,
      providerRequest.RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS,
    ),
  );

  for (const [mode, expected] of [
    ["execute", providerRequest.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS],
    ["validate", providerRequest.RUNTIME_V2_EXECUTION_VALIDATION_MAX_OUTPUT_TOKENS],
    // Answer synthesis consumes its Run allocation within the shared parent
    // request ceiling; it is not bounded by the smaller action-recovery cap.
    ["conclude", providerRequest.RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS],
  ]) {
    assert.equal(
      providerRequest.runtimeV2ExecutionProviderOutputTokenLimit(
        { payload: { mode } },
        false,
        resolved,
      ),
      Math.min(resolved.outputBudget, expected),
    );
  }
  assert.equal(
    providerRequest.runtimeV2ExecutionProviderOutputTokenLimit(
      {
        payload: {
          mode: "execute",
          recoveryPressure: { reason: "empty_response", occurrence: 1 },
        },
      },
      false,
      resolved,
    ),
    Math.min(
      resolved.outputBudget,
      providerRequest.RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS,
    ),
  );
});

test("semantic action and recovery boundaries preserve configured reasoning", () => {
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "explicit",
      providerSupportsReasoningToggle: true,
      structuredActionRequired: true,
    }),
    "explicit",
    "required action selection does not prove a reasoning decoder failure",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "explicit",
      providerSupportsReasoningToggle: false,
      structuredActionRequired: true,
    }),
    "explicit",
    "reasoning policy never invents an unsupported provider toggle",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      structuredActionRequired: true,
    }),
    "auto",
    "an action boundary preserves the model's configured reasoning",
  );
  for (const configured of ["auto", "explicit", "off"]) {
    assert.equal(
      providerRequest.runtimeV2ExecutionReasoningRequest({
        configured,
        providerSupportsReasoningToggle: true,
      }),
      configured,
      "visible source and an available mutation tool do not create an action boundary",
    );
  }
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: false,
    }),
    "auto",
    "providers without a documented toggle retain their configured behavior",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      recoveringFromRejectedAction: true,
      recoveryStage: "reconsider",
    }),
    "auto",
    "semantic rejection does not change reasoning capability",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      recoveringFromRejectedAction: true,
      recoveryStage: "reframe",
    }),
    "auto",
    "sustained semantic rejection remains an optional-action decision",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "off",
      providerSupportsReasoningToggle: true,
      recoveringFromRejectedAction: true,
      recoveryStage: "alternative",
    }),
    "off",
    "an explicit user/provider off setting remains authoritative",
  );
});

test("Run admission attaches one immutable budget object to the submission context", () => {
  const resolved = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
  });
  const original = {
    turnId: "turn-1",
    runtimeContextBudget: null,
  };
  const attached = submissionContext.withRuntimeV2ContextBudget(
    original,
    resolved,
  );

  assert.notEqual(attached, original);
  assert.equal(attached.runtimeContextBudget, resolved);
  assert.equal(original.runtimeContextBudget, null);
});

test("pressure compaction never drops a trailing phase authority instruction", () => {
  const messages = [
    { role: "system", content: "root authority" },
    { role: "user", content: "fix the complete objective" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "read-1",
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({ path: "src/main.js" }),
        },
      }],
    },
    {
      role: "tool",
      tool_call_id: "read-1",
      content: "x".repeat(80_000),
    },
    {
      role: "system",
      content: "submit the evidence-backed result now",
    },
  ];
  const bounded = budget.boundRuntimeMessagesToContext(messages, {
    contextLimit: 8_192,
    reservedOutputTokens: 4_096,
  });

  assert.equal(
    bounded.at(-1).content,
    "submit the evidence-backed result now",
  );
  assert.ok(bounded.some((message) =>
    message.role === "user" &&
    message.content === "fix the complete objective"
  ));
});

test("a large displaced batch does not strand smaller earlier evidence outside the budget", () => {
  const pair = (id, content) => [
    { role: "assistant", content: "", tool_calls: [
      { id, type: "function", function: { name: "read_file", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: id, content },
  ];
  const small = pair("small", "anchor");
  const large = pair("large", "x".repeat(200));
  const latest = pair("latest", "current");
  const messages = [...small, ...large, ...latest];
  const bounded = budget.boundRuntimeMessageGroupsToInputBudget(messages, 13, {
    measureMessages: items => items.reduce((size, item) => size + item.content.length, 0),
  });
  assert.deepEqual(bounded, [...small, ...latest]);
});

test("lossless Run pressure evicts complete tool batches across intervening anchors", () => {
  const messages = [
    { role: "system", content: "root authority" },
    { role: "user", content: "current objective" },
    { role: "assistant", content: "old batch", tool_calls: [
      { id: "old-a", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
      { id: "old-b", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
    ] },
    { role: "tool", tool_call_id: "old-a", content: "const a = 1;\r\n".repeat(1_200) },
    { role: "system", content: "workspace authority anchor" },
    { role: "tool", tool_call_id: "old-b", content: "const b = 2;\r\n".repeat(1_200) },
    { role: "assistant", content: "latest command", tool_calls: [
      { id: "current", type: "function", function: { name: "run_command", arguments: '{"command":"test"}' } },
    ] },
    { role: "tool", tool_call_id: "current", content: "exitCode: 0\noriginal receipt\r\n" },
    { role: "system", content: "current phase authority" },
  ];
  const before = structuredClone(messages);
  const bounded = budget.boundRuntimeMessageGroupsToInputBudget(messages, 1_000);
  assert.deepEqual(messages, before);
  assert.deepEqual(bounded, messages.filter((message) => message.content !== "old batch" && !["old-a", "old-b"].includes(message.tool_call_id)));
  assert.equal(bounded.at(-2), messages.at(-2), "retained tool bytes remain identical objects");
});

test("lossless Run pressure rejects an oversized latest evidence packet instead of cropping source", () => {
  const messages = [
    { role: "system", content: "root authority" },
    { role: "user", content: "current objective" },
    { role: "assistant", content: "", tool_calls: [{ id: "source", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "source", content: "const a = 1;\r\n".repeat(1_200) },
  ];
  assert.throws(() => budget.boundRuntimeMessageGroupsToInputBudget(messages, 100), /RUNTIME_CONTEXT_BUDGET_EXCEEDED/);
  assert.equal(messages.at(-1).content, "const a = 1;\r\n".repeat(1_200));
});

test("zero available memory preserves a usable minimum context split and caps provider output downward only", () => {
  const zeroMemory = budget.computeRuntimeContextBudget({
    configuredContextLimit: 131_072,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 0,
    totalMemoryBytes: 64 * GIB,
    memoryPressureLevel: "normal",
  });
  assert.equal(zeroMemory.contextLimit, 4_096);
  assert.equal(zeroMemory.outputBudget, 1_024);
  assert.equal(zeroMemory.inputBudget, 3_072);
  assert.equal(zeroMemory.capabilityContextLimit, 262_144);
  assert.equal(zeroMemory.totalMemoryBytes, 64 * GIB);
  assert.equal(zeroMemory.memoryPressureLevel, "normal");

  const largeProviderOutput4k = budget.computeRuntimeContextBudget({
    configuredContextLimit: 131_072,
    providerContextLimit: 262_144,
    providerOutputLimit: 16_384,
    modelLoaded: true,
    availableMemoryBytes: 0,
  });
  assert.equal(largeProviderOutput4k.contextLimit, 4_096);
  assert.equal(largeProviderOutput4k.outputBudget, 1_024);
  assert.equal(largeProviderOutput4k.inputBudget, 3_072);

  const largeProviderOutput8k = budget.computeRuntimeContextBudget({
    configuredContextLimit: 131_072,
    providerContextLimit: 262_144,
    providerOutputLimit: 16_384,
    modelLoaded: true,
    availableMemoryBytes: 2.5 * GIB,
  });
  assert.equal(largeProviderOutput8k.contextLimit, 8_192);
  assert.equal(largeProviderOutput8k.outputBudget, 2_048);
  assert.equal(largeProviderOutput8k.inputBudget, 6_144);
});

test("memory-constrained budget errors reclassify only when memory shrank the window", () => {
  const inputError = new budget.RuntimeContextBudgetExceededError(
    "RUNTIME_CONTEXT_BUDGET_EXCEEDED: complete provider request exceeds the Run input budget",
  );

  const constrainedProvider = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 131_072,
    modelLoaded: true,
    availableMemoryBytes: 0,
    totalMemoryBytes: 64 * GIB,
    memoryPressureLevel: "normal",
  });
  assert.equal(budget.isMemoryConstrainedRuntimeBudget(constrainedProvider), true);
  const reclassifiedProvider = budget.reclassifyMemoryConstrainedBudgetError(inputError, constrainedProvider);
  assert.ok(reclassifiedProvider instanceof budget.RuntimeMemoryBudgetInsufficientError);
  assert.equal(reclassifiedProvider.code, budget.RUNTIME_MEMORY_BUDGET_INSUFFICIENT);

  const constrainedConfigured = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: null,
    modelLoaded: null,
    availableMemoryBytes: 1.5 * GIB,
    memoryPressureLevel: "normal",
  });
  assert.equal(constrainedConfigured.contextLimit, 4_096);
  assert.equal(budget.isMemoryConstrainedRuntimeBudget(constrainedConfigured), true);
  assert.ok(
    budget.reclassifyMemoryConstrainedBudgetError(inputError, constrainedConfigured) instanceof
      budget.RuntimeMemoryBudgetInsufficientError,
  );

  for (const pressure of ["warning", "critical"]) {
    const pressured = budget.computeRuntimeContextBudget({
      configuredContextLimit: 32_768,
      providerContextLimit: 262_144,
      modelLoaded: true,
      availableMemoryBytes: 12 * GIB,
      memoryPressureLevel: pressure,
    });
    assert.ok(pressured.contextLimit > 8_192);
    assert.ok(pressured.contextLimit < pressured.capabilityContextLimit);
    assert.equal(budget.isMemoryConstrainedRuntimeBudget(pressured), true);
    assert.ok(
      budget.reclassifyMemoryConstrainedBudgetError(inputError, pressured) instanceof
        budget.RuntimeMemoryBudgetInsufficientError,
    );
  }

  const configured4k = budget.computeRuntimeContextBudget({
    configuredContextLimit: 4_096,
    providerContextLimit: null,
    modelLoaded: null,
    availableMemoryBytes: 32 * GIB,
    memoryPressureLevel: "normal",
  });
  assert.equal(budget.isMemoryConstrainedRuntimeBudget(configured4k), false);
  assert.equal(budget.reclassifyMemoryConstrainedBudgetError(inputError, configured4k), inputError);

  const normalLargeReduced = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 262_144,
    modelLoaded: true,
    availableMemoryBytes: 12 * GIB,
    memoryPressureLevel: "normal",
  });
  assert.ok(normalLargeReduced.contextLimit > 8_192);
  assert.equal(budget.isMemoryConstrainedRuntimeBudget(normalLargeReduced), false);
  assert.equal(budget.reclassifyMemoryConstrainedBudgetError(inputError, normalLargeReduced), inputError);

  const noMemorySample = budget.computeRuntimeContextBudget({
    configuredContextLimit: 4_096,
    providerContextLimit: 131_072,
    modelLoaded: false,
    availableMemoryBytes: null,
  });
  assert.equal(budget.isMemoryConstrainedRuntimeBudget(noMemorySample), false);
  assert.equal(budget.reclassifyMemoryConstrainedBudgetError(inputError, noMemorySample), inputError);
});

test("reclaimTargetBudget caps lower-priority groups at watermark while preserving priority-2 and hard-budget groups up to inputBudget", () => {
  const pair = (id, content) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: id, content },
  ];
  const measure = (items) => items.reduce((sum, item) => sum + (typeof item.content === "string" ? item.content.length : 0), 0);
  const messages = [
    { role: "system", content: "S" }, // 1
    { role: "user", content: "U" }, // 1
    ...pair("pending", "P".repeat(30)), // 30 (priority 1 via secondaryPriorityToolCallIds)
    ...pair("ordinaryOld", "O".repeat(30)), // 30 (priority 0)
    ...pair("ordinaryNew", "N".repeat(35)), // 35 (priority 0, newer than pending)
    ...pair("hardFail", "F".repeat(20)), // 20 (hardBudgetToolCallIds, priority 0)
    ...pair("active", "A".repeat(20)), // 20 (priority 2 via priorityToolCallIds)
    ...pair("latest", "L".repeat(10)), // 10 (protected)
  ];
  // Protected = 1 + 1 + 10 = 12.
  // softBudget = 72:
  //   active (p2, hardBudget=100): 12 + 20 = 32 <= 100 -> kept
  //   pending (p1, softBudget=72): 32 + 30 = 62 <= 72 -> kept (wins over newer ordinaryNew!)
  //   ordinaryNew (p0, softBudget=72): 62 + 35 = 97 > 72 -> skipped
  //   ordinaryOld (p0, softBudget=72): 62 + 30 = 92 > 72 -> skipped
  //   hardFail (p0, hardBudget=100): 62 + 20 = 82 <= 100 -> kept (allowed past softBudget!)
  const bounded = budget.boundRuntimeMessageGroupsToInputBudget(messages, 100, {
    reclaimTargetBudget: 72,
    priorityToolCallIds: new Set(["active"]),
    secondaryPriorityToolCallIds: new Set(["pending"]),
    hardBudgetToolCallIds: new Set(["hardFail"]),
    measureMessages: measure,
  });
  const keptIds = bounded.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(keptIds, ["pending", "hardFail", "active", "latest"]);
  assert.equal(measure(bounded), 82);
  assert.ok(measure(bounded) > 72 && measure(bounded) <= 100);
});

test("boundRuntimeMessageGroupsToInputBudget ranks priorityMessages above reclaimPriorityToolCallIds and orders replays by recency", () => {
  const pair = (id, content) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: id, content },
  ];
  const measure = (items) => items.reduce((sum, item) => sum + (typeof item.content === "string" ? item.content.length : 0), 0);
  const priorAnchor = { role: "assistant", content: "A".repeat(20) };
  const messages = [
    { role: "system", content: "S" }, // 1
    { role: "user", content: "Old" }, // 3
    priorAnchor, // 20 (priorityMessages -> tier 3, softBudget)
    { role: "user", runtimeTurnId: "t1", content: "Current" }, // 7
    ...pair("oldestReadReplayedMostRecently", "R".repeat(25)), // 25 (reclaim tier 2, order 100)
    ...pair("newerReadReplayedEarlier", "E".repeat(25)), // 25 (reclaim tier 2, order 20)
    ...pair("latest", "L".repeat(10)), // 10 (protected)
  ];
  // Protected = 1 + 3 + 7 + 10 = 21. softBudget = 68.
  // tier 3 anchor fits (21 + 20 = 41 <= 68).
  // tier 2 oldestReadReplayedMostRecently (order 100) wins over newerReadReplayedEarlier (order 20): 41 + 25 = 66 <= 68.
  const bounded = budget.boundRuntimeMessageGroupsToInputBudget(messages, 100, {
    reclaimTargetBudget: 68,
    priorityMessages: new Set([priorAnchor]),
    reclaimPriorityToolCallIds: new Set(["oldestReadReplayedMostRecently", "newerReadReplayedEarlier"]),
    priorityOrderByToolCallId: new Map([
      ["oldestReadReplayedMostRecently", 100],
      ["newerReadReplayedEarlier", 20],
    ]),
    measureMessages: measure,
  });
  assert.ok(bounded.includes(priorAnchor), "prior-turn assistant anchor must beat older reclaim replays");
  assert.deepEqual(
    bounded.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
    ["oldestReadReplayedMostRecently", "latest"],
  );
  assert.equal(measure(bounded), 66);
});

test("model-aware KV density and statusRecord runtime cap refine local context estimates", () => {
  assert.equal(budget.estimateLocalKvMiBPer1kTokens(), 130);
  assert.equal(budget.estimateLocalKvMiBPer1kTokens({ model: "fixture" }), 130);
  assert.equal(budget.estimateLocalKvMiBPer1kTokens({ model: "Qwen4-35B-A3B-oQ4e-mtp", configModelType: "qwen4_moe" }), 72);
  assert.equal(budget.estimateLocalKvMiBPer1kTokens({ model: "Mixtral-8x7B-A13B" }), 96);
  assert.equal(budget.estimateLocalKvMiBPer1kTokens({ model: "Llama-3-70B-Instruct" }), 192);
  assert.equal(budget.estimateLocalKvMiBPer1kTokens({ model: "Llama-3-70B-Instruct-4bit" }), 130);

  const moeCap = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 1_048_576,
    modelLoaded: true,
    availableMemoryBytes: 16 * GIB,
    model: "Qwen4-35B-A3B-oQ4e-mtp",
    configModelType: "qwen4_moe",
  });
  const defaultCap = budget.computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 1_048_576,
    modelLoaded: true,
    availableMemoryBytes: 16 * GIB,
    model: "fixture",
  });
  assert.ok(moeCap.contextLimit > defaultCap.contextLimit);

  const parsed = budget.parseOpenAiLocalModelCapability({
    model: "Qwen4-35B-A3B-oQ4e-mtp",
    modelsPayload: { data: [{ id: "Qwen4-35B-A3B-oQ4e-mtp", max_model_len: 1_048_576 }] },
    statusPayload: { models: [{ id: "Qwen4-35B-A3B-oQ4e-mtp", loaded: true, kv_cache_limit: 131_072, config_model_type: "qwen4_moe" }] },
  });
  assert.equal(parsed.providerContextLimit, 131_072);
  assert.equal(parsed.configModelType, "qwen4_moe");
});
