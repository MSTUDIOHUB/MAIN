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
    await expect(panel).toContainText("模型请求并发探测中（主体 1 + 探测子流 1）");
    await expect(panel).toContainText("qwen3.6-35b-a3b");
    await expect(page.getByTestId("subagent-section-active")).toContainText("活跃 1");
    await expect(page.getByTestId("subagent-section-done")).toContainText("已结束 2");
    await expect(page.getByTestId("subagent-list-item-subagent-mendel"))
      .toHaveAttribute("data-subagent-section", "active");
    await expect(page.getByTestId("subagent-list-item-subagent-euler"))
      .toHaveAttribute("data-subagent-section", "done");
    await expect(page.getByTestId("subagent-detail")).toContainText("Mendel");
    await expect(page.getByTestId("subagent-detail")).toContainText("src/components/ChatArea.tsx");
    await expect(page.getByTestId("stop-subagent-button")).toBeVisible();

    await page.getByTestId("subagent-list-item-subagent-euler").click();
    await expect(page.getByTestId("subagent-detail")).toContainText("Euler");
    await expect(page.getByTestId("subagent-detail")).toContainText("事件投影保持完成状态");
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
    await expect(page.getByTestId("subagent-detail")).toContainText("已降级由主体接管");
    await expect(page.getByTestId("subagent-detail")).toContainText("已定位共享模型通道与内存采样入口");
    await expect(page.getByTestId("subagent-detail")).toContainText("接管原因");
    await expect(page.getByTestId("subagent-detail")).toContainText("memory pressure");
    await expect(page.getByTestId("subagent-detail")).not.toContainText("可用内存低于预留线");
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
      await expect(page.getByTestId("subagent-detail")).toContainText("Mendel");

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
      await page.screenshot({ path: testInfo.outputPath(`subagents-${theme}.png`), fullPage: true });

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
      await expect(detail).toContainText("新证据 6 · 返回 1 · 交付 0 · 采用 0");
      await detail.screenshot({ path: testInfo.outputPath(`truncated-${theme}.png`), animations: "disabled" });
    });
  }
});
