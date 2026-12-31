export interface RuntimeV2ProviderRecoveryPressure {
  readonly schemaVersion: "runtime-v2-provider-recovery.v1";
  readonly reason:
    | "repeated_action_rejected"
    | "empty_response"
    | "non_actionable_response"
    | "provider_response_rejected"
    | "tool_execution_failed"
    | "provider_request_failed"
    | "output_truncated"
    | "non_novel_evidence";
  readonly occurrence: number;
  readonly stage: "reconsider" | "reframe" | "alternative";
  /** Same held public response on the last two decisions, with no intervening work. */
  readonly repeatedWithheldReply?: true;
}

export interface RuntimeV2ProviderRecoveryWindow {
  readonly pressure: RuntimeV2ProviderRecoveryPressure;
  /** Time of the first uninterrupted non-actionable provider decision. */
  readonly startedAt: number;
}
