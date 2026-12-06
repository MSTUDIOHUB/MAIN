export type ProgressNarrationPhase =
  | "understanding"
  | "investigating"
  | "editing"
  | "verifying"
  | "blocked"
  | "summarizing";

export type ProgressNarrationStatus = "running" | "done" | "failed";
export type ProgressNarrationSource = "runtime" | "model" | "tool_result";

export interface ProgressNarration {
  phase: ProgressNarrationPhase;
  title: string;
  why: string;
  action: string;
  evidence: string;
  next: string;
  targets: string[];
  /** Structured runtime identity; presentation consumers should not infer it from title/action. */
  tool?: string;
  target?: string;
  canonicalTarget?: string;
  status: ProgressNarrationStatus;
  source: ProgressNarrationSource;
  evidenceExcerpt?: string;
  observedFact?: string;
  hypothesisStatus?: "confirmed" | "unverified" | "blocked";
  sourceToolCallIds?: string[];
}

function compactLine(text: string, maxChars = 180): string {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trim()}...`;
}

function compactMarkdownSnippet(text: string, maxChars = 180): string {
  const normalized = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/<\/?(?:analysis|thought|thinking|reasoning)(?:\s[^>]*)?>/gi, " ")
    .replace(/\b(?:thought|analysis|thinking|reasoning)\b[:：]?/gi, " ")
    .replace(/^(?:因为|原因|下一步|正在做|证据)\s*[:：]\s*/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trim()}...`;
}

export function normalizeProgressNarration(progress: ProgressNarration): ProgressNarration {
  const phase: ProgressNarrationPhase = [
    "understanding",
    "investigating",
    "editing",
    "verifying",
    "blocked",
    "summarizing",
  ].includes(progress.phase)
    ? progress.phase
    : "investigating";
  const status: ProgressNarrationStatus = progress.status === "done" || progress.status === "failed" ? progress.status : "running";
  const source: ProgressNarrationSource = progress.source === "model" || progress.source === "tool_result" ? progress.source : "runtime";
  const tool = String(progress.tool || "").trim();
  const canonicalTarget = String(progress.canonicalTarget || progress.target || "").trim();
  return {
    phase,
    title: compactLine(progress.title, 120),
    why: compactMarkdownSnippet(progress.why, 240),
    action: compactMarkdownSnippet(progress.action, 220),
    evidence: compactLine(progress.evidence, 220),
    next: compactLine(progress.next, 220),
    targets: Array.from(new Set((progress.targets || []).map((target) => compactLine(target, 80)).filter(Boolean))).slice(0, 6),
    ...(tool ? { tool } : {}),
    ...(canonicalTarget ? { target: canonicalTarget, canonicalTarget } : {}),
    status,
    source,
    evidenceExcerpt: compactMarkdownSnippet(progress.evidenceExcerpt || "", 220),
    observedFact: compactMarkdownSnippet(progress.observedFact || "", 220),
    hypothesisStatus: progress.hypothesisStatus === "confirmed" || progress.hypothesisStatus === "blocked"
      ? progress.hypothesisStatus
      : "unverified",
    sourceToolCallIds: Array.from(new Set((progress.sourceToolCallIds || []).map((id) => String(id).trim()).filter(Boolean))).slice(0, 12),
  };
}
