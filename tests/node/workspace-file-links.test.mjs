import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { findWorkspaceFileLinks, parseWorkspaceFileLink } = createTsModuleLoader()(
  "src/lib/chat/workspaceFileLinks.ts",
);
const workspace = "/projects/Breakout";

test("file references keep the precise workspace path and present a short filename", () => {
  assert.deepEqual(parseWorkspaceFileLink("Assets/Scripts/Breakout/PowerUp.cs", workspace), {
    path: "Assets/Scripts/Breakout/PowerUp.cs",
    label: "PowerUp.cs",
  });
  assert.deepEqual(parseWorkspaceFileLink("./Assets/Scenes/起始 场景.unity", workspace), {
    path: "Assets/Scenes/起始 场景.unity",
    label: "起始 场景.unity",
  });
  assert.deepEqual(parseWorkspaceFileLink("PowerUp.cs", workspace), {
    path: "PowerUp.cs",
    label: "PowerUp.cs",
  });
  assert.deepEqual(parseWorkspaceFileLink("Preview.gif", workspace), {
    path: "Preview.gif",
    label: "Preview.gif",
  });
});

test("scoped absolute paths, file URIs and local Markdown paths preserve line hints", () => {
  assert.deepEqual(parseWorkspaceFileLink("/projects/Breakout/src/main.ts:19:2", workspace), {
    path: "src/main.ts", label: "main.ts", line: 19, column: 2,
  });
  assert.deepEqual(parseWorkspaceFileLink("file://localhost/projects/Breakout/docs/Setup%20Guide.md#L6-L12", workspace, { href: true }), {
    path: "docs/Setup Guide.md", label: "Setup Guide.md", line: 6,
  });
  assert.deepEqual(parseWorkspaceFileLink("docs/Setup%20Guide.md#L18C3", workspace, { href: true }), {
    path: "docs/Setup Guide.md", label: "Setup Guide.md", line: 18, column: 3,
  });
  assert.deepEqual(parseWorkspaceFileLink("C:\\Projects\\Breakout\\Assets\\PowerUp.cs", "c:/projects/breakout"), {
    path: "Assets/PowerUp.cs", label: "PowerUp.cs",
  });
});

test("unscoped paths, traversal and ambiguous nonfile syntax stay plain", () => {
  for (const value of [
    "/projects/BreakoutSibling/src/app.ts",
    "/projects/Breakout",
    "../outside.ts",
    "/projects/Breakout/../outside.ts",
    "src/%2e%2e/%2e%2e/secret.ts",
    "https://example.com/src/app.ts",
    "//example.com/src/app.ts",
    "file://another-host/projects/Breakout/src/main.ts",
    "src/main.ts?query=yes",
    "src/main.ts#arbitrary-heading",
    "file:///projects/Breakout/src/%00main.ts",
    "Assets/",
    "UnityEngine.GameObject",
    "console.log",
    "process.env",
    "npm test src/main.ts",
    "git add src/main.ts",
  ]) {
    assert.equal(parseWorkspaceFileLink(value, workspace), null, value);
  }
  assert.equal(parseWorkspaceFileLink("/projects/Breakout", workspace, { href: true }), null);
  assert.equal(parseWorkspaceFileLink("src/%2e%2e/%2e%2e/secret.ts", workspace, { href: true }), null);
  assert.equal(parseWorkspaceFileLink("README.md", ""), null);
});

test("prose links preserve punctuation, positions, and external or code-like text", () => {
  const prose = "修改 Assets/Scripts/PowerUp.cs、src/测试.ts:42（用于校验）。也查看 README.md. 避开 https://example.com/main.ts、www.example.com/main.ts，response.json()、user@domain.ts 和 tool=src/hidden.ts";
  const links = findWorkspaceFileLinks(prose, workspace);
  assert.deepEqual(links.map(({ start, end, path, label, line }) => ({
    text: prose.slice(start, end), path, label, line,
  })), [
    { text: "Assets/Scripts/PowerUp.cs", path: "Assets/Scripts/PowerUp.cs", label: "PowerUp.cs", line: undefined },
    { text: "src/测试.ts:42", path: "src/测试.ts", label: "测试.ts", line: 42 },
    { text: "README.md", path: "README.md", label: "README.md", line: undefined },
  ]);
});

test("unspaced Chinese prose leaves actual Unicode filenames and directories intact", () => {
  const prose = "请检查src/generated.ts。请打开main.cs。游戏Assets/赛道.ts、金币Coin.cs、纯中文/地图.ts。";
  const links = findWorkspaceFileLinks(prose, workspace);
  assert.deepEqual(links.map(({ start, end, path }) => [prose.slice(start, end), path]), [
    ["src/generated.ts", "src/generated.ts"],
    ["main.cs", "main.cs"],
    ["游戏Assets/赛道.ts", "游戏Assets/赛道.ts"],
    ["金币Coin.cs", "金币Coin.cs"],
    ["纯中文/地图.ts", "纯中文/地图.ts"],
  ]);
  assert.equal(parseWorkspaceFileLink("请检查src/generated.ts", workspace)?.path, "请检查src/generated.ts");
});
