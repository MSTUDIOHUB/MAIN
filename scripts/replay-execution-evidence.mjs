// Local, read-only replay. No provider dispatch, shell execution or checkpoint write.
// node scripts/replay-execution-evidence.mjs --run RUN_ID [--log FILE --db FILE] [--verify] [--progress | --verify-progress] [--verify-source-reuse] [--verify-log]
import { verifyRuntimeDiagnostics } from "./replay-runtime-diagnostics.mjs";
import { replayExecutionProgress } from "./replay-execution-progress.mjs";
import { replaySourceReuse } from "./replay-source-reuse.mjs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parseAgentRuntimeLog } from "./analyze-agent-runtime-log.mjs";
import { createTsModuleLoader } from "../tests/node/tsModuleLoader.mjs";

const { values: { run, log, db, verify, progress, "verify-progress": verifyProgress, "verify-source-reuse": verifySourceReuse,
  "verify-log": verifyLog } } = parseArgs({ options: {
  run: { type: "string" }, verify: { type: "boolean" },
  progress: { type: "boolean" }, "verify-progress": { type: "boolean" },
  "verify-source-reuse": { type: "boolean" },
  "verify-log": { type: "boolean" },
  log: { type: "string", default: join(homedir(), "Library/Logs/com.localagent.ide/main-debug.log") },
  db: { type: "string", default: join(homedir(), "Library/Application Support/com.localagent.ide/sessions/session-store.sqlite3") },
} });
if (!run) throw Error("Specify --run RUN_ID and optionally --log FILE --db FILE.");
const text = readFileSync(log, "utf8");
const rows = parseAgentRuntimeLog(text).filter(r => r.payload.runId === run);
const turns = new Set(rows.map(r => r.payload.turnId).filter(Boolean));
if (turns.size !== 1) throw Error("Expected exactly one matching turn in the log.");
const [turnId] = turns;
const store = new DatabaseSync(db, { readOnly: true });
let saved;
let feedbackBlocks = [];
try {
  const hasSplitTables = Boolean(
    store.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_runtime_checkpoints'").get(),
  );
  if (hasSplitTables) {
    const splitRows = store.prepare(
      "SELECT workspace, session_id, revision, updated_at, header_json FROM session_runtime_checkpoints WHERE turn_id = ?",
    ).all(turnId);
    for (const row of splitRows) {
      const eventRows = store.prepare(
        "SELECT event_json FROM session_runtime_checkpoint_events WHERE workspace = ? AND session_id = ? AND turn_id = ? ORDER BY seq ASC",
      ).all(row.workspace, row.session_id, turnId);
      const events = eventRows.map(item => JSON.parse(item.event_json));
      if (!events.some(e => e.run?.runId === run)) continue;
      if (saved) throw Error("Ambiguous checkpoint.");
      saved = {
        ...JSON.parse(row.header_json),
        revision: row.revision,
        updatedAt: row.updated_at,
        events,
      };
      if (progress || verifyProgress || verifyLog) {
        const snapRow = store.prepare(
          "SELECT snapshot_json FROM session_snapshots WHERE workspace = ? AND session_id = ?",
        ).get(row.workspace, row.session_id);
        if (snapRow) {
          const snap = JSON.parse(snapRow.snapshot_json);
          const taskFlow = snap.runtimeSnapshot?.taskFlow ?? snap.messages;
          if (Array.isArray(taskFlow)) feedbackBlocks = taskFlow.filter(block => block.turnId === turnId);
        }
      }
    }
  }
  if (!saved) {
    for (const row of store.prepare("SELECT snapshot_json FROM session_snapshots WHERE instr(snapshot_json, ?) > 0").iterate(turnId)) {
      const snap = JSON.parse(row.snapshot_json);
      const runtime = snap.runtimeSnapshot;
      const cp = runtime?.runtimeV2Checkpoints?.[turnId];
      if (!cp?.events?.some(e => e.run?.runId === run)) continue;
      if (saved) throw Error("Ambiguous checkpoint.");
      saved = cp;
      const taskFlow = runtime?.taskFlow ?? snap.messages;
      if ((progress || verifyProgress || verifyLog) && Array.isArray(taskFlow)) {
        feedbackBlocks = taskFlow.filter(block => block.turnId === turnId);
      }
    }
  }
} finally { store.close(); }
const load = createTsModuleLoader();
const lib = name => load("src/lib/runtime/" + name + ".ts");
const port = name => load("src/store/runtime/" + name + ".ts");
const { normalizeRuntimeV2Checkpoint, createRuntimeV2Checkpoint, replayRuntimeV2Events } = lib("checkpoint");
const checked = saved && normalizeRuntimeV2Checkpoint(saved, { turnId });
if (!checked || checked.aggregate.run?.identity.runId !== run) throw Error("Missing or invalid run checkpoint.");
const { events, aggregate } = checked;
const { decideNextCommands } = lib("decision");
const { commandObservation } = lib("commandObservation");
const { runtimeV2ProviderToolCallIdentity, completedRuntimeV2ProviderToolCallIdentities } = port("providerReadReceipts");
const { deriveRuntimeV2ProviderEffectFacts } = port("executionProviderEffectFacts");
const { rememberRuntimeV2ProviderResult } = port("executionProviderHistory");
const { runtimeV2ExecuteTerminalDecision } = port("executionOutcome");
const { canRuntimeV2RequestConcludeWithProse, stalledReasoningCharLimit } = port("executionProviderRequestPolicy");
const { shouldStopReasoningOnlyStream } = load("src/lib/streaming.ts");
const { validationResultEvent } = port("executionEvidence");
const { deriveRuntimeV2ValidationBoundary, latestRuntimeV2WorkspaceChange } = lib("validationReceipt");
const { runtimeV2NovelExecutionObservationSequences } = lib("executionObservationProgress");
const { deriveRuntimeV2ProviderRecoveryWindow } = lib("providerRecoveryWindow");
const { sameRuntimeV2File } = lib("fileIdentity");
const commands = new Map(events.filter(e => e.type === "command.scheduled").map(e => [e.command.idempotencyKey, e.command]));
const tools = events.filter(e => e.type === "tool.completed" && e.run.runId === run);
const receipts = new Map(tools.map(e => [e.idempotencyKey, e]));
const logged = new Map(rows.filter(r => r.event === "store.runtime_v2_tool_execution_completed")
  .map(({ payload: p }) => [p.commandKey, p]));
const requests = events.filter(e => e.type === "command.scheduled" && e.command.kind === "request_model" && e.command.run.runId === run);
const novel = runtimeV2NovelExecutionObservationSequences(aggregate);
const inconclusive = tools.filter(e => commandObservation(commands.get(e.idempotencyKey), e)?.kind === "inconclusive");
const inconclusiveCalls = new Set(inconclusive.map(e => {
  const p = commands.get(e.idempotencyKey).payload;
  return runtimeV2ProviderToolCallIdentity({ name: p.toolName, arguments: p.arguments });
}));
const replay = prefix => {
  const state = replayRuntimeV2Events(prefix);
  if (!state) throw Error("Invalid event transition in prefix ending at " + prefix.at(-1)?.sequence);
  return state;
};
const duplicates = rows.filter(r => r.event === "store.runtime_v2_provider_action_rejected" &&
  r.payload.reason === "already_completed" && inconclusiveCalls.has(r.payload.actionIdentity));
const stillClosed = new Set();
for (const event of inconclusive) {
  const p = commands.get(event.idempotencyKey).payload;
  const messages = [
    { role: "assistant", tool_calls: [{ id: p.toolCallId, function: { name: p.toolName, arguments: JSON.stringify(p.arguments) } }] },
    { role: "tool", tool_call_id: p.toolCallId, content: event.modelContent },
  ];
  const facts = deriveRuntimeV2ProviderEffectFacts(replay(events.slice(0, event.sequence + 1)));
  for (const id of completedRuntimeV2ProviderToolCallIdentities(messages, facts)) stillClosed.add(id);
}
// Compare measured private-only stream lengths to the new guard under
// local automatic reasoning. This is not a timing or provider simulation.
const draftGuards = rows.filter(r => r.event === "store.runtime_v2_provider_reasoning_truncated" &&
  r.payload.truncationKind === "reasoning_without_action").map(({ payload }) => {
  const request = requests.find(e => e.command.idempotencyKey === payload.commandKey);
  const opened = rows.find(r => r.event === "store.runtime_v2_provider_request_opened" && r.payload.commandKey === payload.commandKey);
  const pressure = request && deriveRuntimeV2ProviderRecoveryWindow(replay(events.slice(0, request.sequence)))?.pressure;
  const localAutoLimit = stalledReasoningCharLimit(pressure, opened?.payload.maxOutputTokens, true);
  return { sequence: request?.sequence, recordedChars: payload.reasoningChars, localAutoLimit,
    wouldStopPrivateOnlyStream: shouldStopReasoningOnlyStream({ reasoningChars: payload.reasoningChars,
      visibleChars: payload.actionChars, toolCallCount: 0, reasoningOnlyCharLimit: localAutoLimit }) };
});
const changes = [];
const gates = [];
const fork = [];
const pending = new Map();
for (const e of events) {
  if (e.type === "provider.responded" && e.result.withheldReason === "awaiting_verification" && e.run.runId === run) {
    const result = rows.find(r => r.event === "store.runtime_v2_provider_result" && r.payload.commandKey === e.idempotencyKey);
    if (result?.payload.withheldReason !== e.result.withheldReason) throw Error("Withheld response cannot be matched to log.");
    const request = commands.get(e.idempotencyKey);
    const evaluate = prefix => {
      const state = replay(prefix);
      const reporting = canRuntimeV2RequestConcludeWithProse({ aggregate: state, requestMode: request.payload.mode });
      const { withheldReason: _recorded, ...answer } = e.result;
      const live = { messages: [] };
      const withheldReason = rememberRuntimeV2ProviderResult({ live }, answer, request, undefined, reporting);
      const response = { ...e, result: withheldReason ? { ...answer, withheldReason } : answer };
      const after = replay([...prefix, response]);
      const outcome = runtimeV2ExecuteTerminalDecision({ aggregate: after, signal: new AbortController().signal });
      return { reporting, withheldReason: withheldReason ?? null, visibleChars: live.latestVisibleText.length,
        resultKind: outcome?.resultKind ?? null, originalAnswerPreserved: !!outcome?.finalMarkdown &&
          outcome.finalMarkdown.trim() === answer.visibleText.trim() };
    };
    gates.push({ sequence: e.sequence, withheld: result.payload.withheldReason, responseChars: result.payload.responseChars,
      originalReceipts: evaluate(events.slice(0, fork.length)), reclassifiedReceipts: evaluate(fork) });
    // Keep subsequent provider decisions out of the counterfactual.
    break;
  }
  if (e.type === "command.scheduled" && e.command.kind === "execute_tool" && e.command.payload.toolName === "run_command") {
    const old = e.command;
    const receipt = receipts.get(old.idempotencyKey);
    const record = logged.get(old.idempotencyKey);
    if (receipt && record?.status === receipt.status && receipt.receiptOrigin !== "replayed" &&
        (receipt.status === "succeeded" && receipt.evidence.some(item => item.kind === "tool" && item.version) ||
        receipt.status === "failed" && receipt.failureReasonCode === "command_exit_nonzero" && record.failureReasonCode === receipt.failureReasonCode)) {
      const state = replay(fork);
      const next = latestRuntimeV2WorkspaceChange(state) && decideNextCommands(state).find(c =>
        c.kind === "execute_validation" && c.payload.toolCallId === old.payload.toolCallId &&
        c.payload.toolName === old.payload.toolName && isDeepStrictEqual(c.run, old.run) &&
        isDeepStrictEqual(c.payload.arguments, old.payload.arguments));
      const auth = next?.payload.validationAuthority;
      const boundary = auth && deriveRuntimeV2ValidationBoundary(state, auth.targetPaths);
      // No invented hashes or script scopes. Only promote a directly scoped file
      // check with a native result and independently observed boundary versions.
      const files = load("src/lib/validationContract.ts").checkedSourceFiles(old.payload.arguments.command,
        load("src/lib/toolExecutionContract.ts").getShellToolCwd(old.payload.arguments), state.turn.workspaceKey);
      if (auth?.kind === "direct_execute" && !auth.contractSlot && files?.length &&
          boundary.validatedMutationVersions?.length && boundary.validatedMutationVersions.every(item =>
            receipt.verifiedUnchangedWorkspaceVersions?.some(v => v.version === item.version &&
              sameRuntimeV2File(v.target, item.target, state.turn.workspaceKey)))) {
        pending.set(old.idempotencyKey, next);
        fork.push({ ...e, command: next });
        continue;
      }
    }
  }
  if (e.type === "projection.published" && pending.has(e.dispatchCommandKey)) {
    const key = pending.get(e.dispatchCommandKey).idempotencyKey;
    fork.push({ ...e, dispatchCommandKey: key, projection: {
      ...e.projection, dedupeKey: e.projection.dedupeKey.replace(e.dispatchCommandKey, key),
    } });
    continue;
  }
  if (e.type === "tool.completed" && pending.has(e.idempotencyKey)) {
    const next = pending.get(e.idempotencyKey);
    const snapshot = createRuntimeV2Checkpoint({ aggregate: replay(fork), revision: fork.length, updatedAt: e.at });
    const input = { context: { turnId }, get: () => ({ runtimeV2Checkpoints: { [turnId]: snapshot } }) };
    const verdict = validationResultEvent(input, next, e.status === "succeeded",
      e.evidence.filter(item => item.kind === "tool").map(item => ({ ...item, kind: "validation" })),
      e.failureKind, e.presentation, e.failureReasonCode);
    const { at, sequence, eventId, schemaVersion } = e;
    fork.push({ at, sequence, eventId, schemaVersion, ...verdict });
    changes.push({ sequence, passed: verdict.passed, versions: verdict.validatedMutationVersions?.length });
    pending.delete(e.idempotencyKey);
    continue;
  }
  fork.push(e);
}
if (pending.size) throw Error("Incomplete tool history.");
const peak = numbers => Math.max(0, ...numbers.map(n => n ?? 0));
const tasks = lib("turnTasks").deriveRuntimeV2TurnTasks(aggregate);
const report = {
  ...(verifySourceReuse ? { sourceReuse: await replaySourceReuse({
    rows, events, aggregate, requests, commands, tools, load, lib, port, replay,
  }) } : {}),
  ...(progress || verifyProgress ? { progress: replayExecutionProgress({
    rows, events, aggregate, requests, feedbackBlocks, load, lib, port, replay, verify: verifyProgress,
  }) } : {}),
  run, logRecords: rows.length, events: events.length, decisions: requests.length, toolReceipts: tools.length, validations: events.filter(e => e.type === "validation.completed" && e.run.runId === run).length,
  inconclusive: inconclusive.map(e => e.sequence), inconclusiveCountedAsProgress: inconclusive.filter(e => novel.has(e.sequence)).length,
  originalDuplicateBlocksForInconclusive: duplicates.length,
  stillMarkedCompleted: duplicates.filter(r => stillClosed.has(r.payload.actionIdentity)).length,
  draftGuards,
  recoveryPeak: {
    recorded: peak(requests.map(e => e.command.payload.recoveryPressure?.occurrence)),
    replayed: peak(requests.map(e => deriveRuntimeV2ProviderRecoveryWindow(replay(events.slice(0, e.sequence)))?.pressure?.occurrence)),
  },
  reproductions: lib("commandReproduction").commandReproductions(aggregate).map(({ target, ...item }) => item),
  checklist: tasks.map(({ status, reasonCode }) => ({ status, reasonCode })), changes, gates,
};
if (verifyLog) report.log = await verifyRuntimeDiagnostics(text, report, {
  events, aggregate, requests, commands, tools, feedbackBlocks, load, lib, port, replay, verify: verifyProgress,
});
console.log(JSON.stringify(report, null, 2));
if (verify && (!gates.length || report.stillMarkedCompleted || report.inconclusiveCountedAsProgress ||
    gates.some(g => g.originalReceipts.withheldReason !== g.withheld || g.reclassifiedReceipts.withheldReason ||
      g.reclassifiedReceipts.resultKind !== "success" || !g.reclassifiedReceipts.originalAnswerPreserved))) {
  throw Error("Replay failed to reproduce the original hold and release the same answer with current evidence.");
}
