import { expect, test, type Page } from "@playwright/test";
import type { RuntimeV2Event, RuntimeV2EventDraft } from "../../src/lib/runtime-v2";

function setDisposition(page: Page, payload: Record<string, unknown>, options: {
  empty?: boolean;
  stale?: boolean;
  response?: "ordinary" | "spawn" | "rejected";
  schedulerFailure?: string;
} = {}) {
  return page.evaluate(async ({ payload, empty, response, stale, schedulerFailure }) => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")
      .at(-1)?.name ?? "/src/store/useAppStore.ts";
    const runtime = await import("/src/lib/runtime-v2/index.ts");
    const { useAppStore, resolveSessionRuntimeKey, resolveSessionWorkspaceKey } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    const workspaceKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const sessionKey = resolveSessionRuntimeKey(workspaceKey, state.currentSessionId)!;
    const sessionEpoch = "subagent-disposition-fixture";
    const turnId = state.currentTurnId ?? state.conversationTurns.at(-1)?.id;
    if (!turnId || !sessionKey || !state.sessionsByWorkspace[workspaceKey]?.length) throw new Error("Missing subagent fixture session");
    const turn = { workspaceKey, sessionKey, sessionEpoch, turnId, clientSubmissionId: turnId };
    const run = { sessionKey, sessionEpoch, turnId, runId: "delegation-run", parentRunId: null, attemptId: "delegation-attempt" };
    const events: RuntimeV2EventDraft[] = [
      { type: "turn.admitted", turn, strategy: "analyze", objective: "Review the current code.", constraints: [], acceptanceCriteria: [] },
      { type: "run.started", run, phase: "observing" },
      { type: "command.scheduled", run, command: { kind: "request_model", phase: "observing", run,
        idempotencyKey: "request", payload: { mode: "analyze", ...payload } } },
    ];
    if (response) events.push({
      type: "provider.responded", run, idempotencyKey: "request",
      result: {
        diagnostics: [], toolCalls: response === "spawn" ? [{ id: "call", name: "spawn_subagent", arguments: {} }] : [],
        ...(response === "rejected" ? { actionReceipts: [{
          call: { id: "call", name: "spawn_subagent", arguments: {} }, actionIdentity: "invalid-child",
          status: "rejected" as const, reasonCode: "incomplete_proposal", feedback: "Missing scope",
        }] } : {}),
      },
    });
    if (schedulerFailure) events.push(
      { type: "command.scheduled", run, command: { kind: "schedule_subagents", phase: "observing", run,
        idempotencyKey: "child-attempt", payload: { toolCallId: "call", arguments: {} } } },
      { type: "command.completed", run, idempotencyKey: "child-attempt", status: "failed", failureReasonCode: schedulerFailure },
    );
    const last = events.reduce<ReturnType<typeof runtime.transition> | null>((previous, event, sequence) =>
      runtime.transition(previous, { ...event, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence, at: sequence + 1, eventId: `delegation-event-${sequence}` } as RuntimeV2Event), null)!;
    const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: last, revision: last.nextSequence, updatedAt: last.updatedAt });
    useAppStore.setState({
      ...(empty ? { runtimeEvents: [], preferSubagents: false } : {}),
      sessionsByWorkspace: { ...state.sessionsByWorkspace, [workspaceKey]: state.sessionsByWorkspace[workspaceKey].map(session =>
        session.id === state.currentSessionId ? { ...session, planLifecycleEpoch: stale ? "another-epoch" : sessionEpoch } : session) },
      runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ [turnId]: checkpoint }),
    });
  }, { payload, ...options });
}

test.describe("subagent activity and right panel", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.clear();
      performance.setResourceTimingBufferSize(3000);
      const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
      internals.metadata = { currentWindow: { label: "main" }, currentWebview: { label: "main" } };
      internals.transformCallback = () => 0;
      internals.unregisterCallback = () => {};
      internals.invoke = async (command: string) => {
        if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index"].includes(command)) return [];
        if (command === "plugin:event|listen") return 1;
        return null;
      };
      (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    });
  });

  test("uses the composer robot for every activity state, the title bar and the panel", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");
    const preference = page.getByTestId("composer-subagent-preference-toggle");
    const composer = preference.locator("svg");
    const globe = page.getByTestId("composer-web-search-toggle").locator("svg");
    const toggle = page.getByTestId("top-subagents-panel-button");
    const running = page.getByTestId("subagent-activity-subagent-mendel");
    await expect(preference).toHaveAttribute("aria-pressed", "false");
    const closed = await composer.innerHTML();
    await preference.click();
    await expect(preference).toHaveAttribute("aria-pressed", "true");
    const open = await composer.innerHTML();
    expect(open).not.toEqual(closed);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle.locator("svg + span")).toBeVisible();
    await expect(running.locator("svg + span")).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle.locator("svg + span")).toHaveCount(0);

    const size = (el: Element) => {
      const { width, height } = el.getBoundingClientRect();
      return { width, height, stroke: getComputedStyle(el).strokeWidth };
    };
    const standard = await globe.evaluate(size);
    expect(await composer.evaluate(size)).toEqual(standard);
    const head = await composer.locator("rect").evaluate(size);
    expect(head.width).toBeGreaterThanOrEqual(standard.width * 0.75);
    expect(head.height).toBeGreaterThanOrEqual(standard.height * 0.65);

    const avatars = page.locator(".sa-list .sa-avatar");
    await expect(avatars).toHaveCount(3);
    for (const [shape, icons] of [
      [open, [toggle.locator("svg"), page.locator(".sa-header .sa-logo"),
        page.getByTestId("subagent-activity-created").locator("svg").first(), running.locator("svg").first(),
        avatars.nth(0).locator(":scope > svg")]],
      [closed, [page.getByTestId("subagent-activity-closed").locator("svg").first(),
        avatars.nth(1).locator(":scope > svg"), avatars.nth(2).locator(":scope > svg")]],
    ] as const) {
      for (const icon of icons) {
        expect(await icon.innerHTML()).toBe(shape);
        expect(await icon.evaluate(size)).toEqual(standard);
      }
    }
    await expect(page.locator(".sa-list .sa-role")).toHaveText(["审查", "调查", "调查"]);
    await expect(avatars.locator(".sa-role-badge")).toHaveCount(3);
    await expect(avatars.nth(1).locator(".sa-role-badge circle")).toBeVisible();
    await expect(avatars.nth(0)).toHaveAttribute("title", "审查");
  });

  test("role badges prefer scheduled tasks to generic role names and preserve their access hints", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");
    await page.getByTestId("top-subagents-panel-button").click();
    await page.evaluate(async () => {
      const storeUrl = performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")
        .at(-1)?.name ?? "/src/store/useAppStore.ts";
      const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
      useAppStore.setState(state => ({
        runtimeEvents: state.runtimeEvents.map(event => {
          if (event.type !== "subagent.created") return event;
          const task = event.subagent.id === "subagent-mendel" ? { taskKind: "implement", accessMode: "write" } as const
            : event.subagent.id === "subagent-herschel" ? { taskKind: "validate", accessMode: "read" } as const : {};
          return { ...event, subagent: { ...event.subagent, role: "Helper", ...task } };
        }),
      }));
    });
    const avatars = page.locator(".sa-list .sa-avatar");
    await expect(avatars.nth(0)).toHaveAttribute("title", "实现 · 范围内写入");
    await expect(avatars.nth(0).locator(".sa-role-icon polyline")).toHaveCount(2);
    await expect(avatars.nth(1)).toHaveAttribute("title", "验证 · 只读");
    await expect(avatars.nth(1).locator(".sa-role-icon")).toBeVisible();
    await expect(avatars.nth(2)).toHaveAttribute("title", "Helper");
    await expect(avatars.nth(2).locator(".sa-role-badge")).toHaveCount(0);
  });

  test("opens selected subagents and keeps degraded evidence readable", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");

    const notice = page.getByTestId("subagent-activity-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("已创建 3 个智能体");
    await expect(notice).toContainText("已关闭 2 个智能体");
    await expect(notice).toContainText("Mendel");
    await expect(notice).toContainText("ChatArea.tsx");

    await page.getByTestId("subagent-activity-subagent-mendel").click();
    const panel = page.getByTestId("subagents-panel");
    await expect(panel).toBeVisible();
    await expect(panel).not.toContainText("模型请求并发");
    await expect(panel).not.toContainText("qwen3.6-35b-a3b");
    await expect(page.getByTestId("subagent-section-active")).toContainText("活跃 1");
    await expect(page.getByTestId("subagent-section-done")).toContainText("已结束 2");
    await expect(page.getByTestId("subagent-list-item-subagent-mendel"))
      .toHaveAttribute("data-subagent-section", "active");
    await expect(page.getByTestId("subagent-list-item-subagent-euler"))
      .toHaveAttribute("data-subagent-section", "done");
    await expect(page.getByTestId("subagent-detail")).toHaveAccessibleName("Mendel");
    await expect(page.getByTestId("subagent-detail")).toContainText("src/components/ChatArea.tsx");
    await expect(page.getByTestId("stop-subagent-button")).toBeVisible();

    await page.getByTestId("subagent-list-item-subagent-euler").click();
    await expect(page.getByTestId("subagent-detail")).toHaveAccessibleName("Euler");
    await expect(page.getByTestId("subagent-detail")).toContainText("事件投影保持完成状态");
    await page.getByTestId("subagent-history").click();
    await expect(page.getByTestId("subagent-detail"))
      .toContainText("新证据 1 · 返回 1 · 交付 1 · 采用 1");
    await expect(page.getByTestId("stop-subagent-button")).toHaveCount(0);

    // One receipt and one source can support multiple distinct findings.
    await page.evaluate(async () => {
      const storeUrl = performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")
        .at(-1)?.name ?? "/src/store/useAppStore.ts";
      const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
      useAppStore.setState(state => ({
        runtimeEvents: state.runtimeEvents.map(event =>
          event.type === "subagent.handoff_applied" && event.subagentId === "subagent-euler"
            ? { ...event, findingRefs: ["A.F1", "A.F2"] } : event),
      }));
    });
    await expect(page.getByTestId("subagent-detail"))
      .toContainText("新证据 1 · 返回 1 · 交付 1 · 采纳 2 项发现");

    await page.getByTestId("subagent-list-item-subagent-herschel").click();
    await expect(page.getByTestId("subagent-detail")).toContainText("已定位共享模型通道与内存采样入口");
    await expect(page.getByTestId("subagent-detail")).toContainText("接管原因");
    await expect(page.getByTestId("subagent-detail")).toContainText("memory pressure");
    await expect(page.getByTestId("subagent-detail")).not.toContainText("可用内存低于预留线");
    await page.getByTestId("subagent-history").click();
    await expect(page.getByTestId("subagent-detail")).toContainText("已降级由主体接管");
    await expect(page.getByTestId("subagent-detail"))
      .toContainText("新证据 1 · 返回 1 · 交付 0 · 采用 0");
  });

  test("distinguishes no parallel capacity from unproven independent work", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");
    await page.getByTestId("subagent-activity-subagent-mendel").click();
    const disposition = page.getByTestId("subagent-proactive-disposition");
    await setDisposition(page, { proactiveSkipReason: "no_parallel_capacity" });
    await expect(disposition).toContainText("模型通道当前无法同时运行子请求");
    await setDisposition(page, { proactiveSkipReason: "no_independent_scope" });
    await expect(disposition).toContainText("当前证据尚未支持独立委派");
  });

  test("does not attribute pending, rejected, recovery or stale decisions to the model", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");
    await expect(page.getByTestId("subagent-activity-notice")).toBeVisible();
    const allowed = { collaborationAllowed: true, modelDelegationAllowed: true };
    const toggle = page.getByTestId("top-subagents-panel-button");
    await setDisposition(page, allowed, { empty: true, response: "ordinary", stale: true });
    await expect(toggle).toHaveCount(0);
    await setDisposition(page, allowed, { empty: true, response: "ordinary" });
    await toggle.click();
    const panel = page.getByTestId("subagents-panel");
    await expect(panel).toContainText("尚未收到委派请求");
    await setDisposition(page, allowed, { empty: true });
    await expect(panel).not.toContainText("尚未收到委派请求");
    for (const payload of [{ mode: "conclude" }, { recoveryPressure: { reason: "repeated_action_rejected" } }]) {
      await setDisposition(page, { ...allowed, ...payload }, { empty: true, response: "ordinary" });
      await expect(panel).not.toContainText("尚未收到委派请求");
    }
    await setDisposition(page, allowed, { empty: true, response: "spawn" });
    await expect(panel).not.toContainText("尚未收到委派请求");
    await setDisposition(page, allowed, { empty: true, response: "spawn", schedulerFailure: "subagent_write_unauthorized" });
    await expect(panel).toContainText("请求未通过检查");
    await setDisposition(page, allowed, { empty: true, response: "spawn", schedulerFailure: "subagent_capacity_unavailable" });
    await expect(panel).toContainText("模型通道当前无法同时运行子请求");
    await setDisposition(page, allowed, { empty: true, response: "rejected" });
    await expect(panel).toContainText("请求未通过检查");
    await setDisposition(page, { proactiveSkipReason: "no_parallel_capacity" }, { empty: true });
    await expect(panel).toContainText("模型通道当前无法同时运行子请求");
    await expect(panel).not.toContainText("内存压力");
    await toggle.click();
    await expect(panel).toHaveCount(0);
  });

  for (const theme of ["light", "dark", "black"] as const) {
    test(`opens the empty panel with a recorded reason in ${theme} theme`, async ({ page }, testInfo) => {
      await page.goto(`/?e2eScenario=subagents-panel&theme=${theme}`);
      await expect(page.getByTestId("subagent-activity-notice")).toBeVisible();
      const opportunity = theme === "light";
      const payload = opportunity
        ? { collaborationAllowed: true, modelDelegationAllowed: true }
        : { proactiveSkipReason: "no_parallel_capacity",
            subagentCapacityReason: theme === "dark" ? "memory_pressure_warning" : "memory_reserve" };
      await setDisposition(page, payload, { empty: true, response: "ordinary" });
      await page.getByTestId("top-subagents-panel-button").click();
      const panel = page.getByTestId("subagents-panel");
      await expect(panel).toBeVisible();
      await expect(panel).toContainText(opportunity ? "尚未收到委派请求" : theme === "dark" ? "内存压力达到警告" : "可用内存");
      await expect(page.getByTestId("right-panel")).not.toContainText("已收集");
      await panel.screenshot({ path: testInfo.outputPath(`empty-subagents-${theme}.png`), animations: "disabled" });
    });

    test(`keeps the activity and panel readable in ${theme} theme`, async ({ page }, testInfo) => {
      await page.goto(`/?e2eScenario=subagents-panel&theme=${theme}`);
      await page.getByTestId("subagent-activity-subagent-mendel").click();

      const notice = page.getByTestId("subagent-activity-notice");
      const panel = page.getByTestId("subagents-panel");
      await expect(notice).toBeVisible();
      await expect(panel).toBeVisible();
      await expect(page.getByTestId("subagent-section-active")).toBeVisible();
      await expect(page.getByTestId("subagent-section-done")).toBeVisible();
      await expect(page.getByTestId("subagent-detail")).toHaveAccessibleName("Mendel");

      await expect(panel.locator(".sa-header")).toHaveCSS("border-bottom-width", "0px");
      const baseline = await page.evaluate(() => {
        const bounds = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const center = (selector: string) => { const { top, height } = bounds(selector); return top + height / 2; };
        return {
          edge: bounds(".main-conversation-header").bottom - bounds(".sa-header").bottom,
          center: center('[data-testid="top-subagents-panel-button"] svg') - center(".sa-header .sa-logo"),
          close: center(".sa-header .sa-logo") - center('[data-testid="right-panel-close"] svg'),
        };
      });
      expect(baseline).toEqual({ edge: 0, center: 0, close: 0 });

      const panelBox = await panel.boundingBox();
      const noticeBox = await notice.boundingBox();
      expect(panelBox).not.toBeNull();
      expect(noticeBox).not.toBeNull();
      expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(1440);
      expect(noticeBox!.x + noticeBox!.width).toBeLessThanOrEqual(panelBox!.x);

      await page.getByTestId("subagent-list-item-subagent-euler").click();
      const detail = page.getByTestId("subagent-detail");
      await expect(detail.locator('[data-markdown-heading-level="3"]')).toContainText("投影检查");
      await expect(detail.locator("li strong")).toHaveText("事件投影保持完成状态");
      await expect(detail.locator("li code")).toHaveText("closedAt");
      await page.screenshot({ path: testInfo.outputPath(`subagents-${theme}.png`), fullPage: true, animations: "disabled" });

      const reason = "子任务达到输出上限，回复被截断，未能提交完整结论。已保留 6 条证据供父任务接管。";
      await page.evaluate(async reason => {
        const storeUrl = performance.getEntriesByType("resource")
          .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")
          .at(-1)?.name ?? "/src/store/useAppStore.ts";
        const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
        useAppStore.setState(state => ({
          runtimeEvents: state.runtimeEvents.map(event => {
            if (event.type === "subagent.updated" && event.subagentId === "subagent-herschel")
              return { ...event, patch: { ...event.patch, summary: reason },
                activity: event.activity && { ...event.activity, title: reason } };
            if (event.type === "subagent.handed_back" && event.subagentId === "subagent-herschel")
              return { ...event, reason, evidenceCount: 6 };
            return event;
          }),
        }));
      }, reason);
      await page.getByTestId("subagent-list-item-subagent-herschel").click();
      await expect(detail).toContainText("接管原因");
      await expect(detail.getByText(reason, { exact: true })).toHaveCount(1);
      await expect(detail).not.toContainText("返回摘要");
      await detail.screenshot({ path: testInfo.outputPath(`truncated-${theme}.png`), animations: "disabled" });
      await page.getByTestId("subagent-history").click();
      await expect(detail).toContainText("新证据 6 · 返回 1 · 交付 0 · 采用 0");
    });
  }

  test("guidance and stop reach only the selected live attempt", async ({ page }) => {
    await page.goto("/?e2eScenario=subagents-panel");
    await page.getByTestId("subagent-activity-subagent-mendel").click();
    const field = page.getByTestId("subagent-guidance-input");
    await expect(field).toHaveCount(0);
    await page.evaluate(async () => {
      const resource = (path: string) => performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === path).at(-1)?.name ?? path;
      const { useAppStore } = await import(resource("/src/store/useAppStore.ts")) as typeof import("/src/store/useAppStore.ts");
      const { beginSubagentLiveProgress } = await import(resource("/src/lib/subagentLiveProgress.ts"));
      const { bindSubagentControl } = await import(resource("/src/lib/subagentControl.ts"));
      const id = "subagent-mendel";
      const run = { sessionKey: "/tmp/e2e-subagents-panel:999702", sessionEpoch: "test", turnId: "e2e-subagents-panel-turn",
        runId: "mendel", parentRunId: "parent", attemptId: "attempt-1" };
      useAppStore.setState(state => ({
        runtimeEvents: state.runtimeEvents.map(event => event.type === "subagent.created" && event.subagent.id === id
          ? { ...event, subagent: { ...event.subagent, runId: run.runId, parentRunId: run.parentRunId,
            sessionEpoch: run.sessionEpoch, attemptId: run.attemptId } } : event),
      }));
      const controller = new AbortController();
      const control = bindSubagentControl(run, id, controller);
      beginSubagentLiveProgress(run, id, controller.signal);
      Object.assign(window, { fixtureChild: { controller, control } });
    });
    await field.fill("Check the empty state.");
    await page.getByTestId("subagent-guidance-send").click();
    await expect(field).toHaveValue("");
    expect(await page.evaluate(() => (window as any).fixtureChild.control.takeGuidance())).toEqual(["Check the empty state."]);
    await page.getByTestId("stop-subagent-button").click();
    expect(await page.evaluate(() => (window as any).fixtureChild.controller.signal.aborted)).toBe(true);
    await expect(field).toHaveCount(0);
  });

  test("shows per-child model output, observations and pending collection without exposing the stream", async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=subagents-panel&theme=dark");
    await page.getByTestId("subagent-activity-subagent-mendel").click();
    await page.clock.setFixedTime(new Date());
    const detail = page.getByTestId("subagent-detail");
    await page.evaluate(async () => {
      const resource = (path: string) => performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === path).at(-1)?.name ?? path;
      const { useAppStore } = await import(resource("/src/store/useAppStore.ts")) as typeof import("/src/store/useAppStore.ts");
      const { beginSubagentLiveProgress } = await import(resource("/src/lib/subagentLiveProgress.ts"));
      const run = { sessionKey: "/tmp/e2e-subagents-panel:999702", sessionEpoch: "test", turnId: "e2e-subagents-panel-turn",
        runId: "mendel", parentRunId: "parent", attemptId: "attempt-1" };
      useAppStore.setState(state => ({
        runtimeEvents: state.runtimeEvents.map(event => event.type === "subagent.created" && event.subagent.id === "subagent-mendel"
          ? { ...event, subagent: { ...event.subagent, runId: run.runId, parentRunId: run.parentRunId } } : event),
      }));
      const handle = beginSubagentLiveProgress(run, "subagent-mendel", new AbortController().signal);
      for (const file of ["src/components/ChatArea.tsx", "src/components/RightPanel.tsx", "src/components/PlanPanel.tsx", "src/components/SubagentReport.tsx"]) {
        handle.beginTool("read_file", file)();
        handle.observeSource(file);
      }
      const finish = handle.beginTool("read_file", "src/components/SubagentsPanel.tsx");
      Object.assign(window, { fixtureChild: { handle, finish } });
    });
    const history = detail.getByRole("table");
    await expect(history.getByRole("columnheader")).toHaveText(["最近结束的调用", "开始时间"]);
    await expect(history.locator("tbody tr")).toHaveCount(4);
    await expect(history).not.toContainText("SubagentsPanel.tsx");
    await expect(detail.getByRole("status")).toHaveText("正在阅读");
    await expect(detail).toContainText("SubagentsPanel.tsx");
    await page.evaluate(() => {
      const child = (window as any).fixtureChild;
      child.finish();
      child.handle.observeSource("src/components/SubagentsPanel.tsx");
      child.request = child.handle.beginRequest();
      child.request.report({ reasoningChars: 382 });
    });
    await expect(detail).toContainText("正在推理");
    await expect(detail).toContainText("382");
    await expect(history.locator("strong")).toHaveText(["SubagentsPanel.tsx", "SubagentReport.tsx", "PlanPanel.tsx", "RightPanel.tsx", "ChatArea.tsx"]);
    expect(new Set(await history.locator("time").allTextContents()).size).toBe(1);
    for (const theme of ["light", "dark", "black"] as const) {
      await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      if (theme === "black") await page.setViewportSize({ width: 830, height: 800 });
      await expect.poll(() => history.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await detail.screenshot({ path: testInfo.outputPath(`calls-${theme}.png`), animations: "disabled" });
    }
    await page.evaluate(() => (window as any).fixtureChild.request.report({ reasoningChars: 382, answerChars: 824 }));
    await expect(detail).toContainText("正在撰写");
    await expect(detail).toContainText("824");
    await expect(detail).toContainText("RightPanel.tsx");
    await page.getByTestId("right-panel").screenshot({ path: testInfo.outputPath("live.png"), animations: "disabled" });
    await page.getByTestId("subagent-files").click();
    await expect(detail).toContainText("ChatArea.tsx");
    await page.getByTestId("subagent-overview").click();
    await page.evaluate(() => (window as any).fixtureChild.handle.awaitJoin());
    await expect(detail).toContainText("等待主体收集");
    await page.evaluate(() => (window as any).fixtureChild.handle.close());
    await expect(detail).not.toContainText("等待主体收集");
  });

  test("navigates a long report and expands it without losing the selected child", async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=subagents-panel&theme=dark");
    await page.getByTestId("subagent-activity-subagent-mendel").click();
    await page.getByTestId("subagent-list-item-subagent-euler").click();
    const summary = [
      "## 事件投影检查", "已核对 **事件写入、状态投影与面板展示** 三个环节。任务完成后，关闭操作保留最终状态和采纳记录。",
      "| 环节 | 文件 | 结果 |\n| --- | --- | --- |\n| 事件记录 | `turnEvents.ts` | 一致 |\n| 状态投影 | `subagents.ts` | 一致 |",
      "### 关键发现", "- 完成时间与关闭时间分开记录。\n- 关闭任务时保留最后一条有效的执行状态。",
      "### 回归范围", ...Array.from({ length: 45 }, (_, i) => "检查 " + (i + 1) + " · 重新加载历史任务，确认状态和证据仍然对应同一条记录。"),
      "## 验证建议", "核对任务关闭后的报告与活动记录。",
    ].join("\n\n");
    await page.evaluate(async summary => {
      const resource = (path: string) => performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === path).at(-1)?.name ?? path;
      const { useAppStore } = await import(resource("/src/store/useAppStore.ts")) as typeof import("/src/store/useAppStore.ts");
      useAppStore.setState(state => ({
        runtimeEvents: state.runtimeEvents.map(event => event.type === "subagent.updated" && event.subagentId === "subagent-euler"
          ? { ...event, patch: { ...event.patch, summary }, activity: { ...event.activity, title: summary } } : event),
      }));
    }, summary);
    const panel = page.getByTestId("subagents-panel");
    const detail = page.getByTestId("subagent-detail");
    await expect(detail.getByTestId("markdown-table")).toBeInViewport();
    await page.getByTestId("right-panel").screenshot({ path: testInfo.outputPath("report.png"), animations: "disabled" });
    await page.getByTestId("subagent-outline").click();
    await detail.getByRole("button", { name: "验证建议" }).click();
    await expect(detail.getByText("核对任务关闭后的报告与活动记录。")).toBeInViewport();
    await expect(detail.locator(".sa-meter")).toHaveCount(0);
    await page.getByTestId("subagent-expand").click();
    const reader = page.getByRole("dialog");
    await expect(reader).toBeVisible();
    await expect(reader.getByText("核对任务关闭后的报告与活动记录。")).toBeInViewport();
    await expect(reader.locator(".sa-meter")).toHaveCount(0);
    await reader.getByRole("button", { name: "事件投影检查" }).click();
    await expect(reader.getByTestId("markdown-table")).toBeInViewport();
    await reader.screenshot({ path: testInfo.outputPath("reader.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(reader).toHaveCount(0);
    await expect(detail.getByTestId("markdown-table")).toBeInViewport();
    await page.getByTestId("subagent-history").click();
    await expect(detail).not.toContainText("核对任务关闭后的报告与活动记录。");
    await page.getByTestId("subagent-overview").click();
    await page.setViewportSize({ width: 830, height: 640 });
    await expect(panel).toBeVisible();
    await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.screenshot({ path: testInfo.outputPath("narrow.png"), animations: "disabled" });
  });
});
