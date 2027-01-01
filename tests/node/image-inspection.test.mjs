import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l44AAAAASUVORK5CYII=";
const changed = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const paths = ["art/one.png", "art/two.png"];
const sample = (rows, color = 255) => ({
  width: rows[0].length, height: rows.length,
  data: Uint8ClampedArray.from([...rows.join("")].flatMap(ch => [color, 0, 0, ch === "." ? 0 : 255])),
});
const disk = new Map();
const load = createTsModuleLoader({
  "../../lib/ipc": { readWorkspaceImage: async path => disk.get(path) },
  "../../utils/imageUtils": { createPersistedImageThumbnail: async () => undefined },
  "../../lib/imageInspection": { inspectImagePixels: async urls => ({
    measurements: measureImageSet(urls.map(() => sample([".#.", "###"]))), preview: png,
  }) },
});
const { measureImageSet } = load("src/lib/imageInspection.ts");
const runtime = load("src/lib/runtime/index.ts");
const { directOutcomeCoverage, runtimeV2DirectExecuteReadyForConclusion: ready } = load("src/lib/runtime/executeEvidence.ts");
const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtime/submissionContext.ts");
const { executeImageInspection } = load("src/store/runtime/executionImageInspection.ts");
const { runtimeV2TurnVisualRequestContext } = load("src/store/runtime/executionValidationVisual.ts");
const { toolCompletionFor } = load("src/store/runtime/executionEvidence.ts");
const { runtimeV2StructuredToolOutcome } = load("src/store/runtime/executionToolOutcome.ts");
const { deriveRuntimeV2TerminalAcceptanceFacts, renderRuntimeV2AcceptanceSection } = load("src/lib/runtime/terminalFacts.ts");
const summary = state => renderRuntimeV2AcceptanceSection(deriveRuntimeV2TerminalAcceptanceFacts(state));
const turn = { workspaceKey: "/fixture", sessionKey: "s", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "t" };
const run = { sessionKey: "s", sessionEpoch: "epoch", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };

test("measurements compare visible pixels and aligned masks without deciding what the user wants", () => {
  const original = sample([".#.", "###"]);
  const copy = sample([".#.", "###"]);
  copy.data[0] = 7; // RGB under full transparency
  const padded = sample([".....", "..#..", ".###.", "....."], 35);
  const { images, pairs } = measureImageSet([original, copy, padded, sample([".#.", ".#."])]);
  assert.equal(pairs[0].identical, true);
  assert.equal(pairs[1].identical, false);
  assert.equal(pairs[1].silhouetteIoU, 1);
  assert.ok(pairs[2].silhouetteIoU < 1);
  assert.deepEqual(images[2].bounds, [1, 1, 3, 2]);
  const opaque = measureImageSet([original, sample(["##"]), sample([".."])]);
  assert.ok(opaque.pairs.every(pair => pair.silhouetteIoU === null));
  assert.equal(opaque.images[2].visible, 0);
});

function fixture(excerpt, scriptDelivery = false, nativeDelivery = false) {
  paths.forEach(path => disk.set(path, png));
  const request = "交付两个图标，" + excerpt;
  const admission = resolveRuntimeV2ObjectiveAdmission({
    runWorkspace: turn.workspaceKey, runtimeRunIntent: "execute", semanticIntent: {
      workType: "implement", requiredCapabilities: ["workspace_write"], acceptanceChecks: [
        { source: "currentRequest", evidence: "image", excerpt },
        { source: "currentRequest", evidence: "image", excerpt: "not from this request" },
      ],
    },
  }, request);
  const ids = admission.acceptanceCriteria.map(c => c.id);
  assert.equal(ids.length, 2);
  let state = null;
  function append(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: "evt-" + sequence, at: sequence + 1, type, ...fields });
  }
  const snapshot = () => runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const ports = { context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, phaseLanguage: "zh" },
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: snapshot() } }),
    live: { evidenceCounter: 0 }, now: () => 1, logStoreEvent() {} };
  append("turn.admitted", { turn, strategy: "execute", objective: request, constraints: [],
    completionRequirement: scriptDelivery ? { kind: "requested_operation", channel: "artifact" } : admission.completionRequirement,
    acceptanceCriteria: admission.acceptanceCriteria.map(c => c.text), acceptanceCriterionIds: ids,
    acceptanceEvidenceRequirements: admission.acceptanceCriteria.map(c => c.evidenceRequirement ?? null) });
  append("run.started", { run, phase: "acting" });
  const schedule = command => append("command.scheduled", { run, command });
  function edit(before, after) {
    const idempotencyKey = "write-" + after;
    schedule({ run, kind: "execute_tool", phase: state.phase, idempotencyKey, payload: {
      actionFingerprint: idempotencyKey, attempt: 1, toolName: "apply_patch", toolCallId: idempotencyKey, arguments: { patch: "edit" },
    } });
    append("tool.completed", { run, idempotencyKey, status: "succeeded", effectKind: "workspace_change",
      mutationRequests: [{ operation: "modify", target: "art/draw.js" }],
      evidence: [{ id: idempotencyKey, kind: "mutation", target: "art/draw.js",
        previousVersion: "sha256-" + before.repeat(64), version: "sha256-" + after.repeat(64) }] });
  }
  if (scriptDelivery) {
    const script = "node draw.cjs --out " + paths[0];
    const sha = "sha256-" + createHash("sha256").update(Buffer.from(png.split(",")[1], "base64")).digest("hex");
    for (const [name, args, receipt] of [
      ["load_skill", { skill_id: "personal:draw" }, { effectKind: "observation",
        skillLoad: { skillId: "personal:draw", hasExecutableScripts: true, executionAccess: "workspace" } }],
      ["run_command", { command: script }, { effectKind: "external_operation", operationName: "run_command",
        commandArtifact: { path: paths[0], previousVersion: "deleted", version: sha } }],
    ]) {
      schedule({ run, kind: "execute_tool", phase: state.phase, idempotencyKey: name,
        payload: { toolName: name, toolCallId: name, arguments: args } });
      append("tool.completed", { run, idempotencyKey: name, status: "succeeded", ...receipt,
        presentation: { toolName: name, target: name }, evidence: [{ id: name, kind: "tool", target: name, version: sha }] });
    }
  } else if (nativeDelivery) {
    const version = "sha256-" + createHash("sha256").update(Buffer.from(png.split(",")[1], "base64")).digest("hex");
    for (const path of paths) {
      const idempotencyKey = "save-" + path;
      schedule({ run, kind: "execute_tool", phase: state.phase, idempotencyKey, payload: {
        toolName: "save_image", toolCallId: idempotencyKey, arguments: { path, name: path.slice(4) },
      } });
      append("tool.completed", { run, idempotencyKey, status: "succeeded", effectKind: "workspace_change",
        presentation: { toolName: "save_image", target: path },
        mutationRequests: [{ operation: "create", target: path }],
        evidence: [{ id: idempotencyKey, kind: "mutation", target: path, previousVersion: "deleted", version }] });
    }
  } else edit("a", "b");
  append("phase.changed", { run, phase: "validating", reason: "edited" });
  function ask(name, args, delivery) {
    const [model] = runtime.decideNextCommands(state);
    assert.equal(model.kind, "request_model");
    schedule(model);
    if (delivery) {
      const context = runtimeV2TurnVisualRequestContext(ports, model, state);
      assert.equal(context.binding?.expectedImageParts, 1);
      context.record({ ...context.binding, requestAccepted: true, logicalImageParts: 1, serializedImageParts: delivery === "sent" ? 1 : 0 });
    }
    append("provider.responded", { run, idempotencyKey: model.idempotencyKey, result: {
      visibleText: "", toolCalls: [{ name, id: "call-" + state.nextSequence, arguments: args }], diagnostics: [],
    } });
    const [command] = runtime.decideNextCommands(state);
    assert.equal(command.payload.toolName, name);
    schedule(command);
    return command;
  }
  function technical() {
    const command = ask("run_command", { command: "npm test", criterion_ids: [ids[1]] });
    const authority = command.payload.validationAuthority;
    append("validation.completed", { run, idempotencyKey: command.idempotencyKey, authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
      passed: true, observations: { rendered: true, captured: true }, presentation: { toolName: "run_command", target: "npm test" },
      evidence: [{ id: "qa-" + state.nextSequence, kind: "validation", target: "npm test", version: "passed" }] });
  }
  async function inspect(review, delivery, inputPaths = paths) {
    const name = "inspect_images";
    const command = ask(name, { paths: inputPaths, ...(review && { review, criterion_ids: [ids[1]] }) }, delivery);
    assert.equal(command.kind, review ? "execute_validation" : "execute_tool");
    const args = command.payload.arguments;
    const output = await executeImageInspection(ports, command, args, new AbortController().signal);
    const outcome = runtimeV2StructuredToolOutcome(name, output, args);
    const receipt = toolCompletionFor(ports, command, name, args, inputPaths.join(", "), output,
      outcome?.status ?? "succeeded", outcome?.failureKind);
    append(receipt.type, receipt);
    return { receipt, output };
  }
  return { ask, append, inspect, technical, edit, ports, get state() { return state; },
    restore() {
      const serialized = runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: snapshot() });
      assert.doesNotMatch(JSON.stringify(serialized), /data:image/);
      state = runtime.normalizeRuntimeV2Checkpoint(serialized[turn.turnId]).aggregate;
      ports.live.validationVisualCapture = undefined;
    } };
}

const pass = { verdict: "pass", findings: "两个图标的外框和内部图案都相同。" };
test("native image exports need both an actual visual verdict and byte readback of every new PNG", async () => {
  for (const scenario of ["complete", "changed", "partial", "mixed", "rejected"]) {
    const f = fixture("图标的外观一致", false, true);
    if (scenario === "changed") disk.set(paths[0], changed);
    if (scenario === "mixed") f.edit("a", "b");
    const group = scenario === "partial" ? paths.slice(1) : paths;
    await f.inspect(undefined, undefined, group);
    assert.equal(ready(f.state), false);
    await f.inspect(scenario === "rejected" ? { verdict: "fail", findings: "外框不一致" } : pass, "sent", group);
    assert.equal(ready(f.state), scenario === "complete", scenario);
    f.restore();
    assert.equal(ready(f.state), scenario === "complete", scenario);
  }
});

test("command-generated artwork needs a review of the delivered file at its actual byte version", async () => {
  const { runtimeV2CommandTaskReadyForConclusion: complete } = load("src/lib/runtime/completion.ts");
  for (const scenario of ["delivered", "other image", "changed before inspection"]) {
    const f = fixture("外观应保持一致", true);
    const inspected = scenario === "other image" ? [paths[1]] : paths;
    if (scenario === "changed before inspection") disk.set(paths[0], changed);
    assert.equal(complete(f.state), false);
    const read = await f.inspect(undefined, undefined, inspected);
    assert.equal(read.output.type, "image.inspection");
    const result = await f.inspect(pass, "sent", inspected);
    const expected = scenario === "delivered";
    if (expected) assert.equal(result.receipt.passed, true, JSON.stringify(result.output));
    assert.equal(Boolean(directOutcomeCoverage(f.state)[0].evidenceId), expected, scenario);
    assert.equal(complete(f.state), expected, scenario);
    f.restore();
    assert.equal(complete(f.state), expected, scenario);
  }
});

test("only a linked, delivered, current image review can complete the appearance requirement", async () => {
  const f = fixture("外观应保持一致");
  f.technical();
  assert.equal(ready(f.state), false);
  assert.equal(directOutcomeCoverage(f.state)[0].evidenceId, undefined);
  const read = await f.inspect();
  assert.equal(read.output.type, "image.inspection");
  assert.equal(read.receipt.evidence.length, 2);
  assert.equal(ready(f.state), false);
  assert.match(summary(f.state), /图片复核.*尚未验证/);
  const review = await f.inspect(pass, "sent");
  assert.equal(review.receipt.passed, true, JSON.stringify(review.output));
  assert.equal(ready(f.state), true);
  assert.ok(directOutcomeCoverage(f.state)[0].evidenceId);
  f.restore();
  assert.equal(ready(f.state), true);
  assert.match(summary(f.state), /模型观察.*两个图标的外框/);
  f.edit("b", "c");
  assert.equal(ready(f.state), false);
  assert.equal(directOutcomeCoverage(f.state)[0].evidenceId, undefined);
  assert.doesNotMatch(summary(f.state), /模型观察/);
});

test("the same pixels can fail a different requirement, and a later QA pass cannot replace that review", async () => {
  const f = fixture("外观应容易区分");
  f.technical();
  await f.inspect();
  const result = await f.inspect({ ...pass, verdict: "fail" }, "sent");
  assert.equal(result.receipt.failureKind, "assertion_failed");
  assert.ok(directOutcomeCoverage(f.state)[0].failedEvidenceId);
  assert.match(summary(f.state), /图片复核.*检查未通过/);
  f.technical();
  assert.equal(ready(f.state), false);
});

test("image inspection is a workspace observation and respects read restrictions and file boundaries", async () => {
  const { runtimeV2BuiltinCapabilityRestriction } = load("src/store/runtime/executionCapabilityRestrictions.ts");
  assert.equal(runtimeV2BuiltinCapabilityRestriction(["workspace_read"], "inspect_images"), "workspace_read");
  assert.equal(runtimeV2BuiltinCapabilityRestriction(["workspace_write"], "inspect_images"), null);
  for (const invalid of [["../other.png"], ["/elsewhere/one.png"], ["http://other/art.png"],
    ["not-an-image.txt"], [], [paths[0], "./" + paths[0]]]) {
    const f = fixture("线条连续");
    const result = await f.inspect(undefined, undefined, invalid);
    assert.equal(result.output.type, "image.unavailable");
    assert.equal(f.ports.live.validationVisualCapture, undefined);
    assert.deepEqual(result.receipt.evidence, []);
  }
});

test("replay rejects forged proof, foreign decisions and stale image versions without relying on preview bytes", async () => {
  const f = fixture("两张图的主体要一致");
  f.technical();
  await f.inspect();
  const { receipt } = await f.inspect(pass, "sent");
  const proof = receipt.observations.imageReview;
  for (const replacement of [undefined, { ...proof, providerKey: "another-decision" },
    { ...proof, inspectionKey: "unknown" }, { ...proof, findings: "replaced" },
    { ...proof, files: proof.files.map(file => ({ ...file, digest: "f".repeat(64) })) }]) {
    const state = { ...f.state, events: f.state.events.map(event => event.type === "validation.completed" &&
      event.idempotencyKey === receipt.idempotencyKey ? { ...event, observations: { imageReview: replacement } } : event) };
    assert.equal(ready(state), false);
  }
});

test("missing delivery, changed bytes, changed paths and empty findings cannot create a visual pass", async () => {
  for (const cause of ["omitted", "version", "paths", "blank"]) {
    const f = fixture("两张图要用同一个标记");
    await f.inspect();
    if (cause === "version") disk.set(paths[1], changed);
    const result = await f.inspect(cause === "blank" ? { ...pass, findings: " " } : pass,
      cause === "omitted" ? "omitted" : "sent", cause === "paths" ? [...paths].reverse() : paths);
    assert.equal(result.receipt.failureKind, "not_executed", cause);
    assert.deepEqual(result.receipt.evidence, []);
    assert.equal(ready(f.state), false);
  }
});

test("a review does not certify technical checks or survive a different observed export", async () => {
  const f = fixture("两张图要用同一个标记");
  await f.inspect();
  await f.inspect(pass, "sent");
  assert.equal(ready(f.state), false);
  f.technical();
  assert.equal(ready(f.state), true);
  disk.set(paths[0], changed);
  await f.inspect();
  assert.equal(ready(f.state), false);
});

test("the provider gets a stable image review tool and only compatible outcome IDs", () => {
  const { selectRuntimeV2ProviderToolDefinitions: select } = load("src/store/runtime/executionProviderTools.ts");
  const { TOOL_DEFINITIONS } = load("src/lib/toolSchemas.ts");
  const f = fixture("图标外形要一致");
  const available = TOOL_DEFINITIONS.filter(t => ["inspect_images", "run_command", "tool_search"].includes(t.function.name));
  const visible = (mode, ports = f.ports) => select({ ports, available, command: { run, payload: { mode } } });
  const find = (tools, name) => tools.find(t => t.function.name === name)?.function.parameters.properties;
  const first = visible("execute");
  assert.deepEqual(find(first, "inspect_images")?.criterion_ids?.items.enum, ["direct-outcome-1"]);
  assert.equal(find(first, "run_command")?.criterion_ids, undefined);
  assert.deepEqual(find(visible("validate"), "inspect_images"), find(first, "inspect_images"));
  assert.equal(find(visible("execute", { ...f.ports, context: { ...f.ports.context, runWorkspace: "" } }), "inspect_images"), undefined);
});

test("the production tool port keeps image reads and visual verification local to the admitted tool", async () => {
  const { createRuntimeV2ToolPort } = load("src/store/runtime/executionToolPort.ts");
  const { providerToolDefinitionsForCommand } = load("src/store/runtime/executionAuthorizationContext.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");
  const f = fixture("保持相同纹理");
  f.technical();
  const ports = f.ports;
  const get = ports.get;
  const config = { activeProfile: "local", local: { provider: "ollama", endpoint: "http://fixture.invalid", model: "fixture", toolProtocol: "native", contextLimit: 64000 } };
  Object.assign(ports.context, { runSessionKey: turn.sessionKey, runtimeRunIntent: "execute",
    runtimeContextBudget: { contextLimit: 64000, inputBudget: 28000, outputBudget: 4096, readWindowChars: 24000 } });
  ports.get = () => ({ ...get(), config, autoApproveToolScopes: [], approvedShellPermissionRules: [], approvedLocalFileReadPaths: [],
    currentTurnExecutionConsent: { turnId: turn.turnId, granted: true }, conversationTurns: [{ id: turn.turnId, userPrompt: f.state.objective.text }] });
  ports.live = createRuntimeV2LiveExecutionState();
  let n = 0;
  ports.nextId = scope => scope + (++n);
  const tool = createRuntimeV2ToolPort(ports);
  for (const review of [undefined, pass]) {
    const definitions = providerToolDefinitionsForCommand(ports, runtime.decideNextCommands(f.state)[0]);
    const imageTool = definitions.find(tool => tool.function.name === "inspect_images");
    assert.deepEqual(imageTool?.function.parameters.properties.criterion_ids?.items.enum, ["direct-outcome-1"]);
    const command = f.ask("inspect_images", { paths, ...(review && { review, criterion_ids: ["direct-outcome-1"] }) }, review && "sent");
    const receipt = await tool.execute({ command, signal: new AbortController().signal });
    assert.equal(receipt.type === "tool.completed" ? receipt.status === "succeeded" : receipt.passed, true, JSON.stringify(receipt).slice(0, 750));
    assert.doesNotMatch(JSON.stringify(receipt), /data:image/);
    f.append(receipt.type, receipt);
  }
  assert.equal(ready(f.state), true);
});
