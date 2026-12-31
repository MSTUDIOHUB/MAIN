import { expect, test, type Page } from "@playwright/test";

const WORKSPACE = "/tmp/e2e-sidebar-multiselect";
const GLOBAL_KEY = "__MAIN_GLOBAL_CHAT__";

interface SeedOptions {
  language?: "zh" | "en";
  currentWorkspace?: string;
  currentSessionId?: number | null;
  workspaceSessions?: any[];
  globalSessions?: any[];
  diskSessionsByScope?: Record<string, Record<number, any>>;
  runtimeBySessionKey?: Record<string, any>;
}

async function seedApp(page: Page, options: SeedOptions = {}) {
  await page.addInitScript((opts) => {
    const seededKey = "__e2e_multiselect_seeded__";
    const initialDisk: Record<string, Record<number, any>> = JSON.parse(
      JSON.stringify(opts.diskSessionsByScope || {}),
    );
    const loadDisk = () => {
      try {
        const raw = window.sessionStorage.getItem("__e2e_multiselect_disk__");
        return raw ? JSON.parse(raw) : initialDisk;
      } catch {
        return initialDisk;
      }
    };
    const saveDisk = (data: Record<string, Record<number, any>>) => {
      try {
        window.sessionStorage.setItem("__e2e_multiselect_disk__", JSON.stringify(data));
      } catch {}
    };

    const ws = opts.currentWorkspace ?? "/tmp/e2e-sidebar-multiselect";
    const globalKey = "__MAIN_GLOBAL_CHAT__";
    const scopeKey = ws || globalKey;

    if (!window.sessionStorage.getItem(seededKey)) {
      window.sessionStorage.setItem(seededKey, "1");
      saveDisk(initialDisk);

      const activeId = opts.currentSessionId ?? opts.workspaceSessions?.[0]?.id ?? null;
      const activeRuntime = activeId && opts.runtimeBySessionKey?.[`${scopeKey}:${activeId}`]
        ? opts.runtimeBySessionKey[`${scopeKey}:${activeId}`]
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
            selectedWorkspace: ws || "/tmp/e2e-sidebar-multiselect",
            currentSessionId: activeId,
            workspaces: [
              {
                path: "/tmp/e2e-sidebar-multiselect",
                name: "MultiSelectProj",
                addedAt: 1000,
                lastActiveAt: 2000,
              },
            ],
            activeSessionByWorkspace: {
              ...(opts.workspaceSessions?.length
                ? { "/tmp/e2e-sidebar-multiselect": opts.workspaceSessions[0].id }
                : {}),
              ...(opts.globalSessions?.length
                ? { [globalKey]: opts.globalSessions[0].id }
                : {}),
              ...(activeId != null ? { [scopeKey]: activeId } : {}),
            },
            sessionsByWorkspace: {
              "/tmp/e2e-sidebar-multiselect": opts.workspaceSessions || [],
              [globalKey]: opts.globalSessions || [],
            },
            taskFlow: activeRuntime?.taskFlow || [],
            agentMessages: activeRuntime?.agentMessages || [],
            conversationTurns: activeRuntime?.conversationTurns || [],
            currentTurnId: activeRuntime?.currentTurnId ?? null,
            selectedMainModeKey: "main_mode",
            pendingRunDecision: null,
            pendingRunDecisionResolver: null,
            agentStatus: "idle",
            isGenerating: false,
            runtimeBySessionKey: opts.runtimeBySessionKey || {},
          },
          version: 0,
        }),
      );
    }

    const deletedCalls: Array<{ workspace: string; sessionId: number; expectedMembers?: any[] }> = [];
    (window as any).__MULTI_DELETE_CALLS__ = deletedCalls;
    (window as any).__MULTI_GET_DISK__ = loadDisk;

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
      if (cmd === "get_workspace_root") return ws;
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") {
        return String(args?.path ?? ws);
      }
      if (cmd === "list_project_sessions" || cmd === "rebuild_project_sessions_index") {
        const db = loadDisk();
        const scope = String(args?.workspace ?? "");
        const bucket = db[scope] || {};
        return Object.values(bucket).map(toListEntry);
      }
      if (cmd === "load_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace ?? "");
        const sid = Number(args?.sessionId);
        return db[scope]?.[sid] ? JSON.parse(JSON.stringify(db[scope][sid])) : null;
      }
      if (cmd === "save_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace ?? "");
        const session = args?.session as any;
        if (!db[scope]) db[scope] = {};
        const nextRev = Number(db[scope][session.id]?.storageRevision || session.storageRevision || 0) + 1;
        const stored = { ...JSON.parse(JSON.stringify(session)), storageRevision: nextRev, storageStatus: "ok" };
        db[scope][session.id] = stored;
        saveDisk(db);
        return toListEntry(stored);
      }
      if (cmd === "delete_project_session") {
        const db = loadDisk();
        const scope = String(args?.workspace ?? "");
        const sid = Number(args?.sessionId);
        const expectedMembers = args?.expectedMembers as Array<{ sessionId: string }> | undefined;
        deletedCalls.push({ workspace: scope, sessionId: sid, expectedMembers });
        if (db[scope]) {
          delete db[scope][sid];
          if (expectedMembers) {
            for (const m of expectedMembers) {
              delete db[scope][Number(m.sessionId)];
            }
          }
          saveDisk(db);
        }
        return Object.values(db[scope] || {}).map(toListEntry);
      }
      if (cmd === "delete_chat_session_temp_files") return null;
      if (cmd === "get_git_status") {
        return { isRepo: false, gitAvailable: true, clean: true };
      }
      return null;
    };
  }, options);
}

function makeSession(id: number, title: string, updatedAtMs: number, overrides: Record<string, any> = {}) {
  const iso = new Date(updatedAtMs).toISOString();
  return {
    id,
    title,
    date: iso,
    updatedAt: iso,
    updatedAtMs,
    active: false,
    storageStatus: "ok",
    storageRevision: 1,
    recordingDisabled: false,
    planLifecycleEpoch: `epoch_${id}`,
    messages: [{ id: `msg_${id}`, type: "user", content: `Hello ${id}` }],
    ...overrides,
  };
}

test("multi-select older collapsed sessions with Shift+click range and batch delete without resurrection", async ({ page }) => {
  const base = Date.now();
  const wsSessions = Array.from({ length: 9 }, (_, i) =>
    makeSession(2000 + i, `Old Session ${i + 1}`, base - (i + 1) * 60_000, { active: i === 0 }),
  );
  const diskWs: Record<number, any> = {};
  for (const s of wsSessions) diskWs[s.id] = s;

  await seedApp(page, {
    workspaceSessions: wsSessions,
    currentSessionId: wsSessions[0].id,
    diskSessionsByScope: { [WORKSPACE]: diskWs },
  });

  await page.goto("/");
  await expect(page.getByTestId("session-item-2000")).toBeVisible();
  // Older sessions beyond RECENT_SESSIONS (5) are hidden until expanded
  await expect(page.getByTestId("session-item-2008")).toHaveCount(0);

  // Enter multi-select via topbar button
  await page.getByTestId("sidebar-select-toggle").click();
  await expect(page.getByTestId("sidebar-selection-bar")).toBeVisible();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 0 项");

  // Expand older history
  await page.getByTestId("sidebar-more-history").click();
  await expect(page.getByTestId("session-item-2008")).toBeVisible();

  // Select session 2005, then Shift+click session 2008 to select contiguous range (2005..2008 = 4 items)
  await page.getByTestId("session-select-checkbox-2005").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 1 项");
  await page.getByTestId("session-select-checkbox-2008").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 4 项");

  for (const id of [2005, 2006, 2007, 2008]) {
    await expect(page.getByTestId(`session-item-${id}`)).toHaveAttribute("data-selected", "true");
  }

  // Open dialog then cancel -> selection preserved
  await page.getByTestId("sidebar-batch-delete").click();
  const dialog = page.getByTestId("batch-delete-sessions-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("删除 4 个会话");
  await page.getByTestId("batch-delete-sessions-cancel").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 4 项");

  // Open dialog again and confirm -> all 4 deleted from UI and disk, none resurrected
  await page.getByTestId("sidebar-batch-delete").click();
  await expect(dialog).toBeVisible();
  await page.getByTestId("batch-delete-sessions-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("sidebar-selection-bar")).toHaveCount(0);

  for (const id of [2005, 2006, 2007, 2008]) {
    await expect(page.getByTestId(`session-item-${id}`)).toHaveCount(0);
  }
  for (const id of [2000, 2001, 2002, 2003, 2004]) {
    await expect(page.getByTestId(`session-item-${id}`)).toBeVisible();
  }

  const remainingDiskIds = await page.evaluate((ws) => {
    const db = (window as any).__MULTI_GET_DISK__();
    return Object.keys(db[ws] || {}).map(Number).sort((a, b) => a - b);
  }, WORKSPACE);
  expect(remainingDiskIds).toEqual([2000, 2001, 2002, 2003, 2004]);

  const deleteCalls = await page.evaluate(() => (window as any).__MULTI_DELETE_CALLS__);
  expect(deleteCalls.map((c: any) => c.sessionId).sort((a: number, b: number) => a - b)).toEqual([
    2005, 2006, 2007, 2008,
  ]);
});

test("multi-select across workspace and global chat switches active session and handles empty workspace", async ({ page }) => {
  const base = Date.now();
  const wsSessions = [
    makeSession(3000, "WS Active", base - 1_000, { active: true }),
    makeSession(3001, "WS Second", base - 2_000),
    makeSession(3002, "WS Third", base - 3_000),
  ];
  const globalSessions = [
    makeSession(4000, "Global One", base - 1_000, { active: true }),
    makeSession(4001, "Global Two", base - 2_000),
  ];
  const diskWs: Record<number, any> = {};
  for (const s of wsSessions) diskWs[s.id] = s;
  const diskGlobal: Record<number, any> = {};
  for (const s of globalSessions) diskGlobal[s.id] = s;

  await seedApp(page, {
    workspaceSessions: wsSessions,
    globalSessions,
    currentSessionId: 3000,
    diskSessionsByScope: { [WORKSPACE]: diskWs, [GLOBAL_KEY]: diskGlobal },
  });

  await page.goto("/");
  await expect(page.getByTestId("session-item-3000")).toHaveAttribute("aria-current", "page");

  await page.getByTestId("sidebar-select-toggle").click();
  await page.getByTestId("session-select-checkbox-3000").click();
  await page.getByTestId("session-select-checkbox-3001").click();
  await page.getByTestId("session-select-checkbox-4000").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 3 项");

  await page.getByTestId("sidebar-batch-delete").click();
  const list = page.getByTestId("batch-delete-sessions-list");
  // Multi-scope badges are shown when deleting across scopes
  await expect(list).toContainText("MultiSelectProj");
  await expect(list).toContainText("全局聊天");
  await page.getByTestId("batch-delete-sessions-confirm").click();

  await expect(page.getByTestId("session-item-3000")).toHaveCount(0);
  await expect(page.getByTestId("session-item-3001")).toHaveCount(0);
  await expect(page.getByTestId("session-item-4000")).toHaveCount(0);
  await expect(page.getByTestId("session-item-3002")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("session-item-4001")).toBeVisible();

  // Now delete the last remaining workspace session -> clean empty state
  await page.getByTestId("sidebar-select-toggle").click();
  await page.getByTestId("session-select-checkbox-3002").click();
  await page.getByTestId("sidebar-batch-delete").click();
  await page.getByTestId("batch-delete-sessions-confirm").click();

  await expect(page.getByTestId("session-item-3002")).toHaveCount(0);
  await expect(page.getByTestId("chat-empty-state")).toBeVisible();
});

test("entry points from session menu, workspace menu, select-all indeterminate, and Escape exit", async ({ page }) => {
  const base = Date.now();
  const wsSessions = Array.from({ length: 7 }, (_, i) =>
    makeSession(5000 + i, `Menu Session ${i + 1}`, base - (i + 1) * 10_000, { active: i === 0 }),
  );
  const diskWs: Record<number, any> = {};
  for (const s of wsSessions) diskWs[s.id] = s;

  await seedApp(page, {
    workspaceSessions: wsSessions,
    currentSessionId: 5000,
    diskSessionsByScope: { [WORKSPACE]: diskWs },
  });

  await page.goto("/");

  // Enter selection mode from session context menu -> pre-selects that session
  const row5001 = page.getByTestId("session-item-5001");
  await row5001.hover();
  await page.getByTestId("session-menu-trigger-5001").click();
  await expect(page.getByTestId("sidebar-session-menu")).toBeVisible();
  await page.getByTestId("session-select-5001").click();

  await expect(page.getByTestId("sidebar-selection-bar")).toBeVisible();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 1 项");
  await expect(page.getByTestId("session-select-checkbox-5001")).toBeChecked();

  // Workspace select-all checkbox is indeterminate when 1 of 5 visible sessions is selected
  const wsSelectAll = page.getByTestId("workspace-select-all");
  await expect.poll(() => wsSelectAll.evaluate((el: HTMLInputElement) => el.indeterminate)).toBe(true);
  await expect(wsSelectAll).not.toBeChecked();

  // Toggle workspace select-all -> selects all 5 visible sessions
  await wsSelectAll.click();
  await expect(wsSelectAll).toBeChecked();
  await expect.poll(() => wsSelectAll.evaluate((el: HTMLInputElement) => el.indeterminate)).toBe(false);
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 5 项");

  // Escape exits selection mode
  await page.getByTestId("sidebar-selection-cancel").focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sidebar-selection-bar")).toHaveCount(0);

  // Enter selection mode from workspace menu -> auto-expands older history
  await expect(page.getByTestId("session-item-5006")).toHaveCount(0);
  await page.getByTestId("sidebar-workspace-row").getByTestId("sidebar-workspace-more").click();
  await expect(page.getByTestId("sidebar-workspace-menu")).toBeVisible();
  await page.getByTestId("workspace-select-sessions").click();

  await expect(page.getByTestId("sidebar-selection-bar")).toBeVisible();
  await expect(page.getByTestId("session-item-5006")).toBeVisible();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 0 项");
});

test("batch delete with collaboration group reviews drafts and requires discard confirmation", async ({ page }) => {
  const base = Date.now();
  const ownerIdentity = {
    sessionKey: `${WORKSPACE}:6000`,
    sessionEpoch: "epoch_6000",
    turnId: "turn_main",
    runId: "run_main",
    attemptId: "run_main.1",
  };
  const memberIdentity = {
    sessionId: 6001,
    sessionKey: `${WORKSPACE}:6001`,
    sessionEpoch: "epoch_6001",
    turnId: "turn_sub",
    runId: "run_sub",
    attemptId: "run_sub.1",
  };
  const draft = {
    id: "draft_1",
    baseVersion: "v1",
    path: "Assets/Scripts/Bag.cs",
    search: "old",
    content: "new",
  };
  const batch = {
    id: "batch_1",
    state: "completed",
    assignments: [
      {
        taskId: "bag",
        title: "Bag refactor",
        targets: ["Assets/Scripts/Bag.cs"],
        attempt: 1,
        owner: ownerIdentity,
        phase: "returned",
        member: memberIdentity,
        drafts: [draft],
      },
    ],
  };
  const parentSession = makeSession(6000, "Collab Parent", base - 1_000, {
    active: true,
    runtimeSnapshot: {
      conversationTurns: [{ id: "turn_main", collaboration: batch }],
    },
  });
  const childSession = makeSession(6001, "Bag Worker", base - 1_500, {
    collaborationMember: {
      parent: ownerIdentity,
      batchId: "batch_1",
      taskId: "bag",
      targets: ["Assets/Scripts/Bag.cs"],
      position: 0,
      startedAt: base - 1_500,
      attempt: 1,
    },
    managedDispatch: { turnId: "turn_sub", operationId: "op_sub_1" },
    runtimeSnapshot: {
      conversationTurns: [
        {
          id: "turn_sub",
          sessionWorkReport: { run: memberIdentity, message: "done", revision: 1, drafts: [draft] },
        },
      ],
    },
  });
  const regularSession = makeSession(6002, "Regular Old", base - 5_000);
  const survivorSession = makeSession(6003, "Survivor", base - 6_000);

  await seedApp(page, {
    workspaceSessions: [parentSession, childSession, regularSession, survivorSession],
    currentSessionId: 6003,
    diskSessionsByScope: {
      [WORKSPACE]: {
        6000: parentSession,
        6001: childSession,
        6002: regularSession,
        6003: survivorSession,
      },
    },
  });

  await page.goto("/");
  await expect(page.getByTestId("session-item-6000")).toBeVisible();
  await expect(page.getByTestId("session-item-6002")).toBeVisible();

  await page.getByTestId("sidebar-select-toggle").click();
  await page.getByTestId("session-select-checkbox-6000").click();
  await page.getByTestId("session-select-checkbox-6002").click();
  await page.getByTestId("sidebar-batch-delete").click();

  const dialog = page.getByTestId("batch-delete-sessions-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("batch-group-delete-summary")).toContainText("1 个二级会话");

  const confirmBtn = page.getByTestId("batch-delete-sessions-confirm");
  const discardCheckbox = page.getByTestId("discard-batch-group-drafts");
  await expect(discardCheckbox).toBeVisible();
  await expect(confirmBtn).toBeDisabled();

  await discardCheckbox.check();
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();

  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("session-item-6000")).toHaveCount(0);
  await expect(page.getByTestId("session-item-6002")).toHaveCount(0);
  await expect(page.getByTestId("session-item-6003")).toBeVisible();

  const remainingDiskIds = await page.evaluate((ws) => {
    const db = (window as any).__MULTI_GET_DISK__();
    return Object.keys(db[ws] || {}).map(Number).sort((a, b) => a - b);
  }, WORKSPACE);
  expect(remainingDiskIds).toEqual([6003]);
});

test("Shift+click handles reverse, chained ranges, select-all reset, and collapsed hidden anchor", async ({ page }) => {
  const base = Date.now();
  const wsSessions = Array.from({ length: 9 }, (_, i) =>
    makeSession(3000 + i, `Range Session ${i + 1}`, base - (i + 1) * 60_000, { active: i === 0 }),
  );
  const diskWs: Record<number, any> = {};
  for (const s of wsSessions) diskWs[s.id] = s;

  await seedApp(page, {
    workspaceSessions: wsSessions,
    currentSessionId: wsSessions[0].id,
    diskSessionsByScope: { [WORKSPACE]: diskWs },
  });

  await page.goto("/");
  await expect(page.getByTestId("session-item-3000")).toBeVisible();
  await page.getByTestId("sidebar-select-toggle").click();
  await page.getByTestId("sidebar-more-history").click();
  await expect(page.getByTestId("session-item-3008")).toBeVisible();

  // Reverse Shift range: 3008 -> Shift+click 3005 selects 3005..3008 (4 items).
  await page.getByTestId("session-select-checkbox-3008").click();
  await page.getByTestId("session-select-checkbox-3005").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 4 项");
  for (const id of [3005, 3006, 3007, 3008]) {
    await expect(page.getByTestId(`session-item-${id}`)).toHaveAttribute("data-selected", "true");
  }

  // Select all -> deselect all clears anchor cleanly.
  await page.getByTestId("sidebar-select-all").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 9 项");
  await page.getByTestId("sidebar-select-all").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 0 项");

  // Chained Shift range: 3001 -> Shift+3003 -> Shift+3006 selects 3001..3006 (6 items).
  await page.getByTestId("session-select-checkbox-3001").click();
  await page.getByTestId("session-select-checkbox-3003").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 3 项");
  await page.getByTestId("session-select-checkbox-3006").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 6 项");
  for (const id of [3001, 3002, 3003, 3004, 3005, 3006]) {
    await expect(page.getByTestId(`session-item-${id}`)).toHaveAttribute("data-selected", "true");
  }

  // Reset selection, anchor on older session 3008, collapse history so anchor is hidden,
  // then Shift+click visible session 3002 -> toggles only 3002 (no hidden rows pulled in).
  await page.getByTestId("sidebar-select-all").click();
  await page.getByTestId("sidebar-select-all").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 0 项");
  await page.getByTestId("session-select-checkbox-3008").click();
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 1 项");
  await page.getByTestId("sidebar-more-history").click();
  await expect(page.getByTestId("session-item-3008")).toHaveCount(0);
  await page.getByTestId("session-select-checkbox-3002").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("session-item-3002")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("sidebar-selection-count")).toContainText("已选 2 项");
  for (const id of [3000, 3001, 3003, 3004]) {
    await expect(page.getByTestId(`session-item-${id}`)).not.toHaveAttribute("data-selected", "true");
  }
});
