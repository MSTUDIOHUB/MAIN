import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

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
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ];

      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };

  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const providerCompatibility = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/providerCompatibility.ts"));
const toolFeedbackEnvelope = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/toolFeedbackEnvelope.ts"));
const { normalizeProviderResponseV1 } = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/runtime-v2/providerLane.ts"));
const { runtimeV2ProviderToolArgumentViolation } = loadTranspiledModuleSync(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderToolSchema.ts"));

const {
  NATIVE_TOOL_HISTORY_RESULT_BUDGET_CHARS,
  buildProviderCompatibilitySystemMessage,
  buildCompatibilityRetryMessages,
  buildTranscriptCompatibilityRetryMessages,
  ensureProviderCompatibilityMode,
  isolateNativeToolHistoryForActiveSurface,
  isProviderCompatibilityErrorMessage,
  isProviderImageContentCompatibilityErrorMessage,
  isNativeToolCompatibilityErrorMessage,
  isRequiredToolChoiceCompatibilityErrorMessage,
} = providerCompatibility;

const { TOOL_FEEDBACK_ENVELOPE_PREFIX, formatToolFeedbackEnvelope } = toolFeedbackEnvelope;

const readFileTool = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read one workspace file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative path." } },
      required: ["path"],
    },
  },
};

const writeFileTool = {
  type: "function",
  function: {
    name: "write_file",
    description: "Write one workspace file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["path", "content"],
    },
  },
};

test("provider compatibility error helper matches weak OpenAI-compatible gateways", () => {
  assert.equal(
    isProviderCompatibilityErrorMessage('HTTP 400 Bad Request: {"error":{"message":"Unsupported content type","type":"invalid_request_error"}}'),
    true,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage('HTTP 400 Bad Request: {"error":{"message":"Invalid type for messages[3].content","type":"invalid_request_error"}}'),
    true,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage("HTTP 400: Responses API is not supported"),
    true,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage("HTTP 400: Invalid 'messages' in payload"),
    true,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage('HTTP 400 Bad Request: {"error":{"message":"The `reasoning_content` in the thinking mode must be passed back to the API.","type":"invalid_request_error"}}'),
    false,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage('HTTP 400 Bad Request: {"error":{"message":"Unsupported parameter: reasoning_content"}}'),
    true,
  );
  assert.equal(
    isNativeToolCompatibilityErrorMessage('HTTP 400: Invalid "messages" in payload'),
    true,
  );
  assert.equal(
    isNativeToolCompatibilityErrorMessage("HTTP 400: invalid messages"),
    true,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage('HTTP 502 Bad Gateway: {"error":{"message":"Upstream request failed","type":"upstream_error"}}'),
    false,
  );
  assert.equal(
    isProviderImageContentCompatibilityErrorMessage('HTTP 400 Bad Request: {"error":{"message":"Unsupported image_url content type"}}'),
    true,
  );
  assert.equal(
    isProviderImageContentCompatibilityErrorMessage('HTTP 400: invalid tools payload'),
    false,
  );
});

test("required tool_choice incompatibility is classified without disabling native tools", () => {
  const thinkingModeError =
    "InternalError.Algo.InvalidParameter: The tool_choice parameter does not support being set to required or object in thinking mode";
  assert.equal(
    isRequiredToolChoiceCompatibilityErrorMessage(thinkingModeError),
    true,
  );
  assert.equal(
    isRequiredToolChoiceCompatibilityErrorMessage(
      "HTTP 400: Thinking mode does not support tool_choice",
    ),
    true,
  );
  assert.equal(
    isRequiredToolChoiceCompatibilityErrorMessage(
      "HTTP 400: Cannot specify tool_choice function while reasoning is enabled",
    ),
    true,
  );
  assert.equal(
    isRequiredToolChoiceCompatibilityErrorMessage(
      "HTTP 400: Invalid value 'required' for tool choice; supported values are none and auto",
    ),
    true,
  );
  assert.equal(
    isRequiredToolChoiceCompatibilityErrorMessage(
      "HTTP 400: unsupported parameter: tools",
    ),
    false,
  );
  assert.equal(
    isProviderCompatibilityErrorMessage(thinkingModeError),
    false,
    "a narrow tool_choice miss must not enter the broad XML transport fallback",
  );
  assert.equal(
    isProviderCompatibilityErrorMessage(
      'HTTP 400: {"type":"invalid_request_error","message":"temperature is out of range"}',
    ),
    false,
    "an error type alone is not evidence of a message/tool protocol incompatibility",
  );
});

test("transient 429/503 and auth failures never classify as compatibility fallbacks even when body mentions tools", async () => {
  const { createProviderHttpError, classifyProviderRequestFailure } = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/providerRequestFailure.ts"));
  for (const status of [401, 403, 429, 502, 503]) {
    const message = `HTTP ${status}: {"error":{"type":"rate_limit_error","message":"Request limit for tools and tool_choice required was exceeded."}}`;
    assert.equal(isProviderCompatibilityErrorMessage(message), false, `status ${status}`);
    assert.equal(isNativeToolCompatibilityErrorMessage(message), false, `status ${status}`);
    assert.equal(isRequiredToolChoiceCompatibilityErrorMessage(message), false, `status ${status}`);
    assert.equal(isProviderImageContentCompatibilityErrorMessage(message), false, `status ${status}`);
  }
  const err429 = createProviderHttpError(429, "Too Many Requests", "HTTP 400: unsupported parameter response_format", "30");
  assert.match(err429.message, /^HTTP 429:/);
  assert.deepEqual(classifyProviderRequestFailure(err429), {
    kind: "transient", status: 429, code: undefined, retryAfterMs: 30_000,
  });
});
