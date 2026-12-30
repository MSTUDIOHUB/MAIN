import type { RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import type { SubagentRunSnapshot } from "./subagents";

type Target = Pick<SubagentRunSnapshot,
  "id" | "threadId" | "sessionEpoch" | "parentTurnId" | "parentRunId" | "runId" | "attemptId">;

// Only the actual running child owns this address. No queued message or
// controller is stored in a UI snapshot, checkpoint or replacement attempt.
const controls = new Map<string, {
  run: RuntimeV2RunIdentity;
  controller: AbortController;
  guidance: Set<string>;
}>();

function address(thread: string, turn: string, job: string) {
  return JSON.stringify([thread, turn, job]);
}

function resolve(target: Target) {
  const entry = controls.get(address(target.threadId, target.parentTurnId, target.id));
  if (!entry || entry.controller.signal.aborted || !target.sessionEpoch || !target.attemptId ||
      !target.parentRunId || !target.runId) return;
  const { run } = entry;
  if (run.sessionEpoch === target.sessionEpoch && run.attemptId === target.attemptId &&
      run.parentRunId === target.parentRunId && run.runId === target.runId) return entry;
}

export function bindSubagentControl(run: RuntimeV2RunIdentity, id: string, controller: AbortController) {
  const key = address(run.sessionKey, run.turnId, id);
  const entry = { run, controller, guidance: new Set<string>() };
  function close() {
    controller.signal.removeEventListener("abort", close);
    if (controls.get(key) === entry) controls.delete(key);
    entry.guidance.clear();
  }
  if (!controller.signal.aborted) {
    controls.set(key, entry);
    controller.signal.addEventListener("abort", close, { once: true });
  }
  return {
    close,
    takeGuidance() {
      if (controls.get(key) !== entry || !entry.guidance.size) return;
      const notes = [...entry.guidance];
      entry.guidance.clear();
      return notes;
    },
  };
}

export function guideSubagentRun(target: Target, text: string): boolean {
  const entry = resolve(target);
  const note = text.trim();
  if (!entry || !note) return false;
  entry.guidance.add(note);
  return true;
}

export function cancelSubagentRun(target: Target): boolean {
  const entry = resolve(target);
  if (!entry) return false;
  entry.controller.abort();
  return true;
}

export function hasLiveSubagentController(target: Target): boolean {
  return !!resolve(target);
}
