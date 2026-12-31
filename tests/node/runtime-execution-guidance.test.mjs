import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const root = process.cwd(); const cache = new Map();
function loadTs(file) {
  file = path.resolve(file); if (cache.has(file)) return cache.get(file);
  const module = { exports: {} }; cache.set(file, module.exports); const require = createRequire(file);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: file }).outputText;
  new Function('exports', 'module', 'require', code)(module.exports, module, name => {
    if (name.startsWith('.')) { const base = path.resolve(path.dirname(file), name); for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(candidate) && candidate.endsWith('.ts')) return loadTs(candidate); }
    return require(name);
  }); return module.exports;
}
const runtime = loadTs(path.join(root, 'src/lib/runtime/index.ts'));
const types = loadTs(path.join(root, 'src/store/runtime/executionTypes.ts'));
const provider = loadTs(path.join(root, 'src/store/runtime/executionProviderPort.ts'));
const tool = loadTs(path.join(root, 'src/store/runtime/executionToolPort.ts'));
const outcome = loadTs(path.join(root, 'src/store/runtime/executionOutcome.ts'));
const instruction = loadTs(path.join(root, 'src/store/runtime/executionProviderInstruction.ts'));
const { resolveRuntimeV2ObjectiveAdmission } = loadTs(path.join(root, 'src/store/runtime/submissionContext.ts'));
const streaming = loadTs(path.join(root, 'src/lib/streaming.ts'));
const ipc = loadTs(path.join(root, 'src/lib/ipc.ts'));
const { formatSourceNavigationForModel } = loadTs(path.join(root, 'src/lib/sourceNavigation.ts'));
const { providerToolDefinitionsForCommand } = loadTs(path.join(root, 'src/store/runtime/executionAuthorizationContext.ts'));
const { deriveRuntimeV2ExecutionContractMutationCoverage } = loadTs(path.join(root, 'src/lib/runtime/executionContractCoverage.ts'));
const { buildToolResultPresentation } = loadTs(path.join(root, 'src/lib/toolResultPresentation.ts'));

function fixture({ strategy = 'execute', acceptanceCriteria = [], objective = 'Create src/new-controller.ts and verify the requested behavior.', unreadableTarget = null, unknownProbeTarget = null, raceOnCreate = false, raceOnWrite = false, sourceNavigation } = {}) {
  let ordinal = 0; let aggregate = null;
  const files = new Map([['config/version.txt', 'version: 1\n'], ['src/existing-controller.ts', 'export const value = 1;\n']]);
  const writes = []; const deletions = []; const shellCalls = []; const wires = [];
  const state = { config: { activeProfile: 'local', local: { provider: 'ollama', endpoint: 'http://fixture.invalid', model: 'fixture', toolProtocol: 'native', contextLimit: 64000 } },
    currentTurnExecutionConsent: { turnId: 'turn', granted: true }, autoApproveTools: false, autoApproveToolScopes: [], approvedShellPermissionRules: [], approvedLocalFileReadPaths: [],
    conversationTurns: [{ id: 'turn', userPrompt: objective, blockIds: [] }], agentMessages: [], runtimeV2Checkpoints: {}, taskFlow: [], runtimeEvents: [], _nextTaskId: () => ++ordinal,
    harnessRunMarker: { sessionKey: '/fixture:1', turnId: 'turn', runId: 'run', status: 'running' },
  };
  const live = types.createRuntimeV2LiveExecutionState(); const run = { sessionKey: '/fixture:1', sessionEpoch: 'epoch', turnId: 'turn', runId: 'run', parentRunId: null, attemptId: 'attempt' };
  const append = draft => {
    aggregate = runtime.transition(aggregate, { ...draft, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: aggregate?.nextSequence || 0, eventId: `event-${++ordinal}`, at: ordinal });
    state.runtimeV2Checkpoints.turn = runtime.createRuntimeV2Checkpoint({ aggregate, revision: ordinal, updatedAt: aggregate.updatedAt });
  };
  const admission = resolveRuntimeV2ObjectiveAdmission({ runtimeRunIntent: strategy }, objective);
  append({ type: 'turn.admitted', turn: { workspaceKey: '/fixture', sessionKey: '/fixture:1', sessionEpoch: 'epoch', turnId: 'turn', clientSubmissionId: 'submission' }, strategy, objective, completionRequirement: admission.completionRequirement, constraints: [], acceptanceCriteria });
  append({ type: 'run.started', run, phase: strategy === 'plan' ? 'planning' : 'observing' });
  const ports = { get: () => state, set: patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch), live,
    context: { turnId: 'turn', runWorkspace: '/fixture', runSessionKey: '/fixture:1', runtimeRunIntent: strategy === 'plan' ? 'plan' : strategy === 'execute' ? 'execute' : 'analyze', phaseLanguage: 'en', runtimeContextBudget: { contextLimit: 64000, inputBudget: 48000, outputBudget: 4096, readWindowChars: 24000 } },
    nextId: scope => `${scope}-${++ordinal}`, now: () => ++ordinal, logStoreEvent() {},
  };
  const originals = new Map();
  const stub = (object, name, value) => { originals.set(name, [object, object[name]]); object[name] = value; };
  stub(ipc, 'readFile', async target => { if (target === unreadableTarget) throw Object.assign(new Error('read denied'), { code: 'EACCES' }); if (!files.has(target)) throw Object.assign(new Error('not found'), { code: 'ENOENT' }); return files.get(target); });
  stub(ipc, 'getFileMetadata', async target => { if (target === unknownProbeTarget) throw new Error('FILE_METADATA_UNAVAILABLE: probe failed'); if (!files.has(target)) throw new Error('FILE_METADATA_NOT_FOUND: absent'); return { path: `/fixture/${target}`, sizeBytes: files.get(target).length, modifiedMs: 1 }; });
  stub(ipc, 'readFileWindow', async target => { const content = await ipc.readFile(target); return { content, contentVersion: runtime.runtimeV2EvidenceVersion(content), startLine: 1, endLine: 1, totalLines: 1, totalChars: content.length, returnedChars: content.length, truncated: false }; });
  stub(ipc, 'readSourceNavigation', async (args) => sourceNavigation?.(args) ?? { kind: 'source', window: await ipc.readFileWindow(args.path) });
  stub(ipc, 'writeFile', async (target, content, _workspace, expectedVersion) => {
    if (raceOnWrite) files.set(target, 'changed outside MAIN');
    if (expectedVersion && expectedVersion !== runtime.runtimeV2EvidenceVersion(files.get(target))) {
      throw new Error('WORKSPACE_WRITE_SOURCE_CHANGED: changed at commit');
    }
    writes.push(target); files.set(target, content);
  });
  stub(ipc, 'writeFileCreateNew', async (target, content) => { if (raceOnCreate) files.set(target, 'concurrent file'); if (files.has(target)) throw new Error('CREATE_NEW_TARGET_EXISTS'); writes.push(target); files.set(target, content); });
  stub(ipc, 'observeWorktreeAbsence', async (_workspace, paths) => paths.filter((target) => !files.has(target)));
  stub(ipc, 'deleteWorkspacePath', async (target, workspace, expectedVersion) => {
    deletions.push({ target, workspace, expectedVersion });
    if (!files.has(target)) return { changed: false, previousVersion: 'deleted' };
    const previousVersion = runtime.runtimeV2EvidenceVersion(files.get(target));
    if (expectedVersion !== previousVersion) throw new Error('WORKSPACE_DELETE_SOURCE_CHANGED: file version differs');
    files.delete(target);
    return { changed: true, previousVersion };
  });
  stub(ipc, 'checkSourceSyntax', async target => ({ path: target, language: 'typescript', applicable: true, hasErrors: false, errorCount: 0 }));
  stub(ipc, 'shellPermissionPreflight', async command => ({ command, decision: 'allow', requiresApproval: false, segmentDecisions: [], suggestedRules: [], riskLevel: 'low' }));
  stub(ipc, 'runCommand', async command => { shellCalls.push(command); return { command, stdout: '/fixture\n', stderr: '', exitCode: 0, success: true, durationMs: 1, timedOut: false }; });
  let nextAction = { name: 'write_file', arguments: { path: 'src/new-controller.ts', content: 'export const started = true;\n' } };
  const offers = [];
  stub(streaming, 'streamChatCompletion', async (messages, _settings, _callbacks, _signal, tools, _limit, options) => {
    wires.push(structuredClone(messages));
    offers.push({ names: (tools || []).map(tool => tool.function.name), choice: options?.toolChoice });
    if (typeof nextAction === 'string') return { content: nextAction, semanticContent: nextAction, finishReason: 'stop', toolCalls: [], usage: null };
    return { content: '', semanticContent: '', finishReason: 'tool_calls', toolCalls: [nextAction].flat().map((action, i) => ({
    id: i ? 'model-call-' + i : 'model-call', type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) },
  })), usage: null }; });
  const signal = new AbortController().signal;
  const command = (kind, payload) => ({ kind, payload, phase: aggregate.phase, idempotencyKey: `command-${++ordinal}`, run });
  const execute = async call => {
    const cmd = command('execute_tool', { toolName: call.name, arguments: call.arguments, toolCallId: call.id });
    append({ type: 'command.scheduled', run, command: cmd });
    const receipt = await tool.createRuntimeV2ToolPort(ports).execute({ command: cmd, signal }); append(receipt); return receipt;
  };
  const request = async () => {
    const cmd = command('request_model', { mode: strategy === 'analyze' ? 'analyze' : aggregate.phase === 'validating' ? 'validate' : 'execute', hasVersionedSourceEvidence: aggregate.evidence.some(e => e.kind === 'source'), ...(strategy === 'execute' ? { effectPressure: runtime.deriveRuntimeV2EffectPressure(aggregate) } : {}) });
    append({ type: 'command.scheduled', run, command: cmd });
    const result = await provider.createRuntimeV2ProviderPort(ports).request({ command: cmd, signal }); append({ type: 'provider.responded', run, idempotencyKey: cmd.idempotencyKey, result }); return result;
  };
  return { state, ports, live, files, writes, deletions, shellCalls, wires, offers, execute, request, append, run, command, aggregate: () => aggregate, action: action => { nextAction = action; },
    approvePlan(operation, target) {
      const adapter = loadTs(path.join(root, 'src/store/runtime/workPlanAdapter.ts'));
      const plan = runtime.sealWorkPlanV1({ id: 'write-file-plan', revision: 1, createdAt: 1,
        draft: { schemaVersion: runtime.WORK_PLAN_V1_SCHEMA_VERSION, objective, summary: 'Implement one exact approved file operation.', findings: [],
          steps: [{ title: 'Update target', operation, targets: [target], basis: ['source-plan'], change: 'Implement the requested target.', expectedOutcome: 'The target is correct.', dependsOn: [], criterionIds: ['criterion-user-objective'] }],
          validations: [{ stepIndexes: [0], kind: 'finite_command', command: 'npm test', expectedOutcome: 'Tests pass.', required: true, criterionIds: ['criterion-user-objective'] }], risks: [], assumptions: [], blockingQuestions: [] },
        evidence: [{ id: 'source-plan', target, version: runtime.runtimeV2EvidenceVersion(files.get(target) || ''), statement: 'The exact target was reviewed.' }],
      });
      const commit = adapter.createRuntimeV2PlanReviewCommit({ plan, turn: aggregate.turn, run, requestId: 'approved-write-review', createdAt: 2 });
      append({ type: 'work_plan.sealed', run, workPlan: adapter.toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit: commit });
      append({ type: 'work_plan.approved', run, workPlan: adapter.toRuntimeV2WorkPlanReference(plan) });
      append({ type: 'phase.changed', run, phase: 'observing', reason: 'approved Plan begins execution' });
    },
    async readTarget(target) { const call = { id: `read-${target}`, name: 'read_file', arguments: { path: target } }; live.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }); return execute(call); },
    async recordContract(operation, target) { return execute({ id: 'contract-call', name: 'record_execution_contract', arguments: { summary: 'Implement the requested exact change.', root_causes: ['Fixture evidence identifies the target.'], changes: [{ operation, targets: [target], change: 'Apply this exact operation.', expected_outcome: 'The target has the requested result.' }], validations: [{ kind: 'finite_command', command: 'npm test', expected_outcome: 'Assertions pass.' }] } }); },
    async readMetadata() { const call = { id: 'metadata-read', name: 'read_file', arguments: { path: 'config/version.txt' } }; live.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }); return execute(call); },
    final(text) { const cmd = command('request_model', { mode: 'execute' }); append({ type: 'command.scheduled', run, command: cmd }); append({ type: 'provider.responded', run, idempotencyKey: cmd.idempotencyKey, result: { visibleText: text, toolCalls: [], diagnostics: [] } }); },
    restore() { for (const [name, [object, value]] of originals) object[name] = value; },
  };
}

for (const retry of [false, true]) test(`the provider can report a validated change without demanding another action (retry ${retry})`, async () => {
  const f = fixture({ acceptanceCriteria: ['The controller passes the test suite'] });
  try {
    const receipt = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(receipt.status, 'succeeded');
    const run = f.run;
    f.append({ type: 'phase.changed', run, phase: 'validating', reason: 'check the new controller' });
    f.action({ name: 'run_command', arguments: { command: 'npm test', cwd: '.', description: 'Verify the new controller' } });
    const checkRequest = await f.request();
    assert.equal(checkRequest.toolCalls[0]?.name, 'run_command', JSON.stringify({ checkRequest, offers: f.offers.at(-1) }));
    const [command] = runtime.decideNextCommands(f.aggregate());
    assert.equal(command.kind, 'execute_validation');
    f.append({ type: 'command.scheduled', run, command });
    const authority = command.payload.validationAuthority;
    f.append({ type: 'validation.completed', run, idempotencyKey: command.idempotencyKey,
      ...runtime.deriveRuntimeV2ValidationBoundary(f.aggregate(), authority.targetPaths), authority, passed: true,
      evidence: [{ kind: 'validation', id: 'test-output', target: 'npm test', version: 'ok' }],
      presentation: { toolName: 'run_command', target: 'npm test', message: 'Tests passed' } });
    const text = 'Created the controller and verified it with npm test.';
    f.action(text);
    if (retry) {
      f.state.config.local.provider = 'omlx';
      const complete = streaming.streamChatCompletion;
      streaming.streamChatCompletion = async () => {
        streaming.streamChatCompletion = complete;
        return { content: '', reasoningContent: 'private', clientStopReason: 'reasoning_only_timeout', toolCalls: [] };
      };
    }
    const result = await f.request();
    assert.equal(result.visibleText, text);
    if (retry) {
      const retryWire = JSON.stringify(f.wires.at(-1));
      assert.match(retryWire, /reasoning_only_timeout/);
      assert.doesNotMatch(retryWire, /Submit the next required structured|without prose preamble/);
    }
    assert.deepEqual(result.diagnostics, []);
    assert.equal(f.live.latestVisibleText, text);
    assert.match(f.wires.at(-1).at(-1).content, /report the result/);
    assert.doesNotMatch(JSON.stringify(f.live.messages), /non_actionable_response|not accepted it as completion/);
    assert.ok(f.offers.at(-1).names.includes('run_command'));
    assert.notEqual(f.offers.at(-1).choice, 'required');
    assert.equal(runtime.latestRuntimeV2ProviderConclusionText(f.aggregate()), text);
  } finally { f.restore(); }
});

test('a missing file does not trigger the Chinese executable checklist prompt', async () => {
  const f = fixture({ strategy: 'execute', objective: '检查控制器，调整版本显示并验证。' });
  f.ports.context.phaseLanguage = 'zh';
  try {
    f.action({ name: 'read_file', arguments: { path: 'src/unknown.ts' } });
    const miss = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(miss.status, 'failed');
    assert.match(f.wires.at(-1).at(-1).content, /做必要的简短调查再列清单/);
    f.action({ name: 'read_file', arguments: { path: 'src/existing-controller.ts' } });
    await f.execute((await f.request()).toolCalls[0]);
    assert.doesNotMatch(f.wires.at(-1).at(-1).content, /首次行动|多步骤工作在范围明确后/);
    f.action('已确认控制器版本。');
    await f.request();
    assert.match(f.wires.at(-1).at(-1).content, /只填已确认的目标与必要依赖/);
  } finally { f.restore(); }
});

for (const strategy of ['analyze', 'execute']) test(`${strategy} investigates uncertain scope before prompting once for actionable work`, async () => {
  const f = fixture({ strategy, objective: 'Review the controller and inspect its version.' });
  try {
    f.action({ name: 'read_file', arguments: { path: 'src/existing-controller.ts' } });
    await f.execute((await f.request()).toolCalls[0]);
    assert.match(f.wires.at(-1).at(-1).content, /investigate briefly before making a checklist/);
    assert.doesNotMatch(f.wires.at(-1).at(-1).content, /alongside the first substantive action/);
    f.action({ name: 'read_file', arguments: { path: 'config/version.txt' } });
    await f.execute((await f.request()).toolCalls[0]);
    assert.match(f.wires.at(-1).at(-1).content, /Once scope is clear.*update_tasks.*confirmed targets/);
    f.action('Reviewed the controller and its version.');
    await f.request();
    assert.doesNotMatch(f.wires.at(-1).at(-1).content, /Once scope is clear.*update_tasks/);
    assert.deepEqual(f.writes, []);
  } finally { f.restore(); }
});

for (const strategy of ['analyze', 'execute']) test(`${strategy} can share a checklist with its first read without creating evidence or repeated reminders`, async () => {
  const f = fixture({ strategy, objective: 'Review the controller and inspect its version.' });
  const tasks = [{ title: 'Review controller', status: 'in_progress' }, { title: 'Inspect version', status: 'pending' }];
  try {
    f.action([{ name: 'update_tasks', arguments: { tasks } }, { name: 'read_file', arguments: { path: 'src/existing-controller.ts' } }]);
    const response = await f.request();
    assert.ok(f.offers.at(-1).names.includes('update_tasks'));
    assert.match(f.wires.at(-1).at(-1).content, /Handle simple work directly/);
    assert.deepEqual(response.toolCalls.map(call => call.name), ['update_tasks', 'read_file']);
    const receipt = await f.execute(response.toolCalls[0]);
    assert.equal(receipt.status, 'succeeded');
    assert.deepEqual(receipt.evidence, []);
    assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(f.aggregate()).map(task => task.title), tasks.map(task => task.title));
    const read = await f.execute(response.toolCalls[1]);
    assert.equal(read.evidence[0]?.kind, 'source');
    f.action('The controller exports a constant.');
    await f.request();
    assert.doesNotMatch(f.wires.at(-1).at(-1).content, /Once scope is clear.*update_tasks/);
    assert.match(f.wires.at(-1).at(-1).content, /turn_tasks_v1/);
    if (strategy === 'analyze') assert.doesNotMatch(f.wires.at(-1).at(-1).content, /Finish outstanding changes/);
    assert.deepEqual(f.writes, []);
  } finally { f.restore(); }
});

test('Analyze checklist updates alone do not renew the semantic recovery window', async () => {
  const { deriveReadOnlyRecoveryWindow } = loadTs(path.join(root, 'src/lib/runtime/readOnlyProgress.ts'));
  const f = fixture({ strategy: 'analyze', objective: 'Review the controller and inspect its version.' });
  try {
    for (const status of ['pending', 'in_progress']) {
      f.action({ name: 'update_tasks', arguments: { tasks: [{ title: 'Review controller', status }] } });
      const receipt = await f.execute((await f.request()).toolCalls[0]);
      assert.equal(receipt.status, 'succeeded');
    }
    assert.equal(deriveReadOnlyRecoveryWindow(f.aggregate())?.pressure.occurrence, 2);
    assert.deepEqual(f.aggregate().evidence, []);
  } finally { f.restore(); }
});

test('Analyze routes original file intent to native navigation, then records only the requested symbol bytes as evidence', async () => {
  const path = 'src/existing-controller.ts';
  const content = 'export const value = 1;\n';
  const version = runtime.runtimeV2EvidenceVersion(content);
  const native = [];
  const f = fixture({ strategy: 'analyze', objective: `Inspect ${path}.`, sourceNavigation(args) {
    native.push(args);
    return args.autoOutline ? {
      kind: 'navigation', path, contentVersion: version, totalLines: 801, reason: 'large_file', truncated: false,
      symbols: [{ name: 'value', qualifiedName: 'value', selector: 'value@801:1', signature: 'const value', startLine: 801, endLine: 801 }],
    } : {
      kind: 'source', window: { path, content, contentVersion: version, startLine: 801, endLine: 801,
        totalLines: 801, totalChars: 10000, returnedChars: content.length, truncated: true },
    };
  } });
  try {
    f.action({ name: 'read_file', arguments: { path } });
    const overview = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(JSON.parse(overview.modelContent).type, 'workspace.source_navigation');
    assert.deepEqual(overview.evidence, []);
    assert.equal(native[0].autoOutline, true);
    assert.equal(native[0].maxChars, 24_000);

    f.action({ name: 'read_file', arguments: { path, symbol: 'value@801:1', expected_version: version } });
    const slice = await f.execute((await f.request()).toolCalls[0]);
    assert.match(slice.modelContent, /returnedLines: 801-801/);
    assert.equal(slice.evidence[0]?.version, version);
    assert.equal(native[1].symbol, 'value@801:1');
    assert.equal(native[1].expectedVersion, version);

    f.action({ name: 'read_file', arguments: { path, start_line: 1, end_line: 1 } });
    const explicit = (await f.request()).toolCalls[0];
    assert.equal(explicit.arguments.start_line, 1);
    const initialLines = await f.execute(explicit);
    assert.match(initialLines.modelContent, /returnedLines: 1-1/);
    assert.equal(native.length, 2);

    const replayCall = { id: 'cached-outline', name: 'read_file', arguments: { path } };
    f.live.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: replayCall.id, type: 'function',
      function: { name: replayCall.name, arguments: JSON.stringify(replayCall.arguments) } }] });
    f.live.coveredReadToolResults.set(replayCall.id, formatSourceNavigationForModel({
      type: 'workspace.source_navigation', path, reason: 'large_file', contentVersion: version,
      symbols: Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, qualifiedName: `f${i}`,
        signature: `function f${i}()`, startLine: i * 20 + 1, endLine: i * 20 + 2 })),
    }, 8_000));
    f.live.parallelReadCountByToolCallId.set(replayCall.id, 24);
    const replay = await f.execute(replayCall);
    assert.equal(replay.receiptOrigin, 'replayed');
    assert.equal(JSON.parse(replay.modelContent).truncated, true);
    assert.ok(replay.modelContent.length <= 1_000);
    assert.deepEqual(replay.evidence, []);
    assert.equal(native.length, 2);
    await f.request();
    assert.match(f.wires.at(-1).at(-1).content, /last read reused a cached result/i);
    assert.doesNotMatch(f.wires.at(-2).at(-1).content, /last read reused/i);
  } finally {
    f.restore();
  }
});

test('real Execute request describes authorized new creation consistently with real ToolPort policy despite unrelated visible metadata', async () => {
  const f = fixture();
  try {
    await f.readMetadata(); const response = await f.request();
    assert.equal(response.toolCalls[0].name, 'write_file');
    const receipt = await f.execute(response.toolCalls[0]);
    assert.equal(receipt.status, 'succeeded', receipt.presentation?.message);
    assert.deepEqual(f.writes, ['src/new-controller.ts']);
    assert.equal(f.files.get('src/new-controller.ts'), 'export const started = true;\n', 'the provider and file port preserve the final newline');
    assert.equal(f.files.get('config/version.txt'), 'version: 1\n');
    assert.ok(receipt.evidence.some(e => e.kind === 'mutation'));
    const tail = f.wires.at(-1).at(-1).content;
    assert.doesNotMatch(tail, /Use only that visible source for a mutation or validation/);
    assert.match(tail, /New files.*do not require.*existing.*source/i);
    assert.match(tail, /requested workspace change is still pending/i);
    assert.doesNotMatch(tail, /eligibleEditors|last read reused|command or external-operation task/i);
    assert.match(tail, /enough evidence.*implement.*verify/i);
    await f.request();
    assert.doesNotMatch(f.wires.at(-1).at(-1).content, /requested workspace change is still pending/i);
    assert.match(tail, /existing.*file.*exact.*source/i);
    const base = f.wires.at(-1).find(message => message.role === 'system' && message.content.startsWith('[MAIN RUNTIME V2]')).content;
    assert.doesNotMatch(base, /A final answer must state confirmed cause/);
    assert.match(base, /Report the actual result/);
    assert.match(base, /what success looks like.*Choose the steps.*Preserve interfaces and behavior.*actual usage/i);
    f.final('Created src/new-controller.ts; verification remains pending.');
    assert.equal(outcome.runtimeV2ExecuteTerminalDecision({ aggregate: f.aggregate(), signal: new AbortController().signal }), null, 'a file mutation still carries real validation debt');
  } finally { f.restore(); }
});

test('provider file batches execute in order, recheck existing files and preserve truthful receipts', async () => {
  const existing = 'src/existing-controller.ts';
  for (const kind of ['create', 'modify', 'unread', 'concurrent', 'same-target', 'mixed']) {
    const f = fixture({ objective: 'Create the modules, update the controller and verify their behavior.' });
    try {
      const blocked = ['unread', 'concurrent'].includes(kind);
      const deferred = kind === 'same-target';
      if (kind !== 'unread') await f.readTarget(existing);
      const second = kind === 'create' ? 'src/b.ts' : kind === 'same-target' ? 'src/a.ts' : existing;
      const names = ['src/a.ts', second, 'src/c.ts'];
      const edits = names.map((path, i) => ({ name: 'write_file', arguments: { path, content: 'export const ok = ' + i + ';' } }));
      if (kind === 'mixed') edits[1] = { name: 'replace_in_file',
        arguments: { path: existing, search_text: 'export const value = 1;', replace_text: 'export const value = 2;' } };
      f.action(edits);
      const response = await f.request();
      assert.deepEqual(response.toolCalls.map(call => call.arguments.path), deferred ? names.slice(0, 1) : names, kind);
      assert.deepEqual((response.actionReceipts || []).map(r => r.reasonCode),
        deferred ? ['provider_batch_deferred', 'provider_batch_deferred'] : []);
      const receipts = [];
      for (const [index, call] of response.toolCalls.entries()) {
        if (index === 1 && kind === 'concurrent') f.files.set(existing, 'export const newer = true;');
        receipts.push(await f.execute(call));
      }
      assert.deepEqual(f.aggregate().pendingToolCalls, []);
      assert.deepEqual(f.writes, blocked || deferred ? names.slice(0, 1) : names, kind);
      if (blocked) {
        assert.equal(receipts[1].failureReasonCode, kind === 'unread' ? 'mutation_source_lease_missing' : 'mutation_target_lease_mismatch', kind);
        assert.equal(receipts[2].failureReasonCode, 'provider_batch_predecessor_failed', kind);
        assert.equal(f.files.get(existing), kind === 'concurrent' ? 'export const newer = true;' : 'export const value = 1;\n');
        assert.equal(f.files.get(names[0]), edits[0].arguments.content);
      } else {
        assert.ok(receipts.every(item => item.status === 'succeeded' && item.evidence.some(e => e.kind === 'mutation')));
      }
    } finally { f.restore(); }
  }
});

test('a context-only patch explains the invalid patch before asking for source again', async () => {
  const f = fixture({ objective: 'Repair the controller.' });
  const target = 'src/existing-controller.ts';
  try {
    await f.readTarget(target);
    const patch = ['*** Begin Patch', '*** Update File: ' + target, '@@', ' export const value = 1;', '*** End Patch'].join('\n');
    f.action({ name: 'apply_patch', arguments: { patch } });
    const receipt = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(receipt.status, 'blocked');
    assert.match(receipt.modelContent, /Update File has no changes/);
    assert.doesNotMatch(receipt.modelContent, /SOURCE.*VISIBLE|read_file/i);
    assert.deepEqual(f.writes, []);
  } finally { f.restore(); }
});

test('an exact existing post-image is an observation and leaves independent writes runnable', async () => {
  const target = 'src/existing-controller.ts';
  for (const alone of [true, false]) {
    const f = fixture({ objective: 'Write the controller and the independent modules.' });
    try {
      const content = f.files.get(target);
      const existing = { name: 'write_file', arguments: { path: target, content } };
      const create = path => ({ name: 'write_file', arguments: { path, content: 'export const ready = true;' } });
      f.action(alone ? existing : [create('src/a.ts'), existing, create('src/b.ts')]);
      const receipts = [];
      for (const call of (await f.request()).toolCalls) receipts.push(await f.execute(call));
      const observed = receipts[alone ? 0 : 1];
      assert.equal(observed.status, 'succeeded', observed.modelContent);
      assert.equal(observed.effectKind, 'observation');
      assert.equal(JSON.parse(observed.modelContent).noOp, true);
      assert.deepEqual(observed.evidence, []);
      assert.equal(observed.observedAbsentDeleteTarget, undefined);
      assert.equal(buildToolResultPresentation({ toolName: 'write_file', message: observed.modelContent }).statusLabel, '内容一致');
      assert.equal(f.files.get(target), content);
      assert.deepEqual(f.writes, alone ? [] : ['src/a.ts', 'src/b.ts']);
      assert.equal(runtime.runtimeV2WorkspaceChangeReceipts(f.aggregate()).length, f.writes.length);
      assert.ok(receipts.every(r => r.status === 'succeeded'));
      if (alone) {
        f.final('All requested modules were written.');
        assert.notEqual(outcome.runtimeV2ExecuteTerminalDecision({ aggregate: f.aggregate(), signal: new AbortController().signal })?.resultKind, 'success');
      }
    } finally { f.restore(); }
  }
});

test('a skipped completed edit keeps its receipt alongside a new edit and a genuinely deferred tail', async () => {
  const f = fixture({ objective: 'Create two modules and check them.' });
  try {
    const write = (path, content) => ({ name: 'write_file', arguments: { path, content } });
    const prior = write('src/a.ts', 'export const a = 1;');
    const fresh = write('src/b.ts', 'export const b = 1;');
    const tail = write('src/b.ts', 'export const b = 2;');
    f.action(prior);
    assert.equal((await f.execute((await f.request()).toolCalls[0])).status, 'succeeded');
    f.action([fresh, prior, tail]);
    const response = await f.request();
    assert.deepEqual(response.toolCalls.map(call => call.arguments.path), ['src/b.ts']);
    const [done, later] = response.actionReceipts;
    assert.equal(done.reasonCode, 'already_completed');
    assert.match(done.feedback, /src\/a\.ts.*committed result/is);
    assert.doesNotMatch(done.feedback, /submit any remaining change|export const/);
    assert.equal(later.reasonCode, 'provider_batch_deferred');
    assert.equal(later.status, 'not_executed');
    assert.deepEqual(f.writes, ['src/a.ts']);
    assert.equal((await f.execute(response.toolCalls[0])).status, 'succeeded');
    assert.deepEqual(f.writes, ['src/a.ts', 'src/b.ts']);
    assert.equal(f.files.get('src/b.ts'), 'export const b = 1;');
  } finally { f.restore(); }
});

test('a later decision can use the returned post-image without silently reusing an old version in the same batch', async () => {
  const f = fixture({ objective: 'Update two independent values in the current module.' });
  const target = 'src/existing-controller.ts';
  try {
    const literal = '"$$ $& $\' $`"';
    const change = (search_text, replace_text) => ({ name: 'replace_in_file', arguments: { path: target, search_text, replace_text } });
    const second = change('const value', 'const label');
    await f.readTarget(target);
    f.action([change('= 1;', '= ' + literal + ';'), second]);
    const response = await f.request();
    assert.equal(response.toolCalls.length, 1);
    assert.equal(response.actionReceipts[0].reasonCode, 'provider_batch_deferred');
    assert.equal(response.actionReceipts[0].status, 'not_executed');
    const first = await f.execute(response.toolCalls[0]);
    assert.equal(first.status, 'succeeded', first.modelContent);
    assert.equal(f.files.get(target), 'export const value = ' + literal + ';\n');
    assert.ok(first.modelContent.includes(literal));
    assert.deepEqual(f.writes, [target]);
    f.action(second);
    const followUp = (await f.request()).toolCalls[0];
    assert.equal(followUp?.name, 'replace_in_file');
    const fresh = await f.execute(followUp);
    assert.equal(fresh.status, 'succeeded', fresh.modelContent);
    assert.equal(f.files.get(target), 'export const label = ' + literal + ';\n');
    assert.deepEqual(f.writes, [target, target]);
  } finally { f.restore(); }
});

test('the existing-file source lease remains mandatory and readonly authority cannot inherit the creation guidance', async () => {
  const f = fixture();
  try {
    await f.readMetadata(); f.action({ name: 'replace_in_file', arguments: { path: 'src/existing-controller.ts', search_text: 'export const value = 1;', replace_text: 'export const value = 2;' } });
    const response = await f.request(); const receipt = await f.execute(response.toolCalls[0]);
    assert.equal(receipt.status, 'blocked'); assert.equal(receipt.failureReasonCode, 'mutation_target_lease_mismatch');
    assert.deepEqual(f.writes, []); assert.equal(f.files.get('src/existing-controller.ts'), 'export const value = 1;\n');
  } finally { f.restore(); }
  const readonly = fixture({ strategy: 'analyze', objective: 'Inspect the current project only.' });
  try {
    await readonly.readMetadata(); const response = await readonly.request();
    assert.equal(response.toolCalls.length, 0, 'a forged write is outside the actual readonly provider surface');
    const receipt = await readonly.execute({ id: 'forged', name: 'write_file', arguments: { path: 'src/new-controller.ts', content: 'no' } });
    assert.equal(receipt.status, 'blocked'); assert.deepEqual(readonly.writes, []);
    assert.doesNotMatch(readonly.wires.at(-1).map(message => message.content).join('\n'), /New files.*do not require.*existing.*source/i);
  } finally { readonly.restore(); }
});

for (const [command, hint] of [
  ["npm test | tail -20", /pipeline_exit_status_ambiguous.*管道/],
  ["python3 check_output.py", /unbounded_command_segment.*python3 check_output\.py.*python3 -c/],
  ["node artifacts/_repro.mjs && node --test pkg/test/a.test.mjs", /unbounded_command_segment.*node artifacts\/_repro\.mjs.*node --test pkg\/test\/a\.test\.mjs/],
]) test(`an observation reports its real shell result and a usable validation alternative for ${command}`, async () => {
  const f = fixture({});
  try {
    await f.execute({ id: 'new', name: 'write_file', arguments: { path: 'src/new-controller.ts', content: 'export {};' } });
    f.append({ type: 'phase.changed', run: f.run, phase: 'validating', reason: 'mutation_committed' });
    f.action({ name: 'run_command', arguments: { command, cwd: '.', description: 'Inspect the test output.' } });
    const receipt = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(receipt.type, 'tool.completed');
    assert.equal(receipt.status, 'succeeded');
    assert.match(receipt.modelContent, /exitCode: 0/);
    assert.match(receipt.modelContent, /shell result only/i);
    assert.match(receipt.modelContent, hint);
    assert.ok(!receipt.evidence.some(item => item.kind === 'validation'));
    assert.equal(f.live.messages.at(-1).content, receipt.modelContent);
  } finally { f.restore(); }
});

test('ordinary command effects use their own approval and result evidence without an unrelated file-source or write obligation', async () => {
  const f = fixture({ objective: 'Run pwd and report the actual current directory.' });
  try {
    await f.readMetadata(); f.action({ name: 'run_command', arguments: { command: 'pwd', cwd: '.', description: 'Report the current directory.' } });
    const response = await f.request(); const receipt = await f.execute(response.toolCalls[0]);
    assert.equal(receipt.status, 'succeeded'); assert.deepEqual(f.shellCalls, ['pwd']); assert.deepEqual(f.writes, []);
    assert.ok(receipt.evidence.every(item => item.kind === 'tool'));
    const tail = f.wires.at(-1).at(-1).content;
    assert.match(tail, /Commands and external operations.*source lease/i);
    assert.doesNotMatch(tail, /requested workspace change is still pending/i);
    assert.match(tail, /command or external-operation task.*complete final report/i);
    f.final('The actual pwd command succeeded and returned /fixture.');
    assert.equal(outcome.runtimeV2ExecuteTerminalDecision({ aggregate: f.aggregate(), signal: new AbortController().signal })?.resultKind, 'success');
  } finally { f.restore(); }
});

test('recovery hints retain exact existing-file leases and validation debt without inventing a path lock', () => {
  const command = { kind: 'request_model', phase: 'acting', payload: { mode: 'execute' } };
  const surface = { hasReadFile: true, hasMutation: true, hasCreateFile: true, hasSpawnSubagent: false, hasWaitSubagents: false, hasMaterializedSourceEvidence: true, sourceOnlyFrontier: true, materializedSourceCoverage: [{ target: 'src/existing.ts', version: 'v1', complete: true, windows: [{ startLine: 1, endLine: 1 }] }], actionWindow: 'closed_recovery' };
  const corrective = instruction.providerModeInstruction(command, '', surface);
  assert.match(corrective, /MAIN checks each file's version/);
  assert.match(corrective, /Safe reads remain available/);
  assert.doesNotMatch(corrective, /observation branch is closed|target.locked/i);
  const validation = instruction.providerModeInstruction({ ...command, phase: 'validating', payload: { mode: 'validate' } }, '', { ...surface, actionWindow: 'validation_handoff' });
  assert.match(validation, /ordinary shell actions remain available but do not replace validation/i);
  assert.match(validation, /latest committed mutation/);
  for (const restricted of [
    { ...surface, actionWindow: null, validationCorrectionActive: true },
    { ...surface, actionWindow: null, executionContractAdvanceRequired: true, executionContractPendingTargets: ['src/existing.ts'] },
  ]) {
    const prompt = instruction.providerModeInstruction({ ...command, phase: 'validating', payload: { mode: 'validate' } }, '', restricted);
    assert.doesNotMatch(prompt, /New files.*do not require.*existing.*source/i);
    assert.match(prompt, restricted.validationCorrectionActive ? /Re-verify after the correction/ : /Verify the latest committed mutation/);
  }
});

test('actual restricted provider tool surfaces do not advertise creation when write_file is absent', async () => {
  const requestModule = loadTs(path.join(root, 'src/store/runtime/executionProviderRequest.ts'));
  const { TOOL_DEFINITIONS } = loadTs(path.join(root, 'src/lib/toolSchemas.ts'));
  for (const toolName of ['run_command', 'replace_in_file']) {
    const f = fixture({ objective: 'Continue only with the currently advertised action.' });
    try {
      await f.readMetadata();
      f.action(toolName === 'run_command'
        ? { name: toolName, arguments: { command: 'pwd', cwd: '.', description: 'Read the current directory.' } }
        : { name: toolName, arguments: { path: 'src/existing-controller.ts', search_text: 'old', replace_text: 'new' } });
      const tools = TOOL_DEFINITIONS.filter(tool => tool.function.name === toolName);
      assert.equal(tools.length, 1);
      await requestModule.requestRuntimeV2ProviderOnce({ live: f.live, ports: f.ports, command: f.command('request_model', { mode: 'execute', effectPressure: runtime.deriveRuntimeV2EffectPressure(f.aggregate()) }), tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      const tail = f.wires.at(-1).at(-1).content;
      assert.match(tail, new RegExp(`exactly 1 tool: ${toolName}`));
      assert.doesNotMatch(tail, /New files.*do not require.*existing.*source/i);
      assert.equal(f.writes.length, 0);
    } finally { f.restore(); }
  }
});

test('ordinary validation keeps authorized second-file creation available while retaining validation debt for the newest mutation', async () => {
  const f = fixture({ objective: 'Create two small modules and validate the complete result.' });
  try {
    await f.readMetadata();
    const first = await f.request();
    f.append({ type: 'phase.changed', run: f.run, phase: 'acting', reason: 'pending_mutation_call' });
    assert.equal((await f.execute(first.toolCalls[0])).status, 'succeeded');
    f.append({ type: 'phase.changed', run: f.run, phase: 'validating', reason: 'mutation_committed' });
    f.action({ name: 'write_file', arguments: { path: 'src/second-module.ts', content: 'export const second = true;\n' } });
    const second = await f.request();
    assert.equal(second.toolCalls[0]?.name, 'write_file', JSON.stringify(second.diagnostics));
    const transition = runtime.decideRuntimeV2ExecutePhaseTransition(f.aggregate(), { isMutationToolName: name => name === 'write_file' });
    assert.deepEqual(transition, { from: 'validating', to: 'acting', reason: 'pending_mutation_call' });
    f.append({ type: 'phase.changed', run: f.run, phase: transition.to, reason: transition.reason });
    assert.equal((await f.execute(second.toolCalls[0])).status, 'succeeded');
    assert.deepEqual(f.writes, ['src/new-controller.ts', 'src/second-module.ts']);
    const tail = f.wires.at(-1).at(-1).content;
    assert.match(tail, /New files.*do not require.*existing.*source/i);
    assert.doesNotMatch(tail, /requested workspace change is still pending/i);
    assert.doesNotMatch(tail, /continue with one exact source-backed mutation/);
    assert.match(tail, /Verify the latest committed mutation/);
    f.final('Both requested modules were created; verification is still pending.');
    assert.equal(outcome.runtimeV2ExecuteTerminalDecision({ aggregate: f.aggregate(), signal: new AbortController().signal }), null);
  } finally { f.restore(); }
});


test('write_file cannot overwrite an unread existing file through an unrelated source or a create contract', async () => {
  const target = 'src/existing-controller.ts';
  for (const withCreateContract of [false, true]) {
    const f = fixture();
    try {
      await f.readMetadata();
      if (withCreateContract) assert.equal((await f.recordContract('create', target)).status, 'succeeded');
      f.action({ name: 'write_file', arguments: { path: target, content: 'export const replaced = true;\n' } });
      const response = await f.request(); const receipt = await f.execute(response.toolCalls[0]);
      assert.notEqual(receipt.status, 'succeeded');
      assert.deepEqual(f.writes, []);
      assert.equal(f.files.get(target), 'export const value = 1;\n');
    } finally { f.restore(); }
  }
});

test('write_file modification uses actual existence and a complete current provider source lease', async () => {
  const target = 'src/existing-controller.ts';
  for (const condition of ['current', 'partial', 'stale', 'create-contract']) {
    const f = fixture();
    try {
      assert.equal((await f.readTarget(target)).status, 'succeeded');
      assert.equal((await f.recordContract(condition === 'create-contract' ? 'create' : 'modify', target)).status, 'succeeded');
      f.action({ name: 'write_file', arguments: { path: target, content: 'export const value = 2;\n' } });
      const response = await f.request();
      if (condition === 'partial') f.live.mutationSourceCoverageByToolCallId.set(response.toolCalls[0].id, f.live.mutationSourceCoverageByToolCallId.get(response.toolCalls[0].id).map(source => ({ ...source, complete: false })));
      if (condition === 'stale') f.files.set(target, 'export const concurrentlyChanged = true;\n');
      const receipt = await f.execute(response.toolCalls[0]);
      if (condition === 'current') {
        assert.equal(receipt.status, 'succeeded', receipt.presentation?.message);
        assert.deepEqual(f.writes, [target]);
        assert.equal(f.files.get(target), response.toolCalls[0].arguments.content, 'the write preserves the accepted provider arguments');
      } else {
        assert.notEqual(receipt.status, 'succeeded', condition);
        assert.deepEqual(f.writes, [], condition);
      }
    } finally { f.restore(); }
  }
});

test('verified patch bytes can be edited again without a redundant read', async () => {
  const f = fixture();
  try {
    const filename = 'src/existing-controller.ts';
    await f.readTarget(filename);
    for (const i of [1, 2]) {
      f.action({ name: 'apply_patch', arguments: {
        patch: ['*** Begin Patch', '*** Update File: ' + filename, '@@',
          '-export const value = ' + i + ';', '+export const value = ' + (i + 1) + ';', '*** End Patch'].join('\n'),
      } });
      const [next] = (await f.request()).toolCalls;
      const receipt = await f.execute(next);
      assert.equal(receipt.status, 'succeeded', receipt.presentation?.message);
      assert.match(receipt.modelContent, /READ_FILE_RESULT/);
    }
    assert.equal(f.files.get(filename), 'export const value = 3;\n');
  } finally { f.restore(); }
});

test('a fragment, stale preview or mismatched path cannot be presented as the written source', () => {
  const { applyRuntimeV2PostWriteSourceReceipt } = loadTs('src/store/runtime/executionMutationRejection.ts');
  const path = 'src/example.txt', body = 'complete file\n';
  const evidence = [{ kind: 'mutation', target: path, version: runtime.runtimeV2EvidenceVersion(body) }];
  const completion = { type: 'tool.completed', status: 'succeeded', effectKind: 'workspace_change', evidence };
  for (const toolName of ['apply_patch', 'replace_in_file']) {
    const receipt = overrides => applyRuntimeV2PostWriteSourceReceipt({
      toolName, completion, diffPreview: { fullFile: true, path, new: body, ...overrides },
      replaceText: body, output: 'success', consoleReceipt: 'success',
    });
    assert.match(receipt({}).modelReceiptText, /READ_FILE_RESULT/);
    for (const preview of [{ fullFile: false }, { new: 'stale' }, { path: 'src/other.txt' }]) {
      assert.doesNotMatch(receipt(preview).modelReceiptText, /READ_FILE_RESULT/);
    }
  }
});

test('a visible, verified full-file write supports the next edit, never a stale overwrite', async () => {
  for (const changed of [false, true]) {
    const f = fixture();
    try {
      const first = await f.execute((await f.request()).toolCalls[0]);
      const path = first.evidence.find(entry => entry.kind === 'mutation').target;
      const old = f.files.get(path);
      f.action({ name: 'write_file', arguments: { path, content: old.replace('true', 'false') } });
      const [next] = (await f.request()).toolCalls;
      const source = f.live.mutationSourceCoverageByToolCallId.get(next.id);
      assert.equal(source.find(entry => entry.target === path)?.complete, true);
      const { materializedRuntimeV2SourceCoverage } = loadTs('src/store/runtime/executionProviderSourceCoverage.ts');
      const { deriveRuntimeV2ProviderEffectFacts } = loadTs('src/store/runtime/executionProviderEffectFacts.ts');
      const replay = runtime.replayRuntimeV2Events(f.aggregate().events);
      const facts = deriveRuntimeV2ProviderEffectFacts(replay);
      const wire = f.wires.at(-1);
      const original = wire.flatMap(message => message.tool_calls || []).find(call => call.function.name === 'write_file');
      assert.deepEqual(materializedRuntimeV2SourceCoverage(wire, '/fixture', facts), source);
      for (const args of [{ path }, { path, content: old.trim() }, { path: 'other.ts', content: old }, { path, content: '' }]) {
        const projected = structuredClone(wire);
        const written = projected.flatMap(message => message.tool_calls || []).find(call => call.id === original.id);
        written.function.arguments = JSON.stringify(args);
        assert.deepEqual(materializedRuntimeV2SourceCoverage(projected, '/fixture', facts), []);
      }
      assert.deepEqual(materializedRuntimeV2SourceCoverage(wire, '/fixture', { ...facts, replayedToolCallIds: new Set([original.id]) }), []);
      assert.deepEqual(materializedRuntimeV2SourceCoverage(wire, '/fixture', { ...facts, invalidatedSourceReadToolCallIds: new Set([original.id]) }), []);
      if (changed) f.files.set(path, 'external edit\n');
      const result = await f.execute(next);
      assert.equal(result.status === 'succeeded', !changed);
      assert.equal(f.files.get(path), changed ? 'external edit\n' : old.replace('true', 'false'));
    } finally { f.restore(); }
  }
});

test('a past refusal inside a new edit batch defers only the unsafe suffix', async () => {
  const f = fixture();
  try {
    const write = path => ({ name: 'write_file', arguments: { path, content: 'private draft\n' } });
    const blocked = write('config/version.txt');
    f.action(blocked);
    const refused = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(refused.status, 'blocked');
    const before = write('docs/first.txt'), later = write('docs/last.txt');
    f.action([before, blocked, later]);
    const result = await f.request();
    assert.deepEqual(result.toolCalls.map(call => call.arguments.path), ['docs/first.txt']);
    assert.deepEqual(result.actionReceipts.map(item => item.status), ['rejected', 'not_executed']);
    assert.doesNotMatch(JSON.stringify(result.actionReceipts), /private draft/);
    assert.equal((await f.execute(result.toolCalls[0])).status, 'succeeded');
    assert.deepEqual(f.writes, ['docs/first.txt']);
    assert.equal(f.files.get('config/version.txt'), 'version: 1\n');
    assert.equal(f.files.has('docs/last.txt'), false);
    assert.equal(runtime.replayRuntimeV2Events(f.aggregate().events).pendingToolCalls.length, 0);
  } finally { f.restore(); }
});

test('a pending batch never transfers deletion approval to another file or a newer version', async () => {
  const targets = ['src/existing-controller.ts', 'config/version.txt'];
  for (const method of ['direct', 'patch', 'stale-patch']) {
    const f = fixture({ objective: 'Remove obsolete files.' });
    try {
      f.state.autoApproveTools = true;
      f.state.autoApproveToolScopes = ['workspace_write'];
      const versions = [];
      for (const target of targets) versions.push((await f.readTarget(target)).evidence[0].version);
      f.action(method === 'direct'
        ? targets.map(path => ({ name: 'delete_workspace_path', arguments: { path } }))
        : { name: 'apply_patch', arguments: { patch: `*** Begin Patch\n*** Delete File: ${targets[0]}\n*** End Patch` } });
      const { toolCalls } = await f.request();
      assert.equal(toolCalls.length, method === 'direct' ? 2 : 1);
      for (const [index, call] of toolCalls.entries()) {
        let settled;
        const completion = f.execute(call).then(value => { settled = value; return value; });
        for (let i = 0; i < 20 && !f.state.pendingReviewResolve && !settled; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.state.activeActionRequest?.risk, 'destructive', settled?.modelContent);
        assert.equal(f.deletions.length, index);
        if (method === 'stale-patch') f.files.set(targets[0], 'updated during review');
        // The review UI consumes the exact request before resolving its promise.
        const resolve = f.state.pendingReviewResolve;
        Object.assign(f.state, { pendingReviewResolve: null, pendingReviewTaskId: null, activeActionRequest: null, pendingToolCall: null });
        resolve({ action: 'accept' });
        const result = await completion;
        if (method === 'stale-patch') {
          assert.notEqual(result.status, 'succeeded');
          assert.equal(f.files.get(targets[0]), 'updated during review');
        } else {
          assert.equal(result.status, 'succeeded', result.modelContent);
          assert.deepEqual(f.deletions[index], { target: targets[index], workspace: '/fixture', expectedVersion: versions[index] });
        }
      }
    } finally { f.restore(); }
  }
});

test('a contracted delete is exposed for its exact target and writes only the reviewed version', async () => {
  const target = 'src/existing-controller.ts';
  for (const change of ['unchanged', 'edited-while-waiting', 'removed-while-waiting']) {
    const f = fixture({ objective: 'Continue the agreed repair.' });
    try {
      f.state.autoApproveTools = true;
      f.state.autoApproveToolScopes = ['shell', 'workspace_write'];
      const source = await f.readTarget(target);
      const expectedVersion = source.evidence[0].version;
      assert.equal((await f.recordContract('delete', target)).status, 'succeeded');
      const definitions = providerToolDefinitionsForCommand(f.ports, f.command('request_model', { mode: 'execute' }));
      const deletionTool = definitions.find((definition) => definition.function.name === 'delete_workspace_path');
      assert.ok(deletionTool);
      assert.equal(deletionTool.function.parameters.properties.path.enum, undefined);
      f.action({ name: 'delete_workspace_path', arguments: { path: target } });
      const call = (await f.request()).toolCalls[0];
      assert.match(f.wires.at(-1).at(-1).content, /Use delete_workspace_path for each pending contracted deletion/);
      let settled;
      const completion = f.execute(call).then((receipt) => { settled = receipt; return receipt; });
      for (let attempt = 0; attempt < 20 && !f.state.pendingReviewResolve && !settled; attempt++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(f.state.activeActionRequest?.risk, 'destructive', settled?.modelContent);
      assert.equal(f.state.activeActionRequest?.target, target);
      assert.deepEqual(f.deletions, []);

      if (change === 'edited-while-waiting') f.files.set(target, 'export const concurrentlyChanged = true;');
      if (change === 'removed-while-waiting') f.files.delete(target);
      f.state.pendingReviewResolve({ action: 'accept' });
      const receipt = await completion;
      assert.deepEqual(f.deletions, [{ target, workspace: '/fixture', expectedVersion }]);
      assert.deepEqual(f.shellCalls, []);
      if (change === 'unchanged') {
        assert.equal(receipt.effectKind, 'workspace_change');
        assert.ok(receipt.evidence.some((item) => item.kind === 'mutation' && item.target === target &&
          item.version === 'deleted' && item.previousVersion === expectedVersion));
        assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(f.aggregate()).committedTargets, [target]);
        f.files.set(target, 'export const recreated = true;');
        assert.equal((await f.readTarget(target)).status, 'succeeded');
        const drifted = deriveRuntimeV2ExecutionContractMutationCoverage(f.aggregate());
        assert.deepEqual(drifted.committedTargets, []);
        assert.deepEqual(drifted.pendingTargets, [target]);
        assert.deepEqual(runtime.runtimeV2DirectExecuteMutationTargets(f.aggregate()), []);
      } else if (change === 'edited-while-waiting') {
        assert.equal(receipt.status, 'failed');
        assert.equal(receipt.failureReasonCode, 'mutation_source_changed');
        assert.equal(f.files.get(target), 'export const concurrentlyChanged = true;');
      } else {
        assert.equal(receipt.effectKind, 'observation');
        assert.equal(receipt.observedAbsentDeleteTarget, target);
        assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(f.aggregate()).satisfiedAbsentTargets, [target]);
      }
    } finally { f.restore(); }
  }
});

test('an exact contracted path already absent settles without approval or mutation after checkpoint replay', async () => {
  const target = 'src/existing-controller.ts';
  const f = fixture({ objective: 'Continue the agreed repair.' });
  try {
    await f.readTarget(target);
    assert.equal((await f.recordContract('delete', target)).status, 'succeeded');
    f.files.delete(target);
    const receipts = [];
    f.ports.logStoreEvent = (name, data) => {
      if (name === 'runtime_v2_tool_execution_completed') receipts.push(data);
    };
    for (const id of ['first-delete', 'repeat-delete']) {
      const receipt = await f.execute({ id, name: 'delete_workspace_path', arguments: { path: target } });
      assert.equal(receipt.observedAbsentDeleteTarget, target);
      assert.equal(receipt.effectKind, 'observation');
      assert.deepEqual(receipt.evidence, []);
      assert.equal(buildToolResultPresentation({ toolName: 'delete_workspace_path', message: receipt.modelContent, language: 'zh' }).statusLabel, '已不存在');
    }
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every(entry => entry.noOp && entry.commandKey && !entry.mutationCommitted && !entry.effectCommitted));
    assert.equal(f.state.pendingReviewResolve, undefined);
    assert.deepEqual(f.deletions, []);
    const restored = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(f.state.runtimeV2Checkpoints.turn))).aggregate;
    const coverage = deriveRuntimeV2ExecutionContractMutationCoverage(restored);
    assert.deepEqual(coverage.satisfiedAbsentTargets, [target]);
    assert.deepEqual(coverage.pendingTargets, []);
    assert.deepEqual(coverage.committedTargets, []);
    f.files.set(target, 'export const restored = true;');
    await f.readTarget(target);
    assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(f.aggregate()).pendingTargets, [target]);
  } finally { f.restore(); }
});

test('all three editors preserve an intervening write and return the same recoverable source conflict', async () => {
  const target = 'src/existing-controller.ts';
  const oldText = 'export const value = 1;', newText = 'export const value = 2;';
  for (const call of [
    { name: 'write_file', arguments: { path: target, content: newText + '\n' } },
    { name: 'replace_in_file', arguments: { path: target, search_text: oldText, replace_text: newText } },
    { name: 'apply_patch', arguments: { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-${oldText}\n+${newText}\n*** End Patch` } },
  ]) for (const when of ['after preflight read', 'at commit']) {
    const f = fixture({ raceOnWrite: when === 'at commit', objective: 'Update the existing controller.' });
    try {
      assert.equal((await f.readTarget(target)).status, 'succeeded');
      f.action(call);
      const response = await f.request();
      const external = when === 'at commit' ? 'changed outside MAIN' : `// external edit\n${oldText}\n`;
      if (when === 'after preflight read') {
        const read = ipc.readFile;
        ipc.readFile = async path => {
          const text = await read(path);
          if (path === target) f.files.set(target, external);
          return text;
        };
      }
      const receipt = await f.execute(response.toolCalls[0]);
      assert.equal(receipt.failureReasonCode, 'mutation_source_changed', `${call.name} ${when}`);
      assert.equal(receipt.failureKind, 'source_mismatch');
      assert.equal(f.files.get(target), external);
      assert.deepEqual(f.writes, []);
      assert.equal(receipt.evidence.some(item => item.kind === 'mutation'), false);
    } finally { f.restore(); }
  }
});

test('write_file requires proved absence and create_new preserves a file appearing after preflight', async () => {
  for (const options of [
    { unreadableTarget: 'src/existing-controller.ts' },
    { unknownProbeTarget: 'src/new-controller.ts' },
    { raceOnCreate: true },
  ]) {
    const f = fixture(options);
    const target = options.unreadableTarget || 'src/new-controller.ts';
    try {
      f.action({ name: 'write_file', arguments: { path: target, content: 'export const value = 2;\n' } });
      const response = await f.request(); const receipt = await f.execute(response.toolCalls[0]);
      assert.notEqual(receipt.status, 'succeeded', JSON.stringify(options));
      assert.deepEqual(f.writes, []);
      if (options.raceOnCreate) assert.equal(f.files.get(target), 'concurrent file');
    } finally { f.restore(); }
  }
});

test('a preserve-only contract keeps tool schemas stable while rejecting forged writes at execution', async () => {
  const f = fixture();
  try {
    await f.readTarget('src/existing-controller.ts');
    assert.equal((await f.recordContract('preserve', 'src/existing-controller.ts')).status, 'succeeded');
    const tools = loadTs(path.join(root, 'src/store/runtime/executionAuthorizationContext.ts')).providerToolDefinitionsForCommand(f.ports, f.command('request_model', { mode: 'execute' }));
    const names = tools.map(item => item.function.name);
    assert.ok(names.includes('read_file') && names.includes('run_command') && names.includes('record_execution_contract'));
    assert.ok(names.includes('write_file') && names.includes('delete_workspace_path'), 'mutation tool definitions stay advertised for KV prefix stability');
    assert.ok(tools.every(item => !Object.values(item.function.parameters.properties || {}).some(property => Array.isArray(property.enum) && property.enum.length === 0)));
    const forged = await f.execute({ id: 'forged-preserve-write', name: 'write_file', arguments: { path: 'src/existing-controller.ts', content: 'forged' } });
    assert.notEqual(forged.status, 'succeeded'); assert.deepEqual(f.writes, []);
  } finally { f.restore(); }
});


test('Plan write_file uses actual create/modify facts and preserves that operation through checkpoint restore', async () => {
  const target = 'src/existing-controller.ts';
  for (const operation of ['create', 'modify']) {
    const f = fixture({ strategy: 'plan', objective: 'Update the reviewed target.' });
    try {
      f.approvePlan(operation, target);
      assert.equal((await f.readTarget(target)).status, 'succeeded');
      f.action({ name: 'write_file', arguments: { path: target, content: 'export const value = 2;' } });
      const response = await f.request();
      assert.equal(response.toolCalls[0]?.name, 'write_file', JSON.stringify(response.diagnostics));
      const receipt = await f.execute(response.toolCalls[0]);
      if (operation === 'create') {
        assert.notEqual(receipt.status, 'succeeded');
        assert.equal(receipt.failureReasonCode, 'approved_plan_write_file_operation_scope');
        assert.deepEqual(f.writes, []);
      } else {
        assert.equal(receipt.status, 'succeeded', receipt.presentation?.message);
        assert.deepEqual(receipt.mutationRequests, [{ target, operation: 'modify' }]);
        const frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(f.aggregate());
        assert.equal(frontier.steps[0].status, 'completed');
        const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: f.aggregate(), revision: 100, updatedAt: 100 });
        const restored = runtime.normalizeRuntimeV2CheckpointMap({ turn: JSON.parse(JSON.stringify(checkpoint)) }).turn;
        assert.ok(restored);
        assert.equal(runtime.deriveRuntimeV2PlanExecutionFrontier(restored.aggregate).steps[0].status, 'completed');
        assert.deepEqual(restored.aggregate.events.find(event => event.type === 'tool.completed' && event.mutationRequests)?.mutationRequests, [{ target, operation: 'modify' }]);
      }
    } finally { f.restore(); }
  }
});

for (const phase of ['acting', 'validating']) test('a missing compiler prerequisite allows one honest partial report on the ' + phase + ' wire', async () => {
  const file = 'Assets/Runtime/Queue.cs';
  const f = fixture({ objective: 'Repair the queue implementation in ' + file });
  try {
    const run = f.run;
    f.append({ type: 'phase.changed', phase: 'acting', run, reason: 'edit authorized' });
    const schedule = command => {
      f.append({ type: 'command.scheduled', command, run });
      return command.idempotencyKey;
    };
    const version = runtime.runtimeV2EvidenceVersion('class Queue {}');
    f.append({ type: 'tool.completed', run, status: 'succeeded', effectKind: 'workspace_change',
      idempotencyKey: schedule(f.command('execute_tool', { toolName: 'write_file', arguments: { path: file } })),
      evidence: [{ kind: 'mutation', id: 'change', target: file, version, previousVersion: 'deleted' }] });
    if (phase === 'validating') f.append({ type: 'phase.changed', phase, run, reason: 'check queue' });
    const compile = runtime.decideNextCommands(f.aggregate(), { checkUnityCompilation: true })[0];
    assert.equal(compile.payload.toolName, 'unity_compile_project');
    f.append({ type: 'tool.completed', run, status: 'failed', effectKind: 'observation', evidence: [],
      idempotencyKey: schedule(compile), failureKind: 'execution_failed', failureReasonCode: 'unity_compilation_unavailable',
      modelContent: JSON.stringify({ status: 'unavailable', kind: 'csharp', source: 'dotnet_roslyn', projectRoot: '.',
        message: 'DOTNET_REFERENCE_UNAVAILABLE: Missing assembly' }) });
    f.append({ type: 'tool.completed', run, status: 'succeeded', effectKind: 'observation', evidence: [],
      idempotencyKey: schedule(f.command('execute_tool', { toolName: 'run_isolated_test', arguments: {} })),
      presentation: { toolName: 'run_isolated_test' }, isolatedTest: { outcome: 'exited_zero', fixtureId: 'check-queue',
        exitCode: 0, sourcesCurrent: true, sources: [{ path: file, version }], cleanup: { verified: true } } });
    f.action('Updated the queue. Local probe exited normally. Check in the Editor once the reference is restored.');
    const result = await f.request();
    const wire = JSON.stringify(f.wires.at(-1));
    assert.match(wire, /report partial results/);
    assert.match(wire, /check-queue/);
    assert.doesNotMatch(wire, /Submit the next required structured|without prose preamble/);
    assert.notEqual(f.offers.at(-1).choice, 'required');
    assert.equal(result.withheldReason, phase === 'acting' ? 'awaiting_execution_evidence' : 'awaiting_verification');
    assert.equal('canReportPartial' in result, false);
    assert.equal(f.live.messages.some(item => String(item.content).includes('non_actionable_response')), false);
    const { runtimeV2ValidationRecoveryDecision } = loadTs(path.join(root, 'src/store/runtime/executionOutcome.ts'));
    const decision = hasProjectValidation => runtimeV2ValidationRecoveryDecision({
      aggregate: f.aggregate(), language: 'en', hasProjectValidation,
    });
    assert.equal(decision(false)?.resultKind, 'partial');
    assert.equal(decision(true), null);
  } finally { f.restore(); }
});

test('an unsupported reasoning toggle preserves the client stop reason and cannot invent a provider token limit', async () => {
  const f = fixture({ objective: 'Inspect the affected file and update the queue.' });
  let attempts = 0;
  try {
    streaming.streamChatCompletion = async () => {
      attempts++;
      return { content: '', finishReason: null, clientStopReason: 'reasoning_only_timeout', toolCalls: [], usage: null };
    };
    await assert.rejects(f.request(), /reasoning_only_timeout/);
    assert.equal(attempts, 1);
    const feedback = f.live.messages.at(-1).content;
    assert.match(feedback, /reasoning_only_timeout/);
    assert.doesNotMatch(feedback, /provider output limit/i);
  } finally { f.restore(); }
});

test('initial scratch-only checks and targeted retries survive real schema validation and a bounded batch result', async () => {
  const f = fixture({ objective: 'Repair the queue and check the design with a temporary probe.' });
  const name = 'run_isolated_test';
  const previous = { isolatedTestPreflight: ipc.isolatedTestPreflight, runIsolatedTest: ipc.runIsolatedTest };
  try {
    f.ports.context.runtimeContextBudget.readWindowChars = 1600;
    f.state.autoApproveTools = true;
    f.state.autoApproveToolScopes = ['shell'];
    const packets = [];
    ipc.isolatedTestPreflight = async (_, request) => ({
      command: request.command, decision: 'ask', segmentDecisions: [], requiresApproval: true, requestDigest: runtime.runtimeV2EvidenceVersion(request),
    });
    ipc.runIsolatedTest = async (_, request, approval) => {
      packets.push(request);
      const success = packets.length === 2;
      return { requestDigest: approval.requestDigest, success, exitCode: success ? 0 : 1, timedOut: false, canceled: false,
        stdout: success ? '1\n' : 'probe.cs(1,1): error CS0103: unknown\n' + 'x'.repeat(4000), stderr: 'workload warning',
        sources: request.sources, stdoutTruncated: false, stderrTruncated: false, sourcesCurrent: true, cleanup: { verified: true } };
    };
    const common = { description: 'Check the fixture', command: 'dotnet run' };
    f.action({ name, arguments: { ...common, files: [{ path: 'probe.cs', content: 'Log(1);' }], expected_stdout: '1\n' } });
    const action = await f.request();
    assert.equal(action.toolCalls[0]?.name, name, JSON.stringify(action.diagnostics));
    f.live.parallelReadCountByToolCallId.set(action.toolCalls[0].id, 2);
    const receipt = await f.execute(action.toolCalls[0]);
    assert.equal(receipt.isolatedTest?.outcome, 'process_failed', JSON.stringify(receipt.presentation)?.slice(0, 150));
    const bounded = receipt.modelContent.split('\n').slice(1).join('\n');
    assert.ok(bounded.length <= 800);
    const window = JSON.parse(bounded);
    assert.equal(window.truncated, true);
    const header = JSON.parse(window.content.split('\n')[0]);
    assert.equal(header.test_id, receipt.isolatedTest.fixtureId);
    assert.equal(header.diagnostic.origin, 'temporary');
    assert.equal(header.cleanup_verified, true);
    assert.deepEqual(header.sources, []);
    f.action({ name, arguments: { ...common, retry_from: header.test_id,
      edits: [{ path: 'probe.cs', search_text: 'Log', replace_text: 'Console.WriteLine' }] } });
    const retry = await f.request();
    assert.ok(JSON.stringify(f.wires.at(-1)).includes(header.test_id));
    assert.equal(retry.toolCalls[0]?.name, name, JSON.stringify(retry.diagnostics));
    const fixed = await f.execute(retry.toolCalls[0]);
    assert.equal(fixed.isolatedTest?.outcome, 'output_matched');
    assert.deepEqual(packets[1].files, [{ path: 'probe.cs', content: 'Console.WriteLine(1);' }]);
    f.action({ name, arguments: { ...common, retry_from: fixed.isolatedTest.fixtureId,
      edits: [{ path: 'probe.cs', search_text: 'o', replace_text: 'x' }] } });
    const invalid = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(invalid.status, 'blocked');
    assert.equal(invalid.failureKind, 'protocol_invalid');
    assert.equal(invalid.failureReasonCode, 'isolated_test_invalid_input');
    assert.match(invalid.modelContent, /TOOL_NOT_EXECUTED: Match one exact block/);
    assert.equal(invalid.isolatedTest, undefined);
    assert.equal(packets.length, 2);
    const { capsuleToolResultStatus } = loadTs(path.join(root, 'src/lib/capsuleModelFeedback.ts'));
    assert.match(capsuleToolResultStatus(f.aggregate(), 'zh'), /输入.*测试未执行/);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.deletions, []);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.aggregate()), false);
  } finally {
    Object.assign(ipc, previous);
    f.restore();
  }
});

test('acting phase reports Shell result only for piped validators after edits, and ignores non-validators', async () => {
  const f = fixture({});
  try {
    await f.execute({ id: 'new', name: 'write_file', arguments: { path: 'src/app.ts', content: 'export const ok = true;\n' } });
    f.append({ type: 'phase.changed', run: f.run, phase: 'acting', reason: 'pending_mutation_call' });
    assert.equal(f.aggregate().phase, 'acting');
    f.action({ name: 'run_command', arguments: { command: 'cargo check 2>&1 | tail -20', cwd: '.', description: 'Check Rust build.' } });
    const pipedValidator = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(pipedValidator.status, 'succeeded');
    assert.match(pipedValidator.modelContent, /Shell result only \(pipeline_exit_status_ambiguous\)/);
    f.action({ name: 'run_command', arguments: { command: 'ls -la | head -20', cwd: '.', description: 'List files.' } });
    const ordinaryShell = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(ordinaryShell.status, 'succeeded');
    assert.doesNotMatch(ordinaryShell.modelContent, /Shell result only/);
  } finally {
    f.restore();
  }
});

test('isolated test output_mismatch reports exact stdout diff and inherited retry expectation', async () => {
  const f = fixture({ objective: 'Check stdout mismatch details.' });
  const previous = { isolatedTestPreflight: ipc.isolatedTestPreflight, runIsolatedTest: ipc.runIsolatedTest };
  try {
    f.state.autoApproveTools = true;
    f.state.autoApproveToolScopes = ['shell'];
    const name = 'run_isolated_test';
    ipc.isolatedTestPreflight = async (_workspace, request) => ({
      command: request.command, decision: 'ask', segmentDecisions: [], requiresApproval: true,
      requestDigest: runtime.runtimeV2EvidenceVersion(request),
    });
    ipc.runIsolatedTest = async (_workspace, request, approval) => ({
      requestDigest: approval.requestDigest, success: true, exitCode: 0, timedOut: false, canceled: false,
      stdout: 'ALL_OK\n', stderr: '',
      sources: request.sources, stdoutTruncated: false, stderrTruncated: false, sourcesCurrent: true, cleanup: { verified: true },
    });
    f.action({ name, arguments: { description: 'Run check', command: 'python3 check.py',
      files: [{ path: 'check.py', content: 'print("ALL_OK")' }], expected_stdout: 'ALL_OK' } });
    const first = await f.execute((await f.request()).toolCalls[0]);
    assert.equal(first.isolatedTest?.outcome, 'output_mismatch');
    const firstHeader = JSON.parse(first.modelContent.split('\n')[1]);
    assert.deepEqual(firstHeader.output_mismatch, {
      expected_stdout: 'ALL_OK',
      actual_stdout: 'ALL_OK\n',
      trailing_newline_only: true,
      inherited_from_retry: false,
    });
    assert.match(first.modelContent, /trailing newline/);
    f.action({ name, arguments: { description: 'Retry check', command: 'python3 check.py',
      retry_from: first.isolatedTest.fixtureId } });
    const second = await f.execute((await f.request()).toolCalls[0]);
    const secondHeader = JSON.parse(second.modelContent.split('\n')[1]);
    assert.equal(secondHeader.output_mismatch.inherited_from_retry, true);
    assert.match(second.modelContent, /inherited from retry_from/);
  } finally {
    Object.assign(ipc, previous);
    f.restore();
  }
});

test('validating phase suppresses Shell result only noise for read-only probes, failed scripts, and repeated non-validators', async () => {
  const f = fixture({});
  try {
    await f.execute({ id: 'new', name: 'write_file', arguments: { path: 'src/spec.json', content: '{}' } });
    f.append({ type: 'phase.changed', run: f.run, phase: 'validating', reason: 'mutation_committed' });

    // Read-only probe in validating phase emits no boilerplate.
    f.action({ name: 'run_command', arguments: { command: 'ls -la', cwd: '.', description: 'List files.' } });
    const lsOut = await f.execute((await f.request()).toolCalls[0]);
    assert.doesNotMatch(lsOut.modelContent, /Shell result only/);

    // Failed non-validator script emits no validation boilerplate.
    const prevRun = f.runShell;
    f.action({ name: 'run_command', arguments: { command: 'python3 asset_tool.py', cwd: '.', description: 'Run asset tool.' } });
    const cmdEvidence = loadTs('src/store/runtime/executionCommandEvidence.ts');
    const ports = { context: { turnId: 'turn' }, get: () => ({ runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate: f.aggregate(), revision: f.aggregate().nextSequence, updatedAt: 10 }) } }) };
    const failedFeedback = cmdEvidence.commandFeedback(
      ports,
      { kind: 'execute_tool', phase: 'validating', payload: { toolName: 'run_command', arguments: { command: 'python3 asset_tool.py' } } },
      { type: 'tool.completed', status: 'failed', failureReasonCode: 'command_exit_nonzero', evidence: [] },
      { exitCode: 4, stderr: 'boom' },
    );
    assert.equal(failedFeedback, '');

    // First succeeded non-validator script emits once; second in same boundary is deduplicated.
    f.action({ name: 'run_command', arguments: { command: 'python3 asset_tool_a.py', cwd: '.', description: 'First asset script.' } });
    const firstOk = await f.execute((await f.request()).toolCalls[0]);
    assert.match(firstOk.modelContent, /Shell result only \(unbounded_command_segment\)/);

    f.action({ name: 'run_command', arguments: { command: 'python3 asset_tool_b.py', cwd: '.', description: 'Second asset script.' } });
    const secondOk = await f.execute((await f.request()).toolCalls[0]);
    assert.doesNotMatch(secondOk.modelContent, /Shell result only/);

    // Explicit criterion_ids still surfaces feedback even after deduplication.
    const linkedFeedback = cmdEvidence.commandFeedback(
      ports,
      { kind: 'execute_tool', phase: 'validating', payload: { toolName: 'run_command', arguments: { command: 'python3 asset_tool_c.py', criterion_ids: ['direct-outcome-1'] } } },
      { type: 'tool.completed', status: 'succeeded', evidence: [] },
      { exitCode: 0, stdout: 'ok' },
    );
    assert.match(linkedFeedback, /Shell result only \(unbounded_command_segment\)/);
    void prevRun;
  } finally {
    f.restore();
  }
});
