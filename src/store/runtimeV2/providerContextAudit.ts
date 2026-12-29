import { renderExplicitSkillActivationContext, renderSkillCatalogContext, skillCatalogContextCharBudget } from "../../lib/agentSkills";
import type { ProviderContextAudit } from "../../lib/providerContextAudit";
import type { ToolCatalog } from "../../lib/toolCatalog";
import { UNITY_MCP_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2Command } from "../../lib/runtime-v2";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import type { RuntimeV2SubmissionContext } from "./submissionContext";
import { mainSkillCatalogQuery } from "./skillCatalogQuery";

const EDITOR_MCP_TOOLS = new Set(["unity_mcp_scene", UNITY_MCP_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL]);

export function runtimeV2ProviderContextAudit(
  audit: Omit<ProviderContextAudit, "sections" | "isMcpTool">,
  context: RuntimeV2SubmissionContext,
  catalog?: ToolCatalog,
  skillObjective?: string,
): ProviderContextAudit {
  const skills = context.skillCatalog;
  const skillBudget = skillCatalogContextCharBudget(context.runtimeContextBudget?.contextLimit);
  return {
    ...audit,
    sections: () => ({
      workspaceRules: context.workspaceInstructionContext?.split("[WORKSPACE ENGINE METADATA]", 1)[0]?.trim(),
      skillCatalog: renderSkillCatalogContext(skills, skillBudget, skillObjective),
      skillBody: renderExplicitSkillActivationContext(skills, { maxChars: skillBudget }),
    }),
    isMcpTool: (name) => {
      const lookup = catalog?.lookup(name);
      return EDITOR_MCP_TOOLS.has(name) || (lookup?.status === "resolved" && lookup.entry.source === "mcp");
    },
  };
}

export function runtimeV2MainProviderContextAudit(
  command: RuntimeV2Command,
  ports: Pick<RuntimeV2ExecutionPortsInput, "context" | "get" | "logStoreEvent">,
  catalog: ToolCatalog | undefined,
  disposition: string | null,
  laneWaitMs: number,
): ProviderContextAudit {
  return runtimeV2ProviderContextAudit({
    runId: command.run.runId,
    turnId: command.run.turnId,
    parentRunId: command.run.parentRunId,
    commandKey: command.idempotencyKey,
    lane: "main",
    attemptId: command.run.attemptId,
    disposition: disposition ?? undefined,
    compacted: disposition?.startsWith("compacted_") === true,
    laneWaitMs,
    log: ports.logStoreEvent,
  }, ports.context, catalog, mainSkillCatalogQuery(ports));
}

export function runtimeV2ProviderTimingLogger(
  command: RuntimeV2Command,
  textEnvelope: boolean,
  log: ProviderContextAudit["log"],
): (stage: string, data?: Record<string, unknown>) => void {
  return (stage, data = {}) => log("runtime_v2_provider_request_timing", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    commandKey: command.idempotencyKey,
    phase: command.phase,
    textEnvelope,
    stage,
    ...data,
  });
}
