import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { bindIsolatedTestRequest, isolatedTestLines } = load("src/lib/runtime-v2/isolatedTest.ts");
const { isolatedFixtureId } = load("src/lib/runtime-v2/isolatedTestFixture.ts");
const { isolatedTestDiagnostic } = load("src/lib/isolatedTestDiagnostic.ts");
const { isolatedTestStatus } = load("src/lib/isolatedTest.ts");
const turn = { workspaceKey: "/sandbox", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "submit", turnId: "turn" };
const run = { ...turn, runId: "r", parentRunId: null, attemptId: "a" };
const toolName = "run_isolated_test";
const hash = c => "sha256-" + c.repeat(64);
const path = "lib/queue.js";
const main = "qa/probe.js";
const common = { command: "node qa/probe.js", description: "Check empty queue" };
const inputs = { ...common, timeout_ms: 1234, expected_stdout: "true\n", sources: [path],
  files: [{ path: main, content: "let q = makeQ();\nprint(q.size() === 0)" }, { path: "qa/util.js", content: "extra" }] };

function fixture() {
  const events = [];
  const state = { events, turn, run: { identity: run, status: "running" } };
  const append = event => events.push({ sequence: events.length, run, ...event });
  const read = version => append({ type: "tool.completed", status: "succeeded", presentation: { toolName: "read_file" },
    evidence: [{ kind: "source", target: path, version }] });
  function record(args, extra = {}) {
    const request = bindIsolatedTestRequest(state, args);
    const idempotencyKey = "probe-" + events.length;
    const fixtureId = isolatedFixtureId(turn.workspaceKey, run, request);
    append({ type: "command.scheduled", command: { kind: "execute_tool", run, idempotencyKey, payload: { toolName, arguments: args } } });
    append({ type: "tool.completed", idempotencyKey, evidence: [], presentation: { toolName }, status: "failed",
      isolatedTest: { sources: request.sources, fixtureId, outcome: "process_failed", exitCode: 1, sourcesCurrent: true, cleanup: { verified: true } },
      ...extra });
    return fixtureId;
  }
  read(hash("a"));
  return { read, record, state };
}

test("an isolated retry reconstructs only its own temporary inputs and rebinds the latest source versions", () => {
  const f = fixture();
  const first = f.record(inputs);
  const retry = { ...common, retry_from: first, edits: [{ path: main, search_text: "print(", replace_text: "console.log(" }] };
  const second = f.record(retry);
  assert.notEqual(first, second);
  f.record({ ...common, files: [{ path: "other.js", content: "unrelated" }] });
  f.read(hash("b"));
  const restored = JSON.parse(JSON.stringify(f.state));
  const next = bindIsolatedTestRequest(restored, { ...common, retry_from: second,
    files: [{ path: "qa/util.js", content: "edited" }], edits: [{ path: main, search_text: "makeQ()", replace_text: "$&newQueue()" }] });
  assert.deepEqual(next.sources, [{ path, version: hash("b") }]);
  assert.deepEqual(next.files, [{ path: main, content: "let q = $&newQueue();\nconsole.log(q.size() === 0)" },
    { path: "qa/util.js", content: "edited" }]);
  assert.equal(next.expectedStdout, "true\n");
  assert.equal(next.timeoutMs, 1234);
  assert.deepEqual(bindIsolatedTestRequest(restored, { ...common, retry_from: first }).files, inputs.files);
  assert.equal(bindIsolatedTestRequest(restored, { ...common, files: inputs.files }).sources.length, 0);
  assert.throws(() => bindIsolatedTestRequest(restored, common), /files, sources/);
});

test("retry references exclude refused, replayed, foreign and corrupted records or non-unique edits", () => {
  for (const extra of [{ status: "blocked" }, { receiptOrigin: "replayed" }, { run: { ...run, attemptId: "past" } }]) {
    const f = fixture();
    const retry_from = f.record(inputs, extra);
    assert.throws(() => bindIsolatedTestRequest(f.state, { ...common, retry_from }), /Unknown retry_from/);
  }
  const f = fixture();
  const retry_from = f.record(inputs);
  const retry = { ...common, retry_from };
  for (const edits of [[{ path, search_text: "queue", replace_text: "" }], [{ path: main, search_text: "()", replace_text: "x" }],
      [{ path: main, search_text: "unknown", replace_text: "" }]]) {
    assert.throws(() => bindIsolatedTestRequest(f.state, { ...retry, edits }), /temporary file|one exact block/);
  }
  for (const change of [{ attemptId: "b" }, { sessionEpoch: "other" }, { turnId: "next" }]) {
    const state = { ...f.state, run: { status: "running", identity: { ...run, ...change } } };
    assert.throws(() => bindIsolatedTestRequest(state, retry), /Unknown retry_from/);
  }
  assert.throws(() => bindIsolatedTestRequest({ ...f.state, turn: { ...turn, workspaceKey: "/other" } }, retry), /cannot be verified/);
  const changed = structuredClone(f.state);
  changed.events.at(-2).command.payload.arguments.files[0].content = "unexpected change";
  assert.throws(() => bindIsolatedTestRequest(changed, retry), /cannot be verified/);
});

test("local output identifies compiler diagnostics without publishing arbitrary log text or upgrading the result", () => {
  const request = bindIsolatedTestRequest(fixture().state, inputs);
  for (const [file, origin] of [[main, "temporary"], [path, "source"]]) {
    const diagnostic = isolatedTestDiagnostic(request, file + "(26,8): error CS0841: PRIVATE", "workload warning");
    assert.deepEqual(diagnostic, { kind: "compiler", origin, code: "CS0841", path: file, line: 26 });
    assert.doesNotMatch(isolatedTestStatus({ outcome: "process_failed", diagnostic, cleanup: { verified: true } }, "en", true), /PRIVATE|removed/);
  }
  assert.deepEqual(isolatedTestDiagnostic(request, "CSC : error CS2001: PRIVATE", ""), { kind: "compiler", code: "CS2001" });
  assert.equal(isolatedTestDiagnostic(request, "FAIL a check", "").kind, "failure_reported");
  assert.equal(isolatedTestDiagnostic(request, "", "Stack overflow.\n at f()").kind, "stack_overflow");
  assert.equal(isolatedTestDiagnostic(request, "ALL PASS", "workload warning"), undefined);
});

test("history groups attempts by actual scope, keeps earlier failures, stale versions and unconfirmed cleanup", () => {
  const base = { sources: [{ path, version: hash("a") }], sourcesCurrent: true, current: true,
    exitCode: 0, outcome: "exited_zero", cleanup: { verified: true } };
  const history = [
    { ...base, sources: [{ path, version: hash("b") }], current: false },
    { ...base, outcome: "process_failed", exitCode: 1, cleanup: { verified: false } },
    { ...base, outcome: "output_mismatch" }, base, base,
    { ...base, sources: [], outcome: "output_matched" },
  ];
  for (const language of ["zh", "en"]) {
    const lines = isolatedTestLines(history, language);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /版本已失效|stale version/);
    assert.match(lines[1], /共 4 次|4 attempts/);
    assert.match(lines[1], /清理未确认|cleanup unconfirmed/);
    assert.match(lines[1], /输出与预期不符|output mismatch/);
    assert.match(lines[1], /进程失败|process failed/);
    assert.match(lines[1], /最近一次.*未核对断言|latest attempt.*without a verified assertion/);
    assert.match(lines[2], /仅临时文件|temporary files only/);
  }
});

test("a constant stderr warning cannot erase new local failures and regenerated directories are not evidence of progress", () => {
  const { isolatedFailureSignal } = load("src/lib/isolatedTestDiagnostic.ts");
  const { runtimeV2ValidationEvidenceVersion } = load("src/store/runtimeV2/executionEvidence.ts");
  const request = bindIsolatedTestRequest(fixture().state, inputs);
  const warning = "Workload check unavailable";
  function fingerprint(stdout, stderr = warning) {
    const diagnostic = isolatedTestDiagnostic(request, stdout, stderr);
    const error = isolatedFailureSignal(diagnostic, stdout, stderr);
    return runtimeV2ValidationEvidenceVersion({ error, exitCode: 1 });
  }
  assert.notEqual(fingerprint("CSC : error CS2001: file missing"), fingerprint(main + "(8,7): error CS1061: unknown method"));
  assert.equal(fingerprint("/private/cache/one/" + main + "(8,7): error CS1061: missing"),
    fingerprint("C:\\cache\\two\\" + main + "(8,7): error CS1061: missing"));
  assert.notEqual(fingerprint("FAIL queue reset"), fingerprint("FAIL event dispatch"));
  assert.equal(fingerprint("PASS A\nFAIL queue reset"), fingerprint(warning, "FAIL queue reset"));
});

test("recursive traces retain the original distinct frames and partial final cycle without filling the model window", () => {
  const { compactRecursiveTrace } = load("src/lib/isolatedTestDiagnostic.ts");
  const trace = "Stack overflow.\n   at Start()\n" + "   at Outer()\n   at Inner()\n".repeat(4000) + "   at Outer()\n   at Tail()\n";
  const reduced = compactRecursiveTrace(trace);
  assert.equal(reduced, "Stack overflow.\n   at Start()\n   at Outer()\n   at Inner()\n" +
    "[Previous 2 stack frames repeated 3999 additional times]\n   at Outer()\n   at Tail()\n");
  const unique = "at A\nat B\nat A\nat C\nat B\nOther\nOther";
  assert.equal(compactRecursiveTrace(unique), unique);
});

test("bindIsolatedTestRequest rejects overlapping files with retry_from sources and duplicate sources with actionable paths", () => {
  const f = fixture();
  const first = f.record(inputs);
  assert.throws(
    () => bindIsolatedTestRequest(f.state, { ...common, retry_from: first, files: [{ path, content: "dup" }] }),
    /inherited from retry_from: lib\/queue\.js/,
  );
  assert.throws(
    () => bindIsolatedTestRequest(f.state, { ...common, sources: [path], files: [{ path, content: "dup" }] }),
    /overlap with workspace sources: lib\/queue\.js/,
  );
  assert.throws(
    () => bindIsolatedTestRequest(f.state, { ...common, sources: [path, path] }),
    /Duplicate source path\(s\): lib\/queue\.js/,
  );
});
