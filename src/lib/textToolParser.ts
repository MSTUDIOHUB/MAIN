// lib/textToolParser.ts
// Parses model text output for XML-based tool calls and reasoning.
//
// Handles multiple formats that local models may produce:
//   1. <tool_use> with nested <tool> and <parameter> tags
//   2. <tool_call> with JSON inside
//   3. <function_call> with JSON inside
//   4. <tool_code> wrappers containing a single function-style call
//   5. Compatibility <|tool_call>call:name{...} text tokens
//
// Reasoning tags extracted as thoughts:
//   <analysis>, <thought>, <thinking>, <reasoning>
// ────────────────────────────────────────────────────────────────────

import { TOOL_DEFINITIONS } from "./toolSchemas.ts";

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

let callIdCounter = 0;
function nextCallId(): string {
  return `text_call_${++callIdCounter}`;
}

const BARE_TOOL_NAMES = new Set([
  ...TOOL_DEFINITIONS.map((tool) => tool.function.name),
  // Legacy parser support; this internal action is not exposed to models.
  "clear_pty_buffer",
]);

export function parseToolUseBlock(inner: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const paramRe = /<parameter\s+name=["']([^"']+)["']>([\s\S]*?)<\/parameter>/gi;
  const parseArgs = (part: string): Record<string, unknown> => {
    const args: Record<string, unknown> = {};
    let pm: RegExpExecArray | null;
    paramRe.lastIndex = 0;
    while ((pm = paramRe.exec(part)) !== null) {
      const key = String(pm[1] || "").trim();
      if (!key) continue;
      args[key] = pm[2].trim();
    }
    return args;
  };
  const stripToolNameRecoveryFields = (args: Record<string, unknown>): Record<string, unknown> => {
    delete args.tool;
    delete args.name;
    delete args.function;
    return args;
  };

  const parts = inner.split(/<tool>/i).filter((p) => p.trim());

  for (const part of parts) {
    const nameMatch = part.match(/^([\s\S]*?)<\/tool>/i);
    if (!nameMatch) continue;
    const name = nameMatch[1].trim();
    if (!BARE_TOOL_NAMES.has(name)) continue;

    const args = stripToolNameRecoveryFields(parseArgs(part));
    calls.push({ id: nextCallId(), name, arguments: args });
  }

  if (calls.length > 0) return calls;

  const fallbackArgs = parseArgs(inner);
  const fallbackToolValue = fallbackArgs.tool ?? fallbackArgs.name ?? fallbackArgs.function;
  const fallbackToolName = typeof fallbackToolValue === "string" ? fallbackToolValue.trim() : "";
  if (!BARE_TOOL_NAMES.has(fallbackToolName)) return calls;

  calls.push({ id: nextCallId(), name: fallbackToolName, arguments: stripToolNameRecoveryFields(fallbackArgs) });
  return calls;
}

function normalizeInlineArgValue(value: string): unknown {
  const trimmed = value.trim().replace(/,$/, "");
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (/^(?:true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === "true";
  return trimmed;
}

function parseNamedArguments(text: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const attrRe = /([a-z_][a-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/gi;
  let match: RegExpExecArray | null;

  while ((match = attrRe.exec(text)) !== null) {
    const [, key, dq, sq, bare] = match;
    const rawValue = dq ?? sq ?? bare ?? "";
    args[key] = normalizeInlineArgValue(rawValue);
  }

  return args;
}

interface CompatibilityTokenToolCallBlock {
  start: number;
  end: number;
  toolName: string;
  argumentBody: string;
}

const TOOL_ARGUMENT_COMPATIBILITY_NAMES = [
  "target",
  "file",
  "file_path",
  "old_content",
  "new_content",
  "old_text",
  "new_text",
  "oldString",
  "newString",
  "search",
  "replace",
] as const;

function getKnownToolArgumentNames(toolName: string): Map<string, string> {
  const names = new Map<string, string>();
  const definition = TOOL_DEFINITIONS.find((tool) => tool.function.name === toolName);
  const parameters = definition?.function.parameters as {
    properties?: Record<string, unknown>;
  } | undefined;
  for (const name of Object.keys(parameters?.properties || {})) {
    names.set(name.toLowerCase(), name);
  }
  for (const name of TOOL_ARGUMENT_COMPATIBILITY_NAMES) {
    names.set(name.toLowerCase(), name);
  }
  return names;
}

function parseLooseCompatibilityArgumentValue(value: string): unknown {
  const trimmed = value.trim().replace(/,\s*$/, "");
  if (!trimmed) return "";
  const quote = trimmed[0];
  if (
    (quote === "\"" || quote === "'" || quote === "`") &&
    trimmed.length >= 2 &&
    trimmed[trimmed.length - 1] === quote
  ) {
    if (quote === "\"") {
      try {
        return JSON.parse(trimmed);
      } catch {
        // Local compatibility output may contain unescaped source quotes.
      }
    }
    return trimmed.slice(1, -1);
  }
  return normalizeInlineArgValue(trimmed);
}

/**
 * Parse object-like compatibility arguments by their registered schema keys.
 *
 * Some transports surface a native-looking call as compatibility text and wrap source
 * code in a JavaScript-like single-quoted value. That source may itself
 * contain quotes, commas, and balanced braces, so a generic `key='[^']*'`
 * regex truncates valid mutations. Registered argument-key boundaries are
 * stable enough to retain the complete value without interpreting its code.
 */
function parseCompatibilityTokenArgumentBody(
  toolName: string,
  argumentBody: string,
): Record<string, unknown> {
  const body = argumentBody.trim();
  if (!body) return {};
  try {
    const parsed = JSON.parse(`{${body}}`);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to the schema-key boundary parser.
  }

  const knownNames = getKnownToolArgumentNames(toolName);
  const boundaries: Array<{
    key: string;
    start: number;
    valueStart: number;
  }> = [];
  const keyRe = /(?:^|,)\s*["']?([a-z_][a-z0-9_]*)["']?\s*:/gi;
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyRe.exec(body)) !== null) {
    const canonicalKey = knownNames.get(String(keyMatch[1] || "").toLowerCase());
    if (!canonicalKey) continue;
    boundaries.push({
      key: canonicalKey,
      start: keyMatch.index,
      valueStart: keyRe.lastIndex,
    });
  }

  if (boundaries.length > 0) {
    const args: Record<string, unknown> = {};
    for (let index = 0; index < boundaries.length; index += 1) {
      const boundary = boundaries[index];
      const valueEnd = boundaries[index + 1]?.start ?? body.length;
      args[boundary.key] = parseLooseCompatibilityArgumentValue(
        body.slice(boundary.valueStart, valueEnd),
      );
    }
    return args;
  }

  const namedArgumentBody = body
    .replace(/(^|,)\s*([a-z_][a-z0-9_]*)\s*:\s*/gi, "$1 $2=")
    .trim();
  return parseNamedArguments(namedArgumentBody);
}

/**
 * Locate complete `<|tool_call>call:name{...}` blocks with balanced braces.
 * The former non-greedy regex stopped at the first `}` inside replacement
 * source and turned the only executable mutation into an empty-target call.
 */
function extractCompatibilityTokenToolCallBlocks(
  text: string,
  allowedToolNames?: ReadonlySet<string>,
): CompatibilityTokenToolCallBlock[] {
  const blocks: CompatibilityTokenToolCallBlock[] = [];
  const markerRe = /<\|tool_call>\s*call:([a-z_][a-z0-9_]*)\s*\{/gi;
  let match: RegExpExecArray | null;

  while ((match = markerRe.exec(text)) !== null) {
    const toolName = String(match[1] || "").trim();
    const openBrace = markerRe.lastIndex - 1;
    let depth = 0;
    let closeBrace = -1;
    for (let index = openBrace; index < text.length; index += 1) {
      if (text[index] === "{") depth += 1;
      if (text[index] !== "}") continue;
      depth -= 1;
      if (depth === 0) {
        closeBrace = index;
        break;
      }
    }
    if (closeBrace < 0) break;

    let end = closeBrace + 1;
    const closeToken = text.slice(end).match(/^\s*<\|\/tool_call>/i);
    if (closeToken) end += closeToken[0].length;
    if (!allowedToolNames || allowedToolNames.has(toolName)) {
      blocks.push({
        start: match.index,
        end,
        toolName,
        argumentBody: text.slice(openBrace + 1, closeBrace),
      });
    }
    markerRe.lastIndex = end;
  }
  return blocks;
}

/**
 * Parse only the explicit chat-template compatibility marker. Unlike
 * parseTextForTools this never treats bare names, prose, or generic XML as an
 * executable action, so strict runtimes can share the provider adapter
 * without inheriting the legacy parser's recovery heuristics.
 */
export function parseExplicitCompatibilityTokenToolCalls(
  text: string,
): ParsedToolCall[] {
  // This boundary validates only the explicit marker grammar. Runtime callers
  // authorize the parsed name against the tool surface advertised for that
  // request, which also permits request-scoped tools that are not built-ins.
  return extractCompatibilityTokenToolCallBlocks(text).map((block) => ({
    id: nextCallId(),
    name: block.toolName,
    arguments: parseCompatibilityTokenArgumentBody(
      block.toolName,
      block.argumentBody,
    ),
  }));
}
