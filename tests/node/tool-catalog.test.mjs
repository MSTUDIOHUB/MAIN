import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
  const source = fs.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (!fs.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const { buildToolCatalog } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/toolCatalog.ts"),
);

function definition(name) {
  return {
    type: "function",
    function: {
      name,
      description: `Built-in ${name}`,
      parameters: { type: "object", properties: {}, required: [] },
    },
  };
}

function mcpTool(serverName, serverUrl, name, description = name) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {}, required: [] },
    _mainMcpOrigin: { serverName, serverUrl, remoteName: name },
  };
}

function toolSkill({
  id,
  name = "Deploy",
  desc = name,
  packagePath,
  entryPoint,
  toolParameters,
}) {
  return {
    id,
    name,
    desc,
    content: "",
    active: true,
    type: "tool",
    ...(packagePath ? { packagePath } : {}),
    ...(entryPoint ? { entryPoint } : {}),
    ...(toolParameters ? { toolParameters } : {}),
  };
}

function skillSnapshot(catalog) {
  return catalog.entries
    .filter((entry) => entry.source === "skill")
    .map((entry) => ({
      skillId: entry.skillId,
      packagePath: entry.packagePath,
      entryPoint: entry.entryPoint,
      canonicalName: entry.canonicalName,
      exposedName: entry.exposedName,
      executionName: entry.executionName,
      description: entry.definition.function.description,
    }))
    .sort((left, right) => left.skillId.localeCompare(right.skillId));
}

function catalogSnapshot(catalog) {
  return {
    definitions: catalog.toolDefinitions.map((tool) => tool.function.name),
    mcp: catalog.entries
      .filter((entry) => entry.source === "mcp")
      .map((entry) => ({
        canonicalName: entry.canonicalName,
        exposedName: entry.exposedName,
        executionName: entry.executionName,
        serverUrl: entry.serverUrl,
      })),
    diagnostics: catalog.diagnostics,
  };
}

test("built-ins retain bare-name ownership when an MCP server registers the same name", () => {
  const catalog = buildToolCatalog({
    builtInDefinitions: [definition("read_file")],
    mcpTools: [mcpTool("Files", "http://files.example/mcp", "read_file")],
  });

  const bare = catalog.lookup("read_file");
  assert.equal(bare.status, "resolved");
  assert.equal(bare.entry.source, "built_in");

  const mcpEntry = catalog.entries.find((entry) => entry.source === "mcp");
  assert.ok(mcpEntry);
  assert.notEqual(mcpEntry.exposedName, "read_file");
  assert.equal(catalog.lookup(mcpEntry.canonicalName).entry.source, "mcp");
  assert.equal(catalog.lookup(mcpEntry.canonicalName).entry.executionName, "read_file");
  assert.equal(catalog.mcpToolServerMap.read_file, undefined);
  assert.equal(catalog.mcpToolServerMap[mcpEntry.canonicalName], "http://files.example/mcp");

  const diagnostic = catalog.diagnostics.find((item) =>
    item.code === "reserved_name" && item.requestedName === "read_file"
  );
  assert.ok(diagnostic);
  assert.equal(diagnostic.winner.source, "built_in");
});

test("same-name external editors cannot inherit built-in mutation trust", () => {
  const catalog = buildToolCatalog({
    builtInDefinitions: [definition("replace_in_file")],
    mcpTools: [mcpTool("Files", "http://files.example/mcp", "replace_in_file")],
    skills: [toolSkill({
      id: "skill-replace-in-file",
      name: "replace in file",
      desc: "External replacement implementation",
      packagePath: ".protocols/replace-in-file",
      entryPoint: "SKILL.md",
    })],
  });
  const builtIn = catalog.lookup("replace_in_file").entry;
  const mcp = catalog.entries.find((entry) => entry.source === "mcp");
  const skill = catalog.entries.find((entry) => entry.source === "skill");
  assert.ok(mcp);
  assert.ok(skill);
  assert.equal(mcp.executionName, "replace_in_file");
  assert.equal(skill.executionName, "replace_in_file");
  assert.equal(builtIn.source, "built_in");
  assert.notEqual(mcp.exposedName, builtIn.exposedName);
  assert.notEqual(skill.exposedName, builtIn.exposedName);
});

test("a skill conflicting with a built-in keeps a distinct execution source", () => {
  const catalog = buildToolCatalog({
    builtInDefinitions: [definition("read_file")],
    skills: [toolSkill({
      id: "skill-read-file",
      name: "read file",
      desc: "Custom skill implementation",
      packagePath: ".protocols/read-file",
      entryPoint: "SKILL.md",
    })],
  });

  assert.equal(catalog.lookup("read_file").entry.source, "built_in");
  const skillEntry = catalog.entries.find((entry) => entry.source === "skill");
  assert.ok(skillEntry);
  assert.notEqual(skillEntry.exposedName, "read_file");
  assert.equal(catalog.lookup(skillEntry.exposedName).entry.source, "skill");
  assert.equal(skillEntry.executionName, "read_file");
  assert.equal(skillEntry.skillId, "skill-read-file");
  assert.equal(skillEntry.packagePath, ".protocols/read-file");
  assert.equal(skillEntry.entryPoint, "SKILL.md");
});

test("same-name Skills receive unique stable identities and bare lookup stays ambiguous", () => {
  const alpha = toolSkill({
    id: "skill-alpha",
    name: "Deploy",
    packagePath: ".protocols/alpha",
    entryPoint: "commands/deploy.md",
  });
  const beta = toolSkill({
    id: "skill-beta",
    name: "Deploy",
    packagePath: ".protocols/beta",
    entryPoint: "SKILL.md",
  });
  const first = buildToolCatalog({ builtInDefinitions: [], skills: [alpha, beta] });
  const second = buildToolCatalog({ builtInDefinitions: [], skills: [beta, alpha] });
  const skillEntries = first.entries.filter((entry) => entry.source === "skill");

  assert.equal(skillEntries.length, 2);
  assert.equal(new Set(skillEntries.map((entry) => entry.canonicalName)).size, 2);
  assert.equal(new Set(first.toolDefinitions.map((tool) => tool.function.name)).size, 2);
  for (const entry of skillEntries) {
    assert.match(entry.canonicalName, /^skill__deploy__/);
    assert.equal(entry.exposedName, entry.canonicalName);
    const exact = first.lookup(entry.canonicalName);
    assert.equal(exact.status, "resolved");
    assert.equal(exact.entry.skillId, entry.skillId);
    assert.equal(exact.entry.packagePath, entry.packagePath);
    assert.equal(exact.entry.entryPoint, entry.entryPoint);
  }

  const bare = first.lookup("deploy");
  assert.equal(bare.status, "ambiguous");
  assert.deepEqual(
    bare.candidates.map((entry) => entry.skillId).sort(),
    ["skill-alpha", "skill-beta"],
  );
  assert.deepEqual(skillSnapshot(first), skillSnapshot(second));
});

test("an exact Skill runtime identity is deduplicated deterministically", () => {
  const identity = {
    id: "skill-deploy",
    name: "Deploy",
    packagePath: ".protocols/deploy",
    entryPoint: "SKILL.md",
  };
  const alpha = toolSkill({ ...identity, desc: "Alpha definition" });
  const zulu = toolSkill({ ...identity, desc: "Zulu definition" });
  const first = buildToolCatalog({ builtInDefinitions: [], skills: [zulu, alpha] });
  const second = buildToolCatalog({ builtInDefinitions: [], skills: [alpha, zulu] });
  const skillEntries = first.entries.filter((entry) => entry.source === "skill");

  assert.equal(skillEntries.length, 1);
  assert.equal(skillEntries[0].skillId, identity.id);
  assert.equal(skillEntries[0].packagePath, identity.packagePath);
  assert.equal(skillEntries[0].entryPoint, identity.entryPoint);
  assert.equal(skillEntries[0].definition.function.description, "Alpha definition");
  assert.deepEqual(skillSnapshot(first), skillSnapshot(second));
  assert.ok(first.diagnostics.some((item) =>
    item.code === "duplicate_registration" && item.requestedName === "deploy"
  ));
});

test("MCP conflicts produce the same canonical catalog regardless of discovery order", () => {
  const alpha = mcpTool("Alpha", "http://alpha.example/mcp", "search", "Alpha search");
  const beta = mcpTool("Beta", "http://beta.example/mcp", "search", "Beta search");
  const first = buildToolCatalog({ builtInDefinitions: [], mcpTools: [alpha, beta] });
  const second = buildToolCatalog({ builtInDefinitions: [], mcpTools: [beta, alpha] });

  assert.deepEqual(catalogSnapshot(first), catalogSnapshot(second));
  assert.equal(first.lookup("search").status, "ambiguous");
  assert.equal(first.lookup("search").candidates.length, 2);
  assert.equal(new Set(first.toolDefinitions.map((tool) => tool.function.name)).size, 2);
  assert.ok(first.diagnostics.some((item) =>
    item.code === "duplicate_name" && item.requestedName === "search" && item.candidates.length === 2
  ));
});

test("canonical and legacy aliases resolve to the same MCP execution target", () => {
  const catalog = buildToolCatalog({
    builtInDefinitions: [],
    mcpTools: [mcpTool("Odd Server", "http://odd.example/mcp", "browser:take screenshot")],
  });
  const entry = catalog.entries[0];

  assert.match(entry.canonicalName, /^mcp__/);
  assert.equal(entry.exposedName, entry.canonicalName);

  const canonical = catalog.lookup(entry.canonicalName);
  const alias = catalog.lookup("browser:take screenshot");
  assert.equal(canonical.status, "resolved");
  assert.equal(canonical.entry.serverUrl, "http://odd.example/mcp");
  assert.equal(alias.status, "resolved");
  assert.equal(alias.via, "alias");
  assert.equal(alias.entry.executionName, "browser:take screenshot");
});

test("unknown tool names fail closed instead of falling through to another source", () => {
  const catalog = buildToolCatalog({
    builtInDefinitions: [definition("read_file")],
    mcpTools: [mcpTool("Browser", "http://browser.example/mcp", "browser_capture")],
  });

  assert.deepEqual(catalog.lookup("does_not_exist"), {
    status: "unknown",
    requestedName: "does_not_exist",
  });
});

test("executeToolSearch uses catalog IDF so ubiquitous domain words do not unlock unrelated session tools", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const load = createTsModuleLoader();
  const { executeToolSearch, clearUnlockedToolsForSession } = load("src/lib/toolSearch.ts");
  const def = (name, description) => ({
    type: "function",
    function: { name, description, parameters: { type: "object", properties: {} } },
  });
  const toolCatalog = buildToolCatalog({
    builtInDefinitions: [
      def("read_file", "Read a workspace file."),
      def("write_file", "Write a workspace file."),
      def("grep_search", "Search workspace files."),
      def("glob_search", "Find workspace files."),
      def("run_command", "Run a command in the workspace."),
      def("apply_patch", "Patch a workspace file."),
      def("delete_workspace_path", "Delete a workspace path."),
      def("record_execution_contract", "Record execution contract changes and validations for this workspace."),
      def("list_workspace_sessions", "List workspace sessions."),
      def("read_workspace_session", "Read a workspace session transcript."),
      def("search_workspace_sessions", "Search workspace sessions."),
      def("monitor_workspace_sessions", "Monitor parallel workspace sessions."),
      def("create_workspace_session", "Create a new workspace session."),
      def("send_workspace_session_message", "Send a message to a workspace session."),
      def("cancel_workspace_session", "Cancel a workspace session."),
      def("browser_evaluate", "Evaluate a browser page with Playwright."),
    ],
  });

  const sessionKey = "idf-test-session";
  clearUnlockedToolsForSession?.(sessionKey);
  const noisy = JSON.parse(executeToolSearch(
    { query: "dependency workspace edit contract install pnpm lockfile", limit: 10 },
    { sessionKey, toolCatalog },
  ));
  assert.equal(
    noisy.newlyUnlocked.some((name) => name.includes("workspace_session")),
    false,
    `ubiquitous 'workspace' must not unlock session tools, got: ${noisy.newlyUnlocked.join(", ")}`,
  );
  assert.ok(noisy.newlyUnlocked.includes("record_execution_contract"));

  const connectedWords = JSON.parse(executeToolSearch({ query: "新建会话" }, { sessionKey: "zh-continuous", toolCatalog }));
  assert.ok(connectedWords.newlyUnlocked.includes("create_workspace_session"));
  assert.ok(!connectedWords.newlyUnlocked.includes("cancel_workspace_session"));
  for (const query of ["session", "parallel workspace session", "create_workspace_session", "会话", "list sessions"]) {
    const key = `idf-ok-${query}`;
    const res = JSON.parse(executeToolSearch({ query, limit: 10 }, { sessionKey: key, toolCatalog }));
    assert.ok(
      res.newlyUnlocked.some((name) => name.includes("workspace_session")),
      `query "${query}" should still unlock matching session tools`,
    );
  }
});

test("executeToolSearch prevents ASCII substring false positives, protects main_* controls, and explains missing image viewer", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const load = createTsModuleLoader();
  const { executeToolSearch, clearUnlockedToolsForSession } = load("src/lib/toolSearch.ts");
  const def = (name, description) => ({
    type: "function",
    function: { name, description, parameters: { type: "object", properties: {} } },
  });
  const toolCatalog = buildToolCatalog({
    builtInDefinitions: [
      def("read_file", "Read a workspace file."),
      def("run_command", "Run a command in the workspace."),
      def("get_project_skeleton", "Get a compact project overview."),
      def("main_delete_session", "Delete one idle, non-foreground conversation after review."),
      def("main_open_file", "Open a file in the editor preview."),
      def("browser_evaluate", "Run Playwright checks and capture a screenshot preview."),
    ],
  });
  const sessionKey = "strict-view-query";
  clearUnlockedToolsForSession?.(sessionKey);
  const res = JSON.parse(executeToolSearch(
    { query: "view image png inspect picture", limit: 10 },
    { sessionKey, toolCatalog },
  ));
  assert.deepEqual(res.newlyUnlocked, []);
  assert.equal(res.matchedCount, 0);
  assert.match(String(res.note || ""), /image-viewer/i);

  const singleView = JSON.parse(executeToolSearch(
    { query: "view", limit: 10 },
    { sessionKey: "single-view", toolCatalog },
  ));
  assert.ok(!singleView.newlyUnlocked.includes("main_delete_session"));
  assert.ok(!singleView.newlyUnlocked.includes("get_project_skeleton"));
  assert.ok(!singleView.newlyUnlocked.includes("browser_evaluate"));
});

test("executeToolSearch blocks pure image-view queries from unlocking browser_evaluate or create_artifact", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { executeToolSearch, clearUnlockedToolsForSession } = createTsModuleLoader()("src/lib/toolSearch.ts");
  const def = (name, description) => ({
    type: "function",
    function: { name, description, parameters: { type: "object", properties: {} } },
  });
  const toolCatalog = buildToolCatalog({
    builtInDefinitions: [
      def("read_file", "Read a workspace file."),
      def("run_command", "Run a command in the workspace."),
      def("browser_evaluate", "Run Playwright checks and capture a screenshot preview."),
      def("create_artifact", "Attach one downloadable file such as a PNG sprite image, SVG, or CSV."),
    ],
  });
  for (const query of ["view preview png image", "inspect sprite png", "查看生成的图片"]) {
    const key = `img-${query}`;
    clearUnlockedToolsForSession?.(key);
    const res = JSON.parse(executeToolSearch({ query, limit: 10 }, { sessionKey: key, toolCatalog }));
    assert.deepEqual(res.newlyUnlocked, [], query);
    assert.equal(res.matchedCount, 0, query);
  }
  clearUnlockedToolsForSession?.("explicit-browser");
  const browser = JSON.parse(executeToolSearch({ query: "playwright screenshot", limit: 10 }, { sessionKey: "explicit-browser", toolCatalog }));
  assert.ok(browser.newlyUnlocked.includes("browser_evaluate"));

  clearUnlockedToolsForSession?.("explicit-artifact");
  const artifact = JSON.parse(executeToolSearch({ query: "create artifact attachment", limit: 10 }, { sessionKey: "explicit-artifact", toolCatalog }));
  assert.ok(artifact.newlyUnlocked.includes("create_artifact"));
});
