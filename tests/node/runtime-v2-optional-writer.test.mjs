import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const childPath = "src/save.js";
const parentPath = "src/settings.js";
const content = "export const saveReady = true;\n";
const original = "export const saveReady = false;\n";
const objective = "Implement independent save and settings modules";

for (const strategy of ["execute", "plan"]) for (const truncated of [false, true]) {
  test(`optional ${strategy} delegates an authorized writer and commits only at parent join${truncated ? " after recovering a truncated decision" : ""}`, async () => {
    const workspace = "/fixture";
    const turn = { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
    const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
    const modify = strategy === "execute";
    const operation = modify ? "modify" : "create";
    const changes = [
      { operation, targets: [childPath], change: "Enable saving", expectedOutcome: "Export a true saveReady flag" },
      { operation: "create", targets: [parentPath], change: "Create settings", expectedOutcome: "Export default settings" },
    ];
    const edit = modify
      ? { name: "replace_in_file", arguments: { path: childPath, search_text: original, replace_text: content } }
      : { name: "write_file", arguments: { path: childPath, content } };
    const writes = [];
    const childRequests = [];
    const files = new Map(modify ? [[childPath, original]] : []);
    const readFile = async path => {
      if (!files.has(path)) throw new Error(`FILE_METADATA_NOT_FOUND: ${path}`);
      return files.get(path);
    };
    const writeFile = async (path, content) => { files.set(path, content); writes.push({ path, content }); };
    const ipc = {
      getFileMetadata: async path => ({ path, sizeBytes: (await readFile(path)).length }),
      async readFileWindow(path) {
        const content = await readFile(path);
        return { content, contentVersion: `sha256-${sha256Hex(content)}`, startLine: 1, endLine: 1,
          totalLines: 1, totalChars: content.length, truncated: false };
      },
      checkSourceSyntax: async () => ({ ok: true, diagnostics: [] }),
      findSymbolReferences: async () => ({ references: [] }),
      readFile, writeFileCreateNew: writeFile, writeFile,
    };
    const load = createTsModuleLoader({
      "../../lib/ipc": ipc, "./ipc": ipc,
      "./executionSubagentProvider": {
        async requestRuntimeV2ChildStep({ tools, messages, retryWithoutReasoning }) {
          childRequests.push(tools.map(tool => tool.function.name));
          if (childRequests.length === 1) return { visibleText: "", diagnostics: [], toolCalls: [{ id: "stage-save", ...edit }] };
          if (truncated && childRequests.length === 2) {
            return { diagnostics: [{ code: "output_truncated" }], toolCalls: [],
              retryWithoutReasoning: { variant: "native_auto", toolChoice: null, textEnvelope: false } };
          }
          assert.equal(Boolean(retryWithoutReasoning), truncated);
          const evidenceId = messages.findLast(m => m.role === "tool").content.match(/evidenceId: (\S+)/)?.[1];
          return { visibleText: `Staged the saveReady flag [${evidenceId}].`, diagnostics: [], toolCalls: [] };
        },
      },
    });
    const { sha256Hex } = load("src/lib/sha256.ts");
    const kernel = load("src/lib/runtime-v2/index.ts");
    const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
    const { providerToolDefinitionsForCommand } = load("src/store/runtimeV2/executionAuthorization.ts");
    const { runtimeV2ProviderToolArgumentViolation, normalizeRuntimeV2ProviderToolCalls } = load("src/store/runtimeV2/executionProviderToolSchema.ts");
    const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
    const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
    const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
    const { implementationSuggestion } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
    let state = null;
    const apply = draft => {
      const sequence = state?.nextSequence ?? 0;
      state = kernel.transition(state, { schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence, eventId: `event-${sequence}`, at: Date.now(), ...draft });
    };
    const schedule = command => apply({ type: "command.scheduled", run, command });
    apply({ type: "turn.admitted", turn, strategy, objective, subagentRequirement: "optional", constraints: [], acceptanceCriteria: ["Both modules are present"] });
    apply({ type: "run.started", run, phase: strategy === "plan" ? "planning" : "acting" });
    if (strategy === "plan") {
      const review = load("src/store/runtimeV2/workPlanAdapter.ts");
      const plan = kernel.sealWorkPlanV1({ createdAt: 1, evidence: [], draft: {
        schemaVersion: kernel.WORK_PLAN_V1_SCHEMA_VERSION, objective, summary: objective,
        findings: [], risks: [], assumptions: [], blockingQuestions: [], sameTurnDefectCorrection: "authorized",
        steps: changes.map(change => ({ ...change, title: change.change, basis: [], dependsOn: [] })),
        validations: [{ kind: "advisory", stepIndexes: [0, 1], expectedOutcome: "Both modules are present", required: false }],
      } });
      const reviewCommit = review.createRuntimeV2PlanReviewCommit({ plan, turn, run, requestId: "review", createdAt: 1 });
      apply({ type: "work_plan.sealed", run, workPlan: review.toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit });
      assert.deepEqual(kernel.optionalImplementationTargets(state), []);
      apply({ type: "work_plan.approved", run, workPlan: review.toRuntimeV2WorkPlanReference(plan, "approved") });
      apply({ type: "phase.changed", run, phase: "acting", reason: "Approved" });
      assert.deepEqual(kernel.deriveRuntimeV2PlanExecutionFrontier(state).steps.map(step => step.status), ["ready", "ready"]);
    }

    const live = createRuntimeV2LiveExecutionState();
    const ports = {
      live, context: { turnId: turn.turnId, runWorkspace: workspace, runSessionKey: turn.sessionKey, phaseLanguage: "en",
        turnInputContextSignals: { subagentPreference: "allowed" } },
      get: () => ({ config: {}, currentTurnExecutionConsent: { turnId: turn.turnId, granted: true },
        runtimeV2Checkpoints: { [turn.turnId]: kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) } }),
      now: Date.now, nextId: () => "writer", logStoreEvent() {},
    };
    const scheduler = createRuntimeV2SchedulerPort(ports);
    const toolPort = createRuntimeV2ToolPort(ports);
    const signal = new AbortController().signal;
    const next = () => kernel.decideNextCommands(state, {
      subagentPreference: "allowed", subagentCapacity: 1, subagentRequestMode: "parallel",
      proactiveCollaboration: deriveProactiveCollaboration({ state, preference: "allowed", workspace, capacity: 1, requestMode: "parallel", now: Date.now() }),
    })[0];
    const dispatch = async (call, kind) => {
      const request = next();
      assert.equal(request.kind, "request_model");
      schedule(request);
      const tool = providerToolDefinitionsForCommand(ports, request).find(tool => tool.function.name === call.name);
      assert.ok(tool, `expected the model to see ${call.name}`);
      if (call.name === "spawn_subagent") {
        [call] = normalizeRuntimeV2ProviderToolCalls([call], [tool], workspace);
        assert.equal(runtimeV2ProviderToolArgumentViolation([call], [tool]), null);
        assert.deepEqual(tool.function.parameters.required, ["objective", "required_paths"]);
        for (const field of ["task_kind", "access_mode", "parent_work", "implementation_operation", "implementation_plan"]) {
          assert.ok(field in tool.function.parameters.properties, field);
        }
        const schema = tool.function.parameters.properties;
        assert.ok(schema.task_kind.enum.includes("implement"));
        assert.ok(schema.access_mode.enum.includes("write"));
        assert.ok(schema.implementation_operation.enum.includes(operation) && schema.implementation_plan);
      }
      live.messages.push({ role: "assistant", content: "", tool_calls: [
        { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } },
      ] });
      apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [call] } });
      const command = next();
      assert.equal(command.kind, kind);
      assert.equal(command.payload.optionalDelegationRejected, undefined);
      schedule(command);
      if (kind === "execute_tool") {
        const receipt = await toolPort.execute({ command, signal });
        assert.equal(receipt.status, "succeeded", receipt.modelContent);
        apply(receipt);
        return;
      }
      const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal,
        getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
      events.forEach(apply);
    };

    let preContractTools = null;
    if (strategy === "execute") {
      assert.deepEqual(kernel.optionalImplementationTargets(state), []);
      await dispatch({ id: "read", name: "read_file", arguments: { path: childPath, view: "source" } }, "execute_tool");
      const preContractReq = next();
      schedule(preContractReq);
      preContractTools = providerToolDefinitionsForCommand(ports, preContractReq);
      assert.ok(preContractTools.some(tool => tool.function.name === "record_execution_contract"),
        "explicitly allowed execute exposes record_execution_contract directly without tool_search");
      const spawnDef = preContractTools.find(tool => tool.function.name === "spawn_subagent");
      assert.match(spawnDef.function.description, /record_execution_contract/);
      apply({ type: "provider.responded", run, idempotencyKey: preContractReq.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "contract", name: "record_execution_contract", arguments: {
          summary: objective, root_causes: ["Saving is disabled and settings are missing."],
          changes: changes.map(({ expectedOutcome, ...change }) => ({ ...change, expected_outcome: expectedOutcome })),
          validations: [{ kind: "assertion", file_assertions: [childPath, parentPath].map(path => ({ path, operator: "exists" })),
            expected_outcome: "Both modules are present" }],
        } }] } });
      const contractCmd = next();
      assert.equal(contractCmd.kind, "execute_tool");
      schedule(contractCmd);
      const contractReceipt = await toolPort.execute({ command: contractCmd, signal });
      assert.equal(contractReceipt.status, "succeeded", contractReceipt.modelContent);
      apply(contractReceipt);
      assert.deepEqual(providerToolDefinitionsForCommand(ports, next()), preContractTools,
        "tool schema prefix stays byte-for-byte identical after record_execution_contract");
    }
    const suggestion = implementationSuggestion(state, live.latestProviderRequestSourceCoverage);
    assert.ok(suggestion.includes(childPath) && suggestion.includes(parentPath));
    assert.ok(suggestion.includes(changes[0].expectedOutcome));
    if (modify) {
      const withoutSource = implementationSuggestion(state, []);
      assert.ok(withoutSource.includes(`"required_paths":"${parentPath}"`), "only the independent create is eligible before reading");
    }
    await dispatch({ id: "delegate", name: "spawn_subagent", arguments: {
      name: "Save", role: "implementation owner",
      task_kind: "implement", access_mode: "write", required_paths: childPath,
      objective: changes[0].change, implementation_operation: operation, implementation_plan: `Set saveReady to true in ${childPath} only.`,
      ...(modify ? { success_criteria: changes[0].expectedOutcome } : {}),
      parent_work: `Implement default settings in ${parentPath}.`,
    } }, "schedule_subagents");
    const [job] = state.subagents;
    assert.equal(implementationSuggestion(state, live.latestProviderRequestSourceCoverage), "");
    assert.equal(kernel.authorizeRuntimeV2WriteDelegation({
      optionalImplementation: true, aggregate: state, workspace, excludeJobId: job.id,
      accessMode: "write", taskKind: "implement", allowedPaths: [childPath], implementationOperation: "delete",
      skipSourceCoverageCheck: true, directExecuteScope: { hasContract: true, validationCorrectionActive: true, targetsAllowed: true },
    }).allowed, false, "a correction window cannot authorize a different operation at join");
    assert.equal(job.sourceToolCallId, "delegate");
    assert.equal(job.successCriteria, changes[0].expectedOutcome);
    assert.equal(job.proactiveKey, undefined, "an active writer must be joined even when delegation was optional");
    assert.equal(job.implementationOperation, operation);
    assert.equal(job.accessMode, "write");
    assert.deepEqual(live.childWriteScopes.get(job.id), [childPath]);
    const parent = { path: parentPath, content: "export const settings = {};\n" };
    await dispatch({ id: "parent-write", name: "write_file", arguments: parent }, "execute_tool");
    if (preContractTools) {
      assert.deepEqual(providerToolDefinitionsForCommand(ports, next()), preContractTools,
        "tool schema prefix stays byte-for-byte identical after parent write commits");
    }
    const staged = await live.childRuns.get(job.id);
    assert.equal(staged.status, "completed", staged.summary);
    assert.ok(childRequests[0].includes(edit.name));
    assert.deepEqual(
      childRequests.slice(1),
      truncated ? [childRequests[0], childRequests[0]] : [childRequests[0]],
      "tool schemas stay identical after staging through recovery",
    );
    assert.deepEqual(staged.stagedMutations.map(mutation => mutation.targets), [[childPath]]);
    assert.equal(staged.stagedMutations[0].baseVersions[childPath], modify ? sha256Hex(original) : null);
    assert.deepEqual(writes, [parent]);

    await dispatch({ id: "join", name: "wait_subagents", arguments: {
      subagent_ids: kernel.runtimeV2SubagentModelHandle(job), dependency: "Check the two modules together.",
    } }, "join_subagents");
    assert.deepEqual(writes, [parent, { path: childPath, content }]);
    assert.equal(live.childWriteScopes.size, 0);
    assert.equal(state.subagents[0].status, "completed");
    assert.deepEqual(state.evidence.filter(entry => entry.kind === "mutation").map(entry => entry.target), [parentPath, childPath]);
    const handoff = state.events.find(event => event.type === "subagent.handoff_delivered" && event.jobId === job.id);
    assert.deepEqual(handoff.evidenceIds, [staged.stagedMutations[0].evidenceId]);
    if (strategy === "plan") {
      assert.deepEqual(kernel.deriveRuntimeV2PlanExecutionFrontier(state).steps.map(step => step.status), ["completed", "completed"]);
    }
  });
}

for (const automatic of [false, true]) test(automatic
  ? "preferred execute schedules two independent writers, one grouped, and joins both without a provider wait"
  : "optional execute proposes and runs two parallel write subagents across three independent files", async () => {
  const preference = automatic ? "preferred" : "allowed";
  const workspace = "/fixture";
  const turn = { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn-parallel" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run-parallel", parentRunId: null, attemptId: "attempt" };
  const pathA = "src/a.js";
  const pathB = "src/b.js";
  const pathC = "src/c.js";
  const childA = automatic ? [pathA, "src/a2.js"] : [pathA];
  const targets = [...childA, pathB, pathC];
  const changes = [
    { operation: "create", targets: childA, change: "Create module A", expectedOutcome: "Export A" },
    { operation: "create", targets: [pathB], change: "Create module B", expectedOutcome: "Export b" },
    { operation: "create", targets: [pathC], change: "Create module C", expectedOutcome: "Export c" },
  ];
  if (automatic) changes.unshift(changes.pop());
  const files = new Map();
  const writes = [];
  const ipc = {
    getFileMetadata: async path => {
      if (!files.has(path)) throw new Error(`FILE_METADATA_NOT_FOUND: ${path}`);
      return { path, sizeBytes: files.get(path).length };
    },
    async readFileWindow(path) {
      const text = files.get(path);
      if (text === undefined) throw new Error(`FILE_METADATA_NOT_FOUND: ${path}`);
      return { content: text, contentVersion: `sha256-${sha256Hex(text)}`, startLine: 1, endLine: 1,
        totalLines: 1, totalChars: text.length, truncated: false };
    },
    checkSourceSyntax: async () => ({ ok: true, diagnostics: [] }),
    findSymbolReferences: async () => ({ references: [] }),
    readFile: async path => {
      if (!files.has(path)) throw new Error(`FILE_METADATA_NOT_FOUND: ${path}`);
      return files.get(path);
    },
    writeFileCreateNew: async (path, text) => { files.set(path, text); writes.push({ path, content: text }); },
    writeFile: async (path, text) => { files.set(path, text); writes.push({ path, content: text }); },
  };
  let childSeq = 0;
  const load = createTsModuleLoader({
    "../../lib/ipc": ipc, "./ipc": ipc,
    "./executionSubagentProvider": {
      async requestRuntimeV2ChildStep({ messages, job }) {
        const staged = messages.filter(m => m.role === "tool" && String(m.content || "").includes("CHILD_MUTATION_STAGED"));
        const target = job.allowedPaths[staged.length];
        if (target) {
          const name = target.split("/").at(-1).split(".")[0];
          return { visibleText: "", diagnostics: [], toolCalls: [{
            id: `write-${name}`, name: "write_file",
            arguments: { path: target, content: `export const ${name} = 1;\n` },
          }] };
        }
        const refs = staged.map(m => "[" + m.content.match(/evidenceId: (\S+)/)[1] + "]");
        return { visibleText: `Staged ${job.allowedPaths.join(", ")} ${refs.join(" ")}.`, diagnostics: [], toolCalls: [] };
      },
    },
  });
  const { sha256Hex } = load("src/lib/sha256.ts");
  const kernel = load("src/lib/runtime-v2/index.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { providerToolDefinitionsForCommand } = load("src/store/runtimeV2/executionAuthorization.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
  const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
  const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
  const { implementationSuggestion } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `event-${sequence}`, at: Date.now(), ...draft });
  };
  const schedule = command => apply({ type: "command.scheduled", run, command });
  apply({ type: "turn.admitted", turn, strategy: "execute", ...(!automatic && { subagentRequirement: "optional" }),
    objective: "Create A, B, and C", constraints: [], acceptanceCriteria: ["All three modules exist"] });
  apply({ type: "run.started", run, phase: "acting" });

  const live = createRuntimeV2LiveExecutionState();
  const ports = {
    live, context: { turnId: turn.turnId, runWorkspace: workspace, runSessionKey: turn.sessionKey, phaseLanguage: "en",
      turnInputContextSignals: { subagentPreference: preference } },
    get: () => ({ config: { activeProfile: "cloud", cloudServers: [], cloud: { maxActiveRequests: 3 } },
      currentTurnExecutionConsent: { turnId: turn.turnId, granted: true },
      runtimeV2Checkpoints: { [turn.turnId]: kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) } }),
    now: Date.now, nextId: () => `writer-${++childSeq}`, logStoreEvent() {},
  };
  const scheduler = createRuntimeV2SchedulerPort(ports);
  const toolPort = createRuntimeV2ToolPort(ports);
  const signal = new AbortController().signal;
  const next = (settledSubagentJobIds = []) => kernel.decideNextCommands(state, {
    subagentPreference: preference, subagentCapacity: 2, subagentRequestMode: "parallel", settledSubagentJobIds,
    proactiveCollaboration: deriveProactiveCollaboration({ state, preference, workspace, capacity: 2, requestMode: "parallel", now: Date.now() }),
  })[0];

  const req0 = next();
  schedule(req0);
  const tools0 = providerToolDefinitionsForCommand(ports, req0);
  assert.ok(tools0.some(tool => tool.function.name === "record_execution_contract"));
  apply({ type: "provider.responded", run, idempotencyKey: req0.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [{
      id: "contract", name: "record_execution_contract",
      arguments: {
        summary: "Create three independent modules",
        root_causes: ["All three modules are absent."],
        changes: changes.map(({ expectedOutcome, ...change }) => ({ ...change, expected_outcome: expectedOutcome })),
        validations: [{ kind: "assertion", file_assertions: targets.map(path => ({ path, operator: "exists" })),
          expected_outcome: "All three modules exist" }],
      },
    }],
  } });
  const contractCmd = next();
  schedule(contractCmd);
  const contractReceipt = await toolPort.execute({ command: contractCmd, signal });
  assert.equal(contractReceipt.status, "succeeded", contractReceipt.modelContent);
  apply(contractReceipt);

  if (automatic) {
    assert.ok(!tools0.some(tool => tool.function.name === "spawn_subagent"));
    const submit = async command => {
      schedule(command);
      const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal,
        getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
      events.forEach(apply);
    };
    for (const expected of [childA, [pathB]]) {
      const command = next();
      assert.equal(command.kind, "schedule_subagents");
      assert.equal(command.payload.toolCallId, undefined);
      assert.equal(command.payload.optionalImplementation, true);
      assert.deepEqual(command.payload.arguments.required_paths.split("\n"), expected);
      await submit(command);
    }
    const parent = next();
    assert.equal(parent.kind, "request_model");
    assert.deepEqual(parent.payload.parentTask, { id: pathC, title: "Create module C" });
    assert.deepEqual(state.subagents.map(job => job.allowedPaths), [childA, [pathB]]);
    assert.equal(live.childWriteScopes.size, 2);
    schedule(parent);
    apply({ type: "provider.responded", run, idempotencyKey: parent.idempotencyKey, result: {
      visibleText: "", diagnostics: [], toolCalls: [{ id: "write-c", name: "write_file",
        arguments: { path: pathC, content: "export const c = 1;\n" } }],
    } });
    const write = next();
    assert.equal(write.kind, "execute_tool");
    schedule(write);
    apply(await toolPort.execute({ command: write, signal }));
    const settled = await Promise.all([...live.childRuns.values()]);
    assert.deepEqual(settled.map(child => child.status), ["completed", "completed"], settled.map(child => child.summary).join("\n"));
    assert.deepEqual(writes.map(entry => entry.path), [pathC]);
    const join = next(settled.map(child => child.job.id));
    assert.equal(join.kind, "join_subagents");
    assert.equal(join.payload.toolCallId, undefined);
    await submit(join);
    assert.deepEqual(state.subagents.map(job => job.status), ["completed", "completed"]);
    assert.deepEqual(writes.map(entry => entry.path).sort(), [...targets].sort());
    assert.equal(live.childWriteScopes.size, 0);
    assert.equal(state.events.filter(e => e.type === "subagent.handoff_delivered").length, 2);
    assert.notEqual(next().kind, "schedule_subagents");
    return;
  }

  const suggestion = implementationSuggestion(state, live.latestProviderRequestSourceCoverage, 3);
  assert.match(suggestion, /Possible parallel split/i);
  assert.ok(suggestion.includes(pathA) && suggestion.includes(pathB) && suggestion.includes(pathC));
  assert.match(suggestion, /Keep src\/c\.js with the parent/);

  const req1 = next();
  schedule(req1);
  apply({ type: "provider.responded", run, idempotencyKey: req1.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [
      { id: "spawn-a", name: "spawn_subagent", arguments: {
        name: "A", role: "developer", task_kind: "implement", access_mode: "write",
        required_paths: pathA, implementation_operation: "create", implementation_plan: "Create src/a.js",
        objective: "Create module A", success_criteria: "Export a", parent_work: "Create module C in src/c.js",
      } },
      { id: "spawn-b", name: "spawn_subagent", arguments: {
        name: "B", role: "developer", task_kind: "implement", access_mode: "write",
        required_paths: pathB, implementation_operation: "create", implementation_plan: "Create src/b.js",
        objective: "Create module B", success_criteria: "Export b", parent_work: "Create module C in src/c.js",
      } },
      { id: "write-c", name: "write_file", arguments: { path: pathC, content: "export const c = 1;\n" } },
    ],
  } });

  for (const expectedKind of ["schedule_subagents", "schedule_subagents", "execute_tool"]) {
    const cmd = next();
    assert.equal(cmd.kind, expectedKind);
    assert.equal(cmd.payload.optionalDelegationRejected, undefined);
    schedule(cmd);
    if (expectedKind === "execute_tool") {
      const receipt = await toolPort.execute({ command: cmd, signal });
      assert.equal(receipt.status, "succeeded", receipt.modelContent);
      apply(receipt);
    } else {
      const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command: cmd, scheduler, signal,
        getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
      events.forEach(apply);
    }
  }

  assert.equal(state.subagents.length, 2);
  assert.deepEqual(state.subagents.map(job => job.allowedPaths), [[pathA], [pathB]]);
  assert.deepEqual(writes, [{ path: pathC, content: "export const c = 1;\n" }]);

  const req2 = next();
  schedule(req2);
  apply({ type: "provider.responded", run, idempotencyKey: req2.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [{
      id: "join-both", name: "wait_subagents",
      arguments: {
        subagent_ids: state.subagents.map(kernel.runtimeV2SubagentModelHandle).join(","),
        dependency: "Integrate A, B, and C",
      },
    }],
  } });
  const joinCmd = next();
  assert.equal(joinCmd.kind, "join_subagents");
  schedule(joinCmd);
  const joinEvents = await kernel.executeRuntimeV2SchedulerLifecycle({ command: joinCmd, scheduler, signal,
    getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
  joinEvents.forEach(apply);

  assert.deepEqual(state.subagents.map(job => job.status), ["completed", "completed"]);
  assert.deepEqual(writes.map(entry => entry.path).sort(), [pathA, pathB, pathC]);
  assert.equal(live.childWriteScopes.size, 0);
});
