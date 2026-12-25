import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const rt = load("src/lib/runtime-v2/index.ts");
const { resolveRuntimeV2SourceEvidenceVersion } = load(
  "src/store/runtimeV2/sourceEvidenceVersion.ts",
);
const { toolCompletionFor } = load("src/store/runtimeV2/executionEvidence.ts");
const {
  deriveRuntimeV2ExecutionContractMutationCoverage,
  runtimeV2ContractValidationAttempts,
} = load("src/lib/runtime-v2/executionContractCoverage.ts");
const {
  collectPriorSessionVersionedSources,
} = load("src/store/runtimeV2/sessionSourceCarryover.ts");
const { hasRuntimeV2UnityProjectFragment } = load(
  "src/lib/runtime-v2/unityCompilation.ts",
);
const { formatReadFileWindowPayloadForModel } = load(
  "src/lib/readFileWindow.ts",
);
const { createRuntimeV2LiveExecutionState } = load(
  "src/store/runtimeV2/executionTypes.ts",
);
const {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  serializeRuntimeV2ExecutionContractReceipt,
  parseRuntimeV2ExecutionContractArguments,
} = load("src/lib/runtime-v2/executionContract.ts");

const turn = {
  workspaceKey: "/repo",
  sessionKey: "session-a",
  sessionEpoch: "epoch-a",
  turnId: "turn-a",
  clientSubmissionId: "sub-a",
};
const run = {
  ...turn,
  runId: "run-a",
  attemptId: "attempt-a",
  parentRunId: null,
};

function append(state, draft) {
  const sequence = state?.nextSequence ?? 0;
  return rt.transition(state, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence,
    at: 1_000 + sequence,
    eventId: `ev-${sequence}`,
    ...draft,
  });
}

function baseExecuteState() {
  let state = append(null, {
    type: "turn.admitted",
    strategy: "execute",
    turn,
    objective: "Update src/app.ts and search references",
    constraints: [],
    acceptanceCriteria: ["src/app.ts updated"],
  });
  state = append(state, { type: "run.started", run, phase: "acting" });
  return state;
}

function withContractAndMutation(target = "src/app.ts") {
  const beforeVersion = rt.runtimeV2EvidenceVersion("export const v = 1;\n");
  const afterVersion = rt.runtimeV2EvidenceVersion("export const v = 2;\n");
  const contractArgs = {
    summary: "Update app",
    root_causes: ["Outdated value"],
    changes: [
      {
        operation: "modify",
        targets: [target],
        change: "Bump v to 2",
        expected_outcome: "v equals 2",
      },
    ],
    validations: [
      {
        kind: "finite_command",
        command: "node --check src/app.ts",
        expected_outcome: "Syntax valid",
      },
    ],
  };
  let state = baseExecuteState();
  const contractCmd = {
    idempotencyKey: "cmd-contract",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: {
      toolName: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
      toolCallId: "call-contract",
      arguments: contractArgs,
    },
  };
  state = append(state, { type: "command.scheduled", run, command: contractCmd });
  state = append(state, {
    type: "tool.completed",
    run,
    idempotencyKey: contractCmd.idempotencyKey,
    status: "succeeded",
    evidence: [],
    modelContent: serializeRuntimeV2ExecutionContractReceipt({
      contract: parseRuntimeV2ExecutionContractArguments(contractArgs),
      revision: 1,
    }),
  });
  const editCmd = {
    idempotencyKey: "cmd-edit",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: {
      toolName: "replace_in_file",
      toolCallId: "call-edit",
      arguments: { path: target },
    },
  };
  state = append(state, { type: "command.scheduled", run, command: editCmd });
  state = append(state, {
    type: "tool.completed",
    run,
    idempotencyKey: editCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [
      {
        id: "E1",
        kind: "mutation",
        target,
        previousVersion: beforeVersion,
        version: afterVersion,
      },
    ],
    presentation: { toolName: "replace_in_file", target },
  });
  return { state, beforeVersion, afterVersion, mutationSequence: state.events.at(-1).sequence };
}

test("resolveRuntimeV2SourceEvidenceVersion distinguishes file versions from observation digests", async () => {
  const fullContent = "export const hello = 'world';\n";
  const expectedFileVersion = rt.runtimeV2EvidenceVersion(fullContent);

  const rawRead = await resolveRuntimeV2SourceEvidenceVersion({
    toolName: "read_file",
    args: { path: "src/a.ts", __raw: true },
    output: fullContent,
  });
  assert.equal(rawRead, expectedFileVersion);
  assert.equal(rt.isRuntimeV2FileVersion(rawRead), true);

  let exactCalled = 0;
  const windowedOutput = formatReadFileWindowPayloadForModel(
    "src/a.ts",
    {
      path: "src/a.ts",
      content: "export const hello",
      contentVersion: expectedFileVersion,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      totalChars: fullContent.length,
      returnedChars: 18,
      truncated: true,
    },
    { start_line: 1, end_line: 1 },
  );
  const windowedRead = await resolveRuntimeV2SourceEvidenceVersion({
    toolName: "read_file",
    args: { path: "src/a.ts", start_line: 1, end_line: 1 },
    output: windowedOutput,
    readExactFile: async () => {
      exactCalled += 1;
      return "should-not-be-used";
    },
  });
  assert.equal(windowedRead, expectedFileVersion);
  assert.equal(exactCalled, 0);
  assert.equal(rt.isRuntimeV2FileVersion(windowedRead), true);

  const fallbackExact = await resolveRuntimeV2SourceEvidenceVersion({
    toolName: "read_file",
    args: { path: "src/a.ts" },
    output: "truncated window without metadata",
    readExactFile: async () => fullContent,
  });
  assert.equal(fallbackExact, expectedFileVersion);
  assert.equal(rt.isRuntimeV2FileVersion(fallbackExact), true);

  const unverifiedRead = await resolveRuntimeV2SourceEvidenceVersion({
    toolName: "read_file",
    args: { path: "src/a.ts" },
    output: "truncated window without metadata",
  });
  assert.equal(unverifiedRead, rt.runtimeV2ObservationDigest("truncated window without metadata"));
  assert.match(unverifiedRead, /^obs:sha256-[a-f0-9]{64}$/);
  assert.equal(rt.isRuntimeV2FileVersion(unverifiedRead), false);

  for (const [toolName, output] of [
    ["grep_search", "src/a.ts:1:export const hello = 'world';"],
    ["get_file_outline", '{"symbols":["hello"]}'],
    ["list_directory", "src/\n  a.ts\n"],
    ["glob_search", "src/a.ts"],
    ["git_diff", "+export const hello = 'world';"],
  ]) {
    let nonReadExactCalls = 0;
    const digest = await resolveRuntimeV2SourceEvidenceVersion({
      toolName,
      args: { path: "src/a.ts", __raw: true },
      output,
      readExactFile: async () => {
        nonReadExactCalls += 1;
        return fullContent;
      },
    });
    assert.equal(nonReadExactCalls, 0, `${toolName} must not invoke readExactFile`);
    assert.equal(digest, rt.runtimeV2ObservationDigest(output), toolName);
    assert.match(digest, /^obs:sha256-[a-f0-9]{64}$/, toolName);
    assert.equal(rt.isRuntimeV2FileVersion(digest), false, toolName);
  }
});

test("toolCompletionFor source fallback uses sha256 only for read_file", () => {
  const live = createRuntimeV2LiveExecutionState();
  const ports = {
    live,
    context: {
      turnId: turn.turnId,
      runSessionKey: turn.sessionKey,
      runWorkspace: turn.workspaceKey,
      runtimeRunIntent: "execute",
      phaseLanguage: "en",
    },
    get: () => ({ config: {} }),
    now: () => 200,
    nextId: (scope) => scope,
    logStoreEvent() {},
  };

  const grepCmd = {
    idempotencyKey: "cmd-grep-fallback",
    kind: "execute_tool",
    phase: "observing",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep", arguments: { path: "src/a.ts", query: "hello" } },
  };
  const grepCompletion = toolCompletionFor(
    ports,
    grepCmd,
    "grep_search",
    grepCmd.payload.arguments,
    "src/a.ts",
    "src/a.ts:1:hello",
    "succeeded",
  );
  assert.equal(grepCompletion.type, "tool.completed");
  assert.equal(grepCompletion.evidence[0].kind, "source");
  assert.equal(grepCompletion.evidence[0].version, rt.runtimeV2ObservationDigest("src/a.ts:1:hello"));
  assert.equal(rt.isRuntimeV2FileVersion(grepCompletion.evidence[0].version), false);

  const readCmd = {
    idempotencyKey: "cmd-read-fallback",
    kind: "execute_tool",
    phase: "observing",
    run,
    payload: { toolName: "read_file", toolCallId: "call-read", arguments: { path: "src/a.ts" } },
  };
  const readCompletion = toolCompletionFor(
    ports,
    readCmd,
    "read_file",
    readCmd.payload.arguments,
    "src/a.ts",
    "hello\n",
    "succeeded",
  );
  assert.equal(readCompletion.type, "tool.completed");
  assert.equal(readCompletion.evidence[0].kind, "source");
  assert.equal(readCompletion.evidence[0].version, rt.runtimeV2EvidenceVersion("hello\n"));
  assert.equal(rt.isRuntimeV2FileVersion(readCompletion.evidence[0].version), true);
});

test("isRuntimeV2FileVersionSourceReceipt guards non-read_file tool.completed receipts while keeping legacy fallbacks", () => {
  const observation = {
    type: "observation.recorded",
    evidence: { id: "E1", kind: "source", target: "src/a.ts", version: rt.runtimeV2EvidenceVersion("x") },
  };
  assert.equal(rt.isRuntimeV2FileVersionSourceReceipt(observation), true);

  const commands = new Map([
    ["k-read", { payload: { toolName: "read_file" } }],
    ["k-grep", { payload: { toolName: "grep_search" } }],
  ]);
  assert.equal(rt.isRuntimeV2FileVersionSourceReceipt({ type: "tool.completed", idempotencyKey: "k-read" }, commands), true);
  assert.equal(rt.isRuntimeV2FileVersionSourceReceipt({ type: "tool.completed", idempotencyKey: "k-grep" }, commands), false);
  assert.equal(
    rt.isRuntimeV2FileVersionSourceReceipt({
      type: "tool.completed",
      idempotencyKey: "k-missing",
      presentation: { toolName: "list_directory", target: "src" },
    }, commands),
    false,
  );
  assert.equal(
    rt.isRuntimeV2FileVersionSourceReceipt({
      type: "tool.completed",
      idempotencyKey: "k-missing",
      presentation: { toolName: "read_file", target: "src/a.ts" },
    }, commands),
    true,
  );
  assert.equal(
    rt.isRuntimeV2FileVersionSourceReceipt({ type: "tool.completed", idempotencyKey: "k-missing" }, commands),
    true,
  );
  assert.equal(rt.isRuntimeV2FileVersionSourceReceipt({ type: "subagent.completed", idempotencyKey: "k-sub" }, commands), false);
});

test("grep_search (new obs digest and legacy sha256) never drifts a committed contract target back to pending", () => {
  const target = "src/app.ts";
  const base = withContractAndMutation(target);
  const initialCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(base.state);
  assert.deepEqual(initialCoverage.committedTargets, [target]);
  assert.deepEqual(initialCoverage.pendingTargets, []);

  // New obs:sha256-... format emitted by grep_search
  const grepObsCmd = {
    idempotencyKey: "cmd-grep-obs",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep-obs", arguments: { path: target, query: "v =" } },
  };
  let withObs = append(base.state, { type: "command.scheduled", run, command: grepObsCmd });
  withObs = append(withObs, {
    type: "tool.completed",
    run,
    idempotencyKey: grepObsCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [
      {
        id: "E2",
        kind: "source",
        target,
        version: rt.runtimeV2ObservationDigest(`${target}:1:export const v = 2;`),
      },
    ],
    presentation: { toolName: "grep_search", target },
  });
  const obsCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(withObs);
  assert.deepEqual(obsCoverage.committedTargets, [target]);
  assert.deepEqual(obsCoverage.pendingTargets, []);

  // Legacy bare sha256-... format emitted by grep_search (identified by command lookup)
  const grepLegacyCmd = {
    idempotencyKey: "cmd-grep-legacy",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep-legacy", arguments: { path: target, query: "v =" } },
  };
  let withLegacy = append(base.state, { type: "command.scheduled", run, command: grepLegacyCmd });
  withLegacy = append(withLegacy, {
    type: "tool.completed",
    run,
    idempotencyKey: grepLegacyCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [
      {
        id: "E2",
        kind: "source",
        target,
        version: rt.runtimeV2EvidenceVersion(`${target}:1:export const v = 2;`),
      },
    ],
  });
  const legacyCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(withLegacy);
  assert.deepEqual(legacyCoverage.committedTargets, [target]);
  assert.deepEqual(legacyCoverage.pendingTargets, []);

  // Legacy bare sha256-... identified only by presentation.toolName
  // Construct directly on events to simulate a restored legacy checkpoint
  // whose command.scheduled record is absent.
  const orphanSequence = base.state.nextSequence;
  const withPresentationOnly = {
    ...base.state,
    nextSequence: orphanSequence + 1,
    events: [
      ...base.state.events,
      {
        schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: orphanSequence,
        at: 1_000 + orphanSequence,
        eventId: `ev-${orphanSequence}`,
        type: "tool.completed",
        run,
        idempotencyKey: "orphan-grep",
        status: "succeeded",
        effectKind: "observation",
        evidence: [
          {
            id: "E2",
            kind: "source",
            target,
            version: rt.runtimeV2EvidenceVersion(`${target}:1:export const v = 2;`),
          },
        ],
        presentation: { toolName: "grep_search", target },
      },
    ],
  };
  const presentationCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(withPresentationOnly);
  assert.deepEqual(presentationCoverage.committedTargets, [target]);
  assert.deepEqual(presentationCoverage.pendingTargets, []);

  // Real read_file with a genuinely different file version MUST still report drift
  const readCmd = {
    idempotencyKey: "cmd-read-drift",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "read_file", toolCallId: "call-read-drift", arguments: { path: target } },
  };
  let withDrift = append(base.state, { type: "command.scheduled", run, command: readCmd });
  withDrift = append(withDrift, {
    type: "tool.completed",
    run,
    idempotencyKey: readCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [
      {
        id: "E2",
        kind: "source",
        target,
        version: rt.runtimeV2EvidenceVersion("export const v = 999;\n"),
      },
    ],
    presentation: { toolName: "read_file", target },
  });
  const driftedCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(withDrift);
  assert.deepEqual(driftedCoverage.committedTargets, []);
  assert.deepEqual(driftedCoverage.pendingTargets, [target]);
});

test("runtimeV2ValidationHasObservedDrift ignores grep_search observations and detects real read_file drift", () => {
  const target = "src/app.ts";
  const base = withContractAndMutation(target);
  const validatedVersions = [
    {
      target,
      mutationEvidenceId: "E1",
      mutationSequence: base.mutationSequence,
      version: base.afterVersion,
    },
  ];

  // New obs:sha256-... grep_search does not report drift
  const grepObsCmd = {
    idempotencyKey: "cmd-grep-obs",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep-obs", arguments: { path: target, query: "v" } },
  };
  let withObs = append(base.state, { type: "command.scheduled", run, command: grepObsCmd });
  withObs = append(withObs, {
    type: "tool.completed",
    run,
    idempotencyKey: grepObsCmd.idempotencyKey,
    status: "succeeded",
    evidence: [
      { id: "E2", kind: "source", target, version: rt.runtimeV2ObservationDigest("hit") },
    ],
    presentation: { toolName: "grep_search", target },
  });
  assert.equal(rt.runtimeV2ValidationHasObservedDrift(withObs, validatedVersions), false);

  // Legacy bare sha256-... grep_search does not report drift
  const grepLegacyCmd = {
    idempotencyKey: "cmd-grep-legacy",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep-legacy", arguments: { path: target, query: "v" } },
  };
  let withLegacy = append(base.state, { type: "command.scheduled", run, command: grepLegacyCmd });
  withLegacy = append(withLegacy, {
    type: "tool.completed",
    run,
    idempotencyKey: grepLegacyCmd.idempotencyKey,
    status: "succeeded",
    evidence: [
      { id: "E2", kind: "source", target, version: rt.runtimeV2EvidenceVersion("hit") },
    ],
    presentation: { toolName: "grep_search", target },
  });
  assert.equal(rt.runtimeV2ValidationHasObservedDrift(withLegacy, validatedVersions), false);

  // Real read_file with different hash DOES report drift
  const readCmd = {
    idempotencyKey: "cmd-read-drift",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "read_file", toolCallId: "call-read-drift", arguments: { path: target } },
  };
  let withDrift = append(base.state, { type: "command.scheduled", run, command: readCmd });
  withDrift = append(withDrift, {
    type: "tool.completed",
    run,
    idempotencyKey: readCmd.idempotencyKey,
    status: "succeeded",
    evidence: [
      { id: "E2", kind: "source", target, version: rt.runtimeV2EvidenceVersion("export const v = 3;\n") },
    ],
    presentation: { toolName: "read_file", target },
  });
  assert.equal(rt.runtimeV2ValidationHasObservedDrift(withDrift, validatedVersions), true);
});

test("legacy non-read_file source hashes are ignored by workspace net changes, session carryover, unity playmode drift, and project fragment checks", () => {
  const target = "src/deleted.ts";
  const deleteCmd = {
    idempotencyKey: "cmd-delete",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "delete_workspace_path", toolCallId: "call-del", arguments: { path: target } },
  };
  let state = append(baseExecuteState(), { type: "command.scheduled", run, command: deleteCmd });
  state = append(state, {
    type: "tool.completed",
    run,
    idempotencyKey: deleteCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [
      {
        id: "E1",
        kind: "mutation",
        target,
        previousVersion: rt.runtimeV2EvidenceVersion("old"),
        version: "deleted",
      },
    ],
    presentation: { toolName: "delete_workspace_path", target },
  });
  const grepCmd = {
    idempotencyKey: "cmd-grep-deleted",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "call-grep-del", arguments: { path: target, query: "old" } },
  };
  state = append(state, { type: "command.scheduled", run, command: grepCmd });
  state = append(state, {
    type: "tool.completed",
    run,
    idempotencyKey: grepCmd.idempotencyKey,
    status: "succeeded",
    evidence: [
      { id: "E2", kind: "source", target, version: rt.runtimeV2EvidenceVersion("stale grep output") },
    ],
    presentation: { toolName: "grep_search", target },
  });
  assert.equal(rt.deriveRuntimeV2WorkspaceNetChanges(state)[0]?.status, "deleted");

  // Session carryover ignores presentation-only grep_search legacy source hash
  const priorTurn = { ...turn, turnId: "turn-prev" };
  const priorRun = { ...priorTurn, runId: "run-prev", attemptId: "attempt-prev", parentRunId: null };
  let prior = append(null, {
    type: "turn.admitted",
    strategy: "execute",
    turn: priorTurn,
    objective: "Inspect",
    constraints: [],
    acceptanceCriteria: ["Done"],
  });
  prior = append(prior, { type: "run.started", run: priorRun, phase: "observing" });
  const readPriorCmd = {
    idempotencyKey: "cmd-read-prior",
    kind: "execute_tool",
    phase: "observing",
    run: priorRun,
    payload: { toolName: "read_file", toolCallId: "call-read-prior", arguments: { path: "src/read.ts" } },
  };
  const readPriorVersion = rt.runtimeV2EvidenceVersion("export const ok = true;\n");
  prior = append(prior, { type: "command.scheduled", run: priorRun, command: readPriorCmd });
  prior = append(prior, {
    type: "tool.completed",
    run: priorRun,
    idempotencyKey: readPriorCmd.idempotencyKey,
    status: "succeeded",
    evidence: [{ id: "E0", kind: "source", target: "src/read.ts", version: readPriorVersion }],
    presentation: { toolName: "read_file", target: "src/read.ts" },
  });
  const priorOrphanSeq = prior.nextSequence;
  prior = {
    ...prior,
    nextSequence: priorOrphanSeq + 1,
    events: [
      ...prior.events,
      {
        schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: priorOrphanSeq,
        at: 1_000 + priorOrphanSeq,
        eventId: `ev-${priorOrphanSeq}`,
        type: "tool.completed",
        run: priorRun,
        idempotencyKey: "orphan-grep",
        status: "succeeded",
        evidence: [
          { id: "E1", kind: "source", target: "src/searched.ts", version: rt.runtimeV2EvidenceVersion("match") },
        ],
        presentation: { toolName: "grep_search", target: "src/searched.ts" },
      },
    ],
  };
  prior = append(prior, {
    type: "run.completed",
    run: priorRun,
    outcome: {
      resultKind: "partial",
      reason: "done",
      completedAt: 2_000,
      finalProjectionId: "proj-prev",
    },
  });
  const cp = rt.createRuntimeV2Checkpoint({ aggregate: prior, revision: prior.events.length, updatedAt: prior.updatedAt });
  const carried = collectPriorSessionVersionedSources({
    state: { runtimeV2Checkpoints: { "turn-prev": cp } },
    sessionKey: turn.sessionKey,
    workspaceKey: turn.workspaceKey,
    excludeTurnId: "turn-next",
    sessionEpoch: turn.sessionEpoch,
  });
  assert.deepEqual(carried, [{ target: "src/read.ts", version: readPriorVersion }]);

  // Unity playmode test source drift ignores grep_search observations
  const testFile = "Assets/Tests/GameplayTests.cs";
  const expectedTestVersion = rt.runtimeV2EvidenceVersion("class GameplayTests {}");
  const playmodeArgs = {
    summary: "Run playmode test",
    root_causes: ["Need check"],
    changes: [
      {
        operation: "modify",
        targets: [testFile],
        change: "Keep test aligned",
        expected_outcome: "Test passes",
      },
    ],
    validations: [
      {
        kind: "unity_playmode",
        command: "unity test playmode",
        expected_test_case_names: ["GameplayTests.Works"],
        test_source_paths: [testFile],
        expected_outcome: "Passes",
      },
    ],
  };
  let pm = baseExecuteState();
  const pmContractCmd = {
    idempotencyKey: "pm-contract",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: {
      toolName: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
      toolCallId: "pm-contract-call",
      arguments: playmodeArgs,
    },
  };
  pm = append(pm, { type: "command.scheduled", run, command: pmContractCmd });
  pm = append(pm, {
    type: "tool.completed",
    run,
    idempotencyKey: pmContractCmd.idempotencyKey,
    status: "succeeded",
    evidence: [],
    modelContent: serializeRuntimeV2ExecutionContractReceipt({
      contract: parseRuntimeV2ExecutionContractArguments(playmodeArgs),
      revision: 1,
    }),
  });
  const contract = load("src/lib/runtime-v2/executionContract.ts").deriveRuntimeV2ExecutionContract(pm);
  const [slot] = load("src/lib/runtime-v2/executionContract.ts").runtimeV2ExecutionContractSlots(contract);
  const authority = {
    kind: "direct_execute",
    id: turn.turnId,
    revision: 1,
    digest: "d",
    validationId: "v",
    criterionIds: ["criterion-1"],
    targetPaths: [],
    useProjectEditor: true,
    expectedTestCaseNames: ["GameplayTests.Works"],
    contractSlot: { revision: contract.revision, slotId: slot.slotId },
  };
  const pmValCmd = {
    idempotencyKey: "pm-val",
    kind: "execute_validation",
    phase: "acting",
    run,
    payload: {
      toolName: "run_command",
      toolCallId: "pm-val-call",
      arguments: { command: "unity test playmode", cwd: "." },
      validationAuthority: authority,
      unityPlayModeBinding: { expectedVersions: { [testFile]: expectedTestVersion } },
    },
  };
  pm = append(pm, { type: "command.scheduled", run, command: pmValCmd });
  pm = append(pm, {
    type: "validation.completed",
    run,
    idempotencyKey: pmValCmd.idempotencyKey,
    passed: true,
    authority,
    evidence: [{ id: "V1", kind: "validation", target: "unity test playmode", version: "sha256-" + "1".repeat(64) }],
  });
  const pmGrepCmd = {
    idempotencyKey: "pm-grep",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "pm-grep-call", arguments: { path: testFile, query: "Works" } },
  };
  pm = append(pm, { type: "command.scheduled", run, command: pmGrepCmd });
  pm = append(pm, {
    type: "tool.completed",
    run,
    idempotencyKey: pmGrepCmd.idempotencyKey,
    status: "succeeded",
    evidence: [{ id: "E9", kind: "source", target: testFile, version: rt.runtimeV2EvidenceVersion("hit") }],
    presentation: { toolName: "grep_search", target: testFile },
  });
  assert.equal(runtimeV2ContractValidationAttempts(pm, contract).get(slot.slotId)?.passed, true);

  // Project fragment flag is not cleared by a legacy grep_search on ProjectVersion.txt
  let frag = baseExecuteState();
  frag = append(frag, {
    type: "observation.recorded",
    run,
    unityProjectFragment: true,
    evidence: { id: "E1", kind: "tool", target: ".", version: null },
  });
  const fragGrepCmd = {
    idempotencyKey: "frag-grep",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: { toolName: "grep_search", toolCallId: "frag-grep-call", arguments: { path: "ProjectSettings/ProjectVersion.txt", query: "m_EditorVersion" } },
  };
  frag = append(frag, { type: "command.scheduled", run, command: fragGrepCmd });
  frag = append(frag, {
    type: "tool.completed",
    run,
    idempotencyKey: fragGrepCmd.idempotencyKey,
    status: "succeeded",
    evidence: [
      { id: "E2", kind: "source", target: "ProjectSettings/ProjectVersion.txt", version: rt.runtimeV2EvidenceVersion("m_EditorVersion: 6000.0") },
    ],
    presentation: { toolName: "grep_search", target: "ProjectSettings/ProjectVersion.txt" },
  });
  assert.equal(hasRuntimeV2UnityProjectFragment(frag), true);
});
