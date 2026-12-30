import type { RuntimeV2TerminalAcceptanceCore, RuntimeV2TerminalAcceptanceFacts, RuntimeV2TerminalUnityCheckFact, VerificationStatus } from "./terminalAcceptanceCore";

/** An inventory probe describes a capability. Surface it only for a
 * relevant requirement or an actual verification obstacle. */
export function unityEditorRouteRelevant(facts: RuntimeV2TerminalAcceptanceCore): boolean {
  if (facts.editorExcluded) return false;
  if (facts.editorRequired || (facts.playModeRequired && facts.playModeStatus !== "passed")) return true;
  return facts.unityChecks.some(check => check.editorIssue || check.status === "unavailable" ||
    check.status === "deferred_closed" || check.status === "project_fragment");
}

function staticIssue(message: string, zh: boolean, gap?: RuntimeV2TerminalUnityCheckFact["missingPackage"]) {
  switch (message.split(":", 1)[0]) {
    case "DOTNET_REFERENCE_UNAVAILABLE": {
      if (gap && typeof gap.assembly === "string" && /^[\p{L}\p{N}._ -]+$/u.test(gap.assembly) &&
          typeof gap.package === "string" && /^[a-z0-9_.-]+$/i.test(gap.package) &&
          typeof gap.reference === "string" && /^[\w.-]+\.dll$/i.test(gap.reference)) return zh
        ? `Unity 生成的 ${gap.assembly}.csproj 引用了 ${gap.package} 的 ${gap.reference}，但 packages-lock.json 中没有这个包。请在 Package Manager 确认是否需要此包，等待依赖解析后重新生成项目文件，再检查编译。`
        : `Unity's ${gap.assembly}.csproj references ${gap.reference} from ${gap.package}, which is absent from packages-lock.json. Check whether the package is needed in Package Manager, resolve dependencies and regenerate project files before recompiling.`;
      const [, reference, packageId] = /^DOTNET_REFERENCE_UNAVAILABLE:\s*([\w.-]+\.dll)\b(?: \(([a-z0-9_.-]+)\))?/i.exec(message) ?? [];
      if (packageId) return zh
        ? `Unity 生成的项目文件引用了 ${packageId} 中的 ${reference}。根据包锁和当前包解析结果，无法确认该引用有效。请先在 Package Manager 核对依赖和版本，待包解析完成后重新生成项目文件。`
        : `The Unity-generated project references ${reference} from ${packageId}. The package lock and current resolution could not confirm the reference. Check the dependency and version in Package Manager, then regenerate project files after resolution.`;
      return zh ? `无法解析项目的程序集引用${reference ? ` ${reference}` : ""}，尚未取得 C# 编译结果。请检查依赖并重新生成项目文件。`
        : `Could not resolve a project assembly reference${reference ? ` (${reference})` : ""}. Check dependencies and regenerate project files before compiling again.`;
    }
    case "DOTNET_PROJECT_UNAVAILABLE":
      return zh ? "缺少可用的 C# 项目配置。请在 Unity 中重新生成项目文件。" : "No usable C# project configuration. Regenerate project files in Unity.";
    case "DOTNET_SDK_UNAVAILABLE":
      return zh ? "无法使用所需的 .NET SDK。请检查 SDK 版本及路径。" : "The required .NET SDK was unavailable. Check the SDK version and path.";
    case "DOTNET_PERMISSION_REQUIRED":
      return zh ? "静态编译需要工作区读取和编译权限。" : "The static check requires workspace read and compiler permissions.";
    case "DOTNET_INVALID_RECEIPT":
      return zh ? "编译结果无法对应当前项目和文件版本。" : "The compiler result could not be matched to these project and file versions.";
    default:
      return zh ? "未取得当前版本的静态编译结果。" : "No static compilation verdict for this revision.";
  }
}

function editorRoute(check: RuntimeV2TerminalUnityCheckFact, zh: boolean) {
  if (check.status === "project_fragment") return zh ? "工作区缺少完整的 Unity 项目。" : "The workspace lacks a complete Unity project.";
  const facts: string[] = [];
  if (check.editorIssue === "unity_editor_closed") facts.push(zh ? "检测时该项目的 Editor 未启动" : "This project's Editor was closed when checked");
  if (check.editorIssue === "unity_editor_unreachable") facts.push(zh ? "检测时无法连接该项目的 Editor" : "This project's Editor was unreachable when checked");
  if (!check.compilerChecks && !check.editorIssue) {
    switch (check.message?.split(":", 1)[0]) {
      case "UNITY_COMPILE_REQUIRES_PERMISSION": facts.push(zh ? "运行编译命令需要授权" : "The compiler command requires permission"); break;
      case "UNITY_EDITOR_UNREACHABLE": facts.push(zh ? "无法连接项目对应的 Editor" : "Could not connect to this project's Editor"); break;
      case "UNITY_EDITOR_VERSION_UNAVAILABLE": facts.push(zh ? "找不到匹配项目版本的 Editor" : "No matching Editor version was found"); break;
      case "UNITY_CLI_UNAVAILABLE": if (!check.availability?.cli) facts.push(zh ? "Unity CLI 不可用" : "Unity CLI was unavailable"); break;
    }
  }
  const { mcp, officialMcp, cli } = check.availability ?? {};
  for (const [name, state] of [[zh ? "自定义 Unity MCP" : "Custom Unity MCP", mcp],
    [zh ? "官方 Unity MCP" : "Official Unity MCP", officialMcp]] as const) {
    const copy = {
      bound: zh ? "已绑定此项目" : "was bound to this project",
      not_bound: zh ? "未绑定此项目" : "was not bound to this project",
      not_connected: zh ? "未连接" : "was not connected",
      disabled: zh ? "未启用" : "was disabled",
      timeout: zh ? "探测超时" : "probe timed out",
      unavailable: zh ? "不可用" : "was unavailable",
    };
    if (state && Object.prototype.hasOwnProperty.call(copy, state)) facts.push(`${name} ${copy[state]}`);
  }
  switch (cli) {
    case "not_probed": facts.push(zh ? "未探测 Unity CLI" : "Unity CLI was not probed"); break;
    case "connected": facts.push(zh ? "Unity CLI 已连接" : "Unity CLI was connected"); break;
    case "not_connected": facts.push(zh ? "Unity CLI 未连接到此项目的 Editor" : "Unity CLI was not connected to this project's Editor"); break;
    case "not_bound": facts.push(zh ? "Unity CLI 未匹配项目或版本" : "Unity CLI could not match the project or version"); break;
    case "unavailable": facts.push(zh ? "Unity CLI 不可用" : "Unity CLI was unavailable"); break;
    case "console_unavailable": facts.push(zh ? "Unity CLI 未能读取 Console" : "Unity CLI could not access the Console"); break;
    case "timeout": facts.push(zh ? "Unity CLI 探测超时" : "Unity CLI probe timed out"); break;
    case "inconclusive": facts.push(zh ? "Unity CLI 探测结果不明确" : "Unity CLI probe was inconclusive"); break;
  }
  return facts.length ? facts.join(zh ? "，" : ", ") + (zh ? "。" : ".") : "";
}

export function playModeIssueDescription(issue: string | undefined, zh: boolean) {
  switch (issue) {
    case "unity_playmode_sources_unverified": return zh ? "尚未确认测试脚本的当前版本。" : "Test source versions have not been confirmed.";
    case "unity_playmode_project_locked": return zh ? "项目已被锁定，无法启动测试。" : "The project was locked.";
    case "unity_playmode_busy": return zh ? "已有 Play Mode 任务在运行。" : "Another Play Mode run was active.";
    case "unity_playmode_cases_unavailable": return zh ? "未找到可确认的测试用例。" : "The test cases could not be confirmed.";
    case "unity_playmode_graphics_unavailable": return zh ? "当前环境不支持测试所需的图形功能。" : "The required graphics capabilities were unavailable.";
    case "unity_playmode_report_unavailable": return zh ? "未取得有效的测试报告。" : "No valid test report was available.";
    case "unity_playmode_timeout": return zh ? "等待测试结果超时。" : "Timed out waiting for test results.";
    case "unity_playmode_workspace_changed": return zh ? "项目或测试文件版本已变化。" : "Project or test file versions changed.";
    case "unity_playmode_project_unavailable": return zh ? "找不到可用的完整 Unity 项目。" : "A full Unity project was unavailable.";
    case "unity_playmode_editor_unavailable": return zh ? "无法使用此项目对应的 Editor 运行测试。" : "The matching Editor was unavailable for the test.";
    case "unity_playmode_console_unavailable": return zh ? "测试已通过，尚未取得运行后的 Console 记录。" : "Tests passed but the post-run Console sample was unavailable.";
    case "unity_playmode_console_errors": return zh ? "测试已通过，运行后 Console 仍有错误。" : "Tests passed but the Console still reported errors.";
  }
}

/** Facts for both the final answer and the file card. Never turn a missing
 * connector, a skipped probe or a static compiler receipt into Editor proof. */
export function unityVerificationGuidance(
  facts: RuntimeV2TerminalAcceptanceFacts, check: RuntimeV2TerminalUnityCheckFact | undefined,
  editor: VerificationStatus, zh: boolean,
) {
  const dotnet = check?.compilerChecks?.dotnet === "unverified" ? staticIssue(check.message ?? "", zh, check.missingPackage) : "";
  const excluded = facts.editorExcluded || check?.message?.startsWith("UNITY_EDITOR_EXCLUDED:");
  const needed = !!facts.editorRequired && !excluded;
  const connected = !!facts.consoleObservation || check?.availability?.cli === "connected" ||
    check?.availability?.mcp === "bound" || check?.availability?.officialMcp === "bound";
  const editorManual = !needed || editor === "passed" || editor === "failed" ? ""
    : check?.editorIssue === "unity_editor_closed" && !connected
      ? (zh ? "请用项目指定的 Unity 版本打开工程，等待编译完成后复查 Console。" : "Open the project in its specified Unity version and recheck the Console after compilation.")
      : (zh ? "请在此项目的 Editor 中确认最新脚本的编译结果。" : "Check the latest scripts’ compilation result in this project's Editor.");
  const route = check && !facts.consoleObservation && (editor === "not_run" || editor === "unverified") && unityEditorRouteRelevant(facts)
    ? editorRoute(check, zh) : "";
  const editorReason = excluded ? (zh ? "本轮按要求跳过 Editor 验证。" : "Editor checks were excluded for this request.")
    : editor === "failed" ? (zh ? "Editor 检查未通过。" : "The Editor check failed.")
    : editor === "unverified" || needed && editor === "not_run" ? (zh ? "尚未取得当前版本的 Editor 编译结果。" : "No confirmed Editor compilation result for this revision.")
    : "";
  const play = facts.playModeStatus;
  const playReason = playModeIssueDescription(facts.playModeIssue, zh) ?? (excluded ? (zh ? "本轮按要求跳过运行验证。" : "Runtime checks were excluded for this request.")
    : play === "failed" ? (zh ? "运行验证未通过。" : "Runtime verification failed.")
    : play === "unverified" ? (zh ? "尚未确认当前版本的测试结果。" : "Current test results could not be confirmed.")
    : facts.playModeRequired ? (zh ? "未取得所需的 Play Mode 测试记录。" : "The required Play Mode test was not recorded.") : "");
  const playManual = !facts.playModeRequired || play === "passed" || excluded ? ""
    : zh ? "请在 Test Runner 的 PlayMode 页运行对应测试，检查运行结果和 Console。"
    : "Run the relevant tests in Test Runner’s PlayMode tab and check the results and Console.";
  return {
    dotnet: { reason: dotnet, manual: "" },
    editor: { reason: editor === "passed" ? "" : [editorReason, !excluded && route].filter(Boolean).join(zh ? "" : " "),
      manual: editorManual },
    playmode: { reason: play === "passed" ? "" : playReason, manual: playManual },
  };
}
