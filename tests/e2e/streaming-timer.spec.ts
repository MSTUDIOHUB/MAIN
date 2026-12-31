import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }
    window.confirm = () => true;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen") return 1;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "plugin:dialog|message") return "OK";
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "save_project_session") {
        const capture = ((window as any).__COMPOSER_PREFERENCE_E2E__ ??= { savedSessions: [] });
        capture.savedSessions.push(JSON.parse(JSON.stringify(args?.session ?? null)));
        return args?.session ?? null;
      }
      if (["list_project_sessions", "list_all_session_snapshots", "list_legacy_session_files"].includes(cmd)) return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      return null;
    };
  });
});

test("ordinary running workspace turn keeps its Turn header while streaming", async ({ page }) => {
  await page.goto("/?e2eScenario=streaming-timer");

  await expect(page.getByTestId("turn-state-anchor")).toHaveCount(1);
  await expect(page.getByTestId("turn-state-anchor")).toContainText("计时器回归流");
  await expect(page.getByText("请检查计时器是否正常增长。")).toBeVisible();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
});

test("stopping a running Turn atomically projects one canceled conclusion and restores the send control", async ({ page }) => {
  await page.goto("/?e2eScenario=streaming-timer");

  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await page.getByTestId("composer-stop-button").click();

  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
  await expect(page.getByTestId("composer-send-button")).toBeVisible();
  await expect(
    page.getByTestId("turn-state-anchor").getByText("已取消", { exact: true }),
  ).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    return {
      isGenerating: snapshot?.isGenerating,
      agentStatus: snapshot?.agentStatus,
      turnStatus: snapshot?.turnStatus,
      turnResultKind: snapshot?.turnResultKind,
      canceledRunConclusions: snapshot?.canceledRunConclusions,
      turnConclusions: snapshot?.turnConclusions,
      visibleFinals: snapshot?.visibleFinals,
    };
  })).toEqual({
    isGenerating: false,
    agentStatus: "idle",
    turnStatus: "done",
    turnResultKind: "canceled",
    canceledRunConclusions: 1,
    turnConclusions: 1,
    visibleFinals: 1,
  });
});

test("stopping a workspace Turn restores all queued messages to the current draft in FIFO order", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");

  const stop = page.getByTestId("composer-stop-button");
  const queue = page.getByTestId("composer-queued-message");
  const textarea = page.getByTestId("composer-textarea");
  const turnHeaders = page.getByTestId("turn-state-anchor");
  const first = "请再检查恢复后的输入焦点。";
  const second = "请补充错误提示的验证结果。";
  const draft = "我还没写完这条草稿。";
  await expect(stop).toBeVisible();
  for (const prompt of [first, second]) {
    await textarea.fill(prompt);
    await textarea.press("Enter");
    await expect(textarea).toHaveValue("");
    await expect(queue).toContainText(prompt);
    await expect(turnHeaders.filter({ hasText: prompt })).toContainText("已排队");
  }
  const queuedTurnIds = await page.evaluate(() => (window as any).__CODELY_E2E__.getSnapshot()
    .workspaceTurnQueueEntries.map((entry: { turnId: string }) => entry.turnId));
  expect(queuedTurnIds).toHaveLength(2);

  await textarea.fill(draft);
  await stop.click();
  await expect(turnHeaders).toHaveCount(1);
  await expect(turnHeaders.filter({ hasText: "运行中输入体验" })).toContainText("已取消");
  await expect(queue).toHaveCount(0);
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(nextTheme => (window as any).__CODELY_E2E__.setThemeMode(nextTheme), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(textarea).toBeVisible();
    await expect(textarea).toHaveValue([draft, first, second].join("\n\n"));
    await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  }
  await expect(page.getByTestId("user-message-content")).toHaveText(["请检查运行中输入体验。"]);

  await expect.poll(() => page.evaluate(async (queuedTurnIds: string[]) => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    return {
      retainedProvisionalTurns: state.conversationTurns.filter(turn => queuedTurnIds.includes(turn.id)).length,
      dispatchedTurns: state.runtimeEvents.filter(event => event.type === "run.started" && queuedTurnIds.includes(event.turnId)).length,
      queueCount: state.workspaceTurnQueue?.entries.length ?? 0,
    };
  }, queuedTurnIds)).toEqual({ retainedProvisionalTurns: 0, dispatchedTurns: 0, queueCount: 0 });
});

test("workspace Stop restores a message whose queue admission is still saving", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");
  const prompt = "等保存排队记录后再检查结果。";
  const textarea = page.getByTestId("composer-textarea");
  const stop = page.getByTestId("composer-stop-button");
  const queue = page.getByTestId("composer-queued-message");
  await expect(stop).toBeVisible();
  await page.evaluate(text => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const nativeInvoke = internals.invoke;
    const probe = (window as any).__PENDING_WORKSPACE_ADMISSION__ = { release: null, turnId: null };
    internals.invoke = async (command: string, args: any) => {
      const pending = command === "save_project_session" && args?.session?.runtimeSnapshot?.workspaceTurnQueue?.entries
        .find((entry: any) => entry.status === "persisting" && entry.instruction.payload.text === text);
      if (pending && !probe.release) {
        probe.turnId = pending.receipt.turnId;
        await new Promise<void>(release => { probe.release = release; });
      }
      return nativeInvoke(command, args);
    };
  }, prompt);

  await textarea.fill(prompt);
  await textarea.press("Enter");
  await expect.poll(() => page.evaluate(() => typeof (window as any).__PENDING_WORKSPACE_ADMISSION__.release)).toBe("function");
  try {
    await expect(queue).toContainText(prompt);
    await stop.click();
  } finally {
    await page.evaluate(() => (window as any).__PENDING_WORKSPACE_ADMISSION__.release());
  }

  await expect(queue).toHaveCount(0);
  await expect(textarea).toHaveValue(prompt);
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  await expect(page.getByTestId("turn-state-anchor")).toHaveCount(1);
  await expect(page.getByTestId("turn-state-anchor")).toContainText("已取消");
  expect(await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const turnId = (window as any).__PENDING_WORKSPACE_ADMISSION__.turnId;
    return useAppStore.getState().runtimeEvents.some(event => event.type === "run.started" && event.turnId === turnId);
  })).toBe(false);
});

async function openWorkspaceWithHeldModel(page: Page) {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const nativeInvoke = internals.invoke;
    const requests: Array<{ body: string; finish: (text: string) => void }> = [];
    (window as any).__WORKSPACE_FIFO_PROVIDER__ = requests;
    internals.invoke = async (command: string, args: Record<string, unknown> = {}) => {
      if (command !== "proxy_request" && command !== "proxy_request_detailed") return nativeInvoke(command, args);
      const body = String(args.body || "");
      let answer: string;
      if (body.includes("Interpret MAIN's current user request.")) {
        answer = JSON.stringify({
          title: "回应测试",
          semantic: {
            objective: "按用户要求给出简短问候", workType: "answer", answerFormat: "answer",
            requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [],
          },
          confidence: 0.95, needsUserChoice: false,
        });
      } else if (body.includes("hidden semantic title generator")) {
        answer = JSON.stringify({ title: "回应测试", summary: "给出简短问候" });
      } else {
        answer = await new Promise<string>(finish => requests.push({ body, finish }));
      }
      const response = JSON.stringify({ output_text: answer });
      return command === "proxy_request_detailed" ? { status: 200, body: response } : response;
    };
  });
}

test("natural workspace completion still dispatches queued Turns in FIFO order", async ({ page }) => {
  await openWorkspaceWithHeldModel(page);
  const textarea = page.getByTestId("composer-textarea");
  const queue = page.getByTestId("composer-queued-message");
  const prompts = ["请给我一句早晨问候。", "请给我一句午后问候。", "请给我一句晚间问候。"];
  const results = ["早上好！", "下午好！", "晚上好！"];
  const providerRequests = () => page.evaluate(() => (window as any).__WORKSPACE_FIFO_PROVIDER__.map((request: { body: string }) => {
    const input = JSON.parse(request.body).input as Array<{ role: string; content: unknown }>;
    return JSON.stringify(input.findLast(message => message.role === "user")?.content);
  }));

  await textarea.fill(prompts[0]);
  await page.getByTestId("composer-send-button").click();
  await expect.poll(providerRequests).toEqual([expect.stringContaining(prompts[0])]);
  for (const prompt of prompts.slice(1)) {
    await textarea.fill(prompt);
    await textarea.press("Enter");
    await expect(textarea).toHaveValue("");
    await expect(queue).toContainText(prompt);
  }
  await expect(page.getByTestId("user-message-content")).toHaveText(prompts);
  for (const [index, result] of results.entries()) {
    await expect.poll(providerRequests).toEqual(prompts.slice(0, index + 1).map(prompt => expect.stringContaining(prompt)));
    await page.evaluate(({ index, result }) => (window as any).__WORKSPACE_FIFO_PROVIDER__[index].finish(result), { index, result });
    await expect(page.getByTestId("assistant-final").filter({ hasText: result })).toHaveCount(1);
  }
  await expect(queue).toHaveCount(0);
});

test("queue actions target one receipt, preserve the draft and only dispatch retained or resubmitted text", async ({ page }) => {
  await openWorkspaceWithHeldModel(page);
  const input = page.getByTestId("composer-textarea");
  const rows = page.getByTestId("composer-queued-item");
  const first = "请用一句话问候。";
  const repeated = "请给我一句晨间问候。";
  const recall = "请给我一句晚间问候。";
  const draft = "我正在写的内容";
  const revised = "改为一句午后问候。";
  const ids = () => page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    return useAppStore.getState().workspaceTurnQueue.entries.map(entry => entry.receipt.turnId);
  });
  const requests = () => page.evaluate(() => (window as any).__WORKSPACE_FIFO_PROVIDER__.map(({ body }) =>
    JSON.stringify(JSON.parse(body).input.findLast(message => message.role === "user")?.content)));

  await input.fill(first);
  await input.press("Enter");
  await expect.poll(requests).toEqual([expect.stringContaining(first)]);
  for (const text of [repeated, repeated, recall]) {
    await input.fill(text);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  }
  await expect(rows).toHaveCount(3);
  const [kept, , recalled] = await ids();
  const toggle = page.getByRole("button", { name: "已排队 · 3 个回合" });
  await toggle.click();
  await expect(rows.first()).toBeHidden();
  await toggle.press("Enter");
  await expect(rows.first()).toBeVisible();
  await input.fill(draft);
  await rows.nth(1).getByRole("button", { name: "从队列删除" }).click();
  await expect.poll(ids).toEqual([kept, recalled]);
  await expect(input).toHaveValue(draft);
  await expect(page.getByTestId("user-message-content")).toHaveText([first, repeated, recall]);
  await rows.last().getByRole("button", { name: "撤回编辑" }).press("Enter");
  await expect(input).toHaveValue(`${draft}\n\n${recall}`);
  await expect(input).toBeFocused();
  expect(await ids()).toEqual([kept]);
  await expect(page.getByTestId("turn-state-anchor").filter({ hasText: recall })).toHaveCount(0);
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await input.fill(revised);
  await page.getByTestId("composer-queue-button").click();
  await expect(rows).toHaveCount(2);
  const savedIds = await ids();
  expect(savedIds[0]).toBe(kept);
  expect(savedIds[1]).not.toBe(recalled);
  for (const [index, result] of ["您好。", "早上好。", "下午好。"].entries()) {
    await expect.poll(requests).toEqual([first, repeated, revised].slice(0, index + 1).map(text => expect.stringContaining(text)));
    await page.evaluate(({ index, result }) => (window as any).__WORKSPACE_FIFO_PROVIDER__[index].finish(result), { index, result });
    await expect(page.getByTestId("assistant-final").filter({ hasText: result })).toHaveCount(1);
  }
  await expect(rows).toHaveCount(0);
  await expect(page.getByTestId("user-message-content")).toHaveText([first, repeated, revised]);
});

test("a failed queue edit keeps the original until a successful retry and restores the Composer mode and files", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");
  const text = "复核项目规则。";
  const input = page.getByTestId("composer-textarea");
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setLockedComposerCommand("rules");
    useAppStore.getState().setAttachedFiles(["/tmp/notes.txt"]);
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd, args) => {
      if (cmd === "save_project_session" && args.session?.runtimeSnapshot?.workspaceTurnQueue?.returnedDrafts?.length) {
        bridge.invoke = invoke;
        throw new Error("test queue save failure");
      }
      return invoke(cmd, args);
    };
  });
  await input.fill(text);
  await input.press("Enter");
  const queue = page.getByTestId("composer-queued-message");
  const edit = queue.getByTestId("composer-edit-queued-message");
  await expect(input).toHaveValue("");
  await expect(queue.getByTestId("composer-guide-queued-message")).toHaveCount(0);
  await edit.click();
  await expect(queue.getByRole("alert")).toBeVisible();
  await expect(queue).toContainText(text);
  await expect(input).toHaveValue("");
  await edit.click();
  await expect(input).toHaveValue(text);
  await expect(input).toBeFocused();
  await expect(queue).toHaveCount(0);
  await expect(page.getByTestId("composer-mode-chip-rules")).toBeVisible();
  await expect(page.getByTestId("composer-input-shell").getByText("notes.txt")).toBeVisible();
});

test("Stop during a queue deletion only restores the remaining receipt and the latest draft", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");
  const input = page.getByTestId("composer-textarea");
  const discard = "这条指令要删除。";
  const keep = "这条指令需要保留。";
  for (const text of [discard, keep]) {
    await input.fill(text);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  }
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd, args) => {
      if (cmd === "save_project_session" && args.session?.runtimeSnapshot?.workspaceInstructionLedger?.some(item => item.returnedToComposer)) {
        bridge.invoke = invoke;
        await new Promise(resolve => { (window as any).finishQueueSave = resolve; });
      }
      return invoke(cmd, args);
    };
  });
  const remove = page.getByTestId("composer-delete-queued-message").first();
  await remove.click();
  await page.waitForFunction(() => !!(window as any).finishQueueSave);
  const draft = "保存期间输入的草稿。";
  try {
    await expect(remove).toBeDisabled();
    await input.fill(draft);
    await page.getByTestId("composer-stop-button").click();
  } finally {
    await page.evaluate(() => (window as any).finishQueueSave());
  }
  await expect(page.getByTestId("composer-send-button")).toBeEnabled();
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect(input).toHaveValue(`${draft}\n\n${keep}`);
  await expect(page.getByTestId("turn-state-anchor")).toHaveCount(1);
});

test("composer explicitly queues additional durable Turns while a run is active and Enter defaults to Queue", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");

  const textarea = page.getByTestId("composer-textarea");
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(page.getByTestId("composer-send-button")).toHaveCount(0);
  const autoReviewToggle = page.getByTestId("composer-auto-review-toggle");
  const subagentToggle = page.getByTestId("composer-subagent-preference-toggle");
  await expect(autoReviewToggle).toBeVisible();
  await expect(subagentToggle).toBeVisible();
  await expect(subagentToggle).toBeDisabled();
  await expect(subagentToggle).toHaveAttribute("aria-pressed", "false");

  page.once("dialog", (dialog) => dialog.accept());
  await autoReviewToggle.click();
  await page.getByTestId("composer-permissions-auto").click();
  await expect
    .poll(async () => page.evaluate(() => Boolean((window as any).__CODELY_E2E__?.getSnapshot?.().autoApproveTools)))
    .toBe(true);
  await expect(autoReviewToggle).toBeDisabled();

  const firstInstruction = "追加检查导入后的空状态";
  const secondInstruction = "然后验证恢复后的焦点状态";
  await textarea.fill(firstInstruction);
  await expect(page.getByTestId("composer-guidance-button")).toBeVisible();
  await expect(page.getByTestId("composer-queue-button")).toBeVisible();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(page.getByTestId("composer-send-button")).toHaveCount(0);

  await textarea.press("Enter");
  await expect(textarea).toHaveValue("");
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().input ?? "missing"))
    .toBe("");

  await textarea.fill(secondInstruction);
  await page.getByTestId("composer-queue-button").click();
  await expect(textarea).toHaveValue("");

  await expect.poll(async () => page.evaluate(() => {
    const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
    return entries
      .filter((entry: { source?: string }) => entry.source === "store.workspace_instruction_admitted")
      .map((entry: { message?: string }) => {
        const message = JSON.parse(String(entry.message || "{}"));
        return {
          queuePosition: message.queuePosition,
          turnId: message.turnId,
          durability: message.durability,
        };
      });
  })).toEqual([
    expect.objectContaining({ queuePosition: 1, durability: "session" }),
    expect.objectContaining({ queuePosition: 2, durability: "session" }),
  ]);
  const admittedTurns = await page.evaluate(() => {
    const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
    return entries
      .filter((entry: { source?: string }) => entry.source === "store.workspace_instruction_admitted")
      .map((entry: { message?: string }) => JSON.parse(String(entry.message || "{}"))?.turnId);
  });
  expect(new Set(admittedTurns).size).toBe(2);

  await expect.poll(async () => page.evaluate(() => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    return {
      conversationTurns: snapshot?.conversationTurns ?? null,
      taskFlowUserCount: snapshot?.taskFlowUserCount ?? null,
      agentStatus: snapshot?.agentStatus ?? null,
    };
  })).toEqual({
    conversationTurns: 3,
    taskFlowUserCount: 3,
    agentStatus: "running",
  });
  await expect(page.getByTestId("user-message-content")).toHaveText([
    "请检查运行中输入体验。",
    firstInstruction,
    secondInstruction,
  ]);
  await expect(page.getByTestId("composer-queued-message")).toContainText("已排队 · 2 个回合");
  await expect(page.getByTestId("composer-queued-message")).toContainText(firstInstruction);
  await expect(page.getByTestId("composer-active-guidance")).toHaveCount(0);
  await expect(page.getByTestId("composer-guidance-button")).toHaveCount(0);
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
});

test("composer keeps queue, guide, and stop controls for a live Turn owner between model chunks", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();

  await page.evaluate(() => (window as any).__CODELY_E2E__.setModelRuntimeLock({
    status: "running",
    isGenerating: false,
  }));
  await expect.poll(async () => page.evaluate(() => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    return {
      isGenerating: snapshot?.isGenerating,
      agentStatus: snapshot?.agentStatus,
      currentTurnStatus: snapshot?.currentTurnStatus,
    };
  })).toEqual({
    isGenerating: false,
    agentStatus: "running",
    currentTurnStatus: "executing",
  });

  await page.getByTestId("composer-textarea").fill("继续核对当前回合的焦点恢复");
  await expect(page.getByTestId("composer-guidance-button")).toBeEnabled();
  await expect(page.getByTestId("composer-queue-button")).toBeEnabled();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(page.getByTestId("composer-send-button")).toHaveCount(0);
});

test("composer guides the current run without admitting a new Turn", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");

  const guidance = "优先检查当前焦点恢复，不要开启新回合";
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(guidance);

  await expect(page.getByTestId("composer-guidance-button")).toBeEnabled();
  await expect(page.getByTestId("composer-queue-button")).toBeEnabled();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await page.getByTestId("composer-guidance-button").click();

  await expect(textarea).toHaveValue("");
  await expect(page.getByTestId("composer-active-guidance")).toContainText("正在引导当前执行");
  await expect(page.getByTestId("composer-active-guidance")).toContainText(guidance);
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
    return {
      activeGuidance: snapshot?.activeGuidance?.text ?? null,
      conversationTurns: snapshot?.conversationTurns ?? null,
      taskFlowUserCount: snapshot?.taskFlowUserCount ?? null,
      admittedTurns: entries.filter((entry: { source?: string }) =>
        entry.source === "store.workspace_instruction_admitted"
      ).length,
    };
  })).toEqual({
    activeGuidance: guidance,
    conversationTurns: 1,
    taskFlowUserCount: 1,
    admittedTurns: 0,
  });

  await page.getByTestId("composer-guidance-undo-button").click();
  await expect(page.getByTestId("composer-active-guidance")).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() =>
    (window as any).__CODELY_E2E__?.getSnapshot?.().activeGuidance ?? null
  )).toBeNull();
});

test("composer subagent preference toggle activates after the current run stops", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=composer-running-guidance");

  const subagentToggle = page.getByTestId("composer-subagent-preference-toggle");
  await expect(subagentToggle).toBeDisabled();
  await expect(subagentToggle).toHaveAttribute("title", /本轮执行结束后/);
  await page.evaluate(() => (window as any).__CODELY_E2E__?.clearModelRuntimeLock?.());
  await expect(subagentToggle).toBeEnabled();
  await expect(subagentToggle).toHaveAttribute("title", /开启子智能体.*独立调查.*获准的独立代码修改/);
  await subagentToggle.click();
  await expect(subagentToggle).toHaveAttribute("aria-pressed", "true");
  await expect(subagentToggle).toHaveAttribute("title", /已开启子智能体.*任务范围.*可用容量.*整合与验证/);
  await expect(page.getByTestId("composer-subagent-preference-status")).toHaveText("子智能体");
  const autoReviewToggle = page.getByTestId("composer-auto-review-toggle");
  await autoReviewToggle.click();
  await page.getByTestId("composer-permissions-auto").click();
  await expect(autoReviewToggle).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => page.evaluate(() => Boolean((window as any).__CODELY_E2E__?.getSnapshot?.().preferSubagents)))
    .toBe(true);

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setModelRuntimeLock?.({ status: "running" }));
  const preferenceInstruction = "检查启动和菜单模块";
  await page.getByTestId("composer-textarea").fill(preferenceInstruction);
  await page.getByTestId("composer-queue-button").click();
  await expect.poll(async () => page.evaluate((text) => {
    const savedSessions = (window as any).__COMPOSER_PREFERENCE_E2E__?.savedSessions || [];
    for (const session of savedSessions) {
      const entries = session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [];
      const admitted = entries.find((entry: any) => entry?.instruction?.payload?.text === text);
      if (admitted) {
        return admitted.instruction.payload.dispatchHints?.subagentPreference ?? null;
      }
    }
    return null;
  }, preferenceInstruction)).toBe("preferred");
  await expect(subagentToggle).toHaveAttribute("aria-pressed", "true");
  await expect(autoReviewToggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => page.evaluate(() => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    const savedSessions =
      (window as any).__COMPOSER_PREFERENCE_E2E__?.savedSessions || [];
    return {
      autoApproveTools: snapshot?.autoApproveTools,
      preferSubagents: snapshot?.preferSubagents,
      persistedAutoApprove: savedSessions.some(
        (session: any) => session?.runtimeSnapshot?.autoApproveTools === true,
      ),
      persistedSubagents: savedSessions.some(
        (session: any) => session?.runtimeSnapshot?.preferSubagents === true,
      ),
    };
  })).toEqual({
    autoApproveTools: true,
    preferSubagents: true,
    persistedAutoApprove: true,
    persistedSubagents: true,
  });

  const themeDraft = "检查运行中输入选择的主题显示";
  await page.getByTestId("composer-textarea").fill(themeDraft);
  const guidanceButton = page.getByTestId("composer-guidance-button");
  const queueButton = page.getByTestId("composer-queue-button");
  const runningActions = queueButton.locator("xpath=..");
  await expect(subagentToggle.locator("xpath=following::button[1]")).toHaveAttribute(
    "data-testid", "composer-auto-review-toggle",
  );
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate((nextTheme) => (window as any).__CODELY_E2E__?.setThemeMode?.(nextTheme), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(subagentToggle).toBeVisible();
    await expect(subagentToggle).toHaveClass(/is-active/);
    await expect(autoReviewToggle).toBeVisible();
    await expect(guidanceButton).toContainText("引导");
    await expect(queueButton).toContainText("排队");
    await expect(page.getByTestId("composer-stop-button")).toBeVisible();
    await expect(page.getByTestId("composer-queued-message")).toBeVisible();
    await subagentToggle.screenshot({ path: testInfo.outputPath(`subagent-toggle-${theme}.png`) });
    await runningActions.screenshot({ path: testInfo.outputPath(`running-input-actions-${theme}.png`) });
    await page.getByTestId("composer-queued-message").screenshot({ path: testInfo.outputPath(`running-input-queue-${theme}.png`) });
  }
});

test("the chat scrollbar auto-hides while reading history during streaming", async ({ page }) => {
  await page.goto("/?e2eScenario=streaming-responsiveness");
  const chat = page.getByTestId("chat-scroll-container");
  await expect.poll(() => chat.evaluate(el => el.scrollTop)).toBeGreaterThan(900);
  await chat.hover({ position: { x: 40, y: 100 } });
  await page.mouse.wheel(0, -900);
  await expect(page.getByRole("button", { name: "返回对话底部" })).toBeVisible();

  await page.mouse.move(10, 10);
  await expect(chat).toHaveAttribute("data-scrolling", "true");
  await expect(chat).toHaveCSS("scrollbar-color", /^rgb\(/);
  await expect(chat).toHaveCSS("scrollbar-color", /^rgba\(0, 0, 0, 0\)/);

  await chat.hover({ position: { x: 40, y: 100 } });
  await expect(chat).toHaveCSS("scrollbar-color", /^rgb\(/);
  await page.mouse.move(10, 10);
  await expect(chat).toHaveCSS("scrollbar-color", /^rgba\(0, 0, 0, 0\)/);
});

test("chat history stays in place while reading and returns to the latest reply during streaming", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=streaming-responsiveness");

  const scroller = page.getByTestId("chat-scroll-container");
  const capsule = page.getByTestId("agent-explanation-capsule");
  const composer = page.getByTestId("composer-shell");
  const jumpToLatest = page.getByRole("button", { name: "返回对话底部" });
  const readGeometry = () => scroller.evaluate(async (el) => {
    // Sample the rendered layout after ChatArea has processed the current chunk.
    await new Promise<void>(resolve => {
      const observer = new ResizeObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(el);
    });
    const rect = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
    const tail = rect("chat-transcript-end")!;
    const capsule = rect("agent-explanation-capsule");
    const composer = rect("composer-shell")!;
    const { x, y, width, height } = el.getBoundingClientRect();
    const dockTop = Math.min(capsule?.top ?? composer.top, composer.top);
    return {
      dockGap: Math.round(dockTop - tail.bottom),
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
      capsule: capsule?.toJSON(),
      composer: composer.toJSON(),
      viewport: { x, y, width, height },
    };
  });
  const expectLatestAtDock = async () => {
    await expect.poll(async () => {
      const { dockGap, distance } = await readGeometry();
      return { dockGap, atBottom: distance < 3 };
    }).toEqual({ dockGap: 12, atBottom: true });
  };
  const readLayout = async () => {
    const { capsule, composer, viewport } = await readGeometry();
    return { capsule, composer, viewport };
  };
  await expect(
    page.locator("section[data-turn-id='e2e-responsive-active-turn']").getByTestId("turn-state-anchor"),
  ).toContainText("流式滚动回归");
  await expect(page.getByText("请持续输出，同时保持历史滚动流畅。")).toBeAttached();
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  await expect(capsule).toBeVisible();

  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(jumpToLatest).toHaveCount(0);

  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().tickCount ?? 0))
    .toBeGreaterThan(5);

  // A scrollable block inside the answer must retain its native wheel action
  // without moving the transcript or switching off live follow.
  expect(await scroller.evaluate(el => {
    const code = document.createElement("pre");
    code.style.cssText = "position:absolute;height:40px;overflow-y:auto";
    code.textContent = "code line\n".repeat(30);
    el.append(code);
    code.scrollTop = 120;
    const before = el.scrollTop;
    const native = code.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -50 }));
    code.remove();
    return native && el.scrollTop === before;
  })).toBe(true);
  await expectLatestAtDock();
  await expect(jumpToLatest).toHaveCount(0);

  for (const theme of ["light", "dark", "black"] as const) {
    if (theme === "black") await page.setViewportSize({ width: 980, height: 720 });
    await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expectLatestAtDock();
    const layoutAtBottom = await readLayout();
    await scroller.hover({ position: { x: 40, y: 100 } });
    const bottom = await scroller.evaluate((el) => el.scrollTop);
    await page.mouse.wheel(0, -900);
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(bottom - 100);
    await expect(jumpToLatest).toBeVisible({ timeout: 2500 });
    await expect.poll(readLayout).toEqual(layoutAtBottom);
    await jumpToLatest.screenshot({ path: testInfo.outputPath(`jump-to-latest-${theme}.png`) });

    if (theme === "light") await jumpToLatest.click();
    else {
      await jumpToLatest.press("Enter");
      await expect(scroller).toBeFocused();
    }

    await expect(jumpToLatest).toHaveCount(0);
    await expectLatestAtDock();
    await expect.poll(readLayout).toEqual(layoutAtBottom);
  }

  await capsule.getByTitle("隐藏", { exact: true }).click();
  await expect(capsule).toHaveClass(/collapsed-ring/);
  await expectLatestAtDock();
  await capsule.click();
  await expect(capsule).not.toHaveClass(/collapsed-ring/);
  await expectLatestAtDock();

  const initialComposerHeight = (await composer.boundingBox())!.height;
  await page.getByTestId("composer-textarea").fill("增加输入区高度，检查聊天末尾定位。\n".repeat(12));
  await expect.poll(async () => (await composer.boundingBox())!.height).toBeGreaterThan(initialComposerHeight);
  await expectLatestAtDock();
  await expect(jumpToLatest).toHaveCount(0);
});

test("queued plain text is shown as waiting and can guide the exact Turn", async ({ page }, testInfo) => {
  await openWorkspaceWithHeldModel(page);
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("请给我一句简短问候。");
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.evaluate(() => (window as any).__WORKSPACE_FIFO_PROVIDER__.length)).toBe(1);
  await expect(page.getByTestId("composer-stop-button")).toBeVisible();
  const text = "留意 Console 窗口的报错";
  await textarea.fill(text);
  await textarea.press("Enter");

  const queue = page.getByTestId("composer-queued-message");
  await expect(queue).toContainText(text);
  await expect(page.getByTestId("turn-state-anchor").filter({ hasText: text })).toContainText("已排队");
  await expect(page.getByTestId("turn-state-anchor").filter({ hasText: text }).getByTestId("turn-elapsed-time")).toHaveCount(0);
  const guide = queue.getByTestId("composer-guide-queued-message");
  for (const name of ["引导当前回合", "撤回编辑", "从队列删除"]) {
    const action = queue.getByRole("button", { name, exact: true });
    await expect(action.locator("svg")).toBeVisible();
    await expect(action).toHaveText("");
    await expect(action).toHaveAttribute("title", name);
  }
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(nextTheme => (window as any).__CODELY_E2E__?.setThemeMode?.(nextTheme), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(guide).toBeVisible();
    await expect(guide).toBeEnabled();
    await queue.screenshot({ path: testInfo.outputPath(`queued-v2-guidance-${theme}.png`) });
  }
  await guide.click();

  await expect.poll(() => page.evaluate(() => {
    const records = JSON.parse(localStorage.getItem("main.debugLog.v1") || "[]");
    return {
      queued: !!document.querySelector('[data-testid="composer-queued-message"]'),
      admitted: records.filter((entry: { source?: string }) => entry.source === "store.runtime_v2_guidance_admitted").length,
      rejected: records.filter((entry: { source?: string }) => entry.source === "store.active_guidance_rejected")
        .map((entry: { message?: string }) => JSON.parse(entry.message || "{}").reason),
    };
  })).toEqual({ queued: false, admitted: 1, rejected: [] });
  await expect(page.getByTestId("turn-state-anchor")).toHaveCount(1);
  await expect(page.getByTestId("runtime-guidance-record")).toContainText("等待引导本回合");
  await expect(page.getByTestId("user-message-content").filter({ hasText: text })).toHaveCount(1);
  await page.getByTestId("composer-stop-button").click();
  const record = page.getByTestId("runtime-guidance-record");
  await expect(record).toContainText("引导未应用");
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(nextTheme => (window as any).__CODELY_E2E__?.setThemeMode?.(nextTheme), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(record.getByTestId("restore-unapplied-guidance")).toBeVisible();
    await record.screenshot({ path: testInfo.outputPath(`unapplied-v2-guidance-${theme}.png`) });
  }
  await textarea.fill("已有草稿");
  await record.getByTestId("restore-unapplied-guidance").click();
  await expect(textarea).toHaveValue(`已有草稿\n\n${text}`);
  await expect(page.getByTestId("composer-queued-message")).toHaveCount(0);
});
