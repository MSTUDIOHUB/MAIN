export interface SkillMention {
  readonly reference: string;
  readonly name: string;
}

const labelPattern = String.raw`[^\]\r\n]{1,3072}`;
const refPattern = String.raw`s:[a-f0-9]{8}(?::[1-9]\d{0,6})?`;
const mentionPattern = String.raw`\[\$${labelPattern}\]\(main-skill:${refPattern}\)`;
const mentionsInText = new RegExp(String.raw`\[\$(${labelPattern})\]\(main-skill:(${refPattern})\)`, "gu");
const mentionBlocks = new RegExp(String.raw`(?:^|\n\n)(${mentionPattern}(?: ${mentionPattern})*)(?=$|\n\n)`, "gu");

function nameFromLabel(label: string): string {
  try { return decodeURIComponent(label); } catch { return label; }
}

export function getSkillMentions(text: string): SkillMention[] {
  return [...text.matchAll(mentionsInText)].map(([, label, reference]) => ({
    reference: reference!, name: nameFromLabel(label!),
  }));
}

export function encodeSkillDraft(text: string, skills: readonly SkillMention[]): string {
  if (skills.length === 0) return text;
  const formatted = skills.map(({ name, reference }) => {
    const label = Array.from(name).slice(0, 256).map((char) => {
      const code = char.codePointAt(0)!;
      return code >= 0xd800 && code <= 0xdfff ? "�" : char;
    }).join("");
    return `[$${encodeURIComponent(label || reference)}](main-skill:${reference})`;
  }).join(" ");
  return text ? `${text}\n\n${formatted}` : formatted;
}

/** A dedicated reference paragraph survives the existing draft and queue text
 * stores. Only the user text is placed in the editable textarea. */
export function decodeSkillDraft(raw: string): { text: string; skills: SkillMention[] } {
  const skills = new Map<string, SkillMention>();
  let removedLeadingBlock = false;
  const text = raw.replace(mentionBlocks, (_block: string, formatted: string, offset: number) => {
    for (const skill of getSkillMentions(formatted)) skills.set(skill.reference, skill);
    if (offset === 0) removedLeadingBlock = true;
    return "";
  });
  return { text: removedLeadingBlock && text.startsWith("\n\n") ? text.slice(2) : text, skills: [...skills.values()] };
}

export function displaySkillMentions(text: string): string {
  return text.replace(mentionsInText, (_, label: string) => `$${nameFromLabel(label)}`);
}
