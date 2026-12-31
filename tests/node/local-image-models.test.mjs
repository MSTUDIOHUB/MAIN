import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const native = { invoke: async name => assert.fail("Unexpected native call " + name) };
const load = createTsModuleLoader({ "@tauri-apps/api/core": native });
const { createDefaultAppConfig, resolveRuntimeLaneKey } = load("src/lib/appConfig.ts");
const { normalizeLocalConfig } = load("src/store/slices/configSlice.ts");
const { deriveStreamSettings } = load("src/lib/providerLaneSettings.ts");
const { localModelBinding } = load("src/lib/localImageModels.ts");
const { executeTool } = load("src/lib/toolExecutor.ts");
const { startCommandJob } = load("src/lib/ipc.ts");

function sample() {
  const config = createDefaultAppConfig();
  config.local = { ...config.local, endpoint: "http://localhost:8412/v1/", model: "any-execution-name",
    imageModel: "/weights/art example", apiKey: "test-secret" };
  return config;
}

test("image model persists separately and does not enter chat requests or change the context lane", () => {
  const config = sample();
  const local = normalizeLocalConfig(JSON.parse(JSON.stringify(config.local)));
  assert.equal(local.imageModel, config.local.imageModel);
  const clear = { ...config, local: normalizeLocalConfig({ imageModel: "" }, local) };
  assert.equal(clear.local.imageModel, "");
  assert.equal(localModelBinding(clear), undefined);
  assert.equal(resolveRuntimeLaneKey(clear), resolveRuntimeLaneKey(config));
  assert.deepEqual(deriveStreamSettings(clear), deriveStreamSettings(config));
  assert.equal(deriveStreamSettings(config).imageModel, undefined);
});

test("only a local oMLX run can opt in and the run identity never contains API credentials", () => {
  const config = sample();
  const binding = localModelBinding(config);
  assert.deepEqual(binding, { provider: "OMLX", port: 8412, model: config.local.model, imageModel: config.local.imageModel });
  config.local.model = "another-model";
  assert.equal(localModelBinding(config).model, "another-model");
  assert.equal(binding.model, "any-execution-name");
  assert.equal(localModelBinding({ ...config, activeProfile: "cloud" }), undefined);
  for (const patch of [{ provider: "Ollama" }, { model: "" }, { imageModel: "org/repo" }, { endpoint: "http://remote.test:1234" },
    { endpoint: "http://u:p@localhost" }, { endpoint: "http://127.0.0.1:8089/other" }]) {
    assert.equal(localModelBinding({ ...config, local: { ...config.local, ...patch } }), undefined);
  }
});

test("foreground and background IPC carry only the trusted binding and ignore model-supplied fields", async t => {
  const invoke = t.mock.method(native, "invoke", async () => ({
    jobId: "demo", command: "echo ok", success: true, stdout: "ok", stderr: "",
    stdoutDelta: "", stderrDelta: "", stdoutTail: "", stderrTail: "",
  }));
  const binding = localModelBinding(sample());
  const args = { command: "echo ok", localModels: { port: 1111, model: "wrong" } };
  await executeTool("run_command", args, "/workspace", "sess", { localModels: binding });
  await startCommandJob({ command: args.command, localModels: binding, owner: { sessionKey: "sess", runId: "run", turnId: "turn" } });
  await executeTool("run_command", args, "/workspace", "sess");
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments[1].localModels), [binding, binding, undefined]);
});
