import {
  extractValidationVisualFromBlock,
  extractValidationVisualModelObservation,
  groupValidationVisuals,
  validationVisualCanvasIdentity,
  type ValidationVisualFrame,
} from "../validationVisual";

interface VisualCard {
  key: string;
  frames: ValidationVisualFrame[];
  lastBlockIndex: number;
}

/** The caller supplies one turn's visible blocks, in transcript order. */
export function buildTurnValidationVisuals(blocks: readonly unknown[], turnId: string, language: "zh" | "en") {
  const captures = blocks.flatMap((block, blockIndex) => {
    const frame = extractValidationVisualFromBlock(block, language, blockIndex);
    return frame ? [{ ...frame, blockIndex }] : [];
  });
  if (!captures.length) return;
  const observed = captures.map((frame, index) => ({
    ...frame,
    modelObservation: extractValidationVisualModelObservation(blocks, frame.blockIndex, captures[index + 1]?.blockIndex),
  }));
  // Fold once for both surfaces. The latest receipt owns the placement, while
  // the first frame ID keeps private annotations attached across live repeats.
  const frames = groupValidationVisuals(observed, frame => frame.evidence, () => turnId,
    (frame, evidence, first) => ({ ...frame, evidence, id: first.id,
      modelObservation: frame.modelObservation ?? first.modelObservation }), language);

  const cards = new Map<string, VisualCard>();
  let checkGroup = 0;
  for (const frame of frames) {
    const { source, toolCallId } = frame.evidence;
    // Keep existing browser, desktop and Unity review strips together until a
    // command intervenes. Identical command strings can be distinct executions.
    const command = source === "command_screenshot";
    if (command) checkGroup++;
    const key = command ? `command:${toolCallId}` : `checks:${checkGroup}`;
    const card = cards.get(key) ?? { key, frames: [], lastBlockIndex: frame.blockIndex };
    card.frames.push(frame);
    card.lastBlockIndex = frame.blockIndex;
    cards.set(key, card);
  }
  return {
    frames,
    identity: validationVisualCanvasIdentity(turnId, frames),
    cardsByBlock: new Map([...cards.values()].map(card => [card.lastBlockIndex, card])),
  };
}

export type TurnValidationVisuals = NonNullable<ReturnType<typeof buildTurnValidationVisuals>>;
