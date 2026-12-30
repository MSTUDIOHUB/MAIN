import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const port = name => load("src/store/runtimeV2/" + name + ".ts");
const rt = load("src/lib/runtime-v2/index.ts");
const { applyRuntimeV2CommandFailure } = load("src/lib/runtime-v2/controllerRecovery.ts");
const { reasoningRepetitionScope, claimReasoningRecovery } = port("executionReasoningRepetition");
const { createReasoningRepetitionGuard } = load("src/lib/reasoningRepetition.ts");
const turn = { turnId: "turn", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "request", workspaceKey: "/fixture" };
const run = { turnId: turn.turnId, sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, runId: "run", parentRunId: null, attemptId: "a" };
const repeated = { finishReason: null, clientStopReason: "reasoning_repetition", reasoningRepetition: "within_request",
  content: "", toolCalls: [], streamDiagnostics: {reasoningChars: 2407} };
const timedOut = {finishReason:null, clientStopReason:"reasoning_only_timeout", content:"", toolCalls:[]};
const read = { content:"", finishReason:"tool_calls", toolCalls:[{ id:"r", name:"read_file", arguments:{path:"a.ts"} }] };
const tools = [{type:"function",function:{name:"read_file",description:"Read", parameters:{type:"object",properties:{}}}}];

function fixture(t, results, provider = "OMLX", active = 1) {
  const calls = [], events = [];
  let state = null, serial = 0, elapsed = 0;
  const live = port("executionTypes").createRuntimeV2LiveExecutionState();
  const config = {activeProfile:"local", local:{provider, endpoint:"http://fixture.invalid/v1", model:"fixture",
    toolProtocol:"native", reasoningMode:"on", reasoningEffort:"xhigh"}, allowReasoningEffortFallback:true};
  function append(type, fields = {}) {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, {schemaVersion:rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence, run,
      eventId:"e-"+sequence, at:1000+sequence+elapsed, ...fields});
    assert.equal(state.events.at(-1)?.sequence, sequence, type);
  }
  append("turn.admitted", {turn, strategy:"execute", objective:"Repair the source", constraints:[],
    acceptanceCriteria:[], completionRequirement:{kind:"workspace_change"}});
  append("run.started", {phase:"observing"});
  live.messages.push({role:"user",content:"Repair the source."});
  const signal = new AbortController().signal;
  const ports = {live, context:{turnId:turn.turnId, runSessionKey:turn.sessionKey, runWorkspace:turn.workspaceKey,
    phaseLanguage:"en", runtimeRunIntent:"execute"},
    get:()=>({config, agentMessages:[], conversationTurns:[], runtimeV2Checkpoints:{turn:
      rt.createRuntimeV2Checkpoint({aggregate:state, revision:state.nextSequence, updatedAt:state.updatedAt})}}),
    now:Date.now, nextId:name=>name+"-"+(++serial), logStoreEvent:(event,data)=>events.push({event,data})};
  const lanes = load("src/lib/modelLaneCoordinator.ts");
  t.mock.method(lanes,"acquireModelLane",async()=>({markFirstToken(){},reportFailure(){},release(){},setPressureHandler(){}}));
  t.mock.method(lanes,"getModelLaneActiveRequestCount",()=>active);
  t.mock.method(load("src/lib/streaming.ts"),"streamChatCompletion",async (messages,settings,callbacks,abort,surface,limit,options)=>{
    abort.throwIfAborted();
    callbacks.onRequestDispatched?.();
    calls.push({messages,settings,surface,limit,options});
    const result = results.shift();
    assert.ok(result, "no further request can be made in the same recovery");
    return typeof result === "function" ? result(options) : result;
  });
  function schedule() {
    const command = {kind:"request_model", run, phase:state.phase, idempotencyKey:"q-"+state.nextSequence, payload:{mode:"execute"}};
    append("command.scheduled", {command});
    return command;
  }
  const parent = command => port("executionProviderRequest").requestRuntimeV2ProviderOnce({
    live,ports,command,signal,tools,textEnvelope:false,toolChoice:null,
  });
  const job = {id:"reader",run:{...run,runId:"reader",parentRunId:run.runId},parentRunId:run.runId,
    taskKind:"explore",accessMode:"read",objective:"Check exports",allowedPaths:["a.ts"],status:"running"};
  return {live,ports,get state(){return state;},config,signal,append,schedule,parent,job,calls,events,
    advance(ms){elapsed+=ms;}};
}

test("a busy lane keeps normal thinking time but loses the extra allowance as investigation time runs out",async t=>{
  const {deriveRuntimeV2ReasoningOnlyTimeoutMs: budget} = port("adaptiveReasoning");
  const {RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS: stall} = load("src/lib/runtime-v2/lifecycle.ts");
  const params = {isLocal:true, effort:"xhigh", activeLaneRequests:4, estimatedInputTokens:10400, contextLimit:100000};
  const normal = budget({isLocal:true, effort:"xhigh"});
  assert.ok(budget(params)>400000);
  assert.equal(budget({...params,deliveryModelMs:stall-2*normal}),2*normal);
  for (const elapsed of [578000,787000]) {
    assert.equal(budget({...params,deliveryModelMs:elapsed}),normal);
    assert.equal(budget({...params,deliveryModelMs:elapsed,remainingDeadlineMs:50000,reserveRetry:true}),25000);
  }
  const f = fixture(t,[read,repeated,read],"OMLX",4);
  f.append("command.scheduled",{command:{run,kind:"execute_tool",phase:"observing",idempotencyKey:"initial",
    payload:{toolName:"read_file",toolCallId:"read",arguments:{path:"a.ts"}}}});
  f.append("tool.completed",{idempotencyKey:"initial",status:"succeeded",
    evidence:[{id:"E1",kind:"source",target:"a.ts",version:"sha256-"+"1".repeat(64)}]});
  const command = f.schedule();
  const startedAt = f.state.updatedAt;
  const result = await f.parent(command);
  assert.ok(f.calls[0].options.reasoningOnlyTimeoutMs>normal);
  f.advance(578000);
  f.append("provider.responded",{idempotencyKey:command.idempotencyKey,result});
  const settledAt = f.state.updatedAt;
  const recovered = await f.parent(f.schedule());
  assert.equal(recovered.toolCalls.length,1);
  assert.equal(recovered.retry.reason,"reasoning_repetition");
  const { collectCapsuleExecutionHistory } = load("src/lib/capsuleExecutionHistory.ts");
  const history = collectCapsuleExecutionHistory(f.state,"zh",{run,commandKey:"retry",retry:recovered.retry});
  assert.match(history.at(-1).title,/重复推理/);
  const telemetry = f.events.filter(e=>e.event==="runtime_v2_context_prepared").at(-1).data.deliveryProgress;
  assert.equal(telemetry.modelMs,settledAt-startedAt);
  assert.equal(telemetry.hasChanges,false);
  assert.equal(telemetry.stage,"discovering");
  const recovery = f.calls.slice(1);
  assert.equal(recovery.reduce((sum, c) => sum + c.options.reasoningOnlyTimeoutMs, 0), normal);
  for (const call of recovery) {
    assert.equal(call.options.resolveReasoningOnlyTimeoutMs(), call.options.reasoningOnlyTimeoutMs);
    assert.equal(call.settings.localReasoningEffort,"xhigh");
    assert.equal(call.limit,f.calls[0].limit);
    assert.equal(call.options.timeoutMs,undefined);
  }
});

test("a looping parent gets one retry and persists the stop reason without a transport fallback",async t=>{
  const f = fixture(t,[repeated,{...repeated,reasoningRepetition:"across_requests"}]);
  const command = f.schedule();
  const provider = port("executionProviderPort").createRuntimeV2ProviderPort(f.ports);
  const error = await provider.request({command, signal:f.signal}).then(()=>assert.fail("expected a bounded failure"), e=>e);
  assert.equal(error.failureReasonCode, "reasoning_repetition", error.stack);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map(c=>c.settings.localReasoningEffort),["xhigh","xhigh"]);
  assert.ok(f.calls.every(c=>c.settings.reasoningRequest === "auto"));
  const [first, retry] = f.calls;
  assert.deepEqual(first.surface,retry.surface);
  assert.equal(first.options.toolChoice,retry.options.toolChoice);
  assert.equal(first.options.reasoningRepetitionScope,retry.options.reasoningRepetitionScope);
  assert.match(JSON.stringify(retry.messages),/reasoning_repetition/);
  assert.equal(f.events.find(e=>e.event==="runtime_v2_provider_reasoning_truncated").data.reasoningChars,2407);
  assert.equal(f.events.find(e=>e.event==="runtime_v2_provider_wire_shape").data.reasoningRepetition,"across_requests");
  await applyRuntimeV2CommandFailure({command,error,state:()=>f.state,settle:async(status,failureReasonCode)=>
    f.append("command.completed",{status,failureReasonCode,idempotencyKey:command.idempotencyKey}),
    signal:async()=>{},publish:async()=>{},commit:async()=>assert.fail("no hard transport stop")});
  assert.equal(rt.replayRuntimeV2Events(f.state.events).events.at(-1).failureReasonCode,"reasoning_repetition");
});

test("a stalled xhigh decision and recovery share one allowance, including a late private frame", async t => {
  t.mock.timers.enable({ apis:["Date"], now:Date.parse("2026-12-30T12:40:23Z") });
  const f = fixture(t, [
    options => {
      // Queue and prefill may be long, but only private stream deltas are charged.
      t.mock.timers.tick(285000);
      assert.equal(options.resolveReasoningOnlyTimeoutMs(),120000);
      options.onReasoningOnlyElapsedMs(119000);
      options.onReasoningOnlyElapsedMs(16000);
      return timedOut;
    },
    options => {
      assert.equal(options.reasoningOnlyTimeoutMs,15000);
      assert.equal(options.resolveReasoningOnlyTimeoutMs(),15000);
      return timedOut;
    },
  ]);
  f.config.allowReasoningEffortFallback = false;
  const command = f.schedule();
  const provider = port("executionProviderPort").createRuntimeV2ProviderPort(f.ports);
  await assert.rejects(provider.request({command,signal:f.signal}), error =>
    error.failureReasonCode === "reasoning_only_timeout" && error.code === "provider_response_rejected");
  assert.equal(f.calls.length,2);
  assert.ok(f.calls.every(c => c.settings.localReasoningEffort === "xhigh" && c.options.timeoutMs === undefined));
  assert.deepEqual(f.calls[0].surface, f.calls[1].surface);
  assert.equal(f.calls[0].limit, f.calls[1].limit);
});

test("running out on the first confirmed private frame cannot create another full request", async t => {
  const f = fixture(t,[options => {
    options.onReasoningOnlyElapsedMs(151000);
    return timedOut;
  }]);
  await assert.rejects(f.parent(f.schedule()),error => error.failureReasonCode === "reasoning_only_timeout");
  assert.equal(f.calls.length,1);
});

test("new decisions can act after a successful correction but a read cannot renew the same stall recovery", async t => {
  const f = fixture(t,[timedOut,read,read,timedOut]);
  for (let i = 0; i < 2; i++) {
    const command = f.schedule();
    const result = await f.parent(command);
    assert.equal(result.toolCalls[0].name,"read_file");
    f.append("provider.responded",{idempotencyKey:command.idempotencyKey,result});
    const idempotencyKey = "r-" + i;
    f.append("command.scheduled",{command:{idempotencyKey,run,kind:"execute_tool",phase:"observing",
      payload:{toolName:"read_file",toolCallId:"r",arguments:{path:"a.ts"}}}});
    f.append("tool.completed",{idempotencyKey,status:"succeeded",
      evidence:[{id:"E" + i,kind:"source",target:"a.ts",version:"sha256-" + "2".repeat(64)}]});
  }
  await assert.rejects(f.parent(f.schedule()),error => error.failureReasonCode === "reasoning_only_timeout");
  assert.equal(f.calls.length,4);
  assert.equal(f.calls[1].options.reasoningOnlyTimeoutMs,30000);
  assert.equal(f.calls[2].options.reasoningOnlyTimeoutMs,120000);
});

test("a feedback-only retry keeps the same lane through fresh reads and only delivery reopens it",async t=>{
  const f = fixture(t,[repeated,read,repeated,repeated,read],"LM Studio");
  const command = f.schedule();
  const result = await f.parent(command);
  assert.equal(result.toolCalls[0].name,"read_file");
  f.append("provider.responded",{idempotencyKey:command.idempotencyKey,result});
  const tool = (toolName,toolCallId,receipt) => {
    const idempotencyKey = "t-"+f.state.nextSequence;
    f.append("command.scheduled",{command:{run,idempotencyKey,kind:"execute_tool",phase:"observing",
      payload:{toolName,toolCallId,arguments:{path:"a.ts"}}}});
    f.append("tool.completed",{idempotencyKey,status:"succeeded",...receipt});
  };
  const version = "sha256-"+"1".repeat(64);
  tool("read_file","r",{evidence:[{id:"E1",kind:"source",target:"a.ts",version}]});
  const next = f.schedule();
  await assert.rejects(f.parent(next),e=>e.failureReasonCode==="reasoning_repetition");
  assert.equal(f.calls.length,3);
  f.append("command.completed",{idempotencyKey:next.idempotencyKey,status:"failed",failureReasonCode:"reasoning_repetition"});
  tool("replace_in_file","edit",{effectKind:"workspace_change",evidence:[{id:"E2",kind:"mutation",
    target:"a.ts",previousVersion:version,version:"sha256-"+"2".repeat(64)}]});
  await f.parent(f.schedule());
  assert.equal(f.calls.length,5);
  assert.ok(f.calls.every(call=>call.settings.reasoningRequest==="auto"));
  const scopes = f.calls.map(c=>c.options.reasoningRepetitionScope);
  assert.equal(scopes[0].progress,scopes[2].progress);
  assert.notEqual(scopes[0].progress,scopes[3].progress);
});

test("an unproductive child cannot reacquire a retry by changing the next tool call",async t=>{
  const f = fixture(t,[repeated,read,repeated]);
  t.mock.method(port("executionSubagentAuthorization"),"childToolAllowed",async()=>false);
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports,f.job,f.signal);
  assert.equal(result.status,"failed");
  assert.equal(result.reasonCode,"reasoning_repetition");
  assert.match(result.summary,/repeated its reasoning/);
  assert.equal(f.calls.length,3);
  assert.ok(f.calls.every(call=>call.settings.localReasoningEffort==="xhigh" && call.settings.reasoningRequest==="auto"));
  assert.match(JSON.stringify(f.calls[1].messages),/CHILD_REASONING_REPETITION/);
  const scopes = f.calls.map(c=>c.options.reasoningRepetitionScope);
  assert.deepEqual(scopes[0],scopes[2]);
  assert.equal(f.events.filter(e=>e.event==="runtime_v2_subagent_reasoning_retry").length,1);
});

test("a child earns a fresh recovery only after new evidence from its own scope",async t=>{
  const f = fixture(t,[repeated,read,repeated,repeated]);
  t.mock.method(port("executionSubagentAuthorization"),"childToolAllowed",async()=>true);
  t.mock.method(load("src/lib/toolExecutor.ts"),"executeTool",async (name,args)=>{
    assert.equal(name,"read_file");
    assert.equal(args.path,"a.ts");
    return "export const value = 1;";
  });
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports,f.job,f.signal);
  assert.deepEqual(result.evidence.map(item=>item.target),["a.ts"]);
  assert.equal(result.status,"degraded");
  assert.equal(result.reasonCode,"reasoning_repetition");
  assert.match(result.summary,/retained 1 piece of evidence/);
  assert.equal(f.events.filter(e=>e.event==="runtime_v2_subagent_reasoning_retry").length,2);
  assert.deepEqual(f.calls.map(c=>c.options.reasoningRepetitionScope.progress),[0,0,1,1]);
});

test("disabling adaptive decoding still bounds a loop without overriding the chosen provider settings",async t=>{
  const f = fixture(t,[repeated,read,repeated,repeated]);
  f.config.local.reasoningMode = "auto";
  f.config.adaptiveReasoningRecovery = false;
  await f.parent(f.schedule());
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports,f.job,f.signal);
  assert.equal(result.status,"failed");
  assert.equal(f.calls.length,4);
  assert.ok(f.calls.every(call=>call.settings.reasoningRequest==="auto" &&
    call.settings.localReasoningEffort==="xhigh" && call.options.reasoningOnlyTimeoutMs===undefined));
  const [parent,,child] = f.calls.map(call=>call.options.reasoningRepetitionScope);
  assert.notEqual(parent.lane,child.lane);
});

test("repetition fingerprints and recovery budgets isolate each owner, run attempt, child and evidence boundary",()=>{
  const live = {};
  const first = reasoningRepetitionScope(live,run,1);
  const text = Array.from({length:1400},(_,i)=>"word"+i+" ").join("");
  const observe = scope=>createReasoningRepetitionGuard(scope).settle(text);
  observe(first); observe(first);
  assert.equal(claimReasoningRecovery(first),true);
  assert.equal(claimReasoningRecovery(reasoningRepetitionScope(live,run,1)),false);
  assert.equal(createReasoningRepetitionGuard(first).inspect(text),"across_requests");
  for (const scope of [reasoningRepetitionScope({},run,1),reasoningRepetitionScope(live,{...run,attemptId:"b"},1),
    reasoningRepetitionScope(live,run,1,"a"),reasoningRepetitionScope(live,run,1,"b"),reasoningRepetitionScope(live,run,2)]) {
    assert.equal(createReasoningRepetitionGuard(scope).inspect(text),undefined);
    assert.equal(claimReasoningRecovery(scope),true);
  }
});
