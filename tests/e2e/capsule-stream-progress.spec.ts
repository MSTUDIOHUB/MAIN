import { expect, test, type Page } from "@playwright/test";

async function mountMinimalStreamHarness(page: Page) {
  await page.addInitScript(() => {
    localStorage.clear();
    const callbacks = new Map<number, (event: any) => void>();
    const listeners = new Map<number, { event: string; handler: number }>();
    let sequence = 0;
    const streams: Array<{ streamId: string; body: any }> = [];
    const emit = (event: string, payload: unknown) => {
      for (const [id, listener] of listeners) {
        if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload });
      }
    };
    const chunk = (stream: number, text: string) => emit("chat-stream-chunk", {
      stream_id: streams[stream].streamId,
      chunk: text,
    });
    (window as any).__STREAM_PROGRESS_IO__ = {
      streams,
      chunk,
      delta: (stream: number, delta: object) => {
        chunk(stream, `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      },
      finishText: (stream: number, content: string) => {
        chunk(stream, `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        emit("chat-stream-done", { stream_id: streams[stream].streamId, status: "ok" });
      },
      finishTool: (stream: number) => {
        chunk(stream, 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
        emit("chat-stream-done", { stream_id: streams[stream].streamId, status: "ok" });
      },
    };
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(callback: (event: any) => void) {
        const id = ++sequence;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke: async (command: string, args: any = {}) => {
        if (command === "plugin:event|listen") {
          const id = ++sequence;
          listeners.set(id, { event: args.event, handler: args.handler });
          return id;
        }
        if (command === "plugin:event|unlisten") { listeners.delete(args.eventId); return null; }
        if (command === "start_chat_stream") {
          streams.push({ streamId: args.streamId, body: JSON.parse(args.body) });
          return null;
        }
        if (command === "cancel_chat_stream") return null;
        if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
        if (command === "canonicalize_workspace_path" || command === "set_workspace_root") return args.path;
        if (command === "get_workspace_root") return "/tmp/e2e-stream-progress";
        if (command === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
        if (command === "main_update_status") return { status: "idle" };
        if (command === "save_project_session") return args.session;
        if (command === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
        if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index", "discover_personal_agent_skills", "list_directory", "glob_search", "list_canvas_boards"].includes(command)) return [];
        if (command === "get_project_skeleton") return ".\n- src/app.ts";
        if (command === "read_file_window" || command === "read_source_navigation") {
          const content = "export const ok = true;\n";
          const result = { path: args.path, content, contentVersion: "sha256-" + "a".repeat(64), startLine: 1, endLine: 1, totalLines: 1, totalChars: content.length, returnedChars: content.length, truncated: false, nextStartLine: null };
          return command === "read_source_navigation" ? { kind: "source", window: result } : result;
        }
        if (command === "proxy_request" || command === "proxy_request_detailed") {
          const body = JSON.stringify({ data: [{ id: "capsule-fixture", context_length: 32768, loaded: true }] });
          return command === "proxy_request_detailed" ? { status: 200, body } : body;
        }
        return null;
      },
    };
    (window as any).__REAL_OMLX_WORKSPACE__ = "/tmp/e2e-stream-progress";
  });
  await page.goto("/?e2eScenario=real-omlx-plan-flow&model=capsule-fixture");
  await expect(page.getByTestId("composer-textarea")).toBeVisible();
}

async function expectStreams(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => (window as any).__STREAM_PROGRESS_IO__.streams.length)).toBe(count);
}

test("Desktop Capsule shows active-no-progress on empty heartbeats and assembling-tool-call on streaming tool deltas", async ({ page }) => {
  await mountMinimalStreamHarness(page);
  const admitted = await page.evaluate(() => (window as any).__CODELY_E2E__.sendRealMessage(
    "检查 src/app.ts 的导出并说明。",
    { resolvedIntent: "analyze", skipIntentResolution: true, subagentPreferenceOverride: "forbidden" },
  ));
  expect(admitted).toBe(true);
  await expectStreams(page, 1);

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();

  // First chunk arrives, followed by a second empty/heartbeat chunk without decoded output.
  await page.evaluate(() => {
    const io = (window as any).__STREAM_PROGRESS_IO__;
    io.chunk(0, ": keepalive\n\n");
    io.chunk(0, ": keepalive\n\n");
  });
  await expect(capsule).toContainText(/传输活跃，暂未观察到新进展|Stream active, awaiting effective progress/);

  // Streaming tool_calls delta transitions directly into assembling tool call state.
  await page.evaluate(() => {
    const io = (window as any).__STREAM_PROGRESS_IO__;
    io.delta(0, {
      tool_calls: [{ index: 0, id: "call-read-1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"src/" } }],
    });
  });
  await expect(capsule).toContainText(/等待完整工具调用|Waiting for complete tool call/);

  // Finish tool call, let read_file complete, and conclude cleanly.
  await page.evaluate(() => {
    const io = (window as any).__STREAM_PROGRESS_IO__;
    io.delta(0, { tool_calls: [{ index: 0, function: { arguments: "app.ts\"}" } }] });
    io.finishTool(0);
  });
  await expectStreams(page, 2);
  await page.evaluate(() => {
    (window as any).__STREAM_PROGRESS_IO__.finishText(1, "已确认 `src/app.ts` 导出了 `ok`。");
  });
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
});
