import { expect, test } from "@playwright/test";

const workspaceA = "/tmp/main-knowledge-modal-a";
const workspaceB = "/tmp/main-knowledge-modal-b";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ workspaceA, workspaceB }) => {
    const now = Date.now();
    const session = (id: number) => ({ id, title: `知识库 ${id}`, active: true, messages: [], date: new Date(now).toISOString(), storageStatus: "temporary", recordingDisabled: true });
    const sessions = { [workspaceA]: [session(11)], [workspaceB]: [session(22)] };
    localStorage.setItem("local-agent-ide", JSON.stringify({ version: 2, state: {
      config: { language: "zh", themeMode: "dark", sessionRecordingEnabled: false, activeProfile: "local", workflowMode: "chat", local: { provider: "LM Studio", endpoint: "http://127.0.0.1:1234/v1", model: "fixture-no-inference", contextLimit: 16384, apiKey: "" } },
      currentWorkspace: workspaceA, selectedWorkspace: workspaceA, currentSessionId: 11,
      workspaces: [{ path: workspaceA, name: "引擎项目 A", addedAt: now }, { path: workspaceB, name: "引擎项目 B", addedAt: now }],
      sessionsByWorkspace: sessions, activeSessionByWorkspace: { [workspaceA]: 11, [workspaceB]: 22 }, selectedMainModeKey: "main_mode",
    } }));
    const common = { description: "", enabled: true, sourceCount: 1, indexStatus: "ready", indexRevision: "index-v1", embeddingProfile: "fts5_cjk_bigram_v2", createdAtMs: now, updatedAtMs: now };
    const personal = { ...common, id: "personal-1", name: "架构笔记" };
    const unity = { ...common, enabled: false, sourceCount: 0, id: "engine-1", name: "Unity 6 API", presetId: "unity6", tocEntryCount: 7172, officialPageCount: 0, presetSyncStatus: "partial" };
    const unityCurrent = { ...unity, id: "engine-unity-6000.6", name: "Unity 6000.6", presetId: "unity-6000.6", indexRevision: "index-6000.6", tocEntryCount: 8000, presetSyncStatus: "done" };
    const godot = { ...common, sourceCount: 0, id: "engine-godot", name: "Godot / GDScript", presetId: "godot", tocEntryCount: 5000, officialPageCount: 0, presetSyncStatus: "done" };
    const godotEarlier = { ...godot, id: "engine-godot-4.6", name: "Godot 4.6 / GDScript", presetId: "godot-4.6", indexRevision: "index-godot-4.6", tocEntryCount: 4800 };
    const tuanjieEarlier = { ...godot, id: "engine-tuanjie-1.10", name: "团结引擎 1.10", presetId: "tuanjie-1.10", indexRevision: "index-tuanjie-1.10", tocEntryCount: 6200 };
    const bases = [personal, unity];
    const raycast = "https://docs.unity3d.com/6000.0/Documentation/ScriptReference/Physics.Raycast.html";
    const tween = "https://docs.godotengine.org/en/4.7/classes/class_node.html#class-node-method-create-tween";
    const presets = [
      { presetId: "unity6", engineFamily: "unity6", name: "Unity API", documentationVersion: "Unity 6000.0", entryUrl: raycast },
      { presetId: "tuanjie", name: "Tuanjie Engine", documentationVersion: "Tuanjie rolling documentation", entryUrl: "https://docs.unity.cn/cn/tuanjiemanual/" },
      { presetId: "ue6_verse", name: "UEFN Verse", documentationVersion: "UEFN rolling documentation", entryUrl: "https://dev.epicgames.com/documentation/en-us/uefn/verse-api" },
      { presetId: "godot", name: "Godot / GDScript", documentationVersion: "Godot 4.7", entryUrl: tween },
    ];
    const currentPreset = { presetId: unityCurrent.presetId, engineFamily: "unity6", name: unityCurrent.name, documentationVersion: "Unity 6000.6", releaseChannel: "Current", entryUrl: raycast.replace("6000.0", "6000.6") };
    const alphaPreset = { ...currentPreset, presetId: "unity-7000.0", name: "Unity 7000.0", documentationVersion: "Unity 7000.0", releaseChannel: "Alpha", entryUrl: raycast.replace("6000.0", "7000.0") };
    const earlierGodotPreset = { presetId: godotEarlier.presetId, engineFamily: "godot", name: godotEarlier.name, documentationVersion: "Godot 4.6", releaseChannel: "Supported", entryUrl: tween.replace("/4.7/", "/4.6/") };
    const earlierTuanjiePreset = { presetId: tuanjieEarlier.presetId, engineFamily: "tuanjie", name: tuanjieEarlier.name, documentationVersion: "Tuanjie 1.10", releaseChannel: "Supported", entryUrl: "https://docs.unity.cn/cn/tuanjiemanual/1.10/ScriptReference/Transform-position.html" };
    const source = { id: "personal-source", kbId: personal.id, title: "代码结构.md", ext: ".md", size: 3200, hash: "fixture-hash", status: "indexed", metadata: {}, lastIndexedAtMs: now, sourceRevision: "source-v1" };
    const failedSource = { id: "failed-source", kbId: personal.id, title: "损坏PDF.pdf", ext: ".pdf", size: 1200, hash: "bad-hash", status: "garbled", metadata: { metadata: { warning: "PDF 文本存在编码乱码" } }, lastIndexedAtMs: now, sourceRevision: "source-v2" };
    const personalSources = [source, failedSource];
    personal.sourceCount = personalSources.length;
    let currentWorkspace = workspaceA;
    let callbackId = 0;
    let embedding = { enabled: true, endpoint: "http://localhost/v1", model: "model-a", hasApiKey: true };
    const globals = window as any;
    const calls: { command: string; args: any }[] = [];
    globals.__KNOWLEDGE_MODAL_CALLS__ = calls;
    globals.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    globals.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } }, transformCallback: () => ++callbackId, unregisterCallback: () => {},
      async invoke(command: string, args: any = {}) {
        if (command.startsWith("knowledge_") || command === "inspect_workspace_engine_profile") calls.push({ command, args });
        switch (command) {
          case "get_system_memory": return { total_gb: 32, available_gb: 24 };
          case "get_workspace_root": return currentWorkspace;
          case "canonicalize_workspace_path": return args.path;
          case "set_workspace_root": currentWorkspace = args.path; return currentWorkspace;
          case "list_project_sessions":
          case "rebuild_project_sessions_index": return sessions[args.workspace] || [];
          case "load_project_session":
          case "load_project_session_meta": return sessions[args.workspace]?.find((item) => String(item.id) === String(args.sessionId)) || null;
          case "get_git_status": return { isRepo: false, gitAvailable: true, clean: true };
          case "main_update_status": return { status: "idle" };
          case "discover_personal_agent_skills":
          case "glob_search":
          case "list_all_session_snapshots":
          case "list_legacy_session_files": return [];
          case "plugin:event|listen": return ++callbackId;
          case "inspect_workspace_engine_profile": return null;
          case "knowledge_list_bases": return structuredClone(bases);
          case "knowledge_get_embedding_config": return structuredClone(embedding);
          case "knowledge_set_embedding_config":
            embedding = { enabled: args.enabled, endpoint: args.endpoint, model: args.model, hasApiKey: !!args.apiKey };
            return structuredClone(embedding);
          case "knowledge_generate_embeddings": return structuredClone(personal);
          case "knowledge_list_presets": return structuredClone(presets);
          case "knowledge_refresh_unity_versions": {
            if (!presets.some(preset => preset.presetId === currentPreset.presetId)) {
              presets.splice(0, 1, alphaPreset, currentPreset, { ...presets[0]!, releaseChannel: "LTS" });
            }
            return structuredClone(presets);
          }
          case "knowledge_refresh_godot_versions":
          case "knowledge_refresh_tuanjie_versions": {
            const exact = command === "knowledge_refresh_godot_versions" ? earlierGodotPreset : earlierTuanjiePreset;
            if (!presets.some(preset => preset.presetId === exact.presetId)) presets.push(exact);
            return structuredClone(presets);
          }
          case "knowledge_bootstrap_preset": {
            const base = [godot, unityCurrent, godotEarlier, tuanjieEarlier].find(entry => entry.presetId === args.presetId);
            if (!base) throw new Error(`Unexpected preset ${args.presetId}`);
            if (globals.__HOLD_ENGINE_INDEX__) await new Promise<void>((resolve) => { globals.__RESOLVE_ENGINE_INDEX__ = resolve; });
            if (!bases.some(entry => entry.id === base.id)) bases.push(base);
            return structuredClone(base);
          }
          case "knowledge_list_sources": return args.kbId === personal.id ? structuredClone(personalSources) : [];
          case "knowledge_delete_source": {
            const idx = personalSources.findIndex(item => item.id === args.sourceId);
            if (idx >= 0) personalSources.splice(idx, 1);
            personal.sourceCount = personalSources.length;
            personal.indexRevision = `index-after-${args.sourceId}`;
            return structuredClone(personal);
          }
          case "knowledge_inspect_source": {
            const target = personalSources.find(item => item.id === args.sourceId);
            return {
              source: structuredClone(target),
              totalChunks: 1,
              totalChars: 24,
              embeddedChunks: 0,
              outline: [{ heading: "第1章 概览", chunkId: "personal-source:0", chunkIndex: 0, page: 1 }],
              chunks: [{ chunkId: "personal-source:0", chunkIndex: 0, page: 1, heading: "第1章 概览", text: "这是可预览的知识库章节正文。", embeddingStatus: "not_required" }],
            };
          }
          case "knowledge_create_base": {
            const base = { ...common, id: "personal-new", sourceCount: 0, name: args.name, description: args.description };
            bases.push(base);
            return base;
          }
          case "knowledge_search": {
            if ([godot.id, godotEarlier.id, tuanjieEarlier.id].includes(args.references[0]?.kbId)) {
              const base = bases.find(entry => entry.id === args.references[0].kbId)!;
              const preset = presets.find(entry => entry.presetId === base.presetId)!;
              const cached = args.policy.mode === "officialToc";
              if (cached) base.officialPageCount = 1;
              const text = base === tuanjieEarlier ? "public Vector3 position;" : "Tween create_tween()";
              return {
                hits: cached ? [{ text, citation: { sourceId: base.id, chunkId: "definition", sourceTitle: args.query, sourceKind: "official_document", documentationVersion: preset.documentationVersion, sourceUrl: preset.entryUrl } }] : [],
                catalogMatches: [{ kbId: base.id, symbol: args.query, title: args.query, url: preset.entryUrl, cached }],
                hydratedCount: cached ? 1 : 0,
              };
            }
            const versionBase = args.references[0]?.kbId === unityCurrent.id ? unityCurrent : unity;
            const raycastUrl = versionBase === unityCurrent ? currentPreset.entryUrl : raycast;
            const cached = args.policy.mode === "officialToc" && args.query === "Physics.Raycast";
            const sourceUrl = args.query === "Physics.Raycast" ? raycastUrl : raycastUrl.replace("Raycast", "OverlapSphere");
            if (cached) versionBase.officialPageCount = 1;
            return {
              hits: cached ? [{ text: "public static bool Raycast(Vector3 origin, Vector3 direction);", citation: { sourceId: "raycast", chunkId: "definition", sourceTitle: "Physics.Raycast", sourceKind: "official_document", documentationVersion: versionBase === unityCurrent ? currentPreset.documentationVersion : "Unity 6000.0", sourceUrl } }] : [],
              catalogMatches: [{ kbId: versionBase.id, symbol: args.query, title: args.query, url: sourceUrl, cached }],
              hydratedCount: cached ? 1 : 0,
            };
          }
          default: return null;
        }
      },
    };
  }, { workspaceA, workspaceB });
  await page.goto("/");
  await expect(page.getByTestId("composer-textarea")).toBeVisible();
});

test("creates a personal library without loading engine presets, and renders both sections across themes", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await expect(knowledge.getByRole("heading", { name: "架构笔记" })).toBeVisible();
  await expect(knowledge.getByText("代码结构.md")).toBeVisible();
  await expect(knowledge.getByRole("switch")).toHaveCount(0);
  await knowledge.getByRole("button", { name: "新建知识库" }).click();
  await knowledge.getByLabel("名称", { exact: true }).fill("编程电子书");
  await knowledge.getByRole("button", { name: "创建", exact: true }).click();
  await expect(knowledge.getByRole("heading", { name: "编程电子书" })).toBeVisible();
  await expect(knowledge.getByText("这个知识库还是空的")).toBeVisible();
  await expect(knowledge.getByText("Unity 6")).toHaveCount(0);
  const presetsLoaded = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.some((call: any) => call.command === "knowledge_list_presets"));
  expect(presetsLoaded).toBe(false);

  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => { document.documentElement.setAttribute("data-theme", mode); }, theme);
    await knowledge.getByRole("button", { name: "个人资料", exact: true }).click();
    await expect(knowledge.getByRole("heading", { name: "编程电子书" })).toBeVisible();
    await knowledge.screenshot({ path: testInfo.outputPath(`personal-${theme}.png`) });
    await knowledge.getByRole("button", { name: "引擎 API", exact: true }).click();
    await expect(knowledge.getByRole("heading", { name: "Unity", exact: true })).toBeVisible();
    await expect(knowledge.getByText("编程电子书")).toHaveCount(0);
    await expect(knowledge.getByText("7,172 个目录条目 · 0 个官方页面已缓存")).toBeVisible();
    const logos = knowledge.locator("img.knowledge-engine-logo");
    await expect(logos).toHaveCount(4);
    await expect.poll(() => logos.evaluateAll((items) => {
      const loaded = items.filter((item): item is HTMLImageElement => item instanceof HTMLImageElement && item.complete && item.naturalWidth > 0);
      return new Set(loaded.map((logo) => logo.currentSrc)).size;
    })).toBe(4);
    await knowledge.screenshot({ path: testInfo.outputPath(`engine-${theme}.png`) });
  }
  await page.keyboard.press("Escape");
  await expect(knowledge).toBeHidden();
  await expect(page.getByRole("button", { name: "知识库", exact: true })).toBeFocused();
});

test("knowledge manager retrieves official API pages without changing the workspace selection", async ({ page }) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await knowledge.getByRole("button", { name: "引擎 API", exact: true }).click();
  await expect(knowledge.getByRole("button", { name: "用于此工作区" })).toHaveCount(0);
  await knowledge.getByRole("button", { name: "Unity", exact: true }).click();
  await knowledge.getByLabel("搜索 API 名称").fill("Physics.Raycast");
  await knowledge.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(knowledge.getByText("仅目录", { exact: true })).toBeVisible();
  await knowledge.getByRole("button", { name: "联网查找", exact: true }).click();
  await expect(knowledge.getByText("public static bool Raycast(Vector3 origin, Vector3 direction);")).toBeVisible();
  await expect(knowledge.getByText("7,172 个目录条目 · 1 个官方页面已缓存")).toBeVisible();
  const searches = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.filter((call: any) => call.command === "knowledge_search").map((call: any) => ({ policy: call.args.policy, references: call.args.references })));
  expect(searches).toEqual([
    { policy: { mode: "local" }, references: [{ kind: "base", kbId: "engine-1", indexRevision: "index-v1" }] },
    { policy: { mode: "officialToc" }, references: [{ kind: "base", kbId: "engine-1", indexRevision: "index-v1", activationMode: "workspace_active", presetId: "unity6" }] },
  ]);
  await knowledge.getByLabel("搜索 API 名称").fill("Physics.OverlapSphere");
  await knowledge.getByRole("button", { name: "联网查找", exact: true }).click();
  await expect(knowledge.getByText("找到了目录条目，暂未读到官方正文。")).toBeVisible();
  expect(await page.evaluate((workspace) => localStorage.getItem(`main:workspace-engine-manual:${workspace}`), workspaceA)).toBeNull();
  expect(await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.some((call: any) => call.command === "inspect_workspace_engine_profile"))).toBe(false);
});

test("selects and replaces the engine manual from the composer in an empty workspace", async ({ page }, testInfo) => {
  const trigger = page.getByTestId("composer-engine-api-trigger");
  const panel = page.getByTestId("composer-engine-api-panel");
  const binding = (workspace: string) => page.evaluate((path) => localStorage.getItem(`main:workspace-engine-manual:${path}`), workspace);
  const toolbar = [page.getByTestId("composer-auto-review-toggle"), trigger, page.getByTestId("composer-help-button")];
  const boxes = await Promise.all(toolbar.map((item) => item.boundingBox()));
  expect(boxes.every((box) => box !== null)).toBe(true);
  expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);
  expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x);
  await expect(toolbar[2].locator("svg circle")).toHaveCount(1);
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => { document.documentElement.setAttribute("data-theme", mode); }, theme);
    await trigger.click();
    await expect(panel.getByTestId("composer-engine-api-godot")).toBeVisible();
    await expect(panel.getByRole("switch")).toHaveCount(0);
    await panel.screenshot({ path: testInfo.outputPath(`composer-engines-${theme}.png`) });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
  }
  expect(await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.some((call: any) => call.command === "knowledge_bootstrap_preset"))).toBe(false);
  await trigger.click();
  await panel.getByTestId("composer-engine-api-godot").click();
  await expect.poll(() => binding(workspaceA)).toBe("godot");
  await expect(panel).toBeHidden();
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-godot")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await knowledge.getByRole("button", { name: "引擎 API", exact: true }).click();
  await knowledge.getByRole("button", { name: "Godot / GDScript", exact: true }).click();
  await expect(knowledge.getByRole("heading", { name: "Godot / GDScript", exact: true })).toBeVisible();
  await expect(knowledge.getByText("5,000 个目录条目 · 0 个官方页面已缓存")).toBeVisible();
  await knowledge.getByLabel("搜索 API 名称").fill("Node.create_tween");
  await knowledge.getByRole("button", { name: "联网查找", exact: true }).click();
  await expect(knowledge.getByText("Tween create_tween()", { exact: true })).toBeVisible();
  const lookup = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.find((call: any) => call.command === "knowledge_search")?.args);
  expect(lookup.references).toEqual([{ kind: "base", kbId: "engine-godot", indexRevision: "index-v1", activationMode: "workspace_active", presetId: "godot" }]);
  await knowledge.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByTestId("sidebar-workspace-row").filter({ hasText: "引擎项目 B" }).click();
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-godot")).toHaveAttribute("aria-pressed", "false");
  await panel.getByTestId("composer-engine-api-unity6").click();
  await expect.poll(() => binding(workspaceB)).toBe("unity6");
  expect(await binding(workspaceA)).toBe("godot");
  await trigger.click();
  const toggle = panel.getByRole("switch", { name: "引擎 API" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(trigger).not.toHaveAttribute("data-engine-preset");
  await expect.poll(() => binding(workspaceB)).toBeNull();
  expect(await binding(workspaceA)).toBe("godot");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).not.toHaveClass(/is-active/);
  await page.getByTestId("sidebar-workspace-row").filter({ hasText: "引擎项目 A" }).click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "godot");
  await page.getByTestId("sidebar-workspace-row").filter({ hasText: "引擎项目 B" }).click();
  await trigger.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity6");
  expect(await binding(workspaceB)).toBe("unity6");
});

test("the composer switch keeps its focus and stays locked while a new manual is downloading", async ({ page }, testInfo) => {
  const trigger = page.getByTestId("composer-engine-api-trigger");
  const panel = page.getByTestId("composer-engine-api-panel");
  const toggle = panel.getByRole("switch", { name: "引擎 API", exact: true });
  await trigger.click();
  await panel.getByTestId("composer-engine-api-unity6").click();
  await trigger.click();
  await expect(toggle).toHaveClass(/main-toggle-switch/);
  await expect(panel.getByText("解除关联")).toHaveCount(0);
  await expect(panel.getByTestId("composer-engine-api-unity6")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => document.documentElement.setAttribute("data-theme", mode), theme);
    await expect(toggle).toBeChecked();
    await toggle.hover();
    await panel.screenshot({ path: testInfo.outputPath(`engine-on-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Space");
    await expect(toggle).toBeFocused();
    await expect(toggle).not.toBeChecked();
    await expect(panel.getByText("Unity 6000.0", { exact: true })).toBeVisible();
    await expect(panel.getByTestId("composer-engine-api-unity6")).toHaveAttribute("aria-pressed", "false");
    await panel.screenshot({ path: testInfo.outputPath(`engine-off-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Enter");
    await expect(trigger).toHaveAttribute("data-engine-preset", "unity6");
  }
  await toggle.click();
  await page.reload();
  await trigger.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await page.evaluate(() => { (window as any).__HOLD_ENGINE_INDEX__ = true; });
  await panel.getByTestId("composer-engine-api-godot").click();
  await expect(toggle).toBeDisabled();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity6");
  await page.evaluate(() => { (window as any).__RESOLVE_ENGINE_INDEX__(); });
  await expect(trigger).toHaveAttribute("data-engine-preset", "godot");
  await expect(panel).toBeHidden();
});

test("refreshes Unity releases in Knowledge and links one exact version from the composer", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await knowledge.getByRole("button", { name: "引擎 API", exact: true }).click();
  const version = knowledge.getByTestId("knowledge-unity-version");
  const refresh = knowledge.getByTestId("knowledge-refresh-unity-versions");
  await expect(version).toHaveValue("unity6");
  await refresh.click();
  await expect(version.locator('option[value="unity-6000.6"]')).toHaveCount(1);
  await expect(version.locator('option[value="unity-7000.0"]')).toHaveCount(1);
  await expect(version).toHaveValue("unity6");
  await expect(knowledge.locator("img.knowledge-engine-logo")).toHaveCount(4);
  await version.selectOption("unity-6000.6");
  await expect(knowledge.getByRole("button", { name: "获取索引", exact: true })).toBeVisible();
  await refresh.click();
  await expect(knowledge.getByText("版本列表已更新。", { exact: true })).toBeVisible();
  await expect(version).toHaveValue("unity-6000.6");
  await knowledge.getByRole("button", { name: "获取索引", exact: true }).click();
  await expect(knowledge.getByText("8,000 个目录条目 · 0 个官方页面已缓存")).toBeVisible();
  await knowledge.getByLabel("搜索 API 名称").fill("Physics.Raycast");
  await knowledge.getByRole("button", { name: "联网查找", exact: true }).click();
  await expect(knowledge.getByText("已缓存正文 · Unity 6000.6", { exact: true })).toBeVisible();
  await expect(knowledge.getByText("8,000 个目录条目 · 1 个官方页面已缓存")).toBeVisible();
  await knowledge.screenshot({ path: testInfo.outputPath("knowledge-unity-versions.png") });
  const search = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.find((call: any) => call.command === "knowledge_search")?.args);
  expect(search.references).toEqual([{ kind: "base", kbId: "engine-unity-6000.6", indexRevision: "index-6000.6", activationMode: "workspace_active", presetId: "unity-6000.6" }]);
  expect(await page.evaluate((workspace) => localStorage.getItem(`main:workspace-engine-manual:${workspace}`), workspaceA)).toBeNull();
  await knowledge.getByRole("button", { name: "关闭", exact: true }).click();

  const trigger = page.getByTestId("composer-engine-api-trigger");
  await trigger.click();
  const releases = page.getByTestId("composer-engine-api-unity-versions");
  await expect(releases.locator("summary")).toContainText("3 个版本");
  await expect(releases).toHaveCSS("border-bottom-width", "0px");
  await expect(releases.getByTestId("composer-engine-api-unity6")).toBeHidden();
  await releases.locator("summary").click();
  await expect(releases.getByTestId("composer-engine-api-unity6")).toBeVisible();
  await expect(releases.getByTestId("composer-engine-api-unity-7000.0")).toContainText("Alpha");
  await releases.getByTestId("composer-engine-api-unity-6000.6").click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity-6000.6");
  await expect(trigger).toHaveAttribute("title", /6000\.6/);
  await trigger.click();
  await expect(releases.locator("summary")).toContainText("6000.6");
  const toggle = page.getByRole("switch", { name: "引擎 API" });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.keyboard.press("Escape");
  await trigger.click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(/6000\.6/);
  await toggle.click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity-6000.6");
  expect(await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.filter((call: any) => call.command === "knowledge_bootstrap_preset").length)).toBe(1);
  await releases.locator("summary").click();
  await expect(releases.getByTestId("composer-engine-api-unity-6000.6")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("composer-engine-api-panel").screenshot({ path: testInfo.outputPath("composer-unity-versions.png"), animations: "disabled" });
  await releases.getByTestId("composer-engine-api-unity6").click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity6");
  await expect(trigger).toHaveAttribute("title", /6000\.0/);
});

test("refreshes Godot and Tuanjie releases and binds only the selected exact version", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await knowledge.getByRole("button", { name: "引擎 API", exact: true }).click();
  await knowledge.getByTestId("knowledge-refresh-unity-versions").click();
  for (const item of [
    { engine: "godot", label: "Godot / GDScript", defaultId: "godot", id: "godot-4.6", version: "Godot 4.6", query: "Node.create_tween" },
    { engine: "tuanjie", label: "团结引擎", defaultId: "tuanjie", id: "tuanjie-1.10", version: "Tuanjie 1.10", query: "Transform.position" },
  ]) {
    await knowledge.getByRole("button", { name: item.label, exact: true }).click();
    const version = knowledge.getByTestId(`knowledge-${item.engine}-version`);
    await expect(version).toHaveValue(item.defaultId);
    await knowledge.getByTestId(`knowledge-refresh-${item.engine}-versions`).click();
    await expect(version.locator(`option[value="${item.id}"]`)).toHaveCount(1);
    await expect(version).toHaveValue(item.defaultId);
    await version.selectOption(item.id);
    await knowledge.getByRole("button", { name: "获取索引", exact: true }).click();
    await knowledge.getByLabel("搜索 API 名称").fill(item.query);
    await knowledge.getByRole("button", { name: "联网查找", exact: true }).click();
    await expect(knowledge.getByText(`已缓存正文 · ${item.version}`, { exact: true })).toBeVisible();
    const lookup = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__.filter((call: any) => call.command === "knowledge_search").at(-1)?.args);
    expect(lookup.references).toEqual([expect.objectContaining({ presetId: item.id, activationMode: "workspace_active" })]);
    await knowledge.screenshot({ path: testInfo.outputPath(`knowledge-${item.engine}-versions.png`) });
  }
  await knowledge.getByRole("button", { name: "Godot / GDScript", exact: true }).click();
  await expect(knowledge.getByTestId("knowledge-godot-version")).toHaveValue("godot-4.6");
  await knowledge.getByRole("button", { name: "UEFN / Verse", exact: true }).click();
  await expect(knowledge.getByRole("combobox", { name: "文档版本" })).toHaveCount(0);
  await knowledge.getByRole("button", { name: "关闭", exact: true }).click();

  const trigger = page.getByTestId("composer-engine-api-trigger");
  await trigger.click();
  const panel = page.getByTestId("composer-engine-api-panel");
  const godotVersions = page.getByTestId("composer-engine-api-godot-versions");
  await expect(panel.locator("summary")).toHaveCount(3);
  await expect(panel.locator("details[open]")).toHaveCount(0);
  await panel.screenshot({ path: testInfo.outputPath("composer-engine-list.png"), animations: "disabled" });
  await godotVersions.locator("summary").click();
  await godotVersions.getByTestId("composer-engine-api-godot-4.6").click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "godot-4.6");
  await expect(trigger).toHaveAttribute("title", /4\.6/);
  await trigger.click();
  await expect(godotVersions.locator("summary")).toContainText("4.6");
  await panel.screenshot({ path: testInfo.outputPath("composer-engine-linked.png"), animations: "disabled" });
  await godotVersions.locator("summary").click();
  await expect(godotVersions.getByTestId("composer-engine-api-godot-4.6")).toHaveAttribute("aria-pressed", "true");
  await panel.screenshot({ path: testInfo.outputPath("composer-godot-versions.png"), animations: "disabled" });
  const tuanjieVersions = page.getByTestId("composer-engine-api-tuanjie-versions");
  await tuanjieVersions.locator("summary").click();
  await tuanjieVersions.getByTestId("composer-engine-api-tuanjie-1.10").click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "tuanjie-1.10");
  await expect(trigger).toHaveAttribute("title", /1\.10/);
});

test("a late index download cannot select an engine after switching workspaces", async ({ page }) => {
  await page.evaluate(() => { (window as any).__HOLD_ENGINE_INDEX__ = true; });
  const trigger = page.getByTestId("composer-engine-api-trigger");
  const panel = page.getByTestId("composer-engine-api-panel");
  await trigger.click();
  await panel.getByTestId("composer-engine-api-godot").click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__RESOLVE_ENGINE_INDEX__)).toBe("function");
  await page.getByTestId("sidebar-workspace-row").filter({ hasText: "引擎项目 B" }).click();
  await expect(panel).toBeHidden();
  await page.evaluate(() => { (window as any).__RESOLVE_ENGINE_INDEX__(); });
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-godot")).toHaveAttribute("aria-pressed", "false");
  const bindings = await page.evaluate(([left, right]) => [left, right].map((path) => localStorage.getItem(`main:workspace-engine-manual:${path}`)), [workspaceA, workspaceB]);
  expect(bindings).toEqual([null, null]);
});

test("displays garbled status diagnostics, previews outline/chunks, and deletes a single source", async ({ page }) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const knowledge = page.getByRole("dialog", { name: "知识库" });
  await expect(knowledge.getByText("编码乱码", { exact: true })).toBeVisible();
  await expect(knowledge.getByText("PDF 文本存在编码乱码", { exact: true })).toBeVisible();

  await knowledge.getByRole("button", { name: "预览内容 代码结构.md" }).click();
  await expect(knowledge.getByText("这是可预览的知识库章节正文。")).toBeVisible();
  await expect(knowledge.getByRole("button", { name: "第1章 概览 · p.1" })).toBeVisible();
  await knowledge.getByRole("button", { name: "关闭预览" }).click();

  await knowledge.getByRole("button", { name: "删除资料 损坏PDF.pdf" }).click();
  await knowledge.getByRole("button", { name: "确认删除" }).click();
  await expect(knowledge.getByText("损坏PDF.pdf")).toHaveCount(0);
  await expect(knowledge.getByText("代码结构.md")).toBeVisible();
  await expect(knowledge.getByRole("heading", { name: "1 份资料" })).toBeVisible();
});

test("embedding jobs use only the saved endpoint and model confirmed in the panel", async ({ page }) => {
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "知识库" });
  await modal.getByRole("button", { name: "管理知识库" }).click();
  await modal.getByRole("button", { name: "语义向量检索" }).click();
  const build = modal.getByRole("button", { name: "为当前知识库生成向量" });
  await expect(build).toBeEnabled();
  await modal.getByLabel("模型名称").fill("model-b");
  await expect(build).toBeDisabled();
  await modal.getByLabel(/接口地址/).fill("http://localhost/other");
  await expect(modal.getByText("清除已保存的 Key")).toHaveCount(0);
  await modal.getByRole("button", { name: "保存配置" }).click();
  await expect(build).toBeEnabled();
  await modal.getByLabel("重新生成全部分块").check();
  await build.click();
  await expect(modal.getByText("向量索引已更新。")).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__KNOWLEDGE_MODAL_CALLS__
    .filter((call: any) => call.command === "knowledge_generate_embeddings").map((call: any) => call.args));
  expect(calls).toEqual([{ kbId: "personal-1", force: true,
    expectedConfig: { enabled: true, endpoint: "http://localhost/other", model: "model-b", hasApiKey: false } }]);
});
