import type { DiscoveredPersonalAgentSkill } from "./ipc";
import type { ExternalSkillSources } from "./externalSkillSources";

type Discovery = {
  workspace: string;
  sources: ExternalSkillSources;
  entries?: readonly DiscoveredPersonalAgentSkill[];
};
const listeners = new Set<(event: Discovery) => void>();

// Open views consume the same scan. Do not retain file contents or a
// process-wide snapshot when no view is open.
export function subscribeSkillDiscovery(listener: (event: Discovery) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishSkillDiscovery(event: Discovery) {
  for (const listener of listeners) listener(event);
}
