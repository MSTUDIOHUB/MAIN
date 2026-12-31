// Local integration. Uses real encrypted browser frames and the SQLite room.
// Native operations and the model are local fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect, webkit } from "@playwright/test";
import { createServer } from "vite";
import { createTsModuleLoader } from "../../tests/node/tsModuleLoader.mjs";

const path = name => fileURLToPath(new URL("../../" + name, import.meta.url));
const relay = createRequire(path("cloud-gateway/remote-relay/package.json"));
const { Miniflare, convertV4MiniflareOptions } = relay("miniflare");
const { build } = relay("esbuild");
const hash = input => createHash("sha256").update(input).digest("hex");

test("local relay + actual desktop Store: unfolding, project tools, independent sessions and final delivery", { timeout: 75_000 }, async t => {
  // A release check can run this same encrypted workflow with exactly the
  // Worker and PWA shipped in the desktop, without contacting Cloudflare.
  const bundle = process.env.MAIN_REMOTE_EMBEDDED === "1"
    ? JSON.parse(await readFile(path("cloud-gateway/remote-relay/dist/embedded.json"), "utf8")) : null;
  const code = bundle ? null : await build({
    entryPoints: [path("cloud-gateway/remote-relay/src/index.ts")], write: false,
    bundle: true, format: "esm", external: ["cloudflare:workers"],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "main-web-integration", script: bundle?.worker ?? code.outputFiles[0].text, modules: true,
    compatibilityDate: "2026-01-01",
    bindings: { ALLOW_OPEN_REGISTRATION: "false", RELAY_INVITE_CODES: "fixture-invite" },
    serviceBindings: bundle ? {
      ASSETS: request => {
        const name = new URL(request.url).pathname;
        const asset = bundle.assets[name === "/" ? "/index.html" : name];
        return asset ? new Response(Buffer.from(asset.content, "base64"), { headers: { "Content-Type": asset.mime } })
          : new Response(null, { status: 404 });
      },
    } : {},
    durableObjects: { REMOTE_ROOM: { className: "RemoteRoom", useSQLite: true } },
    outboundService: () => { throw new Error("Only local test services may be used"); },
  }] }));
  const ready = await mf.ready;
  const health = await (await mf.dispatchFetch(ready.origin + "/health")).json();
  assert.equal(health.registrationMode, "invite");
  const server = bundle ? null : await createServer({
    root: path("remote-web/"), mode: "test", logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/ws": { target: ready.origin, ws: true } } },
  });
  await server?.listen();
  const webUrl = server?.resolvedUrls.local[0] ?? ready.origin + "/";
  const browser = await (process.env.MAIN_REMOTE_TEST_WEBKIT === "1" ? webkit : chromium).launch();
  let dispose;
  t.after(async () => {
    dispose?.();
    await browser.close();
    await server?.close();
    await mf.dispose();
  });

  const roomId = "rm_01_local_integration";
  const response = await mf.dispatchFetch(ready.origin + "/ws?roomId=" + roomId + "&role=desktop",
    { headers: { Upgrade: "websocket" } });
  assert.equal(response.status, 101);
  const socket = response.webSocket;
  socket.accept();
  const emit = frame => socket.send(JSON.stringify(frame));
  const crypto = createTsModuleLoader()(path("remote-web/src/crypto.ts"));
  const listeners = new Map();
  const devices = new Map();
  const pushes = [];
  let board;
  let commits = 0;
  let seenFiles = 0;
  const workspace = "/fixture/project";
  const native = {
    isTauri: () => false,
    listen: async (name, fn) => {
      listeners.set(name, fn);
      return () => listeners.delete(name);
    },
    async invoke(name, args) {
      switch (name) {
        case "discover_personal_agent_skills": case "glob_search": return [];
        case "canonicalize_workspace_path": return args.path;
        case "get_git_status": return { isRepo: false };
        case "get_file_metadata": case "read_file": throw new Error("ENOENT");
        case "remote_control_trigger_push": pushes.push(args); return;
        case "remote_control_send_payload": {
          const device = devices.get(args.targetPhoneId);
          if (!device) return 0;
          if (device.holdUntilRetry) return 1; // queued but never reaches this phone
          const frame = await crypto.encryptCipherFrame({
            secret: device.secret, roomId, fromRole: "desktop", phoneId: args.targetPhoneId, dir: "d2c",
            seq: ++device.seq, epoch: 1, noncePrefix: device.prefix, payload: args.payload,
          });
          assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 131072);
          emit(frame);
          return 1;
        }
        case "knowledge_list_presets": return [{ presetId: "godot", name: "Godot", documentationVersion: "4.7", releaseChannel: "stable" }];
        case "knowledge_list_bases": return [{ id: "base", name: "Godot", presetId: "godot", indexRevision: "rev1", sourceCount: 0, tocEntryCount: 4 }];
        case "list_directory":
          seenFiles++;
          assert.equal(args.workspace, workspace);
          return [{ name: "demo.ts", is_dir: false }];
        case "read_file_window": return { contentVersion: "1", content: "const demo = 42;", startLine: 1, totalLines: 1 };
        case "remote_git_snapshot": return {
          status: { isRepo: true, repoRoot: workspace, branch: "main", changedFiles: 1, ahead: 1, behind: 0 },
          version: "head-a", files: [{ path: "demo.ts", status: "M" }],
        };
        case "remote_git_mutate":
          assert.equal(args.version, "head-a");
          assert.equal(args.operation, "commit");
          commits++;
          return;
        case "remote_pty": throw new Error("Web tools must never invoke a shell");
        case "list_canvas_boards": return board ? [{ id: board.id, name: board.name, origin: null }] : [];
        case "load_canvas_board": return board ?? null;
        case "save_canvas_board":
          if (args.expectedRevision !== (board?.revision ?? 0)) throw new Error("conflict");
          board = { ...args.meta, board: args.board, revision: args.expectedRevision + 1 };
          return board.revision;
        default: return null;
      }
    },
  };
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  const starts = [];
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": native, "@tauri-apps/api/event": native,
    "../lib/intentPreflight": { runIntentPreflight: async req => ({
      intent: "plan", confidence: 1, needsUserChoice: false,
      semantic: { objective: req.input, workType: "plan", answerFormat: "plan",
        requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] },
    }) },
    "./submitAsyncWorkflowRun": { startSubmitAsyncWorkflowRun: input => {
      input.elapsedTimer.dispose();
      starts.push(input);
    } },
  });
  const { useAppStore, buildEmptySessionRuntimeSnapshot } = load(path("src/store/useAppStore.ts"));
  const { mountRemoteControlController } = load(path("src/store/remoteControlController.ts"));
  const initial = useAppStore.getState();
  const sessionKey = workspace + ":1";
  const empty = buildEmptySessionRuntimeSnapshot(initial, "main_mode", { sessionKey, sessionEpoch: "v1", createdAt: 50 });
  const record = { id: 1, title: "Browser fixture", planLifecycleEpoch: "v1", active: true,
    storageStatus: "temporary", recordingDisabled: true, runtimeSnapshot: empty };
  useAppStore.setState({ ...empty, input: "desktop draft", currentWorkspace: workspace, currentSessionId: 1,
    skills: [{ id: "comparison", name: "compare", desc: "对比两组数据", type: "instruction", active: true,
      allowImplicitInvocation: false, content: "Always include a paired comparison table." }],
    workspaces: [{ path: workspace }], sessionsByWorkspace: { [workspace]: [record] },
    config: { ...initial.config, language: "zh", workspace, sessionRecordingEnabled: false },
    taskFlow: [...["甲", "乙", "丙"].map((value, id) => ({ type: "agent", id: id + 1, content: value.repeat(12000) })),
      { type: "user", id: 10, content: "再次检查" }],
  });
  useAppStore.getState().saveCurrentRuntimeToSession();
  globalThis.window = { __TAURI_INTERNALS__: {}, localStorage: globalThis.localStorage };
  dispose = mountRemoteControlController({});
  t.after(() => { delete globalThis.window; });
  await expect.poll(() => listeners.has("remote-control-command")).toBeTruthy();

  const errors = [];
  let incoming = Promise.resolve();
  let pendingDevice;
  let barrier;
  socket.addEventListener("message", ({ data }) => {
    incoming = incoming.then(async () => {
      const msg = JSON.parse(data);
      if (msg.type === "hello_ok" || msg.type === "push_ack") barrier?.();
      if (msg.type === "peer_presence") listeners.get("remote-control-presence")?.({ payload: msg });
      if (msg.type === "phone_pair") {
        const d = pendingDevice;
        const pairCipher = await crypto.encryptCipherFrame({
          secret: d.pairKey, roomId, fromRole: "desktop", phoneId: "pairing", dir: "d2c",
          seq: 1, epoch: 0, pairing: true, noncePrefix: crypto.randomPrefix4(),
          payload: { relayProtocolVersion: 1, roomId, phoneId: d.id,
            phoneAuthToken: d.token, roomEpoch: 1, phoneKeyB64: crypto.bytesToBase64Url(d.secret) },
        });
        emit({ type: "pair_approve", pairReqId: msg.pairReqId, phoneId: d.id, phoneAuthTokenHash: hash(d.token), pairCipher });
      }
      if (msg.type === "cipher") {
        const d = devices.get(msg.phoneId);
        const payload = await crypto.decryptCipherFrame({
          secret: d.secret, expectedRoomId: roomId, expectedFromRole: "phone", expectedPhoneId: d.id,
          expectedDir: "c2d", minSeqExclusive: 0, frame: msg,
        });
        if (payload.type === "request_snapshot") {
          d.requests = (d.requests || 0) + 1;
          if (d.requests === 2) d.holdUntilRetry = false;
        }
        listeners.get("remote-control-command")({ payload: { phoneId: d.id, payload } });
      }
    }).catch(e => errors.push(String(e)));
  });
  const sync = frame => new Promise(resolve => { barrier = resolve; emit(frame); });
  await sync({ type: "desktop_hello", desktopToken: "local-integration-token", inviteCode: "fixture-invite", protocolVersion: 1, roomId });
  async function pair(id, existingPage) {
    pendingDevice = { id, secret: randomBytes(32), token: randomBytes(24).toString("hex"),
      pairKey: randomBytes(32), prefix: crypto.randomPrefix4(), seq: 0 };
    devices.set(id, pendingDevice);
    const pairingToken = randomBytes(24).toString("hex");
    emit({ type: "register_pairing_token", tokenHash: hash(pairingToken), expiresAt: Date.now() + 30000 });
    await sync({ type: "push_notify", event: "test", requestId: "local" });
    const page = existingPage ?? await browser.newPage({ viewport: { width: 768, height: 880 }, hasTouch: true, serviceWorkers: "block" });
    if (!existingPage) {
      page.setDefaultTimeout(5500);
      page.on("pageerror", err => errors.push(String(err)));
    }
    await page.goto(webUrl + "#r=" + roomId + "&t=" + pairingToken + "&pk=" + crypto.bytesToBase64Url(pendingDevice.pairKey));
    if (!existingPage) {
      await expect(page.getByText("Browser fixture", { exact: true }).first()).toBeVisible();
      await expect(page.locator(".chat")).toContainText("丙".repeat(50));
    }
    return page;
  }
  const a = await pair("ph_local_client_001");
  const b = await pair("ph_local_client_002");
  const click = name => a.getByRole("button", { name, exact: true }).first().click();
  const search = p => p.getByTestId("composer-web-search-toggle");
  const delegate = p => p.getByTestId("composer-subagent-preference-toggle");
  useAppStore.getState().setPreferSubagents(true);
  await expect(delegate(a)).toHaveAttribute("aria-pressed", "true");
  await search(a).tap();
  await expect(search(b)).toHaveAttribute("aria-pressed", "true");
  assert.equal(useAppStore.getState().webSearchEnabled, true);
  assert.equal(useAppStore.getState().input, "desktop draft");
  const first = devices.get("ph_local_client_001");
  first.requests = 0;
  first.holdUntilRetry = true;
  await a.reload();
  await expect(a.locator(".status-line")).toHaveText("等待电脑同步");
  await expect(search(a)).toHaveAttribute("aria-pressed", "true", { timeout: 9000 });
  assert.equal(first.requests, 2);
  await expect(delegate(a)).toHaveAttribute("aria-pressed", "true");
  await delegate(b).tap();
  await expect(delegate(a)).toHaveAttribute("aria-pressed", "false");
  assert.equal(useAppStore.getState().preferSubagents, false);
  useAppStore.getState().setWebSearchEnabled(false);
  await expect(search(a)).toHaveAttribute("aria-pressed", "false");
  const shield = p => p.getByTestId("composer-auto-review-toggle");
  await expect(shield(a)).toHaveAttribute("aria-pressed", "false");
  a.once("dialog", dialog => dialog.accept());
  await shield(a).click();
  await expect(a.getByTestId("composer-permissions-full")).toBeEnabled();
  assert.equal(useAppStore.getState().autoApproveTools, false);
  await a.getByTestId("composer-permissions-auto").click();
  await expect(shield(b)).toHaveAttribute("aria-pressed", "true");
  assert.equal(useAppStore.getState().autoApproveTools, true);
  a.once("dialog", dialog => dialog.accept());
  await shield(a).click();
  await a.getByTestId("composer-permissions-full").click();
  await expect(shield(b)).toHaveClass(/permission-full-trigger/);
  assert.equal(useAppStore.getState().fullAccess, true);
  await shield(b).click();
  await b.getByTestId("composer-permissions-default").click();
  await expect(shield(a)).toHaveAttribute("aria-pressed", "false");
  assert.equal(useAppStore.getState().autoApproveTools, false);
  assert.equal(useAppStore.getState().fullAccess, false);
  useAppStore.setState(s => ({ config: { ...s.config, themeMode: "black" } }));
  await a.waitForTimeout(150);
  await expect(a.locator("html")).not.toHaveAttribute("data-theme", "black");
  await expect(b.locator("html")).not.toHaveAttribute("data-theme", "black");
  const prevThemeB = await b.locator("html").getAttribute("data-theme");
  const openSidebar = a.getByRole("button", { name: "项目", exact: true });
  if (await openSidebar.isVisible()) await openSidebar.click();
  await a.getByRole("button", { name: "设置", exact: true }).click();
  await a.getByTestId("mobile-theme-mode-light").click();
  await a.getByTestId("mobile-theme-preset-light-warm-paper").click();
  await expect(a.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(a.locator("html")).toHaveAttribute("data-theme-preset", "warm-paper");
  assert.equal((await a.evaluate(() => document.documentElement.style.getPropertyValue("--surface-0"))).toUpperCase(), "#F5F2EB");
  assert.equal(useAppStore.getState().config.themeMode, "black");
  await expect(b.locator("html")).toHaveAttribute("data-theme", prevThemeB);
  await a.getByRole("button", { name: "关闭右侧面板" }).click();
  const manual = load(path("src/lib/engineManualBinding.ts"));
  const api = p => p.getByTestId("composer-engine-api-trigger");
  await api(a).click();
  await a.getByTestId("composer-engine-api-godot").click();
  await expect(api(b)).toHaveAttribute("data-engine-preset", "godot");
  assert.equal(manual.getWorkspaceEngineManualBinding(workspace), "godot");
  manual.setWorkspaceEngineManualBinding(workspace, null);
  await expect(api(a)).not.toHaveAttribute("data-engine-preset");
  await expect(api(b)).not.toHaveAttribute("data-engine-preset");
  await a.locator(".composer-input").fill("保留旧草稿");
  await click("将文字加入草稿");
  await expect(a.locator(".composer-input")).toHaveValue("保留旧草稿\n再次检查");
  await expect(b.locator(".composer-input")).toHaveValue("");
  assert.equal(seenFiles, 0);
  await click("文件");
  await a.locator(".file-pane .rw-entry").filter({ hasText: "demo.ts" }).click();
  await expect(a.locator(".file-pane pre")).toContainText("const demo");
  assert.equal(seenFiles, 1);
  for (const width of [390, 600, 1024, 1280, 768]) {
    await a.setViewportSize({ width, height: 850 });
    await a.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(a.locator(".file-pane pre")).toBeVisible();
    assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.MAIN_WEB_SCREENSHOTS) await a.screenshot({ path: process.env.MAIN_WEB_SCREENSHOTS + "/files-" + width + ".png" });
  }
  await click("Git");
  await expect(a.locator(".tools-pane")).toContainText("demo.ts");
  await click("生成说明");
  await expect(a.locator(".tools-pane textarea").first()).not.toHaveValue("");
  a.once("dialog", dialog => dialog.accept());
  await click("提交全部");
  await expect.poll(() => commits).toBe(1);
  await expect(a.getByRole("button", { name: "终端" })).toHaveCount(0);
  await a.getByTestId("workbench-surface-menu-button").tap();
  await a.getByRole("menuitemradio", { name: "MAIN Canvas" }).tap();
  await click("新建画布");
  await click("新建笔记");
  await a.getByLabel("笔记正文").fill("cross-screen note");
  await click("保存");
  await expect.poll(() => board?.board.nodes[0].markdown).toBe("cross-screen note");
  if (process.env.MAIN_WEB_SCREENSHOTS) await a.screenshot({ path: process.env.MAIN_WEB_SCREENSHOTS + "/canvas.png" });
  await click("关闭右侧面板");
  await expect(a.locator(".tools-pane")).toBeHidden();
  await click("新建会话");
  await expect(a.locator(".session-item")).toHaveCount(2);
  assert.equal(useAppStore.getState().currentSessionId, 1);
  assert.equal(useAppStore.getState().input, "desktop draft");
  const visual = ["FINAL", "```present_canvas", JSON.stringify({
    view: "chart", title: "Duration", type: "bar", labels: ["A", "B"], values: [3, 4],
  }), "```"].join("\n");
  useAppStore.setState({ taskFlow: [{ id: 4, type: "agent", visibility: "assistant_final", content: visual }] });
  await a.reload();
  await expect(b.locator(".chat")).toContainText("FINAL");
  await expect(b.getByTestId("visualize-inline")).toContainText("Duration");
  await expect(a.locator(".session-item")).toHaveCount(2);
  await expect(a.locator(".chat")).not.toContainText("FINAL");
  await expect(a.getByTestId("visualize-inline")).toHaveCount(0);

  // Real runtime receipts, with no jobList or tool output in the transcript.
  // A checkpoint-only update must reach the phone that stayed on session 1.
  const runtime = load(path("src/lib/runtime/index.ts"));
  const turn = { workspaceKey: workspace, sessionKey, sessionEpoch: "v1", turnId: "checks", clientSubmissionId: "submit" };
  const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = null;
  const append = event => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, at: sequence + 1, eventId: "evt-" + sequence, ...event });
  };
  append({ type: "turn.admitted", turn, strategy: "execute", objective: "检查场景", constraints: [], acceptanceCriteria: [] });
  append({ type: "run.started", run, phase: "acting" });
  const updateTasks = status => {
    const idempotencyKey = "tasks-" + status;
    const args = { tasks: [{ title: "检查场景配置", status: "completed" }, { title: "检查资源引用", status }] };
    append({ type: "command.scheduled", run, command: { kind: "execute_tool", run, phase: "acting", idempotencyKey,
      payload: { toolName: "update_tasks", toolCallId: idempotencyKey, arguments: args } } });
    append({ type: "tool.completed", run, idempotencyKey, status: "succeeded", effectKind: "observation",
      modelContent: JSON.stringify(args), evidence: [] });
    return { checks: runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt }) };
  };
  useAppStore.setState({
    currentTurnId: "checks", runtimeV2Checkpoints: updateTasks("in_progress"),
    harnessRunMarker: { ...run, status: "running", startedAt: 1, instanceId: "instance" },
    agentStatus: "running", isGenerating: true,
    conversationTurns: [{ id: "checks", userPrompt: "检查场景", intent: "execute", mode: "edit",
      blockIds: [5], status: "executing", createdAt: 1 }],
    taskFlow: [{ id: 5, turnId: "checks", type: "user", content: "检查场景" }],
  });
  const card = b.getByTestId("turn-task-progress-card");
  await expect(card.getByTestId("turn-task-item")).toHaveCount(2);
  await expect(card).toContainText("检查资源引用");
  await expect(card.getByTestId("turn-task-item").last()).toHaveAttribute("data-task-status", "in_progress");
  await card.getByTestId("turn-task-list-toggle").click();
  useAppStore.setState({ runtimeV2Checkpoints: updateTasks("completed") });
  await expect(card).toContainText("2/2");
  await expect(card.getByTestId("turn-task-list-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(a.getByTestId("turn-task-progress-card")).toHaveCount(0);

  // These updates live outside the main store. They must reach the capsule
  // without any coincident block, checkpoint or session mutation.
  const { beginCapsuleModelActivity, beginCapsuleToolActivity } = load(path("src/lib/capsuleLiveActivity.ts"));
  const capsule = b.getByTestId("agent-explanation-capsule");
  await expect(capsule).toHaveAttribute("data-turn-id", turn.turnId);
  const controller = new AbortController();
  const model = beginCapsuleModelActivity(run, "request-1", controller.signal);
  try {
    const receiving = model.requestDispatched();
    await expect(capsule).toContainText("等待模型响应");
    receiving();
    model.reportPublicCommentary("正在核对场景引用。");
    await expect(capsule.getByTestId("capsule-primary-feedback")).toContainText("正在核对场景引用");
    const finished = beginCapsuleToolActivity({ run, commandKey: "inspect", signal: controller.signal,
      toolName: "read_file", target: "Scenes/Intro.unity" });
    await expect(capsule).toContainText("Intro.unity");
    await expect(a.getByTestId("agent-explanation-capsule")).toHaveCount(0);
    finished();
    await expect(capsule).not.toContainText("Intro.unity");
    const shell = beginCapsuleToolActivity({ run, commandKey: "private-key", signal: controller.signal,
      toolName: "run_command", target: "private-command" });
    await b.getByTestId("capsule-collapse").click();
    shell.systemPermission("documents");
    const prompt = b.getByTestId("system-permission-notice");
    await expect(prompt).toContainText("文稿");
    await expect(prompt).toContainText("允许后自动继续");
    await expect(capsule).not.toContainText("private-command");
    await expect(a.getByTestId("system-permission-notice")).toHaveCount(0);
    await expect.poll(() => pushes.filter(p => p.event === "system_permission").length).toBe(1);
    await b.reload();
    await expect(prompt).toBeVisible();
    await expect(b.getByTestId("execution-capsule-tool-approve-once")).toHaveCount(0);
    shell.systemPermission(null);
    await expect(prompt).toHaveCount(0);
    shell();
    const seen = pushes.filter(p => p.event === "system_permission");
    assert.deepEqual(seen, [{ event: "system_permission", seq: seen[0].seq, toolName: null }]);
  } finally {
    controller.abort();
  }
  useAppStore.setState(s => ({ agentStatus: "idle", isGenerating: false, harnessRunMarker: null,
    conversationTurns: s.conversationTurns.map(item => ({ ...item, status: "done" })) }));
  await expect(capsule).toHaveCount(0);
  await expect(card).toContainText("2/2");

  // The phone is editing a background session. Exercise the real admission,
  // store and encrypted snapshots on both sides of the send acknowledgement.
  await a.setViewportSize({ width: 390, height: 844 });
  await search(a).tap();
  await delegate(a).tap();
  a.once("dialog", dialog => dialog.accept());
  await shield(a).tap();
  await a.getByTestId("composer-permissions-auto").tap();
  await expect(shield(a)).toHaveAttribute("aria-pressed", "true");
  const field = a.getByTestId("composer-textarea");
  await field.fill("/vis");
  await a.getByRole("option", { name: /可视化/ }).tap();
  await expect(a.getByTestId("composer-mode-chip-visualize")).toHaveText("可视化");
  await expect(field).toHaveValue("");
  await field.pressSequentially("A vs B $comp");
  const option = a.getByRole("option", { name: /compare/ });
  await expect(option).toContainText("仅手动");
  await option.tap();
  await expect(field).toHaveValue("A vs B");
  await expect(a.getByTestId("skill-selection-chip")).toHaveText("$compare");
  if (process.env.MAIN_WEB_SCREENSHOTS) await a.getByTestId("composer-input-shell").screenshot({
    path: process.env.MAIN_WEB_SCREENSHOTS + "/phone-command.png",
  });
  await a.getByTestId("composer-send-button").tap();
  await expect(field).toHaveValue("");
  await expect(a.getByTestId("composer-mode-chip-visualize")).toHaveCount(0);
  await expect.poll(() => starts.length).toBe(1);
  assert.equal(starts[0].turnInputContextSignals.subagentPreference, "preferred");
  const submission = starts[0];
  const { decodeSkillDraft } = load(path("src/lib/skillMentions.ts"));
  const draft = decodeSkillDraft(submission.sessionGet().conversationTurns.at(-1).userPrompt);
  assert.equal(draft.text, "/可视化 A vs B");
  assert.deepEqual(draft.skills.map(s => s.name), ["compare"]);
  await expect(a.getByTestId("skill-selection-chip")).toHaveCount(0);
  const { instructions, warnings } = await submission.refreshWorkspaceAdmission(submission.runWorkspace, submission.text,
    { includeProjectBaseline: false, mcp: "cached" });
  assert.ok(instructions, JSON.stringify(warnings));
  assert.deepEqual(instructions.skillCatalog.explicitSkillIds, ["panel:comparison"]);
  const { systemInstruction } = load(path("src/store/runtime/executionProviderSystemInstruction.ts"));
  const prompt = systemInstruction({ get: submission.sessionGet, context: {
    ...submission, skillCatalog: instructions.skillCatalog,
  } }, submission.text);
  assert.match(prompt, /Always include a paired comparison table/);
  assert.equal(starts[0].sessionGet().conversationTurns.at(-1).networkRead.enabled, true);
  starts[0].sessionSet({ isGenerating: true, agentStatus: "running" });
  await expect(delegate(a)).toBeDisabled();
  for (const control of [search, delegate, shield]) {
    await expect(control(a)).toHaveAttribute("aria-pressed", "true");
    await expect(control(b)).toHaveAttribute("aria-pressed", "false");
  }
  await field.fill("下一条指令");
  await a.getByTestId("composer-queue-button").tap();
  await expect(field).toHaveValue("");
  for (const control of [search, delegate, shield]) await expect(control(a)).toHaveAttribute("aria-pressed", "true");
  assert.equal(useAppStore.getState().input, "desktop draft");
  assert.equal(starts.length, 1);
  // A missing local key should never be mistaken for a working session,
  // and the second phone must stay connected.
  first.holdUntilRetry = true;
  first.requests = 0;
  await a.reload();
  await expect(a.locator(".status-line")).toHaveText("等待电脑同步");
  emit({ type: "pairing_required", phoneId: first.id });
  await expect(a.locator(".status-line")).toHaveText("请重新扫码");
  await expect(a.locator(".banner")).toContainText("配对密钥");
  await expect(a.getByText("重新同步")).toHaveCount(0);
  await expect(search(b)).toBeEnabled();
  first.holdUntilRetry = false;
  await a.reload();
  await expect(search(a)).toBeVisible();
  // A previously open workbench can recover via a QR link in the same tab.
  emit({ type: "pairing_required", phoneId: first.id });
  await expect(a.locator(".status-line")).toHaveText("请重新扫码");
  await expect(search(a)).toHaveCount(0);
  const replacement = "ph_local_client_003";
  await pair(replacement, a);
  await expect(search(a)).toBeEnabled();
  await a.reload();
  await expect(search(a)).toBeEnabled();
  await expect.poll(() => devices.get(replacement).requests).toBeGreaterThanOrEqual(2);
  await expect(search(b)).toBeEnabled();
  assert.equal(starts.length, 1);
  assert.deepEqual(errors, []);
  socket.close(1000, "done");
});
