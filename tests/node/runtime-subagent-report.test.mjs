import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();
const ipcStub = {
  shellPermissionPreflight: async () => {
    throw new Error("Unexpected preflight");
  },
};

function loadWorkspaceTs(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (normalizedPath === path.join(workspaceRoot, "src/lib/ipc.ts")) {
    return ipcStub;
  }
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const output = ts.transpileModule(fs.readFileSync(normalizedPath, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const localRequire = createRequire(normalizedPath);
  new Function("exports", "module", "require", output)(
    module.exports,
    module,
    (specifier) => {
      if (specifier.startsWith(".")) {
        const basePath = path.resolve(path.dirname(normalizedPath), specifier);
        for (const candidate of [
          basePath,
          `${basePath}.ts`,
          `${basePath}.tsx`,
          path.join(basePath, "index.ts"),
        ]) {
          if (/\.tsx?$/.test(candidate) && fs.existsSync(candidate)) {
            return loadWorkspaceTs(candidate);
          }
        }
      }
      return localRequire(specifier);
    },
  );
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

function loadTs(relativePath, mocks = {}) {
  const source = fs.readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  new Function("exports", "module", "require", output)(module.exports, module, (specifier) => {
    if (Object.hasOwn(mocks, specifier)) return mocks[specifier];
    throw new Error(`Unexpected runtime dependency: ${specifier}`);
  });
  return module.exports;
}

const contractsApi = loadTs("src/lib/runtime/contracts.ts");
const reportApi = loadTs("src/lib/runtime/subagentReport.ts", { "./contracts": contractsApi });
const handoffApi = loadWorkspaceTs("src/lib/runtime/subagentHandoff.ts");
const subagentApi = loadTs("src/lib/runtime/subagents.ts", { "./contracts": contractsApi });
const evidence = Array.from({ length: 35 }, (_, index) => ({
  id: `child:source:E${index + 1}`,
  kind: "subagent",
  target: `Documentation/source-${index + 1}.md`,
  version: `observed-${index + 1}`,
}));

test("ordinary child reports preserve the complete final and every cited receipt", () => {
  const summary = [
    "Project category one. ".repeat(220),
    ...evidence.map((item) => `${item.target}: confirmed (${item.id}).`),
    "TAIL: this is still a prototype, not a released product.",
  ].join("\n");
  const report = reportApi.compileRuntimeV2SubagentTextReport({ summary, evidence });
  assert.equal(report.summary, summary);
  assert.equal(report.findings[0].statement, summary);
  assert.deepEqual(report.findings[0].evidenceIds, evidence.map((item) => item.id));
  assert.equal(reportApi.validateRuntimeV2SubagentReport({ report, evidence }), true);
});

test("structured reports preserve long statements, all findings and unresolved items", () => {
  const draft = {
    summary: "summary ".repeat(650).trim(),
    findings: evidence.map((item) => ({
      statement: `${item.target}: ${"finding ".repeat(350)}`.trim(),
      evidence_ids: evidence.map((source) => source.id),
    })),
    unresolved: evidence.map((item) => `${item.target}: ${"uncertainty ".repeat(130)}`.trim()),
  };
  const report = reportApi.compileRuntimeV2SubagentReport({ draft, evidence });
  assert.equal(report.summary, draft.summary);
  assert.deepEqual(report.findings, draft.findings.map((finding) => ({
    statement: finding.statement, evidenceIds: finding.evidence_ids,
  })));
  assert.deepEqual(report.unresolved, draft.unresolved);
  assert.equal(reportApi.validateRuntimeV2SubagentReport({ report, evidence }), true);
});

test("report validation ignores persisted object key order while rejecting noncanonical content and extra fields", () => {
  const report = reportApi.compileRuntimeV2SubagentTextReport({
    summary: `Confirmed (${evidence[0].id}).`, evidence,
  });
  const sorted = JSON.parse(JSON.stringify(report), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1))
      : value
  );
  assert.deepEqual(Object.keys(sorted), ["findings", "schemaVersion", "summary", "unresolved"]);
  assert.deepEqual(Object.keys(sorted.findings[0]), ["evidenceIds", "statement"]);
  assert.equal(reportApi.validateRuntimeV2SubagentReport({ report: sorted, evidence }), true);
  for (const invalid of [
    { ...sorted, unexpected: true },
    { ...sorted, unexpected: undefined },
    { ...sorted, findings: [{ ...sorted.findings[0], unexpected: true }] },
    { ...sorted, findings: [{ ...sorted.findings[0], evidenceIds: ["invented-id"] }] },
    { ...sorted, findings: [{ ...sorted.findings[0], evidenceIds: [evidence[0].id, evidence[0].id] }] },
    { ...sorted, unresolved: new Array(1) },
    { ...sorted, summary: ` ${sorted.summary}` },
  ]) assert.equal(reportApi.validateRuntimeV2SubagentReport({ report: invalid, evidence }), false);
});

test("invalid evidence and findings beyond the former array cutoffs are rejected", () => {
  assert.throws(() => reportApi.compileRuntimeV2SubagentReport({
    evidence,
    draft: {
      summary: "No unknown citation may disappear during compilation.",
      findings: [{ statement: "finding", evidence_ids: [
        ...evidence.slice(0, 24).map((item) => item.id), "invented-id",
      ] }],
      unresolved: [],
    },
  }), /evidence_unknown/);
  assert.throws(() => reportApi.compileRuntimeV2SubagentReport({
    evidence,
    draft: {
      summary: "No invalid finding may disappear during compilation.",
      findings: [
        ...evidence.slice(0, 32).map((item) => ({ statement: "finding", evidence_ids: [item.id] })),
        { statement: "invalid tail", evidence_ids: ["invented-id"] },
      ],
      unresolved: [],
    },
  }), /evidence_unknown/);
});

test("ordinary final paths bind only to exact, unambiguous observed source receipts", () => {
  const sources = [
    { ...evidence[0], target: "ArtSource/无主之誓/素材说明.md" },
    { ...evidence[1], target: "Documentation/design notes.md" },
    ...evidence.slice(2, 5),
  ];
  const summary = sources.map((item) => `Confirmed from \`${item.target}\`.`).join("\n");
  const report = reportApi.compileRuntimeV2SubagentTextReport({
    summary, evidence: sources, sourceEvidence: sources,
  });
  assert.deepEqual(report.findings[0].evidenceIds, sources.map((item) => item.id));
  assert.equal(report.summary, summary);
  assert.equal(reportApi.validateRuntimeV2SubagentReport({ report, evidence: sources }), true);
});

test("each tagged finding must cite its own evidence instead of borrowing the whole review's sources", () => {
  const sources = evidence.slice(0, 2);
  const compile = summary => reportApi.compileRuntimeV2SubagentTextReport({
    summary, evidence: sources, sourceEvidence: sources,
  });
  const first = `[ADVISORY] ${sources[0].target}:12 Check the default.`;
  const second = `[BLOCKING] ${sources[1].id} Missing required value.`;
  assert.deepEqual(compile(first + "\n" + second).findings.map(item => item.evidenceIds),
    [[sources[0].id], [sources[1].id]]);
  assert.throws(() => compile(first + "\n[BLOCKING] Missing value (child:unknown:E9)."), /finding_incomplete:1/);
  assert.throws(() => compile(sources[0].target + "\n[ADVISORY] An unsupported note."), /finding_incomplete:0/);
});

test("path citations do not match basenames, larger paths, extensions or unobserved sources", () => {
  const source = { ...evidence[0], target: "src/main.js" };
  for (const summary of [
    "Confirmed main.js.",
    "Confirmed archive/src/main.js.",
    "Confirmed $src/main.js.",
    "Confirmed 🚀src/main.js.",
    "Confirmed src/main.js$.",
    "Confirmed src/main.js🚀.",
    "Confirmed 中文src/main.js.",
    "Confirmed src/main.js.map.",
    "Confirmed src/main.js/child.",
    "Confirmed src.",
    "Confirmed src/unread.js.",
  ]) {
    assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
      summary, evidence: [source], sourceEvidence: [source],
    }), /finding_incomplete/, summary);
  }
  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed src/main.js.", evidence: [source],
  }), /finding_incomplete/, "a generic observation is not proof of source origin");
  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed src/unread.js.", evidence: [source],
    sourceEvidence: [{ ...source, target: "src/unread.js" }],
  }), /finding_incomplete/, "a caller cannot change the target of an existing id");
});

test("path citations use explicit text and Markdown delimiters while preserving terminal punctuation", () => {
  const source = { ...evidence[0], target: "src/main.js" };
  for (const summary of [
    "Confirmed src/main.js.",
    "Confirmed src/main.js, with the relevant observation.",
    "Confirmed src/main.js。",
    "Confirmed src/main.js!",
    "Confirmed `src/main.js`.",
    "Confirmed \"src/main.js\".",
    "Confirmed “src/main.js”。",
    "Confirmed (src/main.js).",
    "Confirmed 【src/main.js】。",
    "Confirmed [source](src/main.js).",
    "Confirmed <src/main.js>.",
    "来源：src/main.js。",
    "来源：src/main.js，结论仍由父代理核对。",
  ]) {
    const report = reportApi.compileRuntimeV2SubagentTextReport({
      summary, evidence: [source], sourceEvidence: [source],
    });
    assert.deepEqual(report.findings[0].evidenceIds, [source.id], summary);
  }
});

test("unversioned, mixed-unversioned and inherited-only paths keep the exact id channel", () => {
  const first = { ...evidence[0], target: "src/main.js" };
  const unversioned = { ...evidence[1], target: "src/main.js", version: null };
  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed src/main.js.", evidence: [first, unversioned], sourceEvidence: [first, unversioned],
  }), /RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0/);
  const report = reportApi.compileRuntimeV2SubagentTextReport({
    summary: `Confirmed src/main.js (${first.id}).`, evidence: [first, unversioned], sourceEvidence: [first, unversioned],
  });
  assert.deepEqual(report.findings[0].evidenceIds, [first.id]);
  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed src/main.js.", evidence: [unversioned], sourceEvidence: [unversioned],
  }), /RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0/);
  const inherited = { ...first, kind: "source" };
  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed src/main.js.", evidence: [], inheritedEvidence: [inherited],
  }), /RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0/, "kind=source alone does not establish read_file origin");
  const inheritedReport = reportApi.compileRuntimeV2SubagentTextReport({
    summary: `Confirmed (parent:${inherited.id}).`, evidence: [], inheritedEvidence: [inherited],
  });
  assert.deepEqual(inheritedReport.findings[0].evidenceIds, [inherited.id]);
});

test("a short child citation cannot attach unrelated parent evidence with the same ordinal", () => {
  const child = { ...evidence[0], id: "child:job:E2", target: "src/child.js" };
  const parent = { ...evidence[0], id: "E2", target: "src/other.js" };
  const cite = (summary) => reportApi.compileRuntimeV2SubagentTextReport({
    summary, evidence: [child], inheritedEvidence: [parent], sourceEvidence: [child],
  }).findings[0].evidenceIds;
  assert.deepEqual(cite("src/child.js (E2)"), [child.id]);
  assert.deepEqual(cite("child:job:E2"), [child.id]);
  assert.deepEqual(cite("src/child.js (parent:E2)"), [child.id, parent.id]);
  assert.deepEqual(cite("See parent:E2."), [parent.id]);
  assert.throws(() => cite("See E2."), /finding_incomplete/);
});

test("path compilation delivers real ids but parent adoption still requires explicit use", () => {
  const source = evidence[0];
  const report = reportApi.compileRuntimeV2SubagentTextReport({
    summary: `Confirmed from ${source.target}.`, evidence: [source], sourceEvidence: [source],
  });
  const providerEvent = (visibleText) => ({
    type: "provider.responded",
    result: { visibleText, commentary: [], toolCalls: [] },
  });
  assert.deepEqual(handoffApi.referencedRuntimeV2SubagentEvidenceIds({
    sourceEvent: providerEvent(report.summary), evidenceIds: [source.id],
  }), []);
  assert.deepEqual(handoffApi.referencedRuntimeV2SubagentEvidenceIds({
    sourceEvent: providerEvent(`I rely on (${source.id}).`), evidenceIds: [source.id],
  }), [source.id]);
});

test("child takeover wording describes evidence and ownership without report protocol details", () => {
  for (const sourceEvidence of [[], evidence.slice(0, 1)]) {
    const summary = subagentApi.runtimeV2SubagentFailureSummary({
      canceled: false, deadlineExceeded: false, evidence: sourceEvidence,
    });
    assert.doesNotMatch(summary, /结构化报告/);
    assert.match(summary, /带来源的可核验结论/);
    if (sourceEvidence.length) assert.match(summary, /主体接管/);
    else assert.match(summary, /没有形成可交接的证据/);
  }
});

test("truncated child summaries identify the output limit and retained evidence in both languages", () => {
  const summary = (language, evidence) => subagentApi.runtimeV2SubagentFailureSummary({
    canceled: false, deadlineExceeded: false, reasonCode: "output_truncated", language, evidence,
  });
  assert.match(summary("zh", []), /输出上限.*未能提交完整结论.*没有形成可交接的证据/);
  assert.match(summary("en", []), /output limit.*No evidence was retained/);
  for (const language of ["zh", "en"]) {
    const text = summary(language, evidence.slice(0, 1));
    assert.match(text, language === "zh" ? /输出上限.*保留 1 条证据/ : /output limit.*retained 1 piece of evidence/);
    assert.ok(text.includes(evidence[0].target));
    assert.doesNotMatch(text, /采纳|重试|adopt|retried/i);
  }
});

test("reasoning timeout child summaries distinguish internal reasoning timeout from output truncation in both languages", () => {
  const summary = (reasonCode, language, items) => subagentApi.runtimeV2SubagentFailureSummary({
    canceled: false, deadlineExceeded: false, reasonCode, language, evidence: items,
  });

  const zhZero = summary("reasoning_timeout", "zh", []);
  const enZero = summary("reasoning_timeout", "en", []);
  assert.match(zhZero, /思考超时.*请求已被中止.*没有形成可交接的证据/);
  assert.doesNotMatch(zhZero, /输出上限/);
  assert.notEqual(zhZero, summary("output_truncated", "zh", []));
  assert.match(enZero, /timed out during internal reasoning.*No evidence was retained/);
  assert.doesNotMatch(enZero, /output limit/i);
  assert.notEqual(enZero, summary("output_truncated", "en", []));

  for (const language of ["zh", "en"]) {
    const one = summary("reasoning_timeout", language, evidence.slice(0, 1));
    assert.match(
      one,
      language === "zh"
        ? /思考超时.*保留 1 条证据/
        : /timed out during internal reasoning.*retained 1 piece of evidence/,
    );
    assert.ok(one.includes(evidence[0].target));
    assert.doesNotMatch(one, language === "zh" ? /输出上限/ : /output limit/i);
    assert.doesNotMatch(one, /采纳|重试|adopt|retried/i);
    assert.notEqual(one, summary("output_truncated", language, evidence.slice(0, 1)));

    const two = summary("reasoning_timeout", language, evidence.slice(0, 2));
    assert.match(
      two,
      language === "zh"
        ? /思考超时.*保留 2 条证据/
        : /timed out during internal reasoning.*retained 2 pieces of evidence/,
    );
    assert.ok(two.includes(evidence[0].target));
    assert.ok(two.includes(evidence[1].target));
    assert.notEqual(two, summary("output_truncated", language, evidence.slice(0, 2)));
  }
});

test("parent adoption accepts sentence punctuation but never an extended evidence id", () => {
  const id = "child:source:E1";
  const referenced = (visibleText) => handoffApi.referencedRuntimeV2SubagentEvidenceIds({
    sourceEvent: {
      type: "provider.responded", result: { visibleText, commentary: [], toolCalls: [] },
    },
    evidenceIds: [id],
  });
  assert.deepEqual(referenced(`I rely on ${id}.`), [id]);
  assert.deepEqual(referenced(`I rely on “${id}”.`), [id]);
  for (const longer of [`${id}0`, `${id}.other`, `${id}/other`, `${id}-other`]) {
    assert.deepEqual(referenced(`I rely on ${longer}.`), [], longer);
  }
});

test("handoff delivers every real receipt beyond sixty-four without permitting invented ids", () => {
  const ids = Array.from({ length: 70 }, (_, index) => `child:many:E${index + 1}`);
  const completion = {
    type: "subagent.completed", jobId: "child-many",
    evidence: ids.map((id) => ({ id, kind: "subagent", target: "src/main.js", version: "v1" })),
  };
  const state = { subagents: [{ id: "child-many" }], events: [completion] };
  const delivery = {
    type: "subagent.handoff_delivered", jobId: "child-many",
    contextEntryId: "child:child-many", evidenceIds: ids,
  };
  assert.equal(handoffApi.isValidRuntimeV2SubagentHandoffDelivery({ state, event: delivery }), true);
  assert.equal(handoffApi.isValidRuntimeV2SubagentHandoffDelivery({
    state, event: { ...delivery, evidenceIds: [...ids, "invented-id"] },
  }), false);
});

test("handoff applies all explicitly used receipts beyond sixty-four and rejects ungrounded use", () => {
  const ids = Array.from({ length: 70 }, (_, index) => `child:many:E${index + 1}`);
  const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  const delivery = { type: "subagent.handoff_delivered", run, jobId: "child-many", evidenceIds: ids, sequence: 1 };
  const source = {
    type: "provider.responded", eventId: "parent-use", sequence: 2, run,
    result: { visibleText: ids.map((id) => `(${id})`).join(" "), commentary: [], toolCalls: [] },
  };
  const state = { run: { identity: run }, events: [delivery, source] };
  const drafts = handoffApi.runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent: source });
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].evidenceIds, ids);
  assert.equal(handoffApi.isValidRuntimeV2SubagentHandoffApplication({ state, event: drafts[0] }), true);
  assert.equal(handoffApi.isValidRuntimeV2SubagentHandoffApplication({
    state, event: { ...drafts[0], evidenceIds: [...ids, "invented-id"] },
  }), false);
  const unreferenced = { ...source, result: { ...source.result, visibleText: "Delivered sources alone do not prove use." } };
  assert.deepEqual(handoffApi.runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent: unreferenced }), []);
});

test("multi-chunk read_file receipts attach all chunk evidence ids across line anchors and Markdown delimiters", () => {
  const chunks = [
    { id: "child:chunk:E1", kind: "subagent", target: "src/main.js", version: "chunk-hash-1" },
    { id: "child:chunk:E2", kind: "subagent", target: "src/main.js", version: "chunk-hash-2" },
    { id: "child:chunk:E3", kind: "subagent", target: "src/main.js", version: "chunk-hash-3" },
  ];
  const expectedIds = chunks.map((item) => item.id);
  for (const summary of [
    "Confirmed behavior in src/main.js.",
    "Confirmed behavior at src/main.js:42.",
    "See src/main.js:42",
    "Confirmed in src/main.js:10-20, which parses the payload.",
    "Confirmed in src/main.js#L15.",
    "Confirmed in src/main.js#L12-L34.",
    "Confirmed in **src/main.js**.",
    "Confirmed in **src/main.js:42**.",
    "| File | Status |\n| --- | --- |\n|src/main.js|verified|",
    "| File | Range |\n| --- | --- |\n| src/main.js:10-20 | ok |",
    "| File |\n| --- |\n|**src/main.js#L15**|",
  ]) {
    const report = reportApi.compileRuntimeV2SubagentTextReport({
      summary,
      evidence: chunks,
      sourceEvidence: chunks,
    });
    assert.deepEqual(report.findings[0].evidenceIds, expectedIds, summary);
    assert.equal(reportApi.validateRuntimeV2SubagentReport({ report, evidence: chunks }), true, summary);
  }

  for (const invalidSummary of [
    "Uncited summary without path or evidence id.",
    "Invalid suffix src/main.js:42foo.",
    "Invalid extension src/main.js:42.map.",
    "Incomplete range src/main.js:42-.",
    "Incomplete fragment src/main.js#L.",
    "Unknown fragment src/main.js#section.",
  ]) {
    assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
      summary: invalidSummary,
      evidence: chunks,
      sourceEvidence: chunks,
    }), /RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0/, invalidSummary);
  }

  assert.throws(() => reportApi.compileRuntimeV2SubagentTextReport({
    summary: "Confirmed behavior at src/main.js:42.",
    evidence: chunks,
  }), /RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0/, "multi-chunk non-read_file observations cannot resolve by path");
});

function createRunnerFixture({
  taskKind = "explore",
  allowedPaths = ["src/main.js"],
  inheritedEvents = null,
} = {}) {
  const childProvider = loadWorkspaceTs(path.join(workspaceRoot, "src/store/runtime/executionSubagentProvider.ts"));
  const executor = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
  const { startRuntimeV2Child } = loadWorkspaceTs(path.join(workspaceRoot, "src/store/runtime/executionSubagentRunner.ts"));
  const { createRuntimeV2LiveExecutionState } = loadWorkspaceTs(path.join(workspaceRoot, "src/store/runtime/executionTypes.ts"));

  let idCounter = 0;
  const events = [];
  const state = {
    config: {},
    currentTurnExecutionConsent: { turnId: "turn-1", granted: true },
    autoApproveTools: false,
    autoApproveToolScopes: [],
    approvedShellPermissionRules: [],
    approvedLocalFileReadPaths: [],
    taskFlow: [],
    runtimeEvents: [],
    ...(inheritedEvents ? { runtimeV2Checkpoints: { "turn-1": inheritedEvents } } : {}),
  };
  const ports = {
    get: () => state,
    set: (value) => Object.assign(state, typeof value === "function" ? value(state) : value),
    live: createRuntimeV2LiveExecutionState(),
    context: {
      turnId: "turn-1",
      runWorkspace: "/fixture",
      runSessionKey: "/fixture:1",
      runtimeRunIntent: taskKind === "review" ? "review" : "explore",
      phaseLanguage: "en",
      approvalRequiredCapabilities: [],
      capabilityRestrictions: [],
    },
    now: () => 1_000,
    nextId: (prefix) => `${prefix}-${++idCounter}`,
    logStoreEvent: (type, payload) => {
      events.push({ type, payload });
    },
  };
  const job = {
    id: "job-repair",
    parentRunId: "run-parent",
    scopeKey: "scope-main",
    taskKind,
    accessMode: "read",
    allowedPaths,
    objective: "Inspect src/main.js and report findings.",
    run: {
      sessionKey: "/fixture:1",
      sessionEpoch: "epoch-1",
      turnId: "turn-1",
      runId: "child-run-1",
      parentRunId: "run-parent",
      attemptId: "attempt-1",
    },
  };
  return { childProvider, executor, startRuntimeV2Child, ports, job, events };
}

test("child resource interruptions preserve the specific admission or provider cause through join and replay", async () => {
  const lane = loadWorkspaceTs("src/lib/modelLaneCoordinator.ts");
  const runtime = loadWorkspaceTs("src/lib/runtime/index.ts");
  const { createRuntimeV2SchedulerPort } = loadWorkspaceTs("src/store/runtime/executionSchedulerPort.ts");
  const acquire = lane.acquireModelLane;
  try {
    for (const [cause, reason, expected, wording] of [
      ["memory", "memory_reserve", "memory_reserve", /可用内存.*预留.*未发送/],
      ["memory", "memory_probe_unavailable", "memory_probe_unavailable", /无法.*可用内存.*未发送/],
      ["memory", "memory_pressure_warning", "memory_pressure_warning", /系统.*内存压力警告.*未发送/],
      ["memory", "memory_pressure_critical", "memory_pressure_critical", /系统.*内存压力严重.*未发送/],
      ["memory", "critical memory threshold", "critical_memory_threshold", /本机内存压力.*临界/],
      ["memory", "provider memory allocation failed", "provider_memory_allocation_failed", /模型服务.*分配内存失败/],
      ["provider_capacity", "provider concurrency limit", "provider_concurrency_limit", /模型服务.*并发.*频率/],
      ["provider_capacity", "lane_full", "lane_full", /并发名额.*未发送/],
      ["memory", "private vendor response", undefined, /内存/],
    ]) {
      const f = createRunnerFixture();
      f.ports.context.phaseLanguage = "zh";
      f.ports.get().config = { activeProfile: "local", local: { provider: "fixture", model: "fixture", endpoint: "http://localhost/v1" } };
      lane.acquireModelLane = async () => { throw new lane.ModelLaneResourceInterruption(cause, reason); };
      const run = { ...f.job.run, runId: f.job.parentRunId, parentRunId: null };
      const turn = { workspaceKey: "/fixture", sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch,
        clientSubmissionId: "test", turnId: run.turnId };
      const { jobs } = runtime.scheduleRuntimeV2Subagents({
        parentRun: run, candidates: [f.job], maxActiveJobs: 1, requestedAt: 2, nextId: () => f.job.id,
      });
      const signal = new AbortController().signal;
      f.ports.live.childRuns.set(f.job.id, f.startRuntimeV2Child(f.ports, jobs[0], signal));
      const scheduler = createRuntimeV2SchedulerPort(f.ports);
      const joined = await scheduler.execute({
        command: { kind: "join_subagents", run, payload: { jobIds: [f.job.id] } }, scheduledSubagents: jobs, signal,
      });
      const completion = joined.find(event => event.type === "subagent.completed");
      assert.equal(completion.status, "degraded");
      assert.equal(completion.resourceInterruption, cause);
      assert.equal(completion.resourceInterruptionReason, expected);
      assert.match(completion.summary, wording);
      assert.doesNotMatch(JSON.stringify([joined, f.events]), /private vendor response|SUBAGENT_MEMORY_PRESSURE_DEGRADED/);
      const interruption = f.events.find(event => event.type === "runtime_v2_subagent_resource_interrupted");
      assert.equal(interruption.payload.reason, expected ?? null);
      const log = f.events.find(event => event.type === "runtime_v2_subagent_joined");
      assert.equal(log.payload.resourceInterruptionReason, expected);
      const events = [
        { type: "turn.admitted", turn, strategy: "execute", objective: "Review source", constraints: [], acceptanceCriteria: [] },
        { type: "run.started", run, phase: "observing" },
        { type: "subagents.scheduled", run, maxActiveSubagents: 1, jobs },
        ...joined,
      ].map((event, sequence) => ({ ...event, sequence, eventId: `test-${sequence}`, at: sequence + 1, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION }));
      const aggregate = runtime.replayRuntimeV2Events(events);
      const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
      const persisted = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ [turn.turnId]: checkpoint })));
      const replayed = runtime.normalizeRuntimeV2Checkpoint(persisted[turn.turnId], turn).aggregate;
      assert.equal(replayed.subagents[0].summary, completion.summary);
      assert.equal(replayed.events.find(event => event.type === "subagent.completed").resourceInterruptionReason, expected);
    }
  } finally {
    lane.acquireModelLane = acquire;
  }
});

test("a later child request blocked at admission does not erase evidence or imply the child never ran", () => {
  const summary = subagentApi.runtimeV2SubagentFailureSummary({
    canceled: false, deadlineExceeded: false, evidence: evidence.slice(0, 1), language: "en",
    resource: "memory", resourceReason: "memory_probe_unavailable",
  });
  assert.match(summary, /could not check available memory/);
  assert.match(summary, /This child request was not sent/);
  assert.ok(summary.includes(evidence[0].target));
});

test("a child deadline during admission retains the precise memory wait reason", async () => {
  const lane = loadWorkspaceTs("src/lib/modelLaneCoordinator.ts");
  const acquire = lane.acquireModelLane;
  try {
    for (const queueReason of ["memory_reserve", "memory_probe_unavailable", "memory_pressure_warning", "memory_pressure_critical"]) {
      const f = createRunnerFixture();
      f.ports.get().config = { activeProfile: "local", local: { provider: "fixture", model: "fixture", endpoint: "http://localhost/v1" } };
      lane.acquireModelLane = async ({ onDebugEvent }) => {
        onDebugEvent("model_lane_admission", { decision: "queued", queueReason });
        throw new Error("RUNTIME_V2_SUBAGENT_PROVIDER_REQUEST_TIMEOUT");
      };
      const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
      assert.equal(result.resourceInterruptionReason, queueReason);
      assert.match(result.summary, /This child request was not sent/);
    }
  } finally {
    lane.acquireModelLane = acquire;
  }
});

function readSource(id, file, line) {
  return { id, name: "read_file", arguments: { path: file, start_line: line, end_line: line } };
}

for (const fresh of [false, true]) test(`a repeated child observation only ends a batch without progress (new file: ${fresh})`, async t => {
  const f = createRunnerFixture({ allowedPaths: ["src"] });
  const first = "src/main.js";
  const second = "src/next.js";
  const batches = [
    [readSource("a", first, 1)],
    [readSource("b", first, 2)],
    [readSource("c", first, 3), ...(fresh ? [readSource("d", second, 1)] : [])],
  ];
  t.mock.method(f.executor, "executeTool", async (_, args) => `same output for ${args.path}`);
  const model = t.mock.method(f.childProvider, "requestRuntimeV2ChildStep", async () => ({
    diagnostics: [], visibleText: batches.length ? "" : `Verified ${second}.`, toolCalls: batches.shift() ?? [],
  }));
  const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
  assert.equal(result.status, fresh ? "completed" : "degraded");
  assert.equal(model.mock.callCount(), fresh ? 4 : 3);
  assert.equal(f.events.some(item => item.type === "runtime_v2_subagent_closed_observation_loop"), !fresh);
  if (fresh) assert.deepEqual(result.report.findings[0].evidenceIds, [result.evidence[1].id]);
});

test("a child reviewing one source version receives every new window before its report", async t => {
  const f = createRunnerFixture({ taskKind: "review" });
  f.job.scheduleOrigin = contractsApi.RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
  const file = f.job.allowedPaths[0];
  const version = "sha256-" + "c".repeat(64);
  const source = "const first = 1;\nconst second = 2;\nconst last = 3;\n";
  const read = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
  t.mock.method(f.executor, "executeTool", async (_, args) => read.ensureVersionedReadFileResultForModel(
    file, read.formatReadFileWindowForModel(file, source, args), version,
  ));
  let line = 0;
  const visible = [];
  t.mock.method(f.childProvider, "requestRuntimeV2ChildStep", async ({ messages }) => {
    if (line) visible.push(messages.at(-1).content);
    if (++line <= 3) return { diagnostics: [], visibleText: "", toolCalls: [readSource(`line-${line}`, file, line)] };
    return { diagnostics: [], visibleText: `Reviewed ${file}.`, toolCalls: [] };
  });
  const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
  assert.equal(result.status, "completed");
  assert.match(visible[1], /const second = 2/);
  assert.match(visible[2], /const last = 3/);
  assert.deepEqual(result.evidence.map(item => item.version), [version, version, version]);
  assert.deepEqual(result.report.findings[0].evidenceIds, result.evidence.map(item => item.id));
});

test("a child gets a new recovery attempt after reading a missing source", async t => {
  const f = createRunnerFixture({ allowedPaths: ["src"] });
  const limit = { diagnostics: [{ code: "output_truncated" }], toolCalls: [], retryWithoutReasoning: { variant: "native" } };
  const read = file => ({ diagnostics: [], toolCalls: [readSource(file, file, 1)] });
  const responses = [
    read("src/main.js"), limit, read("src/next.js"), limit,
    { diagnostics: [], visibleText: "Verified src/next.js.", toolCalls: [] },
  ];
  t.mock.method(f.executor, "executeTool", async (_, args) => args.path);
  const model = t.mock.method(f.childProvider, "requestRuntimeV2ChildStep", async () => responses.shift());
  const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
  assert.equal(result.status, "completed");
  assert.deepEqual(model.mock.calls.map(c => !!c.arguments[0].retryWithoutReasoning), [false, false, true, false, true]);
});

test("executionSubagentRunner performs 1-shot report repair after multi-chunk read_file and completes", async () => {
  const f = createRunnerFixture();
  const { runtimeV2ChildEvidenceId } = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/runtime/index.ts"));
  const expectedE1 = runtimeV2ChildEvidenceId(f.job, 1);
  const expectedE2 = runtimeV2ChildEvidenceId(f.job, 2);
  const originalRequest = f.childProvider.requestRuntimeV2ChildStep;
  const originalExecute = f.executor.executeTool;
  const requests = [];
  let readChunk = 0;
  f.executor.executeTool = async (name) => {
    assert.equal(name, "read_file");
    readChunk += 1;
    return `chunk-${readChunk}: function handleSaveFile() {}`;
  };
  f.childProvider.requestRuntimeV2ChildStep = async (input) => {
    requests.push(structuredClone(input.messages));
    if (requests.length === 1) {
      return {
        toolCalls: [
          { id: "call-1", name: "read_file", arguments: { path: "src/main.js", start_line: 1, end_line: 20 } },
          { id: "call-2", name: "read_file", arguments: { path: "src/main.js", start_line: 21, end_line: 40 } },
        ],
        diagnostics: [],
        visibleText: "",
      };
    }
    if (requests.length === 2) {
      return {
        toolCalls: [],
        diagnostics: [],
        visibleText: "Found save handler bug in handleSaveFile.",
      };
    }
    return {
      toolCalls: [],
      diagnostics: [],
      visibleText: "Found save handler bug in **src/main.js:10-20**.",
    };
  };

  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "completed");
    assert.equal(result.summary, "Found save handler bug in **src/main.js:10-20**.");
    assert.deepEqual(result.report?.findings[0]?.evidenceIds, [
      expectedE1,
      expectedE2,
    ]);
    assert.equal(requests.length, 3);
    const repairMessages = requests[2].slice(-2);
    assert.deepEqual(repairMessages[0], {
      role: "assistant",
      content: "Found save handler bug in handleSaveFile.",
    });
    assert.equal(repairMessages[1].role, "user");
    assert.match(repairMessages[1].content, /without calling new tools/i);
    assert.equal(repairMessages[1].content.match(/src\/main\.js/g)?.length, 1);
    assert.doesNotMatch(repairMessages[1].content, /Available evidence IDs:/);

    const repairEvent = f.events.find((item) => item.type === "runtime_v2_subagent_report_repair_requested");
    assert.deepEqual(repairEvent?.payload, {
      turnId: "turn-1",
      runId: "child-run-1",
      jobId: "job-repair",
      evidenceCount: 2,
      reason: "RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:0",
    });
    assert.equal(
      f.events.some((item) => item.type === "runtime_v2_subagent_report_rejected"),
      false,
    );
  } finally {
    f.childProvider.requestRuntimeV2ChildStep = originalRequest;
    f.executor.executeTool = originalExecute;
  }
});

test("Cloud thinking child preserves provider tool IDs, handles tool-free final report without orphaned tool calls, and stops after a rejected continuation", async () => {
  const f = createRunnerFixture();
  const model = "deepseek-v4-pro";
  f.ports.get().config = { activeProfile: "cloud", cloudServers: [], cloud: { provider: "OpenAI", endpoint: "https://api.deepseek.com/v1", model, apiKey: "fixture" } };
  const streaming = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
  const { projectOpenAiChatHistory, resolveOpenAiChatConnectionIdentity } = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/openAiChatReplay.ts"));
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = f.executor.executeTool;
  const connectionIdentity = resolveOpenAiChatConnectionIdentity({
    baseUrl: "https://api.deepseek.com/v1", apiKey: "fixture", apiProtocol: "openai", apiFormat: "chat_completions", provider: "OpenAI",
  });
  const replay = {
    connectionIdentity,
    model,
    content: null,
    reasoningContent: "Keep  whitespace between fragments.\n",
    toolCalls: [{ id: "provider-call", name: "read_file", arguments: '{ "path": "src/main.js" }' }],
  };
  let calls = 0;
  let reads = 0;
  streaming.streamChatCompletion = async (messages, settings, _callbacks, _signal, offeredTools) => {
    assert.equal(settings.model, model);
    if (++calls === 1) return { content: "", toolCalls: replay.toolCalls, providerAssistantReplay: replay, protocolViolation: null };
    const result = messages.find(message => message.role === "tool");
    assert.notEqual(result.tool_call_id, "provider-call", "local call IDs stay scoped to the child");
    assert.equal(result.providerToolCallId, "provider-call");
    const wire = projectOpenAiChatHistory(messages, {
      connectionIdentity, model, nativeTools: offeredTools.length > 0, includeReasoning: true, mapMessage: message => ({ role: message.role, content: message.content }),
    });
    const assistant = wire.findIndex(message => message.reasoning_content === replay.reasoningContent);
    assert.equal(wire[assistant].content, null);
    assert.equal(wire[assistant].tool_calls[0].function.arguments, replay.toolCalls[0].arguments);
    assert.equal(wire[assistant + 1].tool_call_id, "provider-call");
    assert.match(wire[assistant + 1].content, /retained source/);
    const toolFreeWire = projectOpenAiChatHistory(messages, {
      connectionIdentity, model, nativeTools: false, includeReasoning: true, mapMessage: message => ({ role: message.role, content: message.content }),
    });
    assert.equal(toolFreeWire.some(message => message.role === "tool" || Boolean(message.tool_calls)), false);
    assert.match(toolFreeWire.find(message => message.role === "user" && String(message.content).includes("retained source")).content, /\[Historical read_file tool observation\./);
    throw new Error('HTTP 400: {"error":{"code":"invalid_request_error"}}');
  };
  f.executor.executeTool = async name => {
    assert.equal(name, "read_file");
    reads++;
    return "retained source";
  };
  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(calls, 2, JSON.stringify(f.events));
    assert.equal(reads, 1);
    assert.equal(result.status, "degraded");
    assert.equal(result.evidence.length, 1);
    assert.equal(JSON.stringify(result).includes(replay.reasoningContent.trim()), false);
    assert.equal(f.events.filter(event => event.type === "runtime_v2_subagent_provider_request_rejected").length, 1);
  } finally {
    streaming.streamChatCompletion = originalStream;
    f.executor.executeTool = originalExecute;
  }
});

test("executionSubagentRunner bounds report repair to a single retry and degrades if still uncited", async () => {
  const f = createRunnerFixture();
  const originalRequest = f.childProvider.requestRuntimeV2ChildStep;
  const originalExecute = f.executor.executeTool;
  const requests = [];
  f.executor.executeTool = async () => "line 1: const ok = true;";
  f.childProvider.requestRuntimeV2ChildStep = async (input) => {
    requests.push(structuredClone(input.messages));
    if (requests.length === 1) {
      return {
        toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "src/main.js" } }],
        diagnostics: [],
        visibleText: "",
      };
    }
    return {
      toolCalls: [],
      diagnostics: [],
      visibleText: `Still uncited response #${requests.length}`,
    };
  };

  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "degraded");
    assert.equal(result.report, null);
    assert.equal(requests.length, 3);
    assert.equal(
      f.events.filter((item) => item.type === "runtime_v2_subagent_report_repair_requested").length,
      1,
    );
    assert.equal(
      f.events.filter((item) => item.type === "runtime_v2_subagent_report_rejected").length,
      1,
    );
  } finally {
    f.childProvider.requestRuntimeV2ChildStep = originalRequest;
    f.executor.executeTool = originalExecute;
  }
});

test("executionSubagentRunner skips empty assistant messages and gives each short source a complete reference", async () => {
  const f = createRunnerFixture({ allowedPaths: ["src"] });
  const { runtimeV2ChildEvidenceId } = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/runtime/index.ts"));
  const expectedE1 = runtimeV2ChildEvidenceId(f.job, 1);
  const expectedE22 = runtimeV2ChildEvidenceId(f.job, 22);
  const originalRequest = f.childProvider.requestRuntimeV2ChildStep;
  const originalExecute = f.executor.executeTool;
  const requests = [];
  let seq = 0;
  f.executor.executeTool = async (_name, args) => `content for ${args.path} (${++seq})`;
  f.childProvider.requestRuntimeV2ChildStep = async (input) => {
    requests.push(structuredClone(input.messages));
    if (requests.length === 1) {
      return {
        toolCalls: Array.from({ length: 22 }, (_, index) => ({
          id: `call-${index + 1}`,
          name: "read_file",
          arguments: { path: `src/file-${index + 1}.ts` },
        })),
        diagnostics: [],
        visibleText: "",
      };
    }
    if (requests.length === 2) {
      return { toolCalls: [], diagnostics: [], visibleText: "" };
    }
    return {
      toolCalls: [],
      diagnostics: [],
      visibleText: `Checked src/file-1.ts and (${expectedE22}).`,
    };
  };

  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.report?.findings[0]?.evidenceIds, [expectedE1, expectedE22]);
    assert.equal(requests.length, 3);
    assert.equal(
      requests[2].some((message) => message.role === "assistant" && !message.tool_calls),
      false,
      "summary_missing must not push an empty assistant text message",
    );
    assert.equal(requests[2].at(-2)?.role, "tool");
    const repairUserMessage = requests[2].at(-1);
    assert.equal(repairUserMessage.role, "user");
    assert.match(repairUserMessage.content, /Available read source paths: /);
    assert.match(repairUserMessage.content, /src\/file-20\.ts/);
    assert.match(repairUserMessage.content, /src\/file-22\.ts/);
    assert.doesNotMatch(repairUserMessage.content, /Available evidence IDs:/);
  } finally {
    f.childProvider.requestRuntimeV2ChildStep = originalRequest;
    f.executor.executeTool = originalExecute;
  }
});

test("an inherited-only review pinpoints the first uncited finding and repairs it without claiming a child read", async () => {
  const f = createRunnerFixture({ taskKind: "review" });
  const context = loadWorkspaceTs("src/store/runtime/executionSubagentContext.ts");
  const original = context.buildRuntimeV2SubagentContextCapsule;
  const provider = f.childProvider.requestRuntimeV2ChildStep;
  const receipt = { id: "E27", kind: "source", version: "v1", target: "src/main.js" };
  const requests = [];
  context.buildRuntimeV2SubagentContextCapsule = () => ({
    context: JSON.stringify({ parentEvidenceCatalog: [{ ...receipt, id: "parent:E27" }] }),
    inheritedEvidence: [receipt], sourceTargets: [receipt.target],
  });
  f.childProvider.requestRuntimeV2ChildStep = async ({ messages }) => {
    requests.push(structuredClone(messages));
    const second = requests.length === 1 ? "src/main.js" : "(parent:E27)";
    return { visibleText: "[ADVISORY] Input can be empty (parent:E27).\n[BLOCKING] Missing check " + second,
      toolCalls: [], diagnostics: [] };
  };
  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(requests.length, 2);
    assert.match(requests[0][0].content, /full ID from parentEvidenceCatalog.*parent: prefix/);
    assert.match(requests[1].at(-1).content, /finding 2 did not cite/);
    assert.match(requests[1].at(-1).content, /parent: prefix.*same line/);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.report.findings.map(item => item.evidenceIds), [["E27"], ["E27"]]);
    assert.deepEqual(result.evidence, []);
  } finally {
    context.buildRuntimeV2SubagentContextCapsule = original;
    f.childProvider.requestRuntimeV2ChildStep = provider;
  }
});

test("repair citations keep inherited IDs distinct from read paths and never split a reference", () => {
  const evidence = Array.from({length: 24}, (_, n) => ({
    id: `child-${n}`, version: "1", target: `src/${"x".repeat(400)}${n}.js`,
  }));
  const prompt = reportApi.buildRuntimeV2SubagentReportRepairPrompt({
    evidence, inheritedEvidence: [{ id: "parent-1", version: "1", target: "src/parent.js" }],
    sourceEvidenceIds: new Set(evidence.map(item => item.id)), hasPreviousSummary: true,
  });
  const paths = prompt.split("Available read source paths: ")[1].split("\n")[0].split(", ");
  assert.ok(paths.length > 0 && paths.length < evidence.length);
  assert.ok(paths.join(", ").length <= contractsApi.RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS);
  assert.deepEqual(paths, evidence.slice(0, paths.length).map(item => item.target));
  assert.match(prompt, /Available evidence IDs: parent:parent-1/);
  assert.doesNotMatch(prompt, /parent.js|child-0/);
});

test("executionSubagentRunner omits read source paths on non-read_file evidence and recovers via evidence ID", async () => {
  const f = createRunnerFixture({ allowedPaths: ["src"] });
  const { runtimeV2ChildEvidenceId } = loadWorkspaceTs(path.join(workspaceRoot, "src/lib/runtime/index.ts"));
  const expectedE1 = runtimeV2ChildEvidenceId(f.job, 1);
  const originalRequest = f.childProvider.requestRuntimeV2ChildStep;
  const originalExecute = f.executor.executeTool;
  const requests = [];
  f.executor.executeTool = async (name) => {
    assert.equal(name, "grep_search");
    return "src/main.js:42:handleSaveFile";
  };
  f.childProvider.requestRuntimeV2ChildStep = async (input) => {
    requests.push(structuredClone(input.messages));
    if (requests.length === 1) {
      return {
        toolCalls: [{ id: "call-grep", name: "grep_search", arguments: { query: "handleSaveFile", path: "src" } }],
        diagnostics: [],
        visibleText: "",
      };
    }
    if (requests.length === 2) {
      return {
        toolCalls: [],
        diagnostics: [],
        visibleText: "Found handleSaveFile in src/main.js.",
      };
    }
    return {
      toolCalls: [],
      diagnostics: [],
      visibleText: `Found handleSaveFile in src/main.js (${expectedE1}).`,
    };
  };

  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.report?.findings[0]?.evidenceIds, [expectedE1]);
    assert.equal(requests.length, 3);
    const repairUserMessage = requests[2].at(-1);
    assert.equal(repairUserMessage.role, "user");
    assert.doesNotMatch(repairUserMessage.content, /Available read source paths:/);
    assert.match(repairUserMessage.content, /Available evidence IDs:/);
    assert.ok(repairUserMessage.content.includes(expectedE1));
  } finally {
    f.childProvider.requestRuntimeV2ChildStep = originalRequest;
    f.executor.executeTool = originalExecute;
  }
});

test("executionSubagentRunner does not trigger repair retry when child has zero evidence", async () => {
  const f = createRunnerFixture();
  const originalRequest = f.childProvider.requestRuntimeV2ChildStep;
  const requests = [];
  f.childProvider.requestRuntimeV2ChildStep = async (input) => {
    requests.push(structuredClone(input.messages));
    return {
      toolCalls: [],
      diagnostics: [],
      visibleText: "Unsupported claim without reading anything.",
    };
  };

  try {
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "failed");
    assert.equal(result.report, null);
    assert.equal(requests.length, 1);
    assert.equal(
      f.events.some((item) => item.type === "runtime_v2_subagent_report_repair_requested"),
      false,
    );
    assert.equal(
      f.events.some((item) => item.type === "runtime_v2_subagent_report_rejected"),
      true,
    );
  } finally {
    f.childProvider.requestRuntimeV2ChildStep = originalRequest;
  }
});

test("executionSubagentRunner handles omitted ModelLaneResourceInterruption in test mocks", async () => {
  const f = createRunnerFixture();
  const runnerPath = path.join(workspaceRoot, "src/store/runtime/executionSubagentRunner.ts");
  const isolatedCache = new Map();
  const loadIsolated = (sourcePath) => {
    const normalizedPath = path.resolve(sourcePath);
    if (normalizedPath === path.join(workspaceRoot, "src/lib/ipc.ts")) return ipcStub;
    if (normalizedPath === path.join(workspaceRoot, "src/lib/modelLaneCoordinator.ts")) return {};
    if (normalizedPath === path.join(workspaceRoot, "src/store/runtime/executionSubagentProvider.ts")) {
      return {
        requestRuntimeV2ChildStep: async () => {
          throw new Error("provider transport failed");
        },
      };
    }
    if (isolatedCache.has(normalizedPath)) return isolatedCache.get(normalizedPath);
    const module = { exports: {} };
    isolatedCache.set(normalizedPath, module.exports);
    const output = ts.transpileModule(fs.readFileSync(normalizedPath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: normalizedPath,
    }).outputText;
    const localRequire = createRequire(normalizedPath);
    new Function("exports", "module", "require", output)(
      module.exports,
      module,
      (specifier) => {
        if (specifier.startsWith(".")) {
          const basePath = path.resolve(path.dirname(normalizedPath), specifier);
          for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
            if (/\.tsx?$/.test(candidate) && fs.existsSync(candidate)) return loadIsolated(candidate);
          }
        }
        return localRequire(specifier);
      },
    );
    isolatedCache.set(normalizedPath, module.exports);
    return module.exports;
  };
  const { startRuntimeV2Child } = loadIsolated(runnerPath);
  const result = await startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
  assert.equal(result.status, "failed");
  assert.equal(result.report, null);
});

function findingHandoffs() {
  const run = { sessionKey: "s", sessionEpoch: 1, turnId: "turn", runId: "parent", parentRunId: null, attemptId: "a" };
  const jobs = ["left", "right"].map(id => ({
    id, parentRunId: run.runId, status: "completed",
    report: { findings: [
      { evidenceIds: [id + "-1"] }, { evidenceIds: ["inherited"] },
      { evidenceIds: [id + "-1", id + "-2", "inherited"] }, { evidenceIds: [id + "-1"] },
    ] },
  }));
  const completions = jobs.map((job, i) => ({
    type: "subagent.completed", run, sequence: i, jobId: job.id, status: job.status,
    report: job.report, evidence: [1, 2].map(n => ({ id: job.id + "-" + n })),
  }));
  const deliveries = completions.map((c, i) => ({
    type: "subagent.handoff_delivered", run, sequence: 3 - i, jobId: c.jobId, contextEntryId: "child:" + c.jobId,
    citationPrefix: i ? "B" : "A", evidenceIds: c.evidence.map(e => e.id),
  })).reverse();
  const state = { run: { identity: run }, subagents: jobs, events: [...completions, ...deliveries] };
  function respond(visibleText, extra = {}) {
    const sourceEvent = {
      type: "provider.responded", run, eventId: "source-" + state.events.length, sequence: state.events.length,
      result: { visibleText, toolCalls: [], commentary: "" }, ...extra,
    };
    state.events.push(sourceEvent);
    return handoffApi.runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent });
  }
  return { jobs, run, state, respond };
}

test("short references resolve by original job and finding order, not arrival, and shared evidence stays attributable", () => {
  const { state, respond } = findingHandoffs();
  const receipts = respond("采用 [A.F3]、A.F1（B.F1）。A.F3");
  assert.deepEqual(receipts.map(r => [r.jobId, r.findingRefs, r.evidenceIds]), [
    ["right", ["B.F1"], ["right-1"]],
    ["left", ["A.F1", "A.F3"], ["left-1", "left-2"]],
  ]);
  const valid = event => handoffApi.isValidRuntimeV2SubagentHandoffApplication({ state, event });
  for (const event of receipts) assert.equal(valid(event), true);
  for (const forged of [
    { findingRefs: ["A.F4"] }, { findingRefs: ["B.F1"] }, { findingRefs: ["A.F3", "A.F3"] },
    { findingRefs: undefined }, { evidenceIds: ["left-1"] }, { evidenceIds: ["right-1"] },
  ]) assert.equal(valid({ ...receipts[1], ...forged }), false);
  state.events.push(...receipts);
  assert.equal(valid(receipts[1]), false);
  assert.deepEqual(respond("A.F3 A.F1 B.F1 left-1"), []);
  const [more] = respond("A.F4");
  assert.deepEqual(more.findingRefs, ["A.F4"]);
  assert.deepEqual(more.evidenceIds, ["left-1"]);
  assert.equal(valid(more), true);
  state.events.push(more);
  assert.deepEqual(respond("", { type: "projection.published", audience: "final", projection: { markdown: "B.F1 A.F3 A.F4" } }), []);
});

test("a short reference requires the original parent delivery, exact token, and current child evidence", () => {
  const { state, respond, run } = findingHandoffs();
  assert.deepEqual(respond("F1 f1 a.F1 A.F01 A.F10 AA.F1 A.F1.md x/A.F1 A.F1-A.F3 A.F1… A.F2 C.F1 child:123…:E1"), []);
  assert.deepEqual(respond("A.F1", { sequence: 2 }), []);
  assert.deepEqual(respond("A.F1", { run: { ...run, attemptId: "another" } }), []);
  assert.deepEqual(respond("", { type: "command.scheduled", command: { kind: "request_model", payload: { arguments: "A.F1" } } }), []);
  assert.deepEqual(respond("", { type: "work_plan.sealed", sealedPlan: { draft: { findings: [{ basis: ["A.F1"] }], steps: [] } } }), []);
  delete state.events[3].citationPrefix;
  assert.deepEqual(respond("A.F1"), []);
  const [canonical] = respond("left-1");
  assert.deepEqual(canonical.evidenceIds, ["left-1"]);
  assert.equal(canonical.findingRefs, undefined);
});

test("short prefixes are unique across batches, replay-checked and never granted to degraded results", () => {
  const { jobs, state, run } = findingHandoffs();
  const many = Array.from({ length: 28 }, (_, i) => ({ id: String(i), parentRunId: run.runId }));
  assert.equal(handoffApi.runtimeV2SubagentCitationPrefix(many, many[25]), "Z");
  assert.equal(handoffApi.runtimeV2SubagentCitationPrefix(many, many[26]), "AA");
  assert.equal(handoffApi.runtimeV2SubagentCitationPrefix(many, jobs[0]), undefined);
  const delivery = state.events.pop();
  const valid = event => handoffApi.isValidRuntimeV2SubagentHandoffDelivery({ state, event });
  assert.equal(valid(delivery), true);
  for (const citationPrefix of ["", "B", "AA", "A.F1", "a"]) assert.equal(valid({ ...delivery, citationPrefix }), false);
  state.events[0].status = "degraded";
  assert.equal(valid(delivery), false);
  assert.equal(valid({ ...delivery, citationPrefix: undefined }), true);
});

test("an approved Plan can adopt execution findings without treating planning drafts as receipts", () => {
  const { state, respond } = findingHandoffs();
  state.strategy = "plan";
  state.workPlan = { status: "pending_review" };
  assert.deepEqual(respond("Use [A.F1] and right-1 in a tentative plan."), []);
  const planningResponse = state.events.at(-1);
  const [sealed] = respond("", { type: "work_plan.sealed",
    sealedPlan: { draft: { findings: [{ basis: ["right-1"] }], steps: [] } },
  });
  assert.equal(sealed.source, "work_plan");
  assert.deepEqual(sealed.evidenceIds, ["right-1"]);
  assert.equal(sealed.findingRefs, undefined);
  state.workPlan.status = "approved";
  state.events.push({ type: "work_plan.approved", sequence: state.events.length });
  const [used] = respond("Use [A.F1] in execution.");
  assert.deepEqual(used.findingRefs, ["A.F1"]);
  assert.deepEqual(used.evidenceIds, ["left-1"]);
  const stale = { ...used, sourceEventId: planningResponse.eventId };
  assert.equal(handoffApi.isValidRuntimeV2SubagentHandoffApplication({ state, event: stale }), false);
});

for (const mode of ["current", "stale", "missing", "uncovered", "direct"]) {
  test("child reuses only a visible, current parent window: " + mode, async t => {
    const file = "src/main.js";
    const f = createRunnerFixture({ taskKind: "review", allowedPaths: [file] });
    const context = loadWorkspaceTs("src/store/runtime/executionSubagentContext.ts");
    const carry = loadWorkspaceTs("src/store/runtime/sessionSourceCarryover.ts");
    const kernel = loadWorkspaceTs("src/lib/runtime/index.ts");
    const read = loadWorkspaceTs("src/lib/readFileWindow.ts");
    const version = "sha256-" + "a".repeat(64);
    const current = mode === "stale" ? "sha256-" + "b".repeat(64) : version;
    const item = { id: "E10", kind: "source", target: file, version };
    const line = mode === "uncovered" ? 2 : 1;
    const content = "const one = 1;\nconst two = 2;";
    const coverage = { target: file, version, totalLines: 2, complete: false,
      windows: [{ startLine: 1, endLine: 1, content: "const one = 1;\n" }] };
    if (mode === "direct") f.job.scheduleOrigin = kernel.RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
    t.mock.method(context, "buildRuntimeV2SubagentContextCapsule", () => ({
      context: JSON.stringify({parentEvidenceCatalog: [{...item, id:"parent:E10"}], relevantParentContext:[coverage]}),
      inheritedEvidence: [item], sourceVersions: new Map([[file,version]]), sourceCoverage: [coverage],
    }));
    t.mock.method(carry, "defaultReadWorkspaceFileVersion", async () => mode === "missing" ? null : current);
    const io = t.mock.method(f.executor, "executeTool", async (_name, args) =>
      read.ensureVersionedReadFileResultForModel(file,read.formatReadFileWindowForModel(file,content,args),current));
    let count = 0;
    const reused = mode === "current";
    t.mock.method(f.childProvider, "requestRuntimeV2ChildStep", async ({ messages }) => {
      if (!count++) return { diagnostics: [], visibleText: "", toolCalls: [readSource("child-read",file,line)] };
      if (reused) assert.match(messages.at(-1).content,/PARENT_EVIDENCE_REUSED: parent:E10/);
      return { diagnostics: [], visibleText: reused ? "Checked (parent:E10)." : "Checked " + file + ".", toolCalls: [] };
    });
    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status,"completed");
    assert.equal(io.mock.callCount(),reused ? 0 : 1);
    assert.equal(result.evidence.length,reused ? 0 : 1);
    if (reused) {
      assert.deepEqual(result.report.findings[0].evidenceIds,["E10"]);
      assert.equal(f.events.filter(e=>e.type==="runtime_v2_subagent_source_reused").length,1);
    }
  });
}

test("repeated parent-evidence reuse closes observation loop for implement child and supplies implement recovery guidance", async (t) => {
  const { buildRuntimeV2ChildRecoveryPivotMessage } = loadWorkspaceTs("src/store/runtime/executionSubagentProvider.ts");
  const context = loadWorkspaceTs("src/store/runtime/executionSubagentContext.ts");
  const carry = loadWorkspaceTs("src/store/runtime/sessionSourceCarryover.ts");
  const file = "src/main.js";
  const version = "sha256-" + "d".repeat(64);
  const coverage = {
    target: file,
    version,
    totalLines: 2,
    complete: true,
    windows: [{ startLine: 1, endLine: 2, content: "const a = 1;\nconst b = 2;\n" }],
  };
  const item = { id: "E12", kind: "source", target: file, version };

  // 1. Implement child repeatedly requesting different line slices covered by PARENT_CONTEXT_CAPSULE
  //    receives implementHint on turn 1, recoveryContext on turn 2, and closes in 2 turns.
  {
    const f = createRunnerFixture({ taskKind: "implement", allowedPaths: [file] });
    f.job.accessMode = "write";
    f.job.implementationOperation = "modify";
    f.job.implementationPlan = "Update const a to 2";
    t.mock.method(context, "buildRuntimeV2SubagentContextCapsule", () => ({
      context: JSON.stringify({ parentEvidenceCatalog: [{ ...item, id: "parent:E12" }], relevantParentContext: [coverage] }),
      inheritedEvidence: [item],
      sourceVersions: new Map([[file, version]]),
      sourceCoverage: [coverage],
    }));
    t.mock.method(carry, "defaultReadWorkspaceFileVersion", async () => version);

    const stepInputs = [];
    const requests = [readSource("r1", file, 1), readSource("r2", file, 2)];
    t.mock.method(f.childProvider, "requestRuntimeV2ChildStep", async (stepInput) => {
      stepInputs.push({
        recoveryOccurrence: stepInput.recoveryOccurrence,
        recoveryContext: stepInput.recoveryContext,
        lastToolContent: stepInput.messages.findLast((m) => m.role === "tool")?.content || "",
      });
      return { diagnostics: [], visibleText: "", toolCalls: [requests.shift()] };
    });

    const result = await f.startRuntimeV2Child(f.ports, f.job, new AbortController().signal);
    assert.equal(result.status, "failed");
    assert.equal(stepInputs.length, 2);
    assert.equal(f.events.some((e) => e.type === "runtime_v2_subagent_closed_observation_loop"), true);
    assert.match(stepInputs[1].lastToolContent, /PARENT_EVIDENCE_REUSED: parent:E12/);
    assert.match(stepInputs[1].lastToolContent, /stage your modify on \[src\/main\.js\]/i);
    assert.equal(stepInputs[1].recoveryOccurrence, 1);
    assert.equal(stepInputs[1].recoveryContext.canStageMutations, true);
    assert.deepEqual(stepInputs[1].recoveryContext.availableSourceTargets, [file]);
    assert.deepEqual(stepInputs[1].recoveryContext.remainingAllowedTargets, [file]);
    assert.deepEqual(stepInputs[1].recoveryContext.unreadAllowedTargets, []);
  }

  // 2. Verify buildRuntimeV2ChildRecoveryPivotMessage formats actionable implement vs read-only guidance.
  const implementPivot = buildRuntimeV2ChildRecoveryPivotMessage({
    job: {
      taskKind: "implement",
      accessMode: "write",
      implementationOperation: "modify",
      allowedPaths: ["src/a.ts", "src/b.ts"],
    },
    recoveryOccurrence: 1,
    recoveryContext: {
      availableSourceTargets: ["src/a.ts"],
      inheritedEvidenceIds: ["parent:E1"],
      stagedTargets: [],
      remainingAllowedTargets: ["src/a.ts", "src/b.ts"],
      unreadAllowedTargets: ["src/b.ts"],
      canStageMutations: true,
    },
  });
  assert.match(implementPivot, /CHILD_RECOVERY_PIVOT 1/);
  assert.match(implementPivot, /Available source targets: \[src\/a\.ts\]/);
  assert.match(implementPivot, /Inherited parent evidence IDs: \[parent:E1\]/);
  assert.match(implementPivot, /Remaining un-staged allowed targets: \[src\/a\.ts, src\/b\.ts\]/);
  assert.match(implementPivot, /already hold the required source\/preconditions to stage your modify mutation now/);
  assert.match(implementPivot, /Unread targets requiring one bounded read before staging: \[src\/b\.ts\]/);

  const allStagedPivot = buildRuntimeV2ChildRecoveryPivotMessage({
    job: {
      taskKind: "implement",
      accessMode: "write",
      implementationOperation: "create",
      allowedPaths: ["src/only.ts"],
    },
    recoveryOccurrence: 2,
    recoveryContext: {
      availableSourceTargets: [],
      inheritedEvidenceIds: [],
      stagedTargets: ["src/only.ts"],
      remainingAllowedTargets: [],
      unreadAllowedTargets: [],
      canStageMutations: false,
    },
  });
  assert.match(allStagedPivot, /All assigned targets are already staged; return your concise final summary/);
});

test("D-3a: buildRuntimeV2SubagentReportRepairPrompt lists every uncited tagged finding with excerpt", () => {
  const { buildRuntimeV2SubagentReportRepairPrompt } = loadWorkspaceTs("src/lib/runtime/subagentReport.ts");
  const ownEvidence = [
    { id: "child:1:E1", kind: "source", target: "src/PodcastStage.tsx", version: "sha256-" + "1".repeat(64) },
  ];
  const prompt = buildRuntimeV2SubagentReportRepairPrompt({
    evidence: ownEvidence,
    inheritedEvidence: [],
    sourceEvidenceIds: new Set(["child:1:E1"]),
    hasPreviousSummary: true,
    previousSummary: [
      "- [ADVISORY] src/PodcastStage.tsx:10 valid cited note",
      "- [ADVISORY] missing path on second finding about glow animation",
      "- [BLOCKING] missing path on third finding about speaker direction",
    ].join("\n"),
    rejectionReason: "RUNTIME_V2_SUBAGENT_REPORT_INVALID:finding_incomplete:1",
  });
  assert.match(prompt, /Uncited findings to fix: #2 \("\[ADVISORY\] missing path on second finding about glow animation"\), #3 \("\[BLOCKING\] missing path on third finding about speaker direction"\)/);
  assert.match(prompt, /Keep each finding concise on a single line and omit uncited headings or wrap-up lines/);
});
