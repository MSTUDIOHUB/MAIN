import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTs(sourcePath, customMocks = null) {
  const normalized = path.resolve(sourcePath);
  if (!customMocks && moduleCache.has(normalized)) return moduleCache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalized,
  }).outputText;
  const mod = { exports: {} };
  if (!customMocks) moduleCache.set(normalized, mod.exports);
  const runtimeRequire = (specifier) => {
    if (customMocks && Object.prototype.hasOwnProperty.call(customMocks, specifier)) {
      return customMocks[specifier];
    }
    if (specifier === "@tauri-apps/api/core") {
      return { invoke: async () => { throw new Error("unexpected invoke in unit test"); } };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { listen: async () => () => {} };
    }
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTs(candidate, customMocks);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(mod.exports, mod, runtimeRequire);
  if (!customMocks) moduleCache.set(normalized, mod.exports);
  return mod.exports;
}

const runtimeV2 = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"));
const executionContractLib = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/executionContract.ts"));
const executionContractStore = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionContract.ts"));
const validationContract = loadTs(path.join(workspaceRoot, "src/lib/validationContract.ts"));
const unityCompilation = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/unityCompilation.ts"));
const executionOutcome = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionOutcome.ts"));
const terminalFacts = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/terminalFacts.ts"));
const projection = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/projection.ts"));
const cancelProjection = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/cancelProjection.ts"));
const carryover = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/sessionSourceCarryover.ts"));
const correctiveMutation = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/correctiveMutationPolicy.ts"));
const mutationRejection = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionMutationRejection.ts"));
const feedback = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderFeedback.ts"));
const effectFacts = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderEffectFacts.ts"));
const omlxCompat = loadTs(path.join(workspaceRoot, "src/lib/omlxOutboundCacheCompatibility.ts"));
const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));

const SHA_1 = "sha256-" + "1".repeat(64);
const SHA_2 = "sha256-" + "2".repeat(64);
const SHA_3 = "sha256-" + "3".repeat(64);

function makeIdentity(turnId = "turn-reg", runId = "run-reg") {
  const turn = {
    workspaceKey: "/repo",
    sessionKey: "session-reg",
    sessionEpoch: "epoch-reg",
    clientSubmissionId: `sub-${turnId}`,
    turnId,
  };
  const run = {
    workspaceKey: "/repo",
    sessionKey: "session-reg",
    sessionEpoch: "epoch-reg",
    turnId,
    runId,
    attemptId: `${runId}-attempt-1`,
    parentRunId: null,
  };
  return { turn, run };
}

function buildInlinePythonCheck(targetLength) {
  const header = 'python3 -c "\nimport pathlib, sys\nerrors = []\n';
  const line = "  if False: errors.append('ok')\n";
  const footer = 'if len(errors) > 0:\n    sys.exit(1)\n"';
  const bodyBudget = Math.max(40, targetLength - header.length - footer.length - "if True:\n".length);
  const repeats = Math.max(1, Math.floor(bodyBudget / line.length));
  let cmd = header + "if True:\n" + line.repeat(repeats);
  const padNeeded = Math.max(0, targetLength - cmd.length - footer.length);
  if (padNeeded > 0) {
    cmd += "  # " + "x".repeat(Math.max(0, padNeeded - 5)) + "\n";
  }
  cmd += footer;
  return cmd;
}

test("contract admission preserves verbatim 2055- and 1101-char commands, admits 18/32 changes, atomically rejects overflows, and restores legacy 16-item checkpoints", () => {
  const schemaProps = executionContractStore.RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL.function.parameters.properties;
  assert.equal(schemaProps.changes.maxItems, 32);
  assert.equal(schemaProps.root_causes.maxItems, 24);
  assert.equal(schemaProps.validations.items.properties.command.maxLength, 4096);

  const cmd2055 = buildInlinePythonCheck(2055);
  const cmd1101 = buildInlinePythonCheck(1101);
  assert.equal(cmd2055.length, 2055);
  assert.equal(cmd1101.length, 1101);
  assert.equal(validationContract.analyzeValidationCommand(cmd2055).spec?.capability, "inline_assertion");
  assert.equal(validationContract.analyzeValidationCommand(cmd1101).spec?.capability, "inline_assertion");
  assert.equal(validationContract.analyzeValidationCommand('npm run lint &&\nnpm test').spec?.kind, "finite_command");

  const { turn, run } = makeIdentity("turn-c1", "run-c1");
  const evidence = Array.from({ length: 32 }, (_, idx) => ({
    id: `E${idx + 1}`,
    kind: "source",
    target: `Assets/Mod/File${idx + 1}.cs`,
    version: SHA_1,
  }));
  const aggregate = {
    schemaVersion: runtimeV2.RUNTIME_V2_AGGREGATE_SCHEMA_VERSION,
    turn,
    run: { identity: run, status: "running", phase: "observing", terminalOutcome: null },
    strategy: "execute",
    phase: "observing",
    objective: { text: "Fix all files", acceptanceCriteria: ["All checks pass"] },
    evidence,
    events: evidence.map((ev, idx) => ({
      schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: idx + 1,
      eventId: `ev-${idx + 1}`,
      at: 1000 + idx,
      run,
      type: "observation.recorded",
      evidence: ev,
    })),
    pendingToolCalls: [],
    scheduledCommands: [],
    subagents: [],
    recovery: { attempts: 0, exhausted: null },
    terminalOutcome: null,
    nextSequence: evidence.length + 1,
    updatedAt: 2000,
  };

  // 18-change admission including 2 .cs test files at indices 16 and 17
  const changes18 = Array.from({ length: 18 }, (_, idx) => ({
    operation: idx >= 16 ? "create" : "modify",
    targets: [idx >= 16 ? `Assets/Tests/EditMode/Test${idx - 15}.cs` : `Assets/Mod/File${idx + 1}.cs`],
    change: `Update component ${idx + 1}`,
    expected_outcome: `Target ${idx + 1} updated`,
  }));
  const admitted18 = executionContractStore.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      summary: "Complete 18-change fix",
      root_causes: ["Root cause 1"],
      changes: changes18,
      validations: [
        { kind: "finite_command", command: cmd2055, expected_outcome: "Static invariants hold" },
        { kind: "finite_command", command: cmd1101, expected_outcome: "Secondary invariants hold" },
      ],
    },
  });
  assert.equal(admitted18.allowed, true);
  assert.equal(admitted18.contract.changes.length, 18);
  assert.equal(admitted18.contract.changes[16].targets[0], "Assets/Tests/EditMode/Test1.cs");
  assert.equal(admitted18.contract.changes[17].targets[0], "Assets/Tests/EditMode/Test2.cs");
  assert.equal(admitted18.contract.validations[0].command, cmd2055);
  assert.equal(admitted18.contract.validations[1].command, cmd1101);

  // Full 32 changes + 24 root causes admitted
  const admitted32 = executionContractStore.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      summary: "Complete 32-change fix",
      root_causes: Array.from({ length: 24 }, (_, idx) => `Cause ${idx + 1}`),
      changes: Array.from({ length: 32 }, (_, idx) => ({
        operation: "modify",
        targets: [`Assets/Mod/File${idx + 1}.cs`],
        change: `Change ${idx + 1}`,
        expected_outcome: `Outcome ${idx + 1}`,
      })),
      validations: [{ kind: "finite_command", command: cmd2055, expected_outcome: "Pass" }],
    },
  });
  assert.equal(admitted32.allowed, true);
  assert.equal(admitted32.contract.changes.length, 32);
  assert.equal(admitted32.contract.rootCauses.length, 24);

  // Atomic rejections name exact fields
  const tooManyChanges = executionContractStore.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      summary: "Overflow",
      root_causes: ["Cause 1"],
      changes: [
        ...changes18,
        ...Array.from({ length: 15 }, (_, idx) => ({
          operation: "create",
          targets: [`Assets/Extra/F${idx}.cs`],
          change: "Extra",
          expected_outcome: "Done",
        })),
      ],
      validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Pass" }],
    },
  });
  assert.equal(tooManyChanges.allowed, false);
  assert.match(tooManyChanges.reason, /`changes`.*32/);

  const badTarget = executionContractStore.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      summary: "Bad target",
      root_causes: ["Cause 1"],
      changes: [
        changes18[0],
        { operation: "modify", targets: ["../outside/Escape.cs"], change: "Bad", expected_outcome: "No" },
      ],
      validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Pass" }],
    },
  });
  assert.equal(badTarget.allowed, false);
  assert.match(badTarget.reason, /`changes\[1\]\.targets\[0\]`/);

  const tooLongCommand = executionContractStore.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      summary: "Too long cmd",
      root_causes: ["Cause 1"],
      changes: [changes18[0]],
      validations: [{ kind: "finite_command", command: 'python3 -c "' + "a".repeat(4100) + '"', expected_outcome: "Pass" }],
    },
  });
  assert.equal(tooLongCommand.allowed, false);
  assert.match(tooLongCommand.reason, /`validations\[0\]\.command`.*4096/);

  // Versioned receipt restore preserves all 18 + verbatim command; legacy unversioned restores original 16-item cap
  const rawArgs18 = {
    summary: "18 changes",
    root_causes: ["C1"],
    changes: changes18,
    validations: [{ kind: "finite_command", command: cmd2055, expected_outcome: "Pass" }],
  };
  const v2ModelContent = executionContractLib.serializeRuntimeV2ExecutionContractReceipt({
    revision: 1,
    contract: admitted18.contract,
  });
  const baseCommand = {
    idempotencyKey: "cmd-contract-1",
    kind: "execute_tool",
    phase: "observing",
    run,
    payload: { toolCallId: "tc-1", toolName: "record_execution_contract", arguments: rawArgs18 },
  };
  const v2Aggregate = {
    ...aggregate,
    events: [
      ...aggregate.events,
      { schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 40, eventId: "sched-1", at: 3000, run, type: "command.scheduled", command: baseCommand },
      { schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 41, eventId: "comp-1", at: 3001, run, type: "tool.completed", idempotencyKey: "cmd-contract-1", status: "succeeded", evidence: [], modelContent: v2ModelContent },
    ],
  };
  const restoredV2 = executionContractLib.deriveRuntimeV2ExecutionContract(v2Aggregate);
  assert.equal(restoredV2.changes.length, 18);
  assert.equal(restoredV2.validations[0].command, cmd2055);

  const legacyAggregate = {
    ...aggregate,
    events: [
      ...aggregate.events,
      { schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 40, eventId: "sched-1", at: 3000, run, type: "command.scheduled", command: baseCommand },
      { schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 41, eventId: "comp-1", at: 3001, run, type: "tool.completed", idempotencyKey: "cmd-contract-1", status: "succeeded", evidence: [], modelContent: JSON.stringify({ status: "execution_contract_recorded", revision: 1 }) },
    ],
  };
  const restoredLegacy = executionContractLib.deriveRuntimeV2ExecutionContract(legacyAggregate);
  assert.equal(restoredLegacy.changes.length, 16, "legacy unversioned checkpoint retains its original 16-item admitted scope");
});

test("multi-file contract stays in acting until last target, auto-validates, settles project_fragment as partial without conclude, and renders single cancel summary", async () => {
  const { turn, run } = makeIdentity("turn-frag", "run-frag");
  let state = runtimeV2.transition(null, {
    schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 0,
    eventId: "ev-0",
    at: 1000,
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Fix two Unity files",
    constraints: [],
    acceptanceCriteria: ["All checks pass"],
    acceptanceCriterionIds: ["criterion-user-objective"],
  });
  const append = (type, fields) => {
    state = runtimeV2.transition(state, {
      schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: state.nextSequence,
      eventId: `ev-${state.nextSequence}`,
      at: 1000 + state.nextSequence,
      run,
      type,
      ...fields,
    });
  };
  append("run.started", { phase: "acting" });
  append("observation.recorded", { evidence: { id: "E1", kind: "source", target: "Assets/A.cs", version: SHA_1 } });
  append("observation.recorded", { evidence: { id: "E2", kind: "source", target: "Assets/B.cs", version: SHA_1 } });
  const contractCmd = {
    idempotencyKey: "contract-key",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: {
      toolCallId: "contract-call",
      toolName: "record_execution_contract",
      arguments: {
        summary: "Fix A.cs and B.cs",
        root_causes: ["Both files need fix"],
        changes: [
          { operation: "modify", targets: ["Assets/A.cs"], change: "Fix A", expected_outcome: "A fixed" },
          { operation: "modify", targets: ["Assets/B.cs"], change: "Fix B", expected_outcome: "B fixed" },
        ],
        validations: [
          { kind: "finite_command", command: 'python3 -c "assert 1 == 1"', expected_outcome: "Static check passes" },
        ],
      },
    },
  };
  append("command.scheduled", { command: contractCmd });
  append("tool.completed", { idempotencyKey: "contract-key", status: "succeeded", evidence: [] });

  // Commit first target A.cs while B.cs is still pending -> must stay in acting!
  const editACmd = {
    idempotencyKey: "edit-a",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolCallId: "tc-edit-a", toolName: "replace_in_file", arguments: { path: "Assets/A.cs" } },
  };
  append("command.scheduled", { command: editACmd });
  append("tool.completed", {
    idempotencyKey: "edit-a",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: "M1", kind: "mutation", target: "Assets/A.cs", version: SHA_2, previousVersion: SHA_1 }],
  });
  const classifier = { isMutationToolName: (n) => n === "replace_in_file" || n === "write_file" };
  assert.equal(runtimeV2.decideRuntimeV2ExecutePhaseTransition(state, classifier), null);
  assert.equal(runtimeV2.decideNextCommands(state)[0].payload.mode, "execute");

  // Run intermediate check while B.cs is still pending -> executes cleanly, no premature transition
  const midCheck = {
    idempotencyKey: "mid-check",
    kind: "execute_validation",
    phase: "acting",
    run,
    payload: { toolCallId: "tc-mid", toolName: "run_command", arguments: { command: 'python3 -c "assert 1 == 1"' } },
  };
  append("command.scheduled", { command: midCheck });
  append("validation.completed", {
    idempotencyKey: "mid-check",
    passed: true,
    evidence: [{ id: "V1", kind: "validation", target: 'python3 -c "assert 1 == 1"', version: "passed" }],
    presentation: { toolName: "run_command", target: 'python3 -c "assert 1 == 1"' },
  });

  // Cancel mid-contract (A.cs done, B.cs pending, 0/1 contract validations run) -> single final cancel projection with contract facts!
  let midCheckpoint = runtimeV2.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
  const cancelState = {
    config: { language: "zh", activeProfile: "local", local: { provider: "oMLX", model: "fixture", endpoint: "http://127.0.0.1:8000/v1" }, cloud: {}, cloudServers: [] },
    currentTurnId: turn.turnId,
    harnessRunMarker: { sessionKey: turn.sessionKey, turnId: turn.turnId, runId: run.runId, status: "running" },
    taskFlow: [],
    runtimeEvents: [],
    conversationTurns: [],
    agentMessages: [],
    runtimeV2Checkpoints: { [turn.turnId]: midCheckpoint },
  };
  const cancelLogs = [];
  const canceled = await cancelProjection.projectRuntimeV2CanceledTurn({
    state: cancelState,
    sessionKey: turn.sessionKey,
    turnId: turn.turnId,
    runId: run.runId,
    reason: "user_cancelled",
    message: "用户已停止本轮执行。",
    nextTaskId: (() => { let n = 0; return () => ++n; })(),
    nowMs: () => 5000,
    log: (event, data) => cancelLogs.push({ event, data }),
  });
  assert.equal(
    cancelLogs.filter((l) => l.event === "runtime_v2_projection_published" && l.data?.audience === "final").length,
    1,
    "exactly one final cancel projection published without duplicate skip",
  );
  const { analyzeAgentRuntimeEvents } = await import("../../scripts/analyze-agent-runtime-log.mjs");
  const cancelMetrics = analyzeAgentRuntimeEvents(cancelLogs.map(({ event, data }) => ({
    event: `store.${event}`, timestamp: "5000", payload: data,
  }))).runs.find(entry => entry.runId === run.runId);
  assert.equal(cancelMetrics.validationPassRatio, "0/1");
  assert.equal(cancelMetrics.executionContractCommittedTargetCount, 1);
  assert.equal(cancelMetrics.executionContractPendingTargetCount, 1);
  const cancelFinalBlocks = canceled.state.taskFlow.filter((b) => b.turnId === turn.turnId && b.visibility === "assistant_final");
  assert.equal(cancelFinalBlocks.length, 1);
  assert.match(cancelFinalBlocks[0].content, /Assets\/A\.cs/);
  assert.match(cancelFinalBlocks[0].content, /Assets\/B\.cs/);
  assert.match(cancelFinalBlocks[0].content, /0\/1/);

  // Continue non-canceled path: commit second target B.cs -> invalidates earlier midCheck and transitions acting -> validating!
  const editBCmd = {
    idempotencyKey: "edit-b",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolCallId: "tc-edit-b", toolName: "replace_in_file", arguments: { path: "Assets/B.cs" } },
  };
  append("command.scheduled", { command: editBCmd });
  append("tool.completed", {
    idempotencyKey: "edit-b",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: "M2", kind: "mutation", target: "Assets/B.cs", version: SHA_3, previousVersion: SHA_1 }],
  });
  const toValidating = runtimeV2.decideRuntimeV2ExecutePhaseTransition(state, classifier);
  assert.deepEqual(toValidating, { from: "acting", to: "validating", reason: "mutation_committed" });
  append("phase.changed", { phase: "validating", reason: "all targets written" });

  // Verify uncompiled Unity targets accumulated BOTH A.cs and B.cs!
  const compileCmd = runtimeV2.decideNextCommands(state, { checkUnityCompilation: true })[0];
  assert.equal(compileCmd.payload.toolName, "unity_compile_project");
  assert.deepEqual(unityCompilation.deriveUnityCompilation(state).targets, ["Assets/A.cs", "Assets/B.cs"]);
  append("command.scheduled", { command: compileCmd });
  append("tool.completed", {
    idempotencyKey: compileCmd.idempotencyKey,
    status: "blocked",
    modelContent: JSON.stringify({ status: "project_fragment", kind: "csharp" }),
    evidence: [],
  });

  // Next command automatically runs contracted python3 static check
  const nextValCmd = runtimeV2.decideNextCommands(state)[0];
  assert.equal(nextValCmd.kind, "execute_validation");
  assert.equal(nextValCmd.payload.arguments.command, 'python3 -c "assert 1 == 1"');
  append("command.scheduled", { command: nextValCmd });
  append("validation.completed", {
    idempotencyKey: nextValCmd.idempotencyKey,
    passed: true,
    authority: nextValCmd.payload.validationAuthority,
    ...runtimeV2.deriveRuntimeV2ValidationBoundary(state, nextValCmd.payload.validationAuthority.targetPaths),
    evidence: [{ id: "V2", kind: "validation", target: 'python3 -c "assert 1 == 1"', version: "passed" }],
    presentation: { toolName: "run_command", target: 'python3 -c "assert 1 == 1"' },
  });

  // Static check passed, yet project_fragment keeps compilation unresolved -> terminal settles deterministically as partial (NOT success, zero conclude requests)!
  const nextCommands = runtimeV2.decideNextCommands(state);
  assert.notEqual(nextCommands[0]?.payload?.mode, "conclude", "project_fragment never schedules a conclude success summary");
  const settlement = executionOutcome.runtimeV2ExecuteTerminalDecision({
    aggregate: state,
    signal: new AbortController().signal,
    language: "zh",
  });
  assert.equal(settlement.resultKind, "partial");
  assert.match(settlement.resultReason, /project_fragment|编译/);
  const facts = terminalFacts.deriveRuntimeV2TerminalAcceptanceFacts(state);
  assert.equal(facts.unityChecks[0]?.status, "project_fragment");
  const finalProj = projection.buildRuntimeV2FinalProjection(state, "final-frag", settlement.resultKind, settlement.resultReason, undefined, "zh");
  assert.match(finalProj.markdown, /编译未执行/);
});

test("cross-turn carryover excludes query/directory tools, distinguishes missing/changed/optional rules, and mismatch diff surfaces indent & blank-line hints", async () => {
  const { turn: priorTurn, run: priorRun } = makeIdentity("turn-p", "run-p");
  let cp = null;
  let seq = 0;
  let providerRequests = 0;
  const bracketPath = "src/app/[id]/page.tsx";
  const controller = new runtimeV2.RuntimeV2Controller({
    checkpoint: {
      load: async () => cp,
      append: async ({ owner, expectedRevision, event }) => {
        const res = runtimeV2.appendRuntimeV2Checkpoint({ checkpoint: cp, owner, expectedRevision, event });
        if (res.disposition === "committed" || res.disposition === "idempotent") cp = res.checkpoint;
        return res;
      },
      commitEmergencyTerminal: async () => ({ disposition: "conflict", envelope: null }),
    },
    provider: {
      request: async () => ({
        toolCalls: providerRequests++ === 0
          ? [{ id: "tc-grep-1", name: "grep_search", arguments: { pattern: "Foo" } }]
          : [{ id: "tc-read-1", name: "read_file", arguments: { path: bracketPath } }],
        diagnostics: [],
      }),
    },
    tool: {
      execute: async ({ command }) => ({
        schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: 0,
        eventId: `grep-ev-${++seq}`,
        at: 1000 + seq,
        run: priorRun,
        type: "tool.completed",
        idempotencyKey: command.idempotencyKey,
        status: "succeeded",
        evidence: [{ id: `E-tool-${seq}`, kind: "source",
          target: command.payload.toolName === "grep_search" ? "Assets/SearchResult.cs" : bracketPath, version: SHA_1 }],
      }),
    },
    scheduler: { execute: async () => { throw new Error("unused"); } },
    projection: { publish: async () => {} },
    clockId: { now: () => 1000 + (++seq), nextId: (s) => `${s}-${++seq}`, nextIdempotencyKey: ({ run: r, kind }) => `${r.runId}:${kind}:${++seq}` },
  });
  await controller.admit({ turn: priorTurn, run: priorRun, strategy: "execute", objective: "read", initialPhase: "observing" });
  await controller.driveOnce(); // request_model -> toolCalls: [grep_search]
  await controller.driveOnce(); // execute_tool -> grep_search tool.completed
  await controller.driveOnce(); // request_model -> toolCalls: [read_file]
  await controller.driveOnce(); // execute_tool -> read_file tool.completed
  await controller.recordObservation({ id: "E-agents", kind: "source", target: "AGENTS.md", version: SHA_1 });
  await controller.recordObservation({ id: "E-claude", kind: "source", target: "CLAUDE.md", version: SHA_1 });
  await controller.recordObservation({ id: "E-gone", kind: "source", target: "Assets/Deleted.cs", version: SHA_1 });
  await controller.recordObservation({ id: "E-drift", kind: "source", target: "Assets/Changed.cs", version: SHA_1 });
  await controller.recordObservation({ id: "E-ok", kind: "source", target: "Assets/Valid.cs", version: SHA_1 });
  await controller.recordObservation({ id: "E-unavailable", kind: "source", target: "Assets/Locked.cs", version: SHA_1 });
  await controller.finishTerminal("success", "ok");
  const candidates = carryover.collectPriorSessionVersionedSources({
    state: { runtimeV2Checkpoints: { [priorTurn.turnId]: cp } },
    sessionKey: priorTurn.sessionKey,
    workspaceKey: priorTurn.workspaceKey,
    excludeTurnId: "turn-next",
  });
  assert.equal(candidates.some((c) => c.target === "Assets/SearchResult.cs"), false, "grep_search receipts are excluded");
  assert.ok(candidates.some(({ target }) => target === bracketPath), "an exact read preserves the literal bracket path");
  const metadataProbes = [];
  const mockedCarryover = createTsModuleLoader({
    "../../lib/ipc": {
      async readFileWindow(target) {
        if (target === bracketPath || target === "Assets/Valid.cs") return { contentVersion: SHA_1 };
        if (target === "Assets/Changed.cs") return { contentVersion: SHA_2 };
        throw new Error("read failed");
      },
      async getFileMetadata(target) {
        metadataProbes.push(target);
        if (target === "CLAUDE.md") throw new Error("FILE_METADATA_UNAVAILABLE: Permission denied");
        if (target === "Assets/Locked.cs") return { path: target };
        throw "FILE_METADATA_NOT_FOUND: No such file or directory";
      },
    },
  })("src/store/runtimeV2/sessionSourceCarryover.ts");
  const admitted = [];
  let evIdx = 0;
  const carryoverSummary = await mockedCarryover.admitReverifiedSessionSources({
    candidates,
    workspaceKey: "/repo",
    recordObservation: async (ev) => { admitted.push(ev); },
    nextEvidenceId: () => `c-${++evIdx}`,
  });
  assert.equal(carryoverSummary.admittedCount, 2);
  assert.equal(carryoverSummary.missingCount, 1);
  assert.equal(carryoverSummary.changedCount, 1);
  assert.equal(carryoverSummary.optionalRuleAbsentCount, 1);
  assert.equal(carryoverSummary.unavailableCount, 2);
  assert.equal(carryoverSummary.skippedStaleCount, 2);
  assert.deepEqual(admitted.map(({ target }) => target).sort(), ["Assets/Valid.cs", bracketPath]);
  assert.deepEqual(metadataProbes.sort(), ["AGENTS.md", "Assets/Deleted.cs", "Assets/Locked.cs", "CLAUDE.md"]);

  // Mismatch diff hints for stale 4-space indentation + missing blank line vs 8-space file source
  const fileContent = [
    "public class AudioManager {",
    "        private bool _muted;",
    "",
    "        public void Mute() {",
    "            _muted = true;",
    "        }",
    "}",
  ].join("\n");
  const staleSearch = [
    "    private bool _muted;",
    "    public void Mute() {",
    "        _muted = true;",
    "    }",
  ].join("\n");
  const ports = {
    context: { runWorkspace: "/repo" },
    get: () => ({}),
    live: {
      latestProviderActionWindow: null,
      mutationSourceCoverageByToolCallId: new Map([
        ["tc-patch", [{
          target: "Assets/AudioManager.cs",
          version: SHA_1,
          complete: true,
          windows: [{ startLine: 1, endLine: 7, content: fileContent }],
        }]],
      ]),
    },
  };
  const leaseCheck = correctiveMutation.validateRuntimeV2MutationLease({
    ports,
    toolCallId: "tc-patch",
    toolName: "replace_in_file",
    args: { path: "Assets/AudioManager.cs", search_text: staleSearch, replace_text: "// new" },
    target: "Assets/AudioManager.cs",
  });
  assert.equal(leaseCheck.allowed, false);
  const reasonMsg = mutationRejection.runtimeV2MutationLeaseRejectionReason({
    toolName: "replace_in_file",
    unexpectedTargets: leaseCheck.unexpectedTargets,
    leaseTargets: ["Assets/AudioManager.cs"],
    recoveryExcerpt: leaseCheck.recoveryExcerpt,
  });
  assert.match(reasonMsg, /DIFF_HINT: Indentation difference.*4 spaces.*8 spaces/);
  assert.match(reasonMsg, /DIFF_HINT: Blank-line difference/);
  assert.match(reasonMsg, /---CURRENT SOURCE START---/);
});

test("alternative recovery keeps historical findings and recognizes only actual feedback receipts", () => {
  const readCall = { name: "read_file", arguments: { path: "Assets/Foo.cs", start_line: 1, end_line: 20 } };
  const surface = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/providerToolSurface.ts"));
  const identity = surface.runtimeV2ProviderToolCallIdentity(readCall);
  const fb = feedback.runtimeV2RepeatedActionFeedback({
    call: readCall,
    reason: "source_already_visible",
    workspace: "/repo",
    visibleSourceTargets: ["Assets/Foo.cs"],
  });
  assert.match(fb, /^SOURCE_ALREADY_VISIBLE:/);
  const mixedBatchReceipts = feedback.buildRuntimeV2UnexecutedActionReceipts({
    calls: [{ id: "tc-old", ...readCall }, { id: "tc-deferred", name: "grep_search", arguments: { pattern: "new" } }],
    nextId: () => "scoped-call",
    workspace: "/repo",
    sourceAlreadyVisibleIdentities: new Set([identity]),
  });
  assert.equal(mixedBatchReceipts[0].reasonCode, "source_already_visible");
  assert.match(mixedBatchReceipts[0].feedback, /^SOURCE_ALREADY_VISIBLE:/);
  assert.equal(mixedBatchReceipts[1].reasonCode, "provider_batch_deferred");

  const aggregate = {
    events: [{
      type: "provider.responded",
      sequence: 2,
      result: {
        toolCalls: [],
        diagnostics: [],
        actionReceipts: [{ call: { id: "tc-r1", ...readCall }, actionIdentity: identity, status: "rejected", reasonCode: "source_already_visible", feedback: fb, priorFeedbackObserved: false }],
      },
    }],
    evidence: [],
  };
  const pairedResult = (id, name, content) => [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content },
  ];
  const rejectionHeader = `[runtime-v2 rejected action: ${identity}]`;
  const visibleFeedback = pairedResult("tc-r1", "read_file", `${rejectionHeader}\n${fb}`);
  const successMessages = [
    ...pairedResult("tc-source", "read_file", `READ_FILE_RESULT\n// ${rejectionHeader}`),
    ...pairedResult("tc-skill", "load_skill", JSON.stringify({ type: "skill.loaded", content: rejectionHeader })),
    { role: "assistant", content: `Quoted previous feedback: ${rejectionHeader}` },
  ];
  assert.equal(feedback.collectOutboundRejectedActionIdentities(successMessages, aggregate).size, 0);
  assert.equal(feedback.collectOutboundRejectedActionIdentities(visibleFeedback.slice(1), aggregate).size, 0);
  assert.deepEqual([...feedback.collectOutboundRejectedActionIdentities([...successMessages, ...visibleFeedback], aggregate)], [identity]);
  const failingCall = { name: "replace_in_file", arguments: { path: "Assets/Foo.cs", search_text: "old", replace_text: "new" } };
  const failedIdentity = surface.runtimeV2ProviderToolCallIdentity(failingCall);
  const failureAggregate = { events: [
    { type: "command.scheduled", command: { idempotencyKey: "cmd-failed", payload: { toolCallId: "tc-failed", toolName: failingCall.name, arguments: failingCall.arguments } } },
    { type: "tool.completed", idempotencyKey: "cmd-failed", status: "blocked", failureReasonCode: "mutation_source_text_mismatch" },
  ] };
  assert.deepEqual([...feedback.collectOutboundRejectedActionIdentities(pairedResult(
    "tc-failed", failingCall.name, `[runtime-v2 failed action: ${failedIdentity}]\nTOOL_BLOCKED: correction needed`,
  ), failureAggregate)], [failedIdentity]);

  // A source already visible receipt is neither fresh source nor permanent denial.
  const effects = effectFacts.deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.equal(effects.rejectedActionIdentities.has(identity), false);

  const decisionView = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderDecisionView.ts"));
  const canonical = [
    { role: "system", content: "[MAIN RUNTIME V2] Rules." },
    { role: "user", content: "Prior investigation question" },
    { role: "assistant", content: "Finding 1: `ObjectPoolBase` has no active-count implementation.\n```csharp\n    badIndent();\n```\nFinding 2: `LoadAssetSync` busy-waits." },
    { role: "user", content: "Try fixing the problems" },
    { role: "assistant", content: "The earlier execution was canceled." },
    { role: "system", content: "[runtime-v2 cross-turn grounding] Earlier findings are source inspection leads." },
    { role: "user", runtimeTurnId: "turn-3", content: "继续，修复全部问题" },
    { role: "assistant", content: "", tool_calls: [{ id: "tc-1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "tc-1", content: "exact current file" },
    { role: "assistant", content: "bad draft 1" },
    { role: "system", content: "[runtime-v2 provider feedback: repeated_action_rejected]\nfirst rejection" },
    { role: "assistant", content: "bad draft 2" },
    { role: "system", content: "[runtime-v2 provider feedback: repeated_action_rejected]\nsecond rejection" },
  ];
  const pruned = decisionView.boundRuntimeV2ProviderConversation(canonical, {
    contextLimit: 32_000, reservedOutputTokens: 1_000, preferWorkset: true, pruneStaleExamplesForAlternativeRecovery: true,
  });
  const joined = JSON.stringify(pruned);
  assert.doesNotMatch(joined, /badIndent/);
  assert.match(joined, /Finding 1: `ObjectPoolBase`/);
  assert.match(joined, /Finding 2: `LoadAssetSync`/);
  assert.match(joined, /The earlier execution was canceled/);
  assert.match(joined, /继续，修复全部问题/);
  assert.match(joined, /cross-turn grounding/);
  assert.doesNotMatch(joined, /first rejection/);
  assert.match(joined, /second rejection/);
  assert.match(joined, /exact current file/);
  assert.match(canonical[2].content, /badIndent/, "canonical history keeps the original answer");

  const source = "    private void Initialize() { }";
  const target = "Assets/Foo.cs";
  const formatter = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  const exactSource = formatter.formatReadFileWindowPayloadForModel(target, {
    path: target, content: source, contentVersion: SHA_1, startLine: 1, endLine: 1,
    totalLines: 1, totalChars: source.length, returnedChars: source.length, truncated: false,
  });
  const withPressure = [
    ...canonical.slice(0, 7),
    ...pairedResult("tc-noisy", "write_file", `Very large earlier diff: ${"irrelevant prior diff bytes ".repeat(150)}`),
    ...pairedResult("tc-live", "read_file", exactSource),
    ...pairedResult("tc-latest", "grep_search", "Latest independent search completed."),
  ];
  const pressureEffects = {
    ...effects,
    committedMutationTargetsByToolCallId: new Map([["tc-noisy", ["Assets/Other.cs"]]]),
    sourceReadVersionsByToolCallId: new Map([["tc-live", { target, version: SHA_1 }]]),
  };
  const options = { contextLimit: 32_000, reservedOutputTokens: 1_000, preferWorkset: true, pruneStaleExamplesForAlternativeRecovery: true };
  const roomy = decisionView.boundRuntimeV2ProviderConversation(withPressure, options, pressureEffects);
  assert.match(JSON.stringify(roomy), /Very large earlier diff/);
  assert.ok(roomy.some((message) => message.content === exactSource));
  const { estimateMessagesTokens } = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  const inputBudget = estimateMessagesTokens(roomy.filter((message) =>
    message.tool_call_id !== "tc-noisy" && !message.tool_calls?.some((call) => call.id === "tc-noisy")));
  const bounded = decisionView.boundRuntimeV2ProviderConversation(withPressure, { ...options, inputBudget }, pressureEffects);
  assert.ok(estimateMessagesTokens(bounded) <= inputBudget);
  assert.doesNotMatch(JSON.stringify(bounded), /Very large earlier diff|badIndent/);
  assert.match(JSON.stringify(bounded), /Finding 1: `ObjectPoolBase`/);
  assert.ok(bounded.some((message) => message.tool_call_id === "tc-live" && message.content === exactSource));
  assert.ok(bounded.some((message) => message.tool_calls?.some((call) => call.id === "tc-live")));

  const afterClarification = feedback.pruneAlternativeRecoveryStaleExamplesAndFeedback([
    ...canonical.slice(0, 7),
    { role: "assistant", content: "Current-turn notes:\n```csharp\nkeepCurrentTurn();\n```" },
    { role: "user", content: "Answer to a current-turn clarification." },
  ]);
  assert.match(JSON.stringify(afterClarification), /keepCurrentTurn/);
});

test("oMLX outbound cache compatibility preserves >=90% shared prefix when tail runtime note changes while keeping canonical messages & non-oMLX intact", async () => {
  omlxCompat.resetOmlxOutboundCacheCompatibilityForTest();

  // Simple deterministic tokenizer simulating oMLX _consolidate_system_messages template behavior:
  // When any non-leading system message is present, it prepends to system[0] BEFORE user/assistant/tool -> invalidating entire prefix!
  const mockTokenize = (messages) => {
    let leadingSystem = messages[0]?.role === "system" ? String(messages[0].content || "") : "";
    const hasMidSystem = messages.slice(1).some((m) => m.role === "system");
    let rendered = "";
    if (hasMidSystem) {
      const consolidated = messages.filter((m) => m.role === "system").map((m) => String(m.content || "")).join("\n\n");
      rendered = `<|im_start|>system\n${consolidated}<|im_end|>\n` +
        messages.filter((m) => m.role !== "system").map((m) => `<|im_start|>${m.role}\n${String(m.content || "")}${m.tool_calls ? JSON.stringify(m.tool_calls) : ""}<|im_end|>\n`).join("");
    } else {
      rendered = messages.map((m) => `<|im_start|>${m.role}\n${String(m.content || "")}${m.tool_calls ? JSON.stringify(m.tool_calls) : ""}<|im_end|>\n`).join("");
    }
    return rendered.match(/\S+|\s+/g) || [];
  };
  const vocab = new Map();
  const encode = (pieces) => pieces.map((p) => {
    if (!vocab.has(p)) vocab.set(p, vocab.size + 1);
    return vocab.get(p);
  });

  // 1. Unloaded model must NOT trigger /v1/tokenize!
  let tokenizeCalls = 0;
  const unloadedResult = await omlxCompat.ensureOmlxOutboundCacheCompatibility(
    { provider: "oMLX", baseUrl: "http://127.0.0.1:8000/v1", model: "unloaded-model" },
    {
      requestJson: async ({ url }) => {
        if (url.endsWith("/models/status")) return { data: [{ id: "unloaded-model", loaded: false }] };
        if (url.endsWith("/tokenize")) { tokenizeCalls += 1; return { tokens: [] }; }
        throw new Error("unexpected url");
      },
    },
  );
  assert.equal(unloadedResult, false);
  assert.equal(tokenizeCalls, 0);

  // 2. Loaded model probes /v1/tokenize and enables compatibility mode when mid-system hoisting breaks prefix
  const probedResult = await omlxCompat.ensureOmlxOutboundCacheCompatibility(
    { provider: "oMLX", baseUrl: "http://127.0.0.1:8000/v1", model: "Qwen3.8-27B" },
    {
      requestJson: async ({ url, body }) => {
        if (url.endsWith("/models/status")) return { data: [{ id: "Qwen3.8-27B", loaded: true }] };
        if (url.endsWith("/tokenize")) {
          tokenizeCalls += 1;
          return { tokens: encode(mockTokenize(body.messages)) };
        }
        throw new Error("unexpected url");
      },
    },
  );
  assert.equal(probedResult, true);
  assert.equal(tokenizeCalls, 4);

  // 3. Verify >=90% shared token prefix when trailing dynamic MAIN note changes via streamChatCompletion wire serialization
  const sharedHistory = [
    { role: "system", content: "[MAIN RUNTIME V2]\n" + "Workspace policy rule line.\n".repeat(40) },
    { role: "user", content: "Inspect and repair the file." },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"A.cs"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "// Exact source bytes\n".repeat(60) },
  ];
  const capturedWireBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const parsedBody = JSON.parse(init.body);
    capturedWireBodies.push(parsedBody);
    return new Response(
      'data: {"choices":[{"delta":{"role":"assistant","content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const msgsA = [...sharedHistory, { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[execution_contract_v1] step=1" }];
    const msgsB = [...sharedHistory, { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[execution_contract_v1] step=2" }];
    const canonicalSnapshot = structuredClone(msgsA);
    const omlxSettings = {
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "Qwen3.8-27B",
      provider: "OMLX",
      apiProtocol: "openai",
      useRustProxy: false,
      includeStreamUsage: false,
      includePromptProgress: false,
    };
    await streaming.streamChatCompletion(msgsA, omlxSettings, { onToken() {}, onDone() {}, onError(e) { throw e; } });
    await streaming.streamChatCompletion(msgsB, omlxSettings, { onToken() {}, onDone() {}, onError(e) { throw e; } });

    // Canonical caller messages remain untouched with role === "system"
    assert.deepEqual(msgsA, canonicalSnapshot);
    assert.equal(capturedWireBodies[0].messages[0].role, "system");
    assert.equal(capturedWireBodies[0].messages[4].role, "user");
    assert.match(capturedWireBodies[0].messages[4].content, /^\[MAIN_RUNTIME_NOTE\]/);
    assert.equal("runtimeSystemOrigin" in capturedWireBodies[0].messages[4], false);

    const tokA = encode(mockTokenize(capturedWireBodies[0].messages));
    const tokB = encode(mockTokenize(capturedWireBodies[1].messages));
    let common = 0;
    while (common < tokA.length && common < tokB.length && tokA[common] === tokB[common]) common += 1;
    const sharedRatio = common / Math.max(tokA.length, tokB.length);
    assert.ok(sharedRatio >= 0.9, `expected >= 90% shared token prefix, got ${(sharedRatio * 100).toFixed(1)}%`);

    // Non-oMLX providers never rewrite dynamic system messages
    await streaming.streamChatCompletion(msgsA, {
      ...omlxSettings,
      provider: "OpenAI Compatible",
    }, { onToken() {}, onDone() {}, onError(e) { throw e; } });
    assert.equal(capturedWireBodies[2].messages[4].role, "system");
  } finally {
    globalThis.fetch = originalFetch;
    omlxCompat.resetOmlxOutboundCacheCompatibilityForTest();
  }
});

test("unity_project_fragment receipt is classified as not_executed and excluded from failedOperationCount", () => {
  const { runtimeV2ToolOutcomePresentation } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/toolOutcomePresentation.ts"));
  const { isRuntimeV2UnexecutedToolReceipt } = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/toolReceipt.ts"));
  const { turn, run } = makeIdentity("turn-frag-unexec", "run-frag-unexec");
  let state = runtimeV2.transition(null, {
    schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 0,
    eventId: "fu-0",
    at: 1000,
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Fix Unity script",
    constraints: [],
    acceptanceCriteria: [],
    acceptanceCriterionIds: ["c1"],
  });
  state = runtimeV2.transition(state, {
    schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 1,
    eventId: "fu-1",
    at: 1001,
    run,
    type: "run.started",
    phase: "validating",
  });
  const compileCmd = {
    idempotencyKey: "compile-frag-key",
    kind: "execute_tool",
    phase: "validating",
    run,
    payload: {
      toolName: "unity_compile_project",
      runtimeOwnedUnityCompile: true,
      editorCheckKind: "csharp",
      mutationSequence: 1,
      target: "Assets/A.cs",
    },
  };
  state = runtimeV2.transition(state, {
    schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 2,
    eventId: "fu-2",
    at: 1002,
    run,
    type: "command.scheduled",
    command: compileCmd,
  });
  const compileEvent = {
    schemaVersion: runtimeV2.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 3,
    eventId: "fu-3",
    at: 1003,
    run,
    type: "tool.completed",
    idempotencyKey: "compile-frag-key",
    status: "blocked",
    failureKind: "target_invalid",
    failureReasonCode: "unity_project_fragment",
    modelContent: JSON.stringify({ status: "project_fragment", kind: "csharp" }),
    evidence: [],
  };
  state = runtimeV2.transition(state, compileEvent);

  assert.equal(isRuntimeV2UnexecutedToolReceipt(compileEvent), true);
  const presented = runtimeV2ToolOutcomePresentation(compileEvent, "zh");
  assert.equal(presented.toolOutcome, "not_executed");
  assert.match(presented.message, /Unity 源码片段/);
  const evidence = runtimeV2.summarizeRuntimeV2ExecuteEvidence(state, { isMutationToolName: () => false });
  assert.equal(evidence.failedOperationCount, 0);
});
