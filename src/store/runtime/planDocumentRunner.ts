import { appendPlanDecisionJournal, buildPlanDecisionJournal, hasConfirmedPlanInterview } from "../../lib/planDecisionJournal";
import { runtimeV2PendingGuidance } from "../../lib/runtime/guidance";
import { latestRuntimeV2Answer } from "../../lib/runtime/providerAnswer";
import { completedAgentLoopOutcome } from "../../lib/runOutcome";
import type { ProjectInitInspection, RulesDraftReview } from "../../lib/projectInit";
import { withProjectInitManagedBlock } from "../../lib/projectInit";
import { planDocumentDisplayTitle, type PlanDocumentRef } from "../../lib/planDocuments";
import { resolvePlanDocumentFromAggregate } from "../../lib/planDocumentRecords";
import type { RuntimeV2RunIdentity, RuntimeV2TurnIdentity, WorkPlanRuntimeEvidence } from "../../lib/runtime";
import { isRuntimeV2ProviderTransportsUnavailableError, runtimeV2CheckpointWriteFailureReason } from "../../lib/runtime";
import { deriveReadOnlyRecoveryWindow } from "../../lib/runtime/readOnlyProgress";
import { runtimeV2ProviderRecoveryStallExpired } from "../../lib/runtime/lifecycle";
import { classifyProviderRequestFailure, PROVIDER_REQUEST_REJECTED } from "../../lib/providerRequestFailure";
import { runtimeV2ProviderRetryState } from "../../lib/runtime/controllerRecovery";
import { runtimeV2ParallelReadCount } from "./executionText";
import { createRuntimeV2RunnerSettlement } from "./executionRunnerIdentity";
import { ASK_PLAN_QUESTIONS, SUBMIT_PLAN_DOCUMENT, planDocumentMessages, planDocumentTools } from "./planDocumentProtocol";
import { createRuntimeV2PlanCollaboration } from "./planCollaboration";
import { requestPlanModel } from "./planProviderPort";
import { derivePlanAdmissionRejectionRecovery, narrowedPlanSubmissionTools } from "./planProviderAdmission";
import { executeReadOnlyPlanTool, settlePlanTool } from "./planEvidencePort";
import { createPlanMcpDispatchGuard } from "./executionAuthorizationContext";
import { priorPlanConversationMessages } from "./planConversationHistory";
import { DOCUMENT_SAVE_BLOCKER, planDocumentSaveInput, resolvePlanDocumentSaveRecovery, schedulePlanDocumentSave, writePlanDocumentOrPause, pausePlanDocumentSave } from "./planDocumentSavePort";
import { recoverPlanDocumentInvocations } from "./planDocumentRecovery";
import { resolveRuntimeV2PlanSubmissionLifecycle } from "./planSubmissionRepair";
import { appendPlanToolResult, restorePlanHistory } from "./planHistory";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderHistory";
import { latestPlanProviderRequestRejected, PLAN_PROVIDER_RECOVERY_STALLED, waitForPlanProviderRetry } from "./planProviderFailure";
import { handlePlanQuestionTool } from "./planQuestionControl";
import type { RuntimeV2PlanRunnerInput } from "./planRunnerTypes";
import type { PlanLedger } from "./planLedger";

function rulesInspection(ledger: PlanLedger): ProjectInitInspection | null {
  const event = ledger.snapshot()?.events.find(event => event.type === "observation.recorded" && event.evidence.id === "rules-source-snapshot");
  if (event?.type !== "observation.recorded" || !event.modelContent) return null;
  try { return JSON.parse(event.modelContent).rulesInspection || null; } catch { return null; }
}

export async function runPlanDocumentInterview({ input, ledger, turn, run, objective }: {
  input: RuntimeV2PlanRunnerInput; ledger: PlanLedger; turn: RuntimeV2TurnIdentity; run: RuntimeV2RunIdentity; objective: string;
}) {
  const messages = planDocumentMessages(input.context, objective);
  messages.splice(1, 0, ...priorPlanConversationMessages(input.get(), turn.turnId));
  const evidence: WorkPlanRuntimeEvidence[] = [];
  const evidenceContents = new Map<string, string>();
  restorePlanHistory({ aggregate: ledger.snapshot()!, run, messages, evidence, evidenceContents, omitUnsettledCalls: true });
  const inspection = rulesInspection(ledger);
  if (inspection?.content && !String(input.context.workspaceInstructionContext || "").includes(inspection.content.trim())) {
    messages.push({ role: "system", content: `[REVIEWED AGENTS.md BASE]\n${inspection.content}` });
  }
  const deadlineAt = resolveRuntimeV2PlanSubmissionLifecycle({ aggregate: ledger.snapshot()!, run, fallbackStartedAt: Date.now() }).originalDeadlineAt;
  const assertMcpDispatchAllowed = createPlanMcpDispatchGuard({
    get: input.get,
    workspaceMcpSnapshot: input.context.workspaceMcpSnapshot,
    signal: input.context.abortCtrl.signal,
  });
  const collaboration = createRuntimeV2PlanCollaboration({ runner: input, ledger, run, messages, evidence, evidenceContents,
    deadlineAt, logStoreEvent: input.logStoreEvent });
  const askOnly = input.context.planInterviewMode === "grill" && !input.context.planPurpose;
  const combinedPlanAndAsk = input.context.planInterviewMode === "grill_then_plan";
  const requiresInterviewConfirmation = combinedPlanAndAsk || Boolean(input.context.planPurpose);
  const hasConfirmedDecision = () => combinedPlanAndAsk
    ? hasConfirmedPlanInterview(ledger.snapshot()!)
    : ledger.snapshot()!.events.some(event => event.type === "run.decision_recorded" && event.answer && event.choice !== "stop");
  const complete = async (documentRef: PlanDocumentRef, markdown: string) => {
    const rules = input.context.planPurpose === "rules";
    input.set((state: any) => {
      if (state.currentTurnId !== turn.turnId || state.harnessRunMarker?.runId !== run.runId || state.harnessRunMarker?.sessionKey !== turn.sessionKey) return {};
      return { ...(rules && inspection ? { rulesDraftReview: { documentRef, markdown, inspection } satisfies RulesDraftReview } : {}),
        conversationTurns: state.conversationTurns.map((item: any) => item.id === turn.turnId ? { ...item, planDocument: documentRef } : item) };
    });
    const reason = rules ? "项目规则草稿已保存，请审阅后再写入 AGENTS.md。" : "计划文档已保存。";
    await ledger.finishTerminal({ run, resultKind: "success", reason, finalMarkdown: `${markdown}\n\n${reason}` });
    return createRuntimeV2RunnerSettlement(input.context, completedAgentLoopOutcome(reason));
  };
  // A saved receipt closes the lost-projection/crash window without another write.
  const saved = resolvePlanDocumentFromAggregate(ledger.snapshot());
  if (saved) return complete(saved.documentRef, saved.markdown);
  const saveRecovery = resolvePlanDocumentSaveRecovery(ledger.snapshot()!);
  if (saveRecovery) {
    const blocker = ledger.snapshot()!.run?.blocker;
    const retryChosen = blocker?.reasonCode === DOCUMENT_SAVE_BLOCKER && blocker.actionIdentity === saveRecovery.command.idempotencyKey && blocker.decision === "recheck";
    if (!saveRecovery.pending && !retryChosen) return pausePlanDocumentSave(input, ledger, run, saveRecovery.command, saveRecovery.error || "Document storage did not acknowledge the save.");
    if (input.context.abortCtrl.signal.aborted) throw new Error("PLAN_DOCUMENT_CANCELED");
    if (Date.now() >= deadlineAt) throw new Error("PLAN_DOCUMENT_CALLER_DEADLINE");
    const command = saveRecovery.pending ? saveRecovery.command : await schedulePlanDocumentSave({ ledger, run, saveInput: saveRecovery.saveInput, retryOf: saveRecovery.command.idempotencyKey });
    const result = await writePlanDocumentOrPause({ runner: input, ledger, run, command, saveInput: saveRecovery.saveInput });
    return "settlement" in result ? result.settlement : complete(result.documentRef, result.markdown);
  }
  if (!latestPlanProviderRequestRejected(ledger.snapshot(), run)) await collaboration.restoreProactive();
  let recoveryCalls = await recoverPlanDocumentInvocations(ledger, run);
  while (true) {
    if (input.context.abortCtrl.signal.aborted) throw new Error("PLAN_DOCUMENT_CANCELED");
    if (latestPlanProviderRequestRejected(ledger.snapshot(), run)) {
      await collaboration.abortAndDrain("plan_provider_request_rejected");
      throw new Error(PROVIDER_REQUEST_REJECTED);
    }
    if (Date.now() >= deadlineAt) throw new Error("PLAN_DOCUMENT_CALLER_DEADLINE");
    const answered = askOnly && hasConfirmedPlanInterview(ledger.snapshot()!);
    if (answered && !recoveryCalls && !runtimeV2PendingGuidance(ledger.snapshot())) {
      // Also covers a restart between persisting the reply and publishing it.
      const finalMarkdown = latestRuntimeV2Answer(ledger.snapshot()!);
      const policy = (await collaboration.current()).payload;
      if (finalMarkdown && (policy.collaborationRequired !== true || policy.collaborationRequirementMet === true)) {
        const reason = input.context.phaseLanguage === "zh" ? "已澄清需求。" : "Requirements clarified.";
        await ledger.finishTerminal({ run, resultKind: "success", reason, finalMarkdown });
        return createRuntimeV2RunnerSettlement(input.context, completedAgentLoopOutcome(reason));
      }
    }
    if (!recoveryCalls && await collaboration.advanceProactive()) continue;
    const collaborationPayload = (await collaboration.current()).payload;
    const admissionRecovery = !recoveryCalls
      ? derivePlanAdmissionRejectionRecovery({ aggregate: ledger.snapshot(), run, collaboration: collaborationPayload })
      : { consecutiveRejections: 0, action: "none" as const };
    if (admissionRecovery.action === "exhausted") {
      throw new Error("PLAN_DOCUMENT_ADMISSION_REJECTION_LOOP");
    }
    if (admissionRecovery.action === "narrow_to_synthesis" && collaboration.activeChildCount() > 0) {
      await collaboration.joinActive("plan_document_repeated_rejection_narrow", true);
      continue;
    }
    const narrowRejectionSynthesis = admissionRecovery.action === "narrow_to_synthesis";
    if (narrowRejectionSynthesis) {
      const directive = askOnly
        ? "Use ask_plan_questions for an unresolved decision. After the user answers, summarize the requirements in chat."
        : collaborationPayload.collaborationAllowed && collaboration.activeChildCount() === 0
        ? "STOP calling discovery or subagent tools (all subagents have already completed and reports are in context). Choose only from the narrowed submission tools (ask_plan_questions or submit_plan_document)."
        : "STOP calling unadvertised tools. Use only the narrowed submission tools next.";
      if (!messages.some(message => message.role === "system" && message.content === directive)) {
        messages.push({ role: "system", content: directive });
      }
    }
    const recovery = deriveReadOnlyRecoveryWindow(ledger.snapshot()!, { finalTextIsProgress: false });
    const requiresInterviewBeforeSubmit = requiresInterviewConfirmation && !hasConfirmedDecision();
    const unconfirmedSubmissionRejections = recovery && requiresInterviewBeforeSubmit
      ? ledger.snapshot()!.events.filter((event) =>
          event.sequence >= recovery.startedSequence &&
          event.type === "tool.completed" &&
          event.run.runId === run.runId &&
          event.status === "failed" &&
          String(event.modelContent || "").includes("No user confirmation has been received"),
        ).length
      : 0;
    const nonNovelLoopNarrow = !recoveryCalls &&
      recovery?.pressure.reason === "non_novel_evidence" &&
      recovery.pressure.occurrence >= 6 &&
      (askOnly || requiresInterviewBeforeSubmit || evidence.length > 0);
    const unconfirmedSubmissionNarrow = !recoveryCalls && unconfirmedSubmissionRejections >= 2;
    const narrowToSubmission = narrowRejectionSynthesis || nonNovelLoopNarrow || unconfirmedSubmissionNarrow;
    if ((nonNovelLoopNarrow || unconfirmedSubmissionNarrow) && collaboration.activeChildCount() > 0) {
      await collaboration.joinActive("plan_document_repeated_recovery_narrow", true);
      continue;
    }
    if (recovery) {
      const streak = recovery.pressure.occurrence;
      const nextAction = narrowToSubmission
        ? askOnly
          ? answered
            ? "Discovery tools are paused because recent reads added no new evidence. Call ask_plan_questions only if a consequential decision remains, or reply directly with the confirmed scope and acceptance criteria."
            : "Discovery tools are paused because recent reads added no new evidence. Call ask_plan_questions with the highest-leverage user decisions now."
          : requiresInterviewBeforeSubmit
            ? "Discovery tools are paused because recent actions added no new evidence. Call ask_plan_questions to confirm user-owned decisions before saving a plan document."
            : "Discovery tools are paused because recent actions added no new evidence. Call ask_plan_questions or submit_plan_document from retained evidence."
        : askOnly
          ? answered
            ? "Do not repeat unchanged reads; call ask_plan_questions for any remaining decision or reply directly with the confirmed scope and acceptance criteria."
            : "Do not repeat unchanged reads; read one concrete missing path/range or call ask_plan_questions with the highest-leverage user decisions."
          : requiresInterviewBeforeSubmit
            ? "Do not repeat unchanged reads; read one concrete missing fact or call ask_plan_questions to confirm user-owned decisions before saving the plan document."
            : "Name one concrete missing path, range, or fact before another read; otherwise ask one consequential user question or submit the document via submit_plan_document.";
      upsertRuntimeV2ContextAnchor(collaboration.live, {
        key: "plan-recovery",
        content: `The last request did not add new evidence (${recovery.pressure.reason}, streak ${streak}). ${nextAction} Cached or unchanged results are not progress.`,
      });
    } else {
      const index = messages.findIndex((message) => message.role === "system" && String(message.content).startsWith("[runtime-v2 context: plan-recovery]"));
      if (index >= 0) messages.splice(index, 1);
    }
    if (recovery && runtimeV2ProviderRecoveryStallExpired({ startedAt: recovery.startedAt, reason: recovery.pressure.reason, latestOccurrence: recovery.pressure.occurrence }, Date.now())) {
      if (runtimeV2ProviderRetryState(ledger.snapshot()!)) {
        await collaboration.abortAndDrain("plan_provider_recovery_stalled");
        throw new Error(PLAN_PROVIDER_RECOVERY_STALLED);
      }
      // Stalled exploration changes guidance, never the truth of the Turn.
      const content = askOnly ? "Ask only about remaining decisions or summarize the confirmed scope." : "Retained evidence has not yielded a saved plan. Name one missing fact, ask one consequential user question, or submit the current reviewable document. Do not repeat an unchanged action.";
      const index = messages.findIndex(message => message.role === "system" && message.content === content);
      if (index < 0) messages.push({ role: "system", content });
    }
    const recovered = recoveryCalls;
    recoveryCalls = null;
    const baseDocumentTools = planDocumentTools({ ...input.context, networkRead: ledger.snapshot()?.networkRead, knowledgeContext: ledger.snapshot()?.knowledgeContext });
    const documentCustomTools = narrowToSubmission
      ? narrowedPlanSubmissionTools(baseDocumentTools, { submissionRepairPending: false })
          .filter(tool => tool.function.name !== SUBMIT_PLAN_DOCUMENT || !requiresInterviewConfirmation || hasConfirmedDecision())
      : baseDocumentTools;
    let response: { visibleText?: string; toolCalls: import("../../lib/runtime").RuntimeV2NormalizedProviderResult["toolCalls"]; rejectedAdmission?: boolean; advertisedToolNames?: readonly string[] };
    try {
      if (!recovered && !await waitForPlanProviderRetry({ aggregate: ledger.snapshot()!, deadlineAt,
        recoveryStartedAt: recovery?.startedAt, signal: input.context.abortCtrl.signal })) continue;
      response = recovered ? { visibleText: "", toolCalls: recovered.calls } : await requestPlanModel({ get: input.get, context: input.context, ledger, run, messages, deadlineAt,
        stage: narrowToSubmission && !askOnly && !requiresInterviewBeforeSubmit ? "synthesis" : "discovery", allowInterviewAnswer: answered, compactRecovery: narrowRejectionSynthesis, evidence, evidenceContents, collaboration: collaborationPayload,
        submissionRepairPending: false, customTools: documentCustomTools.length > 0 ? documentCustomTools : baseDocumentTools, logStoreEvent: input.logStoreEvent });
    } catch (error) {
      if (runtimeV2CheckpointWriteFailureReason(error) ||
        isRuntimeV2ProviderTransportsUnavailableError(error) || input.context.abortCtrl.signal.aborted) throw error;
      if (latestPlanProviderRequestRejected(ledger.snapshot(), run)) continue;
      if (classifyProviderRequestFailure(error)?.kind === "transient" && runtimeV2ProviderRetryState(ledger.snapshot()!)) continue;
      await ledger.recordSoftSignal(run, "protocol_drift");
      messages.push({ role: "system", content: "The last provider request failed. Continue the same plan from retained receipts; no save or approval occurred." });
      continue;
    }
    input.context.abortCtrl.signal.throwIfAborted();
    if (!recovered && response.rejectedAdmission) {
      await ledger.recordSoftSignal(run, "protocol_drift");
      continue;
    }
    if (!response.toolCalls.length) {
      if (answered && response.visibleText?.trim()) {
        if (collaboration.activeChildCount()) await collaboration.joinActive("interview_summary", true);
        if (latestRuntimeV2Answer(ledger.snapshot()!)) continue;
      }
      await ledger.recordSoftSignal(run, response.visibleText?.trim() ? "no_tool_call" : "empty_response");
      messages.push({ role: "system", content: askOnly ? "Use ask_plan_questions to clarify the user’s decisions. Once answered, summarize them directly." : "No document has been saved. Ask a specific user-owned question, read one missing fact, or submit the completed document through submit_plan_document." });
      continue;
    }
    for (const call of response.toolCalls) {
      const feedback = async (content: string) => {
        await settlePlanTool({ ledger, run, call, status: "failed", evidence: [], modelContent: content, failureKind: "protocol_invalid" });
        appendPlanToolResult(messages, call.id, content);
      };
      if ([ASK_PLAN_QUESTIONS, SUBMIT_PLAN_DOCUMENT].includes(call.name) && response.toolCalls.length !== 1) {
        await feedback("A user question or document submission must be a single control call, after other tool results have settled."); continue;
      }
      if (call.name === ASK_PLAN_QUESTIONS) {
        const pause = await handlePlanQuestionTool({ runner: input, ledger, run, call, messages,
          receiptAlreadySettled: recovered?.settledQuestion,
          joinChildren: async () => !collaboration.activeChildCount() || collaboration.joinActive("plan_question_requires_joined_children", true),
        });
        if (pause) return pause;
        continue;
      }
      if (call.name === SUBMIT_PLAN_DOCUMENT) {
        if (askOnly) { await feedback("This interview only supports a direct summary in chat."); continue; }
        if (requiresInterviewConfirmation && !hasConfirmedDecision()) { await feedback("No user confirmation has been received. Investigate and ask the consequential user-owned questions before saving a plan."); continue; }
        if (input.context.planPurpose === "rules" && !inspection) { await feedback("The captured AGENTS.md base is missing. No rules draft can be saved without its original review base."); continue; }
        const rawTitle = typeof call.arguments.title === "string" ? call.arguments.title.trim() : "";
        const title = rawTitle ? planDocumentDisplayTitle(rawTitle) : "";
        const body = typeof call.arguments.markdown === "string" ? call.arguments.markdown : "";
        if (!title || !body.trim()) { await feedback("A document needs a title and its complete Markdown body."); continue; }
        let markdown: string;
        if (input.context.planPurpose === "rules") {
          const baseline = input.context.projectBaselineContext;
          try {
            markdown = baseline?.workspace.identity === inspection?.workspaceIdentity && baseline
              ? withProjectInitManagedBlock(body, baseline, input.context.phaseLanguage)
              : body;
          } catch {
            await feedback("Submit the rules with human text intact and remove malformed MAIN-managed section markers. MAIN will generate the summary.");
            continue;
          }
        } else {
          markdown = appendPlanDecisionJournal(body, buildPlanDecisionJournal(ledger.snapshot()));
        }
        if (collaboration.activeChildCount()) await collaboration.joinActive("plan_document_submission", true);
        const policy = (await collaboration.current()).payload;
        if (policy.collaborationRequired === true && policy.collaborationRequirementMet !== true) { await feedback("The required planning child has not delivered a joined report. Continue that existing work before saving."); continue; }
        const saveInput = planDocumentSaveInput(ledger.snapshot()!, title, markdown);
        const command = await schedulePlanDocumentSave({ ledger, run, saveInput, call });
        const result = await writePlanDocumentOrPause({ runner: input, ledger, run, command, saveInput });
        return "settlement" in result ? result.settlement : complete(result.documentRef, result.markdown);
      }
      if (call.name === "spawn_subagent" || call.name === "wait_subagents") {
        await collaboration.executeProviderCall(call, (await collaboration.current()).decision);
        continue;
      }
      await executeReadOnlyPlanTool({ context: input.context, ledger, run, call, messages, evidence, evidenceContents,
        isUnityOfficialMcpEnabled: () => input.get().config.unityOfficialMcpEnabled === true,
        assertMcpDispatchAllowed,
        advertisedToolNames: response.advertisedToolNames,
        logStoreEvent: input.logStoreEvent, parallelReadCount: runtimeV2ParallelReadCount(response.toolCalls) });
    }
  }
}
