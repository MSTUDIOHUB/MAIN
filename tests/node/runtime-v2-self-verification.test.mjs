import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const PNG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l44AAAAASUVORK5CYII=";
const PNG_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeLoader({ preflight, invokeImpl } = {}) {
  const calls = { preflight: [], invoke: [] };
  const load = createTsModuleLoader({
    "../../lib/ipc": {
      shellPermissionPreflight: async (command, workspace, options) => {
        calls.preflight.push({ command, workspace, options });
        return preflight
          ? preflight(command, workspace, options)
          : { command, decision: "allow", riskLevel: "low", segmentDecisions: [] };
      },
      readWorkspaceImage: async (path, workspace) => {
        calls.invoke.push({ name: "read_workspace_image", path, workspace });
        if (invokeImpl) return invokeImpl("read_workspace_image", { path, workspace });
        return PNG_A;
      },
    },
    "@tauri-apps/api/core": {
      invoke: async (name, args) => {
        calls.invoke.push({ name, args });
        if (invokeImpl) return invokeImpl(name, args);
        if (name === "read_workspace_image") return PNG_A;
        return { ok: true };
      },
    },
  });
  return { load, calls };
}

test("browser_evaluate with start_command goes through shell preflight, dual-scope auto-review, disclosure, and forwards approval", async () => {
  const { load, calls } = makeLoader({
    preflight: (command) => ({
      command,
      decision: "ask",
      riskLevel: "medium",
      segmentDecisions: [{ command, decision: "ask", riskLevel: "medium" }],
    }),
  });
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { authorizeToolForCurrentTurn } = load("src/store/runtimeV2/executionAuthorization.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { derivePendingReviewArgumentDisclosure } = load("src/lib/pendingToolReview.ts");
  const { getShellPermissionCommandForTool } = load("src/lib/shellAutoApproval.ts");
  const { executeTool } = load("src/lib/toolExecutor.ts");
  const { browserEvaluateToolTimeoutMs } = load("src/store/runtimeV2/executionToolOutcome.ts");

  const args = {
    url: "http://127.0.0.1:4173/",
    start_command: "pnpm preview --port 4173",
    start_cwd: "apps/web",
    ready_timeout_ms: 15000,
    timeout_ms: 25000,
  };
  assert.equal(getShellPermissionCommandForTool("browser_evaluate", { url: args.url }), null);
  assert.equal(getShellPermissionCommandForTool("browser_evaluate", args), "pnpm preview --port 4173");
  assert.equal(browserEvaluateToolTimeoutMs("browser_evaluate", args), 55000);
  assert.equal(browserEvaluateToolTimeoutMs("browser_evaluate", { url: args.url }), undefined);

  const disclosure = derivePendingReviewArgumentDisclosure("browser_evaluate", args);
  assert.equal(disclosure?.argumentName, "start_command");
  assert.match(disclosure?.detail || "", /pnpm preview --port 4173/);
  assert.match(disclosure?.detail || "", /apps\/web/);

  const sessionKey = "self-verify-auth";
  const turn = { workspaceKey: "/repo", sessionKey, sessionEpoch: "epoch", clientSubmissionId: "s1", turnId: "turn" };
  const run = { sessionKey, sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn, strategy: "execute", objective: "Verify UI", acceptanceCriteria: [], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "validating",
  });
  const state = {
    currentWorkspace: "/repo",
    config: {},
    currentTurnExecutionConsent: { turnId: "turn", granted: true },
    autoApproveTools: true,
    autoApproveToolScopes: ["browser_control"], // Missing shell scope!
    runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate, revision: 2, updatedAt: 2 }) },
  };
  const ports = {
    get: () => state,
    live: createRuntimeV2LiveExecutionState(),
    context: { turnId: "turn", runWorkspace: "/repo", runSessionKey: sessionKey, runtimeRunIntent: "execute", phaseLanguage: "en" },
    logStoreEvent: () => {},
  };
  const scoped = { command: { run, kind: "execute_validation", phase: "validating", idempotencyKey: "v1", payload: {} }, target: args.url };

  const onlyBrowser = await authorizeToolForCurrentTurn(ports, "browser_evaluate", args, scoped);
  assert.equal(onlyBrowser.allowed, false);
  assert.equal(onlyBrowser.approvalRequired, true);
  assert.deepEqual(calls.preflight[0].options, { cwd: "apps/web" });

  state.autoApproveToolScopes = ["shell"]; // Missing browser_control scope!
  const onlyShell = await authorizeToolForCurrentTurn(ports, "browser_evaluate", args, scoped);
  assert.equal(onlyShell.allowed, false);
  assert.equal(onlyShell.approvalRequired, true);

  // A persistent server is permitted only via the managed browser surface.
  state.autoApproveToolScopes = ["shell", "browser_control"];
  const frontend = { url: "http://localhost:1420/", start_cwd: "apps/desktop", start_command: "pnpm run dev" };
  const managed = await authorizeToolForCurrentTurn(ports, "browser_evaluate", frontend, { ...scoped, target: frontend.url });
  assert.equal(managed.allowed, true);
  assert.deepEqual(calls.preflight.at(-1).options, { cwd: frontend.start_cwd });
  await executeTool("browser_evaluate", frontend, "/repo", sessionKey, { shellPermissionApproval: managed.shellPermissionApproval });
  const forwarded = calls.invoke.at(-1);
  assert.equal(forwarded.name, "browser_evaluate");
  assert.equal(forwarded.args.startCommand, frontend.start_command);
  assert.equal(forwarded.args.startCwd, frontend.start_cwd);
  assert.equal(forwarded.args.url, frontend.url);

  // Plain browser_evaluate without start_command skips shell preflight.
  const preflightCount = calls.preflight.length;
  state.autoApproveToolScopes = ["browser_control"];
  const plain = await authorizeToolForCurrentTurn(ports, "browser_evaluate", { url: args.url }, scoped);
  assert.equal(plain.allowed, true);
  assert.equal(calls.preflight.length, preflightCount);

  const approval = { requestDigest: "digest-1", command: args.start_command, scope: "once" };
  await executeTool("browser_evaluate", args, "/repo", sessionKey, { shellPermissionApproval: approval });
  const ipcCall = calls.invoke.at(-1);
  assert.equal(ipcCall?.args.startCommand, args.start_command);
  assert.equal(ipcCall?.args.startCwd, "apps/web");
  assert.equal(ipcCall?.args.readyTimeoutMs, 15000);
  assert.deepEqual(ipcCall?.args.permissionApproval, approval);
});

test("a refused launcher and fresh frontend manifest supply one Vite hint without assuming a port or native coverage", () => {
  const { load } = makeLoader();
  const { runtimeV2SelfVerificationGuidance: guidance } = load("src/store/runtimeV2/executionVerificationGuidance.ts");
  const { ensureVersionedReadFileResultForModel: format } = load("src/lib/readFileWindow.ts");
  const run = { sessionKey: "s", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  const events = [];
  const emit = (type, fields) => events.push({ type, run, sequence: events.length, ...fields });
  const aggregate = { strategy: "execute", turn: { ...run, workspaceKey: "/repo" }, events, run: { identity: run } };
  const hint = (overrides = {}) => guidance({ aggregate: structuredClone(aggregate), requestMode: "execute", managedBrowserAvailable: true,
    toolNames: new Set(["tool_search", "run_command"]), obstacle: null, canReportValidation: false, ...overrides });
  const read = (path, body) => {
    const version = "sha256-" + "a".repeat(64);
    const idempotencyKey = "read-" + events.length;
    emit("command.scheduled", { command: { idempotencyKey, kind: "execute_tool", run,
      payload: { toolName: "read_file", toolCallId: idempotencyKey, arguments: { path } } } });
    emit("tool.completed", { idempotencyKey, status: "succeeded", presentation: { toolName: "read_file", target: path },
      evidence: [{ kind: "source", target: path, version }],
      modelContent: format(path, JSON.stringify({ scripts: { dev: body } }), version) });
  };
  emit("provider.responded", { result: { toolCalls: [] } });
  emit("command.scheduled", { command: { idempotencyKey: "launch", kind: "execute_tool", run, payload: {
    toolName: "run_command", arguments: { command: "pnpm dev", background: true } } } });
  emit("tool.completed", { idempotencyKey: "launch", status: "blocked", failureReasonCode: "shell_requires_managed_service", evidence: [] });
  assert.equal(hint(), "");
  emit("provider.responded", { result: { toolCalls: [] } });
  read("package.json", "pnpm --filter @example/desktop tauri dev");
  read("unsafe/package.json", "vite && tool publish");
  read("/outside/package.json", "vite");
  assert.equal(hint(), "");
  read("ui/client/package.json", "vite");
  assert.match(hint(), /Vite.*browser_evaluate.*"start_cwd":"ui\/client".*"start_command":"pnpm run dev".*原生窗口/);
  assert.doesNotMatch(hint(), /publish|tauri dev|1420|5173/);
  assert.equal(hint({ managedBrowserAvailable: false }), "");
  assert.equal(hint({ requestMode: "conclude" }), "");
  assert.equal(hint({ toolNames: new Set(["run_command"]) }), "");
  const lastRead = events.at(-1);
  lastRead.evidence[0].version = "sha256-" + "b".repeat(64);
  assert.equal(hint(), "");
  lastRead.evidence[0].version = "sha256-" + "a".repeat(64);
  emit("provider.responded", { result: { toolCalls: [] } });
  read("unrelated/package.json", "tauri dev");
  assert.equal(hint(), "");
  read("ui/other/package.json", "vite");
  assert.equal(hint(), "");
});

test("validation screenshots reach the next provider request (including alongside Unity Game View) and stay out of checkpoints", async () => {
  const workspace = "/tmp/self-verify-visual";
  const { load } = makeLoader({
    invokeImpl: async (name, args) => {
      if (name === "read_workspace_image") {
        assert.equal(args.workspace, workspace);
        return PNG_B;
      }
      if (name === "browser_evaluate") {
        return {
          ok: true,
          status: 200,
          screenshotPath: ".MAIN/browser-validation/browser-123-45.png",
          actions: [{ id: "action-1", kind: "click", target: "#go", ok: true, stateChanged: true, effectStateChanged: true }],
          assertions: [{ kind: "text", target: "Done", passed: true, beforePassed: false, changedAfterAction: true, causallyLinked: true }],
          pageErrors: [],
          consoleErrors: [],
        };
      }
      return { ok: true };
    },
  });
  const runtime = load("src/lib/runtime-v2/index.ts");
  const live = load("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const { captureRuntimeV2ValidationVisual, runtimeV2ValidationVisualMessage } = load("src/store/runtimeV2/executionValidationVisual.ts");
  const { requestRuntimeV2ProviderOnce } = load("src/store/runtimeV2/executionProviderRequest.ts");
  const streaming = load("src/lib/streaming.ts");
  const lanes = load("src/lib/modelLaneCoordinator.ts");

  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let checkpoint = null;
  let serial = 0;
  const trace = [];
  const ports = {
    context: {
      turnId: "t", runWorkspace: workspace, runSessionKey: "s", phaseLanguage: "en", runtimeRunIntent: "execute",
      runtimeContextBudget: { contextLimit: 16000, inputBudget: 14000, outputBudget: 2000 },
    },
    get: () => ({
      runtimeV2Checkpoints: checkpoint ? { t: checkpoint } : {},
      config: { activeProfile: "local", local: { provider: "omlx", endpoint: "http://fixture.invalid", model: "fixture", contextLimit: 16000 } },
    }),
    live, now: Date.now, nextId: (scope) => `${scope}-${++serial}`,
    logStoreEvent: (name, payload) => trace.push({ name, payload }),
  };

  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn: { workspaceKey: workspace, sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "sub", turnId: "t" },
    strategy: "execute", objective: "Check layout", acceptanceCriteria: [], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "validating",
  });
  const evalCommand = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "eval-1", payload: { toolName: "browser_evaluate", arguments: { url: "http://127.0.0.1:4173" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 2, eventId: "sched-eval", at: 3, run, command: evalCommand,
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "validation.completed", sequence: 3, eventId: "done-eval", at: 4, run, idempotencyKey: "eval-1",
    passed: true, evidence: [{ id: "e1", kind: "validation", target: "browser", version: "v1" }],
  });
  const gameCommand = { run, kind: "execute_tool", phase: "validating", idempotencyKey: "gv-1", payload: { toolName: "capture_unity_game_view", arguments: {} } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 4, eventId: "sched-gv", at: 5, run, command: gameCommand,
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "tool.completed", sequence: 5, eventId: "done-gv", at: 6, run, idempotencyKey: "gv-1",
    status: "succeeded", effectKind: "observation", evidence: [{ id: "e2", kind: "tool", target: "game_view", version: "v1" }],
  });
  checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: 6, updatedAt: 6 });

  // Disallow arbitrary paths outside .MAIN/(browser|desktop)-validation/.
  const rejectedPath = await captureRuntimeV2ValidationVisual(
    ports, evalCommand, "browser_evaluate", { screenshotPath: "src/secret.png" }, new AbortController().signal,
  );
  assert.equal(rejectedPath, false);
  assert.equal(live.validationVisualCapture, undefined);

  // Allow valid screenshot under .MAIN/browser-validation/.
  const ok = await captureRuntimeV2ValidationVisual(
    ports, evalCommand, "browser_evaluate", { screenshotPath: ".MAIN/browser-validation/browser-123-45.png" }, new AbortController().signal,
  );
  assert.equal(ok, true);
  // Also attach a concurrent Unity Game View capture to verify 2-image merging in one message.
  live.unityGameViewCapture = { command: gameCommand, imageDataUrl: PNG_A };

  const requests = [];
  lanes.acquireModelLane = async () => ({ markFirstToken() {}, reportFailure() {}, release() {} });
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, _tools, _maxTokens, options) => {
    requests.push({ messages, binding: options.visualTransportBinding });
    const imgs = messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p.type === "image_url");
    return {
      content: "Layout looks aligned.",
      semanticContent: "Layout looks aligned.",
      toolCalls: [],
      finishReason: "stop",
      usage: null,
      visualTransportReceipt: {
        ...options.visualTransportBinding,
        requestAccepted: true,
        logicalImageParts: imgs.length,
        serializedImageParts: imgs.length,
      },
    };
  };

  const providerCommand = { run, kind: "request_model", phase: "validating", idempotencyKey: "req-1", payload: { mode: "validate" } };
  await requestRuntimeV2ProviderOnce({ live, ports, command: providerCommand, tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
  const sentImages = requests[0].messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p.type === "image_url");
  assert.equal(sentImages.length, 2);
  assert.equal(requests[0].binding?.expectedImageParts, 2);
  assert.ok(live.validationVisualCapture.sent === true);
  assert.ok(live.unityGameViewCapture.sent === true);
  assert.ok(trace.some((entry) => entry.name === "runtime_v2_validation_visual_transport" && entry.payload.serializedImageParts === 2));
  assert.doesNotMatch(JSON.stringify(checkpoint), /data:image/);
  assert.doesNotMatch(JSON.stringify(live.messages), /data:image/);
  assert.doesNotMatch(JSON.stringify(trace), /data:image/);

  // After delivery + subsequent validation, capture is invalidated.
  const laterAggregate = { ...aggregate, events: [...aggregate.events, { type: "validation.completed", sequence: 10 }] };
  assert.equal(runtimeV2ValidationVisualMessage(laterAggregate, run, live.validationVisualCapture), undefined);

  // Provider rejecting image_url triggers graceful fallback without image and injects visual-fallback instruction.
  live.validationVisualCapture = { command: evalCommand, sourceTool: "browser_evaluate", screenshotPath: ".MAIN/browser-validation/browser-123-45.png", imageDataUrl: PNG_B };
  live.unityGameViewCapture = undefined;
  const origStream = streaming.streamChatCompletion;
  streaming.streamChatCompletion = async (messages, ...rest) => {
    if (JSON.stringify(messages).includes("data:image")) throw new Error("image_url is not supported");
    return origStream(messages, ...rest);
  };
  await requestRuntimeV2ProviderOnce({ live, ports, command: providerCommand, tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
  assert.equal(live.validationVisualImageRejected, true);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /data:image/);
  assert.match(JSON.stringify(requests.at(-1).messages), /rejected screenshot images/);
  assert.ok(trace.some((entry) => entry.name === "runtime_v2_validation_visual_transport" && entry.payload.omissionReason === "provider_unsupported"));
});

test("obstacles return not_executed, settle direct Execute cleanly as partial, and stay cleared after a pass", () => {
  const { load } = makeLoader();
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { runtimeV2StructuredToolOutcome } = load("src/store/runtimeV2/executionToolOutcome.ts");
  const { isRuntimeV2UnexecutedToolReceipt } = load("src/lib/runtime-v2/toolReceipt.ts");
  const { runtimeV2VerificationObstacleHandoffReady, latestRuntimeV2VerificationObstacle } = load("src/store/runtimeV2/executionVerificationGuidance.ts");
  const { runtimeV2ExecuteTerminalDecision, runtimeV2ValidationRecoveryDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const { isRuntimeV2ValidationPassed } = load("src/store/runtimeV2/executionEvidence.ts");
  const { deriveRuntimeV2ValidationBoundary, resolveRuntimeV2DirectExecuteValidationAuthority } = load("src/lib/runtime-v2/validationReceipt.ts");

  const cases = [
    ["browser_evaluate", { ok: false, navigationCompleted: false, failureType: "browser_service_start_failed" }, "browser_service_start_failed"],
    ["computer_use", { ok: false, failureType: "permission_required", actions: [] }, "desktop_permission_denied"],
    ["computer_use", { ok: false, failureType: "automation_unavailable", actions: [] }, "desktop_unsupported_platform"],
    ["computer_use", { ok: false, failureType: "app_not_running", actions: [] }, "desktop_app_not_running"],
    ["computer_use", { ok: false, failureType: "desktop_launch_failed", actions: [] }, "desktop_launch_failed"],
  ];
  for (const [tool, output, expectedCode] of cases) {
    const outcome = runtimeV2StructuredToolOutcome(tool, output, {});
    assert.deepEqual(outcome, { status: "failed", failureKind: "not_executed", failureReasonCode: expectedCode });
    assert.equal(isRuntimeV2UnexecutedToolReceipt({ type: "tool.completed", failureReasonCode: expectedCode }), true);
    assert.equal(isRuntimeV2ValidationPassed(tool, output), false);
  }

  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn: { workspaceKey: "/repo", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "sub", turnId: "t" },
    strategy: "execute", objective: "Fix button", acceptanceCriteria: ["Fix button and verify"], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "validating",
  });
  const editCmd = { run, kind: "execute_tool", phase: "validating", idempotencyKey: "edit-1", payload: { toolName: "replace_in_file", arguments: { path: "src/App.tsx" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 2, eventId: "sched-edit", at: 3, run, command: editCmd,
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "tool.completed", sequence: 3, eventId: "edit", at: 4, run, idempotencyKey: "edit-1",
    status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "m1", kind: "mutation", target: "src/App.tsx", previousVersion: `sha256-${"0".repeat(64)}`, version: `sha256-${"a".repeat(64)}` }],
  });
  const evalCmd = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "v-1", payload: { toolName: "browser_evaluate", arguments: { url: "http://127.0.0.1:4173" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 4, eventId: "sched-v1", at: 5, run, command: evalCmd,
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "validation.completed", sequence: 5, eventId: "done-v1", at: 6, run, idempotencyKey: "v-1",
    passed: false, failureKind: "not_executed", failureReasonCode: "browser_service_start_failed", evidence: [],
  });
  assert.equal(runtimeV2VerificationObstacleHandoffReady(aggregate)?.code, "browser_service_start_failed");

  const reqCmd = { run, kind: "request_model", phase: "validating", idempotencyKey: "req-1", payload: { mode: "validate" } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 6, eventId: "sched-req", at: 7, run, command: reqCmd,
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "provider.responded", sequence: 7, eventId: "resp-1", at: 8, run, idempotencyKey: "req-1",
    result: {
      visibleText: "Code updated. Live server failed to start; run pnpm dev and check the menu locally.",
      toolCalls: [],
      diagnostics: [],
    },
  });
  assert.equal(
    runtimeV2ValidationRecoveryDecision({ aggregate, language: "en", hasProjectValidation: true }),
    null,
  );
  const recovery = runtimeV2ValidationRecoveryDecision({ aggregate, language: "en", hasProjectValidation: false });
  assert.equal(recovery?.resultKind, "partial");
  assert.match(recovery?.resultReason || "", /browser_service_start_failed/);
  assert.match(recovery?.finalMarkdown || "", /run pnpm dev/);

  // Even when a static run_command validation passes, an unresolved live-verification
  // obstacle downgrades the terminal verdict from success to partial.
  const appVersion = `sha256-${"a".repeat(64)}`;
  const staticAuthority = resolveRuntimeV2DirectExecuteValidationAuthority({
    aggregate,
    turnId: run.turnId,
    objective: aggregate.objective,
    validationId: "static-1",
  });
  const staticBoundary = deriveRuntimeV2ValidationBoundary(aggregate, ["src/App.tsx"]);
  let withStaticPass = runtime.transition(
    runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "command.scheduled", sequence: 8, eventId: "sched-static", at: 9, run,
      command: {
        run, kind: "execute_validation", phase: "validating", idempotencyKey: "static-1",
        payload: { toolName: "run_command", arguments: { command: "npm run lint" }, validationAuthority: staticAuthority },
      },
    }),
    {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "validation.completed", sequence: 9, eventId: "done-static", at: 10, run, idempotencyKey: "static-1",
      passed: true,
      authority: staticAuthority,
      ...staticBoundary,
      presentation: { toolName: "run_command", target: "npm run lint", status: "done", summary: "ok" },
      evidence: [{ id: "e-static", kind: "validation", target: "npm run lint", version: `sha256-${"b".repeat(64)}` }],
    },
  );
  withStaticPass = runtime.transition(
    runtime.transition(withStaticPass, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "command.scheduled", sequence: 10, eventId: "sched-req-2", at: 11, run,
      command: { run, kind: "request_model", phase: "validating", idempotencyKey: "req-2", payload: { mode: "validate" } },
    }),
    {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "provider.responded", sequence: 11, eventId: "resp-2", at: 12, run, idempotencyKey: "req-2",
      result: {
        visibleText: "Lint passed, but live server failed to start; run pnpm dev locally to verify UI.",
        toolCalls: [],
        diagnostics: [],
      },
    },
  );
  const downgraded = runtimeV2ExecuteTerminalDecision({
    aggregate: withStaticPass,
    signal: new AbortController().signal,
    language: "en",
  });
  assert.equal(downgraded?.resultKind, "partial");
  assert.match(downgraded?.resultReason || "", /browser_service_start_failed/);

  // A subsequent passing check on the same surface clears the obstacle.
  const passCmd = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "v-2", payload: { toolName: "browser_evaluate", arguments: { url: "http://127.0.0.1:4173" } } };
  const afterPass = runtime.transition(
    runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "command.scheduled", sequence: 8, eventId: "sched-v2", at: 9, run, command: passCmd,
    }),
    {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "validation.completed", sequence: 9, eventId: "done-v2", at: 10, run, idempotencyKey: "v-2",
      passed: true, evidence: [{ id: "e2", kind: "validation", target: "browser", version: "sha256-b" }],
    },
  );
  assert.equal(latestRuntimeV2VerificationObstacle(afterPass), null);

  // Real code validation failures or non-direct strategies must NOT bypass via obstacle handoff.
  const withCodeFailure = runtime.transition(
    runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "command.scheduled", sequence: 8, eventId: "sched-fail", at: 9, run,
      command: { run, kind: "execute_validation", phase: "validating", idempotencyKey: "cmd-fail", payload: { toolName: "run_command", arguments: { command: "npm test" } } },
    }),
    {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type: "validation.completed", sequence: 9, eventId: "done-fail", at: 10, run, idempotencyKey: "cmd-fail",
      passed: false, failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero", evidence: [],
    },
  );
  assert.equal(runtimeV2VerificationObstacleHandoffReady(withCodeFailure), null);
  assert.equal(runtimeV2VerificationObstacleHandoffReady({ ...aggregate, strategy: "plan" }), null);
});

test("tool_search advertises browser_evaluate without adding it to CORE_DEFAULT_TOOL_NAMES", () => {
  const { load } = makeLoader();
  const runtime = load("src/lib/runtime-v2/index.ts");
  const auth = load("src/store/runtimeV2/executionAuthorizationContext.ts");
  const discovery = load("src/lib/toolSearch.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");

  assert.equal(discovery.CORE_DEFAULT_TOOL_NAMES.has("browser_evaluate"), false);
  assert.equal(discovery.CORE_DEFAULT_TOOL_NAMES.has("computer_use"), false);

  const sessionKey = "self-verify-search-hint";
  const turn = { workspaceKey: "/repo", sessionKey, sessionEpoch: "e", clientSubmissionId: "sub", turnId: "t" };
  const run = { sessionKey, sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn, strategy: "execute", objective: "Fix layout", acceptanceCriteria: [], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "validating",
  });
  const command = { run, kind: "request_model", idempotencyKey: "m", phase: "validating", payload: { mode: "validate" } };
  const ports = {
    get: () => ({ currentWorkspace: "/repo", config: {}, runtimeV2Checkpoints: { t: runtime.createRuntimeV2Checkpoint({ aggregate, revision: 2, updatedAt: 2 }) } }),
    live: createRuntimeV2LiveExecutionState(),
    context: { turnId: "t", runWorkspace: "/repo", runSessionKey: sessionKey, runtimeRunIntent: "execute", phaseLanguage: "en" },
  };
  const defs = auth.providerToolDefinitionsForCommand(ports, command);
  const searchTool = defs.find((tool) => tool.function.name === "tool_search");
  assert.match(searchTool.function.description, /browser_evaluate.*start_command/);
});
