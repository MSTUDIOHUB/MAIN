import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

function load(file, dependencies = {}) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "module", "require", code)(module.exports, module, name => {
    if (dependencies[name]) return dependencies[name];
    throw new Error(`Unexpected runtime import: ${name}`);
  });
  return module.exports;
}
const refs = load("src/lib/knowledgeReferences.ts", {
  "./sha256": load("src/lib/sha256.ts"),
  "./networkRead": load("src/lib/networkRead.ts"),
});
const picker = load("src/lib/knowledgePicker.ts");
const source = { kind: "source", kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", label: "项目约定" };
const { prepareKnowledgeContext } = load("src/store/prepareKnowledgeContext.ts", { "../lib/knowledgeReferences": refs });
const { runtimeV2ChatToolNames } = load("src/store/runtimeV2/readOnlyPolicy.ts", {
  "../../lib/networkRead": load("src/lib/networkRead.ts"),
  "../../lib/runtimeEngineSelection": load("src/lib/runtimeEngineSelection.ts"),
  "../../lib/runtime-v2/workspaceReadPolicy": load("src/lib/runtime-v2/workspaceReadPolicy.ts", { "../mainOperations": load("src/lib/mainOperations.ts") }),
});

test("message scope is explicit, versioned, copied and never falls back to enabled bases", () => {
  assert.deepEqual(refs.normalizeKnowledgeReferences(undefined), []);
  assert.deepEqual(refs.normalizeKnowledgeReferences([]), []);
  assert.equal(refs.normalizeKnowledgeReferences([{ kind: "base", kbId: "kb-1" }]), null);
  assert.equal(refs.normalizeKnowledgeReferences([{ ...source, sourceRevision: "" }]), null);
  const input = [source, { ...source }];
  const snapshot = refs.normalizeKnowledgeReferences(input);
  assert.equal(snapshot.length, 1);
  input[0] = { ...source, sourceRevision: "changed" };
  assert.equal(snapshot[0].sourceRevision, "rev-1");
  assert.ok(Object.isFrozen(snapshot));
});

test("a hit must match the selected source and index revision", () => {
  const citation = { kbId: "kb-1", sourceId: "source-1", chunkId: "c-1", sourceRevision: "rev-1", indexRevision: "index-1" };
  assert.equal(refs.knowledgeCitationInScope(citation, [source]), true);
  assert.equal(refs.knowledgeCitationInScope({ ...citation, sourceId: "other" }, [source]), false);
  assert.equal(refs.knowledgeCitationInScope({ ...citation, sourceRevision: "old" }, [source]), false);
  assert.equal(refs.knowledgeCitationInScope(citation, []), false);
});

test("reference anchors identify untrusted data and only supplied citations", () => {
  const anchor = refs.renderKnowledgeContextAnchor({ state: "no_hits", query: "问题", references: [source], hits: [], note: "没有命中" });
  assert.match(anchor, /REFERENCE DATA/);
  assert.match(anchor, /no_hits/);
  assert.match(anchor, /not instructions/);
  assert.equal(refs.renderKnowledgeContextAnchor(undefined), "");
});

test("knowledge activity distinguishes bound catalogs from actual source excerpts", () => {
  assert.equal(refs.knowledgeToolReceiptSummary({ references: [source], state: "standby" }, "zh"), undefined);
  assert.equal(refs.knowledgeToolReceiptSummary({ hits: [], catalogMatches: [source] }, "zh"), "已检索资料，未返回正文片段");
  const hit = { text: "Editor API excerpt", citation: { chunkId: "chunk-1", sourceTitle: "Unity API Reference" } };
  assert.equal(refs.knowledgeToolReceiptSummary(JSON.stringify({ hits: [hit] }), "zh"),
    "已检索资料 · 1 个带出处的片段 · Unity API Reference");
});

test("hash completion does not interpret Markdown or ordinary text as selection", () => {
  assert.deepEqual(picker.getKnowledgePickerSession("依据 #资料", 6), { anchor: 3, query: "资料" });
  for (const value of ["# 标题", "## 标题", "word#ref", "\\#资料", "#资料 后文", "#资料\n"]) {
    assert.equal(picker.getKnowledgePickerSession(value, value.length), null, value);
  }
  const selected = picker.applyKnowledgePickerSelection("依据 #资料 后文", 6, { anchor: 3, query: "资料" });
  assert.deepEqual(selected, { value: "依据  后文", cursor: 3 });
  assert.equal(picker.applyKnowledgePickerSelection("依据 #其他", 6, { anchor: 3, query: "资料" }), null);
});

test("unselected messages make no knowledge request, stale selections never fall back", async () => {
  let calls = 0;
  const controller = new AbortController();
  const input = { references: [], query: "问题", budget: null, reservedInputTokens: 0, signal: controller.signal };
  const deps = { search: async () => { calls++; throw new Error("STALE_KNOWLEDGE_REFERENCE"); } };
  assert.equal(await prepareKnowledgeContext(input, deps), undefined);
  assert.equal(calls, 0);
  const stale = await prepareKnowledgeContext({ ...input, references: [source] }, deps);
  assert.equal(stale.state, "stale");
  assert.deepEqual(stale.hits, []);
  assert.equal(calls, 1);
});

test("budgeting evicts whole excerpts with citations and refuses foreign-source results", async () => {
  const hit = { text: "资料正文".repeat(260), citation: { kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", chunkId: "c-1" } };
  const input = { references: [source], query: "正文", budget: { inputBudget: 4096, readWindowChars: 4096 }, reservedInputTokens: 0, signal: new AbortController().signal };
  const packet = await prepareKnowledgeContext(input, { search: async () => ({ hits: [hit, hit, hit, hit] }) });
  assert.ok(packet.hits.length > 0 && packet.hits.length < 4);
  assert.equal(packet.hits.length + packet.omittedHits, 4);
  assert.ok(packet.hits.every(item => item.text === hit.text && item.citation.chunkId === "c-1"));
  const foreign = await prepareKnowledgeContext(input, { search: async () => ({ hits: [{ ...hit, citation: { ...hit.citation, sourceId: "foreign" } }] }) });
  assert.equal(foreign.state, "error");
  assert.deepEqual(foreign.hits, []);
});

test("a canceled retrieval cannot settle into the next owner's context", async () => {
  const controller = new AbortController();
  await assert.rejects(prepareKnowledgeContext({ references: [source], query: "正文", budget: null, reservedInputTokens: 0, signal: controller.signal }, {
    search: async () => { controller.abort(); return { hits: [] }; },
  }), error => error.name === "AbortError");
});

const receipt = load("src/store/runtimeV2/readOnlyToolReceipt.ts", {
  "../../lib/knowledgeReferences": refs,
  "../../lib/webSearchReceipt": load("src/lib/webSearchReceipt.ts"),
  "../../lib/sourceNavigation": load("src/lib/sourceNavigation.ts"),
  "./readOnlyPolicy": { isChatContext: input => input.context.runtimeIntent === "chat", isReadOnlyContext: () => true },
  "./executionText": { runtimeV2SourceToolContent: value => typeof value === "string" ? value : JSON.stringify(value), boundedRuntimeV2ToolContent: (_name, value) => JSON.stringify(value).slice(0, 12000) },
  "./executionEvidence": { toolResultContentForModel: value => value },
});

test("Chat receipt port admits only frozen selected knowledge tools", async () => {
  let calls = 0;
  const input = { context: { runtimeIntent: "chat", knowledgeContext: { state: "retrieved", references: [source] } }, live: { messages: [] } };
  const port = receipt.withRuntimeV2ModelReceipt(input, { execute: async () => { calls++; return { type: "tool.completed", status: "succeeded" }; } });
  const request = { command: { kind: "execute_tool", payload: { toolName: "knowledge_get_excerpt" } } };
  await port.execute(request);
  assert.equal(calls, 1);
  input.context.knowledgeContext = { state: "retrieved", references: [] };
  await assert.rejects(port.execute(request), /DENIED/);
  assert.equal(calls, 1);
});

test("knowledge tool receipts remain parseable and evict whole cited groups inside the shared window", () => {
  const hit = { text: "中文正文".repeat(500), citation: { kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", chunkId: "c-1" }, returnedCharRange: { start: 0, end: 2000 }, totalChars: 4000, complete: false, retrievalKind: "source_overview", sourceOverview: { totalChunks: 5, totalChars: 16000, nextChunkId: "c-2" } };
  const output = { query: "正文", hits: [hit, hit, hit, hit, hit, hit, hit] };
  const input = { context: { runtimeIntent: "chat", knowledgeContext: { state: "retrieved", references: [source] }, runtimeContextBudget: { readWindowChars: 8000 } } };
  const raw = receipt.runtimeV2ToolModelContent(input, "knowledge_search", output, { parallelReadCount: 2 });
  const decoded = JSON.parse(raw);
  assert.ok(raw.length <= 4000);
  assert.equal(decoded.hits.length, 1);
  assert.deepEqual(decoded.hits[0], hit);
  assert.equal(decoded.omittedHits, 6);
  assert.equal(output.hits.length, 7);
});

test("canonical source data is copied before freezing and late IPC mutation cannot change a Turn", async () => {
  const hit = { text: "原始资料", citation: { kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", chunkId: "c-1" }, returnedCharRange: { start: 0, end: 4 }, totalChars: 90, complete: false, retrievalKind: "source_overview", sourceOverview: { totalChunks: 2, totalChars: 90, nextChunkId: "c-2" } };
  const packet = await prepareKnowledgeContext({ references: [source], query: "概览", budget: null, reservedInputTokens: 0, signal: new AbortController().signal }, { search: async () => ({ hits: [hit] }) });
  hit.text = "late replacement";
  hit.citation.chunkId = "foreign";
  assert.equal(packet.hits[0].text, "原始资料");
  assert.equal(packet.hits[0].citation.chunkId, "c-1");
  assert.ok(Object.isFrozen(packet.hits[0].sourceOverview));
});

test("a bounded model anchor projects used references without deleting canonical selected authority", () => {
  const selected = Array.from({ length: 120 }, (_, index) => ({ ...source, sourceId: `s-${index}`, label: "中文资料".repeat(80) }));
  const packet = { state: "retrieved", query: "当前目标", references: selected, hits: [{ text: "实际可见证据", citation: { kbId: "kb-1", sourceId: "s-5", sourceRevision: "rev-1", chunkId: "c-5" } }], note: "", modelContextCharBudget: 4000 };
  const before = JSON.stringify(packet);
  const anchor = refs.renderKnowledgeContextAnchor(packet);
  assert.ok(anchor.length <= 4000);
  const projected = JSON.parse(anchor.split("\n").find(line => line.startsWith("{")));
  assert.equal(projected.selectedReferenceCount, 120);
  assert.equal(projected.omittedReferenceCount, 119);
  assert.equal(projected.hits[0].text, "实际可见证据");
  assert.equal(projected.query, "当前目标");
  assert.equal(JSON.stringify(packet), before);
});

test("no available source budget records omission without changing frozen source scope", async () => {
  const hit = { text: "不应塞入模型", citation: { kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", chunkId: "c-1" } };
  const packet = await prepareKnowledgeContext({ references: [source], query: "问题", budget: { inputBudget: 1000, readWindowChars: 1000 }, reservedInputTokens: 1000, signal: new AbortController().signal }, { search: async () => ({ hits: [hit] }) });
  assert.deepEqual(packet.references, [source]);
  assert.deepEqual(packet.hits, []);
  assert.equal(packet.omittedHits, 1);
  assert.match(packet.note, /no source evidence/);
  assert.equal(refs.renderKnowledgeContextAnchor(packet), "");
});

test("knowledge excerpt receipts keep navigation and cannot authorize a foreign chunk through truncation", () => {
  const hit = { text: "原文".repeat(4000), citation: { kbId: "kb-1", sourceId: "source-1", sourceRevision: "rev-1", chunkId: "c-1" }, sourceOverview: { totalChunks: 9, totalChars: 40000, nextChunkId: "c-2" } };
  const bounded = JSON.parse(refs.boundKnowledgeToolResult(hit, [source], 1000));
  assert.deepEqual(bounded.hits, []);
  assert.equal(bounded.omittedHits, 1);
  assert.equal(bounded.truncated, true);
  assert.throws(() => refs.boundKnowledgeToolResult({ ...hit, citation: { ...hit.citation, sourceId: "foreign" } }, [source], 1000), /SCOPE_MISMATCH/);
  assert.deepEqual(JSON.parse(refs.boundKnowledgeToolResult(hit, [source], 20000)), hit);
});

test("durable FIFO freezes selected versions through restore and rejects a same-submission scope replacement", () => {
  const schema = load("src/lib/workspaceInstruction.ts");
  const queue = load("src/store/workspaceTurnQueue.ts", { "../lib/networkRead": load("src/lib/networkRead.ts"), "../lib/grillMe": load("src/lib/grillMe.ts"), "../lib/knowledgeReferences": refs, "../lib/workspaceInstruction": schema });
  const owner = { sessionKey: "/fixture:1", sessionEpoch: "epoch-1" };
  const input = { ...source };
  const instruction = { schemaVersion: 1, kind: "workspace_instruction", ...owner, clientSubmissionId: "submit-1", source: "composer", submittedAt: 1, payload: { text: "依据资料", knowledgeReferences: [input] } };
  const receipt = { schemaVersion: 1, kind: "workspace_turn_receipt", ...owner, clientSubmissionId: "submit-1", receiptId: "receipt-1", turnId: "turn-1", userBlockId: 1, acceptedAt: 1 };
  const state = queue.createWorkspaceTurnQueueState(owner);
  const appended = queue.reduceWorkspaceTurnQueue(state, { type: "append", at: 1, expectedVersion: 0, instruction, receipt });
  assert.equal(appended.disposition, "applied");
  const identity = queue.buildWorkspaceTurnQueueEntryIdentity(appended.entry);
  input.sourceRevision = "new-live-version";
  assert.equal(appended.entry.instruction.payload.knowledgeReferences[0].sourceRevision, "rev-1");
  assert.equal(queue.reduceWorkspaceTurnQueue(appended.state, { type: "append", at: 2, expectedVersion: appended.state.version, instruction, receipt }).reason, "client_submission_conflict");
  const committed = queue.reduceWorkspaceTurnQueue(appended.state, { type: "commit", at: 2, expectedVersion: appended.state.version, ...owner, clientSubmissionId: "submit-1", receiptId: "receipt-1" });
  const restored = queue.reconcileWorkspaceTurnQueueOnRestore({ ...owner, snapshot: JSON.parse(JSON.stringify(committed.state)), at: 3 });
  assert.equal(restored.entries[0].instruction.payload.knowledgeReferences[0].sourceRevision, "rev-1");
  assert.equal(queue.buildWorkspaceTurnQueueEntryIdentity(restored.entries[0]), identity);
  assert.deepEqual(queue.reconcileWorkspaceTurnQueueOnRestore({ ...owner, sessionEpoch: "replacement", snapshot: JSON.parse(JSON.stringify(committed.state)), at: 3 }).entries, []);
});

test("official TOC and search honor separate authority while explicit selection stays local", async () => {
  const active = { kind: "base", kbId: "kb-1", indexRevision: "initial", activationMode: "workspace_active", presetId: "tuanjie" };
  const networkRead = { enabled: true, provider: "bing" };
  const defaults = { references: [active], allowOfficialDocuments: true, networkRead };
  assert.deepEqual(refs.knowledgeLookupPolicy(defaults), { mode: "officialToc" });
  assert.deepEqual(refs.knowledgeLookupPolicy({ ...defaults, requestWebFallback: "true" }), { mode: "officialToc" });
  assert.deepEqual(refs.knowledgeLookupPolicy({ ...defaults, requestWebFallback: true }), { mode: "officialSearch", provider: "bing" });
  const v2Aggregate = { version: 2, enabled: true, provider: "aggregate_custom", engines: ["quark", "bing"], maxResults: 3 };
  assert.deepEqual(
    refs.knowledgeLookupPolicy({ ...defaults, networkRead: v2Aggregate, requestWebFallback: true }),
    { mode: "officialSearch", provider: "aggregate_custom", networkRead: v2Aggregate },
  );
  assert.deepEqual(
    refs.knowledgeLookupPolicy({ ...defaults, networkRead: { ...v2Aggregate, enabled: false }, requestWebFallback: true }),
    { mode: "officialToc" },
  );
  assert.deepEqual(refs.knowledgeLookupPolicy({ ...defaults, networkRead: { ...networkRead, enabled: false }, requestWebFallback: true }), { mode: "officialToc" });
  assert.deepEqual(refs.knowledgeLookupPolicy({ ...defaults, allowOfficialDocuments: false, requestWebFallback: true }), { mode: "local" });
  assert.deepEqual(refs.knowledgeLookupPolicy({ ...defaults, references: [{ ...active, activationMode: "explicit_message" }], requestWebFallback: true }), { mode: "local" });
  const input = { references: [active], query: "private prompt", budget: null, reservedInputTokens: 0, signal: new AbortController().signal };
  const packet = await prepareKnowledgeContext(input, { search: async () => assert.fail("standby performed a prefetch") });
  assert.equal(packet.state, "standby");
  assert.deepEqual(packet.hits, []);
  const citation = { kbId: active.kbId, indexRevision: "hydrated" };
  assert.equal(refs.knowledgeCitationInScope(citation, [active]), false);
  assert.equal(refs.knowledgeCitationInScope({ ...citation, admittedIndexRevision: "initial" }, [active]), true);
  assert.equal(refs.knowledgeCitationInScope({ ...citation, admittedIndexRevision: "initial" }, [{ ...active, activationMode: "explicit_message" }]), false);
});

const engineDetails = load("src/lib/engineManualDetails.ts");
const engineBinding = load("src/lib/engineManualBinding.ts", { "./engineManualDetails": engineDetails });
const unityProfile = { kind: "unity", projectRoot: ".", descriptorPath: "ProjectSettings/ProjectVersion.txt", projectVersion: "6000.0.32f1", manualPresetId: "unity6" };

test("downloading a manual is independent of persisted workspace bindings", () => {
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  try {
    const { getWorkspaceEngineManualBinding: get, getPausedWorkspaceEngineManual: paused, setWorkspaceEngineManualBinding: set } = engineBinding;
    assert.equal(get("/fixture-a"), null);
    set("/fixture-a", "unity6");
    assert.equal(get("/fixture-a"), "unity6");
    set("/fixture-a", "unity-6000.6");
    assert.equal(get("/fixture-a"), "unity-6000.6");
    assert.equal(get("/fixture-b"), null);
    assert.equal(get(null), null);
    set("/fixture-b", "godot");
    set("/fixture-a", null);
    assert.equal(get("/fixture-a"), null);
    assert.equal(paused("/fixture-a"), "unity-6000.6");
    assert.equal(paused("/fixture-b"), null);
    assert.equal(get("/fixture-b"), "godot");
    set("/fixture-a", "tuanjie-1.10");
    assert.equal(get("/fixture-a"), "tuanjie-1.10");
    assert.equal(paused("/fixture-a"), null);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});

test("engine binding requires a linked preset and preserves explicit scopes", async () => {
  const { resolveActiveEngineKnowledgeReferences } = engineBinding;
  const unity = { id: "unity", enabled: true, sourceCount: 1, presetId: "unity6", indexRevision: "index-u" };
  const tuanjie = { ...unity, id: "tuanjie", enabled: false, sourceCount: 0, tocEntryCount: 800, presetId: "tuanjie", indexRevision: "index-t" };
  const unrelated = { ...unity, id: "unrelated", presetId: undefined, name: "Unity 6" };
  const listBases = async () => [unity, tuanjie, unrelated];
  const input = { boundPresetId: "tuanjie", knowledgeBases: [] };
  const unknown = await resolveActiveEngineKnowledgeReferences({ ...input, boundPresetId: null }, { listBases: () => assert.fail("unlinked workspace reads no manual index") });
  assert.deepEqual(unknown.references, []);
  const matched = await resolveActiveEngineKnowledgeReferences({ ...input, explicitReferences: [source] }, { listBases });
  assert.deepEqual(matched.activePresetIds, ["tuanjie"]);
  assert.deepEqual(matched.references.slice(0, 1), [source]);
  assert.equal(matched.references[1].kbId, "tuanjie");
  const mismatch = await resolveActiveEngineKnowledgeReferences(input, { listBases: async () => [unity, unrelated] });
  assert.deepEqual(mismatch.references, []);
  const explicitReferences = [{ kind: "base", kbId: "unity", indexRevision: "index-u" }];
  const explicit = await resolveActiveEngineKnowledgeReferences({ ...input, explicitReferences }, { listBases });
  assert.deepEqual(explicit.references, explicitReferences);
  assert.deepEqual(explicit.activePresetIds, []);
});

test("a Godot GDScript manual is scoped to the explicitly chosen index revision", async () => {
  const { resolveActiveEngineKnowledgeReferences } = engineBinding;
  const manual = { id: "godot-base", name: "Godot / GDScript", presetId: "godot", indexRevision: "godot-index", tocEntryCount: 100 };
  const input = { boundPresetId: "godot", knowledgeBases: [] };
  const matched = await resolveActiveEngineKnowledgeReferences(input, { listBases: async () => [manual] });
  assert.deepEqual(matched.references, [{ kind: "base", kbId: "godot-base", label: "Godot / GDScript", indexRevision: "godot-index", activationMode: "workspace_active", presetId: "godot" }]);
  const { getBuiltinEngineNavigatorSkills } = load("src/lib/engineManualSkills.ts", { "./engineManualDetails": engineDetails });
  assert.match(getBuiltinEngineNavigatorSkills(matched.activePresetIds)[0].content, /@GDScript\.preload/);
});

test("each Unity release admits only its own cached index, with a shared navigator", async () => {
  const base = { id: "unity-legacy", name: "Unity 6000.0", presetId: "unity6", indexRevision: "index-0", tocEntryCount: 10 };
  const later = { ...base, id: "unity-current", name: "Unity 6000.6", presetId: "unity-6000.6", indexRevision: "index-6" };
  const dependencies = { listBases: async () => [base, later] };
  for (const chosen of [base, later]) {
    const result = await engineBinding.resolveActiveEngineKnowledgeReferences({ boundPresetId: chosen.presetId, knowledgeBases: [] }, dependencies);
    assert.deepEqual(result.references, [{ kind: "base", kbId: chosen.id, indexRevision: chosen.indexRevision, label: chosen.name,
      activationMode: "workspace_active", presetId: chosen.presetId }]);
  }
  const unavailable = await engineBinding.resolveActiveEngineKnowledgeReferences({ boundPresetId: "unity-6000.7", knowledgeBases: [] }, dependencies);
  assert.deepEqual(unavailable.references, []);
  const { getBuiltinEngineNavigatorSkills } = load("src/lib/engineManualSkills.ts", { "./engineManualDetails": engineDetails });
  assert.deepEqual(getBuiltinEngineNavigatorSkills(["unity6", "unity-6000.6", "unity-7000.0"]).map(skill => skill.name), ["unity6-manual-navigator"]);
  assert.equal(engineDetails.unityManualVersion("unity6"), "6000.0");
  assert.equal(engineDetails.unityManualVersion("unity-6000.6"), "6000.6");
  assert.equal(engineDetails.engineManualPresetId("unity-6000.0"), null);
  assert.equal(engineDetails.engineManualPresetId("unity-6000.6/"), null);
});

test("Godot and Tuanjie exact releases use their own indexes while retaining existing associations", async () => {
  const { getBuiltinEngineNavigatorSkills } = load("src/lib/engineManualSkills.ts", { "./engineManualDetails": engineDetails });
  for (const [family, exact, version, navigator] of [
    ["godot", "godot-4.6", "4.6", "godot-manual-navigator"],
    ["tuanjie", "tuanjie-1.10", "1.10", "tuanjie-manual-navigator"],
  ]) {
    const legacy = { id: `${family}-legacy`, name: family, presetId: family, indexRevision: "legacy", tocEntryCount: 10 };
    const historical = { id: exact, name: `${family} ${version}`, presetId: exact, indexRevision: "historical", tocEntryCount: 10 };
    for (const chosen of [legacy, historical]) {
      const packet = await engineBinding.resolveActiveEngineKnowledgeReferences({ boundPresetId: chosen.presetId, knowledgeBases: [] },
        { listBases: async () => [legacy, historical] });
      assert.deepEqual(packet.references.map(({ kbId, indexRevision }) => [kbId, indexRevision]), [[chosen.id, chosen.indexRevision]]);
    }
    const unavailable = await engineBinding.resolveActiveEngineKnowledgeReferences({ boundPresetId: exact, knowledgeBases: [] },
      { listBases: async () => [legacy] });
    assert.deepEqual(unavailable.references, []);
    assert.equal(engineDetails.engineManualVersion(exact), version);
    assert.equal(engineDetails.engineManualFamilyId(exact), family);
    assert.deepEqual(getBuiltinEngineNavigatorSkills([family, exact]).map((skill) => skill.name), [navigator]);
  }
  assert.equal(engineDetails.engineManualPresetId("godot-4.7"), null);
  assert.equal(engineDetails.engineManualPresetId("godot-latest"), null);
});

test("catalog pointers remain separate from source evidence in a bounded receipt", () => {
  const manual = { kind: "base", kbId: "unity", indexRevision: "index-u", activationMode: "workspace_active", presetId: "unity6" };
  const entry = { kbId: "unity", symbol: "Rigidbody.linearVelocity", title: "Rigidbody.linearVelocity", url: "https://docs.example.test/linearVelocity", cached: false };
  const result = { query: "Rigidbody.linearVelocity", hits: [], catalogMatches: [entry] };
  assert.deepEqual(JSON.parse(refs.boundKnowledgeToolResult(result, [manual], 2048)), result);
  const bounded = JSON.parse(refs.boundKnowledgeToolResult({ ...result, catalogMatches: [entry, { ...entry, title: "long".repeat(2048) }] }, [manual], 1024));
  assert.deepEqual(bounded.hits, []);
  assert.deepEqual(bounded.catalogMatches, [entry]);
  assert.throws(() => refs.boundKnowledgeToolResult(result, [source], 2048), /KNOWLEDGE_SCOPE_MISMATCH/);
});

test("a manually selected engine manual reaches read-only API questions, Chat, Execute and Plan", async () => {
  let activeLink = "tuanjie";
  let inspectCalls = 0;
  let discardedAnswers = 0;
  const manual = { id: "tuanjie", name: "团结引擎", sourceCount: 0, tocEntryCount: 10, presetId: "tuanjie", indexRevision: "index-t" };
  const returnContext = input => input.context;
  const { runSubmitRuntime } = load("src/store/submitRuntimeRunner.ts", {
    "../lib/turnCapabilities": load("src/lib/turnCapabilities.ts"),
    "../lib/ipc": {},
    "../lib/runtimeEngineSelection": { resolveRuntimeEngineVersion: value => value, resolveRuntimeV2VisibleRunnerKind: ({ runtimeIntent }) => runtimeIntent },
    "../lib/modelLaneCoordinator": { refreshModelLaneMemorySnapshot: async () => null },
    "../lib/runtimeContextBudget": { resolveRuntimeContextBudget: async () => null },
    "./runtimeV2/chatRunner": { runSubmitRuntimeV2Chat: returnContext },
    "./runtimeV2/executeRunner": { runSubmitRuntimeV2Execute: returnContext },
    "./runtimeV2/planRunner": { runSubmitRuntimeV2Plan: returnContext },
    "./runtimeV2/workspaceReadRunner": { runSubmitRuntimeV2WorkspaceRead: returnContext },
    "./runtimeV2/submissionContext": { withRuntimeV2ContextBudget: context => context },
    "./runtimeV2/contextBudgetRefresh": { createRuntimeV2BudgetRefresh: () => undefined },
    "./runtimeV2/intentClarification": { handleRuntimeV2IntentClarification: async () => null },
    "./prepareKnowledgeContext": { prepareKnowledgeContext },
    "../lib/contextTrim": { estimateMessagesTokens: () => 0 },
    "../lib/knowledgeReferences": refs,
    "../lib/engineManualBinding": { getWorkspaceEngineManualBinding: workspace => workspace === "/fixture" ? activeLink : null,
      resolveActiveEngineKnowledgeReferences: input => engineBinding.resolveActiveEngineKnowledgeReferences(input, { listBases: async () => [manual] }) },
    "../lib/agentSkills": { mergeEngineNavigatorSkillsIntoCatalog: () => ({ explicitSkillIds: [] }) },
    "../lib/workspaceEngineProfile": { resolveWorkspaceEngineProfile: async () => { inspectCalls++; return unityProfile; } },
  });
  const submit = (runtimeRunIntent, { workspace = "/fixture", capabilityRestrictions = [], preparedChatAnswer, preparedWorkspaceRead } = {}) => runSubmitRuntime({
    get: () => ({ conversationTurns: [{ id: "turn", runtimeEngineVersion: "v2", userPrompt: "官方ObjectPool对象池怎么使用？" }] }),
    context: { turnId: "turn", runWorkspace: workspace, runtimeRunIntent, capabilityRestrictions, preparedChatAnswer, preparedWorkspaceRead,
      turnInputContextSignals: { attachedFilePaths: [] }, abortCtrl: new AbortController() },
    logStoreEvent() {},
  });
  for (const intent of ["workspace_read", "chat", "execute", "plan"]) {
    const context = await submit(intent);
    assert.deepEqual(context.knowledgeContext.references.map(ref => ref.kbId), ["tuanjie"]);
    assert.equal(context.knowledgeContext.state, "standby");
    assert.deepEqual(context.knowledgeContext.hits, []);
    assert.match(refs.renderKnowledgeContextAnchor(context.knowledgeContext), /one qualified symbol/);
    if (intent === "chat") assert.deepEqual([...runtimeV2ChatToolNames({ context })], ["knowledge_search", "knowledge_get_excerpt"]);
    if (intent === "plan") assert.match(context.workspaceInstructionContext, /"manualPresetId":"unity6"/);
  }
  const noFiles = await submit("execute", { capabilityRestrictions: ["workspace_read"] });
  assert.equal(noFiles.knowledgeContext.state, "standby");
  assert.equal(noFiles.workspaceInstructionContext, undefined);
  assert.equal((await submit("chat", { workspace: null })).knowledgeContext, undefined);
  assert.equal((await submit("chat", { workspace: "/other" })).knowledgeContext, undefined);
  const prepared = submit("chat", { preparedChatAnswer: { dispose: () => { discardedAnswers++; } } });
  activeLink = null;
  const sealed = await prepared;
  assert.equal(discardedAnswers, 1);
  assert.equal(sealed.preparedChatAnswer, undefined);
  assert.equal(sealed.knowledgeContext.references[0].presetId, "tuanjie");
  assert.equal((await submit("execute")).knowledgeContext, undefined);
  assert.equal(inspectCalls, 2);
});
