import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const port = name => load("src/store/runtimeV2/" + name + ".ts");
const { deriveRuntimeV2ProviderEffectFacts } = port("executionProviderEffectFacts");
const { materializedRuntimeV2SourceCoverage: coverage } = port("executionProviderSourceCoverage");
const { boundRuntimeV2ProviderConversation: bound, createExecuteHistoryCompactionState: sticky } = port("executionProviderDecisionView");
const { runtimeV2ProviderReusableReadReceipt: cached } = port("providerReadReceipts");
const { sha256Hex } = load("src/lib/sha256.ts");
const { formatReadFileWindowForModel, ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const workspace = "/fixture";
const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
const target = "src/module.ts";
const text = "alpha\r\nbeta 🌿\r\ngamma\r\n";
const digest = content => "sha256-" + sha256Hex(content);
const page = (path, content, args) => ensureVersionedReadFileResultForModel(path,
  formatReadFileWindowForModel(path, content, args), digest(content));

function fixture() {
  const events = [];
  const messages = [{ role: "system", content: "[MAIN RUNTIME V2]" }, { role: "user", runtimeTurnId: "t", content: "Edit the module" }];
  const add = e => events.push({ sequence: events.length, run, ...e });
  function batch(...items) {
    const calls = [];
    const results = [];
    for (const { id, path = target, name = "read_file", content = text, args = {}, replay, receipt, owner = run, status = "succeeded", extra } of items) {
      const input = name === "read_file" ? { path, ...args } : args;
      const modelContent = receipt ?? page(path, content, args);
      const payload = { toolCallId: id, toolName: name, arguments: input, ...(replay && { reusedReadReceiptDigest: sha256Hex(modelContent) }) };
      add({ type: "command.scheduled", run: owner, command: { kind: "execute_tool", phase: "acting", run: owner, idempotencyKey: id, payload } });
      add({ type: "tool.completed", run: owner, idempotencyKey: id, status, modelContent,
        ...(replay && { receiptOrigin: "replayed" }),
        evidence: replay || name !== "read_file" ? [] : [{ id: "e-" + id, kind: "source", target: path, version: digest(content) }], ...extra });
      calls.push({ id, type: "function", function: { name, arguments: JSON.stringify(input) } });
      results.push({ role: "tool", tool_call_id: id, content: modelContent });
    }
    const group = [{ role: "assistant", content: "", tool_calls: calls }, ...results];
    messages.push(...group);
    return group;
  }
  const facts = () => deriveRuntimeV2ProviderEffectFacts({ turn: { workspaceKey: workspace }, events: [...events], run: { identity: run } });
  const project = inputBudget => bound(messages, { workspace, inputBudget, contextLimit: 20000,
    reservedOutputTokens: 2000, stickyState: sticky(), measureMessages: measure }, facts());
  return { batch, add, messages, facts, project };
}

const measure = list => list.reduce((n, m) => n + m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);
const read = { id: "real" };
const replay = { id: "cache", replay: true };

test("only an earlier matching source can prove the exact bytes and range of a replay", () => {
  const f = fixture();
  f.batch(read);
  const part = f.batch({ ...replay, args: { start_line: 2, end_line: 2 } });
  const [partial] = coverage(part, workspace, f.facts());
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.windows, [{ startLine: 2, endLine: 2, content: "beta 🌿\r\n" }]);
  for (const [name, original, replayed] of [
    ["other attempt", { ...read, owner: { ...run, attemptId: "older" } }, replay],
    ["other path in call", read, { ...replay, args: { path: "other.ts" } }],
    ["different result with same length", read, { ...replay, receipt: page(target, text).replace("alpha", "other") }],
    ["unread lines", { ...read, args: { start_line: 1, end_line: 1 } }, { ...replay, args: { start_line: 2, end_line: 2 } }],
    ["failed read", { ...read, status: "failed" }, replay],
    ["failed replay", read, { ...replay, status: "failed" }],
    ["future read", null, replay],
  ]) {
    const g = fixture();
    if (original) g.batch(original);
    const pair = g.batch(replayed);
    if (!original) g.batch(read);
    assert.deepEqual(coverage(pair, workspace, g.facts()), [], name);
  }
  const corrupt = [part[0], { ...part[1], content: part[1].content.replace("beta", "oops") }];
  assert.deepEqual(coverage(corrupt, workspace, f.facts()), [], "outbound text no longer matches the replay");
});

test("a later disk version prevents old cached bytes from shadowing a current prefix", () => {
  const f = fixture();
  f.batch(read);
  const prior = f.batch(replay);
  f.batch({ id: "changed", content: text.replace("alpha", "newer"), args: { end_line: 1 } });
  const facts = f.facts();
  assert.deepEqual(coverage(prior, workspace, facts), []);
  assert.equal(cached({ name: "read_file", arguments: { path: target } }, f.messages, facts), null);
  assert.deepEqual(coverage(f.messages, workspace, facts).map(c => [c.version, c.complete]), [[digest(text.replace("alpha", "newer")), false]]);
});

test("a verified replay on an untouched sibling survives a scoped child write, never an unknown target", () => {
  const f = fixture();
  f.batch({ id: "edit", name: "write_file", args: { path: "a.ts", content: "value" }, receipt: "ok",
    extra: { effectKind: "workspace_change", evidence: [{ kind: "mutation", target: "a.ts", version: digest("value") }] } });
  f.batch(read);
  const pair = f.batch(replay);
  assert.equal(coverage(pair, workspace, f.facts())[0]?.complete, true);
  const child = path => f.add({ type: "subagent.completed", status: "completed",
    evidence: [{ kind: "mutation", target: path, version: digest("changed") }] });
  child("other.ts");
  assert.equal(coverage(pair, workspace, f.facts())[0]?.complete, true);
  child("");
  assert.deepEqual(coverage(pair, workspace, f.facts()), []);
});

const edit = (id, ...paths) => ({ id, name: "apply_patch", receipt: "ok",
  extra: { effectKind: "workspace_change", evidence: paths.map(path =>
    ({ kind: "mutation", target: path, version: digest("new") })) } });
const request = args => ({ name: "read_file", arguments: { path: target, ...args } });

test("a committed edit preserves only intact versioned reads and replay closure on untouched files", () => {
  const f = fixture();
  const original = f.batch(read);
  f.batch(edit("first", "src/other.ts"));
  const receipt = cached(request({ start_line: 2 }), f.messages, f.facts());
  assert.equal(receipt, page(target, text, { start_line: 2 }));
  const pair = f.batch({ ...replay, args: { start_line: 2 }, receipt });
  f.batch(edit("second", "src/more.ts", workspace + "/elsewhere.ts"));
  const facts = f.facts();
  const visible = coverage(pair, workspace, facts);
  assert.equal(visible[0]?.windows[0].content, "beta 🌿\r\ngamma\r\n");
  assert.equal(cached(request(), f.messages, facts), original[1].content);
  assert.equal(port("providerReadReceipts").runtimeV2ProviderCachedPageAlreadyVisible(
    request({ start_line: 2 }), receipt, f.messages, facts, visible, workspace), true);
  f.batch(edit("third", workspace + "/" + target));
  assert.equal(cached(request(), f.messages, f.facts()), null);
  assert.deepEqual(coverage(pair, workspace, f.facts()), []);
  f.batch({ ...replay, id: "revived" });
  assert.equal(f.facts().verifiedSourceReplays.size, 0);
});

test("missing or ambiguous write evidence, unknown commands and unversioned reads cannot cross the cache boundary", () => {
  for (const change of [
    edit("missing"), edit("mixed", "other.ts", "  "),
    { ...edit("invalid"), extra: { effectKind: "workspace_change", evidence: [{ kind: "mutation", target: "other.ts", version: "?" }] } },
    { name: "run_command", id: "shell", args: { command: "npm run build" }, receipt: "ok",
      extra: { effectKind: "external_operation", operationName: "run_command" } },
  ]) {
    const f = fixture();
    f.batch(read);
    const pair = f.batch(replay);
    f.batch(change);
    assert.equal(cached(request(), f.messages, f.facts()), null, change.id);
    assert.deepEqual(coverage(pair, workspace, f.facts()), [], change.id);
    f.batch({ ...replay, id: "stale" });
    assert.equal(f.facts().verifiedSourceReplays.size, 0, change.id);
  }
  for (const receipt of ["unversioned", page(target, text)]) {
    const f = fixture();
    f.batch({ ...read, receipt, extra: { evidence: [] } });
    f.batch(edit("edit", "elsewhere.ts"));
    assert.equal(cached(request(), f.messages, f.facts()), null);
  }
});

test("contiguous same-version pages can satisfy a range spanning both without another disk read", () => {
  const f = fixture();
  f.batch({ ...read, args: { end_line: 2 } });
  f.batch(edit("edit", "other.ts"));
  f.batch({ id: "end", path: workspace + "/" + target, args: { start_line: 3 } });
  const args = { start_line: 2, end_line: 3 };
  const receipt = cached(request(args), f.messages, f.facts());
  assert.ok(receipt);
  const pair = f.batch({ ...replay, args, receipt });
  assert.deepEqual(coverage(pair, workspace, f.facts())[0]?.windows,
    [{ startLine: 2, endLine: 3, content: "beta 🌿\r\ngamma\r\n" }]);
  const shorter = cached(request({ ...args, max_chars: 8 }), f.messages, f.facts());
  assert.match(shorter, /returnedLines: 2-2\n/);
  assert.equal(cached(request({ ...args, max_chars: 1 }), f.messages, f.facts()), null);
  assert.equal(cached(request({ ...args, expected_version: digest(text) }), f.messages, f.facts()), null);
  const forged = f.batch({ ...replay, id: "forged", args, receipt: receipt.replace("beta", "oops") });
  assert.deepEqual(coverage(forged, workspace, f.facts()), []);
  f.batch(edit("changed", target));
  assert.deepEqual(coverage(pair, workspace, f.facts()), []);
});

test("gaps, conflicting lines, stale versions and different attempts cannot supply a joined replay", () => {
  const args = { start_line: 2, end_line: 3 };
  for (const [end_line, second] of [
    [1, { args: { start_line: 3 } }],
    [2, { args, receipt: page(target, text, args).replace("beta", "oops") }],
    [2, { args: { start_line: 3 }, content: text.replace("alpha", "other") }],
    [2, { args: { start_line: 3 }, owner: { ...run, attemptId: "other" } }],
    [2, { args: { start_line: 3 }, path: "/other/" + target }],
  ]) {
    const f = fixture();
    f.batch({ ...read, args: { end_line } });
    f.batch({ id: "end", ...second });
    assert.equal(cached(request(), f.messages, f.facts()), null);
    assert.deepEqual(coverage(f.batch(replay), workspace, f.facts()), []);
  }
});

test("overlap with a retained prefix does not swallow the rest of a replay or separate its sibling", () => {
  const f = fixture();
  const content = "one\ntwo\nthree\nfour\nfive\n" + "z".repeat(6000);
  f.batch({ ...read, content, args: { end_line: 2 } });
  f.batch({ id: "long", content, args: { start_line: 2 } });
  f.batch({ ...replay, content, args: { start_line: 2, end_line: 4 } },
    { id: "sibling", name: "grep_search", args: { pattern: "one" }, receipt: "one" });
  const projected = f.project(2000);
  const ranges = coverage(projected, workspace, f.facts())[0].windows;
  assert.ok(ranges.some(w => w.startLine <= 2 && w.endLine >= 4), "replayed lines 2-4 must be visible, even if line 2 survived");
  const siblings = projected.find(m => m.tool_calls?.some(c => c.id === "sibling"));
  assert.deepEqual(siblings.tool_calls.map(c => c.id), ["cache", "sibling"]);
  assert.ok(measure(projected) <= 2000);
});

test("frontier replay reclaims space from older optional groups before declaring the read delivered", () => {
  const f = fixture();
  const content = "one\n" + "s".repeat(1000) + "\n" + "h".repeat(6000);
  f.batch({ ...read, content });
  f.batch({ id: "tasks", name: "update_tasks", receipt: "t".repeat(1300) });
  f.batch({ ...replay, content, args: { start_line: 1, end_line: 2 } });
  const projected = f.project(2250);
  assert.ok(projected.some(m => m.tool_call_id === "cache"));
  assert.equal(coverage(projected, workspace, f.facts())[0].windows[0].endLine, 2);
  assert.ok(measure(projected) <= 2250);
});

test("character continuations never receive a line replay starting at the wrong offset", () => {
  const f = fixture();
  f.batch(read);
  const args = { path: target, start_char: 7, max_chars: 7 };
  assert.equal(cached({ name: "read_file", arguments: args }, f.messages, f.facts()), null);
});

test("a corrupted replay is never a cache origin, and outbound truncation cannot preserve an original lease", () => {
  const f = fixture();
  const original = f.batch(read);
  f.batch({ ...replay, receipt: page(target, text).replace("alpha", "other") });
  const facts = f.facts();
  const receipt = cached({ name: "read_file", arguments: { path: target } }, f.messages, facts);
  assert.equal(receipt, original[1].content);
  for (const body of ["other", "a"]) {
    const damaged = [original[0], { ...original[1], content: original[1].content.replace("alpha", body) }];
    assert.deepEqual(coverage(damaged, workspace, facts), []);
    assert.equal(cached({ name: "read_file", arguments: { path: target } }, damaged, facts), null);
  }
});

test("a matching name outside the workspace or another attempt never supplies a cached source", () => {
  for (const selector of [
    { args: { path: "/other/" + target } },
    { owner: { ...run, attemptId: "previous" } },
    { status: "failed" },
  ]) {
    const f = fixture();
    const group = f.batch({ ...read, ...selector });
    const facts = f.facts();
    assert.deepEqual(coverage(group, workspace, facts), []);
    assert.equal(cached({ name: "read_file", arguments: { path: target } }, group, facts), null);
  }
});

test("read and replay aliases under the same workspace share a version and a closure, never a path suffix", () => {
  const f = fixture();
  const absolute = workspace + "/" + target;
  f.batch({ ...read, path: absolute });
  const request = { name: "read_file", arguments: { path: "./" + target } };
  const original = cached(request, f.messages, f.facts());
  assert.ok(original);
  f.batch({ ...replay, path: target, receipt: original });
  const facts = f.facts();
  const visible = coverage(f.messages.slice(-2), workspace, facts);
  assert.equal(visible[0]?.complete, true);
  assert.equal(port("providerReadReceipts").runtimeV2ProviderCachedPageAlreadyVisible(
    request, original, f.messages, facts, visible, workspace), true);
  assert.equal(cached({ ...request, arguments: { path: "/other/" + target } }, f.messages, facts), null);
});

test("the entire character page and the empty file have exact coverage and close on replay", () => {
  for (const [content, args] of [[text, { start_char: 0 }], ["", {}]]) {
    const f = fixture();
    f.batch({ ...read, content, args });
    const pair = f.batch({ ...replay, content, args });
    const facts = f.facts();
    const visible = coverage(pair, workspace, facts);
    assert.equal(visible[0]?.complete, true);
    assert.equal(port("providerReadReceipts").runtimeV2ProviderCachedPageAlreadyVisible(
      { name: "read_file", arguments: { path: target, ...args } }, pair[1].content, f.messages, facts, visible, workspace), true);
  }
});

test("an altered full original and copied replay cannot use the unmodified digest", () => {
  const f = fixture();
  const receipt = page(target, text).replace("alpha", "other");
  f.batch({ ...read, receipt });
  f.batch({ ...replay, receipt });
  const facts = f.facts();
  assert.deepEqual(coverage(f.messages, workspace, facts), []);
  assert.equal(cached({ name: "read_file", arguments: { path: target } }, f.messages, facts), null);
});

test("changed source followed by a return to the old version cannot resurrect a revoked replay", () => {
  const f = fixture();
  f.batch(read);
  const pair = f.batch(replay);
  const stable = f.facts();
  assert.equal(coverage(pair, workspace, stable)[0].complete, true);
  f.batch({ id: "changed", content: text + "delta" });
  f.batch({ id: "restored", args: { start_line: 3 } });
  const revoked = f.facts();
  assert.deepEqual(coverage(pair, workspace, revoked), []);
  assert.equal(coverage(f.messages, workspace, revoked)[0].complete, false);
  assert.equal(coverage(pair, workspace, stable)[0].complete, true);
});

test("verified character replay preserves the existing prefix without granting editable lines", () => {
  const f = fixture();
  const content = "🌿".repeat(1100);
  const args = { max_chars: 11 };
  f.batch({ id: "noise", name: "grep_search", receipt: "x".repeat(5000) });
  f.batch({ ...read, content, args });
  const stickyState = sticky();
  const project = () => bound(f.messages, { workspace, inputBudget: 2100, contextLimit: 20000,
    reservedOutputTokens: 2000, stickyState, measureMessages: measure }, f.facts());
  const prefix = project();
  assert.equal(stickyState.lastDisposition, "compacted_budget");
  const pair = f.batch({ ...replay, content, args });
  const withPage = project();
  assert.equal(stickyState.lastDisposition, "reused");
  assert.deepEqual(withPage, [...prefix, ...pair]);
  assert.deepEqual(coverage(withPage, workspace, f.facts()), []);
});
