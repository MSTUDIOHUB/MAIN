export const RESERVED_READ_RECEIPT_UNAVAILABLE = "reserved_read_receipt_unavailable";

/** A settled provider pair can represent a canceled dependency, not an
 * attempted tool action. Keep this distinction in every ledger consumer. */
export function isRuntimeV2UnexecutedToolReceipt<T extends {
  readonly type: string;
  readonly failureReasonCode?: string;
}>(event: T): event is Extract<T, { readonly type: "tool.completed" }> & {
  readonly failureReasonCode: "provider_batch_predecessor_failed" | "provider_batch_predecessor_unsettled" |
    "browser_runtime_unavailable" | "browser_service_not_ready" | "unity_project_fragment" |
    typeof RESERVED_READ_RECEIPT_UNAVAILABLE;
} {
  return event.type === "tool.completed" &&
    (event.failureReasonCode === "provider_batch_predecessor_failed" ||
      event.failureReasonCode === "provider_batch_predecessor_unsettled" ||
      event.failureReasonCode === "browser_runtime_unavailable" ||
      event.failureReasonCode === "browser_service_not_ready" ||
      event.failureReasonCode === "unity_project_fragment" ||
      event.failureReasonCode === RESERVED_READ_RECEIPT_UNAVAILABLE);
}
