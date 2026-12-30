import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

const scenePath = "Assets/Scenes/SampleScene.unity";
const executionReadPath = "Assets/Scenes/LightingScene.unity";
const privateOutput = "PRIVATE_STREAM_CONTENT_MUST_STAY_OUT_OF_ACTIVITY";
const privateReasoning = "PRIVATE_REASONING_MUST_STAY_OUT_OF_CHAT";
const visibleCommentary = "我会先核对场景，再安排验证步骤。\n\n接下来会确认场景配置与测试范围。";
const nextFinding = "场景输入来自 `InputController.cs:42`。";
const findingDetails = Array.from({ length: 12 }, (_, index) => `场景检查步骤 ${index + 1}。`).join("\n");
const findingTail = "最后核对测试记录。";
const sceneContent = `sceneName: SampleScene\ncomment: ${privateOutput}\n`;
const contentVersion = `sha256-${createHash("sha256").update(sceneContent).digest("hex")}`;

/** Seed a temporary workspace through the existing bridge and replace only
 * native I/O. The real Plan runner owns request, tool and pause transitions. */
async function mountPlanTransport(page: Page, fromComposer: boolean | "chat" | "workspace" = false) {
  await page.addInitScript(({ scenePath, executionReadPath, sceneContent, contentVersion }) => {
    localStorage.clear();
    const callbacks = new Map<number, (event: any) => void>();
    const listeners = new Map<number, { event: string; handler: number }>();
    let sequence = 0;
    let releaseRead: (() => void) | undefined;
    let finishOneShot: ((answer: string) => void) | undefined;
    const streams: Array<{ streamId: string; body: any }> = [];
    const oneShotRequests: unknown[] = [];
    const reads: string[] = [];
    const writes: string[] = [];
    const canceledStreams: string[] = [];
    const planDocuments = new Map<string, any>();
    const emit = (event: string, payload: unknown) => {
      for (const [id, listener] of listeners) {
        if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload });
      }
    };
    const chunk = (stream: number, text: string) => emit("chat-stream-chunk", {
      stream_id: streams[stream].streamId,
      chunk: text,
    });
    (window as any).__CAPSULE_PLAN_IO__ = {
      diagnosticRows: [],
      streams,
      reads,
      writes,
      canceledStreams,
      oneShotRequests,
      chunk,
      releaseRead: () => releaseRead?.(),
      finishOneShot: (answer: string) => finishOneShot?.(answer),
      delta: (stream: number, delta: object) => {
        chunk(stream, `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      },
      finishText: (stream: number, content: string) => {
        chunk(stream, `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        emit("chat-stream-done", { stream_id: streams[stream].streamId, status: "ok" });
      },
      fail: (stream: number, error = "error reading response body") => emit("chat-stream-done", {
        stream_id: streams[stream].streamId,
        status: "error",
        error,
      }),
      tool: (stream: number, name: string, args: object, index = 0) => {
        chunk(stream, `data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index, id: `fixture-call-${stream}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
            finish_reason: null,
          }],
        })}\n\n`);
      },
      finish: (stream: number) => {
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
        if (command === "append_debug_log" && ["store.runtime_v2_capsule_delivery",
          "store.runtime_v2_provider_context_audit_settled"].includes(args.source)) {
          (window as any).__CAPSULE_PLAN_IO__.diagnosticRows.push(JSON.parse(args.message));
        }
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
        if (command === "cancel_chat_stream") { canceledStreams.push(args.streamId); return null; }
        if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
        if (command === "canonicalize_workspace_path" || command === "set_workspace_root") return args.path;
        if (command === "get_workspace_root") return "/tmp/e2e-capsule-live-plan";
        if (command === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
        if (command === "main_update_status") return { status: "idle" };
        if (command === "save_project_session") return args.session;
        if (command === "save_plan_document") {
          const { owner, documentId, title, kind, markdown } = args.input;
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown));
          const contentHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
          const reference = { owner, documentId, title, kind, contentHash, revision: 1, path: `fixture-plans/${documentId}/rev-1.md` };
          planDocuments.set(documentId, { ...reference, markdown });
          return reference;
        }
        if (command === "read_plan_document") return planDocuments.get(args.reference.documentId);
        if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index", "discover_personal_agent_skills", "list_directory", "glob_search", "list_canvas_boards"].includes(command)) return [];
        if (command === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
        if (command === "get_project_skeleton") return `.\n- ${scenePath}\n- ${executionReadPath}`;
        if ((command === "read_file_window" || command === "read_source_navigation") &&
            [scenePath, executionReadPath].some(path => args.path.endsWith(path))) {
          reads.push(args.path);
          await new Promise<void>((resolve) => { releaseRead = resolve; });
          const result = { path: args.path, content: sceneContent, contentVersion, startLine: 1, endLine: 2, totalLines: 2, totalChars: sceneContent.length, returnedChars: sceneContent.length, truncated: false, nextStartLine: null };
          return command === "read_source_navigation" ? { kind: "source", window: result } : result;
        }
        if (command === "read_file" && args.path.endsWith(scenePath)) return writes.at(-1) ?? sceneContent;
        if (command === "check_source_syntax") return { applicable: false };
        if (command === "write_file" && args.path.endsWith(scenePath)) {
          if (args.expectedVersion !== contentVersion) throw new Error("WORKSPACE_WRITE_SOURCE_CHANGED");
          writes.push(args.content);
          return null;
        }
        if (["read_file", "read_file_window", "read_source_navigation"].includes(command)) throw new Error("ENOENT");
        if (command === "proxy_request" || command === "proxy_request_detailed") {
          let body: string;
          if (args.body) {
            const parsedBody = JSON.parse(args.body);
            if (parsedBody?.jsonrpc) {
              return command === "proxy_request_detailed" ? { status: 503, body: "" } : "";
            }
            oneShotRequests.push(parsedBody);
            const answer = await new Promise<string>((resolve) => { finishOneShot = resolve; });
            body = JSON.stringify({ choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }] });
          } else {
            body = JSON.stringify({ data: [{ id: "capsule-fixture", context_length: 32768, loaded: true }] });
          }
          return command === "proxy_request_detailed" ? { status: 200, body } : body;
        }
        return null;
      },
    };
    (window as any).__REAL_OMLX_WORKSPACE__ = "/tmp/e2e-capsule-live-plan";
  }, { scenePath, executionReadPath, sceneContent, contentVersion });
  await page.goto("/?e2eScenario=real-omlx-plan-flow&model=capsule-fixture");
  await expect(page.getByTestId("composer-textarea")).toBeVisible();
  if (fromComposer === "workspace") return;
  if (fromComposer === "chat") {
    await page.evaluate(() => (window as any).__CODELY_E2E__.prepareReadOnlyChat(false));
    return;
  }
  if (fromComposer) {
    const composer = page.getByTestId("composer-textarea");
    await composer.fill("/计划 为现有场景拟定测试计划。确认输入方式，安排可执行的 Play Mode 检查。");
    await composer.press("Enter");
    await expectStreams(page, 1);
    await page.evaluate(() => {
      const io = (window as any).__CAPSULE_PLAN_IO__;
      io.finishText(0, JSON.stringify({ title: "场景验证计划", semantic: {
        objective: "确认输入方式并为现有场景安排可执行的 Play Mode 检查。", workType: "plan", answerFormat: "plan",
        requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
      } }));
      io.streams.shift(); // Subsequent indexes refer to the admitted Plan requests.
    });
    return;
  }
  const admitted = await page.evaluate(() => (window as any).__CODELY_E2E__.sendRealMessage(
    "为现有场景拟定测试计划。读取 SampleScene 后请确认输入方式。",
    { resolvedIntent: "plan", skipIntentResolution: true, subagentPreferenceOverride: "forbidden" },
  ));
  expect(admitted).toBe(true);
}

async function expectStreams(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams.length)).toBe(count);
}

test("workspace retries after failed intake show one user message and one final per submission", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  const prompt = "请解释上次建议的适用范围。";
  const draft = "请保留这条未发送的草稿。";
  const finals = page.getByTestId("assistant-final");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!attempt) {
      await composer.fill(prompt);
      await composer.press("Enter");
    } else {
      await composer.fill(draft);
      await page.getByTestId("user-message-content").last().hover();
      await page.getByTestId("message-retry-button").last().click();
    }
    const request = attempt === 2 ? 3 : attempt;
    await expectStreams(page, request + 1);
    const body = await page.evaluate(index => (window as any).__CAPSULE_PLAN_IO__.streams[index].body, request);
    expect(JSON.stringify(body)).toContain(prompt);
    expect(JSON.stringify(body)).not.toContain(draft);
    await page.evaluate(index => {
      const io = (window as any).__CAPSULE_PLAN_IO__;
      if (index === 0) io.fail(index, "MODEL_NETWORK_TRANSIENT: connection refused PRIVATE_ENDPOINT");
      else if (index === 1) io.finishText(index, "{");
      else io.finishText(index, JSON.stringify({ title: "建议适用范围", semantic: {
        objective: "解释建议的适用范围", workType: "answer", answerFormat: "answer",
        requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
      } }));
    }, request);
    if (attempt === 1) {
      await expectStreams(page, 3);
      await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(2, "{"));
    }
    if (attempt === 2) {
      await expectStreams(page, 5);
      await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(4, "这条建议适用于共享服务的初始化流程。"));
    }
    await expect(finals).toHaveCount(attempt + 1);
    await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
    if (attempt) await expect(composer).toHaveValue(draft);
  }
  await expect(page.getByTestId("message-retry-button")).toHaveCount(2);
  await expect(finals.nth(0)).toContainText("无法连接模型服务");
  await expect(finals.nth(1)).toContainText("语义解析");
  await expect(finals.nth(2)).toContainText("共享服务的初始化流程");
  await expect(page.locator("body")).not.toContainText(/PRIVATE_ENDPOINT|所有权冲突|规划中/);
  await expect(page.getByTestId("user-message-content")).toHaveText([prompt, prompt, prompt]);
  await expect(page.getByTestId("turn-state-anchor").filter({ hasText: "错误" })).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads)).toEqual([]);
});

test("editing a stopped workspace response rechecks the edited instruction and ignores late output", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  const prompt = "简述框架初始化流程。";
  const revised = "只解释初始化顺序。";
  const draft = "下一步再检查依赖关系。";
  const answerRoute = (index: number) => page.evaluate(index => {
    (window as any).__CAPSULE_PLAN_IO__.finishText(index, JSON.stringify({ semantic: {
      objective: "解释初始化顺序", workType: "answer", answerFormat: "answer",
      requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
    } }));
  }, index);
  await composer.fill(prompt);
  await composer.press("Enter");
  await expectStreams(page, 1);
  await answerRoute(0);
  await expectStreams(page, 2);
  await page.getByTestId("composer-stop-button").click();
  await expect(page.getByTestId("message-edit-button")).toBeEnabled();
  await composer.fill(draft);
  await page.getByTestId("user-message-content").hover();
  await page.getByTestId("message-edit-button").click();
  const field = page.getByTestId("message-edit-textarea");
  await expect(field).toHaveValue(prompt);
  await field.fill(revised);
  await field.dispatchEvent("keydown", { key: "Enter", metaKey: true, isComposing: true });
  await expectStreams(page, 2);
  await field.press("Meta+Enter");
  await expectStreams(page, 3);
  const request = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[2].body);
  expect(JSON.stringify(request)).toContain(revised);
  expect(JSON.stringify(request)).not.toContain(prompt);
  await expect(page.getByTestId("user-message-content")).toHaveText([revised]);
  expect(JSON.stringify(request)).not.toContain(draft);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(1, "旧请求迟到内容"));
  await answerRoute(2);
  await expectStreams(page, 4);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(3, "先注册服务，再初始化依赖。"));
  await expect(page.getByTestId("assistant-final").last()).toContainText("先注册服务");
  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
  const execution = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[3].body);
  expect(JSON.stringify(execution)).not.toContain(prompt);
  await expect(page.getByTestId("user-message-content")).toHaveText([revised]);
  await expect(page.getByTestId("message-actions")).toHaveCount(0);
  await expect(page.getByTestId("turn-state-anchor").filter({ hasText: "已取消" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/旧请求迟到内容|所有权冲突/);
  await expect(composer).toHaveValue(draft);
});

test("stopped workspace intake can be retried once even on a double click", async ({ page }, testInfo) => {
  await mountPlanTransport(page, "workspace");
  const prompt = "梳理各模块的依赖关系，说明初始化顺序。";
  const composer = page.getByTestId("composer-textarea");
  await composer.fill(prompt);
  await composer.press("Enter");
  await expectStreams(page, 1);
  await expect(page.getByTestId("message-actions")).toHaveCount(0);
  await page.getByTestId("composer-stop-button").click();
  const row = page.getByTestId("interrupted-message");
  const retry = row.getByTestId("message-retry-button");
  await expect(retry).toBeEnabled();
  await page.setViewportSize({ width: 900, height: 720 });
  for (const theme of ["dark", "light", "black"]) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await row.getByTestId("user-message-content").hover();
    await expect(row.getByTestId("message-actions")).toHaveCSS("opacity", "1");
    await row.screenshot({ path: testInfo.outputPath(`interrupted-${theme}.png`), animations: "disabled" });
    await row.getByTestId("message-edit-button").click();
    await expect(row.getByTestId("message-edit-textarea")).toHaveValue(prompt);
    await row.screenshot({ path: testInfo.outputPath(`edit-${theme}.png`), animations: "disabled" });
    await row.getByRole("button", { name: "取消" }).click();
    await expect(row.getByTestId("user-message-content")).toHaveText(prompt);
  }
  await expectStreams(page, 1);
  await retry.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expectStreams(page, 2);
  await expect(retry).toBeDisabled();
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.finishText(0, "已取消的旧请求");
    io.finishText(1, "{");
  });
  await expectStreams(page, 3);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(2, "{"));
  await expect(page.getByTestId("message-retry-button")).toHaveCount(2);
  await expect(page.getByTestId("user-message-content")).toHaveText([prompt, prompt]);
  await expectStreams(page, 3);
  await expect(page.locator("body")).not.toContainText(/已取消的旧请求|所有权冲突|规划中/);
});

test("Plan Capsule keeps full model feedback across tool boundaries and M follows the latest entry", async ({ page }, testInfo) => {
  await mountPlanTransport(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const guidance = capsule.getByTestId("capsule-guidance-label");
  const activity = page.getByTestId("effective-progress-popover");
  const trigger = page.getByRole("button", { name: "查看模型反馈历史", exact: true });
  const history = activity.getByTestId("capsule-feedback-history");
  const rows = activity.getByTestId("capsule-feedback-row");

  await expectStreams(page, 1);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await expect(guidance).toContainText("等待模型响应");
  await expect(page.getByTestId("chat-area-live-model-progress")).toHaveCount(0);
  const liveOutput = page.getByTestId("assistant-live-output");
  await expect(liveOutput).toHaveCount(0);
  await expect(capsule).not.toContainText("整理成可审核的修复计划");
  await trigger.click();
  await expect(activity).toBeVisible();
  await expect(activity.getByRole("heading", { name: "模型反馈历史", exact: true })).toBeVisible();
  await expect(activity.getByTestId("capsule-feedback-empty")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(activity).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(activity).toBeVisible();
  await page.getByTestId("composer-textarea").click();
  await expect(activity).toBeHidden();

  // The transport receives bytes twice without any model output. Deliver the
  // semantic tool delta separately so the test can inspect each boundary.
  await page.evaluate(async () => {
    const fixture = (window as any).__CAPSULE_PLAN_IO__;
    fixture.chunk(0, ': heartbeat\n\n');
    fixture.chunk(0, 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await page.evaluate(() => {
    const fixture = (window as any).__CAPSULE_PLAN_IO__;
    fixture.chunk(0, 'data: {"prompt_progress":{"total":30000,"cache":10000,"processed":20000,"time_ms":900},"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');
  });
  await expect(guidance).toContainText("正在处理上下文");
  await expect(guidance).not.toContainText("20k / 30k tok");
  await page.getByRole("button", { name: "查看模型反馈历史" }).click();
  await expect(page.getByTestId("capsule-plan-activity-details")).toContainText("20k / 30k tok");
  await page.getByRole("button", { name: "关闭模型反馈历史" }).click();
  await expect(liveOutput).toHaveCount(0);
  await page.evaluate((reasoning) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(0, { reasoning_content: reasoning });
  }, privateReasoning);
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(liveOutput).toHaveCount(0);
  await page.evaluate((content) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(0, { content });
  }, visibleCommentary);
  await expect(liveOutput).toHaveCount(0);
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveText(visibleCommentary, { useInnerText: true });
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText(/正在结合上下文分析|正在分析|正在接收模型输出/);
  await expect(capsule).not.toContainText(privateReasoning);
  await page.evaluate((path) => {
    (window as any).__CAPSULE_PLAN_IO__.tool(0, "read_file", { path });
  }, scenePath);
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText(/正在结合上下文分析|正在分析|正在接收模型输出/);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finish(0));
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await expect(capsule).toHaveAttribute("data-activity-kind", "tool");
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveText(visibleCommentary, { useInnerText: true });
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText("SampleScene.unity");
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText("正在读取");

  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await expect(liveOutput).toHaveCount(0);
  await expect(page.getByTestId("assistant-update")).toHaveCount(0);
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveText(visibleCommentary, { useInnerText: true });
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText(/正在分析|正在结合上下文分析|等待模型响应/);
  const openingSplit = 8;
  await page.evaluate((content) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(1, { content });
  }, visibleCommentary.slice(0, openingSplit));
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(liveOutput).toHaveCount(0);
  await page.evaluate((content) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(1, { content });
  }, visibleCommentary.slice(openingSplit));
  await expect(liveOutput).toHaveCount(0);
  await page.evaluate((content) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(1, { content });
  }, `${nextFinding}\n${findingDetails}`);
  await expect(liveOutput).toHaveCount(0);
  const primaryFeedback = guidance.getByTestId("capsule-primary-feedback");
  await expect(primaryFeedback.locator("code")).toHaveText("InputController.cs:42");
  await expect(primaryFeedback).toHaveText(`${nextFinding.replaceAll("`", "")}\n${findingDetails}`, { useInnerText: true });
  await expect(primaryFeedback).toBeInViewport({ ratio: 1 });
  await expect(guidance.getByTestId("capsule-secondary-activity")).toBeInViewport({ ratio: 1 });
  await trigger.click();
  await expect(activity.getByRole("heading", { name: "模型反馈历史", exact: true })).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(visibleCommentary, { useInnerText: true });
  await expect(rows.nth(1)).toContainText("InputController.cs:42");
  await expect(rows.nth(1)).toHaveAttribute("data-streaming", "true");
  await expect(rows.nth(0).locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
  const atHistoryBottom = () => history.evaluate((list) => (
    list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop < 2
  ));
  await expect.poll(atHistoryBottom).toBe(true);
  await history.evaluate((list) => { list.scrollTop = 0; });
  await page.evaluate((content) => {
    (window as any).__CAPSULE_PLAN_IO__.delta(1, { content });
  }, `\n${findingTail}`);
  await expect(rows.nth(1)).toContainText(findingTail);
  await expect.poll(atHistoryBottom).toBe(true);
  await expect(activity).not.toContainText(privateOutput);
  await expect(activity).not.toContainText(privateReasoning);
  await expect(activity).not.toContainText("正在形成计划");
  await expect(activity).not.toContainText("最近里程碑");

  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(activity).toBeVisible();
    await activity.screenshot({ path: testInfo.outputPath(`model-feedback-history-${theme}.png`), animations: "disabled" });
    await capsule.screenshot({ path: testInfo.outputPath(`capsule-feedback-${theme}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 420, height: 720 });
  expect(await activity.evaluate(element => {
    const { left, right } = element.getBoundingClientRect();
    return left >= 0 && right <= window.innerWidth && element.scrollWidth <= element.clientWidth + 1;
  })).toBe(true);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 960 });

  await page.evaluate(() => {
    const fixture = (window as any).__CAPSULE_PLAN_IO__;
    fixture.tool(1, "ask_plan_questions", {
      title: "确认场景测试方式",
      questions: [{
        id: "input",
        prompt: "测试时使用键盘还是手柄？",
        selectionMode: "single",
        options: [{ id: "keyboard", label: "键盘" }, { id: "gamepad", label: "手柄" }],
        required: true,
      }],
    });
    fixture.finish(1);
  });
  await expect(capsule.getByTestId("structured-user-questionnaire")).toBeVisible();
  await expect(page.getByTestId("assistant-update")).toHaveCount(0);
  await expect(capsule).toHaveAttribute("data-activity-kind", "action");
  await expect(capsule.getByTestId("capsule-status-label")).toContainText("等待选择");
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveCount(0);
  await expect(capsule).not.toContainText(privateOutput);
  await trigger.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(visibleCommentary, { useInnerText: true });
  await expect(rows.nth(1)).toContainText("InputController.cs:42");
  await expect(rows.nth(1)).toContainText(findingTail);
  await expect(rows.nth(1)).not.toHaveAttribute("data-streaming", "true");
  await expect(activity).not.toContainText("ask_plan_questions");
  const runId = await capsule.getAttribute("data-run-id");
  await page.keyboard.press("Escape");
  const form = capsule.getByTestId("structured-user-questionnaire");
  await form.getByRole("radio", { name: "键盘", exact: true }).check();
  await form.getByRole("button", { name: "确认并继续", exact: true }).click();
  await expect(page.getByText("确认场景测试方式\n\n确认场景测试方式")).toHaveCount(0);
  await expectStreams(page, 3);
  await expect(capsule).toHaveAttribute("data-run-id", runId!);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  const confirmed = page.getByTestId("user-question-answer-history");
  await expect(confirmed).toContainText("测试时使用键盘还是手柄？");
  await expect(confirmed).toContainText("键盘");
  await expect(guidance.getByTestId("capsule-primary-feedback")).toContainText("InputController.cs:42");
  await expect(guidance.getByTestId("capsule-secondary-activity")).toContainText(/正在分析|正在结合上下文分析|等待模型响应/);
  await trigger.click();
  await expect(rows).toHaveCount(2);
  await expect(activity).not.toContainText("测试时使用键盘还是手柄？");

  await page.keyboard.press("Escape");
  await page.getByTestId("composer-stop-button").click();
  await expect(capsule).toBeHidden();
  const chat = page.getByTestId("chat-scroll-container");
  const archive = chat.getByTestId("turn-activity-archive");
  const archiveToggle = archive.getByTestId("turn-process-archive-toggle");
  await expect(archiveToggle).toHaveAttribute("aria-expanded", "false");
  await expect(chat).not.toContainText(findingTail);
  await archiveToggle.click();
  const messages = archive.locator('[data-testid="turn-archive-step"][data-kind="message"]');
  await expect(messages.first()).toBeVisible();
  for (const message of await messages.all()) {
    await message.getByTestId("turn-archive-step-toggle").click();
  }
  await expect(archive).toContainText(visibleCommentary, { useInnerText: true });
  await expect(archive).toContainText(findingTail);
});

test("Plan from the composer reuses a confirmed answer and sends feedback into a revision", async ({ page }) => {
  await mountPlanTransport(page, true);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const form = page.getByTestId("structured-user-questionnaire");
  const history = page.getByTestId("user-question-answer-card");
  const question = { id: "input", prompt: "测试时使用键盘还是手柄？", selectionMode: "single", required: true,
    options: [{ id: "keyboard", label: "键盘" }, { id: "gamepad", label: "手柄" }] };
  await expectStreams(page, 1);
  await page.evaluate(spec => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(0, "ask_plan_questions", { title: "确认场景测试方式", questions: [spec] });
    io.finish(0);
  }, question);
  await expect(form).toBeVisible();
  const runId = await capsule.getAttribute("data-run-id");
  await form.getByRole("radio", { name: "键盘", exact: true }).check();
  await form.getByRole("button", { name: "确认并继续", exact: true }).click();
  await expectStreams(page, 2);

  await page.evaluate(spec => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "ask_plan_questions", { title: "再次确认测试方式", questions: [{ ...spec, id: "input-again" }] });
    io.finish(1);
  }, question);
  await expectStreams(page, 3);
  await expect(form).toHaveCount(0);
  await expect(capsule).toHaveAttribute("data-run-id", runId!);
  await expect(history).toHaveCount(1);
  await expect(history).toContainText("键盘");

  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    ["Assets/Tests/**/*.cs", "Assets/**/*.asmdef", "Packages/manifest.json"].forEach((pattern, index) =>
      io.tool(2, "glob_search", { pattern }, index));
    io.finish(2);
  });
  await expectStreams(page, 4);
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(3, "read_file", { path });
    io.finish(3);
  }, scenePath);
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 5);

  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const receipt = io.streams[4].body.messages.find((message: any) => message.tool_call_id === "fixture-call-3-0");
    const evidenceId = /^\[(E\d+)\]/.exec(receipt?.content || "")?.[1];
    if (!evidenceId) throw new Error("Expected the scene read receipt on the next model request");
    io.tool(4, "submit_runtime_v2_work_plan", {
      planMarkdown: "# 场景验证计划\n\n保留现有场景，补充键盘输入的 Play Mode 测试。",
      changes: [{ operation: "create", targets: ["Assets/Tests/KeyboardSceneTest.cs"],
        change: `补充测试，确认 ${path} 正确响应键盘输入。`, basis: [evidenceId] }],
      validations: [{ kind: "finite_command", command: "Unity -batchmode -projectPath . -runTests -testPlatform PlayMode -testResults playmode.xml",
        expectedOutcome: "场景响应键盘输入的 Play Mode 测试通过。" }],
    });
    io.finish(4);
  }, scenePath);
  await expect(page.getByRole("button", { name: "审阅计划", exact: true }).first()).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(history).toHaveCount(1);
  const events = await page.evaluate(() => (window as any).__CODELY_E2E__.readOnlySnapshot().aggregate.events);
  const searches = new Set(events.filter((event: any) => event.type === "command.scheduled" && event.command.payload.toolName === "glob_search")
    .map((event: any) => event.command.idempotencyKey));
  expect(events.filter((event: any) => event.type === "tool.completed" && searches.has(event.idempotencyKey) && event.status === "succeeded")).toHaveLength(3);
  expect(events.filter((event: any) => event.type === "run.paused" && event.blocker.questionnaire)).toHaveLength(1);
  expect(events.filter((event: any) => event.type === "work_plan.sealed")).toHaveLength(1);
  expect(events.filter((event: any) => event.type === "work_plan.approved")).toHaveLength(0);

  const review = page.getByTestId("plan-review-capsule");
  const priorTurnId = await review.getAttribute("data-turn-id");
  const priorRequestId = await review.getAttribute("data-request-id");
  await expect(page.getByRole("button", { name: "审阅计划", exact: true })).toHaveCount(1);
  await review.getByTestId("plan-review-capsule-approve").click();
  const dialog = page.getByTestId("plan-approval-dialog");
  await expect(dialog).toHaveAttribute("data-request-id", priorRequestId!);
  await expect(dialog).toContainText("场景验证计划");
  await dialog.getByRole("button", { name: "稍后审阅" }).click();

  // An admission failure must leave the exact review and draft available.
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { acceptWorkspaceInstruction } = useAppStore.getState();
    useAppStore.setState({ acceptWorkspaceInstruction: async () => {
      useAppStore.setState({ acceptWorkspaceInstruction });
      return { accepted: false, reason: "persistence_failed", retryable: true };
    } });
  });
  await review.getByTestId("plan-adjust-open").click();
  const feedback = "保留键盘测试，再补充一次场景重新加载的检查。";
  await review.getByTestId("plan-adjust-input").fill(feedback);
  await review.getByTestId("plan-adjust-submit").click();
  await expect(review.getByRole("alert")).toContainText("意见未提交");
  await expect(review.getByTestId("plan-adjust-input")).toHaveValue(feedback);
  await expect(review).toHaveAttribute("data-request-id", priorRequestId!);

  await review.getByTestId("plan-adjust-submit").click();
  await expect(review).toHaveCount(0);
  await expect.poll(() => page.evaluate(async ({ priorTurnId, feedback }) => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    const prior = state.conversationTurns.find(turn => turn.id === priorTurnId);
    const revisions = state.conversationTurns.filter(turn => turn.userPrompt === feedback);
    return {
      priorResult: prior?.runtimeOutcome?.resultKind,
      retainedPlan: Boolean(prior?.planDocument),
      revisions: revisions.map(turn => ({
        parent: turn.parentPlanTurnId, source: turn.workspaceInstructionSource, intent: turn.intent,
        started: state.runtimeEvents.some(event => event.type === "run.started" && event.turnId === turn.id),
      })),
      approved: state.isPlanApproved,
    };
  }, { priorTurnId, feedback })).toEqual({
    priorResult: "canceled", retainedPlan: true,
    revisions: [{ parent: priorTurnId, source: "plan_adjustment", intent: "plan", started: true }], approved: false,
  });
});

test("a silent tool decision replaces stale Capsule text and preserves the public feedback history", async ({ page }) => {
  await mountPlanTransport(page);
  await expectStreams(page, 1);
  await page.evaluate(({ path, commentary }) => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.delta(0, { content: commentary });
    io.tool(0, "read_file", { path });
    io.finish(0);
  }, { path: scenePath, commentary: visibleCommentary });
  await expect(page.getByTestId("capsule-primary-feedback")).toHaveText(visibleCommentary, { useInnerText: true });
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "read_file", { path });
    io.finish(1);
  }, executionReadPath);
  await expect(page.getByTestId("capsule-primary-status")).toContainText("LightingScene.unity");
  await expect(page.getByTestId("capsule-primary-feedback")).toHaveCount(0);
  await page.getByRole("button", { name: "查看模型反馈历史", exact: true }).click();
  await expect(page.getByTestId("capsule-feedback-row")).toContainText("我会先核对场景");
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.diagnosticRows
    .some((row: any) => row.historyOpen && row.historyOnly === 1 && row.retained === 1 && !row.primary))).toBe(true);
  const diagnostics = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.diagnosticRows);
  expect(diagnostics.some((row: any) => row.outcome === "returned" && row.laneWaitMs >= 0 &&
    row.firstToolMs >= 0 && row.firstTextMs >= 0 && row.firstModelMs >= 0)).toBe(true);
  expect(JSON.stringify(diagnostics)).not.toContain(visibleCommentary.slice(0, 6));
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 3);
  await expect(page.getByTestId("capsule-primary-feedback")).toHaveCount(0);
});

test("approved Plan Capsule shows current activity and keeps planning feedback in history", async ({ page }) => {
  await mountPlanTransport(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const guidance = capsule.getByTestId("capsule-guidance-label");
  const activity = page.getByTestId("effective-progress-popover");

  await expectStreams(page, 1);
  await page.evaluate(({ path, commentary }) => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.delta(0, { content: commentary });
    io.tool(0, "read_file", { path });
    io.finish(0);
  }, { path: scenePath, commentary: visibleCommentary });
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveText(visibleCommentary, { useInnerText: true });
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);

  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const receipt = io.streams[1].body.messages.find((message: any) => message.tool_call_id === "fixture-call-0-0");
    const evidenceId = /^\[(E\d+)\]/.exec(receipt?.content || "")?.[1];
    if (!evidenceId) throw new Error("Expected the scene read receipt on the next model request");
    io.tool(1, "submit_runtime_v2_work_plan", {
      planMarkdown: "# 场景验证计划\n\n保留现有场景，补充键盘输入的 Play Mode 测试。",
      changes: [{ operation: "create", targets: ["Assets/Tests/KeyboardSceneTest.cs"],
        change: `补充测试，确认 ${path} 正确响应键盘输入。`, basis: [evidenceId] }],
      validations: [{ kind: "finite_command", command: "Unity -batchmode -projectPath . -runTests -testPlatform PlayMode -testResults playmode.xml",
        expectedOutcome: "场景响应键盘输入的 Play Mode 测试通过。" }],
    });
    io.finish(1);
  }, scenePath);
  await page.getByTestId("plan-review-capsule-approve").click();
  await page.getByTestId("plan-approve-button").click();
  await expectStreams(page, 3);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await expect(guidance.getByTestId("capsule-primary-status")).toHaveText("等待模型响应");
  await expect(capsule).toHaveAttribute("data-capsule-status", "executing");

  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(2, "read_file", { path });
    io.finish(2);
  }, executionReadPath);
  await expect(capsule).toHaveAttribute("data-activity-kind", "tool");
  const currentActivity = guidance.getByTestId("capsule-primary-status");
  await expect(currentActivity).toContainText("正在读取");
  await expect(currentActivity).toContainText("LightingScene.unity");
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveCount(0);

  await page.getByRole("button", { name: "查看模型反馈历史", exact: true }).click();
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(currentActivity).toContainText("LightingScene.unity");
    await expect(activity.getByTestId("capsule-feedback-row")).toContainText(visibleCommentary, { useInnerText: true });
  }
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-stop-button").click();
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expect(capsule).toBeHidden();
});

test("Canceled Plan callbacks cannot update a new chat and streamed chat conclusions stay in ChatArea", async ({ page }) => {
  await mountPlanTransport(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  await expectStreams(page, 1);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  const planSession = await capsule.getAttribute("data-session-key");
  await page.getByTestId("composer-stop-button").click();
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.canceledStreams.length)).toBeGreaterThan(0);
  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot().runtimeV2?.terminal))
    .toMatchObject({ exactlyOnce: true, turnResultKind: "canceled" });

  await page.evaluate(() => {
    const bridge = (window as any).__CODELY_E2E__;
    bridge.prepareReadOnlyChat(false);
    if (!bridge.sendReadOnlyMessage("回复一条简短的测试消息。")) throw new Error("Chat was not admitted");
  });
  await expectStreams(page, 2);
  await expect(capsule).not.toHaveAttribute("data-session-key", planSession!);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await page.evaluate(async (marker) => {
    const fixture = (window as any).__CAPSULE_PLAN_IO__;
    const delta = (data: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: data, finish_reason: null }] })}\n\n`;
    fixture.chunk(0, delta({ content: marker }));
    fixture.tool(0, "ask_plan_questions", { title: "已取消的提问", questions: [
      { id: "late", prompt: "是否继续？", selectionMode: "text", required: true, options: [] },
    ] });
    fixture.finish(0);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, privateOutput);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await expect(capsule).not.toContainText(privateOutput);
  await expect(page.getByTestId("structured-user-questionnaire")).toHaveCount(0);

  await page.evaluate((marker) => {
    (window as any).__CAPSULE_PLAN_IO__.chunk(1, `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { reasoning_content: marker }, finish_reason: null }],
    })}\n\n`);
  }, privateOutput);
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(capsule).not.toContainText(privateOutput);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.fail(1));
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.oneShotRequests.length)).toBe(1);
  await expect(capsule).toHaveAttribute("data-activity-kind", "waiting");
  await expect(capsule.getByTestId("capsule-guidance-label")).toContainText("等待模型响应");
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishOneShot("测试消息已收到。"));
  await expect(page.getByTestId("chat-scroll-container")).toContainText("测试消息已收到。");
  await expect(capsule).toBeHidden();

  await page.evaluate(() => {
    if (!(window as any).__CODELY_E2E__.sendReadOnlyMessage("请再回复一句。")) throw new Error("Chat was not admitted");
  });
  await expectStreams(page, 3);
  const finalOpening = "这是直接给用户的结论。";
  const finalTail = "场景验证结果已记录。";
  await page.evaluate((content) => (window as any).__CAPSULE_PLAN_IO__.delta(2, { content }), finalOpening);
  const chat = page.getByTestId("chat-scroll-container");
  await expect(chat.getByTestId("assistant-live-output")).toContainText(finalOpening);
  const liveReply = chat.getByTestId("assistant-live-output").locator(".chat-agent-content");
  const column = await chat.locator(".main-conversation-body").boundingBox();
  await expect(liveReply).toBeVisible();
  expect(await liveReply.boundingBox()).toMatchObject({ x: column!.x, width: column!.width });
  await expect(capsule).not.toContainText(finalOpening);
  await page.getByRole("button", { name: "查看模型反馈历史" }).click();
  await expect(page.getByTestId("capsule-feedback-empty")).toBeVisible();
  await page.evaluate((content) => (window as any).__CAPSULE_PLAN_IO__.finishText(2, content), `\n\n${finalTail}`);
  await expect(chat.getByTestId("assistant-live-output")).toHaveCount(0);
  const finalReply = chat.getByTestId("assistant-final").filter({ hasText: finalTail });
  await expect(finalReply).toHaveCount(1);
  await expect(finalReply).toContainText(finalOpening);
  expect(await finalReply.locator(".chat-agent-content").boundingBox()).toMatchObject({ x: column!.x, width: column!.width });
  expect(await finalReply.locator("xpath=ancestor::section").locator(".turn-footer-actions").boundingBox()).toMatchObject({ x: column!.x });
});

test("finishing a review with a Markdown table closes the live Capsule without a second Canvas answer", async ({ page }) => {
  await mountPlanTransport(page, "chat");
  await page.evaluate(() => (window as any).__CODELY_E2E__.sendReadOnlyMessage("框架有哪些优化建议？"));
  await expectStreams(page, 1);
  const chat = page.getByTestId("chat-scroll-container");
  const capsule = page.getByTestId("agent-explanation-capsule");
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.delta(0, {
    content: "建议先检查初始化顺序。\n\n| 优先级 | 建议 |\n|---|---|\n| P0 | 检查启动依赖 |",
  }));
  await expect(chat.getByTestId("assistant-live-output")).toContainText("检查启动依赖");
  await expect(capsule).not.toContainText("正在准备画布");
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0, "\n| P1 | 检查事件订阅 |"));
  const reply = chat.getByTestId("assistant-final");
  await expect(reply.getByTestId("markdown-table")).toContainText("检查事件订阅");
  await expect(reply.getByTestId("markdown-table-canvas")).toHaveCount(1);
  await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
  await expect(page.getByTestId("canvas-answer-capsule")).toHaveCount(0);
  await expect(capsule).toBeHidden();
  await expectStreams(page, 1);
});

for (const readingHistory of [false, true]) {
  test(`a completed visual reply ${readingHistory ? "keeps the reader's place" : "stays at the bottom"} when the live Capsule closes`, async ({ page }) => {
    await mountPlanTransport(page, "chat");
    const chat = page.getByTestId("chat-scroll-container");
    const jump = page.getByTestId("chat-jump-to-latest");
    const capsule = page.getByTestId("agent-explanation-capsule");
    await page.evaluate(() => (window as any).__CODELY_E2E__.sendReadOnlyMessage("说明模块的调用关系并列出依赖表。"));
    await expectStreams(page, 1);
    const explanation = Array.from({ length: 40 }, (_, i) => `模块 ${i + 1} 读取上一步的结果。`).join("\n\n");
    await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(0, { content }), explanation);
    await expect(chat.getByTestId("assistant-live-output")).toContainText("模块 40");
    const distance = () => chat.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(distance).toBeLessThan(2);
    if (readingHistory) {
      await chat.evaluate(el => { el.scrollTop -= 650; });
      await expect(jump).toBeVisible();
      const readingAt = await chat.evaluate(el => el.scrollTop);
      await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(0, { content }),
        "\n\n" + Array.from({ length: 30 }, (_, i) => `服务 ${i + 1} 依赖配置模块。`).join("\n\n"));
      await expect(chat.getByTestId("assistant-live-output")).toContainText("服务 30");
      expect(await chat.evaluate(el => el.scrollTop)).toBe(readingAt);
      await chat.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight - 850; });
    }
    const before = await chat.evaluate(el => el.scrollTop);
    await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0,
      "\n\n```present_canvas\n" + JSON.stringify({
        view: "diagram", title: "模块依赖",
        nodes: [{ id: "view", title: "展示" }, { id: "config", title: "配置" }],
        edges: [{ from: "view", to: "config", label: "依赖" }],
      }) + "\n```"));
    await expect(capsule).toHaveAttribute("data-capsule-status", "canvas");
    if (readingHistory) {
      await expect(jump).toBeVisible();
      expect(await chat.evaluate(el => el.scrollTop)).toBe(before);
      await jump.click();
    }
    await expect.poll(distance).toBeLessThan(2);
    await expect(jump).toHaveCount(0);
    await expect(capsule.getByTestId("open-canvas-answer")).toBeInViewport({ ratio: 1 });
  });
}

test("MAIN can present a native Canvas comparison in a tool-free Chat and open it directly from Capsule", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const capsule = page.getByTestId("agent-explanation-capsule");
  const chat = page.getByTestId("chat-scroll-container");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("用交互画布比较两种跳跃手感。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "比较跳跃手感", workType: "answer", answerFormat: "canvas",
      requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
  })));
  await expectStreams(page, 2);
  const body = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body);
  expect(body.messages.some((message: any) => message.role === "system" && message.content.includes("present_canvas"))).toBe(true);
  expect(body.tools || []).toHaveLength(0);
  const lead = "先试更容易控制落点的方案。";
  const visual = JSON.stringify({
    view: "compare", title: "跳跃手感", summary: "保留两条候选分支。",
    options: [
      { title: "提高初速", detail: "起跳更利落", metrics: { "水平速度": "5.6 m/s" } },
      { title: "延长滞空", detail: "更容易在空中修正", metrics: { "水平速度": "5.2 m/s" } },
    ],
  });
  await page.evaluate(({ lead, visual, privateReasoning }) => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.delta(1, { reasoning_content: privateReasoning });
    io.delta(1, { content: lead + "\n\n```present_canvas\n" + visual.slice(0, 50) });
  }, { lead, visual, privateReasoning });
  await expect(chat.getByTestId("assistant-live-output")).toContainText(lead);
  await expect(chat).not.toContainText("present_canvas");
  await expect(capsule).not.toContainText(privateReasoning);
  await expect(capsule).toContainText("正在准备画布");
  await expect(capsule.getByTestId("open-canvas-answer")).toHaveCount(0);
  await page.evaluate((visual) => (window as any).__CAPSULE_PLAN_IO__.finishText(1, visual.slice(50) + "\n```"), visual);
  await expect(capsule).toHaveAttribute("data-capsule-status", "canvas");
  await expect(capsule.getByTestId("canvas-answer-capsule")).toContainText("跳跃手感");
  await expect(chat.getByTestId("assistant-final")).toHaveCount(1);
  await expect(chat.getByTestId("assistant-final")).toContainText(lead);
  await expect(chat).not.toContainText("present_canvas");
  await composer.fill("保留我的草稿");
  await capsule.getByRole("button", { name: "在画布中比较" }).click();
  const view = page.getByTestId("canvas-answer-view");
  await expect(view).toBeVisible();
  await expect(view.getByTestId("open-full-canvas")).toHaveAccessibleName("创建画布草稿");
  await expect(view.getByTestId("return-to-conversation")).toHaveAccessibleName("返回会话");
  await expect(view.locator("footer button")).toHaveText(["引用到会话"]);
  await view.getByRole("button", { name: /延长滞空/ }).click();
  await view.getByRole("button", { name: "引用 B 到会话" }).click();
  await expect(composer).toHaveValue(/保留我的草稿[\s\S]*延长滞空[\s\S]*5.2 m\/s/);
  await expect(composer).not.toHaveValue(/5.6 m\/s/);
  await view.getByTestId("return-to-conversation").click();
  await expect(view).toHaveCount(0);
  await expect(chat.getByTestId("assistant-final").getByTestId("open-canvas-answer")).toBeFocused();
  await expectStreams(page, 2);
});

test("the composer shows a grounded clarification with its actual choices in all themes", async ({ page }, testInfo) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("请检查测试环境或生产环境。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  const question = "请明确这次要检查哪个环境？";
  await page.evaluate(question => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "检查运行环境", workType: "investigate", answerFormat: "answer",
      requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    clarification: { kind: "target_ambiguity", field: "target", evidence: "测试环境或生产环境", choices: ["测试环境", "生产环境"], question },
  })), question);
  const card = page.getByTestId("execution-capsule-awaiting-choice");
  await expect(card).toBeVisible();
  await page.setViewportSize({ width: 900, height: 720 });
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(card.getByText(question, { exact: true })).toBeVisible();
    await expect(card.getByText("选择下一步", { exact: true })).toHaveCount(1);
    await expect(card.getByRole("button", { name: "停止任务" })).toHaveCount(1);
    await expect(card.getByRole("button", { name: "结束本轮" })).toHaveCount(0);
    for (const label of ["测试环境", "生产环境"]) await expect(card.getByRole("button", { name: label })).toBeVisible();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await card.screenshot({ path: testInfo.outputPath(`clarification-${theme}.png`), animations: "disabled" });
  }
  await expectStreams(page, 1);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads)).toEqual([]);
});

test("one admitted translation reaches a single final without language retries or workspace reads", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("翻译成英文，只给译文。请在周五前提交报告。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  const reply = "Please submit the report by Friday.";
  await page.evaluate(directAnswer => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "Translate the sentence", workType: "answer", answerFormat: "answer",
      requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    directAnswer,
  })), reply);
  await expect(page.getByTestId("assistant-final")).toHaveText([reply]);
  await expectStreams(page, 1);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads)).toEqual([]);
});

test("Analyze displays an optional checklist while a paired read is still in progress", async ({ page }, testInfo) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("只读核对场景配置和命名，汇总风险。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "核对场景配置和命名", workType: "investigate", answerFormat: "answer",
      requiredCapabilities: ["workspace_read"], forbiddenCapabilities: ["workspace_write"], approvalRequiredCapabilities: [] },
  })));
  await expectStreams(page, 2);
  const tools = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body.tools.map((t: any) => t.function.name));
  expect(tools).toContain("update_tasks");
  expect(tools).not.toContain("write_file");
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "update_tasks", { tasks: [
      { title: "检查场景配置", status: "in_progress" },
      { title: "核对命名并汇总风险", status: "pending" },
    ] });
    io.tool(1, "read_file", { path }, 1);
    io.finish(1);
  }, scenePath);
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  const card = page.getByTestId("turn-task-progress-card");
  await expect(card.getByTestId("turn-task-item")).toHaveCount(2);
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(card).toContainText("检查场景配置");
    await card.screenshot({ path: testInfo.outputPath(`analyze-checklist-${theme}.png`), animations: "disabled" });
  }
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 3);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(2, "场景名称为 SampleScene，未发现命名问题。"));
  await expect(page.getByTestId("assistant-final")).toContainText("SampleScene");
  await expect(card.getByTestId("turn-task-item")).toHaveCount(2);
});

test("Execute offers a checklist after investigation and renders only tasks the model supplies", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("检查两个场景，修复命名并核对结果。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(path => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "检查并修复场景", workType: "implement", answerFormat: "answer",
      requiredCapabilities: ["workspace_read", "workspace_write"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    firstReads: [{ name: "read_file", arguments: { path } }],
  })), scenePath);
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);
  const card = page.getByTestId("turn-task-progress-card");
  await expect(card).toHaveCount(0);
  const tools = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body.tools);
  expect(tools.map((tool: any) => tool.function.name)).toContain("update_tasks");
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "update_tasks", { tasks: [
      { id: "check", kind: "inspect", title: "读取场景配置", targets: [path], status: "completed" },
      { id: "edit", kind: "change", title: "修复场景名称", targets: [path], status: "in_progress" },
      { id: "verify", kind: "verify", title: "验证场景结果", status: "pending" },
    ] });
    io.finish(1);
  }, scenePath);
  await expectStreams(page, 3);
  await expect(card).toBeVisible();
  const toggle = card.getByTestId("turn-task-list-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await expect(card.getByTestId("turn-task-item")).toHaveCount(3);
  await expect(card).toContainText("修复场景名称");
});

async function submitSceneRename(page: Page, instruction = "") {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("修复两个场景中的命名错误，并核对结果。" + instruction);
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(path => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "修复两个场景中的命名错误", workType: "implement", answerFormat: "answer",
      requiredCapabilities: ["workspace_read", "workspace_write"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    firstReads: [{ name: "read_file", arguments: { path } }],
  })), scenePath);
}

async function startSceneRename(page: Page, instruction = "") {
  await submitSceneRename(page, instruction);
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);
}

test("Execute shows live reasoning counts and isolates opt-in local text from public progress", async ({ page }, testInfo) => {
  await startSceneRename(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const status = capsule.getByTestId("capsule-reasoning-status");
  const toggle = page.getByTestId("capsule-reasoning-toggle");
  const preview = page.getByTestId("capsule-reasoning-preview");
  const send = (text: string) => page.evaluate(reasoning_content =>
    (window as any).__CAPSULE_PLAN_IO__.delta(1, { reasoning_content }), text);
  await send(privateReasoning);
  await expect(status).toContainText(`${privateReasoning.length} 字符`);
  await expect(status).toContainText(/正在思考\s+[1-9]\d* 秒/);
  await status.click();
  const popover = page.getByTestId("effective-progress-popover");
  await expect(popover.getByRole("heading", { name: "模型反馈历史", exact: true })).toBeVisible();
  await expect(popover.getByRole("button", { name: "模型反馈历史", exact: true })).toHaveCount(0);
  await expect(popover).not.toContainText("执行记录");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(preview).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(privateReasoning);
  await popover.screenshot({ path: testInfo.outputPath("reasoning-off.png"), animations: "disabled" });

  await toggle.click();
  const sample = Array.from({ length: 90 }, (_, i) => `样例行 ${i}\n`).join("") + "<img src=x> **sample**";
  await send(sample);
  await expect(status).toContainText(`${privateReasoning.length + sample.length} 字符`);
  await expect(preview).toContainText("<img src=x> **sample**");
  await expect(preview.locator("img, strong")).toHaveCount(0);
  await expect(capsule).not.toContainText(privateReasoning);
  await expect(page.getByTestId("chat-scroll-container")).not.toContainText(privateReasoning);
  await expect(page.getByTestId("capsule-feedback-row")).toHaveCount(0);
  const atEnd = () => preview.evaluate(el => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 3);
  await expect.poll(atEnd).toBe(true);
  await page.getByTestId("effective-progress-popover").screenshot({ path: testInfo.outputPath("reasoning-local.png"), animations: "disabled" });
  await preview.evaluate(el => { el.scrollTop = 0; });
  const resume = page.getByTestId("capsule-reasoning-resume");
  await expect(resume).toBeVisible();
  const tail = "REASONING_TAIL";
  await send(tail);
  await expect(status).toContainText(`${privateReasoning.length + sample.length + tail.length} 字符`);
  await expect(preview).not.toContainText(tail);
  await resume.click();
  await expect(preview).toContainText(tail);
  await expect.poll(atEnd).toBe(true);
  await toggle.click();
  await expect(preview).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(tail);
  await toggle.click();
  await send("新片段");
  await expect(preview).toContainText("新片段");
  await page.getByTestId("composer-stop-button").click();
  await expect(preview).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await send("迟到的思考片段");
  await expect(page.locator("body")).not.toContainText(/REASONING_TAIL|迟到的思考片段/);
  expect(await page.evaluate(() => JSON.stringify((window as any).__CAPSULE_PLAN_IO__.diagnosticRows))).not.toContain(privateReasoning);
});

for (const firstRequired of [true, false]) test(firstRequired
  ? "Execute asks first before even a prepared read and resumes the same Run with the recommendation answered"
  : "Execute can voluntarily ask a decision question without a user invitation or tool search", async ({ page }) => {
  if (firstRequired) {
    await submitSceneRename(page, "请先向我提问，等我回答后再开始。");
    await expectStreams(page, 2);
  } else {
    await startSceneRename(page);
  }
  const capsule = page.getByTestId("agent-explanation-capsule");
  const run = await capsule.getAttribute("data-run-id");
  const names = await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    return { tools: io.streams[1].body.tools.map((tool: any) => tool.function.name), reads: io.reads.length };
  });
  if (firstRequired) expect(names).toEqual({ tools: ["ask_user_questions"], reads: 0 });
  else {
    expect(names.tools).toContain("ask_user_questions");
    expect(names.tools).toContain("read_file");
    expect(names.reads).toBe(1);
  }
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "ask_user_questions", { title: "确认命名风格", questions: [{
      id: "style", prompt: "场景名称使用哪种格式？", selectionMode: "single", required: true,
      options: [{ id: "camel", label: "大驼峰（推荐）" }, { id: "snake", label: "下划线" }],
    }] });
    io.finish(1);
  });
  const form = capsule.getByTestId("structured-user-questionnaire");
  await form.getByRole("radio", { name: "大驼峰（推荐）", exact: true }).check();
  await form.getByRole("button", { name: "确认并继续", exact: true }).click();
  await expectStreams(page, 3);
  await expect(capsule).toHaveAttribute("data-run-id", run!);
  const body = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[2].body);
  expect(JSON.stringify(body.messages)).toContain("大驼峰");
  expect(body.messages.some((message: any) => message.role === "user" &&
    message.content.includes("[confirmed_user_answers]") && message.content.includes("camel"))).toBe(true);
  const first = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body);
  expect(body.tools.slice(0, first.tools.length)).toEqual(first.tools);
  expect(body.tools.map((tool: any) => tool.function.name)).toContain("read_file");
  await page.getByTestId("composer-stop-button").click();
});

test("Execute accepts an invited clarification in ordinary text after inspection", async ({ page }) => {
  await startSceneRename(page, "如果有任何不清楚的地方向我提问。");
  const question = "场景名称使用哪种格式？";
  await page.evaluate(prompt => (window as any).__CAPSULE_PLAN_IO__.finishText(1, prompt), question);
  const form = page.getByTestId("structured-user-questionnaire");
  await expect(form).toContainText(question);
  await expect(page.getByTestId("assistant-final")).toHaveCount(0);
  await form.getByRole("textbox").first().fill("使用大驼峰");
  await form.getByRole("button", { name: "确认并继续", exact: true }).click();
  await expectStreams(page, 3);
  const body = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[2].body);
  expect(JSON.stringify(body.messages)).toContain("使用大驼峰");
  expect(JSON.stringify(body.messages)).toContain(question);
  await page.getByTestId("composer-stop-button").click();
});

test("Execute changes a repeated held decision into a tool request and accepts a new action", async ({ page }) => {
  await startSceneRename(page);
  const draft = "我已核对场景，接下来会修复命名。";
  for (let i = 1; i <= 2; i++) {
    await page.evaluate(({ i, draft }) => (window as any).__CAPSULE_PLAN_IO__.finishText(i, draft), { i, draft });
    await expectStreams(page, i + 2);
  }
  const choices = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams.map((s: any) => s.body.tool_choice));
  expect(choices[2]).toEqual(choices[1]);
  expect(choices[3]).toBe("required");
  await page.getByRole("button", { name: "查看模型反馈历史" }).click();
  await expect(page.getByTestId("capsule-feedback-row").filter({ hasText: draft })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(3, "replace_in_file", { path, search_text: "sceneName: SampleScene", replace_text: "sceneName: MainScene" });
    io.finish(3);
  }, scenePath);
  await expectStreams(page, 5);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.writes)).toEqual([sceneContent.replace("SampleScene", "MainScene")]);
  await expect(page.getByTestId("assistant-final")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[4].body.tool_choice)).toEqual(choices[1]);
  await page.getByTestId("composer-stop-button").click();
});

test("Execute replaces a withheld stream with its reason until new activity takes over", async ({ page }, testInfo) => {
  await startSceneRename(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const draft = "两个场景中的命名问题已经修复。";
  await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(1, { content }), draft);
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveText(draft);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(1, "已完成核对。"));
  await expectStreams(page, 3);
  const notice = "回复暂未发布，尚未确认执行结果";
  await expect(capsule.getByTestId("capsule-primary-status")).toHaveText(notice);
  await expect(capsule.getByTestId("capsule-secondary-activity")).toContainText("等待模型响应");
  await expect(page.getByTestId("assistant-final")).toHaveCount(0);
  await expect(page.getByTestId("assistant-live-output")).toHaveCount(0);
  await expect(capsule).not.toContainText(draft);
  await page.getByRole("button", { name: "查看模型反馈历史" }).click();
  await expect(page.getByTestId("effective-progress-popover")).toBeVisible();
  const draftRow = page.getByTestId("capsule-feedback-row").filter({ hasText: draft });
  await expect(draftRow).toHaveCount(1);
  await expect(draftRow.getByTestId("capsule-unverified")).toContainText("未核验");
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.diagnosticRows
    .some((row: any) => row.historyOpen && row.draftsRetained === 1 && !row.primary))).toBe(true);
  await expect(page.getByTestId("capsule-feedback-row").filter({ hasText: notice })).toHaveCount(0);
  await page.keyboard.press("Escape");
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(capsule.getByTestId("capsule-primary-status")).toBeInViewport({ ratio: 1 });
    await capsule.screenshot({ path: testInfo.outputPath(`withheld-reply-${theme}.png`), animations: "disabled" });
  }
  await page.evaluate(reasoning => (window as any).__CAPSULE_PLAN_IO__.delta(2, { reasoning_content: reasoning }), privateReasoning);
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(capsule).toContainText(notice);
  await expect(capsule).not.toContainText(privateReasoning);
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(2, "read_file", { path });
    io.finish(2);
  }, executionReadPath);
  await expect(capsule).toHaveAttribute("data-activity-kind", "tool");
  await expect(capsule).toContainText("LightingScene.unity");
  await expect(capsule).not.toContainText(notice);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 4);
  await expect(capsule).not.toContainText(notice);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(3, "场景命名已全部修复。"));
  await expectStreams(page, 5);
  await expect(capsule.getByTestId("capsule-primary-status")).toHaveText(notice);
  await page.getByTestId("composer-stop-button").click();
  await expect(capsule).toBeHidden();
});

test("Execute shows a silent tool failure as activity only until a public update arrives", async ({ page }, testInfo) => {
  await startSceneRename(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "read_file", { path: "Assets/Scenes/Missing.unity" });
    io.finish(1);
  });
  await expectStreams(page, 3);
  const status = capsule.getByTestId("capsule-primary-status");
  await expect(status).toContainText("目标路径不存在");
  const history = page.getByRole("button", { name: "查看模型反馈历史" });
  await expect(history).toHaveAttribute("title", "查看模型反馈历史");
  await history.click();
  const popover = page.getByTestId("effective-progress-popover");
  await expect(popover).toHaveAccessibleName("模型反馈历史");
  await expect(popover).not.toContainText(/执行记录|目标路径不存在/);
  await expect(popover).not.toContainText(privateOutput);
  await expect(popover.getByTestId("capsule-feedback-empty")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[2].body.messages
    .some((message: any) => message.content?.includes?.("alongside your next native tool call")))).toBe(true);
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveCount(0);
  await page.evaluate(reasoning => (window as any).__CAPSULE_PLAN_IO__.delta(2, { reasoning_content: reasoning }), privateReasoning);
  await expect(capsule).not.toContainText(privateReasoning);
  await expect(capsule).not.toContainText(privateOutput);
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(status).toBeInViewport({ ratio: 1 });
    await capsule.screenshot({ path: testInfo.outputPath(`tool-status-${theme}.png`), animations: "disabled" });
  }
  const update = "场景路径无法读取，我会核对目录。";
  await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(2, { content }), update);
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveText(update);
  await expect(capsule).not.toContainText("目标路径不存在");
  await expectStreams(page, 3);
  await page.getByTestId("composer-stop-button").click();
});

test("Execute shows a verification hold after an edit and clears it on new public output", async ({ page }, testInfo) => {
  await startSceneRename(page);
  await page.evaluate(path => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "replace_in_file", { path, search_text: "sceneName: SampleScene", replace_text: "sceneName: MainScene" });
    io.finish(1);
  }, scenePath);
  await expectStreams(page, 3);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.writes)).toEqual([sceneContent.replace("SampleScene", "MainScene")]);
  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule.getByTestId("capsule-primary-status")).toHaveText("已保存文件修改");
  await page.getByRole("button", { name: "查看模型反馈历史" }).click();
  const popover = page.getByTestId("effective-progress-popover");
  await expect(popover.getByTestId("capsule-feedback-empty")).toBeVisible();
  await expect(popover).not.toContainText("执行记录");
  await expect(popover.getByTestId("capsule-execution-history")).toHaveCount(0);
  await expect(popover.getByTestId("capsule-execution-summary")).toHaveCount(0);
  await expect(popover).not.toContainText(scenePath);
  await expect(popover).not.toContainText("sceneName:");
  await page.keyboard.press("Escape");
  await page.getByTestId("live-turn-process-toggle").click();
  await expect(page.getByTestId("live-turn-process-details")).toContainText("SampleScene.unity");
  const draft = "已修改场景名称，并通过全部检查。";
  await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(2, { content }), draft);
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveText(draft);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(2, ""));
  await expectStreams(page, 4);
  await expect(capsule.getByTestId("capsule-primary-status")).toHaveText("回复暂未发布，仍需完成必要验证");
  await expect(capsule).not.toContainText(draft);
  await expect(page.getByTestId("assistant-final")).toHaveCount(0);
  await capsule.screenshot({ path: testInfo.outputPath("withheld-verification.png"), animations: "disabled" });
  await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(3, { content }), draft);
  await expect(capsule).toHaveAttribute("data-activity-kind", "receiving");
  await expect(capsule.getByTestId("capsule-primary-status")).toHaveText("回复暂未发布，仍需完成必要验证");
  await expect(capsule).not.toContainText(draft);
  const update = "我会再检查另一个场景。";
  await page.evaluate(content => (window as any).__CAPSULE_PLAN_IO__.delta(3, { content }), update);
  await expect(capsule.getByTestId("capsule-primary-feedback")).toHaveText(update);
  await expect(capsule).not.toContainText("回复暂未发布");
  await page.getByTestId("composer-stop-button").click();
  await expect(capsule).toBeHidden();
});

test("a conditional edit can finish after the proposed read confirms no edit is needed", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  const when = "如果 sceneName 不是 SampleScene";
  await composer.fill(`检查 ${scenePath}，${when}，再改成 SampleScene。否则保持原样。`);
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(path => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "按需修改场景名", workType: "implement", answerFormat: "answer",
      requiredCapabilities: ["workspace_read", "workspace_write"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    conditionalTargets: [path],
    firstReads: [{ name: "read_file", arguments: { path } }],
  })), scenePath);
  await expect.poll(() => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.reads.length)).toBe(1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.releaseRead());
  await expectStreams(page, 2);
  const request = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body);
  expect(JSON.stringify(request.messages)).toContain("sceneName: SampleScene");
  expect(request.tools.some((tool: any) => tool.function.name === "replace_in_file")).toBe(true);
  const reply = "场景名已经是 SampleScene，未修改文件。";
  await page.evaluate(reply => (window as any).__CAPSULE_PLAN_IO__.finishText(1, reply), reply);
  await expect(page.getByTestId("assistant-final")).toHaveText([reply]);
  await expectStreams(page, 2);
});

test("local retries replace generic cleanup notices with the current diagnostic and keep cleanup warnings", async ({ page }, testInfo) => {
  await startSceneRename(page);
  const capsule = page.getByTestId("agent-explanation-capsule");
  const status = capsule.getByTestId("capsule-primary-status");
  await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
    const { useAppStore } = await import(storeUrl);
    useAppStore.setState({ autoApproveTools: true, autoApproveToolScopes: ["shell"] });
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    io.probes = [];
    api.invoke = async (command: string, args: any) => {
      if (command === "isolated_test_preflight") return {
        decision: "ask", requiresApproval: true, command: args.request.command, segmentDecisions: [],
        requestDigest: "sha256-" + (io.probes.length ? "b" : "a").repeat(64),
      };
      if (command !== "run_isolated_test") return invoke(command, args);
      io.probes.push(args.request);
      const first = io.probes.length === 1;
      return {
        requestDigest: args.permissionApproval.requestDigest, sources: args.request.sources,
        sourcesCurrent: true, success: false, canceled: false, exitCode: first ? 1 : 134, timedOut: false,
        stdout: first ? "Probe.cs(9,3): error CS0103: PRIVATE_DETAIL" : "",
        stderr: first ? "" : "Stack overflow.\n   at Main()\n   at Main()",
        stdoutTruncated: false, stderrTruncated: false, cleanup: { verified: first },
      };
    };
    io.tool(1, "run_isolated_test", { description: "Check queue", command: "dotnet run",
      files: [{ path: "Probe.cs", content: "unknown();" }] });
    io.finish(1);
  });
  await expectStreams(page, 3);
  await expect(status).toHaveText("局部测试 · 临时文件 Probe.cs:9 CS0103");
  await expect(capsule).not.toContainText(/PRIVATE_DETAIL|临时目录已清理/);
  await capsule.screenshot({ path: testInfo.outputPath("local-compiler-diagnostic.png"), animations: "disabled" });
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const context = io.streams[2].body.messages.map((item: any) => item.content).join("\n");
    const id = /"test_id":"([^"]+)"/.exec(context)?.[1];
    if (!id) throw new Error("Missing previous probe on the model wire");
    io.tool(2, "run_isolated_test", { description: "Check the revised probe", command: "dotnet run",
      retry_from: id, edits: [{ path: "Probe.cs", search_text: "unknown", replace_text: "Main" }] });
    io.finish(2);
  });
  await expectStreams(page, 4);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.probes[1].files[0].content)).toBe("Main();");
  await expect(status).toHaveText("局部测试 #2 · 测试进程栈溢出，清理未确认，可能有残留");
  await expect(capsule).not.toContainText(/PRIVATE_DETAIL|临时目录已清理|CS0103/);
  await capsule.screenshot({ path: testInfo.outputPath("local-cleanup-warning.png"), animations: "disabled" });
  await page.getByTestId("composer-stop-button").click();
  await expect(capsule).toBeHidden();
});

test("a Mac permission wait reopens the folded desktop capsule, retains one command, then continues", async ({ page }, testInfo) => {
  await mountPlanTransport(page, "workspace");
  await page.getByTestId("composer-textarea").fill("请构建当前项目并报告构建结果。");
  await page.getByTestId("composer-textarea").press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    io.commands = [];
    api.invoke = async (name: string, args: any) => {
      if (name === "shell_permission_preflight") return {
        command: args.command, decision: "allow", source: "e2e", riskLevel: "low",
        segmentDecisions: [{ command: args.command, decision: "allow", riskLevel: "low" }], requiresApproval: false,
      };
      if (name !== "run_command") return invoke(name, args);
      io.commands.push(args.command);
      io.updates = args.permissionWatch.updates;
      await new Promise<void>(resolve => { io.releaseCommand = resolve; });
      return { command: args.command, exitCode: 0, success: true, timedOut: false, durationMs: 300,
        stdout: "built", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    };
    io.finishText(0, JSON.stringify({ semantic: {
      objective: "构建项目", workType: "operate", answerFormat: "answer",
      requiredCapabilities: ["workspace_read", "command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
    } }));
  });
  await expectStreams(page, 2);
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "run_command", { command: "npm run build", description: "构建项目" });
    io.finish(1);
  });
  await page.waitForFunction(() => !!(window as any).__CAPSULE_PLAN_IO__.updates);
  const capsule = page.getByTestId("agent-explanation-capsule");
  await capsule.locator('button[title="隐藏"]').click();
  await expect(capsule).toHaveClass(/collapsed-ring/);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.updates.onmessage({ waitingFor: "documents", pausedMs: 0 }));
  const notice = capsule.getByTestId("system-permission-notice");
  await expect(notice).toContainText("文稿");
  await expect(notice).toContainText("允许后自动继续");
  await expect(capsule).not.toHaveClass(/collapsed-ring/);
  await expect(page.getByTestId("execution-capsule-tool-review")).toHaveCount(0);
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(value => (window as any).__CODELY_E2E__.setThemeMode(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(notice).toBeInViewport({ ratio: 0.99 });
    await capsule.screenshot({ path: testInfo.outputPath(`mac-permission-${theme}.png`), animations: "disabled" });
  }
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams.length)).toBe(2);
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.updates.onmessage({ waitingFor: null, pausedMs: 100 });
    io.releaseCommand();
  });
  await expect(notice).toHaveCount(0);
  await expectStreams(page, 3);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(2, "项目已构建成功。"));
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.commands)).toEqual(["npm run build"]);
});

test("standalone command receipts advance the linked checklist in all themes without asking for an early report", async ({ page }, testInfo) => {
  await mountPlanTransport(page, "workspace");
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("帮我完成这次工程验证。");
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    io.commands = [];
    api.invoke = async (name: string, args: any) => {
      if (name === "shell_permission_preflight") return {
        command: args.command, decision: "allow", source: "e2e", riskLevel: "low",
        segmentDecisions: [{ command: args.command, decision: "allow", riskLevel: "low" }], requiresApproval: false,
      };
      if (name !== "run_command") return invoke(name, args);
      io.commands.push(args.command);
      return { command: args.command, exitCode: 0, success: true, timedOut: false, durationMs: 10,
        stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    };
    io.finishText(0, JSON.stringify({ semantic: {
      objective: "完成工程验证", workType: "operate", answerFormat: "answer",
      requiredCapabilities: ["workspace_read", "command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
    } }));
  });
  await expectStreams(page, 2);
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(1, "update_tasks", { tasks: [
      { title: "类型检查", command: "npm run typecheck", kind: "verify", status: "in_progress" },
      { title: "前端构建", command: "npm run build", kind: "verify", status: "pending" },
    ] });
    io.tool(1, "run_command", { command: "npm run typecheck", description: "检查类型" }, 1);
    io.finish(1);
  });
  await expectStreams(page, 3);
  const card = page.getByTestId("turn-task-progress-card");
  const rows = card.getByTestId("turn-task-item");
  await expect(rows.first()).toHaveAttribute("data-task-status", "completed");
  await expect(rows.last()).toHaveAttribute("data-task-status", "pending");
  const instruction = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[2].body.messages.at(-1).content);
  expect(instruction).toContain("Continue past intermediate results");
  expect(instruction).not.toContain("现在可以直接答复");
  expect(instruction).not.toContain("依据标准输出和诊断信息直接回答");
  await page.evaluate(() => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    io.tool(2, "run_command", { command: "npm run build", description: "执行构建" });
    io.finish(2);
  });
  await expectStreams(page, 4);
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[3].body.messages.at(-1).content))
    .toContain("已收到符合要求的命令回执");
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(3, "类型检查和前端构建均已通过。"));
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(card).toContainText("已完成 2/2");
    await expect(rows.last()).toHaveAttribute("data-task-status", "completed");
    await card.screenshot({ path: testInfo.outputPath(`command-checklist-${theme}.png`), animations: "disabled" });
  }
  expect(await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.commands)).toEqual(["npm run typecheck", "npm run build"]);
});

async function enableFullAccess(page: Page) {
  await page.getByTestId("composer-auto-review-toggle").click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByTestId("composer-permissions-full").click();
  await expect(page.getByTestId("composer-auto-review-toggle")).toHaveText("完全访问");
}

const globalChatRoot = "/tmp/e2e-global-session-root";

async function mockCacheTools(page: Page) {
  const cache = "/tmp/e2e-external-cache";
  await page.evaluate(({ cache, workspace }) => {
    const io = (window as any).__CAPSULE_PLAN_IO__;
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    io.calls = [];
    api.invoke = async (name: string, args: any) => {
      if (name === "get_chat_temp_root") {
        io.calls.push({ name, ...args });
        return workspace;
      }
      if (name === "list_directory" && args.path === cache) {
        io.calls.push({ name, ...args });
        return ["app.cache", "preview.cache"].map(name => ({ name, path: `${cache}/${name}`, is_dir: false }));
      }
      if (name === "shell_permission_preflight") {
        io.calls.push({ name, ...args });
        const riskLevel = args.command.startsWith("rm ") ? "critical" : "medium";
        return { command: args.command, decision: "ask", source: "e2e", riskLevel,
          segmentDecisions: [{ command: args.command, decision: "ask", riskLevel }], requiresApproval: true };
      }
      if (name !== "run_command") return invoke(name, args);
      io.calls.push({ name, ...args });
      return { command: args.command, exitCode: 0, success: true, timedOut: false, durationMs: 10,
        stdout: args.command.startsWith("du ") ? `32 ${cache}` : "", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    };
  }, { cache, workspace: globalChatRoot });
  async function call(name: string, args: object) {
    return page.evaluate(({ name, args }) => {
      const io = (window as any).__CAPSULE_PLAN_IO__;
      const stream = io.streams.length - 1;
      io.tool(stream, name, args);
      io.finish(stream);
      return stream + 1;
    }, { name, args });
  }
  async function listCacheDirectory() {
    const hasList = () => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams.at(-1).body.tools
      .some((t: any) => t.function.name === "list_directory"));
    if (!await hasList()) {
      const next = await call("tool_search", { query: "list_directory" });
      await expectStreams(page, next + 1);
      expect(await hasList()).toBe(true);
    }
    const next = await call("list_directory", { path: cache });
    await expectStreams(page, next + 1);
    return next;
  }
  return { cache, call, listCacheDirectory, calls: () => page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.calls) };
}

test("Full Access follows an empty global chat draft into a read-only investigation without enabling commands or edits", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  // Simulate the initial Chat surface before the first session exists.
  await page.evaluate(async () => {
    const { useAppStore, buildEmptySessionRuntimeSnapshot } = await import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    state.setCurrentWorkspace("");
    state.setCurrentSessionId(null);
    useAppStore.setState(buildEmptySessionRuntimeSnapshot(useAppStore.getState(), "main_mode", {
      sessionKey: null, sessionEpoch: null, createdAt: Date.now(),
    }));
  });
  const { cache, calls, listCacheDirectory } = await mockCacheTools(page);
  await enableFullAccess(page);
  const composer = page.getByTestId("composer-textarea");
  await composer.fill(`只读列出 ${cache} 的文件，不运行命令或修改文件。`);
  await composer.press("Enter");
  await expectStreams(page, 1);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "只读列出目录中的缓存文件", workType: "investigate", answerFormat: "answer",
      requiredCapabilities: ["workspace_read"], forbiddenCapabilities: ["workspace_write", "command"], approvalRequiredCapabilities: [] },
  })));
  await expectStreams(page, 2);
  await expect(page.getByTestId("composer-auto-review-toggle")).toHaveText("完全访问");
  const next = await listCacheDirectory();
  const tools = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams
    .flatMap((s: any) => (s.body.tools ?? []).map((t: any) => t.function.name)));
  expect(tools).toContain("list_directory");
  expect(tools).not.toContain("run_command");
  expect(tools).not.toContain("write_file");
  const state = await page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot());
  expect(state.currentWorkspace).toBe("");
  expect(state.currentSessionId).toBeTruthy();
  expect(await calls()).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "get_chat_temp_root", sessionKey: `__MAIN_GLOBAL_CHAT__:${state.currentSessionId}` }),
    expect.objectContaining({ name: "list_directory", path: cache, workspace: globalChatRoot, fullAccess: true }),
  ]));
  expect(await page.evaluate(i => JSON.stringify((window as any).__CAPSULE_PLAN_IO__.streams[i].body.messages), next)).toContain("preview.cache");
  await page.evaluate(i => (window as any).__CAPSULE_PLAN_IO__.finishText(i, "目录内有 app.cache 和 preview.cache。"), next);
  await expect(page.getByTestId("assistant-final")).toContainText("app.cache 和 preview.cache");
});

test("a global chat request cannot gain Full Access from a permission change during intake", async ({ page }) => {
  await mountPlanTransport(page, "workspace");
  await page.getByTitle("新建聊天", { exact: true }).click();
  const { calls } = await mockCacheTools(page);
  const composer = page.getByTestId("composer-textarea");
  await composer.fill("运行 pwd 并报告结果");
  await composer.press("Enter");
  await expectStreams(page, 1);
  await enableFullAccess(page);
  await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({
    semantic: { objective: "运行 pwd 并报告结果", workType: "operate", answerFormat: "answer",
      requiredCapabilities: ["command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
  })));
  await expectStreams(page, 2);
  const body = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body);
  expect((body.tools ?? []).map((t: any) => t.function.name)).not.toContain("run_command");
  expect(JSON.stringify(body.messages)).not.toContain("Full Access");
  expect(await calls()).toEqual([]);
});

for (const entry of ["workspace", "global chat"] as const) {
  test(`Full Access in ${entry} permits external cache inspection and requires separate approval for each removal`, async ({ page }) => {
    await mountPlanTransport(page, "workspace");
    const shield = page.getByTestId("composer-auto-review-toggle");
    const globalChat = entry === "global chat";
    const workspace = globalChat ? globalChatRoot : "/tmp/e2e-capsule-live-plan";
    if (globalChat) {
      await page.getByTitle("新建聊天", { exact: true }).click();
      await expect(shield).toHaveAttribute("aria-label", "会话权限 · 默认");
    }
    const { cache, calls, call, listCacheDirectory } = await mockCacheTools(page);
    const command = `du -sk ${cache}`;
    await enableFullAccess(page);

    const composer = page.getByTestId("composer-textarea");
    await composer.fill(`列出 ${cache} 中的文件，执行 ${command} 查看缓存大小，然后分别清理 app.cache 和 preview.cache。`);
    await composer.press("Enter");
    await expectStreams(page, 1);
    await page.evaluate(() => {
      (window as any).__CAPSULE_PLAN_IO__.finishText(0, JSON.stringify({ semantic: {
        objective: "列出文件，运行命令查看大小并清理两个缓存文件", workType: "operate", answerFormat: "answer",
        requiredCapabilities: ["workspace_read", "command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
      } }));
    });

    await expectStreams(page, 2);
    await expect(shield).toBeDisabled();
    const prompt = await page.evaluate(() => (window as any).__CAPSULE_PLAN_IO__.streams[1].body);
    expect(JSON.stringify(prompt.messages)).toContain("Full Access");
    expect(prompt.tools.map((tool: any) => tool.function.name)).toContain("run_command");
    if (globalChat) expect(JSON.stringify(prompt.messages)).not.toContain("/tmp/e2e-capsule-live-plan");
    await listCacheDirectory();
    const inspected = await call("run_command", { command, cwd: cache, description: "查看缓存大小" });
    await expectStreams(page, inspected + 1);

    const scope = { workspace, fullAccess: true };
    if (globalChat) {
      const state = await page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot());
      expect(state.currentWorkspace).toBe("");
      expect(await calls()).toContainEqual(expect.objectContaining({
        name: "get_chat_temp_root", sessionKey: `__MAIN_GLOBAL_CHAT__:${state.currentSessionId}`,
      }));
    }
    expect(await calls()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "list_directory", path: cache, ...scope }),
      expect.objectContaining({ name: "shell_permission_preflight", command, workingDirectory: cache, ...scope }),
      expect.objectContaining({ name: "run_command", command, workingDirectory: cache, ...scope,
        permissionApproval: expect.objectContaining({ command }) }),
    ]));

    const review = page.getByTestId("execution-capsule-tool-review");
    const removals = async () => (await calls()).filter((call: any) => call.name === "run_command" && call.command.startsWith("rm "));
    const approved = `rm ${cache}/app.cache`;
    const denied = "rm preview.cache";
    const removed = await call("run_command", { command: approved, cwd: cache, description: "清理应用缓存" });
    await expect(review).toBeVisible();
    await expect(review).toContainText(approved);
    await expect(review.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
    await expect(shield).toBeDisabled();
    expect(await removals()).toHaveLength(0);
    await review.getByTestId("execution-capsule-tool-approve-once").click();
    await expectStreams(page, removed + 1);
    const accepted = expect.objectContaining({ command: approved, workingDirectory: cache, ...scope,
      permissionApproval: expect.objectContaining({ command: approved, scope: "once" }) });
    expect(await removals()).toEqual([accepted]);
    await call("run_command", { command: denied, cwd: cache, description: "清理预览缓存" });
    await expect(review).toContainText(denied);
    await expect(review.getByTestId("execution-capsule-tool-review-argument")).toHaveText(`cwd: ${cache}\n${denied}`);
    await review.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(page.getByTestId("assistant-final")).toHaveCount(1);
    await expect(page.getByTestId("assistant-final")).toContainText(denied);
    await expect(shield).toBeEnabled();
    expect(await removals()).toEqual([accepted]);
  });
}
