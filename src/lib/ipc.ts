// region: Tauri IPC 类型定义

import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ShellPermissionWatch } from "./systemPermission";
import type { KnowledgeReference } from "./knowledgeReferences";
export type { KnowledgeReference } from "./knowledgeReferences";
import type { PlanDocumentRef, SavePlanDocumentInput } from "./planDocuments";
export type { PlanDocumentOwner, PlanDocumentRef, PlanDocumentScope, SavePlanDocumentInput } from "./planDocuments";
import type { GithubSkillSource } from "./githubSkillSource";
import type { WebSearchProvider, WebSearchServiceStatus } from "./networkRead";
import { normalizeRuntimeV2Checkpoint, serializeRuntimeV2CheckpointMap } from "./runtime/checkpoint";
import { isRuntimeV2TurnTerminallyClosed } from "./runtime/terminal";
import { mergeRuntimeV2CheckpointMaps } from "./runtime/checkpointMerge";
import { redactTerminalCredentials } from "./terminalCredentials";
import type { CommandJobOwner, CommandJobSnapshot } from "./commandJobs";
import { resolveSessionWorkspaceKey } from "./sessionTypes";
import type { WorkspaceInstructionReceipt } from "./workspaceInstruction";
import { normalizeWorkspaceInstructionLedger } from "../store/workspaceTurnQueue";
import { reconcileRecoveredWorkspacePlaceholders } from "../store/workspaceInstructionRecovery";
import {
  createProjectSessionMutationCoordinator,
  isProjectSessionAdmissionProjectionOwned,
  type ProjectSessionSaveOptions,
} from "./projectSessionMutationCoordinator";

const projectSessionMutations = createProjectSessionMutationCoordinator();
const projectSessionRevisionByOwner = new Map<string, number>();
const projectSessionLedgerByOwner = new Map<string, {
  revision: number;
  checkpoints: unknown;
  returnedInstructions: unknown[];
  workspaceTurnQueue?: unknown;
}>();

function projectSessionOwnerKey(workspace: string, sessionId: number | string): string {
  return `${workspace}\u0000${String(sessionId)}`;
}

function normalizeProjectSessionStorageRevision(value: unknown): number | null {
  const revision = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

function rememberProjectSessionRevision(ownerKey: string, session: unknown): void {
  const revision = normalizeProjectSessionStorageRevision((session as any)?.storageRevision);
  if (revision === null) return;
  const current = projectSessionRevisionByOwner.get(ownerKey);
  // Read APIs can settle after a newer save. Never let an older projection
  // roll the process-local CAS fence backward.
  if (current === undefined || revision > current) {
    projectSessionRevisionByOwner.set(ownerKey, revision);
  }
}

function rememberProjectSessionLedger(ownerKey: string, session: any): void {
  const revision = normalizeProjectSessionStorageRevision(session?.storageRevision);
  if (revision === null || revision !== projectSessionRevisionByOwner.get(ownerKey) ||
      !isProjectSessionObject(session?.runtimeSnapshot)) return;
  const returnedInstructions = projectSessionTranscriptRows(session.runtimeSnapshot.workspaceInstructionLedger)
    .filter(entry => entry?.returnedToComposer === true);
  projectSessionLedgerByOwner.delete(ownerKey);
  projectSessionLedgerByOwner.set(ownerKey, {
    revision,
    checkpoints: session.runtimeSnapshot.runtimeV2Checkpoints,
    returnedInstructions,
    workspaceTurnQueue: returnedInstructions.length > 0 ? session.runtimeSnapshot.workspaceTurnQueue : undefined,
  });
  if (projectSessionLedgerByOwner.size > 8) {
    const oldest = projectSessionLedgerByOwner.keys().next().value;
    if (oldest !== undefined) projectSessionLedgerByOwner.delete(oldest);
  }
}

function rememberProjectSessionList(workspace: string, sessions: unknown): void {
  if (!Array.isArray(sessions)) return;
  sessions.forEach((session) => {
    const sessionId = (session as any)?.id;
    if (typeof sessionId !== "number" && typeof sessionId !== "string") return;
    rememberProjectSessionRevision(projectSessionOwnerKey(workspace, sessionId), session);
  });
}

function clearProjectSessionRevision(ownerKey: string): void {
  projectSessionRevisionByOwner.delete(ownerKey);
  projectSessionLedgerByOwner.delete(ownerKey);
}

function clearWorkspaceProjectSessionRevisions(workspace: string): void {
  const ownerPrefix = `${workspace}\u0000`;
  for (const ownerKey of projectSessionRevisionByOwner.keys()) {
    if (ownerKey.startsWith(ownerPrefix)) {
      clearProjectSessionRevision(ownerKey);
    }
  }
}

function isProjectSessionObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function projectSessionTranscriptRows(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function projectSessionTranscriptRowId(value: unknown): string | null {
  if (!isProjectSessionObject(value)) return null;
  const id = value.id;
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  if (typeof id !== "string") return null;
  const normalized = id.trim();
  return normalized || null;
}

function returnedWorkspaceInstructions(ledger: unknown, sessionKey: string, sessionEpoch: string) {
  const returned = projectSessionTranscriptRows(ledger).filter(entry => entry?.returnedToComposer === true);
  return normalizeWorkspaceInstructionLedger(returned, sessionKey, sessionEpoch);
}

export function filterReturnedWorkspaceTranscript<TTurn, TBlock>(input: {
  conversationTurns: readonly TTurn[];
  taskFlow: readonly TBlock[];
  ledger: unknown;
  sessionKey: string;
  sessionEpoch: string;
}): { conversationTurns: TTurn[]; taskFlow: TBlock[] } {
  const receiptsByTurn = new Map(returnedWorkspaceInstructions(input.ledger, input.sessionKey, input.sessionEpoch)
    .map(({ receipt }) => [receipt.turnId, receipt]));
  const replacementTurns = new Set<string>();
  const conversationTurns = input.conversationTurns.filter(turn => {
    if (!isProjectSessionObject(turn)) return true;
    const receipt = receiptsByTurn.get(turn.id);
    if (!receipt) return true;
    if (turn.workspaceInstructionReceiptId === receipt.receiptId &&
      turn.clientSubmissionId === receipt.clientSubmissionId) return false;
    replacementTurns.add(receipt.turnId);
    return true;
  });
  const taskFlow = input.taskFlow.filter(block => {
    if (!isProjectSessionObject(block) || block.type !== "user") return true;
    const receipt = receiptsByTurn.get(block.turnId);
    return !receipt || replacementTurns.has(receipt.turnId) ||
      projectSessionTranscriptRowId(block) !== String(receipt.userBlockId);
  });
  return { conversationTurns, taskFlow };
}

function isSameWorkspaceInstructionReceipt(value: unknown, receipt: WorkspaceInstructionReceipt): boolean {
  return isProjectSessionObject(value) &&
    value.receiptId === receipt.receiptId && value.clientSubmissionId === receipt.clientSubmissionId &&
    value.sessionKey === receipt.sessionKey && value.sessionEpoch === receipt.sessionEpoch &&
    value.turnId === receipt.turnId && value.userBlockId === receipt.userBlockId;
}

function isWorkspaceQueueOwner(queue: unknown, sessionKey: string, sessionEpoch: string): queue is Record<string, any> {
  return isProjectSessionObject(queue) && queue.sessionKey === sessionKey && queue.sessionEpoch === sessionEpoch &&
    Number.isSafeInteger(queue.version) && Array.isArray(queue.entries);
}

function mergeProjectSessionTranscriptRows(existing: readonly any[], incoming: readonly any[]): any[] {
  const rows = [...existing];
  const positions = new Map<string, number>();
  rows.forEach((row, index) => {
    const id = projectSessionTranscriptRowId(row);
    if (id) positions.set(id, index);
  });
  incoming.forEach((row) => {
    const id = projectSessionTranscriptRowId(row);
    const position = id ? positions.get(id) : undefined;
    if (position !== undefined) {
      rows[position] = row;
      return;
    }
    if (id) positions.set(id, rows.length);
    rows.push(row);
  });
  return rows;
}

function projectSessionTranscriptIsPartial(session: unknown): boolean {
  if (!isProjectSessionObject(session)) return false;
  const runtime = isProjectSessionObject(session.runtimeSnapshot)
    ? session.runtimeSnapshot
    : null;
  return session.transcriptPartial === true || runtime?.transcriptPartial === true;
}

function projectSessionSaveNeedsTranscriptBase(session: unknown): boolean {
  if (!isProjectSessionObject(session)) return false;
  const runtime = isProjectSessionObject(session.runtimeSnapshot)
    ? session.runtimeSnapshot
    : null;
  return projectSessionTranscriptIsPartial(session) ||
    projectSessionTranscriptRows(session.messages).length === 0 ||
    projectSessionTranscriptRows(runtime?.conversationTurns).length === 0;
}

/** A non-empty cached transcript can still be older than a completed
 * workspace Turn. Only fetch its full base when a verified, same-epoch tail
 * is absent. Normal full saves and intentional Session resets stay cheap. */
function missingTerminalTail(session: any, checkpoints: unknown, workspace?: string) {
  const epoch = session?.planLifecycleEpoch ?? session?.runtimeSnapshot?.planLifecycle?.sessionEpoch;
  if (!epoch || !workspace || !isProjectSessionObject(checkpoints) || projectSessionTranscriptIsPartial(session)) return;
  const turns = projectSessionTranscriptRows(session?.runtimeSnapshot?.conversationTurns);
  if (!turns.length) return;
  const ids = new Set(turns.map(row => row?.id));
  const latest = turns.reduce((time, turn) => Math.max(time, Number(turn?.createdAt) || 0), 0);
  const workspaceKey = resolveSessionWorkspaceKey(workspace);
  for (const [turnId, record] of Object.entries(checkpoints)) {
    if (ids.has(turnId) || !(record?.events?.[0]?.at > latest)) continue;
    const checkpoint = normalizeRuntimeV2Checkpoint(record, {
      turnId, workspaceKey, sessionKey: `${workspaceKey}:${session.id}`, sessionEpoch: epoch,
    });
    if (checkpoint && checkpoint.aggregate.run?.identity.parentRunId === null &&
        isRuntimeV2TurnTerminallyClosed(checkpoint.aggregate)) return checkpoint.owner;
  }
}

export function prepareProjectSessionSnapshotForSave(session: any, existing: unknown, workspace?: string): any {
  const incoming = isProjectSessionObject(session) ? session : {};
  const current = isProjectSessionObject(existing) ? existing : {};
  const incomingRuntime = isProjectSessionObject(incoming.runtimeSnapshot)
    ? incoming.runtimeSnapshot
    : null;
  const currentRuntime = isProjectSessionObject(current.runtimeSnapshot)
    ? current.runtimeSnapshot
    : null;
  const incomingMessages = projectSessionTranscriptRows(incoming.messages);
  const incomingTurns = projectSessionTranscriptRows(incomingRuntime?.conversationTurns);
  const partial = projectSessionTranscriptIsPartial(incoming);
  const scope = workspace ?? incoming.workspaceRoot ?? current.workspaceRoot;
  const sessionId = projectSessionTranscriptRowId(incoming);
  const sessionKey = typeof scope === "string" && sessionId
    ? `${resolveSessionWorkspaceKey(scope)}:${sessionId}`
    : incomingRuntime?.planLifecycle?.sessionKey;
  const sessionEpoch = incoming.planLifecycleEpoch ?? incomingRuntime?.planLifecycle?.sessionEpoch;
  // Reconcile the saved base before merging by ID. Otherwise a paged save can
  // resurrect a retired placeholder and overwrite the block that owned its ID.
  const base = {
    ...currentRuntime,
    taskFlow: projectSessionTranscriptRows(current.messages),
    conversationTurns: projectSessionTranscriptRows(currentRuntime?.conversationTurns),
  };
  const existingTranscript = partial && typeof sessionKey === "string" && typeof sessionEpoch === "string"
    ? reconcileRecoveredWorkspacePlaceholders(base, sessionKey, sessionEpoch) : base;
  const existingMessages = projectSessionTranscriptRows(existingTranscript.taskFlow);
  const existingTurns = projectSessionTranscriptRows(existingTranscript.conversationTurns);
  const missing = missingTerminalTail(incoming, currentRuntime?.runtimeV2Checkpoints, scope);
  if (missing && existingTurns.some(turn => turn.id === missing.turnId && turn.clientSubmissionId === missing.clientSubmissionId) &&
      existingMessages.some(row => row.turnId === missing.turnId && row.visibility === "assistant_final") &&
      incomingTurns.every(turn => existingTurns.some(saved => saved.id === turn.id))) {
    // Preserve the whole newer projection including receipt IDs, not just
    // the checkpoint. Still reject divergent histories through the usual merge.
    return { ...incoming, ...current, runtimeSnapshot: { ...currentRuntime,
      runtimeV2Checkpoints: serializeRuntimeV2CheckpointMap(mergeRuntimeV2CheckpointMaps(
        currentRuntime?.runtimeV2Checkpoints, incomingRuntime?.runtimeV2Checkpoints,
      )),
    } };
  }

  let messages = partial
    ? mergeProjectSessionTranscriptRows(existingMessages, incomingMessages)
    : [...incomingMessages];
  let turns = partial
    ? mergeProjectSessionTranscriptRows(existingTurns, incomingTurns)
    : [...incomingTurns];
  if (messages.length === 0 && existingMessages.length > 0) {
    messages = [...existingMessages];
  }
  if (turns.length === 0 && existingTurns.length > 0) {
    turns = [...existingTurns];
  }

  const runtimeSnapshot: Record<string, any> = {
    ...(currentRuntime || {}),
    ...(incomingRuntime || {}),
    taskFlow: messages,
    conversationTurns: turns,
  };
  if (typeof sessionKey === "string" && typeof sessionEpoch === "string") {
    const returned = [
      ...returnedWorkspaceInstructions(currentRuntime?.workspaceInstructionLedger, sessionKey, sessionEpoch),
      ...returnedWorkspaceInstructions(incomingRuntime?.workspaceInstructionLedger, sessionKey, sessionEpoch),
    ];
    if (returned.length > 0) {
      const ledger = [...projectSessionTranscriptRows(runtimeSnapshot.workspaceInstructionLedger)];
      for (const entry of returned) {
        const index = ledger.findIndex(candidate => isSameWorkspaceInstructionReceipt(candidate?.receipt, entry.receipt));
        if (index === -1) ledger.push(entry);
        else ledger[index] = entry;
      }
      runtimeSnapshot.workspaceInstructionLedger = ledger;
      const filtered = filterReturnedWorkspaceTranscript({
        conversationTurns: turns, taskFlow: messages, ledger, sessionKey, sessionEpoch,
      });
      messages = runtimeSnapshot.taskFlow = filtered.taskFlow;
      turns = runtimeSnapshot.conversationTurns = filtered.conversationTurns;
      const previousQueue = currentRuntime?.workspaceTurnQueue;
      const incomingQueue = runtimeSnapshot.workspaceTurnQueue;
      // A rebased save may carry the queue version from before the Stop or
      // from before the Composer consumed the returned draft payload.
      const queue = isWorkspaceQueueOwner(previousQueue, sessionKey, sessionEpoch) &&
        isWorkspaceQueueOwner(incomingQueue, sessionKey, sessionEpoch) && previousQueue.version > incomingQueue.version
        ? previousQueue : incomingQueue;
      if (isProjectSessionObject(queue) && Array.isArray(queue.entries)) {
        runtimeSnapshot.workspaceTurnQueue = {
          ...queue,
          entries: queue.entries.filter(candidate => !returned.some(entry =>
            isSameWorkspaceInstructionReceipt(candidate?.receipt, entry.receipt))),
        };
      }
    }
  }
  if ("runtimeV2Checkpoints" in runtimeSnapshot) {
    runtimeSnapshot.runtimeV2Checkpoints = serializeRuntimeV2CheckpointMap(mergeRuntimeV2CheckpointMaps(
      currentRuntime?.runtimeV2Checkpoints, incomingRuntime?.runtimeV2Checkpoints,
    ));
  }
  const definedIncoming: Record<string, any> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) {
      definedIncoming[key] = value;
    }
  }
  return {
    ...current,
    ...definedIncoming,
    messages,
    messageCount: messages.length,
    turnCount: turns.length,
    runtimeSnapshot,
  };
}

export interface PtyDataPayload {
  sessionKey?: string;
  session_key?: string;
  chunk: string;
}

export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink?: boolean;
}

export interface FileMetadata {
  path: string;
  sizeBytes: number;
  modifiedMs: number;
}

export interface ProjectInitTargetSnapshot {
  canonicalWorkspace: string;
  targetPath: string;
  exists: boolean;
  content: string;
  contentVersion: string | null;
}

export interface ProjectInitCommitResult {
  canonicalWorkspace: string;
  targetPath: string;
  created: boolean;
  unchanged: boolean;
  contentVersion: string;
}

export interface ReadFileWindowResult {
  path: string;
  content: string;
  contentVersion: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  totalChars: number;
  returnedChars: number;
  truncated: boolean;
  nextStartLine?: number | null;
  returnedStartChar?: number | null;
  returnedEndChar?: number | null;
  nextStartChar?: number | null;
}

export interface OpenFileExternalResult {
  path: string;
  opened: boolean;
}

export interface HookCommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

// Only trusted execution adapters construct these owners. Neither IPC accepts a path to a log.
export function storeCommandDiagnostic(workspace: string, owner: import("./commandDiagnostics").CommandDiagnosticOwner,
  body: import("./commandDiagnostics").CommandStreams) {
  return invoke<void>("store_command_diagnostic", { workspace, owner, body });
}

export function readCommandDiagnostic(workspace: string, owner: import("./commandDiagnostics").CommandDiagnosticOwner,
  stream: keyof import("./commandDiagnostics").CommandStreams, fullAccess: boolean) {
  return invoke<string>("read_command_diagnostic", { workspace, owner, stream, fullAccess });
}

export interface TerminalCommandOutput {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  success: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface BrowserEvaluateInput {
  url: string;
  actions?: string;
  checks?: string;
  waitForText?: string;
  waitForSelector?: string;
  screenshot?: boolean;
  failOnConsoleError?: boolean;
  timeoutMs?: number;
  startCommand?: string;
  startCwd?: string;
  readyTimeoutMs?: number;
  permissionApproval?: ShellPermissionApproval;
}

export interface BrowserEvaluateResult {
  ok: boolean;
  failureType?: string | null;
  failureSummary?: string;
  failureReasons?: string[];
  failureFingerprint?: string | null;
  validationSpecError?: Record<string, unknown> | null;
  failedAction?: Record<string, unknown> | null;
  blankPage?: boolean;
  url?: string;
  finalUrl?: string;
  status?: number | null;
  title?: string;
  actions?: Array<Record<string, unknown>>;
  assertions?: Array<Record<string, unknown>>;
  consoleMessages?: Array<Record<string, unknown>>;
  consoleErrors?: string[];
  pageErrors?: string[];
  failedRequests?: string[];
  screenshotPath?: string | null;
  screenshotError?: string | null;
  renderDiagnostics?: Record<string, unknown> | null;
  interactiveElements?: Array<Record<string, unknown>>;
  navigationCompleted?: boolean;
  prerequisiteFailure?: string | null;
  serverStartup?: Record<string, unknown> | null;
  textPreview?: string;
  durationMs?: number;
  error?: string | null;
}

export interface ComputerUseInput {
  appName: string;
  appPath?: string;
  launch?: boolean;
  activate?: boolean;
  actions?: string;
  checks?: string;
  screenshot?: boolean;
  timeoutMs?: number;
}

export interface ComputerUseResult {
  ok: boolean;
  failureType?: string | null;
  failureSummary?: string | null;
  failureReasons?: string[];
  appName?: string | null;
  launched?: boolean;
  actions?: Array<Record<string, unknown>>;
  assertions?: Array<Record<string, unknown>>;
  causalAssertionSatisfied?: boolean;
  accessibility?: Record<string, unknown> | null;
  screenshotPath?: string | null;
  screenshotError?: string | null;
  durationMs?: number;
  error?: string | null;
}

export type ShellPermissionDecisionKind = "allow" | "ask" | "deny";
export type ShellPermissionRiskLevel = "low" | "medium" | "high" | "critical";

export interface ShellPermissionSegmentDecision {
  command: string;
  decision: ShellPermissionDecisionKind;
  matchedRule?: string | null;
  suggestedRule?: string | null;
  riskLevel?: ShellPermissionRiskLevel | null;
  reviewReason?: string | null;
}

export interface ShellPermissionDecision {
  requestDigest?: string;
  command: string;
  decision: ShellPermissionDecisionKind;
  source: "builtin_default" | "workspace_file" | string;
  sourcePath?: string | null;
  segmentDecisions: ShellPermissionSegmentDecision[];
  allowedBy?: string | null;
  matchedRule?: string | null;
  suggestedRule?: string | null;
  suggestedRules?: string[];
  riskLevel?: ShellPermissionRiskLevel | null;
  reviewReason?: string | null;
  requiresApproval: boolean;
}

export interface ShellPermissionApproval {
  requestDigest?: string;
  command: string;
  approvedAtMs?: number | null;
  scope?: "once" | "session" | string | null;
  rules?: string[];
  riskLevel?: ShellPermissionRiskLevel | null;
}

export interface RepositoryIndex {
  root: string;
  generatedAtMs: number;
  symbols: SymbolEntry[];
  imports: ImportEdge[];
  calls?: CallEdge[];
  dependencies: DependencyEdge[];
  embeddings: EmbeddingRecord[];
}

export interface SymbolEntry {
  name: string;
  kind: string;
  file: string;
  line: number;
  signature: string;
}

export interface ImportEdge {
  from: string;
  to: string;
  kind: string;
  line: number;
}

export interface CallEdge {
  from: string;
  symbol: string;
  line: number;
}

export interface DependencyEdge {
  manifest: string;
  package: string;
  source: string;
  requirement: string;
}

export interface EmbeddingRecord {
  file: string;
  chunkId: string;
  textHash: string;
  vector: number[];
}

export interface AstSymbol {
  name: string;
  kind: string;
  syntaxKind: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  signature: string;
}

export interface AstQueryResult {
  path: string;
  language: string;
  rootKind: string;
  hasErrors: boolean;
  errorCount: number;
  /** Exact workspace snapshot parsed by Tree-sitter. */
  sizeBytes: number;
  modifiedMs: number;
  versionToken: string;
  query: string;
  exactMatchCount: number;
  symbols: AstSymbol[];
  truncated: boolean;
  note: string;
}

export interface SourceSyntaxCheckResult {
  path: string;
  language: string | null;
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
}

export interface SymbolOccurrence {
  path: string;
  language: string;
  role: "definition" | "import" | "call" | "reference" | string;
  syntaxKind: string;
  line: number;
  column: number;
  context: string;
}

export interface SymbolReferencesResult {
  symbol: string;
  scope: string;
  scannedFiles: number;
  skippedFiles: number;
  parseFailures: number;
  occurrences: SymbolOccurrence[];
  truncated: boolean;
  note: string;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  sourceCount: number;
  indexStatus: string;
  embeddingProfile: string;
  indexRevision: string;
  createdAtMs: number;
  updatedAtMs: number;
  presetId?: string | null;
  tocEntryCount?: number;
  tocIndexedSourceCount?: number;
  officialPageCount?: number;
  presetSyncStatus?: "done" | "partial" | "cancelled";
}

export interface EngineManualPreset {
  presetId: string;
  name: string;
  description: string;
  engineFamily: string;
  entryUrl: string;
  tocUrls: string[];
  seedUrls: string[];
  officialDomains: string[];
  searchSiteFilter: string;
  documentationVersion: string;
  releaseChannel?: string;
}

export interface KnowledgeSource {
  id: string;
  kbId: string;
  title: string;
  originalPath: string;
  storagePath: string;
  ext: string;
  size: number;
  hash: string;
  status: string;
  metadata: Record<string, unknown> | null;
  lastIndexedAtMs: number;
  sourceRevision: string;
  provenance?: "official_document" | "builtin_summary" | "unverified_legacy";
}

export interface KnowledgeCitation {
  kbId: string;
  kbName: string;
  sourceId: string;
  sourceTitle: string;
  chunkId: string;
  page?: number | null;
  block?: string | null;
  heading?: string | null;
  score: number;
  indexRevision: string;
  admittedIndexRevision?: string;
  sourceRevision: string;
  sourceKind?: "official_document" | "builtin_summary";
  documentationVersion?: string;
  documentationCoverage?: string;
  sourceUrl?: string | null;
}

export interface KnowledgeOutlineEntry {
  heading: string;
  chunkId: string;
  chunkIndex: number;
  page?: number | null;
  block?: string | null;
}

export interface KnowledgeSourceChunkPreview {
  chunkId: string;
  chunkIndex: number;
  page?: number | null;
  block?: string | null;
  heading?: string | null;
  text: string;
  embeddingStatus: string;
}

export interface KnowledgeSourceInspection {
  source: KnowledgeSource;
  totalChunks: number;
  totalChars: number;
  embeddedChunks: number;
  outline: KnowledgeOutlineEntry[];
  chunks: KnowledgeSourceChunkPreview[];
}

export interface KnowledgeBatchImportResult {
  base: KnowledgeBase;
  imported: number;
  deduped: number;
  failed: number;
  skipped: number;
  errors: string[];
}

export interface KnowledgeEmbeddingConfigView {
  enabled: boolean;
  endpoint: string;
  model: string;
  hasApiKey: boolean;
}

export interface KnowledgeSearchHit {
  text: string;
  excerpt: string;
  citation: KnowledgeCitation;
  returnedCharRange: { start: number; end: number };
  totalChars: number;
  complete: boolean;
  retrievalKind: "lexical_match" | "hybrid_match" | "semantic_match" | "source_overview" | "source_excerpt";
  sourceOverview?: { totalChunks: number; totalChars: number; nextChunkId?: string | null; outline?: KnowledgeOutlineEntry[] } | null;
}

export interface KnowledgeCatalogMatch {
  kbId: string;
  symbol: string;
  title: string;
  url: string;
  cached: boolean;
}

export interface KnowledgeSearchResult {
  query: string;
  searchedKnowledgeBaseIds: string[];
  hits: KnowledgeSearchHit[];
  note: string;
  catalogMatches?: KnowledgeCatalogMatch[];
  attemptedTiers?: string[];
  hydratedCount?: number;
}

export interface KnowledgeImportResult {
  base: KnowledgeBase;
  source: KnowledgeSource;
  chunks: number;
  deduped: boolean;
}

export interface EvalReport {
  generatedAtMs: number;
  benchmarkRoot: string;
  totalCases: number;
  successRate: number;
  retryRate: number;
  hallucinationRate: number;
  avgLatency: number;
  avgToolCalls: number;
  categories: CategoryEvalReport[];
  cases: EvalCaseResult[];
}

export interface EvalCaseResult {
  id: string;
  category: string;
  success: boolean;
  retries: number;
  hallucinations: number;
  latencyMs: number;
  toolCalls: number;
  resultKind: TraceResultKind;
  failures: string[];
}

export interface CategoryEvalReport {
  category: string;
  totalCases: number;
  successRate: number;
  retryRate: number;
  hallucinationRate: number;
  avgLatency: number;
  avgToolCalls: number;
}

export interface RuntimeHarnessStepInput {
  stepId: string;
  toolCall: string;
  verificationCommand?: string | null;
  terminal?: boolean | null;
}

export interface RuntimeHarnessRequest {
  taskId?: string | null;
  steps: RuntimeHarnessStepInput[];
  activeFiles?: string[];
  workingMemory?: string[];
  summaries?: string[];
  maxAttempts?: number | null;
  retryBackoffMs?: number | null;
  timeoutMs?: number | null;
}

export interface RuntimeStepSummary {
  stepId: string;
  toolCall: string;
  verification: string;
  success: boolean;
}

export interface RuntimeContext {
  activeFiles: string[];
  recentSteps: RuntimeStepSummary[];
  workingMemory: string[];
  summaries: string[];
  mistakes: string[];
}

export interface TraceRecord {
  schemaVersion: number;
  runId: string | null;
  sequence: number;
  attempt: number;
  taskId: string;
  stepId: string;
  eventName: string;
  toolCall: string;
  inputDigest: string;
  stdout: string;
  stderr: string;
  structuredOutput: unknown;
  outputDigest: string;
  success: boolean;
  resultKind: TraceResultKind;
  exitCode: number | null;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  verification: string;
  latencyMs: number;
  events: string[];
  metadata: unknown;
}

export interface RuntimeHarnessReport {
  run: {
    taskId: string;
    runId: string;
    resultKind: TraceResultKind;
    summary: string;
    stepsExecuted: number;
  };
  context: RuntimeContext;
  traces: TraceRecord[];
  events: unknown[];
}

export type TraceResultKind = "success" | "partial" | "blocked" | "error" | "canceled";

export interface McpReplayRef {
  taskId: string;
  stepId: string;
  runId?: string | null;
  sequence?: number | null;
}

export interface McpToolCall {
  id: string;
  taskId: string;
  runId?: string | null;
  tool: string;
  arguments: unknown;
  replay?: McpReplayRef | null;
}

export interface McpToolResult {
  id: string;
  taskId: string;
  tool: string;
  success: boolean;
  resultKind: TraceResultKind;
  content: unknown;
  stdout: string;
  stderr: string;
  latencyMs: number;
  tracePath?: string | null;
  runId: string | null;
  traceSequence: number | null;
  replayed: boolean;
}

export interface GitFileEntry {
  path: string;
  status: string;
}

export interface GitDiffEntry {
  path: string;
  status: string;
  old: string;
  new: string;
  existed: boolean;
  fullFile: boolean;
  binary?: boolean;
}

/**
 * Keep every Git-diff consumer on one stable collection contract. Tauri's
 * native command returns an array, but older/test bridges can legitimately
 * resolve an empty command payload as null. Treat that as an empty diff and
 * discard malformed records before they reach tool formatting or the UI.
 */
export function normalizeGitDiffEntries(payload: unknown): GitDiffEntry[] {
  if (!Array.isArray(payload)) return [];
  const entries: GitDiffEntry[] = [];
  for (const candidate of payload) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path.trim() : "";
    if (!path) continue;
    const oldText = typeof record.old === "string" ? record.old : "";
    const newText = typeof record.new === "string" ? record.new : "";
    entries.push({
      path,
      status: typeof record.status === "string" && record.status.trim() ? record.status.trim() : "M",
      old: oldText,
      new: newText,
      existed: typeof record.existed === "boolean" ? record.existed : oldText.length > 0,
      fullFile: typeof record.fullFile === "boolean" ? record.fullFile : true,
      ...(record.binary === true ? { binary: true } : {}),
    });
  }
  return entries;
}

export interface GitStatus {
  isRepo: boolean;
  gitAvailable: boolean;
  repoRoot?: string | null;
  branch?: string | null;
  upstream?: string | null;
  ahead: number;
  behind: number;
  changedFiles: number;
  insertions: number;
  deletions: number;
  untrackedFiles: number;
  stagedFiles: number;
  unstagedFiles: number;
  conflictedFiles: number;
  clean: boolean;
  hasOrigin: boolean;
  error?: string | null;
}

export interface PtyReadResult {
  text: string;
  startOffset: number;
  endOffset: number;
  truncated: boolean;
  bufferStartOffset: number;
  bufferEndOffset: number;
  foregroundGeneration?: number;
  foregroundGenerationStartOffset?: number;
}

export interface PtyStatus {
  active: boolean;
  running: boolean;
  pid?: number | null;
  foregroundPid?: number | null;
  shellAvailable?: boolean;
  foregroundState?: "busy" | "idle" | "unknown" | "stopped";
  foregroundGeneration?: number;
  foregroundGenerationStartOffset?: number;
  exitCode?: number | null;
  bufferStartOffset: number;
  bufferEndOffset: number;
  bufferBytes: number;
  tail: string;
}

export interface PtyWriteResult {
  accepted: boolean;
  duplicate: boolean;
  deliveryState: "delivered" | "unknown" | "duplicate";
  foregroundPid?: number | null;
  foregroundState?: "busy" | "idle" | "unknown" | "stopped";
  foregroundGeneration?: number;
  error?: string | null;
}

export interface PtyCloseResult {
  sessionKey: string;
  closed: boolean;
  pid?: number | null;
  exitCode?: number | null;
}

export interface DocumentBlock {
  kind: string;
  sourceLabel: string;
  text: string;
  charCount: number;
  truncated?: boolean;
  page?: number;
  sheet?: string;
  cellRange?: string;
  rowStart?: number;
  rowEnd?: number;
  paragraph?: number;
  table?: number;
}

export interface ReadDocumentResult {
  path: string;
  documentType: string;
  title?: string | null;
  content: string;
  charCount: number;
  truncated: boolean;
  metadata: Record<string, unknown>;
  blocks: DocumentBlock[];
}

export interface IndexedDocumentSummary {
  path: string;
  documentType: string;
  title?: string | null;
  preview: string;
  charCount: number;
  truncated: boolean;
  blockCount: number;
  metadata: Record<string, unknown>;
}

export interface IndexWorkspaceDocumentsResult {
  rootPath: string;
  supportedExtensions: string[];
  matchedFiles: number;
  indexedFiles: number;
  scanLimited: boolean;
  files: IndexedDocumentSummary[];
  skipped: Array<{ path: string; reason: string }>;
}

export interface TabularColumnSummary {
  name: string;
  kind: string;
  nonNullCount: number;
  nullCount: number;
  uniqueCount: number;
  sampleValues?: string[];
  topValues?: Array<{ value: string; count: number }>;
  summary?: Record<string, unknown>;
}

export interface AnalyzeTabularDocumentResult {
  path: string;
  documentType: string;
  title?: string | null;
  sourceName: string;
  metadata: Record<string, unknown>;
  columns: TabularColumnSummary[];
  sampleRows: {
    head: Array<Record<string, string>>;
    tail: Array<Record<string, string>>;
  };
}

export interface QueryTabularDocumentResult {
  path: string;
  documentType: string;
  title?: string | null;
  sourceName: string;
  metadata: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
}

export interface AttachmentIngestResult {
  path: string;
  workspace: string;
  originalPath: string;
  displayName: string;
  sizeBytes: number;
}

export type { WebSearchProvider } from "./networkRead";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  source: string;
  matchedProviders?: string[];
}

export interface WebSearchAttempt {
  provider: string;
  resultCount: number;
  status: string;
  errorCode?: string;
  elapsedMs: number;
}

export interface WebSearchErrorPayload {
  code: string;
  message: string;
  userActionRequired: boolean;
  provider: string;
  attempts: WebSearchAttempt[];
}

export class WebSearchToolError extends Error {
  readonly code: string;
  readonly userActionRequired: boolean;
  readonly provider: string;
  readonly attempts: WebSearchAttempt[];

  constructor(payload: WebSearchErrorPayload) {
    super(
      payload.code === "network_guard_denied" && !payload.message.includes("NETWORK_GUARD_DENIED")
        ? `NETWORK_GUARD_DENIED: ${payload.message}`
        : payload.message || payload.code,
    );
    this.name = "WebSearchToolError";
    this.code = payload.code;
    this.userActionRequired = payload.userActionRequired;
    this.provider = payload.provider;
    this.attempts = payload.attempts;
  }
}

export function normalizeWebSearchIpcError(error: unknown): Error {
  if (error instanceof WebSearchToolError) return error;
  const parsePayload = (candidate: unknown): WebSearchErrorPayload | null => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const rec = candidate as Record<string, unknown>;
    if (typeof rec.code === "string" && typeof rec.message === "string") {
      return {
        code: rec.code,
        message: rec.message,
        userActionRequired: rec.userActionRequired === true,
        provider: typeof rec.provider === "string" ? rec.provider : "",
        attempts: Array.isArray(rec.attempts) ? rec.attempts as WebSearchAttempt[] : [],
      };
    }
    return null;
  };
  if (typeof error === "string") {
    try {
      const parsed = parsePayload(JSON.parse(error));
      if (parsed) return new WebSearchToolError(parsed);
    } catch {
      // Plain error string
    }
    return new Error(error);
  }
  if (error instanceof Error) {
    try {
      const parsed = parsePayload(JSON.parse(error.message));
      if (parsed) return new WebSearchToolError(parsed);
    } catch {
      // Keep original Error
    }
    return error;
  }
  const directPayload = parsePayload(error);
  if (directPayload) return new WebSearchToolError(directPayload);
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return new Error((error as { message: string }).message);
  }
  try {
    return new Error(JSON.stringify(error));
  } catch {
    return new Error("web_search request failed");
  }
}

export interface WebSearchResponse {
  query: string;
  provider: string;
  results: WebSearchResultItem[];
  truncated: boolean;
  sourceUrl?: string;
  partial?: boolean;
  attempts?: WebSearchAttempt[];
  fallbackProvider?: string;
  fallbackReason?: string;
}

export interface WebSearchTestRequest {
  provider: WebSearchProvider | string;
  engines?: readonly string[];
  maxResults?: number;
  braveApiKey?: string;
  searxngBaseUrl?: string;
  useSavedCredentials?: boolean;
  timeoutMs?: number;
}

export interface WebSearchTestResponse {
  ok: boolean;
  outcome: "results" | "no_results" | "partial" | "error" | "cancelled";
  provider: string;
  query: string;
  totalResults: number;
  elapsedMs: number;
  attempts: WebSearchAttempt[];
  errorCode?: string;
  message?: string;
  userActionRequired: boolean;
}

export interface WebFetchResponse {
  url: string;
  finalUrl: string;
  title: string;
  content: string;
  contentType: string;
  charCount: number;
  truncated: boolean;
  source: string;
  retrieval?: {
    usable: boolean;
    directError: string;
    readerStatus: number;
    originStatus?: number;
  };
}

// endregion

// region: 文件与搜索命令

export interface SystemMemoryInfo {
  total_gb: number;
  available_gb: number;
  total_bytes: number;
  available_bytes: number;
  pressure_level?: "normal" | "warning" | "critical";
}

export function getSystemMemory(): Promise<SystemMemoryInfo> {
  return invoke("get_system_memory");
}

// Omit the grant entirely on the default path. Callers pass it separately
// from model-supplied arguments, just like the shell approval packet.
function fileAccessArgs(fullAccess?: boolean) {
  return fullAccess === true ? { fullAccess: true } : {};
}

export function readFile(path: string, workspace?: string, fullAccess?: boolean): Promise<string> {
  return invoke<string>("read_file", { path, workspace, ...fileAccessArgs(fullAccess) });
}

export type { GithubSkillSource } from "./githubSkillSource";

export interface GlobalSkillPackageMeta {
  packageId: string;
  name: string;
  entryPoint: string;
  entryPoints: string[];
  files: string[];
  reused: boolean;
  payloadDir?: string;
  /** Fetch-result provenance; stored with a registration, never a shared blob. */
  githubSource?: GithubSkillSource;
}

export function extractGlobalSkillPackage(zipPath: string): Promise<GlobalSkillPackageMeta> {
  return invoke<GlobalSkillPackageMeta>("extract_global_skill_package", { zipPath });
}

export interface GithubSkillDownloadProgress {
  bytes: number;
  retrying: boolean;
}

export function fetchAndInstallGithubSkillPackage(
  repoOrUrl: string, branch?: string, onProgress?: (progress: GithubSkillDownloadProgress) => void,
): Promise<GlobalSkillPackageMeta> {
  return invoke<GlobalSkillPackageMeta>("fetch_and_install_github_skill_package", {
    repoOrUrl, branch, ...(onProgress ? { progress: new Channel(onProgress) } : {}),
  });
}

export function promoteLegacySkillPackage(workspace: string, localPath: string): Promise<GlobalSkillPackageMeta> {
  return invoke<GlobalSkillPackageMeta>("promote_legacy_skill_package", { workspace, localPath });
}

export function inspectGlobalSkillPackage(packageId: string): Promise<GlobalSkillPackageMeta> {
  return invoke<GlobalSkillPackageMeta>("inspect_global_skill_package", { packageId });
}

/** One native request verifies the immutable package once and reads its catalog. */
export function loadGlobalSkillPackageCatalog(packageId: string): Promise<{
  meta: GlobalSkillPackageMeta;
  documents: { relativePath: string; content: string }[];
}> {
  return invoke("load_global_skill_package_catalog", { packageId });
}

/** Read verified UTF-8 guidance from an immutable package, never a workspace. */
export function readGlobalSkillPackageFile(packageId: string, relativePath: string): Promise<string> {
  return invoke<string>("read_global_skill_package_file", { packageId, relativePath });
}

export interface DiscoveredPersonalAgentSkill {
  entryPath: string;
  basePath: string;
  content: string;
  openaiYaml: string | null;
  supportingFiles: string[];
  platformSource?: "codex" | "claude" | "gemini" | "custom";
  scope?: "personal" | "workspace";
  registeredPath?: boolean;
  pathUnavailable?: boolean;
}

export type SkillPathScope = "personal" | "workspace";

/** List path links without reading their Skill files, for management when Custom is disabled. */
export function listRegisteredLocalAgentSkillPaths(workspace?: string): Promise<DiscoveredPersonalAgentSkill[]> {
  return invoke("list_registered_local_agent_skill_paths", { workspace });
}

export function registerLocalAgentSkill(path: string, workspace?: string, scope?: SkillPathScope): Promise<DiscoveredPersonalAgentSkill> {
  return invoke("register_local_agent_skill", { path, workspace, scope });
}

export function unregisterLocalAgentSkill(entryPath: string, workspace?: string, scope?: SkillPathScope): Promise<void> {
  return invoke("unregister_local_agent_skill", { entryPath, workspace, scope });
}

/** Discover standard Codex, Claude and Gemini roots. Native discovery captures
 * the canonical entry identity used by subsequent read-only resource calls. */
export async function discoverPersonalAgentSkills(workspace?: string, enabledSources?: readonly string[]): Promise<DiscoveredPersonalAgentSkill[]> {
  const result = await invoke<unknown>("discover_personal_agent_skills", { workspace, enabledSources });
  return Array.isArray(result)
    ? result.filter((entry): entry is DiscoveredPersonalAgentSkill =>
        !!entry && typeof entry === "object" &&
        typeof (entry as DiscoveredPersonalAgentSkill).entryPath === "string" &&
        typeof (entry as DiscoveredPersonalAgentSkill).content === "string"
      )
    : [];
}

/** Native discovery must already have admitted this entry; arbitrary bases
 * cannot authorize a filesystem read. */
export function readAgentSkillResource(entryPath: string, relativePath: string): Promise<string> {
  return invoke<string>("read_agent_skill_resource", { entryPath, relativePath });
}

export function readFileWindow(
  path: string,
  workspace?: string,
  startLine?: number,
  endLine?: number,
  maxLines?: number,
  maxChars?: number,
  startChar?: number,
  fullAccess?: boolean,
): Promise<ReadFileWindowResult> {
  return invoke<ReadFileWindowResult>("read_file_window", {
    path,
    workspace,
    ...fileAccessArgs(fullAccess),
    startLine,
    endLine,
    maxLines,
    maxChars,
    startChar,
  });
}

export function readSourceNavigation(input: {
  fullAccess?: boolean;
  path: string;
  workspace: string;
  symbol?: string;
  expectedVersion?: string;
  autoOutline?: boolean;
  outlineOnly?: boolean;
  startLine?: number;
  endLine?: number;
  maxLines?: number;
  maxChars?: number;
  startChar?: number;
}): Promise<{ kind: "source"; window: ReadFileWindowResult } |
  ({ kind: "navigation" } & Omit<import("./sourceNavigation").SourceNavigationResult, "type">)> {
  return invoke("read_source_navigation", input);
}

export async function webSearch(
  query: string,
  provider?: WebSearchProvider | string,
  maxResults?: number,
  _allowFallback?: boolean,
  policy?: import("./networkRead").NetworkReadPolicy,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<WebSearchResponse> {
  signal?.throwIfAborted();
  const requestId = `websearch-${globalThis.crypto.randomUUID()}`;
  const cancel = () => { void invoke("cancel_proxy_request", { requestId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    return await invoke<WebSearchResponse>("web_search", {
      query,
      ...(policy ? { policy } : {}),
      provider: policy?.provider ?? provider,
      maxResults,
      allowFallback: false,
      requestId,
      ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? { timeoutMs: Math.floor(timeoutMs) }
        : {}),
    });
  } catch (error) {
    throw normalizeWebSearchIpcError(error);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function testWebSearch(
  request: WebSearchTestRequest,
  signal?: AbortSignal,
): Promise<WebSearchTestResponse> {
  signal?.throwIfAborted();
  const requestId = `websearch-test-${globalThis.crypto.randomUUID()}`;
  const cancel = () => { void invoke("cancel_proxy_request", { requestId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    return await invoke<WebSearchTestResponse>("test_web_search", {
      request: {
        ...request,
        requestId,
      },
    });
  } catch (error) {
    throw normalizeWebSearchIpcError(error);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export interface SaveWebSearchServiceConfigRequest {
  braveAction: "keep" | "replace" | "clear";
  braveApiKey?: string;
  memoryOnlyBrave?: boolean;
  searxngAction: "keep" | "replace" | "clear";
  searxngBaseUrl?: string;
}

export interface ClearWebSearchServiceConfigRequest {
  target: "brave" | "searxng" | "all";
}

export async function getWebSearchServiceConfig(): Promise<WebSearchServiceStatus> {
  try {
    return await invoke<WebSearchServiceStatus>("get_web_search_service_config");
  } catch (error) {
    throw normalizeWebSearchIpcError(error);
  }
}

export async function saveWebSearchServiceConfig(
  request: SaveWebSearchServiceConfigRequest,
): Promise<WebSearchServiceStatus> {
  try {
    return await invoke<WebSearchServiceStatus>("save_web_search_service_config", { request });
  } catch (error) {
    throw normalizeWebSearchIpcError(error);
  }
}

export async function clearWebSearchServiceConfig(
  target: ClearWebSearchServiceConfigRequest["target"],
): Promise<WebSearchServiceStatus> {
  try {
    return await invoke<WebSearchServiceStatus>("clear_web_search_service_config", {
      request: { target },
    });
  } catch (error) {
    throw normalizeWebSearchIpcError(error);
  }
}

export function webFetch(url: string, maxChars?: number): Promise<WebFetchResponse> {
  return invoke<WebFetchResponse>("web_fetch", { url, maxChars });
}

export function getFileMetadata(path: string, workspace?: string, fullAccess?: boolean): Promise<FileMetadata> {
  return invoke<FileMetadata>("get_file_metadata", { path, workspace, ...fileAccessArgs(fullAccess) });
}

export function observeWorktreeVersions(workspace: string, paths: readonly string[], fullAccess?: boolean): Promise<readonly (readonly [string, string])[]> {
  return invoke("observe_worktree_versions", { workspace, paths, ...fileAccessArgs(fullAccess) });
}

export function observeWorktreeAbsence(workspace: string, paths: readonly string[], fullAccess?: boolean): Promise<readonly string[]> {
  return invoke("observe_worktree_absence", { workspace, paths, ...fileAccessArgs(fullAccess) });
}

export function inspectProjectInitTarget(
  workspace: string,
): Promise<ProjectInitTargetSnapshot> {
  return invoke<ProjectInitTargetSnapshot>("inspect_project_init_target", { workspace });
}

export function commitProjectInit(input: {
  workspace: string;
  expectedTargetPath: string;
  expectedBaseVersion: string | null;
  content: string;
}): Promise<ProjectInitCommitResult> {
  return invoke<ProjectInitCommitResult>("commit_project_init", input);
}

export function openFileExternal(path: string, workspace?: string): Promise<OpenFileExternalResult> {
  return invoke<OpenFileExternalResult>("open_file_external", { path, workspace });
}

export function setWorkspaceRoot(path: string): Promise<string> {
  return invoke<string>("set_workspace_root", { path });
}

export function canonicalizeWorkspacePath(path: string): Promise<string> {
  return invoke<string>("canonicalize_workspace_path", { path });
}

export function inspectWorkspaceEngineProfile(
  workspace: string,
  contextPaths: readonly string[],
  projectRootHint?: string,
): Promise<import("./workspaceEngineProfile").WorkspaceEngineProfile | null> {
  return invoke("inspect_workspace_engine_profile", { workspace, contextPaths, projectRootHint });
}

export function inspectUnitySourceFragment(workspace: string): Promise<boolean> {
  return invoke("inspect_unity_source_fragment", { workspace });
}

export function writeFile(path: string, content: string, workspace?: string, expectedVersion?: string, fullAccess?: boolean): Promise<void> {
  return invoke<void>("write_file", { path, content, workspace, ...(expectedVersion ? { expectedVersion } : {}), ...fileAccessArgs(fullAccess) });
}

export function writeFileCreateNew(path: string, content: string, workspace?: string, fullAccess?: boolean): Promise<void> {
  return invoke<void>("write_file_create_new", { path, content, workspace, ...fileAccessArgs(fullAccess) });
}

export function writeChatTempFile(sessionKey: string, path: string, content: string): Promise<string> {
  return invoke<string>("write_chat_temp_file", { sessionKey, path, content });
}

export function writeChatTempFileCreateNew(
  sessionKey: string,
  path: string,
  content: string,
): Promise<string> {
  return invoke<string>("write_chat_temp_file_create_new", { sessionKey, path, content });
}

export function readChatTempFile(sessionKey: string, path: string): Promise<string> {
  return invoke<string>("read_chat_temp_file", { sessionKey, path });
}

export function getChatTempRoot(sessionKey: string): Promise<string> {
  return invoke<string>("get_chat_temp_root", { sessionKey });
}

export function ingestAttachmentFile(sessionKey: string, sourcePath: string): Promise<AttachmentIngestResult> {
  return invoke<AttachmentIngestResult>("ingest_attachment_file", { sessionKey, sourcePath });
}

export function ingestAttachmentBytes(sessionKey: string, fileName: string, bytes: number[]): Promise<AttachmentIngestResult> {
  return invoke<AttachmentIngestResult>("ingest_attachment_bytes", { sessionKey, fileName, bytes });
}

export function readWorkspaceImage(path: string, workspace: string): Promise<string> {
  return invoke<string>("read_workspace_image", { workspace, path });
}

export function readAttachmentImageDataUrl(sourcePath: string): Promise<string> {
  return invoke<string>("read_attachment_image_data_url", { sourcePath });
}

export interface ProjectSessionSnapshotRecord {
  workspace: string;
  sessionId: string;
  revision: number;
  snapshot: Record<string, unknown>;
  updatedAtMs: number;
}

/** Full maintenance enumeration, including known legacy project owners. */
export function listAllSessionSnapshots(knownWorkspaces?: readonly string[]): Promise<ProjectSessionSnapshotRecord[]> {
  return invoke<ProjectSessionSnapshotRecord[]>("list_all_session_snapshots", { knownWorkspaces });
}

/** Exact CAS; deliberately bypasses autosave revision reconciliation. */
export function compareAndSwapSessionSnapshot(input: {
  workspace: string;
  sessionId: string;
  expectedRevision: number;
  snapshot: Record<string, unknown>;
  mutationDeadlineMs?: number;
}): Promise<ProjectSessionSnapshotRecord> {
  return invoke<ProjectSessionSnapshotRecord>("compare_and_swap_session_snapshot", { input });
}

export function finalizeTerminalCredentialHistoryCleanup(): Promise<boolean> {
  return invoke("finalize_terminal_credential_history_cleanup");
}

export interface LegacySessionFile {
  workspace: string;
  sessionId: string;
  fileName: "session.json" | "messages.jsonl" | "turns.jsonl" | "runtime.json";
  contentHash: string;
  value: unknown;
}
export function listLegacySessionFiles(knownWorkspaces?: readonly string[]): Promise<LegacySessionFile[]> {
  return invoke("list_legacy_session_files", { knownWorkspaces });
}
export function compareAndSwapLegacySessionFile(input: Omit<LegacySessionFile, "contentHash"> & { expectedHash: string }): Promise<string> {
  return invoke("compare_and_swap_legacy_session_file", { input });
}

/** Reclaim only exact imported app-owned legacy copies after their SQLite CAS. */
export function finalizeLegacySessionImport(input: {
  workspace: string;
  sessionId: string;
  expectedRevision: number;
  expectedSnapshot: Record<string, unknown>;
}): Promise<number> {
  return invoke<number>("finalize_legacy_session_import", { input });
}

/** Only the retired feature's trusted temp folders; accepts no filesystem path. */
export function cleanupLegacyImageStudioOutputs(): Promise<{ removedDirectories: number }> {
  return invoke("cleanup_legacy_image_studio_outputs");
}

export function savePlanDocument(input: SavePlanDocumentInput): Promise<PlanDocumentRef> {
  return invoke<PlanDocumentRef>("save_plan_document", { input });
}

export function readPlanDocument(reference: PlanDocumentRef): Promise<PlanDocumentRef & { markdown: string }> {
  return invoke("read_plan_document", { reference });
}

export function deleteWorkspacePath(path: string, workspace?: string, expectedVersion?: string, fullAccess?: boolean): Promise<{ changed: boolean; previousVersion: string }> {
  return invoke("delete_workspace_path", { path, workspace, ...(expectedVersion ? { expectedVersion } : {}), ...fileAccessArgs(fullAccess) });
}

export function deleteChatTempPath(sessionKey: string, path: string): Promise<void> {
  return invoke<void>("delete_chat_temp_path", { sessionKey, path });
}

export function deleteChatSessionTempFiles(sessionKey: string): Promise<void> {
  return deleteChatTempPath(sessionKey, ".");
}

export async function listProjectSessions(workspace: string): Promise<any[]> {
  const sessions = await invoke<any[]>("list_project_sessions", { workspace });
  rememberProjectSessionList(workspace, sessions);
  return sessions;
}

export async function rebuildProjectSessionsIndex(workspace: string): Promise<any[]> {
  const sessions = await invoke<any[]>("rebuild_project_sessions_index", { workspace });
  rememberProjectSessionList(workspace, sessions);
  return sessions;
}

export interface AppendProjectSessionCheckpointEventResult {
  fallbackRequired: boolean;
  storageRevision: number;
  checkpointRevision?: number;
  checkpointUpdatedAt?: number;
  updatedAtMs?: number;
}

export function appendProjectSessionCheckpointEvent(
  workspace: string,
  sessionId: number | string,
  input: {
    turnId: string;
    expectedSessionRevision: number;
    expectedCheckpointRevision: number;
    event: unknown;
    updatedAtMs: number;
    aggregateDigest?: string;
    owner?: unknown;
    /** Local cache update only; never serialized over IPC. */
    nextCheckpoint?: unknown;
  },
  options?: ProjectSessionSaveOptions,
): Promise<AppendProjectSessionCheckpointEventResult> {
  const ownerKey = projectSessionOwnerKey(workspace, sessionId);
  const cachedRevisionAtEnqueue = projectSessionRevisionByOwner.get(ownerKey);
  return projectSessionMutations.save(
    ownerKey,
    async (lease) => {
      let expectedSessionRevision = input.expectedSessionRevision;
      const cachedLedger = projectSessionLedgerByOwner.get(ownerKey);
      if (lease.revisionReconciliationRequired) {
        const meta = await invoke<any>("load_project_session_meta", {
          workspace,
          sessionId,
        });
        rememberProjectSessionRevision(ownerKey, meta);
        rememberProjectSessionLedger(ownerKey, meta);
        const reconciled = normalizeProjectSessionStorageRevision(meta?.storageRevision) ?? 0;
        if (reconciled !== expectedSessionRevision) {
          return { fallbackRequired: true, storageRevision: reconciled };
        }
      } else if (cachedRevisionAtEnqueue !== undefined && cachedRevisionAtEnqueue !== expectedSessionRevision) {
        return { fallbackRequired: true, storageRevision: cachedRevisionAtEnqueue };
      } else {
        const currentKnown = projectSessionRevisionByOwner.get(ownerKey);
        if (currentKnown !== undefined && currentKnown !== expectedSessionRevision) {
          return { fallbackRequired: true, storageRevision: currentKnown };
        }
      }
      const aggregateDigest =
        typeof input.aggregateDigest === "string" &&
        input.aggregateDigest.trim() === input.aggregateDigest &&
        input.aggregateDigest.length > 0
          ? input.aggregateDigest
          : undefined;
      const owner = isProjectSessionObject(input.owner) ? input.owner : undefined;
      if (!aggregateDigest || !owner) {
        return {
          fallbackRequired: true,
          storageRevision: projectSessionRevisionByOwner.get(ownerKey) ?? expectedSessionRevision,
        };
      }
      const result = await invoke<AppendProjectSessionCheckpointEventResult>(
        "append_project_session_checkpoint_event",
        {
          workspace,
          sessionId,
          turnId: input.turnId,
          expectedSessionRevision,
          expectedCheckpointRevision: input.expectedCheckpointRevision,
          event: input.event,
          updatedAtMs: input.updatedAtMs,
          aggregateDigest,
          owner,
          mutationDeadlineMs: lease.mutationDeadlineMs,
        },
      );
      if (!result.fallbackRequired) {
        rememberProjectSessionRevision(ownerKey, { storageRevision: result.storageRevision });
        if (
          input.nextCheckpoint !== undefined &&
          cachedLedger?.revision === expectedSessionRevision
        ) {
          projectSessionLedgerByOwner.delete(ownerKey);
          projectSessionLedgerByOwner.set(ownerKey, {
            ...cachedLedger,
            revision: result.storageRevision,
            checkpoints: {
              ...(isProjectSessionObject(cachedLedger.checkpoints) ? cachedLedger.checkpoints : {}),
              [input.turnId]: input.nextCheckpoint,
            },
          });
          if (projectSessionLedgerByOwner.size > 8) {
            const oldest = projectSessionLedgerByOwner.keys().next().value;
            if (oldest !== undefined) projectSessionLedgerByOwner.delete(oldest);
          }
        }
      }
      return result;
    },
    {
      isCurrent: options?.isCurrent,
      settlementTimeoutMs: options?.settlementTimeoutMs,
    },
  );
}

export function saveProjectSession(
  workspace: string,
  session: any,
  options?: ProjectSessionSaveOptions & { allowPersistingWorkspaceReceiptId?: string; exactStorageRevision?: boolean },
): Promise<any> {
  const sessionId = String(session?.id ?? "unknown");
  const ownerKey = projectSessionOwnerKey(workspace, sessionId);
  const capturedStorageRevision = normalizeProjectSessionStorageRevision(
    session?.storageRevision,
  ) ?? 0;
  const cachedRevisionAtEnqueue = projectSessionRevisionByOwner.get(ownerKey);
  // A caller already behind the known owner revision is a genuine stale
  // write. Preserve its revision so SQLite can reject it instead of silently
  // rebasing stale content over a newer snapshot.
  const mayAdvanceQueuedRevision = !options?.exactStorageRevision &&
    (cachedRevisionAtEnqueue === undefined || capturedStorageRevision === cachedRevisionAtEnqueue);
  const isCurrent = () => (
    isProjectSessionAdmissionProjectionOwned(
      session,
      options?.allowPersistingWorkspaceReceiptId,
    ) &&
    (options?.isCurrent ? options.isCurrent() : true)
  );
  return projectSessionMutations.save(
    ownerKey,
    async (lease) => {
      // The coordinator serializes the writes, but callers construct their
      // snapshots before entering that queue. Resolve the CAS revision only
      // when this owner reaches the queue head so two snapshots captured from
      // revision N are persisted with expected revisions N and N + 1. The
      // enqueue-time fence above deliberately excludes already-stale callers.
      let existingSession: any = null;
      let reconciledStorageRevision: number | null = null;
      const cachedLedger = projectSessionLedgerByOwner.get(ownerKey);
      const knownRevision = projectSessionRevisionByOwner.get(ownerKey) ?? capturedStorageRevision;
      const ledgerMayBePresent = isProjectSessionObject(session?.runtimeSnapshot) &&
        ("runtimeV2Checkpoints" in session.runtimeSnapshot || "workspaceInstructionLedger" in session.runtimeSnapshot) ||
        cachedLedger?.checkpoints !== undefined || !!cachedLedger?.returnedInstructions.length;
      if (projectSessionSaveNeedsTranscriptBase(session)) {
        existingSession = await invoke<any>("load_project_session", {
          workspace,
          sessionId,
        });
        rememberProjectSessionRevision(ownerKey, existingSession);
        rememberProjectSessionLedger(ownerKey, existingSession);
        if (lease.revisionReconciliationRequired) {
          reconciledStorageRevision = normalizeProjectSessionStorageRevision(
            existingSession?.storageRevision,
          ) ?? 0;
        }
      } else if (lease.revisionReconciliationRequired ||
          (ledgerMayBePresent && knownRevision > 0 && cachedLedger?.revision !== knownRevision)) {
        // A previous invoke crossed the JavaScript settlement boundary. It
        // may have committed before its response was lost, so refresh Rust's
        // authoritative CAS revision before this writer selects its base.
        const meta = await invoke<any>("load_project_session_meta", {
          workspace,
          sessionId,
        });
        rememberProjectSessionRevision(ownerKey, meta);
        rememberProjectSessionLedger(ownerKey, meta);
        existingSession = meta;
        reconciledStorageRevision = normalizeProjectSessionStorageRevision(
          meta?.storageRevision,
        ) ?? 0;
      } else if (cachedLedger?.revision === knownRevision) {
        existingSession = { runtimeSnapshot: {
          ...(cachedLedger.checkpoints !== undefined ? { runtimeV2Checkpoints: cachedLedger.checkpoints } : {}),
          ...(cachedLedger.returnedInstructions.length > 0 ? { workspaceInstructionLedger: cachedLedger.returnedInstructions } : {}),
          ...(cachedLedger.workspaceTurnQueue !== undefined ? { workspaceTurnQueue: cachedLedger.workspaceTurnQueue } : {}),
        } };
      }
      if (!existingSession?.messages?.length &&
          missingTerminalTail(session, existingSession?.runtimeSnapshot?.runtimeV2Checkpoints, workspace)) {
        existingSession = await invoke<any>("load_project_session", { workspace, sessionId });
      }
      const storageRevision = mayAdvanceQueuedRevision
        ? reconciledStorageRevision ??
          projectSessionRevisionByOwner.get(ownerKey) ??
          capturedStorageRevision
        : capturedStorageRevision;
      const queuedSession = {
        ...prepareProjectSessionSnapshotForSave(session, existingSession, workspace),
        storageRevision,
      };
      const saved = await invoke<any>("save_project_session", {
        workspace,
        session: queuedSession,
        mutationDeadlineMs: lease.mutationDeadlineMs,
        compactResponse: true,
      });
      const resolvedSaved = isProjectSessionObject(saved) &&
        !("runtimeSnapshot" in saved) && !("messages" in saved)
        ? { ...queuedSession, ...saved }
        : saved;
      rememberProjectSessionRevision(ownerKey, resolvedSaved);
      rememberProjectSessionLedger(ownerKey, { ...queuedSession, storageRevision: resolvedSaved?.storageRevision });
      return resolvedSaved;
    },
    {
      isCurrent,
      settlementTimeoutMs: options?.settlementTimeoutMs,
    },
  );
}

export async function loadProjectSession(workspace: string, sessionId: number | string): Promise<any> {
  const session = await invoke<any>("load_project_session", { workspace, sessionId });
  const ownerKey = projectSessionOwnerKey(workspace, sessionId);
  rememberProjectSessionRevision(ownerKey, session);
  rememberProjectSessionLedger(ownerKey, session);
  return session;
}

export interface ProjectSessionPage {
  sessionId: string;
  turns: any[];
  messages: any[];
  startTurnIndex: number;
  endTurnIndex: number;
  totalTurns: number;
  hasMore: boolean;
  nextBeforeTurnIndex?: number | null;
}

export async function loadProjectSessionMeta(workspace: string, sessionId: number | string): Promise<any> {
  const session = await invoke<any>("load_project_session_meta", { workspace, sessionId });
  const ownerKey = projectSessionOwnerKey(workspace, sessionId);
  rememberProjectSessionRevision(ownerKey, session);
  rememberProjectSessionLedger(ownerKey, session);
  return session;
}

export function loadProjectSessionPage(
  workspace: string,
  sessionId: number | string,
  beforeTurnIndex?: number | null,
  limit?: number,
): Promise<ProjectSessionPage> {
  return invoke<ProjectSessionPage>("load_project_session_page", {
    workspace,
    sessionId,
    beforeTurnIndex,
    limit,
  });
}

export function setTemporaryCollaborationDrafts(count: number, english: boolean): Promise<void> {
  return invoke<void>("set_temporary_collaboration_drafts", { count, english });
}

export interface SessionDeleteMember { sessionId: string; revision: number; epoch: string }

export function deleteProjectSession(workspace: string, sessionId: number | string, guard?: {
  expectedRevision: number; expectedEpoch: string; isCurrent: () => boolean;
  expectedMembers?: SessionDeleteMember[];
}): Promise<any[]> {
  const ownerKey = projectSessionOwnerKey(workspace, sessionId);
  const keys = [ownerKey, ...(guard?.expectedMembers ?? []).map(row => projectSessionOwnerKey(workspace, row.sessionId))];
  const remove = async () => {
    if (guard && !guard.isCurrent()) throw new Error("Session changed before deletion.");
    const sessions = await invoke<any[]>("delete_project_session", { workspace, sessionId,
      ...(guard && { expectedRevision: guard.expectedRevision, expectedEpoch: guard.expectedEpoch }),
      ...(guard?.expectedMembers && { expectedMembers: guard.expectedMembers }),
    });
    keys.forEach(key => clearProjectSessionRevision(key));
    rememberProjectSessionList(workspace, sessions);
    return sessions;
  };
  return guard?.expectedMembers
    ? projectSessionMutations.deleteGroup(keys, remove)
    : projectSessionMutations.delete(ownerKey, remove);
}

export function clearProjectSessions(
  workspace: string,
  sessionIds: readonly (number | string)[] = [],
  expectedSessions?: SessionDeleteMember[],
): Promise<void> {
  const ownerKeys = sessionIds.map((sessionId) => projectSessionOwnerKey(workspace, sessionId));
  return projectSessionMutations.clear(workspace, ownerKeys, async () => {
    await invoke<void>("clear_project_sessions", { workspace, ...(expectedSessions && { expectedSessions }) });
    clearWorkspaceProjectSessionRevisions(workspace);
  });
}

export function exportTextFile(path: string, content: string): Promise<void> {
  return invoke<void>("export_text_file", { path, content });
}

export async function listDirectory(path: string, workspace?: string): Promise<FileNode[]> {
  const result = await invoke<unknown>("list_directory", { path, workspace });
  return Array.isArray(result)
    ? result.filter((entry): entry is FileNode => !!entry && typeof entry === "object")
    : [];
}

export async function globSearch(pattern: string, workspace?: string, sourceSearch?: true): Promise<string[]> {
  const result = await invoke<unknown>("glob_search", { pattern, workspace, ...(sourceSearch ? { sourceSearch } : {}) });
  return Array.isArray(result)
    ? result.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function grepSearch(query: string, path: string, workspace?: string, fullAccess?: boolean): Promise<string> {
  return invoke<string>("grep_search", { query, path, workspace, ...fileAccessArgs(fullAccess) });
}

export async function getProjectSkeleton(depth?: number, workspace?: string): Promise<string> {
  const result = await invoke<unknown>("get_project_skeleton", { depth, workspace });
  return typeof result === "string" ? result : "";
}

export function getFileOutline(path: string, workspace?: string): Promise<string> {
  return invoke<string>("get_file_outline", { path, workspace });
}

export function readDocument(
  path: string,
  maxChars?: number,
  maxBlocks?: number,
  rowOffset?: number,
  maxRows?: number,
  sheet?: string,
  workspace?: string,
  fullAccess?: boolean,
): Promise<ReadDocumentResult> {
  return invoke<ReadDocumentResult>("read_document", {
    path,
    maxChars,
    maxBlocks,
    rowOffset,
    maxRows,
    sheet,
    workspace,
    ...fileAccessArgs(fullAccess),
  });
}

export function analyzeTabularDocument(
  path: string,
  sheet?: string,
  maxColumns?: number,
  sampleRows?: number,
  focusColumns?: string,
  workspace?: string,
  fullAccess?: boolean,
): Promise<AnalyzeTabularDocumentResult> {
  return invoke<AnalyzeTabularDocumentResult>("analyze_tabular_document", {
    path,
    sheet,
    maxColumns,
    sampleRows,
    focusColumns,
    workspace,
    ...fileAccessArgs(fullAccess),
  });
}

export function queryTabularDocument(
  path: string,
  sheet?: string,
  selectColumns?: string,
  filters?: string,
  filterLogic?: string,
  groupBy?: string,
  aggregations?: string,
  sortBy?: string,
  rowOffset?: number,
  limit?: number,
  workspace?: string,
  fullAccess?: boolean,
): Promise<QueryTabularDocumentResult> {
  return invoke<QueryTabularDocumentResult>("query_tabular_document", {
    path,
    sheet,
    selectColumns,
    filters,
    filterLogic,
    groupBy,
    aggregations,
    sortBy,
    rowOffset,
    limit,
    workspace,
    ...fileAccessArgs(fullAccess),
  });
}

export function indexWorkspaceDocuments(
  path?: string,
  maxFiles?: number,
  maxCharsPerFile?: number,
  extensions?: string,
  workspace?: string,
): Promise<IndexWorkspaceDocumentsResult> {
  return invoke<IndexWorkspaceDocumentsResult>("index_workspace_documents", {
    path,
    maxFiles,
    maxCharsPerFile,
    extensions,
    workspace,
  });
}

export function knowledgeListBases(): Promise<KnowledgeBase[]> {
  return invoke<KnowledgeBase[]>("knowledge_list_bases");
}

export function knowledgeListPresets(): Promise<EngineManualPreset[]> {
  return invoke<EngineManualPreset[]>("knowledge_list_presets");
}

export function knowledgeRefreshUnityVersions(): Promise<EngineManualPreset[]> {
  return invoke<EngineManualPreset[]>("knowledge_refresh_unity_versions");
}

export function knowledgeRefreshGodotVersions(): Promise<EngineManualPreset[]> {
  return invoke<EngineManualPreset[]>("knowledge_refresh_godot_versions");
}

export function knowledgeRefreshTuanjieVersions(): Promise<EngineManualPreset[]> {
  return invoke<EngineManualPreset[]>("knowledge_refresh_tuanjie_versions");
}

export function knowledgeBootstrapPreset(presetId: string): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_bootstrap_preset", { presetId });
}

export function knowledgeCreateBase(name: string, description?: string): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_create_base", { name, description });
}

export function knowledgeSetBaseEnabled(kbId: string, enabled: boolean): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_set_base_enabled", { kbId, enabled });
}

export function knowledgeDeleteBase(kbId: string): Promise<void> {
  return invoke<void>("knowledge_delete_base", { kbId });
}

export function knowledgeListSources(kbId: string): Promise<KnowledgeSource[]> {
  return invoke<KnowledgeSource[]>("knowledge_list_sources", { kbId });
}

export function knowledgeImportSource(
  kbId: string,
  path: string,
  workspace?: string,
): Promise<KnowledgeImportResult> {
  return invoke<KnowledgeImportResult>("knowledge_import_source", { kbId, path, workspace });
}

export function knowledgeImportSources(
  kbId: string,
  paths: string[],
  workspace?: string,
): Promise<KnowledgeBatchImportResult> {
  return invoke<KnowledgeBatchImportResult>("knowledge_import_sources", { kbId, paths, workspace });
}

export function knowledgeCancelImport(kbId: string): Promise<void> {
  return invoke<void>("knowledge_cancel_import", { kbId });
}

export function knowledgeDeleteSource(kbId: string, sourceId: string): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_delete_source", { kbId, sourceId });
}

export function knowledgeReindexSource(kbId: string, sourceId: string): Promise<KnowledgeImportResult> {
  return invoke<KnowledgeImportResult>("knowledge_reindex_source", { kbId, sourceId });
}

export function knowledgeInspectSource(
  kbId: string,
  sourceId: string,
  offset = 0,
  limit = 10,
): Promise<KnowledgeSourceInspection> {
  return invoke<KnowledgeSourceInspection>("knowledge_inspect_source", { kbId, sourceId, offset, limit });
}

export function knowledgeGetEmbeddingConfig(): Promise<KnowledgeEmbeddingConfigView> {
  return invoke<KnowledgeEmbeddingConfigView>("knowledge_get_embedding_config");
}

export function knowledgeSetEmbeddingConfig(input: {
  enabled: boolean;
  endpoint: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
}): Promise<KnowledgeEmbeddingConfigView> {
  return invoke<KnowledgeEmbeddingConfigView>("knowledge_set_embedding_config", input);
}

export function knowledgeGenerateEmbeddings(kbId: string, force: boolean, expectedConfig: KnowledgeEmbeddingConfigView): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_generate_embeddings", { kbId, force, expectedConfig });
}

export function knowledgeRebuildBase(kbId: string): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_rebuild_base", { kbId });
}

/** Only frozen selections from this message or workspace-active engine manual bindings may authorize a search. */
export async function knowledgeSearch(
  query: string,
  references: readonly KnowledgeReference[],
  limit?: number,
  policy: import("./knowledgeReferences").KnowledgeLookupPolicy = { mode: "local" },
  signal?: AbortSignal,
): Promise<KnowledgeSearchResult> {
  signal?.throwIfAborted();
  const requestId = `knowledge-${globalThis.crypto.randomUUID()}`;
  const cancel = () => { void invoke("cancel_proxy_request", { requestId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    return await invoke<KnowledgeSearchResult>("knowledge_search", { query, references, limit, policy, requestId });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export function knowledgeGetExcerpt(
  sourceId: string,
  chunkId: string,
  references: readonly KnowledgeReference[],
): Promise<KnowledgeSearchHit | null> {
  return invoke<KnowledgeSearchHit | null>("knowledge_get_excerpt", { sourceId, chunkId, references });
}

export function knowledgeImportUrl(
  kbId: string,
  url: string,
  recursive: boolean,
  maxDepth?: number,
  maxPages?: number,
): Promise<KnowledgeBase> {
  return invoke<KnowledgeBase>("knowledge_import_url", {
    kbId,
    url,
    recursive,
    maxDepth,
    maxPages,
  });
}

export function knowledgeCancelImportUrl(kbId: string): Promise<void> {
  return invoke<void>("knowledge_cancel_import_url", { kbId });
}

export function deletePlanFiles(scope: {
  workspace?: string;
  chatTempSessionKey?: string;
  protectedTurnIds?: string[];
  protectLegacyFiles?: boolean;
}): Promise<{ removedDocumentIds: string[]; removedLegacyFiles: number; protectedPlanFiles?: number }> {
  return invoke("delete_plan_files", scope);
}

export async function runUnityEditorOperation(
  command: "canvas_run_editmode" | "canvas_run_js_tests" | "canvas_run_godot_tests" | "unity_create_scene" | "unity_compile_project" | "unity_probe_editor" | "unity_cli_catalog" | "unity_cli_console" | "unity_official_mcp" | "unity_test_project" | "capture_unity_game_view",
  args: Record<string, unknown>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<unknown> {
  signal.throwIfAborted();
  const operationId = crypto.randomUUID();
  const cancel = () => { void invoke("cancel_unity_editor_operation", { operationId }).catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await invoke(command, { ...args, operationId, deadlineAt });
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function inspectUnityAssemblies(workspace: string, sourcePaths: readonly string[]): Promise<unknown> {
  return invoke("unity_inspect_assemblies", { workspace, sourcePaths });
}

export function isolatedTestPreflight(workspace: string, request: import("./isolatedTest").IsolatedTestRequest) {
  return invoke<ShellPermissionDecision>("isolated_test_preflight", { workspace, request });
}

export async function runIsolatedTest(
  workspace: string, request: import("./isolatedTest").IsolatedTestRequest, permissionApproval: ShellPermissionApproval,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const operationId = crypto.randomUUID();
  const cancel = () => { void invoke("cancel_isolated_test", { operationId }).catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke<import("./isolatedTest").IsolatedTestOutput>("run_isolated_test", {
      workspace, request, permissionApproval, operationId,
    });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function runCommand(
  command: string,
  input?: string,
  timeoutMs?: number,
  workspace?: string,
  permissionApproval?: ShellPermissionApproval,
  workingDirectory?: string,
  fullAccess?: boolean,
  deadlineUnixMs?: number,
  watch?: ShellPermissionWatch,
  extraReadRoots?: readonly string[],
  localModels?: import("./localImageModels").LocalModelBinding,
): Promise<TerminalCommandOutput> {
  watch?.signal.throwIfAborted();
  const updates = watch && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window &&
    typeof Channel === "function" && typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
    ? new Channel(watch.update) : null;
  const stop = () => {
    if (updates) void emit("runtime-shell-stop-" + updates.id).catch(() => {});
  };
  if (updates) watch?.signal.addEventListener("abort", stop, { once: true });
  return invoke<TerminalCommandOutput>("run_command", {
    command,
    input,
    timeoutMs,
    ...(deadlineUnixMs !== undefined ? { deadlineUnixMs } : {}),
    ...(updates ? { permissionWatch: { updates, lifecycleDeadlineUnixMs: watch?.lifecycleDeadlineUnixMs } } : {}),
    workspace,
    ...fileAccessArgs(fullAccess),
    ...(extraReadRoots?.length ? { extraReadRoots: [...extraReadRoots] } : {}),
    ...(localModels ? { localModels } : {}),
    permissionApproval,
    workingDirectory,
  }).finally(() => watch?.signal.removeEventListener("abort", stop)).then(output => {
    // A serialized receipt would spread into character keys, losing the
    // exit status and bypassing redaction of the original streams.
    if (!output || typeof output !== "object" || Array.isArray(output)) {
      throw new Error("INVALID_COMMAND_RECEIPT: run_command expected a structured result.");
    }
    return {
      ...output,
      command: redactTerminalCredentials(output.command),
      stdout: redactTerminalCredentials(output.stdout),
      stderr: redactTerminalCredentials(output.stderr),
    };
  });
}

function redactCommandJobSnapshot(snapshot: CommandJobSnapshot): CommandJobSnapshot {
  return {
    ...snapshot,
    command: redactTerminalCredentials(snapshot.command),
    stdoutDelta: redactTerminalCredentials(snapshot.stdoutDelta),
    stderrDelta: redactTerminalCredentials(snapshot.stderrDelta),
    stdoutTail: redactTerminalCredentials(snapshot.stdoutTail),
    stderrTail: redactTerminalCredentials(snapshot.stderrTail),
  };
}

export function startCommandJob(input: {
  readonly command: string;
  readonly input?: string;
  readonly initialWaitMs?: number;
  readonly workspace?: string;
  readonly permissionApproval?: ShellPermissionApproval;
  readonly workingDirectory?: string;
  readonly fullAccess?: boolean;
  readonly extraReadRoots?: readonly string[];
  readonly localModels?: import("./localImageModels").LocalModelBinding;
  readonly owner: CommandJobOwner;
}): Promise<CommandJobSnapshot> {
  return invoke<CommandJobSnapshot>("start_command_job", {
    command: input.command,
    input: input.input,
    initialWaitMs: input.initialWaitMs,
    workspace: input.workspace,
    ...fileAccessArgs(input.fullAccess),
    ...(input.extraReadRoots?.length ? { extraReadRoots: [...input.extraReadRoots] } : {}),
    ...(input.localModels ? { localModels: input.localModels } : {}),
    permissionApproval: input.permissionApproval,
    workingDirectory: input.workingDirectory,
    owner: input.owner,
  }).then((snapshot) => {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || typeof snapshot.jobId !== "string") {
      throw new Error("INVALID_COMMAND_JOB_RECEIPT: start_command_job expected a structured snapshot.");
    }
    return redactCommandJobSnapshot(snapshot);
  });
}

export function waitCommandJob(input: {
  readonly jobId: string;
  readonly owner: CommandJobOwner;
  readonly waitMs?: number;
  readonly stallTimeoutMs?: number;
  readonly action?: "wait" | "cancel";
}): Promise<CommandJobSnapshot> {
  return invoke<CommandJobSnapshot>("wait_command_job", {
    jobId: input.jobId,
    owner: input.owner,
    waitMs: input.waitMs,
    stallTimeoutMs: input.stallTimeoutMs,
    action: input.action,
  }).then((snapshot) => {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || typeof snapshot.jobId !== "string") {
      throw new Error("INVALID_COMMAND_JOB_RECEIPT: wait_command_job expected a structured snapshot.");
    }
    return redactCommandJobSnapshot(snapshot);
  });
}

export function cancelTurnCommandJobs(owner: CommandJobOwner): Promise<number> {
  return invoke<number>("cancel_turn_command_jobs", { owner });
}

export function browserEvaluate(
  input: BrowserEvaluateInput,
  workspace?: string,
): Promise<BrowserEvaluateResult> {
  return invoke<BrowserEvaluateResult>("browser_evaluate", {
    url: input.url,
    actions: input.actions,
    checks: input.checks,
    waitForText: input.waitForText,
    waitForSelector: input.waitForSelector,
    screenshot: input.screenshot,
    failOnConsoleError: input.failOnConsoleError,
    timeoutMs: input.timeoutMs,
    startCommand: input.startCommand,
    startCwd: input.startCwd,
    readyTimeoutMs: input.readyTimeoutMs,
    permissionApproval: input.permissionApproval,
    workspace,
  });
}

export function computerUse(
  input: ComputerUseInput,
  workspace?: string,
): Promise<ComputerUseResult> {
  return invoke<ComputerUseResult>("computer_use", {
    appName: input.appName,
    appPath: input.appPath,
    launch: input.launch,
    activate: input.activate,
    actions: input.actions,
    checks: input.checks,
    screenshot: input.screenshot,
    timeoutMs: input.timeoutMs,
    workspace,
  });
}

export function shellPermissionPreflight(
  command: string,
  workspace?: string,
  execution?: {
    readonly cwd?: string;
    readonly fullAccess?: boolean;
    readonly extraReadRoots?: readonly string[];
    readonly validateExecution?: boolean;
  },
): Promise<ShellPermissionDecision> {
  const shouldValidate = execution
    ? (execution.validateExecution ?? (execution.cwd !== undefined || execution.fullAccess !== undefined))
    : false;
  return invoke<ShellPermissionDecision>("shell_permission_preflight", {
    command,
    workspace,
    ...(shouldValidate ? { workingDirectory: execution?.cwd, validateExecution: true } : {}),
    ...fileAccessArgs(execution?.fullAccess),
    ...(execution?.extraReadRoots?.length ? { extraReadRoots: [...execution.extraReadRoots] } : {}),
  });
}

export function assertWorkspaceFiles(
  workspace: string,
  assertions: readonly import("./runtime/executionContract").RuntimeV2FileAssertion[],
): Promise<readonly { readonly path: string; readonly operator: string; readonly status: "passed" | "failed" | "unavailable"; readonly version?: string }[]> {
  return invoke("assert_workspace_files", { workspace, assertions });
}

export function buildRepositoryIndex(workspace?: string): Promise<RepositoryIndex> {
  return invoke<RepositoryIndex>("build_repository_index", { workspace });
}

export function codeAstQuery(input: {
  path: string;
  query?: string;
  kinds?: string;
  maxResults?: number;
}, workspace?: string): Promise<AstQueryResult> {
  return invoke<AstQueryResult>("code_ast_query", {
    path: input.path,
    query: input.query,
    kinds: input.kinds,
    maxResults: input.maxResults,
    workspace,
  });
}

export function checkSourceSyntax(
  path: string,
  content: string,
  workspace?: string,
  patchPaths?: Readonly<Record<string, boolean>>,
): Promise<SourceSyntaxCheckResult> {
  const shader = /\.(shader|hlsl|cginc|compute)$/i.test(path);
  return invoke<SourceSyntaxCheckResult>("check_source_syntax", {
    path,
    content,
    ...(shader && workspace ? { workspace, patchPaths } : {}),
  });
}

export function findSymbolReferences(input: {
  symbol: string;
  path?: string;
  maxResults?: number;
}, workspace?: string): Promise<SymbolReferencesResult> {
  return invoke<SymbolReferencesResult>("find_symbol_references", {
    symbol: input.symbol,
    path: input.path,
    maxResults: input.maxResults,
    workspace,
  });
}

export function runEvalHarness(workspace?: string): Promise<EvalReport> {
  return invoke<EvalReport>("run_eval_harness", { workspace });
}

export function runRuntimeHarness(
  request: RuntimeHarnessRequest,
  workspace?: string,
): Promise<RuntimeHarnessReport> {
  return invoke<RuntimeHarnessReport>("run_runtime_harness", { request, workspace });
}

export function callMcpTool(call: McpToolCall, workspace?: string): Promise<McpToolResult> {
  return invoke<McpToolResult>("call_mcp_tool", { call, workspace });
}

export function getGitStatus(workspace?: string, includeStats?: boolean): Promise<GitStatus> {
  return invoke<GitStatus>("get_git_status", { workspace, includeStats });
}

export async function getGitDiff(workspace: string, path?: string, filter?: string): Promise<GitDiffEntry[]> {
  const payload = await invoke<unknown>("get_git_diff", { workspace, path, filter });
  return normalizeGitDiffEntries(payload);
}

export function gitCommitAll(workspace: string, message: string): Promise<GitStatus> {
  return invoke<GitStatus>("git_commit_all", { workspace, message });
}

export function gitPushCurrentBranch(workspace: string): Promise<GitStatus> {
  return invoke<GitStatus>("git_push_current_branch", { workspace });
}

export function gitCreateBranch(workspace: string, branch: string): Promise<GitStatus> {
  return invoke<GitStatus>("git_create_branch", { workspace, branch });
}

// endregion

// region: PTY 命令与事件

export function spawnPty(cols: number, rows: number, sessionKey?: string, workspace?: string): Promise<void> {
  return invoke<void>("spawn_pty", { cols, rows, sessionKey, workspace });
}

export function resizePty(cols: number, rows: number, sessionKey?: string): Promise<void> {
  return invoke<void>("resize_pty", { cols, rows, sessionKey });
}

export function writePty(
  input: string,
  sessionKey?: string,
  permissionApproval?: ShellPermissionApproval,
  workingDirectory?: string,
  userTerminal?: boolean,
  allowForegroundInput?: boolean,
  expectedForegroundPid?: number,
  expectedForegroundGeneration?: number,
  controlId?: string,
): Promise<PtyWriteResult> {
  return invoke<PtyWriteResult>("write_pty", {
    input,
    sessionKey,
    permissionApproval,
    workingDirectory,
    userTerminal,
    allowForegroundInput,
    expectedForegroundPid,
    expectedForegroundGeneration,
    controlId,
  });
}

export function readPtyBuffer(maxChars?: number, sessionKey?: string): Promise<string> {
  return invoke<string>("read_pty_buffer", { maxChars, sessionKey });
}

export function readPtyTail(maxChars?: number, sessionKey?: string): Promise<PtyReadResult> {
  return invoke<PtyReadResult>("read_pty_tail", { maxChars, sessionKey });
}

export function readPtySince(offset: number, maxChars?: number, sessionKey?: string): Promise<PtyReadResult> {
  return invoke<PtyReadResult>("read_pty_since", { offset, maxChars, sessionKey });
}

export function getPtyStatus(sessionKey?: string): Promise<PtyStatus> {
  return invoke<PtyStatus>("get_pty_status", { sessionKey });
}

function normalizePtySessionKeyForEvent(sessionKey?: string): string {
  const raw = String(sessionKey || "").trim() || "__MAIN_DEFAULT_PTY__";
  const sanitized = Array.from(raw)
    .map((ch) => /[A-Za-z0-9_.-]/.test(ch) ? ch : "_")
    .join("");
  const trimmed = sanitized.replace(/^_+|_+$/g, "");
  return trimmed || "session";
}

export function onPtyData(handler: (chunk: string) => void, sessionKey?: string): Promise<UnlistenFn> {
  const expectedSessionKey = sessionKey ? normalizePtySessionKeyForEvent(sessionKey) : null;
  return listen<PtyDataPayload>("pty-data", (event) => {
    const payload = event.payload || { chunk: "" };
    const payloadSessionKey = payload.sessionKey || payload.session_key;
    if (expectedSessionKey && normalizePtySessionKeyForEvent(payloadSessionKey) !== expectedSessionKey) return;
    handler(payload.chunk);
  });
}

// endregion
