import { logCollaboration } from "../../lib/sessionCollaborationLog";
import { activeCollaboration, COORDINATE_SESSIONS, PREPARE_SESSION_CHANGE } from "../../lib/sessionCollaboration";
import { effectIdentityDigest, needsEffectDispatch } from "../../lib/runtime-v2/effectDispatch";
import { canCoordinate, collaborationRole, memberToolAllowed } from "./sessionCollaborationTools";
import { sessionWriteConflict } from "./sessionWork";
import { WORKSPACE_SESSION_WRITE_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2Command } from "../../lib/runtime-v2/contracts";
import type { WorkspaceWriteFileTargetFact } from "../../lib/workspaceMutationPreflight";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import type { RuntimeV2PlanToolAuthorizationResult } from "./executionPlanAuthorization";
import { authorizationFor, runtimeV2CatalogToolSource } from "./executionAuthorizationContext";

interface SessionToolInput {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly writeFileTarget?: WorkspaceWriteFileTargetFact;
}

export function sessionToolDecision(input: SessionToolInput): RuntimeV2PlanToolAuthorizationResult | undefined {
  const role = collaborationRole(input.ports);
  const previous = role === "coordinator" && activeCollaboration(input.ports.get(), input.command.run.turnId)?.uncertain;
  if (previous && previous.length && needsEffectDispatch(input.command) &&
      previous.some(effect => effect.identity === effectIdentityDigest(input.command, input.ports.context.runWorkspace ?? ""))) {
    return { allowed: false, reason: "A previous attempt may already have changed the project. Check current evidence before planning remaining work.",
      failureKind: "not_authorized", reasonCode: "session_effect_unconfirmed" };
  }
  if ((role === "member" && !memberToolAllowed(input.toolName)) ||
      (role && WORKSPACE_SESSION_WRITE_TOOL_NAMES.has(input.toolName)) ||
      (input.toolName === PREPARE_SESSION_CHANGE && role !== "member") ||
      (input.toolName === COORDINATE_SESSIONS && !canCoordinate(input.ports))) {
    return { allowed: false, reason: "This operation is outside the current session assignment.",
      failureKind: "not_authorized", reasonCode: "session_collaboration_scope" };
  }
  if (input.toolName === COORDINATE_SESSIONS || input.toolName === PREPARE_SESSION_CHANGE) {
    if (input.command.kind !== "execute_tool" ||
        runtimeV2CatalogToolSource(authorizationFor(input.ports), input.toolName) !== "built_in") {
      return { allowed: false, reason: "A trusted session tool is required.",
        failureKind: "not_authorized", reasonCode: "session_collaboration_source" };
    }
    return { allowed: true, reason: null, failureKind: null, reasonCode: null };
  }
}

export function sessionWriteRejection(input: SessionToolInput,
    requestedTargets: string[]): RuntimeV2PlanToolAuthorizationResult | undefined {
  const sessionConflict = sessionWriteConflict(input.ports, requestedTargets);
  const draft = input.ports.live.sessionDraftsByCall?.get(String(input.command.payload.toolCallId ?? ""));
  if (sessionConflict || (draft && (collaborationRole(input.ports) !== "coordinator" ||
      (draft.baseVersion === null && input.writeFileTarget?.exists)))) {
    logCollaboration("write_blocked", { batch: activeCollaboration(input.ports.get(), input.ports.context.turnId),
      assignment: sessionConflict, targets: requestedTargets.length, reason: sessionConflict ? "member_owns_target" : "stale_file", warning: true });
    return { allowed: false, reason: sessionConflict
      ? "Member still owns this target. Wait for its report or take over the assignment: " + sessionConflict.taskId
      : "The proposed file already exists or the collaboration is no longer active. Review the latest source.",
      failureKind: "not_authorized", reasonCode: "session_write_conflict" };
  }
}
