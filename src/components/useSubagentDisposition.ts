import { useMemo } from "react";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { dispositionForRun } from "../lib/subagentPresentation";

export function useSubagentDisposition(
  checkpoints: Readonly<Record<string, unknown>>,
  turnId: string | null | undefined,
  sessionKey: string | null | undefined,
  sessionEpoch: string | null | undefined,
) {
  const checkpoint = turnId && checkpoints[turnId];
  return useMemo(() => {
    if (!turnId || !sessionKey || !sessionEpoch || !checkpoint) return;
    const state = normalizeRuntimeV2Checkpoint(checkpoint, { turnId, sessionKey, sessionEpoch })?.aggregate;
    return state && dispositionForRun(state);
  }, [checkpoint, turnId, sessionKey, sessionEpoch]);
}
