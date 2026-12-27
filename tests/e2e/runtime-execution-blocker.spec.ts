import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

for (const theme of ["light", "dark", "black"]) {
 for (const scenario of ["execution choice", "clarification", "verification", "static verification", "blocked Editor verification"] as const) {
  test(`durable ${scenario} restores from its ledger and dispatches the same Run in ${theme}`, async ({ page }, testInfo) => {
    await installCapsuleFixtureStartup(page);
    await page.goto("/?e2eScenario=awaiting-choice");
    await expect.poll(() => page.evaluate(async () => {
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      return useAppStore.getState().harnessRunMarker?.runId;
    })).toBe("run-e2e-awaiting-choice");
    const clarification = scenario === "clarification";
    const blockedEditor = scenario === "blocked Editor verification";
    const dotnet = scenario === "static verification" || blockedEditor;
    const verification = scenario === "verification" || dotnet;
    await page.evaluate(async ({ appearance, clarification, verification, dotnet, blockedEditor }) => {
      const store = await import("/src/store/useAppStore.ts");
      const runtime = await import("/src/lib/runtime-v2/index.ts");
      const { executionRecoveryOptions } = await import("/src/store/runtimeV2/executionBlocker.ts");
      // Disable the old presentation-only choice fixture's click shortcut.
      window.history.replaceState(null, "", "/?e2eScenario=runtime-execution-blocker");
      const state = store.useAppStore.getState();
      const marker = state.harnessRunMarker!;
      const turn = { workspaceKey: state.currentWorkspace!, sessionKey: marker.sessionKey,
        sessionEpoch: "plan-session-e2e-awaiting-choice", clientSubmissionId: "submit-blocker", turnId: marker.turnId };
      const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
        runId: marker.runId, parentRunId: null, attemptId: "attempt-blocker" };
      let sequence = 0;
      const event = (type: string, fields: any) => ({ schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        type, eventId: `blocker-event-${sequence}`, sequence: sequence++, at: Date.now() + sequence, ...fields });
      let aggregate = runtime.transition(null, event("turn.admitted", { turn, strategy: "execute", objective: "检查缺失条件并继续", constraints: [], acceptanceCriteria: ["条件可用"] }) as any);
      aggregate = runtime.transition(aggregate, event("run.started", { run, phase: "observing" }) as any);
      if (verification) {
        const append = (type: string, fields: Record<string, unknown>) => { aggregate = runtime.transition(aggregate, event(type, { run, ...fields }) as any); };
        const schedule = (decision = {}) => {
          const command = runtime.decideNextCommands(aggregate, decision)[0]!;
          append("command.scheduled", { command });
          return command;
        };
        const path = "Assets/Game.cs";
        const version = `sha256-${"b".repeat(64)}`;
        const model = schedule();
        append("provider.responded", { idempotencyKey: model.idempotencyKey, result: { visibleText: "", toolCalls: [{ id: "write-game", name: "write_file", arguments: { path, content: "class Game {}" } }], diagnostics: [] } });
        append("phase.changed", { phase: "acting", reason: "pending_mutation_call" });
        const write = schedule();
        append("tool.completed", { idempotencyKey: write.idempotencyKey, status: "succeeded", effectKind: "workspace_change", evidence: [{ id: "game-write", kind: "mutation", target: path, previousVersion: "absent", version }] });
        append("phase.changed", { phase: "validating", reason: "mutation_committed" });
        const compile = schedule({ checkUnityCompilation: true });
        append("tool.completed", { idempotencyKey: compile.idempotencyKey, status: "succeeded", evidence: [], modelContent: JSON.stringify({
          status: "passed", kind: "csharp", projectRoot: ".", targets: [{ path, version }],
          ...(dotnet ? { source: "dotnet_roslyn", errorCount: 0, sdkVersion: "9.0.100", assemblies: ["Game"],
            availability: { mcp: "not_connected", officialMcp: "disabled", cli: "not_connected" } }
            : { editor: "connected", editorPid: 42, editorVersion: "6000.6.5f1" }),
        }) });
        if (blockedEditor) {
          const idempotencyKey = "editor-recompile";
          append("command.scheduled", { command: { kind: "execute_tool", run, phase: "validating", idempotencyKey,
            payload: { toolName: "run_command", arguments: { command: "unity recompile --project-path .", cwd: "." } } } });
          append("tool.completed", { idempotencyKey, status: "blocked", evidence: [], failureReasonCode: "unity_editor_unreachable" });
        }
      }
      aggregate = runtime.transition(aggregate, event("run.paused", { run, blocker: { requestId: "durable-blocker", reasonCode: clarification ? "intent_clarification" : verification ? "recovery_stalled" : "external_state_required",
        evidenceSequence: aggregate.nextSequence - 1, message: clarification ? "请选择目标：staging 或 production。" : "当前需要的条件尚未满足，执行已暂停。", ...executionRecoveryOptions(aggregate),
        ...(clarification ? { clarification: { kind: "target_ambiguity", field: "target", evidence: "staging or production", question: "请选择目标。", choices: ["staging", "production"] } } : {}) } }) as any);
      const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
      const paused = { ...state, config: { ...state.config, workflowMode: "edit", themeMode: appearance },
        taskFlow: state.taskFlow.filter(block => block.type === "user"), activeActionRequest: null,
        planArtifacts: [], planTasks: [], planStage: "idle", isPlanApproved: false,
        harnessRunMarker: { ...marker, workflowMode: "edit", runtimeIntent: "execute", status: "paused" },
        conversationTurns: state.conversationTurns.map(item => ({ ...item, mode: "edit", displayIntent: "execute", status: "awaiting_input" })),
        runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint }), runtimeEvents: [] };
      const snapshot = store.buildSessionRuntimeSnapshotFromStoreState(paused);
      const restored = store.buildRestoredSessionRuntimePatch({ snapshot, fallbackState: paused,
        workspacePath: turn.workspaceKey, expectedSessionKey: turn.sessionKey, expectedSessionEpoch: turn.sessionEpoch });
      store.useAppStore.setState({ ...restored, config: paused.config } as any);
      (window as any).__BLOCKER_TEST_DISPATCHES__ = [];
      const submit = store.useAppStore.getState().sendMessage;
      store.useAppStore.setState({ sendMessage: (text: string, files: any, options: any) => {
        if (options?.executionResumeRequestId) {
          const current = store.useAppStore.getState();
          (window as any).__BLOCKER_TEST_DISPATCHES__.push({ options,
            decision: (runtime.normalizeRuntimeV2Checkpoint(current.runtimeV2Checkpoints[turn.turnId]) as any)?.aggregate.run.blocker.decision });
          // Only the scheduler boundary is captured here. Real inference/tool execution has its own lane.
          store.useAppStore.setState({ activeActionRequest: null });
          return true;
        }
        return submit(text, files, options);
      } } as any);
    }, { appearance: theme, clarification, verification, dotnet, blockedEditor });

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByTestId("execution-capsule-awaiting-choice")).toBeVisible();
    await expect(page.getByTestId("execution-capsule-reply-option-0")).toContainText(clarification ? "staging" : verification ? "重新验收" : "重新检查");
    if (verification) {
      const details = page.getByTestId("execution-capsule-verification");
      await expect(details).toContainText(dotnet ? ".NET C# 静态编译通过" : "Unity C# 编译通过");
      const stages = page.getByTestId("turn-verification-stages");
      await expect(stages).toBeVisible();
      await expect(stages.locator('[data-stage="dotnet"]')).toContainText(dotnet ? "通过" : "未执行");
      await expect(stages.locator('[data-stage="editor"]')).toContainText(dotnet ? "未执行" : "通过");
      await expect(stages.locator('[data-stage="playmode"]')).toHaveCount(0);
      const guidance = page.getByTestId("turn-verification-guidance");
      if (blockedEditor) {
        const disclosure = guidance.locator("summary");
        await disclosure.focus();
        await page.keyboard.press("Enter");
        await expect(guidance.locator('[data-stage="playmode"]')).toHaveCount(0);
        const editor = guidance.locator('[data-stage="editor"]');
        await expect(editor).toContainText("无法连接该项目的 Editor");
        await expect(editor).toContainText("自定义 Unity MCP 未连接");
        await expect(editor).toContainText("官方 Unity MCP 未启用");
        await expect(editor).toContainText("Unity CLI 未连接到此项目");
        await expect(editor).not.toContainText("未启动");
        await expect(editor).not.toContainText("打开工程");
        await guidance.screenshot({ path: testInfo.outputPath(`check-details-${theme}.png`), animations: "disabled" });
        await disclosure.click();
        await expect(guidance.locator("dl")).toBeHidden();
      } else {
        await expect(guidance).toHaveCount(0);
        await expect(details).not.toContainText(/Unity CLI|Unity MCP/);
      }
      await expect(details).toContainText("当前修改仍缺与任务目标对应的自动验收结果");
      await expect(details).toContainText("请按实际场景核对「条件可用」");
      await expect(details).toContainText("停止图标");
      const stop = page.getByRole("button", { name: "选择结束方式" });
      await expect(stop).toHaveText("");
      await stop.click();
      const dialog = page.getByRole("dialog", { name: "选择结束方式" });
      await expect(dialog.getByRole("radio")).toHaveCount(2);
      await expect(page.getByTestId("capsule-confirm-stop")).toBeDisabled();
      const cancel = dialog.getByRole("radio", { name: "取消本轮" });
      await expect(cancel).not.toBeChecked();
      await cancel.check();
      await expect(page.getByTestId("capsule-confirm-stop")).toHaveAccessibleName("取消本轮");
      await page.keyboard.press("Escape");
      await expect(stop).toBeFocused();
      expect(await page.evaluate(() => (window as any).__BLOCKER_TEST_DISPATCHES__)).toEqual([]);
      await stop.click();
      await expect(cancel).not.toBeChecked();
      await dialog.getByRole("radio", { name: "保留修改并结束" }).check();
      await expect(page.getByTestId("capsule-confirm-stop")).toHaveAccessibleName("保留修改并结束");
    } else {
      await expect(page.getByRole("button", { name: "停止任务", exact: true })).toHaveText("");
    }
    await expect(page.getByTestId("execution-capsule-custom-reply-input")).toHaveCount(clarification ? 1 : 0);
    await expect(page.getByText("继续其他可行工作", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`${scenario.replaceAll(" ", "-")}-${theme}.png`), fullPage: true });
    const choice = page.getByTestId(verification ? "capsule-confirm-stop" : "execution-capsule-reply-option-0");
    if (verification) {
      await choice.focus();
      await expect(choice).toBeFocused();
      await page.keyboard.press("Enter");
    } else {
      await choice.click();
    }
    await expect.poll(async () => page.evaluate(() => (window as any).__BLOCKER_TEST_DISPATCHES__)).toEqual([
      expect.objectContaining({ decision: verification ? "continue" : "recheck", options: expect.objectContaining({ reuseCurrentTurn: true,
        turnIdOverride: "e2e-awaiting-choice-turn", runIdOverride: "run-e2e-awaiting-choice", executionResumeRequestId: "durable-blocker" }) }),
    ]);
  });
 }
}
