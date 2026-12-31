import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const load = createTsModuleLoader();
const { createRuntimeV2ToolPort } = load("src/store/runtime/executionToolPort.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");
const executor = load("src/lib/toolExecutor.ts");
const authorization = load("src/store/runtime/executionAuthorization.ts");
const { assertRuntimeV2McpDispatchAllowed } = load("src/store/runtime/executionAuthorizationContext.ts");
const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtime/executionProviderEffectFacts.ts");
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };

for (const [name, output, reason] of [
  ["exit 6", { success: false, exitCode: 6, timedOut: false, stdout: "", stderr: "Scene is not open." }, "command_exit_nonzero"],
  ["timeout", { success: false, exitCode: null, timedOut: true, stdout: "partial", stderr: "" }, "command_timed_out"],
  ["inconsistent success flag", { success: true, exitCode: 6, timedOut: false }, "command_exit_nonzero"],
  ["native failure without exit code", { success: false, exitCode: null, timedOut: false }, "command_execution_failed"],
]) test(`ordinary ToolPort records ${name} as failed before evidence and effect projection`, async () => {
  const live = createRuntimeV2LiveExecutionState();
  const command = { run, kind: "execute_tool", phase: "acting", idempotencyKey: "shell", payload: { toolCallId: "call", toolName: "run_command", arguments: { command: "example inspect", description: "Inspect" } } };
  live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: "call", type: "function", function: { name: "run_command", arguments: JSON.stringify(command.payload.arguments) } }] });
  const originalExecute = executor.executeTool, originalAuthorize = authorization.authorizeToolForCurrentTurn;
  executor.executeTool = async () => output;
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true });
  const ports = { context: { turnId: "turn", runWorkspace: "/tmp/outcome", runSessionKey: "session", phaseLanguage: "en" }, live, get: () => ({}), now: () => 1, nextId: scope => scope, logStoreEvent() {} };
  try {
    const completion = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
    assert.equal(completion.status, "failed");
    assert.equal(completion.failureKind, "execution_failed");
    assert.equal(completion.failureReasonCode, reason);
    assert.deepEqual(completion.evidence, []);
    assert.equal(live.hasExecutedMutationEffect, false);
    assert.match(live.messages.at(-1).content, /runtime-v2 failed action/);
    const facts = deriveRuntimeV2ProviderEffectFacts({ events: [{ type: "command.scheduled", command }, { ...completion, sequence: 2 }] });
    assert.equal(facts.failedToolCallIds.has("call"), true);
    assert.equal(facts.committedMutationTargetsByToolCallId.size, 0);
    assert.equal(facts.rejectedActionIdentities.size, 1);
  } finally { executor.executeTool = originalExecute; authorization.authorizeToolForCurrentTurn = originalAuthorize; }
});

test("trusted Shell denials reach the model with the safe next action and do not dispatch", async () => {
  const ipc = load("src/lib/ipc.ts");
  const originalPreflight = ipc.shellPermissionPreflight;
  const originalExecute = executor.executeTool;
  let executions = 0;
  executor.executeTool = async () => { executions++; return "unexpected command execution"; };
  try {
    for (const [rule, commandText, reasonCode, hint] of [
      ["PathnameExpansion", "ls *.hlsl", "shell_pathname_expansion", /find.*-name|glob_search/],
      ["PathnameExpansion", "grep -r --include=*.ts TODO src", "shell_pathname_expansion", /--include='\*\.ts'/],
      ["BracketTest", 'for f in a b; do if [ -f "$f.ts" ]; then echo "$f"; fi; done', "shell_bracket_test", /test -f.*python3 -c/],
      ["Newline", "python3 - <<'PY'\nprint(1)\nPY", "shell_multiline_command", /python3 -c.*heredoc/],
      ["Newline", "cat > data.json <<'EOF'\n{}\nEOF", "shell_multiline_command", /write_file\(path, content\).*run_command\.input/],
      ["WorkingDirectoryChange", "cd Library && ls", "shell_working_directory_change", /cwd/],
      ["WorkspacePathEscape", 'find / -name "*.hlsl"', "shell_workspace_path_escape", /workspace-relative/],
    ]) {
      ipc.shellPermissionPreflight = async (command) => ({ command, decision: "deny", segmentDecisions: [],
        matchedRule: `trusted_execution::${rule}`, riskLevel: "critical", reviewReason: "Trusted parser rejected this command" });
      const live = createRuntimeV2LiveExecutionState();
      const command = { run, kind: "execute_tool", phase: "acting", idempotencyKey: rule,
        payload: { toolCallId: "shell", toolName: "run_command", arguments: { command: commandText } } };
      const ports = { context: { turnId: "turn", runWorkspace: "/tmp/outcome", runSessionKey: "session", phaseLanguage: "en", runtimeRunIntent: "execute" },
        live, get: () => ({ currentTurnExecutionConsent: { turnId: "turn", granted: true } }),
        now: () => 1, nextId: scope => scope, logStoreEvent() {} };
      const receipt = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
      assert.equal(receipt.status, "blocked");
      assert.equal(receipt.failureReasonCode, reasonCode);
      assert.match(receipt.modelContent, hint);
      assert.deepEqual(receipt.evidence, []);
    }
    assert.equal(executions, 0);
  } finally {
    ipc.shellPermissionPreflight = originalPreflight;
    executor.executeTool = originalExecute;
  }
});

test("a project validation whose manifest has changed never runs", async () => {
  const workspace = "/tmp/project-validation-fixture";
  const manifestVersion = `sha256-${"e".repeat(64)}`;
  const ipc = load("src/lib/ipc.ts");
  const originalRead = ipc.readFileWindow;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const originalExecute = executor.executeTool;
  let executions = 0;
  ipc.readFileWindow = async (target, root) => {
    assert.equal(target, "package.json");
    assert.equal(root, workspace);
    return { contentVersion: `sha256-${"f".repeat(64)}` };
  };
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true });
  executor.executeTool = async () => { executions++; };
  try {
    const command = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "project-test",
      payload: { projectValidationManifestVersion: manifestVersion, toolName: "run_command", arguments: { command: "npm run test" } } };
    const ports = { context: { turnId: "turn", runWorkspace: workspace, runSessionKey: "session", phaseLanguage: "en", runtimeRunIntent: "execute" },
      live: createRuntimeV2LiveExecutionState(), get: () => ({}), now: Date.now, nextId: scope => scope, logStoreEvent() {} };
    const receipt = await createRuntimeV2ToolPort(ports).execute({ command, signal: new AbortController().signal });
    assert.equal(receipt.type, "validation.completed");
    assert.equal(receipt.passed, false);
    assert.equal(receipt.failureKind, "not_executed");
    assert.equal(receipt.failureReasonCode, "project_validation_manifest_changed");
    assert.deepEqual(receipt.evidence, []);
    assert.equal(executions, 0);
  } finally {
    ipc.readFileWindow = originalRead;
    executor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("only known tool contracts own failure; user source and stderr words cannot change status", () => {
  const { runtimeV2StructuredToolOutcome: outcome } = load("src/store/runtime/executionToolOutcome.ts");
  for (const name of ["read_file", "load_skill", "grep_search", "mcp_example"]) {
    assert.equal(outcome(name, { success: false, exitCode: 6, ok: false }).status, "succeeded");
    assert.equal(outcome(name, '{"success":false,"exitCode":6}').status, "succeeded");
  }
  assert.equal(outcome("run_command", { success: true, exitCode: 0, timedOut: false, stderr: "error 错误" }).status, "succeeded");
  assert.equal(outcome("browser_evaluate", { ok: false }).status, "failed");
});

test("browser prerequisites are recorded as unexecuted with no validation evidence", () => {
  const { runtimeV2StructuredToolOutcome } = load("src/store/runtime/executionToolOutcome.ts");
  const { toolCompletionFor } = load("src/store/runtime/executionEvidence.ts");
  const { runtimeV2ToolOutcomePresentation } = load("src/store/runtime/toolOutcomePresentation.ts");
  const toolName = "browser_evaluate";
  const command = { kind: "execute_validation", run: {}, idempotencyKey: "browser", payload: {} };
  for (const failureType of ["browser_runtime_unavailable", "browser_service_not_ready"]) {
    const raw = { ok: false, failureType, navigationCompleted: false, assertions: [] };
    const result = runtimeV2StructuredToolOutcome(toolName, raw);
    const receipt = toolCompletionFor({}, command, toolName, {}, "http://localhost/", raw,
      result.status, result.failureKind, undefined, undefined, result.failureReasonCode);
    assert.equal(receipt.failureKind, "not_executed");
    assert.equal(receipt.failureReasonCode, failureType);
    assert.deepEqual(receipt.evidence, []);
    assert.equal(receipt.observations, undefined);
    assert.equal(runtimeV2ToolOutcomePresentation(receipt, "en").toolOutcome, "not_executed");
  }
  assert.equal(runtimeV2StructuredToolOutcome(toolName, { ok: false, failureType: "assertion_failed", navigationCompleted: true }).failureKind, "execution_failed");
});

test("a Unity process exit cannot stand in for a fresh, nonempty test verdict", () => {
  const { runtimeV2StructuredToolOutcome: outcome } = load("src/store/runtime/executionToolOutcome.ts");
  const process = { success: true, exitCode: 0, timedOut: false };
  const batch = { command: "unity test . --mode PlayMode --output test-results.xml" };
  assert.equal(outcome("run_command", process, batch).status, "failed");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 0 }] }, batch).status, "failed");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 2 }] }, batch).status, "succeeded");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 2 }] }, batch, { expectedTestCases: 5 }).status, "failed");
  const live = { command: "unity command test run --project-path . --caller plugin --skill unity-cli --mode playmode --filter BreakoutTests --async-tests --timeout 90 --format json --non-interactive" };
  const verdict = { success: true, mode: "PlayMode", filterApplied: "testName: BreakoutTests",
    summary: { total: 1, passed: 1, failed: 0, skipped: 0, inconclusive: 0 }, results: [{ fullName: "BreakoutTests.SceneLoads", status: "Passed" }] };
  const result = changes => ({ ...process, stdout: JSON.stringify({ success: true, data: { result: { ...verdict, ...changes } } }) });
  assert.equal(outcome("run_command", result({}), live).status, "succeeded");
  assert.equal(outcome("run_command", result({}), live, { expectedTestCases: 1 }).status, "succeeded");
  assert.equal(outcome("run_command", result({}), live, { expectedTestCases: 5 }).status, "failed");
  for (const change of [{ summary: { ...verdict.summary, failed: 1 } }, { results: [] }, { filterApplied: "testName: OtherTests" }, { results: [{ fullName: "OtherTests.LooksGood", status: "Passed" }] }]) {
    assert.equal(outcome("run_command", result(change), live).failureReasonCode, "unity_validation_verdict_unverified");
  }
  const managed = { command: "unity test . --mode PlayMode --filter BreakoutTests" };
  const authority = { useProjectEditor: true, expectedTestCases: 1 };
  assert.equal(outcome("run_command", result({}), managed, authority).status, "succeeded");
  assert.equal(outcome("run_command", result({}), managed, { ...authority, expectedTestCaseNames: ["BreakoutTests.SceneLoads"] }).status, "succeeded");
  assert.equal(outcome("run_command", result({}), managed, { ...authority, expectedTestCaseNames: ["BreakoutTests.OtherCase"] }).status, "failed");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 1 }] }, managed,
    { ...authority, expectedTestCaseNames: ["BreakoutTests.SceneLoads"] }).status, "failed", "a count-only report cannot replace exact discovered cases");
  assert.equal(outcome("run_command", result({}), managed).status, "failed", "old batch approval cannot adopt live results");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 1 }] }, managed, authority).status, "succeeded");
  assert.equal(outcome("run_command", { ...process, unityTestReports: [{ status: "verified", passed: 0 }] }, managed, authority).status, "failed");
  assert.equal(outcome("run_command", process, { command: "unity command script recompile" }).status, "failed");
  assert.equal(outcome("run_command", process, { command: "unity command test run --mode playmode" }).status, "failed");
});

test("automatic Editor recheck requires a newly available exact-project route", () => {
  const { readyUnityEditorRoute } = load("src/lib/runtime/unityCompilation.ts");
  const disconnected = { status: "unavailable", kind: "csharp", message: "UNITY_EDITOR_UNREACHABLE: fixture" };
  const shader = { status: "unavailable", kind: "shader_import", editor: "closed", message: "UNITY_SHADER_IMPORT_UNVERIFIED: fixture" };
  assert.equal(readyUnityEditorRoute(disconnected, null), null);
  assert.equal(readyUnityEditorRoute(disconnected, { route: "closed", version: "6000.6.5f1" }), "closed:6000.6.5f1");
  assert.equal(readyUnityEditorRoute(shader, { route: "closed", version: "6000.6.5f1" }), null);
  assert.equal(readyUnityEditorRoute(shader, { route: "connected", version: "6000.6.5f1", pid: 42 }), "connected:6000.6.5f1:42");
  assert.equal(readyUnityEditorRoute({ ...shader, editor: "connected", editorPid: 42 }, { route: "connected", version: "6000.6.5f1", pid: 42 }), null);
});

test("the live ToolPort independently checks committed C# and Shader versions", async () => {
  let checkpoint = null;
  let ordinal = 0;
  const nativeCalls = [];
  let checkedInitialShader = false;
  const shaderPath = "Assets/Atmosphere.shader";
  const scriptVersion = `sha256-${"a".repeat(64)}`;
  const shaderVersion = `sha256-${"b".repeat(64)}`;
  const fixedShaderVersion = `sha256-${"c".repeat(64)}`;
  const workspace = "/tmp/compiler-fixture";
  const diagnostic = { file: "Assets/BreakoutTests.cs", line: 88, column: 10, code: "CS0246", message: "Missing UnityTest" };
  const nativeLoad = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (command, args) => {
    assert.equal(command, "unity_compile_project");
    assert.equal(args.workspace, workspace);
    assert.equal(args.deferClosed, false);
    assert.equal(checkpoint.aggregate.scheduledCommands.some(command => command.payload.runtimeOwnedUnityCompile), true);
    nativeCalls.push(args.checkKind);
    if (args.checkKind === "csharp") {
      assert.deepEqual(args.expectedVersions, { [diagnostic.file]: scriptVersion });
      return { status: "failed", editor: "connected", diagnostics: [diagnostic] };
    }
    assert.deepEqual(args.targets, [shaderPath]);
    if (args.expectedVersions[shaderPath] === shaderVersion && !checkedInitialShader) {
      checkedInitialShader = true;
      // Transport success without a verified target version and instance.
      return { status: "passed", editor: "connected", kind: "shader_import" };
    }
    const expected = nativeCalls.length === 3 ? shaderVersion : fixedShaderVersion;
    assert.deepEqual(args.expectedVersions, { [shaderPath]: expected });
    return { status: "passed", editor: "connected", editorPid: 72, kind: "shader_import",
      targets: [{ path: shaderPath, version: expected }] };
  } } });
  const runtime = nativeLoad("src/lib/runtime/index.ts");
  const { deriveUnityCompilation, deriveUnityShaderImport, unresolvedUnityEditorCheck } = nativeLoad("src/lib/runtime/unityCompilation.ts");
  const live = nativeLoad("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const ports = { context: { turnId: "turn", runWorkspace: workspace, runSessionKey: "session", phaseLanguage: "en", runtimeRunIntent: "execute" }, live,
    get: () => ({ runtimeV2Checkpoints: checkpoint ? { turn: checkpoint } : {} }),
    now: Date.now, nextId: scope => `${scope}-${++ordinal}`, logStoreEvent() {} };
  const nativeTool = nativeLoad("src/store/runtime/executionToolPort.ts").createRuntimeV2ToolPort(ports);
  const controllerPorts = {
    checkpoint: { append: async input => {
      const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
      checkpoint = result.checkpoint;
      return result;
    } },
    provider: { request: async () => assert.fail("The compiler check does not need a provider request") },
    tool: { execute: async request => request.command.payload.toolName === "write_file" ? {
      type: "tool.completed", run, idempotencyKey: request.command.idempotencyKey, status: "succeeded",
      evidence: [{ id: request.command.idempotencyKey, kind: "mutation",
        target: request.command.payload.arguments.path, version: request.command.payload.arguments.version }],
    } : nativeTool.execute(request) },
    scheduler: { execute: async () => [] }, projection: { publish: async () => {} },
    clockId: { now: Date.now, nextId: ports.nextId, nextIdempotencyKey: ({ kind }) => `${kind}-${++ordinal}` },
  };
  let controller = new runtime.RuntimeV2Controller(controllerPorts);
  await controller.admit({ turn: { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" }, run,
    strategy: "execute", objective: "Add a PlayMode test and compile it in Unity Editor", initialPhase: "acting",
    completionRequirement: { kind: "workspace_change", requireUnityEditor: true } });
  await controller.schedule({ run, kind: "execute_tool", phase: "acting", idempotencyKey: "write-tests",
    payload: { toolName: "write_file", arguments: { path: diagnostic.file, version: scriptVersion } } });
  await controller.resumeScheduled();
  assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), true);
  assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), false);
  assert.equal(nativeCalls.length, 1);
  const receipt = deriveUnityCompilation(controller.snapshot().aggregate).receipt;
  assert.deepEqual(receipt.result.diagnostics, [diagnostic]);
  const checkShader = async (idempotencyKey, version) => {
    await controller.schedule({ run, kind: "execute_tool", phase: "acting", idempotencyKey,
      payload: { toolName: "write_file", arguments: { path: shaderPath, version } } });
    await controller.resumeScheduled();
    assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), true);
    assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), false);
    return deriveUnityShaderImport(controller.snapshot().aggregate).receipt.result;
  };
  assert.equal((await checkShader("write-shader", shaderVersion)).status, "unavailable");
  const shaderReceipt = deriveUnityShaderImport(controller.snapshot().aggregate).receipt;
  await controller.pauseRun({ requestId: "recheck-editor", reasonCode: "unity_editor_verification_pending",
    evidenceSequence: shaderReceipt.sequence, message: "Editor verification pending", options: ["recheck", "stop"] });
  assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), false);
  const decision = runtime.appendRuntimeV2Checkpoint({ checkpoint, owner: checkpoint.owner,
    expectedRevision: checkpoint.revision, event: { schemaVersion: "runtime-v2-event.v1", type: "run.decision_recorded",
      eventId: "decision:recheck-editor", sequence: checkpoint.aggregate.nextSequence,
      at: Date.now(), run, requestId: "recheck-editor", choice: "recheck", source: "editor_reconnected" } });
  assert.equal(decision.disposition, "committed");
  checkpoint = decision.checkpoint;
  controller = new runtime.RuntimeV2Controller(controllerPorts, { aggregate: checkpoint.aggregate, revision: checkpoint.revision });
  await controller.resumeRun("recheck-editor");
  assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), true);
  assert.equal(await controller.driveOnce({ checkUnityCompilation: true }), false);
  assert.equal(deriveUnityShaderImport(controller.snapshot().aggregate).receipt.result.status, "passed");
  const shaderResult = await checkShader("fix-shader", fixedShaderVersion);
  assert.equal(shaderResult.status, "passed");
  assert.equal(shaderResult.editorPid, 72);
  assert.deepEqual(nativeCalls, ["csharp", "shader_import", "shader_import", "shader_import"]);
  assert.equal(unresolvedUnityEditorCheck(controller.snapshot().aggregate).result.status, "failed");
  assert.equal(controller.snapshot().aggregate.evidence.filter(item => item.kind === "mutation").length, 3);
  assert.equal(controller.snapshot().aggregate.events.some(event => event.type === "validation.completed"), false);
});

test("Rust → executeTool → ToolPort → Controller keeps native failures, skips batch tail and survives cold restore", { skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1" }, async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "main-outcome-native-"));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const nativeResults = [];
  const nativeLoad = createTsModuleLoader({ "@tauri-apps/api/core": { invoke: async (cmd, args) => {
    const result = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], { input: JSON.stringify({ workspace, cmd, args }), encoding: "utf8" }));
    nativeResults.push({ cmd, result });
    if (!result.ok) throw new Error(result.error);
    return result.body;
  } } });
  const runtime = nativeLoad("src/lib/runtime/index.ts");
  const { createRuntimeV2ToolPort: createPort } = nativeLoad("src/store/runtime/executionToolPort.ts");
  const { createRuntimeV2LiveExecutionState: createLive } = nativeLoad("src/store/runtime/executionTypes.ts");
  const { deriveRuntimeV2ProviderEffectFacts: effects } = nativeLoad("src/store/runtime/executionProviderEffectFacts.ts");
  for (const [shell, code, hint] of [
    ['for f in a b; do if [ -f "$f.ts" ]; then echo "$f"; fi; done', "shell_bracket_test", /test -f/],
    ["grep -r --include=*.ts TODO src", "shell_pathname_expansion", /--include='\*\.ts'/],
    ["cat > data.json << 'EOF'\n{}\nEOF\necho created", "shell_multiline_command", /write_file\(path, content\).*run_command\.input/],
  ]) {
    const ports = { context: { turnId: "turn", runWorkspace: workspace, runSessionKey: "session", phaseLanguage: "zh", runtimeRunIntent: "execute" },
      live: createLive(), get: () => ({ currentTurnExecutionConsent: { turnId: "turn", granted: true } }),
      now: Date.now, nextId: scope => scope, logStoreEvent() {} };
    const command = { run, kind: "execute_tool", phase: "acting", idempotencyKey: code,
      payload: { toolCallId: code, toolName: "run_command", arguments: { command: shell, description: "Check files" } } };
    const receipt = await createPort(ports).execute({ command, signal: new AbortController().signal });
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.failureReasonCode, code);
    assert.match(receipt.modelContent, hint);
  }
  assert.equal(nativeResults.some(item => item.cmd === "run_command"), false);
  for (const [shell, timeout] of [["python3 -c 'import sys;sys.exit(6)'", 1000], ["python3 -c 'import time;time.sleep(2)'", 50], ["python3 -c 'from pathlib import Path;Path(\"partial.txt\").write_text(\"x\");raise SystemExit(6)'", 1000]]) {
    let checkpoint = null, ordinal = 0;
    const live = createLive();
    const ports = { context: { turnId: "turn", runWorkspace: workspace, runSessionKey: "session", phaseLanguage: "en", runtimeRunIntent: "execute" }, live,
      get: () => ({ autoApproveTools: true, autoApproveToolScopes: ["shell"], currentTurnExecutionConsent: { turnId: "turn", granted: true }, runtimeV2Checkpoints: checkpoint ? { turn: checkpoint } : {} }),
      now: Date.now, nextId: scope => `${scope}-${++ordinal}`, logStoreEvent() {} };
    const calls = [{ id: "first", name: "run_command", arguments: { command: shell, timeout_ms: timeout, description: "Native outcome" } },
      { id: "tail", name: "run_command", arguments: { command: "printf forbidden > tail.txt", description: "Dependent tail" } }];
    live.messages.push({ role: "assistant", content: "", tool_calls: calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
    const controller = new runtime.RuntimeV2Controller({
      checkpoint: { append: async input => { const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input }); checkpoint = result.checkpoint; return result; } },
      provider: { request: async () => ({ toolCalls: calls, diagnostics: [], visibleText: "" }) }, tool: createPort(ports), scheduler: { execute: async () => [] },
      projection: { publish: async () => {} }, clockId: { now: Date.now, nextId: ports.nextId, nextIdempotencyKey: ({ kind }) => `${kind}-${++ordinal}` },
    });
    await controller.admit({ turn: { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" }, run,
      strategy: "execute", objective: "Run a failing command and do not execute its dependent tail", initialPhase: "acting" });
    await controller.driveOnce();
    await controller.driveOnce();
    await controller.driveOnce();
    const aggregate = controller.snapshot().aggregate;
    const receipts = aggregate.events.filter(event => event.type === "tool.completed");
    assert.equal(receipts[0]?.status, "failed", JSON.stringify(receipts));
    assert.equal(receipts[0].failureKind, "execution_failed");
    assert.equal(receipts[1]?.status, "blocked");
    assert.equal(receipts[1].failureReasonCode, "provider_batch_predecessor_failed");
    assert.deepEqual(receipts.flatMap(event => event.evidence), []);
    assert.equal(await fs.stat(path.join(workspace, "tail.txt")).then(() => true, () => false), false);
    const cold = runtime.normalizeRuntimeV2Checkpoint(runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint }).turn).aggregate;
    assert.deepEqual(cold.events.filter(event => event.type === "tool.completed"), receipts);
    assert.equal(effects(cold).failedToolCallIds.has("first"), true);
    assert.equal(effects(cold).unexecutedToolCallIds.has("tail"), true);
    assert.match(live.messages.find(message => message.tool_call_id === "first").content, /runtime-v2 failed action/);
  }
  assert.equal(await fs.readFile(path.join(workspace, "partial.txt"), "utf8"), "x");
  const executed = nativeResults.filter(item => item.cmd === "run_command");
  assert.equal(executed.length, 3);
  assert.deepEqual(executed.map(item => item.result.body.success), [false, false, false]);
  assert.equal(executed[1].result.body.timedOut, true);
});

test("bound MCP compiler fallback only reports new attributable diagnostics", async () => {
  const workspace = "/tmp/compiler-fixture";
  const path = "Assets/Smoke.cs";
  const version = `sha256-${"c".repeat(64)}`;
  const server = { serverUrl: "http://localhost:8080/mcp", instanceId: "fixture@0000000000000000",
    projectHash: "0000000000000000", editorVersion: "2022.3.62t16" };
  const stale = { type: "Error", file: path, line: 2, message: `${path}(2,1): error CS1002: Historic error` };
  const current = { type: "Error", file: path, line: 4, message: `${path}(4,2): error CS0246: MissingFixtureType` };
  const other = { type: "Error", file: "Assets/Other.cs", line: 1, message: "Assets/Other.cs(1,1): error CS1002: Unrelated" };
  const calls = [];
  let autoApproveTools = true;
  let addCurrent = true;
  let compilerProbeEnabled = false;
  let compilerFailed = false;
  let refreshAt = 0;
  const fixture = createTsModuleLoader({
    "../../lib/ipc": { readFileWindow: async () => ({ contentVersion: version }) },
    "../../lib/mcpClient": {
      executeMcpTool: async (_url, tool, args, binding) => {
        assert.equal(binding, server);
        calls.push(tool);
        if (tool === "refresh_unity") {
          assert.equal(args.compile, "request");
          assert.equal(args.wait_for_ready, false);
          refreshAt = Date.now();
          return JSON.stringify({ success: true, data: { compile_requested: true } });
        }
        if (tool === "execute_code") {
          assert.match(args.code, /EditorUtility\.scriptCompilationFailed/);
          return JSON.stringify({ success: true, data: { result: { dataPath: `${workspace}/Assets`, editorVersion: server.editorVersion,
            idle: true, compilerFailed } } });
        }
        assert.equal(args.action, "get");
        return JSON.stringify({ success: true, data: { truncated: false,
          items: refreshAt && addCurrent ? [stale, other, current] : [stale] } });
      },
      readBoundUnityMcpEditorState: async () => ({
        success: true, data: { compilation: { is_compiling: false, is_domain_reload_pending: false,
          last_compile_started_unix_ms: refreshAt, last_compile_finished_unix_ms: refreshAt }, assets: { is_updating: false } },
      }),
    },
    "../../lib/workspaceMcp": { normalizeMcpWorkspace: value => value },
    "./executionAuthorization": { authorizeToolForCurrentTurn: async () => ({ allowed: true }) },
    "./executionAuthorizationContext": {
      assertRuntimeV2McpDispatchAllowed,
      authorizationFor: () => ({
        toolCatalog: { entries: ["read_console", "refresh_unity", ...(compilerProbeEnabled ? ["execute_code"] : [])].map(exposedName => ({
          exposedName, source: "mcp", serverUrl: server.serverUrl, executionName: exposedName,
        })) },
        capabilityRegistry: { tools: { read_console: { enabled: true }, refresh_unity: { enabled: true }, execute_code: { enabled: true } } },
        policy: { disabledRiskLevels: [] },
      }),
      runtimeV2ToolRiskForCall: (_auth, name) => name === "read_console" ? "external_read" : "external_write",
    },
  });
  const { observeBoundUnityMcpDiagnostics } = fixture("src/store/runtime/executionUnityMcpDiagnostics.ts");
  const input = { workspace, kind: "csharp", targets: [path], expectedVersions: { [path]: version },
    signal: new AbortController().signal, deadlineAt: Date.now() + 5_000,
    ports: { context: { workspaceMcpSnapshot: { workspace, unityBindings: { [server.serverUrl]: server } } },
      get: () => ({ autoApproveTools, autoApproveToolScopes: ["mcp_action"] }) } };
  const failed = await observeBoundUnityMcpDiagnostics(input);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.diagnostics, [{ file: path, line: 4, column: 2, code: "CS0246", message: "MissingFixtureType" }]);
  assert.deepEqual(failed.targets, [{ path, version }]);
  assert.deepEqual(calls, ["read_console", "refresh_unity", "read_console"]);

  refreshAt = 0;
  addCurrent = false;
  assert.equal((await observeBoundUnityMcpDiagnostics(input)).status, "unavailable");

  compilerProbeEnabled = true;
  assert.equal((await observeBoundUnityMcpDiagnostics(input)).status, "passed");
  compilerFailed = true;
  assert.equal((await observeBoundUnityMcpDiagnostics(input)).status, "failed");

  autoApproveTools = false;
  calls.length = 0;
  await assert.rejects(observeBoundUnityMcpDiagnostics(input), /MCP_UNITY_CHECK_REQUIRES_APPROVAL/);
  assert.deepEqual(calls, ["read_console"]);
});

test("a bound MCP Editor can verify the exact Shader import without a CLI connector", async () => {
  const workspace = "/tmp/shader-fixture";
  const target = "Assets/Smoke.shader";
  const version = `sha256-${"b".repeat(64)}`;
  const server = { serverUrl: "http://127.0.0.1:8080/mcp", instanceId: "fixture@0000000000000000",
    projectHash: "0000000000000000", editorVersion: "2022.3.62t16" };
  let imports = [{ path: target, completed: true, diagnostics: [] }];
  let autoApproveTools = true;
  let currentVersion = version;
  let reportedDataPath = `${workspace}/Assets`;
  let versionAfterImport = version;
  let dispatches = 0;
  const importProgram = await fs.readFile(new URL("../../src-tauri/Scripts/unity_shader_import.cs", import.meta.url), "utf8");
  const fixture = createTsModuleLoader({
    "../../../src-tauri/Scripts/unity_shader_import.cs?raw": { default: importProgram },
    "../../lib/ipc": { readFileWindow: async (path, root) => {
      assert.equal(path, target);
      assert.equal(root, workspace);
      return { contentVersion: currentVersion };
    } },
    "../../lib/mcpClient": { executeMcpTool: async (_url, tool, args, binding) => {
      assert.equal(binding, server);
      assert.equal(tool, "execute_code");
      assert.equal(args.action, "execute");
      assert.equal(args.safety_checks, true);
      assert.ok(args.code.includes(JSON.stringify(target)));
      assert.ok(args.code.includes(JSON.stringify(`${workspace}/Assets`)));
      assert.ok(args.code.includes(JSON.stringify(server.editorVersion)));
      assert.match(args.code, /ForceSynchronousImport/);
      dispatches++;
      currentVersion = versionAfterImport;
      return JSON.stringify({ success: true, data: { result: { imports, dataPath: reportedDataPath, editorVersion: server.editorVersion } } });
    } },
    "../../lib/workspaceMcp": { normalizeMcpWorkspace: value => value },
    "./executionAuthorization": { authorizeToolForCurrentTurn: async () => ({ allowed: true }) },
    "./executionAuthorizationContext": {
      assertRuntimeV2McpDispatchAllowed,
      authorizationFor: () => ({ toolCatalog: { entries: [{ source: "mcp", serverUrl: server.serverUrl,
        executionName: "execute_code", exposedName: "execute_code" }] },
        capabilityRegistry: { tools: { execute_code: { enabled: true } } }, policy: { disabledRiskLevels: [] } }),
      runtimeV2ToolRiskForCall: () => "external_write",
    },
  });
  const { observeBoundUnityMcpDiagnostics } = fixture("src/store/runtime/executionUnityMcpDiagnostics.ts");
  const input = { workspace, kind: "shader_import", targets: [target], expectedVersions: { [target]: version },
    signal: new AbortController().signal, deadlineAt: Date.now() + 5_000,
    ports: { context: { workspaceMcpSnapshot: { workspace, unityBindings: { [server.serverUrl]: server } } },
      get: () => ({ autoApproveTools, autoApproveToolScopes: ["mcp_action"] }) } };
  const passed = await observeBoundUnityMcpDiagnostics(input);
  assert.equal(passed?.status, "passed");
  assert.equal(passed.editorInstanceId, server.instanceId);
  assert.deepEqual(passed.targets, [{ path: target, version }]);

  imports = [{ path: target, completed: true, diagnostics: [{ line: 12, message: "Invalid pass" }] }];
  const failed = await observeBoundUnityMcpDiagnostics(input);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.diagnostics, [{ file: target, line: 12, column: 0, code: "SHADER_IMPORT", message: "Invalid pass" }]);
  imports = [{ path: "Assets/Other.shader", completed: true, diagnostics: [] }];
  assert.equal((await observeBoundUnityMcpDiagnostics(input)).status, "unavailable");
  imports = [{ path: target, completed: false, diagnostics: [] }];
  assert.equal((await observeBoundUnityMcpDiagnostics(input)).status, "unavailable");
  reportedDataPath = "/tmp/another-project/Assets";
  await assert.rejects(observeBoundUnityMcpDiagnostics(input), /MCP_UNITY_CHECK_EDITOR_MISMATCH/);
  reportedDataPath = `${workspace}/Assets`;
  versionAfterImport = `sha256-${"c".repeat(64)}`;
  await assert.rejects(observeBoundUnityMcpDiagnostics(input), /MCP_UNITY_CHECK_TARGET_CHANGED/);
  currentVersion = `sha256-${"d".repeat(64)}`;
  await assert.rejects(observeBoundUnityMcpDiagnostics(input), /MCP_UNITY_CHECK_TARGET_CHANGED/);
  currentVersion = version;
  autoApproveTools = false;
  await assert.rejects(observeBoundUnityMcpDiagnostics(input), /MCP_UNITY_CHECK_REQUIRES_APPROVAL/);
  assert.equal(dispatches, 6);
});

test("run_isolated_test syntax preflight denials use isolated hints, avoid not_authorized, and stay out of deniedIsolatedProbes", async () => {
  const ipc = load("src/lib/ipc.ts");
  const { isDeniedIsolatedProbe, isUnexecutedIsolatedProbe } = load("src/lib/runtime/validationAttempt.ts");
  const { bindIsolatedTestRequest } = load("src/lib/runtime/isolatedTest.ts");
  const originalPreflight = ipc.isolatedTestPreflight;
  try {
    const command = "cd sub && python3 test.py";
    ipc.isolatedTestPreflight = async () => ({
      command, decision: "deny", segmentDecisions: [],
      matchedRule: "trusted_execution::WorkingDirectoryChange", riskLevel: "critical",
      reviewReason: "working-directory changes are not permitted inside a trusted command",
    });
    const live = createRuntimeV2LiveExecutionState();
    const args = { command, description: "Run check", files: [{ path: "test.py", content: "assert True" }] };
    const toolCommand = { run, kind: "execute_tool", phase: "acting", idempotencyKey: "iso-cd",
      payload: { toolCallId: "iso-cd", toolName: "run_isolated_test", arguments: args } };
    const runtime = load("src/lib/runtime/index.ts");
    const turn = {
      workspaceKey: "/tmp/iso-outcome",
      sessionKey: run.sessionKey,
      sessionEpoch: run.sessionEpoch,
      turnId: run.turnId,
      clientSubmissionId: "sub-iso",
    };
    let state = runtime.transition(null, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: 0,
      eventId: "iso-evt-0",
      at: 1,
      type: "turn.admitted",
      turn,
      strategy: "execute",
      objective: "Run check",
      constraints: [],
      acceptanceCriteria: [],
    });
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: 1,
      eventId: "iso-evt-1",
      at: 2,
      type: "run.started",
      run,
      phase: "acting",
    });
    const checkpoint = runtime.createRuntimeV2Checkpoint({
      aggregate: state,
      revision: state.nextSequence,
      updatedAt: state.updatedAt,
    });
    assert.ok(bindIsolatedTestRequest(state, args));
    const ports = { context: { turnId: "turn", runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, phaseLanguage: "en", runtimeRunIntent: "execute" },
      live, get: () => ({
        runtimeV2Checkpoints: { turn: checkpoint },
        currentTurnExecutionConsent: { turnId: "turn", granted: true },
        autoApproveTools: true, autoApproveToolScopes: ["shell"],
      }),
      now: () => 1, nextId: scope => scope, logStoreEvent() {} };
    const receipt = await createRuntimeV2ToolPort(ports).execute({ command: toolCommand, signal: new AbortController().signal });
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.failureKind, "protocol_invalid");
    assert.equal(receipt.failureReasonCode, "shell_working_directory_change");
    assert.match(receipt.modelContent, /no cwd parameter/i);
    assert.doesNotMatch(receipt.modelContent, /run_command cwd field/i);
    assert.equal(isDeniedIsolatedProbe(receipt), false);
    assert.equal(isUnexecutedIsolatedProbe(receipt), true);

    ipc.isolatedTestPreflight = async () => {
      throw new Error("TRUSTED_EXECUTION_REJECTED: Use one shell line per call. Only quoted arguments may contain line breaks.");
    };
    const multiArgs = { ...args, command: "python3 - <<'EOF'\nassert True\nEOF" };
    const multiCommand = { run, kind: "execute_tool", phase: "acting", idempotencyKey: "iso-ml",
      payload: { toolCallId: "iso-ml", toolName: "run_isolated_test", arguments: multiArgs } };
    const multiReceipt = await createRuntimeV2ToolPort(ports).execute({ command: multiCommand, signal: new AbortController().signal });
    assert.equal(multiReceipt.status, "blocked");
    assert.equal(multiReceipt.failureKind, "protocol_invalid");
    assert.equal(multiReceipt.failureReasonCode, "shell_multiline_command");
    assert.match(multiReceipt.modelContent, /single shell line.*files/i);
    assert.equal(isDeniedIsolatedProbe(multiReceipt), false);

    ipc.isolatedTestPreflight = async () => ({
      command: "cat ../../outside", decision: "deny", segmentDecisions: [],
      matchedRule: "trusted_execution::WorkspacePathEscape", riskLevel: "critical",
      reviewReason: "shell path must remain within the canonical workspace",
    });
    const escapeArgs = { ...args, command: "cat ../../outside" };
    const escapeCommand = { run, kind: "execute_tool", phase: "acting", idempotencyKey: "iso-esc",
      payload: { toolCallId: "iso-esc", toolName: "run_isolated_test", arguments: escapeArgs } };
    const escapeReceipt = await createRuntimeV2ToolPort(ports).execute({ command: escapeCommand, signal: new AbortController().signal });
    assert.equal(escapeReceipt.status, "blocked");
    assert.equal(escapeReceipt.failureKind, "not_authorized");
    assert.equal(escapeReceipt.failureReasonCode, "shell_workspace_path_escape");
    assert.doesNotMatch(escapeReceipt.modelContent, /Use run_isolated_test/i);
    assert.equal(isDeniedIsolatedProbe(escapeReceipt), true);
  } finally {
    ipc.isolatedTestPreflight = originalPreflight;
  }
});

test("runCommandToolTimeoutMs honors explicit timeout_ms up to 600s and keeps default undefined", () => {
  const { runCommandToolTimeoutMs, runtimeV2StructuredToolOutcome } = load("src/store/runtime/executionToolOutcome.ts");
  assert.equal(runCommandToolTimeoutMs("read_file", { timeout_ms: 500000 }), undefined);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "echo hi" }), undefined);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "echo hi", timeout_ms: 0 }), undefined);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "echo hi", timeout_ms: 500 }), 1_000);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "echo hi", timeout_ms: 480_000 }), 480_000);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "echo hi", timeout_ms: 999_999 }), 600_000);
  assert.equal(runCommandToolTimeoutMs("run_command", { command: "Unity -batchmode -projectPath . -runTests -testPlatform PlayMode -testResults out.xml", timeout_ms: 5000 }), 300_000);

  // Structured outcomes for background run_command and wait_command_job snapshots.
  const baseSnap = {
    jobId: "job-1", command: "uv run dl.py", status: "running", wakeReason: "started",
    exitCode: null, success: null, pid: 123, elapsedMs: 5000, idleMs: 0,
    stdoutDelta: "", stderrDelta: "", stdoutTail: "", stderrTail: "",
    totalOutputBytes: 0, bytesDelta: 0, truncated: false,
  };
  assert.deepEqual(runtimeV2StructuredToolOutcome("run_command", baseSnap, { background: true }), { status: "succeeded" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", baseSnap, { job_id: "job-1" }), { status: "succeeded" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", { ...baseSnap, status: "exited", wakeReason: "exited", exitCode: 0, success: true }, { job_id: "job-1" }), { status: "succeeded" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", { ...baseSnap, status: "exited", wakeReason: "exited", exitCode: 2, success: false }, { job_id: "job-1" }), { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", { ...baseSnap, status: "canceled", wakeReason: "canceled" }, { job_id: "job-1", action: "cancel" }), { status: "succeeded" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", { ...baseSnap, status: "canceled", wakeReason: "canceled" }, { job_id: "job-1", action: "wait" }), { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_canceled" });
  assert.deepEqual(runtimeV2StructuredToolOutcome("wait_command_job", { ...baseSnap, status: "expired", wakeReason: "expired" }, { job_id: "job-1" }), { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_timed_out" });
});

test("run_command trusted_execution preflight denials and spawn-time rejections classify as protocol_invalid with trusted_execution_rejected", async () => {
  const ipc = load("src/lib/ipc.ts");
  const originalPreflight = ipc.shellPermissionPreflight;
  const originalExecute = executor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const ports = {
    context: { turnId: "turn", runWorkspace: "/tmp/outcome", runSessionKey: "session", phaseLanguage: "en", runtimeRunIntent: "execute" },
    live: createRuntimeV2LiveExecutionState(),
    get: () => ({ currentTurnExecutionConsent: { turnId: "turn", granted: true } }),
    now: () => 1, nextId: scope => scope, logStoreEvent() {},
  };
  try {
    ipc.shellPermissionPreflight = async (command) => ({
      command, decision: "deny", segmentDecisions: [],
      matchedRule: "trusted_execution::CommandSubstitution", riskLevel: "critical",
      reviewReason: "command substitution is not permitted",
    });
    const subCommand = {
      run, kind: "execute_tool", phase: "validating", idempotencyKey: "cmd-sub",
      payload: { toolCallId: "cmd-sub", toolName: "run_command", arguments: { command: "TMPD=$(mktemp -d)" } },
    };
    const subReceipt = await createRuntimeV2ToolPort(ports).execute({ command: subCommand, signal: new AbortController().signal });
    assert.equal(subReceipt.status, "blocked");
    assert.equal(subReceipt.failureKind, "protocol_invalid");
    assert.equal(subReceipt.failureReasonCode, "trusted_execution_rejected");
    assert.deepEqual(subReceipt.evidence, []);

    authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true });
    executor.executeTool = async () => {
      throw new Error("TRUSTED_EXECUTION_REJECTED: path escapes canonical workspace: /Users/example/python3.13");
    };
    const spawnCommand = {
      run, kind: "execute_tool", phase: "validating", idempotencyKey: "cmd-spawn-escape",
      payload: { toolCallId: "cmd-spawn-escape", toolName: "run_command", arguments: { command: ".venv/bin/python -V" } },
    };
    const spawnReceipt = await createRuntimeV2ToolPort(ports).execute({ command: spawnCommand, signal: new AbortController().signal });
    assert.equal(spawnReceipt.status, "blocked");
    assert.equal(spawnReceipt.failureKind, "protocol_invalid");
    assert.equal(spawnReceipt.failureReasonCode, "trusted_execution_rejected");
    assert.match(spawnReceipt.modelContent, /TOOL_NOT_EXECUTED: TRUSTED_EXECUTION_REJECTED/);
    assert.deepEqual(spawnReceipt.evidence, []);
  } finally {
    ipc.shellPermissionPreflight = originalPreflight;
    executor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});
