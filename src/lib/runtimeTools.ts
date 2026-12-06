import { isPerCallOnlyToolRisk, type ToolRiskLevel, type ToolPermissionPolicy } from "./toolCapabilities";
export type ToolLifecycleState =
  | "queued"
  | "awaiting_review"
  | "running"
  | "completed"
  | "failed"
  | "declined"
  | "blocked";

export interface RuntimeToolSpec {
  name: string;
  source: "built_in" | "skill" | "mcp" | "unknown";
  risk: ToolRiskLevel;
  autoExecutable: boolean;
  approvalRequired: boolean;
  enabled: boolean;
}

export type SessionAutoApproveScope =
  | "workspace_write"
  | "shell"
  | "local_file_read"
  | "external_write"
  | "browser_control"
  | "mcp_action";

function scopeForRisk(risk: ToolRiskLevel): SessionAutoApproveScope | null {
  switch (risk) {
    case "workspace_write":
      return "workspace_write";
    case "shell":
      return "shell";
    case "local_file_read":
      return "local_file_read";
    case "external_write":
      return "external_write";
    case "browser_control":
      return "browser_control";
    default:
      return null;
  }
}

function sessionAutoApproveScopesInclude(
  scopes: Iterable<SessionAutoApproveScope> | null | undefined,
  expected: SessionAutoApproveScope,
): boolean {
  if (!scopes) return false;
  for (const item of scopes) {
    if (item === expected) return true;
  }
  return false;
}

export function isAllowedBySessionAutoApprove(
  risk: ToolRiskLevel,
  source: RuntimeToolSpec["source"],
  scopes: Iterable<SessionAutoApproveScope> | null | undefined,
  policy: ToolPermissionPolicy,
): boolean {
  if (isPerCallOnlyToolRisk(risk)) return false;
  if (policy.disabledRiskLevels.includes(risk)) return false;
  if (source === "mcp" && sessionAutoApproveScopesInclude(scopes, "mcp_action")) {
    return true;
  }
  const scope = scopeForRisk(risk);
  return !!scope && sessionAutoApproveScopesInclude(scopes, scope);
}
