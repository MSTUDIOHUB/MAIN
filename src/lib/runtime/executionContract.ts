import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2EvidenceReference } from "./contracts";
import { workspacePathsReferToSameFile } from "../workspacePaths";
import { canonicalJson } from "../canonicalJson";
import { sha256Hex } from "../sha256";

export const RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME =
  "record_execution_contract";
export const RUNTIME_V2_FILE_ASSERTION_TOOL_NAME = "assert_workspace_files";
export const RUNTIME_V2_FILE_ASSERTION_MAX_ITEMS = 16;
export const RUNTIME_V2_FILE_ASSERTION_MAX_TEXT_CHARS = 2_000;
export const RUNTIME_V2_FILE_ASSERTION_OPERATORS = ["exists", "absent", "contains", "not_contains"] as const;

export interface RuntimeV2FileAssertion {
  readonly path: string;
  readonly operator: typeof RUNTIME_V2_FILE_ASSERTION_OPERATORS[number];
  readonly text?: string;
}

export const RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION =
  "runtime-v2-execution-contract-receipt.v2" as const;

export const RUNTIME_V2_CONTRACT_LIMITS = {
  summaryMaxChars: 4_000,
  rootCausesMaxItems: 24,
  rootCauseMaxChars: 1_500,
  changesMaxItems: 32,
  changeTargetsMaxItems: 24,
  targetMaxChars: 520,
  changeDescriptionMaxChars: 2_000,
  expectedOutcomeMaxChars: 1_000,
  validationsMaxItems: 12,
  validationCommandMaxChars: 4_096,
  validationCwdMaxChars: 400,
  validationUrlMaxChars: 2_048,
  validationAppNameMaxChars: 256,
  validationActionsMaxChars: 8_000,
  validationChecksMaxChars: 8_000,
  validationTestCaseNamesMaxItems: 128,
  validationTestCaseNameMaxChars: 500,
  validationTestSourcePathsMaxItems: 32,
  revisionReasonMaxChars: 2_000,
} as const;

export const RUNTIME_V2_LEGACY_CONTRACT_LIMITS = {
  summaryMaxChars: 4_000,
  rootCausesMaxItems: 12,
  rootCauseMaxChars: 1_500,
  changesMaxItems: 16,
  changeTargetsMaxItems: 12,
  targetMaxChars: 400,
  changeDescriptionMaxChars: 2_000,
  expectedOutcomeMaxChars: 1_000,
  validationsMaxItems: 8,
  validationCommandMaxChars: 1_000,
  validationCwdMaxChars: 400,
  validationUrlMaxChars: 2_048,
  validationAppNameMaxChars: 256,
  validationActionsMaxChars: 8_000,
  validationChecksMaxChars: 8_000,
  validationTestCaseNamesMaxItems: 128,
  validationTestCaseNameMaxChars: 500,
  validationTestSourcePathsMaxItems: 32,
  revisionReasonMaxChars: 2_000,
} as const;

type ContractLimits =
  | typeof RUNTIME_V2_CONTRACT_LIMITS
  | typeof RUNTIME_V2_LEGACY_CONTRACT_LIMITS;

export type RuntimeV2ExecutionContractOperation =
  | "modify"
  | "create"
  | "delete"
  | "preserve";

export interface RuntimeV2ExecutionContractChange {
  readonly operation: RuntimeV2ExecutionContractOperation;
  readonly targets: readonly string[];
  readonly change: string;
  readonly expectedOutcome: string;
}

export interface RuntimeV2ExecutionContractValidation {
  readonly kind:
    | "finite_command"
    | "browser"
    | "desktop"
    | "unity_playmode"
    | "assertion";
  readonly command?: string;
  readonly cwd?: string;
  readonly url?: string;
  readonly appName?: string;
  readonly actions?: string;
  readonly checks?: string;
  readonly criterionIds?: readonly string[];
  readonly expectedTestCaseNames?: readonly string[];
  readonly testSourcePaths?: readonly string[];
  readonly fileAssertions?: readonly RuntimeV2FileAssertion[];
  readonly expectedOutcome: string;
}

export interface RuntimeV2ExecutionContract {
  readonly schemaVersion: "runtime-v2-execution-contract.v1";
  readonly revision: number;
  readonly summary: string;
  readonly rootCauses: readonly string[];
  readonly changes: readonly RuntimeV2ExecutionContractChange[];
  readonly validations: readonly RuntimeV2ExecutionContractValidation[];
  readonly revisionReason: string | null;
  readonly sourceEvidenceIds: readonly string[];
  readonly recordedAtSequence: number;
}

type AdmittedContract = Omit<RuntimeV2ExecutionContract,
  "schemaVersion" | "revision" | "sourceEvidenceIds" | "recordedAtSequence">;

export interface RuntimeV2ExecutionContractReceipt {
  readonly schemaVersion: typeof RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION;
  readonly revision: number;
  readonly contract: AdmittedContract;
}

function boundedString(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeContractTarget(
  value: unknown,
  maxChars: number = RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars,
): string {
  const target = boundedString(value, maxChars)
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (
    !target ||
    target === "." ||
    target.startsWith("/") ||
    /^[A-Za-z]:\//.test(target) ||
    target.split("/").includes("..") ||
    /[\u0000-\u001f\u007f]/.test(target)
  ) {
    return "";
  }
  return target;
}

function stringArray(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .map((entry) => boundedString(entry, maxChars))
      .filter(Boolean),
  )].slice(0, maxItems);
}

function normalizeChanges(
  value: unknown,
  limits: ContractLimits = RUNTIME_V2_CONTRACT_LIMITS,
): RuntimeV2ExecutionContractChange[] {
  if (!Array.isArray(value)) return [];
  const changes: RuntimeV2ExecutionContractChange[] = [];
  for (const entry of value.slice(0, limits.changesMaxItems)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const operation = boundedString(record.operation, 32);
    if (!["modify", "create", "delete", "preserve"].includes(operation)) {
      continue;
    }
    const targets = Array.isArray(record.targets)
      ? [...new Set(record.targets.map((item) => normalizeContractTarget(item, limits.targetMaxChars)).filter(Boolean))]
        .slice(0, limits.changeTargetsMaxItems)
      : [];
    const change = boundedString(record.change, limits.changeDescriptionMaxChars);
    const expectedOutcome = boundedString(
      record.expected_outcome ?? record.expectedOutcome,
      limits.expectedOutcomeMaxChars,
    );
    if (targets.length === 0 || !change || !expectedOutcome) continue;
    changes.push({
      operation: operation as RuntimeV2ExecutionContractOperation,
      targets,
      change,
      expectedOutcome,
    });
  }
  return changes;
}

function normalizeValidations(
  value: unknown,
  limits: ContractLimits = RUNTIME_V2_CONTRACT_LIMITS,
): RuntimeV2ExecutionContractValidation[] {
  if (!Array.isArray(value)) return [];
  const validations: RuntimeV2ExecutionContractValidation[] = [];
  for (const entry of value.slice(0, limits.validationsMaxItems)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const kind = boundedString(record.kind, 32);
    if (!["finite_command", "browser", "desktop", "unity_playmode", "assertion"].includes(kind)) {
      continue;
    }
    const command = boundedString(record.command, limits.validationCommandMaxChars);
    const expectedOutcome = boundedString(
      record.expected_outcome ?? record.expectedOutcome,
      limits.expectedOutcomeMaxChars,
    );
    if (!expectedOutcome || ((kind === "finite_command" || kind === "unity_playmode") && !command)) continue;
    const cwd = boundedString(record.cwd, limits.validationCwdMaxChars);
    const url = boundedString(record.url, limits.validationUrlMaxChars);
    const appName = boundedString(record.app_name ?? record.appName, limits.validationAppNameMaxChars);
    const actions = boundedString(record.actions, limits.validationActionsMaxChars);
    const checks = boundedString(record.checks, limits.validationChecksMaxChars);
    const criterionIds = stringArray(record.criterion_ids ?? record.criterionIds, 8, 32);
    const caseNames = record.expected_test_case_names ?? record.expectedTestCaseNames;
    const declaredTestPaths = record.test_source_paths ?? record.testSourcePaths;
    const expectedTestCaseNames = Array.isArray(caseNames) && caseNames.length <= limits.validationTestCaseNamesMaxItems &&
      new Set(caseNames).size === caseNames.length && caseNames.every(name => typeof name === "string" && name.length <= limits.validationTestCaseNameMaxChars &&
        name === name.trim() && !/[;\u0000-\u001f\u007f]/.test(name)) ? [...caseNames].sort() as string[] : [];
    const testSourcePaths = Array.isArray(declaredTestPaths) && declaredTestPaths.length <= limits.validationTestSourcePathsMaxItems &&
      declaredTestPaths.every(path => typeof path === "string" && path.length <= limits.targetMaxChars && normalizeContractTarget(path, limits.targetMaxChars))
      ? [...new Set(declaredTestPaths.map((path) => normalizeContractTarget(path, limits.targetMaxChars)))].sort() : [];
    const fileAssertions = kind === "assertion" && !command && !cwd
      ? normalizeFileAssertions(record.file_assertions ?? record.fileAssertions) : null;
    validations.push({
      kind: kind as RuntimeV2ExecutionContractValidation["kind"],
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(kind === "browser" && url ? { url } : {}),
      ...(kind === "desktop" && appName ? { appName } : {}),
      ...((kind === "browser" || kind === "desktop") && actions ? { actions } : {}),
      ...((kind === "browser" || kind === "desktop") && checks ? { checks } : {}),
      ...(kind === "unity_playmode" ? { expectedTestCaseNames, testSourcePaths } : {}),
      ...(fileAssertions ? { fileAssertions } : {}),
      ...(criterionIds.length ? { criterionIds } : {}),
      expectedOutcome,
    });
  }
  return validations;
}

export function normalizeFileAssertions(value: unknown): readonly RuntimeV2FileAssertion[] | null {
  if (!Array.isArray(value) || !value.length || value.length > RUNTIME_V2_FILE_ASSERTION_MAX_ITEMS) return null;
  const assertions: RuntimeV2FileAssertion[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { path, operator, text } = entry as Record<string, unknown>;
    if (typeof path !== "string" || path.length > RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars || /[~*?\[\]{}:]/.test(path) ||
        !RUNTIME_V2_FILE_ASSERTION_OPERATORS.some(candidate => candidate === operator)) return null;
    const target = normalizeContractTarget(path);
    if (!target) return null;
    const contentCheck = operator === "contains" || operator === "not_contains";
    if (contentCheck ? typeof text !== "string" || !text.length || text.length > RUNTIME_V2_FILE_ASSERTION_MAX_TEXT_CHARS : text !== undefined) return null;
    assertions.push({ path: target, operator: operator as RuntimeV2FileAssertion["operator"], ...(contentCheck ? { text: text as string } : {}) });
  }
  return assertions;
}

export function parseRuntimeV2ExecutionContractArguments(
  args: Readonly<Record<string, unknown>>,
  options: { readonly legacyV1?: boolean } = {},
): Omit<
  RuntimeV2ExecutionContract,
  "schemaVersion" | "revision" | "sourceEvidenceIds" | "recordedAtSequence"
> {
  const limits = options.legacyV1
    ? RUNTIME_V2_LEGACY_CONTRACT_LIMITS
    : RUNTIME_V2_CONTRACT_LIMITS;
  const validations = normalizeValidations(args.validations, limits);
  const behavioralValidationValue =
    args.behavioral_validation ?? args.behavioralValidation;
  const behavioralValidation = normalizeValidations(
    behavioralValidationValue
      ? [behavioralValidationValue]
      : [],
    limits,
  );
  return {
    summary: boundedString(args.summary, limits.summaryMaxChars),
    rootCauses: stringArray(
      args.root_causes ?? args.rootCauses,
      limits.rootCausesMaxItems,
      limits.rootCauseMaxChars,
    ),
    changes: normalizeChanges(args.changes, limits),
    validations: uniqueValidations([...validations, ...behavioralValidation]),
    revisionReason:
      boundedString(args.revision_reason ?? args.revisionReason, limits.revisionReasonMaxChars) || null,
  };
}

export interface RuntimeV2ExecutionContractFieldIssue {
  readonly field: string;
  readonly message: string;
}

export function collectRuntimeV2ExecutionContractRawIssues(
  args: Readonly<Record<string, unknown>>,
): RuntimeV2ExecutionContractFieldIssue[] {
  const issues: RuntimeV2ExecutionContractFieldIssue[] = [];
  const limits = RUNTIME_V2_CONTRACT_LIMITS;
  const summaryRaw = typeof args.summary === "string" ? args.summary.trim() : "";
  if (typeof args.summary !== "string" || !summaryRaw) {
    issues.push({ field: "summary", message: "Field `summary` must be a non-empty string." });
  } else if (summaryRaw.length > limits.summaryMaxChars) {
    issues.push({ field: "summary", message: `Field \`summary\` exceeds max ${limits.summaryMaxChars} UTF-16 code units (got ${summaryRaw.length}).` });
  }

  const rootCauses = args.root_causes ?? args.rootCauses;
  if (!Array.isArray(rootCauses) || rootCauses.length === 0) {
    issues.push({ field: "root_causes", message: "Field `root_causes` must be a non-empty array." });
  } else {
    if (rootCauses.length > limits.rootCausesMaxItems) {
      issues.push({ field: "root_causes", message: `Field \`root_causes\` exceeds max ${limits.rootCausesMaxItems} items (got ${rootCauses.length}).` });
    }
    rootCauses.forEach((entry, index) => {
      const trimmed = typeof entry === "string" ? entry.trim() : "";
      if (typeof entry !== "string" || !trimmed) {
        issues.push({ field: `root_causes[${index}]`, message: `Field \`root_causes[${index}]\` must be a non-empty string.` });
      } else if (trimmed.length > limits.rootCauseMaxChars) {
        issues.push({ field: `root_causes[${index}]`, message: `Field \`root_causes[${index}]\` exceeds max ${limits.rootCauseMaxChars} UTF-16 code units (got ${trimmed.length}).` });
      }
    });
  }

  const changes = args.changes;
  if (!Array.isArray(changes) || changes.length === 0) {
    issues.push({ field: "changes", message: "Field `changes` must be a non-empty array." });
  } else {
    if (changes.length > limits.changesMaxItems) {
      issues.push({ field: "changes", message: `Field \`changes\` exceeds max ${limits.changesMaxItems} items (got ${changes.length}).` });
    }
    changes.forEach((entry, i) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        issues.push({ field: `changes[${i}]`, message: `Field \`changes[${i}]\` must be an object.` });
        return;
      }
      const record = entry as Record<string, unknown>;
      const operation = typeof record.operation === "string" ? record.operation.trim() : "";
      if (!["modify", "create", "delete", "preserve"].includes(operation)) {
        issues.push({ field: `changes[${i}].operation`, message: `Field \`changes[${i}].operation\` must be one of modify, create, delete, preserve.` });
      }
      if (!Array.isArray(record.targets) || record.targets.length === 0) {
        issues.push({ field: `changes[${i}].targets`, message: `Field \`changes[${i}].targets\` must be a non-empty array.` });
      } else {
        if (record.targets.length > limits.changeTargetsMaxItems) {
          issues.push({ field: `changes[${i}].targets`, message: `Field \`changes[${i}].targets\` exceeds max ${limits.changeTargetsMaxItems} items (got ${record.targets.length}).` });
        }
        record.targets.forEach((rawTarget, j) => {
          const targetRaw = typeof rawTarget === "string" ? rawTarget.trim() : "";
          if (typeof rawTarget !== "string" || !targetRaw) {
            issues.push({ field: `changes[${i}].targets[${j}]`, message: `Field \`changes[${i}].targets[${j}]\` must be a non-empty workspace-relative path.` });
          } else if (targetRaw.length > limits.targetMaxChars) {
            issues.push({ field: `changes[${i}].targets[${j}]`, message: `Field \`changes[${i}].targets[${j}]\` exceeds max ${limits.targetMaxChars} UTF-16 code units (got ${targetRaw.length}).` });
          } else if (!normalizeContractTarget(targetRaw, limits.targetMaxChars)) {
            issues.push({ field: `changes[${i}].targets[${j}]`, message: `Field \`changes[${i}].targets[${j}]\` is not a valid workspace-relative path (${targetRaw}).` });
          }
        });
      }
      const changeDesc = typeof record.change === "string" ? record.change.trim() : "";
      if (typeof record.change !== "string" || !changeDesc) {
        issues.push({ field: `changes[${i}].change`, message: `Field \`changes[${i}].change\` must be a non-empty string.` });
      } else if (changeDesc.length > limits.changeDescriptionMaxChars) {
        issues.push({ field: `changes[${i}].change`, message: `Field \`changes[${i}].change\` exceeds max ${limits.changeDescriptionMaxChars} UTF-16 code units (got ${changeDesc.length}).` });
      }
      const outcomeVal = record.expected_outcome ?? record.expectedOutcome;
      const outcomeRaw = typeof outcomeVal === "string" ? outcomeVal.trim() : "";
      if (typeof outcomeVal !== "string" || !outcomeRaw) {
        issues.push({ field: `changes[${i}].expected_outcome`, message: `Field \`changes[${i}].expected_outcome\` must be a non-empty string.` });
      } else if (outcomeRaw.length > limits.expectedOutcomeMaxChars) {
        issues.push({ field: `changes[${i}].expected_outcome`, message: `Field \`changes[${i}].expected_outcome\` exceeds max ${limits.expectedOutcomeMaxChars} UTF-16 code units (got ${outcomeRaw.length}).` });
      }
    });
  }

  const validateCheckEntry = (entry: unknown, fieldPrefix: string) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push({ field: fieldPrefix, message: `Field \`${fieldPrefix}\` must be an object.` });
      return;
    }
    const record = entry as Record<string, unknown>;
    const kind = typeof record.kind === "string" ? record.kind.trim() : "";
    if (!["finite_command", "browser", "desktop", "unity_playmode", "assertion"].includes(kind)) {
      issues.push({ field: `${fieldPrefix}.kind`, message: `Field \`${fieldPrefix}.kind\` must be a valid validation kind.` });
    }
    const commandRaw = typeof record.command === "string" ? record.command.trim() : "";
    const fileAssertions = record.file_assertions ?? record.fileAssertions;
    if (fileAssertions !== undefined && (kind !== "assertion" || commandRaw || record.cwd !== undefined ||
        fieldPrefix === "behavioral_validation" || !normalizeFileAssertions(fileAssertions))) {
      issues.push({ field: `${fieldPrefix}.file_assertions`, message: `Field \`${fieldPrefix}.file_assertions\` requires kind assertion, 1–${RUNTIME_V2_FILE_ASSERTION_MAX_ITEMS} exact workspace paths, and no shell command or cwd. contains and not_contains require literal text. File assertions cannot prove behavior.` });
    }
    if ((kind === "finite_command" || kind === "unity_playmode") && (typeof record.command !== "string" || !commandRaw)) {
      issues.push({ field: `${fieldPrefix}.command`, message: `Field \`${fieldPrefix}.command\` must be a non-empty string for ${kind}.` });
    } else if (typeof record.command === "string" && commandRaw.length > limits.validationCommandMaxChars) {
      issues.push({ field: `${fieldPrefix}.command`, message: `Field \`${fieldPrefix}.command\` exceeds max ${limits.validationCommandMaxChars} UTF-16 code units (got ${commandRaw.length}).` });
    }
    const expectedOutcomeVal = record.expected_outcome ?? record.expectedOutcome;
    const expectedOutcomeRaw = typeof expectedOutcomeVal === "string" ? expectedOutcomeVal.trim() : "";
    if (typeof expectedOutcomeVal !== "string" || !expectedOutcomeRaw) {
      issues.push({ field: `${fieldPrefix}.expected_outcome`, message: `Field \`${fieldPrefix}.expected_outcome\` must be a non-empty string.` });
    } else if (expectedOutcomeRaw.length > limits.expectedOutcomeMaxChars) {
      issues.push({ field: `${fieldPrefix}.expected_outcome`, message: `Field \`${fieldPrefix}.expected_outcome\` exceeds max ${limits.expectedOutcomeMaxChars} UTF-16 code units (got ${expectedOutcomeRaw.length}).` });
    }
    if (record.cwd !== undefined && (typeof record.cwd !== "string" || record.cwd.trim().length > limits.validationCwdMaxChars)) {
      issues.push({ field: `${fieldPrefix}.cwd`, message: `Field \`${fieldPrefix}.cwd\` must be a string within ${limits.validationCwdMaxChars} UTF-16 code units.` });
    }
    if (record.url !== undefined && (typeof record.url !== "string" || record.url.trim().length > limits.validationUrlMaxChars)) {
      issues.push({ field: `${fieldPrefix}.url`, message: `Field \`${fieldPrefix}.url\` must be a string within ${limits.validationUrlMaxChars} UTF-16 code units.` });
    }
    const appName = record.app_name ?? record.appName;
    if (appName !== undefined && (typeof appName !== "string" || appName.trim().length > limits.validationAppNameMaxChars)) {
      issues.push({ field: `${fieldPrefix}.app_name`, message: `Field \`${fieldPrefix}.app_name\` must be a string within ${limits.validationAppNameMaxChars} UTF-16 code units.` });
    }
    if (record.actions !== undefined && (typeof record.actions !== "string" || record.actions.trim().length > limits.validationActionsMaxChars)) {
      issues.push({ field: `${fieldPrefix}.actions`, message: `Field \`${fieldPrefix}.actions\` must be a string within ${limits.validationActionsMaxChars} UTF-16 code units.` });
    }
    if (record.checks !== undefined && (typeof record.checks !== "string" || record.checks.trim().length > limits.validationChecksMaxChars)) {
      issues.push({ field: `${fieldPrefix}.checks`, message: `Field \`${fieldPrefix}.checks\` must be a string within ${limits.validationChecksMaxChars} UTF-16 code units.` });
    }
    const caseNames = record.expected_test_case_names ?? record.expectedTestCaseNames;
    if (caseNames !== undefined) {
      if (!Array.isArray(caseNames) || caseNames.length > limits.validationTestCaseNamesMaxItems) {
        issues.push({ field: `${fieldPrefix}.expected_test_case_names`, message: `Field \`${fieldPrefix}.expected_test_case_names\` exceeds max ${limits.validationTestCaseNamesMaxItems} items.` });
      } else {
        if (new Set(caseNames).size !== caseNames.length) {
          issues.push({ field: `${fieldPrefix}.expected_test_case_names`, message: `Field \`${fieldPrefix}.expected_test_case_names\` must not contain duplicate names.` });
        }
        caseNames.forEach((name, j) => {
          if (typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > limits.validationTestCaseNameMaxChars || /[;\u0000-\u001f\u007f]/.test(name)) {
            issues.push({ field: `${fieldPrefix}.expected_test_case_names[${j}]`, message: `Field \`${fieldPrefix}.expected_test_case_names[${j}]\` is invalid or exceeds ${limits.validationTestCaseNameMaxChars} chars.` });
          }
        });
      }
    }
    const testPaths = record.test_source_paths ?? record.testSourcePaths;
    if (testPaths !== undefined) {
      if (!Array.isArray(testPaths) || testPaths.length > limits.validationTestSourcePathsMaxItems) {
        issues.push({ field: `${fieldPrefix}.test_source_paths`, message: `Field \`${fieldPrefix}.test_source_paths\` exceeds max ${limits.validationTestSourcePathsMaxItems} items.` });
      } else {
        testPaths.forEach((p, j) => {
          if (typeof p !== "string" || p.trim().length > limits.targetMaxChars || !normalizeContractTarget(p, limits.targetMaxChars)) {
            issues.push({ field: `${fieldPrefix}.test_source_paths[${j}]`, message: `Field \`${fieldPrefix}.test_source_paths[${j}]\` is not a valid workspace-relative path.` });
          }
        });
      }
    }
  };

  const validations = args.validations;
  if (!Array.isArray(validations) || validations.length === 0) {
    issues.push({ field: "validations", message: "Field `validations` must be a non-empty array." });
  } else {
    if (validations.length > limits.validationsMaxItems) {
      issues.push({ field: "validations", message: `Field \`validations\` exceeds max ${limits.validationsMaxItems} items (got ${validations.length}).` });
    }
    validations.forEach((entry, i) => validateCheckEntry(entry, `validations[${i}]`));
  }

  const behavioralValidationValue = args.behavioral_validation ?? args.behavioralValidation;
  if (behavioralValidationValue !== undefined && behavioralValidationValue !== null) {
    validateCheckEntry(behavioralValidationValue, "behavioral_validation");
  }

  const revisionReason = args.revision_reason ?? args.revisionReason;
  if (revisionReason !== undefined && revisionReason !== null &&
      typeof revisionReason === "string" && revisionReason.trim().length > limits.revisionReasonMaxChars) {
    issues.push({ field: "revision_reason", message: `Field \`revision_reason\` exceeds max ${limits.revisionReasonMaxChars} UTF-16 code units.` });
  }

  return issues;
}

export function serializeRuntimeV2ExecutionContractReceipt(input: {
  readonly contract: Omit<
    RuntimeV2ExecutionContract,
    "schemaVersion" | "revision" | "sourceEvidenceIds" | "recordedAtSequence"
  >;
  readonly revision: number;
}): string {
  return JSON.stringify({
    schemaVersion: RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION,
    status: "execution_contract_recorded",
    revision: input.revision,
    summary: input.contract.summary,
    rootCauses: input.contract.rootCauses,
    changes: input.contract.changes,
    validations: input.contract.validations,
    revisionReason: input.contract.revisionReason,
    effect: "no_workspace_change",
    next: "Advance only a listed exact change or validation; revise explicitly if new evidence changes scope.",
  });
}

/** Before typed receipts, the canonical v2 fields lived in the model-facing
 * JSON. Some large receipts were display-truncated. These can be reconstructed
 * from the admitted scheduled command using the v2 admission semantics. */
function restoreHistoricalContract(
  modelContent: string | undefined,
  args: Readonly<Record<string, unknown>>,
): AdmittedContract {
  let stored: Record<string, unknown> | null = null;
  if (modelContent) {
    try { stored = JSON.parse(modelContent); } catch { /* Bounded historical display. */ }
  }
  if (stored?.schemaVersion === RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION && Array.isArray(stored.validations)) {
    // Admission has a separate behavioral_validation field. Its distinct
    // slot follows the ordinary checks in the serialized receipt.
    const limit = RUNTIME_V2_CONTRACT_LIMITS.validationsMaxItems;
    const fields = {
      ...stored,
      validations: stored.validations.slice(0, limit),
      behavioral_validation: stored.validations[limit],
    };
    if (stored.validations.length <= limit + 1 && !collectRuntimeV2ExecutionContractRawIssues(fields).length) {
      return parseRuntimeV2ExecutionContractArguments(fields);
    }
  }
  const versionedPrefix = `{"schemaVersion":"${RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION}"`;
  if (stored?.schemaVersion === RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION || modelContent?.trimStart().startsWith(versionedPrefix)) {
    if (collectRuntimeV2ExecutionContractRawIssues(args).length) throw new Error("RUNTIME_V2_INVALID_EXECUTION_CONTRACT_RECEIPT");
    return parseRuntimeV2ExecutionContractArguments(args);
  }
  if (stored?.schemaVersion) throw new Error("RUNTIME_V2_UNSUPPORTED_EXECUTION_CONTRACT_RECEIPT");
  return parseRuntimeV2ExecutionContractArguments(args, { legacyV1: true });
}

function validationIdentity(check: RuntimeV2ExecutionContractValidation): string {
  const { expectedOutcome, criterionIds: _criterionIds, ...invocation } = check;
  return canonicalJson(check.command || check.url || check.appName || check.fileAssertions
    ? { ...invocation, ...(check.command ? { cwd: check.cwd || "." } : {}) }
    : { ...invocation, expectedOutcome });
}

function uniqueValidations(checks: RuntimeV2ExecutionContractValidation[]) {
  const unique = new Map<string, RuntimeV2ExecutionContractValidation>();
  for (const check of checks) {
    const identity = validationIdentity(check);
    const existing = unique.get(identity);
    if (!existing) unique.set(identity, check);
    else if (check.criterionIds?.length) unique.set(identity, { ...existing,
      criterionIds: [...new Set([...(existing.criterionIds ?? []), ...check.criterionIds])].slice(0, 8) });
  }
  return [...unique.values()];
}

export function runtimeV2ExecutionContractSlots(contract: RuntimeV2ExecutionContract) {
  return contract.validations.map((check, index) => ({
    index, check, slotId: `check-${sha256Hex(validationIdentity(check))}`,
  }));
}

export function scheduledCommandsByKey(
  aggregate: TurnAggregateV1,
): ReadonlyMap<string, Extract<
  TurnAggregateV1["events"][number],
  { type: "command.scheduled" }
>["command"]> {
  return new Map(aggregate.events.flatMap((event) =>
    event.type === "command.scheduled"
      ? [[event.command.idempotencyKey, event.command] as const]
      : []
  ));
}

export function versionedSourceEvidenceBefore(
  aggregate: TurnAggregateV1,
  sequence = Number.POSITIVE_INFINITY,
): RuntimeV2EvidenceReference[] {
  return aggregate.events
    .filter((event) => event.sequence < sequence)
    .flatMap((event) => {
      if (event.type === "observation.recorded") return [event.evidence];
      if (event.type === "tool.completed") return [...event.evidence];
      return [];
    })
    .filter((evidence) => evidence.kind === "source" && !!evidence.version);
}

export function deriveRuntimeV2ExecutionContractRevisions(
  aggregate: TurnAggregateV1 | null,
): readonly RuntimeV2ExecutionContract[] {
  if (!aggregate) return [];
  const commands = scheduledCommandsByKey(aggregate);
  const revisions: RuntimeV2ExecutionContract[] = [];
  for (const event of aggregate.events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    const command = commands.get(event.idempotencyKey);
    if (
      command?.kind !== "execute_tool" ||
      command.payload.toolName !== RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME
    ) {
      continue;
    }
    const args = command.payload.arguments &&
        typeof command.payload.arguments === "object" &&
        !Array.isArray(command.payload.arguments)
      ? command.payload.arguments as Record<string, unknown>
      : {};
    const receipt = event.executionContractReceipt;
    if (receipt && (!receipt.contract || receipt.schemaVersion !== RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION ||
        receipt.revision !== revisions.length + 1)) throw new Error("RUNTIME_V2_INVALID_EXECUTION_CONTRACT_RECEIPT");
    const parsed = receipt?.contract ?? restoreHistoricalContract(event.modelContent, args);
    const relevantTargets = parsed.changes.flatMap((change) => change.targets);
    const sourceEvidenceIds = versionedSourceEvidenceBefore(
      aggregate,
      event.sequence,
    ).filter((evidence) => relevantTargets.some((target) =>
      workspacePathsReferToSameFile(evidence.target, target)
    )).map((evidence) => evidence.id);
    revisions.push({
      schemaVersion: "runtime-v2-execution-contract.v1",
      revision: revisions.length + 1,
      ...parsed,
      sourceEvidenceIds: [...new Set(sourceEvidenceIds)],
      recordedAtSequence: event.sequence,
    });
  }
  return revisions;
}

export function deriveRuntimeV2ExecutionContract(
  aggregate: TurnAggregateV1 | null,
): RuntimeV2ExecutionContract | null {
  const revisions = deriveRuntimeV2ExecutionContractRevisions(aggregate);
  return revisions[revisions.length - 1] || null;
}

export function runtimeV2ExecutionContractMutationTargets(
  contract: RuntimeV2ExecutionContract | null,
): string[] {
  return contract
    ? [...new Set(contract.changes
        .filter((change) => change.operation !== "preserve")
        .flatMap((change) => change.targets))]
    : [];
}

