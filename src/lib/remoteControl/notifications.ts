import type { ActionRequest } from "../actionRequest";
import type { CapsuleLiveActivity } from "../capsuleLiveActivity";
import type { HarnessRunMarker } from "../harnessCrashTelemetry";
import type { ConversationTurn } from "../workflowModels";
import type { RemotePushEventKind } from "./protocol";

interface ObservableRun {
  activeActionRequest?: ActionRequest | null;
  harnessRunMarker?: HarnessRunMarker | null;
  conversationTurns: ConversationTurn[];
  currentTurnId: string | null;
  isGenerating: boolean;
}

type Push = (kind: RemotePushEventKind, sessionKey: string, toolName?: string) => void;

export class RemoteNotifications {
  private readonly running = new Map<string, string>();
  private readonly seen = new Set<string>();

  constructor(private readonly push: Push) {}

  reset() {
    this.running.clear();
    this.seen.clear();
  }

  private once(id: string, kind: RemotePushEventKind, sessionKey: string, toolName?: string) {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
    this.push(kind, sessionKey, toolName);
  }

  observeSystemPermission(activity: CapsuleLiveActivity, isCurrent: () => boolean) {
    if (activity.kind !== "tool" || activity.toolName !== "run_command" || !activity.systemPermission) return;
    const { sessionKey, sessionEpoch, runId, attemptId } = activity.run;
    const id = JSON.stringify(["system_permission", sessionKey, sessionEpoch, runId, attemptId,
      activity.key, activity.systemPermission]);
    if (!this.seen.has(id) && isCurrent()) this.once(id, "system_permission", sessionKey);
  }

  observe(sessionKey: string, runtime: ObservableRun) {
    const action = runtime.activeActionRequest;
    if (action?.status === "pending" && action.sessionKey === sessionKey) {
      this.once(JSON.stringify([sessionKey, action.turnId, action.runId, action.requestId]),
        action.kind === "tool_permission" ? "approval_needed" : action.kind,
        sessionKey, action.kind === "tool_permission" ? action.toolName : undefined);
    }
    const marker = runtime.harnessRunMarker;
    const id = marker?.sessionKey === sessionKey && marker.turnId ? marker.turnId : runtime.currentTurnId;
    if (!id) return;
    const turn = runtime.conversationTurns.find(t => t.id === id);
    const outcome = turn?.runtimeOutcome;
    const owned = marker?.sessionKey === sessionKey && marker.turnId === id;
    const run = owned ? marker.runId : outcome?.runId;
    const key = JSON.stringify([sessionKey, id]);
    const terminal = owned && (marker.status === "completed" || marker.status === "error") ? marker.terminalResultKind :
      outcome?.status === "completed" && outcome.runId === run ? outcome.resultKind : undefined;
    if (terminal || (owned && marker.status === "closed") || outcome?.status === "aborted") {
      const started = this.running.get(key);
      if (!run || started === undefined || (started && started !== run)) return;
      this.running.delete(key);
      if (outcome?.status === "aborted") return;
      if (terminal === "success" || terminal === "error") {
        this.once(JSON.stringify([sessionKey, id, run]), terminal === "success" ? "task_done" : "task_failed", sessionKey);
      }
    } else if (owned ? marker.status === "running" : runtime.isGenerating) {
      this.running.set(key, run || "");
      if (this.running.size > 256) this.running.delete(this.running.keys().next().value!);
    }
  }
}
