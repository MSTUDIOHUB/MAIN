import { useLayoutEffect, useState } from "react";
import type { CanvasValidationVisual } from "../../lib/canvasAnswer";
import type { CanvasReplySource } from "../../lib/canvasBoard";
import type { FrameAnnotations } from "./CanvasValidationImage";

type Mode = NonNullable<CanvasValidationVisual["initialMode"]>;
type Pair = readonly [string, string];
interface Review {
  source: CanvasReplySource;
  frameId: string;
  mode: Mode;
  pair?: Pair;
  annotations: ReadonlyMap<string, FrameAnnotations>;
}

// The block id changes when the running turn captures another frame. Keep
// only review state in window memory, never the images or the answer itself.
const reviews = new Map<string, Review>();
const reviewKey = (session: string, turn?: string) => JSON.stringify([session, turn]);

export function lastReviewedFrame(session: string, turn?: string) {
  return reviews.get(reviewKey(session, turn))?.frameId;
}

export function useValidationReview(source: CanvasReplySource, answer?: CanvasValidationVisual) {
  const [local, setLocal] = useState<Review>();
  const key = answer && reviewKey(source.sessionKey, source.turnId);
  const previous = key ? reviews.get(key) : undefined;
  // A new card click has a fresh source object. Board toggles and live
  // updates keep the same one and should not replay the initial selection.
  const current = local?.source === source ? local : previous;
  const review: Review | undefined = !answer ? undefined : current?.source === source ? current : {
    source, frameId: answer.initialFrameId ?? previous?.frameId ?? answer.frames[0]?.id,
    mode: answer.initialMode ?? "single", pair: previous?.pair,
    annotations: previous?.annotations ?? new Map(),
  };
  useLayoutEffect(() => {
    if (key && review) reviews.set(key, review);
  }, [key, review]);
  if (!answer || !review) return;

  const ids = answer.frames.map(frame => frame.id);
  const selected = Math.max(0, ids.indexOf(review.frameId));
  const mode = ids.length > 1 ? review.mode : "single";
  const left = Math.max(0, selected - 1);
  const pair: Pair = review.pair?.includes(ids[selected]) && review.pair.every(id => ids.includes(id))
    ? review.pair : [ids[left], ids[left + 1]];

  const select = (index: number, side?: "left" | "right") => {
    const frameId = ids[index];
    let next = review.pair;
    if (mode === "compare") {
      if (side === "left") next = [frameId, frameId === pair[1] ? pair[0] : pair[1]];
      else if (side === "right" || !pair.includes(frameId)) next = [frameId === pair[0] ? pair[1] : pair[0], frameId];
      else next = pair;
    }
    setLocal({ ...review, frameId, pair: next });
  };

  return {
    mode, selected, select, annotations: review.annotations,
    leftIndex: ids.indexOf(pair[0]), rightIndex: ids.indexOf(pair[1]),
    setMode: (next: Mode) => setLocal({ ...review, mode: next, pair }),
    annotate: (frameId: string, draft: FrameAnnotations) => setLocal({
      ...review, frameId, pair: mode === "compare" ? pair : review.pair,
      annotations: new Map(review.annotations).set(frameId, draft),
    }),
  };
}

export type ValidationReview = NonNullable<ReturnType<typeof useValidationReview>>;
