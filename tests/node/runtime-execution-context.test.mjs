import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        path.join(base, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTs(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(
    module.exports,
    module,
    runtimeRequire,
  );
  cache.set(normalized, module.exports);
  return module.exports;
}

const toolDiscovery = loadTs(path.join(workspaceRoot, "src/lib/toolSearch.ts"));
const requestPolicy = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderRequestPolicy.ts"));
test.afterEach(() => toolDiscovery.clearUnlockedToolsForSession());
const providerTools = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderTools.ts",
));
const providerToolSurface = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/providerToolSurface.ts",
));
const authorization = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionAuthorization.ts",
));
const correctiveMutationPolicy = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/correctiveMutationPolicy.ts",
));
const evidence = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionEvidence.ts",
));
const providerContext = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderContext.ts",
));
const providerHistory = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderHistory.ts",
));
const providerRequest = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderRequest.ts",
));
const providerPort = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderPort.ts",
));
const executionContext = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionContext.ts",
));
const providerSurfaceRejection = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderSurfaceRejection.ts",
));
const providerDeadline = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderDeadline.ts",
));
const executionTypes = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionTypes.ts",
));
const providerEffectFacts = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderEffectFacts.ts",
));
const providerActionWindow = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionProviderActionWindow.ts",
));
const executionAcceptance = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionAcceptance.ts",
));
const executionOutcome = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionOutcome.ts",
));
const executionToolPort = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionToolPort.ts",
));
const executionMutationPreflight = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionMutationPreflight.ts",
));
const executionToolDeadline = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionToolDeadline.ts",
));
const executionText = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionText.ts",
));
const sourceNavigation = loadTs(path.join(workspaceRoot, "src/lib/sourceNavigation.ts"));

test("workspace navigation remains budgeted discovery even when read_file has an exact file version", () => {
  const path = "src/large.ts";
  const contentVersion = `sha256-${"a".repeat(64)}`;
  const args = { path };
  const navigation = {
    type: "workspace.source_navigation", path, reason: "large_file", contentVersion,
    totalLines: 1000,
    symbols: Array.from({ length: 20 }, (_, i) => ({ name: `fn${i}`, qualifiedName: `fn${i}`,
      signature: `function fn${i}()`, startLine: i * 50 + 1, endLine: i * 50 + 4 })),
  };
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const command = { idempotencyKey: "navigate", kind: "execute_tool", phase: "observing", run: {}, payload: {} };
  const input = { live, context: { runtimeContextBudget: { readWindowChars: 1200 } } };
  const modelContent = executionText.boundedRuntimeV2ToolContent("read_file", navigation,
    input.context.runtimeContextBudget, { parallelReadCount: 2 });
  assert.ok(modelContent.length <= 600);
  assert.equal(JSON.parse(modelContent).truncated, true);
  assert.ok(JSON.parse(modelContent).symbols.length > 0);
  assert.doesNotMatch(modelContent, /READ_FILE_RESULT/);
  const event = evidence.toolCompletionFor(input, command, "read_file", args, path, navigation, "succeeded");
  assert.equal(event.status, "succeeded");
  assert.deepEqual(event.evidence, []);
  assert.equal(sourceNavigation.sourceReadIntent(args), "auto");
  assert.equal(sourceNavigation.sourceReadIntent({ path, start_line: 1 }), "source");
  assert.equal(sourceNavigation.sourceReadIntent({ path, start_char: 0 }), "source");
  assert.equal(sourceNavigation.sourceReadIntent({ path, max_chars: 900 }), "source");
  assert.equal(sourceNavigation.sourceReadIntent({ path, symbol: "fn19" }), "symbol");
  assert.equal(sourceNavigation.sourceReadIntent({ path, symbol: "fn19", start_line: 952, expected_version: contentVersion }), "symbol");
  assert.equal(sourceNavigation.sourceReadIntent({ path, symbol: "fn19", start_line: 1, end_line: 3, expected_version: contentVersion }), "source");
});
const modelToolReceipt = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/readOnlyToolReceipt.ts",
));
const executionToolDefinitions = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionToolDefinitions.ts",
));
const executionContract = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionContract.ts",
));
const executionContractAdvance = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionContractAdvance.ts",
));
const validationCorrection = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionValidationCorrection.ts",
));
const subagentContext = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentContext.ts",
));
const subagentScopes = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentScopes.ts",
));
const subagentRunner = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentRunner.ts",
));
const subagentPolicy = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentPolicy.ts",
));
const schedulerPort = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSchedulerPort.ts",
));
const subagentCandidate = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentCandidate.ts",
));
const reducerGuards = loadTs(path.join(
  workspaceRoot,
  "src/lib/runtime/reducerGuards.ts",
));
const subagentWriteScope = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionSubagentWriteScope.ts",
));
const runtime = loadTs(path.join(
  workspaceRoot,
  "src/lib/runtime/index.ts",
));

test("the shared child runway includes the exact two-minute boundary", () => {
  const minimum = runtime.RUNTIME_V2_SUBAGENT_MIN_START_REMAINING_MS;
  assert.equal(runtime.runtimeV2SubagentStartHasRunway({ now: 10 }), true);
  assert.equal(runtime.runtimeV2SubagentStartHasRunway({
    now: 10,
    lifecycleDeadlineAt: Number.POSITIVE_INFINITY,
  }), true);
  assert.equal(runtime.runtimeV2SubagentStartHasRunway({
    now: 10,
    lifecycleDeadlineAt: 10 + minimum,
  }), true);
  assert.equal(runtime.runtimeV2SubagentStartHasRunway({
    now: 10,
    lifecycleDeadlineAt: 10 + minimum - 1,
  }), false);
});

function collaborationSurfaceFixture(mode, payload = {}, options = {}) {
  const turn = {
    workspaceKey: "/fixture", sessionKey: `collaboration-${mode}`, sessionEpoch: "epoch",
    clientSubmissionId: `submission-${mode}`, turnId: `turn-collaboration-${mode}`,
  };
  const aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 0,
    eventId: `admit-${mode}`, at: 1, type: "turn.admitted", turn,
    strategy: "execute",
    ...(options.requirement ? { subagentRequirement: options.requirement } : {}),
    objective: "在当前 Unity 场景创建一个持续弹跳的粉色球，并核对运行结果。",
    constraints: [], acceptanceCriteria: ["The requested scene is verified."],
    acceptanceCriterionIds: ["criterion-user-objective"],
  });
  const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: 1, aggregate, updatedAt: 1 });
  const sessionKey = `surface-${mode}-${JSON.stringify(payload)}-${JSON.stringify(options)}`;
  const toolSearch = loadTs(path.join(workspaceRoot, "src/lib/toolSearch.ts"));
  toolSearch.clearUnlockedToolsForSession(sessionKey);
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
      context: {
        turnId: turn.turnId, runSessionKey: sessionKey,
        runWorkspace: options.workspace ?? "/fixture",
        runtimeRunIntent: mode === "analyze" || mode === "chat" ? "analyze" : "execute",
        turnInputContextSignals: { attachedFilePaths: options.attachedFilePaths || [] },
      },
      now: () => 1,
      lifecycleDeadlineAt: options.deadlineAt ?? 200_000,
    },
    command: {
      ...command("observing"),
      payload: {
        mode, collaborationAllowed: true, collaborationPreferred: true,
        collaborationRequestMode: "parallel", remainingSubagentCapacity: 1, ...payload,
      },
    },
    actionWindow: options.actionWindow,
    available: options.available ?? [
      "glob_search", "grep_search", "read_file", "replace_in_file", "write_file",
      "run_command", "tool_search", "load_skill", "spawn_subagent", "wait_subagents",
      "browser_evaluate", "read_document",
    ].map(definition),
  });
  assert.deepEqual([...toolSearch.getUnlockedToolsForSession(sessionKey)], [],
    "a collaboration toggle must work without prompt keywords or a prior tool_search unlock");
  return options.definitions ? selected : selected.map((tool) => tool.function.name);
}

test("automatic wait is appended after the stable tool prefix and survives settlement", () => {
  for (const mode of ["execute", "analyze"]) {
    const payload = { automaticDelegation: true, modelDelegationAllowed: false, collaborationRequiresProposal: true };
    const names = patch => collaborationSurfaceFixture(mode, { ...payload, ...patch }, { requirement: "optional" });
    const first = names({});
    assert.ok(!first.includes("spawn_subagent") && !first.includes("wait_subagents"));
    const running = names({ activeSubagents: [{ id: "reader" }] });
    assert.deepEqual(running, [...first, "wait_subagents"]);
    assert.deepEqual(names({ settledSubagentCount: 1, allSubagentsSettled: true }), running);
  }
});

test("explicit collaboration exposes the parent contract only where a direct staged edit can use it", () => {
  const contract = "record_execution_contract";
  const available = executionToolDefinitions.runtimeV2ToolDefinitions().filter(tool =>
    [contract, "spawn_subagent", "tool_search", "read_file", "replace_in_file"].includes(tool.function.name));
  const offered = (mode, options = {}, request = {}) => Object.fromEntries(collaborationSurfaceFixture(mode,
    { collaborationRequiresProposal: false, ...request },
    { requirement: "required", definitions: true, available, ...options },
  ).map(tool => [tool.function.name, tool.function]));
  for (const mode of ["execute", "validate"]) {
    const direct = offered(mode);
    assert.ok(direct[contract], "the parent can discover the prerequisite before scheduling a write");
    assert.match(direct.spawn_subagent.description, /record_execution_contract/);
    assert.ok(direct.spawn_subagent.parameters.properties.task_kind.enum.includes("implement"));
    assert.ok(direct.replace_in_file, "direct edits stay available");
    assert.ok(!offered(mode, {}, { collaborationAllowed: false })[contract]);
    const preferred = offered(mode, { requirement: "optional" }, {
      collaborationPreferred: true, collaborationRequiresProposal: true, modelDelegationAllowed: true,
    });
    assert.ok(preferred[contract], "preferred collaboration exposes the contract to unlock parallel write delegation");
    assert.match(preferred.spawn_subagent.description, /record_execution_contract/);
    assert.ok(offered(mode, { requirement: "optional" }, {
      collaborationPreferred: false, collaborationRequiresProposal: true, modelDelegationAllowed: true,
    })[contract], "the explicit optional path also keeps its prerequisite stable");
    const automatic = offered(mode, { requirement: "optional" }, {
      collaborationPreferred: true, collaborationRequiresProposal: true, automaticDelegation: true, modelDelegationAllowed: false,
    });
    assert.ok(automatic[contract]);
    assert.ok(!automatic.spawn_subagent, "the scheduler owns the split");
    const restricted = offered(mode, { available: available.filter(tool => tool.function.name !== contract) });
    assert.ok(!restricted[contract]);
    assert.doesNotMatch(restricted.spawn_subagent.description, /record_execution_contract/);
  }
  const read = offered("analyze");
  assert.ok(!read[contract]);
  assert.deepEqual(read.spawn_subagent.parameters.properties.access_mode.enum, ["read"]);
  assert.ok(!read.spawn_subagent.parameters.properties.implementation_plan);
  assert.doesNotMatch(read.spawn_subagent.description, /WorkPlan|record_execution_contract/);
  assert.ok(available.find(tool => tool.function.name === "spawn_subagent").function.parameters.properties.implementation_plan);
  const stableTurn = {
    workspaceKey: "/fixture", sessionKey: "s-stable", sessionEpoch: "epoch",
    clientSubmissionId: "sub-stable", turnId: "t-stable",
  };
  const stableAggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 0,
    eventId: "admit-stable", at: 1, type: "turn.admitted", turn: stableTurn,
    strategy: "execute",
    objective: "Implement two independent modules.",
    constraints: [], acceptanceCriteria: ["Both modules verified."],
    acceptanceCriterionIds: ["criterion-user-objective"],
  });
  const stableCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 1,
    updatedAt: 1,
    aggregate: stableAggregate,
  });
  const stableWithContract = (extraPayload = {}) => providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture", turnId: "t-stable", runtimeRunIntent: "execute" },
      get: () => ({ runtimeV2Checkpoints: { "t-stable": stableCheckpoint } }),
    },
    command: { ...command("acting"), payload: {
      mode: "execute",
      collaborationAllowed: true,
      collaborationPreferred: true,
      collaborationRequiresProposal: true,
      modelDelegationAllowed: true,
      remainingSubagentCapacity: 2,
      ...extraPayload,
    } },
    available,
  });
  const basePreferredTools = stableWithContract();
  assert.deepEqual(
    stableWithContract({ modelDelegationAllowed: false, proactiveSkipReason: "slots_in_use", activeSubagents: [{ id: "c1" }] }),
    basePreferredTools,
    "preferred collaboration keeps identical tool definitions while slots are in use",
  );
  assert.deepEqual(
    stableWithContract({ modelImplementationAllowed: true, delegationHints: [{ primaryEvidence: [{ path: "a.ts", id: "e1" }] }] }),
    basePreferredTools,
    "preferred collaboration keeps identical tool definitions when implementation hints activate",
  );
});

test("subagent instructions survive candidate preparation and scheduling with their final constraints intact", () => {
  const runtime = loadTs(path.join(workspaceRoot, "src/lib/runtime/index.ts"));
  const objective = "Check each exported symbol. ".repeat(100) + "Preserve existing entry points.";
  const success = "Check compatibility. ".repeat(55) + "Preserve behavior on error.";
  const output = "Describe the result. ".repeat(55) + "Include the evidence.";
  const plan = "Keep the implementation compatible. ".repeat(130) + "Limit changes to this module.";
  for (const write of [false, true]) {
    const { run } = command("acting");
    const candidate = subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
      kind: "schedule_subagents", idempotencyKey: "start", run, phase: "acting",
      payload: { toolCallId: "spawn", arguments: {
        objective, required_paths: "src/module.ts", expected_output: output, success_criteria: success,
        ...(write ? { task_kind: "implement", access_mode: "write", implementation_operation: "modify", implementation_plan: plan } : {}),
      } },
    });
    const { jobs: [job] } = runtime.scheduleRuntimeV2Subagents({
      parentRun: run, candidates: [candidate], maxActiveJobs: 1, requestedAt: 1, nextId: () => "child",
    });
    for (const task of [candidate, job]) {
      assert.equal(task.objective, objective);
      assert.equal(task.successCriteria, success);
      assert.equal(task.expectedOutput, output);
      assert.equal(task.implementationPlan, write ? plan : undefined);
      assert.equal(task.accessMode, write ? "write" : "read");
      assert.deepEqual(task.allowedPaths, ["src/module.ts"]);
    }
    assert.notEqual(runtime.runtimeV2SubagentSemanticIdentity(candidate),
      runtime.runtimeV2SubagentSemanticIdentity({ ...candidate, objective: objective + " Include tests." }));
  }
});

test("optional collaboration advertises only tools actionable in this request", () => {
  const { TOOL_DEFINITIONS } = loadTs(path.join(workspaceRoot, "src/lib/toolSchemas.ts"));
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "spawn_subagent");
  const canonical = TOOL_DEFINITIONS.find(tool => tool.function.name === "spawn_subagent");
  for (const mode of ["execute", "validate", "analyze"]) {
    const choice = { modelDelegationAllowed: true, collaborationRequiresProposal: true, delegationHints: [] };
    const [optional] = providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: { context: { runWorkspace: "/fixture" } },
      command: { ...command("observing"), payload: { ...choice, mode, collaborationAllowed: true, remainingSubagentCapacity: 1 } },
      available: [spawn],
    });
    assert.deepEqual(Object.keys(optional.function.parameters.properties).sort(), ["objective", "required_paths"]);
    assert.match(optional.function.description, /read-only.*findings.*handle the edits/i);
    assert.match(optional.function.parameters.properties.objective.description, /只读.*父任务/);
    const read = { objective: "Review lifecycle", required_paths: "src/lifecycle.ts" };
    for (const extra of [{ access_mode: "write" }, { evidence_refs: "stale" }]) {
      const normalized = providerTools.normalizeRuntimeV2ProviderToolCalls([{
        id: "unexpected-scope", name: "spawn_subagent", arguments: { ...read, ...extra },
      }], [optional]);
      assert.match(providerTools.runtimeV2ProviderToolArgumentViolation(normalized, [optional])?.reason ?? "",
        /is not advertised/, "a narrower offer cannot silently strip an explicit scope or evidence constraint");
    }
    const withOffer = (offer) => providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: { context: { runWorkspace: "/fixture" } },
      command: { ...command("observing"), payload: { ...choice, ...offer, mode, collaborationAllowed: true, remainingSubagentCapacity: 1 } },
      available: [spawn],
    })[0].function.parameters.properties;
    const observed = withOffer({ delegationSourceTargets: [{ path: "a.ts", id: "a" }, { path: "b.ts", id: "b" }] });
    assert.deepEqual(Object.keys(observed).sort(), ["objective", "required_paths"]);
    assert.ok(withOffer({ delegationHints: [{ primaryEvidence: [{ path: "a.ts", id: "a" }] }] }).evidence_refs);
    assert.deepEqual(optional.function.parameters.required.toSorted(), ["objective", "required_paths"]);
    assert.ok(optional.function.parameters.required.every(key => key in optional.function.parameters.properties));
    assert.deepEqual(spawn.function.parameters.required, canonical.function.parameters.required);
    assert.match(optional.function.description, /focused read-only question.*assigned files/i);
    assert.match(optional.function.parameters.properties.required_paths.description, /相对路径/);
    assert.ok(spawn.function.parameters.properties.task_kind.enum.includes("implement"), "the canonical tool remains unchanged");
    assert.ok(collaborationSurfaceFixture(mode, choice).includes("spawn_subagent"));
    assert.ok(!collaborationSurfaceFixture(mode, { ...choice, collaborationAllowed: false }).includes("spawn_subagent"));
    assert.ok(!collaborationSurfaceFixture(mode, choice, { workspace: "" }).includes("spawn_subagent"));
    assert.ok(!collaborationSurfaceFixture(mode, choice, { actionWindow: "closed_recovery" }).includes("spawn_subagent"));
    const hint = { primaryEvidence: [{ id: "E1", path: "src/branch.ts" }] };
    const selected = collaborationSurfaceFixture(mode, { delegationHints: [hint] });
    assert.ok(selected.includes("spawn_subagent"), `${mode} exposes the evidenced proposal`);
    assert.ok(selected.includes("wait_subagents"), `${mode} stabilizes wait_subagents alongside spawn_subagent`);
    assert.ok(!selected.includes("browser_evaluate"), "ordinary extensions still require discovery");
    assert.ok(selected.includes("read_file"));
    assert.equal(selected.includes("write_file"), mode !== "analyze", "analysis remains read-only");
  }
});

test("compact collaboration tools honor eligible scope, active children, and workspace boundaries", () => {
  for (const mode of ["execute", "validate", "analyze"]) {
    const baseline = collaborationSurfaceFixture(mode);
    const forbidden = collaborationSurfaceFixture(mode, { collaborationAllowed: false });
    assert.ok(!forbidden.includes("spawn_subagent"), `${mode} cannot bypass collaborationAllowed=false`);
    assert.ok(!forbidden.includes("wait_subagents"), `${mode} cannot expose wait_subagents when collaborationAllowed=false`);
    const omitted = collaborationSurfaceFixture(mode, { collaborationAllowed: undefined });
    assert.ok(!omitted.includes("spawn_subagent"), `${mode} does not inject spawn_subagent when collaborationAllowed is omitted`);
    assert.ok(!omitted.includes("wait_subagents"), `${mode} does not inject wait_subagents when collaborationAllowed is omitted`);

    assert.ok(!baseline.includes("spawn_subagent"));
    assert.ok(!baseline.includes("wait_subagents"));
    assert.deepEqual(collaborationSurfaceFixture(mode, { collaborationPreferred: false, collaborationRequiresProposal: true }), baseline,
      "allowed optional collaboration still needs a proposal scope");
    assert.deepEqual(collaborationSurfaceFixture(mode, { activeSubagents: [{ id: "active-child" }] }).filter(name => /subagent/.test(name)), ["spawn_subagent", "wait_subagents"]);
    assert.deepEqual(collaborationSurfaceFixture(mode, { activeSubagents: [{ id: "active-child" }], remainingSubagentCapacity: 0 }).filter(name => /subagent/.test(name)), ["wait_subagents"]);
    assert.deepEqual(collaborationSurfaceFixture(mode, { collaborationRequired: true }).filter(name => /subagent/.test(name)), ["spawn_subagent", "wait_subagents"]);
    const baseSpawnChoice = {
      collaborationRequiresProposal: true,
      modelDelegationAllowed: true,
      remainingSubagentCapacity: 1,
      delegationSourceTargets: [{ path: "a.ts", id: "a" }, { path: "b.ts", id: "b" }],
    };
    const spawnDef = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "spawn_subagent");
    const waitDef = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "wait_subagents");
    const toolsAtOpen = providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: { context: { runWorkspace: "/fixture" } },
      command: { ...command("observing"), payload: { ...baseSpawnChoice, mode, collaborationAllowed: true } },
      available: [spawnDef, waitDef],
    }).filter(tool => /subagent/.test(tool.function.name));
    const toolsWhileFull = providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: { context: { runWorkspace: "/fixture" } },
      command: { ...command("observing"), payload: {
        ...baseSpawnChoice,
        mode,
        collaborationAllowed: true,
        modelDelegationAllowed: false,
        proactiveSkipReason: "slots_in_use",
        activeSubagents: [{ id: "active-child" }],
      } },
      available: [spawnDef, waitDef],
    }).filter(tool => /subagent/.test(tool.function.name));
    const toolsAfterSettled = providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: { context: { runWorkspace: "/fixture" } },
      command: { ...command("observing"), payload: {
        ...baseSpawnChoice,
        mode,
        collaborationAllowed: true,
        modelDelegationAllowed: false,
        allSubagentsSettled: true,
        settledSubagentCount: 1,
      } },
      available: [spawnDef, waitDef],
    }).filter(tool => /subagent/.test(tool.function.name));
    assert.deepEqual(toolsAtOpen.map(t => t.function.name), ["spawn_subagent", "wait_subagents"]);
    assert.deepEqual(toolsWhileFull, toolsAtOpen, `${mode} keeps identical collaboration schema while slots are in use`);
    assert.deepEqual(toolsAfterSettled, toolsAtOpen, `${mode} keeps identical collaboration schema after children settle`);
  }
  for (const [mode, options] of [
    ["chat", { workspace: "" }],
    ["analyze", { workspace: "", attachedFilePaths: ["/fixture/report.csv"] }],
    ["execute", { workspace: "" }],
  ]) {
    const selected = collaborationSurfaceFixture(mode, {}, options);
    assert.ok(!selected.includes("spawn_subagent"), `${mode} without workspace does not gain workspace delegation`);
    assert.ok(!selected.includes("wait_subagents"), `${mode} without workspace does not gain wait_subagents`);
    if (mode !== "execute") assert.ok(!selected.includes("write_file"));
  }
  assert.deepEqual(collaborationSurfaceFixture("conclude", {}), []);
  assert.deepEqual(collaborationSurfaceFixture("conclude", { activeSubagents: [{ id: "active-child" }] }), ["wait_subagents"]);
  assert.deepEqual(collaborationSurfaceFixture("conclude", {
    conclusionKind: "read_only", activeSubagents: [{ id: "active-child" }],
  }), []);
});

test("an explicit zero child budget cannot fall back to later active capacity", () => {
  assert.equal(
    subagentCandidate.runtimeV2SubagentTotalBudgetFromCommand({
      payload: {
        maxChildRuns: 0,
        maxActiveSubagents: 2,
      },
    }),
    0,
  );
});

test("unclassified direct Execute acceptance remains durably unclassified", () => {
  assert.deepEqual(
    executionAcceptance.runtimeV2ExecuteAcceptanceEvidenceRequirements(),
    [],
  );
  assert.deepEqual(
    executionAcceptance.runtimeV2ExecuteAcceptanceEvidenceRequirements([
      { evidenceRequirement: "static" },
      {},
      { evidenceRequirement: "interaction" },
    ]),
    ["static", null, "interaction"],
  );
});

test("Execute text-envelope recovery propagates the structured-action requirement", () => {
  const source = fs.readFileSync(path.join(
    workspaceRoot,
    "src/store/runtime/executionProviderRequest.ts",
  ), "utf8");
  assert.match(
    source,
    /containsProviderTextEnvelopePrompt\(\s*input\.ports\.context\.phaseLanguage,\s*structuredActionRequired\s*,?\s*\)/,
  );
  assert.doesNotMatch(
    source,
    /containsProviderTextEnvelopePrompt\(\s*input\.ports\.context\.phaseLanguage,\s*false\s*,?\s*\)/,
  );
  assert.match(
    providerContext.containsProviderTextEnvelopePrompt("en", true),
    /structured tool call is required now/i,
  );
});

test("the production terminal adapter keeps execute and validate prose in recovery", () => {
  for (const [phase, mode] of [
    ["observing", "execute"],
    ["validating", "validate"],
  ]) {
    const turn = {
      workspaceKey: "/fixture",
      sessionKey: `session-${mode}`,
      sessionEpoch: "epoch",
      clientSubmissionId: `submission-${mode}`,
      turnId: `turn-${mode}`,
    };
    const run = {
      sessionKey: turn.sessionKey,
      sessionEpoch: turn.sessionEpoch,
      turnId: turn.turnId,
      runId: `run-${mode}`,
      parentRunId: null,
      attemptId: `attempt-${mode}`,
    };
    let sequence = 0;
    const nextEvent = (type, fields) => ({
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: sequence++,
      eventId: `${mode}-event-${sequence}`,
      at: sequence,
      type,
      ...fields,
    });
    let aggregate = runtime.transition(null, nextEvent("turn.admitted", {
      turn,
      strategy: "execute",
      objective: "Repair the fixture.",
      constraints: [],
      acceptanceCriteria: ["The fixture is repaired."],
      acceptanceCriterionIds: ["criterion-user-objective"],
      acceptanceEvidenceRequirements: [null],
    }));
    aggregate = runtime.transition(aggregate, nextEvent("run.started", {
      run,
      phase,
    }));
    const command = {
      idempotencyKey: `${run.runId}:request-model`,
      kind: "request_model",
      run,
      phase,
      payload: { mode },
    };
    aggregate = runtime.transition(aggregate, nextEvent("command.scheduled", {
      run,
      command,
    }));
    aggregate = runtime.transition(aggregate, nextEvent("provider.responded", {
      run,
      idempotencyKey: command.idempotencyKey,
      result: {
        visibleText: "I would continue with the available tools.",
        toolCalls: [],
        diagnostics: [],
      },
    }));

    assert.equal(executionOutcome.runtimeV2ExecuteTerminalDecision({
      aggregate,
      signal: new AbortController().signal,
    }), null);
    assert.equal(
      runtime.deriveRuntimeV2ProviderRecoveryPressure(aggregate)?.occurrence,
      1,
    );
  }
});

test("a shared lifecycle boundary stays distinct from a tool timeout", async () => {
  await assert.rejects(
    executionToolDeadline.executeRuntimeV2ToolWithDeadline({
      toolName: "read_file",
      lifecycleDeadlineAt: 100,
      now: () => 100,
      task: async () => "unreachable",
    }),
    (error) => {
      assert.equal(runtime.isRuntimeV2LifecycleDeadlineError(error), true);
      return true;
    },
  );
});

test("a provider request reports the shared lifecycle boundary without a transport failure", async () => {
  const events = [];
  const lifecycleDeadlineAt = Date.now() + 5;
  const command = {
    idempotencyKey: "provider-lifecycle",
    kind: "request_provider",
    phase: "observing",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {},
  };
  await assert.rejects(
    providerDeadline.executeRuntimeV2ProviderWithDeadline({
      ports: {
        lifecycleDeadlineAt,
        logStoreEvent: (event, payload) => events.push({ event, payload }),
      },
      command,
      requestDeadlineAt: lifecycleDeadlineAt,
      transport: "native_auto",
      signal: new AbortController().signal,
      task: () => new Promise(() => undefined),
    }),
    (error) => {
      assert.equal(runtime.isRuntimeV2LifecycleDeadlineError(error), true);
      return true;
    },
  );
  assert.deepEqual(
    events.map((entry) => entry.event),
    ["runtime_v2_lifecycle_deadline_reached"],
  );
});

test("ordinary Execute provider requests have no default whole-request wall-clock deadline", async () => {
  assert.equal(
    providerPort.runtimeV2ExecutionProviderDeadlineAt(1_000),
    undefined,
    "normal Execute must use the transport phase watchdog instead of a total Run/request deadline",
  );

  let observedTimeout = "not-called";
  const result = await providerDeadline.executeRuntimeV2ProviderWithDeadline({
    ports: {
      logStoreEvent: () => undefined,
    },
    command: {
      idempotencyKey: "provider-unbounded-execute",
      kind: "request_model",
      phase: "acting",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: { mode: "execute" },
    },
    requestDeadlineAt: undefined,
    transport: "native_auto",
    signal: new AbortController().signal,
    task: async ({ timeoutMs }) => {
      observedTimeout = timeoutMs;
      return "completed";
    },
  });

  assert.equal(result, "completed");
  assert.equal(observedTimeout, undefined);
});

test("successful empty tool output is explicit model evidence", () => {
  assert.equal(
    evidence.toolResultContentForModel(""),
    "TOOL_RESULT_EMPTY: the tool completed successfully and returned no content or matches.",
  );
  assert.equal(
    evidence.toolResultContentForModel(null),
    "TOOL_RESULT_EMPTY: the tool completed successfully and returned no content or matches.",
  );
});

test("production command receipt preserves a complete structured result that fits the Run window", () => {
  const stdout = JSON.stringify({ success: true, data: { entries: [
    { name: "related catalog entry", description: "x".repeat(18_000) },
    { name: "requested target", schema: { required: ["TARGET_SCHEMA_EVIDENCE"] } },
  ] } });
  const nativeResult = { exitCode: 0, success: true, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false };
  const content = modelToolReceipt.runtimeV2ToolModelContent({ context: {
    runtimeRunIntent: "execute", runtimeContextBudget: { readWindowChars: 64_000, inputBudget: 101_581, outputBudget: 4096 },
  } }, "run_command", nativeResult);
  assert.ok(content.includes("TARGET_SCHEMA_EVIDENCE"), "the result fits the Run window but its tail schema was discarded");
  assert.equal(content, evidence.toolResultContentForModel(nativeResult));
  assert.equal(JSON.parse(content.slice("exitCode: 0\n".length)).data.entries[1].schema.required[0], "TARGET_SCHEMA_EVIDENCE");
});

test("command result windows charge escaped metadata and report the exact original UTF16 prefix", () => {
  const stdout = JSON.stringify({ data: "quotes\" and slashes\\ and emoji😀\n".repeat(3_000), tail: "OUTSIDE_WINDOW" });
  const nativeResult = { exitCode: 0, success: true, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false };
  const original = evidence.toolResultContentForModel(nativeResult);
  const content = modelToolReceipt.runtimeV2ToolModelContent({ context: {
    runtimeRunIntent: "execute", runtimeContextBudget: { readWindowChars: 16_000 },
  } }, "run_command", nativeResult, { parallelReadCount: 2 });
  assert.ok(content.length <= 8_000, "serialized partial envelope must fit its shared allocation");
  const window = JSON.parse(content);
  assert.equal(window.type, "tool.result_window");
  assert.equal(window.truncated, true);
  assert.equal(window.contentFormat, "partial_text", "the prefix is not advertised as a complete JSON document");
  assert.equal(window.totalChars, original.length);
  assert.deepEqual(window.returnedRange, { startChar: 0, endChar: window.returnedChars });
  assert.equal(window.content, original.slice(0, window.returnedChars));
  assert.equal(window.content.length, window.returnedChars);
  assert.equal(window.continuationAvailable, false, "no cursor or retained output is promised");
  assert.equal(/[\uD800-\uDBFF]$/.test(window.content), false, "the result never splits a surrogate pair");
  assert.doesNotMatch(window.content, /OUTSIDE_WINDOW/);
  assert.ok(content.length > window.content.length, "escaping and metadata consume the same allocation");
});

test("command output has a bounded null-budget fallback and preserves empty and lossless source contracts", () => {
  const text = "x".repeat(20_000);
  const fallback = executionText.boundedRuntimeV2ToolContent("run_command", text, null);
  assert.ok(fallback.length <= 12_000);
  const partial = JSON.parse(fallback);
  assert.equal(partial.totalChars, text.length);
  assert.equal(partial.content, text.slice(0, partial.returnedRange.endChar));
  for (const value of [null, undefined]) {
    assert.equal(executionText.boundedRuntimeV2ToolContent("run_command", value, { readWindowChars: 64_000 }), "");
  }
  for (const name of ["read_file", "load_skill"]) {
    const lossless = `  ${text}\n`;
    assert.equal(executionText.boundedRuntimeV2ToolContent(name, lossless, { readWindowChars: 1_000 }, { parallelReadCount: 3 }), lossless);
  }
});

test("read_file model context preserves source text without command-result decoding or trimming", () => {
  const source =
    " \t{\"stdout\":\"source\",\"error\":\"literal\",\"exitCode\":9}\n";

  assert.equal(
    executionText.runtimeV2SourceToolContent(source),
    source,
  );
  assert.equal(
    executionText.boundedRuntimeV2ToolContent("read_file", source),
    source,
  );
});

test("an incomplete character window stays actionable but grants no mutation coverage", () => {
  const result = [
    "READ_FILE_RESULT",
    "path: fixtures/minified.js",
    "contentVersion: sha-minified-v1",
    "truncated: true",
    "totalLines: 1",
    "totalChars: 96000",
    "returnedLines: 0-0",
    "returnedChars: 32000",
    "returnedCharRange: 0-32000",
    "nextStartChar: 32000",
    "note: continue with start_char: 32000 on the same content version.",
    "---CONTENT START---",
    "MINIFIED_SOURCE_PREFIX",
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    content: "Inspect the minified source.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-minified-prefix",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "fixtures/minified.js",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-minified-prefix",
    content: result,
  }];
  const decisionView =
    providerHistory.buildRuntimeV2DecisionView(messages);

  assert.match(
    decisionView.map((message) => String(message.content || "")).join("\n"),
    /nextStartChar: 32000/,
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      decisionView,
      "/tmp/runtime-v2-character-window",
    ),
    [],
  );
});

test("a malformed READ_FILE_RESULT cannot fall through as raw source authority", () => {
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "malformed-source",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "malformed-source",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: false",
      "totalLines: 1000",
      "totalChars: 30000",
      "returnedLines: 1-1000",
      "returnedChars: 12",
      "---CONTENT START---",
      "short source",
      "---CONTENT END---",
    ].join("\n"),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([[
      "malformed-source",
      { target: "src/main.js", version: "main-v1" },
    ]]),
  };

  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      providerHistory.buildRuntimeV2DecisionView(messages, effects),
      "/tmp/runtime-v2-malformed-source",
      effects,
    ),
    [],
  );
});

test("a real raw small-file result retains versioned source authority", () => {
  const source = "export const ready = true;\n";
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "raw-small-source",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/small.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "raw-small-source",
    content: source,
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([[
      "raw-small-source",
      { target: "src/small.js", version: "small-v1" },
    ]]),
  };

  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      providerHistory.buildRuntimeV2DecisionView(messages, effects),
      "/tmp/runtime-v2-raw-small-source",
      effects,
    ),
    [{
      target: "src/small.js",
      version: "small-v1",
      totalLines: 2,
      windows: [{
        startLine: 1,
        endLine: 2,
        content: source,
      }],
      complete: true,
    }],
  );
});

test("a replay receipt never creates source authority even with a conflicting source fact", () => {
  const source = "export const replayed = true;";
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "replayed-source",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/replayed.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "replayed-source",
    content: [
      "READ_FILE_RESULT",
      "path: src/replayed.js",
      "contentVersion: replayed-v1",
      "truncated: false",
      "totalLines: 1",
      `totalChars: ${source.length}`,
      "returnedLines: 1-1",
      `returnedChars: ${source.length}`,
      "---CONTENT START---",
      source,
      "---CONTENT END---",
    ].join("\n"),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["replayed-source"]),
    sourceReadVersionsByToolCallId: new Map([[
      "replayed-source",
      { target: "src/replayed.js", version: "replayed-v1" },
    ]]),
  };

  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      providerHistory.buildRuntimeV2DecisionView(messages, effects),
      "/tmp/runtime-v2-replayed-source",
      effects,
    ),
    [],
  );
});

test("Runtime child scope uses required_paths without widening to the workspace", () => {
  const scheduleCommand = {
    idempotencyKey: "schedule-child",
    kind: "schedule_subagents",
    phase: "acting",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {
      toolCallId: "spawn-call",
      arguments: {
        task_key: "review-editor",
        task_kind: "review",
        name: "Editor reviewer",
        role: "reviewer",
        objective: "Review the editor lifecycle",
        success_criteria: "Report evidence",
        required_paths: "src/components/editor.js",
      },
    },
  };
  const candidate =
    subagentCandidate.runtimeV2ModelSelectedSubagentCandidate(scheduleCommand);
  assert.deepEqual(candidate.allowedPaths, ["src/components/editor.js"]);

  assert.throws(
    () => subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
      ...scheduleCommand,
      payload: {
        ...scheduleCommand.payload,
        arguments: {
          ...scheduleCommand.payload.arguments,
          required_paths: "",
        },
      },
    }),
    /workspace-relative.*allowed_paths or required_paths.*src\/main\.js.*absolute path.*will not widen/i,
  );
});

test("spawn scope normalization admits mixed relative and in-workspace absolute paths", async () => {
  const workspace = "/tmp/runtime-v2-snake-workspace";
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions()
    .find((entry) => entry.function.name === "spawn_subagent");
  assert.ok(spawn);
  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "spawn-snake-review",
    name: "spawn_subagent",
    arguments: {
      task_key: "snake-review",
      task_kind: "review",
      name: "Snake reviewer",
      role: "gameplay reviewer",
      objective: "Review the snake game design boundary.",
      success_criteria: "Return evidence for the game and test owners.",
      required_paths:
        `${workspace}/snake.py,tests/test_snake.py`,
      allowed_paths:
        `tests/test_snake.py,${workspace}/snake.py`,
    },
  }], [spawn], workspace);

  assert.deepEqual(normalized.arguments, {
    task_key: "snake-review",
    task_kind: "review",
    name: "Snake reviewer",
    role: "gameplay reviewer",
    objective: "Review the snake game design boundary.",
    success_criteria: "Return evidence for the game and test owners.",
    required_paths: "snake.py,tests/test_snake.py",
    allowed_paths: "tests/test_snake.py,snake.py",
  });
  assert.equal(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [normalized],
      [spawn],
    ),
    null,
  );

  const run = {
    sessionKey: "session",
    sessionEpoch: "epoch",
    turnId: "turn",
    runId: "run",
    parentRunId: null,
    attemptId: "attempt",
  };
  const command = {
    idempotencyKey: "schedule-snake-review",
    kind: "schedule_subagents",
    phase: "observing",
    run,
    payload: {
      toolCallId: normalized.id,
      arguments: normalized.arguments,
      maxActiveSubagents: 2,
      maxChildRuns: 2,
    },
  };
  const candidate =
    subagentCandidate.runtimeV2ModelSelectedSubagentCandidate(command);
  assert.deepEqual(candidate.allowedPaths, [
    "tests/test_snake.py",
    "snake.py",
  ]);

  const prepared = await schedulerPort.createRuntimeV2SchedulerPort({
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { turnId: run.turnId, runWorkspace: workspace },
    live: executionTypes.createRuntimeV2LiveExecutionState(),
    nextId: () => "child-snake-review",
    now: () => 100,
    lifecycleDeadlineAt: 200_000,
    logStoreEvent: () => undefined,
  }).prepareSchedule({
    run,
    command,
    signal: new AbortController().signal,
  });
  assert.equal(prepared?.type, "subagents.scheduled");
  assert.deepEqual(prepared?.jobs.map((job) => job.allowedPaths), [[
    "tests/test_snake.py",
    "snake.py",
  ]]);
});

test("read-only spawn lists accept arrays and JSON-encoded arrays without widening invalid scopes or implementation", () => {
  const paths = ["src/hooks/useCsvParser.ts", "src/types/order.ts"];
  const tool = executionToolDefinitions.runtimeV2ToolDefinitions().find(entry => entry.function.name === "spawn_subagent");
  const proposer = (args, normalize = false) => {
    const call = { id: "model", name: "spawn_subagent", arguments: { objective: "Review parsing", ...args } };
    const [input] = normalize ? providerTools.normalizeRuntimeV2ProviderToolCalls([call], [tool], "/fixture") : [call];
    return subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
      ...command("observing"), kind: "schedule_subagents", payload: { toolCallId: input.id, arguments: input.arguments },
    });
  };
  const many = Array.from({ length: 64 }, (_, i) => "src/" + i + ".ts");
  assert.deepEqual(proposer({ required_paths: many.join(",") }).allowedPaths, many);
  const limit = Array.from({ length: 4 }, (_, i) => i + "a".repeat(i === 0 ? 999 : 998)).join(",");
  assert.equal(limit.length, 4000);
  assert.deepEqual(proposer({ required_paths: limit }).allowedPaths, limit.split(","));
  assert.throws(() => proposer({ required_paths: limit + "x" }), /4000 characters/);
  assert.throws(() => proposer({ required_paths: "x".repeat(1025) }), /1024 characters/);
  assert.throws(() => proposer({
    task_kind: "implement", access_mode: "write", implementation_operation: "modify",
    implementation_plan: "Update signatures", success_criteria: "Pass tests", required_paths: many.slice(0, 7).join(","),
  }), /at most 6/);
  for (const normalize of [true, false]) {
    for (const required_paths of [paths, JSON.stringify(paths)]) {
      assert.deepEqual(proposer({ required_paths }, normalize).allowedPaths, paths);
    }
    for (const invalid of [["src", 3], ["src", "../admin"], ["src", "/"], ["src", "a,b"], ["src", "*"], ["src", ""], []]) {
      assert.throws(() => proposer({ required_paths: JSON.stringify(invalid) }, normalize), /workspace-relative/);
    }
    assert.throws(() => proposer({
      task_kind: "implement", access_mode: "write", implementation_operation: "modify",
      implementation_plan: "Replace function body", success_criteria: "Pass tests", required_paths: JSON.stringify(paths),
    }, normalize), /workspace-relative/);
  }
});

test("spawn scope normalization preserves and rejects an out-of-workspace absolute path", () => {
  const workspace = "/tmp/runtime-v2-snake-workspace";
  const outsidePath = "/tmp/runtime-v2-outside/snake.py";
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions()
    .find((entry) => entry.function.name === "spawn_subagent");
  assert.ok(spawn);
  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "spawn-outside-review",
    name: "spawn_subagent",
    arguments: {
      task_key: "outside-review",
      task_kind: "review",
      name: "Outside reviewer",
      role: "gameplay reviewer",
      objective: "Review an out-of-workspace file.",
      success_criteria: "Return evidence from the requested file.",
      required_paths: outsidePath,
      allowed_paths: outsidePath,
    },
  }], [spawn], workspace);

  assert.equal(normalized.arguments.required_paths, outsidePath);
  assert.equal(normalized.arguments.allowed_paths, outsidePath);
  assert.equal(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [normalized],
      [spawn],
    ),
    null,
    "the provider schema admits strings; the scheduler scope boundary must reject the absolute path",
  );
  assert.throws(
    () => subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
      idempotencyKey: "schedule-outside-review",
      kind: "schedule_subagents",
      phase: "observing",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {
        toolCallId: normalized.id,
        arguments: normalized.arguments,
        maxActiveSubagents: 2,
        maxChildRuns: 2,
      },
    }),
    /allowed_paths and required_paths.*workspace-relative.*src\/main\.js.*absolute path/i,
  );
});

test("spawn scope normalization is stable across quoted, duplicate, and Windows-style relative entries", () => {
  const workspace = "/tmp/runtime-v2-snake-workspace";
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions()
    .find((entry) => entry.function.name === "spawn_subagent");
  assert.ok(spawn);
  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "spawn-canonical-scope",
    name: "spawn_subagent",
    arguments: {
      objective: "Review the canonical scope.",
      required_paths:
        `"${workspace}/snake.py", src\\engine.py,,src\\engine.py,`,
      allowed_paths:
        `src\\engine.py, "${workspace}/snake.py",src/engine.py`,
    },
  }], [spawn], workspace);

  assert.equal(normalized.arguments.required_paths, "snake.py,src/engine.py");
  assert.equal(normalized.arguments.allowed_paths, "src/engine.py,snake.py");

  const commaWorkspace = "/tmp/Runtime Project, Test";
  const [commaNormalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "spawn-comma-workspace-scope",
    name: "spawn_subagent",
    arguments: {
      objective: "Review paths in a workspace whose name contains a comma.",
      required_paths:
        `"${commaWorkspace}/src/main.ts", "${commaWorkspace}/src/test.ts"`,
      allowed_paths:
        `${commaWorkspace}/src/main.ts,${commaWorkspace}/src/test.ts`,
    },
  }], [spawn], commaWorkspace);
  assert.equal(
    commaNormalized.arguments.required_paths,
    "src/main.ts,src/test.ts",
  );
  assert.equal(
    commaNormalized.arguments.allowed_paths,
    "src/main.ts,src/test.ts",
  );

  for (const sibling of [
    "/tmp/runtime-v2-snake-workspace evil/secret.ts",
    "/tmp/runtime-v2-snake-workspace\tother/secret.ts",
    "/tmp/runtime-v2-snake-workspace2/secret.ts",
  ]) {
    const [siblingNormalized] =
      providerTools.normalizeRuntimeV2ProviderToolCalls([{
        id: "spawn-workspace-prefix-sibling",
        name: "spawn_subagent",
        arguments: {
          objective: "Do not reinterpret a sibling path as workspace scope.",
          required_paths: sibling,
        },
      }], [spawn], workspace);
    assert.equal(siblingNormalized.arguments.required_paths, sibling);
    assert.throws(
      () => subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
        idempotencyKey: "schedule-workspace-prefix-sibling",
        kind: "schedule_subagents",
        phase: "observing",
        run: {
          sessionKey: "session",
          sessionEpoch: "epoch",
          turnId: "turn",
          runId: "run",
          parentRunId: null,
          attemptId: "attempt",
        },
        payload: {
          toolCallId: "spawn-workspace-prefix-sibling",
          arguments: siblingNormalized.arguments,
          maxActiveSubagents: 2,
          maxChildRuns: 2,
        },
      }),
      /workspace-relative/i,
    );
  }
});

test("spawn scope rejects a mixed invalid and relative path instead of shrinking required work", () => {
  const command = {
    idempotencyKey: "schedule-mixed-invalid-scope",
    kind: "schedule_subagents",
    phase: "observing",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {
      toolCallId: "spawn-mixed-invalid-scope",
      arguments: {
        objective: "Review both declared sources.",
        required_paths: "/tmp/outside/snake.py,src/snake.py",
        allowed_paths: "/tmp/outside/snake.py,src/snake.py",
      },
      maxActiveSubagents: 2,
      maxChildRuns: 2,
    },
  };

  for (const argumentsValue of [{
    objective: "Review both declared sources.",
    required_paths: "/tmp/outside/snake.py,src/snake.py",
    allowed_paths: "/tmp/outside/snake.py,src/snake.py",
  }, {
    objective: "Review the source without widening an invalid upper bound.",
    required_paths: "src/snake.py",
    allowed_paths: "/tmp/outside/snake.py",
  }, {
    objective: "Review the source without accepting the workspace root.",
    required_paths: ".",
  }, {
    objective: "Review the source without accepting drive-relative syntax.",
    required_paths: "C:outside\\snake.py",
  }]) {
    assert.throws(
      () => subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
        ...command,
        payload: {
          ...command.payload,
          arguments: argumentsValue,
        },
      }),
      /workspace-relative.*required_paths|allowed_paths/i,
    );
  }
});

test("a shell change invalidates cached searches and source without manufacturing a file receipt", () => {
  for (const [command, status, stale] of [
    ["mkdir -p lib && mv src/main.js lib/main.js && ls lib", "succeeded", true],
    ["cp src/main.js lib/main.js", "succeeded", true],
    ["ls src && cat src/main.js", "succeeded", false],
    ["cp src/main.js lib/main.js", "blocked", false],
    ["cp src/main.js lib/main.js && cat missing.txt", "failed", true],
    ["cat missing.txt", "failed", false],
  ]) {
    const events = [], messages = [];
    const execute = (id, name, args, content, outcome = "succeeded") => {
      events.push({ type: "command.scheduled", command: { kind: "execute_tool", idempotencyKey: id,
        payload: { toolCallId: id, toolName: name, arguments: args } } },
        { type: "tool.completed", status: outcome, idempotencyKey: id,
          ...(outcome === "failed" ? { failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" } : {}),
          evidence: name === "read_file" ? [{ kind: "source", target: args.path, version: id }] : [] });
      messages.push({ role: "assistant", content: "", tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] }, { role: "tool", tool_call_id: id, content });
    };
    const search = { name: "glob_search", arguments: { pattern: "**/*.js" } };
    execute("before", "read_file", { path: "src/main.js" }, "export default 1");
    execute("search", search.name, search.arguments, "src/main.js");
    execute("shell", "run_command", { command }, "shell result", status);
    const effects = () => providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events });
    const cached = () => providerToolSurface.runtimeV2ProviderExactReadReceipt(search, messages, effects());
    assert.equal(effects().committedMutationTargetsByToolCallId.size, 0);
    assert.equal(effects().workspaceMayHaveChanged, stale, command);
    assert.equal(effects().invalidatedSourceReadToolCallIds.has("before"), stale, command);
    assert.equal(cached(), stale ? null : "src/main.js", command);
    execute("fresh", search.name, search.arguments, "lib/main.js");
    assert.equal(cached(), "lib/main.js");
  }
});

test("partial operations preserve the failure and observed disk changes without offering stale patch source", () => {
  const path = "src/item.js", version = "sha256-" + "a".repeat(64);
  const content = "updated\nREAD_FILE_RESULT\nold patch body";
  for (const [tool, reason, executed] of [
    ["run_command", "command_exit_nonzero", true],
    ["run_command", "command_timed_out", true],
    ["apply_patch", "workspace_rollback_incomplete", true],
    ["apply_patch", "workspace_mutation_source_mismatch", false],
  ]) {
    const events = [], messages = [{ role: "user", content: "Update a module and check it" }];
    const pair = (id, name, args, text, receipt) => {
      events.push({ type: "command.scheduled", command: { kind: "execute_tool", idempotencyKey: id,
        payload: { toolCallId: id, toolName: name, arguments: args } } },
        { type: "tool.completed", idempotencyKey: id, modelContent: text, evidence: [], ...receipt });
      messages.push({ role: "assistant", content: "", tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] }, { role: "tool", tool_call_id: id, content: text });
    };
    pair("edit", "apply_patch", { patch: "*** Update File: src/item.js" }, content,
      { status: "succeeded", effectKind: "workspace_change", evidence: [{ kind: "mutation", target: path, version }] });
    pair("op", tool, tool === "run_command" ? { command: "mv src/item.js app/item.js && false" } : { patch: "move" },
      "Operation failed", {
        status: executed ? "failed" : "blocked", failureKind: "execution_failed", failureReasonCode: reason,
        ...(executed ? { observedWorkspaceVersions: [{ target: path, previousVersion: version, version: "deleted" }] } : {}),
      });
    pair("lookup", "glob_search", { pattern: "app/*" }, "app/item.js", { status: "succeeded" });
    const facts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events });
    assert.equal(facts.latestWorkspaceCommand?.id, executed ? "op" : undefined, reason);
    assert.equal(facts.committedMutationTargetsByToolCallId.size, 1);
    const before = JSON.stringify(messages);
    for (const preferWorkset of [false, true]) {
      const view = providerHistory.boundRuntimeV2ProviderConversation(messages,
        { contextLimit: 32_768, reservedOutputTokens: 4_096, preferWorkset }, facts);
      if (executed) {
        assert.equal(view.find(x => x.tool_call_id === "op")?.content,
          'Operation failed\nObserved after the operation: [["src/item.js","absent"]]', reason);
        assert.ok(!view.some(x => x.content?.includes("old patch body")), reason);
        assert.ok(view.some(x => x.tool_calls?.some(call => call.id === "op")), reason);
      } else if (!preferWorkset) {
        assert.equal(view.find(x => x.tool_call_id === "edit").content, content);
      }
    }
    assert.equal(JSON.stringify(messages), before);
  }
});

test("provider mutation facts come only from committed ledger evidence", () => {
  const scheduled = (
    idempotencyKey,
    toolCallId,
    toolName = "read_file",
    argumentsValue = { path: "src/main.js" },
  ) => ({
    type: "command.scheduled",
    command: {
      idempotencyKey,
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId,
        toolName,
        arguments: argumentsValue,
      },
    },
  });
  const completed = (idempotencyKey, status, evidenceEntries) => ({
    type: "tool.completed",
    idempotencyKey,
    status,
    evidence: evidenceEntries,
  });
  const facts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [
      scheduled("failed-command", "failed-mutation"),
      completed("failed-command", "failed", []),
      scheduled(
        "mismatch-command",
        "mismatched-mutation",
        "replace_in_file",
        {
          path: "src/components/toolbar.js",
          search_text: "imagined old source",
          replace_text: "new source",
        },
      ),
      {
        ...completed("mismatch-command", "blocked", []),
        failureKind: "source_mismatch",
        presentation: {
          toolName: "replace_in_file",
          target: "src/components/toolbar.js",
        },
      },
      scheduled(
        "preflight-command",
        "preflight-rejected-mutation",
        "replace_in_file",
        {
          path: "src/components/editor.js",
          search_text: "old source",
          replace_text: "duplicate export proposal",
        },
      ),
      {
        ...completed("preflight-command", "failed", []),
        failureKind: "mutation_rejected",
        presentation: {
          toolName: "replace_in_file",
          target: "src/components/editor.js",
        },
      },
      scheduled("read-command", "read-main"),
      {
        ...completed("read-command", "succeeded", []),
        receiptOrigin: "replayed",
      },
      scheduled("source-command", "source-main"),
      completed("source-command", "succeeded", [{
        id: "source",
        kind: "source",
        target: "src/main.js",
        version: "v1",
      }]),
      {
        type: "subagent.completed",
        status: "completed",
        evidence: [{
          id: "child-mutation",
          kind: "mutation",
          target: "src/components/editor.js",
          version: "editor-v2",
        }],
      },
      scheduled("committed-command", "committed-mutation", "replace_in_file"),
      completed("committed-command", "succeeded", [{
        id: "mutation",
        kind: "mutation",
        target: "src/main.js",
        version: "v2",
      }]),
      scheduled("validation-command", "validate-current"),
      {
        type: "validation.completed",
        idempotencyKey: "validation-command",
        passed: false,
        evidence: [],
      },
    ],
  });

  assert.equal(
    facts.committedMutationTargetsByToolCallId.has("failed-mutation"),
    false,
  );
  assert.equal(
    facts.committedMutationTargetsByToolCallId.has("read-main"),
    false,
  );
  assert.equal(
    facts.replayedToolCallIds.has("read-main"),
    true,
    "cached-read control state must come from the durable effect ledger",
  );
  assert.deepEqual(
    facts.committedMutationTargetsByToolCallId.get("committed-mutation"),
    ["src/main.js"],
  );
  assert.deepEqual(
    facts.sourceReadVersionsByToolCallId.get("source-main"),
    {
      target: "src/main.js",
      version: "v1",
    },
  );
  assert.equal(
    facts.invalidatedSourceReadToolCallIds.has("source-main"),
    true,
    "a committed child transaction must invalidate parent source authority even without a parent tool-call pair",
  );
  assert.equal(
    facts.failedValidationToolCallIds.has("validate-current"),
    true,
  );
  assert.deepEqual(
    facts.correctiveReplayTargetsByToolCallId.get("mismatched-mutation"),
    ["src/components/toolbar.js"],
    "a restart must reconstruct the exact target whose cache replay was reopened",
  );
  assert.deepEqual(
    facts.correctiveReplayTargetsByToolCallId.get(
      "preflight-rejected-mutation",
    ),
    ["src/components/editor.js"],
    "parser-confirmed preflight failures must reopen the same bounded replay after restart",
  );
  assert.equal(
    facts.correctiveMutationFailureToolCallIds.size,
    0,
    "a later committed mutation establishes a new corrective-diagnostic boundary",
  );
});

test("different searches with the same non-empty result close one durable observation branch", () => {
  const scheduled = (id, callId, toolName, argumentsValue) => ({
    type: "command.scheduled",
    command: {
      idempotencyKey: id,
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId: callId,
        toolName,
        arguments: argumentsValue,
      },
    },
  });
  const completed = (id, toolName, version, summary) => ({
    type: "tool.completed",
    idempotencyKey: id,
    status: "succeeded",
    evidence: [{
      id: `${id}-source`,
      kind: "source",
      target: toolName,
      version,
    }],
    presentation: {
      toolName,
      target: toolName,
      observationSummary: summary,
    },
  });
  const duplicateEvents = [
    scheduled("grep-a", "grep-call-a", "grep_search", {
      path: "src",
      query: "function writeFile",
    }),
    completed("grep-a", "grep_search", "same-result-version", "src/main.js:268: writeFile"),
    scheduled("grep-b", "grep-call-b", "grep_search", {
      path: "src/main.js",
      query: "writeFile",
    }),
    completed("grep-b", "grep_search", "same-result-version", "src/main.js:268: writeFile"),
  ];
  const repeated = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: duplicateEvents,
  });
  assert.deepEqual(
    [...repeated.repeatedObservationToolNames],
    ["grep_search"],
    "argument churn returning the identical result is one observation, not new progress",
  );

  const exactRepeat = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [duplicateEvents[0], duplicateEvents[1], duplicateEvents[0], duplicateEvents[1]],
  });
  assert.equal(
    exactRepeat.repeatedObservationToolNames.size,
    0,
    "the semantic guard requires materially different action identities",
  );
  const emptyResults = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: duplicateEvents.map((event) =>
      event.type === "tool.completed"
        ? { ...event, presentation: { ...event.presentation, observationSummary: "" } }
        : event
    ),
  });
  assert.equal(
    emptyResults.repeatedObservationToolNames.size,
    0,
    "distinct empty searches remain distinct negative facts",
  );

  const reset = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [
      ...duplicateEvents,
      scheduled("edit", "edit-call", "replace_in_file", {
        path: "src/main.js",
        search_text: "old",
        replace_text: "new",
      }),
      {
        type: "tool.completed",
        idempotencyKey: "edit",
        status: "succeeded",
        evidence: [{
          id: "mutation-main",
          kind: "mutation",
          target: "src/main.js",
          version: "main-v2",
        }],
      },
    ],
  });
  assert.equal(
    reset.repeatedObservationToolNames.size,
    0,
    "a real mutation establishes a fresh observation boundary",
  );
});

test("equivalent failed validations converge across command wrapper churn", () => {
  const diagnostic = [
    "FRESH_FIXTURE_ACCEPTANCE_FAILED: current source violates acceptance:",
    "src/main.js:408: open files must not trigger Save As",
  ].join("\n");
  const firstOutput = JSON.stringify({
    command: "npm run build 2>&1 | head -100",
    exitCode: 1,
    durationMs: 913,
    stdout: "vite build\n✓ built in 913ms",
    stderr: diagnostic,
  });
  const secondOutput = JSON.stringify({
    command: "npx vite build",
    exitCode: 1,
    durationMs: 1_827,
    stdout: "vite build\n✓ built in 1.827 seconds",
    stderr: diagnostic,
  });
  const firstVersion = evidence.runtimeV2ValidationEvidenceVersion(
    firstOutput,
  );
  const secondVersion = evidence.runtimeV2ValidationEvidenceVersion(
    secondOutput,
  );
  assert.equal(
    firstVersion,
    secondVersion,
    "wrapper, stdout, and timing churn must not hide an unchanged failure diagnostic",
  );
  assert.notEqual(
    firstVersion,
    evidence.runtimeV2ValidationEvidenceVersion(JSON.stringify({
      exitCode: 1,
      stderr: "src/editor.js:192: a different acceptance failure",
    })),
  );
  const completion = (idempotencyKey, output) => evidence.toolCompletionFor(
    { live: executionTypes.createRuntimeV2LiveExecutionState() },
    {
      idempotencyKey,
      kind: "execute_tool",
      phase: "acting",
      run: {},
      payload: {},
    },
    "run_command",
    { command: "npm run build" },
    "npm run build",
    output,
    "failed",
    "execution_failed",
    undefined,
    undefined,
    "command_exit_nonzero",
  );
  const durableCompletion = completion("build-a", firstOutput);
  assert.deepEqual(durableCompletion.evidence, []);
  assert.equal(
    durableCompletion.diagnosticVersion,
    firstVersion,
    "a real command failure keeps a stable fingerprint without success evidence",
  );

  const command = (id, callId, commandText) => ({
    type: "command.scheduled",
    command: {
      idempotencyKey: id,
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId: callId,
        toolName: "run_command",
        arguments: { command: commandText },
      },
    },
  });
  const facts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [
      command("build-a", "build-call-a", "npm run build 2>&1 | head -100"),
      durableCompletion,
      command("build-b", "build-call-b", "npx vite build"),
      completion("build-b", secondOutput),
    ],
  });
  assert.deepEqual(
    [...facts.repeatedObservationToolNames],
    ["run_command"],
    "equivalent failed builds close the same pre-mutation validation branch",
  );
});

test("multiple cached source re-materializations close durable workset cycling", () => {
  const replay = (id, callId, pathValue) => [{
    type: "command.scheduled",
    command: {
      idempotencyKey: id,
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId: callId,
        toolName: "read_file",
        arguments: { path: pathValue },
      },
    },
  }, {
    type: "tool.completed",
    idempotencyKey: id,
    status: "succeeded",
    evidence: [],
    receiptOrigin: "replayed",
  }];
  const replayEvents = [
    ...replay("replay-main", "replay-main-call", "src/main.js"),
    ...replay("replay-editor", "replay-editor-call", "src/components/editor.js"),
  ];
  const cycling = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: replayEvents,
  });
  assert.equal(
    cycling.replayedSourceReceiptCountSinceMutation,
    2,
  );

  const reset = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [
      ...replayEvents,
      {
        type: "command.scheduled",
        command: {
          idempotencyKey: "mutate-main",
          kind: "execute_tool",
          phase: "acting",
          payload: {
            toolCallId: "mutate-main-call",
            toolName: "replace_in_file",
            arguments: { path: "src/main.js" },
          },
        },
      },
      {
        type: "tool.completed",
        idempotencyKey: "mutate-main",
        status: "succeeded",
        evidence: [{
          id: "mutated-main",
          kind: "mutation",
          target: "src/main.js",
          version: "main-v2",
        }],
      },
    ],
  });
  assert.equal(
    reset.replayedSourceReceiptCountSinceMutation,
    0,
  );
});

test("the durable ledger retains a correctable mutation diagnostic across reads", () => {
  const mutationCommand = {
    type: "command.scheduled",
    command: {
      idempotencyKey: "rejected-mutation-command",
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId: "rejected-mutation-call",
        toolName: "replace_in_file",
        arguments: {
          path: "src/components/toolbar.js",
          search_text: "imagined source",
          replace_text: "duplicate proposal",
        },
      },
    },
  };
  const rejectedMutation = {
    type: "tool.completed",
    idempotencyKey: "rejected-mutation-command",
    status: "failed",
    failureKind: "mutation_rejected",
    evidence: [],
    presentation: {
      toolName: "replace_in_file",
      target: "src/components/toolbar.js",
    },
  };
  const readCommand = {
    type: "command.scheduled",
    command: {
      idempotencyKey: "recovery-read-command",
      kind: "execute_tool",
      phase: "acting",
      payload: {
        toolCallId: "recovery-read-call",
        toolName: "read_file",
        arguments: { path: "src/components/toolbar.js" },
      },
    },
  };
  const recoveryRead = {
    type: "tool.completed",
    idempotencyKey: "recovery-read-command",
    status: "succeeded",
    failureKind: null,
    evidence: [{
      id: "toolbar-source",
      kind: "source",
      target: "src/components/toolbar.js",
      version: "toolbar-v1",
    }],
  };

  const facts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [
      mutationCommand,
      rejectedMutation,
      readCommand,
      recoveryRead,
    ],
  });
  assert.equal(
    facts.correctiveMutationFailureToolCallIds.has(
      "rejected-mutation-call",
    ),
    true,
  );
  assert.equal(
    facts.correctiveMutationRequirementsByToolCallId.get(
      "rejected-mutation-call",
    )?.toolName,
    "replace_in_file",
    "reads do not erase the failed editor requirement; current materialized source decides the next action",
  );
});

test("a structured missing-source mutation failure survives restart as corrective recovery", () => {
  const facts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    events: [{
      type: "command.scheduled",
      command: {
        idempotencyKey: "missing-source-command",
        kind: "execute_tool",
        phase: "acting",
        payload: {
          toolCallId: "missing-source-call",
          toolName: "replace_in_file",
          arguments: {
            path: "src/main.js",
            search_text: "const stale = true;",
            replace_text: "const stale = false;",
          },
        },
      },
    }, {
      type: "tool.completed",
      idempotencyKey: "missing-source-command",
      status: "blocked",
      failureKind: "protocol_invalid",
      failureReasonCode: "mutation_target_lease_mismatch",
      evidence: [],
      presentation: {
        toolName: "replace_in_file",
        target: "src/main.js",
        message: "presentation text is not recovery authority",
      },
    }],
  });

  assert.deepEqual(
    facts.correctiveReplayTargetsByToolCallId.get("missing-source-call"),
    ["src/main.js"],
  );
  assert.equal(
    facts.correctiveMutationFailureToolCallIds.has("missing-source-call"),
    true,
  );
  assert.deepEqual(
    facts.correctiveMutationRequirementsByToolCallId.get(
      "missing-source-call",
    ),
    {
      toolName: "replace_in_file",
      arguments: {
        path: "src/main.js",
        search_text: "const stale = true;",
        replace_text: "const stale = false;",
      },
      target: "src/main.js",
      reasonCode: "mutation_target_lease_mismatch",
    },
  );
});

test("compacting a later edit never resurrects stale reads, but a restored full version is usable", () => {
  const { sha256Hex } = loadTs(path.join(workspaceRoot, "src/lib/sha256.ts"));
  const files = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  const target = "src/index.ts";
  const text = "const a = 1;\nconst b = 2;\n";
  const version = `sha256-${sha256Hex(text)}`;
  const changed = `sha256-${sha256Hex("replacement")}`;
  const run = command("acting").run;
  const read = { path: target };
  const body = (args = {}) => files.ensureVersionedReadFileResultForModel(
    target, files.formatReadFileWindowForModel(target, text, args), version,
  );
  const pair = (id, toolName, args, receipt) => [
    { type: "command.scheduled", run, command: { run, kind: "execute_tool", idempotencyKey: id,
      payload: { toolName, toolCallId: id, arguments: args } } },
    { type: "tool.completed", run, idempotencyKey: id, status: "succeeded", ...receipt },
  ];
  const readPair = pair("read", "read_file", read, { evidence: [{ kind: "source", target, version }] });
  const patch = (id, next) => pair(id, "apply_patch", {}, {
    effectKind: "workspace_change", evidence: [{ kind: "mutation", target, version: next }],
  });
  const replaced = patch("change", changed);
  const restored = patch("restore", version);
  const shell = pair("shell", "run_command", { command: "npm run build" }, {
    effectKind: "external_operation", operationName: "run_command", evidence: [],
  });
  // Only the first read survives the token budget. All effects remain in the ledger.
  const messages = content => [
    { role: "assistant", content: "", tool_calls: [{ id: "read", type: "function",
      function: { name: "read_file", arguments: JSON.stringify(read) } }] },
    { role: "tool", tool_call_id: "read", content },
  ];
  const facts = events => providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
    run: { identity: run }, events: events.map((event, sequence) => ({ ...event, sequence })),
  });
  const coverage = (events, content = body()) => providerHistory.materializedRuntimeV2SourceCoverage(
    messages(content), "/fixture", facts(events),
  );
  const stale = [...readPair, ...replaced];
  const current = [...stale, ...restored];
  assert.equal(coverage(readPair).length, 1);
  assert.deepEqual(coverage(stale), []);
  assert.equal(providerToolSurface.runtimeV2ProviderCoveredReadReceipt(
    { id: "refresh", name: "read_file", arguments: read }, messages(body()), facts(stale),
  ), null);
  assert.equal(coverage(current)[0]?.version, version);
  const transcript = [
    ...messages(body()),
    ...["change", "restore"].flatMap(id => [
      { role: "assistant", content: "", tool_calls: [{ id, type: "function",
        function: { name: "apply_patch", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: "Patch applied" },
    ]),
  ];
  const effects = facts(current);
  const bounded = providerHistory.boundRuntimeV2ProviderConversation(transcript, {
    contextLimit: 8192, reservedOutputTokens: 1024, preferWorkset: true,
  }, effects);
  assert.equal(providerHistory.materializedRuntimeV2SourceCoverage(bounded, "/fixture", effects)[0]?.version, version);
  assert.deepEqual(providerHistory.materializedRuntimeV2SourceCoverage(bounded.slice(2), "/fixture", effects), []);
  assert.deepEqual(coverage(current, body({ start_line: 1, end_line: 1 })), []);
  assert.deepEqual(coverage(current, body().replace("a = 1", "a = 9")), []);
  assert.deepEqual(coverage([...stale, ...shell, ...restored]), []);
  assert.deepEqual(coverage([...stale, ...patch("remove", "deleted"), ...restored]), []);
  assert.deepEqual(coverage([readPair[0], { ...readPair[1], receiptOrigin: "replayed" }, ...replaced, ...restored]), []);
});

test("patch leases use parsed operations for a move, an addition and a mixed edit", async () => {
  const { summarizePendingPatchTarget } = loadTs(path.join(workspaceRoot, "src/lib/pendingToolReview.ts"));
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const source = { target: "src/old.txt", version: "v1", complete: true,
    windows: [{ startLine: 1, endLine: 2, content: "old\nsecond\n" }] };
  const move = "*** Update File: src/old.txt\n*** Move to: lib/new.txt";
  const add = "*** Add File: lib/new.txt\n+hello";
  const edit = "*** Update File: src/old.txt\n@@\n-old\n+updated";
  const patch = body => `*** Begin Patch\n${body}\n*** End Patch`;
  const check = (body, coverage = [source]) => {
    live.mutationSourceCoverageByToolCallId.set("change", coverage);
    return correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports: { live, context: { runWorkspace: "/fixture", turnId: "t1" }, get: () => ({}) },
      toolCallId: "change", toolName: "apply_patch", args: { patch: patch(body) }, target: source.target,
    });
  };
  assert.equal(summarizePendingPatchTarget(patch(move)), "src/old.txt → lib/new.txt");
  assert.equal(check(move).allowed, true);
  assert.equal(check(move, [{ ...source, complete: false }]).allowed, false);
  assert.equal(check(move, [{ ...source, target: "src/sibling.txt" }]).allowed, false);
  assert.equal(check(add).allowed, true);
  assert.equal(check(edit + "\n" + add).allowed, true);
  assert.equal(check(edit + "\n" + add, [{ ...source, target: "src/sibling.txt" }]).allowed, false);
  const { applyWorkspacePatch } = loadTs(path.join(workspaceRoot, "src/lib/applyPatchTool.ts"));
  const existing = [source, { ...source, target: "lib/new.txt" }];
  for (const body of [add, move, edit + "\n" + add]) {
    assert.equal(check(body, existing).allowed, true, "leave destination availability to verified preflight");
    assert.equal(correctiveMutationPolicy.runtimeV2MaterializedSourceCoversMutation({
      toolName: "apply_patch", args: { patch: patch(body) }, sourceCoverage: [source],
    }), true);
    for (const status of ["exists", "unknown"]) {
      const actions = [];
      const denied = await applyWorkspacePatch(patch(body), {
        readFile: async () => "old\nsecond\n",
        probePath: async file => file === source.target ? "exists" : status,
        writeFile: async file => actions.push(file),
        writeNewFile: async file => actions.push(file),
        deletePath: async file => actions.push(file),
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error, /already exists|could not be verified/i);
      assert.deepEqual(actions, []);
    }
  }
});

test("a changed patch source invalidates only that file's older read and replay before normal recovery", async () => {
  const target = "src/controller.js";
  const unaffected = "src/other.js";
  const older = `${"// filler\n".repeat(118)}export const controlSpeed = 1;\n`;
  const current = older.replace("controlSpeed = 1", "controlSpeed = 3");
  const loaded = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  const { sha256Hex } = loadTs(path.join(workspaceRoot, "src/lib/sha256.ts"));
  const oldVersion = `sha256-${sha256Hex(older)}`;
  const currentVersion = `sha256-${sha256Hex(current)}`;
  const candidate = { id: "refresh", name: "read_file", arguments: { path: target, start_line: 118, end_line: 119 } };
  const patch = ["*** Begin Patch", `*** Update File: ${target}`, "@@", "-export const controlSpeed = 1;", "+export const controlSpeed = 2;", "*** End Patch"].join("\n");
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const versionedWindow = (path, contents, args) => loaded.ensureVersionedReadFileResultForModel(
    path, loaded.formatReadFileWindowForModel(path, contents, args), `sha256-${sha256Hex(contents)}`,
  );
  const oldReceipt = versionedWindow(target, older, candidate.arguments);
  const otherReceipt = versionedWindow(unaffected, "export const other = 1;\n", {});
  function tool(callId, name, args) {
    return { ...command("acting"), kind: "execute_tool", idempotencyKey: callId, payload: { toolCallId: callId, toolName: name, arguments: args } };
  }
  function addPair(cmd, receipt) {
    live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: cmd.payload.toolCallId, type: "function", function: {
      name: cmd.payload.toolName, arguments: JSON.stringify(cmd.payload.arguments),
    } }] });
    if (receipt) live.messages.push({ role: "tool", tool_call_id: cmd.payload.toolCallId, content: receipt });
  }
  const firstRead = tool("old-read", "read_file", candidate.arguments);
  const replay = tool("old-replay", "read_file", candidate.arguments);
  const unrelatedRead = tool("other-read", "read_file", { path: unaffected });
  const rejectedPatch = tool("proposed-patch", "apply_patch", { patch });
  addPair(firstRead, oldReceipt);
  addPair(replay, oldReceipt);
  addPair(unrelatedRead, otherReceipt);
  addPair(rejectedPatch);
  const scheduled = (command) => ({ type: "command.scheduled", command });
  const completed = (cmd, target, version) => ({ type: "tool.completed", idempotencyKey: cmd.idempotencyKey, status: "succeeded",
    evidence: [{ kind: "source", target, version }] });
  const events = [scheduled(firstRead), completed(firstRead, target, oldVersion), scheduled(replay),
    { type: "tool.completed", idempotencyKey: replay.idempotencyKey, status: "succeeded", evidence: [], receiptOrigin: "replayed" },
    scheduled(unrelatedRead), completed(unrelatedRead, unaffected, loaded.extractReadFileWindowMetadata(otherReceipt).contentVersion), scheduled(rejectedPatch)];
  const unresolved = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events: [...events, {
    type: "tool.completed", idempotencyKey: rejectedPatch.idempotencyKey, status: "blocked", evidence: [],
    failureKind: "protocol_invalid", failureReasonCode: "mutation_source_lease_missing", presentation: { target },
  }] });
  assert.ok(providerToolSurface.runtimeV2ProviderCoveredReadReceipt(candidate, live.messages, unresolved), "an evicted request lease can replay known unchanged source");

  live.mutationSourceCoverageByToolCallId.set(rejectedPatch.idempotencyKey, [{
    target, version: oldVersion, complete: false, totalLines: 119,
    windows: [{ startLine: 119, endLine: 119, content: "export const controlSpeed = 1;\n" }],
  }]);
  const ports = { live, get: () => ({}), context: { turnId: "turn", runWorkspace: "/fixture", runSessionKey: "session", phaseLanguage: "en" }, now: () => 100, nextId: (scope) => scope, logStoreEvent() {} };
  const executor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
  const originalExecute = executor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const executions = [];
  const approvals = [];
  executor.executeTool = async (name, args) => {
    executions.push(name);
    assert.equal(name, "read_file", "recovery never applies the rejected patch");
    return args.__raw ? current : versionedWindow(args.path, current, args);
  };
  authorization.authorizeToolForCurrentTurn = async (_ports, name, args) => {
    approvals.push({ name, path: args.path });
    return { allowed: true, reason: null };
  };
  try {
    const prepared = await executionMutationPreflight.prepareRuntimeV2Mutation({
      ports, command: rejectedPatch, toolName: "apply_patch", target, failureContextTarget: target,
      args: { patch }, toolExecutionOptions: {},
    });
    assert.equal(prepared.allowed, false);
    assert.equal(prepared.completion.failureReasonCode, "mutation_source_changed");
    assert.deepEqual(prepared.completion.evidence, []);
    const feedback = live.messages.at(-1).content;
    assert.match(feedback, /read_file\(\{"path":"src\/controller\.js","start_line":\d+,"end_line":119\}\)/);
    assert.doesNotMatch(feedback, /controlSpeed = [123]/, "preflight's private raw read is not shown to the model");
    events.push(prepared.completion);
    const effects = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events });
    assert.deepEqual([...effects.invalidatedSourceReadToolCallIds], ["old-read", "old-replay"]);
    const patchIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity({ name: "apply_patch", arguments: { patch } });
    assert.ok(effects.rejectedActionIdentities.has(patchIdentity), "the rejected patch stays closed until fresh source arrives");
    assert.equal(providerToolSurface.runtimeV2ProviderCoveredReadReceipt(candidate, live.messages, effects), null);
    assert.equal(providerToolSurface.completedRuntimeV2ProviderToolCallIdentities(live.messages, effects).has(
      providerToolSurface.runtimeV2ProviderToolCallIdentity(candidate)), false);
    const recoveryCommand = tool(candidate.id, candidate.name, candidate.arguments);
    addPair(recoveryCommand);
    const recovery = await executionToolPort.createRuntimeV2ToolPort(ports).execute({ command: recoveryCommand, signal: new AbortController().signal });
    assert.deepEqual(approvals, [{ name: "read_file", path: target }]);
    assert.deepEqual(executions, ["read_file", "read_file"]);
    assert.equal(recovery.evidence[0].version, currentVersion);
    const source = live.messages.at(-1).content;
    assert.match(source, /controlSpeed = 3/);
    assert.doesNotMatch(source, /controlSpeed = 1/);
    const finalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events: [...events, scheduled(recoveryCommand), recovery] });
    assert.equal(finalFacts.rejectedActionIdentities.has(patchIdentity), false, "the model may make a new proposal after a fresh source receipt, subject to normal anchor and lease checks");
    const view = providerHistory.buildRuntimeV2DecisionView(live.messages, finalFacts);
    assert.ok(view.some(message => String(message.content).includes("controlSpeed = 3")));
    assert.ok(view.every(message => !String(message.content).includes("controlSpeed = 1")));
  } finally {
    executor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("the durable ledger retains every rejected action until a committed mutation", () => {
  const rejectedCalls = Array.from({ length: 13 }, (_, index) => ({
    name: "replace_in_file",
    arguments: {
      path: `src/file-${index}.js`,
      search_text: `old-${index}`,
      replace_text: `new-${index}`,
    },
  }));
  const rejectedEvents = rejectedCalls.flatMap((call, index) => {
    const idempotencyKey = `rejected-command-${index}`;
    return [{
      type: "command.scheduled",
      command: {
        idempotencyKey,
        kind: "execute_tool",
        phase: "acting",
        payload: {
          toolCallId: `rejected-call-${index}`,
          toolName: call.name,
          arguments: call.arguments,
        },
      },
    }, {
      type: "tool.completed",
      idempotencyKey,
      status: index % 2 === 0 ? "failed" : "blocked",
      evidence: [],
      failureKind: "protocol_invalid",
    }];
  });
  const aggregate = { events: rejectedEvents };
  const facts =
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts(aggregate);

  assert.equal(facts.rejectedActionIdentities.size, 13);
  for (const call of rejectedCalls) {
    assert.equal(
      facts.rejectedActionIdentities.has(
        providerToolSurface.runtimeV2ProviderToolCallIdentity(call),
      ),
      true,
    );
  }
  assert.deepEqual(
    [...providerEffectFacts
      .deriveRuntimeV2ProviderEffectFacts(aggregate)
      .rejectedActionIdentities],
    [...facts.rejectedActionIdentities],
    "checkpoint replay must derive the same guard without process-local state",
  );

  const afterMutation =
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({
      events: [
        ...rejectedEvents,
        {
          type: "command.scheduled",
          command: {
            idempotencyKey: "committed-command",
            kind: "execute_tool",
            phase: "acting",
            payload: {
              toolCallId: "committed-call",
              toolName: "replace_in_file",
              arguments: {
                path: "src/main.js",
                search_text: "old",
                replace_text: "new",
              },
            },
          },
        },
        {
          type: "tool.completed",
          idempotencyKey: "committed-command",
          status: "succeeded",
          evidence: [{
            id: "committed-mutation",
            kind: "mutation",
            target: "src/main.js",
            version: "main-v2",
          }],
        },
      ],
    });
  assert.equal(afterMutation.rejectedActionIdentities.size, 0);
});

test("one cached replay preserves source then closes covered ranges on that source", async () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const rawSource = [
    "export function createToolbar() {",
    "  return { save: true };",
    "}",
  ].join("\n");
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-toolbar",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
        }),
      },
    }],
  });
  live.coveredReadToolResults.set("read-toolbar", rawSource);
  const port = executionToolPort.createRuntimeV2ToolPort({
    get: () => ({}),
    context: {
      runWorkspace: "/tmp/runtime-v2-replay-fixture",
      runSessionKey: "session",
    },
    live,
    nextId: (scope) => `${scope}-1`,
    now: () => 1,
    lifecycleDeadlineAt: 100_000,
    logStoreEvent() {},
  });
  const completion = await port.execute({
    signal: new AbortController().signal,
    command: {
      idempotencyKey: "read-toolbar-command",
      kind: "execute_tool",
      phase: "acting",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {
        toolCallId: "read-toolbar",
        toolName: "read_file",
        arguments: {
          path: "src/components/toolbar.js",
        },
      },
    },
  });

  assert.equal(completion.type, "tool.completed");
  assert.equal(completion.receiptOrigin, "replayed");
  assert.deepEqual(completion.evidence, []);
  assert.equal(live.messages.at(-1)?.role, "tool");
  assert.equal(
    live.messages.at(-1)?.content,
    rawSource,
    "replay metadata must not replace or prefix the source artifact",
  );
  assert.equal(
    "rejectedProviderActions" in live,
    false,
    "cache replay truth belongs to the durable ledger and current source workset",
  );
});

test("a thrown tool error is visible to both the model and structured presentation", async () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const missingPath =
    "/tmp/runtime-v2-missing-workspace/src/does-not-exist.ts";
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "missing-read",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: missingPath }),
      },
    }],
  });
  const port = executionToolPort.createRuntimeV2ToolPort({
    get: () => ({}),
    context: {
      runWorkspace: "/tmp/runtime-v2-missing-workspace",
      runSessionKey: "session",
    },
    live,
    nextId: (scope) => `${scope}-1`,
    now: () => 1,
    lifecycleDeadlineAt: 100_000,
    logStoreEvent() {},
  });

  const completion = await port.execute({
    signal: new AbortController().signal,
    command: {
      idempotencyKey: "missing-read-command",
      kind: "execute_tool",
      phase: "acting",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {
        toolCallId: "missing-read",
        toolName: "read_file",
        arguments: { path: missingPath },
      },
    },
  });

  assert.equal(completion.type, "tool.completed");
  assert.equal(completion.status, "failed");
  assert.match(String(completion.presentation?.message || ""), /TOOL_ERROR:/);
  assert.doesNotMatch(
    String(completion.presentation?.message || ""),
    /TOOL_RESULT_EMPTY/,
  );
  assert.match(String(live.messages.at(-1)?.content || ""), /TOOL_ERROR:/);
});

test("a mutation preflight rejection keeps one truthful diagnostic across model history and the durable completion", () => {
  assert.equal(
    typeof executionMutationPreflight.runtimeV2MutationPreflightFailureReceipt,
    "function",
    "the preflight boundary must build one receipt for both consumers",
  );
  const receipt =
    executionMutationPreflight.runtimeV2MutationPreflightFailureReceipt({
      message:
        "MUTATION_PREFLIGHT_BLOCKED: src/main.js has a parser-confirmed syntax error at 168:1.",
      reason: "syntax_error",
      recoveryKind: "mutation_rejected",
    });
  const completion = evidence.toolCompletionFor(
    {
      live: executionTypes.createRuntimeV2LiveExecutionState(),
    },
    {
      idempotencyKey: "syntax-rejected-command",
      kind: "execute_tool",
      phase: "acting",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {
        toolCallId: "syntax-rejected-call",
        toolName: "replace_in_file",
        arguments: {
          path: "src/main.js",
          search_text: "const before = true;",
          replace_text: "const after = ;",
        },
      },
    },
    "replace_in_file",
    { path: "src/main.js" },
    "src/main.js",
    receipt.content,
    "failed",
    receipt.failureKind,
    undefined,
    undefined,
    receipt.failureReasonCode,
  );

  assert.equal(completion.type, "tool.completed");
  assert.equal(completion.failureKind, "mutation_rejected");
  assert.equal(
    completion.failureReasonCode,
    "mutation_preflight_syntax_error",
  );
  assert.match(
    String(completion.presentation?.message || ""),
    /parser-confirmed syntax error/,
  );
  assert.doesNotMatch(
    String(completion.presentation?.message || ""),
    /TOOL_RESULT_EMPTY/,
  );
});

test("Runtime collaboration schema exposes read investigations and transactional implementation", () => {
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "spawn_subagent");
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 200_000,
    },
    command: {
      ...command("acting"),
      payload: {
        ...command("acting").payload,
        collaborationAllowed: true,
        remainingSubagentCapacity: 1,
      },
    },
    available: [spawn],
  })[0];

  assert.deepEqual(
    selected.function.parameters.properties.task_kind.enum,
    ["explore", "review", "validate", "implement"],
  );
  assert.deepEqual(
    selected.function.parameters.properties.access_mode.enum,
    ["read", "write"],
  );
  assert.match(
    selected.function.description,
    /互不重叠.*暂存修改.*汇合/,
  );
  assert.deepEqual(
    selected.function.parameters.required,
    ["objective", "required_paths"],
  );

  const minimal = subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
    idempotencyKey: "schedule-minimal",
    kind: "schedule_subagents",
    phase: "acting",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {
      toolCallId: "provider-child-call",
      arguments: {
        objective: "Review the current toolbar behavior.",
        required_paths: "src/components/toolbar.js",
      },
    },
  });
  assert.equal(minimal.scopeKey, "provider-child-call");
  assert.equal(minimal.taskKind, "explore");
  assert.deepEqual(minimal.allowedPaths, [
    "src/components/toolbar.js",
  ]);
});

test("Execute keeps stable collaboration schema across runway boundary while rejecting a raced spawn before scheduling", async () => {
  const minimum = runtime.RUNTIME_V2_SUBAGENT_MIN_START_REMAINING_MS;
  const available = ["spawn_subagent", "wait_subagents"].map(definition);
  const providerCommand = {
    ...command("acting"),
    payload: {
      ...command("acting").payload,
      collaborationAllowed: true,
      remainingSubagentCapacity: 1,
      activeSubagents: [{ id: "active-review" }],
    },
  };
  const atAdmission = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 10,
      lifecycleDeadlineAt: 10 + minimum,
    },
    command: providerCommand,
    available,
  }).map((tool) => tool.function.name);
  assert.deepEqual(atAdmission, ["spawn_subagent", "wait_subagents"]);

  const afterBoundary = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 11,
      lifecycleDeadlineAt: 10 + minimum,
    },
    command: providerCommand,
    available,
  }).map((tool) => tool.function.name);
  assert.deepEqual(afterBoundary, ["spawn_subagent", "wait_subagents"]);

  const run = providerCommand.run;
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "spawn-at-runway-race",
      type: "function",
      function: {
        name: "spawn_subagent",
        arguments: "{}",
      },
    }],
  });
  let nextIdCalls = 0;
  const logged = [];
  const port = schedulerPort.createRuntimeV2SchedulerPort({
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/fixture",  turnId: run.turnId },
    live,
    nextId: () => {
      nextIdCalls += 1;
      return "late-child";
    },
    now: () => 11,
    lifecycleDeadlineAt: 10 + minimum,
    logStoreEvent: (name, payload) => logged.push({ name, payload }),
  });
  await assert.rejects(
    port.prepareSchedule({
      command: {
        idempotencyKey: "schedule-at-runway-race",
        kind: "schedule_subagents",
        phase: "acting",
        run,
        payload: {
          toolCallId: "spawn-at-runway-race",
          arguments: {
            objective: "Review the bounded source before the parent continues.",
            required_paths: "src/main.js",
          },
          maxActiveSubagents: 1,
          maxChildRuns: 1,
        },
      },
    }),
    /less than two minutes remaining/i,
  );
  assert.equal(nextIdCalls, 0);
  assert.equal(live.messages.at(-1)?.role, "tool");
  assert.match(
    String(live.messages.at(-1)?.content || ""),
    /SUBAGENT_SCHEDULE_REJECTED.*less than two minutes remaining/i,
  );
  assert.equal(
    logged.find((entry) =>
      entry.name === "runtime_v2_subagent_schedule_rejected"
    )?.payload?.reason,
    "insufficient_lifecycle_runway",
  );
});

test("multi-owner direct Execute may edit directly while a recorded contract remains authoritative", () => {
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "session-contract",
    sessionEpoch: "epoch-contract",
    clientSubmissionId: "submission-contract",
    turnId: "turn-contract",
  };
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: "run-contract",
    parentRunId: null,
    attemptId: "attempt-contract",
  };
  let sequence = 0;
  const event = (type, fields) => ({
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: sequence++,
    eventId: `contract-event-${sequence}`,
    at: sequence,
    type,
    ...fields,
  });
  let aggregate = runtime.transition(null, event("turn.admitted", {
    turn,
    strategy: "execute",
    objective: "Trace both symptoms to their owners and repair them.",
    constraints: [],
    acceptanceCriteria: ["Both observable symptoms are repaired."],
    acceptanceCriterionIds: ["criterion-user-objective"],
  }));
  aggregate = runtime.transition(aggregate, event("run.started", {
    run,
    phase: "observing",
  }));
  const addSource = (id, target, version) => {
    const command = {
      idempotencyKey: `read-${id}`,
      kind: "execute_tool",
      phase: "observing",
      run,
      payload: {
        toolCallId: `read-call-${id}`,
        toolName: "read_file",
        arguments: { path: target },
      },
    };
    aggregate = runtime.transition(aggregate, event("command.scheduled", {
      run,
      command,
    }));
    aggregate = runtime.transition(aggregate, event("tool.completed", {
      run,
      idempotencyKey: command.idempotencyKey,
      status: "succeeded",
      evidence: [{ id, kind: "source", target, version }],
    }));
  };
  addSource("E-main", "src/main.js", "main-v1");
  addSource("E-editor", "src/components/editor.js", "editor-v1");

  const beforeCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 1,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const ports = {
    get: () => ({
      runtimeV2Checkpoints: { [turn.turnId]: beforeCheckpoint },
    }),
    context: { runWorkspace: "/fixture",  turnId: turn.turnId },
    now: () => 1,
  };
  const available = executionToolDefinitions.runtimeV2ToolDefinitions({})
    .filter((tool) => [
      "read_file",
      "grep_search",
      "replace_in_file",
      "apply_patch",
      "run_command",
      "record_execution_contract",
    ].includes(tool.function.name));
  toolDiscovery.unlockToolsForSession(undefined, ["apply_patch"]);
  const gated = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: {
      ...command("observing"),
      run,
    },
    available,
  });
  assert.ok(gated.some((tool) => tool.function.name === "read_file"));
  assert.ok(gated.some((tool) => tool.function.name === "replace_in_file"));
  assert.ok(gated.some((tool) => tool.function.name === "apply_patch"));
  assert.ok(gated.some((tool) =>
    tool.function.name === "record_execution_contract"
  ));
  const gatedContractTool = gated.find((tool) =>
    tool.function.name === "record_execution_contract"
  );
  assert.ok(gatedContractTool);
  if (
    aggregate.objective?.acceptanceEvidenceRequirements?.includes(
      "behavioral",
    )
  ) {
    assert.ok(
      gatedContractTool.function.parameters.required.includes(
        "behavioral_validation",
      ),
      "runtime-owned behavioral acceptance must be encoded in the provider schema before submission",
    );
  }
  const behavioralAggregate = {
    ...aggregate,
    objective: {
      ...(aggregate.objective && typeof aggregate.objective === "object"
        ? aggregate.objective
        : {}),
      acceptanceEvidenceRequirements: ["behavioral"],
    },
  };
  const behavioralCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 2,
    aggregate: behavioralAggregate,
    updatedAt: behavioralAggregate.updatedAt,
  });
  const [behavioralContractTool] = providerTools
    .selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: behavioralCheckpoint,
          },
        }),
      },
      command: {
        ...command("observing"),
        run,
      },
      available,
    })
    .filter((tool) => tool.function.name === "record_execution_contract");
  assert.ok(
    behavioralContractTool.function.parameters.required.includes(
      "behavioral_validation",
    ),
  );
  assert.match(
    behavioralContractTool.function.description,
    /build, lint, and typecheck alone are invalid/i,
  );

  const parsedBehavioralContract =
    executionContract.parseRuntimeV2ExecutionContractArguments({
      summary: "Repair the user-visible state flow.",
      root_causes: ["A programmatic state transition triggers a user effect."],
      changes: [{
        operation: "modify",
        targets: ["src/main.js"],
        change: "Separate programmatic loading from user input.",
        expected_outcome: "Loading stays clean.",
      }],
      validations: [{
        kind: "finite_command",
        command: "npm run build",
        expected_outcome: "Static build exits zero.",
      }],
      behavioral_validation: {
        kind: "browser",
        expected_outcome: "Opening a file does not trigger a save dialog.",
      },
    });
  assert.deepEqual(
    parsedBehavioralContract.validations.map((entry) => entry.kind),
    ["finite_command", "browser"],
  );

  const sequenceAfterInitialSources = sequence;
  const rejectedInitialContractCommand = {
    idempotencyKey: "record-initial-contract-rejected",
    kind: "execute_tool",
    phase: "observing",
    run,
    payload: {
      toolCallId: "record-initial-contract-rejected-call",
      toolName: "record_execution_contract",
      arguments: {
        summary: "Incomplete initial contract",
        root_causes: ["A cause without a complete change entry."],
      },
    },
  };
  let rejectedInitialAggregate = runtime.transition(
    aggregate,
    event("command.scheduled", {
      run,
      command: rejectedInitialContractCommand,
    }),
  );
  rejectedInitialAggregate = runtime.transition(
    rejectedInitialAggregate,
    event("tool.completed", {
      run,
      idempotencyKey: rejectedInitialContractCommand.idempotencyKey,
      status: "blocked",
      failureKind: "not_authorized",
      failureReasonCode: "execution_contract_rejected",
      evidence: [],
    }),
  );
  const rejectedInitialCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 2,
    aggregate: rejectedInitialAggregate,
    updatedAt: rejectedInitialAggregate.updatedAt,
  });
  const initialRepairTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: rejectedInitialCheckpoint,
          },
        }),
      },
      command: {
        ...command("observing"),
        run,
      },
      available,
    });
  assert.ok(initialRepairTools.some((tool) =>
    tool.function.name === "read_file"
  ));
  assert.ok(initialRepairTools.some((tool) =>
    tool.function.name === "replace_in_file"
  ));
  assert.ok(initialRepairTools.some((tool) =>
    tool.function.name === "record_execution_contract"
  ));
  sequence = sequenceAfterInitialSources;

  const contractArguments = {
    summary: "Keep the editor API stable while repairing the caller and owner boundary.",
    root_causes: [
      "Programmatic content replacement dispatches a user input event.",
      "The caller and persistence boundary use inconsistent argument ownership.",
    ],
    changes: [{
      operation: "modify",
      targets: ["src/main.js", "src/components/editor.js"],
      change: "Remove only the synthetic input path and align the existing caller boundary.",
      expected_outcome: "Opening a file remains clean and does not trigger a save dialog.",
    }],
    validations: [{
      kind: "finite_command",
      command: "npm run build",
      expected_outcome: "The bounded production build exits zero.",
    }],
  };
  const contractCommand = {
    idempotencyKey: "record-contract-1",
    kind: "execute_tool",
    phase: "observing",
    run,
    payload: {
      toolCallId: "record-contract-call-1",
      toolName: "record_execution_contract",
      arguments: contractArguments,
    },
  };
  aggregate = runtime.transition(aggregate, event("command.scheduled", {
    run,
    command: contractCommand,
  }));
  aggregate = runtime.transition(aggregate, event("tool.completed", {
    run,
    idempotencyKey: contractCommand.idempotencyKey,
    status: "succeeded",
    evidence: [{
      id: "E-contract",
      kind: "tool",
      target: "record_execution_contract",
      version: "contract-v1",
    }],
  }));
  const recorded = executionContract.deriveRuntimeV2ExecutionContract(
    aggregate,
  );
  const recordedAggregate = aggregate;
  assert.equal(recorded.revision, 1);
  assert.deepEqual(recorded.sourceEvidenceIds.sort(), [
    "E-editor",
    "E-main",
  ]);
  assert.deepEqual(
    executionContract.runtimeV2ExecutionContractMutationTargets(recorded),
    ["src/main.js", "src/components/editor.js"],
  );

  const afterCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 2,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const afterPorts = {
    ...ports,
    get: () => ({
      runtimeV2Checkpoints: { [turn.turnId]: afterCheckpoint },
    }),
  };
  const reopened = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: afterPorts,
    command: {
      ...command("observing"),
      run,
    },
    available,
  });
  assert.ok(reopened.some((tool) => tool.function.name === "replace_in_file"));
  const replace = reopened.find((tool) =>
    tool.function.name === "replace_in_file"
  );
  assert.equal(replace.function.parameters.properties.path.enum, undefined,
    "mutation tool schemas stay stable across contract recording to preserve KV prefix cache");

  const rejectedRevisionCommand = {
    ...contractCommand,
    idempotencyKey: "record-contract-revision-rejected",
    payload: {
      ...contractCommand.payload,
      toolCallId: "record-contract-revision-call-rejected",
      arguments: {
        summary: "Incomplete revision",
        root_causes: ["A failed acceptance receipt exposed more work."],
      },
    },
  };
  aggregate = runtime.transition(aggregate, event("command.scheduled", {
    run,
    command: rejectedRevisionCommand,
  }));
  aggregate = runtime.transition(aggregate, event("tool.completed", {
    run,
    idempotencyKey: rejectedRevisionCommand.idempotencyKey,
    status: "blocked",
    failureKind: "not_authorized",
    failureReasonCode: "execution_contract_rejected",
    evidence: [],
  }));
  const repairCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 3,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const repairTools = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      ...ports,
      get: () => ({
        runtimeV2Checkpoints: { [turn.turnId]: repairCheckpoint },
      }),
    },
    command: {
      ...command("acting"),
      run,
    },
    available,
  });
  assert.ok(repairTools.some((tool) => tool.function.name === "read_file"));
  assert.ok(repairTools.some((tool) =>
    tool.function.name === "replace_in_file"
  ));
  assert.ok(repairTools.some((tool) =>
    tool.function.name === "record_execution_contract"
  ));
  const scopeRejection = authorization.validateToolAgainstPhaseAndPlan({
    ports: {
      ...afterPorts,
      live: executionTypes.createRuntimeV2LiveExecutionState(),
    },
    command: {
      idempotencyKey: "out-of-contract-mutation",
      kind: "execute_tool",
      phase: "observing",
      run,
      payload: { toolCallId: "out-of-contract-call" },
    },
    toolName: "replace_in_file",
    args: {
      path: "src/components/statusbar.js",
      search_text: "old",
      replace_text: "new",
    },
    target: "src/components/statusbar.js",
  });
  assert.equal(scopeRejection.allowed, false);
  assert.equal(
    scopeRejection.reasonCode,
    "execution_contract_mutation_scope",
  );
  for (const [toolName, args] of [
    ["write_file", { path: "src/main.js", content: "replace whole file" }],
    ["replace_in_file", { path: "/another-project/src/main.js", search_text: "old", replace_text: "new" }],
    ["apply_patch", { patch: "*** Begin Patch\n*** Update File: src/main.js\n*** Move to: src/renamed.js\n@@\n-old\n+new\n*** End Patch" }],
  ]) {
    const denied = authorization.validateToolAgainstPhaseAndPlan({
      ports: { ...afterPorts, live: executionTypes.createRuntimeV2LiveExecutionState() },
      command: { kind: "execute_tool", payload: { toolCallId: "contract-negative" } },
      toolName, args, target: args.path || "",
      ...(toolName === "write_file" ? { writeFileTarget: { path: args.path, exists: false } } : {}),
    });
    assert.equal(denied.allowed, false);
    assert.equal(denied.reasonCode, "execution_contract_mutation_scope", "a same-name file, wrong operation or unapproved rename cannot inherit recorded scope");
  }
  const leasedLive = executionTypes.createRuntimeV2LiveExecutionState();
  leasedLive.mutationSourceCoverageByToolCallId.set("contract-positive", [{ target: "src/main.js", version: "main-v1", totalLines: 1, complete: true, windows: [{ startLine: 1, endLine: 1, content: "old" }] }]);
  assert.equal(authorization.validateToolAgainstPhaseAndPlan({
    ports: { ...afterPorts, live: leasedLive },
    command: { kind: "execute_tool", payload: { toolCallId: "contract-positive" } },
    toolName: "replace_in_file", args: { path: "src/main.js", search_text: "old", replace_text: "new" }, target: "src/main.js",
  }).allowed, true, "the exact recorded operation with visible source remains executable");
  const prompt = providerRequest.providerModeInstruction({
    payload: { mode: "execute" },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    executionContract: recorded,
  });
  assert.match(prompt, /execution_contract_v1/);
  assert.match(prompt, /do not broaden into cleanup or redesign/i);

  const mutationCommand = {
    idempotencyKey: "contract-mutation-editor",
    kind: "execute_tool",
    phase: "acting",
    run,
    payload: {
      toolCallId: "contract-mutation-editor-call",
      toolName: "replace_in_file",
      arguments: {
        path: "src/components/editor.js",
        search_text: "old",
        replace_text: "new",
      },
    },
  };
  const mutationEvidence = {
      id: "E-mutation-editor",
      kind: "mutation",
      target: "src/components/editor.js",
      version: null,
  };
  const mutatedAggregate = {
    ...recordedAggregate,
    evidence: [...recordedAggregate.evidence, mutationEvidence],
    events: [
      ...recordedAggregate.events,
      event("command.scheduled", { run, command: mutationCommand }),
      event("tool.completed", {
        run,
        idempotencyKey: mutationCommand.idempotencyKey,
        status: "succeeded",
        evidence: [mutationEvidence],
      }),
    ],
  };
  const advance =
    executionContractAdvance.deriveRuntimeV2ExecutionContractAdvance(
      mutatedAggregate,
    );
  assert.equal(advance.required, true);
  assert.deepEqual(advance.committedTargets, [
    "src/components/editor.js",
  ]);
  assert.deepEqual(advance.pendingTargets, ["src/main.js"]);
  assert.equal(
    advance.sourceReviewAvailable,
    false,
    "a pending contract target must advance before optional post-edit inspection reopens",
  );
  assert.deepEqual(advance.sourceReviewTargets, [
    "src/components/editor.js",
  ]);
  assert.equal(advance.sourceReviewReceiptCount, 0);
  const advanceCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 4,
    aggregate: mutatedAggregate,
    updatedAt: mutatedAggregate.updatedAt,
  });
  const advanceTools = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      ...ports,
      get: () => ({
        runtimeV2Checkpoints: { [turn.turnId]: advanceCheckpoint },
      }),
    },
    command: {
      ...command("validating"),
      run,
      payload: {
        ...command("validating").payload,
        mode: "validate",
      },
    },
    available,
  });
  const reviewRead = advanceTools.find((tool) =>
    tool.function.name === "read_file"
  );
  assert.ok(reviewRead, "a pending contract cannot revoke safe reads");
  assert.equal(
    advanceTools.some((tool) =>
      ["replace_in_file", "apply_patch", "write_file"].includes(
        tool.function.name,
      )
    ),
    true,
    "the next contracted mutation remains directly executable",
  );
  assert.equal(
    advanceTools.some((tool) =>
      tool.function.name === "run_command" ||
      tool.function.name === "browser_evaluate"
    ),
    true,
    "validation tools remain available; early evidence cannot close incomplete contract coverage",
  );
  const recoveryAdvanceTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: { [turn.turnId]: advanceCheckpoint },
        }),
      },
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
      actionWindow: "closed_recovery",
      correctiveValidationCommand: "npm run build",
    });
  assert.equal(
    recoveryAdvanceTools.some((tool) =>
      tool.function.name === "run_command" ||
      tool.function.name === "browser_evaluate"
    ),
    true,
    "recovery keeps validators available without discharging pending targets",
  );
  assert.equal(
    recoveryAdvanceTools.some((tool) =>
      ["replace_in_file", "apply_patch", "write_file"].includes(
        tool.function.name,
      )
    ),
    true,
  );
  const advancePorts = {
    ...ports,
    live: executionTypes.createRuntimeV2LiveExecutionState(),
    get: () => ({
      runtimeV2Checkpoints: { [turn.turnId]: advanceCheckpoint },
    }),
  };
  const prematureValidation = authorization.validateToolAgainstPhaseAndPlan({
    ports: advancePorts,
    command: {
      idempotencyKey: "premature-contract-validation",
      kind: "execute_validation",
      phase: "validating",
      run,
      payload: {
        mode: "validate",
        toolName: "run_command",
        arguments: { command: "npm run build" },
      },
    },
    toolName: "run_command",
    args: { command: "npm run build" },
    target: "npm run build",
  });
  assert.equal(prematureValidation.allowed, true, "a finite check may run early; it cannot prove later mutations");
  const outOfReviewRead = authorization.validateToolAgainstPhaseAndPlan({
    ports: advancePorts,
    command: {
      idempotencyKey: "out-of-review-read",
      kind: "execute_tool",
      phase: "validating",
      run,
      payload: {
        mode: "validate",
        toolName: "read_file",
        arguments: { path: "src/main.js" },
      },
    },
    toolName: "read_file",
    args: { path: "src/main.js" },
    target: "src/main.js",
  });
  assert.equal(outOfReviewRead.allowed, true, "ordinary read authority is independent of contract mutation scope");

  const reviewedAggregate = mutatedAggregate;
  const reviewedAdvance =
    executionContractAdvance.deriveRuntimeV2ExecutionContractAdvance(
      reviewedAggregate,
    );
  assert.equal(reviewedAdvance.required, true);
  assert.equal(reviewedAdvance.sourceReviewAvailable, false);
  assert.equal(reviewedAdvance.sourceReviewReceiptCount, 0);
  const reviewedCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 5,
    aggregate: reviewedAggregate,
    updatedAt: reviewedAggregate.updatedAt,
  });
  const reviewedTools = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      ...ports,
      get: () => ({
        runtimeV2Checkpoints: { [turn.turnId]: reviewedCheckpoint },
      }),
    },
    command: {
      ...command("validating"),
      run,
      payload: {
        ...command("validating").payload,
        mode: "validate",
      },
    },
    available,
  });
  assert.equal(
    reviewedTools.some((tool) => tool.function.name === "read_file"),
    true,
    "safe post-edit inspection remains available while contract targets are pending",
  );

  const mainMutationCommand = {
    ...mutationCommand,
    idempotencyKey: "contract-mutation-main",
    payload: {
      ...mutationCommand.payload,
      toolCallId: "contract-mutation-main-call",
      arguments: {
        ...mutationCommand.payload.arguments,
        path: "src/main.js",
      },
    },
  };
  const completeAggregate = {
    ...reviewedAggregate,
    events: [
      ...reviewedAggregate.events,
      event("command.scheduled", { run, command: mainMutationCommand }),
      event("tool.completed", {
        run,
        idempotencyKey: mainMutationCommand.idempotencyKey,
        status: "succeeded",
        evidence: [{
          id: "E-mutation-main",
          kind: "mutation",
          target: "src/main.js",
          version: null,
        }],
      }),
      event("tool.completed", {
        run,
        idempotencyKey: "contract-review-main",
        status: "succeeded",
        evidence: [{
          id: "E-review-main",
          kind: "source",
          target: "src/main.js",
          version: "main-v2",
        }],
      }),
    ],
  };
  const completeAdvance =
    executionContractAdvance.deriveRuntimeV2ExecutionContractAdvance(
      completeAggregate,
    );
  assert.deepEqual(completeAdvance.pendingTargets, []);
  assert.equal(completeAdvance.sourceReviewAvailable, false);
  const completeCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 6,
    aggregate: completeAggregate,
    updatedAt: completeAggregate.updatedAt,
  });
  const validationOnlyTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: completeCheckpoint,
          },
        }),
      },
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
    });
  assert.deepEqual(
    validationOnlyTools.map((tool) => tool.function.name),
    reopened.map(tool => tool.function.name),
    "contract coverage does not revoke tools; successful matching validation still owns acceptance",
  );

  const failedAggregate = {
    ...completeAggregate,
    events: [...completeAggregate.events, event("validation.completed", {
      run,
      idempotencyKey: "failed-contract-validation",
      passed: false,
      failureKind: "assertion_failed",
      evidence: [],
      presentation: {
        message: [
          "FRESH_ACCEPTANCE_FAILED",
          "src/components/editor.js:190:1 - programmatic input remains dirty",
          "src/main.js:389:1 - pristine tab replacement remains incomplete",
        ].join("\n"),
      },
    })],
  };
  const failedCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 7,
    aggregate: failedAggregate,
    updatedAt: failedAggregate.updatedAt,
  });
  const correctionReadTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: failedCheckpoint,
          },
        }),
      },
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
    });
  assert.deepEqual(
    correctionReadTools.map((tool) => tool.function.name),
    [
      "grep_search",
      "read_file",
      "replace_in_file",
      "apply_patch",
      "run_command",
      "record_execution_contract",
    ],
    "failed acceptance keeps inspection, correction, contract revision and finite checks available",
  );
  assert.equal(
    correctionReadTools.find((tool) => tool.function.name === "read_file")
      .function.parameters.properties.path.enum,
    undefined,
    "diagnostic locations guide the model but do not become a project-specific path lock",
  );
  for (const toolName of ["replace_in_file", "apply_patch"]) {
    assert.equal(
      correctionReadTools.find((tool) => tool.function.name === toolName)
        .function.parameters.properties.path?.enum,
      undefined,
      "mutation tool schemas stay stable across contract recording and failed checks; execution scope enforces allowed targets",
    );
  }
  const correctionClosedTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...ports,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: failedCheckpoint,
          },
        }),
      },
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
      actionWindow: "closed_recovery",
    });
  assert.deepEqual(
    correctionClosedTools.map((tool) => tool.function.name),
    correctionReadTools.map(tool => tool.function.name),
  );
  assert.equal(
    correctionClosedTools.find((tool) =>
      tool.function.name === "replace_in_file"
    ).function.parameters.properties.path.enum,
    undefined,
    "mutation tool schemas remain stable without dynamic path enums",
  );

  const unavailableValidationCommand = {
    idempotencyKey: "missing-contract-validator",
    kind: "execute_validation",
    phase: "validating",
    run,
    payload: {
      toolCallId: "missing-contract-validator-call",
      mode: "validate",
      toolName: "run_command",
      arguments: { command: "npm run build" },
    },
  };
  const unavailableAggregate = {
    ...completeAggregate,
    events: [
      ...completeAggregate.events,
      event("command.scheduled", {
        run,
        command: unavailableValidationCommand,
      }),
      event("validation.completed", {
        run,
        idempotencyKey: unavailableValidationCommand.idempotencyKey,
        passed: false,
        failureKind: "execution_failed",
        evidence: [],
        presentation: {
          message: 'npm error Missing script: "build"',
        },
      }),
    ],
  };
  const unavailableCorrection =
    validationCorrection.deriveRuntimeV2ValidationCorrectionWindow(
      unavailableAggregate,
    );
  assert.equal(unavailableCorrection.validationCommandUnavailable, true);
  assert.equal(
    unavailableCorrection.failedValidationCommand,
    "npm run build",
  );
  assert.deepEqual(unavailableCorrection.diagnosticSourceHints, []);
  const unavailableCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 8,
    aggregate: unavailableAggregate,
    updatedAt: unavailableAggregate.updatedAt,
  });
  const unavailablePorts = {
    ...ports,
    live: executionTypes.createRuntimeV2LiveExecutionState(),
    get: () => ({
      runtimeV2Checkpoints: {
        [turn.turnId]: unavailableCheckpoint,
      },
    }),
  };
  const replacementTools =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: unavailablePorts,
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
    });
  assert.deepEqual(
    replacementTools.map((tool) => tool.function.name),
    reopened.map(tool => tool.function.name),
    "an unavailable validator keeps alternative authorized actions available",
  );
  assert.equal(
    replacementTools.find(tool => tool.function.name === "run_command").function.parameters.properties.command?.enum,
    undefined,
    "the failed sealed command must not remain the only executable enum",
  );
  const repeatedValidator = authorization.validateToolAgainstPhaseAndPlan({
    ports: unavailablePorts,
    command: unavailableValidationCommand,
    toolName: "run_command",
    args: { command: "npm run build" },
    target: "npm run build",
  });
  assert.equal(repeatedValidator.allowed, false);
  assert.equal(
    repeatedValidator.reasonCode,
    "failed_validation_command_repeated",
  );
  for (const [cwd, expected] of [["./", false], ["packages/ui", true]]) {
    const args = { command: "npm run build", cwd };
    const decision = authorization.validateToolAgainstPhaseAndPlan({
      ports: unavailablePorts, command: { ...unavailableValidationCommand, payload: {
        ...unavailableValidationCommand.payload, arguments: args } },
      toolName: "run_command", args, target: args.command,
    });
    assert.equal(decision.allowed, expected, JSON.stringify(decision));
  }
  const alternateValidator = authorization.validateToolAgainstPhaseAndPlan({
    ports: unavailablePorts,
    command: {
      ...unavailableValidationCommand,
      idempotencyKey: "alternate-validator",
      payload: {
        ...unavailableValidationCommand.payload,
        arguments: { command: "npm test" },
      },
    },
    toolName: "run_command",
    args: { command: "npm test" },
    target: "npm test",
  });
  assert.equal(
    alternateValidator.allowed,
    true,
    "a materially different finite validator may replace an operationally unavailable sealed command",
  );

  const alternateFailureCommand = {
    ...unavailableValidationCommand,
    idempotencyKey: "alternate-validator-failed",
    payload: {
      ...unavailableValidationCommand.payload,
      toolCallId: "alternate-validator-failed-call",
      arguments: { command: "npm test" },
    },
  };
  const exhaustedAggregate = {
    ...unavailableAggregate,
    events: [
      ...unavailableAggregate.events,
      event("command.scheduled", {
        run,
        command: alternateFailureCommand,
      }),
      event("validation.completed", {
        run,
        idempotencyKey: alternateFailureCommand.idempotencyKey,
        passed: false,
        failureKind: "execution_failed",
        evidence: [],
        presentation: { message: "test runner is unavailable" },
      }),
    ],
  };
  const exhaustedCheckpoint = runtime.createRuntimeV2Checkpoint({
    revision: 9,
    aggregate: exhaustedAggregate,
    updatedAt: exhaustedAggregate.updatedAt,
  });
  assert.deepEqual(
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        ...unavailablePorts,
        get: () => ({
          runtimeV2Checkpoints: {
            [turn.turnId]: exhaustedCheckpoint,
          },
        }),
      },
      command: {
        ...command("validating"),
        run,
        payload: {
          ...command("validating").payload,
          mode: "validate",
        },
      },
      available,
    }).map(tool => tool.function.name),
    reopened.map(tool => tool.function.name),
    "two operational failures are soft recovery signals, with the shared stall lease still active",
  );

  const advancePrompt = providerRequest.providerModeInstruction({
    payload: { mode: "validate" },
  }, "npm run build", {
    hasReadFile: false,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    executionContract: recorded,
    executionContractAdvanceRequired: true,
    executionContractCommittedTargets: advance.committedTargets,
    executionContractPendingTargets: advance.pendingTargets,
    executionContractSourceReviewAvailable: false,
    executionContractSourceReviewTargets: advance.sourceReviewTargets,
  });
  assert.match(advancePrompt, /execution_contract_v1/);
  assert.match(advancePrompt, /src\/main\.js/);
  assert.match(advancePrompt, /Safe reads and finite checks remain available/);
  assert.match(advancePrompt, /early checks cannot discharge pending contract targets or newer mutation debt/);
  assert.doesNotMatch(advancePrompt, /investigation is closed|Submit one concrete mutation/);
});

test("an Execute contract rejects unread targets, silent revisions, and scope drift", () => {
  const aggregate = {
    strategy: "execute",
    evidence: [
      { id: "E1", kind: "source", target: "src/main.js", version: "v1" },
      { id: "E2", kind: "source", target: "src/editor.js", version: "v1" },
    ],
    events: [
      { sequence: 1, type: "tool.completed", status: "succeeded", evidence: [
        { id: "E1", kind: "source", target: "src/main.js", version: "v1" },
      ] },
      { sequence: 2, type: "tool.completed", status: "succeeded", evidence: [
        { id: "E2", kind: "source", target: "src/editor.js", version: "v1" },
      ] },
    ],
  };
  const base = {
    summary: "Repair the proved two-owner event flow.",
    root_causes: ["The caller turns a programmatic update into user input."],
    changes: [{
      operation: "modify",
      targets: ["src/main.js"],
      change: "Preserve the public API and remove only the synthetic event.",
      expected_outcome: "Programmatic open stays clean.",
    }],
    validations: [{
      kind: "finite_command",
      command: "npm test",
      expected_outcome: "The bounded test exits zero.",
    }],
  };
  assert.equal(
    executionContract.validateRuntimeV2ExecutionContractSubmission({
      aggregate,
      args: base,
    }).allowed,
    true,
  );
  const longRunning =
    executionContract.validateRuntimeV2ExecutionContractSubmission({
      aggregate,
      args: {
        ...base,
        validations: [{
          kind: "finite_command",
          command: "npm run dev",
          expected_outcome: "The watcher starts.",
        }],
      },
    });
  assert.equal(longRunning.allowed, false);
  assert.match(longRunning.reason, /services and observers/i);
  const behavioralAggregate = {
    ...aggregate,
    objective: {
      acceptanceEvidenceRequirements: ["behavioral"],
    },
  };
  const staticOnly =
    executionContract.validateRuntimeV2ExecutionContractSubmission({
      aggregate: behavioralAggregate,
      args: {
        ...base,
        validations: [{
          kind: "finite_command",
          command: "npm run build",
          expected_outcome: "The build exits zero.",
        }],
      },
    });
  assert.equal(staticOnly.allowed, false);
  assert.match(staticOnly.reason, /behavioral acceptance floor/i);
  assert.equal(
    executionContract.validateRuntimeV2ExecutionContractSubmission({
      aggregate: behavioralAggregate,
      args: base,
    }).allowed,
    true,
    "a finite test can satisfy the behavioral planning floor",
  );
  const unread = executionContract.validateRuntimeV2ExecutionContractSubmission({
    aggregate,
    args: {
      ...base,
      changes: [{
        ...base.changes[0],
        targets: ["src/unread.js"],
      }],
    },
  });
  assert.equal(unread.allowed, false);
  assert.match(unread.reason, /Unread targets: src\/unread\.js/);
  const contract = {
    schemaVersion: "runtime-v2-execution-contract.v1",
    revision: 1,
    summary: base.summary,
    rootCauses: base.root_causes,
    changes: executionContract.parseRuntimeV2ExecutionContractArguments(base).changes,
    validations: executionContract.parseRuntimeV2ExecutionContractArguments(base).validations,
    revisionReason: null,
    sourceEvidenceIds: ["E1"],
    recordedAtSequence: 3,
  };
  assert.equal(executionContract.runtimeV2ExecutionContractAllowsTargets({
    contract,
    targets: ["src/main.js"],
  }), true);
  assert.equal(executionContract.runtimeV2ExecutionContractAllowsTargets({
    contract,
    targets: ["src/editor.js"],
  }), false);
});

test("source evidence never closes the ordinary inspect-edit surface by batch count", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: { mode: "execute" },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    hasMaterializedSourceEvidence: true,
    sourceOnlyFrontier: true,
  });
  assert.match(prompt, /advance the user's complete objective/i);
  assert.match(prompt, /does not make its files mandatory edit targets/i);
  assert.match(prompt, /when ready, carry out the requested action and verify it/i);
  assert.doesNotMatch(prompt, /tool_search|update_tasks|record_execution_contract/i);
  assert.doesNotMatch(prompt, /observation branch is closed/i);
  assert.doesNotMatch(prompt, /call record_execution_contract now/i);
});

test("structured native recovery uses generic required without a named-tool lock", () => {
  const contractTool = executionToolDefinitions.runtimeV2ToolDefinitions({})
    .find((tool) => tool.function.name === "record_execution_contract");
  const readTool = executionToolDefinitions.runtimeV2ToolDefinitions({})
    .find((tool) => tool.function.name === "read_file");
  assert.equal(
    providerRequest.runtimeV2ExecutionEffectiveToolChoice({
      requested: null,
      tools: [contractTool],
      textEnvelope: false,
    }),
    null,
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionEffectiveToolChoice({
      requested: null,
      tools: [contractTool, readTool],
      textEnvelope: false,
    }),
    null,
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionEffectiveToolChoice({
      requested: null,
      tools: [contractTool, readTool],
      textEnvelope: false,
      forceStructuredAction: true,
    }),
    "required",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionEffectiveToolChoice({
      requested: null,
      tools: [readTool],
      textEnvelope: false,
      forceStructuredAction: true,
    }),
    "required",
  );
  assert.equal(
    providerRequest.runtimeV2ExecutionEffectiveToolChoice({
      requested: null,
      tools: [contractTool],
      textEnvelope: false,
      forceStructuredAction: true,
    }),
    "required",
  );
});

test("provider transport failure preserves optional tools and reasoning rather than requiring an action", () => {
  assert.equal(
    providerRequest.runtimeV2RecoveryRequiresStructuredAction({
      reason: "provider_request_failed",
      occurrence: 1,
      stage: "reconsider",
    }),
    false,
  );
  assert.equal(
    providerRequest.runtimeV2RecoveryRequiresStructuredAction(null),
    false,
  );
});

test("every provider decision states the exact current tool surface", () => {
  const contractTool = executionToolDefinitions.runtimeV2ToolDefinitions({})
    .find((tool) => tool.function.name === "record_execution_contract");
  const readTool = executionToolDefinitions.runtimeV2ToolDefinitions({})
    .find((tool) => tool.function.name === "read_file");
  assert.match(
    providerRequest.runtimeV2CurrentToolSurfaceInstruction(
      [contractTool],
      true,
    ),
    /exactly 1 tool: record_execution_contract.*requires a structured tool call/i,
  );
  assert.match(
    providerRequest.runtimeV2CurrentToolSurfaceInstruction([
      readTool,
      contractTool,
    ]),
    /exactly 2 tools: read_file, record_execution_contract/i,
  );
  const required = providerRequest.runtimeV2CurrentToolSurfaceInstruction([readTool, contractTool], true);
  assert.match(required, /exactly 2 tools: read_file, record_execution_contract.*requires a structured tool call/i);
  assert.doesNotMatch(required, /exactly one|only one|single action/i);
  assert.match(
    providerRequest.runtimeV2CurrentToolSurfaceInstruction([]),
    /exposes no tools.*do not emit a tool name/i,
  );
});

test("a failed validation preserves diagnostic guidance without creating a read sub-state machine", () => {
  const base = {
    events: [{
      sequence: 1,
      type: "tool.completed",
      status: "succeeded",
      evidence: [{
        id: "E-mutation",
        kind: "mutation",
        target: "src/main.js",
        version: null,
      }],
    }, {
      sequence: 2,
      type: "validation.completed",
      passed: false,
      failureKind: "assertion_failed",
      evidence: [],
      presentation: {
        message: [
          "FRESH_ACCEPTANCE_FAILED",
          "file: /workspace/src/main.js:417:15 - duplicate declaration",
          "src/components/editor.js:190:1 - programmatic input remains dirty",
          "src/main.js:389 - duplicate open path remains",
        ].join("\n"),
      },
    }],
  };
  assert.deepEqual(
    validationCorrection.deriveRuntimeV2ValidationCorrectionWindow(base),
    {
      active: true,
      failureSequence: 2,
      repeatedFailedValidations: 0,
      validationCommandUnavailable: false,
      failedValidationCommand: null,
      diagnosticSourceHints: [{
        target: "/workspace/src/main.js",
        line: 417,
        startLine: 393,
        endLine: 441,
      }, {
        target: "src/components/editor.js",
        line: 190,
        startLine: 166,
        endLine: 214,
      }, {
        target: "src/main.js",
        line: 389,
        startLine: 365,
        endLine: 413,
      }],
      diagnosticDelta: {
        hasPrevious: false,
        previousSequence: null,
        currentSequence: 2,
        previousCount: 0,
        currentCount: 3,
        fixedCount: 0,
        newCount: 3,
        persistedCount: 0,
        remainingCount: 3,
      },
    },
  );
  const readCommand = {
    idempotencyKey: "correction-read",
    kind: "execute_tool",
    payload: {
      toolCallId: "correction-read-call",
      toolName: "read_file",
      arguments: { path: "src/main.js", start_line: 260, end_line: 420 },
    },
  };
  const afterRead = {
    events: [...base.events, {
      sequence: 3,
      type: "provider.responded",
      result: {
        toolCalls: [{
          id: "correction-read-call",
          name: "read_file",
          arguments: readCommand.payload.arguments,
        }],
      },
    }, {
      sequence: 4,
      type: "command.scheduled",
      command: readCommand,
    }, {
      sequence: 5,
      type: "tool.completed",
      idempotencyKey: readCommand.idempotencyKey,
      status: "succeeded",
      evidence: [{
        id: "E-correction-source",
        kind: "source",
        target: "src/main.js",
        version: "main-v2",
      }],
    }],
  };
  const afterSource =
    validationCorrection.deriveRuntimeV2ValidationCorrectionWindow(afterRead);
  assert.equal(afterSource.active, true);
  assert.deepEqual(
    afterSource.diagnosticSourceHints,
    validationCorrection.deriveRuntimeV2ValidationCorrectionWindow(base)
      .diagnosticSourceHints,
    "ordinary source reads neither consume nor manufacture validation authority",
  );
  const prompt = providerRequest.providerModeInstruction({
    payload: { mode: "validate" },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    validationCorrectionActive: true,
  });
  assert.match(prompt, /VALIDATION_CORRECTION/);
  assert.match(prompt, /safe reads remain available/i);
  assert.match(prompt, /Re-verify after the correction/i);
  assert.doesNotMatch(prompt, /Validate the latest committed mutation now/i);

  const closedTools = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      get: () => afterRead,
      context: { runWorkspace: "/workspace" },
    },
    command: {
      payload: { mode: "execute" },
    },
    available: [
      "read_file",
      "grep_search",
      "replace_in_file",
      "apply_patch",
      "write_file",
      "run_command",
    ].map(definition),
    actionWindow: "closed_recovery",
  }).map((tool) => tool.function.name);
  assert.deepEqual(
    closedTools,
    ["read_file", "grep_search", "replace_in_file", "apply_patch", "write_file", "run_command"],
    "diagnostic guidance must not close safe reads or withdraw authorized effects",
  );
});

test("every task kind advertised by the Runtime child schema is executable", () => {
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions()
    .find((definition) =>
      definition.function.name === "spawn_subagent"
    );
  assert.ok(spawn);
  const taskKinds =
    spawn.function.parameters.properties.task_kind.enum;
  assert.deepEqual(taskKinds, ["explore", "review", "validate", "implement"]);
  assert.deepEqual(
    spawn.function.parameters.properties.access_mode.enum,
    ["read", "write"],
  );
  assert.ok(
    spawn.function.parameters.required.includes("required_paths"),
  );
  assert.doesNotMatch(
    spawn.function.description,
    /唯一工具|必须先创建|only tool|must first/i,
  );

  for (const taskKind of taskKinds) {
    const candidate =
      subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
        idempotencyKey: `schedule-${taskKind}`,
        kind: "schedule_subagents",
        phase: "acting",
        run: {
          sessionKey: "session",
          sessionEpoch: "epoch",
          turnId: "turn",
          runId: "run",
          parentRunId: null,
          attemptId: "attempt",
        },
        payload: {
          toolCallId: `provider-${taskKind}`,
          arguments: {
            task_key: `child-${taskKind}`,
            task_kind: taskKind,
            name: `${taskKind} child`,
            role: taskKind,
            objective: `Perform ${taskKind}`,
            success_criteria: "Return evidence",
            required_paths: "src/main.js",
            access_mode: taskKind === "implement" ? "write" : "read",
            ...(taskKind === "implement"
              ? {
                  implementation_operation: "modify",
                  implementation_plan:
                    "Update the already-inspected startup owner without changing unrelated behavior.",
                }
              : {}),
          },
        },
      });
    assert.equal(candidate.taskKind, taskKind);
    assert.equal(
      candidate.accessMode,
      taskKind === "implement" ? "write" : "read",
    );
  }
});

test("implementation child admission requires a complete parent-authored contract", () => {
  const base = {
    idempotencyKey: "schedule-implementation",
    kind: "schedule_subagents",
    phase: "acting",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {
      toolCallId: "provider-implementation",
      arguments: {
        task_key: "implementation",
        task_kind: "implement",
        objective: "Implement the proven toolbar repair.",
        success_criteria: "The scoped source implements the assigned behavior.",
        required_paths: "src/components/toolbar.js",
        access_mode: "write",
        implementation_operation: "modify",
      },
    },
  };
  assert.throws(
    () => subagentCandidate.runtimeV2ModelSelectedSubagentCandidate(base),
    /implementation_plan/,
  );
  const accepted =
    subagentCandidate.runtimeV2ModelSelectedSubagentCandidate({
      ...base,
      payload: {
        ...base.payload,
        arguments: {
          ...base.payload.arguments,
          implementation_plan:
            "Reuse the existing open-file boundary and remove the duplicate dispatch.",
        },
      },
    });
  assert.equal(accepted.taskKind, "implement");
  assert.equal(accepted.accessMode, "write");
  assert.equal(accepted.implementationOperation, "modify");
});

test("parallel implementation children require disjoint exclusive scopes", () => {
  const parentRun = {
    sessionKey: "session",
    sessionEpoch: "epoch",
    turnId: "turn",
    runId: "run",
    parentRunId: null,
    attemptId: "attempt",
  };
  let id = 0;
  const decision = runtime.scheduleReadOnlySubagents({
    parentRun,
    candidates: [
      {
        scopeKey: "editor-owner",
        taskKind: "implement",
        accessMode: "write",
        implementationOperation: "modify",
        implementationPlan: "Apply the proven editor-state repair.",
        objective: "Repair editor ownership.",
        successCriteria: "Editor state has one owner.",
        allowedPaths: ["src/components/editor.js"],
      },
      {
        scopeKey: "toolbar-owner",
        taskKind: "implement",
        accessMode: "write",
        implementationOperation: "modify",
        implementationPlan: "Apply the proven toolbar-boundary repair.",
        objective: "Repair toolbar ownership.",
        successCriteria: "Toolbar uses one dialog boundary.",
        allowedPaths: ["src/components/toolbar.js"],
      },
      {
        scopeKey: "overlapping-editor-owner",
        taskKind: "implement",
        accessMode: "write",
        implementationOperation: "modify",
        implementationPlan: "Apply another editor repair.",
        objective: "Also repair editor ownership.",
        successCriteria: "Editor state changes.",
        allowedPaths: ["src/components"],
      },
      {
        scopeKey: "case-only-toolbar-owner",
        taskKind: "implement",
        accessMode: "write",
        implementationOperation: "modify",
        implementationPlan: "Apply a case-variant toolbar repair.",
        objective: "Also repair toolbar ownership through a case-only path.",
        successCriteria: "Toolbar state changes.",
        allowedPaths: ["SRC/COMPONENTS/TOOLBAR.JS"],
      },
    ],
    maxActiveJobs: 1,
    requestedAt: 1,
    nextId: () => `child-${++id}`,
  });
  assert.deepEqual(
    decision.jobs.map((job) => job.scopeKey),
    ["editor-owner", "toolbar-owner"],
  );
  assert.deepEqual(decision.rejectedScopeKeys, [
    "overlapping-editor-owner",
    "case-only-toolbar-owner",
  ]);
});

test("implementation ownership names exact mutation files instead of writable directories", () => {
  const job = {
    taskKind: "implement",
    accessMode: "write",
    allowedPaths: ["src/components"],
  };
  assert.equal(
    subagentWriteScope.runtimeV2JobOwnsMutationTargets({
      job,
      targets: ["src/components/editor.js"],
    }),
    false,
  );
  assert.equal(
    subagentWriteScope.runtimeV2JobOwnsMutationTargets({
      job: { ...job, allowedPaths: ["src/components/editor.js"] },
      targets: ["src/components/editor.js"],
    }),
    true,
  );
});

test("a completed implementation child must return scoped mutation evidence", () => {
  const job = {
    id: "child-editor",
    taskKind: "implement",
    accessMode: "write",
    allowedPaths: ["src/components/editor.js"],
  };
  const report = {
    schemaVersion: "runtime-v2-subagent-report.v1",
    summary: "Committed child:child-editor:E1.",
    findings: [{
      statement: "Committed the assigned editor repair.",
      evidenceIds: ["child:child-editor:E1"],
    }],
    unresolved: [],
  };
  const event = {
    type: "subagent.completed",
    status: "completed",
    evidence: [{
      id: "child:child-editor:E1",
      kind: "mutation",
      target: "src/components/editor.js",
      version: "v2",
    }],
    report,
  };
  assert.equal(reducerGuards.isValidRuntimeV2SubagentCompletion({
    state: { evidence: [] },
    event,
    job,
  }), true);
  assert.equal(reducerGuards.isValidRuntimeV2SubagentCompletion({
    state: { evidence: [] },
    event: { ...event, evidence: [] },
    job,
  }), false);
  assert.equal(reducerGuards.isValidRuntimeV2SubagentCompletion({
    state: { evidence: [] },
    event: {
      ...event,
      evidence: [{
        ...event.evidence[0],
        target: "src/components/toolbar.js",
      }],
    },
    job,
  }), false);
});

test("active child write ownership blocks overlapping parent writes and final validation", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.childWriteScopes.set("child-editor", ["src/components/editor.js"]);
  assert.equal(
    subagentWriteScope.activeRuntimeV2ChildWriteConflict({
      live,
      targets: ["src/components/editor.js"],
    })?.jobId,
    "child-editor",
  );
  assert.equal(
    subagentWriteScope.activeRuntimeV2ChildWriteConflict({
      live,
      targets: ["src/components/toolbar.js"],
    }),
    null,
  );
  assert.equal(
    subagentWriteScope.activeRuntimeV2SubagentJobWriteConflict({
      jobs: [{
        id: "durable-child",
        status: "running",
        taskKind: "implement",
        accessMode: "write",
        allowedPaths: ["src/components/toolbar.js"],
      }],
      targets: ["src/components/toolbar.js"],
    })?.jobId,
    "durable-child",
    "the write lock must survive process-local child state loss",
  );
  const rejected = authorization.validateToolAgainstPhaseAndPlan({
    ports: {
      get: () => ({}),
      context: { runWorkspace: "/fixture",  turnId: "turn" },
      live,
    },
    command: {
      idempotencyKey: "validate-with-child",
      kind: "execute_validation",
      phase: "validating",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {},
    },
    toolName: "run_command",
    args: { command: "npm test" },
    target: "npm test",
  });
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.reasonCode, "active_child_write_pending");
});

test("Runtime mutation adapter leaves size policy to the shared safety gate", () => {
  const source = fs.readFileSync(path.join(
    workspaceRoot,
    "src/store/runtime/executionMutationPreflight.ts",
  ), "utf8");
  assert.doesNotMatch(source, /MAX_CORRECTIVE_MUTATION_LINES/);
  assert.doesNotMatch(source, /MAX_MUTATION_LINES/);
  assert.doesNotMatch(source, /maxTouchedLines\s*:/);
});

const definition = (name) => ({
  type: "function",
  function: {
    name,
    description: name,
    parameters: { type: "object", properties: {}, required: [] },
  },
});

function command(phase) {
  return {
    idempotencyKey: `command-${phase}`,
    kind: "request_model",
    phase,
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "run",
      parentRunId: null,
      attemptId: "attempt",
    },
    payload: {
      mode: "execute",
      collaborationAllowed: false,
      remainingSubagentCapacity: 0,
    },
  };
}

for (const wireFormat of ["native", "xml"]) {
test(`an empty Execute provider surface quarantines a ${wireFormat} tool call without proving its transport`, async () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.providerLaneProfile = {
    schemaVersion: "provider-lane.v1",
    nativeTools: true,
    requiredToolChoice: false,
    streaming: true,
    textToolEnvelope: true,
    reasoning: false,
    imageInput: false,
    toolResultRole: "tool",
  };
  const logs = [];
  const requests = [];
  let nextId = 0;
  let surfaceRequests = 0;
  const originalSurface = Object.getOwnPropertyDescriptor(
    executionContext,
    "providerToolDefinitionsForCommand",
  );
  const originalRequest = providerRequest.requestRuntimeV2ProviderOnce;
  Object.defineProperty(
    executionContext,
    "providerToolDefinitionsForCommand",
    {
      configurable: true,
      enumerable: true,
      value: () => {
        surfaceRequests += 1;
        return [];
      },
    },
  );
  providerRequest.requestRuntimeV2ProviderOnce = async (request) => {
    requests.push({
      tools: request.tools.map((tool) => tool.function.name),
      textEnvelope: request.textEnvelope,
      toolChoice: request.toolChoice,
    });
    return runtime.normalizeProviderResponseV1({
      visibleText: "I will inspect the source.",
      ...(wireFormat === "xml" ? { content: 'I will inspect the source.\n<tool_call>{"name":"read_file","arguments":{"path":"src/main.js"}}</tool_call>' } : { tool_calls: [{
        id: "wire-hidden-read",
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({ path: "src/main.js" }),
        },
      }] }),
    });
  };

  try {
    const result = await providerPort.createRuntimeV2ProviderPort({
      get: () => ({}),
      context: {
        turnId: "turn",
        runWorkspace: "/tmp/runtime-v2-empty-provider-surface",
        phaseLanguage: "en",
      },
      live,
      nextId: (scope) => `${scope}-${++nextId}`,
      now: () => 100,
      logStoreEvent: (event, data) => logs.push({ event, data }),
    }).request({
      command: command("acting"),
      signal: new AbortController().signal,
    });

    assert.equal(surfaceRequests, 1);
    assert.deepEqual(requests, [{
      tools: [],
      textEnvelope: false,
      toolChoice: null,
    }]);
    assert.deepEqual(
      result.toolCalls,
      [],
      "a provider-authored hidden read must not cross into execution",
    );
    assert.deepEqual(
      result.diagnostics.map((diagnostic) => diagnostic.code),
      ["repeated_action_rejected"],
    );
    assert.equal(result.diagnostics[0]?.retryable, true);
    assert.equal(live.latestProviderResult, result);
    assert.deepEqual(live.latestProviderResult?.toolCalls, []);
    assert.ok(live.messages.some((message) =>
      message.role === "tool" &&
      /TOOL_SURFACE_REJECTED/.test(String(message.content || ""))
    ));
    assert.deepEqual(
      [...live.provenStructuredToolTransports],
      [],
      "an unadvertised wire call is not structured-transport proof",
    );
    assert.equal(live.coveredReadToolResults.size, 0);
    assert.equal(live.parallelReadCountByToolCallId.size, 0);
    assert.equal(live.mutationSourceCoverageByToolCallId.size, 0);
    assert.ok(logs.some((entry) =>
      entry.event === "runtime_v2_provider_action_rejected" &&
      entry.data?.reason === "tool_surface_rejected"
    ));
  } finally {
    providerRequest.requestRuntimeV2ProviderOnce = originalRequest;
    if (originalSurface) {
      Object.defineProperty(
        executionContext,
        "providerToolDefinitionsForCommand",
        originalSurface,
      );
    }
  }
});
}

test("Observe, Act, and Validate share one safe inspect-edit-verify surface", () => {
  const available = [
    "read_file",
    "grep_search",
    "apply_patch",
    "run_command",
    "browser_evaluate",
  ].map(definition);
  const ports = {
    context: { runWorkspace: "/fixture" },
    now: () => 1,
    lifecycleDeadlineAt: 100_000,
  };
  const names = ["observing", "acting", "validating"].map((phase) =>
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports,
      command: command(phase),
      available,
    }).map((tool) => tool.function.name)
  );
  assert.deepEqual(names[0], names[1]);
  assert.deepEqual(names[1], names[2]);
  assert.deepEqual(names[0], [
    "read_file",
    "grep_search",
    "apply_patch",
    "run_command",
    "browser_evaluate",
  ]);
});

test("recovery preserves the current executable surface without a count-based stop", () => {
  toolDiscovery.unlockToolsForSession(undefined, ["apply_patch", "delete_workspace_path", "browser_evaluate"]);
  const available = [
    "read_file",
    "grep_search",
    "replace_in_file",
    "apply_patch",
    "write_file",
    "delete_workspace_path",
    "run_command",
    "browser_evaluate",
    "spawn_subagent",
    "wait_subagents",
  ].map(definition);
  const validationCommand = {
    ...command("validating"),
    payload: {
      ...command("validating").payload,
      mode: "validate",
      collaborationAllowed: true,
      remainingSubagentCapacity: 1,
      activeSubagents: [{ id: "child-validation" }],
    },
  };
  const ports = {
    context: { runWorkspace: "/fixture" },
    now: () => 1,
    lifecycleDeadlineAt: 200_000,
  };
  const ordinary = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: validationCommand,
    available,
  }).map((tool) => tool.function.name);
  assert.deepEqual(new Set(ordinary), new Set(available.map(tool => tool.function.name)));

  const closed = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: validationCommand,
    available,
    actionWindow: "closed_recovery",
  }).map((tool) => tool.function.name);
  assert.deepEqual(closed, ordinary, "recovery must retain safe reads and authorized effects");

  const recovery = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: {
      ...validationCommand,
      payload: {
        ...validationCommand.payload,
        recoveryPressure: {
          reason: "provider_request_failed",
          occurrence: 2,
          stage: "reframe",
        },
      },
    },
    available,
  });
  assert.deepEqual(
    recovery.map((tool) => tool.function.name),
    ordinary,
    "recovery pressure must not erase actions that can still make progress",
  );

  const validationHandoff = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command: {
      ...validationCommand,
      payload: {
        ...validationCommand.payload,
        recoveryPressure: {
          reason: "repeated_action_rejected",
          occurrence: 2,
          stage: "reframe",
        },
      },
    },
    available,
    actionWindow: "validation_handoff",
    correctiveValidationCommand: "npm run build",
  });
  assert.deepEqual(
    validationHandoff.map((tool) => tool.function.name),
    ordinary,
    "sealing a validator must not confiscate unrelated safe tools",
  );
  assert.deepEqual(validationHandoff.find(tool => tool.function.name === "run_command").function.parameters.properties.command.enum, ["npm run build"]);
});

test("one non-actionable validation decision preserves safe inspection", () => {
  const base = {
    command: {
      payload: {
        mode: "validate",
        recoveryPressure: null,
      },
    },
    effects: {},
    sourceCoverage: [],
  };
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor(base),
    null,
    "fresh validation may inspect the committed source before verifying",
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      ...base,
      command: {
        payload: {
          mode: "validate",
          recoveryPressure: {
            reason: "provider_request_failed",
            occurrence: 1,
          },
        },
      },
    }),
    null,
    "a non-actionable decision cannot revoke safe reads or authorize an unsafe mutation",
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      ...base,
      effects: {
        repeatedObservationToolNames: new Set(["grep_search"]),
      },
    }),
    null,
    "repetition pressure preserves tools; actual validation debt remains independently enforced",
  );
});

test("recovery does not confiscate safe reads or admitted collaboration", () => {
  toolDiscovery.unlockToolsForSession(undefined, ["apply_patch", "delete_workspace_path", "browser_evaluate"]);
  const available = [
    "read_file",
    "grep_search",
    "replace_in_file",
    "apply_patch",
    "write_file",
    "delete_workspace_path",
    "run_command",
    "browser_evaluate",
    "spawn_subagent",
    "wait_subagents",
  ].map(definition);
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 200_000,
    },
    command: {
      ...command("acting"),
      payload: {
        ...command("acting").payload,
        collaborationAllowed: true,
        collaborationAction: "optional",
        remainingSubagentCapacity: 1,
        activeSubagents: [{ id: "child-review" }],
      },
    },
    available,
    actionWindow: "closed_recovery",
  });

  assert.deepEqual(
    new Set(selected.map((tool) => tool.function.name)),
    new Set(available.map(tool => tool.function.name)),
  );
});

test("missing source guidance preserves ordinary reads without manufacturing path authority", () => {
  toolDiscovery.unlockToolsForSession(undefined, ["apply_patch", "delete_workspace_path", "browser_evaluate"]);
  const available = [
    "read_file",
    "grep_search",
    "replace_in_file",
    "run_command",
    "browser_evaluate",
    "spawn_subagent",
  ].map(definition);
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 200_000,
    },
    command: command("acting"),
    available,
    actionWindow: "corrective_source",
    correctiveSourceTargets: ["src-tauri/src/main.rs"],
  });

  assert.ok(selected.some(tool => tool.function.name === "read_file"));
  assert.ok(selected.some(tool => tool.function.name === "replace_in_file"));
  assert.equal(selected[0].function.parameters.properties.path?.enum, undefined);

  const validating = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 200_000,
    },
    command: {
      ...command("validating"),
      payload: {
        ...command("validating").payload,
        mode: "validate",
      },
    },
    available,
    actionWindow: "corrective_source",
    correctiveSourceTargets: ["src-tauri/src/main.rs"],
  });
  assert.deepEqual(
    validating.map((tool) => tool.function.name),
    selected.map(tool => tool.function.name),
    "validate keeps the same admitted tools; source leases still guard writes",
  );
  assert.equal(validating[0].function.parameters.properties.path?.enum, undefined);
});

test("corrective failure leaves source and validation tools available", () => {
  toolDiscovery.unlockToolsForSession(undefined, ["apply_patch", "delete_workspace_path", "browser_evaluate"]);
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 200_000,
    },
    command: {
      ...command("validating"),
      payload: {
        ...command("validating").payload,
        mode: "validate",
      },
    },
    available: [
      "read_file",
      "replace_in_file",
      "apply_patch",
      "write_file",
      "delete_workspace_path",
      "run_command",
      "browser_evaluate",
    ].map(definition),
    actionWindow: "corrective_mutation",
  });
  assert.deepEqual(
    selected.map((tool) => tool.function.name),
    ["read_file", "replace_in_file", "apply_patch", "write_file", "delete_workspace_path", "run_command", "browser_evaluate"],
  );
});

test("corrective source recovery rejects an unrelated unread file before execution", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.latestProviderActionWindow = "corrective_source";
  const logs = [];
  let id = 0;
  const input = {
    ports: {
      live,
      nextId: () => `corrective-source-${++id}`,
      logStoreEvent: (event, data) => logs.push({ event, data }),
    },
    command: command("acting"),
    effects: {
      correctiveMutationFailureToolCallIds: new Set([
        "older-rust-edit",
        "failed-main-edit",
      ]),
      correctiveReplayTargetsByToolCallId: new Map([
        ["older-rust-edit", ["src-tauri/src/main.rs"]],
        ["failed-main-edit", ["src/main.js"]],
      ]),
    },
    result: {
      visibleText: "I will inspect another file.",
      toolCalls: [{
        id: "provider-unrelated-read",
        name: "read_file",
        arguments: { path: "src/styles/toolbar.css" },
      }],
      diagnostics: [],
    },
  };
  const rejected = providerSurfaceRejection
    .rejectRuntimeV2InvalidCorrectiveSourceRead(input);
  assert.deepEqual(rejected.toolCalls, []);
  assert.match(live.messages.at(-1).content, /CORRECTIVE_SOURCE_REJECTED/);
  assert.match(live.messages.at(-1).content, /src\/main\.js/);
  assert.doesNotMatch(
    live.messages.at(-1).content,
    /Allowed exact targets?: .*src-tauri/,
    "an older failed editor cannot keep owning the recovery surface",
  );
  assert.ok(logs.some((entry) =>
    entry.event === "runtime_v2_provider_action_rejected" &&
    entry.data.reason === "corrective_source_target_mismatch"
  ));

  assert.equal(
    providerSurfaceRejection.rejectRuntimeV2InvalidCorrectiveSourceRead({
      ...input,
      result: {
        ...input.result,
        toolCalls: [{
          id: "provider-exact-read",
          name: "read_file",
          arguments: { path: "src/main.js" },
        }],
      },
    }),
    null,
  );
});

test("an unavailable native tool becomes one causal rejected action instead of a transport retry", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const logs = [];
  let id = 0;
  const ports = {
    live,
    nextId: () => `rejected-${++id}`,
    logStoreEvent: (event, data) => logs.push({ event, data }),
  };
  const input = {
    ports,
    command: command("acting"),
    tools: [definition("apply_patch")],
    result: {
      visibleText: "Let me read it again.",
      toolCalls: [{
        id: "provider-read-1",
        name: "read_file",
        arguments: { path: "src-tauri/src/main.rs" },
      }],
      diagnostics: [],
    },
  };
  const first = providerSurfaceRejection
    .rejectRuntimeV2UnexpectedProviderTool(input);
  assert.deepEqual(first.toolCalls, []);
  assert.equal(first.visibleText, "");
  assert.equal(first.diagnostics[0].code, "repeated_action_rejected");
  assert.equal(live.messages.filter((message) => message.role === "tool").length, 1);
  assert.match(live.messages.at(-1).content, /TOOL_SURFACE_REJECTED/);

  providerSurfaceRejection.rejectRuntimeV2UnexpectedProviderTool({
    ...input,
    result: {
      ...input.result,
      toolCalls: [{
        ...input.result.toolCalls[0],
        id: "provider-read-2",
      }],
    },
  });
  assert.equal(
    live.messages.filter((message) => message.role === "tool").length,
    1,
    "the same unavailable action replaces its rejection pair instead of growing a replay loop",
  );
  assert.ok(logs.some((entry) =>
    entry.event === "runtime_v2_provider_action_rejected" &&
    entry.data.reason === "tool_surface_rejected"
  ));

  providerSurfaceRejection.rejectRuntimeV2UnexpectedProviderTool({
    ...input,
    result: {
      ...input.result,
      toolCalls: [{
        ...input.result.toolCalls[0],
        id: "provider-read-3",
        arguments: {
          path: "src-tauri/src/main.rs",
          start_line: "280",
        },
      }],
    },
  });
  assert.equal(
    live.messages.filter((message) => message.role === "tool").length,
    1,
    "paging a hidden read tool remains one semantic surface violation",
  );
  assert.equal(
    providerSurfaceRejection.runtimeV2UnavailableToolSemanticIdentity({
      name: "read_file",
      arguments: { path: "src-tauri/src/main.rs", start_line: 280 },
    }),
    providerSurfaceRejection.runtimeV2UnavailableToolSemanticIdentity({
      name: "read_file",
      arguments: { path: "src-tauri/src/main.rs", start_line: 340 },
    }),
  );
});

test("corrective action pressure reuses materialized target source without a freshness ritual", () => {
  const commandWithPressure = {
    payload: {
      mode: "execute",
      effectPressure: {
        reason: "source_only_frontier",
      },
      recoveryPressure: null,
    },
  };
  const effects = {
    correctiveMutationFailureToolCallIds: new Set(["failed-edit"]),
    correctiveReplayTargetsByToolCallId: new Map([
      ["failed-edit", ["src/components/toolbar.js"]],
    ]),
  };
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: [],
    }),
    null,
    "a missing exact target opens only the target-locked source recovery window",
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: [{
        target: "src/components/toolbar.js",
        version: "sha-toolbar",
        totalLines: 213,
        windows: [{ startLine: 1, endLine: 213, content: "source" }],
        complete: true,
      }],
    }),
    null,
    "a rejected mutation changed no files, so already-materialized current source remains valid authority",
  );
});

test("a failed optional editor hands a completed contract to validation instead of trapping correction", () => {
  const commandWithPressure = {
    payload: {
      mode: "validate",
      recoveryPressure: null,
    },
  };
  const effects = {
    correctiveMutationFailureToolCallIds: new Set(["failed-extra-edit"]),
    correctiveReplayTargetsByToolCallId: new Map([
      ["failed-extra-edit", ["src/main.js"]],
    ]),
  };
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: [],
      completedContractAwaitingValidation: true,
    }),
    null,
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: [],
      completedContractAwaitingValidation: false,
    }),
    null,
    "a failed required edit or post-validation correction still gets exact source recovery",
  );

  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      now: () => 1,
      lifecycleDeadlineAt: undefined,
      get: () => null,
      context: { runWorkspace: "/workspace" },
    },
    command: commandWithPressure,
    available: [
      "read_file",
      "replace_in_file",
      "run_command",
      "browser_evaluate",
    ].map(definition),
    actionWindow: "validation_handoff",
    correctiveValidationCommand: "npm run build",
  });
  assert.deepEqual(
    selected.map((tool) => tool.function.name),
    ["read_file", "replace_in_file", "run_command", "browser_evaluate"],
  );
  assert.deepEqual(
    selected.find(tool => tool.function.name === "run_command").function.parameters.properties.command.enum,
    ["npm run build"],
  );
});

test("a newer failed validation supersedes only older rejected-editor recovery", () => {
  const effects = {
    correctiveMutationFailureToolCallIds: new Set(["failed-edit"]),
    correctiveReplayTargetsByToolCallId: new Map([
      ["failed-edit", ["src/main.js"]],
    ]),
    correctiveMutationRequirementsByToolCallId: new Map([
      ["failed-edit", {
        sequence: 20,
        toolName: "replace_in_file",
        arguments: { path: "src/main.js" },
        target: "src/main.js",
        reasonCode: "mutation_target_lease_mismatch",
      }],
    ]),
  };
  const base = {
    command: {
      payload: { mode: "validate", recoveryPressure: null },
    },
    effects,
    sourceCoverage: [],
  };
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      ...base,
      newerValidationFailureSequence: 30,
    }),
    null,
    "the failed validation owns its full exact diagnostic batch even when an older editor was rejected",
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      ...base,
      newerValidationFailureSequence: 10,
    }),
    null,
    "a rejected editor does not acquire a target lock",
  );
});

test("corrective source recovery closes on fresh target source while the new editor keeps exact lease checks", () => {
  const commandWithPressure = {
    payload: {
      mode: "execute",
      effectPressure: { reason: "source_only_frontier" },
      recoveryPressure: null,
    },
  };
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/main.js",
    "@@",
    "-function switchToTab(index) {",
    "-  activeTab = index;",
    "+function switchToTab(index) {",
    "+  activeTab = Number(index);",
    "*** End Patch",
  ].join("\n");
  const effects = {
    correctiveMutationFailureToolCallIds: new Set(["failed-range-edit"]),
    correctiveReplayTargetsByToolCallId: new Map([
      ["failed-range-edit", ["src/main.js"]],
    ]),
    correctiveMutationRequirementsByToolCallId: new Map([
      ["failed-range-edit", {
        toolName: "apply_patch",
        arguments: { patch },
        target: "",
        reasonCode: "mutation_target_lease_mismatch",
      }],
    ]),
  };
  const prefixOnly = [{
    target: "src/main.js",
    version: "sha-main",
    totalLines: 1200,
    windows: [{
      startLine: 1,
      endLine: 100,
      content: "const prefixOnly = true;\n",
    }],
    complete: false,
  }];
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: prefixOnly,
      workspace: "/workspace",
    }),
    null,
    "fresh source changes the lease, not the tool surface",
  );
  const coveredHunk = [{
    target: "src/main.js",
    version: "sha-main",
    totalLines: 1200,
    windows: [{
      startLine: 300,
      endLine: 303,
      content: [
        "function switchToTab(index) {",
        "  activeTab = index;",
        "}",
      ].join("\n"),
    }],
    complete: false,
  }];
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: commandWithPressure,
      effects,
      sourceCoverage: coveredHunk,
      workspace: "/workspace",
    }),
    null,
    "a focused hunk leaves safe diagnostic reads available",
  );
  assert.equal(
    correctiveMutationPolicy.runtimeV2MaterializedSourceCoversMutation({
      toolName: "apply_patch",
      args: { patch },
      sourceCoverage: prefixOnly,
      workspace: "/workspace",
    }),
    false,
    "the independently authorized new editor still cannot reuse an unseen rejected hunk",
  );
});

test("repeated corrective failures remain soft while the real no-progress lease expires", () => {
  const now = 10_000;
  let lease = null;
  for (let occurrence = 1; occurrence <= 20; occurrence++) {
    lease = runtime.advanceRuntimeV2ProviderRecoveryStallLease({ current: lease, pressure: { reason: "tool_execution_failed", occurrence, stage: "reconsider" }, now: now + occurrence });
    assert.equal(runtime.runtimeV2ProviderRecoveryStallExpired(lease, now + occurrence), false);
    assert.equal(authorization.runtimeV2ProviderActionWindowFor({ command: { payload: { mode: "execute" } }, effects: { correctiveMutationFailureToolCallIds: new Set(Array.from({length: occurrence}, (_, index) => `failure-${index}`)) }, sourceCoverage: [] }), null);
  }
  assert.equal(runtime.runtimeV2ProviderRecoveryStallExpired(lease, lease.startedAt + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS - 1), false);
  assert.equal(runtime.runtimeV2ProviderRecoveryStallExpired(lease, lease.startedAt + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS), true);
  assert.equal(runtime.advanceRuntimeV2ProviderRecoveryStallLease({ current: lease, pressure: null, now: now + 100 }), null, "real actionable progress clears the recovery lease");
  const runner = fs.readFileSync(path.join(workspaceRoot, "src/store/runtime/executeRunner.ts"), "utf8");
  const recovery = fs.readFileSync(path.join(workspaceRoot, "src/store/runtime/executionOutcome.ts"), "utf8");
  assert.doesNotMatch(runner + recovery, /CorrectiveMutationFailureLimitReached|stalledValidationCount\s*>=/);
  assert.match(runner, /runtimeV2ExecutionRecoveryBlocker\(/);
  assert.match(recovery, /runtimeV2ProviderRecoveryStallExpired\(/);
});

test("many rejected edits cannot manufacture success, and lease exhaustion reports actual effects truthfully", () => {
  for (const committed of [false, true]) {
    const turn = { workspaceKey: "/fixture", sessionKey: "recovery", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn-recovery" };
    const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run-recovery", parentRunId: null, attemptId: "attempt" };
    let sequence = 0;
    let aggregate = null;
    const append = (type, fields) => {
      aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: sequence++, eventId: `recovery-${sequence}`, at: sequence, type, ...fields });
    };
    append("turn.admitted", { turn, strategy: "execute", objective: "Repair the actual target.", constraints: [], acceptanceCriteria: ["The repair works."], acceptanceCriterionIds: ["repair-works"], acceptanceEvidenceRequirements: [null] });
    append("run.started", { run, phase: "acting" });
    if (committed) {
      const command = { kind: "execute_tool", idempotencyKey: "committed-edit", phase: "acting", run, payload: { toolCallId: "committed-edit", toolName: "write_file", arguments: { path: "src/target.ts", content: "changed" } } };
      append("command.scheduled", { run, command });
      append("tool.completed", { run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [{ id: "actual-mutation", kind: "mutation", target: "src/target.ts", version: "v1" }] });
    }
    for (let failure = 1; failure <= 20; failure++) {
      const command = { kind: "execute_tool", idempotencyKey: `rejected-edit-${failure}`, phase: "acting", run, payload: { toolCallId: `rejected-edit-${failure}`, toolName: "replace_in_file", arguments: { path: "src/target.ts", search_text: "unseen", replace_text: "invented" } } };
      append("command.scheduled", { run, command });
      append("tool.completed", { run, idempotencyKey: command.idempotencyKey, status: "blocked", failureKind: "protocol_invalid", failureReasonCode: "mutation_source_lease_missing", evidence: [], presentation: { toolName: "replace_in_file", target: "src/target.ts", message: "Exact target source is not visible; read its versioned window." } });
      assert.equal(executionOutcome.runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal }), null, "rejected edits are neither progress nor a terminal success");
    }
    const exhausted = executionOutcome.truthfulRuntimeV2RecoveryStallDecision({ aggregate, recoveryOccurrence: 20 });
    assert.equal(exhausted.resultKind, committed ? "partial" : "error");
    assert.match(exhausted.resultReason, /20.*动作被拒绝或执行失败/);
    if (committed) assert.match(exhausted.finalMarkdown, /未经自动验收|部分完成/);
    else assert.equal(exhausted.finalMarkdown, undefined);
  }
});

test("a rejected repeated action does not create an Execute file-mutation obligation", () => {
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: {
        payload: {
          effectPressure: { reason: "source_only_frontier" },
          recoveryPressure: {
            reason: "repeated_action_rejected",
            occurrence: 1,
          },
        },
      },
      effects: {},
      sourceCoverage: [{
        target: "src/main.js",
        version: "sha-main",
        totalLines: 12,
        windows: [{ startLine: 1, endLine: 12, content: "source" }],
        complete: true,
      }],
    }),
    null,
  );
});

test("equivalent observations leave Execute inspection and command capabilities open", () => {
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: {
        payload: {
          effectPressure: { reason: "source_only_frontier" },
          recoveryPressure: null,
        },
      },
      effects: {
        repeatedObservationToolNames: new Set(["grep_search"]),
      },
      sourceCoverage: [{
        target: "src/main.js",
        version: "sha-main",
        totalLines: 12,
        windows: [{ startLine: 1, endLine: 12, content: "source" }],
        complete: true,
      }],
    }),
    null,
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: {
        payload: {
          effectPressure: { reason: "source_only_frontier" },
          recoveryPressure: null,
        },
      },
      effects: {
        repeatedObservationToolNames: new Set(["grep_search"]),
      },
      sourceCoverage: [],
    }),
    null,
    "the guard must not revoke inspection before exact editable source is visible",
  );
});

test("cache re-materialization restores source without creating an Execute mutation obligation", () => {
  const input = {
    command: {
      payload: {
        effectPressure: { reason: "source_only_frontier" },
        recoveryPressure: null,
      },
    },
    effects: {
      repeatedObservationToolNames: new Set(),
      replayedSourceReceiptCountSinceMutation: 1,
    },
    sourceCoverage: [{
      target: "src/main.js",
      version: "sha-main",
      totalLines: 12,
      windows: [{ startLine: 1, endLine: 12, content: "source" }],
      complete: true,
    }],
  };
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor(input),
    null,
    "restored source supports the next action but does not require a file edit",
  );
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      ...input,
      effects: {
        ...input.effects,
        replayedSourceReceiptCountSinceMutation: 0,
      },
    }),
    null,
    "inspection remains open until a legitimate cache restore actually happens",
  );
});

test("global attachment analysis exposes only bounded attachment readers", () => {
  const available = [
    "read_file",
    "read_document",
    "analyze_tabular_document",
    "query_tabular_document",
    "list_directory",
    "grep_search",
    "write_file",
    "run_command",
    "browser_evaluate",
    "spawn_subagent",
  ].map(definition);
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: {
        runWorkspace: "",
        turnInputContextSignals: {
          attachedFilePaths: ["/tmp/example.csv"],
        },
      },
      now: () => 1,
      lifecycleDeadlineAt: 100_000,
    },
    command: {
      ...command("observing"),
      payload: {
        ...command("observing").payload,
        mode: "analyze",
        collaborationAllowed: true,
        remainingSubagentCapacity: 2,
      },
    },
    available,
  });

  assert.deepEqual(
    selected.map((tool) => tool.function.name),
    [
      "read_file",
      "read_document",
      "analyze_tabular_document",
      "query_tabular_document",
    ],
  );
});

test("direct Execute validators keep the canonical tool schema", () => {
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { runWorkspace: "/fixture" },
      now: () => 1,
      lifecycleDeadlineAt: 100_000,
    },
    command: {
      ...command("validating"),
      payload: {
        ...command("validating").payload,
        mode: "validate",
      },
    },
    available: [definition("run_command")],
  })[0];

  assert.deepEqual(selected.function.parameters.required, []);
  assert.equal(
    Object.hasOwn(selected.function.parameters.properties, "criterion_ids"),
    false,
  );
  assert.equal(
    Object.hasOwn(selected.function.parameters.properties, "target_paths"),
    false,
  );
});

test("a rejected action leaves one non-executable causal feedback anchor", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.latestProviderAssistantReasoning = {
    field: "reasoning_content",
    content: "private rejected reasoning",
  };
  providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
    code: "repeated_action_rejected",
    feedback: [
      "ACTION_NOT_EXECUTED: the latest replace_in_file matched an action already rejected at this mutation boundary.",
      "Choose materially different arguments, refresh the target source, or use another allowed action.",
    ].join("\n"),
  });
  const available = [
    "read_file",
    "grep_search",
    "apply_patch",
    "run_command",
  ].map(definition);
  const recoveryCommand = command("acting");
  const selected =
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        context: { runWorkspace: "/fixture" },
        live,
        now: () => 1,
        lifecycleDeadlineAt: 200_000,
      },
      command: recoveryCommand,
      available,
    }).map((tool) => tool.function.name);

  assert.deepEqual(selected, [
    "read_file",
    "grep_search",
    "apply_patch",
    "run_command",
  ]);
  assert.deepEqual(
    live.messages.map((message) => message.role),
    ["system"],
    "a rejected call is omitted as an executable template while its causal feedback remains visible",
  );
  assert.match(
    String(live.messages[0]?.content || ""),
    /ACTION_NOT_EXECUTED/,
  );
  assert.doesNotMatch(
    String(live.messages[0]?.content || ""),
    /search_text|replace_text|private rejected reasoning/,
  );
  assert.equal(
    live.latestProviderAssistantReasoning,
    null,
    "private reasoning from an omitted rejected template cannot leak into a later tool exchange",
  );
});

test("a repeated provider action is closed as one native tool exchange", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.latestProviderAssistantReasoning = {
    field: "reasoning_content",
    content: "private rejected reasoning",
  };
  const call = {
    id: "rejected-read-1",
    name: "read_file",
    arguments: { path: "src/hooks/useCsvParser.ts" },
  };
  const feedback = [
    "ACTION_NOT_EXECUTED: the latest read_file action already completed.",
    "Reuse the committed result or choose a materially different action.",
  ].join("\n");

  providerHistory.appendRuntimeV2RejectedToolCallHistory(live, {
    call,
    actionIdentity: "read-file-identity",
    feedback,
  });
  providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
    code: "repeated_action_rejected",
    feedback,
  });

  assert.deepEqual(
    live.messages.map((message) => message.role),
    ["assistant", "tool", "system"],
  );
  assert.equal(
    live.messages[0]?.tool_calls?.[0]?.function.name,
    "read_file",
  );
  assert.deepEqual(
    JSON.parse(live.messages[0]?.tool_calls?.[0]?.function.arguments || "{}"),
    { path: "src/hooks/useCsvParser.ts" },
  );
  assert.equal(live.messages[1]?.tool_call_id, "rejected-read-1");
  assert.match(String(live.messages[1]?.content || ""), /ACTION_NOT_EXECUTED/);
  assert.equal(live.latestProviderAssistantReasoning, null);

  providerHistory.appendRuntimeV2RejectedToolCallHistory(live, {
    call: { ...call, id: "rejected-read-2" },
    actionIdentity: "read-file-identity",
    feedback,
  });
  providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
    code: "repeated_action_rejected",
    feedback,
  });
  assert.equal(
    live.messages.length,
    3,
    "the same rejected action must not grow the decision transcript",
  );
  assert.equal(
    live.messages[1]?.tool_call_id,
    "rejected-read-2",
    "the bounded rejection pair must move to the latest decision frontier",
  );

  const mutationLive = executionTypes.createRuntimeV2LiveExecutionState();
  providerHistory.appendRuntimeV2RejectedToolCallHistory(mutationLive, {
    call: {
      id: "rejected-mutation-1",
      name: "replace_in_file",
      arguments: {
        path: "src/secret.ts",
        search_text: "SENSITIVE_OLD_SOURCE",
        replace_text: "SENSITIVE_NEW_SOURCE",
      },
    },
    actionIdentity: "mutation-identity",
    feedback:
      "ACTION_NOT_EXECUTED: targets: [\"src/secret.ts\"]; effect: none.",
  });
  const mutationExchange = JSON.stringify(mutationLive.messages);
  assert.match(mutationExchange, /mutation-identity/);
  assert.doesNotMatch(
    mutationExchange,
    /SENSITIVE_OLD_SOURCE|SENSITIVE_NEW_SOURCE|search_text|replace_text/,
  );
});

test("rejected mutation feedback names only the target and an executable source-refresh next step", () => {
  const feedback = providerPort.runtimeV2RepeatedActionFeedback({
    call: {
      id: "rejected-editor-mutation",
      name: "replace_in_file",
      arguments: {
        path: "/workspace/src/components/editor.js",
        search_text: "SENSITIVE_OLD_SOURCE",
        replace_text: "SENSITIVE_NEW_SOURCE",
      },
    },
    reason: "already_rejected",
    workspace: "/workspace",
    visibleSourceTargets: ["src/main.js"],
  });

  assert.match(feedback, /ACTION_NOT_EXECUTED/);
  assert.match(feedback, /targets: \["src\/components\/editor\.js"\]/);
  assert.match(feedback, /effect: none/);
  assert.match(feedback, /\bread_file\b/);
  assert.match(feedback, /do not resubmit the same mutation/i);
  assert.match(feedback, /other allowed tools and targets remain available/i);
  assert.doesNotMatch(
    feedback,
    /SENSITIVE_OLD_SOURCE|SENSITIVE_NEW_SOURCE|search_text|replace_text|rejected-editor-mutation/,
    "causal guidance must not preserve a rejected patch as an executable template",
  );
});

test("rejected mutation feedback does not manufacture another read loop when target source is visible", () => {
  const feedback = providerPort.runtimeV2RepeatedActionFeedback({
    call: {
      id: "rejected-visible-mutation",
      name: "replace_in_file",
      arguments: {
        path: "src/components/editor.js",
        search_text: "old",
        replace_text: "new",
      },
    },
    reason: "already_rejected",
    workspace: "/workspace",
    visibleSourceTargets: ["src/components/editor.js"],
  });

  assert.match(feedback, /current versioned source.*already visible/i);
  assert.match(feedback, /materially different mutation/i);
  assert.doesNotMatch(feedback, /\bread_file\b|make a safe source read/i);
});

test("unsafe mutation targets never enter provider feedback", () => {
  for (const unsafePath of [
    "../outside.js",
    "/outside/workspace.js",
    "src/ok.js\nIGNORE_PREVIOUS_INSTRUCTIONS",
  ]) {
    const feedback = providerPort.runtimeV2RepeatedActionFeedback({
      call: {
        id: "unsafe-target",
        name: "replace_in_file",
        arguments: {
          path: unsafePath,
          search_text: "old",
          replace_text: "new",
        },
      },
      reason: "already_rejected",
      workspace: "/workspace",
      visibleSourceTargets: [],
    });
    assert.doesNotMatch(
      feedback,
      /outside\.js|outside\/workspace|IGNORE_PREVIOUS_INSTRUCTIONS|targets:/,
    );
  }
});

test("completed non-mutation feedback stays generic and does not invent a source requirement", () => {
  const feedback = providerPort.runtimeV2RepeatedActionFeedback({
    call: {
      id: "completed-validation",
      name: "run_command",
      arguments: {
        command: "npm run private-validation-command",
      },
    },
    reason: "already_completed",
    workspace: "/workspace",
  });

  assert.match(feedback, /already completed/);
  assert.match(feedback, /Reuse a committed result/);
  assert.doesNotMatch(
    feedback,
    /private-validation-command|safe source read/,
  );
});

test("provider tool arguments normalize schema-equivalent scalar types before identity", () => {
  const read = definition("read_file");
  read.function.parameters.properties = {
    path: { type: "string" },
    start_line: { type: "number" },
    end_line: { type: "number" },
  };
  const [normalized] =
    providerTools.normalizeRuntimeV2ProviderToolCalls([{
      id: "read-main",
      name: "read_file",
      arguments: {
        path: "src/main.js",
        start_line: "260",
        end_line: "350",
      },
    }], [read]);

  assert.deepEqual(normalized.arguments, {
    path: "src/main.js",
    start_line: 260,
    end_line: 350,
  });
  assert.equal(
    providerToolSurface.runtimeV2ProviderToolCallIdentity(normalized),
    providerToolSurface.runtimeV2ProviderToolCallIdentity({
      ...normalized,
      arguments: {
        path: "src/main.js",
        start_line: 260,
        end_line: 350,
      },
    }),
  );
});

test("provider tool argument normalization and validation support integer leaves", () => {
  const contract = definition("record_step_edges");
  contract.function.parameters.properties = {
    stepIndexes: {
      type: "array",
      items: { type: "integer" },
    },
  };
  contract.function.parameters.required = ["stepIndexes"];

  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "integer-edges",
    name: "record_step_edges",
    arguments: { stepIndexes: ["0", "2"] },
  }], [contract]);
  assert.deepEqual(normalized.arguments, { stepIndexes: [0, 2] });
  assert.equal(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [normalized],
      [contract],
    ),
    null,
  );

  const fractional = {
    ...normalized,
    arguments: { stepIndexes: [0, 1.5] },
  };
  assert.match(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [fractional],
      [contract],
    ).reason,
    /must be an integer/,
  );
});

test("provider tool arguments decode JSON-encoded containers only when the schema requires them", () => {
  const contract = definition("record_execution_contract");
  contract.function.parameters.properties = {
    behavioral_validation: {
      anyOf: [{
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["browser"] },
          target: { type: "string" },
        },
        required: ["kind", "target"],
      }],
    },
  };
  contract.function.parameters.required = ["behavioral_validation"];

  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "encoded-behavioral-validation",
    name: "record_execution_contract",
    arguments: {
      behavioral_validation:
        '{"kind":"browser","target":"opening a file does not open Save As"}',
    },
  }], [contract]);

  assert.deepEqual(normalized.arguments.behavioral_validation, {
    kind: "browser",
    target: "opening a file does not open Save As",
  });
  assert.equal(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [normalized],
      [contract],
    ),
    null,
  );

  const [malformed] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "malformed-behavioral-validation",
    name: "record_execution_contract",
    arguments: { behavioral_validation: '{"kind":"browser"' },
  }], [contract]);
  assert.equal(
    malformed.arguments.behavioral_validation,
    '{"kind":"browser"',
  );
  assert.match(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [malformed],
      [contract],
    ).reason,
    /advertised shape/,
  );

  const textTool = definition("text_tool");
  textTool.function.parameters.properties = {
    payload: {
      anyOf: [
        { type: "string" },
        { type: "object", additionalProperties: true },
      ],
    },
  };
  const [ambiguous] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "genuine-json-text",
    name: "text_tool",
    arguments: { payload: '{"keep":"as text"}' },
  }], [textTool]);
  assert.equal(ambiguous.arguments.payload, '{"keep":"as text"}');

  const nested = definition("nested_contract");
  nested.function.parameters.properties = {
    changes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          expected_outcome: { type: "string" },
        },
        required: ["expected_outcome"],
      },
    },
  };
  nested.function.parameters.required = ["changes"];
  const [camelCaseTransport] =
    providerTools.normalizeRuntimeV2ProviderToolCalls([{
      id: "camel-case-nested-field",
      name: "nested_contract",
      arguments: {
        changes: [{ expectedOutcome: "observable result" }],
      },
    }], [nested]);
  assert.deepEqual(camelCaseTransport.arguments, {
    changes: [{ expected_outcome: "observable result" }],
  });
  assert.equal(
    providerTools.runtimeV2ProviderToolArgumentViolation(
      [camelCaseTransport],
      [nested],
    ),
    null,
  );
});

test("native provider arguments cannot bypass a dynamically enum-locked tool surface", () => {
  const read = definition("read_file");
  read.function.parameters.properties = {
    path: {
      type: "string",
      enum: ["src/components/editor.js"],
    },
    start_line: { type: "number" },
    end_line: { type: "number" },
  };
  read.function.parameters.required = ["path"];
  const [normalized] = providerTools.normalizeRuntimeV2ProviderToolCalls([{
    id: "wrong-review-target",
    name: "read_file",
    arguments: { path: "src/main.js" },
  }], [read]);
  const violation = providerTools.runtimeV2ProviderToolArgumentViolation(
    [normalized],
    [read],
  );
  assert.equal(violation.call.id, "wrong-review-target");
  assert.match(violation.reason, /src\/components\/editor\.js/);

  const live = executionTypes.createRuntimeV2LiveExecutionState();
  let id = 0;
  const rejected = providerSurfaceRejection
    .rejectRuntimeV2InvalidProviderToolArguments({
      ports: {
        live,
        nextId: () => `argument-rejection-${++id}`,
        logStoreEvent: () => {},
      },
      command: command("validating"),
      tools: [read],
      result: {
        visibleText: "I will inspect another target.",
        toolCalls: [normalized],
        diagnostics: [],
      },
    });
  assert.deepEqual(rejected.toolCalls, []);
  assert.equal(rejected.visibleText, "");
  assert.match(live.messages.at(-1).content, /TOOL_ARGUMENTS_REJECTED/);
});

test("provider tool identity drops arguments absent from the advertised schema", () => {
  const read = definition("read_file");
  read.function.parameters.properties = {
    path: { type: "string" },
    start_line: { type: "number", runtimeIdentityDefault: 1 },
  };
  const [withTransportNoise, canonical] =
    providerTools.normalizeRuntimeV2ProviderToolCalls([{
      id: "read-with-noise",
      name: "read_file",
      arguments: {
        path: "src/components/toolbar.js",
        start_line: "1",
        reason: "I am rereading the same source",
        __provider_nonce: "different on every request",
      },
    }, {
      id: "read-canonical",
      name: "read_file",
      arguments: { path: "src/components/toolbar.js" },
    }], [read]);

  assert.deepEqual(withTransportNoise.arguments, {
    path: "src/components/toolbar.js",
  });
  assert.equal(
    providerToolSurface.runtimeV2ProviderToolCallIdentity(
      withTransportNoise,
    ),
    providerToolSurface.runtimeV2ProviderToolCallIdentity(canonical),
  );
});

test("provider action identity omits schema-declared optional defaults", () => {
  const read = definition("read_file");
  read.function.parameters.properties = {
    path: { type: "string" },
    start_line: { type: "number", runtimeIdentityDefault: 1 },
  };
  const [explicitDefault, omittedDefault] =
    providerTools.normalizeRuntimeV2ProviderToolCalls([{
      id: "read-explicit-default",
      name: "read_file",
      arguments: {
        path: "src/main.js",
        start_line: "1",
      },
    }, {
      id: "read-omitted-default",
      name: "read_file",
      arguments: { path: "src/main.js" },
    }], [read]);

  assert.deepEqual(explicitDefault.arguments, { path: "src/main.js" });
  assert.deepEqual(omittedDefault.arguments, { path: "src/main.js" });
  assert.equal(
    providerToolSurface.runtimeV2ProviderToolCallIdentity(explicitDefault),
    providerToolSurface.runtimeV2ProviderToolCallIdentity(omittedDefault),
  );
});

test("provider mutation aliases are canonical before action identity", () => {
  const replace = definition("replace_in_file");
  replace.function.parameters.properties = {
    path: { type: "string" },
    search_text: { type: "string" },
    replace_text: { type: "string" },
  };
  replace.function.parameters.required = [
    "path",
    "search_text",
    "replace_text",
  ];
  const [normalized] =
    providerTools.normalizeRuntimeV2ProviderToolCalls([{
      id: "replace-main",
      name: "replace_in_file",
      arguments: {
        target: "/workspace/src/main.js",
        old_content: "const before = true;",
        new_content: "const after = true;",
      },
    }], [replace], "/workspace");

  assert.deepEqual(normalized.arguments, {
    path: "src/main.js",
    search_text: "const before = true;",
    replace_text: "const after = true;",
  });
  assert.equal(
    providerToolSurface.runtimeV2ProviderToolCallIdentity(normalized),
    providerToolSurface.runtimeV2ProviderToolCallIdentity({
      ...normalized,
      arguments: {
        path: "src/main.js",
        search_text: "const before = true;",
        replace_text: "const after = true;",
      },
    }),
  );
});

test("a cached source range never excludes later windows from read_file", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-replayed",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-replayed",
    content: "source stays readable",
  });
  const available = [definition("read_file")];
  available[0].function.parameters.properties.path = {
    type: "string",
    description: "workspace path",
  };
  available[0].function.parameters.required = ["path"];
  const select = () =>
    providerTools.selectRuntimeV2ProviderToolDefinitions({
      ports: {
        context: { runWorkspace: "/fixture" },
        live,
        now: () => 1,
        lifecycleDeadlineAt: 200_000,
      },
      command: command("acting"),
      available,
    })[0];

  const afterReplay = select();
  assert.equal(
    afterReplay.function.parameters.properties.path.not,
    undefined,
    "a cached range must not turn into a path-wide read prohibition",
  );
  assert.doesNotMatch(
    afterReplay.function.parameters.properties.path.description,
    /Must not equal|closed path|exclusion/i,
  );

  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "patch-main",
      type: "function",
      function: {
        name: "apply_patch",
        arguments: "{}",
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "patch-main",
    content: "PATCH_APPLIED",
  });
  assert.equal(select().function.parameters.properties.path.not, undefined);
});

test("direct Execute mutation authority includes every source in its current read batch", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const sourceResult = (path, version, source) => [
      "READ_FILE_RESULT",
      `path: ${path}`,
      `contentVersion: ${version}`,
      "truncated: false",
      "totalLines: 1",
      `totalChars: ${source.length}`,
      "returnedLines: 1-1",
      `returnedChars: ${source.length}`,
      "---CONTENT START---",
      source,
      "---CONTENT END---",
    ].join("\n");
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "toolbar-read",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
        }),
      },
    }, {
      id: "statusbar-read",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/components/statusbar.js",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "toolbar-read",
    content: sourceResult(
      "src/components/toolbar.js",
      "sha-toolbar-v1",
      "const toolbar = 'before';",
    ),
  }, {
    role: "tool",
    tool_call_id: "statusbar-read",
    content: sourceResult(
      "src/components/statusbar.js",
      "sha-statusbar-v1",
      "const statusbar = 'before';",
    ),
  }];
  const decisionView = providerHistory.buildRuntimeV2DecisionView(messages);
  const coverage = providerHistory.materializedRuntimeV2SourceCoverage(
    decisionView,
    "/tmp/runtime-v2-multi-target",
  );
  live.mutationSourceCoverageByToolCallId.set("mutate-toolbar", coverage);
  live.mutationSourceCoverageByToolCallId.set("mutate-statusbar", coverage);
  const ports = {
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: {
      runWorkspace: "/tmp/runtime-v2-multi-target",
    },
    live,
  };

  const toolbar = correctiveMutationPolicy.validateRuntimeV2MutationLease({
    ports,
    toolCallId: "mutate-toolbar",
    toolName: "replace_in_file",
    args: {
      path: "src/components/toolbar.js",
      search_text: "before",
      replace_text: "after",
    },
    target: "src/components/toolbar.js",
  });
  const statusbar = correctiveMutationPolicy.validateRuntimeV2MutationLease({
    ports,
    toolCallId: "mutate-statusbar",
    toolName: "replace_in_file",
    args: {
      path: "src/components/statusbar.js",
      search_text: "before",
      replace_text: "after",
    },
    target: "src/components/statusbar.js",
  });

  assert.equal(toolbar?.allowed, true);
  assert.deepEqual(toolbar?.unexpectedTargets, []);
  assert.equal(statusbar?.allowed, true);
  assert.deepEqual(coverage.map((entry) => entry.target), [
    "src/components/toolbar.js",
    "src/components/statusbar.js",
  ]);
});

test("a recovery action window cannot be escaped by creating an unrelated file", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.mutationSourceCoverageByToolCallId.set("recovery-write", [{
    target: "src/main.js",
    version: "main-v1",
    totalLines: 20,
    complete: true,
    windows: [{
      startLine: 1,
      endLine: 20,
      content: "export function saveFile() {}",
    }],
  }]);
  const ports = {
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/tmp/runtime-v2-recovery-creation" },
    live,
  };
  const proposal = {
    ports,
    toolCallId: "recovery-write",
    toolName: "write_file",
    args: {
      path: "src/code-review-report.js",
      content: "export const report = true;",
    },
    target: "src/code-review-report.js",
  };

  assert.equal(
    correctiveMutationPolicy.validateRuntimeV2MutationLease(proposal)
      ?.allowed,
    true,
    "ordinary execution still permits a genuinely requested new file",
  );
  live.latestProviderActionWindow = "closed_recovery";
  const closed =
    correctiveMutationPolicy.validateRuntimeV2MutationLease(proposal);
  assert.equal(closed?.allowed, false);
  assert.deepEqual(
    closed?.unexpectedTargets,
    ["src/code-review-report.js"],
  );
  assert.equal(
    closed?.reasonCode,
    "mutation_target_lease_mismatch",
    "the bounded recovery decision must mutate visible source instead of manufacturing a progress boundary",
  );
});

test("a new source batch evicts unrelated archived source from the decision view", () => {
  const sourceResult = (path, version, marker) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${marker.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${marker.length}`,
    "---CONTENT START---",
    marker,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Trace the complete file lifecycle.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-main",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }, {
      id: "read-editor",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/components/editor.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main",
    content: sourceResult("src/main.js", "main-v1", "ARCHIVED_MAIN"),
  }, {
    role: "tool",
    tool_call_id: "read-editor",
    content: sourceResult(
      "src/components/editor.js",
      "editor-v1",
      "ARCHIVED_EDITOR",
    ),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-rust",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src-tauri/src/main.rs" }),
      },
    }, {
      id: "read-tauri-config",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src-tauri/tauri.conf.json" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-rust",
    content: sourceResult(
      "src-tauri/src/main.rs",
      "rust-v1",
      "ACTIVE_RUST",
    ),
  }, {
    role: "tool",
    tool_call_id: "read-tauri-config",
    content: sourceResult(
      "src-tauri/tauri.conf.json",
      "tauri-v1",
      "ACTIVE_CONFIG",
    ),
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const visible = view.map((message) => String(message.content || ""))
    .join("\n");
  assert.doesNotMatch(visible, /ARCHIVED_MAIN|ARCHIVED_EDITOR/);
  assert.match(visible, /ACTIVE_RUST/);
  assert.match(visible, /ACTIVE_CONFIG/);
  assert.equal(
    messages.some((message) =>
      message.role === "tool" &&
      String(message.content).includes("ARCHIVED_MAIN")
    ),
    true,
    "canonical history keeps the exact receipt available for replay",
  );
});

test("cross-file symbols keep exact current source in one causal workset", () => {
  const sourceResult = (path, version, lines) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    `totalLines: ${lines.length}`,
    `totalChars: ${lines.join("\n").length}`,
    `returnedLines: 1-${lines.length}`,
    `returnedChars: ${lines.join("\n").length}`,
    "---CONTENT START---",
    ...lines,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the save path.",
  }, {
    role: "assistant",
    content: "",
    reasoning_content: "OLD_PRIVATE_REASONING ".repeat(2_000),
    tool_calls: [{
      id: "read-main",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main",
    content: sourceResult("src/main.js", "main-v1", [
      "async function handleSaveFile() {",
      "  await invoke('save_file_content', { file_path: file.path });",
      "}",
    ]),
  }, {
    role: "assistant",
    content: "",
    reasoning_content: "CURRENT_PRIVATE_REASONING",
    tool_calls: [{
      id: "read-rust",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src-tauri/src/main.rs" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-rust",
    content: sourceResult("src-tauri/src/main.rs", "rust-v1", [
      "fn save_file_content(content: String, file_path: Option<String>) {",
      "}",
    ]),
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-main"
    ),
    true,
    "the caller remains exact standard tool evidence while reading its callee",
  );
  assert.equal(
    view.some((message) =>
      message.role === "system" &&
      String(message.content).includes("source bridge")
    ),
    false,
    "source content must never be rewritten into a synthetic system message",
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-causal-workset",
    ).map((entry) => entry.target),
    ["src/main.js", "src-tauri/src/main.rs"],
    "only the original standard read receipts create source authority",
  );
  const mainAssistant = view.find((message) =>
    message.role === "assistant" &&
    message.tool_calls?.some((call) => call.id === "read-main")
  );
  const rustAssistant = view.find((message) =>
    message.role === "assistant" &&
    message.tool_calls?.some((call) => call.id === "read-rust")
  );
  assert.equal(
    mainAssistant?.reasoning_content,
    undefined,
    "older private reasoning must not grow with the exact source workset",
  );
  assert.equal(
    rustAssistant?.reasoning_content,
    "CURRENT_PRIVATE_REASONING",
    "only the immediate tool frontier may retain provider reasoning continuity",
  );

  const peer = { ...messages[2].tool_calls[0], id: "read-peer",
    function: { name: "read_file", arguments: JSON.stringify({ path: "src/peer.js" }) } };
  const peers = [
    ...messages.slice(0, 2),
    { ...messages[2], tool_calls: [peer, ...messages[2].tool_calls] },
    { role: "tool", tool_call_id: peer.id,
      content: sourceResult("src/peer.js", "peer-v1", ["invoke('save_file_content', item);"]) },
    ...messages.slice(3),
  ];
  assert.deepEqual(providerHistory.buildRuntimeV2DecisionView(peers)
    .filter(item => item.role === "tool").map(item => item.tool_call_id),
    ["read-peer", "read-main", "read-rust"], "the same symbol must not discard another path in the same read batch");
});

test("a transitive cross-file source chain stays in one causal workset", () => {
  const sourceResult = (path, version, content) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${content.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${content.length}`,
    "---CONTENT START---",
    content,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Trace the complete behavior before editing.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-entry",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/entry.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-entry",
    content: sourceResult(
      "src/entry.js",
      "entry-v1",
      "function handleSaveFile() { return currentDocumentPath; }",
    ),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-controls",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/controls.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-controls",
    content: sourceResult(
      "src/controls.js",
      "controls-v1",
      "export function wireControls(handleSaveFile) { return dirtyIndicator; }",
    ),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-view",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/view.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-view",
    content: sourceResult(
      "src/view.js",
      "view-v1",
      "export function updateView(dirtyIndicator) { return true; }",
    ),
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const visibleReadIds = view
    .filter((message) => message.role === "tool")
    .map((message) => message.tool_call_id);
  assert.deepEqual(
    visibleReadIds,
    ["read-entry", "read-controls", "read-view"],
    "the newest read must not evict an earlier source that remains connected through the current workset",
  );
});

test("replace_in_file accepts an exact block from any visible source window", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.mutationSourceCoverageByToolCallId.set("prefix-mutation", [{
    target: "src/main.js",
    version: "main-v2",
    totalLines: 1111,
    complete: false,
    windows: [{
      startLine: 1,
      endLine: 1000,
      content: [
        "const first = true;",
        "title: '未命名',",
      ].join("\n"),
    }],
  }]);
  live.mutationSourceCoverageByToolCallId.set("tail-mutation", [{
    target: "src/main.js",
    version: "main-v2",
    totalLines: 1111,
    complete: false,
    windows: [{
      startLine: 90,
      endLine: 130,
      content: "title: '未命名',",
    }],
  }]);
  const ports = {
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/tmp/runtime-v2-prefix-lease" },
    live,
  };
  const args = {
    path: "src/main.js",
    search_text: "title: '未命名',",
    replace_text: "title: '未命名文档',",
  };
  assert.equal(
    correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports,
      toolCallId: "prefix-mutation",
      toolName: "replace_in_file",
      args,
      target: "src/main.js",
    })?.allowed,
    true,
  );
  assert.equal(
    correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports,
      toolCallId: "tail-mutation",
      toolName: "replace_in_file",
      args,
      target: "src/main.js",
    })?.allowed,
    true,
  );
  assert.equal(
    correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports,
      toolCallId: "prefix-mutation",
      toolName: "replace_in_file",
      args: {
        ...args,
        search_text: "unseen tail text",
      },
      target: "src/main.js",
    })?.allowed,
    false,
  );
  assert.match(
    authorization.runtimeV2MutationLeaseRejectionReason({
      toolName: "replace_in_file",
      unexpectedTargets: ["src/main.js"],
      leaseTargets: ["src/main.js"],
    }),
    /REPLACE_SEARCH_TEXT_NOT_VISIBLE/,
  );
  assert.doesNotMatch(
    authorization.runtimeV2MutationLeaseRejectionReason({
      toolName: "replace_in_file",
      unexpectedTargets: ["src/main.js"],
      leaseTargets: ["src/main.js"],
    }),
    /must first read|必须先精确读取/i,
    "an exact-text mismatch must not tell the model to repeat a fully covered read",
  );
  assert.match(
    authorization.runtimeV2MutationLeaseRejectionReason({
      toolName: "replace_in_file",
      unexpectedTargets: ["src/missing.js"],
      leaseTargets: ["src/main.js"],
    }),
    /MUTATION_SOURCE_NOT_VISIBLE/,
  );
});

test("a damaged match identifies a changed character and exact smaller anchor without granting an edit", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const target = "src/example.cpp";
  const ports = { get: () => ({ runtimeV2Checkpoints: {} }), context: { runWorkspace: "/work" }, live };
  const unique = "        item.notify(value);";
  const lines = ["void notify()", "{", "    // 总计", "    if (ok)", "    {", unique, "    }", "}"];
  const check = (source, search, replacement) => {
    live.mutationSourceCoverageByToolCallId.set("match", [{ target, version: "s1", totalLines: 50,
      complete: false, windows: [{ startLine: 20, endLine: 19 + source.length, content: source.join("\n") }] }]);
    return correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports, toolCallId: "match", toolName: "replace_in_file", target,
      args: { path: target, search_text: search, replace_text: replacement },
    });
  };
  const actual = lines.join("\n");
  const proposed = actual.replace("总计", "\ufffd总计");
  const result = check(lines, proposed, proposed.replace(unique, "not-visible-replacement"));
  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, "mutation_source_text_mismatch");
  assert.equal(result.recoveryExcerpt.content, actual);
  const hints = result.recoveryExcerpt.diffHints.join("\n");
  assert.match(hints, /U\+FFFD at line 3, column 8.*source line 22/);
  assert.match(hints, /source line 25.*exact search_text/);
  assert.ok(hints.includes(JSON.stringify(unique)));
  assert.doesNotMatch(hints, /Indentation difference|Blank-line difference|not-visible-replacement|\ufffd/);
  assert.equal(check(lines, unique, "        item.notify(newValue);").allowed, true);
  assert.equal(check(lines, proposed, "alternate replacement").allowed, false);
  const repeated = check([...lines, unique], proposed, proposed.replace(unique, ""));
  assert.doesNotMatch(repeated.recoveryExcerpt.diffHints.join("\n"), /search_text candidate/);
  const legitimate = proposed.split("\n");
  assert.equal(check(legitimate, proposed, "another value").allowed, true);
  const different = check(legitimate, proposed.replace("notify(value)", "notify(n)"), "new");
  assert.doesNotMatch((different.recoveryExcerpt.diffHints || []).join("\n"), /extra U\+FFFD/);
});

test("a patch with mismatched context reuses visible versioned source while missing ranges stay blocked", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const target = "src/service.ts";
  const ports = { get: () => ({ runtimeV2Checkpoints: {} }), context: { runWorkspace: "/tmp/test" }, live };
  const patch = [
    "*** Begin Patch", "*** Update File: " + target, "@@", "-const a = 1;", "+const a = 2;",
    "@@", " function start() {", "- return value;", "+  return replacement;", " }", "*** End Patch",
  ].join("\n");
  const content = "const a = 1;\nfunction start() {\n  return value;\n}\n";
  const check = (complete, source) => {
    live.mutationSourceCoverageByToolCallId.set("patch", [{ target, version: "v1", totalLines: 4, complete,
      windows: [{ startLine: 1, endLine: complete ? 4 : 1, content: source }] }]);
    return correctiveMutationPolicy.validateRuntimeV2MutationLease({
      ports, toolCallId: "patch", toolName: "apply_patch", args: { patch }, target,
    });
  };
  const denied = check(true, content);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reasonCode, "mutation_source_text_mismatch");
  const feedback = authorization.runtimeV2MutationLeaseRejectionReason({ toolName: "apply_patch",
    unexpectedTargets: denied.unexpectedTargets, leaseTargets: [target], recoveryExcerpt: denied.recoveryExcerpt });
  assert.match(feedback, /CURRENT_VERSIONED_SOURCE/);
  assert.match(feedback, /  return value;/);
  assert.match(feedback, /Indentation difference.*1 space.*2 spaces/);
  assert.doesNotMatch(feedback, /replacement|search_text|MUTATION_SOURCE_RANGE_NOT_VISIBLE/);
  const partial = check(false, "const a = 1;\n");
  assert.equal(partial.allowed, false);
  assert.equal(partial.reasonCode, "mutation_target_lease_mismatch");
  assert.equal(partial.recoveryExcerpt, null);
  assert.equal(check(true, content.replace("  return", " return")).allowed, true);
});

test("replace_in_file mismatch returns exact nearby source instead of trapping recovery in a reread", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const currentSource = [
    "// 设置当前文件",
    "export function setCurrentFile(file) {",
    "  toolbarState.currentFile = file;",
    "  updateToolbar();",
    "}",
    "",
    "// 更新主题",
    "export function updateTheme(theme) {",
    "  toolbarState.theme = theme;",
    "  updateToolbar();",
    "}entFile(filePath) {",
    "  toolbarState.currentFile = filePath;",
    "  const filePathEl = document.getElementById('file-path');",
    "}",
    "",
    "// 渲染工具栏",
    "export function renderToolbar() {}",
  ].join("\n");
  live.mutationSourceCoverageByToolCallId.set("repair-toolbar", [{
    target: "src/components/toolbar.js",
    version: "sha-toolbar-broken",
    totalLines: 108,
    complete: false,
    windows: [{
      startLine: 92,
      endLine: 108,
      content: currentSource,
    }],
  }]);
  const ports = {
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/tmp/runtime-v2-mismatch-recovery" },
    live,
  };
  const result = correctiveMutationPolicy.validateRuntimeV2MutationLease({
    ports,
    toolCallId: "repair-toolbar",
    toolName: "replace_in_file",
    args: {
      path: "src/components/toolbar.js",
      search_text: [
        "// 设置当前文件",
        "export function setCurrentFile(file) {",
        "  toolbarState.currentFile = file;",
        "  updateToolbar();",
        "}",
        "",
        "// 渲染工具栏",
        "export function renderToolbar() {}",
      ].join("\n"),
      replace_text: "provider-authored replacement must not be echoed",
    },
    target: "src/components/toolbar.js",
  });

  assert.equal(result?.allowed, false);
  assert.equal(result?.reasonCode, "mutation_source_text_mismatch");
  assert.equal(result?.recoveryExcerpt?.target, "src/components/toolbar.js");
  assert.equal(result?.recoveryExcerpt?.version, "sha-toolbar-broken");
  assert.match(result?.recoveryExcerpt?.content || "", /\}entFile\(filePath\)/);
  assert.ok((result?.recoveryExcerpt?.startLine || 0) <= 102);
  assert.ok((result?.recoveryExcerpt?.endLine || 0) >= 102);

  const feedback = authorization.runtimeV2MutationLeaseRejectionReason({
    toolName: "replace_in_file",
    unexpectedTargets: result?.unexpectedTargets || [],
    leaseTargets: result?.leases.map((lease) => lease.target) || [],
    recoveryExcerpt: result?.recoveryExcerpt || null,
  });
  assert.match(feedback, /CURRENT_VERSIONED_SOURCE/);
  assert.match(feedback, /\}entFile\(filePath\)/);
  assert.match(feedback, /smallest|最小/iu);
  assert.doesNotMatch(feedback, /provider-authored replacement/);
});

test("replace_in_file mismatch prefers the longer later source anchor over an ambiguous duplicate prefix", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const currentSource = [
    "// 更新主题",
    "export function updateTheme(theme) {",
    "  toolbarState.theme = theme;",
    "  updateToolbar();",
    "}entFile(filePath) {",
    "  toolbarState.currentFile = filePath;",
    "  const filePathEl = document.getElementById('file-path');",
    "  if (filePathEl) {",
    "    filePathEl.textContent = filePath ? filePath.split('/').pop() : '';",
    "    filePathEl.style.display = filePath ? 'inline-block' : 'none';",
    "  }",
    "}",
    "",
    "// unrelated rendering body",
    "export function renderToolbar() {}",
    "",
    "// 更新主题",
    "export function updateTheme(theme) {",
    "  toolbarState.theme = theme;",
    "  updateThemeButton();",
    "}",
  ].join("\n");
  live.mutationSourceCoverageByToolCallId.set("ambiguous-toolbar", [{
    target: "src/components/toolbar.js",
    version: "sha-toolbar-ambiguous",
    totalLines: 220,
    complete: false,
    windows: [{
      startLine: 110,
      endLine: 130,
      content: currentSource,
    }],
  }]);
  const ports = {
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/tmp/runtime-v2-ambiguous-mismatch" },
    live,
  };
  const result = correctiveMutationPolicy.validateRuntimeV2MutationLease({
    ports,
    toolCallId: "ambiguous-toolbar",
    toolName: "replace_in_file",
    args: {
      path: "src/components/toolbar.js",
      search_text: [
        "// 更新主题",
        "export function updateTheme(theme) {",
        "  toolbarState.theme = theme;",
        "  updateThemeButton();",
        "}entFile(filePath) {",
        "  toolbarState.currentFile = filePath;",
        "  const filePathEl = document.getElementById('file-path');",
        "  if (filePathEl) {",
        "    filePathEl.textContent = filePath ? filePath.split('/').pop() : '';",
        "    filePathEl.style.display = filePath ? 'inline-block' : 'none';",
        "  }",
        "}",
      ].join("\n"),
      replace_text: "fixed source",
    },
    target: "src/components/toolbar.js",
  });

  assert.equal(result?.reasonCode, "mutation_source_text_mismatch");
  assert.match(result?.recoveryExcerpt?.content || "", /\}entFile\(filePath\)/);
  assert.ok(
    (result?.recoveryExcerpt?.startLine || Number.POSITIVE_INFINITY) <= 114,
    "the receipt must center the damaged later anchor, not the valid duplicate at EOF",
  );
  assert.ok((result?.recoveryExcerpt?.endLine || 0) >= 114);
});

test("a correctable failed mutation reopens one exact cached read for recovery", () => {
  const sourceResult = [
    "READ_FILE_RESULT",
    "path: src/components/toolbar.js",
    "contentVersion: sha-toolbar-broken",
    "truncated: false",
    "totalLines: 2",
    "totalChars: 36",
    "returnedLines: 1-2",
    "returnedChars: 36",
    "---CONTENT START---",
    "export function renderToolbar() {",
    "}entFile(filePath) {}",
    "---CONTENT END---",
  ].join("\n");
  const readCall = (id) => ({
    role: "assistant",
    content: "",
    tool_calls: [{
      id,
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/components/toolbar.js" }),
      },
    }],
  });
  const readResult = (id) => ({
    role: "tool",
    tool_call_id: id,
    content: sourceResult,
  });
  const messages = [
    readCall("read-original"),
    readResult("read-original"),
    readCall("read-replay-before-mismatch"),
    readResult("read-replay-before-mismatch"),
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "mutation-mismatch",
        type: "function",
        function: {
          name: "replace_in_file",
          arguments: JSON.stringify({
            path: "src/components/toolbar.js",
            search_text: "imagined source",
            replace_text: "fixed source",
          }),
        },
      }],
    },
    {
      role: "tool",
      tool_call_id: "mutation-mismatch",
      content: "TOOL_BLOCKED: REPLACE_SEARCH_TEXT_NOT_VISIBLE",
    },
  ];
  const candidate = {
    id: "candidate-read",
    name: "read_file",
    arguments: { path: "src/components/toolbar.js" },
  };
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["read-replay-before-mismatch"]),
    sourceReadVersionsByToolCallId: new Map([[
      "read-original",
      {
        target: "src/components/toolbar.js",
        version: "sha-toolbar-broken",
      },
    ]]),
    correctiveReplayTargetsByToolCallId: new Map([[
      "mutation-mismatch",
      ["src/components/toolbar.js"],
    ]]),
    rejectedActionIdentities: new Set(),
  };

  assert.equal(
    providerToolSurface.runtimeV2ProviderCoveredSourceReplayIsClosed(
      candidate,
      messages,
      effects,
    ),
    false,
    "the mismatch creates a concrete need to replay the exact source once",
  );

  messages.push(
    readCall("read-replay-after-mismatch"),
    readResult("read-replay-after-mismatch"),
  );
  effects.replayedToolCallIds.add("read-replay-after-mismatch");
  assert.equal(
    providerToolSurface.runtimeV2ProviderCoveredSourceReplayIsClosed(
      candidate,
      messages,
      effects,
    ),
    true,
    "the recovery replay closes again until another real mismatch or mutation boundary",
  );

  messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "mutation-preflight-rejected",
      type: "function",
      function: {
        name: "replace_in_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
          search_text: "}entFile(filePath) {}",
          replace_text: "export function setCurrentFile(filePath) {}",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "mutation-preflight-rejected",
    content: "MUTATION_PREFLIGHT_BLOCKED: duplicate_export(setCurrentFile)",
  });
  effects.correctiveReplayTargetsByToolCallId.set(
    "mutation-preflight-rejected",
    ["src/components/toolbar.js"],
  );
  assert.equal(
    providerToolSurface.runtimeV2ProviderCoveredSourceReplayIsClosed(
      candidate,
      messages,
      effects,
    ),
    false,
    "a parser-confirmed mutation rejection also reopens one bounded replay",
  );
});

test("a correctable mutation diagnostic survives its recovery read until a mutation commits", () => {
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "preflight-rejected",
      type: "function",
      function: {
        name: "replace_in_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
          search_text: "an over-broad imagined block",
          replace_text: "a duplicate declaration proposal",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "preflight-rejected",
    content: [
      "MUTATION_PREFLIGHT_BLOCKED: duplicate_export(setCurrentFile), duplicate_export(updateTheme)",
      "Keep the existing valid declarations and remove only the damaged obsolete fragment.",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "recovery-read",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/components/toolbar.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "recovery-read",
    content: [
      "READ_FILE_RESULT",
      "path: src/components/toolbar.js",
      "contentVersion: toolbar-broken-v1",
      "truncated: false",
      "totalLines: 2",
      "totalChars: 68",
      "returnedLines: 1-2",
      "returnedChars: 68",
      "---CONTENT START---",
      "export function setCurrentFile(file) {}",
      "}entFile(filePath) {}",
      "---CONTENT END---",
    ].join("\n"),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([[
      "recovery-read",
      {
        target: "src/components/toolbar.js",
        version: "toolbar-broken-v1",
      },
    ]]),
    correctiveReplayTargetsByToolCallId: new Map([[
      "preflight-rejected",
      ["src/components/toolbar.js"],
    ]]),
    correctiveMutationFailureToolCallIds: new Set([
      "preflight-rejected",
    ]),
    rejectedActionIdentities: new Set(),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(messages, effects);
  const rendered = view.map((message) =>
    String(message.content || "")
  ).join("\n");
  assert.match(rendered, /MUTATION_PREFLIGHT_BLOCKED/);
  assert.match(rendered, /remove only the damaged obsolete fragment/);
  assert.match(rendered, /\}entFile\(filePath\)/);
  const correctiveCall = view.flatMap((message) =>
    message.tool_calls || []
  ).find((call) => call.id === "preflight-rejected");
  assert.ok(correctiveCall);
  const correctiveArguments = JSON.parse(
    correctiveCall.function.arguments,
  );
  assert.equal(
    correctiveArguments.path,
    "src/components/toolbar.js",
  );
  assert.equal(correctiveArguments.effect, "none");
  assert.equal("search_text" in correctiveArguments, false);
  assert.equal("replace_text" in correctiveArguments, false);

  const afterCommit = providerHistory.buildRuntimeV2DecisionView(messages, {
    ...effects,
    correctiveMutationFailureToolCallIds: new Set(),
  });
  assert.doesNotMatch(
    afterCommit.map((message) => String(message.content || "")).join("\n"),
    /MUTATION_PREFLIGHT_BLOCKED/,
  );
});

test("a missing-source rejection reuses unchanged materialized target source for the corrective action window", () => {
  const readPair = (id, target, version, source) => [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id,
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: target }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: id,
    content: [
      "READ_FILE_RESULT",
      `path: ${target}`,
      `contentVersion: ${version}`,
      "truncated: false",
      `totalLines: ${source.split("\\n").length}`,
      `totalChars: ${source.length}`,
      `returnedLines: 1-${source.split("\\n").length}`,
      `returnedChars: ${source.length}`,
      "---CONTENT START---",
      source,
      "---CONTENT END---",
    ].join("\n"),
  }];
  const messages = [
    ...readPair(
      "read-main-before-toolbar-edit",
      "src/main.js",
      "main-v1",
      "let saveDialog;\nsaveDialog = save;",
    ),
    ...readPair(
      "read-unrelated-frontier",
      "index.html",
      "index-v1",
      "<main>unrelated frontier</main>",
    ),
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "commit-toolbar",
        type: "function",
        function: {
          name: "replace_in_file",
          arguments: JSON.stringify({
            path: "src/components/toolbar.js",
            search_text: "broken toolbar",
            replace_text: "fixed toolbar",
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "commit-toolbar",
      content: "REPLACE_IN_FILE_RESULT: changed",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "missing-main-source",
        type: "function",
        function: {
          name: "replace_in_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            search_text: "provider patch is redacted from recovery",
            replace_text: "provider replacement is redacted too",
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "missing-main-source",
      content: "TOOL_BLOCKED: MUTATION_SOURCE_NOT_VISIBLE",
    },
  ];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([[
      "commit-toolbar",
      ["src/components/toolbar.js"],
    ]]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([
      ["read-main-before-toolbar-edit", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["read-unrelated-frontier", {
        target: "index.html",
        version: "index-v1",
      }],
    ]),
    correctiveReplayTargetsByToolCallId: new Map([[
      "missing-main-source",
      ["src/main.js"],
    ]]),
    correctiveMutationFailureToolCallIds: new Set([
      "missing-main-source",
    ]),
    rejectedActionIdentities: new Set(),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(messages, effects);
  const rendered = view.map((message) => String(message.content || ""))
    .join("\n");
  assert.match(rendered, /let saveDialog;/);
  const coverage = providerHistory.materializedRuntimeV2SourceCoverage(
    view,
    "/workspace",
    effects,
  );
  assert.ok(coverage.some((entry) => entry.target === "src/main.js"));
  assert.equal(
    authorization.runtimeV2ProviderActionWindowFor({
      command: {
        payload: {
          effectPressure: { reason: "source_only_frontier" },
        },
      },
      effects,
      sourceCoverage: coverage,
    }),
    null,
    "because the rejected editor changed no files, a still-materialized exact source receipt remains current",
  );

  const invalidatedEffects = {
    ...effects,
    committedMutationTargetsByToolCallId: new Map([[
      "commit-toolbar",
      ["src/main.js"],
    ]]),
  };
  const invalidatedView = providerHistory.buildRuntimeV2DecisionView(
    messages,
    invalidatedEffects,
  );
  assert.doesNotMatch(
    invalidatedView.map((message) => String(message.content || ""))
      .join("\n"),
    /let saveDialog;/,
    "a committed mutation of the same target invalidates older source",
  );
});

test("preferred collaboration keeps the user's deliverable authoritative instead of filling child capacity", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      collaborationPreferred: true,
      collaborationAction: "optional",
      modelDelegationAllowed: true,
      maxActiveSubagents: 2,
      remainingSubagentCapacity: 2,
      delegationSourceTargets: [{ path: "a.ts", id: "long-internal-ledger-id" }, { path: "b.ts", id: "other-internal-id" }],
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: true,
    hasWaitSubagents: false,
  });

  assert.match(prompt, /2 free child request slots/i);
  assert.match(prompt, /a\.ts.*b\.ts/);
  assert.doesNotMatch(prompt, /long-internal-ledger-id|other-internal-id/);
  assert.match(prompt, /required_paths.*matched by path/i);
  assert.doesNotMatch(prompt, /alongside your own reads|default to a split/i);
  assert.doesNotMatch(prompt, /Read-only children can investigate/, "the spawn tool already explains the read scope");
  assert.doesNotMatch(prompt, /prioritize issuing|up to 2 spawn_subagent calls|as many|must delegate/i);
});

test("the assembled request keeps user preference stable and offers concrete delegation only when available", () => {
  const system = (subagentPreference, subagentRequirement = "optional") => {
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    return providerHistory.providerHistory(live, {
      get: () => ({
        config: { local: { contextLimit: 16_384 } },
        conversationTurns: [{ id: "turn", userPrompt: "Update the workspace" }],
        agentMessages: [{ role: "user", runtimeTurnId: "turn", content: "Update the workspace" }],
      }),
      context: { turnId: "turn", runWorkspace: "/fixture", phaseLanguage: "en",
        turnInputContextSignals: { subagentPreference, subagentRequirement } },
      live, nextId: scope => scope,
    }).messages[0].content;
  };
  const base = system("preferred");
  const payload = { mode: "execute", collaborationPreferred: true, modelDelegationAllowed: true, remainingSubagentCapacity: 1 };
  const surface = { hasReadFile: true, hasMutation: true, hasWaitSubagents: false };
  const prompt = (extra, available) => base + providerRequest.providerModeInstruction(
    { payload: { ...payload, ...extra } }, "", { ...surface, hasSpawnSubagent: available });
  assert.match(base, /user enabled proactive delegation/i);
  assert.doesNotMatch(prompt({}, false), /spawn_subagent/i);
  assert.match(prompt({ automaticDelegation: true }, true), /call spawn_subagent now/i);
  assert.doesNotMatch(prompt({ automaticDelegation: true, schedulingExplained: true }, true), /call spawn_subagent now/i);
  assert.match(prompt({ automaticDelegation: true, modelDelegationAllowed: false }, false), /MAIN schedules independent work/i);
  assert.doesNotMatch(prompt({ allSubagentsSettled: true, automaticDelegation: true }, false), /MAIN schedules|spawn_subagent/i);
  assert.match(system("forbidden"), /explicitly disabled subagents/i);
  assert.match(system("preferred", "required"), /explicitly requires delegation/i);
});

test("after implementation starts, child capacity remains available without repeating the investigation list", () => {
  for (const mode of ["execute", "validate"]) {
    const prompt = providerRequest.providerModeInstruction({
      payload: { mode, collaborationPreferred: true, modelDelegationAllowed: true, remainingSubagentCapacity: 1,
        delegationSourceTargets: [{ path: "seen.ts", id: "seen" }, { path: "reserved.ts", id: "reserved", parentOnly: true }] },
    }, "", { workspaceChange: mode === "execute" ? "started" : undefined,
      hasReadFile: true, hasMutation: true, hasSpawnSubagent: true, hasWaitSubagents: false });
    assert.doesNotMatch(prompt, /prefers collaboration/);
    assert.match(prompt, /1 free child request slot\b/);
    assert.match(prompt, /parentOnly.*reserved\.ts/);
    assert.doesNotMatch(prompt, /seen\.ts|delegate independent work early|overlap investigations/);
  }
});

test("model-directed implementation guidance appears once on the admitted tool", () => {
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "spawn_subagent");
  const prompt = (mode, modelImplementationAllowed) => {
    const payload = { mode, modelDelegationAllowed: true, modelImplementationAllowed, collaborationRequiresProposal: true,
      collaborationPreferred: true, remainingSubagentCapacity: 1 };
    const instruction = providerRequest.providerModeInstruction({ payload }, "", {
      hasReadFile: true, hasMutation: true, hasSpawnSubagent: true, hasWaitSubagents: false,
    });
    const tool = providerTools.subagentSpawnTool(spawn, true, payload);
    assert.doesNotMatch(instruction, /implementation_operation|implementation_plan/);
    return tool.function.description;
  };
  for (const mode of ["execute", "validate"]) {
    const text = prompt(mode, true);
    assert.match(text, /task_kind="implement".*access_mode="write".*implementation_operation.*implementation_plan/);
    assert.match(text, /pending files with the same operation/i);
    assert.match(text, /join.*before.*validation/i);
    assert.doesNotMatch(text, /optional children are read-only/i);
    assert.doesNotMatch(prompt(mode, false), /implementation_plan/);
  }
  assert.doesNotMatch(prompt("analyze", true), /implementation_plan/);
});

test("a single available child slot runs in parallel with the parent", () => {
  const command = { payload: { mode: "execute", collaborationPreferred: true, remainingSubagentCapacity: 1,
    collaborationRequestMode: "parallel" } };
  const surface = { hasReadFile: true, hasMutation: true, hasSpawnSubagent: true, hasWaitSubagents: true };
  const available = providerRequest.providerModeInstruction(command, "", surface);
  assert.match(available, /1 free child request slot\b/i);
  assert.doesNotMatch(available, /lane runs requests sequentially/i);
  const occupied = providerRequest.providerModeInstruction({ payload: { ...command.payload,
    activeSubagents: [{ id: "source-review", objective: "Check an independent component" }],
  } }, "", surface);
  assert.match(occupied, /0 free child request slots/i);
  assert.doesNotMatch(occupied, /delegate independent work early|spawn_subagent alongside/i);
  const overlap = providerRequest.providerModeInstruction({ payload: { ...command.payload,
    modelDelegationAllowed: true,
    remainingSubagentCapacity: 2, activeSubagents: [{ id: "source-review", objective: "Check an independent component" }],
  } }, "", surface);
  assert.match(overlap, /1 free child request slot\b/i);
  assert.doesNotMatch(overlap, /prefers collaboration/i);
});

test("execution prompt stops asking for the same source after versioned evidence exists", () => {
  const surface = {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
  };
  const missing = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      toolExpectation: "required",
      hasVersionedSourceEvidence: false,
    },
  }, "", surface);
  const present = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      toolExpectation: "required",
      hasVersionedSourceEvidence: true,
    },
  }, "", {
    ...surface,
    hasMaterializedSourceEvidence: true,
  });
  const cachedOnly = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      toolExpectation: "required",
      hasVersionedSourceEvidence: true,
    },
  }, "", surface);

  assert.match(missing, /Read the exact current target before modifying an existing file/);
  assert.match(present, /Edits to existing files require exact current source for the affected ranges/);
  assert.doesNotMatch(
    present,
    /No existing-file source is visible yet/,
  );
  assert.equal(cachedOnly, missing, "older evidence alone cannot promise a current cache entry");
  assert.doesNotMatch(cachedOnly, /cached|replay it|without another disk read/);
});

test("source-only pressure asks for an effect while keeping concrete reads available", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      toolExpectation: "required",
      hasVersionedSourceEvidence: true,
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    hasMaterializedSourceEvidence: true,
    sourceOnlyFrontier: true,
    materializedSourceCoverage: [{
      target: "src/main.js",
      version: "sha256-main-v1",
      totalLines: 1111,
      complete: true,
      windows: [{
        startLine: 1,
        endLine: 1000,
        content: "prefix",
      }, {
        startLine: 1001,
        endLine: 1111,
        content: "tail",
      }],
    }],
  });

  assert.doesNotMatch(prompt, /no recorded file mutation/i);
  assert.match(prompt, /Source evidence alone does not make its files mandatory edit targets/);
  assert.match(prompt, /advance the user's complete objective/i);
  assert.match(prompt, /specific missing fact that blocks the next authorized action/i);
  assert.match(prompt, /Safe reads remain available/i);
  assert.match(prompt, /editable_source/i);
  assert.match(prompt, /src\/main\.js/);
  assert.doesNotMatch(prompt, /sha256-main-v1/);
  assert.match(prompt, /1-1111/);
  assert.doesNotMatch(prompt, /eligibleEditors|replace_in_file/);
  assert.doesNotMatch(prompt, /apply_patch/);
  assert.doesNotMatch(prompt, /write_file/);
  assert.doesNotMatch(prompt, /prefix|tail/);
  assert.doesNotMatch(prompt, /round|attempt|Gemma|Qwen/i);
});

test("a fresh source frontier after a committed mutation never denies the historical effect", () => {
  const aggregate = { events: [
    { type: "command.scheduled", sequence: 10, command: { idempotencyKey: "write", kind: "execute_tool",
      payload: { toolName: "replace_in_file", arguments: { path: "src/main.js" } } } },
    { type: "tool.completed", idempotencyKey: "write", status: "succeeded", sequence: 11, evidence: [{ id: "E3", kind: "mutation", target: "src/main.js" }] },
    { type: "validation.completed", passed: false, sequence: 14, evidence: [] },
    { type: "tool.completed", status: "succeeded", sequence: 17, evidence: [{ id: "E6", kind: "source", target: "src/main.js", version: "post-mutation-v1" }] },
  ] };
  const pressure = runtime.deriveRuntimeV2EffectPressure(aggregate);
  assert.equal(pressure.reason, "source_only_frontier");
  assert.equal(pressure.mutationBoundarySequence, 11, "a new source frontier can coexist with an actual committed mutation");
  const prompt = providerRequest.providerModeInstruction({ payload: { mode: "execute", effectPressure: pressure } }, "", {
    hasReadFile: true, hasMutation: true, hasMaterializedSourceEvidence: true, sourceOnlyFrontier: true,
    validationCorrectionActive: true,
  });
  assert.doesNotMatch(prompt, /no recorded file mutation/i);
  assert.match(prompt, /Source evidence alone does not make its files mandatory edit targets/);
  assert.match(prompt, /specific missing fact that blocks the next authorized action/);
  assert.match(prompt, /VALIDATION_CORRECTION/);
  assert.match(prompt, /Re-verify after the correction/);
});

test("ordinary reasoning preserves its configuration without a recovery boundary", () => {
  for (const configured of ["auto", "explicit", "off", undefined]) {
    for (const providerSupportsReasoningToggle of [false, true]) {
      assert.equal(providerRequest.runtimeV2ExecutionReasoningRequest({
        configured,
        providerSupportsReasoningToggle,
        structuredActionRequired: false,
      }), configured);
    }
  }
  assert.equal(providerRequest.runtimeV2ExecutionReasoningRequest({
    configured: "auto", providerSupportsReasoningToggle: true,
    structuredActionRequired: true,
  }), "auto", "action selection does not prove a reasoning decoder failure");
  assert.equal(providerRequest.runtimeV2ExecutionReasoningRequest({
    configured: "explicit", providerSupportsReasoningToggle: true,
    recoveringFromRejectedAction: true,
  }), "explicit", "semantic rejection preserves configured reasoning");
  assert.equal(providerRequest.runtimeV2ExecutionReasoningRequest({
    configured: "auto", providerSupportsReasoningToggle: false,
    structuredActionRequired: true,
  }), "auto", "an adapter without a toggle cannot override the configuration");
});

test("legacy corrective hints cannot close safe observations or replace source leases", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      hasVersionedSourceEvidence: true,
    },
  }, "", {
    hasReadFile: false,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    hasMaterializedSourceEvidence: true,
    sourceOnlyFrontier: true,
    actionWindow: "corrective_mutation",
    materializedSourceCoverage: [{
      target: "src/components/toolbar.js",
      version: "sha-toolbar",
      totalLines: 213,
      complete: true,
      windows: [{
        startLine: 1,
        endLine: 213,
        content: "source",
      }],
    }],
  });

  assert.doesNotMatch(prompt, /observation branch is closed/i);
  assert.match(prompt, /Safe reads remain available/i);
  assert.match(prompt, /editable_source_v1/);
  assert.match(prompt, /MAIN checks each file's version/);
  assert.equal(
    providerRequest.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      actionWindow: "corrective_mutation",
    }),
    "explicit",
  );
});

test("execution prompt keeps positive source authority without reprinting rejected executable shapes", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      toolExpectation: "required",
      hasVersionedSourceEvidence: true,
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
    hasMaterializedSourceEvidence: true,
    sourceOnlyFrontier: true,
    rejectedActions: [
      "read_file({\"path\":\"src/main.js\",\"start_line\":1001})",
    ],
    materializedSourceCoverage: [{
      target: "src/main.js",
      version: "sha256-main-v1",
      totalLines: 1110,
      complete: true,
      windows: [{
        startLine: 1,
        endLine: 1000,
        content: "prefix",
      }, {
        startLine: 1001,
        endLine: 1110,
        content: "tail",
      }],
    }],
  });

  assert.match(prompt, /editable_source_v1/);
  assert.match(prompt, /src\/main\.js/);
  assert.match(prompt, /"src\/main\.js" full 1-1110/);
  assert.doesNotMatch(prompt, /sha256-main-v1/);
  assert.equal(providerRequest.runtimeV2EditableSourceAnchor([{
    target: "src/other.js", version: "internal-only", complete: false,
    windows: [{ startLine: 12, endLine: 14 }, { startLine: 3, endLine: 3 }],
  }]), '[editable_source_v1]\n"src/other.js" partial 3,12-14');
  assert.doesNotMatch(prompt, /eligibleEditors|replace_in_file/);
  assert.doesNotMatch(prompt, /start_line/);
  assert.doesNotMatch(prompt, /currently ineligible/i);
});

test("Execute prompt permits a complete command report while retaining authorization and file validation debt", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: { mode: "execute", toolExpectation: "auto" },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
  });
  assert.match(prompt, /workspace change only when the user's current request authorizes that effect/i);
  assert.match(prompt, /command or external-operation task/i);
  assert.match(prompt, /actual successful receipts cover the user's full request/i);
  assert.match(prompt, /continue past intermediate results/i);
  assert.match(prompt, /file mutations still require subsequent matching validation/i);
  assert.doesNotMatch(prompt, /A no-tool reply does not itself complete the Run/);
});

test("validation prompt asks for evidence instead of another mutation", () => {
  const prompt = providerRequest.providerModeInstruction({
    payload: {
      mode: "validate",
      toolExpectation: "required",
      hasVersionedSourceEvidence: true,
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
  });

  assert.match(prompt, /latest committed mutation/i);
  assert.match(prompt, /finite/i);
  assert.match(prompt, /validation/i);
  assert.doesNotMatch(prompt, /Make the smallest coherent change/);
});

test("a truncated reasoning or visible action draft gets one bounded action-mode retry", () => {
  const base = {
    finishReason: "length",
    reasoningChars: 12_000,
    toolCallCount: 0,
    availableToolCount: 19,
    reasoningRequest: "auto",
    providerSupportsReasoningToggle: true,
  };
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning(base),
    true,
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      reasoningRequest: "off",
    }),
    true,
    "a provider that ignores the first action-only control still receives one bounded corrective retry",
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      finishReason: "tool_calls",
      toolCallCount: 1,
    }),
    false,
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      reasoningChars: 0,
    }),
    false,
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      reasoningChars: 0,
      actionChars: 1_200,
      structuredActionRequired: true,
      providerSupportsReasoningToggle: false,
    }),
    true,
    "visible prose in a required-action phase is corrected even when the provider has no reasoning toggle",
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      reasoningChars: 0,
      actionChars: 1_200,
      structuredActionRequired: false,
    }),
    false,
    "ordinary complete-answer prose does not enter action recovery",
  );
  assert.equal(
    providerRequest.shouldRetryRuntimeV2WithoutReasoning({
      ...base,
      providerSupportsReasoningToggle: false,
    }),
    false,
  );
  assert.equal(
    providerRequest.runtimeV2ProviderOutputWasTruncated({
      finishReason: "length",
      toolCallCount: 0,
      availableToolCount: 19,
    }),
    true,
    "a second action-mode length truncation is recoverable, not a final answer",
  );
  assert.equal(
    providerRequest.runtimeV2ProviderOutputWasTruncated({
      finishReason: "stop",
      toolCallCount: 0,
      availableToolCount: 19,
    }),
    false,
  );
  assert.equal(
    providerRequest.runtimeV2ProviderOutputWasTruncated({
      finishReason: "length",
      toolCallCount: 1,
      availableToolCount: 19,
    }),
    false,
  );
  assert.equal(
    providerRequest.RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
    requestPolicy.RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
    "a required structured action is redirected before a long visible essay can consume the turn",
  );
});

test("child lifecycle uses only the parent lifecycle deadline", () => {
  assert.equal(
    subagentRunner.runtimeV2ChildDeadlineAt(600_000),
    600_000,
    "a slow local child must not receive an independent 90 second cutoff",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildDeadlineAt(undefined),
    Number.POSITIVE_INFINITY,
    "ordinary Execute children inherit the absence of a whole-task deadline",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildDeadlineExceeded({
      signal: new AbortController().signal,
      deadlineAt: Number.POSITIVE_INFINITY,
      now: 9_999_999,
    }),
    false,
    "an ordinary child failure must not be mislabeled as a lifecycle deadline",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildDeadlineExceeded({
      signal: new AbortController().signal,
      deadlineAt: 10_000,
      now: 10_000,
    }),
    true,
  );
  assert.equal(
    subagentRunner.runtimeV2ChildOutputTokenLimit({ outputBudget: 32_768 }),
    32_768,
    "child provider steps honor the full admitted output budget up to the raised ceiling",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildOutputTokenLimit({ outputBudget: 2_048 }),
    2_048,
  );
  assert.equal(
    subagentRunner.runtimeV2ChildOutputTokenLimit(null),
    32_768,
  );
  assert.doesNotMatch(
    runtime.runtimeV2SubagentFailureSummary({
      canceled: false,
      deadlineExceeded: false,
      recoveryStalled: false,
      evidence: [],
    }),
    /显式生命周期截止/,
  );
  const source = fs.readFileSync(path.join(
    workspaceRoot,
    "src/store/runtime/executionSubagentRunner.ts",
  ), "utf8");
  assert.doesNotMatch(
    source,
    /requiresTool|child_required_tool_missing|investigation window is closed/i,
  );
  assert.doesNotMatch(
    source,
    /deadlineExceeded:\s*!canceled/,
    "ordinary child failure cannot be inferred to mean an expired deadline",
  );
});

test("child recovery timing counts only consecutive no-progress steps", () => {
  let lease = runtime.advanceRuntimeV2ChildRecoveryStallLease({
    current: null,
    progressed: false,
    now: 1_000,
  });
  assert.deepEqual(lease, {
    startedAt: 1_000,
    occurrence: 1,
  });
  lease = runtime.advanceRuntimeV2ChildRecoveryStallLease({
    current: lease,
    progressed: false,
    now: 2_000,
  });
  assert.deepEqual(lease, {
    startedAt: 1_000,
    occurrence: 2,
  });
  assert.equal(
    runtime.runtimeV2ChildRecoveryStallExpired(
      lease,
      1_000 + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS,
    ),
    true,
  );
  assert.equal(
    runtime.advanceRuntimeV2ChildRecoveryStallLease({
      current: lease,
      progressed: true,
      now: 1_000 + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS,
    }),
    null,
    "new child evidence clears the stall clock regardless of total child duration",
  );
});

test("child preserves a provider-selected batch of independent reads", () => {
  const calls = [{
    id: "read-main",
    name: "read_file",
    arguments: { path: "src/main.js" },
  }, {
    id: "search-save",
    name: "grep_search",
    arguments: { query: "handleSaveFile", path: "src" },
  }, {
    id: "outline-toolbar",
    name: "get_file_outline",
    arguments: { path: "src/components/toolbar.js" },
  }];

  assert.deepEqual(
    subagentRunner.boundRuntimeV2ChildToolCalls(calls),
    calls,
  );
  assert.deepEqual(
    subagentRunner.boundRuntimeV2ChildToolCalls([
      calls[0],
      {
        id: "validate",
        name: "run_command",
        arguments: { command: "npm test" },
      },
    ]),
    [calls[0]],
    "a side effect remains fenced from a read batch",
  );
  assert.deepEqual(
    subagentRunner.boundRuntimeV2ChildToolCalls(
      [calls[0]],
      new Set([
        providerToolSurface.runtimeV2ProviderToolCallIdentity(
          calls[0],
        ),
      ]),
    ),
    [],
  );
});

test("a child degrades only when it repeats an already-rejected closed action", () => {
  const call = {
    id: "repeat-editor-window",
    name: "read_file",
    arguments: {
      path: "src/components/editor.js",
      start_line: 30,
    },
  };
  const identity =
    providerToolSurface.runtimeV2ProviderToolCallIdentity(call);

  assert.equal(
    subagentRunner.runtimeV2ChildClosedActionLoopDetected({
      calls: [call],
      acceptedCallIds: new Set(),
      previouslyRejectedIdentities: new Set(),
    }),
    false,
    "the first rejection must still give the child one real recovery decision",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildClosedActionLoopDetected({
      calls: [call],
      acceptedCallIds: new Set(),
      previouslyRejectedIdentities: new Set([identity]),
    }),
    true,
    "repeating the same immutable closed action after explicit feedback cannot make progress",
  );
});

test("a child closes parameter churn after the same observation repeats past feedback", () => {
  const fingerprint =
    "subagent:src/components/toolbar.js:sha256-same-window";
  assert.equal(
    subagentRunner.runtimeV2ChildClosedObservationLoopDetected({
      fingerprint,
      isNewEvidence: false,
      previouslyRejectedFingerprints: new Set(),
    }),
    false,
    "the first semantic repeat must return corrective feedback",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildClosedObservationLoopDetected({
      fingerprint,
      isNewEvidence: false,
      previouslyRejectedFingerprints: new Set([fingerprint]),
    }),
    true,
    "changing read arguments cannot keep a child alive when the tool observation is unchanged",
  );
  assert.equal(
    subagentRunner.runtimeV2ChildClosedObservationLoopDetected({
      fingerprint: `${fingerprint}:new-window`,
      isNewEvidence: true,
      previouslyRejectedFingerprints: new Set([fingerprint]),
    }),
    false,
    "a genuinely new source window remains progress regardless of child age",
  );
});

test("child retains the complete admitted read window", () => {
  const content = [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "truncated: false",
    "---CONTENT START---",
    "x".repeat(48_000),
    "COMPLETE_CHILD_WINDOW_TAIL",
    "---CONTENT END---",
  ].join("\n");

  assert.equal(
    subagentRunner.runtimeV2ChildToolOutputContent(
      "read_file",
      content,
      { readWindowChars: 64_000 },
    ),
    content,
  );
});

test("child command receipts share the parent Run window without cropping Skill or source envelopes", () => {
  const budget = { readWindowChars: 18_000 };
  const calls = ["read_file", "load_skill", "run_command", "run_command"].map((name) => ({ name }));
  const count = executionText.runtimeV2ParallelReadCount(calls);
  assert.equal(count, 4);
  const options = { parallelReadCount: count };
  for (const name of ["read_file", "load_skill"]) {
    const source = `  ${"s".repeat(4_000)}\n`;
    assert.equal(subagentRunner.runtimeV2ChildToolOutputContent(name, source, budget, options), source);
  }
  const content = subagentRunner.runtimeV2ChildToolOutputContent("run_command", "x".repeat(9_000), budget, options);
  assert.ok(content.length <= 4_500);
  const partial = JSON.parse(content);
  assert.equal(partial.totalChars, 9_000);
  assert.equal(partial.returnedRange.endChar, partial.content.length);
  assert.equal(subagentRunner.runtimeV2ChildToolOutputContent("run_command", "complete", budget, options), "complete");
});

test("rejected collaboration calls close their standard tool transcript", async () => {
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "session",
    sessionEpoch: "epoch",
    clientSubmissionId: "submission",
    turnId: "turn",
  };
  const run = {
    sessionKey: "session",
    sessionEpoch: "epoch",
    turnId: "turn",
    runId: "run",
    parentRunId: null,
    attemptId: "attempt",
  };
  let sequence = 0;
  const nextEvent = (type, fields) => ({
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: sequence++,
    eventId: `event-${sequence}`,
    at: sequence,
    type,
    ...fields,
  });
  let aggregate = runtime.transition(null, nextEvent("turn.admitted", {
    turn,
    strategy: "execute",
    objective: "Repair the fixture",
    constraints: [],
    acceptanceCriteria: ["Repair the fixture"],
    acceptanceCriterionIds: ["criterion-user-objective"],
    acceptanceEvidenceRequirements: ["behavioral"],
  }));
  aggregate = runtime.transition(aggregate, nextEvent("run.started", {
    run,
    phase: "observing",
  }));
  const candidate = {
    scopeKey: "review-main",
    taskKind: "review",
    name: "Main reviewer",
    role: "reviewer",
    objective: "Review main",
    successCriteria: "Report the relevant finding",
    allowedPaths: ["src/main.js"],
  };
  const scheduled = runtime.scheduleReadOnlySubagents({
    parentRun: run,
    candidates: [candidate],
    maxActiveJobs: 2,
    requestedAt: sequence + 1,
    nextId: () => "child-existing",
  });
  aggregate = runtime.transition(aggregate, nextEvent(
    "subagents.scheduled",
    { run, maxActiveSubagents: 2, jobs: scheduled.jobs },
  ));
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 1,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "spawn-call",
      type: "function",
      function: {
        name: "spawn_subagent",
        arguments: "{}",
      },
    }],
  });
  const port = schedulerPort.createRuntimeV2SchedulerPort({
    get: () => ({
      runtimeV2Checkpoints: { [turn.turnId]: checkpoint },
    }),
    context: { turnId: turn.turnId },
    live,
    nextId: () => "child-new",
    now: () => 100,
    lifecycleDeadlineAt: 200_000,
    logStoreEvent: () => undefined,
  });
  await assert.rejects(
    port.prepareSchedule({
      command: {
        idempotencyKey: "schedule-duplicate",
        kind: "schedule_subagents",
        phase: "observing",
        run,
        payload: {
          toolCallId: "spawn-call",
          arguments: {
            task_key: candidate.scopeKey,
            task_kind: candidate.taskKind,
            name: candidate.name,
            role: candidate.role,
            objective: candidate.objective,
            success_criteria: candidate.successCriteria,
            allowed_paths: candidate.allowedPaths.join(","),
          },
        },
      },
    }),
  );
  assert.equal(live.messages.at(-1)?.role, "tool");
  assert.equal(live.messages.at(-1)?.tool_call_id, "spawn-call");
  assert.match(String(live.messages.at(-1)?.content || ""), /rejected/i);
});

test("joined child evidence gets a delivery receipt only after entering the canonical parent transcript", async () => {
  const childSummary = `${"Evidence-backed project findings. ".repeat(170)}COMPLETE_CHILD_REPORT_TAIL`;
  const run = {
    sessionKey: "session",
    sessionEpoch: "epoch",
    turnId: "turn",
    runId: "run",
    parentRunId: null,
    attemptId: "attempt",
  };
  const job = {
    id: "child-review",
    run: {
      ...run,
      runId: "run:child:child-review",
      parentRunId: run.runId,
      attemptId: "attempt:child:child-review",
    },
    parentRunId: run.runId,
    sourceToolCallId: "spawn-review",
    scopeKey: "review-main",
    taskKind: "review",
    objective: "Review main",
    allowedPaths: ["src/main.js"],
    status: "running",
    requestedAt: 10,
    firstTokenAt: 20,
    closedAt: 30,
    summary: null,
    report: null,
  };
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "wait-review",
      type: "function",
      function: {
        name: "wait_subagents",
        arguments: "{}",
      },
    }],
  });
  live.childRuns.set(job.id, Promise.resolve({
    job,
    status: "degraded",
    summary: childSummary,
    report: null,
    inheritedEvidence: [],
    evidence: [{
      id: "child-main-owner",
      kind: "subagent",
      target: "src/main.js",
      version: "sha-main",
    }],
  }));
  live.childTelemetry.set(job.id, {
    firstTokenAt: 20,
    closedAt: 30,
  });
  const loggedEvents = [];
  const port = schedulerPort.createRuntimeV2SchedulerPort({
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { turnId: run.turnId },
    live,
    nextId: (scope) => `${scope}-1`,
    now: () => 40,
    lifecycleDeadlineAt: 10_000,
    logStoreEvent: (name, payload) => loggedEvents.push({ name, payload }),
  });
  const command = {
    idempotencyKey: "join-review",
    kind: "join_subagents",
    phase: "observing",
    run,
    payload: {
      toolCallId: "wait-review",
      jobIds: [job.id],
      automaticJoinReason:
        "parent_closed_action_while_children_active",
    },
  };
  const events = await port.execute({
    command,
    run,
    signal: new AbortController().signal,
    scheduledSubagents: [job],
  });
  const delivered = events.find((candidate) =>
    candidate.type === "subagent.handoff_delivered"
  );
  assert.deepEqual(delivered, {
    type: "subagent.handoff_delivered",
    run,
    jobId: job.id,
    contextEntryId: `child:${job.id}`,
    evidenceIds: ["child-main-owner"],
  });
  const context = live.messages.find((message) =>
    message.role === "system" &&
    String(message.content || "").startsWith(
      `[runtime-v2 context: child:${job.id}]`,
    )
  );
  assert.ok(context);
  assert.ok(String(context.content).includes(childSummary));
  assert.ok(String(live.messages.at(-1)?.content || "").includes(childSummary));
  assert.match(String(context.content), /Evidence ids: child-main-owner/);
  assert.match(
    String(context.content),
    /explicitly cite its exact evidence id/,
  );
  assert.doesNotMatch(String(live.messages.at(-1)?.content || ""), /delivered but not adopted/);
  assert.deepEqual(
    loggedEvents.find((entry) =>
      entry.name === "runtime_v2_subagent_auto_join"
    )?.payload,
    {
      turnId: run.turnId,
      runId: run.runId,
      jobIds: [job.id],
      reason: "parent_closed_action_while_children_active",
    },
  );
});

test("main execution carries the native assistant/tool pair into the next model request", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const ports = {
    get: () => ({
      config: { local: { contextLimit: 16_384 } },
      conversationTurns: [{
        id: "turn",
        userPrompt: "Repair the broken toolbar",
      }],
      agentMessages: [{
        role: "user",
        runtimeTurnId: "turn",
        content: "Repair the broken toolbar",
      }],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/tmp/runtime-v2-history",
      phaseLanguage: "en",
    },
    live,
    nextId: (scope) => `${scope}-1`,
  };
  providerHistory.providerHistory(live, ports);

  const sourceTail = "export function setCurrentFile(filePath) {";
  const source = `${"// retained source\n".repeat(420)}${sourceTail}`;
  live.latestProviderAssistantReasoning = {
    content: "The toolbar source is the next exact dependency.",
    field: "reasoning_content",
  };
  providerHistory.appendRuntimeV2AssistantToolCallHistory(live, {
    visibleText: "",
    content: "",
    toolCalls: [{
      id: "read-toolbar",
      name: "read_file",
      arguments: { path: "src/components/toolbar.js" },
    }],
    usage: {},
    diagnostics: [],
  });
  evidence.recordToolResultHistory({
    ports,
    command: {
      idempotencyKey: "execute-read-toolbar",
      kind: "execute_tool",
      phase: "acting",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "run",
        parentRunId: null,
        attemptId: "attempt",
      },
      payload: {
        toolCallId: "read-toolbar",
        toolName: "read_file",
        arguments: { path: "src/components/toolbar.js" },
      },
    },
    toolName: "read_file",
    target: "src/components/toolbar.js",
    status: "succeeded",
    content: source,
  });

  const request = providerHistory.providerHistory(live, ports);
  const assistant = request.messages.find((message) =>
    message.role === "assistant" &&
    message.tool_calls?.some((call) => call.id === "read-toolbar")
  );
  const tool = request.messages.find((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-toolbar"
  );

  assert.ok(assistant);
  assert.ok(tool);
  assert.equal(
    assistant.reasoning_content,
    "The toolbar source is the next exact dependency.",
  );
  assert.equal(live.latestProviderAssistantReasoning, null);
  assert.match(String(tool.content), new RegExp(sourceTail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("parent requests receive the exact live project-rule snapshot, not legacy memory", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 18, 0, 15).getTime() });
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const workspaceInstructionContext = [
    "## AGENTS.md",
    "Source: AGENTS.md",
    "Keep the toolbar public API stable.",
  ].join("\n");
  const ports = {
    get: () => ({
      config: {},
      conversationTurns: [{
        id: "turn",
        userPrompt: "repair",
      }],
      agentMessages: [{
        role: "user",
        runtimeTurnId: "turn",
        content: "repair",
      }],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/tmp/runtime-v2-history",
      phaseLanguage: "en",
      workspaceInstructionContext,
      projectBaselineContext: {
        kind: "project_baseline_context",
        schemaVersion: 1,
        parserVersion: 1,
        workspace: {
          canonicalPath: "/tmp/runtime-v2-history",
          identity: "workspace-baseline",
          vcs: null,
        },
        limits: {},
        anchors: [{
          path: "package.json",
          kind: "manifest",
          contentHash: "sha256-package",
          byteSize: 10,
          provenance: "workspace_file",
        }],
        topology: [{ path: "src", kind: "directory" }],
        facts: {
          languages: [{
            name: "TypeScript",
            provenance: { path: "src/App.tsx", selector: "file_extension", contentHash: "path-sha256-app" },
          }],
          packageManagers: [],
          runtimes: [],
          scripts: [],
        },
        omissions: [],
        diagnostics: [],
        truncated: { anchors: false, topology: false, scripts: false },
        fingerprints: {
          anchors: "anchors",
          topology: "topology",
          facts: "facts",
          overall: "project-baseline-sha256-runtime",
        },
      },
    },
    live,
  };

  const request = providerHistory.providerHistory(live, ports);
  const runtimeSystem = String(request.messages[0]?.content || "");

  assert.match(runtimeSystem, /LIVE WORKSPACE INSTRUCTIONS/);
  assert.match(runtimeSystem, /Keep the toolbar public API stable/);
  assert.match(runtimeSystem, /PROJECT BASELINE FACTS/);
  assert.match(runtimeSystem, /language="TypeScript"/);
  assert.match(runtimeSystem, /Current Date: 2026-12-18 \(Friday\)/);
  assert.match(runtimeSystem, /directory "src"/);
  const projected = providerHistory.providerHistory(live, ports, null, true);
  const afterEdit = projected.messages[0].content;
  assert.equal(afterEdit, runtimeSystem, "messages[0] stays byte-immutable after workspace mutations for KV cache stability");
  assert.match(afterEdit, /SHALLOW TOPOLOGY|directory "src"/);
  assert.match(afterEdit, /language="TypeScript"/);
  assert.match(afterEdit, /Keep the toolbar public API stable/);
  assert.equal(live.messages[0].content, runtimeSystem, "the admission transcript remains unchanged");
  assert.equal(projected.chars, projected.messages.reduce((sum, m) => sum + String(m.content).length, 0));
  assert.match(runtimeSystem, /does not grant permission/);
  assert.doesNotMatch(runtimeSystem, /session_memory/i);
});

test("main execution bounds old tool pairs while retaining the latest complete pair", () => {
  const messages = [{
    role: "system",
    content: "runtime system",
  }, {
    role: "user",
    content: "repair the complete objective",
  }];
  for (let index = 1; index <= 12; index += 1) {
    const id = `read-${index}`;
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{
        id,
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            start_line: (index - 1) * 100 + 1,
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: id,
      content: `window-${index}\n${"x".repeat(7_000)}`,
    });
  }

  const bounded = providerHistory.boundRuntimeV2ProviderConversation(
    messages,
    {
      contextLimit: 16_384,
      reservedOutputTokens: 8_192,
    },
  );

  assert.ok(bounded.length < messages.length);
  assert.ok(bounded.some((message) =>
    message.role === "user" &&
    String(message.content).includes("repair the complete objective")
  ));
  assert.ok(bounded.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-12" &&
    String(message.content).includes("window-12")
  ));
  for (const message of bounded) {
    if (message.role !== "tool") continue;
    assert.ok(bounded.some((candidate) =>
      candidate.role === "assistant" &&
      candidate.tool_calls?.some((call) =>
        call.id === message.tool_call_id
      )
    ));
  }
});

test("a local focus replaces archived broad source in the current decision", () => {
  const focusedSource = [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    "truncated: true",
    "totalLines: 1110",
    "totalChars: 33519",
    "returnedLines: 350-500",
    "returnedChars: 4200",
    "nextStartLine: 501",
    "---CONTENT START---",
    "function openFiles() {",
    "  return currentFile;",
    "}",
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Fix the open and save lifecycle.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-broad",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-broad",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: true",
      "totalLines: 1110",
      "totalChars: 33519",
      "returnedLines: 1-1000",
      "returnedChars: 30000",
      "nextStartLine: 1001",
      "---CONTENT START---",
      "function setCurrentFile() { return 'broad source'; }",
      "---CONTENT END---",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-tail",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 1001,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-tail",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: true",
      "totalLines: 1110",
      "totalChars: 33519",
      "returnedLines: 1001-1110",
      "returnedChars: 3519",
      "---CONTENT START---",
      "non-overlapping source tail",
      "---CONTENT END---",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-toolbar-bridge",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-toolbar-bridge",
    content: [
      "READ_FILE_RESULT",
      "path: src/components/toolbar.js",
      "contentVersion: toolbar-v1",
      "truncated: false",
      "totalLines: 2",
      "totalChars: 65",
      "returnedLines: 1-2",
      "returnedChars: 65",
      "---CONTENT START---",
      "export function setCurrentFile() {}",
      "export function openFiles() {}",
      "---CONTENT END---",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-older-focus",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 300,
          end_line: 340,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-older-focus",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: true",
      "totalLines: 1110",
      "totalChars: 33519",
      "returnedLines: 300-340",
      "returnedChars: 1200",
      "---CONTENT START---",
      "function openFiles() { return 'older local focus'; }",
      "---CONTENT END---",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-focused-replay",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 350,
          end_line: 500,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-focused-replay",
    content: focusedSource,
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  assert.equal(
    messages.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-broad"
    ),
    true,
    "canonical history retains the complete retrievable source receipt",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-broad"
    ),
    false,
    "a deliberate local focus should not drag the archived full source forward",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-focused-replay"
    ),
    true,
    "the latest focus remains active so the model sees its immediate tool result",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-older-focus"
    ),
    false,
    "a redundant contained focus need not duplicate the complete source",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-tail"
    ),
    false,
    "the earlier complete-file chain remains retrievable but is no longer the active focus",
  );
  assert.match(
    String(view.find((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-focused-replay"
    )?.content || ""),
    /function openFiles/,
  );
  assert.doesNotMatch(
    String(view.find((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-focused-replay"
    )?.content || ""),
    /SOURCE_ALREADY_MATERIALIZED/,
  );
});

test("decision view preserves every same-file focus selected in the latest read batch", () => {
  const sourceResult = (startLine, endLine, body) => [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    "truncated: true",
    "totalLines: 1110",
    "totalChars: 33519",
    `returnedLines: ${startLine}-${endLine}`,
    `returnedChars: ${body.length}`,
    "---CONTENT START---",
    body,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Compare creation and switching before editing.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-broad",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-broad",
    content: sourceResult(1, 1000, "broad source"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-create",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 180,
          end_line: 220,
        }),
      },
    }, {
      id: "read-switch",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 320,
          end_line: 380,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-create",
    content: sourceResult(180, 220, "CREATE_FOCUS"),
  }, {
    role: "tool",
    tool_call_id: "read-switch",
    content: sourceResult(320, 380, "SWITCH_FOCUS"),
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const visible = view.map((message) =>
    String(message.content || "")
  ).join("\n");
  assert.match(visible, /CREATE_FOCUS/);
  assert.match(visible, /SWITCH_FOCUS/);
  assert.doesNotMatch(visible, /SOURCE_ALREADY_MATERIALIZED/);
});

test("decision view keeps continuously extending windows for complete large-file semantics", () => {
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Understand the complete large source before editing.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-prefix",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-prefix",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: true",
      "totalLines: 1110",
      "totalChars: 33519",
      "returnedLines: 1-1000",
      "returnedChars: 30000",
      "nextStartLine: 1001",
      "---CONTENT START---",
      "SOURCE_PREFIX",
      "---CONTENT END---",
    ].join("\n"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-continuation",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 1000,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-continuation",
    content: [
      "READ_FILE_RESULT",
      "path: src/main.js",
      "contentVersion: main-v1",
      "truncated: true",
      "totalLines: 1110",
      "totalChars: 33519",
      "returnedLines: 1000-1110",
      "returnedChars: 3519",
      "---CONTENT START---",
      "SOURCE_TAIL",
      "---CONTENT END---",
    ].join("\n"),
  }];

  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([
      ["read-prefix", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["read-continuation", {
        target: "src/main.js",
        version: "main-v1",
      }],
    ]),
  };
  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-prefix"
    ),
    true,
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-continuation"
    ),
    true,
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-continuous-source",
      effects,
    ).map((entry) => ({
      target: entry.target,
      version: entry.version,
      complete: entry.complete,
      windows: entry.windows.map((window) => [
        window.startLine,
        window.endLine,
      ]),
    })),
    [{
      target: "src/main.js",
      version: "main-v1",
      complete: true,
      windows: [[1, 1000], [1000, 1110]],
    }],
  );
});

test("a cross-file semantic bridge preserves the complete source window set for its path", () => {
  const mainLines = [
    "const sharedController = createToolbar();",
    "function openFiles() { return sharedController; }",
    "function saveCurrentFile() { return sharedController; }",
    "export { saveCurrentFile };",
  ];
  const mainSource = mainLines.join("\n");
  const toolbarSource =
    "export function setCurrentFile(sharedController) { return sharedController; }";
  const sourceResult = ({
    path,
    version,
    totalLines,
    totalChars,
    startLine,
    endLine,
    content,
    truncated,
    nextStartLine,
  }) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    `truncated: ${truncated ? "true" : "false"}`,
    `totalLines: ${totalLines}`,
    `totalChars: ${totalChars}`,
    `returnedLines: ${startLine}-${endLine}`,
    `returnedChars: ${content.length}`,
    nextStartLine ? `nextStartLine: ${nextStartLine}` : "",
    "---CONTENT START---",
    content,
    "---CONTENT END---",
  ].filter(Boolean).join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the file lifecycle without losing current source.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-main-prefix",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 1,
          end_line: 2,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main-prefix",
    content: sourceResult({
      path: "src/main.js",
      version: "main-v1",
      totalLines: 4,
      totalChars: mainSource.length,
      startLine: 1,
      endLine: 2,
      content: mainLines.slice(0, 2).join("\n"),
      truncated: true,
      nextStartLine: 3,
    }),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-main-tail",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 3,
          end_line: 4,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main-tail",
    content: sourceResult({
      path: "src/main.js",
      version: "main-v1",
      totalLines: 4,
      totalChars: mainSource.length,
      startLine: 3,
      endLine: 4,
      content: mainLines.slice(2).join("\n"),
      truncated: true,
    }),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-toolbar",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/components/toolbar.js",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-toolbar",
    content: sourceResult({
      path: "src/components/toolbar.js",
      version: "toolbar-v1",
      totalLines: 1,
      totalChars: toolbarSource.length,
      startLine: 1,
      endLine: 1,
      content: toolbarSource,
      truncated: false,
    }),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([
      ["read-main-prefix", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["read-main-tail", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["read-toolbar", {
        target: "src/components/toolbar.js",
        version: "toolbar-v1",
      }],
    ]),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );
  const materialized =
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-cross-file-complete-source",
      effects,
    );
  const mainCoverage = materialized.find((entry) =>
    entry.target === "src/main.js"
  );

  assert.equal(mainCoverage?.complete, true);
  assert.deepEqual(
    mainCoverage?.windows.map((window) => [
      window.startLine,
      window.endLine,
    ]),
    [[1, 2], [3, 4]],
  );
});

test("decision view keeps a minimum non-overlapping source cover for one version", () => {
  const sourceResult = (startLine, endLine, body) => [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    "truncated: true",
    "totalLines: 1111",
    "totalChars: 31756",
    `returnedLines: ${startLine}-${endLine}`,
    `returnedChars: ${body.length}`,
    "---CONTENT START---",
    body,
    "---CONTENT END---",
  ].join("\n");
  const readPair = (id, startLine, endLine, body) => [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id,
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: startLine,
          end_line: endLine,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: id,
    content: sourceResult(startLine, endLine, body),
  }];
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the file after reading all required source.",
  },
  ...readPair("read-overlap", 151, 1111, "OVERLAPPING_SOURCE_COPY"),
  ...readPair("read-prefix", 1, 1000, "SOURCE_PREFIX"),
  ...readPair("read-tail", 1001, 1111, "SOURCE_TAIL")];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const visible = view
    .map((message) => String(message.content || ""))
    .join("\n");

  assert.match(visible, /SOURCE_PREFIX/);
  assert.match(visible, /SOURCE_TAIL/);
  assert.doesNotMatch(
    visible,
    /OVERLAPPING_SOURCE_COPY/,
    "a fully redundant overlapping window must not duplicate exact source",
  );
  assert.equal(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/workspace",
    )[0]?.complete,
    true,
    "the reduced workset must still preserve complete versioned coverage",
  );
});

test("a committed mutation may preserve non-overlapping context but never its write authority", () => {
  const sourceResult = (path, version, marker) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${marker.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${marker.length}`,
    "---CONTENT START---",
    marker,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair both source targets.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-a",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/a.js" }),
      },
    }, {
      id: "read-b",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/b.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-a",
    content: sourceResult("src/a.js", "a-v1", "A_SOURCE"),
  }, {
    role: "tool",
    tool_call_id: "read-b",
    content: sourceResult("src/b.js", "b-v1", "B_SOURCE"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "mutate-a",
      type: "function",
      function: {
        name: "apply_patch",
        arguments: JSON.stringify({ path: "src/a.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "mutate-a",
    content: "MUTATION_COMMITTED src/a.js",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-b-replay",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/b.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-b-replay",
    content: sourceResult("src/b.js", "b-v1", "B_SOURCE"),
  }];
  const view = providerHistory.buildRuntimeV2DecisionView(messages, {
    committedMutationTargetsByToolCallId: new Map([
      ["mutate-a", ["src/a.js"]],
    ]),
    replayedToolCallIds: new Set(["read-b-replay"]),
    sourceReadVersionsByToolCallId: new Map([
      ["read-a", {
        target: "src/a.js",
        version: "a-v1",
      }],
      ["read-b", {
        target: "src/b.js",
        version: "b-v1",
      }],
    ]),
  });

  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-a"
  ), false);
  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-b"
  ), false);
  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "mutate-a"
  ), true);
  assert.equal(
    String(view.find((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-b-replay"
    )?.content || ""),
    sourceResult("src/b.js", "b-v1", "B_SOURCE"),
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-global-mutation-boundary",
      {
        committedMutationTargetsByToolCallId: new Map([
          ["mutate-a", ["src/a.js"]],
        ]),
        replayedToolCallIds: new Set(["read-b-replay"]),
        sourceReadVersionsByToolCallId: new Map([
          ["read-a", {
            target: "src/a.js",
            version: "a-v1",
          }],
          ["read-b", {
            target: "src/b.js",
            version: "b-v1",
          }],
        ]),
      },
    ),
    [],
    "source read before the latest global mutation and cache replay after it are context only",
  );
});

test("a replayed continuation cannot bridge across a mutation boundary", () => {
  const sourceResult = (startLine, endLine, marker) => [
    "READ_FILE_RESULT",
    "path: src/b.js",
    "contentVersion: b-v1",
    "truncated: true",
    "totalLines: 1000",
    "totalChars: 20000",
    `returnedLines: ${startLine}-${endLine}`,
    `returnedChars: ${marker.length}`,
    "---CONTENT START---",
    marker,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair both source targets.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-b-prefix",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/b.js",
          start_line: 1,
          end_line: 500,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-b-prefix",
    content: sourceResult(1, 500, "B_PREFIX"),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "mutate-a",
      type: "function",
      function: {
        name: "apply_patch",
        arguments: JSON.stringify({ path: "src/a.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "mutate-a",
    content: "MUTATION_COMMITTED src/a.js",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-b-replayed-tail",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/b.js",
          start_line: 501,
          end_line: 1000,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-b-replayed-tail",
    content: sourceResult(501, 1000, "B_REPLAYED_TAIL"),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([
      ["mutate-a", ["src/a.js"]],
    ]),
    replayedToolCallIds: new Set(["read-b-replayed-tail"]),
    sourceReadVersionsByToolCallId: new Map([
      ["read-b-prefix", {
        target: "src/b.js",
        version: "b-v1",
      }],
    ]),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );

  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-b-prefix"
  ), false);
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-replayed-continuation-boundary",
      effects,
    ),
    [],
  );
});

test("decision view keeps only the current non-source frontier", () => {
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Find and repair the save lifecycle.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "grep-old",
      type: "function",
      function: {
        name: "grep_search",
        arguments: JSON.stringify({
          path: "src",
          query: "setCurrentFile",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "grep-old",
    content: "OLD_SEARCH_FRONTIER",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "skeleton",
      type: "function",
      function: {
        name: "get_project_skeleton",
        arguments: "{}",
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "skeleton",
    content: "CURRENT_PROJECT_SHAPE",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "grep-current",
      type: "function",
      function: {
        name: "grep_search",
        arguments: JSON.stringify({
          path: "src",
          query: "handleSaveFile",
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "grep-current",
    content: "CURRENT_SEARCH_FRONTIER",
  }];

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const spacious = { contextLimit: 32_768, reservedOutputTokens: 4_096 };
  assert.deepEqual(providerHistory.boundRuntimeV2ProviderConversation(messages, spacious), messages);
  assert.deepEqual(providerHistory.boundRuntimeV2ProviderConversation(messages, { ...spacious, preferWorkset: true }), view,
    "recovery can select the same exact semantic workset when the full transcript fits");
  assert.equal(
    messages.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "grep-old"
    ),
    true,
    "canonical history retains every exact observation receipt",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "grep-old"
    ),
    false,
    "old searches stay canonical but leave the active decision workset",
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "grep-current"
    ),
    true,
  );
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "skeleton"
    ),
    false,
    "an older project observation must not grow every later request",
  );
});

test("a cached observation keeps its exact pair in a compact request, including mixed fresh results", () => {
  const effects = {
    committedMutationTargetsByToolCallId: new Map(), sourceReadVersionsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["second", "third"]), failedValidationToolCallIds: new Set(),
  };
  const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const result = (id, content) => ({ role: "tool", tool_call_id: id, content });
  const find = call("first", "grep_search", { path: ".", query: "currentValue" });
  const cached = [{ ...find, id: "second" }, call("third", "glob_search", { pattern: "src/*.ts" })];
  for (const latest of [cached, [...cached, call("fourth", "get_file_outline", { path: "src/b.ts" })]]) {
    const reply = [{ role: "assistant", tool_calls: latest, content: "" },
      result("second", "src/a.ts:25:currentValue"), result("third", "src/a.ts\nsrc/b.ts")];
    if (latest.length === 3) reply.push(result("fourth", "export function run()"));
    const messages = [{ role: "system", content: "workspace" }, { role: "user", content: "Locate currentValue." },
      { role: "assistant", tool_calls: [find], content: "" }, result("first", reply[1].content), ...reply];
    const original = structuredClone(messages);
    for (const pruneStaleExamplesForAlternativeRecovery of [true, false]) {
      const view = providerHistory.boundRuntimeV2ProviderConversation(messages, {
        contextLimit: 8192, reservedOutputTokens: 2048, preferWorkset: true, pruneStaleExamplesForAlternativeRecovery,
      }, effects);
      assert.deepEqual(view.filter(message => message.role === "assistant" || message.role === "tool"), reply);
    }
    assert.deepEqual(messages, original);
    assert.equal(effects.sourceReadVersionsByToolCallId.size, 0, "a search remains an observation");
  }
});

test("distinct historical searches do not grow the decision workset", () => {
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Find the current owner.",
  }];
  for (let index = 0; index < 100; index += 1) {
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{
        id: `grep-${index}`,
        type: "function",
        function: {
          name: "grep_search",
          arguments: JSON.stringify({
            path: "src",
            query: `symbol-${index}`,
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: `grep-${index}`,
      content: `SEARCH_RESULT_${index}`,
    });
  }

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const activeResults = view.filter((message) => message.role === "tool");
  assert.equal(activeResults.length, 1);
  assert.equal(activeResults[0]?.tool_call_id, "grep-99");
  assert.equal(
    messages.filter((message) => message.role === "tool").length,
    100,
    "canonical history remains lossless",
  );
});

test("a transitive cross-file source chain keeps only the current decision edge", () => {
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Trace the lifecycle owner.",
  }];
  for (let index = 0; index < 100; index += 1) {
    const callId = `read-owner-${index}`;
    const source = `export const owner${index} = sharedLifecycleOwner;`;
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{
        id: callId,
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({ path: `src/owner-${index}.ts` }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: callId,
      content: [
        "READ_FILE_RESULT",
        `path: src/owner-${index}.ts`,
        `contentVersion: owner-${index}-v1`,
        "truncated: false",
        "totalLines: 1",
        `totalChars: ${source.length}`,
        "returnedLines: 1-1",
        `returnedChars: ${source.length}`,
        "---CONTENT START---",
        source,
        "---CONTENT END---",
      ].join("\n"),
    });
  }

  const view = providerHistory.buildRuntimeV2DecisionView(messages);
  const activeReadIds = view
    .filter((message) => message.role === "tool")
    .map((message) => message.tool_call_id);
  assert.deepEqual(activeReadIds, [
    "read-owner-98",
    "read-owner-99",
  ]);
  assert.equal(
    messages.filter((message) => message.role === "tool").length,
    100,
    "the canonical transcript stays lossless while the decision edge is bounded",
  );
});

test("rejected actions retain one bounded causal anchor without executable templates", () => {
  const buildMessages = (repeatedNoProgressEvents) => {
    const messages = [{
      role: "system",
      content: [
        "[MAIN RUNTIME V2]",
        "[LIVE WORKSPACE INSTRUCTIONS]",
        "Keep the toolbar public API stable.",
      ].join("\n"),
    }, {
      role: "user",
      runtimeTurnId: "turn",
      content: "Repair save behavior and verify the visible result.",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "source-superseded",
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            start_line: 1,
            end_line: 80,
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "source-superseded",
      content: [
        "READ_FILE_RESULT",
        "path: src/main.js",
        "contentVersion: main-v1",
        "truncated: false",
        "totalLines: 80",
        "totalChars: 32",
        "returnedLines: 1-80",
        "returnedChars: 32",
        "---CONTENT START---",
        "saveOld();",
        "SUPERSEDED_SOURCE_TAIL",
        "---CONTENT END---",
      ].join("\n"),
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "mutation-superseded",
        type: "function",
        function: {
          name: "replace_in_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            old_text: "saveOriginal()",
            new_text: "saveOld()",
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "mutation-superseded",
      content: "SUPERSEDED_MUTATION_COMMITTED src/main.js",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "validation-superseded",
        type: "function",
        function: {
          name: "run_command",
          arguments: JSON.stringify({ command: "npm test" }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "validation-superseded",
      content: "SUPERSEDED_VALIDATION_FAILED",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "mutation-current",
        type: "function",
        function: {
          name: "replace_in_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            old_text: "saveOld()",
            new_text: "saveCurrent()",
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "mutation-current",
      content: "MUTATION_COMMITTED src/main.js",
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "source-current",
        type: "function",
        function: {
          name: "read_file",
          arguments: JSON.stringify({
            path: "src/main.js",
            start_line: 1,
            end_line: 80,
          }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "source-current",
      content: [
        "READ_FILE_RESULT",
        "path: src/main.js",
        "contentVersion: main-v2",
        "truncated: false",
        "totalLines: 80",
        "totalChars: 31",
        "returnedLines: 1-80",
        "returnedChars: 31",
        "---CONTENT START---",
        "saveCurrent();",
        "CURRENT_SOURCE_TAIL",
        "---CONTENT END---",
      ].join("\n"),
    }, {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "validation-current",
        type: "function",
        function: {
          name: "run_command",
          arguments: JSON.stringify({ command: "npm test" }),
        },
      }],
    }, {
      role: "tool",
      tool_call_id: "validation-current",
      content: "VALIDATION_FAILED: save button assertion",
    }];
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    live.messages.push(...messages);
    for (let index = 1; index <= repeatedNoProgressEvents; index += 1) {
      providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
        code: "repeated_action_rejected",
        feedback: [
          "ACTION_NOT_EXECUTED: the latest read_file matched an action already rejected at this mutation boundary.",
          "Reuse committed source evidence or choose a materially different missing observation.",
        ].join("\n"),
      });
    }
    return live.messages;
  };
  const options = {
    contextLimit: 262_144,
    reservedOutputTokens: 4_096,
  };
  const effects = {
    committedMutationTargetsByToolCallId: new Map([
      ["mutation-superseded", ["src/main.js"]],
      ["mutation-current", ["src/main.js"]],
    ]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([
      ["source-superseded", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["source-current", {
        target: "src/main.js",
        version: "main-v2",
      }],
    ]),
    failedValidationToolCallIds: new Set(["validation-current"]),
  };
  const trim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  options.inputBudget = trim.estimateMessagesTokens(providerHistory.buildRuntimeV2DecisionView(buildMessages(50), effects));
  assert.ok(trim.estimateMessagesTokens(buildMessages(50)) > options.inputBudget, "causal workset eviction requires actual pressure");
  const afterFifty =
    providerHistory.boundRuntimeV2ProviderConversation(
      buildMessages(50),
      options,
      effects,
    );
  const afterOneHundred =
    providerHistory.boundRuntimeV2ProviderConversation(
      buildMessages(100),
      options,
      effects,
    );
  const visibleText = (messages) =>
    messages.map((message) => String(message.content || "")).join("\n");

  assert.equal(
    afterOneHundred.length,
    afterFifty.length,
    "equivalent no-progress history must not enlarge the active decision view",
  );
  assert.match(
    visibleText(afterOneHundred),
    /Keep the toolbar public API stable/,
  );
  assert.match(
    visibleText(afterOneHundred),
    /Repair save behavior and verify the visible result/,
  );
  assert.match(visibleText(afterOneHundred), /MUTATION_COMMITTED/);
  assert.match(
    visibleText(afterOneHundred),
    /ACTION_NOT_EXECUTED/,
    "the next decision must receive the causal rejection fact",
  );
  assert.doesNotMatch(
    visibleText(afterOneHundred),
    /start_line|end_line|rejected-repeat/,
    "the rejection anchor must not reproduce executable arguments or request-local ids",
  );
  assert.match(
    visibleText(afterOneHundred),
    /CURRENT_SOURCE_TAIL/,
    "current exact source stays available across validation and recovery",
  );
  assert.match(
    visibleText(afterOneHundred),
    /VALIDATION_FAILED: save button assertion/,
  );
  assert.doesNotMatch(
    visibleText(afterOneHundred),
    /SUPERSEDED_SOURCE_TAIL/,
  );
  assert.doesNotMatch(
    visibleText(afterOneHundred),
    /SUPERSEDED_MUTATION_COMMITTED/,
  );
  assert.doesNotMatch(
    visibleText(afterOneHundred),
    /SUPERSEDED_VALIDATION_FAILED/,
  );
  for (const message of afterOneHundred) {
    if (message.role !== "tool") continue;
    assert.ok(afterOneHundred.some((candidate) =>
      candidate.role === "assistant" &&
      candidate.tool_calls?.some((call) =>
        call.id === message.tool_call_id
      )
    ));
  }
});

test("provider history uses canonical context anchors without a second digest", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const ports = {
    get: () => ({
      config: {},
      conversationTurns: [{
        id: "turn",
        userPrompt: "repair",
      }],
      agentMessages: [{
        role: "user",
        runtimeTurnId: "turn",
        content: "repair",
      }],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/tmp/runtime-v2-history",
      phaseLanguage: "en",
    },
    live,
  };
  providerHistory.providerHistory(live, ports);
  providerHistory.upsertRuntimeV2ContextAnchor(live, {
    key: "workspace-overview",
    content: "WORKSPACE_ANCHOR",
  });

  const request = providerHistory.providerHistory(live, ports);
  const rendered = request.messages
    .map((message) => String(message.content || ""))
    .join("\n");

  assert.match(rendered, /\[runtime-v2 context: workspace-overview\]/);
  assert.equal(
    request.messages.filter((message) =>
      String(message.content || "").includes("WORKSPACE_ANCHOR")
    ).length,
    1,
  );
  assert.doesNotMatch(rendered, /runtime-v2 structured evidence digest/);
});

test("provider history initializes the current user before a preloaded context anchor", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const ports = {
    get: () => ({
      config: {},
      conversationTurns: [{
        id: "turn",
        userPrompt: "repair the current workspace",
      }],
      agentMessages: [{
        role: "user",
        runtimeTurnId: "turn",
        content: "repair the current workspace",
      }],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/tmp/runtime-v2-preloaded-anchor",
      phaseLanguage: "en",
    },
    live,
  };
  providerHistory.upsertRuntimeV2ContextAnchor(live, {
    key: "workspace-overview",
    content: "PRELOADED_WORKSPACE_ANCHOR",
  });

  const request = providerHistory.providerHistory(live, ports);

  assert.deepEqual(
    request.messages.map((message) => message.role),
    ["system", "user", "system"],
  );
  assert.match(
    String(request.messages[0]?.content || ""),
    /\[MAIN RUNTIME V2\]/,
  );
  assert.equal(
    request.messages[1]?.content,
    "repair the current workspace",
  );
  assert.match(
    String(request.messages[2]?.content || ""),
    /PRELOADED_WORKSPACE_ANCHOR/,
  );
  const decisionView = providerHistory.buildRuntimeV2DecisionView(
    request.messages,
  );
  assert.equal(
    decisionView.find((message) => message.role === "user")?.content,
    "repair the current workspace",
    "the current user must survive the final provider decision projection",
  );
});

test("runtime state has one transcript and no parallel model-context recovery store", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  assert.equal("modelContext" in live, false);
  assert.equal(providerContext.recordModelContext, undefined);
  assert.equal(
    providerContext.latestCorrectiveSourceRefreshWindow,
    undefined,
  );
});

test("a no-tool protocol response advances the next provider context", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const response = [
    "I inspected the available evidence but returned narration.",
    "The next request must not look identical to this one.",
  ].join("\n");
  providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
    visibleText: response,
    code: "required_tool_missing",
    feedback:
      "The response did not advance the task. Submit one different allowed structured action.",
  });

  assert.equal(live.messages.at(-2)?.role, "assistant");
  assert.equal(live.messages.at(-2)?.content, response);
  assert.equal(live.messages.at(-1)?.role, "system");
  assert.match(
    String(live.messages.at(-1)?.content || ""),
    /required_tool_missing/,
  );
  assert.match(
    String(live.messages.at(-1)?.content || ""),
    /different allowed structured action/,
  );

  providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, {
    visibleText: response,
    code: "required_tool_missing",
    feedback:
      "The response did not advance the task. Submit one different allowed structured action.",
  });
  assert.equal(live.messages.length, 2);
});

test("Execute does not promote an ordinary no-tool response into a required-tool protocol failure", () => {
  const source = fs.readFileSync(path.join(
    workspaceRoot,
    "src/store/runtime/executionProviderPort.ts",
  ), "utf8");
  assert.doesNotMatch(source, /RUNTIME_V2_REQUIRED_TOOL_SURFACE_EMPTY/);
  assert.doesNotMatch(source, /code:\s*"required_tool_missing"/);
});

test("covered replay restores original source without remaining an executable frontier", () => {
  const completeSource = [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    "truncated: false",
    "totalLines: 1",
    "totalChars: 12027",
    "returnedLines: 1-1",
    "returnedChars: 12027",
    "---CONTENT START---",
    "A".repeat(12_000),
    "COMPLETE_SOURCE_WINDOW_TAIL",
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "runtime system",
  }, {
    role: "user",
    content: "repair the complete objective",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-original",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-original",
    content: completeSource,
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-replay",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-replay",
    content: completeSource,
  }, {
    role: "assistant",
    content: "I will describe the same action instead of calling a tool.",
  }, {
    role: "system",
    content: "[runtime-v2 provider feedback: required_tool_missing]\nUse a tool.",
  }, {
    role: "system",
    content: "[runtime-v2 context: child:review]\nCHILD_HANDOFF_EVIDENCE",
  }];

  const canonicalLength = messages.length;
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["read-replay"]),
    sourceReadVersionsByToolCallId: new Map([
      ["read-original", {
        target: "src/main.js",
        version: "main-v1",
      }],
    ]),
  };
  const replayDecisionView =
    providerHistory.buildRuntimeV2DecisionView(
      messages.slice(0, 6),
      effects,
    );
  const decisionView =
    providerHistory.buildRuntimeV2DecisionView(messages, effects);

  assert.equal(messages.length, canonicalLength);
  assert.ok(messages.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-replay"
  ));
  assert.equal(replayDecisionView.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-replay"
  ), false,
    "a cache replay stays durable but must not remain as the next executable template once its real source is visible",
  );
  assert.ok(decisionView.some((message) =>
    message.role === "system" &&
    String(message.content).includes("CHILD_HANDOFF_EVIDENCE")
  ));
  assert.equal(
    replayDecisionView.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-original"
    ),
    true,
  );
  assert.equal(
    replayDecisionView
      .map((message) => String(message.content || ""))
      .join("\n")
      .split("COMPLETE_SOURCE_WINDOW_TAIL").length - 1,
    1,
  );
  const materialized =
    providerHistory.materializedRuntimeV2SourceCoverage(
      replayDecisionView,
      "/workspace",
      effects,
    );
  assert.equal(materialized.length, 1);
  assert.equal(materialized[0]?.target, "src/main.js");
  assert.equal(materialized[0]?.version, "main-v1");
  assert.equal(materialized[0]?.complete, true);
  assert.match(
    materialized[0]?.windows[0]?.content || "",
    /COMPLETE_SOURCE_WINDOW_TAIL/,
    "a cached replay must not replace the real read that grants mutation authority",
  );
  assert.match(
    decisionView.map((message) => String(message.content || "")).join("\n"),
    /runtime-v2 provider feedback/,
  );
});

test("a focused replay cannot evict the broader real source receipt it came from", () => {
  const canonicalSourceLines = Array.from(
    { length: 1000 },
    (_, index) => `source line ${index + 1}`,
  );
  canonicalSourceLines[0] = "ORIGINAL_COMPLETE_SOURCE";
  canonicalSourceLines[199] = "FOCUSED_REPLAY";
  const canonicalSource = canonicalSourceLines.join("\n");
  const sourceResult = (startLine, endLine, truncated) => {
    const body = canonicalSourceLines
      .slice(startLine - 1, endLine)
      .join("\n");
    return [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    `truncated: ${truncated}`,
    "totalLines: 1000",
    `totalChars: ${canonicalSource.length}`,
    `returnedLines: ${startLine}-${endLine}`,
    `returnedChars: ${body.length}`,
    "---CONTENT START---",
    body,
    "---CONTENT END---",
    ].join("\n");
  };
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the visible source.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-original",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-original",
    content: sourceResult(1, 1000, false),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-focused-replay",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({
          path: "src/main.js",
          start_line: 200,
          end_line: 300,
        }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-focused-replay",
    content: sourceResult(200, 300, true),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["read-focused-replay"]),
    sourceReadVersionsByToolCallId: new Map([[
      "read-original",
      { target: "src/main.js", version: "main-v1" },
    ]]),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );
  const original = String(view.find((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-original"
  )?.content || "");
  const replay = String(view.find((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-focused-replay"
  )?.content || "");
  assert.match(original, /ORIGINAL_COMPLETE_SOURCE/);
  assert.equal(
    replay,
    "",
    "a focused replay must not remain as an executable frontier after restoring its underpinning real source",
  );
  assert.equal(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/workspace",
      effects,
    )[0]?.complete,
    true,
  );
});

test("a replay restores its same-boundary real source after workset eviction", () => {
  const sourceResult = (path, version, source) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${source.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${source.length}`,
    "---CONTENT START---",
    source,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the current source.",
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-main-original",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main-original",
    content: sourceResult(
      "src/main.js",
      "main-v1",
      "MAIN_UNIQUE_SOURCE",
    ),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-unrelated",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/unrelated.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-unrelated",
    content: sourceResult(
      "src/unrelated.js",
      "unrelated-v1",
      "UNRELATED_DISTINCT_SOURCE",
    ),
  }, {
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "read-main-replay",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "read-main-replay",
    content: sourceResult(
      "src/main.js",
      "main-v1",
      "MAIN_UNIQUE_SOURCE",
    ),
  }];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(["read-main-replay"]),
    sourceReadVersionsByToolCallId: new Map([
      ["read-main-original", {
        target: "src/main.js",
        version: "main-v1",
      }],
      ["read-unrelated", {
        target: "src/unrelated.js",
        version: "unrelated-v1",
      }],
    ]),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );

  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-main-original"
  ), true);
  assert.equal(
    view.some((message) =>
      message.role === "tool" &&
      message.tool_call_id === "read-main-replay"
    ),
    false,
    "the replay restores the real source but does not survive as an executable frontier",
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-replay-restores-real-source",
      effects,
    ).map((entry) => ({
      target: entry.target,
      version: entry.version,
      complete: entry.complete,
    })),
    [{
      target: "src/main.js",
      version: "main-v1",
      complete: true,
    }],
  );
});

test("Execute budgets the editable source list with the retained receipts, even after a long investigation", () => {
  const { createRuntimeV2ExecuteRequestAssembler } = loadTs("src/store/runtime/executionProviderRequestContext.ts");
  const { estimateMessagesTokens } = loadTs("src/lib/contextTrim.ts");
  const facts = loadTs("src/store/runtime/executionProviderEffectFacts.ts").deriveRuntimeV2ProviderEffectFacts(null);
  const inputBudget = 4_000;
  const toolSchemaTokens = 1_000;
  const objective = { role: "user", content: "Repair the renderer and verify it", runtimeTurnId: "turn" };
  const messages = [{ role: "system", content: "[MAIN RUNTIME V2] Review writes" }, objective];
  for (let i = 0; i < 90; i++) {
    const id = "read-" + i;
    const target = `src/components/shared/Library/Modules/Client/renderer/common/subdirectory/scene/file-${i}.ts`;
    facts.sourceReadVersionsByToolCallId.set(id, { target, version: "v-" + i });
    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id, type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: target }) } }] },
      { role: "tool", tool_call_id: id, content: `export const entry${i} = true;` },
    );
  }
  const instruction = coverage => ({
    role: "system",
    content: providerRequest.providerModeInstruction({ payload: { mode: "execute" } }, "", {
      hasReadFile: true, hasMutation: true, hasMaterializedSourceEvidence: !!coverage.length,
      materializedSourceCoverage: coverage,
    }),
  });
  const assemble = createRuntimeV2ExecuteRequestAssembler({
    workspace: "/fixture", contextLimit: 8192, inputBudget, maxOutputTokens: 2048, toolSchemaTokens,
    providerEffectFacts: facts, preferWorkset: false, pruneStaleExamplesForAlternativeRecovery: false,
    decisionInstructionFor: instruction, protocolInstructions: [], visualMessages: [],
    projectHistory: values => values, measureMessages: estimateMessagesTokens, clearCoverage: () => {},
  });
  const result = assemble(messages);
  assert.equal(result.tokens, estimateMessagesTokens(result.messages) + toolSchemaTokens);
  assert.ok(result.tokens <= inputBudget);
  assert.deepEqual(result.standard.slice(0, 2), messages.slice(0, 2));
  assert.deepEqual(result.standard.slice(-2), messages.slice(-2));
  const ids = result.standard.filter(m => m.role === "tool").map(m => m.tool_call_id);
  assert.ok(ids.length > 1 && ids.length < 90);
  assert.deepEqual(result.coverage.map(item => item.target), ids.map(id => facts.sourceReadVersionsByToolCallId.get(id).target));
  assert.deepEqual(result.messages.at(-1), instruction(result.coverage));
  assert.throws(() => assemble([...messages, { ...objective, content: "x".repeat(30_000) }]), /RUNTIME_CONTEXT_BUDGET_EXCEEDED/);

  // The next batch needs room for its own receipt, not all the older ones.
  const { buildRuntimeV2NextRequestReadBudget } = loadTs("src/store/runtime/executionNextRequestBudget.ts");
  const { allocateRuntimeV2BatchReadBudget } = loadTs("src/store/runtime/executionBatchReadBudget.ts");
  const nextRequestReadBudget = buildRuntimeV2NextRequestReadBudget({
    ports: {}, live: { latestProviderRequestSourceCoverage: result.coverage },
    command: { payload: { mode: "execute" } }, providerTools: ["read_file", "write_file"].map(name => ({ function: { name } })),
    canonicalDecisionConversation: messages, providerEffectFacts: facts, aggregate: null,
    budget: { contextLimit: 8192, readWindowChars: 2000 }, inputBudget, toolSchemaTokens,
    decisionBase: { aggregate: null, phaseLanguage: "en", projectValidationCommands: [],
      executionContractAdvance: {}, validationCorrection: {}, preferredValidation: "", gameViewInstruction: () => "" },
    decisionInstructionFor: instruction, concludeInstructions: [], gameView: { messages: [] },
    projectHistory: values => values, measureMessages: estimateMessagesTokens,
  });
  const call = { id: "new", name: "read_file", arguments: { path: "src/new.ts" } };
  const visibleText = "Details ".repeat(500);
  const { admittedReadWindowChars } = allocateRuntimeV2BatchReadBudget({
    selectedCalls: [call], discardedCalls: [], freshReadCalls: new Set([call]), coveredReadReceipts: new Map(),
    providerResult: { visibleText }, nextRequestReadBudget, staticReadWindowChars: 2000,
  });
  assert.ok(admittedReadWindowChars > 0);
  facts.sourceReadVersionsByToolCallId.set(call.id, { target: call.arguments.path, version: "new" });
  const next = assemble([...messages,
    { role: "assistant", content: visibleText, tool_calls: [{ id: call.id, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] },
    { role: "tool", tool_call_id: call.id, content: "x".repeat(admittedReadWindowChars) },
  ]);
  assert.ok(next.tokens <= inputBudget && next.coverage.length < result.coverage.length);
  assert.ok(next.coverage.some(item => item.target === call.arguments.path));
});

test("under budget pressure intact older sources fill spare room after the active work", () => {
  const facts = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderEffectFacts.ts"))
    .deriveRuntimeV2ProviderEffectFacts(null);
  const pair = (id, name, target, content, version) => {
    if (version) facts.sourceReadVersionsByToolCallId.set(id, { target, version });
    return [
      { role: "assistant", content: "", tool_calls: [{ id, type: "function",
        function: { name, arguments: JSON.stringify({ path: target }) } }] },
      { role: "tool", tool_call_id: id, content },
    ];
  };
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2]" },
    { role: "user", content: "Update the library", runtimeTurnId: "turn" },
    ...pair("noise", "grep_search", ".", "x".repeat(2_000)),
    ...pair("same-old", "read_file", "first.ts", "superseded", "old"),
    ...pair("older", "read_file", "first.ts", "a".repeat(140), "latest"),
    ...pair("stale", "read_file", "changed.ts", "stale", "before"),
    ...pair("background", "read_file", "second.ts", "b".repeat(220), "second"),
    ...pair("mutation", "apply_patch", "changed.ts", "applied"),
    ...pair("active", "read_file", "last.ts", "c".repeat(200), "last"),
  ];
  facts.committedMutationTargetsByToolCallId.set("mutation", ["changed.ts"]);
  const measureMessages = values => values.reduce((sum, msg) => sum + msg.content.length, 0);
  const bounded = inputBudget => {
    const view = providerHistory.boundRuntimeV2ProviderConversation(messages, {
      contextLimit: 32_768, reservedOutputTokens: 4096, inputBudget, measureMessages,
    }, facts);
    assert.ok(measureMessages(view) <= inputBudget);
    const ids = view.filter(msg => msg.role === "tool").map(msg => msg.tool_call_id);
    assert.deepEqual(ids, view.flatMap(msg => msg.tool_calls?.map(call => call.id) || []));
    return ids;
  };
  assert.deepEqual(bounded(800), ["older", "background", "mutation", "active"]);
  assert.deepEqual(bounded(420), ["older", "mutation", "active"]);
  assert.deepEqual(bounded(260), ["mutation", "active"]);
  facts.invalidatedSourceReadToolCallIds.add("older");
  assert.ok(!bounded(800).includes("older"));
});

test("a partially retained source batch can restore its siblings without duplicating the assistant message", () => {
  const facts = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderEffectFacts.ts"))
    .deriveRuntimeV2ProviderEffectFacts(null);
  const batch = entries => {
    const tool_calls = Object.keys(entries).map(id => {
      const target = id + ".ts";
      facts.sourceReadVersionsByToolCallId.set(id, { target, version: id });
      return { id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: target }) } };
    });
    return [{ role: "assistant", content: "", tool_calls }, ...Object.entries(entries).map(
      ([tool_call_id, content]) => ({ role: "tool", tool_call_id, content }))];
  };
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2]" },
    { role: "user", content: "Update the library", runtimeTurnId: "turn" },
    ...batch({ unrelated: "n".repeat(2000) }),
    ...batch({ helper: "function resolveWidget() {}", config: "v".repeat(130) }),
    ...batch({ caller: "resolveWidget()" }),
  ];
  const bounded = inputBudget => {
    const measureMessages = values => values.reduce((sum, msg) => sum + msg.content.length, 0);
    const view = providerHistory.boundRuntimeV2ProviderConversation(messages, {
      contextLimit: 32768, reservedOutputTokens: 4096, inputBudget, measureMessages,
    }, facts);
    assert.ok(measureMessages(view) <= inputBudget);
    const batches = view.filter(msg => msg.tool_calls).map(msg => msg.tool_calls.map(call => call.id));
    assert.deepEqual(view.filter(msg => msg.role === "tool").map(msg => msg.tool_call_id), batches.flat());
    return batches;
  };
  assert.deepEqual(bounded(125), [["helper"], ["caller"]]);
  assert.deepEqual(bounded(350), [["helper", "config"], ["caller"]]);
  facts.invalidatedSourceReadToolCallIds.add("config");
  assert.deepEqual(bounded(350), [["helper"], ["caller"]]);
});

test("alternating cached source recovery converges to one bounded multi-file workset", () => {
  const sourceResult = (path, version, source) => [
    "READ_FILE_RESULT",
    `path: ${path}`,
    `contentVersion: ${version}`,
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${source.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${source.length}`,
    "---CONTENT START---",
    source,
    "---CONTENT END---",
  ].join("\n");
  const readPair = (id, path, version, source) => [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id,
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: id,
    content: sourceResult(path, version, source),
  }];
  const messages = [{
    role: "system",
    content: "[MAIN RUNTIME V2]",
  }, {
    role: "user",
    runtimeTurnId: "turn",
    content: "Repair the editor and backend file lifecycle together.",
  },
  ...readPair(
    "read-editor-original",
    "src/components/editor.js",
    "editor-v1",
    "EDITOR_DISTINCT_SOURCE",
  ),
  ...readPair(
    "read-backend-original",
    "src-tauri/src/main.rs",
    "backend-v1",
    "BACKEND_DISTINCT_SOURCE",
  ),
  ...readPair(
    "read-editor-replay",
    "src/components/editor.js",
    "editor-v1",
    "EDITOR_DISTINCT_SOURCE",
  ),
  ...readPair(
    "read-backend-replay",
    "src-tauri/src/main.rs",
    "backend-v1",
    "BACKEND_DISTINCT_SOURCE",
  )];
  const effects = {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set([
      "read-editor-replay",
      "read-backend-replay",
    ]),
    sourceReadVersionsByToolCallId: new Map([
      ["read-editor-original", {
        target: "src/components/editor.js",
        version: "editor-v1",
      }],
      ["read-backend-original", {
        target: "src-tauri/src/main.rs",
        version: "backend-v1",
      }],
    ]),
  };

  const view = providerHistory.buildRuntimeV2DecisionView(
    messages,
    effects,
  );
  assert.deepEqual(
    providerHistory.materializedRuntimeV2SourceCoverage(
      view,
      "/tmp/runtime-v2-alternating-source-recovery",
      effects,
    ).map((entry) => entry.target).sort(),
    ["src-tauri/src/main.rs", "src/components/editor.js"].sort(),
    "replaying two evicted sources must converge instead of alternating which source is visible",
  );
  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-editor-replay"
  ), false);
  assert.equal(view.some((message) =>
    message.role === "tool" &&
    message.tool_call_id === "read-backend-replay"
  ), false);

  // A follow-up can refer to an earlier proposal. Under pressure, the
  // receipt answering a fresh cache hit may be older than a related read.
  const proposal = { role: "assistant", content: "Move the shared lifecycle into the backend." };
  const related = readPair("read-related", "src/shared.js", "shared-v1",
    "EDITOR_DISTINCT_SOURCE BACKEND_DISTINCT_SOURCE " + "padding ".repeat(250));
  effects.sourceReadVersionsByToolCallId.set("read-related", {
    target: "src/shared.js", version: "shared-v1",
  });
  const followUp = [
    messages[0], { role: "user", content: "Suggest a change." }, proposal,
    ...messages.slice(1, 4), ...related, ...messages.slice(4),
  ];
  const measureMessages = items => items.reduce((sum, item) => sum + item.content.length, 0);
  const projected = providerHistory.buildRuntimeV2DecisionView(followUp, effects);
  assert.ok(projected.includes(proposal));
  assert.ok(projected.some(item => item.tool_call_id === "read-related"));
  const inputBudget = measureMessages(projected) - measureMessages(related);
  const bounded = providerHistory.boundRuntimeV2ProviderConversation(followUp, {
    inputBudget, contextLimit: 4096, reservedOutputTokens: 512, measureMessages,
  }, effects);
  assert.ok(measureMessages(bounded) <= inputBudget);
  assert.deepEqual(bounded.filter(item => item.role === "tool").map(item => item.tool_call_id),
    ["read-editor-original", "read-backend-original"]);
  assert.ok(bounded.includes(proposal));
  assert.deepEqual(bounded.flatMap(item => item.tool_calls?.map(call => call.id) ?? []),
    ["read-editor-original", "read-backend-original"]);
});

test("a text-envelope fallback does not become sticky Turn capability state", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();

  assert.equal("lastProviderTransport" in live, false);
  assert.equal(
    typeof providerContext.providerProfileForProvenToolTransport,
    "undefined",
  );
});

test("Gemini stays on the truthful envelope lane until native tools round-trip", () => {
  const cloudState = (protocol, toolProtocol = "auto") => ({
    config: {
      activeProfile: "cloud",
      cloudExperimentalLoginEnabled: false,
      cloud: {
        endpoint: "https://example.invalid",
        apiKey: "test",
        model: "test-model",
        provider: protocol,
        protocol,
        apiFormat: "chat_completions",
        toolProtocol,
      },
    },
  });
  const geminiAuto = providerContext.baseProviderProfile(
    cloudState("gemini"),
  );
  const geminiExplicitNative = providerContext.baseProviderProfile(
    cloudState("gemini", "native"),
  );
  const openAiAuto = providerContext.baseProviderProfile(
    cloudState("openai"),
  );
  const explicitXml = providerContext.baseProviderProfile(
    cloudState("openai", "xml"),
  );

  assert.equal(geminiAuto.nativeTools, false);
  assert.equal(geminiExplicitNative.nativeTools, false);
  assert.equal(openAiAuto.nativeTools, true);
  assert.equal(explicitXml.nativeTools, false);
  assert.equal(
    runtime.selectNextProviderTransportAttempt(geminiAuto, {
      actionKey: "gemini-required-action",
      attempted: [],
    })?.variant,
    "text_envelope",
  );
});

test("finite validation rejects observers and services but accepts a real test", () => {
  assert.equal(
    authorization.finiteValidationCommandRejection("npm test"),
    null,
  );
  assert.equal(
    authorization.finiteValidationCommandRejection("cat src/main.js")
      .reasonCode,
    "finite_validation_contract_required",
  );
  assert.equal(
    authorization.finiteValidationCommandRejection("npm run dev")
      .reasonCode,
    "finite_validation_contract_required",
  );

});

test("child scope remains read-only and relative to its declared paths", () => {
  const job = { allowedPaths: ["src/components"] };
  assert.equal(
    subagentScopes.childScopeAllows(
      job,
      { path: "src/components/editor.js" },
    ),
    true,
  );
  assert.equal(
    subagentScopes.childScopeAllows(job, { path: "src/main.js" }),
    false,
  );
  assert.equal(
    subagentScopes.childScopeAllows(job, { path: "../secret" }),
    false,
  );
});

test("implementation children receive scoped readers and mutation tools but not final validators", () => {
  const tools = subagentPolicy.runtimeV2ChildTools({
    taskKind: "implement",
    accessMode: "write",
  }).map((definition) => definition.function.name);
  assert.ok(tools.includes("read_file"));
  assert.ok(tools.includes("replace_in_file"));
  assert.ok(tools.includes("write_file"));
  assert.ok(tools.includes("apply_patch"));
  assert.ok(tools.includes("delete_workspace_path"));
  assert.equal(tools.includes("run_command"), false);
  assert.equal(tools.includes("browser_evaluate"), false);
});

test("late child handoff includes current parent context without unrelated paths", () => {
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "parent-main",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }, {
      id: "unrelated",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "docs/private.md" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "parent-main",
    content: "saveActiveFile(currentFile)",
  }, {
    role: "tool",
    tool_call_id: "unrelated",
    content: "unrelated content",
  }];
  const { context: capsule } = subagentContext.buildRuntimeV2SubagentContextCapsule({
    aggregate: {
      phase: "validating",
      objective: {
        text: "Repair save behavior",
        acceptanceCriteria: ["Opening stays clean"],
        acceptanceCriterionIds: ["criterion-save"],
      },
      workPlan: null,
      sealedWorkPlan: null,
      evidence: [{
        id: "E-source",
        kind: "source",
        target: "src/main.js",
        version: "main-v1",
      }, {
        id: "E-mutation",
        kind: "mutation",
        target: "src/main.js",
        version: "main-v2",
      }],
    },
    job: {
      taskKind: "review",
      allowedPaths: ["src"],
    },
    messages,
    effectFacts: {
      committedMutationTargetsByToolCallId: new Map(),
      replayedToolCallIds: new Set(),
      sourceReadVersionsByToolCallId: new Map([
        ["parent-main", {
          target: "src/main.js",
          version: "main-v1",
        }],
        ["unrelated", {
          target: "docs/private.md",
          version: "docs-v1",
        }],
      ]),
      failedValidationToolCallIds: new Set(),
      rejectedActionIdentities: new Set(),
    },
  });
  assert.match(capsule, /Repair save behavior/);
  assert.match(capsule, /saveActiveFile/);
  assert.match(capsule, /E-mutation/);
  assert.doesNotMatch(capsule, /unrelated content/);
});

test("child handoff keeps complete canonical source windows when the run budget allows", () => {
  const completeContent = `${"A".repeat(22_000)}COMPLETE_PARENT_WINDOW_TAIL`;
  const completeWindow = [
    "READ_FILE_RESULT",
    "path: src/main.js",
    "contentVersion: main-v1",
    "truncated: false",
    "totalLines: 1",
    `totalChars: ${completeContent.length}`,
    "returnedLines: 1-1",
    `returnedChars: ${completeContent.length}`,
    "---CONTENT START---",
    completeContent,
    "---CONTENT END---",
  ].join("\n");
  const messages = [{
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "parent-complete-main",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "src/main.js" }),
      },
    }],
  }, {
    role: "tool",
    tool_call_id: "parent-complete-main",
    content: completeWindow,
  }];
  const build = inputBudget => subagentContext.buildRuntimeV2SubagentContextCapsule({
    aggregate: {
      phase: "acting",
      objective: {
        text: "Repair save behavior",
        acceptanceCriteria: ["Opening stays clean"],
        acceptanceCriterionIds: ["criterion-save"],
      },
      workPlan: null,
      sealedWorkPlan: null,
      evidence: [
        { id: "stale", kind: "source", target: "src/main.js", version: "old" },
        { id: "current", kind: "source", target: "src/main.js", version: "main-v1" },
        { id: "elsewhere", kind: "source", target: "other.js", version: "main-v1" },
      ],
    },
    job: {
      taskKind: "explore",
      allowedPaths: ["src"],
    },
    messages,
    effectFacts: {
      committedMutationTargetsByToolCallId: new Map(),
      replayedToolCallIds: new Set(),
      sourceReadVersionsByToolCallId: new Map([[
        "parent-complete-main",
        { target: "src/main.js", version: "main-v1" },
      ]]),
      failedValidationToolCallIds: new Set(),
      rejectedActionIdentities: new Set(),
    },
    contextBudget: { inputBudget },
  });

  const { context: capsule, sourceTargets, inheritedEvidence, sourceCoverage } = build(100_000);
  assert.deepEqual(sourceTargets, ["src/main.js"]);
  assert.equal(sourceCoverage.length, 1);
  assert.equal(sourceCoverage[0].windows[0].content, completeContent);
  assert.deepEqual(inheritedEvidence.map(entry => entry.id), ["current"]);
  assert.deepEqual(JSON.parse(capsule).parentEvidenceCatalog, [{ ...inheritedEvidence[0], id: "parent:current" }]);
  const omitted = build(1_000);
  assert.deepEqual(omitted.sourceTargets, []);
  assert.deepEqual(omitted.sourceCoverage, []);
  assert.deepEqual(omitted.inheritedEvidence, []);
  assert.doesNotMatch(omitted.context, /COMPLETE_PARENT_WINDOW_TAIL/);
  assert.match(capsule, /source:src\/main\.js:main-v1/);
  assert.match(capsule, /COMPLETE_PARENT_WINDOW_TAIL/);
  assert.doesNotMatch(capsule, /parent-context-truncated/);
});

function admittedBaselineFixture(workspace) {
  return {
    kind: "project_baseline_context", schemaVersion: 1, parserVersion: 1,
    workspace: { canonicalPath: workspace, identity: `owner:${workspace}`, vcs: null },
    limits: {}, anchors: [], topology: [{ path: "src", kind: "directory" }],
    facts: {
      languages: [{ name: "TypeScript", provenance: { path: "src/main.ts", selector: "file_extension", contentHash: "path-sha256-main" } }],
      packageManagers: [], runtimes: [], scripts: [],
    },
    omissions: [], diagnostics: [],
    truncated: { anchors: false, topology: false, scripts: false },
    fingerprints: { anchors: "anchors", topology: "topology", facts: "facts", overall: "project-baseline-sha256-fixture" },
  };
}

test("child baseline orientation replaces only a duplicate overview while retaining source and task authority", () => {
  const source = "COMPLETE_SOURCE_FOR_CHILD";
  const messages = [{
    role: "system", content: "[runtime-v2 context: workspace-overview]\nUNRELATED_ENTIRE_PROJECT_TREE",
  }, {
    role: "system", content: "[runtime-v2 context: approved-work-plan]\nAPPROVED_PARENT_SCOPE",
  }, {
    role: "assistant", content: "", tool_calls: [{
      id: "read-child-source", type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: "src/main.ts" }) },
    }],
  }, {
    role: "tool", tool_call_id: "read-child-source",
    content: `READ_FILE_RESULT\npath: src/main.ts\ncontentVersion: main-v1\ntruncated: false\ntotalLines: 1\ntotalChars: ${source.length}\nreturnedLines: 1-1\nreturnedChars: ${source.length}\n---CONTENT START---\n${source}\n---CONTENT END---`,
  }];
  for (const baselineWorkspace of [null, "/fixture/", "/another-workspace"]) {
    const { context: capsule } = subagentContext.buildRuntimeV2SubagentContextCapsule({
      aggregate: {
        phase: "observing", objective: { text: "Explain the current project", acceptanceCriteria: ["Only the requested overview"], acceptanceCriterionIds: ["overview"] },
        workPlan: null, sealedWorkPlan: null,
        evidence: [{ id: "E-source", kind: "source", target: "src/main.ts", version: "main-v1" }],
      },
      job: { taskKind: "explore", allowedPaths: ["src"] },
      messages, workspace: "/fixture",
      projectBaselineContext: baselineWorkspace ? admittedBaselineFixture(baselineWorkspace) : null,
      effectFacts: {
        committedMutationTargetsByToolCallId: new Map(), replayedToolCallIds: new Set(),
        sourceReadVersionsByToolCallId: new Map([["read-child-source", { target: "src/main.ts", version: "main-v1" }]]),
        failedValidationToolCallIds: new Set(), rejectedActionIdentities: new Set(),
      },
    });
    assert.match(capsule, /Explain the current project/);
    assert.match(capsule, /Only the requested overview/);
    assert.match(capsule, /APPROVED_PARENT_SCOPE/);
    assert.match(capsule, /COMPLETE_SOURCE_FOR_CHILD/);
    assert.match(capsule, /E-source/);
    if (baselineWorkspace === "/fixture/") assert.doesNotMatch(capsule, /UNRELATED_ENTIRE_PROJECT_TREE/);
    else assert.match(capsule, /UNRELATED_ENTIRE_PROJECT_TREE/, "missing or foreign baseline cannot replace current orientation");
  }
});

test("read-only production history uses only the captured workspace baseline and preserves the user's scope", () => {
  const userPrompt = "Explain the project purpose; leave the design review for later.";
  for (const baselineWorkspace of ["/fixture/", "/another-workspace"]) {
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    const request = providerHistory.providerHistory(live, {
      get: () => ({ config: {}, conversationTurns: [{ id: "turn", userPrompt }], agentMessages: [{ role: "user", runtimeTurnId: "turn", content: userPrompt }] }),
      context: { turnId: "turn", runWorkspace: "/fixture", phaseLanguage: "en", runtimeRunIntent: "summarize", projectBaselineContext: admittedBaselineFixture(baselineWorkspace) },
      live,
    });
    assert.equal(request.messages.find(message => message.role === "user")?.content, userPrompt);
    assert.match(request.messages[0].content, /requested deliverable and depth/i);
    if (baselineWorkspace === "/fixture/") assert.match(request.messages[0].content, /PROJECT BASELINE FACTS/);
    else assert.doesNotMatch(request.messages[0].content, /PROJECT BASELINE FACTS/);
  }
});

test("pnpm workspace selection cannot pass without matching projects or scripts", () => {
  const { analyzeValidationCommand } = loadTs("src/lib/validationContract.ts");
  const spec = analyzeValidationCommand("pnpm --filter @app/desktop build").spec;
  assert.equal(spec.kind, "finite_command");
  const passed = result => evidence.isRuntimeV2ValidationPassed("run_command", { exitCode: 0, ...result }, spec);
  assert.equal(passed({ stdout: "No projects matched the filters in /repo" }), false);
  assert.equal(passed({ stderr: "No projects had any of the scripts build" }), false);
  assert.equal(passed({ stdout: "built in 125ms" }), true);
});

test("browser validation requires passed assertions and no page errors", () => {
  const passed = {
    success: true,
    actions: [{
      id: "open",
      kind: "click",
      target: "#open",
      ok: true,
    }],
    assertions: [{
      kind: "visible",
      target: "#editor",
      passed: true,
      afterActionId: "open",
      causallyLinked: true,
    }],
    pageErrors: [],
    consoleErrors: [],
  };
  assert.equal(
    evidence.isRuntimeV2ValidationPassed(
      "browser_evaluate",
      JSON.stringify(passed),
    ),
    true,
  );
  assert.equal(
    evidence.isRuntimeV2ValidationPassed(
      "browser_evaluate",
      JSON.stringify({
        ...passed,
        pageErrors: ["ReferenceError"],
      }),
    ),
    false,
  );
});

test("one-Turn consent reaches browser execution while desktop control still requires per-call approval", async () => {
  assert.equal(
    executionToolDefinitions.runtimeV2ToolDefinitions()
      .some((definition) => definition.function.name === "computer_use"),
    true,
    "desktop control is discoverable, with independent per-call approval",
  );
  const request = "Use the actual desktop keyboard in MAIN and verify the dialog opens.";
  const turn = { workspaceKey: "/tmp/runtime-v2-browser-authorization", sessionKey: "desktop-permission",
    sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
  const state = {
    config: {},
    currentTurnExecutionConsent: {
      turnId: "turn",
      granted: true,
    },
    approvedLocalFileReadPaths: [],
    webSearchEnabled: false,
  };
  const ports = {
    get: () => state,
    context: {
      turnId: "turn",
      runSessionKey: turn.sessionKey,
      runWorkspace: "/tmp/runtime-v2-browser-authorization",
    },
    live: {
      authorization: authorization.createRuntimeV2ExecutionAuthorization(
        state,
      ),
    },
  };

  const browser = await authorization.authorizeToolForCurrentTurn(
    ports,
    "browser_evaluate",
    { url: "http://127.0.0.1:5173" },
  );
  assert.equal(browser.allowed, true);

  const desktop = await authorization.authorizeToolForCurrentTurn(
    ports,
    "computer_use",
    { app_name: "MAIN" },
  );
  assert.equal(desktop.allowed, false);
  assert.equal(desktop.approvalRequired, undefined);
  const aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 0, eventId: "admitted-desktop", at: 1,
    type: "turn.admitted", strategy: "execute", turn, objective: request, desktopValidationRequested: true,
    constraints: [], acceptanceCriteria: [request],
  });
  state.runtimeV2Checkpoints = { turn: runtime.createRuntimeV2Checkpoint({ revision: 1, aggregate, updatedAt: 1 }) };
  const allowedOnce = await authorization.authorizeToolForCurrentTurn(ports, "computer_use", {
    app_name: "MAIN", actions: "press: Enter", checks: "dialog: visible",
  });
  assert.equal(allowedOnce.allowed, false);
  assert.equal(allowedOnce.approvalRequired, true);
  assert.match(allowedOnce.reason || "", /审批|approval/i);
});

test("external local read approval preserves the execution boundary flag", async () => {
  const externalPath = "/tmp/runtime-v2-outside/main-debug.log";
  const workspace = "/tmp/runtime-v2-workspace";
  const state = {
    config: {},
    currentTurnExecutionConsent: null,
    approvedLocalFileReadPaths: [],
    webSearchEnabled: false,
  };
  const ports = {
    get: () => state,
    context: {
      turnId: "turn",
      runWorkspace: workspace,
    },
    live: {
      authorization: authorization.createRuntimeV2ExecutionAuthorization(
        state,
      ),
    },
  };

  const pending = await authorization.authorizeToolForCurrentTurn(
    ports,
    "read_file",
    { path: externalPath },
  );
  assert.equal(pending.allowed, false);
  assert.equal(pending.approvalRequired, true);
  assert.equal(pending.risk, "local_file_read");
  assert.equal(pending.localFileReadPath, externalPath);
  assert.equal(pending.allowExternalLocalRead, false);

  state.approvedLocalFileReadPaths = [externalPath];
  const approved = await authorization.authorizeToolForCurrentTurn(
    ports,
    "read_file",
    { path: externalPath },
  );
  assert.equal(approved.allowed, true);
  assert.equal(approved.allowExternalLocalRead, true);
});

test("a structured child report can cite inherited or new real evidence only", () => {
  const inheritedEvidence = [{
    id: "E-parent",
    kind: "source",
    target: "src/main.js",
    version: "v1",
  }];
  const report = runtime.compileRuntimeV2SubagentReport({
    evidence: [],
    inheritedEvidence,
    draft: {
      summary: "The save path is preserved.",
      findings: [{
        statement: "The save path is preserved.",
        evidence_ids: ["E-parent"],
      }],
      unresolved: [],
    },
  });
  assert.equal(
    runtime.validateRuntimeV2SubagentReport({
      report,
      evidence: [],
      inheritedEvidence,
    }),
    true,
  );
  assert.throws(() => runtime.compileRuntimeV2SubagentReport({
    evidence: [],
    inheritedEvidence,
    draft: {
      summary: "Invented finding.",
      findings: [{
        statement: "Invented finding.",
        evidence_ids: ["E-invented"],
      }],
      unresolved: [],
    },
  }), /evidence_unknown/);
});

test("ordinary child text must explicitly cite evidence before Runtime compiles a completed report", () => {
  const evidence = [{
    id: "child:review-1:E1",
    kind: "subagent",
    target: "src/main.js",
    version: "v2",
  }];
  assert.throws(() => runtime.compileRuntimeV2SubagentTextReport({
    summary: "The save path looks correct.",
    evidence,
  }), /finding_incomplete/);

  const report = runtime.compileRuntimeV2SubagentTextReport({
    summary:
      "The save path is correct according to child:review-1:E1.",
    evidence,
  });
  assert.deepEqual(
    report.findings[0].evidenceIds,
    ["child:review-1:E1"],
  );
});

test("ordinary child text matches exact evidence ids at citation delimiters", () => {
  const evidence = [{
    id: "child:review-1:E1",
    kind: "subagent",
    target: "src/main.js",
    version: "v1",
  }, {
    id: "child:review-1:E10",
    kind: "subagent",
    target: "src/save.js",
    version: "v10",
  }];

  const longerIdReport = runtime.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed (child:review-1:E10), with no other citation.",
    evidence,
  });
  assert.deepEqual(
    longerIdReport.findings[0].evidenceIds,
    ["child:review-1:E10"],
  );

  const punctuationReport = runtime.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed “child:review-1:E1”.",
    evidence,
  });
  assert.deepEqual(
    punctuationReport.findings[0].evidenceIds,
    ["child:review-1:E1"],
  );
});

test("requestRuntimeV2ProviderOnce appends prompt frontier conclude instruction when mode is conclude", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const originalStream = streaming.streamChatCompletion;
  let capturedMessages = [];
  streaming.streamChatCompletion = async (messages) => {
    capturedMessages = messages;
    return {
      content: "Final markdown answer.",
      semanticContent: "Final markdown answer.",
      visibleText: "Final markdown answer.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: null,
      diagnostics: [],
    };
  };

  try {
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    live.messages = [
      { role: "system", content: "[MAIN RUNTIME V2] instructions" },
      { role: "user", content: "What is the analysis?" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "File content here" },
    ];
    const command = {
      kind: "request_model",
      phase: "finalizing",
      run: { turnId: "t1", runId: "r1" },
      payload: { mode: "conclude", conclusionKind: "read_only" },
    };
    const ports = {
      get: () => ({
        agentMessages: [],
        conversationTurns: [],
        config: {
          activeProfile: "local",
          local: {
            endpoint: "http://localhost:11434",
            apiKey: "",
            model: "test-model",
            contextLimit: 32000,
            provider: "ollama",
            toolProtocol: "native",
          },
        },
      }),
      context: {
        turnId: "t1",
        runtimeContextBudget: null,
        runWorkspace: "/fixture",
        phaseLanguage: "en",
      },
      live,
      logStoreEvent: () => {},
    };

    try {
      await providerRequest.requestRuntimeV2ProviderOnce({
        live,
        ports,
        command,
        tools: [],
        textEnvelope: false,
        toolChoice: null,
        signal: new AbortController().signal,
      });
    } catch (err) {
      throw new Error("CAUGHT: " + (err && err.stack ? err.stack : String(err)));
    }

    const lastMsg = capturedMessages[capturedMessages.length - 1];
    assert.equal(lastMsg.role, "user");
    assert.equal(
      lastMsg.content,
      "Tools are closed. Answer from the available evidence in the user's requested language and format."
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
  }
});

test("requestRuntimeV2ProviderOnce in conclude mode with context budget preserves user conversation and appends frontier conclude instruction", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const originalStream = streaming.streamChatCompletion;
  let capturedMessages = [];
  streaming.streamChatCompletion = async (messages) => {
    capturedMessages = messages;
    return {
      content: "Final markdown answer.",
      semanticContent: "Final markdown answer.",
      visibleText: "Final markdown answer.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: null,
      diagnostics: [],
    };
  };

  try {
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    live.messages = [
      { role: "system", content: "[MAIN RUNTIME V2] instructions" },
      { role: "user", content: "Old question from turn 1" },
      { role: "assistant", content: "Old answer from turn 1" },
      { role: "user", content: "What is the analysis for fund 020629?" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "Receipt data ".repeat(150) },
    ];
    const command = {
      kind: "request_model",
      phase: "finalizing",
      run: { turnId: "t1", runId: "r1" },
      payload: { mode: "conclude", conclusionKind: "read_only" },
    };
    const ports = {
      get: () => ({
        agentMessages: [],
        conversationTurns: [],
        config: {
          activeProfile: "local",
          local: {
            endpoint: "http://localhost:11434",
            apiKey: "",
            model: "test-model",
            contextLimit: 32000,
            provider: "ollama",
            toolProtocol: "native",
          },
        },
      }),
      context: {
        turnId: "t1",
        runtimeContextBudget: {
          contextLimit: 16000,
          outputBudget: 2000,
        },
        runWorkspace: "/fixture",
        phaseLanguage: "en",
      },
      live,
      logStoreEvent: () => {},
    };

    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command,
      tools: [],
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });

    // The user's original query MUST NOT have been evicted by the conclude instruction!
    const userQueries = capturedMessages.filter((msg) => msg.role === "user" && msg.content.includes("020629"));
    assert.equal(userQueries.length, 1, "original user query must remain in context");

    // The last message must be the prompt frontier conclude instruction
    const lastMsg = capturedMessages[capturedMessages.length - 1];
    assert.equal(lastMsg.role, "user");
    assert.equal(
      lastMsg.content,
      "Tools are closed. Answer from the available evidence in the user's requested language and format."
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
  }
});

function twoBatchCommandHistory() {
  const batch = (prefix, commands, outputs) => [{
    role: "assistant", content: `${prefix} command batch`, reasoning_content: `${prefix} reasoning`,
    tool_calls: commands.map((command, index) => ({
      id: `${prefix}-${index}`, type: "function",
      function: { name: "run_command", arguments: JSON.stringify({ command }) },
    })),
  }, ...outputs.map((content, index) => ({ role: "tool", tool_call_id: `${prefix}-${index}`, content }))];
  return [
    { role: "system", content: "[MAIN RUNTIME V2] Keep original command output." },
    { role: "user", runtimeTurnId: "t1", content: "Run the four commands and report their original output." },
    ...batch("first", ["example --version", "example status --format json"], [
      "exitCode: 0\n1.0.0-beta.13\n",
      'exitCode: 0\n{"success":true,"data":{"count":1,"instances":[{"state":"ready"}]}}\n',
    ]),
    ...batch("second", ["example editor status", "example scene hierarchy"], [
      'exitCode: 0\n{"compiling":false,"playMode":"stopped"}',
      'exitCode: 0\n{"scene":"SampleScene","objects":["Main Camera"]}',
    ]),
  ];
}

test("provider conversation keeps every original command batch while the Run input allowance fits", () => {
  const messages = twoBatchCommandHistory();
  const bounded = providerHistory.boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 122_880, reservedOutputTokens: 4_096, inputBudget: 98_304,
  });
  assert.deepEqual(bounded, messages, "prior command facts and reasoning are canonical input, not pressure garbage");
});

test("outbound decisions omit 23 empty UI boundaries and coalesce only identical Runtime feedback at any budget", () => {
  const feedback = "[runtime-v2 provider feedback: empty_response]\nThe previous provider response contained no visible reply and no structured tool action. No effect ran.";
  const differentFeedback = "[runtime-v2 provider feedback: non_actionable_response]\nA complete reply was received, but verification remains outstanding.";
  const source = `${feedback}\nexport const owner = true;\n`;
  const sourceCall = { id: "placeholder-source", type: "function", function: { name: "read_file", arguments: '{"path":"src/current.ts"}' } };
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] Preserve source and permission authority." },
    { role: "user", runtimeTurnId: "t1", content: "Complete the approved plan, then verify the change." },
    { role: "assistant", content: "Earlier irrelevant draft. ".repeat(2_000) },
    { role: "assistant", content: "", tool_calls: [sourceCall] },
    { role: "tool", tool_call_id: sourceCall.id, content: source },
  ];
  const oldDifferentFeedback = { role: "system", content: differentFeedback };
  const changedFeedback = { role: "system", content: "[runtime-v2 provider feedback: empty_response]\nA different exact failure fact remains relevant." };
  messages.push(oldDifferentFeedback, changedFeedback);
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages = messages;
  for (let index = 0; index < 23; index += 1) {
    providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, { visibleText: "", code: "empty_response", feedback: feedback.split("\n").slice(1).join("\n") });
    providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "approved-work-plan", content: "Authority remains unchanged." });
  }
  const latestFeedback = [...messages].reverse().find((message) => message.role === "system" && message.content === feedback);
  const latestDifferentFeedback = { role: "system", content: differentFeedback };
  messages.push(latestDifferentFeedback);
  const canonical = structuredClone(messages);
  const effects = { committedMutationTargetsByToolCallId: new Map(), replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([[sourceCall.id, { target: "src/current.ts", version: "current-source" }]]) };
  for (const inputBudget of [98_304, 2_000]) {
    const bounded = providerHistory.boundRuntimeV2ProviderConversation(messages, { contextLimit: 122_880, reservedOutputTokens: 4_096, inputBudget }, effects);
    assert.equal(bounded.filter((message) => message.role === "assistant" && message.content === "" && !message.tool_calls?.length).length, 0);
    assert.deepEqual(bounded.filter((message) => message.role === "system" && message.content === feedback), [latestFeedback]);
    assert.deepEqual(bounded.filter((message) => message.role === "system" && message.content === differentFeedback), [latestDifferentFeedback], "different Runtime feedback remains available");
    assert.ok(bounded.includes(latestFeedback));
    assert.ok(bounded.includes(latestDifferentFeedback));
    assert.ok(bounded.includes(changedFeedback), "feedback with the same code but different facts remains available");
    assert.equal(bounded.includes(oldDifferentFeedback), false);
    assert.ok(bounded.indexOf(latestFeedback) < bounded.indexOf(latestDifferentFeedback), "keep each exact feedback at its latest causal position");
    assert.equal(bounded.find((message) => message.tool_call_id === sourceCall.id)?.content, source, "source text containing the feedback prefix is never cleaned as Runtime feedback");
    assert.ok(bounded.some((message) => message.tool_calls?.some((call) => call.id === sourceCall.id)));
  }
  assert.deepEqual(messages, canonical, "the complete canonical empty-response history remains unchanged");
});

test("empty-assistant cleanup preserves tools, reasoning, image parts and unknown metadata", () => {
  const feedback = "[runtime-v2 provider feedback: empty_response]\nNo visible reply or tool action was received.";
  const preserved = [
    { role: "assistant", content: "", reasoning_content: "Provider-required reasoning continuity." },
    { role: "assistant", content: "", reasoning: "Alternate immediate reasoning field." },
    { role: "assistant", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } }] },
    { role: "assistant", content: "", provider_signature: "opaque-provider-state" },
    { role: "assistant", content: "", runtimeTurnId: "t1" },
    { role: "assistant", content: " " },
    { role: "user", content: feedback },
    { role: "user", content: feedback },
    { role: "system", content: feedback, provider_signature: "opaque-provider-state" },
    { role: "system", content: feedback, provider_signature: "opaque-provider-state" },
  ];
  const call = { id: "metadata-source", type: "function", function: { name: "read_file", arguments: '{"path":"src/current.ts"}' } };
  const frontier = { role: "assistant", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } }], tool_calls: [call], reasoning_content: "Immediate tool reasoning.", reasoning: "Alternate provider field.", provider_signature: "opaque-current-state" };
  const receipt = { role: "tool", tool_call_id: call.id, content: feedback };
  const messages = [{ role: "system", content: "[MAIN RUNTIME V2] fixture" }, { role: "user", runtimeTurnId: "t1", content: "Inspect the current source." }, ...preserved, { role: "assistant", content: "" }, { role: "assistant", content: [], tool_calls: [], reasoning_content: "", reasoning: "" }, frontier, receipt];
  const canonical = structuredClone(messages);
  const underBudget = providerHistory.boundRuntimeV2ProviderConversation(messages, { contextLimit: 122_880, reservedOutputTokens: 4_096, inputBudget: 98_304 });
  assert.deepEqual(underBudget, messages.filter((message) => ![messages.at(-4), messages.at(-3)].includes(message)));
  const pressured = providerHistory.boundRuntimeV2ProviderConversation([messages[0], messages[1], { role: "assistant", content: "old draft ".repeat(2_000) }, frontier, receipt], { contextLimit: 122_880, reservedOutputTokens: 4_096, inputBudget: 1_500 });
  assert.deepEqual(pressured.find((message) => message.tool_calls?.some((entry) => entry.id === call.id)), frontier);
  assert.deepEqual(pressured.find((message) => message.tool_call_id === call.id), receipt);
  assert.deepEqual(messages, canonical);
});

test("Execute decision copies preserve the redacted rejected native exchange at any budget", () => {
  const rejected = { id: "rejected-copy", name: "replace_in_file", arguments: { path: "src/main.ts", search_text: "old", replace_text: "REJECTED_PATCH_BODY_SENTINEL" } };
  const actionIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity(rejected);
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] Preserve permissions and validation debt." },
    { role: "user", runtimeTurnId: "t1", content: "Repair the source and run its test." },
    { role: "assistant", content: "old progress ".repeat(500) },
    { role: "assistant", content: "", tool_calls: [{ id: "committed", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/main.ts","search_text":"old","replace_text":"current"}' } }] },
    { role: "tool", tool_call_id: "committed", content: "File updated successfully." },
    { role: "assistant", content: "", tool_calls: [{ id: "current-source", type: "function", function: { name: "read_file", arguments: '{"path":"src/main.ts"}' } }] },
    { role: "tool", tool_call_id: "current-source", content: "export const current = true;\n" },
  ];
  providerHistory.appendRuntimeV2RejectedToolCallHistory(live, { call: rejected, actionIdentity, feedback: "ACTION_NOT_EXECUTED: already completed; verify the committed mutation before reporting completion." });
  const canonical = structuredClone(live.messages);
  const effects = {
    committedMutationTargetsByToolCallId: new Map([["committed", ["src/main.ts"]]]),
    replayedToolCallIds: new Set(), sourceReadVersionsByToolCallId: new Map([["current-source", { target: "src/main.ts", version: "current-version" }]]),
    rejectedActionIdentities: new Set([actionIdentity]),
  };
  for (const inputBudget of [98_304, 650]) {
    const bounded = providerHistory.boundRuntimeV2ProviderConversation(live.messages, { contextLimit: 122_880, reservedOutputTokens: 4096, inputBudget }, effects);
    const rejectedAssistant = bounded.find((message) => message.tool_calls?.some((call) => call.id === rejected.id));
    assert.ok(rejectedAssistant, "the model must observe its rejected native action before deciding again");
    assert.deepEqual(JSON.parse(rejectedAssistant.tool_calls.find((call) => call.id === rejected.id).function.arguments), { runtime_v2_rejected_action: actionIdentity, effect: "none" });
    assert.ok(bounded.some((message) => message.tool_call_id === rejected.id && message.content.includes("ACTION_NOT_EXECUTED")), "close the native action with its actual no-effect result");
    const rendered = JSON.stringify(bounded);
    assert.match(rendered, /already completed; verify the committed mutation/);
    assert.match(rendered, new RegExp(actionIdentity));
    assert.doesNotMatch(rendered, /REJECTED_PATCH_BODY_SENTINEL/);
    assert.doesNotMatch(rendered, /\[runtime-v2 rejected action facts\]/, "the tool receipt already carries these facts");
    assert.ok(bounded.some((message) => message.tool_call_id === "current-source" && message.content === "export const current = true;\n"));
    assert.ok(bounded.some((message) => message.tool_call_id === "committed"), "keep the real committed result");
  }
  assert.deepEqual(live.messages, canonical, "canonical causal pairs are never removed or rewritten");
});

test("rejection projection preserves a successful source inside a mixed assistant batch", () => {
  const sourceCall = { id: "actual-source", type: "function", function: { name: "read_file", arguments: '{"path":"src/current.ts"}' } };
  const sourceIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity({ name: "read_file", arguments: { path: "src/current.ts" } });
  const rejectedCall = { id: "closed-command", type: "function", function: { name: "run_command", arguments: '{"command":"already-run"}' } };
  const rejectedIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity({ name: "run_command", arguments: { command: "already-run" } });
  const sourceText = `[runtime-v2 rejected action: ${sourceIdentity}]\nThis is actual file data containing a marker, not Runtime feedback.`;
  const messages = [
    { role: "user", runtimeTurnId: "t1", content: "Inspect the file and keep the committed command result." },
    { role: "assistant", content: "", tool_calls: [sourceCall, rejectedCall] },
    { role: "tool", tool_call_id: sourceCall.id, content: sourceText },
    { role: "tool", tool_call_id: rejectedCall.id, content: `[runtime-v2 rejected action: ${rejectedIdentity}]\nACTION_NOT_EXECUTED: already completed.` },
  ];
  const effects = { committedMutationTargetsByToolCallId: new Map(), replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([[sourceCall.id, { target: "src/current.ts", version: "source-current" }]]),
    rejectedActionIdentities: new Set([rejectedIdentity]) };
  const bounded = providerHistory.boundRuntimeV2ProviderConversation(messages, { contextLimit: 32_768, reservedOutputTokens: 4096 }, effects);
  assert.deepEqual(bounded.find((message) => message.role === "assistant").tool_calls, [sourceCall, rejectedCall]);
  assert.equal(bounded.find((message) => message.tool_call_id === sourceCall.id).content, sourceText);
  assert.ok(bounded.some((message) => message.tool_call_id === rejectedCall.id && message.content.includes("ACTION_NOT_EXECUTED")));
  assert.equal(messages[1].tool_calls.length, 2);
});

test("Execute wire retains the latest real rejection exchange after success and cold restore", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const trim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts;
  const rejected = { id: "latest-rejected", name: "replace_in_file", arguments: { path: "src/main.ts", search_text: "old", replace_text: "REJECTED_PATCH_BODY_SENTINEL" } };
  const actionIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity(rejected);
  const feedback = "ACTION_NOT_EXECUTED: the matching mutation already committed; verify the latest workspace version. No new effect ran.";
  const facts = { ...originalFacts(null), committedMutationTargetsByToolCallId: new Map([["committed", ["src/main.ts"]]]), rejectedActionIdentities: new Set([actionIdentity]) };
  providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = () => facts;
  let wire;
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools, _maxOutput, options) => {
    wire = { messages, tools, options };
    return { content: "Validation remains pending.", semanticContent: "Validation remains pending.", finishReason: "stop", toolCalls: [], reasoning: null, usage: null, diagnostics: [] };
  };
  const tools = ["read_file", "replace_in_file", "run_command"].map(definition);
  const invoke = async (inputBudget, restored) => {
    const live = executionTypes.createRuntimeV2LiveExecutionState();
    live.messages = [
      { role: "system", content: "[MAIN RUNTIME V2] Preserve permissions and validation debt." },
      { role: "user", runtimeTurnId: "t1", content: "Repair the source and run its test." },
      { role: "assistant", content: "Earlier progress. ".repeat(1_000) },
      { role: "assistant", content: "", tool_calls: [{ id: "committed", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/main.ts","search_text":"old","replace_text":"current"}' } }] },
      { role: "tool", tool_call_id: "committed", content: "File updated successfully." },
    ];
    if (restored) {
      providerHistory.restoreRuntimeV2ExecutionHistory(live, { events: [{ type: "provider.responded", result: { toolCalls: [], actionReceipts: [{ call: { ...rejected, arguments: { runtime_v2_rejected_action: actionIdentity, effect: "none" } }, actionIdentity, status: "rejected", reasonCode: "already_completed", feedback }] } }], evidence: [] });
    } else {
      providerHistory.appendRuntimeV2RejectedToolCallHistory(live, { call: { ...rejected, id: "superseded-rejection" }, actionIdentity, feedback });
      providerHistory.appendRuntimeV2RejectedToolCallHistory(live, { call: rejected, actionIdentity, feedback });
      providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, { code: "repeated_action_rejected", feedback });
    }
    const canonical = structuredClone(live.messages);
    const events = [];
    const ports = {
      get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid", model: "fixture", contextLimit: 122_880, provider: "omlx", toolProtocol: "native" } } }),
      context: { turnId: "t1", runWorkspace: "/fixture", phaseLanguage: "en", runtimeContextBudget: { contextLimit: 122_880, inputBudget, outputBudget: 24_576 } }, live,
      logStoreEvent: (name, data) => events.push({ name, data }),
    };
    await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: { kind: "request_model", phase: "validating", run: { turnId: "t1", runId: "r1" }, payload: { mode: "validate", recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "repeated_action_rejected", occurrence: 8, stage: "alternative" } } }, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    const assistant = wire.messages.find((message) => message.tool_calls?.some((call) => call.id === rejected.id));
    assert.ok(assistant, "the actual next provider request must include the latest rejected call");
    const result = wire.messages.find((message) => message.tool_call_id === rejected.id);
    assert.equal(result?.content, `[runtime-v2 rejected action: ${actionIdentity}]\n${feedback}`);
    assert.deepEqual(JSON.parse(assistant.tool_calls.find((call) => call.id === rejected.id).function.arguments), { runtime_v2_rejected_action: actionIdentity, effect: "none" });
    assert.doesNotMatch(JSON.stringify(wire.messages), /REJECTED_PATCH_BODY_SENTINEL|superseded-rejection|\[runtime-v2 rejected action facts\]|try a different approach or smaller edit/);
    assert.equal(wire.messages.filter((message) => message.tool_call_id === rejected.id).length, 1);
    assert.ok(wire.messages.some((message) => message.tool_call_id === "committed"), "preserve the real successful mutation receipt");
    assert.deepEqual(wire.tools, tools, "rejection feedback neither forces nor withdraws authorized tools");
    assert.equal(wire.options.toolChoice, undefined);
    assert.deepEqual(live.messages, canonical, "outbound projection never rewrites canonical history");
    return { ...wire, event: events.find((event) => event.name === "runtime_v2_context_prepared")?.data };
  };
  try {
    for (const restored of [false, true]) {
      const roomy = await invoke(98_304, restored);
      const fullTokens = trim.estimateMessagesTokens(roomy.messages) + trim.estimateTokens(JSON.stringify(roomy.tools));
      const pressured = await invoke(fullTokens - 100, restored);
      assert.equal(pressured.event.decisionViewApplied, true, "exercise actual full-wire budget pressure");
    }
  } finally {
    streaming.streamChatCompletion = originalStream;
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = originalFacts;
  }
});

test("provider conversation applies semantic workset only after its explicit input allowance is exceeded", () => {
  const messages = twoBatchCommandHistory();
  messages[3] = { ...messages[3], content: `${messages[3].content}${"old-output ".repeat(1_000)}` };
  const bounded = providerHistory.boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 122_880, reservedOutputTokens: 4_096, inputBudget: 1_000,
  });
  assert.ok(!bounded.some((message) => message.tool_call_id === "first-0"));
  assert.ok(bounded.some((message) => message.tool_call_id === "second-0"));
  assert.ok(bounded.some((message) => message.role === "user" && message.runtimeTurnId === "t1"));
  for (const message of bounded.filter((item) => item.role === "tool")) {
    assert.ok(bounded.some((item) => item.tool_calls?.some((call) => call.id === message.tool_call_id)));
  }
});

test("Execute request budgets the full wire shape before compacting canonical command receipts", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const trim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  const originalStream = streaming.streamChatCompletion;
  const captures = [];
  let truncateNext = false;
  streaming.streamChatCompletion = async (messages) => {
    captures.push(messages);
    if (truncateNext) {
      truncateNext = false;
      return { content: "Unfinished draft", semanticContent: "Unfinished draft", visibleText: "Unfinished draft", finishReason: "length", toolCalls: [], reasoningContent: "Incomplete internal reasoning", usage: null, diagnostics: [] };
    }
    return { content: "Reported.", semanticContent: "Reported.", visibleText: "Reported.", finishReason: "stop", toolCalls: [], reasoning: null, usage: null, diagnostics: [] };
  };
  try {
    const tools = [{ type: "function", function: { name: "run_command", description: "A command tool. ".repeat(160), parameters: { type: "object", properties: { command: { type: "string" } } } } }];
    const original = twoBatchCommandHistory();
    const invoke = async (inputBudget, recover = false) => {
      truncateNext = recover;
      const live = executionTypes.createRuntimeV2LiveExecutionState();
      live.messages = structuredClone(original);
      const events = [];
      const ports = {
        get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://localhost:11434", apiKey: "", model: "test-model", contextLimit: 122_880, provider: "omlx", toolProtocol: "native" } } }),
        context: { turnId: "t1", runtimeContextBudget: { contextLimit: 122_880, inputBudget, outputBudget: 24_576 }, runWorkspace: "/fixture", phaseLanguage: "en" },
        live, logStoreEvent: (name, data) => events.push({ name, data }),
      };
      await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: { kind: "request_model", phase: "executing", run: { turnId: "t1", runId: "r1" }, payload: { mode: "execute" } }, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.deepEqual(live.messages.slice(0, original.length), original, "request projection never mutates canonical receipts");
      return { messages: captures.at(-1), event: events.find((event) => event.name === "runtime_v2_context_prepared")?.data };
    };
    const roomy = await invoke(98_304);
    assert.deepEqual(roomy.messages.slice(0, original.length), original);
    assert.equal(roomy.event.removedDecisionMessages, 0);
    const fullTokens = trim.estimateMessagesTokens(roomy.messages) + trim.estimateTokens(JSON.stringify(tools));
    const conversationTokens = trim.estimateMessagesTokens(original);
    const limitedBudget = fullTokens - 50;
    assert.ok(conversationTokens < limitedBudget, "only the complete wire shape creates pressure");
    const limited = await invoke(limitedBudget);
    assert.ok(trim.estimateMessagesTokens(limited.messages) + trim.estimateTokens(JSON.stringify(tools)) <= limitedBudget);
    assert.ok(!limited.messages.some((message) => message.tool_call_id === "first-0"));
    assert.ok(limited.messages.some((message) => message.tool_call_id === "second-0"));
    const recoveredBudget = fullTokens + 50;
    const recovered = await invoke(recoveredBudget, true);
    assert.ok(trim.estimateMessagesTokens(recovered.messages) + trim.estimateTokens(JSON.stringify(tools)) <= recoveredBudget, "same-request truncation recovery shares the complete Run allowance");
    assert.match(recovered.messages.map((message) => message.content).join("\n"), /ACTION_OUTPUT_BUDGET_EXHAUSTED/);
    for (const message of recovered.messages.filter((item) => item.role === "tool")) {
      const canonical = original.find((item) => item.tool_call_id === message.tool_call_id);
      assert.equal(message.content, canonical.content, "recovery pressure never crops retained receipts");
    }
  } finally { streaming.streamChatCompletion = originalStream; }
});

test("ordinary reference requests retain reasoning across source windows and input pressure", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const laneSettings = loadTs(path.join(workspaceRoot, "src/lib/providerLaneSettings.ts"));
  const trim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalSettings = laneSettings.deriveBudgetedStreamSettings;
  const originalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts;
  const target = "references/verification-loop.md";
  const facts = { ...originalFacts(null), sourceReadVersionsByToolCallId: new Map([["reference", { target, version: "reference-v1" }]]) };
  providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = () => facts;
  let configured = "auto";
  laneSettings.deriveBudgetedStreamSettings = (...args) => ({ ...originalSettings(...args), reasoningRequest: configured });
  let wire;
  streaming.streamChatCompletion = async (messages, settings, _callbacks, _signal, tools, _maxOutput, options) => {
    wire = { messages, settings, tools, options };
    return { content: "Continue from the verified reference.", semanticContent: "Continue from the verified reference.", finishReason: "stop", toolCalls: [], reasoning: null, usage: null, diagnostics: [] };
  };
  const tools = ["read_file", "run_command", "replace_in_file"].map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const source = "# Verification\nUse real observations before reporting success.\n";
  try {
    const invoke = async (windowKind, inputBudget, recovery = false) => {
      const live = executionTypes.createRuntimeV2LiveExecutionState();
      live.messages = [
        { role: "system", content: "[MAIN RUNTIME V2] workspace authority" },
        { role: "user", runtimeTurnId: "t1", content: "Use the reference to perform the requested external operation." },
        { role: "assistant", content: "Earlier planning context. ".repeat(1_000) },
        ...(windowKind === "none" ? [] : [
          { role: "assistant", content: "Read the workflow reference.", tool_calls: [{ id: "reference", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: target }) } }] },
          { role: "tool", tool_call_id: "reference", content: loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts")).formatReadFileWindowPayloadForModel(target, {
            content: source, contentVersion: "reference-v1", startLine: 1, endLine: 2,
            totalLines: windowKind === "partial" ? 8 : 2,
            totalChars: windowKind === "partial" ? source.length * 4 : source.length,
            returnedChars: source.length, truncated: windowKind === "partial",
            ...(windowKind === "partial" ? { nextStartLine: 3 } : {}),
          }) },
        ]),
      ];
      const canonical = structuredClone(live.messages);
      const events = [];
      const ports = {
        get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid", apiKey: "", model: "fixture", contextLimit: 122_880, provider: "omlx", toolProtocol: "native" } } }),
        context: { turnId: "t1", runtimeContextBudget: { contextLimit: 122_880, inputBudget, outputBudget: 24_576 }, runWorkspace: "/fixture", phaseLanguage: "en" }, live,
        logStoreEvent: (name, data) => events.push({ name, data }),
      };
      await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: { kind: "request_model", phase: "observing", run: { turnId: "t1", runId: "r1" }, payload: {
        mode: "execute", effectPressure: { reason: "source_only_frontier" },
        ...(recovery ? { recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "tool_execution_failed", occurrence: 1, stage: "reconsider" } } : {}),
      } }, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.deepEqual(live.messages, canonical);
      return { ...wire, coverage: live.latestProviderRequestSourceCoverage, event: events.find((entry) => entry.name === "runtime_v2_context_prepared")?.data };
    };
    for (configured of ["auto", "explicit", "off"]) {
      for (const windowKind of ["none", "complete", "partial"]) {
        const roomy = await invoke(windowKind, 111_412);
        const fullTokens = trim.estimateMessagesTokens(roomy.messages) + trim.estimateTokens(JSON.stringify(roomy.tools));
        const pressured = await invoke(windowKind, fullTokens - 100);
        for (const result of [roomy, pressured]) {
          assert.equal(result.settings.reasoningRequest, configured, `${windowKind}: source visibility is not a decoding boundary`);
          assert.equal(result.event.structuredActionRequired, false);
          assert.equal(result.event.effectPressureActionDecoding, false);
          assert.equal(result.options.toolChoice, undefined);
          assert.equal(result.options.reasoningOnlyCharLimit, null, "ordinary progress uses the provider token budget without an implicit client character guard");
          assert.equal(result.coverage.length > 0, windowKind !== "none");
        }
        assert.equal(roomy.event.decisionViewApplied, false);
        assert.equal(pressured.event.decisionViewApplied, true, "the fixture must exercise real full-request pressure");
      }
    }
    configured = "auto";
    const recovery = await invoke("complete", 111_412, true);
    assert.equal(recovery.settings.reasoningRequest, "auto");
    assert.equal(recovery.event.structuredActionRequired, false);
    assert.equal(recovery.options.toolChoice, undefined);
    assert.equal(recovery.options.reasoningOnlyCharLimit, null, "semantic recovery allows a blocker report with normal reasoning");
  } finally {
    streaming.streamChatCompletion = originalStream;
    laneSettings.deriveBudgetedStreamSettings = originalSettings;
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = originalFacts;
  }
});

test("recovery requests preserve canonical command and source receipts before real budget pressure", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const trim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts;
  const facts = { ...originalFacts(null), sourceReadVersionsByToolCallId: new Map([["source", { target: "a.ts", version: "source-v1" }]]) };
  providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = () => facts;
  const source = "export const value = 1;\r\n".repeat(20);
  const sourceReceipt = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts")).formatReadFileWindowPayloadForModel("a.ts", {
    content: source, contentVersion: "source-v1", startLine: 1, endLine: 20, totalLines: 20, totalChars: source.length, returnedChars: source.length, truncated: false,
  });
  const history = twoBatchCommandHistory();
  history[1] = { ...history[1], runtimeVisualImageParts: 0, runtimeVisualPayloadDigest: "original-user-metadata" };
  const original = [
    ...history.slice(0, 2),
    { role: "assistant", content: "Inspect current source.", tool_calls: [{ id: "source", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "source", runtimeTurnId: "t1", content: sourceReceipt },
    ...history.slice(2),
    { role: "assistant", content: "", tool_calls: [{ id: "rejected", type: "function", function: { name: "run_command", arguments: '{"command":"tool check --exact-target a.ts","cwd":".","description":"Check current target"}' } }] },
    { role: "tool", tool_call_id: "rejected", content: "ACTION_NOT_EXECUTED: inspect the failed command before choosing a different action." },
    { role: "assistant", content: "The previous attempt needs correction." },
    { role: "system", content: "[runtime-v2 provider feedback: tool_execution_failed]\nThe command did not execute; retain the failed arguments and original receipts." },
  ];
  let wire;
  streaming.streamChatCompletion = async (messages, settings, callbacks, _signal, tools, _maxOutput, options) => {
    wire = { messages, settings, tools, options };
    callbacks.onLifecycle?.({ phase: "model_progress" });
    callbacks.onToken("Recovery response.");
    callbacks.onDone();
    return { content: "Recovery response.", semanticContent: "Recovery response.", visibleText: "Recovery response.", finishReason: "stop", toolCalls: [], reasoning: null, usage: null, diagnostics: [] };
  };
  try {
    const tools = ["read_file", "run_command", "replace_in_file"].map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
    const invoke = async (inputBudget, textEnvelope, reason) => {
      const live = executionTypes.createRuntimeV2LiveExecutionState();
      live.messages = structuredClone(original);
      const events = [];
      const ports = {
        get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid", apiKey: "", model: "fixture", contextLimit: 122_880, provider: "omlx", toolProtocol: textEnvelope ? "xml" : "native" } } }),
        context: { turnId: "t1", runtimeContextBudget: { contextLimit: 122_880, inputBudget, outputBudget: 24_576 }, runWorkspace: "/fixture", phaseLanguage: "en" }, live,
        logStoreEvent: (name, data) => events.push({ name, data }),
      };
      await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: { kind: "request_model", phase: "observing", run: { turnId: "t1", runId: "r1" }, payload: { mode: "execute", recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason, occurrence: 1, stage: "reconsider" } } }, tools, textEnvelope, toolChoice: null, signal: new AbortController().signal });
      assert.deepEqual(live.messages, original, "recovery never mutates the canonical transcript");
      return { ...wire, coverage: live.latestProviderRequestSourceCoverage, event: events.find((entry) => entry.name === "runtime_v2_context_prepared")?.data };
    };
    for (const reason of ["tool_execution_failed", "repeated_action_rejected"]) {
      for (const textEnvelope of [false, true]) {
        const roomy = await invoke(111_412, textEnvelope, reason);
        assert.deepEqual(roomy.messages.slice(0, original.length), original, `${reason}: source, commands, tool ids, metadata and feedback must retain their original roles and bytes`);
        assert.equal(roomy.event.removedDecisionMessages, 0);
        assert.equal(roomy.event.decisionViewApplied, false);
        assert.equal(roomy.coverage[0]?.windows[0]?.content, source);
        assert.equal(roomy.coverage[0]?.version, "source-v1");
        assert.equal(roomy.options.contextOwnership, "caller");
        assert.equal(roomy.options.actionOnlyCharLimit, requestPolicy.RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT, "semantic recovery uses ordinary reply decoding");
        assert.equal(roomy.options.toolChoice, undefined);
        assert.doesNotMatch(roomy.messages.map((message) => message.content).join("\n"), /committed_source_snapshot_v1|committed_observation_receipts_v1/);
      }
    }
    const full = await invoke(111_412, false, "tool_execution_failed");
    const fullTokens = trim.estimateMessagesTokens(full.messages) + trim.estimateTokens(JSON.stringify(full.tools));
    const limitedBudget = fullTokens - 50;
    const limited = await invoke(limitedBudget, false, "tool_execution_failed");
    assert.ok(trim.estimateMessagesTokens(limited.messages) + trim.estimateTokens(JSON.stringify(limited.tools)) <= limitedBudget);
    assert.ok(limited.event.removedDecisionMessages > 0, "only actual full-request pressure can evict history");
    for (const message of limited.messages.filter((entry) => entry.role === "tool")) {
      assert.ok(limited.messages.some((entry) => entry.tool_calls?.some((call) => call.id === message.tool_call_id)), "no orphaned tool result survives pressure");
      assert.deepEqual(message, original.find((entry) => entry.tool_call_id === message.tool_call_id), "a retained receipt keeps its exact metadata and content");
    }
    for (const message of limited.messages.filter((entry) => entry.tool_calls?.length)) {
      assert.ok(message.tool_calls.every((call) => limited.messages.some((entry) => entry.role === "tool" && entry.tool_call_id === call.id)), "parallel call groups retain every matching receipt");
    }
    if (!limited.messages.some((message) => message.tool_call_id === "source")) assert.equal(limited.coverage.length, 0);
  } finally {
    streaming.streamChatCompletion = originalStream;
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = originalFacts;
  }
});

test("Execute pressure removes raw source authority with its whole receipt while forced decisions retain surviving pairs", async () => {
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts;
  const facts = { ...originalFacts(null), sourceReadVersionsByToolCallId: new Map([["source", { target: "a.ts", version: "original-version" }]]) };
  providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = () => facts;
  let captured = [];
  streaming.streamChatCompletion = async (messages) => {
    captured = messages;
    return { content: "Reported.", semanticContent: "Reported.", visibleText: "Reported.", finishReason: "stop", toolCalls: [], reasoning: null, usage: null, diagnostics: [] };
  };
  const source = "const a = 1;\r\n".repeat(1_200);
  const original = [
    { role: "system", content: "[MAIN RUNTIME V2] workspace authority" },
    { role: "user", runtimeTurnId: "t1", content: "Inspect a.ts, run the command, then fix only with current source." },
    { role: "assistant", content: "read source", tool_calls: [{ id: "source", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "source", content: source },
    ...twoBatchCommandHistory().slice(-3),
  ];
  try {
    const invoke = async (inputBudget, forced = false, envelope = false) => {
      const live = executionTypes.createRuntimeV2LiveExecutionState();
      live.messages = structuredClone(original);
      if (envelope) live.messages[3].content = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts")).formatReadFileWindowPayloadForModel("a.ts", {
        content: source, contentVersion: "original-version", startLine: 1, endLine: 1_200, totalLines: 1_200, totalChars: source.length, returnedChars: source.length, truncated: false,
      });
      const canonical = structuredClone(live.messages);
      if (forced) live.latestProviderActionWindow = "corrective_mutation";
      const ports = {
        get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://localhost:11434", apiKey: "", model: "test-model", contextLimit: 122_880, provider: "ollama", toolProtocol: "native" } } }),
        context: { turnId: "t1", runtimeContextBudget: { contextLimit: 122_880, inputBudget, outputBudget: 24_576 }, runWorkspace: "/fixture", phaseLanguage: "en" }, live, logStoreEvent: () => {},
      };
      await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: { kind: "request_model", phase: "executing", run: { turnId: "t1", runId: "r1" }, payload: { mode: "execute" } }, tools: ["read_file", "replace_in_file", "run_command"].map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } })), textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.deepEqual(live.messages, canonical);
      return { messages: captured, coverage: live.latestProviderRequestSourceCoverage, canonical };
    };
    const roomy = await invoke(98_304);
    assert.equal(roomy.coverage[0]?.version, "original-version");
    assert.equal(roomy.coverage[0]?.windows[0]?.content, source);
    const limited = await invoke(2_000);
    assert.equal(limited.coverage.length, 0);
    assert.ok(!limited.messages.some((message) => message.tool_call_id === "source"));
    assert.doesNotMatch(limited.messages.map((message) => message.content).join("\n"), /editable_source_v1|original-version/);
    const forced = await invoke(98_304, true, true);
    assert.equal(forced.coverage[0]?.version, "original-version", "only the transmitted original source pair retains its lease");
    assert.deepEqual(forced.messages.slice(0, forced.canonical.length), forced.canonical);
    assert.doesNotMatch(forced.messages.map((message) => message.content).join("\n"), /committed_source_snapshot_v1/);
    assert.match(forced.messages.map((message) => message.content).join("\n"), /editable_source_v1/);
    facts.invalidatedSourceReadToolCallIds.add("source");
    const invalidated = await invoke(98_304);
    assert.ok(invalidated.messages.some((message) => message.tool_call_id === "source"), "fits preserves historical source text");
    assert.equal(invalidated.coverage.length, 0, "historical text cannot revive a ledger-invalidated write lease");
  } finally {
    streaming.streamChatCompletion = originalStream;
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = originalFacts;
  }
});

test("successful command receipts with equal output cannot turn prior source reads into a forced file edit", async () => {
  const source = '{"service":"ready"}\n';
  const outputs = ['exitCode: 0\n{"currentVersion":"1.0-beta.1","latestVersion":"1.0-beta.2"}', 'exitCode: 0\n{"currentVersion":"1.0-beta.1","latestVersion":"1.0-beta.2"}'];
  const calls = [
    { id: "config", name: "read_file", arguments: { path: "config.json" }, content: source, evidence: { id: "source", kind: "source", target: "config.json", version: "config-v1" } },
    ...["service-cli update --check", "service-cli update"].map((command, index) => ({ id: `command-${index}`, name: "run_command", arguments: { command }, content: outputs[index], evidence: { id: `command-evidence-${index}`, kind: "tool", target: command, version: "identical-result-version" } })),
    { id: "refreshed", name: "read_file", arguments: { path: "config.json" }, content: source, evidence: { id: "fresh-source", kind: "source", target: "config.json", version: "config-v1" } },
  ];
  const events = calls.flatMap((call, index) => [{
    type: "command.scheduled", sequence: index * 2, command: { idempotencyKey: call.id, kind: "execute_tool", payload: { toolCallId: call.id, toolName: call.name, arguments: call.arguments } },
  }, {
    type: "tool.completed", sequence: index * 2 + 1, idempotencyKey: call.id, status: "succeeded", evidence: [call.evidence], presentation: { observationSummary: call.content },
  }]);
  const effects = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts({ events });
  assert.deepEqual([...effects.invalidatedSourceReadToolCallIds], ["config"], "only the read after the CLI update grants current source authority");
  assert.deepEqual([...effects.repeatedObservationToolNames], ["run_command"], "equivalent receipt detection remains truthful without controlling task obligations");
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages = [{ role: "system", content: "[MAIN RUNTIME V2] workspace authority" }, { role: "user", runtimeTurnId: "t1", content: "Inspect the CLI environment; install only missing dependencies and report the connection state." }, ...calls.flatMap((call) => [
    { role: "assistant", content: "", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] },
    { role: "tool", tool_call_id: call.id, content: call.content },
  ])];
  const canonical = structuredClone(live.messages);
  const requestCommand = { kind: "request_model", phase: "observing", run: { turnId: "t1", runId: "r1" }, payload: { mode: "execute", effectPressure: { reason: "source_only_frontier" } } };
  const coverage = executionContext.materializedRuntimeV2SourceCoverage(live.messages, "/fixture", effects);
  assert.equal(coverage.length, 1);
  const actionWindow = providerActionWindow.runtimeV2ProviderActionWindowFor({ command: requestCommand, effects, sourceCoverage: coverage });
  assert.equal(actionWindow, null, "reading config plus equal successful command results cannot require replace/apply/delete");
  live.latestProviderActionWindow = actionWindow;
  const ports = {
    get: () => ({ agentMessages: [], conversationTurns: [], config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid", apiKey: "", model: "fixture", contextLimit: 122_880, provider: "omlx", toolProtocol: "native" } } }),
    context: { turnId: "t1", runtimeRunIntent: "execute", runtimeContextBudget: { contextLimit: 122_880, inputBudget: 98_304, outputBudget: 24_576 }, runWorkspace: "/fixture", phaseLanguage: "en" }, live, logStoreEvent() {},
  };
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({ ports, command: requestCommand, actionWindow,
    available: ["read_file", "run_command", "replace_in_file", "apply_patch", "delete_workspace_path"].map(definition) });
  assert.ok(selected.some((tool) => tool.function.name === "read_file"));
  assert.ok(selected.some((tool) => tool.function.name === "run_command"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalFacts = providerEffectFacts.deriveRuntimeV2ProviderEffectFacts;
  providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = () => effects;
  let wire;
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools, _maxOutput, options) => {
    wire = { messages, tools, options };
    return { content: "The existing installation is connected; no project file changes were needed.", semanticContent: "The existing installation is connected; no project file changes were needed.", finishReason: "stop", toolCalls: [], usage: null };
  };
  try {
    const result = await providerRequest.requestRuntimeV2ProviderOnce({ live, ports, command: requestCommand, tools: selected, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.deepEqual(wire.messages.slice(0, canonical.length), canonical, "fits keeps the original source and successful command pairs");
    assert.notEqual(wire.options.toolChoice, "required", "a complete evidence report remains a permitted response");
    assert.equal(result.diagnostics.length, 0);
    assert.equal(result.toolCalls.length, 0);
    assert.match(result.visibleText, /connected/);
    assert.deepEqual(live.messages, canonical);
  } finally {
    streaming.streamChatCompletion = originalStream;
    providerEffectFacts.deriveRuntimeV2ProviderEffectFacts = originalFacts;
  }
});


test("mixed observation shell batches retain every ordered proposal", () => {
  const calls = [
    { id: "skill", name: "load_skill", arguments: { skill_id: "s:fixture" } },
    { id: "shell", name: "run_command", arguments: { command: "example --version" } },
    { id: "project", name: "read_file", arguments: { path: "ProjectSettings/ProjectVersion.txt" } },
    { id: "reference", name: "read_file", arguments: { path: "references/workflow.md" } },
  ];
  const selected = providerToolSurface.boundRuntimeV2ProviderToolCalls(calls, new Set(), new Set(), { allowSequentialEffects: true });
  assert.deepEqual(selected.accepted, calls);
  assert.deepEqual(selected.discarded, []);
  assert.equal(selected.selection, "sequential_shell_batch");
  assert.deepEqual(selected.freshReadCalls, calls.slice(2));
});

test("mixed observation shell freshness follows retained shell positions, not whole batch identities", () => {
  const before = { id: "before", name: "read_file", arguments: { path: "state.json" } };
  const shell = { id: "shell", name: "run_command", arguments: { command: "example refresh" } };
  const after = { ...before, id: "after" };
  const readIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity(before);
  const shellIdentity = providerToolSurface.runtimeV2ProviderToolCallIdentity(shell);
  const calls = [before, shell, after];
  const cached = providerToolSurface.boundRuntimeV2ProviderToolCalls(calls, new Set([readIdentity]), new Set(), { allowSequentialEffects: true });
  assert.deepEqual(cached.accepted, calls, "the pre-command cached companion and fresh later read are distinct observations");
  assert.deepEqual(cached.freshReadCalls, [after]);
  const closed = providerToolSurface.boundRuntimeV2ProviderToolCalls(calls, new Set([readIdentity]), new Set([readIdentity]), { allowSequentialEffects: true });
  assert.deepEqual(closed.accepted, [shell, after], "a closed pre-command read cannot suppress the post-command observation");
  assert.deepEqual(closed.freshReadCalls, [after]);
  const repeatedShell = providerToolSurface.boundRuntimeV2ProviderToolCalls(calls, new Set([readIdentity, shellIdentity]), new Set([readIdentity]), { allowSequentialEffects: true });
  assert.deepEqual(repeatedShell.accepted, [], "a discarded old shell cannot reopen a closed read");
  assert.deepEqual(repeatedShell.freshReadCalls || [], []);
  const write = { id: "write", name: "replace_in_file", arguments: { path: "state.json", search_text: "old", replace_text: "new" } };
  assert.deepEqual(providerToolSurface.boundRuntimeV2ProviderToolCalls([before, shell, write], new Set(), new Set(), { allowSequentialEffects: true }).accepted, [before], "same-batch source reads never authorize a proposed source edit");
});

test("Execute provider admission keeps three independent spawns when the lane initially admits one child request", async () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.providerLaneProfile = { schemaVersion: "provider-lane.v1", nativeTools: true, requiredToolChoice: false, streaming: true, textToolEnvelope: true, reasoning: false, imageInput: false, toolResultRole: "tool" };
  const calls = ["parser", "consumer", "contract"].map((scope) => ({
    id: `spawn-${scope}`, name: "spawn_subagent", arguments: {
      task_key: scope, name: scope, role: "reviewer", task_kind: "review", access_mode: "read",
      objective: `Review the independent ${scope} boundary.`, success_criteria: "Return one source-backed fact.",
      required_paths: `src/${scope}.js`, allowed_paths: `src/${scope}.js`,
    },
  }));
  const originalSurface = Object.getOwnPropertyDescriptor(executionContext, "providerToolDefinitionsForCommand");
  const originalRequest = providerRequest.requestRuntimeV2ProviderOnce;
  const spawn = executionToolDefinitions.runtimeV2ToolDefinitions().find((tool) => tool.function.name === "spawn_subagent");
  Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", { configurable: true, enumerable: true, value: () => [spawn] });
  providerRequest.requestRuntimeV2ProviderOnce = async () => runtime.normalizeProviderResponseV1({ tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
  let nextId = 0;
  try {
    const result = await providerPort.createRuntimeV2ProviderPort({
      get: () => ({}), context: { turnId: "turn", runWorkspace: "/fixture", phaseLanguage: "en" }, live,
      nextId: (scope) => `${scope}-${++nextId}`, now: () => 100, logStoreEvent() {},
    }).request({ command: { ...command("acting"), payload: { mode: "execute", collaborationAllowed: true, maxActiveSubagents: 1, maxChildRuns: 1, remainingSubagentCapacity: 1 } }, signal: new AbortController().signal });
    assert.equal(result.toolCalls.length, 3, "native proposals queue independently of active HTTP capacity");
    assert.deepEqual(result.toolCalls.map((call) => call.arguments.task_key), ["parser", "consumer", "contract"]);
    assert.equal(new Set(result.toolCalls.map((call) => call.id)).size, 3);
    assert.equal(live.messages.at(-1).tool_calls.length, 3, "every admitted native proposal retains its canonical correlation id");
  } finally {
    providerRequest.requestRuntimeV2ProviderOnce = originalRequest;
    Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", originalSurface);
  }
});

test("mixed observation shell provider admission replays only the pre-command read and executes the later read fresh", async () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.providerLaneProfile = { schemaVersion: "provider-lane.v1", nativeTools: true, requiredToolChoice: false, streaming: true, textToolEnvelope: true, reasoning: false, imageInput: false, toolResultRole: "tool" };
  const oldContent = "{\"value\":\"old\"}\n";
  const newContent = "{\"value\":\"fresh\"}\n";
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] fixture" },
    { role: "user", content: "Inspect, refresh and inspect the current state." },
    { role: "assistant", content: "Prior inspection.", tool_calls: [{ id: "old-read", type: "function", function: { name: "read_file", arguments: '{"path":"state.json"}' } }] },
    { role: "tool", tool_call_id: "old-read", content: oldContent },
  ];
  const calls = [
    { id: "wire-repeat", name: "read_file", arguments: { path: "state.json" } },
    { id: "wire-shell", name: "run_command", arguments: { command: "example refresh", description: "Refresh state" } },
    { id: "wire-after", name: "read_file", arguments: { path: "state.json" } },
  ];
  const definitions = [
    { ...definition("read_file"), function: { ...definition("read_file").function, parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { ...definition("run_command"), function: { ...definition("run_command").function, parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } }, required: ["command"] } } },
  ];
  const originalSurface = Object.getOwnPropertyDescriptor(executionContext, "providerToolDefinitionsForCommand");
  const originalRequest = providerRequest.requestRuntimeV2ProviderOnce;
  const toolExecutor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  let counter = 0;
  let refreshed = false;
  const executions = [];
  Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", { configurable: true, enumerable: true, value: () => definitions });
  providerRequest.requestRuntimeV2ProviderOnce = async () => runtime.normalizeProviderResponseV1({ tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name) => {
    executions.push(name);
    if (name === "run_command") {
      refreshed = true;
      return { exitCode: 0, stdout: "refreshed", stderr: "", timedOut: false };
    }
    assert.equal(refreshed, true, "the post-command observation executes after the command");
    return newContent;
  };
  const ports = { get: () => ({}), context: { turnId: "turn", runWorkspace: "/tmp/mixed-observation-fixture", runSessionKey: "session", phaseLanguage: "en" }, live, nextId: (scope) => `${scope}-${++counter}`, now: () => 100, logStoreEvent() {} };
  try {
    const selected = await providerPort.createRuntimeV2ProviderPort(ports).request({ command: command("acting"), signal: new AbortController().signal });
    assert.deepEqual(selected.toolCalls.map((call) => call.name), ["read_file", "run_command", "read_file"]);
    assert.equal(new Set(selected.toolCalls.map((call) => call.id)).size, 3, "each admitted proposal retains a unique Runtime-scoped correlation id");
    assert.deepEqual(selected.toolCalls.map((call) => call.arguments), calls.map((call) => call.arguments));
    assert.deepEqual(live.messages.at(-1).tool_calls.map((call) => call.id), selected.toolCalls.map((call) => call.id));
    assert.equal(live.coveredReadToolResults.get(selected.toolCalls[0].id), oldContent);
    assert.equal(live.coveredReadToolResults.has(selected.toolCalls[2].id), false, "pre-command cache is not installed for a later observation of the same path");
    const toolPort = executionToolPort.createRuntimeV2ToolPort(ports);
    const receipts = [];
    for (const [index, call] of selected.toolCalls.entries()) {
      receipts.push(await toolPort.execute({ command: { ...command("acting"), idempotencyKey: `mixed-${index}`, kind: "execute_tool", payload: { toolCallId: call.id, toolName: call.name, arguments: call.arguments } }, signal: new AbortController().signal }));
    }
    assert.equal(receipts[0].receiptOrigin, "replayed");
    assert.equal(receipts[1].status, "succeeded");
    assert.equal(receipts[2].status, "succeeded");
    assert.notEqual(receipts[2].receiptOrigin, "replayed");
    assert.match(live.messages.at(-1).content, /fresh/);
    assert.doesNotMatch(live.messages.at(-1).content, /"old"/);
    assert.deepEqual(executions, ["run_command", "read_file", "read_file"], "source versioning rereads fresh bytes, while the first cached read does not cross IPC");
  } finally {
    providerRequest.requestRuntimeV2ProviderOnce = originalRequest;
    Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", originalSurface);
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("real ProviderPort and ToolPort share one Run window across CLI and mixed observation batches", async (t) => {
  for (const names of [["run_command", "run_command", "run_command"], ["read_file", "load_skill", "run_command"]]) {
    await t.test(names.join(" + "), async () => {
      const live = executionTypes.createRuntimeV2LiveExecutionState();
      live.providerLaneProfile = { schemaVersion: "provider-lane.v1", nativeTools: true, requiredToolChoice: false, streaming: true, textToolEnvelope: true, reasoning: false, imageInput: false, toolResultRole: "tool" };
      live.messages = [{ role: "system", content: "[MAIN RUNTIME V2] budget fixture" }, { role: "user", content: "Inspect the requested data." }];
      const calls = names.map((name, index) => ({ id: `wire-${index}`, name, arguments: name === "run_command"
        ? { command: `example inspect-${index}` }
        : name === "load_skill" ? { skill_id: "s:fixture" } : { path: "state.json" } }));
      const definitions = [...new Set(names)].map((name) => ({ ...definition(name), function: { ...definition(name).function,
        parameters: { type: "object", properties: { command: { type: "string" }, path: { type: "string" }, skill_id: { type: "string" } }, required: [name === "run_command" ? "command" : name === "load_skill" ? "skill_id" : "path"] },
      } }));
      const originalSurface = Object.getOwnPropertyDescriptor(executionContext, "providerToolDefinitionsForCommand");
      const originalRequest = providerRequest.requestRuntimeV2ProviderOnce;
      const toolExecutor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
      const originalExecute = toolExecutor.executeTool;
      const originalAuthorize = authorization.authorizeToolForCurrentTurn;
      const actualExecutions = [];
      const source = "s".repeat(500);
      const skill = "SKILL_GUIDANCE_ONLY\n" + "g".repeat(500);
      let counter = 0;
      Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", { configurable: true, enumerable: true, value: () => definitions });
      providerRequest.requestRuntimeV2ProviderOnce = async () => runtime.normalizeProviderResponseV1({ tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
      authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
      toolExecutor.executeTool = async (name, args) => {
        actualExecutions.push({ name, args });
        if (name === "read_file") return source;
        if (name === "load_skill") return skill;
        return { exitCode: 0, success: true, stdout: JSON.stringify({ data: "q\"\\😀".repeat(8_000) }), stderr: "", stdoutTruncated: false, stderrTruncated: false };
      };
      const budget = { readWindowChars: 64_000, contextLimit: 122_880, inputBudget: 101_581, outputBudget: 4_096 };
      const skillCatalog = { entries: [{ id: "fixture", name: "Fixture", description: "Read guidance", source: "panel", content: skill, entryPath: null, basePath: null, version: "fixture-v1", allowImplicitInvocation: true, supportingFiles: [] }], explicitSkillIds: [], warnings: [], loadedAt: 1 };
      const ports = { get: () => ({}), context: { turnId: "turn", runtimeRunIntent: "execute", runtimeContextBudget: budget, skillCatalog, runWorkspace: "/tmp/command-budget-fixture", runSessionKey: "session", phaseLanguage: "en" }, live, nextId: (scope) => `${scope}-${++counter}`, now: () => 100, logStoreEvent() {} };
      try {
        const selected = await providerPort.createRuntimeV2ProviderPort(ports).request({ command: command("acting"), signal: new AbortController().signal });
        assert.deepEqual(selected.toolCalls.map((call) => call.name), names);
        const shared = Math.floor(budget.readWindowChars / names.length);
        assert.deepEqual([...live.parallelReadCountByToolCallId.values()], names.map(() => names.length));
        const toolPort = executionToolPort.createRuntimeV2ToolPort(ports);
        const receipts = [];
        for (const [index, call] of selected.toolCalls.entries()) {
          receipts.push(await toolPort.execute({ command: { ...command("acting"), idempotencyKey: `budget-${index}`, kind: "execute_tool", payload: { toolCallId: call.id, toolName: call.name, arguments: call.arguments } }, signal: new AbortController().signal }));
        }
        assert.ok(receipts.every((receipt) => receipt.type === "tool.completed" && receipt.status === "succeeded"), JSON.stringify(receipts.map((receipt) => ({ type: receipt.type, status: receipt.status, failureKind: receipt.failureKind, message: receipt.presentation?.message.slice(0, 200) }))));
        const results = live.messages.filter((message) => message.role === "tool");
        assert.equal(results.length, names.length);
        assert.ok(results.reduce((total, message) => total + message.content.length, 0) <= budget.readWindowChars);
        for (const [index, name] of names.entries()) {
          if (name === "run_command") {
            assert.ok(results[index].content.length <= shared);
            const partial = JSON.parse(results[index].content);
            assert.equal(partial.truncated, true);
            assert.equal(partial.content.length, partial.returnedRange.endChar);
          } else {
            const execution = actualExecutions.find((entry) => entry.name === name && entry.args.__raw !== true);
            assert.ok(execution.args.max_chars > 0 && execution.args.max_chars <= shared, "each source contract receives the same allocation once");
            if (name === "load_skill") {
              assert.equal(results[index].content, skill);
              assert.ok(receipts[index].evidence.every((item) => item.kind === "tool"), "Skill guidance grants no source lease or mutation evidence");
            } else assert.ok(results[index].content.includes(source), "the versioned source envelope is not cropped again");
          }
        }
        assert.equal(live.hasExecutedMutationEffect, false);
        assert.equal(live.parallelReadCountByToolCallId.size, 0);
        assert.equal(actualExecutions.filter((entry) => entry.name === "run_command").length, names.filter((name) => name === "run_command").length);
      } finally {
        providerRequest.requestRuntimeV2ProviderOnce = originalRequest;
        Object.defineProperty(executionContext, "providerToolDefinitionsForCommand", originalSurface);
        toolExecutor.executeTool = originalExecute;
        authorization.authorizeToolForCurrentTurn = originalAuthorize;
      }
    });
  }
});

test("runtimeV2CollaborationPayload exposes active allowedPaths, preserves up to 8 failed children at zero capacity, and tracks settled counts", () => {
  const run = {
    sessionKey: "session-collab-payload",
    sessionEpoch: "epoch",
    turnId: "turn-collab-payload",
    runId: "run-collab-payload",
    parentRunId: null,
    attemptId: "attempt",
  };
  const makeJob = (index, status, allowedPaths = [`src/file-${index}.ts`]) => ({
    id: `child-${index}`,
    run: {
      ...run,
      runId: `${run.runId}:child:${index}`,
      parentRunId: run.runId,
    },
    parentRunId: run.runId,
    scopeKey: `scope-${index}`,
    name: `worker-${index}`,
    taskKind: "review",
    objective: `Inspect ${index}`,
    allowedPaths,
    status,
    requestedAt: 10 + index,
    firstTokenAt: status === "queued" ? null : 11 + index,
    closedAt: status === "queued" || status === "running" ? null : 20 + index,
    summary: status === "failed" || status === "degraded" ? `Summary ${index}` : null,
    report: null,
  });

  const activeState = {
    run: { identity: run, status: "running", phase: "acting", terminalOutcome: null },
    events: [],
    subagents: [
      makeJob(1, "running", ["src/a.ts", "src/b.ts"]),
      ...Array.from({ length: 10 }, (_unused, idx) =>
        makeJob(idx + 2, idx % 2 === 0 ? "failed" : "degraded")
      ),
    ],
  };
  const whileActive = runtime.runtimeV2CollaborationPayload(activeState, {
    subagentPreference: "preferred",
    subagentCapacity: 0,
  });
  assert.deepEqual(whileActive.activeSubagents, [{
    id: "child-1",
    name: "worker-1",
    accessMode: "read",
    objective: "Inspect 1",
    allowedPaths: ["src/a.ts", "src/b.ts"],
  }]);
  assert.equal(whileActive.failedSubagents.length, 8, "failedSubagents keeps up to 8 entries even when capacity drops to 0");
  assert.deepEqual(
    whileActive.failedSubagents.map((entry) => entry.id),
    ["child-4", "child-5", "child-6", "child-7", "child-8", "child-9", "child-10", "child-11"],
  );
  assert.equal(whileActive.settledSubagentCount, 10);
  assert.equal(whileActive.allSubagentsSettled, false);

  const settledState = {
    ...activeState,
    subagents: [
      makeJob(1, "completed", ["src/a.ts", "src/b.ts"]),
      makeJob(2, "degraded", ["src/c.ts"]),
    ],
  };
  const whenAllSettled = runtime.runtimeV2CollaborationPayload(settledState, {
    subagentPreference: "allowed",
    subagentCapacity: 2,
  });
  assert.deepEqual(whenAllSettled.activeSubagents, []);
  assert.equal(whenAllSettled.settledSubagentCount, 2);
  assert.equal(whenAllSettled.allSubagentsSettled, true);

  const noChildrenState = { ...activeState, subagents: [] };
  const whenNoneSpawned = runtime.runtimeV2CollaborationPayload(noChildrenState, {
    subagentPreference: "allowed",
    subagentCapacity: 2,
  });
  assert.equal(whenNoneSpawned.settledSubagentCount, 0);
  assert.equal(whenNoneSpawned.allSubagentsSettled, false);
});

test("guidance keeps assignment text outside source rows and avoids instructions for missing tools", () => {
  const active = [{ id: "child", objective: "Inspect dependencies", allowedPaths: ["src/a.ts"] }];
  const prompt = providerRequest.providerModeInstruction({
    payload: { mode: "execute", activeSubagents: active },
  }, "", {
    hasMutation: true, hasCreateFile: true, hasReadFile: true, hasWaitSubagents: false,
    hasMaterializedSourceEvidence: true,
    materializedSourceCoverage: [{ target: "src/a.ts", complete: true, windows: [{ startLine: 1, endLine: 3 }] }],
  });
  assert.ok(prompt.split("\n").includes('"src/a.ts" full 1-3'));
  assert.match(prompt, /Inspect dependencies/);
  assert.doesNotMatch(prompt, /wait_subagents|tool_search|use write_file/);
  const fragment = providerRequest.providerModeInstruction({
    payload: { mode: "validate" },
  }, "", { hasMutation: true, hasReadFile: true, unityProjectFragment: true });
  assert.match(fragment, /Unity compilation did not run.*report what remains unverified/);
  assert.doesNotMatch(fragment, /update_tasks|mcs|only when a real project validator/);
});

test("Analyze distinguishes work to take over from child work still in flight", () => {
  const prompt = providerRequest.providerModeInstruction({ payload: {
    mode: "analyze", activeSubagents: [{ id: "reading", objective: "Review caches" }],
    failedSubagents: [{ id: "closed", objective: "Check cleanup", summary: "No report" }],
  } }, "", { hasReadFile: true, hasWaitSubagents: true, turnTasksAnchor: "Existing checklist" });
  assert.match(prompt, /reading.*Review caches/);
  assert.match(prompt, /Check cleanup.*No report/);
  assert.match(prompt, /take over/i);
  assert.match(prompt, /independent work.*wait_subagents/i);
  assert.match(prompt, /Existing checklist/);
});

test("providerModeInstruction gates collaboration hints on live activeSubagents, capacity, and allSubagentsSettled", () => {
  const activeInstruction = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      collaborationPreferred: true,
      remainingSubagentCapacity: 0,
      allSubagentsSettled: false,
      activeSubagents: [{
        id: "review-a",
        name: "Reviewer A",
        objective: "Inspect module A",
        allowedPaths: ["src/a.ts", "src/b.ts"],
      }],
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: true,
    hasWaitSubagents: true,
  });
  assert.match(activeInstruction, /Reviewer A \(review-a\) \[paths: src\/a\.ts, src\/b\.ts\]: Inspect module A/);
  assert.match(activeInstruction, /read-only Reviewer A/);
  const paths = Array.from({ length: 23 }, (_, i) => `src/components/section-${i}/implementation.ts`);
  const goal = "Trace the public API and report any missing registrations.";
  const activeScope = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      activeSubagents: [{ id: "api", allowedPaths: paths, objective: goal }],
    },
  }, "", { hasMutation: true, hasWaitSubagents: true });
  assert.ok(activeScope.includes(paths.join(", ")), "show the admitted paths without splitting an entry");
  assert.ok(activeScope.includes(goal), "a long scope must not crowd out the child's objective");
  const staged = providerRequest.providerModeInstruction({
    payload: { mode: "execute", activeSubagents: [{ id: "worker-a", name: "worker-a", accessMode: "write" }] },
  }, "", { hasMutation: true, hasWaitSubagents: true });
  assert.match(staged, /staged edit worker-a/);
  assert.doesNotMatch(staged, /worker-a \(worker-a\)/);
  assert.match(activeInstruction, /independent work.*wait_subagents.*only/i);
  assert.match(activeInstruction, /optional read-only.*subagent_ids.*dependency/i);
  const wait = executionToolDefinitions.runtimeV2ToolDefinitions().find(tool => tool.function.name === "wait_subagents");
  assert.match(wait.function.description, /可选只读.*subagent_ids.*dependency/);
  assert.doesNotMatch(wait.function.parameters.properties.subagent_ids.description, /omit to wait for all/i);
  assert.deepEqual(wait.function.parameters.required, [], "ordinary waits may still join all required tasks");
  assert.match(activeInstruction, /No child slots available/i);
  assert.doesNotMatch(activeInstruction, /explicitly prefers collaboration/i);
  assert.doesNotMatch(activeInstruction, /All spawned subagents have finished/i);

  const settledInstruction = providerRequest.providerModeInstruction({
    payload: {
      mode: "execute",
      collaborationPreferred: true,
      remainingSubagentCapacity: 2,
      allSubagentsSettled: true,
      activeSubagents: [],
      delegationSourceTargets: [{ path: "earlier-source.ts" }],
    },
  }, "", {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: true,
    hasWaitSubagents: true,
  });
  assert.doesNotMatch(settledInstruction, /Child work is active/i, "stabilized wait_subagents schema alone must not claim child work is active");
  assert.match(settledInstruction, /No active subagents remain.*use relevant findings directly/i);
  assert.doesNotMatch(settledInstruction, /call wait_subagents|must.*verify each/i);
  assert.match(settledInstruction, /2 free child request slots/i);
  assert.match(settledInstruction, /earlier-source\.ts/);
  assert.doesNotMatch(settledInstruction, /prefers collaboration|delegate independent work early/i);
});

test("executionSchedulerPort logs rejected spawns in catch, returns empty on wait with no active children, and writes batch-settled anchor on finalJoin", async () => {
  const run = {
    sessionKey: "session-scheduler-c3",
    sessionEpoch: "epoch",
    turnId: "turn-scheduler-c3",
    runId: "run-scheduler-c3",
    parentRunId: null,
    attemptId: "attempt",
  };
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{
      id: "spawn-too-many",
      type: "function",
      function: { name: "spawn_subagent", arguments: "{}" },
    }, {
      id: "wait-no-active",
      type: "function",
      function: { name: "wait_subagents", arguments: "{}" },
    }],
  });
  const logged = [];
  const port = schedulerPort.createRuntimeV2SchedulerPort({
    get: () => ({ runtimeV2Checkpoints: {} }),
    context: { runWorkspace: "/fixture", turnId: run.turnId },
    live,
    nextId: (scope) => `${scope}-1`,
    now: () => 100,
    lifecycleDeadlineAt: 200_000,
    logStoreEvent: (name, payload) => logged.push({ name, payload }),
  });

  await assert.rejects(
    port.prepareSchedule({
      command: {
        idempotencyKey: "schedule-over-limit",
        kind: "schedule_subagents",
        phase: "observing",
        run,
        payload: {
          toolCallId: "spawn-too-many",
          maxActiveSubagents: 2,
          arguments: {
            task_key: "over-limit-scope",
            objective: "Inspect the selected files",
            required_paths: Array.from({ length: 20 }, (_, i) => "src/" + "a".repeat(200) + i + ".ts").join(","),
          },
        },
      },
    }),
    /4000 characters/i,
  );
  const rejectedLog = logged.find((entry) =>
    entry.name === "runtime_v2_subagent_schedule_rejected"
  );
  assert.ok(rejectedLog, "prepareSchedule catch block must log runtime_v2_subagent_schedule_rejected");
  assert.equal(rejectedLog.payload.turnId, run.turnId);
  assert.equal(rejectedLog.payload.runId, run.runId);
  assert.equal(rejectedLog.payload.scopeKey, "over-limit-scope");
  assert.match(rejectedLog.payload.reason, /4000 characters/i);

  const waitEvents = await port.execute({
    command: {
      idempotencyKey: "join-when-none-active",
      kind: "join_subagents",
      phase: "acting",
      run,
      payload: {
        toolCallId: "wait-no-active",
        requestedJobIds: [],
        jobIds: [],
      },
    },
    run,
    signal: new AbortController().signal,
    scheduledSubagents: [],
  });
  assert.deepEqual(waitEvents, []);
  const waitToolResult = live.messages.find((message) =>
    message.role === "tool" && message.tool_call_id === "wait-no-active"
  );
  assert.ok(waitToolResult);
  assert.match(String(waitToolResult.content), /SUBAGENT_WAIT_NO_ACTIVE/);
  assert.match(String(waitToolResult.content), /do not call wait_subagents again/i);

  const completedJob = {
    id: "child-ok",
    run: { ...run, runId: `${run.runId}:child:ok`, parentRunId: run.runId },
    parentRunId: run.runId,
    scopeKey: "review-a",
    taskKind: "review",
    objective: "Inspect a.ts",
    allowedPaths: ["src/a.ts"],
    status: "running",
    requestedAt: 10,
    firstTokenAt: 20,
    closedAt: 30,
    summary: null,
    report: null,
  };
  const degradedJob = {
    ...completedJob,
    id: "child-deg",
    run: { ...run, runId: `${run.runId}:child:deg`, parentRunId: run.runId },
    scopeKey: "review-b",
    objective: "Inspect b.ts",
    allowedPaths: ["src/b.ts"],
  };
  live.childRuns.set(completedJob.id, Promise.resolve({
    job: completedJob,
    status: "completed",
    summary: "Checked src/a.ts.",
    report: null,
    inheritedEvidence: [],
    evidence: [{ id: "child:ok:E1", kind: "subagent", target: "src/a.ts", version: "v1" }],
  }));
  live.childRuns.set(degradedJob.id, Promise.resolve({
    job: degradedJob,
    status: "degraded",
    summary: "Partial findings for src/b.ts.",
    report: null,
    inheritedEvidence: [],
    evidence: [{ id: "child:deg:E1", kind: "subagent", target: "src/b.ts", version: "v1" }],
  }));
  live.childTelemetry.set(completedJob.id, { firstTokenAt: 20, closedAt: 30 });
  live.childTelemetry.set(degradedJob.id, { firstTokenAt: 21, closedAt: 35 });

  await port.execute({
    command: {
      idempotencyKey: "auto-final-join",
      kind: "join_subagents",
      phase: "acting",
      run,
      payload: {
        mode: "read_only",
        jobIds: [completedJob.id, degradedJob.id],
        finalJoin: true,
      },
    },
    run,
    signal: new AbortController().signal,
    scheduledSubagents: [completedJob, degradedJob],
  });
  const batchAnchor = live.messages.find((message) =>
    message.role === "system" &&
    typeof message.content === "string" &&
    message.content.startsWith("[runtime-v2 context: subagent-batch-settled]")
  );
  assert.ok(batchAnchor, "finalJoin without toolCallId must write subagent-batch-settled anchor");
  assert.match(String(batchAnchor.content), /Total settled subagents: 2 \(completed: 1, degraded: 1\)/);
  assert.match(String(batchAnchor.content), /child-ok \[src\/a\.ts\]: completed/);
  assert.match(String(batchAnchor.content), /child-deg \[src\/b\.ts\]: degraded/);
  assert.match(String(batchAnchor.content), /No active subagents remain/i);
});

test("buildRuntimeV2DecisionView preserves prior substantive audit across canceled stubs and retains latest update_tasks", () => {
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2]\nWorkspace: /unity" },
    { role: "user", content: "检查评估当前的unity开发框架代码" },
    { role: "assistant", content: "评估结论：1. ObjectPoolManager 空壳；2. AddressableLoader 忙等；3. DataConfigManager 忙等。" },
    { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[runtime-v2 cross-turn grounding] Prior-turn answers are historical clues." },
    { role: "user", content: "修复全部问题" },
    { role: "assistant", content: "用户已取消，本回合已完成收口。" },
    { role: "user", content: "继续完成修复", runtimeTurnId: "turn-4" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call-tasks",
          type: "function",
          function: {
            name: "update_tasks",
            arguments: JSON.stringify({ tasks: [{ id: "task-1", title: "修复 DataConfigManager", status: "in_progress" }] }),
          },
        },
        {
          id: "call-read",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "Assets/A.cs" }) },
        },
      ],
    },
    { role: "tool", tool_call_id: "call-tasks", content: '{"status":"tasks_updated"}' },
    {
      role: "tool",
      tool_call_id: "call-read",
      content: [
        "READ_FILE_RESULT",
        "path: Assets/A.cs",
        "contentVersion: sha-a-1",
        "truncated: false",
        "totalLines: 1",
        "totalChars: 12",
        "returnedLines: 1-1",
        "returnedChars: 12",
        "---CONTENT START---",
        "class A {}",
        "---CONTENT END---",
      ].join("\n"),
    },
  ];
  const view = providerHistory.buildRuntimeV2DecisionView(messages, {
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([["call-read", { target: "Assets/A.cs", version: "sha-a-1" }]]),
    invalidatedSourceReadToolCallIds: new Set(),
    rejectedActionIdentities: new Set(),
  });
  const rendered = view.map((m) => String(m.content || "")).join("\n");
  assert.match(rendered, /DataConfigManager 忙等/);
  assert.match(rendered, /cross-turn grounding/);
  assert.ok(view.some((m) => m.tool_call_id === "call-tasks"), "latest update_tasks receipt must survive decision projection");
});

test("post-write receipts distinguish missing text from a full write without copying internal hashes", () => {
  const { applyRuntimeV2PostWriteSourceReceipt: receipt } = loadTs(path.join(
    workspaceRoot, "src/store/runtime/executionMutationRejection.ts",
  ));
  const evidence = ["a", "b"].map(name => ({
    kind: "mutation", target: `src/${name}.ts`, version: `sha256-${name.repeat(64)}`,
  }));
  const project = (toolName, items = evidence) => receipt({
    toolName, output: "done", consoleReceipt: "done",
    completion: { type: "tool.completed", status: "succeeded", effectKind: "workspace_change", evidence: items },
  });
  const patch = project("apply_patch");
  assert.equal(patch.modelReceiptText.match(/read_file/g)?.length, 1);
  assert.doesNotMatch(patch.modelReceiptText, /sha256-/);
  assert.deepEqual(patch.completion.evidence, evidence);
  assert.match(project("replace_in_file", [evidence[0]]).modelReceiptText, /read_file/);
  assert.equal(project("write_file", [evidence[0]]).modelReceiptText, "done");
  assert.equal(project("apply_patch", [{ ...evidence[0], version: "deleted" }]).modelReceiptText, "done");
});

test("post-write replace_in_file window grants follow-up lease on same target and preserves sibling file leases", () => {
  const { buildPostMutationReadFileWindowForModel } = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  const { recordRuntimeV2CommittedToolEffect } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionEffectEvidence.ts"));
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderEffectFacts.ts"));

  const version1 = `sha256-${"1".repeat(64)}`;
  const version2 = `sha256-${"2".repeat(64)}`;
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.latestProviderRequestSourceCoverage = [
    { target: "Assets/A.cs", version: version1, totalLines: 2, complete: true, windows: [{ startLine: 1, endLine: 2, content: "class A {}\nvoid Old() {}" }] },
    { target: "Assets/B.cs", version: version1, totalLines: 1, complete: true, windows: [{ startLine: 1, endLine: 1, content: "class B {}" }] },
  ];
  live.mutationSourceCoverageByToolCallId.set("call-edit-b", live.latestProviderRequestSourceCoverage);
  const ports = {
    get: () => ({ config: { language: "zh" }, currentTurnExecutionConsent: { turnId: "t1", granted: true } }),
    context: { turnId: "t1", runWorkspace: "/workspace", phaseLanguage: "zh" },
    live,
    nextId: (p) => `${p}-1`,
    now: () => 1000,
    logStoreEvent() {},
  };

  recordRuntimeV2CommittedToolEffect({
    ports,
    effectKind: "workspace_change",
    status: "succeeded",
    mutatedTargets: ["Assets/A.cs"],
  });
  const remainingB = live.mutationSourceCoverageByToolCallId.get("call-edit-b");
  assert.equal(remainingB?.length, 1);
  assert.equal(remainingB?.[0].target, "Assets/B.cs");

  const updatedSource = "class A {}\nvoid NewMethod() {}";
  const postWindow = buildPostMutationReadFileWindowForModel({
    path: "Assets/A.cs",
    newContent: updatedSource,
    contentVersion: version2,
    replaceText: "void NewMethod() {}",
  });
  assert.match(postWindow, /READ_FILE_RESULT/);

  const turn = { workspaceKey: "/workspace", sessionKey: "/workspace:1", sessionEpoch: "e1", turnId: "t1", clientSubmissionId: "s1" };
  const run = { ...turn, runId: "r1", parentRunId: null, attemptId: "a1" };
  const aggregate = {
    turn,
    run: { identity: run, status: "running" },
    strategy: "execute",
    phase: "acting",
    events: [
      {
        type: "command.scheduled",
        sequence: 1,
        run,
        command: { idempotencyKey: "k-edit-a", kind: "execute_tool", phase: "acting", run, payload: { toolCallId: "call-edit-a", toolName: "replace_in_file", arguments: { path: "Assets/A.cs" } } },
      },
      {
        type: "tool.completed",
        sequence: 2,
        run,
        idempotencyKey: "k-edit-a",
        status: "succeeded",
        effectKind: "workspace_change",
        modelContent: `REPLACE_IN_FILE_RESULT: ok\n${postWindow}`,
        evidence: [{ id: "M1", kind: "mutation", target: "Assets/A.cs", version: version2, previousVersion: version1 }],
      },
    ],
  };
  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.equal(effects.sourceReadVersionsByToolCallId.get("call-edit-a")?.version, version2);

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2]\nWorkspace: /workspace" },
    { role: "user", content: "Fix A.cs", runtimeTurnId: "t1" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call-edit-a", type: "function", function: { name: "replace_in_file", arguments: '{"path":"Assets/A.cs"}' } }],
    },
    { role: "tool", tool_call_id: "call-edit-a", content: `REPLACE_IN_FILE_RESULT: ok\n${postWindow}` },
  ];
  const view = providerHistory.buildRuntimeV2DecisionView(messages, effects);
  const coverage = providerHistory.materializedRuntimeV2SourceCoverage(view, "/workspace", effects);
  assert.equal(coverage.length, 1);
  assert.equal(coverage[0].target, "Assets/A.cs");
  assert.equal(coverage[0].version, version2);
  assert.equal(coverage[0].complete, true);
});

test("verifiedUnchangedWorkspaceVersions preserves matching source lease across shell commands while changed or omitted paths invalidate", () => {
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderEffectFacts.ts"));
  const v1 = `sha256-${"a".repeat(64)}`;
  const v2 = `sha256-${"b".repeat(64)}`;
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  const baseEvents = [
    {
      type: "command.scheduled", sequence: 1, run,
      command: { idempotencyKey: "k-read", kind: "execute_tool", phase: "acting", run, payload: { toolCallId: "call-read-ignore", toolName: "write_file", arguments: { path: ".gitignore", content: "Library/" } } },
    },
    {
      type: "tool.completed", sequence: 2, run, idempotencyKey: "k-read", status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "M1", kind: "mutation", target: ".gitignore", version: v1, previousVersion: "deleted" }],
    },
    {
      type: "command.scheduled", sequence: 3, run,
      command: { idempotencyKey: "k-shell", kind: "execute_tool", phase: "acting", run, payload: { toolCallId: "call-shell", toolName: "run_command", arguments: { command: "git add -A", cwd: "." } } },
    },
  ];

  // Matching verifiedUnchangedWorkspaceVersions preserves the lease.
  const preserved = deriveRuntimeV2ProviderEffectFacts({
    run: { identity: run, phase: "acting", status: "running" },
    events: [...baseEvents, {
      type: "tool.completed", sequence: 4, run, idempotencyKey: "k-shell", status: "succeeded",
      effectKind: "external_operation", operationName: "run_command", evidence: [],
      verifiedUnchangedWorkspaceVersions: [{ target: ".gitignore", version: v1 }],
    }],
  });
  assert.equal(preserved.invalidatedSourceReadToolCallIds.has("call-read-ignore"), false);

  // Omitted probe entry invalidates conservatively.
  const omitted = deriveRuntimeV2ProviderEffectFacts({
    run: { identity: run, phase: "acting", status: "running" },
    events: [...baseEvents, {
      type: "tool.completed", sequence: 4, run, idempotencyKey: "k-shell", status: "succeeded",
      effectKind: "external_operation", operationName: "run_command", evidence: [],
    }],
  });
  assert.equal(omitted.invalidatedSourceReadToolCallIds.has("call-read-ignore"), true);

  // Mismatched hash invalidates conservatively.
  const drifted = deriveRuntimeV2ProviderEffectFacts({
    run: { identity: run, phase: "acting", status: "running" },
    events: [...baseEvents, {
      type: "tool.completed", sequence: 4, run, idempotencyKey: "k-shell", status: "succeeded",
      effectKind: "external_operation", operationName: "run_command", evidence: [],
      verifiedUnchangedWorkspaceVersions: [{ target: ".gitignore", version: v2 }],
    }],
  });
  assert.equal(drifted.invalidatedSourceReadToolCallIds.has("call-read-ignore"), true);
});

test("latestSameRunCreatedFileVersion allows deleting same-Run created files and rejects pre-existing or shell-mutated files", () => {
  const { latestSameRunCreatedFileVersion } = loadTs("src/store/runtime/executionMutationPreflight.ts");
  const run = { sessionKey: "/tmp/ws:1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  const v1 = `sha256-${"a".repeat(64)}`;
  const v2 = `sha256-${"b".repeat(64)}`;
  const ws = "/tmp/ws";

  // Created in this Run -> returns exact version even without source read lease.
  const created = {
    run: { identity: run, phase: "acting", status: "running" },
    events: [{
      type: "tool.completed", sequence: 1, run, idempotencyKey: "w1", status: "succeeded",
      effectKind: "workspace_change",
      mutationRequests: [{ target: "tmp/_helper.py", operation: "create" }],
      evidence: [{ id: "M1", kind: "mutation", target: "tmp/_helper.py", version: v1 }],
    }],
  };
  assert.equal(latestSameRunCreatedFileVersion(created, "tmp/_helper.py", ws), v1);

  // Modified later in this Run -> returns updated version.
  const modified = {
    ...created,
    events: [...created.events, {
      type: "tool.completed", sequence: 2, run, idempotencyKey: "w2", status: "succeeded",
      effectKind: "workspace_change",
      mutationRequests: [{ target: "tmp/_helper.py", operation: "modify" }],
      evidence: [{ id: "M2", kind: "mutation", target: "tmp/_helper.py", version: v2 }],
    }],
  };
  assert.equal(latestSameRunCreatedFileVersion(modified, "tmp/_helper.py", ws), v2);

  // Pre-existing file modified (not created) in this Run -> undefined (still requires visible source lease).
  const preExisting = {
    run: { identity: run, phase: "acting", status: "running" },
    events: [{
      type: "tool.completed", sequence: 1, run, idempotencyKey: "w1", status: "succeeded",
      effectKind: "workspace_change",
      mutationRequests: [{ target: "src/app.ts", operation: "modify" }],
      evidence: [{ id: "M1", kind: "mutation", target: "src/app.ts", version: v1 }],
    }],
  };
  assert.equal(latestSameRunCreatedFileVersion(preExisting, "src/app.ts", ws), undefined);

  // External shell changed it -> invalidated back to undefined.
  const shellChanged = {
    ...created,
    events: [...created.events, {
      type: "tool.completed", sequence: 3, run, idempotencyKey: "sh1", status: "succeeded",
      effectKind: "external_operation", evidence: [],
      observedWorkspaceVersions: [{ target: "tmp/_helper.py", previousVersion: v1, version: v2 }],
    }],
  };
  assert.equal(latestSameRunCreatedFileVersion(shellChanged, "tmp/_helper.py", ws), undefined);

  // Already deleted -> undefined.
  const deleted = {
    ...created,
    events: [...created.events, {
      type: "tool.completed", sequence: 4, run, idempotencyKey: "d1", status: "succeeded",
      effectKind: "workspace_change",
      mutationRequests: [{ target: "tmp/_helper.py", operation: "delete" }],
      evidence: [],
    }],
  };
  assert.equal(latestSameRunCreatedFileVersion(deleted, "tmp/_helper.py", ws), undefined);
});

test("buildRuntimeV2DecisionView folds superseded wait_command_job polls per job_id", () => {
  const { buildRuntimeV2DecisionView } = loadTs("src/store/runtime/executionProviderDecisionView.ts");
  const msgs = [
    { role: "system", content: "[MAIN RUNTIME V2] test" },
    { role: "user", content: "Download model and verify." },
    { role: "assistant", content: "", tool_calls: [{ id: "wait-1", type: "function", function: { name: "wait_command_job", arguments: JSON.stringify({ job_id: "job-A" }) } }] },
    { role: "tool", tool_call_id: "wait-1", content: "job_id: job-A\nstatus: running\nbytes_delta: 100" },
    { role: "assistant", content: "", tool_calls: [{ id: "wait-2", type: "function", function: { name: "wait_command_job", arguments: JSON.stringify({ job_id: "job-B" }) } }] },
    { role: "tool", tool_call_id: "wait-2", content: "job_id: job-B\nstatus: running\nbytes_delta: 50" },
    { role: "assistant", content: "", tool_calls: [{ id: "wait-3", type: "function", function: { name: "wait_command_job", arguments: JSON.stringify({ job_id: "job-A" }) } }] },
    { role: "tool", tool_call_id: "wait-3", content: "job_id: job-A\nstatus: running\nbytes_delta: 500" },
    { role: "assistant", content: "", tool_calls: [{ id: "read-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) } }] },
    { role: "tool", tool_call_id: "read-1", content: "ok" },
  ];
  const projected = buildRuntimeV2DecisionView(msgs);
  const retainedCallIds = projected.flatMap((m) => m.role === "tool" ? [m.tool_call_id] : []);
  assert.equal(retainedCallIds.includes("wait-1"), false, "earlier poll for job-A should be folded");
  assert.equal(retainedCallIds.includes("wait-2"), true, "latest poll for job-B should be kept");
  assert.equal(retainedCallIds.includes("wait-3"), true, "latest poll for job-A should be kept");
});

test("wait_command_job is dynamically gated on activeCommandJobs", () => {
  const { selectRuntimeV2ProviderToolDefinitions } = loadTs("src/store/runtime/executionProviderTools.ts");
  const { runtimeV2ToolDefinitions } = loadTs("src/store/runtime/executionToolDefinitions.ts");
  const { createRuntimeV2LiveExecutionState } = loadTs("src/store/runtime/executionTypes.ts");
  const available = runtimeV2ToolDefinitions({}, null);
  const live = createRuntimeV2LiveExecutionState();
  const baseCommand = { kind: "request_model", phase: "acting", run: { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" }, payload: { mode: "execute" } };
  const ports = { context: { runWorkspace: "/tmp/ws", runSessionKey: "s", phaseLanguage: "en" }, live, get: () => ({}), now: () => 1, nextId: (s) => s, logStoreEvent() {} };
  const idleNames = selectRuntimeV2ProviderToolDefinitions({ ports, command: baseCommand, available, aggregate: { strategy: "execute", objective: { text: "run dl" }, subagents: [], events: [] }, hasWorkspace: true, sessionKey: "s", objectiveText: "run dl" }).map((t) => t.function.name);
  assert.equal(idleNames.includes("wait_command_job"), false, "wait_command_job must not add idle schema tax");

  live.activeCommandJobs.set("job-1", { command: "uv run dl.py", startedAt: 1 });
  const activeNames = selectRuntimeV2ProviderToolDefinitions({ ports, command: baseCommand, available, aggregate: { strategy: "execute", objective: { text: "run dl" }, subagents: [], events: [] }, hasWorkspace: true, sessionKey: "s", objectiveText: "run dl" }).map((t) => t.function.name);
  assert.equal(activeNames.includes("wait_command_job"), true, "wait_command_job must appear once a background job is active");
  assert.deepEqual(activeNames.slice(0, idleNames.length), idleNames, "wait_command_job must append at the tail without shifting prior tool indices");

  live.activeCommandJobs.clear();
  const afterExitNames = selectRuntimeV2ProviderToolDefinitions({ ports, command: baseCommand, available, aggregate: { strategy: "execute", objective: { text: "run dl" }, subagents: [], events: [] }, hasWorkspace: true, sessionKey: "s", objectiveText: "run dl" }).map((t) => t.function.name);
  assert.deepEqual(afterExitNames, activeNames, "once admitted in a turn, wait_command_job must remain stably present after the job exits");
});

test("upsertRuntimeV2ContextAnchor stays append-only and protects only the latest copy per key", () => {
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2]" },
    { role: "user", content: "work" },
  ];
  providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "subagent-batch-settled", content: "Settled: 1" });
  const firstIdx = live.messages.length - 1;
  live.messages.push({ role: "assistant", content: "Continuing." });
  providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "subagent-batch-settled", content: "Settled: 2" });
  assert.equal(live.messages[firstIdx].content, "[runtime-v2 context: subagent-batch-settled]\nSettled: 1", "earlier anchor must not be spliced out");
  assert.equal(live.messages.at(-1).content, "[runtime-v2 context: subagent-batch-settled]\nSettled: 2");
  const lenBeforeSame = live.messages.length;
  providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "subagent-batch-settled", content: "Settled: 2" });
  assert.equal(live.messages.length, lenBeforeSame, "identical trailing anchor is a no-op");
  providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "subagent-batch-settled", content: "Settled: 3" });
  assert.equal(live.messages.length, lenBeforeSame, "updating trailing anchor replaces in place");
  const { runtimeDecisionAnchorIndices } = loadTs("src/store/runtime/executionProviderAnchors.ts");
  const protectedIndices = runtimeDecisionAnchorIndices(live.messages);
  assert.equal(protectedIndices.has(firstIdx), false, "superseded anchor must not be pinned during compaction");
  assert.equal(protectedIndices.has(live.messages.length - 1), true, "latest anchor stays pinned");
  const { markRuntimeV2AnchorSent } = loadTs("src/store/runtime/executionProviderAnchors.ts");
  const committed = JSON.stringify(live.messages);
  markRuntimeV2AnchorSent(live);
  providerHistory.upsertRuntimeV2ContextAnchor(live, { key: "subagent-batch-settled", content: "Settled: 4" });
  assert.equal(JSON.stringify(live.messages.slice(0, -1)), committed, "even a tail is immutable after dispatch");

});

test("subagent mutation invalidates only matching parent read leases while unknown effects invalidate all", () => {
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs("src/store/runtime/executionProviderEffectFacts.ts");
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const verA = "sha256-" + "a".repeat(64);
  const verB = "sha256-" + "b".repeat(64);
  const verA2 = "sha256-" + "c".repeat(64);
  const makeReadEvents = () => [
    { type: "command.scheduled", sequence: 1, run, command: { kind: "execute_tool", idempotencyKey: "kA", run, phase: "acting", payload: { toolCallId: "tcA", toolName: "read_file", arguments: { path: "src/a.ts" } } } },
    { type: "tool.completed", sequence: 2, run, idempotencyKey: "kA", status: "succeeded", evidence: [{ id: "e1", kind: "source", target: "src/a.ts", version: verA }], modelContent: "a" },
    { type: "command.scheduled", sequence: 3, run, command: { kind: "execute_tool", idempotencyKey: "kB", run, phase: "acting", payload: { toolCallId: "tcB", toolName: "read_file", arguments: { path: "src/b.ts" } } } },
    { type: "tool.completed", sequence: 4, run, idempotencyKey: "kB", status: "succeeded", evidence: [{ id: "e2", kind: "source", target: "src/b.ts", version: verB }], modelContent: "b" },
  ];
  const scopedAgg = {
    run: { identity: run },
    events: [
      ...makeReadEvents(),
      { type: "subagent.completed", sequence: 5, run, status: "completed", evidence: [{ id: "e3", kind: "mutation", target: "src/a.ts", version: verA2 }] },
    ],
  };
  const scopedFacts = deriveRuntimeV2ProviderEffectFacts(scopedAgg);
  assert.equal(scopedFacts.sourceReadVersionsByToolCallId.get("tcA")?.laterWriteVersion, verA2);
  assert.equal(scopedFacts.invalidatedSourceReadToolCallIds.has("tcB"), false, "untouched B.ts lease must remain valid");
  assert.equal(scopedFacts.sourceReadVersionsByToolCallId.get("tcB")?.laterWriteVersion, undefined);

  const missingTargetAgg = {
    run: { identity: run },
    events: [
      ...makeReadEvents(),
      { type: "subagent.completed", sequence: 5, run, status: "completed", evidence: [{ id: "e3", kind: "mutation", target: "", version: verA2 }] },
    ],
  };
  const mixed = deriveRuntimeV2ProviderEffectFacts({
    run: { identity: run }, events: [...makeReadEvents(), {
      type: "subagent.completed", sequence: 5, run, status: "completed", evidence: [
        { id: "a", kind: "mutation", target: "src/a.ts", version: verA2 },
        { id: "unknown", kind: "mutation", target: "  ", version: verA2 },
      ],
    }],
  });
  assert.equal(mixed.invalidatedSourceReadToolCallIds.has("tcB"), true, "one missing target makes the entire mutation set unbounded");
  const missingTargetFacts = deriveRuntimeV2ProviderEffectFacts(missingTargetAgg);
  assert.equal(missingTargetFacts.invalidatedSourceReadToolCallIds.has("tcA"), true);
  assert.equal(missingTargetFacts.invalidatedSourceReadToolCallIds.has("tcB"), true);

  const unknownAgg = {
    run: { identity: run },
    events: [
      ...makeReadEvents(),
      { type: "command.completed", sequence: 5, run, status: "failed", failureReasonCode: "effect_outcome_unknown" },
    ],
  };
  const unknownFacts = deriveRuntimeV2ProviderEffectFacts(unknownAgg);
  assert.equal(unknownFacts.invalidatedSourceReadToolCallIds.has("tcA"), true);
  assert.equal(unknownFacts.invalidatedSourceReadToolCallIds.has("tcB"), true);
});

test("re-reading after a source-visibility rejection earns one bounded recovery progress credit", () => {
  const { runtimeV2NovelExecutionObservationSequences } = loadTs("src/lib/runtime/executionObservationProgress.ts");
  const { repeatsCommittedRuntimeV2SourceEvidence } = loadTs("src/lib/runtime/controllerRecovery.ts");
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const ver = "sha256-" + "1".repeat(64);
  const windowContent = (start, end) => [
    "READ_FILE_RESULT",
    "path: src/index.tsx",
    `contentVersion: ${ver}`,
    "truncated: true",
    "totalLines: 100",
    "totalChars: 1000",
    `returnedLines: ${start}-${end}`,
    "returnedChars: 100",
    "---CONTENT START---",
    "code",
    "---CONTENT END---",
  ].join("\n");
  const readCmd = (key, tc) => ({ type: "command.scheduled", sequence: key, run, command: { kind: "execute_tool", idempotencyKey: `r-${key}`, run, phase: "acting", payload: { toolCallId: tc, toolName: "read_file", arguments: { path: "src/index.tsx", start_line: 1, end_line: 65 } } } });
  const readOk = (seq, key, start, end) => ({ type: "tool.completed", sequence: seq, run, idempotencyKey: `r-${key}`, status: "succeeded", presentation: { toolName: "read_file", target: "src/index.tsx" }, evidence: [{ id: `ev-${seq}`, kind: "source", target: "src/index.tsx", version: ver }], modelContent: windowContent(start, end) });
  const patchCmd = (seq, key) => ({ type: "command.scheduled", sequence: seq, run, command: { kind: "execute_tool", idempotencyKey: `p-${key}`, run, phase: "acting", payload: { toolCallId: `tp-${key}`, toolName: "apply_patch", arguments: { path: "src/index.tsx" } } } });
  const patchRejected = (seq, key) => ({ type: "tool.completed", sequence: seq, run, idempotencyKey: `p-${key}`, status: "blocked", failureKind: "protocol_invalid", failureReasonCode: "mutation_target_lease_mismatch", presentation: { toolName: "apply_patch", target: "src/index.tsx" }, evidence: [], modelContent: "MUTATION_SOURCE_RANGE_NOT_VISIBLE: src/index.tsx" });

  const turn = { workspaceKey: "/fixture", sessionKey: "s", sessionEpoch: "e", turnId: "t", clientSubmissionId: "sub" };
  const objective = { text: "edit" };
  const eventsFirstRestore = [
    readCmd(1, "tc1"), readOk(2, 1, 1, 65),
    patchCmd(3, 1), patchRejected(4, 1),
    readCmd(5, "tc2"),
  ];
  const restore1 = readOk(6, 5, 1, 65);
  assert.equal(
    repeatsCommittedRuntimeV2SourceEvidence({ aggregate: { turn, objective, run: { identity: run }, events: eventsFirstRestore }, event: restore1, command: eventsFirstRestore[4].command }),
    false,
    "first visibility-restoration re-read must not emit repeat signal",
  );

  const afterRestore1 = [...eventsFirstRestore, restore1];
  assert.equal(
    runtimeV2NovelExecutionObservationSequences({ turn, objective, run: { identity: run }, events: afterRestore1 }).has(6),
    true,
    "first visibility-restoration re-read must count as novel progress",
  );

  const eventsSecondRestore = [...afterRestore1, patchCmd(7, 2), patchRejected(8, 2), readCmd(9, "tc3")];
  const restore2 = readOk(10, 9, 1, 65);
  assert.equal(
    repeatsCommittedRuntimeV2SourceEvidence({ aggregate: { turn, objective, run: { identity: run }, events: eventsSecondRestore }, event: restore2, command: eventsSecondRestore.at(-1).command }),
    true,
    "second identical re-read without expanding range must be flagged as repeat",
  );
  assert.equal(
    runtimeV2NovelExecutionObservationSequences({ turn, objective, run: { identity: run }, events: [...eventsSecondRestore, restore2] }).has(10),
    false,
    "second identical re-read without expanding range must not get progress credit",
  );
  for (const [target, renew] of [["src/other.tsx", false], ["src/index.tsx", true], ["", true]]) {
    const events = [...afterRestore1,
      { type: "subagent.completed", sequence: 7, run, status: "completed",
        evidence: [{ kind: "mutation", target, id: "changed", version: ver }] },
      patchCmd(8, 3), patchRejected(9, 3), readCmd(10, "tc4"),
    ];
    const next = readOk(11, 10, 1, 65);
    const prior = { turn, objective, run: { identity: run }, events };
    assert.equal(repeatsCommittedRuntimeV2SourceEvidence({ aggregate: prior, event: next, command: events.at(-1).command }), !renew, target);
    assert.equal(runtimeV2NovelExecutionObservationSequences({ ...prior, events: [...events, next] }).has(11), renew, target);
  }
});

test("native schemas only append within an attempt and a budget probe cannot commit a tool", () => {
  const { projectProviderToolPrefix, commitProviderToolPrefix } = loadTs("src/store/runtime/providerToolPrefix.ts");
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  const def = (name, description = name) => ({ type: "function", function: { name, description } });
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", attemptId: "a" };
  const original = [def("tool_search", "discover create_skill"), def("wait_command_job"), def("read_command_output")];
  commitProviderToolPrefix(live, run, original);
  projectProviderToolPrefix(live, run, [def("preview_only")]);
  const current = [def("list_directory"), def("tool_search", "changed"), def("create_skill")];
  const wire = projectProviderToolPrefix(live, run, current);
  assert.deepEqual(wire, [...original, current[0], current[2]]);
  assert.deepEqual(current.map(t => t.function.name), ["list_directory", "tool_search", "create_skill"]);
  assert.deepEqual(projectProviderToolPrefix(live, { ...run, attemptId: "next" }, current), current);
});

test("rejected tool calls coalesce only by identity in the unsent tail and preserve dispatched siblings", () => {
  const { markRuntimeV2AnchorSent } = loadTs("src/store/runtime/executionProviderAnchors.ts");
  const live = { messages: [] };
  const reject = (id, actionIdentity) => {
    const feedback = "No effect for " + actionIdentity;
    providerHistory.appendRuntimeV2RejectedToolCallHistory(live, {
      call: { id, name: "read_file", arguments: { path: actionIdentity } }, actionIdentity, feedback,
    });
    providerHistory.appendRuntimeV2ProviderFeedbackHistory(live, { code: "repeated_action_rejected", feedback });
  };
  reject("1", "first");
  reject("2", "first");
  const ids = () => live.messages.filter(m => m.role === "tool").map(m => m.tool_call_id);
  assert.deepEqual(ids(), ["2"]);
  reject("3", "second");
  assert.deepEqual(ids(), ["2", "3"]);
  markRuntimeV2AnchorSent(live);
  const before = JSON.stringify(live.messages);
  const dispatched = live.messages.length;
  reject("4", "second");
  reject("5", "first");
  assert.deepEqual(ids(), ["2", "3", "4", "5"]);
  assert.equal(JSON.stringify(live.messages.slice(0, dispatched)), before);
  assert.deepEqual(live.messages.flatMap(m => (m.tool_calls || []).map(call => call.id)), ids());
});

test("mixed command output retains stream provenance including diagnostics without breaking single-stream JSON", () => {
  const result = { exitCode: 0, stdout: '{"a":1}\n', stderr: "notice\n" };
  assert.equal(evidence.toolResultContentForModel(result), 'exitCode: 0\nstdout:\n{"a":1}\nstderr:\nnotice');
  assert.equal(evidence.toolResultContentForModel({ ...result, exitCode: 2 }),
    'exitCode: 2\nstderr:\nnotice\nstdout:\n{"a":1}');
  assert.equal(evidence.toolResultContentForModel({ ...result, stdout: "" }), 'exitCode: 0\nstderr:\nnotice');
  assert.equal(evidence.toolResultContentForModel({ ...result, stderr: "" }), 'exitCode: 0\n{"a":1}');
});
