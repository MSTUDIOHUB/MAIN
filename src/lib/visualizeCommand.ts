/** A presentation preference carried in the submitted text, independent of task authority. */
export const VISUALIZE_COMMAND = { en: "/visualize", zh: "/可视化" } as const;

export function hasVisualizePrefix(text: string): boolean {
  return /^\s*\/(?:visualize|可视化)(?=\s|$)/i.test(text);
}
