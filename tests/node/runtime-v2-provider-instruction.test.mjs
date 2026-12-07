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
  assert.match(instruction, /finite validation tool/);
  assert.match(instruction, /read_file or prose alone does not satisfy validation/);
  assert.doesNotMatch(instruction, /Previous action made no progress|latest tool error or file snippet|smaller edit/);
});

test("an actual failed Execute action retains its recovery instruction", () => {
  const instruction = providerModeInstruction(command("execute", "tool_execution_failed"), "", surface);
  assert.match(instruction, /Previous action made no progress/);
  assert.match(instruction, /latest tool error or file snippet/);
  assert.match(instruction, /smaller edit/);
});

test("an actual failed validation retains diagnostics and escalates upstream root-cause tracing on repeated consecutive failures", () => {
  const firstFailure = providerModeInstruction(command("validate", "tool_execution_failed"), "", {
    ...surface,
    validationCorrectionActive: true,
    consecutiveFailedValidations: 1,
  });
  assert.match(firstFailure, /Previous action made no progress/);
  assert.match(firstFailure, /\[VALIDATION_CORRECTION\]/);
  assert.match(firstFailure, /actual failed validation diagnostics/);
  assert.match(firstFailure, /Re-verify after the correction/);
  assert.doesNotMatch(firstFailure, /stop patching surface symptoms/);

  const repeatedFailure = providerModeInstruction(command("validate", "tool_execution_failed"), "", {
    ...surface,
    validationCorrectionActive: true,
    consecutiveFailedValidations: 2,
  });
  assert.match(repeatedFailure, /stop patching surface symptoms, trace the bad value or state upstream/i);
});

test("deriveRuntimeV2ValidationCorrectionWindow counts consecutive failures across mutations and resets on passing validation", () => {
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
  assert.equal(twoConsecutiveFailures.consecutiveFailedValidations, 2);

  const resetAfterPass = deriveRuntimeV2ValidationCorrectionWindow({
    events: [mutation(1), validation(2, false), mutation(3), validation(4, true), mutation(5), validation(6, false)],
  });
  assert.equal(resetAfterPass.active, true);
  assert.equal(resetAfterPass.consecutiveFailedValidations, 1);
});
