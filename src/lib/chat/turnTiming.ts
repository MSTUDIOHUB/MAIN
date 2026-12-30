import type { RuntimeV2Event } from "../runtime-v2/events";
import type { SubagentRunSnapshot } from "../subagents";

export interface TurnInterval {
  kind: "model" | "tool" | "child" | "wait";
  name: string;
  start: number;
  end?: number;
  status?: string;
}

/** These are ledger intervals, including scheduling and approval time. A missing
 * closing receipt is not a duration or a successful zero-cost execution. */
export function turnIntervals(events: readonly RuntimeV2Event[], children: readonly SubagentRunSnapshot[]) {
  const entries: TurnInterval[] = [];
  const scheduled = new Map<string, TurnInterval>();
  const waits = new Map<string, TurnInterval>();
  for (const e of events) {
    if (!Number.isFinite(e.at)) continue;
    if (e.type === "command.scheduled") {
      const { kind, payload, idempotencyKey } = e.command;
      const model = kind === "request_model";
      if (!model && kind !== "execute_tool" && kind !== "execute_validation" && kind !== "join_subagents") continue;
      const row: TurnInterval = { kind: model ? "model" : kind === "join_subagents" ? "wait" : "tool",
        name: String(payload.toolName || kind).slice(0, 100), start: e.at };
      entries.push(row);
      scheduled.set(idempotencyKey, row);
    } else if (e.type === "run.wait_started") {
      const row: TurnInterval = { kind: "wait", name: "wait", start: e.at };
      waits.set(e.requestId, row);
      entries.push(row);
    } else if (e.type === "run.wait_ended") {
      const row = waits.get(e.requestId);
      if (row && e.at >= row.start) row.end = e.at;
      waits.delete(e.requestId);
    } else if (e.type === "command.completed" || e.type === "tool.completed" ||
      e.type === "validation.completed" || e.type === "provider.responded") {
      const row = scheduled.get(e.idempotencyKey);
      if (!row || e.at < row.start) continue;
      if (row.end == null || e.type !== "command.completed") {
        row.end = e.at;
        row.status = e.type === "provider.responded" ? "responded" : e.type === "validation.completed"
          ? e.passed ? "succeeded" : "failed" : e.status;
      }
    }
  }
  for (const child of children) {
    const start = child.startedAt ?? child.createdAt;
    const end = child.completedAt ?? child.closedAt;
    if (Number.isFinite(start)) entries.push({ kind: "child", name: child.name, start,
      end: end != null && end >= start ? end : undefined, status: child.status });
  }
  return entries.sort((a, b) => a.start - b.start);
}
