import type { AgentMessage } from "../../lib/agentMessages";
import { estimateTokens } from "../../lib/contextTrim";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import {
  areRuntimeV2SubagentWriteScopesDisjoint,
  formatRuntimeV2TurnTasksAnchor,
  optionalImplementationTargets,
  runtimeV2DirectExecuteContractCoverage,
  type RuntimeV2Command,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { sourceValidationHints } from "../../lib/projectValidationOptions";
import { runtimeV2DirectExecuteMutationTargets } from "../../lib/runtime-v2/validationReceipt";
import { unresolvedDirectChecks } from "../../lib/runtime-v2/validationRetry";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import { runtimeV2DeclaredUnityPlayModeInstruction } from "../../lib/runtime-v2/unityPlayMode";
import { UNITY_GAME_VIEW_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  authorizationFor,
  filterRuntimeV2CapabilityRestrictedTools,
  runtimeV2ProviderToolDefinitionsForPrompt,
} from "./executionAuthorizationContext";
import {
  extractProtectedNextRequestAnchors,
  type RuntimeV2NextRequestReadBudgetContext,
} from "./executionBatchReadBudget";
import type { deriveRuntimeV2ExecutionContract } from "./executionContract";
import type { RuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import {
  compactTextEnvelopeCatalog,
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import {
  containsProviderTextEnvelopePrompt,
  type projectFiniteValidationCommands,
  type recordApprovedPlanContext,
} from "./executionProviderContext";
import type { deriveRuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { providerModeInstruction } from "./executionProviderInstruction";
import { runtimeV2ExecutionQuestionInstruction } from "./executionProviderRequestContext";
import { runtimeV2CurrentToolSurfaceInstruction } from "./executionProviderRequestPolicy";
import { selectRuntimeV2ProviderToolDefinitions } from "./executionProviderTools";
import type {
  RuntimeV2MaterializedSourceCoverage,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";
import type { runtimeV2GameViewRequestContext } from "./executionUnityGameView";
import type { RuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";

export interface RuntimeV2DecisionInstructionInput {
  readonly command: RuntimeV2Command;
  readonly aggregate: TurnAggregateV1 | null;
  readonly tools: readonly ToolDefinition[];
  readonly coverage: readonly RuntimeV2MaterializedSourceCoverage[];
  readonly sourceOnlyFrontier: boolean;
  readonly actionWindow: RuntimeV2ProviderActionWindow | null;
  readonly preferredValidation: string;
  readonly approvedPlan: ReturnType<typeof recordApprovedPlanContext>;
  readonly editorInstruction: string;
  readonly editorDiagnosticRepair: boolean;
  readonly projectValidationReceipt: string;
  readonly executionContract: ReturnType<typeof deriveRuntimeV2ExecutionContract>;
  readonly executionContractAdvance: RuntimeV2ExecutionContractAdvance;
  readonly validationCorrection: RuntimeV2ValidationCorrectionWindow;
  readonly projectValidationCommands: ReturnType<typeof projectFiniteValidationCommands>;
  readonly structuredActionRequired: boolean;
  readonly phaseLanguage: "zh" | "en";
  readonly gameViewInstruction: (hasGameViewTool: boolean) => string;
}

export type RuntimeV2DecisionInstructionBase = Omit<
  RuntimeV2DecisionInstructionInput,
  "command" | "tools" | "coverage" | "sourceOnlyFrontier" | "actionWindow" | "structuredActionRequired"
>;

/** Illustrate one possible split using live, single-file assignments. The
 * parent still chooses whether they are independent and submits the call. */
export function implementationSuggestion(state: TurnAggregateV1, coverage: readonly RuntimeV2MaterializedSourceCoverage[]): string {
  const items = optionalImplementationTargets(state).filter(item => item.assignment && !/[,\r\n]/.test(item.target));
  const child = items.find(item => item.operation === "create" || coverage.some(source =>
    source.target === item.target && source.version && (item.operation !== "delete" || source.complete)));
  if (!child?.assignment) return "";
  const parent = items.find(item => areRuntimeV2SubagentWriteScopesDisjoint([child.target], [item.target]));
  if (!parent?.assignment) return "";
  const proposal = JSON.stringify({
    task_kind: "implement", access_mode: "write", required_paths: child.target,
    parent_work: `${parent.assignment.change} in ${parent.target}`, implementation_operation: child.operation,
    objective: child.assignment.change, success_criteria: child.assignment.expectedOutcome,
    implementation_plan: child.assignment.change, name: child.target.split("/").pop(), role: "developer",
  });
  if (proposal.length > 1600) return "";
  return `One possible split, only if the tasks are independent. Keep ${parent.target} with the parent. If you choose it, call spawn_subagent once with all fields including implementation_operation and success_criteria from this proposal, refining the implementation_plan as needed. Do not delegate parent_work. ${proposal}`;
}

/** Keep attribution visible after intervening source reads, including on
 * tool-free conclusions. Only committed deliveries can enable this hint. */
function childCitationInstruction({ aggregate, command, phaseLanguage }: RuntimeV2DecisionInstructionInput): string {
  const prefixes = (aggregate?.events || []).flatMap(event =>
    event.type === "subagent.handoff_delivered" && event.citationPrefix &&
    event.run.runId === command.run.runId ? [event.citationPrefix] : []
  );
  if (!prefixes.length) return "";
  return phaseLanguage === "zh"
    ? `\n【最终答复格式 · 子任务引用】本轮报告前缀为 ${prefixes.join("、")}。自主判断哪些发现值得采纳。每条采用的结论末尾必须照抄该发现的方括号短编号，格式为 [前缀.F数字]，即使你随后亲自复核过也要保留短编号。文件和行号不能代替编号。合并多项时逐个写出完整编号，不缩写、不写范围。未采用的发现不要引用。独立得出的结论无需编号。`
    : `\n[Final answer · Child citations] Delivered report prefixes are ${prefixes.join(", ")}. Decide which findings to use. End each adopted claim with its exact bracketed [prefix.Fnumber] from the report, even when independently verified. File locations alone are insufficient. Repeat each full label for combined findings. Omit ranges, unused findings and labels for your own independent conclusions.`;
}

/** Build the per-decision frontier system instruction for current or projected tool surfaces. */
export function buildRuntimeV2DecisionInstruction(
  input: RuntimeV2DecisionInstructionInput,
): AgentMessage {
  const { aggregate, coverage, executionContract, executionContractAdvance, validationCorrection } = input;
  const requestMode = String(input.command.payload.mode || "").trim();
  const toolNames = new Set(input.tools.map((tool) => tool.function.name));
  const direct = aggregate?.strategy === "execute" && !aggregate.workPlan && !executionContract &&
    (requestMode === "execute" || requestMode === "validate") && toolNames.has("run_command");
  const retry = direct ? unresolvedDirectChecks(aggregate) : [];
  const hints = direct && !input.projectValidationCommands.length && !deriveUnityCompilation(aggregate)
    ? sourceValidationHints(runtimeV2DirectExecuteMutationTargets(aggregate)) : [];
  const manifests = [...new Set(input.projectValidationCommands.map(item => item.manifestPath))];
  const hasMutationTool =
    toolNames.has("replace_in_file") ||
    toolNames.has("apply_patch") ||
    toolNames.has("write_file");
  return {
    role: "system" as const,
    runtimeSystemOrigin: "main_runtime_v2" as const,
    content: [
      input.approvedPlan?.frontierInstruction || "",
      input.editorInstruction,
      requestMode === "validate" ? runtimeV2DeclaredUnityPlayModeInstruction(aggregate) : "",
      input.projectValidationReceipt,
      runtimeV2ExecutionQuestionInstruction(toolNames),
      aggregate?.strategy === "execute" && executionContract
        ? `Execution contract coverage (current mutation boundary): ${JSON.stringify(runtimeV2DirectExecuteContractCoverage(aggregate))}. Complete the missing targets and declared checks before a success report.`
        : "",
      providerModeInstruction(input.command, input.preferredValidation, {
        hasReadFile: toolNames.has("read_file"),
        hasProjectSkeleton: toolNames.has("get_project_skeleton"),
        editorDiagnosticRepair: input.editorDiagnosticRepair,
        hasMutation: hasMutationTool,
        hasCreateFile: toolNames.has("write_file"),
        hasSpawnSubagent: toolNames.has("spawn_subagent"),
        hasWaitSubagents: toolNames.has("wait_subagents"),
        hasMaterializedSourceEvidence: coverage.length > 0,
        sourceOnlyFrontier: input.sourceOnlyFrontier && coverage.length > 0,
        materializedSourceCoverage: [...coverage],
        actionWindow: input.actionWindow,
        executionContract: validationCorrection.active ? null : executionContract,
        executionContractAdvanceRequired: executionContractAdvance.required,
        executionContractCommittedTargets: executionContractAdvance.committedTargets,
        executionContractPendingTargets: executionContractAdvance.pendingTargets,
        executionContractSourceReviewAvailable: executionContractAdvance.sourceReviewAvailable,
        executionContractSourceReviewTargets: executionContractAdvance.sourceReviewTargets,
        validationCorrectionActive: validationCorrection.active,
        validationDependencyMissing: validationCorrection.validationDependencyMissing,
        diagnosticSourceHints: validationCorrection.diagnosticSourceHints,
        validationCommandUnavailable: validationCorrection.validationCommandUnavailable,
        failedValidationCommand: validationCorrection.failedValidationCommand,
        replacementValidationExhausted:
          validationCorrection.validationCommandUnavailable &&
          validationCorrection.repeatedFailedValidations >= 1,
        consecutiveFailedValidations: validationCorrection.consecutiveFailedValidations,
        turnTasksAnchor: formatRuntimeV2TurnTasksAnchor(aggregate),
        unityProjectFragment:
          deriveUnityCompilation(aggregate)?.receipt?.result.status === "project_fragment" &&
          input.projectValidationCommands.length === 0,
        responseLanguage: input.phaseLanguage,
      }),
      input.projectValidationCommands.length
        ? `Project validation commands from ${manifests.join(", ")}: ${input.projectValidationCommands.map((option) => JSON.stringify(option.command)).join(", ")}. Call run_command with a command that covers the outstanding check, then continue from its result.`
        : "",
      retry.length ? `Outstanding failed checks: ${JSON.stringify(retry.map(({ command, cwd }) => ({ command, cwd })))}. Fix the cause and verify each of these again on the final sources. Another passing check cannot replace them.` : "",
      hints.length ? `Select finite checks for all changed languages. Prefer existing project commands. These are suggestions only: ${JSON.stringify(hints)}. Syntax checks cannot establish behavior. Correct actual failures and rerun affected checks.` : "",
      runtimeV2CurrentToolSurfaceInstruction(
        input.tools,
        input.structuredActionRequired,
      ),
      aggregate && input.command.payload.modelImplementationAllowed === true && toolNames.has("spawn_subagent")
        ? implementationSuggestion(aggregate, coverage) : "",
      input.gameViewInstruction(toolNames.has(UNITY_GAME_VIEW_TOOL)),
    ].join(" ") + childCitationInstruction(input),
  };
}

function resolveWorstCaseNextToolDefinitions(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly currentTools: readonly ToolDefinition[];
  readonly objectiveText: string;
  readonly readOnly: boolean;
  readonly preferredValidation: string;
}): ToolDefinition[] {
  if (input.readOnly || !input.ports.live?.authorization) {
    return [...input.currentTools];
  }
  const authorization = authorizationFor(input.ports);
  const available = filterRuntimeV2CapabilityRestrictedTools(
    input.ports,
    runtimeV2ProviderToolDefinitionsForPrompt(
      authorization,
      input.objectiveText,
      input.ports.context.runSessionKey,
    ),
  );
  const collaborationAllowed = input.command.payload.collaborationAllowed !== false;
  const baseCommand: RuntimeV2Command = {
    ...input.command,
    payload: {
      ...input.command.payload,
      mode: "execute",
      collaborationAllowed,
      ...(collaborationAllowed ? {
        remainingSubagentCapacity: Math.max(
          1,
          Number(input.command.payload.remainingSubagentCapacity) || 1,
        ),
        delegationHints: Array.isArray(input.command.payload.delegationHints) &&
            input.command.payload.delegationHints.length > 0
          ? input.command.payload.delegationHints
          : [{ id: "budget-probe" }],
        activeSubagents: [{ id: "budget-probe" }],
      } : {}),
    },
  };
  const executeTools = selectRuntimeV2ProviderToolDefinitions({
    ports: input.ports,
    command: baseCommand,
    available,
    capabilityRegistry: authorization.capabilityRegistry,
    actionWindow: null,
  });
  const validateTools = selectRuntimeV2ProviderToolDefinitions({
    ports: input.ports,
    command: {
      ...baseCommand,
      payload: { ...baseCommand.payload, mode: "validate" },
    },
    available,
    capabilityRegistry: authorization.capabilityRegistry,
    actionWindow: "validation_handoff",
    correctiveValidationCommand: input.preferredValidation,
  });
  const candidates = [input.currentTools, executeTools, validateTools];
  return candidates.reduce<ToolDefinition[]>(
    (widest, candidate) =>
      JSON.stringify(candidate).length > JSON.stringify(widest).length
        ? [...candidate]
        : widest,
    [...input.currentTools],
  );
}

/** Snapshot next-request fixed token bounds using worst-case post-read tool schemas and phase instructions. */
export function buildRuntimeV2NextRequestReadBudget(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly live: RuntimeV2LiveExecutionState;
  readonly command: RuntimeV2Command;
  readonly aggregate: TurnAggregateV1 | null;
  readonly providerTools: readonly ToolDefinition[];
  readonly canonicalDecisionConversation: readonly AgentMessage[];
  readonly providerEffectFacts: ReturnType<typeof deriveRuntimeV2ProviderEffectFacts>;
  readonly pruneStaleExamplesForAlternativeRecovery: boolean;
  readonly readOnly: boolean;
  readonly preferredValidation: string;
  readonly budget?: RuntimeContextBudget | null;
  readonly inputBudget: number | null;
  readonly maxOutputTokens: number;
  readonly needsConcludePrompt: boolean;
  readonly toolSchemaTokens: number;
  readonly textEnvelope: boolean;
  readonly concludeInstructions: readonly AgentMessage[];
  readonly gameView: ReturnType<typeof runtimeV2GameViewRequestContext>;
  readonly projectHistory: (messages: AgentMessage[]) => AgentMessage[];
  readonly measureMessages: (messages: AgentMessage[]) => number;
  readonly decisionBase: RuntimeV2DecisionInstructionBase;
  readonly decisionInstructionFor: (coverage: readonly RuntimeV2MaterializedSourceCoverage[]) => AgentMessage;
}): RuntimeV2NextRequestReadBudgetContext | undefined {
  const { budget } = input;
  const nextRequestInputBudget = budget
    ? input.readOnly
      ? Math.min(
          input.inputBudget ?? Infinity,
          Math.max(0, budget.contextLimit - input.maxOutputTokens - (input.needsConcludePrompt ? 40 : 0)),
        )
      : input.inputBudget
    : null;
  if (!budget || nextRequestInputBudget === null) return undefined;

  const worstCaseNextTools = resolveWorstCaseNextToolDefinitions({
    ports: input.ports,
    command: input.command,
    currentTools: input.providerTools,
    objectiveText: input.aggregate?.objective?.text || "",
    readOnly: input.readOnly,
    preferredValidation: input.preferredValidation,
  });
  const protectedAnchorMessages = extractProtectedNextRequestAnchors({
    canonicalDecisionConversation: input.canonicalDecisionConversation,
    effects: input.providerEffectFacts,
    pruneStaleExamplesForAlternativeRecovery: input.pruneStaleExamplesForAlternativeRecovery,
    readOnly: input.readOnly,
  });

  return {
    inputBudget: nextRequestInputBudget,
    staticReadWindowChars: budget.readWindowChars,
    measureMessages: input.measureMessages,
    protectedAnchorMessages,
    measureNextFixedTokens: (acceptedReadTargets) => {
      const syntheticTargets = [
        ...new Set(acceptedReadTargets.map((target) => target.trim()).filter(Boolean)),
      ];
      const baseCoverage = input.live.latestProviderRequestSourceCoverage;
      const coveredTargets = new Set(baseCoverage.map((item) => item.target));
      const syntheticCoverage = [
        ...baseCoverage,
        ...syntheticTargets
          .filter((target) => !coveredTargets.has(target))
          .map((target) => ({
            target,
            version: `sha256-${"0".repeat(64)}`,
            totalLines: 9_999,
            windows: [{ startLine: 1, endLine: 9_999, content: "" }],
            complete: true,
          })),
      ];
      const nextDecisionCandidates = [
        input.decisionInstructionFor(baseCoverage),
        input.decisionInstructionFor(syntheticCoverage),
        input.decisionInstructionFor([]),
      ];
      if (!input.readOnly) {
        const buildWorstCaseDecision = (
          modeOverride: "execute" | "validate",
          sourceOnly: boolean,
        ) =>
          buildRuntimeV2DecisionInstruction({
            ...input.decisionBase,
            command: {
              ...input.command,
              payload: { ...input.command.payload, mode: modeOverride },
            },
            tools: worstCaseNextTools,
            coverage: syntheticCoverage,
            sourceOnlyFrontier: sourceOnly && syntheticCoverage.length > 0,
            actionWindow: null,
            structuredActionRequired: true,
          });
        nextDecisionCandidates.push(
          buildWorstCaseDecision("execute", true),
          buildWorstCaseDecision("validate", false),
        );
      }
      const nextProtocolInstructions = input.textEnvelope
        ? [
            {
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: containsProviderTextEnvelopePrompt(
                input.ports.context.phaseLanguage,
                true,
              ),
            },
            {
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: compactTextEnvelopeCatalog(worstCaseNextTools),
            },
            ...input.concludeInstructions,
          ]
        : input.concludeInstructions;
      const prefix: AgentMessage[] = [{ role: "user", content: "" }];
      const prefixTokens = input.measureMessages(prefix);
      const worstToolTokens = input.textEnvelope
        ? 0
        : Math.max(input.toolSchemaTokens, estimateTokens(JSON.stringify(worstCaseNextTools)));
      const worstInstructionTokens = Math.max(
        ...nextDecisionCandidates.map((decisionMessage) =>
          input.measureMessages([
            ...prefix,
            ...input.projectHistory([decisionMessage, ...nextProtocolInstructions]),
            ...input.gameView.messages,
          ]) - prefixTokens
        ),
      );
      return worstToolTokens + worstInstructionTokens;
    },
  };
}
