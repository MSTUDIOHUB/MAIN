import type { ToolDefinition } from "../../lib/toolSchemas";
import { FINITE_CHECK_GUIDANCE, RESTRICTED_SHELL_SYNTAX } from "../../lib/toolExecutionContract";
import { compilerRepairDiagnostics } from "../../lib/runtime/compilerRepairScope";
import { userWriteDirectoryRejection } from "../../lib/runtime/userWriteDirectory";
import { deriveUnityCompilation, requiresCurrentUnityCompilation } from "../../lib/runtime/unityCompilation";
import type { TurnAggregateV1 } from "../../lib/runtime";
import { workspacePathsReferToSameFile } from "../../lib/workspacePaths";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { directOutcomeIds } from "../../lib/runtime/validationReceipt";
import { projectEditorPlayModeFilter } from "../../lib/unityValidation";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime/validationAttempt";
import { latestTurnTaskReceipt, taskChangeTargets } from "../../lib/runtime/turnTaskReceipt";
import { finiteValidationCommandRejection } from "./executionValidationCommand";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  RUNTIME_V2_CONTRACT_LIMITS,
  RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION,
  RUNTIME_V2_FILE_ASSERTION_MAX_ITEMS,
  RUNTIME_V2_FILE_ASSERTION_MAX_TEXT_CHARS,
  RUNTIME_V2_FILE_ASSERTION_OPERATORS,
  collectRuntimeV2ExecutionContractRawIssues,
  deriveRuntimeV2ExecutionContract,
  parseRuntimeV2ExecutionContractArguments,
  runtimeV2ExecutionContractMutationTargets,
  scheduledCommandsByKey,
  versionedSourceEvidenceBefore,
  type RuntimeV2ExecutionContract,
  type RuntimeV2ExecutionContractOperation,
} from "../../lib/runtime/executionContract";

const validationInvocationProperties = {
  criterion_ids: { type: "array", maxItems: 8, items: { type: "string" },
    description: "When outcome IDs are listed, link only those actually exercised by this validator." },
  cwd: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationCwdMaxChars, description: "Workspace-relative directory for a finite command, default ." },
  url: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationUrlMaxChars, description: "Local page URL for browser validation." },
  app_name: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationAppNameMaxChars, description: "Application name for explicitly requested desktop validation." },
  actions: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationActionsMaxChars, description: "Exact action DSL for the specified browser or desktop validator." },
  checks: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationChecksMaxChars, description: "Exact post-action assertion DSL for the specified validator." },
  expected_test_case_names: { type: "array", maxItems: RUNTIME_V2_CONTRACT_LIMITS.validationTestCaseNamesMaxItems, items: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationTestCaseNameMaxChars }, description: "Full names for the designated Unity PlayMode cases." },
  test_source_paths: { type: "array", maxItems: RUNTIME_V2_CONTRACT_LIMITS.validationTestSourcePathsMaxItems, items: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars }, description: "Workspace-relative C# sources implementing the Unity test cases." },
};
export {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
  RUNTIME_V2_CONTRACT_LIMITS,
  RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION,
  deriveRuntimeV2ExecutionContract,
  parseRuntimeV2ExecutionContractArguments,
  runtimeV2ExecutionContractMutationTargets,
  serializeRuntimeV2ExecutionContractReceipt,
  type RuntimeV2ExecutionContract,
  type RuntimeV2ExecutionContractOperation,
  type RuntimeV2ExecutionContractChange,
  type RuntimeV2ExecutionContractValidation,
} from "../../lib/runtime/executionContract";

export const RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
    description:
      `Record or revise the parent Execute implementation contract after reading exact source. This does not modify files. Supports up to ${RUNTIME_V2_CONTRACT_LIMITS.changesMaxItems} changes, ${RUNTIME_V2_CONTRACT_LIMITS.rootCausesMaxItems} root causes, ${RUNTIME_V2_CONTRACT_LIMITS.validationsMaxItems} validations plus one distinct behavioral check, and ${RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars} UTF-16 code units per command. Submissions exceeding any limit or containing an invalid target are rejected atomically.`,
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          maxLength: RUNTIME_V2_CONTRACT_LIMITS.summaryMaxChars,
          description:
            `Concise complete solution connecting every user-visible symptom to the proved cause and intended repair (max ${RUNTIME_V2_CONTRACT_LIMITS.summaryMaxChars} chars).`,
        },
        root_causes: {
          type: "array",
          minItems: 1,
          maxItems: RUNTIME_V2_CONTRACT_LIMITS.rootCausesMaxItems,
          items: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.rootCauseMaxChars },
          description:
            `Evidence-backed causal findings (1-${RUNTIME_V2_CONTRACT_LIMITS.rootCausesMaxItems} items, max ${RUNTIME_V2_CONTRACT_LIMITS.rootCauseMaxChars} chars each). Do not list guesses or restate symptoms.`,
        },
        changes: {
          type: "array",
          minItems: 1,
          maxItems: RUNTIME_V2_CONTRACT_LIMITS.changesMaxItems,
          description:
            `Up to ${RUNTIME_V2_CONTRACT_LIMITS.changesMaxItems} entries. Omitted files cannot be edited. List actual changes, not files merely used by checks. Modify, delete and preserve require versioned source evidence from this turn or carried over unchanged. Use create for new files.`,
          items: {
            type: "object",
            properties: {
              operation: {
                type: "string",
                enum: ["modify", "create", "delete", "preserve"],
                description: "Use preserve only for a versioned whole file explicitly reviewed to remain unchanged.",
              },
              targets: {
                type: "array",
                minItems: 1,
                maxItems: RUNTIME_V2_CONTRACT_LIMITS.changeTargetsMaxItems,
                items: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars },
                description:
                  `1-${RUNTIME_V2_CONTRACT_LIMITS.changeTargetsMaxItems} exact workspace-relative files (each max ${RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars} chars). One operation per file. Put API constraints in the modify description.`,
              },
              change: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.changeDescriptionMaxChars,
                description:
                  `Concrete symbol/API/behavior change and the unrelated behavior it must preserve (max ${RUNTIME_V2_CONTRACT_LIMITS.changeDescriptionMaxChars} chars).`,
              },
              expected_outcome: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars,
                description: `Expected outcome after this change (max ${RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars} chars).`,
              },
            },
            required: ["operation", "targets", "change", "expected_outcome"],
          },
        },
        validations: {
          type: "array",
          minItems: 1,
          maxItems: RUNTIME_V2_CONTRACT_LIMITS.validationsMaxItems,
          description:
            `1-${RUNTIME_V2_CONTRACT_LIMITS.validationsMaxItems} checks. Use assertion with file_assertions for static source checks, unity_playmode for Unity game interactions, browser for Web UI, or a finite test. MAIN automatically checks ordinary C# script edits with .NET Roslyn, without starting Unity. This static check is separate from Editor and PlayMode verification. Pair it with source assertions. Do not add guessed shell builds of generated project files. Use desktop only when explicitly requested.`,
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["finite_command", "browser", "desktop", "unity_playmode", "assertion"],
              },
              ...validationInvocationProperties,
              file_assertions: {
                type: "array",
                minItems: 1,
                maxItems: RUNTIME_V2_FILE_ASSERTION_MAX_ITEMS,
                description: "Static assertions only. No command or cwd. Check each implementation. All must pass.",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string", maxLength: RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars, description: "One exact workspace-relative file, with no glob or parent segments." },
                    operator: { type: "string", enum: [...RUNTIME_V2_FILE_ASSERTION_OPERATORS] },
                    text: { type: "string", maxLength: RUNTIME_V2_FILE_ASSERTION_MAX_TEXT_CHARS, description: "Nonempty exact case-sensitive text, required only for contains and not_contains." },
                  },
                  required: ["path", "operator"],
                },
              },
              command: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars,
                description:
                  `For unity_playmode use exactly unity test . --mode PlayMode --filter <suite> and include expected_test_case_names and test_source_paths. For finite_command use one bounded check (max ${RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars} UTF-16 code units). ${FINITE_CHECK_GUIDANCE}${RESTRICTED_SHELL_SYNTAX}`,
              },
              expected_outcome: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars,
                description: `Observable pass condition tied to the user objective (max ${RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars} chars).`,
              },
            },
            required: ["kind", "expected_outcome"],
          },
        },
        behavioral_validation: {
          description:
            "Runtime-required user-visible acceptance. This field becomes required in the advertised schema when the admitted objective has a behavioral or interaction acceptance floor.",
          anyOf: [{
            type: "object",
            properties: {
              kind: { type: "string", enum: ["finite_command", "unity_playmode"] },
              ...validationInvocationProperties,
              command: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars,
                description:
                  `One finite test or inline assertion (max ${RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars} UTF-16 code units). Build, lint, typecheck, source inspection, services, and watchers are not behavioral evidence.`,
              },
              expected_outcome: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars,
                description:
                  "The observable assertion tied to the user's reported behavior.",
              },
            },
            required: ["kind", "command", "expected_outcome"],
          }, {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["browser", "desktop"] },
              ...validationInvocationProperties,
              expected_outcome: {
                type: "string",
                maxLength: RUNTIME_V2_CONTRACT_LIMITS.expectedOutcomeMaxChars,
                description:
                  "The observable post-action result that proves the user's scenario.",
              },
            },
            required: ["kind", "expected_outcome"],
          }],
        },
        revision_reason: {
          type: "string",
          maxLength: RUNTIME_V2_CONTRACT_LIMITS.revisionReasonMaxChars,
          description:
            `Required when replacing an existing contract (max ${RUNTIME_V2_CONTRACT_LIMITS.revisionReasonMaxChars} chars): name the new source or failed validation evidence that changes the solution or scope.`,
        },
      },
      required: ["summary", "root_causes", "changes", "validations"],
    },
  },
};

export function validateRuntimeV2ExecutionContractSubmission(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly args: Readonly<Record<string, unknown>>;
}): { readonly allowed: true; readonly contract: ReturnType<typeof parseRuntimeV2ExecutionContractArguments> } |
  { readonly allowed: false; readonly reason: string } {
  if (!input.aggregate || input.aggregate.strategy !== "execute") {
    return {
      allowed: false,
      reason: "EXECUTION_CONTRACT_REJECTED: only a direct Execute Run may record this contract.",
    };
  }
  const existing = deriveRuntimeV2ExecutionContract(input.aggregate);
  const diagnostics = compilerRepairDiagnostics(input.aggregate, deriveUnityCompilation(input.aggregate));
  if ("repair_target" in input.args) {
    const repair = diagnostics.find(item => item.path === input.args.repair_target && item.ready);
    const reason = typeof input.args.revision_reason === "string" ? input.args.revision_reason.trim() : "";
    if (!existing || !repair || !reason || reason.length > RUNTIME_V2_CONTRACT_LIMITS.revisionReasonMaxChars ||
        Object.keys(input.args).some(key => key !== "repair_target" && key !== "revision_reason")) {
      return { allowed: false, reason: "EXECUTION_CONTRACT_REJECTED: a compiler repair needs exactly repair_target and revision_reason, an eligible current diagnostic and a new read_file covering that exact source version and line." };
    }
    // Append to the admitted contract directly. Re-parsing provider text here
    // could drop a previous behavioral validator or change an approved target.
    return { allowed: true, contract: {
      summary: existing.summary, rootCauses: existing.rootCauses, validations: existing.validations, revisionReason: reason,
      changes: [...existing.changes, { operation: "modify", targets: [repair.path], change: reason,
        expectedOutcome: `Resolve ${repair.code} and recompile the affected assembly.` }],
    } };
  }
  const rawIssues = collectRuntimeV2ExecutionContractRawIssues(input.args);
  const parsed = parseRuntimeV2ExecutionContractArguments(input.args);
  const issues: string[] = rawIssues.map((issue) => issue.message);
  const writes = parsed.changes.flatMap(change => change.operation === "preserve" ? [] : change.targets);
  const restriction = writes.length && userWriteDirectoryRejection(input.aggregate, writes);
  if (restriction) issues.push(restriction);
  if (rawIssues.length === 0) {
    if (!parsed.summary || parsed.rootCauses.length === 0) {
      issues.push(
        "provide a concise complete summary and at least one evidence-backed root cause.",
      );
    }
    if (parsed.changes.length === 0 || parsed.validations.length === 0) {
      issues.push(
        "provide at least one concrete change/preserve entry and one finite or observable validation.",
      );
    }
  }
  for (const validation of parsed.validations) {
    if (validation.kind === "desktop" && !input.aggregate.objective.desktopValidationRequested) {
      issues.push("Desktop validation requires an explicit request for real desktop verification. Use project-native or browser validation for application behavior.");
    }
    if (validation.kind === "desktop" && (!validation.appName || !validation.actions || !validation.checks)) {
      issues.push("Desktop validation requires app_name, actions, and causal checks.");
    }
    if (validation.kind === "browser" && (!validation.url || !validation.actions || !validation.checks)) {
      issues.push("Browser validation requires url, actions, and causal checks.");
    }
    const requirement = input.aggregate.objective?.completionRequirement;
    if (requirement?.kind === "workspace_change" && requirement.avoidUnityEditor &&
        (validation.kind === "unity_playmode" || requiresCurrentUnityCompilation({
          name: "run_command", id: "", arguments: { command: validation.command },
        }))) {
      issues.push("Unity Editor execution is excluded for this turn. Use file_assertions alongside the automatic .NET static verification.");
    }
    if (validation.kind === "unity_playmode") {
      const filter = projectEditorPlayModeFilter(validation.command || "");
      const cases = validation.expectedTestCaseNames || [];
      const paths = validation.testSourcePaths || [];
      if (!filter || (validation.cwd && validation.cwd !== ".") || !cases.length ||
          cases.some(name => !name.startsWith(`${filter}.`)) || !paths.length || paths.some(path => !/\.cs$/i.test(path))) {
        issues.push("Unity PlayMode requires the exact workspace-root test command, fully qualified test names under its suite, and workspace-relative C# test source paths.");
      }
    }
    if (validation.kind !== "finite_command") continue;
    if (normalizeValidationWorkspaceCwd(validation.cwd, input.aggregate.turn?.workspaceKey) === null) {
      issues.push("Finite validators must run in the workspace.");
    }
    const rejection = rawIssues.some((issue) => issue.field.startsWith("validations[") && issue.field.endsWith(".command"))
      ? null
      : finiteValidationCommandRejection(validation.command);
    if (!rejection) continue;
    issues.push(
      [
        "finite_command must be one bounded build, test, lint, typecheck, check, or failing inline assertion; services and observers are not acceptance checks.",
        rejection.message || "The command has no finite validation exit status.",
      ].join(" "),
    );
  }
  // A model can add outcome checks after inspecting the results of its
  // contract. Only parent-supplied floors constrain the contract up front.
  const objective = input.aggregate.objective;
  const outcomeIds = directOutcomeIds(objective);
  const acceptanceRequirements = objective?.acceptanceEvidenceRequirements?.filter((_, index) =>
    !outcomeIds.includes(objective.acceptanceCriterionIds?.[index] ?? "")) ?? [];
  const hasInteractionValidation = parsed.validations.some((validation) =>
    validation.kind === "browser" || validation.kind === "desktop" || validation.kind === "unity_playmode"
  );
  const hasBehavioralFiniteValidation = parsed.validations.some(
    (validation) => {
      if (validation.kind !== "finite_command" || !validation.command) {
        return false;
      }
      const analysis = analyzeValidationCommand(validation.command);
      const capability = analysis.spec?.kind === "finite_command"
        ? analysis.spec.capability
        : null;
      return capability === "test" || capability === "inline_assertion";
    },
  );
  if (
    parsed.validations.length > 0 &&
    acceptanceRequirements.includes("interaction") &&
    !hasInteractionValidation
  ) {
    issues.push(
      "the runtime-owned interaction acceptance floor requires a Unity, browser, or explicitly requested desktop validation with an observable post-action result; a static command cannot replace it.",
    );
  }
  if (
    parsed.validations.length > 0 &&
    (acceptanceRequirements.includes("behavioral") || acceptanceRequirements.includes("visual")) &&
    !hasInteractionValidation &&
    !hasBehavioralFiniteValidation
  ) {
    issues.push(
      "the runtime-owned behavioral acceptance floor requires a real test/inline assertion or browser/desktop validation; build, lint, and source inspection alone cannot prove the user-visible behavior.",
    );
  }
  for (const { path, ready } of diagnostics) {
    if (parsed.changes.some(change => change.operation !== "preserve" &&
        change.targets.some(target => workspacePathsReferToSameFile(target, path)) && (!ready || change.operation !== "modify"))) {
      issues.push(`The compiler location ${JSON.stringify(path)} requires an in-scope modification and a fresh read_file covering the diagnostic.`);
    }
  }
  if (existing && !parsed.revisionReason) {
    issues.push(
      "a revision_reason naming the new evidence is required when replacing the current contract.",
    );
  }
  if (existing) {
    const commands = scheduledCommandsByKey(input.aggregate);
    const hasRevisionBasis = input.aggregate.events.some((event) =>
      event.sequence > existing.recordedAtSequence &&
      (
        (
          event.type === "tool.completed" &&
          (
            (
              event.status !== "succeeded" &&
              commands.get(event.idempotencyKey)?.payload.toolName !==
                RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME
            ) ||
            event.evidence.some((evidence) =>
              evidence.kind === "source" && !!evidence.version
            )
          )
        ) ||
        (isRuntimeV2ValidationAttempt(event) && !event.passed) ||
        (
          event.type === "subagent.completed" &&
          event.evidence.length > 0
        )
      )
    );
    if (!hasRevisionBasis) {
      issues.push(
        "the active contract cannot be churned without newer source, child, rejected-action, or failed-validation evidence.",
      );
    }
  }
  const sourceEvidence = versionedSourceEvidenceBefore(input.aggregate);
  const unreadTargets = parsed.changes
    .filter((change) => change.operation !== "create")
    .flatMap((change) => change.targets)
    .filter((target) => !sourceEvidence.some((evidence) =>
      workspacePathsReferToSameFile(evidence.target, target)
    ));
  if (unreadTargets.length > 0) {
    issues.push(
      [
        "every modify/delete/preserve target must have versioned source evidence before planning.",
        `Unread targets: ${[...new Set(unreadTargets)].join(", ")}.`,
      ].join(" "),
    );
  }
  const operationByTarget = new Map<string, RuntimeV2ExecutionContractOperation>();
  for (const change of parsed.changes) {
    for (const target of change.targets) {
      const prior = [...operationByTarget.entries()].find(([candidate]) =>
        workspacePathsReferToSameFile(candidate, target)
      );
      if (prior && prior[1] !== change.operation) {
        issues.push(
          `${target} has conflicting ${prior[1]} and ${change.operation} operations.` +
            ([prior[1], change.operation].includes("preserve")
              ? " Preserve leaves the entire file unchanged. Describe any behavior to keep in the change itself."
              : ""),
        );
      }
      operationByTarget.set(target, change.operation);
    }
  }
  if (issues.length > 0) {
    return {
      allowed: false,
      reason: issues.length === 1
        ? `EXECUTION_CONTRACT_REJECTED: ${issues[0]}`
        : `EXECUTION_CONTRACT_REJECTED (${issues.length} issues): ${issues.map((issue, index) => `[${index + 1}] ${issue}`).join(" | ")}`,
    };
  }
  return { allowed: true, contract: parsed };
}

/** Called after the scheduled contract passed admission. The ledger stores the
 * full accepted scope; the provider only needs confirmation of that revision. */
export function recordAdmittedRuntimeV2Contract(aggregate: TurnAggregateV1 | null, args: Record<string, unknown>) {
  const revision = (deriveRuntimeV2ExecutionContract(aggregate)?.revision ?? 0) + 1;
  const repair = "repair_target" in args ? validateRuntimeV2ExecutionContractSubmission({ aggregate, args }) : undefined;
  if (repair && !repair.allowed) throw new Error(repair.reason);
  const contract = repair?.contract ?? parseRuntimeV2ExecutionContractArguments(args);
  const contractMutationTargets = contract.changes.flatMap((change) =>
    change.operation === "preserve" ? [] : change.targets,
  );
  const latestTasks = latestTurnTaskReceipt(aggregate);
  const checklistSyncNeeded = latestTasks
    ? latestTasks.tasks.flatMap((task) => {
        if (task.status === "skipped") return [];
        const targets = taskChangeTargets(task);
        if (!targets?.length) return [];
        const dropped = targets.filter(
          (target) => !contractMutationTargets.some((allowed) => workspacePathsReferToSameFile(allowed, target)),
        );
        return dropped.length ? [`${task.id}: ${dropped.join(", ")}`] : [];
      })
    : [];
  const baseNext = repair
    ? "Modify only the diagnosed location using the current source. MAIN will recompile and recheck the existing validations."
    : "Advance a listed change or validation. Revise the contract if evidence changes its scope.";
  const syncNote = checklistSyncNeeded.length
    ? ` Your update_tasks checklist still lists change target(s) outside this execution contract (${checklistSyncNeeded.join("; ")}). Call update_tasks to remove unchanged targets or align targets with this contract.`
    : "";
  return {
    receipt: { schemaVersion: RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION, revision, contract },
    modelContent: JSON.stringify({
      status: "execution_contract_recorded", revision,
      changeCount: contract.changes.length, validationCount: contract.validations.length,
      effect: "no_workspace_change",
      ...(checklistSyncNeeded.length ? { checklistSyncNeeded } : {}),
      next: `${baseNext}${syncNote}`,
    }),
  };
}

export function runtimeV2ExecutionContractAllowsTargets(input: {
  readonly contract: RuntimeV2ExecutionContract | null;
  readonly targets: readonly string[];
}): boolean {
  if (!input.contract) return true;
  const allowed = runtimeV2ExecutionContractMutationTargets(input.contract);
  return input.targets.length > 0 && input.targets.every((target) =>
    allowed.some((candidate) => workspacePathsReferToSameFile(candidate, target))
  );
}

export function runtimeV2ExecutionContractAnchor(
  contract: RuntimeV2ExecutionContract | null,
): string {
  if (!contract) return "";
  return `[execution_contract_v1] ${JSON.stringify({
    revision: contract.revision,
    summary: contract.summary,
    rootCauses: contract.rootCauses,
    changes: contract.changes,
    validations: contract.validations,
    sourceEvidenceIds: contract.sourceEvidenceIds,
  })}`;
}
