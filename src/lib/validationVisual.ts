import { MAX_COMMAND_SCREENSHOT_CANDIDATES } from "./validationContract";
import { sha256Hex } from "./sha256";
import { redactPendingReviewSecrets, redactTerminalCredentials } from "./terminalCredentials";
import type { CanvasAssetMeta } from "./canvasBoard";
import type { UserContextItem } from "./userContextItems";
import { sanitizeUserContextItemsForPersist } from "./userContextItems";

export type ValidationVisualSourceKind =
  | "unity_game_view"
  | "browser_evaluate"
  | "computer_use"
  | "command_screenshot";
export type ValidationVisualStatus = "passed" | "failed" | "captured";
export type ValidationVisualFactTone = "neutral" | "success" | "warning" | "error";
export type ValidationVisualPathPolicy = "allowed_dir" | "workspace_image" | "none";

export interface ValidationVisualFact {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly tone?: ValidationVisualFactTone;
}

export interface ValidationVisualEvidence {
  /** Digest of the full encoded image, never the lossy display thumbnail. */
  readonly imageDigest?: string;
  readonly id: string;
  readonly source: ValidationVisualSourceKind;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly status: ValidationVisualStatus;
  readonly title: string;
  readonly target?: string;
  readonly screenshotPath?: string;
  readonly dimensions?: { readonly width: number; readonly height: number };
  readonly capturedAtMs?: number;
  readonly summary?: string;
  readonly facts: readonly ValidationVisualFact[];
  readonly diagnostics?: readonly string[];
}

export interface ValidationVisualFrame {
  readonly id: string;
  readonly blockId?: string | number;
  readonly blockIndex?: number;
  readonly evidence: ValidationVisualEvidence;
  readonly image?: UserContextItem;
  readonly previewDataUrl?: string;
  readonly thumbnailDataUrl?: string;
  readonly modelObservation?: string;
  readonly assetMeta?: CanvasAssetMeta;
}

export interface ValidationVisualSourceDescriptor {
  readonly kind: ValidationVisualSourceKind;
  readonly toolName: string;
  readonly blockVariant: "unity_game_view_capture" | "validation_visual_capture";
  readonly pathPolicy: ValidationVisualPathPolicy;
  readonly allowedRelativeDir: string | null;
  readonly filePrefix: string;
  readonly label: { readonly zh: string; readonly en: string };
  readonly badgeLabel: { readonly zh: string; readonly en: string };
}

export const VALIDATION_VISUAL_THUMBNAIL_DIMENSIONS = [512, 256, 96] as const;
export const VALIDATION_WORKSPACE_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;
export const VALIDATION_VISUAL_SYSTEM_VARIANTS = new Set([
  "unity_game_view_capture",
  "validation_visual_capture",
]);

const MAX_TITLE_CHARS = 140;
const MAX_TARGET_CHARS = 240;
const MAX_SUMMARY_CHARS = 280;
const MAX_FACT_LABEL_CHARS = 48;
const MAX_FACT_VALUE_CHARS = 180;
const MAX_FACTS_COUNT = 10;
const MAX_DIAGNOSTIC_CHARS = 220;
const MAX_DIAGNOSTICS_COUNT = 6;
const MAX_OBSERVATION_CHARS = 1200;
const SAFE_SCREENSHOT_BASENAME_RE = /^[A-Za-z0-9._-]+\.png$/;
const VALIDATION_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//;
const IMAGE_EXT_PATTERN = `(?:${VALIDATION_WORKSPACE_IMAGE_EXTENSIONS.join("|")})`;
const SUPPORTED_IMAGE_EXT_RE = new RegExp(`\\.${IMAGE_EXT_PATTERN}$`, "i");
const QUOTED_IMAGE_PATH_RE = new RegExp(
  `(["'\`])([^\\r\\n"'\\\`<>|*?]+?\\.${IMAGE_EXT_PATTERN})\\1`,
  "gi",
);
const TOKEN_IMAGE_PATH_RE = new RegExp(
  `(?:^|[\\s(\\[{,:;=])([A-Za-z0-9._/@+\\-\\u4e00-\\u9fff][^\\s"'\\\`<>|*?()\\[\\]{},;:=]*?\\.${IMAGE_EXT_PATTERN})(?=[\\s)\\]},;:>]|$)`,
  "gi",
);

export function isSupportedValidationImageDataUrl(dataUrl: unknown): dataUrl is string {
  return typeof dataUrl === "string" && VALIDATION_IMAGE_DATA_URL_RE.test(dataUrl);
}

export function validationImageDigest(dataUrl: string): string {
  return sha256Hex(dataUrl.slice(dataUrl.indexOf(",") + 1));
}

/** Fold only presentation. Keep the last occurrence in chronological order
 * and leave every tool receipt and its original screenshot in the timeline. */
export function groupValidationVisuals<T>(
  items: readonly T[], evidenceFor: (item: T) => ValidationVisualEvidence | undefined,
  turnFor: (item: T) => string | undefined, withEvidence: (item: T, evidence: ValidationVisualEvidence, first: T) => T,
  language: "zh" | "en",
): T[] {
  const groups = new Map<string, { item: T; first: T; count: number }>();
  for (const [index, item] of items.entries()) {
    const evidence = evidenceFor(item);
    const turn = turnFor(item);
    const key = turn && evidence?.imageDigest
      ? JSON.stringify([turn, evidence.imageDigest, evidence.source, evidence.status, evidence.diagnostics ?? []])
      : String(index);
    const prior = groups.get(key);
    groups.delete(key);
    groups.set(key, { item, first: prior?.first ?? item, count: (prior?.count ?? 0) + 1 });
  }
  return [...groups.values()].map(({ item, first, count }) => {
    if (count < 2) return item;
    const evidence = evidenceFor(item)!;
    const fact: ValidationVisualFact = { id: "capture_count", label: language === "zh" ? "相同画面" : "Same frame",
      value: language === "zh" ? `${count} 次` : `×${count}`, tone: "neutral" };
    return withEvidence(item, { ...evidence, facts: [fact, ...evidence.facts] }, first);
  });
}

export const VALIDATION_VISUAL_SOURCE_REGISTRY: Readonly<Record<ValidationVisualSourceKind, ValidationVisualSourceDescriptor>> = {
  unity_game_view: {
    kind: "unity_game_view",
    toolName: "capture_unity_game_view",
    blockVariant: "unity_game_view_capture",
    pathPolicy: "none",
    allowedRelativeDir: null,
    filePrefix: "unity-game-view",
    label: { zh: "Unity 游戏画面", en: "Unity Game View" },
    badgeLabel: { zh: "Unity 画面", en: "Unity View" },
  },
  browser_evaluate: {
    kind: "browser_evaluate",
    toolName: "browser_evaluate",
    blockVariant: "validation_visual_capture",
    pathPolicy: "allowed_dir",
    allowedRelativeDir: ".MAIN/browser-validation",
    filePrefix: "browser-validation",
    label: { zh: "浏览器验证截图", en: "Browser Validation" },
    badgeLabel: { zh: "浏览器验证", en: "Browser Check" },
  },
  computer_use: {
    kind: "computer_use",
    toolName: "computer_use",
    blockVariant: "validation_visual_capture",
    pathPolicy: "allowed_dir",
    allowedRelativeDir: ".MAIN/desktop-validation",
    filePrefix: "desktop-validation",
    label: { zh: "桌面应用验证截图", en: "Desktop Validation" },
    badgeLabel: { zh: "桌面验证", en: "Desktop Check" },
  },
  command_screenshot: {
    kind: "command_screenshot",
    toolName: "run_command",
    blockVariant: "validation_visual_capture",
    pathPolicy: "workspace_image",
    allowedRelativeDir: null,
    filePrefix: "command-screenshot",
    label: { zh: "命令验证截图", en: "Command Screenshot" },
    badgeLabel: { zh: "命令截图", en: "Command Shot" },
  },
};

const SOURCE_BY_TOOL_NAME = new Map<string, ValidationVisualSourceDescriptor>(
  Object.values(VALIDATION_VISUAL_SOURCE_REGISTRY).map((descriptor) => [descriptor.toolName, descriptor]),
);

const ALLOWED_RELATIVE_DIRS = Object.values(VALIDATION_VISUAL_SOURCE_REGISTRY)
  .map((descriptor) => descriptor.allowedRelativeDir)
  .filter((dir): dir is string => typeof dir === "string" && dir.length > 0);

export function getValidationVisualSourceByTool(toolName: string): ValidationVisualSourceDescriptor | undefined {
  return SOURCE_BY_TOOL_NAME.get(String(toolName || "").trim());
}

export function getValidationVisualSourceDescriptor(
  source: ValidationVisualSourceKind | string | undefined,
): ValidationVisualSourceDescriptor {
  if (source && Object.prototype.hasOwnProperty.call(VALIDATION_VISUAL_SOURCE_REGISTRY, source)) {
    return VALIDATION_VISUAL_SOURCE_REGISTRY[source as ValidationVisualSourceKind];
  }
  return VALIDATION_VISUAL_SOURCE_REGISTRY.browser_evaluate;
}

export function isValidationVisualSystemBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") return false;
  const candidate = block as { type?: unknown; variant?: unknown };
  return candidate.type === "system" &&
    typeof candidate.variant === "string" &&
    VALIDATION_VISUAL_SYSTEM_VARIANTS.has(candidate.variant);
}

function stripSurroundingQuotesAndPunctuation(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^["'`]+/, "")
    .replace(/["'`),;:>]+$/, "")
    .trim();
}

/** Normalize a safe workspace-relative image path for supported validation preview formats. */
export function normalizeWorkspaceImageRelativePath(rawPath: string, workspace: string): string | null {
  const cleaned = stripSurroundingQuotesAndPunctuation(rawPath).replace(/\\/g, "/");
  if (!cleaned || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  let relative = cleaned;
  const normalizedWorkspace = String(workspace || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedWorkspace && cleaned.startsWith(`${normalizedWorkspace}/`)) {
    relative = cleaned.slice(normalizedWorkspace.length + 1);
  }
  relative = relative.replace(/^(?:\.\/)+/, "");
  if (!relative || relative.startsWith("/") || WINDOWS_DRIVE_PREFIX_RE.test(relative)) return null;
  const segments = relative.split("/");
  if (segments.some((segment) => !segment || segment === ".." || segment === ".")) return null;
  if (!SUPPORTED_IMAGE_EXT_RE.test(relative)) return null;
  return relative;
}

/** Extract unique workspace-relative image paths mentioned in command output (handles paths containing spaces). */
export function extractCandidateWorkspaceImagePaths(
  outputText: string,
  workspace: string,
  maxCandidates = MAX_COMMAND_SCREENSHOT_CANDIDATES,
): string[] {
  const raw = String(outputText || "");
  if (!raw || maxCandidates <= 0) return [];
  const normalizedWorkspace = String(workspace || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const workspacePrefix = normalizedWorkspace ? `${normalizedWorkspace}/` : "";
  const seen = new Set<string>();
  const results: string[] = [];
  const pushCandidate = (candidate: string) => {
    if (results.length >= maxCandidates) return;
    const normalized = normalizeWorkspaceImageRelativePath(candidate, workspace);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    results.push(normalized);
  };

  const extDelimiterRe = new RegExp(`\\.${IMAGE_EXT_PATTERN}(?=[\\s"'\\\`\\)\\],;:>]|$)`, "i");
  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    if (results.length >= maxCandidates) break;
    const line = rawLine.replace(/\\/g, "/");
    let residualLine = line;
    if (workspacePrefix) {
      let searchFrom = 0;
      const blanked: string[] = [];
      let cursor = 0;
      while (searchFrom < line.length && results.length < maxCandidates) {
        const hit = line.indexOf(workspacePrefix, searchFrom);
        if (hit < 0) break;
        const afterPrefix = line.slice(hit + workspacePrefix.length);
        const match = extDelimiterRe.exec(afterPrefix);
        if (match) {
          const end = hit + workspacePrefix.length + match.index + match[0].length;
          const relativeCandidate = afterPrefix.slice(0, match.index + match[0].length);
          pushCandidate(relativeCandidate);
          blanked.push(line.slice(cursor, hit), " ");
          cursor = end;
          searchFrom = end;
        } else {
          searchFrom = hit + workspacePrefix.length;
        }
      }
      if (blanked.length > 0) {
        blanked.push(line.slice(cursor));
        residualLine = blanked.join("");
      }
    }
    QUOTED_IMAGE_PATH_RE.lastIndex = 0;
    let quotedMatch: RegExpExecArray | null;
    while (results.length < maxCandidates && (quotedMatch = QUOTED_IMAGE_PATH_RE.exec(residualLine)) !== null) {
      const candidate = quotedMatch[2];
      if (!candidate) continue;
      pushCandidate(candidate);
    }
    TOKEN_IMAGE_PATH_RE.lastIndex = 0;
    let tokenMatch: RegExpExecArray | null;
    while (results.length < maxCandidates && (tokenMatch = TOKEN_IMAGE_PATH_RE.exec(residualLine)) !== null) {
      const candidate = tokenMatch[1];
      if (!candidate) continue;
      pushCandidate(candidate);
    }
  }
  return results;
}

/** Normalize and validate a workspace-relative validation screenshot path against its source policy. */
export function normalizeValidationScreenshotPath(
  rawPath: string,
  workspace: string,
  sourceKind?: ValidationVisualSourceKind,
): string | null {
  if (sourceKind) {
    const policy = VALIDATION_VISUAL_SOURCE_REGISTRY[sourceKind].pathPolicy;
    if (policy === "none") return null;
    if (policy === "workspace_image") {
      return normalizeWorkspaceImageRelativePath(rawPath, workspace);
    }
  }
  const trimmed = String(rawPath || "").trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  let relative = trimmed;
  const normalizedWorkspace = String(workspace || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedWorkspace && trimmed.startsWith(`${normalizedWorkspace}/`)) {
    relative = trimmed.slice(normalizedWorkspace.length + 1);
  }
  relative = relative.replace(/^\.\//, "");
  if (!relative || relative.includes("..")) return null;

  const allowedDirs = sourceKind
    ? [VALIDATION_VISUAL_SOURCE_REGISTRY[sourceKind].allowedRelativeDir].filter(
        (dir): dir is string => typeof dir === "string" && dir.length > 0,
      )
    : ALLOWED_RELATIVE_DIRS;

  for (const dir of allowedDirs) {
    const prefix = `${dir}/`;
    if (relative.startsWith(prefix)) {
      const basename = relative.slice(prefix.length);
      if (SAFE_SCREENSHOT_BASENAME_RE.test(basename)) {
        return relative;
      }
    }
  }
  return null;
}

function formatByteSize(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function fileBasename(relativePath: string): string {
  const parts = String(relativePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || relativePath;
}

function clampText(value: unknown, maxChars: number): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatDurationMs(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(value >= 10_000 ? 1 : 2)} s`;
}

function compactUrlTitle(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return clampText(`${parsed.host}${path}`, MAX_TITLE_CHARS);
  } catch {
    return clampText(rawUrl, MAX_TITLE_CHARS);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
    : [];
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => clampText(item, MAX_DIAGNOSTIC_CHARS)).filter(Boolean)
    : [];
}

function pushFact(
  facts: ValidationVisualFact[],
  id: string,
  label: string,
  value: string,
  tone: ValidationVisualFactTone = "neutral",
) {
  const cleanLabel = clampText(label, MAX_FACT_LABEL_CHARS);
  const cleanValue = clampText(value, MAX_FACT_VALUE_CHARS);
  if (!cleanLabel || !cleanValue || facts.length >= MAX_FACTS_COUNT) return;
  facts.push({ id, label: cleanLabel, value: cleanValue, tone });
}

function pushUniqueDiagnostic(diagnostics: string[], text: string) {
  const clean = clampText(text, MAX_DIAGNOSTIC_CHARS);
  if (!clean || diagnostics.length >= MAX_DIAGNOSTICS_COUNT || diagnostics.includes(clean)) return;
  diagnostics.push(clean);
}

export function validationVisualStatusLabel(status: ValidationVisualStatus, language: "zh" | "en"): string {
  const zh = language === "zh";
  if (status === "passed") return zh ? "验证通过" : "Passed";
  if (status === "failed") return zh ? "验证失败" : "Failed";
  return zh ? "已捕获" : "Captured";
}

/** Keep the default summary reproducible so a compact card can show its facts
 * once while preserving custom validation messages and failure descriptions. */
export function validationCheckSummary(facts: readonly ValidationVisualFact[], language: "zh" | "en") {
  const zh = language === "zh";
  const value = (id: string) => facts.find(fact => fact.id === id)?.value;
  const http = value("http_status");
  const actions = value("actions");
  const assertions = value("assertions");
  const errors = value("runtime_errors");
  return [
    http && `HTTP ${http}`,
    actions && (zh ? `${actions} 步操作` : `${actions} actions`),
    assertions && (zh ? `${assertions} 断言通过` : `${assertions} assertions passed`),
    value("blank_page") && (zh ? "页面为空白" : "Blank page"),
    errors && (zh ? `${errors} 项控制台错误` : `${errors} console/page error(s)`),
  ].filter(Boolean).join(" · ");
}

export function buildValidationVisualEvidence(input: {
  imageDigest?: string;
  toolName: string;
  toolCallId: string;
  output: unknown;
  args?: Readonly<Record<string, unknown>>;
  screenshotPath?: string | null;
  capturedAtMs?: number;
  language: "zh" | "en";
}): ValidationVisualEvidence {
  const descriptor = getValidationVisualSourceByTool(input.toolName) ?? VALIDATION_VISUAL_SOURCE_REGISTRY.browser_evaluate;
  const zh = input.language === "zh";
  const record = asRecord(input.output);
  const args = input.args ?? {};
  const facts: ValidationVisualFact[] = [];
  const diagnostics: string[] = [];

  if (descriptor.kind === "unity_game_view") {
    const width = typeof record?.width === "number" && Number.isSafeInteger(record.width) && record.width > 0
      ? record.width
      : undefined;
    const height = typeof record?.height === "number" && Number.isSafeInteger(record.height) && record.height > 0
      ? record.height
      : undefined;
    const dimensions = width && height ? { width, height } : undefined;
    if (dimensions) {
      pushFact(facts, "resolution", zh ? "分辨率" : "Resolution", `${dimensions.width} × ${dimensions.height}`);
    }
    pushFact(
      facts,
      "capture_scope",
      zh ? "捕获范围" : "Scope",
      zh ? "Unity Editor 当前 Game View 帧" : "Connected Unity Editor Game View frame",
    );
    return {
      id: `unity-game-view:${input.toolCallId}`,
      source: descriptor.kind,
      toolName: descriptor.toolName,
      toolCallId: input.toolCallId,
      status: "captured",
      title: descriptor.label[input.language],
      ...(dimensions ? { dimensions } : {}),
      ...(typeof input.capturedAtMs === "number" ? { capturedAtMs: input.capturedAtMs } : {}),
      summary: dimensions
        ? `${dimensions.width} × ${dimensions.height}`
        : descriptor.label[input.language],
      facts,
    };
  }

  if (descriptor.kind === "browser_evaluate") {
    const ok = record?.ok !== false;
    const status: ValidationVisualStatus = ok ? "passed" : "failed";
    const url = clampText(record?.finalUrl || record?.url || args.url, MAX_TARGET_CHARS);
    const pageTitle = clampText(record?.title, MAX_TITLE_CHARS);
    const title = pageTitle || (url ? compactUrlTitle(url) : descriptor.label[input.language]);
    const httpStatus = typeof record?.status === "number" && Number.isFinite(record.status) ? record.status : undefined;
    const assertions = asArrayOfRecords(record?.assertions);
    const passedAssertions = assertions.filter((item) => item.passed === true).length;
    const failedAssertions = assertions.filter((item) => item.passed === false);
    const consoleErrors = asStringList(record?.consoleErrors);
    const pageErrors = asStringList(record?.pageErrors);
    const failedRequests = asStringList(record?.failedRequests);
    const blankPage = record?.blankPage === true;
    const duration = formatDurationMs(record?.durationMs);
    const failureSummary = clampText(record?.failureSummary || record?.error, MAX_SUMMARY_CHARS);

    if (url) pushFact(facts, "url", zh ? "页面地址" : "URL", url);
    if (httpStatus !== undefined) {
      pushFact(facts, "http_status", "HTTP", String(httpStatus), httpStatus >= 400 ? "error" : "success");
    }
    if (assertions.length > 0) {
      pushFact(
        facts,
        "assertions",
        zh ? "断言" : "Assertions",
        `${passedAssertions}/${assertions.length}`,
        failedAssertions.length > 0 ? "error" : "success",
      );
    }
    const runtimeErrorCount = consoleErrors.length + pageErrors.length;
    if (runtimeErrorCount > 0) {
      pushFact(
        facts,
        "runtime_errors",
        zh ? "控制台/页面错误" : "Console / Page errors",
        String(runtimeErrorCount),
        "error",
      );
    }
    if (failedRequests.length > 0) {
      pushFact(
        facts,
        "failed_requests",
        zh ? "失败请求" : "Failed requests",
        String(failedRequests.length),
        "warning",
      );
    }
    if (blankPage) {
      pushFact(
        facts,
        "blank_page",
        zh ? "页面渲染" : "Render",
        zh ? "检测到空白页面" : "Blank page detected",
        "warning",
      );
    }
    if (duration) pushFact(facts, "duration", zh ? "耗时" : "Duration", duration);
    if (input.screenshotPath) pushFact(facts, "screenshot_path", zh ? "截图路径" : "Screenshot", input.screenshotPath);

    for (const reason of asStringList(record?.failureReasons)) {
      pushUniqueDiagnostic(diagnostics, reason);
    }
    for (const item of failedAssertions) {
      const label = clampText(item.detail || item.message || item.selector || item.kind, MAX_DIAGNOSTIC_CHARS);
      if (label) pushUniqueDiagnostic(diagnostics, label);
    }
    for (const err of pageErrors) pushUniqueDiagnostic(diagnostics, err);
    for (const err of consoleErrors) pushUniqueDiagnostic(diagnostics, err);
    for (const req of failedRequests) pushUniqueDiagnostic(diagnostics, req);

    return {
      ...(input.imageDigest && { imageDigest: input.imageDigest }),
      id: `${descriptor.kind}:${input.toolCallId}`,
      source: descriptor.kind,
      toolName: descriptor.toolName,
      toolCallId: input.toolCallId,
      status,
      title,
      ...(url ? { target: url } : {}),
      ...(input.screenshotPath ? { screenshotPath: input.screenshotPath } : {}),
      ...(typeof input.capturedAtMs === "number" ? { capturedAtMs: input.capturedAtMs } : {}),
      summary: clampText(failureSummary || validationCheckSummary(facts, input.language), MAX_SUMMARY_CHARS) || validationVisualStatusLabel(status, input.language),
      facts,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    };
  }

  if (descriptor.kind === "command_screenshot") {
    const screenshotPath = clampText(input.screenshotPath, MAX_TARGET_CHARS);
    const title = clampText(fileBasename(screenshotPath), MAX_TITLE_CHARS) || descriptor.label[input.language];
    const rawCommand = clampText(redactPendingReviewSecrets(redactTerminalCredentials(String(args.command || ""))), MAX_TARGET_CHARS);
    const exitCode = typeof record?.exitCode === "number" && Number.isFinite(record.exitCode)
      ? record.exitCode
      : undefined;
    const duration = formatDurationMs(record?.durationMs);
    const fileSize = formatByteSize(record?.fileSizeBytes);
    const summaryParts: string[] = [];
    if (rawCommand) summaryParts.push(rawCommand);
    if (fileSize) summaryParts.push(fileSize);

    if (rawCommand) pushFact(facts, "command", zh ? "命令" : "Command", rawCommand);
    if (exitCode !== undefined) {
      pushFact(facts, "exit_code", zh ? "退出码" : "Exit code", String(exitCode), exitCode === 0 ? "success" : "error");
    }
    if (fileSize) pushFact(facts, "file_size", zh ? "文件大小" : "Size", fileSize);
    if (duration) pushFact(facts, "duration", zh ? "耗时" : "Duration", duration);
    if (screenshotPath) pushFact(facts, "screenshot_path", zh ? "截图路径" : "Screenshot", screenshotPath);

    return {
      ...(input.imageDigest && { imageDigest: input.imageDigest }),
      id: `${descriptor.kind}:${input.toolCallId}:${screenshotPath || "image"}`,
      source: descriptor.kind,
      toolName: descriptor.toolName,
      toolCallId: input.toolCallId,
      status: "captured",
      title,
      ...(rawCommand ? { target: rawCommand } : {}),
      ...(screenshotPath ? { screenshotPath } : {}),
      ...(typeof input.capturedAtMs === "number" ? { capturedAtMs: input.capturedAtMs } : {}),
      summary: clampText(summaryParts.join(" · "), MAX_SUMMARY_CHARS) || descriptor.label[input.language],
      facts,
    };
  }

  // computer_use
  const ok = record?.ok !== false;
  const status: ValidationVisualStatus = ok ? "passed" : "failed";
  const appName = clampText(record?.appName || args.appName || args.app_name || args.app, MAX_TARGET_CHARS);
  const title = appName || descriptor.label[input.language];
  const actions = asArrayOfRecords(record?.actions);
  const passedActions = actions.filter((item) => item.ok !== false).length;
  const assertions = asArrayOfRecords(record?.assertions);
  const passedAssertions = assertions.filter((item) => item.passed === true).length;
  const failedAssertions = assertions.filter((item) => item.passed === false);
  const duration = formatDurationMs(record?.durationMs);
  const failureSummary = clampText(record?.failureSummary || record?.error, MAX_SUMMARY_CHARS);

  if (appName) pushFact(facts, "app_name", zh ? "目标应用" : "App", appName);
  if (actions.length > 0) {
    pushFact(
      facts,
      "actions",
      zh ? "交互步骤" : "Actions",
      `${passedActions}/${actions.length}`,
      passedActions < actions.length ? "error" : "success",
    );
  }
  if (assertions.length > 0) {
    pushFact(
      facts,
      "assertions",
      zh ? "断言" : "Assertions",
      `${passedAssertions}/${assertions.length}`,
      failedAssertions.length > 0 ? "error" : "success",
    );
  }
  if (duration) pushFact(facts, "duration", zh ? "耗时" : "Duration", duration);
  if (input.screenshotPath) pushFact(facts, "screenshot_path", zh ? "截图路径" : "Screenshot", input.screenshotPath);

  for (const reason of asStringList(record?.failureReasons)) {
    pushUniqueDiagnostic(diagnostics, reason);
  }
  for (const item of failedAssertions) {
    const label = clampText(item.detail || item.message || item.target || item.kind, MAX_DIAGNOSTIC_CHARS);
    if (label) pushUniqueDiagnostic(diagnostics, label);
  }
  if (record?.error) pushUniqueDiagnostic(diagnostics, String(record.error));

  return {
    ...(input.imageDigest && { imageDigest: input.imageDigest }),
    id: `${descriptor.kind}:${input.toolCallId}`,
    source: descriptor.kind,
    toolName: descriptor.toolName,
    toolCallId: input.toolCallId,
    status,
    title,
    ...(appName ? { target: appName } : {}),
    ...(input.screenshotPath ? { screenshotPath: input.screenshotPath } : {}),
    ...(typeof input.capturedAtMs === "number" ? { capturedAtMs: input.capturedAtMs } : {}),
    summary: clampText(failureSummary || validationCheckSummary(facts, input.language), MAX_SUMMARY_CHARS) || validationVisualStatusLabel(status, input.language),
    facts,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

function isValidStatus(value: unknown): value is ValidationVisualStatus {
  return value === "passed" || value === "failed" || value === "captured";
}

function isValidTone(value: unknown): value is ValidationVisualFactTone {
  return value === "neutral" || value === "success" || value === "warning" || value === "error";
}

/** Bound and sanitize validation visual metadata before persisting to session history. */
export function sanitizeValidationVisualForPersist(value: unknown): ValidationVisualEvidence | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const source = typeof raw.source === "string" && Object.prototype.hasOwnProperty.call(VALIDATION_VISUAL_SOURCE_REGISTRY, raw.source)
    ? (raw.source as ValidationVisualSourceKind)
    : null;
  if (!source) return undefined;
  const descriptor = VALIDATION_VISUAL_SOURCE_REGISTRY[source];
  const id = clampText(raw.id, 512);
  const toolCallId = clampText(raw.toolCallId, 256);
  const title = clampText(raw.title, MAX_TITLE_CHARS);
  if (!id || !title) return undefined;
  const status: ValidationVisualStatus = isValidStatus(raw.status) ? raw.status : "captured";
  const target = clampText(raw.target, MAX_TARGET_CHARS) || undefined;
  const rawScreenshotPath = typeof raw.screenshotPath === "string" ? raw.screenshotPath : "";
  const screenshotPath = rawScreenshotPath
    ? normalizeValidationScreenshotPath(rawScreenshotPath, "", source) ?? undefined
    : undefined;
  const dim = asRecord(raw.dimensions);
  const dimensions = dim &&
    typeof dim.width === "number" && Number.isSafeInteger(dim.width) && dim.width > 0 &&
    typeof dim.height === "number" && Number.isSafeInteger(dim.height) && dim.height > 0
    ? { width: dim.width, height: dim.height }
    : undefined;
  const capturedAtMs = typeof raw.capturedAtMs === "number" && Number.isFinite(raw.capturedAtMs) && raw.capturedAtMs > 0
    ? Math.floor(raw.capturedAtMs)
    : undefined;
  const summary = clampText(raw.summary, MAX_SUMMARY_CHARS) || undefined;

  const facts: ValidationVisualFact[] = [];
  if (Array.isArray(raw.facts)) {
    for (const entry of raw.facts) {
      if (facts.length >= MAX_FACTS_COUNT) break;
      const item = asRecord(entry);
      if (!item) continue;
      const factId = clampText(item.id, 64);
      const label = clampText(item.label, MAX_FACT_LABEL_CHARS);
      const val = clampText(item.value, MAX_FACT_VALUE_CHARS);
      if (!factId || !label || !val || val.includes("data:image/")) continue;
      facts.push({
        id: factId,
        label,
        value: val,
        ...(isValidTone(item.tone) ? { tone: item.tone } : {}),
      });
    }
  }

  const diagnostics: string[] = [];
  if (Array.isArray(raw.diagnostics)) {
    for (const entry of raw.diagnostics) {
      if (diagnostics.length >= MAX_DIAGNOSTICS_COUNT) break;
      const clean = clampText(entry, MAX_DIAGNOSTIC_CHARS);
      if (!clean || clean.includes("data:image/") || diagnostics.includes(clean)) continue;
      diagnostics.push(clean);
    }
  }

  return {
    id,
    source,
    ...(typeof raw.imageDigest === "string" && /^[0-9a-f]{64}$/.test(raw.imageDigest) && { imageDigest: raw.imageDigest }),
    toolName: clampText(raw.toolName, 64) || descriptor.toolName,
    toolCallId: toolCallId || id,
    status,
    title,
    ...(target ? { target } : {}),
    ...(screenshotPath ? { screenshotPath } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(capturedAtMs ? { capturedAtMs } : {}),
    ...(summary ? { summary } : {}),
    facts,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

export function sanitizeValidationVisualImageForPersist(image: unknown): UserContextItem | undefined {
  if (!image || typeof image !== "object" || (image as { kind?: unknown }).kind !== "image") return undefined;
  const [sanitized] = sanitizeUserContextItemsForPersist([image]) || [];
  if (!sanitized?.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")) return undefined;
  return sanitized;
}

export function resolveValidationVisualImageUrls(image: UserContextItem | undefined): {
  fullDataUrl?: string;
  thumbnailDataUrl?: string;
  displayDataUrl?: string;
} {
  const fullDataUrl = typeof image?.previewDataUrl === "string" && image.previewDataUrl.startsWith("data:image/")
    ? image.previewDataUrl
    : undefined;
  const thumbnailDataUrl = typeof image?.thumbnailDataUrl === "string" && image.thumbnailDataUrl.startsWith("data:image/")
    ? image.thumbnailDataUrl
    : undefined;
  return {
    fullDataUrl,
    thumbnailDataUrl,
    displayDataUrl: thumbnailDataUrl || fullDataUrl,
  };
}

/** Normalize either a modern `validation_visual_capture` or legacy `unity_game_view_capture` TaskBlock. */
export function extractValidationVisualFromBlock(
  block: unknown,
  language: "zh" | "en",
  blockIndex?: number,
): ValidationVisualFrame | null {
  if (!isValidationVisualSystemBlock(block)) return null;
  const record = block as {
    id?: string | number;
    variant?: string;
    image?: UserContextItem;
    validationVisual?: ValidationVisualEvidence;
  };
  const { fullDataUrl, thumbnailDataUrl } = resolveValidationVisualImageUrls(record.image);
  const sanitized = sanitizeValidationVisualForPersist(record.validationVisual);

  let evidence: ValidationVisualEvidence;
  if (sanitized) {
    evidence = sanitized;
  } else if (record.variant === "unity_game_view_capture") {
    const descriptor = VALIDATION_VISUAL_SOURCE_REGISTRY.unity_game_view;
    const rawId = typeof record.image?.id === "string" && record.image.id.trim()
      ? record.image.id.trim()
      : `unity-game-view:${String(record.id ?? blockIndex ?? 0)}`;
    const toolCallId = rawId.startsWith("unity-game-view:") ? rawId.slice("unity-game-view:".length) : rawId;
    evidence = {
      id: rawId,
      source: "unity_game_view",
      toolName: descriptor.toolName,
      toolCallId,
      status: "captured",
      title: descriptor.label[language],
      facts: [],
    };
  } else {
    return null;
  }

  if (!fullDataUrl && !thumbnailDataUrl && !evidence.screenshotPath) {
    return null;
  }

  return {
    id: evidence.id,
    blockId: record.id,
    blockIndex,
    evidence,
    image: record.image,
    previewDataUrl: fullDataUrl,
    thumbnailDataUrl,
  };
}

/**
 * Pure read-only extraction of assistant commentary that follows a validation
 * screenshot inside the same turn. Kept strictly separate from objective tool
 * receipts so UI never confuses model commentary with runtime facts.
 */
export function extractValidationVisualModelObservation(
  blocks: readonly unknown[],
  captureBlockIndex: number,
  nextCaptureBlockIndex?: number,
): string | undefined {
  if (captureBlockIndex < 0 || captureBlockIndex >= blocks.length) return undefined;
  const end = typeof nextCaptureBlockIndex === "number" && nextCaptureBlockIndex > captureBlockIndex
    ? Math.min(nextCaptureBlockIndex, blocks.length)
    : blocks.length;

  let candidate = "";
  for (let index = captureBlockIndex + 1; index < end; index += 1) {
    const block = asRecord(blocks[index]);
    if (!block || block.type !== "agent" || block.hiddenProcess === true || block.streaming === true) continue;
    const visibility = typeof block.visibility === "string" ? block.visibility : "";
    if (visibility && visibility !== "assistant_update" && visibility !== "assistant_final") continue;
    const text = String(block.content ?? "").trim();
    if (!text) continue;
    candidate = text;
    if (visibility === "assistant_update") break;
  }
  if (!candidate) return undefined;
  if (candidate.length <= MAX_OBSERVATION_CHARS) return candidate;
  return `${candidate.slice(0, MAX_OBSERVATION_CHARS - 1).trimEnd()}…`;
}

export function formatValidationVisualFrameMarkdown(
  frame: Pick<ValidationVisualFrame, "evidence" | "modelObservation">,
  language: "zh" | "en",
): string {
  const zh = language === "zh";
  const descriptor = getValidationVisualSourceDescriptor(frame.evidence.source);
  const statusText = validationVisualStatusLabel(frame.evidence.status, language);
  const lines: string[] = [
    `### ${frame.evidence.title}`,
    `- ${zh ? "来源" : "Source"}: ${descriptor.label[language]}`,
    `- ${zh ? "状态" : "Status"}: ${statusText}`,
  ];
  if (frame.evidence.summary) {
    lines.push(`- ${zh ? "摘要" : "Summary"}: ${frame.evidence.summary}`);
  }
  for (const fact of frame.evidence.facts) {
    lines.push(`- ${fact.label}: ${fact.value}`);
  }
  if (frame.evidence.diagnostics?.length) {
    lines.push("", `**${zh ? "客观诊断" : "Diagnostics"}**`);
    for (const item of frame.evidence.diagnostics) {
      lines.push(`- ${item}`);
    }
  }
  if (frame.modelObservation?.trim()) {
    lines.push("", `**${zh ? "模型观察说明" : "Model observation"}**`, frame.modelObservation.trim());
  }
  return lines.join("\n");
}

export function formatValidationVisualMarkdown(
  title: string,
  frames: readonly Pick<ValidationVisualFrame, "evidence" | "modelObservation">[],
  selectedIndex: number | undefined,
  language: "zh" | "en",
): string {
  const targetFrames = selectedIndex !== undefined && frames[selectedIndex]
    ? [frames[selectedIndex]]
    : frames;
  const sections = targetFrames.map((frame) => formatValidationVisualFrameMarkdown(frame, language));
  return [title, ...sections].filter(Boolean).join("\n\n");
}

export function validationVisualCanvasIdentity(
  turnId: string | undefined,
  frames: readonly Pick<ValidationVisualFrame, "id">[],
): { messageId: string; blockId: string } {
  const safeTurn = String(turnId || "turn").replace(/[\u0000-\u001f]/g, "").trim() || "turn";
  const frameIds = frames.map((frame) => frame.id).join("|");
  let hash = 0x811c9dc5;
  for (let i = 0; i < frameIds.length; i += 1) {
    hash ^= frameIds.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return {
    messageId: `validation-visual:${safeTurn}`,
    blockId: `validation-visual:${frames.length}:${(hash >>> 0).toString(16).padStart(8, "0")}`,
  };
}

export function decodeImageDataUrlToAssetBytes(
  dataUrl: string,
  filePrefix: string,
): { fileName: string; mime: string; bytes: number[] } | null {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || "").trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const base64 = match[2];
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
  const safePrefix = filePrefix.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "validation-capture";
  try {
    let rawBytes: Uint8Array;
    if (typeof globalThis.atob === "function") {
      const binary = globalThis.atob(base64);
      rawBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        rawBytes[i] = binary.charCodeAt(i);
      }
    } else {
      return null;
    }
    if (rawBytes.length === 0) return null;
    return {
      fileName: `${safePrefix}.${ext}`,
      mime,
      bytes: Array.from(rawBytes),
    };
  } catch {
    return null;
  }
}
