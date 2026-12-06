const TYPED_PLAN_DRAFT_BLOCK_RE =
  /<plan_candidate(?:\s+version=["']?2["']?)?\s*>([\s\S]*?)<\/plan_candidate>/i;

function collectTypedPlanDraftProtocolBlocks(text: string): Array<{ protocol: string; payload: string }> {
  const pattern = new RegExp(TYPED_PLAN_DRAFT_BLOCK_RE.source, "gi");
  return Array.from(String(text || "").matchAll(pattern)).map((match) => ({
    protocol: String(match[0] || "").trim(),
    payload: String(match[1] || "").trim(),
  }));
}

/**
 * Return only complete typed protocol envelopes. Callers may forward the
 * result to typed ingress, which rejects multiplicity explicitly; surrounding
 * reasoning or prose is never promoted into Plan authority.
 */
export function extractTypedPlanDraftProtocolBlock(text: string): string | null {
  const blocks = collectTypedPlanDraftProtocolBlocks(text);
  return blocks.length > 0 ? blocks.map((block) => block.protocol).join("\n") : null;
}
