// Standalone worker. Each invocation starts with empty process memory.
// Deliberately exit at one of the three actual persistence boundaries.
import fs from "node:fs";
import { join } from "node:path";
import { createTsModuleLoader } from "../tsModuleLoader.mjs";

const [directory, cut] = process.argv.slice(2);
const runtime = createTsModuleLoader()("src/lib/runtime-v2/index.ts");
const turn = { workspaceKey: directory, sessionKey: directory + ":8", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "send" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
  runId: "run", parentRunId: null, attemptId: "attempt" };
let checkpoint = null, id = 0;
const controller = new runtime.RuntimeV2Controller({
  checkpoint: { append: async input => {
    const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
    if (result.disposition !== "committed") throw Error("unexpected conflict");
    checkpoint = result.checkpoint;
    const record = runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint });
    fs.writeFileSync(join(directory, "ledger.json"), JSON.stringify(record));
    if (input.event.type === "tool.completed" && cut === "committed") process.exit(73);
    return result;
  } },
  clockId: { now: Date.now, nextId: key => key + "-" + ++id },
  projection: { publish: async () => {} },
  provider: { request: async () => ({ toolCalls: [
    { id: "write-call", name: "run_command", arguments: { command: "npm test" } },
  ], visibleText: "", diagnostics: [] }) },
  tool: { execute: async ({ command }) => {
    fs.appendFileSync(join(directory, "effects.txt"), "saved\n");
    if (cut === "written") process.exit(73);
    return { type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded",
      evidence: [{ kind: "tool", target: "npm test", id: "E1", version: "result" }], modelContent: "exitCode: 0" };
  } },
});
await controller.admit({ turn, run, strategy: "execute", objective: "Run the command", initialPhase: "acting" });
await controller.schedule({ run, kind: "request_model", phase: "acting", idempotencyKey: "provider", payload: { mode: "execute" } });
await controller.resumeScheduled();
await controller.schedule({ run, kind: "execute_tool", phase: "acting", idempotencyKey: "write",
  payload: { toolName: "run_command", toolCallId: "write-call", arguments: { command: "npm test" } } });
if (cut === "scheduled") process.exit(73);
await controller.resumeScheduled();
throw Error("interruption was not reached");
