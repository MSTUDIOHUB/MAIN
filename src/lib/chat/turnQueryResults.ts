import type { RuntimeV2Event } from "../runtime-v2/events";

export interface TurnQueryResult {
  id: string;
  name: string;
  rows: string[][];
}

/** Use only complete, bounded receipts from this turn. No file re-read, SQL
 * execution, or guess at the rows missing from a truncated model receipt. */
export function turnQueryResults(events: readonly RuntimeV2Event[]): TurnQueryResult[] {
  const results: TurnQueryResult[] = [];
  for (const event of events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded" ||
        event.presentation?.toolName !== "query_tabular_document" ||
        !event.modelContent || event.modelContent.length > 128 * 1024) continue;
    try {
      const value = JSON.parse(event.modelContent);
      const records = value?.rows;
      if (!Array.isArray(records) || !records.length || records.length > 1000 ||
          records.some(row => !row || typeof row !== "object" || Array.isArray(row))) continue;
      const columns = Array.from(new Set(records.flatMap(row => Object.keys(row))));
      if (!columns.length || columns.length > 64 || columns.length * records.length > 20_000) continue;
      const name = String(value.sourceName || event.presentation.target || value.path || "Table").split(/[\\/]/).pop()!;
      const rows = records.map(row => columns.map(key => {
        const cell = Object.prototype.hasOwnProperty.call(row, key) ? row[key] : "";
        return cell == null ? "" : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
      }));
      results.push({ id: event.idempotencyKey, name, rows: [columns, ...rows] });
    } catch { /* Incomplete result. The original tool record remains available. */ }
  }
  return results;
}
