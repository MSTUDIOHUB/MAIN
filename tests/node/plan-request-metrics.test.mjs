import test from 'node:test';
import assert from 'node:assert/strict';
import { createTsModuleLoader } from './tsModuleLoader.mjs';
const load = createTsModuleLoader();
const { planRequestMetrics } = load('src/store/runtime/planRequestMetrics.ts');
const { estimateMessagesTokens, estimateTokens } = load('src/lib/contextTrim.ts');

test('plan request metrics account for repeated submission arguments and declaration schemas', () => {
  const call = { id: 'submit', type: 'function', function: { name: 'submit_runtime_v2_work_plan', arguments: JSON.stringify({ planMarkdown: 'PRIVATE_PLAN_BODY'.repeat(100) }) } };
  const messages = [{ role: 'user', content: 'Objective' }, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: 'submit', content: 'WORK_PLAN_REJECTED' }];
  const tools = [{ type: 'function', function: { name: 'submit_runtime_v2_work_plan', parameters: { type: 'object' } } }];
  const responseFormat = { type: 'json_schema', json_schema: { name: 'plan' } };
  const result = planRequestMetrics({ messages, tools, responseFormat });
  assert.equal(result.promptChars, 'ObjectiveWORK_PLAN_REJECTED'.length, 'retain the legacy content-only metric');
  assert.equal(result.promptCharsScope, 'message_content_only');
  assert.equal(result.promptToolArgumentChars, call.function.arguments.length);
  assert.equal(result.promptToolCallChars, JSON.stringify([call]).length);
  assert.equal(result.promptSerializedMessageChars, JSON.stringify(messages).length);
  assert.equal(result.toolSchemaChars, JSON.stringify(tools).length);
  assert.equal(result.responseSchemaChars, JSON.stringify(responseFormat).length);
  assert.equal(result.estimatedInputTokens, estimateMessagesTokens(messages) + estimateTokens(JSON.stringify(tools)) + estimateTokens(JSON.stringify(responseFormat)));
  const next = planRequestMetrics({ messages: [...messages, messages[1], messages[2]], tools });
  assert.ok(next.estimatedInputTokens > planRequestMetrics({ messages, tools }).estimatedInputTokens + 500);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PLAN_BODY|Objective|WORK_PLAN_REJECTED/);
});

test('text envelope declaration content is counted once and absent native schemas cost no tokens', () => {
  const messages = [{ role: 'system', content: '<tool-catalog>read_file</tool-catalog>' }];
  const result = planRequestMetrics({ messages, tools: [] });
  assert.equal(result.toolSchemaChars, 0);
  assert.equal(result.responseSchemaChars, 0);
  assert.equal(result.estimatedInputTokens, estimateMessagesTokens(messages));
});

test('estimateTokens distinguishes English/JSON density from CJK and providerContextAudit ignores inline image base64 in prefix loss', () => {
  const { beginProviderContextAudit } = load('src/lib/providerContextAudit.ts');
  const english = 'function generateSprite(spec) { return JSON.stringify(spec); }\n'.repeat(20);
  const cjk = '生成奇幻英雄像素精灵图，保持清晰轮廓与柔和阴影。'.repeat(20);
  const enTokens = estimateTokens(english);
  const cjkTokens = estimateTokens(cjk);
  assert.ok(enTokens < Math.ceil(english.length / 2.5) * 0.8, `expected English estimate below old /2.5, got ${enTokens}`);
  assert.ok(enTokens >= Math.floor(english.length / 4), `expected English estimate >= len/4, got ${enTokens}`);
  assert.ok(cjkTokens >= Math.floor(cjk.length / 1.6), `expected CJK estimate >= len/1.6, got ${cjkTokens}`);

  const logs = [];
  const baseAudit = {
    runId: 'img-audit-run', turnId: 'img-audit-turn', attemptId: 'a1',
    commandKey: 'cmd-1', lane: 'main', log: (event, data) => logs.push({ event, data }),
  };
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }];
  const bigBase64 = 'A'.repeat(160_000);
  const prefix = [{ role: 'system', content: 'System.' }, { role: 'user', content: 'Check image.' }];
  beginProviderContextAudit(baseAudit, { messages: prefix, tools }, 'm', 'http://127.0.0.1:8000/v1/chat/completions', 'openai_chat')();
  beginProviderContextAudit(
    { ...baseAudit, commandKey: 'cmd-2' },
    { messages: [...prefix, { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${bigBase64}` } }] }], tools },
    'm', 'http://127.0.0.1:8000/v1/chat/completions', 'openai_chat',
  )();
  beginProviderContextAudit(
    { ...baseAudit, commandKey: 'cmd-3' },
    { messages: [...prefix, { role: 'user', content: 'Follow-up after image.' }], tools },
    'm', 'http://127.0.0.1:8000/v1/chat/completions', 'openai_chat',
  )();
  const third = logs.find(entry => entry.data.commandKey === 'cmd-3' && entry.event === 'runtime_v2_provider_context_audit')?.data;
  assert.ok(third, 'expected audit entry for cmd-3');
  assert.ok(
    third.prefixLossEstimatedTokens < 5_000,
    `inline base64 image must not inflate prefixLossEstimatedTokens, got ${third.prefixLossEstimatedTokens}`,
  );
});
