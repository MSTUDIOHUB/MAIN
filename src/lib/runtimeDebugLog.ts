// Output policy only. No provider messages, checkpoints or caller-owned
// payloads are modified. Start a fresh snapshot on eviction or detail changes.
import { context as snapshots, wire as normalWire, usage } from "./runtimeDebugLogFields.json";

type Fields = Record<string, unknown>;
interface Trace {
  prepared?: Map<string, string>;
  sinceSnapshot: number;
  dispatch?: { identity: string; commandKey: string; usage?: unknown[] };
}

function dispatchIdentity(data: Fields) {
  return typeof data.processId === "string" && data.processId && Number.isSafeInteger(data.dispatchSequence) && Number(data.dispatchSequence) > 0
    ? JSON.stringify([data.processId, data.dispatchSequence]) : undefined;
}

/** Keep every event and every correlation key. The stable configuration
 * is repeated periodically so a rotated tail can recover a fresh baseline.
 * A missing or out-of-order settlement always retains the wire counters. */
export function createRuntimeDebugLogFilter() {
  const runs = new Map<string, Trace>();
  function select(event: string, data: Fields, detailed: boolean): Fields {
    if (!data.turnId || !data.runId) return data;
    if (event !== "runtime_v2_context_prepared" && event !== "runtime_v2_provider_request_opened" &&
        event !== "runtime_v2_provider_wire_shape" && event !== "runtime_v2_provider_context_audit" &&
        event !== "runtime_v2_provider_context_audit_settled") return data;
    const owner = JSON.stringify([data.turnId, data.runId]);
    if (detailed || data.logTruncated || data.error || data.errorCode || data.failureReasonCode) {
      runs.delete(owner);
      return data;
    }
    const trace = runs.get(owner) ?? { sinceSnapshot: 0 };
    runs.delete(owner);
    runs.set(owner, trace);
    if (runs.size > 64) runs.delete(runs.keys().next().value!);
    const commandKey = typeof data.commandKey === "string" ? data.commandKey : "";
    if (event === "runtime_v2_provider_context_audit") {
      const identity = dispatchIdentity(data);
      trace.dispatch = identity && commandKey ? { identity, commandKey } : undefined;
    } else if (event === "runtime_v2_provider_context_audit_settled") {
      if (trace.dispatch && trace.dispatch.identity === dispatchIdentity(data) && data.responseObserved === true &&
          typeof data.inputTokens === "number") {
        trace.dispatch.usage = usage.map(k => data[k]);
      }
    } else if (event === "runtime_v2_provider_wire_shape") {
      const dispatch = trace.dispatch;
      trace.dispatch = undefined;
      if (data.finishReason !== "tool_calls" || data.protocolViolation || data.clientStopReason || data.textEnvelope) return data;
      const out = { ...data };
      const defaults = Object.entries(normalWire);
      if (defaults.every(([key]) => out[key] !== undefined)) {
        for (const [key, value] of defaults) if (out[key] === value) delete out[key];
        out.wireDefaults = 1;
      }
      if (dispatch?.commandKey === commandKey &&
          dispatch.usage?.every((value, index) => value !== undefined && value === data[usage[index]])) {
        for (const field of usage) delete out[field];
        out.usageFromAudit = true;
      }
      return out;
    } else if (event === "runtime_v2_context_prepared") {
      const out = { ...data };
      const previous = trace.prepared && trace.sinceSnapshot < 32 &&
        [...trace.prepared.keys()].every(key => data[key] !== undefined) ? trace.prepared : undefined;
      const current = new Map<string, string>();
      for (const key of snapshots) {
        if (data[key] === undefined) continue;
        const value = JSON.stringify(data[key]);
        current.set(key, value);
        if (previous?.get(key) === value) {
          delete out[key];
          out.configDelta = 1;
        }
      }
      trace.prepared = current;
      trace.sinceSnapshot = previous ? trace.sinceSnapshot + 1 : 1;
      return out;
    }
    // Opening precedes preparation. Compare the actual ordered catalog
    // with the last prepared snapshot for this turn, even across commands.
    if (event === "runtime_v2_provider_request_opened" && commandKey && data.allowedToolNames &&
        trace.prepared?.get("allowedToolNames") === JSON.stringify(data.allowedToolNames)) {
      const { allowedToolNames, ...out } = data;
      return { ...out, sameTools: true };
    }
    return data;
  }
  return (event: string, data: Fields, detailed = false) => {
    try { return select(event, data, detailed); }
    catch {
      runs.clear();
      return data;
    }
  };
}
