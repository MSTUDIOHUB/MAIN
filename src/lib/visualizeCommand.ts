/** A presentation preference carried in the submitted text, independent of task authority. */
export const VISUALIZE_COMMAND = { en: "/visualize", zh: "/可视化" } as const;

// Include one separator so further indentation belongs to the editable body.
const visualizePrefix = /^\s*\/(?:visualize|可视化)(?:\r\n|\s|$)/i;

export function hasVisualizePrefix(text: string): boolean {
  return visualizePrefix.test(text);
}

export function getVisualizePrefix(text: string): string {
  return visualizePrefix.exec(text)?.[0] ?? "";
}

/** Keep the command in draft storage and submissions, including after editing the body. */
export function withVisualizePrefix(prefix: string, body: string): string {
  if (!prefix || hasVisualizePrefix(body)) return body;
  const separator = !body || /\s$/.test(prefix) || /^\s/.test(body) ? "" : " ";
  return prefix + separator + body;
}
