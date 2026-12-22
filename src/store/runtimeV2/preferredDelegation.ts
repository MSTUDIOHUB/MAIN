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
    payload.collaborationRequestMode !== "serialized" && Number(payload.remainingSubagentCapacity) > 0 &&
    !payload.allSubagentsSettled && !(Array.isArray(payload.activeSubagents) && payload.activeSubagents.length) &&
    (!recovery || !!initialOverlap) && !payload.compactRecovery && !payload.submissionRepairPending;
}

export function preferredDelegation(
  payload: Readonly<Record<string, unknown>>,
  phase: "investigate" | "implement" | "verify" | "plan",
  language: "zh" | "en" = "en",
): string {
  if (!preferInitialSplit(payload)) return "";
  if (language === "zh") {
    const start = "用户已开启「优先协作」。有可并行的独立工作时，默认现在调用 spawn_subagent";
    if (phase === "plan") return start + " 核实一个约束或依赖，你同时完善其余方案。";
    if (phase === "investigate") return start +
      " 委派一个只读调查，自己同时推进另一部分。例如，你负责实现时，让子智能体对照需求查测试遗漏或依赖风险。给出明确问题 objective 和具体相对路径 required_paths，知道路径就可以派工。简单、重复或必须串行的工作直接做。";
    if (payload.modelImplementationAllowed === true && phase === "implement") return start +
      " 处理一个获准的独立文件或只读检查。自己推进另一部分，汇合时核对结果。";
    return start + " 只读复核一处已完成的改动是否满足需求，自己同时" +
      (phase === "verify" ? "验证另一部分。" : "处理其他文件。") + "避免重复工作。";
  }
  const start = "The user prefers collaboration. For independent work, default to a split for speed or quality. Call spawn_subagent";
  if (phase === "plan") return start + " early to check one constraint or dependency while you develop the rest of the plan.";
  if (phase === "investigate") return start +
    " alongside your own reads as soon as paths are known. Give a read-only investigator one focused objective and exact required_paths, even before reading them. Continue independent work, e.g. implement while the child checks test gaps or dependency risks. Handle trivial or sequential tasks directly and avoid duplicate work.";
  if (payload.modelImplementationAllowed === true && phase === "implement") return start +
    " for an independent pending file or a read-only check. Keep a separate task for yourself and verify the result.";
  return start + " for one independent read-only check of a stable change against the requested behavior " +
    (phase === "verify" ? "while you verify another part." : "while you work on other files.") +
    " Skip duplicate work.";
}
