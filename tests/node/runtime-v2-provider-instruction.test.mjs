import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const loadTs = createTsModuleLoader();
const { providerModeInstruction } = loadTs("src/store/runtimeV2/executionProviderInstruction.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = loadTs("src/store/runtimeV2/executionValidationCorrection.ts");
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
    assert.match(instruction, /Skip routine updates and separate progress-only replies/);
  }
  assert.doesNotMatch(providerModeInstruction(command("conclude", "tool_execution_failed"), "", { ...surface, priorActionBlocked: true }), /progress-only/);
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
