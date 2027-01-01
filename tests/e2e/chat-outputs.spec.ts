import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

async function mount(page: Page, theme: "dark" | "light" | "black" = "dark", portrait = false) {
  await installCapsuleFixtureStartup(page);
  await page.goto("/?e2eScenario=awaiting-choice");
  await expect.poll(() => page.evaluate(async () =>
    (await import("/src/store/useAppStore.ts")).useAppStore.getState().harnessRunMarker?.runId)).toBe("run-e2e-awaiting-choice");
  const result = await page.evaluate(async ({theme, portrait}) => {
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState } = await import("/src/store/useAppStore.ts");
    const { createChatArtifact } = await import("/src/lib/chatArtifact.ts");
    // A complete codeart2d result from the local-model reproduction.
    const { artifact } = createChatArtifact({ name: "knight.png", content: portrait ? {
      schema: "codeart2d.pixelspec.v1", canvas: [32, 64],
      palette: { r: "#c0392b", k: "#24314c" },
      layers: [
        { name: "crest", origin: [12, 1], rows: ["..rrrr", ".rr..r", "rr"] },
        { name: "boots", origin: [9, 60], rows: ["..kk......kk", "kkkk......kkkk"] },
      ],
    } : {
      schema: "codeart2d.pixelspec.v1", canvas: [16, 16],
      palette: {"k": "#1a1a2e", "r": "#c0392b", "h": "#d4af37", "a": "#b8b8c8", "A": "#8888a0", "s": "#f2c69a", "b": "#6b4423"},
      layers: [{ name: "knight", rows: [
        "......krrk......", ".....khhhhk.....", "....khaaaahk....", "....kaAAAAak....",
        "....kAkkkkAk....", "....kAskskAk....", ".....kAAAAk.....", "..kaaaaaaaaaak..",
        "..kaahhhhhhaak..", "..kaahhhhhhaak..", "..kaabbbbbbaak..", "..kaaaaaaaaaak..",
        "...kAAk..kAAk...", "...kAAk..kAAk...", "...kbbk..kbbk...", "..kbbbk..kbbbk..",
      ] }],
    } });
    const state = useAppStore.getState();
    const { turnId, runId } = state.harnessRunMarker;
    const config = { ...state.config, workflowMode: "edit", themeMode: theme, language: theme === "black" ? "en" : "zh" };
    const answer = "已生成透明背景的盔甲战士。\n\n| 材质 | 数量 |\n|---|---:|\n| **钢** | 10 |\n| 金 | 2 |\n| 银 | 3 |";
    const taskFlow = [
      { type: "user", id: 1, turnId, content: "生成 16×16 的中世纪盔甲战士，并列出装备材质。" },
      { type: "tool", id: 2, turnId, runId, toolCallId: "draw", executionName: "create_artifact",
        toolName: "create_artifact", target: artifact.name, toolStatus: "executed", status: "done", artifact },
      { type: "tool", id: 3, turnId, runId, toolCallId: "failed", executionName: "create_artifact",
        toolName: "create_artifact", target: "failed.png", toolStatus: "failed", status: "error", artifact },
      { type: "agent", id: 4, turnId, visibility: "assistant_final", content: answer },
    ];
    const conversationTurns = state.conversationTurns.map((turn: any) => ({
      ...turn, title: "盔甲战士", mode: "edit", displayIntent: "execute", status: "done",
      collapsed: true, processCollapsed: true, blockIds: taskFlow.map(b => b.id),
      runtimeOutcome: { status: "completed", resultKind: "success", runId },
    }));
    const current = { ...state, showPlanPanel: false, config, taskFlow, conversationTurns, activeActionRequest: null, pendingToolCall: null,
      isGenerating: false, agentStatus: "idle", harnessRunMarker: { ...state.harnessRunMarker, status: "completed" } };
    const snapshot = buildSessionRuntimeSnapshotFromStoreState(current);
    useAppStore.setState(current);
    useAppStore.getState().closeRightPanel();
    const host = (window as any).__TAURI_INTERNALS__;
    const invoke = host.invoke;
    host.invoke = async (name: string, args: any) => {
      if (name === "ingest_canvas_asset_bytes") {
        (window as any).__imported = args.bytes;
        return { assetId: "a".repeat(64), assetKind: "image", sizeBytes: args.bytes.length, fileName: args.fileName, mime: args.mime };
      }
      if (name === "read_canvas_asset_content") return { ...args, assetKind: "image", mime: artifact.mimeType, dataUrl: artifact.dataUrl };
      if (name === "save_canvas_board") {
        (window as any).__board = args.board;
        return args.expectedRevision + 1;
      }
      return invoke(name, args);
    };
    return { data: artifact.dataUrl, persisted: JSON.stringify(snapshot).includes(artifact.dataUrl), turnId };
  }, {theme, portrait});
  await expect(page.getByTestId("turn-attachment")).toBeVisible();
  const panel = page.getByTestId("right-panel-close");
  if (await panel.isVisible()) await panel.click();
  await expect(panel).not.toBeVisible();
  return result;
}

test("chat image keeps a full-size PNG and an editable master through download and Canvas pinning", async ({ page }) => {
  await mount(page);
  const expected = await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { renderImageAttachment } = await import("/src/lib/chat/renderImage.ts");
    const { snapshotBytes } = await import("/src/lib/chat/snapshot.ts");
    const { sha256BytesHex } = await import("/src/lib/sha256.ts");
    const host = (window as any).__TAURI_INTERNALS__;
    const previous = host.invoke;
    const vault = new Map();
    host.invoke = async (name: string, args: any) => {
      if (name === "ingest_canvas_image_png") {
        const bytes = snapshotBytes(args.dataUrl);
        const assetId = sha256BytesHex(bytes);
        const entry = { ...args, assetId, mime: "image/png", assetKind: "image", sizeBytes: bytes.length };
        vault.set(assetId, entry);
        return entry;
      }
      if (name === "read_canvas_asset_content") return vault.get(args.assetId);
      return previous(name, args);
    };
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 384;
    const ctx = canvas.getContext("2d")!;
    const gradient = ctx.createLinearGradient(0, 0, 512, 384);
    gradient.addColorStop(0, "#087951");
    gradient.addColorStop(1, "#f8bc58");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const master = canvas.toDataURL();
    const { config, taskFlow } = useAppStore.getState();
    const { artifact } = await renderImageAttachment("pixelize_image", {
      source: "1", name: "landscape.png", pixel_height: 144, colors: 64,
    }, config, new AbortController().signal, async () => master);
    useAppStore.setState({ taskFlow: taskFlow.map((item: any) => item.id !== 2 ? item : {
      ...item, executionName: "pixelize_image", toolName: "pixelize_image", target: artifact.name, artifact,
    }) });
    return { id: artifact.assetId, masterId: sha256BytesHex(snapshotBytes(master)),
      original: vault.get(artifact.assetId).dataUrl, preview: artifact.dataUrl, count: vault.size };
  });
  expect(expected.count).toBe(2);
  expect(expected.original).not.toBe(expected.preview);
  const item = page.getByTestId("turn-attachment");
  await expect(item).toContainText("192 × 144");
  const pending = page.waitForEvent("download");
  await item.getByTestId("turn-output-download").click();
  const png = await readFile(await (await pending).path());
  expect(createHash("sha256").update(png).digest("hex")).toBe(expected.id);
  await item.getByTestId("attachment-canvas").click();
  await expect(page.getByTestId("canvas-artifact-image")).toHaveAttribute("src", expected.original);
  await page.getByTestId("open-full-canvas").click();
  await expect.poll(() => page.evaluate(() => (window as any).__board?.nodes?.[0])).toMatchObject({
    assetId: expected.id, artwork: { masterId: expected.masterId, options: { pixel: true, height: 144, colors: 64 } },
  });
  expect(await page.evaluate(() => (window as any).__imported)).toBeUndefined();
});

test("turn attachment downloads exact bytes and becomes a canvas draft with provenance", async ({page}, info) => {
  const { data, turnId, persisted } = await mount(page);
  expect(persisted).toBe(true);
  const asset = page.getByTestId("turn-attachment");
  await expect(asset).toHaveCount(1);
  await expect(asset).toContainText("16 × 16");
  const pending = page.waitForEvent("download");
  await asset.getByTestId("turn-output-download").click();
  const download = await pending;
  const png = Buffer.from(data.split(",")[1], "base64");
  expect(await readFile(await download.path())).toEqual(png);
  expect(createHash("sha256").update(png).digest("hex")).toBe("3ce3a4b16724060d86581132e3cca4c88a6b30e6db14f213c389e349c53ec08c");
  expect(download.suggestedFilename()).toBe("knight.png");
  await page.screenshot({ path: info.outputPath("outputs.png") });
  await asset.getByTestId("attachment-canvas").click();
  await expect(page.getByTestId("canvas-artifact-image")).toHaveAttribute("src", data);
  await page.getByRole("button", { name: "放大", exact: true }).click();
  await expect(page.getByText("32×", {exact: true})).toBeVisible();
  await page.screenshot({ path: info.outputPath("preview.png") });
  await page.getByTestId("return-to-conversation").click();
  await expect(asset.getByTestId("attachment-canvas")).toBeFocused();
  await asset.getByTestId("attachment-canvas").click();
  await page.getByTestId("open-full-canvas").click();
  expect(await page.evaluate(() => (window as any).__imported)).toEqual([...png]);
  await expect.poll(() => page.evaluate(() => (window as any).__board?.nodes?.[0]?.source?.turnId)).toBe(turnId);
});

test("a 32×64 chat sprite stays whole and pixelated in the Canvas card and asset preview", async ({ page }, info) => {
  const { data } = await mount(page, "dark", true);
  await page.getByTestId("attachment-canvas").click();
  await page.getByTestId("open-full-canvas").click();
  const card = page.getByTestId("canvas-asset-card");
  const image = card.getByRole("img", { name: "knight.png" });
  await expect(image).toHaveAttribute("src", data);
  await expect(image).toHaveJSProperty("naturalHeight", 64);
  await expect(image).toHaveCSS("object-fit", "contain");
  await expect(image).toHaveCSS("image-rendering", "pixelated");
  await card.screenshot({ path: info.outputPath("portrait-card.png") });
  await card.getByRole("button", { name: "预览素材 knight.png" }).click();
  const enlarged = page.getByRole("dialog").getByRole("img", { name: "knight.png" });
  await expect(enlarged).toHaveAttribute("src", data);
  await expect(enlarged).toHaveCSS("object-fit", "contain");
  await expect(enlarged).toHaveCSS("image-rendering", "pixelated");
  await expect.poll(() => enlarged.evaluate(img => img.clientHeight)).toBeGreaterThan(128);
});

test("table filter, numeric sort, rich cells, bookmark jump and selection quote keep current draft", async ({ page }, info) => {
  await mount(page, "light");
  const table = page.getByTestId("markdown-table");
  await table.getByRole("button", { name: "排序 数量" }).click();
  await expect(table.locator("tbody tr").first()).toContainText("金");
  await expect(table.locator("tbody strong")).toHaveText("钢");
  await table.getByRole("button", { name: "筛选表格" }).click();
  await table.locator("select").selectOption("0");
  await table.locator("input").fill("钢");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await page.getByRole("button", { name: "添加书签" }).click();
  await page.getByRole("button", { name: "会话书签" }).click();
  await page.getByRole("dialog").getByText("盔甲战士").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const input = page.getByTestId("composer-textarea");
  await input.fill("请继续");
  await table.locator("tbody strong").selectText();
  await page.getByRole("button", { name: "引用选中文本或结论" }).click();
  await expect(input).toHaveValue(/^请继续\n\n> 引用 · #[a-f0-9]+\n> 钢$/);
  await page.screenshot({ path: info.outputPath("quote.png") });
  // Project the submitted quote into a second turn, without sending a real model request.
  await page.evaluate(async quoted => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    const turnId = "follow-up";
    useAppStore.setState({
      taskFlow: [...state.taskFlow, { type: "user", id: 10, turnId, content: quoted },
        { type: "agent", id: 11, turnId, visibility: "assistant_final", content: "后续说明。".repeat(1800) }],
      conversationTurns: [...state.conversationTurns, { ...state.conversationTurns[0],
        id: turnId, title: "后续", blockIds: [10, 11], userPrompt: quoted }],
    });
  }, await input.inputValue());
  const back = page.getByTestId("jump-to-quote");
  await back.scrollIntoViewIfNeeded();
  await back.click();
  await expect(page.locator("section[data-turn-id]").first()).toBeInViewport();
});

test("English controls fit narrow black theme", async ({ page }, info) => {
  await page.setViewportSize({ width: 1120, height: 860 });
  await mount(page, "black");
  await page.locator(".main-conversation-body").evaluate(el => { el.style.width = "350px"; });
  await page.getByRole("button", { name: "Filter table" }).click();
  await expect(page.getByTestId("turn-attachment")).toBeVisible();
  for (const testId of ["turn-attachment", "markdown-table"]) {
    expect(await page.getByTestId(testId).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await page.getByTestId("attachment-canvas").click({ trial: true });
  await page.screenshot({ path: info.outputPath("narrow.png") });
});

test("a recorded table query, timing, and SQL draft remain available with the process collapsed", async ({ page }, info) => {
  const { turnId } = await mount(page);
  await page.evaluate(async turnId => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const runtime = await import("/src/lib/runtime/index.ts");
    const turn = { turnId, workspaceKey: "global", clientSubmissionId: "table",
      sessionKey: "session", sessionEpoch: "epoch" };
    const run = { ...turn, runId: "run-e2e-awaiting-choice", parentRunId: null, attemptId: "test" };
    let aggregate: any = null;
    const append = (type: string, fields: Record<string, unknown>) => {
      const sequence = aggregate?.nextSequence ?? 0;
      aggregate = runtime.transition(aggregate, { type, sequence, eventId: String(sequence), at: 1000 + 125 * sequence,
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...(sequence ? { run } : {}), ...fields } as any);
    };
    append("turn.admitted", { turn, strategy: "execute", objective: "查询材质", constraints: [], acceptanceCriteria: [] });
    append("run.started", { phase: "acting" });
    const toolName = "query_tabular_document";
    const target = "materials.xlsx";
    append("command.scheduled", { command: { run, phase: "acting", kind: "execute_tool", idempotencyKey: "query",
      payload: { toolName, arguments: { path: target } } } });
    append("tool.completed", { idempotencyKey: "query", status: "succeeded", evidence: [], presentation: { toolName, target },
      modelContent: JSON.stringify({ path: target, rows: [{ name: "steel", n: 5 }, { name: "silver", n: 2 }] }) });
    const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
    useAppStore.setState({ runtimeV2Checkpoints: { [turnId]: checkpoint },
      taskFlow: useAppStore.getState().taskFlow.map((b: any) => b.type === "agent"
        ? { ...b, content: "查询草稿\n\n```sql\nSELECT name FROM materials\n```" } : b) });
  }, turnId);
  const query = page.getByTestId("turn-query-result");
  await query.locator("summary").click();
  await expect(query.locator("tbody tr")).toHaveCount(2);
  await query.getByRole("button", { name: "排序 n", exact: true }).click();
  await expect(query.locator("tbody tr").first()).toContainText("silver");
  const input = page.getByTestId("composer-textarea");
  await input.fill("请对照");
  await page.getByTestId("sql-to-draft").click();
  await expect(input).toHaveValue("请对照\n\n```sql\nSELECT name FROM materials\n```");
  await page.screenshot({ path: info.outputPath("results.png") });
  await page.getByTestId("turn-timing").click();
  const chart = page.getByTestId("turn-waterfall");
  await expect(chart).toContainText("query_tabular_document");
  await expect(chart).toContainText("125 ms");
  await page.screenshot({ path: info.outputPath("timing.png") });
  await page.keyboard.press("Escape");
  await expect(chart).toHaveCount(0);
});
