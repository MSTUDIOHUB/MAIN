import fields from "../src/lib/runtimeDebugLogFields.json" with { type: "json" };

// Only explicit references can inherit values. A partial log (after
// rotation, truncation or a missing dispatch) leaves the reference intact.
export function restoreRuntimeLog(events) {
  const traces = new Map();
  for (const { event, payload: p } of events) {
    if (!p.turnId || !p.runId || !event.startsWith("store.runtime_v2_")) continue;
    const owner = JSON.stringify([p.turnId, p.runId]);
    if (p.logTruncated) {
      traces.delete(owner);
      continue;
    }
    if (!traces.has(owner)) traces.set(owner, {});
    const trace = traces.get(owner);
    if (event === "store.runtime_v2_context_prepared") {
      if (p.configDelta === 1) {
        if (!trace.snapshot) continue;
        for (const [key, value] of trace.snapshot) if (!(key in p)) p[key] = value;
        delete p.configDelta;
      }
      trace.snapshot = new Map(fields.context.filter(k => k in p).map(k => [k, p[k]]));
    } else if (event === "store.runtime_v2_provider_request_opened") {
      if (p.sameTools === true && trace.snapshot?.has("allowedToolNames")) {
        p.allowedToolNames = trace.snapshot.get("allowedToolNames");
        delete p.sameTools;
      }
    } else if (event === "store.runtime_v2_provider_context_audit") {
      trace.dispatch = p;
      trace.settlement = undefined;
    } else if (event === "store.runtime_v2_provider_context_audit_settled") {
      if (trace.dispatch && p.responseObserved === true && p.processId === trace.dispatch.processId &&
          p.dispatchSequence === trace.dispatch.dispatchSequence) trace.settlement = p;
    } else if (event === "store.runtime_v2_provider_wire_shape") {
      if (p.wireDefaults === 1) {
        for (const [key, value] of Object.entries(fields.wire)) if (!(key in p)) p[key] = value;
        delete p.wireDefaults;
      }
      if (p.usageFromAudit === true && p.commandKey && trace.dispatch?.commandKey === p.commandKey &&
          trace.settlement && fields.usage.every(key => key in trace.settlement)) {
        for (const key of fields.usage) p[key] = trace.settlement[key];
        delete p.usageFromAudit;
      }
      trace.dispatch = trace.settlement = undefined;
    }
  }
  return events;
}
