import { expect, test as base, type Locator, type Page } from "@playwright/test";
import type { StoredCanvasBoard } from "../../src/lib/canvasStorage";

const studio = "/tmp/main-e2e-canvas-studio";
const archive = "/tmp/main-e2e-canvas-archive";
const globalScope = "__MAIN_GLOBAL_CHAT__";
const paths = ["design/gameplay.md", "engine/gameplay.md", "config/balance.json", "notes/backlog.md"];
const storagePrefix = "canvas-native-fixture:";
const reply = "# Encounter summary\n\nThe encounter starts with a supply check.";

const test = base.extend<{ answerText: string; userPrompt: string; globalAnswer: boolean; appearance: "dark" | "light" | "black" }>({
  userPrompt: ["Summarize the encounter", { option: true }],
  answerText: [reply, { option: true }],
  globalAnswer: [false, { option: true }],
  appearance: ["dark", { option: true }],
});
test.use({ viewport: { width: 1600, height: 960 } });

async function expectCenteredInChat(card: Locator) {
  const offset = await card.evaluate(element => {
    const outer = element.closest(".main-conversation-body")!.getBoundingClientRect();
    const inner = element.getBoundingClientRect();
    return Math.abs(inner.left + inner.width / 2 - outer.left - outer.width / 2);
  });
  expect(offset).toBeLessThan(1);
}

test.beforeEach(async ({ page, answerText, userPrompt, globalAnswer, appearance }) => {
  await page.addInitScript(({ studio, archive, globalScope, paths, storagePrefix, reply, userPrompt, globalAnswer, appearance }) => {
    const now = Date.now();
    const turn = {
      id: "canvas-test-reply", mode: "chat", status: "done", title: "Summarize the encounter",
      userPrompt, summary: reply, blockIds: [1, 2], createdAt: now,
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
      [globalScope]: createSession(7203, "Global session", globalAnswer),
    };
    if (!sessionStorage.getItem("canvas-fixture-ready")) {
      sessionStorage.setItem("canvas-fixture-ready", "1");
      localStorage.setItem("local-agent-ide", JSON.stringify({
        state: {
          config: {
            language: "en", themeMode: appearance,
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
    const dependencyScans: string[] = [];
    const structureScans: string[] = [];
    Object.assign(window, { canvasFixture: { pickerCalls, metadataCalls, webFetchCalls, assetCalls, streamCalls, dependencyScans, structureScans } });
    const assetStorageKey = `${storagePrefix}assets`;
    const boardKey = (scope: string, id: string) => storagePrefix + scope + (id === "default" ? "" : "::" + id);
    const documents = (scope: string) => {
      const prefix = storagePrefix + scope;
      return Object.keys(sessionStorage).filter(key => key === prefix || key.startsWith(prefix + "::"))
        .map(key => JSON.parse(sessionStorage.getItem(key)!) as StoredCanvasBoard);
    };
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
            case "knowledge_list_bases":
            case "knowledge_list_presets":
              return [];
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
              return [];
            case "list_directory":
              return ["design/gameplay.md", "engine/gameplay.md", "config/balance.json", "src/lib/canvasBoard.ts", "Assets/Entry.cs", "missing.md", "../outside.md"]
                .map(path => ({ name: path.split("/").pop(), path: `${workspace}/${path}`, is_dir: false }));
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
              if (title.includes("dependencies")) return `${studio}/src/lib/canvasBoard.ts`;
              return paths.map(path => `${studio}/${path}`);
            }
            case "get_file_metadata":
              metadataCalls.push({ workspace, path: args.path });
              if (args.path === "missing.md") throw new Error("FILE_METADATA_NOT_FOUND");
              return { path: `${workspace}/${args.path}`, sizeBytes: 64, modifiedMs: now };
            case "read_canvas_image":
              if (args.path === "assets/hero_sheet.png") return tinyPngDataUrl;
              return null;
            case "mcp_probe_executables": {
              const foundSet = new Set(["uvx", "aseprite"]);
              const executables: string[] = Array.isArray(args.executables) ? args.executables : [];
              return executables.map(executable => {
                const name = String(executable ?? "");
                const found = foundSet.has(name);
                return {
                  executable: name,
                  found,
                  resolvedPath: found ? `/usr/local/bin/${name}` : null,
                };
              });
            }
            case "mcp_stdio_list_tools":
            case "mcp_stdio_test_server": {
              if (args.approved !== true) {
                throw new Error("MCP_STDIO_APPROVAL_REQUIRED: Stdio MCP server requires explicit approval.");
              }
              if (args.config?.name === "aseprite-mcp") {
                return {
                  serverName: "aseprite-mcp",
                  serverVersion: "1.0.0",
                  tools: [
                    {
                      name: "export_spritesheet",
                      description: "Export pixel art sprite sheet",
                      inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
                    },
                  ],
                };
              }
              return { serverName: String(args.config?.name ?? "stdio-mcp"), serverVersion: "1.0.0", tools: [] };
            }
            case "mcp_stdio_call_tool": {
              if (args.approved !== true) {
                throw new Error("MCP_STDIO_APPROVAL_REQUIRED: Stdio MCP server requires explicit approval.");
              }
              if (args.toolName === "export_spritesheet") {
                const payload = { status: "ok", outputPath: `${studio}/assets/hero_sheet.png` };
                return {
                  content: [{ type: "text", text: JSON.stringify(payload) }],
                  structuredContent: payload,
                  isError: false,
                };
              }
              return { content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }], isError: false };
            }
            case "mcp_stdio_stop_server":
              return true;
            case "read_file_window": {
              if (workspace === studio && args.path === "Assets/Entry.cs" && args.startLine === 31) {
                const content = "App.Initialize();";
                return { path: args.path, content, contentVersion: "source-version", startLine: 31, endLine: 31,
                  totalLines: 31, totalChars: 1000, returnedChars: content.length, truncated: false, nextStartLine: null };
              }
              if (workspace === studio && args.path === "src/App.tsx" && args.startLine === 25) {
                const content = 'import { createCanvasBoard } from "./lib/canvasBoard"';
                return { path: args.path, content, contentVersion: "source-version", startLine: 25, endLine: 25,
                  totalLines: 25, totalChars: content.length, returnedChars: content.length, truncated: false, nextStartLine: null };
              }
              if (workspace !== studio || args.path !== "notes/backlog.md") throw new Error("Unexpected preview request.");
              const content = "# Project backlog preview";
              return {
                path: args.path, content, contentVersion: "test-file-version",
                startLine: 1, endLine: 1, totalLines: 1, totalChars: content.length,
                returnedChars: content.length, truncated: false, nextStartLine: null,
              };
            }
            case "shell_permission_preflight":
            case "canvas_run_editmode":
            case "cancel_unity_editor_operation":
              return (window as any).passToEditor(command, args);
            case "canvas_code_structure": {
              structureScans.push(args.path);
              if (workspace !== studio) throw new Error("Unexpected workspace");
              if ((window as any).scanStructure) return (window as any).scanStructure(args.path);
              return {
                scope: "", capturedAt: Date.now(), truncated: false, skipped: 0, ambiguous: 0,
                assemblies: [{ name: "Studio.Runtime", path: "Assets/Studio.Runtime.asmdef", references: [], external: 0 }],
                files: ["Assets/Entry.cs", "Assets/Core/App.cs", "Assets/Core/Lifecycle.cs", "Assets/UI/View.cs", "Assets/Tests/Fake.cs"]
                  .map(path => ({ path, assembly: 0 })),
                types: ["Entry", "RuntimeApp", "IModule", "View", "Fake"].map((name, file) => ({
                  name, namespace: "Example", kind: file === 2 ? "interface" : "class", file, line: 2, arity: 0,
                  methods: file === 0 ? [["Awake", 16], ["Update", 38]] : [["Initialize", 5], ["Tick", 45]],
                })),
                links: [
                  [0, 1, "creates", 26, "Awake", ""], [0, 1, "calls", 31, "Awake", "Initialize"],
                  [0, 1, "calls", 41, "Update", "Tick"], [1, 2, "calls", 17, "Initialize", "Initialize"],
                  [3, 2, "implements", 2, "", ""], [4, 2, "implements", 2, "", ""],
                ],
              };
            }
            case "canvas_dependency_graph": {
              dependencyScans.push(args.path);
              if (workspace !== studio || args.path !== "src/lib/canvasBoard.ts") throw new Error("CANVAS_IMPACT_ENTRY_UNREADABLE");
              if ((window as any).scanProject) return (window as any).scanProject(args.path);
              return {
                root: 0, kind: "modules", capturedAt: Date.now(),
                paths: [args.path, "src/App.tsx", "src/Types.ts", "src/view/Editor.tsx", "src/lib/canvasCompute.ts"],
                links: [[1, 0, 25, false], [2, 0, 7, true], [3, 1, 13, false], [3, 2, 14, false], [0, 4, 2, false]],
                unresolved: 1, skipped: 0, truncated: false,
              };
            }
            case "list_canvas_boards":
              return documents(args.scope).map(({ id, name, origin }) => ({ id, name, origin }));
            case "load_canvas_board":
              return JSON.parse(sessionStorage.getItem(boardKey(args.scope, args.boardId)) || "null");
            case "delete_canvas_board":
            case "save_canvas_board": {
              const key = boardKey(args.scope, args.meta?.id ?? args.boardId);
              const current = JSON.parse(sessionStorage.getItem(key) || "null") as StoredCanvasBoard | null;
              if ((current?.revision ?? 0) !== args.expectedRevision) {
                throw new Error("CANVAS_REVISION_CONFLICT: Fixture revision changed.");
              }
              if (command === "delete_canvas_board") {
                sessionStorage.removeItem(key);
                return;
              }
              if (args.meta.origin && documents(args.scope).some(doc => doc.id !== args.meta.id && doc.origin === args.meta.origin)) {
                throw new Error("CANVAS_REVISION_CONFLICT: Fixture draft already exists.");
              }
              const revision = args.expectedRevision + 1;
              sessionStorage.setItem(key, JSON.stringify({ ...args.meta, revision, board: args.board }));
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
            case "ingest_canvas_image_png":
            case "ingest_canvas_asset_bytes": {
              const rawName = String(args.fileName ?? "clipboard.png");
              const bytes: number[] = command === "ingest_canvas_image_png"
                ? Array.from(atob(args.dataUrl.split(",")[1]), c => c.charCodeAt(0))
                : Array.isArray(args.bytes) ? args.bytes : [];
              const mime = String(args.mime || "image/png");
              const fileName = mime === "image/png" && !/\.[a-z0-9]+$/i.test(rawName) ? `${rawName}.png` : rawName;
              assetCalls.push({ command, fileName });
              const isImage = mime.startsWith("image/");
              const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))), b => b.toString(16).padStart(2, "0")).join("");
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
              let binary = "";
              if (isImage && bytes.length < 2 * 1024 * 1024) {
                for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.slice(i, i + 8192));
              }
              map[assetId] = {
                meta,
                content: { assetId, assetKind, mime, dataUrl: isImage ? (binary ? "data:" + mime + ";base64," + btoa(binary) : tinyPngDataUrl) : null, text, truncated: false },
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
              const aiTableJson = (window as any).canvasFixture.modelReplies?.shift() ?? JSON.stringify({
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
  }, { studio, archive, globalScope, paths, storagePrefix, reply: answerText, userPrompt, globalAnswer, appearance });
  await page.goto("/");
});

async function selectSurface(page: Page, name: "MAIN" | "MAIN Canvas") {
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
}

function currentAnswerView(page: Page) {
  return page.getByRole("navigation", { name: "Answer views" }).locator('[aria-current="page"]');
}

async function addNote(page: Page, title: string, markdown: string) {
  const notes = page.getByTestId("canvas-note-card");
  const beforeCount = await notes.count();
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "New note", exact: true })).toHaveCount(0);
  await expect(notes).toHaveCount(beforeCount + 1);
  const card = notes.nth(beforeCount);

  await card.locator(".canvas-card-heading h3").dblclick();
  const titleInput = card.getByTestId("canvas-note-title-input");
  await expect(titleInput).toBeVisible();
  await titleInput.fill(title);
  await titleInput.press("Enter");

  const bodyInput = card.getByTestId("canvas-note-body-input");
  if (!(await bodyInput.isVisible())) {
    await card.getByTestId("canvas-note-body").click();
  }
  await expect(bodyInput).toBeVisible();
  await bodyInput.fill(markdown);
  await bodyInput.blur();
  await expect(card.getByTestId("canvas-note-body")).toContainText(markdown);

  if ((await card.getAttribute("data-selected")) === "true") {
    await card.getByRole("button", { name: `Select ${title}`, exact: true }).click();
    await expect(card).toHaveAttribute("data-selected", "false");
  }
}

function readFixtureBoard(page: Page, scope: string, id?: string): Promise<StoredCanvasBoard | null> {
  return page.evaluate(({ prefix, scope, id }) => {
    const selected = id ?? localStorage.getItem("main.workbench.canvas.active:" + scope) ?? "default";
    return JSON.parse(sessionStorage.getItem(prefix + scope + (selected === "default" ? "" : "::" + selected)) || "null");
  }, { prefix: storagePrefix, scope, id });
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

test("the logo is the sole view switch and keeps keyboard navigation on both surfaces", async ({ page }) => {
  const trigger = page.getByTestId("workbench-surface-menu-button");
  const header = page.locator(".main-conversation-header");
  await expect(header.locator(".main-surface-switch, [data-testid^=switch-to-]")).toHaveCount(0);
  await expect(header.getByTestId("model-settings-button")).toBeVisible();
  await expect(trigger).toHaveAccessibleName(/Switch.*Canvas/);
  await expect(trigger).toHaveText("AIN");
  await expect(trigger.locator(".canvas-surface-mark")).toHaveCSS("height", "34px");
  await expect(trigger.locator("svg")).toHaveCount(1);
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  const picker = page.getByRole("menu", { name: "Workbench view" });
  await expect(picker.getByRole("menuitemradio", { name: "MAIN", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("canvas-workspace")).toBeVisible();
  await expect(header.locator(".main-surface-switch, [data-testid^=switch-to-]")).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName(/Switch.*MAIN/);
  await expect(trigger).toHaveText("");
  await expect(trigger.locator(".canvas-surface-mark")).toHaveCSS("height", "38px");
  await expect(trigger.locator("svg")).toHaveCount(1);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(picker.getByRole("menuitemradio", { name: "MAIN Canvas" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await selectSurface(page, "MAIN");
  await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
});

test.describe("Canvas window controls", () => {
  test.use({ appearance: "light", viewport: { width: 1120, height: 720 } });

  for (const [platform, width] of [["MacIntel", 80], ["Win32", 64]] as const) {
    test(`centers the logo and keeps the menu clear of the rail on ${platform}`, async ({ page }, info) => {
      await page.addInitScript(value => Object.defineProperty(navigator, "platform", { value }), platform);
      await page.reload();
      const trigger = page.getByTestId("workbench-surface-menu-button");
      const rail = page.getByTestId("workspace-sidebar");
      const menu = page.getByRole("menu", { name: "Workbench view" });
      const capture = (name: string) => page.screenshot({
        path: info.outputPath(name + ".png"), clip: { x: 0, y: 0, width: 320, height: 215 }, animations: "disabled",
      });
      await expect(trigger).toBeVisible();
      await capture("main-logo");
      await trigger.click();
      await expect(menu).toBeVisible();
      await capture("main-menu");
      await menu.getByRole("menuitemradio", { name: "MAIN Canvas" }).click();
      await expect(page.getByTestId("canvas-workspace")).toBeVisible();
      for (const mode of ["split", "focused"]) {
        if (mode === "focused") {
          await page.getByTestId("canvas-focus-toggle").click();
          await expect(page.locator('[data-canvas-focused="true"]')).toBeVisible();
        }
        await expect(rail).toHaveCSS("width", width + "px");
        const box = (await trigger.boundingBox())!;
        expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(1);
        expect(box.y).toBeGreaterThanOrEqual(36);
        await capture("canvas-" + mode);
        await trigger.click();
        await expect(menu).toBeVisible();
        expect((await menu.boundingBox())!.x).toBeGreaterThan(width);
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
      }
    });
  }
});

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
  const topbarButtons = await canvas
    .locator(".canvas-topbar-actions button")
    .evaluateAll(buttons => buttons.map(button => ({
      text: (button.textContent ?? "").trim(),
      label: button.getAttribute("aria-label") ?? "",
    })));
  expect(topbarButtons.map(button => button.text)).toEqual(["", "", "", "2D", "3D", "", "", "", ""]);
  expect(topbarButtons.map(button => button.label)).toEqual([
    "New note",
    "New table",
    "Interactive nodes",
    "2D studio",
    "3D modeling",
    "New external tool",
    "Add asset",
    "Add web",
    "Add files",
  ]);
  await expect(page.getByTestId("canvas-workbench-shell")).toHaveCount(0);
  await expect(page.locator('[data-testid^="workbench-view"]')).toHaveCount(0);
  await expect(page.getByTestId("local-game-preview-pane")).toHaveCount(0);
  await expect(page.locator('[data-testid^="canvas-web"][data-testid$="game-card"]')).toHaveCount(0);
  await expect(sidebar).toHaveCSS("width", /^(64|80)px$/);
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
  await expect(preview.getByRole("article").getByText(/Project backlog preview/)).toBeVisible();
  await expect(preview).toHaveCSS("position", "absolute");
  await preview.getByRole("button", { name: "Close file panel", exact: true }).click();
  await expect(preview).toHaveCount(0);
  await expect(note.getByText("2 linked files")).toBeVisible();
});

test("focused Canvas renders Markdown on the note and in its inspector while editing and quoting the source", async ({ page }, info) => {
  const markdown = [
    "### frame-custom.png",
    "- **封面图**正常显示",
    "- **字幕**使用 `Noto Sans SC`",
    "",
    "**模型观察说明**",
    "",
    "| 字段 | 值 |", "| --- | --- |", "| 字号 | 96px |",
    "",
    "```css", ".caption { font-size: 96px; }", "```",
    "",
    "![预览图](/canvas-note-preview.png)",
  ].join("\n");
  await selectSurface(page, "MAIN Canvas");
  await page.getByTestId("canvas-focus-toggle").click();
  await addNote(page, "Frame details", "Initial note");
  const card = page.getByTestId("canvas-note-card");
  const body = card.getByTestId("canvas-note-body");
  const input = card.getByTestId("canvas-note-body-input");
  await body.click();
  await input.fill(markdown);
  await input.blur();
  await card.locator("h3").click();
  const inspector = page.getByTestId("canvas-inspector");
  await expect(inspector).toBeVisible();
  for (const container of [inspector, body]) {
    await expect(container.locator('[data-markdown-heading-level="3"]')).toHaveText("frame-custom.png");
    await expect(container.locator("li strong")).toHaveText(["封面图", "字幕"]);
    await expect(container.locator("li code")).toHaveText("Noto Sans SC");
    await expect(container.getByRole("cell", { name: "96px" })).toHaveCount(1);
    await expect(container.locator("img")).toHaveCount(0);
    await expect(container).toContainText("预览图");
    expect(await container.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await inspector.screenshot({ path: info.outputPath("note-inspector.png"), animations: "disabled" });
  await body.getByTestId("markdown-table-copy").click();
  await expect(input).toHaveCount(0);
  await body.locator("li strong").first().click();
  await expect(input).toHaveValue(markdown);
  await input.blur();
  await page.setViewportSize({ width: 1080, height: 540 });
  const preview = inspector.locator(".canvas-note-markdown");
  await expect.poll(() => preview.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await preview.getByText("预览图").scrollIntoViewIfNeeded();
  await expect(preview.getByText("预览图")).toBeInViewport();
  await inspector.getByRole("button", { name: "Quote in chat" }).click();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(/\*\*封面图\*\*正常显示[\s\S]*`Noto Sans SC`/);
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
  await expect(notes).toHaveCount(1);
  await expect(notes.getByText("Encounter summary", { exact: true })).toHaveCount(1);
  await expect(notes.getByTestId("canvas-note-body")).toHaveText("The encounter starts with a supply check.");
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
  expect(await readFixtureBoard(page, studio)).toBeNull();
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
  await expect(noteCard).toBeInViewport({ ratio: .99 });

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

test("configures a Stdio MCP preset in Settings and runs a Canvas tool node producing a wired file artifact", async ({ page }) => {
  await page.getByRole("button", { name: /^(Settings|系统设置)$/ }).click();
  await page.getByTestId("settings-tab-mcp").click();

  const presets = page.getByTestId("mcp-tool-presets");
  await expect(presets).toBeVisible();
  const blenderPreset = presets.getByTestId("mcp-preset-card-blender-mcp");
  const asepritePreset = presets.getByTestId("mcp-preset-card-aseprite-mcp");
  await expect(blenderPreset).toBeVisible();
  await expect(asepritePreset).toBeVisible();

  await expect(blenderPreset.getByTestId("mcp-preset-probe-blender-mcp-uvx")).toContainText(/Installed|已安装/);
  await expect(blenderPreset.getByTestId("mcp-preset-probe-blender-mcp-blender")).toContainText(/Missing|缺失/);
  await expect(asepritePreset.getByTestId("mcp-preset-probe-aseprite-mcp-uvx")).toContainText(/Installed|已安装/);
  await expect(asepritePreset.getByTestId("mcp-preset-probe-aseprite-mcp-aseprite")).toContainText(/Installed|已安装/);

  const skillButton = asepritePreset.getByTestId("mcp-preset-skill-aseprite-mcp");
  await skillButton.click();
  await expect(skillButton).toHaveText(/Installed|已安装/);
  await expect(skillButton).toBeDisabled();

  await asepritePreset.getByTestId("mcp-preset-add-aseprite-mcp").click();
  const addForm = page.locator("#mcp-add-server");
  await expect(addForm).toBeVisible();
  await expect(addForm.getByTestId("mcp-stdio-command")).toHaveValue("uvx");
  await expect(addForm.getByTestId("mcp-stdio-args")).toHaveValue("aseprite-mcp");

  const approveCheckbox = addForm.getByTestId("mcp-stdio-approve-checkbox");
  await expect(approveCheckbox).not.toBeChecked();
  await approveCheckbox.check();
  await addForm.getByRole("button", { name: /^(Add|添加)$/ }).click();
  await expect(addForm).toHaveCount(0);

  await page.getByTestId("mcp-test-aseprite-mcp").click();
  await expect(page.getByText(/Connected[\s\S]*1 tool|连接成功，发现 1 个工具/)).toBeVisible();

  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-tab-mcp")).toHaveCount(0);

  const canvas = page.getByTestId("canvas-workspace");
  await selectSurface(page, "MAIN Canvas");
  await expect(canvas).toBeVisible();

  await addNote(page, "Hero Sprite Spec", "Create a 32x32 pixel knight sprite sheet with idle and walk tags.");
  const noteCard = canvas.getByTestId("canvas-note-card").filter({ hasText: "Hero Sprite Spec" });
  await expect(noteCard).toHaveCount(1);

  await canvas.getByTestId("canvas-new-tool").click();
  const toolCard = canvas.getByTestId("canvas-tool-card");
  await expect(toolCard).toHaveCount(1);

  await canvas.getByRole("button", { name: "Fit canvas" }).click();
  await page.waitForTimeout(260);
  await connectCanvasNodes(page, studio, noteCard, toolCard);

  const serverSelect = toolCard.getByTestId("canvas-tool-server");
  await expect(serverSelect.locator('option[value="aseprite-mcp"]')).toHaveCount(1);
  await serverSelect.selectOption("aseprite-mcp");

  const actionSelect = toolCard.getByTestId("canvas-tool-action");
  await expect(actionSelect.locator('option[value="export_spritesheet"]')).toHaveCount(1);
  await actionSelect.selectOption("export_spritesheet");

  const argsToggle = toolCard.getByTestId("canvas-tool-args-toggle");
  const collapsedBefore = await waitForStableBox(page, toolCard);

  await argsToggle.click();
  const toolArgs = toolCard.getByTestId("canvas-tool-args");
  const toolOutputDir = toolCard.getByTestId("canvas-tool-output-dir");
  const toolRunBtn = toolCard.getByTestId("canvas-tool-run");
  await expect(toolArgs).toBeVisible();
  await expect(toolOutputDir).toBeVisible();

  const cardBox = await waitForStableBox(page, toolCard);
  const argsBox = await toolArgs.boundingBox();
  const outputBox = await toolOutputDir.boundingBox();
  const runBox = await toolRunBtn.boundingBox();
  expect(cardBox && argsBox && outputBox && runBox).toBeTruthy();
  expect(cardBox.height).toBeGreaterThan(collapsedBefore.height + 60);
  expect(argsBox!.y + argsBox!.height).toBeLessThanOrEqual(outputBox!.y + 1);
  expect(outputBox!.y + outputBox!.height).toBeLessThanOrEqual(runBox!.y + 1);
  expect(runBox!.y + runBox!.height).toBeLessThanOrEqual(cardBox.y + cardBox.height + 1);

  await argsToggle.click();
  await expect(toolArgs).toHaveCount(0);
  const collapsedAfter = await waitForStableBox(page, toolCard);
  expect(collapsedAfter.height).toBeLessThan(cardBox.height - 60);
  expect(collapsedAfter.height).toBeLessThanOrEqual(collapsedBefore.height + 8);

  const toolNodeId = await getFlowNodeId(toolCard);
  await clickCardHeader(toolCard, "left");
  const resizeHandle = page.locator(`.react-flow__node[data-id="${toolNodeId}"] .react-flow__resize-control.bottom.right`);
  await expect(resizeHandle).toBeVisible();
  const handleBox = await waitForStableBox(page, resizeHandle);
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY + 180, { steps: 10 });
  await page.mouse.up();

  await expect.poll(async () => {
    const stored = await readFixtureBoard(page, studio);
    return stored?.board.nodes.find(node => node.id === toolNodeId)?.height;
  }).toBeGreaterThan(collapsedBefore.height + 60);

  await argsToggle.click();
  await expect(toolArgs).toBeVisible();
  await argsToggle.click();
  await expect(toolArgs).toHaveCount(0);

  await expect.poll(async () => {
    const stored = await readFixtureBoard(page, studio);
    return stored?.board.nodes.find(node => node.id === toolNodeId)?.height;
  }).toBeUndefined();

  const recoveredBox = await waitForStableBox(page, toolCard);
  expect(recoveredBox.height).toBeLessThanOrEqual(collapsedBefore.height + 8);

  await toolRunBtn.click();
  await expect(toolCard.getByTestId("canvas-tool-output")).toContainText("hero_sheet.png");

  const outputFileCard = canvas.getByTestId("canvas-file-card").filter({ hasText: "assets/hero_sheet.png" });
  await expect(outputFileCard).toHaveCount(1);

  const outputFileNodeId = await getFlowNodeId(outputFileCard);
  await expect.poll(async () => {
    const stored = await readFixtureBoard(page, studio);
    const hasFileNode = stored?.board.nodes.some(
      node => node.kind === "file" && node.id === outputFileNodeId && node.path === "assets/hero_sheet.png",
    );
    const hasEdge = stored?.board.edges.some(
      edge => edge.source === toolNodeId && edge.target === outputFileNodeId,
    );
    return Boolean(hasFileNode && hasEdge);
  }).toBe(true);
});

test("file tree drags create project references, connect to notes, and attach only to the current draft", async ({ page }) => {
  await selectSurface(page, "MAIN Canvas");
  const viewport = page.getByTestId("canvas-viewport");
  await page.getByRole("button", { name: "Browse project files" }).click();
  const tree = page.getByTestId("file-panel");
  await expect(tree).toBeVisible();
  const file = (path: string) => tree.getByTitle(studio + "/" + path, { exact: true });
  const canvas = await viewport.boundingBox();
  const files = await tree.boundingBox();
  expect(canvas!.x + canvas!.width).toBeLessThanOrEqual(files!.x + 2);
  await file(paths[0]).dragTo(viewport, { targetPosition: { x: 48, y: 300 } });
  await expect(page.getByTestId("canvas-file-card")).toHaveCount(1);
  await addNote(page, "Inputs", "Use the design");
  const note = page.getByTestId("canvas-note-card");
  await file(paths[0]).dragTo(note.locator("h3"));
  await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.edges.length).toBe(1);
  await file(paths[0]).dragTo(note.locator("h3"));
  await expect(page.getByTestId("canvas-file-card")).toHaveCount(1);
  await file(paths[1]).dragTo(note.locator("h3"));
  await expect(note.getByText("2 linked files")).toBeVisible();
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("Already here");
  await file(paths[2]).dragTo(composer);
  await expect(page.getByTestId("composer-canvas-reference")).toHaveText([paths[2]]);
  await expect(composer).toHaveValue("Already here");
  await file("missing.md").dragTo(viewport, { targetPosition: { x: 60, y: 520 } });
  await expect(page.getByRole("alert")).toContainText("no longer exists");
  await file("../outside.md").dragTo(viewport, { targetPosition: { x: 60, y: 520 } });
  await expect(page.getByRole("alert")).toContainText("outside this project");
  const saved = await readFixtureBoard(page, studio);
  expect(saved!.board.nodes.map(n => n.kind === "file" ? n.path : n.kind)).toEqual([paths[0], "note", paths[1]]);
  expect(saved!.board.edges).toHaveLength(2);
  expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls.length)).toBe(0);
});

const nativeDiagram = [
  "A cycle is expected.",
  "```present_canvas",
  JSON.stringify({
    title: "Input loop", view: "diagram",
    nodes: [{ id: "a", title: "Input", detail: "Read controls" }, { id: "b", title: "Movement", detail: "Apply settings" }],
    edges: [{ from: "a", to: "b", label: "update" }, { from: "b", to: "a", label: "next" }],
  }),
  "```",
].join("\n");

const interactiveRates = [
  "```present_canvas",
  JSON.stringify({ view: "table", title: "Values", columns: ["Index", "Rate"], rows: [["1", "20"], ["2", "10"]] }),
  "```",
].join("\n");

test.describe("a framework answer with a table before a requested relationship graph", () => {
  test.use({ viewport: { width: 870, height: 720 }, answerText: [
    "## Modules", "| Module | Type | Behavior |", "| --- | --- | --- |",
    "| Configuration | `DataConfigManager` | Load the configuration and initialize framework services. |",
    "", nativeDiagram,
  ].join("\n") });
  test("the Capsule initially opens the explicit diagram, preserving access to the table", async ({ page }) => {
    const capsule = page.getByTestId("agent-explanation-capsule");
    await expect(capsule).toContainText("Input loop");
    await expect(capsule.getByRole("button", { name: "Next visual" })).toHaveCount(0);
    await expect(page.getByTestId("markdown-table-canvas")).toHaveCount(1);
    await page.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("canvas-answer-view")).toHaveAttribute("data-view", "diagram");
    const identifier = page.getByTestId("markdown-table").getByText("DataConfigManager", { exact: true });
    expect(await identifier.evaluate(el => el.getClientRects().length)).toBe(1);
    expect(await page.locator(".chat-transcript").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });
});

test.describe("long visual replies", () => {
  test.use({ viewport: { width: 1080, height: 720 }, answerText: [
    ...Array.from({ length: 30 }, (_, i) => `Module ${i + 1} reads the previous result before updating.`),
    nativeDiagram, interactiveRates,
  ].join("\n\n") });

  test("scrolling and jumping back to the latest Canvas card keeps it above the composer", async ({ page }) => {
    const scroller = page.getByTestId("chat-scroll-container");
    const jump = page.getByTestId("chat-jump-to-latest");
    const dock = page.getByTestId("agent-explanation-capsule");
    const expectAtBottom = async () => {
      await expect(jump).toHaveCount(0);
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
      await expect(dock).toBeInViewport({ ratio: 1 });
      const card = (await dock.boundingBox())!;
      const composer = (await page.getByTestId("composer-shell").boundingBox())!;
      expect(card.y + card.height).toBeLessThanOrEqual(composer.y);
      expect(Math.abs(card.width - composer.width)).toBeLessThanOrEqual(10);
    };
    await expect(dock).toContainText("Input loop");
    await dock.getByLabel("Next visual").click();
    await expect(dock).toContainText("Values");
    await expectAtBottom();
    await page.setViewportSize({ width: 2040, height: 720 });
    // Workbench caps the chat column at 736px even on a wide display.
    await expect.poll(async () => (await dock.boundingBox())!.width).toBeCloseTo(736, 0);
    await expectAtBottom();
    await page.setViewportSize({ width: 1080, height: 720 });
    await expectAtBottom();

    for (const method of ["button", "wheel"]) {
      await scroller.hover({ position: { x: 50, y: 120 } });
      await page.mouse.wheel(0, -550);
      await expect(jump).toBeVisible();
      await expect(dock).toBeAttached();
      await expect(dock).not.toBeInViewport();
      if (method === "button") await jump.click();
      else await page.mouse.wheel(0, 1000);
      await expectAtBottom();
      await expect(dock).toContainText("Values");
    }
    await dock.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("canvas-answer-view")).toHaveAttribute("data-view", "table");
  });
});

test.describe("visual replies", () => {
  test.use({ answerText: [nativeDiagram, interactiveRates].join("\n\n") });

  test("opens a specific block, preserves edits through reload, and never restores deleted nodes automatically", async ({ page }) => {
    const capsule = page.getByTestId("agent-explanation-capsule");
    const open = page.getByTestId("open-canvas-answer");
    const view = page.getByTestId("canvas-answer-view");
    const fullCanvas = view.getByTestId("open-full-canvas");
    const chat = page.getByTestId("composer-shell");
    await expect(capsule).toContainText("Input loop");
    await capsule.getByRole("button", { name: "Next visual" }).click();
    await expect(capsule).toContainText("Values");
    await open.click();
    await expect(view).toHaveAttribute("data-view", "table");
    expect(await readFixtureBoard(page, studio)).toBeNull();
    await view.getByRole("button", { name: "Rate" }).click();
    await expect(view.getByRole("row").nth(1)).toContainText("10");
    await view.getByRole("button", { name: "Select row 2" }).click();
    await view.getByTestId("quote-canvas-answer").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/2 \| 10/);
    await expect(page.getByTestId("composer-textarea")).not.toHaveValue(/1 \| 20/);
    await expect(view.locator("footer button")).toHaveCount(1);
    await expect(view.getByTestId("return-to-conversation")).toHaveAccessibleName("Back to chat");
    await expect(currentAnswerView(page)).toHaveText("Data preview");
    await expect(fullCanvas).toHaveAccessibleName("Create canvas draft");
    const focusPreview = view.getByTestId("canvas-focus-toggle");
    await focusPreview.click();
    await expect(chat).toBeHidden();
    await expect(view.getByRole("row").nth(1)).toContainText("10");
    await focusPreview.click();
    await expect(chat).toBeVisible();
    await expect(fullCanvas).toHaveAttribute("title", /Studio/);
    expect(await readFixtureBoard(page, studio)).toBeNull();
    await fullCanvas.click();
    await expect(view).toHaveCount(0);
    await expect(chat).toBeHidden();
    await expect(page.getByTestId("canvas-table-card")).toBeVisible();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes.length).toBe(1);
    await expect(currentAnswerView(page)).toHaveText("Canvas draft");
    await expect(page.getByTestId("canvas-reopen-preview")).toHaveAccessibleName("Data preview");
    await page.getByTestId("canvas-reopen-preview").click();
    await expect(chat).toBeVisible();
    await expect(view).toHaveAttribute("data-view", "table");
    await fullCanvas.click();
    await expect(chat).toBeHidden();
    await page.getByRole("button", { name: "Show conversation", exact: true }).click();
    await expect(chat).toBeVisible();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/2 \| 10/);
    await page.getByTestId("return-to-conversation").click();
    await expect(page.getByTestId("assistant-final").getByTestId("open-canvas-answer")).toBeFocused();
    // Opening and closing the chat refits the viewport. Snapshot the table
    // after leaving it, before opening the unrelated diagram.
    const table = (await readFixtureBoard(page, studio))!;
    expect(table.board.nodes.map(node => node.kind)).toEqual(["table"]);
    const result = page.getByTestId("canvas-answer-capsule");
    await expect(result).toContainText("Values");
    await result.getByLabel("Previous visual").click();
    await open.click();
    await expect(view.getByTestId("canvas-diagram-node")).toHaveCount(2);
    await expect(view.locator(".canvas-visual-edge")).toHaveCount(2);
    await view.getByTestId("canvas-diagram-node").first().click();
    await expect(view.getByText("Quote selection")).toBeVisible();
    await expect(view.locator(".canvas-node-detail")).toContainText("Input → Movement · update");
    await expect(view.locator(".canvas-node-detail")).toContainText("Movement → Input · next");
    await fullCanvas.click();
    await expect(chat).toBeHidden();
    const note = page.getByTestId("canvas-note-card").first();
    await expect(note).toBeInViewport();
    await note.getByTestId("canvas-note-body").click();
    await note.getByTestId("canvas-note-body-input").fill("User edit survives");
    await note.getByTestId("canvas-note-body-input").blur();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board).toMatchObject({
      edges: [], nodes: [{ kind: "note", markdown: "User edit survives" }, { kind: "note" }],
      visualEdges: [{ label: "update" }, { label: "next" }],
    });
    await page.reload();
    await expect(note).toContainText("User edit survives");
    await open.click();
    await expect(view).toContainText("Read controls");
    await expect(currentAnswerView(page)).toHaveText("Diagram");
    await expect(fullCanvas).toHaveAccessibleName("Canvas draft");
    await fullCanvas.click();
    await expect(chat).toBeHidden();
    await expect(note).toBeInViewport();
    await expect(note).toContainText("User edit survives");
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(2);
    const focusChat = page.locator(".canvas-focus-chat");
    await expect(focusChat).toBeInViewport();
    expect((await focusChat.boundingBox())!.height).toBeLessThanOrEqual(44);
    await focusChat.click();
    await expect(page.getByTestId("composer-shell")).toBeVisible();
    await clickCardHeader(note, "right");
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.visualEdges).toEqual([]);
    await open.click();
    await expect(view).toBeVisible();
    await fullCanvas.click();
    await page.getByRole("button", { name: "Show conversation", exact: true }).click();
    await expect(note).toContainText("Movement");
    await expect(view).toHaveCount(0);
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(1);
    await clickCardHeader(note, "right");
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes.length).toBe(0);
    await expect(view).toHaveCount(0);
    await open.click();
    await expect(view).toBeVisible();
    await view.getByRole("heading", { name: "Input loop" }).press("Escape");
    await expect(view).toHaveCount(0);
    await expect(open).toBeFocused();
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(0);
    expect((await readFixtureBoard(page, studio))?.board.nodes).toHaveLength(0);
    expect(await readFixtureBoard(page, studio, table.id)).toEqual(table);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls.length)).toBe(0);
  });

  test("switching diagram nodes keeps one selection and can clear it", async ({ page }) => {
    await page.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    const nodes = view.getByTestId("canvas-diagram-node");
    const detail = view.locator(".canvas-node-detail strong");
    await nodes.first().click();
    await expect(detail).toHaveText("Input");
    await nodes.last().click();
    await expect(detail).toHaveText("Movement");
    await expect(nodes.first()).toHaveAttribute("data-selected", "false");
    await expect(nodes.last()).toHaveAttribute("data-selected", "true");
    await view.getByTitle("Clear selection").click();
    await expect(detail).toHaveCount(0);
    await expect(nodes.last()).toHaveAttribute("data-selected", "false");
    await view.locator(".react-flow__node").first().press("Enter");
    await expect(detail).toHaveText("Input");
    await view.getByTestId("quote-canvas-answer").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/Read controls/);
  });

  test("a new canvas draft uses the preview layout and keeps relationships out of the executable graph", async ({ page }) => {
    await page.getByTestId("open-canvas-answer").click();
    const card = page.getByTestId("canvas-diagram-node").first();
    await card.click();
    await expect(page.locator(".canvas-node-detail")).toContainText("update");
    const bounds = (await card.boundingBox())!;
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 90, { steps: 8 });
    await page.mouse.up();
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("composer-shell")).toBeHidden();
    await expect.poll(async () => {
      const board = (await readFixtureBoard(page, studio))?.board;
      return board ? board.nodes[0].y - board.nodes[1].y : 0;
    }).toBeGreaterThan(40);
    const board = (await readFixtureBoard(page, studio))!.board;
    expect(board.edges).toEqual([]);
    await page.getByTestId("canvas-note-card").first().locator("h3").click();
    await expect(page.getByTestId("canvas-inspector")).toContainText("→ Movement · update");
    await expect(page.getByTestId("canvas-inspector")).toContainText("← Movement · next");
    await page.setViewportSize({ width: 820, height: 660 });
    // Read drag coordinates after ResizeObserver has reframed the entire answer.
    await expect(page.getByTestId("canvas-note-card").last()).toBeInViewport({ ratio: .99 });
    const pane = (await page.getByTestId("canvas-viewport").boundingBox())!;
    const handle = (await page.getByTestId("canvas-note-card").first().locator("h3").boundingBox())!;
    await page.mouse.move(handle.x + 10, handle.y + 6);
    await page.mouse.down();
    await page.mouse.move(pane.x + 32, pane.y + pane.height - 195, { steps: 7 });
    await page.mouse.up();
    const bar = page.getByTestId("canvas-node-prompt-bar");
    await expect(bar).toBeVisible();
    await expect.poll(async () => {
      const box = (await bar.boundingBox())!;
      return box.x >= pane.x && box.x + box.width <= pane.x + pane.width &&
        box.y >= pane.y && box.y + box.height < pane.y + pane.height - 55;
    }).toBe(true);
  });

  test("closing and returning keeps the selected page, the original reply and the untouched draft", async ({ page }) => {
    const card = page.getByTestId("canvas-answer-capsule");
    await card.getByLabel("Next visual").click();
    await page.getByTestId("composer-textarea").fill("Notes about rate");
    await card.getByTitle("Move to reply").click();
    await expect(card).toContainText("Values");
    await expectCenteredInChat(card);
    await card.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    await expect(view).toHaveAttribute("data-view", "table");
    await expect(card).toHaveAttribute("data-current", "true");
    await view.getByTestId("return-to-conversation").click();
    await expect(card).toContainText("Values");
    await expect(card.getByTestId("open-canvas-answer")).toBeFocused();
    await expect(page.getByTestId("composer-textarea")).toHaveValue("Notes about rate");
    expect(await readFixtureBoard(page, studio)).toBeNull();
  });

  test("switching workspaces discards an unpinned preview and never writes the other project", async ({ page }) => {
    await page.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("canvas-answer-view")).toBeVisible();
    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Archive", exact: true }).click();
    await expect(page.locator('[data-workbench-surface="main"]')).toBeVisible();
    await expect(page.getByTestId("canvas-answer-view")).toHaveCount(0);
    await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
    await selectSurface(page, "MAIN Canvas");
    await expect(page.getByText("Your canvas is empty")).toBeVisible();
    expect(await readFixtureBoard(page, studio)).toBeNull();
    expect(await readFixtureBoard(page, archive)).toBeNull();
  });

  test("a canvas draft clears unrelated selections and panels before framing the answer", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await addNote(page, "Earlier note", "Keep this note");
    const earlier = page.getByTestId("canvas-note-card").first();
    await earlier.getByRole("button", { name: "Select Earlier note" }).click();
    await expect(earlier).toHaveAttribute("data-selected", "true");
    const original = (await readFixtureBoard(page, studio, "default"))!;
    expect(original.board.nodes).toHaveLength(1);
    await page.getByTestId("open-canvas-answer").click();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(page.getByTestId("file-panel")).toBeVisible();
    await page.getByTestId("open-full-canvas").click();
    await expect(earlier).toHaveAttribute("data-selected", "false");
    await expect(page.getByTestId("file-panel")).toBeHidden();
    await expect(page.getByTestId("canvas-inspector")).toBeHidden();
    await expect(page.getByTestId("canvas-note-card").last()).toBeInViewport();
    await expect(page.getByText("Keep this note")).toHaveCount(0);
    expect(await readFixtureBoard(page, studio, "default")).toEqual(original);
    await page.getByTestId("canvas-library").click();
    await page.getByTestId("canvas-library-boards").getByText("Studio").click();
    await expect(earlier).toContainText("Keep this note");
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(1);
  });

  test("keeps the preview usable while the board is unavailable and opens once after retry", async ({ page }) => {
    await page.evaluate(() => {
      const bridge = (window as any).__TAURI_INTERNALS__;
      const invoke = bridge.invoke;
      bridge.invoke = (command: string, args: unknown) => {
        if (command !== "list_canvas_boards") return invoke(command, args);
        bridge.invoke = invoke;
        return Promise.reject(new Error("Fixture board unavailable"));
      };
    });
    await page.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    const fullCanvas = view.getByTestId("open-full-canvas");
    await expect(view.getByRole("alert")).toContainText("Fixture board unavailable");
    await expect(fullCanvas).toBeDisabled();
    await expect(view.getByTestId("quote-canvas-answer")).toBeEnabled();
    await view.getByRole("button", { name: "Retry" }).click();
    await expect(fullCanvas).toBeEnabled();
    expect(await readFixtureBoard(page, studio)).toBeNull();
    await fullCanvas.press("Enter");
    await expect(page.getByTestId("composer-shell")).toBeHidden();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes.length).toBe(2);
  });
});

test.describe("Canvas draft from global chat", () => {
  test.use({ globalAnswer: true, answerText: [
    "Compare both options.", "```present_canvas",
    JSON.stringify({ view: "compare", title: "Jump",
      options: [{ title: "Short", detail: "Fast landing" }, { title: "Long", detail: "More control" }] }),
    "```",
  ].join("\n") });

  test("opens both alternatives on the draft board without touching the project", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Global chat", exact: true }).click();
    await expect(page.getByText("Global draft board")).toBeVisible();
    await page.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    await view.getByRole("button", { name: /More control/ }).click();
    const fullCanvas = view.getByTestId("open-full-canvas");
    await expect(fullCanvas).toHaveAttribute("title", /Global draft board/);
    await fullCanvas.click();
    await expect(page.getByTestId("composer-shell")).toBeHidden();
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(2);
    await expect.poll(async () => (await readFixtureBoard(page, globalScope))?.board.nodes.map(n => n.title))
      .toEqual(["A · Short", "B · Long"]);
    expect(await readFixtureBoard(page, studio)).toBeNull();
  });
});

test.describe("Markdown diagram in a narrow pane", () => {
  test.use({
    answerText: ["## Round stages", "The check comes before the reward.", "", "```mermaid",
      "flowchart LR", "  A[Check] --> B[Reward]", "```"].join("\n"),
    appearance: "light", viewport: { width: 840, height: 650 },
  });

  test("opens a real Mermaid diagram from history, fits the header and keeps editable source in the canvas draft", async ({ page }, info) => {
    const dock = page.getByTestId("agent-explanation-capsule");
    await expect(dock).toContainText("Round stages");
    await dock.getByTitle("Move to reply").click();
    await expect(dock).toHaveCount(0);
    await page.getByTestId("assistant-final").getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    await expect(view).toHaveAttribute("data-view", "mermaid");
    await expect(view.locator(".canvas-answer-mermaid svg")).toContainText("Reward", { timeout: 15000 });
    for (const selector of [".canvas-answer-header", ".canvas-answer-nav", ".canvas-answer-footer", ".main-conversation-header"]) {
      expect(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await view.getByTitle("Zoom in").click();
    await expect(view.getByTitle("Reset")).toHaveText("125%");
    await page.screenshot({ path: info.outputPath("narrow-diagram-preview.png"), animations: "disabled" });
    await view.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("composer-shell")).toBeHidden();
    await expect(page.getByTestId("canvas-reopen-preview")).toHaveAccessibleName("Diagram preview");
    await expect(page.getByTestId("return-to-conversation")).toBeInViewport({ ratio: 1 });
    const body = page.getByTestId("canvas-note-body");
    await expect(body.locator("svg")).toContainText("Check");
    await page.screenshot({ path: info.outputPath("narrow-diagram-draft.png"), animations: "disabled" });
    await body.click();
    await expect(page.getByTestId("canvas-note-body-input")).toHaveValue(/```mermaid\nflowchart LR/);
  });
});

test.describe("invalid visual", () => {
  test.use({ answerText: 'A usable conclusion.\n\n```present_canvas\n{"view":"compare","tool":"write_file"}\n```', appearance: "black" });
  test("retains the written reply without offering an action for invalid data", async ({ page }) => {
    await expect(page.getByTestId("assistant-final")).toContainText("A usable conclusion.");
    await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
    expect(await readFixtureBoard(page, studio)).toBeNull();
  });
});

const dependencyAnswer = [
  "Review dependents of the board model before changing it.", "", "```present_canvas",
  JSON.stringify({ view: "impact", title: "Changing canvasBoard.ts", path: "src/lib/canvasBoard.ts",
    direction: "dependents", depth: 2, includeTypes: true, review: { minutesPerFile: 8, budgetMinutes: 20 } }),
  "```",
].join("\n");

test.describe("Interactive dependency answer", () => {
  test.use({ answerText: dependencyAnswer });
  test("keeps the chosen module when filtering type-only edges reveals a longer path", async ({ page }) => {
    await page.exposeFunction("scanProject", (path: string) => ({
      root: 0, kind: "modules", capturedAt: Date.now(), skipped: 0, truncated: false, unresolved: 0,
      paths: [path, "src/Editor.tsx", "src/View.tsx"],
      links: [[1, 0, 3, false], [2, 0, 6, true], [2, 1, 12, false]],
    }));
    await page.getByTestId("open-canvas-answer").click();
    const row = page.getByRole("button", { name: "src/View.tsx" });
    const chain = page.getByTestId("impact-chain");
    await row.click();
    await expect(chain).toContainText("View.tsx:6");
    await page.getByRole("checkbox", { name: "Type-only" }).uncheck();
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await expect(chain).toContainText("View.tsx:12");
    await expect(chain).toContainText("Editor.tsx:3");
    await page.getByTestId("quote-canvas-answer").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/Selected · src\/View.tsx:12 → src\/Editor.tsx:3/);
    expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toHaveLength(1);
  });
  test("filters a local snapshot, solves a budget and saves the edited graph only on explicit draft creation", async ({ page }) => {
    const open = page.getByTestId("open-canvas-answer");
    await expect(open).toHaveText("Analyze in Canvas");
    await open.click();
    const view = page.getByTestId("canvas-answer-view");
    const count = page.getByTestId("impact-count");
    const card = (kind: string) => page.locator(`[data-kind="${kind}"][data-testid^="compute-"]`);
    const cost = card("calculate").getByTestId("compute-output");
    const check = card("check").getByTestId("compute-output");
    await expect(count).toHaveText("3");
    await expect(cost).toHaveText("24 min");
    await expect(check).toHaveText("Fail");
    await view.getByRole("button", { name: "src/view/Editor.tsx" }).click();
    await expect(page.getByTestId("impact-chain")).toContainText("App.tsx:25");
    await page.getByRole("checkbox", { name: "Type-only" }).uncheck();
    await expect(count).toHaveText("2");
    await expect(cost).toHaveText("16 min");
    await expect(check).toHaveText("Pass");
    await view.getByTestId("quote-canvas-answer").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/16 min/);
    await page.getByRole("combobox", { name: "Depth" }).selectOption("1");
    await expect(count).toHaveText("1");
    await page.getByRole("button", { name: "Dependencies", exact: true }).click();
    await expect(page.getByTestId("impact-chain")).toContainText("canvasCompute.ts");
    await page.getByRole("button", { name: "Dependents", exact: true }).click();
    await page.getByRole("combobox", { name: "Depth" }).selectOption("2");
    await page.getByTestId("compute-solve").click();
    await expect(page.getByTestId("compute-apply")).toHaveText("Apply 10 min");
    await page.getByTestId("compute-apply").click();
    await expect(cost).toHaveText("20 min");
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/16 min/);
    expect(await readFixtureBoard(page, studio)).toBeNull();
    await view.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("compute-card")).toHaveCount(4);
    await expect(cost).toHaveText("20 min");
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.schemaVersion).toBe(3);
    await page.getByTestId("canvas-reopen-preview").click();
    await expect(view.getByTestId("impact-count")).toHaveText("3");
    await expect(view.locator('[data-kind="calculate"]').getByTestId("compute-output")).toHaveText("24 min");
    await view.getByTestId("open-full-canvas").click();
    await expect(cost).toHaveText("20 min");
    expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toEqual(["src/lib/canvasBoard.ts"]);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
    await page.reload();
    await expect(count).toHaveText("2");
    await expect(cost).toHaveText("20 min");
    expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toHaveLength(0);
    await page.getByRole("button", { name: "src/view/Editor.tsx" }).click();
    await page.getByTestId("impact-expand").click();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(3);
    const saved = await readFixtureBoard(page, studio);
    expect(saved?.board.visualEdges?.map(r => r.label)).toEqual(["Import · L13", "Import · L25"]);
    expect(saved?.board.edges).toHaveLength(3);
    const app = page.getByTestId("canvas-file-card").filter({ hasText: "App.tsx" });
    await expect(app).toContainText("src/App.tsx:25");
    await expect(app).toBeInViewport();
    await app.locator(".canvas-file-path").dblclick();
    await expect(page.getByTestId("file-panel")).toContainText("createCanvasBoard");
    await page.getByRole("button", { name: "Close file panel", exact: true }).click();
    await page.getByRole("button", { name: "Fit canvas", exact: true }).click();
    const expand = page.getByTestId("impact-expand");
    await expect(expand).toBeInViewport();
    await expand.click();
    await expect(app).toBeInViewport();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(3);
  });
});

test("analyzes a dragged project module, opens the import line and keeps the snapshot if a refresh fails", async ({ page }) => {
  await selectSurface(page, "MAIN Canvas");
  await page.getByRole("button", { name:"Browse project files" }).click();
  const tree = page.getByTestId("file-panel");
  const module = tree.getByTitle(studio + "/src/lib/canvasBoard.ts", {exact:true});
  const viewport = page.getByTestId("canvas-viewport");
  await module.dragTo(viewport, { targetPosition:{ x:75, y:180 } });
  const reference = page.getByTestId("canvas-file-card");
  await expect(reference).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toHaveLength(0);
  await clickCardHeader(reference, "right");
  await page.getByRole("menuitem", { name:"Analyze dependencies" }).click();
  await expect(page.getByTestId("impact-count")).toHaveText("2");
  await page.getByTestId("impact-chain").getByRole("button", { name:/App.tsx/ }).click();
  await expect(tree).toContainText("createCanvasBoard");
  await page.evaluate(() => { (window as any).scanProject = () => { throw new Error("CANVAS_IMPACT_ENTRY_UNREADABLE"); }; });
  await page.getByTestId("impact-scan").click();
  await expect(page.getByTestId("impact-panel").getByRole("alert")).toContainText("Previous snapshot retained");
  await expect(page.getByTestId("impact-count")).toHaveText("2");
  const saved = await readFixtureBoard(page,studio);
  expect(saved?.board.edges).toEqual([]);
  expect(saved?.board.nodes.map(n=>n.kind)).toEqual(["file","impact"]);
});

test("creates local nodes and edits parameter bounds from the toolbar without invoking a model", async ({ page }) => {
  await selectSurface(page, "MAIN Canvas");
  const toolbar = page.getByTestId("canvas-new-compute");
  await toolbar.click();
  await page.getByTestId("add-review").click();
  await expect(page.getByTestId("compute-card")).toHaveCount(4);
  const count = page.locator('[data-testid="compute-card"][data-kind="parameter"]').filter({hasText:"Files to review"});
  const total = page.locator('[data-kind="calculate"]').getByTestId("compute-output");
  await expect(total).toHaveText("96 min");
  await count.getByRole("slider").press("ArrowRight");
  await expect(total).toHaveText("104 min");
  await count.getByRole("button", {name:"Edit node"}).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Step").fill("0");
  await dialog.getByRole("button", { name:"Save",exact:true }).click();
  await expect(dialog.getByRole("alert")).toContainText("step");
  await dialog.getByLabel("Step").fill("1");
  await dialog.getByLabel("Maximum").fill("6");
  await dialog.getByRole("button", { name:"Save",exact:true }).click();
  await expect(total).toHaveText("48 min");
  await page.locator('[data-kind="calculate"]').getByRole("button", {name:"Quote in chat"}).click();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(/48 min/);
  await toolbar.click();
  await page.getByTestId("add-display").click();
  const result = page.locator('[data-kind="display"][data-testid="compute-card"]');
  await expect(result).toContainText("Missing input");
  expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  await toolbar.click();
  await page.getByRole("button", {name:"Choose file"}).click();
  await expect(dialog.getByLabel("Project-relative path")).toHaveValue("src/lib/canvasBoard.ts");
  await dialog.getByLabel(/Add review estimate/).check();
  await dialog.getByRole("button", {name:"Analyze", exact:true}).click();
  await expect(page.getByTestId("impact-count")).toHaveText("2");
  await expect(page.getByTestId("compute-card")).toHaveCount(9);
});

test.describe("Interactive numeric answers", () => {
  test.use({ appearance:"light", answerText:[
    "Adjust the number of packages below.", "```present_canvas",
    JSON.stringify({view:"compute",title:"CI duration",nodes:[
      {kind:"parameter",title:"Packages",id:"packages",min:1,max:20,step:1,value:5},
      {kind:"constant",title:"Cost per package",id:"cost",value:3,unit:"min"},
      {kind:"calculate",title:"Run time",id:"time",op:"multiply",left:"cost",right:"packages",unit:"min"},
      {kind:"check",title:"Meets target",id:"ok",op:"lte",input:"time",threshold:12},
      {kind:"display",title:"CI result",id:"verdict",input:"ok"},
    ]}),"```",
  ].join("\n") });
  test("exposes a parameter and recomputes after edits and after reload", async ({ page }) => {
    await page.getByRole("button",{name:"Calculate in Canvas"}).click();
    const result = page.locator('[data-kind="display"]').getByTestId("compute-output");
    await expect(result).toHaveText("Fail");
    await page.getByRole("slider", {name:"Packages"}).press("ArrowLeft");
    await expect(result).toHaveText("Pass");
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("compute-card")).toHaveCount(5);
    await expect(result).toHaveText("Pass");
    const constant = page.getByRole("spinbutton", { name:"Cost per package" });
    await constant.fill("4");
    await constant.press("Enter");
    await expect(result).toHaveText("Fail");
    await page.getByLabel("Operation", { exact:true }).selectOption("divide");
    await expect(result).toHaveText("Pass");
    await page.reload();
    await expect(result).toHaveText("Pass");
    await expect(page.locator('[data-kind="calculate"]').getByTestId("compute-output")).toHaveText("1 min");
    expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toHaveLength(0);
  });
});

test.describe("Dependency answers in global chat", () => {
  test.use({ globalAnswer:true, answerText:dependencyAnswer });
  test("has no project access from a global answer", async ({ page }) => {
    await selectSurface(page,"MAIN Canvas");
    await page.getByTestId("workspace-sidebar").getByRole("button",{name:"Global chat",exact:true}).click();
    await expect(page.getByText("Global draft board")).toBeVisible();
    await page.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("impact-scan")).toBeDisabled();
    await expect(page.getByTestId("open-full-canvas")).toBeDisabled();
    await expect(page.getByTestId("impact-panel")).toContainText("A project session is required");
    expect(await page.evaluate(() => (window as any).canvasFixture.dependencyScans)).toEqual([]);
    expect(await readFixtureBoard(page,globalScope)).toBeNull();
  });
});

test("connects two numeric ports by dragging, keeping operand order on reload", async ({ page }) => {
  await selectSurface(page, "MAIN Canvas");
  const add = async (kind: string) => {
    await page.getByTestId("canvas-new-compute").click();
    await page.getByTestId("add-" + kind).click();
    const card = page.locator(`[data-testid="compute-card"][data-kind="${kind}"]`);
    await expect(card).toBeVisible();
    return card;
  };
  const parameter = await add("parameter");
  const constant = await add("constant");
  const calc = await add("calculate");
  await page.getByRole("button", {name:"Fit canvas",exact:true}).click();
  await expect(parameter).toBeInViewport();
  await expect(constant).toBeInViewport();
  await expect(calc).toBeInViewport();
  const connect = async (card: Locator, port: string) => {
    const source = await waitForStableBox(page,card.locator(".react-flow__handle.source"));
    const socket = await waitForStableBox(page, calc.locator(`[data-port="${port}"]`));
    await page.mouse.move(source.x+source.width/2, source.y+source.height/2);
    await page.mouse.down();
    await page.mouse.move(socket.x+socket.width/2, socket.y+socket.height/2, {steps:20});
    await page.mouse.up();
  };
  await connect(constant,"right");
  await expect.poll(async ()=>(await readFixtureBoard(page,studio))?.board.edges[0]?.targetHandle).toBe("right");
  await expect(calc).toContainText("Missing input");
  await connect(parameter,"left");
  await expect(calc.getByTestId("compute-output")).toHaveText("50");
  await calc.getByLabel("Operation").selectOption("subtract");
  await expect(calc.getByTestId("compute-output")).toHaveText("49");
  await page.reload();
  await expect(calc.getByTestId("compute-output")).toHaveText("49");
  expect((await readFixtureBoard(page,studio))?.board.edges.map(e=>e.targetHandle)).toEqual(["right","left"]);
});

test.describe("Interactive import cycles", () => {
  test.use({ appearance:"black", answerText:dependencyAnswer });
  test("distinguishes a type-only cycle, and expands it into an illustration", async ({ page }) => {
    await page.exposeFunction("scanProject", () => ({
      kind:"modules", root:0, paths:["src/lib/canvasBoard.ts","src/lib/canvasCompute.ts"],
      links:[[0,1,2,false],[1,0,1,true]], unresolved:0, skipped:0, truncated:false, capturedAt:Date.now(),
    }));
    await page.getByTestId("open-canvas-answer").click();
    const cycle = page.getByTestId("impact-cycle");
    await cycle.click();
    await expect(page.getByTestId("impact-chain").getByRole("button")).toHaveCount(3);
    const box = page.getByRole("checkbox", {name:"Type-only"});
    await box.uncheck();
    await expect(cycle).toHaveCount(0);
    await expect(page.getByTestId("impact-count")).toHaveText("0");
    await box.check();
    await cycle.click();
    await page.getByTestId("open-full-canvas").click();
    await expect(cycle).toHaveAttribute("aria-pressed","true");
    await page.getByTestId("impact-expand").click();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(2);
    const saved = await readFixtureBoard(page,studio);
    const edges = saved?.board.visualEdges!;
    expect(edges.map(e=>e.label)).toEqual(["Import · L2","Type · L1"]);
    expect(edges[0].source).toBe(edges[1].target);
    expect(edges[1].source).toBe(edges[0].target);
    expect(saved?.board.edges).toHaveLength(3);
  });
});

const prioritiesMarkdown = [
  "## Review priorities",
  "| Priority | Module | Recommendation |",
  "|---|---|---|",
  "| P0 | `MFrameworkApp` | Check initialization order |",
  "| P1 | `MEventBus` | Review subscriptions |",
].join("\n");

async function openMarkdownTable(page: Page) {
  const table = page.getByTestId("markdown-table");
  await table.hover();
  const button = table.getByTestId("markdown-table-canvas");
  await expect(button).toHaveAccessibleName("Open table in Canvas");
  await button.click();
  await expect(page.getByTestId("canvas-answer-view")).toHaveAttribute("data-view", "table");
}

async function nameCanvas(page: Page, action: "create" | "copy" | "rename", name: string) {
  await page.getByTestId("canvas-current-document").click();
  await page.getByTestId("canvas-library-" + action).click();
  await page.getByTestId("canvas-library-name").fill(name);
  await page.getByTestId("canvas-library-confirm").click();
  await expect(page.getByTestId("canvas-library-dialog")).toHaveCount(0);
  await expect(page.getByTestId("canvas-current-document")).toContainText(name);
}

async function switchDocument(page: Page, id: string) {
  await page.getByTestId("canvas-library").click();
  await page.getByTestId("canvas-library-dialog").locator(`[data-document-id="${id}"]`).click();
  await expect(page.getByTestId("canvas-library-dialog")).toHaveCount(0);
}

test.describe("ordinary advice", () => {
  test.use({ answerText: prioritiesMarkdown, viewport: { width: 1120, height: 760 } });

  test("a Markdown table stays in the reply, including after a manual preview or reload", async ({ page }) => {
    const table = page.getByTestId("markdown-table");
    const checkInline = async () => {
      await expect(table).toHaveCount(1);
      await expect(table).toContainText("MFrameworkApp");
      await expect(page.getByTestId("canvas-answer-capsule")).toHaveCount(0);
      await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
      await expect(page.getByTestId("agent-explanation-capsule")).toHaveCount(0);
    };
    await checkInline();
    await openMarkdownTable(page);
    await expect(page.getByTestId("canvas-answer-view")).toContainText("Review priorities");
    await page.getByTestId("return-to-conversation").click();
    await expect(table.getByTestId("markdown-table-canvas")).toBeFocused();
    await checkInline();
    await page.reload();
    await checkInline();
    expect(await readFixtureBoard(page, studio)).toBeNull();
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });

  test("reopening a table previews its source and leaves the project selection alone until the draft is requested", async ({ page }) => {
    const source = page.getByTestId("markdown-table-canvas");
    const preview = page.getByTestId("canvas-answer-view");
    const cell = page.getByTestId("canvas-table-cell").first();
    const composer = page.getByTestId("composer-textarea");
    await openMarkdownTable(page);
    await preview.getByTestId("open-full-canvas").click();
    await cell.fill("Hand edited");
    await cell.blur();
    await expect.poll(async () => JSON.stringify((await readFixtureBoard(page, studio))?.board.nodes)).toContain("Hand edited");
    const draft = (await readFixtureBoard(page, studio))!;
    await nameCanvas(page, "create", "Project notes");
    const project = (await readFixtureBoard(page, studio))!;
    await selectSurface(page, "MAIN");
    await page.reload();
    await composer.fill("Keep this message");
    await openMarkdownTable(page);
    await expect(preview.getByRole("button", { name: "Select row 1" })).toHaveText("P0");
    await expect(preview.getByTestId("open-full-canvas")).toHaveAccessibleName("Canvas draft");
    expect((await readFixtureBoard(page, studio))?.id).toBe(project.id);
    await preview.getByRole("heading", { name: "Review priorities" }).press("Escape");
    await expect(source).toBeFocused();
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
    await selectSurface(page, "MAIN Canvas");
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Project notes");
    await selectSurface(page, "MAIN");
    await openMarkdownTable(page);
    await preview.getByTestId("open-full-canvas").click();
    await expect(cell).toHaveValue("Hand edited");
    expect((await readFixtureBoard(page, studio))?.id).toBe(draft.id);
    await page.getByTestId("return-to-conversation").click();
    await expect(source).toBeFocused();
    await expect(composer).toHaveValue("Keep this message");
    expect((await readFixtureBoard(page, studio, draft.id))?.board.nodes).toEqual(draft.board.nodes);
    expect(await readFixtureBoard(page, studio, project.id)).toEqual(project);
  });

  test("draft changes reach a chosen canvas only on confirmation, with no repeat import", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await expect(page.getByText("Your canvas is empty")).toBeVisible();
    await nameCanvas(page, "create", "Backlog");
    await addNote(page, "Existing", "Preserve this");
    const original = (await readFixtureBoard(page, studio))!;
    await nameCanvas(page, "create", "Other");
    const other = (await readFixtureBoard(page, studio))!;
    await selectSurface(page, "MAIN");
    await openMarkdownTable(page);
    await page.getByTestId("open-full-canvas").click();
    const first = page.getByTestId("canvas-table-cell").first();
    await expect(first).toHaveValue("P0");
    // The initial fit persists a viewport revision after measuring this card.
    // Let it finish before comparing full snapshots across subsequent actions.
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.viewport.zoom).toBeGreaterThan(1);
    await first.fill("High");
    await first.blur();
    await expect.poll(async () => JSON.stringify((await readFixtureBoard(page, studio))?.board.nodes)).toContain("High");
    await expect(page.getByTestId("canvas-note-card")).toHaveCount(0);
    await expect(currentAnswerView(page)).toHaveText("Canvas draft");
    const merge = async () => {
      await page.getByTestId("canvas-library").click();
      await expect(page.getByTestId("canvas-library-boards").getByRole("button")).toHaveCount(2);
      await expect(page.getByTestId("canvas-library-drafts").getByRole("button")).toHaveCount(1);
      await page.getByTestId("canvas-library-merge").click();
      const target = page.getByTestId("canvas-library-destination");
      await expect(target).toHaveValue("");
      await expect(page.getByTestId("canvas-library-confirm")).toBeDisabled();
      await target.selectOption(original.id);
    };
    await merge();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-library-dialog")).toHaveCount(0);
    expect(await readFixtureBoard(page, studio, original.id)).toEqual(original);
    expect(await readFixtureBoard(page, studio, other.id)).toEqual(other);
    const draft = (await readFixtureBoard(page, studio))!;
    expect(draft.origin).toBeTruthy();
    await merge();
    await page.getByTestId("canvas-library-confirm").click();
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Backlog");
    await expect(first).toHaveValue("High");
    const merged = (await readFixtureBoard(page, studio))!;
    expect(merged.id).toBe(original.id);
    expect(merged.board.nodes).toHaveLength(2);
    expect(merged.board.nodes[0]).toEqual(original.board.nodes[0]);
    expect(merged.board.nodes[1].id).not.toEqual(draft.board.nodes[0].id);
    await switchDocument(page, draft.id);
    await merge();
    await page.getByTestId("canvas-library-confirm").click();
    await expect(page.getByTestId("canvas-library-dialog").getByRole("alert")).toContainText("already contains");
    expect(await readFixtureBoard(page, studio, original.id)).toEqual(merged);
    expect(await readFixtureBoard(page, studio, other.id)).toEqual(other);
    expect(await readFixtureBoard(page, studio, draft.id)).toEqual(draft);
  });

  test("deleting the draft selects its saved copy and reopening the answer creates a fresh draft", async ({ page }) => {
    await openMarkdownTable(page);
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("canvas-table-card")).toBeVisible();
    const original = (await readFixtureBoard(page, studio))!;
    await nameCanvas(page, "copy", "Priorities");
    const copy = (await readFixtureBoard(page, studio))!;
    await switchDocument(page, original.id);
    await expect(page.getByTestId("canvas-current-document")).toContainText("Draft");
    await expect(page.getByTestId("return-to-conversation")).toHaveCount(0);
    await page.getByTestId("canvas-library").click();
    await page.getByTestId("canvas-library-delete").click();
    await page.getByTestId("canvas-library-confirm").click();
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Priorities");
    expect(await readFixtureBoard(page, studio, original.id)).toBeNull();
    await selectSurface(page, "MAIN");
    await openMarkdownTable(page);
    await page.getByTestId("open-full-canvas").click();
    await expect(currentAnswerView(page)).toHaveText("Canvas draft");
    const recreated = (await readFixtureBoard(page, studio))!;
    expect(recreated.origin).toEqual(original.origin);
    expect(recreated.id).not.toEqual(original.id);
    expect(await readFixtureBoard(page, studio, copy.id)).toEqual(copy);
  });
});

test.describe("two identical tables", () => {
  test.use({ answerText: [prioritiesMarkdown, prioritiesMarkdown].join("\n\n") });
  test("each toolbar opens its own draft and neither table appears in the Capsule", async ({ page }) => {
    const buttons = page.getByTestId("markdown-table-canvas");
    await expect(buttons).toHaveCount(2);
    await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
    const ids = await buttons.evaluateAll(items => items.map(item => item.getAttribute("data-block-id")));
    expect(new Set(ids).size).toBe(2);
    const open = async (i: number) => {
      await buttons.nth(i).focus();
      await buttons.nth(i).press("Enter");
      await page.getByTestId("open-full-canvas").click();
      await expect(page.getByTestId("canvas-table-card")).toHaveCount(1);
      return (await readFixtureBoard(page, studio))!;
    };
    const first = await open(0);
    await page.keyboard.press("Escape");
    await expect(buttons.first()).toBeFocused();
    const second = await open(1);
    expect(second.id).not.toBe(first.id);
    expect(second.name).not.toBe(first.name);
    expect(JSON.parse(first.origin!).at(-1)).toBe(ids[0]);
    expect(JSON.parse(second.origin!).at(-1)).toBe(ids[1]);
    await page.getByTestId("canvas-library").click();
    await expect(page.getByTestId("canvas-library-boards").getByRole("button")).toHaveCount(0);
    await expect(page.getByTestId("canvas-library-drafts").getByRole("button")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-library-dialog")).toHaveCount(0);
    await page.getByTestId("return-to-conversation").press("Escape");
    await expect(buttons.last()).toBeFocused();
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
  });
});

test.describe("project canvases", () => {
  test.use({ appearance: "light", viewport: { width: 1000, height: 640 } });
  test("an unsuccessful save remains recoverable after opening another canvas", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await expect(page.getByText("Your canvas is empty")).toBeVisible();
    await nameCanvas(page, "create", "Notes");
    const notes = (await readFixtureBoard(page, studio))!;
    await page.evaluate(() => {
      const bridge = (window as any).__TAURI_INTERNALS__;
      const invoke = bridge.invoke;
      bridge.invoke = (command: string, args: unknown) => {
        if (command !== "save_canvas_board") return invoke(command, args);
        bridge.invoke = invoke;
        return Promise.reject(new Error("Fixture write unavailable"));
      };
    });
    await addNote(page, "Local edit", "Recover this");
    await expect(page.getByRole("alert")).toContainText("Fixture write unavailable");
    await nameCanvas(page, "create", "Scratch");
    const other = (await readFixtureBoard(page, studio))!;
    await page.getByTestId("canvas-library").click();
    const failed = page.getByTestId("canvas-library-boards").getByRole("button").filter({ hasText: "Notes" });
    await expect(failed).toContainText("Retry needed");
    await failed.click();
    await expect(page.getByTestId("canvas-note-card")).toContainText("Recover this");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(async () => (await readFixtureBoard(page, studio, notes.id))?.board.nodes[0]?.title).toBe("Local edit");
    await page.reload();
    await expect(page.getByTestId("canvas-note-card")).toContainText("Recover this");
    expect(await readFixtureBoard(page, studio, other.id)).toEqual(other);
  });
  test("names and active selections persist per workspace, and deletion needs confirmation", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await expect(page.getByText("Your canvas is empty")).toBeVisible();
    await nameCanvas(page, "create", "Sketch");
    await nameCanvas(page, "rename", "Startup");
    const saved = (await readFixtureBoard(page, studio))!;
    await nameCanvas(page, "copy", "Lifecycle");
    const copy = (await readFixtureBoard(page, studio))!;
    expect(copy.id).not.toBe(saved.id);
    await page.reload();
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Lifecycle");
    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Archive", exact: true }).click();
    await expect(page.getByText("Your canvas is empty")).toBeVisible();
    await nameCanvas(page, "create", "Lifecycle");
    const archived = (await readFixtureBoard(page, archive))!;
    expect(archived.id).not.toBe(copy.id);
    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Studio", exact: true }).click();
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Lifecycle");
    await page.getByTestId("canvas-library").click();
    await page.getByTestId("canvas-library-rename").click();
    await page.getByTestId("canvas-library-name").fill(" Startup ");
    await page.getByTestId("canvas-library-confirm").click();
    await expect(page.getByRole("alert")).toContainText("already uses");
    await page.keyboard.press("Escape");
    await page.getByTestId("canvas-library-delete").click();
    await page.keyboard.press("Escape");
    expect(await readFixtureBoard(page, studio, copy.id)).toEqual(copy);
    await page.getByTestId("canvas-library-delete").click();
    await page.getByTestId("canvas-library-confirm").click();
    await expect(page.getByTestId("canvas-current-document")).toHaveText("Startup");
    expect(await readFixtureBoard(page, studio, copy.id)).toBeNull();
    expect(await readFixtureBoard(page, studio, saved.id)).toEqual(saved);
    expect(await readFixtureBoard(page, archive, archived.id)).toEqual(archived);
  });
});

const structureAnswer = [
  "Open the project structure locally.", "```present_canvas",
  JSON.stringify({ view: "structure", title: "Framework code" }), "```",
].join("\n");

const structureScans = (page: Page) => page.evaluate(() => (window as any).canvasFixture.structureScans);

test.describe("MFramework project canvases", () => {
  test.use({ answerText: [structureAnswer, prioritiesMarkdown].join("\n\n"), appearance: "black" });

  test("follows native initialization and keeps a later advice table out of the saved code graph", async ({ page }) => {
    const workspace = process.env.MAIN_MFRAMEWORK_ROOT;
    test.skip(!workspace, "Set MAIN_MFRAMEWORK_ROOT to the Unity project or its UPM package and build runtime_tool_bridge.");
    const { invokeRuntimeToolBridge } = await import("./runtimeToolBridge");
    await page.exposeFunction("scanStructure", (path: string) => {
      expect(path).toBe("");
      return invokeRuntimeToolBridge(workspace!, "canvas_code_structure", { path });
    });
    await expect(page.getByTestId("canvas-answer-capsule")).toContainText("Framework code");
    await expect(page.getByLabel("Next visual")).toHaveCount(0);
    await page.getByTestId("open-canvas-answer").click();
    const section = page.getByTestId("structure-assembly").filter({ hasText: "MStudio.MFramework.Runtime" }).first();
    await expect(section).toContainText("MStudio.MFramework.Foundation");
    const query = page.getByTestId("structure-search");
    await query.fill("MGameEntry.Awake");
    await query.press("Enter");
    const detail = page.getByTestId("structure-detail");
    const follow = page.getByTestId("structure-center");
    await expect(detail).toContainText("MFrameworkApp.Initialize");
    await expect(page.getByTestId("structure-source")).toHaveText(/MGameEntry\.cs:\d+/);
    await follow.click();
    await expect(detail).toContainText("IMFrameworkModule.Initialize");
    await expect(page.getByTestId("structure-source")).toHaveText(/MFrameworkApp\.cs:\d+/);
    await follow.click();
    await page.getByTestId("structure-contracts").click();
    const peers = page.getByTestId("structure-peer");
    await expect(peers.filter({ hasText: "MEventBus" })).toBeVisible();
    const visible = await peers.count();
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("structure-trail")).toContainText("MGameEntry.Awake");
    await page.getByTestId("structure-expand").click();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(visible + 3);
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.visualEdges?.length).toBe(visible + 2);
    const treeId = (await readFixtureBoard(page, studio))!.id;
    await nameCanvas(page, "copy", "MFramework startup");
    // Expansion fits the new group after React Flow measures the nodes. Compare
    // both persisted versions once the user has finished saving the copy.
    const tree = (await readFixtureBoard(page, studio, treeId))!;
    expect(tree.board.edges).toEqual([]);
    const project = (await readFixtureBoard(page, studio))!;
    expect(project.origin).toBeNull();
    expect(project.id).not.toBe(tree.id);
    expect(project.board).toEqual(tree.board);
    await selectSurface(page, "MAIN");
    await openMarkdownTable(page);
    expect(await readFixtureBoard(page, studio, project.id)).toEqual(project);
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("canvas-table-card")).toHaveCount(1);
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(0);
    await expect(page.getByTestId("structure-trail")).toHaveCount(0);
    const table = (await readFixtureBoard(page, studio))!;
    expect(table.origin).toBeTruthy();
    expect(table.origin).not.toBe(tree.origin);
    expect(table.board.nodes.map(node => node.kind)).toEqual(["table"]);
    await page.getByTestId("canvas-table-cell").first().fill("P2");
    await page.getByTestId("canvas-table-cell").first().blur();
    await expect.poll(async () => JSON.stringify((await readFixtureBoard(page, studio, table.id))?.board.nodes)).toContain("P2");
    expect(await structureScans(page)).toEqual([""]);
    await page.reload();
    await expect(page.getByTestId("canvas-table-cell").first()).toHaveValue("P2");
    expect(await readFixtureBoard(page, studio, project.id)).toEqual(project);
    expect(await readFixtureBoard(page, studio, tree.id)).toEqual(tree);
    await switchDocument(page, project.id);
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(visible + 3);
    await expect(page.getByTestId("canvas-table-card")).toHaveCount(0);
    await expect(page.getByTestId("structure-trail")).toContainText("MGameEntry.Awake");
    await page.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("canvas-answer-view")).toHaveAttribute("data-view", "structure");
    expect((await readFixtureBoard(page, studio))?.id).toBe(project.id);
    await page.getByTestId("open-full-canvas").click();
    await expect(currentAnswerView(page)).toHaveText("Canvas draft");
    expect((await readFixtureBoard(page, studio))?.id).toBe(tree.id);
    expect(await readFixtureBoard(page, studio, project.id)).toEqual(project);
    expect(await structureScans(page)).toEqual([]);
  });
});

test.describe("C# structure answers", () => {
  test.use({ answerText: structureAnswer });
  test("browses the local index, follows a method call and opens the line before quoting", async ({ page }) => {
    const open = page.getByTestId("open-canvas-answer");
    await expect(open).toHaveText("Explore in Canvas");
    expect(await structureScans(page)).toEqual([]);
    await open.click();
    const count = page.getByTestId("structure-count");
    await expect(count).toHaveText("4");
    await page.getByTestId("structure-extras").check();
    await expect(count).toHaveText("5");
    await page.getByTestId("structure-extras").uncheck();
    await page.getByTestId("structure-folder").filter({ hasText: "Core" }).click();
    await expect(count).toHaveText("2 types");
    await page.getByTestId("structure-type").filter({ hasText: "IModule" }).click();
    await page.getByTestId("structure-contracts").click();
    await expect(page.getByTestId("structure-peer")).toHaveCount(1);
    await expect(page.getByTestId("structure-peer")).toContainText("View");
    const search = page.getByTestId("structure-search");
    await search.fill("Awake");
    await expect(page.getByTestId("structure-type")).toContainText("Entry.Awake()");
    await expect(page.getByTestId("structure-type")).toContainText("Entry.cs:16");
    await search.fill("Entry.Awake");
    await search.press("Enter");
    const detail = page.getByTestId("structure-detail");
    await expect(detail).toContainText("RuntimeApp.Initialize");
    await expect(detail).not.toContainText("Tick");
    await page.getByTestId("structure-source").click();
    const viewer = page.getByTestId("file-panel");
    await expect(viewer).toContainText("App.Initialize();");
    await expect(viewer).toHaveAttribute("data-file-language", "csharp");
    expect((await viewer.boundingBox())!.width).toBeGreaterThan(450);
    await page.getByRole("button", { name: "Close file panel" }).click();
    await page.getByTestId("structure-center").click();
    await expect(page.getByTestId("structure-origin")).toContainText("RuntimeApp");
    await expect(detail).toContainText("IModule.Initialize");
    await page.getByTestId("structure-center").click();
    await page.getByTestId("structure-contracts").click();
    await expect(page.getByTestId("structure-trail")).toContainText("Entry.Awake");
    await expect(page.getByTestId("structure-trail")).toContainText("IModule.Initialize");
    await expect(detail).toContainText("View");
    await page.getByTestId("quote-canvas-answer").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/Entry.Awake → RuntimeApp.Initialize/);
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/RuntimeApp.Initialize → IModule.Initialize · calls · Assets\/Core\/App.cs:17/);
    expect(await structureScans(page)).toEqual([""]);
    expect(await readFixtureBoard(page, studio)).toBeNull();
  });

  test("C# file viewer resizes from its displayed width and keeps it after release", async ({ page }) => {
    await page.getByTestId("open-canvas-answer").click();
    const search = page.getByTestId("structure-search");
    await search.fill("Entry.Awake");
    await search.press("Enter");
    const source = page.getByTestId("structure-source");
    await source.click();
    const viewer = page.getByTestId("file-panel");
    await expect(viewer).toContainText("App.Initialize();");
    const width = async () => (await viewer.boundingBox())!.width;
    const initial = await width();
    expect(initial).toBeGreaterThan(450);
    const divider = page.getByTestId("file-panel-resizer");
    await expect(divider).toBeVisible();
    for (const target of [Math.round(initial) + 96, Math.round(initial) - 64]) {
      const handle = (await divider.boundingBox())!;
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      const delta = target - await width();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - delta, y, { steps: 8 });
      await expect.poll(width).toBeCloseTo(target, 0);
      await page.mouse.up();
      await expect.poll(width).toBeCloseTo(target, 0);
      await page.getByRole("button", { name: "Close file panel" }).click();
      await source.click();
      await expect(viewer).toContainText("App.Initialize();");
      expect(await width()).toBeCloseTo(target, 0);
    }
    expect(await structureScans(page)).toEqual([""]);
  });

  test("saves a v4 structure node, reuses the scan, and unfolds only non-executing file edges", async ({ page }) => {
    await page.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    const query = view.getByTestId("structure-search");
    await query.fill("Entry");
    await query.press("Enter");
    await view.getByTestId("structure-method").filter({ hasText: "Awake" }).click();
    await view.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("structure-method-clear")).toHaveText("Awake()");
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.schemaVersion).toBe(4);
    await page.getByTestId("canvas-reopen-preview").click();
    await expect(view.getByTestId("structure-overview")).toBeVisible();
    await view.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("structure-source")).toContainText("Entry.cs:31");
    expect(await structureScans(page)).toEqual([""]);
    await page.reload();
    await expect(page.getByTestId("structure-method-clear")).toHaveText("Awake()");
    expect(await structureScans(page)).toEqual([]);
    // Load the draft from a cold chat entry as well. Mounting the preview
    // before the document is read must not start another project scan.
    await selectSurface(page, "MAIN");
    await page.reload();
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
    await page.getByTestId("open-canvas-answer").click();
    await expect(view.getByTestId("structure-overview")).toBeVisible();
    await expect(currentAnswerView(page)).toHaveText("Structure analysis");
    await view.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("structure-method-clear")).toHaveText("Awake()");
    expect(await structureScans(page)).toEqual([]);
    const unfold = page.getByTestId("structure-expand");
    await unfold.click();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(2);
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.visualEdges?.map(e => e.label)).toEqual(["calls · L31"]);
    const path = page.locator(".canvas-code-path").filter({ hasText: "Entry.cs" });
    await expect(path).toContainText("Entry.cs:31");
    const gap = await path.evaluate(p => {
      const line = p.querySelector("b")!;
      return line.getBoundingClientRect().left - line.previousElementSibling!.getBoundingClientRect().right;
    });
    expect(Math.abs(gap)).toBeLessThan(2);
    await page.getByRole("button", { name: "Fit canvas", exact: true }).click();
    await expect(unfold).toBeInViewport();
    await unfold.click();
    await expect(page.getByTestId("canvas-file-card")).toHaveCount(2);
    const saved = await readFixtureBoard(page, studio);
    expect(saved?.board.edges).toEqual([]);
    expect(saved?.board.nodes.map(n => n.title)).toEqual(["Code structure", "Entry.Awake()", "RuntimeApp.Initialize()"]);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });

  test.describe("small light preview", () => {
    test.use({ appearance: "light", viewport: { width: 854, height: 660 } });
    test("remains usable without overflowing when showing a focused interface", async ({ page }) => {
      await page.getByTestId("open-canvas-answer").click();
      const search = page.getByTestId("structure-search");
      await expect(search).toBeVisible();
      expect((await search.boundingBox())!.width).toBeGreaterThanOrEqual(100);
      await search.fill("IModule");
      await search.press("Enter");
      await expect(page.getByTestId("structure-graph")).toBeVisible();
      await page.getByTestId("structure-extras").check();
      await expect(page.getByTestId("structure-peer")).toHaveCount(3);
      const panel = page.getByTestId("structure-panel");
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await panel.locator(".structure-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    });
  });
});

test.describe("C# structure in global chat", () => {
  test.use({ globalAnswer: true, answerText: structureAnswer });
  test("never scans or pins a project structure without a workspace", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Global chat", exact: true }).click();
    await expect(page.getByText("Global draft board")).toBeVisible();
    await page.getByTestId("open-canvas-answer").click();
    await expect(page.getByTestId("structure-scan")).toBeDisabled();
    await expect(page.getByTestId("open-full-canvas")).toBeDisabled();
    await expect(page.getByTestId("quote-canvas-answer")).toBeDisabled();
    expect(await structureScans(page)).toEqual([]);
    expect(await readFixtureBoard(page, globalScope)).toBeNull();
  });
});

test.describe("C# structure in the project canvas", () => {
  test.use({ appearance: "black" });
  test("opens a dragged C# file in context and preserves its previous index on an error", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByRole("button", { name: "Browse project files" }).click();
    const file = page.getByTestId("file-panel").getByTitle(studio + "/Assets/Entry.cs", { exact: true });
    await file.dragTo(page.getByTestId("canvas-viewport"), { targetPosition: { x: 75, y: 180 } });
    const card = page.getByTestId("canvas-file-card");
    await expect(card).toHaveCount(1);
    expect(await structureScans(page)).toEqual([]);
    await clickCardHeader(card, "right");
    await page.getByRole("menuitem", { name: "Explore code structure" }).click();
    await expect(page.getByTestId("structure-origin")).toContainText("Entry");
    expect(await structureScans(page)).toEqual(["Assets/Entry.cs"]);
    await page.evaluate(() => { (window as any).scanStructure = () => { throw new Error("CANVAS_STRUCTURE_NOT_FOUND"); }; });
    await page.getByTestId("structure-scan").click();
    await expect(page.getByTestId("structure-panel").getByRole("alert")).toContainText("Previous snapshot retained");
    await expect(page.getByTestId("structure-detail")).toContainText("RuntimeApp.Initialize");
  });

  test("creates the explorer from the palette and keeps schema 4 when adding a calculation", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    const menu = page.getByTestId("canvas-new-compute");
    await menu.click();
    await page.getByTestId("add-structure").click();
    await expect(page.getByTestId("structure-count")).toHaveText("4");
    await menu.click();
    await page.getByTestId("add-constant").click();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes.length).toBe(2);
    expect((await readFixtureBoard(page, studio))?.board.schemaVersion).toBe(4);
    expect(await structureScans(page)).toEqual([""]);
  });
});

const reviewAnswer = (symbol: string) => [
  "Check the test candidates before running.", "```present_canvas",
  JSON.stringify({ view: "structure", title: "Changes & tests", symbol, review: true }), "```",
].join("\n");

test.describe("C# change review", () => {
  test.use({ answerText: reviewAnswer("App.Init") });

  test.beforeEach(async ({ page }) => {
    await page.evaluate(() => {
      const w = window as any;
      const fixture = w.canvasFixture;
      Object.assign(fixture, { changed: false, policy: "ask", editorCalls: [] });
      w.scanStructure = () => {
        const digest = (fixture.changed ? "b" : "a").repeat(64);
        return {
          scope: "", capturedAt: Date.now(), truncated: false, skipped: 0, ambiguous: 0,
          revision: digest, editor: "Unity 2022.3", assemblies: [],
          files: ["Assets/Entry.cs", "Assets/App.cs", "Assets/Tests/EditMode/Suite.cs", "Assets/Module.cs"]
            .map((path, i) => ({ path, assembly: null, digest: i === 1 ? digest : "f".repeat(64) })),
          types: ["Entry","App","Suite","Module"].map((name, file) => ({
            name, file, namespace: "Example", line: 1, arity: 0, kind: "class",
            methods: file === 2 ? [["First", 3], ["RollsBack", 16]] : [["Init", 2]],
            methodHashes: file === 2 ? ["1","2"] : [file === 1 ? digest : "3"],
            tests: file === 2 ? [[0,0],[1,0]] : [],
          })),
          links: [[0, 1, "calls", 31, "Awake", "Init"], [2, 1, "calls", 8, "First", "Init"],
            [2, 1, "calls", 22, "RollsBack", "Init"],
            ...(fixture.changed ? [] : [[1, 3, "calls", 12, "Init", "Stop"]])],
        };
      };
      w.passToEditor = (cmd: string, args: any) => {
        fixture.editorCalls.push({ cmd, args });
        if (cmd === "shell_permission_preflight") return { command: args.command, decision: fixture.policy };
        if (cmd === "cancel_unity_editor_operation") { fixture.stop?.(); return; }
        if (fixture.wait) return new Promise((_, reject) => { fixture.stop = () => reject(Error("UNITY_OPERATION_CANCELED")); });
        const cases = Object.fromEntries(args.names.map((name: string) =>
          [name, [name.endsWith("RollsBack") && fixture.changed ? "failed" : "passed"]]));
        if (fixture.incomplete) delete cases[args.names[0]];
        return { report: { revision: args.revision, finishedAt: Date.now(), cases },
          details: { "Example.Suite.RollsBack": "Local assertion only" } };
      };
    });
  });

  const editorCalls = (page: Page) => page.evaluate(() => (window as any).canvasFixture.editorCalls);
  const settings = (page: Page, patch: Record<string, unknown>) =>
    page.evaluate(update => { Object.assign((window as any).canvasFixture, update); }, patch);

  test("moves between the review overview, test code and graph without losing the baseline", async ({ page }) => {
    const t = (id: string) => page.getByTestId(id);
    await t("open-canvas-answer").click();
    await expect(t("review-case")).toHaveCount(2);
    await t("structure-home").click();
    await expect(t("review-picks")).toContainText("Init()");
    await t("review-picks").getByRole("button").filter({ hasText: "Init()" }).click();
    await t("structure-search").fill("Suite.RollsBack");
    await t("structure-type").click();
    await expect(t("review-definition")).toContainText("RollsBack()");
    await t("structure-review-toggle").click();
    await expect(t("structure-extras")).toBeChecked();
    await settings(page, { changed: true });
    await t("structure-scan").click();
    await t("structure-review-toggle").click();
    await expect(t("review-change")).toContainText("App.Init()");
    await t("review-change").click();
    await expect(t("review-case")).toHaveCount(2);
    expect(await editorCalls(page)).toEqual([]);
  });

  test("distinguishes removed baseline calls, confirms the exact selection and quotes only snapshot evidence", async ({ page }) => {
    const t = (id: string) => page.getByTestId(id);
    await expect(t("open-canvas-answer")).toHaveText("Review changes in Canvas");
    await t("open-canvas-answer").click();
    await expect(t("review-case")).toHaveCount(2);
    await t("review-site").filter({ hasText: "Entry.Awake" }).click();
    await expect(t("file-panel")).toContainText("App.Initialize();");
    await page.getByRole("button", { name: "Close file panel" }).click();
    await settings(page, { changed: true });
    await t("structure-scan").click();
    await expect(t("review-change")).toContainText("App.Init()");
    await expect(t("review-site").filter({ hasText: "Module.Stop" })).toBeDisabled();
    expect(await editorCalls(page)).toEqual([]);
    await t("review-run").click();
    await expect(t("review-confirmation")).toContainText("Example.Suite.First");
    await expect(t("open-full-canvas")).toBeDisabled();
    await t("review-cancel").click();
    expect((await editorCalls(page)).map((a: any) => a.cmd)).toEqual(["shell_permission_preflight"]);
    await t("review-run").click();
    await t("review-confirm").click();
    await expect(t("review-status")).toContainText("1 passed · 1 failed");
    await expect(t("review-failure")).toHaveText("Local assertion only");
    const calls = await editorCalls(page);
    expect(calls[2].args.permissionApproval).toMatchObject({ scope: "once", command: calls[1].args.command });
    expect(calls[2].args.names).toEqual(["Example.Suite.First", "Example.Suite.RollsBack"]);
    await t("quote-canvas-answer").click();
    await expect(t("composer-textarea")).toHaveValue(/\[Failed\] Example.Suite.RollsBack.*Suite.cs:22/);
    await expect(t("composer-textarea")).toHaveValue(/1 passed · 1 failed/);
    await expect(t("composer-textarea")).toHaveValue(/Module.Stop.*12 \(baseline\)/);
    await expect(t("composer-textarea")).not.toHaveValue(/Local assertion only/);
    await t("review-handoff-fix").click();
    await expect(t("composer-textarea")).toHaveValue(/1 passed · 1 failed[\s\S]*Please investigate and fix[\s\S]*Local assertion only/);
    expect(await editorCalls(page)).toHaveLength(calls.length);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });

  test("preserves results and baseline in the board, blocks incomplete counts and marks stale after a rescan", async ({ page }) => {
    const t = (id: string) => page.getByTestId(id);
    await t("open-canvas-answer").click();
    await t("structure-review-toggle").click();
    await expect(t("structure-graph")).toBeVisible();
    await t("structure-review-toggle").click();
    await t("open-full-canvas").click();
    await t("review-metric").selectOption("failures");
    await expect(t("review-value")).toHaveText("Awaiting tests");
    await t("review-check").click();
    const check = page.locator('[data-testid="compute-card"][data-kind="check"]');
    const verdict = check.getByTestId("compute-output");
    await expect(check).toContainText("Awaiting tests");
    await t("review-check").click();
    await expect(check).toHaveCount(1);
    const first = page.getByRole("checkbox", { name: "Example.Suite.First" });
    await first.uncheck();
    await t("review-run").click();
    await expect(t("review-confirmation")).not.toContainText("Example.Suite.First");
    await t("review-confirm").click();
    await expect(t("review-status")).toContainText("1 passed");
    await expect(t("review-status")).toContainText("1 method not run");
    await expect(t("review-value")).toHaveText("Awaiting tests");
    await first.check();
    await t("review-run").click();
    await t("review-confirm").click();
    await expect(t("review-value")).toHaveText("0");
    await expect(verdict).toHaveText("Pass");
    await settings(page, { changed: true });
    await t("structure-scan").click();
    await expect(t("review-status")).toContainText("Stale results");
    await expect(check).toContainText("Awaiting tests");
    await expect(t("review-value")).toHaveText("Awaiting tests");
    await t("review-run").click();
    await t("review-confirm").click();
    await expect(t("review-value")).toHaveText("1");
    await expect(verdict).toHaveText("Fail");
    await expect.poll(async () => {
      const node = (await readFixtureBoard(page, studio))?.board.nodes[0];
      return node?.kind === "structure" ? node.report?.cases["Example.Suite.RollsBack"]?.[0] : null;
    }).toBe("failed");
    expect(JSON.stringify(await readFixtureBoard(page, studio))).not.toContain("Local assertion only");
    await page.reload();
    await expect(t("review-value")).toHaveText("1");
    await expect(verdict).toHaveText("Fail");
    await expect(t("review-change")).toContainText("App.Init()");
    await expect(t("review-failure")).toHaveCount(0);
    expect(await structureScans(page)).toEqual([]);
    await t("review-rebase").click();
    await expect(t("review-change")).toHaveCount(0);
    await page.evaluate(() => { (window as any).scanStructure = () => { throw Error("CANVAS_STRUCTURE_NOT_FOUND"); }; });
    await t("structure-scan").click();
    await expect(t("structure-panel").getByRole("alert")).toContainText("Previous snapshot retained");
    await expect(check).toContainText("Awaiting tests");
  });

  test("denial, cancellation, and a partial report do not produce a verdict", async ({ page }) => {
    const t = (id: string) => page.getByTestId(id);
    await settings(page, { policy: "deny" });
    await t("open-canvas-answer").click();
    await t("review-run").click();
    await expect(t("review-tests")).toContainText("did not allow");
    expect(await editorCalls(page)).toHaveLength(1);
    await settings(page, { policy: "ask", wait: true });
    await t("review-run").click();
    await t("review-confirm").click();
    await t("review-stop").click();
    await expect(t("review-tests")).toContainText("canceled");
    const calls = await editorCalls(page);
    expect(calls.at(-1).cmd).toBe("cancel_unity_editor_operation");
    expect(calls.at(-1).args.operationId).toBe(calls.at(-2).args.operationId);
    await settings(page, { wait: false, incomplete: true });
    await t("review-run").click();
    await t("review-confirm").click();
    await expect(t("review-tests")).toContainText("No matching report");
    await expect(t("review-status")).toHaveCount(0);
    await expect(t("review-case").first()).toContainText("Not run");
  });

  test.describe("light, narrow preview", () => {
    test.use({ appearance: "light", viewport: { width: 854, height: 661 } });
    test("keeps test selection and confirmation inside the pane", async ({ page }) => {
      const t = (id: string) => page.getByTestId(id);
      await t("open-canvas-answer").click();
      await t("review-run").click();
      await expect(t("review-confirm")).toBeInViewport();
      const panel = t("structure-panel");
      for (const surface of [panel, panel.locator(".structure-body"), t("review-confirmation")])
        expect(await surface.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await t("review-cancel").click();
    });
  });
});


// Explicit opt-in to a disposable Unity/Tuanjie project prepared for batch execution.
// MAIN_MFRAMEWORK_ROOT remains a read-only scanner test.
test.describe("MFramework EditMode", () => {
  test.use({ appearance: "black", answerText: reviewAnswer("MFrameworkApp.Initialize") });
  test("reviews three related methods and runs only those names through the native Editor", async ({ page }) => {
    const copy = process.env.MAIN_MFRAMEWORK_EDITMODE_COPY;
    test.skip(!copy, "Requires an isolated MFramework project and the matching Editor.");
    test.setTimeout(320_000);
    const { invokeRuntimeToolBridge } = await import("./runtimeToolBridge");
    let runs = 0;
    await page.exposeFunction("scanStructure", (path: string) => invokeRuntimeToolBridge(copy!, "canvas_code_structure", { path }));
    await page.exposeFunction("passToEditor", async (cmd: string, args: any) => {
      expect(args.workspace).toBe(studio);
      expect(["shell_permission_preflight", "canvas_run_editmode"]).toContain(cmd);
      if (cmd === "canvas_run_editmode") {
        expect(args.names.map((n: string) => n.split(".").at(-1))).toEqual([
          "InitializeAndShutdownFollowRegistrationOrder", "SameInstanceRegisteredUnderTwoKeysInitializesOnce",
          "InitializationFailureRollsBackEarlierModules",
        ]);
        runs++;
      }
      return invokeRuntimeToolBridge(copy!, cmd, args);
    });
    const t = (id: string) => page.getByTestId(id);
    await t("open-canvas-answer").click();
    await expect(t("review-case")).toHaveCount(3);
    await expect(t("review-path")).toContainText("MGameEntry.Awake");
    await expect(t("review-path")).toContainText("IMFrameworkModule.Shutdown");
    await t("review-run").click();
    await expect(t("review-confirmation")).toContainText("MFrameworkCoreTests");
    expect(runs).toBe(0);
    await t("review-confirm").click();
    await expect(t("review-status")).toContainText("3 passed · 0 failed", { timeout: 305_000 });
    await t("open-full-canvas").click();
    await t("review-metric").selectOption("failures");
    await expect(t("review-value")).toHaveText("0");
    expect(runs).toBe(1);
  });
});

test.describe("Visualize native chart", () => {
  test.use({ userPrompt: "/visualize Compare latency", answerText: [
    "The new release cut the median latency.", "```json",
    JSON.stringify({ view:"chart", title:"Request latency", type:"bar", unit:"ms", labels:["Jan","Feb","Mar"],
      series:[{ name:"Median", values:[12,7,5] },{ name:"P95", values:[22,16,12] }] }), "```",
  ].join("\n") });
  test("selects data inline, quotes into a draft and persists the editable widget", async ({ page }, info) => {
    const inline = page.getByTestId("visualize-inline");
    const draft = page.getByTestId("composer-textarea");
    await expect(inline).toBeVisible();
    await expectCenteredInChat(inline);
    await draft.fill("Explain the improvement");
    await inline.getByRole("button", {name:"Line", exact:true}).click();
    await inline.getByRole("button", {name:"P95", exact:true}).click();
    await inline.getByRole("button", {name:/^Feb,/}).click();
    await inline.screenshot({ path:info.outputPath("chart.png") });
    await inline.getByTestId("visualize-quote").click();
    await expect(draft).toHaveValue(/Explain the improvement[\s\S]*Selected point[\s\S]*Feb\s+7/);
    await expect(draft).not.toHaveValue(/Jan|P95|Mar/);
    expect(await readFixtureBoard(page, studio)).toBeNull();
    await inline.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    await expect(view.getByTestId("visualize-chart")).toHaveAttribute("data-chart-type", "line");
    await view.getByTestId("open-full-canvas").click();
    const board = page.getByTestId("visualize-board");
    await expect(board.getByRole("button", {name:/^Feb,/})).toHaveAttribute("aria-pressed", "true");
    await board.getByRole("button", {name:/^Mar,/}).click();
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes[0]?.visualizeState?.chartIndex).toBe("2");
    await page.reload();
    await expect(board.getByRole("button", {name:/^Mar,/})).toHaveAttribute("aria-pressed", "true");
    const trigger = inline.getByTestId("open-canvas-answer");
    await trigger.click();
    await expect(view.getByTestId("visualize-chart")).toBeVisible();
    await expect(currentAnswerView(page)).toHaveText("Interactive preview");
    await view.getByRole("button", { name: /^Jan,/ }).click();
    await view.getByTestId("open-full-canvas").click();
    await expect(board.getByRole("button", { name: /^Mar,/ })).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("return-to-conversation").click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await view.getByTestId("open-full-canvas").click();
    await board.getByRole("button",{name:"Edit source"}).click();
    await expect(page.getByTestId("canvas-note-body-input")).toHaveValue(/present_canvas/);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  });
});

const visualHTML = [
  '<label>Items <input id="n" type="range" min="1" max="20" value="2"></label><output id="result"></output><b id="status"></b>',
  '<script>const n=document.getElementById("n");function show(){document.getElementById("status").textContent=n.value>2?"over":"ok";document.getElementById("result").textContent=(n.value*3)+" ms / "+[typeof fetch,typeof window.__TAURI_INTERNALS__,typeof parent,typeof localStorage,typeof postMessage].join(",")} n.addEventListener("input",show);show()</script>',
].join("\n");
test.describe("Visualize custom controls", () => {
  test.use({ userPrompt:"/可视化 试算", appearance: "light", answerText: ["## Frame budget","```html",visualHTML,"```"].join("\n") });
  test("uses isolated JS to update a control and saves values across reload", async ({ page }, info) => {
    const inline = page.getByTestId("visualize-inline");
    const frame = inline.frameLocator("iframe");
    await expect(inline.getByTestId("visualize-custom")).toHaveAttribute("data-ready", "true", {timeout:12000});
    await expect(inline.locator("iframe")).toHaveAttribute("sandbox","allow-scripts");
    expect(await inline.locator("iframe").evaluate(el => (el as HTMLIFrameElement).contentDocument)).toBeNull();
    await expect(frame.locator("#result")).toHaveText("6 ms / undefined,undefined,undefined,undefined,undefined");
    await frame.getByRole("slider").press("ArrowRight");
    await expect(frame.locator("#result")).toContainText("9 ms");
    await inline.screenshot({ path:info.outputPath("custom.png") });
    await inline.getByTestId("visualize-quote").click();
    const draft = page.getByTestId("composer-textarea");
    await expect(draft).toHaveValue(/n = "3"[\s\S]*9 ms[\s\S]*status = "over"/);
    await expect(draft).not.toHaveValue(/script|TAURI/);
    await inline.getByTestId("open-canvas-answer").click();
    const view = page.getByTestId("canvas-answer-view");
    await expect(view.frameLocator("iframe").locator("#result")).toContainText("9 ms");
    await view.getByTestId("open-full-canvas").click();
    const pinned = page.getByTestId("visualize-board").frameLocator("iframe");
    await expect(pinned.locator("#result")).toContainText("9 ms");
    await pinned.getByRole("slider").press("ArrowRight");
    await expect.poll(async () => (await readFixtureBoard(page,studio))?.board.nodes[0]?.visualizeState?.n).toBe("4");
    await page.reload();
    await expect(pinned.locator("#result")).toContainText("12 ms");
    await page.getByTestId("visualize-board").getByRole("button", { name:"Quote result" }).click();
    await expect(draft).toHaveValue(/12 ms/);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  });
});
test.describe("Visualize chosen by the model after analysis", () => {
  test.use({ userPrompt: "Review the settings panel and suggest a simpler workflow.", answerText: [
    "## Proposed settings", "Keep the format independent of the layout.", "```present_visual",
    '<label>Layout <select id="layout"><option value="notes">Notes</option><option value="photo">Photo</option></select></label>',
    '<fieldset><legend>Format</legend><label><input type="radio" name="size" id="square" value="Square" checked>Square</label>',
    '<label><input type="radio" name="size" id="wide" value="Wide">Wide</label></fieldset><output id="current">Square</output>',
    '<label id="caption" hidden>Caption <input id="text"></label>',
    '<script>const layout=document.getElementById("layout");layout.addEventListener("change",()=>{document.getElementById("caption").hidden=layout.value!=="photo"});',
    'document.querySelectorAll("input[name=size]").forEach(r=>r.addEventListener("change",()=>{document.getElementById("current").textContent=document.querySelector(\'input[name="size"]:checked\').value}))</script>',
    "```",
  ].join("\n") });
  test("shows a live inline preview without a slash command or a second model call", async ({ page }) => {
    const inline = page.getByTestId("visualize-inline");
    await expect(inline.getByTestId("visualize-custom")).toHaveAttribute("data-ready", "true", { timeout: 12000 });
    const preview = inline.frameLocator("iframe");
    await expect(preview.locator("#caption")).toBeHidden();
    await expect(preview.locator("#layout option")).toHaveCount(2);
    await preview.getByRole("radio", { name: "Wide" }).check();
    await expect(preview.locator("#current")).toHaveText("Wide");
    await preview.locator("#layout").selectOption("photo");
    await expect(preview.locator("#caption")).toBeVisible();
    await expect(preview.locator("#wide")).toBeChecked();
    await preview.locator("#layout").selectOption("notes");
    await expect(preview.locator("#caption")).toBeHidden();
    await expect(page.getByTestId("canvas-answer-view")).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  });
});

test.describe("Visualize ordinary HTML", () => {
  test.use({ answerText: ["```html",visualHTML,"```"].join("\n") });
  test("keeps an ordinary HTML example as text", async ({ page }) => {
    await expect(page.getByTestId("assistant-final").locator("code").filter({ hasText:"getElementById" }).first()).toBeVisible();
    await expect(page.getByTestId("visualize-custom")).toHaveCount(0);
  });
});

test.describe("Visualize grouped choices", () => {
  test.use({ answerText: [
    "```present_visual",
    '<div id="group"><button data-mode="Photo">Photo</button><button data-mode="Audio">Audio</button></div>',
    '<div id="preview"><span>Choose</span></div><div id="summary"></div>',
    '<script>document.getElementById("group").addEventListener("click",function(event){',
    'const btn=event.target.closest("button");this.querySelectorAll("button").forEach(b=>b.classList.remove("active"));',
    'btn.classList.add("active");document.getElementById("preview").querySelector("span").textContent=btn.dataset.mode;',
    'document.getElementById("summary").innerHTML="<strong>Mode</strong><br>"+btn.dataset.mode;})</script>',
    "```",
  ].join("\n") });
  test("delegated buttons switch local preview state and quote only text", async ({ page }) => {
    const inline = page.getByTestId("visualize-inline");
    await expect(inline.getByTestId("visualize-custom")).toHaveAttribute("data-ready", "true", { timeout: 12000 });
    const frame = inline.frameLocator("iframe");
    for (const name of ["Photo", "Audio"]) {
      await frame.getByRole("button", { name }).click();
      await expect(frame.locator("button.active")).toHaveText(name);
      await expect(frame.locator("#preview span")).toHaveText(name);
      await expect(frame.locator("#summary strong")).toHaveText("Mode");
    }
    await inline.getByTestId("visualize-quote").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/summary = "[^"]*Audio"/);
    await expect(page.getByTestId("composer-textarea")).not.toHaveValue(/<strong>|data-mode|@[0-9]/);
  });
});

for (const [kind, content] of [
  ["timeout", "<script>while(true){}</script>"],
  ["markup", '<img src="https://forbidden.invalid/demo" onerror="alert(1)">'],
  ["dynamic markup", `<div id="out"></div><script>document.getElementById("out").innerHTML='<img src="https://forbidden.invalid/demo">'</script>`],
  ["dynamic handler", `<div id="out"></div><script>document.getElementById("out").innerHTML='<b onclick="alert(1)">Click</b>'</script>`],
]) {
  test.describe("Visualize failure " + kind, () => {
    test.use({ answerText:["```present_visual","<div>Demo</div>",content,"```"].join("\n") });
    test("stops unsafe or stuck content and keeps source accessible", async ({page}) => {
      const requests: string[] = [];
      page.on("request", req => { if (req.url().includes("forbidden.invalid")) requests.push(req.url()); });
      const feedback = page.getByTestId("visualize-custom").getByRole("alert");
      await expect(feedback).toContainText(kind === "timeout" ? "Time limit" : "Cannot run", {timeout:12000});
      await feedback.getByText("View source").click();
      await expect(feedback.locator("pre")).toContainText(content);
      await page.getByTestId("composer-textarea").fill("Next task");
      expect(requests).toEqual([]);
    });
  });
}

test.describe("Visualize inline calculations", () => {
  test.use({ userPrompt:"/visualize Adjust the batch size", appearance:"black", viewport:{width:895,height:760}, answerText:[
    "```present_canvas", JSON.stringify({ view:"compute", title:"Frame budget", nodes:[
      {id:"n",kind:"parameter",title:"Enemies",min:1,max:20,step:1,value:5},
      {id:"c",kind:"constant",title:"Unit cost",value:3,unit:"ms"},
      {id:"t",kind:"calculate",title:"Total",op:"multiply",left:"n",right:"c",unit:"ms"},
      {id:"ok",kind:"check",title:"Within budget",input:"t",op:"lte",threshold:16},
    ] }), "```",
  ].join("\n") });
  test("does local math without a model request and transfers edited values to full canvas", async ({ page }) => {
    const inline = page.getByTestId("visualize-inline");
    const slider = inline.getByRole("slider",{name:"Enemies"});
    await expect(inline).toContainText("15 ms");
    await slider.press("ArrowRight");
    await expect(inline).toContainText("18 ms");
    await expect(inline).toContainText("Fail");
    await inline.getByTestId("visualize-quote").click();
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/18 ms/);
    await inline.getByRole("button",{name:"Reset preview"}).click();
    await expect(inline).toContainText("15 ms");
    await expect(page.getByTestId("composer-textarea")).toHaveValue(/18 ms/);
    await slider.press("ArrowLeft");
    await inline.getByTestId("open-canvas-answer").click();
    await page.getByTestId("open-full-canvas").click();
    await expect(page.locator('[data-kind="calculate"]').getByTestId("compute-output")).toHaveText("12 ms");
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  });
});

test.describe("Visualize incomplete model response", () => {
  test.use({ userPrompt:"/visualize Frame time", answerText: ["```present_visual","<div>Unfinished</div><script>while(true){}"].join("\n") });
  test("keeps truncated code visible and suggests a smaller native response", async ({page}) => {
    await expect(page.getByTestId("assistant-final").locator("code")).toContainText("Unfinished");
    await expect(page.getByTestId("visualize-incomplete")).toContainText("/visualize");
    await expect(page.getByTestId("visualize-inline")).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toHaveLength(0);
  });
});

test.describe("Canvas 3D", () => {
  test("builds offline, edits a live Sculta solid, saves, restores and exports GLB and STL", async ({ page }, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-empty-model").click();
    await expect(page.locator(".model-examples img")).toHaveCount(4, { timeout: 12000 });
    await page.screenshot({ path: info.outputPath("model-start.png") });
    await page.getByTestId("model-template-plate").click();
    const preview = page.getByTestId("model-preview");
    await expect(preview).toHaveAttribute("data-ready", "true", { timeout: 12000 });
    await expect(preview.getByTestId("model-size")).toHaveText("80 × 40 × 8 mm");
    await expect(preview.locator("canvas")).toBeVisible();
    await page.screenshot({ path: info.outputPath("model-plate.png") });
    const length = page.getByTestId("model-field-sizeX");
    await length.fill("104");
    await length.press("Enter");
    await expect(preview.getByTestId("model-size")).toHaveText("104 × 40 × 8 mm");
    await page.getByRole("button", {name: "Undo 3D edit"}).click();
    await expect(length).toHaveValue("80");
    await page.getByRole("button", {name: "Redo 3D edit"}).click();
    await expect(length).toHaveValue("104");
    await page.locator('[data-group="preview"]').getByRole("button", {name: "Preview and edit"}).click();
    const dialog = page.getByTestId("model-editor");
    await expect(dialog.locator("canvas")).toBeVisible();
    await dialog.getByRole("button", {name: "Top", exact: true}).click();
    await dialog.getByRole("button", {name: "Wire"}).click();
    await expect(dialog.getByRole("button", {name: "Wire"})).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", {name: "Wire"}).click();
    await dialog.getByTestId("model-field-sizeY").fill("52");
    await dialog.getByTestId("model-field-sizeY").press("Enter");
    await expect(dialog.getByTestId("model-size")).toHaveText("104 × 52 × 8 mm");
    await page.screenshot({ path: info.outputPath("model-editor.png") });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(preview).toHaveAttribute("data-ready", "true");
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board?.schemaVersion).toBe(5);
    await page.reload();
    await expect(preview.getByTestId("model-size")).toHaveText("104 × 52 × 8 mm", { timeout: 12000 });
    for (const format of ["glb", "stl"]) {
      await preview.getByLabel("Export format").selectOption(format);
      const download = page.waitForEvent("download");
      await preview.getByTestId("model-export").click();
      const file = await download;
      expect(file.suggestedFilename()).toMatch(new RegExp("\\." + format + "$"));
      const bytes = await (await import("node:fs/promises")).readFile(await file.path());
      if (format === "glb") expect(bytes.toString("ascii", 0, 4)).toBe("glTF");
      else expect(bytes.readUInt32LE(80) * 50 + 84).toBe(bytes.length);
    }
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });
});

const flangeRecipe = {
  view: "model3d", title: "Blue flange", nodes: [
    { id: "a", op: "cylinder", title: "Flange", params: { radius: 40, height: 8, segments: 64 } },
    { id: "b", op: "cylinder", title: "Bore", params: { radius: 10, height: 16 } },
    { id: "c", op: "cut", title: "Center bore", shape: "a", tool: "b" },
    { id: "d", op: "cylinder", title: "Bolt hole", params: { radius: 3, height: 14, segments: 24 } },
    { id: "e", op: "radial", title: "Bolt circle", shape: "d", count: 6, distance: 28 },
    { id: "f", op: "cut", title: "Drill", shape: "c", tool: "e" },
    { id: "g", op: "material", title: "Blue metal", shape: "f", metallic: 1, roughness: .3, color: "#2A6FDB" },
  ],
};

test.describe("Canvas 3D wiring", () => {
  async function wire(page: Page, source: Locator, target: Locator, port: string) {
    const out = await waitForStableBox(page, source.locator(".react-flow__handle.source"));
    const socket = await waitForStableBox(page, target.locator('[data-handleid="' + port + '"]'));
    await page.mouse.move(out.x + out.width / 2, out.y + out.height / 2);
    await page.mouse.down();
    await page.mouse.move(socket.x + socket.width / 2, socket.y + socket.height / 2, { steps: 22 });
    await page.mouse.up();
  }

  test("connects solids and numeric inputs by dragging, invalidates disconnected outputs, branches and changes a boolean", async ({ page }, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByTestId("model-add-box").click();
    const box = page.getByTestId("model-card-box");
    const view = page.getByTestId("model-card-preview").first();
    await expect(view.getByTestId("model-size")).toHaveText("64 × 40 × 24 mm", {timeout: 12000});
    await view.getByRole("button", { name: "Add next step" }).click();
    await page.getByTestId("model-add-cut").click();
    await page.getByTestId("model-extend").click();
    const cut = page.getByTestId("model-card-cut");
    await expect(cut).toBeVisible();
    await expect(view.getByTestId("model-export")).toBeEnabled();
    await cut.getByRole("button", { name: "Disconnect Tool" }).click();
    await expect(view.getByRole("alert")).toContainText("Connect Tool");
    await expect(view.getByTestId("model-export")).toBeDisabled();
    await wire(page, page.getByTestId("model-card-cylinder"), cut, "tool");
    await expect(view.getByTestId("model-export")).toBeEnabled();
    await cut.getByLabel("Boolean operation").selectOption("intersect");
    await expect(view.getByTestId("model-size")).toHaveText("14 × 14 × 24 mm");
    await page.getByTestId("canvas-new-compute").click();
    await page.getByTestId("add-parameter").click();
    const parameter = page.locator('[data-testid="compute-card"][data-kind="parameter"]');
    await page.getByRole("button", {name: "Fit canvas", exact: true}).click();
    await expect(parameter).toBeInViewport();
    await expect(box).toBeInViewport();
    await wire(page, parameter, box, "height");
    await expect(box.locator("output")).toContainText("50mm");
    await expect(view.getByTestId("model-size")).toHaveText("14 × 14 × 38.4 mm");
    await parameter.getByRole("slider").press("Home");
    await expect(view.getByTestId("model-export")).toBeDisabled();
    await expect(view.getByRole("alert")).toContainText("Height Z");
    await box.getByRole("button", { name: "Disconnect Height Z" }).click();
    await expect(view.getByTestId("model-size")).toHaveText("14 × 14 × 24 mm");
    await view.getByRole("button", { name: "Add next step" }).click();
    await page.getByTestId("model-add-material").click();
    await page.getByLabel("Keep preview and branch").check();
    await page.getByTestId("model-extend").click();
    await expect(page.getByTestId("model-preview")).toHaveCount(2);
    await expect(page.locator(".model-preview canvas")).toHaveCount(1);
    await page.getByRole("button", { name: "Fit canvas", exact: true }).click();
    await expect(view.getByRole("button", {name: "Activate 3D"})).toBeInViewport();
    await view.getByRole("button", {name: "Activate 3D"}).click();
    await expect(view.locator("canvas")).toBeVisible();
    await page.screenshot({path: info.outputPath("model-branch.png")});
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });

  test("generates editable nodes via MAIN streaming, repairs one rejected recipe and never executes model code", async ({page}, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.evaluate(recipe => {
      (window as any).canvasFixture.modelReplies = [JSON.stringify({ ...recipe, code: 'load("/tmp/unsafe")' }), JSON.stringify(recipe)];
    }, flangeRecipe);
    await page.getByTestId("canvas-new-model").click();
    await page.getByRole("button", {name: "Try an example"}).click();
    await page.getByTestId("model-generate").click();
    await expect(page.getByTestId("model-card-cylinder")).toHaveCount(3, {timeout: 12000});
    const preview = page.getByTestId("model-card-preview");
    await expect(preview.getByTestId("model-size")).toHaveText("80 × 80 × 8 mm", {timeout: 12000});
    await expect(page.locator(".model-card")).toHaveCount(8);
    const calls = await page.evaluate(() => (window as any).canvasFixture.streamCalls);
    expect(calls).toHaveLength(2);
    expect(calls[0].tools ?? []).toHaveLength(0);
    expect(JSON.stringify(calls[0])).not.toContain(studio);
    expect(JSON.stringify(calls[0])).not.toContain(reply);
    expect(JSON.stringify(calls[0])).toContain("flange");
    await page.screenshot({ path: info.outputPath("model-flange.png") });
    await page.getByTestId("model-card-radial").getByTestId("model-field-count").fill("8");
    await page.getByTestId("model-card-radial").getByTestId("model-field-count").press("Enter");
    await expect(preview.getByTestId("model-export")).toBeEnabled();
    await page.reload();
    await expect(page.getByTestId("model-field-count")).toHaveValue("8");
    await expect(page.getByTestId("model-card-material").getByLabel("Color", {exact:true})).toHaveValue("#2a6fdb");
  });

  test("handles manual sockets, narrow screens and a missing WebGL implementation", async ({ page }, info) => {
    await page.setViewportSize({width: 1090, height: 690});
    await page.evaluate(() => {
      const native = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type: string, ...args: any[]) {
        return type === "webgl2" ? null : native.call(this, type, ...args);
      } as typeof native;
    });
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByRole("button", {name: "Add nodes", exact: true}).click();
    await page.getByTestId("model-add-sphere").click();
    await expect(page.getByTestId("model-card-sphere")).toBeVisible();
    await expect(page.getByTestId("model-preview")).toHaveCount(0);
    await page.getByTestId("canvas-new-model").click();
    await page.getByRole("button", {name: "Add nodes", exact: true}).click();
    await page.getByTestId("model-add-preview").click();
    const view = page.getByTestId("model-card-preview");
    await view.getByLabel("Shape", {exact:true}).selectOption({ label: "Sphere" });
    await expect(view.getByRole("button", {name: "Static preview · Retry 3D"})).toBeVisible({timeout: 12000});
    await expect(view.getByTestId("model-export")).toBeEnabled();
    await page.screenshot({path: info.outputPath("model-fallback.png")});
  });
});

test.describe("Canvas 3D answer in chat", () => {
  test.use({ userPrompt: "/visualize A flange model", answerText: [
    "An editable model.", "```present_canvas", JSON.stringify(flangeRecipe), "```",
  ].join("\n") });
  test("opens the original read-only answer and persists an independently editable draft", async ({ page }) => {
    await page.getByRole("button", { name: "Preview 3D model" }).click();
    await expect(page.getByTestId("model-size")).toHaveText("80 × 80 × 8 mm", {timeout: 12000});
    await expect(page.getByTestId("model-card-preview")).toHaveCount(0);
    await page.getByTestId("open-full-canvas").click();
    await expect(page.getByTestId("model-card-preview")).toHaveCount(1);
    await expect(page.locator(".model-link")).toHaveCount(7);
    await page.getByTestId("model-field-distance").fill("30");
    await page.getByTestId("model-field-distance").press("Enter");
    await page.reload();
    await expect(page.getByTestId("model-field-distance")).toHaveValue("30");
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });
});

test.describe("Canvas 3D game assets", () => {
  test.use({ appearance: "light", viewport: { width: 1330, height: 830 } });
  test("exports a colored, meter-scale multi-part house for Unity from the same preview, with editable openings", async ({page}, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByTestId("model-template-cabin").click();
    await expect(page.getByTestId("model-size")).toHaveText("8360 × 6200 × 5749 mm", {timeout:12000});
    await page.getByTestId("model-dock-edit").click();
    const editor = page.getByTestId("model-editor");
    await expect(editor.getByTestId("model-size")).toHaveText("8360 × 6200 × 5749 mm");
    await expect(editor.getByLabel("Export format")).toHaveValue("unitypackage");
    await page.screenshot({path: info.outputPath("model-cabin-editor.png")});
    for (const format of ["unitypackage", "dae", "glb", "sculta"]) {
      await editor.getByLabel("Export format").selectOption(format);
      const pending = page.waitForEvent("download");
      await editor.getByTestId("model-export").click();
      const download = await pending;
      const path = info.outputPath("Cottage." + format);
      await download.saveAs(path);
      if (format === "dae") {
        const xml = await (await import("node:fs/promises")).readFile(path,"utf8");
        expect(xml).toContain('meter="1"');
        expect(xml).toContain("Y_UP");
        expect(xml).toContain('semantic="TEXCOORD"');
        expect(xml).toContain('name="Roof"');
        expect(xml).toContain('name="Frames"');
      }
    }
    const width = editor.getByTestId("model-field-buildingWidth");
    await width.fill("3200");
    await width.press("Enter");
    await expect(editor.getByRole("alert")).toContainText("Reduce door");
    await expect(editor.getByTestId("model-export")).toBeDisabled();
    await width.fill("8500");
    await width.press("Enter");
    await expect(editor.getByTestId("model-size")).toHaveText("9260 × 6200 × 5749 mm");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("model-size")).toHaveText("9260 × 6200 × 5749 mm");
    await page.screenshot({path: info.outputPath("model-cabin-board.png")});
    await page.reload();
    await expect(page.getByTestId("model-size")).toHaveText("9260 × 6200 × 5749 mm");
  });
});

test.describe("Canvas 3D image workflow", () => {
  test.use({ viewport: { width: 1380, height: 868 } });
  test("extrudes a local mask, reconnects its image by dragging, restores it and sends only opt-in references to AI", async ({ page }, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByRole("button", {name: "Image to 3D"}).click();
    const png = await page.evaluate(() => {
      const mask = document.createElement("canvas");
      mask.width = mask.height = 128;
      const ctx = mask.getContext("2d")!;
      ctx.fillStyle = "#1f384b";
      ctx.beginPath();
      for (let i = 0; i < 16; i++) {
        const r = i % 2 === 0 ? 60 : 40;
        ctx.lineTo(64 + r * Math.cos(i * Math.PI / 8), 64 + r * Math.sin(i * Math.PI / 8));
      }
      ctx.fill();
      ctx.clearRect(48, 48, 32, 32);
      return mask.toDataURL().split(",")[1];
    });
    await page.getByTestId("model-image-file").setInputFiles({
      name: "private-mask.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
    });
    await expect(page.getByTestId("model-trace-output").locator("img")).toBeVisible({timeout: 12000});
    await page.getByLabel("Mask", {exact:true}).selectOption({label:"Opaque"});
    await page.getByLabel("Threshold", {exact:true}).press("ArrowRight");
    await expect(page.getByTestId("model-trace-output").locator("img")).toBeVisible();
    await page.screenshot({path: info.outputPath("model-image-import.png")});
    await page.getByTestId("model-trace").click();
    const view = page.getByTestId("model-preview");
    const trace = page.getByTestId("model-card-trace");
    const asset = page.getByTestId("canvas-asset-card");
    await expect(view.getByTestId("model-size")).toHaveText("80 × 80 × 6 mm", {timeout:12000});
    await expect(trace.getByLabel("Mask", {exact:true})).toHaveValue("3");
    await expect(trace.getByTestId("model-field-threshold")).toHaveValue("129");
    await trace.getByTestId("model-field-thickness").fill("14");
    await trace.getByTestId("model-field-thickness").press("Enter");
    await expect(view.getByTestId("model-size")).toHaveText("80 × 80 × 14 mm");
    await trace.getByLabel("Image source").selectOption("");
    await expect(view.getByRole("alert")).toContainText("Connect an image");
    await expect(view.getByTestId("model-export")).toBeDisabled();
    const out = await waitForStableBox(page, asset.locator(".react-flow__handle.source"));
    const socket = await waitForStableBox(page, trace.locator('[data-handleid="image"]'));
    await page.mouse.move(out.x + out.width / 2, out.y + out.height / 2);
    await page.mouse.down();
    await page.mouse.move(socket.x + socket.width / 2, socket.y + socket.height / 2, { steps: 18 });
    await page.mouse.up();
    await expect(view.getByTestId("model-size")).toHaveText("80 × 80 × 14 mm");
    await page.screenshot({path: info.outputPath("model-image-board.png")});
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board?.edges?.length).toBe(2);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
    await page.reload();
    await expect(view.getByTestId("model-size")).toHaveText("80 × 80 × 14 mm", {timeout:12000});
    await asset.click({button: "right"});
    await page.getByRole("menuitem", {name: "Image to 3D"}).click();
    await page.getByRole("button", {name: "AI reference"}).click();
    await expect(page.getByTestId("model-description")).toBeVisible();
    await page.evaluate(() => {
      (window as any).canvasFixture.modelReplies = [JSON.stringify({ view: "model3d", title: "Gear", nodes: [
        {id:"wheel", op:"gear", teeth:8, bore:4, height:6},
      ]})];
    });
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
    await page.getByTestId("model-description").fill("Make a gear with eight teeth");
    await page.getByTestId("model-generate").click();
    await expect(page.getByTestId("model-card-gear")).toHaveCount(1);
    await expect(asset).toHaveCount(1);
    const calls = await page.evaluate(() => (window as any).canvasFixture.streamCalls);
    expect(calls).toHaveLength(1);
    expect(calls[0].tools ?? []).toHaveLength(0);
    expect(JSON.stringify(calls[0])).not.toContain(studio);
    expect(JSON.stringify(calls[0])).not.toContain("private-mask");
    const content = calls[0].messages.find((m: {role: string}) => m.role === "user").content;
    expect(content[0].text).toBe("Make a gear with eight teeth");
    expect(content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
  });
});

test.describe("Canvas 3D lathe", () => {
  test("builds a round prop from an upright silhouette and reuses the existing image without duplicating it", async ({ page }, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByRole("button", {name: "Image to 3D"}).click();
    const png = await page.evaluate(() => {
      const mask = document.createElement("canvas");
      mask.width = 112;
      mask.height = 140;
      const ctx = mask.getContext("2d")!;
      ctx.fillStyle = "#3c829d";
      for (let i = 0; i < 120; i++) {
        const r = i < 6 ? 23 : i < 28 ? 18 : i < 55 ? 18 + (i - 28) : i < 92 ? 45 : 45 - Math.floor((i - 92) / 2);
        ctx.fillRect(56 - r, i + 10, 2 * r, 1);
      }
      return mask.toDataURL().split(",")[1];
    });
    await page.getByTestId("model-image-file").setInputFiles({
      name: "vase.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
    });
    await page.getByRole("button", { name: /Lathe profile/ }).click();
    await expect(page.getByTestId("model-trace-output").locator("img")).toBeVisible({timeout: 12000});
    await page.screenshot({path: info.outputPath("model-lathe-import.png")});
    await page.getByTestId("model-trace").click();
    await expect(page.getByTestId("model-size")).toHaveText("112.5 × 112.5 × 150 mm", {timeout:12000});
    const field = page.getByTestId("model-field-profileHeight");
    await field.fill("200");
    await field.press("Enter");
    await expect(page.getByTestId("model-size")).toHaveText("150 × 150 × 200 mm");
    await page.screenshot({path: info.outputPath("model-lathe-board.png")});
    const source = page.getByTestId("canvas-asset-card");
    await source.click({button:"right"});
    await page.getByRole("menuitem", {name: "Image to 3D"}).click();
    await page.getByTestId("model-trace").click();
    await expect(page.getByTestId("model-card-trace")).toHaveCount(1);
    await expect(page.getByTestId("model-card-lathe")).toHaveCount(1);
    await expect(source).toHaveCount(1);
    await expect(page.locator(".model-link-image")).toHaveCount(2);
    await expect(page.getByTestId("model-size")).toHaveCount(2);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });
});

test.describe("Canvas 3D live editing", () => {
  test("updates a preview before releasing the slider, records one undo and recovers when the whole model is undone", async ({ page }) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByTestId("model-add-box").click();
    const preview = page.getByTestId("model-preview");
    const size = preview.getByTestId("model-size");
    const field = page.getByTestId("model-field-sizeX");
    await expect(size).toHaveText("64 × 40 × 24 mm", {timeout:12000});
    const slider = await waitForStableBox(page,page.locator('input[type=range][data-field=sizeX]'));
    const y = slider.y + slider.height / 2;
    await page.mouse.move(slider.x + slider.width * .41, y);
    await page.mouse.down();
    await page.mouse.move(slider.x + slider.width * .65, y, {steps:12});
    await expect.poll(async () => Number(await field.inputValue())).toBeGreaterThan(80);
    await expect(size).toHaveText((await field.inputValue()) + " × 40 × 24 mm");
    await page.mouse.move(slider.x + slider.width * .89, y, {steps:12});
    await page.mouse.up();
    const final = await field.inputValue();
    await expect(size).toHaveText(final + " × 40 × 24 mm");
    await page.getByRole("button", {name: "Undo 3D edit"}).click();
    await expect(size).toHaveText("64 × 40 × 24 mm");
    await page.getByTestId("model-dock-edit").click();
    const editor = page.getByTestId("model-editor");
    await editor.getByRole("button", {name: "Undo 3D edit"}).click();
    await expect(editor).toHaveCount(0);
    await expect(preview).toHaveCount(0);
    await page.getByRole("button", {name: "Redo 3D edit"}).click();
    await expect(size).toHaveText("64 × 40 × 24 mm");
    await expect(page.getByTestId("model-editor")).toHaveCount(0);
    await expect(preview.getByTestId("model-export")).toBeEnabled();
  });
});

test.describe("Canvas 3D text changes", () => {
  test("compares AI parameter edits before a single undoable commit and preserves all wires", async ({page}, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByTestId("model-template-cabin").click();
    await expect(page.getByTestId("model-size")).toHaveText("8360 × 6200 × 5749 mm", {timeout:12000});
    await page.getByTestId("model-dock-edit").click();
    const editor = page.getByTestId("model-editor");
    const output = editor.getByTestId("model-size");
    await editor.getByTestId("model-edit-text").click();
    await page.evaluate(() => {
      (window as any).canvasFixture.modelReplies = [JSON.stringify({changes:[
        {step:1,params:{buildingWidth:8000}},{step:3,color:"#ae3929"},
      ]})];
    });
    await editor.getByTestId("model-description").fill("Make it 8 m wide with a red roof");
    await editor.getByTestId("model-generate").click();
    await expect(editor.getByTestId("model-changes")).toContainText("#ae3929");
    await expect(output).toHaveText("8760 × 6200 × 5749 mm");
    await expect(editor.getByTestId("model-export")).toHaveCount(0);
    await expect(page.getByTestId("model-card-room").getByTestId("model-field-buildingWidth")).toHaveValue("7600");
    await editor.getByRole("button",{name:"Original",exact:true}).click();
    await expect(output).toHaveText("8360 × 6200 × 5749 mm");
    await editor.getByRole("button",{name:"Proposed",exact:true}).click();
    await expect(output).toHaveText("8760 × 6200 × 5749 mm");
    await page.screenshot({path:info.outputPath("model-AI-changes.png")});
    await editor.getByTestId("model-apply").click();
    await expect(editor.getByTestId("model-field-buildingWidth")).toHaveValue("8000");
    await expect(editor.getByLabel("Color",{exact:true}).last()).toHaveValue("#ae3929");
    await expect(editor.getByTestId("model-export")).toBeEnabled();
    await editor.getByRole("button",{name:"Undo 3D edit"}).click();
    await expect(editor.getByTestId("model-field-buildingWidth")).toHaveValue("7600");
    await expect(output).toHaveText("8360 × 6200 × 5749 mm");
    await expect(editor.getByLabel("Color",{exact:true}).last()).toHaveValue("#367882");
    await expect(page.locator(".model-link")).toHaveCount(3);
  });
});

test.describe("Canvas 3D multi-view", () => {
  test.use({ appearance: "light", viewport: { width: 1360, height: 890 } });
  test("projects five sample elevations, restores references and exports textured game files", async ({ page }, info) => {
    test.setTimeout(65_000);
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-new-model").click();
    await page.getByTestId("model-views-tab").click();
    const dialog = page.getByTestId("multi-view");
    await expect(dialog.getByTestId("mv-preview")).toBeDisabled();
    await dialog.getByTestId("mv-example").click();
    await expect(dialog.getByTestId("mv-preview")).toBeEnabled();
    await expect(dialog.locator(".mv-slots canvas")).toHaveCount(5);
    for (const view of ["front", "right", "back", "left", "overhead"]) {
      const data = await dialog.getByTestId("mv-slot-" + view).locator("canvas").evaluate(c => (c as HTMLCanvasElement).toDataURL());
      await (await import("node:fs/promises")).writeFile(info.outputPath(view + ".png"), Buffer.from(data.split(",")[1], "base64"));
    }
    await page.screenshot({ path: info.outputPath("align.png") });
    await dialog.getByTestId("mv-preview").click();
    await expect(dialog.getByTestId("mv-wallHeight")).toHaveValue("3200");
    await expect(dialog.getByTestId("mv-buildingDepth")).toHaveValue("5800");
    await dialog.getByTestId("mv-door").check();
    await expect(dialog.getByTestId("mv-entryCenter")).toHaveValue("30");
    await expect(dialog.getByTestId("model-size")).toHaveText("9360 × 6600 × 5030 mm", { timeout: 12000 });
    await expect(dialog.getByTestId("model-preview")).toHaveAttribute("data-renderer", "webgl");
    await page.screenshot({ path: info.outputPath("preview.png") });
    await dialog.getByTestId("mv-create").click();
    const view = page.getByTestId("model-preview");
    await expect(view.getByTestId("model-size")).toHaveText("9360 × 6600 × 5030 mm", { timeout: 12000 });
    await expect(page.getByTestId("canvas-asset-card")).toHaveCount(5);
    await expect(page.locator(".model-link-image")).toHaveCount(5);
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board?.edges?.length).toBe(7);
    const saved = (await readFixtureBoard(page, studio))!.board;
    expect(JSON.stringify(saved)).not.toMatch(/data:image|pixels|revision":\d+,.*photo/);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
    await expect(view).toHaveAttribute("data-ready", "true", {timeout: 12000});
    await page.screenshot({ path: info.outputPath("board.png") });
    await page.reload();
    await expect(view.getByTestId("model-size")).toHaveText("9360 × 6600 × 5030 mm", { timeout: 12000 });
    await page.getByTestId("model-dock-edit").click();
    const editor = page.getByTestId("model-editor");
    await expect(editor.getByTestId("model-size")).toHaveText("9360 × 6600 × 5030 mm", { timeout: 12000 });
    await expect(editor.getByLabel("Export format")).toHaveValue("unitypackage");
    await page.screenshot({path: info.outputPath("editor.png")});
    for (const format of ["unitypackage", "godot", "glb", "png"]) {
      await editor.getByLabel("Export format").selectOption(format);
      const pending = page.waitForEvent("download");
      await editor.getByTestId("model-export").click();
      const download = await pending;
      if (format === "godot") expect(download.suggestedFilename()).toMatch(/^Godot-.*\.glb$/);
      await download.saveAs(info.outputPath(format === "godot" ? "Godot-House.glb" : "House." + format));
    }
    await editor.getByRole("button", {name: "Back", exact: true}).click();
    await page.screenshot({path: info.outputPath("rear-inspection.png")});
    await editor.getByText("Realign images").click();
    await editor.getByTestId("view-corner-0").press("Shift+ArrowRight");
    await expect(editor.getByTestId("view-corner-0")).toHaveCSS("left", /[1-9]\d*.*px/);
    await expect(editor.getByTestId("model-export")).toBeEnabled();
    await editor.getByLabel("Front source").selectOption("");
    await expect(editor.getByRole("alert")).toContainText("Connect front");
    await expect(editor.getByTestId("model-export")).toBeDisabled();
    await editor.getByLabel("Front source").selectOption({label:"Cottage-front.png"});
    await expect(editor.getByTestId("model-export")).toBeEnabled({timeout:12000});
    await expect(editor.getByTestId("view-corner-0")).toHaveCSS("left", "0px");
    await editor.getByTestId("model-field-buildingWidth").fill("7200");
    await editor.getByTestId("model-field-buildingWidth").press("Enter");
    await expect(editor.getByTestId("model-size")).toHaveText("7960 × 6600 × 5030 mm");
  });

  test("uses local image files, perspective handles and just one side", async ({page}, info) => {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-empty-model").click();
    await page.getByTestId("model-views-tab").click();
    const dialog = page.getByTestId("multi-view");
    for (const slot of ["front", "back", "left"]) {
      await dialog.getByTestId("mv-slot-" + slot).click();
      await expect(dialog.getByTestId("mv-preview")).toBeDisabled();
      const png = await page.evaluate(view => {
        const c = document.createElement("canvas");
        c.width = view === "left" ? 540 : 760;
        c.height = 320;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = view === "front" ? "#cd654c" : view === "back" ? "#e8b259" : "#74a29e";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = "white";
        ctx.fillRect(40, 65, 120, 150);
        return c.toDataURL().split(",")[1];
      },slot);
      await dialog.getByTestId("mv-file").setInputFiles({ name: slot + ".png", mimeType:"image/png", buffer:Buffer.from(png, "base64") });
      await expect(dialog.getByTestId("mv-slot-" + slot).locator("canvas")).toBeVisible();
    }
    const corner = dialog.getByTestId("view-corner-1");
    const box = (await corner.boundingBox())!;
    await page.mouse.move(box.x+10,box.y+10);
    await page.mouse.down();
    await page.mouse.move(box.x-35,box.y+30,{steps:5});
    await page.mouse.up();
    await page.screenshot({path: info.outputPath("three-views.png")});
    await dialog.getByTestId("mv-preview").click();
    await expect(dialog.getByTestId("mv-wallHeight")).toHaveValue("3200");
    await expect(dialog.getByTestId("mv-buildingDepth")).not.toHaveValue("5400");
    await dialog.getByTestId("mv-buildingDepth").fill("5400");
    await dialog.getByTestId("mv-create").click();
    await expect(page.getByTestId("model-size")).toHaveText("8360 × 6200 × 5030 mm", {timeout:12000});
    await expect(page.locator(".model-link-image")).toHaveCount(3);
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board?.edges?.length).toBe(5);
    const house = (await readFixtureBoard(page, studio))!.board.nodes.find(n => n.kind === "model3d" && n.op === "elevations");
    expect(house?.kind === "model3d" && house.alignment!.left![2]).toBeLessThan(1);
    expect(await page.evaluate(() => (window as any).canvasFixture.streamCalls)).toEqual([]);
  });
});

test.describe("Local presentation features", () => {
  test.use({ userPrompt: "/visualize orbit", appearance: "black", answerText: [
    "```present_visual",
    '<style>@keyframes spin { to { transform:rotate(1turn) } } .planet { animation: spin 5s linear infinite }</style>',
    '<svg width="80" height="80" viewBox="0 0 80 80" xmlns="http://www.w3.org/2000/svg">',
    '<defs><radialGradient id="ocean"><stop offset="0%" stop-color="skyblue"/><stop offset="100%" stop-color="blue"/></radialGradient>',
    '<filter id="clouds"><feTurbulence type="fractalNoise" baseFrequency=".4" numOctaves="2"/></filter></defs>',
    '<circle class="planet" r="38" cx="40" cy="40" stroke-linecap="round" fill="url(#ocean)"/>',
    '<rect id="sky" width="80" height="80" filter="url(#clouds)"/></svg>',
    '<button id="toggle">Toggle</button><script>document.getElementById("toggle").addEventListener("click", () => {',
    'const sky=document.getElementById("sky"); sky.hidden=!sky.hidden; })</script>',
    "```",
  ].join("\n") });
  test("loads animated SVG with local paint servers and updates it from isolated JS", async ({page}) => {
    const card = page.getByTestId("visualize-custom");
    await expect(card).toHaveAttribute("data-ready", "true");
    const frame = card.frameLocator("iframe");
    await expect(frame.locator(".planet")).toHaveCSS("animation-name","spin");
    await expect(frame.locator(".planet")).toHaveCSS("fill", /#ocean/);
    await expect(frame.locator("#sky")).toHaveCSS("filter", /#clouds/);
    await frame.getByRole("button").click();
    await expect(frame.locator("#sky")).toBeHidden();
    await frame.getByRole("button").click();
    await expect(frame.locator("#sky")).toBeVisible();
    await expect(page.getByTestId("turn-outputs")).toHaveCount(0);
  });
});

test.describe("Canvas 2D studio", () => {
  async function openArt(page: Page) {
    await selectSurface(page, "MAIN Canvas");
    await page.getByTestId("canvas-empty-art").click();
    const dialog = page.getByTestId("art-studio");
    await expect(dialog).toBeVisible();
    const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
    return { dialog, click };
  }

  test("keeps source, edits, copies, filters, slices and removes managed images", async ({ page }) => {
    const { dialog, click } = await openArt(page);
    const rows = dialog.locator(".art-thumb-list button");
    await dialog.locator(".art-placeholder").getByText("New blank").click();
    await dialog.getByLabel("Image name").fill("Layer");
    await dialog.getByLabel("Image name").press("Enter");
    await dialog.getByTitle("Brush", { exact: true }).click();
    const paint = dialog.getByTestId("art-paint");
    await expect(paint).toBeVisible();
    await paint.click();
    await dialog.getByTitle("Undo").click();
    await dialog.getByTitle("Redo").click();
    await click("Done");
    await click("Add to board");
    await expect(rows).toHaveCount(1);
    await click("Pixel art");
    await click("128");
    await expect(dialog.locator(".art-reset")).toContainText("128 × 128");
    await click("Text");
    await expect(dialog.getByTestId("art-generate")).toHaveText("Generate image");
    await expect(dialog.getByLabel("Save to project")).toBeDisabled();
    await click("Close");
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await click("Cancel");
    await click("Edit");
    await expect(dialog.getByTestId("art-height")).toHaveValue("128");
    await click("Compare with original");
    await expect(dialog.locator(".art-compare")).toBeVisible();
    await click("Copy");
    await expect(rows).toHaveCount(2);
    await dialog.getByPlaceholder("Find images").fill("Layer 2");
    await expect(rows).toHaveCount(1);
    await click("64");
    await click("Update");
    await expect(rows).toContainText(["64 × 64"]);
    await click("Close");
    await expect(page.getByTestId("canvas-asset-card")).toHaveCount(2);
    await expect.poll(async () => (await readFixtureBoard(page, studio))?.board.nodes.length).toBe(2);
    await page.reload();
    if (!(await page.getByTestId("canvas-workspace").isVisible())) await selectSurface(page, "MAIN Canvas");
    const card = page.getByTestId("canvas-asset-card").filter({ hasText: "Layer 2" });
    await card.getByRole("button", { name: "2D studio" }).click();
    await expect(dialog.getByTestId("art-height")).toHaveValue("64");
    await expect(dialog.locator(".art-source-info")).toContainText("1024 × 1024");
    await dialog.getByText("Slice & preview").click();
    await dialog.getByLabel("Columns", {exact:true}).fill("2");
    await click("Play");
    await click("Pause");
    await click("Save all 2");
    await expect(rows).toHaveCount(4);
    await dialog.getByTitle("Remove image").click();
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await click("Remove");
    await expect(rows).toHaveCount(3);
    await dialog.locator(".art-placeholder").getByText("New blank").click();
    await click("Close");
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await click("Discard");
    await expect(dialog).toHaveCount(0);
  });

  test("issues a single local command, separates image reference and sampling, cancels cleanly", async ({ page }) => {
    await page.evaluate(() => {
      const w = window as any;
      const bridge = w.__TAURI_INTERNALS__;
      const original = bridge.invoke;
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 256;
      canvas.getContext("2d")!.fillRect(0, 0, 512, 256);
      w.artCalls = [];
      let cancel: (reason: Error) => void;
      bridge.invoke = (command: string, args: any) => {
        if (command === "list_local_image_models") return Promise.resolve([{ name: "offline", path: "/models/selected", complete: true }]);
        if (command === "generate_canvas_image") {
          w.artCalls.push(args.request);
          if (args.request.sourceDataUrl) return new Promise((_, reject) => { cancel = reject; });
          return Promise.resolve({ dataUrl: canvas.toDataURL(), width: 512, height: 256, steps: 9, seed: 0, model: "fixture" });
        }
        if (command === "cancel_canvas_image") {
          w.canceled = args.jobId;
          cancel(new Error("CANVAS_IMAGE_CANCELED"));
          return Promise.resolve(true);
        }
        return original(command, args);
      };
    });
    const { dialog, click } = await openArt(page);
    await dialog.getByTestId("art-generate").click();
    await expect(dialog.getByRole("alert")).toContainText("Select a local image model");
    await dialog.getByLabel("Local image model").selectOption("/models/selected");
    await dialog.getByTestId("art-prompt").fill("First rendering");
    await page.evaluate(() => {
      (window as any).canvasFixture.modelReplies = [JSON.stringify({ prompt: "Updated description" })];
    });
    await dialog.getByTestId("art-optimize").click();
    await click("Use suggestion");
    await dialog.getByLabel("W", { exact: true }).fill("512");
    await dialog.getByLabel("H", { exact: true }).fill("256");
    await dialog.getByText("Steps and seed").click();
    await dialog.getByPlaceholder("Random").fill("0");
    await click("Generate image");
    await expect(dialog.getByTestId("art-result")).toBeVisible();
    await click("Reuse settings");
    await expect(dialog.getByTestId("art-prompt")).toHaveValue("Updated description");
    await click("Undo rewrite");
    await expect(dialog.getByTestId("art-prompt")).toHaveValue("First rendering");
    await dialog.getByText("Steps and seed").click();
    await expect(dialog.getByPlaceholder("Random")).toHaveValue("0");
    await dialog.getByText("Steps and seed").click();
    await click("Image");
    await dialog.getByTestId("art-prompt").fill("Modify lighting");
    await dialog.getByRole("slider").fill("33");
    await click("Generate image");
    await click("Cancel generation");
    await expect(dialog.getByRole("alert")).toContainText("CANVAS_IMAGE_CANCELED");
    const { calls, cancel } = await page.evaluate(() => ({ calls: (window as any).artCalls, cancel: (window as any).canceled }));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ prompt: "Updated description", width: 512, height: 256, steps: null, seed: 0, modelPath: "/models/selected" });
    expect(calls[0].sourceDataUrl).toBeUndefined();
    expect(calls[1].strength).toBe(.33);
    expect(calls[1].sourceDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(cancel).toBe(calls[1].jobId);
    await expect(dialog.locator(".art-thumb-list button")).toHaveCount(1);
  });
});

test("Canvas chat tools preserve session choices, keep permissions visible and scope engine manuals to projects", async ({ page }) => {
  const more = page.getByTestId("canvas-chat-trigger");
  const search = page.getByTestId("composer-web-search-toggle");
  const subagents = page.getByTestId("composer-subagent-preference-toggle");
  const manual = page.getByTestId("composer-engine-api-trigger");
  const permissions = page.getByTestId("composer-auto-review-toggle");
  await expect(search).toBeVisible();
  await expect(manual).toBeVisible();
  const initialWeb = await search.getAttribute("aria-pressed");
  const initialDelegation = await subagents.getAttribute("aria-pressed");
  await selectSurface(page, "MAIN Canvas");
  await expect(permissions).toBeVisible();
  await expect(search).toBeHidden();
  await expect(manual).toBeHidden();
  await more.click();
  await expect(search).toBeVisible();
  await search.click();
  await expect(page.getByTestId("composer-web-search-panel")).toBeVisible();
  await expect(search).toHaveAttribute("aria-pressed", initialWeb!);
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await manual.click();
  await expect(page.getByTestId("composer-engine-api-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await subagents.click();
  const next = String(initialDelegation !== "true");
  await expect(subagents).toHaveAttribute("aria-pressed", next);
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(subagents).toBeHidden();
  await selectSurface(page, "MAIN");
  await expect(more).toHaveCount(0);
  await expect(subagents).toBeVisible();
  await expect(subagents).toHaveAttribute("aria-pressed", next);
  await expect(search).toHaveAttribute("aria-pressed", initialWeb!);
  await selectSurface(page, "MAIN Canvas");
  await page.getByTestId("workspace-sidebar").getByRole("button", { name: "Global chat", exact: true }).click();
  await more.click();
  await expect(manual).toHaveCount(0);
  await expect(permissions).toBeVisible();
});

test("Canvas artwork optimization previews only text from the current model and keeps manual control", async ({page}) => {
  await selectSurface(page, "MAIN Canvas");
  await page.getByTestId("canvas-empty-art").click();
  const studio = page.getByTestId("art-studio"), prompt = studio.getByTestId("art-prompt");
  const button = (name: string) => studio.getByRole("button", {name, exact:true});
  await prompt.fill("A stone guardian");
  await studio.getByLabel("Purpose").selectOption("boss");
  await studio.getByLabel("Anatomy and joints").fill("Two hinged wings");
  await expect(studio.locator(".art-output .art-key-select select")).toHaveValue("auto");
  await expect(studio.getByLabel("Trim transparent margins")).not.toBeChecked();
  await page.evaluate(() => {
    (window as any).canvasFixture.modelReplies = [JSON.stringify({ prompt: "A guardian with two jointed wings" }),"bad reply"];
  });
  await studio.getByTestId("art-optimize").click();
  const review = studio.getByTestId("art-review");
  await expect(review.getByLabel("Suggestion")).toHaveValue("A guardian with two jointed wings");
  await expect(prompt).toHaveValue("A stone guardian");
  await review.getByLabel("Suggestion").fill("Two wings on a stone guardian");
  await button("Use suggestion").click();
  await expect(prompt).toHaveValue("Two wings on a stone guardian");
  await button("Undo rewrite").click();
  await expect(prompt).toHaveValue("A stone guardian");
  await studio.getByTestId("art-optimize").click();
  await expect(review.getByRole("alert")).toContainText("original is intact");
  await button("Keep original").click();
  await expect(prompt).toHaveValue("A stone guardian");
  const requests = await page.evaluate(() => (window as any).canvasFixture.streamCalls);
  expect(requests).toHaveLength(2);
  expect(requests[0].model).toBe("canvas-fixture-model");
  expect(requests[0].tools || []).toHaveLength(0);
  expect(requests[0].messages).toHaveLength(2);
  expect(JSON.stringify(requests[0].messages)).toContain("Two hinged wings");
  expect(JSON.stringify(requests[0].messages)).not.toContain("image_url");
  await button("Damaged").click();
  await studio.getByLabel("Damaged area").fill("Right wing breaks at hinge");
  await studio.getByTestId("art-generate").click();
  await expect(studio.getByRole("alert")).toContainText("Image mode");
});

test("Canvas artwork masks split an imported transparent asset into aligned layers", async ({page}) => {
  await selectSurface(page, "MAIN Canvas");
  await page.getByTestId("canvas-empty-art").click();
  const studio = page.getByTestId("art-studio");
  const [data, damaged] = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    c.getContext("2d")!.fillRect(8,8,48,48);
    const base = c.toDataURL().split(",")[1];
    c.getContext("2d")!.clearRect(8,8,16,40);
    return [base, c.toDataURL().split(",")[1]];
  });
  await studio.getByTestId("art-file").setInputFiles({name: "Dented.png", mimeType: "image/png", buffer: Buffer.from(damaged,"base64")});
  await expect(studio.locator(".art-thumb-list button")).toHaveCount(1);
  await studio.getByTestId("art-file").setInputFiles({name: "Glyph.png", mimeType: "image/png", buffer: Buffer.from(data,"base64")});
  await studio.getByRole("button", {name:"Manual parts"}).click();
  const dialog = page.getByRole("dialog", {name:"Manual parts"});
  await dialog.getByLabel("Part name").fill("Wing");
  const svg = dialog.getByTestId("art-parts-mask");
  await expect(svg).toBeVisible();
  const box = (await svg.boundingBox())!;
  for(const [x,y] of [[.05,.1],[.5,.1],[.5,.9],[.05,.9]]) await svg.click({position:{x:box.width*x,y:box.height*y}});
  await dialog.getByRole("button", {name:"Part",exact:true}).click();
  await dialog.getByRole("button", {name:"Body",exact:true}).click();
  await expect(dialog.getByRole("button", {name:"Save 2 images"})).toBeEnabled();
  await dialog.getByLabel("Damage art from board").selectOption({label:"Dented"});
  await expect(dialog.getByRole("button", {name:"Damaged",exact:true})).toHaveAttribute("aria-pressed","true");
  await dialog.getByRole("button", {name:"Save 3 images"}).click();
  await expect(dialog).toHaveCount(0);
  const thumbs = studio.locator(".art-thumb-list button");
  await expect(thumbs).toHaveCount(5);
  await expect(thumbs.filter({hasText:"Wing"})).toHaveCount(2);
  await expect(thumbs.filter({hasText:"Wing-damaged"})).toContainText("64 × 64");
  await expect(thumbs.filter({hasText:"Body"})).toContainText("64 × 64");
});

test("Canvas artwork automatic parts uses the active vision model, keeps masks editable and saves optional repair", async ({page})=>{
  await selectSurface(page, "MAIN Canvas");
  await page.getByTestId("canvas-empty-art").click();
  const s = page.getByTestId("art-studio");
  await expect(s.getByTestId("art-auto-parts")).toHaveCount(0);
  const source = await page.evaluate(()=>{
    const w=window as any;
    const c=document.createElement("canvas");
    c.width=c.height=256;
    const ctx=c.getContext("2d")!;
    ctx.fillStyle="#687bbd"; ctx.fillRect(32,64,192,128);
    ctx.fillStyle="#1a4a6a"; ctx.fillRect(32,64,72,128);
    const data=c.toDataURL();
    w.canvasFixture.modelReplies=[JSON.stringify({body:"Panel with blue end cap",parts:[
      {name:"Cover",polygon:[[10,100],[420,100],[420,950],[10,950]],reveal:"Blue end cap"},
    ]})];
    const bridge=w.__TAURI_INTERNALS__, original=bridge.invoke;
    w.paint=[];
    bridge.invoke=(cmd:string,args:any)=>{
      if(cmd==="plugin:dialog|open")return Promise.resolve("/models/custom-image");
      if(cmd==="generate_canvas_image"){
        w.paint.push(args.request);
        return Promise.resolve({dataUrl:data,width:256,height:256,steps:6,seed:10,model:"fixture"});
      }
      return original(cmd,args);
    };
    return data.split(",")[1];
  });
  await s.getByTestId("art-file").setInputFiles({name:"Panel.png",mimeType:"image/png",buffer:Buffer.from(source,"base64")});
  await expect(s.getByTestId("art-auto-parts")).toBeDisabled();
  await s.getByRole("button",{name:"Text",exact:true}).click();
  await s.getByLabel("Choose weights folder").click();
  await s.getByRole("button",{name:"Edit",exact:true}).click();
  await s.getByTestId("art-auto-parts").click();
  const p=page.getByRole("dialog",{name:"Auto split & repair"});
  const press=(name:string)=>p.getByRole("button",{name,exact:true}).click();
  await expect(p.getByRole("button",{name:"Restored body"})).toHaveAttribute("aria-pressed","true");
  await press("Masks");
  await expect(p.getByLabel("Part name")).toHaveValue("Cover");
  await p.getByLabel("Part name").fill("Hatch");
  const svg=p.getByTestId("art-parts-mask");
  const point=svg.locator("circle").nth(1);
  const box=(await point.boundingBox())!;
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down(); await page.mouse.move(box.x+20,box.y+7); await page.mouse.up();
  await expect(p.getByRole("button",{name:"Restored body"})).toHaveCount(0);
  await press("Repair current masks");
  await expect(p.getByRole("button",{name:"Restored body"})).toHaveAttribute("aria-pressed","true");
  await press("Save 3 images");
  await expect(p).toHaveCount(0);
  const thumbs=s.locator(".art-thumb-list button");
  await expect(thumbs).toHaveCount(4);
  await expect(thumbs.filter({hasText:"Hatch"})).toHaveCount(1);
  const [calls,paint]=await page.evaluate(()=>[(window as any).canvasFixture.streamCalls,(window as any).paint]);
  expect(calls).toHaveLength(1);
  expect(calls[0].model).toBe("canvas-fixture-model");
  expect(calls[0].tools||[]).toHaveLength(0);
  expect(JSON.stringify(calls[0].messages)).toContain("data:image/png;base64,");
  expect(paint).toHaveLength(2);
  expect(paint[0].modelPath).toBe("/models/custom-image");
  expect(paint[0].sourceDataUrl).toMatch(/^data:image\/png;base64,/);
});
