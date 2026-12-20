import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ];

      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  buildFallbackGitCommitMessage,
  generateGitCommitMessage,
  resolveGitCommitModelRequestConcurrency,
  sanitizeGitCommitSubject,
  sanitizeGitCommitMessage,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/gitCommitMessage.ts"));

const { buildLineDiff } = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/diff.ts"));

const baseStatus = {
  changedFiles: 2,
  insertions: 10,
  deletions: 2,
};

function buildLargeModifiedEntry(lineCount = 18_000) {
  return {
    path: "src/lib/gitCommitMessage.ts",
    status: "M",
    old: "",
    new: Array.from({ length: lineCount }, (_, index) => `const chunkMarker${index} = ${index}; // ${"x".repeat(18)}`).join("\n"),
    existed: true,
    fullFile: true,
  };
}

function commitModelResponse(content) {
  return { choices: [{ message: { content } }] };
}

const detailedCommitResponse = [
  "<commit_message>",
  "fix(git): bound commit summary model concurrency",
  "",
  "- Bound commit message generation requests by provider capacity",
  "- Preserve ordered Git summaries while covering large change sets",
  "</commit_message>",
].join("\n");

test("sanitizeGitCommitSubject extracts one clean subject and enforces length", () => {
  assert.equal(sanitizeGitCommitSubject("Commit message: Update sidebar git menu\n\nDetails"), "Update sidebar git menu");
  assert.equal(sanitizeGitCommitSubject("\"更新 Git 菜单\""), "更新 Git 菜单");
  assert.equal(sanitizeGitCommitSubject("x"), null);
  assert.equal(sanitizeGitCommitSubject("a".repeat(90))?.length, 72);
});

test("sanitizeGitCommitMessage preserves multiline structure and filters conversation/fences", () => {
  // Test XML-style <commit_message> tagging (fully enclosed)
  const xmlInput = `
Thinking:
1. Do this and that
<commit_message>
feat: add AI git generator

- Add generate button
- Use textarea instead of input
</commit_message>
Post-thinking notes.
  `.trim();
  const xmlExpected = "feat: add AI git generator\n\n- Add generate button\n- Use textarea instead of input";
  assert.equal(sanitizeGitCommitMessage(xmlInput), xmlExpected);

  // Test XML-style <commit_message> tagging (cut off / unclosed)
  const xmlCutoffInput = `
<commit_message>
feat: add AI git generator

- Add generate button
  `.trim();
  const xmlCutoffExpected = "feat: add AI git generator\n\n- Add generate button";
  assert.equal(sanitizeGitCommitMessage(xmlCutoffInput), xmlCutoffExpected);

  const input = `
\`\`\`git
feat: add AI git generator

- Add generate button
- Use textarea instead of input
\`\`\`
  `.trim();
  const expected = "feat: add AI git generator\n\n- Add generate button\n- Use textarea instead of input";
  assert.equal(sanitizeGitCommitMessage(input), expected);

  // Test with conversational prefix
  const conversationalInput = `
Here is your commit message:
"chore: update dependencies"
  `.trim();
  assert.equal(sanitizeGitCommitMessage(conversationalInput), "chore: update dependencies");

  // Test with thinking process block
  const thinkingInput = `
Here's a thinking process:
1. First, analyze the diff.
2. We see that Sidebar.tsx was modified.

feat: update sidebar UI

- Add AI generate button
  `.trim();
  assert.equal(sanitizeGitCommitMessage(thinkingInput), "feat: update sidebar UI\n\n- Add AI generate button");

  // Test with leading numbering and bold tags
  const numberedBoldInput = `
1. **feat(sidebar)**: support resizing of the git popup height and width

- Added resize listener to Sidebar
- Fixed layout clipping at bottom
  `.trim();
  assert.equal(
    sanitizeGitCommitMessage(numberedBoldInput),
    "feat(sidebar): support resizing of the git popup height and width\n\n- Added resize listener to Sidebar\n- Fixed layout clipping at bottom"
  );

  // Test numbered only
  assert.equal(
    sanitizeGitCommitMessage("1. fix: crash on launch"),
    "fix: crash on launch"
  );

  // Test bold only
  assert.equal(
    sanitizeGitCommitMessage("**style**: fix formatting"),
    "style: fix formatting"
  );

  // Test too short
  assert.equal(sanitizeGitCommitMessage("  "), null);
  assert.equal(
    sanitizeGitCommitMessage("feat: format output\n\n- Update `Sidebar.tsx` and **gitCommitMessage.ts**"),
    "feat: format output\n\n- Update Sidebar.tsx and gitCommitMessage.ts"
  );

  // Test inline <think> / <thinking> stripping and last <commit_message> extraction
  const thinkTagInput = [
    "<think>",
    "feat(fake): draft that should be ignored",
    "</think>",
    "<commit_message>",
    "fix(auth): prevent stale token reuse",
    "- Refresh expired OAuth credentials before retrying",
    "</commit_message>",
  ].join("\n");
  assert.equal(
    sanitizeGitCommitMessage(thinkTagInput),
    "fix(auth): prevent stale token reuse\n\n- Refresh expired OAuth credentials before retrying",
  );

  const thinkWithoutCommitTag = [
    "<thinking>Analyzing changed lines...</thinking>",
    "refactor(diff): split large files by unique anchors",
    "- Keep localized hunks compact for long source files",
  ].join("\n");
  assert.equal(
    sanitizeGitCommitMessage(thinkWithoutCommitTag),
    "refactor(diff): split large files by unique anchors\n\n- Keep localized hunks compact for long source files",
  );

  const repeatedTagInput = [
    "Drafting inside <commit_message>chore: ignore me</commit_message> then finalizing:",
    "<commit_message>",
    "fix(git): handle unstaged deletions accurately",
    "",
    "- Inspect both porcelain status columns before classifying files",
    "</commit_message>",
  ].join("\n");
  assert.equal(
    sanitizeGitCommitMessage(repeatedTagInput),
    "fix(git): handle unstaged deletions accurately\n\n- Inspect both porcelain status columns before classifying files",
  );
});

test("buildFallbackGitCommitMessage stays project-agnostic and truthful", () => {
  const zhMessage = buildFallbackGitCommitMessage([
    { path: "src/components/Sidebar.tsx", status: "M", old: "", new: "", existed: true, fullFile: true },
    { path: "src/lib/gitCommitMessage.ts", status: "M", old: "", new: "", existed: true, fullFile: true },
  ], "zh", baseStatus);
  assert.equal(zhMessage.split("\n")[0], "更新 Sidebar、gitCommitMessage");
  assert.match(zhMessage, /Sidebar/);
  assert.match(zhMessage, /gitCommitMessage/);
  assert.doesNotMatch(zhMessage, /更新 Git 提交体验|优化 Git 菜单|提交信息生成改为摘要式|覆盖 \d+ 个文件|`|新增\/调整|移除\/替换/);

  const addedMessage = buildFallbackGitCommitMessage(
    [{ path: "src/lib/gitDiff.ts", status: "A", old: "", new: "export const diff = true;", existed: false, fullFile: true }],
    "en",
    baseStatus,
  );
  assert.equal(addedMessage.split("\n")[0], "Add gitDiff");
  assert.match(addedMessage, /Add gitDiff/);
  assert.doesNotMatch(addedMessage, /export const|`|src\/lib\/gitDiff/);

  const deletedMessage = buildFallbackGitCommitMessage(
    [{ path: "src/old.ts", status: "D", old: "export const oldValue = true;", new: "", existed: true, fullFile: true }],
    "en",
    baseStatus,
  );
  assert.equal(deletedMessage.split("\n")[0], "Remove old");
  assert.match(deletedMessage, /Remove old/);
  assert.doesNotMatch(deletedMessage, /export const|removes\/replaces|`/);

  const untrackedMessage = buildFallbackGitCommitMessage(
    [{ path: "notes/todo.md", status: "U", old: "", new: "todo", existed: false, fullFile: true }],
    "zh",
    baseStatus,
  );
  assert.equal(untrackedMessage.split("\n")[0], "新增 todo");
  assert.match(untrackedMessage, /新增 todo 相关文件/);

  const mixedMessage = buildFallbackGitCommitMessage([
    { path: "docs/main-manual/overview.md", status: "M", old: "old manual", new: "new manual", existed: true, fullFile: true },
    { path: "docs/main-manual/assets/screenshots/main-workbench.png", status: "A", old: "", new: "", existed: false, fullFile: true, binary: true },
    { path: "src/components/Sidebar.tsx", status: "M", old: "old sidebar", new: "new sidebar", existed: true, fullFile: true },
    { path: "src/lib/gitCommitMessage.ts", status: "M", old: "old generator", new: "new generator", existed: true, fullFile: true },
    { path: "src/components/ThemeStyles.tsx", status: "M", old: "old theme", new: "new theme", existed: true, fullFile: true },
    { path: "tests/node/git-commit-message.test.mjs", status: "M", old: "old test", new: "new test", existed: true, fullFile: true },
  ], "zh", { changedFiles: 6, insertions: 120, deletions: 40 });
  assert.equal(mixedMessage.split("\n")[0], "更新 docs、Sidebar");
  assert.match(mixedMessage, /更新 docs/);
  assert.match(mixedMessage, /新增 main-workbench/);
  assert.doesNotMatch(mixedMessage, /精简 MAIN 手册内容并补充截图资源|更新 MAIN 手册与 Git 提交体验|覆盖 \d+ 个文件|行新增|行删除|`/);
});

test("generateGitCommitMessage prefers detailed model output and rejects thin output", async () => {
  const config = {
    activeProfile: "cloud",
    cloud: {
      protocol: "openai",
      apiFormat: "chat_completions",
      provider: "OpenAI",
      endpoint: "https://api.openai.test/v1",
      model: "commit-model",
      apiKey: "test",
      customHeaders: "",
      disableResponseStorage: true,
    },
  };
  const entries = [
    { path: "src/components/Sidebar.tsx", status: "M", old: "old", new: "new", existed: true, fullFile: true },
    { path: "src/lib/gitCommitMessage.ts", status: "M", old: "old", new: "new", existed: true, fullFile: true },
  ];
  let requestBody = null;

  const generated = await generateGitCommitMessage({
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: baseStatus,
    entries,
    requestJson: async (request) => {
      requestBody = request.body;
      return {
        choices: [{
          message: {
            content: [
              "<commit_message>",
              "feat(git): improve generated commit summaries",
              "",
              "- Improve Git menu commit input and post-commit state handling",
              "- Summarize generated commit messages with stronger quality checks",
              "</commit_message>",
            ].join("\n"),
          },
        }],
      };
    },
  });
  assert.deepEqual(generated, {
    message: [
      "feat(git): improve generated commit summaries",
      "",
      "- Improve Git menu commit input and post-commit state handling",
      "- Summarize generated commit messages with stronger quality checks",
    ].join("\n"),
    source: "model",
  });
  assert.match(JSON.stringify(requestBody), /Detailed diff of changes/);
  assert.match(JSON.stringify(requestBody), /File: src\/components\/Sidebar\.tsx/);

  const thinModel = await generateGitCommitMessage({
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: baseStatus,
    entries,
    requestJson: async () => ({ choices: [{ message: { content: "Commit message: Update sidebar git menu" } }] }),
  });
  assert.equal(thinModel.source, "fallback");
  assert.equal(thinModel.fallbackReason, "invalid_model_output");
  assert.equal(thinModel.message.split("\n")[0], "Update Sidebar and gitCommitMessage");
  assert.doesNotMatch(thinModel.message, /src\/|`|adds\/updates|removes\/replaces/);

  const fallback = await generateGitCommitMessage({
    config,
    language: "zh",
    workspace: "/tmp/repo",
    status: baseStatus,
    entries,
    requestJson: async () => { throw new Error("offline"); },
  });
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.fallbackReason, "offline");
  assert.equal(fallback.message.split("\n")[0], "更新 Sidebar、gitCommitMessage");
  assert.doesNotMatch(fallback.message, /更新 Git 提交体验|覆盖 \d+ 个文件|src\/|`|新增\/调整|移除\/替换/);
});

test("generateGitCommitMessage accepts concise Chinese output without English filenames", async () => {
  const entries = Array.from({ length: 5 }, (_, idx) => ({
    path: `src/feature/module${idx}.ts`,
    status: "M",
    old: `export const v = ${idx};`,
    new: `export const v = ${idx + 1};`,
    existed: true,
    fullFile: true,
  }));
  const generated = await generateGitCommitMessage({
    config: {
      activeProfile: "cloud",
      cloud: {
        protocol: "openai",
        apiFormat: "chat_completions",
        provider: "OpenAI",
        endpoint: "https://api.openai.test/v1",
        model: "commit-model",
        apiKey: "test",
      },
    },
    language: "zh",
    workspace: "/tmp/repo",
    status: { changedFiles: 5, insertions: 5, deletions: 5 },
    entries,
    requestJson: async () => commitModelResponse([
      "<commit_message>",
      "feat(settings): 统一侧栏弹层样式",
      "",
      "- 对齐系统设置的卡片与表单视觉",
      "- 优化提交摘要的中文输出校验",
      "</commit_message>",
    ].join("\n")),
  });

  assert.equal(generated.source, "model");
  assert.match(generated.message, /统一侧栏弹层样式/);
  assert.match(generated.message, /对齐系统设置的卡片与表单视觉/);
});

test("oMLX local requests disable thinking and ChatGPT OAuth Responses enables streaming", async () => {
  let omlxBody = null;
  const omlxResult = await generateGitCommitMessage({
    config: {
      activeProfile: "local",
      local: {
        provider: "OMLX",
        endpoint: "http://127.0.0.1:8000/v1",
        model: "Qwen3.6-35B-A3B-6bit",
        apiKey: "test",
      },
    },
    language: "zh",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 1, deletions: 1 },
    entries: [{ path: "src/app.ts", status: "M", old: "a", new: "b", existed: true, fullFile: true }],
    requestJson: async (request) => {
      omlxBody = request.body;
      return commitModelResponse("<commit_message>\nfix(app): 修正状态初始化\n\n- 更新默认状态赋值避免空值\n</commit_message>");
    },
  });
  assert.equal(omlxResult.source, "model");
  assert.equal(omlxBody.thinking_budget, 0);
  assert.deepEqual(omlxBody.chat_template_kwargs, { enable_thinking: false });
  assert.equal(omlxBody.max_tokens, 1200);

  let oauthBody = null;
  const oauthResult = await generateGitCommitMessage({
    config: {
      activeProfile: "cloud",
      cloudExperimentalLoginEnabled: true,
      cloud: {
        protocol: "openai",
        apiFormat: "responses",
        provider: "OpenAI",
        endpoint: "https://chatgpt.com/backend-api/codex",
        model: "gpt-5-codex",
        auth: { mode: "openai_chatgpt_oauth", tokenRef: "token-1" },
      },
    },
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 1, deletions: 1 },
    entries: [{ path: "src/app.ts", status: "M", old: "a", new: "b", existed: true, fullFile: true }],
    requestJson: async (request) => {
      oauthBody = request.body;
      return { output_text: "<commit_message>\nfix(app): correct initial state\n\n- Ensure default state value avoids nulls\n</commit_message>" };
    },
  });
  assert.equal(oauthResult.source, "model");
  assert.equal(oauthBody.stream, true);
  assert.equal(oauthBody.store, false);
  assert.equal(oauthBody.user_prompt_id, "main-commit-message");
});

test("buildLineDiff splits large files with distant localized edits and omits lockfile diffs", async () => {
  const lines = Array.from({ length: 4_000 }, (_, i) => `const line_${i} = ${i};`);
  const nextLines = [...lines];
  nextLines[9] = "const line_9 = 'changed_top';";
  nextLines[3_989] = "const line_3989 = 'changed_bottom';";
  const oldText = lines.join("\n");
  const newText = nextLines.join("\n");

  const diffLines = buildLineDiff(oldText, newText);
  const removed = diffLines.filter((line) => line.type === "removed").length;
  const added = diffLines.filter((line) => line.type === "added").length;
  assert.equal(removed, 2);
  assert.equal(added, 2);

  let requestCount = 0;
  let userPrompt = "";
  const generated = await generateGitCommitMessage({
    config: {
      activeProfile: "cloud",
      cloud: {
        protocol: "openai",
        apiFormat: "chat_completions",
        provider: "OpenAI",
        endpoint: "https://api.openai.test/v1",
        model: "commit-model",
        apiKey: "test",
      },
    },
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 2, insertions: 2, deletions: 2 },
    entries: [
      { path: "src/huge.ts", status: "M", old: oldText, new: newText, existed: true, fullFile: true },
      { path: "package-lock.json", status: "M", old: "{}", new: `{"big":"${"x".repeat(50_000)}"}`, existed: true, fullFile: true },
    ],
    requestJson: async (request) => {
      requestCount += 1;
      userPrompt = String(request.body.messages.at(-1)?.content || "");
      return commitModelResponse([
        "<commit_message>",
        "fix(huge): update boundary constants",
        "",
        "- Adjust top and bottom constants without altering surrounding logic",
        "</commit_message>",
      ].join("\n"));
    },
  });

  assert.equal(generated.source, "model");
  assert.equal(requestCount, 1);
  assert.match(userPrompt, /package-lock\.json \(lockfile\/generated, diff omitted\)/);
  assert.doesNotMatch(userPrompt, /### File: package-lock\.json/);
  assert.match(userPrompt, /changed_top/);
  assert.match(userPrompt, /changed_bottom/);
});

test("empty content with reasoning salvages commit tag or reports fallback reason, and missing config reports no_model_configured", async () => {
  const config = {
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Qwen3.6-35B-A3B-6bit",
    },
  };
  const entries = [{ path: "src/a.ts", status: "M", old: "a", new: "b", existed: true, fullFile: true }];

  const salvaged = await generateGitCommitMessage({
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 1, deletions: 1 },
    entries,
    requestJson: async () => ({
      choices: [{
        message: {
          content: "",
          reasoning_content: "Drafting...\n<commit_message>\nfix(a): adjust exported flag\n\n- Flip default value for flag in module a\n</commit_message>",
        },
      }],
    }),
  });
  assert.equal(salvaged.source, "model");
  assert.match(salvaged.message, /fix\(a\): adjust exported flag/);

  const exhausted = await generateGitCommitMessage({
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 1, deletions: 1 },
    entries,
    requestJson: async () => ({
      choices: [{ message: { content: "", reasoning_content: "still thinking forever..." } }],
    }),
  });
  assert.equal(exhausted.source, "fallback");
  assert.match(exhausted.fallbackReason || "", /reasoning tokens/);

  const unconfigured = await generateGitCommitMessage({
    config: { activeProfile: "cloud", cloud: { endpoint: "", model: "" } },
    language: "zh",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 1, deletions: 1 },
    entries,
  });
  assert.equal(unconfigured.source, "fallback");
  assert.equal(unconfigured.fallbackReason, "no_model_configured");
});

test("commit summary concurrency is provider-aware and supports bounded overrides", () => {
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "local",
    local: { provider: "OMLX" },
  }), 2);
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "local",
    local: { provider: "LM Studio" },
  }), 2);
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "local",
    local: { provider: "Ollama" },
  }), 1);
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "local",
    local: { provider: "OMLX", maxActiveRequests: 4 },
  }), 4);
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "cloud",
    cloud: {},
  }), 3);
  assert.equal(resolveGitCommitModelRequestConcurrency({
    activeProfile: "cloud",
    cloud: { maxActiveRequests: 99 },
  }), 6);
});

test("large local diffs cap model requests and preserve representative summary order", async () => {
  const config = {
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Qwen3.6-35B-A3B-6bit",
      apiKey: "test",
    },
  };
  let chunkSequence = 0;
  let requestCount = 0;
  let finalCombinedSummary = "";
  const generated = await generateGitCommitMessage({
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 18_000, deletions: 0 },
    entries: [buildLargeModifiedEntry()],
    requestJson: async (request) => {
      requestCount += 1;
      const messages = request.body.messages || [];
      const system = String(messages[0]?.content || "");
      if (/Summarize the concrete code, behavior, or UI changes in this git diff chunk/i.test(system)) {
        const sequence = chunkSequence++;
        await new Promise((resolve) => setTimeout(resolve, (4 - sequence) * 3));
        return commitModelResponse(`ordered-summary-${sequence}`);
      }
      finalCombinedSummary = String(messages.at(-1)?.content || "");
      return commitModelResponse(detailedCommitResponse);
    },
  });

  assert.equal(generated.source, "model");
  assert.ok(requestCount <= 5, `expected at most four chunk summaries plus one final call, got ${requestCount}`);
  assert.equal(chunkSequence, 4);
  assert.ok(finalCombinedSummary.indexOf("ordered-summary-0") < finalCombinedSummary.indexOf("ordered-summary-1"));
  assert.ok(finalCombinedSummary.indexOf("ordered-summary-1") < finalCombinedSummary.indexOf("ordered-summary-2"));
  assert.match(finalCombinedSummary, /Changed files:/);
  assert.match(finalCombinedSummary, /additional diff chunks were not sent as individual model requests/);
  assert.doesNotMatch(finalCombinedSummary, /Local aggregation coverage|更新 |调整 /);
});

test("concurrent local commit generations share one provider capacity pool", async () => {
  const config = {
    activeProfile: "local",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "Qwen3.6-35B-A3B-6bit",
      apiKey: "test",
    },
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const requestJson = async (request) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 8));
    inFlight -= 1;
    const messages = request.body.messages || [];
    const system = String(messages[0]?.content || "");
    return /Summarize the concrete code, behavior, or UI changes in this git diff chunk/i.test(system)
      ? commitModelResponse("bounded local summary")
      : commitModelResponse(detailedCommitResponse);
  };
  const params = {
    config,
    language: "en",
    workspace: "/tmp/repo",
    status: { changedFiles: 1, insertions: 18_000, deletions: 0 },
    entries: [buildLargeModifiedEntry()],
    requestJson,
  };

  await Promise.all([
    generateGitCommitMessage(params),
    generateGitCommitMessage(params),
  ]);
  assert.equal(maxInFlight, 2);
});
