import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const rt = load("src/lib/runtime-v2/index.ts");
const {
  deriveRuntimeV2ExecutionContract,
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  parseRuntimeV2ExecutionContractArguments,
  serializeRuntimeV2ExecutionContractReceipt,
} = load("src/lib/runtime-v2/executionContract.ts");
const {
  deriveRuntimeV2ExecutionContractMutationCoverage,
  runtimeV2ContractValidationAttempts,
} = load("src/lib/runtime-v2/executionContractCoverage.ts");
const { isWorkspaceMutationToolName } = load("src/lib/workspaceMutationTools.ts");

const turn = {
  workspaceKey: "/repo",
  sessionKey: "session-shell",
  sessionEpoch: "epoch-shell",
  turnId: "turn-shell",
  clientSubmissionId: "sub-shell",
};
const run = {
  ...turn,
  runId: "run-shell",
  attemptId: "attempt-shell",
  parentRunId: null,
};

const h1 = `sha256-${"1".repeat(64)}`;
const h2 = `sha256-${"2".repeat(64)}`;
const h3 = `sha256-${"3".repeat(64)}`;

function createLedger() {
  let state = null;
  let seq = 0;
  const apply = (draft) => {
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: seq,
      eventId: `ev-${seq}`,
      at: 1_000 + seq,
      ...draft,
    });
    seq += 1;
    return state;
  };
  const scheduleTool = (id, toolName, args, phase = state.phase) => {
    const command = {
      idempotencyKey: id,
      run,
      kind: "execute_tool",
      phase,
      payload: { toolCallId: id, toolName, arguments: args },
    };
    apply({ type: "command.scheduled", run, command });
    return command;
  };
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Add package dependency and update config",
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "observing" });
  return {
    get state() { return state; },
    apply,
    scheduleTool,
  };
}

function recordContract(ledger, id, changes, sourceEvidenceIds, revision = 1) {
  const args = {
    summary: "Update manifest and files",
    root_causes: ["Need dependency update"],
    ...(revision > 1 ? { revision_reason: "Revised scope" } : {}),
    changes: changes.map((c) => ({
      change: c.change ?? c.reason ?? "Update target",
      expected_outcome: c.expected_outcome ?? "Updated",
      ...c,
    })),
    validations: [{ kind: "finite_command", command: "pnpm typecheck", cwd: ".", expected_outcome: "Typecheck passes" }],
  };
  const contract = parseRuntimeV2ExecutionContractArguments(args);
  assert.ok(contract.changes.length > 0, JSON.stringify(contract));
  const receipt = serializeRuntimeV2ExecutionContractReceipt({
    contract,
    revision,
    sourceEvidenceIds,
  });
  const cmd = ledger.scheduleTool(id, RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, args);
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [],
    modelContent: receipt,
    presentation: { toolName: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME, target: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME },
  });
}

test("observeRuntimeV2WorkspaceVersions records changed versions for previously-read unmutated files", async () => {
  const diskVersions = new Map([
    ["packages/video-template/package.json", h2],
    ["src/unchanged.ts", h1],
  ]);
  const loadEffect = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: (ports) => ports.aggregate },
    "./executionPlanAuthorization": {},
    "./executionAuthorizationContext": {
      authorizationFor: () => ({ toolCatalog: { lookup: (name) => ({ status: "resolved", entry: { source: "built_in", executionName: name } }) } }),
      runtimeV2ToolCapabilityRestriction: () => false,
      runtimeV2ToolApprovalCapability: () => false,
    },
    "../../lib/ipc": {
      observeWorktreeVersions: async (_root, paths) => paths.map((p) => [p, diskVersions.get(p) ?? h1]),
    },
  });
  const { observeRuntimeV2WorkspaceVersions } = loadEffect("src/store/runtimeV2/executionEffectEvidence.ts");
  const pkgPath = "packages/video-template/package.json";
  const unchangedPath = "src/unchanged.ts";
  const aggregate = {
    turn: { workspaceKey: "/repo" },
    strategy: "execute",
    events: [
      { type: "command.scheduled", command: { kind: "execute_tool", idempotencyKey: "r1", payload: { toolName: "read_file", toolCallId: "r1", arguments: { path: pkgPath } } } },
      { type: "tool.completed", status: "succeeded", idempotencyKey: "r1", evidence: [{ kind: "source", target: pkgPath, version: h1 }] },
      { type: "command.scheduled", command: { kind: "execute_tool", idempotencyKey: "r2", payload: { toolName: "read_file", toolCallId: "r2", arguments: { path: unchangedPath } } } },
      { type: "tool.completed", status: "succeeded", idempotencyKey: "r2", evidence: [{ kind: "source", target: unchangedPath, version: h1 }] },
    ],
  };
  const ports = {
    aggregate,
    get: () => ({ fullAccess: false, currentWorkspace: "/repo", currentSessionId: 1 }),
    context: { runWorkspace: "/repo", runSessionKey: "/repo:1", runtimeRunIntent: "execute" },
    live: { latestProviderActionWindow: null, mutationSourceCoverageByToolCallId: new Map() },
  };
  const result = await observeRuntimeV2WorkspaceVersions(ports, { run });
  assert.deepEqual(result.changed, [{ target: pkgPath, previousVersion: h1, version: h2 }]);
  assert.deepEqual(result.unchanged, [{ target: unchangedPath, version: h1 }]);
});

test("executionContractCoverage credits verified pre-contract and post-contract run_command disk changes", () => {
  const pkgPath = "packages/video-template/package.json";
  const postPath = "packages/video-template/lock-note.json";
  const ledger = createLedger();

  const readPkg = ledger.scheduleTool("read-pkg", "read_file", { path: pkgPath }, "observing");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readPkg.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-read-pkg", kind: "source", target: pkgPath, version: h1 }],
    presentation: { toolName: "read_file", target: pkgPath },
  });

  // Pre-contract run_command modifies pkgPath (h1 -> h2)
  const cmdPre = ledger.scheduleTool("cmd-pre", "run_command", { command: "pnpm add some-pkg --filter video-template" }, "observing");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmdPre.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [{ target: pkgPath, previousVersion: h1, version: h2 }],
    presentation: { toolName: "run_command", target: "pnpm add some-pkg --filter video-template" },
  });

  recordContract(
    ledger,
    "contract-1",
    [{ operation: "modify", targets: [pkgPath, postPath], reason: "update manifest and generated file" }],
    ["ev-read-pkg"],
  );

  // Pre-contract shell modification satisfies pkgPath while postPath remains pending
  let coverage = deriveRuntimeV2ExecutionContractMutationCoverage(ledger.state);
  assert.deepEqual(coverage.committedTargets, [pkgPath]);
  assert.deepEqual(coverage.pendingTargets, [postPath]);

  // Post-contract run_command modifies postPath (h1 -> h3)
  const cmdPost = ledger.scheduleTool("cmd-post", "run_command", { command: "node scripts/sync-manifest.mjs" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmdPost.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [{ target: postPath, previousVersion: h1, version: h3 }],
    presentation: { toolName: "run_command", target: "node scripts/sync-manifest.mjs" },
  });

  coverage = deriveRuntimeV2ExecutionContractMutationCoverage(ledger.state);
  assert.deepEqual(coverage.committedTargets, [pkgPath, postPath]);
  assert.deepEqual(coverage.pendingTargets, []);
});

test("executionContractCoverage rejects reverted shell changes and drifted reads, and strictly matches create/delete", () => {
  const revertPath = "config/revert.json";
  const driftPath = "config/drift.json";
  const createPath = "config/new.json";
  const deletePath = "config/old.json";
  const ledger = createLedger();

  const readRevert = ledger.scheduleTool("read-r", "read_file", { path: revertPath }, "observing");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readRevert.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-r", kind: "source", target: revertPath, version: h1 }],
    presentation: { toolName: "read_file", target: revertPath },
  });

  recordContract(ledger, "c-1", [
    { operation: "modify", targets: [revertPath, driftPath], reason: "modify" },
    { operation: "create", targets: [createPath], reason: "create" },
    { operation: "delete", targets: [deletePath], reason: "delete" },
  ], ["ev-r"]);

  const cmd1 = ledger.scheduleTool("cmd-1", "run_command", { command: "node gen.mjs" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmd1.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [
      { target: revertPath, previousVersion: h1, version: h2 },
      { target: driftPath, previousVersion: h1, version: h2 },
      { target: createPath, previousVersion: "deleted", version: h2 },
      { target: deletePath, previousVersion: h1, version: "deleted" },
    ],
    presentation: { toolName: "run_command", target: "node gen.mjs" },
  });

  let coverage = deriveRuntimeV2ExecutionContractMutationCoverage(ledger.state);
  assert.deepEqual(coverage.committedTargets, [revertPath, driftPath, createPath, deletePath]);
  assert.deepEqual(coverage.pendingTargets, []);

  // Revert revertPath back to h1 -> no longer committed (net unchanged)
  const cmdRevert = ledger.scheduleTool("cmd-revert", "run_command", { command: "node revert.mjs" });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmdRevert.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [{ target: revertPath, previousVersion: h2, version: h1 }],
    presentation: { toolName: "run_command", target: "node revert.mjs" },
  });

  // External drift observed on driftPath via later read_file -> no longer committed
  const readDrift = ledger.scheduleTool("read-d", "read_file", { path: driftPath });
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readDrift.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-d", kind: "source", target: driftPath, version: h3 }],
    presentation: { toolName: "read_file", target: driftPath },
  });

  coverage = deriveRuntimeV2ExecutionContractMutationCoverage(ledger.state);
  assert.deepEqual(coverage.committedTargets, [createPath, deletePath]);
  assert.deepEqual(coverage.pendingTargets, [revertPath, driftPath]);

  // Operation mismatch: modify (h1 -> h2) does NOT satisfy create, and create (deleted -> h2) does NOT satisfy delete
  const mismatchLedger = createLedger();
  recordContract(mismatchLedger, "c-m", [
    { operation: "create", targets: [driftPath], reason: "create" },
    { operation: "delete", targets: [createPath], reason: "delete" },
  ], []);
  const cmdMismatch = mismatchLedger.scheduleTool("cmd-m", "run_command", { command: "node mismatch.mjs" });
  mismatchLedger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: cmdMismatch.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [
      { target: driftPath, previousVersion: h1, version: h2 },
      { target: createPath, previousVersion: "deleted", version: h2 },
    ],
    presentation: { toolName: "run_command", target: "node mismatch.mjs" },
  });
  const mismatchCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(mismatchLedger.state);
  assert.deepEqual(mismatchCoverage.committedTargets, []);
  assert.deepEqual(mismatchCoverage.pendingTargets, [driftPath, createPath]);
});

test("post-validation shell-observed contract change invalidates stale validation attempts and re-enters validating", () => {
  const ledger = createLedger();
  const targetPath = "packages/video-template/package.json";

  // Read target before recording contract
  const readCmd = ledger.scheduleTool("read-pkg", "read_file", { path: targetPath }, "observing");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: readCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "ev-read-pkg", kind: "source", target: targetPath, version: h1 }],
    presentation: { toolName: "read_file", target: targetPath },
  });

  // Record contract rev 1 requiring modify on targetPath and finite_command validation
  recordContract(ledger, "contract-shell-reval", [
    { operation: "modify", targets: [targetPath], reason: "Update dependency via shell command" },
  ], ["ev-read-pkg"], 1);

  ledger.apply({ type: "phase.changed", run, phase: "acting", reason: "Start work" });

  // Earlier validation passes BEFORE run_command mutates targetPath
  const earlyVal = {
    idempotencyKey: "val-pre-shell",
    run,
    kind: "execute_validation",
    phase: "acting",
    payload: {
      toolCallId: "val-pre-shell",
      toolName: "run_command",
      arguments: { command: "pnpm typecheck", cwd: "." },
    },
  };
  ledger.apply({ type: "command.scheduled", run, command: earlyVal });
  ledger.apply({
    type: "validation.completed",
    run,
    idempotencyKey: earlyVal.idempotencyKey,
    passed: true,
    evidence: [{ id: "ev-val-pre-shell", kind: "validation", target: "pnpm typecheck", version: h3 }],
    presentation: { toolName: "run_command", target: "pnpm typecheck" },
  });

  // run_command updates targetPath on disk AFTER the earlier validation without revising the contract
  const shellCmd = ledger.scheduleTool("cmd-post-val", "run_command", { command: "pnpm add some-pkg" }, "acting");
  ledger.apply({
    type: "tool.completed",
    run,
    idempotencyKey: shellCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "external_operation",
    operationName: "run_command",
    evidence: [],
    observedWorkspaceVersions: [{ target: targetPath, previousVersion: h1, version: h2 }],
    presentation: { toolName: "run_command", target: "pnpm add some-pkg" },
  });

  const contract = deriveRuntimeV2ExecutionContract(ledger.state);
  assert.ok(contract, "active contract should exist");
  const attempts = runtimeV2ContractValidationAttempts(ledger.state, contract);
  assert.equal(attempts.size, 0, "stale pre-command validation must not count after shell-observed contract change");

  const transition = rt.decideRuntimeV2ExecutePhaseTransition(ledger.state, {
    isMutationToolName: isWorkspaceMutationToolName,
  });
  assert.deepEqual(transition, {
    from: "acting",
    to: "validating",
    reason: "contract_validation_pending",
  });
});

test("shell failure hints explain automatic exit codes and effective cwd across card copy and tool feedback", async () => {
  const { describeWorkspaceToolFailure } = load("src/lib/workspaceToolFailure.ts");

  const varEn = describeWorkspaceToolFailure("shell_variable_expansion", "en", "run_command");
  const varZh = describeWorkspaceToolFailure("shell_variable_expansion", "zh", "run_command");
  assert.match(varEn.cardMessage, /automatically captures and returns the exit code/i);
  assert.match(varEn.modelHint, /captures and returns the exit code automatically/i);
  assert.match(varZh.cardMessage, /自动捕获并返回退出码/);

  const escapeEn = describeWorkspaceToolFailure("shell_workspace_path_escape", "en", "run_command");
  const escapeZh = describeWorkspaceToolFailure("shell_workspace_path_escape", "zh", "run_command");
  assert.match(escapeEn.cardMessage, /effective cwd/i);
  assert.match(escapeEn.modelHint, /effective cwd.*workspace root/i);
  assert.match(escapeZh.cardMessage, /生效 cwd/);

  const isolatedEscapeEn = describeWorkspaceToolFailure("shell_workspace_path_escape", "en", "run_isolated_test");
  assert.match(isolatedEscapeEn.modelHint, /staging root/i);
  assert.doesNotMatch(isolatedEscapeEn.modelHint, /effective cwd/i);

  let nextAuthorization = null;
  const loadAuth = createTsModuleLoader({
    "./executionMainReview": { captureMainReviewTarget: async () => undefined },
    "./executionFullAccess": { runtimeV2FullAccess: () => false },
    "./executionAuthorization": { authorizeToolForCurrentTurn: async () => nextAuthorization },
    "./executionEvidence": {
      recordToolResultHistory: () => {},
      toolCompletionFor: (_ports, _cmd, _tool, _args, _target, modelContent, status, failureKind, _a, _b, failureReasonCode) => ({
        status,
        failureKind,
        failureReasonCode,
        modelContent,
      }),
    },
    "./executionToolPermission": { requestRuntimeV2ToolPermission: async () => ({ action: "reject" }) },
    "./executionUnityOfficialMcp": { dismissRuntimeV2UnityOfficialMcpOffer: () => {} },
    "./executionValidationCommand": {
      isTrustedValidationPreflightRejection: () => false,
      TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE: "",
      TRUSTED_VALIDATION_PREFLIGHT_REASON: "trusted_execution_rejected",
    },
  });
  const { resolveRuntimeV2ToolAuthorization } = loadAuth("src/store/runtimeV2/executionExternalLocalRead.ts");

  const runAuth = async (language, toolName, args, matchedRule, reason) => {
    nextAuthorization = {
      allowed: false,
      reason,
      shellPermissionDecision: { command: args.command || "cmd", decision: "deny", matchedRule },
    };
    const result = await resolveRuntimeV2ToolAuthorization({
      ports: {
        context: { phaseLanguage: language, runWorkspace: "/repo" },
        get: () => ({}),
        logStoreEvent: () => {},
      },
      command: { idempotencyKey: "k", kind: "execute_tool", run },
      toolName,
      args,
      target: args.command || "",
      failureContextTarget: args.command || "",
    });
    assert.equal(result.allowed, false);
    return result.completion;
  };

  const varFeedbackEn = await runAuth("en", "run_command", { command: 'ffprobe a.mp4; echo "exit=$?"' }, "trusted_execution::VariableExpansion", "unresolved shell variables are not permitted");
  assert.equal(varFeedbackEn.failureReasonCode, "shell_variable_expansion");
  assert.match(varFeedbackEn.modelContent, /automatically|captures and returns the exit code/i);
  assert.match(varFeedbackEn.modelContent, /unnecessary and disallowed/i);

  const varFeedbackZh = await runAuth("zh", "run_command", { command: 'ffprobe a.mp4; echo "exit=$?"' }, "trusted_execution::VariableExpansion", "unresolved shell variables are not permitted");
  assert.match(varFeedbackZh.modelContent, /自动捕获并返回退出码/);

  const escapeOmittedEn = await runAuth("en", "run_command", { command: "node render.mjs --props ../../artifacts/t.json" }, "trusted_execution::WorkspacePathEscape", "shell path must remain within the canonical workspace");
  assert.equal(escapeOmittedEn.failureReasonCode, "shell_workspace_path_escape");
  assert.match(escapeOmittedEn.modelContent, /workspace-relative/i);
  assert.match(escapeOmittedEn.modelContent, /Effective cwd: "\." \(workspace root; cwd was omitted\)\./);

  const escapeExplicitRootZh = await runAuth("zh", "run_command", { command: "node render.mjs --props ../x", cwd: "." }, "trusted_execution::WorkspacePathEscape", "shell path must remain within the canonical workspace");
  assert.match(escapeExplicitRootZh.modelContent, /当前生效 cwd："\."（工作区根目录）。/);

  const escapeSubdirEn = await runAuth("en", "run_command", { command: "node render.mjs --props ../../../x", cwd: "packages/video-template" }, "trusted_execution::WorkspacePathEscape", "shell path must remain within the canonical workspace");
  assert.match(escapeSubdirEn.modelContent, /Effective cwd: "packages\/video-template"\./);

  const escapeIsolatedEn = await runAuth("en", "run_isolated_test", { command: "cat ../secret" }, "trusted_execution::WorkspacePathEscape", "shell path must remain within the canonical workspace");
  assert.doesNotMatch(escapeIsolatedEn.modelContent, /Effective cwd:/);
});

test("ordinary execute_tool run_command forwards valid relative subdirectory cwd to shellPermissionPreflight", async () => {
  const calls = [];
  const loadAuth = createTsModuleLoader({
    "../../lib/ipc": {
      isolatedTestPreflight: async () => { throw new Error("unexpected isolated preflight"); },
      shellPermissionPreflight: async (...args) => {
        calls.push(args);
        return { command: args[0], decision: "allow", riskLevel: "low", segmentDecisions: [] };
      },
    },
  });
  const { authorizeToolForCurrentTurn } = loadAuth("src/store/runtimeV2/executionAuthorization.ts");
  const { createRuntimeV2LiveExecutionState } = loadAuth("src/store/runtimeV2/executionTypes.ts");
  const live = createRuntimeV2LiveExecutionState();
  const state = {
    config: {},
    currentTurnExecutionConsent: { turnId: "turn-cwd", granted: true },
    autoApproveTools: false,
    autoApproveToolScopes: [],
    approvedShellPermissionRules: [],
    approvedLocalFileReadPaths: [],
    currentWorkspace: "/repo",
    currentSessionId: 1,
    fullAccess: false,
  };
  const ports = {
    live,
    aggregate: {
      turn: { workspaceKey: "/repo", turnId: "turn-cwd", sessionKey: "session-cwd", sessionEpoch: "epoch-shell" },
      strategy: "execute",
      events: [],
    },
    context: {
      turnId: "turn-cwd",
      runWorkspace: "/repo",
      runSessionKey: "session-cwd",
      runtimeRunIntent: "execute",
      fullAccess: false,
      capabilityRestrictions: [],
      approvalRequiredCapabilities: [],
    },
    get: () => state,
  };

  const cases = [
    [{ command: "node render.mjs --props ../../artifacts/t.json", cwd: "packages/video-template", description: "render" }, ["node render.mjs --props ../../artifacts/t.json", "/repo", { cwd: "packages/video-template" }]],
    [{ command: "node render.mjs", description: "render" }, ["node render.mjs", "/repo"]],
    [{ command: "node render.mjs", cwd: ".", description: "render" }, ["node render.mjs", "/repo"]],
    [{ command: "node render.mjs", cwd: "./", description: "render" }, ["node render.mjs", "/repo"]],
    [{ command: "node render.mjs", cwd: "/other/cache", description: "render" }, ["node render.mjs", "/repo"]],
    [{ command: "node render.mjs", cwd: "../outside", description: "render" }, ["node render.mjs", "/repo"]],
  ];
  for (const [args, expected] of cases) {
    calls.length = 0;
    const cmd = { idempotencyKey: "k", kind: "execute_tool", run: { ...run, turnId: "turn-cwd", sessionKey: "session-cwd" }, payload: { toolName: "run_command", arguments: args } };
    const result = await authorizeToolForCurrentTurn(ports, "run_command", args, { command: cmd, target: args.command });
    assert.deepEqual(calls, [expected], `${JSON.stringify(args)} -> ${JSON.stringify(result)}`);
  }
});
