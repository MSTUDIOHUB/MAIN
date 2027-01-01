import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { createDefaultAppConfig } = load("src/lib/appConfig.ts");
const { imagePrompt, parsePromptReply, artBriefError, defaultArtBrief, optimizeArtPrompt } = load("src/lib/canvasArtPrompt.ts");
const input = { prompt: "Two stone wings", mode: "text", width: 768, height: 512, pixel: false, brief: defaultArtBrief };
const mock = streamChatCompletion => ({ streamChatCompletion, resolveJsonObjectOutputOptions: () => ({}) });

test("pass raw descriptions through and append only selected production constraints", () => {
  assert.equal(imagePrompt(input), input.prompt);
  assert.equal(imagePrompt({ ...input, pixel: true }), input.prompt);
  const boss = { ...input, pixel: true, keyColor: "#0697fd", brief: { ...defaultArtBrief, kind: "boss", parts: "Two shoulder hinges" } };
  assert.match(imagePrompt(boss), /#0697fd.*\n.*\n.*downsampling.*\n.*Two shoulder hinges.*\n.*assembled/);
  const part = { ...boss, brief: { ...boss.brief, phase: "piece", focus: "" } };
  assert.ok(artBriefError(part, true));
  part.brief.focus = "left hinge";
  assert.match(imagePrompt(part), /ONLY.*left hinge/);
  part.brief.phase = "broken";
  assert.ok(artBriefError(part, false));
  part.mode = "reference";
  assert.equal(artBriefError(part, false), undefined);
  assert.match(imagePrompt(part), /reference pose.*left hinge/);
  assert.doesNotMatch(imagePrompt({ ...part, brief: { ...part.brief, kind: "sprite" } }), /hinge/);
});

test("rewrite follows the active execution profile, with only two text messages and no tools", async () => {
  const config = createDefaultAppConfig();
  const signal = new AbortController().signal;
  config.local.model = "local-test";
  config.local.imageModel = "/private/image";
  config.cloud.model = "cloud-test";
  config.cloud.apiKey = "private-credential";
  for (const active of ["local", "cloud"]) {
    config.activeProfile = active;
    let called = 0;
    const client = mock(async (messages, settings, _callbacks, s, tools, _extra, options) => {
      called++;
      assert.equal(settings.model, active + "-test");
      assert.deepEqual(messages.map(m => m.role), ["system", "user"]);
      assert.ok(messages.every(m => typeof m.content === "string"));
      assert.deepEqual(JSON.parse(messages[1].content).dimensions, [768, 512]);
      assert.doesNotMatch(JSON.stringify(messages), /private|data:image|image_url|file:|secret/);
      assert.equal(s, signal);
      assert.deepEqual(tools, []);
      assert.equal(options.contextOwnership, "caller");
      return { content: "other", semanticContent: JSON.stringify({ prompt: "Two granite wings" }) };
    });
    assert.equal(await optimizeArtPrompt({ ...input, mode: "reference", extra: "secret" }, config, signal, false, client), "Two granite wings");
    assert.equal(called, 1);
  }
});

test("cancel, errors and malformed responses cannot be adopted as rewrites", async () => {
  const config = createDefaultAppConfig();
  config.local.model = "test";
  const controller = new AbortController();
  const call = fn => optimizeArtPrompt(input, config, controller.signal, false, mock(fn));
  await assert.rejects(call(async (_m, _s, cb) => { cb.onError(new Error("unavailable")); return { content: "{}" }; }), /unavailable/);
  await assert.rejects(call(async () => { controller.abort(); return { content: '{"prompt":"too late"}' }; }), { name: "AbortError" });
  let called = false;
  await assert.rejects(call(() => { called = true; }), { name: "AbortError" });
  assert.equal(called, false);
  assert.equal(parsePromptReply('```json\n{"prompt":" two wings "}\n```', false), "two wings");
  for (const reply of ["", "unchanged", "null", "{}", '{"prompt":1}', '{"prompt":" "}', JSON.stringify({ prompt: "x".repeat(4097) })]) {
    assert.throws(() => parsePromptReply(reply, false), /original is intact/);
  }
});
