import { useMemo, useSyncExternalStore } from "react";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity, type CapsuleModelStage } from "../lib/capsuleLiveActivity";
import {
  getSubagentLiveProgressSnapshot, subagentLiveProgressFor, subscribeSubagentLiveProgress,
} from "../lib/subagentLiveProgress";
import { isSubagentActiveStatus, type SubagentDisposition } from "../lib/subagentPresentation";
import { guideSubagentRun, hasLiveSubagentController } from "../lib/subagentControl";
import type { SubagentRunRecord } from "../lib/subagents";
import MarkdownRenderer from "./MarkdownRenderer";
import SubagentsPanelView, { type SubagentPanelLiveProgress } from "./SubagentsPanelView";

interface SubagentsPanelProps {
  runs: SubagentRunRecord[];
  selectedId: string | null;
  onClose: () => void;
  disposition?: SubagentDisposition;
  language: "zh" | "en";
  onSelect: (id: string) => void;
  onStop: (id: string) => void;
  onStopAll: () => void;
  onClearEnded: () => void;
}

export default function SubagentsPanel(props: SubagentsPanelProps) {
  const requests = useSyncExternalStore(subscribeCapsuleLiveActivity, getCapsuleLiveActivitySnapshot);
  const progress = useSyncExternalStore(subscribeSubagentLiveProgress, getSubagentLiveProgressSnapshot);
  const { liveById, stageById } = useMemo(() => {
    const liveMap: Record<string, SubagentPanelLiveProgress> = {};
    const stageMap: Record<string, CapsuleModelStage> = {};
    for (const run of props.runs) {
      if (!isSubagentActiveStatus(run.status)) continue;
      const live = subagentLiveProgressFor(progress, run);
      if (live) {
        const { run: _run, ...rest } = live;
        liveMap[run.id] = rest;
      }
      const request = requests.find(item => item.kind === "model" && item.run.runId === run.runId &&
        item.run.sessionKey === run.threadId && item.run.parentRunId === run.parentRunId && item.run.turnId === run.parentTurnId &&
        (!run.sessionEpoch || item.run.sessionEpoch === run.sessionEpoch) &&
        (!run.attemptId || item.run.attemptId === run.attemptId) &&
        (!live || (item.run.sessionEpoch === live.run.sessionEpoch && item.run.attemptId === live.run.attemptId)));
      if (request?.kind === "model") stageMap[run.id] = request.stage;
    }
    return { liveById: liveMap, stageById: stageMap };
  }, [props.runs, progress, requests]);

  return (
    <SubagentsPanelView
      {...props}
      onGuide={guideSubagentRun}
      onStop={id => {
        const selected = props.runs.find(run => run.id === id);
        if (selected && hasLiveSubagentController(selected)) props.onStop(id);
      }}
      liveById={liveById}
      stageById={stageById}
      renderMarkdown={(content, size) => (
        <MarkdownRenderer content={content} presentation="assistant_update" baseFontSize={size} />
      )}
    />
  );
}
