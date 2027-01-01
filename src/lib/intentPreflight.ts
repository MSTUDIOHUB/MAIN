import { ASSIGNED_TASK_FORMAT, ASSIGNED_TASK_INSTRUCTIONS, INTENT_DECISION_FORMAT, INTENT_DECISION_INSTRUCTIONS, projectRepairedDecision } from "./intentDecisionSchema";
import { MAIN_OPERATION_INTENTS, parseMainOperations } from "./mainOperations";
import { normalizeCloudProtocol, normalizeLocalToolProtocol, resolveEffectiveCloudApiFormat } from "./cloudProtocol";
import { supportsOpenAiReasoningControl } from "./openAiChatReplay";
import { resolveJsonObjectOutputOptions, streamChatCompletion, type StreamResult, type StreamSettings, type StreamedToolCall } from "./streaming";
import {
  excerptInvestigationFindings,
  getIntentPolicy,
  isStandaloneChatArtifact,
  looksLikeExplicitWorkspaceMutationRequest,
  SEMANTIC_ANSWER_FORMATS,
  SEMANTIC_WORK_TYPES,
  type IntentPreflightResult,
  type PlanContinuationCandidate,
  type PlanContinuationDecision,
  type ResolvedUserIntent,
  type SemanticTaskIntent,
  semanticOperationKind,
} from "./runIntent";
import type { MainModeKey } from "./mainModes";
import type { AppConfig } from "./appTypes";
import { buildRuntimeLanguageDirective } from "./languageContract";
import { normalizeConversationDisplayTitle } from "./workflowModels";
import { shouldUseRustProxyForLocalProvider } from "./localProviderRouting";
import { TURN_CAPABILITIES, type SemanticCapability } from "./turnCapabilities";
import { PREPARED_WORKSPACE_READ_TOOLS } from "./runtime/workspaceReadPolicy";
import { normalizeWorkspaceImageRelativePath } from "./commandVisualPaths";
import { normalizeTurnClarification } from "./turnClarification";
import { decodeSkillDraft } from "./skillMentions";
import { hasVisualizePrefix } from "./visualizeCommand";
import { classifyProviderRequestFailure } from "./providerRequestFailure";
import type { ProviderUsageOwner } from "./providerTokenUsage";

type PreflightConfig = Pick<AppConfig, "activeProfile" | "local" | "cloud" | "cloudExperimentalLoginEnabled">;
type DiagnosticField = "mainOperations" | "result" | "semantic" | "semantic.objective" | "semantic.workType" | "semantic.answerFormat" |
  "semantic.requiredCapabilities" | "semantic.forbiddenCapabilities" | "semantic.approvalRequiredCapabilities" | "planContinuation" | "confidence" | "needsUserChoice" | "question" |
  "settings.baseUrl" | "settings.model";
const DIAGNOSTIC_FINISH_REASONS = ["stop", "length", "tool_calls", "function_call", "content_filter"] as const;

export interface IntentPreflightDiagnostic {
  readonly code: "unavailable" | "cancelled" | "network_error" | "transport_error" | "stream_error" | "incomplete_output" |
    "client_output_limited" | "protocol_violation" | "unexpected_tool_calls" | "invalid_json" | "invalid_result";
  readonly field?: DiagnosticField;
  readonly finishReason?: typeof DIAGNOSTIC_FINISH_REASONS[number] | "unknown" | null;
  readonly contentChars?: number;
}

export function deriveIntentStreamSettings(config: PreflightConfig): StreamSettings {
  if (config.activeProfile === "local") {
    return {
      baseUrl: config.local.endpoint,
      apiKey: config.local.apiKey || "not-needed",
      model: config.local.model,
      sendSamplingParameters: true,
      temperature: 0.1,
      contextLimit: config.local.contextLimit,
      provider: config.local.provider,
      toolProtocol: normalizeLocalToolProtocol(config.local.toolProtocol, config.local.provider),
      reasoningRequest: "off",
      // LM Studio / OMLX 的本地请求也走 Tauri 后端，避免 WebView 的
      // “Load Failed” 网络错误；Ollama /v1 也走后端代理。
      useRustProxy: shouldUseRustProxyForLocalProvider(config.local.provider, config.local.endpoint),
    };
  }
  const cloudAuthMode = config.cloudExperimentalLoginEnabled === true ? config.cloud.auth?.mode ?? "api_key" : "api_key";
  const settings: StreamSettings = {
    baseUrl: config.cloud.endpoint || "https://api.openai.com/v1",
    apiKey: config.cloud.apiKey,
    model: config.cloud.model,
    apiProtocol: normalizeCloudProtocol(config.cloud.protocol || "openai"),
    apiFormat: resolveEffectiveCloudApiFormat({
      protocol: config.cloud.protocol || "openai",
      apiFormat: config.cloud.apiFormat || "chat_completions",
      authMode: cloudAuthMode,
    }),
    authMode: cloudAuthMode,
    tokenRef: config.cloudExperimentalLoginEnabled === true ? config.cloud.auth?.tokenRef : undefined,
    customHeaders: config.cloud.customHeaders || "",
    disableResponseStorage: config.cloud.disableResponseStorage ?? true,
    reasoningEffort: "none",
    toolProtocol: config.cloud.toolProtocol,
    contextLimit: undefined,
    provider: config.cloud.provider,
    useRustProxy: true,
  };
  return supportsOpenAiReasoningControl(settings)
    ? { ...settings, reasoningRequest: "off" }
    : settings;
}

function normalizeCapabilities(value: unknown): SemanticCapability[] | null {
  if (!Array.isArray(value) || value.some((entry) =>
    typeof entry !== "string" || !(TURN_CAPABILITIES as readonly string[]).includes(entry)
  )) return null;
  return [...new Set(value)] as SemanticCapability[];
}

function normalizeSemanticIntent(raw: unknown, onInvalid?: (field: DiagnosticField) => void): SemanticTaskIntent | null {
  const invalid = (field: DiagnosticField) => { onInvalid?.(field); return null; };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("semantic");
  const value = raw as Record<string, unknown>;
  if (typeof value.objective !== "string" || !value.objective.trim()) return invalid("semantic.objective");
  if (!SEMANTIC_WORK_TYPES.includes(value.workType as SemanticTaskIntent["workType"])) return invalid("semantic.workType");
  if (!SEMANTIC_ANSWER_FORMATS.includes(value.answerFormat as SemanticTaskIntent["answerFormat"])) return invalid("semantic.answerFormat");
  const requiredCapabilities = normalizeCapabilities(value.requiredCapabilities);
  const forbiddenCapabilities = normalizeCapabilities(value.forbiddenCapabilities);
  const approvalRequiredCapabilities = normalizeCapabilities(value.approvalRequiredCapabilities);
  if (!requiredCapabilities) return invalid("semantic.requiredCapabilities");
  if (!forbiddenCapabilities) return invalid("semantic.forbiddenCapabilities");
  if (!approvalRequiredCapabilities) return invalid("semantic.approvalRequiredCapabilities");
  return {
    objective: value.objective.trim(),
    workType: value.workType as SemanticTaskIntent["workType"],
    answerFormat: value.answerFormat as SemanticTaskIntent["answerFormat"],
    requiredCapabilities,
    forbiddenCapabilities,
    approvalRequiredCapabilities,
  };
}

function normalizePlanContinuation(raw: unknown, candidates: readonly PlanContinuationCandidate[],
  canOmit: boolean): PlanContinuationDecision | undefined | null {
  if (raw === undefined && (!candidates.length || canOmit)) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === "new") return undefined;
  const ids = new Set(candidates.map(candidate => candidate.id));
  if (value.kind === "ambiguous") {
    if (!Array.isArray(value.candidateIds) || value.candidateIds.length < 2 ||
      new Set(value.candidateIds).size !== value.candidateIds.length ||
      !value.candidateIds.every(id => typeof id === "string" && ids.has(id))) return null;
    return { kind: "ambiguous", candidateIds: [...value.candidateIds] };
  }
  if ((value.kind === "continue" || value.kind === "revise" || value.kind === "discuss") &&
    typeof value.candidateId === "string" && ids.has(value.candidateId)) {
    return { kind: value.kind, candidateId: value.candidateId };
  }
  return null;
}

export function normalizePreflightResult(
  raw: unknown,
  language: "zh" | "en",
  explicitIntent?: ResolvedUserIntent,
  onInvalid?: (field: DiagnosticField) => void,
  rawInput = "",
  planContinuationCandidates: readonly PlanContinuationCandidate[] = [],
  previousInvestigationTurnId?: string,
  priorLimits?: Pick<SemanticTaskIntent, "forbiddenCapabilities" | "approvalRequiredCapabilities">,
  previousFindings?: string,
): IntentPreflightResult | null {
  const invalid = (field: DiagnosticField) => { onInvalid?.(field); return null; };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("result");
  const candidate = raw as Record<string, unknown>;
  const semantic = normalizeSemanticIntent(candidate.semantic, onInvalid);
  if (!semantic) return null;
  // A second decision can refine the requested effect, never erase limits
  // already identified in this submission. Resolve conflicts below as usual.
  if (priorLimits) {
    for (const key of ["forbiddenCapabilities", "approvalRequiredCapabilities"] as const) {
      semantic[key] = [...new Set([...priorLimits[key], ...semantic[key]])];
    }
  }
  // Ground excerpts, paths and clarification evidence in the same prose the model saw.
  const { text: currentInput } = decodeSkillDraft(rawInput);
  if (hasVisualizePrefix(currentInput)) {
    // A plain prepared answer would skip the visualization instructions. Some
    // providers also call composing a widget "implement". In this format only
    // a separately requested effect can make that label imply a project edit.
    semantic.answerFormat = "canvas";
    const required = semantic.requiredCapabilities;
    if (semantic.workType === "implement" && semanticOperationKind(undefined, required) === "none") {
      semantic.workType = required.includes("workspace_read") ? "investigate" : "answer";
    }
  }
  const declared = candidate.mainOperations ?? (candidate.semantic as Record<string, unknown>).mainOperations;
  if (declared != null) {
    const goals = parseMainOperations(declared, currentInput);
    if (!goals || (goals.length && semantic.workType !== "operate")) return invalid("mainOperations");
    if (goals.length) {
      semantic.mainOperations = goals;
      if (!semantic.requiredCapabilities.includes("external_interaction")) {
        semantic.requiredCapabilities = [...semantic.requiredCapabilities, "external_interaction"];
      }
    }
  }
  const planExcerpt = typeof candidate.planRequestExcerpt === "string" && candidate.planRequestExcerpt.trim();
  const explicitPlanRequest = !!planExcerpt && currentInput.includes(planExcerpt);
  const required = semantic.requiredCapabilities;
  const attachment = isStandaloneChatArtifact(semantic);
  const operation = attachment ? "none" : semantic.mainOperations?.length ? "mcp" : semanticOperationKind(semantic.workType, required);
  const operationRequired = attachment || operation !== "none";
  const inferredIntent = semantic.workType === "plan"
    ? explicitPlanRequest ? "plan" : required.includes("workspace_read") ? "analyze" : "respond"
    : operationRequired ? "execute"
    : semantic.workType === "investigate" || required.includes("workspace_read") ? "analyze" : "respond";
  // An omitted field may keep a read-only route or a user-selected Plan
  // ceiling. Autonomous planning and effects still need an explicit relation.
  const canOmitPlanContinuation = explicitIntent === "plan" || (inferredIntent !== "plan" && inferredIntent !== "execute");
  const planContinuation = normalizePlanContinuation(candidate.planContinuation, planContinuationCandidates, canOmitPlanContinuation);
  if (planContinuation === null) return invalid("planContinuation");
  if (planContinuation?.kind === "revise" && explicitIntent !== "plan" && !explicitPlanRequest) return invalid("planContinuation");
  // Confidence and the choice hint carry no capability or approval authority.
  // A complete semantic result remains valid when these optional hints are
  // absent; grounded clarification below still determines whether input is missing.
  const confidence = candidate.confidence === undefined ? 0 : candidate.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) ||
    confidence < 0 || confidence > 1) return invalid("confidence");
  if (candidate.needsUserChoice !== undefined && typeof candidate.needsUserChoice !== "boolean") return invalid("needsUserChoice");
  const question = typeof candidate.question === "string" ? candidate.question.trim() : undefined;
  if (candidate.needsUserChoice && !question) return invalid("question");
  const implementation = operation === "file_modify";
  const targets = candidate.conditionalTargets;
  const workspaceOnly = implementation && required.every(cap => cap === "workspace_read" || cap === "workspace_write");
  const namedInRequest = (path: unknown) => typeof path === "string" && path.trim() && currentInput.includes(path);
  if (workspaceOnly && Array.isArray(targets) && targets.length && targets.every(namedInRequest)) {
    semantic.conditionalTargets = [...new Set<string>(targets)];
  }
  const documents = candidate.documentTargets;
  if (workspaceOnly && semantic.workType === "implement" && !planContinuation && !candidate.continueInvestigation &&
      !semantic.conditionalTargets && currentInput.trim() && Array.isArray(documents) && documents.length &&
      documents.every(path => path === null || namedInRequest(path))) {
    semantic.documentTargets = documents;
  }
  const forbidden = semantic.forbiddenCapabilities;
  const explicitPolicy = explicitIntent ? getIntentPolicy(explicitIntent).toolPolicy : undefined;
  if ((planContinuation?.kind === "discuss" || planContinuation?.kind === "revise") && operationRequired) {
    return invalid("planContinuation");
  }
  const conflicts = required.some((capability) => forbidden.includes(capability)) ||
    (implementation && forbidden.includes("workspace_write")) ||
    ((explicitPolicy === "none" || explicitPolicy === "read_only") && operationRequired) ||
    (explicitPolicy === "none" && required.includes("workspace_read"));
  const clarification = conflicts ? {
    kind: "constraint_conflict" as const, field: "capabilities", evidence: currentInput,
    question: language === "en" ? "The requested capabilities conflict with the current limits. Please clarify the permitted scope."
      : "任务所需能力与本轮限制冲突，请明确允许的操作范围。",
  } : normalizeTurnClarification(candidate.clarification, currentInput);
  const needsUserChoice = !!clarification;
  const continuationIntent = planContinuation?.kind === "revise" ? "plan"
    : planContinuation?.kind === "discuss" ? required.includes("workspace_read") ? "analyze" : "respond"
    : undefined;
  const intent = explicitIntent && explicitIntent !== "execute"
    ? explicitIntent : continuationIntent ?? inferredIntent;
  const operationPolicy = getIntentPolicy(intent).toolPolicy;
  const canDescribeOperation = !needsUserChoice && (operationPolicy === "write" || operationPolicy === "plan_gated");
  const kind = canDescribeOperation ? operation : "none";
  const requiresApproval = kind !== "none";
  // The model has already admitted implementation. A bare repair follow-up
  // can use the known investigation even when it omitted the optional link.
  const bareRepairFollowUp = /^(?:修复|修复一下|fix it)[。.!！]?$/i.test(currentInput.trim());
  const continued = intent === "execute" && implementation && !clarification && !planContinuation &&
    (candidate.continueInvestigation === true || (candidate.continueInvestigation === undefined && bareRepairFollowUp)) &&
    previousInvestigationTurnId;
  // Some endpoints group the checks with the other semantic fields.
  // Both locations require the same scope and exact source grounding.
  const checksInput = candidate.acceptanceChecks ?? (candidate.semantic as Record<string, unknown>).acceptanceChecks;
  // An attachment hint can still resolve to workspace delivery for a selected
  // executable skill. Only submission admission knows the actual target.
  if (intent === "execute" && (implementation || attachment) && semantic.workType === "implement" && !clarification &&
      !planContinuation && !semantic.documentTargets && !semantic.conditionalTargets &&
      Array.isArray(checksInput)) {
    const checks: NonNullable<SemanticTaskIntent["acceptanceChecks"]>[number][] = [];
    // A process step can be classified alongside a result. Only outcome
    // evidence types can introduce acceptance obligations.
    for (const entry of checksInput.slice(0, 8)) {
      if (!entry || typeof entry !== "object") continue;
      const { source, excerpt, evidence } = entry;
      const reference = source === "currentRequest" ? currentInput :
        source === "previousInvestigation" && continued && previousFindings
          ? excerptInvestigationFindings(previousFindings, 1800) : undefined;
      if (!reference || typeof excerpt !== "string" || !excerpt.trim() || excerpt.length > 180 ||
          !reference.includes(excerpt) || !["behavioral", "interaction", "visual", "image"].includes(evidence) ||
          checks.some(check => check.excerpt === excerpt.trim() && check.evidence === evidence)) continue;
      checks.push({ source, excerpt: excerpt.trim(), evidence });
    }
    if (checks.length) semantic.acceptanceChecks = checks;
  }
  return {
    semantic: { ...semantic, ...(clarification ? { clarification } : {}) },
    ...(continued ? { sourceInvestigationTurnId: continued } : {}),
    ...(planContinuation ? { planContinuation } : {}),
    intent,
    confidence,
    title: normalizeConversationDisplayTitle(
      typeof candidate.title === "string" && candidate.title.trim() ? candidate.title : semantic.objective,
      language === "en" ? 48 : 32,
      language === "en" ? "New task" : "新的任务",
    ),
    summary: semantic.objective,
    needsUserChoice,
    question: clarification?.question,
    outputFormat: semantic.answerFormat,
    needsWorkspaceRead: required.includes("workspace_read"),
    riskLevel: requiresApproval ? "medium" : "low",
    requiresApproval,
    commandDirective: {
      kind,
      source: "preflight",
      requiresWorkspace: required.includes("workspace_read") || implementation,
      requiresApproval,
      confidence,
    },
  };
}

/** A mismatch warrants reclassification only. Neither the generated title nor
 * a lexical hint grants an edit, overrides a restriction or changes a plan. */
export function needsWorkspaceEffectReview(intent: IntentPreflightResult, rawInput: string): boolean {
  const { semantic, commandDirective } = intent;
  if (intent.intent !== "execute" || semantic.workType !== "investigate" || intent.planContinuation || intent.needsUserChoice ||
      semantic.mainOperations?.length || semantic.requiredCapabilities.includes("workspace_write")) return false;
  // A workspace investigation that also requests external interaction needs
  // an independent operation to justify the external receipt. The model can
  // confirm it on the single existing review attempt before any tool runs.
  if (commandDirective?.kind === "mcp") return semantic.requiredCapabilities.includes("workspace_read");
  if (commandDirective?.kind !== "shell" || semantic.forbiddenCapabilities.includes("workspace_write")) return false;
  const { text } = decodeSkillDraft(rawInput);
  return looksLikeExplicitWorkspaceMutationRequest(semantic.objective) ||
    looksLikeExplicitWorkspaceMutationRequest(text);
}

const REVIEW_WORKSPACE_EFFECT = "Re-evaluate the requested end result from currentRequest alone. Distinguish a command mentioned as context or used for diagnosis from a request for its output only. If the user asks for a working change, return implement with workspace_write and any supporting capabilities. For inspection only keep investigate. Preserve limits and approval requirements. Return only the decision.";

const REVIEW_EXTERNAL_INVESTIGATION = [
  "Recheck only the external operation required by currentRequest. Keep workType=investigate, workspace_read and the user's limits.",
  'If the task can be completed by inspecting project files and exchanging reports inside this turn, use requiredCapabilities=["workspace_read"].',
  "Independent reviewers, internal delegation, waiting for a report and combining results are all part of the same turn.",
  "Keep external_interaction when an actual browser, editor, MCP service, different workspace session or other external action is also required. Preserve any separate requested capabilities. Return only the decision.",
].join(" ");

const FIRST_READ_LIMIT = 6;
export const FIRST_READ_GUIDANCE =
  "Omit firstReads if the user requires another action first, such as preparing a checklist before opening files. " +
  `Use up to ${FIRST_READ_LIMIT} workspace-relative reads. Omit binary images from firstReads, as the execution model can inspect them using inspect_images. read_file(path, start_line?, end_line?) and list_directory(path) take exact paths. grep_search(query, path?) searches text by regex. glob_search(pattern) matches one path pattern such as src/**/*.ts.`;

export function firstReadProposals(intent: unknown): StreamedToolCall[] | null {
  if (!intent || typeof intent !== "object" || !("firstReads" in intent)) return [];
  if (!Array.isArray(intent.firstReads) || intent.firstReads.length > FIRST_READ_LIMIT) return null;
  const calls: StreamedToolCall[] = [];
  for (const proposal of intent.firstReads) {
    if (!proposal || !PREPARED_WORKSPACE_READ_TOOLS.has(proposal.name) || !proposal.arguments ||
        typeof proposal.arguments !== "object" || Array.isArray(proposal.arguments)) return null;
    // The speculative text reader cannot decode a bitmap. Leave the selection
    // and authorization of a visual read to the ordinary execution decision.
    if (proposal.name === "read_file" && typeof proposal.arguments.path === "string" &&
        normalizeWorkspaceImageRelativePath(proposal.arguments.path, "")) continue;
    const index = calls.length;
    calls.push({ id: `first-read-${index}`, index, name: proposal.name, arguments: JSON.stringify(proposal.arguments) });
  }
  return calls;
}

export function canPrepareChatAnswer(intent: IntentPreflightResult, mentionedPaths?: readonly string[]): boolean {
  return intent.intent === "respond" && intent.semantic.workType === "answer" && intent.semantic.answerFormat === "answer" &&
    !intent.semantic.requiredCapabilities.length && !intent.semantic.clarification && !intent.planContinuation && !mentionedPaths?.length;
}

interface FirstResponseContext {
  readonly replyLanguage: "zh" | "en";
  readonly mentionedPaths?: readonly string[];
  readonly recentConversation?: readonly { role: "user" | "assistant"; content: string }[];
}

export async function runIntentPreflight(params: {
  firstResponse?: FirstResponseContext;
  delegatedRequest?: boolean;
  fullAccess?: boolean;
  input: string;
  language: "zh" | "en";
  mainModeKey: MainModeKey;
  hasWorkspace?: boolean;
  explicitIntent?: ResolvedUserIntent;
  readonly selectedSkillDescriptions?: Readonly<Record<string, string>>;
  readonly availableScriptSkillDescriptions?: Readonly<Record<string, string>>;
  previousRequest?: string;
  previousInvestigation?: { readonly turnId: string; readonly request: string; readonly findings: string };
  planContinuationCandidates?: readonly PlanContinuationCandidate[];
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  usageOwner?: ProviderUsageOwner;
  config: PreflightConfig;
  onDiagnostic?: (diagnostic: IntentPreflightDiagnostic) => void;
}, initialReview?: SemanticTaskIntent): Promise<IntentPreflightResult | null> {
  const reject = (code: IntentPreflightDiagnostic["code"], field?: DiagnosticField, result?: Pick<StreamResult, "content" | "finishReason">): null => {
    const finish = result?.finishReason;
    try {
      params.onDiagnostic?.({
        code, ...(field ? { field } : {}),
        ...(result ? {
          finishReason: finish == null ? null : (DIAGNOSTIC_FINISH_REASONS as readonly string[]).includes(finish)
            ? finish as typeof DIAGNOSTIC_FINISH_REASONS[number] : "unknown",
          contentChars: typeof result.content === "string" ? result.content.length : 0,
        } : {}),
      });
    } catch { /* Diagnostics must not change semantic authority or cancellation. */ }
    return null;
  };
  const settings = deriveIntentStreamSettings(params.config);
  if (params.signal?.aborted || params.isCurrent?.() === false) return reject("cancelled");
  if (!settings.baseUrl || !settings.model) return reject("unavailable", !settings.baseUrl ? "settings.baseUrl" : "settings.model");

  const { systemPrompt, userPrompt, planContinuationCandidates } = buildIntentPreflightPrompt(params);

  let streamFailed = false;
  try {
    const callbacks = { onToken: () => {}, onDone: () => {}, onError: () => { streamFailed = true; } };
    const options = { ...resolveJsonObjectOutputOptions(settings), ...(params.usageOwner ? { usageOwner: params.usageOwner } : {}), contextOwnership: "caller" as const };
    const first = !params.explicitIntent && !planContinuationCandidates.length ? params.firstResponse : undefined;
    const instructions = [
      "Interpret MAIN's current user request. Return one complete JSON object only, without Markdown fences or tool calls.",
      systemPrompt,
    ].join("\n");
    const firstResponseInstructions = [
      first && params.hasWorkspace && 'Optional top-level "firstReads" only for your own immediate workspace reads. MAIN requests any required approval before reading. "firstReads":[{"name":"read_file","arguments":{"path":"file.txt"}}]. ' + FIRST_READ_GUIDANCE,
      first && 'For a self-contained reply with answerFormat="answer" and empty requiredCapabilities, include the short complete answer as top-level "directAnswer".',
      first && buildRuntimeLanguageDirective(first.replyLanguage),
    ].filter(Boolean).join("\n");
    let correction = "";
    const boundWorker = params.delegatedRequest && params.config.activeProfile === "local" && !!options.responseFormat;
    let repairDecision = false;
    let review = initialReview;
    let needsReasoningBudget = false;
    let truncatedChecks = false;
    let dropResponseFormatOnRetry = false;
    // One shared recovery attempt. No failed output is replayed and neither
    // request carries tools. A transport or policy failure is never retried here.
    for (let attempt = initialReview ? 1 : 0; attempt < 2; attempt++) {
      const attemptOptions = (() => {
        if (!attempt && boundWorker) return { ...options, responseFormat: ASSIGNED_TASK_FORMAT };
        if (repairDecision) return { ...options, responseFormat: INTENT_DECISION_FORMAT };
        if (attempt > 0 && dropResponseFormatOnRetry && "responseFormat" in options) {
          const { responseFormat: _responseFormat, ...rest } = options;
          return rest;
        }
        return options;
      })();
      const externalReview = review?.requiredCapabilities.includes("external_interaction") &&
        !review.requiredCapabilities.includes("command") ? review : undefined;
      const reviewInstructions = externalReview ? REVIEW_EXTERNAL_INVESTIGATION : REVIEW_WORKSPACE_EFFECT;
      const result = await streamChatCompletion([
        { role: "system", content: !attempt && boundWorker ? ASSIGNED_TASK_INSTRUCTIONS :
          repairDecision ? INTENT_DECISION_INSTRUCTIONS :
            [instructions, review ? reviewInstructions : correction || firstResponseInstructions].filter(Boolean).join("\n") },
        { role: "user", content: userPrompt },
      ], settings, callbacks, params.signal, [], needsReasoningBudget ? 4096 : truncatedChecks ? 1024 : 512,
      { ...attemptOptions, ...(needsReasoningBudget ? { reasoningOnlyCharLimit: 12_000 } : {}) });
      if (params.signal?.aborted || params.isCurrent?.() === false) return reject("cancelled", undefined, result);
      if (streamFailed) return reject("stream_error", undefined, result);
      if (result.clientStopReason) return reject("client_output_limited", undefined, result);
      if (result.protocolViolation) return reject("protocol_violation", undefined, result);
      if (result.toolCalls?.length) return reject("unexpected_tool_calls", undefined, result);
      truncatedChecks = result.finishReason === "length" && /"acceptanceChecks"\s*:/.test(result.content);
      if (!attempt && result.finishReason === "length" &&
          (truncatedChecks || (first || boundWorker) && result.content.trim() || !result.content.trim() && result.reasoningContent?.trim())) {
        dropResponseFormatOnRetry = !!boundWorker;
        needsReasoningBudget = !result.content.trim();
        correction = truncatedChecks ? "Keep required outcome quotes short. Omit directAnswer and firstReads."
          : "Return just the decision. Omit directAnswer and firstReads.";
        continue;
      }
      if (result.finishReason !== "stop") return reject("incomplete_output", undefined, result);
      let raw: unknown;
      let invalid: DiagnosticField | undefined;
      try { raw = JSON.parse(result.content.trim()); }
      catch { if (attempt) return reject("invalid_json", undefined, result); }
      if (repairDecision) raw = projectRepairedDecision(raw);
      const intent = raw === undefined ? null : normalizePreflightResult(raw, params.language, params.explicitIntent,
        field => { invalid = field; }, params.input, planContinuationCandidates, params.previousInvestigation?.turnId, review,
        params.previousInvestigation?.findings);
      if (!intent) {
        if (attempt) return reject("invalid_result", invalid, result);
        if (params.config.activeProfile === "local" && options.responseFormat) {
          // A valid object with missing decision fields benefits from a
          // grammar. Malformed JSON instead retries without native format.
          // Never discard questions, plan linkage or explicit target evidence.
          repairDecision = !!raw && typeof raw === "object" && !Array.isArray(raw) &&
            (invalid === "mainOperations" || (invalid === "semantic" &&
              ["mainOperations", "requiredCapabilities", "workType", "firstReads"].some(field => field in raw))) &&
            !planContinuationCandidates.length && !params.previousInvestigation && !params.delegatedRequest &&
            !["clarification", "planRequestExcerpt", "conditionalTargets", "documentTargets", "acceptanceChecks"].some(field => field in raw);
          dropResponseFormatOnRetry = !repairDecision;
        }
        correction = `Correct ${invalid || "JSON"}. Return {"semantic":{...}} with all six fields. Use a short title without quotations.${invalid === "mainOperations" ? " Include mainOperations beside semantic, with source set to currentRequest, without paraphrasing or repeating it. Never make up ids or excerpts." : ""}`;
        continue;
      }
      if (externalReview && (intent.semantic.workType !== "investigate" || intent.semantic.mainOperations?.length ||
          intent.semantic.requiredCapabilities.some(cap => !externalReview.requiredCapabilities.includes(cap)) ||
          externalReview.requiredCapabilities.some(cap => cap !== "external_interaction" && !intent.semantic.requiredCapabilities.includes(cap)))) {
        return reject("invalid_result", "semantic", result);
      }
      if (!attempt && !params.delegatedRequest && needsWorkspaceEffectReview(intent, params.input)) {
        review = intent.semantic;
        continue;
      }
      if (!first || attempt || intent.semantic.clarification || intent.planContinuation) return intent;
      const answer = (raw as Record<string, unknown>).directAnswer;
      const reads = firstReadProposals(raw);
      if (canPrepareChatAnswer(intent, first.mentionedPaths) && reads?.length === 0 && typeof answer === "string" && answer.trim()) {
        let consumed = false;
        return { ...intent, preparedChatAnswer: { async read({ signal, onText }) {
          if (consumed || signal.aborted || params.signal?.aborted) return null;
          consumed = true;
          onText(answer);
          return { visibleText: answer, usage: result.usage };
        } } };
      }
      if (params.hasWorkspace && (intent.intent === "analyze" || intent.intent === "execute") && reads?.length &&
          intent.semantic.requiredCapabilities.includes("workspace_read")) {
        return { ...intent, preparedWorkspaceRead: { toolCalls: reads, usage: result.usage } };
      }
      return intent;
    }
    return null;
  } catch (error) {
    if (params.signal?.aborted) return reject("cancelled");
    const failure = classifyProviderRequestFailure(error);
    return reject(failure?.kind === "transient" && !failure.status ? "network_error" : "transport_error");
  }
}

export function buildIntentPreflightPrompt(params: Omit<Parameters<typeof runIntentPreflight>[0], "config" | "signal" | "onDiagnostic">) {
  const { text: currentRequest, skills } = decodeSkillDraft(params.input);
  const planContinuationCandidates = params.hasWorkspace ? (params.planContinuationCandidates || []).map(({ id, title, objective, status }) => ({
    id, ...(title ? { title: title.trim().slice(0, 120) } : {}), objective: objective.trim().slice(0, 420), status,
  })) : [];
  const systemPrompt = [
    `Required shape: {"semantic":{"objective":"short title without quotations","workType":"answer|investigate|implement|operate|plan","answerFormat":"${SEMANTIC_ANSWER_FORMATS.join("|")}","requiredCapabilities":[],"forbiddenCapabilities":[],"approvalRequiredCapabilities":[]}${params.hasWorkspace ? ',"acceptanceChecks":[]' : ""}}`,
    "Classify the requested end result. A repair that also needs investigation or terminal checks is implement with workspace_write. A symptom or command in the background alone does not request an operation. Quoted text, examples and history are reference data.",
    "List only the capabilities of the underlying task. workspace_read inspects project files, logs, diagnostics or history, including parallel review by subagents." +
      " workspace_write applies edits or advances project development (including open-ended implementation, milestones or modifications even when exact filenames are not yet named); omit workspace_write only for pure explanation, analysis, review, advice, or explicit read-only constraints. command is only when the task requires running a shell, build, test or runtime command, not for reading files or logs or giving diagnostic advice. network reads public pages via web_search or web_fetch. external_interaction requires an actual browser, app, MCP, Skill creation or workspace session operation.",
    ...(params.fullAccess ? [
      "This session has Full Access. Local file tasks are available even without an open project. Use workspace_read for local inspection, workspace_write for requested file edits, and operate with command for tasks requiring shell commands. Keep explicit read-only constraints.",
    ] : []),
    ...(params.delegatedRequest ? [
      "This conversation is already the designated worker. The parent owns session creation, naming, controls, monitoring and final reporting. Classify only the assigned workspace work and its limitations. No MAIN operations are available to this worker.",
    ] : [
      `Use create_skill for installing a GitHub skill package or creating a reusable skill. To control MAIN itself, use workType="operate", requiredCapabilities=["external_interaction"] and top-level mainOperations, one object per requested outcome. Each needs "operation" from [${MAIN_OPERATION_INTENTS.join(", ")}] and "source":"currentRequest" to reference the original instead of repeating it. Omit mainOperations for questions, negation, examples, or editing MAIN code.`,
      'For new_session always include mode. Use "empty" for a blank conversation (activate=true to open, false to stay here). Use "analyze" if a new agent should investigate or answer, "execute" for changes or commands. Opening a new chat never requires switch_session. Include only existing sessionIds given explicitly.',
      'For either worker mode and send_workspace_session_message include task (exact user words assigning work, excluding creation and title), mode and waitForResult (true to wait or report the result, false for launch only). Keep the original language. Do not assign the setup request itself.',
    ]),
    "Existing Skills (selectedSkills, $name or @name) and subagents are internal to this turn and require no extra permissions.",
    'Only explicit bans belong in forbiddenCapabilities. Put "ask before" requests in approvalRequiredCapabilities. MAIN handles consent at execution.',
    "Select plan only for a requested plan or revision and quote the request in top-level planRequestExcerpt.",
    'Determine delivery location before file type. For a requested project file or local output path (including artwork), use workType="implement", answerFormat="answer", requiredCapabilities=["workspace_write"]. Include "workspace_read" for any project inputs. A chat download cannot satisfy a project save. Native image generation and editing need no command or external_interaction.',
    'Choose answerFormat="artifact" only when a self-contained downloadable chat attachment (including original or edited PNG artwork, pixel sprite, SVG, text, Markdown, JSON or CSV) satisfies the request without scripts, external generators or local file outputs. Use workType="implement", requiredCapabilities=[] for chat-only inputs or ["workspace_read"] for project inputs. A standalone image can be made with built-in tools without any Skill.',
    'Do NOT choose answerFormat="artifact" when an explicitly selected Skill (see selectedSkills / selectedSkillDescriptions) or a matching available script-backed Skill (see availableScriptSkillDescriptions) requires running scripts, external generators or saving workspace outputs and a workspace or Full Access is available. Preserve workspace_write for project changes, edits or saving to a local path. An attachment is not a MAIN control or a shell command.',
    'Choose answerFormat="canvas" for an inline visualization or when an interactive preview, chart or diagram would explain the result better, even without a slash command. Respect text-only and exact formats. Presentation alone needs no tools or MAIN operation. Preserve the underlying work and its permissions.',
    ...(hasVisualizePrefix(currentRequest) ? [
      'The leading slash command requests answerFormat="canvas" in chat. Creating a self-contained HTML widget here is workType="answer" with requiredCapabilities=[]. Preserve any separate request to inspect files, save or modify files (workspace_write), run commands, and all user restrictions.',
    ] : []),
    'Omit conditionalTargets for input references, source files and new outputs. Only include "conditionalTargets":["file path"] when the user explicitly allows leaving the requested edit undone depending on existing file contents.',
    ...(params.hasWorkspace ? [
      'For implementation, what must be observable in the finished result? Quote all required properties, including what must stay the same and what must change, together when related. Return up to 8 acceptanceChecks as {"source":"currentRequest","excerpt":"exact user words, max 180 chars","evidence":"image|visual|interaction|behavioral|step"}. Choose image for the appearance of delivered artwork, visual only for rendered UI, interaction for an action and its effect, behavioral for how the software must behave. Mark process instructions (writing files, running tools, reporting) as step. Exclude suggestions and optional checks. Use [] when no such properties are requested.',
    ] : []),
    'Only if the entire requested change is standalone prose, with no code, data, configuration, commands or separate checks required, include top-level "documentTargets" with one exact user path per document (null for an unspecified filename). Omit when uncertain.',
    'If the user must choose between named targets, include top-level "clarification":{"kind":"target_ambiguity","field":"target","evidence":"exact excerpt","choices":["A","B"],"question":"..."}.',
    ...(params.previousInvestigation ? [
      'Set top-level "continueInvestigation" to true to implement findings from previousInvestigation, otherwise false. When the user adopts findings, include the specific outcomes they adopted in acceptanceChecks with source "previousInvestigation" and exact excerpts from findings. Current limits and exclusions take precedence.',
    ] : []),
    ...(planContinuationCandidates.length ? [
      'Set top-level planContinuation to {"kind":"continue|revise|discuss","candidateId":"supplied id"}, {"kind":"ambiguous","candidateIds":["id1","id2"]}, or {"kind":"new"}. Continue resumes a named plan, including a blocked one. Revise and discuss describe only current read-only work. New features and fixes after completion are new work. Never guess an id or approve a plan.',
    ] : []),
    `Mode: ${params.mainModeKey}; explicit intent: ${params.explicitIntent ?? "none"}; workspace: ${params.hasWorkspace === true}; language: ${params.language}.`,
  ].join("\n");
  const selectedSkillDescriptions = params.selectedSkillDescriptions
    ? Object.fromEntries(
        skills
          .map((skill) => [skill.name, params.selectedSkillDescriptions?.[skill.name]?.trim().slice(0, 280) || ""] as const)
          .filter(([, desc]) => desc.length > 0),
      )
    : undefined;
  const availableScriptSkillDescriptions = params.availableScriptSkillDescriptions
    ? Object.fromEntries(
        Object.entries(params.availableScriptSkillDescriptions)
          .map(([name, desc]) => [name.trim(), String(desc || "").trim().slice(0, 220)] as const)
          .filter(([name, desc]) => name.length > 0 && desc.length > 0)
          .slice(0, 6),
      )
    : undefined;
  const userPrompt = JSON.stringify({
    currentRequest,
    ...(skills.length ? { selectedSkills: skills.map(skill => skill.name) } : {}),
    ...(selectedSkillDescriptions && Object.keys(selectedSkillDescriptions).length > 0
      ? { selectedSkillDescriptions }
      : {}),
    ...(availableScriptSkillDescriptions && Object.keys(availableScriptSkillDescriptions).length > 0
      ? { availableScriptSkillDescriptions }
      : {}),
    ...(params.firstResponse?.recentConversation?.length && !params.previousInvestigation && !planContinuationCandidates.length
      ? { recentConversation: params.firstResponse.recentConversation } : {}),
    ...(params.firstResponse?.mentionedPaths?.length ? { mentionedPaths: params.firstResponse.mentionedPaths.slice(0, 12) } : {}),
    ...(params.previousRequest ? { previousRequest: decodeSkillDraft(params.previousRequest).text.slice(0, 2400) } : {}),
    ...(params.previousInvestigation ? { previousInvestigation: {
      request: decodeSkillDraft(params.previousInvestigation.request).text.slice(0, 800),
      findings: excerptInvestigationFindings(params.previousInvestigation.findings, 1800),
    } } : {}),
    ...(planContinuationCandidates.length ? { planContinuationCandidates } : {}),
  });

  return { systemPrompt, userPrompt, planContinuationCandidates };
}
