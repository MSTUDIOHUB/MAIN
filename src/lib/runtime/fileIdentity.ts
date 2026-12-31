import { normalizeValidationReceiptPath } from "../validationContract";

/** File receipts can include external targets. Only strip the actual workspace
 * prefix, so /other/src/a.js can never supply evidence for src/a.js. This
 * function identifies a receipt and grants no permission to access its path. */
export function normalizeRuntimeV2FileIdentity(value: unknown, workspace?: string): string | null {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f]/.test(value)) return null;
  const path = normalizeValidationReceiptPath(value, workspace);
  return !path || path === "." || path.endsWith("/") ? null : path;
}

export function sameRuntimeV2File(left: string, right: string, workspace?: string): boolean {
  const target = normalizeRuntimeV2FileIdentity(left, workspace);
  return target !== null && target === normalizeRuntimeV2FileIdentity(right, workspace);
}
