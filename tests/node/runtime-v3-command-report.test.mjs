import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { buildRuntimeV2FinalProjection } = load("src/lib/runtime-v2/projection.ts");
const { runtimeV2CommandFailureForReport } = load("src/lib/runtime-v2/completion.ts");
const turn = { workspaceKey: "/workspace", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "c", turnId: "t" };
const run = { ...turn, runId: "r", parentRunId: null, attemptId: "a" };
const requested = { kind: "requested_operation", channel: "command", action: "test" };
const report = "The process returned 1. Output contains the missing symbol in library.cs at line 43.";
function fixture(options = {}) {
  let state;
  function emit(type, fields) {
    const i = state?.nextSequence ?? 0;
    state = runtime.transition(state ?? null, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: i, eventId: "ev-" + i, at: i + 1, ...(state ? { run } : {}), type, ...fields });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Run the check and report its output.",
    constraints: [], completionRequirement: requested, acceptanceCriteria: ["Report observations"],
    acceptanceEvidenceRequirements: [null], ...options.objective });
  emit("run.started", { phase: "observing" });
  const call = (kind, payload) => {
    const idempotencyKey = "call-" + state.nextSequence;
    emit("command.scheduled", { command: { run, phase: state.phase, kind, idempotencyKey, payload } });
    return idempotencyKey;
  };
  const tool = (name, status, evidence, extras = {}) => emit("tool.completed", {
    idempotencyKey: call("execute_tool", { toolName: name, arguments: {} }), status, evidence, ...extras });
  if (options.edit) tool("write_file", "succeeded", [{ kind: "mutation", id: "edit", target: "library.cs", version: "a".repeat(64) }],
    { effectKind: "workspace_change" });
  if (options.unknown) emit("command.completed", {
    idempotencyKey: call("execute_tool", { toolName: "run_command", arguments: { command: "npm run generate" } }),
    status: "failed", failureReasonCode: "effect_outcome_unknown",
  });
  const name = options.command ?? "npm test";
  const payload = { toolName: "run_command", toolCallId: "check", arguments: { command: name, cwd: options.cwd } };
  const failure = { failureReasonCode: "command_exit_nonzero", failureKind: "execution_failed",
    presentation: { toolName: "run_command", target: name, message: "exitCode: 1" } };
  if (options.shell) {
    emit("tool.completed", { idempotencyKey: call("execute_tool", payload), status: "failed", evidence: [],
      diagnosticVersion: "proof", ...failure, ...options.receipt });
  } else {
    emit("validation.completed", { idempotencyKey: call("execute_validation", payload), passed: false,
      evidence: [{ id: "validation", kind: "validation", target: name, version: "version" }], ...failure, ...options.receipt });
  }
  const reply = (extra = {}) => emit("provider.responded", {
    idempotencyKey: call("request_model", { mode: "execute" }),
    result: { visibleText: report, withheldReason: "awaiting_execution_evidence", diagnostics: [], toolCalls: [], ...extra },
  });
  return { get state() { return state; }, tool, reply };
}
const decide = (aggregate, signal = new AbortController().signal) =>
  runtimeV2ExecuteTerminalDecision({ aggregate, signal, language: "en" });

for (const shell of [false, true]) test((shell ? "shell" : "validation") +
  " can report an observed unsuccessful command without converting it into a pass", () => {
  const f = fixture({ shell });
  assert.equal(decide(f.state), null);
  f.tool("read_command_output", "succeeded", [], { effectKind: "observation", diagnosticVersion: "fragment" });
  f.reply();
  const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(f.state.events)));
  const result = decide(restored);
  assert.equal(result?.resultKind, "partial");
  assert.match(result.finalMarkdown, /non.zero/i);
  assert.ok(result.finalMarkdown.includes(report));
  assert.equal(runtime.runtimeV2CommandTaskReadyForConclusion(restored), false);
  assert.equal(runtime.decideNextCommands(restored, result)[0].kind, "finalize_turn");
  const text = JSON.stringify(buildRuntimeV2FinalProjection(restored, "final", "partial",
    result.resultReason, result.finalMarkdown, "en"));
  assert.ok(text.includes(report));
  assert.equal(text.split(report).length, 2);
  if (!shell) {
    assert.match(text, /1 of 1 automated checks returned a non-zero exit code/);
    assert.doesNotMatch(text, /0 failed at current boundary/);
    const zh = buildRuntimeV2FinalProjection(restored, "final", "partial", "命令未通过", report, "zh");
    assert.match(zh.markdown, /本轮共执行 1 次自动检查，其中 1 次返回非零退出码/);
    assert.doesNotMatch(zh.markdown, /未通过 0 次/);
  }
  f.tool("read_file", "succeeded", [], { effectKind: "observation" });
  assert.equal(decide(f.state), null, "do not reuse prose after another observation");
  f.reply({ diagnostics: [{ code: "output_truncated" }] });
  assert.equal(decide(f.state), null);
  assert.equal(decide(restored, AbortSignal.abort())?.resultKind, "canceled");
  f.tool("run_command", "succeeded", [], { effectKind: "observation" });
  f.reply();
  assert.equal(runtimeV2CommandFailureForReport(f.state), undefined, "a more recent command takes precedence");
});

test("an unrelated, uncertain, stale or failed acceptance check cannot conclude as a diagnostic task", () => {
  for (const options of [
    { objective: { completionRequirement: { kind: "workspace_change" } } },
    { objective: { completionRequirement: null } },
    { objective: { completionRequirement: { ...requested, exactCommand: "npm run check" } } },
    { objective: { completionRequirement: { ...requested, exactCwd: "app" } }, cwd: "other" },
    { objective: { acceptanceEvidenceRequirements: ["behavioral"] } },
    { objective: { desktopValidationRequested: true } },
    { command: "", objective: { completionRequirement: { kind: "requested_operation", channel: "command" } } },
    { command: "npm run build" }, { unknown: true }, { edit: true }, { receipt: { reusedValidationEventId: "earlier" } },
    { receipt: { failureKind: "not_executed" } }, { receipt: { failureReasonCode: "command_timed_out" } },
    { receipt: { evidence: [] } }, { receipt: { passed: true } },
    { shell: true, receipt: { status: "canceled" } }, { shell: true, receipt: { receiptOrigin: "replayed" } },
    { shell: true, receipt: { diagnosticVersion: undefined } },
  ]) {
    const f = fixture(options);
    f.reply();
    assert.equal(!!runtimeV2CommandFailureForReport(f.state), false, JSON.stringify(options));
  }
});
