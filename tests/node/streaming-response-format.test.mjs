import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
const root = process.cwd();
function loadStreaming(invoke, listen, entry = 'src/lib/streaming.ts') {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const localRequire = createRequire(file); const module = { exports: {} }; cache.set(file, module.exports);
    const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: file }).outputText;
    new Function('exports', 'module', 'require', output)(module.exports, module, (name) => {
      if (name === '@tauri-apps/api/core') return { invoke };
      if (name === '@tauri-apps/api/event') return { listen };
      return name.startsWith('.') ? load(path.resolve(path.dirname(file), name + '.ts')) : localRequire(name);
    });
    return module.exports;
  }
  return load(path.join(root, entry));
}
const messages = [{ role: 'system', content: 'Return a JSON object only.' }, { role: 'user', content: 'Inspect the requested operation.' }];
const settings = { baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'fixture', provider: 'OMLX', apiProtocol: 'openai', useRustProxy: true };
async function nativeRequest({ settings: overrides = {}, responseFormat = { type: 'json_object' }, tools = [], fail, afterOutput = false, hidden = false, abort = false, content = '{"ok":true}', tolerateError = false, contextAudit, usage, requestMessages = messages } = {}) {
  const bodies = []; const listeners = new Map(); const errors = []; const lifecycle = []; let done = 0; const controller = new AbortController();
  const api = loadStreaming(async (name, args) => {
    if (name === 'cancel_chat_stream') return;
    assert.equal(name, 'start_chat_stream'); bodies.push(JSON.parse(args.body));
    const failure = fail?.(bodies.length);
    queueMicrotask(() => {
      if (abort) controller.abort();
      if (failure && typeof failure === 'object') {
        listeners.get('chat-stream-done')?.({ payload: { stream_id: args.streamId, status: 'error', ...failure } });
        return;
      }
      if (failure && !afterOutput) { listeners.get('chat-stream-done')?.({ payload: { stream_id: args.streamId, status: 'error', error: failure } }); return; }
      const chunk = overrides.provider === 'Ollama' ? JSON.stringify({ message: { content }, done: true, done_reason: 'stop' }) + '\n'
        : 'data: ' + JSON.stringify({ choices: [{ delta: hidden ? { reasoning_content: 'hidden progress' } : { content }, finish_reason: failure ? null : 'stop' }], usage }) + '\n\n';
      listeners.get('chat-stream-chunk')?.({ payload: { stream_id: args.streamId, chunk } });
      listeners.get('chat-stream-done')?.({ payload: { stream_id: args.streamId, status: failure ? 'error' : 'success', ...(failure ? { error: failure } : {}) } });
    });
  }, async (name, listener) => { listeners.set(name, listener); return () => listeners.delete(name); });
  let result; let error;
  try { result = await api.streamChatCompletion(requestMessages, { ...settings, ...overrides }, { contextAudit, onToken() {}, onDone() { done++; }, onError(error) { errors.push(error.message); }, onLifecycle(event) { lifecycle.push(event); } }, controller.signal, tools, 512, { responseFormat, reasoningOnlyCharLimit: null, contextOwnership: 'caller' }); }
  catch (caught) { if (!tolerateError) throw caught; error = caught; }
  return { bodies, errors, done, result, error, api, listeners, lifecycle };
}
test('native OpenAI-compatible request carries the caller JSON output contract', async () => {
  const { bodies, result } = await nativeRequest();
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
  assert.deepEqual(bodies[0].messages, messages); assert.equal(bodies[0].max_tokens, 512); assert.equal(result.content, '{"ok":true}');
});
test('native Ollama maps JSON mode to its format string', async () => {
  const { bodies } = await nativeRequest({ settings: { provider: 'Ollama', baseUrl: 'http://127.0.0.1:11434' } });
  assert.equal(bodies[0].format, 'json'); assert.equal(bodies[0].options.num_predict, 512); assert.equal(bodies[0].response_format, undefined);
});
test('adapter advertises JSON options without widening unsupported cloud protocols or oMLX Muse-Glimmer', async () => {
  const api = loadStreaming(async () => {}, async () => () => {});
  assert.deepEqual(api.resolveJsonObjectOutputOptions(settings), { responseFormat: { type: 'json_object' } });
  assert.equal(api.omitsStructuredOutputResponseFormat({ provider: 'OMLX', model: 'Muse-Glimmer-1.5-30B-oQ4e' }), true);
  assert.deepEqual(api.resolveJsonObjectOutputOptions({ ...settings, provider: 'OMLX', model: 'Muse-Glimmer-1.5-30B-oQ4e' }), {});
  assert.equal(api.omitsStructuredOutputResponseFormat({ provider: 'OMLX', model: 'Qwen4-35B-A3B-oQ4e-mtp' }), false);
  assert.deepEqual(api.resolveJsonObjectOutputOptions({ ...settings, provider: 'OMLX', model: 'Qwen4-35B-A3B-oQ4e-mtp' }), { responseFormat: { type: 'json_object' } });
  assert.equal(api.omitsStructuredOutputResponseFormat({ provider: 'LM Studio', model: 'Muse-Glimmer-1.5-30B-oQ4e' }), false);
  for (const apiProtocol of ['anthropic', 'gemini']) assert.deepEqual(api.resolveJsonObjectOutputOptions({ ...settings, apiProtocol }), {});
});

test('native optional format rejection retries once without leaking a failed terminal callback', async () => {
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read source', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const { bodies, errors, done, lifecycle, listeners } = await nativeRequest({ tools, fail: (n) => n === 1 ? 'HTTP 400: unsupported parameter response_format' : null });
  assert.equal(bodies.length, 2); const { response_format, ...first } = bodies[0]; assert.deepEqual(response_format, { type: 'json_object' });
  assert.deepEqual(bodies[1], first, 'only the optional format constraint changes; messages, tools, budget and reasoning remain exact');
  assert.equal(bodies[1].tools[0].function.name, 'read_file');
  assert.deepEqual(errors, []); assert.equal(done, 1); assert.equal(lifecycle.filter(x => x.phase === 'stream_error').length, 0); assert.equal(listeners.size, 0);
  assert.deepEqual(lifecycle.filter(event => event.phase === 'response_format_downgraded'), [
    { phase: 'response_format_downgraded', status: 'unsupported_response_format' },
  ]);
});

test('context audit observes each native dispatch and settlement without exporting its contents', async () => {
  const records = [];
  const sections = { workspaceRules: 'private-workspace-rules', skillCatalog: 'private-skill-list', skillBody: 'private-skill-text' };
  const mcpTool = 'private_mcp_tool';
  const { bodies } = await nativeRequest({
    contextAudit: {
      runId: 'audit-run', turnId: 'audit-turn', parentRunId: 'audit-parent', commandKey: 'audit-step', lane: 'child',
      laneWaitMs: 25, attempt: 'initial',
      sections: () => sections, isMcpTool: name => name === mcpTool, log: (event, payload) => records.push({ event, payload }),
    },
    requestMessages: [{ role: 'system', content: Object.values(sections).join('\n') }, { role: 'user', content: 'private-user-statement' }],
    settings: { model: 'private-model-name' },
    tools: [{ type: 'function', function: { name: mcpTool, description: 'private-schema', parameters: { type: 'object', properties: {} } } }],
    fail: attempt => attempt === 1 ? 'HTTP 400: unsupported parameter response_format' : null,
    usage: { prompt_tokens: 4100, completion_tokens: 290, prompt_tokens_details: { cached_tokens: 3000 } },
  });
  assert.equal(bodies.length, 2);
  assert.deepEqual(records.map(({ event }) => event), [
    'runtime_v2_provider_context_audit', 'runtime_v2_provider_context_audit_settled',
    'runtime_v2_provider_context_audit', 'runtime_v2_provider_context_audit_settled',
  ]);
  const [first, rejected, retry, completed] = records.map(({ payload }) => payload);
  assert.equal(first.historyChange, 'initial');
  assert.equal(retry.historyChange, 'identical');
  assert.equal(retry.attempt, 'transport_retry');
  assert.equal(rejected.laneWaitMs, 25);
  assert.equal(completed.laneWaitMs, undefined);
  assert.equal(rejected.outcome, 'failed', 'the optional field was rejected before the compatibility retry');
  assert.equal(rejected.firstChunkMs, undefined);
  assert.equal(completed.outcome, 'returned');
  for (const field of ['firstChunkMs', 'firstModelMs', 'firstTextMs']) {
    assert.ok(completed[field] >= 0 && completed[field] <= completed.elapsedMs, field);
  }
  assert.equal(completed.firstToolMs, undefined);
  assert.equal(retry.dispatchSequence, first.dispatchSequence + 1);
  assert.equal(rejected.dispatchSequence, first.dispatchSequence);
  assert.equal(completed.dispatchSequence, retry.dispatchSequence);
  assert.equal(retry.protocol, 'openai_chat');
  assert.deepEqual(retry.prefixChanges, ['request_options']);
  assert.equal(retry.commonMessageCount, 2);
  assert.ok(retry.estimates.workspaceRules > 0 && retry.estimates.skillCatalog > 0 && retry.estimates.skillBody > 0);
  assert.equal(retry.mcpSchemaCount, 1);
  assert.equal(rejected.inputTokens, null);
  assert.equal(rejected.mcpSchemasWithoutCall, null);
  assert.equal(completed.inputTokens, 4100);
  assert.equal(completed.uncachedInputTokens, 1100);
  assert.equal(completed.mcpSchemasWithoutCall, 1);
  assert.equal(completed.estimatedMcpTokensWithoutCall, retry.estimates.mcpSchema);
  assert.doesNotMatch(JSON.stringify(records), /private|127\.0\.0\.1/u);
});

test('context audit distinguishes reordered tools, changed descriptions, compaction, and a model switch', () => {
  const { beginProviderContextAudit } = loadStreaming(async () => {}, async () => () => {}, 'src/lib/providerContextAudit.ts');
  const records = [];
  const audit = { runId: 'shape-run', turnId: 'shape-turn', commandKey: 'shape-step', lane: 'main',
    log: (event, payload) => records.push({ event, payload }) };
  const toolA = { name: 'a', description: 'tool A fixture' };
  const toolB = { name: 'b', description: 'tool B fixture' };
  const receipt = [{ role: 'assistant', tool_calls: [{ id: 'skill-call', function: { name: 'load_skill' } }] }, {
    role: 'tool', tool_call_id: 'skill-call', content: JSON.stringify({ type: 'skill.loaded', content: 'Loaded Skill body' }),
  }];
  const modelMessages = [...messages, ...receipt];
  const url = 'https://fixture.example/api/chat/completions';
  beginProviderContextAudit(audit, { messages: modelMessages, tools: [toolA, toolB] }, 'same', url, 'openai_chat');
  beginProviderContextAudit(audit, { messages: modelMessages, tools: [toolB, toolA] }, 'same', url, 'openai_chat');
  beginProviderContextAudit({ ...audit, compacted: true }, { messages, tools: [toolB, { ...toolA, description: 'edited' }] }, 'other', url, 'openai_chat');
  assert.deepEqual(records.map(row => row.payload.prefixChanges), [[], ['tool_order'], ['model', 'tool_schema', 'compaction']]);
  assert.equal(records[1].payload.commonMessageCount, modelMessages.length);
  assert.ok(records[1].payload.estimates.skillBody > 0);
  assert.equal(records[2].payload.estimates.skillBody, 0);
});
test('native format fallback does not repeat and final errors are delivered once', async () => {
  const r = await nativeRequest({ fail: () => 'HTTP 422: unsupported response_format', tolerateError: true });
  assert.equal(r.bodies.length, 2); assert.equal(r.errors.length, 1); assert.equal(r.done, 0); assert.equal(r.listeners.size, 0);
});
test('Rust SSE errors carry HTTP status and Retry-After to provider recovery', async () => {
  const { classifyProviderRequestFailure } = loadStreaming(async () => {}, async () => () => {}, 'src/lib/providerRequestFailure.ts');
  const r = await nativeRequest({
    fail: () => ({ http_status: 429, retry_after: '7', error: 'HTTP 429 Too Many Requests: {"error":{"code":"rate_limit_exceeded"}}' }),
    tolerateError: true,
  });
  assert.equal(r.bodies.length, 1);
  assert.equal(r.errors.length, 1);
  assert.deepEqual(classifyProviderRequestFailure(r.error), {
    kind: 'transient', status: 429, code: 'rate_limit_exceeded', retryAfterMs: 7000,
  });
});
test('invalid schema, unrelated HTTP errors and interrupted streams never withdraw the format contract', async () => {
  for (const message of ['HTTP 400: invalid schema in response_format', 'HTTP 400: invalid_json_schema for response_format', 'HTTP 400: messages invalid', 'HTTP 400: messages contain unsupported role; response_format=json_object', 'HTTP 400: response_format.json_schema uses unsupported keyword anyOf', 'HTTP 500: response_format unsupported', 'HTTP 500: backend error 400 response_format unsupported', 'stream interrupted response_format unsupported']) {
    const r = await nativeRequest({ fail: () => message, tolerateError: true });
    assert.equal(r.bodies.length, 1, message); assert.equal(r.errors.length, 1); assert.equal(r.done, 0);
  }
});
test('optional thinking, assistant reasoning, and json_schema fallback matchers reject invalid schemas safely', () => {
  const {
    isUnsupportedThinkingOption,
    isUnsupportedAssistantReasoningOption,
    isUnsupportedJsonSchemaResponseFormat,
  } = loadStreaming(async () => {}, async () => () => {}, 'src/lib/streamResponseFormat.ts');
  assert.equal(isUnsupportedThinkingOption('HTTP 400: Unsupported parameter: thinking'), true);
  assert.equal(isUnsupportedThinkingOption('HTTP 400: Unsupported parameter: think'), true);
  assert.equal(isUnsupportedThinkingOption('HTTP 400: Unsupported parameter: chat_template_kwargs.reasoning_effort'), true);
  assert.equal(isUnsupportedThinkingOption('HTTP 422: {"detail":[{"type":"extra_forbidden","loc":["body","thinking_budget"]}]}'), true);
  assert.equal(isUnsupportedThinkingOption('HTTP 400: K2 reasoning_effort must be low, medium or high.'), true);
  assert.equal(isUnsupportedThinkingOption('HTTP 400: thinking mode error'), false);
  assert.equal(isUnsupportedAssistantReasoningOption('HTTP 400: Unknown field messages[1].reasoning_content'), true);
  assert.equal(isUnsupportedAssistantReasoningOption('HTTP 400: The `reasoning_content` in the thinking mode must be passed back to the API.'), false);
  assert.equal(isUnsupportedJsonSchemaResponseFormat('HTTP 400: response_format.type json_schema is not supported; only json_object is supported'), true);
  assert.equal(isUnsupportedJsonSchemaResponseFormat('HTTP 400: invalid schema in response_format'), false);
  assert.equal(isUnsupportedJsonSchemaResponseFormat('HTTP 400: response_format.json_schema uses unsupported keyword anyOf'), false);
});
test('visible output, hidden output and cancellation all fence optional-format retries', async () => {
  for (const options of [{ afterOutput: true }, { afterOutput: true, hidden: true }, { abort: true }]) {
    const reports = [];
    const contextAudit = { runId: 'error-run', turnId: 't', commandKey: 'cmd', lane: 'main',
      log: (name, data) => { if (name.endsWith('_settled')) reports.push(data); } };
    const r = await nativeRequest({ ...options, contextAudit, fail: () => 'HTTP 400: response_format is not supported', tolerateError: true });
    assert.equal(r.bodies.length, 1); assert.equal(r.errors.length, 1); assert.equal(r.done, 0); assert.equal(r.listeners.size, 0);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].outcome, options.abort ? 'aborted' : 'failed');
    if (options.afterOutput) assert.ok(reports[0].firstModelMs >= 0);
    if (options.hidden) assert.equal(reports[0].firstTextMs, undefined);
    assert.doesNotMatch(JSON.stringify(reports), /hidden progress/);
  }
});
test('a successful prose response is returned to the original strict validator without transport retry', async () => {
  const r = await nativeRequest({ content: 'unstructured prose' });
  assert.equal(r.result.content, 'unstructured prose'); assert.equal(r.bodies.length, 1); assert.equal(r.done, 1);
});
test('calls without a formatting request retain the original error path', async () => {
  const r = await nativeRequest({ responseFormat: null, fail: () => 'HTTP 400: response_format unsupported', tolerateError: true });
  assert.equal(r.bodies.length, 1); assert.equal(r.bodies[0].response_format, undefined); assert.equal(r.errors.length, 1);
});
test('Ollama schema formatting unwraps the OpenAI envelope instead of sending it as a schema', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const r = await nativeRequest({ settings: { provider: 'Ollama', baseUrl: 'http://127.0.0.1:11434' }, responseFormat: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } } });
  assert.deepEqual(r.bodies[0].format, schema);
});

test('Responses wire maps JSON formatting and preserves an explicit output cap across compatibility fallback', async () => {
  const bodies = []; const errors = []; let done = 0;
  const api = loadStreaming(async (name, args) => {
    assert.equal(name, 'proxy_request'); const body = JSON.parse(args.body); bodies.push(body);
    if (bodies.length === 1) throw new Error('HTTP 400: unsupported parameter text.format');
    return JSON.stringify({ status: 'completed', output_text: '{"ok":true}' });
  }, async () => () => {});
  const result = await api.streamChatCompletion(messages, { ...settings, apiFormat: 'responses' }, { onToken() {}, onDone() { done++; }, onError(error) { errors.push(error.message); } }, undefined, [], 512, { responseFormat: { type: 'json_object' }, contextOwnership: 'caller' });
  assert.equal(result.content, '{"ok":true}'); assert.equal(bodies.length, 2); assert.deepEqual(bodies[0].text, { format: { type: 'json_object' } });
  assert.equal(bodies[0].max_output_tokens, 512); assert.equal(bodies[1].max_output_tokens, 512);
  const { text, ...first } = bodies[0]; assert.deepEqual(bodies[1], first); assert.equal(done, 1); assert.deepEqual(errors, []);
});
test('Responses schema mapping unwraps the envelope and leaves a missing explicit cap unchanged', async () => {
  const bodies = [];
  const api = loadStreaming(async (_name, args) => { bodies.push(JSON.parse(args.body)); return JSON.stringify({ output_text: '{"ok":true}' }); }, async () => () => {});
  const json_schema = { name: 'result', strict: true, schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } };
  await api.streamChatCompletion(messages, { ...settings, apiFormat: 'responses' }, { onToken() {}, onDone() {}, onError() {} }, undefined, [], undefined, { responseFormat: { type: 'json_schema', json_schema } });
  assert.deepEqual(bodies[0].text.format, { type: 'json_schema', ...json_schema }); assert.equal(bodies[0].max_output_tokens, undefined);
});
test('frontend OpenAI and Ollama sends the same protocol-specific formatting contract', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const provider of ['OMLX', 'Ollama']) {
      const bodies = [];
      globalThis.fetch = async (_url, options) => {
        bodies.push(JSON.parse(options.body)); const data = provider === 'Ollama' ? JSON.stringify({ message: { content: '{"ok":true}' }, done: true, done_reason: 'stop' }) + '\n'
          : 'data: ' + JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) + '\n\n';
        return new Response(data, { status: 200 });
      };
      const api = loadStreaming(async () => { throw new Error('unexpected native request'); }, async () => () => {});
      await api.streamChatCompletion(messages, { ...settings, provider, useRustProxy: false }, { onToken() {}, onDone() {}, onError(error) { throw error; } }, undefined, [], 512, { responseFormat: { type: 'json_object' } });
      if (provider === 'Ollama') assert.equal(bodies[0].format, 'json'); else assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
    }
  } finally { globalThis.fetch = originalFetch; }
});
test('actual preflight preserves JSON mode and approval semantics through a native format compatibility retry', async () => {
  const listeners = new Map(); const bodies = [];
  const semantic = { semantic: { objective: 'Run pwd after individual approval', workType: 'operate', answerFormat: 'report', requiredCapabilities: ['workspace_read', 'command'], forbiddenCapabilities: [], approvalRequiredCapabilities: [] }, confidence: 0.98, needsUserChoice: false };
  const api = loadStreaming(async (name, args) => {
    assert.equal(name, 'start_chat_stream'); bodies.push(JSON.parse(args.body));
    if (bodies.length === 1) {
      queueMicrotask(() => listeners.get('chat-stream-done')?.({ payload: { stream_id: args.streamId, status: 'error', error: 'HTTP 400: unsupported parameter response_format' } }));
      return;
    }
    queueMicrotask(() => {
      listeners.get('chat-stream-chunk')?.({ payload: { stream_id: args.streamId, chunk: 'data: ' + JSON.stringify({ choices: [{ delta: { content: JSON.stringify(semantic) }, finish_reason: 'stop' }] }) + '\n\n' } });
      listeners.get('chat-stream-done')?.({ payload: { stream_id: args.streamId, status: 'success' } });
    });
  }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); }, 'src/lib/intentPreflight.ts');
  const result = await api.runIntentPreflight({ input: 'Run pwd only after its individual approval.', language: 'en', mainModeKey: 'main_mode', hasWorkspace: true, config: { activeProfile: 'local', local: { endpoint: 'http://127.0.0.1:8000/v1', model: 'fixture', provider: 'OMLX' } } });
  assert.equal(bodies.length, 2); assert.deepEqual(bodies[0].response_format, { type: 'json_object' }); assert.equal(bodies[1].response_format, undefined);
  for (const body of bodies) { assert.equal(body.messages.length, 2); assert.equal(body.tools, undefined); assert.equal(body.max_tokens, 512); }
  assert.equal(result.intent, 'execute'); assert.equal(result.requiresApproval, true); assert.equal(result.approved, undefined); assert.equal(result.commandDirective.exactCommand, undefined);
});

test('frontend format compatibility retries only the rejected field and reports one terminal outcome', async () => {
  const originalFetch = globalThis.fetch; const bodies = []; const errors = []; let done = 0;
  try {
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1) return new Response('unsupported parameter response_format', { status: 422 });
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) + '\n\n', { status: 200 });
    };
    const api = loadStreaming(async () => { throw new Error('unexpected native fallback'); }, async () => () => {});
    await api.streamChatCompletion(messages, { ...settings, useRustProxy: false }, { onToken() {}, onDone() { done++; }, onError(error) { errors.push(error.message); } }, undefined, [], 512, { responseFormat: { type: 'json_object' }, contextOwnership: 'caller' });
    assert.equal(bodies.length, 2); const { response_format, ...first } = bodies[0]; assert.deepEqual(bodies[1], first); assert.equal(done, 1); assert.deepEqual(errors, []);
  } finally { globalThis.fetch = originalFetch; }
});
test('non-streaming compatibility Chat sends the requested output format', async () => {
  const bodies = [];
  const api = loadStreaming(async (name, args) => { assert.equal(name, 'proxy_request'); bodies.push(JSON.parse(args.body)); return JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }); }, async () => () => {});
  await api.streamChatCompletion([{ role: 'system', content: '[PROVIDER_COMPATIBILITY_MODE] transcript_mode=true' }, ...messages], settings, { onToken() {}, onDone() {}, onError(error) { throw error; } }, undefined, [], 512, { responseFormat: { type: 'json_object' } });
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' }); assert.equal(bodies[0].stream, false);
});

test('actual preflight Responses wire keeps a long current request complete with the same explicit cap', async () => {
  const bodies = []; const input = 'Only run the requested command after approval. '.repeat(200) + 'CURRENT_REQUEST_TAIL_SENTINEL';
  const semantic = { semantic: { objective: 'Inspect after approval', workType: 'operate', answerFormat: 'report', requiredCapabilities: ['command'], forbiddenCapabilities: [], approvalRequiredCapabilities: [] }, confidence: 0.95, needsUserChoice: false };
  const api = loadStreaming(async (name, args) => { assert.equal(name, 'proxy_request'); bodies.push(JSON.parse(args.body)); return JSON.stringify({ status: 'completed', output_text: JSON.stringify(semantic) }); }, async () => () => {}, 'src/lib/intentPreflight.ts');
  const result = await api.runIntentPreflight({ input, language: 'en', mainModeKey: 'main_mode', hasWorkspace: true, config: { activeProfile: 'cloud', cloud: { endpoint: 'https://fixture.invalid/v1', apiKey: '', model: 'fixture', protocol: 'openai', apiFormat: 'responses' } } });
  assert.equal(result.intent, 'execute'); assert.equal(result.requiresApproval, true); assert.equal(bodies.length, 1);
  assert.equal(bodies[0].max_output_tokens, 512); assert.deepEqual(bodies[0].text.format, { type: 'json_object' });
  const user = bodies[0].input.find(x => x.role === 'user'); const content = typeof user.content === 'string' ? user.content : user.content.map(x => x.text || '').join('');
  assert.equal(JSON.parse(content).currentRequest, input); assert.doesNotMatch(content, /CONTEXT MEMORY|memory summary|truncated/i); assert.equal(bodies[0].tools, undefined);
});

test('a partially installed native listener pair is released before retry, including late registration', async () => {
  for (const failing of ['chat-stream-chunk', 'chat-stream-done']) {
    const active = new Map();
    let rejectSetup = true;
    let starts = 0;
    const api = loadStreaming(async (name, args) => {
      if (name !== 'start_chat_stream') return;
      starts++;
      const emit = (name, payload) => {
        for (const handler of active.get(name) || []) handler({ payload: { stream_id: args.streamId, ...payload } });
      };
      queueMicrotask(() => {
        emit('chat-stream-chunk', { chunk: 'data: {"choices":[{"delta":{"content":"once"},"finish_reason":"stop"}]}\n\n' });
        emit('chat-stream-done', { status: 'ok' });
      });
    }, async (name, handle) => {
      if (rejectSetup && name === failing) throw Error('listener registration unavailable');
      await new Promise(resolve => setImmediate(resolve));
      const entries = active.get(name) ?? new Set();
      entries.add(handle);
      active.set(name, entries);
      return async () => { entries.delete(handle); };
    });
    const invoke = () => api.streamChatCompletion(messages, settings, { onToken() {}, onDone() {}, onError() {} });
    await assert.rejects(invoke(), /listener registration unavailable/);
    rejectSetup = false;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal([...active.values()].some(entries => entries.size), false);
    const result = await invoke();
    assert.equal(starts, 1);
    assert.equal(result.content, 'once');
    assert.equal([...active.values()].some(entries => entries.size), false);
  }
});

test('oMLX attaches thinking_budget when thinkingBudgetTokens is set and clamps it to 80% of maxOutputTokens', async () => {
  const bodies = [];
  const api = loadStreaming(async (_name, args) => {
    bodies.push(JSON.parse(args.body));
    return JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  }, async () => () => {});
  const extrasOmlx = api.buildOpenAiCompatibleReasoningRequestExtras(
    { ...settings, provider: 'OMLX', localReasoningMode: 'on', localReasoningEffort: 'high', thinkingBudgetTokens: 20_000 },
    10_000,
    true,
  );
  assert.equal(extrasOmlx.thinking_budget, 8_000);
  assert.equal(extrasOmlx.reasoning_effort, 'high');
  assert.deepEqual(extrasOmlx.chat_template_kwargs, { enable_thinking: true });

  const extrasOmitted = api.buildOpenAiCompatibleReasoningRequestExtras(
    { ...settings, provider: 'OMLX', localReasoningMode: 'on', localReasoningEffort: 'high' },
    10_000,
    true,
  );
  assert.equal(extrasOmitted.thinking_budget, undefined);

  const extrasNonOmlx = api.buildOpenAiCompatibleReasoningRequestExtras(
    { ...settings, provider: 'OpenAI', localReasoningMode: 'on', localReasoningEffort: 'high', thinkingBudgetTokens: 2_048 },
    10_000,
    true,
  );
  assert.equal(extrasNonOmlx.thinking_budget, undefined);
  void bodies;
});
