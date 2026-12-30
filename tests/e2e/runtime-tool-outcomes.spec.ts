import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(({ page }) => installCapsuleFixtureStartup(page));

for (const theme of ["light", "dark", "black"]) {
  test(`canonical tool outcomes restore readable steps and disclosed diagnostics in ${theme}`, async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=awaiting-choice");
    await expect.poll(() => page.evaluate(async () => {
      const storeUrl = performance.getEntriesByType("resource")
        .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name;
      if (!storeUrl) return undefined;
      const { useAppStore } = await import(storeUrl);
      return useAppStore.getState().harnessRunMarker?.runId;
    })).toBe("run-e2e-awaiting-choice");
    await page.evaluate(async appearance => {
      const storeUrl = performance.getEntriesByType("resource")
        .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)!.name;
      const store = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
      const runtime = await import("/src/lib/runtime-v2/index.ts");
      const { formatReadFileWindowForModel } = await import("/src/lib/readFileWindow.ts");
      const { diagnosticPreview } = await import("/src/lib/commandDiagnostics.ts");
      window.history.replaceState(null, "", "/?e2eScenario=runtime-tool-outcomes");
      const state = store.useAppStore.getState();
      const marker = state.harnessRunMarker!;
      const turn = { workspaceKey: state.currentWorkspace!, sessionKey: marker.sessionKey,
        sessionEpoch: "plan-session-e2e-awaiting-choice", clientSubmissionId: "submit-outcomes", turnId: marker.turnId };
      const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
        runId: marker.runId, parentRunId: null, attemptId: "attempt-outcomes" };
      let sequence = 0;
      let aggregate: any = null;
      const append = (type: string, fields: any) => {
        aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
          type, eventId: `outcome-${sequence}`, sequence: sequence++, at: Date.now() + sequence, ...fields } as any);
      };
      append("turn.admitted", { turn, strategy: "execute", objective: "检查工具执行结果", constraints: [], acceptanceCriteria: [] });
      append("run.started", { run, phase: "acting" });
      const longSkill = JSON.stringify({ type: "skill.loaded", id: "global:private-skill-version", name: "Unity CLI", content: '# Unity CLI\n' + 'Use the documented command schema.\n'.repeat(160) });
      const examples = [
        { toolName: "load_skill", target: "Unity CLI", status: "blocked", failureKind: "execution_failed", failureReasonCode: "provider_batch_predecessor_failed", code: "TOOL_NOT_EXECUTED" },
        { toolName: "load_skill", target: "s:internal-ref", status: "succeeded", failureKind: undefined, failureReasonCode: undefined, code: "skill.loaded",
          raw: longSkill, presentationRaw: longSkill.slice(0, 3962) + "\n[Tool output truncated by Runtime v2.]" },
        { toolName: "run_command", target: "outside-scope command", status: "blocked", failureKind: "not_authorized", failureReasonCode: "scope_denied", code: "TOOL_BLOCKED" },
        { toolName: "run_command", target: "node artifacts/_repro-punct.mjs", status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero", code: "TOOL_ERROR",
          raw: diagnosticPreview({ exitCode: 1, stderr: "AssertionError: unexpected punctuation", stdout: "" }, 4000) },
        { toolName: "read_file", target: "literal.txt", status: "succeeded", failureKind: undefined, failureReasonCode: undefined, code: "READ_FILE_RESULT",
          raw: formatReadFileWindowForModel("literal.txt", 'const literal = "TOOL_ERROR";\n', { start_line: 1, end_line: 1 }) },
      ];
      const blocks = state.taskFlow.filter(block => block.type === "user");
      examples.forEach((item, index) => {
        const idempotencyKey = `outcome-command-${index}`;
        const raw = item.raw || `${item.code}: ${item.failureReasonCode}; provider-call-${index}`;
        append("command.scheduled", { run, command: { idempotencyKey, kind: "execute_tool", run, phase: "acting",
          payload: { toolName: item.toolName, arguments: { command: item.target } } } });
        append("tool.completed", { run, idempotencyKey, status: item.status, failureKind: item.failureKind,
          failureReasonCode: item.failureReasonCode, evidence: [], modelContent: raw,
          presentation: { toolName: item.toolName, target: item.target, message: item.presentationRaw || raw, observationSummary: item.presentationRaw || raw } });
        // Deliberately restore old, already-settled rows with raw protocol copy.
        blocks.push({ id: 900 + index, type: "tool", turnId: turn.turnId, runId: run.runId,
          toolCallId: idempotencyKey, toolName: item.toolName, target: item.target, toolStatus: "failed", status: "error", message: raw,
          why: `对 \`${item.target}\` 执行 ${item.toolName}` } as any);
      });
      append("run.paused", { run, blocker: { requestId: "outcome-pause", reasonCode: "external_state_required", evidenceSequence: sequence - 1,
        message: "外部验收设备尚未就绪，可检查已记录结果。", options: ["recheck", "stop"] } });
      const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
      const paused = { ...state, config: { ...state.config, workflowMode: "edit", themeMode: appearance },
        taskFlow: blocks, activeActionRequest: null, planArtifacts: [], planTasks: [], planStage: "idle", isPlanApproved: false,
        harnessRunMarker: { ...marker, workflowMode: "edit", runtimeIntent: "execute", status: "paused" },
        conversationTurns: state.conversationTurns.map(item => ({ ...item, mode: "edit", displayIntent: "execute", status: "awaiting_input", blockIds: blocks.map(block => block.id) })),
        runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint }), runtimeEvents: [] };
      const snapshot = store.buildSessionRuntimeSnapshotFromStoreState(paused as any);
      const restored = store.buildRestoredSessionRuntimePatch({ snapshot, fallbackState: paused as any,
        workspacePath: turn.workspaceKey, expectedSessionKey: turn.sessionKey, expectedSessionEpoch: turn.sessionEpoch });
      store.useAppStore.setState({ ...restored, config: paused.config } as any);
    }, theme);

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const activity = page.getByTestId("live-turn-process-toggle");
    await expect(activity).toHaveAttribute("aria-expanded", "false");
    await expect(activity.getByTestId("turn-activity-issues")).toHaveText("失败 1 · 受阻 1 · 未执行 1");
    await activity.screenshot({ path: testInfo.outputPath(`tool-activity-${theme}.png`) });
    await activity.click();
    const steps = page.getByTestId("live-turn-step");
    await expect(steps).toHaveCount(5);
    await expect(steps.nth(0)).toHaveAttribute("data-status", "not_executed");
    await expect(steps.nth(0)).toContainText("未执行");
    await expect(steps.nth(1)).toHaveAttribute("data-status", "done");
    await expect(steps.nth(1)).toContainText("已读取技能「Unity CLI」");
    await expect(steps.nth(2)).toHaveAttribute("data-status", "blocked");
    await expect(steps.nth(2)).toContainText("被阻止");
    await expect(steps.nth(3)).toHaveAttribute("data-status", "failed");
    await expect(steps.nth(3)).toContainText("执行失败");
    await expect(steps.nth(4)).toHaveAttribute("data-status", "done");
    await expect(steps.nth(4)).toContainText("已读取文件第 1–1 行");
    await expect(page.locator("body")).not.toContainText(/TOOL_NOT_EXECUTED|TOOL_BLOCKED|READ_FILE_RESULT|provider-call-|skill\.loaded|global:private-skill-version/);
    await page.screenshot({ path: testInfo.outputPath(`tool-outcomes-${theme}.png`), fullPage: true });
    const failed = steps.nth(3);
    const failureToggle = failed.getByTestId("turn-archive-step-toggle");
    await expect(failureToggle).toContainText("命令执行失败");
    await failureToggle.click();
    await expect(failureToggle).toHaveAttribute("aria-expanded", "true");
    await expect(failureToggle).toContainText("命令执行失败");
    await expect(failureToggle).toContainText("退出码 1");
    const command = "node artifacts/_repro-punct.mjs";
    const panel = failed.getByTestId("activity-tool-row");
    await expect(panel.getByTestId("turn-archive-step-intent")).toHaveText(command);
    await expect(failed).not.toContainText(/原始输出已保留|AI 申请|目的：|结果：|run_command|AssertionError/);
    expect((await failed.innerText()).split("_repro-punct.mjs")).toHaveLength(2);
    const row = await failed.boundingBox();
    const inset = await panel.boundingBox();
    expect(Math.abs(row!.x - inset!.x)).toBeLessThan(1);
    expect(Math.abs(row!.width - inset!.width)).toBeLessThan(1);
    await failed.screenshot({ path: testInfo.outputPath(`command-expanded-${theme}.png`) });
    const debug = panel.getByTestId("tool-debug-details");
    await debug.locator("summary").click();
    await expect(debug.locator("pre")).toContainText("AssertionError: unexpected punctuation");
    await failed.screenshot({ path: testInfo.outputPath(`command-debug-${theme}.png`) });
    await failureToggle.press("Enter");
    await expect(failureToggle).toContainText("命令执行失败");
    await expect(panel).toHaveCount(0);
    const blocked = steps.nth(2);
    await blocked.getByTestId("turn-archive-step-toggle").click();
    await expect(blocked).toContainText("超出授权范围");
    await expect(blocked).not.toContainText(/执行失败|退出码|scope_denied|TOOL_BLOCKED/);
    await blocked.screenshot({ path: testInfo.outputPath(`command-blocked-${theme}.png`) });
    await blocked.getByTestId("turn-archive-step-toggle").click();
    const first = steps.nth(0);
    // Raw diagnostics require an explicit disclosure, including for skipped tools.
    const details = first.getByTestId("tool-debug-details");
    const toggle = first.getByTestId("turn-archive-step-toggle");
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    await expect(first.getByTestId("activity-tool-row")).toContainText("Unity CLI");
    await expect(details).toBeVisible();
    await expect(details.locator("pre")).not.toBeVisible();
    await details.locator("summary").click();
    await expect(details.locator("pre")).toContainText("TOOL_NOT_EXECUTED");
    await expect(details.locator("pre")).toContainText("provider-call-0");
    await page.screenshot({ path: testInfo.outputPath(`tool-diagnostics-${theme}.png`), fullPage: true });
  });
}
