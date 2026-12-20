// Shared by the desktop and web questionnaire. Keep native runtime imports out of this contract.
import type { UserQuestionnaire } from "./userQuestions";

export const ACTION_REQUEST_SCHEMA_VERSION = 1 as const;

export type ActionRequestKind =
  | "tool_permission"
  | "plan_review"
  | "user_choice";

export type ActionRequestStatus = "pending" | "resolved" | "cancelled" | "stale";

export interface ActionRequestBase {
  schemaVersion: typeof ACTION_REQUEST_SCHEMA_VERSION;
  requestId: string;
  kind: ActionRequestKind;
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId?: string | null;
  title: string;
  status: ActionRequestStatus;
  createdAt: number;
  resolvedAt?: number | null;
}

export interface UserChoiceActionRequest extends ActionRequestBase {
  kind: "user_choice";
  readonly question?: string;
  readonly questionnaire?: UserQuestionnaire;
  readonly verification?: {
    readonly verified: string;
    readonly pending: string;
    readonly next: string;
  };
  executionBlocker?: { readonly sessionEpoch: string };
  optionValues: string[];
  allowCustomReply: boolean;
}

/** Durable identity stored with an awaiting-choice assistant block. */
export type UserChoiceResolutionIdentity = Pick<
  UserChoiceActionRequest,
  "sessionKey" | "turnId" | "runId" | "requestId" | "parentRunId" | "optionValues" | "allowCustomReply" | "status" | "executionBlocker" | "questionnaire"
>;

export function toUserChoiceResolutionIdentity(
  request: UserChoiceActionRequest,
): UserChoiceResolutionIdentity {
  return {
    sessionKey: request.sessionKey,
    turnId: request.turnId,
    runId: request.runId,
    requestId: request.requestId,
    parentRunId: request.parentRunId || null,
    optionValues: [...request.optionValues],
    allowCustomReply: request.allowCustomReply,
    status: request.status,
    ...(request.questionnaire ? { questionnaire: structuredClone(request.questionnaire) } : {}),
    ...(request.executionBlocker ? { executionBlocker: request.executionBlocker } : {}),
  };
}
