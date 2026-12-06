export type AgentLoopResultKind = "success" | "partial" | "blocked" | "error";

export type AgentLoopPauseKind =
  | "action_required"
  | "no_action"
  | "no_output"
  | "recoverable";

export type AgentLoopOutcome =
  | {
      status: "completed";
      reason: string;
      resultKind: AgentLoopResultKind;
    }
  | {
      status: "paused";
      reason: string;
      pauseKind: AgentLoopPauseKind;
    }
  | {
      status: "aborted";
      reason: string;
    };

function normalizeReason(value: unknown, fallback: string): string {
  const reason = String(value || "").trim().replace(/\s+/g, " ");
  return reason || fallback;
}

export function completedAgentLoopOutcome(
  reason: string,
  resultKind: AgentLoopResultKind = "success",
): AgentLoopOutcome {
  return {
    status: "completed",
    reason: normalizeReason(reason, "agent_loop_completed"),
    resultKind,
  };
}

export function pausedAgentLoopOutcome(
  reason: string,
  pauseKind: AgentLoopPauseKind,
): AgentLoopOutcome {
  if (pauseKind === "no_output") {
    return completedAgentLoopOutcome(reason, "error");
  }
  if (pauseKind === "no_action") {
    return completedAgentLoopOutcome(reason, "blocked");
  }
  return {
    status: "paused",
    reason: normalizeReason(reason, "agent_loop_paused"),
    pauseKind,
  };
}

export function abortedAgentLoopOutcome(reason = "agent_loop_aborted"): AgentLoopOutcome {
  return {
    status: "aborted",
    reason: normalizeReason(reason, "agent_loop_aborted"),
  };
}
