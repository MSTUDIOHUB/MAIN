import {
  parseApplyPatch,
  previewApplyPatch,
  summarizeApplyPatchTarget,
  type ApplyPatchPathAvailability,
} from "./applyPatchTool";
import {
  buildExecutePatchMismatchFingerprint,
  normalizeRecoveryReadRange,
  type PatchRecoveryMismatchEvidence,
  type RecoveryReadLease,
} from "./executeRecoveryTools";
import { recordWorkspaceFileCheckpoint } from "./workspaceCheckpoints";
import { introducedUnityPredefinedReferences } from "./unityAssemblyReferences";
import { normalizeValidationWorkspaceCwd } from "./validationContract";

export type WorkspaceMutationPreflightReason =
  | "not_applicable"
  | "missing_content"
  | "read_failed"
  | "search_text_mismatch"
  | "search_text_ambiguous"
  | "empty_change"
  | "identical_content"
  | "existing_file_requires_patch"
  | "oversized_change"
  | "outside_workspace"
  | "invalid_patch"
  | "public_contract_break"
  | "unity_predefined_assembly_reference"
  | "syntax_error";

/** Current filesystem facts for one write_file preparation. This is produced
 * by trusted reads/probes, never accepted from provider arguments. */
export type WorkspaceWriteFileTargetFact =
  | { readonly path: string; readonly exists: false }
  | { readonly path: string; readonly exists: true; readonly content: string };

/** Raised before committing an editor operation. The fresh source itself is
 * delivered only through an authorized read. */
export class WorkspaceMutationSourceMismatch extends Error {
  constructor(
    readonly target: string,
    readonly requestedRange: RecoveryReadLease["requestedRange"],
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceMutationSourceMismatch";
  }
}

export interface WorkspaceMutationPreflightResult {
  ok: boolean;
  writeFileTarget?: WorkspaceWriteFileTargetFact;
  postImages?: readonly { readonly path: string; readonly content: string | null }[];
  reason?: WorkspaceMutationPreflightReason;
  message?: string;
  /** Best available workspace target for recovery and progress correlation. */
  path?: string;
  /** Machine-readable recovery route. This prevents the Runtime from parsing
   * localized diagnostics to decide whether to reread one versioned window or
   * reopen bounded workspace orientation. */
  recoveryKind?: "source_mismatch" | "target_invalid" | "mutation_rejected";
  patchRecoveryMismatch?: PatchRecoveryMismatchEvidence;
}

export interface WorkspaceMutationPreflightInput {
  toolName: string;
  args: Record<string, unknown>;
  language?: "zh" | "en";
  sessionKey?: string;
  /** Lexical authority boundary used to reject external targets before any
   * preview read or write is attempted. The executor still performs its
   * canonical filesystem authorization afterward. */
  workspaceRoot?: string;
  fullAccess?: boolean;
  /** Confirmed by the caller from this workspace's project metadata. */
  unityProject?: boolean;
  readFile: (path: string) => Promise<string>;
  /** Check the exact occurrence selected by the patch engine, including
   * its end-of-file fallback and changes from preceding hunks. */
  acceptPatchMatch?: (path: string, staged: string, matchedText: string) => boolean;
  /** Runtime v2 delivers source through an authorized read_file receipt. */
  includeRecoverySource?: boolean;
  readFileMetadata?: (
    path: string,
  ) => Promise<{ sizeBytes: number; modifiedMs: number } | null>;
  probeFileAvailability?: (path: string) => Promise<ApplyPatchPathAvailability>;
  checkSyntax?: (
    path: string,
    content: string,
    workspace?: string,
    patchPaths?: Readonly<Record<string, boolean>>,
  ) => Promise<{
    applicable: boolean;
    hasErrors: boolean;
    errorCount: number;
    firstErrorLine?: number | null;
    firstErrorColumn?: number | null;
    errors?: Array<{
      line: number;
      column: number;
      kind: string;
      symbol?: string;
    }>;
    errorsTruncated?: boolean;
    moduleExports?: string[];
  }>;
  findReferences?: (
    symbol: string,
  ) => Promise<{
    occurrences: Array<{
      path: string;
      role: string;
      line: number;
    }>;
  }>;
  /** Optional stage-owned safety ceiling. Corrective loops can require a
   * smaller diff than an initial implementation without changing tool
   * semantics or branching on model/provider identity. */
  maxTouchedLines?: number;
}

type WorkspaceSyntaxCheck = Awaited<ReturnType<
  NonNullable<WorkspaceMutationPreflightInput["checkSyntax"]>
>>;

function syntaxErrorSignature(error: {
  kind: string;
  symbol?: string;
}): string {
  return [
    String(error.kind || "").trim(),
    String(error.symbol || "").trim(),
  ].join("\u0000");
}

function completeSyntaxErrorSignatures(
  result: WorkspaceSyntaxCheck,
): string[] | null {
  if (
    result.errorsTruncated ||
    !Array.isArray(result.errors) ||
    result.errors.length !== result.errorCount
  ) {
    return null;
  }
  return result.errors.map(syntaxErrorSignature);
}

/**
 * A file that is already parser-broken must remain repairable in focused
 * steps. Admit only a strict diagnostic subset: the total count decreases,
 * both reports are complete, and no new kind/symbol multiplicity appears.
 * Locations are deliberately excluded because deleting an earlier broken
 * fragment can shift every remaining line without changing the error.
 */
function isStrictlyMonotonicSyntaxRepair(
  previous: WorkspaceSyntaxCheck | null,
  proposed: WorkspaceSyntaxCheck,
): boolean {
  if (
    !previous?.applicable ||
    !previous.hasErrors ||
    proposed.errorCount >= previous.errorCount
  ) {
    return false;
  }
  const previousSignatures = completeSyntaxErrorSignatures(previous);
  const proposedSignatures = completeSyntaxErrorSignatures(proposed);
  if (!previousSignatures || !proposedSignatures) return false;
  const remaining = new Map<string, number>();
  for (const signature of previousSignatures) {
    remaining.set(signature, (remaining.get(signature) || 0) + 1);
  }
  for (const signature of proposedSignatures) {
    const available = remaining.get(signature) || 0;
    if (available <= 0) return false;
    remaining.set(signature, available - 1);
  }
  return true;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function extractApplyPatchRequestedRange(
  patch: string,
  target: string,
): RecoveryReadLease["requestedRange"] {
  const normalizedTarget = String(target || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const lines = String(patch || "").replace(/\r\n/g, "\n").split("\n");
  let inTargetSection = !normalizedTarget;
  for (const line of lines) {
    const fileHeader = line.match(/^\*\*\*\s+(?:Update|Delete)\s+File:\s*(.+)$/);
    if (fileHeader) {
      const headerTarget = fileHeader[1].trim().replace(/\\/g, "/").replace(/^\.\//, "");
      inTargetSection = !normalizedTarget || headerTarget === normalizedTarget;
      continue;
    }
    if (!inTargetSection) continue;
    const hunk = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (!hunk) continue;
    const startLine = Math.max(1, Number(hunk[1]) || 1);
    const maxLines = Math.max(1, Number(hunk[2]) || 1);
    return {
      startLine,
      endLine: startLine + maxLines - 1,
      maxLines,
    };
  }
  return null;
}

async function buildPatchRecoveryMismatchEvidence(input: {
  reason: "invalid_patch" | "search_text_mismatch";
  target: string;
  requestedRange?: RecoveryReadLease["requestedRange"];
  failureIdentity?: string | null;
  readFileMetadata?: WorkspaceMutationPreflightInput["readFileMetadata"];
}): Promise<PatchRecoveryMismatchEvidence> {
  const metadata = input.readFileMetadata
    ? await input.readFileMetadata(input.target).catch(() => null)
    : null;
  return {
    mismatchFingerprint: buildExecutePatchMismatchFingerprint({
      reason: input.reason,
      target: input.target,
      failureIdentity: input.failureIdentity,
    }),
    target: input.target,
    ...(input.requestedRange ? { requestedRange: input.requestedRange } : {}),
    observedVersion: metadata
      ? `${Number(metadata.sizeBytes) || 0}:${Number(metadata.modifiedMs) || 0}`
      : null,
  };
}

export function inferMutationRecoveryRange(
  current: string,
  searchText: string,
): RecoveryReadLease["requestedRange"] {
  const lines = String(current || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const searchLines = String(searchText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 4);
  const identifiers = [...new Set(
    String(searchText || "").match(/[A-Za-z_$][\w$-]{3,}/g) || [],
  )]
    .filter((identifier) =>
      !/^(?:function|return|const|class|import|export|async|await|content|value|path|file|true|false|null|undefined|error|string|object|array|event)$/i.test(
        identifier,
      )
    )
    .slice(0, 32);
  const identifierLineCounts = new Map(identifiers.map((identifier) => [
    identifier,
    lines.reduce((count, line) => count + (line.includes(identifier) ? 1 : 0), 0),
  ]));
  let anchorIndex = -1;
  let anchorScore = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let score = 0;
    for (const identifier of identifiers) {
      const lineCount = identifierLineCounts.get(identifier) || 0;
      if (line.includes(identifier)) {
        score += 18 / Math.max(1, lineCount) + Math.min(8, identifier.length / 3);
      }
      const nearbyStart = Math.max(0, index - 10);
      const nearbyEnd = Math.min(lines.length, index + 11);
      if (
        lineCount > 0 &&
        lines.slice(nearbyStart, nearbyEnd).some((candidate) =>
          candidate.includes(identifier)
        )
      ) {
        score += 4 / Math.max(1, lineCount);
      }
    }
    for (const candidate of searchLines) {
      if (candidate.length >= 12 && line.includes(candidate)) {
        score += 30 + Math.min(30, candidate.length / 4);
      }
    }
    if (score > anchorScore) {
      anchorScore = score;
      anchorIndex = index;
    }
  }
  if (anchorIndex < 0) return null;
  const startLine = Math.max(1, anchorIndex + 1 - 30);
  const endLine = Math.min(Math.max(lines.length, 1), anchorIndex + 1 + 49);
  return {
    startLine,
    endLine,
    maxLines: Math.max(1, endLine - startLine + 1),
  };
}

function buildReplaceMismatchFailureIdentity(searchText: string): string {
  const identifiers = [...new Set(String(searchText || "").match(/[A-Za-z_$][\w$]{2,}/g) || [])]
    .slice(0, 4)
    .join("-");
  return `search-${identifiers || "text"}-${String(searchText || "").length}`;
}

function buildMessage(input: {
  reason: Exclude<WorkspaceMutationPreflightReason, "not_applicable">;
  toolName: string;
  path: string;
  language: "zh" | "en";
  detail?: string;
}): string {
  if (input.language === "en") {
    switch (input.reason) {
      case "missing_content":
        return `MUTATION_PREFLIGHT_BLOCKED: ${input.toolName} for ${input.path} is missing content. Do not ask for approval; retry with complete arguments after reading the target when needed.`;
      case "read_failed":
        return `MUTATION_PREFLIGHT_BLOCKED: Could not read ${input.path} before patching (${input.detail || "read failed"}). Do not ask for approval; read the correct target or report the blocker.`;
      case "search_text_mismatch":
        return `MUTATION_PREFLIGHT_BLOCKED: search_text was not found in ${input.path}. ${input.detail ? `Copy the exact lines from this source and retry:\n${input.detail}` : "Read the relevant current source before retrying."}`;
      case "search_text_ambiguous":
        return `MUTATION_PREFLIGHT_BLOCKED: search_text occurs more than once in ${input.path}. Expand it to one unique exact block from the visible source before retrying.`;
      case "empty_change":
        return `MUTATION_PREFLIGHT_BLOCKED: ${input.toolName} leaves ${input.path} unchanged. The proposed replacement matches the current content. No files were written.`;
      case "identical_content":
        return `MUTATION_PREFLIGHT_BLOCKED: write_file content is identical to ${input.path}. Do not ask for approval; choose a real edit, validation, or a blocker report.`;
      case "existing_file_requires_patch":
        return `MUTATION_PREFLIGHT_BLOCKED: write_file cannot overwrite the existing file ${input.path}. Use replace_in_file or apply_patch so the existing implementation and a bounded diff remain authoritative.`;
      case "oversized_change":
        return `MUTATION_PREFLIGHT_BLOCKED: The proposed edit to ${input.path} is too large for one mutation (${input.detail || "oversized change"}). Preserve the existing architecture and split the repair into focused, evidence-backed edits.`;
      case "outside_workspace":
        return `MUTATION_PREFLIGHT_BLOCKED: ${input.path} is outside the active workspace. Choose a workspace-relative target; external temporary files are not mutation authority for this task.`;
      case "invalid_patch":
        return `MUTATION_PREFLIGHT_BLOCKED: apply_patch is invalid or would not apply (${input.detail || "invalid patch"}). Correct the patch from the active source observation; reread only for a changed version or a genuinely missing range.`;
      case "public_contract_break":
        return `MUTATION_PREFLIGHT_BLOCKED: The proposed change removes a module export that still has a workspace import (${input.detail || "public contract would be broken"}). No file was changed; preserve the export or update its callers in the same coherent repair.`;
      case "unity_predefined_assembly_reference":
        return `MUTATION_PREFLIGHT_BLOCKED: ${input.path} would add a reference to Unity's predefined script assembly ${input.detail}. Find the owning named assembly for the required types and use its declared name or GUID. No file was changed.`;
      case "syntax_error":
        return `MUTATION_PREFLIGHT_BLOCKED: The proposed content for ${input.path} has a parser-confirmed syntax error (${input.detail || "invalid syntax"}). No file was changed; correct the edit from the active source observation.`;
    }
  }

  switch (input.reason) {
    case "missing_content":
      return `MUTATION_PREFLIGHT_BLOCKED: ${input.toolName} 写入 ${input.path} 缺少 content。不要请求用户审批；请在必要时先读取目标，再用完整参数重试。`;
    case "read_failed":
      return `MUTATION_PREFLIGHT_BLOCKED: patch 前无法读取 ${input.path}（${input.detail || "读取失败"}）。不要请求用户审批；请读取正确目标或明确阻塞。`;
    case "search_text_mismatch":
      return `MUTATION_PREFLIGHT_BLOCKED: search_text 在 ${input.path} 中未精确匹配。${input.detail ? `请复制以下当前源码，修正 search_text 后重试：\n${input.detail}` : "请读取相关的最新源码后再试。"}`;
    case "search_text_ambiguous":
      return `MUTATION_PREFLIGHT_BLOCKED: search_text 在 ${input.path} 中出现多次。请依据已显示源码将其扩展为唯一的精确文本块后重试。`;
    case "empty_change":
      return `MUTATION_PREFLIGHT_BLOCKED: ${input.toolName} 对 ${input.path} 的替换结果与当前内容相同。本次没有写入任何文件。`;
    case "identical_content":
      return `MUTATION_PREFLIGHT_BLOCKED: write_file 内容与 ${input.path} 完全相同。不要请求用户审批；请改为真实改动、验证或阻塞说明。`;
    case "existing_file_requires_patch":
      return `MUTATION_PREFLIGHT_BLOCKED: write_file 不能覆盖已有文件 ${input.path}。请使用 replace_in_file 或 apply_patch，让现有实现保持权威并保留有限 diff。`;
    case "oversized_change":
      return `MUTATION_PREFLIGHT_BLOCKED: 对 ${input.path} 的单次修改过大（${input.detail || "改动范围过大"}）。请保留现有架构，并把修复拆成基于证据的精确修改。`;
    case "outside_workspace":
      return `MUTATION_PREFLIGHT_BLOCKED: ${input.path} 位于当前工作区之外。请选择工作区内的相对目标；外部临时文件不是本任务的修改权威。`;
    case "invalid_patch":
      return `MUTATION_PREFLIGHT_BLOCKED: apply_patch 无效或无法应用（${input.detail || "无效 patch"}）。请依据当前源码观察修正 patch；只有版本变化或确实缺少范围时才重新读取。`;
    case "public_contract_break":
      return `MUTATION_PREFLIGHT_BLOCKED: 拟议修改删除了仍被工作区导入的模块导出（${input.detail || "会破坏公共契约"}）。文件尚未修改；请保留该导出，或在同一完整修复中同步更新调用方。`;
    case "unity_predefined_assembly_reference":
      return `MUTATION_PREFLIGHT_BLOCKED: ${input.path} 将新增对 Unity 预定义脚本程序集 ${input.detail} 的引用。请查明所需类型所在的命名程序集，并使用其声明名称或 GUID。文件尚未修改。`;
    case "syntax_error":
      return `MUTATION_PREFLIGHT_BLOCKED: ${input.path} 的拟写入内容存在解析器确认的语法错误（${input.detail || "语法无效"}）。文件尚未修改；请依据当前源码观察修正编辑。`;
  }
}

const MAX_SINGLE_MUTATION_LINES = 2500;
const LARGE_FILE_LINES = 200;
const MAX_EXISTING_FILE_REPLACEMENT_RATIO = 1.0;

function isAllowedMutationPath(
  requestedPath: string,
  workspaceRoot?: string,
  fullAccess = false,
): boolean {
  const requested = requestedPath.trim().replace(/\\/g, "/");
  const root = String(workspaceRoot || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (requested.split("/").includes("..")) return false;
  if (!requested || !root) return true;
  const absolute = requested.startsWith("/") ||
    /^[A-Za-z]:\//.test(requested);
  if (!absolute || fullAccess) return true;
  const normalized = requested.replace(/\/+/g, "/").replace(/\/+$/, "");
  return normalized === root || normalized.startsWith(`${root}/`);
}

function applyPatchTargets(patch: string): string[] {
  return [...patch.matchAll(
    /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File:|Move to:)\s*(.+)$/gm,
  )]
    .map((match) => String(match[1] || "").trim())
    .filter(Boolean);
}

function lineCount(value: string): number {
  if (!value) return 0;
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").length;
}

function oversizedChangeCountsDetail(input: {
  current: string;
  removedLines: number;
  addedLines: number;
  maxTouchedLines?: number;
}): string | null {
  const currentLines = Math.max(1, lineCount(input.current));
  const touchedLines = Math.max(input.removedLines, input.addedLines);
  const maxTouchedLines = Math.max(
    1,
    Math.min(
      MAX_SINGLE_MUTATION_LINES,
      Math.floor(Number(input.maxTouchedLines) || MAX_SINGLE_MUTATION_LINES),
    ),
  );
  if (
    touchedLines <= maxTouchedLines &&
    (
      currentLines < LARGE_FILE_LINES ||
      Math.max(input.removedLines, input.addedLines) / currentLines <
        MAX_EXISTING_FILE_REPLACEMENT_RATIO
    )
  ) {
    return null;
  }
  return `${touchedLines} touched lines across a ${currentLines}-line existing file (limit ${maxTouchedLines})`;
}

function oversizedChangeDetail(input: {
  current: string;
  removed: string;
  added: string;
  maxTouchedLines?: number;
}): string | null {
  return oversizedChangeCountsDetail({
    current: input.current,
    removedLines: lineCount(input.removed),
    addedLines: lineCount(input.added),
    maxTouchedLines: input.maxTouchedLines,
  });
}

function blocked(input: {
  reason: Exclude<WorkspaceMutationPreflightReason, "not_applicable">;
  toolName: string;
  path: string;
  language: "zh" | "en";
  detail?: string;
  recoveryKind?: WorkspaceMutationPreflightResult["recoveryKind"];
  patchRecoveryMismatch?: PatchRecoveryMismatchEvidence;
}): WorkspaceMutationPreflightResult {
  return {
    ok: false,
    reason: input.reason,
    message: buildMessage(input),
    path: input.path,
    ...(input.recoveryKind ? { recoveryKind: input.recoveryKind } : {}),
    ...(input.patchRecoveryMismatch
      ? { patchRecoveryMismatch: input.patchRecoveryMismatch }
      : {}),
  };
}

async function blockedPostImageResult(
  input: WorkspaceMutationPreflightInput,
  path: string,
  content: string,
  language: "zh" | "en",
  previousContent?: string,
  patchPaths?: Readonly<Record<string, boolean>>,
): Promise<WorkspaceMutationPreflightResult | null> {
  if (input.unityProject && /\.asmdef$/i.test(path)) {
    const relative = normalizeValidationWorkspaceCwd(path, input.workspaceRoot);
    if (relative && /^(?:Assets|Packages)\//i.test(relative)) {
      const introduced = introducedUnityPredefinedReferences(previousContent, content);
      if (introduced.length) return blocked({
        reason: "unity_predefined_assembly_reference",
        toolName: input.toolName,
        path,
        language,
        detail: introduced.map(name => JSON.stringify(name)).join(", "),
        recoveryKind: "mutation_rejected",
      });
    }
  }
  if (!input.checkSyntax) return null;
  const checked = await input.checkSyntax(path, content, input.workspaceRoot, patchPaths);
  if (!checked.applicable || !checked.hasErrors) return null;
  const previous = previousContent === undefined
    ? null
    : await input.checkSyntax(path, previousContent, input.workspaceRoot);
  if (isStrictlyMonotonicSyntaxRepair(previous, checked)) return null;
  const reportedErrors = (checked.errors || [])
    .filter((error) =>
      Number(error?.line) > 0 && Number(error?.column) > 0
    )
    .slice(0, 8);
  const location = reportedErrors.length > 0
    ? reportedErrors.map((error) =>
        `${path}:${Math.floor(error.line)}:${Math.floor(error.column)}${
          String(error.kind || "").trim()
            ? ` ${String(error.kind).trim().slice(0, 80)}${
                String(error.symbol || "").trim()
                  ? `(${String(error.symbol).trim().slice(0, 120)})`
                  : ""
              }`
            : ""
        }`
      ).join(", ")
    : checked.firstErrorLine
      ? `${path}:${checked.firstErrorLine}:${checked.firstErrorColumn || 1}`
      : path;
  const progress = previous?.applicable && previous.hasErrors
    ? `; pre-existing ${previous.errorCount} -> proposed ${checked.errorCount}`
    : "";
  const duplicateExportSymbols = [...new Set(
    reportedErrors
      .filter((error) => error.kind === "duplicate_export")
      .map((error) => String(error.symbol || "").trim())
      .filter(Boolean),
  )];
  const duplicateExportRecovery = duplicateExportSymbols.length > 0
    ? language === "en"
      ? `; duplicate export means the proposed post-image already has another declaration for ${duplicateExportSymbols.join(", ")}. Keep the existing valid declaration and remove only the corrupted or obsolete fragment instead of adding a second export`
      : `；重复导出表示拟写入结果中已经存在 ${duplicateExportSymbols.join("、")} 的另一处声明。请保留现有有效声明，只删除损坏或过期片段，不要再新增同名 export`
    : "";
  return blocked({
    reason: "syntax_error",
    toolName: input.toolName,
    path,
    language,
    detail:
      `${location}${
        checked.errorsTruncated ? ", additional parser errors omitted" : ""
      }; ${Math.max(1, checked.errorCount)} parser error(s)${progress}${duplicateExportRecovery}`,
    recoveryKind: "mutation_rejected",
  });
}

interface WorkspaceMutationPostImage {
  readonly path: string;
  readonly oldContent: string;
  readonly newContent: string;
}

async function blockedPublicContractResult(
  _input: WorkspaceMutationPreflightInput,
  _changes: readonly WorkspaceMutationPostImage[],
  _language: "zh" | "en",
): Promise<WorkspaceMutationPreflightResult | null> {
  // Inspired by gg-framework: do not deadlock sequential multi-file refactors
  // (e.g. renaming/updating an export in file A before updating its import in
  // file B). Automatic file checkpoints protect against broken intermediate
  // states and compiler/test validation verifies the final integrated state.
  return null;
}

export async function preflightWorkspaceMutation(
  input: WorkspaceMutationPreflightInput,
): Promise<WorkspaceMutationPreflightResult> {
  const language = input.language === "en" ? "en" : "zh";
  const toolName = String(input.toolName || "");
  const path = asText(input.args.path).trim();

  if (toolName !== "replace_in_file" && toolName !== "write_file" && toolName !== "apply_patch") {
    return { ok: true, reason: "not_applicable" };
  }

  if (toolName === "apply_patch") {
    const patch = input.args.patch;
    if (typeof patch !== "string" || !patch.trim()) {
      return blocked({ reason: "missing_content", toolName, path: "patch", language });
    }
    const externalTarget = applyPatchTargets(patch).find((target) =>
      !isAllowedMutationPath(target, input.workspaceRoot)
    );
    if (externalTarget) {
      return blocked({
        reason: "outside_workspace",
        toolName,
        path: externalTarget,
        language,
        recoveryKind: "target_invalid",
      });
    }
    const patchTarget = summarizeApplyPatchTarget(patch) ||
      patch.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/m)?.[1]?.trim() ||
      "patch";
    const preview = await previewApplyPatch(
      patch,
      input.readFile,
      input.probeFileAvailability,
      input.acceptPatchMatch,
    );
    if (!preview.ok) {
      const recoveryTarget = preview.failurePath || preview.sourceMismatch?.target || patchTarget;
      const recoveryKind = preview.failureKind === "source_mismatch"
        ? "source_mismatch"
        : preview.failureKind === "target_unavailable"
          ? "target_invalid"
          : "mutation_rejected";
      const patchRecoveryMismatch = recoveryKind === "source_mismatch"
        ? await buildPatchRecoveryMismatchEvidence({
            reason: "invalid_patch",
            target: recoveryTarget,
            requestedRange: extractApplyPatchRequestedRange(patch, recoveryTarget) || (preview.sourceMismatch && inferMutationRecoveryRange(
              preview.sourceMismatch.currentContent, preview.sourceMismatch.oldText,
            )),
            readFileMetadata: input.readFileMetadata,
          })
        : undefined;
      return blocked({
        reason: preview.failureKind === "empty_change" ? "empty_change" : "invalid_patch",
        toolName,
        path: recoveryTarget,
        language,
        detail: preview.error,
        recoveryKind,
        patchRecoveryMismatch,
      });
    }
    const parsedPatch = parseApplyPatch(patch);
    for (const change of preview.changes) {
      if (change.kind !== "update") continue;
      const operations = parsedPatch.ok
        ? parsedPatch.operations.filter((operation) =>
            operation.kind === "update" && operation.path === change.path
          )
        : [];
      const detail = oversizedChangeCountsDetail({
        current: change.oldContent,
        removedLines: operations.reduce(
          (total, operation) =>
            total + operation.hunks.reduce(
              (sum, hunk) => sum + lineCount(hunk.oldText),
              0,
            ),
          0,
        ),
        addedLines: operations.reduce(
          (total, operation) =>
            total + operation.hunks.reduce(
              (sum, hunk) => sum + lineCount(hunk.newText),
              0,
          ),
          0,
        ),
        maxTouchedLines: input.maxTouchedLines,
      });
      if (detail) {
        return blocked({
          reason: "oversized_change",
          toolName,
          path: change.path,
          language,
          detail,
          recoveryKind: "mutation_rejected",
        });
      }
    }
    const patchPaths = Object.fromEntries(preview.changes.map(change => [change.path, change.kind !== "delete"]));
    for (const change of preview.changes) {
      if (change.kind === "delete") continue;
      const postImageFailure = await blockedPostImageResult(
        input,
        change.path,
        change.newContent,
        language,
        change.kind === "update" ? change.oldContent : undefined,
        patchPaths,
      );
      if (postImageFailure) return postImageFailure;
    }
    const publicContractFailure = await blockedPublicContractResult(
      input,
      preview.changes
        .filter((change) => change.kind !== "add")
        .map((change) => ({
          path: change.path,
          oldContent: change.oldContent,
          newContent: change.newContent,
        })),
      language,
    );
    if (publicContractFailure) return publicContractFailure;
    return { ok: true, postImages: preview.changes.map(change => ({
      path: change.path, content: change.kind === "delete" ? null : change.newContent,
    })) };
  }

  if (toolName === "write_file") {
    const content = input.args.content;
    if (typeof content !== "string") {
      return blocked({ reason: "missing_content", toolName, path: path || "(missing path)", language });
    }
    if (!path) return { ok: true };
    if (!isAllowedMutationPath(path, input.workspaceRoot, input.fullAccess)) {
      return blocked({
        reason: "outside_workspace",
        toolName,
        path,
        language,
        recoveryKind: "target_invalid",
      });
    }
    let current: string | undefined;
    try {
      current = await input.readFile(path);
    } catch (error) {
      const availability = await input.probeFileAvailability?.(path).catch(() => "unknown");
      if (availability !== "absent") {
        return blocked({
          reason: "read_failed", toolName, path, language,
          detail: error instanceof Error ? error.message : String(error || "read failed"),
          recoveryKind: "target_invalid",
        });
      }
    }
    if (current !== undefined) {
      if (current === content) {
        return blocked({ reason: "identical_content", toolName, path, language });
      }
      const postImageFailure = await blockedPostImageResult(input, path, content, language, current);
      if (postImageFailure) return postImageFailure;
      recordWorkspaceFileCheckpoint({
        sessionKey: input.sessionKey, workspace: input.workspaceRoot, path,
        existedBefore: true, previousContent: current, toolName,
      });
      return { ok: true, writeFileTarget: { path, exists: true, content: current }, postImages: [{ path, content }] };
    }
    const postImageFailure = await blockedPostImageResult(input, path, content, language);
    if (postImageFailure) return postImageFailure;
    recordWorkspaceFileCheckpoint({
      sessionKey: input.sessionKey, workspace: input.workspaceRoot, path,
      existedBefore: false, previousContent: null, toolName,
    });
    return { ok: true, writeFileTarget: { path, exists: false }, postImages: [{ path, content }] };
  }

  const searchText = asText(input.args.search_text);
  const replaceText = asText(input.args.replace_text);
  if (!isAllowedMutationPath(path, input.workspaceRoot, input.fullAccess)) {
    return blocked({
      reason: "outside_workspace",
      toolName,
      path,
      language,
      recoveryKind: "target_invalid",
    });
  }
  if (!path || !searchText) return { ok: true };

  let current: string;
  try {
    current = await input.readFile(path);
  } catch (error) {
    return blocked({
      reason: "read_failed",
      toolName,
      path,
      language,
      detail: error instanceof Error ? error.message : String(error || ""),
      recoveryKind: "target_invalid",
    });
  }

  if (!current.includes(searchText)) {
    const inferredRange =
      normalizeRecoveryReadRange(input.args) ||
      inferMutationRecoveryRange(current, searchText);
    const patchRecoveryMismatch = await buildPatchRecoveryMismatchEvidence({
      reason: "search_text_mismatch",
      target: path,
      requestedRange: inferredRange,
      failureIdentity: buildReplaceMismatchFailureIdentity(searchText),
      readFileMetadata: input.readFileMetadata,
    });
    const currentLines = current.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const snippetStart = inferredRange ? Math.max(1, inferredRange.startLine ?? 1) : 1;
    const snippetEnd = inferredRange
      ? Math.min(currentLines.length, snippetStart + 35)
      : Math.min(currentLines.length, 35);
    const nearbyExcerpt = currentLines
      .slice(snippetStart - 1, snippetEnd)
      .join("\n")
      .slice(0, 2400);
    const detail = input.includeRecoverySource !== false && nearbyExcerpt
      ? `[${path}:${snippetStart}-${snippetEnd}]\n${nearbyExcerpt}`
      : undefined;
    return blocked({
      reason: "search_text_mismatch",
      toolName,
      path,
      language,
      detail,
      recoveryKind: "source_mismatch",
      patchRecoveryMismatch,
    });
  }
  const firstMatch = current.indexOf(searchText);
  if (current.indexOf(searchText, firstMatch + 1) >= 0) {
    return blocked({
      reason: "search_text_ambiguous",
      toolName,
      path,
      language,
      recoveryKind: "mutation_rejected",
    });
  }
  const updated = current.replace(searchText, () => replaceText);
  if (updated === current) {
    return blocked({ reason: "empty_change", toolName, path, language });
  }
  const oversizedDetail = oversizedChangeDetail({
    current,
    removed: searchText,
    added: replaceText,
    maxTouchedLines: input.maxTouchedLines,
  });
  if (oversizedDetail) {
    return blocked({
      reason: "oversized_change",
      toolName,
      path,
      language,
      detail: oversizedDetail,
      recoveryKind: "mutation_rejected",
    });
  }

  const postImageFailure = await blockedPostImageResult(
    input,
    path,
    updated,
    language,
    current,
  );
  if (postImageFailure) return postImageFailure;
  recordWorkspaceFileCheckpoint({
    sessionKey: input.sessionKey,
    workspace: input.workspaceRoot,
    path,
    existedBefore: true,
    previousContent: current,
    toolName,
  });
  return (await blockedPublicContractResult(
    input,
    [{ path, oldContent: current, newContent: updated }],
    language,
  )) || { ok: true, postImages: [{ path, content: updated }] };
}
