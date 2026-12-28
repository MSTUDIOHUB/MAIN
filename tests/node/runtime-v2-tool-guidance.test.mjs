import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { runtimeV2ToolDefinitions } = load("src/store/runtimeV2/executionToolDefinitions.ts");
const { runtimeV2ChildTools } = load("src/store/runtimeV2/executionSubagentPolicy.ts");
const { PLAN_MODEL_TOOLS } = load("src/store/runtimeV2/planModelProtocol.ts");
const { PLAN_QUESTION_TOOL } = load("src/store/runtimeV2/planQuestionTool.ts");
const { workspaceEditorObservationTools } = load("src/lib/workspaceMcp.ts");
const { classifyKnownBuiltInTool } = load("src/lib/toolCapabilities.ts");
const { normalizeToolDefinitions } = load("src/lib/toolSchemas.ts");
const { buildRuntimeV2TextEnvelopeCatalog, normalizeRuntimeV2ProviderToolCalls, runtimeV2ProviderToolArgumentViolation } =
  load("src/store/runtimeV2/executionProviderToolSchema.ts");

const skills = { entries: [{ id: "sample", allowImplicitInvocation: true }], explicitSkillIds: [] };
const tools = runtimeV2ToolDefinitions({
  webSearchEnabled: true, unityGameViewSupported: true, unityOfficialMcpOfferVersion: "6",
  mcpServers: [{ name: "test", url: "fixture" }], unityBindings: { fixture: {} },
  mcpDiscoveredTools: ["manage_scene", "read_console"].map(remoteName =>
    ({ _mainMcpOrigin: { serverUrl: "fixture", remoteName, connector: "unity" } })),
}, skills, { state: "ready", references: [{}] });

function checkSchema(schema, path) {
  assert.ok(schema.type || schema.anyOf || schema.not, path);
  for (const key of schema.required ?? []) assert.ok(Object.hasOwn(schema.properties, key), path + "." + key);
  for (const [key, child] of Object.entries(schema.properties ?? {})) checkSchema(child, path + "." + key);
  if (schema.type === "array") {
    assert.ok((schema.minItems ?? 0) <= (schema.maxItems ?? Infinity), path);
    checkSchema(schema.items, path + "[]");
  }
  for (const child of schema.anyOf ?? []) checkSchema(child, path);
  if (schema.not) checkSchema(schema.not, path);
}

function constraints(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) =>
    key === "description" && typeof value === "string" ? undefined : value));
}

test("execution, Plan and child catalogs keep complete parseable tool contracts in both protocols", () => {
  const plan = [...PLAN_MODEL_TOOLS, PLAN_QUESTION_TOOL];
  for (const group of [
    tools, plan, runtimeV2ChildTools({ taskKind: "validate" }, skills),
    runtimeV2ChildTools({ taskKind: "implement", accessMode: "write" }, skills),
    workspaceEditorObservationTools({ unityCliConsole: {} }),
    workspaceEditorObservationTools({ unityOfficialMcp: {}, mcpDiscoveredTools: [
      { _mainMcpOrigin: { serverUrl: "fixture", connector: "unity_official", remoteName: "console" } },
    ] }),
  ]) {
    const native = normalizeToolDefinitions(group);
    const compact = JSON.parse(buildRuntimeV2TextEnvelopeCatalog(group).split("\n")[1]);
    assert.ok(group.length > 0);
    assert.equal(new Set(compact.map(t => t.name)).size, group.length);
    assert.equal(compact.length, group.length);
    for (const [i, { function: fn }] of native.entries()) {
      if (group !== plan) assert.ok(classifyKnownBuiltInTool(fn.name), fn.name);
      assert.ok(fn.description.trim(), fn.name);
      checkSchema(fn.parameters, fn.name);
      const { name, description, ...parameters } = compact[i];
      assert.equal(name, fn.name);
      assert.equal(description, fn.description);
      assert.deepEqual(constraints(parameters), constraints(fn.parameters), name);
    }
  }
});

test("large text catalogs can append tools without rewriting earlier entries or dropping a description argument", () => {
  const shell = tools.find(t => t.function.name === "run_command");
  const previous = tools.filter(t => t !== shell);
  const prefix = buildRuntimeV2TextEnvelopeCatalog(previous);
  assert.ok(prefix.length > 12_000);
  const extended = buildRuntimeV2TextEnvelopeCatalog([...previous, shell]);
  assert.ok(extended.startsWith(prefix.slice(0, -1) + ","));
  const command = JSON.parse(extended.split("\n")[1]).at(-1);
  assert.equal(command.properties.description.type, "string");
  assert.match(command.description, /--include='\*\.ts'/);
  assert.match(command.description, /test -f/);
  assert.doesNotMatch(extended, /runtimeIdentityDefault/);
});

test("file creation, edits and stdin are distinguished before the first call in both protocols", () => {
  const { runtimeV2CurrentToolSurfaceInstruction } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
  const selected = tools.filter(t => ["run_command", "write_file", "replace_in_file", "apply_patch"].includes(t.function.name));
  const instruction = runtimeV2CurrentToolSurfaceInstruction(selected);
  assert.match(instruction, /write_file\(path, content\).*JSON.*replace_in_file.*apply_patch.*run_command.*stdin.*input/);
  const shellOnly = selected.filter(t => t.function.name === "run_command");
  assert.doesNotMatch(runtimeV2CurrentToolSurfaceInstruction(shellOnly), /write_file|replace_in_file|apply_patch/);
  const native = normalizeToolDefinitions(selected).map(t => t.function);
  const text = JSON.parse(buildRuntimeV2TextEnvelopeCatalog(tools).split("\n")[1]);
  for (const catalog of [native, text]) {
    const description = name => catalog.find(t => t.name === name).description;
    assert.match(description("run_command").slice(0, 160), /write_file\(path, content\).*cat >.*<<EOF.*input/);
    assert.match(description("write_file"), /JSON.*content.*当前版本全文/);
  }
});

test("first-read instructions match the advertised parameters and old grep calls keep literal regexes", () => {
  const { FIRST_READ_GUIDANCE } = load("src/lib/intentPreflight.ts");
  for (const name of ["list_directory", "read_file", "grep_search", "glob_search"]) {
    const fn = tools.find(t => t.function.name === name).function;
    assert.ok(FIRST_READ_GUIDANCE.includes(name + "(" + fn.parameters.required.join(", ")), name);
  }
  const pattern = "a\\.b\\s+\\d+";
  const calls = [{ pattern }, { query: "selected", pattern }].map(args => ({ name: "grep_search", arguments: args }));
  const normalized = normalizeRuntimeV2ProviderToolCalls(calls, tools, "/repo");
  assert.deepEqual(normalized.map(c => c.arguments), [{ query: pattern }, { query: "selected" }]);
  assert.equal(runtimeV2ProviderToolArgumentViolation(normalized, tools), null);
  assert.deepEqual(calls[0].arguments, { pattern });
});

test("invalid nested arguments identify the field and supply its usage in the provider receipt", () => {
  const { rejectRuntimeV2InvalidProviderToolArguments } = load("src/store/runtimeV2/executionProviderSurfaceRejection.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const tasks = [{ title: "Review", status: "pending", directories: "src" }];
  const rejected = rejectRuntimeV2InvalidProviderToolArguments({
    ports: { live: createRuntimeV2LiveExecutionState(), nextId: name => name, logStoreEvent() {} },
    command: { run: { turnId: "turn", runId: "run" }, payload: { mode: "execute" } }, tools,
    result: { diagnostics: [], toolCalls: [{ id: "call", name: "update_tasks", arguments: { tasks } }] },
  });
  assert.deepEqual(rejected.toolCalls, []);
  assert.match(rejected.actionReceipts[0].feedback, /tasks\[0\]\.directories.*kind=inspect/);
});

test("checklist feedback separates absolute paths from directories attached to a change", () => {
  const { validateRuntimeV2TurnTasksSubmission: submit } = load("src/lib/runtime-v2/turnTaskReceipt.ts");
  const task = { title: "Check files", status: "pending", kind: "change" };
  const check = overrides => submit({ tasks: [{ ...task, ...overrides }] });
  assert.match(check({ directories: ["/tmp/example"] }).message, /tasks\[0\]\.directories.*Omit paths/);
  assert.match(check({ directories: ["src"] }).message, /kind=inspect.*targets/);
  assert.equal(check({ targets: ["src/main.ts"] }).ok, true);
  assert.equal(check({ kind: "inspect", directories: ["src"] }).ok, true);
  assert.equal(check({}).ok, true);
});

test("read and command corrections match the failing tool and distinguish syntax from permissions", () => {
  const { classifyWorkspaceReadFailure, shellInputCorrection } = load("src/lib/workspaceToolFailure.ts");
  for (const error of ["glob 模式不允许绝对路径", "glob 模式错误: recursive wildcards must form a single path component"]) {
    assert.equal(classifyWorkspaceReadFailure(error).code, "invalid_glob_pattern");
  }
  assert.equal(classifyWorkspaceReadFailure("无效正则表达式: unclosed group").code, "invalid_search_regex");
  assert.equal(classifyWorkspaceReadFailure("READ_PATH_OUT_OF_WORKSPACE: src").code, "path_out_of_workspace");
  const cwdHint = name => shellInputCorrection("trusted_execution::WorkingDirectoryChange", "en", name).hint;
  assert.match(cwdHint("browser_evaluate"), /start_cwd/);
  assert.match(cwdHint("run_isolated_test"), /no cwd/);
  assert.match(cwdHint("run_command"), /run_command cwd/);
  assert.equal(shellInputCorrection("policy::deny", "en", "run_command"), undefined);
});
