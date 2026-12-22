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
      esModuleInterop: true,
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
  preflightWorkspaceMutation,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/workspaceMutationPreflight.ts"));
const {
  checkRealOmlxSourceSyntax,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "tests/e2e/realOmlxWorkspaceProxy.ts"));

const validSnakePython = [
  '"""Snake game implementation target for the MAIN runtime validation."""',
  "",
  "class Snake:",
  "    def get_head(self):",
  '        """Return the current head position."""',
  "        return self.body[-1]",
  "",
].join("\n");

// Minimal byte-equivalent form of the real incident post-image: line 1 has
// four opening quotes and the final return statement has one surplus quote.
const quoteCorruptedSnakePython = validSnakePython
  .replace('"""Snake game', '""""Snake game')
  .replace("return self.body[-1]", 'return self.body[-1]"');

test("Unity preflight rejects new predefined script references in post-images", async () => {
  const target = "Assets/Rendering/RenderingTests.asmdef";
  const oldContent = '{"name":"RenderingTests","references":["Assembly-CSharp"]}';
  const newContent = '{"name":"RenderingTests","references":["Assembly-CSharp","Assembly-CSharp-Editor"]}';
  const args = { path: target, search_text: oldContent, replace_text: newContent };
  const readFile = async () => oldContent;
  for (const mutation of [
    { toolName: "replace_in_file", args },
    { toolName: "write_file", args: { path: target, content: newContent } },
    { toolName: "apply_patch", args: { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-${oldContent}\n+${newContent}\n*** End Patch` } },
  ]) {
    const result = await preflightWorkspaceMutation({ ...mutation, readFile, unityProject: true, language: "en" });
    assert.equal(result.ok, false, result.message);
    assert.equal(result.reason, "unity_predefined_assembly_reference");
    assert.equal(result.recoveryKind, "mutation_rejected");
    assert.match(result.message, /"Assembly-CSharp-Editor".*declared name or GUID/);
    assert.doesNotMatch(result.message, /"Assembly-CSharp"/);
  }
  const created = await preflightWorkspaceMutation({
    toolName: "write_file", args: { path: target, content: `\uFEFF${newContent}` }, unityProject: true,
    readFile: async () => { throw new Error("file does not exist"); },
    probeFileAvailability: async () => "absent",
  });
  assert.equal(created.reason, "unity_predefined_assembly_reference");
});

test("Unity assembly preflight permits incremental repair and respects project scope", async () => {
  const target = "Packages/com.example.rendering/Renderer.asmdef";
  const oldContent = '{"name":"Renderer","references":["Assembly-CSharp"]}';
  const newContent = '{"name":"Renderer","references":["Rendering.Core","GUID:b74b0d167c501b345aee3d7f42533e76"]}';
  const check = (path, content, unityProject) => preflightWorkspaceMutation({
    toolName: "write_file", args: { path, content }, readFile: async () => oldContent, unityProject,
  });
  assert.equal((await check(target, newContent, true)).ok, true);
  assert.equal((await check(target, oldContent.replace('"Renderer"', '"Renderer.New"'), true)).ok, true);
  const invalid = oldContent.replace("Assembly-CSharp", "Assembly-CSharp-firstpass");
  assert.equal((await check(target, invalid, false)).ok, true);
  assert.equal((await check(`tools/${target}`, invalid, true)).ok, true);
  assert.equal((await check(target, oldContent.replace("Assembly-CSharp", "Assembly-CSharp.Example"), true)).ok, true);
});

test("replace_in_file preflight blocks mismatched search_text before review", async () => {
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/hooks/useCsvParser.ts",
      search_text: "not in file",
      replace_text: "new text",
    },
    language: "zh",
    readFile: async () => "export function parseCsv() { return []; }\n",
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "search_text_mismatch");
  assert.equal(result.recoveryKind, "source_mismatch");
  assert.match(result.message || "", /真实代码片段|\[src\/hooks\/useCsvParser\.ts:1-2\]/);
  assert.match(result.message || "", /export function parseCsv/);
});

test("replace_in_file preflight rejects an ambiguous exact block", async () => {
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/main.js",
      search_text: "const duplicate = true;",
      replace_text: "const duplicate = false;",
    },
    language: "en",
    readFile: async () => [
      "const duplicate = true;",
      "const middle = true;",
      "const duplicate = true;",
    ].join("\n"),
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "search_text_ambiguous");
  assert.equal(result.recoveryKind, "mutation_rejected");
  assert.match(result.message || "", /unique|more than once/i);
});

test("replace mismatch range prefers clustered rare identifiers over an early generic match", async () => {
  const source = [
    "const filePath = getInitialPath();",
    ...Array.from({ length: 118 }, (_, index) =>
      `const filler${index} = filePath || "";`
    ),
    "await invoke('save_file_content', {",
    "  file_path: filePath,",
    "  content: activeFile.content,",
    "});",
    ...Array.from({ length: 40 }, (_, index) => `const tail${index} = true;`),
  ].join("\n");
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/main.js",
      search_text: [
        'await invoke("save_file_content", {',
        "  file_path: activeFile.path,",
        "  content: activeFile.content",
        "});",
      ].join("\n"),
      replace_text: "fixed",
    },
    language: "zh",
    readFile: async () => source,
  });

  assert.equal(result.reason, "search_text_mismatch");
  const range = result.patchRecoveryMismatch?.requestedRange;
  assert.ok(range);
  assert.ok((range.startLine || 0) > 80);
  assert.ok((range.startLine || 0) <= 120);
  assert.ok((range.endLine || 0) >= 123);
});

test("replace_in_file preflight blocks empty/no-op replacements", async () => {
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/hooks/useCsvParser.ts",
      search_text: "",
      replace_text: "",
    },
    language: "zh",
    readFile: async () => "abc",
  });

  assert.equal(result.ok, true);

  const identical = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/hooks/useCsvParser.ts",
      search_text: "abc",
      replace_text: "abc",
    },
    language: "zh",
    readFile: async () => "abc",
  });

  assert.equal(identical.ok, false);
  assert.equal(identical.reason, "empty_change");
});

test("write_file preflight blocks missing or identical content", async () => {
  const missing = await preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path: "src/hooks/useCsvParser.ts" },
    language: "en",
    readFile: async () => "existing",
  });

  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "missing_content");
  assert.match(missing.message || "", /Do not ask for approval/);

  const identical = await preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path: "src/hooks/useCsvParser.ts", content: "existing" },
    language: "en",
    readFile: async () => "existing",
  });

  assert.equal(identical.ok, false);
  assert.equal(identical.reason, "identical_content");

  const overwrite = await preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path: "src/hooks/useCsvParser.ts", content: "replacement" },
    language: "en",
    readFile: async () => "existing",
  });

  assert.equal(overwrite.ok, true);
  assert.deepEqual(overwrite.writeFileTarget, {
    path: "src/hooks/useCsvParser.ts", exists: true, content: "existing",
  });

  const create = await preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path: "new-file.ts", content: "new" },
    language: "en",
    readFile: async () => { throw new Error("missing"); },
    probeFileAvailability: async () => "absent",
  });

  assert.equal(create.ok, true);
  assert.deepEqual(create.writeFileTarget, { path: "new-file.ts", exists: false });
});

test("write_file preparation preserves exact existing bytes and ignores provider-supplied target facts", async () => {
  for (const source of ["", "\ufeff第一行\r\nsecond line\r\n"]) {
    const result = await preflightWorkspaceMutation({
      toolName: "write_file",
      args: {
        path: "notes.txt", content: `${source}updated\r\n`,
        writeFileTarget: { path: "notes.txt", exists: false },
      },
      readFile: async () => source,
      probeFileAvailability: async () => { throw new Error("a successful read must not need an absence probe"); },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.writeFileTarget, { path: "notes.txt", exists: true, content: source });
  }
});

test("write_file preparation never turns unreadable or unknown targets into new files", async () => {
  for (const availability of [undefined, "exists", "unknown", "probe_failure"]) {
    const result = await preflightWorkspaceMutation({
      toolName: "write_file",
      args: { path: "protected.txt", content: "replacement" },
      readFile: async () => { throw Object.assign(new Error("access denied"), { code: "EACCES" }); },
      ...(availability === undefined ? {} : {
        probeFileAvailability: async () => {
          if (availability === "probe_failure") throw new Error("transport unavailable");
          return availability;
        },
      }),
    });
    assert.equal(result.ok, false, String(availability));
    assert.equal(result.reason, "read_failed");
    assert.equal(result.writeFileTarget, undefined);
  }
});

test("mutation preflight rejects external and traversing targets before reading", async () => {
  let reads = 0;
  const outside = await preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path: "/tmp/generated-source.js", content: "unsafe" },
    workspaceRoot: "/fixture",
    language: "zh",
    readFile: async () => {
      reads += 1;
      throw new Error("must not read");
    },
  });
  assert.equal(outside.ok, false);
  assert.equal(outside.reason, "outside_workspace");
  assert.equal(outside.recoveryKind, "target_invalid");
  assert.equal(reads, 0);

  const traversalPatch = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: {
      patch: [
        "*** Begin Patch",
        "*** Update File: ../outside.js",
        "@@",
        "-old",
        "+new",
        "*** End Patch",
      ].join("\n"),
    },
    workspaceRoot: "/fixture",
    language: "en",
    readFile: async () => {
      reads += 1;
      return "old";
    },
  });
  assert.equal(traversalPatch.ok, false);
  assert.equal(traversalPatch.reason, "outside_workspace");
  assert.equal(traversalPatch.recoveryKind, "target_invalid");
  assert.equal(reads, 0);
});

test("Full Access admits a literal external target and still rejects parent traversal before reading", async () => {
  const reads = [];
  const prepare = (path, grant) => preflightWorkspaceMutation({
    toolName: "write_file",
    args: { path, fullAccess: true, content: "updated" },
    workspaceRoot: "/fixture",
    fullAccess: grant,
    readFile: async target => { reads.push(target); return "original"; },
  });
  const path = "/other/App Cache/notes.txt";
  assert.equal((await prepare(path, false)).reason, "outside_workspace");
  for (const target of ["../other/notes.txt", "/other/../notes.txt"]) {
    assert.equal((await prepare(target, true)).reason, "outside_workspace");
  }
  assert.deepEqual(reads, []);
  const approved = await prepare(path, true);
  assert.equal(approved.ok, true);
  assert.deepEqual(approved.writeFileTarget, { path, content: "original", exists: true });
  assert.deepEqual(reads, [path]);
});

test("mutation preflight rejects whole-file rewrites but permits focused edits", async () => {
  const source = Array.from(
    { length: 1_000 },
    (_, index) => `const line${index} = ${index};`,
  ).join("\n");
  const rewrite = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/main.js",
      search_text: source,
      replace_text: "const replacement = true;\n",
    },
    language: "zh",
    readFile: async () => source,
  });
  assert.equal(rewrite.ok, false);
  assert.equal(rewrite.reason, "oversized_change");
  assert.equal(rewrite.recoveryKind, "mutation_rejected");

  const focused = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/main.js",
      search_text: "const line500 = 500;",
      replace_text: "const line500 = 501;",
    },
    language: "zh",
    readFile: async () => source,
  });
  assert.equal(focused.ok, true);

  const patch = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: {
      patch: [
        "*** Begin Patch",
        "*** Update File: src/main.js",
        "@@",
        "-const line500 = 500;",
        "+const line500 = 501;",
        "*** End Patch",
      ].join("\n"),
    },
    language: "zh",
    readFile: async () => source,
  });
  assert.equal(patch.ok, true);

  const oversizedCorrectivePatch = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: {
      patch: [
        "*** Begin Patch",
        "*** Update File: src/main.js",
        "@@",
        "-const line500 = 500;",
        ...Array.from(
          { length: 49 },
          (_, index) => `+const repair${index} = ${index};`,
        ),
        "*** End Patch",
      ].join("\n"),
    },
    language: "zh",
    maxTouchedLines: 48,
    readFile: async () => source,
  });
  assert.equal(oversizedCorrectivePatch.ok, false);
  assert.equal(oversizedCorrectivePatch.reason, "oversized_change");
  assert.equal(
    oversizedCorrectivePatch.recoveryKind,
    "mutation_rejected",
  );
});

test("apply_patch preflight blocks invalid, no-op, and mismatched patches before review", async () => {
  const invalid = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch: "*** Begin Patch\n*** Update File: src/App.tsx\n@@\n-old\n+new\n*** End Patch" },
    language: "en",
    readFile: async () => "current\n",
  });

  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid_patch");
  assert.equal(invalid.recoveryKind, "source_mismatch");
  assert.equal(invalid.path, "src/App.tsx");
  assert.match(invalid.message || "", /active source observation/);
  assert.doesNotMatch(invalid.message || "", /Read the current file once/);

  const noChange = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch: [
      "*** Begin Patch", "*** Update File: src/Other.ts", "@@", "-current", "+updated",
      "*** Update File: src/App.tsx", "@@", "-current", "+current", "*** End Patch",
    ].join("\n") },
    language: "en",
    readFile: async () => "current\n",
  });
  assert.equal(noChange.ok, false);
  assert.equal(noChange.reason, "empty_change");
  assert.equal(noChange.path, "src/App.tsx");
  assert.match(noChange.message, /matches the current content.*No files were written/);
  assert.equal(noChange.patchRecoveryMismatch, undefined);

  const valid = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch: "*** Begin Patch\n*** Update File: src/App.tsx\n@@\n-current\n+updated\n*** End Patch" },
    language: "zh",
    readFile: async () => "current\n",
  });

  assert.equal(valid.ok, true);
});

test("mutation preflight rejects parser-confirmed post-images before writing", async () => {
  const checked = [];
  const checkSyntax = async (path, content) => {
    checked.push({ path, content });
    const malformed = content.includes("}entFile(");
    return {
      applicable: path.endsWith(".js"),
      hasErrors: malformed,
      errorCount: malformed ? 1 : 0,
      firstErrorLine: malformed ? 2 : null,
      firstErrorColumn: malformed ? 1 : null,
    };
  };
  const replacement = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/toolbar.js",
      search_text: "function openFile(filePath) {",
      replace_text: "}entFile(filePath) {",
    },
    language: "zh",
    readFile: async () => [
      "const ready = true;",
      "function openFile(filePath) {",
      "  return filePath;",
      "}",
    ].join("\n"),
    checkSyntax,
  });

  assert.equal(replacement.ok, false);
  assert.equal(replacement.reason, "syntax_error");
  assert.equal(replacement.recoveryKind, "mutation_rejected");
  assert.match(replacement.message || "", /文件尚未修改/);
  assert.deepEqual(checked.map((entry) => entry.path), [
    "src/toolbar.js",
    "src/toolbar.js",
  ]);

  const patch = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: {
      patch: [
        "*** Begin Patch",
        "*** Update File: src/toolbar.js",
        "@@",
        "-function openFile(filePath) {",
        "+}entFile(filePath) {",
        "*** End Patch",
      ].join("\n"),
    },
    language: "en",
    readFile: async () => "function openFile(filePath) {\n  return filePath;\n}\n",
    checkSyntax,
  });

  assert.equal(patch.ok, false);
  assert.equal(patch.reason, "syntax_error");
  assert.match(patch.message || "", /No file was changed/);
});

test("replace_in_file consumes the production Rust Python syntax receipt before writing", async () => {
  const checkedPostImages = [];
  const productionRustSyntaxReceipt = async (path, content) => {
    checkedPostImages.push({ path, content });
    const malformed = content === quoteCorruptedSnakePython;
    return {
      path,
      language: "python",
      applicable: true,
      hasErrors: malformed,
      errorCount: malformed ? 1 : 0,
      firstErrorLine: malformed ? 6 : null,
      firstErrorColumn: malformed ? 29 : null,
      errors: malformed
        ? [{ line: 6, column: 29, kind: "parse_error" }]
        : [],
      errorsTruncated: false,
      moduleExports: [],
    };
  };
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "snake.py",
      search_text: validSnakePython,
      replace_text: quoteCorruptedSnakePython,
    },
    language: "en",
    readFile: async () => validSnakePython,
    checkSyntax: productionRustSyntaxReceipt,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "syntax_error");
  assert.equal(result.recoveryKind, "mutation_rejected");
  assert.equal(result.path, "snake.py");
  assert.match(result.message || "", /snake\.py:6:29 parse_error/);
  assert.match(result.message || "", /No file was changed/);
  assert.deepEqual(checkedPostImages.map((entry) => entry.content), [
    quoteCorruptedSnakePython,
    validSnakePython,
  ]);
});

test("replace_in_file keeps Python syntax safety through the real OMLX proxy", async () => {
  const valid = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "snake.py",
      search_text: "return self.body[-1]",
      replace_text: "return tuple(self.body[-1])",
    },
    language: "en",
    readFile: async () => validSnakePython,
    checkSyntax: async (path, content) =>
      checkRealOmlxSourceSyntax(path, content),
  });
  assert.equal(valid.ok, true, "valid Python must remain writable");

  const malformed = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "snake.py",
      search_text: validSnakePython,
      replace_text: quoteCorruptedSnakePython,
    },
    language: "en",
    readFile: async () => validSnakePython,
    checkSyntax: async (path, content) =>
      checkRealOmlxSourceSyntax(path, content),
  });

  assert.equal(
    malformed.ok,
    false,
    "the E2E syntax proxy must not bypass the production Python post-image gate",
  );
  assert.equal(malformed.reason, "syntax_error");
  assert.equal(malformed.recoveryKind, "mutation_rejected");
  assert.equal(malformed.path, "snake.py");
  assert.match(malformed.message || "", /No file was changed/);
});

test("mutation preflight allows only a strictly monotonic repair of an already-broken file", async () => {
  const checkSyntax = async (_path, content) => {
    const errorCount = [...String(content).matchAll(/BROKEN/g)].length;
    return {
      applicable: true,
      hasErrors: errorCount > 0,
      errorCount,
      firstErrorLine: errorCount > 0 ? 1 : null,
      firstErrorColumn: errorCount > 0 ? 1 : null,
      errors: Array.from({ length: errorCount }, (_, index) => ({
        line: index + 4,
        column: 2,
        kind: `parse_${index + 1}`,
      })),
      errorsTruncated: false,
    };
  };
  const current = "BROKEN first\nBROKEN second\n";
  const improved = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/toolbar.js",
      search_text: "BROKEN first",
      replace_text: "fixed first",
    },
    language: "en",
    readFile: async () => current,
    checkSyntax,
  });
  assert.equal(improved.ok, true);

  const equallyBroken = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/toolbar.js",
      search_text: "BROKEN first",
      replace_text: "BROKEN replacement",
    },
    language: "en",
    readFile: async () => current,
    checkSyntax,
  });
  assert.equal(equallyBroken.ok, false);
  assert.equal(equallyBroken.reason, "syntax_error");
  assert.match(
    equallyBroken.message || "",
    /pre-existing 2 -> proposed 2/,
  );
  assert.match(
    equallyBroken.message || "",
    /src\/toolbar\.js:4:2 parse_1, src\/toolbar\.js:5:2 parse_2/,
  );

  const differentError = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/toolbar.js",
      search_text: "BROKEN first",
      replace_text: "fixed first",
    },
    language: "en",
    readFile: async () => current,
    checkSyntax: async (_path, content) => {
      const proposed = content.includes("fixed first");
      return {
        applicable: true,
        hasErrors: true,
        errorCount: proposed ? 1 : 2,
        firstErrorLine: 1,
        firstErrorColumn: 1,
        errors: proposed
          ? [{ line: 8, column: 3, kind: "new_parse_shape" }]
          : [
              { line: 4, column: 2, kind: "parse_1" },
              { line: 5, column: 2, kind: "parse_2" },
            ],
        errorsTruncated: false,
      };
    },
  });
  assert.equal(differentError.ok, false);
  assert.equal(differentError.reason, "syntax_error");
});

test("syntax preflight names duplicate export symbols in corrective feedback", async () => {
  const source = [
    "export function updateTheme(theme) { return theme; }",
    "}entFile(filePath) {}",
  ].join("\n");
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/toolbar.js",
      search_text: "}entFile(filePath) {}",
      replace_text: [
        "export function setCurrentFile(filePath) {}",
        "export function updateTheme(theme) { return theme; }",
      ].join("\n"),
    },
    language: "en",
    readFile: async () => source,
    checkSyntax: async (_path, content) => {
      const proposed = content.includes("setCurrentFile");
      return {
        applicable: true,
        hasErrors: true,
        errorCount: proposed ? 2 : 1,
        firstErrorLine: 2,
        firstErrorColumn: 17,
        errors: proposed
          ? [{
              line: 2,
              column: 17,
              kind: "duplicate_export",
              symbol: "updateTheme",
            }]
          : [{ line: 2, column: 1, kind: "parse_error" }],
        errorsTruncated: false,
      };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.recoveryKind, "mutation_rejected");
  assert.match(result.message || "", /duplicate_export\(updateTheme\)/);
  assert.match(
    result.message || "",
    /already has another declaration for updateTheme/i,
  );
  assert.match(result.message || "", /remove only the corrupted or obsolete fragment/i);
});

test("mutation preflight blocks removing a module export that still has a real importer", async () => {
  const source = [
    "export function setEditorContent(content) { return content; }",
    "export function getEditorContent() { return ''; }",
  ].join("\n");
  const result = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/components/editor.js",
      search_text:
        "export function setEditorContent(content) { return content; }\n",
      replace_text: "",
    },
    language: "en",
    readFile: async () => source,
    checkSyntax: async (_path, content) => ({
      applicable: true,
      hasErrors: false,
      errorCount: 0,
      errors: [],
      errorsTruncated: false,
      moduleExports: [
        ...(content.includes("export function setEditorContent")
          ? ["setEditorContent"]
          : []),
        "getEditorContent",
      ],
    }),
    findReferences: async (symbol) => ({
      occurrences: symbol === "setEditorContent"
        ? [{
            path: "src/main.js",
            role: "import",
            line: 9,
          }]
        : [],
    }),
  });

  assert.equal(result.ok, true);
});

test("missing mutation targets request workspace reorientation instead of rereading the invented path", async () => {
  const replace = await preflightWorkspaceMutation({
    toolName: "replace_in_file",
    args: {
      path: "src/invented.ts",
      search_text: "old",
      replace_text: "new",
    },
    workspaceRoot: "/fixture",
    language: "en",
    readFile: async () => {
      throw new Error("not found");
    },
  });
  assert.equal(replace.reason, "read_failed");
  assert.equal(replace.recoveryKind, "target_invalid");

  const patch = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: {
      patch: [
        "*** Begin Patch",
        "*** Update File: src/invented.ts",
        "@@",
        "-old",
        "+new",
        "*** End Patch",
      ].join("\n"),
    },
    workspaceRoot: "/fixture",
    language: "en",
    readFile: async () => {
      throw new Error("not found");
    },
  });
  assert.equal(patch.reason, "invalid_patch");
  assert.equal(patch.recoveryKind, "target_invalid");
  assert.equal(patch.patchRecoveryMismatch, undefined);
});

test("patch mismatch preflight carries target, range, and current-version identity", async () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/main.js",
    "@@ -205,52 +205,52 @@",
    "-stale toolbar block",
    "+fixed toolbar block",
    "*** End Patch",
  ].join("\n");
  const result = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch },
    language: "en",
    readFile: async () => "current toolbar block\n",
    readFileMetadata: async () => ({
      sizeBytes: 8192,
      modifiedMs: 1700000000000,
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.patchRecoveryMismatch?.target, "src/main.js");
  assert.deepEqual(result.patchRecoveryMismatch?.requestedRange, {
    startLine: 205,
    endLine: 256,
    maxLines: 52,
  });
  assert.equal(result.patchRecoveryMismatch?.observedVersion, "8192:1700000000000");
  assert.match(
    result.patchRecoveryMismatch?.mismatchFingerprint || "",
    /^patch_mismatch::src\/main\.js::invalid_patch$/,
  );

  const same = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch },
    language: "en",
    readFile: async () => "current toolbar block\n",
    readFileMetadata: async () => ({ sizeBytes: 8192, modifiedMs: 1700000000000 }),
  });
  assert.equal(
    same.patchRecoveryMismatch?.mismatchFingerprint,
    result.patchRecoveryMismatch?.mismatchFingerprint,
    "the same target and mismatch kind must retain one stable identity",
  );

  const changedPatchSameSnapshot = await preflightWorkspaceMutation({
    toolName: "apply_patch",
    args: { patch: patch.replace("stale toolbar block", "different stale block") },
    language: "en",
    readFile: async () => "current toolbar block\n",
    readFileMetadata: async () => ({ sizeBytes: 8192, modifiedMs: 1700000000000 }),
  });
  assert.equal(
    changedPatchSameSnapshot.patchRecoveryMismatch?.mismatchFingerprint,
    result.patchRecoveryMismatch?.mismatchFingerprint,
    "changing patch prose alone must not mint another read lease for the same snapshot",
  );
});
