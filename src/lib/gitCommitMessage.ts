import {
  buildAnthropicRequestBody,
  buildCloudHeaders,
  buildCloudMessagesApiUrl,
  buildGeminiRequestForAuthMode,
  buildOpenAiResponsesInputCandidates,
  buildOpenAiResponsesRequestExtras,
  ensureOpenAiChatGptCodexRequestBody,
  extractAnthropicResponseText,
  extractGeminiResponseText,
  extractOpenAiResponsesInstructions,
  extractOpenAiResponseText,
  normalizeCloudAuthMode,
  normalizeCloudProtocol,
  parseOpenAiResponsesSsePayload,
  parseOpenAiResponsesSseText,
  resolveEffectiveCloudApiFormat,
  type ProtocolChatMessage,
} from "./cloudProtocol";
import { buildLineDiff } from "./diff";
import type { GitDiffEntry, GitStatus } from "./ipc";
import { shouldUseRustProxyForLocalProvider } from "./localProviderRouting";
import {
  resolveKimiReasoningEffort,
  supportsOpenAiThinkingToggle,
} from "./openAiChatReplay";

type Language = "zh" | "en";

interface CommitMessageConfig {
  [key: string]: unknown;
  activeProfile?: "local" | "cloud";
  cloudExperimentalLoginEnabled?: boolean;
  local?: {
    provider?: string;
    endpoint?: string;
    model?: string;
    apiKey?: string;
    maxActiveRequests?: number;
  };
  cloud?: {
    protocol?: unknown;
    apiFormat?: unknown;
    provider?: string;
    endpoint?: string;
    model?: string;
    apiKey?: string;
    customHeaders?: string;
    disableResponseStorage?: boolean;
    auth?: {
      mode?: unknown;
      tokenRef?: string;
    };
    maxActiveRequests?: number;
  };
}

export interface GenerateGitCommitMessageParams {
  config: CommitMessageConfig;
  language: Language;
  workspace: string;
  status?: GitStatus | null;
  entries: GitDiffEntry[];
  requestJson?: (request: {
    url: string;
    method: "POST";
    headers: Record<string, string>;
    body: Record<string, unknown>;
    isCloud: boolean;
    provider?: string;
    authMode?: unknown;
    tokenRef?: string;
  }) => Promise<unknown>;
}

export interface GeneratedGitCommitMessage {
  message: string;
  source: "model" | "fallback";
  fallbackReason?: string;
}

const MAX_MANIFEST_FILES = 100;
const MAX_DIFF_FILES = 40;
const DEFAULT_CHUNK_SIZE = 20_000;
const MULTI_FILE_TOTAL_DIFF_BUDGET = 48_000;
const MIN_PER_FILE_DIFF_CHARS = 3_500;
const MAX_ADDED_PREVIEW_LINES = 80;
const MAX_DELETED_PREVIEW_LINES = 25;
const COMMIT_MAX_OUTPUT_TOKENS = 1_200;

const DEFAULT_LOCAL_CHUNK_SUMMARY_CONCURRENCY = 1;
const DEFAULT_BATCHED_LOCAL_CHUNK_SUMMARY_CONCURRENCY = 2;
const DEFAULT_CLOUD_CHUNK_SUMMARY_CONCURRENCY = 3;
const MAX_LOCAL_CHUNK_SUMMARIES = 4;
const MAX_CLOUD_CHUNK_SUMMARIES = 12;

const MAX_FALLBACK_BULLETS = 4;
const MAX_FALLBACK_LABELS = 3;
const COMMIT_SUBJECT_MAX_LENGTH = 72;

const GENERIC_PATH_SEGMENTS = new Set([
  "src",
  "lib",
  "app",
  "apps",
  "packages",
  "package",
  "components",
  "component",
  "modules",
  "module",
  "internal",
  "common",
  "shared",
  "utils",
  "util",
  "helpers",
  "helper",
  "index",
  "main",
]);

interface ModelRequestCapacityPool {
  active: number;
  limit: number;
  waiters: Array<() => void>;
}

const modelRequestCapacityPools = new Map<string, ModelRequestCapacityPool>();

function clampRequestConcurrency(value: unknown, fallback: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(numeric)));
}

export function resolveGitCommitModelRequestConcurrency(config: CommitMessageConfig): number {
  if (config.activeProfile === "cloud") {
    return clampRequestConcurrency(
      config.cloud?.maxActiveRequests,
      DEFAULT_CLOUD_CHUNK_SUMMARY_CONCURRENCY,
      6,
    );
  }

  const provider = String(config.local?.provider || "").trim().toLowerCase();
  const providerDefault = /(?:^|\b)ollama(?:\b|$)/i.test(provider)
    ? DEFAULT_LOCAL_CHUNK_SUMMARY_CONCURRENCY
    : /omlx|lm\s*studio|lmstudio/i.test(provider)
      ? DEFAULT_BATCHED_LOCAL_CHUNK_SUMMARY_CONCURRENCY
      : DEFAULT_LOCAL_CHUNK_SUMMARY_CONCURRENCY;
  return clampRequestConcurrency(config.local?.maxActiveRequests, providerDefault, 4);
}

function getModelRequestCapacityKey(config: CommitMessageConfig): string {
  const isCloud = config.activeProfile === "cloud";
  const active = isCloud ? config.cloud : config.local;
  return [
    isCloud ? "cloud" : "local",
    String(active?.provider || "").trim().toLowerCase(),
    String(active?.endpoint || "").trim().replace(/\/$/, "").toLowerCase(),
    String(active?.model || "").trim().toLowerCase(),
  ].join("\u001f");
}

function drainModelRequestCapacityPool(pool: ModelRequestCapacityPool): void {
  while (pool.active < pool.limit && pool.waiters.length > 0) {
    const resume = pool.waiters.shift();
    if (!resume) break;
    pool.active += 1;
    resume();
  }
}

async function acquireModelRequestCapacity(config: CommitMessageConfig): Promise<() => void> {
  const key = getModelRequestCapacityKey(config);
  const limit = resolveGitCommitModelRequestConcurrency(config);
  const pool = modelRequestCapacityPools.get(key) || { active: 0, limit, waiters: [] };
  pool.limit = limit;
  modelRequestCapacityPools.set(key, pool);

  if (pool.active < pool.limit) {
    pool.active += 1;
  } else {
    await new Promise<void>((resolve) => {
      pool.waiters.push(resolve);
      drainModelRequestCapacityPool(pool);
    });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    pool.active = Math.max(0, pool.active - 1);
    drainModelRequestCapacityPool(pool);
    if (pool.active === 0 && pool.waiters.length === 0) {
      modelRequestCapacityPools.delete(key);
    }
  };
}

async function withModelRequestCapacity<T>(
  config: CommitMessageConfig,
  task: () => Promise<T>,
): Promise<T> {
  const release = await acquireModelRequestCapacity(config);
  try {
    return await task();
  } finally {
    release();
  }
}

function trimToLength(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength).trim();
}

function normalizeEntryPath(rawPath: string): string {
  return String(rawPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function isLowSignalDiffPath(rawPath: string): boolean {
  const normalized = normalizeEntryPath(rawPath).toLowerCase();
  const baseName = normalized.split("/").pop() || normalized;
  if (
    baseName === "package-lock.json" ||
    baseName === "pnpm-lock.yaml" ||
    baseName === "yarn.lock" ||
    baseName === "bun.lock" ||
    baseName === "bun.lockb" ||
    baseName === "cargo.lock" ||
    baseName === "gemfile.lock" ||
    baseName === "poetry.lock" ||
    baseName === "composer.lock"
  ) {
    return true;
  }
  return /\.(?:min\.js|min\.css|map|snap|lock)$/i.test(baseName);
}

function getDiffPriority(entry: GitDiffEntry): number {
  const normalized = normalizeEntryPath(entry.path).toLowerCase();
  if (/^(?:tests?|__tests__|spec)\//i.test(normalized) || /\.(?:test|spec)\.[^./]+$/i.test(normalized)) {
    return 2;
  }
  if (/^(?:docs?)\//i.test(normalized) || /\.md$/i.test(normalized)) {
    return 3;
  }
  if (
    /^(?:src|lib|app|apps|packages|src-tauri|server|client|scripts)\//i.test(normalized) ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|cs|cpp|c|h|hpp|vue|svelte|css|scss|html|json|toml|ya?ml)$/i.test(normalized)
  ) {
    return 1;
  }
  return 4;
}

function getCleanPathStem(rawPath: string): string {
  const normalized = normalizeEntryPath(rawPath);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return "";
  const fileName = segments[segments.length - 1];
  const stem = fileName.replace(/\.(?:[^.]+)$/, "").replace(/\.(?:test|spec)$/i, "");
  if (stem && !GENERIC_PATH_SEGMENTS.has(stem.toLowerCase())) {
    return stem;
  }
  for (let i = segments.length - 2; i >= 0; i--) {
    const seg = segments[i];
    if (!GENERIC_PATH_SEGMENTS.has(seg.toLowerCase())) return seg;
  }
  return stem || fileName;
}

function getCleanAreaLabel(rawPath: string): string {
  const normalized = normalizeEntryPath(rawPath);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 1) {
    return getCleanPathStem(normalized) || normalized;
  }
  const meaningfulDirs = segments.slice(0, -1).filter((seg) => !GENERIC_PATH_SEGMENTS.has(seg.toLowerCase()));
  if (meaningfulDirs.length > 0) {
    return meaningfulDirs[0];
  }
  return getCleanPathStem(normalized) || segments[0];
}

function uniqueOrdered(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function formatLabelList(labels: string[], language: Language): string {
  const shown = labels.slice(0, MAX_FALLBACK_LABELS);
  const remaining = labels.length - shown.length;
  if (shown.length === 0) return language === "zh" ? "项目文件" : "project files";
  if (language === "zh") {
    const joined = shown.join("、");
    return remaining > 0 ? `${joined}等` : joined;
  }
  if (shown.length === 1) return shown[0];
  if (remaining > 0) return `${shown.join(", ")}, and more`;
  if (shown.length === 2) return `${shown[0]} and ${shown[1]}`;
  return `${shown.slice(0, -1).join(", ")}, and ${shown[shown.length - 1]}`;
}

function inferPrimaryTopic(entries: GitDiffEntry[], language: Language): string {
  if (entries.length === 0) return language === "zh" ? "项目文件" : "project files";
  if (entries.length === 1) {
    return getCleanPathStem(entries[0].path) || (language === "zh" ? "项目文件" : "project files");
  }

  const areaCounts = new Map<string, { label: string; count: number }>();
  for (const entry of entries) {
    const area = getCleanAreaLabel(entry.path);
    const key = area.toLowerCase();
    const prev = areaCounts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      areaCounts.set(key, { label: area, count: 1 });
    }
  }
  const rankedAreas = Array.from(areaCounts.values()).sort((a, b) => b.count - a.count);
  if (rankedAreas.length === 1) {
    return rankedAreas[0].label;
  }
  if (rankedAreas.length >= 2 && rankedAreas[0].count / entries.length >= 0.6) {
    return rankedAreas[0].label;
  }

  const topTwo = rankedAreas.slice(0, 2).map((item) => item.label);
  return formatLabelList(topTwo, language);
}

function summarizeStatusBucket(
  action: "added" | "modified" | "deleted" | "renamed",
  entries: GitDiffEntry[],
  language: Language,
): string {
  const stemLabels = uniqueOrdered(entries.map((entry) => getCleanPathStem(entry.path)));
  const areaLabels = uniqueOrdered(entries.map((entry) => getCleanAreaLabel(entry.path)));
  const labels = stemLabels.length <= MAX_FALLBACK_LABELS ? stemLabels : areaLabels;
  const target = formatLabelList(labels, language);

  if (language === "zh") {
    if (action === "added") return `- 新增 ${target} 相关文件`;
    if (action === "deleted") return `- 移除 ${target} 相关文件`;
    if (action === "renamed") return `- 调整 ${target} 文件命名或位置`;
    return `- 更新 ${target} 相关改动`;
  }
  if (action === "added") return `- Add ${target}`;
  if (action === "deleted") return `- Remove ${target}`;
  if (action === "renamed") return `- Rename or move ${target}`;
  return `- Update ${target}`;
}

export function buildFallbackGitCommitMessage(
  entries: GitDiffEntry[],
  language: Language = "zh",
  status?: GitStatus | null,
): string {
  const topic = inferPrimaryTopic(entries, language);
  const statuses = new Set(entries.map((entry) => entry.status));
  const changedFiles = status?.changedFiles || entries.length;
  const onlyAdded = statuses.size > 0 && Array.from(statuses).every((value) => value === "A" || value === "U");
  const onlyDeleted = statuses.size > 0 && Array.from(statuses).every((value) => value === "D");

  const subject = (() => {
    if (language === "zh") {
      if (onlyAdded) return trimToLength(`新增 ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
      if (onlyDeleted) return trimToLength(`删除 ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
      if (changedFiles > 1) return trimToLength(`更新 ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
      return trimToLength(`调整 ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
    }
    if (onlyAdded) return trimToLength(`Add ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
    if (onlyDeleted) return trimToLength(`Remove ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
    return trimToLength(`Update ${topic}`, COMMIT_SUBJECT_MAX_LENGTH);
  })();

  const added: GitDiffEntry[] = [];
  const modified: GitDiffEntry[] = [];
  const renamed: GitDiffEntry[] = [];
  const deleted: GitDiffEntry[] = [];

  for (const entry of entries) {
    if (entry.status === "A" || entry.status === "U") added.push(entry);
    else if (entry.status === "D") deleted.push(entry);
    else if (entry.status === "R") renamed.push(entry);
    else modified.push(entry);
  }

  const bullets: string[] = [];
  if (modified.length > 0) bullets.push(summarizeStatusBucket("modified", modified, language));
  if (added.length > 0) bullets.push(summarizeStatusBucket("added", added, language));
  if (renamed.length > 0) bullets.push(summarizeStatusBucket("renamed", renamed, language));
  if (deleted.length > 0) bullets.push(summarizeStatusBucket("deleted", deleted, language));

  if (bullets.length === 0) {
    bullets.push(language === "zh" ? "- 汇总工作区中的文件改动" : "- Summarize workspace file changes");
  }

  return `${subject}\n\n${bullets.slice(0, MAX_FALLBACK_BULLETS).join("\n")}`;
}

function buildUnifiedDiff(entry: GitDiffEntry, contextSize = 3): string {
  const path = normalizeEntryPath(entry.path);
  if (entry.binary) {
    return `### [Binary] ${path}\n`;
  }

  const pathHeader = `### File: ${path}\n`;

  if (entry.status === "A" || entry.status === "U") {
    const lines = entry.new ? entry.new.split(/\r?\n/) : [];
    const truncated = lines.length > MAX_ADDED_PREVIEW_LINES;
    const linesToShow = lines.slice(0, MAX_ADDED_PREVIEW_LINES);
    let diffText = pathHeader + `Status: Added / Untracked\n`;
    diffText += `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${linesToShow.length} @@\n`;
    diffText += linesToShow.map((line) => `+${line}`).join("\n");
    if (truncated) {
      diffText += `\n... (truncated ${lines.length - MAX_ADDED_PREVIEW_LINES} lines)`;
    }
    return diffText + "\n";
  }

  if (entry.status === "D") {
    const lines = entry.old ? entry.old.split(/\r?\n/) : [];
    const truncated = lines.length > MAX_DELETED_PREVIEW_LINES;
    const linesToShow = lines.slice(0, MAX_DELETED_PREVIEW_LINES);
    let diffText = pathHeader + `Status: Deleted\n`;
    diffText += `--- a/${path}\n+++ /dev/null\n@@ -1,${linesToShow.length} +0,0 @@\n`;
    diffText += linesToShow.map((line) => `-${line}`).join("\n");
    if (truncated) {
      diffText += `\n... (truncated ${lines.length - MAX_DELETED_PREVIEW_LINES} lines)`;
    }
    return diffText + "\n";
  }

  const diffLines = buildLineDiff(entry.old || "", entry.new || "");
  const hunks: string[] = [];
  const n = diffLines.length;
  let i = 0;

  let currentOldLine = 1;
  let currentNewLine = 1;

  while (i < n) {
    while (i < n && diffLines[i].type === "unchanged") {
      currentOldLine++;
      currentNewLine++;
      i++;
    }
    if (i >= n) break;

    const hunkStart = Math.max(0, i - contextSize);

    let hunkOldStart = currentOldLine;
    let hunkNewStart = currentNewLine;
    for (let k = i - 1; k >= hunkStart; k--) {
      hunkOldStart--;
      hunkNewStart--;
    }

    let lastChangeIndex = i;
    let scan = i;
    while (scan < n) {
      if (diffLines[scan].type !== "unchanged") {
        lastChangeIndex = scan;
      } else if (scan - lastChangeIndex >= 2 * contextSize) {
        break;
      }
      scan++;
    }

    const hunkEnd = Math.min(n, lastChangeIndex + contextSize + 1);

    let oldLength = 0;
    let newLength = 0;
    for (let k = hunkStart; k < hunkEnd; k++) {
      const type = diffLines[k].type;
      if (type === "unchanged") {
        oldLength++;
        newLength++;
      } else if (type === "removed") {
        oldLength++;
      } else if (type === "added") {
        newLength++;
      }
    }

    let hunkText = `@@ -${hunkOldStart},${oldLength} +${hunkNewStart},${newLength} @@\n`;
    for (let k = hunkStart; k < hunkEnd; k++) {
      const line = diffLines[k];
      if (line.type === "added") {
        hunkText += `+${line.text}\n`;
      } else if (line.type === "removed") {
        hunkText += `-${line.text}\n`;
      } else {
        hunkText += ` ${line.text}\n`;
      }
    }
    hunks.push(hunkText.trimEnd());

    for (let k = i; k < hunkEnd; k++) {
      const type = diffLines[k].type;
      if (type === "unchanged") {
        currentOldLine++;
        currentNewLine++;
      } else if (type === "removed") {
        currentOldLine++;
      } else if (type === "added") {
        currentNewLine++;
      }
    }

    i = hunkEnd;
  }

  if (hunks.length === 0) {
    return pathHeader + `Status: ${entry.status === "R" ? "Renamed" : "Modified"} (No text changes)\n`;
  }

  let result = pathHeader + `Status: ${entry.status === "R" ? "Renamed" : "Modified"}\n`;
  result += `--- a/${path}\n+++ b/${path}\n`;
  result += hunks.join("\n") + "\n";
  return result;
}

function buildFileManifest(entries: GitDiffEntry[], status?: GitStatus | null): string {
  const lines = [
    `Files changed: ${status?.changedFiles ?? entries.length}`,
    `Insertions: ${status?.insertions ?? 0}`,
    `Deletions: ${status?.deletions ?? 0}`,
    "",
    "Changed files:",
  ];

  const shownEntries = entries.slice(0, MAX_MANIFEST_FILES);
  for (const entry of shownEntries) {
    const path = normalizeEntryPath(entry.path);
    const suffix = entry.binary
      ? " (binary)"
      : isLowSignalDiffPath(path)
        ? " (lockfile/generated, diff omitted)"
        : "";
    lines.push(`- ${entry.status} ${path}${suffix}`);
  }
  if (entries.length > MAX_MANIFEST_FILES) {
    lines.push(`... and ${entries.length - MAX_MANIFEST_FILES} more files`);
  }
  return lines.join("\n");
}

function buildDiffChunks(
  entries: GitDiffEntry[],
  status?: GitStatus | null,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): { chunks: string[]; fileManifest: string } {
  const fileManifest = buildFileManifest(entries, status);
  const headerText = `${fileManifest}\n\nDetailed diff of changes:\n`;

  const detailedCandidates = entries
    .filter((entry) => !entry.binary && !isLowSignalDiffPath(entry.path))
    .map((entry, originalIndex) => ({ entry, originalIndex, priority: getDiffPriority(entry) }))
    .sort((a, b) => a.priority - b.priority || a.originalIndex - b.originalIndex)
    .slice(0, MAX_DIFF_FILES)
    .map((item) => item.entry);

  if (detailedCandidates.length === 0) {
    return { chunks: [headerText], fileManifest };
  }

  const applyPerFileCap = entries.length > 1;
  const maxFileDiffChars = Math.max(
    MIN_PER_FILE_DIFF_CHARS,
    Math.floor(MULTI_FILE_TOTAL_DIFF_BUDGET / Math.min(detailedCandidates.length, MAX_DIFF_FILES)),
  );

  const chunks: string[] = [];
  let currentChunk: string[] = [headerText];
  let currentLength = headerText.length;

  for (const entry of detailedCandidates) {
    const normalizedPath = normalizeEntryPath(entry.path);
    let diffText = buildUnifiedDiff(entry);
    if (applyPerFileCap && diffText.length > maxFileDiffChars) {
      diffText = `${diffText.slice(0, maxFileDiffChars).trimEnd()}\n... (truncated remaining diff for ${normalizedPath})\n`;
    }

    const lines = diffText.split("\n");
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex];
      if (currentLength + line.length + 1 > chunkSize && currentChunk.length > 1) {
        chunks.push(currentChunk.join("\n"));
        const continuation = lineIndex > 0 ? `### File: ${normalizedPath} (continued)\n` : "";
        currentChunk = continuation ? [headerText, continuation] : [headerText];
        currentLength = headerText.length + continuation.length;
      }
      currentChunk.push(line);
      currentLength += line.length + 1;
    }
  }

  if (currentChunk.length > 1) {
    chunks.push(currentChunk.join("\n"));
  }

  return {
    chunks: chunks.length > 0 ? chunks : [headerText],
    fileManifest,
  };
}

export function sanitizeGitCommitSubject(raw: string): string | null {
  const cleaned = raw
    .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*|```/gi, ""))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!cleaned) return null;

  const subject = cleaned
    .replace(/^[-*]\s+/, "")
    .replace(/^(commit message|subject|提交信息)\s*[:：]\s*/i, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();

  if (!subject || subject.length < 3) return null;
  if (/[\r\n]/.test(subject)) return null;
  return trimToLength(subject, COMMIT_SUBJECT_MAX_LENGTH);
}

function stripInlineCommitMarkdown(value: string): string {
  return value
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .trim();
}

export function sanitizeGitCommitMessage(raw: string): string | null {
  let cleaned = String(raw || "").trim();
  if (!cleaned) return null;

  // Strip reasoning blocks emitted inline by thinking models before extracting
  // the actual commit message.
  cleaned = cleaned.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "").trim();

  // Extract content inside the LAST <commit_message>...</commit_message> block
  // so earlier prose references do not hijack extraction.
  const openTag = "<commit_message>";
  const closeTag = "</commit_message>";
  const lower = cleaned.toLowerCase();
  const tagStart = lower.lastIndexOf(openTag);
  if (tagStart !== -1) {
    const contentStart = tagStart + openTag.length;
    const tagEnd = lower.indexOf(closeTag, contentStart);
    cleaned = tagEnd !== -1
      ? cleaned.slice(contentStart, tagEnd).trim()
      : cleaned.slice(contentStart).trim();
  }

  // Strip stray unclosed thinking prefix if present.
  if (/^<(?:think|thinking)>/i.test(cleaned)) {
    return null;
  }

  cleaned = cleaned.replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*|```/gi, ""));
  cleaned = cleaned.trim();
  if (cleaned.startsWith("```") && cleaned.endsWith("```")) {
    cleaned = cleaned.slice(3, -3).trim();
  }

  const lines = cleaned.split(/\r?\n/);
  const ccRegex = /^(?:\d+\.\s*)?(?:\*\*)?(feat|fix|chore|refactor|docs|style|test|perf|ci|build|revert)(?:\(.+?\))?(?:\*\*)?\s*:\s*/i;
  const ccIndex = lines.findIndex((line) => ccRegex.test(line.trim()));
  const startingIndex = ccIndex !== -1 ? ccIndex : 0;

  const resultLines: string[] = [];
  let foundFirstLine = false;

  for (let i = startingIndex; i < lines.length; i++) {
    let trimmed = lines[i].trim();
    if (!foundFirstLine) {
      if (!trimmed) continue;
      if (/^(here is (?:your |the |a |your first )?commit message|commit message|subject|提交信息|git commit|here's a thinking process|thinking process|analyze user input)\s*[:：.]?$/i.test(trimmed)) {
        continue;
      }
      trimmed = trimmed
        .replace(/^(commit message|subject|提交信息)\s*[:：]\s*/i, "")
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
        .trim();
      if (!trimmed) continue;

      const cleanPrefixMatch = trimmed.match(/^(?:\d+\.\s*)?(?:\*\*)?((?:feat|fix|chore|refactor|docs|style|test|perf|ci|build|revert)(?:\(.+?\))?)(?:\*\*)?\s*:\s*(.*)$/i);
      if (cleanPrefixMatch) {
        trimmed = `${cleanPrefixMatch[1].toLowerCase()}: ${cleanPrefixMatch[2].trim()}`;
      }

      foundFirstLine = true;
      resultLines.push(trimToLength(stripInlineCommitMarkdown(trimmed), COMMIT_SUBJECT_MAX_LENGTH));
      continue;
    }

    resultLines.push(stripInlineCommitMarkdown(trimmed));
  }

  // Ensure standard Git format: blank line between subject and non-empty body.
  if (resultLines.length >= 2 && resultLines[1] !== "") {
    resultLines.splice(1, 0, "");
  }

  const finalMessage = resultLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (finalMessage.length < 3) return null;
  return finalMessage;
}

function getWeightedTextLength(value: string): { weighted: number; hasCjk: boolean } {
  const cjkMatches = value.match(/[\u4e00-\u9fff]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  return {
    weighted: value.length + cjkCount,
    hasCjk: cjkCount > 0,
  };
}

function isGenericCommitText(value: string): boolean {
  const normalized = value.replace(/^[-*•]\s+/, "").replace(/[。.!！]+$/, "").trim().toLowerCase();
  return /^(?:update(?:d)?\s+files?|modify\s+files?|change\s+files?|improve\s+code|update\s+code|misc(?:ellaneous)?\s+changes?|更新文件|修改文件|更新代码|修改代码|改进代码|优化代码)$/.test(normalized);
}

function isAcceptableGitCommitMessage(
  message: string,
  entries: GitDiffEntry[],
  status?: GitStatus | null,
): boolean {
  const meaningfulLines = message.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (meaningfulLines.length === 0) return false;

  const subject = meaningfulLines[0];
  if (!subject || subject.length < 4) return false;
  if (/^(?:thinking|here(?:'s| is)|analyze user input|let me|思考过程|分析)\b/i.test(subject)) {
    return false;
  }

  const bodyLines = meaningfulLines.slice(1);
  if (bodyLines.length > 0) {
    const bodyText = bodyLines.join("\n").toLowerCase();
    if (/files changed|insertions?|deletions?|新增\/调整|移除\/替换/i.test(bodyText) || /覆盖\s*\d+\s*个文件|行新增|行删除/.test(bodyText)) {
      return false;
    }
  }

  const validBodyLines = bodyLines.filter((line) => {
    const stripped = line.replace(/^[-*•]\s+/, "").trim();
    if (!stripped || isGenericCommitText(stripped)) return false;
    const { weighted, hasCjk } = getWeightedTextLength(stripped);
    return hasCjk ? weighted >= 10 : stripped.length >= 12;
  });

  const changedFiles = entries.length > 0 ? entries.length : status?.changedFiles ?? 0;
  if (changedFiles <= 1) {
    if (validBodyLines.length >= 1) return true;
    const ccMatch = subject.match(/^(?:feat|fix|refactor|style|docs|test|perf|ci|build|chore|revert)(?:\([^)]+\))?:\s*(.{6,})$/i);
    return Boolean(ccMatch && !isGenericCommitText(ccMatch[1]));
  }

  return validBodyLines.length >= 1;
}

function extractReasoningText(payload: unknown, isOllama: boolean): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, any>;
  const raw = isOllama
    ? record.message?.reasoning_content ||
      record.message?.reasoning ||
      record.message?.thinking ||
      record.message?.thought ||
      ""
    : record.choices?.[0]?.message?.reasoning_content ||
      record.choices?.[0]?.message?.reasoning ||
      record.choices?.[0]?.message?.thinking ||
      record.reasoning_content ||
      record.reasoning ||
      "";
  return typeof raw === "string" ? raw : "";
}

function extractTaggedCommitMessage(value: string): string | null {
  const lower = value.toLowerCase();
  const start = lower.lastIndexOf("<commit_message>");
  if (start === -1) return null;
  const end = lower.indexOf("</commit_message>", start + "<commit_message>".length);
  if (end === -1) return null;
  return value.slice(start, end + "</commit_message>".length).trim();
}

function buildCommitReasoningExtras(options: {
  isCloud: boolean;
  provider: string;
  endpoint: string;
  model: string;
  apiKey: string;
  customHeaders?: string;
  cloudProtocol: "openai" | "anthropic" | "gemini";
  cloudApiFormat: "chat_completions" | "responses";
  cloudAuthMode?: ReturnType<typeof normalizeCloudAuthMode>;
  cloudTokenRef?: string;
}): Record<string, unknown> {
  if (!options.isCloud && options.provider.trim().toLowerCase() === "omlx") {
    return {
      thinking_budget: 0,
      chat_template_kwargs: { enable_thinking: false },
    };
  }

  const capabilitySettings = {
    baseUrl: options.endpoint,
    apiProtocol: options.isCloud ? options.cloudProtocol : ("openai" as const),
    apiFormat: options.cloudApiFormat,
    authMode: options.cloudAuthMode,
    tokenRef: options.cloudTokenRef,
    apiKey: options.apiKey,
    customHeaders: options.customHeaders,
    provider: options.provider,
    model: options.model,
    reasoningRequest: "off" as const,
  };

  const kimiEffort = resolveKimiReasoningEffort(capabilitySettings);
  if (kimiEffort) {
    return { reasoning_effort: kimiEffort };
  }
  if (supportsOpenAiThinkingToggle(capabilitySettings)) {
    return { thinking: { type: "disabled" } };
  }
  return {};
}

async function defaultRequestJson(request: {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: Record<string, unknown>;
  isCloud: boolean;
  provider?: string;
  authMode?: unknown;
  tokenRef?: string;
}): Promise<unknown> {
  const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const useRustProxy = hasTauri && (request.isCloud || shouldUseRustProxyForLocalProvider(request.provider, request.url));

  if (useRustProxy) {
    const { invoke } = await import("@tauri-apps/api/core");
    const result = await invoke<string>("proxy_request", {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: JSON.stringify(request.body),
      authMode: request.authMode,
      tokenRef: request.tokenRef,
    });
    const contentTypeMatch = result.match(/^__CONTENT_TYPE__:(.*)\n/);
    const contentType = contentTypeMatch?.[1]?.trim() || "";
    const payloadText = contentTypeMatch ? result.slice(contentTypeMatch[0].length) : result;
    if (contentType.includes("text/event-stream")) {
      const parsed = parseOpenAiResponsesSsePayload(payloadText);
      const hasOutputText = typeof parsed.output_text === "string" && parsed.output_text.trim().length > 0;
      const hasOutputItems = Array.isArray(parsed.output) && parsed.output.length > 0;
      if (hasOutputText || hasOutputItems) return parsed;
      return { output_text: parseOpenAiResponsesSseText(payloadText) };
    }
    return JSON.parse(payloadText);
  }

  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: JSON.stringify(request.body),
  });
  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(`Commit message request failed (${response.status})${errorText ? `: ${errorText.slice(0, 200)}` : ""}`);
  }
  return response.json();
}

export async function invokeModelWithMessages(
  params: GenerateGitCommitMessageParams,
  messages: ProtocolChatMessage[],
): Promise<string | null> {
  const isCloud = params.config.activeProfile === "cloud";
  const activeConfig = isCloud ? params.config.cloud : params.config.local;
  const endpoint = String(activeConfig?.endpoint || "").trim();
  const model = String(activeConfig?.model || "").trim();
  const provider = String(activeConfig?.provider || "").trim();
  const cloudExperimentalLoginEnabled = isCloud && params.config.cloudExperimentalLoginEnabled === true;
  const cloudAuthMode = isCloud
    ? cloudExperimentalLoginEnabled
      ? normalizeCloudAuthMode(params.config.cloud?.auth?.mode)
      : "api_key"
    : undefined;
  if ((!endpoint && cloudAuthMode !== "gemini_google_oauth") || !model) return null;

  const cloudProtocol = normalizeCloudProtocol(isCloud ? params.config.cloud?.protocol : "openai");
  const cloudApiFormat = resolveEffectiveCloudApiFormat({
    protocol: isCloud ? params.config.cloud?.protocol : "openai",
    apiFormat: isCloud ? params.config.cloud?.apiFormat : "chat_completions",
    authMode: cloudAuthMode,
  });
  const isOllamaLocal = !isCloud && provider.toLowerCase() === "ollama";
  const isAnthropicCloud = isCloud && cloudProtocol === "anthropic";
  const isGeminiCloud = isCloud && cloudProtocol === "gemini";
  const cloudTokenRef = cloudExperimentalLoginEnabled ? params.config.cloud?.auth?.tokenRef : undefined;
  const apiKey = isCloud ? params.config.cloud?.apiKey || "" : params.config.local?.apiKey || "";
  const customHeaders = isCloud ? params.config.cloud?.customHeaders : undefined;

  let url = "";
  let body: Record<string, unknown> = {};
  let headers: Record<string, string> = {};

  if (isOllamaLocal) {
    url = `${endpoint.replace(/\/v1\/?$/i, "")}/api/chat`;
    body = {
      model,
      messages,
      stream: false,
      options: { temperature: 0.2, top_p: 0.85, num_predict: COMMIT_MAX_OUTPUT_TOKENS },
    };
    headers = { "Content-Type": "application/json" };
  } else if (isAnthropicCloud) {
    url = buildCloudMessagesApiUrl(endpoint, "anthropic");
    body = buildAnthropicRequestBody({ messages, model, maxTokens: COMMIT_MAX_OUTPUT_TOKENS, stream: false });
    headers = buildCloudHeaders("anthropic", apiKey, true, customHeaders, cloudAuthMode);
  } else if (isGeminiCloud) {
    const request = buildGeminiRequestForAuthMode(
      endpoint,
      { messages, model, maxTokens: COMMIT_MAX_OUTPUT_TOKENS },
      cloudAuthMode,
    );
    url = request.url;
    body = request.body;
    headers = buildCloudHeaders("gemini", apiKey, true, customHeaders, cloudAuthMode);
  } else {
    url = buildCloudMessagesApiUrl(endpoint, "openai", cloudApiFormat);
    if (cloudApiFormat === "responses") {
      const instructions = extractOpenAiResponsesInstructions(messages);
      const baseBody: Record<string, unknown> = {
        model,
        ...(instructions ? { instructions } : {}),
        input: buildOpenAiResponsesInputCandidates(messages)[0].input,
        ...buildOpenAiResponsesRequestExtras({
          disableResponseStorage: params.config.cloud?.disableResponseStorage,
          reasoningEffort: "none",
        }),
      };
      body = cloudAuthMode === "openai_chatgpt_oauth"
        ? ensureOpenAiChatGptCodexRequestBody(baseBody, { userPromptId: "main-commit-message" })
        : baseBody;
    } else {
      const reasoningExtras = buildCommitReasoningExtras({
        isCloud,
        provider,
        endpoint,
        model,
        apiKey,
        customHeaders,
        cloudProtocol,
        cloudApiFormat,
        cloudAuthMode,
        cloudTokenRef,
      });
      body = {
        model,
        messages,
        stream: false,
        max_tokens: COMMIT_MAX_OUTPUT_TOKENS,
        temperature: 0.2,
        ...reasoningExtras,
      };
    }
    headers = buildCloudHeaders("openai", apiKey, true, customHeaders, cloudAuthMode);
  }

  const requestJson = params.requestJson || defaultRequestJson;
  const timeoutMs = isCloud ? 60_000 : 90_000;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timerId = globalThis.setTimeout(
      () => reject(new Error("Commit message generation timed out")),
      timeoutMs,
    );
  });

  try {
    // Capacity is global per profile/provider/endpoint/model so concurrent UI
    // actions share one bounded pool.
    const requestPromise = withModelRequestCapacity(params.config, () =>
      requestJson({
        url,
        method: "POST",
        headers,
        body,
        isCloud,
        provider,
        authMode: cloudAuthMode,
        tokenRef: cloudTokenRef,
      }),
    );
    const payload = await Promise.race([requestPromise, timeout]);

    const raw = isOllamaLocal
      ? String((payload as { message?: { content?: unknown } })?.message?.content || "")
      : isAnthropicCloud
        ? extractAnthropicResponseText(payload)
        : isGeminiCloud
          ? extractGeminiResponseText(payload)
          : extractOpenAiResponseText(payload, cloudApiFormat);

    if (!raw.trim() && !isAnthropicCloud && !isGeminiCloud) {
      const reasoningText = extractReasoningText(payload, isOllamaLocal);
      const salvaged = reasoningText ? extractTaggedCommitMessage(reasoningText) : null;
      if (salvaged) return salvaged;
      if (reasoningText) {
        throw new Error("Model returned empty content (reasoning tokens may have exhausted max_tokens)");
      }
    }

    return raw;
  } finally {
    if (timerId !== undefined) globalThis.clearTimeout(timerId);
  }
}

async function requestModelCommitMessage(
  params: GenerateGitCommitMessageParams,
  diffContext: string,
): Promise<string | null> {
  const messages: ProtocolChatMessage[] = [
    {
      role: "system",
      content: [
        "You are an expert developer writing a Git commit message strictly from the provided changed files and diff hunks.",
        "Base every statement on the actual diff shown. Never invent unshown changes.",
        "Wrap your output in <commit_message> and </commit_message> tags with NO preamble, explanations, or thinking outside the tags.",
        "",
        "Format inside <commit_message>:</commit_message>:",
        "<type>(<optional-scope>): <concise summary of the core change, <= 72 chars>",
        "",
        "- <2-4 concise plain-text bullets describing concrete behavioral, functional, or UI changes grouped by theme (1-2 bullets is fine for a single small file)>",
        "",
        "Allowed types: feat, fix, refactor, style, docs, test, perf, ci, build, chore, revert.",
        "Rules:",
        "- Do not wrap output in markdown code fences and do not use inline backticks or bold markers.",
        "- Do not repeat raw Git stats (file counts, insertions, deletions).",
        "- Summarize what changed and why by theme or component; avoid generic filler like 'update files' or 'improve code'.",
        params.language === "zh"
          ? "- Write clear, natural Simplified Chinese (keep technical identifiers accurate when helpful)."
          : "- Write clear, natural English.",
      ].join("\n"),
    },
    {
      role: "user",
      content: diffContext,
    },
  ];

  const raw = await invokeModelWithMessages(params, messages);
  if (!raw) return null;
  return sanitizeGitCommitMessage(raw);
}

async function requestModelChunkSummary(
  params: GenerateGitCommitMessageParams,
  chunkText: string,
): Promise<string | null> {
  const messages: ProtocolChatMessage[] = [
    {
      role: "system",
      content: [
        "Summarize the concrete code, behavior, or UI changes in this git diff chunk.",
        "Output 3-6 concise plain-text bullet lines naming the relevant modules or components, what changed, and why.",
        "Base everything strictly on the diff shown. Do not use markdown code fences, headers, or backticks.",
        params.language === "zh"
          ? "Write the summary in concise Simplified Chinese."
          : "Write the summary in concise English.",
      ].join("\n"),
    },
    {
      role: "user",
      content: chunkText,
    },
  ];
  const raw = await invokeModelWithMessages(params, messages);
  return raw ? raw.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "").trim() : null;
}

async function requestModelFinalCommitMessage(
  params: GenerateGitCommitMessageParams,
  fileManifest: string,
  combinedSummary: string,
): Promise<string | null> {
  const messages: ProtocolChatMessage[] = [
    {
      role: "system",
      content: [
        "You are an expert developer synthesizing a final Git commit message from the full changed-files list and ordered diff chunk summaries.",
        "Wrap your output in <commit_message> and </commit_message> tags with NO preamble, explanations, or thinking outside the tags.",
        "",
        "Format inside <commit_message>:</commit_message>:",
        "<type>(<optional-scope>): <concise summary of the core change, <= 72 chars>",
        "",
        "- <2-4 concise plain-text bullets describing concrete behavioral, functional, or UI changes grouped by theme>",
        "",
        "Allowed types: feat, fix, refactor, style, docs, test, perf, ci, build, chore, revert.",
        "Rules:",
        "- Do not invent unshown changes. Do not wrap output in code fences or use inline backticks.",
        "- Do not repeat raw Git stats (file counts, insertions, deletions).",
        "- Avoid generic filler like 'update files' or 'improve code'.",
        params.language === "zh"
          ? "- Write clear, natural Simplified Chinese (keep technical identifiers accurate when helpful)."
          : "- Write clear, natural English.",
      ].join("\n"),
    },
    {
      role: "user",
      content: `${fileManifest}\n\nCombined diff summaries:\n\n${combinedSummary}`,
    },
  ];

  const raw = await invokeModelWithMessages(params, messages);
  if (!raw) return null;
  return sanitizeGitCommitMessage(raw);
}

async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency)));

  const runWorker = async () => {
    while (true) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function resolveChunkSummaryConcurrency(config: CommitMessageConfig): number {
  return resolveGitCommitModelRequestConcurrency(config);
}

function selectRepresentativeDiffChunks(
  chunks: string[],
  config: CommitMessageConfig,
): { chunks: string[]; omittedCount: number } {
  const maxChunks = config.activeProfile === "cloud"
    ? MAX_CLOUD_CHUNK_SUMMARIES
    : MAX_LOCAL_CHUNK_SUMMARIES;
  if (chunks.length <= maxChunks) return { chunks, omittedCount: 0 };

  const selectedIndexes = new Set<number>();
  for (let index = 0; index < maxChunks; index += 1) {
    selectedIndexes.add(Math.round((index * (chunks.length - 1)) / Math.max(1, maxChunks - 1)));
  }
  const selected = [...selectedIndexes]
    .sort((left, right) => left - right)
    .map((index) => chunks[index])
    .filter(Boolean);
  return {
    chunks: selected,
    omittedCount: Math.max(0, chunks.length - selected.length),
  };
}

function hasConfiguredModel(config: CommitMessageConfig): boolean {
  const isCloud = config.activeProfile === "cloud";
  const activeConfig = isCloud ? config.cloud : config.local;
  const endpoint = String(activeConfig?.endpoint || "").trim();
  const model = String(activeConfig?.model || "").trim();
  const cloudAuthMode = isCloud && config.cloudExperimentalLoginEnabled === true
    ? normalizeCloudAuthMode(config.cloud?.auth?.mode)
    : "api_key";
  return Boolean((endpoint || (isCloud && cloudAuthMode === "gemini_google_oauth")) && model);
}

export async function generateGitCommitMessage(
  params: GenerateGitCommitMessageParams,
): Promise<GeneratedGitCommitMessage> {
  let fallbackReason: string | undefined;

  if (!hasConfiguredModel(params.config)) {
    fallbackReason = "no_model_configured";
    console.info("[gitCommitMessage] generation_completed", {
      workspace: params.workspace,
      source: "fallback",
      fallbackReason,
    });
    return {
      message: buildFallbackGitCommitMessage(params.entries, params.language, params.status),
      source: "fallback",
      fallbackReason,
    };
  }

  try {
    const { chunks, fileManifest } = buildDiffChunks(params.entries, params.status);
    let finalModelMessage: string | null = null;
    const concurrency = resolveChunkSummaryConcurrency(params.config);

    if (chunks.length === 1) {
      console.info("[gitCommitMessage] generation_scheduled", {
        workspace: params.workspace,
        profile: params.config.activeProfile === "cloud" ? "cloud" : "local",
        provider: params.config.activeProfile === "cloud"
          ? params.config.cloud?.provider
          : params.config.local?.provider,
        model: params.config.activeProfile === "cloud"
          ? params.config.cloud?.model
          : params.config.local?.model,
        diffChunkCount: 1,
        selectedChunkCount: 1,
        omittedChunkCount: 0,
        requestConcurrency: concurrency,
        maxModelRequestCount: 1,
      });
      finalModelMessage = await requestModelCommitMessage(params, chunks[0]);
    } else {
      const selectedChunks = selectRepresentativeDiffChunks(chunks, params.config);
      console.info("[gitCommitMessage] generation_scheduled", {
        workspace: params.workspace,
        profile: params.config.activeProfile === "cloud" ? "cloud" : "local",
        provider: params.config.activeProfile === "cloud"
          ? params.config.cloud?.provider
          : params.config.local?.provider,
        model: params.config.activeProfile === "cloud"
          ? params.config.cloud?.model
          : params.config.local?.model,
        diffChunkCount: chunks.length,
        selectedChunkCount: selectedChunks.chunks.length,
        omittedChunkCount: selectedChunks.omittedCount,
        requestConcurrency: concurrency,
        maxModelRequestCount: selectedChunks.chunks.length + 1,
      });
      const chunkSummaries = await mapWithBoundedConcurrency(
        selectedChunks.chunks,
        concurrency,
        (chunk) => requestModelChunkSummary(params, chunk),
      );
      const validSummaries = chunkSummaries.filter((summary): summary is string => Boolean(summary));
      if (validSummaries.length > 0) {
        const omittedNote = selectedChunks.omittedCount > 0
          ? `Note: ${selectedChunks.omittedCount} additional diff chunks were not sent as individual model requests; use the Changed files list above for full scope.`
          : "";
        finalModelMessage = await requestModelFinalCommitMessage(
          params,
          fileManifest,
          [...validSummaries, omittedNote].filter(Boolean).join("\n\n"),
        );
      } else {
        fallbackReason = "empty_chunk_summaries";
      }
    }

    if (finalModelMessage && isAcceptableGitCommitMessage(finalModelMessage, params.entries, params.status)) {
      console.info("[gitCommitMessage] generation_completed", {
        workspace: params.workspace,
        source: "model",
      });
      return { message: finalModelMessage, source: "model" };
    }

    if (!fallbackReason) {
      fallbackReason = "invalid_model_output";
    }
  } catch (error) {
    fallbackReason = error instanceof Error ? error.message : String(error || "model_request_failed");
    console.error("Failed model git commit generation", error);
  }

  console.info("[gitCommitMessage] generation_completed", {
    workspace: params.workspace,
    source: "fallback",
    fallbackReason,
  });
  return {
    message: buildFallbackGitCommitMessage(params.entries, params.language, params.status),
    source: "fallback",
    fallbackReason,
  };
}
