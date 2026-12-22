import type { ActionRequest } from "../actionRequest";
import type { AppConfig } from "../appTypes";
import type { HarnessRunMarker } from "../harnessCrashTelemetry";
import type { PlanLifecycleState } from "../planLifecycle";
import type { PendingRunDecision } from "../runIntent";
import type { RuntimeV2CheckpointMap } from "../runtime-v2/checkpoint";
import type { TaskBlock } from "../taskTypes";
import type {
  ConversationTurn, deriveVisibleConversationTurnStatus, PlanArtifact, PlanExecutionEvidenceEntry,
  PlanExecutionProgressSnapshot, PlanStage, PlanTask,
} from "../workflowModels";

/** Local inputs shared by the live capsule and the paged task list. */
interface RemoteTurnState {
  readonly currentWorkspace: string;
  readonly currentSessionId: number | null;
  readonly sessionsByWorkspace: Readonly<Record<string, readonly { id: number; planLifecycleEpoch?: string }[]>>;
  readonly planLifecycle: Pick<PlanLifecycleState, "sessionKey" | "sessionEpoch" | "planTurnId" | "execution">;
  readonly currentTurnId: string | null;
  readonly conversationTurns: readonly ConversationTurn[];
  readonly taskFlow: readonly TaskBlock[];
  readonly runtimeV2Checkpoints: Readonly<RuntimeV2CheckpointMap>;
  readonly isGenerating: boolean;
  readonly agentStatus: Parameters<typeof deriveVisibleConversationTurnStatus>[0]["agentStatus"];
  readonly isPlanApproved: boolean;
  readonly planStage: PlanStage;
  readonly planTasks: PlanTask[];
  readonly planExecutionEvidenceLedger: PlanExecutionEvidenceEntry[];
  readonly planExecutionProgressSnapshot: PlanExecutionProgressSnapshot | null;
}

export interface RemoteCapsuleState extends RemoteTurnState {
  readonly harnessRunMarker: HarnessRunMarker | null;
  readonly activeActionRequest: ActionRequest | null;
  readonly pendingReviewTaskId: number | null;
  readonly pendingRunDecision: Pick<PendingRunDecision, "turnId"> | null;
  readonly planArtifacts: readonly Pick<PlanArtifact, "kind">[];
}

export interface RemoteTurnTaskState extends RemoteTurnState {
  readonly config: Pick<AppConfig, "reasoningDisplay">;
  readonly runtimeEvents: readonly import("../turnEvents").MainThreadEvent[];
}
