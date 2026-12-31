import { expect, test, type Page } from "@playwright/test";

const firstPrompt = "请给我一句简短的问候。";
const followUp = "请把问候改成午后问候。";
const attachmentName = "greeting-notes.txt";
const knowledgeName = "问候资料";
type ModelReply = string | { output: { type: string; id: string; call_id: string; name: string; arguments: string }[] };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ attachmentName, knowledgeName }) => {
    if (window !== window.top) return;
    localStorage.clear();
    const requests: Array<{ body: string; finish: (text: ModelReply) => void }> = [];
    (window as any).__GLOBAL_CHAT_QUEUE_IO__ = {
      requests,
      webCalls: [],
      finish: (index: number, text: ModelReply) => requests[index].finish(text),
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => 1,
      unregisterCallback() {},
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        const io = (window as any).__GLOBAL_CHAT_QUEUE_IO__;
        if (io.webMode && (command === "web_search" || command === "web_fetch")) {
          io.webCalls.push(command);
          if (command === "web_search") throw new Error("HTTP 500 Internal Server Error");
          return { url: args.url, content: "Release 3 adds a new import option.", retrieval: { usable: true } };
        }
        if (command === "plugin:event|listen") return 1;
        if (command === "plugin:dialog|open") return [`/tmp/${attachmentName}`];
        if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
        if (command === "get_chat_temp_root") return "/tmp/e2e-chat-queue";
        if (command === "set_workspace_root") return args.path;
        if (command === "save_project_session") return args.session;
        if (command === "list_canvas_boards") return [];
        if (command === "save_canvas_board") return Number(args.expectedRevision) + 1;
        if (command === "knowledge_list_bases") return [{
          id: "greeting-notes", name: knowledgeName, description: "", enabled: true, sourceCount: 1,
          indexStatus: "ready", indexRevision: "fixture-v1", embeddingProfile: "fts5_cjk_bigram_v2",
          createdAtMs: 1, updatedAtMs: 1,
        }];
        if (command === "knowledge_list_sources") return [];
        if (command === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
        if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions"].includes(command)) return [];
        if (command === "proxy_request" || command === "proxy_request_detailed") {
          const body = String(args.body ?? "");
          let answer: ModelReply;
          if (body.includes("hidden semantic title generator")) {
            answer = JSON.stringify({ title: "问候测试", summary: "返回一句问候" });
          } else if (body.includes("Interpret MAIN's current user request.")) {
            answer = JSON.stringify({
              semantic: {
                objective: io.webMode ? "从公开网页查阅更新说明" : "按用户要求给出简短问候",
                workType: "answer",
                answerFormat: "answer",
                requiredCapabilities: io.webMode === "execute" ? ["network", "command"] : io.webMode ? ["network"] : [],
                forbiddenCapabilities: [],
                approvalRequiredCapabilities: [],
              },
              confidence: 0.95,
              needsUserChoice: false,
            });
          } else {
            answer = await new Promise<ModelReply>(finish => requests.push({ body, finish }));
          }
          const response = typeof answer === "string" ? JSON.stringify({ output_text: answer }) : JSON.stringify(answer);
          return command === "proxy_request_detailed" ? { status: 200, body: response } : response;
        }
        return null;
      },
    };
  }, { attachmentName, knowledgeName });
  await page.goto("/?e2eScenario=global-chat-tool-scope");
  await page.getByTitle("新建聊天", { exact: true }).click();
});

async function waitForModelCalls(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests.length)).toBe(count);
}

async function finishModelCall(page: Page, index: number, text: ModelReply) {
  await page.evaluate(({ index, text }) => (window as any).__GLOBAL_CHAT_QUEUE_IO__.finish(index, text), { index, text });
}

async function visibleTurns(page: Page) {
  return page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot().visibleConversationTurns);
}

async function switchToCloudWithSearchEnabled(page: Page) {
  await page.evaluate(() => (window as any).__CODELY_E2E__.setActiveProfile("local"));
  const web = page.getByTestId("composer-web-search-toggle");
  if (await web.getAttribute("aria-pressed") !== "true") await web.click();
  await page.evaluate(() => (window as any).__CODELY_E2E__.setActiveProfile("cloud"));
  await expect(web).toHaveCount(0);
}

test("cloud hides web search and switching back restores the local selection with its panel closed", async ({ page }) => {
  const toggle = page.getByTestId("composer-web-search-toggle");
  const panel = page.getByTestId("composer-web-search-panel");
  await expect(page.getByTestId("composer-cloud-usage-trigger")).toBeVisible();
  await expect(toggle).toHaveCount(0);
  await switchToCloudWithSearchEnabled(page);
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => (window as any).__CODELY_E2E__.setActiveProfile("local"));
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toHaveCount(0);
});

for (const [mode, explicit] of [["chat", false], ["execute", false], ["execute", true]] as const) {
  test(`global ${mode} closes the first grounded answer after ${explicit ? "explicit" : "incidental"} search fails and a direct page succeeds`, async ({ page }) => {
    await page.evaluate(value => { (window as any).__GLOBAL_CHAT_QUEUE_IO__.webMode = value; }, mode);
    await switchToCloudWithSearchEnabled(page);
    await page.getByTestId("composer-textarea").fill(explicit ? "联网搜索最新的更新说明，概括主要变化。" : "帮我查一下最新的更新说明，概括主要变化。");
    await page.getByTestId("composer-send-button").click();
    await waitForModelCalls(page, 1);
    const call = (name: string, args: object) => ({
      output: [{ type: "function_call", id: "fc_" + name, call_id: "call_" + name, name, arguments: JSON.stringify(args) }],
    });
    await finishModelCall(page, 0, call("web_search", { query: "release notes" }));
    await waitForModelCalls(page, 2);
    await finishModelCall(page, 1, call("web_fetch", { url: "https://example.test/releases" }));
    await waitForModelCalls(page, 3);
    const reply = "第三版增加了新的导入选项。";
    await finishModelCall(page, 2, reply);
    await expect(page.getByTestId("assistant-final")).toContainText(reply);
    if (explicit) await expect(page.getByTestId("assistant-final")).toContainText("未取得搜索结果");
    await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
    const result = await page.evaluate(async () => {
      const io = (window as any).__GLOBAL_CHAT_QUEUE_IO__;
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      const s = useAppStore.getState();
      const events = s.runtimeV2Checkpoints[s.currentTurnId].events;
      return { modelCalls: io.requests.length, webCalls: io.webCalls, strategy: events[0].strategy,
        outcome: events.filter(e => e.type === "turn.completed").map(e => e.outcome.resultKind),
        finals: events.filter(e => e.type === "projection.published" && e.audience === "final").length };
    });
    expect(result).toEqual({ modelCalls: 3, webCalls: ["web_search", "web_fetch"], strategy: mode,
      outcome: [explicit ? "partial" : "success"], finals: 1 });
  });
}

test("an unanswered web request receives specific feedback then stops without showing an unverified reply", async ({ page }) => {
  await page.evaluate(() => { (window as any).__GLOBAL_CHAT_QUEUE_IO__.webMode = "execute"; });
  await switchToCloudWithSearchEnabled(page);
  await page.getByTestId("composer-textarea").fill("联网搜索最近的更新说明。");
  await page.getByTestId("composer-send-button").click();
  await waitForModelCalls(page, 1);
  const unverified = "已经核实版本号为十二。";
  await finishModelCall(page, 0, unverified);
  await waitForModelCalls(page, 2);
  const body = await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body);
  expect(body).toContain("The web lookup lacks sufficient verified results");
  await finishModelCall(page, 1, unverified);
  const final = page.getByTestId("assistant-final");
  await expect(final).toHaveCount(1);
  await expect(final).toContainText("未取得可用的网页资料");
  await expect(final).not.toContainText(unverified);
  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
  await waitForModelCalls(page, 2);
});

async function startChatTurn(page: Page) {
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(firstPrompt);
  await page.getByTestId("composer-send-button").click();
  await waitForModelCalls(page, 1);
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  return textarea;
}

async function queueFollowUp(page: Page, withAttachment = false) {
  const textarea = await startChatTurn(page);
  if (withAttachment) {
    await page.getByTitle("附加文件", { exact: true }).click();
    const menu = page.getByTestId("composer-add-menu");
    await expect(menu.getByRole("button", { name: "选择技能" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "引用项目文件" })).toHaveCount(0);
    await menu.getByRole("button", { name: "添加附件" }).click();
    await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
  }
  await textarea.fill(followUp);
  await textarea.press("Enter");
  await expect(page.getByTestId("composer-queued-message")).toContainText(followUp);
  await expect(textarea).toHaveValue("");
  return textarea;
}

test("switching to Canvas preserves an in-flight Chat turn and its draft", async ({ page }) => {
  const textarea = await startChatTurn(page);
  const draft = "这条草稿还未发送。";
  const reply = "您好，欢迎回来！";
  await textarea.fill(draft);

  const viewMenu = page.getByTestId("workbench-surface-menu-button");
  await viewMenu.click();
  await page.getByRole("menuitemradio", { name: "MAIN Canvas", exact: true }).click();
  const canvas = page.getByTestId("canvas-workspace");
  await expect(canvas).toBeVisible();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(textarea).toHaveValue(draft);
  await waitForModelCalls(page, 1);

  await finishModelCall(page, 0, reply);
  const final = page.getByTestId("assistant-final");
  await expect(final).toContainText(reply);
  await final.getByRole("button", { name: "加入画布", exact: true }).click();
  await expect(canvas.getByTestId("canvas-note-card")).toContainText(reply);
  await expect(canvas.getByRole("status")).toHaveText("已保存");

  await viewMenu.click();
  await page.getByRole("menuitemradio", { name: "MAIN", exact: true }).click();
  await expect(canvas).toHaveCount(0);
  await expect(final).toContainText(reply);
  await expect(textarea).toHaveValue(draft);
  await waitForModelCalls(page, 1);
  expect(await visibleTurns(page)).toHaveLength(1);
});

test("a queued Chat message guides the same Turn's next model request", async ({ page }) => {
  await queueFollowUp(page);
  const queue = page.getByTestId("composer-queued-message");
  const guide = queue.getByTestId("composer-guide-queued-message");
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(nextTheme => (window as any).__CODELY_E2E__.setThemeMode(nextTheme), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(guide).toBeEnabled();
  }
  await guide.click();
  await expect(queue).toHaveCount(0);
  expect(await visibleTurns(page)).toHaveLength(1);
  await expect(page.getByTestId("runtime-guidance-record")).toContainText("等待引导本回合");

  await finishModelCall(page, 0, "您好！");
  await waitForModelCalls(page, 2);
  expect(await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body)).toContain(followUp);
  await finishModelCall(page, 1, "下午好！");
  await expect(page.getByTestId("assistant-final")).toContainText("下午好！");
  expect(await visibleTurns(page)).toHaveLength(1);
  await expect(page.getByTestId("runtime-guidance-record")).toContainText("已引导本回合");
});

test("Chat recalls attachments for editing and deleting a requeued message leaves the live turn alone", async ({ page }) => {
  const textarea = await queueFollowUp(page, true);
  const queue = page.getByTestId("composer-queued-message");
  const draft = "还在编辑的草稿。";
  await textarea.fill(draft);
  await queue.getByTestId("composer-edit-queued-message").click();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(`${draft}\n\n${followUp}`);
  await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
  await expect(queue).toHaveCount(0);
  const revised = "改成晚上好。";
  await textarea.fill(revised);
  await textarea.press("Enter");
  await expect(queue).toContainText(revised);
  await expect(queue.getByTestId("composer-guide-queued-message")).toHaveCount(0);
  await textarea.fill(draft);
  await queue.getByTestId("composer-delete-queued-message").click();
  await expect(queue).toHaveCount(0);
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(page.getByText(attachmentName, { exact: true })).toHaveCount(0);
  await finishModelCall(page, 0, "你好！");
  await expect(page.getByTestId("assistant-final")).toContainText("你好！");
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  await expect(textarea).toHaveValue(draft);
  await waitForModelCalls(page, 1);
  expect(await visibleTurns(page)).toHaveLength(1);
});

test("editing a queued visualize request restores the chip and editable body", async ({ page }) => {
  const textarea = await startChatTurn(page);
  const chip = page.getByTestId("composer-mode-chip-visualize");
  const queue = page.getByTestId("composer-queued-message");
  const body = "比较两个方案\n  保留缩进";
  await textarea.fill(`/ViSuALiZe\n${body}`);
  await expect(chip).toHaveText("可视化");
  await expect(textarea).toHaveValue(body);
  await textarea.press("Enter");
  await expect(chip).toHaveCount(0);
  await queue.getByTestId("composer-edit-queued-message").click();
  await expect(chip).toHaveText("可视化");
  await expect(textarea).toHaveValue(body);
  await chip.click();
  await expect(textarea).toHaveValue(body);
  await finishModelCall(page, 0, "你好！");
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  await expect(chip).toHaveCount(0);
  await waitForModelCalls(page, 1);
});

test("stopping Chat restores the queued message alongside the current draft", async ({ page }) => {
  const textarea = await queueFollowUp(page);
  const draft = "草稿里还想补一句。";
  await textarea.fill(draft);
  await page.getByTestId("composer-stop-button").click();
  await expect.poll(() => visibleTurns(page)).toEqual([expect.objectContaining({ resultKind: "canceled" })]);
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect(textarea).toHaveValue(`${draft}\n\n${followUp}`);
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  await waitForModelCalls(page, 1);
});

test("editing a stopped message replaces it in chat and model context without changing the current draft", async ({ page }) => {
  const textarea = await startChatTurn(page);
  const draft = "给下一条消息留的草稿。";
  const changed = "请用两句话介绍这座城市。";
  await expect(page.getByTestId("message-actions")).toHaveCount(0);
  await page.getByTestId("composer-stop-button").click();
  await expect.poll(() => visibleTurns(page)).toEqual([expect.objectContaining({ resultKind: "canceled" })]);
  await textarea.fill(draft);
  await page.getByTitle("附加文件", { exact: true }).click();
  await page.getByTestId("composer-add-menu").getByRole("button", { name: "添加附件" }).click();
  await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
  const message = page.getByTestId("user-message-content");
  const actions = page.getByTestId("message-actions");
  const editor = page.getByTestId("message-edit-textarea");
  const edit = page.getByTestId("message-edit-button");
  await page.mouse.move(1, 1);
  await expect(actions).toHaveCSS("opacity", "0");
  const before = await message.boundingBox();
  await message.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  expect(await message.boundingBox()).toEqual(before);
  await edit.click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(firstPrompt);
  await editor.fill(changed);
  await editor.press("Escape");
  await expect(message).toHaveText(firstPrompt);
  await expect(edit).toBeFocused();
  await textarea.focus();
  await page.mouse.move(1, 1);
  await edit.focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await edit.press("Enter");
  await expect(editor).toHaveValue(firstPrompt);
  await editor.fill("   ");
  await expect(page.getByTestId("message-edit-send")).toBeDisabled();
  await editor.fill(changed);
  await page.getByTestId("message-edit-send").click();
  await waitForModelCalls(page, 2);
  const body = await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body);
  expect(body).toContain(changed);
  expect(body).not.toContain(firstPrompt);
  expect(body).not.toContain(draft);
  expect(body).not.toContain(attachmentName);
  await finishModelCall(page, 0, "来自已停止任务的迟到内容");
  await finishModelCall(page, 1, "这座城市依山傍水。清晨可以沿河散步。");
  await expect(page.getByTestId("assistant-final").last()).toContainText("沿河散步");
  await expect(message).toHaveText([changed]);
  await expect(page.getByTestId("message-actions")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("迟到内容");
  await expect(textarea).toHaveValue(draft);
  await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
});

test("retry of an interrupted message reviews missing originals and possible prior effects before sending", async ({ page }) => {
  await startChatTurn(page);
  await page.getByTestId("composer-stop-button").click();
  await expect(page.getByTestId("message-retry-button")).toBeEnabled();
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { taskFlow, conversationTurns } = useAppStore.getState();
    const turn = conversationTurns[0];
    useAppStore.setState({
      taskFlow: taskFlow.map(block => block.type === "user" ? { ...block, contextItems: [{
        kind: "image", id: "image:0", label: "旧截图", thumbnailDataUrl: "data:image/jpeg;base64,AAAA",
      }] } : block),
      conversationTurns: [{ ...turn, durableContext: {
        schemaVersion: 1, turnId: turn.id, committedAt: Date.now(), visibleUserMessages: [turn.userPrompt],
        finalAssistantAnswer: turn.summary, execution: { decisions: [], modifiedFiles: ["example.txt"],
          validations: [], failures: [], unfinished: [], advisories: [], artifacts: [] },
      } }],
    });
  });
  await page.getByTestId("user-message-content").hover();
  await page.getByTestId("message-retry-button").click();
  const review = page.getByTestId("message-edit");
  await expect(review).toContainText("旧截图");
  await expect(review).toContainText("可能重复执行");
  await waitForModelCalls(page, 1);
  const edited = "只解释现有结果。";
  const field = review.getByTestId("message-edit-textarea");
  await field.fill(edited);
  await field.press("Control+Enter");
  await waitForModelCalls(page, 2);
  const request = await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body);
  expect(request).toContain(edited);
  expect(request).not.toContain("data:image/jpeg");
  await finishModelCall(page, 1, "这是已有的结果。");
  await expect(page.getByTestId("assistant-final").last()).toContainText("已有的结果");
});

test("Chat restores a queued attachment when stopped and keeps it out of guidance", async ({ page }) => {
  const textarea = await queueFollowUp(page, true);
  const attachment = page.getByText(attachmentName, { exact: true });
  await expect(attachment).toHaveCount(0);
  await expect(page.getByTestId("composer-guide-queued-message")).toHaveCount(0);
  await page.getByTestId("composer-stop-button").click();
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect(textarea).toHaveValue(followUp);
  await expect(attachment).toBeVisible();
});

test("stopping Chat restores a queued knowledge reference with no message text", async ({ page }) => {
  const textarea = await startChatTurn(page);
  const references = page.getByTestId("knowledge-selection-chips");
  await textarea.fill("#问候");
  const picker = page.getByTestId("knowledge-picker");
  await expect(picker.getByRole("checkbox", { name: knowledgeName, exact: true })).toBeEnabled();
  await textarea.press("Enter");
  await expect(references).toContainText(knowledgeName);
  await expect(textarea).toHaveValue("");
  await page.getByTestId("composer-queue-button").click();
  await expect(page.getByTestId("composer-queued-message")).toBeVisible();
  await expect(page.getByTestId("composer-guide-queued-message")).toHaveCount(0);
  await expect(references).toHaveCount(0);
  await page.getByTestId("composer-stop-button").click();
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect(references).toContainText(knowledgeName);
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
});

test("Chat dispatches its queued message as a new Turn after natural completion", async ({ page }) => {
  const textarea = await queueFollowUp(page);
  const draft = "这条草稿还未发送。";
  await textarea.fill(draft);
  await finishModelCall(page, 0, "您好！");
  await waitForModelCalls(page, 2);
  expect(await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body)).toContain(followUp);
  await finishModelCall(page, 1, "下午好！");
  await expect(page.getByTestId("assistant-final").filter({ hasText: "下午好！" })).toHaveCount(1);
  expect(await visibleTurns(page)).toHaveLength(2);
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect(textarea).toHaveValue(draft);
});

test("a preview interaction failure returns its script location to the same turn before publishing", async ({ page }) => {
  const prompt = "/可视化 做一个可以切换单位的小组件。";
  const broken = ['```present_visual', '<button id="unit">切换单位</button><output id="value">1</output>',
    '<script>document.getElementById("unit").addEventListener("click", () => {',
    'document.getElementById("missing").textContent = "2";', '});</script>', '```'].join("\n");
  await page.getByTestId("composer-textarea").fill(prompt);
  await page.getByTestId("composer-send-button").click();
  await waitForModelCalls(page, 1);
  await finishModelCall(page, 0, broken);
  await waitForModelCalls(page, 2);
  const feedback = await page.evaluate(() => (window as any).__GLOBAL_CHAT_QUEUE_IO__.requests[1].body);
  expect(feedback).toContain("visual_preview_invalid");
  expect(feedback).toContain("TypeError");
  expect(feedback).toContain("line 2");
  expect(feedback).toContain("missing");
  expect(feedback).toContain(prompt);
  await expect(page.getByTestId("assistant-final")).toHaveCount(0);
  await finishModelCall(page, 1, broken.replace("missing", "value"));
  await expect(page.getByTestId("visualize-custom")).toHaveAttribute("data-ready", "true");
  const frame = page.getByTestId("visualize-inline").frameLocator("iframe");
  await expect(frame.locator("#value")).toHaveText("1");
  await frame.getByRole("button").click();
  await expect(frame.locator("#value")).toHaveText("2");
  await expect(page.getByTestId("turn-outputs")).toHaveCount(0);
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
  await expect(page.locator('iframe[sandbox="allow-scripts"][inert]')).toHaveCount(0);
  expect(await visibleTurns(page)).toHaveLength(1);
  await waitForModelCalls(page, 2);
});

test("an unchanged unsupported preview stops with a recoverable partial answer", async ({ page }) => {
  const invalid = '```present_visual\n<div><video></video></div>\n```';
  await page.getByTestId("composer-textarea").fill("/可视化 做一个展示页面");
  await page.getByTestId("composer-send-button").click();
  await waitForModelCalls(page, 1);
  await finishModelCall(page, 0, invalid);
  await waitForModelCalls(page, 2);
  await finishModelCall(page, 1, "已重新生成预览。\n\n" + invalid);
  await expect(page.getByTestId("assistant-final")).toContainText("预览未通过");
  await expect(page.getByTestId("assistant-final")).toContainText("<video>");
  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
  await waitForModelCalls(page, 2);
});

test("preview repair rejects actions and stays isolated through another provider response", async ({ page }) => {
  await page.getByTestId("composer-textarea").fill("/visualize Make a unit converter");
  await page.getByTestId("composer-send-button").click();
  await waitForModelCalls(page, 1);
  const broken = ["```present_visual", "<div><input type=password></div>", "```"].join("\n");
  await finishModelCall(page, 0, broken);
  await waitForModelCalls(page, 2);
  await finishModelCall(page, 1, { output: [{ type: "function_call", id: "fc_fetch", call_id: "call_fetch",
    name: "web_fetch", arguments: JSON.stringify({ url: "https://example.test/" }) }] });
  await waitForModelCalls(page, 3);
  await finishModelCall(page, 2, broken.replace("password", "number"));
  await expect(page.getByTestId("visualize-custom")).toHaveAttribute("data-ready", "true");
  const result = await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const s = useAppStore.getState();
    const events = s.runtimeV2Checkpoints[s.currentTurnId].events;
    return { commands: events.filter(e => e.type === "command.scheduled" && e.command.kind === "request_model")
      .map(e => !!e.command.payload.visualRepair), effects: events.filter(e => e.type === "tool.completed").length };
  });
  expect(result).toEqual({ commands: [false, true, true], effects: 0 });
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
});

test("preview validation catches return-path exceptions, blocks remote resources and disposes on cancellation", async ({page}) => {
  const external: string[] = [];
  await page.route("https://example.test/**", route => { external.push(route.request().url()); return route.abort(); });
  const result = await page.evaluate(async () => {
    const { verifyVisualHtml } = await import("/src/components/canvas/visualizeFrame.ts");
    const checks = [];
    for (const fragment of [
      '<p style="background:url(https://example.test/x)">x</p>',
      '<style>@import "https://example.test/x";</style><p>x</p>',
      '<svg><rect fill="url(//example.test/x)"/></svg>',
      '<svg><foreignObject></foreignObject></svg>',
      '<button onclick="alert(1)">x</button>',
      '<p id="one"></p><p id="one"></p>',
      '<style>/* note */ @media (min-width:1px) { p{color:red} }</style><p>x</p>',
      '<input type=checkbox id=x><script>const x=document.getElementById("x");x.onchange=()=>{if(!x.checked) missingOnReset()}</script>',
      '<div id="text" style="display:flex"></div><script>const s=document.getElementById("text").style;if(s.display!=="flex")throw Error();s.removeProperty("display")</script>',
    ]) checks.push(await verifyVisualHtml(fragment, new AbortController().signal));
    const controller = new AbortController();
    const pending = verifyVisualHtml("<p>Cancel</p>", controller.signal);
    controller.abort();
    return {checks, stopped: await pending.catch(err => err.name), frames: document.querySelectorAll("iframe[inert]").length};
  });
  expect(result.checks).toEqual(["css","rule:import","css","tag:foreignObject","attribute:button.onclick","id:one",
    undefined, expect.stringMatching(/^script:ReferenceError:1:/), undefined]);
  expect(result.stopped).toBe("AbortError");
  expect(result.frames).toBe(0);
  expect(external).toEqual([]);
});
