import { toString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { readCanvasAnswer, type CanvasAnswer, type CanvasAnswerTable } from "./canvasAnswer";
import { readVisualFragment } from "./visualize";

const parser = unified().use(remarkParse).use(remarkGfm);
const maxDocument = 160_000;
const maxBlock = 40_000;
const maxVisuals = 8;
const canvasFence = /^ {0,3}(?:`{3,}|~{3,})[ \t]*present_(?:canvas|visual)[ \t]*\r?$/im;
export interface CanvasDocument {
  markdown: string;
  /** Only these blocks can request a Capsule or enter its pager. */
  blocks: CanvasAnswer[];
  /** Ordinary tables stay in Markdown. The reader can open one from its own toolbar. */
  tables?: { raw: string; answer: CanvasAnswerTable }[];
}

// Only the live, public surface is redacted while a structured block is incomplete.
// The final projection falls back to the original source on any parse failure.
export function streamingAnswerText(text: string) {
  const start = text.search(canvasFence);
  return start < 0 ? text : text.slice(0, start).trimEnd();
}

function blockId(index: number, raw: string) {
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619);
  return `visual-${index}-${(hash >>> 0).toString(36)}`;
}

/** Keep source ranges so inline readers can leave unsupported blocks in place. */
export function parseCanvasBlocks(markdown: string, language: "zh" | "en", requested = false, invalid?: (reason: string) => void) {
  const explicit: { answer: CanvasAnswer; start: number; end: number }[] = [];
  const automatic: CanvasAnswer[] = [];
  const tables: NonNullable<CanvasDocument["tables"]> = [];
  if (!markdown || markdown.length > maxDocument ||
      (!requested && !/present_canvas|present_visual|mermaid|\|[ \t]*:?-|-[ \t]*\|/i.test(markdown))) return { explicit, automatic, tables };
  let heading = "";
  try {
    for (const node of parser.parse(markdown).children) {
      if (explicit.length >= maxVisuals) break;
      if (node.type === "heading") {
        heading = toString(node).trim().slice(0, 100);
        continue;
      }
      if (node.type !== "code" && node.type !== "table") continue;
      const lang = node.type === "code" ? node.lang?.toLowerCase() : undefined;
      // Keep counting ordinary tables for stable references in replies saved before the split.
      const sourceIndex = explicit.length + automatic.length + tables.length;
      const custom = lang === "present_visual" || (requested && lang === "html");
      const malformed = () => {
        if (node.type === "code" && !node.meta && (custom || lang === "present_canvas")) invalid?.("fence");
      };
      if (sourceIndex >= maxVisuals && lang !== "present_canvas" && !custom) continue;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined || end - start > maxBlock) { malformed(); continue; }
      const raw = markdown.slice(start, end);
      // Keep existing saved references keyed by source order, even when the Capsule leads with a later diagram.
      const id = blockId(sourceIndex, raw);
      if (node.type === "table") {
        const [columns, ...rows] = node.children.map(row => row.children.map(c => toString(c, { includeHtml: false }).trim()));
        const title = heading || columns.slice(0, 3).join(" · ").slice(0, 100) || (language === "zh" ? "数据表" : "Table");
        const table = readCanvasAnswer({ view: "table", title, columns, rows }, id);
        if (table?.view === "table") tables.push({ raw: raw.trim().replace(/\r\n/g, "\n"), answer: table });
        continue;
      }
      const fence = raw.match(/^(`{3,}|~{3,})/)?.[1];
      const closing = raw.slice(raw.lastIndexOf("\n") + 1);
      if (!fence || !/^ {0,3}(?:`{3,}|~{3,})[ \t]*\r?$/.test(closing) ||
          !closing.trim().startsWith(fence) || !node.value.trim() || node.meta) { malformed(); continue; }
      if (custom && node.value.trimStart().startsWith("<")) {
        const answer = readVisualFragment(node.value, id, heading, language);
        if (!answer) { malformed(); continue; }
        explicit.push({ answer, start, end });
      } else if (lang === "mermaid") {
        automatic.push({ id, view: "mermaid", code: node.value,
          title: heading || (language === "zh" ? "关系图" : "Diagram") });
      } else if (lang === "present_canvas" || lang === "present_visual" || (requested && lang === "json")) {
        let decoded: unknown;
        try { decoded = JSON.parse(node.value); } catch { malformed(); continue; }
        const answer = readCanvasAnswer(decoded, id, language);
        if (!answer) { malformed(); continue; }
        explicit.push({ answer, start, end });
      }
    }
  } catch {
    return { explicit: [], automatic: [], tables: [] };
  }
  return { explicit, automatic, tables };
}

/** Project only top-level, complete Markdown blocks from a visible final. Leave ordinary Markdown intact. */
export function parseCanvasDocument(markdown: string, language: "zh" | "en", requested = false, invalid?: (reason: string) => void): CanvasDocument {
  const { explicit, automatic, tables } = parseCanvasBlocks(markdown, language, requested, invalid);
  for (let i = explicit.length - 1; i >= 0; i--) {
    const { start, end } = explicit[i];
    markdown = markdown.slice(0, start) + markdown.slice(end);
  }
  const blocks = [...explicit.map(block => block.answer), ...automatic].filter(block => block.view !== "table" ||
    !tables.some(({ answer }) => JSON.stringify([answer.columns, answer.rows]) === JSON.stringify([block.columns, block.rows])));
  return {
    markdown: explicit.length ? markdown.trim() : markdown,
    blocks: blocks.slice(0, maxVisuals),
    ...(tables.length ? { tables } : {}),
  };
}
