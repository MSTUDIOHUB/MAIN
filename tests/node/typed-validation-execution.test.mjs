import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fs.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (fs.existsSync(candidate) && /\.tsx?$/.test(candidate)) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  adaptPlanExecutionEvidenceForValidationSpec,
  buildPlanTaskEvidenceAudit,
  reconcilePlanTaskCompletion,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/workflowModels.ts"));
const {
  createPlanExecutionEvidenceEntry,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planEvidence.ts"));
const {
  evaluateApprovedPlanExecution,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "tests/e2e/harness/planExecutionEvaluation.ts"));

function typedTask(validation, overrides = {}) {
  return {
    id: "plan-contract:v1",
    text: "Execute reviewed validation V1",
    status: "pending",
    claimedStatus: "pending",
    executionKind: "validation",
    requirementRef: "G1",
    validationRef: "V1",
    evidence: validation.kind === "finite_command"
      ? [{ kind: "cmd", value: validation.command }]
      : validation.kind === "browser_interaction"
      ? [{ kind: "browser_dom", value: validation.assertions[0]?.target || "browser", requiresInteraction: true }]
      : validation.kind === "desktop_interaction"
      ? [{ kind: "tauri_required", value: validation.assertions[0]?.target || "desktop" }]
      : [{ kind: "text", value: validation.target || validation.note || "validation" }],
    validation: [{ ...validation, id: validation.id || "V1" }],
    evidenceStatus: "missing",
    ...overrides,
  };
}

function bindValidationEvidence(entry, task, createdAt = 1) {
  return {
    ...entry,
    phase: "validation",
    operationId: task.validationRef,
    obligationIds: [task.validationRef],
    planTaskId: task.id,
    requirementRef: task.requirementRef,
    createdAt,
  };
}

function finiteSpec(overrides = {}) {
  const command = overrides.command || "npm test";
  return {
    id: "V1",
    kind: "finite_command",
    acceptance: "required",
    command,
    cwd: ".",
    capability: "test",
    segments: [{ command, connector: "start", role: "validator", capability: "test" }],
    ...overrides,
  };
}

function browserSpec(kind = "browser_interaction") {
  return {
    id: "V1",
    kind,
    acceptance: "required",
    actions: [{ id: "save", kind: "click", target: "#save-button" }],
    assertions: [{ kind: "text", target: "#status", afterActionId: "save", expected: "saved" }],
    requireCausalAssertion: true,
  };
}

function interactionResult({ actionTarget = "#save-button", assertionTarget = "#status", actual = "saved" } = {}) {
  return JSON.stringify({
    ok: true,
    actions: [{ id: "save", kind: "click", target: actionTarget, ok: true, interaction: true }],
    assertions: [{
      kind: "text",
      target: assertionTarget,
      actual,
      passed: true,
      afterActionId: "save",
      beforePassed: false,
      changedAfterAction: true,
      causallyLinked: true,
    }],
    pageErrors: [],
    consoleErrors: [],
  });
}

test("arbitrary text never becomes a trusted generic assertion result", () => {
  const spec = {
    id: "V1",
    kind: "assertion",
    acceptance: "required",
    target: "runtime:V1",
    matcher: "runtime_result",
    producer: "runtime_evidence_ledger",
  };
  const task = typedTask(spec);
  const arbitraryText = {
    id: "text-1",
    kind: "text",
    value: "runtime:V1 passed",
    target: "runtime:V1",
    sourceTool: "assistant_text",
    phase: "validation",
    operationId: "V1",
    obligationIds: ["V1"],
    outcome: { status: "succeeded" },
    createdAt: 1,
  };

  assert.deepEqual(adaptPlanExecutionEvidenceForValidationSpec({
    task,
    spec,
    evidenceLedger: [arbitraryText],
  }), []);
  const audited = reconcilePlanTaskCompletion([], [task], [arbitraryText])[0];
  assert.notEqual(audited.status, "completed");
  assert.notEqual(audited.evidenceStatus, "satisfied");
});

test("advisory typed validation remains visible without blocking automation", () => {
  const task = typedTask({
    id: "V1",
    kind: "advisory",
    acceptance: "advisory",
    note: "Review optional visual polish",
    owner: "user",
  });
  const audit = buildPlanTaskEvidenceAudit({ tasks: [task], evidenceLedger: [] });

  assert.equal(audit.acceptedCompletion, true);
  assert.equal(audit.allTrustedComplete, false);
  assert.equal(audit.pendingExternalValidation, true);
  assert.equal(audit.remainingTasks.length, 0);
});

