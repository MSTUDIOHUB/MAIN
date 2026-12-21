import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ]) {
        if (fsSync.existsSync(candidate) && /\.tsx?$/.test(candidate)) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(
    module.exports,
    module,
    runtimeRequire,
  );
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  acceptWorkspaceComposerInstruction,
  buildWorkspaceComposerIntentDispatchHints,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/store/workspaceComposerIntentAdmission.ts"),
);

function build(input = {}) {
  const defaultSnapshot = {
    mainModeKey: "main_mode",
    lockedComposerIntent: null,
    subagentPreference: "unspecified",
  };
  return buildWorkspaceComposerIntentDispatchHints({
    text: "Inspect the runtime",
    language: "en",
    ...input,
    snapshot: {
      ...defaultSnapshot,
      ...(input.snapshot || {}),
    },
  });
}

test("ordinary Composer text captures an explicit immutable subagent preference", () => {
  assert.deepEqual(build(), { subagentPreference: "unspecified" });
  assert.deepEqual(build({
    snapshot: { subagentPreference: "preferred" },
  }), { subagentPreference: "preferred" });
});

test("production Composer ingress passes immutable snapshots to the durable workspace admission port", async () => {
  const originalImages = ["data:image/png;base64,fixture"];
  const originalMentions = ["src/main.ts"];
  const originalAttachments = [{
    id: "attachment-1",
    path: "README.md",
    displayName: "README.md",
    kind: "text",
  }];
  const calls = [];
  const acceptance = await acceptWorkspaceComposerInstruction({
    text: "Inspect the runtime before changing it",
    images: originalImages,
    language: "en",
    intentSnapshot: {
      mainModeKey: "main_mode",
      lockedComposerIntent: "plan",
      subagentPreference: "preferred",
    },
    payloadSnapshot: {
      contextMentions: originalMentions,
      attachedFiles: originalAttachments,
    },
    acceptWorkspaceInstruction: async (input) => {
      calls.push(input);
      return { accepted: true, receipt: { receiptId: "receipt-1" } };
    },
  });

  assert.deepEqual(acceptance, {
    accepted: true,
    receipt: { receiptId: "receipt-1" },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    text: "Inspect the runtime before changing it",
    images: ["data:image/png;base64,fixture"],
    contextMentions: ["src/main.ts"],
    attachedFiles: [{
      id: "attachment-1",
      path: "README.md",
      displayName: "README.md",
      kind: "text",
    }],
    knowledgeReferences: [],
    source: "composer",
    dispatchHints: {
      subagentPreference: "preferred",
      explicitIntent: "plan",
      turnTitle: "Inspect the runtime before changing it",
      intentSummary: "Plan: Inspect the runtime before changing it",
    },
  });
  assert.notEqual(calls[0].images, originalImages);
  assert.notEqual(calls[0].contextMentions, originalMentions);
  assert.notEqual(calls[0].attachedFiles, originalAttachments);
  assert.notEqual(calls[0].attachedFiles[0], originalAttachments[0]);
});

test("real OMLX Plan replay enters through the production Composer admission boundary", () => {
  const source = fsSync.readFileSync(path.join(workspaceRoot, "tests/e2e/harness/e2e.ts"), "utf8");
  const scenarioStart = source.indexOf("function seedRealOmlxPlanFlowScenario()");
  const submitStart = source.indexOf("bridge.sendCloudMessage = async", scenarioStart);
  const submitEnd = source.indexOf("bridge.sendDirectEditMessage", submitStart);
  const submit = source.slice(submitStart, submitEnd);

  assert.notEqual(scenarioStart, -1);
  assert.notEqual(submitStart, -1);
  assert.ok(submitEnd > submitStart);
  assert.match(submit, /acceptWorkspaceComposerInstruction\(\{/);
  assert.match(submit, /acceptWorkspaceInstruction: state\.acceptWorkspaceInstruction/);
  assert.match(submit, /lockedComposerIntent: "plan"/);
  assert.match(submit, /subagentPreference: state\.preferSubagents \? "preferred" : "unspecified"/);
  assert.doesNotMatch(submit, /\.sendMessage\(/);
});

test("a locked Composer intent becomes an immutable dispatch decision", () => {
  const hints = build({
    text: "Inspect the runtime before changing it",
    snapshot: {
      mainModeKey: "main_mode",
      lockedComposerIntent: "plan",
    },
  });

  assert.equal(hints.explicitIntent, "plan");
  assert.equal(hints.runtimeIntentOverride, undefined);
  assert.equal(hints.skipIntentResolution, undefined);
  assert.equal(hints.turnTitle, "Inspect the runtime before changing it");
  assert.match(hints.intentSummary, /^Plan:/);
});

test("Plan and Ask compose without command text or a separate result-kind interview", () => {
  const text = "Plan a compatible cache migration";
  const hints = build({ text, snapshot: { lockedComposerIntent: "plan", lockedComposerGrill: true } });
  assert.equal(hints.explicitIntent, "plan");
  assert.equal(hints.planInterviewMode, "grill_then_plan");
  assert.equal(hints.planPurpose, undefined);
  assert.equal(hints.turnTitle, text);
  assert.equal(hints.skipIntentResolution, undefined);

  const askOnly = build({ text, snapshot: { lockedComposerGrill: true } });
  assert.equal(askOnly.planPurpose, undefined);
  assert.match(askOnly.intentSummary, /^Ask · /);
  assert.equal(askOnly.planInterviewMode, "grill");
});

test("a Rules capsule can start without putting a slash command into the objective", async () => {
  const submission = await acceptWorkspaceComposerInstruction({
    text: "",
    language: "zh",
    intentSnapshot: { mainModeKey: "main_mode", lockedComposerIntent: null, lockedComposerRules: true, subagentPreference: "unspecified" },
    payloadSnapshot: { contextMentions: [], attachedFiles: [] },
    acceptWorkspaceInstruction: async input => input,
  });
  assert.equal(submission.text, "检查项目并起草项目规则。");
  assert.equal(submission.dispatchHints.planPurpose, "rules");
  assert.equal(submission.dispatchHints.explicitIntent, "plan");
});

test("Chinese and English Plan shortcuts converge on the same structured intent", () => {
  const english = build({ text: "/plan inspect the runtime" });
  const chinese = build({
    text: "/计划 检查运行时",
    language: "zh",
  });

  assert.equal(english.explicitIntent, "plan");
  assert.equal(chinese.explicitIntent, "plan");
  assert.equal(english.skipIntentResolution, undefined);
  assert.equal(chinese.skipIntentResolution, undefined);
  assert.doesNotMatch(english.turnTitle, /^\/plan/i);
  assert.doesNotMatch(chinese.turnTitle, /^\/计划/);
});





test("MDEBUG is durably classified as Plan with its canonical metadata", () => {
  const hints = build({
    text: "/MDEBUG\nTerminal output is missing",
  });

  assert.deepEqual(hints, {
    subagentPreference: "unspecified",
    resolvedIntent: "plan",
    runtimeIntentOverride: "plan",
    skipIntentResolution: true,
    turnTitle: "MDEBUG：用户反馈自修复",
    intentSummary: "MDEBUG：用户反馈自修复",
  });
});

test("MAIN mode preserves a compatible locked output intent without phrase heuristics", () => {
  assert.equal(build({
    text: "Inspect the game runtime",
    snapshot: {
      mainModeKey: "main_mode",
      lockedComposerIntent: "report",
    },
  }).explicitIntent, "report");

  assert.equal(build({
    text: "/plan inspect the game runtime",
    snapshot: {
      mainModeKey: "main_mode",
      lockedComposerIntent: null,
    },
  }).explicitIntent, "plan");
});
