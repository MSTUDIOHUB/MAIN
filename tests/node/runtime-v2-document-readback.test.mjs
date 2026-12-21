import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const rt = load("src/lib/runtime-v2/index.ts");
const { normalizePreflightResult, buildIntentPreflightPrompt } = load("src/lib/intentPreflight.ts");
const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
const { isNonExecutableDocumentPath } = load("src/lib/projectValidationOptions.ts");
const { runtimeV2DocumentReadback } = load("src/lib/runtime-v2/documentReadback.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { canRuntimeV2RequestConcludeWithProse } = load("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const { rememberRuntimeV2ProviderResult } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { ensureVersionedReadFileResultForModel, formatReadFileWindowForModel } = load("src/lib/readFileWindow.ts");
const { buildRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
const { deriveRuntimeV2ValidationCorrectionWindow } = load("src/store/runtimeV2/executionValidationCorrection.ts");
const { projectFiniteValidationCommands } = load("src/store/runtimeV2/executionProviderContext.ts");
const { turnValidationSummary } = load("src/lib/chat/turnValidationSummary.ts");

const turn = { workspaceKey: "/fixture", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "c", turnId: "t" };
const run = { ...turn, runId: "r", parentRunId: null, attemptId: "a" };
const guide = "Docs/guide.md";
const body = "# Guide\r\n运行 👋\r\nDetails\r\n";
const versionOf = text => "sha256-" + createHash("sha256").update(text).digest("hex");
const version = versionOf(body);
const ready = aggregate => canRuntimeV2RequestConcludeWithProse({ aggregate, requestMode: "validate" });
const terminal = aggregate => runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal });

function admission(objective, documentTargets, extraCaps = [], extra = {}) {
  const semantic = { objective, workType: "implement", answerFormat: "report",
    requiredCapabilities: ["workspace_read", "workspace_write", ...extraCaps],
    forbiddenCapabilities: [], approvalRequiredCapabilities: [] };
  const intent = normalizePreflightResult({ semantic, documentTargets }, "en", undefined, undefined, objective);
  return resolveRuntimeV2ObjectiveAdmission({ runtimeRunIntent: intent.intent, semanticIntent: intent.semantic,
    effectiveCommandDirective: intent.commandDirective, ...extra }, objective);
}

function fixture(targets = [guide], overrides = {}) {
  const admitted = admission("Write the requested guide " + targets.join(" "), targets);
  let state = null;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence,
      at: sequence + 1, eventId: "ev-" + sequence, ...(state ? { run } : {}), ...fields });
  }
  emit("turn.admitted", { turn, strategy: "execute", ...admitted, acceptanceCriteria: [admitted.objective],
    acceptanceEvidenceRequirements: [null], ...overrides });
  emit("run.started", { phase: "acting" });
  function schedule(kind, payload) {
    const idempotencyKey = "cmd-" + state.nextSequence;
    const command = { run, kind, phase: state.phase, idempotencyKey, payload };
    emit("command.scheduled", { command });
    return command;
  }
  function send(extra) {
    const command = schedule("request_model", { mode: state.phase === "acting" ? "execute" : "validate" });
    const result = { toolCalls: [], diagnostics: [], ...extra };
    emit("provider.responded", { idempotencyKey: command.idempotencyKey, result });
    return { command, result };
  }
  function tool(name, args, receipt) {
    const id = "call-" + state.nextSequence;
    send({ toolCalls: [{ name, id, arguments: args }] });
    const { idempotencyKey } = schedule("execute_tool", { toolName: name, toolCallId: id, arguments: args });
    emit("tool.completed", { idempotencyKey, status: "succeeded", evidence: [], effectKind: "observation",
      presentation: { toolName: name, target: args.path || args.command }, ...receipt });
  }
  function write(path = guide, text = body, previousVersion = "deleted", version = versionOf(text)) {
    tool("write_file", { path, content: text }, { effectKind: "workspace_change",
      evidence: [{ id: "m-" + state.nextSequence, kind: "mutation", target: path, version, previousVersion }] });
    if (state.phase === "acting") emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  }
  function read(path = guide, text = body, options = {}, receipt = {}) {
    const version = versionOf(text);
    const content = formatReadFileWindowForModel(path, text, options);
    tool("read_file", { path, view: "source", ...options }, {
      modelContent: ensureVersionedReadFileResultForModel(path, content, version),
      evidence: [{ kind: "source", id: "r-" + state.nextSequence, target: path, version }], ...receipt });
  }
  function check(passed) {
    const authority = rt.resolveRuntimeV2DirectExecuteValidationAuthority({
      aggregate: state, turnId: turn.turnId, objective: state.objective, validationId: "check" });
    const { idempotencyKey } = schedule("execute_validation", { toolName: "run_command",
      arguments: { command: "npm test", cwd: "." }, validationAuthority: authority });
    emit("validation.completed", { idempotencyKey, passed, ...(passed ? {} : { failureKind: "execution_failed" }),
      ...rt.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths), authority,
      evidence: passed ? [{ kind: "validation", id: "check", target: "npm test", version: "ok" }] : [],
      presentation: { toolName: "run_command", target: "npm test", message: passed ? "passed" : "failed" } });
  }
  function instruction(tools = ["read_file", "run_command"]) {
    return buildRuntimeV2DecisionInstruction({
      command: { kind: "request_model", run, payload: { mode: "validate" } }, aggregate: state,
      preferredValidation: "", projectValidationCommands: [], tools: tools.map(name => ({ function: { name } })),
      coverage: [], phaseLanguage: "en", validationCorrection: deriveRuntimeV2ValidationCorrectionWindow(state),
      executionContractAdvance: { required: false }, gameViewInstruction: () => "", structuredActionRequired: false,
      canReportValidation: ready(state),
    }).content;
  }
  return { get state() { return state }, send, tool, write, read, instruction, emit, check };
}

test("preflight records only grounded standalone document goals without changing operation authority", () => {
  assert.match(buildIntentPreflightPrompt({ input: "Write a guide", hasWorkspace: true, language: "en" }).systemPrompt, /documentTargets/);
  assert.deepEqual(admission("Write a guide", [null]).completionRequirement, { kind: "workspace_change", documentTargets: [null] });
  assert.deepEqual(admission("撰写一份 .md 文档", [null]).completionRequirement.documentTargets, [null]);
  assert.deepEqual(admission("Write " + guide, [guide]).completionRequirement.documentTargets, [guide]);
  for (const request of [
    admission("Fix a bug and explain it in " + guide),
    admission("Write a guide", [guide]),
    admission("Write " + guide, ["guide.md"]),
    admission("Write " + guide, [null]),
    admission("请编写「Docs/说明.md」", [null]),
    admission("Write the README", [null]),
    admission("Write a guide", []),
    admission("Write " + guide + " and run the tests", [guide], ["command"]),
    admission("Write " + guide, [guide], ["external_interaction"]),
    admission("Write " + guide, [guide], [], { sourceInvestigationTurnId: "prior" }),
    admission("Write " + guide, [guide], [], { effectiveCommandDirective: { kind: "file_modify", exactCommand: "npm test" } }),
    admission("Write " + guide, [guide], [], { executeAdmission: { acceptanceCriteria: [{ text: "Run tests" }] } }),
  ]) assert.equal(request.completionRequirement.documentTargets, undefined);
});

test("document formats are a guard, including the project role of plain text inputs", () => {
  for (const path of ["note.md", "note.MARKDOWN", "note.rst", "note.adoc", "note.asciidoc", "note.org",
    "docs/README", "CHANGELOG", "CHANGES", "NOTICE", "LICENSE", "AUTHORS", "CONTRIBUTING", "TODO", "README.txt"]) {
    assert.equal(isNonExecutableDocumentPath(path), true, path);
  }
  assert.equal(isNonExecutableDocumentPath("report.txt"), false);
  assert.equal(isNonExecutableDocumentPath("report.txt", true), true);
  for (const path of ["a.ts", "a.py", "a.cs", "a.mdx", "data.csv", "data.tsv", "a.yaml", "sample.prefab", "a.svg", "a.html",
    "a.css", "package.json", "docs/CMakeLists.txt", "ProjectSettings/ProjectVersion.txt", "requirements-dev.txt", "AGENTS.md",
    ".cursor/rules/dev.md", ".MAIN/steering/rule.md", ".MAIN/rules/project.md"]) {
    assert.equal(isNonExecutableDocumentPath(path, true), false, path);
  }
});

test("current document readback releases a full provider conclusion and replays without a fake test pass", () => {
  const f = fixture();
  f.write();
  const tasks = [{ title: "Write", kind: "change", targets: [guide], status: "completed" },
    { title: "Verify", kind: "verify", status: "completed" }];
  f.tool("update_tasks", { tasks }, { modelContent: rt.executeUpdateTurnTasksReceiptJson({ tasks }) });
  assert.equal(ready(f.state), false);
  assert.match(f.instruction(), /read_file.*Docs\/guide.md/);
  assert.doesNotMatch(f.instruction(), /finite validation tool/);
  assert.match(f.instruction(["run_command"]), /finite validation tool/);
  assert.deepEqual(rt.deriveRuntimeV2TurnTasks(f.state).map(task => task.status), ["applied", "in_progress"]);
  f.read(guide, body, { start_line: 1, end_line: 1 });
  assert.equal(ready(f.state), false);
  f.read(guide, body, { start_line: 2, end_line: 3 });
  assert.equal(rt.latestRuntimeV2DirectExecuteValidationSequence(f.state), f.state.nextSequence - 1);
  assert.equal(terminal(f.state), null);
  assert.equal(ready(f.state), true);
  assert.match(f.instruction(), /report the result/);
  assert.equal(rt.deriveRuntimeV2TurnTasks(f.state).at(-1).status, "completed");
  f.tool("run_command", { command: "wc -l " + guide + " && head -c 200 " + guide, cwd: "." },
    { evidence: [{ kind: "tool", target: guide, id: "metadata", version: "info" }] });
  const canReport = ready(f.state);
  assert.equal(canReport, true);
  const answer = "稿".repeat(1339);
  const { command, result } = f.send({ visibleText: answer });
  const live = createRuntimeV2LiveExecutionState();
  assert.equal(rememberRuntimeV2ProviderResult({ live }, result, command, [{}], canReport), undefined);
  assert.equal(live.latestVisibleText, answer);
  for (const state of [f.state, rt.replayRuntimeV2Events(JSON.parse(JSON.stringify(f.state.events)))]) {
    const decision = terminal(state);
    assert.equal(decision?.resultKind, "success");
    assert.equal(decision.finalMarkdown, answer);
    assert.match(decision.resultReason, /完整回读/);
    const facts = rt.deriveRuntimeV2TerminalAcceptanceFacts(state);
    assert.equal(facts.documentReadbackVerified, true);
    assert.equal(facts.automatedValidations.totalCount, 0);
    assert.match(rt.renderRuntimeV2AcceptanceSection(facts, "zh"), /文档核验/);
    assert.doesNotMatch(rt.renderRuntimeV2AcceptanceSection(facts, "zh"), /自动验证/);
    assert.match(rt.renderRuntimeV2AcceptanceSection(facts, "en"), /readbacks/);
    assert.equal(turnValidationSummary(state, "zh")?.label, "文档已回读");
  }
});

test("each named and unnamed document needs its own current version, independently of edit order", () => {
  const f = fixture([guide, "NOTiCE", null]);
  f.write();
  f.read();
  assert.equal(ready(f.state), false);
  f.write("NOTiCE");
  f.read("NOTiCE");
  assert.equal(ready(f.state), false);
  f.write("another.rst");
  assert.deepEqual(runtimeV2DocumentReadback(f.state).pendingTargets, ["another.rst"]);
  f.read("another.rst");
  assert.equal(ready(f.state), true);
  f.write(guide, body + "New", version);
  assert.deepEqual(runtimeV2DocumentReadback(f.state).pendingTargets, [guide]);
  f.read(guide, body + "New");
  assert.equal(ready(f.state), true);
});

test("only post-write, successful, live source windows of the actual bytes and path count", () => {
  const whole = ensureVersionedReadFileResultForModel(guide, body, version);
  for (const receipt of [
    { modelContent: "" }, { modelContent: "ok" }, { modelContent: whole.replace("Guide", "Other") },
    { modelContent: whole.replace(guide, "other.md") }, { modelContent: whole.replace(version, versionOf("old")) },
    { modelContent: whole.slice(0, -3) }, { receiptOrigin: "replayed" }, { status: "failed", failureKind: "execution_failed" },
    { evidence: [] }, { evidence: [{ kind: "source", id: "wrong", target: "other.md", version }] },
    { evidence: [{ kind: "source", id: "old", target: guide, version: versionOf("old") }] },
  ]) {
    const f = fixture();
    f.read();
    f.write();
    f.read(guide, body, {}, receipt);
    assert.equal(ready(f.state), false, JSON.stringify(receipt));
  }
});

test("a fresh complete read supersedes an incomplete receipt and empty EOF pages add no evidence", () => {
  const f = fixture();
  f.write();
  f.read(guide, body, {}, { modelContent: ensureVersionedReadFileResultForModel(guide, body, version).slice(0, -8) });
  assert.equal(ready(f.state), false);
  f.read();
  assert.equal(ready(f.state), true);
  const verifiedAt = rt.latestRuntimeV2DirectExecuteValidationSequence(f.state);
  f.read(guide, body, { start_char: Array.from(body).length });
  assert.equal(rt.latestRuntimeV2DirectExecuteValidationSequence(f.state), verifiedAt);
});

test("another named deliverable, a checklist target or a stronger acceptance criterion stays outstanding", () => {
  const missing = fixture([guide, "README"]);
  missing.write();
  missing.write("other.md");
  missing.read();
  missing.read("other.md");
  assert.equal(ready(missing.state), false);
  missing.check(true);
  assert.equal(ready(missing.state), false, "an unrelated project pass must not discharge the missing README");
  assert.match(missing.instruction(), /Missing deliveries.*README/);
  const complete = fixture();
  complete.write();
  complete.check(true);
  assert.equal(ready(complete.state), true, "a real check remains an alternative to readback");
  const pending = fixture();
  pending.write();
  const tasks = [{ title: "Finish release notes", kind: "change", targets: ["CHANGELOG"], status: "pending" }];
  pending.tool("update_tasks", { tasks }, { modelContent: rt.executeUpdateTurnTasksReceiptJson({ tasks }) });
  pending.read();
  assert.equal(ready(pending.state), false);
  const unknown = fixture([guide], { completionRequirement: { kind: "workspace_change" } });
  unknown.write();
  unknown.read();
  assert.match(unknown.instruction(), /assert expected file contents/);
  assert.doesNotMatch(unknown.instruction(), /delivered prose/);
});

test("stronger goals, unknown scope, mixed edits, failed checks and drift keep the original acceptance gate", () => {
  for (const overrides of [
    { completionRequirement: { kind: "workspace_change" } },
    { acceptanceCriteria: ["Also run the documentation build"] },
    { desktopValidationRequested: true }, { acceptanceEvidenceRequirements: ["behavioral"] },
    { acceptanceEvidenceRequirements: ["interaction"] }, { acceptanceEvidenceRequirements: ["static"] },
    { completionRequirement: { kind: "requested_operation", channel: "command", exactCommand: "npm test" } },
    ...["requireUnityEditor", "editorDiagnostics", "waitForEditorVerification", "repairCompilation"].map(key =>
      ({ completionRequirement: { kind: "workspace_change", documentTargets: [guide], [key]: true } })),
  ]) {
    const f = fixture([guide], overrides);
    f.write();
    f.read();
    assert.equal(ready(f.state), false, JSON.stringify(overrides));
  }
  for (const action of [
    f => f.write("unknown.ts", body, "deleted", null),
    f => f.write("a.ts"), f => f.write("data.csv"), f => f.write("old.md", "", version, "deleted"),
    f => f.read(guide, "external edit"),
    f => f.emit("guidance.admitted", { text: "Also run the tests", guidanceId: "g" }),
    f => f.tool("run_command", { command: "do-work", cwd: "." }, { effectKind: "external_operation", operationName: "run_command" }),
    f => { f.check(false); f.read(); },
  ]) {
    const f = fixture();
    f.write();
    f.read();
    action(f);
    assert.equal(ready(f.state), false, String(action));
  }
});

test("readback guidance does not replace code checks or recover via unrelated project scripts", () => {
  const f = fixture([null]);
  f.write();
  const context = { runWorkspace: turn.workspaceKey, projectBaselineContext: {
    kind: "project_baseline_context", workspace: { canonicalPath: turn.workspaceKey },
    facts: { scripts: [{ invocation: "npm test", provenance: { path: "package.json", contentHash: version } }] },
  } };
  assert.deepEqual(projectFiniteValidationCommands({ context }, f.state), []);
  f.write("src/main.ts");
  assert.match(f.instruction(), /finite validation tool/);
  assert.doesNotMatch(f.instruction(), /delivered prose/);
  assert.equal(projectFiniteValidationCommands({ context }, f.state).length, 1);
});
