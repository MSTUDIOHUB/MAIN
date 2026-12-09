import { expect, test, type Locator, type Page } from "@playwright/test";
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
          config: {
            language: "en",
            sessionRecordingEnabled: true,
            activeProfile: "local",
            local: {
              provider: "LM Studio",
              endpoint: "http://127.0.0.1:1234/v1",
              model: "canvas-fixture-model",
              contextLimit: 16384,
              apiKey: "",
            },
          },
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
    const webFetchCalls: string[] = [];
    const assetCalls: Array<{ command: string; sourcePath?: string; fileName?: string }> = [];
    const streamCalls: Array<Record<string, unknown>> = [];
    Object.assign(window, { canvasFixture: { pickerCalls, metadataCalls, webFetchCalls, assetCalls, streamCalls } });
    const assetStorageKey = `${storagePrefix}assets`;
    const readAssetMap = (): Record<string, { meta: Record<string, unknown>; content: Record<string, unknown> }> =>
      JSON.parse(sessionStorage.getItem(assetStorageKey) || "{}");
    const writeAssetMap = (map: Record<string, { meta: Record<string, unknown>; content: Record<string, unknown> }>) =>
      sessionStorage.setItem(assetStorageKey, JSON.stringify(map));
    const tinyPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const callbacks: Record<number, (event: unknown) => void> = {};
    const listeners: Record<string, Array<{ eventId: number; handler: number }>> = {};
    const emitEvent = (event: string, payload: unknown) => {
      for (const entry of listeners[event] ?? []) {
        callbacks[entry.handler]?.({ event, payload });
      }
    };
    let callbackId = 0;
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: (callback: (event: unknown) => void) => {
          const id = ++callbackId;
          callbacks[id] = callback;
          return id;
        },
        unregisterCallback(id: number) {
          delete callbacks[Number(id)];
        },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          const workspace = args.workspace || globalScope;
          const session = sessions[workspace];
          switch (command) {
            case "plugin:event|listen": {
              const eventId = ++callbackId;
              const event = String(args.event ?? "");
              const handler = Number(args.handler ?? 0);
              if (event && handler) (listeners[event] ??= []).push({ eventId, handler });
              return eventId;
            }
            case "plugin:event|unlisten": {
              const event = String(args.event ?? "");
              const eventId = Number(args.eventId ?? 0);
              if (event && listeners[event]) {
                listeners[event] = listeners[event].filter(entry => entry.eventId !== eventId);
              }
              return null;
            }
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
            case "plugin:dialog|open": {
              pickerCalls.push(args.options);
              const title = String(args.options?.title ?? "").toLowerCase();
              if (title.includes("asset") || title.includes("素材") || !args.options?.defaultPath) {
                return ["/tmp/main-e2e-external/design-brief.md"];
              }
              return paths.map(path => `${studio}/${path}`);
            }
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
            case "ingest_canvas_asset_file": {
              const sourcePath = String(args.sourcePath ?? "");
              assetCalls.push({ command, sourcePath });
              const fileName = sourcePath.split(/[\\/]/).pop() || "design-brief.md";
              const isImage = /\.(png|jpe?g|webp|gif)$/i.test(fileName);
              const assetId = `asset-${fileName.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
              const assetKind = isImage ? "image" : /\.(csv|tsv|json)$/i.test(fileName) ? "tabular" : "text";
              const mime = isImage ? "image/png" : "text/markdown";
              const text = isImage ? null : "External design brief: boss encounter phases and loot tables.";
              const meta = {
                assetId,
                fileName,
                mime,
                assetKind,
                sizeBytes: text ? text.length : 68,
                previewText: text,
              };
              const map = readAssetMap();
              map[assetId] = {
                meta,
                content: { assetId, assetKind, mime, dataUrl: isImage ? tinyPngDataUrl : null, text, truncated: false },
              };
              writeAssetMap(map);
              return meta;
            }
            case "ingest_canvas_asset_bytes": {
              const rawName = String(args.fileName ?? "clipboard.png");
              const bytes: number[] = Array.isArray(args.bytes) ? args.bytes : [];
              const mime = String(args.mime || "image/png");
              const fileName = mime === "image/png" && !/\.[a-z0-9]+$/i.test(rawName) ? `${rawName}.png` : rawName;
              assetCalls.push({ command, fileName });
              const isImage = mime.startsWith("image/");
              const assetId = `asset-bytes-${fileName.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
              const assetKind = isImage ? "image" : "text";
              const text = isImage ? null : new TextDecoder().decode(new Uint8Array(bytes));
              const meta = {
                assetId,
                fileName,
                mime,
                assetKind,
                sizeBytes: bytes.length,
                previewText: text ? text.slice(0, 200) : null,
              };
              const map = readAssetMap();
              map[assetId] = {
                meta,
                content: { assetId, assetKind, mime, dataUrl: isImage ? tinyPngDataUrl : null, text, truncated: false },
              };
              writeAssetMap(map);
              return meta;
            }
            case "read_canvas_asset_content": {
              const map = readAssetMap();
              const entry = map[String(args.assetId ?? "")];
              if (!entry) throw new Error(`CANVAS_ASSET_NOT_FOUND: ${args.assetId}`);
              return entry.content;
            }
            case "promote_canvas_asset_to_workspace":
              return String(args.relativePath ?? "");
            case "web_fetch": {
              const url = String(args.url ?? "");
              webFetchCalls.push(url);
              const content = "# Combat Balance Reference\n\nSlime has 30 HP and drops 5 Gold. Goblin has 65 HP and drops 12 Gold.";
              return {
                url,
                finalUrl: url,
                title: "Combat Balance Wiki",
                content,
                contentType: "text/html",
                charCount: content.length,
                truncated: false,
                source: "direct",
              };
            }
            case "start_chat_stream": {
              const body = args.body ? JSON.parse(args.body) : {};
              streamCalls.push(body);
              const aiTableJson = JSON.stringify({
                title: "Enemy Stats",
                columns: ["Name", "HP", "Gold"],
                rows: [
                  ["Slime", "30", "5"],
                  ["Goblin", "65", "12"],
                ],
              });
              const sse =
                `data: ${JSON.stringify({ choices: [{ delta: { content: aiTableJson }, finish_reason: null }] })}\n\n` +
                `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
                `data: [DONE]\n\n`;
              setTimeout(() => {
                emitEvent("chat-stream-chunk", { stream_id: args.streamId, chunk: sse });
                emitEvent("chat-stream-done", { stream_id: args.streamId, status: "ok" });
              }, 15);
              return null;
            }
            case "cancel_chat_stream":
              return null;
            case "proxy_request":
              return JSON.stringify({ data: [{ id: "canvas-fixture-model", context_length: 16384, loaded: true }] });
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

async function getFlowNodeId(card: Locator): Promise<string> {
  const id = await card.evaluate(element =>
    element.getAttribute("data-canvas-node") || element.closest(".react-flow__node")?.getAttribute("data-id") || "",
  );
  if (!id) throw new Error("Could not resolve React Flow node id for canvas card.");
  return id;
}

async function clickCardHeader(card: Locator, button: "left" | "right" = "left") {
  const box = await card.boundingBox();
  if (!box) throw new Error("Canvas card is not visible for pointer interaction.");
  await card.click({
    button,
    position: { x: Math.max(24, Math.round(box.width * 0.4)), y: Math.min(18, Math.max(8, Math.round(box.height * 0.12))) },
  });
}

type ElementBox = { x: number; y: number; width: number; height: number };

async function waitForStableBox(page: Page, locator: Locator): Promise<ElementBox> {
  let previous: ElementBox | null = null;
  let stable: ElementBox | null = null;
  await expect.poll(async () => {
    const current = await locator.boundingBox();
    if (!current || current.width <= 0 || current.height <= 0) {
      previous = null;
      return false;
    }
    const unchanged =
      previous !== null &&
      Math.abs(current.x - previous.x) < 0.5 &&
      Math.abs(current.y - previous.y) < 0.5 &&
      Math.abs(current.width - previous.width) < 0.5 &&
      Math.abs(current.height - previous.height) < 0.5;
    previous = current;
    if (unchanged) {
      stable = current;
      return true;
    }
    await page.waitForTimeout(60);
    return false;
  }, { intervals: [60, 60, 80, 100] }).toBe(true);
  if (!stable) throw new Error("Timed out waiting for stable handle bounds.");
  return stable;
}

async function connectCanvasNodes(page: Page, scope: string, sourceCard: Locator, targetCard: Locator) {
  const sourceId = await getFlowNodeId(sourceCard);
  const targetId = await getFlowNodeId(targetCard);
  const sourceHandle = page.locator(`.react-flow__node[data-id="${sourceId}"] .react-flow__handle.source`).first();
  const targetHandle = page.locator(`.react-flow__node[data-id="${targetId}"] .react-flow__handle.target`).first();
  await expect(sourceHandle).toBeVisible();
  await expect(targetHandle).toBeVisible();
  const sourceBox = await waitForStableBox(page, sourceHandle);
  const targetBox = await waitForStableBox(page, targetHandle);
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 15 });
  await page.mouse.up();
  await expect.poll(async () => {
    const stored = await readFixtureBoard(page, scope);
    return stored?.board.edges.some(edge => edge.source === sourceId && edge.target === targetId) ?? false;
  }).toBe(true);
}

test("keeps the surface menu available when a pointer click transfers no focus", async ({ page }) => {
  const trigger = page.getByTestId("workbench-surface-menu-button");
  const menu = page.getByRole("menu", { name: "Workbench view" });
  await trigger.click();
  await expect(menu.getByRole("menuitemradio", { name: "MAIN", exact: true })).toBeFocused();

  // WKWebView can blur the selected button without focusing the clicked item.
  await menu.getByRole("menuitemradio", { name: "MAIN", exact: true }).evaluate((item: HTMLElement) => item.blur());
  await menu.getByRole("menuitemradio", { name: "MAIN Canvas", exact: true }).click({ timeout: 3000 });
  await expect(page.getByTestId("canvas-workspace")).toBeVisible();
  await expect(page.getByTestId("canvas-sidebar-workspace")).toHaveCount(2);

  await trigger.click();
  await menu.getByRole("menuitemradio", { name: "MAIN Canvas", exact: true }).evaluate((item: HTMLElement) => item.blur());
  await menu.getByRole("menuitemradio", { name: "MAIN", exact: true }).click({ timeout: 3000 });
  await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
});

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

test("creates, edits, AI-generates, and undoes a Canvas table node via context menu and prompt bar", async ({ page }) => {
  const canvas = page.getByTestId("canvas-workspace");
  await selectSurface(page, "MAIN Canvas");
  await expect(canvas).toBeVisible();

  await page.getByTestId("canvas-viewport").click({ button: "right", position: { x: 420, y: 280 } });
  const contextMenu = page.getByTestId("canvas-context-menu");
  await expect(contextMenu).toBeVisible();
  await contextMenu.getByRole("menuitem", { name: "New table", exact: true }).click();

  const tableCard = canvas.getByTestId("canvas-table-card");
  await expect(tableCard).toHaveCount(1);
  const cells = tableCard.getByTestId("canvas-table-cell");
  await cells.first().fill("Hero");
  await tableCard.getByTestId("canvas-table-add-row").click();
  await expect(cells).toHaveCount(12);

  await expect.poll(async () => {
    const stored = await readFixtureBoard(page, studio);
    const table = stored?.board.nodes.find(node => node.kind === "table");
    return stored && table && table.kind === "table"
      ? {
          schemaVersion: stored.board.schemaVersion,
          rowCount: table.rows.length,
          firstCell: table.rows[0]?.cells[table.columns[0]?.id ?? ""],
        }
      : null;
  }).toEqual({ schemaVersion: 2, rowCount: 4, firstCell: "Hero" });

  const promptBar = page.getByTestId("canvas-node-prompt-bar");
  if (!(await promptBar.isVisible())) {
    await clickCardHeader(tableCard, "left");
  }
  await expect(promptBar).toBeVisible();
  await expect(promptBar.getByTestId("canvas-prompt-model")).toBeVisible();
  const promptInput = promptBar.getByTestId("canvas-prompt-input");
  await expect(promptInput).toBeVisible();
  await promptInput.fill("Generate enemy stats table");
  await promptBar.getByTestId("canvas-prompt-submit").click();

  await expect.poll(async () =>
    tableCard.getByTestId("canvas-table-cell").evaluateAll(inputs =>
      inputs.map(input => (input as HTMLInputElement).value),
    ),
  ).toEqual(["Slime", "30", "5", "Goblin", "65", "12"]);

  const undoButton = promptBar.getByTestId("canvas-prompt-undo");
  await expect(undoButton).toBeVisible();
  await undoButton.click();

  await expect.poll(async () =>
    tableCard.getByTestId("canvas-table-cell").evaluateAll(inputs =>
      inputs.map(input => (input as HTMLInputElement).value),
    ),
  ).toHaveLength(12);
  await expect(tableCard.getByTestId("canvas-table-cell").first()).toHaveValue("Hero");
});

test("supports Web and External Asset nodes in Global canvas with multi-hop DAG context drafting", async ({ page }) => {
  const draft = page.getByTestId("composer-textarea");
  const canvas = page.getByTestId("canvas-workspace");
  const sidebar = page.getByTestId("workspace-sidebar");
  await selectSurface(page, "MAIN Canvas");
  await sidebar.getByRole("button", { name: "Global chat", exact: true }).click();
  await expect(canvas.getByText("Global draft board")).toBeVisible();
  await expect(canvas.getByRole("button", { name: "Add files", exact: true })).toHaveCount(0);

  await canvas.getByRole("button", { name: "Add web", exact: true }).click();
  const webDialog = page.getByRole("dialog", { name: "Add web link", exact: true });
  await webDialog.getByLabel("URL", { exact: true }).fill("https://wiki.example.test/combat-balance");
  await webDialog.getByRole("button", { name: "Add", exact: true }).click();
  const webCard = canvas.getByTestId("canvas-web-card");
  await expect(webCard).toHaveCount(1);
  await expect(webCard).toContainText("Combat Balance Wiki");

  await canvas.getByRole("button", { name: "Add asset", exact: true }).click();
  const assetCard = canvas.getByTestId("canvas-asset-card");
  await expect(assetCard).toHaveCount(1);
  await expect(assetCard).toContainText("design-brief.md");

  await addNote(page, "Balance Synthesis", "Combine enemy stats from the combat wiki.");
  const noteCard = canvas.getByTestId("canvas-note-card").filter({ hasText: "Balance Synthesis" });
  await expect(noteCard).toHaveCount(1);

  await canvas.getByRole("button", { name: "New table", exact: true }).click();
  const tableCard = canvas.getByTestId("canvas-table-card");
  await expect(tableCard).toHaveCount(1);

  await canvas.getByRole("button", { name: "Fit canvas" }).click();
  await page.waitForTimeout(260);
  await connectCanvasNodes(page, globalScope, webCard, noteCard);
  await connectCanvasNodes(page, globalScope, noteCard, tableCard);

  const promptBar = page.getByTestId("canvas-node-prompt-bar");
  await clickCardHeader(tableCard, "left");
  await expect(promptBar).toBeVisible();
  await expect(promptBar.getByTestId("canvas-prompt-refs")).toContainText(/2\s+upstream/i);

  await clickCardHeader(tableCard, "right");
  const nodeMenu = page.getByTestId("canvas-context-menu");
  await expect(nodeMenu).toBeVisible();
  await nodeMenu.getByRole("menuitem", { name: "Send to Chat", exact: true }).click();

  await expect(draft).toHaveValue(/Balance Synthesis[\s\S]+Combine enemy stats from the combat wiki\./);
  await expect(draft).toHaveValue(/Combat Balance Wiki[\s\S]+https:\/\/wiki\.example\.test\/combat-balance[\s\S]+Slime has 30 HP/);
});

test("connects Table to WebGame and hot-injects live data into split preview without reloading iframe", async ({ page }) => {
  const canvas = page.getByTestId("canvas-workspace");
  await selectSurface(page, "MAIN Canvas");
  await expect(canvas).toBeVisible();

  await canvas.getByRole("button", { name: "New table", exact: true }).click();
  const tableCard = canvas.getByTestId("canvas-table-card");
  await expect(tableCard).toHaveCount(1);
  await tableCard.getByTestId("canvas-table-cell").first().fill("Slime");

  await canvas.getByRole("button", { name: "New game", exact: true }).click();
  const gameCard = canvas.getByTestId("canvas-webgame-card");
  await expect(gameCard).toHaveCount(1);

  await canvas.getByRole("button", { name: "Fit canvas" }).click();
  await page.waitForTimeout(260);
  await connectCanvasNodes(page, studio, tableCard, gameCard);

  await gameCard.getByTestId("canvas-webgame-play").click();
  await expect(page.getByTestId("workbench-view-split")).toHaveAttribute("aria-selected", "true");
  const previewPane = page.getByTestId("local-game-preview-pane");
  await expect(previewPane).toBeVisible();
  const iframe = previewPane.getByTestId("preview-sandbox-iframe");
  await expect(iframe).toBeVisible();

  const frame = page.frameLocator('[data-testid="preview-sandbox-iframe"]');
  await expect(frame.locator("canvas")).toBeVisible();
  await expect.poll(async () =>
    frame.locator("body").evaluate(() => {
      const win = window as unknown as {
        __E2E_INSTANCE_ID__?: string;
        __CANVAS_DATA__?: { tableList?: unknown[] };
      };
      if (!win.__E2E_INSTANCE_ID__) win.__E2E_INSTANCE_ID__ = "alive-1";
      return JSON.stringify(win.__CANVAS_DATA__?.tableList ?? []);
    }),
  ).toContain("Slime");

  await tableCard.getByTestId("canvas-table-cell").first().fill("Dragon");

  await expect.poll(async () =>
    frame.locator("body").evaluate(() => {
      const win = window as unknown as {
        __E2E_INSTANCE_ID__?: string;
        __CANVAS_DATA__?: { tableList?: unknown[] };
      };
      return {
        instanceId: win.__E2E_INSTANCE_ID__ ?? null,
        hasDragon: JSON.stringify(win.__CANVAS_DATA__?.tableList ?? []).includes("Dragon"),
      };
    }),
  ).toEqual({ instanceId: "alive-1", hasDragon: true });
});

test("captures sandbox runtime errors for chat fix and validates localhost preview URLs", async ({ page }) => {
  const errorGameHtml = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body>
  <button id="crash-btn" type="button">Trigger Crash</button>
  <script>
    document.getElementById("crash-btn").addEventListener("click", function () {
      console.error("Simulated game crash");
    });
  </script>
</body>
</html>`;

  await page.evaluate(({ key, html }) => {
    const stored: StoredCanvasBoard = {
      revision: 1,
      board: {
        schemaVersion: 2,
        viewport: { x: 0, y: 0, zoom: 1 },
        edges: [],
        nodes: [
          {
            id: "node-error-game",
            kind: "webgame",
            x: 120,
            y: 100,
            width: 360,
            height: 240,
            title: "Crash Lab",
            framework: "html5",
            html,
          },
        ],
      },
    };
    sessionStorage.setItem(key, JSON.stringify(stored));
  }, { key: storagePrefix + studio, html: errorGameHtml });

  await selectSurface(page, "MAIN Canvas");
  await expect(page.getByTestId("canvas-workbench-shell")).toBeVisible();
  await page.getByTestId("workbench-view-split").click();

  const previewPane = page.getByTestId("local-game-preview-pane");
  await expect(previewPane).toBeVisible();
  await expect(previewPane.getByTestId("preview-sandbox-iframe")).toBeVisible();
  await expect(previewPane.getByTestId("preview-error-count")).toHaveText("0");

  const frame = page.frameLocator('[data-testid="preview-sandbox-iframe"]');
  await frame.locator("#crash-btn").click();

  await expect(previewPane.getByTestId("preview-error-count")).toHaveText("1");
  const consolePanel = previewPane.getByTestId("preview-console-panel");
  await expect(consolePanel).toBeVisible();
  await expect(consolePanel).toContainText("Simulated game crash");

  await consolePanel.getByTestId("preview-fix-chat").click();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(/Crash Lab[\s\S]+Simulated game crash/);

  await previewPane.getByTestId("preview-source-url").click();
  const urlInput = previewPane.getByTestId("preview-url-input");
  const urlGo = previewPane.getByTestId("preview-url-go");

  await urlInput.fill("https://example.com");
  await urlGo.click();
  await expect(previewPane.getByRole("alert")).toContainText(/localhost|127\.0\.0\.1/i);
  await expect(previewPane.getByTestId("preview-url-iframe")).toHaveCount(0);

  await urlInput.fill("http://localhost:5173");
  await urlGo.click();
  const urlIframe = previewPane.getByTestId("preview-url-iframe");
  await expect(urlIframe).toBeVisible();
  await expect(urlIframe).toHaveAttribute("src", "http://localhost:5173/");
});
