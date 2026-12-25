/** Compute currently unused child slots from capacity and active subagents. */
export function freeSubagentSlots(payload: Readonly<Record<string, unknown>>): number {
  const capacity = Math.max(0, Math.floor(Number(payload.remainingSubagentCapacity) || 0));
  const active = Array.isArray(payload.activeSubagents) ? payload.activeSubagents.length : 0;
  return Math.max(0, capacity - active);
}

/** A request-local preference. Never cache it as a system rule, select a
 * file on the model's behalf or turn a child into a completion condition. */
export function preferInitialSplit(payload: Readonly<Record<string, unknown>>): boolean {
  // effectPressure is set after ordinary source reads. This is often the
  // first time the parent knows the exact paths for a useful investigation.
  // The first duplicate observation can also come from prefetched sources.
  const recovery = payload.recoveryPressure;
  const initialOverlap = recovery && typeof recovery === "object" &&
    "reason" in recovery && recovery.reason === "non_novel_evidence" &&
    "stage" in recovery && recovery.stage === "reconsider";
  return payload.collaborationPreferred === true && payload.modelDelegationAllowed === true &&
    payload.collaborationAllowed !== false && payload.collaborationRequired !== true &&
    payload.collaborationRequestMode !== "serialized" && freeSubagentSlots(payload) > 0 &&
    (!recovery || !!initialOverlap) && !payload.compactRecovery && !payload.submissionRepairPending;
}

export function preferredDelegation(
  payload: Readonly<Record<string, unknown>>,
  phase: "investigate" | "implement" | "verify" | "plan",
  language: "zh" | "en" = "en",
): string {
  if (!preferInitialSplit(payload)) return "";
  const slots = freeSubagentSlots(payload);
  const multiZh = slots > 1 ? `（当前有 ${slots} 个空槽，可在同一轮并行发起最多 ${slots} 次互不重叠的 spawn_subagent）` : "";
  const multiEn = slots > 1 ? ` (${slots} free slots: you may issue multiple non-overlapping spawn_subagent calls in the same turn)` : "";
  if (language === "zh") {
    const start = "用户已开启「优先协作」。整个执行过程中有可并行的独立工作时，默认调用 spawn_subagent";
    if (phase === "plan") return start + `${multiZh} 核实独立的约束、模块或依赖，你同时完善其余方案。`;
    if (phase === "investigate") return start +
      `${multiZh} 并行委派只读调查，自己同时推进另一部分。例如，你负责实现时，让子智能体对照需求查测试遗漏或依赖风险。给出明确问题 objective 和具体相对路径 required_paths，知道路径就可以派工。简单、重复或必须串行的工作直接做。`;
    if (payload.modelImplementationAllowed === true && phase === "implement") return start +
      `${multiZh} 并行处理互不重叠的获准独立文件或只读检查。自己推进另一部分，汇合时核对结果。`;
    if (payload.mode === "execute" && phase === "implement") return start +
      `${multiZh}；若有多处独立文件要改，可先用 record_execution_contract 登记改动项以解锁并行写入型子任务，或并行委派只读复核已完成改动及其他独立文件。自己同时处理其他文件，避免重复工作。`;
    return start + `${multiZh} 并行只读复核已完成的改动是否满足需求，自己同时` +
      (phase === "verify" ? "验证另一部分。" : "处理其他文件。") + "避免重复工作。";
  }
  const start = "The user prefers collaboration. Throughout the turn, for independent work default to a split for speed or quality. Call spawn_subagent";
  if (phase === "plan") return start + `${multiEn} to check independent constraints or dependencies while you develop the rest of the plan.`;
  if (phase === "investigate") return start +
    `${multiEn} alongside your own reads as soon as paths are known. Give each read-only investigator a focused objective and exact required_paths, even before reading them. Continue independent work, e.g. implement while children check test gaps or dependency risks. Handle trivial or sequential tasks directly and avoid duplicate work.`;
  if (payload.modelImplementationAllowed === true && phase === "implement") return start +
    `${multiEn} for independent non-overlapping pending files or read-only checks. Keep a separate task for yourself and verify the results.`;
  if (payload.mode === "execute" && phase === "implement") return start +
    `${multiEn} for an independent read-only check of a stable change against the requested behavior, or record an execution contract first with record_execution_contract to unlock parallel edits on non-overlapping files while you work on other files. Skip duplicate work.`;
  return start + `${multiEn} for an independent read-only check of a stable change against the requested behavior ` +
    (phase === "verify" ? "while you verify another part." : "while you work on other files.") +
    " Skip duplicate work.";
}
