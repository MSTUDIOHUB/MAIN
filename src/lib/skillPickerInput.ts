import type { SkillMention } from "./skillMentions";

// The paired client uses the same picker without importing native discovery or file paths.
export interface SkillPickerItem extends SkillMention {
  readonly description: string;
  readonly sourceLabel: string;
  readonly packageName?: string;
  readonly manualOnly: boolean;
}

const sourceNames: Record<string, string> = {
  "内置技能": "Built-in Skill", "自定义规则": "Custom Skill", "技能包": "Skill Package",
  "项目技能": "Project Skill", "本机技能": "Local Skill",
};

export function skillSourceLabel(item: SkillPickerItem, language: "en" | "zh"): string {
  return (language === "en" && sourceNames[item.sourceLabel]) || item.sourceLabel;
}

export interface SkillPickerSession {
  readonly anchor: number;
  readonly query: string;
}

const TOKEN = /^[\p{L}\p{N}_.:/-]*$/u;
const TOKEN_CHARACTER = /^[\p{L}\p{N}_.:/-]$/u;

/** Open only at a word boundary, never for escaped dollars or shell ${...}. */
export function getSkillPickerSession(value: string, cursor: number): SkillPickerSession | null {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  const anchor = before.lastIndexOf("$");
  if (anchor < 0 || (anchor > 0 && !/\s/u.test(before[anchor - 1]!))) return null;
  const query = before.slice(anchor + 1);
  return TOKEN.test(query) ? { anchor, query } : null;
}

export function filterSkillPickerCandidates<T extends SkillPickerItem & { readonly id?: string }>(
  candidates: readonly T[], query: string,
): T[] {
  const search = query.toLocaleLowerCase();
  const rank = (item: T): number => item.name.toLocaleLowerCase().startsWith(search) ? 0
    : item.name.toLocaleLowerCase().includes(search) ? 1 : 2;
  return candidates.filter((item) => !search || `${item.name}\n${item.description}\n${item.sourceLabel}\n${item.packageName || ""}`.toLocaleLowerCase().includes(search))
    .sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name) ||
      (left.id ?? left.reference).localeCompare(right.id ?? right.reference));
}

/** Reject a stale anchor/query instead of replacing unrelated draft text. */
export function removeSkillPickerToken(
  value: string, cursor: number, session: SkillPickerSession,
): { value: string; cursor: number } | null {
  const current = getSkillPickerSession(value, cursor);
  if (!current || current.anchor !== session.anchor || current.query !== session.query) return null;
  let end = cursor;
  while (end < value.length) {
    const character = String.fromCodePoint(value.codePointAt(end)!);
    if (!TOKEN_CHARACTER.test(character)) break;
    end += character.length;
  }
  // Dots/colons can occur inside a name or reference, but trailing sentence
  // punctuation belongs to the draft rather than to the completion token.
  while (end > cursor && /[.:/]/u.test(value[end - 1]!)) end--;
  const prefix = value.slice(0, session.anchor);
  const suffix = value.slice(end);
  const leading = prefix.replace(/[\t ]+$/, "");
  const separator = suffix && !/^[\s.,;:!?，。；：！？]/u.test(suffix) ? prefix.slice(leading.length) : "";
  return { value: leading + separator + suffix, cursor: leading.length + separator.length };
}
