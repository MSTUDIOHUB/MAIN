import {
  createCanvasNodeId,
  type CanvasTableColumn,
  type CanvasTableEditMode,
  type CanvasTableNode,
  type CanvasTableRow,
} from "./canvasBoard";
import { readFile, writeFile } from "./ipc";

export interface CanvasTableData {
  columns: CanvasTableColumn[];
  rows: CanvasTableRow[];
}

export interface CanvasAiTableOutput extends CanvasTableData {
  title?: string;
}

type TableShape = Pick<CanvasTableNode, "columns" | "rows">;

export interface CanvasTableFileDeps {
  readFile: (path: string, workspace?: string) => Promise<string>;
  writeFile: (path: string, content: string, workspace?: string) => Promise<void>;
}

// ── helpers ─────────────────────────────────────────────────────────

function uniqueColumnNames(columns: readonly CanvasTableColumn[]): string[] {
  const used = new Set<string>();
  return columns.map((column, index) => {
    const base = column.name.trim() || `Column ${index + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function buildTable(names: readonly string[], matrix: readonly (readonly unknown[])[], existing?: TableShape): CanvasTableData {
  const reuse = new Map<string, CanvasTableColumn>();
  for (const column of existing?.columns ?? []) if (!reuse.has(column.name)) reuse.set(column.name, column);
  const used = new Set<string>();
  const columns: CanvasTableColumn[] = names.map((raw, index) => {
    const base = raw.trim() || `Column ${index + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base} (${n})`;
    used.add(name);
    const previous = reuse.get(name);
    return previous
      ? { ...previous }
      : { id: createCanvasNodeId(), name, type: "text" as const };
  });
  const rows: CanvasTableRow[] = matrix.map(values => ({
    id: createCanvasNodeId(),
    cells: Object.fromEntries(columns.map((column, index) => [column.id, cellText(values[index])])),
  }));
  return { columns, rows };
}

function recordsToMatrix(records: readonly Record<string, unknown>[]): { names: string[]; matrix: unknown[][] } {
  const names: string[] = [];
  for (const record of records) for (const key of Object.keys(record)) if (!names.includes(key)) names.push(key);
  return { names, matrix: records.map(record => names.map(name => record[name])) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── export ──────────────────────────────────────────────────────────

export function tableToRecords(table: TableShape): Array<Record<string, string>> {
  const names = uniqueColumnNames(table.columns);
  return table.rows.map(row =>
    Object.fromEntries(table.columns.map((column, index) => [names[index], row.cells[column.id] ?? ""])));
}

export function tableToJson(table: TableShape): string {
  return JSON.stringify(tableToRecords(table), null, 2);
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function tableToCsv(table: TableShape): string {
  const names = uniqueColumnNames(table.columns);
  const lines = [names.map(csvField).join(",")];
  for (const row of table.rows) lines.push(table.columns.map(column => csvField(row.cells[column.id] ?? "")).join(","));
  return lines.join("\r\n");
}

function mdCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

export function tableToMarkdown(table: TableShape): string {
  const names = uniqueColumnNames(table.columns);
  if (!names.length) return "";
  const lines = [
    `| ${names.map(mdCell).join(" | ")} |`,
    `| ${names.map(() => "---").join(" | ")} |`,
  ];
  for (const row of table.rows) {
    lines.push(`| ${table.columns.map(column => mdCell(row.cells[column.id] ?? "")).join(" | ")} |`);
  }
  return lines.join("\n");
}

// ── import ──────────────────────────────────────────────────────────

function parseDelimited(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStarted = false;
  const endField = () => { record.push(field); field = ""; fieldStarted = false; };
  const endRecord = () => { endField(); records.push(record); record = []; };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += char;
    } else if (char === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (char === delimiter) {
      endField();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      endRecord();
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (fieldStarted || field || record.length) endRecord();
  return records;
}

function detectDelimiter(text: string): string {
  let firstLine = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (!quoted && (char === "\n" || char === "\r")) break;
    firstLine += char;
  }
  const tabs = firstLine.split("\t").length - 1;
  const commas = firstLine.split(",").length - 1;
  return tabs > 0 && tabs >= commas ? "\t" : ",";
}

export function parseCsvToTableData(text: string, existing?: TableShape): CanvasTableData {
  const source = text.replace(/^\uFEFF/, "");
  const records = parseDelimited(source, detectDelimiter(source))
    .filter(record => record.some(value => value !== ""));
  if (!records.length) return buildTable([], [], existing);
  const [header, ...body] = records;
  const width = Math.max(header.length, ...body.map(record => record.length));
  const names = Array.from({ length: width }, (_, index) => header[index] ?? "");
  return buildTable(names, body, existing);
}

function tableFromParsedJson(value: unknown, existing?: TableShape): (CanvasAiTableOutput) | null {
  if (Array.isArray(value)) {
    if (value.every(isPlainObject)) {
      const { names, matrix } = recordsToMatrix(value as Record<string, unknown>[]);
      return buildTable(names, matrix, existing);
    }
    if (value.length && value.every(Array.isArray)) {
      const [header, ...body] = value as unknown[][];
      return buildTable(header.map(cellText), body, existing);
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : undefined;
  const withTitle = (data: CanvasTableData): CanvasAiTableOutput => (title ? { title, ...data } : data);
  const rows = value.rows ?? value.data ?? value.records;
  if (!Array.isArray(rows)) return null;
  if (Array.isArray(value.columns)) {
    const names = value.columns.map(column =>
      isPlainObject(column) ? cellText(column.name ?? column.id ?? column.title) : cellText(column));
    if (rows.every(Array.isArray)) return withTitle(buildTable(names, rows as unknown[][], existing));
    if (rows.every(isPlainObject)) {
      return withTitle(buildTable(names, (rows as Record<string, unknown>[]).map(row => names.map(name => row[name])), existing));
    }
    return null;
  }
  if (rows.every(isPlainObject)) {
    const { names, matrix } = recordsToMatrix(rows as Record<string, unknown>[]);
    return withTitle(buildTable(names, matrix, existing));
  }
  if (existing?.columns.length && rows.every(Array.isArray)) {
    return withTitle(buildTable(existing.columns.map(column => column.name), rows as unknown[][], existing));
  }
  return null;
}

export function parseJsonToTableData(text: string, existing?: TableShape): CanvasTableData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Invalid JSON table data: ${error instanceof Error ? error.message : String(error)}`);
  }
  const table = tableFromParsedJson(parsed, existing);
  if (!table) throw new Error("JSON must be an array of objects or {columns, rows}.");
  return { columns: table.columns, rows: table.rows };
}

function stripCodeFences(text: string): string {
  const fenced = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/g;
  const blocks = [...text.matchAll(fenced)].map(match => match[1].trim()).filter(Boolean);
  return blocks.length ? blocks.join("\n") : text.replace(/```[a-zA-Z0-9_-]*/g, "");
}

function* jsonCandidates(text: string): Generator<unknown> {
  const trimmed = text.trim();
  try { yield JSON.parse(trimmed); } catch { /* scan below */ }
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) {
        if (char === "\\") i += 1; else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === open) depth += 1;
      else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          try { yield JSON.parse(text.slice(start, i + 1)); } catch { /* try next start */ }
          break;
        }
      }
    }
  }
}

function splitMarkdownRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "\\" && body[i + 1] === "|") { cell += "|"; i += 1; } else if (body[i] === "|") { cells.push(cell.trim()); cell = ""; } else cell += body[i];
  }
  cells.push(cell.trim());
  return cells.map(value => value.replace(/<br\s*\/?>/gi, "\n"));
}

function parseMarkdownTable(text: string, existing?: TableShape): CanvasTableData | null {
  const lines = text.split(/\r?\n/);
  const separator = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!lines[i].includes("|") || !separator.test(lines[i + 1]) || !lines[i + 1].includes("-")) continue;
    const header = splitMarkdownRow(lines[i]);
    const body: string[][] = [];
    for (let j = i + 2; j < lines.length && lines[j].includes("|"); j += 1) body.push(splitMarkdownRow(lines[j]));
    return buildTable(header, body, existing);
  }
  return null;
}

/** Parses a model reply into table data; accepts JSON (fenced or embedded) or a GFM table. */
export function parseAiTableOutput(rawText: string, existing?: TableShape): CanvasAiTableOutput {
  const text = stripCodeFences(rawText ?? "");
  for (const candidate of jsonCandidates(text)) {
    const table = tableFromParsedJson(candidate, existing);
    if (table) return table;
  }
  const markdown = parseMarkdownTable(text, existing);
  if (markdown) return markdown;
  const preview = text.trim().replace(/\s+/g, " ").slice(0, 120);
  throw new Error(
    `Could not parse the model output as a table. Expected JSON {"title","columns":[...],"rows":[[...]]}, ` +
    `an array of objects, or a Markdown table.${preview ? ` Received: ${preview}` : " The output was empty."}`,
  );
}

/** Appends only newly parsed rows, preserving existing columns and rows untouched. */
export function mergeTableAppendRows(existing: TableShape, rawText: string): CanvasAiTableOutput {
  const parsed = parseAiTableOutput(rawText, existing);
  const existingCols = existing.columns.map(col => ({ ...col }));
  const colIndexByName = new Map<string, number>();
  parsed.columns.forEach((col, idx) => {
    colIndexByName.set(col.name.trim().toLowerCase(), idx);
  });
  const positional = parsed.columns.length === existingCols.length;
  const appended: CanvasTableRow[] = parsed.rows.map(row => {
    const cells: Record<string, string> = {};
    existingCols.forEach((col, idx) => {
      const matchedIdx = colIndexByName.get(col.name.trim().toLowerCase());
      const srcCol = matchedIdx !== undefined ? parsed.columns[matchedIdx] : (positional ? parsed.columns[idx] : undefined);
      cells[col.id] = srcCol ? (row.cells[srcCol.id] ?? "") : "";
    });
    return { id: createCanvasNodeId(), cells };
  });
  return {
    ...(parsed.title ? { title: parsed.title } : {}),
    columns: existingCols,
    rows: [...existing.rows.map(row => ({ id: row.id, cells: { ...row.cells } })), ...appended],
  };
}

/** Fills ONLY blank/whitespace cells in existing rows; never overwrites non-empty values. */
export function mergeTableFillEmpty(existing: TableShape, rawText: string): CanvasAiTableOutput {
  const text = stripCodeFences(rawText ?? "");
  const cols = existing.columns.map(col => ({ ...col }));
  const colByLower = new Map<string, CanvasTableColumn>();
  for (const col of cols) colByLower.set(col.name.trim().toLowerCase(), col);
  const rows = existing.rows.map(row => ({ id: row.id, cells: { ...row.cells } }));

  for (const candidate of jsonCandidates(text)) {
    if (isPlainObject(candidate) && Array.isArray(candidate.updates)) {
      for (const entry of candidate.updates) {
        if (!isPlainObject(entry)) continue;
        const rowIdx = Number(entry.row ?? entry.rowIndex ?? entry.index);
        const values = isPlainObject(entry.values) ? entry.values : (isPlainObject(entry.cells) ? entry.cells : null);
        if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx >= rows.length || !values) continue;
        const row = rows[rowIdx];
        for (const [k, v] of Object.entries(values)) {
          const col = colByLower.get(k.trim().toLowerCase());
          if (!col) continue;
          if (!row.cells[col.id]?.trim()) {
            const nextVal = cellText(v);
            if (nextVal.trim()) row.cells[col.id] = nextVal;
          }
        }
      }
      return { columns: cols, rows };
    }
  }

  const parsed = parseAiTableOutput(rawText, existing);
  const parsedByLower = new Map<string, CanvasTableColumn>();
  for (const col of parsed.columns) parsedByLower.set(col.name.trim().toLowerCase(), col);
  for (let i = 0; i < Math.min(rows.length, parsed.rows.length); i += 1) {
    const targetRow = rows[i];
    const sourceRow = parsed.rows[i];
    for (const col of cols) {
      if (targetRow.cells[col.id]?.trim()) continue;
      const srcCol = parsedByLower.get(col.name.trim().toLowerCase());
      if (!srcCol) continue;
      const nextVal = sourceRow.cells[srcCol.id] ?? "";
      if (nextVal.trim()) targetRow.cells[col.id] = nextVal;
    }
  }
  return { columns: cols, rows };
}

/** Appends one or more new columns while keeping all existing columns and cells untouched. */
export function mergeTableAddColumn(existing: TableShape, rawText: string): CanvasAiTableOutput {
  const text = stripCodeFences(rawText ?? "");
  const cols = existing.columns.map(col => ({ ...col }));
  const existingNames = new Set(cols.map(col => col.name.trim().toLowerCase()));
  const rows = existing.rows.map(row => ({ id: row.id, cells: { ...row.cells } }));

  for (const candidate of jsonCandidates(text)) {
    if (isPlainObject(candidate) && typeof candidate.column === "string" && candidate.column.trim() && Array.isArray(candidate.values)) {
      const colName = candidate.column.trim();
      const newCol: CanvasTableColumn = { id: createCanvasNodeId(), name: colName, type: "text" };
      cols.push(newCol);
      for (let i = 0; i < rows.length; i += 1) {
        rows[i].cells[newCol.id] = cellText(candidate.values[i]);
      }
      return { columns: cols, rows };
    }
  }

  const parsed = parseAiTableOutput(rawText, existing);
  const newCols = parsed.columns.filter(col => !existingNames.has(col.name.trim().toLowerCase()));
  if (!newCols.length) {
    throw new Error("Model output did not include a new column to append.");
  }
  for (const srcCol of newCols) {
    const newCol: CanvasTableColumn = { id: createCanvasNodeId(), name: srcCol.name, type: "text" };
    cols.push(newCol);
    for (let i = 0; i < rows.length; i += 1) {
      rows[i].cells[newCol.id] = parsed.rows[i]?.cells[srcCol.id] ?? "";
    }
  }
  return { columns: cols, rows };
}

export function applyTableAiOutput(
  existing: TableShape,
  rawText: string,
  mode: CanvasTableEditMode = "replace",
): CanvasAiTableOutput {
  if (mode === "append-rows") return mergeTableAppendRows(existing, rawText);
  if (mode === "fill-empty") return mergeTableFillEmpty(existing, rawText);
  if (mode === "add-column") return mergeTableAddColumn(existing, rawText);
  return parseAiTableOutput(rawText, existing);
}

// ── workspace file binding ──────────────────────────────────────────

export async function syncTableToWorkspaceFile(
  table: CanvasTableNode,
  workspace: string,
  deps?: Pick<CanvasTableFileDeps, "writeFile">,
): Promise<number> {
  const binding = table.binding;
  if (!binding) throw new Error("This table is not bound to a workspace file.");
  if (!workspace) throw new Error("A workspace is required to sync a table file.");
  const write = deps?.writeFile ?? writeFile;
  const content = binding.format === "csv" ? tableToCsv(table) : tableToJson(table);
  await write(binding.path, content, workspace);
  return Date.now();
}

export async function reloadTableFromWorkspaceFile(
  table: CanvasTableNode,
  workspace: string,
  deps?: Pick<CanvasTableFileDeps, "readFile">,
): Promise<CanvasTableData> {
  const binding = table.binding;
  if (!binding) throw new Error("This table is not bound to a workspace file.");
  if (!workspace) throw new Error("A workspace is required to reload a table file.");
  const read = deps?.readFile ?? readFile;
  const content = await read(binding.path, workspace);
  return binding.format === "csv" ? parseCsvToTableData(content, table) : parseJsonToTableData(content, table);
}
