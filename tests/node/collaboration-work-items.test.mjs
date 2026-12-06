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
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && /\.tsx?$/.test(candidate)) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(
    module.exports,
    module,
    runtimeRequire,
  );
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const collaboration = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/collaborationWorkItems.ts"),
);
const subagents = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/subagents.ts"),
);

function workItem(id, overrides = {}) {
  const normalized = collaboration.normalizeCollaborationWorkItemDraft({
    collaborationTaskId: id,
    draft: {
      taskKey: "title-display-chain",
      taskKind: "explore",
      objective: "Trace how the editor title renders unsaved document state.",
      delegationReason: "This causal chain can be investigated independently.",
      successCriteria: "Identify the state owner\nIdentify the render projection",
      expectedOutput: "Source-backed causal chain with exact symbols.",
      requiredPaths: "",
      allowedPaths: "src/main.js",
      accessMode: "read",
      ...overrides,
    },
  });
  assert.equal(normalized.ok, true);
  return normalized.workItem;
}

test("semantic fingerprints ignore leases while preserving task meaning", () => {
  const first = workItem("task-1", { allowedPaths: "src/main.js" });
  const second = workItem("task-2", { allowedPaths: "src/components/toolbar.js" });
  const distinct = workItem("task-3", {
    taskKey: "save-dialog-chain",
    objective: "Trace why opening a local markdown file triggers a save dialog.",
  });
  assert.equal(first.semanticFingerprint, second.semanticFingerprint);
  assert.notEqual(first.semanticFingerprint, distinct.semanticFingerprint);
});

test("a complete work item contract is required before scheduling", () => {
  const invalid = collaboration.normalizeCollaborationWorkItemDraft({
    collaborationTaskId: "task-invalid",
    draft: {
      objective: "Parent objective copied verbatim",
      allowedPaths: "src",
    },
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual(
    new Set(invalid.missingFields),
    new Set([
      "task_key",
      "task_kind",
      "delegation_reason",
      "success_criteria",
      "expected_output",
      "required_paths",
      "access_mode",
    ]),
  );

  const missingRuntimeIdentity = collaboration.normalizeCollaborationWorkItemDraft({
    collaborationTaskId: "",
    draft: {
      taskKey: "runtime-id-check",
      taskKind: "explore",
      objective: "Inspect an independent runtime identity.",
      delegationReason: "The scheduler owns this identity.",
      successCriteria: "Return a task-owned observation.",
      expectedOutput: "One evidence record.",
      requiredPaths: "",
      allowedPaths: "src/main.js",
      accessMode: "read",
    },
  });
  assert.equal(missingRuntimeIdentity.ok, false);
  assert.deepEqual(missingRuntimeIdentity.missingFields, [
    "collaboration_task_id",
  ]);
});

test("cold restore archives an unclosed terminal record without losing its outcome", () => {
  const item = workItem("task-cold-terminal");
  const restored = collaboration.normalizeCollaborationLedger({
    schemaVersion: collaboration.COLLABORATION_LEDGER_SCHEMA_VERSION,
    parentTurnId: "turn-cold-terminal",
    entries: [{
      workItem: item,
      parentTurnId: "turn-cold-terminal",
      subagentId: "agent-cold-terminal",
      runId: "run-cold-terminal",
      state: "completed",
      terminalState: "completed",
      evidenceReceiptIds: ["receipt-cold-terminal"],
      createdAt: 10,
      updatedAt: 20,
    }],
    updatedAt: 20,
  }, {
    parentTurnId: "turn-cold-terminal",
    coldRestore: true,
    now: 30,
  });
  assert.equal(restored.entries[0].state, "closed");
  assert.equal(restored.entries[0].terminalState, "completed");
  assert.equal(restored.entries[0].closedAt, 30);
});

test("late events cannot reactivate or contaminate a closed one-shot identity", () => {
  const baseSnapshot = {
    id: "agent-event-fence",
    collaborationTaskId: "task-event-first",
    parentTurnId: "turn-event-fence",
    threadId: "thread-event-fence",
    name: "Event Fence",
    role: "investigator",
    objective: "Inspect one immutable task.",
    runId: "run-event-first",
    parentRunId: "run-parent",
    status: "queued",
    profile: "local",
    provider: "provider",
    model: "model",
    createdAt: 10,
    updatedAt: 10,
  };
  const events = [{
    type: "subagent.created",
    threadId: "thread-event-fence",
    turnId: "turn-event-fence",
    timestampMs: 10,
    collaborationTaskId: "task-event-first",
    subagentId: "agent-event-fence",
    runId: "run-event-first",
    parentRunId: "run-parent",
    subagent: baseSnapshot,
  }, {
    type: "subagent.closed",
    threadId: "thread-event-fence",
    turnId: "turn-event-fence",
    timestampMs: 20,
    collaborationTaskId: "task-event-first",
    subagentId: "agent-event-fence",
    runId: "run-event-first",
    parentRunId: "run-parent",
    closedAt: 20,
    reason: "canceled",
  }, {
    type: "subagent.updated",
    threadId: "thread-event-fence",
    turnId: "turn-event-fence",
    timestampMs: 25,
    collaborationTaskId: "task-event-first",
    subagentId: "agent-event-fence",
    runId: "run-event-first",
    parentRunId: "run-parent",
    patch: { status: "running", updatedAt: 25 },
  }, {
    type: "subagent.created",
    threadId: "thread-event-fence",
    turnId: "turn-event-fence",
    timestampMs: 30,
    collaborationTaskId: "task-event-second",
    subagentId: "agent-event-fence",
    runId: "run-event-second",
    parentRunId: "run-parent",
    subagent: {
      ...baseSnapshot,
      collaborationTaskId: "task-event-second",
      runId: "run-event-second",
      createdAt: 30,
      updatedAt: 30,
    },
  }, {
    type: "subagent.updated",
    threadId: "thread-event-fence",
    turnId: "turn-event-fence",
    timestampMs: 40,
    collaborationTaskId: "task-event-second",
    subagentId: "agent-event-fence",
    runId: "run-event-second",
    parentRunId: "run-parent",
    patch: { status: "running", updatedAt: 40 },
  }];
  const projected = subagents.projectSubagentRuns(events);
  assert.equal(projected.length, 1);
  assert.equal(projected[0].collaborationTaskId, "task-event-first");
  assert.equal(projected[0].runId, "run-event-first");
  assert.equal(projected[0].status, "canceled");
});

test("subagent panel facts come from structured lifecycle events, not mutable patch counters", () => {
  const identity = {
    threadId: "thread-projection-facts",
    turnId: "turn-projection-facts",
    collaborationTaskId: "task-projection-facts",
    subagentId: "agent-projection-facts",
    runId: "run-projection-facts",
    parentRunId: "run-parent",
  };
  const closureAudit = {
    schemaVersion: subagents.SUBAGENT_CLOSURE_SCHEMA_VERSION,
    owner: {
      agentKind: "subagent",
      threadId: identity.threadId,
      parentTurnId: identity.turnId,
      collaborationTaskId: identity.collaborationTaskId,
      subagentId: identity.subagentId,
      runId: identity.runId,
      parentRunId: identity.parentRunId,
    },
    scopeKey: "projection-facts",
    status: "degraded",
    state: "partial",
    remainingWork: "Parent must finish the final validation.",
    observationCount: 3,
    substantiveEvidenceCount: 2,
    acceptedEvidenceToolCallIds: ["child-call-1", "child-call-2"],
    requiredPaths: ["src/main.ts"],
    coveredPaths: ["src/main.ts"],
    failedPaths: [],
    uncoveredPaths: [],
    reasonCode: "child_deadline_after_evidence",
    reason: "The child lifecycle deadline was reached after evidence was collected.",
  };
  const events = [{
    type: "subagent.created",
    ...identity,
    timestampMs: 10,
    subagent: {
      id: identity.subagentId,
      collaborationTaskId: identity.collaborationTaskId,
      parentTurnId: identity.turnId,
      threadId: identity.threadId,
      name: "Projection facts",
      role: "reviewer",
      objective: "Review the final mutation.",
      scopeKey: "projection-facts",
      runId: identity.runId,
      parentRunId: identity.parentRunId,
      status: "queued",
      profile: "local",
      provider: "provider",
      model: "model",
      createdAt: 10,
      updatedAt: 10,
    },
  }, {
    type: "subagent.updated",
    ...identity,
    timestampMs: 20,
    patch: {
      status: "degraded",
      updatedAt: 20,
      completedAt: 20,
      evidenceCount: 99,
      observationCount: 99,
      error: "调查未完成",
      closureState: "partial",
      closureAudit,
    },
  }, {
    type: "subagent.completed",
    ...identity,
    timestampMs: 21,
    completedAt: 21,
    status: "degraded",
  }, {
    type: "subagent.handed_back",
    ...identity,
    timestampMs: 22,
    reason: "memory_pressure_after_evidence",
    evidenceCount: 2,
    remainingWork: "Parent must finish the final validation.",
  }];

  const [projected] = subagents.projectSubagentRuns(events);
  assert.equal(projected.childEvidenceCount, 2);
  assert.equal(projected.returnedCount, 1);
  assert.equal(projected.deliveredCount, 0);
  assert.equal(projected.adoptedCount, 0);
  assert.deepEqual(projected.terminalReason, {
    code: "subagent_handed_back",
    detail: "memory_pressure_after_evidence",
  });
  assert.notEqual(projected.terminalReason.detail, projected.error);
});

test("inherited or unproven patch evidence is not projected as child output", () => {
  const events = [{
    type: "subagent.created",
    threadId: "thread-inherited",
    turnId: "turn-inherited",
    timestampMs: 10,
    subagentId: "agent-inherited",
    subagent: {
      id: "agent-inherited",
      parentTurnId: "turn-inherited",
      threadId: "thread-inherited",
      name: "Inherited context reviewer",
      role: "reviewer",
      objective: "Review using parent context.",
      status: "queued",
      profile: "local",
      provider: "provider",
      model: "model",
      createdAt: 10,
      updatedAt: 10,
    },
  }, {
    type: "subagent.updated",
    threadId: "thread-inherited",
    turnId: "turn-inherited",
    timestampMs: 20,
    subagentId: "agent-inherited",
    patch: {
      status: "running",
      updatedAt: 20,
      evidenceCount: 7,
      observationCount: 7,
    },
  }];

  const [projected] = subagents.projectSubagentRuns(events);
  assert.equal(projected.childEvidenceCount, 0);
  assert.equal(projected.returnedCount, 0);
  assert.equal(projected.deliveredCount, 0);
  assert.equal(projected.adoptedCount, 0);
});
