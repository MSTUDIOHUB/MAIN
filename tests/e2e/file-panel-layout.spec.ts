import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 1500, height: 900 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();

    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
    const eventListeners = new Map<number, { event: string; handlerId: number }>();
    const workspace = "/tmp/e2e-diff-reload";
    const rootNodes: Array<{ name: string; path: string; is_dir: boolean }> = [
      { name: "src", path: `${workspace}/src`, is_dir: true },
      { name: "README.md", path: `${workspace}/README.md`, is_dir: false },
    ];
    const childNodes: Record<string, Array<{ name: string; path: string; is_dir: boolean }>> = {
      [`${workspace}/src`]: [
        { name: "main.ts", path: `${workspace}/src/main.ts`, is_dir: false },
        { name: "utils", path: `${workspace}/src/utils`, is_dir: true },
      ],
      [`${workspace}/src/utils`]: [
        { name: "helper.ts", path: `${workspace}/src/utils/helper.ts`, is_dir: false },
      ],
    };
    const files: Record<string, string> = {
      [`${workspace}/README.md`]: "# README\n\nInitial workspace note.\n",
      [`${workspace}/src/main.ts`]: "export function main() {\n  return 'new main';\n}\n",
      [`${workspace}/src/utils/helper.ts`]: "export const helper = () => 'after';\n",
    };
    const openExternalCalls: string[] = [];
    const openExternalFailures: Record<string, string> = {};
    const imageReads: string[] = [];
    const fileReads: Array<{ path: string; startLine: number }> = [];
    let releaseFirstFileRead: (() => void) | undefined;
    let holdFirstFileRead = false;
    const plansPath = `${workspace}/.MAIN/plans`;
    const planName = "plan-248825707b4d324172618f22";
    const planPath = `${plansPath}/${planName}`;
    let finishPlanCleanup: ((succeed: boolean) => void) | undefined;

    const sortNodes = (nodes: Array<{ name: string; path: string; is_dir: boolean }>) =>
      nodes.sort((a, b) => {
        if (a.is_dir && !b.is_dir) return -1;
        if (!a.is_dir && b.is_dir) return 1;
        return a.name.localeCompare(b.name);
      });

    const deleteCalls: any[] = [];
    const removeNode = (path: string) => {
      for (const nodes of [rootNodes, ...Object.values(childNodes)]) {
        const index = nodes.findIndex((node) => node.path === path);
        if (index >= 0) nodes.splice(index, 1);
      }
    };

    (window as any).__FILE_PANEL_TEST__ = {
      deleteCalls,
      fileReads, imageReads,
      holdFirstFileRead() {
        holdFirstFileRead = true;
      },
      releaseFirstFileRead() {
        releaseFirstFileRead?.();
      },
      addRootFile(name: string, content = "generated\n") {
        const path = `${workspace}/${name}`;
        files[path] = content;
        if (!rootNodes.some((node) => node.path === path)) {
          rootNodes.push({ name, path, is_dir: false });
          sortNodes(rootNodes);
        }
        (window as any).__CODELY_E2E__?.notifyWorkspaceContentChanged?.();
        return path;
      },
      removePath(path: string) {
        delete files[path];
        removeNode(path);
        (window as any).__CODELY_E2E__?.notifyWorkspaceContentChanged?.();
      },
      pathFor(name: string) {
        return `${workspace}/${name}`;
      },
      openExternalCalls() {
        return [...openExternalCalls];
      },
      failExternalOpen(path: string, message = "mock open failed") {
        openExternalFailures[path] = message;
      },
      addPlanDocument() {
        const mainPath = `${workspace}/.MAIN`;
        if (!rootNodes.some(node => node.path === mainPath)) rootNodes.push({ name: ".MAIN", path: mainPath, is_dir: true });
        childNodes[`${workspace}/.MAIN`] = [{ name: "plans", path: plansPath, is_dir: true }];
        childNodes[plansPath] = [
          { name: planName, path: planPath, is_dir: true },
          { name: "notes.md", path: `${plansPath}/notes.md`, is_dir: false },
        ];
        childNodes[planPath] = ["document.json", "rev-1.json", "rev-1.md"].map((name) => ({
          name, path: `${planPath}/${name}`, is_dir: false,
        }));
      },
      finishPlanCleanup(succeed: boolean) {
        finishPlanCleanup?.(succeed);
      },
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= {
      unregisterListener: () => {},
    };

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
      if (cmd === "plugin:event|listen") {
        const handlerId = Number(args?.handler ?? callbackId++);
        eventListeners.set(handlerId, {
          event: String(args?.event ?? ""),
          handlerId,
        });
        return handlerId;
      }
      if (cmd === "plugin:event|unlisten") {
        eventListeners.delete(Number(args?.eventId ?? args?.handler));
        return null;
      }
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "get_workspace_root") return workspace;
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") return String(args?.path ?? workspace);
      if (["list_project_sessions", "rebuild_project_sessions_index", "list_all_session_snapshots", "list_legacy_session_files"].includes(cmd)) return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "load_project_session") return {};
      if (cmd === "list_directory") {
        const path = String(args?.path ?? workspace);
        if (path === workspace) return [...rootNodes];
        return [...(childNodes[path] || [])];
      }
      if (cmd === "delete_plan_files") {
        if (args?.workspace !== workspace) throw new Error("plan cleanup used the wrong workspace");
        deleteCalls.push(JSON.parse(JSON.stringify(args)));
        const succeed = await new Promise<boolean>((resolve) => { finishPlanCleanup = resolve; });
        finishPlanCleanup = undefined;
        if (!succeed) throw new Error("mock plan cleanup failed");
        const protectedTurnIds: string[] = Array.isArray(args?.protectedTurnIds) ? args.protectedTurnIds : [];
        if (protectedTurnIds.includes("turn-executing-plan")) {
          return { removedDocumentIds: [], removedLegacyFiles: 0 };
        }
        removeNode(planPath);
        delete childNodes[planPath];
        return { removedDocumentIds: [planName], removedLegacyFiles: 0 };
      }
      if (cmd === "read_file") {
        const path = String(args?.path ?? "");
        if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
        throw new Error(`ENOENT: ${path}`);
      }
      if (cmd === "read_document") {
        (window as any).__previewRequest = args;
        return { content: "Quarter 1", blocks: [
          { sourceLabel: "Page 1", text: "Quarter 1" },
          { sourceLabel: "Page 2", text: "Quarter 2" },
        ] };
      }
      if (cmd === "get_file_metadata") {
        const requestedPath = String(args?.path ?? "");
        const path = requestedPath.startsWith("/") ? requestedPath : `${args?.workspace}/${requestedPath}`;
        if (!Object.prototype.hasOwnProperty.call(files, path)) throw new Error(`FILE_METADATA_NOT_FOUND: ${path}`);
        return {
          path,
          sizeBytes: files[path].length,
          modifiedMs: Date.now(),
        };
      }
      if (cmd === "glob_search" && args?.workspace === workspace && args?.pattern === "**/helper.ts") {
        return ["src/utils/helper.ts"];
      }
      if (cmd === "read_workspace_image") {
        const path = String(args?.path ?? "");
        if (args?.workspace !== workspace || !path.startsWith(workspace + "/")) throw new Error("wrong workspace");
        imageReads.push(path);
        if (path.endsWith("broken.icns")) throw new Error("无法解码此 ICNS 图标");
        return files[path];
      }
      if (cmd === "read_file_window") {
        const requestedPath = String(args?.path ?? "");
        const path = requestedPath.startsWith("/") ? requestedPath : `${args?.workspace}/${requestedPath}`;
        if (requestedPath === "helper.ts") throw new Error(`READ_TARGET_NOT_FOUND: ${path}`);
        if (!Object.prototype.hasOwnProperty.call(files, path)) throw new Error(`ENOENT: ${path}`);
        const content = files[path];
        const lines = content.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        const startLine = Math.max(1, Number(args?.startLine ?? 1) || 1);
        fileReads.push({ path, startLine });
        if (holdFirstFileRead) {
          holdFirstFileRead = false;
          await new Promise<void>(resolve => { releaseFirstFileRead = resolve; });
        }
        const maxLines = Math.max(1, Number(args?.maxLines ?? 240) || 240);
        const maxChars = Math.max(1, Number(args?.maxChars ?? 12000) || 12000);
        const requestedEndLine = Math.min(lines.length, startLine + maxLines - 1);
        const selected: string[] = [];
        let selectedChars = 0;
        let lineTruncated = false;
        for (let index = startLine - 1; index < requestedEndLine; index += 1) {
          const line = lines[index] ?? "";
          const separator = selected.length === 0 ? 0 : 1;
          const nextChars = selectedChars + separator + line.length;
          if (selected.length > 0 && nextChars > maxChars) {
            lineTruncated = true;
            break;
          }
          if (selected.length === 0 && nextChars > maxChars) {
            selected.push(line.slice(0, maxChars));
            selectedChars = maxChars;
            lineTruncated = true;
            break;
          }
          selected.push(line);
          selectedChars = nextChars;
        }
        const endLine = selected.length > 0 ? startLine + selected.length - 1 : 0;
        const windowContent = selected.join("\n");
        const truncated = lineTruncated || endLine < lines.length || endLine < requestedEndLine;
        return {
          path,
          content: windowContent,
          startLine: selected.length > 0 ? startLine : 0,
          endLine,
          totalLines: lines.length,
          totalChars: content.length,
          returnedChars: windowContent.length,
          truncated,
          nextStartLine: truncated && endLine > 0 ? endLine + 1 : null,
        };
      }
      if (cmd === "open_file_external") {
        const path = String(args?.path ?? "");
        openExternalCalls.push(path);
        if (openExternalFailures[path]) throw new Error(openExternalFailures[path]);
        return { path, opened: true };
      }
      if (cmd === "get_pty_status") {
        return {
          active: true,
          running: true,
          pid: 4242,
          exitCode: null,
          bufferStartOffset: 0,
          bufferEndOffset: 0,
          bufferBytes: 0,
          tail: "",
        };
      }
      if (cmd === "spawn_pty" || cmd === "resize_pty" || cmd === "write_pty") return null;
      if (cmd === "read_pty_buffer") return "";
      return null;
    };
  });
});

async function showAssistantMarkdown(page: Page, markdown: string, userText?: string) {
  await page.goto("/?e2eScenario=diff-reload-summary");
  const chat = page.getByTestId("chat-scroll-container");
  await expect(chat.getByText("已完成三个文件的修改，你可以在摘要卡中查看每个文件的 Diff。")).toBeVisible();
  await page.evaluate(async ({ content, prompt }) => {
    const storeUrl = performance.getEntriesByType("resource")
      .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name ?? "/src/store/useAppStore.ts";
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    useAppStore.setState(state => ({
      taskFlow: state.taskFlow.map(block => {
        if (block.type === "agent") return { ...block, content };
        if (block.type === "user" && prompt) return { ...block, content: prompt };
        return block;
      }),
    }));
  }, { content: markdown, prompt: userText });
  return chat;
}

test("chat file references use short links and open the right-side file preview", async ({ page }, testInfo) => {
  const chat = await showAssistantMarkdown(page, [
    "已修改`src/main.ts:2`、src/utils/helper.ts。详见[项目说明](README.md)和[外部文档](https://example.com/docs)。",
    "另有 helper.ts 可供检查。",
    "",
    "```text",
    "src/server/fenced.ts",
    "```",
  ].join("\n"), "请检查src/generated.ts。谢谢");

  const links = chat.getByTestId("chat-file-link");
  await expect(links).toHaveCount(5);
  const userMessage = chat.getByTestId("user-message-content");
  const userLink = userMessage.getByRole("link", { name: "generated.ts" });
  await expect(userLink).toHaveAttribute("data-file-path", "src/generated.ts");
  await expect(userMessage).toHaveText("请检查generated.ts。谢谢");
  const entry = links.filter({ hasText: /^main\.ts(?::2)?$/ });
  const helper = links.and(chat.locator('[data-file-path="src/utils/helper.ts"]'));
  const shortHelper = links.and(chat.locator('[data-file-path="helper.ts"]'));
  const readme = links.filter({ hasText: /^项目说明$/ });
  await expect(entry).toHaveAttribute("data-file-path", "src/main.ts");
  await expect(entry).toHaveAttribute("title", /^src\/main\.ts(?:[:#].*)?$/);
  await expect(helper).toHaveText("helper.ts");
  await expect(shortHelper).toHaveText("helper.ts");
  await expect(readme).toHaveAttribute("data-file-path", "README.md");
  await expect(chat.getByRole("link", { name: "外部文档" })).toHaveAttribute("href", "https://example.com/docs");
  await expect(chat.locator("[data-file-path='src/server/fenced.ts']")).toHaveCount(0);
  await expect(chat.getByText("src/server/fenced.ts")).toBeVisible();

  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate((theme) => (window as any).__CODELY_E2E__.setThemeMode(theme), mode);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    await expect(entry).toBeVisible();
    const highlight = await entry.evaluate(element => getComputedStyle(element).color !== getComputedStyle(element.parentElement!).color);
    expect(highlight).toBe(true);
    await entry.locator("..").screenshot({ path: testInfo.outputPath(`chat-file-links-${mode}.png`) });
  }

  await entry.press("Enter");
  const panel = page.getByTestId("file-panel");
  await expect(panel.getByText(/第 2-\d+ 行/)).toBeVisible();
  await expect(panel.getByText(/new main/)).toBeVisible();
  expect(await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.fileReads)).toContainEqual({
    path: "/tmp/e2e-diff-reload/src/main.ts", startLine: 2,
  });
  await shortHelper.click();
  await expect(panel.getByText(/after/)).toBeVisible();
  await panel.getByRole("button", { name: "关闭文件面板" }).click();

  await page.setViewportSize({ width: 1000, height: 900 });
  await readme.click();
  await expect(panel).toBeVisible();
  await expect(panel).toHaveCSS("position", "fixed");
  await expect(panel.getByText("Initial workspace note.")).toBeVisible();
  await expect(page).toHaveURL(/e2eScenario=diff-reload-summary/);
});

test("a late file preview response leaves the latest chat link's line selected", async ({ page }) => {
  const chat = await showAssistantMarkdown(page, "[声明](src/main.ts:1) 和 [返回值](src/main.ts:2)");
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.holdFirstFileRead());
  await chat.getByRole("link", { name: "声明", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__FILE_PANEL_TEST__.fileReads)).toContainEqual({
    path: "/tmp/e2e-diff-reload/src/main.ts", startLine: 1,
  });
  await chat.getByRole("link", { name: "返回值", exact: true }).click();
  const panel = page.getByTestId("file-panel");
  const secondLineWindow = panel.getByText(/第 2-\d+ 行/);
  await expect(secondLineWindow).toBeVisible();

  await page.evaluate(async () => {
    (window as any).__FILE_PANEL_TEST__.releaseFirstFileRead();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await expect(secondLineWindow).toBeVisible();
  await expect(panel.getByText(/function main/)).toHaveCount(0);
});

test("workspace images and ICNS chat links use the scoped preview instead of reading text", async ({ page }, testInfo) => {
  const chat = await showAssistantMarkdown(page, "截图见 `overview.png`。图标 `Main.ICNS` 和 `broken.icns`。");
  const png = "data:image/png;base64," + readFileSync("src-tauri/icons/128x128.png").toString("base64");
  const panel = page.getByTestId("file-panel");
  for (const name of ["overview.png", "Main.ICNS", "broken.icns"]) {
    const path = await page.evaluate(([file, data]) => (window as any).__FILE_PANEL_TEST__.addRootFile(file, data), [name, png]);
    await chat.getByRole("link", { name, exact: true }).click();
    if (name === "broken.icns") {
      await expect(panel.getByRole("alert")).toContainText("无法解码");
      await expect(panel.getByRole("button", { name: "使用系统默认应用打开文件" })).toBeVisible();
    } else {
      const preview = panel.getByRole("img", { name, exact: true });
      await expect(preview).toHaveJSProperty("naturalWidth", 128);
      await expect(preview).toBeVisible();
      if (name === "Main.ICNS") {
        for (const mode of ["light", "dark", "black"]) {
          await page.evaluate(theme => (window as any).__CODELY_E2E__.setThemeMode(theme), mode);
          await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
          await panel.screenshot({ path: testInfo.outputPath(`icon-${mode}.png`), animations: "disabled" });
        }
      }
    }
    expect(await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.imageReads)).toContain(path);
  }
  expect(await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.fileReads)).toEqual([]);
});

test("large file viewer renders a bounded window and loads the next window on demand", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile(
    "huge.log",
    Array.from({ length: 520 }, (_, index) => `line ${index + 1}`).join("\n"),
  ));
  await page.getByRole("button", { name: /huge\.log/ }).click();

  await expect(page.getByText(/第 1-240 行 \/ 共 520 行/)).toBeVisible();
  await expect(page.getByText("line 240")).toBeVisible();
  await expect(page.getByText("line 241")).toHaveCount(0);

  await page.getByRole("button", { name: "加载下一段" }).click();
  await expect(page.getByText(/第 1-480 行 \/ 共 520 行/)).toBeVisible();
  await expect(page.getByText("line 241")).toBeVisible();
});

test("office preview reads only on request and still offers the system default app", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  const reportPath = await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile(
    "quarterly-report.docx",
    "mock office bytes",
  ));

  await page.getByRole("button", { name: /quarterly-report\.docx/ }).click();

  expect(await page.evaluate(() => (window as any).__previewRequest)).toBeUndefined();
  await page.getByTestId("file-preview-content").click();
  const document = page.getByTestId("file-document-preview");
  await expect(document).toContainText("Quarter 1");
  await document.getByRole("combobox").selectOption("1");
  await expect(document).toContainText("Quarter 2");
  expect(await page.evaluate(() => (window as any).__previewRequest)).toMatchObject({
    path: reportPath, workspace: "/tmp/e2e-diff-reload", maxChars: 20_000, maxBlocks: 100,
  });
  await page.getByRole("button", { name: "使用系统默认应用打开文件" }).first().click();
  await expect.poll(() => page.evaluate(() => (window as any).__FILE_PANEL_TEST__.openExternalCalls())).toContain(reportPath);
});

test("large text files recommend external open while keeping segmented preview", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile(
    "large-output.log",
    Array.from({ length: 400 }, (_, index) => `line ${index + 1} ${"x".repeat(3200)}`).join("\n"),
  ));

  await page.getByRole("button", { name: /large-output\.log/ }).click();

  await expect(page.getByText(/文件较大.*建议使用系统默认应用打开/)).toBeVisible();
  await expect(page.getByText(/第 1-\d+ 行 \/ 共 400 行/)).toBeVisible();
});

test("external open failures are shown in the file viewer", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  const pdfPath = await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile(
    "broken-preview.pdf",
    "%PDF mock",
  ));
  await page.evaluate((path) => (window as any).__FILE_PANEL_TEST__.failExternalOpen(path, "mock open failed"), pdfPath);

  await page.getByRole("button", { name: /broken-preview\.pdf/ }).click();
  await page.getByRole("button", { name: "使用系统默认应用打开文件" }).first().click();

  await expect(page.getByRole("alert")).toContainText("无法使用系统默认应用打开文件：mock open failed");
});

for (const viewportWidth of [1500, 1000]) {
  test(`file viewer resizes independently of the file tree at ${viewportWidth}px`, async ({ page }) => {
    await page.setViewportSize({ width: viewportWidth, height: 900 });
    await page.goto("/?e2eScenario=diff-reload-summary");
    await page.getByRole("button", { name: "文件", exact: true }).click();
    const panel = page.getByTestId("file-panel");
    const file = panel.getByRole("button", { name: "README.md", exact: true });
    await expect(file).toBeVisible();
    const width = async () => (await panel.boundingBox())!.width;
    const treeWidth = await width();
    await file.click();
    await expect(panel).toContainText("Initial workspace note.");
    const divider = page.getByTestId("file-panel-resizer");
    await expect(divider).toBeVisible();
    const savedWidth = () => page.evaluate(() =>
      JSON.parse(localStorage.getItem("local-agent-ide") || "{}").state?.fileViewerPanelWidth);
    const initialSaved = await savedWidth();
    const initial = await width();
    const target = viewportWidth === 1500 ? Math.max(640, initial + 72) : initial + 72;
    const handle = (await divider.boundingBox())!;
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - (target - initial), y, { steps: 8 });
    await expect.poll(width).toBeCloseTo(target, 0);
    expect(await savedWidth()).toBe(initialSaved);
    await page.mouse.up();
    await expect.poll(savedWidth).toBeCloseTo(target, 0);
    expect(await width()).toBeCloseTo(target, 0);

    await panel.getByRole("button", { name: "返回", exact: true }).click();
    await expect(file).toBeVisible();
    expect(await width()).toBeCloseTo(treeWidth, 0);
    await file.click();
    await expect(panel).toContainText("Initial workspace note.");
    expect(await width()).toBeCloseTo(target, 0);

    if (viewportWidth === 1500) {
      const toggle = page.locator('button[aria-label="集成终端"]');
      await toggle.click({ modifiers: ["Shift"] });
      await expect(page.getByTestId("integrated-terminal")).toBeVisible();
      await expect.poll(width).toBeLessThan(target);
      const chat = page.locator('[data-workbench-panel="chat"]');
      expect((await chat.boundingBox())!.width).toBeGreaterThanOrEqual(368);
      // With chat at its minimum the terminal can still borrow space from the file viewer.
      const terminal = page.getByTestId("right-panel");
      const original = (await terminal.boundingBox())!.width;
      for (const delta of [-72, 72]) {
        const grip = (await page.getByTestId("right-panel-resizer").boundingBox())!;
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2 - delta, grip.y + 100, { steps: 4 });
        await page.mouse.up();
        await expect.poll(async () => (await terminal.boundingBox())!.width)
          .toBeCloseTo(original + Math.min(delta, 0), 0);
      }
      expect(await savedWidth()).toBeCloseTo(target, 0);
      await toggle.click();
      await expect.poll(width).toBeCloseTo(target, 0);
    }
  });
}

test("workspace tools switch within one pane unless Shift is pressed", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  const tools = page.locator(".main-conversation-tools");
  await tools.getByRole("button", { name: "文件", exact: true }).click();
  await expect(page.getByTestId("file-panel")).toBeVisible();
  await tools.getByRole("button", { name: "变更比对" }).click();
  await expect(page.getByTestId("file-panel")).toBeHidden();
  await expect(page.getByTestId("diff-panel")).toBeVisible();
  await tools.getByRole("button", { name: "集成终端" }).click();
  await expect(page.getByTestId("integrated-terminal")).toBeVisible();
  await tools.getByRole("button", { name: "文件", exact: true }).click();
  await expect(page.getByTestId("right-panel")).toBeHidden();
  await expect(page.getByTestId("file-panel")).toBeVisible();
});

test("file panel stays open beside terminal", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  await page.locator('button[aria-label="文件"]').click();
  await expect(page.getByTestId("file-panel")).toBeVisible();
  await expect(page.getByText("README.md")).toBeVisible();

  await page.locator('button[aria-label="集成终端"]').click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("file-panel")).toBeVisible();
  await expect(page.getByTestId("integrated-terminal")).toBeVisible();

  const fileBox = await page.getByTestId("file-panel").boundingBox();
  const terminalBox = await page.getByTestId("integrated-terminal").boundingBox();
  expect(fileBox).not.toBeNull();
  expect(terminalBox).not.toBeNull();
  expect(fileBox!.x).toBeLessThan(terminalBox!.x);
});

test("file panel stays between chat and diff panel", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");

  await page.locator('button[aria-label="文件"]').click();
  await page.locator('button[aria-label="变更比对"]').click({ modifiers: ["Shift"] });

  await expect(page.getByTestId("file-panel")).toBeVisible();
  await expect(page.getByTestId("diff-panel")).toBeVisible();

  const fileBox = await page.getByTestId("file-panel").boundingBox();
  const rightBox = await page.getByTestId("right-panel").boundingBox();
  expect(fileBox).not.toBeNull();
  expect(rightBox).not.toBeNull();
  expect(fileBox!.x + fileBox!.width).toBeCloseTo(rightBox!.x, 0);
});

test("file tree refreshes automatically after files are created and deleted", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();

  await expect(page.getByText("generated-notes.md")).toHaveCount(0);
  const generatedPath = await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile("generated-notes.md", "# Generated\n"));
  await expect(page.getByText("generated-notes.md")).toBeVisible({ timeout: 5000 });

  await page.evaluate((path) => (window as any).__FILE_PANEL_TEST__.removePath(path), generatedPath);
  await expect(page.getByText("generated-notes.md")).toHaveCount(0, { timeout: 5000 });
});

test("file panel can retry plan cleanup and refreshes the expanded plan directory", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addPlanDocument());
  await page.getByRole("button", { name: "文件", exact: true }).click();
  const panel = page.getByTestId("file-panel");
  await panel.getByRole("button", { name: ".MAIN", exact: true }).click();
  await panel.getByRole("button", { name: "plans", exact: true }).click();
  const plan = panel.getByRole("button", { name: "plan-248825707b4d324172618f22", exact: true });
  await plan.click();
  await expect(panel.getByRole("button", { name: "rev-1.md", exact: true })).toBeVisible();

  await panel.getByTestId("workspace-tree-more-button").click();
  const cleanup = panel.getByTestId("workspace-clear-plan-files-button");
  await cleanup.click();
  await expect(cleanup).toBeDisabled();
  await expect(cleanup).toHaveText("正在清理计划文件…");
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.finishPlanCleanup(false));
  const alert = panel.getByRole("alert");
  await expect(alert).toHaveText("清理计划文件失败，请重试。");
  await expect(cleanup).toBeEnabled();
  await expect(plan).toBeVisible();

  for (const themeMode of ["light", "dark", "black"] as const) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), themeMode);
    await expect(page.locator(`[data-theme="${themeMode}"]`).first()).toBeAttached();
    await expect(alert).toBeInViewport();
    await expect(alert).toHaveCSS("color", themeMode === "light" ? "rgb(190, 18, 60)" : "rgb(244, 135, 113)");
    await panel.screenshot({ animations: "disabled", path: testInfo.outputPath(`plan-cleanup-${themeMode}.png`) });
  }

  await cleanup.click();
  await expect(cleanup).toBeDisabled();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.finishPlanCleanup(true));
  await expect(panel.getByTestId("workspace-tree-more-button")).toHaveAttribute("aria-expanded", "false");
  await expect(alert).toHaveCount(0);
  await expect(plan).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "notes.md", exact: true })).toBeVisible();
});

test("selected deleted file shows an error and can return to tree", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  await page.getByRole("button", { name: /README\.md/ }).click();

  await expect(page.getByText("Initial workspace note.")).toBeVisible();
  const readmePath = await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.pathFor("README.md"));
  await page.evaluate((path) => (window as any).__FILE_PANEL_TEST__.removePath(path), readmePath);

  await expect(page.getByText(/ENOENT: .*README\.md/)).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "返回" }).click();
  await expect(page.getByText("README.md")).toHaveCount(0);
  await expect(page.getByTestId("file-panel").getByRole("button", { name: "src" })).toBeVisible();
});

test("file viewer wrap toggle supports Space and Enter while changing long-line layout", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.addRootFile("wrap-check.txt", "long line text ".repeat(180)));
  await page.getByRole("button", { name: /wrap-check\.txt/ }).click();
  const panel = page.getByTestId("file-panel");
  const toggle = panel.getByRole("button", { name: "自动换行", exact: true });
  // FileViewer uses SyntaxHighlighter's PreTag="div". Its code element
  // identifies the source block without assuming a native <pre> wrapper.
  const code = panel.locator("code").filter({ hasText: "long line text" }).first();
  const content = code.locator("..");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(content).toHaveCSS("white-space", "pre");
  await expect(code).toHaveCSS("white-space", "pre");
  const unwrappedHeight = (await content.boundingBox())!.height;
  await toggle.focus();
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(content).toHaveCSS("white-space", "pre-wrap");
  await expect(code).toHaveCSS("white-space", "pre-wrap");
  await expect.poll(async () => (await content.boundingBox())!.height).toBeGreaterThan(unwrappedHeight + 20);
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(content).toHaveCSS("white-space", "pre");
  await expect(code).toHaveCSS("white-space", "pre");
  await expect.poll(async () => (await content.boundingBox())!.height).toBeLessThanOrEqual(unwrappedHeight + 1);
});

test("paused unapproved plan turns do not block plan file cleanup while actively executing turns show notice", async ({ page }) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  const storeUrl = await page.evaluate(() => performance.getEntriesByType("resource")
    .filter(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name ?? "/src/store/useAppStore.ts");
  await page.evaluate(async storeUrl => {
    const store = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const state = store.useAppStore.getState();
    (window as any).__FILE_PANEL_TEST__.addPlanDocument();
    store.useAppStore.setState({
      isGenerating: false,
      activeActionRequest: null,
      conversationTurns: [{
        id: "turn-paused-review",
        userPrompt: "规划 MFramework",
        status: "paused",
        planDocument: {
          kind: "plan",
          documentId: "plan-248825707b4d324172618f22",
        },
        runtimeOutcome: {
          status: "paused",
          pauseKind: "action_required",
          reason: "runtime_v2_plan_review_required",
        },
      }] as any,
    });
    expectTruthy(state.currentWorkspace);
    function expectTruthy(v: unknown) { if (!v) throw new Error("missing workspace"); }
  }, storeUrl);

  await page.getByRole("button", { name: "文件", exact: true }).click();
  const panel = page.getByTestId("file-panel");
  await panel.getByRole("button", { name: ".MAIN", exact: true }).click();
  await panel.getByRole("button", { name: "plans", exact: true }).click();
  const plan = panel.getByRole("button", { name: "plan-248825707b4d324172618f22", exact: true });
  await expect(plan).toBeVisible();

  await panel.getByTestId("workspace-tree-more-button").click();
  const cleanup = panel.getByTestId("workspace-clear-plan-files-button");
  await cleanup.click();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.finishPlanCleanup(true));
  await expect(plan).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.deleteCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0].protectedTurnIds).toBeUndefined();

  await page.evaluate(async storeUrl => {
    const store = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    (window as any).__FILE_PANEL_TEST__.addPlanDocument();
    store.useAppStore.setState({
      isGenerating: true,
      currentTurnId: "turn-executing-plan",
      conversationTurns: [{
        id: "turn-executing-plan",
        userPrompt: "执行计划",
        status: "executing",
        planDocument: { kind: "plan", documentId: "plan-248825707b4d324172618f22" },
      }] as any,
    });
  }, storeUrl);
  await panel.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(plan).toBeVisible();
  await panel.getByTestId("workspace-tree-more-button").click();
  await panel.getByTestId("workspace-clear-plan-files-button").click();
  await page.evaluate(() => (window as any).__FILE_PANEL_TEST__.finishPlanCleanup(true));
  await expect(panel.getByTestId("workspace-clear-plan-files-notice")).toHaveText("当前有正在执行的计划任务，对应计划文件已跳过清理。");
});

test("diff, terminal, and file panel headers align with chat without horizontal rules across themes", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.waitForFunction(() => (window as any).__CODELY_E2E__?.initialized);
  const expectAlignedHeader = async (headerSelector: string, closeSelector: string) => {
    await expect(page.locator(headerSelector)).toHaveCSS("border-bottom-width", "0px");
    const metrics = await page.evaluate(({ headerSelector, closeSelector }) => {
      const bounds = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const center = (selector: string) => {
        const { top, height } = bounds(selector);
        return top + height / 2;
      };
      const panel = document.querySelector(headerSelector)!.closest("[data-workbench-panel]")!;
      return {
        divider: getComputedStyle(panel).borderLeftWidth,
        gap: panel.getBoundingClientRect().left - bounds('[data-workbench-panel="chat"]').right,
        edge: bounds(".main-conversation-header").bottom - bounds(headerSelector).bottom,
        close: center('button[aria-label="集成终端"] svg') - center(closeSelector),
      };
    }, { headerSelector, closeSelector });
    expect(metrics.divider).toBe("1px");
    expect(metrics.gap).toBeCloseTo(0, 0);
    expect(Math.abs(metrics.edge)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(metrics.close)).toBeLessThanOrEqual(0.5);
  };

  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    if (theme === "light") {
      await page.evaluate(async () => {
        const storeUrl = performance.getEntriesByType("resource")
          .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")
          .at(-1)?.name ?? "/src/store/useAppStore.ts";
        const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
        useAppStore.setState((state) => ({
          config: {
            ...state.config,
            lightTheme: {
              preset: "catppuccin",
              background: "#EAECF0",
              foreground: "#4C4F69",
              accent: "#8839EF",
            },
          },
        }));
      });
      await expect.poll(() =>
        page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--surface-0").trim().toUpperCase()),
      ).toBe("#EAECF0");
    }

    await expect(page.locator(".main-conversation-header")).toHaveCSS("border-bottom-width", "0px");

    await page.locator('button[aria-label="变更比对"]').click();
    await expect(page.getByTestId("diff-panel")).toBeVisible();
    await expectAlignedHeader('[data-testid="right-panel-header"]', '[data-testid="right-panel-close"] svg');
    await expect(page.getByTestId("diff-panel-title")).toHaveCSS("border-bottom-width", "1px");
    if (theme === "light") {
      await page.screenshot({ path: testInfo.outputPath("aligned-diff-catppuccin.png"), animations: "disabled", clip: { x: 860, y: 0, width: 640, height: 320 } });
    }

    // Terminal panel header alignment & removed filler text
    await page.locator('button[aria-label="集成终端"]').click();
    await expect(page.getByTestId("integrated-terminal")).toBeVisible();
    const terminalPanel = page.getByTestId("right-panel");
    await expect(terminalPanel).not.toContainText("这里会同步显示当前线程中的终端输出。");
    await expect(terminalPanel).not.toContainText("终端输出");
    await expectAlignedHeader('[data-testid="right-panel-header"]', '[data-testid="right-panel-close"] svg');
    if (theme === "light") {
      await page.screenshot({ path: testInfo.outputPath("aligned-terminal-catppuccin.png"), animations: "disabled", clip: { x: 860, y: 0, width: 640, height: 240 } });
    }
    await page.getByTestId("right-panel-close").click();

    // File panel (tree + viewer) header alignment & removed filler text
    await page.locator('button[aria-label="文件"]').click();
    const filePanel = page.getByTestId("file-panel");
    await expect(filePanel).toBeVisible();
    await expect(filePanel).not.toContainText("查看当前工作区文件。");
    await expectAlignedHeader('[data-testid="file-panel-header"]', '[data-testid="file-panel-header"] button[aria-label="关闭文件面板"] svg');

    await filePanel.getByRole("button", { name: "README.md", exact: true }).click();
    await expect(filePanel).toContainText("Initial workspace note.");
    await expectAlignedHeader('[data-testid="file-panel-header"]', '[data-testid="file-panel-header"] button[aria-label="关闭文件面板"] svg');
    await expect(filePanel.locator(".workbench-panel-subbar")).toHaveCSS("border-bottom-width", "1px");
    await filePanel.getByRole("button", { name: "返回", exact: true }).click();
    await filePanel.getByRole("button", { name: "关闭文件面板" }).click();
  }
});

test("file viewer opens large modal preview for code, markdown, and images across themes", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=diff-reload-summary");
  await page.locator('button[aria-label="文件"]').click();
  const png = "data:image/png;base64," + readFileSync("src-tauri/icons/128x128.png").toString("base64");
  await page.evaluate((imgData) => {
    (window as any).__FILE_PANEL_TEST__.addRootFile("guide.md", "# Overview\n\nIntro text.\n\n## Details\n\nMore details.");
    (window as any).__FILE_PANEL_TEST__.addRootFile("preview.ts", Array.from({ length: 300 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n"));
    (window as any).__FILE_PANEL_TEST__.addRootFile("logo.png", imgData);
  }, png);

  const panel = page.getByTestId("file-panel");

  // Markdown preview hides wrap button and opens modal with outline navigation
  await panel.getByRole("button", { name: "guide.md", exact: true }).click();
  await expect(panel.getByTestId("file-viewer-wrap-toggle")).toHaveCount(0);
  const expandBtn = panel.getByTestId("file-viewer-expand");
  await expandBtn.click();
  const dialog = page.getByTestId("file-reader-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("navigation", { name: "文档目录" }).getByRole("button")).toHaveText(["Overview", "Details"]);
  await dialog.getByTestId("file-reader-close").click();
  await expect(dialog).toHaveCount(0);
  await expect(expandBtn).toBeFocused();

  // Code file syncs wrap state and supports pagination inside modal
  await panel.getByRole("button", { name: "返回", exact: true }).click();
  await panel.getByRole("button", { name: "preview.ts", exact: true }).click();
  const wrapToggle = panel.getByTestId("file-viewer-wrap-toggle");
  await wrapToggle.click();
  await expect(wrapToggle).toHaveAttribute("aria-pressed", "true");
  await expandBtn.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "自动换行" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator("footer")).toContainText("第 1-240 行 / 共 300 行");
  await dialog.getByRole("button", { name: "加载下一段" }).click();
  await expect(dialog.locator("footer")).toContainText("第 1-300 行 / 共 300 行");
  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate(theme => (window as any).__CODELY_E2E__.setThemeMode(theme), mode);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    await dialog.screenshot({ path: testInfo.outputPath(`file-modal-code-${mode}.png`), animations: "disabled" });
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Image opens modal when clicking the preview image directly
  await panel.getByRole("button", { name: "返回", exact: true }).click();
  await panel.getByRole("button", { name: "logo.png", exact: true }).click();
  await panel.getByRole("button", { name: "点击大窗口查看图片" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: "logo.png" })).toBeVisible();
  await dialog.getByTestId("file-reader-close").click();
  await expect(dialog).toHaveCount(0);
});
