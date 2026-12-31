import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { applyUnityCliUpdate, checkUnityCliUpdate, scanWorkspaceUnityCli, type UnityCliUpdateStatus } from "../lib/unityCli";
import { scanWorkspaceUnityOfficialMcp } from "../lib/unityOfficialMcp";
import type { Skill } from "../lib/appTypes";
import { fetchVerifiedGithubSkillPackage } from "../lib/githubSkillUpdates";
import ToggleSwitch from "./ToggleSwitch";

export const unityIntegrationTitle = { zh: "Unity 集成", en: "Unity integration" };

const officialSkills = { repository: "Unity-Technologies/skills", branch: "main" };

function isOfficialPackage(skill: Skill) {
  return skill.type === "package" && skill.packageStorage?.kind === "global" &&
    skill.githubSource?.repository?.toLowerCase() === officialSkills.repository.toLowerCase();
}

const messages = {
  zh: {
    cliDetail: "MAIN 主要通过 Unity CLI 操作工程。可单独检查本机版本和更新。",
    check: "检查 CLI 更新", checking: "正在检查 Unity CLI 更新…",
    update: "更新 Unity CLI", updating: "正在更新 Unity CLI…",
    available: (current: string, latest: string) => `Unity CLI ${current} 可更新至 ${latest}。`,
    latest: (version: string) => `Unity CLI ${version} 暂无可用的稳定版更新。`,
    unchecked: (version: string) => `当前 Unity CLI 版本为 ${version}。暂时无法查询最新版本。`,
    updated: (version: string) => `Unity CLI 已更新至 ${version}。`,
    checkFailed: (error: string) => `无法检查 Unity CLI 更新（${error}）。`,
    updateFailed: (error: string) => `Unity CLI 更新失败（${error}）。`,
    updateStale: "CLI 或可用版本已变化，请重新检查更新。",
    managedUpdate: "此安装由包管理器维护。请使用以下命令更新。",
    project: "Unity 工程", projectHint: "选择仅用于本次检查。MCP 开关对所有工程生效。", selectProject: "选择已添加的工作区",
    noWorkspaces: "在左侧添加 Unity 6 工程目录后，即可在这里选择。",
    editor: "Editor 与 Pipeline", editorDetail: "通过 CLI 连接已打开此工程的 Editor，检查 com.unity.pipeline 服务并列出可用命令。",
    checkEditor: "检查 Editor 连接", inspecting: "正在检查 Editor 连接…",
    mcp: "Unity 官方 MCP", optional: "可选", scanMcp: "扫描 MCP 工具", scanning: "正在扫描 Unity 官方 MCP…",
    mcpDetail: "使用 unity mcp 连接同一工程的 Pipeline。需要 Unity CLI 1.0 正式版或更新版本，无需 Unity AI Assistant。关闭后仍可使用 CLI。",
    editorConnected: (count: number) => `Pipeline 已连接，发现 ${count} 条命令`,
    mcpConnected: (count: number) => `连接成功，发现 ${count} 个工具`,
    showCommands: "查看 CLI 命令", showTools: "查看 MCP 工具", search: "按名称或说明筛选", empty: "没有匹配项",
    projectMismatch: "所选工作区未识别为 Unity 6 工程。请选择 Unity 6 工程目录。",
    unavailable: "找不到所选工作区的 Editor。请在 Unity 中打开该项目后重新扫描。",
    starting: "所选项目的 Editor 正在启动或加载 Unity Pipeline。等待 Unity 完成导入和编译后重新扫描。",
    pipelineMissing: "所选项目缺少 Unity Pipeline 包。在终端运行以下命令，等待 Unity 完成导入和编译后重新扫描。",
    pipelineUnavailable: "无法连接所选项目的 Unity Pipeline 服务。请在 Project Settings → Pipeline → Editor 检查服务后重新扫描。",
    cliMissing: "找不到 Unity CLI。请确认 MAIN 能从登录 PATH 找到 unity 命令。",
    cliTooOld: (version: string) => `MAIN 找到的 Unity CLI 是 ${version}。官方 MCP 需要 1.0 正式版或更新版本。`,
    failed: (code: string) => `检查失败（${code}）。`,
    catalogFailed: (code: string) => `无法读取完整的 Editor 命令列表（${code}）。`,
    timeout: "连接超时，请确认 Editor 已完成启动和编译后重试。",
    skillsDetail: "安装后所有项目可用。模型可按任务匹配开发指南，也可在输入框用 $ 指定技能。",
    installSkills: "安装 Unity 官方 Skills", installingSkills: "正在下载并校验 Unity 官方 Skills…",
    installFailed: "安装失败，请重试。", sourceConflict: "相同内容的技能包已绑定其他来源，请在技能中心查看。",
    installed: "已安装",
    disabled: "已停用", manual: "仅手动", automatic: "允许按需匹配", bySkill: "已按技能单独设置", manage: "打开技能中心",
  },
  en: {
    cliDetail: "MAIN uses Unity CLI as its primary way to work with projects. Check the installed version and updates here.",
    check: "Check for CLI updates", checking: "Checking for Unity CLI updates…",
    update: "Update Unity CLI", updating: "Updating Unity CLI…",
    available: (current: string, latest: string) => `Unity CLI ${current} can be updated to ${latest}.`,
    latest: (version: string) => `Unity CLI ${version} has no stable update available.`,
    unchecked: (version: string) => `Unity CLI ${version} is installed. The latest version could not be checked.`,
    updated: (version: string) => `Unity CLI updated to ${version}.`,
    checkFailed: (error: string) => `Could not check for Unity CLI updates (${error}).`,
    updateFailed: (error: string) => `Unity CLI update failed (${error}).`,
    updateStale: "The installed or available CLI version changed. Check for updates again.",
    managedUpdate: "This installation is managed by a package manager. Use this command to update it.",
    project: "Unity project", projectHint: "The selection applies only to these checks. The MCP switch applies to all projects.", selectProject: "Choose a workspace",
    noWorkspaces: "Add a Unity 6 project folder in the sidebar to select it here.",
    editor: "Editor and Pipeline", editorDetail: "Use the CLI to check the running Editor and com.unity.pipeline service for this project and list available commands.",
    checkEditor: "Check Editor connection", inspecting: "Checking the Editor connection…",
    mcp: "Unity Official MCP", optional: "Optional", scanMcp: "Scan MCP tools", scanning: "Scanning Unity Official MCP…",
    mcpDetail: "Uses unity mcp in Unity CLI 1.0 stable or later to reach the same project's Pipeline. Unity AI Assistant is optional. The CLI also works with MCP off.",
    editorConnected: (count: number) => `Pipeline connected. Found ${count} command(s).`,
    mcpConnected: (count: number) => `Connected. Found ${count} tool(s).`,
    showCommands: "View CLI commands", showTools: "View MCP tools", search: "Filter by name or description", empty: "No matches",
    projectMismatch: "The selected workspace was not recognized as a Unity 6 project. Select a Unity 6 project folder.",
    unavailable: "Could not find the selected workspace's Editor. Open that project in Unity and scan again.",
    starting: "The Editor is starting or loading Unity Pipeline. Wait for the import and compilation to finish and scan again.",
    pipelineMissing: "The selected project needs the Unity Pipeline package. Run this command in a terminal and scan again after import and compilation.",
    pipelineUnavailable: "Could not reach Unity Pipeline. Check the service under Project Settings → Pipeline → Editor and scan again.",
    cliMissing: "Unity CLI was unavailable. Make sure MAIN can find the unity command on the login PATH.",
    cliTooOld: (version: string) => `MAIN found Unity CLI ${version}. Official MCP requires 1.0 stable or later.`,
    failed: (code: string) => `Check failed (${code}).`,
    catalogFailed: (code: string) => `Could not retrieve the complete list of Editor commands (${code}).`,
    timeout: "Connection timed out. Check that the Editor has finished starting and compiling, then retry.",
    skillsDetail: "Available across all projects. MAIN can match eligible guides to a task. Type $ to choose a Skill manually.",
    installSkills: "Install official Unity Skills", installingSkills: "Downloading and verifying official Unity Skills…",
    installFailed: "Installation failed. Please retry.", sourceConflict: "An identical package is linked to another source. Check it in Skills.",
    installed: "Installed",
    disabled: "Disabled", manual: "Manual only", automatic: "Eligible for matching", bySkill: "Custom Skill settings", manage: "Open Skills",
  },
};

type Language = keyof typeof messages;
type Copy = typeof messages[Language];
type Channel = "cli" | "mcp";
type ScanResult =
  | { phase: "testing" }
  | { phase: "success"; editorPid: number; editorVersion: string; entries: readonly { name: string; description?: string }[] }
  | { phase: "error"; error: string };

function describeScanError(copy: Copy, error: string) {
  const [code, detail] = error.split(": ", 2);
  const issue = code.replace(/^UNITY_(OFFICIAL_MCP|CLI)_/, "");
  switch (issue) {
    case "PROJECT_MISMATCH": return copy.projectMismatch;
    case "EDITOR_UNAVAILABLE": return copy.unavailable;
    case "EDITOR_STARTING": return copy.starting;
    case "PIPELINE_MISSING": return copy.pipelineMissing;
    case "PIPELINE_UNAVAILABLE": return copy.pipelineUnavailable;
    case "UNAVAILABLE": return code === "UNITY_CLI_UNAVAILABLE" ? copy.cliMissing : copy.failed(code);
    case "CLI_TOO_OLD": return copy.cliTooOld(detail);
    case "CATALOG_UNAVAILABLE":
    case "CATALOG_TOO_LARGE":
    case "CATALOG_INVALID": return copy.catalogFailed(code);
    case "TIMEOUT":
    case "UNITY_COMMAND_TIMEOUT":
    case "UNITY_OPERATION_TIMEOUT": return copy.timeout;
    default: return copy.failed(/^[A-Z0-9_]+$/.test(code) ? code : "UNITY_OPERATION_FAILED");
  }
}

function ScanReport({ copy, workspace, channel, result }: {
  copy: Copy; workspace: string; channel: Channel; result: ScanResult;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const cli = channel === "cli";
  const query = filter.trim().toLowerCase();
  const entries = open && result.phase === "success" ? result.entries.filter(item =>
    !query || item.name.toLowerCase().includes(query) || (typeof item.description === "string" && item.description.toLowerCase().includes(query))) : [];
  const missing = result.phase === "error" && /^UNITY_(CLI|OFFICIAL_MCP)_PIPELINE_MISSING\b/.test(result.error);
  return <div className="settings-block">
    <p role="status" data-testid={cli ? "unity-cli-scan-status" : "unity-official-mcp-scan-status"}
      className={`settings-status ${result.phase === "testing" ? "" : `is-${result.phase}`}`}>
      <span>
        {result.phase === "testing" ? cli ? copy.inspecting : copy.scanning
          : result.phase === "error" ? describeScanError(copy, result.error)
          : <>{cli ? copy.editorConnected(result.entries.length) : copy.mcpConnected(result.entries.length)}
            <span className="ml-2 font-mono text-[11px] text-[var(--settings-muted)]">Unity {result.editorVersion} · PID {result.editorPid}</span></>}
      </span>
    </p>
    {missing && <code data-testid="unity-pipeline-install-command" className="break-all text-xs text-[var(--surface-text)]">
      {`unity pipeline install --project-path '${workspace.replace(/'/g, /^[a-z]:|^\\\\/i.test(workspace) ? "''" : "'\\''")}'`}
    </code>}
    {result.phase === "success" && <details className="min-w-0 text-xs leading-relaxed text-[var(--settings-muted)]" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium text-[var(--settings-accent)]">{cli ? copy.showCommands : copy.showTools}</summary>
      <input type="search" className="settings-field my-2 w-full" value={filter} aria-label={copy.search}
        placeholder={copy.search} onChange={event => setFilter(event.target.value)} />
      <ul className="max-h-52 overflow-y-auto divide-y divide-[var(--surface-border-soft)]">
        {entries.map(item => <li className="break-words py-1.5" key={item.name}>
          <code className="break-all font-semibold text-[var(--surface-text-strong)]">{item.name}</code>
          {typeof item.description === "string" && item.description && <p>{item.description}</p>}
        </li>)}
        {!entries.length && <li>{copy.empty}</li>}
      </ul>
    </details>}
  </div>;
}

export default function UnityIntegrationSettings({ language, mcpEnabled, onMcpEnabledChange }: {
  language: Language; mcpEnabled: boolean; onMcpEnabledChange: (enabled: boolean) => void;
}) {
  const copy = messages[language];
  const workspaces = useAppStore(state => state.workspaces);
  const sidebarWorkspace = useAppStore(state => state.selectedWorkspace || state.currentWorkspace);
  const [selection, setSelection] = useState("");
  const workspace = workspaces.find(entry => entry.path === selection)?.path
    || workspaces.find(entry => entry.path === sidebarWorkspace)?.path
    || (workspaces.length === 1 ? workspaces[0].path : "");
  const skills = useAppStore(state => state.skills);
  const packages = skills.filter(isOfficialPackage);
  const [installingSkills, setInstallingSkills] = useState(false);
  const [installError, setInstallError] = useState("");
  const [cliStatus, setCliStatus] = useState<UnityCliUpdateStatus | null>(null);
  const [cliActivity, setCliActivity] = useState<"checking" | "updating" | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null);
  const [reports, setReports] = useState<Partial<Record<Channel, ScanResult>>>({});
  const pending = useRef<{ channel: Channel; controller: AbortController } | null>(null);
  const busy = reports.cli?.phase === "testing" || reports.mcp?.phase === "testing";
  const canUpdate = cliStatus?.updateAvailable && cliStatus.latestVersion && !cliStatus.packageManagerCommand;

  useEffect(() => {
    setReports({});
    return () => {
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [workspace]);

  useEffect(() => {
    if (mcpEnabled) return;
    if (pending.current?.channel === "mcp") {
      pending.current.controller.abort();
      pending.current = null;
    }
    setReports(previous => ({ cli: previous.cli }));
  }, [mcpEnabled]);

  async function installSkills() {
    if (installingSkills || useAppStore.getState().skills.some(isOfficialPackage)) return;
    setInstallingSkills(true);
    setInstallError("");
    try {
      const meta = await fetchVerifiedGithubSkillPackage(officialSkills);
      const state = useAppStore.getState();
      if (state.skills.some(isOfficialPackage)) return;
      state.addSkill({
        name: "Unity Skills", type: "package", desc: "", content: "",
        packageStorage: { kind: "global", packageId: meta.packageId },
        githubSource: meta.githubSource, entryPoint: meta.entryPoint, entryPoints: meta.entryPoints,
        allowImplicitInvocation: true,
      });
      // Identical ZIP imports keep their name and policy. An already-bound
      // third-party update source must never be replaced silently.
      if (!useAppStore.getState().skills.some(isOfficialPackage)) setInstallError(copy.sourceConflict);
    } catch (error) {
      setInstallError(copy.installFailed + " " + (error instanceof Error ? error.message : String(error)).slice(0, 320));
    } finally {
      setInstallingSkills(false);
    }
  }

  async function scan(channel: Channel) {
    if (pending.current || !workspace || cliActivity || (channel === "mcp" && !mcpEnabled)) return;
    const controller = new AbortController();
    pending.current = { channel, controller };
    setReports(previous => ({ ...previous, [channel]: { phase: "testing" } }));
    try {
      let result: ScanResult;
      if (channel === "cli") {
        const { editorPid, editorVersion, commands } = await scanWorkspaceUnityCli(workspace, controller.signal);
        result = { phase: "success", editorPid, editorVersion, entries: commands };
      } else {
        const { binding, tools } = await scanWorkspaceUnityOfficialMcp(workspace, controller.signal);
        result = { phase: "success", editorPid: binding.editorPid, editorVersion: binding.editorVersion, entries: tools };
      }
      if (controller.signal.aborted) return;
      setReports(previous => {
        const other = previous[channel === "cli" ? "mcp" : "cli"];
        const restarted = other?.phase === "success" && (other.editorPid !== result.editorPid || other.editorVersion !== result.editorVersion);
        return { ...(!restarted && previous), [channel]: result };
      });
    } catch (error) {
      if (!controller.signal.aborted) setReports(previous => ({ ...previous,
        [channel]: { phase: "error", error: error instanceof Error ? error.message : String(error) } }));
    } finally {
      if (pending.current?.controller === controller) pending.current = null;
    }
  }

  async function checkOrUpdate(update?: UnityCliUpdateStatus) {
    if (cliActivity || busy) return;
    setCliActivity(update ? "updating" : "checking");
    setNotice(null);
    try {
      const status = update ? await applyUnityCliUpdate(update) : await checkUnityCliUpdate();
      setCliStatus(status);
      if (cliStatus && (cliStatus.currentVersion !== status.currentVersion || cliStatus.executablePath !== status.executablePath)) {
        setReports({});
      }
      if (update && !status.packageManagerCommand) {
        setNotice({ error: false, message: copy.updated(status.currentVersion) });
      }
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 320);
      if (!update || reason === "UNITY_CLI_UPDATE_STALE") setCliStatus(null);
      if (reason === "UNITY_CLI_UPDATE_STALE" || reason === "UNITY_CLI_UNAVAILABLE") setReports({});
      setNotice({ error: true, message: reason === "UNITY_CLI_UNAVAILABLE" ? copy.cliMissing : !update ? copy.checkFailed(reason) :
        reason === "UNITY_CLI_UPDATE_STALE" ? copy.updateStale : copy.updateFailed(reason) });
    } finally {
      setCliActivity(null);
    }
  }

  const statusText = cliActivity === "checking" ? copy.checking : cliActivity === "updating" ? copy.updating
    : notice ? notice.message : !cliStatus ? null
    : cliStatus.updateAvailable && cliStatus.latestVersion ? copy.available(cliStatus.currentVersion, cliStatus.latestVersion)
    : cliStatus.latestVersion ? copy.latest(cliStatus.currentVersion) : copy.unchecked(cliStatus.currentVersion);

  return <div className="settings-page">
    <section className="settings-card">
      <div className="settings-row flex-wrap">
        <div className="min-w-0 flex-1 basis-[200px]">
          <h4 className="settings-label">Unity CLI</h4>
          <p className="settings-help">{copy.cliDetail}</p>
        </div>
        <div className="settings-actions">
          <button type="button" className="settings-button" disabled={!!cliActivity || busy} onClick={() => void checkOrUpdate()}>{copy.check}</button>
          {canUpdate && <button type="button" className="settings-button is-primary"
            disabled={!!cliActivity || busy} onClick={() => void checkOrUpdate(cliStatus)}>{copy.update}</button>}
        </div>
      </div>
      {statusText && <div className="settings-block">
        <p role="status" data-testid="unity-cli-update-status"
          className={`settings-status ${notice?.error ? "is-error" : cliActivity || !cliStatus?.latestVersion ? "" : "is-success"}`}>
          {statusText}
        </p>
        {cliStatus && !cliActivity && <code className="break-all text-xs text-[var(--settings-muted)]">{cliStatus.executablePath}</code>}
        {cliStatus?.packageManagerCommand && (cliStatus.updateAvailable || !cliStatus.latestVersion) && (
          <p className="settings-help">{copy.managedUpdate} <code className="break-all text-[var(--surface-text)]">{cliStatus.packageManagerCommand}</code></p>
        )}
      </div>}
    </section>
    <section className="settings-card">
      <div className="settings-block">
        <div>
          <label className="settings-label" htmlFor="unity-workspace">{copy.project}</label>
          <p className="settings-help" id="unity-workspace-hint">{workspaces.length ? copy.projectHint : copy.noWorkspaces}</p>
        </div>
        {workspaces.length > 0 && <select id="unity-workspace" className="settings-field w-full" title={workspace}
          aria-describedby="unity-workspace-hint" value={workspace} onChange={event => setSelection(event.target.value)}>
          <option value="" disabled>{copy.selectProject}</option>
          {workspaces.map(entry => <option key={entry.path} value={entry.path}>{entry.name} · {entry.path}</option>)}
        </select>}
      </div>
      <div className="settings-row flex-wrap">
        <div className="min-w-0 flex-1 basis-[200px]">
          <h4 className="settings-label">{copy.editor}</h4>
          <p className="settings-help">{copy.editorDetail}</p>
        </div>
        <button type="button" className="settings-button" disabled={!workspace || busy || !!cliActivity}
          onClick={() => void scan("cli")}>{copy.checkEditor}</button>
      </div>
      {reports.cli && <ScanReport key={`cli-${reports.cli.phase}`} copy={copy} workspace={workspace} channel="cli" result={reports.cli} />}
      <div className="settings-row flex-wrap">
        <div className="min-w-0 flex-1 basis-[200px]">
          <h4 className="settings-label">{copy.mcp}<span className="ml-2 text-xs font-normal text-[var(--settings-muted)]">{copy.optional}</span></h4>
          <p className="settings-help" id="unity-mcp-detail">{copy.mcpDetail}</p>
        </div>
        <div className="settings-actions">
          {mcpEnabled && <button type="button" className="settings-button" disabled={!workspace || busy || !!cliActivity}
            onClick={() => void scan("mcp")}>{copy.scanMcp}</button>}
          <ToggleSwitch aria-label={copy.mcp} aria-describedby="unity-mcp-detail" checked={mcpEnabled} onCheckedChange={onMcpEnabledChange} />
        </div>
      </div>
      {mcpEnabled && reports.mcp && <ScanReport key={`mcp-${reports.mcp.phase}`} copy={copy} workspace={workspace} channel="mcp" result={reports.mcp} />}
    </section>
    <section className="settings-card">
      <div className="settings-row flex-wrap">
        <div className="min-w-0 flex-1 basis-[200px]">
          <h4 className="settings-label">Unity Skills</h4>
          <p className="settings-help">{copy.skillsDetail}</p>
        </div>
        <div className="settings-actions">
          {!packages.length && <button type="button" className="settings-button" disabled={installingSkills}
            onClick={() => void installSkills()}>{copy.installSkills}</button>}
          <button type="button" className="settings-button" onClick={() => useAppStore.getState().setIsSkillsOpen(true)}>{copy.manage}</button>
        </div>
      </div>
      <div data-testid="unity-skills-status" role={installError && !packages.length ? "alert" : "status"}
        className="settings-block break-words text-xs leading-relaxed text-[var(--settings-muted)]">
        {packages.length ? packages.map(skill => <p key={skill.id}>{copy.installed} · {skill.name} · {skill.githubSource?.repository} @ {skill.githubSource?.branch} · {
          !skill.active ? copy.disabled : skill.packageEntryModes ? copy.bySkill : skill.allowImplicitInvocation === false ? copy.manual : copy.automatic}</p>)
          : installingSkills ? copy.installingSkills : installError || (officialSkills.repository + " @ " + officialSkills.branch)}
      </div>
    </section>
  </div>;
}
