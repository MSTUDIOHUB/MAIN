import {
  renderExplicitSkillActivationContext,
  renderSkillCatalogContext,
  skillCatalogContextCharBudget,
} from "../../lib/agentSkills";
import type { RuntimeV2SubmissionContext } from "./submissionContext";

export const PLAN_VALIDATION_SKILL_GUIDANCE = [
  "For a useful Skill, load_skill can read relevant sections or linked references. Use resource for a reference relative to the Skill and its returned readTarget for continuations. A small max_chars gives an index for a long Skill.",
  "Check prerequisites against observed workspace facts. Plan allows read-only discovery. Describe checks that fit the project and requested outcome, what would run after approval and what would prove it passed.",
].join(" ");

export function renderPlanSkillContext(context: RuntimeV2SubmissionContext, objective: string): string {
  const budget = skillCatalogContextCharBudget(context.runtimeContextBudget?.contextLimit);
  const catalog = renderSkillCatalogContext(context.skillCatalog, budget, objective);
  if (!catalog) return "";
  return [
    catalog,
    PLAN_VALIDATION_SKILL_GUIDANCE,
    renderExplicitSkillActivationContext(context.skillCatalog, { maxChars: budget }),
  ].filter(Boolean).join("\n\n");
}
