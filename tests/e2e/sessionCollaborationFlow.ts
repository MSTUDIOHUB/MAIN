import { expect, type Page, type TestInfo } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { invokeRuntimeToolBridge } from "./runtimeToolBridge";

// Deterministic wire responses, production admission, scheduler, tool permissions,
// file edits, SQLite CAS, model lanes and UI. No live model is needed.
export async function exerciseSessionCollaboration(page: Page, testInfo: TestInfo, root: string, model: string, scenario: string) {
  const blocked = scenario === "blocked member";
  const handoff = scenario === "text-only handoff" ? "音量保存函数总是返回空值，请主会话接回并保留传入值。" : "";
  const plan = scenario === "plan approval";
  const solo = scenario === "coordinator only";
  const mid = scenario === "mid-run";
  const preview = scenario === "member preview";
  const capacity = scenario.endsWith("capacity 1") ? 1 : scenario === "stop while waiting" || preview ? 3 : 2;
  const stop = scenario.startsWith("stop");
  const replace = scenario.startsWith("replace");
  const stale = scenario === "stale draft";
  const deleting = scenario === "delete drafts";
  const temporary = scenario === "stop temporary";
  const historical = scenario === "historical list";
  const cold = scenario === "cold resume" || deleting || temporary || scenario === "stop after write";
  const files = ["bag.cjs", "volume.cjs"];
  const check = "npm test";
  const prompt = (scenario === "handoff, capacity 2" ? "很多agent共用这两个模块。" : "") +
    "修复 bag.cjs 和 volume.cjs 里保存数据时丢失参数的问题，运行 npm test 验证。";
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ private: true, scripts: { test: "node --test verify.test.cjs" } }));
  for (const file of files) await fs.writeFile(path.join(root, file), "module.exports = value => null;\n");
  await fs.writeFile(path.join(root, "verify.test.cjs"),
    "const assert = require('node:assert/strict');\nassert.deepEqual(require('./bag.cjs')([3,4]), [3,4]);\nassert.equal(require('./volume.cjs')(0.75),0.75);\n");
  (page as any).__workbenchCommandCheck = async (cmd: string, args: any) => {
    if (cmd === "run_command") expect(args.command).toBe(check);
    if (cmd === "run_isolated_test") throw Error("Only the fixture verifier is permitted");
  };
  await page.goto("/?e2eScenario=real-omlx-plan-flow&workspaceConversation=1&model=" + encodeURIComponent(model));
  const composer = page.getByTestId("composer-textarea");
  await expect(composer).toBeVisible();
  await page.exposeFunction("userEditsVolume", async () => {
    await fs.writeFile(path.join(root, files[1]!), "// keep user edit\nmodule.exports = value => null;\n");
  });
  const install = (restore?: any[]) => page.evaluate(async ({ files, check, prompt, capacity, stop, replace, stale, preview, cold, plan, solo, mid, restore, temporary, historical, blocked, handoff }) => {
    const host = window as any;
    const logs: string[] = [];
    const draftsOnExit: number[] = [];
    const invoke = host.__TAURI_INTERNALS__.invoke;
    // Keep run.completed visible while the coordinator collects the answer.
    // Release the next checkpoint only once the parent receives the tool result.
    let releaseFinal: (() => void) | undefined;
    const holdFinal = handoff && new Promise<void>(resolve => { releaseFinal = resolve; });
    host.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (holdFinal && cmd === "save_project_session" && args.session.collaborationMember?.taskId === "edit1") {
        const snapshot = args.session.runtimeSnapshot;
        const last = snapshot?.runtimeV2Checkpoints?.[args.session.managedDispatch.turnId]?.events.at(-1);
        if (last?.type === "projection.published" && last.audience === "final") {
          return holdFinal.then(() => invoke(cmd, args));
        }
      }
      if (cmd === "set_temporary_collaboration_drafts") {
        draftsOnExit.push(args.count);
        return Promise.resolve();
      }
      if (cmd === "append_debug_log" && args.source === "session.collaboration") logs.push(args.message);
      return invoke(cmd, args);
    };
    host.__diagnostics = () => ({ logs, draftsOnExit });
    const url = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore, buildRestoredSessionRuntimePatch } = await import(url);
    const state = useAppStore.getState;
    if (plan) host.__enableBeforeApproval = () => state().enableSessionCollaboration(
      state().getCurrentSessionKey(), state().currentTurnId,
    );
    useAppStore.setState({ preferSubagents: true, config: { ...state().config,
      ...(temporary && { sessionRecordingEnabled: false }),
      local: { ...state().config.local, maxActiveRequests: capacity } } });
    const requests: any[] = [];
    let planning = plan;
    const started = mid ? new Promise<void>(resolve => { host.__releaseCoordinator = resolve; }) : null;
    const times: Record<string, number[]> = {};
    const streams = new Map<string, { file?: string; chunks: string[] }>();
    const counters = new Map<string, number>();
    const uploaded = new Set<string>();
    // After approval the coordinator can review drafts against the two exact
    // reads already in the plan, without an extra read from either file.
    const read = new Set<string>(plan ? files : []);
    const drafts = new Map<string, string>();
    let guidanceSent = false;
    let needsGuidance = false;
    const correction = "请按原值保存音量，不做取整处理。";
    let replacing = false;
    let needsReplacement = false;
    let revised = false;
    let staleAttempted = false;
    let takeOver = false;
    let receivedHandoff = "";
    const tasks = [
      { id: "inspect", title: "检查现有实现", kind: "inspect", targets: files, status: "in_progress" },
      ...files.map((file,i) => ({ id: "edit" + i, title: (i ? "修复音量保存" : "修复背包保存"),
        kind: "change", targets: [file], status: "pending" })),
    ];
    const owner = state().currentSessionId;
    const release = preview ? new Promise<void>(resolve => { host.__releaseMembers = resolve; }) : null;
    const workspace = state().currentWorkspace;
    if (restore) {
      const saved = restore.find(s => s.id === owner);
      const patch = buildRestoredSessionRuntimePatch({
        snapshot: saved.runtimeSnapshot, fallbackState: state(), workspacePath: workspace,
        expectedSessionEpoch: saved.planLifecycleEpoch, expectedSessionKey: workspace + ":" + owner,
      });
      useAppStore.setState({ ...patch, sessionsByWorkspace: { [workspace]: restore } });
      uploaded.add(files[0]!);
    }
    host.__collaborationStatus = () => {
      const s = state();
      return { active: s.currentSessionId, requests, times, sessions: s.sessionsByWorkspace[workspace].map((record: any) => {
        const runtime = s.currentSessionId === record.id ? s : s.runtimeBySessionKey[workspace + ":" + record.id] || record.runtimeSnapshot;
        const turn = runtime?.conversationTurns?.at(-1);
        const events = runtime?.runtimeV2Checkpoints?.[turn?.id]?.events ?? [];
        return { id: record.id, title: record.title, epoch: record.planLifecycleEpoch, member: record.collaborationMember, temporary: record.recordingDisabled,
          batch: turn?.collaboration, report: turn?.sessionWorkReport, outcome: turn?.runtimeOutcome && { resultKind: turn.runtimeOutcome.resultKind },
          waiting: runtime?.activeActionRequest?.kind, running: runtime?.isGenerating,
          receipts: events.filter((e:any) => ["tool.completed", "command.failed", "validation.completed"].includes(e.type))
            .map((e:any) => [e.operationName, e.status, e.failureReasonCode, e.modelContent?.slice(0,200)]) };
      }) };
    };
    host.__MAIN_E2E_CHAT_STREAM_OPEN = async (args: any) => {
      const body = JSON.parse(args.body);
      const tools = (body.tools || []).map((t:any) => t.function.name);
      const preflight = !tools.length && body.messages[0]?.content?.includes("Interpret MAIN");
      const file = body.messages.find((m: any) => m.role === "user" && String(m.content).includes("prepare_session_change"));
      const who = file ? files.find(name => String(file.content).includes(name)) : undefined;
      const lane = preflight ? "intake" : who ?? (planning ? "plan" : "parent");
      const count = counters.get(lane) ?? 0;
      counters.set(lane, count + 1);
      if (requests.length > 25) throw Error("Unexpected provider loop");
      let call: any;
      let content = "";
      const toolResults = body.messages.filter((m:any) => m.role === "tool").map((m:any) => m.content);
      for (const raw of toolResults) {
        try {
          const packet = JSON.parse(raw);
          for (const a of packet.assignments || []) {
            if (a.task_id === "edit1" && a.notice === "blocked") needsGuidance = true;
            if (handoff && a.task_id === "edit1" && a.phase === "blocked") {
              receivedHandoff = a.message;
              releaseFinal?.();
            }
            if (a.task_id === "edit1" && ["failed","blocked"].includes(a.phase)) needsReplacement = true;
            for (const d of a.drafts || []) drafts.set(d.path, d.draft_id);
          }
        } catch { /* a normal source receipt */ }
      }
      if (preflight) {
        content = JSON.stringify({ semantic: { objective: prompt, workType: "implement", answerFormat: "report",
          requiredCapabilities: ["workspace_read","workspace_write","command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] } });
      } else if (planning) {
        if (count < 2) call = { name: "read_file", arguments: { path: files[count] } };
        else {
          const criterionIds = ["criterion-user-objective"];
          call = { name:"submit_runtime_v2_work_plan", arguments:{
            planMarkdown:"分别检查并修改背包与音量的保存逻辑。两项改动互相独立，使用项目测试验证。",
            changes:files.map((path,i) => ({title:tasks[i+1].title,operation:"modify",targets:[path],
              change:"修改 " + path + " 的保存逻辑，保留传入的参数。",expectedOutcome:"读取保存值与传入值一致。",
              dependsOn:[],criterionIds})),
            validations:[{kind:"finite_command",command:check,cwd:workspace,expectedOutcome:"两项保存测试均通过。",required:true,stepIndexes:[0,1],criterionIds}]
          } };
          planning = false;
        }
      } else if (who) {
        if (replace && who === files[1] && !String(file.content).includes("接手未完成")) {
          counters.delete(who);
          requests.push({ lane, call: "interrupted", tools: [] });
          return { status: 401, errorText: "Fixture member lost its test transport." };
        }
        if (!count) call = { name: "read_file", arguments: { path: who } };
        else if (handoff && who === files[1]) content = handoff;
        else if (blocked && who === files[1] && count === 1) call = { name: "prepare_session_change",
          arguments: { message:"需要确认音量取整规则", blocked:true } };
        else if (count === (blocked && who === files[1] ? 2 : 1)) call = { name: "prepare_session_change",
          arguments: { message: "保留传入的数据", path: who, search_text: "value => null", content: "value => value" } };
        else content = "已将保留输入参数的修改草稿交给主会话核对。";
      } else if (restore && !count) call = { name: "coordinate_sessions", arguments: { action: "status" } };
      else if (!count && plan) call = {name:"coordinate_sessions",arguments:{ action:"assign",
        tasks:[{task_id:"workplan-step-1"},{task_id:"workplan-step-2"}] }};
      else if (!count) {
        if (started) { host.__coordinatorReady = true; await started; }
        call = { name: "update_tasks", arguments: { tasks } };
      }
      else if (historical && !host.__historyReady) {
        host.__historyReady = true;
        counters.set(lane, 1);
        await new Promise(resolve => { host.__releaseHistory = resolve; });
        content = "Stopped";
      }
      else if (count === 1 && !restore && !plan && !solo) call = { name: "coordinate_sessions", arguments: { action: "assign", tasks: [{ task_id: "edit0" }, { task_id: "edit1" }] } };
      else if (blocked && needsGuidance && !guidanceSent) {
        guidanceSent = true;
        call = {name:"coordinate_sessions",arguments:{ action:"guide",task_id:"edit1",message:correction }};
      }
      else if (handoff && receivedHandoff && !takeOver) {
        takeOver = true;
        call = { name: "coordinate_sessions", arguments: { action: "take_over", task_id: "edit1", reason: receivedHandoff } };
      }
      else if (replace && needsReplacement && !replacing) {
        replacing = true;
        call = { name: "coordinate_sessions", arguments: { action: "assign",
          tasks: [{ task_id: "edit1", instruction: "接手未完成的音量保存修改" }] } };
      } else if (uploaded.size < files.length) {
        const ready = files.find(name => (solo || drafts.has(name) || handoff && takeOver && name === files[1]) && !uploaded.has(name) &&
          (!cold || name === files[0] || uploaded.has(files[0]!)));
        if (cold && !restore && ready === files[1]) {
          host.__coldReady = true;
          await new Promise(resolve => { host.__releaseCold = resolve; });
        }
        if (!ready) call = { name: "coordinate_sessions", arguments: { action: "wait" } };
        else if (!read.has(ready)) {
          if (stale && ready === files[1] && !revised) { await host.userEditsVolume(); revised = true; }
          read.add(ready);
          call = { name: "read_file", arguments: { path: ready } };
        } else if (stale && ready === files[1] && !staleAttempted) {
          staleAttempted = true;
          call = { name: "coordinate_sessions", arguments: { action: "apply", draft_id: drafts.get(ready) } };
        } else if (stale && ready === files[1] && !takeOver) {
          takeOver = true;
          call = { name: "coordinate_sessions", arguments: { action: "take_over", task_id: "edit1", reason: "保留用户修改" } };
        } else if (solo || (stale || handoff) && ready === files[1]) {
          uploaded.add(ready);
          call = { name: "replace_in_file", arguments: { path: ready, search_text: "value => null", replace_text: "value => value" } };
        }
        else { uploaded.add(ready); call = { name: "coordinate_sessions", arguments: { action: "apply", draft_id: drafts.get(ready) } }; }
      } else if (!requests.some(r => r.call === "run_command")) call = { name: "run_command", arguments: { command: check, description: "Verify persistence for both saved values" } };
      else content = "已分别修复背包和音量保存，并完成实际验证。";
      const instructions = body.messages.filter((m:any) => m.role === "system" || m.role === "user")
        .map((m:any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
      const frontier = instructions.split("[session_collaboration]").at(-1)!;
      const conflicting = /subagentPreference:|subagentRequirement:|spawn_subagent|wait_subagents|\bsubagents?\b|required_paths|staged delegation|\[COLLABORATION METHOD\]|用户明确要求本轮不使用子智能体/gi;
      requests.push({ lane,
        subagentHints: (instructions + "\n" + JSON.stringify(body.tools ?? [])).match(conflicting) ?? [],
        frontierHints: frontier.match(conflicting) ?? [],
        offered: instructions.includes("[session_collaboration]") && frontier.includes("coordinate_sessions") &&
          frontier.includes("assignable_targets"),
        guided: JSON.stringify(body.messages).includes(correction), call: call?.name ?? "answer", action: call?.arguments.action, tools: tools.filter((t:string) =>
        ["coordinate_sessions", "prepare_session_change", "spawn_subagent", "replace_in_file", "run_command"].includes(t)),
        last: String(toolResults.at(-1) ?? "").slice(0, 350) });
      const frame = (delta: unknown, finish_reason: string | null) =>
        "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      const delta = call ? { tool_calls: [{ index: 0, id: "turn-" + requests.length, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] } : { content };
      streams.set(args.streamId, { file: who && !count ? who : undefined, chunks: [
        frame(delta, null), frame({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n"] });
      return { status: 200 };
    };
    host.__MAIN_E2E_CHAT_STREAM_READ = async (id:string) => {
      const stream = streams.get(id)!;
      if (stream.file && stream.chunks.length === 2) times[stream.file] = [performance.now()];
      if (stream.file && stream.chunks.length === 1) {
        if (release) await release;
        await new Promise(resolve => setTimeout(resolve, stop && !cold ? 4200 : 1100));
        times[stream.file].push(performance.now());
      }
      const chunk = stream.chunks.shift() || "";
      if (!chunk) streams.delete(id);
      return { chunk, done: !chunk };
    };
    return owner;
  }, { files, check, prompt, capacity, stop, replace, stale, preview, cold, plan, solo, mid, restore, temporary, historical, blocked, handoff });
  const parentId = await install();
  const snapshot = () => page.evaluate(() => (window as any).__collaborationStatus());
  try {
    if (solo) {
      const planChip = page.getByTestId("composer-mode-chip-plan");
      const collaborationChip = page.getByTestId("composer-mode-chip-collaborate");
      await composer.fill("/协作");
      await page.getByTestId("main-shortcut-item-collaborate").click();
      await composer.press("Shift+Tab");
      await expect(planChip).toBeVisible();
      await expect(collaborationChip).toHaveCount(0);
      await composer.fill("/协作");
      await page.getByTestId("main-shortcut-item-collaborate").click();
      await expect(collaborationChip).toBeVisible();
      await expect(planChip).toHaveCount(0);
      await composer.fill("/计划");
      await page.getByTestId("main-shortcut-item-plan").click();
      await expect(collaborationChip).toHaveCount(0);
      await planChip.click();
      for (const mixed of ["/协作 /计划 保留草稿", "/plan /collab keep draft"]) {
        await composer.fill(mixed);
        await page.getByTestId("composer-send-button").click();
        await expect(page.getByTestId("composer-mode-conflict")).toBeVisible();
        await expect(composer).toHaveValue(mixed);
        expect((await snapshot()).requests).toHaveLength(0);
      }
    }
    if (!mid && !plan && !historical) {
      await composer.fill("/协作");
      await page.getByTestId("main-shortcut-item-collaborate").click();
      await expect(page.getByTestId("composer-mode-chip-collaborate")).toBeVisible();
      await expect(page.getByTestId("composer-subagent-preference-toggle")).toBeDisabled();
    }
    if (plan) {
      await composer.fill("/计划");
      await page.getByTestId("main-shortcut-item-plan").click();
    }
    await composer.fill(prompt);
    await page.getByTestId("composer-send-button").click();
    if (mid) {
      await page.waitForFunction(() => (window as any).__coordinatorReady, null, {timeout:10000});
      await composer.fill("/协作");
      await page.getByTestId("main-shortcut-item-collaborate").click({timeout:5000});
      await expect(page.getByTestId("composer-collaboration-active")).toBeVisible();
      await page.evaluate(() => (window as any).__releaseCoordinator());
    }
    if (plan) {
      const approve = page.getByTestId("plan-review-capsule-approve");
      await expect(approve).toBeVisible({timeout:14000});
      expect(await page.evaluate(() => (window as any).__enableBeforeApproval())).toBe(false);
      expect((await snapshot()).sessions.some((s:any) => s.batch || s.member)).toBe(false);
      await approve.click();
      await page.getByTestId("plan-collaboration-checkbox").check();
      await page.getByTestId("plan-approve-button").click();
    }
    if (historical) {
      await page.waitForFunction(() => (window as any).__historyReady, null, {timeout: 10_000});
      await page.getByTestId("composer-stop-button").click();
      await page.evaluate(() => (window as any).__releaseHistory());
      await page.getByTestId("collaborate-on-checklist").click({timeout:7000});
    }
    if (cold) {
      await page.waitForFunction(() => (window as any).__coldReady, null, {timeout: 18_000});
      const first = await snapshot();
      if (stop) {
        if (temporary) await expect(page.getByTestId("temporary-collaboration")).toBeVisible();
        await page.getByTestId("composer-stop-button").click();
        await page.evaluate(() => (window as any).__releaseCold());
        const resume = page.getByTestId("continue-collaboration");
        await expect(resume).toBeVisible({ timeout: 8000 });
        await expect(resume).toBeEnabled();
        const final = await snapshot();
        const batch = final.sessions.find((s:any) => s.id === parentId).batch;
        expect(batch.state).toBe("stopped");
        expect(batch.assignments.map((a:any) => a.phase)).toEqual(["applied", "review"]);
        expect(batch.assignments[1].drafts).toHaveLength(1);
        expect(batch.uncertain || []).toHaveLength(0);
        expect(await fs.readFile(path.join(root,files[0]!), "utf8")).toContain("=> value");
        expect(await fs.readFile(path.join(root,files[1]!), "utf8")).toContain("=> null");
        const {logs, draftsOnExit} = await page.evaluate(() => (window as any).__diagnostics());
        const events = logs.map((entry:string) => JSON.parse(entry));
        expect(events.map((e:any) => e.event)).toEqual(expect.arrayContaining([
          "enabled", "assignment_plan", "member_started", "model_started", "draft_prepared", "write_confirmed", "stop_completed",
        ]));
        expect(events.find((e:any) => e.event === "stop_completed")).toMatchObject({batchId:batch.id, drafts:1, applied:1});
        expect(JSON.stringify(logs)).not.toMatch(/bag\.cjs|volume\.cjs|保留传入|=> null|npm test|\/Users\//);
        if (temporary) {
          expect(draftsOnExit.at(-1)).toBe(1);
          expect(first.sessions.filter((s:any) => s.member && s.temporary)).toHaveLength(2);
          for (const child of first.sessions.filter((s:any) => s.member)) {
            expect(await invokeRuntimeToolBridge(root, "load_project_session", {sessionId:child.id})).toBeFalsy();
          }
        }
        await page.screenshot({ path: testInfo.outputPath("collaboration-stopped.png") });
        return;
      }
      const saved = await Promise.all(first.sessions.map((r:any) =>
        invokeRuntimeToolBridge(root, "load_project_session", {sessionId: r.id})));
      const prior = saved.find(r => r.id === parentId).runtimeSnapshot.conversationTurns.at(-1).collaboration;
      expect(prior.assignments.map((a:any) => a.phase)).toEqual(["applied","review"]);
      await page.reload();
      await expect(composer).toBeVisible();
      expect(await install(saved)).toBe(parentId);
      const resume = page.getByTestId("continue-collaboration");
      await expect(resume).toBeEnabled();
      await expect(page.getByText(/协作已暂停.*1 份草稿/)).toBeVisible();
      expect((await snapshot()).requests).toEqual([]);
      await page.screenshot({path: testInfo.outputPath("collaboration-restore.png")});
      if (deleting) {
        const review = async () => {
          const trigger = page.getByTestId("session-menu-trigger-" + parentId);
          await trigger.click({force:true});
          await page.getByTestId("session-delete-" + parentId).click();
          await expect(page.getByTestId("group-delete-summary")).toContainText("2 个二级会话");
          await expect(page.getByTestId("discard-group-drafts")).toBeVisible();
          await expect(page.getByTestId("delete-session-confirm")).toBeDisabled();
        };
        await review();
        await page.getByTestId("delete-session-confirmation").locator("summary").click();
        await expect(page.getByTestId("delete-session-confirmation")).toContainText("volume.cjs");
        await page.screenshot({path: testInfo.outputPath("collaboration-deletion.png")});
        await page.getByTestId("delete-session-cancel").click();
        expect((await snapshot()).sessions.filter((s:any) => s.member)).toHaveLength(2);
        await review();
        await page.getByTestId("discard-group-drafts").check();
        await page.getByTestId("delete-session-confirm").click();
        await expect(page.getByTestId("delete-session-confirmation")).toHaveCount(0);
        await expect(page.getByTestId("session-group-" + parentId)).toHaveCount(0);
        await page.reload();
        await expect(composer).toBeVisible();
        const records = await invokeRuntimeToolBridge(root, "list_project_sessions");
        expect(records.filter((r:any) => r.id === parentId || r.collaborationMember)).toHaveLength(0);
        expect(await fs.readFile(path.join(root, files[0]), "utf8")).toContain("=> value");
        expect(await fs.readFile(path.join(root, files[1]), "utf8")).toContain("=> null");
        return;
      }
      await resume.click();
      await expect(resume).toHaveCount(0);
    }
    if (preview) {
      const draft = "请保留我的主会话草稿";
      const group = page.getByTestId("session-group-" + parentId);
      const toggle = group.getByTestId("session-members-toggle-" + parentId);
      const rows = group.getByTestId(/^session-member-\d+$/);
      await expect(rows).toHaveCount(2, {timeout: 12_000});
      await composer.fill(draft);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(rows).toHaveCount(0);
      await toggle.click();
      await expect(rows.first()).toContainText("修复背包保存");
      await rows.first().click();
      await expect(page.getByTestId("member-preview")).toContainText("bag.cjs");
      await expect(composer).toHaveValue(draft);
      await page.screenshot({ path: testInfo.outputPath("collaboration-preview.png") });
      await page.getByTestId("member-open").click();
      const full = page.getByTestId("member-transcript");
      await expect(full).toBeVisible();
      await expect(full.getByRole("textbox")).toHaveCount(0);
      expect((await snapshot()).active).toBe(parentId);
      await page.getByTestId("member-back").click();
      await expect(page.getByTestId("member-preview")).toHaveCount(0);
      await expect(composer).toHaveValue(draft);
      await composer.fill("");
      await page.evaluate(() => (window as any).__releaseMembers());
    }
    if (stop) {
      await expect.poll(async () => {
        const state = await snapshot();
        return Object.keys(state.times).length === 2 &&
          (capacity === 2 || state.requests.some((r: any) => r.action === "wait"));
      }, { intervals: [100, 150] }).toBe(true);
      await page.getByTestId("composer-stop-button").click();
      await expect.poll(async () => {
        const state = await snapshot();
        return state.sessions.find((r: any) => r.id === parentId)?.batch?.state;
      }, { timeout: 10_000 }).toBe("stopped");
      await expect(page.getByTestId("composer-subagent-preference-toggle")).toBeEnabled();
      await expect.poll(async () => (await snapshot()).sessions.filter((r:any) => r.running)).toEqual([]);
      await expect.poll(async () => (await snapshot()).times).toMatchObject({
        "bag.cjs": [expect.any(Number), expect.any(Number)], "volume.cjs": [expect.any(Number), expect.any(Number)],
      });
      const final = await snapshot();
      expect(final.sessions.filter((r:any) => r.member)).toHaveLength(2);
      expect(final.requests.some((r:any) => r.action === "apply")).toBe(false);
      for (const file of files) expect(await fs.readFile(path.join(root,file), "utf8")).toContain("=> null");
      return;
    }
    await expect.poll(async () => {
      const s = await snapshot();
      const parent = s.sessions.find((r: any) => r.id === parentId);
      if (parent.waiting === "tool_permission") await page.getByTestId("execution-capsule-tool-approve-once").click({ timeout: 1500 });
      return parent.outcome?.resultKind ?? "busy";
    }, { timeout: 26_000 }).toBe("success");
    const final = await snapshot();
    expect(final.active).toBe(parentId);
    const children = final.sessions.filter((s:any) => s.member);
    expect(children).toHaveLength(solo ? 0 : replace ? 3 : 2);
    expect(new Set(children.filter((s:any) => s.report).map((s:any) => s.report.run.runId)).size).toBe(solo ? 0 : handoff ? 1 : 2);
    if (solo) {
      expect(final.requests.some((r:any) => r.offered && r.tools.includes("coordinate_sessions"))).toBe(true);
      expect(final.requests.some((r:any) => r.call === "coordinate_sessions")).toBe(false);
    }
    if (plan) {
      expect(final.requests.filter((r:any) => r.lane === "parent" && r.call === "read_file")).toHaveLength(0);
      expect(final.requests.filter((r:any) => r.action === "apply")).toHaveLength(2);
    }
    if (handoff) {
      expect(children.find((s:any) => s.member.taskId === "edit1").report).toBeUndefined();
      expect(final.requests.filter((r:any) => r.action === "take_over")).toHaveLength(1);
      expect(final.sessions.find((s:any) => s.id === parentId).batch.assignments[1].message).toBe(handoff);
    }
    if (blocked) {
      expect(final.requests.filter((r:any) => r.action === "guide")).toHaveLength(1);
      expect(final.requests.filter((r:any) => r.lane === files[1]).map((r:any) => r.guided)).toEqual([false,false,true,true]);
      expect(final.requests.some((r:any) => r.lane === files[0] && r.guided)).toBe(false);
      expect(children.find((s:any) => s.member.taskId === "edit1").report.history.map((e:any) => e.blocked)).toEqual([true,false]);
    }
    if (replace) expect(children.map((s:any) => [s.member.taskId, s.member.attempt]).sort()).toEqual([
      ["edit0",1], ["edit1",1], ["edit1",2],
    ]);
    const [a,b] = files.map(f => final.times[f]);
    if (!solo && !replace && !cold) expect(Math.min(a[1],b[1]) > Math.max(a[0],b[0])).toBe(capacity > 1);
    if (cold) {
      expect(final.requests.filter((r:any) => r.action === "assign")).toHaveLength(0);
      expect(final.requests.filter((r:any) => r.action === "apply")).toHaveLength(1);
    }
    if (!mid && !plan && !historical) expect(final.requests.some((r:any) => r.tools.includes("spawn_subagent"))).toBe(false);
    // A mid-run switch preserves the already sent prefix. A new coordinator
    // or member must never receive the other mechanism's generated hints.
    for (const r of final.requests) {
      if (files.includes(r.lane) || (!mid && !historical && (r.lane === "parent" || (!plan && r.lane === "intake")))) {
        expect(r.subagentHints ?? [], r.lane).toEqual([]);
      }
      if (r.action === "assign") {
        expect(r.tools).toContain("coordinate_sessions");
        expect(r.offered).toBe(true);
        expect(r.frontierHints).toEqual([]);
      }
    }
    expect(final.requests.some((r:any) => r.call === "spawn_subagent")).toBe(false);
    expect(final.requests.filter((r:any) => files.includes(r.lane)).every((r:any) =>
      !r.tools.includes("replace_in_file") && !r.tools.includes("run_command"))).toBe(true);
    for (const file of files) expect(await fs.readFile(path.join(root,file), "utf8")).toBe(
      (stale && file === files[1] ? "// keep user edit\n" : "") + "module.exports = value => value;\n");
    if (stale) expect(final.requests.find((r:any) => r.action === "take_over").last).toContain("base changed");
    await expect.poll(async () => (await invokeRuntimeToolBridge(root, "load_project_session",
      { sessionId: parentId })).runtimeSnapshot.conversationTurns.at(-1).collaboration?.state).toBe("completed");
    const saved = await invokeRuntimeToolBridge(root, "load_project_session", {sessionId: parentId});
    expect(saved.runtimeSnapshot.conversationTurns.at(-1).collaboration.state).toBe("completed");
    expect(saved.runtimeSnapshot.conversationTurns.at(-1).collaboration.assignments.map((a:any) =>
      [a.phase, a.applied, a.drafts])).toEqual(solo ? [] : files.map(f => ["applied", [f], []]));
    await expect(page.getByTestId("composer-subagent-preference-toggle")).toHaveAttribute("aria-pressed", "true");
    if (preview) {
      const item = page.getByTestId("session-group-" + parentId).getByTestId(/^session-member-\d+$/).last();
      await expect(item).toHaveAttribute("data-state", "applied");
      await item.click();
      await page.getByTestId("member-preview").locator("summary").click();
      await page.screenshot({ path: testInfo.outputPath("collaboration-result.png") });
      await page.getByTestId("member-open").click();
      await page.screenshot({ path: testInfo.outputPath("collaboration-transcript.png") });
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("member-transcript")).toHaveCount(0);
    }
  } finally {
    const detail = await snapshot().catch(() => ({sessions:[]}));
    await testInfo.attach("collaboration.json", { body: JSON.stringify(detail), contentType: "application/json" });
    if (!deleting && detail.sessions.find((r:any) => r.id === parentId)?.batch?.state !== (stop ? "stopped" : "completed")) {
      console.log("collaboration detail", JSON.stringify(detail).slice(0, 16000));
    }
  }
}
