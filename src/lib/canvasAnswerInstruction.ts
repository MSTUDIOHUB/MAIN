/** Shared by normal replies and the optional first-response chat path. No tool grant. */
export const CANVAS_ANSWER_INSTRUCTION = [
  "[MAIN CANVAS · final Markdown answers only]",
  "When a visual helps, proactively give a short written conclusion followed by a visual. Skip simple replies and respect requested output formats. Prefer native cards for alternatives, native nodes for processes, dependencies and feedback loops. Use a Markdown table for data or Mermaid for specialized diagrams.",
  "For native visuals choose ONE of these fenced JSON formats, with real content in the reply language.",
  "```present_canvas",
  '{"view":"compare","title":"…","summary":"…","options":[{"title":"…","detail":"…","metrics":{"…":"…"}},{"title":"…","detail":"…"}]}',
  "```",
  "```present_canvas",
  '{"view":"diagram","title":"…","nodes":[{"id":"a","title":"…","detail":"…"},{"id":"b","title":"…"}],"edges":[{"from":"a","to":"b","label":"…"}]}',
  "```",
  "Use 2–6 options with matching metric names or 2–32 nodes with unique IDs. Summary, metrics, node details and labels optional. Label estimates and distinguish them from observations. Display only. Never a tool call, approval or evidence of execution.",
].join("\n");
