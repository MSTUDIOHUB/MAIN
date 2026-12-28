import { parseCollaborationCommand } from "../lib/sessionCollaborationUI";
import type { MainModeKey } from "../lib/mainModes";
import type { AttachedFile } from "../lib/attachments";
import {
  isMainIntentShortcutAllowedInMainMode,
  parseMainDebugShortcut,
  parseMainIntentShortcutForMode,
  type MainIntentShortcut,
  type ResolvedRunIntent,
} from "../lib/runIntent";
import {
  buildLocalTurnTitle,
  buildRunIntentSummary,
} from "../lib/submit/turnSubmission";
import {
  normalizeSubagentDelegationPreference,
  type SubagentDelegationPreference,
} from "../lib/turnIntake";
import type { WorkspaceJsonObject } from "../lib/workspaceInstruction";
import { parseProjectInitCommand } from "../lib/projectInit";
import { parseGrillMeCommand } from "../lib/grillMe";

/**
 * Immutable UI facts captured by the exact Composer submit event. They must
 * not be reconstructed from mutable Zustand state after durable admission.
 */
export interface WorkspaceComposerIntentSnapshot {
  readonly mainModeKey: MainModeKey;
  /** Inline history actions submit their own payload without consuming the current draft. */
  readonly fromHistory?: true;
  readonly editedTurnId?: string;
  readonly lockedComposerIntent: MainIntentShortcut | null;
  readonly lockedComposerGrill?: boolean;
  readonly lockedComposerRules?: boolean;
  readonly sessionCollaboration?: boolean;
  readonly subagentPreference: SubagentDelegationPreference;
}

export interface WorkspaceComposerIntentAdmissionInput {
  readonly text: string;
  readonly language: "zh" | "en";
  readonly snapshot: WorkspaceComposerIntentSnapshot;
}

export interface WorkspaceComposerSubmissionPayloadSnapshot {
  readonly contextMentions: readonly string[];
  readonly attachedFiles: readonly AttachedFile[];
  readonly knowledgeReferences?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
}

export interface WorkspaceComposerInstructionAdmissionInput<TAcceptance> {
  readonly text: string;
  readonly images?: readonly string[];
  readonly language: "zh" | "en";
  readonly intentSnapshot?: WorkspaceComposerIntentSnapshot;
  readonly payloadSnapshot: WorkspaceComposerSubmissionPayloadSnapshot;
  /** Production store admission port. It remains the sole receipt/FIFO owner. */
  readonly acceptWorkspaceInstruction: (input: {
    text: string;
    images?: string[];
    contextMentions: string[];
    attachedFiles: AttachedFile[];
    knowledgeReferences?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
    source: "composer";
    dispatchHints?: WorkspaceJsonObject;
  }) => Promise<TAcceptance>;
}

export function resolveComposerSubmissionText(
  text: string,
  snapshot: WorkspaceComposerIntentSnapshot | undefined,
  language: "zh" | "en",
): string {
  if (text.trim()) return text;
  if (snapshot?.lockedComposerRules) {
    return language === "en" ? "Review the project and draft its rules." : "检查项目并起草项目规则。";
  }
  if (snapshot?.lockedComposerGrill) {
    return language === "en" ? "Ask me questions to clarify my goal." : "向我提问，明确我的目标。";
  }
  return text;
}

export { parseCollaborationCommand };

/**
 * Converts an explicit shortcut or one-shot Composer capsule into JSON-only
 * dispatch candidates. The runtime still revalidates privileged Goal/Plan
 * capabilities; these fields only prevent an already accepted intent from
 * falling back to mutable-state inference while it waits in the FIFO.
 */
export function buildWorkspaceComposerIntentDispatchHints(
  input: WorkspaceComposerIntentAdmissionInput,
): WorkspaceJsonObject {
  const { mainModeKey } = input.snapshot;
  const subagentPreference = normalizeSubagentDelegationPreference(
    input.snapshot.subagentPreference,
  );
  const grillMeCommand = parseGrillMeCommand(input.text);
  if (parseProjectInitCommand(input.text) || (!grillMeCommand && input.snapshot.lockedComposerRules)) return {
    subagentPreference, explicitIntent: "plan", planPurpose: "rules",
    turnTitle: input.language === "en" ? "Write project rules" : "编写项目规则",
  };
  if (grillMeCommand || input.snapshot.lockedComposerGrill) {
    const parsed = parseMainIntentShortcutForMode(input.text, mainModeKey);
    const withPlan = input.snapshot.lockedComposerIntent === "plan" || parsed?.intent === "plan";
    const request = grillMeCommand ? grillMeCommand.request : parsed?.intent === "plan" ? parsed.rest : input.text;
    const label = request?.trim()
      ? buildLocalTurnTitle(request, "plan", input.language)
      : input.language === "en" ? "Grill-Me Interview" : "需求澄清";
    return {
      subagentPreference,
      explicitIntent: "plan",
      planInterviewMode: withPlan ? "grill_then_plan" : "grill",
      turnTitle: label,
      intentSummary: !withPlan ? (input.language === "en" ? `Ask · ${label}` : `询问 · ${label}`) : buildRunIntentSummary({
        input: request || input.text,
        intent: "plan",
        language: input.language,
        reason: input.language === "en"
          ? "The user explicitly requested a structured /grill-me design interview before finalizing the plan."
          : "用户明确要求通过 /问我 先澄清需求和关键取舍，再形成方案。",
      }),
    };
  }
  const mainDebugShortcut = mainModeKey === "main_mode"
    ? parseMainDebugShortcut(input.text)
    : null;
  const mainIntentShortcut = mainDebugShortcut
    ? null
    : parseMainIntentShortcutForMode(input.text, mainModeKey);
  const lockedComposerIntent =
    input.snapshot.lockedComposerIntent &&
    isMainIntentShortcutAllowedInMainMode(
      input.snapshot.lockedComposerIntent,
      mainModeKey,
    )
      ? input.snapshot.lockedComposerIntent
      : null;
  const modeIntent: ResolvedRunIntent | null = null;
  const resolvedIntent: ResolvedRunIntent | null = mainDebugShortcut
    ? "plan"
    : lockedComposerIntent || mainIntentShortcut?.intent || modeIntent;
  if (!resolvedIntent) return { subagentPreference };

  const semanticInput = mainDebugShortcut
    ? mainDebugShortcut.rest
    : mainIntentShortcut
      ? mainIntentShortcut.rest
      : input.text;
  const turnTitle = mainDebugShortcut
    ? "MDEBUG：用户反馈自修复"
    : buildLocalTurnTitle(semanticInput, resolvedIntent, input.language);
  const intentSummary = mainDebugShortcut
    ? "MDEBUG：用户反馈自修复"
    : buildRunIntentSummary({
        input: semanticInput,
        intent: resolvedIntent,
        language: input.language,
        reason: input.language === "en"
          ? "The user explicitly selected this Composer intent or workspace mode before submission."
          : "用户已在发送前明确选择本回合意图或工作区模式。",
      });

  return {
    subagentPreference,
    ...(mainModeKey === "main_mode" && !mainDebugShortcut
      ? { explicitIntent: resolvedIntent }
      : { resolvedIntent, runtimeIntentOverride: resolvedIntent, skipIntentResolution: true }),
    turnTitle,
    intentSummary,
  };
}

/**
 * Shared production Composer ingress. UI and conformance callers provide the
 * same immutable submit snapshots; durable admission still happens only in
 * the store's acceptWorkspaceInstruction implementation.
 */
export function acceptWorkspaceComposerInstruction<TAcceptance>(
  input: WorkspaceComposerInstructionAdmissionInput<TAcceptance>,
): Promise<TAcceptance> {
  const request = parseCollaborationCommand(input.text);
  const text = request ?? input.text;
  const collaborate = request !== null || input.intentSnapshot?.sessionCollaboration === true;
  const hints = input.intentSnapshot
    ? buildWorkspaceComposerIntentDispatchHints({
        text,
        language: input.language,
        snapshot: input.intentSnapshot,
      })
    : undefined;
  // A restored or programmatic snapshot may predate the mutually exclusive
  // chips. Preserve explicit planning without starting an execution batch.
  const plan = hints?.explicitIntent === "plan" || hints?.resolvedIntent === "plan" ||
    parseMainIntentShortcutForMode(text, input.intentSnapshot?.mainModeKey ?? "main_mode")?.intent === "plan";
  const dispatchHints = collaborate && !plan ? { ...hints, sessionCollaboration: true } : hints;
  return input.acceptWorkspaceInstruction({
    text: resolveComposerSubmissionText(text, input.intentSnapshot, input.language),
    ...(input.images?.length ? { images: [...input.images] } : {}),
    contextMentions: [...input.payloadSnapshot.contextMentions],
    attachedFiles: input.payloadSnapshot.attachedFiles.map((file) => ({ ...file })),
    knowledgeReferences: (input.payloadSnapshot.knowledgeReferences || []).map(reference => ({ ...reference })),
    source: "composer",
    ...(dispatchHints ? { dispatchHints: input.intentSnapshot?.fromHistory
      ? { ...dispatchHints, fromHistory: true,
          ...(input.intentSnapshot.editedTurnId ? { editedTurnId: input.intentSnapshot.editedTurnId } : {}) }
      : dispatchHints } : {}),
  });
}
