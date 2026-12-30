import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const rt = load("src/lib/runtime-v2/index.ts");
const { executionDeliveryProgress: progress, exhaustedReasoningStop } = load("src/lib/runtime-v2/executionDeliveryProgress.ts");
const { buildRuntimeV2DecisionInstruction: instruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
const { runtimeV2ExecutionRecoveryBlocker: blocker } = load("src/store/runtimeV2/executionOutcome.ts");
const { formatReadFileWindowPayloadForModel } = load("src/lib/readFileWindow.ts");
const { runtimeV2EvidenceVersion: version } = load("src/lib/runtime-v2/evidenceVersion.ts");
const { RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS: budget } = load("src/lib/runtime-v2/lifecycle.ts");

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
const panel = "apps/desktop/src/components/PreviewInspector.tsx";
const store = "apps/desktop/src/store/useProjectStore.ts";
const template = "packages/video-template/src/index.tsx";
const list = [{ id: "panel", title: "重写右栏并统一画幅设置", kind: "change", status: "in_progress", targets:[panel] },
  { id: "test", title: "类型检查验证", kind: "verify", status: "pending", depends_on:["panel"] }];

function fixture() {
  let state = null, now = 1000;
  function emit(type, data = {}) {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, { type, schemaVersion:rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence,
      eventId:"e"+sequence, at:now, ...(state && {run}), ...data });
    assert.equal(state.events.at(-1).sequence, sequence, type);
  }
  emit("turn.admitted", { turn, strategy:"execute", objective:"主题预览右栏精简到 Audiogram，统一比例与详情设置",
    acceptanceCriteria:[], constraints:[], subagentRequirement:"optional", completionRequirement:{kind:"workspace_change"} });
  emit("run.started", {phase:"observing"});
  const next = () => rt.decideNextCommands(state, { subagentCapacity: 3, subagentRequestMode:"parallel",
    subagentPreference:"preferred" })[0];
  const prompt = (names = ["update_tasks", "record_execution_contract", "replace_in_file", "read_file", "run_command"]) =>
    instruction({command:next(),aggregate:state,tools:names.map(name=>({function:{name}})),coverage:[],
      sourceOnlyFrontier:true,actionWindow:null,preferredValidation:"",editorInstruction:"",editorDiagnosticRepair:false,
      projectValidationReceipt:"",executionContract:null,executionContractAdvance:{},validationCorrection:{active:false},
      projectValidationCommands:[],structuredActionRequired:false,phaseLanguage:"zh",gameViewInstruction:()=>""}).content;
  function step(name, args, result, ms = 0, io = 0) {
    const request = next();
    assert.equal(request.kind,"request_model");
    emit("command.scheduled",{command:request});
    now += ms;
    emit("provider.responded",{idempotencyKey:request.idempotencyKey,
      result:{visibleText:"",diagnostics:[],toolCalls:[{name,arguments:args,id:"call"+state.nextSequence}]}});
    const command = next();
    emit("command.scheduled",{command});
    now += io;
    const validation = command.kind === "execute_validation";
    emit(validation ? "validation.completed" : "tool.completed", {idempotencyKey:command.idempotencyKey, evidence:[],
      ...(validation ? {passed:false} : {status:"succeeded"}), ...result});
  }
  function read(path, total = 10, start = 1, end = total, ms = 0, io = 0) {
    const args = {path, start_line:start, end_line:end};
    const body = Array.from({length:total},(_, i)=>path+i);
    const content = body.slice(start-1,end).join("\n");
    const contentVersion = version(body.join("\n"));
    step("read_file", args, { modelContent: formatReadFileWindowPayloadForModel(path, {
      path,content,contentVersion,startLine:start,endLine:end,totalLines:total,totalChars:body.join("\n").length,
      returnedChars:content.length,truncated:start!==1||end!==total }, args), effectKind:"observation",
      evidence:[{kind:"source",target:path,version:contentVersion,id:"E"+state.nextSequence}] }, ms, io);
  }
  return {get state(){return state;}, emit, step, read, prompt, next, replay(){
    state = rt.replayRuntimeV2Events(structuredClone(state.events));
  }};
}

test("panel, store, template, failed baseline, more investigation and late checklist keep separate delivery time",()=>{
  const f = fixture();
  const hint = /多步骤工作在范围明确后/;
  assert.match(f.prompt(),/做必要的简短调查/);
  f.step("list_directory",{path:"apps/desktop/src"},{});
  f.step("read_file",{path:panel},{modelContent:JSON.stringify({type:"workspace.source_navigation",path:panel})});
  f.read(panel,1057,1,260);
  assert.doesNotMatch(f.prompt(),hint);
  f.read(panel,1057,261,660,7000);
  assert.doesNotMatch(f.prompt(),hint);
  f.read(panel,1057,661,1057,8000);
  assert.match(f.prompt(),hint);
  assert.doesNotMatch(f.prompt(["read_file","replace_in_file"]),hint);
  f.read(store,1132,1,130,20000);
  f.read(template,140,1,140,15000);
  f.read(store,1132,126,380,111000);
  f.read("packages/video-template/render.mjs",20,1,20,56000);
  f.read(store,1132,380,800,66000);
  f.read(store,1132,800,1132,67000);
  assert.doesNotMatch(f.prompt(),hint);
  const first = progress(f.state);
  assert.equal(first.sourceCount,4);
  assert.equal(first.modelMs,350000);
  f.step("run_command",{command:"pnpm run typecheck",cwd:"."},{failureKind:"execution_failed",
    failureReasonCode:"command_exit_nonzero",presentation:{toolName:"run_command",target:"pnpm run typecheck"}},133000,4700);
  assert.equal(progress(f.state).stage,"diagnosed");
  assert.match(f.prompt(),/失败的验证回执.*update_tasks/);
  f.step("grep_search",{path:"scripts",query:"preview"},{effectKind:"observation"},95000);
  assert.doesNotMatch(f.prompt(),/失败的验证回执.*update_tasks/);
  assert.equal(progress(f.state).modelMs,578000);
  f.step("update_tasks",{tasks:list},{effectKind:"observation"},209000);
  assert.equal(progress(f.state).stage,"stalled");
  assert.match(f.prompt(),/优先完成证据支持的最小改动/);
  f.replay();
  assert.equal(progress(f.state).modelMs,787000);
  f.read("packages/video-template/src/theme.ts", 20,1,20,55000);
  assert.doesNotMatch(f.prompt(),/优先完成证据支持的最小改动/);
  assert.equal(progress(f.state).stage,"stalled");
  assert.equal(progress(f.state).boundarySequence,first.boundarySequence);
  assert.equal(progress(f.state).modelMs,842000);
  const current = f.state.evidence.find(e=>e.target===panel).version;
  f.step("replace_in_file",{path:panel,search_text:"old",replace_text:"new"},{effectKind:"workspace_change",
    evidence:[{kind:"mutation",target:panel,previousVersion:current,version:version("new"),id:"updated"}]});
  f.replay();
  assert.equal(progress(f.state).modelMs,0);
  assert.ok(progress(f.state).boundarySequence>first.boundarySequence);
  assert.ok(progress(f.state).hasChanges);
});

test("a navigation result, stale or replayed scope, tool wait and foreign run cannot establish readiness",()=>{
  const f=fixture();
  f.read("src/parser.rs",12,1,3,0,budget);
  f.step("read_file",{path:"src/parser.rs"},{receiptOrigin:"replayed"},0,budget);
  assert.equal(progress(f.state).stage,"discovering");
  assert.equal(progress(f.state).modelMs,0);
  f.emit("observation.recorded",{evidence:{id:"E100",kind:"source",target:"src/parser.rs",version:version("external")}});
  f.read("src/data.rs",42,1,4);
  assert.equal(progress(f.state).stage,"discovering");
  const unrelated={...f.state,run:{...f.state.run,identity:{...run,attemptId:"different"}}};
  assert.equal(progress(unrelated).sourceCount,0);
  for (const strategy of ["chat","analyze","plan"]) assert.equal(progress({...f.state,strategy}),null);
  assert.equal(progress({...f.state,objective:{completionRequirement:{kind:"requested_operation",channel:"command"}}}),null);
});

test("different partial sources can establish scope, identical writes and reversions cannot buy more time",()=>{
  const f=fixture();
  f.read(panel,1057,1,260);
  f.read(store,1132,1,130,12000);
  const ready=progress(f.state);
  assert.equal(ready.stage,"scoped");
  assert.match(f.prompt(),/update_tasks.*record_execution_contract/);
  assert.doesNotMatch(f.prompt(["read_file","replace_in_file"]), /update_tasks|record_execution_contract/);
  const edit=(previousVersion,version)=>f.step("replace_in_file",{path:panel,search_text:"old",replace_text:"new"},
    {effectKind:"workspace_change",evidence:[{kind:"mutation",target:panel,previousVersion,version,id:"M"+f.state.nextSequence}]});
  const original=f.state.evidence.find(e=>e.target===panel).version;
  edit(original,original.replace(/^sha256-/,""));
  assert.equal(progress(f.state).boundarySequence,ready.boundarySequence);
  assert.equal(progress(f.state).modelMs,12000);
  assert.equal(progress(f.state).hasChanges,false);
  const changed=version("updated");
  edit(original,changed);
  const boundary=progress(f.state).boundarySequence;
  assert.ok(boundary>ready.boundarySequence);
  edit(changed,original);
  f.replay();
  assert.equal(progress(f.state).hasChanges,false);
  assert.equal(progress(f.state).boundarySequence,boundary);
  edit(original,changed);
  assert.equal(progress(f.state).boundarySequence,boundary);
});

for (const reason of ["reasoning_repetition", "reasoning_only_timeout"])
test(`${reason} stops another request, a user correction or a new run releases it`,()=>{
  const f=fixture();
  const cmd=f.next();
  f.emit("command.scheduled",{command:cmd});
  f.emit("command.completed",{idempotencyKey:cmd.idempotencyKey,status:"failed",failureReasonCode:reason});
  f.replay();
  const check=aggregate=>blocker({aggregate,pressure:rt.deriveRuntimeV2ProviderRecoveryPressure(aggregate),
    lease:null,now:aggregate.updatedAt,language:"zh"});
  assert.equal(exhaustedReasoningStop(f.state), reason);
  assert.deepEqual(rt.decideNextCommands(f.state),[]);
  assert.equal(rt.decideNextCommands(f.state,{resultKind:"canceled",resultReason:"stop"})[0].kind,"finalize_turn");
  assert.equal(check(f.state).reason,reason);
  assert.equal(check(f.state).blocker.reasonCode,"recovery_stalled");
  assert.equal(check({...f.state,run:{...f.state.run,identity:{...run,attemptId:"new"}}}),undefined);
  f.emit("guidance.admitted",{text:"Focus on the ownership boundary."});
  assert.equal(check(f.state),undefined);
  assert.equal(f.next().kind,"request_model");
});
