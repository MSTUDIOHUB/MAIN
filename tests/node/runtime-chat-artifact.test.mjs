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

async function runAttachmentTurn(image) {
  const calls = image?.calls ?? [
    ["load_skill", { skill_id: "panel:pixel" }],
    ["create_artifact", { name: "token.png", content: "{}" }],
    ["create_artifact", { name: "token.png", content: JSON.stringify(spec) }],
  ];
  const scope = "__MAIN_GLOBAL_CHAT__", sessionKey = scope + ":1";
  const abort = new AbortController(), requests = [];
  const settings = () => ({ provider: "OMLX", apiProtocol: "openai", toolProtocol: "native", model: "fixture", contextLimit: 32768 });
  const modules = createTsModuleLoader({
    ...image?.modules,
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
          const content = image ? "The local landscape.png is attached." : "The code-drawn token.png is attached.";
          callbacks.onToken(content);
          return { content, semanticContent: content, toolCalls: [], finishReason: "stop", usage: {} };
        }
        return { content: "", toolCalls: [{ id: "call-" + requests.length, name: next[0], arguments: JSON.stringify(next[1]) }],
          finishReason: "tool_calls", usage: {} };
      },
    },
  });
  let id = 0;
  let state = { config: { activeProfile: "local", language: "en", local: { provider: "OMLX", model: "fixture", imageModel: image?.model, toolProtocol: "native" }, sessionRecordingEnabled: false },
    currentWorkspace: "", currentSessionId: 1, webSearchEnabled: false,
    sessionsByWorkspace: { [scope]: [{ id: 1, planLifecycleEpoch: "epoch", recordingDisabled: true, messages: [] }] },
    conversationTurns: [{ id: "turn", title: "Pixel sprite", userPrompt: request, status: "executing", blockIds: [] }],
    runtimeV2Checkpoints: {}, currentTurnId: "turn", taskFlow: [], runtimeEvents: [], agentMessages: [], _nextTaskId: () => ++id,
    harnessRunMarker: { sessionKey, turnId: "turn", runId: "run", status: "running" },
    currentTurnExecutionConsent: { turnId: "turn", granted: false }, autoApproveTools: false, skills: [],
  };
  const skillCatalog = image ? null : { entries: [{ id: "panel:pixel", name: "pixel", description: "Pixel drawings", content: "Render PixelSpec.", source: "panel",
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
  return { requests, state, aggregate: state.runtimeV2Checkpoints.turn.aggregate, modules, context };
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
  const { authorizationFor } = load("src/store/runtime/executionAuthorizationContext.ts");
  const { artifactScopeDenial } = load("src/store/runtime/executionArtifactScope.ts");
  const { runtimeV2CommandTaskReadyForConclusion, runtimeV2NaturalConclusionReady } = load("src/lib/runtime/completion.ts");
  const rt = load("src/lib/runtime/index.ts");
  const SHA_A = `sha256-${"a".repeat(64)}`;
  const SHA_B = `sha256-${"b".repeat(64)}`;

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

  const runFor = (sessionKey = "s", turnId = "t-dyn") => ({
    turnId, runId: "r-dyn", sessionKey, sessionEpoch: "e", attemptId: "a", parentRunId: null,
  });
  const buildAgg = (workspaceKey, sessionKey = "s", extraEvents = [], opts = {}) => {
    const run = runFor(sessionKey, "t-dyn");
    let state = rt.transition(null, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "e0", at: 1, run,
      turn: { turnId: "t-dyn", sessionKey, sessionEpoch: "e", workspaceKey, clientSubmissionId: "sub" },
      strategy: "execute", objective: "Draw a knight sprite", constraints: [],
      acceptanceCriteria: opts.acceptanceCriteria ?? [],
      ...(opts.acceptanceCriterionIds ? { acceptanceCriterionIds: opts.acceptanceCriterionIds } : {}),
      ...(opts.acceptanceEvidenceRequirements ? { acceptanceEvidenceRequirements: opts.acceptanceEvidenceRequirements } : {}),
      completionRequirement: { kind: "requested_operation", channel: "artifact" },
    });
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "e1", at: 2, run, phase: "observing" });
    for (const ev of extraEvents) {
      state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...ev, sequence: state.nextSequence, eventId: `e${state.nextSequence}`, at: state.nextSequence + 2, run });
    }
    return state;
  };
  const makeLoadEvents = (run, overrides = {}) => [
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-skill", payload: { toolName: "load_skill", toolCallId: "k-skill", arguments: { skill_id: overrides.skillId ?? "personal:sprite" } } },
    },
    {
      type: "tool.completed",
      idempotencyKey: "k-skill",
      status: overrides.status ?? "succeeded",
      effectKind: "observation",
      evidence: [{ id: "ev-skill", kind: "tool", target: overrides.skillId ?? "personal:sprite", version: "sha256-skill" }],
      presentation: { toolName: "load_skill", target: overrides.skillId ?? "personal:sprite" },
      modelContent: JSON.stringify({ type: overrides.contentType ?? "skill.loaded", id: overrides.skillId ?? "personal:sprite" }),
      ...(overrides.skillLoad === null
        ? {}
        : overrides.skillLoad !== undefined
          ? { skillLoad: overrides.skillLoad }
          : {
              skillLoad: {
                skillId: overrides.skillId ?? "personal:sprite",
                hasExecutableScripts: overrides.hasExecutableScripts ?? true,
                executionAccess: overrides.executionAccess ?? "workspace",
              },
            }),
    },
  ];
  const makeWriteEvents = (run, target = "art/knight.json", version = SHA_A) => [
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-write", payload: { toolName: "write_file", toolCallId: "k-write", arguments: { path: target } } },
    },
    {
      type: "tool.completed",
      idempotencyKey: "k-write",
      status: "succeeded",
      effectKind: "workspace_change",
      evidence: [{ id: "ev-write", kind: "mutation", target, version }],
      presentation: { toolName: "write_file", target },
    },
  ];

  const available = runtimeV2ToolDefinitions({ webSearchEnabled: false }, spriteCatalog);
  const wsRun = runFor("s");
  const wsAgg = buildAgg("/repo", "s", [...makeLoadEvents(wsRun, { executionAccess: "workspace" }), ...makeWriteEvents(wsRun)]);
  const wsPorts = {
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: wsAgg, revision: wsAgg.nextSequence, updatedAt: wsAgg.updatedAt }) } }),
    context: {
      turnId: "t-dyn", runWorkspace: "/repo", runSessionKey: "s", runSessionId: 1, runSessionEpoch: "e", runScopeKey: "/repo",
      semanticIntent: semantic, phaseLanguage: "en",
      skillCatalog: spriteCatalog,
      turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
    },
    live: { messages: [] },
  };
  const wsTools = selectRuntimeV2ProviderToolDefinitions({
    ports: wsPorts,
    command: { kind: "request_model", phase: "observing", run: wsRun, idempotencyKey: "cmd", payload: { mode: "execute" } },
    available,
  }).map((t) => t.function.name);
  assert.ok(wsTools.includes("create_artifact"));
  assert.ok(wsTools.includes("run_command"));
  assert.ok(wsTools.includes("write_file"));
  assert.equal(artifactScopeDenial(wsPorts, "run_command", "built_in"), undefined);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(wsAgg), true);
  assert.equal(runtimeV2NaturalConclusionReady(wsAgg), true);

  // Unprivileged Global Chat stays confined.
  const globalKey = "__MAIN_GLOBAL_CHAT__:1";
  const gRun = runFor(globalKey);
  const globalAggConfined = buildAgg("__MAIN_GLOBAL_CHAT__", globalKey, [...makeLoadEvents(gRun, { executionAccess: "none" }), ...makeWriteEvents(gRun)]);
  const globalPorts = {
    ...wsPorts,
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: globalAggConfined, revision: globalAggConfined.nextSequence, updatedAt: globalAggConfined.updatedAt }) } }),
    context: { ...wsPorts.context, runWorkspace: "", runScopeKey: "__MAIN_GLOBAL_CHAT__", runSessionKey: globalKey, fullAccess: false },
  };
  const globalTools = selectRuntimeV2ProviderToolDefinitions({
    ports: globalPorts,
    command: { kind: "request_model", phase: "observing", run: gRun, idempotencyKey: "cmd-g", payload: { mode: "execute" } },
    available,
  }).map((t) => t.function.name);
  assert.ok(!globalTools.includes("run_command"));
  assert.ok(artifactScopeDenial(globalPorts, "run_command", "built_in"));
  assert.equal(runtimeV2CommandTaskReadyForConclusion(globalAggConfined), false);
  assert.equal(runtimeV2NaturalConclusionReady(globalAggConfined), false);

  // Authorized Global Chat with Full Access matches Workspace on both tool visibility and completion.
  const makeFullAccessState = (agg, fullAccess = true) => ({
    config: { activeProfile: "local", language: "en" },
    fullAccess,
    autoApproveTools: fullAccess,
    currentWorkspace: "",
    currentSessionId: 1,
    sessionsByWorkspace: { "__MAIN_GLOBAL_CHAT__": [{ id: 1, planLifecycleEpoch: "e" }] },
    harnessRunMarker: { sessionKey: globalKey, turnId: "t-dyn", runId: gRun.runId, status: "running" },
    runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: agg, revision: agg.nextSequence, updatedAt: agg.updatedAt }) },
  });
  const globalAuthAgg = buildAgg("__MAIN_GLOBAL_CHAT__", globalKey, [
    ...makeLoadEvents(gRun, { executionAccess: "full_access" }),
    ...makeWriteEvents(gRun),
  ]);
  const globalAuthPorts = {
    ...wsPorts,
    get: () => makeFullAccessState(globalAuthAgg, true),
    context: {
      ...wsPorts.context,
      runWorkspace: "",
      runScopeKey: "__MAIN_GLOBAL_CHAT__",
      runSessionKey: globalKey,
      runSessionId: 1,
      runSessionEpoch: "e",
      globalChatRoot: "/tmp/global-chat-1",
      fullAccess: true,
      runtimeRunIntent: "execute",
    },
  };
  const globalAuthCmd = { kind: "request_model", phase: "observing", run: gRun, idempotencyKey: "cmd-ga", payload: { mode: "execute" } };
  const globalAuthTools = selectRuntimeV2ProviderToolDefinitions({
    ports: globalAuthPorts,
    command: globalAuthCmd,
    available,
    capabilityRegistry: authorizationFor(globalAuthPorts).capabilityRegistry,
  }).map((t) => t.function.name);
  assert.ok(globalAuthTools.includes("run_command"));
  assert.equal(artifactScopeDenial(globalAuthPorts, "run_command", "built_in", globalAuthCmd), undefined);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(globalAuthAgg), true);
  assert.equal(runtimeV2NaturalConclusionReady(globalAuthAgg), true);

  // Revoking Full Access immediately re-confines tool visibility and scope gate,
  // while historical verified delivery still explains already-completed results after cold restore.
  const revokedPorts = { ...globalAuthPorts, get: () => makeFullAccessState(globalAuthAgg, false), live: { messages: [] } };
  const revokedTools = selectRuntimeV2ProviderToolDefinitions({
    ports: revokedPorts,
    command: globalAuthCmd,
    available,
    capabilityRegistry: authorizationFor(revokedPorts).capabilityRegistry,
  }).map((t) => t.function.name);
  assert.ok(!revokedTools.includes("run_command"));
  assert.ok(artifactScopeDenial(revokedPorts, "run_command", "built_in", globalAuthCmd));
  const serialized = rt.serializeRuntimeV2CheckpointMap({ "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: globalAuthAgg, revision: globalAuthAgg.nextSequence, updatedAt: globalAuthAgg.updatedAt }) });
  const restoredGlobalAgg = rt.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(serialized["t-dyn"]))).aggregate;
  assert.equal(runtimeV2CommandTaskReadyForConclusion(restoredGlobalAgg), true);

  // Fake short version ("sha256-w") and executable-only script writes MUST NOT satisfy completion.
  assert.equal(runtimeV2CommandTaskReadyForConclusion(buildAgg("/repo", "s", [...makeLoadEvents(wsRun), ...makeWriteEvents(wsRun, "art/knight.json", "sha256-w")])), false);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(buildAgg("/repo", "s", [...makeLoadEvents(wsRun), ...makeWriteEvents(wsRun, "scripts/gen.py", SHA_A)])), false);

  // Non-script skill or wrong/failed skill ID cannot unlock tools or satisfy completion.
  const nonScriptAgg = buildAgg("/repo", "s", [...makeLoadEvents(wsRun, { hasExecutableScripts: false }), ...makeWriteEvents(wsRun)]);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(nonScriptAgg), false);
  const failedSkillAgg = buildAgg("/repo", "s", [...makeLoadEvents(wsRun, { status: "failed" }), ...makeWriteEvents(wsRun)]);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(failedSkillAgg), false);
  const wrongSkillAgg = buildAgg("/repo", "s", [...makeLoadEvents(wsRun, { skillId: "personal:unknown", skillLoad: null }), ...makeWriteEvents(wsRun)]);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(wrongSkillAgg), false);
  const forgedWrongSkillAgg = buildAgg("/repo", "s", [...makeLoadEvents(wsRun, { skillId: "personal:unknown" }), ...makeWriteEvents(wsRun)]);
  const wrongSkillPorts = {
    ...wsPorts,
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: forgedWrongSkillAgg, revision: forgedWrongSkillAgg.nextSequence, updatedAt: forgedWrongSkillAgg.updatedAt }) } }),
  };
  assert.ok(!selectRuntimeV2ProviderToolDefinitions({ ports: wrongSkillPorts, command: { kind: "request_model", phase: "observing", run: wsRun, idempotencyKey: "cmd-ws", payload: { mode: "execute" } }, available }).some(t => t.function.name === "run_command"));
  assert.ok(artifactScopeDenial(wrongSkillPorts, "run_command", "built_in"));
  const nonScriptPorts = {
    ...wsPorts,
    get: () => ({ config: { activeProfile: "local", language: "en" }, runtimeV2Checkpoints: { "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: nonScriptAgg, revision: nonScriptAgg.nextSequence, updatedAt: nonScriptAgg.updatedAt }) } }),
  };
  assert.ok(!selectRuntimeV2ProviderToolDefinitions({ ports: nonScriptPorts, command: { kind: "request_model", phase: "observing", run: wsRun, idempotencyKey: "cmd-ns", payload: { mode: "execute" } }, available }).some(t => t.function.name === "run_command"));
  assert.ok(artifactScopeDenial(nonScriptPorts, "run_command", "built_in"));

  // Arbitrary exitCode=0 command WITHOUT verified output file fails in BOTH Workspace and Global Chat.
  const runCmdEvent = (run, cmd, extra = {}) => [
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-cmd", payload: { toolName: "run_command", toolCallId: "k-cmd", arguments: { command: cmd } } },
    },
    {
      type: "tool.completed",
      idempotencyKey: "k-cmd",
      status: extra.status ?? "succeeded",
      effectKind: extra.effectKind ?? "external_operation",
      evidence: [{ id: "ev-cmd", kind: "tool", target: cmd, version: SHA_B }],
      presentation: { toolName: "run_command", target: cmd },
      ...(extra.commandArtifact ? { commandArtifact: extra.commandArtifact } : {}),
    },
  ];
  for (const [ws, sk, access] of [["/repo", "s", "workspace"], ["__MAIN_GLOBAL_CHAT__", globalKey, "full_access"]]) {
    const r = runFor(sk);
    const bareCmd = buildAgg(ws, sk, [...makeLoadEvents(r, { executionAccess: access }), ...runCmdEvent(r, "python scripts/gen.py --out art/out.png")]);
    assert.equal(runtimeV2CommandTaskReadyForConclusion(bareCmd), false);
    assert.equal(runtimeV2NaturalConclusionReady(bareCmd), false);

    const failedCmd = buildAgg(ws, sk, [...makeLoadEvents(r, { executionAccess: access }), ...runCmdEvent(r, "python scripts/gen.py --out art/out.png", { status: "failed" })]);
    assert.equal(runtimeV2CommandTaskReadyForConclusion(failedCmd), false);

    const probeCmd = buildAgg(ws, sk, [...makeLoadEvents(r, { executionAccess: access }), ...runCmdEvent(r, "ls art/")]);
    assert.equal(runtimeV2CommandTaskReadyForConclusion(probeCmd), false);

    const verifiedCmd = buildAgg(ws, sk, [
      ...makeLoadEvents(r, { executionAccess: access }),
      ...runCmdEvent(r, "python scripts/gen.py --out art/out.png", {
        commandArtifact: { path: "art/out.png", previousVersion: "deleted", version: SHA_B },
      }),
    ]);
    assert.equal(runtimeV2CommandTaskReadyForConclusion(verifiedCmd), true);
    assert.equal(runtimeV2NaturalConclusionReady(verifiedCmd), true);

    // Executable script write followed by verified commandArtifact output succeeds;
    // writing script without subsequent deliverable fails.
    const scriptThenOutput = buildAgg(ws, sk, [
      ...makeLoadEvents(r, { executionAccess: access }),
      ...makeWriteEvents(r, "scripts/gen.py", SHA_A),
      ...runCmdEvent(r, "python scripts/gen.py --out art/out.png", {
        commandArtifact: { path: "art/out.png", previousVersion: "deleted", version: SHA_B },
      }),
    ]);
    assert.equal(runtimeV2CommandTaskReadyForConclusion(scriptThenOutput), true);
  }

  // Valid create_artifact with matching digest succeeds; mismatched digest fails.
  const { artifact } = createChatArtifact({ name: "coin.png", content: JSON.stringify(spec) });
  const { sha256Hex } = load("src/lib/sha256.ts");
  const goodArt = buildAgg("__MAIN_GLOBAL_CHAT__", globalKey, [
    { type: "command.scheduled", command: { kind: "execute_tool", phase: "observing", run: gRun, idempotencyKey: "k-art", payload: { toolName: "create_artifact", toolCallId: "k-art", arguments: { name: "coin.png", content: "{}" } } } },
    { type: "tool.completed", idempotencyKey: "k-art", status: "succeeded", effectKind: "observation", evidence: [{ id: "ev-a", kind: "tool", target: "coin.png", version: `sha256-${sha256Hex(artifact.dataUrl)}` }], presentation: { toolName: "create_artifact", target: "coin.png", artifact } },
  ]);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(goodArt), true);
  const badArt = buildAgg("__MAIN_GLOBAL_CHAT__", globalKey, [
    { type: "command.scheduled", command: { kind: "execute_tool", phase: "observing", run: gRun, idempotencyKey: "k-art", payload: { toolName: "create_artifact", toolCallId: "k-art", arguments: { name: "coin.png", content: "{}" } } } },
    { type: "tool.completed", idempotencyKey: "k-art", status: "succeeded", effectKind: "observation", evidence: [{ id: "ev-a", kind: "tool", target: "coin.png", version: SHA_A }], presentation: { toolName: "create_artifact", target: "coin.png", artifact } },
  ]);
  assert.equal(runtimeV2CommandTaskReadyForConclusion(badArt), false);

  // Appearance requirement ("image") stays false until a valid passing inspect_images review is recorded,
  // and remains true after cold restore.
  const imgDigest = "c".repeat(64);
  const baseImgAgg = buildAgg("/repo", "s", [
    ...makeLoadEvents(wsRun, { executionAccess: "workspace" }),
    ...makeWriteEvents(wsRun, "art/knight.png", SHA_A),
  ], {
    acceptanceCriteria: ["Draw a knight sprite", "Clean silhouette"],
    acceptanceCriterionIds: ["criterion-user-objective", "direct-outcome-1"],
    acceptanceEvidenceRequirements: [null, "image"],
  });
  assert.equal(runtimeV2CommandTaskReadyForConclusion(baseImgAgg), false);

  let withImgReview = rt.transition(baseImgAgg, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: baseImgAgg.nextSequence, eventId: "ev-insp-cmd", at: 20, run: wsRun,
    type: "command.scheduled", command: { kind: "execute_tool", phase: "observing", run: wsRun, idempotencyKey: "k-insp", payload: { toolName: "inspect_images", toolCallId: "c-insp", arguments: { paths: ["art/knight.png"] } } },
  });
  withImgReview = rt.transition(withImgReview, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withImgReview.nextSequence, eventId: "ev-insp-res", at: 21, run: wsRun,
    type: "tool.completed", idempotencyKey: "k-insp", status: "succeeded", effectKind: "observation",
    evidence: [{ id: "ev-i", kind: "tool", target: "art/knight.png", version: imgDigest }],
    presentation: { toolName: "inspect_images", target: "art/knight.png" },
  });
  withImgReview = rt.transition(withImgReview, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withImgReview.nextSequence, eventId: "ev-prov-cmd", at: 22, run: wsRun,
    type: "command.scheduled", command: { kind: "request_model", phase: "observing", run: wsRun, idempotencyKey: "k-prov", payload: { mode: "execute" } },
  });
  withImgReview = rt.transition(withImgReview, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withImgReview.nextSequence, eventId: "ev-prov-res", at: 23, run: wsRun,
    type: "provider.responded", idempotencyKey: "k-prov",
    result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "c-rev", name: "inspect_images", arguments: { paths: ["art/knight.png"], review: { verdict: "pass", findings: "Silhouette is clean." }, criterion_ids: ["direct-outcome-1"] } }] },
  });
  const authorityDigest = rt.runtimeV2DirectExecuteAuthorityDigest({ turnId: "t-dyn", objective: withImgReview.objective });
  const revAuthority = {
    kind: "direct_execute", id: "t-dyn", revision: 1, digest: authorityDigest, validationId: "val-img",
    criterionIds: ["criterion-user-objective", "direct-outcome-1"],
    checkedCriterionIds: ["direct-outcome-1"],
    targetPaths: ["art/knight.png"],
  };
  withImgReview = rt.transition(withImgReview, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withImgReview.nextSequence, eventId: "ev-rev-cmd", at: 24, run: wsRun,
    type: "command.scheduled", command: { kind: "execute_validation", phase: "observing", run: wsRun, idempotencyKey: "k-rev", payload: { toolName: "inspect_images", toolCallId: "c-rev", arguments: { paths: ["art/knight.png"], review: { verdict: "pass", findings: "Silhouette is clean." }, criterion_ids: ["direct-outcome-1"] }, validationAuthority: revAuthority } },
  });
  withImgReview = rt.transition(withImgReview, {
    schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withImgReview.nextSequence, eventId: "ev-rev-res", at: 25, run: wsRun,
    type: "validation.completed", idempotencyKey: "k-rev", passed: true, authority: revAuthority,
    ...rt.deriveRuntimeV2ValidationBoundary(withImgReview, ["art/knight.png"]),
    evidence: [{ id: "ev-val-img", kind: "validation", target: "art/knight.png", version: "passed" }],
    presentation: { toolName: "inspect_images", target: "art/knight.png" },
    observations: { imageReview: { inspectionKey: "k-insp", providerKey: "k-prov", files: [{ path: "art/knight.png", digest: imgDigest }], findings: "Silhouette is clean." } },
  });
  assert.equal(runtimeV2CommandTaskReadyForConclusion(withImgReview), true);
  const restoredImg = rt.normalizeRuntimeV2Checkpoint(
    JSON.parse(JSON.stringify(rt.serializeRuntimeV2CheckpointMap({ "t-dyn": rt.createRuntimeV2Checkpoint({ aggregate: withImgReview, revision: withImgReview.nextSequence, updatedAt: withImgReview.updatedAt }) })["t-dyn"])),
  ).aggregate;
  assert.equal(runtimeV2CommandTaskReadyForConclusion(restoredImg), true);
});

test("production tool port attaches replayable skillLoad receipt for load_skill", async () => {
  const { createRuntimeV2ToolPort } = load("src/store/runtime/executionToolPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");
  const rt = load("src/lib/runtime/index.ts");

  const catalog = {
    entries: [
      {
        id: "personal:script-skill", name: "script-skill", description: "Has script", content: "Run script",
        source: "personal", version: "v1", entryPath: "/s/script/SKILL.md", basePath: "/s/script",
        hasExecutableScripts: true, supportingFiles: ["/s/script/scripts/run.py"], allowImplicitInvocation: true,
      },
      {
        id: "personal:text-skill", name: "text-skill", description: "Text only", content: "Read prose",
        source: "personal", version: "v1", entryPath: "/s/text/SKILL.md", basePath: "/s/text",
        hasExecutableScripts: false, supportingFiles: [], allowImplicitInvocation: true,
      },
    ],
    explicitSkillIds: [], warnings: [], loadedAt: 1,
  };

  async function runLoadSkill({ workspace, fullAccess, args }) {
    const scopeKey = workspace || "__MAIN_GLOBAL_CHAT__";
    const sessionKey = workspace ? `${workspace}:1` : "__MAIN_GLOBAL_CHAT__:1";
    const run = { turnId: "t-sl", runId: "r-sl", sessionKey, sessionEpoch: "e", attemptId: "a", parentRunId: null };
    let state = rt.transition(null, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "e0", at: 1, run,
      turn: { turnId: "t-sl", sessionKey, sessionEpoch: "e", workspaceKey: scopeKey, clientSubmissionId: "sub" },
      strategy: "execute", objective: "Load skill", constraints: [], acceptanceCriteria: [],
      completionRequirement: { kind: "requested_operation", channel: "artifact" },
    });
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "e1", at: 2, run, phase: "observing" });
    const command = { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-ls", payload: { toolName: "load_skill", toolCallId: "c-ls", arguments: args } };
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "command.scheduled", sequence: 2, eventId: "e2", at: 3, run, command });
    const ports = {
      get: () => ({
        config: { activeProfile: "local", language: "en" },
        fullAccess,
        autoApproveTools: fullAccess,
        currentWorkspace: workspace,
        currentSessionId: 1,
        sessionsByWorkspace: { [scopeKey]: [{ id: 1, planLifecycleEpoch: "e" }] },
        harnessRunMarker: { sessionKey, turnId: "t-sl", runId: "r-sl", status: "running" },
        runtimeV2Checkpoints: { "t-sl": rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) },
      }),
      context: {
        turnId: "t-sl", runWorkspace: workspace, runScopeKey: scopeKey, runSessionKey: sessionKey, runSessionId: 1, runSessionEpoch: "e",
        globalChatRoot: workspace ? undefined : "/tmp/g1", fullAccess, runtimeRunIntent: "execute",
        phaseLanguage: "en", skillCatalog: catalog,
      },
      live: createRuntimeV2LiveExecutionState(),
      now: () => 10,
      nextId: (scope) => `${scope}-1`,
      logStoreEvent() {},
    };
    const toolPort = createRuntimeV2ToolPort(ports);
    return toolPort.execute({ command, signal: new AbortController().signal });
  }

  const wsScript = await runLoadSkill({ workspace: "/repo", fullAccess: false, args: { skill_id: "personal:script-skill" } });
  assert.deepEqual(wsScript.skillLoad, { skillId: "personal:script-skill", hasExecutableScripts: true, executionAccess: "workspace" });

  const globalFull = await runLoadSkill({ workspace: "", fullAccess: true, args: { skill_id: "personal:script-skill" } });
  assert.deepEqual(globalFull.skillLoad, { skillId: "personal:script-skill", hasExecutableScripts: true,
    executionAccess: "full_access", globalChatRoot: "/tmp/g1" });

  const globalNone = await runLoadSkill({ workspace: "", fullAccess: false, args: { skill_id: "personal:script-skill" } });
  assert.deepEqual(globalNone.skillLoad, { skillId: "personal:script-skill", hasExecutableScripts: true, executionAccess: "none" });

  const wsText = await runLoadSkill({ workspace: "/repo", fullAccess: false, args: { skill_id: "personal:text-skill" } });
  assert.deepEqual(wsText.skillLoad, { skillId: "personal:text-skill", hasExecutableScripts: false, executionAccess: "workspace" });

  const listOnly = await runLoadSkill({ workspace: "/repo", fullAccess: false, args: { operation: "list" } });
  assert.equal(listOnly.skillLoad, undefined);
});

test("escaped artifact instructions drop PixelSpec confinement, keep Full Access, and surface prior partial length truncation", () => {
  const { buildRuntimeV2DecisionInstruction } = load("src/store/runtime/executionNextRequestBudget.ts");
  const rt = load("src/lib/runtime/index.ts");
  const SHA_A = `sha256-${"a".repeat(64)}`;
  const run = { turnId: "t-esc", runId: "r-esc", sessionKey: "s", sessionEpoch: "e", attemptId: "a", parentRunId: null };
  const makeAgg = (extraEvents = []) => {
    let state = rt.transition(null, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "turn.admitted", sequence: 0, eventId: "e0", at: 1, run,
      turn: { turnId: "t-esc", sessionKey: "s", sessionEpoch: "e", workspaceKey: "/repo", clientSubmissionId: "sub" },
      strategy: "execute", objective: "Draw a boss sprite", constraints: [], acceptanceCriteria: [],
      completionRequirement: { kind: "requested_operation", channel: "artifact" },
    });
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "run.started", sequence: 1, eventId: "e1", at: 2, run, phase: "observing" });
    for (const ev of extraEvents) {
      state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...ev, sequence: state.nextSequence, eventId: `e${state.nextSequence}`, at: state.nextSequence + 2, run });
    }
    return state;
  };
  const command = { kind: "request_model", phase: "observing", run, idempotencyKey: "cmd", payload: { mode: "execute" } };
  const makeTool = (name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } });
  const baseInput = {
    command, coverage: [], sourceOnlyFrontier: false, actionWindow: null, preferredValidation: "", approvedPlan: null,
    editorInstruction: "", editorDiagnosticRepair: false, projectValidationReceipt: "",
    executionContract: null, executionContractAdvance: { required: false, pendingTargets: [] },
    validationCorrection: { active: false, diagnosticSourceHints: [], validationCommandUnavailable: false, validationDependencyMissing: false, automaticDiagnostic: false, validationDiagnosticDelta: null, failedValidationCommand: "", failedValidationCwd: "" },
    projectValidationCommands: [], structuredActionRequired: false, phaseLanguage: "en", gameViewInstruction: () => "",
  };

  // Escaped workspace artifact turn with Full Access unlocked after loading a script-backed Skill.
  const escapedContent = String(buildRuntimeV2DecisionInstruction({
    ...baseInput,
    aggregate: makeAgg(),
    tools: [makeTool("create_artifact"), makeTool("run_command"), makeTool("write_file")],
    fullAccess: true,
    hasLoadedScriptSkill: true,
    escapedArtifactViaScriptSkill: true,
    priorPartialLengthTruncation: { outputTokens: 32_768, toolNames: ["update_tasks"] },
  }).content);
  assert.doesNotMatch(escapedContent, /No project writes, shell or Python/);
  assert.doesNotMatch(escapedContent, /Deliver the attachment using create_artifact/);
  assert.doesNotMatch(escapedContent, /PixelSpec/);
  assert.match(escapedContent, /Workspace execution and shell tools are unlocked for the loaded Skill/);
  assert.match(escapedContent, /-o, --out or --output/);
  assert.match(escapedContent, /Full Access is on for this session/);
  assert.match(escapedContent, /finish_reason=length, 32768 output tokens/);
  assert.match(escapedContent, /update_tasks/);

  // Settled escaped artifact turn emits verified deliverable message.
  const settledAgg = makeAgg([
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-skill", payload: { toolName: "load_skill", toolCallId: "k-skill", arguments: { skill_id: "personal:sprite" } } },
    },
    {
      type: "tool.completed", idempotencyKey: "k-skill", status: "succeeded", effectKind: "observation",
      evidence: [{ id: "ev-s", kind: "tool", target: "personal:sprite", version: "sha256-s" }],
      presentation: { toolName: "load_skill", target: "personal:sprite" },
      skillLoad: { skillId: "personal:sprite", hasExecutableScripts: true, executionAccess: "workspace" },
    },
    {
      type: "command.scheduled",
      command: { kind: "execute_tool", phase: "observing", run, idempotencyKey: "k-write", payload: { toolName: "write_file", toolCallId: "k-write", arguments: { path: "art/boss.png" } } },
    },
    {
      type: "tool.completed", idempotencyKey: "k-write", status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "ev-w", kind: "mutation", target: "art/boss.png", version: SHA_A }],
      presentation: { toolName: "write_file", target: "art/boss.png" },
    },
  ]);
  const settledContent = String(buildRuntimeV2DecisionInstruction({
    ...baseInput,
    aggregate: settledAgg,
    tools: [makeTool("create_artifact"), makeTool("run_command"), makeTool("write_file")],
    hasLoadedScriptSkill: true,
    escapedArtifactViaScriptSkill: true,
  }).content);
  assert.match(settledContent, /Verified deliverable available/);

  // Confined Global Chat artifact turn with implicitly loaded script-backed Skill (no explicitSkillIds).
  const confinedImplicitContent = String(buildRuntimeV2DecisionInstruction({
    ...baseInput,
    aggregate: makeAgg(),
    tools: [makeTool("create_artifact"), makeTool("load_skill")],
    hasExplicitScriptSkill: false,
    hasLoadedScriptSkill: true,
    escapedArtifactViaScriptSkill: false,
  }).content);
  assert.match(confinedImplicitContent, /report the missing capability honestly/i);
  assert.doesNotMatch(confinedImplicitContent, /For pixel art send one static PixelSpec JSON string/);
});

test("native art in normal chat needs no skills or shell and verifies the stored PNG before delivery or reuse", async () => {
  const fixture = createChatArtifact({ name: "test.png", content: spec }).artifact;
  const assetId = load("src/lib/sha256.ts").sha256BytesHex(Buffer.from(fixture.dataUrl.split(",")[1], "base64"));
  const invoked = [];
  const raster = {
    decode: async () => ({ width: 512, height: 384 }),
    processPicture: async input => input,
    surface: () => ({ drawImage() {}, canvas: { toDataURL: () => fixture.dataUrl } }),
  };
  const args = { name: "landscape.png", prompt: "A snowy valley", width: 512, height: 384, seed: 0, steps: 6 };
  const native = { invoke: async (cmd, input) => {
    if (cmd === "get_system_memory") return null;
    invoked.push(cmd);
    if (cmd === "generate_canvas_image") {
      const r = input.request;
      assert.equal(r.modelPath, "/selected/current");
      assert.deepEqual([r.width, r.height, r.seed, r.steps, r.prompt], [512, 384, 0, 6, args.prompt]);
      return { width: r.width, height: r.height, seed: r.seed, steps: r.steps, model: "selected", dataUrl: fixture.dataUrl };
    }
    if (cmd === "ingest_canvas_image_png") return { assetId, mime: "image/png", sizeBytes: fixture.byteLength };
    if (cmd === "read_canvas_asset_content") return { assetId, mime: "image/png", dataUrl: fixture.dataUrl };
    if (cmd === "promote_canvas_asset_to_workspace") {
      assert.equal(input.overwrite, false);
      assert.equal(input.assetId, assetId);
      return input.relativePath;
    }
    throw Error("Unexpected command " + cmd);
  }};
  const { state, aggregate, requests, modules, context } = await runAttachmentTurn({
    model: "/selected/current",
    calls: [["generate_image", { ...args, modelPath: "/other" }], ["generate_image", args]],
    modules: { "@tauri-apps/api/core": native, "@tauri-apps/api/event": { listen: async () => () => {} },
      "../canvasImageData": raster, "./canvasImageData": raster },
  });
  const events = aggregate.events.filter(e => e.type === "tool.completed");
  // The provider schema may discard an unknown field before dispatch. A tool
  // reaching the renderer with that field must fail before any IPC.
  assert.equal(events.filter(e => e.status === "succeeded").length, 1);
  const success = events.find(e => e.status === "succeeded");
  const { renderImageAttachment } = modules("src/lib/chat/renderImage.ts");
  await assert.rejects(renderImageAttachment("generate_image", { ...args, modelPath: "/other" },
    state.config, new AbortController().signal), /Invalid image tool argument/);
  await assert.rejects(renderImageAttachment("generate_image", args, { local: {} },
    new AbortController().signal), /Select a local image model/);
  for (const name of ["generate_image", "edit_image", "pixelize_image", "remove_background", "segment_image"]) {
    assert.ok(requests[0].tools.includes(name), name);
  }
  for (const name of ["save_image", "run_command", "write_file", "load_skill"]) {
    assert.ok(!requests[0].tools.includes(name), name);
  }
  assert.deepEqual(invoked, ["generate_canvas_image", "ingest_canvas_image_png"]);
  assert.ok(!success.modelContent.includes("base64") && !success.modelContent.includes("/selected"));
  assert.equal(success.presentation.artifact.assetId, assetId);
  assert.equal(success.presentation.artifact.masterId, assetId);
  assert.equal(aggregate.terminalOutcome?.resultKind, "success");
  const { runtimeV2CommandTaskReadyForConclusion } = modules("src/lib/runtime/completion.ts");
  assert.equal(runtimeV2CommandTaskReadyForConclusion({ ...aggregate, events: aggregate.events.map(e => e === success ? {
    ...e, presentation: { ...e.presentation, artifact: { ...e.presentation.artifact, assetId: "e".repeat(64) } },
  } : e) }), false);
  const { imageSource, saveImageAttachment } = modules("src/store/runtime/executionImageSource.ts");
  const signal = new AbortController().signal;
  const ports = { get: () => state, context, live: { messages: [] } };
  assert.equal(await imageSource(ports, "landscape.png"), fixture.dataUrl);
  await assert.rejects(imageSource(ports, assetId));
  await assert.rejects(imageSource({ ...ports, context: { ...context, runSessionEpoch: "other" } }, "latest"));
  const save = { name: args.name, path: "art/valley.png" };
  await assert.rejects(saveImageAttachment(ports, save, signal));
  const scope = { ...ports, context: { ...context, runWorkspace: "/workspace" } };
  // A newly delivered chat preview must not evict the current source image or
  // allow the reference to be used in a different turn or session generation.
  const inspected = { ...scope, live: { ...scope.live, validationVisualCapture: { sourceTool: "chat_image" },
    inspectedImageInputs: { run: success.run, sources: new Map([["art/master.png", fixture.dataUrl]]) } } };
  assert.equal(await imageSource(inspected, "art/master.png"), fixture.dataUrl);
  await assert.rejects(imageSource(inspected, "../art/master.png"));
  for (const change of [{ runSessionEpoch: "other" }, { turnId: "other" }, { runSessionKey: "other" }]) {
    await assert.rejects(imageSource({ ...inspected, context: { ...scope.context, ...change } }, "art/master.png"));
  }
  for (const path of ["../out.png", "/escape.png", "alt.svg"]) await assert.rejects(saveImageAttachment(scope, { ...save, path }, signal));
  const result = await saveImageAttachment(scope, save, signal);
  assert.deepEqual(result.mutationVersions, [{ path: save.path, previousVersion: "deleted", version: "sha256-" + assetId }]);
});
