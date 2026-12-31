import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const disks = new Map();
const load = createTsModuleLoader({
  "../../lib/ipc": {
    observeWorktreeVersions: async (root, paths) =>
      paths.map(path => [path, disks.get(root).get(path) ?? "deleted"]),
  },
});
const rt = load("src/lib/runtime/index.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey } = load("src/lib/sessionTypes.ts");
const { beginCommandObservation } = load("src/store/runtime/executionCommandEvidence.ts");
const { resolveLoadedSkillReceipt } = load("src/store/runtime/executionToolPostProcess.ts");
const { attachRuntimeV2WorkspaceObservations } = load("src/store/runtime/executionEffectEvidence.ts");
const { runtimeV2DeliveredWorkspacePaths } = load("src/lib/runtime/validationReceipt.ts");
const { runtimeV2DirectExecuteReadyForConclusion } = load("src/lib/runtime/executeEvidence.ts");
const {
  runtimeV2CommandTaskReadyForConclusion,
  runtimeV2NaturalConclusionReady,
  decideRuntimeV2TerminalOutcome,
} = load("src/lib/runtime/completion.ts");

const version = content => "sha256-" + sha256Hex(content);
const output = "art/report.txt";
const render = "node render.cjs --out " + output;
const file = { path: output, version: version("report"), previousVersion: "deleted" };
const skillId = "personal:render";

function fixture(fullAccess = false) {
  const workspace = fullAccess ? "" : "/repo";
  const workspaceKey = workspace || GLOBAL_CHAT_KEY;
  const sessionKey = resolveSessionRuntimeKey(workspace, 1);
  const run = { turnId: "t", runId: "r", sessionKey, sessionEpoch: "e", attemptId: "a", parentRunId: null };
  const disk = new Map();
  disks.set(workspace || "/global", disk);
  let state = null;
  const add = event => {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, run, at: sequence + 1, sequence, eventId: "e" + sequence, ...event,
    });
  };
  add({
    type: "turn.admitted", turn: { turnId: "t", sessionKey, sessionEpoch: "e", workspaceKey, clientSubmissionId: "sub" },
    strategy: "execute", objective: "Generate a report", constraints: [], acceptanceCriteria: [],
    completionRequirement: { kind: "requested_operation", channel: "artifact" },
  });
  add({ type: "run.started", phase: "observing" });
  const checkpoint = () => rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const ports = {
    get: () => ({
      config: { activeProfile: "local", language: "en" }, currentWorkspace: workspace, currentSessionId: 1,
      fullAccess, autoApproveTools: fullAccess, sessionsByWorkspace: { [workspaceKey]: [{ id: 1, planLifecycleEpoch: "e" }] },
      harnessRunMarker: { ...run, status: "running" }, runtimeV2Checkpoints: { t: checkpoint() },
    }),
    context: {
      turnId: "t", runWorkspace: workspace, runSessionId: 1, runSessionEpoch: "e", runScopeKey: workspaceKey,
      runSessionKey: sessionKey, runtimeRunIntent: "execute", fullAccess, phaseLanguage: "en", globalChatRoot: "/global",
      skillCatalog: { entries: [{ id: skillId, hasExecutableScripts: true }], explicitSkillIds: [] },
    },
    live: { messages: [] },
  };
  function schedule(toolName, args, effectKind, evidence, extra = {}) {
    const key = "k" + state.nextSequence;
    const command = { kind: "execute_tool", phase: "observing", run, idempotencyKey: key,
      payload: { toolName, toolCallId: key, arguments: args } };
    add({ type: "command.scheduled", command });
    return { command, result: {
      type: "tool.completed", status: "succeeded", idempotencyKey: key, effectKind,
      evidence: [{ id: "ev" + key, ...evidence }], presentation: { toolName, target: evidence.target }, ...extra,
    } };
  }
  const skill = schedule("load_skill", { skill_id: skillId }, "observation",
    { kind: "tool", target: skillId, version: version(skillId) });
  const modelContent = JSON.stringify({ type: "skill.loaded", id: skillId });
  add({ ...skill.result, modelContent, skillLoad: resolveLoadedSkillReceipt(ports, skill.command, modelContent) });
  function write(next, target = output, previousVersion = disk.get(target) ?? "deleted") {
    disk.set(target, next);
    add(schedule(next === "deleted" ? "delete_workspace_path" : "write_file", { path: target }, "workspace_change",
      { kind: "mutation", target, previousVersion, version: next }).result);
  }
  function read(target, value) {
    disk.set(target, value);
    add(schedule("read_file", { path: target }, "observation", { kind: "source", target, version: value }).result);
  }
  function shell(args, extra = {}) {
    return schedule("run_command", args, "external_operation", { kind: "tool", target: args.command, version: version("ok") },
      { operationName: "run_command", ...extra });
  }
  async function execute(command, update) {
    const call = shell({ command });
    const finish = await beginCommandObservation(ports, call.command);
    update(disk);
    const receipt = await finish(call.result, { success: true, exitCode: 0, stdout: "", stderr: "" });
    const observed = await attachRuntimeV2WorkspaceObservations(ports, call.command, receipt);
    add(observed);
    return observed;
  }
  async function validate(update) {
    const idempotencyKey = "test-" + state.nextSequence;
    const command = { kind: "execute_validation", phase: state.phase, run, idempotencyKey,
      payload: { toolName: "run_command", toolCallId: idempotencyKey, arguments: { command: "npm test" } } };
    add({ type: "command.scheduled", command });
    update(disk);
    add(await attachRuntimeV2WorkspaceObservations(ports, command, {
      type: "validation.completed", passed: true, idempotencyKey, presentation: { toolName: "run_command", target: "npm test" },
      evidence: [{ id: "ev" + idempotencyKey, kind: "validation", target: "npm test", version: "passed" }],
    }));
  }
  function check(expected, message = "") {
    const restored = rt.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(rt.serializeRuntimeV2CheckpointMap({ t: checkpoint() }))).t);
    assert.ok(restored);
    for (const aggregate of [state, restored.aggregate]) {
      const decision = decideRuntimeV2TerminalOutcome(aggregate, {
        canceled: false, hasProviderConclusion: true, mutationCount: runtimeV2DeliveredWorkspacePaths(aggregate).length,
        passedValidationCount: 0, failedValidationCount: 0, stalledValidationCount: 0,
        hasAcceptanceValidation: runtimeV2DirectExecuteReadyForConclusion(aggregate),
      });
      assert.deepEqual([
        runtimeV2CommandTaskReadyForConclusion(aggregate), runtimeV2NaturalConclusionReady(aggregate),
        decision?.resultKind === "success",
      ], [expected, expected, expected], message);
    }
  }
  return { write, read, execute, validate, check, record: (args, extra) => add(shell(args, extra).result) };
}

for (const fullAccess of [false, true]) {
  const scope = fullAccess ? "Global Chat with Full Access" : "workspace";
  test(scope + " rejects incidental writes and empty command outputs", async () => {
    const f = fixture(fullAccess);
    f.read("debug.log", version("old"));
    const log = await f.execute(render, disk => disk.set("debug.log", version("new")));
    assert.equal(log.observedWorkspaceVersions[0].target, "debug.log");
    assert.equal(log.commandArtifact, undefined);
    f.check(false, "only the log changed");
    f.read(output, version("existing"));
    await f.execute(render, disk => disk.set(output, version("")));
    f.check(false, "empty declared output");
    await f.execute(render, disk => disk.set(output, file.version));
    f.check(true, "new non-empty declared output");
  });

  test(scope + " rechecks command-only outputs on later commands, including deletion and regeneration", async () => {
    const f = fixture(fullAccess);
    const receipt = await f.execute(render, disk => disk.set(output, file.version));
    assert.deepEqual(receipt.commandArtifact, file);
    f.check(true);
    await f.execute("node unrelated.cjs", disk => disk.set("cache/report.txt", version("other")));
    f.check(true, "same basename elsewhere");
    await f.execute("node clean.cjs", disk => disk.delete(output));
    f.check(false, "gone from disk");
    await f.execute(render, disk => disk.set(output, file.version));
    f.check(true, "recreated");
    await f.execute("node truncate.cjs", disk => disk.set(output, version("")));
    f.check(false, "truncated");
  });

  test(scope + " invalidates historical writes on the exact path and admits a new delivery", () => {
    const f = fixture(fullAccess);
    f.write(file.version);
    f.check(true);
    f.write("deleted", "cache/report.txt", file.version);
    f.check(true);
    f.write("deleted", "./art/report.txt", file.version);
    f.check(false, "same file removed");
    f.write(version(""), output, "deleted");
    f.check(false, "empty replacement");
    f.write(version("restored"));
    f.check(true);
    f.write(version(""));
    f.check(false, "emptied");
  });

  test(scope + " retains unchanged command output across retries and revokes it when a passing test removes it", async () => {
    const f = fixture(fullAccess);
    await f.execute(render, disk => disk.set(output, file.version));
    await f.execute(render, disk => disk.set(output, file.version));
    f.check(true, "a confirmed identical version is still present");
    await f.validate(() => {});
    f.check(true);
    await f.validate(disk => disk.delete(output));
    f.check(false, "a successful validator removed the delivered output");
  });
}

test("a command receipt binds one literal output to its working directory and a fresh version", () => {
  for (const [args, artifact] of [
    [{ command: render }, { ...file, path: "debug.log" }],
    [{ command: render }, { ...file, previousVersion: file.version }],
    [{ command: render }, { ...file, previousVersion: "unknown" }],
    [{ command: render }, { ...file, version: version("") }],
    [{ command: "node run.cjs -o report.txt", cwd: "cache" }, file],
    [{ command: render + " -o debug.log" }, file],
    [{ command: "node render.cjs --out render.cjs" }, { ...file, path: "render.cjs" }],
    [{ command: "node run.cjs" }, file],
  ]) {
    const f = fixture();
    f.record(args, { commandArtifact: artifact });
    f.check(false, JSON.stringify([args, artifact]));
  }
  const f = fixture();
  f.record({ command: "node run.cjs --output=report.txt", cwd: "art" }, { commandArtifact: file });
  f.check(true);
  f.read("/repo/art/report.txt", version("external change"));
  f.check(false, "readback supersedes a stale output");
});

test("Global Chat binds absolute and relative aliases under the active session folder", async () => {
  const f = fixture(true);
  await f.execute("node render.cjs --out /global/" + output, disk => disk.set(output, file.version));
  f.check(true);
  f.write("deleted", output, file.version);
  f.check(false);
  await f.execute(render, disk => disk.set(output, file.version));
  f.check(true);
  f.write("deleted", "/global/" + output, file.version);
  f.check(false);
});

test("an unavailable post-command probe cannot certify old bytes", async () => {
  const f = fixture();
  f.write(file.version);
  await f.execute("node resize.cjs", disk => disk.set(output, "present"));
  f.check(false);
});

test("a workspace observation alone cannot grant write credit or resurrect a superseded file", () => {
  const f = fixture();
  f.write(file.version);
  f.record({ command: "node other.cjs" }, {
    observedWorkspaceVersions: [{ target: output, previousVersion: file.version, version: version("other") }],
  });
  f.check(false);
  f.read(output, file.version);
  f.check(false);
});

test("empty, unchanged and reverted file versions cannot satisfy a script Skill", () => {
  for (const value of [version(""), sha256Hex(""), file.version]) {
    const f = fixture();
    f.write(value, output, file.version);
    f.check(false, value);
  }
  const f = fixture();
  f.write(file.version, output, version("original"));
  f.write(version("original"));
  f.check(false, "returned to original bytes");
});

test("command rewrites cannot earn delivery by restoring a pre-existing version", () => {
  const f = fixture();
  f.record({ command: render }, { commandArtifact: { ...file, previousVersion: version("original") } });
  f.check(true);
  f.record({ command: render }, { commandArtifact: { ...file, previousVersion: file.version, version: version("original") } });
  f.check(false);
});

test("a command creation and later file-tool writes share the same original version", async () => {
  const f = fixture();
  await f.execute(render, disk => disk.set(output, file.version));
  f.write("deleted");
  f.check(false);
  f.write(file.version);
  f.check(true, "restored a file that did not exist before the command");
});

test("a fresh write can recover from a validator deleting the previous delivery", async () => {
  const f = fixture();
  f.write(file.version);
  await f.validate(disk => disk.delete(output));
  f.check(false);
  f.write(file.version);
  f.check(true);
});

test("restoring the first observed bytes after an unrelated rewrite earns no delivery", async () => {
  for (const viaCommand of [false, true]) {
    const f = fixture();
    f.read(output, file.version);
    await f.execute("node other.cjs", disk => disk.set(output, version("incidental")));
    if (viaCommand) await f.execute(render, disk => disk.set(output, file.version));
    else f.write(file.version);
    f.check(false);
  }
});

test("unrelated, inconclusive and replayed command receipts never replace the requested output", () => {
  for (const override of [
    { receiptOrigin: "replayed" },
    { commandObservation: { kind: "inconclusive", reason: "masked_exit" } },
    { effectKind: "observation" },
    { observedWorkspaceVersions: [{ target: output, previousVersion: file.version, version: "deleted" }] },
  ]) {
    const f = fixture();
    f.record({ command: render }, { commandArtifact: file, ...override });
    f.check(false);
  }
});
