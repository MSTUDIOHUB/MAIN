import { getFilePreviewStrategy, isPreviewImage } from "./filePreviewStrategy";

export const MAX_TABLE_PREVIEW_ROWS = 80;
const MAX_TABLE_PREVIEW_COLUMNS = 24;
export type FileCategory = "markdown" | "image" | "binary" | "json" | "table" | "config" | "unity" | "code";

const EXT_LANG_MAP: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  html: "html", htm: "html", css: "css", scss: "scss", sass: "sass", less: "less",
  vue: "html", svelte: "html",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
  cs: "csharp", csx: "csharp", csproj: "xml",
  rs: "rust", go: "go", zig: "zig",
  java: "java", kt: "kotlin", kts: "kotlin", scala: "scala",
  py: "python", pyw: "python", rb: "ruby", php: "php",
  swift: "swift", dart: "dart", lua: "lua",
  r: "r", R: "r",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  ps1: "powershell", psm1: "powershell",
  clj: "clojure", cljs: "clojure", hs: "haskell", ml: "ocaml", ex: "elixir", exs: "elixir", erl: "erlang",
  json: "json", jsonc: "json",
  yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "ini", cfg: "ini", conf: "ini", env: "bash",
  xml: "xml", svg: "xml", xsl: "xml", xslt: "xml",
  sql: "sql", graphql: "graphql", gql: "graphql",
  prisma: "prisma",
  shader: "hlsl", hlsl: "hlsl", compute: "hlsl", cginc: "hlsl",
  md: "markdown", mdx: "mdx",
  tex: "latex",
  cmake: "cmake", makefile: "makefile",
  dockerfile: "docker", gradle: "groovy",
  proto: "protobuf", tf: "hcl", hcl: "hcl",
  asset: "yaml", prefab: "yaml", meta: "yaml", unity: "yaml",
  gitignore: "bash", editorconfig: "ini",
  lock: "json",
};

const JSON_EXTS = new Set(["json", "jsonc"]);
const TABLE_EXTS = new Set(["csv", "tsv"]);
const UNITY_EXTS = new Set(["asset", "prefab", "meta", "unity"]);
const CONFIG_EXTS = new Set(["yaml", "yml", "toml", "ini", "cfg", "conf", "env", "xml", "svg", "editorconfig"]);

export function getFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function getFileExtension(path: string): string {
  const fileName = getFileName(path);
  const lowerName = fileName.toLowerCase();
  if (lowerName.startsWith(".") && !lowerName.includes(".", 1)) return lowerName.slice(1);
  const dotIdx = lowerName.lastIndexOf(".");
  return dotIdx === -1 ? "" : lowerName.slice(dotIdx + 1);
}

export function getLanguageFromPath(path: string): string {
  const fileName = getFileName(path);
  if (fileName.startsWith(".") && !fileName.includes(".", 1)) {
    const name = fileName.slice(1).toLowerCase();
    if (EXT_LANG_MAP[name]) return EXT_LANG_MAP[name];
    return "text";
  }

  const lowerName = fileName.toLowerCase();
  if (lowerName === "dockerfile" || lowerName.startsWith("dockerfile.")) return "docker";
  if (lowerName === "makefile" || lowerName === "gnumakefile") return "makefile";
  if (lowerName === "cmakelists.txt" || lowerName.endsWith(".cmake")) return "cmake";
  if (lowerName === "vite.config.ts" || lowerName === "vite.config.js") return "typescript";
  if (lowerName === "tsconfig.json" || lowerName === "tsconfig.node.json") return "json";
  if (lowerName === "package.json" || lowerName === "package-lock.json") return "json";

  const ext = getFileExtension(path);
  if (!ext) return "text";
  return EXT_LANG_MAP[ext] || "text";
}

export function getFileCategory(path: string): FileCategory {
  if (/\.(md|mdx)$/i.test(path)) return "markdown";
  if (isPreviewImage(path)) return "image";
  if (getFilePreviewStrategy({ path }).mode === "externalOnly") return "binary";
  const ext = getFileExtension(path);
  if (JSON_EXTS.has(ext)) return "json";
  if (TABLE_EXTS.has(ext)) return "table";
  if (UNITY_EXTS.has(ext)) return "unity";
  if (CONFIG_EXTS.has(ext)) return "config";
  return "code";
}

export function looksBinary(content: string): boolean {
  if (!content) return false;
  const sample = content.slice(0, 8192);
  let nonPrintable = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code === 0) return true;
    if (code < 8 || (code >= 14 && code < 32 && code !== 10 && code !== 13 && code !== 27)) {
      nonPrintable++;
    }
  }
  return nonPrintable / sample.length > 0.1;
}

function stripJsonComments(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }

    if (ch === "\"") {
      inString = true;
      output += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++;
      if (i < input.length) output += input[i];
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 1;
      continue;
    }

    output += ch;
  }

  return output;
}

function stripJsonTrailingCommas(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }

    if (ch === "\"") {
      inString = true;
      output += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === "}" || input[j] === "]") continue;
    }

    output += ch;
  }

  return output;
}

export function getJsonPreview(content: string, path: string): { text: string; error: string | null } {
  if (!content.trim()) return { text: "", error: null };

  const candidates = getFileExtension(path) === "jsonc"
    ? [stripJsonTrailingCommas(stripJsonComments(content)), content]
    : [content, stripJsonTrailingCommas(stripJsonComments(content))];

  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return { text: JSON.stringify(JSON.parse(candidate), null, 2), error: null };
    } catch (error) {
      lastError = error;
    }
  }

  return {
    text: content,
    error: lastError instanceof Error ? lastError.message : String(lastError || "Invalid JSON"),
  };
}

function parseDelimitedRows(content: string, delimiter: string, maxRows: number): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  const pushRow = () => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = "";
  };

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1];

    if (inQuotes) {
      if (ch === "\"" && next === "\"") {
        cell += "\"";
        i += 1;
      } else if (ch === "\"") {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === "\"" && cell.length === 0) {
      inQuotes = true;
      continue;
    }

    if (ch === delimiter) {
      row.push(cell);
      cell = "";
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      pushRow();
      if (ch === "\r" && next === "\n") i += 1;
      if (rows.length >= maxRows) return { rows, truncated: i < content.length - 1 };
      continue;
    }

    cell += ch;
  }

  if (cell.length > 0 || row.length > 0) pushRow();
  return { rows, truncated: false };
}

export function getTablePreview(content: string, path: string) {
  const delimiter = getFileExtension(path) === "tsv" ? "\t" : ",";
  const parsed = parseDelimitedRows(content, delimiter, MAX_TABLE_PREVIEW_ROWS + 1);
  const meaningfulRows = parsed.rows.filter((row) => row.some((cell) => cell.length > 0));
  if (meaningfulRows.length === 0) {
    return { headers: [], rows: [], hiddenColumns: 0, truncated: false, delimiterLabel: delimiter === "\t" ? "TSV" : "CSV" };
  }

  const columnCount = Math.min(
    MAX_TABLE_PREVIEW_COLUMNS,
    Math.max(...meaningfulRows.map((row) => row.length)),
  );
  const headers = Array.from({ length: columnCount }, (_, index) => {
    const value = meaningfulRows[0]?.[index]?.trim();
    return value || `Column ${index + 1}`;
  });
  const rows = meaningfulRows.slice(1, MAX_TABLE_PREVIEW_ROWS + 1).map((sourceRow) =>
    Array.from({ length: columnCount }, (_, index) => sourceRow[index] ?? ""),
  );

  return {
    headers,
    rows,
    hiddenColumns: Math.max(0, Math.max(...meaningfulRows.map((row) => row.length)) - columnCount),
    truncated: parsed.truncated || meaningfulRows.length > MAX_TABLE_PREVIEW_ROWS + 1,
    delimiterLabel: delimiter === "\t" ? "TSV" : "CSV",
  };
}
