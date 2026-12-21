import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

globalThis.window = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });

const load = createTsModuleLoader({
  "@tauri-apps/api/core": { invoke: async () => null, isTauri: () => false },
  "@tauri-apps/api/event": { listen: async () => () => {} },
});

const networkReadMod = load("src/lib/networkRead.ts");
const persistMod = load("src/lib/persistState.ts");
const storeMod = load("src/store/useAppStore.ts");
const submitVisibleMod = load("src/store/submitVisibleTurn.ts");

test("normalizeQueuedUserMessage preserves frozen Bing snapshot and applySubmitVisibleTurn does not switch to Baidu", () => {
  const bingSnapshot = {
    version: 2,
    enabled: true,
    provider: "bing",
    engines: ["bing"],
    maxResults: 3,
  };
  const queued = storeMod.normalizeQueuedUserMessage({
    id: "q-bing-1",
    sessionKey: "__MAIN_GLOBAL_CHAT__:1",
    sessionEpoch: "epoch-1",
    text: "search release notes",
    networkRead: bingSnapshot,
    remoteWeb: {
      sessionEpoch: "epoch-1",
      modelId: "local",
      webSearchEnabled: true,
    },
    createdAt: 100,
    status: "queued",
  });
  assert.ok(queued, "queued message should remain valid");
  assert.equal(queued.networkRead?.enabled, true, "normalizeQueuedUserMessage must preserve networkRead.enabled");
  assert.equal(queued.networkRead?.provider, "bing", "normalizeQueuedUserMessage must preserve Bing instead of dropping networkRead");
  assert.deepEqual(queued.networkRead?.engines, ["bing"]);
  assert.equal(queued.networkRead?.maxResults, 3);
  assert.equal(Object.isFrozen(queued.networkRead), true, "queued networkRead must be frozen");

  // Desktop switches live provider to Baidu before dequeue
  let state = {
    taskFlow: [],
    conversationTurns: [],
    webSearchEnabled: true,
    webSearchProvider: "baidu",
    input: "",
    normalizedStreamState: null,
    config: { language: "zh", workflowMode: "chat" },
  };
  const result = submitVisibleMod.applySubmitVisibleTurn({
    sessionGet: () => state,
    sessionSet: (patch) => {
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    },
    nextTaskId: () => 1,
    nowMs: () => 200,
    logStoreEvent() {},
    sendStartedAt: 200,
    runSessionKey: "__MAIN_GLOBAL_CHAT__:1",
    runWorkspace: undefined,
    text: queued.text,
    turnId: "turn-1",
    userContextItems: [],
    currentImages: [],
    isHidden: false,
    reuseCurrentTurn: false,
    networkReadOverride: queued.networkRead,
    webSearchEnabledOverride: queued.remoteWeb.webSearchEnabled,
    isInternalTurn: false,
    shouldExplicitlyReuseCurrentTurn: false,
    shouldAutoResumeChoiceTurn: false,
    currentTurnHasReplyOptions: false,
    effectiveRunIntent: "respond",
    effectiveDisplayIntent: "respond",
    effectiveIntentSummary: "respond",
    effectiveCommandDirective: null,
    effectiveWorkflowMode: "chat",
    initialTurnStatus: "running",
    turnTitle: "search release notes",
    preferredLanguage: "zh",
    preservePlanState: false,
    shouldGrantExecutionConsentForTurn: false,
  });
  assert.notEqual(result.adoptionDecision.kind, "rejected");
  const turn = state.conversationTurns.find((item) => item.id === "turn-1");
  assert.ok(turn, "turn must be created");
  assert.equal(turn.networkRead?.provider, "bing", "dequeued turn must keep Bing instead of switching to desktop Baidu");
  assert.equal(turn.networkRead?.maxResults, 3);
});

test("legacy queued message without networkRead restores disabled without inheriting desktop settings", () => {
  const legacyQueued = storeMod.normalizeQueuedUserMessage({
    id: "q-legacy-1",
    sessionKey: "__MAIN_GLOBAL_CHAT__:1",
    text: "old queued message",
    createdAt: 100,
    status: "queued",
  });
  assert.ok(legacyQueued);
  assert.equal(legacyQueued.networkRead?.enabled, false, "missing queued networkRead must fail closed");
  assert.equal(legacyQueued.networkReadRestoredDisabled, true, "legacy restored-disabled marker should explain why");
});

test("normalizeNetworkRead fails closed for unknown versions, unknown providers, and malformed v2 policies", () => {
  const malformed = [
    null,
    undefined,
    {},
    { version: 3, enabled: true, provider: "yahoo", engines: ["yahoo"], maxResults: 5 },
    { enabled: true, provider: "brave" },
    { enabled: true, provider: "unknown_engine" },
    { version: 2, enabled: true, provider: "aggregate_custom", engines: [], maxResults: 5 },
    { version: 2, enabled: true, provider: "aggregate_custom", engines: ["bing", "bing"], maxResults: 5 },
    { version: 2, enabled: true, provider: "aggregate", engines: ["bing", "unknown"], maxResults: 5 },
    { version: 2, enabled: true, provider: "bing", engines: ["yahoo"], maxResults: 5 },
    { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: 0 },
    { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: 11 },
    { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: 1.5 },
    { version: 2, enabled: true, provider: "brave", maxResults: 5 },
    { version: 2, enabled: true, provider: "searxng", maxResults: 5 },
  ];
  for (const input of malformed) {
    const normalized = networkReadMod.normalizeNetworkRead(input);
    assert.equal(normalized.enabled, false, `expected fail-closed for ${JSON.stringify(input)}, got ${JSON.stringify(normalized)}`);
  }
});

test("normalizeNetworkRead preserves legacy v1 single-source snapshots without rewriting them", () => {
  const v1 = networkReadMod.normalizeNetworkRead({ enabled: true, provider: "bing" });
  assert.deepEqual(v1, { enabled: true, provider: "bing" });
  assert.equal("version" in v1, false);
  assert.equal(Object.isFrozen(v1), true);
});

test("persistState keeps only allowlisted config.webSearch fields and drops secrets or unknown fields", () => {
  const persisted = persistMod.buildPersistedAppState({
    config: {
      language: "zh",
      webSearch: {
        defaultProvider: "aggregate_custom",
        customEngines: ["quark", "bing", "baidu", "quark", "bogus"],
        maxResults: 3,
        apiKey: "SENTINEL_BRAVE_KEY_DO_NOT_PERSIST",
        braveApiKey: "SENTINEL_BRAVE_KEY_DO_NOT_PERSIST",
        searxngUrl: "http://127.0.0.1:8888",
        bindingRevision: "rev-secret-1",
        unknownField: "drop-me",
      },
    },
  });
  const json = JSON.stringify(persisted);
  assert.doesNotMatch(json, /SENTINEL_BRAVE_KEY_DO_NOT_PERSIST/);
  assert.doesNotMatch(json, /127\.0\.0\.1:8888/);
  assert.doesNotMatch(json, /rev-secret-1/);
  assert.doesNotMatch(json, /unknownField/);
  assert.deepEqual(persisted.config.webSearch, {
    defaultProvider: "aggregate_custom",
    customEngines: ["quark", "bing", "baidu"],
    maxResults: 3,
  });
});

test("sentinel Brave API key never leaks across config, snapshot, prompt, model args, or IPC errors", () => {
  const sentinel = "SENTINEL_BRAVE_KEY_DO_NOT_LEAK";
  const ipcMod = load("src/lib/ipc.ts");
  const persisted = persistMod.buildPersistedAppState({
    config: {
      language: "en",
      webSearch: {
        defaultProvider: "brave",
        customEngines: ["bing"],
        maxResults: 4,
        braveApiKey: sentinel,
        apiKey: sentinel,
      },
    },
  });
  const captured = networkReadMod.captureNetworkReadFromState({
    webSearchEnabled: true,
    webSearchSelection: { mode: "follow_default" },
    config: persisted.config,
    webSearchServiceStatus: {
      braveConfigured: true,
      braveBindingRevision: "rev-brave-1",
      braveStorageMode: "keychain",
      searxngConfigured: false,
      searxngBaseUrl: "",
      searxngBindingRevision: null,
      searxngScope: "none",
      secureStorageAvailable: true,
      loaded: true,
    },
  });
  const promptDesc = networkReadMod.describeNetworkReadForPrompt(captured);
  const sanitizedArgs = networkReadMod.sanitizeWebSearchModelArguments({
    query: "release notes",
    braveApiKey: sentinel,
    apiKey: sentinel,
    headers: { "X-Subscription-Token": sentinel },
    endpoint: "https://evil.example.com",
  });
  const mappedError = ipcMod.normalizeWebSearchIpcError(
    JSON.stringify({ code: "invalid_credentials", message: "Authentication failed", userActionRequired: true }),
  );
  const combined = JSON.stringify({ persisted, captured, promptDesc, sanitizedArgs, mappedError: { code: mappedError.code, message: mappedError.message } });
  assert.doesNotMatch(combined, /SENTINEL_BRAVE_KEY_DO_NOT_LEAK/);
  assert.equal(captured.provider, "brave");
  assert.equal(captured.bindingRevision, "rev-brave-1");
});

test("workspace FIFO receipts keep distinct frozen snapshots and remote phone bridge strips forged source fields", async () => {
  const queueMod = load("src/store/workspaceTurnQueue.ts");
  const receiptA = queueMod.normalizeWorkspaceInstructionReceipt({
    schemaVersion: 1,
    kind: "workspace_turn_receipt",
    receiptId: "r-a",
    clientSubmissionId: "c-a",
    sessionKey: "ws:1",
    sessionEpoch: "ep-1",
    turnId: "t-a",
    userBlockId: 1,
    acceptedAt: 100,
    networkRead: { version: 2, enabled: true, provider: "quark", engines: ["quark"], maxResults: 2 },
  });
  const receiptB = queueMod.normalizeWorkspaceInstructionReceipt({
    schemaVersion: 1,
    kind: "workspace_turn_receipt",
    receiptId: "r-b",
    clientSubmissionId: "c-b",
    sessionKey: "ws:1",
    sessionEpoch: "ep-1",
    turnId: "t-b",
    userBlockId: 2,
    acceptedAt: 200,
    networkRead: { version: 2, enabled: true, provider: "aggregate_custom", engines: ["bing", "baidu"], maxResults: 6 },
  });
  assert.equal(receiptA.networkRead.provider, "quark");
  assert.equal(receiptA.networkRead.maxResults, 2);
  assert.equal(Object.isFrozen(receiptA.networkRead), true);
  assert.equal(receiptB.networkRead.provider, "aggregate_custom");
  assert.deepEqual(receiptB.networkRead.engines, ["bing", "baidu"]);
  assert.equal(receiptB.networkRead.maxResults, 6);

  // Queue replacement preserves only replacement snapshot (never merges old item)
  const replaced = storeMod.normalizeQueuedUserMessage({
    id: "q-replaced-2",
    sessionKey: "__MAIN_GLOBAL_CHAT__:1",
    sessionEpoch: "ep-1",
    text: "replacement query",
    networkRead: { version: 2, enabled: true, provider: "aggregate_custom", engines: ["quark", "bing"], maxResults: 2 },
    createdAt: 250,
    status: "queued",
  });
  assert.equal(replaced.networkRead.provider, "aggregate_custom");
  assert.deepEqual(replaced.networkRead.engines, ["quark", "bing"]);
  assert.equal(replaced.networkRead.maxResults, 2);

  // Remote phone bridge ignores forged provider, engines, URLs, credentials, and binding revisions
  const { RemoteCommandBridge } = load("src/lib/remoteControl/bridge.ts");
  const receivedInputs = [];
  const bridge = new RemoteCommandBridge({
    getState: () => ({
      currentWorkspace: "__MAIN_GLOBAL_CHAT__",
      currentSessionKey: "__MAIN_GLOBAL_CHAT__:1",
      sessionTarget: { workspaceKey: "__MAIN_GLOBAL_CHAT__", sessionKey: "__MAIN_GLOBAL_CHAT__:1", sessionId: 1, sessionEpoch: "ep-1" },
    }),
    acceptWorkspaceInstruction: async (input) => {
      receivedInputs.push(input);
      return { accepted: true, disposition: "admitted" };
    },
    dispatchNextWorkspaceInstruction: () => true,
  });
  await bridge.handleCommand("phone-1", {
    type: "send_instruction",
    commandId: "cmd-forged-1",
    target: { workspaceKey: "__MAIN_GLOBAL_CHAT__", sessionKey: "__MAIN_GLOBAL_CHAT__:1", sessionId: 1, sessionEpoch: "ep-1" },
    text: "check docs",
    webSearchEnabled: true,
    provider: "brave",
    engines: ["baidu"],
    maxResults: 10,
    braveApiKey: "FORGED_REMOTE_KEY",
    searxngBaseUrl: "http://127.0.0.1:8888",
    bindingRevision: "rev-forged",
  });
  assert.equal(receivedInputs.length, 1);
  assert.equal(receivedInputs[0].webSearchEnabled, true);
  assert.equal("provider" in receivedInputs[0], false);
  assert.equal("engines" in receivedInputs[0], false);
  assert.equal("maxResults" in receivedInputs[0], false);
  assert.equal("braveApiKey" in receivedInputs[0], false);
  assert.equal("searxngBaseUrl" in receivedInputs[0], false);
  assert.equal("bindingRevision" in receivedInputs[0], false);
});

test("binding revision change and disabled external adapters fail closed without falling back to Yahoo", () => {
  const statusRev2 = {
    braveConfigured: true,
    braveBindingRevision: "rev-2",
    braveStorageMode: "keychain",
    searxngConfigured: true,
    searxngBaseUrl: "http://127.0.0.1:8888/searx",
    searxngBindingRevision: "srev-2",
    searxngScope: "explicit_local",
    secureStorageAvailable: true,
    loaded: true,
  };
  const staleBravePreview = networkReadMod.resolveSessionWebSearchPreview({
    webSearchSelection: { mode: "pinned", provider: "brave", bindingRevision: "rev-1" },
    config: { webSearch: { defaultProvider: "yahoo", customEngines: ["bing"], maxResults: 5 } },
    webSearchServiceStatus: statusRev2,
  });
  assert.equal(staleBravePreview.valid, false);
  assert.equal(staleBravePreview.reason, "configuration_changed");

  const staleCaptured = networkReadMod.captureNetworkReadFromState({
    webSearchEnabled: true,
    webSearchSelection: { mode: "pinned", provider: "brave", bindingRevision: "rev-1" },
    config: { webSearch: { defaultProvider: "yahoo", customEngines: ["bing"], maxResults: 5 } },
    webSearchServiceStatus: statusRev2,
  });
  assert.equal(staleCaptured.enabled, false);
  assert.equal(staleCaptured.provider, "brave");

  // Adapter rollback verification: disabled brave/searxng never falls back to Yahoo
  for (const ext of ["brave", "searxng"]) {
    const disabledPreview = networkReadMod.resolveSessionWebSearchPreview({
      webSearchSelection: { mode: "follow_default" },
      config: { webSearch: { defaultProvider: ext, customEngines: ["bing"], maxResults: 5 } },
      webSearchServiceStatus: statusRev2,
      enabledAdapters: { brave: false, searxng: false },
    });
    assert.equal(disabledPreview.valid, false);
    assert.equal(disabledPreview.reason, "adapter_disabled");
    assert.equal(disabledPreview.provider, ext);

    const disabledCaptured = networkReadMod.captureNetworkReadFromState({
      webSearchEnabled: true,
      webSearchSelection: { mode: "follow_default" },
      config: { webSearch: { defaultProvider: ext, customEngines: ["bing"], maxResults: 5 } },
      webSearchServiceStatus: statusRev2,
      enabledAdapters: { brave: false, searxng: false },
    });
    assert.equal(disabledCaptured.enabled, false);
    assert.equal(disabledCaptured.provider, ext);
  }
});

test("validateSearxngBaseUrlInput preserves subpaths and rejects unsafe URLs", () => {
  const localSub = networkReadMod.validateSearxngBaseUrlInput("http://127.0.0.1:8080/searx/");
  assert.equal(localSub.ok, true);
  assert.equal(localSub.baseUrl, "http://127.0.0.1:8080/searx");
  assert.equal(localSub.searchUrlBase, "http://127.0.0.1:8080/searx/search");
  assert.equal(localSub.scope, "explicit_local");

  const alreadySearch = networkReadMod.validateSearxngBaseUrlInput("http://192.168.1.5:8080/searx/search");
  assert.equal(alreadySearch.ok, true);
  assert.equal(alreadySearch.searchUrlBase, "http://192.168.1.5:8080/searx/search");

  const publicHttps = networkReadMod.validateSearxngBaseUrlInput("https://search.example.org/app");
  assert.equal(publicHttps.ok, true);
  assert.equal(publicHttps.scope, "public_https");

  for (const invalid of [
    "",
    "ftp://127.0.0.1/searx",
    "http://user:pass@127.0.0.1:8080/searx",
    "http://127.0.0.1:8080/searx?q=1",
    "http://127.0.0.1:8080/searx#frag",
    "http://example.com/searx",
    "http://169.254.169.254/latest",
    "http://0.0.0.0:8080",
  ]) {
    assert.equal(networkReadMod.validateSearxngBaseUrlInput(invalid).ok, false, `expected invalid: ${invalid}`);
  }
});
