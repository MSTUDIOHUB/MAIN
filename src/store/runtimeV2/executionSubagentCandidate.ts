import {
  runtimeV2SubagentScopeFits, RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS, RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS,
  type RuntimeV2Command,
  type SchedulerPort,
} from "../../lib/runtime-v2";
import { attachFailureReasonCode } from "../../lib/workspaceToolFailure";
import { normalizeSubagentLists } from "../../lib/toolCallNormalization";
import {
  RUNTIME_V2_SUBAGENT_ACCESS_MODES,
  RUNTIME_V2_SUBAGENT_IMPLEMENTATION_OPERATIONS,
  RUNTIME_V2_SUBAGENT_TASK_KINDS,
} from "../../lib/toolSchemas";

function stringArgument(value: unknown, max?: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function commaSeparatedPaths(value: unknown): {
  paths: string[];
  invalidPath: boolean;
  provided: boolean;
} {
  const raw = typeof value === "string" ? value : "";
  const provided = raw.trim().length > 0;
  const entries = raw
    .split(/[\n,]/)
    .map((entry) =>
      entry.trim().replace(/^[`'"]+|[`'"]+$/g, "")
        .replace(/\\/g, "/").replace(/^\.\//, "")
        .replace(/\/+$/, "")
    )
    .filter(Boolean);
  const invalidPath =
    (provided && entries.length === 0) ||
    entries.some((entry) =>
      entry === "." ||
      entry.startsWith("/") ||
      /^[A-Za-z]:/.test(entry) ||
      entry.split("/").includes("..") ||
      /[\0\r`'"]/.test(entry)
    );
  return {
    paths: [...new Set(entries)],
    invalidPath,
    provided,
  };
}

/** Compile the provider-authored collaboration call into one narrow scheduler
 * candidate. Omitted scope never expands to ".". Write access is accepted
 * only for an explicit implement contract with one operation class and a
 * concrete parent-authored plan. */
export function runtimeV2ModelSelectedSubagentCandidate(
  command: Parameters<
    NonNullable<SchedulerPort["prepareSchedule"]>
  >[0]["command"],
) {
  const args = normalizeSubagentLists(
    command.payload.arguments &&
      typeof command.payload.arguments === "object" &&
      !Array.isArray(command.payload.arguments)
      ? command.payload.arguments as Record<string, unknown>
      : {});
  if (!args) throw attachFailureReasonCode(
    new Error("spawn_subagent expects narrow workspace-relative paths. Use a comma-separated string of paths."),
    "subagent_path_invalid",
  );
  const sourceToolCallId =
    stringArgument(command.payload.toolCallId, 256);
  const proactiveKey = stringArgument(command.payload.proactiveKey, 64);
  const taskKey =
    stringArgument(args.task_key, 256) ||
    sourceToolCallId ||
    stringArgument(command.idempotencyKey, 256);
  const name = stringArgument(args.name, 128);
  const role = stringArgument(args.role, 128);
  const objective = stringArgument(args.objective);
  const successCriteria = stringArgument(args.success_criteria);
  const accessMode = stringArgument(args.access_mode, 32) || "read";
  const taskKind = stringArgument(args.task_kind, 32) || "explore";
  const implementationOperation = stringArgument(
    args.implementation_operation,
    32,
  );
  const implementationPlan = stringArgument(args.implementation_plan);
  if (!taskKey || !objective) {
    throw new Error(
      "spawn_subagent requires an objective and a stable tool-call identity.",
    );
  }
  if (
    !(RUNTIME_V2_SUBAGENT_ACCESS_MODES as readonly string[])
      .includes(accessMode) ||
    !(RUNTIME_V2_SUBAGENT_TASK_KINDS as readonly string[])
      .includes(taskKind)
  ) {
    throw new Error(
      "Runtime v2 collaboration accepts read-only explore/review/validate jobs or an explicitly planned implement write job.",
    );
  }
  const writeJob = accessMode === "write" || taskKind === "implement";
  if (
    writeJob &&
    (
      accessMode !== "write" ||
      taskKind !== "implement" ||
      !(RUNTIME_V2_SUBAGENT_IMPLEMENTATION_OPERATIONS as readonly string[])
        .includes(implementationOperation) ||
      !implementationPlan ||
      !successCriteria
    )
  ) {
    throw new Error(
      "implement subagents require access_mode=write, implementation_operation, implementation_plan, and success_criteria.",
    );
  }
  if (!writeJob && accessMode !== "read") {
    throw new Error(
      "explore, review, and validate subagents must remain read-only.",
    );
  }
  const automatic = command.payload.automaticTaskKey;
  if (automatic !== undefined && (sourceToolCallId || automatic !== taskKey ||
      (writeJob ? command.payload.optionalImplementation !== true : proactiveKey !== automatic))) {
    throw new Error("Automatic delegation must match the scheduled scope and access mode.");
  }
  if (proactiveKey && ((!sourceToolCallId && automatic === undefined) || writeJob || !/^[a-f0-9]{64}$/.test(proactiveKey))) {
    throw new Error("Optional delegation requires a scoped read-only proposal and a matching schedule.");
  }
  const explicitlyAllowedScope = commaSeparatedPaths(args.allowed_paths);
  const requiredScope = commaSeparatedPaths(args.required_paths);
  if (explicitlyAllowedScope.invalidPath || requiredScope.invalidPath) {
    throw attachFailureReasonCode(
      new Error("spawn_subagent allowed_paths and required_paths must use narrow workspace-relative paths (for example, src/main.js). Do not mix in an absolute path, a drive-qualified path, the workspace root, or `..`."),
      "subagent_path_invalid",
    );
  }
  if (![explicitlyAllowedScope.paths, requiredScope.paths].every(paths => runtimeV2SubagentScopeFits(paths, writeJob))) {
    throw attachFailureReasonCode(
      new Error(writeJob
        ? `Use at most ${RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS} authorized files with up to 1024 characters per path.`
        : `Keep the assigned paths within ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} characters, up to 1024 characters per path.`),
      "subagent_path_limit_exceeded",
    );
  }
  const explicitlyAllowedPaths = explicitlyAllowedScope.paths;
  const requiredPaths = requiredScope.paths;
  const allowedPaths =
    explicitlyAllowedScope.provided
      ? explicitlyAllowedPaths
      : requiredPaths;
  if (allowedPaths.length === 0) {
    throw new Error(
      "spawn_subagent requires a narrow workspace-relative scope in allowed_paths or required_paths (for example, src/main.js). Do not use an absolute path, a drive-qualified path, or `..`; Runtime v2 will not widen an invalid or omitted scope to the whole workspace.",
    );
  }
  if (writeJob && allowedPaths.includes(".")) {
    throw new Error(
      "implement subagents require narrow file or directory ownership; the workspace root cannot be a write scope.",
    );
  }
  if (
    requiredPaths.some((requiredPath) =>
      !allowedPaths.some((allowedPath) =>
        requiredPath === allowedPath ||
        requiredPath.startsWith(`${allowedPath}/`)
      )
    )
  ) {
    throw new Error(
      "spawn_subagent required_paths must be contained by allowed_paths.",
    );
  }
  return {
    sourceToolCallId,
    ...(proactiveKey ? { proactiveKey } : {}),
    scopeKey: taskKey,
    taskKind: taskKind as "explore" | "review" | "validate" | "implement",
    accessMode: accessMode as "read" | "write",
    ...(writeJob
      ? {
          implementationOperation:
            implementationOperation as "create" | "modify" | "delete",
          implementationPlan,
        }
      : {}),
    name,
    role,
    objective,
    successCriteria,
    expectedOutput: stringArgument(args.expected_output),
    allowedPaths,
  };
}

export function runtimeV2SubagentCapacityFromCommand(
  command: RuntimeV2Command,
): number {
  return Math.max(
    0,
    Math.floor(Number(command.payload.maxActiveSubagents) || 0),
  );
}

export function runtimeV2SubagentTotalBudgetFromCommand(
  command: RuntimeV2Command,
): number {
  const admitted = Number(command.payload.maxChildRuns);
  if (Number.isSafeInteger(admitted) && admitted >= 0) {
    return admitted;
  }
  return runtimeV2SubagentCapacityFromCommand(command);
}
