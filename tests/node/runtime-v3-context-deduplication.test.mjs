import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { buildRuntimeV2DecisionView, boundRuntimeV2ProviderConversation } =
  load("src/store/runtimeV2/executionProviderDecisionView.ts");
const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtimeV2/executionProviderEffectFacts.ts");

function input() {
  const instruction = { role: "system", content: "[MAIN RUNTIME V2]" };
  const request = { role: "user", content: "Adjust the existing behavior without adding dependencies." };
  const diagnostic = "CURRENT_VERSIONED_SOURCE target=\"src/example.cpp\"\nDIFF_HINT: exact text differs\n" +
    "extern int notify();\n".repeat(188) + "// end of current source";
  const assistant = { role: "assistant", content: "", tool_calls: [{ id: "failed", type: "function",
    function: { name: "replace_in_file", arguments: JSON.stringify({ path: "src/example.cpp",
      search_text: "bad match", replace_text: "never copy proposed source here" }) } }] };
  const messages = [instruction, request, assistant, { role: "tool", tool_call_id: "failed", content: diagnostic }];
  const effects = { ...deriveRuntimeV2ProviderEffectFacts(null), correctiveMutationFailureToolCallIds: new Set(["failed"]) };
  return { messages, effects, diagnostic };
}

test("a protected failed exchange carries its exact diagnostic once in the tool channel", () => {
  const { messages, effects, diagnostic } = input();
  const measureMessages = value => JSON.stringify(value).length;
  const assembled = buildRuntimeV2DecisionView(messages, effects);
  for (const view of [assembled, boundRuntimeV2ProviderConversation(messages, {
    inputBudget: measureMessages(assembled), preferWorkset: true, measureMessages,
  }, effects)]) {
    assert.equal(view.filter(m => m.content.includes("DIFF_HINT:")).length, 1);
    assert.equal(view.find(m => m.role === "tool").content, diagnostic);
    assert.equal(view.find(m => m.role === "assistant").tool_calls[0].id, "failed");
    assert.ok(view.some(m => m.role === "system" && m.content.includes("ACTION_NOT_EXECUTED")));
    assert.ok(!view.some(m => m.role === "system" && m.content.includes("CURRENT_VERSIONED_SOURCE")));
    assert.ok(!JSON.stringify(view).includes("never copy proposed source here"));
    assert.equal(view.filter(m => m.role === "user")[0].content, messages[1].content);
    assert.ok(measureMessages(view) < diagnostic.length + 1200);
  }
});

test("a later read can displace an old pair but must not displace the unresolved error", () => {
  const { messages, effects } = input();
  messages.push({ role: "assistant", content: "", tool_calls: [{ id: "later", type: "function",
    function: { name: "list_directory", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "later", content: "src" });
  const view = boundRuntimeV2ProviderConversation(messages, {
    inputBudget: 5700, preferWorkset: true, measureMessages: value => JSON.stringify(value).length,
  }, effects);
  assert.ok(view.some(m => m.content.includes("DIFF_HINT:")));
  assert.ok(view.some(m => m.content.includes("end of current source")));
  assert.ok(view.some(m => m.tool_call_id === "later"));
  assert.deepEqual(view.flatMap(m => m.tool_calls?.map(item => item.id) || []),
    view.flatMap(m => m.tool_call_id || []));
});
