import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const coreRoot = path.join(process.cwd(), "src/lib/runtime");
const adapterRoot = path.join(process.cwd(), "src/store/runtime");
const forbiddenImport = /from\s+["'](?:react|zustand|@tauri-apps\/|\.\.\/store\/|\.\.\/orchestrator(?:\/|["']))/;
const importPattern = /from\s+["']([^"']+)["']/g;

function localModule(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

test("the runtime kernel and Store adapters each have one unversioned directory", () => {
  for (const root of [coreRoot, adapterRoot]) {
    const parent = path.dirname(root);
    const entries = fs.readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^runtime(?:[-_]?v\d+)?$/i.test(entry.name))
      .map(entry => entry.name);
    assert.deepEqual(entries, ["runtime"], parent);
  }
});

test("Runtime production modules stay below the global super-module boundary", () => {
  for (const root of [coreRoot, adapterRoot]) {
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith(".ts")) continue;
      const file = path.join(root, name);
      const lineCount = fs.readFileSync(file, "utf8").split("\n").length;
      assert.ok(
        lineCount <= 800,
        `${path.relative(process.cwd(), file)} has ${lineCount} lines and must be split before it becomes a Runtime super-module`,
      );
    }
  }
});

test("Runtime core has no Store/UI/legacy imports and no local dependency cycle", () => {
  const files = fs.readdirSync(coreRoot)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(coreRoot, name));
  const graph = new Map(files.map((file) => [file, []]));

  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, forbiddenImport, `forbidden runtime dependency in ${path.basename(file)}`);
    for (const match of source.matchAll(importPattern)) {
      const target = localModule(file, match[1]);
      if (target && graph.has(target)) graph.get(file).push(target);
    }
  }

  const visiting = new Set();
  const visited = new Set();
  const visit = (file, trail = []) => {
    if (visiting.has(file)) {
      assert.fail(
        `Runtime local import cycle: ${
          [...trail, file]
            .map((entry) => path.basename(entry))
            .join(" -> ")
        }`,
      );
    }
    if (visited.has(file)) return;
    visiting.add(file);
    for (const dependency of graph.get(file) || []) visit(dependency, [...trail, file]);
    visiting.delete(file);
    visited.add(file);
  };
  for (const file of files) visit(file);
});

test("Runtime execution adapter has no provider/model-name or prose-lifecycle branches", () => {
  const entrySource = fs.readFileSync(
    path.join(adapterRoot, "executionPorts.ts"),
    "utf8",
  );
  const adapterFiles = [
    "executionContext.ts",
    "executionAggregate.ts",
    "executionAuthorization.ts",
    "executionAuthorizationContext.ts",
    "executionPlanAuthorization.ts",
    "executionEvidence.ts",
    "executionProviderContext.ts",
    "executionProviderEmptySurface.ts",
    "executionProviderPort.ts",
    "executionSchedulerAdmission.ts",
    "executionSchedulerPort.ts",
    "executionSubagentScopes.ts",
    "executionText.ts",
    "executionToolPort.ts",
    "executionTypes.ts",
    "providerToolSurface.ts",
  ];
  const adapterSources = adapterFiles.map((name) => ({
    name,
    source: fs.readFileSync(path.join(adapterRoot, name), "utf8"),
  }));
  const source = adapterSources.map((entry) => entry.source).join("\n");
  for (const entry of adapterSources) {
    assert.ok(
      entry.source.split("\n").length <= 550,
      `${entry.name} must stay below the Runtime adapter super-module boundary`,
    );
  }
  assert.ok(
    entrySource.split("\n").length <= 24,
    "executionPorts must remain a small composition barrel instead of regaining runtime policy",
  );
  assert.ok(
    adapterSources.find((entry) => entry.name === "executionContext.ts")
      .source.split("\n").length <= 24,
    "executionContext must remain a compatibility facade instead of regaining runtime policy",
  );
  assert.doesNotMatch(entrySource, /\b(?:async\s+)?function\b|\bclass\b/);
  assert.match(entrySource, /from "\.\/executionProviderPort"/);
  assert.match(entrySource, /from "\.\/executionContext"/);
  assert.match(entrySource, /from "\.\/executionSchedulerPort"/);
  assert.match(entrySource, /from "\.\/executionToolPort"/);
  assert.equal(
    (source.match(/export function createRuntimeV2ProviderPort\b/g) || []).length,
    1,
    "the production execution adapter must have exactly one provider-port implementation",
  );
  assert.doesNotMatch(source, /\b(?:Qwen|OMLX|Ollama|LM\s*Studio|OpenAI|Anthropic)\b/i);
  assert.doesNotMatch(source, /looksLikeUnexecutedAction|missingToolCallReprompt|toolUnavailableClaim/i);
  assert.doesNotMatch(
    source,
    /visibleText\.(?:includes|match|search|startsWith)|RegExp\([^)]*visibleText/,
    "provider prose must never select a lifecycle transition",
  );
  assert.match(source, /validateToolAgainstApprovedPlan/);
  assert.match(source, /validateRuntimeV2MutationLease/);
  assert.match(source, /providerToolDefinitionsForCommand/);
  assert.match(source, /compactTextEnvelopeCatalog/);
});

test("Runtime store adapters do not import either legacy execution owner", () => {
  const files = fs.readdirSync(adapterRoot)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(adapterRoot, name));
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      source,
      /from\s+["'][^"']*(?:orchestrator|workflowEngine)[^"']*["']/,
      `legacy execution owner imported by ${path.basename(file)}`,
    );
  }
});

test("Runtime Execute accepts natural final text only through real command receipts or verified mutation conclusion", () => {
  const coreSource = ["completion.ts", "providerAnswer.ts"].map((name) => fs.readFileSync(
    path.join(coreRoot, name), "utf8",
  )).join("\n");
  const adapterSource = [
    "executeRunner.ts",
    "executionOutcome.ts",
  ].map((name) => fs.readFileSync(
    path.join(adapterRoot, name),
    "utf8",
  )).join("\n");
  assert.match(coreSource, /latestRuntimeV2ProviderConclusionText/);
  assert.match(coreSource, /mode !== "conclude"/);
  assert.match(coreSource, /runtimeV2CommandTaskReadyForConclusion/);
  assert.match(coreSource, /command\.kind !== "execute_tool" && command\.kind !== "execute_validation"/);
  assert.match(coreSource, /event\.receiptOrigin !== "replayed"/);
  assert.match(coreSource, /isRuntimeV2ReadOnlyToolName/);
  assert.match(coreSource, /deriveRuntimeV2ExecutionContract\(aggregate\)/);
  assert.match(coreSource, /mutationCount > 0/);
  assert.match(coreSource, /attempts\.find\(result => !result\.settled\)/);
  assert.match(coreSource, /allSettled = closed && !unsettled/);
  assert.doesNotMatch(coreSource, /\["execute", "validate", "conclude"\]/);
  assert.match(coreSource, /event\.result\.toolCalls\.length/);
  assert.match(coreSource, /event\.result\.diagnostics\.length/);
  assert.match(adapterSource, /latestRuntimeV2ProviderConclusionText/);
  assert.doesNotMatch(
    adapterSource,
    /hasFinalProviderConclusion|latestVisibleText\s*\?\s*\{\s*finalMarkdown/,
  );
});

test("ordinary Runtime Execute has no whole-Turn wall-clock deadline", () => {
  const runnerSource = fs.readFileSync(
    path.join(adapterRoot, "executeRunner.ts"),
    "utf8",
  );
  const providerSource = [
    "executionProviderPort.ts",
    "executionProviderRequestPolicy.ts",
  ].map((name) => fs.readFileSync(
    path.join(adapterRoot, name),
    "utf8",
  )).join("\n");
  const recoverySource = fs.readFileSync(path.join(adapterRoot, "executionOutcome.ts"), "utf8");
  const lifecycleSource = [runnerSource, recoverySource].join("\n");
  assert.doesNotMatch(
    lifecycleSource,
    /RUNTIME_V2_EXECUTION_DEADLINE_MS|admittedAt\s*\+|Date\.now\(\)\s*-\s*admittedAt/,
    "ordinary Execute must remain open while real work is still progressing",
  );
  assert.match(runnerSource, /runtimeV2ExecutionRecoveryBlocker\(/);
  assert.match(recoverySource, /runtimeV2ProviderRecoveryStallExpired\(/);
  assert.doesNotMatch(
    lifecycleSource,
    /runtimeV2ProviderRecoveryOccurrenceLimitReached|provider_recovery_occurrence_limit_reached/,
    "a soft no-action count must not conclude an otherwise achievable Execute Run",
  );
  assert.match(providerSource, /return Number\.isFinite\(lifecycleDeadlineAt\)/);
  assert.doesNotMatch(providerSource, /PROVIDER_REQUEST_TIMEOUT_MS\s*=/);
});

test("Runtime Plan keeps one bounded discovery and synthesis path", () => {
  const planFiles = [
    "planRunner.ts",
    "planBootstrap.ts",
    "planCollaborationAcquisition.ts",
    "planCompletion.ts",
    "planModelProtocol.ts",
    "planProviderAdmission.ts",
    "planProviderPort.ts",
    "planSubmissionRepair.ts",
    "planSettlement.ts",
    "workPlanSubmission.ts",
  ];
  const planSources = planFiles.map((name) => ({
    name,
    source: fs.readFileSync(path.join(adapterRoot, name), "utf8"),
  }));
  for (const entry of planSources) {
    assert.ok(
      entry.source.split("\n").length <= 550,
      `${entry.name} must stay below the Runtime Plan super-module boundary`,
    );
  }
  const runner = planSources.find((entry) => entry.name === "planRunner.ts").source;
  const protocol = fs.readFileSync(
    path.join(adapterRoot, "planModelProtocol.ts"),
    "utf8",
  );
  const provider = fs.readFileSync(
    path.join(adapterRoot, "planProviderPort.ts"),
    "utf8",
  );
  const source = `${runner}\n${protocol}\n${provider}`;

  assert.doesNotMatch(
    source,
    /audit_discovery|audit_synthesis|mandatory evidence audit|PLAN_AUDIT_/i,
  );
  assert.doesNotMatch(
    source,
    /initial placeholder state|programmatic UI updates|serialized argument names/i,
    "Plan orchestration must not encode one incident's likely diagnosis",
  );
  assert.match(protocol, /type PlanModelStage = "discovery" \| "synthesis"/);
  assert.doesNotMatch(
    source,
    /PLAN_DISCOVERY_ACTION_BUDGET|PLAN_DISCOVERY_DEADLINE_MS|action_budget|time_budget/,
    "planning must not infer a separate discovery or action-count deadline",
  );
  assert.doesNotMatch(source, /PLAN_MODEL_DEADLINE_MS|PLAN_MODEL_COMPACTION_INTERVAL/);
  assert.match(runner, /runtimeV2ProviderRecoveryStallExpired/);
});
