import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { parseCanvasDocument, streamingAnswerText } = load("src/lib/canvasAnswerMarkdown.ts");
const { widgetSource, widgetSummary, boundedVisualState } = load("src/lib/visualize.ts");
const { createAnswerDraft } = load("src/lib/canvasDocuments.ts");
const { buildChatRenderSegments } = load("src/lib/toolUiGrouping.ts");
const html = '<input type="range" id="n"><output id="budget"></output><script>const n=document.getElementById("n")</script>';
const block = ["```present_visual",html,"```"].join("\n");
const source = { sessionKey: "workspace:1", turnId:"turn", messageId:"reply" };

test("a visual-only final stays public even when narration deduplication discards fenced text", () => {
  const final = { id:3, type:"agent", visibility:"assistant_final", content:block };
  const segments = buildChatRenderSegments({ blocks:[final], language:"en" });
  assert.equal(segments.length,1);
  assert.equal(segments[0].block,final);
  assert.equal(streamingAnswerText("Ready\n\n" + block.slice(0,-12)),"Ready");
  assert.equal(streamingAnswerText(block),"");
});

test("only complete top-level visuals are projected and ordinary HTML stays code without an explicit request", () => {
  for (const text of [
    block.slice(0,-1), block.replace("</script>",""), block.replace(html,""), block.replace(html,"<p>"+"x".repeat(32000)),
    block.replace("present_visual","present_visual example"), block.split("\n").map(s => "> "+s).join("\n"),
    block.replace("present_visual","html"), block.replace(html,'{"view":"visual","html":"<input>","tool":"run"}'),
  ]) assert.deepEqual(parseCanvasDocument(text,"en"),{markdown:text,blocks:[]});
  assert.equal(parseCanvasDocument(block.replace("present_visual","html"),"en",true).blocks[0].view,"visual");
  const result = parseCanvasDocument("# Demo\n\n"+block+"\n\nAfter","zh");
  assert.equal(result.blocks[0].title,"Demo");
  assert.equal(result.blocks[0].html,html);
  assert.match(result.markdown,/^# Demo\s+After$/);
});

test("HTML selects survive repeated display filtering without reviving legacy choice or reasoning markup", () => {
  const { sanitizeAssistantDisplayContent, sanitizeVisibleAssistantText } = load("src/lib/sanitize.ts");
  const select = ['<select id="size">', '<option value="s">Small</option>', '<option value="l">Large</option>', '</select>'].join("\n");
  const legacy = ['<user_options>', '<option action="approve_operation_once">Approve</option>', '</user_options>'].join("\n");
  for (const [fence, language] of [["```", "present_visual"], ["~~~~", "html"]]) {
    const whole = [fence + language, select, '<select id="mode"><option>A</option><option>B</option></select>', fence].join("\n");
    const raw = [legacy, "Preview", whole, "<option>Reject</option>", "<think>Private</think>", "Done"].join("\n");
    const visible = sanitizeVisibleAssistantText(sanitizeAssistantDisplayContent(raw));
    assert.ok(visible.includes(whole));
    assert.doesNotMatch(visible, /Approve|Reject|Private|user_options/);
    assert.equal(parseCanvasDocument(visible, "en", true).blocks[0].view, "visual");
    assert.equal(parseCanvasDocument(visible, "en").blocks.length, language === "html" ? 0 : 1);
  }
});

test("a widget draft stores the source and current values separately, and quotes only the snapshot", () => {
  const [reply] = parseCanvasDocument(block,"en").blocks;
  const state = { n:"6", budget:"18 ms" };
  const answer = { ...reply, state };
  const { board } = createAnswerDraft({ source, answer });
  const [node] = board.nodes;
  assert.equal(node.markdown,widgetSource(answer));
  assert.equal(parseCanvasDocument(node.markdown,"en").blocks[0].html,html);
  assert.deepEqual(node.visualizeState,state);
  const quote = widgetSummary(answer,"en");
  assert.match(quote,/n = "6"\nbudget = "18 ms"/);
  assert.doesNotMatch(quote,/script|<input|document/);
  assert.equal(reply.state,undefined);
});

test("only bounded string fields enter the control state", () => {
  assert.deepEqual(boundedVisualState({ url:[], "0start":"abc", "bad key":"hi", x:"a".repeat(257), ok:"✓" }),{ok:"✓"});
  assert.deepEqual(boundedVisualState(null),{});
  assert.equal(Object.keys(boundedVisualState(Object.fromEntries(Array.from({length:70},(_,i)=>["rate"+i,"1"])))).length,48);
});

test("standalone presentation fences do not enter the compatibility tool parser", () => {
  const { normalizeProviderResponseV1 } = load("src/lib/runtime/providerLane.ts");
  const call = '{"name":"read_file","arguments":{"path":"src/entry.ts"}}';
  for (const text of [block, block.replace("present_visual", "html"),
    '```present_canvas\n{"view":"chart","type":"line"}\n```',
    '```xml\n<runtime-v2-tools>' + call + '</runtime-v2-tools>\n```']) {
    const result = normalizeProviderResponseV1({ content: text, visibleText: text });
    assert.deepEqual(result.toolCalls, []);
    assert.deepEqual(result.diagnostics, []);
  }
  for (const language of ["json",""]) {
    const result = normalizeProviderResponseV1({ content: "```" + language + "\n" + call + "\n```" });
    assert.equal(result.toolCalls[0].name, "read_file");
  }
});

test("the shared public document reports broken visual fences without claiming ordinary examples", () => {
  const { canvasReplyDocument } = load("src/lib/canvasReplyDocument.ts");
  for (const [source, requested, flags] of [
    [block, true, []], [block.slice(0,-3), true, ["fence"]],
    [block.replace("</script>", ""), false, ["fence"]],
    ["```present_canvas\n{bad}\n```", true, ["fence"]],
    ["```html\n<main>plain", false, []], ["Here is a quote\n> ```present_visual\n> <main>plain", true, []],
  ]) {
    const issues = [];
    canvasReplyDocument(source,"en",requested, code => issues.push(code));
    assert.deepEqual(issues, flags);
  }
});
