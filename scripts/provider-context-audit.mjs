const AUDIT_EVENT = "store.runtime_v2_provider_context_audit";
const AUDIT_SETTLED_EVENT = "store.runtime_v2_provider_context_audit_settled";
const WIRE_EVENTS = new Set(["store.runtime_v2_provider_wire_shape", "store.runtime_v2_plan_provider_response_shape"]);
const SECTIONS = ["workspaceRules", "skillCatalog", "skillBody", "mcpSchema"];
const PREFIX_CHANGES = new Set(["model", "endpoint", "protocol", "tool_order", "tool_schema", "compaction",
  "system_context", "message_history", "request_options"]);
const CONFIGURATION_CHANGES = new Set(["model", "endpoint", "protocol"]);
const CACHE_CLIFF_MIN_RATIO_DROP = 0.25;
const CACHE_CLIFF_MIN_TOKENS_LOST = 1024;
const TOP_STEPS = 5;

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function timestampMs(value) {
  return /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) * 1000 : Date.parse(value);
}

function sumKnown(values) {
  const known = values.filter(value => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

function usageFields(usage) {
  const inputTokens = count(usage.inputTokens);
  const reportedCache = count(usage.cachedInputTokens);
  const cachedInputTokens = inputTokens !== null && reportedCache !== null && reportedCache <= inputTokens ? reportedCache : null;
  return {
    inputTokens, cachedInputTokens, outputTokens: count(usage.outputTokens),
    uncachedInputTokens: cachedInputTokens === null ? null : inputTokens - cachedInputTokens,
    cacheHitRatio: inputTokens && cachedInputTokens !== null ? cachedInputTokens / inputTokens : null,
  };
}

/** Old native Rust logs expose transport identity only in non-JSON lines. Use it
 * locally to check comparability without copying model strings or URLs into reports. */
function legacyWireStreams(logText) {
  const streams = new Map();
  for (const line of logText?.split(/\r?\n/u) || []) {
    const stream = line.match(/\[start_chat_stream\] stream_id=(\S+) method=POST url=(\S+).*?\bmodel=(.*?) (?=messages_len=|stream=|tools_len=|max_tokens=)/u);
    if (!stream) continue;
    const [, id, url, model] = stream;
    const endpoint = url.split(/[?#]/u)[0];
    const protocol = endpoint.endsWith("/api/chat") ? "ollama" : endpoint.endsWith("/responses") ? "openai_responses" :
      endpoint.endsWith("/messages") ? "anthropic" : endpoint.endsWith("/chat/completions") ? "openai_chat" : null;
    streams.set(id, { endpoint, model, protocol });
  }
  return streams;
}

function mainContext(payload) {
  return {
    names: Array.isArray(payload.allowedToolNames) ? payload.allowedToolNames :
      Array.isArray(payload.offeredToolNames) ? payload.offeredToolNames : null,
    schemaChars: count(payload.approximateToolSchemaChars),
    estimatedInputTokens: count(payload.estimatedInputTokens),
    compacted: payload.compactRecovery === true || (payload.stickyCompactionStatus
      ? rebuilt(payload.stickyCompactionStatus) : count(payload.removedDecisionMessages) > 0),
  };
}

function legacyChanges(previous, current) {
  if (!previous) return [];
  const changes = [];
  if (previous.identity && current.identity) {
    for (const key of CONFIGURATION_CHANGES) {
      if (previous.identity[key] && current.identity[key] && previous.identity[key] !== current.identity[key]) changes.push(key);
    }
  }
  if (previous.context?.names && current.context?.names) {
    const before = JSON.stringify(previous.context.names);
    const after = JSON.stringify(current.context.names);
    if (previous.context.schemaChars !== current.context.schemaChars) changes.push("tool_schema");
    else if (before !== after) changes.push(JSON.stringify([...previous.context.names].sort()) ===
      JSON.stringify([...current.context.names].sort()) ? "tool_order" : "tool_schema");
  }
  if (current.context?.compacted) changes.push("compaction");
  return changes;
}

function rebuilt(disposition) {
  return disposition === "compacted_budget" || disposition === "compacted_recovery" ||
    (typeof disposition === "string" && disposition.startsWith("compacted_invalidated:"));
}

function historyDelta(previous, row, comparable) {
  if (row.historyChange) return row.historyChange;
  if (!comparable || row.commonMessageCount === null || row.messageCount === null || previous.messageCount === null) return null;
  const length = Math.min(previous.messageCount, row.messageCount);
  if (row.commonMessageCount > length) return null;
  if (row.commonMessageCount < length) return "rewrite";
  return row.messageCount < previous.messageCount ? "trim" : row.messageCount === previous.messageCount ? "identical" : "append";
}

function summarizeRun(rows) {
  let previous;
  const steps = rows.map((row, index) => {
    const step = index + 1;
    const prefixChanges = row.source === "legacy" ? legacyChanges(previous, row) : row.prefixChanges;
    const configurationChanged = prefixChanges.some(change => CONFIGURATION_CHANGES.has(change));
    const comparable = row.source === "dispatch" ? previous?.source === "dispatch" &&
      previous.processId === row.processId && previous.dispatchSequence === row.previousDispatchSequence :
      row.source === "legacy" && previous?.source === "legacy" &&
      !!previous.identity?.protocol && !!row.identity?.protocol;
    const inputDelta = previous?.inputTokens != null && row.inputTokens !== null ? row.inputTokens - previous.inputTokens : null;
    const lostTokens = previous?.cachedInputTokens != null && row.cachedInputTokens !== null ? previous.cachedInputTokens - row.cachedInputTokens : null;
    const ratioDrop = previous?.cacheHitRatio != null && row.cacheHitRatio !== null ? previous.cacheHitRatio - row.cacheHitRatio : null;
    const cacheCliff = comparable && !configurationChanged && ratioDrop !== null &&
      ratioDrop >= CACHE_CLIFF_MIN_RATIO_DROP && lostTokens >= CACHE_CLIFF_MIN_TOKENS_LOST ? {
        lostTokens, ratioDrop, changes: prefixChanges.filter(change => !CONFIGURATION_CHANGES.has(change)),
      } : null;
    const estimateDeltas = Object.fromEntries(SECTIONS.map(section => [section,
      previous?.estimates[section] != null && row.estimates[section] != null
        ? row.estimates[section] - previous.estimates[section] : null]));
    const historyChange = historyDelta(previous, row, comparable);
    const replacedMessages = comparable && row.commonMessageCount !== null && previous.messageCount != null
      ? count(previous.messageCount - row.commonMessageCount) : null;
    previous = row;
    return {
      step, source: row.source, lane: row.lane, commandKey: row.commandKey, streamId: row.streamId,
      inputTokens: row.inputTokens, cachedInputTokens: row.cachedInputTokens, uncachedInputTokens: row.uncachedInputTokens,
      outputTokens: row.outputTokens, cacheHitRatio: row.cacheHitRatio, inputDelta, estimatedInputTokens: row.estimatedInputTokens,
      estimates: row.estimates, estimateDeltas, elapsedMs: row.elapsedMs, commonMessageCount: row.commonMessageCount,
      settled: row.settled,
      ...(row.source === "dispatch" && {
        disposition: row.disposition, attempt: row.attempt, historyChange, replacedMessages, ...row.timing,
        firstChangedMessageIndex: ["trim", "rewrite"].includes(historyChange) ? row.commonMessageCount : null,
      }),
      messageCount: row.messageCount, toolCount: row.toolCount, mcpSchemaCount: row.mcpSchemaCount,
      mcpSchemasWithoutCall: row.mcpSchemasWithoutCall, estimatedMcpTokensWithoutCall: row.estimatedMcpTokensWithoutCall,
      stopReason: row.stopReason ?? null, outcome: row.outcome ?? null,
      prefixChanges, cacheCliff, cacheComparability: configurationChanged ? "configuration_changed" : comparable ? "same_configuration" : "unknown",
    };
  });
  const peak = steps.filter(step => step.inputTokens !== null).sort((a, b) => b.inputTokens - a.inputTokens)[0];
  const sections = Object.fromEntries(SECTIONS.map(section => {
    const measured = steps.filter(step => step.estimates[section] !== null && step.estimatedInputTokens !== null);
    const tokens = sumKnown(measured.map(step => step.estimates[section]));
    const total = sumKnown(measured.map(step => step.estimatedInputTokens));
    return [section, { estimatedTokens: tokens, estimatedInputShare: total > 0 ? tokens / total : null, requests: measured.length }];
  }));
  const incompleteUsageStopReasons = {};
  for (const step of steps) {
    if (step.inputTokens === null || step.cachedInputTokens === null || step.outputTokens === null) {
      const reason = step.stopReason || (step.settled ? "missing_usage" : "unsettled");
      incompleteUsageStopReasons[reason] = (incompleteUsageStopReasons[reason] || 0) + 1;
    }
  }
  return {
    parentRunId: rows.find(row => row.parentRunId)?.parentRunId ?? null,
    requests: steps.length,
    reportedInputRequests: steps.filter(step => step.inputTokens !== null).length,
    reportedCacheRequests: steps.filter(step => step.cachedInputTokens !== null).length,
    reportedOutputRequests: steps.filter(step => step.outputTokens !== null).length,
    incompleteUsageStopReasons,
    inputTokens: sumKnown(steps.map(step => step.inputTokens)),
    cachedInputTokens: sumKnown(steps.map(step => step.cachedInputTokens)),
    uncachedInputTokens: sumKnown(steps.map(step => step.uncachedInputTokens)),
    outputTokens: sumKnown(steps.map(step => step.outputTokens)),
    peak: peak ? { step: peak.step, inputTokens: peak.inputTokens } : null,
    topInputSpikes: steps.filter(step => step.inputDelta > 0).sort((a, b) => b.inputDelta - a.inputDelta).slice(0, TOP_STEPS),
    cacheCliffs: steps.filter(step => step.cacheCliff).map(step => ({ step: step.step, ...step.cacheCliff })),
    configurationChanges: steps.filter(step => step.cacheComparability === "configuration_changed")
      .map(step => ({ step: step.step, changes: step.prefixChanges.filter(change => CONFIGURATION_CHANGES.has(change)) })),
    sections,
    mcpSchemasWithoutCall: sumKnown(steps.map(step => step.mcpSchemasWithoutCall)),
    estimatedMcpTokensWithoutCall: sumKnown(steps.map(step => step.estimatedMcpTokensWithoutCall)),
    steps,
  };
}

export function analyzeProviderContextAudit(events, logText) {
  const streams = legacyWireStreams(logText);
  const contexts = new Map();
  const streamIds = new Map();
  const modernCommands = new Set();
  const seen = new Set();
  const prepared = new Map();
  const timingFields = ["laneWaitMs", "firstChunkMs", "firstModelMs", "firstToolMs", "firstTextMs",
    "reasoningBudgetMs", "requestTimeoutMs"];
  const rowsByRun = new Map();
  const settlements = new Map(events.filter(event => event?.event === AUDIT_SETTLED_EVENT && event.payload?.schemaVersion === 1)
    .map(event => [JSON.stringify([event.payload.processId, event.payload.dispatchSequence, event.payload.runId]), event.payload]));
  const add = (runId, row) => {
    if (!rowsByRun.has(runId)) rowsByRun.set(runId, []);
    rowsByRun.get(runId).push(row);
  };
  for (const event of events) {
    const p = event?.payload;
    const request = p?.commandKey && JSON.stringify([p.turnId, p.runId, p.commandKey]);
    if (event?.event === "store.runtime_v2_context_prepared" && request) {
      prepared.set(request, { disposition: p.stickyCompactionStatus, sent: false });
    }
    if (event?.event !== AUDIT_EVENT || !p?.runId || p.schemaVersion !== 1 || !p.processId || count(p.dispatchSequence) === null) continue;
    const key = JSON.stringify([p.processId, p.dispatchSequence, p.runId]);
    if (seen.has(key)) continue;
    seen.add(key);
    modernCommands.add(JSON.stringify([p.runId, p.commandKey]));
    const settlement = settlements.get(key);
    // Older traces tagged every shortened prefix as a new compaction.
    // A preparation belongs to one dispatch. Later attempts can rebuild,
    // but their own disposition was not recorded in those traces.
    const context = request && prepared.get(request);
    const disposition = p.disposition ?? (context?.sent ? "retry" : context?.disposition) ?? null;
    const attempt = p.attempt ?? (context?.sent ? "retry" : context ? "initial" : null);
    if (context) context.sent = true;
    let changes = Array.isArray(p.prefixChanges) ? p.prefixChanges.filter(change => PREFIX_CHANGES.has(change)) : [];
    if (disposition && !rebuilt(disposition)) changes = changes.filter(change => change !== "compaction");
    if (rebuilt(disposition) && count(p.previousDispatchSequence) !== null && !changes.includes("compaction")) changes.push("compaction");
    add(p.runId, {
      source: "dispatch", parentRunId: p.parentRunId, commandKey: p.commandKey, streamId: p.streamId ?? null, lane: p.lane,
      processId: p.processId, dispatchSequence: p.dispatchSequence, at: count(p.dispatchedAt) ?? timestampMs(event.timestamp),
      ...usageFields(settlement ?? {}), estimates: Object.fromEntries(SECTIONS.map(section => [section, count(p.estimates?.[section])])),
      estimatedInputTokens: count(p.estimatedInputTokens), elapsedMs: count(settlement?.elapsedMs), commonMessageCount: count(p.commonMessageCount),
      messageCount: count(p.messageCount), toolCount: count(p.toolCount), mcpSchemaCount: count(p.mcpSchemaCount),
      mcpSchemasWithoutCall: count(settlement?.mcpSchemasWithoutCall), estimatedMcpTokensWithoutCall: count(settlement?.estimatedMcpTokensWithoutCall),
      settled: !!settlement,
      outcome: typeof settlement?.outcome === "string" && settlement.outcome.trim() ? settlement.outcome.trim() : null,
      stopReason: typeof settlement?.stopReason === "string" && settlement.stopReason.trim() ? settlement.stopReason.trim() : null,
      previousDispatchSequence: count(p.previousDispatchSequence),
      prefixChanges: changes, disposition, attempt, historyChange: p.historyChange,
      timing: { ...Object.fromEntries(timingFields.map(field => [field, count(settlement?.[field])])),
        outcome: settlement?.outcome ?? null, stopReason: settlement?.stopReason ?? null },
    });
  }
  const seenLegacy = new Set();
  for (const event of events) {
    const p = event?.payload;
    if (!p?.runId || !p.commandKey) continue;
    const key = JSON.stringify([p.runId, p.commandKey]);
    if (event.event === "store.runtime_v2_context_prepared" || event.event === "store.runtime_v2_plan_provider_request_opened") {
      contexts.set(key, mainContext(p));
    } else if (event.event === "store.runtime_v2_provider_request_timing" && p.stage === "first_chunk" && p.streamId) {
      streamIds.set(key, p.streamId);
    } else if (WIRE_EVENTS.has(event.event) && !modernCommands.has(key)) {
      const streamId = p.streamId ?? streamIds.get(key) ?? null;
      const dedupeKey = JSON.stringify([key, streamId ?? event.timestamp]);
      if (seenLegacy.has(dedupeKey)) continue;
      seenLegacy.add(dedupeKey);
      const context = contexts.get(key);
      add(p.runId, {
        source: "legacy", commandKey: p.commandKey, streamId, lane: p.providerUsage ? "plan" : "main",
        at: timestampMs(event.timestamp), identity: streams.get(streamId), context,
        ...usageFields(p.providerUsage ?? p), estimates: Object.fromEntries(SECTIONS.map(section => [section, null])),
        estimatedInputTokens: context?.estimatedInputTokens ?? null, elapsedMs: count(p.dispatchElapsedMs), commonMessageCount: null,
        messageCount: null, toolCount: context?.names?.length ?? null, mcpSchemaCount: null,
        mcpSchemasWithoutCall: null, estimatedMcpTokensWithoutCall: null, settled: true,
      });
    }
  }
  return new Map([...rowsByRun].map(([runId, rows]) => [runId, summarizeRun(rows.sort((a, b) =>
    a.at - b.at || (a.processId && a.processId === b.processId ? a.dispatchSequence - b.dispatchSequence : 0)))]));
}
