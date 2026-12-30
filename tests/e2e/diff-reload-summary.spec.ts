import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }

    const workspace = "/tmp/e2e-diff-reload";
    const resolvePath = (path: unknown) => {
      const raw = String(path ?? "");
      if (raw.startsWith("/")) return raw;
      return `${workspace}/${raw.replace(/^\/+/, "")}`;
    };
    const files: Record<string, string> = {
      [`${workspace}/src/main.ts`]: [
        "export function main() {",
        "  const title = 'new main';",
        "  return title;",
        "}",
      ].join("\n"),
      [`${workspace}/src/utils/helper.ts`]: [
        "export const helper = () => 'after';",
        "export const status = 'ready';",
      ].join("\n"),
      [`${workspace}/src/generated.ts`]: "export const generated = true;\n",
    };
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

    (window as any).__DIFF_REVERT_TEST__ = {
      files,
      calls,
      read(path: string) {
        return files[resolvePath(path)];
      },
      has(path: string) {
        return Object.prototype.hasOwnProperty.call(files, resolvePath(path));
      },
      set(path: string, content: string) {
        files[resolvePath(path)] = content;
      },
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= {
      unregisterListener: () => {},
    };
    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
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
      calls.push({ cmd, args });
      if (cmd === "plugin:event|listen") return Number(args?.handler ?? callbackId++);
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "get_workspace_root") return workspace;
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") return String(args?.path ?? workspace);
      if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index"].includes(cmd)) return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "load_project_session") return {};
      if (cmd === "list_canvas_boards") return [];
      if (cmd === "canvas_dependency_graph") {
        return {
          root: 0, kind: "modules", capturedAt: Date.now(), skipped: 0, unresolved: 0, truncated: false,
          paths: [args?.path, "src/main.ts"], links: [[1, 0, 3, false]],
        };
      }
      if (cmd === "get_file_metadata") {
        const path = resolvePath(args?.path);
        if (!Object.prototype.hasOwnProperty.call(files, path)) throw new Error(`ENOENT: ${path}`);
        return { path, sizeBytes: files[path].length, modifiedMs: 1 };
      }
      if (cmd === "read_file") {
        const path = resolvePath(args?.path);
        if (!Object.prototype.hasOwnProperty.call(files, path)) throw new Error(`ENOENT: ${path}`);
        return files[path];
      }
      if (cmd === "write_file") {
        files[resolvePath(args?.path)] = String(args?.content ?? "");
        return null;
      }
      if (cmd === "delete_workspace_path") {
        delete files[resolvePath(args?.path)];
        return null;
      }
      if (cmd === "list_directory") return [];
      if (cmd === "get_pty_status") {
        return {
          active: false,
          running: false,
          pid: null,
          exitCode: 0,
          bufferStartOffset: 0,
          bufferEndOffset: 0,
          bufferBytes: 0,
          tail: "",
        };
      }
      if (cmd === "spawn_pty" || cmd === "read_pty_buffer" || cmd === "resize_pty") return null;
      return null;
    };
  });
});

test("live file changes are reachable without opening turn activity", async ({ page }) => {
  await page.goto("/?e2eScenario=live-edit-diff-steps");

  const activity = page.getByTestId("live-turn-process-toggle");
  await expect(activity).toHaveAttribute("aria-expanded", "false");
  const changes = page.getByTestId("turn-changes-toggle");
  await expect(changes).toContainText("3 个文件");
  await expect(page.getByTestId("turn-outputs")).toHaveCount(0);
  await expect(page.getByTestId("turn-output-download")).toHaveCount(0);
  await changes.click();
  const details = page.getByTestId("turn-changes-details");
  await expect(details.getByTestId("turn-output-download")).toHaveCount(3);
  await expect(details.getByRole("button", { name: "下载本轮快照 main.ts" })).toBeVisible();
  await expect(details.getByTestId("turn-change-impact")).toHaveCount(0);
  await expect(details.getByTestId("turn-change-entry").filter({ hasText: "helper.ts" })).toBeVisible();
  await expect(details.getByTestId("turn-change-entry").filter({ hasText: "generated.ts" })).toBeVisible();
  const main = details.getByTestId("turn-change-entry").filter({ hasText: "main.ts" });
  await expect(main.getByText("+2")).toBeVisible();
  await expect(main.getByText("-1")).toBeVisible();
  await expect(activity).toHaveAttribute("aria-expanded", "false");

  await main.click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/main.ts");
  await activity.click();
  await expect(page.getByTestId("turn-changes-toggle")).toHaveCount(1);
});

test("a finished Turn scans only the chosen file on demand, without opening Diff or saving a board", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  const effects = () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.calls
    .filter(({ cmd }) => ["canvas_dependency_graph", "save_canvas_board", "write_file"].includes(cmd)));
  await page.getByTestId("turn-changes-toggle").click();
  const action = page.getByRole("button", { name: "在画布中分析依赖 · src/utils/helper.ts" });
  await expect(action).toBeVisible();
  await action.focus();
  expect(await effects()).toEqual([]);
  await action.press("Enter");
  const view = page.getByTestId("canvas-answer-view");
  await expect(view).toHaveAttribute("data-view", "impact");
  await expect(view.getByTestId("impact-count")).toHaveText("1");
  await expect(view.getByTestId("impact-panel")).toContainText("src/utils/helper.ts");
  await expect(page.getByTestId("diff-panel-title")).toHaveCount(0);
  await view.getByTestId("quote-canvas-answer").click();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(/src\/main\.ts:3 → src\/utils\/helper\.ts/);
  await view.getByTestId("return-to-conversation").click();
  await expect(view).toHaveCount(0);
  await expect(action).toBeFocused();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(/src\/utils\/helper\.ts/);
  expect(await effects()).toEqual([
    { cmd: "canvas_dependency_graph", args: { workspace: "/tmp/e2e-diff-reload", path: "src/utils/helper.ts" } },
  ]);
});

test("returning from dependency analysis scrolls only the transcript after a long reply", async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 1696 });
  await page.goto("/?e2eScenario=diff-reload-summary");
  const changes = page.getByTestId("turn-changes-toggle");
  await expect(changes).toBeVisible();
  await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const content = Array.from({ length: 80 }, (_, i) => "第 " + (i + 1) + " 项验证通过。").join("\n\n");
    useAppStore.setState(state => ({ taskFlow: state.taskFlow.map(block =>
      block.type === "agent" ? { ...block, content } : block) }));
  });

  const chat = page.getByTestId("chat-scroll-container");
  await expect.poll(() => chat.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await changes.click();
  const action = page.getByRole("button", { name: "在画布中分析依赖 · src/utils/helper.ts" });
  const workbench = page.locator("[data-workbench-surface]");
  const composerBottom = () => page.getByTestId("composer-input-shell").evaluate(el => el.getBoundingClientRect().bottom);
  const originalBottom = await composerBottom();
  for (const method of ["click", "Escape"]) {
    await action.click();
    await expect(page.getByTestId("impact-count")).toHaveText("1");
    const back = page.getByTestId("return-to-conversation");
    if (method === "click") {
      await back.click();
    } else {
      // Returning must still reveal the source if the reader scrolled away in split view.
      await chat.evaluate(el => { el.scrollTop = 0; });
      await expect(action).not.toBeInViewport();
      await back.press("Escape");
    }
    await expect(workbench).toHaveAttribute("data-workbench-surface", "main");
    await expect(action).toBeFocused();
    await expect(action).toBeInViewport({ ratio: 1 });
    expect(await workbench.evaluate(el => el.scrollTop)).toBe(0);
    await expect(page.getByTestId("workspace-sidebar")).toBeInViewport({ ratio: 1 });
    expect(await composerBottom()).toBeCloseTo(originalBottom, 0);
  }
});

test("dependency actions follow Canvas path support, including Unity assets and documentation", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await expect(page.getByTestId("turn-changes-toggle")).toBeVisible();
  await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const paths = ["Assets/Play/Player.cs", "docs/balance.md", "../external.ts"];
    useAppStore.setState(state => ({ taskFlow: state.taskFlow.map(block => block.diff
      ? { ...block, diff: { ...block.diff, path: paths.shift() } } : block) }));
  });
  await page.getByTestId("turn-changes-toggle").click();
  await expect(page.getByTestId("turn-change-impact")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "在画布中分析依赖 · Assets/Play/Player.cs" })).toBeVisible();
  await expect(page.getByRole("button", { name: "在画布中分析依赖 · docs/balance.md" })).toBeVisible();
  await expect(page.getByTestId("turn-change-entry").filter({ hasText: "../external.ts" })).toBeVisible();
});

test("intermediate stage conclusions fold inside process archive while final conclusion stays visible", async ({ page }) => {
  await page.goto("/?e2eScenario=stage-conclusion-preserved");

  await expect(page.getByText("阶段性结论：我已经定位到编译错误的根因。")).toHaveCount(0);
  await expect(page.getByText("已完成当前修复并保留阶段性结论。")).toBeVisible();
  const processCard = page.locator('[data-testid="live-turn-process-timeline"], [data-testid="turn-activity-archive"]').first();
  await expect(processCard).toBeVisible();
  await processCard.getByTestId("turn-process-archive-toggle").click();
  const stepToggles = processCard.getByTestId("turn-archive-step-toggle");
  const toggleCount = await stepToggles.count();
  for (let i = 0; i < toggleCount; i += 1) {
    await stepToggles.nth(i).click();
  }
  await expect(processCard).toContainText("阶段性结论：我已经定位到编译错误的根因。");
  await expect(processCard).toContainText("下一步我会直接修复这些文件并运行验证。");
});

test("diff summary exposes concrete files and remains clickable after reload", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  // The archive and file changes remain separately accessible on a completed Turn.
  const processDisclosure = page.getByTestId("turn-process-archive-toggle");
  await expect(processDisclosure).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("turn-changes-toggle")).toContainText("3 个文件");
  await expect(page.getByTestId("turn-process-disclosure")).toHaveCount(0);
  await expect(page.getByTestId("live-turn-process-toggle")).toHaveCount(0);
  await page.getByTestId("turn-changes-toggle").click();
  await expect(page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" })).toBeVisible();
  await expect(page.getByTestId("turn-change-entry").filter({ hasText: "helper.ts" })).toBeVisible();
  await expect(page.getByTestId("turn-change-entry").filter({ hasText: "generated.ts" })).toBeVisible();
  await processDisclosure.click();
  await expect(page.getByTestId("turn-archive-step").filter({ hasText: "npm test -- --runInBand" })).toBeVisible();
  await expect(page.getByText("已完成三个文件的修改，你可以在摘要卡中查看每个文件的 Diff。")).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const changes = document.querySelector('[data-testid="turn-changes-toggle"]');
        const disclosure = document.querySelector('[data-testid="turn-process-archive-toggle"]');
        const conclusion = Array.from(document.querySelectorAll(".chat-agent-content"))
          .find((node) => node.textContent?.includes("已完成三个文件的修改"));
        if (!changes || !disclosure || !conclusion) return false;
        return disclosure.getBoundingClientRect().top < conclusion.getBoundingClientRect().top &&
          conclusion.getBoundingClientRect().top < changes.getBoundingClientRect().top;
      }),
    )
    .toBe(true);

  await page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" }).click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/main.ts");

  await expect
    .poll(async () =>
      page.evaluate(() => ({
        showDiff: Boolean((window as any).__CODELY_E2E__?.getSnapshot?.().showDiff),
        selectedDiffTaskId: (window as any).__CODELY_E2E__?.getSnapshot?.().selectedDiffTaskId ?? null,
      })),
    )
    .toMatchObject({
      showDiff: true,
    });
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().selectedDiffTaskId ?? null),
    )
    .not.toBeNull();

  await page.reload();

  await expect(page.getByTestId("turn-changes-toggle")).toContainText("3 个文件");
  await expect(page.getByTestId("turn-process-archive-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("turn-changes-toggle")).toHaveAttribute("aria-expanded", "false");
  await page.getByTestId("turn-changes-toggle").click();

  await page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" }).click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/main.ts");

  await page.getByTestId("turn-change-entry").filter({ hasText: "helper.ts" }).click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/utils/helper.ts");
});

test("changed files distinguish a failed check from a newer edit awaiting validation", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await expect(page.getByTestId("turn-changes-toggle")).toBeVisible();
  for (const editedAgain of [false, true]) {
    await page.evaluate(async changed => {
      const storeUrl = performance.getEntriesByType("resource")
        .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
      const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
      const runtime = await import("/src/lib/runtime/index.ts");
      const { currentWorkspace, currentTurnId, planLifecycle } = useAppStore.getState();
      const turn = { workspaceKey: currentWorkspace, turnId: currentTurnId!, clientSubmissionId: "changes",
        sessionKey: planLifecycle.sessionKey!, sessionEpoch: planLifecycle.sessionEpoch! };
      const run = { ...turn, runId: "changes-run", parentRunId: null, attemptId: "attempt" };
      let aggregate: any = null;
      const append = (type: string, fields: Record<string, unknown>) => {
        const sequence = aggregate?.nextSequence ?? 0;
        aggregate = runtime.transition(aggregate, { type, sequence, eventId: String(sequence), at: sequence + 1,
          schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...(sequence ? { run } : {}), ...fields } as any);
      };
      append("turn.admitted", { turn, strategy: "execute", objective: "修改文件", constraints: [], acceptanceCriteria: ["测试通过"] });
      append("run.started", { phase: "acting" });
      const target = "src/main.ts";
      const edit = (id: string, previousVersion: string, version: string) => {
        append("command.scheduled", { command: { run, phase: "acting", kind: "execute_tool", idempotencyKey: id,
          payload: { toolName: "write_file", arguments: { path: target } } } });
        append("tool.completed", { idempotencyKey: id, status: "succeeded", effectKind: "workspace_change",
          evidence: [{ id, kind: "mutation", target, previousVersion, version }] });
      };
      edit("write", "a".repeat(64), "b".repeat(64));
      append("command.scheduled", { command: { run, phase: "acting", kind: "execute_validation", idempotencyKey: "check",
        payload: { toolName: "run_command", arguments: { command: "npm test" } } } });
      append("validation.completed", { idempotencyKey: "check", passed: false, failureKind: "execution_failed",
        evidence: [], ...runtime.deriveRuntimeV2ValidationBoundary(aggregate, [target]) });
      if (changed) edit("repair", "b".repeat(64), "c".repeat(64));
      const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
      useAppStore.setState({ runtimeV2Checkpoints: { [turn.turnId]: checkpoint } });
    }, editedAgain);

    const badge = page.getByTestId("turn-validation-summary");
    const detail = editedAgain ? "当前版本待验证" : "验证未通过";
    await expect(badge).toHaveText(editedAgain ? "待验证" : "验证未通过");
    await expect(badge).toHaveAttribute("title", detail);
    await expect(page.getByTestId("turn-process-archive-toggle")).toContainText(detail);
    for (const theme of ["light", "dark", "black"]) {
      await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await badge.screenshot({ path: testInfo.outputPath(`checks-${editedAgain ? "pending" : "failed"}-${theme}.png`) });
    }
  }
});

test("the Diff panel uses a single undo arrow on both revert actions", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.getByTestId("turn-changes-toggle").click();
  await page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" }).click();
  const all = page.getByTestId("diff-revert-all");
  const file = page.getByTestId("diff-revert-file").first();
  for (const button of [all, file]) {
    await expect(button.locator('svg[data-icon="undo"]')).toBeVisible();
    await expect(button.locator("svg")).toHaveAttribute("aria-hidden", "true");
  }
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(file).toBeVisible();
    const top = (await all.boundingBox())!;
    const bottom = (await file.boundingBox())!;
    await page.screenshot({
      path: testInfo.outputPath(`undo-${theme}.png`), animations: "disabled",
      clip: { x: top.x - 18, y: top.y - 8, width: bottom.x + bottom.width - top.x + 26, height: bottom.y + bottom.height - top.y + 16 },
    });
  }
});

test("diff panel reverts one file with confirmation and updates the summary", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  await page.getByTestId("turn-changes-toggle").click();
  await page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" }).click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/main.ts");

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("src/main.ts");
    await dialog.accept();
  });
  await page.locator('[data-testid="diff-revert-file"][data-diff-path="src/main.ts"]').click();

  await expect(page.locator('[data-testid="diff-revert-status"]').filter({ hasText: "已撤销" })).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.read("src/main.ts")))
    .toBe([
      "export function main() {",
      "  return 'old main';",
      "}",
    ].join("\n"));
  await expect(page.getByTestId("turn-changes-toggle")).toContainText("2 个文件");
  await expect(page.getByTestId("turn-change-entry").filter({ hasText: "main.ts" })).toHaveCount(0);
});

test("diff panel reverts all files and deletes files created by the AI", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  await page.getByTestId("turn-changes-toggle").click();
  await page.getByTestId("turn-change-entry").filter({ hasText: "helper.ts" }).click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("src/utils/helper.ts");

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("3 个文件");
    await dialog.accept();
  });
  await page.getByTestId("diff-revert-all").click();

  await expect
    .poll(async () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.read("src/main.ts")))
    .toBe([
      "export function main() {",
      "  return 'old main';",
      "}",
    ].join("\n"));
  await expect
    .poll(async () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.read("src/utils/helper.ts")))
    .toBe([
      "export const helper = () => 'before';",
      "export const status = 'draft';",
    ].join("\n"));
  await expect
    .poll(async () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.has("src/generated.ts")))
    .toBe(false);
  await expect(page.getByTestId("turn-change-entry")).toHaveCount(0);
});

test("diff revert refuses to overwrite later user edits", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  await page.getByTestId("turn-changes-toggle").click();
  await page.getByTestId("turn-change-entry").filter({ hasText: "helper.ts" }).click();
  await page.evaluate(() => {
    (window as any).__DIFF_REVERT_TEST__.set("src/utils/helper.ts", "manual edit\n");
  });

  page.once("dialog", async (dialog) => {
    await dialog.accept();
  });
  await page.locator('[data-testid="diff-revert-file"][data-diff-path="src/utils/helper.ts"]').click();

  await expect(page.locator('[data-testid="diff-revert-status"]').filter({ hasText: "撤销失败" })).toBeVisible();
  await expect(page.getByText("文件内容已经变化，未覆盖后续改动。")).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__DIFF_REVERT_TEST__.read("src/utils/helper.ts")))
    .toBe("manual edit\n");
});

test("partial compiler handoff keeps one expanded, attributable report across persisted and legacy final blocks", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await expect(page.getByTestId("turn-changes-toggle")).toBeVisible();
  const turnId = await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
    const store = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const runtime = await import("/src/lib/runtime/index.ts");
    const state = store.useAppStore.getState();
    const turn = { workspaceKey: state.currentWorkspace!, turnId: state.currentTurnId!, clientSubmissionId: "report",
      sessionKey: state.planLifecycle.sessionKey!, sessionEpoch: state.planLifecycle.sessionEpoch! };
    const run = { ...turn, runId: "report-run", parentRunId: null, attemptId: "attempt" };
    let aggregate: any = null;
    const append = (type: string, fields: Record<string, unknown>) => {
      const sequence = aggregate?.nextSequence ?? 0;
      aggregate = runtime.transition(aggregate, { type, sequence, eventId: String(sequence), at: sequence + 1,
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...(sequence ? { run } : {}), ...fields } as any);
    };
    const schedule = (name: string, payload: Record<string, unknown>, kind = "execute_tool") => {
      append("command.scheduled", { command: { run, phase: "acting", kind, idempotencyKey: name, payload } });
    };
    append("turn.admitted", { turn, strategy: "execute", objective: "修复队列清空逻辑", constraints: [],
      completionRequirement: { kind: "workspace_change" }, acceptanceCriteria: ["修复清空逻辑"] });
    append("run.started", { phase: "acting" });
    const path = "Assets/Queue.cs";
    const version = "sha256-" + "b".repeat(64);
    schedule("edit", { toolName: "write_file", arguments: { path } });
    append("tool.completed", { idempotencyKey: "edit", status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "write", kind: "mutation", target: path, previousVersion: "deleted", version }] });
    const compile = runtime.decideNextCommands(aggregate, { checkUnityCompilation: true })[0]!;
    append("command.scheduled", { command: compile });
    append("tool.completed", { idempotencyKey: compile.idempotencyKey, status: "failed", effectKind: "observation",
      failureKind: "execution_failed", failureReasonCode: "unity_compilation_unavailable", evidence: [],
      modelContent: JSON.stringify({ status: "unavailable", projectRoot: ".", source: "dotnet_roslyn", kind: "csharp",
        message: "DOTNET_REFERENCE_UNAVAILABLE: Example.dll", targets: [{ path, version }],
        missingPackage: { package: "com.example.library", reference: "Example.dll", assembly: "Game" } }) });
    for (const fail of [true, false]) {
      const name = fail ? "old" : "new";
      schedule(name, { toolName: "run_isolated_test", arguments: {} });
      append("tool.completed", { idempotencyKey: name, status: fail ? "failed" : "succeeded", effectKind: "observation",
        presentation: { toolName: "run_isolated_test", target: "probe" }, evidence: [],
        isolatedTest: { sources: [{ path, version }], sourcesCurrent: true, cleanup: { verified: true },
          requestDigest: name, outcome: fail ? "process_failed" : "exited_zero", exitCode: fail ? 1 : 0 } });
    }
    schedule("answer", { mode: "execute" }, "request_model");
    append("provider.responded", { idempotencyKey: "answer", result: { toolCalls: [], diagnostics: [],
      visibleText: "<think>PRIVATE_TEXT</think>**队列改动说明**\n\n清空队列时释放已借出的对象。\n\n局部检查已执行，工程编译尚未确认。",
      withheldReason: "awaiting_execution_evidence" } });
    const reason = "项目编译依赖不可用。";
    schedule("final", { resultKind: "partial", resultReason: reason }, "finalize_turn");
    append("command.completed", { idempotencyKey: "final", status: "succeeded" });
    const outcome = { resultKind: "partial", reason, completedAt: Date.now(), finalProjectionId: "report-final" };
    append("phase.changed", { phase: "finalizing", reason: "settle" });
    append("run.completed", { outcome });
    const projection = runtime.buildRuntimeV2FinalProjection(aggregate, "report-final", "partial", reason);
    append("projection.published", { projection, projectionId: projection.id, audience: "final" });
    append("turn.completed", { outcome, runId: run.runId, turn });
    const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
    const taskFlow = store.sanitizeTaskBlocksForPersist(state.taskFlow.map(block => block.type === "agent"
      ? { ...block, visibility: "assistant_final", runtimeProjectionKey: projection.dedupeKey, content: projection.markdown } : block));
    const final = taskFlow.find(block => block.type === "agent");
    if (final?.runtimeProjectionKey !== projection.dedupeKey) throw new Error("Projection key lost on persist");
    store.useAppStore.setState({ taskFlow, runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint }),
      conversationTurns: state.conversationTurns.map(item => ({ ...item, clientSubmissionId: turn.clientSubmissionId,
        summary: projection.markdown, status: "done", runtimeOutcome: { status: "completed", runId: run.runId,
          resultKind: "partial", parentRunId: null, reason, updatedAt: Date.now() } })) });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => {
      (window as any).__copiedReport = text;
    } } });
    (window as any).__restoreLegacyReport = () => store.useAppStore.setState({
      taskFlow: taskFlow.map(block => block.type === "agent" ? { ...block, runtimeProjectionKey: undefined } : block),
    });
    return turn.turnId;
  });
  const report = page.getByTestId("turn-verification-draft");
  await expect(report.locator("strong")).toHaveText("队列改动说明");
  await expect(report.locator("strong")).toBeVisible();
  await expect(page.locator(".chat-agent-content").filter({ hasText: "已部分完成" })).toHaveCount(1);
  await expect(page.locator(".chat-agent-content").filter({ hasText: "共 2 次" })).toHaveCount(1);
  await expect(page.getByText("PRIVATE_TEXT")).toHaveCount(0);
  await page.evaluate(() => (window as any).__restoreLegacyReport());
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(report.getByText("清空队列时释放已借出的对象。")).toBeVisible();
    await expect(report).toContainText("未经独立核实");
    await report.screenshot({ path: testInfo.outputPath("report-" + theme + ".png") });
  }
  await page.getByTestId("turn-copy-" + turnId).click();
  const copied = await page.evaluate(() => (window as any).__copiedReport);
  expect(copied).toMatch(/已部分完成[\s\S]*模型说明[\s\S]*队列改动说明/);
  expect(copied).not.toContain("PRIVATE_TEXT");
});

test("only a complete successful write offers a snapshot inside expanded changes", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await expect(page.getByTestId("turn-changes-toggle")).toBeVisible();
  await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    useAppStore.setState(state => ({ taskFlow: state.taskFlow.map(block => !block.diff ? block : {
      ...block, workspaceEffect: block.diff.path?.endsWith("helper.ts") ? "partial" : "verified",
      diff: { ...block.diff, fullFile: !block.diff.path?.endsWith("generated.ts") },
    }) }));
  });
  await expect(page.getByTestId("turn-outputs")).toHaveCount(0);
  await page.getByTestId("turn-changes-toggle").click();
  await expect(page.getByTestId("turn-changes-details").getByTestId("turn-output-download")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "下载本轮快照 main.ts" })).toBeVisible();
});
