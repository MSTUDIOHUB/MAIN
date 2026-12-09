import { expect, test, type Page } from "@playwright/test";

const firstPrompt = "请给我一句简短的问候。";
const followUp = "请把问候改成午后问候。";
const attachmentName = "greeting-notes.txt";
const knowledgeName = "问候资料";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ attachmentName, knowledgeName }) => {
    localStorage.clear();
    const requests: Array<{ body: string; finish: (text: string) => void }> = [];
    (window as any).__GLOBAL_CHAT_QUEUE_IO__ = {
      requests,
      finish: (index: number, text: string) => requests[index].finish(text),
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => 1,
      unregisterCallback() {},
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        if (command === "plugin:event|listen") return 1;
        if (command === "plugin:dialog|open") return [`/tmp/${attachmentName}`];
        if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
        if (command === "get_chat_temp_root") return "/tmp/e2e-chat-queue";
        if (command === "set_workspace_root") return args.path;
        if (command === "save_project_session") return args.session;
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
          let answer: string;
          if (body.includes("hidden semantic title generator")) {
            answer = JSON.stringify({ title: "问候测试", summary: "返回一句问候" });
          } else if (body.includes("Interpret MAIN's current user request.")) {
            answer = JSON.stringify({
              semantic: {
                objective: "按用户要求给出简短问候",
                workType: "answer",
                answerFormat: "answer",
                requiredCapabilities: [],
                forbiddenCapabilities: [],
                approvalRequiredCapabilities: [],
              },
              confidence: 0.95,
              needsUserChoice: false,
            });
          } else {
            answer = await new Promise<string>(finish => requests.push({ body, finish }));
          }
          const response = JSON.stringify({ output_text: answer });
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

async function finishModelCall(page: Page, index: number, text: string) {
  await page.evaluate(({ index, text }) => (window as any).__GLOBAL_CHAT_QUEUE_IO__.finish(index, text), { index, text });
}

async function visibleTurns(page: Page) {
  return page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot().visibleConversationTurns);
}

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
