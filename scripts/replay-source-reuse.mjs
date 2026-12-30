// Offline replay only. Provider wire bodies were not logged. Reconstruct
// each decision from its own prefix and carry the bounded history forward.
// Never run a tool, read the project, or feed a counterfactual result back.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

export async function replaySourceReuse({ rows, events, aggregate, requests, commands, tools, load, lib, port, replay, onSource }) {
  const { isSameCanonicalRunIdentity: same } = load("src/lib/turnRuntimeContract.ts");
  const { sameRuntimeV2File } = lib("fileIdentity");
  const { resolveWorkspaceMutationTargets } = load("src/lib/workspaceMutationTools.ts");
  const { estimateTokens, estimateMessagesTokens } = load("src/lib/contextTrim.ts");
  const { exactSourceLineRecords } = load("src/lib/readFileWindow.ts");
  const { sha256Hex } = load("src/lib/sha256.ts");
  const { preflightWorkspaceMutation } = load("src/lib/workspaceMutationPreflight.ts");
  const { deriveRuntimeV2ProviderEffectFacts: derive } = port("executionProviderEffectFacts");
  const { materializedRuntimeV2SourceCoverage: coverage } = port("executionProviderSourceCoverage");
  const { validateRuntimeV2MutationLease: validate, acceptsRuntimeV2PatchMatch,
    runtimeV2MaterializedSourceCoversMutation: covers } = port("correctiveMutationPolicy");
  const { createRuntimeV2ExecuteRequestAssembler: assembler, directDecisionTargets } = port("executionProviderRequestContext");
  const { runtimeV2EditableSourceAnchor } = port("executionProviderInstruction");
  const { createExecuteHistoryCompactionState } = port("executionProviderDecisionView");
  const owner = aggregate.run.identity;
  const workspace = aggregate.turn.workspaceKey;
  const logged = name => rows.filter(r => r.event === "store.runtime_v2_" + name);
  const byKey = name => new Map(logged(name).map(r => [r.payload.commandKey, r.payload]));
  const budgets = byKey("context_prepared"), audits = byKey("provider_context_audit");
  const cases = new Map();
  for (const receipt of tools) {
    if (!same(receipt.run, owner) || receipt.status !== "blocked" ||
        !["mutation_target_lease_mismatch", "mutation_source_lease_missing"].includes(receipt.failureReasonCode)) continue;
    const p = commands.get(receipt.idempotencyKey)?.payload;
    if (!p || !["apply_patch", "replace_in_file"].includes(p.toolName)) continue;
    const targets = resolveWorkspaceMutationTargets(p.toolName, p.arguments);
    if (targets.length !== 1) continue;
    const target = targets[0];
    const response = events.findLast(e => e.sequence < receipt.sequence && e.type === "provider.responded" &&
      same(e.run, owner) && e.result.toolCalls?.some(c => c.id === p.toolCallId &&
        c.name === p.toolName && isDeepStrictEqual(c.arguments, p.arguments)));
    assert.ok(response, "Missing original provider proposal");
    assert.ok(logged("tool_execution_blocked").some(r => r.payload.reason === receipt.failureReasonCode &&
      r.payload.toolName === p.toolName && sameRuntimeV2File(r.payload.target, target, workspace) &&
      Math.abs(r.timestamp * 1000 - receipt.at) < 1000), "Missing matching debug-log refusal");
    const group = cases.get(response.idempotencyKey) ?? [];
    group.push({ p, receipt, target });
    cases.set(response.idempotencyKey, group);
  }
  assert.ok(cases.size, "No matching single-target source refusal");
  const stickyState = createExecuteHistoryCompactionState();
  const controlState = createExecuteHistoryCompactionState();
  const earlierSuccessfulEdits = { recorded: 0, coveredWithoutReuse: 0, coveredWithReuse: 0 };
  const results = [];
  let projected = 0;
  for (const request of requests) {
    if (!same(request.command.run, owner)) continue;
    const key = request.command.idempotencyKey;
    const budget = budgets.get(key), audit = audits.get(key);
    if (!budget || !audit) {
      assert.ok(!cases.has(key), "Missing refusal request budget");
      continue;
    }
    const state = replay(events.slice(0, request.sequence));
    const facts = derive(state);
    const live = port("executionTypes").createRuntimeV2LiveExecutionState();
    port("executionProviderHistory").restoreRuntimeV2ExecutionHistory(live, state);
    const conversation = [{ role: "user", content: state.objective.text }, ...live.messages];
    const project = (providerEffectFacts, stickyState) => assembler({
      workspace, stickyState, providerEffectFacts,
      contextLimit: budget.inputBudget + budget.maxOutputTokens, maxOutputTokens: budget.maxOutputTokens,
      inputBudget: budget.inputBudget - (audit.estimates?.workspaceRules ?? 0) - (audit.estimates?.skillCatalog ?? 0),
      toolSchemaTokens: estimateTokens("x".repeat(budget.approximateToolSchemaChars)),
      pendingTargetPaths: directDecisionTargets(state),
      diagnosticSourceHints: port("executionValidationCorrection").deriveRuntimeV2ValidationCorrectionWindow(state).diagnosticSourceHints,
      decisionInstructionFor: ranges => ({ role: "user", content: runtimeV2EditableSourceAnchor(ranges) }),
      projectHistory: messages => messages, protocolInstructions: [], visualMessages: [], clearCoverage() {},
      measureMessages: estimateMessagesTokens,
    })(conversation);
    const revoked = new Set(facts.invalidatedSourceReadToolCallIds);
    for (const [id, fact] of facts.sourceReadVersionsByToolCallId) if (fact.revalidated) revoked.add(id);
    const controlFacts = { ...facts, invalidatedSourceReadToolCallIds: revoked };
    const baseline = project(controlFacts, controlState);
    const { messages, coverage: visible } = project(facts, stickyState);
    projected++;
    // Only score recorded outcomes after both projections are fixed. Never
    // supply those outcomes as evidence for their own request.
    const proposed = events.find(e => e.type === "provider.responded" && e.idempotencyKey === key);
    for (const call of proposed?.result.toolCalls ?? []) {
      if (!["apply_patch", "replace_in_file"].includes(call.name)) continue;
      const success = tools.find(e => e.status === "succeeded" && same(e.run, owner) &&
        e.sequence > proposed.sequence && commands.get(e.idempotencyKey)?.payload.toolCallId === call.id);
      if (!success) continue;
      const supports = sourceCoverage => covers({ toolName: call.name, args: call.arguments,
        target: success.presentation?.target, sourceCoverage, workspace });
      const before = supports(baseline.coverage), after = supports(visible);
      earlierSuccessfulEdits.recorded++;
      if (before) earlierSuccessfulEdits.coveredWithoutReuse++;
      if (after) earlierSuccessfulEdits.coveredWithReuse++;
      assert.ok(!before || after, "Lost visible source for a previously supported edit");
    }
    if (!cases.has(key)) continue;
    const snapshot = lib("checkpoint").createRuntimeV2Checkpoint({
      aggregate: state, revision: state.events.length, updatedAt: request.at,
    });
    const ports = { live, context: { runWorkspace: workspace, turnId: owner.turnId },
      get: () => ({ runtimeV2Checkpoints: { [owner.turnId]: snapshot } }) };
    for (const { p, target, receipt } of cases.get(key)) {
      const matches = path => sameRuntimeV2File(path, target, workspace);
      const check = ranges => {
        live.mutationSourceCoverageByToolCallId.set(p.toolCallId, ranges);
        return validate({ ports, toolCallId: p.toolCallId, toolName: p.toolName, args: p.arguments, target });
      };
      const prior = state.events.findLast(e => e.type === "tool.completed" && e.status === "succeeded" &&
        e.evidence.some(item => item.kind === "mutation" && matches(item.target)));
      const version = prior?.evidence.find(item => item.kind === "mutation" && matches(item.target))?.version;
      const sources = new Set([...facts.sourceReadVersionsByToolCallId].filter(([, f]) =>
        f.revalidated && matches(f.target)).map(([id]) => id));
      // An independent bounded control and the identical final projection
      // with only fragment eligibility turned off isolate the gate change.
      const baselineAllowed = check(baseline.coverage)?.allowed === true;
      const controlCoverage = coverage(messages, workspace, controlFacts);
      const control = check(controlCoverage);
      const result = check(visible);
      if (onSource) {
        const { explainSourceCoverage, sourceProjectionDiagnostic } = port("executionSourceDiagnostics");
        const explain = (effects, projected) => explainSourceCoverage(effects, projected, target, p.toolName, p.arguments, workspace);
        onSource({ request: request.sequence, blocked: receipt.sequence, ...sourceProjectionDiagnostic(visible, visible),
          withoutReuse: explain(controlFacts, controlCoverage), withReuse: explain(facts, visible) });
      }
      const record = { request: request.sequence, blocked: receipt.sequence, at: new Date(receipt.at).toISOString(),
        reason: receipt.failureReasonCode, previousWrite: prior?.sequence, projection: stickyState.lastDisposition,
        baselineAllowed, wholeVersionOnly: control?.allowed === true, withFragments: result?.allowed === true };
      results.push(record);
      if (!result?.allowed || control?.allowed) continue;
      const image = prior?.presentation?.diff?.new;
      assert.ok(typeof image === "string" && "sha256-" + sha256Hex(image) === version);
      assert.equal(result.lease.version, version);
      assert.equal(result.lease.complete, false);
      const ranges = windows => windows.map(w => [w.startLine, w.endLine]).sort((a, b) => a[0] - b[0]);
      record.originalRanges = ranges(control?.lease?.windows ?? []);
      record.currentRanges = ranges(result.lease.windows);
      record.version = version;
      const hidden = messages.map(m => m.role === "tool" && sources.has(m.tool_call_id) ? { ...m, content: "" } : m);
      record.withoutReadBody = check(coverage(hidden, workspace, facts))?.allowed === true;
      assert.equal(record.withoutReadBody, false);
      const preflight = await preflightWorkspaceMutation({
        toolName: p.toolName, args: p.arguments, workspaceRoot: workspace,
        readFile: async path => { assert.ok(matches(path)); return image; },
        acceptPatchMatch: (_, staged, text) => acceptsRuntimeV2PatchMatch(result.lease, image, staged, text),
      });
      assert.equal(preflight.ok, true, "Recorded source must admit the patch in a read-only preview");
      record.preview = "accepted";
      const requested = p.toolName === "apply_patch"
        ? load("src/lib/applyPatchTool.ts").parseApplyPatch(p.arguments.patch).operations[0].hunks[0].oldText
        : p.arguments.search_text;
      const block = image.includes(requested) ? requested : requested.replace(/\n$/, "");
      const at = image.indexOf(block);
      assert.ok(at >= 0 && block.length);
      const start = image.slice(0, at).split(/\r\n|\r|\n/).length;
      record.firstBlock = [start, start + exactSourceLineRecords(block).length - 1];
      // Change the matched line in an isolated copy with a matching new
      // digest. The guard must detect the lost range even with valid hashes.
      const changed = image.slice(0, at) + (image[at] === "#" ? "_" : "#") + image.slice(at + 1);
      const altered = { ...prior, modelContent: undefined,
        presentation: { ...prior.presentation, diff: { ...prior.presentation.diff, new: changed } },
        evidence: prior.evidence.map(item => item.kind === "mutation" && matches(item.target)
          ? { ...item, version: "sha256-" + sha256Hex(changed) } : item) };
      const changedFacts = derive({ ...state, events: state.events.map(e => e === prior ? altered : e) });
      const changedResult = check(coverage(messages, workspace, changedFacts));
      record.withChangedBlock = changedResult?.allowed === true;
      record.otherLinesSurvived = changedResult?.lease?.version === "sha256-" + sha256Hex(changed);
      assert.equal(record.withChangedBlock, false);
    }
    cases.delete(key);
    if (!cases.size) break;
  }
  assert.equal(cases.size, 0);
  assert.ok(results.some(r => r.preview === "accepted"), "No historical refusal recovered by source fragments");
  return { mode: "read-only reconstructed decision prefixes", projected, earlierSuccessfulEdits, results };
}
