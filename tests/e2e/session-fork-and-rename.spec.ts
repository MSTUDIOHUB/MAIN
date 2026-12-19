import { expect, test, type Page } from "@playwright/test";

const WORKSPACE = "/tmp/e2e-session-fork-workspace";
const GLOBAL_KEY = "__MAIN_GLOBAL_CHAT__";

async function seedForkMockApp(
  page: Page,
  options: {
    language?: "zh" | "en";
    activeWorkspace?: string;
    activeSessionId?: number;
    sessionsByWorkspace?: Record<string, any[]>;
    diskSessionsByScope?: Record<string, Record<number, any>>;
    initialRuntimeBySessionKey?: Record<string, any>;
    liveOverrides?: Record<string, any>;
  } = {},
) {
  await page.addInitScript((opts) => {
    const seededKey = "__e2e_fork_seeded__";
    const diskStore: Record<string, Record<number, any>> = JSON.parse(JSON.stringify(opts.diskSessionsByScope || {}));
    const loadDisk = () => {
      try {
        const raw = window.sessionStorage.getItem("__e2e_fork_disk__");
        return raw ? JSON.parse(raw) : diskStore;
      } catch {
        return diskStore;
      }
    };
    const saveDisk = (data: Record<string, Record<number, any>>) => {
      try {
        window.sessionStorage.setItem("__e2e_fork_disk__", JSON.stringify(data));
      } catch {}
    };
    const currentDisk = window.sessionStorage.getItem(seededKey) ? loadDisk() : diskStore;
    if (!window.sessionStorage.getItem(seededKey)) {
      window.sessionStorage.setItem(seededKey, "1");
      saveDisk(currentDisk);

      const ws = opts.activeWorkspace ?? "";
      const sessionsByWorkspace = opts.sessionsByWorkspace || {};
      const activeSessionId = opts.activeSessionId ?? null;
      const scopeKey = ws || "__MAIN_GLOBAL_CHAT__";
      const activeRuntime =
        activeSessionId && opts.initialRuntimeBySessionKey?.[`${scopeKey}:${activeSessionId}`]
          ? opts.initialRuntimeBySessionKey[`${scopeKey}:${activeSessionId}`]
          : null;

      window.localStorage.setItem(
        "local-agent-ide",
        JSON.stringify({
          state: {
            config: {
              language: opts.language || "zh",
              workflowMode: ws ? "edit" : "chat",
              sessionRecordingEnabled: true,
              themeMode: "dark",
              activeProfile: "local",
              local: {
                provider: "LM Studio",
                endpoint: "http://127.0.0.1:1234/v1",
                model: "test-model",
                contextLimit: 16384,
                apiKey: "",
              },
            },
            currentWorkspace: ws,
            selectedWorkspace: ws || "/tmp/e2e-session-fork-workspace",
            currentSessionId: activeSessionId,
            workspaces: [
              {
                path: "/tmp/e2e-session-fork-workspace",
                name: "Fork Workspace",
                addedAt: 1000,
                lastActiveAt: 2000,
              },
            ],
            activeSessionByWorkspace: activeSessionId ? { [scopeKey]: activeSessionId } : {},
            sessionsByWorkspace,
            taskFlow: activeRuntime?.taskFlow || [],
            agentMessages: activeRuntime?.agentMessages || [],
            conversationTurns: activeRuntime?.conversationTurns || [],
            currentTurnId: activeRuntime?.currentTurnId ?? null,
            selectedMainModeKey: "main_mode",
            autoApproveTools: activeRuntime?.autoApproveTools === true,
            autoApproveToolScopes: activeRuntime?.autoApproveToolScopes || [],
            preferSubagents: activeRuntime?.preferSubagents === true,
            webSearchEnabled: activeRuntime?.webSearchEnabled === true,
            runtimeBySessionKey: opts.initialRuntimeBySessionKey || {},
            ...(opts.liveOverrides || {}),
          },
          version: 0,
        }),
      );
    }

    const saves: Array<{ workspace: string; session: any }> = [];
    const loads: Array<{ workspace: string; sessionId: number }> = [];
    (window as any).__FORK_TEST_SAVES__ = saves;
    (window as any).__FORK_TEST_LOADS__ = loads;

    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    internals.transformCallback = (callback: unknown) => {
      const id = callbackId++;
      callbacks.set(id, callback);
      return id;
    };
    internals.unregisterCallback = (id: number) => callbacks.delete(Number(id));
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };

    const toMeta = (record: any) => {
      if (!record) return null;
      const copy = JSON.parse(JSON.stringify(record));
      delete copy.messages;
      return copy;
    };
    const toListEntry = (record: any) => {
      const copy = JSON.parse(JSON.stringify(record));
      delete copy.messages;
      delete copy.runtimeSnapshot;
      return copy;
    };

    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen") return callbackId++;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "list_all_session_snapshots" || cmd === "list_legacy_session_files") return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "get_workspace_root") return opts.activeWorkspace || "";
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") {
        return String(args?.path ?? opts.activeWorkspace ?? "");
      }
      if (cmd === "list_project_sessions" || cmd === "rebuild_project_sessions_index") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const list = Object.values(db[scope] || {}).map(toListEntry);
        list.sort((a: any, b: any) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));
        return list;
      }
      if (cmd === "save_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const incoming = JSON.parse(JSON.stringify(args?.session || {}));
        const id = Number(incoming.id);
        saves.push({ workspace: scope, session: JSON.parse(JSON.stringify(incoming)) });
        db[scope] ??= {};
        const prev = db[scope][id];
        const nextRevision = Number(prev?.storageRevision || 0) + 1;
        const stored = {
          ...(prev || {}),
          ...incoming,
          storageRevision: nextRevision,
          storageStatus: "ok",
          recordingDisabled: false,
          turnCount: incoming.runtimeSnapshot?.conversationTurns?.length ?? incoming.turnCount ?? prev?.turnCount ?? 0,
          messageCount: incoming.messages?.length ?? incoming.messageCount ?? prev?.messageCount ?? 0,
        };
        db[scope][id] = stored;
        saveDisk(db);
        return JSON.parse(JSON.stringify(stored));
      }
      if (cmd === "delete_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const id = Number(args?.sessionId);
        if (db[scope]) delete db[scope][id];
        saveDisk(db);
        return Object.values(db[scope] || {}).map(toListEntry);
      }
      if (cmd === "load_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const id = Number(args?.sessionId);
        loads.push({ workspace: scope, sessionId: id });
        return db[scope]?.[id]
          ? JSON.parse(JSON.stringify(db[scope][id]))
          : { id, title: "Missing Session", date: "", storageStatus: "missing" };
      }
      if (cmd === "load_project_session_meta") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const id = Number(args?.sessionId);
        return toMeta(db[scope]?.[id]) || { id, title: "Missing Session", date: "", storageStatus: "missing" };
      }
      if (cmd === "load_project_session_page") {
        const db = loadDisk();
        const scope = String(args?.workspace || "__MAIN_GLOBAL_CHAT__");
        const id = Number(args?.sessionId);
        const rec = db[scope]?.[id];
        const allTurns = rec?.runtimeSnapshot?.conversationTurns || [];
        const allMessages = rec?.messages || [];
        const limit = Number(args?.limit || 10);
        const before = args?.beforeTurnIndex != null ? Number(args.beforeTurnIndex) : allTurns.length;
        const start = Math.max(0, before - limit);
        const turns = allTurns.slice(start, before);
        const turnIds = new Set(turns.map((t: any) => t.id));
        const messages = allMessages.filter((m: any) => turnIds.has(m.turnId));
        return {
          sessionId: String(id),
          turns,
          messages,
          startTurnIndex: start,
          endTurnIndex: before,
          totalTurns: allTurns.length,
          hasMore: start > 0,
          nextBeforeTurnIndex: start > 0 ? start : null,
        };
      }
      if (cmd === "delete_chat_session_temp_files") return null;
      return null;
    };
  }, options);
}

function makeTurn(id: string, prompt: string, answer: string, blockIds: number[], createdAt: number, extra: Record<string, any> = {}) {
  return {
    id,
    userPrompt: prompt,
    title: prompt,
    mode: "edit",
    status: "done",
    runtimeOutcome: {
      status: "completed",
      reason: "completed",
      resultKind: "success",
      runId: `run-${id}`,
      parentRunId: null,
      updatedAt: createdAt + 500,
    },
    summary: answer,
    durableContext: {
      schemaVersion: 1,
      turnId: id,
      visibleUserMessages: [prompt],
      finalAssistantAnswer: answer,
      execution: {
        decisions: [],
        modifiedFiles: [],
        validations: [],
        failures: [],
        unfinished: [],
        advisories: [],
        artifacts: [],
      },
      committedAt: createdAt + 500,
    },
    blockIds,
    collapsed: true,
    createdAt,
    ...extra,
  };
}

function makeFullSessionRecord(id: number, title: string, updatedAtMs: number, turns: any[], messages: any[], extraRuntime: Record<string, any> = {}) {
  const iso = new Date(updatedAtMs).toISOString();
  return {
    id,
    planLifecycleEpoch: `epoch-${id}`,
    title,
    titleSource: "semantic",
    date: iso,
    updatedAt: iso,
    updatedAtMs,
    active: false,
    storageStatus: "ok",
    storageRevision: 2,
    recordingDisabled: false,
    turnCount: turns.length,
    messageCount: messages.length,
    messages,
    runtimeSnapshot: {
      conversationTurns: turns,
      taskFlow: messages,
      agentMessages: turns.flatMap((t) => [
        { role: "user", content: t.userPrompt },
        { role: "assistant", content: t.summary },
      ]),
      selectedMainModeKey: "main_mode",
      sessionModeAffinity: "main_mode",
      planArtifacts: [],
      planTasks: [],
      planExecutionEvidenceLedger: [],
      planExecutionEvidenceCount: 0,
      planStage: "idle",
      isPlanApproved: false,
      autoApproveTools: true,
      autoApproveToolScopes: ["file_write"],
      preferSubagents: true,
      webSearchEnabled: true,
      webSearchProvider: "duckduckgo",
      approvedShellPermissionRules: ["npm test"],
      ...extraRuntime,
    },
  };
}

test("sidebar context menu, ellipsis trigger, inline rename (Enter/Esc/IME/empty), and reload persistence", async ({ page }) => {
  const t1 = makeTurn("w-t1", "Alpha question", "Alpha answer", [101, 102], 1_000);
  const m1 = [
    { id: 101, turnId: "w-t1", type: "user", content: "Alpha question" },
    { id: 102, turnId: "w-t1", type: "agent", content: "Alpha answer", visibility: "assistant_final" },
  ];
  const s1 = makeFullSessionRecord(5101, "Alpha Session", 1_790_000_001_000, [t1], m1);
  const s2 = makeFullSessionRecord(5102, "Beta Session", 1_790_000_002_000, [
    makeTurn("w-t2", "Beta question", "Beta answer", [201, 202], 2_000),
  ], [
    { id: 201, turnId: "w-t2", type: "user", content: "Beta question" },
    { id: 202, turnId: "w-t2", type: "agent", content: "Beta answer", visibility: "assistant_final" },
  ]);
  const g1 = makeFullSessionRecord(6101, "Global Note", 1_790_000_003_000, [
    makeTurn("g-t1", "Global Q", "Global A", [301, 302], 3_000),
  ], [
    { id: 301, turnId: "g-t1", type: "user", content: "Global Q" },
    { id: 302, turnId: "g-t1", type: "agent", content: "Global A", visibility: "assistant_final" },
  ]);

  const s1Summary = {
    id: 5101,
    planLifecycleEpoch: "epoch-5101",
    title: "Alpha Session",
    titleSource: "semantic",
    date: s1.date,
    updatedAt: s1.updatedAt,
    updatedAtMs: s1.updatedAtMs,
    active: false,
    storageStatus: "ok",
    storageRevision: 2,
    recordingDisabled: false,
    turnCount: 1,
    messageCount: 2,
  };

  await seedForkMockApp(page, {
    language: "zh",
    activeWorkspace: WORKSPACE,
    activeSessionId: 5102,
    sessionsByWorkspace: {
      [WORKSPACE]: [{ ...s2, active: true }, s1Summary],
      [GLOBAL_KEY]: [g1],
    },
    diskSessionsByScope: {
      [WORKSPACE]: { 5101: s1, 5102: s2 },
      [GLOBAL_KEY]: { 6101: g1 },
    },
  });

  await page.goto("/");
  await expect(page.getByTestId("session-item-5102")).toBeVisible();

  // Direct inline delete button is no longer exposed on session rows
  await expect(page.getByTestId("session-delete-5102")).toHaveCount(0);
  await expect(page.getByTestId("session-delete-5101")).toHaveCount(0);

  // Open via ellipsis button
  await page.getByTestId("session-item-5102").hover();
  await page.getByTestId("session-menu-trigger-5102").click();
  await expect(page.getByTestId("sidebar-session-menu")).toBeVisible();
  await expect(page.getByTestId("session-fork-5102")).toBeVisible();
  await expect(page.getByTestId("session-rename-5102")).toBeVisible();
  await expect(page.getByTestId("session-delete-5102")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sidebar-session-menu")).toHaveCount(0);

  // Rename inactive session via right-click -> Rename -> Enter (with IME composition guard)
  await page.getByTestId("session-item-5101").click({ button: "right" });
  await page.getByTestId("session-rename-5101").click();
  const input5101 = page.getByTestId("session-rename-input-5101");
  await expect(input5101).toBeVisible();

  // IME composing Enter must NOT commit early
  await input5101.fill("中文新名称");
  await input5101.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(input5101).toBeVisible();

  // Normal Enter commits rename
  await input5101.press("Enter");
  await expect(page.getByTestId("session-item-5101")).toContainText("中文新名称");

  // Order preserved: Beta (newer updatedAtMs) remains before Alpha
  const wsTitles = await page.locator(`[data-testid="session-item-5102"], [data-testid="session-item-5101"]`).allTextContents();
  expect(wsTitles[0]).toContain("Beta Session");
  expect(wsTitles[1]).toContain("中文新名称");

  // Escape cancels edit without mutating title
  await page.getByTestId("session-item-5101").click({ button: "right" });
  await page.getByTestId("session-rename-5101").click();
  await page.getByTestId("session-rename-input-5101").fill("Should Not Save");
  await page.getByTestId("session-rename-input-5101").press("Escape");
  await expect(page.getByTestId("session-item-5101")).toContainText("中文新名称");

  // Empty title is rejected
  await page.getByTestId("session-item-5101").click({ button: "right" });
  await page.getByTestId("session-rename-5101").click();
  await page.getByTestId("session-rename-input-5101").fill("   ");
  await page.getByTestId("session-rename-input-5101").press("Enter");
  await expect(page.getByTestId("session-item-5101")).toContainText("中文新名称");

  // Global Chat session rename also works
  await page.getByTestId("session-item-6101").click({ button: "right" });
  await page.getByTestId("session-rename-6101").click();
  await page.getByTestId("session-rename-input-6101").fill("全局重命名");
  await page.getByTestId("session-rename-input-6101").press("Enter");
  await expect(page.getByTestId("session-item-6101")).toContainText("全局重命名");

  // Verify saved metadata preserved transcript & updatedAtMs, and persists across reload
  await page.waitForTimeout(200);
  const savedRename = await page.evaluate(() => {
    const saves = (window as any).__FORK_TEST_SAVES__ || [];
    return saves.find((s: any) => s.session?.id === 5101 && s.session?.title === "中文新名称");
  });
  expect(savedRename).toBeTruthy();
  expect(savedRename.session.titleSource).toBe("manual");
  expect(savedRename.session.updatedAtMs).toBe(1_790_000_001_000);
  expect(savedRename.session.messages?.length).toBe(1 + 1);

  await page.reload();
  await expect(page.getByTestId("session-item-5101")).toContainText("中文新名称");
  await expect(page.getByTestId("session-item-6101")).toContainText("全局重命名");
});

test("whole-session fork, turn-level fork, provenance banner jump, auto-numbering, and deleted parent fallback", async ({ page }) => {
  const t1 = makeTurn("turn-1", "Question One", "Answer One", [1, 2], 1_000);
  const t2 = makeTurn("turn-2", "Question Two SECRET", "Answer Two SECRET", [3, 4], 2_000);
  const messages = [
    { id: 1, turnId: "turn-1", type: "user", content: "Question One" },
    { id: 2, turnId: "turn-1", type: "agent", content: "Answer One", visibility: "assistant_final" },
    { id: 3, turnId: "turn-2", type: "user", content: "Question Two SECRET" },
    { id: 4, turnId: "turn-2", type: "agent", content: "Answer Two SECRET", visibility: "assistant_final" },
  ];
  const parent = makeFullSessionRecord(5201, "Main Thread", 1_790_000_010_000, [t1, t2], messages);

  await seedForkMockApp(page, {
    language: "zh",
    activeWorkspace: WORKSPACE,
    activeSessionId: 5201,
    sessionsByWorkspace: {
      [WORKSPACE]: [{ ...parent, active: true }],
      [GLOBAL_KEY]: [],
    },
    diskSessionsByScope: {
      [WORKSPACE]: { 5201: parent },
      [GLOBAL_KEY]: {},
    },
  });

  await page.goto("/");
  await expect(page.getByText("Answer Two SECRET")).toBeVisible();

  // 1. Whole-session fork from Sidebar context menu
  await page.getByTestId("session-item-5201").click({ button: "right" });
  await page.getByTestId("session-fork-5201").click();

  await expect(page.getByTestId("session-fork-banner")).toBeVisible();
  await expect(page.getByTestId("session-fork-banner")).toContainText("分叉自");
  await expect(page.getByTestId("session-fork-banner-source")).toHaveText("Main Thread");
  await expect(page.getByText("Answer Two SECRET")).toBeVisible();
  await expect(page.locator('[data-testid^="session-fork-badge-"]')).toHaveCount(1);
  await expect(page.locator(".sidebar-session-title").first()).toHaveText("Main Thread (分支)");

  // Verify fork persisted immediately with storageRevision=0 and safe permission reset
  const firstForkSave = await page.evaluate(() => {
    const saves = (window as any).__FORK_TEST_SAVES__ || [];
    return saves.find((s: any) => s.session?.title === "Main Thread (分支)");
  });
  expect(firstForkSave).toBeTruthy();
  expect(firstForkSave.session.storageRevision).toBe(0);
  expect(firstForkSave.session.runtimeSnapshot.autoApproveTools).toBe(false);
  expect(firstForkSave.session.runtimeSnapshot.approvedShellPermissionRules).toEqual([]);
  expect(firstForkSave.session.runtimeSnapshot.preferSubagents).toBe(true);
  expect(firstForkSave.session.runtimeSnapshot.webSearchEnabled).toBe(true);

  // 2. Click provenance banner source link to return to parent
  await page.getByTestId("session-fork-banner-source").click();
  await expect(page.getByTestId("session-fork-banner")).toHaveCount(0);
  await expect(page.getByTestId("session-item-5201")).toHaveAttribute("aria-current", "page");

  // 3. Turn-level footer icons: copy conclusion (icon-only + feedback) & fork (icon-only) -> only Turn 1 survives, auto-numbered (分支 2)
  await page.evaluate(() => {
    const copied: string[] = [];
    (window as any).__COPIED_TEXTS__ = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied.push(value);
        },
      },
    });
  });

  await page.locator('section[data-turn-id="turn-1"]').hover();
  const copyBtn = page.getByTestId("turn-copy-turn-1");
  const forkBtn = page.getByTestId("turn-fork-turn-1");
  await expect(copyBtn).toBeVisible();
  await expect(copyBtn).toHaveText("");
  await expect(copyBtn).toHaveAttribute("aria-label", "复制第 1 轮结论");
  await expect(forkBtn).toBeVisible();
  await expect(forkBtn).toHaveText("");
  await expect(forkBtn).toHaveAttribute("title", "从此处分叉");
  await expect(forkBtn).toHaveAttribute("aria-label", "从第 1 轮分叉会话");

  await copyBtn.click();
  await expect(copyBtn).toHaveAttribute("data-copied", "");
  // Move pointer away and confirm feedback remains visible
  await page.getByTestId("session-item-5201").hover();
  await expect(copyBtn).toBeVisible();
  const copiedTexts = await page.evaluate(() => (window as any).__COPIED_TEXTS__ || []);
  expect(copiedTexts).toEqual(["Answer One"]);

  await page.locator('section[data-turn-id="turn-1"]').hover();
  await forkBtn.click();

  await expect(page.getByTestId("session-fork-banner")).toContainText("第 1 轮");
  await expect(page.locator(".sidebar-session-title").first()).toHaveText("Main Thread (分支 2)");
  await expect(page.getByText("Answer One")).toBeVisible();
  await expect(page.getByText("Answer Two SECRET")).toHaveCount(0);

  // 4. Delete parent session -> provenance banner degrades to non-clickable deleted indicator
  await page.getByTestId("session-item-5201").click({ button: "right" });
  await page.getByTestId("session-delete-5201").click();
  await page.getByTestId("delete-session-confirm").click();
  await expect(page.getByTestId("session-item-5201")).toHaveCount(0);
  await expect(page.getByTestId("session-fork-banner-source")).toHaveCount(0);
  await expect(page.getByTestId("session-fork-banner-deleted")).toContainText("已删除");
});

test("forking a paged session hydrates full history and forking a running session skips the in-flight turn", async ({ page }) => {
  const olderTurn = makeTurn("old-t1", "Old Page Question", "Old Page Answer", [1, 2], 1_000);
  const doneTurn = makeTurn("run-t2", "Completed Turn 2", "Completed Answer 2", [3, 4], 2_000);
  const runningTurn = {
    id: "run-t3",
    userPrompt: "In-flight Turn 3",
    title: "In-flight Turn 3",
    mode: "edit",
    status: "executing",
    summary: "",
    blockIds: [5, 6],
    collapsed: false,
    createdAt: 3_000,
  };
  const diskMessages = [
    { id: 1, turnId: "old-t1", type: "user", content: "Old Page Question" },
    { id: 2, turnId: "old-t1", type: "agent", content: "Old Page Answer", visibility: "assistant_final" },
    { id: 3, turnId: "run-t2", type: "user", content: "Completed Turn 2" },
    { id: 4, turnId: "run-t2", type: "agent", content: "Completed Answer 2", visibility: "assistant_final" },
  ];
  const liveMessages = [
    { id: 3, turnId: "run-t2", type: "user", content: "Completed Turn 2" },
    { id: 4, turnId: "run-t2", type: "agent", content: "Completed Answer 2", visibility: "assistant_final" },
    { id: 5, turnId: "run-t3", type: "user", content: "In-flight Turn 3" },
    { id: 6, turnId: "run-t3", type: "agent", content: "Streaming partial...", streaming: true },
  ];
  const pagedSession = {
    ...makeFullSessionRecord(5301, "Long Running Session", 1_790_000_020_000, [olderTurn, doneTurn], diskMessages),
    transcriptPartial: true,
  };
  const liveRuntime = {
    ...pagedSession.runtimeSnapshot,
    conversationTurns: [doneTurn, runningTurn],
    taskFlow: liveMessages,
    currentTurnId: "run-t3",
    isGenerating: true,
    agentStatus: "running",
    transcriptPartial: true,
    transcriptLoadedTurns: 2,
    transcriptTotalTurns: 3,
  };
  const emptySession = {
    id: 5302,
    planLifecycleEpoch: "epoch-5302",
    title: "Empty Draft",
    date: new Date(1_790_000_005_000).toISOString(),
    updatedAt: new Date(1_790_000_005_000).toISOString(),
    updatedAtMs: 1_790_000_005_000,
    active: false,
    storageStatus: "temporary",
    recordingDisabled: true,
    messages: [],
    runtimeSnapshot: { conversationTurns: [], taskFlow: [] },
  };

  await seedForkMockApp(page, {
    language: "zh",
    activeWorkspace: WORKSPACE,
    activeSessionId: 5301,
    sessionsByWorkspace: {
      [WORKSPACE]: [{ ...pagedSession, active: true, transcriptPartial: true }, emptySession],
      [GLOBAL_KEY]: [],
    },
    diskSessionsByScope: {
      [WORKSPACE]: { 5301: makeFullSessionRecord(5301, "Long Running Session", 1_790_000_020_000, [olderTurn, doneTurn], diskMessages) },
      [GLOBAL_KEY]: {},
    },
    initialRuntimeBySessionKey: {
      [`${WORKSPACE}:5301`]: liveRuntime,
    },
    liveOverrides: {
      isGenerating: true,
      agentStatus: "running",
      transcriptPartial: true,
      transcriptLoadedTurns: 2,
      transcriptTotalTurns: 3,
    },
  });

  await page.goto("/");
  await expect(page.getByText("Completed Answer 2")).toBeVisible();

  // Inject true live paged + running state (Zustand persist does not store isGenerating/abortController)
  await page.evaluate(async ([ws, doneTurnData, runningTurnData, liveMsgs]) => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")?.name;
    if (!storeUrl) throw new Error("Missing app store module");
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const controller = new AbortController();
    (window as any).__FORK_SOURCE_ABORT__ = controller;
    useAppStore.setState({
      conversationTurns: [doneTurnData, runningTurnData],
      taskFlow: liveMsgs,
      currentTurnId: "run-t3",
      isGenerating: true,
      agentStatus: "running",
      abortController: controller,
      transcriptPartial: true,
      transcriptLoadedTurns: 2,
      transcriptTotalTurns: 3,
    });
    useAppStore.getState().updateRuntimeForSession(`${ws}:5301`, {
      conversationTurns: [doneTurnData, runningTurnData],
      taskFlow: liveMsgs,
      currentTurnId: "run-t3",
      isGenerating: true,
      agentStatus: "running",
      abortController: controller,
      transcriptPartial: true,
      transcriptLoadedTurns: 2,
      transcriptTotalTurns: 3,
    });
  }, [WORKSPACE, doneTurn, runningTurn, liveMessages] as const);

  // Empty session Fork menu item is disabled
  await page.getByTestId("session-item-5302").click({ button: "right" });
  await expect(page.getByTestId("session-fork-5302")).toBeDisabled();
  await page.keyboard.press("Escape");

  // Running + paged session Fork hydrates full history via load_project_session and skips Turn 3
  await page.getByTestId("session-item-5301").click({ button: "right" });
  await expect(page.getByTestId("session-fork-5301")).toBeEnabled();
  await page.getByTestId("session-fork-5301").click();

  await expect(page.getByTestId("session-fork-banner")).toContainText("第 2 轮");
  await expect(page.getByText("Old Page Answer")).toBeVisible();
  await expect(page.getByText("Completed Answer 2")).toBeVisible();
  await expect(page.getByText("In-flight Turn 3")).toHaveCount(0);

  const sourceState = await page.evaluate(() => ({
    loads: (window as any).__FORK_TEST_LOADS__ || [],
    aborted: Boolean((window as any).__FORK_SOURCE_ABORT__?.signal?.aborted),
  }));
  expect(sourceState.loads.some((entry: any) => entry.sessionId === 5301)).toBe(true);
  expect(sourceState.aborted).toBe(false);
});
