import { useEffect, useState } from "react";
import SubagentsPanelView from "../../src/components/SubagentsPanelView";
import { MarkdownView } from "./MarkdownView";
import type { RemoteSnapshotPayload, RemoteWorkbenchAction, RemoteWorkbenchResult } from "./protocol";
import "./subagents.css";

export function SubagentsPane({
  snapshot,
  agentLink,
  connected,
  request,
  notify,
  onOpenFile,
  onClose,
}: {
  snapshot: RemoteSnapshotPayload;
  agentLink?: { key: string; turnId?: string };
  connected: boolean;
  request: (action: RemoteWorkbenchAction) => Promise<RemoteWorkbenchResult>;
  notify: (message: string) => void;
  onOpenFile?: (path: string) => void;
  onClose: () => void;
}) {
  const zh = snapshot.language === "zh";
  const subagents = snapshot.subagents;
  const runs = subagents?.runs ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    const turnId = agentLink?.turnId;
    if (!turnId) return;
    const match = [...runs].reverse().find(run => run.parentTurnId === turnId);
    if (match) setSelectedId(match.id);
    // Only retarget selection when the user clicks a different turn's banner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentLink]);

  async function runAction(action: RemoteWorkbenchAction) {
    if (!connected) {
      notify(zh ? "当前未连接电脑端，无法执行操作。" : "Disconnected from the computer.");
      return;
    }
    try {
      await request(action);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <SubagentsPanelView
      runs={runs}
      selectedId={selectedId}
      liveById={subagents?.liveById}
      stageById={subagents?.stageById}
      disposition={subagents?.disposition}
      language={snapshot.language}
      showCloseButton={false}
      onClose={onClose}
      onSelect={setSelectedId}
      onStop={id => {
        const target = runs.find(run => run.id === id);
        if (!target) return;
        void runAction({ kind: "agents", stopId: id, runId: target.runId });
      }}
      onStopAll={() => {
        void runAction({ kind: "agents", stopAll: true });
      }}
      onClearEnded={() => {
        void runAction({ kind: "agents", clearEnded: true });
      }}
      renderMarkdown={(content, baseFontSize) => (
        <div className="markdown-body" style={{ fontSize: baseFontSize }}>
          <MarkdownView
            text={content}
            zh={zh}
            workspace={snapshot.workspace.path}
            onOpenFile={onOpenFile}
          />
        </div>
      )}
    />
  );
}
