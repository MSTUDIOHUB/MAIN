import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const rt = load("src/lib/runtime-v2/index.ts");
const { runtimeV2EvidenceVersion: version } = load("src/lib/runtime-v2/evidenceVersion.ts");
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { projectFiniteValidationCommands: options } = load("src/store/runtimeV2/executionProviderContext.ts");
const { packageScriptScope } = load("src/store/runtimeV2/executionCommandScope.ts");
const { outstandingScopeGuidance } = load("src/store/runtimeV2/executionValidationScopeGuidance.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
const turn = { workspaceKey: "/sample", sessionKey: "test", sessionEpoch: "1", turnId: "turn", clientSubmissionId: "request" };
const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
const scripts = { typecheck: "pnpm -r --if-present typecheck", test: "node scripts/verify-design-panel.mjs" };
const manifest = JSON.stringify({ scripts });
const manifestVersion = version(manifest);
const paths = ["packages/shared-types/src/index.ts", "packages/video-template/src/theme.ts",
  "packages/video-template/src/index.tsx", "apps/desktop/src/components/PreviewInspector.tsx",
  "AGENTS.md", "docs/开发技术规范.md", "scripts/verify-design-panel.mjs"];

function fixture() {
  let state = null;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: String(sequence),
      sequence, at: sequence + 1, type, ...(state ? { run } : {}), ...fields });
    assert.equal(state.events.at(-1).sequence, sequence);
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "移除预设的这3个主题和相关的逻辑",
    acceptanceCriteria: ["Remove presets"], constraints: [], completionRequirement: { kind: "workspace_change" } });
  emit("run.started", { phase: "observing" });
  function next() {
    const phase = rt.decideRuntimeV2ExecutePhaseTransition(state, { isMutationToolName: name => name === "write_file" });
    if (phase) emit("phase.changed", { phase: phase.to, reason: phase.reason });
    return rt.decideNextCommands(state)[0];
  }
  function request(name, args) {
    const request = next();
    assert.equal(request.kind, "request_model");
    emit("command.scheduled", { command: request });
    emit("provider.responded", { idempotencyKey: request.idempotencyKey, result: { visibleText: "", diagnostics: [],
      toolCalls: [{ name, arguments: args, id: "call" + state.nextSequence }] } });
    const command = next();
    emit("command.scheduled", { command });
    return command;
  }
  function read(text) {
    const path = "package.json";
    const command = request("read_file", { path });
    emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded",
      modelContent: ensureVersionedReadFileResultForModel(path, text, version(text)),
      evidence: [{ kind: "source", target: path, version: version(text), id: "read" + state.nextSequence }] });
  }
  function edit(path) {
    const command = request("write_file", { path, content: "change" });
    emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
      evidence: [{ kind: "mutation", target: path, version: version(path), previousVersion: "deleted", id: "edit" + state.nextSequence }] });
  }
  function check(text, commandScope, cwd = ".") {
    const command = request("run_command", { command: text, cwd });
    assert.equal(command.kind, "execute_validation");
    const authority = command.payload.validationAuthority;
    emit("validation.completed", { idempotencyKey: command.idempotencyKey, passed: true, authority, commandScope,
      ...rt.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
      evidence: [{ kind: "validation", target: text, version: "ok", id: "test" + state.nextSequence }],
      presentation: { toolName: "run_command", target: text, message: "ok" } });
  }
  function suggestions(knownVersion = manifestVersion) {
    const context = { runWorkspace: turn.workspaceKey, projectBaselineContext: { kind: "project_baseline_context",
      workspace: { canonicalPath: turn.workspaceKey }, facts: { scripts: Object.keys(scripts).map(name =>
        ({ name, invocation: "pnpm run "+name, provenance: { path: "package.json", contentHash: knownVersion } })) } } };
    return options({ context }, state);
  }
  function prompt(names = ["run_command", "read_file"]) {
    const command = next();
    return buildRuntimeV2DecisionInstruction({ command, aggregate: state, tools: names.map(name => ({ function: { name } })),
      coverage: [], sourceOnlyFrontier: false, actionWindow: null, preferredValidation: "", editorInstruction: "",
      editorDiagnosticRepair: false, projectValidationReceipt: "", executionContract: null, executionContractAdvance: {},
      validationCorrection: { active: false }, projectValidationCommands: names.includes("run_command") ? suggestions() : [],
      structuredActionRequired: false, phaseLanguage: "zh", gameViewInstruction: () => "" }).content;
  }
  return { get state() { return state; }, check, edit, read, prompt, suggestions,
    replay() { state = rt.replayRuntimeV2Events(structuredClone(state.events)); } };
}

test("a successful optional typecheck and custom script expose seven uncovered changes until a current check", () => {
  const f = fixture();
  f.read(manifest);
  paths.forEach(f.edit);
  assert.deepEqual(f.suggestions(), []);
  assert.match(f.prompt(), /direct inline assertions/);
  for (const [name, reason] of [["typecheck", "optional_script"], ["test", "unverified_script"]]) {
    const cmd = "pnpm run " + name;
    const scope = packageScriptScope(cmd, scripts, ".", turn.workspaceKey, paths);
    assert.equal(scope.reason, reason);
    assert.deepEqual(scope.targets, []);
    f.check(cmd, { ...scope, manifestVersion });
  }
  f.replay();
  assert.equal(rt.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const message = f.prompt();
  assert.match(message, /optional_script, unverified_script/);
  assert.match(message, /内联断言/);
  paths.forEach(path => assert.ok(message.includes(path)));
  assert.doesNotMatch(message, /Project validation commands from|--if-present|node scripts\/verify-design-panel/);
  assert.doesNotMatch(f.prompt(["read_file"]), /内联断言/);
  assert.equal(rt.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  f.check(`node -e 'const assert = require("node:assert"); const fs = require("node:fs"); const files = ${JSON.stringify(paths)}; for (const file of files) assert(!fs.readFileSync(file,"utf8").includes("legacyPreset"))'`);
  assert.equal(rt.runtimeV2DirectExecuteReadyForConclusion(f.state), true);
  assert.equal(outstandingScopeGuidance(f.state, false), "");
});

test("partial coverage leaves exact outstanding changes, preserving other eligible scripts and invalidating on edit", () => {
  const f = fixture();
  f.edit("lib/core.ts");
  f.edit("docs/index.md");
  f.check("pnpm run typecheck", { targets: ["lib/core.ts"], reason: "unrelated_targets", manifestVersion });
  f.replay();
  assert.deepEqual(f.suggestions().map(item => item.command), ["pnpm run test"]);
  const hint = outstandingScopeGuidance(f.state, false);
  assert.match(hint, /docs\/index.md/);
  assert.doesNotMatch(hint, /lib\/core.ts/);
  assert.equal(rt.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const foreign = { ...f.state, run: { ...f.state.run, identity: { ...run, attemptId: "other" } } };
  assert.equal(outstandingScopeGuidance(foreign, false), "");
  for (const flag of [{ reusedValidationEventId: "already-counted" }, { failureKind: "not_executed" }]) {
    const events = f.state.events.map(e => e.type === "validation.completed" ? { ...e, ...flag } : e);
    assert.equal(outstandingScopeGuidance({ ...f.state, events }, false), "");
  }
  f.edit("src/other.ts");
  assert.equal(outstandingScopeGuidance(f.state, false), "");
  assert.equal(f.suggestions().length, 2);
});

test("a scoped check in a nested package never suppresses an untried root command", () => {
  const f = fixture();
  f.edit("packages/core/data.ts");
  f.check("pnpm run test", { targets: [], reason: "unverified_script", manifestVersion }, "packages/core");
  assert.equal(f.suggestions().length, 2);
});

test("an eligible required check survives filtering, a newer manifest invalidates old suggestions", () => {
  const f = fixture();
  const text = JSON.stringify({ scripts: { ...scripts, test: "node --test" } });
  f.read(text);
  f.edit("src/feature.ts");
  assert.deepEqual(f.suggestions(), []);
  assert.deepEqual(f.suggestions(version(text)).map(item => item.command), ["pnpm run test"]);
});
