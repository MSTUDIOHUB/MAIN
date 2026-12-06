import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (cache.has(normalizedPath)) return cache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (fsSync.existsSync(candidate) && candidate.endsWith(".ts")) return loadTs(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  cache.set(normalizedPath, module.exports);
  return module.exports;
}

const devServerRuntime = loadTs(path.join(workspaceRoot, "src/lib/devServerRuntime.ts"));
const sanitizer = loadTs(path.join(workspaceRoot, "src/lib/ptyOutputSanitizer.ts"));
const ipc = loadTs(path.join(workspaceRoot, "src/lib/ipc.ts"));
const toolExecutor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
const ptyCommandRuntime = loadTs(path.join(workspaceRoot, "src/lib/ptyCommandRuntime.ts"));
const recoveryTools = loadTs(path.join(workspaceRoot, "src/lib/executeRecoveryTools.ts"));
const planEvidence = loadTs(path.join(workspaceRoot, "src/lib/planEvidence.ts"));
const verificationEvidence = loadTs(path.join(workspaceRoot, "tests/e2e/harness/verificationEvidence.ts"));

test("load_skill returns the immutable admitted body without executing it", async () => {
  const snapshot = Object.freeze({
    entries: Object.freeze([Object.freeze({
      id: "panel:release",
      name: "release-check",
      description: "Check a release.",
      source: "panel",
      content: "SKILL_BODY_NO_EXECUTION",
      entryPath: null,
      basePath: null,
      version: "abc12345",
      allowImplicitInvocation: true,
      supportingFiles: Object.freeze([]),
    })]),
    explicitSkillIds: Object.freeze([]),
    warnings: Object.freeze([]),
    loadedAt: 1,
  });

  const raw = await toolExecutor.executeTool(
    "load_skill",
    { skill_id: "panel:release" },
    "",
    undefined,
    { skillCatalog: snapshot },
  );
  const loaded = JSON.parse(raw);
  assert.equal(loaded.type, "skill.loaded");
  assert.equal(loaded.id, "panel:release");
  assert.equal(loaded.content, "SKILL_BODY_NO_EXECUTION");
  assert.equal(loaded.effect, "instructions_loaded_no_additional_permissions");

  await assert.rejects(
    toolExecutor.executeTool(
      "load_skill",
      { skill_id: "panel:not-admitted" },
      "",
      undefined,
      { skillCatalog: snapshot },
    ),
    /SKILL_NOT_AUTHORIZED/,
  );
});

test("readiness stays sticky for one PTY generation and a healthy existing service reconciles a real port conflict", () => {
  const launch = {
    id: "launch",
    kind: "cmd",
    value: "npm run dev",
    sourceTool: "execute_command",
    observationStatus: "pending",
    foregroundGeneration: 5,
    createdAt: 1,
  };
  const ready = {
    id: "ready",
    kind: "dev_server_url",
    value: "http://localhost:1420/",
    sourceTool: "read_pty_since",
    observationStatus: "ready",
    foregroundGeneration: 5,
    createdAt: 2,
  };
  const incrementalRunning = {
    id: "running",
    kind: "tool",
    value: "terminal",
    sourceTool: "read_pty_since",
    observationStatus: "running",
    foregroundGeneration: 5,
    outputSequence: 240,
    createdAt: 3,
  };
  const sticky = devServerRuntime.resolveDevServerRuntimeState([launch, ready, incrementalRunning]);
  assert.equal(sticky.status, "ready");
  assert.equal(sticky.url, "http://localhost:1420/");
  assert.equal(sticky.nextCapability, "browser");
  assert.equal(sticky.outputSequence, 240);

  const conflict = {
    id: "conflict",
    kind: "cmd",
    value: "npm run dev",
    sourceTool: "execute_command",
    observationStatus: "failed",
    portConflict: true,
    devServerPort: 1420,
    createdAt: 4,
  };
  const conflicted = devServerRuntime.resolveDevServerRuntimeState([conflict]);
  assert.equal(conflicted.status, "failed");
  assert.equal(conflicted.portConflict, true);
  assert.equal(conflicted.nextCapability, "reconcile");

  const healthyProbe = {
    id: "probe",
    kind: "cmd",
    value: "curl -fsS http://localhost:1420/",
    sourceTool: "run_command",
    devServerPort: 1420,
    createdAt: 5,
  };
  const reused = devServerRuntime.resolveDevServerRuntimeState([conflict, healthyProbe]);
  assert.equal(reused.status, "ready");
  assert.equal(reused.url, "http://localhost:1420/");
  assert.equal(reused.portConflict, false);
  assert.equal(reused.nextCapability, "browser");

  const wrongPortProbe = {
    ...healthyProbe,
    id: "wrong-port-probe",
    value: "curl -fsS http://localhost:9999/",
    devServerPort: 9999,
  };
  const stillConflicted = devServerRuntime.resolveDevServerRuntimeState([conflict, wrongPortProbe]);
  assert.equal(stillConflicted.status, "failed");
  assert.equal(stillConflicted.portConflict, true);
  assert.equal(stillConflicted.nextCapability, "reconcile");
});

test("a running execute_command starts a new generation and cannot inherit old readiness", () => {
  const oldLaunch = {
    id: "launch-old",
    kind: "cmd",
    value: "npm run dev",
    sourceTool: "execute_command",
    observationStatus: "pending",
    foregroundGeneration: 8,
    createdAt: 1,
  };
  const oldReady = {
    id: "ready-old",
    kind: "dev_server_url",
    value: "http://localhost:1420/",
    sourceTool: "read_pty_since",
    observationStatus: "ready",
    foregroundGeneration: 8,
    createdAt: 2,
  };
  const newRunningLaunch = {
    id: "launch-new",
    kind: "cmd",
    value: "npm run dev",
    sourceTool: "execute_command",
    observationStatus: "running",
    foregroundGeneration: 9,
    outputSequence: 20,
    createdAt: 3,
  };
  const staleTail = {
    ...oldReady,
    id: "stale-tail",
    createdAt: 4,
  };

  const state = devServerRuntime.resolveDevServerRuntimeState([
    oldLaunch,
    oldReady,
    newRunningLaunch,
    staleTail,
  ]);
  assert.equal(state.status, "running");
  assert.equal(state.url, null);
  assert.equal(state.foregroundGeneration, 9);
  assert.equal(state.outputSequence, 20);
  assert.equal(state.nextCapability, "observe_pty");
});

test("completion rejects a health probe from another origin without inventing a browser obligation", () => {
  const conflict = {
    id: "conflict",
    kind: "cmd",
    value: "npm run dev -- --port 1420",
    sourceTool: "execute_command",
    observationStatus: "failed",
    portConflict: true,
    devServerPort: 1420,
    createdAt: 1,
  };
  const wrongProbe = {
    id: "probe-9999",
    kind: "cmd",
    value: "curl -fsS http://localhost:9999/",
    sourceTool: "run_command",
    devServerPort: 9999,
    createdAt: 2,
  };
  const wrongProbeAudit = verificationEvidence.buildExecuteEvidenceClosureAudit({
    ledger: [conflict, wrongProbe],
    validationExpected: true,
    mutationExpected: false,
  });
  assert.equal(wrongProbeAudit.gap, "unreconciled_failure");

  const launch = {
    id: "launch",
    kind: "cmd",
    value: "npm run dev -- --port 1420",
    sourceTool: "execute_command",
    observationStatus: "pending",
    foregroundGeneration: 7,
    devServerPort: 1420,
    createdAt: 3,
  };
  const ready = {
    id: "ready",
    kind: "dev_server_url",
    value: "http://localhost:1420/",
    sourceTool: "read_pty_since",
    observationStatus: "ready",
    foregroundGeneration: 7,
    devServerPort: 1420,
    createdAt: 4,
  };
  const wrongPage = {
    id: "wrong-page",
    kind: "browser_dom",
    value: "file:///tmp/unrelated.html",
    sourceTool: "browser_evaluate",
    createdAt: 5,
  };
  const wrongPageAudit = verificationEvidence.buildExecuteEvidenceClosureAudit({
    ledger: [launch, ready, wrongPage],
    validationExpected: true,
    mutationExpected: false,
  });
  assert.equal(wrongPageAudit.gap, "none");
});

test("PTY sanitizer preserves warnings cleared by carriage-return and strips terminal control", () => {
  const raw = "\u001b]0;terminal\u0007\u001b[33mWarn waiting for http://localhost:1420/\u001b[0m\r\u001b[K\n\n\n\nError: timeout";
  const clean = sanitizer.sanitizePtyOutput(raw);
  assert.match(clean, /Warn waiting for http:\/\/localhost:1420\//);
  assert.match(clean, /Error: timeout/);
  assert.doesNotMatch(clean, /\u001b|\u0007/);
  assert.doesNotMatch(clean, /\n{4,}/);
});

test("PTY command admission rejects shell commands while a foreground process owns the terminal", () => {
  const busy = ptyCommandRuntime.resolvePtyCommandAdmission({
    active: true,
    running: true,
    pid: 100,
    foregroundPid: 200,
    shellAvailable: false,
  });
  assert.equal(busy.allowed, false);
  assert.match(busy.reason, /PTY_BUSY/);
  assert.match(busy.reason, /foreground process group pid=200/);

  const idle = ptyCommandRuntime.resolvePtyCommandAdmission({
    active: true,
    running: true,
    pid: 100,
    foregroundPid: 100,
    shellAvailable: true,
  });
  assert.deepEqual(idle, { allowed: true });

  const freshUnknown = {
    active: true,
    running: true,
    pid: 100,
    foregroundPid: null,
    shellAvailable: true,
    foregroundState: "unknown",
    foregroundGeneration: 0,
  };
  assert.deepEqual(ptyCommandRuntime.resolvePtyCommandAdmission(freshUnknown), { allowed: true });
  assert.equal(ptyCommandRuntime.hasActivePtyForeground(freshUnknown), false);

  const managedUnknown = { ...freshUnknown, foregroundGeneration: 1 };
  assert.equal(ptyCommandRuntime.resolvePtyCommandAdmission(managedUnknown).allowed, false);
  assert.match(ptyCommandRuntime.resolvePtyCommandAdmission(managedUnknown).reason || "", /PTY_FOREGROUND_UNKNOWN/);
  assert.equal(ptyCommandRuntime.hasActivePtyForeground(managedUnknown), true);
});

test("PTY input normalization is exact and does not generically unescape text", () => {
  const structured = ptyCommandRuntime.normalizePtyInput("", "interrupt");
  assert.equal(structured.value.length, 1);
  assert.equal(structured.value.charCodeAt(0), 3);
  assert.equal(structured.controlAction, "interrupt");

  const ordinary = ptyCommandRuntime.normalizePtyInput("\\n");
  assert.equal(ordinary.value, "\\n");
  assert.equal(ordinary.controlAction, null);
});

test("PTY control arguments reject conflicting text and appended newlines", async () => {
  await assert.rejects(
    toolExecutor.executeTool(
      "send_pty_input",
      { control: "interrupt", input: "y", wait_ms: 0 },
      workspaceRoot,
      "pty-control-conflict-test",
    ),
    /PTY_CONTROL_INPUT_CONFLICT/,
  );
  await assert.rejects(
    toolExecutor.executeTool(
      "send_pty_input",
      { control: "interrupt", append_newline: true, wait_ms: 0 },
      workspaceRoot,
      "pty-control-newline-test",
    ),
    /PTY_CONTROL_NEWLINE_FORBIDDEN/,
  );
});

test("PTY interrupt aliases write one ETX byte and cannot be resent to the same foreground", async () => {
  const before = {
    active: true,
    running: true,
    pid: 100,
    foregroundPid: 200,
    shellAvailable: false,
    foregroundState: "busy",
    foregroundGeneration: 4,
    bufferStartOffset: 0,
    bufferEndOffset: 12,
    bufferBytes: 12,
    tail: "vite",
  };
  const after = {
    ...before,
    foregroundPid: 100,
    shellAvailable: true,
    foregroundState: "idle",
    bufferEndOffset: 14,
    bufferBytes: 14,
    tail: "vite\n^C",
  };
  const statuses = [before, after, before];
  const writes = [];
  const originalGetPtyStatus = ipc.getPtyStatus;
  const originalWritePty = ipc.writePty;
  const originalReadPtySince = ipc.readPtySince;
  ipc.getPtyStatus = async () => statuses.shift() || before;
  ipc.writePty = async (input) => {
    if (writes.length > 0) {
      return {
        accepted: false,
        duplicate: true,
        deliveryState: "duplicate",
        foregroundGeneration: 4,
      };
    }
    writes.push(input);
    return {
      accepted: true,
      duplicate: false,
      deliveryState: "delivered",
      foregroundGeneration: 4,
    };
  };
  ipc.readPtySince = async () => ({
    text: "^C",
    startOffset: 12,
    endOffset: 14,
    truncated: false,
    bufferStartOffset: 0,
    bufferEndOffset: 14,
  });
  try {
    const raw = await toolExecutor.executeTool(
      "send_pty_input",
      { input: "\\u0003", wait_ms: 0 },
      workspaceRoot,
      "pty-control-alias-test",
    );
    const result = JSON.parse(raw);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].length, 1);
    assert.equal(writes[0].charCodeAt(0), 3);
    assert.equal(result.input, "CTRL_C");
    assert.equal(result.controlAction, "interrupt");
    assert.equal(result.controlEffect, "foreground_released");
    assert.equal(result.deliveryState, "delivered");
    assert.equal(result.shellAvailableAfter, true);

    const duplicateRaw = await toolExecutor.executeTool(
      "send_pty_input",
      { control: "interrupt", wait_ms: 0 },
      workspaceRoot,
      "pty-control-alias-test",
    );
    const duplicate = JSON.parse(duplicateRaw);
    assert.equal(duplicate.accepted, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.deliveryState, "duplicate");
    assert.match(duplicate.nextAction, /get_pty_status/);
    assert.equal(writes.length, 1);
  } finally {
    ipc.getPtyStatus = originalGetPtyStatus;
    ipc.writePty = originalWritePty;
    ipc.readPtySince = originalReadPtySince;
  }
});

test("PTY control delivery remains accepted when post-write observation fails", async () => {
  const status = {
    active: true,
    running: true,
    pid: 110,
    foregroundPid: 210,
    shellAvailable: false,
    foregroundState: "busy",
    foregroundGeneration: 9,
    bufferStartOffset: 0,
    bufferEndOffset: 20,
    bufferBytes: 20,
    tail: "vite",
  };
  const originalGetPtyStatus = ipc.getPtyStatus;
  const originalWritePty = ipc.writePty;
  const originalReadPtySince = ipc.readPtySince;
  let statusCalls = 0;
  ipc.getPtyStatus = async () => {
    statusCalls += 1;
    if (statusCalls > 1) throw new Error("status channel unavailable");
    return status;
  };
  ipc.writePty = async () => ({
    accepted: true,
    duplicate: false,
    deliveryState: "delivered",
    foregroundGeneration: 9,
  });
  ipc.readPtySince = async () => { throw new Error("tail channel unavailable"); };
  try {
    const raw = await toolExecutor.executeTool(
      "send_pty_input",
      { control: "interrupt", wait_ms: 0 },
      workspaceRoot,
      "pty-control-observation-test",
    );
    const result = JSON.parse(raw);
    assert.equal(result.accepted, true);
    assert.equal(result.deliveryState, "delivered");
    assert.equal(result.controlEffect, "status_unknown");
    assert.match(result.observationError, /tail channel unavailable/);
    assert.match(result.observationError, /status channel unavailable/);
  } finally {
    ipc.getPtyStatus = originalGetPtyStatus;
    ipc.writePty = originalWritePty;
    ipc.readPtySince = originalReadPtySince;
  }
});

test("PTY input rejects an explicitly idle foreground", async () => {
  const originalGetPtyStatus = ipc.getPtyStatus;
  ipc.getPtyStatus = async () => ({
    active: true,
    running: true,
    pid: 120,
    foregroundPid: 120,
    shellAvailable: true,
    foregroundState: "idle",
    foregroundGeneration: 2,
    bufferStartOffset: 0,
    bufferEndOffset: 0,
    bufferBytes: 0,
    tail: "",
  });
  try {
    await assert.rejects(
      toolExecutor.executeTool(
        "send_pty_input",
        { input: "y", wait_ms: 0 },
        workspaceRoot,
        "pty-idle-input-test",
      ),
      /PTY_INPUT_NO_ACTIVE_FOREGROUND/,
    );
    const controlRaw = await toolExecutor.executeTool(
      "send_pty_input",
      { control: "interrupt", wait_ms: 0 },
      workspaceRoot,
      "pty-idle-input-test",
    );
    const controlResult = JSON.parse(controlRaw);
    assert.equal(controlResult.accepted, true);
    assert.equal(controlResult.duplicate, true);
    assert.equal(controlResult.deliveryState, "not_needed");
    assert.equal(controlResult.controlEffect, "foreground_released");
  } finally {
    ipc.getPtyStatus = originalGetPtyStatus;
  }
});

test("PTY command output does not treat terminal echo as successful shell execution", () => {
  assert.match(
    ptyCommandRuntime.buildUnconfirmedPtyCommandError("npm run dev", "npm run dev\nnpm run dev"),
    /PTY_COMMAND_ECHO_ONLY/,
  );
  assert.match(
    ptyCommandRuntime.buildUnconfirmedPtyCommandError("npm run dev", ""),
    /PTY_COMMAND_UNCONFIRMED/,
  );
  assert.equal(
    ptyCommandRuntime.buildUnconfirmedPtyCommandError(
      "npm run dev",
      "npm run dev\nVITE v5.4.21 ready in 812 ms\nLocal: http://localhost:1420/",
    ),
    null,
  );
});

test("PTY command launch failures are errors without treating application diagnostics as shell failures", () => {
  assert.match(
    ptyCommandRuntime.buildPtyShellLaunchError(
      "zsh: command not found: vite",
    ) || "",
    /PTY_COMMAND_LAUNCH_FAILED/,
  );
  assert.match(
    ptyCommandRuntime.buildPtyShellLaunchError(
      "cd: no such file or directory: src-tauri",
    ) || "",
    /PTY_COMMAND_LAUNCH_FAILED/,
  );
  assert.equal(
    ptyCommandRuntime.buildPtyShellLaunchError(
      "error[E0599]: no method named `into_path` found for struct Vec<FilePath>",
    ),
    null,
  );
});

test("agent tool surface no longer exposes destructive PTY buffer clearing", () => {
  const toolSchemas = loadTs(path.join(workspaceRoot, "src/lib/toolSchemas.ts"));
  const names = toolSchemas.TOOL_DEFINITIONS.map((tool) => tool.function.name);
  assert.equal(names.includes("clear_pty_buffer"), false);
});

