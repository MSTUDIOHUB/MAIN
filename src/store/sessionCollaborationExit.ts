import { setTemporaryCollaborationDrafts } from "../lib/ipc";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { collaborationGroups, findAssignment, latestCollaborationBatches } from "./sessionCollaborationView";
import { useAppStore, type AppState } from "./useAppStore";

/** A worker can finish while the parent is waiting on another result. Use
 * whichever exact copy of a draft has arrived, counting each target once. */
export function temporaryDraftCount(state: AppState) {
  let count = 0;
  for (const [workspace, rows] of Object.entries(state.sessionsByWorkspace)) {
    if (!rows.some(s => s.collaborationMember && s.recordingDisabled)) continue;
    const { parents, groups } = collaborationGroups(workspace, rows);
    for (const parent of parents) {
      const members = groups.get(parent.id)?.filter(m => m.recordingDisabled);
      if (!members?.length) continue;
      const parentKey = resolveSessionRuntimeKey(workspace, parent.id)!;
      const runtime = parentKey === state.getCurrentSessionKey() ? state : state.runtimeBySessionKey[parentKey] ?? parent.runtimeSnapshot;
      const batches = latestCollaborationBatches(runtime?.conversationTurns);
      for (const member of members) {
        const batch = batches.get(member.collaborationMember.batchId);
        const assignment = findAssignment(member, batch);
        if (batch && !assignment || assignment?.phase === "applied" || assignment?.phase === "returned" || assignment?.stoppedByUser) continue;
        const child = state.runtimeBySessionKey[resolveSessionRuntimeKey(workspace, member.id)!] ?? member.runtimeSnapshot;
        const report = child?.conversationTurns?.find(t => t.id === member.managedDispatch?.turnId)?.sessionWorkReport;
        const paths = new Set([...(assignment?.drafts ?? []), ...(report?.drafts ?? [])].map(d => d.path));
        for (const path of paths) if (!assignment?.applied?.includes(path)) count++;
      }
    }
  }
  return count;
}

export function watchTemporaryDrafts() {
  let published = -1;
  let english = false;
  let sending = false;
  let disposed = false;
  const update = () => {
    if (sending || disposed) return;
    const state = useAppStore.getState();
    const count = temporaryDraftCount(state);
    const en = state.config.language === "en";
    if (published === count && (!count || english === en)) return;
    sending = true;
    void setTemporaryCollaborationDrafts(count, en).then(() => {
      published = count;
      english = en;
      sending = false;
      update();
    }, () => {
      sending = false;
      published = count;
      english = en;
      if (count) logCollaboration("write_unconfirmed", { drafts: count, reason: "exit_notice_failed", warning: true });
    });
  };
  update();
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.sessionsByWorkspace !== previous.sessionsByWorkspace || state.conversationTurns !== previous.conversationTurns ||
        state.runtimeBySessionKey !== previous.runtimeBySessionKey || state.config.language !== previous.config.language) update();
  });
  return () => { disposed = true; unsubscribe(); };
}
