import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }

    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
    let getProjectSkeletonCalls = 0;
    const requests: Array<{ hasTools: boolean; body: string }> = [];
    const readFileCalls: string[] = [];
    const listDirectoryCalls: string[] = [];
    const executionCommands: string[] = [];
    let executionQuestionAttempts = 0;
    const ingestedAttachments: Array<{
      sessionKey: string;
      sourcePath: string;
    }> = [];

    (window as any).__CLOUD_TOOL_PROTOCOL_TEST__ = {
      requests,
      readFileCalls,
      listDirectoryCalls,
      executionCommands,
      ingestedAttachments,
      get getProjectSkeletonCalls() {
        return getProjectSkeletonCalls;
      },
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= {
      unregisterListener: () => {},
    };

    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    internals.transformCallback = (callback: unknown) => {
      const id = callbackId++;
      callbacks.set(id, callback);
      return id;
    };
    internals.unregisterCallback = (id: number) => {
      callbacks.delete(Number(id));
    };
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };

    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen")
        return Number(args?.handler ?? callbackId++);
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "get_system_memory")
        return { total_gb: 32, available_gb: 24 };
      if (cmd === "set_workspace_root") return String(args?.path ?? "");
      if (cmd === "get_workspace_root") return "/tmp/e2e-cloud-tool-protocol";
      if (cmd === "shell_permission_preflight") {
        const command = String(args?.command ?? "");
        return {
          command,
          decision: "allow",
          source: "e2e",
          segmentDecisions: [{ command, decision: "allow", riskLevel: "low" }],
          riskLevel: "low",
          requiresApproval: false,
        };
      }
      if (cmd === "run_command" && new URLSearchParams(location.search).has("executionQuestion")) {
        const command = String(args?.command ?? "");
        executionCommands.push(command);
        return { command, stdout: "question-complete", stderr: "", exitCode: 0, timedOut: false,
          durationMs: 1, success: true, stdoutTruncated: false, stderrTruncated: false };
      }
      if (
        cmd === "list_all_session_snapshots" ||
        cmd === "list_legacy_session_files" ||
        cmd === "list_project_sessions" ||
        cmd === "rebuild_project_sessions_index"
      )
        return [];
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "load_project_session") return {};
      if (cmd === "get_file_metadata") {
        const path = String(args?.path ?? "");
        return { path, sizeBytes: 64, modifiedMs: 1 };
      }
      if (cmd === "get_project_skeleton") {
        getProjectSkeletonCalls += 1;
        return "README.md\nsrc/\n";
      }
      if (cmd === "ingest_attachment_file") {
        const sourcePath = String(args?.sourcePath ?? "");
        ingestedAttachments.push({
          sessionKey: String(args?.sessionKey ?? ""),
          sourcePath,
        });
        if (sourcePath === "/tmp/e2e-outside-main-debug.log") {
          return {
            path: ".MAIN-chat-attachments/outside-main-debug.log",
            workspace: "/tmp/e2e-chat-temp",
            originalPath: sourcePath,
            displayName: "outside-main-debug.log",
            sizeBytes: 64,
          };
        }
        throw new Error(`unsupported attachment: ${sourcePath}`);
      }
      if (cmd === "get_chat_temp_root") return "/tmp/e2e-chat-temp";
      if (cmd === "read_source_navigation") throw new Error("Command read_source_navigation not found");
      if (cmd === "glob_search") return [];
      if (cmd === "list_directory") {
        const path = String(args?.path ?? "");
        listDirectoryCalls.push(path);
        return [];
      }
      if (cmd === "read_file_window" || cmd === "read_file") {
        const path = String(args?.path ?? "");
        const scenario = new URL(window.location.href).searchParams.get(
          "e2eScenario",
        );
        const isExternalAttachment =
          (scenario === "local-file-read-approval" ||
            scenario === "global-chat-attachment-read") &&
          path === ".MAIN-chat-attachments/outside-main-debug.log" &&
          args?.workspace === "/tmp/e2e-chat-temp";
        if (isExternalAttachment) {
          readFileCalls.push(path);
          const content =
            scenario === "global-chat-attachment-read"
              ? "GLOBAL_ATTACHMENT_READ_OK: debug log line"
              : "LOCAL_FILE_READ_OK: debug log line";
          if (cmd === "read_file") return content;
          return {
            path,
            content,
            startLine: 1,
            endLine: 1,
            totalLines: 1,
            totalChars: content.length,
            returnedChars: content.length,
            truncated: false,
            contentVersion:
              scenario === "global-chat-attachment-read"
                ? "sha256-56f5a986597d14a1631438aaa26c4eb3bc435a17a17eeb6f976b46a2e83b4b18"
                : "sha256-bbeb9b7524b44f433aa6e1b39f8aeddd476f64e21846a2c4b243a15aee44e4d0",
          };
        }
        if (path === "README.md") {
          readFileCalls.push(path);
          const content = "# README\n\nfallback-ok\n";
          if (cmd === "read_file") return content;
          return {
            path,
            content,
            startLine: 1,
            endLine: 3,
            totalLines: 3,
            totalChars: content.length,
            returnedChars: content.length,
            truncated: false,
            contentVersion:
              "sha256-ff19f11929c18ff7a0d942a634a2b90c7a356bf5aa231b141acfec31950d5a98",
          };
        }
        throw new Error(`ENOENT: ${path}`);
      }

      if (cmd === "proxy_request") {
        // Match real IPC scheduling so multi-step Runtime requests yield to React.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        const scenario = new URL(window.location.href).searchParams.get(
          "e2eScenario",
        );
        const body = String(args?.body ?? "{}");
        const parsed = JSON.parse(body);
        const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        const executionQuestion = new URLSearchParams(location.search).has("executionQuestion");
        if (body.includes("hidden semantic title generator")) {
          return JSON.stringify({
            output_text: JSON.stringify({
              title: "外部日志读取",
              summary: "读取外部日志并确认标记",
            }),
          });
        }
        if (body.includes("Interpret MAIN's current user request.")) {
          // This fixture interprets the follow-up as a read-only answer about
          // the prior task. It must not inherit the old blocked Execute route.
          return JSON.stringify({
            output_text: JSON.stringify({
              semantic: {
                objective: executionQuestion ? "读取 README.md，询问输出用途，答复后运行 `printf question-complete` 并报告输出" : "读取 README.md 并说明当前检查结果",
                workType: executionQuestion ? "operate" : "answer",
                answerFormat: "answer",
                requiredCapabilities: executionQuestion ? ["workspace_read", "command"] : [],
                forbiddenCapabilities: [],
                approvalRequiredCapabilities: [],
              },
              confidence: 0.95,
              needsUserChoice: false,
            }),
          });
        }
        requests.push({ hasTools, body });

        if (executionQuestion) {
          const functionCall = (name: string, params: object) => ({
            type: "function_call", call_id: `${name}-${requests.length}`, name, arguments: JSON.stringify(params),
          });
          const run = () => functionCall("run_command", { command: "printf question-complete", description: "打印结果" });
          if (executionCommands.length) return JSON.stringify({ output_text: "命令已输出 question-complete。" });
          if (body.includes("用于发布记录")) return JSON.stringify({ output: [run()] });
          if (!readFileCalls.includes("README.md")) return JSON.stringify({ output: [functionCall("read_file", { path: "README.md", view: "source" })] });
          if (!parsed.tools?.some((tool: { name?: string }) => tool.name === "ask_user_questions")) {
            return JSON.stringify({ output: [functionCall("tool_search", { query: "ask_user_questions" })] });
          }
          const question = functionCall("ask_user_questions", { title: "确认输出用途", questions: [{ id: "use", prompt: "命令输出用于什么？", selectionMode: "text", options: [], required: true }] });
          executionQuestionAttempts += 1;
          return JSON.stringify({ output: executionQuestionAttempts === 1 ? [run(), question] : [question] });
        }

        if (scenario === "cloud-tool-fallback") {
          if (hasTools) {
            throw new Error(
              "HTTP 400: invalid_request_error unsupported parameter: 'tools'",
            );
          }
          if (readFileCalls.includes("README.md")) {
            return JSON.stringify({
              output_text: "已读取 README.md，确认包含 fallback-ok。",
            });
          }
          return JSON.stringify({
            output_text:
              '<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>',
          });
        }

        if (scenario === "progress-narration-tool-flow") {
          if (readFileCalls.includes("README.md")) {
            return JSON.stringify({
              output_text:
                "已确认 README.md 包含 fallback-ok，进度展示链路没有暴露原始工具协议。",
            });
          }
          return hasTools
            ? JSON.stringify({
                output: [
                  {
                    type: "function_call",
                    call_id: "progress-read",
                    name: "read_file",
                    arguments: JSON.stringify({ path: "README.md" }),
                  },
                ],
              })
            : JSON.stringify({
                output_text:
                  '<runtime-v2-tools>{"toolCalls":[{"id":"progress-read","name":"read_file","arguments":{"path":"README.md"}}]}</runtime-v2-tools>',
              });
        }

        if (scenario === "ordinary-continue-new-turn") {
          // This follow-up is admitted as a reply about the previous turn.
          return JSON.stringify({ output_text: "已在新回合继续处理旧任务上下文。" });
        }

        if (scenario === "local-file-read-approval") {
          if (
            readFileCalls.includes(
              ".MAIN-chat-attachments/outside-main-debug.log",
            )
          ) {
            return JSON.stringify({
              output_text: "已读取外部日志，确认包含 LOCAL_FILE_READ_OK。",
            });
          }
          return hasTools
            ? JSON.stringify({
                output: [
                  {
                    type: "function_call",
                    call_id: "external-local-file-read",
                    name: "read_file",
                    arguments: JSON.stringify({
                      path: "/tmp/e2e-outside-main-debug.log",
                    }),
                  },
                ],
              })
            : JSON.stringify({
                output_text:
                  '<runtime-v2-tools>{"toolCalls":[{"id":"external-local-file-read","name":"read_file","arguments":{"path":"/tmp/e2e-outside-main-debug.log"}}]}</runtime-v2-tools>',
              });
        }

        if (scenario === "global-chat-tool-scope") {
          return JSON.stringify({ output_text: "全局聊天未使用项目工具。" });
        }

        if (scenario === "global-chat-attachment-read") {
          if (
            readFileCalls.includes(
              ".MAIN-chat-attachments/outside-main-debug.log",
            )
          ) {
            return JSON.stringify({
              output_text: "已读取附件，确认包含 GLOBAL_ATTACHMENT_READ_OK。",
            });
          }
          return hasTools
            ? JSON.stringify({
                output: [
                  {
                    type: "function_call",
                    call_id: "global-attachment-read",
                    name: "read_file",
                    arguments: JSON.stringify({
                      path: ".MAIN-chat-attachments/outside-main-debug.log",
                    }),
                  },
                ],
              })
            : JSON.stringify({
                output_text:
                  '<runtime-v2-tools>{"toolCalls":[{"id":"global-attachment-read","name":"read_file","arguments":{"path":".MAIN-chat-attachments/outside-main-debug.log"}}]}</runtime-v2-tools>',
              });
        }

        return JSON.stringify({ output_text: "ok" });
      }

      return null;
    };
  });
});

test("a natural-language check-in pauses Execute after reading, then resumes the same turn", async ({ page }) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback&executionQuestion=1");
  await expect(page.getByText("E2E Cloud Tool Fallback", { exact: true })).toBeVisible();
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("执行 `printf question-complete` 并报告输出。执行前先读取 README.md，然后问我命令输出用于什么，收到答复后再运行。");
  await page.getByTestId("composer-send-button").click();
  await expect.poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot().conversationTurns)).toBe(1);

  const questionnaire = page.getByTestId("structured-user-questionnaire");
  await expect(questionnaire.getByTestId("structured-question-prompt")).toContainText("命令输出用于什么？");
  const turnId = await page.locator("section[data-turn-id]").getAttribute("data-turn-id");
  const runningFacts = () => page.evaluate(() => {
    const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
    return { readFileCalls: probe.readFileCalls, commands: probe.executionCommands,
      correctedBatch: probe.requests.some((request: { body: string }) => request.body.includes("question_requires_isolated_call")) };
  });
  await expect.poll(runningFacts).toEqual({ readFileCalls: ["README.md"], commands: [], correctedBatch: true });
  await questionnaire.locator("textarea").fill("用于发布记录");
  await questionnaire.getByRole("button", { name: "确认并继续" }).click();

  await expect(page.getByText("命令已输出 question-complete。", { exact: true })).toBeVisible();
  await expect(page.locator("section[data-turn-id]")).toHaveCount(1);
  await expect(page.locator(`section[data-turn-id='${turnId}']`).getByTestId("user-question-answer-history")).toContainText("用于发布记录");
  await expect.poll(runningFacts).toEqual({ readFileCalls: ["README.md"], commands: ["printf question-complete"], correctedBatch: true });
});

test("cloud Responses falls back from native tools to the Runtime v2 text envelope", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");

  const sent = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.sendCloudMessage?.(),
  );
  expect(sent).toBe(true);

  await expect(
    page.getByText("已读取 README.md，确认包含 fallback-ok。"),
  ).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const requests = (probe?.requests || []) as Array<{ hasTools: boolean; body: string }>;
        const nativeIndex = requests.findIndex(request => request.hasTools);
        return {
          attemptedNativeTools: nativeIndex >= 0,
          retriedWithTextEnvelope: nativeIndex >= 0 && requests.slice(nativeIndex + 1).some(request =>
            !request.hasTools && request.body.includes("[runtime-v2 allowed tool catalog]") && request.body.includes("read_file")),
          readFileCalls: probe?.readFileCalls || [],
        };
      }),
    )
    .toEqual({
      attemptedNativeTools: true,
      retriedWithTextEnvelope: true,
      readFileCalls: ["README.md"],
    });
});

test("Composer shows the latest owned Turn's reported usage separately from its context estimate", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  const model = page.locator(".main-conversation-header").getByTestId("model-settings-button");
  await expect(model).toContainText("云端 · E2E Cloud");
  await expect(model).toHaveAttribute("title", "e2e-cloud-model");
  const trigger = page.getByTestId("composer-cloud-usage-trigger");
  const tooltip = page.getByTestId("composer-cloud-usage-tooltip");
  const localUsage = page.getByTestId("composer-local-context-usage");
  const context = page.getByTestId("composer-context-estimate");
  const api = page.getByTestId("composer-turn-api-usage");
  const apiDetails = page.getByTestId("composer-turn-api-usage-details");

  await expect(trigger).toBeVisible();
  await expect(localUsage).toHaveCount(0);
  await expect(tooltip).toHaveCount(0);

  await trigger.hover();
  await expect(tooltip).toBeVisible();
  await expect(context).toHaveText(/预估上下文\s*≈[\d,]+ tokens/);
  await expect(api).toHaveText(/本轮 API\s*—/);
  await expect(tooltip.locator(".composer-usage-column")).toHaveCount(2);
  await expect(tooltip.locator(".composer-usage-bar")).toHaveCount(0);
  await expect(tooltip).not.toContainText("上限");

  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
  await page.mouse.move(0, 0);

  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const usage = ((window as any).__USAGE_RECEIPTS__ = { completed: 0, failed: 0 });
    internals.invoke = async (command: string, args: unknown) => {
      try {
        const response = await invoke(command, args);
        if (command !== "proxy_request") return response;
        usage.completed++;
        return JSON.stringify({
          ...JSON.parse(response),
          usage: { input_tokens: 1000, output_tokens: 25, total_tokens: 1025,
            input_tokens_details: { cached_tokens: 800 } },
        });
      } catch (error) {
        if (command === "proxy_request") usage.failed++;
        throw error;
      }
    };
  });

  expect(await page.evaluate(() => (window as any).__CODELY_E2E__?.sendCloudMessage?.())).toBe(true);
  await expect(page.getByText("已读取 README.md，确认包含 fallback-ok。")).toBeVisible();
  await expect.poll(async () => {
    const { completed, failed } = await page.evaluate(() => (window as any).__USAGE_RECEIPTS__);
    return completed >= 2 && failed > 0;
  }).toBe(true);

  await expect(page.getByTestId("composer-send-button")).toBeVisible();
  await page.mouse.move(0, 0);
  await trigger.hover();
  await expect(tooltip).toBeVisible();
  const { completed } = await page.evaluate(() => (window as any).__USAGE_RECEIPTS__);
  await expect(api).toHaveText(new RegExp(`本轮 API.*部分.*${(completed * 1025).toLocaleString("zh-CN")} tokens`));
  await expect(apiDetails).toContainText(`缓存命中输入 ${(completed * 800).toLocaleString("zh-CN")}`);
  await expect(apiDetails).toContainText(/次请求未回报用量/);
  await expect(context).toHaveText(/预估上下文\s*≈[\d,]+ tokens/);
  await tooltip.hover();
  await expect(tooltip).toBeVisible();

  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__?.setThemeMode?.(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await trigger.hover();
    await expect(tooltip).toBeVisible();
    await tooltip.locator(".composer-usage-card").screenshot({ path: testInfo.outputPath(`composer-usage-${theme}.png`) });
  }

  await page.mouse.move(0, 0);
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setActiveProfile?.("local"));
  await expect(model).not.toHaveAttribute("title", "e2e-cloud-model");
  await expect(model).toBeVisible();
  await expect(trigger).toHaveCount(0);
  await expect(tooltip).toHaveCount(0);
  await expect(localUsage).toBeVisible();
  await expect(localUsage).toHaveText("");

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setActiveProfile?.("cloud"));
  await expect(model).toHaveAttribute("title", "e2e-cloud-model");
  await page.getByTestId("sidebar-workspace-more").first().click();
  await page.getByTestId("workspace-new-session").click();
  await trigger.hover();
  await expect(tooltip).toBeVisible();
  await expect(api).toHaveText(/本轮 API\s*—/);
});

test("the composer controls cloud thinking without changing the model or draft", async ({ page }) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  const model = page.locator(".main-conversation-header").getByTestId("model-settings-button");
  const input = page.getByTestId("composer-textarea");
  const toolbar = page.getByTestId("composer-input-toolbar");
  const trigger = toolbar.getByTestId("composer-reasoning-trigger");
  await input.fill("保留这条草稿");
  await trigger.click();
  const panel = toolbar.getByTestId("composer-reasoning-panel");
  await panel.getByTestId("composer-reasoning-effort-high").click();
  await expect(trigger).toHaveText("High");
  await panel.getByRole("button", { name: "关闭思考" }).click();
  await expect(panel.getByRole("button", { name: "开启思考" })).toHaveAttribute("aria-pressed", "false");
  await panel.getByRole("button", { name: "开启思考" }).click();
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveText("High");
  await expect(trigger).toBeFocused();
  await expect(model).toHaveAttribute("title", "e2e-cloud-model");
  await expect(input).toHaveValue("保留这条草稿");
});

test("Composer shows local context figures only when the ring is hovered or focused", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  const cloudUsage = page.getByTestId("composer-cloud-usage-trigger");
  await cloudUsage.hover();
  await expect(page.getByTestId("composer-context-estimate")).toHaveText(/预估上下文\s*≈[\d,]+ tokens/);
  await expect(page.getByTestId("composer-turn-api-usage")).toHaveText(/本轮 API\s*—/);
  await page.mouse.move(0, 0);
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setActiveProfile?.("local"));
  const localUsage = page.getByTestId("composer-local-context-usage");
  const localTooltip = page.getByTestId("composer-local-context-tooltip");

  await expect(localUsage).toBeVisible();
  await expect(localUsage).toHaveText("");
  await expect(localUsage).toHaveAccessibleName("本地上下文用量");
  await expect(localTooltip).toHaveCount(0);

  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__?.setThemeMode?.(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await localUsage.hover();
    await expect(localTooltip.getByTestId("composer-local-context-percent")).toHaveText(/^\d+(?:\.\d)?%$/);
    await expect(localTooltip.getByTestId("composer-context-estimate")).toHaveText(/^上限 [\d,]+$/);
    await expect(page.getByTestId("composer-turn-api-usage")).toHaveCount(0);
    await localTooltip.locator(":scope > div").screenshot({ path: testInfo.outputPath(`composer-local-context-${theme}.png`) });
    await page.mouse.move(0, 0);
    await expect(localTooltip).toHaveCount(0);
  }

  await localUsage.focus();
  await expect(localTooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(localTooltip).toHaveCount(0);
});

test("tool flow shows progress narration without exposing raw protocol", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=progress-narration-tool-flow");

  const sent = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.sendCloudMessage?.(
      "请读取 README.md 并确认是否包含 fallback-ok。",
    ),
  );
  expect(sent).toBe(true);

  await expect(
    page.getByText("已确认 README.md 包含 fallback-ok"),
  ).toBeVisible();
  await expect(page.locator("body")).not.toContainText("<tool_use>");
  await expect(page.locator("body")).not.toContainText('"toolName"');
  await expect(page.locator("body")).not.toContainText("<analysis>");
  const processDisclosure = page.getByTestId("turn-process-archive-toggle");
  await expect(processDisclosure).toBeVisible();
  await expect(processDisclosure).toHaveAttribute("aria-expanded", "false");
  await processDisclosure.click();
  await expect(processDisclosure).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByText("已确认 README.md 包含 fallback-ok"),
  ).toBeVisible();
  await expect(
    page.getByTestId("turn-archive-step").filter({ hasText: "README.md" }),
  ).toBeVisible();
  await expect(page.getByTestId("read-context-group-summary")).toHaveCount(0);
});

test("global chat without explicit files does not expose workspace tools", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=global-chat-tool-scope");
  await page.getByTitle("新建聊天", { exact: true }).click();
  await page.getByTestId("composer-textarea").fill("这是全局聊天，请直接回答一个普通问题。");
  await page.getByTestId("composer-send-button").click();

  await expect(
    page
      .getByTestId("chat-scroll-container")
      .getByText("全局聊天未使用项目工具。"),
  ).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const requests = probe?.requests || [];
        const latest = [...requests].reverse()[0];
        if (!latest) return null;
        const parsed = JSON.parse(latest.body || "{}");
        const names = (parsed.tools || [])
          .map((tool: any) => tool?.name || tool?.function?.name)
          .filter(Boolean);
        const workspaceToolNames = [
          "get_project_skeleton",
          "list_directory",
          "glob_search",
          "grep_search",
          "repo_map_status",
          "repo_map_search",
          "repo_map_context",
          "repo_map_files",
          "repo_map_impact",
          "get_file_outline",
          "index_workspace_documents",
          "write_file",
          "replace_in_file",
          "apply_patch",
          "delete_workspace_path",
          "run_command",
          "execute_command",
          "send_pty_input",
          "browser_evaluate",
        ];
        return {
          names,
          providerRequests: requests.length,
          latestUserContent: [...(parsed.input || [])].reverse().find((item: any) => item.role === "user")?.content,
          leakedWorkspaceTools: names.filter((name: string) =>
            workspaceToolNames.includes(name),
          ),
          listDirectoryCalls: probe?.listDirectoryCalls || [],
          getProjectSkeletonCalls: probe?.getProjectSkeletonCalls || 0,
          bodyHasFakeWorkspace: String(latest.body || "").includes(
            "/tmp/e2e-global-chat-tool-scope",
          ),
        };
      }),
    )
    .toEqual({
      names: [],
      providerRequests: 1,
      latestUserContent: "这是全局聊天，请直接回答一个普通问题。",
      leakedWorkspaceTools: [],
      listDirectoryCalls: [],
      getProjectSkeletonCalls: 0,
      bodyHasFakeWorkspace: false,
    });
});

test("global chat with an attachment only exposes attachment reads and tool discovery", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=global-chat-attachment-read");

  // E2E scenario controls are installed from the app mount effect. Wait for
  // the bridge rather than treating a just-completed navigation as proof that
  // React has committed the scenario, which made this direct call flaky.
  await expect
    .poll(async () =>
      page.evaluate(
        () => typeof (window as any).__CODELY_E2E__?.sendCloudMessage,
      ),
    )
    .toBe("function");

  const sent = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.sendCloudMessage?.(
      "请读取附件并确认标记。",
    ),
  );
  expect(sent).toBe(true);

  await expect(
    page
      .getByTestId("chat-scroll-container")
      .getByText("已读取附件，确认包含 GLOBAL_ATTACHMENT_READ_OK。"),
  ).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const requests = probe?.requests || [];
        const toolNameSets = requests
          .filter((request: any) => request.hasTools)
          .map((request: any) => {
            const parsed = JSON.parse(request.body || "{}");
            return (parsed.tools || [])
              .map((tool: any) => tool?.name || tool?.function?.name)
              .filter(Boolean);
          });
        if (toolNameSets.length === 0) return null;
        // Specialized document readers are discovered progressively. A plain
        // log attachment starts with its exact reader and catalog discovery.
        const allowedAttachmentReadTools = ["read_file", "tool_search"];
        const names = [...new Set(toolNameSets.flat())];
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        return {
          names: [...names].sort(),
          onlyAttachmentReadTools: toolNameSets.every(
            (requestNames: string[]) =>
              requestNames.length === allowedAttachmentReadTools.length &&
              requestNames.every((name: string) =>
                allowedAttachmentReadTools.includes(name),
              ),
          ),
          ingestedAttachments: probe?.ingestedAttachments || [],
          readFileCalls: probe?.readFileCalls || [],
          listDirectoryCalls: probe?.listDirectoryCalls || [],
          getProjectSkeletonCalls: probe?.getProjectSkeletonCalls ?? -1,
          visibleFinalCount: snapshot?.visibleFinalCount,
          resultKind: snapshot?.currentTurnResultKind,
        };
      }),
    )
    .toEqual({
      names: ["read_file", "tool_search"],
      onlyAttachmentReadTools: true,
      ingestedAttachments: [
        {
          sessionKey: "__MAIN_GLOBAL_CHAT__:999517",
          sourcePath: "/tmp/e2e-outside-main-debug.log",
        },
      ],
      readFileCalls: [".MAIN-chat-attachments/outside-main-debug.log"],
      listDirectoryCalls: [],
      getProjectSkeletonCalls: 0,
      visibleFinalCount: 1,
      resultKind: "success",
    });
});

test("ordinary continue after a canonical blocked execute terminal starts a new visible turn", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=ordinary-continue-new-turn");

  const previousTurnId = "e2e-ordinary-continue-previous-turn";
  await expect
    .poll(async () =>
      page.evaluate((turnId) => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const previousTurn = snapshot?.visibleConversationTurns?.find(
          (turn: any) => turn.id === turnId,
        );
        return {
          conversationTurns: snapshot?.conversationTurns,
          currentTurnId: snapshot?.currentTurnId,
          previousStatus: previousTurn?.status,
          previousRuntimeStatus: previousTurn?.runtimeStatus,
          previousResultKind: previousTurn?.resultKind,
          previousBlockCount: previousTurn?.blockCount,
        };
      }, previousTurnId),
    )
    .toEqual({
      conversationTurns: 1,
      currentTurnId: previousTurnId,
      previousStatus: "done",
      previousRuntimeStatus: "completed",
      previousResultKind: "blocked",
      previousBlockCount: 3,
    });

  // Natural workspace submissions enter through Composer so the semantic
  // preflight receives the real durable Turn/FIFO ownership claim.
  await page.getByRole("textbox").fill("继续");
  await page.getByTestId("composer-send-button").click();

  await expect
    .poll(
      async () =>
        page.evaluate((turnId) => {
          const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
          const turns = snapshot?.visibleConversationTurns || [];
          const previousTurn = turns.find((turn: any) => turn.id === turnId);
          const newTurn = turns.find((turn: any) => turn.id !== turnId);
          const userBlocks = (snapshot?.taskBlockSummaries || []).filter(
            (block: any) => block.type === "user",
          );
          return {
            conversationTurns: snapshot?.conversationTurns,
            currentTurnStatus: snapshot?.currentTurnStatus,
            currentTurnResultKind: snapshot?.currentTurnResultKind,
            currentTurnIsNew: snapshot?.currentTurnId !== turnId,
            previousBlockCount: previousTurn?.blockCount,
            newTurnIntent: newTurn?.intent,
            continueUserOnNewTurn: userBlocks.filter(
              (block: any) =>
                block.turnId !== turnId && block.content === "继续",
            ).length,
            continueUserOnPreviousTurn: userBlocks.filter(
              (block: any) =>
                block.turnId === turnId && block.content === "继续",
            ).length,
            hasBlockedConclusion: (snapshot?.agentTexts || []).some(
              (text: string) => String(text || "").includes("结果受到阻塞"),
            ),
            agentTexts: snapshot?.agentTexts || [],
          };
        }, previousTurnId),
      { timeout: 20_000 },
    )
    .toEqual({
      conversationTurns: 2,
      currentTurnStatus: "done",
      currentTurnResultKind: "success",
      currentTurnIsNew: true,
      previousBlockCount: 3,
      newTurnIntent: "respond",
      continueUserOnNewTurn: 1,
      continueUserOnPreviousTurn: 0,
      hasBlockedConclusion: false,
      agentTexts: expect.any(Array),
    });

  const turnSections = page.locator("section[data-turn-id]");
  await expect(turnSections).toHaveCount(2);
  await expect(page.getByTestId("turn-boundary-divider")).toHaveCount(1);
  const previousSection = page.locator(
    `section[data-turn-id='${previousTurnId}']`,
  );
  await expect(previousSection).toHaveAttribute(
    "data-turn-presentation",
    "blocked",
  );
  await expect(previousSection).toContainText("请修复 README 检查链路并验证");
  await expect(
    previousSection,
  ).toContainText("我已经定位到 README 检查链路");

  const continuedTurnId = await page.evaluate(
    () => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnId ?? "",
  );
  const continuedSection = page.locator(
    `section[data-turn-id='${continuedTurnId}']`,
  );
  await expect(continuedSection).toHaveAttribute(
    "data-turn-presentation",
    "ordinary",
  );
  await expect(continuedSection.getByTestId("turn-state-anchor")).toHaveCount(
    1,
  );
  await expect(continuedSection).toContainText("继续");
  await expect(continuedSection).toContainText("已在新回合继续处理旧任务上下文");

  const dividerColors: string[] = [];
  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate(
      (themeMode) => (window as any).__CODELY_E2E__?.setThemeMode?.(themeMode),
      mode,
    );
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    const color = await page.getByTestId("turn-boundary-divider").evaluate(
      (node) => getComputedStyle(node).backgroundColor,
    );
    expect(color).not.toBe("rgba(0, 0, 0, 0)");
    expect(color).not.toBe("transparent");
    dividerColors.push(color);
  }
  expect(new Set(dividerColors).size).toBeGreaterThan(1);
});

test("workspace-external local file reads request approval before ingesting and reading", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=local-file-read-approval");

  const sent = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.sendCloudMessage?.(
      "请读取外部日志 /tmp/e2e-outside-main-debug.log。",
    ),
  );
  expect(sent).toBe(true);

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const toolNames = snapshot?.toolNames || [];
        const readIndex = toolNames.lastIndexOf("read_file");
        const request = snapshot?.activeActionRequest;
        return {
          agentStatus: snapshot?.agentStatus,
          pendingRead:
            readIndex >= 0
              ? {
                  target: snapshot?.toolTargets?.[readIndex],
                  status: snapshot?.toolStatuses?.[readIndex],
                }
              : null,
          exactActionRequest:
            request?.kind === "tool_permission" &&
            request?.status === "pending" &&
            request?.toolName === "read_file" &&
            request?.target === "/tmp/e2e-outside-main-debug.log" &&
            request?.taskId === snapshot?.pendingReviewTaskId &&
            typeof request?.toolCallId === "string" &&
            request.toolCallId.length > 0,
          ingested: probe?.ingestedAttachments || [],
          readFileCalls: probe?.readFileCalls || [],
        };
      }),
    )
    .toEqual({
      agentStatus: "pending_review",
      pendingRead: {
        target: "/tmp/e2e-outside-main-debug.log",
        status: "pending",
      },
      exactActionRequest: true,
      ingested: [],
      readFileCalls: [],
    });

  await page
    .getByTestId("execution-capsule-tool-review")
    .getByRole("button", { name: "批准此请求", exact: true })
    .click();

  await expect(
    page.getByText("已读取外部日志，确认包含 LOCAL_FILE_READ_OK。"),
  ).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const toolNames = snapshot?.toolNames || [];
        const readIndex = toolNames.lastIndexOf("read_file");
        return {
          agentStatus: snapshot?.agentStatus,
          readToolStatus:
            readIndex >= 0 ? snapshot?.toolStatuses?.[readIndex] : null,
          activeActionRequest: snapshot?.activeActionRequest,
          pendingReviewTaskId: snapshot?.pendingReviewTaskId,
          resultKind: snapshot?.currentTurnResultKind,
          visibleFinalCount: snapshot?.visibleFinalCount,
          ingested: probe?.ingestedAttachments || [],
          readFileCalls: probe?.readFileCalls || [],
        };
      }),
    )
    .toEqual({
      agentStatus: "idle",
      readToolStatus: "executed",
      activeActionRequest: null,
      pendingReviewTaskId: null,
      resultKind: "success",
      visibleFinalCount: 1,
      ingested: [
        {
          sessionKey: "/tmp/e2e-local-file-read-approval:999506",
          sourcePath: "/tmp/e2e-outside-main-debug.log",
        },
      ],
      readFileCalls: [".MAIN-chat-attachments/outside-main-debug.log"],
    });
});

test("workspace-external local file read rejection fails without ingesting or reading", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=local-file-read-approval");

  const sent = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.sendCloudMessage?.(
      "请读取外部日志 /tmp/e2e-outside-main-debug.log。",
    ),
  );
  expect(sent).toBe(true);

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const toolNames = snapshot?.toolNames || [];
        const readIndex = toolNames.lastIndexOf("read_file");
        const request = snapshot?.activeActionRequest;
        return {
          agentStatus: snapshot?.agentStatus,
          pendingRead:
            readIndex >= 0
              ? {
                  target: snapshot?.toolTargets?.[readIndex],
                  status: snapshot?.toolStatuses?.[readIndex],
                }
              : null,
          exactActionRequest:
            request?.kind === "tool_permission" &&
            request?.status === "pending" &&
            request?.toolName === "read_file" &&
            request?.target === "/tmp/e2e-outside-main-debug.log" &&
            request?.taskId === snapshot?.pendingReviewTaskId &&
            typeof request?.toolCallId === "string" &&
            request.toolCallId.length > 0,
          ingested: probe?.ingestedAttachments || [],
          readFileCalls: probe?.readFileCalls || [],
        };
      }),
    )
    .toEqual({
      agentStatus: "pending_review",
      pendingRead: {
        target: "/tmp/e2e-outside-main-debug.log",
        status: "pending",
      },
      exactActionRequest: true,
      ingested: [],
      readFileCalls: [],
    });

  await page
    .getByTestId("execution-capsule-tool-review")
    .getByRole("button", { name: "拒绝", exact: true })
    .click();
  await expect(
    page
      .getByTestId("chat-scroll-container")
      .getByText(/未读取.*e2e-outside-main-debug\.log.*本轮未导入或读取该文件/),
  ).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const probe = (window as any).__CLOUD_TOOL_PROTOCOL_TEST__;
        const toolNames = snapshot?.toolNames || [];
        const readIndex = toolNames.lastIndexOf("read_file");
        const visibleText = document.body.innerText;
        return {
          agentStatus: snapshot?.agentStatus,
          readToolStatus:
            readIndex >= 0 ? snapshot?.toolStatuses?.[readIndex] : null,
          activeActionRequest: snapshot?.activeActionRequest,
          pendingReviewTaskId: snapshot?.pendingReviewTaskId,
          resultKind: snapshot?.currentTurnResultKind,
          visibleFinalCount: snapshot?.visibleFinalCount,
          canonicalOutcome: (snapshot?.agentTexts || []).some(
            (text: string) =>
              text.includes("未读取 `/tmp/e2e-outside-main-debug.log`") &&
              text.includes("本轮未导入或读取该文件"),
          ),
          rawErrorVisible:
            /TOOL_ERROR|RUNTIME_V2_PERMISSION_|Reading a local file outside the workspace requires/i.test(
              visibleText,
            ),
          ingested: probe?.ingestedAttachments || [],
          readFileCalls: probe?.readFileCalls || [],
        };
      }),
    )
    .toEqual({
      agentStatus: "idle",
      readToolStatus: "rejected",
      activeActionRequest: null,
      pendingReviewTaskId: null,
      resultKind: "blocked",
      visibleFinalCount: 1,
      canonicalOutcome: true,
      rawErrorVisible: false,
      ingested: [],
      readFileCalls: [],
    });
});
