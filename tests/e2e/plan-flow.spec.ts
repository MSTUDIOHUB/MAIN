import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }
    const files = ((window as any).__PLAN_FLOW_E2E_FILES__ ??= {});
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    internals.transformCallback = () => 0;
    internals.unregisterCallback = () => {};
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index"].includes(cmd)) return [];
      if (cmd === "plugin:event|listen") return 1;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "write_file") {
        files[String(args?.path ?? "")] = String(args?.content ?? "");
        return null;
      }
      if (cmd === "read_file") {
        const path = String(args?.path ?? "");
        if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
        throw new Error(`ENOENT: ${path}`);
      }
      if (cmd === "get_file_metadata") return { path: String(args?.path ?? ""), sizeBytes: 1, modifiedMs: 1 };
      if (cmd === "delete_plan_files") {
        for (const key of Object.keys(files)) {
          if (key.startsWith(".MAIN/plans/")) delete files[key];
        }
        return { removedDocumentIds: [], removedLegacyFiles: 1, protectedPlanFiles: 0 };
      }
      return null;
    };
  });
});

test("Plan review feedback opens in the Capsule and can be submitted", async ({ page }) => {
  await page.goto("/?e2eScenario=plan-flow");

  await expect(page.getByTestId("turn-state-anchor").getByTestId("turn-elapsed-time")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("[PROPOSAL START]");
  await expect(page.locator("body")).not.toContainText("<user_options>");
  await expect(page.locator("body")).not.toContainText("<tool_use>");
  await expect(page.getByTestId("plan-save-button")).toBeVisible();
  await page.getByTestId("plan-save-button").click();
  await expect(page.getByTestId("plan-save-button")).toHaveAttribute("data-save-state", "saved");

  await expect(page.getByTestId("execution-capsule-awaiting-choice")).toHaveCount(0);
  await page.getByTestId("plan-adjust-open").click();
  const adjustmentInput = page.getByTestId("plan-adjust-input");
  await expect(adjustmentInput).toBeVisible();
  await adjustmentInput.click();
  await expect(adjustmentInput).toBeFocused();
  await adjustmentInput.pressSequentially("请把验证步骤写得更具体");

  await page.getByTestId("plan-adjust-submit").click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__CODELY_E2E__?.events?.some(
          (item: { type: string; text?: string }) =>
            item.type === "plan-adjustment-submitted" &&
            item.text === "请把验证步骤写得更具体",
        ) ?? false,
      ),
    )
    .toBe(true);
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        return {
          isPlanApproved: snapshot?.isPlanApproved,
          planStage: snapshot?.planStage,
        };
      }),
    )
    .toEqual({
      isPlanApproved: false,
      planStage: "design",
    });
});

test("plan toolbar navigates, copies the saved Markdown and returns from reading without approval", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 440 });
  await page.goto("/?e2eScenario=plan-flow");
  const panel = page.getByTestId("plan-review-panel");
  const outline = panel.getByRole("button", { name: "计划目录" });
  const expand = panel.getByRole("button", { name: "展开阅读" });
  await panel.getByTestId("plan-save-button").click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (value: string) => { (window as any).planCopy = value; } },
    });
  });
  await panel.getByRole("button", { name: "复制计划" }).click();
  await expect(panel.getByRole("button", { name: "已复制" })).toBeVisible();
  const { copied, saved } = await page.evaluate(() => ({
    copied: (window as any).planCopy, saved: (window as any).__CODELY_E2E__.lastSavedDocument.content,
  }));
  expect(copied).toContain("## 验证方式");
  expect(copied).toBe(saved);

  await outline.click();
  const menu = panel.getByRole("navigation", { name: "计划目录" });
  await expect(menu.getByRole("button")).toHaveText(["Design", "目标", "关键改动", "数据流", "验证方式"]);
  await menu.getByRole("button", { name: "验证方式" }).click();
  await expect(menu).toBeHidden();
  await expect(panel.getByText(/使用 E2E 点击批准/)).toBeInViewport();
  await expand.click();
  const reader = page.getByRole("dialog");
  await expect(reader.getByText(/使用 E2E 点击批准/)).toBeInViewport();
  await expect(reader.getByTestId("plan-approve-button")).toHaveCount(0);
  await reader.getByRole("button", { name: "Design" }).click();
  await expect(reader.locator("article").getByText("Design")).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 850 });
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await reader.screenshot({ path: testInfo.outputPath(`plan-reader-${theme}.png`) });
  }
  await page.setViewportSize({ width: 360, height: 480 });
  await reader.getByRole("button", { name: "计划目录" }).click();
  await expect(reader.getByRole("navigation")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reader.getByRole("navigation")).toBeHidden();
  await expect(reader).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
  await expect(expand).toBeFocused();
  await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(panel.locator("article").getByText("Design")).toBeInViewport();
  await expect(panel.getByTestId("plan-stage-badge")).toHaveText("待审批");
  await expect(panel.getByTestId("plan-save-button")).toHaveAttribute("data-save-state", "saved");
});

test("Plan reading and Capsule review stay legible in light, dark, and black themes", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?e2eScenario=plan-flow");

  const panel = page.getByTestId("plan-review-panel");
  const capsule = page.getByTestId("plan-review-capsule");
  await expect(panel).toHaveCount(1);
  await expect(page.getByTestId("execution-capsule-awaiting-choice")).toHaveCount(0);
  await expect(capsule.getByTestId("plan-review-capsule-approve")).toHaveText("审阅计划");
  const approveBounds = (await capsule.getByTestId("plan-review-capsule-approve").boundingBox())!;
  const adjustBounds = (await capsule.getByTestId("plan-adjust-open").boundingBox())!;
  expect(Math.abs(approveBounds.y - adjustBounds.y)).toBeLessThan(2);
  expect(adjustBounds.x + adjustBounds.width).toBeLessThan(approveBounds.x);
  await expect(page.getByRole("button", { name: "审阅计划", exact: true })).toHaveCount(1);
  await expect(panel.getByTestId("plan-approve-button")).toHaveCount(0);
  await expect(panel.getByTestId("plan-adjust-input")).toHaveCount(0);
  await expect(page.getByTestId("plan-panel-heading")).toHaveText("计划");
  await page.getByLabel("文件", { exact: true }).click();
  await expect(page.getByTestId("plan-adjust-open")).toHaveText("补充或修改");
  await page.getByTestId("plan-adjust-open").click();
  await page.getByTestId("plan-adjust-input").fill("限定为本地运行");
  await expect(capsule.getByTestId("plan-review-capsule-approve")).toBeDisabled();
  await page.getByTestId("plan-adjust-input").clear();
  await expect(capsule.getByTestId("plan-review-capsule-approve")).toBeEnabled();

  for (const themeMode of ["light", "dark", "black"] as const) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__?.setThemeMode?.(mode), themeMode);
    await expect
      .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().themeMode ?? null))
      .toBe(themeMode);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("plan-adjust-input")).toBeEditable();
    await expect(panel.locator(".plan-panel-toolbar")).toHaveCSS("border-bottom-width", "0px");
    await expect(capsule.getByTestId("plan-review-capsule-approve")).toBeInViewport();
    await panel.screenshot({ path: testInfo.outputPath(`plan-panel-review-${themeMode}.png`) });
    await capsule.screenshot({ path: testInfo.outputPath(`plan-capsule-${themeMode}.png`) });
  }
});

for (const viewportWidth of [900, 1100, 1120] as const) {
  test(`Plan review remains operable in the responsive drawer at ${viewportWidth}px`, async ({ page }) => {
    await page.setViewportSize({ width: viewportWidth, height: 900 });
    await page.goto("/?e2eScenario=plan-flow");

    const shell = page.getByTestId("right-panel");
    await expect(page.getByTestId("plan-review-capsule-approve")).toBeVisible();
    if (!await shell.isVisible()) await page.getByTestId("top-plan-panel-button").click();
    await expect(shell).toBeVisible();
    await expect(shell).toHaveAttribute("data-panel-tab", "plan");
    await expect(shell).toHaveAttribute("data-turn-lifecycle", "action_required");
    await expect(shell).toHaveAttribute("data-action-kind", "plan_review");
    await expect(page.getByTestId("right-panel-resizer")).toBeHidden();
    await expect(page.getByTestId("plan-review-panel")).toHaveAttribute("data-plan-presentation", "review");
    await expect(shell.getByTestId("plan-approve-button")).toHaveCount(0);
    await expect
      .poll(async () => shell.evaluate((element) => getComputedStyle(element).position))
      .toBe("fixed");

    const bounds = await shell.boundingBox();
    expect(bounds).not.toBeNull();
    expect(Math.round((bounds?.x || 0) + (bounds?.width || 0))).toBe(viewportWidth);
    if (viewportWidth >= 1100) {
      const capsule = page.getByTestId("agent-explanation-capsule");
      // Moving between docked and fixed layouts must leave the live decision reachable.
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(shell).not.toHaveCSS("position", "fixed");
      await page.setViewportSize({ width: viewportWidth, height: 720 });
      await expect(shell).toHaveCSS("position", "fixed");
      await expect.poll(async () => {
        const card = (await capsule.boundingBox())!;
        const drawer = (await shell.boundingBox())!;
        return card.x + card.width < drawer.x;
      }).toBe(true);
      await capsule.getByTestId("plan-review-more").click();
      await expect(capsule.getByTestId("plan-reject-delete-button")).toBeInViewport();
      await page.keyboard.press("Escape");
    }

    await page.getByTestId("right-panel-close").click();
    await expect(shell).toHaveCount(0);
    await page.getByTestId("plan-review-capsule-approve").click();
    await expect(page.getByTestId("plan-approve-button")).toBeInViewport();
  });
}

test("plan review offers only the approved execution without a separate collaboration mode", async ({page}) => {
  await page.goto("/?e2eScenario=plan-flow");
  const open = page.getByTestId("plan-review-capsule-approve");
  const option = page.getByTestId("plan-collaboration-checkbox");
  await open.click();
  await expect(option).toHaveCount(0);
  await page.getByRole("button", {name: "稍后审阅"}).click();
  await expect(page.getByTestId("plan-stage-badge")).toContainText("待审批");
  await open.click();
  await expect(option).toHaveCount(0);
  await page.getByTestId("plan-approve-button").click();
  await expect(page.getByTestId("plan-approval-dialog")).toBeHidden();
});

test("plan flow supports save then approve and finish", async ({ page }) => {
  await page.goto("/?e2eScenario=plan-flow");

  await expect(page.getByTestId("plan-stage-badge")).toContainText("待审批");
  await expect(page.getByTestId("plan-save-button")).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().planTasks?.length ?? -1),
    )
    .toBe(0);

  await page.getByTestId("plan-save-button").click();
  await expect(page.getByTestId("plan-save-button")).toHaveAttribute("data-save-state", "saved");

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.savedDocuments?.length ?? 0),
    )
    .toBe(1);

  await expect(page.getByTestId("execution-capsule-awaiting-choice")).toHaveCount(0);
  await expect(page.getByTestId("plan-approve-button")).toHaveCount(0);
  await expect(page.getByTestId("plan-reject-button")).toBeVisible();
  await expect(page.getByTestId("plan-reject-button")).toHaveText("保留计划并结束");
  await expect(page.getByTestId("plan-reject-delete-button")).toBeHidden();
  await page.getByTestId("plan-review-more").click();
  await expect(page.getByTestId("plan-reject-button")).toBeVisible();
  const remove = page.getByTestId("plan-reject-delete-button");
  await remove.click();
  const confirmDelete = page.getByRole("dialog", { name: "拒绝并删除计划？" });
  await expect(confirmDelete.getByRole("button", { name: "返回" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmDelete).toHaveCount(0);
  await expect(remove).toBeFocused();
  await expect(page.getByTestId("plan-adjust-input")).toHaveCount(0);
  await page.getByTestId("plan-review-more").press("Escape");
  // Adjustment is covered by the dedicated test above. Submitting one here
  // would intentionally invalidate this exact review lease, so approving the
  // stale bytes afterward would contradict the production contract.

  const userCountBeforeApproval = await page.evaluate(
    () => (window as any).__CODELY_E2E__?.getSnapshot?.().taskFlowUserCount ?? 0,
  );

  await page.getByTestId("plan-review-capsule-approve").click();
  await expect(page.getByTestId("plan-approval-dialog")).toBeVisible();
  await page.getByTestId("plan-approve-button").click();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const event = (window as any).__CODELY_E2E__?.events?.find(
          (item: { type: string }) => item.type === "tasks-rewritten",
        );
        if (!event) return null;
        return {
          stage: event.stage,
          firstStatuses: event.statuses.slice(0, 3),
          preservedRuntimeTasks: event.statuses.length >= 3,
        };
      }),
    )
    .toEqual({
      stage: "executing",
      firstStatuses: ["completed", "in_progress", "pending"],
      preservedRuntimeTasks: true,
    });

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        const visibleTurns = snapshot?.visibleConversationTurns || [];
        const planTurn = visibleTurns.find((turn: { id?: string }) => turn.id === "e2e-plan-flow-turn");
        const executionChild = visibleTurns.find(
          (turn: { parentPlanTurnId?: string | null }) =>
            turn.parentPlanTurnId === "e2e-plan-flow-turn",
        );
        return {
          taskFlowUserCount: snapshot?.taskFlowUserCount,
          visibleTurnCount: visibleTurns.length,
          planTurnIsExecutingOrComplete: ["executing", "completed_with_changes", "done"].includes(planTurn?.status || ""),
          hasExecutionChild: Boolean(executionChild),
          currentTurnId: snapshot?.currentTurnId || null,
          currentTurnParent: snapshot?.currentTurnParentPlanTurnId || null,
        };
      }),
    )
    .toEqual({
      taskFlowUserCount: userCountBeforeApproval,
      visibleTurnCount: 1,
      planTurnIsExecutingOrComplete: true,
      hasExecutionChild: false,
      currentTurnId: "e2e-plan-flow-turn",
      currentTurnParent: null,
    });

  await expect(page.getByTestId("plan-stage-badge")).toContainText("已完成");
  await expect
    .poll(async () =>
      page.evaluate(() =>
        Boolean(
          (window as any).__CODELY_E2E__?.getSnapshot?.().planTasks?.every(
            (task: { status: string }) => task.status === "completed",
          ),
        ),
      ),
    )
    .toBe(true);

  await expect
    .poll(async () =>
      page.evaluate(() => Boolean((window as any).__CODELY_E2E__?.completed)),
    )
    .toBe(true);
});

test("clearing plan files from file panel removes the global plan toolbar button", async ({ page }) => {
  await page.goto("/?e2eScenario=plan-flow");

  await expect(page.getByTestId("top-plan-panel-button")).toBeVisible();
  await expect(page.getByTestId("plan-panel-heading")).toBeVisible();

  await page.getByLabel("文件").click();
  await page.getByTestId("workspace-tree-more-button").click();
  await expect(page.getByTestId("workspace-clear-plan-files-button")).toBeVisible();
  await page.getByTestId("workspace-clear-plan-files-button").click();

  await expect(page.getByTestId("top-plan-panel-button")).toHaveCount(0);
  await expect(page.getByTestId("plan-panel-heading")).toHaveCount(0);
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        return {
          artifacts: snapshot?.planArtifactPaths?.length ?? -1,
          tasks: snapshot?.planTasks?.length ?? -1,
          stage: snapshot?.planStage ?? null,
          showPlanPanel: snapshot?.showPlanPanel ?? null,
          rightPanelTab: snapshot?.rightPanelTab ?? null,
        };
      }),
    )
    .toEqual({
      artifacts: 0,
      tasks: 0,
      stage: "idle",
      showPlanPanel: false,
      rightPanelTab: "terminal",
    });
});

test("plan approval quick reply cannot bypass a formal PlanPanel review request", async ({ page }) => {
  await page.goto("/?e2eScenario=plan-quick-reply-approval");

  await expect(page.getByTestId("execution-capsule-awaiting-choice")).toBeVisible();
  await expect(page.getByTestId("execution-capsule-reply-option-0")).toContainText("批准执行");
  await expect(page.getByTestId("execution-capsule-reply-option-1")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-custom-reply-badge")).toHaveText("2.");
  await expect(page.getByTestId("execution-capsule-custom-reply-input")).toHaveAttribute("placeholder", "说明需要如何调整，或提出其他要求");
  await expect(page.getByRole("button", { name: "结束本轮" })).toBeVisible();

  await page.getByTestId("execution-capsule-reply-option-0").click();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
        return {
          isPlanApproved: snapshot?.isPlanApproved,
          planStage: snapshot?.planStage,
          taskFlowUserCount: snapshot?.taskFlowUserCount,
        };
      }),
    )
    .toEqual({
      isPlanApproved: false,
      planStage: "design",
      taskFlowUserCount: 1,
    });
  await expect(page.getByTestId("plan-approve-button")).toHaveCount(0);

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
        return {
          classifiedAsApproval: entries.some((entry: { source?: string; message?: string }) =>
            entry.source === "ui.quickReply_plan_approval" &&
            String(entry.message || "").includes("先运行诊断脚本")
          ),
          blockedWithoutReviewRequest: entries.some((entry: { source?: string }) =>
            entry.source === "store.plan_approval_blocked_missing_review_request"),
        };
      }),
    )
    .toEqual({
      classifiedAsApproval: true,
      blockedWithoutReviewRequest: true,
    });
});

for (const scenario of ["plan-quick-reply-materialize-gemma", "plan-quick-reply-materialize-qwen"] as const) {
  test(`${scenario} blocks visible chat Markdown instead of materializing it as a Plan`, async ({ page }) => {
    await page.goto(`/?e2eScenario=${scenario}`);

    await expect(page.getByTestId("execution-capsule-awaiting-choice")).toBeVisible();
    await expect(page.getByTestId("execution-capsule-reply-option-0")).toContainText("批准执行");
    await expect(page.getByTestId("execution-capsule-reply-option-1")).toHaveCount(0);
    await expect(page.getByTestId("execution-capsule-custom-reply-badge")).toHaveText("2.");

    await page.getByTestId("execution-capsule-reply-option-0").click();

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
          return {
            isPlanApproved: snapshot?.isPlanApproved,
            planStage: snapshot?.planStage,
            planArtifactPaths: snapshot?.planArtifactPaths || [],
            taskFlowUserCount: snapshot?.taskFlowUserCount,
          };
        }),
      )
      .toEqual({
        isPlanApproved: false,
        planStage: "idle",
        planArtifactPaths: [],
        taskFlowUserCount: 1,
      });
    await expect(page.getByTestId("plan-approve-button")).toHaveCount(0);

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
          return {
            materialized: entries.some((entry: { source?: string }) =>
              entry.source === "ui.quickReply_plan_materialized",
            ),
            bypassedExecute: entries.some((entry: { source?: string; message?: string }) =>
              entry.source === "store.session_run_start" &&
              String(entry.message || "").includes('"intent":"execute"') &&
              String(entry.message || "").includes('"planStage":"idle"'),
            ),
            blockedWithoutReviewRequest: entries.some((entry: { source?: string }) =>
              entry.source === "ui.quickReply_plan_approval_blocked"),
          };
        }),
      )
      .toEqual({
        materialized: false,
        bypassedExecute: false,
        blockedWithoutReviewRequest: true,
      });
  });
}
