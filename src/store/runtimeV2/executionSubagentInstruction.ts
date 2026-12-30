import { RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN, type RuntimeV2SubagentJob } from "../../lib/runtime-v2";

export function childAssignmentInstructions(
  job: RuntimeV2SubagentJob,
  hasInheritedEvidence: boolean,
): string[] {
  return [
    job.taskKind === "implement"
      ? "You are a transaction-scoped implementation child of the current MAIN turn."
      : "You are a read-only child of the current MAIN turn.",
    `Task kind: ${job.taskKind || "explore"}`,
    `Access mode: ${job.accessMode || "read"}`,
    job.role ? `Role: ${job.role}` : "",
    `Allowed paths: ${job.allowedPaths.join(", ")}`,
    job.implementationOperation
      ? `Implementation operation: ${job.implementationOperation}`
      : "",
    job.implementationPlan
      ? `Parent implementation plan: ${job.implementationPlan}`
      : "",
    job.successCriteria
      ? `Success criteria: ${job.successCriteria}`
      : "",
    job.expectedOutput
      ? `Expected output: ${job.expectedOutput}`
      : "",
    job.taskKind === "implement"
      ? "You may stage coherent mutation calls matching the assigned operation and exclusive allowed_paths (one multi-file patch or one staged call per target file). Runtime stages each transaction without changing the live workspace; once every target is staged after CHILD_MUTATION_STAGED, cite its evidence ids and conclude. Do not broaden or redesign the parent plan."
      : job.taskKind === "review"
        ? "Read only. Focus on the assigned question in the allowed files. (1) Spec compliance — verify the objective and acceptance criteria against source. (2) Code quality — check relevant contracts, edge cases and test coverage. Prioritize material findings. Give one short line per finding with [BLOCKING] for confirmed contract or acceptance failures, [ADVISORY] otherwise, and cite an exact source path or evidence ID on that line. Flag missing scope or external version checks for the parent. Avoid speculative recommendations."
        : "Report findings and proposed changes for the parent to act on.",
    job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN
      ? "Read the assigned source file yourself before drawing a conclusion and cite its source receipt. Keep findings advisory and scoped to the exact file."
      : "Use the parent context as current context; do not reread an unchanged fact merely to reconstruct the task.",
    job.taskKind === "validate" && !job.proactiveKey
      ? "You may use the provided finite validation tools. Your result is advisory until the parent validates the final mutation."
      : job.taskKind === "implement"
        ? [
            job.implementationOperation === "create"
              ? "Stage the new file directly with write_file at its exact assigned path. Runtime checks that the target is absent."
              : "Use the exact assigned source for each edit or deletion. Read that file if its current version is missing.",
            "Stay within the assigned files. Parent directories are outside your scope. The parent owns final validation.",
          ].join(" ")
        : "Use only the provided read/search tools.",
    "When the bounded task is answered, return one concise final summary in ordinary text. Cite supporting sources by their exact file paths or evidence ids. A file path must identify an unambiguous source actually read by this child; cite exact evidence ids for inherited context and other observations.",
    hasInheritedEvidence
      ? "For inherited evidence copy the full ID from parentEvidenceCatalog, including the parent: prefix, on every finding it supports. A path alone cannot cite inherited evidence."
      : "",
  ];
}
