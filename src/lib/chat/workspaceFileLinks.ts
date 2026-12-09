import {
  getFilePreviewExtension,
  IMAGE_FILE_EXTENSIONS,
  OFFICE_FILE_EXTENSIONS,
  UNSUPPORTED_BINARY_FILE_EXTENSIONS,
} from "../filePreviewStrategy";
import { isAbsoluteWorkspacePath, relativizeToWorkspacePath } from "../workspacePaths";

const FILE_EXTENSIONS = new Set([
  "anim", "asmdef", "asmref", "asset", "bat", "c", "cfg", "cjs", "cmake",
  "compute", "conf", "controller", "cpp", "cs", "csproj", "css", "csv", "diff", "editorconfig", "env",
  "ex", "exs", "fish", "fs", "fsproj", "gitattributes", "gitignore", "glsl",
  "go", "gradle", "graphql", "h", "hlsl", "hpp", "htm", "html", "ini", "java",
  "js", "json", "jsonc", "jsx", "kt", "kts", "less", "lock",
  "log", "lua", "mat", "md", "mdx", "meta", "mjs", "mm", "patch", "php",
  "prefab", "properties", "proto", "ps1", "py", "rb", "rs", "sass", "scss",
  "sh", "shader", "shadergraph", "sln", "slnx", "sql", "svg", "svelte", "swift", "tex",
  "toml", "ts", "tsv", "tsx", "txt", "unity", "uss", "uxml", "vue", "xml", "yaml", "yml", "zsh",
  ...IMAGE_FILE_EXTENSIONS, ...OFFICE_FILE_EXTENSIONS, ...UNSUPPORTED_BINARY_FILE_EXTENSIONS,
]);

const WELL_KNOWN_NAMES = new Set([
  ".dockerignore", ".editorconfig", ".env", ".gitattributes", ".gitignore", ".npmrc", ".prettierrc",
  "Dockerfile", "Gemfile", "LICENSE", "Makefile", "Pipfile", "README", "Rakefile",
]);
// These suffixes also occur in code expressions such as process.env and console.log.
const AMBIGUOUS_BARE_EXTENSIONS = new Set(["env", "log", "meta", "properties"]);

const LOCAL_FILE_URI = /^file:\/\/(?:localhost)?(?=\/)/i;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_DRIVE = /^[a-z]:\//i;
const DOMAIN_PATH = /^[\w.-]+\.(?:com|net|org|io|dev|edu|gov|cn|co(?:\.[a-z]{2})?)\//i;
const SHELL_COMMAND = /^(?:sudo|env|cat|cd|git|npm|npx|node|pnpm|yarn|bun|deno|python\d*|ruby|go|cargo|make|bash|zsh|sh|fish|pwsh|rg|grep|ls|cp|mv|rm|dotnet)\s/i;
const LINE_SUFFIX = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?)$/i;
const UNSAFE_PATH_SEGMENT = /(?:^|\/)(?:\.|%2e){2}(?:\/|$)|%(?:2f|5c)/i;
const PROSE_TOKEN = /[^\s`"'<>()[\]{}=*|&,;，、。；！？：：“”‘’【】（）《》〈〉…]+/gu;
const ADJOINING_HAN = /^\p{Script=Han}+(?=[a-z\d_./\\])/iu;
const CHINESE_FILE_ACTION = /(?:检查|查看|查找|打开|核对|定位|引用|参考|参见|读取|修改|修复|更新|编辑|写入|新增|移除|删除|对比|保留|处理|文件是|路径为)$/u;
const CHINESE_PATH_CONNECTOR = /(?:以及|的|和|与|及|从|在|到|见)$/u;
const PROJECT_DIRECTORY = /^(?:assets|docs|lib|packages|projectsettings|scripts|src(?:-tauri)?|tests?)[/\\]/i;

export interface WorkspaceFileLink {
  path: string;
  label: string;
  line?: number;
  column?: number;
}

export function parseWorkspaceFileLink(
  text: string,
  workspace: string,
  { href = false }: { href?: boolean } = {},
): WorkspaceFileLink | null {
  if (!workspace.trim()) return null;
  const source = text.trim();
  if (!source || (!href && SHELL_COMMAND.test(source))) return null;

  const lineSuffix = LINE_SUFFIX.exec(source);
  let path = lineSuffix ? source.slice(0, lineSuffix.index) : source;
  const fileUri = LOCAL_FILE_URI.test(path);
  if (fileUri) path = path.replace(LOCAL_FILE_URI, "").replace(/^\/(?=[a-z]:\/)/i, "");
  if (fileUri || href) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }

  path = path.replace(/\\/g, "/");
  if (!path || /[\u0000-\u001f\u007f<>"`|*?&#;]/.test(path) || /[\/$]$/.test(path) ||
      /^(?:~|\$)/.test(path) || UNSAFE_PATH_SEGMENT.test(path)) return null;
  if ((URL_SCHEME.test(path) && !WINDOWS_DRIVE.test(path)) || /^\/\//.test(path) ||
      (!href && DOMAIN_PATH.test(path))) return null;

  const absolute = isAbsoluteWorkspacePath(path);
  if (absolute) {
    const root = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!isAbsoluteWorkspacePath(workspace)) return null;
    if (WINDOWS_DRIVE.test(path)) {
      if (!path.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return null;
      path = path.slice(root.length + 1);
    } else {
      const relative = relativizeToWorkspacePath(path, workspace.trim());
      if (relative === path && root !== "") return null;
      path = root === "" ? path.replace(/^\/+/, "") : relative;
    }
  }

  if (path.includes(":")) return null;
  path = path.split("/").filter(part => part !== "" && part !== ".").join("/");
  const label = path.split("/").pop() || "";
  const extension = getFilePreviewExtension(label);
  const qualified = absolute || path.includes("/");
  if (!href && !qualified && label.includes("@")) return null;
  const knownExtension = FILE_EXTENSIONS.has(extension) &&
    (qualified || href || !AMBIGUOUS_BARE_EXTENSIONS.has(extension));
  if (!label || !WELL_KNOWN_NAMES.has(label) && !knownExtension &&
      !(qualified && (href || /^[a-z]{1,12}$/.test(extension)))) return null;

  const line = Number(lineSuffix?.[1] || lineSuffix?.[3]);
  const column = Number(lineSuffix?.[2] || lineSuffix?.[4]);
  return {
    path,
    label,
    ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    ...(Number.isSafeInteger(column) && column > 0 && Number.isSafeInteger(line) && line > 0 ? { column } : {}),
  };
}

export function findWorkspaceFileLinks(text: string, workspace: string): Array<WorkspaceFileLink & { start: number; end: number }> {
  const links: Array<WorkspaceFileLink & { start: number; end: number }> = [];
  for (const match of text.matchAll(PROSE_TOKEN)) {
    const start = match.index!;
    const token = match[0].replace(/[.:!?]+$/, "");
    const end = start + token.length;
    const after = text.slice(end, end + 2);
    if (/^[([]|^\?\w/.test(after) || /[@=]/.test(text.charAt(start - 1))) continue;

    // Prose can adjoin a path without a space. Keep mixed-language filenames
    // intact unless the prefix reads like an action or introduces a project path.
    const prefix = ADJOINING_HAN.exec(token)?.[0];
    if (prefix) {
      const remainder = token.slice(prefix.length);
      if (CHINESE_FILE_ACTION.test(prefix) || CHINESE_PATH_CONNECTOR.test(prefix) && PROJECT_DIRECTORY.test(remainder)) {
        const link = parseWorkspaceFileLink(remainder, workspace);
        if (link) {
          links.push({ ...link, start: start + prefix.length, end });
          continue;
        }
      }
    }

    const link = parseWorkspaceFileLink(token, workspace);
    if (link) links.push({ ...link, start, end });
  }
  return links;
}
