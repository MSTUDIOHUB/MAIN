import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const target = "Assets/Radar.cs";
const hash = content => "sha256-" + createHash("sha256").update(content).digest("hex");
const fixed = "public class Radar { public int Speed() => 1; }";
const broken = 'public class Radar { public int Speed() => "bad"; }';
const request = { checkUnityCompilation: true, unityProjectDetected: true };
const passed = { status: "passed", kind: "csharp", source: "dotnet_roslyn", projectRoot: ".", sdkVersion: "10.0.403",
  assemblies: ["Weather"], targets: [{ path: target, version: hash(fixed) }], errorCount: 0, diagnostics: [] };
const bridge = {};
const load = createTsModuleLoader({ "@tauri-apps/api/core": bridge });
const runtime = load("src/lib/runtime-v2/index.ts");
const unity = load("src/lib/runtime-v2/unityCompilation.ts");
const { useStaticCSharpCompiler } = load("src/lib/runtime-v2/csharpCompilation.ts");
const { deriveRuntimeV2TerminalAcceptanceFacts } = load("src/lib/runtime-v2/terminalFacts.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
const { runtimeV2ExecutionEditorGuidance, runtimeV2UnityRouteGuidance } = load("src/store/runtimeV2/executionEditorGuidance.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = load("src/store/runtimeV2/executionValidationCorrection.ts");

function fixture({ workspace = "/sandbox", requirement, admission, validation, content = fixed, unityCliIssue = "not_connected" } = {}) {
  const turn = { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
  const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
  let state = null;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, eventId: String(sequence),
      sequence, at: sequence + 1, type, ...(state ? { run } : {}), ...fields });
  }
  function tool(name, args, evidence) {
    emit("command.scheduled", { command: { run, phase: state.phase, idempotencyKey: name, kind: "execute_tool",
      payload: { toolName: name, arguments: args } } });
    emit("tool.completed", { idempotencyKey: name, status: "succeeded", evidence,
      ...(evidence.length ? { effectKind: "workspace_change" } : {}) });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Fix the C# compile error", constraints: [],
    acceptanceCriteria: ["C# compiles"], acceptanceCriterionIds: ["compiler"], acceptanceEvidenceRequirements: ["static"],
    completionRequirement: { kind: "workspace_change", ...requirement }, ...admission });
  emit("run.started", { phase: "acting" });
  if (validation) tool("record_execution_contract", {
    summary: "Fix Radar", root_causes: ["Incorrect return value"],
    changes: [{ operation: "modify", targets: [target], change: "Correct type", expected_outcome: "Compiles" }],
    validations: [validation],
  }, []);
  tool("replace_in_file", { path: target }, [{ id: "mutation", kind: "mutation", target, previousVersion: hash("old"), version: hash(content) }]);
  emit("phase.changed", { phase: "validating", reason: "mutation_committed" });

  async function check(invoke = () => passed) {
    const [command] = runtime.decideNextCommands(state, request);
    assert.equal(command.payload.runtimeOwnedUnityCompile, true);
    emit("command.scheduled", { command });
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: state.nextSequence, aggregate: state, updatedAt: state.updatedAt });
    const workspaceMcpSnapshot = { workspace, mcpServers: [], mcpDiscoveredTools: [], mcpToolServerMap: {},
      unityMcpProbe: "not_connected", unityOfficialMcpIssue: "disabled", unityCliIssue };
    const ports = { context: { runWorkspace: workspace, runSessionKey: turn.sessionKey, turnId: turn.turnId,
      phaseLanguage: "en", workspaceMcpSnapshot }, live: load("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState(),
      get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } }), now: Date.now, logStoreEvent() {} };
    const calls = [];
    bridge.invoke = async (cmd, args) => {
      calls.push([cmd, args.checkKind]);
      if (cmd !== "unity_compile_project" || args.checkKind !== "dotnet_csharp") throw new Error("Unexpected Editor operation");
      return invoke(cmd, args);
    };
    const receipt = await load("src/store/runtimeV2/executionToolPort.ts").createRuntimeV2ToolPort(ports)
      .execute({ command, signal: new AbortController().signal });
    assert.deepEqual(calls, [["unity_compile_project", "dotnet_csharp"]]);
    emit(receipt.type, receipt);
    state = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(state.events)));
    return JSON.parse(receipt.modelContent);
  }
  function conclude() {
    assert.equal(unity.verifiedDirectUnityBuild(state)?.result.source, "dotnet_roslyn");
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
    assert.equal(runtime.runtimeV2NaturalConclusionReady(state), true);
    const summary = turnValidationSummary(state, "en");
    assert.equal(summary.level, "passed");
    assert.match(summary.label, /\.NET C# static compilation passed/);
    assert.equal(summary.stages.find(s => s.id === "dotnet")?.status, "passed");
    assert.equal(summary.stages.find(s => s.id === "editor")?.status, "not_run");
    const facts = deriveRuntimeV2TerminalAcceptanceFacts(state);
    assert.equal(facts.playModeStatus, "not_run");
    assert.equal(facts.consoleObservation, undefined);
    assert.deepEqual(runtime.decideNextCommands(state, request), [], "do not repeat the compiler check");
    const [command] = runtime.decideNextCommands(state);
    assert.equal(command.kind, "request_model");
    emit("command.scheduled", { command });
    emit("provider.responded", { idempotencyKey: command.idempotencyKey,
      result: { visibleText: "Corrected Radar. .NET C# static compilation passed. Editor and Play Mode were not run.", diagnostics: [], toolCalls: [] } });
    const outcome = runtimeV2ExecuteTerminalDecision({ aggregate: state, signal: new AbortController().signal });
    assert.equal(outcome?.resultKind, "success", JSON.stringify(outcome));
  }
  return { get state() { return state; }, check, conclude };
}

test("an offline C# repair can finish from its current static compiler receipt alone", async () => {
  const { completionRequirement } = resolveRuntimeV2ObjectiveAdmission(
    { runtimeRunIntent: "execute", semanticIntent: { workType: "implement" } },
    "修复我贴出的 Console 日志里 CS0426 编译错误，不要启动 Unity Editor，仅做静态编译。");
  assert.equal(completionRequirement.avoidUnityEditor, true);
  assert.equal(completionRequirement.repairCompilation, true);
  for (const requirement of [{}, { repairCompilation: true }, completionRequirement]) {
    const f = fixture({ requirement, admission: { capabilityRestrictions: ["external_interaction", "network"] } });
    const result = await f.check();
    assert.deepEqual(result.availability, { mcp: "not_connected", officialMcp: "disabled", cli: "not_connected" });
    f.conclude();
  }
});

const disconnected = { workspace: "/sandbox", unityGameViewSupported: true, unityCliIssue: "not_connected" };

function decisionInstruction(aggregate, snapshot, phaseLanguage) {
  const [command] = runtime.decideNextCommands(aggregate);
  assert.equal(command.kind, "request_model");
  const tools = new Set(["run_command", "read_file", "replace_in_file"]);
  if (snapshot.unityCliConsole) tools.add("unity_cli_console");
  const guidance = runtimeV2ExecutionEditorGuidance(aggregate, tools);
  const route = runtimeV2UnityRouteGuidance(aggregate, tools, snapshot, aggregate.turn.workspaceKey);
  return buildRuntimeV2DecisionInstruction({
    command, aggregate, phaseLanguage, tools: [...tools].map(name => ({ function: { name } })),
    editorInstruction: [guidance.instruction, route].filter(Boolean).join("\n"), editorDiagnosticRepair: guidance.editorRepair,
    coverage: [], preferredValidation: "", projectValidationCommands: [], gameViewInstruction: () => "",
    executionContractAdvance: { required: false }, validationCorrection: deriveRuntimeV2ValidationCorrectionWindow(aggregate),
    canReportValidation: canRuntimeV2RequestConcludeWithProse({ aggregate, requestMode: command.payload.mode }),
  }).content;
}

test("a verified offline change reports its scope without turning Editor discovery into a missing check", async () => {
  for (const unityCliIssue of ["not_connected", "timeout", "unavailable"]) {
    const f = fixture({ unityCliIssue });
    const receipt = await f.check();
    assert.equal(receipt.availability.cli, unityCliIssue);
    assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), true);
    for (const language of ["zh", "en"]) {
      const instruction = decisionInstruction(f.state, { ...disconnected, unityCliIssue }, language);
      assert.match(instruction, /Roslyn|static compil|静态编译/i);
      assert.match(instruction, /验证范围|checks verified|verification scope/i);
      assert.doesNotMatch(instruction, /not_connected|no live Editor|CLI discovery|未连接|探测超时|not connected|timed out|timeout|unavailable/i);
      assert.doesNotMatch(instruction, /验证情况和未确认项|checks and any gaps/i);
      assert.match(instruction, /风险|risk/i);
      assert.match(instruction, /run_command/);
    }
  }
});

test("live Console work still receives the connection state or the available project-scoped CLI binding", () => {
  const { state } = fixture({ requirement: { editorDiagnostics: true } });
  const missing = runtimeV2UnityRouteGuidance(state, new Set(["run_command"]), disconnected, state.turn.workspaceKey);
  assert.match(missing, /Editor|Pipeline/);
  assert.match(missing, /not[_ ]connected|no .*Editor|unavailable|not bound|could not/i);
  const bound = { ...disconnected, unityCliIssue: undefined,
    unityCliConsole: { instanceId: "unity-cli:211", editorVersion: "6000.7.0f1", editorPid: 211 } };
  const available = decisionInstruction(state, bound, "en");
  assert.match(available, /--pid 211/);
  assert.match(available, /--project-path \./);
  assert.equal(runtimeV2UnityRouteGuidance(state, new Set(["read_file"]), bound, bound.workspace), "");
});

test("explicit Editor verification keeps the distinction between discovery timeouts and a missing executable", () => {
  for (const requirement of [{ requireUnityEditor: true }, { waitForEditorVerification: true }]) {
    const { state } = fixture({ requirement });
    const guidance = unityCliIssue => decisionInstruction(state, { ...disconnected, unityCliIssue }, "en");
    assert.match(guidance("not_connected"), /no .*Editor connection|not connected/i);
    assert.match(guidance("timeout"), /timed out|timeout/i);
    assert.match(guidance("unavailable"), /CLI.*(?:unavailable|not found)/i);
  }
});

test("an explicit command only receives a live probe for the project and connection it needs", () => {
  const route = exactCommand => {
    const { state } = fixture({ admission: { completionRequirement: { kind: "requested_operation", channel: "command", exactCommand } } });
    return runtimeV2UnityRouteGuidance(state, new Set(["run_command"]), disconnected, state.turn.workspaceKey);
  };
  assert.match(route("unity recompile --project-path ."), /Editor connection/);
  assert.equal(route("unity recompile --project-path Nested"), "");
  assert.equal(route("unity status --project-path ."), "");
  assert.equal(route("unity test . --mode PlayMode"), "");
});

test("offline compilation cannot replace Editor, live Console, interaction or named checks", async () => {
  for (const requirement of [{ editorDiagnostics: true }, { requireUnityEditor: true }, { waitForEditorVerification: true }]) {
    assert.equal(useStaticCSharpCompiler(fixture({ requirement }).state, [target]), false);
  }
  const playmode = { kind: "unity_playmode", command: "unity test . --mode PlayMode --filter RadarTests",
    expected_test_case_names: ["RadarTests.Speed"], test_source_paths: ["Assets/Tests/RadarTests.cs"], expected_outcome: "Speed passes" };
  assert.equal(useStaticCSharpCompiler(fixture({ validation: playmode }).state, [target]), false);
  for (const options of [
    { requirement: { avoidUnityEditor: true, waitForEditorVerification: true } },
    { requirement: { avoidUnityEditor: true, requireUnityEditor: true } },
    { requirement: { avoidUnityEditor: true, editorDiagnostics: true } },
    { admission: { desktopValidationRequested: true } },
    { admission: { acceptanceEvidenceRequirements: ["behavioral"] } },
    { admission: { acceptanceEvidenceRequirements: ["interaction"] } },
    { validation: { kind: "finite_command", command: "dotnet build Weather.csproj", expected_outcome: "Named build passes" } },
  ]) {
    const f = fixture(options);
    assert.equal((await f.check()).status, "passed");
    assert.equal(unity.verifiedDirectUnityBuild(f.state), undefined);
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false, JSON.stringify(options));
    assert.equal(runtime.runtimeV2NaturalConclusionReady(f.state), false, JSON.stringify(options));
  }
});

test("missing, stale or unrelated offline evidence does not trigger Editor or count as a build", async () => {
  for (const result of [
    { ...passed, projectRoot: "Other" }, { ...passed, targets: [{ path: target, version: hash(broken) }] },
    { ...passed, sdkVersion: "" }, { ...passed, assemblies: [] }, { ...passed, source: "unity_cli" },
    { ...passed, editorPid: 42 }, { ...passed, batchExitCode: 0 }, { ...passed, postCompileConsole: { errors: 0 } },
    { ...passed, diagnostics: {} }, { ...passed, targets: [null] }, { ...passed, sdkVersion: 10 },
    { source: "dotnet_roslyn", kind: "csharp", status: "unavailable", message: "DOTNET_SDK_UNAVAILABLE: no SDK" },
  ]) {
    const f = fixture({ requirement: { avoidUnityEditor: true } });
    assert.equal((await f.check(() => result)).status, "unavailable", JSON.stringify(result));
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  }
});

test("native Rust → Roslyn → tool port → restored turn verifies only the current script without Unity", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const sdk = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8" });
  if (!sdk.stdout?.trim()) return t.skip("A local .NET SDK is required for the native Roslyn test");
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "main-offline-csharp-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const dir of ["Assets", "Library", "ProjectSettings"]) await mkdir(join(workspace, dir));
  const runtimes = execFileSync("dotnet", ["--list-runtimes"], { encoding: "utf8" });
  const [, version, directory] = [...runtimes.matchAll(/^Microsoft\.NETCore\.App (\S+) \[(.+)\]/gm)].at(-1);
  await copyFile(join(directory, version, "System.Private.CoreLib.dll"), join(workspace, "Library/Core.dll"));
  await writeFile(join(workspace, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.8.1f1");
  await writeFile(join(workspace, "Assets/Weather.asmdef"), '{"name":"Weather"}');
  await writeFile(join(workspace, "Game.slnx"), '<Solution><Project Path="Weather.csproj"/></Solution>');
  await writeFile(join(workspace, "Weather.csproj"), `<Project><PropertyGroup><AssemblyName>Weather</AssemblyName></PropertyGroup>
    <ItemGroup><Compile Include="${target}"/><Reference Include="System.Private.CoreLib"><HintPath>Library/Core.dll</HintPath></Reference></ItemGroup>
    <Target Name="NeverRun" BeforeTargets="Build"><Error Text="Do not evaluate MSBuild" /></Target></Project>`);
  function invoke(cmd, args) {
    const result = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
      input: JSON.stringify({ workspace, cmd, args }), encoding: "utf8",
    }));
    if (!result.ok) throw new Error(result.error);
    return result.body;
  }
  for (const content of [broken, fixed]) {
    await writeFile(join(workspace, target), content);
    const f = fixture({ workspace, content, requirement: { repairCompilation: true, avoidUnityEditor: true } });
    const result = await f.check(invoke);
    assert.equal(result.status, content === fixed ? "passed" : "failed", JSON.stringify(result));
    assert.equal(result.source, "dotnet_roslyn");
    assert.deepEqual(result.targets, [{ path: target, version: hash(content) }]);
    if (content === fixed) f.conclude();
    else {
      assert.equal(result.diagnostics[0].code, "CS0029");
      assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
    }
  }
});
