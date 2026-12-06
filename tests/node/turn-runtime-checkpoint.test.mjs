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
      for (const candidate of [basePath, `${basePath}.ts`, path.join(basePath, "index.ts")]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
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

const canonicalRuntime = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/turnRuntimeContract.ts"),
);
const checkpointRuntime = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/turnRuntimeCheckpoint.ts"),
);
const collaboration = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/collaborationWorkItems.ts"),
);
const closureReceipts = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/subagentClosureReceipts.ts"),
);

const turn = Object.freeze({
  workspaceKey: "/workspace/project",
  sessionKey: "/workspace/project:7",
  sessionEpoch: "epoch-7",
  clientSubmissionId: "submission-7",
  turnId: "turn-7",
});
const run = Object.freeze({
  sessionKey: turn.sessionKey,
  sessionEpoch: turn.sessionEpoch,
  turnId: turn.turnId,
  runId: "run-7",
  parentRunId: null,
  attemptId: "attempt-7",
});

function apply(state, type, fields, at = state.lastEventAt + 1) {
  const result = canonicalRuntime.reduceCanonicalTurnRuntime(state, {
    schemaVersion: canonicalRuntime.TURN_RUNTIME_CONTRACT_SCHEMA_VERSION,
    type,
    sequence: state.nextSequence,
    at,
    ...fields,
  });
  assert.equal(result.disposition, "applied", result.reason);
  return result.state;
}

function runningCanonical(strategy = "plan") {
  const admitted = canonicalRuntime.createCanonicalTurnRuntime({
    turn,
    strategy,
    admittedAt: 100,
  });
  return apply(admitted, "run.started", {
    run,
    phase: strategy === "plan" ? "planning" : "preparing",
  }, 101);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test("checkpoint v2 migrates v1 collaboration state and rejects unknown schemas or owners", () => {
  const checkpoint = checkpointRuntime.createTurnRuntimeCheckpoint({
    canonical: runningCanonical(),
    updatedAt: 102,
  });
  const exactOwner = {
    workspaceKey: turn.workspaceKey,
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
  };

  assert.ok(checkpointRuntime.normalizeTurnRuntimeCheckpoint(checkpoint, {
    expectedOwner: exactOwner,
  }));
  assert.equal(checkpointRuntime.normalizeTurnRuntimeCheckpoint({
    ...checkpoint,
    schemaVersion: "turn-runtime-checkpoint.v3",
  }), null);
  const legacy = clone(checkpoint);
  legacy.schemaVersion = "turn-runtime-checkpoint.v1";
  delete legacy.planning.collaborationLedger;
  const migrated = checkpointRuntime.normalizeTurnRuntimeCheckpoint(legacy, {
    expectedOwner: exactOwner,
    coldRestore: true,
    now: 200,
  });
  assert.equal(migrated?.schemaVersion, "turn-runtime-checkpoint.v2");
  assert.deepEqual(migrated?.planning.collaborationLedger.entries, []);
  assert.equal(
    migrated?.input.admittedUserContext.subagentRequirement,
    "optional",
    "legacy checkpoints default to optional collaboration instead of inventing a user requirement",
  );
  const circular = { ...checkpoint };
  circular.self = circular;
  assert.equal(
    checkpointRuntime.normalizeTurnRuntimeCheckpoint(circular),
    null,
    "cyclic data is not a JSON-safe durable checkpoint",
  );
  assert.equal(checkpointRuntime.normalizeTurnRuntimeCheckpoint({
    ...checkpoint,
    unknownOversizedPayload: "x".repeat(1_048_577),
  }), null);
  assert.equal(checkpointRuntime.normalizeTurnRuntimeCheckpoint(checkpoint, {
    expectedOwner: { ...exactOwner, sessionEpoch: "epoch-stale" },
  }), null);

  const tampered = clone(checkpoint);
  tampered.canonical.run.phase = "executing";
  assert.equal(
    checkpointRuntime.normalizeTurnRuntimeCheckpoint(tampered),
    null,
    "a projected state that disagrees with its event ledger must fail closed",
  );

  assert.deepEqual(checkpointRuntime.normalizeTurnRuntimeCheckpointMap({
    [turn.turnId]: checkpoint,
  }, {
    expectedSessionKey: turn.sessionKey,
    expectedSessionEpoch: "epoch-stale",
    expectedWorkspaceKey: turn.workspaceKey,
    coldRestore: true,
    now: 200,
  }), {});
});

test("cold restart pauses a running Run without manufacturing execution authority", () => {
  const checkpoint = checkpointRuntime.createTurnRuntimeCheckpoint({
    canonical: runningCanonical("execute"),
    updatedAt: 102,
  });
  const restored = checkpointRuntime.normalizeTurnRuntimeCheckpoint(checkpoint, {
    expectedOwner: {
      workspaceKey: turn.workspaceKey,
      sessionKey: turn.sessionKey,
      sessionEpoch: turn.sessionEpoch,
      turnId: turn.turnId,
    },
    coldRestore: true,
    now: 200,
  });

  assert.ok(restored);
  assert.equal(restored.revision, checkpoint.revision + 1);
  assert.equal(restored.canonical.run.status, "paused");
  assert.equal(restored.canonical.run.pause.kind, "recoverable");
  assert.equal(restored.canonical.run.pause.reason, "application_restarted");
  assert.equal(restored.canonical.turn.status, "open");
  assert.deepEqual(restored.canonical.events.map((event) => event.type), [
    "turn.admitted",
    "run.started",
    "run.paused",
  ]);
});

