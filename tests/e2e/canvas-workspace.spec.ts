import { expect, test, type Page } from "@playwright/test";
import type { StoredCanvasBoard } from "../../src/lib/canvasStorage";

const studio = "/tmp/main-e2e-canvas-studio";
const archive = "/tmp/main-e2e-canvas-archive";
const globalScope = "__MAIN_GLOBAL_CHAT__";
const paths = ["design/gameplay.md", "engine/gameplay.md", "config/balance.json", "notes/backlog.md"];
const storagePrefix = "canvas-native-fixture:";
const reply = "# Encounter summary\n\nThe encounter starts with a supply check.";

test.use({ viewport: { width: 1600, height: 960 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ studio, archive, globalScope, paths, storagePrefix, reply }) => {
    const now = Date.now();
    const turn = {
      id: "canvas-test-reply", mode: "chat", status: "done", title: "Summarize the encounter",
      userPrompt: "Summarize the encounter", summary: reply, blockIds: [1, 2], createdAt: now,
    };
    const messages = [
      { id: 1, type: "user", turnId: turn.id, content: turn.userPrompt },
      { id: 2, type: "agent", turnId: turn.id, content: reply, visibility: "assistant_final", streaming: false },
    ];
    const createSession = (id: number, title: string, hasReply = false) => {
      const blocks = hasReply ? messages : [];
      const turns = hasReply ? [turn] : [];
      return {
        id, title, active: true, updatedAtMs: now, storageRevision: 1, storageStatus: "ok",
        messageCount: blocks.length, turnCount: turns.length, messages: blocks,
        runtimeSnapshot: { taskFlow: blocks, conversationTurns: turns },
      };
    };
    const sessions = {
      [studio]: createSession(7201, "Studio chat", true),
      [archive]: createSession(7202, "Archive chat"),
      [globalScope]: createSession(7203, "Global session"),
    };
    if (!sessionStorage.getItem("canvas-fixture-ready")) {
      sessionStorage.setItem("canvas-fixture-ready", "1");
      localStorage.setItem("local-agent-ide", JSON.stringify({
        state: {
          config: { language: "en", sessionRecordingEnabled: true },
          currentWorkspace: studio,
          selectedWorkspace: studio,
          currentSessionId: sessions[studio].id,
          workspaces: [
            { path: studio, name: "Studio" },
            { path: archive, name: "Archive" },
          ],
          activeSessionByWorkspace: Object.fromEntries(Object.entries(sessions).map(([scope, record]) => [scope, record.id])),
          sessionsByWorkspace: Object.fromEntries(Object.entries(sessions).map(([scope, record]) => [scope, [record]])),
        },
        version: 0,
      }));
    }

    const pickerCalls: Array<{ multiple: boolean; directory: boolean }> = [];
    const metadataCalls: Array<{ workspace: string; path: string }> = [];
    Object.assign(window, { canvasFixture: { pickerCalls, metadataCalls } });
    let callbackId = 0;
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: () => ++callbackId,
        unregisterCallback() {},
        invoke: async (command: string, args: Record<string, any> = {}) => {
          const workspace = args.workspace || globalScope;
          const session = sessions[workspace];
          switch (command) {
            case "plugin:event|listen":
              return ++callbackId;
            case "list_all_session_snapshots":
              return Object.entries(sessions).map(([scope, snapshot]) => ({
                workspace: scope,
                sessionId: String(snapshot.id),
                revision: snapshot.storageRevision,
                snapshot,
                updatedAtMs: now,
              }));
            case "list_legacy_session_files":
            case "discover_personal_agent_skills":
            case "list_plan_documents":
            case "list_directory":
              return [];
            case "finalize_legacy_session_import":
              return 0;
            case "cleanup_legacy_image_studio_outputs":
              return { removedDirectories: 0 };
            case "get_git_status":
              return { isRepo: false, gitAvailable: true, clean: true };
            case "canonicalize_workspace_path":
            case "set_workspace_root":
              return args.path;
            case "list_project_sessions":
            case "rebuild_project_sessions_index":
              return session ? [session] : [];
            case "load_project_session":
            case "load_project_session_meta":
              return session;
            case "load_project_session_page":
              return {
                sessionId: String(session.id),
                turns: session.runtimeSnapshot.conversationTurns,
                messages: session.messages,
                startTurnIndex: 0,
                endTurnIndex: session.turnCount,
                totalTurns: session.turnCount,
                hasMore: false,
                nextBeforeTurnIndex: null,
              };
            case "save_project_session":
              return { ...args.session, storageStatus: "ok", storageRevision: args.session.storageRevision + 1 };
            case "plugin:dialog|open":
              pickerCalls.push(args.options);
              return paths.map(path => `${studio}/${path}`);
            case "get_file_metadata":
              metadataCalls.push({ workspace, path: args.path });
              return { path: `${workspace}/${args.path}`, sizeBytes: 64, modifiedMs: now };
            case "read_file_window": {
              if (workspace !== studio || args.path !== "notes/backlog.md") throw new Error("Unexpected preview request.");
              const content = "# Project backlog preview";
              return {
                path: args.path, content, contentVersion: "test-file-version",
                startLine: 1, endLine: 1, totalLines: 1, totalChars: content.length,
                returnedChars: content.length, truncated: false, nextStartLine: null,
              };
            }
            case "load_canvas_board":
              return JSON.parse(sessionStorage.getItem(storagePrefix + args.scope) || "null");
            case "save_canvas_board": {
              const key = storagePrefix + args.scope;
              const current = JSON.parse(sessionStorage.getItem(key) || "null") as StoredCanvasBoard | null;
              if ((current?.revision ?? 0) !== args.expectedRevision) {
                throw new Error("CANVAS_REVISION_CONFLICT: Fixture revision changed.");
              }
              const revision = args.expectedRevision + 1;
              sessionStorage.setItem(key, JSON.stringify({ revision, board: args.board }));
              return revision;
            }
            default:
              return null;
          }
        },
      },
    });
  }, { studio, archive, globalScope, paths, storagePrefix, reply });
  await page.goto("/");
});

async function selectSurface(page: Page, name: "MAIN" | "MAIN Canvas") {
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
}

async function addNote(page: Page, title: string, markdown: string) {
  await page.getByRole("button", { name: "New note", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New note", exact: true });
  await dialog.getByLabel("Title", { exact: true }).fill(title);
  await dialog.getByLabel("Markdown body", { exact: true }).fill(markdown);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
}

function readFixtureBoard(page: Page, scope: string): Promise<StoredCanvasBoard | null> {
  return page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "null"), storagePrefix + scope);
}

test("keeps a Canvas draft and its exact file references when changing links and workbench views", async ({ page }) => {
  const draft = page.getByTestId("composer-textarea");
  const canvas = page.getByTestId("canvas-workspace");
  const files = canvas.getByTestId("canvas-file-card");
  const sidebar = page.getByTestId("workspace-sidebar");
  const mainSidebarWidth = await sidebar.evaluate(element => element.getBoundingClientRect().width);
  expect(mainSidebarWidth).toBeGreaterThanOrEqual(220);
  await draft.fill("Keep this existing draft.");
  await selectSurface(page, "MAIN Canvas");
  await expect(canvas.getByText("Your canvas is empty")).toBeVisible();
  await expect.poll(() => sidebar.evaluate(element => element.getBoundingClientRect().width)).toBeLessThanOrEqual(68);
  expect(await sidebar.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThanOrEqual(60);
  await expect(sidebar.getByTestId("canvas-sidebar-workspace")).toHaveCount(2);
  await expect(sidebar.getByRole("button", { name: "Studio", exact: true })).toHaveCount(1);
  await expect(sidebar.getByRole("button", { name: "Archive", exact: true })).toHaveCount(1);
  await expect(draft).toHaveValue("Keep this existing draft.");

  await addNote(page, "Combat draft", "Include the opening combat phase.");
  await canvas.getByRole("button", { name: "Add files", exact: true }).click();
  await expect(files).toHaveCount(4);
  const calls = await page.evaluate(() => (window as typeof window & {
    canvasFixture: {
      pickerCalls: Array<{ multiple: boolean; directory: boolean }>;
      metadataCalls: Array<{ workspace: string; path: string }>;
    };
  }).canvasFixture);
  expect(calls.pickerCalls).toMatchObject([{ multiple: true, directory: false }]);
  expect(calls.metadataCalls).toEqual(paths.map(path => ({ workspace: studio, path })));

  await canvas.getByRole("button", { name: "Fit canvas" }).click();
  for (const path of paths.slice(0, 3)) {
    await files.filter({ has: page.getByText(path, { exact: true }) }).getByRole("button", { name: /^Select / }).click();
  }
  await canvas.getByRole("button", { name: "Link to note", exact: true }).click();
  await page.getByRole("dialog", { name: "Choose a note to link" }).getByRole("button", { name: "Link files" }).click();
  const note = canvas.getByTestId("canvas-note-card").filter({ hasText: "Combat draft" });
  await expect(note.getByText("3 linked files")).toBeVisible();
  await note.getByRole("button", { name: "Draft from references" }).click();
  await expect(draft).toHaveValue(/Keep this existing draft\.[\s\S]+Combat draft[\s\S]+opening combat phase/);
  const chips = page.getByTestId("composer-canvas-reference");
  await expect(chips).toHaveText(paths.slice(0, 3));

  await note.getByRole("button", { name: "3 linked files" }).click();
  const references = page.getByRole("dialog", { name: "Linked files" });
  await expect(references.getByText("design/gameplay.md", { exact: true })).toBeVisible();
  await expect(references.getByText("engine/gameplay.md", { exact: true })).toBeVisible();
  await references.getByRole("button", { name: "Remove link to balance.json" }).click();
  await expect(references.getByTitle("config/balance.json", { exact: true })).toHaveCount(0);
  await references.getByRole("button", { name: "Close", exact: true }).click();
  await expect(note.getByText("2 linked files")).toBeVisible();
  await expect(chips).toHaveText(paths.slice(0, 3));

  await selectSurface(page, "MAIN");
  await expect(canvas).toHaveCount(0);
  await expect.poll(() => sidebar.evaluate(element => element.getBoundingClientRect().width)).toBe(mainSidebarWidth);
  await expect(draft).toHaveValue(/Keep this existing draft\.[\s\S]+Combat draft/);
  await expect(chips).toHaveText(paths.slice(0, 3));
  await selectSurface(page, "MAIN Canvas");
  await expect(note.getByText("2 linked files")).toBeVisible();
  await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.edges.length).toBe(2);

  await page.reload();
  await expect(canvas).toBeVisible();
  await expect(files).toHaveCount(4);
  await expect(note.getByText("2 linked files")).toBeVisible();
  await expect(note).toContainText("Include the opening combat phase.");

  await files.getByRole("button", { name: "Preview file backlog.md", exact: true }).click();
  const preview = page.getByTestId("file-panel");
  await expect(preview.getByText("Project backlog preview", { exact: true })).toBeVisible();
  await expect(preview).toHaveCSS("position", "absolute");
  await preview.getByRole("button", { name: "Close file panel", exact: true }).click();
  await expect(preview).toHaveCount(0);
  await expect(note.getByText("2 linked files")).toBeVisible();
});

test("stores completed replies in the selected board and separates project and global boards", async ({ page }) => {
  const canvas = page.getByTestId("canvas-workspace");
  const notes = canvas.getByTestId("canvas-note-card");
  const sidebar = page.getByTestId("workspace-sidebar");
  const sessions = page.getByTestId("canvas-sidebar-sessions");
  const studioTile = sidebar.getByRole("button", { name: "Studio", exact: true });
  const archiveTile = sidebar.getByRole("button", { name: "Archive", exact: true });
  const globalTile = sidebar.getByRole("button", { name: "Global chat", exact: true });
  await selectSurface(page, "MAIN Canvas");
  await expect(studioTile).toHaveAttribute("aria-current", "true");
  await studioTile.click();
  await expect(sessions).toBeVisible();
  await sessions.getByTestId("session-item-7201").press("Escape");
  await expect(sessions).toHaveCount(0);
  await expect(studioTile).toBeFocused();
  await studioTile.click();
  await sessions.getByTestId("session-item-7201").click();
  await expect(sessions).toHaveCount(0);
  await page.getByTestId("assistant-final").getByRole("button", { name: "Add to canvas" }).click();
  await expect(notes).toHaveText([/Encounter summary[\s\S]+The encounter starts with a supply check/]);
  await expect.poll(() => readFixtureBoard(page, studio)).toMatchObject({
    board: {
      nodes: [{
        kind: "note",
        title: "Encounter summary",
        markdown: reply,
        source: { sessionKey: `${studio}:7201`, turnId: "canvas-test-reply", messageId: "2" },
      }],
    },
  });

  await archiveTile.click();
  await expect(archiveTile).toHaveAttribute("aria-current", "true");
  await expect(canvas.getByText("Your canvas is empty")).toBeVisible();
  await addNote(page, "Archive draft", "Only this project should see this draft.");
  await expect(notes).toHaveText([/Archive draft/]);

  await globalTile.click();
  await expect(canvas.getByText("Global draft board")).toBeVisible();
  await expect(globalTile).toHaveAttribute("aria-current", "true");
  await globalTile.click();
  await expect(sessions).toBeVisible();
  await sessions.getByTestId("session-item-7203").click();
  await expect(sessions).toHaveCount(0);
  await expect(canvas.getByRole("button", { name: "Add files", exact: true })).toHaveCount(0);
  await expect(canvas.getByText("Your canvas is empty")).toBeVisible();
  await addNote(page, "Global note", "This is separate from both projects.");
  await expect(notes).toHaveText([/Global note/]);

  await studioTile.click();
  await expect(notes).toHaveText([/Encounter summary/]);
  await expect.poll(async () => (await readFixtureBoard(page, archive))?.board.nodes.map(node => node.title)).toEqual(["Archive draft"]);
  await expect.poll(async () => (await readFixtureBoard(page, globalScope))?.board.nodes.map(node => node.title)).toEqual(["Global note"]);
});
