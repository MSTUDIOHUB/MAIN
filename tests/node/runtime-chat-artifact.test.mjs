import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { createChatArtifact, isChatArtifact } = load("src/lib/chatArtifact.ts");
const { normalizePreflightResult } = load("src/lib/intentPreflight.ts");
const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtime/submissionContext.ts");
const { hasExplicitExecutableSkill } = load("src/lib/agentSkills.ts");
const { selectRuntimeV2ProviderToolDefinitions } = load("src/store/runtime/executionProviderTools.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtime/executionNextRequestBudget.ts");
const { runtimeV2ToolDefinitions } = load("src/store/runtime/executionToolDefinitions.ts");
const spec = {
  schema: "codeart2d.pixelspec.v1", canvas: [16, 16],
  palette: { r: "#d13258", w: "#fff", b: "#111", x: "fff0" }, variants: { ocean: { r: "#1e5" } },
  layers: [
    { name: "body", origin: [6, 6], rows: ["rrr", "rrr", "rrr"] },
    { name: "detail", origin: [6, 6], rows: ["w..", ".x."] },
  ], outline: { mode: "solid", color: "b" },
};
const request = "Create a 16 by 16 red pixel token";
const semantic = { objective: request, workType: "implement", answerFormat: "artifact",
  requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] };

function unpack(artifact) {
  const png = Buffer.from(artifact.dataUrl.split(",")[1], "base64");
  assert.equal(png.length, artifact.byteLength);
  assert.deepEqual([...png.slice(0, 8)], [137,80,78,71,13,10,26,10]);
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  assert.deepEqual([w, h, png[24], png[25]], [artifact.width, artifact.height, 8, 6]);
  assert.equal(png.toString("ascii", 37, 41), "IDAT");
  const rows = inflateSync(png.slice(41, 41 + png.readUInt32BE(33)));
  assert.equal(rows.length, (1 + w * 4) * h);
  for (let i = 0; i < rows.length; i += 1 + w * 4) {
    assert.equal(rows[i], 1);
    for (let x = 5; x <= w * 4; x++) rows[i + x] += rows[i + x - 4];
  }
  return (x, y) => rows.toString("hex", y * (1 + w * 4) + 1 + x * 4, y * (1 + w * 4) + 5 + x * 4);
}

test("static PixelSpec renders RGBA bytes with layers, variants, transparency and four-way outline", () => {
  const { artifact, receipt } = createChatArtifact({ name: "item.png", content: JSON.stringify(spec), variant: "ocean" });
  assert.equal(receipt.artSource, "code");
  assert.equal(isChatArtifact(artifact), true);
  const at = unpack(artifact);
  assert.equal(at(6, 6), "ffffffff");
  assert.equal(at(7, 6), "11ee55ff");
  assert.equal(at(7, 7), "111111ff");
  assert.equal(at(5, 6), "111111ff");
  assert.equal(at(5, 5), "00000000");
  assert.equal(unpack(createChatArtifact({ name: "bare.png", content: { ...spec, outline: {} } }).artifact)(7, 7), "00000000");
});

test("poses, bounded segments and optional frames preserve alignment after flip", () => {
  const content = { ...spec, layers: [{ name: "body", rows: "pose", origin: [1, 1] }],
    poses: { pose: { segments: ["2rw", "2r."] } }, frames: [{ name: "right", flip_x: true, dy: 1 }] };
  const at = unpack(createChatArtifact({ name: "flipped.png", content, frame: "right" }).artifact);
  assert.equal(at(12, 2), "ffffffff");
  assert.equal(at(14, 2), "d13258ff");
});

test("invalid pixels, path-like filenames, huge segments and active URL schemes never produce a receipt", () => {
  for (const changes of [{ canvas: [257, 1] }, { layers: [{ name: "a", segments: ["999999a"] }] },
    { layers: [{ name: "body", rows: ["?"] }] }, { layers: [{ name: "a", rows: ["r"] }] },
    { layers: [{ name: "a", rows: ["w"], origin: [16, 1] }] }, { layers: [{ name: "a", rows: ["."] }] }]) {
    assert.throws(() => createChatArtifact({ name: "file.png", content: { ...spec, ...changes } }));
  }
  for (const name of ["../../bad.txt", "C:\\evil.txt", "data:text/plain,foo.txt", ".txt", "start.app", "test\u202etxt.txt"]) {
    assert.throws(() => createChatArtifact({ name, content: "sample" }));
  }
  assert.throws(() => createChatArtifact({ name: "bad.json", content: "invalid" }));
  assert.throws(() => createChatArtifact({ name: "bad.md", content: "测".repeat(50_000) }));
  for (const [name, content] of [["图标.svg", "<svg/>"], ["data.csv", "a,b\n1,2"], ["one.json", "{}"], ["one.md", "测试"]]) {
    const { artifact, receipt } = createChatArtifact({ name, content });
    assert.equal(Buffer.from(artifact.dataUrl.split(",")[1], "base64").toString(), content);
    assert.equal(isChatArtifact(artifact), true);
    assert.equal(isChatArtifact({ ...artifact, dataUrl: "javascript:alert()" }), false);
    assert.ok(!JSON.stringify(receipt).includes("base64"));
  }
});

test("preflight and acceptance distinguish a standalone attachment from a requested edit", () => {
  const normalized = normalizePreflightResult({ semantic }, "en", undefined, undefined, request);
  assert.equal(normalized.intent, "execute");
  assert.equal(normalized.commandDirective.requiresWorkspace, false);
  const admission = data => resolveRuntimeV2ObjectiveAdmission({ runtimeRunIntent: "execute", semanticIntent: data }, request);
  assert.equal(admission(normalized.semantic).completionRequirement.channel, "artifact");
  assert.equal(admission({ ...semantic, requiredCapabilities: ["workspace_write"] }).completionRequirement.kind, "workspace_change");
  assert.equal(admission({ ...semantic, requiredCapabilities: ["command"] }).completionRequirement.channel, "command");
  assert.equal(normalizePreflightResult({ semantic }, "en", "analyze", undefined, request).intent, "analyze");
});

async function runAttachmentTurn() {
  const calls = [
    ["load_skill", { skill_id: "panel:pixel" }],
    ["create_artifact", { name: "token.png", content: "{}" }],
    ["create_artifact", { name: "token.png", content: JSON.stringify(spec) }],
  ];
  const scope = "__MAIN_GLOBAL_CHAT__", sessionKey = scope + ":1";
  const abort = new AbortController(), requests = [];
  const settings = () => ({ provider: "OMLX", apiProtocol: "openai", toolProtocol: "native", model: "fixture", contextLimit: 32768 });
  const modules = createTsModuleLoader({
    "../../lib/providerLaneSettings": { deriveStreamSettings: settings, deriveBudgetedStreamSettings: settings,
      deriveProviderAdapterCapabilities: () => ({ nativeToolRoundTrip: true, reasoningToggle: false }) },
    "../../lib/modelLaneCoordinator": {
      getModelLaneActiveRequestCount: () => 1,
      acquireModelLane: async () => ({ markFirstToken() {}, reportFailure() {}, release() {}, setPressureHandler() {} }),
    },
    "../../lib/streaming": {
      isLocalProfile: () => true, isStreamOutputLimited: () => false,
      streamChatCompletion: async (messages, settings, callbacks, signal, tools) => {
        const next = calls[requests.length];
        requests.push({ tools: tools.map(tool => tool.function.name), messages: JSON.stringify(messages) });
        if (requests.length > calls.length + 1) abort.abort();
        if (!next) {
          const content = "The code-drawn token.png is attached.";
          callbacks.onToken(content);
          return { content, semanticContent: content, toolCalls: [], finishReason: "stop", usage: {} };
        }
        return { content: "", toolCalls: [{ id: "call-" + requests.length, name: next[0], arguments: JSON.stringify(next[1]) }],
          finishReason: "tool_calls", usage: {} };
      },
    },
  });
  let id = 0;
  let state = { config: { activeProfile: "local", language: "en", local: { provider: "OMLX", model: "fixture", toolProtocol: "native" }, sessionRecordingEnabled: false },
    currentWorkspace: "", currentSessionId: 1, webSearchEnabled: false,
    sessionsByWorkspace: { [scope]: [{ id: 1, planLifecycleEpoch: "epoch", recordingDisabled: true, messages: [] }] },
    conversationTurns: [{ id: "turn", title: "Pixel sprite", userPrompt: request, status: "executing", blockIds: [] }],
    runtimeV2Checkpoints: {}, currentTurnId: "turn", taskFlow: [], runtimeEvents: [], agentMessages: [], _nextTaskId: () => ++id,
    harnessRunMarker: { sessionKey, turnId: "turn", runId: "run", status: "running" },
    currentTurnExecutionConsent: { turnId: "turn", granted: false }, autoApproveTools: false, skills: [],
  };
  const skillCatalog = { entries: [{ id: "panel:pixel", name: "pixel", description: "Pixel drawings", content: "Render PixelSpec.", source: "panel",
    version: "cafe1234", entryPath: null, basePath: null, supportingFiles: [], allowImplicitInvocation: false }],
    explicitSkillIds: ["panel:pixel"], warnings: [], loadedAt: 1 };
  const context = { turnId: "turn", uiDisplayTurnId: "turn", runWorkspace: "", runScopeKey: scope, runSessionKey: sessionKey, runSessionEpoch: "epoch", runSessionId: 1,
    harnessRunId: "run", abortCtrl: abort, runtimeRunIntent: "execute", effectiveRunIntent: "execute", phaseLanguage: "en", semanticIntent: semantic, skillCatalog,
    turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
    runtimeContextBudget: { contextLimit: 32768, inputBudget: 28672, outputBudget: 4096, readWindowChars: 18000 } };
  await modules("src/store/runtime/executeRunner.ts").runSubmitRuntimeV2Execute({
    get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
    context, getSessionRevisionToken: () => state, sanitizeTaskBlocksForPersist: blocks => blocks,
    buildSessionRuntimeSnapshot: current => ({ runtimeV2Checkpoints: current.runtimeV2Checkpoints }),
    persistSessionRecord: async () => { throw new Error("Recording disabled"); },
    publishOwnerScopedRuntimeProjection: ({ projectedState }) => { state = projectedState; return { published: true, disposition: "published" }; },
    logStoreEvent() {},
  });
  return { requests, state, aggregate: state.runtimeV2Checkpoints.turn.aggregate };
}

test("Global Chat Execute loads an explicit skill, repairs invalid input and delivers one verified attachment", async () => {
  const { requests, state, aggregate } = await runAttachmentTurn();
  const events = aggregate.events.filter(event => event.type === "tool.completed");
  assert.equal(aggregate.objective.completionRequirement.channel, "artifact");
  assert.ok(requests[0].tools.includes("create_artifact"));
  assert.ok(requests.every(req => !req.tools.includes("run_command") && !req.tools.includes("write_file") &&
    !req.tools.includes("read_file") && !req.messages.includes("data:image/png")));
  assert.deepEqual(events.map(e => [e.presentation?.toolName, e.status]), [
    ["load_skill", "succeeded"], ["create_artifact", "failed"], ["create_artifact", "succeeded"],
  ]);
  assert.equal(aggregate.terminalOutcome?.resultKind, "success");
  assert.equal(requests.length, 4);
  const attachments = state.taskFlow.filter(block => block.artifact);
  assert.equal(attachments.length, 1);
  assert.deepEqual(attachments[0].artifact, events[2].presentation.artifact);
  assert.equal(unpack(attachments[0].artifact)(6, 6), "ffffffff");
  assert.equal(events[2].effectKind, "observation");
  assert.deepEqual(events[1].evidence, []);
  assert.match(events[1].modelContent, /Expected schema codeart2d\.pixelspec\.v1/);
  assert.equal(events[2].evidence[0].kind, "tool");
  assert.ok(!events[2].modelContent.includes("base64"));
  const { runtimeV2CommandTaskReadyForConclusion } = load("src/lib/runtime/completion.ts");
  assert.ok(runtimeV2CommandTaskReadyForConclusion(aggregate));
  assert.equal(runtimeV2CommandTaskReadyForConclusion({ ...aggregate, objective: {
    ...aggregate.objective, completionRequirement: { kind: "workspace_change" },
  } }), false, "a PNG cannot prove that a project file was written");
  for (const change of [
    { receiptOrigin: "replayed" }, { evidence: [] }, { presentation: undefined },
    { evidence: [{ ...events[2].evidence[0], version: "sha256-" + "0".repeat(64) }] },
  ]) {
    const invalid = { ...aggregate, events: aggregate.events.map(e => e === events[2] ? { ...e, ...change } : e) };
    assert.equal(runtimeV2CommandTaskReadyForConclusion(invalid), false, "a missing, replayed or altered attachment is insufficient");
  }
});

test("explicit script-backed Skill escapes artifact sandbox in workspace/Full Access and keeps non-contradictory guidance offline", () => {
  const spriteSkillByFlag = {
    entries: [{
      id: "personal:sprite", name: "generate2dsprite", description: "Generate sprites via Python scripts.",
      content: "Run scripts/forge_doctor.py", source: "personal", version: "11111111",
      entryPath: "/home/.agents/skills/generate2dsprite/SKILL.md",
      basePath: "/home/.agents/skills/generate2dsprite",
      hasExecutableScripts: true,
      supportingFiles: ["/home/.agents/skills/generate2dsprite/references/a.md"],
      allowImplicitInvocation: false,
    }],
    explicitSkillIds: ["personal:sprite"], warnings: [], loadedAt: 1,
  };
  const spriteSkillByBody = {
    ...spriteSkillByFlag,
    entries: [{ ...spriteSkillByFlag.entries[0], hasExecutableScripts: undefined }],
  };
  const panelSkill = {
    entries: [{
      id: "panel:pixel", name: "pixel", description: "PixelSpec helper",
      content: "Use python scripts/fake.py", source: "panel", version: "22222222",
      entryPath: null, basePath: null, supportingFiles: [], allowImplicitInvocation: false,
    }],
    explicitSkillIds: ["panel:pixel"], warnings: [], loadedAt: 1,
  };

  assert.equal(hasExplicitExecutableSkill(spriteSkillByFlag), true);
  assert.equal(hasExplicitExecutableSkill(spriteSkillByBody), true);
  assert.equal(hasExplicitExecutableSkill(panelSkill), false);

  const admit = (extra) => resolveRuntimeV2ObjectiveAdmission(
    { runtimeRunIntent: "execute", semanticIntent: semantic, ...extra },
    request,
  ).completionRequirement;
  assert.notEqual(admit({ runWorkspace: "/repo", skillCatalog: spriteSkillByFlag })?.channel, "artifact");
  assert.notEqual(admit({ runWorkspace: "/repo", skillCatalog: spriteSkillByBody })?.channel, "artifact");
  assert.notEqual(admit({ runWorkspace: "", fullAccess: true, skillCatalog: spriteSkillByFlag })?.channel, "artifact");
  assert.equal(admit({ runWorkspace: "", skillCatalog: spriteSkillByFlag })?.channel, "artifact");
  assert.equal(admit({ runWorkspace: "/repo", skillCatalog: panelSkill })?.channel, "artifact");

  const rt = load("src/lib/runtime/index.ts");
  const makePorts = (contextExtra, completionRequirement) => {
    const run = { turnId: "t", runId: "r", sessionKey: "s", sessionEpoch: "e", attemptId: "a", parentRunId: null };
    const aggregate = rt.transition(null, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "e0", at: 1, run,
      turn: { turnId: "t", sessionKey: "s", sessionEpoch: "e", workspaceKey: contextExtra.runWorkspace || "__MAIN_GLOBAL_CHAT__", clientSubmissionId: "sub" },
      strategy: "execute", objective: request, constraints: [], acceptanceCriteria: [], completionRequirement,
    });
    return {
      aggregate,
      ports: {
        get: () => ({
          config: { activeProfile: "local", language: "en" },
          runtimeV2Checkpoints: { t: rt.createRuntimeV2Checkpoint({ aggregate, revision: 1, updatedAt: 1 }) },
        }),
        context: {
          turnId: "t", runWorkspace: "", runSessionKey: "s", semanticIntent: semantic, phaseLanguage: "en",
          turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
          ...contextExtra,
        },
        live: {},
      },
      command: { kind: "request_model", phase: "observing", run, idempotencyKey: "cmd", payload: { mode: "execute" } },
    };
  };

  const available = runtimeV2ToolDefinitions({ webSearchEnabled: false }, spriteSkillByFlag);
  const scriptWs = makePorts({ runWorkspace: "/repo", skillCatalog: spriteSkillByFlag }, admit({ runWorkspace: "/repo", skillCatalog: spriteSkillByFlag }));
  const scriptWsTools = selectRuntimeV2ProviderToolDefinitions({ ports: scriptWs.ports, command: scriptWs.command, available }).map(t => t.function.name);
  assert.ok(scriptWsTools.includes("run_command"));
  assert.ok(scriptWsTools.includes("write_file"));

  const pureArtifactWs = makePorts({ runWorkspace: "/repo" }, { kind: "requested_operation", channel: "artifact" });
  const pureArtifactTools = selectRuntimeV2ProviderToolDefinitions({ ports: pureArtifactWs.ports, command: pureArtifactWs.command, available }).map(t => t.function.name);
  assert.ok(pureArtifactTools.includes("create_artifact"));
  assert.ok(!pureArtifactTools.includes("list_directory"));
  assert.ok(!pureArtifactTools.includes("read_file"));
  assert.ok(!pureArtifactTools.includes("tool_search"));

  const readArtifactWs = makePorts(
    { runWorkspace: "/repo", semanticIntent: { ...semantic, requiredCapabilities: ["workspace_read"] } },
    { kind: "requested_operation", channel: "artifact" },
  );
  const readArtifactTools = selectRuntimeV2ProviderToolDefinitions({ ports: readArtifactWs.ports, command: readArtifactWs.command, available }).map(t => t.function.name);
  assert.ok(readArtifactTools.includes("read_file"));
  assert.ok(readArtifactTools.includes("create_artifact"));

  const mentionedArtifactWs = makePorts(
    {
      runWorkspace: "/repo",
      turnInputContextSignals: { imageParts: 0, mentionedFilePaths: ["README.md"], attachedFilePaths: [], subagentPreference: "unspecified" },
    },
    { kind: "requested_operation", channel: "artifact" },
  );
  assert.ok(selectRuntimeV2ProviderToolDefinitions({ ports: mentionedArtifactWs.ports, command: mentionedArtifactWs.command, available })
    .some(t => t.function.name === "read_file"));

  const offlineScript = makePorts({ runWorkspace: "", skillCatalog: spriteSkillByFlag }, { kind: "requested_operation", channel: "artifact" });
  const offlineTools = selectRuntimeV2ProviderToolDefinitions({ ports: offlineScript.ports, command: offlineScript.command, available });
  const msg = buildRuntimeV2DecisionInstruction({
    command: offlineScript.command, aggregate: offlineScript.aggregate, tools: offlineTools, coverage: [],
    sourceOnlyFrontier: false, actionWindow: null, preferredValidation: "", approvedPlan: null,
    hasExplicitScriptSkill: true, editorInstruction: "", editorDiagnosticRepair: false, projectValidationReceipt: "",
    executionContract: null, executionContractAdvance: { required: false, pendingTargets: [] },
    validationCorrection: { active: false, diagnosticSourceHints: [], validationCommandUnavailable: false, validationDependencyMissing: false, automaticDiagnostic: false, validationDiagnosticDelta: null, failedValidationCommand: "", failedValidationCwd: "" },
    projectValidationCommands: [], structuredActionRequired: false, phaseLanguage: "en", gameViewInstruction: () => "",
  });
  assert.match(String(msg.content), /report the missing capability honestly/i);
  assert.doesNotMatch(String(msg.content), /For pixel art send one static PixelSpec JSON string/);
});

test("workspace artifact turn escapes dynamically after load_skill loads a script-backed Skill while Global Chat stays confined", () => {
  const { listImplicitExecutableSkillSummaries } = load("src/lib/agentSkills.ts");
  const { artifactScopeDenial } = load("src/store/runtime/executionArtifactScope.ts");
  const { runtimeV2CommandTaskReadyForConclusion } = load("src/lib/runtime/completion.ts");
  const rt = load("src/lib/runtime/index.ts");

  const spriteCatalog = {
    entries: [{
      id: "personal:sprite", name: "generate2dsprite", description: "Generate sprites via route_media.py.",
      content: "Run scripts/forge_doctor.py", source: "personal", version: "11111111",
      entryPath: "/home/.agents/skills/generate2dsprite/SKILL.md",
      basePath: "/home/.agents/skills/generate2dsprite",
      hasExecutableScripts: true,
      supportingFiles: ["/home/.agents/skills/generate2dsprite/scripts/master_still.py"],
      allowImplicitInvocation: true,
    }],
    explicitSkillIds: [], warnings: [], loadedAt: 1,
  };
  assert.deepEqual(Object.keys(listImplicitExecutableSkillSummaries(spriteCatalog)), ["generate2dsprite"]);

  const run = { turnId: "t-dyn", runId: "r-dyn", sessionKey: "s", sessionEpoch: "e", attemptId: "a", parentRunId: null };
  const buildAgg = (workspaceKey, extraEvents = []) => {
    let state = rt.transition(null, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "e0", at: 1, run,
      turn: { turnId: "t-dyn", sessionKey: "s", sessionEpoch: "e", workspaceKey, clientSubmissionId: "sub" },
      strategy: "execute", objective: "Draw a knight sprite", constraints: [], acceptanceCriteria: [],
      completionRequirement: { kind: "requested_operation", channel: "artifact" },
    });
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "e1", at: 2, run, phase: "observing" });
    for (const ev of extraEvents) {
      state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...ev, sequence: state.nextSequence, eventId: `e${state.nextSequence}`, at: state.nextSequence + 2, run });
    }
    return state;
  };
  const loadEvents = [
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-skill", payload: { toolName: "load_skill", toolCallId: "k-skill", arguments: { skill_id: "personal:sprite" } } },
    },
    {
      type: "tool.completed",
      idempotencyKey: "k-skill",
      status: "succeeded",
      effectKind: "observation",
      evidence: [{ id: "ev-skill", kind: "tool", target: "personal:sprite", version: "sha256-skill" }],
      presentation: { toolName: "load_skill", target: "personal:sprite" },
      modelContent: JSON.stringify({ type: "skill.loaded", id: "personal:sprite" }),
    },
  ];
  const mutationEvents = [
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-write", payload: { toolName: "write_file", toolCallId: "k-write", arguments: { path: "art/knight.json" } } },
    },
    {
      type: "tool.completed",
      idempotencyKey: "k-write",
      status: "succeeded",
      effectKind: "workspace_change",
      evidence: [{ id: "ev-write", kind: "mutation", target: "art/knight.json", version: "sha256-w" }],
      presentation: { toolName: "write_file", target: "art/knight.json" },
    },
  ];

  const available = runtimeV2ToolDefinitions({ webSearchEnabled: false }, spriteCatalog);
  const wsAgg = buildAgg("/repo", [...loadEvents, ...mutationEvents]);
  const wsPorts = {
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: wsAgg, revision: wsAgg.nextSequence, updatedAt: wsAgg.updatedAt }) } }),
    context: {
      turnId: "t-dyn", runWorkspace: "/repo", runSessionKey: "s", semanticIntent: semantic, phaseLanguage: "en",
      skillCatalog: spriteCatalog,
      turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
    },
    live: { messages: [] },
  };
  const wsTools = selectRuntimeV2ProviderToolDefinitions({
    ports: wsPorts,
    command: { kind: "request_model", phase: "observing", run, idempotencyKey: "cmd", payload: { mode: "execute" } },
    available,
  }).map((t) => t.function.name);
  assert.ok(wsTools.includes("create_artifact"));
  assert.ok(wsTools.includes("run_command"));
  assert.ok(wsTools.includes("write_file"));
  assert.equal(artifactScopeDenial(wsPorts, "run_command", "built_in"), undefined);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(wsAgg), true);

  const globalAgg = buildAgg("__MAIN_GLOBAL_CHAT__:1", [...loadEvents, ...mutationEvents]);
  const globalPorts = {
    ...wsPorts,
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: globalAgg, revision: globalAgg.nextSequence, updatedAt: globalAgg.updatedAt }) } }),
    context: { ...wsPorts.context, runWorkspace: "", fullAccess: false },
  };
  const globalTools = selectRuntimeV2ProviderToolDefinitions({
    ports: globalPorts,
    command: { kind: "request_model", phase: "observing", run, idempotencyKey: "cmd-g", payload: { mode: "execute" } },
    available,
  }).map((t) => t.function.name);
  assert.ok(!globalTools.includes("run_command"));
  assert.ok(artifactScopeDenial(globalPorts, "run_command", "built_in"));
  assert.equal(runtimeV2CommandTaskReadyForConclusion(globalAgg), false);
});
