export interface RunIdentityMarkerLike {
  runId?: string | null;
  parentRunId?: string | null;
  sessionKey?: string | null;
  turnId?: string | null;
  turnStartMessageIndex?: number | null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function markerBelongsToTurn(
  marker: RunIdentityMarkerLike | null | undefined,
  sessionKey: string,
  turnId: string,
): boolean {
  return !!marker &&
    nonEmptyString(marker.sessionKey) === sessionKey &&
    nonEmptyString(marker.turnId) === turnId &&
    nonEmptyString(marker.runId) != null;
}

export function resolveSubmitRunLineage(input: {
  previousMarker?: RunIdentityMarkerLike | null;
  sessionKey: string;
  turnId: string;
  runId: string;
  currentMessageStartIndex: number;
}): {
  runId: string;
  parentRunId: string | null;
  turnStartMessageIndex: number;
} {
  const previousMarker = input.previousMarker;
  const isSameTurn = markerBelongsToTurn(previousMarker, input.sessionKey, input.turnId);
  const previousStart = Number(previousMarker?.turnStartMessageIndex);
  const inheritedStart = isSameTurn && Number.isInteger(previousStart) && previousStart >= 0
    ? Math.min(previousStart, Math.max(0, input.currentMessageStartIndex))
    : Math.max(0, input.currentMessageStartIndex);

  return {
    runId: input.runId,
    parentRunId: isSameTurn ? previousMarker?.runId === input.runId
      ? nonEmptyString(previousMarker.parentRunId) : nonEmptyString(previousMarker?.runId) : null,
    turnStartMessageIndex: inheritedStart,
  };
}

/**
 * A logical turn is reused only for an explicit runtime continuation or an
 * exact match against the current choice checkpoint. Semantic phrases such as
 * "continue" may preserve intent/context, but still create a new visible turn.
 */
export function shouldReuseLogicalTurnForSubmission(input: {
  explicitReuse: boolean;
  exactChoiceMatch: boolean;
}): boolean {
  return input.explicitReuse || input.exactChoiceMatch;
}
