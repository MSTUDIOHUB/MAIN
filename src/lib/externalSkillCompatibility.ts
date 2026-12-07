import { isMap, parseDocument } from "yaml";

export type ExternalSkillCompatibilityTrait =
  | "scripts"
  | "host_frontmatter"
  | "dynamic_preprocess"
  | "mcp_dependency"
  | "host_tools";

export interface ExternalSkillCompatibilityReport {
  readonly level: "full" | "workspace_scripts" | "partial_host";
  readonly hasScripts: boolean;
  readonly traits: readonly ExternalSkillCompatibilityTrait[];
  readonly unsupportedFrontmatterKeys: readonly string[];
}

const UNSUPPORTED_HOST_FRONTMATTER_KEYS = [
  "allowed-tools",
  "allowed_tools",
  "context",
  "agent",
  "model",
  "hooks",
] as const;

const SCRIPT_FILE_PATTERN = /(?:^|[\\/])scripts[\\/]/i;
const SCRIPT_EXT_PATTERN = /\.(?:py|sh|bash|zsh|mjs|cjs|js|ps1|rb|pl)$/i;
const SCRIPT_COMMAND_PATTERN =
  /(?:python3?|node|bash|sh|pwsh)\s+[^\n`]*\bscripts\/[\w./-]+/i;
const INLINE_PREPROCESS_PATTERN = /(?:^|\s)!`[^`\r\n]+`/m;
const CLAUDE_SKILL_DIR_PATTERN = /\$\{CLAUDE_SKILL_DIR\}/;
const OPENAI_YAML_MCP_PATTERN = /^\s*(?:mcp_servers|dependencies)\s*:/m;
const HOST_EXCLUSIVE_TOOL_PATTERN =
  /\b(?:browser_subagent|save_skill|update_skill|delete_skill|lookup_skill|get_skill_resources|gdocs|gsheets|gslides|gdrive|gcalendar)\b/;

function splitFrontmatterAndBody(raw: string): {
  frontmatterYaml: string | null;
  body: string;
} {
  const value = String(raw || "");
  if (!/^\uFEFF?---\r?\n/.test(value)) {
    return { frontmatterYaml: null, body: value };
  }
  const match = value.match(/^\uFEFF?---\r?\n([\s\S]*?)^---[\t ]*(?:\r?\n|$)/m);
  if (!match || match.index === undefined) {
    return { frontmatterYaml: null, body: value };
  }
  return {
    frontmatterYaml: match[1] || "",
    body: value.slice(match.index + match[0].length),
  };
}

function hasNonEmptyFrontmatterValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

export function inspectExternalSkillCompatibility(input: {
  readonly content: string;
  readonly supportingFiles?: readonly string[];
  readonly openaiYaml?: string | null;
}): ExternalSkillCompatibilityReport {
  const { frontmatterYaml, body } = splitFrontmatterAndBody(input.content);
  const unsupportedFrontmatterKeys: string[] = [];

  if (frontmatterYaml !== null) {
    const doc = parseDocument(frontmatterYaml, { prettyErrors: false, uniqueKeys: true });
    if (doc.errors.length === 0 && isMap(doc.contents)) {
      for (const key of UNSUPPORTED_HOST_FRONTMATTER_KEYS) {
        const value = doc.get(key, true) !== undefined ? doc.get(key) : undefined;
        if (hasNonEmptyFrontmatterValue(value)) {
          unsupportedFrontmatterKeys.push(key);
        }
      }
    }
  }

  const supportingFiles = input.supportingFiles || [];
  const hasScripts =
    supportingFiles.some(
      (file) => SCRIPT_FILE_PATTERN.test(file) || SCRIPT_EXT_PATTERN.test(file),
    ) || SCRIPT_COMMAND_PATTERN.test(body);

  const traits: ExternalSkillCompatibilityTrait[] = [];
  if (hasScripts) traits.push("scripts");
  if (unsupportedFrontmatterKeys.length > 0) traits.push("host_frontmatter");
  if (INLINE_PREPROCESS_PATTERN.test(body) || CLAUDE_SKILL_DIR_PATTERN.test(body)) {
    traits.push("dynamic_preprocess");
  }
  if (OPENAI_YAML_MCP_PATTERN.test(String(input.openaiYaml || ""))) {
    traits.push("mcp_dependency");
  }
  if (HOST_EXCLUSIVE_TOOL_PATTERN.test(body)) {
    traits.push("host_tools");
  }

  const hasHostLimitation = traits.some((trait) => trait !== "scripts");
  const level: ExternalSkillCompatibilityReport["level"] = hasHostLimitation
    ? "partial_host"
    : hasScripts
      ? "workspace_scripts"
      : "full";

  return Object.freeze({
    level,
    hasScripts,
    traits: Object.freeze(traits),
    unsupportedFrontmatterKeys: Object.freeze(unsupportedFrontmatterKeys),
  });
}
