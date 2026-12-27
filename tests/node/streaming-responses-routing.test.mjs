import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();

async function loadStreamingModule(invokeMock, listenMock) {
  const sourcePath = path.join(workspaceRoot, "src/lib/streaming.ts");
  const source = await fs.readFile(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: sourcePath,
  }).outputText;

  const module = { exports: {} };
  const runtimeRequire = (specifier) => {
    if (specifier === "@tauri-apps/api/core") {
      return { invoke: invokeMock };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { listen: listenMock ?? (async () => () => {}) };
    }
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(sourcePath), specifier);
      const candidate = `${basePath}.ts`;
      const nestedSource = require("node:fs").readFileSync(candidate, "utf8");
      const nestedTranspiled = ts.transpileModule(nestedSource, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
        },
        fileName: candidate,
      }).outputText;
      const nestedModule = { exports: {} };
      const nestedFactory = new Function("exports", "module", "require", nestedTranspiled);
      nestedFactory(nestedModule.exports, nestedModule, runtimeRequire);
      return nestedModule.exports;
    }
    return require(specifier);
  };

  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  return module.exports;
}

// #region Responses 路由与降级
test("OpenAI Responses cloud requests use the non-streaming Rust proxy path", async () => {
  const requests = [];
  const activity = [];
  let markInvoked;
  const invoked = new Promise(resolve => { markInvoked = resolve; });
  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    const body = JSON.parse(args.body);
    requests.push(body);
    assert.equal(args.url, "https://www.aiwanwu.cc/v1/responses");
    assert.equal(body.stream, false);
    assert.equal(body.model, "gpt-5.4");
    assert.equal(body.user_prompt_id, undefined);
    assert.equal(Array.isArray(body.input), true);
    markInvoked();
    await responseGate;
    return JSON.stringify({ output_text: "ok" });
  });
  const tokens = [];
  let doneCount = 0;

  const pending = streamChatCompletion(
    [{ role: "user", content: "你好" }],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "xhigh",
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: (error) => { throw error; },
      onRequestDispatched: () => {
        activity.push("dispatched");
        return () => activity.push("streaming");
      },
    },
  );

  await Promise.race([invoked, pending]);
  try {
    assert.deepEqual(activity, ["dispatched"]);
    assert.deepEqual(tokens, []);
  } finally {
    releaseResponse();
  }
  const result = await pending;

  assert.equal(result.content, "ok");
  assert.deepEqual(tokens, ["ok"]);
  assert.equal(doneCount, 1);
  assert.equal(requests[0].reasoning.effort, "xhigh");
});

test("caller-owned Responses context reaches the wire without adapter truncation", async () => {
  let acceptedBody = null;
  const source = `${"SOURCE_BYTE_".repeat(2_600)}SOURCE_TAIL_SENTINEL`;
  const { streamChatCompletion } = await loadStreamingModule(
    async (command, args) => {
      assert.equal(command, "proxy_request");
      acceptedBody = JSON.parse(args.body);
      return JSON.stringify({ output_text: "ok" });
    },
  );

  await streamChatCompletion(
    [{
      role: "system",
      content: "runtime owns this bounded decision view",
    }, {
      role: "user",
      content: "repair the visible source",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "read-source",
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({ path: "src/source.js" }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "read-source",
      content: source,
    }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: () => {} },
    undefined,
    undefined,
    4096,
    { contextOwnership: "caller" },
  );

  assert.ok(acceptedBody);
  const wireInput = JSON.stringify(acceptedBody.input);
  assert.match(wireInput, /SOURCE_TAIL_SENTINEL/);
  assert.ok(
    wireInput.length >= source.length,
    "the provider adapter must not silently compact caller-owned source",
  );
});

test("aborting a non-streaming Rust proxy request cancels only its request id", async () => {
  const calls = [];
  let rejectProxy;
  const { streamChatCompletion } = await loadStreamingModule((command, args) => {
    calls.push({ command, args });
    if (command === "proxy_request") {
      return new Promise((_resolve, reject) => {
        rejectProxy = reject;
      });
    }
    if (command === "cancel_proxy_request") {
      rejectProxy?.(new Error("Aborted"));
      return Promise.resolve();
    }
    throw new Error(`Unexpected command: ${command}`);
  });
  const controller = new AbortController();
  const pending = streamChatCompletion(
    [{ role: "user", content: "cancel this request only" }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: () => {} },
    controller.signal,
  );
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");

  assert.deepEqual(calls.map((call) => call.command), [
    "proxy_request",
    "cancel_proxy_request",
  ]);
  assert.match(calls[0].args.requestId, /^proxy-/);
  assert.equal(calls[1].args.requestId, calls[0].args.requestId);
});

test("a non-streaming Rust proxy cancellation during listener installation never starts the request", async () => {
  const calls = [];
  const controller = new AbortController();
  const signal = controller.signal;
  const addEventListener = signal.addEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    addEventListener(type, listener, options);
    if (type === "abort") controller.abort();
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    calls.push({ command, args });
  });

  await assert.rejects(
    streamChatCompletion(
      [{ role: "user", content: "cancel before proxy dispatch" }],
      {
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "gpt-5.4",
        apiProtocol: "openai",
        apiFormat: "responses",
        useRustProxy: true,
      },
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
      signal,
    ),
    (error) => error?.name === "AbortError",
  );

  assert.deepEqual(calls.map((call) => call.command), ["cancel_proxy_request"]);
  assert.match(calls[0].args.requestId, /^proxy-/);
});

test("a pre-aborted Rust stream never dispatches a start request", async () => {
  const calls = [];
  const listeners = new Map();
  const { streamChatCompletion } = await loadStreamingModule(
    async (command, args) => {
      calls.push({ command, args });
    },
    async (eventName, handler) => {
      listeners.set(eventName, handler);
      return () => listeners.delete(eventName);
    },
  );
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    streamChatCompletion(
      [{ role: "user", content: "do not start" }],
      {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "not-needed",
        model: "local-model",
        provider: "LM Studio",
        useRustProxy: true,
      },
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
      controller.signal,
    ),
    (error) => error?.name === "AbortError",
  );

  assert.deepEqual(calls, []);
  assert.equal(listeners.size, 0);
});

test("a Rust stream installs its abort listener before dispatching start", async () => {
  const calls = [];
  const listeners = new Map();
  const controller = new AbortController();
  const { streamChatCompletion } = await loadStreamingModule(
    async (command, args) => {
      calls.push({ command, args });
      if (command === "start_chat_stream") {
        controller.abort();
      }
    },
    async (eventName, handler) => {
      listeners.set(eventName, handler);
      return () => listeners.delete(eventName);
    },
  );

  await assert.rejects(
    streamChatCompletion(
      [{ role: "user", content: "cancel during dispatch" }],
      {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "not-needed",
        model: "local-model",
        provider: "LM Studio",
        useRustProxy: true,
      },
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
      controller.signal,
    ),
    (error) => error?.name === "AbortError",
  );

  assert.deepEqual(calls.map((call) => call.command), [
    "start_chat_stream",
    "cancel_chat_stream",
  ]);
  assert.equal(calls[0].args.streamId, calls[1].args.streamId);
  assert.equal(listeners.size, 0);
});

test("a Rust stream receives the caller-owned phase timeout", async () => {
  const listeners = new Map();
  let startArgs = null;
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    startArgs = args;
    queueMicrotask(() => {
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: args.streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  await streamChatCompletion(
    [{ role: "user", content: "bounded request" }],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: () => {} },
    undefined,
    undefined,
    undefined,
    { timeoutMs: 12_345 },
  );

  assert.equal(startArgs?.timeoutMs, 12_345);
  assert.equal(listeners.size, 0);
});

test("OpenAI Responses reports image delivery from the accepted serialized request", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    return JSON.stringify({ output_text: "observed" });
  });
  const imageUrl = "data:image/png;base64,AAAA";
  const result = await streamChatCompletion(
    [{
      role: "user",
      content: [
        { type: "image_url", image_url: { url: imageUrl } },
        { type: "text", text: "Inspect this screenshot" },
      ],
    }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
  );

  assert.equal(JSON.stringify(requests[0]).includes('"type":"input_image"'), true);
  assert.deepEqual(result.visualTransportReceipt, {
    protocol: "openai_responses",
    requestAccepted: true,
    logicalImageParts: 1,
    serializedImageParts: 1,
    omittedImageParts: 0,
  });
});

test("owner-bound visual receipts never borrow an older Turn image", async () => {
  const { streamChatCompletion } = await loadStreamingModule(async () =>
    JSON.stringify({ output_text: "no current image" })
  );
  const owner = {
    sessionKey: "session-current",
    sessionEpoch: "epoch-current",
    turnId: "turn-current",
    runId: "run-current",
    attemptId: "attempt-current",
  };
  const expectedCurrentDigest = createHash("sha256")
    .update(JSON.stringify(["base64:CURRENT"]))
    .digest("hex");
  const result = await streamChatCompletion(
    [
      {
        role: "user",
        runtimeTurnId: "turn-old",
        content: [{ type: "image_url", image_url: { url: "data:image/png;base64,OLD" } }],
      },
      {
        role: "user",
        runtimeTurnId: "turn-current",
        content: "Current payload was compacted before this request",
      },
    ],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
    undefined,
    undefined,
    undefined,
    {
      visualTransportBinding: {
        owner,
        expectedImageParts: 1,
        payloadDigest: expectedCurrentDigest,
      },
    },
  );

  assert.deepEqual(result.visualTransportReceipt?.owner, owner);
  assert.equal(result.visualTransportReceipt?.logicalImageParts, 0);
  assert.equal(result.visualTransportReceipt?.serializedImageParts, 0);
  assert.notEqual(result.visualTransportReceipt?.payloadDigest, expectedCurrentDigest);
});

test("OpenAI Responses gateway timeouts preserve the current image in aggressive structured fallback", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    const body = JSON.parse(args.body);
    requests.push(body);
    if (requests.length === 1) {
      throw new Error("HTTP 504: Gateway Time-out");
    }
    return JSON.stringify({ output_text: "fallback ok" });
  });

  const longChunk = "important context ".repeat(420);
  const result = await streamChatCompletion(
    [
      {
        role: "system",
        content: [
          "当前工作区绝对路径为：/tmp/project",
          "工具调用格式必须使用可用工具。",
          "write_file replace_in_file read_file grep_search glob_search run_command",
          "filler ".repeat(1200),
        ].join("\n"),
      },
      ...Array.from({ length: 18 }, (_, index) => ({
        role: index % 3 === 0 ? "tool" : index % 2 === 0 ? "user" : "assistant",
        content: `message ${index} ${longChunk}`,
      })),
      {
        role: "user",
        content: [
          { type: "text", text: "请继续检查当前截图并完成计划文件。" },
          { type: "image_url", image_url: { url: "data:image/png;base64,CURRENT" } },
        ],
      },
    ],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.5",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "xhigh",
      disableResponseStorage: true,
      contextLimit: 32768,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
    undefined,
    [{
      type: "function",
      function: {
        name: "write_file",
        description: "Write a file",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      },
    }],
  );

  assert.equal(result.content, "fallback ok");
  assert.equal(requests.length, 2);
  assert.equal(Array.isArray(requests[0].input), true);
  assert.equal(requests[0].tools[0].name, "write_file");
  assert.deepEqual(requests[0].reasoning, { effort: "xhigh" });
  assert.match(requests[0].instructions, /protocol=native/);
  assert.doesNotMatch(requests[0].instructions, /<tool_use>|protocol=xml-text/);

  assert.equal(Array.isArray(requests[1].input), true);
  assert.match(JSON.stringify(requests[1].input), /input_image/);
  assert.match(JSON.stringify(requests[1].input), /CURRENT/);
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].reasoning, undefined);
  assert.equal(requests[1].user_prompt_id, undefined);
  assert.equal(requests[1].store, false);
  assert.match(requests[1].instructions, /Cloud Gateway Compact Instructions/);
  assert.match(requests[1].instructions, /protocol=none; available=none/);
  assert.doesNotMatch(requests[1].instructions, /<tool_use>|write_file|replace_in_file|run_command/);
  assert.ok(requests[1].instructions.length <= 3100);
  assert.ok(JSON.stringify(requests[1].input).length < 12000);
  assert.deepEqual(result.visualTransportReceipt, {
    protocol: "openai_responses",
    requestAccepted: true,
    logicalImageParts: 1,
    serializedImageParts: 1,
    omittedImageParts: 0,
  });
});

test("OpenAI ChatGPT OAuth cloud requests pass token references to the Rust proxy without sampling params", async () => {
  const invokeArgs = [];
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    invokeArgs.push(args);
    const body = JSON.parse(args.body);
    assert.equal(args.authMode, "openai_chatgpt_oauth");
    assert.equal(args.tokenRef, "openai-login");
    assert.equal(args.headers.Authorization, undefined);
    assert.equal(args.headers["x-api-key"], undefined);
    assert.equal(body.user_prompt_id, "main-cloud-test");
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(typeof body.instructions, "string");
    assert.equal(body.instructions.length > 0, true);
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_p, undefined);
    return "__CONTENT_TYPE__:text/event-stream\n"
      + "event: response.output_text.delta\n"
      + "data: {\"delta\":\"ok\"}\n\n"
      + "event: response.completed\n"
      + "data: {\"response\":{\"status\":\"completed\",\"output_text\":\"ok\"}}\n\n";
  });

  await streamChatCompletion(
    [{ role: "user", content: "hi" }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      authMode: "openai_chatgpt_oauth",
      tokenRef: "openai-login",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(invokeArgs[0].url, "https://api.openai.com/v1/responses");
});

test("OpenAI ChatGPT OAuth forces responses endpoint even when apiFormat is chat_completions", async () => {
  const invokeArgs = [];
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    invokeArgs.push(args);
    const body = JSON.parse(args.body);
    assert.equal(args.authMode, "openai_chatgpt_oauth");
    assert.equal(body.user_prompt_id, "main-cloud-test");
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(typeof body.instructions, "string");
    return "__CONTENT_TYPE__:text/event-stream\n"
      + "event: response.output_text.delta\n"
      + "data: {\"delta\":\"ok\"}\n\n"
      + "event: response.completed\n"
      + "data: {\"response\":{\"status\":\"completed\",\"output_text\":\"ok\"}}\n\n";
  });

  await streamChatCompletion(
    [{ role: "user", content: "hi" }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "chat_completions",
      authMode: "openai_chatgpt_oauth",
      tokenRef: "openai-login",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(invokeArgs[0].url, "https://api.openai.com/v1/responses");
});

test("OpenAI Responses propagates incomplete JSON as length and suppresses partial tool calls", async () => {
  const tokens = [];
  let doneCount = 0;
  let errorCount = 0;
  const { streamChatCompletion } = await loadStreamingModule(async () => JSON.stringify({
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output_text: "partial answer",
    output: [{
      type: "function_call",
      call_id: "partial-call",
      name: "write_file",
      arguments: "{\"path\":\"src/a.ts\"",
    }],
  }));

  const result = await streamChatCompletion(
    [{ role: "user", content: "finish the task" }],
    {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: () => { errorCount += 1; },
    },
  );

  assert.equal(result.content, "partial answer");
  assert.equal(result.finishReason, "length");
  assert.equal(result.responseStatus, "incomplete");
  assert.equal(result.responseIncompleteReason, "max_output_tokens");
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(tokens, ["partial answer"]);
  assert.equal(doneCount, 1);
  assert.equal(errorCount, 0);
});

test("OpenAI Responses rejects failed SSE without publishing partial output as done", async () => {
  const tokens = [];
  let doneCount = 0;
  const errors = [];
  const { streamChatCompletion } = await loadStreamingModule(async () => (
    "__CONTENT_TYPE__:text/event-stream\n"
    + "event: response.output_text.delta\n"
    + "data: {\"delta\":\"partial\"}\n\n"
    + "event: response.failed\n"
    + "data: {\"response\":{\"status\":\"failed\",\"error\":{\"message\":\"generation crashed\"}}}\n\n"
  ));

  await assert.rejects(
    () => streamChatCompletion(
      [{ role: "user", content: "finish the task" }],
      {
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "gpt-5.4",
        apiProtocol: "openai",
        apiFormat: "responses",
        useRustProxy: true,
      },
      {
        onToken: (token) => tokens.push(token),
        onDone: () => { doneCount += 1; },
        onError: (error) => { errors.push(error); },
      },
    ),
    /OPENAI_RESPONSES_FAILED: generation crashed/,
  );

  assert.deepEqual(tokens, []);
  assert.equal(doneCount, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /OPENAI_RESPONSES_FAILED/);
});

test("Gemini OAuth cloud requests use native generateContent endpoint and token refs", async () => {
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    const body = JSON.parse(args.body);
    assert.equal(args.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent");
    assert.equal(args.authMode, "gemini_google_oauth");
    assert.equal(args.tokenRef, "gemini-login");
    assert.equal(args.headers.Authorization, undefined);
    assert.equal(args.headers["x-goog-api-key"], undefined);
    assert.equal(body.contents[0].parts[0].text, "你好");
    assert.equal(body.generationConfig.maxOutputTokens > 0, true);
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_p, undefined);
    return JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  });

  const result = await streamChatCompletion(
    [{ role: "user", content: "你好" }],
    {
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "",
      model: "gemini-2.5-pro",
      apiProtocol: "gemini",
      authMode: "gemini_google_oauth",
      tokenRef: "gemini-login",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok");
});

test("Gemini reports delivery only for an accepted inlineData image part", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    return JSON.stringify({ candidates: [{ content: { parts: [{ text: "observed" }] } }] });
  });
  const result = await streamChatCompletion(
    [{
      role: "user",
      content: [
        { type: "text", text: "Inspect" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } },
      ],
    }],
    {
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "test-key",
      model: "gemini-2.5-pro",
      apiProtocol: "gemini",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
  );

  assert.deepEqual(requests[0].contents[0].parts[1], {
    inlineData: { mimeType: "image/jpeg", data: "BBBB" },
  });
  assert.deepEqual(result.visualTransportReceipt, {
    protocol: "gemini",
    requestAccepted: true,
    logicalImageParts: 1,
    serializedImageParts: 1,
    omittedImageParts: 0,
  });
});

test("a serialized historical image cannot impersonate an omitted current screenshot", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    return JSON.stringify({ candidates: [{ content: { parts: [{ text: "observed" }] } }] });
  });
  const result = await streamChatCompletion(
    [
      {
        role: "user",
        content: [
          { type: "text", text: "Old screenshot" },
          { type: "image_url", image_url: { url: "data:image/png;base64,OLD" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect the current screenshot" },
          { type: "image_url", image_url: { url: "https://example.test/current.png" } },
        ],
      },
    ],
    {
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "test-key",
      model: "gemini-2.5-pro",
      apiProtocol: "gemini",
      useRustProxy: true,
    },
    { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
  );

  assert.equal(JSON.stringify(requests[0]).includes("OLD"), true);
  assert.equal(JSON.stringify(requests[0]).includes("current.png"), false);
  assert.deepEqual(result.visualTransportReceipt, {
    protocol: "gemini",
    requestAccepted: true,
    logicalImageParts: 1,
    serializedImageParts: 0,
    omittedImageParts: 1,
    omissionReason: "serialization_omitted_images",
  });
});

test("OpenAI Responses respects XML tool protocol by omitting native tools", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "proxy_request");
    const body = JSON.parse(args.body);
    requests.push(body);
    return JSON.stringify({ output_text: "ok" });
  });

  await streamChatCompletion(
    [{ role: "user", content: "读文件" }],
    {
      baseUrl: "https://api.openai.test/v1",
      apiKey: "test-key",
      model: "gpt-5.4",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      toolProtocol: "xml",
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
    undefined,
    [{
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    }],
    undefined,
    { toolChoice: "required" },
  );

  assert.equal(requests[0].tools, undefined);
  assert.equal(requests[0].tool_choice, undefined);
});

test("OpenAI-compatible history keeps tool call arguments as JSON strings", async () => {
  const listeners = new Map();
  const bodies = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    bodies.push(JSON.parse(args.body));
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  const result = await streamChatCompletion(
    [
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: {
            name: "read_file",
            arguments: "{\"path\":\"README.md\"}",
          },
        }],
      },
      {
        role: "tool",
        content: "ok",
        tool_call_id: "call_1",
      },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_2",
          type: "function",
          function: {
            name: "list_directory",
            arguments: { path: "." },
          },
        }],
      },
    ],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok");
  assert.equal(typeof bodies[0].messages[0].tool_calls[0].function.arguments, "string");
  assert.equal(bodies[0].messages[0].tool_calls[0].function.arguments, "{\"path\":\"README.md\"}");
  assert.equal(typeof bodies[0].messages[2].tool_calls[0].function.arguments, "string");
  assert.equal(bodies[0].messages[2].tool_calls[0].function.arguments, "{\"path\":\".\"}");
});

test("OpenAI-compatible native request sends one narrow schema with required-any", async () => {
  const listeners = new Map();
  const bodies = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    bodies.push(JSON.parse(args.body));
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  const result = await streamChatCompletion(
    [{ role: "user", content: "请直接修改文件" }],
    {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "local",
      model: "Qwen-local",
      apiProtocol: "openai",
      apiFormat: "chat_completions",
      provider: "OMLX",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
    undefined,
    [{
      type: "function",
      function: {
        name: "apply_patch",
        description: "Apply a patch",
        parameters: {
          type: "object",
          properties: { patch: { type: "string" } },
          required: ["patch"],
        },
      },
    }],
    4096,
    { toolChoice: "required" },
  );

  assert.equal(result.content, "ok");
  assert.equal(bodies[0].tool_choice, "required");
  assert.equal(typeof bodies[0].tool_choice, "string");
  assert.equal(bodies[0].tools.length, 1);
  assert.equal(bodies[0].tools[0].function.name, "apply_patch");
  assert.deepEqual(bodies[0].tools[0].function.parameters.required, ["patch"]);
});

test("local Rust stream read errors fall back to a non-streaming request", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push({ command, args });
    if (command === "start_chat_stream") {
      const streamId = args.streamId;
      queueMicrotask(() => {
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: 'data: {"choices":[{"delta":{"content":"partial "}}]}\n\n',
          },
        });
        listeners.get("chat-stream-done")?.({
          payload: {
            stream_id: streamId,
            status: "error",
            error: "流读取错误: error decoding response body",
          },
        });
      });
      return undefined;
    }
    if (command === "proxy_request") {
      const body = JSON.parse(args.body);
      assert.equal(body.stream, false);
      assert.equal(args.url, "http://127.0.0.1:1234/v1/chat/completions");
      assert.deepEqual(body.messages[0].content, [
        { type: "text", text: "继续检查截图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,FALLBACK" } },
      ]);
      return JSON.stringify({
        choices: [
          {
            message: { content: "fallback ok" },
            finish_reason: "stop",
          },
        ],
      });
    }
    throw new Error(`Unexpected command: ${command}`);
  }, listenMock);

  const tokens = [];
  const errors = [];
  let doneCount = 0;
  const result = await streamChatCompletion(
    [{
      role: "user",
      content: [
        { type: "text", text: "继续检查截图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,FALLBACK" } },
      ],
    }],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: (error) => { errors.push(error.message); },
    },
  );

  assert.equal(result.content, "fallback ok");
  assert.deepEqual(tokens, ["partial ", "__ESCALATION_RESET__:", "fallback ok"]);
  assert.deepEqual(errors, []);
  assert.equal(doneCount, 1);
  assert.deepEqual(result.visualTransportReceipt, {
    protocol: "openai_chat_completions",
    requestAccepted: true,
    logicalImageParts: 1,
    serializedImageParts: 1,
    omittedImageParts: 0,
  });
  assert.deepEqual(invokeCalls.map((call) => call.command), ["start_chat_stream", "proxy_request"]);
});

test("a local frontend response body terminated mid-stream retries once through Rust", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push({ command, args });
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: 'data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\n',
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: { stream_id: streamId, status: "ok", error: null },
      });
    });
    return undefined;
  }, listenMock);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    body: {
      getReader() {
        let readCount = 0;
        return {
          async read() {
            readCount += 1;
            if (readCount === 1) {
              return {
                done: false,
                value: new TextEncoder().encode(
                  'data: {"choices":[{"delta":{"content":"partial "}}]}\n\n',
                ),
              };
            }
            throw new TypeError("terminated");
          },
          async cancel() {},
        };
      },
    },
  });

  const tokens = [];
  const errors = [];
  const lifecycle = [];
  let doneCount = 0;
  try {
    const result = await streamChatCompletion(
      [{ role: "user", content: "inspect the workspace" }],
      {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "not-needed",
        model: "local-model",
        provider: "Local Gateway",
        useRustProxy: false,
      },
      {
        onToken: (token) => tokens.push(token),
        onDone: () => { doneCount += 1; },
        onError: (error) => { errors.push(error.message); },
        onLifecycle: (event) => { lifecycle.push(event); },
      },
    );
    assert.equal(result.content, "recovered");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(tokens, ["partial ", "__ESCALATION_RESET__:", "recovered"]);
  assert.deepEqual(errors, []);
  assert.equal(doneCount, 1);
  assert.deepEqual(invokeCalls.map((call) => call.command), ["start_chat_stream"]);
  assert.equal(lifecycle.some((event) => event.status === "frontend_body_retry_rust_proxy"), true);
});

test("Ollama frontend Load failed retries through the Rust stream proxy", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push({ command, args });
    assert.equal(command, "start_chat_stream");
    assert.equal(args.url, "http://127.0.0.1:11434/api/chat");
    const body = JSON.parse(args.body);
    assert.equal(body.model, "gemma4:31b-mlx");
    assert.equal(body.stream, true);
    assert.equal(args.headers.Authorization, undefined);
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: "{\"message\":{\"content\":\"pong\"},\"done\":false}\n",
        },
      });
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: "{\"done\":true}\n",
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "ok",
          error: null,
        },
      });
    });
    return undefined;
  }, listenMock);

  const originalFetch = globalThis.fetch;
  const fetchUrls = [];
  globalThis.fetch = async (url) => {
    fetchUrls.push(String(url));
    throw new TypeError("Load failed");
  };

  const tokens = [];
  const errors = [];
  const lifecycle = [];
  let doneCount = 0;
  try {
    const result = await streamChatCompletion(
      [{ role: "user", content: "ping" }],
      {
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "not-needed",
        model: "gemma4:31b-mlx",
        provider: "Ollama",
        useRustProxy: false,
      },
      {
        onToken: (token) => tokens.push(token),
        onDone: () => { doneCount += 1; },
        onError: (error) => { errors.push(error.message); },
        onLifecycle: (event) => { lifecycle.push(event); },
      },
    );

    assert.equal(result.content, "pong");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(fetchUrls, ["http://127.0.0.1:11434/api/chat"]);
  assert.deepEqual(tokens, ["pong"]);
  assert.deepEqual(errors, []);
  assert.equal(doneCount, 1);
  assert.deepEqual(invokeCalls.map((call) => call.command), ["start_chat_stream"]);
  assert.equal(lifecycle.some((event) => event.status === "frontend_transport_retry_rust_proxy"), true);
});

test("Ollama native transport sends tools and normalizes thinking plus object tool arguments", async () => {
  const listeners = new Map();
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(
    async (command, args) => {
      assert.equal(command, "start_chat_stream");
      const body = JSON.parse(args.body);
      assert.equal(body.tools[0].function.name, "read_file");
      const streamId = args.streamId;
      queueMicrotask(() => {
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: `${JSON.stringify({
              message: {
                thinking: "inspect the requested source",
                content: "",
                tool_calls: [{
                  function: {
                    name: "read_file",
                    arguments: { path: "src/main.js" },
                  },
                }],
              },
              done: false,
            })}\n`,
          },
        });
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: `${JSON.stringify({
              message: {},
              done: true,
              done_reason: "tool_calls",
            })}\n`,
          },
        });
        listeners.get("chat-stream-done")?.({
          payload: {
            stream_id: streamId,
            status: "success",
          },
        });
      });
    },
    listenMock,
  );

  const result = await streamChatCompletion(
    [{ role: "user", content: "inspect src/main.js" }],
    {
      baseUrl: "http://127.0.0.1:11434",
      apiKey: "not-needed",
      model: "tool-model",
      provider: "Ollama",
      toolProtocol: "native",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
    undefined,
    [{
      type: "function",
      function: {
        name: "read_file",
        description: "Read a workspace file",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
          },
          required: ["path"],
        },
      },
    }],
  );

  assert.equal(result.reasoningContent, "inspect the requested source");
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls[0].name, "read_file");
  assert.equal(
    result.toolCalls[0].arguments,
    JSON.stringify({ path: "src/main.js" }),
  );
});

test("local Rust streams convert cumulative text payloads into visible deltas", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push({ command, args });
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      for (const text of ["A", "AB", "ABC"]) {
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: `data: ${JSON.stringify({ text })}\n\n`,
          },
        });
      }
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: "data: [DONE]\n\n",
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  let doneCount = 0;
  const result = await streamChatCompletion(
    [{ role: "user", content: "继续" }],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ABC");
  assert.deepEqual(tokens, ["A", "B", "C"]);
  assert.equal(doneCount, 1);
  assert.deepEqual(invokeCalls.map((call) => call.command), ["start_chat_stream"]);
});

test("local Rust streams store cumulative reasoning payloads as hidden metadata", async () => {
  const listeners = new Map();
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      for (const reasoning_content of ["A", "AB", "ABC"]) {
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: `data: ${JSON.stringify({ choices: [{ message: { reasoning_content } }] })}\n\n`,
          },
        });
      }
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  const result = await streamChatCompletion(
    [{ role: "user", content: "继续" }],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "done");
  assert.equal(result.reasoningContent, "ABC");
  assert.equal(result.reasoningField, "reasoning_content");
  assert.deepEqual(tokens, ["done"]);
});

test("semantic stream progress excludes hidden reasoning and tool protocol while preserving real markdown", async () => {
  const { analyzeSemanticStreamProgress } = await loadStreamingModule(async () => undefined);
  const hidden = analyzeSemanticStreamProgress({
    content: [
      `<thinking>${"内部分析。".repeat(900)}</thinking>`,
      "<tool_use>",
      "<tool>read_file</tool>",
      '<parameter name="path">src/App.tsx</parameter>',
      "</tool_use>",
    ].join("\n"),
    reasoningContent: "",
  });
  assert.equal(hidden.semanticVisibleChars, 0);
  assert.equal(hidden.semanticContent, "");
  assert.match(hidden.actionableContent, /<tool_use>/);

  const visible = analyzeSemanticStreamProgress({
    content: `${hidden.rawContent}\n\n## 可审批计划\n\n- 修改 src/App.tsx`,
    reasoningContent: "",
  });
  assert.match(visible.semanticContent, /## 可审批计划/);
  assert.equal(visible.semanticVisibleChars > 0, true);
});

test("semantic stream progress classifies exact and whitespace-normalized reasoning mirrors without leaking text", async () => {
  const { analyzeSemanticStreamProgress } = await loadStreamingModule(async () => undefined);
  const reasoning = "需要继续分析。\n".repeat(900);
  const exact = analyzeSemanticStreamProgress({
    content: reasoning,
    reasoningContent: reasoning,
  });
  assert.equal(exact.mirrorKind, "exact");
  assert.equal(exact.semanticContent, "");
  assert.equal(exact.semanticVisibleChars, 0);
  assert.equal(exact.contentHash, exact.reasoningHash);
  assert.equal(exact.overlapRatio, 1);

  const whitespaceMirror = analyzeSemanticStreamProgress({
    content: reasoning.replaceAll("\n", "  \n"),
    reasoningContent: reasoning,
  });
  assert.equal(whitespaceMirror.mirrorKind, "normalized_exact");
  assert.equal(whitespaceMirror.semanticContent, "");
  assert.equal(whitespaceMirror.semanticVisibleChars, 0);
  assert.notEqual(whitespaceMirror.contentHash, whitespaceMirror.reasoningHash);
  assert.equal(whitespaceMirror.normalizedContentHash, whitespaceMirror.normalizedReasoningHash);
});

test("semantic stream progress retains a real final suffix after a mirrored reasoning prefix", async () => {
  const { analyzeSemanticStreamProgress } = await loadStreamingModule(async () => undefined);
  const reasoning = "内部推演。".repeat(900);
  const result = analyzeSemanticStreamProgress({
    content: `${reasoning}\n\n## 最终结论\n\n- 直接修复事件参数传递。`,
    reasoningContent: reasoning,
  });
  assert.equal(result.mirrorKind, "reasoning_prefix");
  assert.doesNotMatch(result.semanticContent, /内部推演/);
  assert.match(result.semanticContent, /## 最终结论/);
  assert.equal(result.semanticVisibleChars > 0, true);
});

test("local Rust streams suppress OMLX-style recovered reasoning mirrors but keep diagnostics", async () => {
  const listeners = new Map();
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const reasoning = "未闭合的后台分析。".repeat(1200);
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
        },
      });
      // oMLX ThinkingParser.finish() recovery re-emits the same unclosed
      // thinking transcript as content so generic clients do not get an
      // empty answer. MAIN must not mistake that mirror for visible progress.
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: reasoning }, finish_reason: "length" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: { stream_id: streamId, status: "success" },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  const result = await streamChatCompletion(
    [{ role: "user", content: "继续" }],
    {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "not-needed",
      model: "Qwen3.6-35B-A3B-6bit",
      provider: "OMLX",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.deepEqual(tokens, []);
  assert.equal(result.content, reasoning);
  assert.equal(result.semanticContent, "");
  assert.equal(result.reasoningContent, reasoning);
  assert.equal(result.streamDiagnostics?.mirrorKind, "exact");
  assert.equal(result.streamDiagnostics?.semanticVisibleChars, 0);
  assert.equal(result.streamDiagnostics?.rawContentChars, reasoning.length);
  assert.equal(result.streamDiagnostics?.reasoningChars, reasoning.length);
  assert.equal(result.streamDiagnostics?.contentHash, result.streamDiagnostics?.reasoningHash);
});

test("local Rust streams keep slow genuine visible output and native tool progress", async () => {
  const listeners = new Map();
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    assert.equal(JSON.parse(args.body).return_progress, true);
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: 'data: {"choices":[],"prompt_progress":{"total":32000,"cache":3000,"processed":12000}}\n\n',
        },
      });
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "brief hidden analysis" } }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "## 可见进展\n\n正在核对事件参数。" } }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"path":"src/main.js"}' } }] }, finish_reason: "tool_calls" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: { stream_id: streamId, status: "success" },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  const publicText = [];
  const prefill = [];
  const result = await streamChatCompletion(
    [{ role: "user", content: "继续" }],
    {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "OMLX",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onPublicText: (text) => publicText.push(text),
      onLifecycle: (event) => { if (event.phase === "prompt_progress") prefill.push(event); },
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.deepEqual(tokens, ["## 可见进展\n\n正在核对事件参数。"]);
  assert.deepEqual(publicText, tokens);
  assert.equal(prefill.length, 1);
  assert.equal(prefill[0].processedTokens, 12000);
  assert.equal(prefill[0].totalTokens, 32000);
  assert.equal(prefill[0].cachedTokens, 3000);
  assert.equal(result.semanticContent, "## 可见进展\n\n正在核对事件参数。");
  assert.equal(result.streamDiagnostics?.semanticVisibleChars > 0, true);
  assert.equal(result.streamDiagnostics?.firstSemanticVisibleElapsedMs != null, true);
  assert.equal(result.streamDiagnostics?.firstToolElapsedMs != null, true);
  assert.equal(result.toolCalls[0]?.name, "read_file");
});

test("oMLX stream retries with only the rejected progress field removed", async () => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) {
      const detail = [{ loc: ["body", "return_progress"], type: "extra_forbidden" }];
      return new Response(JSON.stringify({ detail }), { status: 422 });
    }
    return new Response('data: {"choices":[{"delta":{"content":"Public reply."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  };
  try {
    const { streamChatCompletion } = await loadStreamingModule(async () => {});
    const result = await streamChatCompletion(
      [{ role: "user", content: "Continue" }],
      { baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", model: "local", provider: "OMLX" },
      { onToken() {}, onDone() {}, onError() {} },
    );
    assert.equal(result.content, "Public reply.");
    assert.equal(requests.length, 2);
    const { return_progress, ...withoutProgress } = requests[0];
    assert.equal(return_progress, true);
    assert.deepEqual(requests[1], withoutProgress);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caller-owned Runtime streams survive legal empty keepalives past 120s and mark only model progress", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const lifecycle = [];
  const errors = [];
  const originalNow = Date.now;
  const startedAt = 1_000_000;
  let now = startedAt;
  Date.now = () => now;

  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const emptyKeepalive = (streamId) => `data: ${JSON.stringify({
    id: streamId,
    object: "chat.completion.chunk",
    created: 0,
    model: "keepalive",
    choices: [{
      index: 0,
      delta: { role: "assistant", content: "" },
      finish_reason: null,
    }],
  })}\n\n`;

  try {
    const { streamChatCompletion } = await loadStreamingModule(
      async (command, args) => {
        invokeCalls.push(command);
        if (command === "cancel_chat_stream") return undefined;
        assert.equal(command, "start_chat_stream");
        const streamId = args.streamId;
        queueMicrotask(() => {
          // oMLX emits an immediate protocol-valid empty role chunk and then
          // another no-op frame every ten seconds while prefill or buffered
          // native-tool generation is still healthy. These frames prove only
          // transport liveness; they are not model/semantic progress.
          for (let elapsedMs = 0; elapsedMs <= 120_000; elapsedMs += 10_000) {
            now = startedAt + elapsedMs;
            listeners.get("chat-stream-chunk")?.({
              payload: {
                stream_id: streamId,
                chunk: emptyKeepalive(streamId),
              },
            });
          }
          now = startedAt + 120_010;
          listeners.get("chat-stream-chunk")?.({
            payload: {
              stream_id: streamId,
              chunk: `data: ${JSON.stringify({
                id: streamId,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: 0,
                      id: "call_after_buffered_generation",
                      function: {
                        name: "read_file",
                        arguments: '{"path":"src/main.js"}',
                      },
                    }],
                  },
                  finish_reason: "tool_calls",
                }],
              })}\n\n`,
            },
          });
          listeners.get("chat-stream-done")?.({
            payload: { stream_id: streamId, status: "ok", error: null },
          });
        });
        return undefined;
      },
      listenMock,
    );

    let result;
    await assert.doesNotReject(async () => {
      result = await streamChatCompletion(
        [{ role: "user", content: "inspect the current source" }],
        {
          baseUrl: "http://127.0.0.1:8000/v1",
          apiKey: "not-needed",
          model: "local-model",
          provider: "OMLX",
          useRustProxy: true,
        },
        {
          onToken: () => {},
          onDone: () => {},
          onError: (error) => errors.push(error.message),
          onLifecycle: (event) => lifecycle.push(event),
        },
        undefined,
        undefined,
        32_768,
        { contextOwnership: "caller" },
      );
    });

    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0]?.name, "read_file");
    assert.deepEqual(errors, []);
    assert.deepEqual(invokeCalls, ["start_chat_stream"]);
    const modelProgress = lifecycle.filter((event) =>
      event.phase === "model_progress"
    );
    assert.equal(
      modelProgress.length,
      1,
      "empty role/keepalive frames must not be projected as model progress",
    );
    assert.equal(modelProgress[0].elapsedMs, 120_010);
  } finally {
    Date.now = originalNow;
  }
});

test("active reasoning is transport progress and is not a no-visible timeout", async () => {
  const {
    shouldStopActionlessStream,
    shouldStopNoVisibleStreamStall,
    shouldStopReasoningOnlyStream,
  } = await loadStreamingModule(async () => undefined);
  assert.equal(shouldStopNoVisibleStreamStall({
    elapsedMs: 120_000,
    visibleChars: 0,
    toolCallCount: 0,
    reasoningChars: 24_000,
  }), false);
  assert.equal(shouldStopNoVisibleStreamStall({
    elapsedMs: 120_000,
    visibleChars: 0,
    toolCallCount: 0,
    reasoningChars: 0,
  }), true);
  assert.equal(shouldStopNoVisibleStreamStall({
    elapsedMs: 240_000,
    visibleChars: 1,
    toolCallCount: 0,
    reasoningChars: 24_000,
  }), false);
  assert.equal(shouldStopNoVisibleStreamStall({
    elapsedMs: 240_000,
    visibleChars: 0,
    toolCallCount: 1,
    reasoningChars: 24_000,
  }), false);
  assert.equal(shouldStopReasoningOnlyStream({
    reasoningChars: 23_999,
    visibleChars: 0,
    toolCallCount: 0,
    reasoningOnlyCharLimit: 24_000,
  }), false);
  assert.equal(shouldStopReasoningOnlyStream({
    reasoningChars: 24_000,
    visibleChars: 0,
    toolCallCount: 0,
    reasoningOnlyCharLimit: 24_000,
  }), true);
  assert.equal(shouldStopReasoningOnlyStream({
    reasoningChars: 24_000,
    visibleChars: 1,
    toolCallCount: 0,
    reasoningOnlyCharLimit: 24_000,
  }), false);
  assert.equal(shouldStopActionlessStream({
    reasoningChars: 500,
    visibleChars: 1_999,
    toolCallCount: 0,
    actionOnlyCharLimit: 2_000,
  }), false);
  assert.equal(shouldStopActionlessStream({
    reasoningChars: 500,
    visibleChars: 2_000,
    toolCallCount: 0,
    actionOnlyCharLimit: 2_000,
  }), true);
  assert.equal(shouldStopActionlessStream({
    reasoningChars: 7_999,
    visibleChars: 0,
    toolCallCount: 0,
    actionOnlyCharLimit: 2_000,
  }), false);
  assert.equal(shouldStopActionlessStream({
    reasoningChars: 2_000,
    visibleChars: 2_000,
    toolCallCount: 1,
    actionOnlyCharLimit: 2_000,
  }), false);
});

test("adapter-derived reasoning controls do not leak to unknown endpoints", async () => {
  const requests = [];
  const run = async (provider, reasoningRequest, maxOutputTokens) => {
    const listeners = new Map();
    const listenMock = async (eventName, handler) => {
      listeners.set(eventName, handler);
      return () => listeners.delete(eventName);
    };
    const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
      assert.equal(command, "start_chat_stream");
      requests.push({ provider, body: JSON.parse(args.body) });
      const streamId = args.streamId;
      queueMicrotask(() => {
        listeners.get("chat-stream-chunk")?.({
          payload: {
            stream_id: streamId,
            chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
          },
        });
        listeners.get("chat-stream-done")?.({
          payload: { stream_id: streamId, status: "success" },
        });
      });
      return undefined;
    }, listenMock);
    await streamChatCompletion(
      [{ role: "user", content: "继续" }],
      {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "not-needed",
        model: "local-model",
        provider,
        reasoningRequest,
        useRustProxy: true,
      },
      { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
      undefined,
      undefined,
      maxOutputTokens,
    );
  };

  await run("OMLX", "off", 4_096);
  await run("Custom Local", "off", 4_096);
  await run("OMLX", "auto", 4_096);
  await run("Custom Local", "auto", 4_096);
  await run("OMLX", "explicit", 4_096);

  assert.deepEqual(requests[0].body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(requests[0].body.thinking_budget, 0);
  assert.equal(requests[1].body.chat_template_kwargs, undefined);
  assert.equal(requests[2].body.chat_template_kwargs, undefined);
  assert.equal(requests[2].body.thinking_budget, undefined);
  assert.equal(requests[3].body.thinking_budget, undefined);
  assert.equal(requests[4].body.thinking_budget, 2048);
});

test("local reasoningMode and reasoningEffort map cleanly across OMLX, LM Studio, and Ollama with 400 downgrade", async () => {
  const requests = [];
  const run = async (settingsOverride, failFirst) => {
    let callCount = 0;
    const listeners = new Map();
    const listenMock = async (eventName, handler) => {
      listeners.set(eventName, handler);
      return () => listeners.delete(eventName);
    };
    const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
      assert.equal(command, "start_chat_stream");
      callCount += 1;
      requests.push({ provider: settingsOverride.provider, body: JSON.parse(args.body) });
      const streamId = args.streamId;
      queueMicrotask(() => {
        if (failFirst && callCount === 1) {
          listeners.get("chat-stream-done")?.({
            payload: { stream_id: streamId, status: "error", error: failFirst },
          });
          return;
        }
        const chunk = settingsOverride.provider === "Ollama"
          ? `${JSON.stringify({ message: { content: "ok" }, done: true })}\n`
          : `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`;
        listeners.get("chat-stream-chunk")?.({ payload: { stream_id: streamId, chunk } });
        listeners.get("chat-stream-done")?.({ payload: { stream_id: streamId, status: "success" } });
      });
      return undefined;
    }, listenMock);
    await streamChatCompletion(
      [{ role: "user", content: "继续" }],
      {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "not-needed",
        model: "Muse-Glimmer-1.5-30B-oQ4e",
        useRustProxy: true,
        ...settingsOverride,
      },
      { onToken: () => {}, onDone: () => {}, onError: (error) => { throw error; } },
      undefined,
      undefined,
      4_096,
    );
  };

  await run({ provider: "OMLX", reasoningRequest: "auto", localReasoningMode: "auto", localReasoningEffort: "auto" });
  await run({ provider: "OMLX", reasoningRequest: "auto", localReasoningMode: "on", localReasoningEffort: "low" });
  await run({ provider: "OMLX", reasoningRequest: "off", localReasoningMode: "on", localReasoningEffort: "xhigh" });
  await run({ provider: "LM Studio", reasoningRequest: "auto", localReasoningMode: "on", localReasoningEffort: "medium" });
  await run({ provider: "LM Studio", reasoningRequest: "off", localReasoningMode: "off", localReasoningEffort: "high" });
  await run({ provider: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", reasoningRequest: "auto", localReasoningMode: "on", localReasoningEffort: "xhigh" }, "HTTP 400: Unsupported parameter: think");
  await run({ provider: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", reasoningRequest: "off", localReasoningMode: "off" });

  // OMLX auto / on+low / reasoningRequest=off precedence
  assert.equal(requests[0].body.chat_template_kwargs, undefined);
  assert.equal(requests[0].body.reasoning_effort, undefined);
  assert.deepEqual(requests[1].body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(requests[1].body.reasoning_effort, "low");
  assert.deepEqual(requests[2].body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(requests[2].body.thinking_budget, 0);
  assert.equal(requests[2].body.reasoning_effort, "off");

  // LM Studio explicit-only overrides
  assert.deepEqual(requests[3].body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(requests[3].body.reasoning_effort, "medium");
  assert.deepEqual(requests[4].body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(requests[4].body.reasoning_effort, undefined);

  // Ollama think mapping + 400 downgrade + explicit off
  assert.equal(requests[5].body.think, "high");
  assert.equal(requests[6].body.think, undefined);
  assert.equal(requests[7].body.think, false);
});

test("a failed Rust stream acknowledgement cancels the exact dispatched request and ignores late events", async () => {
  const listeners = new Map();
  const calls = [];
  const errors = [];
  let active = false;
  let dispatchedId;
  let lateDone;
  let doneCount = 0;
  const startupError = new Error("IPC acknowledgement failed after dispatch");
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    calls.push({ command, args });
    if (command === "start_chat_stream") {
      active = true;
      dispatchedId = args.streamId;
      lateDone = listeners.get("chat-stream-done");
      throw startupError;
    }
    assert.equal(command, "cancel_chat_stream");
    assert.equal(args.streamId, dispatchedId);
    active = false;
  }, async (name, handler) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  });

  await assert.rejects(streamChatCompletion(
    [{ role: "user", content: "Summarize this project." }],
    { baseUrl: "http://127.0.0.1:8000/v1", model: "local-model", provider: "OMLX", useRustProxy: true },
    { onToken() {}, onDone() { doneCount += 1; }, onError(error) { errors.push(error); } },
  ), /IPC acknowledgement failed after dispatch/);

  assert.equal(active, false, "a failed acknowledgement does not prove the backend request never started");
  assert.deepEqual(calls.map(call => call.command), ["start_chat_stream", "cancel_chat_stream"]);
  assert.equal(listeners.size, 0);
  lateDone({ payload: { stream_id: dispatchedId, status: "ok" } });
  assert.equal(doneCount, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, startupError.message);
});

for (const transport of ["Rust", "fetch"]) {
  for (const nextOutput of ["empty tool", "semantic text", "named tool", "Anthropic thinking"]) test(`${transport} Plan reasoning-only timer distinguishes ${nextOutput}`, async () => {
    const listeners = new Map();
    const cancelled = [];
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const limitMs = 4321;
    const timerHandle = {};
    let expire;
    let pushChunk;
    let closeFetch;
    let closeRust;
    let dispatchedId;
    let markDispatched;
    let markProgress;
    const dispatched = new Promise(resolve => { markDispatched = resolve; });
    const firstOutput = new Promise(resolve => { markProgress = resolve; });
    let doneCount = 0;
    const anthropic = nextOutput === "Anthropic thinking";
    const { streamChatCompletion, isStreamOutputLimited } = await loadStreamingModule(async (command, args) => {
      if (command === "cancel_chat_stream") {
        cancelled.push(args.streamId);
        return;
      }
      assert.equal(command, "start_chat_stream");
      dispatchedId = args.streamId;
      pushChunk = chunk => listeners.get("chat-stream-chunk")?.({ payload: { stream_id: dispatchedId, chunk } });
      closeRust = () => listeners.get("chat-stream-done")?.({ payload: { stream_id: dispatchedId, status: "success" } });
      markDispatched();
    }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        pushChunk = chunk => controller.enqueue(new TextEncoder().encode(chunk));
        closeFetch = () => controller.close();
        markDispatched();
      },
      cancel() { cancelled.push("fetch"); },
    }));
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay !== limitMs) return originalSetTimeout(callback, delay, ...args);
      expire = callback;
      return timerHandle;
    };
    globalThis.clearTimeout = handle => {
      if (handle !== timerHandle) originalClearTimeout(handle);
      else expire = undefined;
    };
    const controller = new AbortController();
    const pushDelta = (delta, finish_reason) => pushChunk(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    const pushAnthropic = (event, payload) => pushChunk(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    const pending = streamChatCompletion(
      [{ role: "user", content: "Inspect the requested target." }],
      {
        baseUrl: "http://127.0.0.1:8000/v1", model: "fixture", provider: anthropic ? "Anthropic" : "OMLX",
        ...(anthropic ? { apiProtocol: "anthropic" } : {}), useRustProxy: transport === "Rust",
      },
      {
        onToken() {},
        onDone() { doneCount++; },
        onError() {},
        onRequestDispatched() { return markProgress; },
      },
      controller.signal, undefined, 22_118,
      { reasoningOnlyTimeoutMs: limitMs, contextOwnership: "caller" },
    );
    try {
      await dispatched;
      pushChunk(": keepalive\n\n");
      if (anthropic) pushAnthropic("message_start", { type: "message_start" });
      else pushDelta({ role: "assistant" });
      await Promise.resolve();
      assert.equal(expire, undefined, "connection traffic and role do not start the timer");
      if (anthropic) pushAnthropic("content_block_delta", { delta: { type: "thinking_delta", thinking: "Still examining the project." } });
      else pushDelta({ reasoning_content: "Still examining the project." });
      await firstOutput;
      assert.equal(typeof expire, "function");
      const deadline = expire;
      pushChunk(": keepalive\n\n");
      assert.equal(expire, deadline, "heartbeats cannot clear the timer");
      if (nextOutput === "semantic text" || nextOutput === "named tool") {
        if (nextOutput === "semantic text") pushDelta({ content: '{"changes": [' });
        else pushDelta({ tool_calls: [{ index: 0, id: "read-a", function: { name: "read_file", arguments: '{"path":' } }] });
        await new Promise(setImmediate);
        assert.equal(expire, undefined, "a real body or native action can continue after the reasoning-only deadline");
        if (nextOutput === "semantic text") pushDelta({ content: ']}' }, "stop");
        else pushDelta({ tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, "tool_calls");
        closeRust?.();
        closeFetch?.();
      } else {
        if (!anthropic) pushDelta({ tool_calls: [{ index: 0, function: { arguments: "" } }] });
        await new Promise(setImmediate);
        assert.equal(expire, deadline, "connection traffic and an empty tool placeholder cannot extend or clear the timer");
        deadline();
      }
      const result = await pending;
      if (nextOutput === "semantic text" || nextOutput === "named tool") {
        assert.equal(result.clientStopReason, undefined);
        assert.equal(isStreamOutputLimited(result), false);
        assert.deepEqual(cancelled, []);
        if (nextOutput === "semantic text") assert.equal(result.content, '{"changes": []}');
        else assert.equal(result.toolCalls[0].arguments, '{"path":"a"}');
      } else {
        assert.equal(result.clientStopReason, "reasoning_only_timeout");
        assert.equal(result.finishReason, null);
        assert.deepEqual(result.toolCalls, []);
        assert.equal(isStreamOutputLimited(result), true);
        assert.deepEqual(cancelled, [transport === "Rust" ? dispatchedId : "fetch"]);
      }
      assert.equal(doneCount, 1);
      assert.equal(expire, undefined);
    } finally {
      controller.abort();
      try { closeFetch?.(); } catch { /* reader already closed */ }
      await pending.catch(() => {});
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test(`${transport} provider-budget reasoning streams bypass implicit character guards and retain real finish reasons`, async () => {
    for (const scenario of [
      { limit: null, finish: "tool_calls" },
      { limit: null, finish: "length" },
      { limit: 4_000, finish: "tool_calls" },
      { limit: null, actionLimit: 4, finish: "tool_calls" },
      { limit: 4_000, finish: "length", sameFrame: true },
      { limit: 4_000, finish: "stop", sameFrame: true },
    ]) {
      const listeners = new Map();
      const calls = [];
      let readerCanceled = 0;
      let doneCount = 0;
      const reasoning = "thinking ".repeat(12_500);
      const frames = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning }, ...(scenario.sameFrame ? { finish_reason: scenario.finish } : {}) }] })}\n\n`,
        ...(scenario.actionLimit ? [`data: ${JSON.stringify({ choices: [{ delta: { content: "unfinished action prose" } }] })}\n\n`] : []),
        ...(scenario.sameFrame ? [] : [`data: ${JSON.stringify({ choices: [{ delta: scenario.finish === "tool_calls" ? { tool_calls: [{ index: 0, id: "read", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] } : {}, finish_reason: scenario.finish }] })}\n\n`]),
      ];
      const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
        calls.push({ command, streamId: args.streamId });
        if (command === "cancel_chat_stream") return;
        assert.equal(command, "start_chat_stream");
        queueMicrotask(() => {
          for (const chunk of frames) listeners.get("chat-stream-chunk")?.({ payload: { stream_id: args.streamId, chunk } });
          listeners.get("chat-stream-done")?.({ payload: { stream_id: args.streamId, status: "ok", error: null } });
        });
      }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: true, status: 200, statusText: "OK", body: { getReader() {
        let index = 0;
        return { async read() { return index < frames.length ? { done: false, value: new TextEncoder().encode(frames[index++]) } : { done: true }; }, async cancel() { readerCanceled += 1; } };
      } } });
      try {
        const result = await streamChatCompletion(
          [{ role: "user", content: "Inspect the requested target." }],
          { baseUrl: "http://127.0.0.1:8000/v1", model: "fixture", provider: "OMLX", useRustProxy: transport === "Rust", reasoningRequest: "auto" },
          { onToken() {}, onDone() { doneCount += 1; }, onError(error) { throw error; } },
          undefined,
          [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }],
          32_768,
          { reasoningOnlyCharLimit: scenario.limit, actionOnlyCharLimit: scenario.actionLimit, contextOwnership: "caller" },
        );
        assert.equal(result.reasoningContent, reasoning);
        assert.equal(doneCount, 1);
        if (scenario.sameFrame || (scenario.limit === null && !scenario.actionLimit)) {
          assert.equal(result.finishReason, scenario.finish, "only the provider terminal frame supplies its finish reason");
          assert.equal(result.clientStopReason, undefined);
          assert.equal(result.toolCalls.length, scenario.finish === "tool_calls" ? 1 : 0);
          assert.equal(calls.filter((call) => call.command === "cancel_chat_stream").length, 0);
          assert.equal(readerCanceled, 0);
        } else {
          assert.equal(result.finishReason, null, "a client guard cannot fabricate provider token exhaustion");
          assert.equal(result.clientStopReason, scenario.actionLimit ? "action_char_limit" : "reasoning_char_limit");
          assert.equal(result.toolCalls.length, 0);
          if (transport === "Rust") {
            assert.deepEqual(calls.map((call) => call.command), ["start_chat_stream", "cancel_chat_stream"]);
            assert.equal(calls[1].streamId, calls[0].streamId);
          } else assert.equal(readerCanceled, 1);
        }
      } finally { globalThis.fetch = originalFetch; }
    }
  });
}

test("legacy local Rust reasoning guard reports a client stop instead of provider length", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push(command);
    if (command === "cancel_chat_stream") return undefined;
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ message: { reasoning_content: "loop ".repeat(22_000) } }] })}\n\n`,
        },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  let doneCount = 0;
  const result = await streamChatCompletion(
    [{ role: "user", content: "继续" }],
    {
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "LM Studio",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.finishReason, null);
  assert.equal(result.clientStopReason, "reasoning_char_limit");
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.content, "");
  assert.equal(result.reasoningContent.length > 12_000, true);
  assert.deepEqual(invokeCalls, ["start_chat_stream", "cancel_chat_stream"]);
  assert.equal(doneCount, 1);
  assert.deepEqual(tokens, []);
});

test("local Rust streams stop visible actionless prose without cutting hidden reasoning", async () => {
  const listeners = new Map();
  const invokeCalls = [];
  const lifecycle = [];
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    invokeCalls.push(command);
    if (command === "cancel_chat_stream") return undefined;
    assert.equal(command, "start_chat_stream");
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "bounded hidden reasoning" } }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "分析".repeat(1_100) } }] })}\n\n`,
        },
      });
    });
    return undefined;
  }, listenMock);

  const tokens = [];
  let doneCount = 0;
  const result = await streamChatCompletion(
    [{ role: "user", content: "提交结构化动作" }],
    {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "not-needed",
      model: "local-model",
      provider: "OMLX",
      useRustProxy: true,
    },
    {
      onToken: (token) => tokens.push(token),
      onDone: () => { doneCount += 1; },
      onError: (error) => { throw error; },
      onLifecycle: (event) => lifecycle.push(event),
    },
    undefined,
    undefined,
    4_096,
    { actionOnlyCharLimit: 2_000 },
  );

  assert.equal(result.finishReason, null);
  assert.equal(result.clientStopReason, "action_char_limit");
  assert.equal(result.toolCalls.length, 0);
  assert.equal(result.semanticContent.length >= 2_000, true);
  assert.equal(result.reasoningContent, "bounded hidden reasoning");
  assert.deepEqual(invokeCalls, ["start_chat_stream", "cancel_chat_stream"]);
  assert.equal(doneCount, 1);
  assert.equal(tokens.join("").length >= 2_000, true);
  assert.equal(lifecycle.some((event) => event.status === "action_guard"), true);
});

test("OpenAI-compatible chat replays assistant reasoning only with a discovered provider capability", async () => {
  const listeners = new Map();
  const listenMock = async (eventName, handler) => {
    listeners.set(eventName, handler);
    return () => listeners.delete(eventName);
  };
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    assert.equal(command, "start_chat_stream");
    const body = JSON.parse(args.body);
    requests.push(body);
    const streamId = args.streamId;
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({
        payload: {
          stream_id: streamId,
          chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        },
      });
      listeners.get("chat-stream-done")?.({
        payload: {
          stream_id: streamId,
          status: "success",
        },
      });
    });
    return undefined;
  }, listenMock);

  const result = await streamChatCompletion(
    [
      { role: "user", content: "先读文件" },
      {
        role: "assistant",
        content: "我先读取。",
        reasoning_content: "Need to inspect the file before answering.",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: "{\"path\":\"src/App.tsx\"}" },
        }],
      },
      { role: "tool", content: "ok", tool_call_id: "call_1" },
    ],
    {
      baseUrl: "https://cloud-fixture.invalid/v1",
      apiKey: "test-key",
      model: "cloud-thinking-fixture",
      apiProtocol: "openai",
      apiFormat: "chat_completions",
      provider: "OpenAI",
      useRustProxy: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages[1], { role: "assistant", content: "我先读取。" });
  assert.equal(requests[0].messages[1].reasoning_content, undefined);
  const firstToolMessage = requests[0].messages.find(message => message.tool_calls?.some(call => call.id === "call_1"));
  assert.equal(firstToolMessage.content, "");
  assert.equal(firstToolMessage.tool_calls[0].function.name, "read_file");
  assert.equal(firstToolMessage.reasoning_content, undefined);
  assert.equal(requests[0].messages.find(message => message.tool_call_id === "call_1").reasoning_content, undefined);

  await streamChatCompletion(
    [
      { role: "user", content: "先读文件" },
      {
        role: "assistant",
        content: "我先读取。",
        reasoning_content: "Need to inspect the file before answering.",
        tool_calls: [{
          id: "call_2",
          type: "function",
          function: { name: "read_file", arguments: "{\"path\":\"src/App.tsx\"}" },
        }],
      },
      { role: "tool", content: "ok", tool_call_id: "call_2" },
    ],
    {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "test-key",
      model: "local-thinking-model",
      apiProtocol: "openai",
      apiFormat: "chat_completions",
      provider: "OMLX",
      useRustProxy: true,
      preserveAssistantReasoning: true,
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages[1], { role: "assistant", content: "我先读取。" });
  const secondToolMessage = requests[1].messages.find(message => message.tool_calls?.some(call => call.id === "call_2"));
  assert.equal(
    secondToolMessage.reasoning_content,
    "Need to inspect the file before answering.",
  );
  assert.equal(secondToolMessage.content, "");
  assert.equal(requests[1].messages.find(message => message.tool_call_id === "call_2").reasoning_content, undefined);
});

test("OpenAI Responses retries 524 failures with aggressive compact input without reasoning", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    const body = JSON.parse(args.body);
    requests.push(body);
    if (requests.length === 1) {
      throw new Error("HTTP 524: error code: 524");
    }
    return JSON.stringify({ output_text: "ok after fallback" });
  });

  const result = await streamChatCompletion(
    [{ role: "user", content: "生成长回答" }],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.5",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "xhigh",
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok after fallback");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reasoning.effort, "xhigh");
  assert.equal(requests[1].reasoning, undefined);
  assert.equal(requests[1].tools, undefined);
  assert.equal(Array.isArray(requests[1].input), true);
});

test("OpenAI Responses retries 502 upstream failures with compact input", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    const body = JSON.parse(args.body);
    requests.push(body);
    if (requests.length === 1) {
      throw new Error('HTTP 502: {"error":{"type":"upstream_error"}}');
    }
    return JSON.stringify({ output_text: "ok after upstream fallback" });
  });

  const result = await streamChatCompletion(
    [{ role: "user", content: "生成长回答" }],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.5",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "xhigh",
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok after upstream fallback");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reasoning.effort, "xhigh");
  assert.equal(requests[1].reasoning, undefined);
  assert.equal(requests[1].tools, undefined);
  assert.equal(Array.isArray(requests[1].input), true);
});

test("OpenAI Responses falls back when a successful candidate returns empty content and no tool calls", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    if (requests.length === 1) {
      return JSON.stringify({ output_text: "" });
    }
    return JSON.stringify({ output_text: "ok after empty fallback" });
  });

  const result = await streamChatCompletion(
    [{ role: "user", content: "继续执行" }],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.5",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "high",
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.equal(result.content, "ok after empty fallback");
  assert.equal(requests.length >= 2, true);
});

test("OpenAI Responses throws a tagged compatibility error when every candidate is empty", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    return JSON.stringify({ output_text: "" });
  });

  await assert.rejects(
    () => streamChatCompletion(
      [{ role: "user", content: "继续执行" }],
      {
        baseUrl: "https://www.aiwanwu.cc/v1",
        apiKey: "test-key",
        model: "gpt-5.5",
        apiProtocol: "openai",
        apiFormat: "responses",
        useRustProxy: true,
        reasoningEffort: "high",
      },
      {
        onToken: () => {},
        onDone: () => {},
        onError: () => {},
      },
    ),
    /responses_empty_after_fallbacks/,
  );

  assert.equal(requests.length >= 2, true);
});

test("OpenAI Responses without attached tools compacts to an explicit no-tool contract", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    const body = JSON.parse(args.body);
    requests.push(body);
    return JSON.stringify({ output_text: "ok" });
  });

  await streamChatCompletion(
    [
      { role: "system", content: [
        "当前工作区绝对路径为：/tmp/workspace",
        "可用的工具：read_file, write_file, replace_in_file, run_command",
        "M Studio Unity 教程代码必须保留中文注释和 Region 分类。",
        "filler ".repeat(3000),
      ].join("\n") },
      { role: "user", content: "实现功能" },
    ],
    {
      baseUrl: "https://www.aiwanwu.cc/v1",
      apiKey: "test-key",
      model: "gpt-5.5",
      apiProtocol: "openai",
      apiFormat: "responses",
      useRustProxy: true,
      reasoningEffort: "xhigh",
    },
    {
      onToken: () => {},
      onDone: () => {},
      onError: (error) => { throw error; },
    },
  );

  assert.ok(requests[0].instructions.length <= 8000);
  assert.equal(requests[0].tools, undefined);
  assert.match(requests[0].instructions, /protocol=none; available=none/);
  assert.doesNotMatch(requests[0].instructions, /<tool_use>|write_file|replace_in_file|run_command/);
  assert.equal(requests[0].reasoning.effort, "xhigh");
});

test("OpenAI Responses stops after bounded structured and transcript retries when 524 persists", async () => {
  const requests = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    requests.push(JSON.parse(args.body));
    throw new Error("HTTP 524: error code: 524");
  });

  await assert.rejects(
    () => streamChatCompletion(
      [{ role: "user", content: "生成长回答" }],
      {
        baseUrl: "https://www.aiwanwu.cc/v1",
        apiKey: "test-key",
        model: "gpt-5.5",
        apiProtocol: "openai",
        apiFormat: "responses",
        useRustProxy: true,
        reasoningEffort: "xhigh",
      },
      {
        onToken: () => {},
        onDone: () => {},
        onError: () => {},
      },
    ),
    /HTTP 524/,
  );

  assert.equal(requests.length, 3);
  assert.equal(requests[0].reasoning.effort, "xhigh");
  assert.equal(requests[1].reasoning, undefined);
  assert.equal(requests[1].tools, undefined);
  assert.equal(Array.isArray(requests[1].input), true);
  assert.equal(typeof requests[2].input, "string");
});

test("omitMaxTokens omits max_tokens/max_output_tokens for cloud OpenAI but preserves Anthropic max_tokens", async () => {
  const seen = [];
  const { streamChatCompletion } = await loadStreamingModule(async (_command, args) => {
    const body = JSON.parse(args.body);
    seen.push({ url: args.url, body });
    return JSON.stringify({
      id: "resp_1",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
    });
  });

  const noop = { onToken() {}, onDone() {}, onError(err) { throw err; } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), body });
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    await streamChatCompletion(
      [{ role: "user", content: "hi" }],
      { baseUrl: "https://api.deepseek.com/v1", apiKey: "k", model: "deepseek-reasoner", useRustProxy: false },
      noop,
      undefined,
      undefined,
      32_768,
      { omitMaxTokens: true },
    );
    await streamChatCompletion(
      [{ role: "user", content: "hi" }],
      { baseUrl: "https://api.openai.com/v1", apiKey: "k", model: "gpt-5", apiProtocol: "openai", apiFormat: "responses", useRustProxy: true },
      noop,
      undefined,
      undefined,
      32_768,
      { omitMaxTokens: true },
    );
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url: String(url), body });
      return new Response(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: {} })}\n\nevent: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}\n\nevent: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    await streamChatCompletion(
      [{ role: "user", content: "hi" }],
      { baseUrl: "https://api.anthropic.com", apiKey: "k", model: "claude-sonnet-4", apiProtocol: "anthropic", useRustProxy: false },
      noop,
      undefined,
      undefined,
      16_384,
      { omitMaxTokens: true },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal("max_tokens" in seen[0].body, false, "cloud OpenAI chat omits max_tokens when provider_managed");
  assert.equal("max_output_tokens" in seen[1].body, false, "OpenAI Responses omits max_output_tokens when provider_managed");
  assert.equal(seen[2].body.max_tokens, 16_384, "Anthropic always sends explicit max_tokens");
});

test("parseProviderMaxTokensExceededLimit and streamChatCompletion auto-clamp HTTP 400 max_tokens", async () => {
  const { parseProviderMaxTokensExceededLimit, streamChatCompletion, shouldStopReasoningOnlyStream } =
    await loadStreamingModule(async () => undefined);

  assert.equal(parseProviderMaxTokensExceededLimit("Invalid max_tokens value, the valid range of max_tokens is [1, 8192]", 32_768), 8_192);
  assert.equal(parseProviderMaxTokensExceededLimit("max_tokens is too large: 32768. This model supports at most 16384 completion tokens", 32_768), 16_384);
  assert.equal(parseProviderMaxTokensExceededLimit("max_tokens: 32768 > 8192, which is the maximum allowed number of output tokens", 32_768), 8_192);
  assert.equal(parseProviderMaxTokensExceededLimit("max_tokens is invalid or too large", 32_768), 16_384);
  assert.equal(parseProviderMaxTokensExceededLimit("max_tokens is invalid or too large", 16_384), 8_192);
  assert.equal(parseProviderMaxTokensExceededLimit("max_tokens is invalid or too large", 8_192), 4_096);
  assert.equal(parseProviderMaxTokensExceededLimit("This model's maximum context length is 32768 tokens. However, your input tokens exceeded it", 32_768), null);

  assert.equal(
    shouldStopReasoningOnlyStream({
      reasoningChars: 12_000,
      visibleChars: 0,
      toolCallCount: 0,
      settings: { baseUrl: "https://api.deepseek.com/v1", apiKey: "k", model: "deepseek-reasoner" },
    }),
    false,
    "cloud reasoning streams must not be cut off at 12,000 chars",
  );
  assert.equal(
    shouldStopReasoningOnlyStream({
      reasoningChars: 96_000,
      visibleChars: 0,
      toolCallCount: 0,
      settings: { baseUrl: "https://api.deepseek.com/v1", apiKey: "k", model: "deepseek-reasoner" },
    }),
    true,
  );

  const sentMaxTokens = [];
  const lifecycle = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentMaxTokens.push(body.max_tokens);
    if (sentMaxTokens.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const result = await streamChatCompletion(
      [{ role: "user", content: "hi" }],
      { baseUrl: "https://api.deepseek.com/v1", apiKey: "k", model: "deepseek-chat", useRustProxy: false },
      {
        onToken() {},
        onDone() {},
        onError(err) { throw err; },
        onLifecycle(event) { lifecycle.push(event); },
      },
      undefined,
      undefined,
      32_768,
    );
    assert.equal(result.content, "ok");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(sentMaxTokens, [32_768, 8_192]);
  assert.equal(lifecycle.some(event => event.phase === "optional_field_downgraded" && event.status === "max_tokens_clamped"), true);
});
// #endregion

test("a repeating native stream cancels before EOF and never exposes an executable prefix", { timeout: 10000 }, async () => {
  const listeners = new Map();
  const operations = [];
  let completed = 0;
  let aborted;
  let emitted = 0;
  const { streamChatCompletion } = await loadStreamingModule(async (command, args) => {
    operations.push(command);
    if (command !== "start_chat_stream") return;
    queueMicrotask(() => {
      for (let index = 0; index < 100 && !operations.includes("cancel_chat_stream"); index++) {
        const fn = index === 0
          ? { name: "apply", arguments: '{"input":"must not run"}' }
          : { name: "lookup", arguments: index % 2 ? '{"query":"private","count":2}' : '{ "count":2, "query":"private" }' };
        const delta = { tool_calls: [{ index, id: "different-" + index, type: "function", function: fn }] };
        const chunk = "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n";
        emitted++;
        listeners.get("chat-stream-chunk")?.({ payload: { stream_id: args.streamId, chunk } });
      }
    });
  }, async (name, cb) => {
    listeners.set(name, cb);
    return () => listeners.delete(name);
  });
  await assert.rejects(streamChatCompletion(
    [{ role: "user", content: "Take an action" }],
    { baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", model: "test", provider: "OMLX", useRustProxy: true },
    { onToken() {}, onDone() { completed++; }, onError(error) { aborted = error; } },
  ), e => e.code === "STREAM_TOOL_CALL_REPETITION" && !e.message.includes("private"));
  assert.ok(aborted);
  assert.equal(completed, 0);
  assert.deepEqual(operations, ["start_chat_stream", "cancel_chat_stream"]);
  assert.ok(emitted < 100);
});
