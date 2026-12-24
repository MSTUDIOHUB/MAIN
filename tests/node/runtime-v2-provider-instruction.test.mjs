import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const loadTs = createTsModuleLoader();
const { providerModeInstruction } = loadTs("src/store/runtimeV2/executionProviderInstruction.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = loadTs("src/store/runtimeV2/executionValidationCorrection.ts");
const { isRuntimeV2MilestoneCommentaryDue } = loadTs("src/lib/runtime-v2/progressCommentary.ts");
const surface = { hasReadFile: true, hasMutation: true, hasSpawnSubagent: false, hasWaitSubagents: false };
const command = (mode, reason) => ({ kind: "request_model", payload: { mode,
  recoveryPressure: { reason, occurrence: 3, stage: "alternative" } } });

test("pending validation does not describe a rejected duplicate as a failed patch", () => {
  const instruction = providerModeInstruction(command("validate", "repeated_action_rejected"), "", surface);
  assert.match(instruction, /Verify the latest committed mutation/);
  assert.match(instruction, /repeated action did not run/);
  assert.match(instruction, /finite validation tool/);
  assert.match(instruction, /Reads and ordinary shell actions remain available but do not replace validation/);
  assert.doesNotMatch(instruction, /Previous action made no progress|latest tool error or file snippet|smaller edit/);
});

test("an actual failed Execute action retains its recovery instruction", () => {
  const instruction = providerModeInstruction(command("execute", "tool_execution_failed"), "", surface);
  assert.match(instruction, /Previous action made no progress/);
  assert.match(instruction, /latest tool error or file snippet/);
  assert.match(instruction, /smaller edit/);
});

test("a blocker can prompt a short update on the next native action without asking for another reply", () => {
  for (const mode of ["execute", "validate"]) {
    const next = { kind: "request_model", payload: { mode } };
    assert.doesNotMatch(providerModeInstruction(next, "", surface), /progress-only/);
    const instruction = providerModeInstruction(next, "", { ...surface, priorActionBlocked: true });
    assert.match(instruction, /alongside your next native tool call/);
    assert.match(instruction, /Share only new facts; do not repeat earlier updates, narrate simple reads or commands, or send separate progress-only replies/);
  }
  assert.doesNotMatch(providerModeInstruction(command("conclude", "tool_execution_failed"), "", { ...surface, priorActionBlocked: true }), /progress-only/);
});

test("milestoneProgressDue prompts a concise phase or milestone update without narrating simple reads or commands", () => {
  for (const mode of ["execute", "validate"]) {
    const next = { kind: "request_model", payload: { mode } };
    assert.doesNotMatch(providerModeInstruction(next, "", surface), /At this phase transition or milestone/);
    const due = providerModeInstruction(next, "", { ...surface, milestoneProgressDue: true });
    assert.match(due, /At this phase transition or milestone, briefly state in 1-2 sentences/);
    assert.match(due, /alongside your next native tool call/);
    assert.match(due, /Do not narrate simple reads or commands, do not repeat earlier updates, and do not send separate progress-only replies/);
    assert.doesNotMatch(
      providerModeInstruction(next, "", { ...surface, milestoneProgressDue: true, validationOutcome: "You can now report the result." }),
      /At this phase transition or milestone/,
    );
  }
  assert.doesNotMatch(
    providerModeInstruction({ kind: "request_model", payload: { mode: "conclude" } }, "", { ...surface, milestoneProgressDue: true }),
    /At this phase transition or milestone/,
  );
});

test("isRuntimeV2MilestoneCommentaryDue tracks milestones, ignores routine commands, and expires after one silent turn", () => {
  const run = { sessionKey: "/tmp/ws:1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  const agg = (events) => ({
    turn: { workspaceKey: "/tmp/ws", sessionKey: run.sessionKey, turnId: run.turnId },
    run: { identity: run, status: "running" },
    events,
  });
  const readEvt = (sequence, target) => ({
    type: "tool.completed", sequence, run, idempotencyKey: `read-${sequence}`, status: "succeeded",
    evidence: [{ id: `E${sequence}`, kind: "source", target, version: `sha256-${sequence}` }],
  });
  const mutEvt = (sequence, target) => ({
    type: "tool.completed", sequence, run, idempotencyKey: `mut-${sequence}`, status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: `M${sequence}`, kind: "mutation", target, version: `sha256-${sequence}` }],
  });
  const commentaryEvt = (sequence, key = `k${sequence}`) => ({
    type: "projection.published", sequence, run, audience: "chat_milestone",
    projection: { dedupeKey: `${run.turnId}:provider-commentary:${key}`, markdown: "Milestone update." },
  });
  const respondedEvt = (sequence) => ({
    type: "provider.responded", sequence, run, idempotencyKey: `resp-${sequence}`, result: { toolCalls: [{ id: `tc-${sequence}`, name: "read_file", arguments: {} }] },
  });

  // Initial observing phase change, single read, ordinary command, replayed receipt -> false.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 1, run, phase: "observing", reason: "start" },
    readEvt(2, "src/a.ts"),
    { type: "tool.completed", sequence: 3, run, idempotencyKey: "cmd-3", status: "succeeded", presentation: { toolName: "run_command", target: "ls" }, evidence: [] },
    { type: "tool.completed", sequence: 4, run, idempotencyKey: "rep-4", status: "succeeded", receiptOrigin: "replayed", evidence: [{ id: "E4", kind: "source", target: "src/b.ts", version: "sha256-4" }] },
  ])), false);

  // Acting / validating phase transitions trigger; expires after > 1 silent provider turn.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 2, run, phase: "acting", reason: "pending_mutation_call" },
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 2, run, phase: "acting", reason: "pending_mutation_call" },
    respondedEvt(3),
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 2, run, phase: "acting", reason: "pending_mutation_call" },
    respondedEvt(3),
    respondedEvt(4),
  ])), false);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 2, run, phase: "validating", reason: "mutation_committed" },
  ])), true);
  // Clears immediately once a commentary projection is published.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "phase.changed", sequence: 2, run, phase: "acting", reason: "pending_mutation_call" },
    commentaryEvt(3),
  ])), false);

  // Guidance, subagent completion, validation completion, and passing isolated test trigger.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "guidance.admitted", sequence: 5, run, text: "keep compatibility" },
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "subagent.completed", sequence: 6, run, jobId: "j1", status: "completed", summary: "done", evidence: [] },
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "validation.completed", sequence: 7, run, idempotencyKey: "val-7", passed: true, evidence: [] },
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "validation.completed", sequence: 7, run, idempotencyKey: "val-7", passed: true, reusedValidationEventId: "prev", evidence: [] },
  ])), false);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    { type: "tool.completed", sequence: 8, run, idempotencyKey: "iso-8", status: "succeeded", presentation: { toolName: "run_isolated_test", target: "test" }, isolatedTest: { sourcesCurrent: true, outcome: "output_matched", cleanup: { verified: true } }, evidence: [] },
  ])), true);

  // update_tasks triggers only when at least one task is completed.
  const taskSchedule = (sequence, tasks) => ({
    type: "command.scheduled", sequence, run,
    command: { kind: "execute_tool", idempotencyKey: `tasks-${sequence}`, run, payload: { toolName: "update_tasks", arguments: { tasks } } },
  });
  const taskDone = (sequence, tasks) => ({
    type: "tool.completed", sequence: sequence + 1, run, idempotencyKey: `tasks-${sequence}`, status: "succeeded",
    modelContent: JSON.stringify({ status: "tasks_updated", tasks }), evidence: [],
  });
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    taskSchedule(10, [{ id: "t1", title: "Inspect", status: "in_progress" }]),
    taskDone(10, [{ id: "t1", title: "Inspect", status: "in_progress" }]),
  ])), false);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    taskSchedule(10, [{ id: "t1", title: "Inspect", status: "completed" }]),
    taskDone(10, [{ id: "t1", title: "Inspect", status: "completed" }]),
  ])), true);

  // 3rd mutation in same group triggers; 2nd mutation entering a new module group triggers.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    commentaryEvt(1),
    mutEvt(2, "src/lib/a.ts"),
    mutEvt(3, "src/lib/b.ts"),
  ])), false);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    commentaryEvt(1),
    mutEvt(2, "src/lib/a.ts"),
    mutEvt(3, "src/lib/b.ts"),
    mutEvt(4, "src/lib/c.ts"),
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    commentaryEvt(1),
    mutEvt(2, "src/lib/a.ts"),
    mutEvt(3, "src/components/B.tsx"),
  ])), true);

  // 4th distinct initial source read triggers only before any prior commentary.
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    readEvt(1, "src/a.ts"),
    readEvt(2, "src/b.ts"),
    readEvt(3, "src/c.ts"),
  ])), false);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    readEvt(1, "src/a.ts"),
    readEvt(2, "src/b.ts"),
    readEvt(3, "src/c.ts"),
    readEvt(4, "src/d.ts"),
  ])), true);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(agg([
    commentaryEvt(1),
    readEvt(2, "src/a.ts"),
    readEvt(3, "src/b.ts"),
    readEvt(4, "src/c.ts"),
    readEvt(5, "src/d.ts"),
  ])), false);
});

test("successful discovery keeps the ordinary execution budget and never invents a tool failure", () => {
  const { runtimeV2ExecutionProviderOutputTokenLimit } = loadTs("src/store/runtimeV2/executionProviderRequestPolicy.ts");
  const discovery = command("execute", "non_novel_evidence");
  const note = providerModeInstruction(discovery, "", surface);
  assert.doesNotMatch(note, /tool_execution_failed|latest tool error|smaller edit|Previous action made no progress/);
  assert.match(note, /Use the results so far/);
  const repeatCheck = providerModeInstruction(command("validate", "non_novel_evidence"), "", surface);
  assert.match(repeatCheck, /Use the results so far/);
  const ready = providerModeInstruction(discovery, "", { ...surface, validationOutcome: "You can now report the result." });
  assert.match(ready, /You can now report the result/);
  assert.doesNotMatch(ready, /Check the remaining gap|try a different approach|smaller edit/i);
  assert.doesNotMatch(repeatCheck, /tool_execution_failed|latest tool error|smaller edit/);
  for (const reasoningActive of [true, false]) {
    const limit = cmd => runtimeV2ExecutionProviderOutputTokenLimit(cmd, false,
      { outputBudget: 18022 }, null, { reasoningActive });
    assert.equal(limit(discovery), limit({ payload: { mode: "execute" } }));
    assert.ok(limit(command("execute", "empty_response")) < limit(discovery));
  }
});

test("a failed check preserves the diagnostics without assuming the implementation is wrong", () => {
  const instruction = providerModeInstruction(command("validate", "tool_execution_failed"), "", {
    ...surface, validationCorrectionActive: true, failedValidationCommand: "npm test",
  });
  assert.match(instruction, /\[VALIDATION_CORRECTION\]/);
  assert.match(instruction, /implementation and the test assumptions/);
  assert.match(instruction, /npm test/);
  assert.match(instruction, /Re-verify after the correction/);
  assert.doesNotMatch(instruction, /smaller edit|stop patching|Verify the latest committed mutation/);
});

test("validation correction follows the outstanding check across mutations and clears on passing", () => {
  const mutation = (sequence) => ({
    type: "tool.completed",
    sequence,
    status: "succeeded",
    evidence: [{ kind: "mutation", target: "src/app.ts" }],
  });
  const validation = (sequence, passed) => ({
    type: "validation.completed",
    sequence,
    idempotencyKey: `val-${sequence}`,
    passed,
    failureKind: passed ? undefined : "assertion_failed",
    presentation: { toolName: "run_command", target: "npm test", message: passed ? "ok" : "src/app.ts:12 - AssertionError" },
    evidence: [{ kind: "validation", target: "src/app.ts", version: `v${sequence}` }],
  });

  const twoConsecutiveFailures = deriveRuntimeV2ValidationCorrectionWindow({
    events: [mutation(1), validation(2, false), mutation(3), validation(4, false)],
  });
  assert.equal(twoConsecutiveFailures.active, true);
  assert.equal(twoConsecutiveFailures.failureSequence, 4);

  const resetAfterPass = deriveRuntimeV2ValidationCorrectionWindow({
    events: [mutation(1), validation(2, false), mutation(3), validation(4, true), mutation(5), validation(6, false)],
  });
  assert.equal(resetAfterPass.active, true);
  assert.equal(resetAfterPass.failureSequence, 6);
  assert.equal(deriveRuntimeV2ValidationCorrectionWindow({
    events: [mutation(1), validation(2, false), validation(3, true)],
  }).active, false);
});
