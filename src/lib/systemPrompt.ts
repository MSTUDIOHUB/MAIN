// lib/systemPrompt.ts
// Builds a compact, intent-scoped system contract. Runtime code owns enforcement,
// recovery, approval, and durable progress; this prompt only states model-facing invariants.

import type { Lang } from "./appTypes";
import type { ToolDefinition } from "./toolSchemas";

export type ToolProtocolCardProfile = {
  activeProfile?: "local" | "cloud";
  provider?: string | null;
  model?: string | null;
  toolProtocol?: string | null;
  nativeToolsEnabled?: boolean;
  workflowMode?: "chat" | "edit" | "plan";
  availableToolNames?: string[];
  /** Exact active definitions. Native and XML paths must derive from these schemas. */
  toolDefinitions?: ToolDefinition[];
  /** Runtime compaction may omit prose descriptions while retaining exact signatures. */
  descriptionMaxChars?: number;
  language?: Lang;
};

function schemaTypeName(schema: { type?: string; enum?: string[] } | undefined): string {
  if (!schema) return "value";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum.join("|");
  return schema.type || "value";
}

function compactSchemaSignature(tool: ToolDefinition): string {
  const properties = tool.function.parameters?.properties || {};
  const required = new Set(tool.function.parameters?.required || []);
  const args = Object.entries(properties)
    .map(([name, schema]) => `${name}${required.has(name) ? "" : "?"}: ${schemaTypeName(schema)}`)
    .join(", ");
  return `${tool.function.name}(${args})`;
}

function compactSchemaDescription(description: string, maxChars = 180): string {
  const normalized = String(description || "").replace(/\s+/g, " ").trim();
  if (maxChars <= 0) return "";
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 3) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, maxChars - 3)}...`;
}

function schemaExampleValue(name: string, schema: { type?: string; enum?: string[] }): string {
  if (schema.enum?.length) return String(schema.enum[0]);
  if (schema.type === "boolean") return "true";
  if (schema.type === "number" || schema.type === "integer") return "1";
  if (name === "path") return "src/example.ts";
  if (name === "cwd" || name === "workdir") return ".";
  if (name === "url") return "https://example.com";
  if (name === "patch") return "*** Begin Patch\n*** End Patch";
  return "value";
}

function selectExampleDefinition(definitions: ToolDefinition[]): ToolDefinition | null {
  if (definitions.length === 0) return null;
  return definitions.find((tool) => tool.function.name === "read_file") || definitions[0] || null;
}

function buildXmlExample(tool: ToolDefinition | null, fallbackName: string): string[] {
  if (!tool) {
    return fallbackName
      ? ["<tool_call>", JSON.stringify({ name: fallbackName, arguments: {} }), "</tool_call>"]
      : [];
  }
  const required = new Set(tool.function.parameters?.required || []);
  const entries = Object.entries(tool.function.parameters?.properties || {})
    .filter(([name]) => required.has(name))
    .slice(0, 4);
  const exampleArgs: Record<string, unknown> = {};
  for (const [name, schema] of entries) {
    const raw = schemaExampleValue(name, schema);
    if (schema.type === "boolean") exampleArgs[name] = raw === "true";
    else if (schema.type === "number" || schema.type === "integer") exampleArgs[name] = Number(raw);
    else exampleArgs[name] = raw;
  }
  return [
    "<tool_call>",
    JSON.stringify({ name: tool.function.name, arguments: exampleArgs }),
    "</tool_call>",
  ];
}

export function buildToolProtocolCard(profile: ToolProtocolCardProfile): string {
  const language = profile.language === "en" ? "en" : "zh";
  const availableNames = [...new Set((profile.availableToolNames || []).filter(Boolean))];
  const availableSet = new Set(availableNames);
  const definitions = (profile.toolDefinitions || [])
    .filter((tool) => availableSet.has(tool.function.name));
  const rawProtocol = String(profile.toolProtocol || "auto").toLowerCase();
  // Protocol selection follows the capability surface, not model/provider
  // identity. The same active tools therefore produce the same contract for
  // every model.
  const usesXml = rawProtocol === "xml" || (
    profile.nativeToolsEnabled !== true &&
    (rawProtocol === "auto" || rawProtocol === "")
  );

  if (!usesXml && profile.nativeToolsEnabled) {
    return [
      "[TOOLS]",
      `protocol=native; available=${availableNames.join(", ") || "none"}.`,
      availableSet.has("tool_search")
        ? (language === "zh"
            ? "默认仅暴露高频核心工具；若需要更多专业工具（如 git、浏览器、表格、子代理、MCP 工具），请先调用 tool_search 解锁。"
            : "Only core tools are exposed by default; call tool_search to discover and unlock specialized or MCP tools on demand.")
        : "",
      language === "zh"
        ? "工具 schema 是名称、参数和描述的唯一事实来源。需要工具时直接发起 native tool call；不要在正文伪造 JSON/XML 或输出 `[Tool call: ...]`。"
        : "The native schemas are the sole source of truth for tool names, arguments, and descriptions. Call tools directly via native tool calls; do not emit pseudo JSON/XML or `[Tool call: ...]` in prose.",
    ].filter(Boolean).join("\n");
  }

  if (availableNames.length === 0) {
    return [
      "[TOOLS]",
      "protocol=xml-text; available=none.",
      language === "zh"
        ? "本轮没有工具。不要输出 XML、伪工具调用或假装已经读取、修改、运行或验证。"
        : "No tools are available this turn. Do not emit XML, pseudo calls, or pretend to have read, changed, run, or validated anything.",
    ].join("\n");
  }

  const catalog = definitions.length > 0
    ? definitions.map((tool) => {
        const description = compactSchemaDescription(
          tool.function.description,
          profile.descriptionMaxChars,
        );
        return `- ${compactSchemaSignature(tool)}${description ? ` — ${description}` : ""}`;
      })
    : availableNames.map((name) => `- ${name}()`);
  const example = buildXmlExample(selectExampleDefinition(definitions), availableNames[0] || "");
  return [
    "[TOOLS]",
    "protocol=xml-text.",
    language === "zh"
      ? "需要工具时输出一个完整的 `<tool_call>{\"name\": \"...\", \"arguments\": {...}}</tool_call>` 块，参数名必须与下列目录一致："
      : "When a tool is needed, output a complete `<tool_call>{\"name\": \"...\", \"arguments\": {...}}</tool_call>` block matching the catalog below:",
    ...catalog,
    "Example:",
    ...example,
    language === "zh"
      ? "禁止输出 `[Tool call: ...]` 或自然语言工具占位符。"
      : "Never emit `[Tool call: ...]` or a prose placeholder for a tool call.",
  ].join("\n");
}
