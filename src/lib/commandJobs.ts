export const WAIT_COMMAND_JOB = "wait_command_job" as const;

export interface CommandJobOwner {
  readonly sessionKey: string;
  readonly turnId: string;
  readonly runId: string;
}

export interface CommandJobSnapshot {
  readonly jobId: string;
  readonly command: string;
  readonly status: "running" | "exited" | "canceled" | "expired";
  readonly wakeReason: "started" | "exited" | "wait_elapsed" | "stalled" | "canceled" | "expired";
  readonly exitCode: number | null;
  readonly success: boolean | null;
  readonly pid: number | null;
  readonly elapsedMs: number;
  readonly idleMs: number;
  readonly stdoutDelta: string;
  readonly stderrDelta: string;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly totalOutputBytes: number;
  readonly bytesDelta: number;
  readonly truncated: boolean;
}

export function parseCommandJobSnapshot(value: unknown): CommandJobSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.jobId !== "string" ||
    !record.jobId.trim() ||
    typeof record.status !== "string" ||
    !["running", "exited", "canceled", "expired"].includes(record.status) ||
    typeof record.wakeReason !== "string"
  ) {
    return null;
  }
  return record as unknown as CommandJobSnapshot;
}

function boundedExcerpt(label: string, text: string, budget: number): string {
  const cleaned = text.trim();
  if (!cleaned || budget <= 0) return "";
  if (cleaned.length <= budget) return `${label}:\n${cleaned}`;
  const tailBudget = Math.max(1, budget - 24);
  return `${label} (tail):\n...${cleaned.slice(-tailBudget)}`;
}

export function formatCommandJobReceipt(
  snapshot: CommandJobSnapshot,
  maxChars = 4_000,
): string {
  const header = [
    `job_id: ${snapshot.jobId}`,
    `status: ${snapshot.status}`,
    `wake_reason: ${snapshot.wakeReason}`,
    ...(snapshot.exitCode !== null ? [`exitCode: ${snapshot.exitCode}`] : []),
    `elapsed_ms: ${snapshot.elapsedMs}`,
    `idle_ms: ${snapshot.idleMs}`,
    `bytes_delta: ${snapshot.bytesDelta}`,
    ...(snapshot.totalOutputBytes > 0 ? [`total_output_bytes: ${snapshot.totalOutputBytes}`] : []),
    ...(snapshot.truncated ? ["truncated: true"] : []),
  ];
  const footer =
    snapshot.status === "running"
      ? snapshot.wakeReason === "stalled"
        ? "HINT: No new output was received during the stall window. Call wait_command_job to keep waiting, or wait_command_job with action=\"cancel\" if the job is stuck. Do not write sleep/polling shell scripts."
        : "HINT: Background job is still running. Call wait_command_job with this job_id to wait inside the runtime until it exits, stalls, or emits new output. Do not write sleep/polling shell scripts."
      : "";
  const fixedLen = header.join("\n").length + (footer ? footer.length + 2 : 0) + 16;
  const remaining = Math.max(160, maxChars - fixedLen);
  const stdoutText = snapshot.stdoutDelta.trim() ? snapshot.stdoutDelta : snapshot.stdoutTail;
  const stderrText = snapshot.stderrDelta.trim() ? snapshot.stderrDelta : snapshot.stderrTail;
  const stdoutLabel = snapshot.stdoutDelta.trim() ? "stdout_delta" : "stdout_tail";
  const stderrLabel = snapshot.stderrDelta.trim() ? "stderr_delta" : "stderr_tail";
  const sections = [...header];
  if (stdoutText.trim() && stderrText.trim()) {
    const stderrBudget = Math.floor(remaining * 0.45);
    const stdoutBudget = remaining - stderrBudget;
    sections.push(boundedExcerpt(stdoutLabel, stdoutText, stdoutBudget));
    sections.push(boundedExcerpt(stderrLabel, stderrText, stderrBudget));
  } else if (stdoutText.trim()) {
    sections.push(boundedExcerpt(stdoutLabel, stdoutText, remaining));
  } else if (stderrText.trim()) {
    sections.push(boundedExcerpt(stderrLabel, stderrText, remaining));
  }
  if (footer) sections.push(footer);
  return sections.join("\n");
}
