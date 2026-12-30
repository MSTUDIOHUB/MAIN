import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { turnIntervals } = load("src/lib/chat/turnTiming.ts");
const { turnQueryResults } = load("src/lib/chat/turnQueryResults.ts");

test("timeline uses each command's receipt even when it arrives out of order and leaves missing ends open", () => {
  const scheduled = (at, idempotencyKey, kind = "execute_tool") => ({ type: "command.scheduled", at,
    command: { kind, idempotencyKey, payload: { toolName: idempotencyKey } } });
  const result = turnIntervals([
    scheduled(1, "provider", "request_model"),
    { type: "provider.responded", idempotencyKey: "provider", at: 21 },
    scheduled(22, "read"), scheduled(23, "list"),
    { type: "tool.completed", idempotencyKey: "list", at: 24, status: "succeeded" },
    { type: "tool.completed", idempotencyKey: "read", at: 41, status: "failed" },
    { type: "command.completed", idempotencyKey: "read", at: 42, status: "succeeded" },
    { type: "run.wait_started", requestId: "q", at: 43 },
    { type: "run.wait_ended", requestId: "q", at: 54 },
    scheduled(55, "still-open"),
  ], [{ name: "Scout", createdAt: 5, startedAt: 10, completedAt: 45, status: "completed" }]);
  assert.deepEqual(result.map(row => [row.kind, row.start, row.end]), [
    ["model", 1, 21], ["child", 10, 45], ["tool", 22, 41], ["tool", 23, 24], ["wait", 43, 54], ["tool", 55, undefined],
  ]);
  assert.equal(result[2].status, "failed");
});

test("only complete, successful tabular query receipts yield tables, with sparse cells preserved", () => {
  const result = { type: "tool.completed", idempotencyKey: "pull", status: "succeeded",
    presentation: { toolName: "query_tabular_document", target: "/work/data.csv" },
    modelContent: JSON.stringify({ rows: [{ x: 1 }, { x: false, note: "ok" }] }) };
  const tables = turnQueryResults([result, { ...result, status: "failed" }, { ...result, status: "blocked" },
    { ...result, modelContent: result.modelContent.slice(0, -1) }, { ...result, presentation: { toolName: "read_file" } },
    { ...result, modelContent: JSON.stringify({ rows: Array(1001).fill({ x: 4 }) }) }]);
  assert.deepEqual(tables, [{ id: "pull", name: "data.csv", rows: [["x", "note"], ["1", ""], ["false", "ok"]] }]);
});
