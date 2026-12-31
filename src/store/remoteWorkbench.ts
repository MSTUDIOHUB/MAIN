import { invoke } from "@tauri-apps/api/core";
import { createCanvasBoard, createCanvasNodeId, removeCanvasNodes, type CanvasNode } from "../lib/canvasBoard";
import { listCanvasBoards, loadCanvasBoard, notifyRemoteCanvasSave, saveCanvasBoard } from "../lib/canvasStorage";
import { getFilePreviewStrategy, isPreviewImage } from "../lib/filePreviewStrategy";
import { buildFallbackGitCommitMessage } from "../lib/gitCommitMessage";
import { setWorkspaceEngineManualBinding } from "../lib/engineManualBinding";
import { engineManualPresetId, isEngineManualIndexed } from "../lib/engineManualDetails";
import { readRemoteEngineManual } from "../lib/remoteControl/engineManual";
import { createRemoteTurnTaskResolver } from "../lib/remoteControl/turnTasks";
import { isRemoteBlockVisible, projectHistoryPage } from "../lib/remoteControl/projector";
import {
  type GitStatus, getFileMetadata, listDirectory, readFileWindow, readWorkspaceImage,
  knowledgeBootstrapPreset, knowledgeCreateBase, knowledgeListBases, knowledgeListPresets,
  knowledgeRebuildBase, knowledgeSetBaseEnabled,
} from "../lib/ipc";
import type { RemoteEngineManualPreset, RemoteWorkspaceCapability, RemoteSessionTarget, RemoteWorkbenchAction, RemoteWorkbenchResult } from "../lib/remoteControl/protocol";
import { isSubagentActiveStatus, projectSubagentRuns } from "../lib/subagents";
import { subagentStatusLabel } from "../lib/subagentPresentation";
import { GLOBAL_CHAT_KEY, resolveSessionWorkspaceKey } from "../lib/sessionTypes";
import { loadSkillPickerCandidates } from "../lib/skillPicker";
import type { Skill } from "../lib/appTypes";
import { briefSkillDescription, canReadPackageSkills, packageSkillModePatch, readPackagePreviews } from "../lib/packageSkillPreviews";
import { resolvePackageSkillMode } from "../lib/protocolPackages";
import { remoteCapabilities, isRemoteWorkspaceAllowed } from "./remoteAccess";
import { readRemoteHistoryState, readRemoteSessionState, readRemoteTranscript } from "./remoteSessionHost";
import { useAppStore, type AppState } from "./useAppStore";

type Action<K extends RemoteWorkbenchAction["kind"]> = Extract<RemoteWorkbenchAction, { kind: K }>;
type Guard = (capability?: RemoteWorkspaceCapability) => void;

export function checkWorkbenchAccess(workspace: string, action: RemoteWorkbenchAction) {
  if (!isRemoteWorkspaceAllowed(workspace)) throw new Error("当前项目未获授权");
  const requireGrant = (grant: RemoteWorkspaceCapability) => {
    if (!remoteCapabilities(workspace).includes(grant)) throw new Error("当前工作区不支持此操作");
  };
  switch (action.kind) {
    case "git":
      if (action.operation !== "status" && action.operation !== "suggest") requireGrant("git");
      return requireGrant("files");
    case "revert": requireGrant("git"); return requireGrant("files");
    case "list": case "read": case "gitDiff": case "canvas": return requireGrant("files");
    case "terminal": throw new Error("网页端不支持终端");
    case "engineManual":
      if (!readRemoteEngineManual(workspace)) throw new Error("当前工作区不支持引擎 API");
      return requireGrant("library");
    case "skills": case "skillPicker": case "knowledge": return requireGrant("library");
    case "settings": if (action.language) requireGrant("library"); return;
    case "history": case "message": case "agents": return;
    default: throw new Error("不支持的工作台操作");
  }
}

export function isWorkbenchMutation(action: RemoteWorkbenchAction) {
  switch (action.kind) {
    case "terminal": return action.operation !== "read";
    case "git": return action.operation !== "status" && action.operation !== "suggest";
    case "canvas": return !!action.edit;
    case "agents": return Boolean(action.stopId || action.stopAll || action.clearEnded);
    case "skills": return !!(action.toggleId || action.change);
    case "engineManual": return "presetId" in action;
    case "knowledge": return !!(action.create || action.toggleId || action.rebuildId);
    case "settings": return !!action.language;
    case "revert": return true;
    default: return false;
  }
}

export function relativeRemotePath(value: string, root = false): string {
  if (root && (value === "" || value === ".")) return ".";
  if (typeof value !== "string" || !value || value.length > 4096 ||
      /[:\\\x00-\x1f]/.test(value) || value.split("/").some(part => !part || part === ".." || part === ".")) {
    throw new Error("请使用项目内相对路径");
  }
  return value;
}

function bounded(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.max(min, Math.min(max, value)) : fallback;
}

async function engineManual(workspace: string, action: Action<"engineManual">, guard: Guard): Promise<RemoteWorkbenchResult> {
  const change = "presetId" in action ? action : null;
  const current = () => {
    guard("library");
    const binding = readRemoteEngineManual(workspace);
    if (!binding) throw new Error("当前工作区不支持引擎 API");
    if (change && (binding.selected !== change.expected?.selected || binding.paused !== change.expected?.paused)) {
      throw new Error("此项目的引擎手册已更改，请重新选择");
    }
    return binding;
  };
  current();
  if ((change && change.presetId !== null &&
      (typeof change.presetId !== "string" || !engineManualPresetId(change.presetId))) ||
      (!change && "expected" in action)) throw new Error("无效的引擎手册选择");

  const [catalog, bases] = await Promise.all([knowledgeListPresets(), knowledgeListBases()]).catch(() => {
    // Pausing an existing workspace binding does not require a working index.
    if (change?.presetId === null) return [[], []] as const;
    throw new Error("无法读取引擎手册，请重试");
  });
  const binding = current();
  const indexed = new Set(bases.filter(isEngineManualIndexed).map(base => base.presetId));
  const presets: RemoteEngineManualPreset[] = [];
  for (const item of catalog) {
    const presetId = engineManualPresetId(item.presetId);
    if (!presetId) continue;
    presets.push({ presetId, name: item.name, documentationVersion: item.documentationVersion,
      releaseChannel: item.releaseChannel, indexed: indexed.has(presetId) });
  }
  if (!change) return { kind: "engineManual", ...binding, presets };
  if (change.presetId !== null) {
    const preset = presets.find(item => item.presetId === change.presetId);
    if (!preset) throw new Error("当前目录中没有该引擎手册，请重新选择");
    if (!preset.indexed) {
      const base = await knowledgeBootstrapPreset(preset.presetId).catch(() => null);
      current();
      if (base?.presetId !== preset.presetId || !isEngineManualIndexed(base)) {
        throw new Error("未获取到可搜索的索引，请重试");
      }
      useAppStore.getState().upsertKnowledgeBase(base);
      preset.indexed = true;
    }
  }
  current();
  try {
    setWorkspaceEngineManualBinding(workspace, change.presetId);
  } catch {
    throw new Error("无法保存引擎手册关联");
  }
  const saved = readRemoteEngineManual(workspace);
  if (!saved || saved.selected !== change.presetId) throw new Error("无法保存引擎手册关联");
  return { kind: "engineManual", ...saved, presets };
}

async function git(workspace: string, action: Action<"git">, guard: Guard): Promise<RemoteWorkbenchResult> {
  guard("files");
  const mutate = action.operation !== "status" && action.operation !== "suggest";
  if (mutate) {
    guard("git");
    if (!action.version) throw new Error("请刷新后核对改动");
    await invoke("remote_git_mutate", {
      workspace, operation: action.operation, value: action.value, version: action.version,
    });
    useAppStore.getState().bumpWorkspaceGitStatusVersion(workspace);
    guard("files");
  }
  const { status, files, version } = await invoke<{
    status: GitStatus; files: { path: string; status: string }[]; version: string;
  }>("remote_git_snapshot", { workspace }).catch(error => {
    if (mutate) throw new Error("Git 操作已执行，但未能刷新，请先检查仓库状态");
    throw error;
  });
  return {
    kind: "git", branch: status.branch || "HEAD", upstream: status.upstream || "",
    ahead: status.ahead, behind: status.behind, changed: files.length, version, files,
    suggestion: action.operation === "suggest"
      ? buildFallbackGitCommitMessage(files.map(file => ({
        ...file, old: "", new: "", existed: file.status !== "A", fullFile: false,
      })), useAppStore.getState().config.language === "en" ? "en" : "zh", status)
      : undefined,
  };
}

async function canvas(workspace: string, action: Action<"canvas">, guard: Guard): Promise<RemoteWorkbenchResult> {
  guard("files");
  const boards = (await listCanvasBoards(workspace)).filter(b => !b.origin).map(({ id, name }) => ({ id, name }));
  const id = action.id || (action.edit ? createCanvasNodeId() : boards[0]?.id);
  if (!id) return { kind: "canvas", boards };
  if (action.id && !boards.some(b => b.id === id)) throw new Error("画布不存在或不可用");
  const stored = action.id || !action.edit ? await loadCanvasBoard(workspace, id) : null;
  if (stored?.origin || (!stored && action.id)) throw new Error("画布不可用");
  let board = stored?.board ?? createCanvasBoard();
  let revision = stored?.revision ?? 0;
  let name = stored?.name || "";
  if (action.edit) {
    const edit = action.edit;
    if (edit.revision !== revision) throw new Error("画布已在另一端更新，当前草稿保留，请核对后重新加载");
    if (!Array.isArray(edit.nodes) || edit.nodes.length > 2000 || typeof edit.name !== "string") throw new Error("无效的画布");
    const ids = new Set<string>();
    const originals = new Map(board.nodes.map(node => [node.id, node]));
    const nodes = edit.nodes.map((n): CanvasNode => {
      if (!n || typeof n.id !== "string" || !n.id || n.id.length > 200 || ids.has(n.id) ||
          typeof n.title !== "string" || !Number.isFinite(n.x) || !Number.isFinite(n.y)) throw new Error("无效的节点");
      ids.add(n.id);
      const original = originals.get(n.id);
      const fields = { id: n.id, title: n.title.slice(0, 256), x: n.x, y: n.y };
      if (original && original.kind !== "note") return { ...original, ...fields };
      if (!original && n.kind === "file") {
        return { kind: "file", ...fields, path: relativeRemotePath(n.path || "") };
      }
      if (n.kind !== "note" || typeof n.markdown !== "string") throw new Error("请在电脑端编辑此类节点");
      return { ...original, ...fields, kind: "note", markdown: n.markdown };
    });
    const removed = board.nodes.filter(n => !ids.has(n.id));
    if (removed.some(n => n.kind !== "note" && n.kind !== "file")) throw new Error("无法移除受保护节点");
    board = { ...removeCanvasNodes(board, removed.map(n => n.id)), nodes };
    name = edit.name.trim() || "Canvas";
    if (name.length > 120) throw new Error("画布名称不能超过 120 个字符");
    guard("files");
    revision = await saveCanvasBoard(workspace, { id, name, origin: null }, revision, board);
    notifyRemoteCanvasSave(workspace, { id, name, origin: null, revision, board });
    const meta = boards.find(b => b.id === id);
    if (meta) meta.name = name;
    else boards.push({ id, name });
  }
  return { kind: "canvas", boards, board: {
    id, name, revision,
    nodes: board.nodes.map(n => ({
      id: n.id, kind: n.kind, title: n.title, x: n.x, y: n.y,
      ...(n.kind === "note" ? { markdown: n.markdown } : {}),
      ...(n.kind === "file" ? { path: n.path } : {}),
    })),
    edges: [...board.edges, ...(board.visualEdges || [])].map(({ source, target }) => ({ source, target })),
  } };
}

// A setting change or package replacement creates a new registration object.
// Old row references then expire, without sending a file path to the phone.
const packageReferences = new WeakMap<Skill, Map<string, string>>();
function packageEntryReference(skill: Skill, entryPoint: string) {
  let refs = packageReferences.get(skill);
  if (!refs) {
    refs = new Map();
    packageReferences.set(skill, refs);
  }
  if (!refs.has(entryPoint)) refs.set(entryPoint, crypto.randomUUID());
  return refs.get(entryPoint)!;
}

async function remoteSkills(workspace: string, action: Action<"skills">, guard: Guard): Promise<RemoteWorkbenchResult> {
  guard("library");
  const list = () => useAppStore.getState().skills.filter(s => !s.workspaceScope || s.workspaceScope === workspace);
  const { toggleId, openPackageId, change } = action;
  if ((change && !openPackageId) || (toggleId && openPackageId)) throw new Error("请选择一项技能操作");
  if (toggleId) {
    const item = list().find(s => s.id === toggleId);
    if (!item || typeof action.enabled !== "boolean") throw new Error("技能不可用");
    if (item.active !== action.enabled) useAppStore.getState().toggleSkill(item.id);
  }
  const item = openPackageId && list().find(s => s.id === openPackageId);
  if (openPackageId && (!item || !canReadPackageSkills(item, workspace))) throw new Error("技能包不可用");
  const entries = item ? await readPackagePreviews(item, workspace) : [];
  guard("library");
  if (item && !list().includes(item)) throw new Error("技能设置已变化，请重新选择");
  if (item && change) {
    const references = packageReferences.get(item);
    const entry = typeof change.reference === "string" && entries.find(e => references?.get(e.entryPoint) === change.reference);
    if (!entry) throw new Error("技能设置已变化，请重新选择");
    useAppStore.getState().updateSkill(item.id, packageSkillModePatch(item, entry, change.mode));
  }
  return { kind: "skills", entries: list().map(s => ({
    id: s.id, name: s.name, description: s.desc, enabled: s.active,
    ...(canReadPackageSkills(s, workspace) ? { isPackage: true } : {}),
    ...(s.id === openPackageId ? { packageEntries: entries.map(entry => ({
      reference: packageEntryReference(s, entry.entryPoint), name: entry.name,
      description: briefSkillDescription(entry.description), unavailable: entry.unavailable,
      mode: resolvePackageSkillMode(s, entry.entryPoint, entry.authorAllowsAuto),
      authorAllowsAuto: entry.authorAllowsAuto, overridden: !!s.packageEntryModes?.[entry.entryPoint],
    })) } : {}),
  })) };
}

export async function runRemoteWorkbench(
  target: RemoteSessionTarget, action: RemoteWorkbenchAction, state: AppState, valid: () => boolean, _commandId: string,
): Promise<RemoteWorkbenchResult> {
  const workspace = target.workspaceKey;
  const guard: Guard = grant => {
    if (!valid() || !isRemoteWorkspaceAllowed(workspace) || resolveSessionWorkspaceKey(state.currentWorkspace) !== workspace) throw new Error("会话已切换或项目未获授权");
    if (grant && !remoteCapabilities(workspace).includes(grant)) throw new Error("当前工作区不支持此操作");
  };
  guard();
  switch (action.kind) {
    case "engineManual": return engineManual(workspace, action, guard);
    case "list": {
      guard("files");
      const path = relativeRemotePath(action.path, true);
      const files = (await listDirectory(path, workspace)).filter(f => !f.is_symlink)
        .map(f => ({ name: f.name, directory: f.is_dir }));
      return { kind: "list", path, files };
    }
    case "read": {
      guard("files");
      const path = relativeRemotePath(action.path);
      if (isPreviewImage(path)) {
        const image = await readWorkspaceImage(path, workspace);
        guard("files");
        return { kind: "read", path, image, text: "", line: 1, total: 1, version: "" };
      }
      if (getFilePreviewStrategy({ path }).mode === "externalOnly") {
        await getFileMetadata(path, workspace);
        guard("files");
        return { kind: "read", path, text: "", line: 0, total: 0, version: "" };
      }
      const file = await readFileWindow(path, workspace, bounded(action.line, 1, 100_000_000, 1),
        undefined, 300, 60_000, action.char);
      guard("files");
      if (action.version && file.contentVersion !== action.version) throw new Error("文件已更新，请重新打开");
      return { kind: "read", path, text: file.content, line: file.startLine, total: file.totalLines,
        nextLine: file.nextStartLine, nextChar: file.nextStartChar, version: file.contentVersion };
    }
    case "git": return git(workspace, action, guard);
    case "gitDiff": {
      guard("files");
      const path = relativeRemotePath(action.path);
      const patch = await invoke<string>("remote_git_diff", { workspace, path });
      return { kind: "gitDiff", path, patch };
    }
    case "terminal": throw new Error("网页端不支持终端");
    case "history": {
      const history = await readRemoteHistoryState(state);
      guard();
      const { language, reasoningDisplay } = useAppStore.getState().config;
      const page = projectHistoryPage(history.taskFlow, reasoningDisplay !== "hidden", action.before,
        workspace === GLOBAL_CHAT_KEY ? undefined : createRemoteTurnTaskResolver(history, language === "en" ? "en" : "zh"));
      return { kind: "history", ...page };
    }
    case "message": {
      const block = state.taskFlow.find(b => b.id === action.taskId) ??
        (await readRemoteTranscript(state)).find(b => b.id === action.taskId);
      guard();
      if (!block || !isRemoteBlockVisible(block, useAppStore.getState().config.reasoningDisplay !== "hidden") ||
          !("content" in block) || typeof block.content !== "string") throw new Error("此消息不可用");
      return { kind: "message", text: block.content };
    }
    case "canvas": return canvas(workspace, action, guard);
    case "revert": {
      guard("git");
      guard("files");
      const block = state.taskFlow.find(b => b.type === "tool" && b.id === action.taskId && b.turnId === action.turnId);
      if (block?.type !== "tool" || !block.diff?.path || block.diff.path !== action.path || block.diff.binary ||
          !block.diff.fullFile || block.toolStatus !== "executed" || block.revertStatus === "reverted" ||
          block.audience === "internal") throw new Error("未找到可安全撤销的完整文件快照");
      const diff = block.diff;
      const [receipt] = await state.revertDiffGroups([{ path: action.path, taskIds: [block.id],
        oldText: diff.old, newText: diff.new, fullFile: diff.fullFile, existed: diff.existed }]);
      if (!receipt?.ok) throw new Error(receipt?.message || "撤销失败");
      return { kind: "revert", message: receipt.message };
    }
    case "agents": {
      const readAgents = () => {
        const current = readRemoteSessionState({ workspaceKey: target.workspaceKey, sessionId: state.currentSessionId ?? 0 }) ?? state;
        return projectSubagentRuns(current.runtimeEvents.filter(event => event.threadId === target.sessionKey))
          .filter(run => run.threadId === target.sessionKey);
      };
      if (action.stopAll) {
        state.stopAllSubagents();
      } else if (action.clearEnded) {
        state.dismissEndedSubagents();
      } else if (action.stopId) {
        const found = readAgents().find(a => a.id === action.stopId && a.runId === action.runId && isSubagentActiveStatus(a.status));
        if (!found || !state.stopSubagent(found.id)) throw new Error("子智能体已结束或状态已变化");
      }
      const agents = readAgents();
      return { kind: "agents", agents: agents.map(a => ({
        id: a.id, runId: a.runId, turnId: a.parentTurnId, name: a.name, objective: a.objective, status: a.status,
        statusLabel: subagentStatusLabel(a.status, state.config.language === "en" ? "en" : "zh"),
        ...(isSubagentActiveStatus(a.status) && a.progress?.title ? { progress: a.progress.title } : {}),
        summary: a.summary || a.error || "", active: isSubagentActiveStatus(a.status),
      })) };
    }
    case "skillPicker": {
      guard("library");
      const { skills, externalSkillSelections, externalSkillSources } = useAppStore.getState();
      const candidates = await loadSkillPickerCandidates({
        workspace: workspace === GLOBAL_CHAT_KEY ? "" : workspace,
        skills: skills.filter(s => !s.workspaceScope || s.workspaceScope === workspace),
        externalSkillSelections, externalSkillSources,
      }).catch(() => { throw new Error("无法加载技能，请重试"); });
      guard("library");
      const current = useAppStore.getState();
      if (skills !== current.skills || externalSkillSelections !== current.externalSkillSelections ||
          externalSkillSources !== current.externalSkillSources) throw new Error("技能设置已变化，请重新选择");
      // Only display metadata and the same opaque reference used by the desktop draft.
      return { kind: "skillPicker", entries: candidates.map(({ reference, name, description, sourceLabel, packageName, manualOnly }) => ({
        reference, name, description: description.slice(0, 256), sourceLabel, manualOnly,
        ...(packageName ? { packageName } : {}),
      })) };
    }
    case "skills": return remoteSkills(workspace, action, guard);
    case "knowledge": {
      guard("library");
      if (action.create?.trim()) state.upsertKnowledgeBase(await knowledgeCreateBase(action.create.trim().slice(0, 128)));
      else if (action.rebuildId) state.upsertKnowledgeBase(await knowledgeRebuildBase(action.rebuildId));
      else if (action.toggleId && typeof action.enabled === "boolean") {
        state.upsertKnowledgeBase(await knowledgeSetBaseEnabled(action.toggleId, action.enabled));
      }
      const bases = await knowledgeListBases();
      return { kind: "knowledge", entries: bases.map(b => ({
        id: b.id, name: b.name, enabled: b.enabled, indexRevision: b.indexRevision,
        description: b.description + " · " + b.sourceCount + " · " + b.indexStatus,
      })) };
    }
    case "settings": {
      if (action.language) {
        guard("library");
        if (action.language === "en" || action.language === "zh") state.setConfig({ language: action.language });
      }
      const c = useAppStore.getState().config;
      const fields = { Language: c.language, Model: c.activeProfile,
        Unity: c.unityOfficialMcpEnabled ? "On" : "Off", Tools: c.toolPermissionPolicy, Reasoning: c.reasoningDisplay };
      return { kind: "settings", entries: Object.entries(fields).map(([name, value]) => ({ name, value: String(value) })) };
    }
    default: throw new Error("不支持的工作台操作");
  }
}
