import { useEffect, useId, useRef, useState, type SelectHTMLAttributes } from "react";
import { IconBook, IconClose, IconPlus, IconTrash, IconShield, IconFileText, IconEdit, IconPackage, IconFolder, IconSearch, IconRefresh, IconChevronDown } from "./Icons";
import MarkdownRenderer from "./MarkdownRenderer";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store/useAppStore";
import {
  isExternalSkillImplicitAllowed,
  isInternalSystemSkillPath,
  parseSkillDocument,
} from "../lib/agentSkills";
import {
  directInvocationMode, normalizeExternalSkillSelections, resolveExternalSkillMode, type ExternalSkillMode, type ExternalSkillSelection,
} from "../lib/externalSkillSelections";
import { subscribeSkillDiscovery } from "../lib/skillDiscoveryEvents";
import { isExternalSkillSourceEnabled, normalizeExternalSkillSources, type ExternalSkillSource, type ExternalSkillSources } from "../lib/externalSkillSources";
import { inspectExternalSkillCompatibility } from "../lib/externalSkillCompatibility";
import { resolvePackageSkillMode } from "../lib/protocolPackages";
import {
  briefSkillDescription, canReadPackageSkills, packageSkillModePatch, readPackagePreviews, type PackageSkillPreview,
} from "../lib/packageSkillPreviews";
import { verifiedGlobalSkillPackage } from "../lib/globalSkillPackages";
import {
  discoverPersonalAgentSkills,
  extractGlobalSkillPackage,
  fetchAndInstallGithubSkillPackage,
  listRegisteredLocalAgentSkillPaths,
  registerLocalAgentSkill,
  unregisterLocalAgentSkill,
  type DiscoveredPersonalAgentSkill,
  type GithubSkillDownloadProgress,
} from "../lib/ipc";
import type { Skill, SkillInvocationMode } from "../lib/appTypes";
import ToggleSwitch from "./ToggleSwitch";
import { checkGithubSkillUpdate, type GithubSkillUpdateCandidate } from "../lib/githubSkillUpdates";
import "./KnowledgeModal.css";
import "./SkillsModal.css";

const AGENT_SKILL_SOURCES = ["codex", "claude", "gemini"] as const;
const AGENT_SKILL_SOURCE_NAMES = { codex: "Codex", claude: "Claude Code", gemini: "Gemini / Antigravity" };

function cleanupProtocolPackage(localPath: string | null, workspace: string | null) {
  if (!localPath) return;
  if (useAppStore.getState().skills.some((skill) => skill.type === "package" &&
    !skill.packageStorage && skill.packagePath === localPath && skill.workspaceScope === workspace)) return;
  void invoke("delete_protocol_package", {
    localPath,
    workspace,
  }).catch((error) => {
    console.error("Pending protocol package cleanup failed:", error);
  });
}

const SKILLS_COPY = {
  zh: {
    installed: "已添加", navigation: "技能分类", emptySkills: "还没有添加技能",
    mentionHint: "在输入框输入 $ 调用技能",
    enabled: "启用", off: "已停用", enabledStatus: "已启用",
    localPath: "本地路径", addLocalPath: "添加本地技能", localPathField: "Skill 文件或文件夹路径", localPathPlaceholder: "粘贴 SKILL.md 或所在文件夹的绝对路径",
    browseFolder: "选择文件夹", pathHint: "关联原文件后可用 $ 调用。移动文件后需要重新关联。",
    pathInvalid: "无法添加此技能。请选择可读取的 SKILL.md 或含该文件的文件夹。",
    pathProjectOnly: "此技能位于当前项目，请将作用范围设为「当前项目」。",
    sourceHint: "关闭来源后，该来源的技能会从输入框移除，新任务也无法自动匹配。重新开启后沿用原设置。",
    pathUnavailable: "当前无法读取此技能，请检查路径或来源设置。",
    removePath: "移除路径", confirmRemovePath: "确认移除路径", removePathConfirm: "移除关联后，原文件仍保留。", removeFailed: "无法移除此路径，请重试。",
    deleteConfirm: (name: string) => `删除「${name}」？`,
    refresh: "重新扫描",
    addSkill: "添加技能",
    builtIn: "内置",
    package: "技能包",
    prompt: "自定义规则",
    installedAt: "安装位置：",
    globalScope: "全局 · 所有项目",
    globalLocation: "全局技能库（只读）",
    projectScope: "项目：",
    unknownScope: "旧安装 · 需重新导入",
    editSkill: "编辑技能",
    deleteSkill: "删除技能",
    createSkill: "创建新技能",
    skillType: "技能类型",
    skillName: "技能名称",
    uploadProtocolPackage: "安装技能包",
    zipArchives: "ZIP 压缩包",
    extracting: "正在解压并校验 ZIP…", downloading: "正在从 GitHub 下载并校验…",
    retrying: "连接中断，正在重新下载…", interrupted: "重试后下载仍中断。请检查网络，或从 GitHub 下载 ZIP 后上传。",
    preparing: "正在读取技能说明…", readyToSave: "点击「保存技能」后，所有项目均可使用。",
    alreadyAdded: (name: string) => `已添加「${name}」。保存后保留原名称和调用设置。`,
    uploadZip: "上传 ZIP",
    uploadFailed: "导入失败",
    github: "从 GitHub 安装", githubRepo: "GitHub 仓库或 URL", githubBranch: "分支（默认 main）", discovered: "本机发现的技能", discoveryFailed: "无法读取本机技能，请重新扫描。",
    discoveryLoading: "正在扫描本机技能…", discoveryEmpty: "没有发现本机技能。请检查已开启来源的技能目录，然后重新扫描。",
    sourceTitle: "Agent 来源", sourcesDisabled: "所有来源均已关闭。开启来源后即可用 $ 点名。",
    localPathsPaused: "本地路径来源已停用。", enableLocalPaths: "启用本地路径来源",
    checkUpdates: "检查更新", checkingUpdate: "检查中…", applyUpdate: "更新", cancelUpdate: "取消更新", latestVersion: "已是最新版本。",
    updateCandidate: "可用更新", updateApplied: "已更新；下次启动执行生效，正在运行的任务保留原版本。",
    updateFailed: "检查未完成，请检查网络和仓库分支后重试。", updateSourceFailed: "GitHub 来源无法验证，请在编辑中重新下载绑定。",
    updateSaveFailed: "无法保存更新，请重试。", updateCheckHint: "手动检查会下载并校验仓库快照。",
    updateStale: "此技能包已更改，请重新检查更新。", updateConflict: "该版本已另行安装，请先处理重复的技能包再检查。",
    updateNextRun: "应用后供下次执行使用，当前任务保留原版本。",
    externalHint: "开启来源后，输入 $ 或点击「＋ → 选择技能」即可调用，无需添加。MAIN 直接读取本机原文件。",
    linkPath: "关联路径", externalScope: "作用范围", externalMode: "使用方式", externalProject: "当前项目", externalGlobal: "全局 · 所有项目",
    externalAuto: "自动匹配", externalManual: "仅手动调用", externalDisabled: "已停用", projectOverride: (mode: string) => `当前项目的设置为「${mode}」，优先于全局。`,
    searchDiscovered: "搜索技能名称或描述", noResults: "没有匹配的技能。", detail: "查看详情",
    externalScopeHint: "新发现的技能默认仅手动调用。当前项目的设置优先于全局设置。", externalSourceManual: "来源规则要求仅手动调用。",
    compatScriptsBadge: "需工作区终端",
    compatPartialBadge: "部分兼容",
    compatScriptsNote: "含脚本资源：仅在打开工作区时可通过终端命令（需审批与本机环境）运行，全局聊天不可执行。",
    compatPartialNote: "含宿主专属特性：MAIN 仅加载 SKILL.md 与参考文档作为指令，自动忽略专属 frontmatter、MCP 挂载或宿主独有工具。",
    compatPartialAndScriptsNote: "含宿主专属配置与脚本：MAIN 仅加载文档说明（忽略专属 frontmatter / 自动 MCP / 专属工具），脚本需在工作区终端经审批运行。",
    foundSkills: (count: number) => `发现 ${count} 个技能`,
    containsSkills: (count: number) => `包含 ${count} 个技能`,
    previewUnavailable: "部分技能说明无法完整解析或读取；请检查 SKILL.md 格式和文件访问权限后重试导入。",
    importRetry: "请确认 ZIP 包含 SKILL.md，再重试导入。",
    close: "关闭",
    description: "描述",
    modelDiscoverable: "允许模型自动匹配",
    modelDiscoverableDesc: "开启后，模型可按任务选择技能。关闭后，请用 $ 或 @ 指定技能。",
    manualOnly: "仅手动",
    packageLoading: "正在读取技能…", packageUnreadable: "无法读取技能", packageWorkspace: "请切换到安装此技能包的项目。",
    packageManualRule: "作者仅允许手动调用，可用 $ 选择此技能。", restoreMode: "恢复技能包默认设置",
    packageDefaultHint: "这是整包的默认设置。单独设置的调用方式和作者限制优先生效。",
    entrySettings: "已单独设置",
    systemPromptContent: "SKILL.md 内容",
    edit: "编辑",
    preview: "预览",
    contentPlaceholderInstruction: "输入给模型的规则和说明（支持 Markdown）...",
    nothingToPreview: "暂无可预览内容",
    cancel: "取消",
    updateSkill: "更新技能",
    saveSkill: "保存技能",
  },
  en: {
    installed: "Added", navigation: "Skill sections", emptySkills: "No Skills added yet",
    mentionHint: "Type $ in the composer to use a Skill",
    enabled: "Enabled", off: "Disabled", enabledStatus: "Enabled",
    localPath: "Local path", addLocalPath: "Add a local Skill", localPathField: "Skill file or folder path", localPathPlaceholder: "Paste the absolute path to SKILL.md or its folder",
    browseFolder: "Choose folder", pathHint: "Link directly to the local file. Type $ to use the Skill.",
    pathInvalid: "Could not add this Skill. Choose a readable SKILL.md file or its containing folder.",
    pathProjectOnly: "This Skill is inside the current project. Set its scope to Current project.",
    sourceHint: "Turn off a source to hide its Skills from the composer and stop automatic matching for new tasks. Turning it back on restores your settings.",
    pathUnavailable: "This Skill could not be read. Check its path or source settings.",
    removePath: "Unlink path", confirmRemovePath: "Confirm unlink", removePathConfirm: "Unlinking leaves the original file in place.", removeFailed: "Could not unlink this path. Try again.",
    deleteConfirm: (name: string) => `Delete “${name}”?`,
    refresh: "Rescan",
    addSkill: "Add Skill",
    builtIn: "Built-in",
    package: "Skill Package",
    prompt: "Custom Skill",
    installedAt: "Installed at:",
    globalScope: "Global · All projects",
    globalLocation: "Global Skill library (read-only)",
    projectScope: "Project:",
    unknownScope: "Legacy installation · Reimport required",
    editSkill: "Edit Skill",
    deleteSkill: "Delete Skill",
    createSkill: "Create New Skill",
    skillType: "Skill Type",
    skillName: "Skill Name",
    uploadProtocolPackage: "Install Skill Package",
    zipArchives: "ZIP Archives",
    extracting: "Extracting and verifying ZIP…", downloading: "Downloading from GitHub and verifying…",
    retrying: "Connection interrupted. Downloading again…", interrupted: "Download interrupted after a retry. Check your connection or upload the repository ZIP.",
    preparing: "Reading Skill descriptions…", readyToSave: "Save to use these Skills across all projects.",
    alreadyAdded: (name: string) => `Already added as “${name}”. Saving will keep the existing name and settings.`,
    uploadZip: "Upload ZIP",
    uploadFailed: "Import failed",
    github: "Install from GitHub", githubRepo: "GitHub repository or URL", githubBranch: "Branch (default main)", discovered: "Skills discovered on this computer", discoveryFailed: "Could not read local Skills. Scan again to retry.",
    discoveryLoading: "Scanning local Skills…", discoveryEmpty: "No local Skills found. Check the enabled sources and scan again.",
    sourceTitle: "Agent sources", sourcesDisabled: "All sources are off. Enable a source to call its Skills with $.",
    localPathsPaused: "The local path source is disabled.", enableLocalPaths: "Enable local path source",
    checkUpdates: "Check for updates", checkingUpdate: "Checking…", applyUpdate: "Update", cancelUpdate: "Cancel update", latestVersion: "Already up to date.",
    updateCandidate: "Update available", updateApplied: "Updated for the next execution. Running tasks keep their original version.",
    updateFailed: "Could not check. Verify the network, repository and branch, then retry.", updateSourceFailed: "The GitHub source could not be verified. Download it again through Edit to bind the source.",
    updateSaveFailed: "Could not save the update. Please retry.", updateCheckHint: "A manual check downloads and verifies the repository snapshot.",
    updateStale: "This Skill package changed. Check for updates again.", updateConflict: "This version is already installed separately. Resolve the duplicate before checking again.",
    updateNextRun: "Applying uses the new version for the next execution. Running tasks keep their original version.",
    externalHint: "Type $ or select + → Choose a Skill to use an enabled source directly. MAIN reads the original files on this computer.",
    linkPath: "Link path", externalScope: "Scope", externalMode: "Invocation", externalProject: "Current project", externalGlobal: "Global · All projects",
    externalAuto: "Automatic matching", externalManual: "Manual invocation only", externalDisabled: "Disabled", projectOverride: (mode: string) => `This project overrides the global setting with “${mode}”.`,
    searchDiscovered: "Search by name or description", noResults: "No matching Skills.", detail: "Show details",
    externalScopeHint: "New Skills default to manual invocation. Project settings override global settings.", externalSourceManual: "The source Skill requires manual invocation.",
    compatScriptsBadge: "Workspace shell",
    compatPartialBadge: "Partial compatibility",
    compatScriptsNote: "Includes scripts: runnable only in an open workspace via approved terminal commands; unavailable in Global Chat.",
    compatPartialNote: "Uses host-specific features: MAIN loads SKILL.md and references as guidance only, ignoring host frontmatter, auto-MCP, or exclusive tools.",
    compatPartialAndScriptsNote: "Uses host-specific features & scripts: MAIN loads Markdown guidance only (ignoring host frontmatter/MCP/exclusive tools); scripts require workspace shell approval.",
    foundSkills: (count: number) => `Found ${count} Skills`,
    containsSkills: (count: number) => `Contains ${count} Skills`,
    previewUnavailable: "Some Skill documents could not be fully parsed or read. Check the SKILL.md format and file access, then import again.",
    importRetry: "Check that the ZIP contains SKILL.md, then try importing again.",
    close: "Close",
    description: "Description",
    modelDiscoverable: "Allow model matching",
    modelDiscoverableDesc: "Allow MAIN to choose eligible Skills for a task. When off, use $ or @ to select one manually.",
    manualOnly: "Manual only",
    packageLoading: "Reading Skills…", packageUnreadable: "Skill unavailable", packageWorkspace: "Switch to the project where you installed this package.",
    packageManualRule: "The author requires manual selection. Type $ to choose this Skill.", restoreMode: "Restore package default",
    packageDefaultHint: "This sets the package default. Individual choices and author restrictions take precedence.",
    entrySettings: "Custom modes",
    systemPromptContent: "SKILL.md Content",
    edit: "Edit",
    preview: "Preview",
    contentPlaceholderInstruction: "Enter the rules and instructions for the model (Markdown supported)...",
    nothingToPreview: "Nothing to preview",
    cancel: "Cancel",
    updateSkill: "Update Skill",
    saveSkill: "Save Skill",
  },
} as const;

function parseExternalSkill(entry: DiscoveredPersonalAgentSkill) {
  return {
    ...entry,
    ...parseSkillDocument(entry.content, entry.basePath.split(/[\\/]/).pop() || "Skill", ""),
    compatibility: inspectExternalSkillCompatibility(entry),
  };
}

type ParsedExternalSkill = ReturnType<typeof parseExternalSkill>;
type SkillsCopy = (typeof SKILLS_COPY)[keyof typeof SKILLS_COPY];

interface ExternalSkillCardProps {
  skill: ParsedExternalSkill;
  workspace: string;
  selections: ExternalSkillSelection[];
  setSelection: (selection: ExternalSkillSelection) => void;
  copy: SkillsCopy;
  showName?: boolean;
}

function SkillSelect({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <span className="knowledge-version-control">
    <select {...props}>{children}</select>
    <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
  </span>;
}

function SkillModeSelect({ name, mode, allowAuto, disabled, onChange, copy }: {
  name: string; mode: SkillInvocationMode; allowAuto: boolean; disabled: boolean;
  onChange: (mode: SkillInvocationMode) => void; copy: SkillsCopy;
}) {
  return <SkillSelect aria-label={`${name}: ${copy.externalMode}`} value={mode === "auto" && !allowAuto ? "manual" : mode}
    disabled={disabled} title={allowAuto ? undefined : copy.packageManualRule}
    onChange={event => onChange(event.target.value as SkillInvocationMode)}>
    <option value="auto" disabled={!allowAuto}>{copy.externalAuto}</option>
    <option value="manual">{copy.externalManual}</option>
    <option value="disabled">{copy.externalDisabled}</option>
  </SkillSelect>;
}

function PackageSkillList({ skill, workspace, copy, updateSkill }: {
  skill: Skill; workspace: string; copy: SkillsCopy; updateSkill: SkillsModalProps["updateSkill"];
}) {
  const listId = useId();
  const [entries, setEntries] = useState<PackageSkillPreview[]>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const { packageStorage, packagePath, entryPoint, entryPoints, name } = skill;
  const readable = canReadPackageSkills(skill, workspace);
  useEffect(() => {
    if (!readable) return;
    let current = true;
    void readPackagePreviews({ packageStorage, packagePath, entryPoint, entryPoints, name }, workspace)
      .then(items => { if (current) setEntries(items); })
      .catch(() => { if (current) setEntries([]); });
    return () => { current = false; };
  }, [readable, packageStorage, packagePath, entryPoints, entryPoint, workspace, name]);

  const setMode = (entry: PackageSkillPreview, mode?: SkillInvocationMode) => {
    if (!skill.active || entry.unavailable || (mode === "auto" && !entry.authorAllowsAuto)) return;
    if (useAppStore.getState().skills.find(item => item.id === skill.id) !== skill) return;
    updateSkill(skill.id, packageSkillModePatch(skill, entry, mode ?? null));
  };

  if (!readable) return <p role="status" className="knowledge-muted">{copy.packageWorkspace}</p>;
  if (!entries) return <p role="status" className="knowledge-muted">{copy.packageLoading}</p>;
  if (!entries.length) return <p role="alert" className="knowledge-error">{copy.previewUnavailable}</p>;
  return <ul className="skills-installed-entries" aria-label={skill.name}>
    {entries.map((entry, index) => {
      const opened = expanded === entry.entryPoint;
      const detailsId = `${listId}-entry-${index}`;
      const mode = resolvePackageSkillMode(skill, entry.entryPoint, entry.authorAllowsAuto);
      return <li key={entry.entryPoint} data-package-skill-path={entry.entryPoint}>
        <div className="skills-installed-row">
          <button type="button" className="skills-entry-toggle" aria-expanded={opened} aria-controls={detailsId}
            onClick={() => setExpanded(opened ? null : entry.entryPoint)} title={entry.entryPoint}>
            <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            <strong>{entry.name}</strong>
          </button>
          {entry.unavailable ? <span className="knowledge-muted">{copy.packageUnreadable}</span>
            : <div className="skills-mode-controls">
              <SkillModeSelect name={entry.name} mode={mode} allowAuto={entry.authorAllowsAuto} disabled={!skill.active}
                onChange={next => setMode(entry, next)} copy={copy} />
            </div>}
        </div>
        <div id={detailsId} className="skills-entry-details" hidden={!opened}>
          {entry.description && <p title={entry.description}>{briefSkillDescription(entry.description)}</p>}
          {entry.unavailable || entry.warning ? <p>{copy.previewUnavailable}</p> : null}
          {!entry.unavailable && !entry.authorAllowsAuto && <p>{copy.packageManualRule}</p>}
          <p className="font-mono">{entry.entryPoint}</p>
          {skill.active && !entry.unavailable && skill.packageEntryModes?.[entry.entryPoint] &&
            <button type="button" className="knowledge-link" onClick={() => setMode(entry)}>{copy.restoreMode}</button>}
        </div>
      </li>;
    })}
  </ul>;
}

function ExternalSkillCard({ skill, workspace, selections, setSelection, copy, showName = true }: ExternalSkillCardProps) {
  const projectOnly = skill.scope === "workspace";
  // Discovery returns native paths; the selection store uses portable slash
  // paths. Use that same identity at every lookup, including Windows roots.
  const identity = normalizeExternalSkillSelections([{ entryPath: skill.entryPath, workspaceScope: workspace || null, mode: "auto" }])[0];
  const entryPath = identity?.entryPath || skill.entryPath;
  const projectScope = identity?.workspaceScope || null;
  const chooseInitialScope = () => {
    if (!projectScope || (!projectOnly && !selections.some((entry) => entry.entryPath === entryPath && entry.workspaceScope === projectScope) &&
      selections.some((entry) => entry.entryPath === entryPath && entry.workspaceScope === null))) return "global";
    return "project";
  };
  const [scope, setScope] = useState(chooseInitialScope);
  useEffect(() => { setScope(chooseInitialScope()); }, [workspace, skill.entryPath]);
  const workspaceScope = scope === "project" ? projectScope : null;
  const selected = selections.find((entry) => entry.entryPath === entryPath && entry.workspaceScope === workspaceScope);
  const implicitAllowed = isExternalSkillImplicitAllowed(skill.openaiYaml, skill);
  const compatibility = skill.compatibility || inspectExternalSkillCompatibility(skill);
  const effectiveMode = resolveExternalSkillMode(projectOnly ? selections.filter((entry) => entry.workspaceScope !== null) : selections, skill.entryPath, workspace);
  const fallback = directInvocationMode(skill, workspace) ?? "disabled";
  const currentMode = selected?.mode ?? (scope === "project" ? effectiveMode : undefined) ?? fallback;
  const modeLabel = (mode: ExternalSkillMode) => mode === "disabled" ? copy.externalDisabled
    : mode === "auto" && implicitAllowed ? copy.externalAuto : copy.externalManual;
  const overridden = scope === "global" && effectiveMode && modeLabel(effectiveMode) !== modeLabel(currentMode);
  const selectMode = (mode: ExternalSkillMode) => {
    if (!identity || (projectOnly && !projectScope)) return;
    setSelection({ entryPath, workspaceScope: projectOnly ? projectScope : workspaceScope, mode });
  };
  const compatNote = compatibility.level === "partial_host"
    ? (compatibility.hasScripts ? copy.compatPartialAndScriptsNote : copy.compatPartialNote)
    : compatibility.level === "workspace_scripts"
      ? copy.compatScriptsNote
      : "";
  return (
    <div className="skills-detail-card" data-external-skill-path={skill.entryPath}>
      <div className="skills-card-heading">
        <div className="skills-card-title">
          {showName && <strong className="skills-break" title={skill.entryPath}>{skill.name}</strong>}
          {compatibility.hasScripts && <span className="knowledge-badge">{copy.compatScriptsBadge}</span>}
          {compatibility.level === "partial_host" && <span className="knowledge-badge">{copy.compatPartialBadge}</span>}
        </div>
        <div className="skills-mode-controls">
          {projectOnly ? <span style={{ color: "var(--surface-text-muted)" }}>{copy.externalProject}</span> : (
            <SkillSelect aria-label={`${skill.name}: ${copy.externalScope}`} value={scope} onChange={(event) => setScope(event.target.value)}>
              {projectScope && <option value="project">{copy.externalProject}</option>}
              <option value="global">{copy.externalGlobal}</option>
            </SkillSelect>
          )}
          {skill.pathUnavailable ? null : (
            <SkillModeSelect name={skill.name} mode={currentMode} allowAuto={implicitAllowed}
              disabled={!identity || (projectOnly && !projectScope)} onChange={selectMode} copy={copy} />
          )}
        </div>
      </div>
      {skill.pathUnavailable ? <p role="status" className="knowledge-error">{copy.pathUnavailable}</p>
        : overridden && <p role="status" className="knowledge-muted">{copy.projectOverride(modeLabel(effectiveMode))}</p>}
      {!implicitAllowed && !skill.pathUnavailable && <p className="knowledge-muted">{copy.externalSourceManual}</p>}
      <details className="skills-source-details" open={!showName}>
        <summary>
          <span>{skill.description || copy.detail}</span>
          <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        </summary>
        {compatNote && !skill.pathUnavailable && <p data-testid="external-skill-compatibility">{compatNote}</p>}
        <p className="break-all font-mono">{skill.entryPath}</p>
      </details>
    </div>
  );
}

interface SkillsModalProps {
  isOpen: boolean;
  onClose: () => void;
  t: { skills: string };
  skills: Skill[];
  currentWorkspace?: string | null;
  toggleSkill: (id: string) => void;
  deleteSkill: (id: string) => void;
  addSkill: (skill: Omit<Skill, "id" | "active" | "isBuiltIn">) => void;
  updateSkill: (id: string, patch: Partial<Omit<Skill, "id" | "isBuiltIn">>) => void;
  isAddingSkill: boolean;
  setIsAddingSkill: (isAdding: boolean) => void;
}

type PackageUpdateState =
  | { phase: "checking" | "latest" | "updated" | "stale" | "conflict"; registration?: Skill }
  | { phase: "error"; registration: Skill; sourceError: boolean }
  | { phase: "available" | "apply_error"; registration: Skill; candidate: GithubSkillUpdateCandidate };

export default function SkillsModal({
  isOpen,
  onClose,
  t,
  skills,
  currentWorkspace,
  toggleSkill,
  deleteSkill,
  addSkill,
  updateSkill,
  isAddingSkill,
  setIsAddingSkill,
}: SkillsModalProps) {
  const language = useAppStore((s) => s.config.language) === "en" ? "en" : "zh";
  const externalSkillSelections = useAppStore((s) => s.externalSkillSelections);
  const setExternalSkillSelection = useAppStore((s) => s.setExternalSkillSelection);
  const externalSkillSources = useAppStore((s) => s.externalSkillSources);
  const setExternalSkillSource = useAppStore((s) => s.setExternalSkillSource);
  const applyGithubSkillUpdate = useAppStore((s) => s.applyGithubSkillUpdate);
  const copy = SKILLS_COPY[language];
  const titleId = useId();
  const discoveryTitleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const pathRef = useRef<HTMLInputElement>(null);
  const [selectedId, setSelectedId] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formType, setFormType] = useState<"instruction" | "package" | "path">("instruction");
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formContent, setFormContent] = useState("");
  const [formAllowImplicit, setFormAllowImplicit] = useState(true);
  const [contentTab, setContentTab] = useState<"edit" | "preview">("edit");
  const [formPackagePath, setFormPackagePath] = useState<string | null>(null);
  const [formPackageStorage, setFormPackageStorage] = useState<Skill["packageStorage"]>();
  const [formGithubSource, setFormGithubSource] = useState<Skill["githubSource"]>();
  const [formEntryPoint, setFormEntryPoint] = useState<string | null>(null);
  const [formEntryPoints, setFormEntryPoints] = useState<string[]>([]);
  const [formPackageWorkspace, setFormPackageWorkspace] = useState<string | null>(null);
  const [packagePreviews, setPackagePreviews] = useState<PackageSkillPreview[]>([]);
  const [uploadError, setUploadError] = useState("");
  const uploadGeneration = useRef(0);
  const [originalPackagePath, setOriginalPackagePath] = useState<string | null>(null);
  const [originalPackageWorkspace, setOriginalPackageWorkspace] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState<"idle" | "zip" | "github" | "preview" | "done" | "error">("idle");
  const [download, setDownload] = useState<GithubSkillDownloadProgress>({ bytes: 0, retrying: false });
  const importing = uploadStatus === "zip" || uploadStatus === "github" || uploadStatus === "preview";
  const [githubRepo, setGithubRepo] = useState("");
  const [githubBranch, setGithubBranch] = useState("");
  const [discoveredSkills, setDiscoveredSkills] = useState<ParsedExternalSkill[]>([]);
  const [addedLocalSkill, setAddedLocalSkill] = useState<{ workspace: string; skill: ParsedExternalSkill }>();
  const [registeredPathList, setRegisteredPathList] = useState<{ workspace: string; entries: DiscoveredPersonalAgentSkill[] }>();
  const [scanVersion, setScanVersion] = useState(0);
  const [localPath, setLocalPath] = useState("");
  const [localScope, setLocalScope] = useState<"workspace" | "personal">("personal");
  const [pathError, setPathError] = useState("");
  const [pathBusy, setPathBusy] = useState(false);
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [isDiscoveryLoading, setIsDiscoveryLoading] = useState(false);
  const [discoveryWorkspace, setDiscoveryWorkspace] = useState<string | null>(null);
  const [discoverySources, setDiscoverySources] = useState<ExternalSkillSources | null>(null);
  const [showDiscoveredSkills, setShowDiscoveredSkills] = useState(false);
  const discoveryButtonRef = useRef<HTMLButtonElement>(null);
  const discoverySearchRef = useRef<HTMLInputElement>(null);
  const [discoveryQuery, setDiscoveryQuery] = useState("");
  const [packageUpdates, setPackageUpdates] = useState<Record<string, PackageUpdateState>>({});
  const packageUpdateGeneration = useRef(0);
  const packageUpdateRequests = useRef(new Map<string, number>());

  const discardPackageUpdates = () => {
    packageUpdateGeneration.current += 1;
    packageUpdateRequests.current.clear();
    setPackageUpdates({});
  };

  useEffect(() => {
    if (!isOpen) setPackageUpdates({});
    return () => {
      packageUpdateGeneration.current += 1;
      packageUpdateRequests.current.clear();
    };
  }, [isOpen]);

  const workspace = String(currentWorkspace || "").trim();
  const [workspaceIdentity] = normalizeExternalSkillSelections([{ entryPath: workspace, workspaceScope: workspace, mode: "manual" }]);
  const relevantExternal = externalSkillSelections.filter((entry) =>
    entry.workspaceScope === null || entry.workspaceScope === workspaceIdentity?.workspaceScope);
  const knownLinks = registeredPathList?.workspace === workspace ? registeredPathList.entries : undefined;
  const customEnabled = isExternalSkillSourceEnabled(externalSkillSources, "custom");
  const shouldScan = showDiscoveredSkills || (customEnabled && Boolean(knownLinks?.length));

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    closeRef.current?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && showDiscoveredSkills) discoverySearchRef.current?.focus();
    else setDiscoveryQuery("");
  }, [isOpen, showDiscoveredSkills]);

  useEffect(() => {
    if (!isOpen || !isAddingSkill || showDiscoveredSkills) return;
    if (formType === "path") pathRef.current?.focus();
    else nameRef.current?.focus();
  }, [isOpen, isAddingSkill, showDiscoveredSkills, formType]);

  useEffect(() => {
    if (!isOpen || !shouldScan) return;
    let current = true;
    setDiscoveredSkills([]);
    setDiscoveryWorkspace(null);
    setDiscoverySources(null);
    setDiscoveryFailed(false);
    setIsDiscoveryLoading(true);
    const enabledSources: ExternalSkillSource[] = showDiscoveredSkills
      ? AGENT_SKILL_SOURCES.filter((source) => isExternalSkillSourceEnabled(externalSkillSources, source))
      : customEnabled ? ["custom"] : [];
    if (enabledSources.length === 0) {
      setDiscoveryWorkspace(workspace);
      setDiscoverySources(externalSkillSources);
      setIsDiscoveryLoading(false);
      return;
    }
    const apply = (entries: readonly DiscoveredPersonalAgentSkill[]) => {
      setDiscoveredSkills(entries.filter(entry => !isInternalSystemSkillPath(entry.entryPath) &&
        enabledSources.includes(entry.platformSource ?? "custom")).map(parseExternalSkill));
      setDiscoveryWorkspace(workspace);
      setDiscoverySources(externalSkillSources);
      setDiscoveryFailed(false);
      setIsDiscoveryLoading(false);
    };
    const unsubscribe = subscribeSkillDiscovery(event => {
      if (event.workspace !== workspace || event.sources !== externalSkillSources) return;
      current = false;
      if (event.entries) apply(event.entries);
      else setScanVersion(version => version + 1);
    });
    void discoverPersonalAgentSkills(workspace || undefined, enabledSources).then((entries) => {
      if (current) apply(entries);
    }).catch(() => {
      if (!current) return;
      setDiscoveryWorkspace(workspace);
      setDiscoverySources(externalSkillSources);
      setDiscoveryFailed(true);
      setIsDiscoveryLoading(false);
    });
    return () => { current = false; unsubscribe(); };
  }, [isOpen, shouldScan, showDiscoveredSkills, workspace, externalSkillSources, customEnabled, scanVersion]);

  useEffect(() => {
    setRegisteredPathList(undefined);
    if (!isOpen) return;
    let current = true;
    void listRegisteredLocalAgentSkillPaths(workspace || undefined)
      .then((entries) => {
        if (current && Array.isArray(entries)) setRegisteredPathList({ workspace, entries });
      })
      .catch(() => {});
    return () => { current = false; };
  }, [isOpen, workspace, scanVersion]);

  const sourceSettings = normalizeExternalSkillSources(externalSkillSources);
  const enabledAgentSources = AGENT_SKILL_SOURCES.filter((source) => sourceSettings[source]);
  const query = discoveryQuery.trim().toLowerCase();
  const discoveryGroups = enabledAgentSources.map((source) => ({
    source,
    skills: discoveredSkills.filter((skill) => skill.platformSource === source &&
      (!query || skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query))),
  })).filter((group) => group.skills.length > 0);

  const resetForm = () => {
    setFormType("instruction");
    setFormName("");
    setFormDesc("");
    setFormContent("");
    setFormAllowImplicit(true);
    setEditingId(null);
    setContentTab("edit");
    setFormPackagePath(null);
    setFormPackageStorage(undefined);
    setFormGithubSource(undefined);
    setFormEntryPoint(null);
    setFormEntryPoints([]);
    setFormPackageWorkspace(null);
    setPackagePreviews([]);
    setUploadError("");
    setOriginalPackagePath(null);
    setOriginalPackageWorkspace(null);
    setUploadStatus("idle");
    setGithubRepo("");
    setGithubBranch("");
    setLocalPath("");
    setLocalScope(workspace ? "workspace" : "personal");
    setPathError("");
  };

  const isFormEditing = editingId !== null;
  const packageReady = uploadStatus === "done" && (formPackageStorage || (formPackagePath && formPackageWorkspace));
  const existingPackage = !isFormEditing && formPackageStorage && skills.find(
    skill => skill.packageStorage?.packageId === formPackageStorage.packageId,
  );

  const handleSaveSkill = () => {
    if (formType === "path" || !formName.trim()) return;
    if (formType === "package" && !packageReady) return;
    if (formType !== "package" && !formContent.trim()) return;
    uploadGeneration.current += 1;
    const patch: Omit<Skill, "id" | "active" | "isBuiltIn"> = {
      name: formName,
      desc: formDesc,
      content: formContent,
      type: formType,
      allowImplicitInvocation: formAllowImplicit,
      toolParameters: undefined,
      githubSource: formType === "package" && formPackageStorage ? formGithubSource : undefined,
      ...(formType === "package"
        ? formPackageStorage ? {
            packageStorage: formPackageStorage,
            packagePath: undefined,
            workspaceScope: undefined,
            entryPoint: formEntryPoint ?? undefined,
            entryPoints: formEntryPoints,
          } : {
            packageStorage: undefined,
            packagePath: formPackagePath ?? undefined,
            entryPoint: formEntryPoint ?? undefined,
            entryPoints: formEntryPoints,
            workspaceScope: formPackageWorkspace,
          }
        : {
            packageStorage: undefined,
            packagePath: undefined,
            entryPoint: undefined,
            entryPoints: undefined,
            workspaceScope: undefined,
          }),
    };
    const previousIds = new Set(useAppStore.getState().skills.map((skill) => skill.id));
    if (isFormEditing) {
      updateSkill(editingId, patch);
    } else {
      addSkill(patch);
    }
    const savedSkills = useAppStore.getState().skills;
    const savedSkill = (formPackageStorage && savedSkills.find((skill) => skill.packageStorage?.packageId === formPackageStorage.packageId))
      || savedSkills.find((skill) => skill.id === editingId || !previousIds.has(skill.id));
    if (savedSkill) setSelectedId(`managed:${savedSkill.id}`);
    if (
      originalPackagePath &&
      (formType !== "package" || originalPackagePath !== formPackagePath)
    ) {
      cleanupProtocolPackage(originalPackagePath, originalPackageWorkspace);
    }
    if (
      formType !== "package" &&
      formPackagePath &&
      formPackagePath !== originalPackagePath
    ) {
      cleanupProtocolPackage(formPackagePath, formPackageWorkspace);
    }
    resetForm();
    setIsAddingSkill(false);
    if (savedSkill) requestAnimationFrame(() => detailHeadingRef.current?.focus());
  };

  const handleCancel = () => {
    uploadGeneration.current += 1;
    if (formPackagePath && formPackagePath !== originalPackagePath) {
      cleanupProtocolPackage(formPackagePath, formPackageWorkspace);
    }
    resetForm();
    setIsAddingSkill(false);
  };

  const cancelForm = () => {
    handleCancel();
    requestAnimationFrame(() => addRef.current?.focus());
  };

  const handleEditSkill = (skill: Skill) => {
    discardPackageUpdate(skill.id);
    const generation = ++uploadGeneration.current;
    setEditingId(skill.id);
    setFormType(skill.type === "package" ? "package" : "instruction");
    setFormName(skill.name);
    setFormDesc(skill.desc);
    setFormContent(skill.content);
    setFormAllowImplicit(skill.allowImplicitInvocation !== false);
    setFormPackagePath(skill.packagePath || null);
    setFormPackageStorage(skill.packageStorage);
    setFormGithubSource(skill.githubSource);
    setGithubRepo(skill.githubSource?.repository || "");
    setGithubBranch(skill.githubSource?.branch || "");
    setFormEntryPoint(skill.entryPoint || null);
    const entries = skill.entryPoints?.length ? skill.entryPoints : skill.entryPoint ? [skill.entryPoint] : [];
    setFormEntryPoints(entries);
    setFormPackageWorkspace(skill.workspaceScope || null);
    setPackagePreviews([]);
    if (skill.type === "package" && (skill.packageStorage || (skill.packagePath && skill.workspaceScope))) {
      void readPackagePreviews(skill, skill.workspaceScope || "").then((previews) => {
        if (generation === uploadGeneration.current) setPackagePreviews(previews);
      });
    }
    setUploadError("");
    setOriginalPackagePath(skill.packagePath || null);
    setOriginalPackageWorkspace(skill.workspaceScope || null);
    setUploadStatus(skill.packageStorage || skill.packagePath ? "done" : "idle");
    setContentTab("edit");
    setIsAddingSkill(true);
  };

  const handleInstallPackage = async (source: "zip" | "github") => {
    const generation = ++uploadGeneration.current;
    setUploadError("");
    setDownload({ bytes: 0, retrying: false });
    setUploadStatus(source);
    try {
      let result;
      if (source === "github") {
        result = await fetchAndInstallGithubSkillPackage(githubRepo.trim(), githubBranch.trim() || undefined, progress => {
          if (generation === uploadGeneration.current) setDownload(progress);
        });
      } else {
        const selected = await open({
          multiple: false,
          filters: [{ name: copy.zipArchives, extensions: ["zip"] }],
        });
        if (generation !== uploadGeneration.current) return;
        if (!selected) {
          setUploadStatus(formPackageStorage || formPackagePath ? "done" : "idle");
          return;
        }
        const zipPath = typeof selected === "string" ? selected : selected[0];
        result = await extractGlobalSkillPackage(zipPath);
      }
      if (generation !== uploadGeneration.current) return;
      verifiedGlobalSkillPackage(result);
      setUploadStatus("preview");
      const storage = { kind: "global" as const, packageId: result.packageId };
      const entries = [...new Set(result.entryPoints)];
      const previews = await readPackagePreviews({ name: result.name, entryPoints: entries, packageStorage: storage }, "");
      if (generation !== uploadGeneration.current) return;
      if (formPackagePath && formPackagePath !== originalPackagePath) {
        cleanupProtocolPackage(formPackagePath, formPackageWorkspace);
      }
      setFormPackagePath(null);
      setFormPackageWorkspace(null);
      setFormPackageStorage(storage);
      setFormGithubSource(source === "github" ? result.githubSource
        : formPackageStorage?.packageId === result.packageId ? formGithubSource : undefined);
      setFormEntryPoint(result.entryPoint);
      setFormEntryPoints(entries);
      setPackagePreviews(previews);
      setFormName(current => current.trim() ? current : result.name);
      setUploadStatus("done");
    } catch (error) {
      if (generation !== uploadGeneration.current) return;
      console.error("Package upload failed:", error);
      const message = error instanceof Error ? error.message : String(error);
      setUploadError(message === "GLOBAL_SKILL_PACKAGE_METADATA_INVALID" ? copy.importRetry
        : message.startsWith("Skill archive download interrupted after retry") ? copy.interrupted : message);
      setUploadStatus("error");
    }
  };

  const discardPackageUpdate = (id: string) => {
    packageUpdateRequests.current.set(id, (packageUpdateRequests.current.get(id) || 0) + 1);
    setPackageUpdates((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const handleCheckPackageUpdate = async (skill: Skill) => {
    const generation = packageUpdateGeneration.current;
    const request = (packageUpdateRequests.current.get(skill.id) || 0) + 1;
    packageUpdateRequests.current.set(skill.id, request);
    setPackageUpdates((current) => ({ ...current, [skill.id]: { phase: "checking", registration: skill } }));
    const currentRequest = () => generation === packageUpdateGeneration.current && packageUpdateRequests.current.get(skill.id) === request;
    try {
      const candidate = await checkGithubSkillUpdate(skill);
      if (!currentRequest()) return;
      const current = useAppStore.getState().skills.find((entry) => entry.id === skill.id);
      const status: PackageUpdateState = current !== skill ? { phase: "stale", registration: current }
        : candidate.meta.packageId === skill.packageStorage?.packageId ? { phase: "latest", registration: skill }
          : { phase: "available", registration: skill, candidate };
      setPackageUpdates((previous) => ({ ...previous, [skill.id]: status }));
    } catch (error) {
      if (!currentRequest()) return;
      console.error("GitHub Skill update check failed:", error);
      const sourceError = /SKILL_GITHUB_SOURCE_(?:REQUIRED|MISMATCH)/.test(error instanceof Error ? error.message : String(error));
      setPackageUpdates((previous) => ({ ...previous, [skill.id]: { phase: "error", registration: skill, sourceError } }));
    }
  };

  const handleApplyPackageUpdate = (skill: Skill, candidate: GithubSkillUpdateCandidate) => {
    try {
      const result = applyGithubSkillUpdate(candidate);
      const registration = useAppStore.getState().skills.find((entry) => entry.id === skill.id);
      setPackageUpdates((current) => ({ ...current, [skill.id]: {
        phase: result.status === "updated" ? "updated" : result.status === "unchanged" ? "latest" : result.status,
        registration,
      } }));
    } catch (error) {
      console.error("GitHub Skill update could not be applied:", error);
      setPackageUpdates((current) => ({ ...current, [skill.id]: { phase: "apply_error", registration: skill, candidate } }));
    }
  };

  const renderPackageUpdate = (skill: Skill) => {
    if (!skill.githubSource || skill.packageStorage?.kind !== "global") return null;
    const saved = packageUpdates[skill.id];
    const state: PackageUpdateState | undefined = saved && ["checking", "available", "apply_error"].includes(saved.phase) && saved.registration !== skill
      ? { phase: "stale" } : saved;
    const candidate = state?.phase === "available" || state?.phase === "apply_error" ? state.candidate : undefined;
    const message = state?.phase === "latest" ? copy.latestVersion : state?.phase === "updated" ? copy.updateApplied
      : state?.phase === "stale" ? copy.updateStale : state?.phase === "conflict" ? copy.updateConflict
        : state?.phase === "apply_error" ? copy.updateSaveFailed
          : state?.phase === "error" ? state.sourceError ? copy.updateSourceFailed : copy.updateFailed : "";
    return <div className="skills-package-update" data-testid={`skill-package-update-${skill.id}`}>
      <span className="skills-break">{skill.githubSource.repository} @ {skill.githubSource.branch}</span>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="knowledge-button" title={copy.updateCheckHint}
          aria-label={`${copy.checkUpdates}: ${skill.name}`} disabled={state?.phase === "checking"}
          onClick={() => void handleCheckPackageUpdate(skill)}>
          {state?.phase === "checking" ? copy.checkingUpdate : copy.checkUpdates}
        </button>
        {(state?.phase === "checking" || candidate) && <button type="button" aria-label={`${copy.cancelUpdate}: ${skill.name}`} onClick={() => discardPackageUpdate(skill.id)} className="rounded-md border px-2.5 py-1.5 text-[11px]"
          style={{ borderColor: "var(--surface-border)", color: "var(--surface-text-muted)" }}>{copy.cancelUpdate}</button>}
      </div>
      {candidate && <div className="skills-update-candidate rounded-md border p-3" style={{ borderColor: "var(--surface-border)", background: "var(--surface-0)", color: "var(--surface-text)" }}>
        <p className="text-[11px] font-semibold">{copy.updateCandidate}</p>
        <p className="mt-1 break-all font-mono text-[11px]">{skill.packageStorage.packageId.slice(0, 12)} → {candidate.meta.packageId.slice(0, 12)}</p>
        <p className="mt-1 text-[11px]">{copy.containsSkills(skill.entryPoints?.length || 1)} → {copy.containsSkills(candidate.meta.entryPoints.length)}</p>
        <p className="mt-2 text-[10px] leading-relaxed" style={{ color: "var(--surface-text-muted)" }}>{copy.updateNextRun}</p>
        <button type="button" aria-label={`${copy.applyUpdate}: ${skill.name}`} onClick={() => handleApplyPackageUpdate(skill, candidate)} className="mt-2 rounded-md px-3 py-1.5 text-[11px] font-bold theme-bg theme-bg-hover">{copy.applyUpdate}</button>
      </div>}
      {message && <p role="status" className="text-[11px] leading-relaxed" style={{ color: "var(--surface-text-muted)" }}>{message}</p>}
    </div>;
  };

  const handleClose = () => {
    if (pathBusy) return;
    discardPackageUpdates();
    setShowDiscoveredSkills(false);
    setSelectedId("");
    setConfirmRemoveId("");
    setAddedLocalSkill(undefined);
    handleCancel();
    onClose();
  };

  const closeDiscovery = () => {
    setShowDiscoveredSkills(false);
    discoveryButtonRef.current?.focus();
  };

  const browseLocalPath = async () => {
    const generation = uploadGeneration.current;
    setPathError("");
    try {
      const selected = await open({ directory: true, multiple: false });
      if (generation === uploadGeneration.current && typeof selected === "string") setLocalPath(selected);
    } catch {
      if (generation === uploadGeneration.current) setPathError(copy.pathInvalid);
    }
  };

  const isCurrentDialogScope = () => dialogRef.current?.open
    && String(useAppStore.getState().currentWorkspace || "").trim() === workspace;

  const addLocalSkill = async () => {
    if (!localPath.trim() || pathBusy) return;
    setPathError("");
    setPathBusy(true);
    try {
      const entry = await registerLocalAgentSkill(localPath.trim(), workspace || undefined, workspace ? localScope : "personal");
      const [selection] = normalizeExternalSkillSelections([{
        entryPath: entry.entryPath,
        workspaceScope: entry.scope === "workspace" ? workspace : null,
        mode: "manual",
      }]);
      if (!selection) throw new Error("Invalid Skill path");
      const saved = useAppStore.getState().externalSkillSelections;
      if (!saved.some((item) => item.entryPath === selection.entryPath && item.workspaceScope === selection.workspaceScope)) {
        setExternalSkillSelection(selection);
      }
      if (!isCurrentDialogScope()) return;
      setAddedLocalSkill({ workspace, skill: parseExternalSkill(entry) });
      setSelectedId(`external:${selection.entryPath}`);
      setScanVersion((version) => version + 1);
      setIsAddingSkill(false);
      resetForm();
      requestAnimationFrame(() => detailHeadingRef.current?.focus());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isCurrentDialogScope()) setPathError(message.includes("SKILL_PATH_PROJECT_ONLY") ? copy.pathProjectOnly : copy.pathInvalid);
    } finally {
      setPathBusy(false);
    }
  };

  const removeLocalSkill = async (skill: DiscoveredPersonalAgentSkill) => {
    setPathError("");
    setPathBusy(true);
    try {
      await unregisterLocalAgentSkill(skill.entryPath, workspace || undefined, skill.scope === "workspace" ? "workspace" : "personal");
      const [identity] = normalizeExternalSkillSelections([{
        entryPath: skill.entryPath, workspaceScope: skill.scope === "workspace" ? workspace : null, mode: "disabled",
      }]);
      if (identity) useAppStore.setState((state) => ({
        externalSkillSelections: state.externalSkillSelections.filter((entry) =>
          entry.entryPath !== identity.entryPath || entry.workspaceScope !== identity.workspaceScope),
      }));
      if (!isCurrentDialogScope()) return;
      setAddedLocalSkill((added) => added?.skill.entryPath === skill.entryPath ? undefined : added);
      setRegisteredPathList(undefined);
      setDiscoveredSkills((items) => items.filter((item) => item.entryPath !== skill.entryPath));
      setSelectedId("");
      setConfirmRemoveId("");
      setScanVersion((version) => version + 1);
    } catch {
      if (isCurrentDialogScope()) setPathError(copy.removeFailed);
    } finally {
      setPathBusy(false);
    }
  };

  const portablePath = (entry: DiscoveredPersonalAgentSkill) => entry.entryPath.replace(/\\/g, "/");
  const linkByPath = new Map(knownLinks?.map((entry) => [portablePath(entry), entry]));
  const detailExternal = new Map<string, ParsedExternalSkill>();
  if (discoveryWorkspace === workspace && discoverySources === externalSkillSources) {
    for (const skill of discoveredSkills) {
      const path = portablePath(skill);
      detailExternal.set(path, skill);
      if (skill.registeredPath && !linkByPath.has(path)) linkByPath.set(path, skill);
    }
  }
  if (addedLocalSkill?.workspace === workspace && !knownLinks) {
    const skill = addedLocalSkill.skill;
    const path = portablePath(skill);
    if (!linkByPath.has(path)) linkByPath.set(path, skill);
    if (!detailExternal.has(path) && customEnabled) detailExternal.set(path, skill);
  }

  const linkedSkills = Array.from(linkByPath.keys(), (entryPath) => {
    const skill = detailExternal.get(entryPath);
    const link = linkByPath.get(entryPath);
    return {
      entryPath,
      skill,
      link,
      mode: resolveExternalSkillMode(skill?.scope === "workspace" ? relevantExternal.filter((entry) => entry.workspaceScope !== null)
        : relevantExternal, entryPath, workspace),
      name: skill?.name || entryPath.split("/").slice(-2, -1)[0] || entryPath,
    };
  });
  const selectedManaged = skills.find((skill) => `managed:${skill.id}` === selectedId)
    || (!linkedSkills.some((row) => `external:${row.entryPath}` === selectedId) && skills[0]);
  const selectedExternal = !selectedManaged && (linkedSkills.find((row) => `external:${row.entryPath}` === selectedId) || linkedSkills[0]);
  const currentId = selectedManaged ? `managed:${selectedManaged.id}` : selectedExternal ? `external:${selectedExternal.entryPath}` : "";
  const chooseManaged = (id: string) => {
    if (isAddingSkill) handleCancel();
    setSelectedId(id);
    setConfirmRemoveId("");
    setPathError("");
  };

  const modeLabel = (mode?: ExternalSkillMode) => mode === "disabled" ? copy.externalDisabled
    : mode === "auto" ? copy.externalAuto : mode === "manual" ? copy.manualOnly : copy.externalDisabled;
  const busy = pathBusy;
  const title = t.skills;
  const formCanSave = Boolean(formName.trim() && (formType === "package"
    ? packageReady
    : formContent.trim()));

  if (!isOpen) return null;

  return (
    <dialog ref={dialogRef} className="knowledge-dialog skills-dialog" aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (busy) return;
        if (showDiscoveredSkills) closeDiscovery();
        else if (isAddingSkill) cancelForm();
        else if (confirmRemoveId) setConfirmRemoveId("");
        else handleClose();
      }}>
      <div className="knowledge-shell">
        <header className="knowledge-topbar">
          <h2 id={titleId}><IconBook className="h-4 w-4" aria-hidden="true" />{title}</h2>
          <nav aria-label={copy.navigation} className="knowledge-sections">
            <button type="button" aria-pressed={!showDiscoveredSkills} disabled={busy} onClick={() => setShowDiscoveredSkills(false)}>
              <IconBook className="h-3.5 w-3.5" aria-hidden="true" />{copy.installed}
            </button>
            <button ref={discoveryButtonRef} type="button" aria-pressed={showDiscoveredSkills} disabled={busy} onClick={() => setShowDiscoveredSkills(true)}>
              <IconSearch className="h-3.5 w-3.5" aria-hidden="true" />{copy.discovered}
            </button>
          </nav>
          <button ref={closeRef} type="button" className="knowledge-button knowledge-icon-button knowledge-close"
            onClick={handleClose} disabled={busy} aria-label={copy.close} title={copy.close}>
            <IconClose className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="knowledge-body" role={showDiscoveredSkills ? "region" : undefined}
          aria-labelledby={showDiscoveredSkills ? discoveryTitleId : undefined}>
          <aside className="knowledge-rail" aria-label={showDiscoveredSkills ? copy.sourceTitle : copy.installed}>
            {showDiscoveredSkills ? (
              <div className="skills-source-settings">
                <h3 className="knowledge-section-label">{copy.sourceTitle}</h3>
                {AGENT_SKILL_SOURCES.map((source) => (
                  <div key={source}>
                    <label htmlFor={`${titleId}-${source}`}>{AGENT_SKILL_SOURCE_NAMES[source]}</label>
                    <ToggleSwitch id={`${titleId}-${source}`} checked={sourceSettings[source]}
                      onCheckedChange={(checked) => setExternalSkillSource(source, checked)} aria-label={AGENT_SKILL_SOURCE_NAMES[source]} />
                  </div>
                ))}
                <p className="knowledge-muted">{copy.sourceHint}</p>
                <p className="knowledge-muted">{copy.externalScopeHint}</p>
              </div>
            ) : <>
              <button ref={addRef} type="button" className="knowledge-button knowledge-new" disabled={busy || isAddingSkill} onClick={() => {
                resetForm();
                setConfirmRemoveId("");
                setIsAddingSkill(true);
              }}>
                <IconPlus className="h-4 w-4" aria-hidden="true" />{copy.addSkill}
              </button>
              <ul className="knowledge-rail-list">
                {skills.map((skill) => {
                  const id = `managed:${skill.id}`;
                  const Icon = skill.isBuiltIn ? IconShield : skill.type === "package" ? IconPackage : IconFileText;
                  return <li key={id}>
                    <button type="button" className="knowledge-rail-item" title={skill.name}
                      disabled={busy} aria-current={!isAddingSkill && currentId === id ? "true" : undefined} onClick={() => chooseManaged(id)}>
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span><strong>{skill.name}</strong>
                        {!skill.active ? <small>{copy.off}</small> : skill.packageEntryModes ? <small>{copy.entrySettings}</small>
                          : skill.allowImplicitInvocation === false && <small>{copy.manualOnly}</small>}
                      </span>
                    </button>
                  </li>;
                })}
                {linkedSkills.map(({ entryPath, mode, name }) => {
                  const id = `external:${entryPath}`;
                  return <li key={id}>
                    <button type="button" className="knowledge-rail-item" title={entryPath} disabled={busy}
                      aria-current={!isAddingSkill && currentId === id ? "true" : undefined} onClick={() => chooseManaged(id)}>
                      <IconFolder className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span><strong>{name}</strong><small>{modeLabel(mode)}</small></span>
                    </button>
                  </li>;
                })}
              </ul>
              <p className="knowledge-rail-hint">{copy.mentionHint}</p>
            </>}
          </aside>

          {showDiscoveredSkills ? (
            <section className="knowledge-main">
              <div className="knowledge-main-heading skills-discovery-heading">
                <h3 id={discoveryTitleId}>{copy.discovered}</h3>
                <button type="button" className="knowledge-button" disabled={isDiscoveryLoading || !enabledAgentSources.length}
                  onClick={() => setScanVersion((version) => version + 1)}>
                  <IconRefresh className="h-3.5 w-3.5" aria-hidden="true" />{copy.refresh}
                </button>
                <p>{copy.externalHint}</p>
                <label className="skills-discovery-search">
                  <IconSearch className="h-4 w-4" aria-hidden="true" />
                  <input ref={discoverySearchRef} type="search" aria-label={copy.searchDiscovered} placeholder={copy.searchDiscovered}
                    value={discoveryQuery} onChange={event => setDiscoveryQuery(event.target.value)} />
                </label>
              </div>
              {!enabledAgentSources.length ? <p role="status" className="knowledge-empty">{copy.sourcesDisabled}</p>
                : isDiscoveryLoading || discoveryWorkspace !== workspace || discoverySources !== externalSkillSources ? <p role="status" className="knowledge-empty">{copy.discoveryLoading}</p>
                : discoveryFailed ? <p role="status" className="knowledge-empty">{copy.discoveryFailed}</p>
                : discoveryGroups.length === 0 ? <p role="status" className="knowledge-empty">{query ? copy.noResults : copy.discoveryEmpty}</p>
                : <div className="skills-discovery-groups">
                  {discoveryGroups.map((group) => (
                    <section key={group.source} aria-labelledby={`discovered-source-${group.source}`}>
                      <h4 className="knowledge-section-label" id={`discovered-source-${group.source}`}>{AGENT_SKILL_SOURCE_NAMES[group.source]} <span className="knowledge-badge">{group.skills.length}</span></h4>
                      <ul>{group.skills.map((skill) => <li key={skill.entryPath}>
                        <ExternalSkillCard skill={skill} workspace={workspace} selections={externalSkillSelections} setSelection={(selection) => {
                          const state = useAppStore.getState();
                          if (String(state.currentWorkspace || "").trim() !== discoveryWorkspace || state.externalSkillSources !== discoverySources ||
                            !isExternalSkillSourceEnabled(state.externalSkillSources, skill.platformSource)) return;
                          setExternalSkillSelection(selection);
                        }} copy={copy} />
                      </li>)}</ul>
                    </section>
                  ))}
                </div>}
            </section>
          ) : <section className="knowledge-main">
            {isAddingSkill ? <>
              <div className="knowledge-main-heading skills-form-heading">
                <h3>{formType === "path" ? copy.addLocalPath : isFormEditing ? copy.editSkill : copy.createSkill}</h3>
                <div className="knowledge-sections skills-form-sources" role="group" aria-label={copy.skillType}>
                  <button type="button" disabled={busy} aria-pressed={formType === "instruction"} onClick={() => setFormType("instruction")}>
                    <IconFileText className="h-3.5 w-3.5" aria-hidden="true" />{copy.prompt}
                  </button>
                  <button type="button" disabled={busy} aria-pressed={formType === "package"} onClick={() => setFormType("package")}>
                    <IconPackage className="h-3.5 w-3.5" aria-hidden="true" />{copy.package}
                  </button>
                  {!isFormEditing && <button type="button" disabled={busy} aria-pressed={formType === "path"} onClick={() => setFormType("path")}>
                    <IconFolder className="h-3.5 w-3.5" aria-hidden="true" />{copy.localPath}
                  </button>}
                </div>
              </div>
              {formType === "path" ? <form className="skills-form" onSubmit={(event) => { event.preventDefault(); void addLocalSkill(); }}>
                <div className="skills-field">
                  <label htmlFor={`${titleId}-path`}>{copy.localPathField}</label>
                  <div className="skills-path-picker">
                    <input id={`${titleId}-path`} ref={pathRef} type="text" data-testid="skills-local-path" autoComplete="off" spellCheck={false} disabled={busy}
                      value={localPath} placeholder={copy.localPathPlaceholder}
                      onChange={(event) => { setLocalPath(event.target.value); setPathError(""); }} />
                    <button type="button" className="knowledge-button" disabled={busy} onClick={() => void browseLocalPath()}>
                      <IconFolder className="h-4 w-4" aria-hidden="true" />{copy.browseFolder}
                    </button>
                  </div>
                </div>
                {workspace && <label className="skills-field">
                  <span>{copy.externalScope}</span>
                  <SkillSelect value={localScope} disabled={busy} onChange={(event) => {
                    setLocalScope(event.target.value === "workspace" ? "workspace" : "personal");
                    setPathError("");
                  }}>
                    <option value="workspace">{copy.externalProject}</option>
                    <option value="personal">{copy.externalGlobal}</option>
                  </SkillSelect>
                </label>}
                <p className="knowledge-muted">{copy.pathHint}</p>
                {pathError && <p className="knowledge-error" role="alert">{pathError}</p>}
                <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" disabled={busy} onClick={cancelForm}>{copy.cancel}</button>
                  <button type="submit" className="knowledge-button knowledge-primary" data-testid="skills-local-register"
                    disabled={busy || !localPath.trim()}>{copy.linkPath}</button>
                </div>
              </form> : <form className="skills-form" onSubmit={(event) => { event.preventDefault(); handleSaveSkill(); }}>
                <div className={formType === "package" ? "skills-package-fields" : "skills-form"}>
                  <label className="skills-field">
                    <span>{copy.skillName}</span>
                    <input ref={nameRef} type="text" value={formName} onChange={(event) => setFormName(event.target.value)} />
                  </label>
                  <label className="skills-field">
                    <span>{copy.description}</span>
                    <input type="text" value={formDesc} onChange={(event) => setFormDesc(event.target.value)} />
                  </label>
                </div>
                {formType === "package" && <div className="skills-package-import">
                  <div className="knowledge-inline">
                    <h4 className="knowledge-section-label">{copy.uploadProtocolPackage}</h4>
                    <button type="button" className="knowledge-button" onClick={() => void handleInstallPackage("zip")} disabled={importing}>
                      <IconPackage className="h-3.5 w-3.5" aria-hidden="true" />
                      {copy.uploadZip}
                    </button>
                    {uploadStatus === "done" && (formPackageStorage || formPackagePath) && (
                      <span className="knowledge-muted skills-break">{formPackageStorage ? copy.globalScope : formPackagePath}</span>
                    )}
                  </div>
                  <div className="skills-github-inputs">
                    <input disabled={importing} aria-label={copy.githubRepo} placeholder="owner/repo"
                      value={githubRepo} onChange={(event) => setGithubRepo(event.target.value)} />
                    <input disabled={importing} aria-label={copy.githubBranch} placeholder={copy.githubBranch}
                      value={githubBranch} onChange={(event) => setGithubBranch(event.target.value)} />
                    <button type="button" className="knowledge-button" onClick={() => void handleInstallPackage("github")}
                      disabled={importing || !githubRepo.trim()}>{copy.github}</button>
                  </div>
                  {importing && <p role="status" className="knowledge-muted">
                    {uploadStatus === "github" ? (download.retrying ? copy.retrying : copy.downloading)
                      : uploadStatus === "zip" ? copy.extracting : copy.preparing}
                    {uploadStatus === "github" && download.bytes > 0 && " " + Math.floor(download.bytes / 1048576) + " MiB"}
                  </p>}
                  {uploadStatus === "error" && <p className="knowledge-error" role="alert">{copy.uploadFailed} · {uploadError}</p>}
                  {packageReady && formEntryPoints.length > 0 && <div className="skills-detail-card">
                    <div className="knowledge-inline">
                      <h4 className="knowledge-section-label">{copy.foundSkills(formEntryPoints.length)}</h4>
                      {!isFormEditing && <p className="knowledge-muted">{existingPackage ? copy.alreadyAdded(existingPackage.name) : copy.readyToSave}</p>}
                    </div>
                    <ul className="skills-package-contents">
                      {packagePreviews.map(preview => (
                        <li key={preview.entryPoint}>
                          {preview.description ? <details>
                            <summary>
                              <strong>{preview.name}</strong>
                              <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                            </summary>
                            <p className="knowledge-muted">{preview.description}</p>
                            {!preview.authorAllowsAuto && <p className="knowledge-muted">{copy.packageManualRule}</p>}
                          </details> : <strong>{preview.name}</strong>}
                        </li>
                      ))}
                    </ul>
                    {packagePreviews.some(preview => preview.unavailable || preview.warning) && <p role="alert" className="knowledge-muted">{copy.previewUnavailable}</p>}
                  </div>}
                </div>}

                {formType === "instruction" && <div className="skills-field">
                  <div className="skills-field-heading">
                    <label htmlFor={`${titleId}-content`}>{copy.systemPromptContent}</label>
                    <div className="knowledge-sections">
                      <button type="button" aria-pressed={contentTab === "edit"} onClick={() => setContentTab("edit")}>{copy.edit}</button>
                      <button type="button" aria-pressed={contentTab === "preview"} onClick={() => setContentTab("preview")}>{copy.preview}</button>
                    </div>
                  </div>
                  {contentTab === "edit" ? (
                    <textarea id={`${titleId}-content`} rows={6} value={formContent} onChange={(event) => setFormContent(event.target.value)}
                      placeholder={copy.contentPlaceholderInstruction} />
                  ) : (
                    <div className="skills-markdown">
                      {formContent.trim() ? <MarkdownRenderer content={formContent} /> : <p className="knowledge-muted">{copy.nothingToPreview}</p>}
                    </div>
                  )}
                </div>}
                <div className="skills-form-setting">
                  <ToggleSwitch checked={formAllowImplicit} onCheckedChange={setFormAllowImplicit} aria-label={copy.modelDiscoverable}
                    aria-describedby={`${titleId}-matching`} />
                  <div>
                    <span className="knowledge-section-label">{copy.modelDiscoverable}</span>
                    <p id={`${titleId}-matching`} className="knowledge-muted">{formType === "package" ? copy.packageDefaultHint : copy.modelDiscoverableDesc}</p>
                  </div>
                </div>
                <div className="knowledge-form-actions">
                  <button type="button" className="knowledge-button" onClick={cancelForm}>{copy.cancel}</button>
                  <button type="submit" className="knowledge-button knowledge-primary" disabled={!formCanSave}>
                    {isFormEditing ? copy.updateSkill : copy.saveSkill}
                  </button>
                </div>
              </form>}
            </> : selectedManaged ? <>
              <div className="knowledge-main-heading">
                <div>
                  <h3 ref={detailHeadingRef} tabIndex={-1}>{selectedManaged.name}</h3>
                  <p>{selectedManaged.isBuiltIn ? copy.builtIn : selectedManaged.type === "package" ? copy.package : copy.prompt}
                    {selectedManaged.type === "package" && ` · ${copy.containsSkills(selectedManaged.entryPoints?.length || 1)}`}
                  </p>
                </div>
                <div className="knowledge-inline skills-detail-actions">
                  <ToggleSwitch checked={selectedManaged.active} onCheckedChange={() => toggleSkill(selectedManaged.id)}
                    aria-label={`${selectedManaged.name}: ${copy.enabled}`} />
                  <button type="button" className="knowledge-button knowledge-icon-button" aria-label={`${copy.editSkill}: ${selectedManaged.name}`}
                    title={copy.editSkill} onClick={() => handleEditSkill(selectedManaged)}>
                    <IconEdit className="h-4 w-4" aria-hidden="true" />
                  </button>
                  {!selectedManaged.isBuiltIn && <button type="button" className="knowledge-button knowledge-icon-button knowledge-danger"
                    aria-label={`${copy.deleteSkill}: ${selectedManaged.name}`} title={copy.deleteSkill}
                    onClick={() => setConfirmRemoveId(currentId)}>
                    <IconTrash className="h-4 w-4" aria-hidden="true" />
                  </button>}
                </div>
              </div>
              {confirmRemoveId === currentId && <div className="skills-detail-card">
                <p>{copy.deleteConfirm(selectedManaged.name)}</p>
                <div className="knowledge-form-actions mt-2">
                  <button type="button" className="knowledge-button" onClick={() => setConfirmRemoveId("")}>{copy.cancel}</button>
                  <button type="button" className="knowledge-button knowledge-danger" onClick={() => {
                    discardPackageUpdate(selectedManaged.id);
                    deleteSkill(selectedManaged.id);
                    setConfirmRemoveId("");
                  }}>{copy.deleteSkill}</button>
                </div>
              </div>}
              {selectedManaged.desc && <p className="skills-description">{selectedManaged.desc}</p>}
              {selectedManaged.type === "package" ? <>
                <div className="skills-package-info knowledge-muted">
                  <span title={copy.installedAt + " " + (selectedManaged.packageStorage
                    ? `${copy.globalLocation} · ${selectedManaged.packageStorage.packageId}` : selectedManaged.packagePath || "")}>
                    {selectedManaged.packageStorage ? copy.globalScope
                      : selectedManaged.workspaceScope ? `${copy.projectScope} ${selectedManaged.workspaceScope}` : copy.unknownScope}
                  </span>
                  {renderPackageUpdate(selectedManaged)}
                </div>
                <PackageSkillList key={JSON.stringify([selectedManaged.id, selectedManaged.packageStorage?.packageId, selectedManaged.packagePath, workspace])}
                  skill={selectedManaged} workspace={workspace} copy={copy} updateSkill={updateSkill} />
              </> : selectedManaged.content && <div className="skills-markdown">
                <MarkdownRenderer content={selectedManaged.content} />
              </div>}
            </> : selectedExternal ? <>
              <div className="knowledge-main-heading">
                <div>
                  <h3 ref={detailHeadingRef} tabIndex={-1}>{selectedExternal.name}</h3>
                  <p>{copy.localPath}</p>
                </div>
                {selectedExternal.link && confirmRemoveId !== currentId && <button type="button" className="knowledge-button" disabled={busy}
                  onClick={() => setConfirmRemoveId(currentId)}>
                  <IconTrash className="h-3.5 w-3.5" aria-hidden="true" />{copy.removePath}
                </button>}
              </div>
              {confirmRemoveId === currentId && <div className="skills-detail-card">
                <p>{copy.removePathConfirm}</p>
                <div className="knowledge-form-actions mt-2">
                  <button type="button" className="knowledge-button" disabled={busy} onClick={() => setConfirmRemoveId("")}>{copy.cancel}</button>
                  <button type="button" className="knowledge-button knowledge-danger" disabled={busy}
                    onClick={() => { if (selectedExternal.link) void removeLocalSkill(selectedExternal.link); }}>{copy.confirmRemovePath}</button>
                </div>
              </div>}
              {pathError && <p className="knowledge-error" role="alert">{pathError}</p>}
              {selectedExternal.skill ? <ExternalSkillCard key={selectedExternal.entryPath}
                skill={selectedExternal.skill} workspace={workspace} selections={externalSkillSelections}
                setSelection={setExternalSkillSelection} copy={copy} showName={false} />
                : <div className="skills-detail-card">
                  <p className="skills-break">{selectedExternal.entryPath}</p>
                  {selectedExternal.link && !customEnabled ? <>
                    <p className="knowledge-muted" role="status">{copy.localPathsPaused}</p>
                    <button type="button" className="knowledge-button mt-2" disabled={busy || Boolean(confirmRemoveId)}
                      onClick={() => setExternalSkillSource("custom", true)}>{copy.enableLocalPaths}</button>
                  </> : <p className="knowledge-muted" role="status">{isDiscoveryLoading ? copy.discoveryLoading : copy.pathUnavailable}</p>}
                </div>}
            </> : <div className="knowledge-empty">
              <span className="knowledge-glyph"><IconBook className="h-5 w-5" aria-hidden="true" /></span>
              <h3>{copy.emptySkills}</h3>
            </div>}
          </section>}
        </div>
      </div>
    </dialog>
  );
}
