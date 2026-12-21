import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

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
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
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

const runtime = loadTs(
  path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
);
const adapter = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/workPlanAdapter.ts"),
);
const providerContext = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/executionProviderContext.ts"),
);
const { projectRuntimeV2PlanProgress } = loadTs(
  path.join(workspaceRoot, "src/lib/runtime-v2/planProgressPresentation.ts"),
);
const workspaceMutationTools = loadTs(
  path.join(workspaceRoot, "src/lib/workspaceMutationTools.ts"),
);

const turn = {
  workspaceKey: "/fixture",
  sessionKey: "session-plan-frontier",
  sessionEpoch: "epoch-plan-frontier",
  clientSubmissionId: "submission-plan-frontier",
  turnId: "turn-plan-frontier",
};

const run = {
  sessionKey: turn.sessionKey,
  sessionEpoch: turn.sessionEpoch,
  turnId: turn.turnId,
  runId: "run-plan-frontier",
  parentRunId: null,
  attemptId: "attempt-plan-frontier",
};

let eventCounter = 0;
function runtimeEvent(state, type, fields = {}) {
  return {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: state ? state.nextSequence : 0,
    eventId: `plan-frontier-event-${++eventCounter}`,
    at: state ? state.updatedAt + 1 : 1,
    type,
    ...fields,
  };
}

function applyEvent(state, type, fields = {}) {
  return runtime.transition(state, runtimeEvent(state, type, fields));
}

function sealSnakePlan(steps, validations = [{
  stepIndexes: steps.map((_, index) => index),
  kind: "finite_command",
  command: "python3 -m unittest -v",
  cwd: ".",
  expectedOutcome: "All approved snake tests pass.",
  required: true,
}], sameTurnDefectCorrection) {
  return runtime.sealWorkPlanV1({
    draft: {
      schemaVersion: runtime.WORK_PLAN_V1_SCHEMA_VERSION,
      objective: "Implement the approved Python snake game in dependency order.",
      summary: "Implement the game, then its tests, then its documentation.",
      findings: [],
      steps,
      validations,
      risks: [],
      assumptions: [],
      blockingQuestions: [],
      ...(sameTurnDefectCorrection ? { sameTurnDefectCorrection } : {}),
    },
    evidence: steps.flatMap((step, index) =>
      step.operation === "modify"
        ? [{
            id: `E${index + 1}`,
            target: step.targets[0],
            version: `reviewed-${index + 1}`,
            statement: `Reviewed ${step.targets[0]}.`,
          }]
        : []
    ),
    id: `WP-snake-frontier-${steps.length}`,
    revision: 1,
    createdAt: 10,
  });
}

function approvedAggregate(plan) {
  let state = applyEvent(null, "turn.admitted", {
    turn,
    strategy: "plan",
    objective: plan.draft.objective,
    constraints: [],
    acceptanceCriteria: [],
  });
  state = applyEvent(state, "run.started", {
    run,
    phase: "planning",
  });
  const pendingReference = adapter.toRuntimeV2WorkPlanReference(
    plan,
    "pending_review",
  );
  const reviewCommit = adapter.createRuntimeV2PlanReviewCommit({
    plan,
    turn,
    run,
    requestId: "review-plan-frontier",
    createdAt: 20,
  });
  state = applyEvent(state, "work_plan.sealed", {
    run,
    workPlan: pendingReference,
    sealedPlan: plan,
    reviewCommit,
  });
  return applyEvent(state, "work_plan.approved", {
    run,
    workPlan: { ...pendingReference, status: "approved" },
  });
}

function commitMutation(
  state,
  key,
  target,
  version = `${key}-version`,
  toolOverride = "",
) {
  const operation = state.sealedWorkPlan?.draft.steps.find((step) =>
    step.targets.includes(target) &&
    !runtime.deriveRuntimeV2PlanExecutionFrontier(state)
      ?.completedStepIndexes.includes(
        state.sealedWorkPlan.draft.steps.indexOf(step),
      )
  )?.operation;
  const toolName = toolOverride || (operation === "modify"
    ? "replace_in_file"
    : operation === "delete"
      ? "delete_workspace_path"
      : "write_file");
  const argumentsForTool = toolName === "replace_in_file"
    ? { path: target, old_content: "before", new_content: "after" }
    : toolName === "delete_workspace_path"
      ? { path: target }
      : { path: target, content: `# ${key}` };
  const command = {
    idempotencyKey: key,
    kind: "execute_tool",
    run,
    phase: state.phase,
    payload: {
      actionFingerprint: `${toolName}:${key}`,
      attempt: 1,
      toolCallId: `${key}-call`,
      toolName,
      arguments: argumentsForTool,
    },
  };
  state = applyEvent(state, "command.scheduled", { run, command });
  return applyEvent(state, "tool.completed", {
    run,
    idempotencyKey: key,
    status: "succeeded",
    receiptOrigin: "executed",
    evidence: [{
      id: `${key}-mutation-evidence`,
      kind: "mutation",
      target,
      version,
    }],
    presentation: { toolName, target },
  });
}

test("approved Unity Plan compiles the accumulated source versions before Editor work or finalization", async () => {
  const script = "Assets/Scripts/Ball.cs";
  const assembly = "Assets/Scripts/Breakout.asmdef";
  const version = (hex) => `sha256-${hex.repeat(64)}`;
  const plan = sealSnakePlan([
    { title: "Update Ball", operation: "modify", targets: [script], basis: ["E1"], dependsOn: [], change: "Update the ball.", expectedOutcome: "Ball uses the requested behavior." },
    { title: "Create assembly", operation: "create", targets: [assembly], basis: [], dependsOn: [0], change: "Define the game assembly.", expectedOutcome: "The game assembly contains Ball." },
  ], []);
  const first = commitMutation(approvedAggregate(plan), "ball", script, version("a"));
  const editorCheck = { checkUnityCompilation: true };
  assert.deepEqual(runtime.decideNextCommands(first, editorCheck), []);

  for (const call of [
    { id: "console", name: "unity_cli_console", arguments: {} },
    { id: "scene", name: "unity_create_scene", arguments: {} },
    { id: "play-mode", name: "run_command", arguments: { command: "unity test . --mode PlayMode" } },
  ]) {
    const [check] = runtime.decideNextCommands({ ...first, pendingToolCalls: [call] }, editorCheck);
    assert.equal(check.payload.toolName, "unity_compile_project");
  }
  const [flush] = runtime.decideNextCommands(first, { resultKind: "partial", resultReason: "Plan stopped after the first change." });
  assert.equal(flush.payload.toolName, "unity_compile_project");
  const scheduled = applyEvent(first, "command.scheduled", { run, command: flush });
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: scheduled.nextSequence, aggregate: scheduled, updatedAt: scheduled.updatedAt,
  });
  const nativeLoad = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (name, args) => {
    assert.equal(name, "unity_compile_project");
    assert.equal(args.deferClosed, false);
    assert.deepEqual(args.expectedVersions, { [script]: version("a") });
    return { status: "passed", editor: "closed", kind: "csharp", projectRoot: ".",
      targets: [{ path: script, version: version("a") }] };
  } } });
  const toolPort = nativeLoad("src/store/runtimeV2/executionToolPort.ts").createRuntimeV2ToolPort({
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
    context: { runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, turnId: turn.turnId, phaseLanguage: "en" },
    live: nativeLoad("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState(),
    now: Date.now, nextId: scope => scope, logStoreEvent() {},
  });
  const receipt = await toolPort.execute({ command: flush, signal: new AbortController().signal });
  assert.equal(receipt.status, "succeeded");
  assert.equal(JSON.parse(receipt.modelContent).editor, "closed");
  const [cancel] = runtime.decideNextCommands(first, { resultKind: "canceled", resultReason: "User stopped." });
  assert.equal(cancel.kind, "finalize_turn");

  let finished = commitMutation(first, "assembly", assembly, version("b"));
  const [compiled] = runtime.decideNextCommands(finished, editorCheck);
  assert.equal(compiled.payload.target, `${script}, ${assembly}`);
  finished = applyEvent(finished, "command.scheduled", { run, command: compiled });
  finished = applyEvent(finished, "tool.completed", {
    run, idempotencyKey: compiled.idempotencyKey, status: "succeeded", evidence: [],
    modelContent: JSON.stringify({
      status: "passed", kind: "csharp",
      targets: [{ path: script, version: version("a") }, { path: assembly, version: version("b") }],
    }),
  });
  assert.deepEqual(runtime.decideNextCommands(finished, editorCheck), []);
});

test("approved Unity Plan does not defer for a completed source within a partially finished step or for another project", () => {
  const script = "Assets/Scripts/Ball.cs";
  for (const targets of [
    [script, "README.md"],
    [script, "AnotherProject/Assets/Scripts/Paddle.cs"],
  ]) {
    const plan = sealSnakePlan([{
      title: "Create files", operation: "create", targets, basis: [], dependsOn: [], change: "Create the approved files.", expectedOutcome: "Both files exist.",
    }], []);
    const state = commitMutation(approvedAggregate(plan), "ball", script);
    assert.deepEqual(runtime.deriveRuntimeV2PlanExecutionFrontier(state).readyMutationTargets, [targets[1]]);
    const [check] = runtime.decideNextCommands(state, { checkUnityCompilation: true });
    assert.equal(check.payload.toolName, "unity_compile_project");
  }
});

test("coalesced C# checks preserve new versions past a passed boundary and stay ahead of Shader imports", () => {
  const [first, second, third, shader] = [
    "Assets/First.cs", "Assets/Second.cs", "Assets/Third.asmref", "Assets/Lighting.shader",
  ];
  const plan = sealSnakePlan([first, second, third, shader].map(target => ({
    title: `Create ${target}`, operation: "create", targets: [target], basis: [], dependsOn: [],
    change: "Create the approved file.", expectedOutcome: "The file is ready for engine verification.",
  })), []);
  const editorCheck = { checkUnityCompilation: true };
  let state = commitMutation(approvedAggregate(plan), "first", first);
  const [initial] = runtime.decideNextCommands(state, { resultKind: "partial", resultReason: "Verify this boundary." });
  state = applyEvent(state, "command.scheduled", { run, command: initial });
  state = applyEvent(state, "tool.completed", {
    run, idempotencyKey: initial.idempotencyKey, status: "succeeded", evidence: [],
    modelContent: JSON.stringify({ status: "passed", kind: "csharp" }),
  });

  state = commitMutation(state, "second", second);
  state = commitMutation(state, "shader", shader);
  assert.deepEqual(runtime.decideNextCommands(state, editorCheck), []);
  state = commitMutation(state, "third", third);
  const [check] = runtime.decideNextCommands(state, editorCheck);
  assert.equal(check.payload.editorCheckKind, "csharp");
  assert.equal(check.payload.target, `${second}, ${third}`);
  state = applyEvent(state, "command.scheduled", { run, command: check });
  state = applyEvent(state, "tool.completed", {
    run, idempotencyKey: check.idempotencyKey, status: "succeeded", evidence: [],
    modelContent: JSON.stringify({ status: "passed", kind: "csharp" }),
  });
  const [importShader] = runtime.decideNextCommands(state, editorCheck);
  assert.equal(importShader.payload.editorCheckKind, "shader_import");
  assert.equal(importShader.payload.target, shader);
});

test("coalescing flushes before a queued patch can exceed the engine target limit or mix projects", () => {
  const files = Array.from({ length: 25 }, (_, index) => `Assets/Script${index}.cs`);
  const otherProject = "Other/Assets/Other.cs";
  const plan = sealSnakePlan([...files, otherProject].map(target => ({
    title: `Create ${target}`, operation: "create", targets: [target], basis: [], dependsOn: [],
    change: "Create the approved file.", expectedOutcome: "The file is ready for engine verification.",
  })), []);
  const editorCheck = { checkUnityCompilation: true };
  let state = approvedAggregate(plan);
  for (const [index, file] of files.slice(0, 23).entries()) state = commitMutation(state, `script-${index}`, file);
  assert.deepEqual(runtime.decideNextCommands(state, editorCheck), []);
  const call = targets => ({
    id: "patch", name: "apply_patch", arguments: { patch: [
      "*** Begin Patch",
      ...targets.flatMap(target => [`*** Add File: ${target}`, "+// Approved source"]),
      "*** End Patch",
    ].join("\n") },
  });
  for (const targets of [files.slice(23), [otherProject]]) {
    const [compile] = runtime.decideNextCommands({ ...state, pendingToolCalls: [call(targets)] }, editorCheck);
    assert.equal(compile.payload.editorCheckKind, "csharp");
    assert.equal(compile.payload.target.split(", ").length, 23);
  }
  state = commitMutation(state, "script-23", files[23]);
  assert.equal(runtime.decideNextCommands(state, editorCheck)[0].payload.target.split(", ").length, 24);
});

test("an approved multi-file patch requires exact source and ready operations for each path", () => {
  const { validateToolAgainstPhaseAndPlan } =
    loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionAuthorization.ts"));
  const script = "Assets/Scripts/Ball.cs";
  const assembly = "Assets/Scripts/Breakout.asmdef";
  const dependent = "Assets/Tests/BallTests.cs";
  const state = approvedAggregate(sealSnakePlan([script, assembly, dependent].map((target, index) => ({
    title: `Implement ${target}`,
    operation: index === 0 ? "modify" : "create",
    targets: [target],
    basis: index === 0 ? ["E1"] : [],
    dependsOn: index === 2 ? [0] : [],
    change: "Prepare the approved source.",
    expectedOutcome: "The reviewed source is available.",
  })), []));
  const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
  const callId = "patch-plan-sources";
  const ports = {
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
    context: { runWorkspace: turn.workspaceKey, turnId: turn.turnId },
    live: { mutationSourceCoverageByToolCallId: new Map(), latestProviderActionWindow: null, messages: [] },
  };
  const authorize = (addedFile, updatedFile = script) => validateToolAgainstPhaseAndPlan({
    ports, command: { kind: "execute_tool", phase: state.phase, idempotencyKey: callId, run, payload: { toolCallId: callId } },
    toolName: "apply_patch", target: script, args: { patch: [
      "*** Begin Patch",
      `*** Update File: ${updatedFile}`, "@@", "-class Ball {}", "+class Ball { public bool Active; }",
      `*** Add File: ${addedFile}`, '+{"name":"Breakout"}',
      "*** End Patch",
    ].join("\n") },
  });
  assert.equal(authorize(assembly).reasonCode, "mutation_source_lease_missing");
  ports.live.mutationSourceCoverageByToolCallId.set(callId, [{
    target: script, version: `sha256-${"a".repeat(64)}`, complete: true,
    windows: [{ startLine: 1, endLine: 1, content: "class Ball {}" }],
  }]);
  assert.equal(authorize(assembly).allowed, true);
  assert.equal(authorize(dependent).reasonCode, "approved_plan_mutation_scope");
  assert.equal(authorize("Assets/Scripts/Unreviewed.cs").reasonCode, "approved_plan_mutation_scope");
  assert.equal(authorize(script, assembly).reasonCode, "approved_plan_mutation_scope");
});

function completePlanValidation(state, plan, index, passed) {
  const validation = plan.draft.validations[index];
  const authority = runtime.runtimeV2PlanValidationAuthority({
    plan,
    validationIndex: index,
  });
  const key = `validation-${index}-${state.nextSequence}`;
  const command = {
    idempotencyKey: key,
    kind: "execute_validation",
    run,
    phase: state.phase,
    payload: {
      toolCallId: `${key}-call`,
      toolName: "run_command",
      arguments: { command: validation.command, cwd: validation.cwd },
      validationAuthority: authority,
    },
  };
  state = applyEvent(state, "command.scheduled", { run, command });
  const boundary = runtime.deriveRuntimeV2ValidationBoundary(
    state,
    authority.targetPaths,
  );
  return applyEvent(state, "validation.completed", {
    run,
    idempotencyKey: key,
    passed,
    authority,
    mutationBoundarySequence: boundary.mutationBoundarySequence,
    validatedMutationVersions: boundary.validatedMutationVersions,
    failureKind: passed ? undefined : "assertion_failed",
    evidence: [{
      id: `${key}-evidence`,
      kind: "validation",
      target: validation.command,
      version: passed ? "passed" : "failed",
    }],
    presentation: {
      toolName: "run_command",
      target: validation.command,
      message: passed ? "passed" : "test_snake.py:20: assertion failed",
    },
  });
}

function preferredValidation(state) {
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: state.nextSequence,
    aggregate: state,
    updatedAt: state.updatedAt,
  });
  return providerContext.preferredFiniteValidationCommand({
    get: () => ({
      runtimeV2Checkpoints: { [turn.turnId]: checkpoint },
    }),
    context: { turnId: turn.turnId },
  });
}

test("approved Unity authoring advances only the exact scene after its reviewed script", () => {
  const planAuthorization = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionPlanAuthorization.ts"));
  const script = "Assets/Bootstrap.cs";
  const scene = "Assets/Scenes/Fixture.unity";
  const plan = sealSnakePlan([script, scene].map((target, index) => ({
    title: `Create ${target}`, operation: "create", targets: [target], basis: [],
    change: "Create approved Unity fixture artifact.", expectedOutcome: "Fixture is ready.", dependsOn: index ? [0] : [],
  })), [{ stepIndexes: [0, 1], kind: "finite_command", command: "unity test . --mode PlayMode", cwd: "/fixture",
    expectedOutcome: "The fixture PlayMode test passes.", required: true }]);
  let state = approvedAggregate(plan);
  const command = { kind: "execute_tool", phase: "acting", run, payload: {}, idempotencyKey: "author-scene" };
  const authorize = (path = scene, scriptPath = script) => planAuthorization.validateToolAgainstApprovedPlan({
    aggregate: state, command, target: path, toolName: "unity_create_scene",
    args: { path, script_path: scriptPath, root_name: "Bootstrap" },
    ports: {
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: runtime.createRuntimeV2Checkpoint({
        revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt,
      }) } }),
      context: { runWorkspace: turn.workspaceKey, turnId: turn.turnId },
    },
  });
  assert.equal(authorize().allowed, false);
  state = commitMutation(state, "create-script", script);
  assert.equal(authorize().allowed, true);
  assert.equal(authorize("Assets/Other.unity").allowed, false);
  assert.equal(authorize(scene, "Assets/Other.cs").allowed, false);
  state = commitMutation(state, "author-scene", scene, "scene-version", "unity_create_scene");
  assert.deepEqual(runtime.deriveRuntimeV2PlanExecutionFrontier(state).completedStepIndexes, [0, 1]);
  assert.equal(authorize().allowed, false, "create-only approval cannot overwrite the completed scene");
  const scope = cwd => runtime.resolveRuntimeV2PlanValidationScope({ plan, aggregate: state,
    toolName: "run_command", args: { command: "unity test . --mode PlayMode", cwd } });
  assert.equal(scope(".").allowed, true, "a legacy absolute root is equivalent to the current tool cwd");
  assert.equal(scope("/fixture-other").allowed, false);
});

test("a post-write compiler failure survives reload and drives only the scoped repair", () => {
  const { deriveUnityCompilation, approvedPlanExecutionRepair } = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/unityCompilation.ts"));
  const { isApprovedUnityCorrection } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionPlanAuthorization.ts"));
  const { unityPlayModePreExecutionReceipt, runtimeV2ToolAuthorizationRejectionReceipt } =
    loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionToolGateReceipt.ts"));
  const pathToTests = "Assets/Tests/BreakoutTests.cs";
  const shell = "unity test . --mode PlayMode --filter BreakoutTests";
  const plan = sealSnakePlan([{ title: "Write the PlayMode suite", operation: "create", targets: [pathToTests],
    change: "Create the Unity test.", expectedOutcome: "The game can be tested.", basis: [], dependsOn: [] }],
  [{ stepIndexes: [0], kind: "finite_command", command: shell, cwd: ".", expectedTestCases: 5, useProjectEditor: true,
    expectedOutcome: "Five actual cases pass.", required: true }]);
  let state = approvedAggregate(plan);
  assert.deepEqual(runtime.decideNextCommands(state, { checkUnityCompilation: true }), []);
  state = commitMutation(state, "create-tests", pathToTests);
  const [compile] = runtime.decideNextCommands(state, { checkUnityCompilation: true });
  assert.equal(compile.payload.mutationSequence, state.nextSequence - 1);
  assert.equal(compile.payload.toolName, "unity_compile_project");
  state = applyEvent(state, "command.scheduled", { run, command: compile });
  state = applyEvent(state, "tool.completed", { run, idempotencyKey: compile.idempotencyKey, status: "failed", evidence: [],
    modelContent: JSON.stringify({ status: "failed", editor: "connected", diagnostics: [
      { file: pathToTests, line: 88, column: 10, code: "CS0246", message: "UnityTest could not be found" },
    ] }),
  });
  assert.deepEqual(runtime.decideNextCommands(state, { checkUnityCompilation: true }), []);
  assert.deepEqual(runtime.deriveRuntimeV2PlanExecutionCoverage(state).completedStepIndexes, [0]);
  assert.equal(isApprovedUnityCorrection(state, pathToTests), true);
  assert.equal(isApprovedUnityCorrection(state, "Assets/Elsewhere.cs"), false);
  const checkpoint = () => runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
  state = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(
    runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint() })[turn.turnId]
  ))).aggregate;
  assert.equal(deriveUnityCompilation(state).receipt.result.diagnostics[0].line, 88);
  const ports = { context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey },
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint() } }),
    live: { evidenceCounter: 0, messages: [] }, logStoreEvent() {} };
  const authority = runtime.runtimeV2PlanValidationAuthority({ plan, validationIndex: 0 });
  assert.equal(authority.useProjectEditor, true);
  const validation = { run, phase: state.phase, idempotencyKey: "proposed-test", kind: "execute_validation",
    payload: { toolName: "run_command", validationAuthority: authority, arguments: { command: shell } } };
  const blocked = unityPlayModePreExecutionReceipt({ ports, command: validation, toolName: "run_command", args: { command: shell }, target: shell });
  assert.equal(blocked.failureKind, "not_executed");
  assert.deepEqual(blocked.evidence, []);
  const assembly = "Assets/Tests/BreakoutTests.asmdef";
  const write = { run, phase: state.phase, idempotencyKey: "proposed-assembly", kind: "execute_tool",
    payload: { toolName: "write_file", arguments: { path: assembly } } };
  const rejection = runtimeV2ToolAuthorizationRejectionReceipt({ ports, command: write, toolName: "write_file",
    args: { path: assembly }, target: assembly, failureContextTarget: assembly,
    rejection: { allowed: false, reason: "Outside reviewed files", failureKind: "not_authorized", reasonCode: "approved_plan_write_file_operation_scope" } });
  assert.equal(rejection.approvedPlanRepair.target, assembly);
  state = applyEvent(state, "command.scheduled", { run, command: write });
  state = applyEvent(state, "tool.completed", rejection);
  assert.equal(approvedPlanExecutionRepair(state).kind, "compiler_scope");
  assert.equal(runtime.deriveRuntimeV2PlanExecutionCoverage(state).allRequiredValidationsPassed, false);
});

test("a current cross-file Unity compile failure permits completing the exact reviewed post-image", () => {
  const { isApprovedUnityCorrection, requiresApprovedPlanRepairLease, validateToolAgainstApprovedPlan } =
    loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionPlanAuthorization.ts"));
  const { validateToolAgainstPhaseAndPlan } =
    loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionAuthorization.ts"));
  const ball = "Assets/Scripts/Ball.cs";
  const powerUp = "Assets/Scripts/PowerUp.cs";
  const bootstrap = "Assets/Scripts/Bootstrap.cs";
  const outside = "Assets/Scripts/Outside.cs";
  const ballVersion = `sha256-${"1".repeat(64)}`;
  const powerUpVersion = `sha256-${"2".repeat(64)}`;
  const steps = [powerUp, ball, bootstrap].map((target, index) => ({
    title: `Implement ${target}`,
    operation: index === 0 ? "create" : "modify",
    targets: [target],
    basis: index === 0 ? [] : [`E${index + 1}`],
    change: "Implement the reviewed power-up behavior.",
    expectedOutcome: "Power-up behavior is ready to validate.",
    dependsOn: index === 2 ? [0, 1] : [],
  }));
  const validation = { stepIndexes: [0, 1, 2], kind: "finite_command", command: "unity test . --mode PlayMode --filter PowerUpTests",
    cwd: ".", useProjectEditor: true, expectedTestCases: 1,
    expectedOutcome: "The reviewed power-up behavior passes PlayMode.", required: true };
  const resultTargets = [{ path: powerUp, version: powerUpVersion }, { path: ball, version: ballVersion }];
  const failed = (authorization, targets = resultTargets) => {
    let state = approvedAggregate(sealSnakePlan(steps, [validation], authorization));
    state = commitMutation(state, "first-power-up-write", powerUp, powerUpVersion);
    state = commitMutation(state, "partial-ball-write", ball, ballVersion);
    const compile = { kind: "execute_tool", phase: state.phase, idempotencyKey: "intermediate-compile", run,
      payload: { toolName: "unity_compile_project", runtimeOwnedUnityCompile: true, mutationSequence: state.nextSequence - 1 } };
    state = applyEvent(state, "command.scheduled", { run, command: compile });
    return applyEvent(state, "tool.completed", { run, status: "failed", idempotencyKey: compile.idempotencyKey,
      evidence: [], modelContent: JSON.stringify({ status: "failed", editor: "connected", projectRoot: ".", targets,
        diagnostics: [{ file: powerUp, line: 66, column: 27, code: "CS1061", message: "Bootstrap.ApplyPowerUp is missing" }],
      }) });
  };

  let state = failed("authorized");
  const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
  const stored = runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint })[turn.turnId];
  state = runtime.normalizeRuntimeV2Checkpoint(stored, turn).aggregate;

  assert.equal(isApprovedUnityCorrection(state, ball), true);
  assert.equal(isApprovedUnityCorrection(state, outside), false);
  assert.equal(isApprovedUnityCorrection(failed(undefined), ball), false, "legacy approval grants no cross-file repair");
  assert.equal(isApprovedUnityCorrection(failed("authorized", [resultTargets[0]]), ball), false, "the compiler did not observe this post-image");
  assert.equal(isApprovedUnityCorrection(failed("authorized", [resultTargets[0], { path: ball, version: powerUpVersion }]), ball), false,
    "the compiler observed a different post-image");
  const ports = { get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }),
    context: { runWorkspace: turn.workspaceKey, turnId: turn.turnId },
    live: { mutationSourceCoverageByToolCallId: new Map(), latestProviderActionWindow: null, messages: [] } };
  const authorize = (toolName, target, args, writeFileTarget) => validateToolAgainstApprovedPlan({
    ports, aggregate: state, command: { kind: "execute_tool", phase: state.phase, idempotencyKey: "repair-test", run, payload: {} },
    toolName, target, args, writeFileTarget,
  });
  const replace = { path: ball, search_text: "private void Launch()", replace_text: "public void Launch()" };
  assert.equal(authorize("replace_in_file", ball, replace).allowed, true);
  assert.equal(requiresApprovedPlanRepairLease(state, "replace_in_file", replace, ball), true);
  assert.equal(authorize("replace_in_file", bootstrap, { ...replace, path: bootstrap }).allowed, true,
    "the next approved dependency is still writable");
  assert.equal(authorize("replace_in_file", outside, { ...replace, path: outside }).allowed, false);
  assert.equal(authorize("delete_workspace_path", ball, { path: ball }).allowed, false);
  assert.equal(authorize("write_file", ball, { path: ball }, { path: ball, exists: false }).allowed, false,
    "repair only authorizes modifying an existing post-image");
  assert.equal(authorize("write_file", ball, { path: ball }, { path: ball, exists: true }).allowed, true);
  assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(state, "zh").map(task => task.status), ["applied", "applied", "in_progress"]);
  const approveRepair = () => validateToolAgainstPhaseAndPlan({
    ports, command: { kind: "execute_tool", phase: state.phase, idempotencyKey: "repair-execution", run,
      payload: { toolCallId: "ball-repair" } }, toolName: "replace_in_file", target: ball, args: replace,
  });
  assert.equal(approveRepair().reasonCode, "mutation_source_lease_missing");
  const coverBall = version => ports.live.mutationSourceCoverageByToolCallId.set("ball-repair", [{
    target: ball, version, complete: true,
    windows: [{ startLine: 1, endLine: 1, content: "private void Launch() {}" }],
  }]);
  coverBall(powerUpVersion);
  assert.equal(approveRepair().allowed, false, "exact matching text alone cannot amend a different version");
  coverBall(ballVersion);
  assert.equal(approveRepair().allowed, true);
  const frontierInstruction = providerContext.recordApprovedPlanContext(ports, state).frontierInstruction;
  assert.match(frontierInstruction, /"appliedStepIndexes":\[0,1\]/);
  assert.match(frontierInstruction, /"compilerRepairTargets":\["Assets\/Scripts\/PowerUp.cs","Assets\/Scripts\/Ball.cs"\]/);
  assert.match(frontierInstruction, /"validationReady":false/);

  state = commitMutation(state, "complete-ball-write", ball, `sha256-${"3".repeat(64)}`, "replace_in_file");
  assert.equal(isApprovedUnityCorrection(state, ball), false, "a newer mutation invalidates the failed compiler receipt");
});

function snakeSteps() {
  return [{
    title: "Implement snake.py",
    operation: "create",
    targets: ["snake.py"],
    basis: [],
    change: "Implement core game logic and the standard-library GUI.",
    expectedOutcome: "The snake game is playable.",
    dependsOn: [],
  }, {
    title: "Implement test_snake.py",
    operation: "create",
    targets: ["test_snake.py"],
    basis: [],
    change: "Add unit tests for the implemented game logic.",
    expectedOutcome: "Core game logic has automated coverage.",
    dependsOn: [0],
  }, {
    title: "Document the game",
    operation: "create",
    targets: ["README.md"],
    basis: [],
    change: "Document installation, launch, controls, and tests.",
    expectedOutcome: "The approved game is documented accurately.",
    dependsOn: [1],
  }];
}

function stepStatusProjection(frontier) {
  return frontier.steps.map((step) => ({
    stepIndex: step.stepIndex,
    status: step.status,
    completionSequence: step.completionSequence,
    unsatisfiedDependencyIndexes: step.unsatisfiedDependencyIndexes,
  }));
}

test("Plan sidebar follows committed writes and retains progress after cancellation and reload", () => {
  const plan = sealSnakePlan(snakeSteps());
  let state = approvedAggregate(plan);
  const panel = state.planReviewCommit.panel;
  const before = projectRuntimeV2PlanProgress(state, panel);
  assert.equal(before.completedCount, 0);
  assert.deepEqual(before.steps.map((step) => step.status), ["ready", "dependency_blocked", "dependency_blocked"]);

  state = commitMutation(state, "sidebar-write-snake", "snake.py");
  const live = projectRuntimeV2PlanProgress(state, panel);
  assert.equal(live.completedCount, 1);
  assert.equal(live.totalCount, 3);
  assert.deepEqual(live.steps.map((step) => step.status), ["applied", "ready", "dependency_blocked"]);
  assert.equal(live.requiredValidations[0].status, "pending");
  assert.equal(projectRuntimeV2PlanProgress(state, {
    ...panel,
    authority: { ...panel.authority, revision: panel.authority.revision + 1 },
  }), null);

  const outcome = {
    resultKind: "canceled",
    reason: "user_cancelled",
    completedAt: state.updatedAt + 2,
    finalProjectionId: "sidebar-canceled-final",
  };
  state = applyEvent(state, "run.aborted", { run, reason: outcome.reason });
  state = applyEvent(state, "run.completed", { run, outcome });
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt,
  });
  const stored = runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint })[turn.turnId];
  assert.equal(stored.aggregate, undefined);
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(stored, { ...turn, sessionEpoch: "new-epoch" }), null);

  const restored = runtime.normalizeRuntimeV2Checkpoint(stored, turn).aggregate;
  const restoredPanel = adapter.resolveRuntimeV2PlanReviewFromAggregate(restored).commit.panel;
  assert.deepEqual(projectRuntimeV2PlanProgress(restored, restoredPanel), { ...live, status: "canceled" });
});

test("approved WorkPlan derives one dependency-ordered mutation frontier", () => {
  const plan = sealSnakePlan(snakeSteps());
  let state = approvedAggregate(plan);

  let frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(stepStatusProjection(frontier), [{
    stepIndex: 0,
    status: "ready",
    completionSequence: null,
    unsatisfiedDependencyIndexes: [],
  }, {
    stepIndex: 1,
    status: "blocked",
    completionSequence: null,
    unsatisfiedDependencyIndexes: [0],
  }, {
    stepIndex: 2,
    status: "blocked",
    completionSequence: null,
    unsatisfiedDependencyIndexes: [1],
  }]);
  assert.deepEqual(frontier.completedStepIndexes, []);
  assert.deepEqual(frontier.readyStepIndexes, [0]);
  assert.deepEqual(frontier.blockedStepIndexes, [1, 2]);
  assert.deepEqual(frontier.readyMutationTargets, ["snake.py"]);
  assert.equal(frontier.allExecutableStepsCompleted, false);
  assert.equal(frontier.validationReady, false);

  state = commitMutation(state, "write-snake", "snake.py");
  frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(frontier.completedStepIndexes, [0]);
  assert.deepEqual(frontier.readyStepIndexes, [1]);
  assert.deepEqual(frontier.blockedStepIndexes, [2]);
  assert.deepEqual(frontier.readyMutationTargets, ["test_snake.py"]);
  assert.equal(frontier.steps[0].completionSequence, state.events.at(-1).sequence);
  assert.equal(frontier.validationReady, false);

  state = commitMutation(state, "write-tests", "test_snake.py");
  frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(frontier.completedStepIndexes, [0, 1]);
  assert.deepEqual(frontier.readyStepIndexes, [2]);
  assert.deepEqual(frontier.blockedStepIndexes, []);
  assert.deepEqual(frontier.readyMutationTargets, ["README.md"]);
  assert.equal(frontier.validationReady, false);

  state = commitMutation(state, "write-readme", "README.md");
  frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(frontier.completedStepIndexes, [0, 1, 2]);
  assert.deepEqual(frontier.readyStepIndexes, []);
  assert.deepEqual(frontier.blockedStepIndexes, []);
  assert.deepEqual(frontier.readyMutationTargets, []);
  assert.equal(frontier.allExecutableStepsCompleted, true);
  assert.equal(frontier.validationReady, true);
});

test("approved mutation and validation scopes reject work beyond the current frontier", () => {
  const plan = sealSnakePlan(snakeSteps());
  let state = approvedAggregate(plan);

  const mutationScope = (target) => runtime.resolveRuntimeV2PlanMutationScope({
    plan,
    aggregate: state,
    requestedTargets: [target],
  });
  const validationScope = () => runtime.resolveRuntimeV2PlanValidationScope({
    plan,
    aggregate: state,
    toolName: "run_command",
    args: { command: "python3 -m unittest -v", cwd: "." },
  });

  assert.deepEqual(mutationScope("snake.py").matchingReadyStepIndexes, [0]);
  assert.equal(mutationScope("snake.py").allowed, true);
  assert.deepEqual(mutationScope("test_snake.py").unexpectedTargets, []);
  assert.deepEqual(mutationScope("test_snake.py").blockedTargets, ["test_snake.py"]);
  assert.equal(mutationScope("test_snake.py").allowed, false);
  assert.deepEqual(mutationScope("README.md").blockedTargets, ["README.md"]);
  assert.equal(mutationScope("README.md").allowed, false);
  assert.equal(validationScope().allowed, false);

  state = commitMutation(state, "scope-write-snake", "snake.py");
  assert.deepEqual(mutationScope("test_snake.py").matchingReadyStepIndexes, [1]);
  assert.equal(mutationScope("test_snake.py").allowed, true);
  assert.deepEqual(mutationScope("README.md").blockedTargets, ["README.md"]);
  assert.equal(mutationScope("README.md").allowed, false);
  assert.equal(validationScope().allowed, false);

  state = commitMutation(state, "scope-write-tests", "test_snake.py");
  assert.deepEqual(mutationScope("README.md").matchingReadyStepIndexes, [2]);
  assert.equal(mutationScope("README.md").allowed, true);
  assert.equal(validationScope().allowed, false);

  state = commitMutation(state, "scope-write-readme", "README.md");
  assert.equal(validationScope().allowed, true);
  assert.deepEqual(validationScope().matchingValidationIndexes, [0]);
});

test("one mutation receipt can complete only one ready step when targets repeat", () => {
  const repeatedTargetSteps = [{
    title: "Refactor snake state",
    operation: "modify",
    targets: ["snake.py"],
    basis: ["E1"],
    change: "Refactor the reviewed state owner.",
    expectedOutcome: "The core state owner is separated from the GUI.",
    dependsOn: [],
  }, {
    title: "Wire snake controls",
    operation: "modify",
    targets: ["snake.py"],
    basis: ["E2"],
    change: "Wire controls after the state refactor is committed.",
    expectedOutcome: "Controls use the refactored state owner.",
    dependsOn: [0],
  }];
  const plan = sealSnakePlan(repeatedTargetSteps);
  let state = approvedAggregate(plan);

  assert.deepEqual(
    runtime.deriveRuntimeV2PlanExecutionFrontier(state).readyStepIndexes,
    [0],
  );
  state = commitMutation(state, "first-snake-receipt", "snake.py", "snake-v2");
  let frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(frontier.completedStepIndexes, [0]);
  assert.deepEqual(frontier.readyStepIndexes, [1]);
  assert.equal(frontier.steps[1].completionSequence, null);
  assert.equal(frontier.validationReady, false);
  assert.deepEqual(runtime.resolveRuntimeV2PlanMutationScope({
    plan,
    aggregate: state,
    requestedTargets: ["snake.py"],
  }).matchingReadyStepIndexes, [1]);

  state = commitMutation(state, "second-snake-receipt", "snake.py", "snake-v3");
  frontier = runtime.deriveRuntimeV2PlanExecutionFrontier(state);
  assert.deepEqual(frontier.completedStepIndexes, [0, 1]);
  assert.deepEqual(frontier.readyStepIndexes, []);
  assert.notEqual(
    frontier.steps[0].completionSequence,
    frontier.steps[1].completionSequence,
  );
  assert.equal(frontier.validationReady, true);
});

test("approved checks name the missing receipt and expose only its eligible interaction tool", () => {
  const { selectRuntimeV2ProviderToolDefinitions } = loadTs("src/store/runtimeV2/executionProviderTools.ts");
  const { TOOL_DEFINITIONS } = loadTs("src/lib/toolSchemas.ts");
  for (const [kind, tool, other] of [["browser", "browser_evaluate", "computer_use"], ["desktop", "computer_use", "browser_evaluate"]]) {
    const plan = sealSnakePlan(snakeSteps().slice(0, 1), [
      { stepIndexes: [0], kind: "finite_command", command: "python3 -m compileall -q .", cwd: ".", expectedOutcome: "Compiles.", required: true },
      { stepIndexes: [0], kind, expectedOutcome: "A move changes the score.", required: true },
      { stepIndexes: [0], kind: "advisory", expectedOutcome: "Inspect a screenshot.", required: false },
    ]);
    const state = completePlanValidation(commitMutation(approvedAggregate(plan), "move", "snake.py"), plan, 0, true);
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
    const ports = { live: { messages: [] }, context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey },
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }) };
    const offered = available => selectRuntimeV2ProviderToolDefinitions({
      ports, available, command: { kind: "request_model", run, payload: { mode: "validate" } },
    }).map(t => t.function.name);
    const names = offered(TOOL_DEFINITIONS);
    assert.ok(names.includes(tool));
    assert.ok(!names.includes(other));
    assert.ok(!offered(TOOL_DEFINITIONS.filter(t => t.function.name !== tool)).includes(tool));
    const context = providerContext.recordApprovedPlanContext(ports, state, new Set(names));
    assert.match(context.frontierInstruction, /"passedChecks":\["V1"\]/);
    assert.ok(context.frontierInstruction.includes(`"outstandingChecks":[{"id":"V2","tool":"${tool}","kind":"${kind}","available":true`));
    assert.ok(!context.frontierInstruction.includes("Inspect a screenshot"));
    assert.match(providerContext.recordApprovedPlanContext(ports, state, new Set()).frontierInstruction, /"available":false/);
    assert.equal(preferredValidation(state), "");
    assert.equal(runtime.deriveRuntimeV2PlanExecutionCoverage(state).allRequiredValidationsPassed, false);
  }
});

test("required Plan validators advance in order and a failed validator opens bounded correction", () => {
  const steps = snakeSteps();
  const plan = sealSnakePlan(steps, [{
    stepIndexes: [0, 1, 2],
    kind: "finite_command",
    command: "python3 -m compileall -q .",
    cwd: ".",
    expectedOutcome: "Every Python file compiles.",
    required: true,
  }, {
    stepIndexes: [0, 1, 2],
    kind: "finite_command",
    command: "python3 -m unittest -v",
    cwd: ".",
    expectedOutcome: "All Snake acceptance tests pass.",
    required: true,
  }]);
  let state = approvedAggregate(plan);
  state = commitMutation(state, "multi-write-snake", "snake.py");
  state = commitMutation(state, "multi-write-tests", "test_snake.py");
  state = commitMutation(state, "multi-write-readme", "README.md");

  assert.equal(preferredValidation(state), "python3 -m compileall -q .");
  state = completePlanValidation(state, plan, 0, true);
  assert.deepEqual(
    runtime.deriveRuntimeV2PlanExecutionCoverage(state)
      .missingRequiredValidationIndexes,
    [1],
  );
  assert.equal(preferredValidation(state), "python3 -m unittest -v");

  state = completePlanValidation(state, plan, 1, false);
  const validationStatuses = () => projectRuntimeV2PlanProgress(state, state.planReviewCommit.panel)
    .requiredValidations.map((validation) => validation.status);
  assert.deepEqual(validationStatuses(), ["passed", "failed"]);
  const correction = runtime.deriveRuntimeV2PlanValidationCorrectionScope(
    state,
  );
  assert.equal(correction.active, true);
  assert.equal(correction.validationIndex, 1);
  assert.deepEqual(correction.stepIndexes, [0, 1, 2]);
  assert.deepEqual(correction.targets, ["snake.py", "test_snake.py", "README.md"]);

  state = commitMutation(
    state,
    "correct-tests-after-failure",
    "test_snake.py",
    "tests-corrected",
    "replace_in_file",
  );
  assert.equal(
    runtime.deriveRuntimeV2PlanValidationCorrectionScope(state).active,
    false,
  );
  assert.deepEqual(
    runtime.deriveRuntimeV2PlanExecutionCoverage(state)
      .missingRequiredValidationIndexes,
    [0, 1],
    "a correction creates a new mutation boundary and reopens both required validators",
  );
  assert.equal(preferredValidation(state), "python3 -m compileall -q .");
  assert.deepEqual(validationStatuses(), ["pending", "pending"]);
  state = completePlanValidation(state, plan, 0, true);
  assert.equal(preferredValidation(state), "python3 -m unittest -v");
  state = completePlanValidation(state, plan, 1, true);
  assert.equal(preferredValidation(state), "");
  assert.deepEqual(validationStatuses(), ["passed", "passed"]);
  assert.equal(
    runtime.deriveRuntimeV2PlanExecutionCoverage(state)
      .allRequiredValidationsPassed,
    true,
  );
});

test("approved Plan operation checks consume canonical apply_patch effects", () => {
  assert.deepEqual(
    workspaceMutationTools.resolveWorkspaceMutationRequests("apply_patch", {
      patch: [
        "--- a/snake.py",
        "+++ b/snake.py",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    }),
    [{ target: "snake.py", operation: "modify" }],
  );
  assert.deepEqual(
    workspaceMutationTools.resolveWorkspaceMutationRequests("apply_patch", {
      patch: [
        "--- /dev/null",
        "+++ b/test_snake.py",
        "@@ -0,0 +1 @@",
        "+import unittest",
      ].join("\n"),
    }),
    [{ target: "test_snake.py", operation: "create" }],
  );
  assert.deepEqual(
    workspaceMutationTools.resolveWorkspaceMutationRequests("apply_patch", {
      patch: [
        "--- a/legacy.py",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-legacy = True",
      ].join("\n"),
    }),
    [{ target: "legacy.py", operation: "delete" }],
  );
  assert.deepEqual(
    workspaceMutationTools.resolveWorkspaceMutationRequests("apply_patch", {
      patch: [
        "*** Begin Patch",
        "*** Update File: old_name.py",
        "*** Move to: new_name.py",
        "@@",
        "-old = True",
        "+new = True",
        "*** End Patch",
      ].join("\n"),
    }),
    [
      { target: "old_name.py", operation: "delete" },
      { target: "new_name.py", operation: "create" },
    ],
    "a move cannot masquerade as two modify operations",
  );
});

test("approved execution dispatches independent validation prep and committed-code review as capacity permits", () => {
  const { deriveProactiveCollaboration } = loadTs("src/store/runtimeV2/proactiveSubagents.ts");
  const plan = sealSnakePlan(["game.py", "tests.py", "README.md"].map((path, index) => ({
    title: `Create ${path}`, operation: "create", targets: [path], basis: [],
    change: `Create ${path}`, expectedOutcome: `Completed ${path}`, dependsOn: index ? [index - 1] : [],
  })));
  let state = approvedAggregate(plan);
  state = applyEvent(state, "phase.changed", { run, phase: "acting", reason: "implementation" });
  const { ensureVersionedReadFileResultForModel } = loadTs("src/lib/readFileWindow.ts");
  const target = "pyproject.toml";
  const version = `sha256-${"a".repeat(64)}`;
  state = applyEvent(state, "command.scheduled", { run, command: { idempotencyKey: "manifest-read", run,
    kind: "execute_tool", phase: state.phase, payload: { toolName: "read_file", arguments: { path: target } } } });
  state = applyEvent(state, "tool.completed", { run, idempotencyKey: "manifest-read", status: "succeeded",
    evidence: [{ id: "toolchain", kind: "source", target, version }],
    modelContent: ensureVersionedReadFileResultForModel(target, "[tool.pytest]", version),
  });
  const facts = { preference: "preferred", capacity: 2, requestMode: "parallel", workspace: "/fixture", now: 100,
    baseline: { kind: "project_baseline_context", workspace: { canonicalPath: "/fixture" },
      anchors: [{ path: "pyproject.toml", kind: "manifest" }] } };
  const validationPrep = deriveProactiveCollaboration({ ...facts, state }).candidate;
  assert.equal(validationPrep.taskKind, "validate");
  assert.deepEqual(validationPrep.allowedPaths, ["pyproject.toml"]);
  const { runtimeV2ChildTools } = loadTs("src/store/runtimeV2/executionSubagentPolicy.ts");
  assert.equal(runtimeV2ChildTools(validationPrep).some(tool => tool.function.name === "run_command"), false);
  const decision = {
    subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 2,
    proactiveCollaboration: { candidate: validationPrep },
  };
  const request = runtime.decideNextCommands(state, decision)[0];
  assert.equal(request.kind, "request_model");
  state = applyEvent(state, "command.scheduled", { run, command: request });
  state = applyEvent(state, "provider.responded", { run, idempotencyKey: request.idempotencyKey,
    result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "prepare-validation", name: "spawn_subagent", arguments: {
      task_kind: "validate", objective: "Identify prerequisites for the approved tests.", required_paths: target,
      evidence_refs: "toolchain", success_criteria: "Return any unmet prerequisites with exact evidence.",
      parent_work: "Implement game.py.",
    } }] } });
  const command = runtime.decideNextCommands(state, decision)[0];
  assert.equal(command.payload.toolCallId, "prepare-validation");
  state = applyEvent(state, "command.scheduled", { run, command });
  const { jobs } = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, candidates: [{ ...validationPrep, sourceToolCallId: "prepare-validation" }], maxActiveJobs: 2, requestedAt: 100, nextId: () => "prerequisites",
  });
  state = applyEvent(state, "subagents.scheduled", { run, maxActiveSubagents: 2, jobs });
  state = applyEvent(state, "command.completed", { run, idempotencyKey: command.idempotencyKey, status: "succeeded" });

  state = commitMutation(state, "write-game", "game.py", `sha256-${"b".repeat(64)}`);
  const codeReview = deriveProactiveCollaboration({ ...facts, state }).candidate;
  assert.equal(codeReview.taskKind, "review");
  assert.deepEqual(codeReview.allowedPaths, ["game.py"]);
  assert.notEqual(codeReview.proactiveKey, validationPrep.proactiveKey);
  assert.deepEqual(deriveProactiveCollaboration({ ...facts, state, capacity: 1 }), { reason: "slots_in_use" });
});

test("deriveRuntimeV2TurnTasks highlights one active ready step at a time, skips preserve steps, and marks applied step-by-step", () => {
  const plan = sealSnakePlan([
    {
      title: "Create PowerUpType.cs",
      operation: "create",
      targets: ["Assets/Scripts/PowerUpType.cs"],
      basis: [],
      change: "Add PowerUpType enum",
      expectedOutcome: "PowerUpType exists",
      dependsOn: [],
    },
    {
      title: "Create PowerUp.cs",
      operation: "create",
      targets: ["Assets/Scripts/PowerUp.cs"],
      basis: [],
      change: "Add PowerUp component",
      expectedOutcome: "PowerUp exists",
      dependsOn: [],
    },
    {
      title: "Modify Paddle.cs",
      operation: "modify",
      targets: ["Assets/Scripts/Paddle.cs"],
      basis: [],
      change: "Handle paddle power-ups",
      expectedOutcome: "Paddle handles power-ups",
      dependsOn: [],
    },
    {
      title: "Preserve Brick.cs",
      operation: "preserve",
      targets: ["Assets/Scripts/Brick.cs"],
      basis: [],
      change: "Keep Brick intact",
      expectedOutcome: "Brick stays unchanged",
      dependsOn: [],
    },
  ]);

  let state = approvedAggregate(plan);
  state = applyEvent(state, "phase.changed", { run, phase: "acting", reason: "implementation" });

  // Without scheduled command, only the first ready step is active (in_progress), not all 3; preserve step is skipped.
  assert.deepEqual(
    runtime.deriveRuntimeV2TurnTasks(state, "zh").map((task) => ({ id: task.id, status: task.status })),
    [
      { id: "workplan-step-1", status: "in_progress" },
      { id: "workplan-step-2", status: "pending" },
      { id: "workplan-step-3", status: "pending" },
    ],
  );

  // When a specific ready target is actively scheduled, that step becomes the single in_progress item.
  const scheduledState = applyEvent(state, "command.scheduled", {
    run,
    command: {
      idempotencyKey: "active-paddle-edit",
      kind: "execute_tool",
      phase: state.phase,
      run,
      payload: {
        toolName: "replace_in_file",
        arguments: { path: "Assets/Scripts/Paddle.cs" },
      },
    },
  });
  assert.deepEqual(
    runtime.deriveRuntimeV2TurnTasks(scheduledState, "zh").map((task) => task.status),
    ["pending", "pending", "in_progress"],
  );

  // Committing step 1 flips it immediately to "applied" while leaving only step 2 in_progress.
  state = commitMutation(state, "step-1-write", "Assets/Scripts/PowerUpType.cs");
  assert.deepEqual(
    runtime.deriveRuntimeV2TurnTasks(state, "zh").map((task) => task.status),
    ["applied", "in_progress", "pending"],
  );

  // Committing step 2 flips it to "applied" while step 3 becomes the sole active step.
  state = commitMutation(state, "step-2-write", "Assets/Scripts/PowerUp.cs");
  assert.deepEqual(
    runtime.deriveRuntimeV2TurnTasks(state, "zh").map((task) => task.status),
    ["applied", "applied", "in_progress"],
  );

  // Committing step 3 and reaching terminal success flips all 3 tasks to "completed".
  state = commitMutation(state, "step-3-write", "Assets/Scripts/Paddle.cs", `sha256-${"c".repeat(64)}`, "replace_in_file");
  state = applyEvent(state, "phase.changed", { run, phase: "finalizing", reason: "done" });
  const outcome = {
    resultKind: "success",
    reason: "All steps done",
    completedAt: state.updatedAt + 1,
    finalProjectionId: "final-plan-tasks",
  };
  state = applyEvent(state, "run.completed", { run, outcome });
  state = applyEvent(state, "projection.published", {
    run,
    audience: "final",
    projectionId: outcome.finalProjectionId,
    projection: {
      id: outcome.finalProjectionId,
      audience: "final",
      markdown: "All steps done",
      kind: "final",
      dedupeKey: outcome.finalProjectionId,
    },
  });
  state = applyEvent(state, "turn.completed", { turn, runId: run.runId, outcome });
  assert.deepEqual(
    runtime.deriveRuntimeV2TurnTasks(state, "zh").map((task) => task.status),
    ["completed", "completed", "completed"],
  );
});
